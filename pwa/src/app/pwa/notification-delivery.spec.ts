import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { SwPush } from '@angular/service-worker';
import { ModalController } from '@ionic/angular';
import { TranslocoService } from '@jsverse/transloco';
import { BehaviorSubject, Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  GroupKind,
  MessageType,
  ServerWsMessageType,
  type ServerWsMessage,
  type ThreadSubscriptionStatusResponse,
} from '../../generated/models';
import { Connection } from '../api/connection';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { decodeId, encodeId, type SnowflakeID } from '../api/snowflake-id';
import { testChat, testMessage, testUser } from '../api/testing';
import { BlockedGroupMessages } from '../chats/blocked-group-messages';
import { ChatListStore } from '../chats/chat-list-store';
import { ChatStore, type ChatInfo } from '../chats/chat-store';
import { ListTab } from '../chats/list-tabs';
import { ConversationNavigation } from '../conversations/conversation-navigation';
import { MessageSync } from '../messages/message-sync';
import { SessionStore } from '../session/session-store';
import { Preferences } from '../settings/preferences';
import { PushNotifications } from './push-notifications';

@Component({ template: '' })
class EmptyPage {}

const incoming = { ...testMessage, sender: { uid: 2, name: '朋友', gender: 0 } };
const chatPath = '/chats/chat/' + decodeId(testChat.id);

