pub mod forward;
pub mod message_sync;
pub mod pins;
pub mod threads;

#[cfg(test)]
#[path = "messages_tests.rs"]
mod tests;

use crate::features::messages::message_search::MessageSearchSort;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{
    features::{
        identity::dto::users::User,
        media::{
            attachments::dto::{AttachmentResponse, AttachmentSnapshot},
            link_previews::dto::{
                MessageMetadataInput, MessageMetadataResponse, StoredMessageMetadata,
            },
        },
        stickers::dto::{serialize_sticker_text, StickerSummary},
    },
    models::MessageType,
};

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateMessageBody {
    /// At most 65,536 UTF-8 bytes including Markdown and mention tokens.
    pub message: Option<String>,
    pub message_type: MessageType,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(value_type = Option<String>)]
    pub sticker_id: Option<i64>,
    pub client_generated_id: String,
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[schema(value_type = Option<String>)]
    pub reply_to_id: Option<i64>,
    /// Uploaded attachment IDs in display order; allocation-time order is replaced.
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    /// Subset of attachmentIds to mask. On edit, omission preserves retained masks and [] clears them.
    pub spoilered_attachment_ids: Option<Vec<String>>,
    #[serde(default)]
    pub metadata: Option<MessageMetadataInput>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMessageBody {
    /// At most 65,536 UTF-8 bytes including Markdown and mention tokens.
    pub message: String,
    /// Complete attachment selection in display order, including retained uploads.
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    /// Subset of attachmentIds to mask. On edit, omission preserves retained masks and [] clears them.
    pub spoilered_attachment_ids: Option<Vec<String>>,
    #[serde(default)]
    pub metadata: Option<MessageMetadataInput>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BulkDeleteMessagesBody {
    #[serde(deserialize_with = "crate::serde_i64_string::vec::deserialize")]
    #[schema(value_type = Vec<String>, min_items = 1, max_items = 100)]
    pub message_ids: Vec<i64>,
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MentionInfo {
    pub uid: i32,
    pub username: Option<String>,
    pub avatar_url: Option<String>,
    pub gender: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_group: Option<crate::features::identity::dto::users::UserGroupTagInfo>,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadInfo {
    /// Creation time of the latest published, non-deleted, non-system reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_reply_at: Option<DateTime<Utc>>,
    /// Latest visible ordinary reply, when requested by the chat thread browser.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_reply: Option<Box<MessagePreview>>,
    /// Present for active roots in watched sync batches and the chat thread browser.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<message_sync::ThreadActivity>,
    /// Published, non-deleted replies, excluding system messages.
    pub reply_count: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedFromInfo {
    pub sender: User,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_chat_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_message_id: i64,
    /// Preview of the original reply target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_reply_to: Option<Box<MessagePreview>>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardMessageBody {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub source_chat_id: i64,
    pub client_generated_id: String,
    #[serde(default, with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub thread_id: Option<i64>,
    /// User confirmed replacing pending audio or excessive nesting with immutable placeholders.
    #[serde(default)]
    pub allow_placeholders: bool,
}

/// Stable destinations and context for the target named in a system message.
#[derive(Debug, Default, Serialize, Deserialize, Clone, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SystemMessageLinks {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<i32>,
    /// Name of the affected member when the speaking restriction changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_name: Option<String>,
    /// The new group or personal setting, before combining restrictions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaking_mode: Option<crate::models::SpeakingMode>,
    #[serde(
        default,
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub message_id: Option<i64>,
    /// Whole days from the root (started) or previous published reply (revived) to the triggering reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_interval_days: Option<i64>,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageResponse {
    /// Current target of a pin or unpin notice, expanded one level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_target_preview: Option<Box<MessagePreview>>,
    /// Audio still awaiting a final transcode result.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub audio_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_kind: Option<crate::models::SystemMessageKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_links: Option<SystemMessageLinks>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forwarded_from: Option<ForwardedFromInfo>,
    /// The original reply target is available in this message's chat and thread scope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_jump_to_original_reply: Option<bool>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MessageMetadataResponse>,
    pub message_type: MessageType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sticker: Option<StickerSummary>,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub reply_root_id: Option<i64>,
    pub client_generated_id: String,
    pub sender: User,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub created_at: DateTime<Utc>,
    pub is_edited: bool,
    pub is_deleted: bool,
    pub has_attachments: bool,
    /// Present only while at least one published, non-deleted, non-system reply exists.
    pub thread_info: Option<ThreadInfo>,
    /// Display-only reply count captured from the forwarded source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_thread_reply_count: Option<i64>,
    /// Current root preview for a thread notice. Absent when the discussion no longer exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_target_preview: Option<Box<MessagePreview>>,
    pub reply_to_message: Option<Box<MessagePreview>>,
    pub attachments: Vec<AttachmentResponse>,
    pub reactions: Vec<ReactionSummary>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<MentionInfo>,
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub forwarded_bundle_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forwarded_preview: Option<ForwardedMessagesPreviewResponse>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageIdConflictResponse {
    pub code: &'static str,
    pub existing_message: Box<MessageResponse>,
}

impl MessageIdConflictResponse {
    pub(crate) fn new(existing_message: Box<MessageResponse>) -> Self {
        Self {
            code: "clientGeneratedIdConflict",
            existing_message,
        }
    }
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardMessagesBody {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub source_chat_id: i64,
    #[serde(deserialize_with = "crate::serde_i64_string::vec::deserialize")]
    #[schema(value_type = Vec<String>, min_items = 2, max_items = 100)]
    pub message_ids: Vec<i64>,
    pub client_generated_id: String,
    /// Destination thread root; omit to send to the chat timeline.
    #[serde(default, with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub thread_id: Option<i64>,
    /// User confirmed replacing pending audio or excessive nesting with immutable placeholders.
    #[serde(default)]
    pub allow_placeholders: bool,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedMessagesPreviewResponse {
    pub total: usize,
    pub contains_forwarded_messages: bool,
    pub messages: Vec<ForwardedMessagePreviewResponse>,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedMessagePreviewResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forwarded_thread_reply_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MessageMetadataResponse>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_message_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_chat_id: i64,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub sender: User,
    pub original_created_at: DateTime<Utc>,
    pub attachments: Vec<MessagePreviewAttachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sticker: Option<MessagePreviewSticker>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<MentionInfo>,
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedMessagesPreviewSnapshot {
    pub total: usize,
    pub contains_forwarded_messages: bool,
    pub messages: Vec<ForwardedMessagePreviewSnapshot>,
}

/// Compact immutable data needed to render a forwarded-bundle preview.
#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedMessagePreviewSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_thread_reply_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MessageMetadataResponse>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_message_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_chat_id: i64,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub sender_uid: i32,
    pub original_created_at: DateTime<Utc>,
    pub attachments: Vec<MessagePreviewAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sticker: Option<MessagePreviewSticker>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mention_uids: Vec<i32>,
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ForwardedBundlePayloadItem {
    MessageSnapshot {
        #[serde(flatten)]
        snapshot: ForwardedMessageSnapshot,
    },
    ForwardedBundleRef {
        #[serde(flatten)]
        bundle_ref: ForwardedBundleRefSnapshot,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedMessageSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_thread_reply_count: Option<i64>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_message_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_chat_id: i64,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub sender_uid: i32,
    pub original_created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sticker: Option<ForwardedStickerSnapshot>,
    pub reply: Option<ForwardedReplySnapshot>,
    pub attachments: Vec<AttachmentSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Box<StoredMessageMetadata>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mention_uids: Vec<i32>,
}

/// Sticker metadata stored in a forwarded bundle. ID-only records can also be read.
#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedStickerSnapshot {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub details: Option<ForwardedStickerSnapshotDetails>,
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedStickerSnapshotDetails {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub media_id: i64,
    pub media_storage_key: String,
    pub emoji: Option<String>,
    pub name: Option<String>,
    pub created_at: DateTime<Utc>,
    pub content_type: String,
    pub size: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

/// Internal replies reference a bundle item. External replies carry their send-time summary.
#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ForwardedReplySnapshot {
    // Preserve the original wire tag so older clients and stored bundles remain readable.
    #[serde(rename = "redacted")]
    External {
        #[serde(
            default,
            rename = "externalPreview",
            skip_serializing_if = "Option::is_none"
        )]
        preview: Option<Box<MessagePreview>>,
    },
    Internal {
        #[serde(rename = "originalMessageId", with = "crate::serde_i64_string")]
        #[schema(value_type = String)]
        original_message_id: i64,
    },
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ForwardedReplyResponse {
    // Preserve the original wire tag so older clients and stored bundles remain readable.
    #[serde(rename = "redacted")]
    External {
        #[serde(
            default,
            rename = "externalPreview",
            skip_serializing_if = "Option::is_none"
        )]
        preview: Option<Box<MessagePreview>>,
    },
    Internal {
        #[serde(rename = "originalMessageId", with = "crate::serde_i64_string")]
        #[schema(value_type = String)]
        original_message_id: i64,
        preview: Box<ForwardedMessagePreviewResponse>,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedBundleRefSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_thread_reply_count: Option<i64>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_message_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_chat_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub forwarded_bundle_id: i64,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub sender_uid: i32,
    pub original_created_at: DateTime<Utc>,
    pub reply: Option<ForwardedReplySnapshot>,
    pub preview: ForwardedMessagesPreviewSnapshot,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedMessagesResponse {
    pub total: usize,
    pub messages: Vec<ForwardedMessageResponse>,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedMessageResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forwarded_thread_reply_count: Option<i64>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_message_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub original_chat_id: i64,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub sender: User,
    pub original_created_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sticker: Option<StickerSummary>,
    pub reply: Option<ForwardedReplyResponse>,
    pub attachments: Vec<AttachmentResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MessageMetadataResponse>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<MentionInfo>,
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub forwarded_bundle_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forwarded_preview: Option<ForwardedMessagesPreviewResponse>,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListMessagesResponse {
    pub membership_message_policy: crate::features::chats::dto::groups::MembershipMessagePolicy,
    pub chat_settings: crate::features::identity::dto::users::ChatSettings,
    pub messages: Vec<MessageResponse>,
    /// Deprecated: use `older_cursor` / `olderCursor` instead.
    ///
    /// This is the cursor to fetch older messages with the `before` query
    /// parameter. It remains during the API transition for compatibility.
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub next_cursor: Option<i64>,
    /// Deprecated: use `newer_cursor` / `newerCursor` instead.
    ///
    /// This is the cursor to fetch newer messages with the `after` query
    /// parameter. It remains during the API transition for compatibility.
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub prev_cursor: Option<i64>,
    /// Cursor to fetch older messages with the `before` query parameter.
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub older_cursor: Option<i64>,
    /// Cursor to fetch newer messages with the `after` query parameter.
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub newer_cursor: Option<i64>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchMessagesResponse {
    pub messages: Vec<MessageResponse>,
    pub next_offset: Option<usize>,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionReactor {
    pub uid: i32,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort_index: Option<i32>,
}

#[derive(Debug, Serialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionSummary {
    pub emoji: String,
    pub count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reacted_by_me: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reactors: Option<Vec<ReactionReactor>>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionDetailGroup {
    pub emoji: String,
    pub reactors: Vec<ReactionReactor>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionDetailResponse {
    pub reactions: Vec<ReactionDetailGroup>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagePreviewSticker {
    #[serde(serialize_with = "serialize_sticker_text")]
    #[schema(value_type = String, required = true)]
    pub emoji: Option<String>,
    #[serde(serialize_with = "serialize_sticker_text")]
    #[schema(value_type = String, required = true)]
    pub name: Option<String>,
}

impl From<&crate::features::stickers::dto::StickerSummary> for MessagePreviewSticker {
    fn from(value: &crate::features::stickers::dto::StickerSummary) -> Self {
        Self {
            emoji: value.emoji.clone(),
            name: value.name.clone(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagePreviewAttachment {
    pub kind: String,
    /// Display name for a single file, omitted for media, grouped files and push notifications.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessagePreview {
    /// Current target of a pin or unpin notice, expanded one level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(no_recursion)]
    pub pin_target_preview: Option<Box<MessagePreview>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MessageMetadataResponse>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_kind: Option<crate::models::SystemMessageKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_links: Option<SystemMessageLinks>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_from_name: Option<String>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub id: i64,
    pub client_generated_id: String,
    pub created_at: DateTime<Utc>,
    pub sender: User,
    pub message: Option<String>,
    pub message_type: MessageType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sticker: Option<MessagePreviewSticker>,
    pub attachments: Vec<MessagePreviewAttachment>,
    pub is_deleted: bool,
    pub mentions: Vec<MentionInfo>,
}

#[derive(Debug, serde::Deserialize, utoipa::IntoParams, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct ListMessagesQuery {
    /// Cursor: fetch messages before this ID
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[param(value_type = Option<String>)]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub before: Option<i64>,
    /// Cursor: fetch messages around this ID
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[param(value_type = Option<String>)]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub around: Option<i64>,
    /// Cursor: fetch messages after this ID
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[param(value_type = Option<String>)]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub after: Option<i64>,
    /// Max number of messages to return
    #[serde(default)]
    pub max: Option<i64>,
    /// Thread root ID to filter by
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[param(value_type = Option<String>)]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub thread_id: Option<i64>,
}

#[derive(Debug, serde::Deserialize, utoipa::IntoParams, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchMessagesQuery {
    pub q: String,
    #[serde(default)]
    pub sort: Option<MessageSearchSort>,
    pub limit: Option<i64>,
    pub offset: Option<usize>,
}

impl SearchMessagesQuery {
    pub fn into_filtered(self, chat_id: i64) -> FilteredSearchMessagesQuery {
        FilteredSearchMessagesQuery {
            q: Some(self.q),
            chat_id: Some(chat_id),
            sort: self.sort,
            limit: self.limit,
            offset: self.offset,
            ..Default::default()
        }
    }
}

#[derive(Debug, Default, serde::Deserialize, utoipa::IntoParams, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct FilteredSearchMessagesQuery {
    /// Keyword, non-empty after normalization. Omit for a filter-only search.
    pub q: Option<String>,
    /// One chat the requester belongs to. Omit to search all of the requester's chats.
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[param(value_type = Option<String>)]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub chat_id: Option<i64>,
    /// Omit for no thread restriction. "0": main timeline only (thread roots included).
    /// Any other id: that thread's root and replies; requires chatId.
    #[serde(
        default,
        deserialize_with = "crate::serde_i64_string::opt::deserialize"
    )]
    #[param(value_type = Option<String>)]
    #[schema(schema_with = crate::serde_i64_string::schema_opt)]
    pub thread_id: Option<i64>,
    /// Only messages sent by this user.
    pub sender_uid: Option<i32>,
    /// Inclusive lower bound on createdAt, RFC 3339, millisecond precision.
    pub after: Option<DateTime<Utc>>,
    /// Exclusive upper bound on createdAt, RFC 3339, millisecond precision.
    pub before: Option<DateTime<Utc>>,
    /// Only messages with attachments. Only true applies this filter.
    #[serde(default)]
    pub has_attachment: bool,
    /// Only messages whose text contains a link. Only true applies this filter.
    #[serde(default)]
    pub has_link: bool,
    /// Defaults to relevance with q. Without q, results are always newest first.
    #[serde(default)]
    pub sort: Option<MessageSearchSort>,
    pub limit: Option<i64>,
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BulkDeletedPayload {
    /// False for intermediate batches; true after metadata and read cursors are reconciled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_root_ids: Option<Vec<String>>,
    pub chat_id: String,
    pub message_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionUpdatePayload {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub message_id: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub reactions: Vec<ReactionSummary>,
}
