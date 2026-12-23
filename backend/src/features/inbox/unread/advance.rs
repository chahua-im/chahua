use std::sync::{Arc, LazyLock};

use diesel::{
    prelude::*,
    sql_query,
    sql_types::{BigInt, Bool, Integer, Nullable},
};

use crate::{
    errors::AppError,
    features::{
        inbox::dto::{
            chats::AcknowledgeReactionsBody,
            conversations::{
                AdvanceReadRequest, AdvanceReadResponse, ConversationRef, ReadChange,
                ReadStateResponse,
            },
        },
        messages::{
            system_messages::{
                load_membership_message_filter, MEMBERSHIP_ALLOWED_PREDICATE,
                NON_MEMBERSHIP_PREDICATE, NOT_THREAD_NOTICE,
            },
            threads,
        },
    },
    schema::{group_membership, messages},
    services::ws_registry::ConnectionRegistry,
};

use super::super::{
    read_receipts,
    selection::{load_selected, Selection},
};
use super::{progress, publication, service::unread_cursor, UnreadService};
use crate::features::messages::threads::operations as thread_api;

pub enum ReadScope {
    Conversation(ConversationRef),
    UnscopedThread(i64),
}

/// Advance a scoped read cursor and report whether visible messages remain.
pub(crate) fn advance_read(
    uid: i32,
    body: AdvanceReadRequest,
    conn: &mut PgConnection,
    ws_registry: &Arc<ConnectionRegistry>,
) -> Result<AdvanceReadResponse, AppError> {
    let scope = ReadScope::Conversation(ConversationRef {
        chat_id: body.chat_id,
        thread_id: body.thread_id,
    });
    let ((), progress) = run_read(
        uid,
        scope,
        body.message_id,
        conn,
        ws_registry,
        |conn, scope, read_id, root_caught_up| {
            let caught_up = match root_caught_up {
                Some(caught_up) => caught_up,
                None => caught_up(conn, uid, scope, read_id)?,
            };
            Ok(((), caught_up))
        },
    )?;
    Ok(progress)
}

/// Return the legacy counts for the advanced cursor in the same transaction.
pub fn advance_legacy(
    uid: i32,
    scope: ReadScope,
    message_id: i64,
    conn: &mut PgConnection,
    unread_service: &UnreadService,
    ws_registry: &Arc<ConnectionRegistry>,
) -> Result<ReadStateResponse, AppError> {
    let (response, _) = run_read(
        uid,
        scope,
        message_id,
        conn,
        ws_registry,
        |conn, scope, read_id, root_caught_up| {
            let unread_reactions = unread_service.count_chat_unread_reactions(
                conn,
                uid,
                scope.chat_id,
                scope.thread_id,
            )?;
            // The legacy root action returns the empty-thread result even
            // when clients pass a root that still has replies.
            if let Some(caught_up) = root_caught_up {
                return Ok((
                    ReadStateResponse {
                        last_read_message_id: None,
                        unread_count: 0,
                        unread_mentions: 0,
                        unread_reactions,
                    },
                    caught_up,
                ));
            }
            let unread_count = match scope.thread_id {
                Some(root) => threads::get_thread_unread_count(conn, root, uid, read_id)?,
                None => unread_service.count_chat_unread(conn, uid, scope.chat_id, read_id)?,
            };
            let unread_mentions = unread_service.count_chat_unread_mentions(
                conn,
                uid,
                scope.chat_id,
                read_id,
                scope.thread_id,
            )?;
            Ok((
                ReadStateResponse {
                    last_read_message_id: read_id,
                    unread_count,
                    unread_mentions,
                    unread_reactions,
                },
                unread_count == 0,
            ))
        },
    )?;
    Ok(response)
}

