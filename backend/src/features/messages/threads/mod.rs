pub(super) mod activity;
mod api;
mod browse;
mod notices;
pub(super) use notices::publish_reply;
pub(in crate::features) mod operations;

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::query_dsl::positional_order_dsl::PositionalOrderDsl;
use diesel::sql_query;
use diesel::PgConnection;
use std::collections::HashMap;

use crate::constants::MAX_UNREAD_COUNT;
use crate::features::identity::avatars::AvatarService;
use crate::features::identity::user::lookup_user_profiles;
use crate::features::inbox::read_receipts;
use crate::features::media::storage::MediaStore;
use crate::features::messages::core::{
    build_message_preview, build_sender, extract_mention_uids, record_sender_read,
    MessagePreviewInput, PendingSenderRead, SenderReadPolicy,
};
use crate::models::{GroupKind, Message};
use crate::schema::{group_membership, messages, thread_meta, thread_user_states};
use crate::services::ws_registry::ConnectionRegistry;
use crate::{
    features::{
        identity::dto::users::{MemberSummary, User},
        messages::dto::{
            threads::{
                ListThreadsResponse, ThreadListItem, ThreadMembershipChangedPayload,
                ThreadSubscriptionStatusResponse, ThreadUpdatePayload,
            },
            MessagePreview,
        },
    },
    services::events::ServerWsMessage,
};
use std::sync::Arc;

pub(super) struct ThreadSendState {
    pub read: Option<PendingSenderRead>,
    pub subscription_changes: Vec<i32>,
}

pub(super) struct ThreadSendOptions {
    pub subscribe_mentioned_users: bool,
    pub read_policy: SenderReadPolicy,
}

/// Persist thread state in the same transaction as a newly created message.
/// Forwards share this path but their quoted mentions are display-only.
pub(super) fn record_thread_send(
    conn: &mut PgConnection,
    response: &crate::features::messages::dto::MessageResponse,
    member_uids: &[i32],
    root: &Message,
    options: ThreadSendOptions,
) -> QueryResult<ThreadSendState> {
    let chat_id = response.chat_id;
    let thread_id = root.id;
    let uid = response.sender.uid;
    let mut subscription_changes = Vec::new();
    if ensure_thread_subscription(conn, chat_id, thread_id, uid)? {
        subscription_changes.push(uid);
    }
    let read = record_sender_read(conn, response, options.read_policy)?;
    if root.sender_uid != uid
        && member_uids.contains(&root.sender_uid)
        && ensure_thread_user_state(conn, chat_id, thread_id, root.sender_uid, true)?
    {
        subscription_changes.push(root.sender_uid);
    }
    if options.subscribe_mentioned_users {
        if let Some(text) = &response.message {
            for mentioned_uid in extract_mention_uids(text) {
                if mentioned_uid != uid
                    && member_uids.contains(&mentioned_uid)
                    && ensure_thread_subscription(conn, chat_id, thread_id, mentioned_uid)?
                {
                    subscription_changes.push(mentioned_uid);
                }
            }
        }
    }
    Ok(ThreadSendState {
        read,
        subscription_changes,
    })
}

/// Ensure a thread-user state row exists. This is an insert-only helper:
/// conflicts preserve the user's current subscription, archive, and read state.
///
/// Expected behavior:
/// - browsing/read tracking inserts `subscribed=false, archived=false`;
/// - first participant tracking inserts `subscribed=true, archived=false`;
/// - existing rows are never modified.
pub fn ensure_thread_user_state(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
    subscribed: bool,
) -> Result<bool, diesel::result::Error> {
    let subscribed_at = if subscribed {
        Utc::now()
    } else {
        DateTime::UNIX_EPOCH
    };
    let inserted = diesel::insert_into(thread_user_states::table)
        .values((
            thread_user_states::chat_id.eq(chat_id),
            thread_user_states::thread_root_id.eq(thread_root_id),
            thread_user_states::uid.eq(uid),
            thread_user_states::subscribed_at.eq(subscribed_at),
            thread_user_states::archived.eq(false),
            thread_user_states::subscribed.eq(subscribed),
        ))
        .on_conflict_do_nothing()
        .execute(conn)?;
    Ok(inserted > 0)
}

