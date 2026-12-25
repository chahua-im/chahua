use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{
    features::identity::dto::users::MemberSummary,
    models::{FriendAddVerificationMode, FriendRequestStatus},
};

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendResponse {
    pub user: MemberSummary,
    pub since: DateTime<Utc>,
}

#[derive(Debug, diesel::QueryableByName, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFriend {
    #[diesel(sql_type = diesel::sql_types::Integer)]
    pub uid: i32,
    #[diesel(sql_type = diesel::sql_types::Text)]
    pub username: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFriendsResponse {
    pub friends: Vec<ExternalFriend>,
}

/// The current user's relationship with one profile user.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendRelationshipResponse {
    pub peer_uid: i32,
    pub is_friend: bool,
    /// The canonical DM group ID, when one exists for this relationship.
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub dm_chat_id: Option<i64>,
    /// The current user has blocked `peerUid`.
    pub blocking: bool,
    /// `peerUid` has blocked the current user.
    pub blocked_by: bool,
    /// The server-authoritative decision for whether the current user can send this peer a DM.
    pub can_dm: bool,
    /// The current user has an unresolved request to `peerUid`.
    pub has_pending_outgoing_request: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListFriendsResponse {
    pub friends: Vec<FriendResponse>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateFriendRequestBody {
    pub to_uid: i32,
    /// Verification message (mode 1) or the answer to the target's question (mode 3).
    /// Ignored for `direct` mode; required for `need_message` / `question` modes.
    #[serde(default)]
    #[schema(max_length = 200)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListFriendRequestsQuery {
    pub archived: Option<bool>,
    /// Restrict the selected history to one request involving the caller.
    #[serde(default, with = "crate::serde_i64_string::opt")]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub request_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendRequestResponse {
    /// Canonical DM returned on acceptance, including an existing DM.
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub dm_chat_id: Option<i64>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub id: i64,
    pub from: MemberSummary,
    pub to: MemberSummary,
    pub status: FriendRequestStatus,
    pub created_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
    /// Verification message (mode 1) or the requester's answer (mode 3); absent for direct.
    pub message: Option<String>,
    /// Snapshot of the target's question (mode 3 only); absent otherwise.
    pub question: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum FriendRequestDirection {
    Incoming,
    Outgoing,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendRequestHistoryEntry {
    #[serde(flatten)]
    #[schema(inline)]
    pub request: FriendRequestResponse,
    /// Direction relative to the calling user.
    pub direction: FriendRequestDirection,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListFriendRequestHistoryResponse {
    pub requests: Vec<FriendRequestHistoryEntry>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PendingFriendRequestCountResponse {
    pub pending_incoming_count: i64,
}

/// A user's own friend-acceptance settings (GET /me/friend-settings).
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendSettingsResponse {
    pub mode: FriendAddVerificationMode,
    pub question: Option<String>,
}

/// Body for PUT /me/friend-settings.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFriendSettingsBody {
    pub mode: FriendAddVerificationMode,
    #[schema(max_length = 100)]
    pub question: Option<String>,
}

/// A user's global policy for publishing online and last-seen presence.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PresenceSettingsResponse {
    pub visibility: crate::models::PresenceVisibility,
    pub exception_count: i64,
}

/// Body for PUT /me/presence-settings.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePresenceSettingsBody {
    pub visibility: crate::models::PresenceVisibility,
}

/// The current user's override for publishing presence to one current friend.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendPresenceSettingsResponse {
    #[serde(rename = "override")]
    pub override_value: crate::models::FriendPresenceOverride,
}

/// Body for PUT /friends/{uid}/presence-settings.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFriendPresenceSettingsBody {
    #[serde(rename = "override")]
    pub override_value: crate::models::FriendPresenceOverride,
}

/// A user's global policy for publishing read receipts.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadReceiptSettingsResponse {
    pub visibility: crate::models::ReadReceiptVisibility,
    pub exception_count: i64,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum PrivacyExceptionKind {
    Presence,
    ReadReceipts,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyException {
    pub user: MemberSummary,
    pub share: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyExceptionsResponse {
    pub exceptions: Vec<PrivacyException>,
}

/// Body for PUT /me/read-receipt-settings.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReadReceiptSettingsBody {
    pub visibility: crate::models::ReadReceiptVisibility,
}

/// The current user's override for publishing read receipts to one current friend.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendReadReceiptSettingsResponse {
    #[serde(rename = "override")]
    pub override_value: crate::models::FriendReadReceiptOverride,
}

/// Body for PUT /friends/{uid}/read-receipt-settings.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFriendReadReceiptSettingsBody {
    #[serde(rename = "override")]
    pub override_value: crate::models::FriendReadReceiptOverride,
}

/// What a requester needs to know to render the add-friend UI for a target
/// (GET /users/:uid/friend-add-info).
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendAddInfoResponse {
    pub mode: FriendAddVerificationMode,
    /// Present only when mode is `question`.
    pub question: Option<String>,
}

#[derive(Debug, Clone, Deserialize, IntoParams, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyExceptionsQuery {
    pub kind: PrivacyExceptionKind,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendRequestReceivedPayload {
    pub from_uid: i32,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendRequestResolvedPayload {
    /// Canonical DM returned on acceptance, including an existing DM.
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub dm_chat_id: Option<i64>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub request_id: i64,
    pub status: FriendRequestStatus,
    /// The uid of the user who accepted/rejected the request.
    pub by_uid: i32,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FriendshipRemovedPayload {
    /// The uid of the user who removed the friendship.
    pub actor_uid: i32,
}
