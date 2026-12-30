/** Generated from OpenRPC by scripts/api-codegen.ts. */
import type * as Shared from '../models';

export type { SnowflakeID } from '../models';
export { RpcErrorCode } from './rpc-error-code';
export type {
  AcknowledgeReactionsBody,
  ActiveThread,
  AddMemberBody,
  AdvanceReadRequest,
  AdvanceReadResponse,
  ApiPushProvider,
  ApplyInviteBody,
  AttachmentConfigResponse,
  AttachmentResponse,
  AttachmentState,
  AttachmentUploadPurpose,
  AuthTokenResponse,
  AvatarUploadUrlRequest,
  AvatarUploadUrlResponse,
  BlockRequestBody,
  BlockResponse,
  BulkDeleteMessagesBody,
  BulkDeletedPayload,
  ChatArchiveStateChangedPayload,
  ChatAttachmentKindFilter,
  ChatAttachmentResponse,
  ChatEntry,
  ChatListItem,
  ChatMembershipChangeKind,
  ChatMembershipChangedPayload,
  ChatNotificationSettingResponse,
  ChatSearchItem,
  ChatSettings,
  ConversationCategory,
  ConversationReadStateChangedPayload,
  ConversationRef,
  ConversationSelector,
  ConversationState,
  ConversationStatesPayload,
  ConversationUnreadErrorPayload,
  ConversationUnreadPayload,
  ConversationUnreadSummary,
  ConversationView,
  CreateChatBody,
  CreateChatResponse,
  CreateFriendRequestBody,
  CreateInviteBody,
  CreateMessageBody,
  CreatePinBody,
  CreateServiceTokenRequest,
  CreateServiceTokenResponse,
  CreateStickerPackBody,
  DecideInviteJoinRequestBody,
  DevSessionRequest,
  EntriesResponse,
  ExternalCreateInviteRequest,
  ExternalCreateInviteResponse,
  ExternalInviteChatResponse,
  ExternalInviteMembershipResponse,
  ExternalInviteStatus,
  FavoriteStickerListResponse,
  ForwardMessageBody,
  ForwardMessagesBody,
  ForwardedFromInfo,
  ForwardedMessagePreviewResponse,
  ForwardedMessageResponse,
  ForwardedMessagesPreviewResponse,
  ForwardedMessagesResponse,
  ForwardedReplyResponse,
  FriendAddInfoResponse,
  FriendAddVerificationMode,
  FriendPresenceOverride,
  FriendPresenceSettingsResponse,
  FriendReadReceiptOverride,
  FriendReadReceiptSettingsResponse,
  FriendRelationshipResponse,
  FriendRequestDirection,
  FriendRequestHistoryEntry,
  FriendRequestReceivedPayload,
  FriendRequestResolvedPayload,
  FriendRequestResponse,
  FriendRequestStatus,
  FriendResponse,
  FriendSettingsResponse,
  FriendshipRemovedPayload,
  GroupInfoResponse,
  GroupKind,
  GroupPresenceResponse,
  GroupRole,
  GroupSearchMode,
  GroupSelectorItem,
  GroupSelectorScope,
  GroupSpeakingModeResponse,
  GroupVisibility,
  InviteJoinRequestDecision,
  InviteJoinRequestResponse,
  InviteJoinRequestStatus,
  InviteJoinRequestsChangedPayload,
  InviteMedal,
  InviteMedalCatalogResponse,
  InvitePreviewResponse,
  InviteReadAccessGroup,
  InviteReadAccessGroupsResponse,
  InviteRequirement,
  InviteResponse,
  InviteType,
  LastSeenBucket,
  LinkPreviewImageResponse,
  LinkPreviewInput,
  LinkPreviewInputStatus,
  LinkPreviewResponse,
  LinkPreviewStatus,
  ListBlocksResponse,
  ListChatAttachmentsResponse,
  ListChatThreadsResponse,
  ListChatsResponse,
  ListFriendRequestHistoryResponse,
  ListFriendsResponse,
  ListGroupsResponse,
  ListInviteJoinRequestsResponse,
  ListInvitesResponse,
  ListMembersResponse,
  ListMessagesResponse,
  ListPinsResponse,
  ListReadState,
  ListSavedMessagesResponse,
  ListServiceTokensResponse,
  ListSyncRemoval,
  ListSyncResetReason,
  ListSyncResponse,
  ListThreadParticipantsResponse,
  ListThreadsResponse,
  MainUnread,
  MainUnreadChat,
  MarkAsReadBody,
  MarkAsUnreadBody,
  MarkThreadReadBody,
  MeResponse,
  MemberResponse,
  MemberSpeakingModeResponse,
  MemberSummary,
  MembershipMessagePolicy,
  MembershipMessagePolicyChanged,
  MembershipMessageVisibility,
  MentionBadges,
  MentionInfo,
  MessageIdConflictResponse,
  MessageMetadataInput,
  MessageMetadataResponse,
  MessagePreview,
  MessagePreviewAttachment,
  MessagePreviewSticker,
  MessageResponse,
  MessageSearchSort,
  MessageSyncBatch,
  MessageSyncChange,
  MessageSyncHello,
  MessageSyncPageResult,
  MessageSyncReady,
  MessageSyncReset,
  MessageSyncResetReason,
  MessageSyncResumed,
  MessageSyncRevoked,
  MessageType,
  MuteBody,
  MuteResponse,
  MyInviteJoinRequestResponse,
  NotificationException,
  NotificationExceptionsCleared,
  NotificationExceptionsResponse,
  NotificationPayload,
  NotificationSettingMode,
  NotificationSettingsResponse,
  NotificationType,
  OnlineClientConnectionResponse,
  OnlineClientStatus,
  PatchInviteBody,
  PendingFriendRequestCountResponse,
  PendingInviteChat,
  PendingInviteChatsResponse,
  PinOrderPayload,
  PinResponse,
  PinUpdatePayload,
  PostStickerMultipart,
  PresenceSettingsResponse,
  PresenceSnapshotPayload,
  PresenceUpdatePayload,
  PresenceVisibility,
  PrivacyException,
  PrivacyExceptionKind,
  PrivacyExceptionsResponse,
  PushEnvironment,
  ReactionChange,
  ReactionDetailGroup,
  ReactionDetailResponse,
  ReactionReactor,
  ReactionSummary,
  ReactionUpdatePayload,
  ReadChange,
  ReadReceiptChangedPayload,
  ReadReceiptResponse,
  ReadReceiptSettingsResponse,
  ReadReceiptVisibility,
  ReadStateResponse,
  RedeemInviteBody,
  RedeemInviteResponse,
  RelationshipPendingRequest,
  RelationshipQueryRequest,
  RelationshipQueryResponse,
  RelationshipRequestDirection,
  RelationshipStatus,
  RotateServiceTokenResponse,
  SavedChatSnapshot,
  SavedMessageResponse,
  SavedSenderSnapshot,
  SavedStickerSnapshot,
  SearchChatsResponse,
  SearchMessagesResponse,
  SearchUsersResponse,
  SendInviteMessageBody,
  SendInviteMessageResponse,
  ServerWsMessage,
  ServiceTokenResponse,
  SessionGenerationResponse,
  SpeakingMode,
  SpeakingRestrictedResponse,
  StickerDetailResponse,
  StickerPackChangedPayload,
  StickerPackDetailResponse,
  StickerPackDiscoveryItem,
  StickerPackDiscoveryResponse,
  StickerPackListResponse,
  StickerPackOrderItem,
  StickerPackOrderUpdatePayload,
  StickerPackPreviewSticker,
  StickerPackSort,
  StickerPackSubscriptionChange,
  StickerPackSummary,
  StickerPackVisibility,
  StickerSummary,
  StickersStickerMediaResponse,
  SubscribeBody,
  SubscribeKeys,
  SubscriptionStatusResponse,
  SystemMessageKind,
  SystemMessageLinks,
  ThreadActivity,
  ThreadDiscoverySnapshot,
  ThreadEntry,
  ThreadInfo,
  ThreadListItem,
  ThreadMembershipChangedPayload,
  ThreadOrder,
  ThreadSubscriptionStatusResponse,
  ThreadUpdatePayload,
  TicketResponse,
  UnreadCategory,
  UnreadCollection,
  UnreadCountResponse,
  UnreadMentionIdsResponse,
  UnreadReactionIdsResponse,
  UnreadReactionsAckResponse,
  UnreadSnapshotRequest,
  UnreadSnapshotResponse,
  UnreadState,
  UnreadStatesRequest,
  UnreadStatesResponse,
  UnreadSyncHello,
  UnreadThreadCountResponse,
  UnsubscribeBody,
  UpdateChatBody,
  UpdateChatSettings,
  UpdateFriendPresenceSettingsBody,
  UpdateFriendReadReceiptSettingsBody,
  UpdateFriendSettingsBody,
  UpdateMemberBody,
  UpdateMessageBody,
  UpdateNotificationSettingRequest,
  UpdateNotificationSettingsRequest,
  UpdatePresenceSettingsBody,
  UpdateReadReceiptSettingsBody,
  UpdateSpeakingModeRequest,
  UpdateStickerBody,
  UpdateStickerPackBody,
  UpdateStickerPackOrderItem,
  UpdateStickerPackOrderRequest,
  UploadUrlRequest,
  UploadUrlResponse,
  User,
  UserGroupTagInfo,
  UserPresenceResponse,
  UserSearchMode,
  VapidPublicKeyResponse,
} from '../models';