/// Ensure the user is subscribed to the thread. This may create a row or flip
/// `subscribed` back to true, but archive state is owned only by archive and
/// unarchive actions.
pub fn ensure_thread_subscription(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<bool, diesel::result::Error> {
    let existing = get_subscription_state(conn, chat_id, thread_root_id, uid)?;

    if let Some(state) = existing {
        if state.subscribed {
            return Ok(false);
        }

        let updated = diesel::update(
            thread_user_states::table.filter(
                thread_user_states::chat_id
                    .eq(chat_id)
                    .and(thread_user_states::thread_root_id.eq(thread_root_id))
                    .and(thread_user_states::uid.eq(uid)),
            ),
        )
        .set((
            thread_user_states::subscribed_at.eq(Utc::now()),
            thread_user_states::subscribed.eq(true),
        ))
        .execute(conn)?;
        return Ok(updated > 0);
    }

    let inserted = diesel::insert_into(thread_user_states::table)
        .values((
            thread_user_states::chat_id.eq(chat_id),
            thread_user_states::thread_root_id.eq(thread_root_id),
            thread_user_states::uid.eq(uid),
            thread_user_states::subscribed_at.eq(Utc::now()),
            thread_user_states::archived.eq(false),
            thread_user_states::subscribed.eq(true),
        ))
        .on_conflict_do_nothing()
        .execute(conn)?;
    Ok(inserted > 0)
}

/// Explicit unsubscribe (for "Unfollow thread" button).
pub fn unsubscribe_from_thread(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<bool, diesel::result::Error> {
    let updated = diesel::update(
        thread_user_states::table.filter(
            thread_user_states::chat_id
                .eq(chat_id)
                .and(thread_user_states::thread_root_id.eq(thread_root_id))
                .and(thread_user_states::uid.eq(uid))
                .and(thread_user_states::subscribed.eq(true)),
        ),
    )
    .set(thread_user_states::subscribed.eq(false))
    .execute(conn)?;
    Ok(updated > 0)
}

/// Remove every active thread subscription for a user who no longer belongs to
/// a chat. Read state remains available if they rejoin and subscribe again.
pub fn unsubscribe_user_from_chat(
    conn: &mut PgConnection,
    chat_id: i64,
    uid: i32,
) -> Result<usize, diesel::result::Error> {
    diesel::update(
        thread_user_states::table.filter(
            thread_user_states::chat_id
                .eq(chat_id)
                .and(thread_user_states::uid.eq(uid))
                .and(thread_user_states::subscribed.eq(true)),
        ),
    )
    .set(thread_user_states::subscribed.eq(false))
    .execute(conn)
}
/// A read-only visitor can have a state row without a subscription.
pub fn get_subscription_state(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<Option<ThreadSubscriptionStatusResponse>, diesel::result::Error> {
    thread_user_states::table
        .filter(
            thread_user_states::chat_id
                .eq(chat_id)
                .and(thread_user_states::thread_root_id.eq(thread_root_id))
                .and(thread_user_states::uid.eq(uid)),
        )
        .select((
            thread_user_states::subscribed,
            thread_user_states::archived,
            thread_user_states::muted,
        ))
        .first(conn)
        .optional()
}
#[derive(QueryableByName)]
struct ThreadUnreadCountRow {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    unread_count: i64,
}

pub fn get_thread_unread_count(
    conn: &mut PgConnection,
    thread_root_id: i64,
    uid: i32,
    last_read_message_id: Option<i64>,
) -> Result<i64, diesel::result::Error> {
    let query = sql_query(
        "SELECT COUNT(unread_messages.marker)::bigint AS unread_count
         FROM (
             SELECT 1 AS marker
             FROM thread_user_states ts
             JOIN messages m ON m.reply_root_id = ts.thread_root_id
                            AND m.deleted_at IS NULL
                            AND m.is_published = TRUE
                            AND m.id > COALESCE($3, 0)
             WHERE ts.thread_root_id = $1
               AND ts.uid = $2
             LIMIT $4
         ) AS unread_messages",
    )
    .bind::<diesel::sql_types::BigInt, _>(thread_root_id)
    .bind::<diesel::sql_types::Integer, _>(uid)
    .bind::<diesel::sql_types::Nullable<diesel::sql_types::BigInt>, _>(last_read_message_id)
    .bind::<diesel::sql_types::BigInt, _>(MAX_UNREAD_COUNT);

    query
        .get_result::<ThreadUnreadCountRow>(conn)
        .map(|row| row.unread_count.min(MAX_UNREAD_COUNT))
}

/// Read `last_read_message_id` from `thread_user_states`.
pub fn get_thread_last_read_message_id(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<Option<i64>, diesel::result::Error> {
    thread_user_states::table
        .filter(
            thread_user_states::chat_id
                .eq(chat_id)
                .and(thread_user_states::thread_root_id.eq(thread_root_id))
                .and(thread_user_states::uid.eq(uid)),
        )
        .select(thread_user_states::last_read_message_id)
        .first::<Option<i64>>(conn)
        .optional()
        .map(|row| row.flatten())
}

/// After a thread reply is soft-deleted, any `thread_user_states.last_read_message_id`
/// anchored on it dangles — the PWA thread resume flow fetches
/// `around=<last_read_message_id>` and strands scroll when that id is absent
/// from the window (the around filter is `reply_root_id == thread_root_id AND
/// deleted_at IS NULL AND is_published`). Shift every anchored pointer to the
/// newest surviving reply strictly older than the deleted one (or NULL when
/// none survives).
///
/// `deleted_message_ids` must already be soft-deleted before this runs, so the
/// clamp subquery's `deleted_at IS NULL` filter excludes them — letting one
/// batched UPDATE handle multi-reply deletes correctly. `thread_root_id` is a
/// globally unique message id, so it alone scopes the update.
///
/// Served by `idx_messages_thread_reply_stats` (reply_root_id, id DESC) WHERE
/// deleted_at IS NULL AND is_published.
pub fn shift_thread_read_pointers_on_delete(
    conn: &mut PgConnection,
    thread_root_id: i64,
    deleted_message_ids: &[i64],
) -> Result<usize, diesel::result::Error> {
    if deleted_message_ids.is_empty() {
        return Ok(0);
    }
    diesel::sql_query(
        "UPDATE thread_user_states
         SET last_read_message_id = (
             SELECT id FROM messages
             WHERE reply_root_id = $1
               AND id < thread_user_states.last_read_message_id
               AND deleted_at IS NULL
               AND is_published
             ORDER BY id DESC
             LIMIT 1
         )
         WHERE thread_root_id = $1
           AND last_read_message_id = ANY($2)",
    )
    .bind::<diesel::sql_types::BigInt, _>(thread_root_id)
    .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(deleted_message_ids)
    .execute(conn)
}

/// Participants are authors, not subscribers. Match the inbox definition:
/// root author plus authors of surviving published replies, deduplicated by UID.
pub fn get_thread_participant_uids(
    conn: &mut PgConnection,
    thread_root_id: i64,
    cursor: Option<i32>,
    limit: i64,
) -> QueryResult<Vec<i32>> {
    let mut replies = messages::table
        .filter(messages::reply_root_id.eq(thread_root_id))
        .filter(messages::deleted_at.is_null())
        .filter(messages::is_published.eq(true))
        .into_boxed();
    let mut root = messages::table
        .filter(messages::id.eq(thread_root_id))
        .filter(messages::reply_root_id.is_null())
        .filter(messages::has_thread.eq(true))
        .filter(messages::is_published.eq(true))
        .into_boxed();
    if let Some(cursor) = cursor {
        replies = replies.filter(messages::sender_uid.gt(cursor));
        root = root.filter(messages::sender_uid.gt(cursor));
    }
    replies
        .select(messages::sender_uid)
        .distinct()
        .order(messages::sender_uid.asc())
        .limit(limit)
        .union(root.select(messages::sender_uid))
        .positional_order_by(1)
        .limit(limit)
        .load(conn)
}

// --- thread_meta maintenance ---

/// Upsert thread_meta after a new reply is created.
fn increment_thread_meta(
    conn: &mut PgConnection,
    chat_id: i64,
    chat_kind: GroupKind,
    thread_root_id: i64,
    reply_at: DateTime<Utc>,
) -> Result<(), diesel::result::Error> {
    let deadlines = match chat_kind {
        GroupKind::Group => activity::deadlines(conn, chat_id, thread_root_id)?,
        GroupKind::Dm => activity::Deadlines::default(),
    };
    diesel::insert_into(thread_meta::table)
        .values((
            thread_meta::chat_id.eq(chat_id),
            thread_meta::thread_root_id.eq(thread_root_id),
            thread_meta::reply_count.eq(1i64),
            thread_meta::last_reply_at.eq(Some(reply_at)),
            &deadlines,
        ))
        .on_conflict((thread_meta::chat_id, thread_meta::thread_root_id))
        .do_update()
        .set((
            thread_meta::reply_count.eq(thread_meta::reply_count + 1),
            thread_meta::last_reply_at.eq(diesel::dsl::sql::<
                diesel::sql_types::Nullable<diesel::sql_types::Timestamptz>,
            >(
                "GREATEST(thread_meta.last_reply_at, excluded.last_reply_at)",
            )),
            &deadlines,
        ))
        .execute(conn)?;
    Ok(())
}

/// The caller locks affected roots in order before deleting or reconciling replies.
pub fn recalculate_thread_meta(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
) -> Result<(), diesel::result::Error> {
    let stats: Option<(i64, Option<DateTime<Utc>>)> = messages::table
        .filter(
            messages::reply_root_id
                .eq(thread_root_id)
                .and(messages::deleted_at.is_null())
                .and(messages::is_published.eq(true)),
        )
        .filter(messages::message_type.ne(crate::models::MessageType::System))
        .select((
            diesel::dsl::count_star(),
            diesel::dsl::max(messages::created_at),
        ))
        .first(conn)
        .optional()?;

    match stats {
        Some((count, last_at)) if count > 0 => {
            // Recall changes the personal timeline, never a live discovery window.
            diesel::insert_into(thread_meta::table)
                .values((
                    thread_meta::chat_id.eq(chat_id),
                    thread_meta::thread_root_id.eq(thread_root_id),
                    thread_meta::reply_count.eq(count),
                    thread_meta::last_reply_at.eq(last_at),
                ))
                .on_conflict((thread_meta::chat_id, thread_meta::thread_root_id))
                .do_update()
                .set((
                    thread_meta::reply_count.eq(count),
                    thread_meta::last_reply_at.eq(last_at),
                ))
                .execute(conn)?;
        }
        _ => {
            // No active replies — remove the meta row and reset has_thread
            diesel::delete(
                thread_meta::table.filter(
                    thread_meta::chat_id
                        .eq(chat_id)
                        .and(thread_meta::thread_root_id.eq(thread_root_id)),
                ),
            )
            .execute(conn)?;

            diesel::update(messages::table.filter(messages::id.eq(thread_root_id)))
                .set(messages::has_thread.eq(false))
                .execute(conn)?;
        }
    }

    Ok(())
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = messages)]
struct ThreadUpdateRow {
    id: i64,
    created_at: DateTime<Utc>,
    #[diesel(select_expression = thread_meta::reply_count.nullable())]
    reply_count: Option<i64>,
    #[diesel(select_expression = thread_meta::last_reply_at.nullable())]
    last_reply_at: Option<DateTime<Utc>>,
}

impl ThreadUpdateRow {
    fn payload(self, chat_id: i64) -> ThreadUpdatePayload {
        // Recalling the last reply removes the metadata row, not the root.
        ThreadUpdatePayload {
            chat_id,
            thread_root_id: self.id,
            reply_count: self.reply_count.unwrap_or(0),
            last_reply_at: self.last_reply_at.unwrap_or(self.created_at),
        }
    }
}

#[diesel::dsl::auto_type]
fn root_activity(chat_id: i64) -> _ {
    messages::table
        .left_join(
            thread_meta::table.on(thread_meta::chat_id
                .eq(messages::chat_id)
                .and(thread_meta::thread_root_id.eq(messages::id))),
        )
        .filter(messages::chat_id.eq(chat_id))
        .filter(messages::reply_root_id.is_null())
        .filter(messages::is_published)
}

fn load_thread_updates(
    conn: &mut PgConnection,
    chat_id: i64,
    roots: &[i64],
) -> QueryResult<Vec<ThreadUpdatePayload>> {
    Ok(root_activity(chat_id)
        .filter(messages::id.eq_any(roots))
        .select(ThreadUpdateRow::as_select())
        .load(conn)?
        .into_iter()
        .map(|row| row.payload(chat_id))
        .collect())
}

/// Deletions also affect members who have not subscribed. Recheck the original
/// recipients once for the entire batch, excluding anyone who has since left.
pub(super) fn broadcast_thread_updates_to_members(
    conn: &mut PgConnection,
    ws_registry: &ConnectionRegistry,
    target_uids: &[i32],
    chat_id: i64,
    roots: &std::collections::BTreeSet<i64>,
) -> QueryResult<()> {
    if target_uids.is_empty() || roots.is_empty() {
        return Ok(());
    }
    let roots: Vec<_> = roots.iter().copied().collect();
    let (uids, updates) =
        conn.build_transaction()
            .read_only()
            .repeatable_read()
            .run(|conn| -> QueryResult<_> {
                let uids = group_membership::table
                    .filter(group_membership::chat_id.eq(chat_id))
                    .filter(group_membership::uid.eq_any(target_uids))
                    .select(group_membership::uid)
                    .load::<i32>(conn)?;
                let updates = if uids.is_empty() {
                    Vec::new()
                } else {
                    load_thread_updates(conn, chat_id, &roots)?
                };
                Ok((uids, updates))
            })?;
    for update in updates {
        ws_registry.broadcast_to_uids(&uids, Arc::new(ServerWsMessage::ThreadUpdate(update)));
    }
    Ok(())
}

#[diesel::dsl::auto_type]
fn member_states(chat_id: i64, thread_root_id: i64) -> _ {
    thread_user_states::table
        .inner_join(
            group_membership::table.on(group_membership::chat_id
                .eq(thread_user_states::chat_id)
                .and(group_membership::uid.eq(thread_user_states::uid))),
        )
        .filter(thread_user_states::chat_id.eq(chat_id))
        .filter(thread_user_states::thread_root_id.eq(thread_root_id))
}

pub fn broadcast_thread_update_to_subscribers(
    conn: &mut PgConnection,
    ws_registry: &ConnectionRegistry,
    chat_id: i64,
    thread_root_id: i64,
) -> QueryResult<()> {
    use thread_user_states as ts;
    // One statement gives the recipients and the activity the same snapshot,
    // without returning a copy of the activity for every subscriber.
    let subscribers = member_states(chat_id, thread_root_id)
        .filter(ts::subscribed)
        .select(ts::uid);
    let row = root_activity(chat_id)
        .filter(messages::id.eq(thread_root_id))
        .select((
            ThreadUpdateRow::as_select(),
            diesel::dsl::array(subscribers),
        ))
        .get_result::<(ThreadUpdateRow, Vec<i32>)>(conn)
        .optional()?;
    if let Some((activity, uids)) = row.filter(|(_, uids)| !uids.is_empty()) {
        ws_registry.broadcast_to_uids(
            &uids,
            Arc::new(ServerWsMessage::ThreadUpdate(activity.payload(chat_id))),
        );
    }
    Ok(())
}

// Removal can commit between the subscription write and this notification.
fn broadcast_new_subscription(
    conn: &mut PgConnection,
    ws_registry: &ConnectionRegistry,
    uid: i32,
    chat_id: i64,
    thread_root_id: i64,
) -> QueryResult<()> {
    use messages as m;
    use thread_meta as tm;
    use thread_user_states as ts;
    // The full state key is unique. LIMIT 1 can favor a sequential scan for
    // a heavily subscribed user in a popular thread.
    let notification = member_states(chat_id, thread_root_id)
        .filter(ts::uid.eq(uid))
        .filter(ts::subscribed)
        .left_join(
            m::table.on(m::id
                .eq(ts::thread_root_id)
                .and(m::chat_id.eq(ts::chat_id))
                .and(m::reply_root_id.is_null())
                .and(m::is_published)),
        )
        .left_join(tm::table.on(tm::chat_id.eq(m::chat_id).and(tm::thread_root_id.eq(m::id))))
        .select((
            (ts::subscribed, ts::archived, ts::muted),
            Option::<ThreadUpdateRow>::as_select(),
        ))
        .get_result::<(ThreadSubscriptionStatusResponse, Option<ThreadUpdateRow>)>(conn)
        .optional()?;
    if let Some((status, activity)) = notification {
        broadcast_subscription(ws_registry, uid, chat_id, thread_root_id, status, false);
        if let Some(activity) = activity {
            ws_registry.broadcast_to_uids(
                &[uid],
                Arc::new(ServerWsMessage::ThreadUpdate(activity.payload(chat_id))),
            );
        }
    }
    Ok(())
}

pub fn broadcast_thread_membership_changed_to_user(
    conn: &mut PgConnection,
    ws_registry: &ConnectionRegistry,
    uid: i32,
    chat_id: i64,
    thread_root_id: i64,
) -> QueryResult<()> {
    use thread_user_states as ts;
    if let Some(status) = member_states(chat_id, thread_root_id)
        .filter(ts::uid.eq(uid))
        .select((ts::subscribed, ts::archived, ts::muted))
        .get_result(conn)
        .optional()?
    {
        broadcast_subscription(ws_registry, uid, chat_id, thread_root_id, status, false);
    }
    Ok(())
}

fn broadcast_subscription(
    ws_registry: &ConnectionRegistry,
    uid: i32,
    chat_id: i64,
    thread_root_id: i64,
    status: ThreadSubscriptionStatusResponse,
    mute_only: bool,
) {
    let msg = Arc::new(ServerWsMessage::ThreadMembershipChanged(
        ThreadMembershipChangedPayload {
            status: Some(status),
            mute_only,
            thread_root_id,
            chat_id,
        },
    ));
    ws_registry.broadcast_to_uids(&[uid], msg);
}

#[derive(QueryableByName)]
#[diesel(table_name = thread_user_states)]
pub struct ThreadListRow {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pub chat_id: i64,
    #[diesel(sql_type = crate::schema::sql_types::GroupKind)]
    pub chat_kind: GroupKind,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Integer>)]
    pub dm_uid1: Option<i32>,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Integer>)]
    pub dm_uid2: Option<i32>,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pub thread_root_id: i64,
    #[diesel(sql_type = diesel::sql_types::Text)]
    pub chat_name: String,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::Text>)]
    pub chat_avatar_key: Option<String>,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pub reply_count: i64,
    #[diesel(sql_type = diesel::sql_types::Timestamptz)]
    pub last_reply_at: DateTime<Utc>,
    #[diesel(sql_type = diesel::sql_types::Timestamptz)]
    pub subscribed_at: DateTime<Utc>,
    #[diesel(sql_type = diesel::sql_types::Bool)]
    pub archived: bool,
    #[diesel(sql_type = diesel::sql_types::Bool)]
    pub muted: bool,
    #[diesel(sql_type = diesel::sql_types::Nullable<diesel::sql_types::BigInt>)]
    pub last_read_message_id: Option<i64>,
    #[diesel(sql_type = diesel::sql_types::Timestamptz)]
    pub last_reactions_read_at: DateTime<Utc>,
}

