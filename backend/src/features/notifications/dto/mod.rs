pub mod notification_preferences;
pub mod push;

use serde::Serialize;

/// Kind of directed notification delivered to a specific user.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum NotificationType {
    Mention,
    Reply,
    Reaction,
}

/// Directed notification to a specific user about a mention, a reply to one of
/// their messages, or a reaction on one of their messages. Delivered only to
/// the affected user via the realtime WebSocket.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPayload {
    pub notification_type: NotificationType,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub message_id: i64,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub thread_root_id: Option<i64>,
    pub actor_uid: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reaction: Option<crate::features::inbox::dto::conversations::ReactionChange>,
}
