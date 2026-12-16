use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{
    features::{
        identity::dto::users::UserGroupTagInfo,
        media::{
            attachments::dto::AttachmentResponse, link_previews::dto::MessageMetadataResponse,
        },
        messages::dto::MentionInfo,
        stickers::dto::serialize_sticker_text,
    },
    models::MessageType,
};

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SavedStickerSnapshot {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    #[serde(serialize_with = "serialize_sticker_text")]
    #[schema(value_type = String, required = true)]
    pub emoji: Option<String>,
    #[serde(serialize_with = "serialize_sticker_text")]
    #[schema(value_type = String, required = true)]
    pub name: Option<String>,
    pub media_url: String,
    pub media_content_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SavedSenderSnapshot {
    pub uid: i32,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub gender: i32,
    #[serde(default)]
    pub user_group: Option<UserGroupTagInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SavedChatSnapshot {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub name: String,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SavedMessageResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_chat_id: i64,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub original_thread_root_id: Option<i64>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_message_id: i64,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub original_reply_to_message_id: Option<i64>,
    pub original_sender_uid: i32,
    pub original_created_at: DateTime<Utc>,
    pub saved_at: DateTime<Utc>,
    pub message: Option<String>,
    pub message_type: MessageType,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub forwarded_bundle_id: Option<i64>,
    pub attachments: Vec<AttachmentResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MessageMetadataResponse>,
    pub sticker: Option<SavedStickerSnapshot>,
    pub mentions: Vec<MentionInfo>,
    pub sender: SavedSenderSnapshot,
    pub chat: SavedChatSnapshot,
    pub can_locate_context: bool,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSavedMessagesResponse {
    pub saved_messages: Vec<SavedMessageResponse>,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub next_cursor: Option<i64>,
}
#[derive(Debug, Deserialize, utoipa::IntoParams, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSavedMessagesQuery {
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[param(value_type = Option<String>)]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub before: Option<i64>,
    #[serde(default)]
    pub limit: Option<i64>,
}