// Shared projection for the ordered inbox and the native key batch. Each
// query requires current membership even for historical subscription rows.
const THREAD_LIST_SELECT: &str = "SELECT
    ts.chat_id,
    g.kind AS chat_kind,
    g.dm_uid1,
    g.dm_uid2,
    ts.thread_root_id,
    g.name AS chat_name,
    avatar_media.storage_key AS chat_avatar_key,
    COALESCE(tm.reply_count, 0)::bigint AS reply_count,
    COALESCE(tm.last_reply_at, ts.subscribed_at) AS last_reply_at,
    ts.subscribed_at,
    ts.archived,
    ts.muted,
    ts.last_read_message_id,
    ts.last_reactions_read_at
    FROM thread_user_states ts
    JOIN group_membership gm ON gm.chat_id = ts.chat_id AND gm.uid = ts.uid
    LEFT JOIN thread_meta tm ON tm.chat_id = ts.chat_id AND tm.thread_root_id = ts.thread_root_id
    JOIN groups g ON g.id = ts.chat_id
    LEFT JOIN media avatar_media ON g.avatar_image_id = avatar_media.id AND avatar_media.deleted_at IS NULL";

pub(crate) fn load_thread_rows_by_roots(
    conn: &mut PgConnection,
    uid: i32,
    root_ids: &[i64],
) -> QueryResult<Vec<ThreadListRow>> {
    if root_ids.is_empty() {
        return Ok(Vec::new());
    }
    // The supplied roots bound this query, while membership prevents stale
    // subscriptions from exposing a chat after the viewer leaves it.
    let sql = format!(
        "{THREAD_LIST_SELECT}
        JOIN messages root_msg ON root_msg.id = ts.thread_root_id
        WHERE ts.uid = $1 AND ts.subscribed = TRUE
          AND ts.thread_root_id = ANY($2)
          AND root_msg.chat_id = ts.chat_id
          AND root_msg.reply_root_id IS NULL
          AND root_msg.has_thread = TRUE
          AND root_msg.is_published = TRUE"
    );
    sql_query(sql)
        .bind::<diesel::sql_types::Integer, _>(uid)
        .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(root_ids)
        .load(conn)
}

