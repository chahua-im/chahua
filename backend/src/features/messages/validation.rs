use super::metadata::*;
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
