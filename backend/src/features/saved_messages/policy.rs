use crate::{
    errors::AppError,
    models::{Message, MessageType},
    utils::pagination::validate_limit,
};

pub const DEFAULT_SAVED_MESSAGES_LIMIT: i64 = 30;
pub const MAX_SAVED_MESSAGES_LIMIT: i64 = 100;
pub fn ensure_message_can_be_saved(message: &Message) -> Result<(), AppError> {
    if message.deleted_at.is_some() {
        return Err(AppError::BadRequest("Cannot save deleted message"));
    }

    if !message.is_published {
        return Err(AppError::BadRequest("Cannot save unpublished message"));
    }

    if matches!(&message.message_type, MessageType::System) {
        return Err(AppError::BadRequest("Cannot save system message"));
    }

    Ok(())
}

pub fn saved_messages_limit(limit: Option<i64>) -> i64 {
    validate_limit(
        Some(limit.unwrap_or(DEFAULT_SAVED_MESSAGES_LIMIT)),
        MAX_SAVED_MESSAGES_LIMIT,
    )
}

pub fn split_saved_messages_page<T, F>(rows: Vec<T>, limit: i64, id_for: F) -> (Vec<T>, Option<i64>)
where
    F: Fn(&T) -> i64,
{
    let has_more = rows.len() as i64 > limit;
    let page = rows.into_iter().take(limit as usize).collect::<Vec<_>>();
    let next_cursor = has_more.then(|| page.last().map(id_for)).flatten();
    (page, next_cursor)
}