/// List threads the user is subscribed to, ordered by most recent reply.
pub fn get_user_threads(
    conn: &mut PgConnection,
    uid: i32,
    limit: i64,
    before_cursor: Option<DateTime<Utc>>,
    archived: bool,
    root_id: Option<i64>,
) -> Result<Vec<ThreadListRow>, diesel::result::Error> {
    // Exact root lookups use the existing root and user indexes, without scanning list pages.
    let root_filter = if root_id.is_some() {
        "AND ts.thread_root_id = $5"
    } else {
        ""
    };
    let sql = format!(
        "{THREAD_LIST_SELECT}
        WHERE ts.uid = $1
          AND ts.archived = $2
          AND ts.subscribed = TRUE
          {root_filter}
          -- Subscriptions outlive the last reply. Only legacy threads can
          -- still be active without metadata; check those roots on demand.
          AND (tm.thread_root_id IS NOT NULL OR EXISTS (
              SELECT 1 FROM messages root_msg
              WHERE root_msg.id = ts.thread_root_id AND root_msg.has_thread
          ))
          AND ($3::timestamptz IS NULL OR COALESCE(tm.last_reply_at, ts.subscribed_at) < $3)
        ORDER BY COALESCE(tm.last_reply_at, ts.subscribed_at) DESC
        LIMIT $4",
    );
    let query = sql_query(sql)
        .bind::<diesel::sql_types::Integer, _>(uid)
        .bind::<diesel::sql_types::Bool, _>(archived)
        .bind::<diesel::sql_types::Nullable<diesel::sql_types::Timestamptz>, _>(before_cursor)
        .bind::<diesel::sql_types::BigInt, _>(limit);

    match root_id {
        Some(id) => query.bind::<diesel::sql_types::BigInt, _>(id).load(conn),
        None => query.load(conn),
    }
}