describe('online notifications', () => {
  let originalTitle: string;
  let service: PushNotifications;
  let router: Router;
  let events: Subject<ServerWsMessage>;
  let reads: Subject<{ chatId: SnowflakeID; threadId?: SnowflakeID; readThrough?: SnowflakeID }>;
  let clicks: Subject<{ notification: { data: object } }>;
  let state: { archived?: boolean; mutedUntil?: string; muteOverride?: boolean };
  let subscription: ThreadSubscriptionStatusResponse;
  let peer: RpcTestPeer;
  const commands: {
    type: string;
    suppress?: boolean;
    payload?: { title: string; body: string; data: object };
    readThrough?: string;
  }[] = [];
  const user = signal<typeof testUser | undefined>(testUser);
  const total = signal<{ unreadCount: number; archivedUnreadCount: number } | undefined>(undefined);
  const tabBadges = signal({
    messages: { count: 0, mention: false },
    groups: { count: 0, mention: false },
    friends: { count: 0, mention: false },
    threads: { count: 0, mention: false },
  });
  const chatUnread = signal(0);
  const chatMentions = signal(0);
  const unreadCount = vi.fn(() => chatUnread());
  const unreadMentions = vi.fn(() => chatMentions());
  const watchReadStates = vi.fn(() => vi.fn());
  const release = vi.fn();
  const unread = { value: total, activate: vi.fn(() => release) };
  const badges = { setAppBadge: vi.fn(), clearAppBadge: vi.fn() };
  const modals = { getTop: vi.fn(), dismiss: vi.fn() };
  const canNotify = vi.fn((_chatId: SnowflakeID) => true);
  const settle = () => vi.advanceTimersByTimeAsync(200);

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    window.localStorage.setItem('chahua.notifications.enabled', 'true');
    commands.length = 0;
    state = { archived: false, muteOverride: false };
    subscription = { subscribed: true, archived: false, muted: false };
    canNotify.mockReset().mockReturnValue(true);
    events = new Subject();
    reads = new Subject();
    clicks = new Subject();
    user.set(testUser);
    total.set({ unreadCount: 7, archivedUnreadCount: 900 });
    tabBadges.set({
      messages: { count: 0, mention: false },
      groups: { count: 0, mention: false },
      friends: { count: 0, mention: false },
      threads: { count: 0, mention: false },
    });
    chatUnread.set(0);
    chatMentions.set(0);
    unreadCount.mockClear();
    unreadMentions.mockClear();
    watchReadStates.mockClear().mockReturnValue(vi.fn());
    unread.activate.mockClear();
    release.mockClear();
    badges.setAppBadge.mockReset().mockResolvedValue(undefined);
    badges.clearAppBadge.mockReset().mockResolvedValue(undefined);
    modals.getTop.mockReset().mockResolvedValue(undefined);
    modals.dismiss.mockReset().mockResolvedValue(true);
    vi.stubGlobal('Notification', { permission: 'granted' });
    vi.stubGlobal('PushManager', class {});
    const workerEvents = new EventTarget();
    vi.stubGlobal('navigator', {
      ...badges,
      serviceWorker: {
        addEventListener: workerEvents.addEventListener.bind(workerEvents),
        removeEventListener: workerEvents.removeEventListener.bind(workerEvents),
        dispatchEvent: workerEvents.dispatchEvent.bind(workerEvents),
        getRegistration: async () => ({
          active: {
            postMessage: (data: (typeof commands)[number]) => {
              commands.push(data);
            },
          },
        }),
      },
    });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'chats', component: EmptyPage },
          { path: 'chats/chat/:id', component: EmptyPage },
          { path: 'chats/chat/:id/thread/:threadId', component: EmptyPage },
        ]),
        provideRpcTesting(),
        { provide: Connection, useValue: { events$: events, resync$: new Subject() } },
        { provide: MessageSync, useValue: { canNotify } },
        {
          provide: ChatStore,
          useValue: {
            get: () => testChat,
            conversationInfo: () => testChat,
            chatState: () => state,
            changes$: reads,
            ensureDetails: async () => {},
            loadSubscription: async () => {},
            confirmedSubscription: () => subscription,
            unreadCount,
            unreadMentions,
            watchReadStates,
          },
        },
        {
          provide: ChatListStore,
          useValue: {
            unread,
            tabBadges,
            selection: signal({ tab: ListTab.Friends, archived: false, requestHistory: false }),
          },
        },
        { provide: SessionStore, useValue: { user } },
        { provide: ModalController, useValue: modals },
        {
          provide: SwPush,
          useValue: {
            isEnabled: true,
            subscription: new BehaviorSubject({
              endpoint: 'mock-endpoint',
              toJSON: () => ({ keys: { p256dh: 'key', auth: 'auth' } }),
            }),
            unsubscribe: async () => {},
            notificationClicks: clicks,
          },
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    service = TestBed.inject(PushNotifications);
    router = TestBed.inject(Router);
    await router.navigateByUrl('/chats');
    originalTitle = document.title;
    document.title = '茶话';
    service.start();
    (
      await peer.expectAsync('push.subscribe', {
        provider: 'webPush',
        endpoint: 'mock-endpoint',
        keys: { p256dh: 'key', auth: 'auth' },
      })
    ).flush(null);
    await settle();
    expect(commands[0]).toEqual({ type: 'CHAHUA_SESSION', uid: testUser.uid, locale: null });
    commands.length = 0;
  });

  afterEach(() => {
    peer.verify();
    TestBed.resetTestingModule();
    document.title = originalTitle;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('syncs the shared device language to the worker even if an older tab still has a different preference', async () => {
    const preferences = TestBed.inject(Preferences);
    preferences.setLocale('zh-TW');
    await settle();
    expect(commands.at(-1)).toEqual({ type: 'CHAHUA_SESSION', uid: testUser.uid, locale: 'zh-TW' });
    window.localStorage.setItem('chahua.preferences.locale', 'zh-CN');
    expect(preferences.selectedLocale()).toBe('zh-TW');
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
    await settle();
    expect(commands.at(-1)).toEqual({ type: 'CHAHUA_SESSION', uid: testUser.uid, locale: 'zh-CN' });
    await service.refresh();
    peer.expectNone('push.subscribe');
    preferences.setLocale(null);
    await settle();
    expect(commands.at(-1)).toEqual({ type: 'CHAHUA_SESSION', uid: testUser.uid, locale: null });
  });

  it('suppresses catch-up creates but closes deleted alerts and notifies after coverage', async () => {
    canNotify.mockReturnValue(false);
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...incoming, isDeleted: true },
    });
    const deletedId = encodeId('9007199254741888');
    events.next({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: incoming.chatId, messageIds: [deletedId] },
    });
    await settle();
    expect(canNotify).toHaveBeenCalledWith(incoming.chatId);
    expect(commands).not.toContainEqual(expect.objectContaining({ type: 'CHAHUA_NOTIFY' }));
    expect(commands).toContainEqual(
      expect.objectContaining({ type: 'CHAHUA_CLOSE', messageIds: [decodeId(incoming.id)] }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({ type: 'CHAHUA_CLOSE', messageIds: [decodeId(deletedId)] }),
    );

    canNotify.mockReturnValue(true);
    const live = { ...incoming, id: encodeId('9007199254741999') };
    events.next({ type: ServerWsMessageType.message, payload: live });
    await settle();
    expect(commands).toContainEqual(
      expect.objectContaining({
        type: 'CHAHUA_NOTIFY',
        payload: expect.objectContaining({ data: expect.objectContaining({ messageId: decodeId(live.id) }) }),
      }),
    );
  });

  it('sends foreground messages to the system notification worker once and shares the server badge total', async () => {
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    await settle();
    expect(commands[0]).toMatchObject({
      type: 'CHAHUA_NOTIFY',
      suppress: false,
      payload: { title: testChat.name, body: `朋友: ${incoming.message}`, data: { messageId: decodeId(incoming.id) } },
    });
    expect(commands.filter((command) => command.type === 'CHAHUA_NOTIFY')).toHaveLength(1);
    expect(unread.activate).toHaveBeenCalledOnce();
    expect(badges.setAppBadge).toHaveBeenLastCalledWith(7);
  });

  it('does not activate badge counts when the browser cannot display them', async () => {
    TestBed.resetTestingModule();
    expect(release).toHaveBeenCalledOnce();
    vi.stubGlobal('navigator', { serviceWorker: navigator.serviceWorker });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideRpcTesting(),
        { provide: Connection, useValue: { events$: events, resync$: new Subject() } },
        { provide: MessageSync, useValue: { canNotify } },
        { provide: ChatStore, useValue: { changes$: reads } },
        {
          provide: ChatListStore,
          useValue: {
            unread,
            tabBadges,
            selection: signal({ tab: ListTab.Friends, archived: false, requestHistory: false }),
          },
        },
        { provide: SessionStore, useValue: { user } },
        { provide: ModalController, useValue: modals },
        { provide: SwPush, useValue: { isEnabled: false, notificationClicks: clicks } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    unread.activate.mockClear();
    TestBed.inject(PushNotifications).start();
    await settle();
    expect(unread.activate).not.toHaveBeenCalled();
  });

  it('keeps the badge consumer active through blur and focus when the browser displays an app badge', () => {
    const focus = vi.mocked(document.hasFocus);
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    TestBed.tick();
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    TestBed.tick();
    expect(release).not.toHaveBeenCalled();
    expect(unread.activate).toHaveBeenCalledOnce();
  });

  it('retains the app badge during refresh but clears it while the next account loads', () => {
    expect(badges.setAppBadge).toHaveBeenLastCalledWith(7);
    total.set(undefined);
    TestBed.tick();
    expect(badges.clearAppBadge).not.toHaveBeenCalled();
    user.set({ ...testUser, uid: testUser.uid + 1 });
    TestBed.tick();
    expect(badges.clearAppBadge).toHaveBeenCalledOnce();
    total.set({ unreadCount: 2, archivedUnreadCount: 0 });
    TestBed.tick();
    expect(badges.setAppBadge).toHaveBeenLastCalledWith(2);
  });

  it('updates and clears the app badge from the shared count snapshot', async () => {
    total.set({ unreadCount: 3, archivedUnreadCount: 900 });
    TestBed.tick();
    expect(badges.setAppBadge).toHaveBeenLastCalledWith(3);
    total.set({ unreadCount: 0, archivedUnreadCount: 900 });
    TestBed.tick();
    expect(badges.clearAppBadge).toHaveBeenCalledOnce();
  });

  it('claims messages in the current visible conversation without a system notification', async () => {
    await router.navigateByUrl(chatPath);
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    await settle();
    expect(commands[0]).toMatchObject({ type: 'CHAHUA_NOTIFY', suppress: true });
  });

  it('still requests a system notification when settings covers the conversation', async () => {
    await router.navigateByUrl(chatPath + '?settings=1');
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    await settle();
    expect(commands[0]).toMatchObject({ type: 'CHAHUA_NOTIFY', suppress: false });
  });

  it.each([false, true])('uses system notifications and honors the device switch (hidden=%s)', async (hidden) => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    await settle();
    expect(commands[0]).toMatchObject({ type: 'CHAHUA_NOTIFY', suppress: false });
    window.localStorage.setItem('chahua.notifications.enabled', 'false');
    events.next({ type: ServerWsMessageType.message, payload: { ...incoming, id: encodeId('9007199254741010') } });
    await settle();
    expect(commands.filter((command) => command.type === 'CHAHUA_NOTIFY')).toHaveLength(1);
  });

  it.each(['default', 'denied'] as const)(
    'does not request foreground notifications with %s permission',
    async (permission) => {
      vi.stubGlobal('Notification', { permission });
      const refreshed = service.refresh();
      (await peer.expectAsync('push.unsubscribe', { provider: 'webPush', endpoint: 'mock-endpoint' })).flush(null);
      await refreshed;
      events.next({ type: ServerWsMessageType.message, payload: incoming });
      await settle();
      expect(commands.filter((command) => command.type === 'CHAHUA_NOTIFY')).toHaveLength(0);
    },
  );

  it('requests a system notification when a modal covers the current conversation', async () => {
    await router.navigateByUrl(chatPath);
    modals.getTop.mockResolvedValue({});
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    await settle();
    expect(commands[0]).toMatchObject({ type: 'CHAHUA_NOTIFY', suppress: false });
  });

  it('requests a system notification for the current conversation while the page is hidden', async () => {
    await router.navigateByUrl(chatPath);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    await settle();
    expect(commands[0]).toMatchObject({ type: 'CHAHUA_NOTIFY', suppress: false });
  });

  it('filters muted messages, outgoing messages and system events, while allowing mentions', async () => {
    state = { mutedUntil: '9999-12-31T23:59:59Z' };
    for (const message of [incoming, testMessage, { ...incoming, messageType: MessageType.system }])
      events.next({ type: ServerWsMessageType.message, payload: message });
    await settle();
    expect(commands).toHaveLength(0);
    const payload = { ...incoming, mentions: [{ uid: 1, username: '我', gender: 0 }] };
    vi.spyOn(TestBed.inject(BlockedGroupMessages), 'hides').mockReturnValueOnce(true);
    events.next({ type: ServerWsMessageType.message, payload });
    await settle();
    expect(commands).toHaveLength(0);
    events.next({ type: ServerWsMessageType.message, payload });
    await settle();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: 'CHAHUA_NOTIFY', suppress: false });
  });

  it('allows an active topic through parent mute, and reads close only the matching scope', async () => {
    state = { mutedUntil: '9999-12-31T23:59:59Z' };
    const topic = { ...incoming, replyRootId: encodeId('9007199254740999') };
    events.next({ type: ServerWsMessageType.message, payload: topic });
    await settle();
    expect(commands[0]).toMatchObject({
      type: 'CHAHUA_NOTIFY',
      suppress: false,
      payload: { data: { threadRootId: decodeId(topic.replyRootId) } },
    });
    reads.next({ chatId: topic.chatId, readThrough: topic.id });
    await settle();
    expect(commands.at(-1)).toMatchObject({
      type: 'CHAHUA_CLOSE',
      chatId: decodeId(topic.chatId),
      threadRootId: undefined,
      readThrough: decodeId(topic.id),
    });
    reads.next({ chatId: topic.chatId, threadId: topic.replyRootId, readThrough: topic.id });
    await settle();
    expect(commands.at(-1)).toMatchObject({
      type: 'CHAHUA_CLOSE',
      chatId: decodeId(topic.chatId),
      threadRootId: decodeId(topic.replyRootId),
      readThrough: decodeId(topic.id),
    });
  });

  it.each([
    { subscribed: true, archived: false, muted: true },
    { subscribed: true, archived: true, muted: false },
    { subscribed: false, archived: false, muted: false },
  ])('delivers replies to the user in inactive group topics: %o', async (threadState) => {
    subscription = threadState;
    state = { mutedUntil: '9999-12-31T23:59:59Z' };
    const topic = {
      ...incoming,
      replyRootId: encodeId('9007199254740999'),
      replyToMessage: { ...testMessage, mentions: [] },
    };
    events.next({ type: ServerWsMessageType.message, payload: topic });
    await settle();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      type: 'CHAHUA_NOTIFY',
      suppress: false,
      payload: { data: { threadRootId: decodeId(topic.replyRootId) } },
    });
    state = { archived: true };
    events.next({ type: ServerWsMessageType.message, payload: { ...topic, id: encodeId('9007199254741010') } });
    await settle();
    expect(commands).toHaveLength(1);
  });

  it('recall closes its system notification', async () => {
    events.next({ type: ServerWsMessageType.message, payload: incoming });
    await settle();
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...incoming, isDeleted: true } });
    await settle();
    expect(commands.at(-1)).toEqual({ type: 'CHAHUA_CLOSE', uid: testUser.uid, messageIds: [decodeId(incoming.id)] });
  });

  it('opens a notification through the router, keeping the page and local outbox alive', async () => {
    const navigation = TestBed.inject(ConversationNavigation);
    const goTo = vi.spyOn(navigation, 'goTo');
    clicks.next({ notification: { data: { chatId: decodeId(incoming.chatId), messageId: decodeId(incoming.id) } } });
    await settle();
    expect(router.url).toBe(chatPath);
    expect(navigation.takeMessageTarget(incoming.chatId)).toBe(incoming.id);
    expect(goTo).not.toHaveBeenCalled();
    clicks.next({ notification: { data: { chatId: decodeId(incoming.chatId), messageId: decodeId(incoming.id) } } });
    await settle();
    expect(goTo).toHaveBeenCalledOnce();
  });

  it('uses ordinary DM eligibility for online mention and reply messages', async () => {
    vi.spyOn(TestBed.inject(ChatStore), 'get').mockReturnValue({ ...testChat, kind: GroupKind.dm });
    state = { mutedUntil: '9999-12-31T23:59:59Z' };
    const directed = {
      ...incoming,
      mentions: [{ uid: testUser.uid, username: '我', gender: 0 }],
      replyToMessage: { ...testMessage, mentions: [] },
    };
    events.next({ type: ServerWsMessageType.message, payload: directed });
    await settle();
    expect(commands).toEqual([]);
    state = {};
    events.next({ type: ServerWsMessageType.message, payload: directed });
    await settle();
    expect(commands).toHaveLength(1);
    expect(commands[0].payload?.body).toBe(incoming.message);
  });

  it('mirrors the current tab badge and takes a mention from any tab', () => {
    const title = document.title;
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    tabBadges.set({
      messages: { count: 6, mention: false },
      groups: { count: 1, mention: false },
      friends: { count: 4, mention: false },
      threads: { count: 3, mention: false },
    });
    TestBed.tick();
    expect(document.title).toBe(`(4) ${title}`.trim());
    expect(badges.setAppBadge).toHaveBeenLastCalledWith(7);
    tabBadges.update((value) => ({ ...value, threads: { count: 3, mention: true } }));
    TestBed.tick();
    expect(document.title).toBe(`(@) ${title}`.trim());
    tabBadges.set({
      messages: { count: 0, mention: false },
      groups: { count: 0, mention: false },
      friends: { count: 0, mention: false },
      threads: { count: 0, mention: false },
    });
    TestBed.tick();
    expect(document.title).toBe(title);
  });

  it('follows the active chat and its renames without exposing the previous name while loading', async () => {
    const base = document.title;
    const preferences = TestBed.inject(Preferences);
    const dm = signal<ChatInfo | undefined>(undefined);
    const info = vi
      .spyOn(TestBed.inject(ChatStore), 'conversationInfo')
      .mockImplementation((id) => (id === testChat.id ? testChat : dm()));
    await router.navigateByUrl(chatPath);
    TestBed.tick();
    expect(document.title).toBe(base);
    expect(info).not.toHaveBeenCalled();
    preferences.setShowChatNameInTitle(true);
    TestBed.tick();
    expect(document.title).toBe('测试群·茶话');
    await router.navigateByUrl(chatPath + '?settings=general');
    TestBed.tick();
    expect(document.title).toBe('测试群·茶话');
    await router.navigateByUrl('/chats/chat/42');
    TestBed.tick();
    expect(document.title).toBe(base);
    const peer = { uid: 42, gender: 0, username: '小明' };
    dm.set({ kind: GroupKind.dm, name: '内部名称', peer });
    TestBed.tick();
    expect(document.title).toBe('小明·茶话');
    dm.set({ kind: GroupKind.dm, peer: { ...peer, username: '小林' } });
    TestBed.tick();
    expect(document.title).toBe('小林·茶话');
    await router.navigateByUrl('/chats');
    TestBed.tick();
    expect(document.title).toBe(base);
    expect(watchReadStates).not.toHaveBeenCalled();
  });

  it('composes the thread label with unread prefixes and clears the title on logout', async () => {
    const base = document.title;
    const preferences = TestBed.inject(Preferences);
    preferences.setShowChatNameInTitle(true);
    const group = signal({ ...testChat, name: '产品交流群' });
    const info = vi.spyOn(TestBed.inject(ChatStore), 'conversationInfo').mockImplementation(group);
    const threadId = encodeId('123');
    await router.navigateByUrl(chatPath + '/thread/123');
    TestBed.tick();
    expect(info).toHaveBeenCalledWith(testChat.id, threadId);
    expect(document.title).toBe('话题·产品交流群·茶话');
    vi.mocked(document.hasFocus).mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    chatUnread.set(3);
    TestBed.tick();
    expect(unreadCount).toHaveBeenLastCalledWith(testChat.id, threadId);
    expect(document.title).toBe('(3) 话题·产品交流群·茶话');
    preferences.setShowChatNameInTitle(false);
    TestBed.tick();
    expect(document.title).toBe(`(3) ${base}`);
    preferences.setShowChatNameInTitle(true);
    group.update((chat) => ({ ...chat, name: '项目群' }));
    chatMentions.set(1);
    TestBed.tick();
    expect(document.title).toBe('(@) 话题·项目群·茶话');
    preferences.setShowChatNameInTitle(false);
    TestBed.tick();
    expect(document.title).toBe(`(@) ${base}`.trim());
    preferences.setShowChatNameInTitle(true);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    TestBed.tick();
    expect(document.title).toBe('话题·项目群·茶话');
    TestBed.inject(TranslocoService).setActiveLang('en');
    TestBed.tick();
    expect(document.title).toBe('Thread·项目群·茶话');
    user.set(undefined);
    TestBed.tick();
    expect(document.title).toBe(base);
  });

  it('shows the open conversation unread count and prefers its mentions', async () => {
    const title = document.title;
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    tabBadges.set({
      messages: { count: 9, mention: true },
      groups: { count: 0, mention: false },
      friends: { count: 0, mention: false },
      threads: { count: 0, mention: false },
    });
    await router.navigateByUrl(chatPath);
    chatUnread.set(3);
    TestBed.tick();
    expect(unreadCount).toHaveBeenLastCalledWith(testChat.id, undefined);
    expect(document.title).toBe(`(3) ${title}`.trim());
    chatMentions.set(2);
    TestBed.tick();
    expect(document.title).toBe(`(@) ${title}`.trim());
  });

  it('keeps the unread title when a visible window loses focus until it regains focus', async () => {
    const title = document.title;
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    tabBadges.update((tabs) => ({ ...tabs, friends: { count: 2, mention: false } }));
    TestBed.tick();
    expect(document.title).toBe(title);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    TestBed.tick();
    expect(document.title).toBe(`(2) ${title}`.trim());

    await router.navigateByUrl(chatPath);
    chatUnread.set(3);
    TestBed.tick();
    expect(document.title).toBe(`(3) ${title}`.trim());
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();
    expect(document.title).toBe(`(3) ${title}`.trim());
    vi.mocked(document.hasFocus).mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    TestBed.tick();
    expect(document.title).toBe(title);
  });

  it('releases the open conversation read state when the window is active again', async () => {
    const release = vi.fn();
    watchReadStates.mockReturnValue(release);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await router.navigateByUrl(chatPath);
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();
    expect(watchReadStates).toHaveBeenCalledExactlyOnceWith([{ chatId: testChat.id }]);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();
    expect(release).toHaveBeenCalledOnce();
  });

  it('caps the open conversation title, restores it while visible and clears it after logout', async () => {
    const title = document.title;
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await router.navigateByUrl(chatPath);
    chatUnread.set(1000);
    TestBed.tick();
    expect(document.title).toBe(`(999+) ${title}`.trim());
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();
    expect(document.title).toBe(title);
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    vi.spyOn(TestBed.inject(SessionStore), 'user').mockReturnValue(undefined);
    TestBed.tick();
    expect(document.title).toBe(title);
  });
});
