use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::features::{
    chats::dto::groups::MembershipMessagePolicy,
    identity::dto::users::{ChatSettings, MemberSummary, NotificationSettingsResponse},
    inbox::dto::conversations::UnreadState,
    messages::dto::{MessagePreview, MessageResponse},
};
use crate::models::GroupKind;

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSyncQuery {
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ListSyncResetReason {
    NoBaseline,
    InvalidCursor,
    EpochChanged,
    Expired,
    AccountChanged,
    TooLarge,
}

#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSyncRemoval {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub thread_id: Option<i64>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListReadState {
    #[serde(flatten)]
    pub state: UnreadState,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>, required = true)]
    pub peer_last_read_message_id: Option<i64>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatEntry {
    #[serde(flatten)]
    pub read: ListReadState,
    pub kind: GroupKind,
    pub membership_message_policy: MembershipMessagePolicy,
    pub name: String,
    pub avatar: Option<String>,
    pub peer: Option<MemberSummary>,
    #[schema(required = false)]
    pub joined_at: DateTime<Utc>,
    pub last_message_at: Option<DateTime<Utc>>,
    pub last_message: Option<MessageResponse>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadEntry {
    #[serde(flatten)]
    pub read: ListReadState,
    pub chat_kind: GroupKind,
    pub chat_name: String,
    pub chat_avatar: Option<String>,
    pub peer: Option<MemberSummary>,
    pub thread_root_message: MessagePreview,
    pub subscribed_at: DateTime<Utc>,
    pub reply_count: i64,
    pub last_reply_at: DateTime<Utc>,
    pub last_reply: Option<MessageResponse>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EntriesResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub shared_revision: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub personal_revision: i64,
    pub chats: Vec<ChatEntry>,
    pub threads: Vec<ThreadEntry>,
    pub removed: Vec<ListSyncRemoval>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSyncResponse {
    pub cursor: String,
    pub complete: bool,
    pub reset: Option<ListSyncResetReason>,
    pub chat_settings: ChatSettings,
    pub notification_settings: NotificationSettingsResponse,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub shared_revision: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub personal_revision: i64,
    pub chats: Vec<ChatEntry>,
    pub threads: Vec<ThreadEntry>,
    /// Replace only these fields on an already cached entry. A null peer
    /// receipt is authoritative, including after a privacy change.
    pub unread_states: Vec<ListReadState>,
    pub removed: Vec<ListSyncRemoval>,
}

#[cfg(test)]
#[path = "list_sync_tests.rs"]
mod tests;
