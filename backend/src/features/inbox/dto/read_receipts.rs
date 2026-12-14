use serde::Serialize;
use utoipa::ToSchema;

/// The peer's last visible read receipt for one direct-message scope.
///
/// A missing value means the peer has no known receipt in that scope or their
/// policy does not permit publishing one. Receipt timestamps are intentionally
/// never exposed.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadReceiptResponse {
    #[serde(
        serialize_with = "crate::serde_i64_string::opt::serialize",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub last_read_message_id: Option<i64>,
}

/// A direct-message receipt update. Legacy connections receive an invalidation;
/// unread sync connections can receive an authorized peer cursor and revision.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadReceiptChangedPayload {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub privacy_changed: Option<bool>,
    /// Reader whose cursor advanced. Absent for legacy or privacy invalidations.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reader_uid: Option<i32>,
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub thread_root_id: Option<i64>,
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub peer_last_read_message_id: Option<i64>,
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub personal_revision: Option<i64>,
}