#[derive(QueryableByName)]
pub struct UnreadThreadSummaryCounts {
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pub unread_thread_count: i64,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pub archived_unread_thread_count: i64,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pub unread_message_count: i64,
    #[diesel(sql_type = diesel::sql_types::BigInt)]
    pub archived_unread_message_count: i64,
}

/// Counts unread subscribed threads and unread replies for the current user.
///
/// Thread counts preserve the historical exact-count behavior. Message counts are badge-style
/// counts capped at `MAX_UNREAD_COUNT`.
pub fn get_unread_summary_counts(
    conn: &mut PgConnection,
    uid: i32,
) -> Result<UnreadThreadSummaryCounts, diesel::result::Error> {
    let query = sql_query(
        "WITH qualified_subscriptions AS MATERIALIZED (
             SELECT ts.thread_root_id, ts.archived,
                    COALESCE(ts.last_read_message_id, 0) AS last_read_message_id
             FROM thread_user_states ts
             JOIN group_membership gm ON gm.chat_id = ts.chat_id AND gm.uid = ts.uid
             JOIN messages root_msg ON root_msg.id = ts.thread_root_id AND root_msg.chat_id = ts.chat_id
             WHERE ts.uid = $1
               AND ts.subscribed = TRUE
               AND root_msg.reply_root_id IS NULL
               AND root_msg.has_thread = TRUE
               AND root_msg.is_published = TRUE
         ),
         active_unread_threads AS (
             SELECT 1 AS marker
             FROM qualified_subscriptions ts
             WHERE ts.archived = FALSE
               AND EXISTS (
                 SELECT 1
                 FROM messages m
                 WHERE m.reply_root_id = ts.thread_root_id
                   AND m.deleted_at IS NULL
                   AND m.is_published = TRUE
                   AND m.id > ts.last_read_message_id
               )
         ),
         archived_unread_threads AS (
             SELECT 1 AS marker
             FROM qualified_subscriptions ts
             WHERE ts.archived = TRUE
               AND EXISTS (
                 SELECT 1
                 FROM messages m
                 WHERE m.reply_root_id = ts.thread_root_id
                   AND m.deleted_at IS NULL
                   AND m.is_published = TRUE
                   AND m.id > ts.last_read_message_id
               )
         ),
         active_unread_messages AS (
             SELECT 1
             FROM qualified_subscriptions ts
             JOIN LATERAL (
                 SELECT 1
                 FROM messages m
                 WHERE m.reply_root_id = ts.thread_root_id
                   AND m.deleted_at IS NULL
                   AND m.is_published = TRUE
                   AND m.id > ts.last_read_message_id
                 LIMIT $2
             ) unread_message ON TRUE
             WHERE ts.archived = FALSE
             LIMIT $2
         ),
         archived_unread_messages AS (
             SELECT 1
             FROM qualified_subscriptions ts
             JOIN LATERAL (
                 SELECT 1
                 FROM messages m
                 WHERE m.reply_root_id = ts.thread_root_id
                   AND m.deleted_at IS NULL
                   AND m.is_published = TRUE
                   AND m.id > ts.last_read_message_id
                 LIMIT $2
             ) unread_message ON TRUE
             WHERE ts.archived = TRUE
             LIMIT $2
         )
         SELECT
           (SELECT COUNT(*)::bigint FROM active_unread_threads) AS unread_thread_count,
           (SELECT COUNT(*)::bigint FROM archived_unread_threads) AS archived_unread_thread_count,
           (SELECT COUNT(*)::bigint FROM active_unread_messages) AS unread_message_count,
           (SELECT COUNT(*)::bigint FROM archived_unread_messages) AS archived_unread_message_count",
    )
    .bind::<diesel::sql_types::Integer, _>(uid)
    .bind::<diesel::sql_types::BigInt, _>(MAX_UNREAD_COUNT);

    query.get_result::<UnreadThreadSummaryCounts>(conn)
}

