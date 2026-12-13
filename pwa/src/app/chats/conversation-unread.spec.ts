import { effect, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import {
  ServerWsMessageType,
  UnreadCategory,
  type UnreadCollection,
  type MeResponse,
  type ServerWsMessage,
} from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
import { RpcErrorCode } from '../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../api/rpc-testing';
import { mockRealtime, testMessage, testUser, wireChat, wireUnreadState } from '../api/testing';
import { SessionStore } from '../session/session-store';
import { conversationView } from './conversation-views';
import { ChatListStore } from './chat-list-store';
import { ListTab } from './list-tabs';

const selection = (tab: ListTab, archived = false) => ({ tab, archived, requestHistory: false });

describe('account unread snapshots', () => {
  const user = signal<MeResponse | undefined>(testUser);
  const connected = signal(true);
  const unreadSync = signal(true);
  let events: Subject<ServerWsMessage>;
  let resync: Subject<ResyncReason>;
  let store: ChatListStore;
  let peer: RpcTestPeer;
  let release: (() => void) | undefined;

  const groups: UnreadCollection = {
    category: UnreadCategory.group,
    archived: false,
    muted: false,
    unreadMessageCount: 5,
    unreadConversationCount: 1,
    badgeConversationCount: 1,
    hasUnreadMention: false,
    hasUnreadReaction: false,
  };
  const dm = { ...groups, category: UnreadCategory.dm, unreadMessageCount: 2, hasUnreadReaction: true };
  const revisions = { sharedRevision: '1', personalRevision: '1' };

  async function settle() {
    TestBed.tick();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }

  beforeEach(() => {
    user.set(testUser);
    connected.set(true);
    unreadSync.set(true);
    events = new Subject();
    resync = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        {
          provide: Connection,
          useValue: mockRealtime({ connected, unreadSync, events$: events, resync$: resync }),
        },
        { provide: SessionStore, useValue: { user } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    store = TestBed.inject(ChatListStore);
    release = undefined;
  });

  afterEach(() => {
    release?.();
    peer.verify();
    TestBed.resetTestingModule();
  });

  it('projects the first page before completion and changes the app badge unit without reading again', async () => {
    release = store.viewUnread.activate();
    const releaseBadge = store.unread.activate();
    const reported = [
      groups,
      dm,
      { ...groups, muted: true, unreadMessageCount: 4, hasUnreadMention: true },
      { ...dm, archived: true, muted: true, unreadMessageCount: 8, badgeConversationCount: 0 },
      {
        ...groups,
        category: UnreadCategory.thread,
        unreadMessageCount: 0,
        unreadConversationCount: 0,
        hasUnreadMention: true,
        hasUnreadReaction: true,
      },
      {
        ...groups,
        category: UnreadCategory.thread,
        archived: true,
        muted: true,
        unreadMessageCount: 4,
        badgeConversationCount: 0,
        hasUnreadMention: true,
      },
    ];
    const contributions = reported.map(({ unreadConversationCount: _count, ...state }, i) => ({
      ...state,
      chatId: String(20 + i),
      ...(state.category === UnreadCategory.thread ? { threadId: String(100 + i), subscribed: true } : {}),
      lastReadMessageId: null,
      reactionsReadAt: null,
    }));
    await settle();
    peer.expect('chats.getUnreadSnapshot').flush({
      ...revisions,
      complete: false,
      nextAfter: { chatId: contributions[0].chatId },
      contributions: [contributions[0]],
      collections: reported,
    });
    await settle();
    const next = peer.expect('chats.getUnreadSnapshot');
    expect(next.params).toMatchObject({ after: { chatId: contributions[0].chatId } });
    expect(store.tabBadges(false)).toEqual({
      messages: { count: 2, mention: false },
      groups: { count: 1, mention: false },
      friends: { count: 1, mention: false },
      threads: { count: 0, mention: true },
    });
    expect(store.tabBadges(true).messages).toEqual({ count: 2, mention: true });
    const archive = selection(ListTab.Messages, true);
    expect(store.summary(conversationView(archive, false))?.unreadMessageCount).toBe(8);
    expect(store.summary(conversationView(archive, true))?.unreadMessageCount).toBe(12);
    expect(store.unread.value()?.unreadCount).toBe(4);
    user.set({ ...testUser, showUnreadMessageCount: true });
    expect(store.unread.value()?.unreadCount).toBe(7);
    expect(store.tabBadges(true).messages).toEqual({ count: 2, mention: true });
    peer.expectNone('conversations.watchUnread');
    next.flush({
      ...revisions,
      sharedRevision: '2',
      complete: true,
      contributions: [{ ...contributions[1], unreadMessageCount: 3 }, ...contributions.slice(2)],
    });
    await settle();
    expect(store.unread.value()?.unreadCount).toBe(8);
    releaseBadge();
    release();
    release = store.viewUnread.activate();
    await settle();
    expect(store.unread.value()?.unreadCount).toBe(8);
    peer.expectNone('chats.getUnreadSnapshot');
  });

  it('keeps a single unread snapshot active when only the app badge effect consumes it', async () => {
    TestBed.runInInjectionContext(() => effect((onCleanup) => onCleanup(store.unread.activate())));
    await settle();
    peer.expect('chats.getUnreadSnapshot').flush({
      ...revisions,
      complete: true,
      collections: [groups],
      contributions: [wireUnreadState({ chatId: wireChat.id }, { unreadMessageCount: 1 })],
    });
    await settle();
    expect(store.unread.value()?.unreadCount).toBe(1);
    events.next({
      type: ServerWsMessageType.conversationReadStateChanged,
      payload: {
        change: {
          kind: 'advanced',
          chatId: testMessage.chatId,
          lastReadMessageId: testMessage.id,
          personalRevision: '2',
          caughtUp: true,
        },
      },
    });
    await settle();
    expect(store.unread.value()?.unreadCount).toBe(0);
    peer.expectNone('chats.getUnreadSnapshot');
  });

  it('retains account counts during manual refresh, failure and reconnect, but not across accounts', async () => {
    release = store.viewUnread.activate();
    await settle();
    peer.expect('chats.getUnreadSnapshot').flush({
      ...revisions,
      complete: true,
      collections: [groups],
      contributions: [{ ...groups, chatId: '32', lastReadMessageId: null, reactionsReadAt: null }],
    });
    await settle();
    const count = () => store.unread.value()?.unreadCount;
    expect(count()).toBe(1);
    store.viewUnread.refresh();
    await settle();
    const failed = peer.expect('chats.getUnreadSnapshot');
    expect(store.viewUnread.loading()).toBe(false);
    expect(count()).toBe(1);
    failed.error(RpcErrorCode.Internal);
    await settle();
    expect(store.viewUnread.error()).toBe(true);
    expect(count()).toBe(1);
    connected.set(false);
    unreadSync.set(false);
    await settle();
    expect(count()).toBe(1);
    connected.set(true);
    unreadSync.set(true);
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush({
      muteGroupChatsByDefault: true,
      muteDirectChatsByDefault: false,
    });
    await settle();
    const old = peer.expect('chats.getUnreadSnapshot');
    expect(count()).toBe(1);
    user.set({ ...testUser, uid: 2 });
    expect(count()).toBeUndefined();
    await settle();
    const current = peer.expect('chats.getUnreadSnapshot');
    old.flush({
      ...revisions,
      complete: true,
      collections: [groups],
      contributions: [{ ...groups, chatId: '32', lastReadMessageId: null, reactionsReadAt: null }],
    });
    await settle();
    expect(count()).toBeUndefined();
    current.flush({ ...revisions, complete: true, collections: [], contributions: [] });
    await settle();
    expect(count()).toBe(0);
    expect(store.viewUnread.error()).toBe(false);
    peer.expectNone('conversations.watchUnread');
  });

  it('retains known counts and reports an error after a reconnect without confirmation', async () => {
    release = store.viewUnread.activate();
    await settle();
    peer.expect('chats.getUnreadSnapshot').flush({
      ...revisions,
      complete: true,
      collections: [groups],
      contributions: [{ ...groups, chatId: '32', lastReadMessageId: null, reactionsReadAt: null }],
    });
    await settle();
    expect(store.unread.value()?.unreadCount).toBe(1);
    connected.set(false);
    unreadSync.set(false);
    await settle();
    connected.set(true);
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush({
      muteGroupChatsByDefault: true,
      muteDirectChatsByDefault: false,
    });
    await settle();
    expect(store.unread.value()?.unreadCount).toBe(1);
    expect(store.viewUnread.error()).toBe(true);
    expect(store.viewUnread.loading()).toBe(false);
    peer.expectNone('conversations.watchUnread');
    peer.expectNone('conversations.watchStates');
    peer.expectNone('chats.getUnreadSnapshot');
  });
});
