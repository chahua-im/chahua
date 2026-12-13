import { LinkPreviewInputStatus } from '../../../generated/models';
import { AccountStorage } from '../../storage/account-storage';
import { Location } from '@angular/common';
import { signal, type WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SwUpdate } from '@angular/service-worker';
import { By } from '@angular/platform-browser';
import { ActivatedRouteSnapshot, NavigationEnd, provideRouter, Router, RouterLink } from '@angular/router';
import {
  IonActionSheet,
  IonContent,
  IonModal,
  IonPopover,
  IonRouterOutlet,
  IonTextarea,
  iosTransitionAnimation,
  NavController,
  ToastController,
} from '@ionic/angular';
import { EMPTY, Subject } from 'rxjs';
import { vi } from 'vitest';
import WaveSurfer from 'wavesurfer.js';
import { timeOutline } from 'ionicons/icons';
import { RpcTestPeer, provideRpcTesting, type RpcTestRequest } from '../../api/rpc-testing';
import { RpcConnectionFailure } from '../../api/rpc-transport';
import { RpcErrorCode } from '../../api/rpc-error';
import { StickerPicker } from '../../messages/sticker-picker/sticker-picker';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { DiscardChanges, DiscardReason } from '../../navigation/discard-changes';
import {
  AttachmentUploadPurpose,
  GroupKind,
  GroupRole,
  LinkPreviewStatus,
  MessageSyncResetReason,
  MessageType,
  NotificationType,
  ServerWsMessageType,
  SpeakingMode,
  SystemMessageKind,
  type MessageResponse,
  type ServerWsMessage,
  type ThreadSubscriptionStatusResponse,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import {
  mockRealtime,
  testChat,
  testMessage,
  testUser,
  wireChat,
  wireMessage,
  wireUnreadState,
} from '../../api/testing';
import { ChatListStore } from '../../chats/chat-list-store';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { ForwardPicker } from '../../messages/forward-picker/forward-picker';
import { forwardSourceMessage } from '../../messages/forwarding';
import { MessageDelivery } from '../../messages/message-delivery';
import { MessageAction } from '../../messages/message-menu/message-menu';
import { MessageNotice } from '../../messages/message-notice';
import { MessageOutbox, type OutgoingMessage } from '../../messages/message-outbox';
import { MessageSync } from '../../messages/message-sync';
import { Message, type MessageContent } from '../../messages/message/message';
import { SavedMessageStore } from '../../messages/saved-message-store';
import { StickerFavorites } from '../../messages/sticker-favorites';
import { UploadStatus, type AttachmentUpload } from '../../messages/upload';
import { VoicePlayback, type VoiceDock } from '../../messages/voice-player/voice-playback';
import { VoicePlayer } from '../../messages/voice-player/voice-player';
import { SessionStore } from '../../session/session-store';
import { ChatOpenPosition } from '../../settings/chat-open-position';
import { Preferences } from '../../settings/preferences';
import { OutboxStorage, type OutboxRecord } from '../../storage/outbox-storage';
import {
  ConversationNavigation,
  ConversationTargetKind,
  MessageNavigation,
  redirectLegacyMessage,
} from '../conversation-navigation';
import { ConversationError, LoadResult, PageDirection } from '../conversation-store';
import { DraftStore } from '../draft-store';
import { type ReadingPosition, ReadingPositions } from '../reading-positions';
import { ConversationPage, ThreadError } from './conversation.page';

const otherSender = { uid: 2, name: '朋友', gender: 0 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('ConversationPage', () => {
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
    fixture = TestBed.createComponent(ConversationPage);
    component = fixture.componentInstance;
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
      vi.restoreAllMocks();
    }
  });

  it.each([ChatOpenPosition.LastReading, ChatOpenPosition.Unread])(
    'opens the configured reading position (%s)',
    async (mode) => {
      chatOpenPosition.set(mode);
      const stored = vi
        .spyOn(TestBed.inject(ReadingPositions), 'get')
        .mockResolvedValue({ messageId: encodeId('100') });
      const chatInfo = TestBed.inject(ChatStore);
      vi.mocked(chatInfo.cachedReadState).mockReturnValue({ lastReadMessageId: encodeId('120'), unreadCount: 2 });
      mockUnreadStartAt(900);
      const opening = component['goTo']({ type: ConversationTargetKind.Resume });
      const around = mode === ChatOpenPosition.LastReading ? '100' : '120';
      const messages = unreadRows(99, 121).filter((row) => row.id !== '100');
      (await historyAround(around)).flush(historyPage(messages));
      expect(await opening).toBe(LoadResult.Success);
      if (mode === ChatOpenPosition.LastReading) {
        expect(stored).toHaveBeenCalledOnce();
        await fixture.whenStable();
        expect(scroll.scrollTop).toBe(900);
      } else {
        expect(stored).not.toHaveBeenCalled();
        expect(component['firstUnreadId']()).toBe(encodeId('121'));
      }
      expect(component['entryReadId']()).toBe(encodeId('120'));
    },
  );

  it.each([ChatOpenPosition.LastReading, ChatOpenPosition.Unread])(
    'opens at the beginning of unread history when there is no read cursor (%s)',
    async (mode) => {
      chatOpenPosition.set(mode);
      vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue({ unreadCount: 60 });
      const opening = component['goTo']({ type: ConversationTargetKind.Resume });
      (await peer.expectAsync('messages.list', { chatId: wireChat.id, around: '0', max: 50 })).flush({
        chatSettings: { showMembershipMessages: true },
        newerCursor: '126',
        messages: Array.from({ length: 26 }, (_, index) => ({
          ...wireMessage,
          id: String(101 + index),
          clientGeneratedId: `first-page-${index}`,
          sender: otherSender,
        })),
      });
      expect(await opening).toBe(LoadResult.Success);
      await fixture.whenStable();
      expect(component['firstUnreadId']()).toBe(encodeId('101'));
      expect(fixture.nativeElement.querySelector('.unread-separator')).not.toBeNull();
    },
  );

  it('keeps a message jump ahead of a late saved reading position', async () => {
    const saved = deferred<ReadingPosition>();
    vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockReturnValue(saved.promise);
    const resume = component['goTo']({ type: ConversationTargetKind.Resume });
    const jump = component['goTo']({ type: ConversationTargetKind.Message, messageId: encodeId('120') });
    peer.expect('messages.list', { chatId: wireChat.id, around: '120', max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '120' }],
    });
    expect(await jump).toBe(LoadResult.Success);
    saved.resolve({ messageId: encodeId('100') });
    expect(await resume).toBeUndefined();
    peer.expectNone('messages.list');
    const retain = vi.spyOn(component['conversation'], 'retainRecent');
    component.ionViewDidLeave();
    expect(retain).not.toHaveBeenCalled();
  });

  async function showHistoryBeforeEntryRead() {
    const data = TestBed.inject(ChatStore);
    vi.mocked(data.markRead).mockClear();
    const read = deferred<{ lastReadMessageId: SnowflakeID; unreadCount: number }>();
    vi.mocked(data.cachedReadState).mockReturnValue(undefined);
    vi.mocked(data.getReadState).mockReturnValue(read.promise);
    vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ messageId: encodeId('110') });
    component['conversation'].reset(testChat.id);
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, around: '110', max: 50 })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: unreadRows(110, 130),
    });
    expect(await opening).toBe(LoadResult.Success);
    component.ionViewDidEnter();
    await settleMetadata();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('[data-message-id="110"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
    expect(data.markRead).not.toHaveBeenCalled();
    return { data, read };
  }

  it.each(['sync', 'jump', 'scroll', 'leave'])(
    'keeps the entry read boundary scoped to the visit during %s',
    async (mode) => {
      await openHistoryForResume(8, { rows: unreadRows(100, 149) });
      component['resetReadProgress']();
      const { data, read } = await showHistoryBeforeEntryRead();
      if (mode === 'sync') {
        const response = resetSyncWindow();
        const fresh = await peer.expectAsync('messageSync.page');
        response(1, 100, 130, otherSender);
        fresh.flush({});
      } else if (mode === 'jump') {
        await component['goTo']({ type: ConversationTargetKind.Latest });
      } else if (mode === 'scroll') {
        component['noteReadingScroll'](new WheelEvent('wheel'), scroll);
        component['onScrollStart']();
        scroll.scrollTop = 200;
        await component['onScroll']();
        await component['onScrollEnd']();
        expect(scroll.scrollTop).toBe(200);
      } else {
        component.ionViewDidLeave();
      }
      await settleMetadata();
      await fixture.whenStable();
      expect(component['canObserveReadProgress']()).toBe(false);
      expect(data.markRead).not.toHaveBeenCalled();
      const before = scroll.scrollTop;
      read.resolve({ lastReadMessageId: encodeId('110'), unreadCount: 20 });
      await settleMetadata();
      await fixture.whenStable();
      if (mode === 'leave') {
        expect(component['entryReadId']()).toBeUndefined();
      } else {
        expect(component['firstUnreadId']()).toBe(encodeId('111'));
        expect(fixture.nativeElement.querySelector('.unread-separator')).not.toBeNull();
        expect(component['canObserveReadProgress']()).toBe(true);
        expect(scroll.scrollTop).toBe(before);
      }
    },
  );

  it.each(['scroll', 'button'])('keeps the latest position until the read cursor catches up (%s)', async (method) => {
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await openHistoryForResume(0, { rows: resumeRows(100, 104), rowHeight: () => 50, olderCursor: null });
    scroll.scrollTop = 70;
    await component['onScroll']();
    expect(save).not.toHaveBeenCalled();

    const scope = expect.objectContaining({ chatId: testChat.id });
    startReadingScroll(75);
    await component['onScroll']();
    expect(save).not.toHaveBeenCalled();
    await component['onScrollEnd']();
    expect(save).toHaveBeenLastCalledWith(scope, { messageId: encodeId('101'), offset: 25 });

    await scrollHistoryTo(130);
    expect(component['atBottom']()).toBe(false);
    expect(component['showDownButton']()).toBe(true);
    expect(save).toHaveBeenLastCalledWith(scope, { messageId: encodeId('102'), offset: 20 });

    if (method === 'scroll') {
      await scrollHistoryTo(150);
    } else {
      await component['navigateDown']();
      await fixture.whenStable();
    }
    const clear = vi.spyOn(TestBed.inject(ReadingPositions), 'clearAfter').mockResolvedValue();
    expect(save).toHaveBeenLastCalledWith(scope, { after: encodeId('104') });
    setRead(1, encodeId('103'));
    expect(save).toHaveBeenLastCalledWith(scope, { after: encodeId('104') });
    expect(clear).not.toHaveBeenCalled();
    setRead(0, encodeId('104'));
    expect(clear).toHaveBeenCalledExactlyOnceWith(scope, encodeId('104'));
  });

  it.each([false, true])(
    'keeps a short manual scroll before following new arrivals again (arrival before scroll event: %s)',
    async (arrivalBeforeScroll) => {
      let height = 250;
      let top = 50;
      Object.defineProperties(scroll, {
        clientHeight: { value: 200 },
        scrollHeight: { get: () => height },
        scrollTop: { get: () => top, set: (value: number) => (top = Math.min(value, height - 200)) },
      });
      const first = fixture.nativeElement.querySelector('app-message') as HTMLElement;
      vi.spyOn(first, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -top, 300, 250));
      component.ionViewDidEnter();
      await settleMetadata();
      await component['trackScroll']();
      expect(component['atBottom']()).toBe(true);

      const arrive = async (id: string) => {
        height += 25;
        incoming.next({ ...testMessage, id: encodeId(id), clientGeneratedId: id });
        fixture.detectChanges();
        await fixture.whenStable();
      };
      component['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -20 }), scroll);
      scroll.scrollTop = 30;
      if (!arrivalBeforeScroll) await component['trackScroll'](true);
      await arrive('9007199254741007');
      if (arrivalBeforeScroll) await component['trackScroll'](true);
      await component['onScrollEnd']();
      expect(top).toBe(30);
      expect(component['showDownButton']()).toBe(true);

      component['noteReadingScroll'](new WheelEvent('wheel', { deltaY: 100 }), scroll);
      scroll.scrollTop = height;
      await component['trackScroll'](true);
      await component['onScrollEnd']();
      await arrive('9007199254741008');
      expect(top).toBe(height - 200);
      expect(component['showDownButton']()).toBe(false);
    },
  );

  it('saves the final reading position when a scrollbar drag continues after a pause', async () => {
    await openHistoryForResume(0, { rows: resumeRows(100, 107), rowHeight: () => 50, olderCursor: null });
    const content = (fixture.nativeElement as HTMLElement).querySelector('ion-content')!;
    const scrollbar = document.createElement('div');
    scrollbar.className = 'os-scrollbar';
    scrollbar.slot = 'fixed';
    const handle = document.createElement('div');
    const hasPointerCapture = vi.fn((id: number) => id === 1);
    handle.hasPointerCapture = hasPointerCapture;
    scrollbar.append(handle);
    content.append(scrollbar);

    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    const drag = async (event: string, top: number) => {
      handle.dispatchEvent(new PointerEvent(event, { bubbles: true, pointerId: 1 }));
      component['onScrollStart']();
      scroll.scrollTop = top;
      await component['onScroll']();
      await component['onScrollEnd']();
    };

    await drag('pointerdown', 65);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: testChat.id }), {
      messageId: encodeId('101'),
      offset: 35,
    });
    await drag('pointermove', 115);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: testChat.id }), {
      messageId: encodeId('102'),
      offset: 35,
    });
    hasPointerCapture.mockReturnValue(false);
    await drag('pointermove', 165);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('saves a reading scroll even when a layout measurement reaches the new position first', async () => {
    await openHistoryForResume(0, { rows: resumeRows(110, 111), rowHeight: () => 400 });
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    component['noteReadingScroll'](new WheelEvent('wheel', { deltaY: 420 }), scroll);
    scroll.scrollTop = 420;
    await component['trackScroll']();
    expect(component['visibleScrollAnchor']).toMatchObject({ messageId: encodeId('111') });
    component['onScrollStart']();
    await component['onScroll']();
    await component['onScrollEnd']();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: testChat.id }), {
      messageId: encodeId('111'),
      offset: 380,
    });
  });

  it('preserves explicit link-preview choices when editing a recovered message', async () => {
    realtime.connected.set(false);
    const url = 'https://example.com/';
    const body = {
      clientGeneratedId: crypto.randomUUID(),
      messageType: MessageType.text,
      attachmentIds: [],
      message: url,
      metadata: { linkPreviews: [{ url, status: LinkPreviewInputStatus.disabled }] },
    };
    const expiresAt = Date.now() + 3600000;
    const record = {
      expiresAt,
      save: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../../storage/outbox-storage').OutboxRecord;
    const outbox = TestBed.inject(MessageOutbox);
    outbox['restore'](record, {
      chatId: testChat.id,
      expiresAt,
      body,
      revision: 0,
      failed: false,
      retryable: true,
      cancelled: false,
    });
    const row = outbox.items().find((item) => item.clientGeneratedId === body.clientGeneratedId)!;
    expect(row.body.metadata?.linkPreviews).toEqual([{ url, status: LinkPreviewInputStatus.disabled }]);
    component['startEdit'](row);
    expect(component['hasEditChanges']()).toBe(false);
    component['updateDraft'](url + ' edited');
    await component['sendMessage']();
    expect(row.body.metadata?.linkPreviews).toEqual([{ url, status: LinkPreviewInputStatus.disabled }]);
    component['startEdit'](row);
    component['setLinkChoices']([]);
    expect(component['hasEditChanges']()).toBe(true);
    await component['sendMessage']();
    expect(row.body.metadata?.linkPreviews).toEqual([{ url, status: LinkPreviewInputStatus.enabled }]);
  });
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

  async function openStickers() {
    fixture.nativeElement.querySelector('.sticker-button').click();
    fixture.detectChanges();
    peer.expect('stickers.listFavorites').flush({ stickers: [] });
    peer.expect('stickers.listSubscribedPacks').flush({ packs: [] });
    peer.expect('stickers.listOwnedPacks').flush({ packs: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.debugElement.query(By.directive(StickerPicker));
  }

  it.each([false, true])(
    'settles an edit and refused recall in either order (recall first: %s)',
    async (recallFirst) => {
      const present = vi.fn();
      vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
        present,
      } as unknown as HTMLIonToastElement);
      const outbox = component['outbox'];
      const composition = { messageType: MessageType.text, attachmentIds: [] };
      const item = outbox.enqueueEdit(testMessage, undefined, '已确认的编辑', composition);
      const patch = peer.expect('messages.edit');
      outbox.edit(item, '尚未发出的下一版', composition);
      const recall = outbox.cancel(item);
      const deletion = peer.expect('messages.delete');
      fixture.detectChanges();
      const row = () => fixture.nativeElement.querySelector(`[data-message-id="${wireMessage.id}"]`);
      expect(row()).toBeNull();
      if (recallFirst) {
        deletion.error(RpcErrorCode.Forbidden);
        await recall;
        fixture.detectChanges();
        expect(row()?.textContent).toContain(testMessage.message);
        expect(outbox.hasUnfinishedChanges()).toBe(true);
      }
      patch.flush({ ...wireMessage, message: '已确认的编辑', isEdited: true });
      await item.operation;
      if (!recallFirst) {
        fixture.detectChanges();
        expect(row()).toBeNull();
        deletion.error(RpcErrorCode.Forbidden);
        await recall;
      }
      fixture.detectChanges();
      expect(row()?.textContent).toContain('已确认的编辑');
      expect(present).toHaveBeenCalledOnce();
      expect(outbox.hasUnfinishedChanges()).toBe(false);
      peer.expectNone('messages.edit');
      peer.expectNone('messages.delete');
    },
  );

  it('shows a stopped connection as text and keeps the pending message retry disabled', async () => {
    realtime.connected.set(false);
    realtime.failure.set(RpcConnectionFailure.HandshakeRejected);
    component['startEdit'](testMessage);
    component['updateDraft']('本地编辑');
    await component['sendMessage']();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const retry = root.querySelector<HTMLButtonElement>('.retry-button')!;
    expect(retry.disabled).toBe(true);
    retry.click();
    const status = root.querySelector('.conversation-heading .connection-status')!;
    expect(status.textContent.trim()).toBe('无法建立连接');
    expect(status.querySelector('button')).toBeNull();
    expect(root.querySelector('app-message')?.textContent).toContain('本地编辑');
    expect(component['outbox'].hasUnfinishedChanges()).toBe(true);
    peer.expectNone('messages.edit');
  });

  it('uses the presence line for disconnection and slow catch-up without remounting the presence or messages', async () => {
    const header = fixture.nativeElement.querySelector('.conversation-heading') as HTMLElement;
    const presence = header.querySelector('app-group-presence')!;
    const first = fixture.nativeElement.querySelector('app-message');
    realtime.connected.set(false);
    fixture.detectChanges();
    expect(header.querySelector('.connection-status')?.textContent?.trim()).toBe('正在重新连接…');
    expect(presence.classList.contains('status-hidden')).toBe(true);

    realtime.connected.set(true);
    const restored = component['conversation'].reconnect();
    const read = peer.expect('messages.list', { chatId: wireChat.id, after: wireMessage.id, max: 50 });
    vi.useFakeTimers();
    try {
      fixture.detectChanges();
      expect(header.querySelector('.connection-status')).toBeNull();
      vi.advanceTimersByTime(500);
      fixture.detectChanges();
      expect(header.querySelector('.connection-status')?.textContent?.trim()).toBe('正在同步消息…');
    } finally {
      vi.useRealTimers();
    }
    read.flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await restored;
    fixture.detectChanges();
    expect(header.querySelector('.connection-status')).toBeNull();
    expect(header.querySelector('app-group-presence')).toBe(presence);
    expect(presence.classList.contains('status-hidden')).toBe(false);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(first);
  });

  it('keeps the sticker picker and conversation DOM and restores scrolling across the three-column breakpoint', async () => {
    const picker = await openStickers();
    const grid = picker.nativeElement.querySelector('.sticker-grid');
    const libraryScroll = picker.nativeElement.querySelector('.sticker-library') as HTMLElement;
    const message = fixture.nativeElement.querySelector('app-message');
    const composer = component['composer']();
    component['updateDraft']('保留草稿');
    libraryScroll.scrollTop = 120;
    libraryScroll.dispatchEvent(new Event('scroll'));
    const wide = component['wide'];
    for (const matches of [true, false, true]) {
      Object.assign(wide, { matches });
      wide.dispatchEvent(new Event('change'));
      // JSDOM has no layout; simulate scrollTop being clamped during the layout change.
      libraryScroll.scrollTop = 0;
      fixture.detectChanges();
      expect(fixture.nativeElement.classList.contains('details-open')).toBe(matches);
      expect(fixture.nativeElement.querySelector('.sticker-panel').classList.contains('docked')).toBe(matches);
      expect(fixture.debugElement.query(By.directive(StickerPicker)).componentInstance).toBe(picker.componentInstance);
      expect(fixture.nativeElement.querySelector('.sticker-grid')).toBe(grid);
      expect(fixture.nativeElement.querySelector('.sticker-library')).toBe(libraryScroll);
      expect(libraryScroll.scrollTop).toBe(120);
      expect(fixture.nativeElement.querySelector('app-message')).toBe(message);
      expect(component['composer']()).toBe(composer);
      expect(component['draft']()).toBe('保留草稿');
    }
    peer.expectNone('stickers.listFavorites');
    fixture.nativeElement.querySelector('.sticker-panel ion-button').click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-sticker-picker')).toBeNull();
    expect(fixture.nativeElement.classList.contains('details-open')).toBe(false);
  });

  it('shares the right column with the information panel, including history navigation', async () => {
    component['largeScreen'].set(true);
    const panels = TestBed.inject(PanelNavigation);
    const paths = signal([`/chats/chat/${wireChat.id}/info`]);
    Object.defineProperty(panels, 'paths', { value: paths });
    panels.largeScreen.set(true);
    const close = vi.spyOn(panels, 'close').mockImplementation(async () => {
      paths.set([]);
      return true;
    });
    fixture.detectChanges();
    await openStickers();
    expect(close).toHaveBeenCalledOnce();
    expect(component['composer']()!.stickersVisible()).toBe(true);
    paths.set([`/chats/chat/${wireChat.id}/info`]);
    fixture.detectChanges();
    expect(component['composer']()!.stickersVisible()).toBe(false);
    expect(fixture.nativeElement.querySelector('app-sticker-picker')).toBeNull();
  });

  it('applies live restrictions without replacing the composer or draft, and resumes after restoration', async () => {
    component['updateDraft']('保留草稿');
    fixture.detectChanges();
    const composer = fixture.nativeElement.querySelector('app-message-composer');
    const row = fixture.nativeElement.querySelector('app-message');
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.readOnly,
      },
    });
    fixture.detectChanges();
    expect(component['composer']()!.restriction()).toBe(SpeakingMode.readOnly);
    expect(fixture.nativeElement.querySelector('app-message-composer')).toBe(composer);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(component['draft']()).toBe('保留草稿');
    await component['sendMessage']();
    peer.expectNone('messages.send');
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.unrestricted,
      },
    });
    expect(component['speakingRestriction']()).toBeUndefined();
    expect(component['draft']()).toBe('保留草稿');
  });

  it('immediately hides revoked messages, pins and composer even during scrolling while retaining the draft', () => {
    const chats = TestBed.inject(ChatStore);
    component['updateDraft']('local draft');
    pinMessage('201');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-message')).not.toBeNull();
    const composer = fixture.nativeElement.querySelector('app-message-composer');
    component['scrolling'].touchStart();
    component['scrolling'].scrollStart();
    chats['acceptReadStates']([
      {
        chatId: testChat.id,
        accessible: false,
        unreadCount: 0,
        unreadMentions: 0,
        unreadReactions: 0,
      },
    ]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-composer')).toBe(composer);
    expect(component['draft']()).toBe('local draft');
    expect(component['conversation'].error()).toBe(ConversationError.Open);
  });

  it('reopens the visible conversation when a sync-revoked chat is restored', async () => {
    const sync = TestBed.inject(MessageSync);
    const connection = TestBed.inject(Connection);
    vi.spyOn(sync, 'active').mockReturnValue(true);
    sync.receive({ type: ServerWsMessageType.messageSyncRevoked, payload: { chatId: testChat.id } }, connection);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBeNull();

    const reset = {
      type: ServerWsMessageType.messageSyncReset,
      payload: { chatId: testChat.id, reason: MessageSyncResetReason.noBaseline, cursor: 'rejoined' },
    } as const;
    sync.receive({ ...reset, payload: { ...reset.payload, chatId: encodeId('54321') } }, connection);
    await Promise.resolve();
    peer.expectNone('messageSync.page');

    sync.receive(reset, connection);
    const request = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId: 1, max: 50 });
    sync.receive(
      {
        type: ServerWsMessageType.messageSyncPageResult,
        payload: {
          chatId: testChat.id,
          requestId: 1,
          at: 'rejoined',
          page: {
            chatSettings: { showMembershipMessages: true, showUnreadMessageCount: false },
            membershipMessagePolicy: testChat.membershipMessagePolicy,
            messages: [testMessage],
          },
        },
      },
      connection,
    );
    request.flush({});
    await fixture.whenStable();
    expect(component['conversation'].error()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('app-message')).not.toBeNull();
  });

  it('reopens the current legacy conversation when an access delta confirms rejoin', async () => {
    const chats = TestBed.inject(ChatStore);
    const state = { chatId: testChat.id, unreadCount: 0, unreadMentions: 0, unreadReactions: 0 };
    chats['acceptReadStates']([{ ...state, accessible: false }]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBeNull();
    peer.expectNone('messages.list');

    chats['acceptReadStates']([{ ...state, accessible: true }]);
    const request = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 });
    request.flush({
      chatSettings: { showMembershipMessages: true },
      membershipMessagePolicy: testChat.membershipMessagePolicy,
      messages: [wireMessage],
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-message')).not.toBeNull();
  });

  it('discards a held thread root on revocation without affecting a different thread', async () => {
    const chats = TestBed.inject(ChatStore);
    const rootId = encodeId('100');
    fixture.componentRef.setInput('threadId', '100');
    component['conversation'].reset(testChat.id, rootId);
    const loading = component['loadThreadRoot']();
    const held = peer.expect('messages.get', { chatId: wireChat.id, messageId: '100' });
    const state = {
      chatId: testChat.id,
      threadId: encodeId('101'),
      accessible: false,
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    };
    chats['acceptReadStates']([state]);
    expect(component['accessible']()).toBe(true);
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, id: rootId, message: 'protected root' },
    });
    expect(component['threadRoot']()?.message).toBe('protected root');
    chats['acceptReadStates']([{ ...state, threadId: rootId }]);
    expect(component['threadRoot']()).toBeUndefined();
    expect(component['canSendMessage']()).toBe(false);
    held.flush({ ...wireMessage, id: '100', message: 'stale root' });
    await loading;
    chats['acceptReadStates']([{ ...state, threadId: rootId, accessible: true }]);
    expect(component['threadRoot']()).toBeUndefined();
  });

  it('distinguishes new threads, existing replies and editing the root under replies-only restrictions', () => {
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.repliesOnly,
      },
    });
    expect(component['canSendMessage']()).toBe(false);
    fixture.componentRef.setInput('threadId', wireMessage.id);
    expect(component['canSendMessage']()).toBe(false);
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, threadInfo: { replyCount: 1 } },
    });
    expect(component['canSendMessage']()).toBe(true);
    component['editTarget'].set(testMessage);
    expect(component['speakingRestriction']()).toBe(SpeakingMode.repliesOnly);
    component['editTarget'].set({ ...testMessage, replyRootId: testMessage.id });
    expect(component['speakingRestriction']()).toBeUndefined();
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.readOnly,
      },
    });
    expect(component['speakingRestriction']()).toBe(SpeakingMode.readOnly);
  });

  it('keeps replies-only permission after unsubscribing, but revokes it when the thread loses its replies', async () => {
    const store = TestBed.inject(ChatStore);
    const rootId = encodeId('100');
    const thread = {
      chatId: testChat.id,
      chatKind: testChat.kind,
      chatName: '测试群',
      threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
      replyCount: 100,
      subscribedAt: testMessage.createdAt,
      lastReplyAt: testMessage.createdAt,
      archived: false,
      unreadCount: 0,
    };
    store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
    fixture.componentRef.setInput('threadId', '100');
    // The root is outside the loaded message window; its preview comes from the thread list.
    component['conversation'].reset(testChat.id, rootId);
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: { chatId: testChat.id, speakingMode: SpeakingMode.repliesOnly },
    });
    await component['loadThreadRoot']();
    expect(component['loadedThreadRoot']()).toBeUndefined();
    expect(component['canSendMessage']()).toBe(true);
    const root = component['threadRoot']();
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: { chatId: testChat.id, threadRootId: rootId, status: { subscribed: false, archived: false } },
    });
    expect(store.thread(rootId)).toBeUndefined();
    expect(component['threadRoot']()).toBe(root);
    expect(component['topicMessageCount']()).toBe(101);
    expect(component['canSendMessage']()).toBe(true);
    expect(component['speakingRestriction']()).toBeUndefined();

    const readVersion = store.snapshot();
    const subscriptionVersion = store.subscriptionSnapshot();
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 0, lastReplyAt: testMessage.createdAt },
    });
    expect(component['canSendMessage']()).toBe(false);
    expect(component['topicMessageCount']()).toBe(1);
    store.acceptThreads([thread], readVersion, subscriptionVersion);
    expect(component['canSendMessage']()).toBe(false);
    peer.verify();
  });

  it.each([false, true])(
    'updates a separately fetched root when replies disappear (during read: %s)',
    async (duringRead) => {
      const rootId = encodeId('100');
      fixture.componentRef.setInput('threadId', '100');
      component['conversation'].reset(testChat.id, rootId);
      component['draft'].set('保留草稿');
      events.next({
        type: ServerWsMessageType.groupSpeakingModeChanged,
        payload: { chatId: testChat.id, speakingMode: SpeakingMode.repliesOnly },
      });
      const loading = component['loadThreadRoot']();
      const read = peer.expect('messages.get', { chatId: wireChat.id, messageId: '100' });
      const update = (replyCount: number) =>
        events.next({
          type: ServerWsMessageType.threadUpdate,
          payload: { chatId: testChat.id, threadRootId: rootId, replyCount, lastReplyAt: testMessage.createdAt },
        });
      if (duringRead) update(0);
      read.flush({ ...wireMessage, id: '100', threadInfo: { replyCount: 1 } });
      await loading;
      if (!duringRead) {
        expect(component['canSendMessage']()).toBe(true);
        update(0);
      }
      expect(component['canSendMessage']()).toBe(false);
      expect(component['topicMessageCount']()).toBe(1);
      expect(component['threadRoot']()?.message).toBe(testMessage.message);
      expect(component['draft']()).toBe('保留草稿');
      update(1);
      expect(component['canSendMessage']()).toBe(true);
      peer.verify();
    },
  );

  it('keeps a live root edit when its earlier detail response arrives late', async () => {
    const rootId = encodeId('100');
    fixture.componentRef.setInput('threadId', '100');
    component['conversation'].reset(testChat.id, rootId);
    const loading = component['loadThreadRoot']();
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, id: rootId, message: '新内容', threadInfo: { replyCount: 2 } },
    });
    peer.expect('messages.get', { chatId: wireChat.id, messageId: '100' }).flush({
      ...wireMessage,
      id: '100',
      threadInfo: { replyCount: 1 },
    });
    await loading;
    expect(component['threadRoot']()?.message).toBe('新内容');
    expect(component['topicMessageCount']()).toBe(3);
  });

  it('uses list-cached DM information without fetching group permissions, but still loads group details', async () => {
    const store = TestBed.inject(ChatStore);
    store.invalidate();
    store.remember([{ ...testChat, kind: GroupKind.dm }]);
    await component['loadChatInfo']();
    peer.expectNone('groups.get');
    store.remember([testChat]);
    const loading = component['loadChatInfo']();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, speakingMode: SpeakingMode.readOnly });
    await loading;
    expect(component['canSendMessage']()).toBe(false);
  });

  it('retains draft and message nodes while selecting, enforces 100 items, and freezes the submitted selection', () => {
    component['draft'].set('unfinished draft');
    const node = fixture.nativeElement.querySelector('app-message');
    component['beginSelection'](testMessage);
    for (let index = 0; index < 105; index++)
      component['toggleSelection']({ ...testMessage, id: encodeId(String(100 + index)) });
    expect(component['selectedMessages']().size).toBe(100);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(node);
    expect(fixture.nativeElement.querySelector('app-message-composer').hidden).toBe(true);
    component['forwardSelection']();
    expect(component['forwardSources']()).toHaveLength(100);
    component['toggleSelection'](testMessage);
    expect(component['forwardSources']()).toHaveLength(100);
    component['forwardSources'].set([]);
    component['cancelSelection']();
    fixture.detectChanges();
    expect(component['draft']()).toBe('unfinished draft');
    expect(fixture.nativeElement.querySelector('app-message')).toBe(node);
  });

  function selectionMessages(first: number, last: number) {
    return Array.from({ length: last - first + 1 }, (_, index) => {
      const id = String(first + index);
      return { ...wireMessage, id, clientGeneratedId: `selection-${id}` };
    });
  }

  async function openSelectionMessages(
    messages: (typeof wireMessage)[],
    { newerCursor, height = 170 }: { newerCursor?: string; height?: number } = {},
  ) {
    const loading = component['conversation'].open(encodeId(messages[0].id));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: messages[0].id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages,
      newerCursor,
    });
    await loading;
    await fixture.whenStable();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    component['entered'] = true;
    component['clearPosition']();
    Object.defineProperties(scroll, {
      clientHeight: { value: height },
      scrollHeight: { value: 1200, configurable: true },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, height));
    measureSelectionMessages();
  }

  function measureSelectionMessages() {
    fixture.detectChanges();
    for (const row of (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
      'app-message[data-message-id]',
    )) {
      const top = (Number(row.dataset['messageId']) - 100) * 100;
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top - scroll.scrollTop, 300, 100));
    }
  }

  it('extends selection in both directions through offscreen and paginated messages', async () => {
    const messages = selectionMessages(100, 109);
    messages[8].messageType = MessageType.system;
    await openSelectionMessages(messages, { newerCursor: '109' });
    const items = component['conversation'].items();
    component['beginSelection'](items[6]);
    component['toggleSelection'](items[4]);
    scroll.scrollTop = 450;
    await component['trackScroll']();
    fixture.detectChanges();
    const control: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');
    const button = control.querySelector<HTMLElement>('ion-button')!;
    expect(control.classList.contains('ion-display-none')).toBe(true);

    scroll.scrollTop = 750;
    fixture.nativeElement.querySelector('ion-content').dispatchEvent(new CustomEvent('ionScroll'));
    await fixture.whenStable();
    component['scrolling'].scrollEnd();
    fixture.detectChanges();
    expect(control.classList.contains('ion-display-none')).toBe(false);
    expect(control.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.querySelector('ion-icon[slot="start"]')).not.toBeNull();
    expect(button.textContent?.trim()).toBe('选择到这里 +2');

    const pagination = vi.spyOn(component['conversation'], 'load');
    scroll.scrollTop = 790;
    await component['onScroll']();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: '109' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: selectionMessages(110, 115),
    });
    await pagination.mock.results[0].value;
    Object.defineProperty(scroll, 'scrollHeight', { value: 1600 });
    measureSelectionMessages();

    // The latest row has just entered the viewport, before the next scroll event.
    scroll.scrollTop = 965;
    button.click();
    await fixture.whenStable();
    fixture.detectChanges();
    const selectedIds = () =>
      [...component['selectedMessages']().values()].map((source) => decodeId(forwardSourceMessage(source)!.id)).sort();
    expect(selectedIds()).toEqual(['104', '106', '107', '109', '110', '111']);
    expect(control.classList.contains('ion-display-none')).toBe(true);

    scroll.scrollTop = 135;
    await component['onScroll']();
    fixture.detectChanges();
    expect(control.classList.contains('selection-range-top')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +3');
    button.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(selectedIds()).toEqual(['101', '102', '103', '104', '106', '107', '109', '110', '111']);
    expect(control.classList.contains('ion-display-none')).toBe(true);
  });

  it('keeps the current range button on a small reversal and moves it when a farther opposite endpoint appears', async () => {
    await openSelectionMessages(selectionMessages(100, 109), { height: 240 });
    component['beginSelection'](component['conversation'].items()[4]);
    scroll.scrollTop = 250;
    await component['trackScroll']();
    const button: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');

    scroll.scrollTop = 360;
    await component['onScroll']();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +1');

    scroll.scrollTop = 340;
    await component['onScroll']();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +1');

    scroll.scrollTop = 295;
    await component['onScroll']();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-top')).toBe(true);
    expect(button.classList.contains('selection-range-bottom')).toBe(false);
    expect(button.textContent?.trim()).toBe('选择到这里 +2');
    expect(fixture.nativeElement.querySelectorAll('app-selection-range-button')).toHaveLength(1);
  });

  it('offers the newer range on reaching the bottom with an already-visible latest message', async () => {
    await openSelectionMessages(selectionMessages(100, 109), { height: 360 });
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000 });
    component['beginSelection'](component['conversation'].items()[8]);
    scroll.scrollTop = 640;
    await component['trackScroll']();
    const button: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');

    scroll.scrollTop = 570;
    await component['onScroll']();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-top')).toBe(true);

    scroll.scrollTop = 600;
    await component['onScroll']();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-top')).toBe(true);

    scroll.scrollTop = 640;
    await component['onScroll']();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +1');
  });

  it('shows the newer range when a layout read precedes the scroll event', async () => {
    await openSelectionMessages(selectionMessages(100, 109));
    component['beginSelection'](component['conversation'].items()[3]);
    scroll.scrollTop = 275;
    await component['trackScroll']();
    const content: HTMLElement = fixture.nativeElement.querySelector('ion-content');
    const button: HTMLElement = fixture.nativeElement.querySelector('app-selection-range-button');

    scroll.scrollTop = 440;
    content.dispatchEvent(new CustomEvent('ionScrollStart'));
    await component['trackScroll']();
    expect(button.classList.contains('ion-display-none')).toBe(true);

    content.dispatchEvent(new CustomEvent('ionScroll'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(button.classList.contains('selection-range-bottom')).toBe(true);
    expect(button.textContent?.trim()).toBe('选择到这里 +3');
  });

  it('shows remaining slots and only allows selecting a complete range within the limit', async () => {
    await openSelectionMessages(selectionMessages(100, 109));
    component['beginSelection'](component['conversation'].items()[0]);
    for (let id = 1; id <= 98; id++) component['toggleSelection']({ ...testMessage, id: encodeId(String(id)) });
    const selected = component['selectedMessages']();
    expect(selected.size).toBe(99);
    scroll.scrollTop = 0;
    await component['trackScroll']();
    scroll.scrollTop = 240;
    await component['onScroll']();
    fixture.detectChanges();
    const control = fixture.debugElement.query(By.css('app-selection-range-button'));
    const button = control.query(By.css('ion-button'));
    expect(button.componentInstance.disabled).toBe(true);
    expect(button.nativeElement.textContent.trim()).toBe('还可选 1 条');
    button.nativeElement.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['selectedMessages']()).toBe(selected);

    scroll.scrollTop = 20;
    await component['onScroll']();
    fixture.detectChanges();
    expect(button.componentInstance.disabled).toBe(false);
    expect(button.nativeElement.textContent.trim()).toBe('选择到这里 +1');

    // The viewport can change between the rendered count and the click.
    scroll.scrollTop = 120;
    button.nativeElement.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['selectedMessages']()).toBe(selected);
    expect(button.componentInstance.disabled).toBe(true);

    scroll.scrollTop = 20;
    await component['onScroll']();
    fixture.detectChanges();
    button.nativeElement.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['selectedMessages']().size).toBe(100);
    expect(component['isSelected'](encodeId('101'), 'selection-101')).toBe(true);
    expect(control.nativeElement.classList.contains('ion-display-none')).toBe(true);
  });

  it('Escape leaves multi-selection without reaching the page-level navigation shortcut', async () => {
    component['beginSelection'](testMessage);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    fixture.nativeElement.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(component['selecting']()).toBe(false));
    expect(component['selectedMessages']().size).toBe(0);
  });

  it('clears only mention targets as scrolling advances the read cursor', () => {
    component['mentionJumpIds'].set([encodeId('201'), encodeId('202')]);
    component['reactionJumpIds'].set([encodeId('302'), encodeId('301')]);
    const changes = TestBed.inject(ChatStore) as unknown as {
      changes: { next: (change: object) => void };
    };
    changes.changes.next({
      kind: ChatChangeKind.Read,
      chatId: testChat.id,
      readThrough: encodeId('201'),
    });
    expect(component['mentionJumpIds']()).toEqual([encodeId('202')]);
    expect(component['reactionJumpIds']()).toEqual([encodeId('302'), encodeId('301')]);
    changes.changes.next({
      kind: ChatChangeKind.Read,
      chatId: testChat.id,
      readThrough: encodeId('301'),
    });
    expect(component['reactionJumpIds']()).toEqual([encodeId('302'), encodeId('301')]);
  });

  it('keeps a one-item multi-selection eligible for forwarding and removes recalled selections', () => {
    component['beginSelection'](testMessage);
    component['forwardSelection']();
    expect(component['forwardSources']()).toEqual([testMessage]);
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    expect(component['selectedMessages']().size).toBe(0);
    expect(component['forwardSources']()).toEqual([testMessage]);
    component['forwardSources'].set([]);
    component['cancelSelection']();
  });

  it('allows a selected invite to be forwarded only as part of a merge', () => {
    const invite = { ...testMessage, id: encodeId('902'), messageType: MessageType.invite };
    component['beginSelection'](invite);
    component['forwardSelection']();
    expect(component['forwardSources']()).toEqual([]);
    expect(component['selectedMessages']().get(invite.id)).toBe(invite);

    component['toggleSelection'](testMessage);
    component['forwardSelection']();
    expect(component['forwardSources']()).toEqual([invite, testMessage]);
    expect(component['forwardError']()).toBeUndefined();
  });

  it('recalls multiple selected messages in one request and applies the response without a WebSocket echo', async () => {
    const second = { ...testMessage, id: encodeId('902'), clientGeneratedId: 'second' };
    component['beginSelection'](testMessage);
    component['toggleSelection'](second);
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    const request = peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    expect(request.params).toEqual({ chatId: wireChat.id, messageIds: [wireMessage.id, '902'] });
    peer.expectNone('messages.delete');
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id, '902'], complete: true, threadRootIds: [] });
    await recall;
    expect(component['recallResult']()).toEqual({ succeeded: 2, failed: 0 });
    expect(component['selecting']()).toBe(false);
    expect(component['rows']().some((row) => row.message.id === testMessage.id)).toBe(false);
  });

  it('preserves the entire selection when a batch is rejected', async () => {
    component['beginSelection'](testMessage);
    component['toggleSelection']({ ...testMessage, id: encodeId('902'), clientGeneratedId: 'second' });
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Forbidden);
    await recall;
    expect(component['recallResult']()).toEqual({ succeeded: 0, failed: 2 });
    expect(component['selectedMessages']().size).toBe(2);
  });

  it('does not let a late batch response change a new selection', async () => {
    component['beginSelection'](testMessage);
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    const request = peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    component['cancelSelection']();
    const second = { ...testMessage, id: encodeId('902'), clientGeneratedId: 'second' };
    component['beginSelection'](second);
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect([...component['selectedMessages']().values()]).toEqual([second]);
    expect(component['recallResult']()).toBeUndefined();
    expect(component['recalling']()).toBe(false);
  });

  async function acknowledgedSelection(messageType = MessageType.text) {
    const item = TestBed.inject(MessageOutbox).enqueue(testChat.id, undefined, 'queued', {
      messageType,
      attachmentIds: [],
    });
    const response = { ...wireMessage, id: '901', messageType, clientGeneratedId: item.clientGeneratedId };
    peer.expect('messages.send', (params) => params['chatId'] === wireChat.id).flush(response);
    await item.operation;
    component['beginSelection'](item);
    return { item, response };
  }

  it('keeps a rejected queued recall selected and reports success only after a successful retry', async () => {
    const { item } = await acknowledgedSelection();
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    await Promise.resolve();
    peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Forbidden);
    await recall;
    expect(component['recallResult']()).toEqual({ succeeded: 0, failed: 1 });
    expect(component['selectedMessages']().size).toBe(1);
    expect(component['canRecallSelection']()).toBe(true);
    expect(item.cancelled()).toBe(false);
    component['recallSelection']();
    const retry = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    await Promise.resolve();
    peer
      .expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id)
      .flush({ chatId: wireChat.id, messageIds: ['901'], complete: true, threadRootIds: [] });
    await retry;
    expect(component['recallResult']()).toEqual({ succeeded: 1, failed: 0 });
    expect(component['selecting']()).toBe(false);
  });

  it('waits for selected audio publication and then confirms its server deletion', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    await Promise.resolve();
    expect(component['recalling']()).toBe(true);
    expect(component['recallResult']()).toBeUndefined();
    expect(item.cancelled()).toBe(false);
    peer.expectNone('messages.deleteMany');
    peer.expectNone('messages.delete');
    incoming.next(item.confirmed()!);
    await Promise.resolve();
    (await peer.expectAsync('messages.deleteMany', (params) => params['chatId'] === wireChat.id)).flush({
      chatId: wireChat.id,
      messageIds: ['901'],
      complete: true,
      threadRootIds: [],
    });
    await recall;
    expect(component['recallResult']()).toEqual({ succeeded: 1, failed: 0 });
  });

  it('does not issue a late bulk recall after leaving a selection that waits for audio publication', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    component['cancelSelection']();
    incoming.next(item.confirmed()!);
    await recall;
    peer.expectNone('messages.deleteMany');
    peer.expectNone('messages.delete');
    expect(component['recallResult']()).toBeUndefined();
    expect(item.cancelled()).toBe(false);
  });

  it('batches published audio with other selected messages and skips remote recalls during the wait', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    component['toggleSelection'](testMessage);
    const other = { ...testMessage, id: encodeId('903'), clientGeneratedId: 'other-selected' };
    component['toggleSelection'](other);
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    peer.expectNone('messages.deleteMany');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...other, isDeleted: true } });
    incoming.next(item.confirmed()!);
    await Promise.resolve();
    const request = await peer.expectAsync('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    expect(request.params).toEqual({ chatId: wireChat.id, messageIds: ['901', wireMessage.id] });
    request.flush({ chatId: wireChat.id, messageIds: ['901', wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect(component['recallResult']()).toEqual({ succeeded: 2, failed: 0 });
    expect(component['selecting']()).toBe(false);
  });

  it('keeps an audio publication failure selected while recalling the ready messages in one batch', async () => {
    const { item } = await acknowledgedSelection(MessageType.audio);
    vi.spyOn(TestBed.inject(MessageOutbox), 'waitForPublication').mockRejectedValue(new Error('publication timeout'));
    component['toggleSelection'](testMessage);
    component['recallSelection']();
    const recall = component['confirmRecallSelection'](new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
    await Promise.resolve();
    const request = peer.expect('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    expect(request.params).toEqual({ chatId: wireChat.id, messageIds: [wireMessage.id] });
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect(component['recallResult']()).toEqual({ succeeded: 1, failed: 1 });
    expect([...component['selectedMessages']().values()]).toEqual([item]);
    expect(item.cancelled()).toBe(false);
  });

  it.each([undefined, wireMessage.id])('ignores DM mention/reply navigation for thread %s', async (threadId) => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.componentRef.setInput('threadId', threadId);

    component['mentionJumpIds'].set([testMessage.id]);
    expect(component['canJumpMention']()).toBe(false);
    await component['enterMentionSession']();
    peer.expectNone('chats.listMentions');
    expect(component['mentionJumpIds']()).toEqual([]);
  });

  it('hides skeleton avatars and collapses message details for dm chats when the preference is off', async () => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    dmDetails.set(false);
    component['conversation'].reset();
    fixture.destroy();
    fixture = TestBed.createComponent(ConversationPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.message-skeleton-avatar')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('app-message-list-skeleton .chat-row.no-details')).toHaveLength(6);
    dmDetails.set(true);
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('app-message-list-skeleton .sent .message-skeleton-avatar'),
    ).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton .chat-row.no-details')).toBeNull();
    avatars.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.message-skeleton-avatar')).toHaveLength(6);
    avatars.set(false);
    dmDetails.set(false);
    request.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message .chat-row.no-details')).not.toBeNull();
    dmDetails.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message .chat-row.no-details')).toBeNull();
  });

  it('opens search from the conversation toolbar', () => {
    const button = [...fixture.nativeElement.querySelectorAll('ion-header ion-button')].find(
      (element) => element.querySelector('ion-icon')?.icon === component['toolbarIcons'].searchOutline,
    );
    expect(button).toBeDefined();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'search']);
  });

  it('offers topic forwarding only while the topic holds at most 100 messages', async () => {
    await enterThread();
    await settleMetadata();
    const forwardButton = () =>
      [...fixture.nativeElement.querySelectorAll('ion-header ion-button')].find(
        (element: HTMLElement) => element.querySelector('ion-icon')?.icon === component['toolbarIcons'].forwardOutline,
      );
    const update = (replyCount: number) =>
      events.next({
        type: ServerWsMessageType.threadUpdate,
        payload: {
          chatId: testChat.id,
          threadRootId: encodeId('100'),
          replyCount,
          lastReplyAt: '2026-10-22T00:00:00Z',
        },
      });
    update(99);
    fixture.detectChanges();
    expect(forwardButton()).toBeDefined();
    forwardButton()!.click();
    expect(component['topicForwardOpen']()).toBe(true);
    component['topicForwardOpen'].set(false);
    update(100);
    fixture.detectChanges();
    expect(forwardButton()).toBeUndefined();
  });

  it('goes back through real history from the mobile header', () => {
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const button = fixture.nativeElement.querySelector(
      ':scope > ion-header ion-buttons[slot="start"] ion-button',
    ) as HTMLElement;
    button.click();
    expect(back).toHaveBeenCalledOnce();
  });

  it('shows the parent-chat button for a directly opened thread', async () => {
    await enterThread();
    await settleMetadata();
    expect(component['showBackToChat']()).toBe(true);
  });

  it('returns a directly opened conversation to the list without leaving the app', () => {
    vi.mocked(TestBed.inject(IonRouterOutlet).canGoBack).mockReturnValue(false);
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateBack').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector(
      ':scope > ion-header ion-buttons[slot="start"] ion-button',
    ) as HTMLElement;
    button.click();
    expect(back).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/chats'], { replaceUrl: true });
  });

  it('returns a directly opened thread to its parent conversation', async () => {
    await enterThread();
    await settleMetadata();
    vi.mocked(TestBed.inject(IonRouterOutlet).canGoBack).mockReturnValue(false);
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateBack').mockResolvedValue(true);
    component['back']();
    expect(back).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], { replaceUrl: true });
  });

  it('returns a thread to its root message from the top-right desktop button', async () => {
    await enterThread();
    await settleMetadata();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector(
      'ion-buttons.ion-hide-md-down[slot="end"] .parent-chat-button',
    ) as HTMLElement;
    expect(button).toBeTruthy();
    expect(fixture.nativeElement.querySelector('ion-buttons[slot="start"] .parent-chat-button')).toBeNull();
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(testChat.id, undefined, encodeId('100')),
    });
  });

  it('keeps the parent-chat action visible in the collapsed mobile toolbar and navigates forward', async () => {
    await enterThread();
    await settleMetadata();
    component['compactToolbar'].set(true);
    fixture.detectChanges();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector(
      'ion-buttons.ion-hide-md-up[slot="end"] .parent-chat-button',
    ) as HTMLElement;
    expect(button).toBeTruthy();
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(testChat.id, undefined, encodeId('100')),
    });
  });

  it('does not show parent-chat navigation in a regular conversation', () => {
    expect(fixture.nativeElement.querySelector('.parent-chat-button')).toBeNull();
  });

  it('opens the collapsed group toolbar actions from the overflow button', () => {
    const present = vi.spyOn(IonPopover.prototype, 'present').mockResolvedValue();
    component['groupVisibleActions'].set(0);
    fixture.detectChanges();
    const button: HTMLElement = fixture.nativeElement.querySelector('.group-actions .overflow-action');
    expect(button.classList.contains('collapsed-action')).toBe(false);
    button.click();
    expect(present).toHaveBeenCalledOnce();
  });

  it('gives full group counts priority and progressively collapses and restores actions', () => {
    const title: HTMLElement = fixture.nativeElement.querySelector('.conversation-title');
    const actions: HTMLElement = fixture.nativeElement.querySelector('.group-actions');
    const text = title.lastElementChild as HTMLElement;
    const buttons = [...actions.querySelectorAll<HTMLElement>('ion-button')];
    const widths = [44, 44, 52, 32];
    buttons.forEach((button, index) => {
      Object.defineProperty(button, 'offsetWidth', { value: widths[index], configurable: true });
      button.style.margin = '0';
    });
    const renderedWidth = () =>
      widths.slice(0, component['groupVisibleActions']()).reduce((a, b) => a + b, 0) +
      (component['groupVisibleActions']() < 3 ? 32 : 0);
    Object.defineProperty(actions, 'offsetWidth', { get: renderedWidth, configurable: true });
    Object.defineProperty(title, 'clientWidth', { get: () => 432 - renderedWidth(), configurable: true });
    Object.defineProperty(title.firstElementChild, 'offsetWidth', { value: 32, configurable: true });
    const range = document.createRange();
    Object.defineProperty(range, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 200, 20) });
    vi.spyOn(document, 'createRange').mockReturnValue(range);
    const counts = document.createElement('span');
    counts.className = 'group-counts';
    counts.style.columnGap = '8px';
    counts.innerHTML = '<span></span><span></span>';
    text.append(counts);
    let naturalWidth = 240;
    Object.defineProperty(counts.children[0], 'scrollWidth', { get: () => naturalWidth - 88 });
    Object.defineProperty(counts.children[1], 'scrollWidth', { value: 80 });
    for (const [natural, visible] of [
      [240, 3],
      [270, 2],
      [300, 1],
      [380, 0],
      [300, 1],
      [240, 3],
    ]) {
      naturalWidth = natural;
      component['measureToolbar']();
      fixture.detectChanges();
      expect(component['groupVisibleActions']()).toBe(visible);
      expect(buttons.slice(0, 3).filter((button) => !button.classList.contains('collapsed-action'))).toHaveLength(
        visible,
      );
      component['measureToolbar']();
      expect(component['groupVisibleActions']()).toBe(visible);
    }
  });

  it('shares mute updates with the list and reflects websocket changes without another detail request', async () => {
    const muting = component['toggleMute']();
    await component['toggleMute'](); // A second tap while busy must not submit a duplicate.
    await vi.waitFor(() => {
      const request = peer.expect('groups.updateNotificationSetting', (params) => params['chatId'] === wireChat.id);
      expect(request.params).toEqual({ chatId: wireChat.id, mode: 'temporarilyMuted', durationSeconds: 3600 });
      request.flush({ mutedUntil: '9999-12-31T23:59:59Z', archived: false });
    });
    await muting;
    expect(component['muted']()).toBe(true);
    expect(TestBed.inject(ChatStore).chatState(testChat.id)?.mutedUntil).toBe('9999-12-31T23:59:59Z');
    events.next({
      type: ServerWsMessageType.chatNotificationSettingChanged,
      payload: {
        chatId: testChat.id,
        kind: GroupKind.group,
        archived: false,
        mutedUntil: undefined,
        muteOverride: false,
        isMuted: false,
      },
    });
    expect(component['muted']()).toBe(false);
  });

  it('uses shared mute state and can unmute from the conversation', async () => {
    const store = TestBed.inject(ChatStore);
    store.acceptChats([{ ...testChat, mutedUntil: '9999-12-31T23:59:59Z' }], store.snapshot());
    expect(fixture.componentInstance['muted']()).toBe(true);
    vi.mocked(IonActionSheet.prototype.onDidDismiss).mockResolvedValueOnce({
      role: 'selected',
      data: { mode: 'alwaysUnmuted' },
    });
    const unmuting = fixture.componentInstance['toggleMute']();
    await vi.waitFor(() =>
      peer
        .expect('groups.updateNotificationSetting', (params) => params['chatId'] === wireChat.id)
        .flush({ mutedUntil: null, muteOverride: false }),
    );
    await unmuting;
    expect(fixture.componentInstance['muted']()).toBe(false);
  });

  it.each(['forward', 'back'] as const)(
    'animates the toolbar separately from content when navigating %s',
    (direction) => {
      const page: HTMLElement = fixture.nativeElement;
      page.classList.add('ion-page');
      const content = page.querySelector<HTMLElement>(':scope > ion-content')!;
      const title = page.querySelector<HTMLElement>(':scope > ion-header ion-title')!;
      expect(content).not.toBeNull();
      expect(title).not.toBeNull();
      const other = document.createElement('div');
      const animation = iosTransitionAnimation(document.createElement('div'), {
        baseEl: document.createElement('div'),
        enteringEl: direction === 'forward' ? page : other,
        leavingEl: direction === 'forward' ? other : page,
        direction,
      });
      const parts = [animation];
      for (const part of parts) parts.push(...part.childAnimations);
      const contentAnimation = parts.find((part) => part.elements.includes(content))!;
      const titleAnimation = parts.find((part) => part.elements.includes(title))!;
      expect(titleAnimation).not.toBe(contentAnimation);
      expect(contentAnimation.getKeyframes().some((frame) => frame['transform'])).toBe(true);
      expect(titleAnimation.getKeyframes().some((frame) => frame['transform'] && frame['opacity'] != null)).toBe(true);
      animation.destroy();
    },
  );

  function typeText(text: string) {
    const textarea = fixture.debugElement.query(By.directive(IonTextarea));
    expect((textarea.componentInstance as IonTextarea).disabled).toBeFalsy();
    textarea.nativeElement.value = text;
    textarea.nativeElement.dispatchEvent(new CustomEvent('ionInput', { bubbles: true, detail: { value: text } }));
    fixture.detectChanges();
  }

  function pendingUpload(fileName = 'edit.png') {
    const result = deferred<SnowflakeID | undefined>();
    const state = signal<{ status: UploadStatus; progress: number; id?: SnowflakeID }>({
      status: UploadStatus.Uploading,
      progress: 0.25,
    });
    const upload = {
      file: new File(['photo'], fileName, { type: 'image/png' }),
      url: `data:image/png;base64,iVBORw0KGgo=#${encodeURIComponent(fileName)}`,
      purpose: AttachmentUploadPurpose.media,
      state,
      preview: () => undefined,
      retry: vi.fn(() => result.promise),
      dispose: vi.fn(),
    };
    return {
      upload: upload as unknown as AttachmentUpload,
      progress(value: number) {
        state.update((current) => ({ ...current, progress: value }));
      },
      finish(id: SnowflakeID) {
        state.set({ status: UploadStatus.Ready, progress: 1, id });
        result.resolve(id);
      },
    };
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
    subscriptions.update((statuses) => new Map(statuses).set(encodeId(rootId), { subscribed: false, archived: false }));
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
    if (threadId) {
      for (const req of peer.match('messages.get')) req.flush({ ...wireMessage, id: decodeId(threadId) });
      peer.expectNone('chats.getUnreadStates');
    }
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
    await fixture.whenStable();
  }

  it.each(['loading', 'failed'])(
    'accepts input and renders a send before the initial page is available: %s',
    async (state) => {
      component['conversation'].reset();
      fixture.destroy();
      fixture = TestBed.createComponent(ConversationPage);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('id', wireChat.id);
      fixture.detectChanges();
      const initial = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
      if (state === 'failed') {
        initial.error(RpcErrorCode.Unavailable);
        await fixture.whenStable();
        expect(component['conversation'].error()).toBe(ConversationError.Open);
      } else {
        expect(component['conversation'].loading()).toBe(true);
      }
      expect(component['conversation'].page()).toBeUndefined();
      typeText('页面未加载也能发送');
      expect(component['draft']()).toBe('页面未加载也能发送');
      const send: HTMLButtonElement = fixture.nativeElement.querySelector('.send-button');
      expect(send.disabled).toBe(false);
      send.click();
      fixture.detectChanges();
      const item = component['outbox'].items()[0];
      const operation = item.operation;
      const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(request.params?.['message']).toBe('页面未加载也能发送');
      expect(component['conversation'].page()).toBeUndefined();
      expect(component['draft']()).toBe('');
      expect(component['rows']()).toHaveLength(1);
      const local = fixture.debugElement.query(By.directive(Message));
      expect(local.nativeElement.textContent).toContain('页面未加载也能发送');
      expect((local.componentInstance as Message<MessageContent>).delivery()).toBe(MessageDelivery.Sending);
      expect(component['pendingNavigation']()?.type).toBe(ConversationTargetKind.Latest);
      const latest = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
      typeText('继续输入下一条');
      expect((fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).disabled).toBe(false);
      latest.error(RpcErrorCode.Unavailable);
      if (state === 'loading')
        initial.flush({ chatSettings: { showMembershipMessages: true }, messages: [wireMessage] });
      request.flush({
        ...wireMessage,
        id: '9007199254741005',
        clientGeneratedId: item.clientGeneratedId,
        message: '页面未加载也能发送',
      });
      await operation;
      await fixture.whenStable();
      expect(component['conversation'].page()).toBeUndefined();
      expect(component['conversation'].error()).toBe(ConversationError.Open);
      expect(component['rows']()).toHaveLength(1);
      expect(fixture.debugElement.query(By.directive(Message)).nativeElement).toBe(local.nativeElement);
      expect((local.componentInstance as Message<MessageContent>).message().message).toBe('页面未加载也能发送');
      expect((local.componentInstance as Message<MessageContent>).delivery()).toBe(MessageDelivery.Sent);
      expect(component['draft']()).toBe('继续输入下一条');
      expect(component['composer']()!.text()).toBe('继续输入下一条');
      typeText('加载失败后仍能继续输入');
      expect(component['draft']()).toBe('加载失败后仍能继续输入');
    },
  );

  it('encodes route IDs and prepends older messages in chronological order', async () => {
    fixture.detectChanges();
    expect(component.id()).toBe(testChat.id);
    expect(fixture.nativeElement.querySelector('app-message').getAttribute('data-message-id')).toBe(wireMessage.id);
    const loading = component['loadPage'](PageDirection.Older);
    await Promise.resolve();
    const older = { ...testMessage, id: encodeId('9007199254741001'), message: '更早的消息' };
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: decodeId(older.id), message: older.message }],
      olderCursor: null,
    });
    await loading;
    expect(component['conversation'].items().map((message) => message.id)).toEqual([older.id, testMessage.id]);
  });

  it('waits for finger release and inertia before inserting an older page', async () => {
    const content: HTMLElement = fixture.nativeElement.querySelector('ion-content');
    content.dispatchEvent(new Event('touchstart'));
    content.dispatchEvent(new Event('ionScrollStart'));
    const loading = component['loadPage'](PageDirection.Older);
    await Promise.resolve();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '100' }] });
    await Promise.resolve();
    content.dispatchEvent(new Event('touchend'));
    await Promise.resolve();
    expect(component['conversation'].items()).toEqual([testMessage]);
    content.dispatchEvent(new Event('ionScrollEnd'));
    await loading;
    expect(component['conversation'].items().map((item) => item.id)).toEqual([encodeId('100'), testMessage.id]);
  });

  it('prefetches older messages within one and a half viewports', async () => {
    component.ionViewDidEnter();
    await fixture.whenStable();
    await settleMetadata();
    Object.defineProperties(scroll, {
      clientHeight: { value: 500 },
      scrollHeight: { value: 3000 },
    });
    scroll.scrollTop = 700;
    await component['onScroll']();
    await Promise.resolve();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '100' }] });
    await fixture.whenStable();
    expect(component['conversation'].items()).toHaveLength(2);
  });

  const testDock: VoiceDock = {
    messageId: encodeId('9007199254741003'),
    chatId: testChat.id,
    label: '张三',
    createdAt: '2026-10-16T10:00:00Z',
  };

  function stubVoiceMedia() {
    vi.stubGlobal(
      'Audio',
      class extends EventTarget {
        preload = 'none';
        playbackRate = 1;
        play = vi.fn(async () => {
          this.dispatchEvent(new Event('playing'));
        });
        pause = vi.fn(() => this.dispatchEvent(new Event('pause')));
        removeAttribute = () => {};
        load = vi.fn();
      },
    );
    vi.spyOn(WaveSurfer, 'create').mockReturnValue({
      on: () => {},
      load: () => Promise.resolve(),
      destroy: () => {},
    } as unknown as WaveSurfer);
  }

  it('opens a pinned topic directly without locating or cycling the pinned preview', () => {
    const message = { ...testMessage, threadInfo: { replyCount: 0 } };
    pinMessage('201', message);
    fixture.detectChanges();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const locate = vi.spyOn(component, 'locatePin' as keyof typeof component);
    const button = fixture.nativeElement.querySelector('.pinned-thread') as HTMLElement;
    expect(button).not.toBeNull();
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', decodeId(message.id)]);
    expect(locate).not.toHaveBeenCalled();
    expect(component['selectedPinId']()).toBe(encodeId('201'));
  });

  it('does not show a topic shortcut for an ordinary pinned message', () => {
    pinMessage('201', { ...testMessage, threadInfo: undefined });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.pinned-thread')).toBeNull();
  });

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

  it.each([false, true])(
    'uses the FAB for reply navigation and clears it afterwards (failure: %s)',
    async (failure) => {
      const rendering = vi
        .spyOn(component as unknown as { positionAndRead(): Promise<void> }, 'positionAndRead')
        .mockResolvedValue();
      const target = { ...testMessage, id: encodeId('100') };
      component['replyTo'].set(target);
      component['atBottom'].set(true);
      fixture.detectChanges();
      const fab: HTMLElement = fixture.nativeElement.querySelector('.down-navigation');
      const preview: HTMLButtonElement = fixture.nativeElement.querySelector('.reply-description');
      const list = fixture.nativeElement.querySelector('.message-list');
      expect(fab.hidden).toBe(true);
      const pending = component['navigateReply'](target.id, testMessage.id);
      fixture.detectChanges();
      expect(component['viewportConfirmed']()).toBe(true);
      expect(fab.hidden).toBe(false);
      expect(fab.querySelector('ion-spinner.action-icon')).not.toBeNull();
      expect(preview.querySelector('ion-spinner')).toBeNull();
      expect(preview.disabled).toBe(true);
      expect(fixture.nativeElement.querySelector('.message-list')).toBe(list);
      await component['navigateReply'](target.id);
      const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' });
      if (failure) request.error(RpcErrorCode.Unavailable);
      else
        request.flush({
          chatSettings: { showMembershipMessages: true },
          messages: [{ ...wireMessage, id: '100' }],
          newerCursor: '100',
        });
      await pending;
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.down-navigation')).toBe(fab);
      expect(fab.querySelector('ion-spinner')).toBeNull();
      expect(preview.disabled).toBe(!failure);
      expect(component['viewportConfirmed']()).toBe(failure);
      expect(component['navigatingReply']()).toBe(false);
      if (failure) {
        expect(fab.hidden).toBe(true);
        expect(component['conversation'].items()).toEqual([testMessage]);
      } else {
        expect(component['returnMessageIds']()).toEqual([testMessage.id]);
        await component['navigateDown']();
        peer.expectNone('messages.list');
        Object.defineProperty(component['messageElement'](target.id)!, 'animate', {
          value: vi.fn(),
          configurable: true,
        });
        rendering.mockRestore();
        await component['positionAndRead']();
        fixture.detectChanges();
        expect(preview.disabled).toBe(false);
        expect(component['viewportConfirmed']()).toBe(true);
        const returning = component['navigateDown']();
        await vi.waitFor(() => expect(component['navigatingDown']()).toBe(true));
        fixture.detectChanges();
        expect(fab.hidden).toBe(false);
        expect(fab.querySelector('ion-spinner.action-icon')).not.toBeNull();
        peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: wireMessage.id }).flush({
          chatSettings: { showMembershipMessages: true },
          messages: [wireMessage],
        });
        await returning;
        fixture.detectChanges();
        expect(fab.querySelector('ion-spinner')).toBeNull();
        expect(component['returnMessageIds']()).toEqual([]);
      }
    },
  );

  it('keeps the current messages while locating a pin and clears feedback after failure', async () => {
    const older = { ...testMessage, id: encodeId('100') };
    pinMessage('201', older);
    fixture.detectChanges();
    const list = fixture.nativeElement.querySelector('.message-list');
    const pending = component['locatePin']();
    fixture.detectChanges();
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('.pinned-preview');
    expect(button.disabled).toBe(true);
    expect(button.querySelector('ion-spinner')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.message-list')).toBe(list);
    expect(component['conversation'].items()).toEqual([testMessage]);
    await component['locatePin']();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).error(RpcErrorCode.Unavailable);
    await pending;
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
    expect(button.querySelector('ion-spinner')).toBeNull();
    expect(component['selectedPin']()?.message.id).toBe(older.id);
    expect(fixture.nativeElement.querySelector('.message-list')).toBe(list);
  });

  it.each([
    { control: 'reaction', failure: true },
    { control: 'mention', failure: false },
  ] as const)('keeps $control jump feedback on its FAB until the request settles', async ({ control, failure }) => {
    const rendering = vi
      .spyOn(component as unknown as { positionAndRead(): Promise<void> }, 'positionAndRead')
      .mockResolvedValue();
    const target = { ...testMessage, id: encodeId('100') };
    pinMessage('201', target);
    component['reactionJumpIds'].set([target.id]);
    component['mentionJumpIds'].set([target.id]);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const fab = root.querySelector<HTMLIonFabButtonElement>(`.${control}-navigation ion-fab-button`)!;
    const badge = fab.parentElement!.querySelector('ion-badge')!;
    const list = root.querySelector('.message-list');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    try {
      fab.click();
      const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' });
      vi.advanceTimersByTime(149);
      fixture.detectChanges();
      expect(root.querySelector('.history-navigation ion-spinner')).toBeNull();
      const buttons = [...root.querySelectorAll<HTMLIonFabButtonElement>('.history-navigation ion-fab-button')];
      expect(buttons.every((button) => button.disabled)).toBe(true);

      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect([...root.querySelectorAll('.history-navigation ion-spinner')]).toEqual([fab.querySelector('ion-spinner')]);
      expect(root.querySelector('.pinned-preview ion-spinner')).toBeNull();
      expect(fab.parentElement!.querySelector('ion-badge')).toBe(badge);
      expect(badge.textContent).toBe('1');
      expect(root.querySelector('.message-list')).toBe(list);

      if (failure) request.error(RpcErrorCode.Unavailable);
      else request.flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '100' }] });
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();
      expect(fab.querySelector('ion-spinner')).toBeNull();
      expect(fab.querySelector('ion-icon')).not.toBeNull();
      if (failure) expect(component['conversation'].error()).toBe(ConversationError.Open);
      else {
        expect(buttons.every((button) => button.disabled)).toBe(true);
        Object.defineProperty(component['messageElement'](target.id)!, 'animate', {
          value: vi.fn(),
          configurable: true,
        });
        rendering.mockRestore();
        await component['positionAndRead']();
        fixture.detectChanges();
      }
      expect(buttons.every((button) => !button.disabled)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays on the mention icon for a cached jump and only waits 150 ms across skipped targets', async () => {
    const rendering = vi
      .spyOn(component as unknown as { positionAndRead(): Promise<void> }, 'positionAndRead')
      .mockResolvedValue();
    const root: HTMLElement = fixture.nativeElement;
    component['mentionJumpIds'].set([testMessage.id, encodeId('99'), encodeId('98')]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    try {
      const jumping = component['jumpToNextMention']();
      const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '98' });
      vi.advanceTimersByTime(100);
      request.flush({ chatSettings: { showMembershipMessages: true }, messages: [wireMessage] });
      await vi.advanceTimersByTimeAsync(0);
      const next = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '99' });
      vi.advanceTimersByTime(49);
      fixture.detectChanges();
      expect(root.querySelector('.mention-navigation ion-spinner')).toBeNull();
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(root.querySelector('.mention-navigation ion-spinner')).not.toBeNull();
      next.flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '99' }] });
      await jumping;
      fixture.detectChanges();
      Object.defineProperty(component['messageElement'](encodeId('99'))!, 'animate', {
        value: vi.fn(),
        configurable: true,
      });
      rendering.mockRestore();
      await component['positionAndRead']();

      component['mentionJumpIds'].set([encodeId('99')]);
      await component['jumpToNextMention']();
      expect(component['mentionJumpIds']()).toEqual([]);
      vi.advanceTimersByTime(150);
      fixture.detectChanges();
      expect(root.querySelector('.mention-navigation ion-spinner')).toBeNull();
      expect(root.querySelector('.mention-navigation ion-icon')).not.toBeNull();
      peer.expectNone('messages.list');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows pins below the title, cycles navigation and removes the bar when unpinned', async () => {
    peer.expectNone('pins.list');
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    pinMessage('201');
    const newer = { ...testMessage, id: encodeId('9007199254741010'), message: '较新的置顶' };
    pinMessage('202', newer);
    await fixture.whenStable();
    const bar: HTMLElement = fixture.nativeElement.querySelector('.pinned-bar');
    expect(bar.previousElementSibling?.tagName).toBe('ION-TOOLBAR');
    expect(bar.textContent).toContain('较新的置顶');
    const jump = vi
      .spyOn(component as unknown as { goTo: (typeof component)['goTo'] }, 'goTo')
      .mockResolvedValue(LoadResult.Success);
    await component['locatePin']();
    expect(jump).toHaveBeenCalledWith(
      expect.objectContaining({ type: ConversationTargetKind.Message, messageId: newer.id }),
    );
    expect(component['selectedPin']()?.message.id).toBe(testMessage.id);
    await component['locatePin']();
    expect(component['selectedPin']()?.message.id).toBe(newer.id);
    for (const id of ['201', '202'])
      events.next({
        type: ServerWsMessageType.pinRemoved,
        payload: { chatId: testChat.id, pinId: encodeId(id), messageId: testMessage.id },
      });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
  });

  function unpinMessage(id: string) {
    events.next({
      type: component.threadId() ? ServerWsMessageType.threadPinRemoved : ServerWsMessageType.pinRemoved,
      payload: {
        chatId: testChat.id,
        threadRootId: component.threadId(),
        pinId: encodeId(id),
        messageId: testMessage.id,
      },
    });
  }

  it.each(['touchEnd', 'scrollEnd'] as const)(
    'defers pin bar appearance and removal until both touch and scrolling end: %s first',
    async (firstEnd) => {
      const scrolling = component['scrolling'];
      const secondEnd = firstEnd === 'touchEnd' ? 'scrollEnd' : 'touchEnd';
      for (const show of [true, false]) {
        scrolling.touchStart();
        scrolling.scrollStart();
        if (show) pinMessage('201');
        else unpinMessage('201');
        await fixture.whenStable();
        expect(component['pins']().items()).toHaveLength(show ? 1 : 0);
        expect(!!fixture.nativeElement.querySelector('.pinned-bar')).toBe(!show);
        scrolling[firstEnd]();
        await fixture.whenStable();
        expect(!!fixture.nativeElement.querySelector('.pinned-bar')).toBe(!show);
        scrolling[secondEnd]();
        await fixture.whenStable();
        expect(!!fixture.nativeElement.querySelector('.pinned-bar')).toBe(show);
      }
    },
  );

  it.each([false, true])('coalesces pin changes while scrolling with an initially visible bar: %s', async (shown) => {
    if (shown) pinMessage('201');
    await fixture.whenStable();
    const bar = fixture.nativeElement.querySelector('.pinned-bar');
    component['scrolling'].scrollStart();
    if (shown) unpinMessage('201');
    else pinMessage('201');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBe(bar);
    if (shown) pinMessage('202');
    else unpinMessage('201');
    await fixture.whenStable();
    component['scrolling'].scrollEnd();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBe(bar);
  });

  it('removes a purged pin preview during scrolling and reloads authorized pins', async () => {
    pinMessage('201');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).not.toBeNull();
    component['scrolling'].scrollStart();
    component['conversation'].setSyncWindow(() => undefined);
    const sync = TestBed.inject(MessageSync);
    vi.spyOn(sync, 'active').mockReturnValue(true);
    sync.receive(
      {
        type: ServerWsMessageType.messageSyncReset,
        payload: { chatId: testChat.id, cursor: 'visibility', reason: MessageSyncResetReason.visibilityChanged },
      },
      TestBed.inject(Connection),
    );
    const freshPins = peer.expect('pins.list', { chatId: wireChat.id });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    freshPins.flush({ pins: [] });
  });

  it('updates an existing pin preview during scrolling without replacing the bar', async () => {
    pinMessage('201');
    await fixture.whenStable();
    const bar: HTMLElement = fixture.nativeElement.querySelector('.pinned-bar');
    component['scrolling'].scrollStart();
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, message: '修改后的置顶内容', isEdited: true },
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBe(bar);
    expect(bar.textContent).toContain('修改后的置顶内容');
  });

  it.each(['recalled root', 'recalled file', 'outside window', 'recalled on an older page'])(
    'reconciles a playing file with an expired sync window (%s)',
    async (scenario) => {
      const onOlderPage = scenario === 'recalled on an older page';
      const file = {
        ...testMessage,
        message: undefined,
        messageType: MessageType.file,
        threadInfo: scenario === 'recalled root' || onOlderPage ? { replyCount: 1 } : undefined,
        hasAttachments: true,
        attachments: [{ id: encodeId('704'), kind: 'audio/mpeg', url: '/audio.mp3', fileName: 'audio.mp3', size: 25 }],
      };
      vi.stubGlobal(
        'Audio',
        vi.fn(function () {
          return document.createElement('audio');
        }),
      );
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLAudioElement) {
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      });
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLAudioElement) {
        this.dispatchEvent(new Event('pause'));
      });
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      incoming.next({ ...file, id: encodeId('9007199254741007'), clientGeneratedId: 'played-file' });
      component.ionViewDidEnter();
      await settleMetadata();
      fixture.detectChanges();
      const activeFile = component['conversation'].items().at(-1)!;
      fixture.nativeElement.querySelector('app-file-audio ion-button').click();
      const playback = TestBed.inject(VoicePlayback);
      expect(playback.active()?.playing()).toBe(true);

      const { reset, receivePage } = mockWindowSync();
      reset();
      const request = await peer.expectAsync('messageSync.page', (params) => params['chatId'] === wireChat.id);
      const recalled = { ...activeFile, isDeleted: true, hasAttachments: false, attachments: [] };
      const later = { ...testMessage, id: encodeId('9007199254741008'), clientGeneratedId: 'later-message' };
      if (onOlderPage) receivePage(1, [later], { olderCursor: later.id });
      else
        receivePage(1, scenario === 'recalled root' ? [testMessage, recalled] : [testMessage], {
          newerCursor: scenario === 'outside window' ? testMessage.id : undefined,
        });
      request.flush({});
      await fixture.whenStable();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('app-file-audio')).toBeNull();
      if (scenario === 'outside window' || onOlderPage) expect(playback.active()?.playing()).toBe(true);
      if (onOlderPage) {
        const loading = component['conversation'].load(PageDirection.Older);
        const older = await peer.expectAsync('messageSync.page', (params) => params['before'] === decodeId(later.id));
        receivePage(2, [testMessage, recalled]);
        older.flush({});
        await loading;
        expect(component['conversation'].items().find(({ id }) => id === activeFile.id)?.isDeleted).toBe(true);
      }
      if (scenario !== 'outside window') expect(playback.active()).toBeUndefined();
    },
  );

  it('docks a playing message voice into the header bar and keeps it across page switches', async () => {
    stubVoiceMedia();
    const player = TestBed.createComponent(VoicePlayer);
    player.componentRef.setInput('src', '/voice.ogg');
    player.componentRef.setInput('dock', { ...testDock });
    player.detectChanges();
    expect(fixture.nativeElement.querySelector('.voice-bar')).toBeNull();
    player.componentInstance.toggle();
    fixture.detectChanges();
    const bar: HTMLElement = fixture.nativeElement.querySelector('.voice-bar');
    expect(bar).not.toBeNull();
    expect(bar.querySelector('.voice-name')?.textContent).toBe('张三');
    expect(bar.querySelector('.voice-date')?.textContent).toContain('10月16日');
    bar.querySelector<HTMLButtonElement>('.voice-speed')!.click();
    expect(TestBed.inject(VoicePlayback).rate()).toBe(1.5);
    // Switching conversations destroys the message rows; the bar keeps controlling the voice.
    player.destroy();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.voice-bar')).toBe(bar);
    bar.querySelector<HTMLButtonElement>('.voice-button')!.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.voice-bar')).toBe(bar);
    (fixture.nativeElement.querySelector('.voice-bar ion-button') as HTMLElement).click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.voice-bar')).toBeNull();
    expect(TestBed.inject(VoicePlayback).active()).toBeUndefined();
  });

  it('opens the docked voice conversation from the bar label', () => {
    stubVoiceMedia();
    const open = vi.spyOn(TestBed.inject(ConversationNavigation), 'open').mockResolvedValue(true);
    const player = TestBed.createComponent(VoicePlayer);
    player.componentRef.setInput('src', '/voice.ogg');
    player.componentRef.setInput('dock', { ...testDock });
    player.detectChanges();
    player.componentInstance.toggle();
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('.voice-bar .voice-label') as HTMLElement).click();
    expect(open).toHaveBeenCalledWith(testDock.chatId, undefined, testDock.messageId);
    player.destroy();
    // The voice is adopted and keeps playing even though its player is gone.
    const orphan = TestBed.inject(VoicePlayback).active()!;
    expect(orphan).not.toBe(player.componentInstance);
    expect(orphan.playing()).toBe(true);
    orphan.dismiss();
    expect(TestBed.inject(VoicePlayback).active()).toBeUndefined();
  });

  it('discards deferred pin visibility on topic changes and uses current pins on cached reentry', async () => {
    component['scrolling'].touchStart();
    component['scrolling'].scrollStart();
    pinMessage('201');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    await enterThread();
    await settleMetadata();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    component['scrolling'].scrollStart();
    pinMessage('202');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    component.ionViewDidLeave();
    unpinMessage('202');
    await reenter();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    pinMessage('203');
    await fixture.whenStable();
    expect(component['selectedPin']()?.id).toBe(encodeId('203'));
  });

  it('uses this topic pin collection and resets the selected preview on entry', async () => {
    pinMessage('201');
    await enterThread();
    peer.expect('pins.listForThread', { chatId: wireChat.id, threadRootId: '100' }).flush({ pins: [] });
    expect(component['selectedPin']()).toBeUndefined();
    pinMessage('202');
    await fixture.whenStable();
    const link = fixture.debugElement.query(By.directive(RouterLink)).injector.get(RouterLink).urlTree!;
    expect(TestBed.inject(Router).serializeUrl(link)).toBe(`/chats/chat/${wireChat.id}/thread/100/pins`);
    await settleMetadata();
  });

  it('keeps the fixed button mounted while scrolling to and from the bottom', async () => {
    await component['positionAndRead']();
    await fixture.whenStable();
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 500 },
    });
    scroll.scrollTop = 200;
    await component['onScroll']();
    await fixture.whenStable();
    const content: HTMLElement = fixture.nativeElement.querySelector('ion-content');
    const fab: HTMLElement = content.querySelector('ion-fab')!;
    expect(fab).not.toBeNull();
    for (const top of [470, 200, 500]) {
      scroll.scrollTop = top;
      await component['onScroll']();
      await fixture.whenStable();
      expect(content.querySelector('ion-fab')).toBe(fab);
      expect(fab.querySelector<HTMLElement>('.down-navigation')!.hidden).toBe(top === 500);
      expect(scroll.scrollTop).toBe(top);
    }
  });

  it('keeps the floating date and content slots mounted across scrolling starts, date changes and stops', async () => {
    const content: HTMLElement = fixture.nativeElement.querySelector('ion-content');
    const children = [...content.children];
    const date = content.querySelector<HTMLElement>('.floating-date')!;
    expect(date.classList.contains('scrolling')).toBe(false);
    for (const day of ['2026-09-08', '2026-09-09']) {
      component['visibleDate'].set(`${day}T00:00:00Z`);
      content.dispatchEvent(new Event('ionScrollStart'));
      await fixture.whenStable();
      expect([...content.children]).toEqual(children);
      expect(content.querySelector('.floating-date')).toBe(date);
      expect(date.classList.contains('scrolling')).toBe(true);
      content.dispatchEvent(new Event('ionScrollEnd'));
      await fixture.whenStable();
      expect([...content.children]).toEqual(children);
      expect(date.classList.contains('scrolling')).toBe(false);
    }
  });

  it('yields to a date separator crossing the floating label and restores the label afterwards', async () => {
    const separator: HTMLElement = fixture.nativeElement.querySelector('.message-date');
    const floating: HTMLElement = fixture.nativeElement.querySelector('.floating-date');
    const message: HTMLElement = fixture.nativeElement.querySelector('app-message');
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    Object.defineProperties(floating, { offsetTop: { value: 12 }, offsetHeight: { value: 25 } });
    vi.spyOn(message, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 50, 300, 100));
    const dateRect = vi.spyOn(separator, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 12, 300, 40));
    component.ionViewWillEnter();
    component.ionViewDidEnter();
    await fixture.whenStable();
    await settleMetadata();
    component['scrolling'].scrollStart();
    await component['trackScroll']();
    fixture.detectChanges();
    expect(floating.classList.contains('colliding')).toBe(true);
    expect(separator.style.visibility).toBe('visible');
    dateRect.mockReturnValue(new DOMRect(0, -50, 300, 40));
    await component['trackScroll']();
    fixture.detectChanges();
    expect(floating.classList.contains('colliding')).toBe(false);
    expect(floating.classList.contains('scrolling')).toBe(true);
    expect(separator.style.visibility).toBe('hidden');
    component['scrolling'].scrollEnd();
    fixture.detectChanges();
    expect(separator.style.visibility).toBe('visible');
  });

  it.each([false, true])('hides the down button until initial positioning (newer page: %s)', async (hasNewer) => {
    const positioning = vi
      .spyOn(component as unknown as { positionAndRead(): Promise<void> }, 'positionAndRead')
      .mockResolvedValue();
    component['activate'](testChat.id);
    await fixture.whenStable();
    expect(component['showDownButton']()).toBe(false);
    peer.expect('messages.list', { chatId: wireChat.id, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
      ...(hasNewer ? { newerCursor: wireMessage.id } : {}),
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const button: HTMLElement = fixture.nativeElement.querySelector('.down-navigation');
    expect(button.hidden).toBe(true);
    positioning.mockRestore();
    await component['positionAndRead']();
    await fixture.whenStable();
    expect(button.hidden).toBe(!hasNewer);
    Object.defineProperties(scroll, { scrollHeight: { value: 3000 }, clientHeight: { value: 500 } });
    scroll.scrollTop = 1000;
    await component['trackScroll']();
    await fixture.whenStable();
    expect(button.hidden).toBe(false);
    expect(fixture.nativeElement.querySelector('.down-navigation')).toBe(button);
  });

  it('reads the badge from shared state, keeps its node mounted and hides it with the button', async () => {
    const badge: HTMLElement = fixture.nativeElement.querySelector('.down-navigation ion-badge');
    setRead(999);
    Object.defineProperties(scroll, { scrollHeight: { value: 3000 }, clientHeight: { value: 500 } });
    scroll.scrollTop = 1000;
    await component['trackScroll']();
    await fixture.whenStable();
    expect(badge.textContent?.trim()).toBe('999');
    expect(badge.style.opacity).toBe('1');
    expect(component['showDownButton']()).toBe(true);
    for (const unreadCount of [1000, 1001]) {
      setRead(unreadCount);
      await fixture.whenStable();
      expect(badge.textContent?.trim()).toBe('999+');
    }
    component['composer']()!.voiceActive.set(true);
    expect(component['showDownButton']()).toBe(false);
    component['composer']()!.voiceActive.set(false);
    setRead(0);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.down-navigation ion-badge')).toBe(badge);
    expect(badge.style.opacity).toBe('0');
  });

  it('uses topic counts without mixing in the parent chat or fetching the thread list', async () => {
    const data = TestBed.inject(ChatStore);
    setRead(37);
    setRead(5, testMessage.id, testMessage.id);
    expect(data.unreadCount(testChat.id, testMessage.id)).toBe(5);
    expect(data.unreadCount(testChat.id, encodeId('999'))).toBe(0);
    expect(data.unreadCount(testChat.id)).toBe(37);
    peer.verify();
  });

  it('returns through nested reply jumps before going to the latest loaded messages', async () => {
    Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true });
    try {
      const original = { ...wireMessage, id: '100', clientGeneratedId: 'original', mentions: [] };
      const forward = {
        ...wireMessage,
        id: '200',
        clientGeneratedId: 'forward',
        canJumpToOriginalReply: true,
        forwardedFrom: {
          originalChatId: wireChat.id,
          originalMessageId: '150',
          originalReplyTo: original,
          sender: wireMessage.sender,
        },
      };
      const opening = component['conversation'].open(encodeId('200'));
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '200' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [original, forward, { ...wireMessage, id: '300', clientGeneratedId: 'reply' }],
      });
      await opening;
      await fixture.whenStable();
      fixture.debugElement.queryAll(By.directive(Message))[2].componentInstance.jump.emit(encodeId('200'));
      await fixture.whenStable();
      const element: HTMLElement = fixture.nativeElement;
      element.querySelector<HTMLButtonElement>('[data-message-id="200"] button.original-reply')!.click();
      await fixture.whenStable();
      expect(component['returnMessageIds']()).toEqual([encodeId('300'), encodeId('200')]);
      await component['navigateDown']();
      await fixture.whenStable();
      expect(component['returnMessageIds']()).toEqual([encodeId('300')]);
      await component['navigateDown']();
      await fixture.whenStable();
      expect(component['returnMessageIds']()).toEqual([]);
      await component['navigateDown']();
      expect(component['navigatingDown']()).toBe(false);
      events.next({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...testMessage, id: encodeId('100'), isDeleted: true },
      });
      await fixture.whenStable();
      expect(element.querySelector('[data-message-id="200"] .original-reply')?.tagName).toBe('DIV');
      settlePageRead();
      peer.verify();
      component.ionViewDidLeave();
      expect(component['returnMessageIds']()).toEqual([]);
    } finally {
      fixture.destroy();
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('retains a failed return for retry and skips a deleted return target', async () => {
    component['returnMessageIds'].set([encodeId('300')]);
    const returning = component['navigateDown']();
    expect(component['navigatingDown']()).toBe(true);
    expect(component['pendingNavigation']()).toMatchObject({
      type: ConversationTargetKind.Message,
      messageId: encodeId('300'),
    });
    await component['navigateDown']();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '300' }).error(RpcErrorCode.Unavailable);
    await returning;
    expect(component['navigatingDown']()).toBe(false);
    expect(component['returnMessageIds']()).toEqual([encodeId('300')]);
    const retrying = component['navigateDown']();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, around: '300' })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '299' }] });
    await retrying;
    expect(component['returnMessageIds']()).toEqual([]);
    expect(component['conversation'].error()).toBe(ConversationError.Missing);
    await component['navigateDown']();
    expect(component['conversation'].error()).toBeUndefined();
    peer.verify();
  });

  it('forgets return points reached by manual scrolling and on leaving the conversation', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const element: HTMLElement = fixture.nativeElement.querySelector('app-message');
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 20, 300, 100));
    const later = encodeId('9007199254741999');
    component['returnMessageIds'].set([later, testMessage.id]);
    component.ionViewDidEnter();
    await fixture.whenStable();
    await settleMetadata();
    await component['trackScroll']();
    expect(component['returnMessageIds']()).toEqual([later]);
    component.ionViewDidLeave();
    expect(component['returnMessageIds']()).toEqual([]);
  });

  async function openUnreadHistory() {
    const opening = component['conversation'].open(encodeId('100'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [100, 101, 102].map((id) => ({
        ...wireMessage,
        id: String(id),
        clientGeneratedId: `unread-${id}`,
        ...(id === 100 ? {} : { sender: otherSender }),
      })),
      newerCursor: '102',
    });
    await opening;
    await fixture.whenStable();
  }

  /** Places a message at offsetTop inside a viewport spanning 0..500. */
  function mockUnreadStartAt(offsetTop: number, messageId = '101') {
    Object.defineProperties(scroll, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
    scroll.scrollTop = 0;
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 500));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('data-message-id') === messageId
        ? new DOMRect(0, offsetTop, 300, 60)
        : new DOMRect(0, 0, 300, 0);
    });
  }

  it('pages past recalled unread rows even after a previous jump missed its target', async () => {
    setRead(20, encodeId('100'));
    await openUnreadHistory();
    mockUnreadStartAt(900);
    const missing = component['navigateReply'](encodeId('50'));
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, around: '50' })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await missing;
    await fixture.whenStable();
    expect(component['conversation'].error()).toBe(ConversationError.Missing);
    await component['navigateDown']();
    for (const row of component['conversation'].items().slice(1))
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
    fixture.detectChanges();
    const newer = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '102' });
    mockUnreadStartAt(760, '103');
    newer.flush({ chatSettings: { showMembershipMessages: true }, messages: unreadRows(103, 120) });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['conversation'].error()).toBeUndefined();
    expect(component['explicitNavigation']()).toBeUndefined();
    expect(scroll.scrollTop).toBe(760);
  });

  it('takes ownership of a local unread jump before an older viewport request returns', async () => {
    setRead(2, encodeId('100'));
    await openUnreadHistory();
    mockUnreadStartAt(900);
    const restoring = component['reloadViewport'](false);
    const previous = await peer.expectAsync('messages.list');
    await component['navigateDown']();
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(900);
    previous.flush({ chatSettings: { showMembershipMessages: true }, messages: unreadRows(200, 249) });
    await restoring;
    await fixture.whenStable();
    peer.expectNone('messages.list');
    expect(component['conversation'].items()[0].id).toBe(encodeId('100'));
    expect(scroll.scrollTop).toBe(900);
  });

  it('stops at the live unread start before reaching the latest messages', async () => {
    setRead(2, encodeId('100'));
    await openUnreadHistory();
    mockUnreadStartAt(900);
    expect(component['unreadStartId']()).toBe(encodeId('101'));
    const jumping = component['navigateDown']();
    expect(component['navigatingDown']()).toBe(false);
    await jumping;
    expect(component['explicitNavigation']()?.type).toBe(ConversationTargetKind.Unread);
    await component['navigateReply'](encodeId('300'));
    await component['positionAndRead']();
    expect(component['pendingNavigation']()).toBeUndefined();
    expect(scroll.scrollTop).toBe(900);
    expect(component['navigatingDown']()).toBe(false);
    peer.verify();
  });

  it.each([false, true])('loads the unread start beyond a saved history window (retry: %s)', async (retry) => {
    const data = TestBed.inject(ChatStore);
    const lastReadMessageId = encodeId('220');
    setRead(80, lastReadMessageId);
    vi.mocked(data.cachedReadState).mockReturnValue({ unreadCount: 80, lastReadMessageId });
    const positions = TestBed.inject(ReadingPositions);
    vi.spyOn(positions, 'get').mockResolvedValue({ messageId: encodeId('100') });
    const setSaved = vi.spyOn(positions, 'set').mockResolvedValue();
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    (await historyAround('100')).flush(historyPage(unreadRows(75, 125), { olderCursor: '75', newerCursor: '125' }));
    expect(await opening).toBe(LoadResult.Success);
    expect(component['unreadStartId']()).toBeUndefined();

    mockUnreadStartAt(900, '221');
    const navigating = component['navigateDown']();
    let request = await historyAround('220');
    if (retry) {
      request.error(RpcErrorCode.Unavailable);
      await navigating;
      expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('125'));
      expect(component['conversation'].error()).toBe(ConversationError.Open);
      component['retry']();
      request = await historyAround('220');
    }
    request.flush(historyPage(unreadRows(195, 245), { olderCursor: '195', newerCursor: '245' }));
    await navigating;
    await fixture.whenStable();
    expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('245'));
    expect(scroll.scrollTop).toBe(900);
    expect(component['unreadStartId']()).toBe(encodeId('221'));
    expect(setSaved).not.toHaveBeenCalled();
  });

  it('keeps the old window while paging past recalled roots to the first unread message', async () => {
    const data = TestBed.inject(ChatStore);
    chatOpenPosition.set(ChatOpenPosition.Unread);
    setRead(75);
    vi.mocked(data.cachedReadState).mockReturnValue({ unreadCount: 75 });
    const recalled = (first: number, last: number) =>
      unreadRows(first, last).map((row) => ({ ...row, isDeleted: true, message: null, threadInfo: { replyCount: 1 } }));
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, around: '0', max: 50 })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: recalled(101, 126),
      newerCursor: '126',
    });
    await opening;
    await fixture.whenStable();
    expect(component['unreadStartId']()).toBeUndefined();

    mockUnreadStartAt(900, '177');
    const navigating = component['navigateDown']();
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, after: '126', max: 50 })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: recalled(127, 176),
      newerCursor: '176',
    });
    const next = await peer.expectAsync('messages.list', { chatId: wireChat.id, after: '176', max: 50 });
    expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('126'));
    next.flush({
      chatSettings: { showMembershipMessages: true },
      messages: unreadRows(177, 226),
      newerCursor: '226',
    });
    await navigating;
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(900);
    expect(component['unreadStartId']()).toBe(encodeId('177'));
    expect(component['conversation'].page()?.olderCursor).toBe(encodeId('177'));
  });

  it.each(['visible', 'already read'])('goes to latest when the unread start is %s', async (mode) => {
    await openUnreadHistory();
    if (mode === 'visible') {
      setRead(2, encodeId('100'));
      mockUnreadStartAt(100);
    } else {
      component['entryBoundary'].set(encodeId('100'));
      setRead(0, encodeId('102'));
      expect(component['firstUnreadId']()).toBe(encodeId('101'));
      expect(component['unreadStartId']()).toBeUndefined();
    }
    const navigating = component['navigateDown']();
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wireMessage],
    });
    await navigating;
    expect(component['conversation'].page()?.messages).toEqual([testMessage]);
  });

  it('returns through a reply jump before stopping at the unread start', async () => {
    setRead(2, encodeId('100'));
    await openUnreadHistory();
    mockUnreadStartAt(900);
    component['returnMessageIds'].set([encodeId('300')]);
    const navigating = component['navigateDown']();
    await vi.waitFor(() =>
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '300' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [{ ...wireMessage, id: '300' }],
      }),
    );
    await navigating;
    expect(component['returnMessageIds']()).toEqual([]);
  });

  it('refreshes an offscreen conversation count on incoming messages without jumping down', async () => {
    const data = TestBed.inject(ChatStore);
    vi.mocked(data.getReadState).mockClear();
    component['atBottom'].set(false);
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741999'),
      clientGeneratedId: 'incoming-9007199254741999',
    });
    await notificationSettled();
    expect(data.unreadCount(testChat.id)).toBe(1);
    expect(data.getReadState).not.toHaveBeenCalled();
    peer.expectNone('chats.getUnreadStates');
    expect(component['position']()).toBeUndefined();
  });

  it.each([
    { prependedHeight: 200, hasOlder: true },
    { prependedHeight: 200.9765625, hasOlder: true },
    { prependedHeight: 200.9765625, hasOlder: false },
  ])(
    'preserves the message bottom when prepending $prependedHeight px (has older: $hasOlder)',
    async ({ prependedHeight, hasOlder }) => {
      await component['positionAndRead']();
      await fixture.whenStable();
      const message: HTMLElement = fixture.nativeElement.querySelector('app-message');
      expect(component['viewportConfirmed']()).toBe(true);
      const offset = prependedHeight - (hasOlder ? 0 : 44);
      scroll.scrollTop = 80;
      vi.spyOn(message, 'getBoundingClientRect').mockImplementation(() => {
        const prepended = fixture.nativeElement.querySelectorAll('app-message').length > 1;
        return new DOMRect(
          0,
          100 + (prepended ? offset : 0) - scroll.scrollTop,
          300,
          message.querySelector('.sender') ? 64 : 44,
        );
      });
      const bottom = message.getBoundingClientRect().bottom;
      const loading = component['loadPage'](PageDirection.Older);
      await Promise.resolve();
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [{ ...wireMessage, id: '100', clientGeneratedId: 'older-100' }],
        olderCursor: hasOlder ? '100' : null,
      });
      await loading;
      await fixture.whenStable();
      expect(message.querySelector('.sender')).toBeNull();
      expect(message.getBoundingClientRect().height).toBe(44);
      expect(message.getBoundingClientRect().bottom).toBe(bottom);
      expect(scroll.scrollTop).toBe(80 + offset - 20);
      expect(component['viewportConfirmed']()).toBe(true);
      expect(fixture.nativeElement.querySelector('.pagination-control') != null).toBe(hasOlder);
    },
  );

  it('keeps the pagination button and content slots mounted while loading older messages', async () => {
    await component['positionAndRead']();
    await fixture.whenStable();
    const content: HTMLElement = fixture.nativeElement.querySelector('ion-content');
    const children = [...content.children];
    const button = content.querySelector<HTMLButtonElement>('button.pagination-control')!;
    const icon = button.querySelector('ion-icon')!;
    const spinner = button.querySelector('ion-spinner')!;
    expect(button.textContent?.trim()).toBe('');
    expect(icon).not.toBeNull();
    expect(spinner.paused).toBe(true);
    expect(button.classList.contains('paging')).toBe(false);
    scroll.scrollTop = 50;
    const loading = component['loadPage'](PageDirection.Older);
    await Promise.resolve();
    const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id });
    await fixture.whenStable();
    expect(component['conversation'].pagingDirection()).toBe(PageDirection.Older);
    expect(button.querySelector('ion-icon')).toBe(icon);
    expect(button.querySelector('ion-spinner')).toBe(spinner);
    expect(spinner.paused).toBe(false);
    expect(button.classList.contains('paging')).toBe(true);
    expect([...content.children]).toEqual(children);
    expect(scroll.scrollTop).toBe(50);
    request.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '9007199254741001' }],
      olderCursor: '9007199254741001',
    });
    await loading;
    await fixture.whenStable();
    expect([...content.children]).toEqual(children);
    expect(button.querySelector('ion-icon')).toBe(icon);
    expect(button.querySelector('ion-spinner')).toBe(spinner);
    expect(spinner.paused).toBe(true);
    expect(button.classList.contains('paging')).toBe(false);
    expect(component['conversation'].items()).toHaveLength(2);
  });

  it('disables group writes and keeps administrator pinning and forwarding available', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.invalidate();
    const details = chats.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    await details;
    TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
    fixture.detectChanges();

    const menu = component['menu']()!;
    menu['selection'].set({
      messageId: testMessage.id,
      element: document.createElement('div'),
      rect: new DOMRect(),
      own: true,
    });
    const actions = menu['menuActions']();
    for (const action of [MessageAction.Reply, MessageAction.Thread, MessageAction.Edit, MessageAction.Recall])
      expect(actions).toContainEqual(expect.objectContaining({ action, disabled: true }));
    for (const action of [MessageAction.Pin, MessageAction.Copy, MessageAction.Forward])
      expect(actions).toContainEqual(expect.objectContaining({ action, disabled: false }));
    expect(component['canSendMessage']()).toBe(false);
    await menu.reactTo(testMessage, '👍');
    await component['sendMessage']();
    peer.expectNone('reactions.add');
    peer.expectNone('messages.send');
  });

  it.each([GroupKind.group, GroupKind.dm])(
    'keeps writing disabled until an uncached %s is identified',
    async (kind) => {
      TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
      const id = '9007199254741555';
      fixture.componentRef.setInput('id', id);
      fixture.detectChanges();
      const details = peer.expect('groups.get', { chatId: id });
      peer.expect('messages.list', { chatId: id, max: 50 }).flush({
        messages: [{ ...wireMessage, chatId: id }],
        chatSettings: { showMembershipMessages: true },
      });
      component['draft'].set('保留草稿');
      await fixture.whenStable();
      fixture.detectChanges();
      const composer = fixture.nativeElement.querySelector('app-message-composer') as HTMLElement;
      const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
      expect(textarea.disabled).toBe(true);
      expect(textarea.value).toBe('保留草稿');
      expect(composer.querySelector('.restriction-placeholder')).toBeNull();
      expect(component['canSendMessage']()).toBe(false);
      await component['menu']()!.reactTo({ ...testMessage, chatId: encodeId(id) }, '👍');
      await component['sendMessage']();
      peer.expectNone('reactions.add');
      peer.expectNone('messages.send');

      details.flush({ ...wireChat, id, kind, myRole: GroupRole.member });
      await settleMetadata();
      await fixture.whenStable();
      fixture.detectChanges();
      if (kind === GroupKind.dm) peer.expect('chats.getReadReceipt', { chatId: id }).flush({});
      expect(fixture.debugElement.query(By.directive(IonTextarea)).componentInstance).toBe(textarea);
      expect(textarea.value).toBe(kind === GroupKind.group ? '' : '保留草稿');
      expect(component['draft']()).toBe('保留草稿');
      expect(textarea.disabled).toBe(kind === GroupKind.group);
      expect(component['canSendMessage']()).toBe(kind === GroupKind.dm);
      expect(composer.querySelector('.input-row .restriction-placeholder')?.textContent?.trim()).toBe(
        kind === GroupKind.group ? '当前用户组禁止发言' : undefined,
      );
    },
  );

  it('allows a restricted account to compose immediately in a cached DM', async () => {
    TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
    const id = '9007199254741555';
    TestBed.inject(ChatStore).remember([{ ...testChat, id: encodeId(id), kind: GroupKind.dm }]);
    fixture.componentRef.setInput('id', id);
    fixture.detectChanges();

    expect(component['canSendMessage']()).toBe(true);
    expect(fixture.debugElement.query(By.directive(IonTextarea)).componentInstance.disabled).toBe(false);
    peer.expectNone('groups.get');
    peer.expect('messages.list', { chatId: id, max: 50 }).flush({
      messages: [],
      chatSettings: { showMembershipMessages: true },
    });
    await settleMetadata();
    await fixture.whenStable();
  });

  it('forwards to a known DM thread before caching the parent chat', async () => {
    const chats = TestBed.inject(ChatStore);
    const chatId = encodeId('9007199254741777');
    const threadId = encodeId('9007199254741778');
    chats.acceptThreads(
      [
        {
          chatId,
          chatKind: GroupKind.dm,
          chatName: 'Private thread',
          peer: { ...otherSender, username: otherSender.name },
          threadRootMessage: { ...testMessage, id: threadId, mentions: [] },
          lastReplyAt: testMessage.createdAt,
          subscribedAt: testMessage.createdAt,
          replyCount: 1,
          unreadCount: 0,
          archived: false,
        },
      ],
      chats.snapshot(),
      chats.subscriptionSnapshot(),
    );
    expect(chats.get(chatId)).toBeUndefined();
    TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
    const forward = TestBed.createComponent(ForwardPicker);
    forward.componentRef.setInput('messages', [testMessage]);
    forward.detectChanges();
    (await peer.expectAsync('threads.list')).flush({ threads: [] });
    for (const request of peer.match('chats.list')) {
      request.flush({ chats: [], chatSettings: { showMembershipMessages: true } });
    }
    const target = { chatId, threadId, kind: chats.threadSummary(threadId)!.chatKind, avatar: {}, time: 0 };
    const selecting = forward.componentInstance['select'](target, () => true);
    (await peer.expectAsync('friends.getRelationship', { uid: otherSender.uid })).flush({
      peerUid: otherSender.uid,
      canDm: true,
      isFriend: true,
    });
    expect(await selecting).toBe(true);
    expect(forward.componentInstance['selection']()).toEqual({ target, sources: [testMessage] });
    peer.expectNone('groups.get');
  });

  it.each([GroupKind.dm, GroupKind.group])(
    'uses the cached %s thread type while parent conversation details are unavailable',
    async (kind) => {
      const chats = TestBed.inject(ChatStore);
      const parent = '9007199254741777';
      const root = '9007199254741778';
      const replyId = '9007199254741779';
      const chatId = encodeId(parent);
      const threadId = encodeId(root);
      const isGroup = kind === GroupKind.group;
      chats.acceptThreads(
        [
          {
            chatId,
            chatKind: kind,
            chatName: 'Cached thread',
            peer: isGroup ? undefined : { ...otherSender, username: otherSender.name },
            threadRootMessage: { ...testMessage, id: threadId, mentions: [] },
            lastReplyAt: testMessage.createdAt,
            subscribedAt: testMessage.createdAt,
            replyCount: 1,
            unreadCount: 0,
            archived: false,
          },
        ],
        chats.snapshot(),
        chats.subscriptionSnapshot(),
      );
      expect(chats.get(chatId)).toBeUndefined();

      TestBed.inject(SessionStore).user.set({ ...testUser, groupChatWriteRestricted: true });
      fixture.componentRef.setInput('id', parent);
      fixture.componentRef.setInput('threadId', root);
      fixture.detectChanges();
      const details = peer.expect('groups.get', { chatId: parent });
      if (!isGroup) {
        (await peer.expectAsync('friends.getRelationship', { uid: otherSender.uid })).flush({
          peerUid: otherSender.uid,
          canDm: true,
          isFriend: true,
        });
      }
      flushRead(await threadRead(root, parent));
      (await peer.expectAsync('messages.list', { chatId: parent, threadId: root, max: 50, around: root })).flush({
        messages: [
          { ...wireMessage, chatId: parent, id: root, threadInfo: { replyCount: 1 } },
          { ...wireMessage, chatId: parent, id: replyId, clientGeneratedId: 'reply', replyRootId: root },
        ],
        chatSettings: { showMembershipMessages: true },
      });
      await settleMetadata();
      await fixture.whenStable();
      fixture.detectChanges();
      const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
      expect(textarea.disabled).toBe(isGroup);

      const pendingDetails = component['loadChatInfo']();
      details.error(RpcErrorCode.Unavailable);
      await expect(pendingDetails).rejects.toMatchObject({ code: RpcErrorCode.Unavailable });
      component['draft'].set('话题回复');
      fixture.detectChanges();
      const send = fixture.nativeElement.querySelector('app-message-composer .send-button') as HTMLButtonElement;
      expect(textarea.disabled).toBe(isGroup);
      expect(send.disabled).toBe(isGroup);
      expect(component['canSendMessage']()).toBe(!isGroup);
      expect(fixture.nativeElement.querySelector('.input-row .restriction-placeholder')?.textContent?.trim()).toBe(
        isGroup ? '当前用户组禁止发言' : undefined,
      );

      const reply = component['conversation'].items().find((message) => message.id === encodeId(replyId))!;
      const reacting = component['menu']()!.reactTo(reply, '👍');
      if (!isGroup) {
        (await peer.expectAsync('reactions.add', { chatId: parent, messageId: replyId, emoji: '👍' })).flush(null);
      }
      await reacting;
      send.click();
      if (isGroup) {
        peer.expectNone('reactions.add');
        peer.expectNone('messages.sendInThread');
        expect(component['draft']()).toBe('话题回复');
      } else {
        const request = await peer.expectAsync(
          'messages.sendInThread',
          (params) => params['chatId'] === parent && params['threadId'] === root && params['message'] === '话题回复',
        );
        request.flush({
          ...wireMessage,
          chatId: parent,
          id: '9007199254741780',
          replyRootId: root,
          clientGeneratedId: request.params!['clientGeneratedId'],
          message: '话题回复',
        });
        await fixture.whenStable();
        expect(component['draft']()).toBe('');
      }
    },
  );

  it('confirms unpin in the normal message menu before removing it', async () => {
    TestBed.inject(ChatStore).invalidate();
    const details = TestBed.inject(ChatStore).ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...structuredClone(wireChat), myRole: GroupRole.admin });
    const pinId = encodeId('200');
    events.next({
      type: ServerWsMessageType.pinAdded,
      payload: {
        chatId: testChat.id,
        messageId: testMessage.id,
        pinId,
        pin: { id: pinId, chatId: testChat.id, pinnedAt: testMessage.createdAt, pinnedBy: 1, message: testMessage },
      },
    });
    await details;
    const alert = fixture.nativeElement.querySelector('app-message-menu ion-alert') as HTMLIonAlertElement;
    const openConfirmation = async () => {
      const presented = new Promise<void>((resolve) =>
        alert.addEventListener('ionAlertDidPresent', () => resolve(), { once: true }),
      );
      component['menu']()!['selection'].set({
        messageId: testMessage.id,
        element: document.createElement('div'),
        rect: new DOMRect(),
        own: false,
      });
      await component['menu']()!['choose'](MessageAction.Pin);
      fixture.detectChanges();
      await presented;
    };
    await openConfirmation();
    expect(alert.header).toBe('取消置顶');
    expect(alert.isOpen).toBe(true);
    peer.expectNone('pins.delete');
    await alert.dismiss(undefined, 'cancel');
    fixture.detectChanges();
    expect(component['pins']().items()).toHaveLength(1);
    await openConfirmation();
    await alert.dismiss(undefined, 'confirm');
    (await peer.expectAsync('pins.delete', { chatId: wireChat.id, pinId: '200' })).flush(null);
    await fixture.whenStable();
    expect(component['menu']()!['notice']()).toBe(MessageNotice.Unpinned);
  });

  it('blocks pin actions when membership no longer permits them', async () => {
    TestBed.inject(ChatStore).invalidate();
    const details = TestBed.inject(ChatStore).ensureDetails(testChat.id);
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...structuredClone(wireChat), myRole: GroupRole.member });
    await details;
    component['menu']()!['selection'].set({
      messageId: testMessage.id,
      element: document.createElement('div'),
      rect: new DOMRect(),
      own: false,
    });
    await component['menu']()!['choose'](MessageAction.Pin);
    expect(component['menu']()!['confirmation']()).toBeUndefined();
    component['menu']()!['confirmation'].set({ action: MessageAction.Pin, message: testMessage, pinned: true });
    await component['menu']()!['confirm'](new CustomEvent('didDismiss', { detail: { role: 'confirm' } }));
    peer.expectNone('pins.delete');
    component['menu']()!['selection'].set(undefined);
  });

  it('saves the previous draft on navigation and ignores the old conversation pagination response', async () => {
    component['draft'].set('旧会话草稿');
    const loading = component['loadPage'](PageDirection.Older);
    await Promise.resolve();
    const oldPage = peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id });
    fixture.componentRef.setInput('id', '9007199254740995');
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: '9007199254740995' }).flush({ ...wireChat, id: '9007199254740995' });
    const nextTick = deferred<void>();
    setTimeout(nextTick.resolve, 0);
    await nextTick.promise;
    peer
      .expect('messages.list', { chatId: '9007199254740995', max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [], olderCursor: null });
    await Promise.resolve();
    await settleMetadata();
    fixture.detectChanges();
    oldPage.flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: 'stale-page' }] });
    await loading;
    expect(component['conversation'].items()).toEqual([]);
    expect(component['draft']()).toBe('');
    expect(TestBed.inject(DraftStore).get(testChat.id)?.text).toBe('旧会话草稿');
    expect(TestBed.inject(DraftStore).get(encodeId('9007199254740995'))).toBeUndefined();
  });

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

  async function scrollIntoConversationHistory() {
    Object.defineProperties(scroll, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 100));
    const originalRow = fixture.nativeElement.querySelector('app-message') as HTMLElement;
    vi.spyOn(originalRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 10, 300, 60));
    component.ionViewDidEnter();
    await fixture.whenStable();
    await settleMetadata();
    scroll.scrollTop = 120;
    await component['trackScroll']();
  }

  it.each([false, true])('keeps the cached reading position (scrolls again: %s)', async (scrolled) => {
    await scrollIntoConversationHistory();
    await visitOtherConversation();
    expect(fixture.nativeElement.querySelector('app-message')?.textContent).toContain(otherConversationMessage.message);
    const chatInfo = TestBed.inject(ChatStore);
    vi.mocked(chatInfo.markRead).mockClear();
    const readState = deferred<{ unreadCount: number; lastReadMessageId: SnowflakeID }>();
    vi.mocked(chatInfo.cachedReadState).mockReturnValueOnce(undefined);
    vi.mocked(chatInfo.getReadState).mockReturnValueOnce(readState.promise);

    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('app-message') as HTMLElement;
    expect(row.textContent).toContain(wireMessage.message);
    expect(row.textContent).not.toContain(otherConversationMessage.message);
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).toBeNull();
    expect(chatInfo.getReadState).toHaveBeenCalledWith(testChat.id);
    let rowTop = 130;
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, rowTop - scroll.scrollTop, 300, 60));
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(120);
    await settleMetadata();

    expect(chatInfo.markRead).not.toHaveBeenCalled();
    const replacement = await peer.expectAsync('messages.list', {
      chatId: wireChat.id,
      max: 50,
      around: wireMessage.id,
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(chatInfo.markRead).not.toHaveBeenCalled();
    peer.expectNone('messages.list');
    readState.resolve({ unreadCount: 80, lastReadMessageId: encodeId('9007199254741020') });

    if (scrolled) {
      component['noteReadingScroll'](new WheelEvent('wheel'), scroll);
      scroll.scrollTop = 110;
      await component['onScroll']();
    }
    rowTop = 160;
    replacement.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, message: '当前正文' }],
      olderCursor: wireMessage.id,
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('app-message')?.textContent).toContain('当前正文');
    });
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(scrolled ? 140 : 150);
    expect(chatInfo.markRead).toHaveBeenCalledWith(testChat.id, testMessage.id);
  });

  it('opens the next visible message when the saved history message was removed', async () => {
    await scrollIntoConversationHistory();
    component.ionViewDidLeave();
    component.ionViewWillEnter();
    component.ionViewDidEnter();
    fixture.detectChanges();
    const replacement = await peer.expectAsync('messages.list', {
      chatId: wireChat.id,
      max: 50,
      around: wireMessage.id,
    });
    const nextId = '9007199254741020';
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset['messageId'] === nextId ? new DOMRect(0, 170 - scroll.scrollTop, 40, 40) : getRect.call(this);
    });
    replacement.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: nextId, clientGeneratedId: 'next-message' }],
    });
    await settleMetadata();
    await vi.waitFor(() => expect(scroll.scrollTop).toBe(170));
  });

  it('fetches an out-of-range explicit target without blanking A or moving B when A completes late', async () => {
    await scrollIntoConversationHistory();
    await visitOtherConversation();
    const targetId = '9007199254741999';
    const router = TestBed.inject(Router);
    router.resetConfig([{ path: 'chats/chat/:id', children: [] }]);
    await router.navigateByUrl(`/chats/chat/${wireChat.id}`, {
      info: new MessageNavigation(testChat.id, undefined, encodeId(targetId)),
    });
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    const target = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: targetId });
    expect(fixture.nativeElement.querySelector('app-message')?.textContent).toContain(wireMessage.message);
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).toBeNull();

    fixture.componentRef.setInput('id', otherConversationId);
    fixture.detectChanges();
    const replacement = await peer.expectAsync('messages.list', { chatId: otherConversationId, max: 50 });
    await component['positionAndRead']();
    scroll.scrollTop = 37;
    target.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: targetId, message: '迟到的目标' }],
    });
    await Promise.resolve();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')?.textContent).toContain(otherConversationMessage.message);
    expect(scroll.scrollTop).toBe(37);

    replacement.flush({ chatSettings: { showMembershipMessages: true }, messages: [otherConversationMessage] });
    await settleMetadata();
    await fixture.whenStable();
  });

  it('restores a known empty window offline on ordinary reentry and calibrates it on reconnect', async () => {
    const open = component['conversation'].open(encodeId('100'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [],
    });
    await open;
    component.ionViewDidLeave();
    expect(component['conversation'].page()).toBeUndefined();

    const readState = deferred<{ unreadCount: number }>();
    const chatInfo = TestBed.inject(ChatStore);
    realtime.connected.set(false);
    vi.mocked(chatInfo.cachedReadState).mockReturnValueOnce(undefined);
    vi.mocked(chatInfo.getReadState).mockReturnValueOnce(readState.promise);
    component.ionViewWillEnter();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.message-list .ion-text-center')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).toBeNull();
    peer.expectNone('messages.list');

    readState.resolve({ unreadCount: 0 });
    await vi.waitFor(() => expect(component['pendingNavigation']()).toBeUndefined());
    expect(component['conversation'].provisional()).toBe(true);
    peer.expectNone('messages.list');

    realtime.connected.set(true);
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush(testUser);
    peer.expect('groups.get', { chatId: wireChat.id }).flush(wireChat);
    const replacement = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 });
    peer.expectNone('messages.list');
    replacement.flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['conversation'].provisional()).toBe(false);
  });

  it('reuses the parent message and avatar when returning from a topic, then merges missed messages', async () => {
    const router = TestBed.inject(Router);
    const parent = `/chats/chat/${wireChat.id}`;
    const url = vi.spyOn(router, 'url', 'get').mockReturnValue(`${parent}/thread/${wireMessage.id}`);
    const row = fixture.nativeElement.querySelector('app-message');
    const avatar = row.querySelector('ion-avatar');
    expect(avatar).not.toBeNull();
    component['updateDraft']('群里的草稿');
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    expect(component['active']()).toBe(false);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(row.querySelector('ion-avatar')).toBe(avatar);
    const reading = vi.mocked(TestBed.inject(ChatStore).markRead);
    reading.mockClear();
    await component['trackScroll']();
    expect(reading).not.toHaveBeenCalled();

    url.mockReturnValue(parent);
    component.ionViewWillEnter();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(row.querySelector('ion-avatar')).toBe(avatar);
    expect(component['draft']()).toBe('群里的草稿');
    expect(fixture.nativeElement.querySelector('app-message-list-skeleton')).toBeNull();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wireMessage,
          id: '9007199254741010',
          clientGeneratedId: 'missed-in-topic',
          message: '新消息',
          sender: { ...wireMessage.sender, uid: wireMessage.sender.uid + 1 },
        },
      ],
    });
    await vi.waitFor(() => expect(component['conversation'].items()).toHaveLength(2));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(row.querySelector('ion-avatar')).toBe(avatar);
  });

  it('releases a covered parent when navigation leaves its group and topics', () => {
    const router = TestBed.inject(Router);
    const url = vi.spyOn(router, 'url', 'get').mockReturnValue(`/chats/chat/${wireChat.id}/thread/${wireMessage.id}`);
    component.ionViewDidLeave();
    expect(component['conversation'].items()).toHaveLength(1);
    url.mockReturnValue('/chats');
    (router.events as Subject<NavigationEnd>).next(new NavigationEnd(1, '/chats', '/chats'));
    expect(component['conversation'].page()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('app-message')).toBeNull();
  });

  it('shows the first draft preview automatically and keeps link management behind the icon', async () => {
    const url = 'https://example.com/';
    component['updateDraft'](url);
    fixture.detectChanges();
    peer.expectNone('messages.previewLinks');
    const button = fixture.nativeElement.querySelector('.link-preview-button') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.querySelector('.link-badge')).not.toBeNull();
    await vi.waitFor(() => expect(component['linkPreviewPanel']()).toBeDefined());
    const request = await vi.waitFor(() => peer.expect('messages.previewLinks', { chatId: wireChat.id, urls: [url] }));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.draft-preview .skeleton')).not.toBeNull();
    request.flush([{ url, status: 'ready', title: 'Draft title' }]);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.reply-context app-message-link-previews').textContent).toContain(
      'Draft title',
    );
    expect(fixture.nativeElement.querySelector('.draft-preview .skeleton')).toBeNull();
    expect(component['linkPreviewOpen']()).toBe(false);
    button.click();
    fixture.detectChanges();
    component['setLinkChoices']([{ url, status: LinkPreviewInputStatus.disabled }]);
    component.ionViewWillLeave();
    expect(TestBed.inject(DraftStore).get(testChat.id)?.linkPreviews).toEqual([
      { url, status: LinkPreviewInputStatus.disabled },
    ]);
    await component['escapeComposer']();
    expect(component['linkPreviewOpen']()).toBe(false);
    component['updateDraft']('No link');
    fixture.detectChanges();
    peer.expectNone('messages.previewLinks');
    expect(component['draftLinks']()).toEqual([]);
  });

  it('falls back to the original link when the send draft preview is unavailable', async () => {
    const url = 'https://example.com/';
    component['updateDraft'](url);
    fixture.detectChanges();
    const request = await vi.waitFor(() => peer.expect('messages.previewLinks', { chatId: wireChat.id, urls: [url] }));
    request.flush([{ url, status: 'unavailable' }]);
    await fixture.whenStable();
    fixture.detectChanges();
    const fallback = fixture.nativeElement.querySelector('.draft-link-fallback') as HTMLAnchorElement;
    expect(fallback.textContent?.trim()).toBe(url);
    expect(fallback.href).toBe(url);
    expect(fixture.nativeElement.querySelector('.draft-preview .skeleton')).toBeNull();
    component['setLinkChoices']([{ url, status: LinkPreviewInputStatus.disabled }]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.draft-link-fallback')).toBeNull();
  });

  it('discards transient editing on leave and restores only the ordinary send draft', async () => {
    const text = 'Next https://example.com/';
    const choices = [{ url: 'https://example.com/', status: LinkPreviewInputStatus.disabled }];
    component['updateDraft'](text);
    component['setLinkChoices'](choices);
    component['startReply'](testMessage);
    component['startEdit'](testMessage);
    component['updateDraft']('Transient edit');
    component.ionViewDidLeave();
    const drafts = TestBed.inject(DraftStore);
    expect(drafts.get(testChat.id)).toMatchObject({ text, replyTo: wireMessage.id, linkPreviews: choices });
    expect(drafts.get(testChat.id)).not.toHaveProperty('edit');
    component.ionViewWillEnter();
    await fixture.whenStable();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [structuredClone(wireMessage)],
    });
    peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id }).flush(structuredClone(wireMessage));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['editing']()).toBeUndefined();
    expect(component['draft']()).toBe(text);
    expect(component['draftLinks']()).toEqual(choices);
    expect(component['replyTo']()?.id).toBe(testMessage.id);
    peer.expectNone('messages.get');
    peer.expectNone('messages.previewLinks');
  });

  it('preserves the ordinary draft after visiting a topic while editing', async () => {
    const router = TestBed.inject(Router);
    const parent = `/chats/chat/${wireChat.id}`;
    const url = vi.spyOn(router, 'url', 'get').mockReturnValue(`${parent}/thread/${wireMessage.id}`);
    const text = 'Ordinary https://example.com/';
    const choices = [{ url: 'https://example.com/', status: LinkPreviewInputStatus.disabled }];
    component['updateDraft'](text);
    component['setLinkChoices'](choices);
    component['startReply'](testMessage);
    component['startEdit'](testMessage);
    component['updateDraft']('Transient edit');
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    url.mockReturnValue(parent);
    component.ionViewWillEnter();
    fixture.detectChanges();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [],
    });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['editing']()).toBeUndefined();
    expect(component['draft']()).toBe(text);
    expect(component['draftLinks']()).toEqual(choices);
    expect(component['replyTo']()?.id).toBe(testMessage.id);
    component['saveDraft']();
    expect(TestBed.inject(DraftStore).get(testChat.id)).toMatchObject({
      text,
      replyTo: wireMessage.id,
      linkPreviews: choices,
    });
    expect(TestBed.inject(DraftStore).get(testChat.id)).not.toHaveProperty('edit');
  });

  it('confirms changed message text, attachments and link choices before leaving', async () => {
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    component['updateDraft']('Ordinary draft');
    expect(await component['confirmLeaveEdit']()).toBe(true);
    component['startEdit'](testMessage);
    expect(await component['confirmLeaveEdit']()).toBe(true);
    expect(discard).not.toHaveBeenCalled();
    component['updateDraft']('Edited text');
    expect(await component['confirmLeaveEdit']()).toBe(false);
    expect(discard).toHaveBeenCalledWith(DiscardReason.MessageEdit);
    expect(component['editText']()).toBe('Edited text');
    discard.mockResolvedValue(true);
    expect(await component['confirmLeaveEdit']()).toBe(true);
    // The router may still cancel navigation: approval alone must not clear input.
    expect(component['editText']()).toBe('Edited text');
    component['startEdit'](testMessage);
    const attachments = vi.spyOn(component['composer']()!, 'hasAttachmentEdits').mockReturnValue(true);
    discard.mockResolvedValue(false);
    expect(await component['confirmLeaveEdit']()).toBe(false);
    attachments.mockReturnValue(false);
    const url = 'https://example.com/';
    component['startEdit']({ ...testMessage, message: url });
    component['setLinkChoices']([{ url, status: LinkPreviewInputStatus.disabled }]);
    expect(await component['confirmLeaveEdit']()).toBe(false);
    component['setLinkChoices']([{ url, status: LinkPreviewInputStatus.enabled }]);
    expect(await component['confirmLeaveEdit']()).toBe(true);
    expect(component['draft']()).toBe('Ordinary draft');
  });

  it('requests the browser unload confirmation only for an active changed edit', () => {
    const unload = () => {
      fixture.detectChanges();
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    component['updateDraft']('Ordinary draft');
    expect(unload()).toBe(false);
    component['startEdit'](testMessage);
    expect(unload()).toBe(false);
    component['updateDraft']('Changed');
    expect(unload()).toBe(true);
    component['cancelEdit']();
    expect(unload()).toBe(false);
  });

  it('keeps typing and reply selection local, persisting once when navigation starts', () => {
    const drafts = TestBed.inject(DraftStore);
    const write = vi.spyOn(TestBed.inject(AccountStorage), 'set');
    for (const text of ['未', '未发', '未发送']) component['updateDraft'](text);
    component['startReply'](testMessage);
    expect(drafts.get(testChat.id)).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    component.ionViewWillLeave();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '未发送', replyTo: wireMessage.id });
    expect(write).toHaveBeenCalledOnce();
    component.ionViewDidLeave();
    expect(write).toHaveBeenCalledOnce();
  });

  it('saves on backgrounding or pagehide, without saving on a visible event or after leaving', async () => {
    const drafts = TestBed.inject(DraftStore);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    component['updateDraft']('后台保留');
    document.dispatchEvent(new Event('visibilitychange'));
    await fixture.whenStable();
    await settleMetadata();
    expect(drafts.get(testChat.id)).toBeUndefined();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(drafts.get(testChat.id)?.text).toBe('后台保留');
    component['updateDraft']('刷新保留');
    window.dispatchEvent(new Event('pagehide'));
    const saved = drafts.get(testChat.id);
    expect(saved?.text).toBe('刷新保留');
    component.ionViewDidLeave();
    window.dispatchEvent(new Event('pagehide'));
    expect(drafts.get(testChat.id)).toBe(saved);
  });

  it('retains unsent text when cancelling an edit and saves that text when leaving during another edit', () => {
    const drafts = TestBed.inject(DraftStore);
    component['updateDraft']('还没有发送');
    component['startReply'](testMessage);
    component['startEdit'](testMessage);
    component['updateDraft']('编辑已发送的消息');
    expect(drafts.get(testChat.id)).toBeUndefined();
    expect(component['draft']()).toBe('还没有发送');
    component['cancelEdit']();
    expect(component['draft']()).toBe('还没有发送');
    component['startEdit'](testMessage);
    component['updateDraft']('另一次编辑');
    component.ionViewWillLeave();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '还没有发送', replyTo: wireMessage.id });
  });

  it('Escape cancels reply/edit states, confirms changed edits and then allows page navigation', async () => {
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    component['startReply'](testMessage);
    await component['escapeComposer']();
    expect(component['replyTo']()).toBeUndefined();

    component['startEdit'](testMessage);
    await component['escapeComposer']();
    expect(component['editTarget']()).toBeUndefined();

    component['startEdit'](testMessage);
    component['updateDraft']('改动过的编辑');
    await component['escapeComposer']();
    expect(component['editTarget']()).toBeDefined();
    expect(discard).toHaveBeenCalledOnce();
    discard.mockResolvedValue(true);
    await component['escapeComposer']();
    expect(component['editTarget']()).toBeUndefined();
    expect(await component['escapeComposer']()).toBe(false);
  });

  it('keeps unsent attachments until discarding is confirmed before Escape navigation', async () => {
    const composer = component['composer']()!;
    vi.spyOn(composer, 'hasUnsavedAttachments').mockReturnValue(true);
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    expect(await component['escapeComposer']()).toBe(true);
    expect(discard).toHaveBeenCalledWith(DiscardReason.Attachments);
    discard.mockResolvedValue(true);
    expect(await component['escapeComposer']()).toBe(false);
  });

  it('cancels a recording on Escape only after confirmation, without leaving the chat', async () => {
    const composer = component['composer']()!;
    composer.voiceActive.set(true);
    const cancel = vi.spyOn(composer, 'cancelRecording').mockImplementation(() => {});
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    expect(await component['escapeComposer']()).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    discard.mockResolvedValue(true);
    expect(await component['escapeComposer']()).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledWith(DiscardReason.Recording);
  });

  it.each(['background', 'transition', 'left'])(
    'persists only the next draft while an earlier send finishes: %s',
    async (mode) => {
      const drafts = TestBed.inject(DraftStore);
      component['updateDraft']('正在发送');
      const sending = component['sendMessage']();
      const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(component['draft']()).toBe('');
      expect(drafts.get(testChat.id)).toBeUndefined();
      component['updateDraft']('下一条草稿');
      component['startReply'](testMessage);
      if (mode === 'background') {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
      } else {
        component.ionViewWillLeave();
        vi.mocked(TestBed.inject(Router).isActive).mockReturnValue(false);
        if (mode === 'left') component.ionViewDidLeave();
      }
      const saved = drafts.get(testChat.id);
      expect(saved).toMatchObject({ text: '下一条草稿', replyTo: wireMessage.id });
      request.flush({
        ...wireMessage,
        id: '9007199254741005',
        clientGeneratedId: request.params?.['clientGeneratedId'],
        message: '正在发送',
      });
      await sending;
      expect(drafts.get(testChat.id)).toBe(saved);
      if (mode !== 'left') {
        expect(component['draft']()).toBe('下一条草稿');
        expect(component['replyTo']()).toBe(testMessage);
      }
      component.ionViewDidLeave();
      expect(drafts.get(testChat.id)).toBe(saved);
    },
  );

  it.each(['Enter', 'send button'])(
    'clears on %s while the outbox writes and preserves the next draft',
    async (submit) => {
      realtime.connected.set(false);
      const outbox = TestBed.inject(MessageOutbox);
      const storage = TestBed.inject(OutboxStorage);
      const write = deferred<void>();
      const record = {
        save: vi.fn().mockReturnValueOnce(write.promise).mockResolvedValue(undefined),
        pauseAfterSaveFailure: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(storage, 'available', 'get').mockReturnValue(true);
      vi.spyOn(storage, 'create').mockReturnValue(record as unknown as OutboxRecord);
      typeText('提交中');
      const textarea = fixture.debugElement.query(By.directive(IonTextarea));
      if (submit === 'Enter')
        textarea.nativeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      else (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
      fixture.detectChanges();
      const [item] = outbox.items();
      expect(item.message().message).toBe('提交中');
      expect(textarea.componentInstance.value).toBe('');
      typeText('下一条');

      write.reject(new Error('Could not write to IndexedDB'));
      expect(await item.saved).toBe(false);
      if (submit === 'Enter') realtime.failure.set(RpcConnectionFailure.Failed);
      fixture.detectChanges();
      expect(outbox.items()).toEqual([item]);
      expect(textarea.componentInstance.value).toBe('下一条');
      expect(fixture.nativeElement.querySelector('.message-error')).not.toBeNull();
      (fixture.nativeElement.querySelector('.retry-button') as HTMLButtonElement).click();
      await vi.waitFor(() => expect(outbox.hasVolatileChanges()).toBe(false));
      realtime.failure.set(undefined);
      fixture.detectChanges();
      expect(item.delivery()).toBe(MessageDelivery.Sending);
      expect(textarea.componentInstance.value).toBe('下一条');
      expect(fixture.nativeElement.querySelector('.message-error')).toBeNull();
    },
  );

  it('restores a draft after leaving and clears persisted text as soon as it is enqueued', async () => {
    component['updateDraft']('保留草稿');
    component.ionViewDidLeave();
    component.ionViewWillEnter();
    if (component.threadId())
      for (const req of peer.match('messages.get')) req.flush({ ...wireMessage, id: decodeId(component.threadId()!) });
    await fixture.whenStable();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [structuredClone(wireMessage)] });
    await fixture.whenStable();
    expect(component['draft']()).toBe('保留草稿');
    const sending = component['sendMessage']();
    expect(component['draft']()).toBe('');
    expect(TestBed.inject(DraftStore).get(testChat.id)).toBeUndefined();
    const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    request.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: request.params?.['clientGeneratedId'],
      message: '保留草稿',
    });
    await sending;
    expect(TestBed.inject(DraftStore).get(testChat.id)).toBeUndefined();
  });

  it('preserves the reply ID while typing during draft restoration and does not restore a cancelled reply', async () => {
    const drafts = TestBed.inject(DraftStore);
    component.ionViewDidLeave();
    drafts.save(testChat.id, undefined, '回复草稿', testMessage.id);
    component.ionViewWillEnter();
    if (component.threadId())
      for (const req of peer.match('messages.get')) req.flush({ ...wireMessage, id: decodeId(component.threadId()!) });
    await fixture.whenStable();
    const replyRequest = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [structuredClone(wireMessage)] });
    component['updateDraft']('继续编辑');
    expect(drafts.get(testChat.id)?.replyTo).toBe(wireMessage.id);
    component['cancelReply']();
    replyRequest.flush(structuredClone(wireMessage));
    await fixture.whenStable();
    expect(component['replyTo']()).toBeUndefined();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '回复草稿', replyTo: wireMessage.id });
    component.ionViewWillLeave();
    expect(drafts.get(testChat.id)).toMatchObject({ text: '继续编辑', replyTo: undefined });
  });

  it('keeps a failed row in the root outbox across leaving and reentry without restoring submitted input', async () => {
    component['updateDraft']('待重试');
    const sending = component['sendMessage']();
    const item = component['outbox'].items()[0];
    expect(component['draft']()).toBe('');
    expect(component['rows']().at(-1)?.outgoing).toBe(item);
    peer.expect('messages.send', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Unavailable);
    await sending;
    fixture.detectChanges();
    const row: HTMLElement = fixture.nativeElement.querySelector('app-message:last-child');
    expect(row.textContent).toContain('待重试');
    expect(row.querySelector('.retry-button')).not.toBeNull();
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(component['draft']()).toBe('');
    component.ionViewDidLeave();
    expect(TestBed.inject(DraftStore).get(testChat.id)).toBeUndefined();
    expect(TestBed.inject(MessageOutbox).items()).toEqual([item]);
    await reenter();
    expect(component['draft']()).toBe('');
    expect(component['rows']().at(-1)?.outgoing).toBe(item);
    expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button')).not.toBeNull();
    fixture.nativeElement.querySelector('app-message:last-child .retry-button').click();
    const retrying = item.operation;
    fixture.detectChanges();
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button')).toBeNull();
    peer.expect('messages.send', (params) => params['chatId'] === wireChat.id).error(RpcErrorCode.Unavailable);
    await retrying;
    await fixture.whenStable();
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button ion-icon')).not.toBeNull();
  });

  it.each(['response', 'notification'])(
    'retries the failed row with the same UUID and renders one confirmation when %s arrives first',
    async (firstAcknowledgement) => {
      component['draft'].set('  新消息  ');
      const sending = component['sendMessage']();
      const item = component['outbox'].items()[0];
      const first = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(first.params?.['message']).toBe('新消息');
      const body = structuredClone(first.params);
      expect(body?.['clientGeneratedId']).toBe(item.clientGeneratedId);
      expect(component['draft']()).toBe('');
      fixture.detectChanges();
      const local = fixture.debugElement.queryAll(By.directive(Message)).at(-1)!;
      const message = local.componentInstance as Message<MessageContent>;
      expect(message.message().id).toBeUndefined();
      expect(message.delivery()).toBe(MessageDelivery.Sending);
      expect(local.nativeElement.textContent).toContain('新消息');
      first.error(RpcErrorCode.Unavailable);
      await sending;
      fixture.detectChanges();
      expect(component['draft']()).toBe('');
      expect(message.delivery()).toBe(MessageDelivery.Failed);
      expect(local.nativeElement.querySelector('.retry-button')).not.toBeNull();

      component['updateDraft']('确认期间继续写');
      component['startReply'](testMessage);
      local.nativeElement.querySelector('.retry-button').click();
      const retrying = item.operation;
      expect(component['outbox'].retry(item)).toBe(retrying);
      fixture.detectChanges();
      expect(local.nativeElement.querySelector('.retry-button')).toBeNull();
      expect(local.query(By.css('time app-message-status ion-icon')).componentInstance.icon).toBe(timeOutline);
      const retry = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(retry.params).toEqual(body);
      const response = {
        ...wireMessage,
        id: '9007199254741005',
        clientGeneratedId: item.clientGeneratedId,
        message: '新消息',
      };
      const echoed = { ...response, id: encodeId(response.id), chatId: testChat.id };
      if (firstAcknowledgement === 'notification') {
        incoming.next(echoed);
        fixture.detectChanges();
        expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(2);
      }
      retry.flush(structuredClone(response));
      await retrying;
      if (firstAcknowledgement === 'response') incoming.next(echoed);
      await fixture.whenStable();
      expect(component['conversation'].items()).toHaveLength(2);
      expect(component['rows']().filter((row) => row.key === item.clientGeneratedId)).toHaveLength(1);
      expect(component['outbox'].items()).toEqual([]);
      const confirmed = fixture.debugElement.queryAll(By.directive(Message));
      expect(confirmed).toHaveLength(2);
      expect(confirmed.at(-1)!.nativeElement).toBe(local.nativeElement);
      expect(message.message().id).toBe(encodeId(response.id));
      expect(message.interactive()).toBe(true);
      expect(local.nativeElement.querySelector('.retry-button')).toBeNull();
      expect(component['draft']()).toBe('确认期间继续写');
      expect(component['replyTo']()).toBe(testMessage);
      expect(component['composer']()!.text()).toBe('确认期间继续写');
    },
  );

  it('appends local rows in submission order after confirmed messages regardless of createdAt', async () => {
    const timestamp = vi.spyOn(Date.prototype, 'toISOString');
    timestamp.mockReturnValueOnce('2000-01-02T00:00:00Z');
    component['updateDraft']('第一条本地消息');
    const firstSending = component['sendMessage']();
    const firstRequest = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    timestamp.mockReturnValueOnce('2000-01-01T00:00:00Z');
    component['updateDraft']('第二条本地消息');
    void component['sendMessage']();
    const [first, second] = component['outbox'].items();
    expect(first.clientGeneratedId).not.toBe(second.clientGeneratedId);
    expect(first.message().createdAt).toBe('2000-01-02T00:00:00Z');
    expect(second.message().createdAt).toBe('2000-01-01T00:00:00Z');
    peer.expectNone('messages.send');
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741005'),
      clientGeneratedId: 'live-between-submissions-and-confirmation',
      message: '已确认的新消息',
    });
    fixture.detectChanges();
    const rendered = fixture.debugElement.queryAll(By.directive(Message));
    expect(rendered.map((row) => (row.componentInstance as Message<MessageContent>).message().message)).toEqual([
      '测试消息',
      '已确认的新消息',
      '第一条本地消息',
      '第二条本地消息',
    ]);
    expect(
      component['rows']()
        .slice(-2)
        .map((row) => row.outgoing),
    ).toEqual([first, second]);
    expect(component['draft']()).toBe('');
    firstRequest.flush({
      ...wireMessage,
      id: '9007199254741007',
      clientGeneratedId: firstRequest.params?.['clientGeneratedId'],
      message: '第一条本地消息',
    });
    await firstSending;
    const secondRequest = await vi.waitFor(() =>
      peer.expect('messages.send', (params) => params['chatId'] === wireChat.id),
    );
    secondRequest.error(RpcErrorCode.Unavailable);
    await vi.waitFor(() => expect(second.delivery()).toBe(MessageDelivery.Failed));
    await fixture.whenStable();
    const rows = fixture.debugElement.queryAll(By.directive(Message));
    expect(rows).toHaveLength(4);
    expect(rows.at(-1)!.nativeElement).toBe(rendered.at(-1)!.nativeElement);
    expect(component['rows']().at(-1)?.outgoing).toBe(second);
    expect(second.delivery()).toBe(MessageDelivery.Failed);
  });

  it('closes mention suggestions when the send button submits a literal @', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.invalidate();
    const details = chats.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    await details;
    fixture.detectChanges();

    const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
    const input = await textarea.getInputElement();
    input.value = '@';
    input.setSelectionRange(1, 1);
    typeText('@');
    const members = await peer.expectAsync('groups.listMembers');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.mentions')?.textContent).toContain('全体成员');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    const sent = await peer.expectAsync('messages.send');
    expect(sent.params?.['message']).toBe('@');
    sent.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: sent.params?.['clientGeneratedId'],
      message: '@',
    });
    fixture.detectChanges();
    const popupAfterSend = fixture.nativeElement.querySelector('.mentions');

    members.flush({
      members: [{ uid: 42, username: 'Alice', gender: 0, role: GroupRole.member, joinedAt: wireMessage.createdAt }],
    });
    fixture.detectChanges();
    expect(popupAfterSend).toBeNull();
    expect(fixture.nativeElement.querySelector('.mentions')).toBeNull();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(component['draft']()).toBe('');
    peer.expectNone('messages.send');
  });

  it('sends later text while an attachment uploads and displays confirmations in server order', async () => {
    const media = pendingUpload();
    component['updateDraft']('附件消息');
    void component['sendMessage']({ messageType: MessageType.text, attachmentIds: [], uploads: [media.upload] });
    const attachmentItem = component['outbox'].items()[0];
    typeText('先发的文字');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    const firstText = await vi.waitFor(() =>
      peer.expect('messages.send', (params) => params['chatId'] === wireChat.id),
    );
    expect(firstText.params?.['message']).toBe('先发的文字');
    expect(firstText.params?.['attachmentIds']).toEqual([]);
    typeText('后发的文字');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();
    const [, firstTextItem, secondTextItem] = component['outbox'].items();
    fixture.detectChanges();
    expect(component['rows']()).toHaveLength(4);
    expect(attachmentItem.delivery()).toBe(MessageDelivery.Sending);
    expect(media.upload.state().status).toBe(UploadStatus.Uploading);
    peer.expectNone('messages.send');
    typeText('继续保留的草稿');
    firstText.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: firstTextItem.clientGeneratedId,
      message: '先发的文字',
    });
    const secondText = await vi.waitFor(() =>
      peer.expect('messages.send', (params) => params['chatId'] === wireChat.id),
    );
    expect(secondText.params?.['message']).toBe('后发的文字');
    expect(secondText.params?.['clientGeneratedId']).toBe(secondTextItem.clientGeneratedId);
    secondText.flush({
      ...wireMessage,
      id: '9007199254741007',
      clientGeneratedId: secondTextItem.clientGeneratedId,
      message: '后发的文字',
    });
    await vi.waitFor(() => expect(secondTextItem.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(media.upload.state().status).toBe(UploadStatus.Uploading);
    expect(component['outbox'].items()).toEqual([attachmentItem]);
    expect(component['rows']().map((row) => row.message.message)).toEqual([
      '测试消息',
      '先发的文字',
      '后发的文字',
      '附件消息',
    ]);
    media.finish(encodeId('100'));
    const attachment = await vi.waitFor(() =>
      peer.expect('messages.send', (params) => params['chatId'] === wireChat.id),
    );
    expect(attachment.params?.['message']).toBe('附件消息');
    expect(attachment.params?.['attachmentIds']).toEqual(['100']);
    attachment.flush({
      ...wireMessage,
      id: '9007199254741009',
      clientGeneratedId: attachmentItem.clientGeneratedId,
      message: '附件消息',
      hasAttachments: true,
      attachments: [{ id: '100', url: media.upload.url, fileName: 'edit.png', kind: 'image/png', size: 5 }],
    });
    await vi.waitFor(() => expect(attachmentItem.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(component['rows']().map((row) => row.message.id)).toEqual([
      testMessage.id,
      encodeId('9007199254741005'),
      encodeId('9007199254741007'),
      encodeId('9007199254741009'),
    ]);
    expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(4);
    expect(component['rows']().filter((row) => row.key === attachmentItem.clientGeneratedId)).toHaveLength(1);
    expect(component['outbox'].items()).toEqual([]);
    expect(component['draft']()).toBe('继续保留的草稿');
    expect(component['composer']()!.text()).toBe('继续保留的草稿');
  });

  it('retains live messages while older pages load and deduplicates echoed messages', async () => {
    const loading = component['loadPage'](PageDirection.Older);
    await Promise.resolve();
    const olderRequest = peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id });
    const live = { ...testMessage, id: encodeId('9007199254741007'), message: '实时消息' };
    component['atBottom'].set(false);
    component['clearPosition']();
    incoming.next(live);
    incoming.next(live);
    olderRequest.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '9007199254741001' }],
      olderCursor: null,
    });
    await loading;
    expect(component['conversation'].items().map((message) => message.id)).toEqual([
      encodeId('9007199254741001'),
      testMessage.id,
      live.id,
    ]);
    expect(component['position']()).toBeUndefined();
    Object.defineProperty(scroll, 'scrollHeight', { value: 800, configurable: true });
    scroll.scrollTop = 120;
    component['atBottom'].set(true);
    incoming.next({ ...live, id: encodeId('9007199254741009') });
    await fixture.whenStable();
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(800);
  });

  it('hides every membership action from history and live messages, reloading visibility without replacing known message nodes', async () => {
    const actions = [
      [SystemMessageKind.member_joined, 'joined the chat'],
      [SystemMessageKind.member_left, 'left the chat'],
      [SystemMessageKind.member_added, 'added 小花'],
      [SystemMessageKind.member_removed, 'removed 小花'],
    ] as const;
    const loading = component['conversation'].load(PageDirection.Older);
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: actions.map(([systemKind, message], index) => ({
        ...wireMessage,
        id: String(100 + index),
        clientGeneratedId: `membership-${index}`,
        messageType: MessageType.system,
        systemKind,
        message,
        createdAt: '2026-09-04T12:00:00Z',
      })),
    });
    await loading;
    await fixture.whenStable();
    expect(component['rows']()).toHaveLength(5);
    const originalHistory = component['conversation'].items();
    const original = fixture.nativeElement.querySelector(`[data-message-id="${wireMessage.id}"]`);
    membershipMessages.set(false);
    await fixture.whenStable();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage }] });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(1);
    expect(fixture.nativeElement.querySelectorAll('.message-date')).toHaveLength(1);
    expect(fixture.nativeElement.querySelector(`[data-message-id="${wireMessage.id}"]`)).toBe(original);
    const hiddenLive = actions.map(([systemKind, message], index) => ({
      ...testMessage,
      id: encodeId(String(9007199254741010n + BigInt(index))),
      clientGeneratedId: `live-membership-${index}`,
      messageType: MessageType.system,
      systemKind,
      message,
      systemLinks: { uid: 42 },
    }));
    hiddenLive.forEach((message) => incoming.next(message));
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741020'),
      clientGeneratedId: 'normal',
      message: 'joined the chat',
    });
    await fixture.whenStable();
    expect(component['rows']()).toHaveLength(2);
    expect(component['rows']().map(({ first, last, dateBreak }) => ({ first, last, dateBreak }))).toEqual([
      { first: true, last: false, dateBreak: true },
      { first: false, last: true, dateBreak: false },
    ]);
    const retained = [
      'pinned a message',
      'unpinned a message',
      'pinned a message in this thread',
      'unpinned a message in this thread',
      "accepted 小花's friend request",
      'unknown action',
    ];
    retained.forEach((message, index) =>
      incoming.next({
        ...testMessage,
        id: encodeId(String(9007199254741030n + BigInt(index))),
        clientGeneratedId: `retained-${index}`,
        messageType: MessageType.system,
        message,
      }),
    );
    await fixture.whenStable();
    expect(component['rows']()).toHaveLength(8);
    const history = [...originalHistory.slice(0, -1), ...hiddenLive, ...component['conversation'].items()].map(
      (message) => ({
        ...wireMessage,
        ...message,
        id: decodeId(message.id),
        chatId: wireChat.id,
      }),
    );
    membershipMessages.set(true);
    await fixture.whenStable();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: history });
    await fixture.whenStable();
    expect(component['rows']()).toHaveLength(16);
    settlePageRead();
    peer.verify();
    membershipMessages.set(false);
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    await fixture.whenStable();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    expect(component['rows']()).toHaveLength(16);
    settlePageRead();
    peer.verify();
  });

  it('rebuilds the visible range when a continuation discovers settings from another device', async () => {
    const session = TestBed.inject(SessionStore);
    vi.spyOn(TestBed.inject(Preferences), 'showMembershipMessages').mockImplementation(
      () => session.user()?.showMembershipMessages ?? true,
    );
    membershipMessages.set(false);
    await fixture.whenStable();
    const previous = component['conversation'].items();
    const loading = component['conversation'].load(PageDirection.Older);
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: false },
      messages: [{ ...wireMessage, id: '50' }],
    });
    await loading;
    await fixture.whenStable();
    expect(component['conversation'].items()).toEqual(previous);
    const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
    request.flush({ chatSettings: { showMembershipMessages: false }, messages: [{ ...wireMessage }] });
    await fixture.whenStable();
    expect(component['conversation'].hideMembershipMessages).toBe(true);
    expect(component['conversation'].items()).toEqual(previous);
  });

  async function openReadHistory(newerCursor?: string) {
    const opening = component['conversation'].open(encodeId('103'), false, false);
    peer.expect('messages.list', { chatId: wireChat.id, around: '103', max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      newerCursor,
      messages: ['101', '102', '103', '104'].map((id) => ({
        ...wireMessage,
        id,
        clientGeneratedId: `progress-${id}`,
        sender: otherSender,
      })),
    });
    await opening;
    await settleMetadata();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  function readProgressViewport(firstId: number, rowCount: number, height: number, top = 0) {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let viewportHeight = height;
    let scrollHeight = rowCount * 50;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => viewportHeight },
      scrollHeight: { get: () => scrollHeight },
      scrollTop: {
        get: () => top,
        set: (value: number) => (top = Math.max(0, Math.min(value, scrollHeight - viewportHeight))),
      },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 300, viewportHeight));
    const geometry = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset['messageId'];
      return id == null ? geometry.call(this) : new DOMRect(0, (Number(id) - firstId) * 50 - top, 300, 50);
    });
    component['clearPosition']();
    return {
      hidden,
      resize: (value: number) => (viewportHeight = value),
      addRow: () => (scrollHeight += 50),
    };
  }

  it('immediately acknowledges the live tail on opening and when a visible arrival extends it', async () => {
    await openReadHistory();
    const viewport = readProgressViewport(101, 4, 100, 100);
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('104')]]);

    viewport.addRow();
    incoming.next({ ...testMessage, sender: otherSender, id: encodeId('105'), clientGeneratedId: 'progress-105' });
    fixture.detectChanges();
    await component['positionAndRead']();
    expect(markRead.mock.calls).toEqual([
      [testChat.id, encodeId('104')],
      [testChat.id, encodeId('105')],
    ]);
  });

  it.each(['cached', 'confirmed', 'stale'] as const)(
    'can acknowledge the live tail again after marking it unread (previous cursor: %s)',
    async (previousCursor) => {
      await openReadHistory();
      readProgressViewport(101, 4, 100, 100);
      const chats = TestBed.inject(ChatStore);
      const caughtUp = { lastReadMessageId: '104', unreadCount: 0, unreadMentions: 0, unreadReactions: 0 };
      vi.mocked(chats.markRead).mockImplementation(ChatStore.prototype.markRead.bind(chats));
      if (previousCursor === 'cached') setRead(0, encodeId('104'));

      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      const initial =
        previousCursor === 'cached'
          ? undefined
          : peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '104' });
      if (previousCursor === 'cached') expect(chats.markRead).not.toHaveBeenCalled();

      const rewind = chats.markUnread(testChat.id);
      initial?.flush({
        lastReadMessageId: previousCursor === 'stale' ? '102' : '104',
        caughtUp: previousCursor !== 'stale',
        personalRevision: '2',
      });
      if (previousCursor === 'stale') {
        flushRead(await peer.expectAsync('chats.getUnreadStates'), '102', 2, '2');
      }
      const lastReadMessageId = previousCursor === 'stale' ? '102' : '103';
      const unreadCount = previousCursor === 'stale' ? 2 : 1;
      (await peer.expectAsync('chats.markAsUnread', { chatId: wireChat.id })).flush({
        ...caughtUp,
        lastReadMessageId,
        unreadCount,
      });
      flushRead(
        await peer.expectAsync('chats.getUnreadStates', { conversations: [{ chatId: wireChat.id }] }),
        lastReadMessageId,
        unreadCount,
        previousCursor === 'stale' ? '2' : '3',
      );
      await rewind;
      scroll.scrollTop = 0;
      await component['trackScroll'](true);
      scroll.scrollTop = 100;
      await component['trackScroll'](true);
      peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '104' }).flush({
        lastReadMessageId: '104',
        caughtUp: true,
        personalRevision: '4',
      });
      await fixture.whenStable();
    },
  );

  it('waits a fresh second after scroll and visible-row changes, without dropping later progress when scrolling up', async () => {
    await openReadHistory('104');
    const viewport = readProgressViewport(101, 4, 100, 10);
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      vi.advanceTimersByTime(600);
      scroll.scrollTop = 20;
      await component['trackScroll'](true);
      vi.advanceTimersByTime(600);
      expect(markRead).not.toHaveBeenCalled();

      viewport.resize(130);
      await component['trackScroll']();
      vi.advanceTimersByTime(600);
      expect(markRead).not.toHaveBeenCalled();

      scroll.scrollTop = 0;
      await component['trackScroll'](true);
      vi.advanceTimersByTime(999);
      expect(markRead).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('103')]]);

      await component['trackScroll'](true);
      vi.advanceTimersByTime(1000);
      expect(markRead).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks native movement without repositioning and cancels the read delay on a jump', async () => {
    await openReadHistory('104');
    readProgressViewport(101, 4, 100);
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      const anchor = component['visibleScrollAnchor'];
      vi.advanceTimersByTime(900);
      scroll.scrollTop = 50;
      vi.advanceTimersByTime(100);
      expect(markRead).not.toHaveBeenCalled();
      expect(component['visibleScrollAnchor']).toBe(anchor);
      expect(scroll.scrollTop).toBe(50);

      const jump = component['navigateReply'](encodeId('200'));
      const request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '200' });
      vi.advanceTimersByTime(1000);
      expect(markRead).not.toHaveBeenCalled();
      request.error(RpcErrorCode.Unavailable);
      await jump;
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat the last loaded history page row as the live bottom', async () => {
    await openReadHistory('104');
    readProgressViewport(101, 4, 100, 100);
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      vi.advanceTimersByTime(999);
      expect(markRead).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('104')]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['Ionic leave', 'route rebind', 'pagehide'] as const)(
    'flushes previously visible progress before the delay on %s',
    async (departure) => {
      await openReadHistory('104');
      readProgressViewport(101, 4, 100);
      const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        component.ionViewDidEnter();
        await settleMetadata();
        await component['positionAndRead']();
        vi.advanceTimersByTime(300);
        scroll.scrollTop = 50;
        await component['trackScroll'](true);
        expect(markRead).not.toHaveBeenCalled();

        if (departure === 'Ionic leave') {
          component.ionViewWillLeave();
          component.ionViewDidLeave();
        } else if (departure === 'route rebind') {
          fixture.componentRef.setInput('id', otherConversationId);
          fixture.detectChanges();
        } else {
          window.dispatchEvent(new Event('pagehide'));
        }
        expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('103')]]);
        vi.advanceTimersByTime(1000);
        expect(markRead).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
      if (departure === 'route rebind') {
        await visitOtherConversation();
        // The new route waits for chat metadata before requesting its mention targets.
        (await peer.expectAsync('chats.listMentions', { chatId: otherConversationId })).flush({ messageIds: [] });
      } else await settleMetadata();
    },
  );

  it('restarts the history pause after hiding and does not qualify hidden rows', async () => {
    await openReadHistory('104');
    const { hidden } = readProgressViewport(101, 4, 100);
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      vi.advanceTimersByTime(600);

      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      scroll.scrollTop = 100;
      await component['trackScroll'](true);
      vi.advanceTimersByTime(1000);
      expect(markRead).not.toHaveBeenCalled();

      scroll.scrollTop = 0;
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await settleMetadata();
      await component['trackScroll']();
      vi.advanceTimersByTime(999);
      expect(markRead).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('102')]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not acknowledge a message just because an explicit jump positions it in the viewport', async () => {
    await openReadHistory('104');
    readProgressViewport(101, 4, 100);
    const row = fixture.nativeElement.querySelector('app-message[data-message-id="103"]');
    Object.defineProperty(row, 'animate', { value: vi.fn() });
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await component['goTo']({ type: ConversationTargetKind.Message, messageId: encodeId('103') });
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      expect(scroll.scrollTop).toBeGreaterThan(0);
      vi.advanceTimersByTime(1000);
      component.ionViewWillLeave();
      expect(markRead).not.toHaveBeenCalled();
      await settleMetadata();
    } finally {
      vi.useRealTimers();
    }
  });

  it('acknowledges only confirmed replies in the thread scope, not its displayed root', async () => {
    const entry = enterThread('100', {});
    (await peer.expectAsync('pins.listForThread', { chatId: wireChat.id, threadRootId: '100' })).flush({ pins: [] });
    await entry;
    fixture.detectChanges();
    readProgressViewport(100, 3, 50);
    const { markRead, markThreadRead } = TestBed.inject(ChatStore);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      vi.advanceTimersByTime(1000);
      expect(markThreadRead).not.toHaveBeenCalled();

      scroll.scrollTop = 100;
      await component['trackScroll'](true);
      expect(vi.mocked(markThreadRead).mock.calls).toEqual([[testChat.id, encodeId('100'), encodeId('102')]]);
      expect(markRead).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('confirms only the visible message after its bubble is fully visible', async () => {
    membershipMessages.set(false);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    Object.defineProperties(scroll, {
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 220, configurable: true },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const opening = component['conversation'].open(undefined, false, true);
    peer.expect('messages.list', { chatId: wireChat.id, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '100' }],
    });
    await opening;
    await fixture.whenStable();
    await settleMetadata();
    const element = fixture.nativeElement.querySelector('app-message') as HTMLElement;
    const rect = vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 220));
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    markRead.mockClear();
    await component['trackScroll']();
    expect(markRead).not.toHaveBeenCalled();
    rect.mockReturnValue(new DOMRect(0, -20, 300, 220));
    scroll.scrollTop = 20;
    const covered = vi.spyOn(component['panels'], 'covered').mockReturnValue(true);
    await component['trackScroll']();
    expect(markRead).not.toHaveBeenCalled();
    covered.mockReturnValue(false);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await component['trackScroll']();
    expect(markRead).not.toHaveBeenCalled();
    vi.mocked(document.hasFocus).mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    await fixture.whenStable();
    expect(markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('100'));
  });

  const forwardEntries = ['message menu', 'multi-selection', 'topic'] as const;

  async function openLiveViewport() {
    const viewport = { scrollHeight: 220, rowHeight: 220 };
    let top = 20;
    Object.defineProperties(scroll, {
      clientHeight: { value: 200 },
      scrollHeight: { get: () => viewport.scrollHeight },
      scrollTop: { get: () => top, set: (value: number) => (top = Math.min(value, viewport.scrollHeight - 200)) },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const first = fixture.nativeElement.querySelector('app-message') as HTMLElement;
    vi.spyOn(first, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, -scroll.scrollTop, 300, viewport.rowHeight),
    );
    component.ionViewDidEnter();
    await renderHistory();
    await component['trackScroll']();
    expect(component['atBottom']()).toBe(true);
    expect(scroll.scrollTop).toBe(20);
    return viewport;
  }

  it('preserves the message anchor across two height changes behind a route panel', async () => {
    const router = TestBed.inject(Router);
    router.resetConfig([{ path: 'chats/chat/:id', children: [] }]);
    const url = `/chats/chat/${wireChat.id}`;
    await router.navigateByUrl(url);
    const viewport = await openLiveViewport();
    await router.navigateByUrl(url + '?settings=1');
    await fixture.whenStable();
    viewport.scrollHeight += 100;
    await component['trackScroll']();
    expect(scroll.scrollTop).toBe(20);
    viewport.rowHeight += 30;
    viewport.scrollHeight += 30;
    await component['trackScroll']();
    expect(scroll.scrollTop).toBe(50);
    viewport.rowHeight += 30;
    viewport.scrollHeight += 30;
    await component['trackScroll']();
    expect(scroll.scrollTop).toBe(80);
    await router.navigateByUrl(url);
    await fixture.whenStable();
    await settleMetadata();
    await component['trackScroll']();
    expect(scroll.scrollTop).toBe(80);
  });

  it('keeps the shared unread count current while hidden without scrolling or refetching', async () => {
    const viewport = await openLiveViewport();

    const chats = TestBed.inject(ChatStore);
    vi.mocked(chats.cachedReadState).mockReturnValue(undefined);
    setWindowFocus(false);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await fixture.whenStable();

    viewport.scrollHeight += 25;
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741007'),
      sender: otherSender,
      clientGeneratedId: 'background-arrival',
    });
    await notificationSettled();
    expect(scroll.scrollTop).toBe(20);
    expect(chats.unreadCount(testChat.id)).toBe(1);
    peer.expectNone('chats.getUnreadStates');
  });

  it.each(['route panel', 'Ionic modal', 'hidden tab', 'unfocused window'])(
    'holds live arrivals while paused by %s and resumes after scrolling to the bottom',
    async (reason) => {
      const router = TestBed.inject(Router);
      router.resetConfig([{ path: 'chats/chat/:id', children: [] }]);
      const url = `/chats/chat/${wireChat.id}`;
      await router.navigateByUrl(url);
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      const focused = vi.mocked(document.hasFocus);
      const viewport = await openLiveViewport();

      const modal = document.createElement('ion-modal');
      switch (reason) {
        case 'route panel':
          await router.navigateByUrl(url + '?settings=1');
          break;
        case 'Ionic modal':
          document.body.appendChild(modal);
          await fixture.whenStable();
          Object.defineProperty(modal, 'overlayIndex', { value: 1 });
          modal.classList.remove('overlay-hidden');
          modal.dispatchEvent(new Event('ionModalDidPresent', { bubbles: true }));
          break;
        case 'hidden tab':
          hidden.mockReturnValue(true);
          document.dispatchEvent(new Event('visibilitychange'));
          break;
        case 'unfocused window':
          pauseFollowingOnBlur.set(true);
          focused.mockReturnValue(false);
          window.dispatchEvent(new Event('blur'));
          break;
      }

      async function arrive(id: string) {
        viewport.scrollHeight += 25;
        incoming.next({ ...testMessage, id: encodeId(id), clientGeneratedId: id });
        fixture.detectChanges();
        resizes.get(scroll)?.();
        await settleMetadata();
        await fixture.whenStable();
      }

      try {
        await arrive('9007199254741007');
        expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('9007199254741007'));
        expect(scroll.scrollTop).toBe(20);
        expect(component['atBottom']()).toBe(false);

        await router.navigateByUrl(url);
        if (modal.isConnected) {
          modal.dispatchEvent(new Event('ionModalDidDismiss', { bubbles: true }));
          modal.remove();
        }
        hidden.mockReturnValue(false);
        focused.mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        await settleMetadata();
        await fixture.whenStable();
        expect(scroll.scrollTop).toBe(20);
        expect(component['showDownButton']()).toBe(true);

        await arrive('9007199254741008');
        expect(scroll.scrollTop).toBe(20);
        component['noteReadingScroll'](new WheelEvent('wheel'), scroll);
        scroll.scrollTop = viewport.scrollHeight - 200;
        await component['trackScroll'](true);
        expect(component['showDownButton']()).toBe(false);
        await arrive('9007199254741009');
        expect(scroll.scrollTop).toBe(viewport.scrollHeight - 200);
      } finally {
        modal.remove();
      }
    },
  );

  it('follows arrivals in a visible unfocused window when the setting is off', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const chats = TestBed.inject(ChatStore);
    const viewport = await openLiveViewport();

    const markRead = vi.mocked(chats.markRead);
    markRead.mockClear();
    setWindowFocus(false);
    viewport.scrollHeight += 25;
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741007'),
      sender: otherSender,
      clientGeneratedId: 'visible-unfocused',
    });
    fixture.detectChanges();
    const newest = fixture.nativeElement.querySelectorAll('app-message')[1] as HTMLElement;
    vi.spyOn(newest, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 150, 300, 50));
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(45);
    expect(component['atBottom']()).toBe(true);
    expect(markRead).not.toHaveBeenCalled();
    peer.expectNone('chats.getUnreadStates');
    setWindowFocus(true);
    await fixture.whenStable();
    expect(markRead).toHaveBeenCalledWith(testChat.id, encodeId('9007199254741007'));
  });

  it('follows arrivals with the docked chat information sidebar open', async () => {
    const router = TestBed.inject(Router);
    router.resetConfig([{ path: 'chats/chat/:id', children: [] }]);
    const panels = TestBed.inject(PanelNavigation);
    panels.largeScreen.set(true);
    await router.navigateByUrl(`/chats/chat/${wireChat.id}?info=`);
    expect(panels.sidebar()).toBe(true);
    expect(panels.covered()).toBe(false);
    let scrollHeight = 220;
    Object.defineProperties(scroll, {
      clientHeight: { value: 200 },
      scrollHeight: { get: () => scrollHeight },
    });
    await component['positionAndRead']();
    scroll.scrollTop = 20;
    await component['trackScroll']();
    scrollHeight = 245;
    incoming.next({ ...testMessage, id: encodeId('9007199254741007'), clientGeneratedId: 'live-by-sidebar' });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(scrollHeight);
  });

  async function openForwardForReading(entry: (typeof forwardEntries)[number]) {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const chatInfo = TestBed.inject(ChatStore);
    let top = 0;
    Object.defineProperties(scroll, {
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 220, configurable: true },
      scrollTop: {
        get: () => top,
        set: (value: number) => (top = Math.min(value, scroll.scrollHeight - scroll.clientHeight)),
      },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const first = fixture.nativeElement.querySelector('app-message') as HTMLElement;
    const firstRect = vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -20, 300, 200));
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    scroll.scrollTop = 20;
    await component['trackScroll']();
    const markRead = vi.mocked(chatInfo.markRead);
    expect(markRead).toHaveBeenLastCalledWith(testChat.id, testMessage.id);

    if (entry === 'message menu') {
      const menu = component['menu']()!;
      menu.open({ messageId: testMessage.id, element: first, rect: first.getBoundingClientRect(), own: false });
      await menu['choose'](MessageAction.Forward);
    } else if (entry === 'multi-selection') {
      component['beginSelection'](testMessage);
      component['forwardSelection']();
    } else {
      component['topicForwardOpen'].set(true);
    }
    fixture.detectChanges();
    const picker = fixture.debugElement.query(By.directive(ForwardPicker)).componentInstance as ForwardPicker;
    (await peer.expectAsync('threads.list')).flush({ threads: [] });
    for (const request of peer.match('chats.list')) {
      request.flush({ chats: [], chatSettings: { showMembershipMessages: true } });
    }

    markRead.mockClear();
    Object.defineProperty(scroll, 'scrollHeight', { value: 245, configurable: true });
    const live = { ...testMessage, id: encodeId('9007199254741007'), clientGeneratedId: 'behind-forward' };
    incoming.next(live);
    fixture.detectChanges();
    const newest = fixture.nativeElement.querySelectorAll('app-message')[1] as HTMLElement;
    const newestRect = vi.spyOn(newest, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 180, 300, 45));
    await component['positionAndRead']();
    expect(component['conversation'].items().at(-1)?.id).toBe(live.id);
    expect(scroll.scrollTop).toBe(20);
    expect(markRead).not.toHaveBeenCalled();

    return { picker, live, firstRect, newestRect, markRead };
  }

  it.each(forwardEntries)(
    'keeps the reading position when a message arrives on closing forwarding from %s',
    async (entry) => {
      const { picker, live, firstRect, newestRect, markRead } = await openForwardForReading(entry);

      picker.closed.emit();
      Object.defineProperty(scroll, 'scrollHeight', { value: 290, configurable: true });
      const atDismissal = { ...live, id: encodeId('9007199254741008'), clientGeneratedId: 'forward-dismissed' };
      incoming.next(atDismissal);
      fixture.detectChanges();
      const last = fixture.nativeElement.querySelectorAll('app-message')[2] as HTMLElement;
      const lastRect = vi.spyOn(last, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 225, 300, 45));
      await settleMetadata();
      for (const request of peer.match('chats.list')) {
        request.flush({ chats: [], chatSettings: { showMembershipMessages: true } });
      }
      await component['positionAndRead']();
      expect(scroll.scrollTop).toBe(20);
      expect(markRead).not.toHaveBeenCalled();

      component['noteReadingScroll'](new WheelEvent('wheel'), scroll);
      scroll.scrollTop = 90;
      firstRect.mockReturnValue(new DOMRect(0, -90, 300, 200));
      newestRect.mockReturnValue(new DOMRect(0, 110, 300, 45));
      lastRect.mockReturnValue(new DOMRect(0, 155, 300, 45));
      await component['trackScroll'](true);
      Object.defineProperty(scroll, 'scrollHeight', { value: 335, configurable: true });
      incoming.next({ ...live, id: encodeId('9007199254741009'), clientGeneratedId: 'following-again' });
      fixture.detectChanges();
      await component['positionAndRead']();
      expect(scroll.scrollTop).toBe(135);
    },
  );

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

  async function startForwardSyncReplacement() {
    const { reset, receivePage } = mockWindowSync();
    reset();
    const replacement = await peer.expectAsync('messageSync.page', {
      chatId: wireChat.id,
      requestId: 1,
      max: 50,
      around: wireMessage.id,
    });
    return async (messages: MessageResponse[]) => {
      receivePage(1, messages);
      replacement.flush({});
      await fixture.whenStable();
      for (const request of peer.match('chats.list')) {
        request.flush({ chats: [], chatSettings: { showMembershipMessages: true } });
      }
    };
  }

  it('keeps the reading position when sync finishes with the forward picker open', async () => {
    const { picker, live, firstRect, newestRect, markRead } = await openForwardForReading('message menu');
    const replace = await startForwardSyncReplacement();
    await replace([testMessage, live]);
    expect(scroll.scrollTop).toBe(20);
    expect(markRead).not.toHaveBeenCalled();

    picker.closed.emit();
    fixture.detectChanges();
    await settleMetadata();
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(20);
    expect(markRead).not.toHaveBeenCalled();

    scroll.scrollTop = 45;
    firstRect.mockReturnValue(new DOMRect(0, -45, 300, 200));
    newestRect.mockReturnValue(new DOMRect(0, 155, 300, 45));
    await component['trackScroll']();
    expect(markRead).toHaveBeenLastCalledWith(testChat.id, live.id);
  });

  it('keeps the later scroll when sync finishes after closing the forward picker', async () => {
    const { picker, live, firstRect, newestRect, markRead } = await openForwardForReading('multi-selection');
    const replace = await startForwardSyncReplacement();

    picker.closed.emit();
    fixture.detectChanges();
    await settleMetadata();
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(20);

    let addedHeight = 0;
    firstRect.mockImplementation(() => new DOMRect(0, addedHeight - scroll.scrollTop, 300, 200));
    newestRect.mockImplementation(() => new DOMRect(0, addedHeight + 200 - scroll.scrollTop, 300, 45));
    component['noteReadingScroll'](new WheelEvent('wheel'), scroll);
    scroll.scrollTop = 45;
    await component['onScroll']();

    addedHeight = 30;
    Object.defineProperty(scroll, 'scrollHeight', { value: 275, configurable: true });
    const older = { ...testMessage, id: encodeId('9007199254741001'), clientGeneratedId: 'from-sync' };
    await replace([older, testMessage, live]);
    await component['positionAndRead']();

    expect(component['conversation'].items()[0].id).toBe(older.id);
    expect(scroll.scrollTop).toBe(75);
    expect(newestRect().bottom).toBe(200);
    expect(markRead).toHaveBeenLastCalledWith(testChat.id, live.id);
  });

  it('shows a confirmed filtered empty state without advancing a read cursor', async () => {
    membershipMessages.set(false);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const opening = component['conversation'].open(undefined, false, true);
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50 })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await opening;
    await fixture.whenStable();
    await settleMetadata();
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    expect(fixture.nativeElement.textContent).toContain('暂无可显示的消息');
    expect(fixture.nativeElement.querySelector('.pagination-control')).toBeNull();
    expect(TestBed.inject(ChatStore).markRead).not.toHaveBeenCalled();
    peer.verify();
  });

  it('does not send read confirmations for hidden targets or hidden live events', async () => {
    membershipMessages.set(false);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    Object.defineProperty(scroll, 'clientHeight', { value: 200, configurable: true });
    Object.defineProperty(scroll, 'scrollHeight', { value: 800, configurable: true });
    const loading = component['conversation'].open(encodeId('101'), false, true);
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wireMessage,
          id: '101',
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_joined,
          message: 'joined the chat',
        },
      ],
    });
    await loading;
    await fixture.whenStable();
    await settleMetadata();
    component.ionViewDidEnter();
    await settleMetadata();
    component['clearPosition']();
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    markRead.mockClear();
    scroll.scrollTop = 0;
    await component['trackScroll']();
    expect(markRead).not.toHaveBeenCalled();
    scroll.scrollTop = 600;
    await component['trackScroll']();
    expect(component['rows']()).toEqual([]);
    expect(markRead).not.toHaveBeenCalled();
    incoming.next({
      ...testMessage,
      id: encodeId('102'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_left,
      message: 'left the chat',
    });
    await fixture.whenStable();
    expect(markRead).not.toHaveBeenCalled();
    markRead.mockClear();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await component['trackScroll']();
    expect(markRead).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not skip an unread visible message before a hidden tail (deleted tail: %s)',
    async (deletedTail) => {
      membershipMessages.set(false);
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      Object.defineProperties(scroll, {
        clientHeight: { value: 200, configurable: true },
        scrollHeight: { value: 220, configurable: true },
      });
      vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
      const loading = component['conversation'].open(encodeId('100'), false, true);
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [
          { ...wireMessage, id: '100', clientGeneratedId: 'visible' },
          {
            ...wireMessage,
            id: '101',
            clientGeneratedId: 'hidden',
            messageType: MessageType.system,
            systemKind: SystemMessageKind.member_left,
            message: 'left the chat',
          },
          ...(deletedTail
            ? [{ ...wireMessage, id: '102', clientGeneratedId: 'deleted', isDeleted: true, message: null }]
            : []),
        ],
      });
      await loading;
      await fixture.whenStable();
      await settleMetadata();
      const element = fixture.nativeElement.querySelector('app-message') as HTMLElement;
      const rect = vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 220));
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
      markRead.mockClear();
      scroll.scrollTop = 0;
      await component['trackScroll']();
      expect(markRead).not.toHaveBeenCalled();
      rect.mockReturnValue(new DOMRect(0, -20, 300, 220));
      scroll.scrollTop = 20;
      await component['trackScroll']();
      expect(markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('100'));
    },
  );

  it.each([false, true])(
    'locates a visible neighbour of a hidden membership link (following neighbour: %s)',
    async (following) => {
      membershipMessages.set(false);
      const navigating = component['goTo']({ type: ConversationTargetKind.Message, messageId: encodeId('101') });
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [
          { ...wireMessage, id: '100', clientGeneratedId: 'before' },
          {
            ...wireMessage,
            id: '101',
            clientGeneratedId: 'hidden',
            messageType: MessageType.system,
            systemKind: SystemMessageKind.member_joined,
            message: 'joined the chat',
          },
          ...(following ? [{ ...wireMessage, id: '102', clientGeneratedId: 'after' }] : []),
        ],
      });
      await navigating;
      const target = component['position']()!;
      expect(target).toMatchObject({ messageId: encodeId('101') });
      expect(component['renderedPosition'](target)).toMatchObject({ messageId: encodeId(following ? '102' : '100') });
      expect(component['rows']().some(({ message }) => message.id === encodeId('101'))).toBe(false);
    },
  );

  it.each([
    { neighbours: ['100', '103'], anchor: '103', retry: false },
    { neighbours: ['100'], anchor: '100', retry: false },
    { neighbours: [], anchor: undefined, retry: false },
    { neighbours: ['100', '103'], anchor: '103', retry: true },
  ])(
    'retains an all-membership historical location when hiding events ($anchor, retry: $retry)',
    async ({ neighbours, anchor, retry }) => {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      Object.defineProperties(scroll, {
        clientHeight: { value: 200, configurable: true },
        scrollHeight: { value: 1000, configurable: true },
      });
      vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
      const history = ['101', '102'].map((id) => ({
        ...wireMessage,
        id,
        clientGeneratedId: `membership-${id}`,
        messageType: MessageType.system,
        systemKind: SystemMessageKind.member_joined,
        message: 'joined the chat',
      }));
      const loading = component['conversation'].open(encodeId('101'));
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: history,
        olderCursor: '101',
        newerCursor: '102',
      });
      await loading;
      await fixture.whenStable();
      await settleMetadata();
      const elements = [...fixture.nativeElement.querySelectorAll('app-message')] as HTMLElement[];
      elements.forEach((element, index) =>
        vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, index * 50, 300, 50)),
      );
      component.ionViewDidEnter();
      await component['positionAndRead']();
      scroll.scrollTop = 500;
      await component['trackScroll']();
      component['leave'](true);
      membershipMessages.set(false);
      await fixture.whenStable();
      const reopening = vi.spyOn(component['conversation'], 'open');
      component['active'].set(true);
      await fixture.whenStable();
      await settleMetadata();
      let request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' });
      const around = request.params?.['around'];
      if (retry) {
        request.error(RpcErrorCode.Unavailable, 'Unavailable');
        await fixture.whenStable();
        component.ionViewDidEnter();
        await component['positionAndRead']();
        await settleMetadata();
        component['retry']();
        request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' });
      }
      const resolve = vi.fn(component['renderedPosition'].bind(component));
      component['renderedPosition'] = resolve;
      request.flush({
        chatSettings: { showMembershipMessages: true },
        messages: [
          history[0],
          ...neighbours.map((id) => ({ ...wireMessage, id, clientGeneratedId: `visible-${id}` })),
        ].sort((a, b) => Number(a.id) - Number(b.id)),
      });
      await reopening.mock.results.at(-1)!.value;
      await fixture.whenStable();
      expect(around).toBe('101');
      expect(component['rows']().map((row) => decodeId(row.message.id!))).toEqual(neighbours);
      if (anchor) {
        expect(resolve).toHaveReturnedWith(expect.objectContaining({ messageId: encodeId(anchor), offset: 50 }));
      } else {
        expect(scroll.scrollTop).toBe(scroll.scrollHeight);
      }
      peer.verify();
    },
  );

  it('preserves the reading anchor when membership visibility changes under settings', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    Object.defineProperties(scroll, {
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 1000, configurable: true },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const loading = component['conversation'].open(encodeId('100'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wireMessage, id: '100', clientGeneratedId: 'before' },
        {
          ...wireMessage,
          id: '101',
          clientGeneratedId: 'hidden',
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_joined,
          message: 'joined the chat',
        },
        { ...wireMessage, id: '102', clientGeneratedId: 'anchor' },
      ],
    });
    await loading;
    await fixture.whenStable();
    await settleMetadata();
    const history = component['conversation']
      .items()
      .map((message) => ({ ...wireMessage, ...message, id: decodeId(message.id), chatId: wireChat.id }));
    const elements = [...fixture.nativeElement.querySelectorAll('app-message')] as HTMLElement[];
    vi.spyOn(elements[0], 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 300 - scroll.scrollTop, 300, 100),
    );
    vi.spyOn(elements[1], 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 400 - scroll.scrollTop, 300, 40),
    );
    vi.spyOn(elements[2], 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, (membershipMessages() ? 480 : 440) - scroll.scrollTop, 300, 100),
    );
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    scroll.scrollTop = 500;
    await component['trackScroll']();
    component['leave'](true);
    membershipMessages.set(false);
    await fixture.whenStable();
    component['active'].set(true);
    await fixture.whenStable();
    await settleMetadata();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '102' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: history.filter((message) => message.id !== '101').map((message) => ({ ...message })),
    });
    await fixture.whenStable();
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(460);
    expect(fixture.nativeElement.querySelector('[data-message-id="102"]')).toBe(elements[2]);
    component['leave'](true);
    membershipMessages.set(true);
    await fixture.whenStable();
    component['active'].set(true);
    await fixture.whenStable();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, around: '102' })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: history });
    await fixture.whenStable();
    await settleMetadata();
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(500);
  });

  it('hides membership messages before delayed group metadata arrives on direct entry', async () => {
    membershipMessages.set(false);
    const chatId = '9007199254740995';
    fixture.componentRef.setInput('id', chatId);
    fixture.detectChanges();
    const metadata = peer.expect('groups.get', { chatId });
    await Promise.resolve();
    peer.expect('messages.list', { chatId, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wireMessage,
          chatId,
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_joined,
          message: 'joined the chat',
        },
      ],
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(0);
    metadata.flush({ ...wireChat, id: chatId });
    await settleMetadata();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(0);
  });

  it('keeps both pagination cursors when an entire page consists of hidden membership messages', async () => {
    membershipMessages.set(false);
    const opening = component['conversation'].open(encodeId('101'), false, true);
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wireMessage,
          id: '101',
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_joined,
          message: 'joined the chat',
        },
      ],
      olderCursor: '101',
      newerCursor: '101',
    });
    await opening;
    await fixture.whenStable();
    expect(component['rows']()).toEqual([]);
    expect(fixture.nativeElement.querySelectorAll('.pagination-control')).toHaveLength(2);
    expect(fixture.nativeElement.textContent).not.toContain('暂无可显示的消息');
    const hiddenPage = component['loadPage'](PageDirection.Newer);
    await Promise.resolve();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wireMessage,
          id: '102',
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_left,
          message: 'left the chat',
        },
      ],
      newerCursor: '102',
    });
    await hiddenPage;
    await fixture.whenStable();
    expect(component['rows']()).toEqual([]);
    expect(component['conversation'].page()?.olderCursor).toBe(encodeId('101'));
    expect(component['conversation'].page()?.newerCursor).toBe(encodeId('102'));
    const visiblePage = component['loadPage'](PageDirection.Newer);
    await Promise.resolve();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: '102' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '103', clientGeneratedId: 'visible' }],
    });
    await visiblePage;
    await fixture.whenStable();
    expect(component['rows']().map(({ message }) => message.id)).toEqual([encodeId('103')]);
    expect(component['conversation'].items()).toHaveLength(3);
    expect(component['conversation'].atLatest()).toBe(true);
  });

  it('renders grouping flags from the loaded and live message range', async () => {
    incoming.next({ ...testMessage, id: encodeId('9007199254741005') });
    await fixture.whenStable();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelectorAll('.sender')).toHaveLength(1);
    expect(element.querySelectorAll('app-message ion-avatar')).toHaveLength(1);
    expect(element.querySelectorAll('.message-date')).toHaveLength(1);
    expect(element.querySelector(`[data-message-id="${wireMessage.id}"] .chat-row.last`)).toBeNull();
    expect(element.querySelector('[data-message-id="9007199254741005"] .sender')).toBeNull();
    expect(element.querySelector('[data-message-id="9007199254741005"] .chat-row.last')).not.toBeNull();
  });

  it('moves the selected reply into the failed row and retries it without changing the next reply draft', async () => {
    vi.spyOn(IonTextarea.prototype, 'setFocus').mockResolvedValue();
    component['startReply'](testMessage);
    component['draft'].set('回复内容');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.reply-context').textContent).toContain('测试用户');
    const sending = component['sendMessage']();
    const item = component['outbox'].items()[0];
    const first = peer.expect('messages.send');
    expect(first.params?.['chatId']).toBe(wireChat.id);
    expect(first.params?.['replyToId']).toBe(wireMessage.id);
    expect(component['draft']()).toBe('');
    expect(component['replyTo']()).toBeUndefined();
    expect(component['savedReplyId']()).toBeUndefined();
    expect(item.message().replyToMessage).toMatchObject(testMessage);
    first.error(RpcErrorCode.Unavailable, 'Unavailable');
    await sending;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.reply-context')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message:last-child .reply-preview').textContent).toContain(
      '测试消息',
    );
    const nextReply = { ...testMessage, id: encodeId('9007199254741009'), clientGeneratedId: 'next-reply' };
    component['updateDraft']('下一条回复');
    component['startReply'](nextReply);
    const retrying = component['outbox'].retry(item);
    const retry = peer.expect('messages.send');
    expect(retry.params).toEqual(first.params);
    retry.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: retry.params?.['clientGeneratedId'],
      message: '回复内容',
      replyToMessage: structuredClone(wireMessage),
    });
    await retrying;
    await fixture.whenStable();
    expect(component['draft']()).toBe('下一条回复');
    expect(component['replyTo']()).toBe(nextReply);
    const nextSending = component['sendMessage']();
    const next = peer.expect('messages.send');
    expect(next.params?.['clientGeneratedId']).not.toBe(item.clientGeneratedId);
    expect(next.params?.['replyToId']).toBe(decodeId(nextReply.id));
    next.error(RpcErrorCode.Unavailable, 'Unavailable');
    await nextSending;
    expect(component['replyTo']()).toBeUndefined();
    expect(component['outbox'].items().at(-1)?.message().replyToMessage).toMatchObject(nextReply);
  });

  const resumeRows = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, i) => ({
      ...wireMessage,
      id: String(first + i),
      clientGeneratedId: `resume-row-${first + i}`,
    }));

  const unreadRows = (first: number, last: number) =>
    resumeRows(first, last).map((row) => ({ ...row, sender: otherSender }));

  function historyPage(
    messages: ReturnType<typeof resumeRows>,
    cursors: { olderCursor?: string; newerCursor?: string } = {},
  ) {
    return { chatSettings: { showMembershipMessages: true }, messages, ...cursors };
  }

  function historyAround(around: string) {
    return peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around });
  }

  function enterHistory() {
    component.ionViewWillEnter();
    component.ionViewDidEnter();
    fixture.detectChanges();
  }

  async function renderHistory() {
    await settleMetadata();
    await fixture.whenStable();
  }

  function startReadingScroll(top: number) {
    component['noteReadingScroll'](new WheelEvent('wheel'), scroll);
    component['onScrollStart']();
    scroll.scrollTop = top;
  }

  async function scrollHistoryTo(top: number) {
    startReadingScroll(top);
    await component['onScroll']();
    await component['onScrollEnd']();
  }

  function setWindowFocus(focused: boolean) {
    vi.mocked(document.hasFocus).mockReturnValue(focused);
    window.dispatchEvent(new Event(focused ? 'focus' : 'blur'));
  }

  async function openHistoryForResume(
    top: number,
    {
      viewportHeight = 100,
      rowHeight = () => 40,
      rows = resumeRows(100, 149),
      olderCursor = '100',
      newerCursor,
    }: {
      viewportHeight?: number;
      rowHeight?: () => number;
      rows?: ReturnType<typeof resumeRows>;
      olderCursor?: string | null;
      newerCursor?: string;
    } = {},
  ) {
    const initial = component['conversation'].open(encodeId('100'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: rows,
      olderCursor,
      newerCursor,
    });
    await initial;
    const height = () => component['messageEntries']().length * rowHeight();
    const clamp = (value: number) => Math.max(0, Math.min(value, height() - viewportHeight));
    Object.defineProperties(scroll, {
      clientHeight: { value: viewportHeight },
      scrollHeight: { get: height },
      scrollTop: { get: () => clamp(top), set: (value: number) => (top = clamp(value)) },
    });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, viewportHeight));
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset['messageId'];
      if (!id) return getRect.call(this);
      // Geometry belongs to the DOM even while a replacement range is waiting to render.
      const index = component['messageElements']().findIndex((row) => row.nativeElement === this);
      if (index < 0) return getRect.call(this);
      return new DOMRect(0, index * rowHeight() - scroll.scrollTop, 300, rowHeight());
    });
    component.ionViewDidEnter();
    await renderHistory();
    await component['trackScroll']();
  }

  it.each(['scroll end', 'leave'])(
    'records the actual bottom before the last ionScroll arrives (%s)',
    async (event) => {
      const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
      await openHistoryForResume(8);

      startReadingScroll(scroll.scrollHeight);
      if (event === 'scroll end') {
        await component['onScrollEnd']();
      } else {
        vi.mocked(TestBed.inject(Router).isActive).mockReturnValue(false);
        component.ionViewWillLeave();
        component.ionViewDidLeave();
        await settleMetadata();
      }

      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: testChat.id }), {
        after: encodeId('149'),
      });
      expect(TestBed.inject(ChatStore).markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('149'));
    },
  );

  async function scrollToLiveTail() {
    await openHistoryForResume(400);
    await scrollHistoryTo(1900);
    expect(component['resumeAfter']).toBe(encodeId('149'));
  }

  it('keeps the last followed message on reentry while read requests are pending', async () => {
    const data = TestBed.inject(ChatStore);
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await scrollToLiveTail();
    for (let id = 150; id <= 160; id++) {
      incoming.next({
        ...testMessage,
        sender: otherSender,
        id: encodeId(String(id)),
        clientGeneratedId: 'resume-row-' + id,
      });
      fixture.detectChanges();
      await fixture.whenStable();
    }
    expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
    expect(data.markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('160'));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: testChat.id }), { after: encodeId('160') });
    setRead(11, encodeId('149'));
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    await settleMetadata();
    vi.mocked(data.cachedReadState).mockReturnValue({ lastReadMessageId: encodeId('149'), unreadCount: 11 });
    vi.spyOn(data, 'pendingReadThrough').mockReturnValue(encodeId('160'));
    enterHistory();
    const req = await historyAround('160');
    req.flush(historyPage(unreadRows(111, 160), { olderCursor: '111' }));
    await renderHistory();
    expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
  });

  it.each(['before', 'after'])(
    'retires the continuation when acknowledged %s taking the recent window',
    async (when) => {
      const data = TestBed.inject(ChatStore);
      const positions = TestBed.inject(ReadingPositions);
      const clear = vi.spyOn(positions, 'clearAfter').mockResolvedValue();
      await scrollToLiveTail();
      component.ionViewWillLeave();
      component.ionViewDidLeave();
      await settleMetadata();
      setRead(12, encodeId('148'));
      expect(clear).not.toHaveBeenCalled();
      if (when === 'before') setRead(11, encodeId('149'));
      vi.mocked(data.cachedReadState).mockReturnValue({
        lastReadMessageId: encodeId(when === 'before' ? '149' : '101'),
        unreadCount: 11,
      });
      enterHistory();
      const req = await historyAround('149');
      if (when === 'after') setRead(11, encodeId('149'));
      else expect(component['resumeAfter']).toBeUndefined();
      expect(clear).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: testChat.id }), encodeId('149'));
      req.flush(historyPage(unreadRows(111, 160), { olderCursor: '111' }));
      await renderHistory();
      if (when === 'after') expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('150'));
      setRead(0, encodeId('160'));
      expect(component['resumeAfter']).toBeUndefined();
    },
  );

  it.each(['thread', 'reopen'])('freezes the reading position before exit momentum (%s)', async (via) => {
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await openHistoryForResume(400);
    const url =
      via === 'thread'
        ? vi.spyOn(TestBed.inject(Router), 'url', 'get').mockReturnValue(`/chats/chat/${wireChat.id}/thread/100`)
        : undefined;
    startReadingScroll(1600);
    component.ionViewWillLeave();
    scroll.scrollTop = 1900;
    await component['onScroll']();
    component.ionViewDidLeave();
    await settleMetadata();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: testChat.id }), {
      messageId: encodeId('140'),
      offset: 40,
    });
    const mark = vi.mocked(TestBed.inject(ChatStore).markRead);
    expect(mark).toHaveBeenLastCalledWith(testChat.id, encodeId('141'));
    url?.mockRestore();
    enterHistory();
    expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('140'));
    const request = via === 'thread' ? await peer.expectAsync('messages.list') : await historyAround('140');
    request.flush(historyPage(via === 'thread' ? [] : resumeRows(100, 149)));
    await renderHistory();
    expect(scroll.scrollTop).toBe(1600);
    expect(mark).toHaveBeenCalledExactlyOnceWith(testChat.id, encodeId('141'));
  });

  it('ignores a late read confirmation after scrolling back into history', async () => {
    const clear = vi.spyOn(TestBed.inject(ReadingPositions), 'clearAfter').mockResolvedValue();
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await openHistoryForResume(400);
    for (const top of [1900, 400]) {
      startReadingScroll(top);
      await component['trackScroll'](true);
      await component['onScrollEnd']();
    }
    setRead(0, encodeId('149'));
    expect(clear).not.toHaveBeenCalled();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: testChat.id }), {
      messageId: encodeId('110'),
      offset: 40,
    });
  });

  it.each(['hidden', 'unfocused', 'covered'])('does not advance the final native scroll while %s', async (mode) => {
    await openHistoryForResume(400);
    startReadingScroll(scroll.scrollHeight);
    if (mode === 'hidden') vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    if (mode === 'unfocused') vi.mocked(document.hasFocus).mockReturnValue(false);
    if (mode === 'covered') vi.spyOn(component['panels'], 'coversMessages').mockReturnValue(true);
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    await settleMetadata();
    expect(TestBed.inject(ChatStore).markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('111'));
  });

  it('measures the previous conversation before an input change replaces its rows', async () => {
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await openHistoryForResume(300);
    startReadingScroll(500);
    await component['onScroll']();
    scroll.scrollTop = scroll.scrollHeight;
    await visitOtherConversation();
    await settleMetadata();
    expect(TestBed.inject(ChatStore).markRead).toHaveBeenCalledWith(testChat.id, encodeId('149'));
    expect(save.mock.calls).toEqual([
      [expect.objectContaining({ chatId: testChat.id }), { after: encodeId('149') }],
      [
        expect.objectContaining({ chatId: encodeId(otherConversationId) }),
        { after: encodeId(otherConversationMessage.id) },
      ],
    ]);
  });

  it.each(['native', 'ionic'])(
    'keeps the first explicit jump until manual scrolling cancels it (%s)',
    async (event) => {
      await openHistoryForResume(300);
      const jump = component['navigateReply'](encodeId('200'));
      const request = peer.expect('messages.list', { chatId: wireChat.id, around: '200', max: 50 });
      TestBed.inject(ConversationNavigation).goTo(testChat.id, { type: ConversationTargetKind.Latest });
      await component['goTo']({ type: ConversationTargetKind.Message, messageId: encodeId('250') });
      peer.expectNone('messages.list');
      expect(component['pendingNavigation']()).toMatchObject({ messageId: encodeId('200') });

      startReadingScroll(500);
      if (event === 'ionic') await component['onScroll']();
      request.flush(historyPage(resumeRows(180, 220)));
      expect(await jump).toBeUndefined();
      await component['onScrollEnd']();
      await fixture.whenStable();
      expect(component['pendingNavigation']()).toBeUndefined();
      expect(component['conversation'].items()[0].id).toBe(encodeId('100'));
      expect(scroll.scrollTop).toBe(500);
    },
  );

  it('keeps the sent message as the continuation until its read acknowledgement', async () => {
    const clear = vi.spyOn(TestBed.inject(ReadingPositions), 'clearAfter').mockResolvedValue();
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await openHistoryForResume(300);
    setRead(0, encodeId('149'));
    component['draft'].set('回到最新');
    const sending = component['sendMessage']();
    const request = peer.expect('messages.send');
    request.flush({ ...wireMessage, id: '150', clientGeneratedId: request.params?.['clientGeneratedId'] });
    await sending;
    await fixture.whenStable();
    peer.expectNone('messages.list');
    expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
    const scope = expect.objectContaining({ chatId: testChat.id });
    expect(save).toHaveBeenLastCalledWith(scope, { after: encodeId('150') });
    expect(clear).not.toHaveBeenCalled();
    setRead(0, encodeId('150'));
    expect(clear).toHaveBeenCalledExactlyOnceWith(scope, encodeId('150'));
  });

  it('uses pending read progress while keeping newly arrived unread messages reachable', async () => {
    const data = TestBed.inject(ChatStore);
    vi.mocked(data.cachedReadState).mockReturnValue({ lastReadMessageId: encodeId('100'), unreadCount: 100 });
    vi.spyOn(data, 'pendingReadThrough').mockReturnValue(encodeId('150'));
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    peer
      .expect('messages.list', { chatId: wireChat.id, around: '150', max: 50 })
      .flush(historyPage(unreadRows(140, 170), { newerCursor: '170' }));
    expect(await opening).toBe(LoadResult.Success);
    expect(component['firstUnreadId']()).toBe(encodeId('151'));
  });

  function mockSavedPosition() {
    const positions = TestBed.inject(ReadingPositions);
    let saved: ReadingPosition | undefined = { messageId: encodeId('100') };
    vi.spyOn(positions, 'get').mockImplementation(async () => saved);
    vi.spyOn(positions, 'set').mockImplementation(async (_, position) => {
      saved = position;
    });
    const clear = vi.spyOn(positions, 'clearAfter').mockImplementation(async (_, after) => {
      if (saved && 'after' in saved && saved.after === after) saved = undefined;
    });
    return { get: () => saved, clear };
  }

  it.each(['slow read', 'unfocused', 'failed read'])(
    'keeps the calibrated tail across reentry without acknowledgement (%s)',
    async (mode) => {
      const data = TestBed.inject(ChatStore);
      const read = deferred<{ lastReadMessageId: SnowflakeID; unreadCount: number }>();
      const saved = mockSavedPosition();
      await openHistoryForResume(8);
      component.ionViewDidLeave();
      await settleMetadata();
      const cursor = { lastReadMessageId: encodeId('101'), unreadCount: 48 };
      vi.mocked(data.markRead).mockClear();
      if (mode === 'failed read') vi.mocked(data.markRead).mockRejectedValueOnce(new Error('offline'));
      vi.mocked(data.cachedReadState).mockReturnValue(mode === 'slow read' ? undefined : cursor);
      vi.mocked(data.getReadState).mockReturnValue(read.promise);
      enterHistory();
      const req = await historyAround('100');
      await component['positionAndRead']();
      await settleMetadata();
      await scrollHistoryTo(scroll.scrollHeight);
      if (mode === 'unfocused') vi.mocked(document.hasFocus).mockReturnValue(false);
      req.flush(historyPage(resumeRows(100, 149), { olderCursor: '100' }));
      await renderHistory();
      component.ionViewWillLeave();
      component.ionViewDidLeave();
      await settleMetadata();
      expect(saved.get()).toEqual({ after: encodeId('149') });
      if (mode === 'failed read') expect(data.markRead).toHaveBeenCalledWith(testChat.id, encodeId('149'));
      else expect(data.markRead).not.toHaveBeenCalled();
      read.resolve(cursor);
      vi.mocked(document.hasFocus).mockReturnValue(true);
      vi.mocked(data.cachedReadState).mockReturnValue(cursor);
      enterHistory();
      const again = await historyAround('149');
      again.flush(historyPage(resumeRows(125, 174), { olderCursor: '125', newerCursor: '174' }));
      await renderHistory();
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('150'));
    },
  );

  async function browseDuringCalibration(through: number, top: number) {
    await openHistoryForResume(8, { rows: unreadRows(100, 149) });
    component.ionViewDidLeave();
    await settleMetadata();
    const data = TestBed.inject(ChatStore);
    const lastReadMessageId = encodeId(String(through));
    vi.mocked(data.cachedReadState).mockReturnValue({ unreadCount: 249 - through, lastReadMessageId });
    enterHistory();
    const calibration = await historyAround('100');
    await component['positionAndRead']();
    await settleMetadata();
    setRead(249 - through, lastReadMessageId);
    await scrollHistoryTo(top);
    expect(component['showDownButton']()).toBe(true);
    expect(component['conversation'].provisional()).toBe(true);
    vi.mocked(data.markRead).mockClear();
    return { data, calibration };
  }

  async function jumpToTail() {
    const latest = component['navigateDown']();
    const request = await peer.expectAsync('messages.list');
    request.flush(historyPage(unreadRows(200, 249), { olderCursor: '200' }));
    await latest;
    await fixture.whenStable();
    expect(request.params?.['around']).toBeUndefined();
    expect(component['followingLatest']()).toBe(true);
    expect(TestBed.inject(ChatStore).markRead).toHaveBeenCalledWith(testChat.id, encodeId('249'));
  }

  it.each([440, 1600])('continues to latest after reaching the cached unread start at scrollTop %i', async (top) => {
    const { calibration } = await browseDuringCalibration(110, top);
    expect(component['unreadStartId']()).toBe(encodeId('111'));
    await jumpToTail();
    calibration.flush(historyPage(unreadRows(75, 125), { newerCursor: '125' }));
    await fixture.whenStable();
    expect(component['visibleScrollAnchor']?.visibleThrough).toBe(encodeId('249'));
  });

  it.each([0, 3])('resolves the unread start during calibration after %i recalls before render', async (count) => {
    const { data, calibration } = await browseDuringCalibration(149, 1600);
    const jumping = component['navigateDown']();
    const request = await historyAround('149');
    request.flush(historyPage(unreadRows(124, 174), { olderCursor: '124', newerCursor: '174' }));
    await jumping;
    for (const row of component['conversation']
      .items()
      .filter((m) => m.id >= encodeId('150'))
      .slice(0, count))
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
    calibration.flush(historyPage(unreadRows(75, 125), { newerCursor: '125' }));
    await renderHistory();
    expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId(String(150 + count)));
    expect(component['followingLatest']()).toBe(false);
    expect(data.markRead).not.toHaveBeenCalledWith(testChat.id, encodeId('174'));
    if (!count) await jumpToTail();
    else {
      component.ionViewWillLeave();
      await settleMetadata();
      expect(data.markRead).toHaveBeenCalledExactlyOnceWith(testChat.id, encodeId(String(151 + count)));
    }
  });

  async function recallOnlyUnreadBeforeRender(shortPage = false) {
    const { data, calibration } = await browseDuringCalibration(149, shortPage ? 0 : 1600);
    const jumping = component['navigateDown']();
    const request = await historyAround('149');
    request.flush({
      chatSettings: { showMembershipMessages: true },
      messages: shortPage
        ? [...unreadRows(149, 150), ...resumeRows(174, 174)]
        : [...unreadRows(124, 150), ...resumeRows(151, 174)],
      olderCursor: shortPage ? '149' : '124',
      newerCursor: '174',
    });
    await jumping;
    const row = component['conversation'].items().find((m) => m.id === encodeId('150'))!;
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
    calibration.flush(historyPage(unreadRows(75, 125), { newerCursor: '125' }));
    fixture.detectChanges();
    return data;
  }

  const nextUnreadPage = { chatId: wireChat.id, max: 50, after: '174' };
  async function failUnreadPage(shortPage = false) {
    const data = await recallOnlyUnreadBeforeRender(shortPage);
    const next = await peer.expectAsync('messages.list', nextUnreadPage);
    next.error(RpcErrorCode.Unavailable);
    await vi.waitFor(() => expect(component['pendingNavigation']()).toBeUndefined());
    expect(component['conversation'].errorDirection()).toBe(PageDirection.Newer);
    await fixture.whenStable();
    await component['positionAndRead']();
    expect(component['position']()).toBeUndefined();
    expect(component['canObserveReadProgress']()).toBe(false);
    expect(data.markRead).not.toHaveBeenCalled();
    return data;
  }

  it('does not confirm a failed unread jump through prepend compensation', async () => {
    const data = await failUnreadPage(true);
    const anchor = component['visibleScrollAnchor'];
    expect(scroll.scrollTop).toBe(0);
    const older = component['loadPage'](PageDirection.Older);
    const page = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, before: '149' });
    page.flush(historyPage(unreadRows(99, 148)));
    await older;
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(1980);
    expect(component['canObserveReadProgress']()).toBe(false);
    expect(component['visibleScrollAnchor']).toEqual(anchor);
    const newer = component['loadPage'](PageDirection.Newer);
    const next = await peer.expectAsync('messages.list', nextUnreadPage);
    expect(component['pendingNavigation']()).toBeUndefined();
    next.flush(historyPage(unreadRows(175, 224)));
    await newer;
    await fixture.whenStable();
    expect(component['canObserveReadProgress']()).toBe(false);
    expect(component['visibleScrollAnchor']).toEqual(anchor);
    expect(scroll.scrollTop).toBe(1980);
    component.ionViewWillLeave();
    await settleMetadata();
    expect(data.markRead).not.toHaveBeenCalled();
  });

  it.each([false, true])('lets a sync replacement take over unread paging (failed: %s)', async (failed) => {
    if (failed) await failUnreadPage();
    else await recallOnlyUnreadBeforeRender();
    const pending = failed ? undefined : await peer.expectAsync('messages.list', nextUnreadPage);
    const response = resetSyncWindow();
    const fresh = await peer.expectAsync('messageSync.page');
    response(1, 125, 190);
    fresh.flush({});
    pending?.flush(historyPage(unreadRows(175, 224)));
    await renderHistory();
    expect(component['conversation'].items().at(-1)?.id).toEqual(encodeId('190'));
    expect(component['conversation'].error()).toBeUndefined();
    expect(component['position']()).toBeUndefined();
    expect(component['canObserveReadProgress']()).toBe(true);
    expect(component['pendingNavigation']()).toBeUndefined();
  });

  it('drops the failed target when manual scrolling confirms the new viewport', async () => {
    await failUnreadPage();
    await scrollHistoryTo(400);
    expect(component['canObserveReadProgress']()).toBe(true);
    void component['retryNewer']();
    const next = await peer.expectAsync('messages.list', nextUnreadPage);
    expect(component['pendingNavigation']()).toBeUndefined();
    next.flush(historyPage(unreadRows(175, 224)));
    await renderHistory();
    expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('134'));
  });

  it.each(['repeat', 'scroll', 'retry'])(
    'continues paging if the only unread target is recalled before render (%s)',
    async (mode) => {
      const data = mode === 'retry' ? await failUnreadPage() : await recallOnlyUnreadBeforeRender();
      if (mode === 'retry') void component['retryNewer']();
      const next = await peer.expectAsync('messages.list', nextUnreadPage);
      if (mode === 'repeat') {
        expect(component['explicitNavigation']()?.type).toBe(ConversationTargetKind.Unread);
        await component['navigateDown']();
        await component['navigateReply'](encodeId('300'));
      } else if (mode === 'scroll') {
        await scrollHistoryTo(400);
        expect(component['pendingNavigation']()).toBeUndefined();
      } else if (mode === 'retry') {
        expect(component['explicitNavigation']()?.type).toBe(ConversationTargetKind.Unread);
      }
      await component['positionAndRead']();
      peer.expectNone('messages.list');
      expect(data.markRead).not.toHaveBeenCalled();
      next.flush(historyPage(unreadRows(175, 224), { newerCursor: '224' }));
      await renderHistory();
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId(mode === 'scroll' ? '134' : '175'));
      expect(component['pendingNavigation']()).toBeUndefined();
    },
  );

  async function scrollToCachedTail(native = false) {
    await openHistoryForResume(8);
    component.ionViewDidLeave();
    enterHistory();
    const calibration = await historyAround('100');
    await component['positionAndRead']();
    await settleMetadata();

    startReadingScroll(scroll.scrollHeight);
    if (!native) {
      await component['onScroll']();
      await component['onScrollEnd']();
    }
    return calibration;
  }

  it('waits for the rendered rows when an equal-sized replacement moves the same anchor', async () => {
    const opening = vi.spyOn(component['conversation'], 'open');
    const calibration = await scrollToCachedTail();
    const mark = vi.mocked(TestBed.inject(ChatStore).markRead);
    mark.mockClear();
    const gate = deferred<HTMLElement>();
    vi.mocked(IonContent.prototype.getScrollElement).mockReturnValueOnce(gate.promise);
    const pending = component['positionAndRead']();
    calibration.flush(historyPage(unreadRows(111, 160), { olderCursor: '111' }));
    await opening.mock.results.at(-1)!.value;
    expect(component['messageElements']()[0].nativeElement.dataset['messageId']).toBe('100');
    gate.resolve(scroll);
    await pending;
    expect(component['position']()).toMatchObject({ messageId: encodeId('147') });
    expect(mark).not.toHaveBeenCalled();
    fixture.detectChanges();
    await renderHistory();
    expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('147'));
    expect(scroll.scrollTop).toBe(1460);
    component['flushReadProgress']();
    expect(mark).not.toHaveBeenCalledWith(testChat.id, encodeId('160'));
  });

  it.each(['tail', 'history', 'stay'])('measures the old DOM before a replacement renders (%s)', async (mode) => {
    const { save, mark } = await scrollBeforeWindowRender(resumeRows(111, 160), false);
    scroll.scrollTop = mode === 'history' ? 1200 : 1900;
    if (mode === 'stay') {
      await component['onScroll']();
      await component['onScrollEnd']();
    } else {
      component.ionViewWillLeave();
      component.ionViewDidLeave();
    }
    await renderHistory();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId: testChat.id }),
      mode === 'history' ? { messageId: encodeId('130'), offset: 40 } : { after: encodeId('149') },
    );
    expect(mark).not.toHaveBeenCalledWith(testChat.id, encodeId('160'));
    if (mode === 'stay') expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('147'));
  });

  async function scrollBeforeWindowRender(replacementRows = resumeRows(115, 164), recenter = true) {
    const opening = vi.spyOn(component['conversation'], 'open');
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    const calibration = await scrollToCachedTail();
    const mark = vi.mocked(TestBed.inject(ChatStore).markRead);
    mark.mockClear();
    component['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -300 }), scroll);
    component['onScrollStart']();
    scroll.scrollTop = 1600;
    let replacement = calibration;
    if (recenter) {
      calibration.flush(historyPage(resumeRows(75, 124), { olderCursor: '75', newerCursor: '124' }));
      replacement = await historyAround('140');
    }
    replacement.flush({
      chatSettings: { showMembershipMessages: true },
      messages: replacementRows.map((row) => ({ ...row, sender: otherSender })),
      olderCursor: replacementRows[0].id,
    });
    await opening.mock.results[0]!.value;
    const firstRow = () => component['messageElements']()[0].nativeElement.dataset['messageId'];
    expect(firstRow()).toBe('100');
    save.mockClear();
    return { opening, save, mark, firstRow };
  }

  it('keeps recalls from the accepted range when recentering fails', async () => {
    // The recall happened offline, so only the fresh history page knows about it.
    const { opening, firstRow, mark } = await scrollBeforeWindowRender(
      resumeRows(113, 164).filter(({ id }) => id !== '130' && id !== '131'),
    );
    scroll.scrollTop = 200;
    await component['onScroll']();
    const correction = await historyAround('105');
    fixture.detectChanges();
    const checkRange = () => {
      expect(firstRow()).toBe('100');
      const ids = component['conversation'].items().map(({ id }) => id);
      expect(ids).toContain(encodeId('105'));
      expect(ids).toContain(encodeId('129'));
      expect(ids).toContain(encodeId('132'));
      for (const id of ['130', '131']) {
        expect(ids).not.toContain(encodeId(id));
        expect(fixture.nativeElement.querySelector(`[data-message-id="${id}"]`)).toBeNull();
      }
      expect(mark).not.toHaveBeenCalled();
    };
    checkRange();
    correction.error(RpcErrorCode.Unavailable);
    await opening.mock.results.at(-1)!.value;
    await fixture.whenStable();
    checkRange();
  });

  it('preserves native movement when the scroll handler finishes after rendering', async () => {
    const { save, mark } = await scrollBeforeWindowRender();
    scroll.scrollTop = 1900;
    const gate = deferred<HTMLElement>();
    vi.mocked(IonContent.prototype.getScrollElement).mockReturnValueOnce(gate.promise);
    const pending = component['onScroll']();
    fixture.detectChanges();
    await fixture.whenStable();
    gate.resolve(scroll);
    await pending;
    await component['onScrollEnd']();
    await renderHistory();
    expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('147'));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: testChat.id }), { after: encodeId('149') });
    expect(mark).not.toHaveBeenCalledWith(testChat.id, encodeId('164'));
  });

  it.each(['native', 'retry', 'thread'])(
    'retains the visible rows when the final scroll leaves the replacement range (%s)',
    async (mode) => {
      const { opening, save, mark, firstRow } = await scrollBeforeWindowRender();
      scroll.scrollTop = 200;
      if (mode === 'thread') {
        const parent = '/chats/chat/' + wireChat.id;
        const url = vi.spyOn(TestBed.inject(Router), 'url', 'get').mockReturnValue(parent + '/thread/100');
        component.ionViewWillLeave();
        component.ionViewDidLeave();
        await settleMetadata();
        url.mockReturnValue(parent);
        component.ionViewWillEnter();
        component.ionViewDidEnter();
      } else if (mode === 'retry') await component['onScroll']();
      fixture.detectChanges();
      const params = { chatId: wireChat.id, max: 50, around: '105' };
      let correction = await peer.expectAsync('messages.list', params);
      if (mode === 'retry') {
        correction.error(RpcErrorCode.Unavailable);
        await opening.mock.results.at(-1)!.value;
        await fixture.whenStable();
        expect(firstRow()).toBe('100');
        component['retry']();
        correction = await peer.expectAsync('messages.list', params);
      }
      fixture.detectChanges();
      expect(firstRow()).toBe('100');
      expect(mark).not.toHaveBeenCalled();
      correction.flush(historyPage(resumeRows(80, 129), { olderCursor: '80', newerCursor: '129' }));
      await opening.mock.results.at(-1)!.value;
      if (mode !== 'thread') await component['onScrollEnd']();
      await renderHistory();
      expect(firstRow()).toBe('80');
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('105'));
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: testChat.id }), {
        messageId: encodeId('105'),
        offset: 40,
      });
      expect(mark).not.toHaveBeenCalledWith(testChat.id, encodeId('164'));
    },
  );

  it.each(['before', 'after'])('follows the cached tail when acknowledged %s calibration', async (when) => {
    const calibration = await scrollToCachedTail();
    expect(component['resumeAfter']).toBe(encodeId('149'));
    if (when === 'before') setRead(0, encodeId('149'));
    calibration.flush(historyPage(resumeRows(100, 149), { olderCursor: '100' }));
    await renderHistory();
    if (when === 'after') setRead(0, encodeId('149'));
    expect(component['resumeAfter']).toBeUndefined();
    expect(component['followingLatest']()).toBe(true);
    incoming.next({ ...testMessage, id: encodeId('150'), clientGeneratedId: 'arrival-150' });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(1940);
  });

  it.each(['newer messages', 'scroll up'])(
    'keeps the viewport after an early acknowledgement (%s)',
    async (scenario) => {
      const calibration = await scrollToCachedTail();
      setRead(0, encodeId('149'));
      if (scenario === 'scroll up') {
        component['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -300 }), scroll);
        scroll.scrollTop = 1600;
        await component['onScroll']();
      }
      const anchor = component['visibleScrollAnchor'];
      calibration.flush({
        chatSettings: { showMembershipMessages: true },
        messages: scenario === 'scroll up' ? resumeRows(100, 149) : resumeRows(111, 160),
        olderCursor: scenario === 'scroll up' ? '100' : '111',
      });
      await renderHistory();
      expect(component['visibleScrollAnchor']).toEqual({ ...anchor, resumeAfter: undefined });
      expect(component['followingLatest']()).toBe(false);
    },
  );

  it.each([
    { via: 'reopen' },
    { via: 'native' },
    { via: 'thread' },
    { via: 'thread', ack: 'away' },
    { via: 'reopen', ack: 'away' },
    { via: 'reopen', ack: 'before leave' },
    { via: 'reopen', latest: true },
    { via: 'thread', latest: true, ack: 'away' },
  ])('restores the cached tail via $via (latest: $latest, acknowledgement: $ack)', async ({ via, latest, ack }) => {
    const saved = mockSavedPosition();
    const calibration = await scrollToCachedTail(via === 'native');
    const url =
      via === 'thread'
        ? vi.spyOn(TestBed.inject(Router), 'url', 'get').mockReturnValue(`/chats/chat/${wireChat.id}/thread/100`)
        : undefined;
    if (ack === 'before leave') setRead(0, encodeId('149'));
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    url?.mockRestore();
    if (ack === 'away') setRead(0, encodeId('149'));
    expect(saved.get()).toEqual(ack ? undefined : { after: encodeId('149') });
    vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue({
      unreadCount: ack ? (latest ? 0 : 25) : 80,
      lastReadMessageId: encodeId(ack ? '149' : '105'),
    });
    enterHistory();

    const replacement = await historyAround(via === 'thread' ? '147' : '149');
    replacement.flush(
      latest
        ? historyPage(resumeRows(100, 149), { olderCursor: '100' })
        : historyPage(resumeRows(125, 174), { olderCursor: '125', newerCursor: '174' }),
    );
    calibration.flush(historyPage(resumeRows(80, 129), { newerCursor: '129' }));
    await renderHistory();
    if (ack) expect(component['resumeAfter']).toBeUndefined();
    if (latest && !ack) {
      expect(saved.get()).toEqual({ after: encodeId('149') });
      setRead(0, encodeId('149'));
      expect(saved.clear).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ chatId: testChat.id }),
        encodeId('149'),
      );
      expect(component['resumeAfter']).toBeUndefined();
    }
    if (latest) {
      expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
      expect(component['followingLatest']()).toBe(true);
      incoming.next({ ...testMessage, id: encodeId('150'), clientGeneratedId: 'arrival-150' });
      fixture.detectChanges();
      await fixture.whenStable();
      expect(scroll.scrollTop).toBe(1940);
    } else {
      if (!ack) expect(saved.get()).toEqual({ after: encodeId('149') });
      expect(scroll.scrollTop).toBe((150 - 125) * 40 - (via === 'thread' ? 100 : 0));
      expect(component['followingLatest']()).toBe(false);
    }
  });

  it.each([
    { through: 160, empty: true },
    { through: 147 },
    { through: 149 },
    { through: 155, thread: true },
    { through: 160 },
  ])(
    'restores the viewport after recalls through $through (thread: $thread, empty: $empty)',
    async ({ through, thread, empty }) => {
      const calibration = await scrollToCachedTail();
      const previous = empty ? [] : resumeRows(111, 146);
      const newer = resumeRows(through + 1, 160);
      if (thread) {
        const url = vi
          .spyOn(TestBed.inject(Router), 'url', 'get')
          .mockReturnValue(`/chats/chat/${wireChat.id}/thread/100`);
        component.ionViewWillLeave();
        component.ionViewDidLeave();
        url.mockRestore();
        await settleMetadata();
        enterHistory();
        const request = await historyAround('147');
        calibration.flush(historyPage(resumeRows(100, 149)));
        request.flush(historyPage(previous, { newerCursor: '146' }));
        const page = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '146' });
        expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('147'));
        page.flush(historyPage(newer));
      } else calibration.flush(historyPage([...previous, ...newer]));
      await renderHistory();
      if (empty) {
        expect(component['visibleScrollAnchor']).toBeUndefined();
        expect(scroll.scrollTop).toBe(0);
      } else if (newer.length) {
        expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId(String(through + 1)));
        expect(scroll.scrollTop).toBe(previous.length * 40);
        expect(component['followingLatest']()).toBe(false);
      } else {
        expect(component['visibleScrollAnchor']?.visibleThrough).toBe(encodeId('146'));
        expect(component['followingLatest']()).toBe(true);
      }
      peer.expectNone('messages.list');
    },
  );

  it.each(['before render', 'during paging'])(
    'rechecks a recalled fallback %s without reading past it',
    async (when) => {
      const opening = vi.spyOn(component['conversation'], 'open');
      const calibration = await scrollToCachedTail();
      const paging = vi.spyOn(component['conversation'], 'load');
      const mark = vi.mocked(TestBed.inject(ChatStore).markRead);
      mark.mockClear();
      const paged = when === 'during paging';
      calibration.flush({
        chatSettings: { showMembershipMessages: true },
        messages: [...resumeRows(111, 146), ...resumeRows(148, paged ? 149 : 160)].map((row) => ({
          ...row,
          sender: otherSender,
        })),
        olderCursor: '111',
        newerCursor: paged ? '149' : undefined,
      });
      await opening.mock.results.at(-1)!.value;
      const newer = paged
        ? await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '149' })
        : undefined;
      expect(component['position']()).toMatchObject({ messageId: encodeId('147') });
      const fallback = component['conversation'].items().find((row) => row.id === encodeId('148'))!;
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...fallback, isDeleted: true } });
      fixture.detectChanges();
      await renderHistory();
      if (newer) {
        expect(mark).not.toHaveBeenCalled();
        expect(component['position']()).toMatchObject({ messageId: encodeId('147') });
        newer.flush(historyPage(unreadRows(150, 160)));
        await paging.mock.results.at(-1)!.value;
        await fixture.whenStable();
      }
      await component['positionAndRead']();
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('149'));
      expect(component['position']()).toBeUndefined();
      component['flushReadProgress']();
      expect(mark).toHaveBeenCalledExactlyOnceWith(testChat.id, encodeId('150'));
      peer.expectNone('messages.list');
    },
  );

  it.each([25, 580])('restores only a valid saved offset without a recent window (%s)', async (offset) => {
    await openHistoryForResume(300);
    vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ messageId: encodeId('110'), offset });
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    (await historyAround('110')).flush(historyPage(resumeRows(100, 149)));
    expect(await opening).toBe(LoadResult.Success);
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(offset === 25 ? 11 * 40 - 25 : 10 * 40);
  });

  it.each(['before response', 'before render', 'after empty response'])(
    'resumes after a persisted cached tail when arrivals occur %s',
    async (when) => {
      await openHistoryForResume(300);
      vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ after: encodeId('149') });
      const opening = component['goTo']({ type: ConversationTargetKind.Resume });
      (await historyAround('149')).flush({
        chatSettings: { showMembershipMessages: true },
        messages:
          when === 'before response' ? resumeRows(125, 174) : when === 'before render' ? resumeRows(100, 149) : [],
        newerCursor: when === 'before response' ? '174' : undefined,
      });
      expect(await opening).toBe(LoadResult.Success);
      if (when !== 'before response') {
        for (let id = 150; id <= 160; id++)
          incoming.next({
            ...testMessage,
            sender: otherSender,
            id: encodeId(String(id)),
            clientGeneratedId: 'progress-' + id,
          });
      }
      fixture.detectChanges();
      await fixture.whenStable();
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('150'));
      expect(component['followingLatest']()).toBe(false);
      expect(TestBed.inject(ChatStore).markRead).not.toHaveBeenCalledWith(testChat.id, encodeId('160'));
    },
  );

  it.each([
    { when: 'while unfocused', first: 110, last: 159 },
    { when: 'before read acknowledgement', pending: true, first: 110, last: 159 },
    { when: 'after refocusing', focusBeforeResponse: true, first: 110, last: 159 },
    {
      when: 'when the tail omits the anchor',
      focusBeforeResponse: true,
      first: 136,
      last: 160,
      initialPage: historyPage(resumeRows(180, 229), { olderCursor: '180' }),
    },
    {
      when: 'when the tail ends inside the viewport',
      focusBeforeResponse: true,
      first: 136,
      last: 160,
      initialPage: historyPage(resumeRows(124, 148), { olderCursor: '124', newerCursor: '148' }),
    },
    { when: 'when no messages arrived', first: 100, last: 149 },
  ])(
    'keeps the visible messages $when during cached reentry',
    async ({ focusBeforeResponse, first, last, initialPage, pending }) => {
      pauseFollowingOnBlur.set(true);
      const saved = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
      if (!pending) setRead(0, encodeId('149'));
      await openHistoryForResume(1900);
      if (pending)
        expect(saved).toHaveBeenCalledWith(expect.objectContaining({ chatId: testChat.id }), {
          after: encodeId('149'),
        });
      saved.mockClear();
      const anchor = component['visibleScrollAnchor'];
      expect(anchor?.messageId).toBe(encodeId('147'));
      component.ionViewDidLeave();
      enterHistory();

      let replacement = await peer.expectAsync('messages.list', {
        chatId: wireChat.id,
        max: 50,
        ...(pending ? { around: '149' } : {}),
      });
      await component['positionAndRead']();
      expect(scroll.scrollTop).toBe(1900);
      setWindowFocus(false);
      if (focusBeforeResponse) setWindowFocus(true);
      if (initialPage) {
        replacement.flush(initialPage);
        replacement = await historyAround('147');
        expect(component['conversation'].items().at(0)?.id).toBe(encodeId('100'));
        expect(scroll.scrollTop).toBe(1900);
      }
      replacement.flush(historyPage(resumeRows(first, last), { olderCursor: String(first) }));
      await renderHistory();
      expect(component['visibleScrollAnchor']).toEqual(anchor);
      if (!focusBeforeResponse) setWindowFocus(true);
      await component['positionAndRead']();
      expect(scroll.scrollTop).toBe(1900 - (first - 100) * 40);
      expect(saved).not.toHaveBeenCalled();

      const arrival = { ...testMessage, id: encodeId(String(last + 1)), clientGeneratedId: 'after-resume' };
      incoming.next(arrival);
      fixture.detectChanges();
      await fixture.whenStable();
      if (last === 149) expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
      else {
        expect(component['visibleScrollAnchor']).toEqual(anchor);
        expect(component['showDownButton']()).toBe(true);
      }
    },
  );

  it.each([false, true])(
    'fills a tall paused viewport before replacing its rows (refocus first: %s)',
    async (early) => {
      pauseFollowingOnBlur.set(true);
      setRead(0, encodeId('149'));
      await openHistoryForResume(720, { viewportHeight: 1280 });
      const anchor = component['visibleScrollAnchor'];
      expect(anchor).toMatchObject({ messageId: encodeId('118'), visibleThrough: encodeId('149') });
      component.ionViewDidLeave();
      enterHistory();

      const tail = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 });
      await component['positionAndRead']();
      setWindowFocus(false);
      if (early) setWindowFocus(true);
      tail.flush(historyPage(resumeRows(180, 229), { olderCursor: '180' }));
      const around = await historyAround('118');
      around.flush(historyPage(resumeRows(100, 143), { newerCursor: '143' }));
      const after = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '143' });
      expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('149'));
      expect(scroll.scrollTop).toBe(720);
      after.flush(historyPage(resumeRows(144, 193), { newerCursor: '193' }));
      await renderHistory();
      if (!early) setWindowFocus(true);
      await component['positionAndRead']();
      expect(scroll.scrollTop).toBe(720);
      expect(component['visibleScrollAnchor']).toEqual(anchor);
      peer.expectNone('messages.list');
    },
  );

  it.each(['enough rows', 'user scrolls', 'no newer rows'] as const)(
    'continues a clamped viewport restore (%s)',
    async (outcome) => {
      const conversation = component['conversation'];
      const rowHeight = () => (conversation.items()[0]?.message === 'short' ? 30 : 40);
      await openHistoryForResume(720, { viewportHeight: 1280, rowHeight });
      const anchor = component['visibleScrollAnchor']!;
      expect(anchor).toMatchObject({ messageId: encodeId('118'), offset: 40, visibleThrough: encodeId('149') });
      const viewport = component['replaceViewport'](anchor);

      const replacement = conversation.open(viewport.around, false, false, viewport);
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '118' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: resumeRows(100, 149).map((row) => ({ ...row, message: 'short' })),
        newerCursor: '149',
      });
      expect(await replacement).toBe(LoadResult.Success);
      await component['positionAndRead']();
      const newer = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '149' });
      expect(component['position']()).toEqual({ ...anchor, lastRequestedCursor: encodeId('149') });
      expect(anchor).not.toHaveProperty('lastRequestedCursor');
      await component['positionAndRead']();
      peer.expectNone('messages.list');
      expect(scroll.scrollTop).toBe(220);
      if (outcome === 'user scrolls') {
        component['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -100 }), scroll);
        scroll.scrollTop = 120;
        await component['trackScroll'](true);
        expect(component['position']()).toBeUndefined();
      }
      if (outcome === 'no newer rows') conversation.receive({ ...testMessage, id: encodeId('150') });
      newer.flush({
        chatSettings: { showMembershipMessages: true },
        messages: outcome === 'no newer rows' ? [] : resumeRows(150, 199),
      });
      await renderHistory();
      await component['positionAndRead']();
      expect(component['position']()).toBeUndefined();
      expect(scroll.scrollTop).toBe({ 'enough rows': 530, 'user scrolls': 120, 'no newer rows': 220 }[outcome]);
      peer.expectNone('messages.list');
    },
  );

  function resetSyncWindow() {
    const { reset, receivePage } = mockWindowSync();
    reset();
    return (requestId: number, first: number, last: number, sender = testMessage.sender) =>
      receivePage(
        requestId,
        resumeRows(first, last).map((row) => ({
          ...testMessage,
          sender,
          id: encodeId(row.id),
          clientGeneratedId: row.clientGeneratedId,
        })),
        { olderCursor: encodeId(String(first)) },
      );
  }

  it.each([
    { last: 149, top: 1900, blurBeforeResponse: false },
    { last: 159, top: 1500, blurBeforeResponse: false },
    { last: 229, top: 460, blurBeforeResponse: false },
    { last: 229, top: 460, blurBeforeResponse: true },
  ])(
    'preserves the viewport on blur during sync (last: $last, before response: $blurBeforeResponse)',
    async ({ last, top, blurBeforeResponse }) => {
      pauseFollowingOnBlur.set(true);
      await openHistoryForResume(1900);
      await component['goTo']({ type: ConversationTargetKind.Latest });
      await fixture.whenStable();
      expect(component['followingLatest']()).toBe(true);
      const anchor = component['visibleScrollAnchor'];
      expect(anchor?.messageId).toBe(encodeId('147'));
      const opened = vi.spyOn(component['conversation'], 'open');
      const response = resetSyncWindow();
      const fresh = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId: 1, max: 50 });
      expect(fresh.params?.['around']).toBeUndefined();
      if (blurBeforeResponse) setWindowFocus(false);
      response(1, last - 49, last, otherSender);
      fresh.flush({});
      if (!blurBeforeResponse) {
        await opened.mock.results.at(-1)!.value;
        expect(component['viewportConfirmed']()).toBe(false);
        setWindowFocus(false);
        fixture.detectChanges();
      }
      if (last === 229) {
        const around = await peer.expectAsync('messageSync.page', {
          chatId: wireChat.id,
          requestId: 2,
          max: 50,
          around: '147',
        });
        if (blurBeforeResponse) expect(component['conversation'].items()[0].id).toBe(encodeId('100'));
        response(2, 136, 160, otherSender);
        around.flush({});
      }
      await renderHistory();
      await component['positionAndRead']();
      setWindowFocus(true);
      await fixture.whenStable();
      await component['positionAndRead']();
      expect(component['viewportConfirmed']()).toBe(true);
      expect(component['canObserveReadProgress']()).toBe(true);
      expect(component['followingLatest']()).toBe(last === 149);
      expect(component['showDownButton']()).toBe(last !== 149);
      expect(component['visibleScrollAnchor']).toEqual(anchor);
      expect(scroll.scrollTop).toBe(top);
    },
  );

  it.each([false, true])(
    'pages past a recalled continuation before confirming the viewport (interrupted: %s)',
    async (interrupted) => {
      await openHistoryForResume(300);
      vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ after: encodeId('149') });
      const opening = component['goTo']({ type: ConversationTargetKind.Resume });
      (await historyAround('149')).flush(historyPage(unreadRows(125, 174), { newerCursor: '174' }));
      expect(await opening).toBe(LoadResult.Success);
      for (const row of component['conversation'].items().slice(25))
        events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
      fixture.detectChanges();
      let page = await peer.expectAsync('messages.list', nextUnreadPage);
      if (interrupted) {
        const jump = component['navigateReply'](encodeId('300'));
        const request = await historyAround('300');
        request.flush(historyPage(resumeRows(301, 324)));
        expect(await jump).toBe(LoadResult.Missing);
        page.flush(historyPage(unreadRows(190, 224)));
        page = await peer.expectAsync('messages.list', nextUnreadPage);
      }
      expect(component['viewportConfirmed']()).toBe(false);
      page.flush(historyPage(unreadRows(175, 224)));
      await renderHistory();
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('175'));
      expect(component['viewportConfirmed']()).toBe(true);
    },
  );

  it('keeps the current window when a remote reaction was withdrawn', async () => {
    await openHistoryForResume(300);
    expect(component['viewportConfirmed']()).toBe(true);
    component['reactionJumpIds'].set([encodeId('210')]);
    const jumping = component['jumpToNextReaction']();
    const req = await historyAround('210');
    req.flush(historyPage(resumeRows(185, 234), { olderCursor: '185', newerCursor: '234' }));
    await jumping;
    await renderHistory();
    expect({
      first: decodeId(component['conversation'].items()[0].id),
      targets: component['reactionJumpIds']().length,
      confirmed: component['viewportConfirmed'](),
      down: component['showDownButton'](),
      read: component['canObserveReadProgress'](),
    }).toEqual({ first: '100', targets: 0, confirmed: true, down: true, read: true });
    expect(component['conversation'].error()).toBeUndefined();
    expect(scroll.scrollTop).toBe(300);
  });

  it.each([false, true])('resumes the pending position when an explicit jump fails (network: %s)', async (network) => {
    await openHistoryForResume(300);
    vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ messageId: encodeId('175') });
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    (await historyAround('175')).flush(historyPage(resumeRows(150, 199)));
    expect(await opening).toBe(LoadResult.Success);
    expect(component['viewportConfirmed']()).toBe(false);
    const jumping = component['navigateReply'](encodeId('210'));
    const req = await historyAround('210');
    if (network) req.error(RpcErrorCode.Unavailable);
    else req.flush(historyPage(resumeRows(211, 234)));
    expect(await jumping).toBe(network ? LoadResult.Failed : LoadResult.Missing);
    await renderHistory();
    expect({
      confirmed: component['viewportConfirmed'](),
      down: component['showDownButton'](),
      read: component['canObserveReadProgress'](),
      top: scroll.scrollTop,
    }).toEqual({ confirmed: true, down: true, read: true, top: 1000 });
  });

  it('restores the last measured viewport if a jump target disappears before render', async () => {
    await openHistoryForResume(300);
    const anchor = component['visibleScrollAnchor'];
    const jump = component['navigateReply'](encodeId('160'));
    const req = await historyAround('160');
    req.flush(historyPage(resumeRows(100, 160)));
    expect(await jump).toBe(LoadResult.Success);
    const row = component['conversation'].items().at(-1)!;
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
    fixture.detectChanges();
    await renderHistory();
    expect(component['viewportConfirmed']()).toBe(true);
    expect(component['visibleScrollAnchor']).toEqual(anchor);
    expect(component['canObserveReadProgress']()).toBe(true);
  });

  it.each([
    { timing: 'before', retry: true },
    { timing: 'during', retry: false },
  ])(
    'restores the retained viewport after sync $timing the transition to a thread (retry: $retry)',
    async ({ timing, retry }) => {
      await openHistoryForResume(1900);
      await component['goTo']({ type: ConversationTargetKind.Latest });
      await fixture.whenStable();
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('147'));
      const opened = vi.spyOn(component['conversation'], 'open');
      const response = resetSyncWindow();
      const fresh = await peer.expectAsync('messageSync.page');
      if (timing === 'during') component.ionViewWillLeave();
      response(1, 180, 229, otherSender);
      fresh.flush({});
      await opened.mock.results.at(-1)!.value;
      if (timing === 'before') component.ionViewWillLeave();
      await fixture.whenStable();
      component['leave'](true);
      component.ionViewWillEnter();
      component.ionViewDidEnter();
      await renderHistory();
      await component['positionAndRead']();
      let requestId = 2;
      const around = () =>
        peer.expectAsync('messageSync.page', { chatId: wireChat.id, max: 50, around: '147', requestId });
      if (retry) {
        (await around()).error(RpcErrorCode.Unavailable);
        await fixture.whenStable();
        await component['positionAndRead']();
        peer.expectNone('messageSync.page');
        expect(component['viewportConfirmed']()).toBe(false);
        requestId++;
        component['retry']();
      }
      const page = await around();
      expect(component['canObserveReadProgress']()).toBe(false);
      response(requestId, 136, 160, otherSender);
      page.flush({});
      await renderHistory();
      expect(component['visibleScrollAnchor']?.messageId).toBe(encodeId('147'));
      expect(component['viewportConfirmed']()).toBe(true);
      expect(scroll.scrollTop).toBe(460);
      peer.expectNone('messageSync.page');
    },
  );

  it.each(['near bottom before scroll event', 'bottom', 'back from bottom'])(
    'keeps the scrolled position during resume (%s)',
    async (destination) => {
      const atLatest = destination === 'bottom';
      const nearBottom = destination === 'near bottom before scroll event';
      const anchorId = nearBottom || atLatest ? '147' : '145';
      const positions = TestBed.inject(ReadingPositions);
      vi.spyOn(positions, 'get').mockResolvedValue({ messageId: encodeId('100') });
      const save = vi.spyOn(positions, 'set').mockResolvedValue();
      await openHistoryForResume(8);
      expect(component['visibleScrollAnchor']).toMatchObject({ messageId: encodeId('100') });

      component.ionViewDidLeave();
      enterHistory();
      const replacement = await historyAround('100');
      await component['positionAndRead']();
      if (destination === 'back from bottom') {
        await scrollHistoryTo(scroll.scrollHeight);
        expect(component['atBottom']()).toBe(true);
      }
      if (nearBottom) startReadingScroll(scroll.scrollHeight - 120);
      else await scrollHistoryTo(atLatest ? scroll.scrollHeight : (145 - 100) * 40 + 8);
      expect(component['atBottom']()).toBe(atLatest);
      expect(save).not.toHaveBeenCalledWith(expect.anything(), undefined);
      replacement.flush(historyPage(resumeRows(75, 125), { olderCursor: '75', newerCursor: '125' }));
      const recentered = await historyAround(anchorId);
      if (nearBottom) await component['onScrollEnd']();
      const anchor = component['visibleScrollAnchor'];
      expect(anchor?.resumeAfter).toBe(atLatest ? encodeId('149') : undefined);
      expect(component['conversation'].items().at(0)?.id).toBe(encodeId('100'));
      const first = atLatest ? 110 : 120;
      const last = atLatest || nearBottom ? 159 : 149;
      recentered.flush(historyPage(resumeRows(first, last), { olderCursor: String(first) }));
      await renderHistory();
      expect(component['conversation'].items().at(0)?.id).toBe(encodeId(String(first)));
      expect(component['conversation'].items().at(-1)?.id).toBe(encodeId(String(last)));
      expect(component['visibleScrollAnchor']).toEqual({ ...anchor, resumeAfter: undefined });
      expect(save).toHaveBeenLastCalledWith(
        expect.objectContaining({ chatId: testChat.id }),
        atLatest ? { after: encodeId('149') } : { messageId: encodeId(anchorId), offset: anchor?.offset },
      );
      expect(save).not.toHaveBeenCalledWith(expect.anything(), undefined);
    },
  );

  it.each([false, true])(
    'keeps a cached window visible during unread-mode reentry (historical: %s)',
    async (historical) => {
      chatOpenPosition.set(ChatOpenPosition.Unread);
      await openHistoryForResume(200, { newerCursor: historical ? '149' : undefined });
      expect(component['atBottom']()).toBe(false);
      component.ionViewDidLeave();
      component.ionViewWillEnter();
      fixture.detectChanges();

      const params = { chatId: wireChat.id, max: 50 };
      const request = await peer.expectAsync('messages.list', params);
      expect(component['conversation'].provisional()).toBe(true);
      expect(fixture.nativeElement.querySelector('[data-message-id="149"]')).not.toBeNull();
      request.error(RpcErrorCode.Unavailable);
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-message-id="149"]')).not.toBeNull();

      component['retry']();
      (await peer.expectAsync('messages.list', params)).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [wireMessage],
      });
      await settleMetadata();
      await fixture.whenStable();
      expect(component['conversation'].provisional()).toBe(false);
      expect(component['conversation'].items()).toEqual([testMessage]);
    },
  );

  it('resumes around the frozen read boundary and a second chat click requests the latest directly', async () => {
    const data = TestBed.inject(ChatStore);
    const read = vi.mocked(data.cachedReadState);
    component.ionViewDidLeave();
    read.mockReturnValue({
      lastReadMessageId: encodeId('100'),
      unreadCount: 90,
      unreadMentions: 0,
      unreadReactions: 0,
    });
    component.ionViewWillEnter();
    if (component.threadId())
      for (const req of peer.match('messages.get')) req.flush({ ...wireMessage, id: decodeId(component.threadId()!) });
    const history = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: '100' });
    history.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wireMessage, id: '100', clientGeneratedId: 'message-100' },
        { ...wireMessage, id: '101', clientGeneratedId: 'message-101', sender: otherSender },
      ],
      olderCursor: '100',
      newerCursor: '101',
    });
    await fixture.whenStable();
    expect(component['firstUnreadId']()).toBe(encodeId('101'));
    read.mockReturnValue({
      lastReadMessageId: encodeId('101'),
      unreadCount: 89,
      unreadMentions: 0,
      unreadReactions: 0,
    });
    await fixture.whenStable();
    expect(component['entryReadId']()).toBe(encodeId('100'));
    expect(fixture.nativeElement.querySelector('.unread-separator')).not.toBeNull();
    TestBed.inject(ConversationNavigation).goTo(testChat.id, { type: ConversationTargetKind.Latest });
    peer.expect('messages.list', { chatId: wireChat.id, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
    });
    await fixture.whenStable();
    expect(component['conversation'].items()).toEqual([testMessage]);
  });

  it.each([
    { height: 1600, expectedTop: 1000 },
    { height: 1200, expectedTop: 700 },
  ])('positions the unread divider within the scroll range ($height px)', async ({ height, expectedTop }) => {
    component.ionViewDidLeave();
    vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue({
      lastReadMessageId: encodeId('100'),
      unreadCount: 1,
      unreadMentions: 0,
      unreadReactions: 0,
    });
    component.ionViewWillEnter();
    if (component.threadId())
      for (const req of peer.match('messages.get')) req.flush({ ...wireMessage, id: decodeId(component.threadId()!) });
    const history = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: '100' });
    history.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wireMessage, id: '100', clientGeneratedId: 'message-100' },
        { ...wireMessage, id: '101', clientGeneratedId: 'message-101', sender: otherSender },
      ],
    });
    Object.defineProperties(scroll, {
      clientHeight: { value: 500 },
      scrollHeight: { value: height },
    });
    scroll.scrollTop = 0;
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 50, 300, 500));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('unread-separator') ? new DOMRect(0, 1050, 300, 20) : new DOMRect();
    });
    await fixture.whenStable();
    fixture.detectChanges();
    await component['positionAndRead']();
    expect(scroll.scrollTop).toBe(expectedTop);
    expect(fixture.nativeElement.querySelector('.unread-separator').textContent).toContain('未读消息');
    vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue({
      lastReadMessageId: encodeId('101'),
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    });
    await fixture.whenStable();
    expect(component['firstUnreadId']()).toBe(encodeId('101'));
    expect(scroll.scrollTop).toBe(expectedTop);
  });

  it('keeps the latest messages at the bottom when pins or the composer reduce the viewport', async () => {
    let height = 500;
    let top = 500;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 1000 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, 1000 - height);
        },
      },
    });
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    await component['trackScroll']();
    expect(component['atBottom']()).toBe(true);
    height = 448;
    await component['trackScroll']();
    expect(top).toBe(552);
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(top).toBe(552);
    expect(component['atBottom']()).toBe(true);
    expect(component['showDownButton']()).toBe(false);
  });

  it('preserves the reading position during size changes when the user has scrolled up', async () => {
    let height = 500;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 1000 },
    });
    scroll.scrollTop = 200;
    await component['trackScroll']();
    height = 448;
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(200);
    expect(component['showDownButton']()).toBe(true);
  });

  it.each([
    { followingBottom: false, hasDescription: false },
    { followingBottom: true, hasDescription: false },
    { followingBottom: false, hasDescription: true },
    { followingBottom: true, hasDescription: true },
  ])(
    'preserves reading position when a pending preview changes height (following bottom: $followingBottom, description: $hasDescription)',
    async ({ followingBottom, hasDescription }) => {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['positionAndRead']();
      const withPreview = {
        ...testMessage,
        message: 'Read https://example.com/',
        metadata: {
          linkPreviews: [
            {
              url: 'https://example.com/',
              status: LinkPreviewStatus.pending,
              expiresAt: new Date(Date.now() + 30000).toISOString(),
            },
          ],
        },
      };
      events.next({ type: ServerWsMessageType.messageUpdated, payload: withPreview });
      incoming.next({ ...testMessage, id: encodeId('9007199254741004'), clientGeneratedId: 'next-message' });
      await fixture.whenStable();
      const [first, anchor] = [...fixture.nativeElement.querySelectorAll('app-message')] as HTMLElement[];
      const firstHeight = () => {
        if (first.querySelector('app-message-link-previews .description')) return 454;
        return first.querySelector('app-message-link-previews .card') ? 400 : 348;
      };
      const contentHeight = () => firstHeight() + 1100;
      let top = followingBottom ? contentHeight() - 500 : 500;
      Object.defineProperties(scroll, {
        clientHeight: { value: 500, configurable: true },
        scrollHeight: { get: contentHeight, configurable: true },
        scrollTop: {
          get: () => top,
          set: (value: number) => {
            top = Math.max(0, Math.min(value, contentHeight() - 500));
          },
          configurable: true,
        },
      });
      vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 500));
      vi.spyOn(first, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -top, 300, firstHeight()));
      vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, firstHeight() - top, 300, 1100),
      );
      await component['trackScroll']();
      const bottom = anchor.getBoundingClientRect().bottom;
      events.next({
        type: ServerWsMessageType.messageUpdated,
        payload: {
          ...withPreview,
          metadata: {
            linkPreviews: [
              hasDescription
                ? {
                    url: 'https://example.com/',
                    status: LinkPreviewStatus.ready,
                    title: 'Example',
                    description: 'New page description',
                  }
                : { url: 'https://example.com/', status: LinkPreviewStatus.unavailable },
            ],
          },
        },
      });
      await fixture.whenStable();
      if (hasDescription) expect(first.querySelector('.description')?.textContent).toBe('New page description');
      else expect(first.querySelector('app-message-link-previews .card')).toBeNull();
      expect(fixture.nativeElement.querySelectorAll('app-message')[1]).toBe(anchor);
      expect(anchor.getBoundingClientRect().bottom).toBe(bottom);
      if (followingBottom) expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBe(0);
      else expect(scroll.scrollTop).toBe(hasDescription ? 554 : 448);
    },
  );

  it('keeps messages at their screen positions when the first pin appears or disappears while reading history', async () => {
    Object.defineProperties(scroll, { clientHeight: { value: 448 }, scrollHeight: { value: 1000 } });
    scroll.scrollTop = 200;
    await component['trackScroll']();
    const rect = vi.spyOn(scroll, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(0, 52, 300, 448));
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(252);
    rect.mockReturnValue(new DOMRect(0, 0, 300, 500));
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(200);
  });

  it('ignores app-shell panning when resizing the viewport while reading history', async () => {
    Object.defineProperties(scroll, { clientHeight: { value: 448 }, scrollHeight: { value: 1000 } });
    scroll.scrollTop = 200;
    await component['trackScroll']();
    const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
    const scrollRect = vi.spyOn(scroll, 'getBoundingClientRect');
    bodyRect.mockReturnValue(new DOMRect(0, 80, 300, 500));
    scrollRect.mockReturnValue(new DOMRect(0, 80, 300, 448));
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(200);
    // A pin appearing within the resized app still needs normal compensation.
    scrollRect.mockReturnValue(new DOMRect(0, 132, 300, 396));
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(252);
    bodyRect.mockRestore();
    scrollRect.mockRestore();
  });

  it('does not reuse the previous visit viewport offset when entering again', async () => {
    const rect = vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 52, 300, 448));
    resizes.get(scroll)!();
    await fixture.whenStable();
    component.ionViewDidLeave();
    await reenter();
    Object.defineProperties(scroll, { clientHeight: { value: 500 }, scrollHeight: { value: 1000 } });
    component.ionViewDidEnter();
    await settleMetadata();
    await component['positionAndRead']();
    component['noteReadingScroll'](new WheelEvent('wheel'), scroll);
    scroll.scrollTop = 200;
    await component['trackScroll'](true);
    rect.mockReturnValue(new DOMRect(0, 0, 300, 500));
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(200);
  });

  it('does not pin a historical range to the bottom on resize and releases observation on destroy', async () => {
    const opening = component['conversation'].open(encodeId('100'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      newerCursor: wireMessage.id,
    });
    await opening;
    await fixture.whenStable();
    scroll.scrollTop = 200;
    component['atBottom'].set(true);
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(200);
    fixture.destroy();
    expect(resizes.has(scroll)).toBe(false);
  });

  async function notificationSettled() {
    await new Promise((resolve) => setTimeout(resolve, 110));
    for (let i = 0; i < 12; i++) await Promise.resolve();
  }

  const reactionBoundary = '2026-10-20T00:00:00Z';

  function reactionNotification(id = testMessage.id) {
    events.next({
      type: ServerWsMessageType.notification,
      payload: {
        notificationType: NotificationType.reaction,
        chatId: testChat.id,
        messageId: id,
        threadRootId: undefined,
        actorUid: 2,
      },
    });
  }

  it('acknowledges all reactions when leaving a conversation previously covered by a panel', async () => {
    const router = TestBed.inject(Router);
    const url = vi.spyOn(router, 'url', 'get');
    const cover = (covered: boolean) => {
      const path = `/chats/chat/${wireChat.id}` + (covered ? '?profile=2' : '');
      url.mockReturnValue(path);
      (router.events as Subject<NavigationEnd>).next(new NavigationEnd(1, path, path));
      fixture.detectChanges();
    };
    component.ionViewDidEnter();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [], readThrough: reactionBoundary });
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await fixture.whenStable();
    cover(true);
    fixture.detectChanges();
    reactionNotification();
    await fixture.whenStable();
    // The destination URL no longer contains the source panel when Ionic leaves the old page.
    vi.mocked(TestBed.inject(Router).isActive).mockReturnValue(false);
    cover(false);
    fixture.detectChanges();
    component.ionViewWillLeave();
    await fixture.whenStable();
    peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id }).flush({ unreadReactions: 0 });
    expect(component['reactionJumpIds']()).toEqual([]);
  });

  it('ignores a snapshot covered in flight and refreshes reactions when the panel closes', async () => {
    const router = TestBed.inject(Router);
    const url = vi.spyOn(router, 'url', 'get');
    const cover = (covered: boolean) => {
      const path = `/chats/chat/${wireChat.id}` + (covered ? '?profile=2' : '');
      url.mockReturnValue(path);
      (router.events as Subject<NavigationEnd>).next(new NavigationEnd(1, path, path));
      fixture.detectChanges();
    };
    component.ionViewDidEnter();
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    const pending = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    cover(true);
    fixture.detectChanges();
    pending.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    peer.expectNone('chats.acknowledgeReactions');
    reactionNotification(encodeId('102'));
    peer.expectNone('chats.listUnreadReactions');
    cover(false);
    fixture.detectChanges();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: ['101', '102'], readThrough: reactionBoundary });
    await Promise.resolve();
    await Promise.resolve();
    peer.expectNone('chats.acknowledgeReactions');
    await fixture.whenStable();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
  });

  it('keeps offscreen reaction targets and server unread state on entry', async () => {
    const chatInfo = TestBed.inject(ChatStore);
    vi.spyOn(chatInfo, 'unreadReactions').mockReturnValue(2);
    const applied = vi.spyOn(chatInfo, 'applyReactionRead').mockImplementation(() => {});
    const ids = [encodeId('102'), encodeId('101')];

    component.ionViewDidEnter();
    await Promise.resolve();
    const reactions = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    reactions.flush({ messageIds: ids.map(decodeId), readThrough: reactionBoundary });
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    await Promise.resolve();
    await Promise.resolve();

    peer.expectNone('chats.acknowledgeReactions');
    await Promise.resolve();

    expect(applied).not.toHaveBeenCalled();
    expect(component['reactionJumpIds']()).toEqual(ids);
    expect(component['canJumpReaction']()).toBe(true);
  });

  async function reactionViewport(enter = true) {
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    Object.defineProperty(scroll, 'clientHeight', { value: 200, configurable: true });
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true });
    const opening = component['conversation'].open(encodeId('101'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: ['101', '102'].map((id) => ({
        ...wireMessage,
        id,
        clientGeneratedId: `reaction-${id}`,
        reactions: [{ emoji: '👍', count: 1 }],
      })),
    });
    await opening;
    await fixture.whenStable();
    await settleMetadata();
    const regions = new Map<string, HTMLElement>();
    for (const row of fixture.nativeElement.querySelectorAll('app-message') as NodeListOf<HTMLElement>) {
      const region = row.querySelector<HTMLElement>('app-message-reactions')!;
      vi.spyOn(region, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 60, 180, 30));
      Object.defineProperty(region, 'offsetHeight', { value: 30, configurable: true });
      Object.defineProperty(region, 'animate', { value: vi.fn(), configurable: true });
      Object.defineProperty(row, 'animate', { value: vi.fn(), configurable: true });
      regions.set(row.getAttribute('data-message-id')!, region);
    }
    if (enter) component.ionViewDidEnter();
    else reactionNotification(encodeId('101'));
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    if (enter) peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    return { regions, snapshot };
  }

  it('removes only the reaction region actually seen, retaining offscreen and unloaded targets', async () => {
    const { regions, snapshot } = await reactionViewport();
    const oldRegion = regions.get('101')!;
    const visibleRegion = regions.get('102')!;
    vi.mocked(oldRegion.getBoundingClientRect).mockReturnValue(new DOMRect(20, -100, 180, 30));
    snapshot.flush({ messageIds: ['103', '102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    intersections.get(oldRegion)!(0);
    intersections.get(visibleRegion)!(1);
    expect(component['reactionJumpIds']()).toEqual([encodeId('103'), encodeId('102'), encodeId('101')]);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(component['reactionJumpIds']()).toEqual([encodeId('103'), encodeId('101')]);
    expect(component['canJumpReaction']()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('observes an already visible reaction when its unread snapshot arrives late', async () => {
    const { regions, snapshot } = await reactionViewport();
    const region = regions.get('101')!;
    expect(intersections.has(region)).toBe(false);
    snapshot.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    intersections.get(region)!(1);
    peer.expectNone('chats.acknowledgeReactions');
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(component['canJumpReaction']()).toBe(false);
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .flush({ unreadReactions: 0 });
    await fixture.whenStable();
  });

  it('scrolls to the reaction region, highlights the whole message row and waits for visibility after a FAB jump', async () => {
    const { regions, snapshot } = await reactionViewport();
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    scroll.scrollTop = 0;
    vi.mocked(region.getBoundingClientRect).mockImplementation(() => new DOMRect(20, 900 - scroll.scrollTop, 180, 30));
    const row = region.closest('app-message')!;
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -scroll.scrollTop, 300, 1000));
    intersections.get(region)!(0);
    await component['jumpToNextReaction']();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(815);
    expect(row.animate).toHaveBeenCalledWith(
      [{ backgroundColor: 'var(--ion-color-primary-tint)' }, { backgroundColor: 'transparent' }],
      { duration: 1200 },
    );
    expect(region.animate).not.toHaveBeenCalled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
    intersections.get(region)!(1);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('cancels a visibility dwell in the background and starts a new one on return', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { regions, snapshot } = await reactionViewport();
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    intersections.get(region)!(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    hidden.mockReturnValue(true);
    component['visibilityChanged']();
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
    expect(intersections.has(region)).toBe(false);
    peer.expectNone('chats.acknowledgeReactions');
    hidden.mockReturnValue(false);
    component['visibilityChanged']();
    peer.expectNone('chats.listMentions');
    await fixture.whenStable();
    intersections.get(region)!(1);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
  });

  it('cancels visibility behind a panel and resumes after closing it', async () => {
    const { regions, snapshot } = await reactionViewport();
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    intersections.get(region)!(1);
    const router = TestBed.inject(Router);
    const url = vi.spyOn(router, 'url', 'get');
    const cover = (covered: boolean) => {
      const path = `/chats/chat/${wireChat.id}` + (covered ? '?profile=2' : '');
      url.mockReturnValue(path);
      (router.events as Subject<NavigationEnd>).next(new NavigationEnd(1, path, path));
      fixture.detectChanges();
    };
    cover(true);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
    expect(intersections.has(region)).toBe(false);
    peer.expectNone('chats.acknowledgeReactions');
    cover(false);
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: [],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await fixture.whenStable();
    intersections.get(region)!(1);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
  });

  it('does not observe reactions during the page entry transition', async () => {
    const { regions, snapshot } = await reactionViewport(false);
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    expect(intersections.has(region)).toBe(false);
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
    component.ionViewDidEnter();
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    await fixture.whenStable();
    expect(intersections.has(region)).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('restarts the visibility dwell when a new reaction arrives on the same visible message', async () => {
    const { regions, snapshot } = await reactionViewport();
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    intersections.get(region)!(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    await fixture.whenStable();
    intersections.get(region)!(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('keeps the FAB until every target is seen, then acknowledges the snapshot once', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    expect(component['canJumpReaction']()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
    component['dismissReaction'](encodeId('102'));
    expect(component['canJumpReaction']()).toBe(false);
    const ack = peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary });
    await component['jumpToNextReaction']();
    peer.expectNone('chats.acknowledgeReactions');
    ack.flush({ unreadReactions: 0 });
    await notificationSettled();
    await component['enterReactionSession']();
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('does not restore visited targets from later snapshots unless they receive a new reaction', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    reactionNotification(encodeId('103'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['103'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('103'), encodeId('102')]);
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: '2026-10-20T00:00:01Z' }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:02Z',
    });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('103'), encodeId('102'), encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('advances an empty reaction delta without restoring viewed targets or dropping pending ones', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    // A delayed notification or removal need not produce a new target.
    reactionNotification(encodeId('101'));
    const nextBoundary = '2026-10-20T00:00:01Z';
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: [],
      readThrough: nextBoundary,
    });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
    reactionNotification(encodeId('103'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: nextBoundary }).flush({
      messageIds: ['103'],
      readThrough: '2026-10-20T00:00:02Z',
    });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('103'), encodeId('102')]);
  });

  it('retries a failed reaction delta from the last successful boundary', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    reactionNotification(encodeId('102'));
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary })
      .error(RpcErrorCode.Unavailable);
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    peer.expectNone('chats.acknowledgeReactions');
    const retry = component['enterReactionSession']();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['102'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await retry;
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('rearms a viewed message returned by a reaction delta even before its notification arrives', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    reactionNotification(encodeId('102'));
    const delta = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary });
    component['dismissReaction'](encodeId('102'));
    // A newer reaction on 101 was committed before this snapshot; its notification is delayed.
    const nextBoundary = '2026-10-20T00:00:01Z';
    delta.flush({ messageIds: ['101'], readThrough: nextBoundary });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
    component['dismissReaction'](encodeId('101'));
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: nextBoundary })
      .flush({ unreadReactions: 0 });
    await notificationSettled();
  });

  it('does not advance the reaction boundary from a response received in the background', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    reactionNotification(encodeId('102'));
    const delta = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary });
    hidden.mockReturnValue(true);
    component['visibilityChanged']();
    delta.flush({ messageIds: ['102'], readThrough: '2026-10-20T00:00:01Z' });
    await notificationSettled();
    hidden.mockReturnValue(false);
    component['visibilityChanged']();
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['103', '102'],
      readThrough: '2026-10-20T00:00:02Z',
    });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('103'), encodeId('102'), encodeId('101')]);
  });

  it('restores visited reaction targets on reconnect before acknowledging a newer snapshot', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    reactionNotification(encodeId('103'));
    const obsolete = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary });

    const previousRead = peer.expect('chats.getUnreadStates', { conversations: [{ chatId: wireChat.id }] });
    // A new reaction on 101 arrives while disconnected, without a notification on this client.
    vi.spyOn(component['conversation'], 'reconnect').mockResolvedValue();
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush(testUser);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.member });
    const nextBoundary = '2026-10-20T00:00:02Z';
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: nextBoundary,
    });
    await notificationSettled();
    await settleMetadata();
    obsolete.flush({ messageIds: ['103'], readThrough: '2026-10-20T00:00:01Z' });
    flushRead(previousRead, '101', 2);
    expect(TestBed.inject(ChatStore).unreadCount(testChat.id)).toBe(0);
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);

    component['dismissReaction'](encodeId('102'));
    peer.expectNone('chats.acknowledgeReactions');
    expect(component['reactionJumpIds']()).toEqual([encodeId('101')]);
    component['dismissReaction'](encodeId('101'));
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: nextBoundary })
      .flush({ unreadReactions: 0 });
    await notificationSettled();
  });

  it('waits for a pending snapshot before acknowledging the last visited target', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    reactionNotification(encodeId('102'));
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary });
    component['dismissReaction'](encodeId('101'));
    peer.expectNone('chats.acknowledgeReactions');
    const nextBoundary = '2026-10-20T00:00:01Z';
    snapshot.flush({ messageIds: ['102'], readThrough: nextBoundary });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
    component['dismissReaction'](encodeId('102'));
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: nextBoundary })
      .flush({ unreadReactions: 0 });
    await notificationSettled();
  });

  it('keeps a new reaction on the same target when it arrives during a FAB jump', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    let finish!: (reached: LoadResult) => void;
    component['goTo'] = vi.fn().mockReturnValue(
      new Promise<LoadResult>((resolve) => {
        finish = resolve;
      }),
    );
    const jumping = component['jumpToNextReaction']();
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    finish(LoadResult.Success);
    await jumping;
    expect(component['reactionJumpIds']()).toEqual([encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('fetches reactions newer than the completed snapshot instead of acknowledging them unseen', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .flush({ unreadReactions: 1 });
    await notificationSettled();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('defers notifications during acknowledgement until only newer targets can be queried', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    const ack = peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary });
    reactionNotification(encodeId('101'));
    peer.expectNone('chats.listUnreadReactions');
    ack.flush({ unreadReactions: 1 });
    await notificationSettled();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('retains a failed jump and skips a confirmed missing target on the next FAB press', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    const jump = vi.fn().mockResolvedValue(LoadResult.Failed);
    component['goTo'] = jump;
    await component['jumpToNextReaction']();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
    jump.mockResolvedValueOnce(LoadResult.Missing).mockResolvedValueOnce(LoadResult.Success);
    await component['jumpToNextReaction']();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
    component['dismissReaction'](encodeId('102'));
    expect(component['canJumpReaction']()).toBe(false);
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .flush({ unreadReactions: 0 });
    await notificationSettled();
  });

  it('retries a failed completion acknowledgement on foreground without restoring visited targets', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['dismissReaction'](encodeId('101'));
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .error(RpcErrorCode.Unavailable);
    await notificationSettled();
    expect(component['canJumpReaction']()).toBe(false);
    component['visibilityChanged']();
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .flush({ unreadReactions: 0 });
    await notificationSettled();
  });

  it('discards a late snapshot after leaving and acknowledges the whole saved scope', async () => {
    reactionNotification(encodeId('101'));
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    component.ionViewWillLeave();
    peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id }).flush({ unreadReactions: 0 });
    snapshot.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('acknowledges the previous chat scope when the cached component switches to a thread', async () => {
    reactionNotification(encodeId('101'));
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    await enterThread();
    peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id }).flush({ unreadReactions: 0 });
    snapshot.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await settleMetadata();
    expect(component['reactionJumpIds']()).toEqual([]);
    component.ionViewDidEnter();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, threadId: '100' }).flush({
      messageIds: ['102'],
      readThrough: reactionBoundary,
    });
    peer.expect('chats.listMentions', { chatId: wireChat.id, threadId: '100' }).flush({ messageIds: [] });
    await notificationSettled();
    component['dismissReaction'](encodeId('102'));
    peer
      .expect('chats.acknowledgeReactions', {
        chatId: wireChat.id,
        threadId: '100',
        readThrough: reactionBoundary,
      })
      .flush({ unreadReactions: 0 });
    await notificationSettled();
  });

  it('fetches mention IDs on entry without acknowledging', async () => {
    const chatInfo = TestBed.inject(ChatStore);
    vi.spyOn(chatInfo, 'unreadMentions').mockReturnValue(2);
    vi.spyOn(chatInfo, 'cachedUnreadReactions').mockReturnValue(0);
    const ids = [encodeId('202'), encodeId('201')];

    component.ionViewDidEnter();
    await Promise.resolve();
    const mentions = peer.expect('chats.listMentions', { chatId: wireChat.id });
    mentions.flush({ messageIds: ids.map(decodeId) });
    await Promise.resolve();
    await Promise.resolve();

    expect(component['mentionJumpIds']()).toEqual(ids);
    expect(component['canJumpMention']()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('shares lifecycle requests and keeps mention targets through healthy foreground restores', async () => {
    const first = component['enterMentionSession']();
    const second = component['enterMentionSession']();
    expect(second).toBe(first);
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: ['201'] });
    await first;
    await component['enterMentionSession']();
    vi.spyOn(TestBed.inject(ChatStore), 'cachedUnreadReactions').mockReturnValue(0);
    component['visibilityChanged']();
    await notificationSettled();
    peer.expectNone('chats.listMentions');
    expect(component['mentionJumpIds']()).toEqual([encodeId('201')]);
  });

  it('skips a confirmed zero but reads unknown counts, cancelling the query when the page leaves', async () => {
    const known = vi.spyOn(TestBed.inject(ChatStore), 'cachedUnreadMentions').mockReturnValue(0);
    await component['enterMentionSession']();
    peer.expectNone('chats.listMentions');
    component['resetMentionSession']();
    known.mockReturnValue(undefined);
    const reading = component['enterMentionSession']();
    const request = peer.expect('chats.listMentions', { chatId: wireChat.id });
    component['leave'](true);
    request.flush({ messageIds: ['201'] });
    await reading;
    expect(component['mentionJumpIds']()).toEqual([]);
  });

  it('removes withdrawn mention targets before jumping and ignores them in delayed snapshots', async () => {
    const reading = component['enterMentionSession']();
    const request = peer.expect('chats.listMentions', { chatId: wireChat.id });
    events.next({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [encodeId('201'), encodeId('202')] },
    });
    request.flush({ messageIds: ['203', '202', '201'] });
    await reading;
    expect(component['mentionJumpIds']()).toEqual([encodeId('203')]);
    const jump = vi.fn().mockResolvedValue(LoadResult.Success);
    component['goTo'] = jump;
    await component['jumpToNextMention']();
    expect(jump).toHaveBeenCalledOnce();
    expect(component['mentionJumpIds']()).toEqual([]);
  });

  it('refreshes mention IDs on a mention notification while the conversation is active', async () => {
    const chatInfo = TestBed.inject(ChatStore);
    vi.spyOn(chatInfo, 'unreadMentions').mockReturnValue(0);

    events.next({
      type: ServerWsMessageType.notification,
      payload: {
        notificationType: NotificationType.mention,
        chatId: testChat.id,
        messageId: testMessage.id,
        threadRootId: undefined,
        actorUid: 2,
      },
    });
    await Promise.resolve();
    await notificationSettled();
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [decodeId(testMessage.id)] });
    await Promise.resolve();
    await Promise.resolve();

    expect(component['mentionJumpIds']()).toEqual([testMessage.id]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('adds reaction notifications without acknowledging while the conversation is active', async () => {
    const chatInfo = TestBed.inject(ChatStore);
    vi.spyOn(chatInfo, 'applyReactionRead').mockImplementation(() => {});

    events.next({
      type: ServerWsMessageType.notification,
      payload: {
        notificationType: NotificationType.reaction,
        chatId: testChat.id,
        messageId: testMessage.id,
        threadRootId: undefined,
        actorUid: 2,
      },
    });
    await Promise.resolve();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [decodeId(testMessage.id)], readThrough: reactionBoundary });
    await Promise.resolve();
    await Promise.resolve();
    peer.expectNone('chats.acknowledgeReactions');
    await Promise.resolve();

    expect(component['reactionJumpIds']()).toEqual([testMessage.id]);
  });

  it('acknowledges reactions when leaving without using the FAB', async () => {
    const chatInfo = TestBed.inject(ChatStore);
    vi.spyOn(chatInfo, 'unreadReactions').mockReturnValue(2);
    vi.spyOn(chatInfo, 'applyReactionRead').mockImplementation(() => {});

    component.ionViewDidEnter();
    await Promise.resolve();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [decodeId(testMessage.id)], readThrough: reactionBoundary });
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    await Promise.resolve();
    await Promise.resolve();
    peer.expectNone('chats.acknowledgeReactions');
    await Promise.resolve();

    component.ionViewWillLeave();
    await Promise.resolve();
    peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id }).flush({ unreadReactions: 0 });
    await Promise.resolve();
  });

  it('retains loaded and delayed reaction targets after reading newer messages', async () => {
    reactionNotification(encodeId('101'));
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    component['reactionJumpIds'].set([encodeId('101')]);
    const changes = TestBed.inject(ChatStore) as unknown as {
      changes: { next: (change: object) => void };
    };
    changes.changes.next({ kind: ChatChangeKind.Read, chatId: testChat.id, readThrough: encodeId('300') });
    expect(component['reactionJumpIds']()).toEqual([encodeId('101')]);
    snapshot.flush({ messageIds: ['101', '102'], readThrough: reactionBoundary });
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
    expect(component['canJumpReaction']()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('preserves unvisited reaction targets when another notification arrives', async () => {
    reactionNotification(encodeId('101'));
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
    reactionNotification(encodeId('102'));
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary })
      .flush({ messageIds: ['102'], readThrough: '2026-10-20T00:00:01Z' });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
  });

  it('shares reaction lifecycle refreshes without scheduling a second snapshot', async () => {
    component['visibilityChanged']();
    component['visibilityChanged']();
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    snapshot.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await notificationSettled();
    component['visibilityChanged']();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
    component['visibilityChanged']();
    peer.expectNone('chats.listUnreadReactions');
    expect(component['reactionJumpIds']()).toEqual([encodeId('101')]);
  });

  it('skips a fresh known zero reaction count but still fetches a new notification', async () => {
    vi.spyOn(TestBed.inject(ChatStore), 'cachedUnreadReactions').mockReturnValue(0);
    component['visibilityChanged']();
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    peer.expectNone('chats.listUnreadReactions');
    reactionNotification();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
  });

  it('requeries notifications received during a reaction snapshot without acknowledging', async () => {
    reactionNotification(encodeId('101'));
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    reactionNotification(encodeId('102'));
    reactionNotification(encodeId('102'));
    reactionNotification(encodeId('102'));
    snapshot.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await notificationSettled();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary })
      .flush({ messageIds: ['102'], readThrough: '2026-10-20T00:00:01Z' });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    expect(component['reactionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
  });

  it('defers hidden notifications until the page becomes visible', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    reactionNotification();
    peer.expectNone('chats.listUnreadReactions');
    peer.expectNone('chats.acknowledgeReactions');
    hidden.mockReturnValue(false);
    component['visibilityChanged']();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [wireMessage.id], readThrough: reactionBoundary });
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
  });

  it('does not acknowledge a snapshot that finishes after the document becomes hidden', async () => {
    reactionNotification();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [wireMessage.id], readThrough: reactionBoundary });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('acknowledges the saved scope after navigation changes the active route', async () => {
    reactionNotification();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [wireMessage.id], readThrough: reactionBoundary });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
    vi.mocked(TestBed.inject(Router).isActive).mockReturnValue(false);
    component.ionViewWillLeave();
    const ack = peer.expect('chats.acknowledgeReactions', (params) => params['chatId'] === wireChat.id);
    expect(ack.params?.['readThrough']).toBeUndefined();
    ack.flush({ unreadReactions: 0 });
    await notificationSettled();
  });

  it('loads both notification scopes on direct thread entry without cached counts', async () => {
    await enterThread(wireMessage.id);
    (await peer.expectAsync('pins.listForThread', { chatId: wireChat.id, threadRootId: wireMessage.id })).flush({
      pins: [],
    });
    component.ionViewDidEnter();
    (await peer.expectAsync('chats.listUnreadReactions', { chatId: wireChat.id, threadId: wireMessage.id })).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    (await peer.expectAsync('chats.listMentions', { chatId: wireChat.id, threadId: wireMessage.id })).flush({
      messageIds: ['102'],
    });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
    expect(component['reactionRemaining']()).toBe(1);
    expect(component['mentionRemaining']()).toBe(1);
  });

  it('refreshes a thread on reconnect even when cached notification counts are zero', async () => {
    await enterThread(wireMessage.id);
    (await peer.expectAsync('pins.listForThread', { chatId: wireChat.id, threadRootId: wireMessage.id })).flush({
      pins: [],
    });
    vi.spyOn(component['conversation'], 'reconnect').mockResolvedValue();
    resync.next();
    peer.expect('users.getNotificationSettings').flush(testUser);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.member });
    for (const request of peer.match('messages.get')) {
      expect(request.params).toEqual({ chatId: wireChat.id, messageId: wireMessage.id });
      request.flush({ ...wireMessage, id: wireMessage.id });
    }
    (await peer.expectAsync('chats.listUnreadReactions', { chatId: wireChat.id, threadId: wireMessage.id })).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    (await peer.expectAsync('chats.listMentions', { chatId: wireChat.id, threadId: wireMessage.id })).flush({
      messageIds: [],
    });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await notificationSettled();
    (await peer.expectAsync('pins.listForThread', { chatId: wireChat.id, threadRootId: wireMessage.id })).flush({
      pins: [],
    });
    expect(component['reactionRemaining']()).toBe(1);
  });

  it('coalesces mention notifications during a fetch and retains their targets', async () => {
    const notify = () =>
      events.next({
        type: ServerWsMessageType.notification,
        payload: {
          notificationType: NotificationType.mention,
          chatId: testChat.id,
          messageId: testMessage.id,
          threadRootId: undefined,
          actorUid: 2,
        },
      });
    notify();
    notify();
    await notificationSettled();
    const first = peer.expect('chats.listMentions', { chatId: wireChat.id });
    notify();
    first.flush({ messageIds: ['101'] });
    await notificationSettled();
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: ['102', '101'] });
    await notificationSettled();
    expect(component['mentionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
  });

  it('keeps the server reaction cursor unchanged when fetching targets fails', async () => {
    reactionNotification();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).error(RpcErrorCode.Internal, 'Failed');
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('marks only a visible message bottom and stops tracking hidden or departed pages', async () => {
    const markRead = TestBed.inject(ChatStore).markRead;
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const opening = component['conversation'].open(encodeId('101'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [100, 101, 102].map((id) => ({ ...wireMessage, id: String(id), clientGeneratedId: `visible-${id}` })),
    });
    await opening;
    await fixture.whenStable();
    await settleMetadata();
    const elements = [...fixture.nativeElement.querySelectorAll('app-message')] as HTMLElement[];
    const rects = [new DOMRect(0, 0, 300, 60), new DOMRect(0, 60, 300, 80), new DOMRect(0, 140, 300, 400)];
    elements.forEach((element, index) => vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(rects[index]));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['trackScroll']();
      vi.advanceTimersByTime(1000);
      expect(vi.mocked(markRead).mock.calls).toEqual([[testChat.id, encodeId('101')]]);
      hidden.mockReturnValue(true);
      await component['trackScroll']();
      hidden.mockReturnValue(false);
      component.ionViewDidLeave();
      await component['trackScroll']();
      expect(markRead).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
    expect(component['conversation'].items()).toEqual([]);
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(0);
    expect(component['rows']()).toEqual([]);
    await settleMetadata();
  });

  it('advances only after a pending row is confirmed in place and does not rewind when deleted', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const first: HTMLElement = fixture.nativeElement.querySelector('app-message');
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 60));
    typeText('等待确认');
    const sending = component['sendMessage']();
    const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    await fixture.whenStable();
    const local: HTMLElement = fixture.nativeElement.querySelector('.message-list > app-message:last-child');
    vi.spyOn(local, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 60, 300, 60));
    vi.spyOn(TestBed.inject(ChatStore), 'cachedUnreadReactions').mockReturnValue(0);
    component.ionViewDidEnter();
    (await peer.expectAsync('chats.listMentions', { chatId: wireChat.id })).flush({ messageIds: [] });
    await fixture.whenStable();
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    await component['trackScroll']();
    expect(markRead.mock.calls).toEqual([[testChat.id, testMessage.id]]);

    const confirmedId = encodeId('9007199254741010');
    request.flush({
      ...wireMessage,
      id: decodeId(confirmedId),
      clientGeneratedId: request.params?.['clientGeneratedId'] as string,
    });
    await sending;
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.message-list > app-message:last-child')).toBe(local);
    await component['trackScroll']();
    expect(markRead.mock.calls).toEqual([
      [testChat.id, testMessage.id],
      [testChat.id, confirmedId],
    ]);

    component['conversation'].delete(confirmedId);
    await fixture.whenStable();
    await component['trackScroll']();
    expect(markRead).toHaveBeenCalledTimes(2);
  });

  it('keeps live messages and pins on healthy foreground while calibrating group metadata', async () => {
    component.ionViewDidEnter();
    await fixture.whenStable();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [], readThrough: reactionBoundary });
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const message = { ...testMessage, id: encodeId('9007199254741004'), clientGeneratedId: 'background' };
    incoming.next(message);
    await fixture.whenStable();
    expect(component['conversation'].items()).toContainEqual(message);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    resync.next(ResyncReason.Foreground);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, name: '新群名' });
    await fixture.whenStable();
    peer.expectNone('pins.list');
    peer.expectNone('pins.listForThread');
    expect(TestBed.inject(ChatStore).getReadState).not.toHaveBeenCalled();
    peer.expectNone('messages.list');
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('新群名');
  });

  it.each([
    { reason: ResyncReason.Connected, retained: false },
    { reason: ResyncReason.Foreground, retained: false },
    { reason: ResyncReason.Connected, retained: true },
  ])('restores a failed message target on resync ($reason, retained: $retained)', async ({ reason, retained }) => {
    const animate = vi.fn();
    Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    try {
      const originalRow = fixture.nativeElement.querySelector('app-message');
      if (!retained) component['conversation'].reset(testChat.id);
      const targetId = encodeId('9007199254741009');
      const target = { type: ConversationTargetKind.Message as const, messageId: targetId };
      const params = { chatId: wireChat.id, max: 50, around: decodeId(targetId) };
      const opening = component['goTo'](target);
      peer.expect('messages.list', params).error(RpcErrorCode.Unavailable);
      await opening;
      expect(component['conversation'].error()).toBe(ConversationError.Open);
      resync.next(reason);
      const retry = peer.expect('messages.list', params);
      peer.expectNone('messages.list');
      for (const request of peer.match('users.getNotificationSettings')) request.flush(testUser);
      for (const request of peer.match('groups.get')) request.flush(wireChat);
      await settleMetadata();
      await fixture.whenStable();
      if (retained) {
        expect(component['conversation'].items()).toEqual([testMessage]);
        expect(fixture.nativeElement.querySelector('app-message')).toBe(originalRow);
      } else {
        expect(component['conversation'].page()).toBeUndefined();
      }
      retry.flush({
        chatSettings: { showMembershipMessages: true },
        messages: [{ ...wireMessage, id: decodeId(targetId) }],
      });
      await renderHistory();
      expect(component['conversation'].error()).toBeUndefined();
      expect(component['conversation'].items().map(({ id }) => id)).toEqual([targetId]);
      expect(animate).toHaveBeenCalledOnce();
      expect(component['viewportConfirmed']()).toBe(true);
    } finally {
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('ignores a recovered message response after leaving and does not retry the old conversation', async () => {
    component['conversation'].reset(testChat.id);
    const opening = component['goTo']({ type: ConversationTargetKind.Latest });
    peer.expect('messages.list').error(RpcErrorCode.Unavailable);
    await opening;
    resync.next(ResyncReason.Foreground);
    const retry = peer.expect('messages.list', { chatId: wireChat.id, max: 50 });
    for (const request of peer.match('groups.get')) request.flush(wireChat);
    await settleMetadata();
    component.ionViewDidLeave();
    retry.flush({ chatSettings: { showMembershipMessages: true }, messages: [wireMessage] });
    await fixture.whenStable();
    resync.next(ResyncReason.Foreground);
    peer.expectNone('messages.list');
    expect(component['conversation'].page()).toBeUndefined();
  });

  it('reuses a successful DM receipt on foreground and retries failed receipt reads', async () => {
    const dm = { ...testChat, kind: GroupKind.dm };
    TestBed.inject(ChatStore).remember([dm]);
    await fixture.whenStable();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
    resync.next(ResyncReason.Foreground);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, kind: GroupKind.dm });
    (await peer.expectAsync('chats.listUnreadReactions', { chatId: wireChat.id })).flush({
      messageIds: [],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await fixture.whenStable();
    peer.expectNone('chats.getReadReceipt');
    expect(component['isReadByPeer'](testMessage)).toBe(true);
    events.next({ type: ServerWsMessageType.readReceiptChanged, payload: { chatId: testChat.id, readerUid: 2 } });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).error(RpcErrorCode.Unavailable, 'Unavailable');
    await fixture.whenStable();
    resync.next(ResyncReason.Foreground);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, kind: GroupKind.dm });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
  });

  it('refreshes metadata through the unified resync event without resending the same visible read position', async () => {
    const data = TestBed.inject(ChatStore);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    fixture.detectChanges();
    const message: HTMLElement = fixture.nativeElement.querySelector('app-message');
    vi.spyOn(message, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 100));
    component.ionViewDidEnter();
    await fixture.whenStable();
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: [], readThrough: reactionBoundary });
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [] });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    document.dispatchEvent(new Event('visibilitychange'));
    await fixture.whenStable();
    expect(data.getReadState).not.toHaveBeenCalled();
    expect(data.markRead).toHaveBeenLastCalledWith(testChat.id, testMessage.id);
    vi.mocked(data.markRead).mockClear();

    resync.next();
    peer.expect('users.getNotificationSettings').flush(testUser);
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, after: wireMessage.id })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, name: '重连后的群名称' });
    (await peer.expectAsync('pins.list', { chatId: wireChat.id })).flush({ pins: [] });
    (await peer.expectAsync('chats.listUnreadReactions', { chatId: wireChat.id })).flush({
      messageIds: [],
      readThrough: reactionBoundary,
    });
    (await peer.expectAsync('chats.listMentions', { chatId: wireChat.id })).flush({ messageIds: [] });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    await fixture.whenStable();
    expect(data.getReadState).toHaveBeenCalledOnce();
    expect(data.getReadState).toHaveBeenCalledWith(testChat.id);
    expect(data.markRead).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('重连后的群名称');
  });

  it('refreshes deep-linked topic subscription state on resync without reloading the topic list', async () => {
    await enterThread();
    await settleMetadata();
    const loadSubscription = TestBed.inject(ChatStore).loadSubscription;
    vi.mocked(loadSubscription).mockClear();
    resync.next();
    peer.expect('users.getNotificationSettings', {}).flush(testUser);
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: '102', threadId: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [],
    });
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat });
    await settleMetadata();
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: false }));
    await fixture.whenStable();
    expect(component['subscription']()).toEqual({ subscribed: true, archived: false });
    expect(loadSubscription).toHaveBeenCalledWith(testChat.id, encodeId('100'));
    expect(TestBed.inject(ChatStore).getReadState).not.toHaveBeenCalled();
  });

  it('retries a failed page without reloading the resume position', async () => {
    let loading = component['loadPage'](PageDirection.Older);
    await Promise.resolve();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id })
      .error(RpcErrorCode.Unavailable, 'Unavailable');
    await loading;
    expect(component['conversation'].error()).toBe(ConversationError.Page);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('更早的消息加载失败');
    expect(fixture.nativeElement.querySelector('app-load-error app-diagnostics-copy')).not.toBeNull();
    showDiagnosticsOnError.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error app-diagnostics-copy')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('更早的消息加载失败');
    showDiagnosticsOnError.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error app-diagnostics-copy')).not.toBeNull();
    const error = fixture.nativeElement.querySelector('app-load-error');
    const message = fixture.nativeElement.querySelector('app-message');
    expect(error.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // A scroll at the opposite end has nothing to load and must not replace the failed action.
    await component['loadPage'](PageDirection.Newer);
    error.querySelector('ion-button').click();
    await Promise.resolve();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '9007199254741001' }],
      olderCursor: null,
    });
    await fixture.whenStable();
    expect(component['conversation'].items()).toHaveLength(2);
    expect(component['conversation'].error()).toBeUndefined();
  });

  it('keeps main chat messages separate from topics and routes a root message into its topic', async () => {
    incoming.next({ ...testMessage, id: encodeId('9007199254741005'), replyRootId: testMessage.id });
    expect(component['conversation'].items()).toEqual([testMessage]);
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: {
        chatId: testChat.id,
        threadRootId: testMessage.id,
        replyCount: 2,
        lastReplyAt: testMessage.createdAt,
      },
    });
    await fixture.whenStable();
    expect(component['conversation'].items()[0].threadInfo).toEqual({ replyCount: 2 });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture.detectChanges();
    const button: HTMLElement = fixture.nativeElement.querySelector('app-message .thread-entry');
    expect(button).not.toBeNull();
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', wireMessage.id]);
  });

  it('resumes a deep-linked topic at its own read boundary and resets drafts between topics', async () => {
    component['draft'].set('主会话草稿');
    await enterThread();
    await settleMetadata();
    expect(component.threadId()).toBe(encodeId('100'));
    expect(TestBed.inject(DraftStore).get(testChat.id)?.text).toBe('主会话草稿');
    expect(TestBed.inject(DraftStore).get(testChat.id, encodeId('100'))).toBeUndefined();
    expect(component['draft']()).toBe('');
    expect(component['firstUnreadId']()).toBe(encodeId('102'));
    expect(fixture.nativeElement.querySelector('.conversation-name').textContent.trim()).toBe('测试消息');
    expect(component['showBackToChat']()).toBe(true);
    component['draft'].set('话题草稿');
    await enterThread('99', {});
    await settleMetadata();
    expect(component['draft']()).toBe('');
    expect(component['entryReadId']()).toBe(encodeId('99'));
    expect(component['firstUnreadId']()).toBe(encodeId('101'));
    expect(TestBed.inject(ChatStore).getReadState).not.toHaveBeenCalled();
  });

  it('receives and marks only the active topic without advancing the main chat read position', async () => {
    await enterThread();
    await settleMetadata();
    incoming.next({ ...testMessage, id: encodeId('103') });
    incoming.next({ ...testMessage, id: encodeId('104'), replyRootId: encodeId('99') });
    incoming.next({ ...testMessage, id: encodeId('105'), replyRootId: encodeId('100') });
    expect(component['conversation'].items().map((item) => item.id)).toEqual([
      encodeId('100'),
      encodeId('101'),
      encodeId('102'),
      encodeId('105'),
    ]);
    await fixture.whenStable();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const elements = [...fixture.nativeElement.querySelectorAll('app-message')] as HTMLElement[];
    elements.forEach((element, index) =>
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, index * 50, 300, 50)),
    );
    component.ionViewDidEnter();
    await settleMetadata();
    await component['trackScroll']();
    expect(TestBed.inject(ChatStore).markThreadRead).toHaveBeenLastCalledWith(
      testChat.id,
      encodeId('100'),
      encodeId('105'),
    );
    expect(TestBed.inject(ChatStore).markRead).not.toHaveBeenCalled();
    const open = vi.spyOn(component['conversation'], 'open');
    TestBed.inject(ConversationNavigation).goTo(testChat.id, { type: ConversationTargetKind.Latest });
    expect(open).not.toHaveBeenCalled();
    TestBed.inject(ConversationNavigation).goTo(testChat.id, { type: ConversationTargetKind.Latest }, encodeId('100'));
    expect(open).toHaveBeenCalledWith(
      undefined,
      false,
      false,
      expect.objectContaining({ scrolledTarget: expect.any(Function) }),
    );
  });

  async function loadThreadList() {
    await settleMetadata();
    const list = TestBed.inject(ChatListStore).threads(false);
    const release = list.activate();
    const thread = {
      chatId: wireChat.id,
      chatKind: testChat.kind,
      threadRootMessage: { ...wireMessage, id: '100', mentions: [] },
      archived: false,
      replyCount: 2,
      subscribedAt: wireMessage.createdAt,
      lastReplyAt: wireMessage.createdAt,
      unreadCount: 2,
      unreadMentions: 0,
      unreadReactions: 0,
    };
    (await peer.expectAsync('threads.list', { limit: 20, archived: false })).flush({ threads: [thread] });
    await vi.waitFor(() => expect(list.items()).toHaveLength(1));
    return { list, release, thread };
  }

  it('waits for the corrected topic cursor even when the preview arrives first', async () => {
    await enterThread();
    const rootId = encodeId('100');
    const { release, thread } = await loadThreadList();
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, id: encodeId('102'), replyRootId: rootId, isDeleted: true, message: undefined },
    });
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 1, lastReplyAt: testMessage.createdAt },
    });
    const row = await peer.expectAsync('threads.list', { limit: 1, archived: false, rootId: '100' });
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    const read = await threadRead();
    row.flush({ threads: [{ ...thread, replyCount: 1, unreadCount: 1, lastReadMessageId: '101' }] });
    await fixture.whenStable();
    peer.expectNone('messages.list');
    flushRead(read, '100', 1, '2');
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: '100', threadId: '100' })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '100' }],
    });
    await opening;
    expect(component['entryReadId']()).toBe(rootId);
    peer.expectNone('chats.getUnreadStates');
    release();
    await settleMetadata();
  });

  it.each([false, true])(
    'does not open history after leaving during topic reconciliation (list active: %s)',
    async (active) => {
      await enterThread();
      const rootId = encodeId('100');
      const { list, release } = await loadThreadList();
      events.next({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...testMessage, id: encodeId('102'), replyRootId: rootId, isDeleted: true, message: undefined },
      });
      const row = await peer.expectAsync('threads.list', { limit: 1, archived: false, rootId: '100' });
      events.next({
        type: ServerWsMessageType.threadUpdate,
        payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 1, lastReplyAt: testMessage.createdAt },
      });
      const opening = component['goTo']({ type: ConversationTargetKind.Resume });
      const read = await threadRead();
      if (!active) release();
      component.ionViewDidLeave();
      row.error(RpcErrorCode.Unavailable);
      flushRead(read, '100', 1, '2');
      await opening;
      if (active) {
        expect(list.items()[0].unreadCount).toBe(1);
        release();
      }
      peer.expectNone('chats.getUnreadStates');
      peer.expectNone('messages.list');
      await settleMetadata();
    },
  );

  it('skips the old topic history once the route has switched during the exit animation', async () => {
    await enterThread();
    const rootId = encodeId('100');
    const { release } = await loadThreadList();
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, id: encodeId('102'), replyRootId: rootId, isDeleted: true, message: undefined },
    });
    const row = await peer.expectAsync('threads.list', { limit: 1, archived: false, rootId: '100' });
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 1, lastReplyAt: testMessage.createdAt },
    });
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    release();
    vi.mocked(TestBed.inject(Router).isActive).mockReturnValue(false);
    component.ionViewWillLeave();
    row.error(RpcErrorCode.Unavailable);
    flushRead(await threadRead(), '100', 1, '2');
    await opening;
    peer.expectNone('chats.getUnreadStates');
    peer.expectNone('messages.list');
    component.ionViewDidLeave();
    await settleMetadata();
  });

  it('shares the topic title lookup with a saved draft quoting the root', async () => {
    const rootId = encodeId('100');
    TestBed.inject(DraftStore).save(testChat.id, rootId, '正在回复话题根', rootId);
    fixture.componentRef.setInput('threadId', '100');
    fixture.detectChanges();
    const params = { chatId: wireChat.id, messageId: '100' };
    peer.expect('messages.get', params).flush({ ...wireMessage, id: '100', message: '话题标题' });
    peer.expectNone('messages.get');
    flushRead(await threadRead(), '101');
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: '101', threadId: '100' })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [],
    });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['threadRoot']()?.message).toBe('话题标题');
    expect(component['replyTo']()).toMatchObject({ id: rootId, message: '话题标题' });
    peer.expectNone('messages.get');
  });

  it('opens history as soon as the topic boundary arrives without waiting for the preview', async () => {
    await enterThread();
    const rootId = encodeId('100');
    const { release, thread } = await loadThreadList();
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, id: encodeId('102'), replyRootId: rootId, isDeleted: true, message: undefined },
    });
    const row = await peer.expectAsync('threads.list', { limit: 1, archived: false, rootId: '100' });
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 1, lastReplyAt: testMessage.createdAt },
    });
    const opening = component['goTo']({ type: ConversationTargetKind.Resume });
    peer.expectNone('messages.list');
    flushRead(await threadRead(), '100', 1, '2');
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: '100', threadId: '100' })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '100' }],
    });
    await opening;
    row.flush({ threads: [{ ...thread, replyCount: 1, unreadCount: 1, lastReadMessageId: '101' }] });
    expect(component['entryReadId']()).toBe(rootId);
    peer.expectNone('chats.getUnreadStates');
    release();
    await settleMetadata();
  });

  it('fetches the topic read boundary once the cached position is stale', async () => {
    const readState = vi.mocked(TestBed.inject(ChatStore).threadReadState);
    readState.mockReturnValue({ lastReadMessageId: encodeId('100') });
    fixture.componentRef.setInput('threadId', '100');
    fixture.detectChanges();
    peer.match('messages.get').forEach((req) => req.flush({ ...wireMessage, id: '100' }));
    peer.expectNone('chats.getUnreadStates');
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100', threadId: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wireMessage, id: '100' },
        { ...wireMessage, id: '101', replyRootId: '100', sender: otherSender },
      ],
    });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['entryReadId']()).toBe(encodeId('100'));
    component.ionViewDidLeave();
    readState.mockReturnValue(undefined);
    TestBed.inject(ChatStore).unreadSync.invalidate({ chatId: testChat.id, threadId: encodeId('100') });
    component.ionViewWillEnter();
    if (component.threadId())
      peer.match('messages.get').forEach((req) => req.flush({ ...wireMessage, id: decodeId(component.threadId()!) }));
    flushRead(await threadRead(), '101', 1, '2');
    await new Promise((resolve) => setTimeout(resolve, 0));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101', threadId: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wireMessage, id: '101', replyRootId: '100', sender: otherSender },
        { ...wireMessage, id: '102', replyRootId: '100', sender: otherSender },
      ],
    });
    await settleMetadata();
    await fixture.whenStable();
    expect(readState).toHaveBeenLastCalledWith(testChat.id, encodeId('100'));
    expect(component['entryReadId']()).toBe(encodeId('101'));
    expect(component['firstUnreadId']()).toBe(encodeId('102'));
  });

  it('publishes accepted topic replies without turning the sender’s own message into an unread divider', async () => {
    await enterThread('100', { lastReadMessageId: '102' });
    await settleMetadata();
    expect(component['firstUnreadId']()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
    const accept = vi.spyOn(TestBed.inject(Connection), 'accept');
    component['draft'].set('话题消息');
    const sending = component['sendMessage']();
    const request = peer.expect(
      'messages.sendInThread',
      (params) => params['chatId'] === wireChat.id && params['threadId'] === '100' && params['message'] === '话题消息',
    );
    expect(request.params!['message']).toBe('话题消息');
    expect(component['draft']()).toBe('');
    expect(component['rows']().at(-1)?.outgoing?.threadId).toBe(encodeId('100'));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
    request.flush({
      ...wireMessage,
      id: '103',
      replyRootId: '100',
      clientGeneratedId: request.params!['clientGeneratedId'],
      message: request.params!['message'],
    });
    await sending;
    await fixture.whenStable();
    expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('103'));
    expect(component['draft']()).toBe('');
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ id: encodeId('103'), replyRootId: encodeId('100') }));
    expect(component['firstUnreadId']()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
  });

  it('uses the inbox subscription as the only state for following, archiving and restoring a topic', async () => {
    await enterThread();
    await settleMetadata();
    const inbox = TestBed.inject(ChatStore);
    await component['updateThread']();
    expect(inbox.subscribeThread).toHaveBeenCalledWith(testChat.id, encodeId('100'));
    expect(component['subscription']()).toEqual({ subscribed: false, archived: false });
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: false }));
    expect(component['subscription']()).toEqual({ subscribed: true, archived: false });
    await component['updateThread']();
    expect(inbox.setThreadArchived).toHaveBeenLastCalledWith(testChat.id, encodeId('100'), true);
    expect(component['subscription']()).toEqual({ subscribed: true, archived: false });
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: true }));
    expect(component['subscription']()).toEqual({ subscribed: true, archived: true });
    await component['updateThread']();
    expect(inbox.setThreadArchived).toHaveBeenLastCalledWith(testChat.id, encodeId('100'), false);
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: false }));
    expect(component['subscription']()).toEqual({ subscribed: true, archived: false });
  });

  it('keeps a new topic draft when an earlier topic send finishes after navigation', async () => {
    await enterThread();
    await settleMetadata();
    component['draft'].set('第一话题消息');
    const sending = component['sendMessage']();
    const request = peer.expect(
      'messages.sendInThread',
      (params) => params['chatId'] === wireChat.id && params['threadId'] === '100',
    );
    const item = component['outbox'].items()[0];
    expect(component['draft']()).toBe('');
    await enterThread('99');
    await settleMetadata();
    expect(component['outbox'].items()).toContain(item);
    expect(component['rows']().some((row) => row.outgoing === item)).toBe(false);
    component['draft'].set('另一个话题草稿');
    request.flush({
      ...wireMessage,
      id: '103',
      replyRootId: '100',
      clientGeneratedId: request.params!['clientGeneratedId'],
      message: request.params!['message'],
    });
    await sending;
    expect(component['draft']()).toBe('另一个话题草稿');
    expect(item.delivery()).toBe(MessageDelivery.Sent);
    expect(item.published()).toBe(true);
    expect(component['outbox'].items()).not.toContain(item);
    expect(TestBed.inject(DraftStore).get(testChat.id, encodeId('100'))).toBeUndefined();
    expect(component['conversation'].items().map((item) => item.id)).toEqual([
      encodeId('99'),
      encodeId('101'),
      encodeId('102'),
    ]);
  });

  it('shows the subscribe action before the status arrives and acts on what it showed', async () => {
    await enterThread();
    await settleMetadata();
    subscriptions.set(new Map());
    expect(component['subscription']()).toBeUndefined();
    expect(component['threadAction']()).toMatchObject({ label: 'conversation.actions.subscribeThread' });
    const inbox = TestBed.inject(ChatStore);
    const loading = deferred<void>();
    vi.mocked(inbox.loadSubscription).mockImplementationOnce(() => {
      subscriptions.set(new Map([[encodeId('100'), { subscribed: true, archived: false }]]));
      return loading.promise;
    });
    const updating = component['updateThread']();
    expect(component['threadUpdating']()).toBe(true);
    loading.resolve();
    await updating;
    // The thread turned out to be subscribed, so the tap that read 订阅 does not archive it.
    expect(inbox.subscribeThread).not.toHaveBeenCalled();
    expect(inbox.setThreadArchived).not.toHaveBeenCalled();
    expect(component['threadUpdating']()).toBe(false);
  });

  it('keeps live chat metadata independent of filtered chat and thread lists', async () => {
    const chatInfo = TestBed.inject(ChatStore);
    chatInfo.remember([{ ...testChat, name: '话题所属群' }]);
    vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue(undefined);
    await enterThread();
    await settleMetadata();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('测试消息');
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: true }));
    await component['updateThread']();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('测试消息');
    chatInfo.remember([{ ...testChat, name: '群名称更新' }]);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('测试消息');
  });

  it('loads a missing canonical subscription after the owner invalidates it', async () => {
    await enterThread();
    await settleMetadata();
    const loadSubscription = TestBed.inject(ChatStore).loadSubscription;
    vi.mocked(loadSubscription).mockClear();
    subscriptions.set(new Map());
    await fixture.whenStable();
    expect(loadSubscription).toHaveBeenCalledOnce();
    expect(loadSubscription).toHaveBeenCalledWith(testChat.id, encodeId('100'));
    expect(component['subscription']()).toBeUndefined();
  });

  it('keeps shared chat state when leaving while releasing the page message window', async () => {
    const sharedPins = component['pins']();
    component.ionViewDidLeave();
    expect(component['conversation'].items()).toEqual([]);
    expect(TestBed.inject(ChatStore).get(testChat.id)?.name).toBe(testChat.name);
    await reenter();
    expect(component['pins']()).toBe(sharedPins);
  });

  it.each(['success', 'failure'])(
    'preserves the next draft while resolving an earlier send %s across reentry',
    async (result) => {
      const accept = vi.spyOn(TestBed.inject(Connection), 'accept');
      component['draft'].set('第一次进入的消息');
      const oldSending = component['sendMessage']();
      const oldRequest = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      const oldItem = component['outbox'].items()[0];
      component.ionViewDidLeave();
      await reenter();
      expect(component['draft']()).toBe('');
      expect(component['rows']().at(-1)?.outgoing).toBe(oldItem);
      component['draft'].set('再次进入的消息');
      component['replyTo'].set(testMessage);
      void component['sendMessage']();
      const newItem = component['outbox'].items().at(-1)!;
      expect(
        component['rows']()
          .slice(-2)
          .map((row) => row.outgoing),
      ).toEqual([oldItem, newItem]);
      expect(component['draft']()).toBe('');
      expect(component['replyTo']()).toBeUndefined();
      peer.expectNone('messages.send');
      component['updateDraft']('第三条尚未发送');
      component['startReply'](testMessage);
      const open = vi.spyOn(component['conversation'], 'open');
      if (result === 'success')
        oldRequest.flush({
          ...wireMessage,
          id: '9007199254741005',
          clientGeneratedId: oldRequest.params!['clientGeneratedId'],
          message: oldRequest.params!['message'],
        });
      else oldRequest.error(RpcErrorCode.Unavailable, 'Unavailable');
      await oldSending;
      expect(oldItem.delivery()).toBe(result === 'success' ? MessageDelivery.Sent : MessageDelivery.Failed);
      const newRequest = await vi.waitFor(() =>
        peer.expect('messages.send', (params) => params['chatId'] === wireChat.id),
      );
      expect(newRequest.params!['clientGeneratedId']).toBe(newItem.clientGeneratedId);
      expect(newRequest.params!['message']).toBe('再次进入的消息');
      expect(newRequest.params!['replyToId']).toBe(wireMessage.id);
      expect(oldItem.delivery()).toBe(result === 'success' ? MessageDelivery.Sent : MessageDelivery.Failed);
      expect(component['draft']()).toBe('第三条尚未发送');
      expect(component['replyTo']()).toBe(testMessage);
      expect(open).not.toHaveBeenCalled();
      expect(accept).toHaveBeenCalledTimes(result === 'success' ? 1 : 0);
      newRequest.error(RpcErrorCode.Unavailable, 'Unavailable');
      await vi.waitFor(() => expect(newItem.delivery()).toBe(MessageDelivery.Failed));
      await fixture.whenStable();
      expect(newItem.delivery()).toBe(MessageDelivery.Failed);
      expect(component['rows']().at(-1)?.outgoing).toBe(newItem);
      expect(component['draft']()).toBe('第三条尚未发送');
      expect(component['replyTo']()).toBe(testMessage);
    },
  );

  it('does not report a subscription failure from an earlier visit to the same topic', async () => {
    await enterThread();
    await settleMetadata();
    const pending = deferred<void>();
    vi.mocked(TestBed.inject(ChatStore).loadSubscription).mockReturnValueOnce(pending.promise);
    const loading = component['loadSubscription']();
    component.ionViewDidLeave();
    await reenter();
    await settleMetadata();
    pending.reject(new Error('Previous visit failed'));
    await loading;
    expect(component['threadError']()).toBeUndefined();
  });

  it('keeps a new topic action busy when a previous visit’s action finishes', async () => {
    await enterThread();
    await settleMetadata();
    const oldAction = deferred<void>();
    const newAction = deferred<void>();
    vi.mocked(TestBed.inject(ChatStore).subscribeThread)
      .mockReturnValueOnce(oldAction.promise)
      .mockReturnValueOnce(newAction.promise);
    const oldUpdating = component['updateThread']();
    component.ionViewDidLeave();
    await reenter();
    await settleMetadata();
    expect(component['threadUpdating']()).toBe(false);
    const newUpdating = component['updateThread']();
    oldAction.reject(new Error('Previous action failed'));
    await oldUpdating;
    expect(component['threadUpdating']()).toBe(true);
    expect(component['threadError']()).toBeUndefined();
    newAction.reject(new Error('Current action failed'));
    await newUpdating;
    expect(component['threadUpdating']()).toBe(false);
    expect(component['threadError']()).toBe(ThreadError.Update);
  });

  it('ignores an unfinished scroll event after reentering the same chat', async () => {
    const pendingScroll = deferred<HTMLElement>();
    vi.mocked(IonContent.prototype.getScrollElement).mockReturnValueOnce(pendingScroll.promise);
    const scrolling = component['onScroll']();
    component.ionViewDidLeave();
    await reenter();
    component.ionViewDidEnter();
    await fixture.whenStable();
    await settleMetadata();
    const load = vi.spyOn(component['conversation'], 'load');
    scroll.scrollTop = 0;
    pendingScroll.resolve(scroll);
    await scrolling;
    expect(load).not.toHaveBeenCalled();
    peer.expectNone('messages.list');
  });

  it('continues queued sends after page destruction and releases them before the next page opens', async () => {
    const outbox = TestBed.inject(MessageOutbox);
    component['draft'].set('销毁前第一条');
    const firstSending = component['sendMessage']();
    const firstRequest = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    component['draft'].set('销毁前第二条');
    void component['sendMessage']();
    const [first, second] = outbox.items();
    const oldConversation = component['conversation'];
    fixture.destroy();
    expect(outbox.items()).toEqual([first, second]);
    firstRequest.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: firstRequest.params!['clientGeneratedId'],
      message: firstRequest.params!['message'],
    });
    await firstSending;
    const secondRequest = await vi.waitFor(() =>
      peer.expect('messages.send', (params) => params['chatId'] === wireChat.id),
    );
    expect(secondRequest.params!['clientGeneratedId']).toBe(second.clientGeneratedId);
    secondRequest.flush({
      ...wireMessage,
      id: '9007199254741007',
      clientGeneratedId: secondRequest.params!['clientGeneratedId'],
      message: secondRequest.params!['message'],
    });
    await vi.waitFor(() => expect(second.published()).toBe(true));
    expect(first.published()).toBe(true);
    expect(second.published()).toBe(true);
    expect(oldConversation.items()).toEqual([]);
    expect(outbox.items()).toEqual([]);

    fixture = TestBed.createComponent(ConversationPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        structuredClone(wireMessage),
        { ...wireMessage, id: '9007199254741005', clientGeneratedId: first.clientGeneratedId, message: '销毁前第一条' },
        {
          ...wireMessage,
          id: '9007199254741007',
          clientGeneratedId: second.clientGeneratedId,
          message: '销毁前第二条',
        },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component['outbox']).toBe(outbox);
    expect(component['draft']()).toBe('');
    expect(component['conversation'].items().map((message) => message.id)).toEqual([
      testMessage.id,
      encodeId('9007199254741005'),
      encodeId('9007199254741007'),
    ]);
    expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(3);
    expect(outbox.items()).toEqual([]);
  });

  it('cancels a topic read-state request when the page is destroyed', async () => {
    fixture.componentRef.setInput('threadId', '100');
    fixture.detectChanges();
    peer.match('messages.get').forEach((req) => req.flush({ ...wireMessage, id: '100' }));
    const request = await threadRead();
    await settleMetadata();
    fixture.destroy();
    flushRead(request, '101', 1);
    await Promise.resolve();
    expect(component['conversation'].items()).toEqual([]);
    peer.expectNone('messages.list');
  });

  it('repositions and highlights on every explicit click without adding a history entry', async () => {
    const router = TestBed.inject(Router);
    router.resetConfig([{ path: 'chats/chat/:id', children: [] }]);
    const url = `/chats/chat/${wireChat.id}`;
    await router.navigateByUrl(url);
    const state = TestBed.inject(Location).getState();
    const navigation = TestBed.inject(ConversationNavigation);
    const row = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('app-message')!;
    const animate = vi.fn();
    Object.defineProperty(row, 'animate', { value: animate });
    Object.defineProperty(row, 'offsetHeight', { value: 40 });
    Object.defineProperty(scroll, 'clientHeight', { value: 100 });
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 300 - scroll.scrollTop, 100, 40));
    component['draft'].set('未发送的内容');
    for (let count = 1; count <= 2; count++) {
      scroll.scrollTop = 10 * count;
      expect(await navigation.open(testChat.id, undefined, testMessage.id)).toBe(true);
      fixture.detectChanges();
      await fixture.whenStable();
      expect(scroll.scrollTop).toBe(270);
      expect(animate).toHaveBeenCalledTimes(count);
      expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
      expect(component['draft']()).toBe('未发送的内容');
      expect(router.url).toBe(url);
      expect(TestBed.inject(Location).getState()).toEqual(state);
    }
  });

  it.each([false, true])('locates a main-chat result with a null thread ID (panel open: %s)', async (covered) => {
    const router = TestBed.inject(Router);
    router.resetConfig([{ path: 'chats/chat/:id', children: [] }]);
    const url = `/chats/chat/${wireChat.id}`;
    await router.navigateByUrl(covered ? url + '?profile=2' : url);
    const row = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('app-message')!;
    const animate = vi.fn();
    Object.defineProperty(row, 'animate', { value: animate });
    const { replyRootId } = JSON.parse('{"replyRootId":null}') as Pick<MessageResponse, 'replyRootId'>;
    expect(await TestBed.inject(ConversationNavigation).open(testChat.id, replyRootId, testMessage.id)).toBe(true);
    await fixture.whenStable();
    expect(animate).toHaveBeenCalledOnce();
    expect(router.url).toBe(url);
    peer.expectNone('messages.list');
  });

  it('does not replay a legacy message target when returning from a thread', async () => {
    const router = TestBed.inject(Router);
    router.resetConfig([
      { path: 'chats/chat/:id', canActivate: [redirectLegacyMessage], children: [] },
      { path: 'chats/chat/:id/thread/:threadId', children: [] },
    ]);
    router.setUpLocationChangeListener();
    const url = `/chats/chat/${wireChat.id}`;
    const jump = vi
      .spyOn(component as unknown as { goTo: (typeof component)['goTo'] }, 'goTo')
      .mockResolvedValue(undefined);
    vi.spyOn(component['conversation'], 'reconnect').mockResolvedValue(undefined);
    expect(await router.navigateByUrl(url + `#msg=${wireMessage.id}`)).toBe(true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(router.url).toBe(url);
    expect(jump).toHaveBeenCalledExactlyOnceWith({ type: ConversationTargetKind.Message, messageId: testMessage.id });

    const row = fixture.nativeElement.querySelector('app-message');
    scroll.scrollTop = 270;
    await router.navigateByUrl(url + '/thread/100');
    component.ionViewDidLeave();
    fixture.detectChanges();
    TestBed.inject(Location).back();
    await vi.waitFor(() => expect(router.url).toBe(url));
    component.ionViewWillEnter();
    fixture.detectChanges();
    await settleMetadata();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(scroll.scrollTop).toBe(270);
    expect(jump).toHaveBeenCalledOnce();
  });

  it('restores the retained window when a thread interrupts a pending message jump', async () => {
    await visitOtherConversation();
    const router = TestBed.inject(Router);
    router.resetConfig([
      { path: 'chats/chat/:id', children: [] },
      { path: 'chats/chat/:id/thread/:threadId', children: [] },
    ]);
    const url = `/chats/chat/${wireChat.id}`;
    const targetId = '9007199254741999';
    await router.navigateByUrl(url, { info: new MessageNavigation(testChat.id, undefined, encodeId(targetId)) });
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    const request = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: targetId });
    expect(component['conversation'].provisional()).toBe(true);
    await settleMetadata();

    await router.navigateByUrl(url + '/thread/100');
    component.ionViewDidLeave();
    await router.navigateByUrl(url);
    component.ionViewWillEnter();
    const replacement = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 });
    expect(replacement.params?.['around']).toBeUndefined();
    request.flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: targetId }] });
    replacement.flush({ chatSettings: { showMembershipMessages: true }, messages: [wireMessage] });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['conversation'].items().map(({ id }) => id)).toEqual([testMessage.id]);
  });

  it('consumes a legacy query target without persisting it for refresh', async () => {
    const router = TestBed.inject(Router);
    router.resetConfig([{ path: 'chats/chat/:id', canActivate: [redirectLegacyMessage], children: [] }]);
    const id = '9007199254741999';
    const url = `/chats/chat/${wireChat.id}?keep=1`;
    const animate = vi.fn();
    Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    try {
      expect(await router.navigateByUrl(url + '&message=' + id)).toBe(true);
      fixture.detectChanges();
      const target = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: id });
      target.flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id }] });
      await fixture.whenStable();
      fixture.detectChanges();
      await component['positionAndRead']();
      expect(component['conversation'].items()[0].id).toBe(encodeId(id));
      expect(animate).toHaveBeenCalledOnce();
      expect(TestBed.inject(Location).path(true)).toBe(url);
      expect(router.url).toBe(url);
      expect(TestBed.inject(ConversationNavigation).takeMessageTarget(testChat.id)).toBeUndefined();
    } finally {
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('allows selecting the next reply while a submitted reply is still sending', async () => {
    component['replyTo'].set(testMessage);
    component['draft'].set('正在回复');
    const sending = component['sendMessage']();
    const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
    const item = component['outbox'].items()[0];
    const nextReply = { ...testMessage, id: encodeId('999'), clientGeneratedId: 'next-reply-999' };
    component['startReply'](nextReply);
    expect(component['replyTo']()).toBe(nextReply);
    expect(item.message().replyToMessage).toMatchObject(testMessage);
    expect(request.params!['replyToId']).toBe(wireMessage.id);
    request.error(RpcErrorCode.Unavailable, 'Unavailable');
    await sending;
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(component['draft']()).toBe('');
    expect(component['replyTo']()).toBe(nextReply);
  });

  it.each([false, true])('selects the original reply on a fresh collection link, retrying: %s', async (retrying) => {
    Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true });
    const focus = vi.spyOn(IonTextarea.prototype, 'setFocus').mockResolvedValue();
    const id = '9007199254741999';
    fixture.destroy();
    fixture = TestBed.createComponent(ConversationPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.componentRef.setInput('reply', id);
    fixture.detectChanges();
    let request = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: id });
    if (retrying) {
      request.error(RpcErrorCode.Unavailable, 'Unavailable');
      await vi.waitFor(() => expect(component['conversation'].error()).toBe(ConversationError.Open));
      expect(component['replyTo']()).toBeUndefined();
      component['retry']();
      request = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: id });
    }
    request.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...structuredClone(wireMessage), id, message: '原会话最新内容' }],
    });
    await settleMetadata();
    await vi.waitFor(() => expect(component['replyTo']()).toMatchObject({ id: encodeId(id) }));
    await fixture.whenStable();
    expect(component['replyTo']()).toBe(component['conversation'].items()[0]);
    expect(component['replyTo']()?.message).toBe('原会话最新内容');
    expect(focus).toHaveBeenCalled();
    fixture.componentRef.setInput('reply', 'invalid');
    fixture.detectChanges();
    expect(component.reply()).toBeUndefined();
    peer.expectNone('messages.list');
    fixture.destroy();
    Reflect.deleteProperty(Element.prototype, 'animate');
  });

  it('applies remote edits and recall to the current conversation through the change stream', () => {
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, message: '更新后的正文', isEdited: true },
    });
    expect(component['conversation'].items()[0].message).toBe('更新后的正文');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    expect(component['conversation'].items()[0].isDeleted).toBe(true);
    fixture.detectChanges();
    expect(component['rows']()).toEqual([]);
    expect(fixture.nativeElement.querySelector('app-message, .message-date')).toBeNull();
    expect(fixture.nativeElement.querySelector('.message-list').textContent).not.toContain('消息已删除');
  });

  it.each(['removed', 'updated', 'outside window', 'retried'])(
    'refreshes the draft quote after its message sync checkpoint expires (%s)',
    async (result) => {
      if (result === 'retried') {
        const paging = component['loadPage'](PageDirection.Older);
        (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id })).flush({
          chatSettings: { showMembershipMessages: true },
          messages: [{ ...wireMessage, id: '100', clientGeneratedId: 'older' }],
          olderCursor: '100',
        });
        await paging;
        expect(component['conversation'].items()).toHaveLength(2);
      }
      component['startReply'](testMessage);
      component['updateDraft']('要保留的草稿');
      const { reset, receivePage } = mockWindowSync();
      reset();
      let requestId = 1;
      let replacement = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId, max: 50 });
      if (result === 'retried') {
        replacement.error(RpcErrorCode.Unavailable);
        await vi.waitFor(() => expect(component['conversation'].error()).toBe(ConversationError.Open));
        expect(component['replyTo']()?.message).toBe(testMessage.message);
        component['retry']();
        requestId++;
        replacement = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId, max: 50 });
      }
      const other = { ...testMessage, id: encodeId('9007199254741101'), clientGeneratedId: 'later' };
      const messages =
        result === 'updated'
          ? [{ ...testMessage, message: '更新后的原文' }]
          : result === 'outside window'
            ? [other]
            : [];
      receivePage(requestId, messages, { olderCursor: result === 'outside window' ? other.id : undefined });
      replacement.flush({});
      if (result === 'outside window') {
        (await peer.expectAsync('messages.get', { chatId: wireChat.id, messageId: wireMessage.id })).error(
          RpcErrorCode.NotFound,
        );
      }
      await settleMetadata();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(component['draft']()).toBe('要保留的草稿');
      expect(component['replyTo']()?.id).toBe(testMessage.id);
      expect(fixture.nativeElement.querySelector('.reply-context').textContent).toContain(
        result === 'updated' ? '更新后的原文' : '消息已删除',
      );
      peer.expectNone('messages.get');
    },
  );

  it.each(['pending', 'completed', 'before reset'])(
    'reuses only a current draft quote lookup outside the replacement window (%s)',
    async (lookupState) => {
      component['startReply'](testMessage);
      component['updateDraft']('要保留的草稿');
      component.ionViewDidLeave();
      const { reset, receivePage } = mockWindowSync();
      if (lookupState !== 'before reset') reset();
      component.ionViewWillEnter();
      const params = { chatId: wireChat.id, messageId: wireMessage.id };
      const lookup = await peer.expectAsync('messages.get', params);
      if (lookupState === 'before reset') reset();
      const quote = { ...wireMessage, message: '重新取得的引用' };
      if (lookupState === 'completed') lookup.flush(quote);
      const replacement = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId: 1, max: 50 });
      const other = { ...testMessage, id: encodeId('9007199254741101'), clientGeneratedId: 'later' };
      receivePage(1, [other], { olderCursor: other.id });
      replacement.flush({});
      if (lookupState === 'before reset') {
        (await peer.expectAsync('messages.get', params)).flush(quote);
        lookup.flush(wireMessage);
      } else {
        await fixture.whenStable();
        if (lookupState === 'pending') lookup.flush(quote);
      }
      peer.expectNone('messages.get');
      await fixture.whenStable();
      await settleMetadata();
      expect(component['replyTo']()).toMatchObject({ id: testMessage.id, message: quote.message });
      expect(component['draft']()).toBe('要保留的草稿');
    },
  );

  it('removes a recalled thread root from the selection and keeps the remaining batch actionable', () => {
    component['beginSelection'](testMessage);
    const remaining = { ...testMessage, id: encodeId('9007199254741101'), clientGeneratedId: 'another' };
    component['toggleSelection'](remaining);
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, isDeleted: true, message: undefined, threadInfo: { replyCount: 1 } },
    });
    expect([...component['selectedMessages']().values()]).toEqual([remaining]);
    expect(component['canRecallSelection']()).toBe(true);
  });

  it('sends a draft with its original quote after the target is recalled', async () => {
    component['startReply'](testMessage);
    component['updateDraft']('仍要发送的回复');
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, isDeleted: true, message: undefined, threadInfo: { replyCount: 1 } },
    });
    fixture.detectChanges();
    const preview = fixture.nativeElement.querySelector('.reply-context button.reply-description') as HTMLButtonElement;
    expect(preview.textContent).toContain('消息已删除');
    expect(preview.disabled).toBe(true);

    const sending = component['sendMessage']();
    const request = await peer.expectAsync(
      'messages.send',
      (params) => params['message'] === '仍要发送的回复' && params['replyToId'] === wireMessage.id,
    );
    expect(component['outbox'].items()[0].message().replyToMessage).toMatchObject({
      id: testMessage.id,
      isDeleted: true,
      message: undefined,
    });
    request.flush({
      ...wireMessage,
      id: '9007199254741101',
      clientGeneratedId: request.params?.['clientGeneratedId'],
      message: '仍要发送的回复',
      replyToMessage: { ...wireMessage, message: null, isDeleted: true, mentions: [], attachments: [] },
    });
    await sending;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message .reply-preview').textContent).toContain('消息已删除');
  });

  it.each(['not found', 'late snapshot'])(
    'restores a saved draft after its quote was recalled (%s)',
    async (result) => {
      component['savedReplyId'].set(testMessage.id);
      component['updateDraft']('保留的草稿');
      const restoring = component['restoreReply'](testMessage.id);
      const request = peer.expect('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
      if (result === 'not found') request.error(RpcErrorCode.NotFound);
      else {
        events.next({
          type: ServerWsMessageType.messagesBulkDeleted,
          payload: { chatId: testChat.id, messageIds: [testMessage.id] },
        });
        request.flush(wireMessage);
      }
      await restoring;
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.reply-context').textContent).toContain('消息已删除');
      expect(component['savedReplyId']()).toBe(testMessage.id);
      expect(component['draft']()).toBe('保留的草稿');
      if (result === 'not found') {
        const sending = component['sendMessage']();
        const send = await peer.expectAsync('messages.send', (params) => params['replyToId'] === wireMessage.id);
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('app-message .reply-preview').textContent).toContain('消息已删除');
        send.flush({
          ...wireMessage,
          id: '9007199254741101',
          clientGeneratedId: send.params?.['clientGeneratedId'],
          message: '保留的草稿',
          replyToMessage: { ...wireMessage, message: null, isDeleted: true, mentions: [], attachments: [] },
        });
        await sending;
      }
    },
  );

  it('keeps the reply preview when the quoted message is recalled through the change stream', () => {
    const reply = {
      ...testMessage,
      id: encodeId('9007199254741101'),
      clientGeneratedId: 'reply',
      message: '回复正文',
      replyToMessage: { ...testMessage, mentions: [] },
    };
    incoming.next(reply);
    fixture.detectChanges();
    const list = fixture.nativeElement.querySelector('.message-list') as HTMLElement;
    const preview = list.querySelector('.reply-preview');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    fixture.detectChanges();

    expect(list.querySelectorAll('app-message')).toHaveLength(1);
    expect(list.querySelector('.message-text')?.textContent).toBe(reply.message);
    expect(list.querySelector('.reply-preview')).toBe(preview);
    expect(preview?.querySelector('.reply-text')?.textContent).toBe('消息已删除');
  });

  it('omits deleted history and paging-time recalls before grouping dates and avatars', async () => {
    const loading = component['conversation'].load(PageDirection.Older);
    events.next({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: {
        chatId: testChat.id,
        messageIds: [encodeId('9007199254741001')],
      },
    });
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wireMessage,
          id: '9007199254740999',
          clientGeneratedId: 'deleted-history',
          isDeleted: true,
          createdAt: '2026-09-04T12:00:00Z',
        },
        { ...wireMessage, id: '9007199254741000', clientGeneratedId: 'visible-history' },
        {
          ...wireMessage,
          id: '9007199254741001',
          clientGeneratedId: 'recalled-history',
          sender: { uid: 2, name: '朋友', gender: 0 },
        },
      ],
    });
    await loading;
    fixture.detectChanges();
    expect(
      component['rows']().map(({ message, first, last, dateBreak }) => ({ id: message.id, first, last, dateBreak })),
    ).toEqual([
      { id: encodeId('9007199254741000'), first: true, last: false, dateBreak: true },
      { id: testMessage.id, first: false, last: true, dateBreak: false },
    ]);
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(2);
    expect(fixture.nativeElement.querySelectorAll('.message-date')).toHaveLength(1);
    expect(component['conversation'].page()?.olderCursor).toBeUndefined();
  });

  it('skips own messages when finding the unread divider, including after a recall', async () => {
    component['entryBoundary'].set(encodeId('9007199254741000'));
    expect(component['firstUnreadId']()).toBeUndefined();
    const first = {
      ...testMessage,
      id: encodeId('9007199254741004'),
      clientGeneratedId: 'first-unread',
      sender: otherSender,
    };
    incoming.next(first);
    incoming.next({ ...testMessage, id: encodeId('9007199254741005'), clientGeneratedId: 'own-reply' });
    expect(component['firstUnreadId']()).toBe(first.id);
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...first, isDeleted: true } });
    await fixture.whenStable();
    expect(component['firstUnreadId']()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
    const second = { ...first, id: encodeId('9007199254741006'), clientGeneratedId: 'second-unread' };
    const third = { ...first, id: encodeId('9007199254741007'), clientGeneratedId: 'third-unread' };
    incoming.next(second);
    incoming.next(third);
    expect(component['firstUnreadId']()).toBe(second.id);
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...second, isDeleted: true } });
    expect(component['firstUnreadId']()).toBe(third.id);
  });

  it('keeps a recalled thread root as a tombstone row with its topic entry', async () => {
    const root = {
      ...testMessage,
      id: encodeId('9007199254741101'),
      clientGeneratedId: 'thread-root',
      message: '话题根',
      threadInfo: { replyCount: 2 },
      sender: otherSender,
    };
    incoming.next(root);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(2);
    component['entryBoundary'].set(encodeId('9007199254741003'));
    expect(component['firstUnreadId']()).toBe(root.id);
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...root, isDeleted: true, message: undefined, mentions: [], attachments: [], reactions: [] },
    });
    fixture.detectChanges();
    expect(component['rows']().map((row) => row.message.id)).toEqual([testMessage.id, root.id]);
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('.message-list').textContent).toContain('消息已删除');
    expect(fixture.nativeElement.querySelectorAll('.thread-entry')).toHaveLength(1);
    // A tombstone is row content, not a read boundary.
    expect(component['firstUnreadId']()).toBeUndefined();
  });

  it('keeps the topic entry when sync recalls a root with a pending local edit', async () => {
    const root = {
      ...testMessage,
      id: encodeId('9007199254741101'),
      clientGeneratedId: 'pending-root-edit',
      threadInfo: { replyCount: 1 },
    };
    incoming.next(root);
    const edit = TestBed.inject(MessageOutbox).enqueueEdit(root, undefined, '尚未确认的编辑', {
      messageType: MessageType.text,
      attachmentIds: [],
    });
    const request = await peer.expectAsync('messages.edit');
    fixture.detectChanges();
    const list = fixture.nativeElement.querySelector('.message-list') as HTMLElement;
    const entry = list.querySelector('.thread-entry');
    expect(entry).not.toBeNull();
    expect(list.textContent).toContain('尚未确认的编辑');

    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...root, isDeleted: true, message: undefined },
    });
    request.error(RpcErrorCode.NotFound);
    await fixture.whenStable();
    fixture.detectChanges();

    expect(edit.cancelled()).toBe(true);
    expect(list.querySelector('.thread-entry')).toBe(entry);
    expect(list.textContent).toContain('消息已删除');
    expect(list.textContent).not.toContain('尚未确认的编辑');
    peer.expectNone('messages.delete');
  });

  it('keeps a recalled pin while its topic is still reachable and drops one without a topic', async () => {
    const root = {
      ...testMessage,
      id: encodeId('9007199254741201'),
      message: '话题根',
      threadInfo: { replyCount: 1 },
    };
    pinMessage('301', root);
    pinMessage('302');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar').textContent).toContain('话题根');
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, isDeleted: true, message: undefined, mentions: [], attachments: [], reactions: [] },
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar').textContent).toContain('话题根');
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...root, isDeleted: true, message: undefined, mentions: [], attachments: [], reactions: [] },
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar').textContent).toContain('消息已删除');
    expect(component['selectedPin']()?.message.id).toBe(root.id);
  });

  it('removes a recalled message when the local delete request succeeds', async () => {
    const recalling = component['menu']()!['messageActions'].recall(testMessage);
    peer.expect('messages.delete', { chatId: wireChat.id, messageId: wireMessage.id }).flush(null);
    await recalling;
    fixture.detectChanges();
    expect(component['rows']()).toEqual([]);
    expect(fixture.nativeElement.querySelector('app-message, .message-date')).toBeNull();
  });

  it('does not submit a sixth personal reaction', async () => {
    await component['menu']()!['reactTo'](
      {
        ...testMessage,
        reactions: ['👍', '❤️', '😂', '😮', '😢'].map((emoji) => ({ emoji, count: 1, reactedByMe: true })),
      },
      '🎉',
    );
    expect(component['menu']()!['notice']()).toBe(MessageNotice.ReactionLimit);
    peer.expectNone('reactions.add');
  });

  it('splits same-sender avatars at the unread divider and clips the new sticky avatar to its group', async () => {
    const opening = component['conversation'].open(encodeId('101'));
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [100, 101, 102].map((id) => ({
        ...wireMessage,
        id: String(id),
        clientGeneratedId: String(id),
        sender: { ...otherSender, avatarUrl: '/first.png' },
      })),
    });
    await opening;
    await fixture.whenStable();
    await settleMetadata();
    component['entryBoundary'].set(encodeId('100'));
    fixture.detectChanges();
    expect(component['firstUnreadId']()).toBe(encodeId('101'));
    expect(component['rows']().map(({ first, last }) => [first, last])).toEqual([
      [true, true],
      [true, false],
      [false, true],
    ]);
    const elements = [...fixture.nativeElement.querySelectorAll('app-message')] as HTMLElement[];
    expect(elements[0].querySelector('.avatar')).not.toBeNull();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    component['entered'] = true;
    component['clearPosition']();
    component['contentGeometry'] = undefined;
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    let offset = 0;
    const tops = [50, 190, 290];
    elements.forEach((element, index) => {
      vi.spyOn(element, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, tops[index] - offset, 300, 100),
      );
      vi.spyOn(element.querySelector('.bubble')!, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(44, tops[index] - offset, 200, 96),
      );
    });
    let stickyImage: HTMLImageElement | undefined;
    for (const [position, row, displacement] of [
      [0, 1, 24],
      [40, 1, 0],
      [-20, undefined, 0],
      [0, 1, 24],
    ] as const) {
      offset = position;
      await component['trackScroll']();
      expect(component['stickyRow']()).toBe(row);
      expect(component['stickyOffset']()).toBe(displacement);
      fixture.detectChanges();
      const button = fixture.nativeElement.querySelector('.sticky-avatar') as HTMLButtonElement;
      const image = button.querySelector('img')!;
      if (!stickyImage) {
        stickyImage = image;
        image.dispatchEvent(new Event('load'));
        fixture.detectChanges();
      }
      expect(image).toBe(stickyImage);
      expect(image.classList.contains('loaded')).toBe(true);
      expect(button.hidden).toBe(row == null);
    }
    component['entryBoundary'].set(undefined);
    fixture.detectChanges();
    expect(component['rows']().map(({ first, last }) => [first, last])).toEqual([
      [true, false],
      [false, false],
      [false, true],
    ]);
    expect(elements[0].querySelector('.avatar')).toBeNull();
  });

  it('resets the sticky avatar placeholder when scrolling to another sender and ignores late loads', () => {
    component['stickySender'].set({ ...testMessage.sender, name: '小茶', avatarUrl: '/first.png' });
    component['stickyRow'].set(0);
    fixture.detectChanges();
    const avatar = fixture.nativeElement.querySelector('.sticky-avatar ion-avatar') as HTMLElement;
    const previous = avatar.querySelector('img')!;
    expect(avatar.textContent?.trim()).toBe('小茶');
    expect(avatar.classList.contains('placeholder')).toBe(true);
    previous.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(false);
    component['stickySender'].set({ ...testMessage.sender, uid: 99, name: '小花', avatarUrl: '/second.png' });
    fixture.detectChanges();
    expect(avatar.textContent?.trim()).toBe('小花');
    expect(avatar.classList.contains('placeholder')).toBe(true);
    previous.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(true);
    avatar.querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(true);
  });

  it('passes reactive avatar preferences to message children', () => {
    component['stickySender'].set(testMessage.sender);
    component['stickyRow'].set(0);
    fixture.detectChanges();
    const message = fixture.debugElement.query(By.directive(Message)).componentInstance as Message;
    expect(message.showAllAvatars()).toBe(false);
    expect(message.stickyAvatar()).toBe(true);
    expect(fixture.nativeElement.querySelector('.sticky-avatar')).not.toBeNull();
    avatars.set(true);
    fixture.detectChanges();
    expect(message.showAllAvatars()).toBe(true);
    expect(message.stickyAvatar()).toBe(false);
    expect(fixture.nativeElement.querySelector('.sticky-avatar').hidden).toBe(true);
    avatars.set(false);
    fixture.detectChanges();
    expect(message.stickyAvatar()).toBe(true);
    expect(fixture.nativeElement.querySelector('.sticky-avatar')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.sticky-avatar').hidden).toBe(false);
  });

  it('resolves an ID-only menu selection against the latest message', async () => {
    TestBed.inject(ChatStore).invalidate();
    const details = TestBed.inject(ChatStore).ensureDetails(testChat.id);
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...structuredClone(wireChat), myRole: GroupRole.member });
    await details;
    component['menu']()!['selection'].set({
      messageId: testMessage.id,
      element: document.createElement('div'),
      rect: new DOMRect(),
      own: false,
    });
    events.next({ type: ServerWsMessageType.messageUpdated, payload: { ...testMessage, message: '编辑后的消息' } });
    fixture.detectChanges();
    expect(component['menu']()!['message']()?.message).toBe('编辑后的消息');
    expect(component['menu']()!['selection']()).not.toHaveProperty('message');
  });

  it('lets a group admin add an everyone mention while editing an ordinary message', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.invalidate();
    const details = chats.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    await details;
    component['startEdit'](testMessage);
    fixture.detectChanges();

    const textarea = fixture.debugElement.query(By.directive(IonTextarea)).componentInstance as IonTextarea;
    const input = await textarea.getInputElement();
    const text = testMessage.message + ' @';
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    typeText(text);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.mentions ion-item')?.textContent).toContain('全体成员');
    });
    (fixture.nativeElement.querySelector('.mentions ion-item') as HTMLElement).click();
    expect(textarea.value).toBe(testMessage.message + ' @全体成员 ');
    (fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).click();

    const request = await peer.expectAsync('messages.edit');
    const message = testMessage.message + ' @[all]';
    expect(request.params?.['message']).toBe(message);
    const item = component['outbox'].items()[0];
    expect(item.message().metadata?.mentionsEveryone).toBe(true);
    request.flush({ ...wireMessage, message, metadata: { linkPreviews: [], mentionsEveryone: true }, isEdited: true });
    await item.operation;
  });

  it('enqueues an edit and immediately restores the separate unsent draft and reply', async () => {
    component['updateDraft']('未发送的草稿');
    component['startReply'](testMessage);
    component['startEdit'](testMessage);
    component['updateDraft']('编辑内容');
    const sending = component['sendMessage']({ messageType: MessageType.text, attachmentIds: [encodeId('100')] });
    const item = component['outbox'].items()[0];
    expect(item.editId).toBe(testMessage.id);
    expect(item.threadId).toBeUndefined();
    expect(component['editing']()).toBeUndefined();
    expect(component['draft']()).toBe('未发送的草稿');
    expect(component['replyTo']()).toBe(testMessage);
    expect(component['savedReplyId']()).toBeUndefined();
    fixture.detectChanges();
    expect(component['composer']()!.text()).toBe('未发送的草稿');
    expect(component['rows']()).toHaveLength(1);
    expect(component['rows']()[0].outgoing).toBe(item);
    expect(component['rows']()[0].message.message).toBe('编辑内容');
    const request = peer.expect('messages.edit', {
      chatId: wireChat.id,
      messageId: wireMessage.id,
      message: '编辑内容',
      attachmentIds: ['100'],
    });
    peer.expectNone('messages.send');
    request.flush({ ...wireMessage, message: '编辑内容', isEdited: true });
    await sending;
    await fixture.whenStable();
    expect(component['conversation'].items()[0].message).toBe('编辑内容');
    expect(component['rows']()).toHaveLength(1);
    expect(component['draft']()).toBe('未发送的草稿');
    expect(component['replyTo']()).toBe(testMessage);
    expect(component['outbox'].items()).toEqual([]);
  });

  it('edits a pending outgoing item in place and immediately restores the unsent draft and reply', async () => {
    const outbox = TestBed.inject(MessageOutbox);
    const media = pendingUpload();
    const composition = { messageType: MessageType.text, attachmentIds: [], uploads: [media.upload] };
    component['updateDraft']('原待发消息');
    const sending = component['sendMessage'](composition);
    const item = outbox.items()[0];
    fixture.detectChanges();
    const originalRows = fixture.debugElement.queryAll(By.directive(Message));
    const local = originalRows.at(-1)!;
    const rowKeys = component['rows']().map((row) => row.key);
    expect(originalRows).toHaveLength(2);
    expect(local.nativeElement.textContent).toContain('原待发消息');
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');

    const edit = vi.spyOn(outbox, 'edit');
    const enqueue = vi.spyOn(outbox, 'enqueue');
    const enqueueEdit = vi.spyOn(outbox, 'enqueueEdit');
    component['updateDraft']('未提交的下一条草稿');
    component['startReply'](testMessage);
    component['startEdit'](item);
    fixture.detectChanges();
    expect(component['editing']()?.message).toBe('原待发消息');
    expect(component['composer']()!.text()).toBe('原待发消息');
    typeText('  修改后的待发消息  ');
    const editing = component['sendMessage'](composition);
    const operation = item.operation;
    expect(edit).toHaveBeenCalledExactlyOnceWith(item, '修改后的待发消息', composition);
    expect(enqueue).not.toHaveBeenCalled();
    expect(enqueueEdit).not.toHaveBeenCalled();
    expect(outbox.items()).toEqual([item]);
    expect(component['editing']()).toBeUndefined();
    expect(component['draft']()).toBe('未提交的下一条草稿');
    expect(component['replyTo']()).toBe(testMessage);
    fixture.detectChanges();
    expect(component['composer']()!.text()).toBe('未提交的下一条草稿');
    expect(component['rows']().map((row) => row.key)).toEqual(rowKeys);
    expect(component['rows']().at(-1)?.outgoing).toBe(item);
    expect(fixture.debugElement.queryAll(By.directive(Message)).map((row) => row.nativeElement)).toEqual(
      originalRows.map((row) => row.nativeElement),
    );
    expect((local.componentInstance as Message<MessageContent>).message().message).toBe('修改后的待发消息');
    expect(local.nativeElement.textContent).toContain('修改后的待发消息');
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
    typeText('编辑退出后继续写草稿');

    media.finish(encodeId('100'));
    const request = await vi.waitFor(() => peer.expect('messages.send', (params) => params['chatId'] === wireChat.id));
    expect(request.params!['message']).toBe('修改后的待发消息');
    expect(request.params!['attachmentIds']).toEqual(['100']);
    request.flush({
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: request.params!['clientGeneratedId'] as string,
      message: '修改后的待发消息',
      hasAttachments: true,
      attachments: [{ id: '100', url: media.upload.url, fileName: 'edit.png', kind: 'image/png', size: 5 }],
    });
    await Promise.all([sending, editing, operation]);
    await vi.waitFor(() => expect(item.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(component['rows']()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message)).at(-1)!.nativeElement).toBe(local.nativeElement);
    expect((local.componentInstance as Message<MessageContent>).message().message).toBe('修改后的待发消息');
    expect(component['draft']()).toBe('编辑退出后继续写草稿');
    expect(component['replyTo']()).toBe(testMessage);
    expect(component['composer']()!.text()).toBe('编辑退出后继续写草稿');
    expect(outbox.items()).toEqual([]);
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
  });

  it('preserves an open outgoing edit with locked uploads and create acknowledgement, then PATCHes the released item', async () => {
    const outbox = TestBed.inject(MessageOutbox);
    const retained = pendingUpload('retained.png');
    const removed = pendingUpload('removed.png');

    component['updateDraft']('创建时的正文');
    const sending = component['sendMessage']({
      messageType: MessageType.text,
      attachmentIds: [],
      uploads: [retained.upload, removed.upload],
    });
    const item = outbox.items()[0];
    component['updateDraft']('下一条未发送草稿');
    component['startReply'](testMessage);
    component['startEdit'](item);
    fixture.detectChanges();
    const local = fixture.debugElement.queryAll(By.directive(Message)).at(-1)!;
    const composer = component['composer']()!;
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);
    composer['remove'](removed.upload);
    expect(
      fixture.nativeElement.querySelector('app-message-composer .attach-button, app-message-composer .upload-remove'),
    ).toBeNull();
    typeText('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);
    expect(removed.upload.dispose).not.toHaveBeenCalled();

    retained.progress(0.75);

    fixture.detectChanges();
    await fixture.whenStable();
    expect(component['editing']()).toBeDefined();
    expect(component['editText']()).toBe('确认前已经改写的正文');
    expect(composer.text()).toBe('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);

    const selected: HTMLElement = fixture.nativeElement.querySelector('app-message-composer .uploads');
    expect([...selected.querySelectorAll('img')].map((image) => image.src)).toEqual([
      retained.upload.url,
      removed.upload.url,
    ]);

    retained.finish(encodeId('100'));
    removed.finish(encodeId('101'));
    const create = await vi.waitFor(() => peer.expect('messages.send', (params) => params['chatId'] === wireChat.id));
    expect(create.params!['message']).toBe('创建时的正文');
    expect(create.params!['attachmentIds']).toEqual(['100', '101']);
    fixture.detectChanges();
    expect(composer.text()).toBe('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);
    const attachment = (id: string, upload: AttachmentUpload) => ({
      id,
      url: upload.url,
      fileName: upload.file.name,
      kind: upload.file.type,
      size: upload.file.size,
    });
    const created = {
      ...wireMessage,
      id: '9007199254741005',
      clientGeneratedId: create.params!['clientGeneratedId'] as string,
      message: '创建时的正文',
      hasAttachments: true,
      attachments: [attachment('100', retained.upload), attachment('101', removed.upload)],
    };
    create.flush(structuredClone(created));
    await sending;
    await vi.waitFor(() => expect(item.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(item.confirmed()?.id).toBe(encodeId(created.id));
    expect(item.disposed).toBe(true);
    expect(outbox.items()).toEqual([]);
    expect(component['rows']()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message)).at(-1)!.nativeElement).toBe(local.nativeElement);
    expect(component['editing']()).toBeDefined();
    expect(component['editText']()).toBe('确认前已经改写的正文');
    expect(composer.text()).toBe('确认前已经改写的正文');
    expect(composer['selectedUploads']()).toEqual([retained.upload, removed.upload]);

    expect([...selected.querySelectorAll('img')].map((image) => image.src)).toEqual([
      retained.upload.url,
      removed.upload.url,
    ]);

    const edit = vi.spyOn(outbox, 'edit');
    const enqueue = vi.spyOn(outbox, 'enqueue');
    typeText('确认前已经改写的正文，确认后继续补充');
    const send: HTMLButtonElement = fixture.nativeElement.querySelector('.send-button');
    expect(send.disabled).toBe(false);
    send.click();
    expect(edit).toHaveBeenCalledExactlyOnceWith(
      item,
      '确认前已经改写的正文，确认后继续补充',
      expect.objectContaining({ messageType: MessageType.text, uploads: [retained.upload, removed.upload] }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(component['editing']()).toBeUndefined();
    expect(component['draft']()).toBe('下一条未发送草稿');
    expect(component['replyTo']()).toBe(testMessage);
    const patchItem = outbox.items()[0];
    fixture.detectChanges();
    expect(composer.text()).toBe('下一条未发送草稿');
    expect(component['rows']()).toHaveLength(2);

    peer.expectNone('messages.send');

    const patch = await vi.waitFor(() => peer.expect('messages.edit'));
    expect(patch.params).toMatchObject({
      chatId: wireChat.id,
      messageId: created.id,
      message: '确认前已经改写的正文，确认后继续补充',
      attachmentIds: ['100', '101'],
    });
    patch.flush({
      ...created,
      message: '确认前已经改写的正文，确认后继续补充',
      isEdited: true,
      attachments: [attachment('100', retained.upload), attachment('101', removed.upload)],
    });
    await vi.waitFor(() => expect(patchItem.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(component['rows']()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message)).at(-1)!.nativeElement).toBe(local.nativeElement);
    expect((local.componentInstance as Message<MessageContent>).message().message).toBe(
      '确认前已经改写的正文，确认后继续补充',
    );
    expect(component['draft']()).toBe('下一条未发送草稿');
    expect(component['replyTo']()).toBe(testMessage);
    expect(outbox.items()).toEqual([]);
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
  });

  it('hands off unfinished edit uploads immediately, overlays the original row and PATCHes only after upload', async () => {
    const newer = {
      ...testMessage,
      id: encodeId('9007199254741005'),
      clientGeneratedId: 'newer-edit-neighbor',
      message: '后面的消息',
    };
    incoming.next(newer);
    fixture.detectChanges();
    const originalRows = fixture.debugElement.queryAll(By.directive(Message));
    const original = originalRows[0];
    const message = original.componentInstance as Message<MessageContent>;
    const neighbor = originalRows[1].componentInstance as Message<MessageContent>;
    const media = pendingUpload();
    component['updateDraft']('未发送的草稿');
    component['startReply'](newer);
    component['startEdit'](testMessage);
    fixture.detectChanges();
    const composer = component['composer']()!;
    composer['uploads'].set([media.upload]);
    typeText('带附件的编辑');
    const send: HTMLButtonElement = fixture.nativeElement.querySelector('.send-button');
    expect(send.disabled).toBe(false);
    send.click();
    const item = component['outbox'].items()[0];
    const operation = item.operation;
    expect(item.editId).toBe(testMessage.id);
    expect(item.uploads).toEqual([media.upload]);
    expect(component['editing']()).toBeUndefined();
    expect(component['draft']()).toBe('未发送的草稿');
    expect(component['replyTo']()).toBe(newer);
    expect(component['savedReplyId']()).toBeUndefined();
    expect(composer['uploads']()).toEqual([]);
    expect(media.upload.retry).toHaveBeenCalledOnce();
    peer.expectNone('messages.send');
    peer.expectNone('messages.edit');
    fixture.detectChanges();
    expect(composer.text()).toBe('未发送的草稿');
    expect(media.upload.dispose).not.toHaveBeenCalled();
    expect(component['outbox'].items()).toEqual([item]);
    expect(component['rows']().map((row) => row.message.id)).toEqual([testMessage.id, newer.id]);
    expect(fixture.debugElement.queryAll(By.directive(Message)).map((row) => row.nativeElement)).toEqual(
      originalRows.map((row) => row.nativeElement),
    );
    expect(message.message()).toMatchObject({
      id: testMessage.id,
      message: '带附件的编辑',
      createdAt: testMessage.createdAt,
    });
    expect(message.message().attachments).toEqual([
      expect.objectContaining({ url: media.upload.url, fileName: 'edit.png' }),
    ]);
    expect(original.nativeElement.textContent).toContain('带附件的编辑');
    expect(message.delivery()).toBe(MessageDelivery.Sending);
    expect(neighbor.interactive()).toBe(true);
    expect(neighbor.canReply()).toBe(true);
    const openMenu = vi.spyOn(component['menu']()!, 'open').mockImplementation(() => {});
    originalRows[1].query(By.css('.bubble')).triggerEventHandler('contextmenu', new MouseEvent('contextmenu'));
    expect(openMenu).toHaveBeenCalledOnce();
    expect(openMenu).toHaveBeenCalledWith(expect.objectContaining({ messageId: newer.id }));
    expect((fixture.nativeElement.querySelector('.attach-button') as HTMLButtonElement).disabled).toBe(false);
    expect((fixture.nativeElement.querySelector('.reply-close') as HTMLButtonElement).disabled).toBe(false);
    typeText('上传期间的新草稿');
    expect(component['draft']()).toBe('上传期间的新草稿');
    expect((fixture.nativeElement.querySelector('.send-button') as HTMLButtonElement).disabled).toBe(false);

    media.finish(encodeId('100'));
    const request = await vi.waitFor(() =>
      peer.expect('messages.edit', {
        chatId: wireChat.id,
        messageId: wireMessage.id,
        message: '带附件的编辑',
        attachmentIds: ['100'],
      }),
    );
    request.flush({
      ...wireMessage,
      message: '带附件的编辑',
      isEdited: true,
      hasAttachments: true,
      attachments: [{ id: '100', url: media.upload.url, fileName: 'edit.png', kind: 'image/png', size: 5 }],
    });
    await operation;
    await vi.waitFor(() => expect(item.delivery()).toBe(MessageDelivery.Sent));
    await fixture.whenStable();
    expect(fixture.debugElement.queryAll(By.directive(Message)).map((row) => row.nativeElement)).toEqual(
      originalRows.map((row) => row.nativeElement),
    );
    expect(message.message().message).toBe('带附件的编辑');
    expect(message.interactive()).toBe(true);
    expect(component['outbox'].items()).toEqual([]);
    expect(media.upload.dispose).toHaveBeenCalledOnce();
    expect(component['draft']()).toBe('上传期间的新草稿');
    expect(component['replyTo']()).toBe(newer);
  });

  it('retries a failed edit from its original row without clearing the next draft or reply', async () => {
    const newer = { ...testMessage, id: encodeId('9007199254741005'), clientGeneratedId: 'edit-retry-neighbor' };
    incoming.next(newer);
    component['startEdit'](testMessage);
    component['updateDraft']('需要重试的编辑');
    const sending = component['sendMessage']();
    const item = component['outbox'].items()[0];
    const request = peer.expect('messages.edit', {
      chatId: wireChat.id,
      messageId: wireMessage.id,
      message: '需要重试的编辑',
      attachmentIds: [],
    });
    fixture.detectChanges();
    const original = fixture.debugElement.queryAll(By.directive(Message))[0];
    typeText('新的未发送草稿');
    component['startReply'](newer);
    request.error(RpcErrorCode.Unavailable, 'Unavailable');
    await sending;
    await fixture.whenStable();
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(component['editing']()).toBeUndefined();
    expect(component['rows']().map((row) => row.message.id)).toEqual([testMessage.id, newer.id]);
    expect(fixture.debugElement.queryAll(By.directive(Message))[0].nativeElement).toBe(original.nativeElement);
    expect(original.nativeElement.textContent).toContain('需要重试的编辑');
    expect(component['draft']()).toBe('新的未发送草稿');
    expect(component['replyTo']()).toBe(newer);
    const retry: HTMLButtonElement = original.nativeElement.querySelector('.retry-button');
    expect(retry).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.retry-button')).toHaveLength(1);
    retry.click();
    const operation = item.operation;
    const retried = peer.expect('messages.edit');
    expect(retried.params).toEqual(request.params);
    expect(component['outbox'].items()).toEqual([item]);
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    fixture.detectChanges();
    expect(original.nativeElement.querySelector('.retry-button')).toBeNull();
    typeText('重试期间继续输入');
    expect(component['replyTo']()).toBe(newer);
    retried.flush({ ...wireMessage, message: '需要重试的编辑', isEdited: true });
    await operation;
    await fixture.whenStable();
    expect(component['rows']()).toHaveLength(2);
    expect(fixture.debugElement.queryAll(By.directive(Message))[0].nativeElement).toBe(original.nativeElement);
    expect(original.nativeElement.textContent).toContain('需要重试的编辑');
    expect(original.nativeElement.querySelector('.retry-button')).toBeNull();
    expect((original.componentInstance as Message<MessageContent>).interactive()).toBe(true);
    expect(component['outbox'].items()).toEqual([]);
    expect(component['draft']()).toBe('重试期间继续输入');
    expect(component['replyTo']()).toBe(newer);
    expect(component['composer']()!.text()).toBe('重试期间继续输入');
    peer.expectNone('messages.send');
  });

  it.each(['navigation', 'destroy'])(
    'keeps an edit confirmation effective after %s and releases it before the page returns',
    async (mode) => {
      const outbox = TestBed.inject(MessageOutbox);
      const acceptChange = vi.spyOn(TestBed.inject(Connection), 'acceptChange');
      component['updateDraft']('原会话未发送草稿');
      component['startEdit'](testMessage);
      component['updateDraft']('离开后完成的编辑');
      const sending = component['sendMessage']();
      const item = outbox.items()[0];
      const request = peer.expect('messages.edit', (params) => {
        return params['chatId'] === wireChat.id && params['messageId'] === wireMessage.id;
      });
      const otherChatId = encodeId('9007199254740995');
      const otherMessage = {
        ...testMessage,
        id: encodeId('9007199254741010'),
        chatId: otherChatId,
        clientGeneratedId: 'other-chat-message',
        message: '另一个会话的消息',
      };
      TestBed.inject(ChatStore).remember([{ ...testChat, id: otherChatId }]);
      if (mode === 'destroy') {
        fixture.destroy();
        fixture = TestBed.createComponent(ConversationPage);
        component = fixture.componentInstance;
      }
      fixture.componentRef.setInput('id', decodeId(otherChatId));
      fixture.detectChanges();
      peer.expect('groups.get', { chatId: decodeId(otherChatId) }).flush({ ...wireChat, id: decodeId(otherChatId) });
      peer.expect('messages.list', { chatId: decodeId(otherChatId), max: 50 }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [{ ...otherMessage, id: decodeId(otherMessage.id), chatId: decodeId(otherChatId) }],
      });
      await settleMetadata();
      await fixture.whenStable();
      expect(outbox.items()).toContain(item);
      expect(TestBed.inject(DraftStore).get(testChat.id)?.text).toBe('原会话未发送草稿');
      typeText('另一个会话的新草稿');
      component['startReply'](otherMessage);
      component['startEdit'](otherMessage);
      component['updateDraft']('另一个会话正在编辑');
      request.flush({ ...wireMessage, message: '离开后完成的编辑', isEdited: true });
      await sending;
      await fixture.whenStable();
      expect(item.delivery()).toBe(MessageDelivery.Sent);
      expect(item.confirmed()).toMatchObject({ id: testMessage.id, message: '离开后完成的编辑', isEdited: true });
      expect(acceptChange).toHaveBeenCalledWith({
        type: ServerWsMessageType.messageUpdated,
        payload: expect.objectContaining({ id: testMessage.id, message: '离开后完成的编辑' }),
      });
      expect(component['conversation'].items()).toEqual([otherMessage]);
      expect(component['rows']()).toHaveLength(1);
      expect(component['draft']()).toBe('另一个会话的新草稿');
      expect(component['replyTo']()).toBe(otherMessage);
      expect(component['editing']()).toBe(otherMessage);
      expect(component['composer']()!.text()).toBe('另一个会话正在编辑');

      expect(outbox.items()).toEqual([]);
      fixture.componentRef.setInput('id', wireChat.id);
      fixture.detectChanges();
      // A stale initial GET must not erase a confirmation retained in the conversation window.
      (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 })).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [structuredClone(wireMessage)],
      });
      await settleMetadata();
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(component['outbox']).toBe(outbox);
      expect(component['rows']()).toHaveLength(1);
      expect(component['rows']()[0].message).toMatchObject({
        id: testMessage.id,
        message: '离开后完成的编辑',
        isEdited: true,
      });
      expect(fixture.debugElement.queryAll(By.directive(Message))).toHaveLength(1);
      const returned: HTMLElement = fixture.nativeElement.querySelector('app-message');
      expect(returned.textContent).toContain('离开后完成的编辑');
      expect(component['draft']()).toBe('原会话未发送草稿');
      expect(component['editing']()).toBeUndefined();
      expect(outbox.items()).toEqual([]);
      events.next({
        type: ServerWsMessageType.messageUpdated,
        payload: { ...testMessage, message: '离开后完成的编辑', isEdited: true },
      });
      await fixture.whenStable();
      expect(component['conversation'].items()[0].message).toBe('离开后完成的编辑');
      expect(fixture.nativeElement.querySelector('app-message')).toBe(returned);
      expect(component['rows']()).toHaveLength(1);
      expect(outbox.items()).toEqual([]);
      peer.expectNone('messages.edit');
      peer.expectNone('messages.send');
    },
  );

  it.each([MessageType.file, MessageType.audio, MessageType.sticker])(
    'preserves unsent text while a %s submission clears its reply and retains a retryable row',
    async (messageType) => {
      component['updateDraft']('稍后发送的文字');
      component['startReply'](testMessage);
      const sticker =
        messageType === MessageType.sticker
          ? {
              id: encodeId('102'),
              createdAt: testMessage.createdAt,
              emoji: '🙂',
              isFavorited: false,
              media: {
                id: encodeId('103'),
                contentType: 'image/png',
                size: 1,
                url: 'data:image/png;base64,iVBORw0KGgo=',
              },
            }
          : undefined;
      const attachmentIds = sticker ? [] : [encodeId('101')];
      const sending = component['sendMessage']({ messageType, attachmentIds, sticker });
      const item = component['outbox'].items()[0];
      const request = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(request.params!['messageType']).toBe(messageType);
      expect(request.params!['message']).toBeUndefined();
      expect(request.params!['attachmentIds']).toEqual(sticker ? [] : ['101']);
      expect(request.params!['stickerId']).toBe(sticker ? '102' : undefined);
      expect(request.params!['replyToId']).toBe(wireMessage.id);
      expect(component['draft']()).toBe('稍后发送的文字');
      expect(component['replyTo']()).toBeUndefined();
      expect(component['rows']().at(-1)?.outgoing).toBe(item);
      request.error(RpcErrorCode.Unavailable, 'Unavailable');
      await sending;
      fixture.detectChanges();
      expect(item.delivery()).toBe(MessageDelivery.Failed);
      expect(component['draft']()).toBe('稍后发送的文字');
      expect(component['replyTo']()).toBeUndefined();
      expect(fixture.nativeElement.querySelector('app-message:last-child .retry-button')).not.toBeNull();
      const retrying = component['outbox'].retry(item);
      const retry = peer.expect('messages.send', (params) => params['chatId'] === wireChat.id);
      expect(retry.params).toEqual(request.params);
      retry.flush({
        ...wireMessage,
        id: '9007199254741010',
        messageType,
        message: null,
        clientGeneratedId: retry.params!['clientGeneratedId'] as string,
      });
      await retrying;
      expect(item.delivery()).toBe(MessageDelivery.Sent);
      expect(component['draft']()).toBe('稍后发送的文字');
      expect(component['replyTo']()).toBeUndefined();
    },
  );

  it('shares the authorized conversation receipt with the cached list preview', async () => {
    const chats = TestBed.inject(ChatStore);
    const dm = { ...testChat, kind: GroupKind.dm };
    chats.acceptChats([dm], chats.snapshot());
    const oldListVersion = chats.snapshot();
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
    expect(component['isReadByPeer'](testMessage)).toBe(true);
    expect(chats.chat(testChat.id).peerLastReadMessageId).toBe(testMessage.id);
    chats.acceptChats([dm], oldListVersion);
    expect(chats.chat(testChat.id).peerLastReadMessageId).toBe(testMessage.id);
  });

  it('keeps an authorized DM receipt through ordinary invalidation and clears it immediately for privacy changes', async () => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.detectChanges();
    const initial = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
    initial.flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['readReceiptId']()).toBe(testMessage.id);
    expect(fixture.debugElement.query(By.directive(Message)).componentInstance.read()).toBe(true);

    events.next({ type: ServerWsMessageType.readReceiptChanged, payload: { chatId: testChat.id } });
    expect(component['readReceiptId']()).toBe(testMessage.id);
    const ordinary = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
    events.next({
      type: ServerWsMessageType.readReceiptChanged,
      payload: { chatId: testChat.id, privacyChanged: true },
    });
    expect(component['readReceiptId']()).toBeUndefined();
    const privacy = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
    ordinary.flush({ lastReadMessageId: wireMessage.id });
    privacy.flush({});
    await fixture.whenStable();
    expect(component['readReceiptId']()).toBeUndefined();
  });

  it('uses an ordered negotiated peer cursor without refetching and shares the privacy refetch with the list', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.detectChanges();
    const initial = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
    const peerRead = (peerLastReadMessageId: SnowflakeID, personalRevision: string) => {
      events.next({
        type: ServerWsMessageType.readReceiptChanged,
        payload: { chatId: testChat.id, readerUid: otherSender.uid, peerLastReadMessageId, personalRevision },
      });
    };

    peerRead(testMessage.id, '9007199254740993');
    expect(component['isReadByPeer'](testMessage)).toBe(true);
    peerRead(encodeId('1'), '9007199254740992');
    initial.flush({});
    await fixture.whenStable();
    expect(component['isReadByPeer'](testMessage)).toBe(true);
    peer.expectNone('chats.getReadReceipt');

    chats.invalidateReadReceiptPrivacy();
    expect(component['isReadByPeer'](testMessage)).toBe(false);
    peerRead(testMessage.id, '9007199254740993');
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    await fixture.whenStable();
    expect(component['isReadByPeer'](testMessage)).toBe(false);
    peer.expectNone('chats.getReadReceipt');
  });

  it('retains conversation nodes, drafts and composer uploads when a record page covers it', () => {
    const destination = new ActivatedRouteSnapshot();
    destination.data = { preserveConversation: true };
    vi.spyOn(TestBed.inject(Router).routerState.snapshot.root, 'firstChild', 'get').mockReturnValue(destination);
    const node = fixture.nativeElement.querySelector('app-message');
    const page = component['conversation'].page();
    component['draft'].set('unfinished draft');
    const reset = vi.spyOn(component['composer']()!, 'reset');
    component.ionViewDidLeave();
    expect(component['conversation'].page()).toBe(page);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(node);
    expect(component['draft']()).toBe('unfinished draft');
    expect(reset).not.toHaveBeenCalled();
  });

  it('retains DM read checks while covered and applies local privacy saves without a WebSocket echo', async () => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
    component['active'].set(false);
    fixture.detectChanges();
    expect(component['isReadByPeer'](testMessage)).toBe(true);
    TestBed.inject(ChatStore).invalidateReadReceiptPrivacy();
    expect(component['isReadByPeer'](testMessage)).toBe(false);
    peer.expectNone('chats.getReadReceipt');
    component['active'].set(true);
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    await fixture.whenStable();
    expect(component['isReadByPeer'](testMessage)).toBe(false);
  });

  it('ignores own and unrelated receipt scopes and shares lifecycle requests', async () => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.detectChanges();
    component['invalidateReadReceipt']();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    await fixture.whenStable();
    events.next({
      type: ServerWsMessageType.readReceiptChanged,
      payload: { chatId: testChat.id, readerUid: testUser.uid },
    });
    events.next({
      type: ServerWsMessageType.readReceiptChanged,
      payload: { chatId: testChat.id, readerUid: 2, threadRootId: encodeId('99') },
    });
    expect(() => peer.expect('chats.getReadReceipt', { chatId: wireChat.id })).toThrow();
    expect(() => peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: '99' })).toThrow();
    const entering = enterThread();
    (await peer.expectAsync('pins.listForThread', { chatId: wireChat.id, threadRootId: '100' })).flush({ pins: [] });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: '100' }).flush({});
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    await entering;
    events.next({
      type: ServerWsMessageType.readReceiptChanged,
      payload: { chatId: testChat.id, readerUid: 2, threadRootId: encodeId('100') },
    });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: '100' }).flush({ lastReadMessageId: '102' });
    expect(() => peer.expect('chats.getReadReceipt', { chatId: wireChat.id })).toThrow();
    await fixture.whenStable();
    events.next({ type: ServerWsMessageType.readReceiptChanged, payload: { chatId: testChat.id, readerUid: 2 } });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: '100' });
    expect(() => peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: '100' })).toThrow();
    await fixture.whenStable();
  });

  it('uses separate DM and thread receipts for the root and replies, without reading another thread', async () => {
    const chats = TestBed.inject(ChatStore);
    chats.acceptChats([{ ...testChat, kind: GroupKind.dm }], chats.snapshot());
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
    const entering = enterThread();
    (await peer.expectAsync('pins.listForThread', { chatId: wireChat.id, threadRootId: '100' })).flush({ pins: [] });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: '100' }).flush({ lastReadMessageId: '102' });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: '99' });
    await entering;
    expect(chats.chat(testChat.id).peerLastReadMessageId).toBe(encodeId('99'));
    expect(component['isReadByPeer']({ ...testMessage, id: encodeId('101'), replyRootId: encodeId('100') })).toBe(true);
    expect(component['isReadByPeer']({ ...testMessage, id: encodeId('100') })).toBe(false);
    expect(component['isReadByPeer']({ ...testMessage, id: encodeId('101'), replyRootId: encodeId('99') })).toBe(false);
    chats.acceptThreads(
      [
        {
          chatId: testChat.id,
          chatKind: GroupKind.dm,
          chatName: 'DM',
          threadRootMessage: { ...testMessage, id: encodeId('100'), mentions: [] },
          replyCount: 1,
          lastReplyAt: testMessage.createdAt,
          subscribedAt: testMessage.createdAt,
          archived: false,
          unreadCount: 0,
        },
      ],
      chats.snapshot(),
      chats.subscriptionSnapshot(),
    );
    events.next({ type: ServerWsMessageType.readReceiptChanged, payload: { chatId: testChat.id } });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: '100' }).flush({ lastReadMessageId: '102' });
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: '100' });
    await fixture.whenStable();
    expect(component['isReadByPeer']({ ...testMessage, id: encodeId('100') })).toBe(true);
    expect(chats.chat(testChat.id).peerLastReadMessageId).toBe(encodeId('100'));
    expect(chats.thread(encodeId('100'))?.peerLastReadMessageId).toBe(encodeId('102'));
  });
});
