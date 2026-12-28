import { computed, signal } from '@angular/core';
import { filter, map, merge, Subject, type Observable } from 'rxjs';
import type { ChatListItem, MeResponse, MessagePreview, MessageResponse } from '../../generated/models';
import {
  MembershipMessageVisibility,
  GroupKind,
  MessageType,
  ServerWsMessageType,
  UnreadCategory,
  type ServerWsMessage,
  type UnreadState,
} from '../../generated/models';
import { isMessageChange, type MessageChange, type PinChange } from '../messages/message-change';
import { decodeId, encodeId } from './snowflake-id';
import { type RpcConnectionFailure, RpcConnectionState } from './rpc-transport';
import type { ResyncReason } from './connection';

export const testUser: MeResponse = {
  uid: 1,
  username: '测试用户',
  forumSpaceUrl: 'https://forum.example/wetty3/profile/',
  gender: 0,
  permissions: [],
  stickerPackOrder: [],
  muteGroupChatsByDefault: true,
  muteDirectChatsByDefault: false,
  showMembershipMessages: true,
  showUnreadMessageCount: false,
};
export const testChat: ChatListItem = {
  membershipMessagePolicy: { visibility: MembershipMessageVisibility.members, canView: true },
  id: encodeId('9007199254740993'),
  kind: GroupKind.group,
  name: '测试群',
  archived: false,
  muteOverride: false,
  isMuted: false,
  unreadCount: 2,
  unreadMentions: 0,
  unreadReactions: 0,
};
export const testMessage: MessageResponse = {
  id: encodeId('9007199254741003'),
  chatId: testChat.id,
  clientGeneratedId: 'test-message',
  createdAt: '2026-09-05T12:00:00Z',
  sender: { uid: 1, name: '测试用户', gender: 0 },
  message: '测试消息',
  messageType: MessageType.text,
  isDeleted: false,
  isEdited: false,
  hasAttachments: false,
  attachments: [],
  reactions: [],
};

/** Server fixtures use decimal strings; application fixtures above use encoded IDs. */
export const wireChat = { ...testChat, id: decodeId(testChat.id) };
export const wireMessage = {
  ...testMessage,
  id: decodeId(testMessage.id),
  chatId: decodeId(testMessage.chatId),
};

/** Wire unread fixtures use decimal IDs just like real selective responses. */
export function wireUnreadState(
  scope: { chatId: string; threadId?: string },
  patch: Partial<Omit<UnreadState, 'chatId' | 'threadId' | 'lastReadMessageId'>> & {
    lastReadMessageId?: string | null;
  } = {},
) {
  return {
    ...scope,
    category: scope.threadId == null ? UnreadCategory.group : UnreadCategory.thread,
    archived: false,
    muted: false,
    unreadMessageCount: 0,
    lastReadMessageId: null,
    reactionsReadAt: null,
    hasUnreadMention: false,
    hasUnreadReaction: false,
    ...(scope.threadId == null ? {} : { subscribed: true }),
    ...patch,
  };
}

export function mockRealtime({
  messages$ = new Subject<MessageResponse>(),
  events$ = new Subject<ServerWsMessage>(),
  resync$ = new Subject<void>() as Observable<ResyncReason | void>,
  connected = signal(true),
  unreadSync = signal(true),
} = {}) {
  return {
    connected,
    unreadSync,
    state: computed(() => (connected() ? RpcConnectionState.Authenticated : RpcConnectionState.Reconnecting)),
    browserOnline: signal(true),
    checkingConnection: signal(false),
    failure: signal<RpcConnectionFailure | undefined>(undefined),
    events$: merge(
      events$,
      messages$.pipe(map((payload): ServerWsMessage => ({ type: ServerWsMessageType.message, payload }))),
    ),
    resync$,
    messages$: merge(
      messages$,
      events$.pipe(
        filter((event) => event.type === ServerWsMessageType.message),
        map((event) => event.payload),
      ),
    ),
    changes$: events$.pipe(filter(isMessageChange)),
    accept: (message: MessageResponse) => events$.next({ type: ServerWsMessageType.message, payload: message }),
    acceptPin: (event: PinChange) => events$.next(event),
    acceptChange: (event: MessageChange) => events$.next(event),
    redactKnownRecalls: (message: MessageResponse) => message,
    redactKnownRecallPreview: (preview: MessagePreview | undefined) => preview,
    watchPresence: () => {},
  };
}