export type AttachmentsCreateUploadUrlParams = {
  contentType: string;
  filename: string;
  height?: number;
  purpose?: Shared.AttachmentUploadPurpose;
  size: number;
  width?: number;
};
export type AttachmentsGetConfigParams = {};
export type AttachmentsListForChatParams = {
  after?: Shared.SnowflakeID;
  before?: Shared.SnowflakeID;
  chatId: Shared.SnowflakeID;
  includeSender?: boolean;
  kind: Shared.ChatAttachmentKindFilter;
  limit?: number;
  threadId?: Shared.SnowflakeID;
};
export type AuthCreateDevSessionParams = { clientId?: string; messageSync?: number; uid: number; unreadSync?: number };
export type AuthCreateDevSessionResult = { messageSync?: number; token: string; unreadSync?: number };
export type AuthRefreshParams = {};
export type BlocksCreateParams = { uid: number };
export type BlocksDeleteParams = { uid: number };
export type BlocksListParams = {};
export type ChatsAcknowledgeReactionsParams = {
  chatId: Shared.SnowflakeID;
  readThrough?: string;
  threadId?: Shared.SnowflakeID;
};
export type ChatsArchiveParams = { chatId: Shared.SnowflakeID };
export type ChatsGetReadReceiptParams = { chatId: Shared.SnowflakeID; threadId?: Shared.SnowflakeID };
export type ChatsGetTotalUnreadCountParams = {};
export type ChatsGetUnreadCountParams = { chatId: Shared.SnowflakeID };
export type ChatsListMentionsParams = { chatId: Shared.SnowflakeID; max?: number; threadId?: Shared.SnowflakeID };
export type ChatsListParams = {
  after?: Shared.SnowflakeID;
  archived?: boolean;
  chatId?: Shared.SnowflakeID;
  limit?: number;
};
export type ChatsListUnreadReactionsParams = {
  after?: string;
  chatId: Shared.SnowflakeID;
  max?: number;
  threadId?: Shared.SnowflakeID;
};
export type ChatsMarkAsReadParams = { chatId: Shared.SnowflakeID; messageId: Shared.SnowflakeID };
export type ChatsMarkAsUnreadParams = { chatId: Shared.SnowflakeID; messageId?: Shared.SnowflakeID };
export type ChatsUnarchiveParams = { chatId: Shared.SnowflakeID };
export type ClearExceptionsQuery = { kind: Shared.GroupKind };
export type CommonGroup = { avatar?: string; id: Shared.SnowflakeID; name: string };
export type ConversationsWatchStatesParams = { conversations: Array<Shared.ConversationRef>; requestId: number };
export type ConversationsWatchUnreadParams = {
  appBadge?: boolean;
  requestId: number;
  views: Array<Shared.ConversationView>;
};
export type CreateStickerFromMessageBody = {
  chatId: Shared.SnowflakeID;
  emoji?: string;
  messageId: Shared.SnowflakeID;
  name?: string;
};
export type EmptyResult = {};
export type ExceptionsQuery = { after?: Shared.SnowflakeID; kind: Shared.GroupKind; limit?: number };
export type FilteredSearchMessagesQuery = {
  after?: string;
  before?: string;
  chatId?: Shared.SnowflakeID;
  hasAttachment?: boolean;
  hasLink?: boolean;
  limit?: number;
  offset?: number;
  q?: string;
  senderUid?: number;
  sort?: Shared.MessageSearchSort;
  threadId?: Shared.SnowflakeID;
};
export type ForwardPlaceholder = 'pendingAudio' | 'nestedForward' | 'groupInvite';
export type ForwardTarget = { chatId: Shared.SnowflakeID; clientGeneratedId: string; threadId?: Shared.SnowflakeID };
export type FriendsAcceptRequestParams = { requestId: Shared.SnowflakeID };
export type FriendsArchiveRequestParams = { requestId: Shared.SnowflakeID };
export type FriendsCreateRequestParams = { message?: string; toUid: number };
export type FriendsGetAddInfoParams = { uid: number };
export type FriendsGetPendingRequestCountParams = {};
export type FriendsGetPresenceSettingsParams = { uid: number };
export type FriendsGetReadReceiptSettingsParams = { uid: number };
export type FriendsGetRelationshipParams = { uid: number };
export type FriendsGetSettingsParams = {};
export type FriendsListParams = {};
export type FriendsListRequestsParams = { archived?: boolean; requestId?: Shared.SnowflakeID };
export type FriendsRejectRequestParams = { requestId: Shared.SnowflakeID };
export type FriendsRemoveParams = { uid: number };
export type FriendsUpdatePresenceSettingsParams = { override: Shared.FriendPresenceOverride; uid: number };
export type FriendsUpdateReadReceiptSettingsParams = { override: Shared.FriendReadReceiptOverride; uid: number };
export type FriendsUpdateSettingsParams = { mode: Shared.FriendAddVerificationMode; question?: string };
export type GetInviteByCodeQuery = { inviteCode: string };
export type GroupsAddMemberParams = { chatId: Shared.SnowflakeID; role?: Shared.GroupRole; uid: number };
export type GroupsCreateAvatarUploadUrlParams = {
  chatId: Shared.SnowflakeID;
  contentType: string;
  filename: string;
  height?: number;
  size: number;
  width?: number;
};
export type GroupsCreateParams = { name?: string };
export type GroupsGetParams = { chatId: Shared.SnowflakeID };
export type GroupsListMembersParams = {
  after?: number;
  chatId: Shared.SnowflakeID;
  limit?: number;
  mode?: Shared.UserSearchMode;
  q?: string;
};
export type GroupsListParams = {
  after?: Shared.SnowflakeID;
  limit?: number;
  mode?: Shared.GroupSearchMode;
  q?: string;
  scope?: Shared.GroupSelectorScope;
};
export type GroupsMuteParams = { chatId: Shared.SnowflakeID; durationSeconds?: number };
export type GroupsRemoveMemberParams = { chatId: Shared.SnowflakeID; deleteMessages?: string; uid: number };
export type GroupsUnmuteParams = { chatId: Shared.SnowflakeID };
export type GroupsUpdateMemberParams = { chatId: Shared.SnowflakeID; role: Shared.GroupRole; uid: number };
export type GroupsUpdateMemberSpeakingModeParams = {
  chatId: Shared.SnowflakeID;
  speakingMode: Shared.SpeakingMode;
  uid: number;
};
export type GroupsUpdateNotificationSettingParams = {
  chatId: Shared.SnowflakeID;
  durationSeconds?: number;
  mode: Shared.NotificationSettingMode;
};
export type GroupsUpdateParams = {
  avatarImageId?: Shared.SnowflakeID | null;
  chatId: Shared.SnowflakeID;
  description?: string;
  membershipMessageVisibility?: Shared.MembershipMessageVisibility;
  name?: string;
  visibility?: Shared.GroupVisibility;
};
export type GroupsUpdateSpeakingModeParams = { chatId: Shared.SnowflakeID; speakingMode: Shared.SpeakingMode };
export type InviteCardResponse = { avatar?: string; description?: string; expiresAt?: string; name: string };
export type InviteCatalogQuery = { chatId: Shared.SnowflakeID };
export type InvitesApplyParams = { code: string; verificationMessage?: string };
export type InvitesDecideJoinRequestParams = {
  decision: Shared.InviteJoinRequestDecision;
  requestId: Shared.SnowflakeID;
};
export type InvitesDeleteParams = { inviteId: Shared.SnowflakeID };
export type InvitesGetByCodeParams = { inviteCode: string };
export type InvitesGetParams = { inviteId: Shared.SnowflakeID };
export type InvitesListJoinRequestsParams = { after?: string; chatId: Shared.SnowflakeID; limit?: number };
export type InvitesListParams = { activeOnly?: boolean; after?: string; groupId?: Shared.SnowflakeID; limit?: number };
export type InvitesMyJoinRequestParams = { chatId: Shared.SnowflakeID };
export type InvitesPendingChatsParams = {};
export type InvitesRedeemParams = { code: string };
export type InvitesSendParams = {
  clientGeneratedId: string;
  destinationChatId: Shared.SnowflakeID;
  expiresAt?: string;
  inviteId?: Shared.SnowflakeID;
  sourceChatId: Shared.SnowflakeID;
};
export type InvitesUpdateParams = { expiresAt?: string | null; inviteId: Shared.SnowflakeID };
export type ListChatAttachmentsQuery = {
  after?: Shared.SnowflakeID;
  before?: Shared.SnowflakeID;
  includeSender?: boolean;
  kind: Shared.ChatAttachmentKindFilter;
  limit?: number;
  threadId?: Shared.SnowflakeID;
};
export type ListChatThreadsQuery = {
  cursor?: string;
  includeLastReply?: boolean;
  limit?: number;
  order?: Shared.ThreadOrder;
};
export type ListChatsQuery = {
  after?: Shared.SnowflakeID;
  archived?: boolean;
  chatId?: Shared.SnowflakeID;
  limit?: number;
};
export type ListCommonGroupsResponse = { groups: Array<CommonGroup>; nextCursor?: Shared.SnowflakeID };
export type ListFriendRequestsQuery = { archived?: boolean; requestId?: Shared.SnowflakeID };
export type ListGroupsQuery = {
  after?: Shared.SnowflakeID;
  limit?: number;
  mode?: Shared.GroupSearchMode;
  q?: string;
  scope?: Shared.GroupSelectorScope;
};
export type ListInviteJoinRequestsQuery = { after?: string; chatId: Shared.SnowflakeID; limit?: number };
export type ListInvitesQuery = { activeOnly?: boolean; after?: string; groupId?: Shared.SnowflakeID; limit?: number };
export type ListMembersQuery = { after?: number; limit?: number; mode?: Shared.UserSearchMode; q?: string };
export type ListMessagesQuery = {
  after?: Shared.SnowflakeID;
  around?: Shared.SnowflakeID;
  before?: Shared.SnowflakeID;
  max?: number;
  threadId?: Shared.SnowflakeID;
};
export type ListSavedMessagesQuery = { before?: Shared.SnowflakeID; limit?: number };
export type ListThreadParticipantsQuery = { cursor?: number; limit?: number };
export type ListThreadsQuery = { archived?: boolean; before?: string; limit?: number; rootId?: Shared.SnowflakeID };
export type MessageSyncChat = { chatId: Shared.SnowflakeID; cursor?: string };
export type MessageSyncPageParams = {
  after?: Shared.SnowflakeID;
  around?: Shared.SnowflakeID;
  before?: Shared.SnowflakeID;
  chatId: Shared.SnowflakeID;
  max?: number;
  requestId: number;
  threadId?: Shared.SnowflakeID;
};
export type MessageSyncResumeParams = {
  chats: Array<MessageSyncChat>;
  last: boolean;
  priorityChatId?: Shared.SnowflakeID;
  threadDiscoveryChatId?: Shared.SnowflakeID;
};
export type MessagesDeleteManyParams = { chatId: Shared.SnowflakeID; messageIds: Array<Shared.SnowflakeID> };
export type MessagesDeleteParams = { chatId: Shared.SnowflakeID; messageId: Shared.SnowflakeID };
export type MessagesEditParams = {
  attachmentIds?: Array<Shared.SnowflakeID>;
  chatId: Shared.SnowflakeID;
  message: string;
  messageId: Shared.SnowflakeID;
  metadata?: Shared.MessageMetadataInput;
  spoileredAttachmentIds?: Array<Shared.SnowflakeID>;
};
export type MessagesForwardOneParams = {
  allowPlaceholders?: boolean;
  chatId: Shared.SnowflakeID;
  clientGeneratedId: string;
  messageId: Shared.SnowflakeID;
  sourceChatId: Shared.SnowflakeID;
  threadId?: Shared.SnowflakeID;
};
export type MessagesForwardParams = {
  allowPlaceholders?: boolean;
  chatId: Shared.SnowflakeID;
  clientGeneratedId: string;
  messageIds: Array<Shared.SnowflakeID>;
  sourceChatId: Shared.SnowflakeID;
  threadId?: Shared.SnowflakeID;
};
export type MessagesGetParams = { chatId: Shared.SnowflakeID; messageId: Shared.SnowflakeID };
export type MessagesListForwardedBundleMessagesParams = {
  bundleId: Shared.SnowflakeID;
  chatId: Shared.SnowflakeID;
  messageId: Shared.SnowflakeID;
};
export type MessagesListForwardedMessagesParams = { chatId: Shared.SnowflakeID; messageId: Shared.SnowflakeID };
export type MessagesListParams = {
  after?: Shared.SnowflakeID;
  around?: Shared.SnowflakeID;
  before?: Shared.SnowflakeID;
  chatId: Shared.SnowflakeID;
  max?: number;
  threadId?: Shared.SnowflakeID;
};
export type MessagesPreviewLinksParams = { chatId: Shared.SnowflakeID; urls: Array<string> };
export type MessagesSendForwardParams = {
  chatId: Shared.SnowflakeID;
  clientGeneratedId: string;
  confirmedPlaceholders?: { [key: string]: ForwardPlaceholder };
  messageIds: Array<Shared.SnowflakeID>;
  sourceChatId: Shared.SnowflakeID;
  threadId?: Shared.SnowflakeID;
};
export type MessagesSendInThreadParams = {
  attachmentIds?: Array<Shared.SnowflakeID>;
  chatId: Shared.SnowflakeID;
  clientGeneratedId: string;
  markRead?: boolean;
  message?: string;
  messageType: Shared.MessageType;
  metadata?: Shared.MessageMetadataInput;
  replyToId?: Shared.SnowflakeID;
  spoileredAttachmentIds?: Array<Shared.SnowflakeID>;
  stickerId?: Shared.SnowflakeID;
  threadId: Shared.SnowflakeID;
};
export type MessagesSendParams = {
  attachmentIds?: Array<Shared.SnowflakeID>;
  chatId: Shared.SnowflakeID;
  clientGeneratedId: string;
  markRead?: boolean;
  message?: string;
  messageType: Shared.MessageType;
  metadata?: Shared.MessageMetadataInput;
  replyToId?: Shared.SnowflakeID;
  spoileredAttachmentIds?: Array<Shared.SnowflakeID>;
  stickerId?: Shared.SnowflakeID;
};
export type MyInviteJoinRequestQuery = { chatId: Shared.SnowflakeID };
export type PinsCreateForThreadParams = {
  chatId: Shared.SnowflakeID;
  messageId: Shared.SnowflakeID;
  threadRootId: Shared.SnowflakeID;
};
export type PinsCreateParams = { chatId: Shared.SnowflakeID; messageId: Shared.SnowflakeID };
export type PinsDeleteForThreadParams = {
  chatId: Shared.SnowflakeID;
  pinId: Shared.SnowflakeID;
  threadRootId: Shared.SnowflakeID;
};
export type PinsDeleteParams = { chatId: Shared.SnowflakeID; pinId: Shared.SnowflakeID };
export type PinsListForThreadParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type PinsListParams = { chatId: Shared.SnowflakeID };
export type PinsReorderForThreadParams = {
  chatId: Shared.SnowflakeID;
  pinIds: Array<Shared.SnowflakeID>;
  threadRootId: Shared.SnowflakeID;
};
export type PinsReorderParams = { chatId: Shared.SnowflakeID; pinIds: Array<Shared.SnowflakeID> };
export type PresenceWatchParams = { chatIds?: Array<Shared.SnowflakeID>; requestId?: number; userIds?: Array<number> };
export type PrivacyClearExceptionsParams = { kind: Shared.PrivacyExceptionKind };
export type PrivacyExceptionsQuery = { kind: Shared.PrivacyExceptionKind };
export type PrivacyGetPresenceSettingsParams = {};
export type PrivacyGetReadReceiptSettingsParams = {};
export type PrivacyListExceptionsParams = { kind: Shared.PrivacyExceptionKind };
export type PrivacyUpdatePresenceSettingsParams = { visibility: Shared.PresenceVisibility };
export type PrivacyUpdateReadReceiptSettingsParams = { visibility: Shared.ReadReceiptVisibility };
export type ProfileGroupMembership = { joinedAt: string; management?: ProfileMemberManagement; name: string };
export type ProfileMedal = { id: number; imageUrl?: string; name: string };
export type ProfileMemberManagement = {
  groupSpeakingMode: Shared.SpeakingMode;
  role: Shared.GroupRole;
  speakingMode: Shared.SpeakingMode;
};
export type ProfileMembershipResponse = { commonGroupCount: number; groupMembership?: ProfileGroupMembership };
export type PushGetSubscriptionStatusParams = {
  deviceToken?: string;
  endpoint?: string;
  environment?: Shared.PushEnvironment;
  provider?: Shared.ApiPushProvider;
};
export type PushGetVapidPublicKeyParams = {};
export type PushSubscribeParams = {
  deviceToken?: string;
  endpoint?: string;
  environment?: Shared.PushEnvironment;
  keys?: Shared.SubscribeKeys;
  provider?: Shared.ApiPushProvider;
};
export type PushUnsubscribeParams = {
  deviceToken?: string;
  endpoint?: string;
  environment?: Shared.PushEnvironment;
  provider?: Shared.ApiPushProvider;
};
export type ReactionsAddParams = { chatId: Shared.SnowflakeID; emoji: string; messageId: Shared.SnowflakeID };
export type ReactionsListParams = { chatId: Shared.SnowflakeID; messageId: Shared.SnowflakeID };
export type ReactionsRemoveParams = { chatId: Shared.SnowflakeID; emoji: string; messageId: Shared.SnowflakeID };
export type ReadReceiptQuery = { threadId?: Shared.SnowflakeID };
export type RemoveMemberQuery = { deleteMessages?: string };
export type ReorderPinsBody = { pinIds: Array<Shared.SnowflakeID> };
export type SavedMessagesDeleteByMessageParams = { messageId: Shared.SnowflakeID };
export type SavedMessagesDeleteParams = { savedMessageId: Shared.SnowflakeID };
export type SavedMessagesListForChatParams = {
  before?: Shared.SnowflakeID;
  chatId: Shared.SnowflakeID;
  limit?: number;
};
export type SavedMessagesListForwardedBundleMessagesParams = {
  bundleId: Shared.SnowflakeID;
  savedMessageId: Shared.SnowflakeID;
};
export type SavedMessagesListForwardedMessagesParams = { savedMessageId: Shared.SnowflakeID };
export type SavedMessagesListParams = { before?: Shared.SnowflakeID; limit?: number };
export type SavedMessagesSaveParams = { messageId: Shared.SnowflakeID };
export type SearchChatsQuery = { q?: string };
export type SearchUsersQuery = { excludeMemberOf?: Shared.SnowflakeID; limit?: number; q?: string };
export type SendForwardResponse = { message?: Shared.MessageResponse; messageId: Shared.SnowflakeID };
export type ServiceTokensCreateParams = { name: string; policyIds?: Array<string> };
export type ServiceTokensDeleteParams = { id: Shared.SnowflakeID };
export type ServiceTokensListParams = {};
export type ServiceTokensRotateParams = { id: Shared.SnowflakeID };
export type SessionInvalidatedNotification = { reason: SessionInvalidatedReason };
export type SessionInvalidatedReason = 'revoked';
export type SessionOpenParams = {
  appVersion?: string;
  messageSync?: number;
  protocolVersion: number;
  token?: string;
  unreadSync?: number;
};
export type SessionOpenResult =
  | {
      authenticated: true;
      clientId: string;
      messageSync?: number;
      protocolVersion: 1;
      uid: number;
      unreadSync?: number;
    }
  | { authenticated: false; protocolVersion: 1 };
