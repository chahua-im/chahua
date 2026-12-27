use crate::features::authorization::{Actor, ChatMember};
use std::sync::Arc;

use diesel::prelude::*;

use crate::errors::AppError;
use crate::features::identity::avatars::AvatarService;
use crate::features::inbox::dto::conversations::ReadStateResponse;
use crate::features::inbox::unread::{
    advance::{advance_legacy, ReadScope},
    UnreadService,
};
use crate::features::media::storage::MediaStore;
use crate::features::messages::dto::threads::{
    ListThreadsQuery, ListThreadsResponse, MarkThreadReadBody,
};
use crate::features::messages::threads as thread_svc;
use crate::models::Message;
use crate::schema::messages;
use crate::services::ws_registry::ConnectionRegistry;
use crate::utils::pagination::validate_limit;

/// Removal holds the exclusive chat lock through membership and subscription cleanup.
pub(super) fn subscribe(
    conn: &mut PgConnection,
    actor: &Actor,
    chat_id: i64,
    thread_root_id: i64,
) -> Result<bool, AppError> {
    conn.transaction(|conn| {
        crate::features::chats::speaking::lock_chat(conn, chat_id, false)?;
        let member = ChatMember::authorize(conn, actor, chat_id)?;
        let exists = diesel::select(diesel::dsl::exists(
            messages::table
                .find(thread_root_id)
                .filter(messages::chat_id.eq(chat_id))
                .filter(messages::deleted_at.is_null())
                .filter(messages::is_published.eq(true)),
        ))
        .get_result::<bool>(conn)?;
        if !exists {
            return Err(AppError::NotFound("Thread root message not found"));
        }
        Ok(thread_svc::ensure_thread_subscription(
            conn,
            chat_id,
            thread_root_id,
            member.uid(),
        )?)
    })
}

pub(crate) fn get_threads(
    uid: i32,
    query: ListThreadsQuery,
    conn: &mut PgConnection,
    media: &MediaStore,
    avatars: &AvatarService,
) -> Result<ListThreadsResponse, AppError> {
    let limit = validate_limit(query.limit.or(Some(20)), 50);
    let archived = query.archived.unwrap_or(false);
    // Keep membership and the later preview and unread reads at the same point in time.
    conn.build_transaction()
        .read_only()
        .repeatable_read()
        .run(|conn| {
            let mut rows = thread_svc::get_user_threads(
                conn,
                uid,
                limit + 1,
                query.before,
                archived,
                query.root_id,
            )?;
            let has_more = rows.len() as i64 > limit;
            rows.truncate(limit as usize);
            build_thread_list_items(conn, rows, has_more, uid, media, avatars)
        })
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

/// Resolve `chat_id` from a thread root message ID, or return 404.
///
/// This only locates the thread's chat; it performs no authorization. Callers
/// MUST authorize membership for the resolved chat before reading or writing
/// any thread state.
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

/// Authorize `actor` for `thread_root_id` **within an explicitly supplied
/// `chat_id`**, rejecting a mismatch or a reply ID with 404.
///
/// Membership is verified before the thread lookup on purpose: a non-member
/// then receives 403 for every thread root alike, so the mismatch 404 cannot
/// be used to probe which chat a thread belongs to. Reversing the order would
/// let an outsider distinguish "root lives in this chat" (403) from "root
/// lives elsewhere" (404).
pub(crate) fn authorize_thread_in_chat<'a>(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_root_id: i64,
    actor: &'a Actor,
) -> Result<ChatMember<'a>, AppError> {
    let member = ChatMember::authorize(conn, actor, chat_id)?;
    validate_thread_in_chat(conn, member.chat_id(), thread_root_id)?;
    Ok(member)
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

pub(super) fn load_thread_read_state(
    conn: &mut PgConnection,
    unread_service: &UnreadService,
    member: &ChatMember<'_>,
    thread_root_id: i64,
) -> Result<ReadStateResponse, AppError> {
    let chat_id = member.chat_id();
    let uid = member.uid();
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

#[cfg(test)]
mod tests;
