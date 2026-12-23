import { type WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRouteSnapshot, NavigationEnd, Router } from '@angular/router';
import { Subject } from 'rxjs';
import { onTestFinished, vi } from 'vitest';
import { RpcTestPeer } from '../../api/rpc-testing';
import { RpcErrorCode } from '../../api/rpc-error';
import {
  GroupKind,
  GroupRole,
  MessageSyncResetReason,
  MessageType,
  NotificationType,
  ServerWsMessageType,
  SpeakingMode,
  type MessageResponse,
  type ServerWsMessage,
  type ThreadSubscriptionStatusResponse,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { testChat, testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatListStore } from '../../chats/chat-list-store';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { MessageDelivery } from '../../messages/message-delivery';
import { MessageNotice } from '../../messages/message-notice';
import { MessageOutbox } from '../../messages/message-outbox';
import { MessageSync } from '../../messages/message-sync';
import { Message } from '../../messages/message/message';
import { VoicePlayback, type VoiceDock } from '../../messages/voice-player/voice-playback';
import { VoicePlayer } from '../../messages/voice-player/voice-player';
import { stubWaveform } from '../../messages/voice-player/voice-player.testing';
import { ConversationNavigation, ConversationTargetKind } from '../conversation-navigation';
import { ConversationError, LoadResult, PageDirection } from '../conversation-store';
import { DraftStore } from '../draft-store';
import { ConversationPage } from './conversation.page';
import { ThreadError } from './thread';
import { setupConversationPage, otherSender, deferred, notificationSettled } from './page.testing';

describe('ConversationPage sync', () => {
  let component: ConversationPage;
  let fixture: ComponentFixture<ConversationPage>;
  let peer: RpcTestPeer;
  let incoming: Subject<MessageResponse>;
  let events: Subject<ServerWsMessage>;
  let resync: Subject<ResyncReason | void>;
  let subscriptions: WritableSignal<Map<SnowflakeID, ThreadSubscriptionStatusResponse>>;
  let scroll: HTMLElement;
  let intersections: Map<Element, (ratio: number) => void>;

  const {
    current,
    showDiagnosticsOnError,
    flushRead,
    threadRead,
    settleMetadata,
    mockWindowSync,
    renderHistory,
    enterThread,
    reenter,
    pinMessage,
  } = setupConversationPage();
  beforeEach(() => {
    ({ component, fixture, peer, incoming, events, resync, subscriptions, scroll, intersections } = current());
  });

  it('immediately hides revoked messages, pins and composer even during scrolling while retaining the draft', () => {
    const chats = TestBed.inject(ChatStore);
    component['editor'].updateDraft('local draft');
    pinMessage('201');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-message')).not.toBeNull();
    const composer = fixture.nativeElement.querySelector('app-message-composer');
    component['positioning'].scrolling.touchStart();
    component['positioning'].scrolling.scrollStart();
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
    expect(component['editor'].draft()).toBe('local draft');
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
    const loading = component['thread'].loadThreadRoot();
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
    expect(component['scope'].accessible()).toBe(true);
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, id: rootId, message: 'protected root' },
    });
    expect(component['thread'].threadRoot()?.message).toBe('protected root');
    chats['acceptReadStates']([{ ...state, threadId: rootId }]);
    expect(component['thread'].threadRoot()).toBeUndefined();
    expect(component['thread'].canSendMessage()).toBe(false);
    held.flush({ ...wireMessage, id: '100', message: 'stale root' });
    await loading;
    chats['acceptReadStates']([{ ...state, threadId: rootId, accessible: true }]);
    expect(component['thread'].threadRoot()).toBeUndefined();
  });

  it('distinguishes new threads, existing replies and editing the root under replies-only restrictions', () => {
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.repliesOnly,
      },
    });
    expect(component['thread'].canSendMessage()).toBe(false);
    fixture.componentRef.setInput('threadId', wireMessage.id);
    expect(component['thread'].canSendMessage()).toBe(false);
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, threadInfo: { replyCount: 1 } },
    });
    expect(component['thread'].canSendMessage()).toBe(true);
    component['editor']['editTarget'].set(testMessage);
    expect(component['editor'].speakingRestriction()).toBe(SpeakingMode.repliesOnly);
    component['editor']['editTarget'].set({ ...testMessage, replyRootId: testMessage.id });
    expect(component['editor'].speakingRestriction()).toBeUndefined();
    events.next({
      type: ServerWsMessageType.groupSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        speakingMode: SpeakingMode.readOnly,
      },
    });
    expect(component['editor'].speakingRestriction()).toBe(SpeakingMode.readOnly);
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
    await component['thread'].loadThreadRoot();
    expect(component['thread']['loadedThreadRoot']()).toBeUndefined();
    expect(component['thread'].canSendMessage()).toBe(true);
    const root = component['thread'].threadRoot();
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: { chatId: testChat.id, threadRootId: rootId, status: { subscribed: false, archived: false } },
    });
    expect(store.thread(rootId)).toBeUndefined();
    expect(component['thread'].threadRoot()).toBe(root);
    expect(component['thread']['topicMessageCount']()).toBe(101);
    expect(component['thread'].canSendMessage()).toBe(true);
    expect(component['editor'].speakingRestriction()).toBeUndefined();

    const readVersion = store.snapshot();
    const subscriptionVersion = store.subscriptionSnapshot();
    events.next({
      type: ServerWsMessageType.threadUpdate,
      payload: { chatId: testChat.id, threadRootId: rootId, replyCount: 0, lastReplyAt: testMessage.createdAt },
    });
    expect(component['thread'].canSendMessage()).toBe(false);
    expect(component['thread']['topicMessageCount']()).toBe(1);
    store.acceptThreads([thread], readVersion, subscriptionVersion);
    expect(component['thread'].canSendMessage()).toBe(false);
    peer.verify();
  });

  it.each([false, true])(
    'updates a separately fetched root when replies disappear (during read: %s)',
    async (duringRead) => {
      const rootId = encodeId('100');
      fixture.componentRef.setInput('threadId', '100');
      component['conversation'].reset(testChat.id, rootId);
      component['editor'].draft.set('保留草稿');
      events.next({
        type: ServerWsMessageType.groupSpeakingModeChanged,
        payload: { chatId: testChat.id, speakingMode: SpeakingMode.repliesOnly },
      });
      const loading = component['thread'].loadThreadRoot();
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
        expect(component['thread'].canSendMessage()).toBe(true);
        update(0);
      }
      expect(component['thread'].canSendMessage()).toBe(false);
      expect(component['thread']['topicMessageCount']()).toBe(1);
      expect(component['thread'].threadRoot()?.message).toBe(testMessage.message);
      expect(component['editor'].draft()).toBe('保留草稿');
      update(1);
      expect(component['thread'].canSendMessage()).toBe(true);
      peer.verify();
    },
  );

  it.each([false, true])('redacts a separately fetched topic root on recall (before response: %s)', async (early) => {
    const id = encodeId('100');
    fixture.componentRef.setInput('threadId', '100');
    component['conversation'].reset(testChat.id, id);
    const thread = component['thread'];
    const loading = thread.loadThreadRoot();
    if (early)
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, id, isDeleted: true } });
    peer.expect('messages.get', { chatId: wireChat.id, messageId: '100' }).flush({
      ...wireMessage,
      id: '100',
      threadInfo: { replyCount: 2 },
    });
    await loading;
    if (!early) {
      expect(thread.threadRoot()?.message).toBe(testMessage.message);
      events.next({
        type: ServerWsMessageType.messagesBulkDeleted,
        payload: { chatId: testChat.id, messageIds: [id] },
      });
    }
    expect(thread.threadRoot()?.isDeleted).toBe(true);
    expect(thread.threadRoot()?.message).toBeUndefined();
    expect(thread['topicMessageCount']()).toBe(2);
  });

  it('keeps a live root edit when its earlier detail response arrives late', async () => {
    const rootId = encodeId('100');
    fixture.componentRef.setInput('threadId', '100');
    component['conversation'].reset(testChat.id, rootId);
    const loading = component['thread'].loadThreadRoot();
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
    expect(component['thread'].threadRoot()?.message).toBe('新内容');
    expect(component['thread']['topicMessageCount']()).toBe(3);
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
    stubWaveform();
  }

  describe.each([MessageType.file, MessageType.audio])('playing %s during sync reset', (messageType) => {
    it.each(['recalled root', 'recalled message', 'outside window', 'recalled on an older page'])(
      'reconciles playback with an expired sync window (%s)',
      async (scenario) => {
        const voice = messageType === MessageType.audio;
        stubVoiceMedia();
        const onOlderPage = scenario === 'recalled on an older page';
        const audio = {
          ...testMessage,
          message: undefined,
          messageType,
          threadInfo: scenario === 'recalled root' || onOlderPage ? { replyCount: 1 } : undefined,
          hasAttachments: true,
          attachments: [
            { id: encodeId('704'), kind: 'audio/mpeg', url: '/audio.mp3', fileName: 'audio.mp3', size: 25 },
          ],
        };
        incoming.next({ ...audio, id: encodeId('9007199254741007'), clientGeneratedId: 'played-audio' });
        component.ionViewDidEnter();
        await settleMetadata();
        fixture.detectChanges();
        const activeMessage = component['conversation'].items().at(-1)!;
        fixture.nativeElement.querySelector(voice ? 'app-voice-player .play' : 'app-file-audio ion-button').click();
        const playback = TestBed.inject(VoicePlayback);
        expect(playback.active()?.playing()).toBe(true);

        const element = playback.active()!.media()!;
        const { reset, receivePage } = mockWindowSync();
        reset();
        const request = await peer.expectAsync('messageSync.page', (params) => params['chatId'] === wireChat.id);
        const recalled = { ...activeMessage, isDeleted: true, hasAttachments: false, attachments: [] };
        const later = { ...testMessage, id: encodeId('9007199254741008'), clientGeneratedId: 'later-message' };
        if (onOlderPage) receivePage(1, [later], { olderCursor: later.id });
        else
          receivePage(1, scenario === 'recalled root' ? [testMessage, recalled] : [testMessage], {
            newerCursor: scenario === 'outside window' ? testMessage.id : undefined,
          });
        request.flush({});
        await fixture.whenStable();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('app-file-audio, app-voice-player')).toBeNull();
        if (scenario === 'outside window' || onOlderPage) expect(playback.active()?.playing()).toBe(true);
        if (onOlderPage) {
          const loading = component['conversation'].load(PageDirection.Older);
          const older = await peer.expectAsync('messageSync.page', (params) => params['before'] === decodeId(later.id));
          receivePage(2, [testMessage, recalled]);
          older.flush({});
          await loading;
          expect(component['conversation'].items().find(({ id }) => id === activeMessage.id)?.isDeleted).toBe(true);
        }
        if (scenario !== 'outside window') {
          expect(playback.active()).toBeUndefined();
          expect(element.pause).toHaveBeenCalled();
        } else {
          expect(element.pause).not.toHaveBeenCalled();
        }
      },
    );
  });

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

  function useVisibilityClock() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  const reactionBoundary = '2026-10-20T00:00:00Z';

  function reactionNotification(id = testMessage.id, actorUid = 2) {
    events.next({
      type: ServerWsMessageType.notification,
      payload: {
        notificationType: NotificationType.reaction,
        chatId: testChat.id,
        messageId: id,
        threadRootId: undefined,
        actorUid,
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
    expect(component['attention']['reactionTargets']()).toEqual([]);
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
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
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
    expect(component['attention']['reactionTargets']()).toEqual(ids);
    expect(component['attention'].canJumpReaction()).toBe(true);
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

  const blockedReaction = { emoji: '👍', count: 1, reactors: [{ uid: 2 }] };

  function blockReactor() {
    const blocks = TestBed.inject(BlockedGroupMessages);
    blocks.setEnabled(true);
    fixture.detectChanges();
    peer.expect('blocks.list').flush({ blocks: [{ user: { uid: 2, gender: 0 }, since: '' }] });
    return blocks;
  }

  it.each([false, true])(
    'checks all hidden targets in a rejected page without moving the viewport (sync: %s)',
    async (sync) => {
      blockReactor();
      await renderHistory();
      const windowSync = sync ? mockWindowSync() : undefined;
      if (windowSync) {
        windowSync.reset();
        const initial = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId: 1, max: 50 });
        windowSync.receivePage(1, [testMessage], { olderCursor: testMessage.id });
        initial.flush({});
        await renderHistory();
      }
      const page = component['conversation'].page();
      const ids = ['50', '51', '52'];
      reactionNotification(encodeId('50'), 3);
      peer.expect('chats.listUnreadReactions').flush({ messageIds: ids, readThrough: reactionBoundary });
      await notificationSettled();
      const jumping = component['attention'].jumpToNextReaction();
      const params = { chatId: wireChat.id, around: '50', max: 50 };
      const messages = ids.map((id) => ({ ...wireMessage, id, clientGeneratedId: id, reactions: [blockedReaction] }));
      if (windowSync) {
        const request = await peer.expectAsync('messageSync.page', { ...params, requestId: 2 });
        windowSync.receivePage(
          2,
          messages.map(({ id, clientGeneratedId, reactions }) => ({
            ...testMessage,
            id: encodeId(id),
            clientGeneratedId,
            reactions,
          })),
        );
        request.flush({});
      } else {
        peer.expect('messages.list', params).flush({ chatSettings: { showMembershipMessages: true }, messages });
      }
      await jumping;
      expect(component['attention'].reactionRemaining()).toBe(0);
      expect(component['conversation'].page()).toBe(page);
      peer.expectNone('messages.list');
      peer.expectNone('messageSync.page');
      peer.expectNone('reactions.list');
      peer.expectNone('chats.acknowledgeReactions');
    },
  );

  it.each(['missing', 'removed'])('reuses a reaction page when the oldest target is %s', async (reason) => {
    await renderHistory();
    reactionNotification(encodeId('50'), 3);
    peer
      .expect('chats.listUnreadReactions')
      .flush({ messageIds: ['50', '51', '52', '53'], readThrough: reactionBoundary });
    await notificationSettled();
    const jumping = component['attention'].jumpToNextReaction();
    peer.expect('messages.list', { chatId: wireChat.id, around: '50', max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      newerCursor: '52',
      messages: (reason === 'missing' ? ['52'] : ['50', '51', '52']).map((id) => ({
        ...wireMessage,
        id,
        clientGeneratedId: id,
        reactions: id === '52' ? [{ emoji: '👍', count: 1 }] : [],
      })),
    });
    await jumping;
    expect(component['positioning'].position()).toMatchObject({ messageId: encodeId('52') });
    expect(component['attention'].reactionRemaining()).toBe(2);
    peer.expectNone('messages.list');
  });

  it('keeps hidden targets outside the window and restores them for a new visible actor', async () => {
    blockReactor();
    await renderHistory();
    reactionNotification(encodeId('90'));
    peer.expectNone('chats.listUnreadReactions');
    reactionNotification(encodeId('101'), 3);
    peer.expect('chats.listUnreadReactions').flush({ messageIds: ['101', '90'], readThrough: reactionBoundary });
    await notificationSettled();
    expect(component['attention'].reactionRemaining()).toBe(1);
    reactionNotification(encodeId('90'), 3);
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary })
      .flush({ messageIds: ['90'], readThrough: '2026-10-20T00:00:01Z' });
    await notificationSettled();
    expect(component['attention'].reactionRemaining()).toBe(2);
    const jumping = component['attention'].jumpToNextReaction();
    peer.expect('messages.list', { chatId: wireChat.id, around: '90', max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: ['90', '101'].map((id) => ({
        ...wireMessage,
        id,
        clientGeneratedId: id,
        reactions: [id === '90' ? blockedReaction : { emoji: '👍', count: 1 }],
      })),
    });
    await jumping;
    expect(component['positioning'].position()).toMatchObject({ messageId: encodeId('101') });
    expect(component['attention'].reactionRemaining()).toBe(1);
    const next = component['conversation'].open(encodeId('500'));
    peer
      .expect('messages.list')
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '500' }] });
    await next;
    expect(component['attention'].reactionRemaining()).toBe(1);
    events.next({
      type: ServerWsMessageType.reactionUpdated,
      payload: { chatId: testChat.id, messageId: encodeId('90'), reactions: [{ emoji: '👍', count: 2 }] },
    });
    expect(component['attention'].reactionRemaining()).toBe(2);
    peer.expectNone('reactions.list');
  });

  it.each([false, true])(
    'acknowledges only the viewed snapshot once all remaining targets are hidden (late summary: %s)',
    async (late) => {
      const { regions, snapshot } = await reactionViewport();
      const blocks = blockReactor();
      const hide = () =>
        events.next({
          type: ServerWsMessageType.reactionUpdated,
          payload: { chatId: testChat.id, messageId: encodeId('102'), reactions: [blockedReaction] },
        });
      if (!late) hide();
      snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
      await fixture.whenStable();
      expect(component['attention'].reactionRemaining()).toBe(late ? 2 : 1);
      useVisibilityClock();
      intersections.get(regions.get('101')!)!(1);
      await vi.advanceTimersByTimeAsync(500);
      if (late) {
        peer.expectNone('chats.acknowledgeReactions');
        hide();
        fixture.detectChanges();
      }
      const ack = peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary });
      reactionNotification(encodeId('103'), 3);
      ack.flush({ unreadReactions: 1 });
      await vi.advanceTimersByTimeAsync(1);
      peer
        .expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary })
        .flush({ messageIds: ['103'], readThrough: '2026-10-20T00:00:01Z' });
      await vi.advanceTimersByTimeAsync(1);
      blocks.setEnabled(false);
      expect(component['attention']['reactionTargets']()).toEqual([encodeId('103')]);
      peer.expectNone('chats.acknowledgeReactions');
    },
  );

  it('removes only the reaction region actually seen, retaining offscreen and unloaded targets', async () => {
    const { regions, snapshot } = await reactionViewport();
    const oldRegion = regions.get('101')!;
    const visibleRegion = regions.get('102')!;
    vi.mocked(oldRegion.getBoundingClientRect).mockReturnValue(new DOMRect(20, -100, 180, 30));
    snapshot.flush({ messageIds: ['103', '102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    useVisibilityClock();
    intersections.get(oldRegion)!(0);
    intersections.get(visibleRegion)!(1);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('103'), encodeId('102'), encodeId('101')]);
    await vi.advanceTimersByTimeAsync(550);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('103'), encodeId('101')]);
    expect(component['attention'].canJumpReaction()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('observes an already visible reaction when its unread snapshot arrives late', async () => {
    const { regions, snapshot } = await reactionViewport();
    const region = regions.get('101')!;
    expect(intersections.has(region)).toBe(false);
    snapshot.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    useVisibilityClock();
    intersections.get(region)!(1);
    await vi.advanceTimersByTimeAsync(499);
    peer.expectNone('chats.acknowledgeReactions');
    await vi.advanceTimersByTimeAsync(1);
    expect(component['attention'].canJumpReaction()).toBe(false);
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .flush({ unreadReactions: 0 });
    await vi.advanceTimersByTimeAsync(1);
    fixture.detectChanges();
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
    await component['attention'].jumpToNextReaction();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(815);
    expect(row.animate).toHaveBeenCalledWith(
      [{ backgroundColor: 'var(--ion-color-primary-tint)' }, { backgroundColor: 'transparent' }],
      { duration: 1200 },
    );
    expect(region.animate).not.toHaveBeenCalled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
    useVisibilityClock();
    intersections.get(region)!(1);
    await vi.advanceTimersByTimeAsync(550);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('cancels a visibility dwell in the background and starts a new one on return', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { regions, snapshot } = await reactionViewport();
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    useVisibilityClock();
    intersections.get(region)!(1);
    await vi.advanceTimersByTimeAsync(250);
    hidden.mockReturnValue(true);
    component['visibilityChanged']();
    await vi.advanceTimersByTimeAsync(550);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
    expect(intersections.has(region)).toBe(false);
    peer.expectNone('chats.acknowledgeReactions');
    hidden.mockReturnValue(false);
    component['visibilityChanged']();
    peer.expectNone('chats.listMentions');
    await vi.advanceTimersByTimeAsync(1);
    fixture.detectChanges();
    intersections.get(region)!(1);
    await vi.advanceTimersByTimeAsync(550);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
  });

  it('cancels visibility behind a panel and resumes after closing it', async () => {
    const { regions, snapshot } = await reactionViewport();
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    useVisibilityClock();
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
    await vi.advanceTimersByTimeAsync(550);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
    expect(intersections.has(region)).toBe(false);
    peer.expectNone('chats.acknowledgeReactions');
    cover(false);
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: [],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await vi.advanceTimersByTimeAsync(1);
    fixture.detectChanges();
    intersections.get(region)!(1);
    await vi.advanceTimersByTimeAsync(550);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
  });

  it('does not observe reactions during the page entry transition', async () => {
    const { regions, snapshot } = await reactionViewport(false);
    snapshot.flush({ messageIds: ['102', '101'], readThrough: reactionBoundary });
    await fixture.whenStable();
    const region = regions.get('101')!;
    expect(intersections.has(region)).toBe(false);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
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
    useVisibilityClock();
    intersections.get(region)!(1);
    await vi.advanceTimersByTimeAsync(250);
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await vi.advanceTimersByTimeAsync(1);
    fixture.detectChanges();
    intersections.get(region)!(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
    await vi.advanceTimersByTimeAsync(250);
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('keeps the FAB until every target is seen, then acknowledges the snapshot once', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('101'));
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
    expect(component['attention'].canJumpReaction()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
    component['attention']['dismissReaction'](encodeId('102'));
    expect(component['attention'].canJumpReaction()).toBe(false);
    const ack = peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary });
    await component['attention'].jumpToNextReaction();
    peer.expectNone('chats.acknowledgeReactions');
    ack.flush({ unreadReactions: 0 });
    await notificationSettled();
    await component['attention']['enterReactionSession']();
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('does not restore visited targets from later snapshots unless they receive a new reaction', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('101'));
    reactionNotification(encodeId('103'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['103'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('103'), encodeId('102')]);
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: '2026-10-20T00:00:01Z' }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:02Z',
    });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('103'), encodeId('102'), encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('advances an empty reaction delta without restoring viewed targets or dropping pending ones', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('101'));
    // A delayed notification or removal need not produce a new target.
    reactionNotification(encodeId('101'));
    const nextBoundary = '2026-10-20T00:00:01Z';
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: [],
      readThrough: nextBoundary,
    });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
    reactionNotification(encodeId('103'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: nextBoundary }).flush({
      messageIds: ['103'],
      readThrough: '2026-10-20T00:00:02Z',
    });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('103'), encodeId('102')]);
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
    component['attention']['dismissReaction'](encodeId('101'));
    peer.expectNone('chats.acknowledgeReactions');
    const retry = component['attention']['enterReactionSession']();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['102'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await retry;
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('rearms a viewed message returned by a reaction delta even before its notification arrives', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('101'));
    reactionNotification(encodeId('102'));
    const delta = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary });
    component['attention']['dismissReaction'](encodeId('102'));
    // A newer reaction on 101 was committed before this snapshot; its notification is delayed.
    const nextBoundary = '2026-10-20T00:00:01Z';
    delta.flush({ messageIds: ['101'], readThrough: nextBoundary });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
    component['attention']['dismissReaction'](encodeId('101'));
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
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('103'), encodeId('102'), encodeId('101')]);
  });

  it('restores visited reaction targets on reconnect before acknowledging a newer snapshot', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['102', '101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('101'));
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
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
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);

    component['attention']['dismissReaction'](encodeId('102'));
    peer.expectNone('chats.acknowledgeReactions');
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('101')]);
    component['attention']['dismissReaction'](encodeId('101'));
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
    component['attention']['dismissReaction'](encodeId('101'));
    peer.expectNone('chats.acknowledgeReactions');
    const nextBoundary = '2026-10-20T00:00:01Z';
    snapshot.flush({ messageIds: ['102'], readThrough: nextBoundary });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
    component['attention']['dismissReaction'](encodeId('102'));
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
    component['history'].goTo = vi.fn().mockReturnValue(
      new Promise<LoadResult>((resolve) => {
        finish = resolve;
      }),
    );
    const jumping = component['attention'].jumpToNextReaction();
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    finish(LoadResult.Success);
    await jumping;
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('fetches reactions newer than the completed snapshot instead of acknowledging them unseen', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('101'));
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .flush({ unreadReactions: 1 });
    await notificationSettled();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary }).flush({
      messageIds: ['101'],
      readThrough: '2026-10-20T00:00:01Z',
    });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('defers notifications during acknowledgement until only newer targets can be queried', async () => {
    reactionNotification(encodeId('101'));
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id }).flush({
      messageIds: ['101'],
      readThrough: reactionBoundary,
    });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('101'));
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
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('101')]);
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
    component['history'].goTo = jump;
    await component['attention'].jumpToNextReaction();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
    peer.expectNone('chats.acknowledgeReactions');
    jump.mockResolvedValueOnce(LoadResult.Missing).mockResolvedValueOnce(LoadResult.Success);
    await component['attention'].jumpToNextReaction();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102')]);
    peer.expectNone('chats.acknowledgeReactions');
    component['attention']['dismissReaction'](encodeId('102'));
    expect(component['attention'].canJumpReaction()).toBe(false);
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
    component['attention']['dismissReaction'](encodeId('101'));
    peer
      .expect('chats.acknowledgeReactions', { chatId: wireChat.id, readThrough: reactionBoundary })
      .error(RpcErrorCode.Unavailable);
    await notificationSettled();
    expect(component['attention'].canJumpReaction()).toBe(false);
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
    expect(component['attention']['reactionTargets']()).toEqual([]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('acknowledges the previous chat scope when the cached component switches to a thread', async () => {
    reactionNotification(encodeId('101'));
    const snapshot = peer.expect('chats.listUnreadReactions', { chatId: wireChat.id });
    await enterThread();
    peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id }).flush({ unreadReactions: 0 });
    snapshot.flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await settleMetadata();
    expect(component['attention']['reactionTargets']()).toEqual([]);
    component.ionViewDidEnter();
    peer.expect('chats.listUnreadReactions', { chatId: wireChat.id, threadId: '100' }).flush({
      messageIds: ['102'],
      readThrough: reactionBoundary,
    });
    peer.expect('chats.listMentions', { chatId: wireChat.id, threadId: '100' }).flush({ messageIds: [] });
    await notificationSettled();
    component['attention']['dismissReaction'](encodeId('102'));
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

    expect(component['attention']['mentionJumpIds']()).toEqual(ids);
    expect(component['attention'].canJumpMention()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('shares lifecycle requests and keeps mention targets through healthy foreground restores', async () => {
    const first = component['attention']['enterMentionSession']();
    const second = component['attention']['enterMentionSession']();
    expect(second).toBe(first);
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: ['201'] });
    await first;
    await component['attention']['enterMentionSession']();
    vi.spyOn(TestBed.inject(ChatStore), 'cachedUnreadReactions').mockReturnValue(0);
    component['visibilityChanged']();
    await notificationSettled();
    peer.expectNone('chats.listMentions');
    expect(component['attention']['mentionJumpIds']()).toEqual([encodeId('201')]);
  });

  it('skips a confirmed zero but reads unknown counts, cancelling the query when the page leaves', async () => {
    const known = vi.spyOn(TestBed.inject(ChatStore), 'cachedUnreadMentions').mockReturnValue(0);
    await component['attention']['enterMentionSession']();
    peer.expectNone('chats.listMentions');
    component['attention'].resetMentionSession();
    known.mockReturnValue(undefined);
    const reading = component['attention']['enterMentionSession']();
    const request = peer.expect('chats.listMentions', { chatId: wireChat.id });
    component['leave'](true);
    request.flush({ messageIds: ['201'] });
    await reading;
    expect(component['attention']['mentionJumpIds']()).toEqual([]);
  });

  it('removes withdrawn mention targets before jumping and ignores them in delayed snapshots', async () => {
    const reading = component['attention']['enterMentionSession']();
    const request = peer.expect('chats.listMentions', { chatId: wireChat.id });
    events.next({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [encodeId('201'), encodeId('202')] },
    });
    request.flush({ messageIds: ['203', '202', '201'] });
    await reading;
    expect(component['attention']['mentionJumpIds']()).toEqual([encodeId('203')]);
    const jump = vi.fn().mockResolvedValue(LoadResult.Success);
    component['history'].goTo = jump;
    await component['attention'].jumpToNextMention();
    expect(jump).toHaveBeenCalledOnce();
    expect(component['attention']['mentionJumpIds']()).toEqual([]);
  });

  it('refreshes mention IDs on a mention notification while the conversation is active', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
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
    await vi.advanceTimersByTimeAsync(100);
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: [decodeId(testMessage.id)] });
    await Promise.resolve();
    await Promise.resolve();

    expect(component['attention']['mentionJumpIds']()).toEqual([testMessage.id]);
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

    expect(component['attention']['reactionTargets']()).toEqual([testMessage.id]);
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
    component['attention']['applyReactionSnapshot']([encodeId('101')]);
    const changes = TestBed.inject(ChatStore) as unknown as {
      changes: { next: (change: object) => void };
    };
    changes.changes.next({ kind: ChatChangeKind.Read, chatId: testChat.id, readThrough: encodeId('300') });
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('101')]);
    snapshot.flush({ messageIds: ['101', '102'], readThrough: reactionBoundary });
    await notificationSettled();
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
    expect(component['attention'].canJumpReaction()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('preserves unvisited reaction targets when another notification arrives', async () => {
    reactionNotification(encodeId('101'));
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id })
      .flush({ messageIds: ['101'], readThrough: reactionBoundary });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    reactionNotification(encodeId('102'));
    peer
      .expect('chats.listUnreadReactions', { chatId: wireChat.id, after: reactionBoundary })
      .flush({ messageIds: ['102'], readThrough: '2026-10-20T00:00:01Z' });
    await notificationSettled();
    peer.expectNone('chats.acknowledgeReactions');
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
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
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('101')]);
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
    expect(component['attention']['reactionTargets']()).toEqual([encodeId('102'), encodeId('101')]);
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
    expect(component['attention'].reactionRemaining()).toBe(1);
    expect(component['attention'].mentionRemaining()).toBe(1);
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
    (await peer.expectAsync('pins.listForThread', { chatId: wireChat.id, threadRootId: wireMessage.id })).flush({
      pins: [],
    });
    expect(component['attention'].reactionRemaining()).toBe(1);
  });

  it('coalesces mention notifications during a fetch and retains their targets', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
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
    await vi.advanceTimersByTimeAsync(100);
    const first = peer.expect('chats.listMentions', { chatId: wireChat.id });
    notify();
    first.flush({ messageIds: ['101'] });
    await vi.advanceTimersByTimeAsync(100);
    peer.expect('chats.listMentions', { chatId: wireChat.id }).flush({ messageIds: ['102', '101'] });
    await vi.advanceTimersByTimeAsync(100);
    expect(component['attention']['mentionJumpIds']()).toEqual([encodeId('102'), encodeId('101')]);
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
      await component['scroll'].trackScroll();
      vi.advanceTimersByTime(1000);
      expect(vi.mocked(markRead).mock.calls).toEqual([[testChat.id, encodeId('101')]]);
      hidden.mockReturnValue(true);
      await component['scroll'].trackScroll();
      hidden.mockReturnValue(false);
      component.ionViewDidLeave();
      await component['scroll'].trackScroll();
      expect(markRead).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
    expect(component['conversation'].items()).toEqual([]);
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(0);
    expect(component['timeline'].rows()).toEqual([]);
    await settleMetadata();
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
      const opening = component['history'].goTo(target);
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
      expect(component['positioning'].viewportConfirmed()).toBe(true);
    } finally {
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('ignores a recovered message response after leaving and does not retry the old conversation', async () => {
    component['conversation'].reset(testChat.id);
    const opening = component['history'].goTo({ type: ConversationTargetKind.Latest });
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
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(true);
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
    expect(component['thread']['subscription']()).toEqual({ subscribed: true, archived: false });
    expect(loadSubscription).toHaveBeenCalledWith(testChat.id, encodeId('100'));
    expect(TestBed.inject(ChatStore).getReadState).not.toHaveBeenCalled();
  });

  it('retries a failed page without reloading the resume position', async () => {
    let loading = component['history'].loadPage(PageDirection.Older);
    await Promise.resolve();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id })
      .error(RpcErrorCode.Unavailable, 'Unavailable');
    await loading;
    expect(component['conversation'].error()).toBe(ConversationError.Page);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('更早的消息加载失败');
    expect(fixture.nativeElement.querySelector('app-load-error app-diagnostics-actions')).not.toBeNull();
    showDiagnosticsOnError.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error app-diagnostics-actions')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('更早的消息加载失败');
    showDiagnosticsOnError.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error app-diagnostics-actions')).not.toBeNull();
    const error = fixture.nativeElement.querySelector('app-load-error');
    const message = fixture.nativeElement.querySelector('app-message');
    expect(error.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // A scroll at the opposite end has nothing to load and must not replace the failed action.
    await component['history'].loadPage(PageDirection.Newer);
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
    component['editor'].draft.set('主会话草稿');
    await enterThread();
    await settleMetadata();
    expect(component.threadId()).toBe(encodeId('100'));
    expect(TestBed.inject(DraftStore).get(testChat.id)?.text).toBe('主会话草稿');
    expect(TestBed.inject(DraftStore).get(testChat.id, encodeId('100'))).toBeUndefined();
    expect(component['editor'].draft()).toBe('');
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('102'));
    expect(fixture.nativeElement.querySelector('.conversation-name').textContent.trim()).toBe('测试消息');
    expect(component['showBackToChat']()).toBe(true);
    component['editor'].draft.set('话题草稿');
    await enterThread('99', {});
    await settleMetadata();
    expect(component['editor'].draft()).toBe('');
    expect(component['timeline'].entryReadId()).toBe(encodeId('99'));
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('101'));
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
    await component['scroll'].trackScroll();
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
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
    expect(component['timeline'].entryReadId()).toBe(rootId);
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
      const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
    expect(component['thread'].threadRoot()?.message).toBe('话题标题');
    expect(component['editor'].replyTo()).toMatchObject({ id: rootId, message: '话题标题' });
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
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
    peer.expectNone('messages.list');
    flushRead(await threadRead(), '100', 1, '2');
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, around: '100', threadId: '100' })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '100' }],
    });
    await opening;
    row.flush({ threads: [{ ...thread, replyCount: 1, unreadCount: 1, lastReadMessageId: '101' }] });
    expect(component['timeline'].entryReadId()).toBe(rootId);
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
        { ...wireMessage, id: '101', clientGeneratedId: 'reply-101', replyRootId: '100', sender: otherSender },
      ],
    });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['timeline'].entryReadId()).toBe(encodeId('100'));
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
        { ...wireMessage, id: '101', clientGeneratedId: 'reply-101', replyRootId: '100', sender: otherSender },
        { ...wireMessage, id: '102', clientGeneratedId: 'reply-102', replyRootId: '100', sender: otherSender },
      ],
    });
    await settleMetadata();
    await fixture.whenStable();
    expect(readState).toHaveBeenLastCalledWith(testChat.id, encodeId('100'));
    expect(component['timeline'].entryReadId()).toBe(encodeId('101'));
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('102'));
  });

  it('publishes accepted topic replies without turning the sender’s own message into an unread divider', async () => {
    await enterThread('100', { lastReadMessageId: '102' });
    await settleMetadata();
    expect(component['timeline'].firstUnreadId()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
    const accept = vi.spyOn(TestBed.inject(Connection), 'accept');
    component['editor'].draft.set('话题消息');
    const sending = component['editor'].sendMessage();
    const request = peer.expect(
      'messages.sendInThread',
      (params) => params['chatId'] === wireChat.id && params['threadId'] === '100' && params['message'] === '话题消息',
    );
    expect(request.params!['message']).toBe('话题消息');
    expect(component['editor'].draft()).toBe('');
    expect(component['timeline'].rows().at(-1)?.outgoing?.threadId).toBe(encodeId('100'));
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
    expect(component['editor'].draft()).toBe('');
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ id: encodeId('103'), replyRootId: encodeId('100') }));
    expect(component['timeline'].firstUnreadId()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
  });

  it('uses the inbox subscription as the only state for following, archiving and restoring a topic', async () => {
    await enterThread();
    await settleMetadata();
    const inbox = TestBed.inject(ChatStore);
    await component['thread'].updateThread();
    expect(inbox.subscribeThread).toHaveBeenCalledWith(testChat.id, encodeId('100'));
    expect(component['thread']['subscription']()).toEqual({ subscribed: false, archived: false });
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: false }));
    expect(component['thread']['subscription']()).toEqual({ subscribed: true, archived: false });
    await component['thread'].updateThread();
    expect(inbox.setThreadArchived).toHaveBeenLastCalledWith(testChat.id, encodeId('100'), true);
    expect(component['thread']['subscription']()).toEqual({ subscribed: true, archived: false });
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: true }));
    expect(component['thread']['subscription']()).toEqual({ subscribed: true, archived: true });
    await component['thread'].updateThread();
    expect(inbox.setThreadArchived).toHaveBeenLastCalledWith(testChat.id, encodeId('100'), false);
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: false }));
    expect(component['thread']['subscription']()).toEqual({ subscribed: true, archived: false });
  });

  it('keeps a new topic draft when an earlier topic send finishes after navigation', async () => {
    await enterThread();
    await settleMetadata();
    component['editor'].draft.set('第一话题消息');
    const sending = component['editor'].sendMessage();
    const request = peer.expect(
      'messages.sendInThread',
      (params) => params['chatId'] === wireChat.id && params['threadId'] === '100',
    );
    const item = component['outbox'].items()[0];
    expect(component['editor'].draft()).toBe('');
    await enterThread('99');
    await settleMetadata();
    expect(component['outbox'].items()).toContain(item);
    expect(component['timeline'].rows().some((row) => row.outgoing === item)).toBe(false);
    component['editor'].draft.set('另一个话题草稿');
    request.flush({
      ...wireMessage,
      id: '103',
      replyRootId: '100',
      clientGeneratedId: request.params!['clientGeneratedId'],
      message: request.params!['message'],
    });
    await sending;
    expect(component['editor'].draft()).toBe('另一个话题草稿');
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
    expect(component['thread']['subscription']()).toBeUndefined();
    expect(component['thread'].threadAction()).toMatchObject({ label: 'conversation.actions.subscribeThread' });
    const inbox = TestBed.inject(ChatStore);
    const loading = deferred<void>();
    vi.mocked(inbox.loadSubscription).mockImplementationOnce(() => {
      subscriptions.set(new Map([[encodeId('100'), { subscribed: true, archived: false }]]));
      return loading.promise;
    });
    const updating = component['thread'].updateThread();
    expect(component['thread'].threadUpdating()).toBe(true);
    loading.resolve();
    await updating;
    // The thread turned out to be subscribed, so the tap that read 订阅 does not archive it.
    expect(inbox.subscribeThread).not.toHaveBeenCalled();
    expect(inbox.setThreadArchived).not.toHaveBeenCalled();
    expect(component['thread'].threadUpdating()).toBe(false);
  });

  it('keeps live chat metadata independent of filtered chat and thread lists', async () => {
    const chatInfo = TestBed.inject(ChatStore);
    chatInfo.remember([{ ...testChat, name: '话题所属群' }]);
    vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue(undefined);
    await enterThread();
    await settleMetadata();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('测试消息');
    subscriptions.update((statuses) => new Map(statuses).set(encodeId('100'), { subscribed: true, archived: true }));
    await component['thread'].updateThread();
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
    expect(component['thread']['subscription']()).toBeUndefined();
  });

  it('keeps shared chat state when leaving while releasing the page message window', async () => {
    const sharedPins = component['pinBar'].pins();
    component.ionViewDidLeave();
    expect(component['conversation'].items()).toEqual([]);
    expect(TestBed.inject(ChatStore).get(testChat.id)?.name).toBe(testChat.name);
    await reenter();
    expect(component['pinBar'].pins()).toBe(sharedPins);
  });

  it('does not report a subscription failure from an earlier visit to the same topic', async () => {
    await enterThread();
    await settleMetadata();
    const pending = deferred<void>();
    vi.mocked(TestBed.inject(ChatStore).loadSubscription).mockReturnValueOnce(pending.promise);
    const loading = component['thread'].loadSubscription();
    component.ionViewDidLeave();
    await reenter();
    await settleMetadata();
    pending.reject(new Error('Previous visit failed'));
    await loading;
    expect(component['thread'].threadError()).toBeUndefined();
  });

  it('keeps a new topic action busy when a previous visit’s action finishes', async () => {
    await enterThread();
    await settleMetadata();
    const oldAction = deferred<void>();
    const newAction = deferred<void>();
    vi.mocked(TestBed.inject(ChatStore).subscribeThread)
      .mockReturnValueOnce(oldAction.promise)
      .mockReturnValueOnce(newAction.promise);
    const oldUpdating = component['thread'].updateThread();
    component.ionViewDidLeave();
    await reenter();
    await settleMetadata();
    expect(component['thread'].threadUpdating()).toBe(false);
    const newUpdating = component['thread'].updateThread();
    oldAction.reject(new Error('Previous action failed'));
    await oldUpdating;
    expect(component['thread'].threadUpdating()).toBe(true);
    expect(component['thread'].threadError()).toBeUndefined();
    newAction.reject(new Error('Current action failed'));
    await newUpdating;
    expect(component['thread'].threadUpdating()).toBe(false);
    expect(component['thread'].threadError()).toBe(ThreadError.Update);
  });

  it('refreshes selected messages only within the replacement window before forwarding', async () => {
    const selection = component['selection'];
    const removed = { ...testMessage, id: encodeId('9007199254741101'), clientGeneratedId: 'removed' };
    const older = { ...testMessage, id: encodeId('90'), clientGeneratedId: 'older' };
    const updated = { ...testMessage, isEdited: true, message: '更新后' };
    selection.beginSelection(older);
    selection.toggleSelection(testMessage);
    selection.toggleSelection(removed);
    const { reset, receivePage } = mockWindowSync();
    reset();
    const request = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId: 1, max: 50 });
    receivePage(1, [updated], { olderCursor: updated.id });
    request.flush({});
    await renderHistory();
    selection.forwardSelection();
    expect(selection.forwardSources()).toEqual([older, updated]);
  });

  it('updates the timeline and composer quote together on remote edits and recall', () => {
    component['editor'].startReply(testMessage);
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, message: '更新后的正文', isEdited: true },
    });
    expect(component['conversation'].items()[0].message).toBe('更新后的正文');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.reply-description').textContent).toContain('更新后的正文');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    expect(component['conversation'].items()[0].isDeleted).toBe(true);
    fixture.detectChanges();
    expect(component['timeline'].rows()).toEqual([]);
    expect(fixture.nativeElement.querySelector('app-message, .message-date')).toBeNull();
    expect(fixture.nativeElement.querySelector('.message-list').textContent).not.toContain('消息已删除');
  });

  it.each(['removed', 'updated', 'outside window', 'retried'])(
    'refreshes the draft quote after its message sync checkpoint expires (%s)',
    async (result) => {
      if (result === 'retried') {
        const paging = component['history'].loadPage(PageDirection.Older);
        (await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id })).flush({
          chatSettings: { showMembershipMessages: true },
          messages: [{ ...wireMessage, id: '100', clientGeneratedId: 'older' }],
          olderCursor: '100',
        });
        await paging;
        expect(component['conversation'].items()).toHaveLength(2);
      }
      component['editor'].startReply(testMessage);
      component['editor'].updateDraft('要保留的草稿');
      const { reset, receivePage } = mockWindowSync();
      reset();
      let requestId = 1;
      let replacement = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId, max: 50 });
      if (result === 'retried') {
        replacement.error(RpcErrorCode.Unavailable);
        await vi.waitFor(() => expect(component['conversation'].error()).toBe(ConversationError.Open));
        expect(component['editor'].replyTo()?.message).toBe(testMessage.message);
        component['history'].retry();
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
      expect(component['editor'].draft()).toBe('要保留的草稿');
      expect(component['editor'].replyTo()?.id).toBe(testMessage.id);
      expect(fixture.nativeElement.querySelector('.reply-context').textContent).toContain(
        result === 'updated' ? '更新后的原文' : '消息已删除',
      );
      peer.expectNone('messages.get');
    },
  );

  it.each(['pending', 'completed', 'before reset'])(
    'reuses only a current draft quote lookup outside the replacement window (%s)',
    async (lookupState) => {
      component['editor'].startReply(testMessage);
      component['editor'].updateDraft('要保留的草稿');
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
      expect(component['editor'].replyTo()).toMatchObject({ id: testMessage.id, message: quote.message });
      expect(component['editor'].draft()).toBe('要保留的草稿');
    },
  );

  it('removes a recalled thread root from the selection and keeps the remaining batch actionable', () => {
    component['selection'].beginSelection(testMessage);
    const remaining = { ...testMessage, id: encodeId('9007199254741101'), clientGeneratedId: 'another' };
    component['selection'].toggleSelection(remaining);
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, isDeleted: true, message: undefined, threadInfo: { replyCount: 1 } },
    });
    expect([...component['selection'].selectedMessages().values()]).toEqual([remaining]);
    expect(component['selection'].canRecallSelection()).toBe(true);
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
      component['timeline']
        .rows()
        .map(({ message, first, last, dateBreak }) => ({ id: message.id, first, last, dateBreak })),
    ).toEqual([
      { id: encodeId('9007199254741000'), first: true, last: false, dateBreak: true },
      { id: testMessage.id, first: false, last: true, dateBreak: false },
    ]);
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(2);
    expect(fixture.nativeElement.querySelectorAll('.message-date')).toHaveLength(1);
    expect(component['conversation'].page()?.olderCursor).toBeUndefined();
  });

  it('skips own messages when finding the unread divider, including after a recall', async () => {
    component['timeline'].entryBoundary.set(encodeId('9007199254741000'));
    expect(component['timeline'].firstUnreadId()).toBeUndefined();
    const first = {
      ...testMessage,
      id: encodeId('9007199254741004'),
      clientGeneratedId: 'first-unread',
      sender: otherSender,
    };
    incoming.next(first);
    incoming.next({ ...testMessage, id: encodeId('9007199254741005'), clientGeneratedId: 'own-reply' });
    expect(component['timeline'].firstUnreadId()).toBe(first.id);
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...first, isDeleted: true } });
    await fixture.whenStable();
    expect(component['timeline'].firstUnreadId()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.unread-separator')).toBeNull();
    const second = { ...first, id: encodeId('9007199254741006'), clientGeneratedId: 'second-unread' };
    const third = { ...first, id: encodeId('9007199254741007'), clientGeneratedId: 'third-unread' };
    incoming.next(second);
    incoming.next(third);
    expect(component['timeline'].firstUnreadId()).toBe(second.id);
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...second, isDeleted: true } });
    expect(component['timeline'].firstUnreadId()).toBe(third.id);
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
    component['timeline'].entryBoundary.set(encodeId('9007199254741003'));
    expect(component['timeline'].firstUnreadId()).toBe(root.id);
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...root, isDeleted: true, message: undefined, mentions: [], attachments: [], reactions: [] },
    });
    fixture.detectChanges();
    expect(component['timeline'].rows().map((row) => row.message.id)).toEqual([testMessage.id, root.id]);
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('.message-list').textContent).toContain('消息已删除');
    expect(fixture.nativeElement.querySelectorAll('.thread-entry')).toHaveLength(1);
    // A tombstone is row content, not a read boundary.
    expect(component['timeline'].firstUnreadId()).toBeUndefined();
  });

  it.each(['before acknowledgement', 'live', 'recovery'])(
    'protects an edit opened before the recalled message got its ID (%s)',
    async (source) => {
      const editor = component['editor'];
      editor.updateDraft('待发消息');
      const sending = editor.sendMessage();
      const item = TestBed.inject(MessageOutbox).items()[0];
      const create = peer.expect('messages.send');
      await editor.startEdit(item);
      fixture.detectChanges();
      editor.updateDraft('保留我的修改');
      if (source === 'before acknowledgement') {
        const deleted = {
          ...testMessage,
          id: encodeId('9007199254741005'),
          clientGeneratedId: item.clientGeneratedId,
          isDeleted: true,
          message: undefined,
        };
        vi.spyOn(TestBed.inject(Connection), 'redactKnownRecalls').mockImplementation((message) =>
          message.id === deleted.id ? deleted : message,
        );
        events.next({ type: ServerWsMessageType.messageDeleted, payload: deleted });
      }
      create.flush({
        ...wireMessage,
        id: '9007199254741005',
        clientGeneratedId: item.clientGeneratedId,
        message: '待发消息',
      });
      await sending;
      await fixture.whenStable();
      if (source === 'before acknowledgement') {
        expect(item.confirmed()?.isDeleted).toBe(true);
      } else {
        expect(item.disposed).toBe(true);
        expect(editor.editRecalled()).toBe(false);
      }

      if (source === 'live') {
        events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...item.confirmed()!, isDeleted: true } });
      } else if (source === 'recovery') {
        const { reset, receivePage } = mockWindowSync();
        reset();
        const request = await peer.expectAsync('messageSync.page', { chatId: wireChat.id, requestId: 1, max: 50 });
        receivePage(1, [testMessage]);
        request.flush({});
        await renderHistory();
      }
      fixture.detectChanges();
      expect(editor.editRecalled()).toBe(true);
      expect(component['composer']()!.text()).toBe('保留我的修改');
      await editor.sendMessage();
      peer.expectNone('messages.edit');
    },
  );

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
    await component['editor'].startEdit(edit);
    component['editor'].updateDraft('继续修改');

    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...root, isDeleted: true, message: undefined },
    });
    request.error(RpcErrorCode.NotFound);
    await fixture.whenStable();
    fixture.detectChanges();

    expect(edit.cancelled()).toBe(true);
    expect(component['editor'].editRecalled()).toBe(true);
    expect(component['composer']()!.text()).toBe('继续修改');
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
    expect(component['pinBar'].selectedPin()?.message.id).toBe(root.id);
  });

  it('removes a recalled message when the local delete request succeeds', async () => {
    const recalling = component['menu']()!['messageActions'].recall(testMessage);
    peer.expect('messages.delete', { chatId: wireChat.id, messageId: wireMessage.id }).flush(null);
    await recalling;
    fixture.detectChanges();
    expect(component['timeline'].rows()).toEqual([]);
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

  it('shares the authorized conversation receipt with the cached list preview', async () => {
    const chats = TestBed.inject(ChatStore);
    const dm = { ...testChat, kind: GroupKind.dm };
    chats.acceptChats([dm], chats.snapshot());
    const oldListVersion = chats.snapshot();
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(true);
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
    expect(component['receipts']['readReceiptId']()).toBe(testMessage.id);
    expect(fixture.debugElement.query(By.directive(Message)).componentInstance.read()).toBe(true);

    events.next({ type: ServerWsMessageType.readReceiptChanged, payload: { chatId: testChat.id } });
    expect(component['receipts']['readReceiptId']()).toBe(testMessage.id);
    const ordinary = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
    events.next({
      type: ServerWsMessageType.readReceiptChanged,
      payload: { chatId: testChat.id, privacyChanged: true },
    });
    expect(component['receipts']['readReceiptId']()).toBeUndefined();
    const privacy = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
    ordinary.flush({ lastReadMessageId: wireMessage.id });
    privacy.flush({});
    await fixture.whenStable();
    expect(component['receipts']['readReceiptId']()).toBeUndefined();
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
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(true);
    peerRead(encodeId('1'), '9007199254740992');
    initial.flush({});
    await fixture.whenStable();
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(true);
    peer.expectNone('chats.getReadReceipt');

    chats.invalidateReadReceiptPrivacy();
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(false);
    peerRead(testMessage.id, '9007199254740993');
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    await fixture.whenStable();
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(false);
    peer.expectNone('chats.getReadReceipt');
  });

  it('keeps a covered topic through return navigation and releases its completed action', async () => {
    await enterThread();
    await settleMetadata();
    const pending = deferred<void>();
    vi.mocked(TestBed.inject(ChatStore).subscribeThread).mockReturnValueOnce(pending.promise);
    const updating = component['thread'].updateThread();
    const router = TestBed.inject(Router);
    const destination = new ActivatedRouteSnapshot();
    destination.data = { preserveConversation: true };
    vi.spyOn(router.routerState.snapshot.root, 'firstChild', 'get').mockReturnValue(destination);
    const page = component['conversation'].page();
    const reset = vi.spyOn(component['composer']()!, 'reset');
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    pending.resolve();
    await updating;
    expect(component['thread'].threadUpdating()).toBe(false);
    destination.data = {};
    const path = `/chats/chat/${wireChat.id}/thread/100`;
    vi.mocked(router.isActive).mockImplementation((tree) => tree.toString() === path);
    (router.events as Subject<NavigationEnd>).next(new NavigationEnd(1, path, path));
    expect(component['conversation'].page()).toBe(page);
    expect(reset).not.toHaveBeenCalled();
  });

  it('retains conversation nodes, drafts and composer uploads when a record page covers it', () => {
    const destination = new ActivatedRouteSnapshot();
    destination.data = { preserveConversation: true };
    vi.spyOn(TestBed.inject(Router).routerState.snapshot.root, 'firstChild', 'get').mockReturnValue(destination);
    const node = fixture.nativeElement.querySelector('app-message');
    const page = component['conversation'].page();
    component['editor'].draft.set('unfinished draft');
    const reset = vi.spyOn(component['composer']()!, 'reset');
    component.ionViewDidLeave();
    expect(component['conversation'].page()).toBe(page);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(node);
    expect(component['editor'].draft()).toBe('unfinished draft');
    expect(reset).not.toHaveBeenCalled();
  });

  it('retains DM read checks while covered and applies local privacy saves without a WebSocket echo', async () => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
    await fixture.whenStable();
    component['scope'].active.set(false);
    fixture.detectChanges();
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(true);
    TestBed.inject(ChatStore).invalidateReadReceiptPrivacy();
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(false);
    peer.expectNone('chats.getReadReceipt');
    component['scope'].active.set(true);
    fixture.detectChanges();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    await fixture.whenStable();
    expect(component['receipts'].isReadByPeer(testMessage)).toBe(false);
  });

  it('ignores own and unrelated receipt scopes and shares lifecycle requests', async () => {
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    fixture.detectChanges();
    component['receipts'].invalidateReadReceipt();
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
    expect(
      component['receipts'].isReadByPeer({ ...testMessage, id: encodeId('101'), replyRootId: encodeId('100') }),
    ).toBe(true);
    expect(component['receipts'].isReadByPeer({ ...testMessage, id: encodeId('100') })).toBe(false);
    expect(
      component['receipts'].isReadByPeer({ ...testMessage, id: encodeId('101'), replyRootId: encodeId('99') }),
    ).toBe(false);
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
    expect(component['receipts'].isReadByPeer({ ...testMessage, id: encodeId('100') })).toBe(true);
    expect(chats.chat(testChat.id).peerLastReadMessageId).toBe(encodeId('100'));
    expect(chats.thread(encodeId('100'))?.peerLastReadMessageId).toBe(encodeId('102'));
  });
});