export type SessionPingParams = { state?: Shared.OnlineClientStatus };
export type SessionSetAppStateParams = { state?: Shared.OnlineClientStatus };
export type SessionUnavailableNotification = { reason: SessionUnavailableReason };
export type SessionUnavailableReason = 'authLookupUnavailable' | 'messageSyncUnavailable';
export type SessionsListClientsParams = {};
export type StickerPackDiscoveryQuery = { limit?: number; offset?: number; q?: string; sort?: Shared.StickerPackSort };
export type StickerSearchItem = {
  createdAt: string;
  emoji: string;
  id: Shared.SnowflakeID;
  isFavorited: boolean;
  media: Shared.StickersStickerMediaResponse;
  name: string;
  packId?: Shared.SnowflakeID;
};
export type StickerSearchResponse = { hasMore: boolean; stickers: Array<StickerSearchItem> };
export type StickerSearchShortcutsResponse = { emojis: Array<string>; maxAgeSeconds: number };
export type StickersCreateFromMessageParams = {
  chatId: Shared.SnowflakeID;
  emoji?: string;
  messageId: Shared.SnowflakeID;
  name?: string;
  packId: Shared.SnowflakeID;
};
export type StickersCreatePackParams = {
  description?: string;
  name: string;
  visibility?: Shared.StickerPackVisibility;
};
export type StickersDeletePackParams = { packId: Shared.SnowflakeID };
export type StickersFavoriteParams = { stickerId: Shared.SnowflakeID };
export type StickersGetPackParams = { packId: Shared.SnowflakeID };
export type StickersGetParams = { stickerId: Shared.SnowflakeID };
export type StickersListFavoritesParams = {};
export type StickersListOwnedPacksParams = {};
export type StickersListPacksParams = { limit?: number; offset?: number; q?: string; sort?: Shared.StickerPackSort };
export type StickersListSubscribedPacksParams = {};
export type StickersRemoveFromPackParams = { packId: Shared.SnowflakeID; stickerId: Shared.SnowflakeID };
export type StickersSearchParams = { emojis?: Array<string>; limit?: number; offset?: number; q: string };
export type StickersSearchShortcutsParams = {};
export type StickersSubscribeToPackParams = { packId: Shared.SnowflakeID };
export type StickersUnfavoriteParams = { stickerId: Shared.SnowflakeID };
export type StickersUnsubscribeFromPackParams = { packId: Shared.SnowflakeID };
export type StickersUpdatePackParams = {
  description?: string;
  name?: string;
  packId: Shared.SnowflakeID;
  visibility?: Shared.StickerPackVisibility;
};
export type StickersUpdateParams = { emoji?: string | null; name?: string | null; stickerId: Shared.SnowflakeID };
export type SubscriptionStatusQuery = {
  deviceToken?: string;
  endpoint?: string;
  environment?: Shared.PushEnvironment;
  provider?: Shared.ApiPushProvider;
};
export type ThreadDiscoveryParams = { chatId: Shared.SnowflakeID; requestId: number; stop?: boolean };
export type ThreadsArchiveParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type ThreadsGetReadStateParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type ThreadsGetSubscriptionStatusParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type ThreadsGetUnreadCountParams = {};
export type ThreadsListForChatParams = {
  chatId: Shared.SnowflakeID;
  cursor?: string;
  includeLastReply?: boolean;
  limit?: number;
  order?: Shared.ThreadOrder;
};
export type ThreadsListForwardSourcesParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type ThreadsListForwardSourcesResponse = { messages: Array<Shared.MessageResponse> };
export type ThreadsListParams = { archived?: boolean; before?: string; limit?: number; rootId?: Shared.SnowflakeID };
export type ThreadsListParticipantsParams = {
  chatId: Shared.SnowflakeID;
  cursor?: number;
  limit?: number;
  threadRootId: Shared.SnowflakeID;
};
export type ThreadsMarkAsReadParams = {
  chatId: Shared.SnowflakeID;
  messageId: Shared.SnowflakeID;
  threadRootId: Shared.SnowflakeID;
};
export type ThreadsSetMutedParams = { chatId: Shared.SnowflakeID; muted: boolean; threadRootId: Shared.SnowflakeID };
export type ThreadsSubscribeParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type ThreadsUnarchiveParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type ThreadsUnsubscribeParams = { chatId: Shared.SnowflakeID; threadRootId: Shared.SnowflakeID };
export type UnreadMentionsQuery = { max?: number; threadId?: Shared.SnowflakeID };
export type UnreadReactionsQuery = { after?: string; max?: number; threadId?: Shared.SnowflakeID };
export type UserProfileResponse = {
  avatarUrl?: string;
  commonGroupCount: number;
  customStatus?: string;
  gender: number;
  groupMembership?: ProfileGroupMembership;
  medals: Array<ProfileMedal>;
  registeredAt?: string;
  signature?: string;
  uid: number;
  userGroup?: Shared.UserGroupTagInfo;
  username?: string;
};
export type UsersClearNotificationExceptionsParams = { kind: Shared.GroupKind };
export type UsersGetGroupMembershipParams = { groupId?: Shared.SnowflakeID; uid: number };
export type UsersGetMeParams = {};
export type UsersGetNotificationSettingsParams = {};
export type UsersGetParams = { groupId?: Shared.SnowflakeID; uid: number };
export type UsersListCommonGroupsParams = { after?: Shared.SnowflakeID; limit?: number; uid: number };
export type UsersListNotificationExceptionsParams = {
  after?: Shared.SnowflakeID;
  kind: Shared.GroupKind;
  limit?: number;
};
export type UsersSearchParams = { excludeMemberOf?: Shared.SnowflakeID; limit?: number; q?: string };
export type UsersUpdateChatSettingsParams = { showMembershipMessages?: boolean; showUnreadMessageCount?: boolean };
export type UsersUpdateNotificationSettingsParams = {
  muteDirectChatsByDefault?: boolean;
  muteGroupChatsByDefault?: boolean;
};
export type UsersUpdateStickerPackOrderParams = { order: Array<Shared.UpdateStickerPackOrderItem> };
