import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { ServerWsMessageType, type ServerWsMessage } from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireUnreadState } from '../api/testing';
import { SessionStore } from '../session/session-store';
import { ChatListStore } from './chat-list-store';
import { ChatStore } from './chat-store';

describe('selected conversation states', () => {
  const main = { chatId: wireChat.id };
  const scope = { chatId: testChat.id };
  const user = signal(testUser);
  const connected = signal(true);
  let events: Subject<ServerWsMessage>;
  let resync: Subject<ResyncReason>;
  let peer: RpcTestPeer;
  let store: ChatStore;

  beforeEach(() => {
    user.set(testUser);
    connected.set(true);
    events = new Subject();
    resync = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: Connection, useValue: mockRealtime({ events$: events, resync$: resync, connected }) },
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
    store = TestBed.inject(ChatStore);
  });

  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });

  function conversations(states: ReturnType<typeof wireUnreadState>[]) {
    return { sharedRevision: '1', personalRevision: '1', states };
  }

  it('shares duplicate scopes, keeps the displayed count across reconnect, and rejects an old reply', async () => {
    const stop = store.watchReadStates([scope]);
    const duplicate = store.watchReadStates([scope]);
    TestBed.tick();
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [main] })).flush(
      conversations([wireUnreadState(main, { unreadMessageCount: 2 })]),
    );
    stop();
    store.unreadSync.invalidate(scope);
    const old = await peer.expectAsync('chats.getUnreadStates', { conversations: [main] });

    connected.set(false);
    TestBed.tick();
    expect(store.unreadCount(testChat.id)).toBe(2);
    expect(store.cachedReadState(testChat.id)).toBeUndefined();
    connected.set(true);
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush({});
    const current = await peer.expectAsync('chats.getUnreadStates', { conversations: [main] });
    old.flush(conversations([wireUnreadState(main, { unreadMessageCount: 99 })]));
    expect(store.unreadCount(testChat.id)).toBe(2);
    current.flush(conversations([wireUnreadState(main)]));
    expect(store.unreadCount(testChat.id)).toBe(0);
    duplicate();
    TestBed.tick();
    peer.expectNone('chats.getUnreadStates');
  });

  it('keeps a visible row current without reading on every new message and removes it when access is lost', async () => {
    const query = TestBed.inject(ChatListStore).chats(false);
    query.activate();
    const list = { chatSettings: { showMembershipMessages: true }, chats: [wireChat] };
    peer.expect('chats.list', { limit: 50 }).flush(list);
    await Promise.resolve();
    TestBed.tick();
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [main] })).flush(
      conversations([wireUnreadState(main, { unreadMessageCount: 2 })]),
    );
    events.next({
      type: ServerWsMessageType.message,
      payload: { ...testMessage, sender: { ...testMessage.sender, uid: 2 } },
    });
    await Promise.resolve();
    expect(query.items()[0].unreadCount).toBe(3);
    peer.expectNone('chats.getUnreadStates');
    query.refresh();
    const held = peer.expect('chats.list', { limit: 50 });
    store.unreadSync.invalidate(scope);
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [main] })).flush(conversations([]));
    expect(query.items()).toEqual([]);
    held.flush(list);
    await Promise.resolve();
    expect(query.items()).toEqual([]);
  });

  it('limits the union of watched scopes while allowing a direct selection outside it', async () => {
    const refs = Array.from({ length: 513 }, (_, i) => ({ chatId: encodeId(String(i + 1000)) }));
    const stop = store.watchReadStates(refs);
    TestBed.tick();
    for (let start = 0; start < 512; start += 100) {
      const scopes = refs
        .slice(start, Math.min(start + 100, 512))
        .map((_, i) => ({ chatId: String(1000 + start + i) }));
      (await peer.expectAsync('chats.getUnreadStates', { conversations: scopes })).flush(
        conversations(scopes.map((scope) => wireUnreadState(scope))),
      );
    }
    await Promise.resolve();
    peer.expectNone('chats.getUnreadStates');
    const extra = { chatId: '1512' };
    const result = store.getReadState(refs.at(-1)!.chatId);
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [extra] })).flush(
      conversations([wireUnreadState(extra, { unreadMessageCount: 4 })]),
    );
    await expect(result).resolves.toMatchObject({ unreadCount: 4 });
    stop();
  });

  it('reinstalls selection when the real socket is replaced between Angular render passes', async () => {
    TestBed.resetTestingModule();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      TestBed.configureTestingModule({
        providers: [provideRpcTesting(), { provide: SessionStore, useValue: { user } }],
      });
      peer = TestBed.inject(RpcTestPeer);
      peer.authenticate();
      store = TestBed.inject(ChatStore);
      store.watchReadStates([scope]);
      TestBed.tick();
      await Promise.resolve();
      peer.expect('chats.getUnreadStates', { conversations: [main] }).flush(conversations([wireUnreadState(main)]));
      peer.disconnect();
      vi.advanceTimersByTime(1200);
      peer.open();
      peer.expect('session.open').flush({
        protocolVersion: 1,
        authenticated: true,
        uid: testUser.uid,
        clientId: 'fixture-client',
        unreadSync: 1,
      });
      peer.expect('users.getNotificationSettings').flush({});
      await Promise.resolve();
      peer
        .expect('chats.getUnreadStates', { conversations: [main] })
        .flush(conversations([wireUnreadState(main, { unreadMessageCount: 3 })]));
      expect(store.unreadCount(testChat.id)).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
