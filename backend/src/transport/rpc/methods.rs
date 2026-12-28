mod attachments;
mod blocks;
mod chats;
mod control;
mod friends;
mod groups;
mod invites;
mod messages;
mod pins;
mod privacy;
mod push;
mod reactions;
mod saved_messages;
mod service_tokens;
mod sessions;
mod stickers;
mod threads;
mod users;

use serde_json::Value;
use tracing::Instrument;
use utoipa::{
    openapi::{schema::Schema, RefOr},
    ToSchema,
};

use super::error::{RpcError, RpcErrorCode, RpcLifecycleFailure};
use super::protocol::{decode_params, RpcCall, RpcResponse};
use super::{RpcCallContext, RpcServices};

pub(super) fn is_sync_control(method: &str) -> bool {
    matches!(
        method,
        "messageSync.resume" | "messageSync.page" | "threadDiscovery.snapshot"
    )
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExecutionClass {
    Read,
    Mutation,
    Session,
    Control,
}

pub struct SchemaSet {
    pub name: String,
    pub schema: RefOr<Schema>,
    pub dependencies: Vec<(String, RefOr<Schema>)>,
}

pub struct MethodMetadata {
    pub name: &'static str,
    pub execution_class: ExecutionClass,
    pub params: fn() -> SchemaSet,
    pub result: fn() -> SchemaSet,
}

fn schema_for<T: ToSchema>() -> SchemaSet {
    let mut dependencies = Vec::new();
    T::schemas(&mut dependencies);
    SchemaSet {
        name: T::name().into_owned(),
        schema: T::schema(),
        dependencies,
    }
}

macro_rules! register_methods {
    ($(($name:literal, $params:ty, $result:ty, $class:ident, $handler:path)),+ $(,)?) => {
        pub fn method_metadata() -> &'static [MethodMetadata] {
            &[$( MethodMetadata {
                name: $name,
                execution_class: ExecutionClass::$class,
                params: schema_for::<$params>,
                result: schema_for::<$result>,
            }, )+]
        }

        pub fn method_class(method: &str) -> Option<ExecutionClass> {
            match method {
                $( $name => Some(ExecutionClass::$class), )+
                _ => None,
            }
        }

        pub fn registered_name(method: &str) -> &'static str {
            match method { $( $name => $name, )+ _ => "unknown" }
        }

        async fn dispatch_registered(context: &RpcCallContext, services: &RpcServices, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
            match method {
                $( $name => {
                    let params: $params = decode_params(params)?;
                    let result: $result = $handler(context, services, params).await.map_err(RpcError::from)?;
                    serde_json::to_value(result).map_err(|error| {
                        tracing::error!(?error, "RPC result serialization failed");
                        RpcError::new(RpcErrorCode::DispatcherInternal)
                    })
                }, )+
                _ => Err(RpcError::new(RpcErrorCode::MethodNotFound)),
            }
        }
    };
}

