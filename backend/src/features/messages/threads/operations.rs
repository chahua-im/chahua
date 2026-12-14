use crate::features::messages::Messages;
use std::sync::Arc;

use diesel::prelude::*;

use crate::errors::AppError;
use crate::features::chats::members::check_membership;
use crate::features::identity::avatars::AvatarService;
use crate::features::inbox::dto::conversations::{ConversationRef, ReadStateResponse};
use crate::features::inbox::unread::{
    advance::{advance_legacy, ReadScope},
    UnreadService,
};
use crate::features::media::storage::MediaStore;
use crate::features::messages::dto::threads::{
    ListChatThreadsQuery, ListChatThreadsResponse, ListThreadParticipantsQuery,
    ListThreadParticipantsResponse, ListThreadsQuery, ListThreadsResponse, MarkThreadReadBody,
    ThreadSubscriptionStatusResponse, UnreadThreadCountResponse,
};
use crate::features::messages::threads as thread_svc;
use crate::models::Message;
use crate::schema::messages;
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::pagination::validate_limit;

pub(crate) fn get_threads(
    uid: i32,
    query: ListThreadsQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListThreadsResponse, AppError> {
    let limit = validate_limit(query.limit.or(Some(20)), 50);
    let archived = query.archived.unwrap_or(false);
    let rows =
        thread_svc::get_user_threads(conn, uid, limit + 1, query.before, archived, query.root_id)?;

    let has_more = rows.len() as i64 > limit;
    let rows: Vec<_> = rows.into_iter().take(limit as usize).collect();
    build_thread_list_items(conn, rows, has_more, uid, media, avatars)
}

pub(crate) fn build_thread_list_items(
    conn: &mut PgConnection,
    rows: Vec<thread_svc::ThreadListRow>,
    has_more: bool,
    uid: i32,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListThreadsResponse, AppError> {
    let root_ids: Vec<i64> = rows.iter().map(|row| row.thread_root_id).collect();

    if root_ids.is_empty() {
        return Ok(ListThreadsResponse {
            threads: vec![],
            next_cursor: None,
        });
    }

    let root_messages: Vec<Message> = messages::table
        .filter(messages::id.eq_any(&root_ids))
        .filter(messages::reply_root_id.is_null())
        .filter(messages::has_thread.eq(true))
        .filter(messages::is_published.eq(true))
        .select(Message::as_select())
        .load(conn)?;

    Ok(thread_svc::enrich_thread_list(
        conn,
        rows,
        has_more,
        root_messages,
        uid,
        media,
        avatars,
    )?)
}

impl Messages {
    /// Load and hydrate the authorized topic in its forwarding order.
    pub async fn list_topic_forward_sources(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<Vec<crate::features::messages::dto::MessageResponse>, AppError> {
        let sources = crate::features::messages::forward_send::load_topic_sources(
            conn,
            uid,
            chat_id,
            thread_root_id,
        )?;
        crate::features::messages::core::hydrate_messages(
            conn,
            sources,
            &self.media,
            &self.avatars,
            uid,
            None,
            crate::features::messages::core::HydrationMode::ForwardSources,
        )
        .await
    }

    pub fn get_threads(
        &self,
        uid: i32,
        query: ListThreadsQuery,
        conn: &mut PgConnection,
    ) -> Result<ListThreadsResponse, AppError> {
        get_threads(uid, query, conn, &self.media, &self.avatars)
    }

    pub fn mark_thread_read(
        &self,
        uid: i32,
        thread_root_id: i64,
        body: MarkThreadReadBody,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        mark_thread_read(
            uid,
            thread_root_id,
            body,
            conn,
            &self.unread_service,
            &self.ws_registry,
        )
    }

    pub async fn get_chat_threads(
        &self,
        uid: i32,
        chat_id: i64,
        query: ListChatThreadsQuery,
        conn: &mut PgConnection,
    ) -> Result<ListChatThreadsResponse, AppError> {
        check_membership(conn, chat_id, uid)?;
        let limit = validate_limit(query.limit.or(Some(20)), 100);
        let mut roots =
            thread_svc::get_chat_threads(conn, chat_id, query.cursor, query.order, limit + 1)?;
        let has_more = roots.len() as i64 > limit;
        roots.truncate(limit as usize);
        let next_cursor = has_more.then(|| roots.last().unwrap().id.to_string());
        let threads = crate::features::messages::core::attach_metadata(
            conn,
            roots,
            &self.media,
            &self.avatars,
            uid,
        )
        .await?;
        Ok(ListChatThreadsResponse {
            threads,
            next_cursor,
        })
    }

    pub fn get_thread_participants(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        query: ListThreadParticipantsQuery,
        conn: &mut PgConnection,
    ) -> Result<ListThreadParticipantsResponse, AppError> {
        authorize_thread_in_chat(conn, chat_id, thread_root_id, uid)?;
        let exists = diesel::select(diesel::dsl::exists(
            messages::table
                .filter(messages::id.eq(thread_root_id))
                .filter(messages::has_thread.eq(true))
                .filter(messages::is_published.eq(true)),
        ))
        .get_result::<bool>(conn)?;
        if !exists {
            return Err(AppError::NotFound("Thread root message not found"));
        }
        let limit = validate_limit(query.limit, 100);
        let mut uids =
            thread_svc::get_thread_participant_uids(conn, thread_root_id, query.cursor, limit + 1)?;
        let has_more = uids.len() as i64 > limit;
        uids.truncate(limit as usize);
        let next_cursor = has_more.then(|| *uids.last().unwrap());
        let profiles = crate::features::identity::user::lookup_user_profiles(conn, &uids)?;
        let avatars = self.avatars.lookup(&uids);
        let participants = uids
            .into_iter()
            .map(|uid| crate::features::messages::core::build_sender(uid, &avatars, &profiles))
            .collect();
        Ok(ListThreadParticipantsResponse {
            participants,
            next_cursor,
        })
    }
}

/// Resolve `chat_id` from a thread root message ID, or return 404.
///
/// This only locates the thread's chat; it performs no authorization. Callers
/// MUST pass the resolved `chat_id` to `check_membership` before reading or
/// writing any thread state.
pub(crate) fn resolve_chat_id_for_thread(
    conn: &mut PgConnection,
    thread_root_id: i64,
) -> Result<i64, AppError> {
    messages::table
        .filter(messages::id.eq(thread_root_id))
        .select(messages::chat_id)
        .first(conn)
        .optional()?
        .ok_or(AppError::NotFound("Thread root message not found"))
}

/// Authorize `uid` for `thread_root_id` **within an explicitly supplied
/// `chat_id`**, rejecting a mismatch or a reply ID with 404.
///
/// Membership is verified before the thread lookup on purpose: a non-member
/// then receives 403 for every thread root alike, so the mismatch 404 cannot
/// be used to probe which chat a thread belongs to. Reversing the order would
/// let an outsider distinguish "root lives in this chat" (403) from "root
/// lives elsewhere" (404).
pub(crate) fn authorize_thread_in_chat(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<(), AppError> {
    check_membership(conn, chat_id, uid)?;
    validate_thread_in_chat(conn, chat_id, thread_root_id)
}

/// The caller must already have authorized membership, including any write lock.
pub(crate) fn validate_thread_in_chat(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
) -> Result<(), AppError> {
    let belongs_to_chat: bool = diesel::select(diesel::dsl::exists(
        messages::table.filter(
            messages::id
                .eq(thread_root_id)
                .and(messages::chat_id.eq(chat_id))
                .and(messages::reply_root_id.is_null()),
        ),
    ))
    .get_result(conn)?;

    if !belongs_to_chat {
        return Err(AppError::NotFound("Thread root message not found"));
    }

    Ok(())
}

fn load_thread_read_state(
    conn: &mut PgConnection,
    unread_service: &UnreadService,
    chat_id: i64,
    thread_root_id: i64,
    uid: i32,
) -> Result<ReadStateResponse, AppError> {
    let last_read_message_id =
        thread_svc::get_thread_last_read_message_id(conn, chat_id, thread_root_id, uid)?;
    Ok(ReadStateResponse {
        last_read_message_id,
        unread_count: thread_svc::get_thread_unread_count(
            conn,
            thread_root_id,
            uid,
            last_read_message_id,
        )?,
        unread_mentions: unread_service.count_chat_unread_mentions(
            conn,
            uid,
            chat_id,
            last_read_message_id,
            Some(thread_root_id),
        )?,
        unread_reactions: unread_service.count_chat_unread_reactions(
            conn,
            uid,
            chat_id,
            Some(thread_root_id),
        )?,
    })
}

/// Legacy top-level operation. It deliberately resolves the chat before its
/// membership check rather than applying chat-scoped root authorization.
pub(crate) fn mark_thread_read(
    uid: i32,
    thread_root_id: i64,
    body: MarkThreadReadBody,
    conn: &mut PgConnection,
    unread_service: &UnreadService,
    ws_registry: &Arc<ConnectionRegistry>,
) -> Result<ReadStateResponse, AppError> {
    advance_legacy(
        uid,
        ReadScope::UnscopedThread(thread_root_id),
        body.message_id,
        conn,
        unread_service,
        ws_registry,
    )
}

impl Messages {
    /// Legacy top-level operation. It deliberately resolves the chat before its
    /// membership check rather than applying chat-scoped root authorization.
    pub fn get_thread_read_state(
        &self,
        uid: i32,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        let chat_id = resolve_chat_id_for_thread(conn, thread_root_id)?;
        check_membership(conn, chat_id, uid)?;
        load_thread_read_state(conn, &self.unread_service, chat_id, thread_root_id, uid)
    }

    pub fn get_unread_thread_count(
        &self,
        uid: i32,
        conn: &mut PgConnection,
    ) -> Result<UnreadThreadCountResponse, AppError> {
        let counts = thread_svc::get_unread_summary_counts(conn, uid)?;
        Ok(UnreadThreadCountResponse {
            unread_thread_count: counts.unread_thread_count,
            archived_unread_thread_count: counts.archived_unread_thread_count,
            unread_message_count: counts.unread_message_count,
            archived_unread_message_count: counts.archived_unread_message_count,
        })
    }

    pub fn mark_thread_read_in_chat(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        body: MarkThreadReadBody,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        advance_legacy(
            uid,
            ReadScope::Conversation(ConversationRef {
                chat_id,
                thread_id: Some(thread_root_id),
            }),
            body.message_id,
            conn,
            &self.unread_service,
            &self.ws_registry,
        )
    }

    pub fn get_thread_read_state_in_chat(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ReadStateResponse, AppError> {
        authorize_thread_in_chat(conn, chat_id, thread_root_id, uid)?;
        load_thread_read_state(conn, &self.unread_service, chat_id, thread_root_id, uid)
    }

    pub fn subscribe_thread(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        check_membership(conn, chat_id, uid)?;

        let exists: bool = diesel::select(diesel::dsl::exists(
            messages::table.filter(
                messages::id
                    .eq(thread_root_id)
                    .and(messages::chat_id.eq(chat_id))
                    .and(messages::deleted_at.is_null())
                    .and(messages::is_published.eq(true)),
            ),
        ))
        .get_result(conn)?;

        if !exists {
            return Err(AppError::NotFound("Thread root message not found"));
        }

        let inserted = thread_svc::ensure_thread_subscription(conn, chat_id, thread_root_id, uid)?;
        if inserted {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
            thread_svc::broadcast_thread_update_to_uids(
                conn,
                &self.ws_registry,
                &[uid],
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }

    pub fn unsubscribe_thread(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        check_membership(conn, chat_id, uid)?;

        let removed = thread_svc::unsubscribe_from_thread(conn, chat_id, thread_root_id, uid)?;
        if removed {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }

    pub fn get_subscription_status(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<ThreadSubscriptionStatusResponse, AppError> {
        check_membership(conn, chat_id, uid)?;

        let state = thread_svc::get_subscription_state(conn, chat_id, thread_root_id, uid)?;
        let (subscribed, archived) = match state {
            Some((archived, subscribed)) => (subscribed, archived),
            None => (false, false),
        };

        Ok(ThreadSubscriptionStatusResponse {
            subscribed,
            archived,
        })
    }

    pub fn archive_thread(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        check_membership(conn, chat_id, uid)?;

        let updated = thread_svc::archive_thread(conn, chat_id, thread_root_id, uid)?;
        if updated {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }

    pub fn unarchive_thread(
        &self,
        uid: i32,
        chat_id: i64,
        thread_root_id: i64,
        conn: &mut PgConnection,
    ) -> Result<(), AppError> {
        check_membership(conn, chat_id, uid)?;

        let updated = thread_svc::unarchive_thread(conn, chat_id, thread_root_id, uid)?;
        if updated {
            thread_svc::broadcast_thread_membership_changed_to_user(
                conn,
                &self.ws_registry,
                uid,
                chat_id,
                thread_root_id,
            )?;
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests;
