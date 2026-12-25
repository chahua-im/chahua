import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  type FriendRequestHistoryEntry,
  type MessageResponse,
  type ServerWsMessage,
  type ThreadListItem,
  FriendRequestDirection,
  FriendRequestStatus,
  NotificationType,
  ServerWsMessageType,
  UnreadCategory,
} from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
import { RpcErrorCode } from '../api/rpc-error';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { decodeId, encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage, wireUnreadState } from '../api/testing';
import { SessionStore } from '../session/session-store';
import { ChatListError, ChatListStore, FriendRequestAction } from './chat-list-store';
import { ChatStore } from './chat-store';

const rootId = encodeId('100');
const thread: ThreadListItem = {
  archived: false,
  chatId: testChat.id,
  chatKind: testChat.kind,
  chatName: '测试群',
  threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
  replyCount: 2,
  unreadCount: 2,
  unreadMentions: 0,
  unreadReactions: 0,
  lastReplyAt: testMessage.createdAt,
  muted: false,
  subscribedAt: testMessage.createdAt,
};
const request: FriendRequestHistoryEntry = {
  id: encodeId('9007199254740999'),
  from: { uid: 2, username: '来访者', gender: 0 },
  to: { uid: 1, username: '我', gender: 0 },
  createdAt: testMessage.createdAt,
  status: FriendRequestStatus.pending,
  direction: FriendRequestDirection.incoming,
};
const wireThread = { ...thread, chatId: wireChat.id, threadRootMessage: { ...wireMessage, id: '100', mentions: [] } };
const wireRequest = { ...request, id: decodeId(request.id) };
const threadParams = (extra: Record<string, unknown> = {}) => ({
  chatId: wireChat.id,
  threadRootId: decodeId(rootId),
  ...extra,
});
const listThreadsParams = (archived = false, before?: string, rootId?: string) => ({
  limit: rootId ? 1 : 20,
  archived,
  ...(before ? { before } : {}),
  ...(rootId ? { rootId } : {}),
});

