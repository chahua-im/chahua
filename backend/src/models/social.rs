use crate::db::schema;
use chrono::{DateTime, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Copy,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::FriendRequestStatus"]
#[serde(rename_all = "snake_case")]
pub enum FriendRequestStatus {
    Pending,
    /// An unresolved request archived by its recipient.
    Archived,
    Accepted,
    Rejected,
}

/// How a user wants incoming friend requests to be gated.
/// `Direct` is the default (switch off); the other variants are the three
/// "switch on" sub-modes.
#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Copy,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::FriendAddVerificationMode"]
#[serde(rename_all = "snake_case")]
pub enum FriendAddVerificationMode {
    /// Default (switch off): anyone may request; no verification message allowed.
    Direct,
    /// Switch on, mode 1: requester must attach a verification message.
    NeedMessage,
    /// Switch on, mode 2: no friend requests accepted.
    Forbid,
    /// Switch on, mode 3: requester must answer a pre-set question (manual review).
    Question,
}

/// Global policy controlling who can see an individual's online and last-seen presence.
#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Copy,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::PresenceVisibility"]
#[serde(rename_all = "lowercase")]
pub enum PresenceVisibility {
    Everyone,
    Friends,
    Nobody,
}

/// Global policy controlling who can see an individual's read receipts.
#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Copy,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::ReadReceiptVisibility"]
#[serde(rename_all = "lowercase")]
pub enum ReadReceiptVisibility {
    Friends,
    Nobody,
}

/// Per-friend refinement of the owner's global read-receipt policy.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum FriendReadReceiptOverride {
    Inherit,
    Share,
    Hide,
}

/// Per-friend refinement of the owner's global presence policy.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum FriendPresenceOverride {
    Inherit,
    Share,
    Hide,
}

/// Canonical friendship row: `uid1 < uid2`, so each pair is stored once.
#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::friendships)]
pub struct Friendship {
    pub uid1: i32,
    pub uid2: i32,
    pub initiated_by: i32,
    pub created_at: DateTime<Utc>,
    pub uid1_shares_presence: Option<bool>,
    pub uid2_shares_presence: Option<bool>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::friendships)]
pub struct NewFriendship {
    pub uid1: i32,
    pub uid2: i32,
    pub initiated_by: i32,
    pub created_at: DateTime<Utc>,
    pub uid1_shares_presence: Option<bool>,
    pub uid2_shares_presence: Option<bool>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize)]
#[diesel(table_name = schema::friend_requests)]
pub struct FriendRequest {
    pub id: i64,
    pub from_uid: i32,
    pub to_uid: i32,
    pub status: FriendRequestStatus,
    pub created_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
    /// Verification message (mode 1) or the requester's answer (mode 3); null for direct.
    pub message: Option<String>,
    /// Snapshot of the target's question (mode 3 only); null otherwise.
    pub question: Option<String>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::friend_requests)]
pub struct NewFriendRequest {
    pub id: i64,
    pub from_uid: i32,
    pub to_uid: i32,
    pub status: FriendRequestStatus,
    pub created_at: DateTime<Utc>,
    pub message: Option<String>,
    pub question: Option<String>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::blocks)]
pub struct Block {
    pub blocker_uid: i32,
    pub blocked_uid: i32,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::blocks)]
pub struct NewBlock {
    pub blocker_uid: i32,
    pub blocked_uid: i32,
    pub created_at: DateTime<Utc>,
}