/// Authorize and advance the selected cursor, finalize its revision, then
/// publish the committed change. Reading a thread root never moves its cursor.
fn run_read<T>(
    uid: i32,
    scope: ReadScope,
    message_id: i64,
    conn: &mut PgConnection,
    ws_registry: &Arc<ConnectionRegistry>,
    load: impl FnOnce(
        &mut PgConnection,
        ConversationRef,
        Option<i64>,
        Option<bool>,
    ) -> Result<(T, bool), AppError>,
) -> Result<(T, AdvanceReadResponse), AppError> {
    let (response, conversation, progress, publication) =
        conn.transaction::<_, AppError, _>(|conn| {
            let conversation = match scope {
                ReadScope::Conversation(conversation) => {
                    if let Some(root) = conversation.thread_id {
                        lock_chat_cursor(conn, conversation.chat_id, uid)?;
                        thread_api::validate_thread_in_chat(conn, conversation.chat_id, root)?;
                    }
                    conversation
                }
                ReadScope::UnscopedThread(root) => {
                    // The old top-level path resolves the chat before authorizing
                    // and relies on target validation rather than scoped root lookup.
                    let chat_id = thread_api::resolve_chat_id_for_thread(conn, root)?;
                    lock_chat_cursor(conn, chat_id, uid)?;
                    ConversationRef {
                        chat_id,
                        thread_id: Some(root),
                    }
                }
            };
            let chat_id = conversation.chat_id;
            if conversation.thread_id == Some(message_id) {
                read_receipts::validate_thread_root_read_target(conn, chat_id, message_id)?;
                let progress = load_root_progress(conn, chat_id, message_id, uid)?;
                let (response, _) = load(
                    conn,
                    conversation,
                    progress.last_read_message_id,
                    Some(progress.caught_up),
                )?;
                return Ok((response, conversation, progress, None));
            }
            let (read_id, receipt_advanced) = match conversation.thread_id {
                Some(root) => {
                    read_receipts::validate_thread_read_target(conn, chat_id, root, message_id)?;
                    progress::apply_thread_read(conn, chat_id, root, uid, message_id)?
                }
                None => {
                    let current = lock_chat_cursor(conn, chat_id, uid)?;
                    read_receipts::validate_chat_read_target(conn, chat_id, message_id)?;
                    progress::apply_chat_read(conn, chat_id, uid, message_id, current)?
                }
            };
            let (response, caught_up) = load(conn, conversation, read_id, None)?;
            let revisions = publication::finalize(conn, uid)?;
            let progress = AdvanceReadResponse {
                last_read_message_id: read_id,
                caught_up,
                personal_revision: revisions.personal_revision,
            };
            Ok((
                response,
                conversation,
                progress,
                Some((receipt_advanced.then_some(message_id), revisions)),
            ))
        })?;
    if let Some((receipt_id, revisions)) = publication {
        publication::publish_advance(
            conn,
            ws_registry,
            uid,
            conversation,
            progress,
            receipt_id,
            revisions,
        )?;
    }
    Ok((response, progress))
}

fn lock_chat_cursor(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
) -> Result<Option<i64>, AppError> {
    group_membership::table
        .filter(
            group_membership::chat_id
                .eq(chat_id)
                .and(group_membership::uid.eq(uid)),
        )
        .select(group_membership::last_read_message_id)
        .for_no_key_update()
        .first(conn)
        .optional()?
        .ok_or(AppError::Forbidden("Not a member of this chat"))
}

/// The root target is read-only. There may be no cursor row to lock, so
/// observe the cursor and its revision together, even during the first reply read.
fn load_root_progress(
    conn: &mut PgConnection,
    chat_id: i64,
    root: i64,
    uid: i32,
) -> QueryResult<AdvanceReadResponse> {
    #[derive(QueryableByName)]
    struct RootProgress {
        #[diesel(sql_type = Nullable<BigInt>)]
        last_read_message_id: Option<i64>,
        #[diesel(sql_type = Bool)]
        caught_up: bool,
        #[diesel(sql_type = BigInt)]
        personal_revision: i64,
    }

    let progress: RootProgress = sql_query(
        "SELECT ts.last_read_message_id, COALESCE(a.head, 0) AS personal_revision,
                NOT EXISTS (
                    SELECT 1 FROM messages m WHERE m.reply_root_id = $1 AND m.chat_id = $2
                      AND m.id > COALESCE(ts.last_read_message_id, 0)
                      AND m.deleted_at IS NULL AND m.is_published
                ) AS caught_up
         FROM (SELECT $3::integer AS uid) actor
         LEFT JOIN thread_user_states ts
             ON ts.chat_id = $2 AND ts.thread_root_id = $1 AND ts.uid = actor.uid
         LEFT JOIN list_sync_account a ON a.uid = actor.uid",
    )
    .bind::<BigInt, _>(root)
    .bind::<BigInt, _>(chat_id)
    .bind::<Integer, _>(uid)
    .get_result(conn)?;
    Ok(AdvanceReadResponse {
        last_read_message_id: progress.last_read_message_id,
        caught_up: progress.caught_up,
        personal_revision: progress.personal_revision,
    })
}

