import { signal, type WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SwUpdate } from '@angular/service-worker';
import { provideRouter, Router } from '@angular/router';
import { IonActionSheet, IonContent, IonModal, IonRouterOutlet } from '@ionic/angular';
import { EMPTY, Subject } from 'rxjs';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { RpcTestPeer, provideRpcTesting, type RpcTestRequest } from '../../api/rpc-testing';
import {
  GroupRole,
  MessageSyncResetReason,
  ServerWsMessageType,
  type MessageResponse,
  type ServerWsMessage,
  type ThreadSubscriptionStatusResponse,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { encodeId, decodeId, type SnowflakeID } from '../../api/snowflake-id';
import {
  mockRealtime,
  testChat,
  testMessage,
  testUser,
  wireChat,
  wireMessage,
  wireUnreadState,
} from '../../api/testing';
import { ChatStore } from '../../chats/chat-store';
import { MessageComposer } from '../../messages/message-composer/message-composer';
import { MessageSync } from '../../messages/message-sync';
import { SavedMessageStore } from '../../messages/saved-message-store';
import { StickerFavorites } from '../../messages/sticker-favorites';
import { VoicePlayback } from '../../messages/voice-player/voice-playback';
import { VoicePlayer } from '../../messages/voice-player/voice-player';
import { SessionStore } from '../../session/session-store';
import { ChatOpenPosition } from '../../settings/chat-open-position';
import { Preferences, SidebarMode } from '../../settings/preferences';
import { ConversationPage } from './conversation.page';

export const otherSender = { uid: 2, name: '朋友', gender: 0 };

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export function notificationSettled() {
  // RPC responses settle through promises. Only mention coalescing needs a timer.
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export function setupConversationPage({ renderComposer = false } = {}) {
  let component: ConversationPage;

  let fixture: ComponentFixture<ConversationPage>;

  let peer: RpcTestPeer;

  let incoming: Subject<MessageResponse>;

  let events: Subject<ServerWsMessage>;

  let realtime: ReturnType<typeof mockRealtime>;
  let resync: Subject<ResyncReason | void>;

  let subscriptions: WritableSignal<Map<SnowflakeID, ThreadSubscriptionStatusResponse>>;

  let scroll: HTMLElement;

  let resizes: Map<Element, () => void>;
  let intersections: Map<Element, (ratio: number) => void>;

  const avatars = signal(false);

  const dmDetails = signal(true);
  const showDiagnosticsOnError = signal(true);

  const membershipMessages = signal(true);
  const chatOpenPosition = signal(ChatOpenPosition.LastReading);
  const pauseFollowingOnBlur = signal(false);

  beforeEach(async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    showDiagnosticsOnError.set(true);
    vi.spyOn(IonActionSheet.prototype, 'present').mockResolvedValue();
    vi.spyOn(IonActionSheet.prototype, 'onDidDismiss').mockResolvedValue({
      role: 'selected',
      data: { mode: 'temporarilyMuted', durationSeconds: 3600 },
    });
    resizes = new Map();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly targets = new Set<Element>();
        constructor(private readonly callback: () => void) {}
        observe(target: Element) {
          this.targets.add(target);
          resizes.set(target, this.callback);
        }
        unobserve(target: Element) {
          this.targets.delete(target);
          resizes.delete(target);
        }
        disconnect() {
          for (const target of this.targets) resizes.delete(target);
        }
      },
    );
    intersections = new Map();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly targets = new Set<Element>();
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          this.targets.add(target);
          intersections.set(target, (ratio) =>
            this.callback(
              [{ target, isIntersecting: ratio > 0, intersectionRatio: ratio } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            ),
          );
        }
        unobserve(target: Element) {
          this.targets.delete(target);
          intersections.delete(target);
        }
        disconnect() {
          for (const target of this.targets) intersections.delete(target);
          this.targets.clear();
        }
      },
    );
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const sidebarMode = signal(SidebarMode.Info);
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    vi.spyOn(IonModal.prototype, 'isOpen', 'set').mockImplementation(() => {});
    avatars.set(false);
    dmDetails.set(true);
    membershipMessages.set(true);
    chatOpenPosition.set(ChatOpenPosition.LastReading);
    pauseFollowingOnBlur.set(false);
    incoming = new Subject<MessageResponse>();
    events = new Subject<ServerWsMessage>();
    resync = new Subject<ResyncReason | void>();
    realtime = mockRealtime({ messages$: incoming, events$: events, resync$: resync });
    subscriptions = signal(new Map());
    scroll = document.createElement('div');
    vi.spyOn(IonContent.prototype, 'getScrollElement').mockResolvedValue(scroll);
    // Preserve the real composer bindings and projected reply context without mounting its controls.
    if (!renderComposer)
      TestBed.overrideComponent(MessageComposer, { set: { template: '<ng-content />', imports: [], styles: [] } });
    await TestBed.configureTestingModule({
      imports: [ConversationPage, VoicePlayer],
      providers: [
        provideRouter([]),
        { provide: SwUpdate, useValue: { versionUpdates: EMPTY } },
        { provide: IonRouterOutlet, useValue: { canGoBack: vi.fn().mockReturnValue(true) } },
        { provide: Connection, useValue: realtime },
        {
          provide: SessionStore,
          useValue: {
            requireChatSettings: SessionStore.prototype.requireChatSettings,
            acceptChatSettings: SessionStore.prototype.acceptChatSettings,
            user: signal(testUser),
          },
        },
        {
          provide: Preferences,
          useValue: {
            showAllAvatars: avatars,
            showDmDetails: dmDetails,
            showMembershipMessages: membershipMessages,
            chatOpenPosition,
            sidebarMode,
            setSidebarMode: sidebarMode.set,
            pauseFollowingOnBlur,
            showDiagnosticsOnError,
          },
        },
        ...provideRpcTesting(),
        {
          provide: SavedMessageStore,
          useValue: {
            ensure: () => Promise.resolve(),
            isSaved: () => false,
            loading: () => false,
            save: vi.fn(),
            unsave: vi.fn(),
          },
        },
        {
          provide: StickerFavorites,
          useValue: {
            ensure: () => Promise.resolve(),
            isFavorite: () => false,
            loading: () => false,
            set: vi.fn(),
          },
        },
      ],
    }).compileComponents();
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    vi.spyOn(TestBed.inject(Router), 'isActive').mockReturnValue(true);
    Object.assign(TestBed.inject(ChatStore), {
      threadReadState: vi.fn().mockReturnValue(undefined),
      subscription: (_chatId: SnowflakeID, rootId: SnowflakeID) => subscriptions().get(rootId),
      loadSubscription: vi.fn().mockResolvedValue(undefined),
      markThreadRead: vi.fn().mockResolvedValue(undefined),
      setThreadArchived: vi.fn().mockResolvedValue(undefined),
      subscribeThread: vi.fn().mockResolvedValue(undefined),
      cachedReadState: vi.fn().mockReturnValue({ unreadCount: 0 }),
      cachedUnreadMentions: vi.fn(),
      cachedUnreadReactions: vi.fn(),
      refreshChats: vi.fn(),
      markRead: vi.fn().mockResolvedValue(undefined),
      getReadState: vi.fn().mockResolvedValue({ unreadCount: 0 }),
    });
    TestBed.inject(ChatStore).remember([testChat]);
    createPage();
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({
      ...wireChat,
      unreadCount: 0,
      myRole: GroupRole.member,
      speakingMode: 'unrestricted',
      mySpeakingMode: 'unrestricted',
    });
    peer.expect('messages.list', { chatId: wireChat.id, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
    });
    await settleMetadata();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  afterEach(() => {
    try {
      TestBed.inject(VoicePlayback).active.set(undefined);
      settlePageRead();
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.unstubAllGlobals();
      // Restoring spies alone keeps their call contexts and mock implementations alive.
      vi.resetAllMocks();
      vi.restoreAllMocks();
    }
  });

  function createPage() {
    fixture = TestBed.createComponent(ConversationPage);
    component = fixture.componentInstance;
    return { fixture, component };
  }

  function flushRead(
    request: RpcTestRequest,
    lastReadMessageId?: string,
    unreadMessageCount = 0,
    personalRevision = '1',
  ) {
    const scopes = request.params!['conversations'] as { chatId: string; threadId?: string }[];
    request.flush({
      sharedRevision: '1',
      personalRevision,
      states: scopes.map((scope) =>
        wireUnreadState(scope, { lastReadMessageId: lastReadMessageId ?? null, unreadMessageCount }),
      ),
    });
  }

  function threadRead(threadId = '100', chatId = wireChat.id) {
    return peer.expectAsync('chats.getUnreadStates', { conversations: [{ chatId, threadId }] });
  }

  function setRead(unreadCount: number, lastReadMessageId?: SnowflakeID, threadId?: SnowflakeID) {
    TestBed.inject(ChatStore)['acceptReadStates']([
      {
        chatId: testChat.id,
        threadId,
        accessible: true,
        unreadCount,
        lastReadMessageId,
        unreadMentions: 0,
        unreadReactions: 0,
      },
    ]);
  }

  // Recalls, reconnects and notifications without a reaction timestamp can
  // leave one background calibration in flight for the watched conversation.
  function settlePageRead() {
    const reads = peer.match('chats.getUnreadStates');
    expect(reads.length).toBeLessThanOrEqual(1);
    for (const read of reads) {
      expect(read.params?.['conversations']).toEqual([expect.objectContaining({ chatId: decodeId(component.id()) })]);
      flushRead(read);
    }
  }

  async function settleMetadata() {
    await Promise.resolve();
    settlePageRead();
    for (const request of peer.match('pins.list')) request.flush({ pins: [] });
    for (const request of peer.match('pins.listForThread')) request.flush({ pins: [] });
    for (const request of peer.match('chats.listUnreadReactions'))
      request.flush({ messageIds: [], readThrough: '2026-10-20T00:00:00Z' });
    for (const request of peer.match('chats.listMentions')) request.flush({ messageIds: [] });
    await Promise.resolve();
    for (const request of peer.match('chats.acknowledgeReactions')) request.flush({ unreadReactions: 0 });
    for (const request of peer.match('chats.getReadReceipt')) request.flush({});
  }

  const otherConversationId = '9007199254740995';
  const otherConversationMessage = {
    ...wireMessage,
    chatId: otherConversationId,
    id: '9007199254741010',
    clientGeneratedId: 'other-conversation-message',
    message: '另一个会话的消息',
  };

  async function visitOtherConversation() {
    fixture.componentRef.setInput('id', otherConversationId);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: otherConversationId }).flush({ ...wireChat, id: otherConversationId });
    peer.expect('messages.list', { chatId: otherConversationId, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [otherConversationMessage],
    });
    await settleMetadata();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  function mockWindowSync() {
    const sync = TestBed.inject(MessageSync);
    const connection = TestBed.inject(Connection);
    vi.spyOn(sync, 'active').mockReturnValue(true);
    const reset = () =>
      sync.receive(
        {
          type: ServerWsMessageType.messageSyncReset,
          payload: { chatId: testChat.id, reason: MessageSyncResetReason.expired, cursor: 'replacement' },
        },
        connection,
      );
    const receivePage = (
      requestId: number,
      messages: MessageResponse[],
      cursors: { olderCursor?: SnowflakeID; newerCursor?: SnowflakeID } = {},
    ) =>
      sync.receive(
        {
          type: ServerWsMessageType.messageSyncPageResult,
          payload: {
            chatId: testChat.id,
            requestId,
            at: 'replacement',
            page: {
              chatSettings: { showMembershipMessages: true, showUnreadMessageCount: false },
              membershipMessagePolicy: testChat.membershipMessagePolicy,
              messages,
              ...cursors,
            },
          },
        },
        connection,
      );
    return { reset, receivePage };
  }

  async function renderHistory() {
    await settleMetadata();
    await fixture.whenStable();
  }

  function setWindowFocus(focused: boolean) {
    vi.mocked(document.hasFocus).mockReturnValue(focused);
    window.dispatchEvent(new Event(focused ? 'focus' : 'blur'));
  }

  async function enterThread(rootId = '100', read: { lastReadMessageId?: string } = { lastReadMessageId: '101' }) {
    fixture.componentRef.setInput('threadId', rootId);
    fixture.detectChanges();
    peer.expect('messages.get', { chatId: wireChat.id, messageId: rootId }).flush({
      ...wireMessage,
      id: rootId,
      clientGeneratedId: `root-${rootId}`,
    });
    expect(TestBed.inject(ChatStore).loadSubscription).toHaveBeenCalledWith(testChat.id, encodeId(rootId));
    subscriptions.update((statuses) =>
      new Map(statuses).set(encodeId(rootId), { subscribed: false, archived: false, muted: false }),
    );
    flushRead(await threadRead(rootId), read.lastReadMessageId);
    await new Promise((resolve) => setTimeout(resolve, 0));
    peer
      .expect('messages.list', {
        chatId: wireChat.id,
        max: 50,
        around: read.lastReadMessageId ?? rootId,
        threadId: rootId,
      })
      .flush({
        chatSettings: { showMembershipMessages: true },
        messages: [
          { ...wireMessage, id: rootId, clientGeneratedId: `root-${rootId}` },
          {
            ...wireMessage,
            id: '101',
            clientGeneratedId: `reply-${rootId}-101`,
            replyRootId: rootId,
            sender: otherSender,
          },
          {
            ...wireMessage,
            id: '102',
            clientGeneratedId: `reply-${rootId}-102`,
            replyRootId: rootId,
            sender: otherSender,
          },
        ],
      });
    await fixture.whenStable();
  }

  async function reenter() {
    component.ionViewWillEnter();
    const threadId = component.threadId();
    if (threadId) peer.expectNone('chats.getUnreadStates');
    const request = await peer.expectAsync(
      'messages.list',
      threadId
        ? { chatId: wireChat.id, max: 50, around: '101', threadId: decodeId(threadId) }
        : { chatId: wireChat.id, max: 50 },
    );
    request.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, ...(threadId ? { replyRootId: decodeId(threadId) } : {}) }],
      olderCursor: wireMessage.id,
    });
    if (threadId) {
      const messageId = decodeId(threadId);
      const root = await peer.expectAsync('messages.get', { chatId: wireChat.id, messageId });
      root.flush({ ...wireMessage, id: messageId });
    }
    await fixture.whenStable();
  }

  function pinMessage(id: string, message = testMessage) {
    events.next({
      type: component.threadId() ? ServerWsMessageType.threadPinAdded : ServerWsMessageType.pinAdded,
      payload: {
        chatId: testChat.id,
        threadRootId: component.threadId(),
        messageId: message.id,
        pinId: encodeId(id),
        pin: { id: encodeId(id), chatId: testChat.id, message, pinnedBy: 1, pinnedAt: message.createdAt },
      },
    });
  }

  return {
    enterThread,
    reenter,
    pinMessage,
    createPage,
    avatars,
    dmDetails,
    showDiagnosticsOnError,
    membershipMessages,
    chatOpenPosition,
    pauseFollowingOnBlur,
    flushRead,
    threadRead,
    setRead,
    settlePageRead,
    settleMetadata,
    otherConversationId,
    otherConversationMessage,
    visitOtherConversation,
    mockWindowSync,
    renderHistory,
    setWindowFocus,
    current: () => ({
      component,
      fixture,
      peer,
      incoming,
      events,
      realtime,
      resync,
      subscriptions,
      scroll,
      resizes,
      intersections,
    }),
  };
}