describe('ChatListStore threads and friend requests', () => {
  let inbox: ChatListStore;
  let peer: RpcTestPeer;
  let scope: EnvironmentInjector;
  let disposed: boolean;
  let requests: ReturnType<ChatListStore['friendRequests']>;
  let threads: ReturnType<ChatListStore['threads']>;
  let releaseList: () => void;
  let events: Subject<ServerWsMessage>;
  let messages: Subject<MessageResponse>;
  let resync: Subject<ResyncReason | void>;
  let refreshChats: ReturnType<typeof vi.fn>;
  let refreshCounts: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    events = new Subject<ServerWsMessage>();
    messages = new Subject<MessageResponse>();
    resync = new Subject<ResyncReason | void>();
    refreshChats = vi.fn();
    refreshCounts = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        {
          provide: Connection,
          useValue: mockRealtime({ messages$: messages, events$: events, resync$: resync }),
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    TestBed.inject(SessionStore).user.set(testUser);
    scope = createEnvironmentInjector([ChatListStore, ChatStore], TestBed.inject(EnvironmentInjector));
    disposed = false;
    inbox = scope.get(ChatListStore);
    refreshChats = vi.spyOn(inbox, 'refreshChats');
    refreshCounts = vi.spyOn(inbox.viewUnread, 'refresh');
    requests = inbox.friendRequests(false);
    threads = inbox.threads(false);
    releaseList = () => {};
    TestBed.tick();
  });

  afterEach(() => {
    try {
      if (!disposed) scope.destroy();
      peer.verify();
    } finally {
      vi.useRealTimers();
      TestBed.resetTestingModule();
    }
  });

  const topic = { chatId: wireChat.id, threadId: '100' };
  const readRequestFor = (threadId = '100') =>
    peer.expect('chats.getUnreadStates', { conversations: [{ ...topic, threadId }] });
  const advance = (messageId: string) => peer.expect('chats.advanceRead', { ...topic, messageId });

  async function readTopic(
    unreadMessageCount = 2,
    lastReadMessageId: string | null = null,
    threadId = '100',
    personalRevision = '1',
  ) {
    await settle();
    readRequestFor(threadId).flush({
      personalRevision,
      sharedRevision: '1',
      states: [wireUnreadState({ ...topic, threadId }, { unreadMessageCount, lastReadMessageId })],
    });
    await settle();
  }

  function invalidateTopic() {
    scope.get(ChatStore).unreadSync.invalidate({ chatId: testChat.id, threadId: rootId });
  }

  async function settle() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    TestBed.tick();
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }

  async function showRequests(history = false) {
    releaseList();
    requests = inbox.friendRequests(history);
    releaseList = requests.activate();
    await settle();
  }

  async function showThreads(archived = false) {
    releaseList();
    threads = inbox.threads(archived);
    releaseList = threads.activate();
    await settle();
  }

  async function hideLists() {
    releaseList();
    releaseList = () => {};
    await settle();
  }

  async function startThreads(row: object = wireThread, count = 2) {
    await showThreads();
    peer.expect('threads.list', listThreadsParams()).flush(structuredClone({ threads: [row], nextCursor: 'older' }));
    await readTopic(count);
  }

  it.each(['early success', 'in-flight success', 'newer update', 'failed'])(
    'reconciles a recalled thread once, independently of preview timing (%s)',
    async (result) => {
      vi.useFakeTimers();
      const previous = { ...wireMessage, id: '101', createdAt: '2026-09-05T11:00:00Z', mentions: [] };
      const latest = { ...wireMessage, id: '102', mentions: [] };
      await startThreads({ ...wireThread, lastReply: latest });
      events.next({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...testMessage, id: encodeId(latest.id), replyRootId: rootId, isDeleted: true, message: undefined },
      });
      const newer = result === 'newer update';
      const update = {
        type: ServerWsMessageType.threadUpdate,
        payload: {
          chatId: testChat.id,
          threadRootId: rootId,
          replyCount: newer ? 2 : 1,
          lastReplyAt: newer ? latest.createdAt : previous.createdAt,
        },
      } as const;
      const duringRead = result === 'in-flight success' || newer;
      if (!duringRead) events.next(update);
      await settle();
      const row = peer.expect('threads.list', listThreadsParams(false, undefined, '100'));
      if (duringRead) events.next(update);
      if (result === 'in-flight success')
        events.next({
          type: ServerWsMessageType.messageUpdated,
          payload: { ...testMessage, id: rootId, message: '更新后的话题根', threadInfo: { replyCount: 1 } },
        });
      if (result !== 'early success') await readTopic(1);
      if (result === 'failed') {
        row.error(RpcErrorCode.Unavailable);
      } else {
        row.flush({
          threads: [
            { ...wireThread, lastReply: previous, lastReplyAt: previous.createdAt, replyCount: 1, unreadCount: 1 },
          ],
        });
      }
      await settle();
      if (result === 'early success') await readTopic(1);
      await settle();
      expect(threads.items()[0].unreadCount).toBe(1);
      if (result !== 'failed') expect(threads.items()[0].lastReply?.id).toBe(encodeId(newer ? latest.id : previous.id));
      if (result === 'in-flight success') expect(threads.items()[0].threadRootMessage.message).toBe('更新后的话题根');
      peer.expectNone('chats.getUnreadStates');
    },
  );

  it.each([true, false])(
    'keeps calibrated unread state independent of late reply metadata (matches: %s)',
    async (matches) => {
      vi.useFakeTimers();
      await startThreads();
      events.next({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...testMessage, replyRootId: rootId, isDeleted: true, message: undefined },
      });
      await settle();
      peer.expect('threads.list', listThreadsParams(false, undefined, '100')).flush({
        threads: [{ ...wireThread, replyCount: 1, unreadCount: 1 }],
      });
      await readTopic(1);
      expect(threads.items()[0].unreadCount).toBe(1);

      events.next({
        type: ServerWsMessageType.threadUpdate,
        payload: {
          chatId: testChat.id,
          threadRootId: rootId,
          replyCount: matches ? 1 : 2,
          lastReplyAt: testMessage.createdAt,
        },
      });
      await settle();
      expect(threads.items()[0].replyCount).toBe(matches ? 1 : 2);
      expect(threads.items()[0].unreadCount).toBe(1);
      peer.expectNone('chats.getUnreadStates');
    },
  );

  it.each([true, false])(
    'keeps a live reply visible until a conflicting zero-count update is checked (reply survives: %s)',
    async (survives) => {
      vi.useFakeTimers();
      const previous = { ...wireMessage, id: '101', mentions: [] };
      const latest = { ...wireMessage, id: '103', createdAt: '2026-09-10T12:00:00Z', mentions: [] };
      const current = { ...wireThread, lastReply: latest, lastReplyAt: latest.createdAt, replyCount: 1 };
      await startThreads({ ...wireThread, lastReply: previous, replyCount: 1 });
      events.next({
        type: ServerWsMessageType.messageDeleted,
        payload: {
          ...testMessage,
          id: encodeId(previous.id),
          replyRootId: rootId,
          isDeleted: true,
          message: undefined,
        },
      });
      await settle();
      peer.expect('threads.list', listThreadsParams(false, undefined, '100')).flush({ threads: [current] });
      await readTopic(1);

      const zero = {
        type: ServerWsMessageType.threadUpdate,
        payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 0, lastReplyAt: testMessage.createdAt },
      } as const;
      events.next(zero);
      await settle();
      const row = peer.expect('threads.list', listThreadsParams(false, undefined, '100'));
      expect(threads.items()[0].lastReply?.id).toBe(encodeId(latest.id));
      const stale = readRequestFor();
      events.next(zero);
      stale.flush({ sharedRevision: '1', personalRevision: '1', states: [wireUnreadState(topic)] });
      await readTopic(survives ? 1 : 0);
      row.flush({ threads: survives ? [current] : [] });
      await settle();

      expect(threads.items().map((item) => item.lastReply?.id)).toEqual(survives ? [encodeId(latest.id)] : []);
      peer.expectNone('threads.list');
      peer.expectNone('chats.getUnreadStates');
    },
  );

  it('keeps a new live reply visible when a full thread refresh omits its row', async () => {
    vi.useFakeTimers();
    await startThreads({ ...wireThread, lastReply: { ...wireMessage, id: '101', mentions: [] }, replyCount: 1 }, 0);
    const refresh = threads.refresh();
    await settle();
    const page = peer.expect('threads.list', listThreadsParams());
    const latest = { ...testMessage, id: encodeId('103'), replyRootId: rootId, createdAt: '2026-09-10T12:00:00Z' };
    events.next({ type: ServerWsMessageType.message, payload: latest });
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 1, lastReplyAt: latest.createdAt },
    });
    page.flush({ threads: [] });
    await refresh;
    await settle();
    expect(threads.items()[0]?.lastReply?.id).toBe(latest.id);
    peer.expect('threads.list', listThreadsParams(false, undefined, '100')).flush({
      threads: [
        {
          ...wireThread,
          lastReply: { ...wireMessage, id: '103', createdAt: latest.createdAt, mentions: [] },
          lastReplyAt: latest.createdAt,
          replyCount: 1,
          unreadCount: 1,
        },
      ],
    });
    await settle();
    expect(threads.items()[0]).toMatchObject({ lastReply: { id: latest.id }, unreadCount: 1 });
    peer.expectNone('threads.list');
    peer.expectNone('chats.getUnreadStates');
  });

  it('keeps a new live reply visible when an earlier thread row returns empty', async () => {
    vi.useFakeTimers();
    await startThreads({ ...wireThread, lastReply: { ...wireMessage, id: '101', mentions: [] }, replyCount: 1 }, 0);
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 0, lastReplyAt: testMessage.createdAt },
    });
    await settle();
    const params = listThreadsParams(false, undefined, '100');
    const row = peer.expect('threads.list', params);
    await readTopic(0);
    const latest = {
      ...testMessage,
      id: encodeId('103'),
      replyRootId: rootId,
      createdAt: '2026-09-10T12:00:00Z',
    };
    events.next({ type: ServerWsMessageType.message, payload: latest });
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 1, lastReplyAt: latest.createdAt },
    });
    row.flush({ threads: [] });
    await settle();
    expect(threads.items()[0]?.lastReply?.id).toBe(latest.id);
    peer.expect('threads.list', params).flush({
      threads: [
        {
          ...wireThread,
          lastReply: { ...wireMessage, id: '103', createdAt: latest.createdAt, mentions: [] },
          lastReplyAt: latest.createdAt,
          replyCount: 1,
          unreadCount: 1,
        },
      ],
    });
    await settle();
    expect(threads.items()[0]).toMatchObject({ lastReply: { id: latest.id }, unreadCount: 1 });
    peer.expectNone('threads.list');
    peer.expectNone('chats.getUnreadStates');
  });

  it.each([true, false])(
    'keeps the latest authoritative state across a failed read (failure first: %s)',
    async (failsFirst) => {
      await startThreads();
      invalidateTopic();
      await settle();
      const unread = readRequestFor();
      if (failsFirst) {
        unread.error(RpcErrorCode.Unavailable);
        await settle();
        expect(threads.error()).toBe(ChatListError.Unread);
        expect(threads.items()[0].unreadCount).toBe(2);
      }
      events.next({
        type: ServerWsMessageType.conversationReadStateChanged,
        payload: {
          change: {
            kind: 'markedUnread',
            personalRevision: '2',
            state: {
              ...wireUnreadState(topic, { unreadMessageCount: 1 }),
              chatId: testChat.id,
              threadId: rootId,
              category: UnreadCategory.thread,
              lastReadMessageId: null,
            },
          },
        },
      });
      await settle();
      expect(threads.items()[0].unreadCount).toBe(1);
      expect(threads.error()).toBeUndefined();
      if (!failsFirst) {
        unread.error(RpcErrorCode.Unavailable);
        await settle();
        expect(threads.error()).toBeUndefined();
      }
    },
  );

  it('retries a failed thread continuation without rereading the head', async () => {
    await startThreads();
    const pending = threads.loadMore();
    await settle();
    peer.expect('threads.list', listThreadsParams(false, 'older')).error(RpcErrorCode.Unavailable);
    await pending;
    expect(threads.error()).toBe(ChatListError.More);
    expect(threads.items()).toHaveLength(1);
    const retry = threads.retry();
    await settle();
    expect(threads.loadingMore()).toBe(true);
    peer.expect('threads.list', listThreadsParams(false, 'older')).flush({ threads: [] });
    await retry;
    expect(threads.error()).toBeUndefined();
    expect(threads.items()).toHaveLength(1);
    expect(threads.hasMore()).toBe(false);
  });

  function receivedRequest() {
    events.next({ type: ServerWsMessageType.friendRequestReceived, payload: { fromUid: 2 } });
  }

  it.each([false, true])(
    'keeps a failed thread page retryable when unread also fails (unread first: %s)',
    async (unreadFirst) => {
      await startThreads();
      const paging = threads.loadMore();
      await settle();
      invalidateTopic();
      await settle();
      const pageRequest = peer.expect('threads.list', listThreadsParams(false, 'older'));
      const readRequest = readRequestFor();
      for (const request of unreadFirst ? [readRequest, pageRequest] : [pageRequest, readRequest]) {
        request.error(RpcErrorCode.Unavailable);
        await settle();
      }
      await paging;
      expect(threads.listError()).toBe(ChatListError.More);
      expect(threads.error()).toBe(ChatListError.More);
      const retry = threads.retry();
      await settle();
      peer.expect('threads.list', listThreadsParams(false, 'older')).flush({ threads: [], nextCursor: 'tail' });
      await retry;
      expect(threads.listError()).toBeUndefined();
      expect(threads.error()).toBe(ChatListError.Unread);
      await threads.retry();
      await readTopic(3);
      expect(threads.error()).toBeUndefined();
      const more = threads.loadMore();
      await settle();
      peer.expect('threads.list', listThreadsParams(false, 'tail')).flush({ threads: [] });
      await more;
      expect(threads.hasMore()).toBe(false);
    },
  );

  function updatedThread() {
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: {
        chatId: testChat.id,
        threadRootId: rootId,
        replyCount: 3,
        lastReplyAt: testMessage.createdAt,
      },
    });
  }

  function membershipChanged() {
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: { chatId: testChat.id, threadRootId: rootId },
    });
  }

  function destroy() {
    scope.destroy();
    disposed = true;
  }

  it('retains event-backed thread pages on foreground and reloads after reconnect', async () => {
    await startThreads();
    const before = threads.items();
    resync.next(ResyncReason.Foreground);
    await settle();
    peer.verify();
    expect(threads.items()).toEqual(before);
    resync.next(ResyncReason.Connected);
    await settle();
    peer.expect('users.getNotificationSettings').flush(testUser);
    peer.expect('threads.list', listThreadsParams()).flush({ threads: [wireThread] });
    await readTopic();
  });

  it.each([true, false])(
    'does not load either list for a mute without a summary (push first: %s)',
    async (pushFirst) => {
      const store = scope.get(ChatStore);
      await showThreads(true);
      peer.expect('threads.list', listThreadsParams(true)).flush({ threads: [] });
      await settle();
      await startThreads();
      for (const id of ['200', '201', '202']) {
        const root = encodeId(id);
        const loading = store.loadSubscription(testChat.id, root);
        peer.expect('threads.getSubscriptionStatus').flush({ subscribed: true, archived: false, muted: false });
        await loading;
        const mute = store.setThreadMuted(testChat.id, root, true);
        const notify = () =>
          events.next({
            type: ServerWsMessageType.threadMembershipChanged,
            payload: {
              chatId: testChat.id,
              threadRootId: root,
              muteOnly: true,
              status: { subscribed: true, archived: false, muted: true },
            },
          });
        if (pushFirst) notify();
        peer.expect('threads.setMuted').flush(null);
        await mute;
        if (!pushFirst) notify();
        await settle();
        expect(store.subscription(testChat.id, root)?.muted).toBe(true);
      }
      peer.expectNone('threads.list');
      await showThreads(true);
      peer.expectNone('threads.list');
    },
  );

  it('does not let a mute push undo an in-flight archive or a later confirmed archive', async () => {
    await startThreads();
    const store = scope.get(ChatStore);
    const archive = store.setThreadArchived(testChat.id, rootId, true);
    const notify = () =>
      events.next({
        type: ServerWsMessageType.threadMembershipChanged,
        payload: {
          chatId: testChat.id,
          threadRootId: rootId,
          muteOnly: true,
          status: { subscribed: true, archived: false, muted: true },
        },
      });
    notify();
    peer.expect('threads.archive', threadParams()).flush(null);
    await archive;
    notify();
    expect(store.subscription(testChat.id, rootId)).toEqual({ subscribed: true, archived: true, muted: true });
    expect(threads.items()).toEqual([]);
  });

  it('still calibrates request history on a healthy foreground', async () => {
    await showRequests(true);
    peer.expect('friends.listRequests', { archived: true }).flush({ requests: [wireRequest] });
    await settle();
    resync.next(ResyncReason.Foreground);
    await settle();
    expect(requests.items()).toEqual([request]);
    peer.expect('friends.listRequests', { archived: true }).flush({ requests: [] });
    await settle();
    expect(requests.items()).toEqual([]);
  });

  it('loads only activated request queries and reuses their cached results', async () => {
    peer.verify();
    await showRequests();
    peer.expect('friends.listRequests', { archived: false }).flush(structuredClone({ requests: [wireRequest] }));
    peer.expectNone('friends.listRequests');
    await settle();
    expect(scope.get(ChatListStore)).toBe(inbox);
    expect(inbox.friendRequests(false)).toBe(requests);
    await showRequests();
    peer.verify();
    expect(inbox.friendRequests(false).items()).toEqual([request]);
    await showRequests(true);
    peer
      .expect('friends.listRequests', { archived: true })
      .flush(structuredClone({ requests: [{ ...wireRequest, status: FriendRequestStatus.archived }] }));
    peer.expectNone('friends.listRequests');
    await settle();
    expect(inbox.friendRequests(true).items()[0].status).toBe(FriendRequestStatus.archived);
  });

  it('marks hidden request queries dirty and refreshes only the selected one on return', async () => {
    await showRequests();
    peer.expect('friends.listRequests', { archived: false }).flush({ requests: [] });
    await settle();
    await showRequests(true);
    peer.expect('friends.listRequests', { archived: true }).flush({ requests: [] });
    await settle();
    await hideLists();
    receivedRequest();
    resync.next();
    peer.expect('users.getNotificationSettings').flush(testUser);
    await settle();
    peer.verify();
    await showRequests(true);
    peer.expect('friends.listRequests', { archived: true }).flush(structuredClone({ requests: [wireRequest] }));
    peer.expectNone('friends.listRequests');
    await settle();
    await showRequests();
    peer.expect('friends.listRequests', { archived: false }).flush(structuredClone({ requests: [wireRequest] }));
    await settle();
    expect(inbox.friendRequests(false).items()).toEqual([request]);
  });

  it('coalesces request invalidations and rejects an obsolete in-flight result', async () => {
    await showRequests();
    const old = peer.expect('friends.listRequests', { archived: false });
    for (let i = 0; i < 10; i++) receivedRequest();
    await settle();
    peer.expectNone('friends.listRequests');
    old.flush(structuredClone({ requests: [wireRequest] }));
    await settle();
    expect(inbox.friendRequests(false).items()).toEqual([]);
    peer.expect('friends.listRequests', { archived: false }).flush({ requests: [] });
    await settle();
    expect(requests.loading()).toBe(false);
    expect(requests.error()).toBe(false);
    peer.expectNone('friends.listRequests');
  });

  it('keeps loading and errors with their request query', async () => {
    await showRequests();
    const active = peer.expect('friends.listRequests', { archived: false });
    const keepActive = inbox.friendRequests(false).activate();
    await showRequests(true);
    peer.expect('friends.listRequests', { archived: true }).flush({ requests: [] });
    await settle();
    active.error(RpcErrorCode.Internal);
    await settle();
    expect(requests.error()).toBe(false);
    expect(requests.loading()).toBe(false);
    keepActive();
    await showRequests();
    peer.expect('friends.listRequests', { archived: false }).flush(structuredClone({ requests: [wireRequest] }));
    await settle();
    expect(inbox.friendRequests(false).items()).toEqual([request]);
  });

  it.each([FriendRequestAction.Accept, FriendRequestAction.Reject, FriendRequestAction.Archive])(
    'removes a decided request locally and reads history only on demand (%s)',
    async (action) => {
      await showRequests(true);
      peer.expect('friends.listRequests', { archived: true }).flush({ requests: [] });
      await settle();
      await showRequests();
      peer.expect('friends.listRequests', { archived: false }).flush(structuredClone({ requests: [wireRequest] }));
      await settle();
      const relationship = scope.get(ChatStore).relationship(request.from.uid);
      const release = relationship.activate();
      (await peer.expectAsync('friends.getRelationship')).flush({ peerUid: request.from.uid, isFriend: false });
      await relationship.ensure();
      const done = inbox.decideRequest(request.id, action, release);
      const params = { requestId: wireRequest.id };
      if (action === FriendRequestAction.Accept)
        peer
          .expect('friends.acceptRequest', params)
          .flush({ ...wireRequest, status: FriendRequestStatus.accepted, dmChatId: wireChat.id });
      else if (action === FriendRequestAction.Reject)
        peer.expect('friends.rejectRequest', params).flush({ ...wireRequest, status: FriendRequestStatus.rejected });
      else peer.expect('friends.archiveRequest', params).flush(null);
      await done;
      await settle();
      expect(requests.items()).toEqual([]);
      expect(relationship.dirty()).toBe(action === FriendRequestAction.Accept);
      peer.expectNone('friends.getRelationship');
      peer.expectNone('friends.listRequests');
      await showRequests(true);
      peer.expect('friends.listRequests', { archived: true }).flush({ requests: [] });
      await settle();
      release();
    },
  );

  it('applies a decision over a delayed list without losing other requests or fetching again', async () => {
    await showRequests();
    const delayed = peer.expect('friends.listRequests', { archived: false });
    const done = inbox.decideRequest(request.id, FriendRequestAction.Reject);
    peer
      .expect('friends.rejectRequest', { requestId: wireRequest.id })
      .flush({ ...wireRequest, status: FriendRequestStatus.rejected });
    await done;
    delayed.flush(structuredClone({ requests: [wireRequest, { ...wireRequest, id: '100' }] }));
    await settle();
    expect(requests.items().map((row) => row.id)).toEqual([encodeId('100')]);
    peer.expectNone('friends.listRequests');
  });

  it('patches an archived request decided from history in place', async () => {
    await showRequests(true);
    peer
      .expect('friends.listRequests', { archived: true })
      .flush({ requests: [{ ...wireRequest, status: FriendRequestStatus.archived }] });
    await settle();
    const done = inbox.decideRequest(request.id, FriendRequestAction.Reject);
    peer
      .expect('friends.rejectRequest', { requestId: wireRequest.id })
      .flush({ ...wireRequest, status: FriendRequestStatus.rejected });
    await done;
    await settle();
    expect(requests.items()).toEqual([{ ...request, status: FriendRequestStatus.rejected }]);
    peer.expectNone('friends.listRequests');
  });

  it('refreshes after a request conflict while preserving the failed action', async () => {
    await showRequests();
    peer.expect('friends.listRequests', { archived: false }).flush(structuredClone({ requests: [wireRequest] }));
    await settle();
    const failed = expect(inbox.decideRequest(request.id, FriendRequestAction.Accept)).rejects.toBeDefined();
    peer.expect('friends.acceptRequest', { requestId: decodeId(request.id) }).error(RpcErrorCode.Conflict);
    await settle();
    peer.expect('friends.listRequests', { archived: false }).flush({ requests: [] });
    await failed;
    expect(inbox.friendRequests(false).items()).toEqual([]);
    expect(refreshChats).not.toHaveBeenCalled();
    peer.expectNone('friends.listRequests');
  });

  it.each([true, false])(
    'refreshes the relationship after accepting a request (profile active: %s)',
    async (active) => {
      const relationship = scope.get(ChatStore).relationship(request.from.uid);
      let release = relationship.activate();
      const params = { uid: request.from.uid };
      (await peer.expectAsync('friends.getRelationship', params)).flush({
        peerUid: params.uid,
        isFriend: false,
        canDm: false,
      });
      await relationship.ensure();
      if (!active) release();
      const accepted = inbox.decideRequest(request.id, FriendRequestAction.Accept);
      peer.expect('friends.acceptRequest', { requestId: decodeId(request.id) }).flush({
        ...wireRequest,
        status: FriendRequestStatus.accepted,
        dmChatId: wireChat.id,
      });
      if (!active) {
        await accepted;
        peer.expectNone('friends.getRelationship');
        release = relationship.activate();
      }
      (await peer.expectAsync('friends.getRelationship', params)).flush({
        peerUid: params.uid,
        isFriend: true,
        canDm: true,
        dmChatId: wireChat.id,
      });
      await accepted;
      await relationship.ensure();
      expect(relationship.value()).toMatchObject({ isFriend: true, canDm: true, dmChatId: testChat.id });
      expect(refreshChats).not.toHaveBeenCalled();
      release();
    },
  );

  it('stops background thread reads after leaving and refreshes a dirty list on return', async () => {
    await startThreads();
    await hideLists();
    updatedThread();
    membershipChanged();
    resync.next();
    peer.expect('users.getNotificationSettings').flush(testUser);
    await settle();
    peer.verify();
    await showThreads();
    peer
      .expect('threads.list', listThreadsParams())
      .flush(structuredClone({ threads: [{ ...wireThread, replyCount: 3 }] }));
    await readTopic();
    expect(threads.items()[0].replyCount).toBe(3);
    await showThreads(true);
    peer.expect('threads.list', listThreadsParams(true)).flush({ threads: [] });
    await settle();
    peer.expectNone('friends.listRequests');
    peer.expectNone('friends.listRequests');
  });

  it('exposes cached resume state only while the matching list is fresh', async () => {
    await startThreads();
    expect(inbox['chatInfo'].threadReadState(testChat.id, rootId)).toEqual({ lastReadMessageId: undefined });
    expect(inbox['chatInfo'].threadReadState(testChat.id, encodeId('200'))).toBeUndefined();
    await hideLists();
    invalidateTopic();
    expect(inbox['chatInfo'].threadReadState(testChat.id, rootId)).toBeUndefined();
    peer.verify();
  });

  it('coalesces thread bursts into one follow-up read without overlapping requests', async () => {
    await showThreads();
    const old = peer.expect('threads.list', listThreadsParams());
    for (let i = 0; i < 10; i++) updatedThread();
    await settle();
    peer.expectNone('threads.list');
    old.flush(structuredClone({ threads: [wireThread] }));
    await settle();
    expect(threads.items()).toEqual([]);
    peer
      .expect('threads.list', listThreadsParams())
      .flush(structuredClone({ threads: [{ ...wireThread, replyCount: 3 }] }));
    await readTopic(3);
    expect(threads.items()[0].replyCount).toBe(3);
    expect(threads.loading()).toBe(false);
  });

  it('isolates late active pages from the archive query and its subscription state', async () => {
    await startThreads();
    const keepActive = inbox.threads(false).activate();
    const loading = threads.loadMore();
    await settle();
    const old = peer.expect('threads.list', listThreadsParams(false, 'older'));
    await showThreads(true);
    peer
      .expect('threads.list', listThreadsParams(true))
      .flush(structuredClone({ threads: [{ ...wireThread, archived: true }] }));
    await settle();
    old.flush(structuredClone({ threads: [wireThread], nextCursor: 'stale' }));
    await loading;
    expect(threads.items()).toHaveLength(1);
    expect(threads.items()[0].archived).toBe(true);
    expect(threads.hasMore()).toBe(false);
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      archived: true,
      muted: false,
    });
    keepActive();
  });

  it('patches a known thread and refreshes only its read state while paging keeps its cursor', async () => {
    await startThreads();
    const loading = threads.loadMore();
    await settle();
    const old = peer.expect('threads.list', listThreadsParams(false, 'older'));
    updatedThread();
    messages.next({ ...testMessage, replyRootId: rootId });
    old.flush(
      structuredClone({
        threads: [{ ...wireThread, threadRootMessage: { ...wireThread.threadRootMessage, id: '99' } }],
        nextCursor: 'tail',
      }),
    );
    await loading;
    await readTopic(1, null, '99');
    peer.expectNone('threads.list');
    expect(threads.items().map((item) => item.threadRootMessage.id)).toEqual([rootId, encodeId('99')]);
    expect(threads.items()[0].replyCount).toBe(3);
    expect(threads.items()[0].unreadCount).toBe(3);
    expect(threads.hasMore()).toBe(true);
    expect(threads.loadingMore()).toBe(false);
  });

  it('updates a hidden thread preview from a reply without a request or activation', async () => {
    await startThreads();
    await hideLists();
    const store = scope.get(ChatStore);
    const version = store.snapshot();
    const subscriptionVersion = store.subscriptionSnapshot();
    const reply = { ...testMessage, replyRootId: rootId, createdAt: '2026-09-06T12:00:00Z', message: '实时话题回复' };
    messages.next(reply);
    expect(threads.items()[0].lastReply?.message).toBe(reply.message);
    expect(threads.items()[0].lastReplyAt).toBe(reply.createdAt);
    // A list response started before the message cannot restore the old preview.
    store.acceptThreads([thread], version, subscriptionVersion);
    messages.next({ ...reply, id: encodeId('9007199254741002'), message: '旧回复' });
    messages.next(reply);
    await settle();
    expect(threads.items()[0].lastReply?.message).toBe(reply.message);
    expect(threads.items()[0].lastReplyAt).toBe(reply.createdAt);
    peer.verify();
  });

  it('counts a duplicate reply once and maintains hidden rows without refetching', async () => {
    await startThreads();
    const reply = { ...testMessage, replyRootId: rootId };
    TestBed.inject(Connection).accept(reply);
    messages.next(reply);
    await settle();
    expect(threads.items()[0].unreadCount).toBe(3);
    peer.expectNone('threads.list');
    await hideLists();
    messages.next({ ...reply, id: encodeId('9007199254741004') });
    await settle();
    peer.verify();
    await showThreads();
    expect(threads.items()[0].unreadCount).toBe(4);
    peer.expectNone('threads.list');
  });

  it('updates a topic root immediately and rejects a list snapshot from before the edit', async () => {
    await startThreads();
    void threads.refresh();
    await settle();
    const stale = peer.expect('threads.list', listThreadsParams());
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, id: rootId, message: '修改后的话题', isEdited: true },
    });
    expect(threads.items()[0].threadRootMessage.message).toBe('修改后的话题');
    stale.flush(structuredClone({ threads: [wireThread] }));
    await settle();
    expect(threads.items()[0].threadRootMessage.message).toBe('修改后的话题');
    peer.expectNone('threads.list');
    await settle();
    expect(threads.items()[0].threadRootMessage.message).toBe('修改后的话题');
    expect(refreshChats).not.toHaveBeenCalled();
  });

  it('withdraws the latest reply immediately while keeping unread counts authoritative', async () => {
    await startThreads({ ...wireThread, lastReply: wireMessage });
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, replyRootId: rootId, isDeleted: true, message: undefined, attachments: [] },
    });
    expect(threads.items()[0]).toMatchObject({ lastReply: { isDeleted: true }, unreadCount: 2 });
    await settle();
    peer.expect('threads.list', listThreadsParams(false, undefined, decodeId(rootId))).flush(
      structuredClone({
        threads: [{ ...wireThread, lastReply: { ...wireMessage, isDeleted: true }, unreadCount: 1 }],
      }),
    );
    await readTopic(1);
    expect(threads.items()[0]).toMatchObject({ lastReply: { isDeleted: true }, unreadCount: 1 });
  });

  it('coalesces bulk changes and patches both cached topic summaries while hidden lists stay lazy', async () => {
    await showThreads();
    const original = { ...wireThread, lastReply: wireMessage };
    peer.expect('threads.list', listThreadsParams()).flush(structuredClone({ threads: [original] }));
    await readTopic();
    await showThreads(true);
    peer
      .expect('threads.list', listThreadsParams(true))
      .flush(structuredClone({ threads: [{ ...original, archived: true }] }));
    await settle();
    const change = {
      type: ServerWsMessageType.messagesBulkDeleted as const,
      payload: { chatId: testChat.id, messageIds: [rootId, testMessage.id], threadRootIds: [rootId] },
    };
    const updates = TestBed.inject(Connection);
    updates.acceptChange(change);
    updates.acceptChange(change);
    expect(threads.items()[0]).toMatchObject({
      threadRootMessage: { isDeleted: true, attachments: [], mentions: [] },
      lastReply: { isDeleted: true, attachments: [], mentions: [] },
      unreadCount: 2,
    });
    await settle();
    peer.expect('threads.list', listThreadsParams(true, undefined, decodeId(rootId))).flush(
      structuredClone({
        threads: [
          {
            ...original,
            archived: true,
            threadRootMessage: { ...original.threadRootMessage, isDeleted: true },
            lastReply: { ...wireMessage, isDeleted: true },
            unreadCount: 0,
          },
        ],
      }),
    );
    await readTopic(0);
    expect(threads.items()[0].unreadCount).toBe(0);
    await showThreads();
    peer.expect('threads.list', listThreadsParams(false, undefined, decodeId(rootId))).flush({ threads: [] });
    await settle();
    expect(threads.items()).toEqual([]);
  });

  it('ignores reactions and does not read changed topics while their lists are hidden', async () => {
    await startThreads();
    events.next({
      type: ServerWsMessageType.reactionUpdated,
      payload: { chatId: testChat.id, messageId: rootId, reactions: [] },
    });
    await settle();
    peer.verify();
    await hideLists();
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, id: rootId, isDeleted: true },
    });
    expect(threads.items()[0].threadRootMessage.isDeleted).toBe(true);
    await settle();
    peer.verify();
    await showThreads();
    peer.expect('threads.list', listThreadsParams(false, undefined, decodeId(rootId))).flush({ threads: [] });
    await settle();
    expect(threads.items()).toEqual([]);
  });

  it('reuses list subscription state but can load a deep-linked topic independently', async () => {
    await startThreads();
    await inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    peer.expectNone('threads.getSubscriptionStatus');
    const other = encodeId('200');
    const loading = inbox['chatInfo'].loadSubscription(testChat.id, other);
    peer
      .expect('threads.getSubscriptionStatus', threadParams({ threadRootId: '200' }))
      .flush({ subscribed: false, archived: false, muted: false });
    await loading;
    expect(inbox['chatInfo'].subscription(testChat.id, other)).toEqual({
      subscribed: false,
      archived: false,
      muted: false,
    });
    expect(threads.items()).toHaveLength(1);
  });

  it('shares subscription requests and exposes failures so the page can retry', async () => {
    const loading = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    expect(inbox['chatInfo'].loadSubscription(testChat.id, rootId)).toBe(loading);
    const failed = expect(loading).rejects.toBeDefined();
    peer.expect('threads.getSubscriptionStatus', threadParams()).error(RpcErrorCode.Internal);
    await failed;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toBeUndefined();
    const retry = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    peer
      .expect('threads.getSubscriptionStatus', threadParams())
      .flush({ subscribed: false, archived: true, muted: false });
    await retry;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: false,
      archived: true,
      muted: false,
    });
  });

  it('applies explicit subscription snapshots without fetching subscription status', async () => {
    await startThreads();
    await hideLists();
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: {
        chatId: testChat.id,
        threadRootId: rootId,
        status: { subscribed: false, archived: true, muted: false },
      },
    });
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: false,
      archived: true,
      muted: false,
    });
    messages.next({ ...testMessage, id: encodeId('203'), replyRootId: rootId });
    await settle();
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: false,
      archived: true,
      muted: false,
    });
    peer.verify();
  });

  it('invalidates subscription state on membership changes and reconnect without hidden reads', async () => {
    const loading = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    peer
      .expect('threads.getSubscriptionStatus', threadParams())
      .flush({ subscribed: true, archived: false, muted: false });
    await loading;
    membershipChanged();
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toBeUndefined();
    peer.verify();
    const refresh = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    const stale = peer.expect('threads.getSubscriptionStatus', threadParams());
    resync.next();
    peer.expect('users.getNotificationSettings').flush(testUser);
    stale.flush({ subscribed: true, archived: false, muted: false });
    await settle();
    peer
      .expect('threads.getSubscriptionStatus', threadParams())
      .flush({ subscribed: false, archived: true, muted: false });
    await refresh;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: false,
      archived: true,
      muted: false,
    });
  });

  it('keeps a newer list subscription when an older subscription read completes', async () => {
    const loading = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    const old = peer.expect('threads.getSubscriptionStatus', threadParams());
    await startThreads();
    old.flush({ subscribed: false, archived: true, muted: false });
    await loading;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      archived: false,
      muted: false,
    });
  });

  it('keeps a newer subscription read when an older list response completes', async () => {
    await showThreads();
    const old = peer.expect('threads.list', listThreadsParams());
    const loading = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    peer
      .expect('threads.getSubscriptionStatus', threadParams())
      .flush({ subscribed: false, archived: true, muted: false });
    await loading;
    old.flush(structuredClone({ threads: [wireThread] }));
    await settle();
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: false,
      archived: true,
      muted: false,
    });
    expect(threads.items()).toEqual([]);
  });

  it('preserves archive state when subscribing and preserves subscription state when archiving', async () => {
    const loading = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    peer
      .expect('threads.getSubscriptionStatus', threadParams())
      .flush({ subscribed: false, archived: true, muted: false });
    await loading;
    const archiving = inbox['chatInfo'].setThreadArchived(testChat.id, rootId, false);
    peer.expect('threads.unarchive', threadParams()).flush(null);
    await archiving;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: false,
      archived: false,
      muted: false,
    });
    const archiveAgain = inbox['chatInfo'].setThreadArchived(testChat.id, rootId, true);
    peer.expect('threads.archive', threadParams()).flush(null);
    await archiveAgain;
    const subscribing = inbox['chatInfo'].subscribeThread(testChat.id, rootId);
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      archived: true,
      muted: false,
    });
    peer.expect('threads.subscribe', threadParams()).flush(null);
    await subscribing;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      archived: true,
      muted: false,
    });
    expect(refreshCounts).not.toHaveBeenCalled();
    peer.verify();
  });

  it('reads authoritative subscription state when a command lacks the other field', async () => {
    const subscribing = inbox['chatInfo'].subscribeThread(testChat.id, rootId);
    peer.expect('threads.subscribe', threadParams()).flush(null);
    await settle();
    peer
      .expect('threads.getSubscriptionStatus', threadParams())
      .flush({ subscribed: true, archived: true, muted: false });
    await subscribing;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      archived: true,
      muted: false,
    });
    peer.expectNone('threads.list');
  });

  it('preserves serialized topic reads over an older list response', async () => {
    await startThreads();
    void threads.refresh();
    await settle();
    const stale = peer.expect('threads.list', listThreadsParams());
    const reading = inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('101'));
    const first = advance('101');
    expect(inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'))).toBe(reading);
    peer.expectNone('chats.advanceRead');
    first.flush({ lastReadMessageId: '101', caughtUp: false, personalRevision: '2' });
    await readTopic(1, '101', '100', '2');
    advance('102').flush({ lastReadMessageId: '102', caughtUp: true, personalRevision: '3' });
    await settle();
    expect(threads.items()[0].unreadCount).toBe(0);
    stale.flush(structuredClone({ threads: [wireThread] }));
    await settle();

    await reading;
    expect(threads.items()[0].lastReadMessageId).toBe(encodeId('102'));
    peer.expectNone('chats.advanceRead');
  });

  it('reconciles a late read response after a newer reply was already listed', async () => {
    await startThreads();
    vi.useFakeTimers();
    const reading = inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'));
    const delayed = advance('102');
    updatedThread();
    messages.next({ ...testMessage, id: encodeId('103'), replyRootId: rootId });
    await settle();
    delayed.flush({ lastReadMessageId: '102', caughtUp: true, personalRevision: '2' });
    await settle();

    await reading;
    expect(threads.items()[0].unreadCount).toBe(1);
  });

  it('ignores late list and subscription replies after destruction', async () => {
    await showThreads();
    const list = peer.expect('threads.list', listThreadsParams());
    const subscription = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    const status = peer.expect('threads.getSubscriptionStatus', threadParams());
    const reading = inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'));
    const mark = advance('102');
    destroy();
    list.flush({ threads: [wireThread] });
    status.flush({ subscribed: false, archived: false, muted: false });
    mark.flush({ lastReadMessageId: '102', caughtUp: true, personalRevision: '2' });
    updatedThread();
    resync.next();
    await Promise.all([reading, subscription]);
    peer.verify();
    expect(refreshCounts).not.toHaveBeenCalled();
  });

  it('ignores a late read without sending its queued higher watermark after destruction', async () => {
    const reading = inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('101'));
    const read = advance('101');
    inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'));
    destroy();
    read.flush({ lastReadMessageId: '101', caughtUp: true, personalRevision: '2' });
    await reading;
    peer.expectNone('chats.advanceRead');
  });

  it('shares request activation and ignores a late reply after the last consumer leaves', async () => {
    const query = inbox.friendRequests(false);
    const first = query.activate();
    const second = query.activate();
    await settle();
    const old = peer.expect('friends.listRequests', { archived: false });
    first();
    first();
    second();
    expect(query.loading()).toBe(false);
    old.flush(structuredClone({ requests: [wireRequest] }));
    await settle();
    expect(query.items()).toEqual([]);
    const returned = query.activate();
    await settle();
    expect(query.loading()).toBe(true);
    peer.expect('friends.listRequests', { archived: false }).flush(structuredClone({ requests: [wireRequest] }));
    await settle();
    expect(query.items()).toEqual([request]);
    expect(query.error()).toBe(false);
    returned();
  });

  it('ignores a late page after the last consumer leaves and restarts at the first page', async () => {
    await startThreads();
    const query = inbox.threads(false);
    const second = query.activate();
    const paging = query.loadMore();
    await settle();
    const old = peer.expect('threads.list', listThreadsParams(false, 'older'));
    await hideLists();
    second();
    expect(query.loadingMore()).toBe(false);
    const before = structuredClone(query.items());
    old.flush(
      structuredClone({
        threads: [{ ...wireThread, threadRootMessage: { ...wireThread.threadRootMessage, id: '99' } }],
      }),
    );
    await paging;
    await settle();
    expect(query.items()).toEqual(before);
    const returned = query.activate();
    await settle();
    expect(query.loading()).toBe(true);
    peer.expect('threads.list', listThreadsParams()).flush(structuredClone({ threads: [wireThread] }));
    await settle();
    expect(query.error()).toBeUndefined();
    expect(query.hasMore()).toBe(false);
    returned();
  });

  it('finds resume state by ID across fresh caches and preserves known-empty read state', async () => {
    await showThreads();
    peer
      .expect('threads.list', listThreadsParams())
      .flush(structuredClone({ threads: [{ ...wireThread, lastReadMessageId: '101' }] }));
    await readTopic(2, '101');
    await showThreads(true);
    peer.expect('threads.list', listThreadsParams(true)).flush(
      structuredClone({
        threads: [{ ...wireThread, archived: true, threadRootMessage: { ...wireThread.threadRootMessage, id: '200' } }],
      }),
    );
    await readTopic(0, null, '200');
    expect(inbox['chatInfo'].threadReadState(testChat.id, rootId)).toEqual({ lastReadMessageId: encodeId('101') });
    expect(inbox['chatInfo'].threadReadState(testChat.id, encodeId('200'))).toEqual({ lastReadMessageId: undefined });
    expect(inbox['chatInfo'].threadReadState(encodeId('999'), rootId)).toBeUndefined();
    await hideLists();
    invalidateTopic();
    expect(inbox['chatInfo'].threadReadState(testChat.id, rootId)).toBeUndefined();
    expect(inbox['chatInfo'].threadReadState(testChat.id, encodeId('200'))).toEqual({ lastReadMessageId: undefined });
    peer.verify();
  });

  it('keeps an authoritative read result when returning to an older cached archive', async () => {
    await startThreads();
    await showThreads(true);
    const old = peer.expect('threads.list', listThreadsParams(true));
    const reading = inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'));
    advance('102').flush({ lastReadMessageId: '102', caughtUp: true, personalRevision: '3' });
    await settle();
    old.flush(structuredClone({ threads: [{ ...wireThread, archived: true }] }));
    await settle();

    await reading;
    expect(threads.items()[0].unreadCount).toBe(0);
    await hideLists();
    const unarchiving = inbox['chatInfo'].setThreadArchived(testChat.id, rootId, false);
    peer.expect('threads.unarchive', threadParams()).flush(null);
    await unarchiving;
    const cached = inbox.threads(false).items()[0];
    expect(cached.lastReadMessageId).toBe(encodeId('102'));
    expect(cached.unreadCount).toBe(0);
    peer.expectNone('threads.list');
  });
  it('calibrates a negotiated thread once for overlapping notifications without rereading its row', async () => {
    await startThreads();
    updatedThread();
    for (let i = 0; i < 2; i++)
      events.next({
        type: ServerWsMessageType.notification,
        payload: {
          chatId: testChat.id,
          threadRootId: rootId,
          messageId: testMessage.id,
          actorUid: 2,
          notificationType: NotificationType.reaction,
        },
      });
    await settle();
    const read = readRequestFor();
    expect(threads.items()[0]).toMatchObject({ replyCount: 3, unreadCount: 2, unreadReactions: 0 });
    read.flush({
      personalRevision: '1',
      sharedRevision: '2',
      states: [wireUnreadState(topic, { unreadMessageCount: 3, hasUnreadReaction: true })],
    });
    await settle();
    expect(threads.items()[0]).toMatchObject({ replyCount: 3, unreadCount: 3, unreadReactions: 1 });
    peer.expectNone('chats.getUnreadStates');
    peer.expectNone('threads.list');
  });

  it('refreshes a mention on a deep loaded row without reading any list pages', async () => {
    await startThreads();
    const older = { ...wireThread, threadRootMessage: { ...wireThread.threadRootMessage, id: '99' } };
    const paging = threads.loadMore();
    await settle();
    peer.expect('threads.list', listThreadsParams(false, 'older')).flush({ threads: [older], nextCursor: 'tail' });
    await paging;
    await readTopic(2, null, '99');
    for (let i = 0; i < 3; i++)
      events.next({
        type: ServerWsMessageType.notification,
        payload: {
          chatId: testChat.id,
          threadRootId: encodeId('99'),
          messageId: testMessage.id,
          actorUid: 2,
          notificationType: NotificationType.mention,
        },
      });
    await settle();
    readRequestFor('99').flush({
      personalRevision: '1',
      sharedRevision: '2',
      states: [wireUnreadState({ ...topic, threadId: '99' }, { unreadMessageCount: 3, hasUnreadMention: true })],
    });
    await settle();
    expect(threads.items()).toHaveLength(2);
    expect(threads.items()[1].unreadMentions).toBe(1);
    expect(inbox['chatInfo'].threadReadState(testChat.id, rootId)).toBeDefined();
    peer.expectNone('threads.list');
  });

  it('adds a new live thread from the head without reloading deeper pages or changing the tail cursor', async () => {
    await startThreads();
    const paging = threads.loadMore();
    await settle();
    peer.expect('threads.list', listThreadsParams(false, 'older')).flush(
      structuredClone({
        threads: [{ ...wireThread, threadRootMessage: { ...wireThread.threadRootMessage, id: '99' } }],
        nextCursor: 'tail',
      }),
    );
    await paging;
    await readTopic(1, null, '99');
    messages.next({ ...testMessage, id: encodeId('203'), replyRootId: encodeId('200') });
    await settle();
    peer.expectNone('threads.list');
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: {
        chatId: testChat.id,
        threadRootId: encodeId('200'),
        replyCount: 1,
        lastReplyAt: testMessage.createdAt,
      },
    });
    (await peer.expectAsync('threads.list', listThreadsParams())).flush(
      structuredClone({
        threads: [{ ...wireThread, threadRootMessage: { ...wireThread.threadRootMessage, id: '200' } }, wireThread],
        nextCursor: 'older',
      }),
    );
    await readTopic(1, null, '200');
    expect(threads.items()).toHaveLength(3);
    peer.expectNone('threads.list');
    const more = threads.loadMore();
    await settle();
    peer.expect('threads.list', listThreadsParams(false, 'tail')).flush({ threads: [] });
    await more;
  });

  it('refreshes the loaded topic depth without shrinking to the first page', async () => {
    await startThreads();
    const olderThread = { ...wireThread, threadRootMessage: { ...wireThread.threadRootMessage, id: '99' } };
    const more = threads.loadMore();
    await settle();
    peer
      .expect('threads.list', listThreadsParams(false, 'older'))
      .flush({ threads: [olderThread], nextCursor: 'tail' });
    await more;
    await readTopic(1, null, '99');
    const refreshing = threads.refresh();
    await settle();
    peer
      .expect('threads.list', listThreadsParams())
      .flush(structuredClone({ threads: [{ ...wireThread, replyCount: 5 }], nextCursor: 'older' }));
    await settle();
    expect(threads.items()).toHaveLength(2);
    peer
      .expect('threads.list', listThreadsParams(false, 'older'))
      .flush({ threads: [olderThread], nextCursor: 'tail' });
    await refreshing;
    expect(threads.items()).toHaveLength(2);
    expect(threads.items()[0].replyCount).toBe(5);
    expect(threads.hasMore()).toBe(true);
  });

  it('patches a root summary without reloading lists and ignores unrelated chat edits', async () => {
    await startThreads();
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, id: rootId, message: 'Edited root' },
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, id: encodeId('999'), message: 'Unrelated edit' },
    });
    await settle();
    expect(threads.items()[0].threadRootMessage.message).toBe('Edited root');
    peer.verify();
  });
  it('shares a settled read result and deduplicates repeated reads', async () => {
    await startThreads();
    const reading = inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'));
    advance('102').flush({ lastReadMessageId: '102', caughtUp: true, personalRevision: '3' });
    await reading;
    expect(threads.items()[0].unreadCount).toBe(0);
    await inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'));
    peer.expectNone('chats.advanceRead');
  });

  it('keeps the newer read and subscription state after an older overlapping list finishes', async () => {
    await showThreads();
    const old = peer.expect('threads.list', listThreadsParams());
    const releaseArchive = inbox.threads(true).activate();
    await settle();
    peer.expect('threads.list', listThreadsParams(true)).flush(
      structuredClone({
        threads: [{ ...wireThread, archived: true, lastReadMessageId: '102', unreadCount: 1 }],
      }),
    );
    await readTopic(1, '102');
    old.flush(structuredClone({ threads: [wireThread] }));
    await settle();
    expect(inbox['chatInfo'].threadReadState(testChat.id, rootId)?.lastReadMessageId).toBe(encodeId('102'));
    expect(inbox.threads(true).items()[0].unreadCount).toBe(1);
    expect(threads.items()).toEqual([]);
    releaseArchive();
  });

  it('calibrates an unlisted thread after reading, independent of the later list snapshot', async () => {
    const reading = inbox['chatInfo'].markThreadRead(testChat.id, rootId, encodeId('102'));
    advance('102').flush({ lastReadMessageId: '102', caughtUp: true, personalRevision: '3' });
    await readTopic(1, '102', '100', '3');
    await reading;
    await showThreads();
    peer
      .expect('threads.list', listThreadsParams())
      .flush(structuredClone({ threads: [{ ...wireThread, lastReadMessageId: '101', unreadCount: 2 }] }));
    await settle();
    expect(threads.items()[0].unreadCount).toBe(1);
  });
  it('preserves an independent mute through archive and unarchive and rolls back a failed unmute', async () => {
    await startThreads();
    const store = inbox['chatInfo'];
    const mute = store.setThreadMuted(testChat.id, rootId, true);
    expect(threads.items()[0]).toMatchObject({ archived: false, muted: true, unreadCount: 2 });
    peer.expect('threads.setMuted', threadParams({ muted: true })).flush(null);
    await mute;
    const archive = store.setThreadArchived(testChat.id, rootId, true);
    peer.expect('threads.archive', threadParams()).flush(null);
    await archive;
    expect(threads.items()).toEqual([]);
    const restore = store.setThreadArchived(testChat.id, rootId, false);
    peer.expect('threads.unarchive', threadParams()).flush(null);
    await restore;
    const unmute = store.setThreadMuted(testChat.id, rootId, false);
    expect(threads.items()[0].muted).toBe(false);
    const failed = expect(unmute).rejects.toBeDefined();
    peer.expect('threads.setMuted', threadParams({ muted: false })).error(RpcErrorCode.Internal);
    await failed;
    expect(threads.items()[0]).toMatchObject({ archived: false, muted: true, unreadCount: 2 });
  });

  it.each([
    { muted: false, archived: false },
    { muted: false, archived: true },
    { muted: true, archived: false },
    { muted: true, archived: true },
  ])('serializes overlapping mute and archive writes and keeps only successes %j', async ({ muted, archived }) => {
    await startThreads();
    const store = inbox['chatInfo'];
    const mute = store.setThreadMuted(testChat.id, rootId, true);
    const archive = store.setThreadArchived(testChat.id, rootId, true);
    const results = Promise.allSettled([mute, archive]);
    expect(store.subscription(testChat.id, rootId)).toEqual({ subscribed: true, muted: true, archived: true });
    expect(store.confirmedSubscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      muted: false,
      archived: false,
    });
    peer.expectNone('threads.archive');
    const first = peer.expect('threads.setMuted', threadParams({ muted: true }));
    if (muted) first.flush(null);
    else first.error(RpcErrorCode.Unavailable);
    const second = await peer.expectAsync('threads.archive', threadParams());
    expect(store.subscription(testChat.id, rootId)).toEqual({ subscribed: true, muted, archived: true });
    expect(store.confirmedSubscription(testChat.id, rootId)).toEqual({ subscribed: true, muted, archived: false });
    if (archived) second.flush(null);
    else second.error(RpcErrorCode.Unavailable);
    expect((await results).map((result) => result.status)).toEqual([
      muted ? 'fulfilled' : 'rejected',
      archived ? 'fulfilled' : 'rejected',
    ]);
    expect(store.confirmedSubscription(testChat.id, rootId)).toEqual({ subscribed: true, muted, archived });
    expect(store.subscription(testChat.id, rootId)).toEqual({ subscribed: true, muted, archived });
    expect(threads.items()).toHaveLength(archived ? 0 : 1);
    peer.expectNone('threads.getSubscriptionStatus');
  });

  it('sends writes to other topics immediately and discards queued work on an account change', async () => {
    await startThreads();
    const store = inbox['chatInfo'];
    const other = encodeId('200');
    const results = Promise.allSettled([
      store.setThreadMuted(testChat.id, rootId, true),
      store.setThreadArchived(testChat.id, rootId, true),
      store.setThreadMuted(testChat.id, other, true),
    ]);
    const first = peer.expect('threads.setMuted', threadParams({ muted: true }));
    const parallel = peer.expect('threads.setMuted', threadParams({ threadRootId: '200', muted: true }));
    peer.expectNone('threads.archive');
    TestBed.inject(SessionStore).user.set({ ...testUser, uid: testUser.uid + 1 });
    first.flush(null);
    parallel.flush(null);
    await results;
    peer.expectNone('threads.archive');
    expect(store.cachedSubscription(testChat.id, rootId)).toBeUndefined();
  });

  it('preserves newer server state across failures in the same thread queue', async () => {
    await startThreads();
    const store = inbox['chatInfo'];
    const results = Promise.allSettled([
      store.setThreadMuted(testChat.id, rootId, true),
      store.setThreadArchived(testChat.id, rootId, true),
    ]);
    const status = { subscribed: true, muted: true, archived: false };
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: { chatId: testChat.id, threadRootId: rootId, status },
    });
    peer.expect('threads.setMuted', threadParams({ muted: true })).error(RpcErrorCode.Unavailable);
    (await peer.expectAsync('threads.archive', threadParams())).error(RpcErrorCode.Unavailable);
    await results;
    expect(store.subscription(testChat.id, rootId)).toEqual(status);
    expect(threads.items()[0]).toMatchObject({ muted: true, archived: false });
  });

  it.each([true, false])(
    'keeps an archived row when a list read overlaps queued writes (page arrives first: %s)',
    async (pageFirst) => {
      await startThreads({ ...wireThread, lastReply: { ...wireMessage, id: '102', mentions: [] } });
      const store = scope.get(ChatStore);
      const mute = store.setThreadMuted(testChat.id, rootId, true);
      const archive = store.setThreadArchived(testChat.id, rootId, true);
      const notify = (archived: boolean) =>
        events.next({
          type: ServerWsMessageType.threadMembershipChanged,
          payload: { chatId: testChat.id, threadRootId: rootId, status: { subscribed: true, muted: true, archived } },
        });
      notify(false);
      await showThreads(true);
      const older = peer.expect('threads.list', listThreadsParams(true));
      peer.expect('threads.setMuted', threadParams({ muted: true })).flush(null);
      await mute;
      const archiving = await peer.expectAsync('threads.archive', threadParams());
      if (pageFirst) {
        older.flush({ threads: [] });
        await settle();
      }
      notify(true);
      archiving.flush(null);
      await archive;
      if (!pageFirst) older.flush({ threads: [] });
      await settle();
      expect(threads.items().map((row) => row.threadRootMessage.id)).toEqual([rootId]);
      expect(inbox.threads(false).items()).toEqual([]);
      peer.expectNone('threads.list');
    },
  );

  it('rechecks a single-row read started before a topic moved into the archive', async () => {
    await startThreads({ ...wireThread, lastReply: wireMessage });
    await showThreads(true);
    peer.expect('threads.list', listThreadsParams(true)).flush({ threads: [] });
    await settle();
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, replyRootId: rootId, isDeleted: true, message: undefined, attachments: [] },
    });
    const params = listThreadsParams(true, undefined, decodeId(rootId));
    const older = await peer.expectAsync('threads.list', params);
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: {
        chatId: testChat.id,
        threadRootId: rootId,
        status: { subscribed: true, muted: false, archived: true },
      },
    });
    older.flush({ threads: [] });
    (await peer.expectAsync('threads.list', params)).flush({
      threads: [{ ...wireThread, archived: true, lastReply: { ...wireMessage, id: '101' } }],
    });
    await readTopic(1);
    expect(threads.items()[0]).toMatchObject({ archived: true, unreadCount: 1, lastReply: { id: encodeId('101') } });
  });

  it('keeps the refreshed mute preference when a write from a stale row fails during reconnect', async () => {
    await startThreads();
    const store = scope.get(ChatStore);
    resync.next(ResyncReason.Connected);
    await settle();
    peer.expect('users.getNotificationSettings').flush(testUser);
    const list = peer.expect('threads.list', listThreadsParams());
    const read = store.loadSubscription(testChat.id, rootId);
    const status = peer.expect('threads.getSubscriptionStatus', threadParams());
    expect(threads.items()[0].muted).toBe(false);
    const failed = expect(store.setThreadMuted(testChat.id, rootId, true)).rejects.toBeDefined();
    const write = peer.expect('threads.setMuted', threadParams({ muted: true }));
    expect(threads.items()[0].muted).toBe(true);
    const saved = { subscribed: true, archived: false, muted: true };
    list.flush({ threads: [{ ...wireThread, muted: true }] });
    status.flush(saved);
    await read;
    await readTopic();
    write.error(RpcErrorCode.Unavailable);
    await failed;
    expect(store.subscription(testChat.id, rootId)).toEqual(saved);
    expect(threads.items()[0].muted).toBe(true);
    peer.expectNone('threads.getSubscriptionStatus');
  });

  it('keeps a newer mute event over a late thread list response', async () => {
    await startThreads();
    const loading = threads.loadMore();
    await settle();
    const older = peer.expect('threads.list', listThreadsParams(false, 'older'));
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: {
        chatId: testChat.id,
        threadRootId: rootId,
        status: { subscribed: true, archived: false, muted: true },
      },
    });
    older.flush(structuredClone({ threads: [wireThread] }));
    await loading;
    expect(threads.items()[0]).toMatchObject({ archived: false, muted: true, unreadCount: 2 });
    peer.expectNone('threads.getSubscriptionStatus');
  });

  it('rolls back a failed optimistic thread archive without changing subscription', async () => {
    const loading = inbox['chatInfo'].loadSubscription(testChat.id, rootId);
    peer
      .expect('threads.getSubscriptionStatus', threadParams())
      .flush({ subscribed: true, archived: false, muted: false });
    await loading;
    const operation = inbox['chatInfo'].setThreadArchived(testChat.id, rootId, true);
    const failed = expect(operation).rejects.toBeDefined();
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      archived: true,
      muted: false,
    });
    peer.expect('threads.archive', threadParams()).error(RpcErrorCode.Internal);
    await failed;
    expect(inbox['chatInfo'].subscription(testChat.id, rootId)).toEqual({
      subscribed: true,
      archived: false,
      muted: false,
    });
  });
});
