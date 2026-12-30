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

#[tokio::test]
async fn download_requires_the_matching_public_url_and_an_available_attachment() {
    use super::AttachmentsApi;
    use crate::features::identity::avatars::{AvatarMetrics, AvatarService};
    use crate::features::media::storage::test_media_store;
    use diesel::{connection::SimpleConnection, Connection, PgConnection};
    use std::sync::Arc;

    let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
        eprintln!("skipping (WETTY_TEST_DATABASE_URL unset)");
        return;
    };
    let mut conn = PgConnection::establish(&url).unwrap();
    conn.begin_test_transaction().unwrap();
    conn.batch_execute(
        "CREATE TEMP TABLE attachments (
            id bigint PRIMARY KEY, external_reference text NOT NULL,
            file_name text NOT NULL, deleted_at timestamptz
        ) ON COMMIT DROP;
        INSERT INTO attachments VALUES
            (9007199254741101, 'attachments/one.jpg', '照片.jpg', NULL),
            (2, 'attachments/two.jpg', 'deleted.jpg', now());",
    )
    .unwrap();
    let api = AttachmentsApi::new(
        Arc::new(crate::utils::ids::new_generator(0)),
        test_media_store("https://media.example"),
        Arc::new(AvatarService::new(
            None,
            Arc::new(AvatarMetrics::new(&prometheus::Registry::new())),
        )),
        1024,
    );
    let id = 9007199254741101;
    let source = "https://media.example/attachments/one.jpg";
    for (id, url) in [
        (id, "https://other.example/attachments/one.jpg"),
        (id, "https://media.example/attachments/two.jpg"),
        (2, "https://media.example/attachments/two.jpg"),
        (3, source),
    ] {
        assert!(matches!(
            api.download_url(&mut conn, id, url).await,
            Err(crate::errors::AppError::NotFound(_))
        ));
    }
    let target = api.download_url(&mut conn, id, source).await.unwrap();
    let target = url::Url::parse(&target).unwrap();
    assert_eq!(target.path(), "/attachments/one.jpg");
    assert!(target
        .query_pairs()
        .any(|(name, value)| name == "response-content-disposition"
            && value
                == crate::features::media::storage::attachment_content_disposition("照片.jpg")));
}
