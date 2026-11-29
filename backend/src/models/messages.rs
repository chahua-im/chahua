use crate::db::schema;
use chrono::{DateTime, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};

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
#[ExistingTypePath = "crate::db::schema::sql_types::MessageType"]
#[serde(rename_all = "snake_case")]
pub enum MessageType {
    Text,
    Audio,
    File,
    Sticker,
    Invite,
    System,
    Forwarded,
    /// Server-generated forwarding replacement with a localizable reason code.
    Placeholder,
}

/// Stable system event identity, independent of its display text.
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
#[ExistingTypePath = "crate::db::schema::sql_types::SystemMessageKind"]
#[serde(rename_all = "snake_case")]
pub enum SystemMessageKind {
    MemberJoined,
    MemberLeft,
    MemberAdded,
    MemberRemoved,
    MessagePinned,
    MessageUnpinned,
    ThreadMessagePinned,
    ThreadMessageUnpinned,
    FriendRequestAccepted,
    Unknown,
}

impl SystemMessageKind {
    pub fn is_membership(self) -> bool {
        matches!(
            self,
            Self::MemberJoined | Self::MemberLeft | Self::MemberAdded | Self::MemberRemoved
        )
    }
}

/// Reason code stored in `message` only when `message_type` is `placeholder`.
/// Ordinary text with the same contents remains ordinary text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ForwardPlaceholder {
    PendingAudio,
    NestedForward,
    GroupInvite,
}

impl ForwardPlaceholder {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PendingAudio => "pendingAudio",
            Self::NestedForward => "nestedForward",
            Self::GroupInvite => "groupInvite",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        match code {
            "pendingAudio" => Some(Self::PendingAudio),
            "nestedForward" => Some(Self::NestedForward),
            "groupInvite" => Some(Self::GroupInvite),
            _ => None,
        }
    }

    /// Fallback notification text; structured previews keep the reason code so
    /// clients can render in the recipient's language.
    pub fn notification_text(self) -> &'static str {
        match self {
            Self::PendingAudio => "[Pending voice message]",
            Self::NestedForward => "[Chat history]",
            Self::GroupInvite => "[Group chat invitation]",
        }
    }
}

/// Why a `message_mentions` row exists: an explicit @mention in the message
/// body, or the message being a reply to one of the target's messages.
#[derive(diesel_derive_enum::DbEnum, Debug, Clone, Copy, PartialEq, Eq)]
#[ExistingTypePath = "crate::db::schema::sql_types::MentionKind"]
pub enum MentionKind {
    Mention,
    Reply,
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
#[ExistingTypePath = "crate::db::schema::sql_types::TranscodeStatus"]
#[serde(rename_all = "snake_case")]
pub enum TranscodeStatus {
    None,
    Pending,
    Done,
    Failed,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize)]
#[diesel(table_name = schema::forwarded_bundles)]
pub struct ForwardedBundle {
    pub id: i64,
    pub created_by_uid: i32,
    pub created_at: DateTime<Utc>,
    pub item_count: i32,
    pub payload: serde_json::Value,
    pub child_bundle_ids: Vec<i64>,
    pub preview: serde_json::Value,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::forwarded_bundles)]
pub struct NewForwardedBundle {
    pub id: i64,
    pub created_by_uid: i32,
    pub created_at: DateTime<Utc>,
    pub item_count: i32,
    pub payload: serde_json::Value,
    pub child_bundle_ids: Vec<i64>,
    pub preview: serde_json::Value,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize)]
#[diesel(table_name = schema::messages)]
pub struct Message {
    pub id: i64,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub reply_to_id: Option<i64>,
    pub reply_root_id: Option<i64>,
    pub client_generated_id: String,
    pub sender_uid: i32,
    pub chat_id: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: Option<DateTime<Utc>>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub has_attachments: bool,
    pub has_thread: bool,
    pub has_reactions: bool,
    pub sticker_id: Option<i64>,
    pub is_published: bool,
    pub transcode_status: TranscodeStatus,
    pub forwarded_bundle_id: Option<i64>,
    pub forwarded_from_message_id: Option<i64>,
    pub system_kind: Option<SystemMessageKind>,
    pub metadata: Option<serde_json::Value>,
}

