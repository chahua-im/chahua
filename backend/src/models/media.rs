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
#[ExistingTypePath = "crate::db::schema::sql_types::MediaPurpose"]
#[serde(rename_all = "snake_case")]
pub enum MediaPurpose {
    Avatar,
    Sticker,
    Generic,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::media)]
pub struct Media {
    pub id: i64,
    pub content_type: String,
    pub storage_key: String,
    pub size: i64,
    pub created_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub file_name: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub purpose: MediaPurpose,
    pub reference: Option<String>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::media)]
pub struct NewMedia {
    pub id: i64,
    pub content_type: String,
    pub storage_key: String,
    pub size: i64,
    pub created_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub file_name: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub purpose: MediaPurpose,
    pub reference: Option<String>,
}