// --- Thread list enrichment types and logic ---

/// Enrich a list of thread rows with DM peers, latest replies, user profiles,
/// and assemble the final `ListThreadsResponse`.
///
/// `rows` — the thread subscription rows (already trimmed to the page size).
/// `has_more` — whether there are more results beyond this page.
/// `root_messages` — raw root `Message` rows (no heavy enrichment needed).
/// `media` / `avatars` — URL construction for attachments and user avatars.
pub fn enrich_thread_list(
    conn: &mut PgConnection,
    rows: Vec<ThreadListRow>,
    has_more: bool,
    root_messages: Vec<Message>,
    uid: i32,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListThreadsResponse, diesel::result::Error> {
    let root_ids: Vec<i64> = rows.iter().map(|r| r.thread_root_id).collect();

    if root_ids.is_empty() {
        return Ok(ListThreadsResponse {
            threads: vec![],
            next_cursor: None,
        });
    }

    let root_msg_map: HashMap<i64, &Message> = root_messages.iter().map(|m| (m.id, m)).collect();

    // 0. Batch query: unread counts per thread (only for the returned page)
    #[derive(QueryableByName)]
    struct UnreadRow {
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        thread_root_id: i64,
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        unread_count: i64,
    }
    let unread_rows: Vec<UnreadRow> = sql_query(
        "SELECT ts.thread_root_id,
                COUNT(unread_messages.marker)::bigint AS unread_count
         FROM thread_user_states ts
         LEFT JOIN LATERAL (
             SELECT 1 AS marker
             FROM messages m
             WHERE m.reply_root_id = ts.thread_root_id
               AND m.deleted_at IS NULL
               AND m.is_published = TRUE
               AND m.id > COALESCE(ts.last_read_message_id, 0)
             LIMIT $3
         ) AS unread_messages ON TRUE
         WHERE ts.uid = $1
           AND ts.thread_root_id = ANY($2)
         GROUP BY ts.thread_root_id",
    )
    .bind::<diesel::sql_types::Integer, _>(uid)
    .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(&root_ids)
    .bind::<diesel::sql_types::BigInt, _>(MAX_UNREAD_COUNT)
    .load(conn)?;
    let unread_map: HashMap<i64, i64> = unread_rows
        .into_iter()
        .map(|r| (r.thread_root_id, r.unread_count))
        .collect();

    // 0b. Batch query: unread @mention counts per thread (for the returned page)
    #[derive(QueryableByName)]
    struct UnreadMentionRow {
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        thread_root_id: i64,
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        mention_count: i64,
    }
    let mention_rows: Vec<UnreadMentionRow> = sql_query(
        "SELECT mm.thread_root_id,
                COUNT(*)::bigint AS mention_count
         FROM message_mentions mm
         JOIN thread_user_states tus
           ON tus.chat_id = mm.chat_id
          AND tus.thread_root_id = mm.thread_root_id
          AND tus.uid = mm.mentioned_uid
         WHERE mm.mentioned_uid = $1
           AND mm.thread_root_id = ANY($2)
           AND mm.message_id > COALESCE(tus.last_read_message_id, 0)
         GROUP BY mm.thread_root_id",
    )
    .bind::<diesel::sql_types::Integer, _>(uid)
    .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(&root_ids)
    .load(conn)?;
    let mention_map: HashMap<i64, i64> = mention_rows
        .into_iter()
        .map(|r| (r.thread_root_id, r.mention_count.min(MAX_UNREAD_COUNT)))
        .collect();

    // 0c. Batch query: unread-reaction counts per thread (reactions on the
    // user's messages in each thread, aggregated per message; cursor is the
    // per-(thread, user) reaction timestamp). Rows without a thread_user_states
    // row produce no count, mirroring the mention join semantics.
    #[derive(QueryableByName)]
    struct UnreadReactionRow {
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        thread_root_id: i64,
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        reaction_count: i64,
    }
    let reaction_rows: Vec<UnreadReactionRow> = sql_query(
        "SELECT my_msgs.thread_root_id,
                COUNT(DISTINCT mr.message_id)::bigint AS reaction_count
         FROM (
             SELECT m.id AS message_id, m.chat_id AS chat_id, m.reply_root_id AS thread_root_id, m.sender_uid
             FROM messages m
             WHERE m.reply_root_id = ANY($2)
               AND m.deleted_at IS NULL
               AND m.is_published = TRUE
               AND m.sender_uid = $1
         ) my_msgs
         JOIN thread_user_states tus
           ON tus.chat_id = my_msgs.chat_id
          AND tus.thread_root_id = my_msgs.thread_root_id
          AND tus.uid = my_msgs.sender_uid
         JOIN message_reactions mr
           ON mr.message_id = my_msgs.message_id
          AND mr.user_uid <> my_msgs.sender_uid
          AND mr.created_at > tus.last_reactions_read_at
         GROUP BY my_msgs.thread_root_id",
    )
    .bind::<diesel::sql_types::Integer, _>(uid)
    .bind::<diesel::sql_types::Array<diesel::sql_types::BigInt>, _>(&root_ids)
    .load(conn)?;
    let reaction_map: HashMap<i64, i64> = reaction_rows
        .into_iter()
        .map(|r| (r.thread_root_id, r.reaction_count.min(MAX_UNREAD_COUNT)))
        .collect();

    // 2. Batch query: latest reply per thread (DISTINCT ON)
    let latest_reply_rows = messages::table
        .filter(messages::reply_root_id.eq_any(&root_ids))
        .filter(messages::deleted_at.is_null())
        .filter(messages::is_published.eq(true))
        .distinct_on(messages::reply_root_id)
        .order((messages::reply_root_id.asc(), messages::id.desc()))
        .select(Message::as_select())
        .load::<Message>(conn)?;
    let mut forward_origins =
        crate::features::messages::single_forwarding::ForwardOrigins::default();
    forward_origins.load_attribution(conn, root_messages.iter().chain(latest_reply_rows.iter()))?;

    // Collect preview and DM peer UIDs for one profile/avatar lookup.
    let mut all_uids: Vec<i32> = rows
        .iter()
        .filter_map(|row| {
            if row.chat_kind != GroupKind::Dm {
                None
            } else if row.dm_uid1 == Some(uid) {
                row.dm_uid2
            } else {
                row.dm_uid1
            }
        })
        .collect();
    for lr in &latest_reply_rows {
        all_uids.push(lr.sender_uid);
    }
    for msg in &root_messages {
        all_uids.push(msg.sender_uid);
    }

    let mut origin_uids = std::collections::HashSet::new();
    forward_origins.collect_uids(&mut origin_uids);
    all_uids.extend(origin_uids);

    // Pre-scan mentions from both root messages and latest replies
    let mut mention_uids_per_root: HashMap<i64, Vec<i32>> = HashMap::new();
    let mut mention_uids_per_reply: HashMap<i64, Vec<i32>> = HashMap::new();
    for msg in &root_messages {
        if msg.deleted_at.is_some() {
            continue;
        }
        if let Some(ref text) = msg.message {
            let uids = extract_mention_uids(text);
            all_uids.extend(&uids);
            mention_uids_per_root.insert(msg.id, uids);
        }
    }
    for lr in &latest_reply_rows {
        if let Some(ref text) = lr.message {
            let uids = extract_mention_uids(text);
            all_uids.extend(&uids);
            mention_uids_per_reply.insert(lr.id, uids);
        }
    }

    all_uids.sort_unstable();
    all_uids.dedup();

    // Single batched profile + avatar lookup
    let user_profiles = lookup_user_profiles(conn, &all_uids)?;
    let user_avatars = avatars.lookup(&all_uids);

    let make_sender = |uid: i32| -> User { build_sender(uid, &user_avatars, &user_profiles) };

    // 5. Load sticker emoji for root messages and latest replies
    let sticker_ids: Vec<i64> = latest_reply_rows
        .iter()
        .filter_map(|r| r.sticker_id)
        .chain(
            root_messages
                .iter()
                .filter(|m| m.deleted_at.is_none())
                .filter_map(|m| m.sticker_id),
        )
        .collect();
    let sticker_previews = super::message_previews::load_sticker_previews(conn, sticker_ids);

    // 6. Batch load attachment summaries for both root messages and latest replies
    let mut attachment_msg_ids: Vec<i64> = latest_reply_rows
        .iter()
        .filter(|r| r.has_attachments)
        .map(|r| r.id)
        .collect();
    for msg in &root_messages {
        if msg.deleted_at.is_none() && msg.has_attachments {
            attachment_msg_ids.push(msg.id);
        }
    }
    let attachment_preview_all_map =
        super::message_previews::load_attachment_previews(conn, &attachment_msg_ids);

    let mut pin_targets = super::message_previews::load_pin_targets(
        conn,
        root_messages.iter().chain(&latest_reply_rows),
    )?;

    // 7. Build latest reply map
    let mut latest_reply_map: HashMap<i64, MessagePreview> = HashMap::new();
    for lr in latest_reply_rows {
        let Some(thread_root_id) = lr.reply_root_id else {
            continue;
        };
        let mut preview = build_message_preview(
            MessagePreviewInput {
                metadata: lr
                    .metadata
                    .as_ref()
                    .and_then(crate::features::media::link_previews::preview_metadata),
                system_kind: lr.system_kind,
                forwarded_from_name: forward_origins.name_for(&lr, &user_profiles),
                id: lr.id,
                client_generated_id: lr.client_generated_id,
                created_at: lr.created_at,
                sender: make_sender(lr.sender_uid),
                message: lr.message,
                message_type: lr.message_type,
                sticker_id: lr.sticker_id,
                attachments: attachment_preview_all_map
                    .get(&lr.id)
                    .cloned()
                    .unwrap_or_default(),
                deleted_at: None,
                mention_source: None,
                mention_uids: mention_uids_per_reply.get(&lr.id).cloned(),
            },
            &sticker_previews,
            &user_avatars,
            &user_profiles,
        );
        preview.pin_target_preview = pin_targets.remove(&lr.id).map(Box::new);
        latest_reply_map.insert(thread_root_id, preview);
    }

    // 7. Assemble final response
    let scopes: Vec<(i64, i64)> = rows
        .iter()
        .map(|row| (row.chat_id, row.thread_root_id))
        .collect();
    let peer_receipts = read_receipts::visible_thread_receipts(conn, uid, &scopes)?;
    let next_cursor = if has_more {
        rows.last().map(|r| r.last_reply_at.to_rfc3339())
    } else {
        None
    };

    let threads: Vec<ThreadListItem> = rows
        .into_iter()
        .filter_map(|row| {
            let root_msg = root_msg_map.get(&row.thread_root_id)?;
            let mut root_preview = build_message_preview(
                MessagePreviewInput {
                    metadata: root_msg
                        .metadata
                        .as_ref()
                        .and_then(crate::features::media::link_previews::preview_metadata),
                    system_kind: root_msg.system_kind,
                    forwarded_from_name: forward_origins.name_for(root_msg, &user_profiles),
                    id: root_msg.id,
                    client_generated_id: root_msg.client_generated_id.clone(),
                    created_at: root_msg.created_at,
                    sender: make_sender(root_msg.sender_uid),
                    message: root_msg.message.clone(),
                    message_type: root_msg.message_type.clone(),
                    sticker_id: root_msg.sticker_id,
                    attachments: if root_msg.deleted_at.is_none() && root_msg.has_attachments {
                        attachment_preview_all_map
                            .get(&root_msg.id)
                            .cloned()
                            .unwrap_or_default()
                    } else {
                        vec![]
                    },
                    deleted_at: root_msg.deleted_at,
                    mention_source: None,
                    mention_uids: mention_uids_per_root.get(&root_msg.id).cloned(),
                },
                &sticker_previews,
                &user_avatars,
                &user_profiles,
            );
            root_preview.pin_target_preview = pin_targets.remove(&root_msg.id).map(Box::new);
            Some(ThreadListItem {
                chat_id: row.chat_id,
                chat_kind: row.chat_kind,
                chat_name: row.chat_name,
                chat_avatar: row
                    .chat_avatar_key
                    .as_deref()
                    .map(|key| media.public_url(key)),
                thread_root_message: root_preview,
                peer: if row.chat_kind == GroupKind::Dm {
                    let peer_uid = if row.dm_uid1 == Some(uid) {
                        row.dm_uid2
                    } else {
                        row.dm_uid1
                    };
                    peer_uid.and_then(|peer_uid| {
                        user_profiles.get(&peer_uid).map(|profile| MemberSummary {
                            uid: peer_uid,
                            username: profile.username.clone(),
                            avatar_url: user_avatars.get(&peer_uid).cloned().flatten(),
                            gender: profile.gender,
                            user_group: profile.user_group.clone(),
                        })
                    })
                } else {
                    None
                },
                last_reply: latest_reply_map.remove(&row.thread_root_id),
                reply_count: row.reply_count,
                last_reply_at: row.last_reply_at,
                unread_count: unread_map.get(&row.thread_root_id).copied().unwrap_or(0),
                unread_mentions: mention_map.get(&row.thread_root_id).copied().unwrap_or(0),
                unread_reactions: reaction_map.get(&row.thread_root_id).copied().unwrap_or(0),
                last_read_message_id: row.last_read_message_id,
                peer_last_read_message_id: peer_receipts.get(&row.thread_root_id).copied(),
                subscribed_at: row.subscribed_at,
                archived: row.archived,
                muted: row.muted,
            })
        })
        .collect();

    Ok(ListThreadsResponse {
        threads,
        next_cursor,
    })
}

pub fn set_thread_muted(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
    muted: bool,
) -> QueryResult<Option<ThreadSubscriptionStatusResponse>> {
    use thread_user_states as ts;
    diesel::update(
        ts::table
            .find((chat_id, thread_root_id, uid))
            .filter(ts::subscribed)
            .filter(ts::muted.ne(muted)),
    )
    .set(ts::muted.eq(muted))
    .returning((ts::subscribed, ts::archived, ts::muted))
    .get_result(conn)
    .optional()
}

pub fn archive_thread(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<bool, diesel::result::Error> {
    let updated = diesel::update(
        thread_user_states::table.filter(
            thread_user_states::chat_id
                .eq(chat_id)
                .and(thread_user_states::thread_root_id.eq(thread_root_id))
                .and(thread_user_states::uid.eq(uid)),
        ),
    )
    .set(thread_user_states::archived.eq(true))
    .execute(conn)?;
    Ok(updated > 0)
}

pub fn unarchive_thread(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<bool, diesel::result::Error> {
    let updated = diesel::update(
        thread_user_states::table.filter(
            thread_user_states::chat_id
                .eq(chat_id)
                .and(thread_user_states::thread_root_id.eq(thread_root_id))
                .and(thread_user_states::uid.eq(uid)),
        ),
    )
    .set(thread_user_states::archived.eq(false))
    .execute(conn)?;
    Ok(updated > 0)
}

#[cfg(test)]
mod snapshot_tests;
#[cfg(test)]
mod tests;
