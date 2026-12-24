use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::features::identity::dto::users::StickerPackOrderItem;
use crate::models::StickerPackVisibility;

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateStickerFromMessageBody {
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::deserialize_str")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub message_id: i64,
    pub emoji: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateStickerPackBody {
    pub name: String,
    pub description: Option<String>,
    /// Defaults to public when omitted, including requests from older clients.
    #[serde(default)]
    #[schema(default = "public")]
    pub visibility: StickerPackVisibility,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStickerPackBody {
    pub name: Option<String>,
    pub description: Option<String>,
    /// Omit to keep the current visibility. Explicit null is invalid.
    #[serde(default, deserialize_with = "deserialize_visibility_update")]
    #[schema(value_type = StickerPackVisibility, required = false)]
    pub visibility: Option<StickerPackVisibility>,
}

#[derive(utoipa::ToSchema)]
#[allow(dead_code)]
pub struct PostStickerMultipart {
    /// Sticker image file
    pub file: Vec<u8>,
    /// Emoji for the sticker
    pub emoji: Option<String>,
    /// Optional sticker name
    pub name: Option<String>,
}

fn deserialize_visibility_update<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<StickerPackVisibility>, D::Error> {
    StickerPackVisibility::deserialize(deserializer).map(Some)
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[schema(as = StickersStickerMediaResponse)]
#[serde(rename_all = "camelCase")]
pub struct StickerMediaResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub url: String,
    pub content_type: String,
    pub size: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

// Older clients decode sticker captions as non-null strings. Keep nullable
// storage and snapshot reads, and normalize only the outgoing JSON.
pub(in crate::features) fn serialize_sticker_text<S: serde::Serializer>(
    value: &Option<String>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(value.as_deref().unwrap_or_default())
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerSummary {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub media: StickerMediaResponse,
    #[serde(serialize_with = "serialize_sticker_text")]
    #[schema(value_type = String, required = true)]
    pub emoji: Option<String>,
    #[serde(serialize_with = "serialize_sticker_text")]
    #[schema(value_type = String, required = true)]
    pub name: Option<String>,
    pub created_at: DateTime<Utc>,
    pub is_favorited: bool,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackPreviewSticker {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub media: StickerMediaResponse,
    #[serde(serialize_with = "serialize_sticker_text")]
    #[schema(value_type = String, required = true)]
    pub emoji: Option<String>,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackSummary {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub owner_uid: i32,
    pub owner_name: Option<String>,
    pub name: String,
    pub description: Option<String>,
    pub visibility: StickerPackVisibility,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub sticker_count: i64,
    pub is_subscribed: bool,
    pub preview_sticker: Option<StickerPackPreviewSticker>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackDetailResponse {
    #[serde(flatten)]
    #[schema(inline)]
    pub pack: StickerPackSummary,
    pub stickers: Vec<StickerSummary>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerDetailResponse {
    #[serde(flatten)]
    #[schema(inline)]
    pub sticker: StickerSummary,
    pub pack: Option<StickerPackSummary>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackListResponse {
    pub packs: Vec<StickerPackSummary>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteStickerListResponse {
    pub stickers: Vec<StickerSummary>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerSearchShortcutsResponse {
    pub emojis: Vec<String>,
    pub max_age_seconds: u32,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickersSearchParams {
    /// Nonempty literal name fragment or emoji.
    pub q: String,
    /// Additional whole emoji matched by the client's localized keyword index.
    #[serde(default)]
    pub emojis: Vec<String>,
    #[serde(default = "default_search_limit")]
    pub limit: i64,
    #[serde(default)]
    pub offset: i64,
}

fn default_search_limit() -> i64 {
    40
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerSearchItem {
    #[serde(flatten)]
    #[schema(inline)]
    pub sticker: StickerSummary,
    /// Absent when only the favorite is accessible.
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub pack_id: Option<i64>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerSearchResponse {
    pub stickers: Vec<StickerSearchItem>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum StickerPackSort {
    Subscribers,
    #[default]
    Trending,
    Latest,
}

#[derive(Debug, Deserialize, utoipa::IntoParams, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct StickerPackDiscoveryQuery {
    /// Literal substring of the name or description, trimmed; at most 255 characters.
    #[param(max_length = 255)]
    pub q: Option<String>,
    /// Sort by current subscribers, subscriptions in the last 30 days, or pack creation time.
    #[serde(default)]
    #[param(default = "trending")]
    pub sort: StickerPackSort,
    /// Number of packs to return.
    #[serde(default = "default_discovery_limit")]
    #[param(default = 20, minimum = 1, maximum = 50)]
    pub limit: i64,
    /// Number of matching packs to skip.
    #[serde(default)]
    #[param(default = 0, minimum = 0)]
    pub offset: i64,
}

fn default_discovery_limit() -> i64 {
    20
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackDiscoveryItem {
    #[serde(flatten)]
    #[schema(inline)]
    pub pack: StickerPackSummary,
    pub subscriber_count: i64,
    pub recent_subscriber_count: i64,
    pub preview_stickers: Vec<StickerPackPreviewSticker>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackDiscoveryResponse {
    pub packs: Vec<StickerPackDiscoveryItem>,
    pub has_more: bool,
    pub recent_window_days: i64,
    pub stats_updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackSubscriptionChange {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub pack_id: i64,
    pub is_subscribed: bool,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackOrderUpdatePayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription: Option<StickerPackSubscriptionChange>,
    pub order: Vec<StickerPackOrderItem>,
}

fn patch_field<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(d).map(Some)
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct UpdateStickerBody {
    #[serde(default, deserialize_with = "patch_field")]
    #[schema(value_type=Option<String>,required=false)]
    pub emoji: Option<Option<String>>,
    #[serde(default, deserialize_with = "patch_field")]
    #[schema(value_type=Option<String>,required=false)]
    pub name: Option<Option<String>>,
}
#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StickerPackChangedPayload {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(schema_with = crate::serde_i64_string::schema)]
    pub pack_id: i64,
    pub visibility: StickerPackVisibility,
    pub deleted: bool,
    pub deleted_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub name: String,
    pub description: Option<String>,
    pub sticker_count: i64,
    pub preview_stickers: Vec<StickerPackPreviewSticker>,
    pub content_changed: bool,
}

impl StickerPackChangedPayload {
    pub(super) fn private_notice(&self) -> Self {
        Self {
            pack_id: self.pack_id,
            visibility: self.visibility,
            name: self.name.clone(),
            updated_at: self.updated_at,
            deleted: self.deleted,
            deleted_at: self.deleted_at,
            description: None,
            sticker_count: 0,
            preview_stickers: Vec::new(),
            content_changed: false,
        }
    }
}

#[cfg(test)]
#[path = "dto_tests.rs"]
mod tests;
