use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PresenceWatchParams {
    pub request_id: Option<u64>,
    pub user_ids: Option<Vec<i32>>,
    #[schema(schema_with = nullable_chat_ids_schema)]
    pub chat_ids: Option<Vec<String>>,
}

fn nullable_chat_ids_schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
    serde_json::from_value(serde_json::json!({
        "oneOf": [
            {"type": "array", "items": {"type": "string", "x-snowflake-id": true}},
            {"type": "null"},
        ],
    }))
    .expect("valid optional presence chat ID schema")
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TicketResponse {
    pub ticket: String,
}

/// A WebSocket connection's app-presence state.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum OnlineClientStatus {
    Active,
    Inactive,
}

/// A current WebSocket connection belonging to the authenticated user.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OnlineClientConnectionResponse {
    /// Server-assigned identifier unique to this connection.
    pub connection_id: u64,
    /// Authenticated client identifier retained by this connection.
    pub client_id: String,
    /// Most recently recorded application version for this client, when known.
    pub last_app_version: Option<String>,
    /// Current app-presence state reported by this connection.
    pub status: OnlineClientStatus,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PresenceUpdatePayload {
    pub active_connections: u32,
}

/// Privacy-filtered last-seen approximation. Boundaries are 3, 7 and 30 days.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum LastSeenBucket {
    Recently,
    WithinWeek,
    WithinMonth,
    LongAgo,
}

/// One watched user's presence. Hidden presence has only a bucket and `online: false`;
/// this suppresses the online indicator without asserting the user is offline.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserPresenceResponse {
    pub uid: i32,
    pub online: bool,
    /// Present only with exact visibility, no active connection, and a fresh connection within its away grace.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub away: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_bucket: Option<LastSeenBucket>,
}

/// Current aggregate presence for one regular group.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupPresenceResponse {
    /// Snowflake chat ID encoded as a decimal string.
    pub chat_id: String,
    pub member_count: u32,
    pub online_count: u32,
}

/// Absolute response to a `watchPresence` control message.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PresenceSnapshotPayload {
    /// Echoed only when the client supplied a correlation ID.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<u64>,
    pub users: Vec<UserPresenceResponse>,
    pub groups: Vec<GroupPresenceResponse>,
}
