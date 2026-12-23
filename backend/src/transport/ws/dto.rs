use serde::Deserialize;

use crate::features::{
    inbox::dto::conversations::{ConversationsWatchStatesParams, ConversationsWatchUnreadParams},
    messages::dto::message_sync::{
        MessageSyncPageParams, MessageSyncResumeParams, ThreadDiscoveryParams,
    },
    presence::dto::{OnlineClientStatus, PresenceWatchParams},
};

/// Client controls retain their flat wire shape; future message types are ignored.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ClientWsMessage {
    Auth {
        ticket: String,
        #[serde(default)]
        message_sync: Option<serde_json::Value>,
        #[serde(default)]
        unread_sync: Option<serde_json::Value>,
    },
    Ping {
        state: Option<OnlineClientStatus>,
    },
    AppState {
        state: Option<OnlineClientStatus>,
    },
    WatchPresence(PresenceWatchParams),
    WatchConversationUnread(ConversationsWatchUnreadParams),
    WatchConversationStates(ConversationsWatchStatesParams),
    MessageSyncResume(MessageSyncResumeParams),
    MessageSyncPage(MessageSyncPageParams),
    ThreadDiscoverySnapshot(ThreadDiscoveryParams),
    #[serde(other)]
    Unknown,
}

#[cfg(test)]
mod tests;
