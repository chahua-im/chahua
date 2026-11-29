use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use utoipa::ToSchema;

use crate::{dto::users::User, models::Attachment};

#[derive(Debug, Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChatAttachmentKindFilter {
    Image,
    Video,
    Other,
    All,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum AttachmentUploadPurpose {
    Media,
    Voice,
    File,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadUrlRequest {
    pub filename: String,
    pub content_type: String,
    pub size: i64,
    pub purpose: Option<AttachmentUploadPurpose>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub order: Option<i16>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListChatAttachmentsQuery {
    pub kind: ChatAttachmentKindFilter,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub before: Option<i64>,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub after: Option<i64>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AttachmentState {
    #[default]
    Available,
    Unavailable,
}

impl From<bool> for AttachmentState {
    fn from(deleted: bool) -> Self {
        if deleted {
            Self::Unavailable
        } else {
            Self::Available
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub url: String,
    #[serde(default)]
    pub state: AttachmentState,
    pub kind: String,
    pub size: i64,
    pub file_name: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSnapshot {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub external_reference: String,
    #[serde(default)]
    pub state: AttachmentState,
    pub kind: String,
    pub size: i64,
    pub file_name: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

impl From<Attachment> for AttachmentSnapshot {
    fn from(attachment: Attachment) -> Self {
        Self {
            id: attachment.id,
            external_reference: attachment.external_reference,
            state: attachment.deleted_at.is_some().into(),
            kind: attachment.kind,
            size: attachment.size,
            file_name: attachment.file_name,
            width: attachment.width,
            height: attachment.height,
        }
    }
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub message_id: i64,
    pub message_created_at: DateTime<Utc>,
    pub sender: User,
    pub url: String,
    pub kind: String,
    pub size: i64,
    pub file_name: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub order: i16,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListChatAttachmentsResponse {
    pub attachments: Vec<ChatAttachmentResponse>,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub older_cursor: Option<i64>,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub newer_cursor: Option<i64>,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentConfigResponse {
    pub max_file_size_bytes: i64,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadUrlResponse {
    pub attachment_id: String,
    pub upload_url: String,
    pub upload_headers: BTreeMap<String, String>,
}

#[cfg(test)]
mod tests {
    use super::{AttachmentResponse, AttachmentSnapshot, AttachmentState};
    use crate::dto::{messages::MessagePreviewAttachment, saved_messages::SavedAttachmentSnapshot};
    use serde_json::json;

    #[test]
    fn state_is_always_emitted_and_defaults_available_for_legacy_payloads() {
        let legacy = json!({
            "id": "1", "url": "https://example.test/attachment",
            "externalReference": "attachment", "kind": "image/png", "size": 123,
            "fileName": "image.png", "width": 320, "height": 240, "order": 0
        });
        let live: AttachmentResponse = serde_json::from_value(legacy.clone()).unwrap();
        let forwarded: AttachmentSnapshot = serde_json::from_value(legacy.clone()).unwrap();
        let saved: SavedAttachmentSnapshot = serde_json::from_value(legacy.clone()).unwrap();
        let preview: MessagePreviewAttachment =
            serde_json::from_value(json!({"kind": "image/png"})).unwrap();
        for value in [
            serde_json::to_value(live).unwrap(),
            serde_json::to_value(forwarded).unwrap(),
            serde_json::to_value(saved).unwrap(),
        ] {
            assert_eq!(value["state"], "available");
        }
        assert_eq!(
            serde_json::to_value(preview).unwrap(),
            json!({"kind": "image/png"})
        );
        let mut tombstone = legacy;
        tombstone["state"] = json!("unavailable");
        let live: AttachmentResponse = serde_json::from_value(tombstone.clone()).unwrap();
        let forwarded: AttachmentSnapshot = serde_json::from_value(tombstone.clone()).unwrap();
        let saved: SavedAttachmentSnapshot = serde_json::from_value(tombstone).unwrap();
        assert_eq!(live.state, AttachmentState::Unavailable);
        assert_eq!(forwarded.state, AttachmentState::Unavailable);
        assert_eq!(saved.attachment.state, AttachmentState::Unavailable);
        assert_eq!(live.url, "https://example.test/attachment");
        assert_eq!((live.width, live.height), (Some(320), Some(240)));
        assert_eq!(serde_json::to_value(live).unwrap()["state"], "unavailable");
    }
}
