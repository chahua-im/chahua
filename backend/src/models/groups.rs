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
#[ExistingTypePath = "crate::db::schema::sql_types::MembershipMessageVisibility"]
#[serde(rename_all = "camelCase")]
pub enum MembershipMessageVisibility {
    Members,
    Admins,
    Nobody,
}

impl MembershipMessageVisibility {
    pub fn allows(self, role: Option<&GroupRole>) -> bool {
        match self {
            Self::Members => role.is_some(),
            Self::Admins => role == Some(&GroupRole::Admin),
            Self::Nobody => false,
        }
    }
}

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
#[ExistingTypePath = "crate::db::schema::sql_types::GroupVisibility"]
#[serde(rename_all = "snake_case")]
pub enum GroupVisibility {
    Public,
    SemiPublic,
    Private,
}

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
#[ExistingTypePath = "crate::db::schema::sql_types::GroupKind"]
#[serde(rename_all = "snake_case")]
pub enum GroupKind {
    Group,
    Dm,
}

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
#[ExistingTypePath = "crate::db::schema::sql_types::GroupJoinReason"]
#[serde(rename_all = "snake_case")]
pub enum GroupJoinReason {
    Other,
    Creator,
    InviteCode,
    DirectInvite,
}

#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::GroupRole"]
#[serde(rename_all = "snake_case")]
pub enum GroupRole {
    Member,
    Admin,
}

/// Ordered from least to most restrictive; group and member limits compose by max.
#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Copy,
    Default,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::SpeakingMode"]
#[serde(rename_all = "camelCase")]
pub enum SpeakingMode {
    #[default]
    Unrestricted,
    ThreadsOnly,
    RepliesOnly,
    ReadOnly,
}

#[derive(
    diesel_derive_enum::DbEnum,
    Debug,
    Clone,
    Serialize,
    Deserialize,
    PartialEq,
    Eq,
    utoipa::ToSchema,
)]
#[ExistingTypePath = "crate::db::schema::sql_types::InviteType"]
#[serde(rename_all = "snake_case")]
pub enum InviteType {
    Generic,
    Targeted,
    Membership,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::groups)]
pub struct Group {
    pub id: i64,
    pub name: String,
    pub description: Option<String>,
    pub avatar_image_id: Option<i64>,
    pub created_at: DateTime<Utc>,
    pub visibility: GroupVisibility,
    pub last_message_id: Option<i64>,
    pub last_message_at: Option<DateTime<Utc>>,
    pub kind: GroupKind,
    /// Canonical min uid of the DM pair; `None` for non-DM groups.
    pub dm_uid1: Option<i32>,
    /// Canonical max uid of the DM pair; `None` for non-DM groups.
    pub dm_uid2: Option<i32>,
    pub membership_message_visibility: MembershipMessageVisibility,
    pub speaking_mode: SpeakingMode,
}

/// For inserting a group. Set `id` and `created_at` (e.g. `Utc::now()`) when not relying on DB defaults.
#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::groups)]
pub struct NewGroup {
    pub id: i64,
    pub name: String,
    pub description: Option<String>,
    pub avatar_image_id: Option<i64>,
    pub created_at: DateTime<Utc>,
    pub visibility: GroupVisibility,
    pub kind: GroupKind,
    pub dm_uid1: Option<i32>,
    pub dm_uid2: Option<i32>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::group_membership)]
pub struct GroupMembership {
    pub chat_id: i64,
    pub uid: i32,
    pub role: GroupRole,
    pub joined_at: DateTime<Utc>,
    pub last_read_message_id: Option<i64>,
    pub muted_until: Option<DateTime<Utc>>,
    pub join_reason: GroupJoinReason,
    pub join_reason_extra: Option<serde_json::Value>,
    pub mute_override: Option<bool>,
    pub speaking_mode: SpeakingMode,
}

/// For inserting a membership. Use `"member"` and `Utc::now()` for `role` and `joined_at` to match DB defaults.
#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::group_membership)]
pub struct NewGroupMembership {
    pub chat_id: i64,
    pub uid: i32,
    pub role: GroupRole,
    pub joined_at: DateTime<Utc>,
    pub join_reason: GroupJoinReason,
    pub join_reason_extra: Option<serde_json::Value>,
    pub last_read_message_id: Option<i64>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize)]
#[diesel(table_name = schema::invites)]
pub struct Invite {
    pub id: i64,
    pub code: String,
    pub chat_id: i64,
    pub invite_type: InviteType,
    pub creator_uid: Option<i32>,
    pub target_uid: Option<i32>,
    pub required_chat_id: Option<i64>,
    pub created_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub used_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::invites)]
pub struct NewInvite {
    pub id: i64,
    pub code: String,
    pub chat_id: i64,
    pub invite_type: InviteType,
    pub creator_uid: Option<i32>,
    pub target_uid: Option<i32>,
    pub required_chat_id: Option<i64>,
    pub created_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub used_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, AsChangeset)]
#[diesel(table_name = schema::groups)]
pub struct UpdateGroup {
    pub name: Option<String>,
    pub description: Option<String>,
    pub visibility: Option<GroupVisibility>,
}