#[derive(QueryableByName)]
struct CaughtUp {
    #[diesel(sql_type = Bool)]
    caught_up: bool,
}

// Keep the visibility branches separate so the hidden-events branch can use
// the non-membership partial index instead of scanning a run of hidden rows.
static MAIN_CAUGHT_UP: LazyLock<String> = LazyLock::new(|| {
    let eligible = format!("m.chat_id = $2 AND m.id > $3 AND m.reply_root_id IS NULL
        AND m.deleted_at IS NULL AND m.is_published AND ($4 IS NULL OR m.id <> $4) AND {NOT_THREAD_NOTICE}");
    format!("SELECT CASE WHEN groups.kind = 'dm' OR
                    (COALESCE(user_extra.show_membership_messages, TRUE) AND {MEMBERSHIP_ALLOWED_PREDICATE})
                THEN NOT EXISTS (SELECT 1 FROM messages m WHERE {eligible})
                ELSE NOT EXISTS (SELECT 1 FROM messages m WHERE {eligible} AND {NON_MEMBERSHIP_PREDICATE})
            END AS caught_up
            FROM group_membership JOIN groups ON groups.id = group_membership.chat_id
            LEFT JOIN user_extra ON user_extra.uid = $1
            WHERE group_membership.uid = $1 AND group_membership.chat_id = $2")
});

pub fn caught_up(
    conn: &mut PgConnection,
    uid: i32,
    conversation: ConversationRef,
    last_read_message_id: Option<i64>,
) -> QueryResult<bool> {
    probe_caught_up(conn, uid, conversation, last_read_message_id, None)
}

/// Send checks the previous unread tail after inserting the user's own post.
pub fn caught_up_except(
    conn: &mut PgConnection,
    uid: i32,
    conversation: ConversationRef,
    last_read_message_id: Option<i64>,
    sent_message_id: i64,
) -> QueryResult<bool> {
    probe_caught_up(
        conn,
        uid,
        conversation,
        last_read_message_id,
        Some(sent_message_id),
    )
}

fn probe_caught_up(
    conn: &mut PgConnection,
    uid: i32,
    conversation: ConversationRef,
    last_read_message_id: Option<i64>,
    exclude_message_id: Option<i64>,
) -> QueryResult<bool> {
    let row: CaughtUp = if let Some(root) = conversation.thread_id {
        // Reading a thread does not require subscribing to it. Unlike the
        // legacy count, the probe must also see replies before state exists.
        sql_query(
            "SELECT NOT EXISTS (
                SELECT 1 FROM messages m WHERE m.reply_root_id = $1 AND m.chat_id = $2
                  AND m.id > $3 AND m.deleted_at IS NULL AND m.is_published
                  AND ($4 IS NULL OR m.id <> $4)
            ) AS caught_up",
        )
        .bind::<BigInt, _>(root)
        .bind::<BigInt, _>(conversation.chat_id)
        .bind::<BigInt, _>(last_read_message_id.unwrap_or(0))
        .bind::<Nullable<BigInt>, _>(exclude_message_id)
        .get_result(conn)?
    } else {
        sql_query(MAIN_CAUGHT_UP.as_str())
            .bind::<Integer, _>(uid)
            .bind::<BigInt, _>(conversation.chat_id)
            .bind::<BigInt, _>(unread_cursor(last_read_message_id))
            .bind::<Nullable<BigInt>, _>(exclude_message_id)
            .get_result(conn)?
    };
    Ok(row.caught_up)
}

/// Rewind the cursor to a visible target without advancing it or changing receipts.
pub(crate) fn mark_unread(
    uid: i32,
    chat_id: i64,
    explicit_id: Option<i64>,
    conn: &mut PgConnection,
    unread_service: &UnreadService,
    ws_registry: &ConnectionRegistry,
) -> Result<ReadStateResponse, AppError> {
    let (response, state, revisions) = conn.transaction::<_, AppError, _>(|conn| {
        let current = lock_chat_cursor(conn, chat_id, uid)?;
        let predicate = if load_membership_message_filter(conn, uid, chat_id)? {
            NON_MEMBERSHIP_PREDICATE
        } else {
            "TRUE"
        };
        let visible = messages::table
            .filter(diesel::dsl::sql::<Bool>(predicate))
            .filter(diesel::dsl::sql::<Bool>(NOT_THREAD_NOTICE))
            .filter(messages::chat_id.eq(chat_id))
            .filter(messages::reply_root_id.is_null())
            .filter(messages::deleted_at.is_null())
            .filter(messages::is_published.eq(true));
        let (target, implicit_count) = if let Some(id) = explicit_id {
            let exists: bool =
                diesel::select(diesel::dsl::exists(visible.filter(messages::id.eq(id))))
                    .get_result(conn)?;
            if !exists {
                return Err(AppError::BadRequest(
                    "Unread target must be a visible top-level message in this chat",
                ));
            }
            (Some(id), None)
        } else {
            let last_two = visible
                .order(messages::id.desc())
                .limit(2)
                .select(messages::id)
                .load::<i64>(conn)?;
            (last_two.get(1).copied(), Some(last_two.len().min(1) as i64))
        };
        // No cursor is older than every concrete message. Neither the explicit
        // nor the automatic target may turn an unread message into read progress.
        let read_id = current.min(target);
        let changed = current != read_id;
        if changed {
            diesel::update(group_membership::table.find((chat_id, uid)))
                .set(group_membership::last_read_message_id.eq(read_id))
                .execute(conn)?;
        }
        let state = if changed {
            let scope = ConversationRef {
                chat_id,
                thread_id: None,
            };
            Some(
                load_selected(conn, uid, &[scope], Selection::Unread)?
                    .pop()
                    .ok_or(diesel::result::Error::NotFound)?,
            )
        } else {
            None
        };
        let unread_count = match (state.as_ref(), implicit_count) {
            (Some(state), _) => state.unread_message_count,
            (None, Some(count)) if read_id == target => count,
            (None, _) => unread_service.count_chat_unread(conn, uid, chat_id, read_id)?,
        };
        let response = ReadStateResponse {
            last_read_message_id: read_id,
            unread_count,
            unread_mentions: unread_service
                .count_chat_unread_mentions(conn, uid, chat_id, read_id, None)?,
            unread_reactions: unread_service
                .count_chat_unread_reactions(conn, uid, chat_id, None)?,
        };
        let revisions = publication::finalize(conn, uid)?;
        Ok((response, state, revisions))
    })?;
    if let Some(state) = state {
        ws_registry.publish_read_change(
            uid,
            ReadChange::MarkedUnread {
                state,
                personal_revision: revisions.personal_revision,
            },
        );
        ws_registry.invalidate_unread(&[uid]);
    }
    Ok(response)
}

/// Publish the new reaction boundary only when the transaction advanced it.
pub(crate) fn acknowledge_reactions(
    uid: i32,
    chat_id: i64,
    body: AcknowledgeReactionsBody,
    conn: &mut PgConnection,
    unread_service: &UnreadService,
    ws_registry: &ConnectionRegistry,
) -> Result<i64, AppError> {
    let (unread_reactions, reactions_read_at, revisions) =
        conn.transaction::<_, AppError, _>(|conn| {
            lock_chat_cursor(conn, chat_id, uid)?;
            if let Some(root) = body.thread_id {
                thread_api::validate_thread_in_chat(conn, chat_id, root)?;
            }
            let (unread_reactions, reactions_read_at) = unread_service
                .acknowledge_chat_unread_reactions(
                    conn,
                    uid,
                    chat_id,
                    body.thread_id,
                    body.read_through,
                )?;
            let revisions = publication::finalize(conn, uid)?;
            Ok((unread_reactions, reactions_read_at, revisions))
        })?;
    if let Some(reactions_read_at) = reactions_read_at {
        ws_registry.publish_read_change(
            uid,
            ReadChange::ReactionsRead {
                conversation: ConversationRef {
                    chat_id,
                    thread_id: body.thread_id,
                },
                reactions_read_at,
                has_unread_reaction: unread_reactions > 0,
                personal_revision: revisions.personal_revision,
            },
        );
        ws_registry.invalidate_unread(&[uid]);
    }
    Ok(unread_reactions)
}

#[cfg(test)]
mod tests;
