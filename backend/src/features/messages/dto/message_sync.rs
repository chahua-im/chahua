use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::features::messages::dto::{ListMessagesResponse, MessagePreview, MessageResponse};

#[derive(Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncChat {
    #[serde(
        deserialize_with = "decode_id",
        serialize_with = "crate::serde_i64_string::serialize"
    )]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncResumeParams {
    #[schema(max_items = 128)]
    pub chats: Vec<MessageSyncChat>,
    pub last: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "decode_optional_id",
        serialize_with = "crate::serde_i64_string::opt::serialize"
    )]
    #[schema(value_type = Option<String>)]
    pub priority_chat_id: Option<i64>,
    /// Resume an already displayed discovery snapshot along with its chat cursor.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "decode_optional_id",
        serialize_with = "crate::serde_i64_string::opt::serialize"
    )]
    #[schema(value_type = Option<String>)]
    pub thread_discovery_chat_id: Option<i64>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncPageParams {
    pub request_id: u64,
    #[serde(deserialize_with = "decode_id")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[serde(default, deserialize_with = "decode_optional_id")]
    #[schema(value_type = Option<String>)]
    pub thread_id: Option<i64>,
    #[serde(default, deserialize_with = "decode_optional_id")]
    #[schema(value_type = Option<String>)]
    pub before: Option<i64>,
    #[serde(default, deserialize_with = "decode_optional_id")]
    #[schema(value_type = Option<String>)]
    pub after: Option<i64>,
    #[serde(default, deserialize_with = "decode_optional_id")]
    #[schema(value_type = Option<String>)]
    pub around: Option<i64>,
    pub max: Option<i64>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct MessageSyncHello {
    pub version: u8,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct MessageSyncResumed {}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum MessageSyncChange {
    Upsert {
        appeared: bool,
        message: Box<MessageResponse>,
    },
    Delete {
        #[serde(rename = "messageId", with = "crate::serde_i64_string")]
        #[schema(value_type = String)]
        message_id: i64,
        #[serde(rename = "threadRootId", with = "crate::serde_i64_string::opt")]
        #[schema(value_type = Option<String>, required = true)]
        thread_root_id: Option<i64>,
    },
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncBatch {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub from: String,
    pub to: String,
    pub changes: Vec<MessageSyncChange>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncReady {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub cursor: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum MessageSyncResetReason {
    NoBaseline,
    InvalidCursor,
    EpochChanged,
    VisibilityChanged,
    Expired,
    TooLarge,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncReset {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub cursor: String,
    pub reason: MessageSyncResetReason,
    /// A visibility reset at the same message revision can retain inbox previews.
    /// The client must still discard timeline rows subject to the old policy.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages_unchanged: Option<bool>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncRevoked {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageSyncPageResult {
    pub request_id: u64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[schema(required = true)]
    pub at: Option<String>,
    #[schema(required = true)]
    pub page: Option<ListMessagesResponse>,
}

fn decode_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
    String::deserialize(deserializer)?
        .parse()
        .map_err(serde::de::Error::custom)
}

fn decode_optional_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<i64>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|value| value.parse().map_err(serde::de::Error::custom))
        .transpose()
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDiscoveryParams {
    pub request_id: u64,
    #[serde(deserialize_with = "decode_id")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    /// Release this chat's live projection without loading a snapshot.
    #[serde(default)]
    pub stop: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadActivity {
    pub last_reply_at: DateTime<Utc>,
    pub active_until: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warm_until: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hot_until: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActiveThread {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub thread_root_id: i64,
    /// Null for a withdrawn root that still has visible replies.
    #[schema(required = true)]
    pub root_preview: Option<MessagePreview>,
    pub reply_count: i64,
    pub activity: ThreadActivity,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDiscoverySnapshot {
    pub request_id: u64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    /// Null when the group is unavailable or the watch was stopped.
    #[schema(required = true)]
    pub at: Option<String>,
    pub server_now: DateTime<Utc>,
    pub items: Vec<ActiveThread>,
}