impl Message {
    pub fn audio_pending(&self) -> bool {
        self.message_type == MessageType::Audio
            && !matches!(
                self.transcode_status,
                TranscodeStatus::Done | TranscodeStatus::Failed
            )
    }
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::messages)]
pub struct NewMessage {
    pub id: i64,
    pub message: Option<String>,
    pub message_type: MessageType,
    pub reply_to_id: Option<i64>,
    pub reply_root_id: Option<i64>,
    pub client_generated_id: String,
    pub sender_uid: i32,
    pub chat_id: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: Option<DateTime<Utc>>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub has_attachments: bool,
    pub has_thread: bool,
    pub has_reactions: bool,
    pub sticker_id: Option<i64>,
    pub is_published: bool,
    pub transcode_status: TranscodeStatus,
    pub forwarded_bundle_id: Option<i64>,
    pub forwarded_from_message_id: Option<i64>,
    pub system_kind: Option<SystemMessageKind>,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Queryable, Selectable, Insertable)]
#[diesel(table_name = schema::message_reactions)]
pub struct MessageReaction {
    pub message_id: i64,
    pub user_uid: i32,
    pub emoji: String,
    pub created_at: DateTime<Utc>,
    /// Author of the reacted message, denormalized so unread-reaction queries
    /// can filter "reactions on my messages" without scanning messages.
    pub message_author_uid: i32,
}

#[derive(Debug, Clone, Queryable, Selectable, Insertable)]
#[diesel(table_name = schema::message_mentions)]
pub struct MessageMention {
    pub message_id: i64,
    pub mentioned_uid: i32,
    pub chat_id: i64,
    pub thread_root_id: Option<i64>,
    pub created_at: DateTime<Utc>,
    pub kind: MentionKind,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize)]
#[diesel(table_name = schema::pinned_messages)]
pub struct PinnedMessage {
    pub id: i64,
    pub chat_id: i64,
    pub message_id: i64,
    pub pinned_by: i32,
    pub pinned_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub thread_root_id: Option<i64>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::pinned_messages)]
pub struct NewPinnedMessage {
    pub id: i64,
    pub chat_id: i64,
    pub message_id: i64,
    pub pinned_by: i32,
    pub pinned_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub thread_root_id: Option<i64>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize)]
#[diesel(table_name = schema::saved_messages)]
pub struct SavedMessage {
    pub id: i64,
    pub uid: i32,
    pub original_chat_id: i64,
    pub original_thread_root_id: Option<i64>,
    pub original_message_id: i64,
    pub original_reply_to_message_id: Option<i64>,
    pub original_sender_uid: i32,
    pub original_created_at: DateTime<Utc>,
    pub saved_at: DateTime<Utc>,
    pub snapshot_message: Option<String>,
    pub snapshot_message_type: MessageType,
    pub snapshot_attachments: serde_json::Value,
    pub snapshot_sticker: Option<serde_json::Value>,
    pub snapshot_mentions: serde_json::Value,
    pub snapshot_sender: serde_json::Value,
    pub snapshot_chat: serde_json::Value,
    pub forwarded_bundle_id: Option<i64>,
}

#[derive(Debug, Clone, Insertable)]
#[diesel(table_name = schema::saved_messages)]
pub struct NewSavedMessage {
    pub id: i64,
    pub uid: i32,
    pub original_chat_id: i64,
    pub original_thread_root_id: Option<i64>,
    pub original_message_id: i64,
    pub original_reply_to_message_id: Option<i64>,
    pub original_sender_uid: i32,
    pub original_created_at: DateTime<Utc>,
    pub saved_at: DateTime<Utc>,
    pub snapshot_message: Option<String>,
    pub snapshot_message_type: MessageType,
    pub snapshot_attachments: serde_json::Value,
    pub snapshot_sticker: Option<serde_json::Value>,
    pub snapshot_mentions: serde_json::Value,
    pub snapshot_sender: serde_json::Value,
    pub snapshot_chat: serde_json::Value,
    pub forwarded_bundle_id: Option<i64>,
}

#[derive(Debug, Clone, Queryable, Selectable, Serialize, Insertable)]
#[diesel(table_name = schema::attachments)]
pub struct Attachment {
    pub id: i64,
    pub uploader_uid: Option<i32>,

    pub file_name: String,
    pub kind: String,
    pub external_reference: String,
    pub size: i64,
    pub created_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

#[derive(Debug, Clone, Queryable, Selectable, Insertable)]
#[diesel(table_name = schema::message_attachments)]
pub struct MessageAttachment {
    pub message_id: i64,
    pub attachment_id: i64,
    pub position: i16,
}
