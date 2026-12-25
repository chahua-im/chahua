import { Location } from '@angular/common';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { IonContent } from '@ionic/angular';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { RpcErrorCode } from '../../api/rpc-error';
import { PanelNavigation } from '../../navigation/panel-navigation';
import {
  GroupKind,
  GroupRole,
  LinkPreviewStatus,
  MessageSyncResetReason,
  MessageType,
  ServerWsMessageType,
  SystemMessageKind,
  type MessageResponse,
  type ServerWsMessage,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { ChatStore } from '../../chats/chat-store';
import { ForwardPicker } from '../../messages/forward-picker/forward-picker';
import { MessageAction } from '../../messages/message-menu/message-menu';
import { MessageNotice } from '../../messages/message-notice';
import { MessageSync } from '../../messages/message-sync';
import { Message } from '../../messages/message/message';
import { scrollActivity } from '../../scrolling/scroll-activity';
import { SessionStore } from '../../session/session-store';
import { Preferences } from '../../settings/preferences';
import { AccountStorage, AccountStore } from '../../storage/account-storage';
import {
  ConversationNavigation,
  ConversationTargetKind,
  MessageNavigation,
  redirectLegacyMessage,
} from '../conversation-navigation';
import { ConversationError, LoadResult, PageDirection } from '../conversation-store';
import { ConversationPage } from './conversation.page';
import { GroupStatus } from './group-status';
import { ConversationScope } from './scope';
import { setupConversationPage, otherSender, deferred, notificationSettled } from './page.testing';

describe('ConversationPage viewport', () => {
  let component: ConversationPage;
  let fixture: ComponentFixture<ConversationPage>;
  let peer: RpcTestPeer;
  let incoming: Subject<MessageResponse>;
  let events: Subject<ServerWsMessage>;
  let realtime: ReturnType<typeof mockRealtime>;
  let resync: Subject<ResyncReason | void>;
  let scroll: HTMLElement;
  let resizes: Map<Element, () => void>;

  const {
    current,
    avatars,
    membershipMessages,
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
    enterThread,
    reenter,
    pinMessage,
  } = setupConversationPage();
  beforeEach(() => {
    ({ component, fixture, peer, incoming, events, realtime, resync, scroll, resizes } = current());
  });

  it('encodes route IDs and prepends older messages in chronological order', async () => {
    fixture.detectChanges();
    expect(component.id()).toBe(testChat.id);
    expect(fixture.nativeElement.querySelector('app-message').getAttribute('data-message-id')).toBe(wireMessage.id);
    const loading = component['history'].loadPage(PageDirection.Older);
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
    const loading = component['history'].loadPage(PageDirection.Older);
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
    await component['history'].onScroll();
    await Promise.resolve();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '100' }] });
    await fixture.whenStable();
    expect(component['conversation'].items()).toHaveLength(2);
  });

  it('folds independent chat-area controls and opens the list from the counter without cycling', () => {
    const discovery = component['groupStatus'].discovery;
    const root: HTMLElement = fixture.nativeElement;
    const bars = root.querySelector(':scope > ion-header > .conversation-bars')!;
    expect(bars.querySelector('app-voice-bar')).not.toBeNull();
    const now = Date.now();
    pinMessage('201');
    const activity = {
      lastReplyAt: new Date(now).toISOString(),
      activeUntil: new Date(now + 15000).toISOString(),
      warmUntil: new Date(now + 5000).toISOString(),
    };
    discovery['update']([{ activity, threadRootId: testMessage.id, rootPreview: null, replyCount: 7 }]);
    fixture.detectChanges();
    expect(bars.querySelector('.group-status .active-bar')).not.toBeNull();
    expect(bars.querySelector('.group-status .pinned-bar')).not.toBeNull();
    const link = fixture.debugElement.query(By.css('.active-bar .status-list')).injector.get(RouterLink).urlTree!;
    expect(TestBed.inject(Router).serializeUrl(link)).toBe(`/chats/chat/${wireChat.id}/active-threads`);
    expect(root.querySelector('.active-bar')?.textContent).toContain('1/1');
    expect(root.querySelector('.active-preview')?.textContent).toContain('消息已删除');
    const navigate = vi.spyOn(component['thread'], 'openThread').mockImplementation(() => {});
    root.querySelector<HTMLButtonElement>('.active-preview')!.click();
    expect(navigate).toHaveBeenCalledWith(testMessage.id);
    discovery.failed.set(true);
    fixture.detectChanges();
    expect(root.querySelectorAll('.collapse-threads')).toHaveLength(1);
    expect(root.querySelector('.group-status app-load-error')).not.toBeNull();
    root.querySelector<HTMLButtonElement>('.collapse-threads')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.active-bar')).toBeNull();
    expect(root.querySelector('.group-status app-load-error')).toBeNull();
    expect(root.querySelector('.pinned-bar')).not.toBeNull();
    expect(root.querySelector('ion-content [slot=fixed] .thread-capsule.heated')?.textContent).toContain('1');
    root.querySelector<HTMLButtonElement>('.collapse-pin')!.click();
    fixture.detectChanges();
    expect(root.querySelectorAll('.status-capsules button')).toHaveLength(2);
    expect(root.querySelector('.status-row')).toBeNull();
    discovery.failed.set(false);
    discovery['update']([]);
    fixture.detectChanges();
    expect(root.querySelector('.thread-capsule')).toBeNull();
    discovery['update']([{ activity, threadRootId: testMessage.id, rootPreview: null, replyCount: 7 }]);
    fixture.detectChanges();
    expect(root.querySelector('.active-bar')).toBeNull();
    root.querySelector<HTMLButtonElement>('.thread-capsule')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.active-bar')).not.toBeNull();
    expect(root.querySelector('.pin-capsule')).not.toBeNull();
  });

  it('opens folded pins once for a new pin, even on an older message, without opening topics', async () => {
    const root: HTMLElement = fixture.nativeElement;
    const fold = () => root.querySelector<HTMLButtonElement>('.collapse-pin')!.click();
    const older = { ...testMessage, id: encodeId('100'), message: '刚置顶的历史消息' };
    pinMessage('201');
    component['groupStatus'].toggle('threads');
    await fixture.whenStable();
    fold();
    await fixture.whenStable();
    expect(root.querySelector('.pin-capsule')?.textContent).toContain('1');
    pinMessage('202', older);
    await fixture.whenStable();
    expect(root.querySelector('.pinned-bar')?.textContent).toContain(older.message);
    expect(component['groupStatus'].folded().threads).toBe(true);
    fold();
    pinMessage('202', older);
    await fixture.whenStable();
    expect(root.querySelector('.pin-capsule')?.textContent).toContain('2');
    unpinMessage('202');
    await fixture.whenStable();
    expect(root.querySelector('.pin-capsule')?.textContent).toContain('1');
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    await fixture.whenStable();
    expect(root.querySelector('.pin-capsule')).toBeNull();
    expect(component['groupStatus'].folded().pins).toBe(true);
    pinMessage('203', older);
    await fixture.whenStable();
    expect(root.querySelector('.pinned-bar')?.textContent).toContain(older.message);
    peer.expectNone('pins.list');
  });

  it('keeps reordered pins folded without treating the first pin as a new arrival', async () => {
    pinMessage('201');
    pinMessage('202', { ...testMessage, id: encodeId('101') });
    await fixture.whenStable();
    fixture.nativeElement.querySelector('.collapse-pin').click();
    events.next({
      type: ServerWsMessageType.pinsReordered,
      payload: {
        chatId: testChat.id,
        pinIds: [encodeId('201'), encodeId('202')],
      },
    });
    await fixture.whenStable();
    expect(component['pinBar'].visiblePins()[0].id).toBe(encodeId('201'));
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    expect(fixture.nativeElement.querySelector('.pin-capsule').textContent).toContain('2');
    peer.expectNone('pins.list');
  });

  it('waits for scrolling to settle and ignores a new pin removed in the meantime', async () => {
    const root: HTMLElement = fixture.nativeElement;
    const scrolling = component['positioning'].scrolling;
    pinMessage('201');
    await fixture.whenStable();
    root.querySelector<HTMLButtonElement>('.collapse-pin')!.click();
    scrolling.scrollStart();
    pinMessage('202', { ...testMessage, id: encodeId('101') });
    await fixture.whenStable();
    expect(root.querySelector('.pin-capsule')?.textContent).toContain('2');
    unpinMessage('202');
    scrolling.scrollEnd();
    await fixture.whenStable();
    expect(root.querySelector('.pin-capsule')?.textContent).toContain('1');
    scrolling.scrollStart();
    unpinMessage('201');
    pinMessage('203');
    await fixture.whenStable();
    expect(root.querySelector('.pinned-bar')).toBeNull();
    scrolling.scrollEnd();
    await fixture.whenStable();
    expect(root.querySelector('.pinned-bar')).not.toBeNull();
  });

  it('keeps existing folds on the initial list and reveals only newer pins on refresh', async () => {
    const root: HTMLElement = fixture.nativeElement;
    const storage = TestBed.inject(AccountStorage);
    const key = `groupStatus:${wireChat.id}` as const;
    const pins = component['pinBar'];
    const refresh = async (id: string) => {
      pins.pins().invalidate();
      const loading = pins.loadPins();
      peer.expect('pins.list', { chatId: wireChat.id }).flush({
        pins: [{ id, chatId: wireChat.id, message: wireMessage, pinnedBy: 1, pinnedAt: wireMessage.createdAt }],
      });
      await loading;
      await fixture.whenStable();
    };
    await refresh('201');
    storage.set(AccountStore.Preferences, key, { pins: true, threads: false });
    await fixture.whenStable();
    expect(root.querySelector('.pin-capsule')?.textContent).toContain('1');
    await refresh('201');
    expect(root.querySelector('.pinned-bar')).toBeNull();
    await refresh('202');
    expect(root.querySelector('.pinned-bar')).not.toBeNull();
    expect(storage.read(AccountStore.Preferences, key, null)?.pins).toBe(false);
  });

  it('folds and reopens failed group controls independently without retrying', () => {
    const pins = component['pinBar'];
    const discovery = component['groupStatus'].discovery;
    const loadPins = vi.spyOn(pins, 'loadPins');
    const retryThreads = vi.spyOn(discovery, 'retry');
    pins.loadResult.set(LoadResult.Failed);
    discovery.failed.set(true);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const click = (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      fixture.detectChanges();
    };

    expect(root.querySelectorAll('.group-status app-load-error')).toHaveLength(2);
    click('.collapse-threads');
    expect(root.querySelectorAll('.group-status app-load-error')).toHaveLength(1);
    expect(root.querySelector('.thread-capsule')?.textContent?.trim()).toBe('?');
    click('.collapse-pin');
    expect(root.querySelector('.group-status app-load-error')).toBeNull();
    expect(root.querySelector('.pin-capsule')?.textContent?.trim()).toBe('?');

    click('.pin-capsule');
    click('.thread-capsule');
    expect(root.querySelectorAll('.group-status app-load-error ion-button')).toHaveLength(2);
    expect(loadPins).not.toHaveBeenCalled();
    expect(retryThreads).not.toHaveBeenCalled();
    click('.collapse-pin');
    pinMessage('201');
    fixture.detectChanges();
    expect(root.querySelector('.pinned-bar')).not.toBeNull();
    expect(loadPins).not.toHaveBeenCalled();
  });

  it('opens a pinned topic without cycling and hides the shortcut on an ordinary pin', () => {
    const message = { ...testMessage, threadInfo: { replyCount: 1 } };
    pinMessage('201', message);
    pinMessage('202', { ...testMessage, id: encodeId('9007199254741002'), threadInfo: undefined });
    fixture.detectChanges();
    expect(component['pinBar'].selectedPin()?.id).toBe(encodeId('202'));
    events.next({
      type: ServerWsMessageType.pinsReordered,
      payload: {
        chatId: testChat.id,
        pinIds: [encodeId('201'), encodeId('202')],
      },
    });
    fixture.detectChanges();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const locate = vi.spyOn(component['pinBar'], 'locatePin');
    const button = fixture.nativeElement.querySelector('.pinned-thread') as HTMLElement;
    expect(button).not.toBeNull();
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', decodeId(message.id)]);
    expect(locate).not.toHaveBeenCalled();
    expect(component['pinBar'].selectedPin()?.id).toBe(encodeId('201'));

    unpinMessage('201');
    fixture.detectChanges();
    expect(component['pinBar'].selectedPin()?.id).toBe(encodeId('202'));
    expect(fixture.nativeElement.querySelector('.pinned-thread')).toBeNull();
  });

  it.each([false, true])(
    'uses the FAB for reply navigation and clears it afterwards (failure: %s)',
    async (failure) => {
      const rendering = vi.spyOn(component['history'], 'positionAndRead').mockResolvedValue();
      const target = { ...testMessage, id: encodeId('100') };
      component['editor'].replyTo.set(target);
      component['positioning'].atBottom.set(true);
      fixture.detectChanges();
      const fab: HTMLElement = fixture.nativeElement.querySelector('.down-navigation');
      const preview: HTMLButtonElement = fixture.nativeElement.querySelector('.reply-description');
      const list = fixture.nativeElement.querySelector('.message-list');
      expect(fab.hidden).toBe(true);
      const pending = component['history'].navigateReply(target.id, testMessage.id);
      fixture.detectChanges();
      expect(component['positioning'].viewportConfirmed()).toBe(true);
      expect(fab.hidden).toBe(false);
      expect(fab.querySelector('ion-spinner.action-icon')).not.toBeNull();
      expect(preview.querySelector('ion-spinner')).toBeNull();
      expect(preview.disabled).toBe(true);
      expect(fixture.nativeElement.querySelector('.message-list')).toBe(list);
      await component['history'].navigateReply(target.id);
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
      expect(component['positioning'].viewportConfirmed()).toBe(failure);
      expect(component['positioning'].navigatingReply()).toBe(false);
      if (failure) {
        expect(fab.hidden).toBe(true);
        expect(component['conversation'].items()).toEqual([testMessage]);
      } else {
        expect(component['positioning'].returnMessageIds()).toEqual([testMessage.id]);
        await component['history'].navigateDown();
        peer.expectNone('messages.list');
        Object.defineProperty(component['timeline'].messageElement(target.id)!, 'animate', {
          value: vi.fn(),
          configurable: true,
        });
        rendering.mockRestore();
        await component['history'].positionAndRead();
        fixture.detectChanges();
        expect(preview.disabled).toBe(false);
        expect(component['positioning'].viewportConfirmed()).toBe(true);
        const returning = component['history'].navigateDown();
        await vi.waitFor(() => expect(component['positioning'].navigatingDown()).toBe(true));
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
        expect(component['positioning'].returnMessageIds()).toEqual([]);
      }
    },
  );

  it('keeps the current messages while locating a pin and clears feedback after failure', async () => {
    const older = { ...testMessage, id: encodeId('100') };
    pinMessage('201', older);
    fixture.detectChanges();
    const list = fixture.nativeElement.querySelector('.message-list');
    const pending = component['pinBar'].locatePin();
    fixture.detectChanges();
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('.pinned-preview');
    expect(button.disabled).toBe(true);
    expect(button.querySelector('ion-spinner')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.message-list')).toBe(list);
    expect(component['conversation'].items()).toEqual([testMessage]);
    await component['pinBar'].locatePin();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '100' }).error(RpcErrorCode.Unavailable);
    await pending;
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
    expect(button.querySelector('ion-spinner')).toBeNull();
    expect(component['pinBar'].selectedPin()?.message.id).toBe(older.id);
    expect(fixture.nativeElement.querySelector('.message-list')).toBe(list);
  });

  it.each([
    { control: 'reaction', failure: true },
    { control: 'mention', failure: false },
  ] as const)('keeps $control jump feedback on its FAB until the request settles', async ({ control, failure }) => {
    const rendering = vi.spyOn(component['history'], 'positionAndRead').mockResolvedValue();
    const target = { ...testMessage, id: encodeId('100') };
    pinMessage('201', target);
    component['attention']['applyReactionSnapshot']([target.id]);
    component['attention']['mentionJumpIds'].set([target.id]);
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
        Object.defineProperty(component['timeline'].messageElement(target.id)!, 'animate', {
          value: vi.fn(),
          configurable: true,
        });
        rendering.mockRestore();
        await component['history'].positionAndRead();
        fixture.detectChanges();
      }
      expect(buttons.every((button) => !button.disabled)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays on the mention icon for a cached jump and only waits 150 ms across skipped targets', async () => {
    const rendering = vi.spyOn(component['history'], 'positionAndRead').mockResolvedValue();
    const root: HTMLElement = fixture.nativeElement;
    component['attention']['mentionJumpIds'].set([testMessage.id, encodeId('99'), encodeId('98')]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    try {
      const jumping = component['attention'].jumpToNextMention();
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
      Object.defineProperty(component['timeline'].messageElement(encodeId('99'))!, 'animate', {
        value: vi.fn(),
        configurable: true,
      });
      rendering.mockRestore();
      await component['history'].positionAndRead();

      component['attention']['mentionJumpIds'].set([encodeId('99')]);
      await component['attention'].jumpToNextMention();
      expect(component['attention']['mentionJumpIds']()).toEqual([]);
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
    expect(bar.closest('.group-status')?.previousElementSibling?.tagName).toBe('APP-VOICE-BAR');
    expect(bar.textContent).toContain('较新的置顶');
    const jump = vi.spyOn(component['history'], 'goTo').mockResolvedValue(LoadResult.Success);
    await component['pinBar'].locatePin();
    expect(jump).toHaveBeenCalledWith(
      expect.objectContaining({ type: ConversationTargetKind.Message, messageId: newer.id }),
    );
    expect(component['pinBar'].selectedPin()?.message.id).toBe(testMessage.id);
    await component['pinBar'].locatePin();
    expect(component['pinBar'].selectedPin()?.message.id).toBe(newer.id);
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
      const scrolling = component['positioning'].scrolling;
      const secondEnd = firstEnd === 'touchEnd' ? 'scrollEnd' : 'touchEnd';
      for (const show of [true, false]) {
        scrolling.touchStart();
        scrolling.scrollStart();
        if (show) pinMessage('201');
        else unpinMessage('201');
        await fixture.whenStable();
        expect(component['pinBar'].pins().items()).toHaveLength(show ? 1 : 0);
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
    component['positioning'].scrolling.scrollStart();
    if (shown) unpinMessage('201');
    else pinMessage('201');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBe(bar);
    if (shown) pinMessage('202');
    else unpinMessage('201');
    await fixture.whenStable();
    component['positioning'].scrolling.scrollEnd();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBe(bar);
  });

  it('removes a purged pin preview during scrolling and reloads authorized pins', async () => {
    pinMessage('201');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).not.toBeNull();
    component['positioning'].scrolling.scrollStart();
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
    component['positioning'].scrolling.scrollStart();
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, message: '修改后的置顶内容', isEdited: true },
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBe(bar);
    expect(bar.textContent).toContain('修改后的置顶内容');
  });

  it('discards deferred pin visibility on topic changes and uses current pins on cached reentry', async () => {
    component['positioning'].scrolling.touchStart();
    component['positioning'].scrolling.scrollStart();
    pinMessage('201');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    await enterThread();
    await settleMetadata();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    component['positioning'].scrolling.scrollStart();
    pinMessage('202');
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    component.ionViewDidLeave();
    unpinMessage('202');
    await reenter();
    expect(fixture.nativeElement.querySelector('.pinned-bar')).toBeNull();
    pinMessage('203');
    await fixture.whenStable();
    expect(component['pinBar'].selectedPin()?.id).toBe(encodeId('203'));
  });

  it('uses this topic pin collection and resets the selected preview on entry', async () => {
    pinMessage('201');
    await enterThread();
    const bars = fixture.nativeElement.querySelector(':scope > ion-header > .conversation-bars');
    expect(bars.querySelector('.pinned-bar')).toBeNull();
    peer.expect('pins.listForThread', { chatId: wireChat.id, threadRootId: '100' }).flush({ pins: [] });
    expect(component['pinBar'].selectedPin()).toBeUndefined();
    pinMessage('202');
    await fixture.whenStable();
    expect(bars.querySelector('ion-toolbar.pinned-bar')).not.toBeNull();
    const link = fixture.debugElement.query(By.directive(RouterLink)).injector.get(RouterLink).urlTree!;
    expect(TestBed.inject(Router).serializeUrl(link)).toBe(`/chats/chat/${wireChat.id}/thread/100/pins`);
    await settleMetadata();
  });

  it('keeps the fixed button mounted while scrolling to and from the bottom', async () => {
    await component['history'].positionAndRead();
    await fixture.whenStable();
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 500 },
    });
    scroll.scrollTop = 200;
    await component['history'].onScroll();
    await fixture.whenStable();
    const content: HTMLElement = fixture.nativeElement.querySelector('ion-content');
    const fab: HTMLElement = content.querySelector('ion-fab')!;
    expect(fab).not.toBeNull();
    for (const top of [470, 200, 500]) {
      scroll.scrollTop = top;
      await component['history'].onScroll();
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
      component['scroll'].visibleDate.set(`${day}T00:00:00Z`);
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
    component['positioning'].scrolling.scrollStart();
    await component['scroll'].trackScroll();
    fixture.detectChanges();
    expect(floating.classList.contains('colliding')).toBe(true);
    expect(separator.style.visibility).toBe('visible');
    dateRect.mockReturnValue(new DOMRect(0, -50, 300, 40));
    await component['scroll'].trackScroll();
    fixture.detectChanges();
    expect(floating.classList.contains('colliding')).toBe(false);
    expect(floating.classList.contains('scrolling')).toBe(true);
    expect(separator.style.visibility).toBe('hidden');
    component['positioning'].scrolling.scrollEnd();
    fixture.detectChanges();
    expect(separator.style.visibility).toBe('visible');
  });

  it.each([false, true])('hides the down button until initial positioning (newer page: %s)', async (hasNewer) => {
    const positioning = vi.spyOn(component['history'], 'positionAndRead').mockResolvedValue();
    component['activate'](testChat.id);
    await fixture.whenStable();
    expect(component['history'].showDownButton()).toBe(false);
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
    await component['history'].positionAndRead();
    await fixture.whenStable();
    expect(button.hidden).toBe(!hasNewer);
    Object.defineProperties(scroll, { scrollHeight: { value: 3000 }, clientHeight: { value: 500 } });
    scroll.scrollTop = 1000;
    await component['scroll'].trackScroll();
    await fixture.whenStable();
    expect(button.hidden).toBe(false);
    expect(fixture.nativeElement.querySelector('.down-navigation')).toBe(button);
  });

  it('reads the badge from shared state, keeps its node mounted and hides it with the button', async () => {
    const badge: HTMLElement = fixture.nativeElement.querySelector('.down-navigation ion-badge');
    setRead(999);
    Object.defineProperties(scroll, { scrollHeight: { value: 3000 }, clientHeight: { value: 500 } });
    scroll.scrollTop = 1000;
    await component['scroll'].trackScroll();
    await fixture.whenStable();
    expect(badge.textContent?.trim()).toBe('999');
    expect(badge.style.opacity).toBe('1');
    expect(component['history'].showDownButton()).toBe(true);
    for (const unreadCount of [1000, 1001]) {
      setRead(unreadCount);
      await fixture.whenStable();
      expect(badge.textContent?.trim()).toBe('999+');
    }
    component['composer']()!.voiceActive.set(true);
    expect(component['history'].showDownButton()).toBe(false);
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
      expect(component['positioning'].returnMessageIds()).toEqual([encodeId('300'), encodeId('200')]);
      await component['history'].navigateDown();
      await fixture.whenStable();
      expect(component['positioning'].returnMessageIds()).toEqual([encodeId('300')]);
      await component['history'].navigateDown();
      await fixture.whenStable();
      expect(component['positioning'].returnMessageIds()).toEqual([]);
      await component['history'].navigateDown();
      expect(component['positioning'].navigatingDown()).toBe(false);
      events.next({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...testMessage, id: encodeId('100'), isDeleted: true },
      });
      await fixture.whenStable();
      expect(element.querySelector('[data-message-id="200"] .original-reply')?.tagName).toBe('DIV');
      settlePageRead();
      peer.verify();
      component.ionViewDidLeave();
      expect(component['positioning'].returnMessageIds()).toEqual([]);
    } finally {
      fixture.destroy();
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
  });

  it('retains a failed return for retry and skips a deleted return target', async () => {
    component['positioning'].returnMessageIds.set([encodeId('300')]);
    const returning = component['history'].navigateDown();
    expect(component['positioning'].navigatingDown()).toBe(true);
    expect(component['positioning'].pendingNavigation()).toMatchObject({
      type: ConversationTargetKind.Message,
      messageId: encodeId('300'),
    });
    await component['history'].navigateDown();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '300' }).error(RpcErrorCode.Unavailable);
    await returning;
    expect(component['positioning'].navigatingDown()).toBe(false);
    expect(component['positioning'].returnMessageIds()).toEqual([encodeId('300')]);
    const retrying = component['history'].navigateDown();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, around: '300' })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [{ ...wireMessage, id: '299' }] });
    await retrying;
    expect(component['positioning'].returnMessageIds()).toEqual([]);
    expect(component['conversation'].error()).toBe(ConversationError.Missing);
    await component['history'].navigateDown();
    expect(component['conversation'].error()).toBeUndefined();
    peer.verify();
  });

  it('forgets return points reached by manual scrolling and on leaving the conversation', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    const element: HTMLElement = fixture.nativeElement.querySelector('app-message');
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 20, 300, 100));
    const later = encodeId('9007199254741999');
    component['positioning'].returnMessageIds.set([later, testMessage.id]);
    component.ionViewDidEnter();
    await fixture.whenStable();
    await settleMetadata();
    await component['scroll'].trackScroll();
    expect(component['positioning'].returnMessageIds()).toEqual([later]);
    component.ionViewDidLeave();
    expect(component['positioning'].returnMessageIds()).toEqual([]);
  });

  it('refreshes an offscreen conversation count on incoming messages without jumping down', async () => {
    const data = TestBed.inject(ChatStore);
    vi.mocked(data.getReadState).mockClear();
    component['positioning'].atBottom.set(false);
    incoming.next({
      ...testMessage,
      id: encodeId('9007199254741999'),
      clientGeneratedId: 'incoming-9007199254741999',
    });
    await notificationSettled();
    expect(data.unreadCount(testChat.id)).toBe(1);
    expect(data.getReadState).not.toHaveBeenCalled();
    peer.expectNone('chats.getUnreadStates');
    expect(component['positioning'].position()).toBeUndefined();
  });

  it.each([
    { prependedHeight: 200, hasOlder: true },
    { prependedHeight: 200.9765625, hasOlder: true },
    { prependedHeight: 200.9765625, hasOlder: false },
  ])(
    'preserves the message bottom when prepending $prependedHeight px (has older: $hasOlder)',
    async ({ prependedHeight, hasOlder }) => {
      await component['history'].positionAndRead();
      await fixture.whenStable();
      const message: HTMLElement = fixture.nativeElement.querySelector('app-message');
      expect(component['positioning'].viewportConfirmed()).toBe(true);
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
      const loading = component['history'].loadPage(PageDirection.Older);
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
      expect(component['positioning'].viewportConfirmed()).toBe(true);
      expect(fixture.nativeElement.querySelector('.pagination-control') != null).toBe(hasOlder);
    },
  );

  it('keeps the pagination button and content slots mounted while loading older messages', async () => {
    await component['history'].positionAndRead();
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
    const loading = component['history'].loadPage(PageDirection.Older);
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
    expect(component['pinBar'].pins().items()).toHaveLength(1);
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

  async function scrollIntoConversationHistory() {
    Object.defineProperties(scroll, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 100));
    const originalRow = fixture.nativeElement.querySelector('app-message') as HTMLElement;
    vi.spyOn(originalRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 10, 300, 60));
    component.ionViewDidEnter();
    await fixture.whenStable();
    await settleMetadata();
    scroll.scrollTop = 120;
    await component['scroll'].trackScroll();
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
    await component['history'].positionAndRead();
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
      component['scroll']['noteReadingScroll'](new WheelEvent('wheel'), scroll);
      scroll.scrollTop = 110;
      await component['history'].onScroll();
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
    await component['history'].positionAndRead();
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
    await component['history'].positionAndRead();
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
    await vi.waitFor(() => expect(component['positioning'].pendingNavigation()).toBeUndefined());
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
    component['editor'].updateDraft('群里的草稿');
    component.ionViewWillLeave();
    component.ionViewDidLeave();
    expect(component['scope'].active()).toBe(false);
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(row.querySelector('ion-avatar')).toBe(avatar);
    const reading = vi.mocked(TestBed.inject(ChatStore).markRead);
    reading.mockClear();
    await component['scroll'].trackScroll();
    expect(reading).not.toHaveBeenCalled();

    url.mockReturnValue(parent);
    component.ionViewWillEnter();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
    expect(row.querySelector('ion-avatar')).toBe(avatar);
    expect(component['editor'].draft()).toBe('群里的草稿');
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
    vi.mocked(router.isActive).mockReturnValue(false);
    (router.events as Subject<NavigationEnd>).next(new NavigationEnd(1, '/chats', '/chats'));
    expect(component['conversation'].page()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('app-message')).toBeNull();
  });

  it('retains live messages while older pages load and deduplicates echoed messages', async () => {
    const loading = component['history'].loadPage(PageDirection.Older);
    await Promise.resolve();
    const olderRequest = peer.expect('messages.list', { chatId: wireChat.id, max: 50, before: wireMessage.id });
    const live = { ...testMessage, id: encodeId('9007199254741007'), message: '实时消息' };
    component['positioning'].atBottom.set(false);
    component['positioning'].clearPosition();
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
    expect(component['positioning'].position()).toBeUndefined();
    Object.defineProperty(scroll, 'scrollHeight', { value: 800, configurable: true });
    scroll.scrollTop = 120;
    component['positioning'].atBottom.set(true);
    incoming.next({ ...live, id: encodeId('9007199254741009') });
    await fixture.whenStable();
    await component['history'].positionAndRead();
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
    expect(component['timeline'].rows()).toHaveLength(5);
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
    expect(component['timeline'].rows()).toHaveLength(2);
    expect(component['timeline'].rows().map(({ first, last, dateBreak }) => ({ first, last, dateBreak }))).toEqual([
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
    expect(component['timeline'].rows()).toHaveLength(8);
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
    expect(component['timeline'].rows()).toHaveLength(16);
    settlePageRead();
    peer.verify();
    membershipMessages.set(false);
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    await fixture.whenStable();
    peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
    expect(component['timeline'].rows()).toHaveLength(16);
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

  function progressMessages(first: number, count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ...wireMessage,
      id: String(first + index),
      clientGeneratedId: `progress-${first + index}`,
      sender: otherSender,
    }));
  }

  async function openReadHistory(newerCursor?: string, first = 101) {
    const around = String(first + 2);
    const opening = component['conversation'].open(encodeId(around), false, false);
    peer.expect('messages.list', { chatId: wireChat.id, around, max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      olderCursor: first > 101 ? String(first) : undefined,
      newerCursor,
      messages: progressMessages(first, 4),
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
    component['positioning'].clearPosition();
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
    await component['history'].positionAndRead();
    expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('104')]]);

    viewport.addRow();
    incoming.next({ ...testMessage, sender: otherSender, id: encodeId('105'), clientGeneratedId: 'progress-105' });
    fixture.detectChanges();
    await component['history'].positionAndRead();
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
      await component['history'].positionAndRead();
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
      await component['scroll'].trackScroll(true);
      scroll.scrollTop = 100;
      await component['scroll'].trackScroll(true);
      peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '104' }).flush({
        lastReadMessageId: '104',
        caughtUp: true,
        personalRevision: '4',
      });
      await fixture.whenStable();
    },
  );

  it('updates the down badge and target while scrolling and keeps them stable until the count catches up', async () => {
    await openReadHistory('104');
    readProgressViewport(101, 4, 100, 10);
    const chats = TestBed.inject(ChatStore);
    const write = deferred<void>();
    vi.mocked(chats.markRead).mockReturnValueOnce(write.promise);
    const badge: HTMLElement = fixture.nativeElement.querySelector('.down-navigation ion-badge');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      setRead(6, encodeId('100'));
      await component['history'].positionAndRead();
      fixture.detectChanges();
      expect(badge.textContent?.trim()).toBe('4');
      scroll.scrollTop = 50;
      await component['scroll'].trackScroll(true);
      fixture.detectChanges();
      expect(badge.textContent?.trim()).toBe('3');
      scroll.scrollTop = 0;
      await component['scroll'].trackScroll(true);
      expect(component['reads'].unreadCount()).toBe(3);
      expect(component['reads'].unreadStartId()).toBe(encodeId('104'));
      expect(chats.unreadCount(testChat.id)).toBe(6);
      expect(chats.markRead).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      expect(chats.markRead).toHaveBeenCalledWith(testChat.id, encodeId('103'));
      expect(component['reads'].unreadCount()).toBe(3);
      vi.mocked(chats.cachedReadState).mockReturnValue(undefined);
      setRead(6, encodeId('103'));
      expect(component['reads'].unreadCount()).toBe(3);
      setRead(3, encodeId('103'));
      write.resolve();
      await write.promise;
      expect(component['reads'].unreadCount()).toBe(3);
      setRead(4, encodeId('103'));
      expect(component['reads'].unreadCount()).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([25, 1000])('counts the confirmed tail across a gap with %i unread', async (count) => {
    await openReadHistory('104');
    const viewport = readProgressViewport(101, 4, 100);
    const chats = TestBed.inject(ChatStore);
    component.ionViewDidEnter();
    await settleMetadata();
    setRead(count, encodeId('80'));
    await component['history'].positionAndRead();
    const loading = component['conversation'].load(PageDirection.Newer);
    expect(component['reads'].unreadCount()).toBe(count === 1000 ? 1000 : count - 2);
    peer.expect('messages.list', { chatId: wireChat.id, after: '104', max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        ...progressMessages(105, 1),
        { ...wireMessage, id: '106', clientGeneratedId: 'deleted', isDeleted: true, message: null },
      ],
    });
    await loading;
    viewport.addRow();
    viewport.addRow();
    fixture.detectChanges();
    expect(component['reads'].unreadCount()).toBe(3);
    expect(component['reads'].unreadStartId()).toBe(encodeId('103'));
    scroll.scrollTop = 50;
    await component['scroll'].trackScroll(true);
    expect(component['reads'].unreadCount()).toBe(2);
    scroll.scrollTop = 0;
    await component['scroll'].trackScroll(true);
    expect(component['reads'].unreadCount()).toBe(2);
    expect(chats.unreadCount(testChat.id)).toBe(count);
    expect(chats.markRead).not.toHaveBeenCalled();
  });

  describe('local unread progress after a reply jump', () => {
    beforeEach(() => Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true }));
    afterEach(() => {
      Reflect.deleteProperty(Element.prototype, 'animate');
    });

    async function jump(count: number, height = 100) {
      const first = count === 1000 ? 1101 : 101;
      await openReadHistory(count === 6 ? '104' : undefined, first);
      readProgressViewport(first, 4, height, 110 - height);
      const chats = TestBed.inject(ChatStore);
      const items = component['conversation'].items();
      component.ionViewDidEnter();
      await settleMetadata();
      chats.unreadSync.invalidate({ chatId: testChat.id });
      flushRead(await peer.expectAsync('chats.getUnreadStates'), '100', count, '2');
      await fixture.whenStable();
      await component['history'].positionAndRead();
      const opening = component['history'].navigateReply(encodeId('50'), items[1].id);
      peer.expect('messages.list', { chatId: wireChat.id, around: '50', max: 50 }).flush({
        chatSettings: { showMembershipMessages: true },
        newerCursor: '52',
        messages: progressMessages(49, 4),
      });
      await opening;
      await fixture.whenStable();
      expect(component['reads'].unreadCount()).toBe(count === 6 ? 4 : 2);
      expect(component['reads'].unreadBoundary()).toBe(items[1].id);
      expect(chats.markRead).not.toHaveBeenCalled();
      return items;
    }

    it('keeps a partial count stable while a recalled read row is recalibrated', async () => {
      const [first, second] = await jump(6);
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...first, isDeleted: true } });
      const refresh = await peer.expectAsync('chats.getUnreadStates');
      expect(component['reads'].unreadCount()).toBe(4);
      flushRead(refresh, '100', 5, '3');
      await fixture.whenStable();
      expect(component['reads'].unreadCount()).toBe(4);
      expect(component['reads'].unreadBoundary()).toBe(second.id);
    });

    it.each([4, 6])('falls back to the previous visible row on recall (total %i)', async (count) => {
      const [first, second] = await jump(count);
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...second, isDeleted: true } });
      flushRead(await peer.expectAsync('chats.getUnreadStates'), '100', count - 1, '3');
      await fixture.whenStable();
      expect(component['reads'].unreadCount()).toBe(count - 2);
      expect(component['reads'].unreadBoundary()).toBe(first.id);
      component['reads'].flushReadProgress();
      expect(TestBed.inject(ChatStore).markRead).toHaveBeenCalledExactlyOnceWith(testChat.id, first.id);
    });

    it('does not submit a loaded but unseen row when the only visible row is recalled', async () => {
      const [, second] = await jump(4, 50);
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...second, isDeleted: true } });
      flushRead(await peer.expectAsync('chats.getUnreadStates'), '100', 3, '3');
      await fixture.whenStable();
      component['reads'].flushReadProgress();
      expect(TestBed.inject(ChatStore).markRead).not.toHaveBeenCalled();
      expect(component['reads'].unreadCount()).toBe(3);
    });

    it('releases a partial count after recalibration even when a new arrival offsets the recall', async () => {
      const [first] = await jump(6);
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...first, isDeleted: true } });
      const refresh = await peer.expectAsync('chats.getUnreadStates');
      expect(component['reads'].unreadCount()).toBe(4);
      flushRead(refresh, '100', 6, '3');
      await fixture.whenStable();
      expect(component['reads'].unreadCount()).toBe(5);
    });

    it('applies a batch across the local boundary once and defers to a newer remote read', async () => {
      const [first, second, third, last] = await jump(4);
      events.next({
        type: ServerWsMessageType.messagesBulkDeleted,
        payload: { chatId: testChat.id, messageIds: [second.id, third.id] },
      });
      expect(component['reads'].unreadCount()).toBe(1);
      expect(component['reads'].unreadBoundary()).toBe(first.id);
      flushRead(await peer.expectAsync('chats.getUnreadStates'), '100', 2, '3');
      await fixture.whenStable();
      expect(component['reads'].unreadCount()).toBe(1);
      setRead(0, last.id);
      expect(component['reads'].unreadCount()).toBe(0);
      component['reads'].flushReadProgress();
      expect(TestBed.inject(ChatStore).markRead).not.toHaveBeenCalled();
    });

    it('tracks a detached tail once per event until a reconnect without replay', async () => {
      const [first] = await jump(1000);
      const message = { ...first, id: encodeId('1105'), clientGeneratedId: 'new' };
      incoming.next({ ...message, replyRootId: first.id });
      incoming.next({ ...message, audioPending: true });
      expect(component['reads'].unreadCount()).toBe(2);
      incoming.next(message);
      incoming.next(message);
      expect(component['reads'].unreadCount()).toBe(3);
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...message, isDeleted: true } });
      expect(component['reads'].unreadCount()).toBe(2);
      flushRead(await peer.expectAsync('chats.getUnreadStates'), '100', 1000, '3');
      await fixture.whenStable();
      expect(component['reads'].unreadCount()).toBe(2);

      resync.next(ResyncReason.Connected);
      peer.expect('users.getNotificationSettings').flush(testUser);
      peer.expect('groups.get', { chatId: wireChat.id }).flush(wireChat);
      await settleMetadata();
      await fixture.whenStable();
      setRead(1000, encodeId('100'));
      expect(component['reads'].unreadCount()).toBe(1000);
    });
  });

  it.each([false, true])('keeps the local read through a reply jump (submitted: %s)', async (submitted) => {
    await openReadHistory('104');
    readProgressViewport(101, 4, 100, 10);
    const chats = TestBed.inject(ChatStore);
    const write = deferred<void>();
    vi.mocked(chats.markRead).mockReturnValueOnce(write.promise);
    component.ionViewDidEnter();
    await settleMetadata();
    setRead(6, encodeId('100'));
    await component['history'].positionAndRead();
    expect(component['reads'].unreadCount()).toBe(4);
    if (submitted) component['reads'].flushReadProgress();

    const opening = component['history'].navigateReply(encodeId('50'), encodeId('101'));
    expect(component['reads'].unreadCount()).toBe(4);
    peer.expect('messages.list', { chatId: wireChat.id, around: '50', max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      newerCursor: '52',
      messages: progressMessages(49, 4),
    });
    await opening;
    fixture.detectChanges();
    expect(component['reads'].unreadCount()).toBe(4);
    expect(component['reads'].unreadBoundary()).toBe(encodeId('102'));
    expect(chats.markRead).toHaveBeenCalledTimes(submitted ? 1 : 0);

    setRead(7, encodeId('100'));
    expect(component['reads'].unreadCount()).toBe(5);
    setRead(6, encodeId('101'));
    expect(component['reads'].unreadCount()).toBe(5);
    component.ionViewWillLeave();
    peer.expect('chats.acknowledgeReactions', { chatId: wireChat.id }).flush({ unreadReactions: 0 });
    expect(vi.mocked(chats.markRead).mock.calls).toEqual([[testChat.id, encodeId('102')]]);
    setRead(5, encodeId('102'));
    write.resolve();
    await write.promise;
    expect(component['reads'].unreadCount()).toBe(5);
  });

  it('reports every 100 newly read messages while capped and resumes the normal pause once calibrated', async () => {
    await openReadHistory('104');
    // Keep the full read index but only mount rows near the scroll stops.
    const loading = component['conversation'].load(PageDirection.Newer);
    peer.expect('messages.list', { chatId: wireChat.id, after: '104', max: 50 }).flush({
      chatSettings: { showMembershipMessages: true },
      newerCursor: '304',
      messages: [...progressMessages(149, 2), ...progressMessages(199, 3), ...progressMessages(299, 6)],
    });
    await loading;
    const ids = Array.from({ length: 204 }, (_, index) => encodeId(String(101 + index)));
    Object.assign(component['timeline'], { readableIds: signal(ids) });
    fixture.detectChanges();
    readProgressViewport(101, ids.length, 100);
    const chats = TestBed.inject(ChatStore);
    const markRead = vi.mocked(chats.markRead);
    const scrollThrough = async (id: number) => {
      scroll.scrollTop = (id - 102) * 50;
      await component['scroll'].trackScroll(true);
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      setRead(1000, encodeId('101'));
      await component['history'].positionAndRead();
      await scrollThrough(200);
      expect(markRead).not.toHaveBeenCalled();
      await scrollThrough(201);
      expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('201')]]);
      await scrollThrough(150);
      await scrollThrough(300);
      expect(markRead).toHaveBeenCalledOnce();
      await scrollThrough(301);
      expect(markRead).toHaveBeenCalledTimes(2);
      expect(markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('301'));
      await scrollThrough(302);
      expect(component['reads'].unreadCount()).toBe(1000);
      setRead(940, encodeId('301'));
      expect(component['reads'].unreadCount()).toBe(939);
      vi.advanceTimersByTime(999);
      expect(markRead).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1);
      expect(markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('302'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves capped counts and restores the shared count on a failed read', async () => {
    await openReadHistory('104');
    readProgressViewport(101, 4, 100);
    const chats = TestBed.inject(ChatStore);
    vi.mocked(chats.markRead).mockRejectedValueOnce(new Error('offline'));
    component.ionViewDidEnter();
    await settleMetadata();
    setRead(1000, encodeId('100'));
    await component['history'].positionAndRead();
    expect(component['reads'].unreadCount()).toBe(1000);
    setRead(6, encodeId('100'));
    expect(component['reads'].unreadCount()).toBe(4);
    component['reads'].flushReadProgress();
    await Promise.resolve();
    expect(component['reads'].unreadCount()).toBe(6);
    scroll.scrollTop = 50;
    await component['scroll'].trackScroll(true);
    expect(component['reads'].unreadCount()).toBe(3);
    component['reads'].flushReadProgress();
    expect(vi.mocked(chats.markRead).mock.calls).toEqual([
      [testChat.id, encodeId('102')],
      [testChat.id, encodeId('103')],
    ]);
  });

  it('waits a fresh second after scroll and visible-row changes, without dropping later progress when scrolling up', async () => {
    await openReadHistory('104');
    const viewport = readProgressViewport(101, 4, 100, 10);
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      component.ionViewDidEnter();
      await settleMetadata();
      await component['history'].positionAndRead();
      vi.advanceTimersByTime(600);
      scroll.scrollTop = 20;
      await component['scroll'].trackScroll(true);
      vi.advanceTimersByTime(600);
      expect(markRead).not.toHaveBeenCalled();

      viewport.resize(130);
      await component['scroll'].trackScroll();
      vi.advanceTimersByTime(600);
      expect(markRead).not.toHaveBeenCalled();

      scroll.scrollTop = 0;
      await component['scroll'].trackScroll(true);
      vi.advanceTimersByTime(999);
      expect(markRead).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(markRead.mock.calls).toEqual([[testChat.id, encodeId('103')]]);

      await component['scroll'].trackScroll(true);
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
      await component['history'].positionAndRead();
      const anchor = component['positioning'].visibleScrollAnchor;
      vi.advanceTimersByTime(900);
      scroll.scrollTop = 50;
      vi.advanceTimersByTime(100);
      expect(markRead).not.toHaveBeenCalled();
      expect(component['positioning'].visibleScrollAnchor).toBe(anchor);
      expect(scroll.scrollTop).toBe(50);

      const jump = component['history'].navigateReply(encodeId('200'));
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
      await component['history'].positionAndRead();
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
        await component['history'].positionAndRead();
        vi.advanceTimersByTime(300);
        scroll.scrollTop = 50;
        await component['scroll'].trackScroll(true);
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
      await component['history'].positionAndRead();
      vi.advanceTimersByTime(600);

      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      scroll.scrollTop = 100;
      await component['scroll'].trackScroll(true);
      vi.advanceTimersByTime(1000);
      expect(markRead).not.toHaveBeenCalled();

      scroll.scrollTop = 0;
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await settleMetadata();
      await component['scroll'].trackScroll();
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
      await component['history'].goTo({ type: ConversationTargetKind.Message, messageId: encodeId('103') });
      expect(component['timeline'].expandedText().has(encodeId('103'))).toBe(true);
      expect(component['timeline'].expandedText().has(encodeId('102'))).toBe(false);
      component.ionViewDidEnter();
      await settleMetadata();
      await component['history'].positionAndRead();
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
      setRead(2, undefined, encodeId('100'));
      await component['history'].positionAndRead();
      expect(component['reads'].unreadCount()).toBe(2);
      vi.advanceTimersByTime(1000);
      expect(markThreadRead).not.toHaveBeenCalled();

      scroll.scrollTop = 50;
      await component['scroll'].trackScroll(true);
      expect(component['reads'].unreadCount()).toBe(1);
      scroll.scrollTop = 100;
      await component['scroll'].trackScroll(true);
      expect(component['reads'].unreadCount()).toBe(0);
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
    await component['history'].positionAndRead();
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    markRead.mockClear();
    await component['scroll'].trackScroll();
    expect(markRead).not.toHaveBeenCalled();
    rect.mockReturnValue(new DOMRect(0, -20, 300, 220));
    scroll.scrollTop = 20;
    const covered = vi.spyOn(component['panels'], 'covered').mockReturnValue(true);
    await component['scroll'].trackScroll();
    expect(markRead).not.toHaveBeenCalled();
    covered.mockReturnValue(false);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await component['scroll'].trackScroll();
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
    await component['scroll'].trackScroll();
    expect(component['positioning'].atBottom()).toBe(true);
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
    await component['scroll'].trackScroll();
    expect(scroll.scrollTop).toBe(20);
    viewport.rowHeight += 30;
    viewport.scrollHeight += 30;
    await component['scroll'].trackScroll();
    expect(scroll.scrollTop).toBe(50);
    viewport.rowHeight += 30;
    viewport.scrollHeight += 30;
    await component['scroll'].trackScroll();
    expect(scroll.scrollTop).toBe(80);
    await router.navigateByUrl(url);
    await fixture.whenStable();
    await settleMetadata();
    await component['scroll'].trackScroll();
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
        expect(component['positioning'].atBottom()).toBe(false);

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
        expect(component['history'].showDownButton()).toBe(true);

        await arrive('9007199254741008');
        expect(scroll.scrollTop).toBe(20);
        component['scroll']['noteReadingScroll'](new WheelEvent('wheel'), scroll);
        scroll.scrollTop = viewport.scrollHeight - 200;
        await component['scroll'].trackScroll(true);
        expect(component['history'].showDownButton()).toBe(false);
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
    expect(component['positioning'].atBottom()).toBe(true);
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
    await component['history'].positionAndRead();
    scroll.scrollTop = 20;
    await component['scroll'].trackScroll();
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
    await component['history'].positionAndRead();
    scroll.scrollTop = 20;
    await component['scroll'].trackScroll();
    const markRead = vi.mocked(chatInfo.markRead);
    expect(markRead).toHaveBeenLastCalledWith(testChat.id, testMessage.id);

    if (entry === 'message menu') {
      const menu = component['menu']()!;
      menu.open({ messageId: testMessage.id, element: first, rect: first.getBoundingClientRect(), own: false });
      await menu['choose'](MessageAction.Forward);
    } else if (entry === 'multi-selection') {
      component['selection'].beginSelection(testMessage);
      component['selection'].forwardSelection();
    } else {
      component['thread'].topicForwardOpen.set(true);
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
    await component['history'].positionAndRead();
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
      await component['history'].positionAndRead();
      expect(scroll.scrollTop).toBe(20);
      expect(markRead).not.toHaveBeenCalled();

      component['scroll']['noteReadingScroll'](new WheelEvent('wheel'), scroll);
      scroll.scrollTop = 90;
      firstRect.mockReturnValue(new DOMRect(0, -90, 300, 200));
      newestRect.mockReturnValue(new DOMRect(0, 110, 300, 45));
      lastRect.mockReturnValue(new DOMRect(0, 155, 300, 45));
      await component['scroll'].trackScroll(true);
      Object.defineProperty(scroll, 'scrollHeight', { value: 335, configurable: true });
      incoming.next({ ...live, id: encodeId('9007199254741009'), clientGeneratedId: 'following-again' });
      fixture.detectChanges();
      await component['history'].positionAndRead();
      expect(scroll.scrollTop).toBe(135);
    },
  );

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
    await component['history'].positionAndRead();
    expect(scroll.scrollTop).toBe(20);
    expect(markRead).not.toHaveBeenCalled();

    scroll.scrollTop = 45;
    firstRect.mockReturnValue(new DOMRect(0, -45, 300, 200));
    newestRect.mockReturnValue(new DOMRect(0, 155, 300, 45));
    await component['scroll'].trackScroll();
    expect(markRead).toHaveBeenLastCalledWith(testChat.id, live.id);
  });

  it('keeps the later scroll when sync finishes after closing the forward picker', async () => {
    const { picker, live, firstRect, newestRect, markRead } = await openForwardForReading('multi-selection');
    const replace = await startForwardSyncReplacement();

    picker.closed.emit();
    fixture.detectChanges();
    await settleMetadata();
    await component['history'].positionAndRead();
    expect(scroll.scrollTop).toBe(20);

    let addedHeight = 0;
    firstRect.mockImplementation(() => new DOMRect(0, addedHeight - scroll.scrollTop, 300, 200));
    newestRect.mockImplementation(() => new DOMRect(0, addedHeight + 200 - scroll.scrollTop, 300, 45));
    component['scroll']['noteReadingScroll'](new WheelEvent('wheel'), scroll);
    scroll.scrollTop = 45;
    await component['history'].onScroll();

    addedHeight = 30;
    Object.defineProperty(scroll, 'scrollHeight', { value: 275, configurable: true });
    const older = { ...testMessage, id: encodeId('9007199254741001'), clientGeneratedId: 'from-sync' };
    await replace([older, testMessage, live]);
    await component['history'].positionAndRead();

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
    await component['history'].positionAndRead();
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
    component['positioning'].clearPosition();
    const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
    markRead.mockClear();
    scroll.scrollTop = 0;
    await component['scroll'].trackScroll();
    expect(markRead).not.toHaveBeenCalled();
    scroll.scrollTop = 600;
    await component['scroll'].trackScroll();
    expect(component['timeline'].rows()).toEqual([]);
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
    await component['scroll'].trackScroll();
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
      await component['history'].positionAndRead();
      const markRead = vi.mocked(TestBed.inject(ChatStore).markRead);
      markRead.mockClear();
      scroll.scrollTop = 0;
      await component['scroll'].trackScroll();
      expect(markRead).not.toHaveBeenCalled();
      rect.mockReturnValue(new DOMRect(0, -20, 300, 220));
      scroll.scrollTop = 20;
      await component['scroll'].trackScroll();
      expect(markRead).toHaveBeenLastCalledWith(testChat.id, encodeId('100'));
    },
  );

  it.each([false, true])(
    'locates a visible neighbour of a hidden membership link (following neighbour: %s)',
    async (following) => {
      membershipMessages.set(false);
      const navigating = component['history'].goTo({
        type: ConversationTargetKind.Message,
        messageId: encodeId('101'),
      });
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
      const target = component['positioning'].position()!;
      expect(target).toMatchObject({ messageId: encodeId('101') });
      expect(component['history']['renderedPosition'](target)).toMatchObject({
        messageId: encodeId(following ? '102' : '100'),
      });
      expect(component['timeline'].rows().some(({ message }) => message.id === encodeId('101'))).toBe(false);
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
      await component['history'].positionAndRead();
      scroll.scrollTop = 500;
      await component['scroll'].trackScroll();
      component['leave'](true);
      membershipMessages.set(false);
      await fixture.whenStable();
      const reopening = vi.spyOn(component['conversation'], 'open');
      component['scope'].active.set(true);
      await fixture.whenStable();
      await settleMetadata();
      let request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' });
      const around = request.params?.['around'];
      if (retry) {
        request.error(RpcErrorCode.Unavailable, 'Unavailable');
        await fixture.whenStable();
        component.ionViewDidEnter();
        await component['history'].positionAndRead();
        await settleMetadata();
        component['history'].retry();
        request = peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '101' });
      }
      const resolve = vi.fn(component['history']['renderedPosition'].bind(component));
      component['history']['renderedPosition'] = resolve;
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
      expect(component['timeline'].rows().map((row) => decodeId(row.message.id!))).toEqual(neighbours);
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
    await component['history'].positionAndRead();
    scroll.scrollTop = 500;
    await component['scroll'].trackScroll();
    component['leave'](true);
    membershipMessages.set(false);
    await fixture.whenStable();
    component['scope'].active.set(true);
    await fixture.whenStable();
    await settleMetadata();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '102' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: history.filter((message) => message.id !== '101').map((message) => ({ ...message })),
    });
    await fixture.whenStable();
    component.ionViewDidEnter();
    await settleMetadata();
    await component['history'].positionAndRead();
    expect(scroll.scrollTop).toBe(460);
    expect(fixture.nativeElement.querySelector('[data-message-id="102"]')).toBe(elements[2]);
    component['leave'](true);
    membershipMessages.set(true);
    await fixture.whenStable();
    component['scope'].active.set(true);
    await fixture.whenStable();
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, around: '102' })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: history });
    await fixture.whenStable();
    await settleMetadata();
    component.ionViewDidEnter();
    await settleMetadata();
    await component['history'].positionAndRead();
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
    expect(component['timeline'].rows()).toEqual([]);
    expect(fixture.nativeElement.querySelectorAll('.pagination-control')).toHaveLength(2);
    expect(fixture.nativeElement.textContent).not.toContain('暂无可显示的消息');
    const hiddenPage = component['history'].loadPage(PageDirection.Newer);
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
    expect(component['timeline'].rows()).toEqual([]);
    expect(component['conversation'].page()?.olderCursor).toBe(encodeId('101'));
    expect(component['conversation'].page()?.newerCursor).toBe(encodeId('102'));
    const visiblePage = component['history'].loadPage(PageDirection.Newer);
    await Promise.resolve();
    peer.expect('messages.list', { chatId: wireChat.id, max: 50, after: '102' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage, id: '103', clientGeneratedId: 'visible' }],
    });
    await visiblePage;
    await fixture.whenStable();
    expect(component['timeline'].rows().map(({ message }) => message.id)).toEqual([encodeId('103')]);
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
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('101'));
    read.mockReturnValue({
      lastReadMessageId: encodeId('101'),
      unreadCount: 89,
      unreadMentions: 0,
      unreadReactions: 0,
    });
    await fixture.whenStable();
    expect(component['timeline'].entryReadId()).toBe(encodeId('100'));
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
    await component['history'].positionAndRead();
    expect(scroll.scrollTop).toBe(expectedTop);
    expect(fixture.nativeElement.querySelector('.unread-separator').textContent).toContain('未读消息');
    vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue({
      lastReadMessageId: encodeId('101'),
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    });
    await fixture.whenStable();
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('101'));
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
    await component['history'].positionAndRead();
    await component['scroll'].trackScroll();
    expect(component['positioning'].atBottom()).toBe(true);
    height = 448;
    await component['scroll'].trackScroll();
    expect(top).toBe(552);
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(top).toBe(552);
    expect(component['positioning'].atBottom()).toBe(true);
    expect(component['history'].showDownButton()).toBe(false);
  });

  it('preserves the reading position during size changes when the user has scrolled up', async () => {
    let height = 500;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 1000 },
    });
    scroll.scrollTop = 200;
    await component['scroll'].trackScroll();
    height = 448;
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(200);
    expect(component['history'].showDownButton()).toBe(true);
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
      await component['history'].positionAndRead();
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
      await component['scroll'].trackScroll();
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
    await component['scroll'].trackScroll();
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
    await component['scroll'].trackScroll();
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
    await component['history'].positionAndRead();
    component['scroll']['noteReadingScroll'](new WheelEvent('wheel'), scroll);
    scroll.scrollTop = 200;
    await component['scroll'].trackScroll(true);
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
    component['positioning'].atBottom.set(true);
    resizes.get(scroll)!();
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(200);
    fixture.destroy();
    expect(resizes.has(scroll)).toBe(false);
  });

  it('ignores an unfinished scroll event after reentering the same chat', async () => {
    const pendingScroll = deferred<HTMLElement>();
    vi.mocked(IonContent.prototype.getScrollElement).mockReturnValueOnce(pendingScroll.promise);
    const scrolling = component['history'].onScroll();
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
    component['editor'].draft.set('未发送的内容');
    for (let count = 1; count <= 2; count++) {
      scroll.scrollTop = 10 * count;
      expect(await navigation.open(testChat.id, undefined, testMessage.id)).toBe(true);
      fixture.detectChanges();
      await fixture.whenStable();
      expect(scroll.scrollTop).toBe(270);
      expect(animate).toHaveBeenCalledTimes(count);
      expect(fixture.nativeElement.querySelector('app-message')).toBe(row);
      expect(component['editor'].draft()).toBe('未发送的内容');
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
    const jump = vi.spyOn(component['history'], 'goTo').mockResolvedValue(undefined);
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
      await component['history'].positionAndRead();
      expect(component['conversation'].items()[0].id).toBe(encodeId(id));
      expect(animate).toHaveBeenCalledOnce();
      expect(TestBed.inject(Location).path(true)).toBe(url);
      expect(router.url).toBe(url);
      expect(TestBed.inject(ConversationNavigation).takeMessageTarget(testChat.id)).toBeUndefined();
    } finally {
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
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
    component['timeline'].entryBoundary.set(encodeId('100'));
    fixture.detectChanges();
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('101'));
    expect(component['timeline'].rows().map(({ first, last }) => [first, last])).toEqual([
      [true, true],
      [true, false],
      [false, true],
    ]);
    const elements = [...fixture.nativeElement.querySelectorAll('app-message')] as HTMLElement[];
    expect(elements[0].querySelector('.avatar')).not.toBeNull();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    component['scope'].entered = true;
    component['positioning'].clearPosition();
    component['positioning'].contentGeometry = undefined;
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
      await component['scroll'].trackScroll();
      expect(component['scroll'].stickyRow()).toBe(row);
      expect(component['scroll'].stickyOffset()).toBe(displacement);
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
    component['timeline'].entryBoundary.set(undefined);
    fixture.detectChanges();
    expect(component['timeline'].rows().map(({ first, last }) => [first, last])).toEqual([
      [true, false],
      [false, false],
      [false, true],
    ]);
    expect(elements[0].querySelector('.avatar')).toBeNull();
  });

  it('resets the sticky avatar placeholder when scrolling to another sender and ignores late loads', () => {
    component['scroll'].stickySender.set({ ...testMessage.sender, name: '小茶', avatarUrl: '/first.png' });
    component['scroll'].stickyRow.set(0);
    fixture.detectChanges();
    const avatar = fixture.nativeElement.querySelector('.sticky-avatar ion-avatar') as HTMLElement;
    const previous = avatar.querySelector('img')!;
    expect(avatar.textContent?.trim()).toBe('小茶');
    expect(avatar.classList.contains('placeholder')).toBe(true);
    previous.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(avatar.classList.contains('placeholder')).toBe(false);
    component['scroll'].stickySender.set({ ...testMessage.sender, uid: 99, name: '小花', avatarUrl: '/second.png' });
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
    component['scroll'].stickySender.set(testMessage.sender);
    component['scroll'].stickyRow.set(0);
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
});

