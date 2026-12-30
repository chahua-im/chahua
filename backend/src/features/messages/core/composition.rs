//! Message shape, ordered upload selection and reply scope rules.

use diesel::prelude::*;

use crate::{
    errors::AppError,
    models::{Attachment, ForwardPlaceholder, MessageType},
    schema::messages as messages_schema,
};

pub(super) fn validate_reply_target(
    conn: &mut PgConnection,
    chat_id: i64,
    thread_id: Option<i64>,
    reply_to_id: i64,
) -> Result<(), AppError> {
    let reply_msg = messages_schema::table
        .filter(messages_schema::id.eq(reply_to_id))
        .filter(messages_schema::chat_id.eq(chat_id))
        .filter(messages_schema::is_published.eq(true))
        .select((messages_schema::reply_root_id, messages_schema::system_kind))
        .first::<(Option<i64>, Option<crate::models::SystemMessageKind>)>(conn)
        .optional()?;

    let Some((reply_root_id, system_kind)) = reply_msg else {
        return Err(AppError::NotFound("Reply target message not found"));
    };

    if system_kind.is_some_and(|kind| kind.is_membership()) {
        return Err(AppError::BadRequest("Cannot reply to membership messages"));
    }
    if !reply_in_scope(reply_to_id, reply_root_id, thread_id) {
        return Err(AppError::NotFound("Reply target message not found"));
    }

    Ok(())
}

pub(in crate::features::messages) fn reply_in_scope(
    reply_id: i64,
    reply_root_id: Option<i64>,
    thread_id: Option<i64>,
) -> bool {
    match thread_id {
        Some(root) => reply_id == root || reply_root_id == Some(root),
        None => reply_root_id.is_none(),
    }
}

/// Maximum attachments a single message may carry.
pub const MAX_ATTACHMENTS_PER_MESSAGE: usize = 20;

/// Parses attachment IDs while preserving the request order.
///
/// The sequence is part of the message-composition contract. Callers that
/// need a deterministic database lock order must order their query separately.
pub fn parse_attachment_ids(raw_ids: &[String]) -> Result<Vec<i64>, AppError> {
    let mut ids = std::collections::HashSet::with_capacity(raw_ids.len());
    let mut parsed = Vec::with_capacity(raw_ids.len());
    for raw in raw_ids {
        let id = raw
            .parse::<i64>()
            .map_err(|_| AppError::BadRequest("Invalid attachment ID"))?;
        if !ids.insert(id) {
            return Err(AppError::BadRequest("Invalid attachment ID"));
        }
        parsed.push(id);
    }
    if parsed.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(
            "Too many attachments (maximum of 20 allowed)",
        ));
    }
    Ok(parsed)
}

pub(in crate::features::messages) fn parse_spoilered_ids(
    raw: &[String],
    attachment_ids: &[i64],
    message_type: &MessageType,
) -> Result<Vec<i64>, AppError> {
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let ids = parse_attachment_ids(raw)?;
    // validate_message requires every attachment on text messages to be visual media.
    if !matches!(message_type, MessageType::Text)
        || ids.iter().any(|id| !attachment_ids.contains(id))
    {
        return Err(AppError::BadRequest(
            "Invalid spoilered attachment selection",
        ));
    }
    Ok(ids)
}

pub(in crate::features::messages) fn validate_text_size(
    text: Option<&str>,
) -> Result<(), AppError> {
    if text.is_some_and(|s| s.len() > crate::constants::MAX_MESSAGE_TEXT_BYTES) {
        return Err(AppError::MessageTooLarge);
    }
    Ok(())
}

/// Composition rules that need no attachment rows.
///
/// Checked before the message row is inserted so a malformed request cannot
/// reach the database and surface as a foreign-key 500, and so an idempotent
/// retry of a malformed payload is still rejected.
pub(super) fn validate_message_shape(
    message_type: &MessageType,
    message: Option<&str>,
    sticker_id: Option<i64>,
) -> Result<(), AppError> {
    validate_text_size(message)?;
    if matches!(message_type, MessageType::Placeholder)
        && message.and_then(ForwardPlaceholder::from_code).is_none()
    {
        return Err(AppError::BadRequest("Invalid placeholder reason"));
    }
    if sticker_id.is_some() && !matches!(message_type, MessageType::Sticker) {
        return Err(AppError::BadRequest(
            "Sticker ID is only valid for sticker messages",
        ));
    }
    if matches!(message_type, MessageType::Sticker) {
        if sticker_id.is_none() {
            return Err(AppError::BadRequest("Sticker ID is required"));
        }
        if message.is_some_and(|text| !text.trim().is_empty()) {
            return Err(AppError::BadRequest("Sticker messages cannot include text"));
        }
    }
    Ok(())
}

/// Single authority for message composition rules.
///
/// Every send and edit path routes through this function once the attachment
/// rows are loaded, so message-type semantics live in exactly one place.
/// Row-level attachment checks (ownership, deletion, existing linkage) stay
/// with the queries that lock those rows.
pub fn validate_message(
    message_type: &MessageType,
    message: Option<&str>,
    sticker_id: Option<i64>,
    attachments: &[Attachment],
) -> Result<(), AppError> {
    validate_message_shape(message_type, message, sticker_id)?;

    let has_text = message.is_some_and(|text| !text.trim().is_empty());
    let is_visual = |attachment: &Attachment| {
        attachment.kind.starts_with("image/") || attachment.kind.starts_with("video/")
    };

    if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(
            "Too many attachments (maximum of 20 allowed)",
        ));
    }

    match message_type {
        MessageType::Text => {
            if !has_text && attachments.is_empty() {
                Err(AppError::BadRequest("Message cannot be empty"))
            } else if attachments.iter().any(|attachment| !is_visual(attachment)) {
                Err(AppError::BadRequest(
                    "Text messages can only include images or videos",
                ))
            } else {
                Ok(())
            }
        }
        MessageType::File => {
            if has_text {
                Err(AppError::BadRequest("File messages cannot include text"))
            } else if attachments.is_empty() {
                Err(AppError::BadRequest("File messages must include a file"))
            } else {
                Ok(())
            }
        }
        MessageType::Audio => {
            if has_text || attachments.len() != 1 || !attachments[0].kind.starts_with("audio/") {
                Err(AppError::BadRequest(
                    "Voice messages require one audio attachment",
                ))
            } else {
                Ok(())
            }
        }
        MessageType::Sticker => {
            if attachments.is_empty() {
                Ok(())
            } else {
                Err(AppError::BadRequest(
                    "Sticker messages cannot include attachments",
                ))
            }
        }
        MessageType::Placeholder => {
            if attachments.is_empty() {
                Ok(())
            } else {
                Err(AppError::BadRequest(
                    "Placeholder messages cannot include attachments",
                ))
            }
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests;
