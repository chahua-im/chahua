use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadStateResponse {
    #[serde(serialize_with = "crate::serde_i64_string::opt::serialize")]
    #[schema(value_type = Option<String>)]
    pub last_read_message_id: Option<i64>,
    pub unread_count: i64,
    #[schema(required = false)]
    pub unread_mentions: i64,
    #[schema(required = false)]
    pub unread_reactions: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConversationCategory {
    Group,
    Dm,
    GroupThread,
    DmThread,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationRef {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    /// Absent for the main chat; selecting it does not implicitly select its threads.
    #[serde(default, with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub thread_id: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationSelector {
    #[serde(default)]
    pub categories: Vec<ConversationCategory>,
    /// Union with category matches. Membership, subscription and archive filters still apply.
    #[serde(default)]
    pub include: Vec<ConversationRef>,
    /// Exclusion takes precedence over both categories and explicit inclusion.
    #[serde(default)]
    pub exclude: Vec<ConversationRef>,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationView {
    pub key: String,
    pub selector: ConversationSelector,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationUnreadSummary {
    pub key: String,
    /// Unread messages, including muted conversations; capped at 1000.
    pub unread_message_count: i64,
    /// Unread messages in unmuted conversations, including DMs and threads; capped at 1000.
    pub unread_unmuted_message_count: i64,
    /// Number of distinct conversations with unread messages.
    pub unread_conversation_count: i64,
    /// Number of distinct unmuted conversations with unread messages; not capped.
    pub unread_unmuted_conversation_count: i64,
    /// Unread group mentions/replies, including muted conversations, once per message; DMs contribute zero. Capped at 1000.
    pub unread_attention_count: i64,
    /// Unread group mentions/replies in unmuted conversations, for tab/title badges. Capped at 1000.
    pub unread_unmuted_attention_count: i64,
}

/// Coherent Main badge snapshot, independent of selected views and navigation path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MainUnread {
    /// The snapshot's own account unit; false counts chats, true counts messages.
    pub show_unread_message_count: bool,
    /// Sorted by chatId; positive unread counts in nonarchived, unmuted main group/DM
    /// chats only. Thread replies never contribute. Each count is capped at 1000.
    pub chats: Vec<MainUnreadChat>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MainUnreadChat {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    pub unread_count: i64,
}

/// Connection-scoped absolute counters. Partial publications replace only their listed keys.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationUnreadPayload {
    pub request_id: u32,
    pub full: bool,
    pub summaries: Vec<ConversationUnreadSummary>,
    /// App badge including subscribed threads: conversation count by default, capped messages when enabled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_badge_count: Option<i64>,
    /// Requested by appBadge. Replaces the whole snapshot, including empty chats.
    /// Omitted partials retain it; omission from a full publication means unknown.
    /// Exclude the current parent chat before summing/capping for a Main back badge.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub main_unread: Option<MainUnread>,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationUnreadErrorPayload {
    pub request_id: u32,
}

/// Authorized absolute state for one explicitly watched conversation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationState {
    #[serde(flatten)]
    pub conversation: ConversationRef,
    pub accessible: bool,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub last_read_message_id: Option<i64>,
    pub unread_count: i64,
    pub unread_mentions: i64,
    pub unread_reactions: i64,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationStatesPayload {
    pub request_id: u32,
    pub full: bool,
    pub states: Vec<ConversationState>,
}

#[derive(Debug, Clone, Copy, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdvanceReadRequest {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[serde(default, with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>)]
    pub thread_id: Option<i64>,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub message_id: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdvanceReadResponse {
    #[serde(serialize_with = "crate::serde_i64_string::opt::serialize")]
    #[schema(value_type = Option<String>, required = true)]
    pub last_read_message_id: Option<i64>,
    /// No eligible message followed the resulting cursor at the time of the check.
    pub caught_up: bool,
    #[serde(serialize_with = "crate::serde_i64_string::serialize")]
    #[schema(value_type = String)]
    pub personal_revision: i64,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
pub struct ConversationReadStateChangedPayload {
    pub change: ReadChange,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReadChange {
    Advanced {
        #[serde(flatten)]
        conversation: ConversationRef,
        #[serde(flatten)]
        progress: AdvanceReadResponse,
    },
    MarkedUnread {
        state: UnreadState,
        #[serde(
            rename = "personalRevision",
            serialize_with = "crate::serde_i64_string::serialize"
        )]
        #[schema(value_type = String)]
        personal_revision: i64,
    },
    ReactionsRead {
        #[serde(flatten)]
        conversation: ConversationRef,
        #[serde(rename = "reactionsReadAt")]
        reactions_read_at: DateTime<Utc>,
        #[serde(rename = "hasUnreadReaction")]
        has_unread_reaction: bool,
        #[serde(
            rename = "personalRevision",
            serialize_with = "crate::serde_i64_string::serialize"
        )]
        #[schema(value_type = String)]
        personal_revision: i64,
    },
}

/// The original creation time is also supplied on removal for cursor comparison.
#[derive(Debug, Clone, Copy, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionChange {
    pub added: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnreadSnapshotRequest {
    #[schema(minimum = 1, maximum = 100, default = 100)]
    pub limit: Option<usize>,
    /// Exclusive conversation key from the previous page.
    pub after: Option<ConversationRef>,
}

#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnreadStatesRequest {
    pub conversations: Vec<ConversationRef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum UnreadCategory {
    Group,
    Dm,
    Thread,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadCollection {
    pub category: UnreadCategory,
    pub archived: bool,
    pub muted: bool,
    pub unread_message_count: i64,
    pub unread_conversation_count: i64,
    pub badge_conversation_count: i64,
    pub has_unread_mention: bool,
    pub has_unread_reaction: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadState {
    #[serde(flatten)]
    pub conversation: ConversationRef,
    pub category: UnreadCategory,
    pub archived: bool,
    pub muted: bool,
    /// Chat-only expiry. Threads use their own archive state.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted_until: Option<DateTime<Utc>>,
    /// Chat-only override. Absence means inherit the account default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mute_override: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscribed: Option<bool>,
    #[serde(serialize_with = "crate::serde_i64_string::opt::serialize")]
    #[schema(value_type = Option<String>, required = true)]
    pub last_read_message_id: Option<i64>,
    #[schema(required = true)]
    pub reactions_read_at: Option<DateTime<Utc>>,
    pub unread_message_count: i64,
    pub has_unread_mention: bool,
    pub has_unread_reaction: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadSnapshotResponse {
    #[serde(serialize_with = "crate::serde_i64_string::serialize")]
    #[schema(value_type = String)]
    pub shared_revision: i64,
    #[serde(serialize_with = "crate::serde_i64_string::serialize")]
    #[schema(value_type = String)]
    pub personal_revision: i64,
    pub complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_after: Option<ConversationRef>,
    /// Totals for all collections, supplied only on the initial page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collections: Option<Vec<UnreadCollection>>,
    pub contributions: Vec<UnreadState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadStatesResponse {
    #[serde(serialize_with = "crate::serde_i64_string::serialize")]
    #[schema(value_type = String)]
    pub shared_revision: i64,
    #[serde(serialize_with = "crate::serde_i64_string::serialize")]
    #[schema(value_type = String)]
    pub personal_revision: i64,
    pub states: Vec<UnreadState>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unread_snapshot_preserves_large_ids_and_distinguishes_null_from_absence() {
        let response = UnreadSnapshotResponse {
            shared_revision: 9_007_199_254_740_993,
            personal_revision: 9_007_199_254_740_994,
            complete: false,
            next_after: Some(ConversationRef {
                chat_id: 9_007_199_254_740_995,
                thread_id: Some(9_007_199_254_740_996),
            }),
            collections: None,
            contributions: vec![UnreadState {
                conversation: ConversationRef {
                    chat_id: 9_007_199_254_740_995,
                    thread_id: Some(9_007_199_254_740_996),
                },
                category: UnreadCategory::Thread,
                archived: false,
                muted: false,
                muted_until: None,
                mute_override: None,
                subscribed: Some(false),
                last_read_message_id: Some(9_007_199_254_740_997),
                reactions_read_at: None,
                unread_message_count: 1,
                has_unread_mention: false,
                has_unread_reaction: true,
            }],
        };
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "sharedRevision": "9007199254740993",
                "personalRevision": "9007199254740994",
                "complete": false,
                "nextAfter": {"chatId": "9007199254740995", "threadId": "9007199254740996"},
                "contributions": [{
                    "chatId": "9007199254740995",
                    "threadId": "9007199254740996",
                    "category": "thread",
                    "archived": false,
                    "muted": false,
                    "subscribed": false,
                    "lastReadMessageId": "9007199254740997",
                    "reactionsReadAt": null,
                    "unreadMessageCount": 1,
                    "hasUnreadMention": false,
                    "hasUnreadReaction": true
                }]
            })
        );
    }
}