describe('GroupStatus', () => {
  it('finishes a rotation despite hot updates and pauses while reading or holding a topic', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      TestBed.configureTestingModule({ providers: [provideRpcTesting()] });
      const peer = TestBed.inject(RpcTestPeer);
      peer.authenticate();
      TestBed.inject(ChatStore).remember([testChat]);
      const scrolling = scrollActivity();
      const status = TestBed.runInInjectionContext(() => {
        const scope = new ConversationScope(signal(testChat.id), signal(undefined), signal(undefined));
        scope.active.set(true);
        scope.stateWatchVisible.set(true);
        return new GroupStatus(scope, scrolling.idle, () => false);
      });
      TestBed.tick();
      const now = Date.now();
      const date = (ms: number) => new Date(now + ms).toISOString();
      const topic = (id: string, age: number) => ({
        threadRootId: encodeId(id),
        replyCount: 7,
        rootPreview: null,
        activity: {
          lastReplyAt: date(-age),
          activeUntil: date(300000),
          hotUntil: id === '101' ? date(240000) : undefined,
        },
      });
      const first = topic('101', 200);
      const second = topic('102', 400);
      const third = topic('103', 600);
      const show = (...items: ReturnType<typeof topic>[]) => {
        status.discovery['update'](items);
        TestBed.tick();
      };
      const tick = (ms: number) => {
        vi.advanceTimersByTime(ms);
        TestBed.tick();
      };
      show(first, second, third);
      expect(status.current()?.threadRootId).toBe(first.threadRootId);
      tick(7900);
      show({ ...first, replyCount: 812 }, second, third, topic('104', 50));
      expect(status.current()?.threadRootId).toBe(first.threadRootId);
      tick(100);
      expect(status.current()?.threadRootId).toBe(second.threadRootId);
      status.hovering.set(true);
      TestBed.tick();
      tick(20000);
      expect(status.current()?.threadRootId).toBe(second.threadRootId);
      status.hovering.set(false);
      scrolling.scrollStart();
      TestBed.tick();
      tick(20000);
      expect(status.current()?.threadRootId).toBe(second.threadRootId);
      scrolling.scrollEnd();
      TestBed.tick();
      tick(6000);
      expect(status.current()?.threadRootId).toBe(third.threadRootId);
      tick(6000);
      expect(status.current()?.threadRootId).toBe(encodeId('104'));
      tick(6000);
      expect(status.current()?.threadRootId).toBe(first.threadRootId);
      show(second, third);
      expect(status.current()?.threadRootId).toBe(second.threadRootId);
      peer.verify();
    } finally {
      vi.useRealTimers();
    }
  });
});