register_methods! {
    ("session.open", crate::transport::rpc::dto::session::SessionOpenParams, crate::transport::rpc::dto::session::SessionOpenResult, Session, control::open),
    ("auth.createDevSession", crate::transport::rpc::dto::auth::AuthCreateDevSessionParams, crate::transport::rpc::dto::auth::AuthCreateDevSessionResult, Session, control::create_dev_session),
    ("auth.refresh", crate::transport::rpc::dto::auth::AuthRefreshParams, crate::features::identity::dto::auth::AuthTokenResponse, Session, control::refresh),
    ("session.ping", crate::transport::rpc::dto::session::SessionPingParams, (), Control, control::ping),
    ("session.setAppState", crate::transport::rpc::dto::session::SessionSetAppStateParams, (), Control, control::set_app_state),
    ("presence.watch", crate::features::presence::dto::PresenceWatchParams, (), Control, control::watch_presence),
    ("conversations.watchUnread", crate::features::inbox::dto::conversations::ConversationsWatchUnreadParams, (), Control, control::watch_unread),
    ("conversations.watchStates", crate::features::inbox::dto::conversations::ConversationsWatchStatesParams, (), Control, control::watch_states),
    ("chats.getUnreadSnapshot", crate::features::inbox::dto::conversations::UnreadSnapshotRequest, crate::features::inbox::dto::conversations::UnreadSnapshotResponse, Read, chats::get_unread_snapshot),
    ("chats.getUnreadStates", crate::features::inbox::dto::conversations::UnreadStatesRequest, crate::features::inbox::dto::conversations::UnreadStatesResponse, Read, chats::get_unread_states),
    ("chats.getEntries", crate::features::inbox::dto::conversations::UnreadStatesRequest, crate::features::inbox::dto::list_sync::EntriesResponse, Read, chats::get_entries),
    ("chats.advanceRead", crate::features::inbox::dto::conversations::AdvanceReadRequest, crate::features::inbox::dto::conversations::AdvanceReadResponse, Mutation, chats::advance_read),
    ("messageSync.resume", crate::features::messages::dto::message_sync::MessageSyncResumeParams, crate::transport::rpc::dto::session::EmptyResult, Control, control::message_sync_resume),
    ("messageSync.page", crate::features::messages::dto::message_sync::MessageSyncPageParams, crate::transport::rpc::dto::session::EmptyResult, Control, control::message_sync_page),
    ("threadDiscovery.snapshot", crate::features::messages::dto::message_sync::ThreadDiscoveryParams, crate::transport::rpc::dto::session::EmptyResult, Control, control::thread_discovery_snapshot),
    ("messages.list", crate::transport::rpc::dto::messages::MessagesListParams, crate::features::messages::dto::ListMessagesResponse, Read, messages::list),
    ("messages.previewLinks", crate::transport::rpc::dto::messages::MessagesPreviewLinksParams, Vec<crate::features::media::link_previews::dto::LinkPreviewResponse>, Read, messages::preview_links),
    ("messages.send", crate::transport::rpc::dto::messages::MessagesSendParams, crate::features::messages::dto::MessageResponse, Mutation, messages::send),
    ("messages.search", crate::features::messages::dto::FilteredSearchMessagesQuery, crate::features::messages::dto::SearchMessagesResponse, Read, messages::search),
    ("messages.get", crate::transport::rpc::dto::messages::MessagesGetParams, crate::features::messages::dto::MessageResponse, Read, messages::get),
    ("messages.edit", crate::transport::rpc::dto::messages::MessagesEditParams, crate::features::messages::dto::MessageResponse, Mutation, messages::edit),
    ("messages.delete", crate::transport::rpc::dto::messages::MessagesDeleteParams, (), Mutation, messages::delete),
    ("messages.deleteMany", crate::transport::rpc::dto::messages::MessagesDeleteManyParams, crate::features::messages::dto::BulkDeletedPayload, Mutation, messages::delete_many),
    ("messages.forward", crate::transport::rpc::dto::messages::MessagesForwardParams, crate::features::messages::dto::MessageResponse, Mutation, messages::forward),
    ("messages.sendForward", crate::features::messages::dto::forward::MessagesSendForwardParams, crate::features::messages::dto::forward::SendForwardResponse, Mutation, messages::send_forward),
    ("messages.forwardOne", crate::transport::rpc::dto::messages::MessagesForwardOneParams, crate::features::messages::dto::MessageResponse, Mutation, messages::forward_one),
    ("messages.listForwardedMessages", crate::transport::rpc::dto::messages::MessagesListForwardedMessagesParams, crate::features::messages::dto::ForwardedMessagesResponse, Read, messages::list_forwarded_messages),
    ("messages.listForwardedBundleMessages", crate::transport::rpc::dto::messages::MessagesListForwardedBundleMessagesParams, crate::features::messages::dto::ForwardedMessagesResponse, Read, messages::list_forwarded_bundle_messages),
    ("messages.sendInThread", crate::transport::rpc::dto::messages::MessagesSendInThreadParams, crate::features::messages::dto::MessageResponse, Mutation, messages::send_in_thread),
    ("reactions.list", crate::transport::rpc::dto::reactions::ReactionsListParams, crate::features::messages::dto::ReactionDetailResponse, Read, reactions::list),
    ("reactions.add", crate::transport::rpc::dto::reactions::ReactionsAddParams, (), Mutation, reactions::add),
    ("reactions.remove", crate::transport::rpc::dto::reactions::ReactionsRemoveParams, (), Mutation, reactions::remove),
    ("pins.list", crate::transport::rpc::dto::pins::PinsListParams, crate::features::messages::dto::pins::ListPinsResponse, Read, pins::list),
    ("pins.create", crate::transport::rpc::dto::pins::PinsCreateParams, crate::features::messages::dto::pins::PinResponse, Mutation, pins::create),
    ("pins.reorder", crate::transport::rpc::dto::pins::PinsReorderParams, crate::features::messages::dto::pins::PinOrderPayload, Mutation, pins::reorder),
    ("pins.delete", crate::transport::rpc::dto::pins::PinsDeleteParams, (), Mutation, pins::delete),
    ("pins.listForThread", crate::transport::rpc::dto::pins::PinsListForThreadParams, crate::features::messages::dto::pins::ListPinsResponse, Read, pins::list_for_thread),
    ("pins.createForThread", crate::transport::rpc::dto::pins::PinsCreateForThreadParams, crate::features::messages::dto::pins::PinResponse, Mutation, pins::create_for_thread),
    ("pins.reorderForThread", crate::transport::rpc::dto::pins::PinsReorderForThreadParams, crate::features::messages::dto::pins::PinOrderPayload, Mutation, pins::reorder_for_thread),
    ("pins.deleteForThread", crate::transport::rpc::dto::pins::PinsDeleteForThreadParams, (), Mutation, pins::delete_for_thread),
    ("savedMessages.listForChat", crate::transport::rpc::dto::saved_messages::SavedMessagesListForChatParams, crate::features::saved_messages::dto::ListSavedMessagesResponse, Read, saved_messages::list_for_chat),
    ("savedMessages.list", crate::transport::rpc::dto::saved_messages::SavedMessagesListParams, crate::features::saved_messages::dto::ListSavedMessagesResponse, Read, saved_messages::list),
    ("savedMessages.save", crate::transport::rpc::dto::saved_messages::SavedMessagesSaveParams, crate::features::saved_messages::dto::SavedMessageResponse, Mutation, saved_messages::save),
    ("savedMessages.deleteByMessage", crate::transport::rpc::dto::saved_messages::SavedMessagesDeleteByMessageParams, (), Mutation, saved_messages::delete_by_message),
    ("savedMessages.delete", crate::transport::rpc::dto::saved_messages::SavedMessagesDeleteParams, (), Mutation, saved_messages::delete),
    ("savedMessages.listForwardedMessages", crate::transport::rpc::dto::saved_messages::SavedMessagesListForwardedMessagesParams, crate::features::messages::dto::ForwardedMessagesResponse, Read, saved_messages::list_forwarded_messages),
    ("savedMessages.listForwardedBundleMessages", crate::transport::rpc::dto::saved_messages::SavedMessagesListForwardedBundleMessagesParams, crate::features::messages::dto::ForwardedMessagesResponse, Read, saved_messages::list_forwarded_bundle_messages),
    ("chats.list", crate::transport::rpc::dto::chats::ChatsListParams, crate::features::inbox::dto::chats::ListChatsResponse, Read, chats::list),
    ("chats.search", crate::features::inbox::dto::chats::SearchChatsQuery, crate::features::inbox::dto::chats::SearchChatsResponse, Read, chats::search),
    ("chats.getTotalUnreadCount", crate::transport::rpc::dto::chats::ChatsGetTotalUnreadCountParams, crate::features::inbox::dto::chats::UnreadCountResponse, Read, chats::get_total_unread_count),
    ("chats.archive", crate::transport::rpc::dto::chats::ChatsArchiveParams, (), Mutation, chats::archive),
    ("chats.unarchive", crate::transport::rpc::dto::chats::ChatsUnarchiveParams, (), Mutation, chats::unarchive),
    ("chats.markAsRead", crate::transport::rpc::dto::chats::ChatsMarkAsReadParams, crate::features::inbox::dto::conversations::ReadStateResponse, Mutation, chats::mark_as_read),
    ("chats.markAsUnread", crate::transport::rpc::dto::chats::ChatsMarkAsUnreadParams, crate::features::inbox::dto::conversations::ReadStateResponse, Mutation, chats::mark_as_unread),
    ("chats.getUnreadCount", crate::transport::rpc::dto::chats::ChatsGetUnreadCountParams, crate::features::inbox::dto::conversations::ReadStateResponse, Read, chats::get_unread_count),
    ("chats.getReadReceipt", crate::transport::rpc::dto::chats::ChatsGetReadReceiptParams, crate::features::inbox::dto::read_receipts::ReadReceiptResponse, Read, chats::get_read_receipt),
    ("chats.listMentions", crate::transport::rpc::dto::chats::ChatsListMentionsParams, crate::features::inbox::dto::chats::UnreadMentionIdsResponse, Read, chats::list_mentions),
    ("chats.listUnreadReactions", crate::transport::rpc::dto::chats::ChatsListUnreadReactionsParams, crate::features::inbox::dto::chats::UnreadReactionIdsResponse, Read, chats::list_unread_reactions),
    ("chats.acknowledgeReactions", crate::transport::rpc::dto::chats::ChatsAcknowledgeReactionsParams, crate::features::inbox::dto::chats::UnreadReactionsAckResponse, Mutation, chats::acknowledge_reactions),
    ("threads.list", crate::transport::rpc::dto::threads::ThreadsListParams, crate::features::messages::dto::threads::ListThreadsResponse, Read, threads::list),
    ("threads.listForwardSources", crate::transport::rpc::dto::threads::ThreadsListForwardSourcesParams, crate::transport::rpc::dto::threads::ThreadsListForwardSourcesResponse, Read, threads::list_topic_forward_sources),
    ("threads.getUnreadCount", crate::transport::rpc::dto::threads::ThreadsGetUnreadCountParams, crate::features::messages::dto::threads::UnreadThreadCountResponse, Read, threads::get_unread_count),
    ("threads.listForChat", crate::transport::rpc::dto::threads::ThreadsListForChatParams, crate::features::messages::dto::threads::ListChatThreadsResponse, Read, threads::list_for_chat),
    ("threads.listParticipants", crate::transport::rpc::dto::threads::ThreadsListParticipantsParams, crate::features::messages::dto::threads::ListThreadParticipantsResponse, Read, threads::list_participants),
    ("threads.markAsRead", crate::transport::rpc::dto::threads::ThreadsMarkAsReadParams, crate::features::inbox::dto::conversations::ReadStateResponse, Mutation, threads::mark_as_read),
    ("threads.getReadState", crate::transport::rpc::dto::threads::ThreadsGetReadStateParams, crate::features::inbox::dto::conversations::ReadStateResponse, Read, threads::get_read_state),
    ("threads.getSubscriptionStatus", crate::transport::rpc::dto::threads::ThreadsGetSubscriptionStatusParams, crate::features::messages::dto::threads::ThreadSubscriptionStatusResponse, Read, threads::get_subscription_status),
    ("threads.subscribe", crate::transport::rpc::dto::threads::ThreadsSubscribeParams, (), Mutation, threads::subscribe),
    ("threads.unsubscribe", crate::transport::rpc::dto::threads::ThreadsUnsubscribeParams, (), Mutation, threads::unsubscribe),
    ("threads.setMuted", crate::transport::rpc::dto::threads::ThreadsSetMutedParams, (), Mutation, threads::set_muted),
    ("threads.archive", crate::transport::rpc::dto::threads::ThreadsArchiveParams, (), Mutation, threads::archive),
    ("threads.unarchive", crate::transport::rpc::dto::threads::ThreadsUnarchiveParams, (), Mutation, threads::unarchive),
    ("attachments.listForChat", crate::transport::rpc::dto::attachments::AttachmentsListForChatParams, crate::features::media::attachments::dto::ListChatAttachmentsResponse, Read, attachments::list_for_chat),
    ("attachments.createUploadUrl", crate::transport::rpc::dto::attachments::AttachmentsCreateUploadUrlParams, crate::features::media::attachments::dto::UploadUrlResponse, Mutation, attachments::create_upload_url),
    ("attachments.getConfig", crate::transport::rpc::dto::attachments::AttachmentsGetConfigParams, crate::features::media::attachments::dto::AttachmentConfigResponse, Read, attachments::get_config),
    ("groups.list", crate::transport::rpc::dto::groups::GroupsListParams, crate::features::chats::dto::groups::ListGroupsResponse, Read, groups::list),
    ("groups.create", crate::transport::rpc::dto::groups::GroupsCreateParams, crate::features::chats::dto::groups::CreateChatResponse, Mutation, groups::create),
    ("groups.get", crate::transport::rpc::dto::groups::GroupsGetParams, crate::features::chats::dto::groups::GroupInfoResponse, Read, groups::get),
    ("groups.update", crate::transport::rpc::dto::groups::GroupsUpdateParams, crate::features::chats::dto::groups::GroupInfoResponse, Mutation, groups::update),
    ("groups.createAvatarUploadUrl", crate::transport::rpc::dto::groups::GroupsCreateAvatarUploadUrlParams, crate::features::chats::dto::groups::AvatarUploadUrlResponse, Mutation, groups::create_avatar_upload_url),
    ("groups.mute", crate::transport::rpc::dto::groups::GroupsMuteParams, crate::features::chats::dto::groups::MuteResponse, Mutation, groups::mute),
    ("groups.unmute", crate::transport::rpc::dto::groups::GroupsUnmuteParams, (), Mutation, groups::unmute),
    ("groups.updateNotificationSetting", crate::transport::rpc::dto::groups::GroupsUpdateNotificationSettingParams, crate::features::chats::dto::groups::ChatNotificationSettingResponse, Mutation, groups::update_notification_setting),
    ("groups.updateSpeakingMode", crate::transport::rpc::dto::groups::GroupsUpdateSpeakingModeParams, crate::features::chats::dto::speaking::GroupSpeakingModeResponse, Mutation, groups::update_speaking_mode),
    ("groups.listMembers", crate::transport::rpc::dto::groups::GroupsListMembersParams, crate::features::chats::dto::members::ListMembersResponse, Read, groups::list_members),
    ("groups.addMember", crate::transport::rpc::dto::groups::GroupsAddMemberParams, crate::features::chats::dto::members::MemberResponse, Mutation, groups::add_member),
    ("groups.removeMember", crate::transport::rpc::dto::groups::GroupsRemoveMemberParams, (), Mutation, groups::remove_member),
    ("groups.updateMember", crate::transport::rpc::dto::groups::GroupsUpdateMemberParams, crate::features::chats::dto::members::MemberResponse, Mutation, groups::update_member),
    ("groups.updateMemberSpeakingMode", crate::transport::rpc::dto::groups::GroupsUpdateMemberSpeakingModeParams, crate::features::chats::dto::speaking::MemberSpeakingModeResponse, Mutation, groups::update_member_speaking_mode),
    ("invites.list", crate::transport::rpc::dto::invites::InvitesListParams, crate::features::chats::dto::invites::ListInvitesResponse, Read, invites::list),
    ("invites.readAccessGroups", crate::features::chats::dto::invites::InviteCatalogQuery, crate::features::chats::dto::invites::InviteReadAccessGroupsResponse, Read, invites::read_access_groups),
    ("invites.medalCatalog", crate::features::chats::dto::invites::InviteCatalogQuery, crate::features::chats::dto::invites::InviteMedalCatalogResponse, Read, invites::medal_catalog),
    ("invites.create", crate::features::chats::dto::invites::CreateInviteBody, crate::features::chats::dto::invites::InviteResponse, Mutation, invites::create),
    ("invites.send", crate::transport::rpc::dto::invites::InvitesSendParams, crate::features::chats::dto::invites::SendInviteMessageResponse, Mutation, invites::send),
    ("invites.get", crate::transport::rpc::dto::invites::InvitesGetParams, crate::features::chats::dto::invites::InviteResponse, Read, invites::get),
    ("invites.getCard", crate::transport::rpc::dto::invites::InvitesGetByCodeParams, crate::features::chats::dto::invites::InviteCardResponse, Read, invites::get_card),
    ("invites.getByCode", crate::transport::rpc::dto::invites::InvitesGetByCodeParams, crate::features::chats::dto::invites::InvitePreviewResponse, Read, invites::get_by_code),
    ("invites.update", crate::transport::rpc::dto::invites::InvitesUpdateParams, crate::features::chats::dto::invites::InviteResponse, Mutation, invites::update),
    ("invites.delete", crate::transport::rpc::dto::invites::InvitesDeleteParams, (), Mutation, invites::delete),
    ("invites.redeem", crate::transport::rpc::dto::invites::InvitesRedeemParams, crate::features::chats::dto::invites::RedeemInviteResponse, Mutation, invites::redeem),
    ("invites.apply", crate::transport::rpc::dto::invites::InvitesApplyParams, crate::features::chats::dto::invites::InviteJoinRequestResponse, Mutation, invites::apply),
    ("invites.myJoinRequest", crate::transport::rpc::dto::invites::InvitesMyJoinRequestParams, crate::features::chats::dto::invites::MyInviteJoinRequestResponse, Read, invites::my_join_request),
    ("invites.listJoinRequests", crate::transport::rpc::dto::invites::InvitesListJoinRequestsParams, crate::features::chats::dto::invites::ListInviteJoinRequestsResponse, Read, invites::list_join_requests),
    ("invites.pendingChats", crate::transport::rpc::dto::invites::InvitesPendingChatsParams, crate::features::chats::dto::invites::PendingInviteChatsResponse, Read, invites::pending_invite_chats),
    ("invites.decideJoinRequest", crate::transport::rpc::dto::invites::InvitesDecideJoinRequestParams, crate::features::chats::dto::invites::InviteJoinRequestResponse, Mutation, invites::decide_join_request),
    ("friends.list", crate::transport::rpc::dto::friends::FriendsListParams, crate::features::social::dto::friends::ListFriendsResponse, Read, friends::list),
    ("friends.getRelationship", crate::transport::rpc::dto::friends::FriendsGetRelationshipParams, crate::features::social::dto::friends::FriendRelationshipResponse, Read, friends::get_relationship),
    ("friends.remove", crate::transport::rpc::dto::friends::FriendsRemoveParams, (), Mutation, friends::remove),
    ("friends.createRequest", crate::transport::rpc::dto::friends::FriendsCreateRequestParams, crate::features::social::dto::friends::FriendRequestResponse, Mutation, friends::create_request),
    ("friends.listRequests", crate::transport::rpc::dto::friends::FriendsListRequestsParams, crate::features::social::dto::friends::ListFriendRequestHistoryResponse, Read, friends::list_requests),
    ("friends.getPendingRequestCount", crate::transport::rpc::dto::friends::FriendsGetPendingRequestCountParams, crate::features::social::dto::friends::PendingFriendRequestCountResponse, Read, friends::get_pending_request_count),
    ("friends.acceptRequest", crate::transport::rpc::dto::friends::FriendsAcceptRequestParams, crate::features::social::dto::friends::FriendRequestResponse, Mutation, friends::accept_request),
    ("friends.rejectRequest", crate::transport::rpc::dto::friends::FriendsRejectRequestParams, crate::features::social::dto::friends::FriendRequestResponse, Mutation, friends::reject_request),
    ("friends.archiveRequest", crate::transport::rpc::dto::friends::FriendsArchiveRequestParams, (), Mutation, friends::archive_request),
    ("friends.getSettings", crate::transport::rpc::dto::friends::FriendsGetSettingsParams, crate::features::social::dto::friends::FriendSettingsResponse, Read, friends::get_settings),
    ("friends.updateSettings", crate::transport::rpc::dto::friends::FriendsUpdateSettingsParams, crate::features::social::dto::friends::FriendSettingsResponse, Mutation, friends::update_settings),
    ("friends.getAddInfo", crate::transport::rpc::dto::friends::FriendsGetAddInfoParams, crate::features::social::dto::friends::FriendAddInfoResponse, Read, friends::get_add_info),
    ("friends.getPresenceSettings", crate::transport::rpc::dto::friends::FriendsGetPresenceSettingsParams, crate::features::social::dto::friends::FriendPresenceSettingsResponse, Read, friends::get_presence_settings),
    ("friends.updatePresenceSettings", crate::transport::rpc::dto::friends::FriendsUpdatePresenceSettingsParams, crate::features::social::dto::friends::FriendPresenceSettingsResponse, Mutation, friends::update_presence_settings),
    ("friends.getReadReceiptSettings", crate::transport::rpc::dto::friends::FriendsGetReadReceiptSettingsParams, crate::features::social::dto::friends::FriendReadReceiptSettingsResponse, Read, friends::get_read_receipt_settings),
    ("friends.updateReadReceiptSettings", crate::transport::rpc::dto::friends::FriendsUpdateReadReceiptSettingsParams, crate::features::social::dto::friends::FriendReadReceiptSettingsResponse, Mutation, friends::update_read_receipt_settings),
    ("privacy.getPresenceSettings", crate::transport::rpc::dto::privacy::PrivacyGetPresenceSettingsParams, crate::features::social::dto::friends::PresenceSettingsResponse, Read, privacy::get_presence_settings),
    ("privacy.updatePresenceSettings", crate::transport::rpc::dto::privacy::PrivacyUpdatePresenceSettingsParams, crate::features::social::dto::friends::PresenceSettingsResponse, Mutation, privacy::update_presence_settings),
    ("privacy.getReadReceiptSettings", crate::transport::rpc::dto::privacy::PrivacyGetReadReceiptSettingsParams, crate::features::social::dto::friends::ReadReceiptSettingsResponse, Read, privacy::get_read_receipt_settings),
    ("privacy.updateReadReceiptSettings", crate::transport::rpc::dto::privacy::PrivacyUpdateReadReceiptSettingsParams, crate::features::social::dto::friends::ReadReceiptSettingsResponse, Mutation, privacy::update_read_receipt_settings),
    ("privacy.listExceptions", crate::transport::rpc::dto::privacy::PrivacyListExceptionsParams, crate::features::social::dto::friends::PrivacyExceptionsResponse, Read, privacy::list_exceptions),
    ("privacy.clearExceptions", crate::transport::rpc::dto::privacy::PrivacyClearExceptionsParams, (), Mutation, privacy::clear_exceptions),
    ("blocks.list", crate::transport::rpc::dto::blocks::BlocksListParams, crate::features::social::dto::blocks::ListBlocksResponse, Read, blocks::list),
    ("blocks.create", crate::transport::rpc::dto::blocks::BlocksCreateParams, (), Mutation, blocks::create),
    ("blocks.delete", crate::transport::rpc::dto::blocks::BlocksDeleteParams, (), Mutation, blocks::delete),
    ("users.getGroupMembership", crate::transport::rpc::dto::users::UsersGetGroupMembershipParams, crate::features::identity::dto::users::ProfileMembershipResponse, Read, users::get_group_membership),
    ("users.listCommonGroups", crate::transport::rpc::dto::users::UsersListCommonGroupsParams, crate::features::chats::dto::groups::ListCommonGroupsResponse, Read, users::list_common_groups),
    ("users.get", crate::transport::rpc::dto::users::UsersGetParams, crate::features::identity::dto::users::UserProfileResponse, Read, users::get),
    ("users.getMe", crate::transport::rpc::dto::users::UsersGetMeParams, crate::features::identity::dto::users::MeResponse, Read, users::get_me),
    ("users.updateStickerPackOrder", crate::transport::rpc::dto::users::UsersUpdateStickerPackOrderParams, (), Mutation, users::update_sticker_pack_order),
    ("users.updateChatSettings", crate::transport::rpc::dto::users::UsersUpdateChatSettingsParams, crate::features::identity::dto::users::ChatSettings, Mutation, users::update_chat_settings),
    ("users.search", crate::transport::rpc::dto::users::UsersSearchParams, crate::features::identity::dto::users::SearchUsersResponse, Read, users::search),
    ("users.getNotificationSettings", crate::transport::rpc::dto::users::UsersGetNotificationSettingsParams, crate::features::identity::dto::users::NotificationSettingsResponse, Read, users::get_notification_settings),
    ("users.updateNotificationSettings", crate::transport::rpc::dto::users::UsersUpdateNotificationSettingsParams, crate::features::identity::dto::users::NotificationSettingsResponse, Mutation, users::update_notification_settings),
    ("users.listNotificationExceptions", crate::transport::rpc::dto::users::UsersListNotificationExceptionsParams, crate::features::chats::dto::groups::NotificationExceptionsResponse, Read, users::list_notification_exceptions),
    ("users.clearNotificationExceptions", crate::transport::rpc::dto::users::UsersClearNotificationExceptionsParams, crate::features::chats::dto::groups::NotificationExceptionsCleared, Mutation, users::clear_notification_exceptions),
    ("push.getVapidPublicKey", crate::transport::rpc::dto::push::PushGetVapidPublicKeyParams, crate::features::notifications::dto::push::VapidPublicKeyResponse, Read, push::get_vapid_public_key),
    ("push.getSubscriptionStatus", crate::transport::rpc::dto::push::PushGetSubscriptionStatusParams, crate::features::notifications::dto::push::SubscriptionStatusResponse, Read, push::get_subscription_status),
    ("push.subscribe", crate::transport::rpc::dto::push::PushSubscribeParams, (), Mutation, push::subscribe),
    ("push.unsubscribe", crate::transport::rpc::dto::push::PushUnsubscribeParams, (), Mutation, push::unsubscribe),
    ("stickers.searchShortcuts", crate::transport::rpc::dto::stickers::StickersSearchShortcutsParams, crate::features::stickers::dto::StickerSearchShortcutsResponse, Read, stickers::search_shortcuts),
    ("stickers.search", crate::features::stickers::dto::StickersSearchParams, crate::features::stickers::dto::StickerSearchResponse, Read, stickers::search),
    ("stickers.listPacks", crate::transport::rpc::dto::stickers::StickersListPacksParams, crate::features::stickers::dto::StickerPackDiscoveryResponse, Read, stickers::list_packs),
    ("stickers.createFromMessage", crate::transport::rpc::dto::stickers::StickersCreateFromMessageParams, crate::features::stickers::dto::StickerSummary, Mutation, stickers::create_from_message),
    ("stickers.createPack", crate::transport::rpc::dto::stickers::StickersCreatePackParams, crate::features::stickers::dto::StickerPackSummary, Mutation, stickers::create_pack),
    ("stickers.getPack", crate::transport::rpc::dto::stickers::StickersGetPackParams, crate::features::stickers::dto::StickerPackDetailResponse, Read, stickers::get_pack),
    ("stickers.updatePack", crate::transport::rpc::dto::stickers::StickersUpdatePackParams, crate::features::stickers::dto::StickerPackSummary, Mutation, stickers::update_pack),
    ("stickers.deletePack", crate::transport::rpc::dto::stickers::StickersDeletePackParams, (), Mutation, stickers::delete_pack),
    ("stickers.listSubscribedPacks", crate::transport::rpc::dto::stickers::StickersListSubscribedPacksParams, crate::features::stickers::dto::StickerPackListResponse, Read, stickers::list_subscribed_packs),
    ("stickers.listOwnedPacks", crate::transport::rpc::dto::stickers::StickersListOwnedPacksParams, crate::features::stickers::dto::StickerPackListResponse, Read, stickers::list_owned_packs),
    ("stickers.subscribeToPack", crate::transport::rpc::dto::stickers::StickersSubscribeToPackParams, (), Mutation, stickers::subscribe_to_pack),
    ("stickers.unsubscribeFromPack", crate::transport::rpc::dto::stickers::StickersUnsubscribeFromPackParams, (), Mutation, stickers::unsubscribe_from_pack),
    ("stickers.update", crate::transport::rpc::dto::stickers::StickersUpdateParams, crate::features::stickers::dto::StickerSummary, Mutation, stickers::update),
    ("stickers.removeFromPack", crate::transport::rpc::dto::stickers::StickersRemoveFromPackParams, (), Mutation, stickers::remove_from_pack),
    ("stickers.get", crate::transport::rpc::dto::stickers::StickersGetParams, crate::features::stickers::dto::StickerDetailResponse, Read, stickers::get),
    ("stickers.favorite", crate::transport::rpc::dto::stickers::StickersFavoriteParams, (), Mutation, stickers::favorite),
    ("stickers.unfavorite", crate::transport::rpc::dto::stickers::StickersUnfavoriteParams, (), Mutation, stickers::unfavorite),
    ("stickers.listFavorites", crate::transport::rpc::dto::stickers::StickersListFavoritesParams, crate::features::stickers::dto::FavoriteStickerListResponse, Read, stickers::list_favorites),
    ("serviceTokens.create", crate::transport::rpc::dto::service_tokens::ServiceTokensCreateParams, crate::features::identity::dto::service_tokens::CreateServiceTokenResponse, Mutation, service_tokens::create),
    ("serviceTokens.list", crate::transport::rpc::dto::service_tokens::ServiceTokensListParams, crate::features::identity::dto::service_tokens::ListServiceTokensResponse, Read, service_tokens::list),
    ("serviceTokens.delete", crate::transport::rpc::dto::service_tokens::ServiceTokensDeleteParams, (), Mutation, service_tokens::delete),
    ("serviceTokens.rotate", crate::transport::rpc::dto::service_tokens::ServiceTokensRotateParams, crate::features::identity::dto::service_tokens::RotateServiceTokenResponse, Mutation, service_tokens::rotate),
    ("sessions.listClients", crate::transport::rpc::dto::sessions::SessionsListClientsParams, Vec<crate::features::presence::dto::OnlineClientConnectionResponse>, Read, sessions::list_clients),
}

