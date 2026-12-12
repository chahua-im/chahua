use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::dto::{
    conversations::UnreadState,
    groups::MembershipMessagePolicy,
    messages::{MessagePreview, MessageResponse},
    users::{ChatSettings, MemberSummary, NotificationSettingsResponse},
};
use crate::models::GroupKind;

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSyncQuery {
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum ListSyncResetReason {
    NoBaseline,
    InvalidCursor,
    EpochChanged,
    Expired,
    AccountChanged,
    TooLarge,
}

#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSyncRemoval {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub chat_id: i64,
    #[serde(
        with = "crate::serde_i64_string::opt",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub thread_id: Option<i64>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListReadState {
    #[serde(flatten)]
    pub state: UnreadState,
    #[serde(with = "crate::serde_i64_string::opt")]
    #[schema(value_type = Option<String>, required = true)]
    pub peer_last_read_message_id: Option<i64>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatEntry {
    #[serde(flatten)]
    pub read: ListReadState,
    pub kind: GroupKind,
    pub membership_message_policy: MembershipMessagePolicy,
    pub name: String,
    pub avatar: Option<String>,
    pub peer: Option<MemberSummary>,
    pub muted_until: Option<DateTime<Utc>>,
    pub mute_override: Option<bool>,
    pub last_message_at: Option<DateTime<Utc>>,
    pub last_message: Option<MessageResponse>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadEntry {
    #[serde(flatten)]
    pub read: ListReadState,
    pub chat_kind: GroupKind,
    pub chat_name: String,
    pub chat_avatar: Option<String>,
    pub peer: Option<MemberSummary>,
    pub thread_root_message: MessagePreview,
    pub subscribed_at: DateTime<Utc>,
    pub reply_count: i64,
    pub last_reply_at: DateTime<Utc>,
    pub last_reply: Option<MessageResponse>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EntriesResponse {
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub shared_revision: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub personal_revision: i64,
    pub chats: Vec<ChatEntry>,
    pub threads: Vec<ThreadEntry>,
    pub removed: Vec<ListSyncRemoval>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSyncResponse {
    pub cursor: String,
    pub complete: bool,
    pub reset: Option<ListSyncResetReason>,
    pub chat_settings: ChatSettings,
    pub notification_settings: NotificationSettingsResponse,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub shared_revision: i64,
    #[serde(with = "crate::serde_i64_string")]
    #[schema(value_type = String)]
    pub personal_revision: i64,
    pub chats: Vec<ChatEntry>,
    pub threads: Vec<ThreadEntry>,
    /// Replace only these fields on an already cached entry. A null peer
    /// receipt is authoritative, including after a privacy change.
    pub unread_states: Vec<ListReadState>,
    pub removed: Vec<ListSyncRemoval>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wire_shape_includes_arrays_and_omits_main_thread_id() {
        let response = ListSyncResponse {
            cursor: "token".into(),
            complete: false,
            reset: None,
            chat_settings: ChatSettings {
                show_membership_messages: true,
                show_unread_message_count: false,
            },
            notification_settings: NotificationSettingsResponse {
                mute_group_chats_by_default: false,
                mute_direct_chats_by_default: false,
            },
            chats: vec![],
            threads: vec![],
            shared_revision: 42,
            personal_revision: i64::MAX,
            unread_states: vec![],
            removed: vec![
                ListSyncRemoval {
                    chat_id: i64::MAX,
                    thread_id: None,
                },
                ListSyncRemoval {
                    chat_id: 42,
                    thread_id: Some(i64::MAX),
                },
            ],
        };
        let value = serde_json::to_value(response).unwrap();
        assert_eq!(value["reset"], json!(null));
        assert_eq!(value["sharedRevision"], "42");
        assert_eq!(value["personalRevision"], "9223372036854775807");
        for field in ["chats", "threads", "unreadStates"] {
            assert_eq!(value[field], json!([]));
        }
        assert_eq!(
            value["removed"],
            json!([{ "chatId": "9223372036854775807" }, { "chatId": "42", "threadId": "9223372036854775807" }])
        );
        assert_eq!(
            serde_json::to_value(ListSyncResetReason::NoBaseline).unwrap(),
            "noBaseline"
        );
        assert_eq!(
            serde_json::to_value(ListSyncResetReason::InvalidCursor).unwrap(),
            "invalidCursor"
        );
        assert_eq!(
            serde_json::to_value(ListSyncResetReason::EpochChanged).unwrap(),
            "epochChanged"
        );
        assert_eq!(
            serde_json::to_value(ListSyncResetReason::Expired).unwrap(),
            "expired"
        );
        assert_eq!(
            serde_json::to_value(ListSyncResetReason::AccountChanged).unwrap(),
            "accountChanged"
        );
        assert_eq!(
            serde_json::to_value(ListSyncResetReason::TooLarge).unwrap(),
            "tooLarge"
        );
    }
}
