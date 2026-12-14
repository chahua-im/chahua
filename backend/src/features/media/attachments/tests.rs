use super::dto::{AttachmentUploadPurpose, UploadUrlRequest};
use super::policy::validate_upload_request;

fn request(
    size: i64,
    purpose: Option<AttachmentUploadPurpose>,
    content_type: &str,
) -> UploadUrlRequest {
    UploadUrlRequest {
        filename: "file.bin".to_string(),
        content_type: content_type.to_string(),
        size,
        purpose,
        width: None,
        height: None,
    }
}

#[test]
fn validates_size_boundaries_and_purpose_mime_pairs() {
    assert!(validate_upload_request(
        &request(
            52_428_800,
            Some(AttachmentUploadPurpose::File),
            "application/pdf"
        ),
        52_428_800,
    )
    .is_ok());
    assert!(validate_upload_request(
        &request(0, Some(AttachmentUploadPurpose::File), "application/pdf"),
        52_428_800,
    )
    .is_err());
    assert!(matches!(
        validate_upload_request(
            &request(
                52_428_801,
                Some(AttachmentUploadPurpose::File),
                "application/pdf"
            ),
            52_428_800,
        ),
        Err(crate::errors::AppError::PayloadTooLarge(_))
    ));
    assert!(validate_upload_request(
        &request(1, Some(AttachmentUploadPurpose::Media), "application/pdf"),
        52_428_800,
    )
    .is_err());
    assert!(validate_upload_request(
        &request(1, Some(AttachmentUploadPurpose::File), "image/png"),
        52_428_800,
    )
    .is_ok());
    assert!(validate_upload_request(
        &request(1, Some(AttachmentUploadPurpose::Voice), "audio/ogg"),
        52_428_800,
    )
    .is_ok());

    assert!(matches!(
        validate_upload_request(&request(1, None, "image/png"), 52_428_800),
        Ok((_, AttachmentUploadPurpose::Media))
    ));
    assert!(matches!(
        validate_upload_request(&request(1, None, "audio/ogg"), 52_428_800),
        Ok((_, AttachmentUploadPurpose::Voice))
    ));
    assert!(matches!(
        validate_upload_request(&request(1, None, "application/pdf"), 52_428_800),
        Ok((_, AttachmentUploadPurpose::File))
    ));
}

#[test]
fn legacy_upload_url_request_without_purpose_is_accepted() {
    let request: UploadUrlRequest = serde_json::from_value(serde_json::json!({
        "filename": "photo.jpg",
        "contentType": "image/jpeg",
        "size": 1,
    }))
    .expect("legacy upload request should deserialize");

    assert!(matches!(
        validate_upload_request(&request, 52_428_800),
        Ok((_, AttachmentUploadPurpose::Media))
    ));
}
