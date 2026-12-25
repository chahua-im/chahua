use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::features::{
    identity::dto::users::{MemberSummary, User},
    messages::dto::MessagePreview,
};
use crate::models::GroupKind;

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadListItem {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub chat_kind: GroupKind,
    pub chat_name: String,
    pub chat_avatar: Option<String>,
    pub thread_root_message: MessagePreview,
    /// The other participant, for DM chats; `None` for regular groups.
    pub peer: Option<MemberSummary>,
    pub last_reply: Option<MessagePreview>,
    pub reply_count: i64,
    pub last_reply_at: DateTime<Utc>,
    pub unread_count: i64,
    #[schema(required = false)]
    pub unread_mentions: i64,
    #[schema(required = false)]
    pub unread_reactions: i64,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub last_read_message_id: Option<i64>,
    /// The DM peer's authorized read receipt for this thread scope.
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub peer_last_read_message_id: Option<i64>,
    pub subscribed_at: DateTime<Utc>,
    pub archived: bool,
    /// Saved preference. Archiving also silences ordinary replies.
    pub muted: bool,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListThreadsResponse {
    pub threads: Vec<ThreadListItem>,
    pub next_cursor: Option<String>,
}

#[derive(Default, Clone, Copy, serde::Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ThreadOrder {
    Oldest,
    #[default]
    Newest,
    Recent,
    MostReplies,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListThreadsQuery {
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub root_id: Option<i64>,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub before: Option<DateTime<Utc>>,
    #[serde(default)]
    pub archived: Option<bool>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListChatThreadsQuery {
    pub limit: Option<i64>,
    /// Opaque continuation for the selected ordering.
    pub cursor: Option<String>,
    #[serde(default)]
    pub include_last_reply: bool,
    #[serde(default)]
    pub order: ThreadOrder,
}

#[derive(Deserialize, utoipa::ToSchema)]
pub struct ListThreadParticipantsQuery {
    pub limit: Option<i64>,
    pub cursor: Option<i32>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MarkThreadReadBody {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListChatThreadsResponse {
    pub threads: Vec<crate::features::messages::dto::MessageResponse>,
    /// Pass as `cursor` with the same ordering.
    pub next_cursor: Option<String>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListThreadParticipantsResponse {
    pub participants: Vec<User>,
    /// Last returned UID; pass as `cursor` to continue in ascending UID order.
    pub next_cursor: Option<i32>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadThreadCountResponse {
    pub unread_thread_count: i64,
    pub archived_unread_thread_count: i64,
    pub unread_message_count: i64,
    pub archived_unread_message_count: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, diesel::Queryable, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSubscriptionStatusResponse {
    pub subscribed: bool,
    pub archived: bool,
    /// Saved preference. Archiving also silences ordinary replies.
    pub muted: bool,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadUpdatePayload {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub thread_root_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub last_reply_at: DateTime<Utc>,
    pub reply_count: i64,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMembershipChangedPayload {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub thread_root_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    /// This write changed only the mute preference, never list membership.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    pub mute_only: bool,
    /// Absolute subscription state; omitted only by older servers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ThreadSubscriptionStatusResponse>,
}
