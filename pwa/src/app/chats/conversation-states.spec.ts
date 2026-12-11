import { DestroyRef, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  ServerWsMessageType,
  type ConversationState,
  type MeResponse,
  type ServerWsMessage,
} from '../../generated/models';
import { Connection } from '../api/connection';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage } from '../api/testing';
import { SessionStore } from '../session/session-store';
import { ChatListStore } from './chat-list-store';
import { ChatStore } from './chat-store';
import { conversationStates } from './conversation-states';

describe('explicit conversation state watches', () => {
  const watch = vi.fn<Connection['watchConversationStates']>();
  const user = signal<MeResponse | undefined>(testUser);
  const connected = signal(true);
  let events: Subject<ServerWsMessage>;
  let peer: RpcTestPeer;
  const row = (count = 1): ConversationState => ({
    chatId: testChat.id,
    accessible: true,
    unreadCount: count,
    unreadMentions: 0,
    unreadReactions: 0,
  });
  const requestId = () => watch.mock.calls.at(-1)![0];
  const publish = (states = [row()], full = true, id = requestId()) =>
    events.next({ type: ServerWsMessageType.conversationStates, payload: { requestId: id, full, states } });
  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    TestBed.tick();
  };
  beforeEach(() => {
    watch.mockReset();
    user.set(testUser);
    connected.set(true);
    events = new Subject();
    TestBed.configureTestingModule({
      providers: [
        ...provideRpcTesting(),
        {
          provide: Connection,
          useValue: { ...mockRealtime({ events$: events, connected }), watchConversationStates: watch },
        },
        {
          provide: SessionStore,
          useValue: {
            requireChatSettings: SessionStore.prototype.requireChatSettings,
            acceptChatSettings: SessionStore.prototype.acceptChatSettings,
            user,
          },
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => {
    peer.verify();
    vi.useRealTimers();
  });

  it('shares duplicate scopes, rejects old subscriptions, and restores a full snapshot after reconnect', () => {
    const accept = vi.fn();
    const state = TestBed.runInInjectionContext(() =>
      conversationStates(TestBed.inject(Connection), TestBed.inject(SessionStore), TestBed.inject(DestroyRef), accept),
    );
    const leave = state.watch([{ chatId: testChat.id }]);
    TestBed.tick();
    const first = requestId();
    const duplicate = state.watch([{ chatId: testChat.id }]);
    TestBed.tick();
    expect(watch).toHaveBeenCalledOnce();
    publish();
    expect(state.ready(row())).toBe(true);
    connected.set(false);
    TestBed.tick();
    expect(state.ready(row())).toBe(false);
    connected.set(true);
    TestBed.tick();
    publish([row(9)], false, first);
    publish([row(9)], false);
    expect(accept).toHaveBeenCalledOnce();
    publish([row(0)]);
    expect(accept).toHaveBeenLastCalledWith([row(0)]);
    user.set({ ...testUser, uid: 2 });
    TestBed.tick();
    publish([row(7)], true, first);
    expect(accept).toHaveBeenCalledTimes(2);
    leave();
    duplicate();
    TestBed.tick();
    expect(watch.mock.calls.at(-1)![1]).toEqual([]);
  });

  it('requires a full snapshot again after a watch failure and ignores obsolete errors', () => {
    const accept = vi.fn();
    const state = TestBed.runInInjectionContext(() =>
      conversationStates(TestBed.inject(Connection), TestBed.inject(SessionStore), TestBed.inject(DestroyRef), accept),
    );
    state.watch([{ chatId: testChat.id }]);
    TestBed.tick();
    publish();
    const failed = watch.mock.calls.at(-1)![2]!;
    failed(new Error('unavailable'));
    expect(state.ready(row())).toBe(false);
    publish([row(2)], false);
    expect(accept).toHaveBeenCalledOnce();
    publish([row(3)]);
    expect(state.ready(row())).toBe(true);
    expect(accept).toHaveBeenLastCalledWith([row(3)]);
    state.refresh();
    publish([row(4)]);
    failed(new Error('obsolete'));
    expect(state.ready(row())).toBe(true);
  });

  it('limits the shared scope set and leaves overflow eligible for a direct RPC read', () => {
    const state = TestBed.runInInjectionContext(() =>
      conversationStates(TestBed.inject(Connection), TestBed.inject(SessionStore), TestBed.inject(DestroyRef), vi.fn()),
    );
    state.watch(Array.from({ length: 513 }, (_, i) => ({ chatId: encodeId(String(i + 1)) })));
    TestBed.tick();
    expect(watch.mock.calls.at(-1)![1]).toHaveLength(512);
  });

  it('updates a loaded row from WS without a per-message unread RPC and removes revoked membership', async () => {
    const lists = TestBed.inject(ChatListStore);
    const query = lists.chats(false);
    query.activate();
    peer
      .expect('chats.list', { limit: 50 })
      .flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await settle();
    publish([row(2)]);
    events.next({
      type: ServerWsMessageType.message,
      payload: { ...testMessage, sender: { ...testMessage.sender, uid: 2 } },
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    peer.expectNone('chats.getUnreadCount');
    publish([row(3)], false);
    expect(query.items()[0].unreadCount).toBe(3);
    const refreshing = query.refresh();
    const delayed = peer.expect('chats.list', { limit: 50 });
    publish([{ ...row(0), accessible: false }], false);
    expect(query.items()).toEqual([]);
    delayed.flush(structuredClone({ chatSettings: { showMembershipMessages: true }, chats: [wireChat] }));
    await refreshing;
    expect(query.items()).toEqual([]);
  });

  it.each(['timeout', 'RPC error', 'snapshot error'])(
    'coalesces and limits live fallback reads after a watch %s',
    async (failure) => {
      vi.useFakeTimers();
      const store = TestBed.inject(ChatStore);
      store.watchReadStates([{ chatId: testChat.id }]);
      TestBed.tick();
      const keys = new Set([testChat.id]);
      store.acceptChats([testChat], store.snapshot());
      const previous = store.unreadCount(testChat.id);
      store.invalidateReads(keys);

      const first = store.scheduleReadState(testChat.id);
      expect(store.scheduleReadState(testChat.id)).toBe(first);
      await vi.advanceTimersByTimeAsync(100);
      peer.expectNone('chats.getUnreadCount');
      if (failure === 'timeout') {
        await vi.advanceTimersByTimeAsync(59_899);
        peer.expectNone('chats.getUnreadCount');
        await vi.advanceTimersByTimeAsync(1);
      } else if (failure === 'RPC error') {
        watch.mock.calls.at(-1)![2]!(new Error('unavailable'));
      } else {
        events.next({ type: ServerWsMessageType.conversationStatesError, payload: { requestId: requestId() } });
      }
      await settle();
      const fallback = peer.expect('chats.getUnreadCount', { chatId: wireChat.id });
      store.invalidateReads(keys);
      fallback.flush({ unreadCount: 10, unreadMentions: 0, unreadReactions: 0 });
      await first;
      expect(store.unreadCount(testChat.id)).toBe(previous);

      await vi.advanceTimersByTimeAsync(59_899);
      const moreArrivals = store.scheduleReadState(testChat.id);
      await vi.advanceTimersByTimeAsync(100);
      await moreArrivals;
      peer.expectNone('chats.getUnreadCount');

      publish([row(11)]);
      expect((await store.scheduleReadState(testChat.id))?.unreadCount).toBe(11);
      peer.expectNone('chats.getUnreadCount');
    },
  );

  it('reuses watched thread counters after message invalidation without fetching read-state', async () => {
    const store = TestBed.inject(ChatStore);
    const threadId = encodeId('100');
    store.watchReadStates([{ chatId: testChat.id, threadId }]);
    TestBed.tick();
    publish([{ ...row(4), threadId }]);
    store.invalidateThreadReads([threadId]);
    expect((await store.getThreadReadState(testChat.id, threadId)).unreadCount).toBe(4);
    peer.expectNone('threads.getReadState');
  });

  it('uses a new watch barrier after local reads so a late snapshot cannot undo them', async () => {
    vi.useFakeTimers();
    const store = TestBed.inject(ChatStore);
    store.watchReadStates([{ chatId: testChat.id }]);
    TestBed.tick();
    publish([row(3)]);
    const old = requestId();
    const reading = store.markRead(testChat.id, testMessage.id);
    await vi.advanceTimersByTimeAsync(1000);
    peer.expect('chats.markAsRead', { chatId: wireChat.id, messageId: wireMessage.id }).flush({
      lastReadMessageId: wireMessage.id,
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    });
    await reading;
    expect(requestId()).not.toBe(old);
    publish([row(3)], false, old);
    expect(store.unreadCount(testChat.id)).toBe(0);
    publish([{ ...row(0), lastReadMessageId: testMessage.id }]);
    peer.expectNone('chats.getUnreadCount');
  });
});

it('reinstalls the watched scopes when the socket is replaced between render passes', () => {
  vi.useFakeTimers();
  TestBed.configureTestingModule({
    providers: [...provideRpcTesting(), { provide: SessionStore, useValue: { user: signal(testUser) } }],
  });
  const peer = TestBed.inject(RpcTestPeer);
  try {
    peer.authenticate();
    const connection = TestBed.inject(Connection);
    const states = TestBed.runInInjectionContext(() =>
      conversationStates(connection, TestBed.inject(SessionStore), TestBed.inject(DestroyRef), vi.fn()),
    );
    states.watch([{ chatId: testChat.id }]);
    TestBed.tick();
    const first = peer.expect('conversations.watchStates');
    first.flush(null);
    peer.disconnect();
    vi.advanceTimersByTime(1_200);
    peer.open();
    peer
      .expect('session.open')
      .flush({ protocolVersion: 1, authenticated: true, uid: testUser.uid, clientId: 'fixture-client' });
    TestBed.tick();
    const restored = peer.expect('conversations.watchStates');
    expect(restored.params!['requestId']).not.toEqual(first.params!['requestId']);
    expect(restored.params!['conversations']).toEqual(first.params!['conversations']);
    restored.flush(null);
    peer.verify();
  } finally {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  }
});
