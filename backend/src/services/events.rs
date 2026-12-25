//! Shared event catalog for legacy WebSocket delivery, RPC notifications and metrics.

use serde::Serialize;

/// The one source of truth for server event variants and their wire
/// literals. RPC event metadata and encoding consume this list as well.
macro_rules! server_ws_messages {
    ($callback:ident) => {
        $callback! {
            InviteJoinRequestsChanged(crate::features::chats::dto::invites::InviteJoinRequestsChangedPayload) => "inviteJoinRequestsChanged",
            ChatMembershipChanged(crate::features::chats::dto::groups::ChatMembershipChangedPayload) => "chatMembershipChanged",
            MembershipMessagePolicyChanged(crate::features::chats::dto::groups::MembershipMessagePolicyChanged) => "membershipMessagePolicyChanged",
            Message(crate::features::messages::dto::MessageResponse) => "message",
            MessageUpdated(crate::features::messages::dto::MessageResponse) => "messageUpdated",
            MessageDeleted(crate::features::messages::dto::MessageResponse) => "messageDeleted",
            MessagesBulkDeleted(crate::features::messages::dto::BulkDeletedPayload) => "messagesBulkDeleted",
            ReactionUpdated(crate::features::messages::dto::ReactionUpdatePayload) => "reactionUpdated",
            MessageSyncHello(crate::features::messages::dto::message_sync::MessageSyncHello) => "messageSyncHello",
            MessageSyncBatch(crate::features::messages::dto::message_sync::MessageSyncBatch) => "messageSyncBatch",
            MessageSyncReady(crate::features::messages::dto::message_sync::MessageSyncReady) => "messageSyncReady",
            MessageSyncReset(crate::features::messages::dto::message_sync::MessageSyncReset) => "messageSyncReset",
            MessageSyncRevoked(crate::features::messages::dto::message_sync::MessageSyncRevoked) => "messageSyncRevoked",
            MessageSyncPageResult(crate::features::messages::dto::message_sync::MessageSyncPageResult) => "messageSyncPageResult",
            ThreadDiscoverySnapshot(crate::features::messages::dto::message_sync::ThreadDiscoverySnapshot) => "threadDiscoverySnapshot",
            MessageSyncResumed(crate::features::messages::dto::message_sync::MessageSyncResumed) => "messageSyncResumed",
            UnreadSyncHello(crate::features::inbox::dto::conversations::UnreadSyncHello) => "unreadSyncHello",
            PresenceUpdate(crate::features::presence::dto::PresenceUpdatePayload) => "presenceUpdate",
            PresenceSnapshot(crate::features::presence::dto::PresenceSnapshotPayload) => "presenceSnapshot",
            ConversationUnread(crate::features::inbox::dto::conversations::ConversationUnreadPayload) => "conversationUnread",
            ConversationStates(crate::features::inbox::dto::conversations::ConversationStatesPayload) => "conversationStates",
            ConversationStatesError(crate::features::inbox::dto::conversations::ConversationUnreadErrorPayload) => "conversationStatesError",
            ConversationUnreadError(crate::features::inbox::dto::conversations::ConversationUnreadErrorPayload) => "conversationUnreadError",
            ConversationReadStateChanged(crate::features::inbox::dto::conversations::ConversationReadStateChangedPayload) => "conversationReadStateChanged",
            ThreadUpdate(crate::features::messages::dto::threads::ThreadUpdatePayload) => "threadUpdate",
            ThreadMembershipChanged(crate::features::messages::dto::threads::ThreadMembershipChangedPayload) => "threadMembershipChanged",
            ChatArchiveStateChanged(crate::features::inbox::dto::chats::ChatArchiveStateChangedPayload) => "chatArchiveStateChanged",
            NotificationExceptionsCleared(crate::features::chats::dto::groups::NotificationExceptionsCleared) => "notificationExceptionsCleared",
            NotificationSettingsChanged(crate::features::identity::dto::users::NotificationSettingsResponse) => "notificationSettingsChanged",
            ChatSettingsChanged(crate::features::identity::dto::users::ChatSettings) => "chatSettingsChanged",
            ChatNotificationSettingChanged(crate::features::chats::dto::groups::ChatNotificationSettingResponse) => "chatNotificationSettingChanged",
            GroupSpeakingModeChanged(crate::features::chats::dto::speaking::GroupSpeakingModeResponse) => "groupSpeakingModeChanged",
            MemberSpeakingModeChanged(crate::features::chats::dto::speaking::MemberSpeakingModeResponse) => "memberSpeakingModeChanged",
            ReadReceiptChanged(crate::features::inbox::dto::read_receipts::ReadReceiptChangedPayload) => "readReceiptChanged",
            /// Chat-level pin event. Kept stable for already-deployed clients.
            PinAdded(crate::features::messages::dto::pins::PinUpdatePayload) => "pinAdded",
            /// Thread-scoped pin event. Old clients ignore this unknown event type.
            ThreadPinAdded(crate::features::messages::dto::pins::PinUpdatePayload) => "threadPinAdded",
            /// Chat-level pin event. Kept stable for already-deployed clients.
            PinRemoved(crate::features::messages::dto::pins::PinUpdatePayload) => "pinRemoved",
            /// Thread-scoped pin event. Old clients ignore this unknown event type.
            ThreadPinRemoved(crate::features::messages::dto::pins::PinUpdatePayload) => "threadPinRemoved",
            PinsReordered(crate::features::messages::dto::pins::PinOrderPayload) => "pinsReordered",
            StickerPackChanged(crate::features::stickers::dto::StickerPackChangedPayload) => "stickerPackChanged",
            StickerPackOrderUpdated(crate::features::stickers::dto::StickerPackOrderUpdatePayload) => "stickerPackOrderUpdated",
            FriendRequestReceived(crate::features::social::dto::friends::FriendRequestReceivedPayload) => "friendRequestReceived",
            FriendRequestResolved(crate::features::social::dto::friends::FriendRequestResolvedPayload) => "friendRequestResolved",
            FriendshipRemoved(crate::features::social::dto::friends::FriendshipRemovedPayload) => "friendshipRemoved",
            Notification(crate::features::notifications::dto::NotificationPayload) => "notification",
        }
    };
}

pub(crate) use server_ws_messages;

macro_rules! define_server_ws_message {
    ($($(#[$doc:meta])* $variant:ident($payload:ty) => $message_type:literal,)*) => {
        #[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
        #[serde(tag = "type", content = "payload", rename_all = "camelCase")]
        pub enum ServerWsMessage {
            $(
                $(#[$doc])*
                $variant($payload),
            )*
        }

        impl ServerWsMessage {
            pub fn message_type(&self) -> &'static str {
                match self {
                    $(Self::$variant(_) => $message_type,)*
                }
            }
        }
    };
}

server_ws_messages!(define_server_ws_message);
