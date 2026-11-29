use super::social::{FriendAddVerificationMode, PresenceVisibility};
use crate::db::schema;
use diesel::prelude::*;
use serde::Serialize;

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::activity_daily_metrics)]
pub struct ActivityDailyMetric {
    pub day: chrono::NaiveDate,
    pub active_users: i64,
    pub new_users: i64,
    pub active_clients: i64,
    pub new_clients: i64,
    pub client_rebinds: i64,
    pub stale_clients_purged: i64,
    pub legacy_subscriptions_purged: i64,
    pub updated_at: chrono::NaiveDateTime,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::activity_daily_metrics)]
pub struct NewActivityDailyMetric {
    pub day: chrono::NaiveDate,
    pub active_users: i64,
    pub new_users: i64,
    pub active_clients: i64,
    pub new_clients: i64,
    pub client_rebinds: i64,
    pub stale_clients_purged: i64,
    pub legacy_subscriptions_purged: i64,
    pub updated_at: chrono::NaiveDateTime,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::clients)]
pub struct ClientRecord {
    pub client_id: String,
    pub created_at: chrono::NaiveDateTime,
    pub last_active: chrono::NaiveDateTime,
    pub last_active_uid: i32,
    pub last_app_version: Option<String>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::clients)]
pub struct NewClientRecord {
    pub client_id: String,
    pub created_at: chrono::NaiveDateTime,
    pub last_active: chrono::NaiveDateTime,
    pub last_active_uid: i32,
    pub last_app_version: Option<String>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::user_extra)]
pub struct UserExtra {
    pub uid: i32,
    pub first_seen_at: chrono::NaiveDateTime,
    pub last_seen_at: chrono::NaiveDateTime,
    pub sticker_pack_order: serde_json::Value,
    pub verification_mode: FriendAddVerificationMode,
    pub verification_question: Option<String>,
    pub token_gen: i32,
    pub presence_visibility: PresenceVisibility,
    pub mute_group_chats_by_default: bool,
    pub mute_direct_chats_by_default: bool,
    pub show_membership_messages: bool,
    pub show_unread_message_count: bool,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::user_extra)]
pub struct NewUserExtra {
    pub uid: i32,
    pub first_seen_at: chrono::NaiveDateTime,
    pub last_seen_at: chrono::NaiveDateTime,
    pub sticker_pack_order: serde_json::Value,
    pub verification_mode: FriendAddVerificationMode,
    pub verification_question: Option<String>,
    pub presence_visibility: PresenceVisibility,
}

impl NewUserExtra {
    pub fn new(uid: i32, now: chrono::NaiveDateTime) -> Self {
        Self {
            uid,
            first_seen_at: now,
            last_seen_at: chrono::DateTime::UNIX_EPOCH.naive_utc(),
            sticker_pack_order: serde_json::json!([]),
            verification_mode: FriendAddVerificationMode::Direct,
            verification_question: None,
            presence_visibility: PresenceVisibility::Everyone,
        }
    }
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::usergroup_extra)]
pub struct UserGroupExtra {
    pub groupid: i32,
    pub chat_group_color: Option<String>,
    pub chat_group_color_dark: Option<String>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::usergroup_extra)]
pub struct NewUserGroupExtra {
    pub groupid: i32,
    pub chat_group_color: Option<String>,
    pub chat_group_color_dark: Option<String>,
}