/// Dispatch decoded requests without any transport, socket, or HTTP dependency.
/// Ordinary application operations acquire/drop their connections inside a blocking
/// worker; mixed async/DB operations run through the runtime handle in that worker.
pub async fn dispatch_call(
    context: &RpcCallContext,
    call: RpcCall,
    services: &RpcServices,
) -> (Option<RpcResponse>, Option<RpcErrorCode>) {
    let RpcCall { id, method, params } = call;
    let class = method_class(&method);
    let registered_method = registered_name(&method);
    let span = tracing::debug_span!(
        "rpc_request",
        connection_id = context.connection_id,
        rpc_id = ?id,
        method = registered_method
    );
    let result = async {
        if is_sync_control(&method) && !context.message_sync_enabled {
            return Err(RpcError::with_message(
                RpcErrorCode::InvalidParams,
                "message sync is not enabled for this session",
            ));
        }
        if context.session.is_none()
            && method != "session.open"
            && method != "auth.createDevSession"
            && !is_sync_control(&method)
        {
            return Err(RpcError::with_message(
                RpcErrorCode::Unauthorized,
                "Authentication required",
            ));
        }
        match class {
            Some(ExecutionClass::Session | ExecutionClass::Control) => {
                dispatch_registered(context, services, &method, params).await
            }
            Some(ExecutionClass::Read | ExecutionClass::Mutation) => {
                let context = context.clone();
                let services = services.clone();
                let runtime = tokio::runtime::Handle::current();
                let queue =
                    services
                        .metrics
                        .api
                        .start_stage("rpc", registered_method, "blocking_queue");
                tokio::task::spawn_blocking(move || {
                    drop(queue);
                    let stages = services.metrics.api.stages("rpc", registered_method);
                    let authentication = stages.start("authentication");
                    let session = context.verified_session().map_err(RpcError::from)?;
                    if let Err(failure) =
                        crate::features::identity::authentication::check_session_generation_cause(
                            session,
                            &services.token_generation,
                            &services.db,
                        )
                    {
                        let failure = RpcLifecycleFailure::from(failure);
                        if context.rpc_id.is_none() {
                            if let Some(guard_failures) = &context.guard_failures {
                                let _ = guard_failures.send(failure);
                            }
                        }
                        return Err(RpcError::from(failure));
                    }
                    drop(authentication);
                    let _handler = stages.start("handler");
                    runtime.block_on(dispatch_registered(&context, &services, &method, params))
                })
                .await
                .map_err(|error| {
                    tracing::error!(?error, "RPC dispatcher worker failed");
                    RpcError::new(RpcErrorCode::DispatcherInternal)
                })?
            }
            None => Err(RpcError::new(RpcErrorCode::MethodNotFound)),
        }
    }
    .instrument(span)
    .await;
    let error_code = result.as_ref().err().map(|error| error.code);
    (
        id.map(|id| match result {
            Ok(value) => RpcResponse::success(id, value),
            Err(error) => RpcResponse::error(id, error),
        }),
        error_code,
    )
}
