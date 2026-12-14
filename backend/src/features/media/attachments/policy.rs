use super::dto::{AttachmentUploadPurpose, ListChatAttachmentsQuery, UploadUrlRequest};
use super::AttachmentMessageRow;
use crate::errors::AppError;
use crate::utils::pagination::validate_limit;

const MAX_PAGE_SIZE: i64 = 100;

/// Validates file metadata and infers the upload purpose from the content
/// type when the client omits it.
pub(super) fn validate_upload_request(
    payload: &UploadUrlRequest,
    maximum_size: i64,
) -> Result<(mime::Mime, AttachmentUploadPurpose), AppError> {
    if payload.filename.trim().is_empty() {
        return Err(AppError::BadRequest("Attachment filename is required"));
    }
    if payload.filename.chars().count() > 255 {
        return Err(AppError::BadRequest("Attachment filename is too long"));
    }
    let mime = payload
        .content_type
        .parse::<mime::Mime>()
        .map_err(|_| AppError::BadRequest("Attachment content type is invalid"))?;
    if payload.size <= 0 {
        return Err(AppError::BadRequest("Attachment size must be positive"));
    }
    if payload.size > maximum_size {
        return Err(AppError::PayloadTooLarge(
            "Attachment exceeds maximum file size",
        ));
    }
    let inferred = if mime.type_() == mime::IMAGE || mime.type_() == mime::VIDEO {
        AttachmentUploadPurpose::Media
    } else if mime.type_() == mime::AUDIO {
        AttachmentUploadPurpose::Voice
    } else {
        AttachmentUploadPurpose::File
    };
    let purpose = payload.purpose.unwrap_or(inferred);
    match purpose {
        AttachmentUploadPurpose::Media if !matches!(inferred, AttachmentUploadPurpose::Media) => {
            Err(AppError::BadRequest(
                "Media uploads must be images or videos",
            ))
        }
        AttachmentUploadPurpose::Voice if !matches!(inferred, AttachmentUploadPurpose::Voice) => {
            Err(AppError::BadRequest("Voice uploads must be audio"))
        }
        _ => Ok((mime, purpose)),
    }
}

pub(super) fn page_limit(query: &ListChatAttachmentsQuery) -> Result<i64, AppError> {
    if query.before.is_some() && query.after.is_some() {
        return Err(AppError::BadRequest(
            "before and after cursors are mutually exclusive",
        ));
    }
    Ok(validate_limit(query.limit, MAX_PAGE_SIZE))
}

/// Returns distinct messages newest first. Rows beyond the limit indicate
/// another page only if they include a different message.
pub(super) fn select_page(
    mut rows: Vec<AttachmentMessageRow>,
    limit: i64,
    ascending: bool,
) -> (Vec<AttachmentMessageRow>, bool) {
    let limit = limit as usize;
    let has_more =
        rows.len() > limit && rows[limit - 1].message_id != rows[rows.len() - 1].message_id;
    rows.truncate(limit);
    rows.dedup_by_key(|row| row.message_id);
    if ascending {
        rows.reverse();
    }
    (rows, has_more)
}

/// Returns the older and newer message IDs for pagination. A nonempty page
/// keeps a cursor back to the previous page even when there are no more results.
pub(super) fn attachment_cursors(
    messages: &[AttachmentMessageRow],
    has_more: bool,
    before: Option<i64>,
    after: Option<i64>,
) -> (Option<i64>, Option<i64>) {
    let older = if has_more || after.is_some() {
        messages.last().map(|row| row.message_id)
    } else {
        None
    };
    let newer = if has_more && after.is_some() || before.is_some() {
        messages.first().map(|row| row.message_id)
    } else {
        None
    };
    (older, newer)
}
