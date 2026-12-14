//! Select published topic sources for forwarding.

use diesel::prelude::*;

use crate::{
    errors::AppError,
    features::{authorization::ChatMember, messages::forwarding::MAX_FORWARD_MESSAGES},
    models::{Message, MessageType},
    schema::messages,
};

/// Include the root and published replies in source order, enforcing the bundle limit.
pub(in crate::features) fn load_topic_sources(
    conn: &mut PgConnection,
    member: &ChatMember<'_>,
    root: i64,
) -> Result<Vec<Message>, AppError> {
    let sources = messages::table
        .filter(messages::chat_id.eq(member.chat_id()))
        .filter(
            messages::reply_root_id
                .eq(root)
                .or(messages::id.eq(root).and(messages::reply_root_id.is_null())),
        )
        .filter(messages::is_published.eq(true))
        .filter(messages::deleted_at.is_null())
        .filter(messages::message_type.ne(MessageType::System))
        .order(messages::id.asc())
        .limit(MAX_FORWARD_MESSAGES as i64 + 1)
        .select(Message::as_select())
        .load(conn)?;
    if sources.len() > MAX_FORWARD_MESSAGES {
        return Err(AppError::PayloadTooLarge("Too many messages to forward"));
    }
    if sources.is_empty() {
        return Err(AppError::Gone("Forward sources unavailable"));
    }
    Ok(sources)
}
