import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  FriendRequestStatus,
  GroupKind,
  MembershipMessageVisibility,
  MessageSyncResetReason,
  MessageType,
  SystemMessageKind,
  NotificationType,
  ChatMembershipChangeKind,
  ServerWsMessageType,
  UnreadCategory,
  type MessageResponse,
  type ServerWsMessage,
} from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
import { RpcErrorCode } from '../api/rpc-error';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { decodeId, encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage, wireUnreadState } from '../api/testing';
import { ChatListError, ChatListStore, type ChatQuery } from './chat-list-store';
import { ChatStore } from './chat-store';
import { MessageSync } from '../messages/message-sync';
import { SessionStore } from '../session/session-store';

describe('ChatListStore', () => {
  let data: ChatListStore;
  let query: ChatQuery;
  let releaseQuery: () => void;
  let messages: Connection;
  let peer: RpcTestPeer;
  let incoming: Subject<MessageResponse>;
  let events: Subject<ServerWsMessage>;
  let resync: Subject<ResyncReason | void>;
  let connected: WritableSignal<boolean>;
  let autoSelect: boolean;
  const main = { chatId: wireChat.id };
  const revisions = { sharedRevision: '1', personalRevision: '1' };
  const metadataRow = { ...testChat, unreadCount: 0, unreadMentions: undefined, unreadReactions: undefined };

  beforeEach(() => {
    incoming = new Subject<MessageResponse>();
    events = new Subject<ServerWsMessage>();
    resync = new Subject<ResyncReason | void>();
    connected = signal(true);
    autoSelect = true;
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        {
          provide: Connection,
          useValue: mockRealtime({ messages$: incoming, resync$: resync, events$: events, connected }),
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    data = TestBed.inject(ChatListStore);
    query = data.chats(false);
    releaseQuery = query.activate();
    messages = TestBed.inject(Connection);
    TestBed.tick();
  });

  afterEach(() => {
    try {
      peer.verify();
    } finally {
      vi.useRealTimers();
      TestBed.resetTestingModule();
    }
  });

  function expectChats(params: Record<string, unknown> = { limit: 50 }) {
    return peer.expect('chats.list', params);
  }

  function expectThreads(params: Record<string, unknown>) {
    return peer.expect('threads.list', params);
  }

  function expectUnread(chatId = wireChat.id) {
    return peer.expect('chats.getUnreadStates', { conversations: [{ chatId }] });
  }

  function authWithManualSelections() {
    autoSelect = false;
    TestBed.inject(SessionStore).user.set(testUser);
  }

  function expectReceipt(chatId: string, threadId?: string) {
    return peer.expect('chats.getReadReceipt', { chatId, ...(threadId ? { threadId } : {}) });
  }

  function expectMarkRead(chatId: string, messageId: string) {
    return peer.expect('chats.advanceRead', { chatId, messageId });
  }

  function expectArchive(chatId: string) {
    return peer.expect('chats.archive', { chatId });
  }

  function expectUnarchive(chatId: string) {
    return peer.expect('chats.unarchive', { chatId });
  }

  function expectNotificationSetting(chatId: string, mode: string) {
    return peer.expect('groups.updateNotificationSetting', { chatId, mode });
  }

  function selectQuery(archived: boolean) {
    releaseQuery();
    query = data.chats(archived);
    releaseQuery = query.activate();
  }

  async function flushReads() {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(100);
    else await new Promise((resolve) => setTimeout(resolve, 110));
  }

  async function settle() {
    for (let step = 0; step < 8; step++) await Promise.resolve();
    TestBed.tick();
    for (let step = 0; step < 4; step++) await Promise.resolve();
    if (autoSelect) {
      for (const request of peer.match('chats.getUnreadStates')) {
        const scopes = request.params?.['conversations'] as { chatId: string; threadId?: string }[];
        request.flush({ ...revisions, states: scopes.map((scope) => wireUnreadState(scope)) });
      }
    }
  }

  function reconnect() {
    connected.set(false);
    TestBed.tick();
    connected.set(true);
    resync.next(ResyncReason.Connected);
    TestBed.tick();
    for (const request of peer.match('users.getNotificationSettings')) request.flush({});
  }

  it('keeps the inbox preview and page when only timeline visibility changed', async () => {
    TestBed.inject(SessionStore).user.set(testUser);
    expectChats().flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...wireChat, lastMessage: { ...wireMessage, id: '90' } }],
    });
    await settle();
    const sync = TestBed.inject(MessageSync);
    vi.spyOn(sync, 'active').mockReturnValue(true);
    sync.receive(
      {
        type: ServerWsMessageType.messageSyncReset,
        payload: {
          chatId: testChat.id,
          reason: MessageSyncResetReason.visibilityChanged,
          messagesUnchanged: true,
          cursor: 'replacement',
        },
      },
      messages,
    );
    await settle();
    expect(query.items()[0].lastMessage?.id).toBe(encodeId('90'));
    peer.expectNone('chats.list');
  });

  it.each([true, false])(
    'keeps the preview and ordering after reconnect without another policy refresh (visible: %s)',
    async (hasVisibleMessage) => {
      TestBed.inject(SessionStore).user.set(testUser);
      const visible = { ...wireMessage, id: '90', createdAt: '2026-10-25T10:00:00Z' };
      const other = {
        ...wireChat,
        id: '9007199254740994',
        lastMessage: { ...wireMessage, createdAt: '2026-10-25T09:00:00Z' },
        lastMessageAt: '2026-10-25T09:00:00Z',
      };
      const joinedAt = '2026-10-25T08:00:00Z';
      const lastMessageAt = hasVisibleMessage ? visible.createdAt : joinedAt;
      const original = { ...wireChat, lastMessage: hasVisibleMessage ? visible : null, joinedAt, lastMessageAt };
      const expectedIds = hasVisibleMessage ? [wireChat.id, other.id] : [other.id, wireChat.id];
      expectChats().flush(
        structuredClone({
          chatSettings: { showMembershipMessages: true },
          chats: hasVisibleMessage ? [original, other] : [other, original],
        }),
      );
      await settle();
      reconnect();
      const restricted = {
        ...wireChat,
        membershipMessagePolicy: { visibility: MembershipMessageVisibility.admins, canView: false },
        lastMessage: hasVisibleMessage ? visible : null,
        joinedAt,
        lastMessageAt,
      };
      expectChats().flush({
        chatSettings: { showMembershipMessages: true },
        chats: hasVisibleMessage ? [restricted, other] : [other, restricted],
      });
      await settle();
      const assertPreview = () => {
        const chat = query.items().find((chat) => chat.id === testChat.id)!;
        expect(chat.lastMessage?.id).toBe(hasVisibleMessage ? encodeId('90') : undefined);
        expect(chat.lastMessageAt).toBe(lastMessageAt);
        expect(query.items().map((chat) => decodeId(chat.id))).toEqual(expectedIds);
      };
      assertPreview();
      peer.expectNone('chats.list');
    },
  );

  it.each(
    [true, false].flatMap((show) =>
      Object.values(MembershipMessageVisibility).flatMap((visibility) =>
        [SystemMessageKind.member_added, SystemMessageKind.member_joined].map((kind) => ({ show, kind, visibility })),
      ),
    ),
  )(
    'discovers the current user joining a group ($kind, preference: $show, policy: $visibility)',
    async ({ show, kind, visibility }) => {
      const session = TestBed.inject(SessionStore);
      session.user.set(testUser);
      const current = { ...wireChat, lastMessage: wireMessage, lastMessageAt: wireMessage.createdAt };
      expectChats().flush(
        structuredClone({
          chatSettings: { showMembershipMessages: true },
          chats: [current],
          nextCursor: wireChat.id,
        }),
      );
      await settle();
      if (!show) {
        session.acceptChatSettings({ showMembershipMessages: false, showUnreadMessageCount: false }, testUser.uid);
        await settle();
        peer.expectNone('chats.list');
      }
      const boundary = query.loadedThrough();
      const chatId = '9007199254740994';
      const announcement = {
        ...testMessage,
        chatId: encodeId(chatId),
        createdAt: '2026-10-25T10:00:00Z',
        messageType: MessageType.system,
        systemKind: kind,
        sender: { ...testMessage.sender, uid: kind === SystemMessageKind.member_joined ? testUser.uid : 2 },
        systemLinks: kind === SystemMessageKind.member_added ? { uid: testUser.uid } : undefined,
      };
      const joinedAt = '2026-10-25T09:59:59Z';
      const canView = visibility === MembershipMessageVisibility.members;
      // Restricted groups do not deliver a system announcement to the new member.
      if (canView) incoming.next(announcement);
      await settle();
      peer.expectNone('chats.list');
      events.next({
        type: ServerWsMessageType.chatMembershipChanged,
        payload: { kind: ChatMembershipChangeKind.group_joined, chatId: encodeId(chatId) },
      });
      await settle();
      expectChats({ limit: 1, chatId: chatId, archived: false }).flush({
        chatSettings: { showMembershipMessages: show },
        chats: [
          {
            ...wireChat,
            id: chatId,
            membershipMessagePolicy: { visibility, canView },
            lastMessage: null,
            joinedAt,
            lastMessageAt: joinedAt,
          },
        ],
      });
      await settle();
      // A late copy of the announcement must not fetch the same row again.
      if (canView) incoming.next(announcement);
      await settle();
      expect(query.items().map((chat) => decodeId(chat.id))).toEqual([chatId, wireChat.id]);
      expect(query.items()[0].lastMessageAt).toBe(joinedAt);
      expect(query.items()[0].lastMessage).toBeNull();
      expect(query.hasMore()).toBe(true);
      expect(query.loadedThrough()).toBe(boundary);
      peer.expectNone('chats.list');
    },
  );

  it.each(['inactive', 'background', 'loading'])(
    'defers a membership event without an announcement until the list is ready (%s)',
    async (state) => {
      const session = TestBed.inject(SessionStore);
      session.user.set({ ...testUser, showMembershipMessages: false });
      await settle();
      const head = expectChats();
      if (state !== 'loading') {
        head.flush({ chatSettings: { showMembershipMessages: false }, chats: [] });
        await settle();
      }
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(state === 'background');
      if (state === 'inactive') releaseQuery();
      events.next({
        type: ServerWsMessageType.chatMembershipChanged,
        payload: { kind: ChatMembershipChangeKind.group_joined, chatId: testChat.id },
      });
      await settle();
      peer.expectNone('chats.list');
      if (state === 'inactive') releaseQuery = query.activate();
      if (state === 'background') {
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
      }
      if (state === 'loading') head.flush({ chatSettings: { showMembershipMessages: false }, chats: [] });
      await settle();
      expectChats({ limit: 1, chatId: wireChat.id, archived: false }).flush({
        chatSettings: { showMembershipMessages: false },
        chats: [{ ...wireChat }],
      });
      await settle();
      expect(query.items().map((chat) => chat.id)).toEqual([testChat.id]);
      hidden.mockRestore();
    },
  );

  it('does not discover groups for hidden membership events affecting other users', async () => {
    const initial = expectChats();
    TestBed.inject(SessionStore).user.set({ ...testUser, showMembershipMessages: false });
    await settle();
    initial.flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    expect(query.items()).toEqual([]);
    expect(TestBed.inject(SessionStore).user()?.showMembershipMessages).toBe(false);
    for (const kind of [
      SystemMessageKind.member_added,
      SystemMessageKind.member_joined,
      SystemMessageKind.member_left,
      SystemMessageKind.member_removed,
    ]) {
      incoming.next({
        ...testMessage,
        messageType: MessageType.system,
        systemKind: kind,
        sender: { ...testMessage.sender, uid: 2 },
        systemLinks: { uid: 3 },
      });
    }
    await settle();
    expect(query.items()).toEqual([]);
    peer.expectNone('chats.list');
  });

  it.each([true, false])(
    'coalesces acceptance and its announcement into one DM lookup (message first: %s)',
    async (messageFirst) => {
      const chatSettings = { showMembershipMessages: true };
      TestBed.inject(SessionStore).user.set(testUser);
      expectChats().flush({ chatSettings, chats: [] });
      await settle();
      const announce = () =>
        events.next({
          type: ServerWsMessageType.message,
          payload: {
            ...testMessage,
            messageType: MessageType.system,
            systemKind: SystemMessageKind.friend_request_accepted,
          },
        });
      const resolve = () =>
        events.next({
          type: ServerWsMessageType.friendRequestResolved,
          payload: {
            requestId: encodeId('123'),
            status: FriendRequestStatus.accepted,
            byUid: 2,
            dmChatId: testChat.id,
          },
        });
      if (messageFirst) announce();
      else resolve();
      await settle();
      const row = expectChats({ limit: 1, chatId: wireChat.id, archived: false });
      if (messageFirst) resolve();
      else announce();
      row.flush({ chatSettings, chats: [{ ...wireChat, kind: GroupKind.dm }] });
      await settle();
      expect(query.items().map((chat) => chat.id)).toEqual([testChat.id]);
      selectQuery(true);
      expectChats({ limit: 50, archived: true }).flush({ chatSettings, chats: [] });
      await settle();
      peer.expectNone('chats.list');
    },
  );

  it('merges a continuation page when another device changes the display preference', async () => {
    const session = TestBed.inject(SessionStore);
    session.user.set(testUser);
    expectChats().flush({
      chatSettings: { showMembershipMessages: true },
      chats: [wireChat],
      nextCursor: wireChat.id,
    });
    await settle();
    const loading = query.loadMore();
    expectChats({ limit: 50, after: wireChat.id }).flush({
      chatSettings: { showMembershipMessages: false },
      chats: [{ ...wireChat, id: '123' }],
    });
    await loading;
    await settle();
    expect(session.user()?.showMembershipMessages).toBe(false);
    expect(query.items().map((chat) => decodeId(chat.id))).toEqual([wireChat.id, '123']);
    expect(query.hasMore()).toBe(false);
    peer.expectNone('chats.list');
  });

  it('retains the cursor and ignores announcements and stale preferences during pagination', async () => {
    const session = TestBed.inject(SessionStore);
    session.user.set(testUser);
    const current = { ...wireChat, lastMessage: wireMessage, lastMessageAt: wireMessage.createdAt };
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [current], nextCursor: current.id });
    await settle();
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741200'),
      createdAt: '2026-10-24T13:00:00Z',
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_left,
    });
    const boundary = query.loadedThrough();
    const loading = query.loadMore();
    const delayed = expectChats({ limit: 50, after: current.id });
    session.user.set({ ...testUser, showMembershipMessages: false });
    await settle();
    expect(query.loadedThrough()).toBe(boundary);
    delayed.flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...wireChat, id: '123' }],
      nextCursor: '123',
    });
    await loading;
    expect(session.user()?.showMembershipMessages).toBe(false);
    expect(query.items()[0]).toMatchObject({
      lastMessage: { id: testMessage.id },
      lastMessageAt: wireMessage.createdAt,
    });
    session.user.set(testUser);
    await settle();
    const more = query.loadMore();
    expectChats({ limit: 50, after: '123' }).flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await more;
    peer.expectNone('chats.list');
  });

  it('clears only the selectively recovered row error and preserves a failed page', async () => {
    authWithManualSelections();
    const other = { chatId: '9007199254740995' };
    expectChats().flush({
      chatSettings: { showMembershipMessages: true },
      chats: [wireChat, { ...wireChat, id: other.chatId }],
      nextCursor: wireChat.id,
    });
    await settle();
    const batch = peer.expect('chats.getUnreadStates');
    expect(batch.params?.['conversations']).toEqual(expect.arrayContaining([main, other]));
    batch.error(RpcErrorCode.Unavailable);
    expect(query.error()).toBe(ChatListError.Unread);
    const paging = query.loadMore();
    expectChats({ limit: 50, after: wireChat.id }).error(RpcErrorCode.Unavailable);
    await paging;
    const sync = TestBed.inject(ChatStore).unreadSync;
    sync.invalidate({ chatId: testChat.id });
    await settle();
    expectUnread().flush({ ...revisions, states: [wireUnreadState(main, { unreadMessageCount: 1 })] });
    expect(query.items().find(({ id }) => id === testChat.id)?.unreadCount).toBe(1);
    expect(query.error()).toBe(ChatListError.More);
    const retry = query.retry();
    expectChats({ limit: 50, after: wireChat.id }).flush({
      chatSettings: { showMembershipMessages: true },
      chats: [],
    });
    await retry;
    expect(query.error()).toBe(ChatListError.Unread);
    await query.retry();
    await settle();
    expectUnread(other.chatId).flush({ ...revisions, states: [wireUnreadState(other)] });
    expect(query.error()).toBeUndefined();
  });

  it('retries a failed continuation at its cursor while retaining the loaded window', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: wireChat.id,
      }),
    );
    await settle();
    const pending = query.loadMore();
    expectChats({ limit: 50, after: wireChat.id }).error(RpcErrorCode.Unavailable, 'Unavailable');
    await pending;
    expect(query.error()).toBe(ChatListError.More);
    expect(query.items().map((chat) => chat.id)).toEqual([testChat.id]);
    const retry = query.retry();
    expect(query.loadingMore()).toBe(true);
    expect(query.loading()).toBe(false);
    expectChats({ limit: 50, after: wireChat.id }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, id: '111' }],
      }),
    );
    await retry;
    expect(query.items().map((chat) => chat.id)).toEqual([testChat.id, encodeId('111')]);
    expect(query.error()).toBeUndefined();
  });

  it('keeps the unread failure over a metadata refresh until the failed selection is retried', async () => {
    authWithManualSelections();
    const list = { chatSettings: { showMembershipMessages: true }, chats: [wireChat] };
    expectChats().flush(list);
    await settle();
    expectUnread().error(RpcErrorCode.Unavailable);
    expect(query.error()).toBe(ChatListError.Unread);
    query.refresh();
    expectChats().flush(list);
    await settle();
    expect(query.error()).toBe(ChatListError.Unread);
    await query.retry();
    await settle();
    expectUnread().flush({ ...revisions, states: [wireUnreadState(main, { unreadMessageCount: 4 })] });
    expect(query.error()).toBeUndefined();
    expect(query.items()[0].unreadCount).toBe(4);
    peer.expectNone('chats.list');
  });

  it('refreshes a loaded DM preview receipt when the peer reads', async () => {
    TestBed.inject(SessionStore).user.set(testUser);
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, kind: GroupKind.dm, lastMessage: wireMessage }],
      }),
    );
    await settle();
    events.next({
      type: ServerWsMessageType.readReceiptChanged,
      payload: { chatId: testChat.id, readerUid: 2 },
    });
    await settle();
    expectReceipt(wireChat.id).flush({ lastReadMessageId: wireMessage.id });
    await settle();
    expect(TestBed.inject(ChatStore).chat(testChat.id).peerLastReadMessageId).toBe(testMessage.id);
  });

  it('handles a chat-wide privacy event when only its thread row is loaded', async () => {
    TestBed.inject(SessionStore).user.set(testUser);
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    const release = data.threads(false).activate();
    const rootId = '9007199254741999';
    await settle();
    expectThreads({ limit: 20, archived: false }).flush({
      threads: [
        {
          chatId: wireChat.id,
          chatKind: GroupKind.dm,
          chatName: 'DM',
          threadRootMessage: { ...wireMessage, id: rootId, mentions: [] },
          replyCount: 1,
          lastReplyAt: wireMessage.createdAt,
          muted: false,
          subscribedAt: wireMessage.createdAt,
          archived: false,
          unreadCount: 0,
          peerLastReadMessageId: wireMessage.id,
        },
      ],
    });
    await settle();
    expect(data.threads(false).items()[0].peerLastReadMessageId).toBe(testMessage.id);
    events.next({
      type: ServerWsMessageType.readReceiptChanged,
      payload: { chatId: testChat.id, privacyChanged: true },
    });
    expect(data.threads(false).items()[0].peerLastReadMessageId).toBeUndefined();
    expectReceipt(wireChat.id, rootId).flush({ lastReadMessageId: null });
    await settle();
    expect(data.threads(false).items()[0].peerLastReadMessageId).toBeNull();
    release();
  });

  it('coalesces activity on one row and ignores an unrelated edit with the same mention', async () => {
    authWithManualSelections();
    const list = { chatSettings: { showMembershipMessages: true }, chats: [wireChat] };
    expectChats().flush(list);
    await settle();
    expectUnread().flush({ ...revisions, states: [wireUnreadState(main, { unreadMessageCount: 2 })] });

    const incomingMessage = {
      ...testMessage,
      sender: { ...testMessage.sender, uid: 2 },
      mentions: [{ uid: 1, gender: 0 }],
    };
    incoming.next(incomingMessage);
    events.next({
      type: ServerWsMessageType.notification,
      payload: {
        chatId: testChat.id,
        messageId: testMessage.id,
        actorUid: 2,
        notificationType: NotificationType.mention,
      },
    });
    await settle();
    expect(query.items()[0]).toMatchObject({ unreadCount: 3, unreadMentions: 1 });
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...incomingMessage, message: 'edited text only', isEdited: true },
    });
    await settle();
    expect(query.items()[0].unreadMentions).toBe(1);
    peer.expectNone('chats.getUnreadStates');
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...incomingMessage, message: 'removed the mention', mentions: [], isEdited: true },
    });
    await settle();
    expect(query.items()[0].unreadMentions).toBe(1);
    expectUnread().flush({
      ...revisions,
      sharedRevision: '2',
      states: [wireUnreadState(main, { unreadMessageCount: 3 })],
    });
    expect(query.items()[0].unreadMentions).toBe(0);
    peer.expectNone('chats.list');
  });

  it('ignores DM mentions but tracks reaction activity and reconciles its removal', async () => {
    authWithManualSelections();
    expectChats().flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...wireChat, kind: GroupKind.dm }],
    });
    await settle();
    const dm = wireUnreadState(main, { category: UnreadCategory.dm });
    expectUnread().flush({ ...revisions, states: [dm] });
    const notification = { chatId: testChat.id, messageId: testMessage.id, actorUid: 2 };
    events.next({
      type: ServerWsMessageType.notification,
      payload: { ...notification, notificationType: NotificationType.mention },
    });
    expect(query.items()[0].unreadMentions).toBe(0);
    const reaction = { added: true, createdAt: testMessage.createdAt };
    events.next({
      type: ServerWsMessageType.notification,
      payload: { ...notification, notificationType: NotificationType.reaction, reaction },
    });
    expect(query.items()[0]).toMatchObject({ unreadCount: 0, unreadMentions: 0, unreadReactions: 1 });
    await settle();
    peer.expectNone('chats.getUnreadStates');
    events.next({
      type: ServerWsMessageType.notification,
      payload: {
        ...notification,
        notificationType: NotificationType.reaction,
        reaction: { ...reaction, added: false },
      },
    });
    await settle();
    expect(query.items()[0].unreadReactions).toBe(1);
    expectUnread().flush({ ...revisions, sharedRevision: '2', states: [dm] });
    expect(query.items()[0].unreadReactions).toBe(0);
    peer.expectNone('chats.list');
  });

  it('loads archives separately and excludes topic messages from main chat previews', async () => {
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    TestBed.tick();
    incoming.next({ ...testMessage, replyRootId: encodeId('100') });
    peer.expectNone('chats.getUnreadCount');
    expect(query.items()[0].lastMessage).toBeUndefined();
    selectQuery(true);
    TestBed.tick();
    expectChats({ limit: 50, archived: true }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, archived: true }],
      }),
    );
    await settle();
    TestBed.tick();
    expect(query.items()[0].archived).toBe(true);
    const restoring = data['chatInfo'].setArchived(testChat.id, false);
    const action = expectUnarchive(decodeId(testChat.id));
    action.flush(null);
    await restoring;
    TestBed.tick();
    peer.expectNone('chats.list');
    await settle();
    TestBed.tick();
    expect(query.items()).toEqual([]);
  });

  it('reconciles archive changes missed while disconnected without retaining an old local override', async () => {
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    TestBed.tick();
    const archiving = data['chatInfo'].setArchived(testChat.id, true);
    expectArchive(decodeId(testChat.id)).flush(null);
    await archiving;
    TestBed.tick();
    peer.expectNone('chats.list');
    await settle();
    TestBed.tick();
    reconnect();
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    TestBed.tick();
    expect(query.items()).toEqual([metadataRow]);
    reconnect();
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    TestBed.tick();
    expect(query.items()).toEqual([]);
  });

  it('loads response models, filters them, and follows the conversation cursor', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    TestBed.tick();
    expect(query.items()).toEqual([metadataRow]);
    const loading = query.loadMore();
    const dm = { ...testChat, id: encodeId('9007199254740995'), kind: GroupKind.dm };
    expectChats({ limit: 50, after: '9007199254740993' }).flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...dm, id: decodeId(dm.id) }],
      nextCursor: null,
    });
    await loading;
    expect(query.items()).toEqual([{ ...metadataRow, id: dm.id, kind: GroupKind.dm }, metadataRow]);
    expect(query.hasMore()).toBe(false);
    const info = TestBed.inject(ChatStore);
    expect(info.get(dm.id)?.kind).toBe(GroupKind.dm);
    selectQuery(true);
    TestBed.tick();
    expectChats({ limit: 50, archived: true }).flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    expect(query.items()).toEqual([]);
    expect(info.get(testChat.id)?.name).toBe(testChat.name);
    expect(info.get(dm.id)?.kind).toBe(GroupKind.dm);
  });

  it('ignores an old pagination response after the list has refreshed', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    TestBed.tick();
    const loading = query.loadMore();
    const oldPage = expectChats({ limit: 50, after: '9007199254740993' });
    data.refreshChats();
    TestBed.tick();
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [], nextCursor: null });
    await settle();
    TestBed.tick();
    oldPage.flush({ chatSettings: { showMembershipMessages: true }, chats: [wireChat], nextCursor: null });
    await loading;
    expect(query.items()).toEqual([]);
  });
  it('applies the first refresh page before reading the rest of the loaded depth', async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({
      ...wireChat,
      id: String(9007199254000000 + index),
      lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, 59 - index)).toISOString(),
    }));
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: many }));
    await settle();
    expect(query.items()).toHaveLength(60);
    query.refresh();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...many[0], lastMessage: structuredClone(wireMessage) }, ...structuredClone(many.slice(1, 50))],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    expect(query.items()[0].lastMessage?.id).toBe(testMessage.id);
    expect(query.loading()).toBe(true);
    expectChats({ limit: 50, after: '9007199254740993' }).flush(
      structuredClone({ chatSettings: { showMembershipMessages: true }, chats: many.slice(50) }),
    );
    await settle();
    expect(query.loading()).toBe(false);
    expect(query.items()).toHaveLength(60);
  });

  it('updates the preview and unread state once without losing pagination', async () => {
    authWithManualSelections();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    TestBed.tick();
    expectUnread().flush({ ...revisions, states: [wireUnreadState(main, { unreadMessageCount: 6 })] });
    const loading = query.loadMore();
    const message = { ...testMessage, sender: { ...testMessage.sender, uid: 2 } };
    incoming.next(message);
    incoming.next(message);
    peer.expectNone('chats.getUnreadStates');
    expectChats({ limit: 50, after: '9007199254740993' }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, id: '9007199254740995' }],
        nextCursor: null,
      }),
    );
    await loading;
    await settle();
    const pageScope = { chatId: '9007199254740995' };
    expectUnread(pageScope.chatId).flush({ ...revisions, states: [wireUnreadState(pageScope)] });
    expect(query.items()).toHaveLength(2);
    expect(query.items()[0].lastMessage?.id).toBe(testMessage.id);
    expect(query.items()[0].unreadCount).toBe(7);
  });

  it('keeps an edit visible over a list response that started before the change', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessage: wireMessage }],
      }),
    );
    await settle();
    query.refresh();
    const stale = expectChats();
    stale.flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessage: wireMessage }],
      }),
    );
    const edited = { ...testMessage, message: '修改后的消息', isEdited: true };
    messages.acceptChange({ type: ServerWsMessageType.messageUpdated, payload: edited });
    expect(query.items()[0].lastMessage?.message).toBe(edited.message);
    await settle();
    expect(query.items()[0].lastMessage?.message).toBe(edited.message);
    peer.expectNone('chats.list');
    query.refresh();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessage: { ...wireMessage, message: edited.message } }],
      }),
    );
    await settle();
    expect(query.items()[0].lastMessage?.message).toBe(edited.message);
  });

  it('reads one list row when a recalled thread root has no loaded predecessor', async () => {
    expectChats().flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...wireChat, lastMessage: wireMessage, lastMessageAt: wireMessage.createdAt }],
    });
    await settle();

    const root = { ...testMessage, isDeleted: true, message: undefined, threadInfo: { replyCount: 1 } };
    messages.acceptChange({ type: ServerWsMessageType.messageUpdated, payload: root });
    await settle();
    const recalibration = expectChats({ limit: 1, chatId: wireChat.id, archived: false });
    messages.acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...root, threadInfo: { replyCount: 2 } },
    });
    const previous = { ...wireMessage, id: '100', createdAt: '2026-09-04T12:00:00Z' };
    recalibration.flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...wireChat, lastMessage: previous, lastMessageAt: previous.createdAt }],
    });
    await settle();

    expect(query.items()[0]).toMatchObject({
      lastMessage: { id: encodeId('100'), isDeleted: false },
      lastMessageAt: previous.createdAt,
    });
    peer.expectNone('chats.list');
  });

  it('keeps an in-flight preview repair when a mute event confirms the same archive state', async () => {
    const chatSettings = { showMembershipMessages: true };
    expectChats().flush({ chatSettings, chats: [{ ...wireChat, lastMessage: wireMessage }] });
    await settle();
    messages.acceptChange({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    await settle();
    const row = expectChats({ limit: 1, chatId: wireChat.id, archived: false });
    const mutedUntil = '9999-12-31T23:59:59Z';
    events.next({
      type: ServerWsMessageType.chatArchiveStateChanged,
      payload: { chatId: testChat.id, archived: false, mutedUntil },
    });
    row.flush({ chatSettings, chats: [{ ...wireChat, lastMessage: { ...wireMessage, id: '100' } }] });
    await settle();
    peer.expectNone('chats.list');
    expect(query.items()[0]).toMatchObject({ mutedUntil, lastMessage: { id: encodeId('100') } });
  });

  it('leaves failed repairs alone on mute and transfers only the moved chat on archive changes', async () => {
    const chatSettings = { showMembershipMessages: true };
    const other = { ...wireChat, id: '9007199254740995' };
    expectChats().flush({ chatSettings, chats: [wireChat, other] });
    await settle();
    for (const chat of [wireChat, other]) {
      messages.acceptChange({
        type: ServerWsMessageType.messagesBulkDeleted,
        payload: { chatId: encodeId(chat.id), complete: true, messageIds: [], threadRootIds: [] },
      });
    }
    await settle();
    for (const chat of [wireChat, other])
      expectChats({ limit: 1, chatId: chat.id, archived: false }).error(RpcErrorCode.Internal);
    await settle();
    const notify = (archived: boolean) =>
      events.next({ type: ServerWsMessageType.chatArchiveStateChanged, payload: { chatId: testChat.id, archived } });
    notify(false);
    await settle();
    peer.expectNone('chats.list');
    notify(true);
    notify(false);
    await settle();
    expectChats({ limit: 1, chatId: wireChat.id, archived: false }).flush({ chatSettings, chats: [wireChat] });
    await settle();
    peer.expectNone('chats.list');
    expect(query.error()).toBe(ChatListError.Row);
    const retry = query.retry();
    (await peer.expectAsync('chats.list', { limit: 1, chatId: other.id, archived: false })).flush({
      chatSettings,
      chats: [other],
    });
    await retry;
    expect(query.error()).toBeUndefined();
  });

  it.each(['retry', 'refresh'])('does not duplicate a failed recall row read on %s', async (action) => {
    const chatSettings = { showMembershipMessages: true };
    expectChats().flush({
      chatSettings,
      chats: [{ ...wireChat, lastMessage: wireMessage }],
      nextCursor: wireChat.id,
    });
    await settle();
    messages.acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, isDeleted: true, message: undefined, threadInfo: { replyCount: 1 } },
    });
    await settle();
    const params = { limit: 1, chatId: wireChat.id, archived: false };
    expectChats(params).error(RpcErrorCode.Internal);
    await settle();
    expect(query.error()).toBe(ChatListError.Row);

    const refreshed = {
      chatSettings,
      chats: [{ ...wireChat, lastMessage: { ...wireMessage, id: '100' } }],
      nextCursor: wireChat.id,
    };
    if (action === 'retry') {
      const retry = query.retry();
      const repeatedRetry = query.retry();
      (await peer.expectAsync('chats.list', params)).flush(refreshed);
      await Promise.all([retry, repeatedRetry]);
    } else {
      query.refresh();
      expectChats().flush(refreshed);
      await settle();
    }
    expect(query.items()[0].lastMessage?.id).toBe(encodeId('100'));
    expect(query.error()).toBeUndefined();
    expect(query.hasMore()).toBe(true);
    peer.expectNone('chats.list');
  });

  it.each([false, true])(
    'reconciles unread state independently of the recalled row (metadata fails: %s)',
    async (fails) => {
      authWithManualSelections();
      const list = {
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessage: wireMessage, unreadCount: 30 }],
      };
      expectChats().flush(list);
      await settle();
      expectUnread().flush({
        ...revisions,
        states: [wireUnreadState(main, { unreadMessageCount: 7, hasUnreadMention: true })],
      });
      messages.acceptChange({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...testMessage, isDeleted: true, message: undefined, attachments: [], mentions: [] },
      });
      expect(query.items()[0]).toMatchObject({ lastMessage: { isDeleted: true }, unreadCount: 7 });
      await settle();
      const row = expectChats({ limit: 1, chatId: wireChat.id, archived: false });
      const unread = expectUnread();
      if (fails) row.error(RpcErrorCode.Internal);
      else
        row.flush({
          ...list,
          chats: [{ ...wireChat, lastMessage: { ...wireMessage, isDeleted: true }, unreadCount: 30 }],
        });
      unread.flush({ ...revisions, sharedRevision: '2', states: [wireUnreadState(main, { unreadMessageCount: 3 })] });
      await settle();
      expect(query.items()[0]).toMatchObject({ lastMessage: { isDeleted: true }, unreadCount: 3, unreadMentions: 0 });
      expect(query.error()).toBe(fails ? ChatListError.Row : undefined);
      peer.expectNone('chats.getUnreadStates');
    },
  );

  it('waits for bulk reconciliation and refreshes one row without reloading its loaded pages', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: wireChat.id,
      }),
    );
    await settle();
    const more = query.loadMore();
    const older = { ...wireChat, id: '9007199254740995' };
    expectChats({ limit: 50, after: wireChat.id }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [older],
        nextCursor: older.id,
      }),
    );
    await more;
    messages.acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [testMessage.id], complete: false },
    });
    await settle();
    peer.expectNone('chats.list');
    messages.acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [], complete: true, threadRootIds: [] },
    });
    await settle();
    expectChats({ limit: 1, chatId: wireChat.id, archived: false }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, unreadCount: 0 }],
      }),
    );
    await settle();
    expect(query.items()).toHaveLength(2);
    const next = query.loadMore();
    expectChats({ limit: 50, after: older.id }).flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await next;
  });

  it('ignores topic edits and reaction broadcasts, and reloads hidden changed chats on return', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessage: wireMessage }],
      }),
    );
    await settle();
    messages.acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, replyRootId: encodeId('100'), message: '话题回复' },
    });
    messages.acceptChange({
      type: ServerWsMessageType.reactionUpdated,
      payload: { chatId: testChat.id, messageId: testMessage.id, reactions: [] },
    });
    await settle();
    peer.expectNone('chats.list');
    releaseQuery();
    messages.acceptChange({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    expect(query.items()[0].lastMessage?.isDeleted).toBe(true);
    await settle();
    peer.expectNone('chats.list');
    releaseQuery = query.activate();
    await settle();
    expectChats({ limit: 1, chatId: wireChat.id, archived: false }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessage: { ...wireMessage, isDeleted: true } }],
      }),
    );
    await settle();
    expect(query.items()[0].lastMessage?.isDeleted).toBe(true);
  });

  it('keeps negotiated row unread state over a late metadata list response', async () => {
    authWithManualSelections();
    const list = {
      chatSettings: { showMembershipMessages: true, showUnreadMessageCount: false },
      chats: [wireChat],
    };
    expectChats().flush(list);
    await settle();
    const scope = { chatId: wireChat.id };
    const wireState = {
      ...scope,
      category: UnreadCategory.group,
      archived: false,
      muted: false,
      lastReadMessageId: null,
      reactionsReadAt: null,
      unreadMessageCount: 4,
      hasUnreadMention: false,
      hasUnreadReaction: false,
    };
    peer.expect('chats.getUnreadStates', { conversations: [scope] }).flush({
      sharedRevision: '1',
      personalRevision: '1',
      states: [wireState],
    });
    await settle();
    expect(query.items()[0].unreadCount).toBe(4);
    query.refresh();
    const metadata = expectChats();
    events.next({
      type: ServerWsMessageType.conversationReadStateChanged,
      payload: {
        change: {
          kind: 'markedUnread',
          personalRevision: '2',
          state: {
            ...wireState,
            chatId: testChat.id,
            unreadMessageCount: 6,
            hasUnreadMention: true,
          },
        },
      },
    });
    await settle();
    expect(query.items()[0]).toMatchObject({ unreadCount: 6, unreadMentions: 1 });
    metadata.flush({ ...list, chats: [{ ...wireChat, name: 'Renamed' }] });
    await settle();
    expect(query.items()[0]).toMatchObject({ name: 'Renamed', unreadCount: 6, unreadMentions: 1 });
    peer.expectNone('conversations.watchStates');
    peer.expectNone('chats.getUnreadCount');
    peer.expectNone('chats.getUnreadStates');
  });

  it('serializes read requests while retaining the largest next visible message', async () => {
    authWithManualSelections();
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] });
    await settle();
    expectUnread().flush({ ...revisions, states: [wireUnreadState(main, { unreadMessageCount: 4 })] });
    const store = TestBed.inject(ChatStore);
    const reading = store.markRead(testChat.id, encodeId('101'));
    const first = expectMarkRead(wireChat.id, '101');
    void store.markRead(testChat.id, encodeId('102'));
    void store.markRead(testChat.id, encodeId('104'));
    peer.expectNone('chats.advanceRead');
    first.flush({ lastReadMessageId: '101', caughtUp: true, personalRevision: '2' });
    await settle();
    expectMarkRead(wireChat.id, '104').flush({ lastReadMessageId: '104', caughtUp: true, personalRevision: '3' });
    await reading;
    expect(query.items()[0]).toMatchObject({ lastReadMessageId: encodeId('104'), unreadCount: 0 });
    peer.expectNone('chats.advanceRead');
    peer.expectNone('chats.getUnreadStates');
  });

  it('mutes a direct chat indefinitely using server metadata and reconciles later remote changes', async () => {
    const chat = { ...wireChat, kind: GroupKind.dm, mutedUntil: null };
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [chat] }));
    await settle();
    const muting = data['chatInfo'].setMuted(testChat.id, true);
    expect(data['chatInfo'].isMuted(testChat.id)).toBe(true);
    const request = expectNotificationSetting(decodeId(testChat.id), 'alwaysMuted');
    request.flush({ mutedUntil: null, muteOverride: true });
    await muting;
    TestBed.tick();
    expect(query.items()[0].muteOverride).toBe(true);
    expect(query.items()[0].archived).toBe(false);
    peer.expectNone('chats.list');
    await settle();
    reconnect();
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [chat] }));
    await settle();
    expect(query.items()[0].mutedUntil).toBeNull();
  });

  it('enables notifications without unarchiving the conversation', async () => {
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    selectQuery(true);
    TestBed.tick();
    expectChats({ limit: 50, archived: true }).flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...wireChat, archived: true, mutedUntil: '9999-12-31T23:59:59Z', muteOverride: true }],
    });
    await settle();
    const unmuting = data['chatInfo'].setMuted(testChat.id, false);
    const request = expectNotificationSetting(decodeId(testChat.id), 'alwaysUnmuted');
    request.flush({ archived: true, mutedUntil: null, muteOverride: false });
    await unmuting;
    TestBed.tick();
    expect(query.items()[0]).toMatchObject({ archived: true, muteOverride: false });
    expect(data['chatInfo'].isMuted(testChat.id)).toBe(false);
    peer.expectNone('chats.list');
  });

  it('updates mute immediately and restores the original metadata when the command fails', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, mutedUntil: null }],
      }),
    );
    await settle();
    const failed = expect(data['chatInfo'].setMuted(testChat.id, true)).rejects.toBeDefined();
    expect(data['chatInfo'].isMuted(testChat.id)).toBe(true);
    expectNotificationSetting(decodeId(testChat.id), 'alwaysMuted').error(RpcErrorCode.Internal, 'Internal error');
    await failed;
    expect(query.items()[0].mutedUntil).toBeNull();
  });

  it('shares a new deep-link selection and recalibrates that cursor after reconnect only on demand', async () => {
    authWithManualSelections();
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    const store = TestBed.inject(ChatStore);
    const first = store.getReadState(testChat.id);
    const second = store.getReadState(testChat.id);
    await settle();
    expectUnread().flush({
      ...revisions,
      states: [wireUnreadState(main, { lastReadMessageId: '200', unreadMessageCount: 1 })],
    });
    await expect(Promise.all([first, second])).resolves.toMatchObject([{ unreadCount: 1 }, { unreadCount: 1 }]);
    reconnect();
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    peer.expectNone('chats.getUnreadStates');
    const joined = store.getReadState(testChat.id);
    await settle();
    expectUnread().flush({
      ...revisions,
      states: [wireUnreadState(main, { lastReadMessageId: '201', unreadMessageCount: 2 })],
    });
    await expect(joined).resolves.toMatchObject({ lastReadMessageId: encodeId('201'), unreadCount: 2 });
  });

  it('cancels a selective reconciliation on destruction without issuing another request', async () => {
    authWithManualSelections();
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] });
    await settle();
    const store = TestBed.inject(ChatStore);
    const refreshing = expect(store.getReadState(testChat.id)).rejects.toBeDefined();
    const unread = expectUnread();
    incoming.next(testMessage);
    TestBed.resetTestingModule();
    unread.flush({ ...revisions, states: [wireUnreadState(main)] });
    await refreshing;
    peer.expectNone('chats.getUnreadStates');
  });

  it('shares a stable query, its initial request and pagination until its last consumer leaves', async () => {
    expect(data.chats(false)).toBe(query);
    data.chats(true);
    const initial = expectChats();
    peer.expectNone('chats.list');
    const releaseSecond = data.chats(false).activate();
    releaseQuery();
    initial.flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    const paging = query.loadMore();
    expect(query.loadMore()).toBe(paging);
    const page = expectChats({ limit: 50, after: '9007199254740993' });
    releaseSecond();
    page.flush({ chatSettings: { showMembershipMessages: true }, chats: [{ ...wireChat, id: '9007199254740995' }] });
    await paging;
    expect(query.items()).toEqual([metadataRow]);
    expect(query.loadingMore()).toBe(false);
    query.activate();
    await settle();
    peer.expectNone('chats.list');
    expect(query.items()).toEqual([metadataRow]);
  });

  it('cancels a departing query page without applying it to the other query', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    const regular = query;
    const paging = query.loadMore();
    const old = expectChats({ limit: 50, after: '9007199254740993' });
    selectQuery(true);
    old.flush({ chatSettings: { showMembershipMessages: true }, chats: [{ ...wireChat, id: '9007199254740996' }] });
    expectChats({ limit: 50, archived: true }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, id: '9007199254740995', archived: true }],
      }),
    );
    await paging;
    await settle();
    expect(query.items().map((chat) => chat.id)).toEqual([encodeId('9007199254740995')]);
    expect(regular.items()).toEqual([metadataRow]);
    selectQuery(false);
    await settle();
    peer.expectNone('chats.list');
    expect(query.hasMore()).toBe(true);
  });

  it('merges a recent conversation before an older pagination response without losing either page', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    const paging = query.loadMore();
    const old = expectChats({ limit: 50, after: '9007199254740993' });
    const otherId = encodeId('9007199254740995');
    incoming.next({ ...testMessage, chatId: otherId });
    await flushReads();
    peer.expectNone('chats.getUnreadCount');
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [
          {
            ...wireChat,
            id: '9007199254740995',
            lastMessage: wireMessage,
            lastReadMessageId: wireMessage.id,
            unreadCount: 0,
          },
        ],
      }),
    );
    await settle();
    old.flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, id: '9007199254740997' }],
        nextCursor: null,
      }),
    );
    await paging;
    expect(new Set(query.items().map((chat) => chat.id))).toEqual(
      new Set([testChat.id, otherId, encodeId('9007199254740997')]),
    );
    expect(query.hasMore()).toBe(false);
  });

  it('keeps hidden rows while an uncertain unread change waits for the list to become visible', async () => {
    authWithManualSelections();
    expectChats().flush({
      chatSettings: { showMembershipMessages: true },
      chats: [{ ...wireChat, lastMessage: wireMessage }],
    });
    await settle();
    expectUnread().flush({ ...revisions, states: [wireUnreadState(main, { unreadMessageCount: 4 })] });
    releaseQuery();
    await settle();
    TestBed.inject(ChatStore).unreadSync.invalidate({ chatId: testChat.id });
    await settle();
    peer.expectNone('chats.getUnreadStates');
    releaseQuery = query.activate();
    await settle();
    expect(query.items()[0]).toMatchObject({ lastMessage: { id: testMessage.id }, unreadCount: 4 });
    expectUnread().flush({
      ...revisions,
      states: [wireUnreadState(main, { unreadMessageCount: 5, lastReadMessageId: wireMessage.id })],
    });
    expect(query.items()[0].unreadCount).toBe(5);
    peer.expectNone('chats.list');
  });

  it('ignores announcements before and after a delayed list snapshot', async () => {
    const at = '2026-09-05T10:00:00Z';
    const otherId = '9007199254740994';
    const other = { ...wireChat, id: otherId, lastMessageAt: at };
    const chatSettings = { showMembershipMessages: true };
    expectChats().flush({ chatSettings, chats: [{ ...wireChat, lastMessageAt: at }, other] });
    await settle();
    const ids = () => query.items().map((chat) => decodeId(chat.id));
    expect(ids()).toEqual([otherId, wireChat.id]);

    query.refresh();
    const delayed = expectChats();
    const announcement = {
      ...testMessage,
      messageType: MessageType.system,
      systemKind: SystemMessageKind.message_pinned,
      sender: { ...testMessage.sender, uid: 2 },
    };
    incoming.next(announcement);
    expect(ids()).toEqual([otherId, wireChat.id]);
    delayed.flush({ chatSettings, chats: [other, { ...wireChat, lastMessageAt: at }] });
    await settle();
    expect(query.items()[1].lastMessage).toBeUndefined();
    expect(query.items()[1].lastMessageAt).toBe(at);
    incoming.next({ ...announcement, chatId: encodeId('123') });
    await settle();
    peer.expectNone('chats.list');

    // A delayed ordinary message supplies both preview and ordering.
    incoming.next({
      ...testMessage,
      messageType: MessageType.audio,
      id: encodeId('1234'),
      createdAt: '2026-09-05T11:00:00Z',
    });
    expect(ids()).toEqual([wireChat.id, otherId]);
    expect(query.items()[0].lastMessage?.id).toBe(encodeId('1234'));
    await settle();
  });

  it.each(['event first', 'response first', 'no event'])('loads only the new group row (%s)', async (order) => {
    const chatSettings = { showMembershipMessages: true };
    expectChats().flush({ chatSettings, chats: [] });
    await settle();
    const created = () =>
      events.next({
        type: ServerWsMessageType.chatMembershipChanged,
        payload: { kind: ChatMembershipChangeKind.group_created, chatId: testChat.id },
      });
    if (order === 'event first') created();
    else data.ensureChatListed(testChat.id);
    await settle();
    const row = expectChats({ limit: 1, chatId: wireChat.id, archived: false });
    if (order === 'event first') data.ensureChatListed(testChat.id);
    if (order === 'response first') created();
    row.flush({ chatSettings, chats: [{ ...wireChat }] });
    await settle();
    expect(query.items().map((item) => item.id)).toEqual([testChat.id]);
    peer.expectNone('chats.list');
  });

  it('moves an existing DM on renewed membership even with no announcement', async () => {
    const dm = { ...wireChat, kind: GroupKind.dm, lastMessageAt: '2026-09-05T10:00:00Z' };
    const other = { ...wireChat, id: '9007199254740994', lastMessageAt: '2026-09-05T11:00:00Z' };
    const chatSettings = { showMembershipMessages: true };
    expectChats().flush({ chatSettings, chats: [other, dm] });
    await settle();
    events.next({
      type: ServerWsMessageType.chatMembershipChanged,
      payload: { kind: ChatMembershipChangeKind.friendship_accepted, chatId: testChat.id },
    });
    await settle();
    const read = expectChats({ limit: 1, chatId: wireChat.id, archived: false });
    const joinedAt = '2026-09-05T12:00:00Z';
    read.flush({ chatSettings, chats: [{ ...dm, joinedAt, lastMessageAt: joinedAt }] });
    await settle();
    expect(query.items()[0]).toMatchObject({ id: testChat.id, lastMessageAt: joinedAt });
    incoming.next({
      ...testMessage,
      messageType: MessageType.system,
      systemKind: SystemMessageKind.friend_request_accepted,
      createdAt: '2026-09-05T12:01:00Z',
    });
    expect(query.items()[0].lastMessageAt).toBe(joinedAt);
    await settle();
    peer.expectNone('chats.list');
  });

  it('does not refetch the list when an off-page chat publishes a thread notice', async () => {
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    incoming.next({ ...testMessage, messageType: MessageType.system, systemKind: SystemMessageKind.thread_revived });
    await settle();
    peer.expectNone('chats.list');
    peer.expectNone('chats.getUnreadStates');
  });

  it('reorders a covered list as soon as a live message arrives', async () => {
    const olderId = encodeId('9007199254742001');
    const newerId = encodeId('9007199254742003');
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [
          { ...wireChat, id: decodeId(newerId), name: '较新', lastMessageAt: '2026-09-05T12:00:00Z' },
          { ...wireChat, id: decodeId(olderId), name: '较旧', lastMessageAt: '2026-09-05T11:00:00Z' },
        ],
      }),
    );
    await settle();
    releaseQuery();
    incoming.next({ ...testMessage, chatId: olderId, createdAt: '2026-09-05T12:30:00Z' });
    expect(query.items().map((chat) => chat.id)).toEqual([olderId, newerId]);
    expect(query.items()[0].lastMessage?.message).toBe(testMessage.message);
    await flushReads();
    peer.expectNone('chats.getUnreadCount');
    await settle();
  });

  it('reads only the head page when a hidden list missed a new conversation', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    releaseQuery();
    const otherId = encodeId('9007199254740995');
    incoming.next({ ...testMessage, chatId: otherId });
    peer.expectNone('chats.list');
    releaseQuery = query.activate();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, id: decodeId(otherId) }],
      }),
    );
    await settle();
    expect(new Set(query.items().map((chat) => chat.id))).toEqual(new Set([testChat.id, otherId]));
    expect(query.hasMore()).toBe(true);
  });

  it('removes departed chats when a refresh stops before the list tail', async () => {
    const chats = Array.from({ length: 51 }, (_, index) => ({
      ...wireChat,
      id: String(9007199254000000 + index * 2),
      lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, 59 - index)).toISOString(),
    }));
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: chats.slice(0, 50),
        nextCursor: chats[49].id,
      }),
    );
    await settle();
    data.refreshChats();
    expect(query.items()).toHaveLength(50);
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: chats.slice(1),
        nextCursor: chats[50].id,
      }),
    );
    await settle();
    expect(query.items().map((chat) => decodeId(chat.id))).toEqual(chats.slice(1).map((chat) => chat.id));
    expect(query.hasMore()).toBe(true);
  });

  it.each([false, true])('bridges multiple hidden head pages with existing pagination=%s', async (paginated) => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessageAt: '2025-01-01T00:00:00Z' }],
        ...(paginated ? { nextCursor: wireChat.id } : {}),
      }),
    );
    await settle();
    releaseQuery();
    const chats = Array.from({ length: 51 }, (_, index) => ({
      ...wireChat,
      id: String(9007199254000000 + index * 2),
      lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, 59 - index)).toISOString(),
    }));
    for (const chat of chats)
      incoming.next({ ...testMessage, chatId: encodeId(chat.id), createdAt: chat.lastMessageAt });
    releaseQuery = query.activate();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: chats.slice(0, 50),
        nextCursor: chats[49].id,
      }),
    );
    await settle();
    expectChats({ limit: 50, after: chats[49].id }).flush(
      structuredClone({ chatSettings: { showMembershipMessages: true }, chats: chats.slice(50) }),
    );
    await settle();
    expect(new Set(query.items().map((chat) => decodeId(chat.id)))).toEqual(
      new Set([wireChat.id, ...chats.map((chat) => chat.id)]),
    );
    expect(query.hasMore()).toBe(paginated);
    if (paginated) {
      const loading = query.loadMore();
      expectChats({ limit: 50, after: wireChat.id }).flush({
        chatSettings: { showMembershipMessages: true },
        chats: [],
      });
      await loading;
    }
  });

  it('stops head reconciliation once it overlaps the previous coverage', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessageAt: '2026-01-02T00:00:00Z' }],
        nextCursor: wireChat.id,
      }),
    );
    await settle();
    releaseQuery();
    const otherId = '9007199254000000';
    incoming.next({ ...testMessage, chatId: encodeId(otherId) });
    releaseQuery = query.activate();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, id: otherId, lastMessageAt: '2026-01-03T00:00:00Z' }],
        nextCursor: otherId,
      }),
    );
    await settle();
    const olderId = '9007199254000002';
    expectChats({ limit: 50, after: otherId }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, id: olderId, lastMessageAt: '2026-01-01T00:00:00Z' }],
        nextCursor: olderId,
      }),
    );
    await settle();
    peer.expectNone('chats.list');
    expect(query.loadedThrough()).toBe(Date.parse('2026-01-02T00:00:00Z'));
    const loading = query.loadMore();
    expectChats({ limit: 50, after: wireChat.id }).flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await loading;
  });

  it('only confirms a snapshot when a head read succeeds, including after a foreground retry', async () => {
    expectChats().error(RpcErrorCode.Unavailable);
    await settle();
    expect(query.hasSnapshot()).toBe(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(query.loading()).toBe(true);
    expect(query.hasSnapshot()).toBe(false);
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    await settle();
    expect(query.hasSnapshot()).toBe(true);
  });

  it('keeps the list through a foreground resync and reloads it after a reconnect', async () => {
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    releaseQuery();
    resync.next();
    peer.expectNone('chats.list');
    peer.expectNone('chats.getUnreadCount');
    releaseQuery = query.activate();
    peer.expectNone('chats.list');
    TestBed.tick();
    connected.set(false);
    TestBed.tick();
    connected.set(true);
    resync.next(ResyncReason.Connected);
    TestBed.tick();
    expect(query.recovering()).toBe(true);
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    expect(query.recovering()).toBe(false);
    expect(query.items()).toHaveLength(1);
  });

  it('retains a deferred reconnect refresh across navigation and cancellation, including a known empty list', async () => {
    const page = { chatSettings: { showMembershipMessages: true }, chats: [] };
    expectChats().flush(page);
    await settle();
    releaseQuery();
    reconnect();
    peer.expectNone('chats.list');
    releaseQuery = query.activate();
    const cancelled = expectChats();
    expect(query.recovering()).toBe(true);
    releaseQuery();
    releaseQuery = query.activate();
    const current = expectChats();
    cancelled.flush(page);
    await settle();
    expect(query.recovering()).toBe(true);
    current.error(RpcErrorCode.Unavailable);
    await settle();
    expect(query.recovering()).toBe(false);
    expect(query.hasSnapshot()).toBe(true);
    selectQuery(true);
    expect(query.loading()).toBe(true);
    expect(query.recovering()).toBe(false);
    expectChats({ limit: 50, archived: true }).flush(page);
    await settle();
  });

  it('tracks reconnect reads independently for known empty threads and request history', async () => {
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [] });
    const threads = data.threads(false);
    const history = data.friendRequests(true);
    const stopThreads = threads.activate();
    const stopHistory = history.activate();
    await settle();
    expectThreads({ limit: 20, archived: false }).flush({ threads: [] });
    peer.expect('friends.listRequests', { archived: true }).flush({ requests: [] });
    await settle();
    releaseQuery();
    reconnect();
    await settle();
    expect(threads.recovering()).toBe(true);
    expect(history.recovering()).toBe(true);
    peer.expect('friends.listRequests', { archived: true }).flush({ requests: [] });
    await settle();
    expect(history.recovering()).toBe(false);
    expect(threads.recovering()).toBe(true);
    expectThreads({ limit: 20, archived: false }).flush({ threads: [] });
    await settle();
    expect(threads.recovering()).toBe(false);
    stopThreads();
    stopHistory();
  });

  it('does not use a stale cursor after a refresh fails', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [wireChat],
        nextCursor: '9007199254740993',
      }),
    );
    await settle();
    query.refresh();
    expectChats().error(RpcErrorCode.Internal, 'Internal error');
    await settle();
    expect(query.error()).toBe(ChatListError.Load);
    expect(query.items()).toEqual([metadataRow]);
    expect(query.hasMore()).toBe(false);
    expect(data['chatInfo'].cachedReadState(testChat.id)).toBeUndefined();
    await query.loadMore();
    peer.expectNone('chats.list');
  });

  it('catches up an initial list with a fresh head snapshot instead of an extra unread refresh', async () => {
    const initial = expectChats();
    incoming.next(testMessage);
    incoming.next(testMessage);
    await flushReads();
    peer.expectNone('chats.getUnreadCount');
    initial.flush({
      chatSettings: { showMembershipMessages: true },
      chats: [],
      nextCursor: '9007199254740993',
    });
    await settle();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastMessage: wireMessage, lastReadMessageId: wireMessage.id, unreadCount: 0 }],
      }),
    );
    await settle();
    expect(query.items()[0].lastMessage?.id).toBe(testMessage.id);
    expect(query.hasMore()).toBe(true);
  });

  it('shares the latest unread count when switching to a cached query', async () => {
    authWithManualSelections();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastReadMessageId: '200', unreadCount: 3 }],
      }),
    );
    await settle();
    expectUnread().flush({
      ...revisions,
      states: [wireUnreadState(main, { lastReadMessageId: '200', unreadMessageCount: 3 })],
    });
    const archived = data.chats(true);
    archived.activate();
    expectChats({ limit: 50, archived: true }).flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, archived: true, lastReadMessageId: '200', unreadCount: 3 }],
      }),
    );
    await settle();
    archived.refresh();
    const old = expectChats({ limit: 50, archived: true });
    const reading = data['chatInfo'].markRead(testChat.id, encodeId('205'));
    expectMarkRead(wireChat.id, '205').flush({ lastReadMessageId: '205', caughtUp: true, personalRevision: '2' });
    await reading;
    query.refresh();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, lastReadMessageId: '205', unreadCount: 0 }],
      }),
    );
    await settle();
    old.flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, archived: true, lastReadMessageId: '200', unreadCount: 3 }],
      }),
    );
    await settle();
    expect(query.items()[0].unreadCount).toBe(0);
    expect(archived.items()).toEqual([]);
    expect(data['chatInfo'].cachedReadState(testChat.id)).toMatchObject({
      lastReadMessageId: encodeId('205'),
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    });
  });
  it('refreshes the loaded conversation depth and keeps the final paging cursor', async () => {
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [structuredClone(wireChat)],
        nextCursor: wireChat.id,
      }),
    );
    await settle();
    const olderChat = { ...wireChat, id: '9007199254740900', name: 'Older' };
    const more = query.loadMore();
    expectChats({ limit: 50, after: wireChat.id }).flush({
      chatSettings: { showMembershipMessages: true },
      chats: [structuredClone(olderChat)],
      nextCursor: olderChat.id,
    });
    await more;
    query.refresh();
    expectChats().flush(
      structuredClone({
        chatSettings: { showMembershipMessages: true },
        chats: [{ ...wireChat, name: 'Updated' }],
        nextCursor: wireChat.id,
      }),
    );
    await settle();
    expect(query.items()).toHaveLength(2);
    expectChats({ limit: 50, after: wireChat.id }).flush({
      chatSettings: { showMembershipMessages: true },
      chats: [structuredClone(olderChat)],
      nextCursor: olderChat.id,
    });
    await settle();
    expect(query.items().map((chat) => chat.name)).toEqual(['Updated', 'Older']);
    const next = query.loadMore();
    expectChats({ limit: 50, after: olderChat.id }).flush({
      chatSettings: { showMembershipMessages: true },
      chats: [],
    });
    await next;
  });
  it('removes an archived chat immediately and puts it back if the write fails', async () => {
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    const operation = data['chatInfo'].setArchived(testChat.id, true);
    const failed = expect(operation).rejects.toBeDefined();
    expect(query.items()).toEqual([]);
    expectArchive(wireChat.id).error(RpcErrorCode.Internal, 'Internal error');
    await failed;
    expect(query.items().map((chat) => chat.id)).toEqual([testChat.id]);
    expect(data['chatInfo'].isMuted(testChat.id)).toBe(false);
  });

  it('does not undo a newer mute choice when an older request fails', async () => {
    expectChats().flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    const first = expect(data['chatInfo'].setMuted(testChat.id, true)).rejects.toBeDefined();
    const old = expectNotificationSetting(wireChat.id, 'alwaysMuted');
    const latest = data['chatInfo'].setMuted(testChat.id, false);
    old.error(RpcErrorCode.Internal, 'Internal error');
    await first;
    expect(data['chatInfo'].isMuted(testChat.id)).toBe(false);
    expectNotificationSetting(wireChat.id, 'alwaysUnmuted').flush(null);
    await latest;
    await settle();
    peer.expectNone('chats.list');
  });

  it('keeps an inactive query empty when its cancelled list reply arrives late', async () => {
    const request = expectChats();
    releaseQuery();
    request.flush({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] });
    await settle();
    expect(query.items()).toEqual([]);
  });

  it('accepts a flat list result without rebuilding the active query', async () => {
    const active = query;
    expectChats().flush({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] });
    await settle();
    expect(data.chats(false)).toBe(active);
    expect(active.items()).toEqual([metadataRow]);
  });
});
