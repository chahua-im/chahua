use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserGroupTagInfo {
    pub group_id: i32,
    pub name: Option<String>,
    pub chat_group_color: Option<String>,
    pub chat_group_color_dark: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub uid: i32,
    pub avatar_url: Option<String>,
    pub name: Option<String>,
    pub gender: i32,
    pub user_group: Option<UserGroupTagInfo>,
}

#[derive(Debug, Clone, serde::Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackOrderItem {
    pub sticker_pack_id: String,
    pub last_used_on: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStickerPackOrderItem {
    pub sticker_pack_id: String,
    pub last_used_on: i64,
    pub is_auto_sort: Option<bool>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStickerPackOrderRequest {
    pub order: Vec<UpdateStickerPackOrderItem>,
}

#[derive(Debug, Deserialize, ToSchema, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct SearchUsersQuery {
    pub q: Option<String>,
    pub limit: Option<i64>,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(value_type = Option<String>)]
    pub exclude_member_of: Option<i64>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MeResponse {
    pub uid: i32,
    pub username: String,
    /// Public profile directory with a trailing slash. Append the target UID.
    pub forum_space_url: String,
    pub avatar_url: Option<String>,
    pub gender: i32,
    pub user_group: Option<UserGroupTagInfo>,
    pub sticker_pack_order: Vec<StickerPackOrderItem>,
    pub permissions: Vec<String>,
    pub mute_group_chats_by_default: bool,
    pub mute_direct_chats_by_default: bool,
    pub show_membership_messages: bool,
    pub show_unread_message_count: bool,
    #[schema(required = false)]
    pub group_chat_write_restricted: bool,
}

/// Account-level display preferences; omitted patches retain their stored values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatSettings {
    pub show_membership_messages: bool,
    /// False (default) counts chats; true counts messages for tabs and app badges.
    pub show_unread_message_count: bool,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, ToSchema, diesel::AsChangeset)]
#[serde(rename_all = "camelCase")]
#[diesel(table_name = crate::schema::user_extra)]
pub struct UpdateChatSettings {
    pub show_membership_messages: Option<bool>,
    pub show_unread_message_count: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettingsResponse {
    pub mute_group_chats_by_default: bool,
    pub mute_direct_chats_by_default: bool,
}

#[derive(Debug, Deserialize, ToSchema, diesel::AsChangeset)]
#[serde(rename_all = "camelCase")]
#[diesel(table_name = crate::schema::user_extra)]
pub struct UpdateNotificationSettingsRequest {
    pub mute_group_chats_by_default: Option<bool>,
    pub mute_direct_chats_by_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemberSummary {
    pub uid: i32,
    pub username: Option<String>,
    pub avatar_url: Option<String>,
    pub gender: i32,
    pub user_group: Option<UserGroupTagInfo>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchUsersResponse {
    pub members: Vec<MemberSummary>,
    pub excluded: Vec<MemberSummary>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMedal {
    pub id: i32,
    pub name: String,
    pub image_url: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMemberManagement {
    pub role: crate::models::GroupRole,
    pub speaking_mode: crate::models::SpeakingMode,
    pub group_speaking_mode: crate::models::SpeakingMode,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProfileGroupMembership {
    pub name: String,
    pub joined_at: chrono::DateTime<chrono::Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub management: Option<ProfileMemberManagement>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMembershipResponse {
    pub group_membership: Option<ProfileGroupMembership>,
    pub common_group_count: i64,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserProfileResponse {
    #[serde(flatten)]
    pub user: MemberSummary,
    /// Discuz forum signature (sightml), displayed as plain text.
    pub signature: Option<String>,
    pub custom_status: Option<String>,
    pub registered_at: Option<chrono::DateTime<chrono::Utc>>,
    pub medals: Vec<ProfileMedal>,
    pub common_group_count: i64,
    pub group_membership: Option<ProfileGroupMembership>,
}

#[cfg(test)]
#[path = "users_tests.rs"]
mod tests;
