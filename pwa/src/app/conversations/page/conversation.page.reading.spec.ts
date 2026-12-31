import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { IonContent } from '@ionic/angular';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { RpcTestPeer } from '../../api/rpc-testing';
import { RpcErrorCode } from '../../api/rpc-error';
import {
  MessageType,
  ServerWsMessageType,
  SystemMessageKind,
  type MessageResponse,
  type ServerWsMessage,
} from '../../../generated/models';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { testChat, testMessage, wireChat, wireMessage } from '../../api/testing';
import { Message } from '../../messages/message/message';
import { ChatStore } from '../../chats/chat-store';
import { ChatOpenPosition } from '../../settings/chat-open-position';
import { ConversationNavigation, ConversationTargetKind } from '../conversation-navigation';
import { ConversationError, LoadResult, PageDirection } from '../conversation-store';
import { type ReadingPosition, ReadingPositions } from '../reading-positions';
import { ConversationPage } from './conversation.page';

import { setupConversationPage, otherSender, deferred } from './page.testing';

describe('ConversationPage reading position', () => {
  let component: ConversationPage;
  let fixture: ComponentFixture<ConversationPage>;
  let peer: RpcTestPeer;
  let incoming: Subject<MessageResponse>;
  let events: Subject<ServerWsMessage>;
  let scroll: HTMLElement;
  // These tests supply row geometry. Keep Message hosts and their IDs, without rendering bubble contents.
  beforeEach(() => {
    TestBed.overrideComponent(Message, { set: { template: '', imports: [] } });
  });
  const {
    current,
    chatOpenPosition,
    pauseFollowingOnBlur,
    setRead,
    settleMetadata,
    otherConversationId,
    otherConversationMessage,
    visitOtherConversation,
    mockWindowSync,
    renderHistory,
    setWindowFocus,
  } = setupConversationPage();
  beforeEach(() => {
    ({ component, fixture, peer, incoming, events, scroll } = current());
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
      const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
        expect(component['timeline'].firstUnreadId()).toBe(encodeId('121'));
      }
      expect(component['timeline'].entryReadId()).toBe(encodeId('120'));
    },
  );

  it.each([ChatOpenPosition.LastReading, ChatOpenPosition.Unread])(
    'opens at the beginning of unread history when there is no read cursor (%s)',
    async (mode) => {
      chatOpenPosition.set(mode);
      vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue({ unreadCount: 60 });
      const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
      expect(component['timeline'].firstUnreadId()).toBe(encodeId('101'));
      expect(fixture.nativeElement.querySelector('.unread-separator')).not.toBeNull();
    },
  );

  it('pages past system notices on entry to place the divider at the first unread message', async () => {
    chatOpenPosition.set(ChatOpenPosition.Unread);
    vi.mocked(TestBed.inject(ChatStore).cachedReadState).mockReturnValue({
      lastReadMessageId: encodeId('100'),
      unreadCount: 20,
    });
    const notices = (start: number, end: number) =>
      unreadRows(start, end).map((row) => ({
        ...row,
        messageType: MessageType.system,
        systemKind: SystemMessageKind.member_joined,
      }));
    const previous = component['conversation'].page();
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
    (await historyAround('100')).flush(
      historyPage([...unreadRows(76, 100), ...notices(101, 125)], { newerCursor: '125' }),
    );
    for (const after of [125, 175, 225]) {
      (await peer.expectAsync('messages.list', { chatId: wireChat.id, after: String(after), max: 50 })).flush(
        historyPage(notices(after + 1, after + 50), { newerCursor: String(after + 50) }),
      );
      expect(component['conversation'].page()).toBe(previous);
    }
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, after: '275', max: 50 })).flush(
      historyPage(unreadRows(276, 295)),
    );
    expect(await opening).toBe(LoadResult.Success);
    await renderHistory();
    expect(component['conversation'].page()?.olderCursor).toBe(encodeId('276'));
    expect(fixture.nativeElement.querySelectorAll('app-message')).toHaveLength(20);
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('276'));
    expect(fixture.nativeElement.querySelector('.unread-separator')).not.toBeNull();
  });

  it('keeps a message jump ahead of a late saved reading position', async () => {
    const saved = deferred<ReadingPosition>();
    vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockReturnValue(saved.promise);
    const resume = component['history'].goTo({ type: ConversationTargetKind.Resume });
    const jump = component['history'].goTo({ type: ConversationTargetKind.Message, messageId: encodeId('120') });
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
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
      component['reads'].resetReadProgress();
      const { data, read } = await showHistoryBeforeEntryRead();
      if (mode === 'sync') {
        const response = resetSyncWindow();
        const fresh = await peer.expectAsync('messageSync.page');
        response(1, 100, 130, otherSender);
        fresh.flush({});
      } else if (mode === 'jump') {
        await component['history'].goTo({ type: ConversationTargetKind.Latest });
      } else if (mode === 'scroll') {
        component['scroll']['noteReadingScroll'](new WheelEvent('wheel'), scroll);
        component['history'].onScrollStart();
        scroll.scrollTop = 200;
        await component['history'].onScroll();
        await component['history'].onScrollEnd();
        expect(scroll.scrollTop).toBe(200);
      } else {
        component.ionViewDidLeave();
      }
      await settleMetadata();
      await fixture.whenStable();
      expect(component['reads'].canObserveReadProgress()).toBe(false);
      expect(data.markRead).not.toHaveBeenCalled();
      const before = scroll.scrollTop;
      read.resolve({ lastReadMessageId: encodeId('110'), unreadCount: 20 });
      await settleMetadata();
      await fixture.whenStable();
      if (mode === 'leave') {
        expect(component['timeline'].entryReadId()).toBeUndefined();
      } else {
        expect(component['timeline'].firstUnreadId()).toBe(encodeId('111'));
        expect(fixture.nativeElement.querySelector('.unread-separator')).not.toBeNull();
        expect(component['reads'].canObserveReadProgress()).toBe(true);
        expect(scroll.scrollTop).toBe(before);
      }
    },
  );

  it.each(['scroll', 'button'])('keeps the latest position until the read cursor catches up (%s)', async (method) => {
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await openHistoryForResume(0, { rows: resumeRows(100, 104), rowHeight: () => 50, olderCursor: null });
    scroll.scrollTop = 70;
    await component['history'].onScroll();
    expect(save).not.toHaveBeenCalled();

    const scope = expect.objectContaining({ chatId: testChat.id });
    startReadingScroll(75);
    await component['history'].onScroll();
    expect(save).not.toHaveBeenCalled();
    await component['history'].onScrollEnd();
    expect(save).toHaveBeenLastCalledWith(scope, { messageId: encodeId('101'), offset: 25 });

    await scrollHistoryTo(130);
    expect(component['positioning'].atBottom()).toBe(false);
    expect(component['history'].showDownButton()).toBe(true);
    expect(save).toHaveBeenLastCalledWith(scope, { messageId: encodeId('102'), offset: 20 });

    if (method === 'scroll') {
      await scrollHistoryTo(150);
    } else {
      await component['history'].navigateDown();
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
      await component['scroll'].trackScroll();
      expect(component['positioning'].atBottom()).toBe(true);

      const arrive = async (id: string) => {
        height += 25;
        incoming.next({ ...testMessage, id: encodeId(id), clientGeneratedId: id });
        fixture.detectChanges();
        await fixture.whenStable();
      };
      component['scroll']['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -20 }), scroll);
      scroll.scrollTop = 30;
      if (!arrivalBeforeScroll) await component['scroll'].trackScroll(true);
      await arrive('9007199254741007');
      if (arrivalBeforeScroll) await component['scroll'].trackScroll(true);
      await component['history'].onScrollEnd();
      expect(top).toBe(30);
      expect(component['history'].showDownButton()).toBe(true);

      component['scroll']['noteReadingScroll'](new WheelEvent('wheel', { deltaY: 100 }), scroll);
      scroll.scrollTop = height;
      await component['scroll'].trackScroll(true);
      await component['history'].onScrollEnd();
      await arrive('9007199254741008');
      expect(top).toBe(height - 200);
      expect(component['history'].showDownButton()).toBe(false);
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
      component['history'].onScrollStart();
      scroll.scrollTop = top;
      await component['history'].onScroll();
      await component['history'].onScrollEnd();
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
    component['scroll']['noteReadingScroll'](new WheelEvent('wheel', { deltaY: 420 }), scroll);
    scroll.scrollTop = 420;
    await component['scroll'].trackScroll();
    expect(component['positioning'].visibleScrollAnchor).toMatchObject({ messageId: encodeId('111') });
    component['history'].onScrollStart();
    await component['history'].onScroll();
    await component['history'].onScrollEnd();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: testChat.id }), {
      messageId: encodeId('111'),
      offset: 380,
    });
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
    const missing = component['history'].navigateReply(encodeId('50'));
    peer
      .expect('messages.list', { chatId: wireChat.id, max: 50, around: '50' })
      .flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await missing;
    await fixture.whenStable();
    expect(component['conversation'].error()).toBe(ConversationError.Missing);
    await component['history'].navigateDown();
    for (const row of component['conversation'].items().slice(1))
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
    fixture.detectChanges();
    const newer = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '102' });
    mockUnreadStartAt(760, '103');
    newer.flush({ chatSettings: { showMembershipMessages: true }, messages: unreadRows(103, 120) });
    await settleMetadata();
    await fixture.whenStable();
    expect(component['conversation'].error()).toBeUndefined();
    expect(component['positioning'].explicitNavigation()).toBeUndefined();
    expect(scroll.scrollTop).toBe(760);
  });

  it('takes ownership of a local unread jump before an older viewport request returns', async () => {
    setRead(2, encodeId('100'));
    await openUnreadHistory();
    mockUnreadStartAt(900);
    const restoring = component['history'].reloadViewport(false);
    const previous = await peer.expectAsync('messages.list');
    await component['history'].navigateDown();
    await component['history'].positionAndRead();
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
    expect(component['reads'].unreadStartId()).toBe(encodeId('101'));
    const jumping = component['history'].navigateDown();
    expect(component['positioning'].navigatingDown()).toBe(false);
    await jumping;
    expect(component['positioning'].explicitNavigation()?.type).toBe(ConversationTargetKind.Unread);
    await component['history'].navigateReply(encodeId('300'));
    await component['history'].positionAndRead();
    expect(component['positioning'].pendingNavigation()).toBeUndefined();
    expect(scroll.scrollTop).toBe(900);
    expect(component['positioning'].navigatingDown()).toBe(false);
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
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
    (await historyAround('100')).flush(historyPage(unreadRows(75, 125), { olderCursor: '75', newerCursor: '125' }));
    expect(await opening).toBe(LoadResult.Success);
    expect(component['reads'].unreadStartId()).toBeUndefined();

    mockUnreadStartAt(900, '221');
    const navigating = component['history'].navigateDown();
    let request = await historyAround('220');
    if (retry) {
      request.error(RpcErrorCode.Unavailable);
      await navigating;
      expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('125'));
      expect(component['conversation'].error()).toBe(ConversationError.Open);
      component['history'].retry();
      request = await historyAround('220');
    }
    request.flush(historyPage(unreadRows(195, 245), { olderCursor: '195', newerCursor: '245' }));
    await navigating;
    await fixture.whenStable();
    expect(component['conversation'].items().at(-1)?.id).toBe(encodeId('245'));
    expect(scroll.scrollTop).toBe(900);
    expect(component['reads'].unreadStartId()).toBe(encodeId('221'));
    expect(setSaved).not.toHaveBeenCalled();
  });

  it('keeps the old window while paging past recalled roots to the first unread message', async () => {
    const data = TestBed.inject(ChatStore);
    chatOpenPosition.set(ChatOpenPosition.Unread);
    setRead(75);
    vi.mocked(data.cachedReadState).mockReturnValue({ unreadCount: 75 });
    const recalled = (first: number, last: number) =>
      unreadRows(first, last).map((row) => ({ ...row, isDeleted: true, message: null, threadInfo: { replyCount: 1 } }));
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
    (await peer.expectAsync('messages.list', { chatId: wireChat.id, around: '0', max: 50 })).flush({
      chatSettings: { showMembershipMessages: true },
      messages: recalled(101, 126),
      newerCursor: '126',
    });
    await opening;
    await fixture.whenStable();
    expect(component['reads'].unreadStartId()).toBeUndefined();

    mockUnreadStartAt(900, '177');
    const navigating = component['history'].navigateDown();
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
    expect(component['reads'].unreadStartId()).toBe(encodeId('177'));
    expect(component['conversation'].page()?.olderCursor).toBe(encodeId('177'));
  });

  it.each(['visible', 'already read'])('goes to latest when the unread start is %s', async (mode) => {
    await openUnreadHistory();
    if (mode === 'visible') {
      setRead(2, encodeId('100'));
      mockUnreadStartAt(100);
    } else {
      component['timeline'].entryBoundary.set(encodeId('100'));
      setRead(0, encodeId('102'));
      expect(component['timeline'].firstUnreadId()).toBe(encodeId('101'));
      expect(component['reads'].unreadStartId()).toBeUndefined();
    }
    const navigating = component['history'].navigateDown();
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
    component['positioning'].returnMessageIds.set([encodeId('300')]);
    const navigating = component['history'].navigateDown();
    await vi.waitFor(() =>
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '300' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [{ ...wireMessage, id: '300' }],
      }),
    );
    await navigating;
    expect(component['positioning'].returnMessageIds()).toEqual([]);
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

  function startReadingScroll(top: number) {
    component['scroll']['noteReadingScroll'](new WheelEvent('wheel'), scroll);
    component['history'].onScrollStart();
    scroll.scrollTop = top;
  }

  async function scrollHistoryTo(top: number) {
    startReadingScroll(top);
    await component['history'].onScroll();
    await component['history'].onScrollEnd();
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
    const height = () => component['timeline'].messageEntries().length * rowHeight();
    const clamp = (value: number) => Math.max(0, Math.min(value, height() - viewportHeight));
    Object.defineProperties(scroll, {
      clientHeight: { value: viewportHeight },
      scrollHeight: { get: height },
      scrollTop: { get: () => clamp(top), set: (value: number) => (top = clamp(value)) },
    });
    // A spy would retain this scroll element and its message window for the whole suite.
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 300, viewportHeight);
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
    await component['scroll'].trackScroll();
  }

  it.each(['scroll end', 'leave'])(
    'records the actual bottom before the last ionScroll arrives (%s)',
    async (event) => {
      const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
      await openHistoryForResume(8);

      startReadingScroll(scroll.scrollHeight);
      if (event === 'scroll end') {
        await component['history'].onScrollEnd();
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
    expect(component['positioning'].resumeAfter).toBe(encodeId('149'));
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
      else expect(component['positioning'].resumeAfter).toBeUndefined();
      expect(clear).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: testChat.id }), encodeId('149'));
      req.flush(historyPage(unreadRows(111, 160), { olderCursor: '111' }));
      await renderHistory();
      if (when === 'after') expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('150'));
      setRead(0, encodeId('160'));
      expect(component['positioning'].resumeAfter).toBeUndefined();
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
    await component['history'].onScroll();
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
    expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('140'));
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
      await component['scroll'].trackScroll(true);
      await component['history'].onScrollEnd();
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
    await component['history'].onScroll();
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
      const jump = component['history'].navigateReply(encodeId('200'));
      const request = peer.expect('messages.list', { chatId: wireChat.id, around: '200', max: 50 });
      TestBed.inject(ConversationNavigation).goTo(testChat.id, { type: ConversationTargetKind.Latest });
      await component['history'].goTo({ type: ConversationTargetKind.Message, messageId: encodeId('250') });
      peer.expectNone('messages.list');
      expect(component['positioning'].pendingNavigation()).toMatchObject({ messageId: encodeId('200') });

      startReadingScroll(500);
      if (event === 'ionic') await component['history'].onScroll();
      request.flush(historyPage(resumeRows(180, 220)));
      expect(await jump).toBeUndefined();
      await component['history'].onScrollEnd();
      await fixture.whenStable();
      expect(component['positioning'].pendingNavigation()).toBeUndefined();
      expect(component['conversation'].items()[0].id).toBe(encodeId('100'));
      expect(scroll.scrollTop).toBe(500);
    },
  );

  it('keeps the sent message as the continuation until its read acknowledgement', async () => {
    const clear = vi.spyOn(TestBed.inject(ReadingPositions), 'clearAfter').mockResolvedValue();
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    await openHistoryForResume(300);
    setRead(0, encodeId('149'));
    component['editor'].draft.set('回到最新');
    const sending = component['editor'].sendMessage();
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
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
    peer
      .expect('messages.list', { chatId: wireChat.id, around: '150', max: 50 })
      .flush(historyPage(unreadRows(140, 170), { newerCursor: '170' }));
    expect(await opening).toBe(LoadResult.Success);
    expect(component['timeline'].firstUnreadId()).toBe(encodeId('151'));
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
      await component['history'].positionAndRead();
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
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('150'));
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
    await component['history'].positionAndRead();
    await settleMetadata();
    setRead(249 - through, lastReadMessageId);
    await scrollHistoryTo(top);
    expect(component['history'].showDownButton()).toBe(true);
    expect(component['conversation'].provisional()).toBe(true);
    vi.mocked(data.markRead).mockClear();
    return { data, calibration };
  }

  async function jumpToTail() {
    const latest = component['history'].navigateDown();
    const request = await peer.expectAsync('messages.list');
    request.flush(historyPage(unreadRows(200, 249), { olderCursor: '200' }));
    await latest;
    await fixture.whenStable();
    expect(request.params?.['around']).toBeUndefined();
    expect(component['positioning'].followingLatest()).toBe(true);
    expect(TestBed.inject(ChatStore).markRead).toHaveBeenCalledWith(testChat.id, encodeId('249'));
  }

  it.each([440, 1600])('continues to latest after reaching the cached unread start at scrollTop %i', async (top) => {
    const { calibration } = await browseDuringCalibration(110, top);
    expect(component['reads'].unreadStartId()).toBe(encodeId('111'));
    await jumpToTail();
    calibration.flush(historyPage(unreadRows(75, 125), { newerCursor: '125' }));
    await fixture.whenStable();
    expect(component['positioning'].visibleScrollAnchor?.visibleThrough).toBe(encodeId('249'));
  });

  it.each([0, 3])('resolves the unread start during calibration after %i recalls before render', async (count) => {
    const { data, calibration } = await browseDuringCalibration(149, 1600);
    const jumping = component['history'].navigateDown();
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
    expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId(String(150 + count)));
    expect(component['positioning'].followingLatest()).toBe(false);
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
    const jumping = component['history'].navigateDown();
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
    await vi.waitFor(() => expect(component['positioning'].pendingNavigation()).toBeUndefined());
    expect(component['conversation'].errorDirection()).toBe(PageDirection.Newer);
    await fixture.whenStable();
    await component['history'].positionAndRead();
    expect(component['positioning'].position()).toBeUndefined();
    expect(component['reads'].canObserveReadProgress()).toBe(false);
    expect(data.markRead).not.toHaveBeenCalled();
    return data;
  }

  it('does not confirm a failed unread jump through prepend compensation', async () => {
    const data = await failUnreadPage(true);
    const anchor = component['positioning'].visibleScrollAnchor;
    expect(scroll.scrollTop).toBe(0);
    const older = component['history'].loadPage(PageDirection.Older);
    const page = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, before: '149' });
    page.flush(historyPage(unreadRows(99, 148)));
    await older;
    await fixture.whenStable();
    expect(scroll.scrollTop).toBe(1980);
    expect(component['reads'].canObserveReadProgress()).toBe(false);
    expect(component['positioning'].visibleScrollAnchor).toEqual(anchor);
    const newer = component['history'].loadPage(PageDirection.Newer);
    const next = await peer.expectAsync('messages.list', nextUnreadPage);
    expect(component['positioning'].pendingNavigation()).toBeUndefined();
    next.flush(historyPage(unreadRows(175, 224)));
    await newer;
    await fixture.whenStable();
    expect(component['reads'].canObserveReadProgress()).toBe(false);
    expect(component['positioning'].visibleScrollAnchor).toEqual(anchor);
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
    expect(component['positioning'].position()).toBeUndefined();
    expect(component['reads'].canObserveReadProgress()).toBe(true);
    expect(component['positioning'].pendingNavigation()).toBeUndefined();
  });

  it('drops the failed target when manual scrolling confirms the new viewport', async () => {
    await failUnreadPage();
    await scrollHistoryTo(400);
    expect(component['reads'].canObserveReadProgress()).toBe(true);
    void component['history'].retryNewer();
    const next = await peer.expectAsync('messages.list', nextUnreadPage);
    expect(component['positioning'].pendingNavigation()).toBeUndefined();
    next.flush(historyPage(unreadRows(175, 224)));
    await renderHistory();
    expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('134'));
  });

  it.each(['repeat', 'scroll', 'retry'])(
    'continues paging if the only unread target is recalled before render (%s)',
    async (mode) => {
      const data = mode === 'retry' ? await failUnreadPage() : await recallOnlyUnreadBeforeRender();
      if (mode === 'retry') void component['history'].retryNewer();
      const next = await peer.expectAsync('messages.list', nextUnreadPage);
      if (mode === 'repeat') {
        expect(component['positioning'].explicitNavigation()?.type).toBe(ConversationTargetKind.Unread);
        await component['history'].navigateDown();
        await component['history'].navigateReply(encodeId('300'));
      } else if (mode === 'scroll') {
        await scrollHistoryTo(400);
        expect(component['positioning'].pendingNavigation()).toBeUndefined();
      } else if (mode === 'retry') {
        expect(component['positioning'].explicitNavigation()?.type).toBe(ConversationTargetKind.Unread);
      }
      await component['history'].positionAndRead();
      peer.expectNone('messages.list');
      expect(data.markRead).not.toHaveBeenCalled();
      next.flush(historyPage(unreadRows(175, 224), { newerCursor: '224' }));
      await renderHistory();
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId(mode === 'scroll' ? '134' : '175'));
      expect(component['positioning'].pendingNavigation()).toBeUndefined();
    },
  );

  async function scrollToCachedTail(native = false) {
    await openHistoryForResume(8);
    component.ionViewDidLeave();
    enterHistory();
    const calibration = await historyAround('100');
    await component['history'].positionAndRead();
    await settleMetadata();

    startReadingScroll(scroll.scrollHeight);
    if (!native) {
      await component['history'].onScroll();
      await component['history'].onScrollEnd();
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
    const pending = component['history'].positionAndRead();
    calibration.flush(historyPage(unreadRows(111, 160), { olderCursor: '111' }));
    await opening.mock.results.at(-1)!.value;
    expect(component['messageElements']()[0].nativeElement.dataset['messageId']).toBe('100');
    gate.resolve(scroll);
    await pending;
    expect(component['positioning'].position()).toMatchObject({ messageId: encodeId('147') });
    expect(mark).not.toHaveBeenCalled();
    fixture.detectChanges();
    await renderHistory();
    expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('147'));
    expect(scroll.scrollTop).toBe(1460);
    component['reads'].flushReadProgress();
    expect(mark).not.toHaveBeenCalledWith(testChat.id, encodeId('160'));
  });

  it.each(['tail', 'history', 'stay'])('measures the old DOM before a replacement renders (%s)', async (mode) => {
    const { save, mark } = await scrollBeforeWindowRender(resumeRows(111, 160), false);
    scroll.scrollTop = mode === 'history' ? 1200 : 1900;
    if (mode === 'stay') {
      await component['history'].onScroll();
      await component['history'].onScrollEnd();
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
    if (mode === 'stay') expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('147'));
  });

  async function scrollBeforeWindowRender(replacementRows = resumeRows(115, 164), recenter = true) {
    const opening = vi.spyOn(component['conversation'], 'open');
    const save = vi.spyOn(TestBed.inject(ReadingPositions), 'set').mockResolvedValue();
    const calibration = await scrollToCachedTail();
    const mark = vi.mocked(TestBed.inject(ChatStore).markRead);
    mark.mockClear();
    component['scroll']['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -300 }), scroll);
    component['history'].onScrollStart();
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
    await component['history'].onScroll();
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
    const pending = component['history'].onScroll();
    fixture.detectChanges();
    await fixture.whenStable();
    gate.resolve(scroll);
    await pending;
    await component['history'].onScrollEnd();
    await renderHistory();
    expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('147'));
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
      } else if (mode === 'retry') await component['history'].onScroll();
      fixture.detectChanges();
      const params = { chatId: wireChat.id, max: 50, around: '105' };
      let correction = await peer.expectAsync('messages.list', params);
      if (mode === 'retry') {
        correction.error(RpcErrorCode.Unavailable);
        await opening.mock.results.at(-1)!.value;
        await fixture.whenStable();
        expect(firstRow()).toBe('100');
        component['history'].retry();
        correction = await peer.expectAsync('messages.list', params);
      }
      fixture.detectChanges();
      expect(firstRow()).toBe('100');
      expect(mark).not.toHaveBeenCalled();
      correction.flush(historyPage(resumeRows(80, 129), { olderCursor: '80', newerCursor: '129' }));
      await opening.mock.results.at(-1)!.value;
      if (mode !== 'thread') await component['history'].onScrollEnd();
      await renderHistory();
      expect(firstRow()).toBe('80');
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('105'));
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: testChat.id }), {
        messageId: encodeId('105'),
        offset: 40,
      });
      expect(mark).not.toHaveBeenCalledWith(testChat.id, encodeId('164'));
    },
  );

  it.each(['before', 'after'])('follows the cached tail when acknowledged %s calibration', async (when) => {
    const calibration = await scrollToCachedTail();
    expect(component['positioning'].resumeAfter).toBe(encodeId('149'));
    if (when === 'before') setRead(0, encodeId('149'));
    calibration.flush(historyPage(resumeRows(100, 149), { olderCursor: '100' }));
    await renderHistory();
    if (when === 'after') setRead(0, encodeId('149'));
    expect(component['positioning'].resumeAfter).toBeUndefined();
    expect(component['positioning'].followingLatest()).toBe(true);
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
        component['scroll']['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -300 }), scroll);
        scroll.scrollTop = 1600;
        await component['history'].onScroll();
      }
      const anchor = component['positioning'].visibleScrollAnchor;
      calibration.flush({
        chatSettings: { showMembershipMessages: true },
        messages: scenario === 'scroll up' ? resumeRows(100, 149) : resumeRows(111, 160),
        olderCursor: scenario === 'scroll up' ? '100' : '111',
      });
      await renderHistory();
      expect(component['positioning'].visibleScrollAnchor).toEqual({ ...anchor, resumeAfter: undefined });
      expect(component['positioning'].followingLatest()).toBe(false);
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
    if (ack) expect(component['positioning'].resumeAfter).toBeUndefined();
    if (latest && !ack) {
      expect(saved.get()).toEqual({ after: encodeId('149') });
      setRead(0, encodeId('149'));
      expect(saved.clear).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ chatId: testChat.id }),
        encodeId('149'),
      );
      expect(component['positioning'].resumeAfter).toBeUndefined();
    }
    if (latest) {
      expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
      expect(component['positioning'].followingLatest()).toBe(true);
      incoming.next({ ...testMessage, id: encodeId('150'), clientGeneratedId: 'arrival-150' });
      fixture.detectChanges();
      await fixture.whenStable();
      expect(scroll.scrollTop).toBe(1940);
    } else {
      if (!ack) expect(saved.get()).toEqual({ after: encodeId('149') });
      expect(scroll.scrollTop).toBe((150 - 125) * 40 - (via === 'thread' ? 100 : 0));
      expect(component['positioning'].followingLatest()).toBe(false);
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
        expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('147'));
        page.flush(historyPage(newer));
      } else calibration.flush(historyPage([...previous, ...newer]));
      await renderHistory();
      if (empty) {
        expect(component['positioning'].visibleScrollAnchor).toBeUndefined();
        expect(scroll.scrollTop).toBe(0);
      } else if (newer.length) {
        expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId(String(through + 1)));
        expect(scroll.scrollTop).toBe(previous.length * 40);
        expect(component['positioning'].followingLatest()).toBe(false);
      } else {
        expect(component['positioning'].visibleScrollAnchor?.visibleThrough).toBe(encodeId('146'));
        expect(component['positioning'].followingLatest()).toBe(true);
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
      expect(component['positioning'].position()).toMatchObject({ messageId: encodeId('147') });
      const fallback = component['conversation'].items().find((row) => row.id === encodeId('148'))!;
      events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...fallback, isDeleted: true } });
      fixture.detectChanges();
      await renderHistory();
      if (newer) {
        expect(mark).not.toHaveBeenCalled();
        expect(component['positioning'].position()).toMatchObject({ messageId: encodeId('147') });
        newer.flush(historyPage(unreadRows(150, 160)));
        await paging.mock.results.at(-1)!.value;
        await fixture.whenStable();
      }
      await component['history'].positionAndRead();
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('149'));
      expect(component['positioning'].position()).toBeUndefined();
      component['reads'].flushReadProgress();
      expect(mark).toHaveBeenCalledExactlyOnceWith(testChat.id, encodeId('150'));
      peer.expectNone('messages.list');
    },
  );

  it.each([25, 580])('restores only a valid saved offset without a recent window (%s)', async (offset) => {
    await openHistoryForResume(300);
    vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ messageId: encodeId('110'), offset });
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
      const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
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
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('150'));
      expect(component['positioning'].followingLatest()).toBe(false);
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
      const anchor = component['positioning'].visibleScrollAnchor;
      expect(anchor?.messageId).toBe(encodeId('147'));
      component.ionViewDidLeave();
      enterHistory();

      let replacement = await peer.expectAsync('messages.list', {
        chatId: wireChat.id,
        max: 50,
        ...(pending ? { around: '149' } : {}),
      });
      await component['history'].positionAndRead();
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
      expect(component['positioning'].visibleScrollAnchor).toEqual(anchor);
      if (!focusBeforeResponse) setWindowFocus(true);
      await component['history'].positionAndRead();
      expect(scroll.scrollTop).toBe(1900 - (first - 100) * 40);
      expect(saved).not.toHaveBeenCalled();

      const arrival = { ...testMessage, id: encodeId(String(last + 1)), clientGeneratedId: 'after-resume' };
      incoming.next(arrival);
      fixture.detectChanges();
      await fixture.whenStable();
      if (last === 149) expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
      else {
        expect(component['positioning'].visibleScrollAnchor).toEqual(anchor);
        expect(component['history'].showDownButton()).toBe(true);
      }
    },
  );

  it.each([false, true])(
    'fills a tall paused viewport before replacing its rows (refocus first: %s)',
    async (early) => {
      pauseFollowingOnBlur.set(true);
      setRead(0, encodeId('149'));
      await openHistoryForResume(720, { viewportHeight: 1280 });
      const anchor = component['positioning'].visibleScrollAnchor;
      expect(anchor).toMatchObject({ messageId: encodeId('118'), visibleThrough: encodeId('149') });
      component.ionViewDidLeave();
      enterHistory();

      const tail = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50 });
      await component['history'].positionAndRead();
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
      await component['history'].positionAndRead();
      expect(scroll.scrollTop).toBe(720);
      expect(component['positioning'].visibleScrollAnchor).toEqual(anchor);
      peer.expectNone('messages.list');
    },
  );

  it.each(['enough rows', 'user scrolls', 'no newer rows'] as const)(
    'continues a clamped viewport restore (%s)',
    async (outcome) => {
      const conversation = component['conversation'];
      const rowHeight = () => (conversation.items()[0]?.message === 'short' ? 30 : 40);
      await openHistoryForResume(720, { viewportHeight: 1280, rowHeight });
      const anchor = component['positioning'].visibleScrollAnchor!;
      expect(anchor).toMatchObject({ messageId: encodeId('118'), offset: 40, visibleThrough: encodeId('149') });
      const viewport = component['history']['replaceViewport'](anchor);

      const replacement = conversation.open(viewport.around, false, false, viewport);
      peer.expect('messages.list', { chatId: wireChat.id, max: 50, around: '118' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: resumeRows(100, 149).map((row) => ({ ...row, message: 'short' })),
        newerCursor: '149',
      });
      expect(await replacement).toBe(LoadResult.Success);
      await component['history'].positionAndRead();
      const newer = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '149' });
      expect(component['positioning'].position()).toEqual({ ...anchor, lastRequestedCursor: encodeId('149') });
      expect(anchor).not.toHaveProperty('lastRequestedCursor');
      await component['history'].positionAndRead();
      peer.expectNone('messages.list');
      expect(scroll.scrollTop).toBe(220);
      if (outcome === 'user scrolls') {
        component['scroll']['noteReadingScroll'](new WheelEvent('wheel', { deltaY: -100 }), scroll);
        scroll.scrollTop = 120;
        await component['scroll'].trackScroll(true);
        expect(component['positioning'].position()).toBeUndefined();
      }
      if (outcome === 'no newer rows') conversation.receive({ ...testMessage, id: encodeId('150') });
      newer.flush({
        chatSettings: { showMembershipMessages: true },
        messages: outcome === 'no newer rows' ? [] : resumeRows(150, 199),
      });
      await renderHistory();
      await component['history'].positionAndRead();
      expect(component['positioning'].position()).toBeUndefined();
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
      await component['history'].goTo({ type: ConversationTargetKind.Latest });
      await fixture.whenStable();
      expect(component['positioning'].followingLatest()).toBe(true);
      const anchor = component['positioning'].visibleScrollAnchor;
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
        expect(component['positioning'].viewportConfirmed()).toBe(false);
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
      await component['history'].positionAndRead();
      setWindowFocus(true);
      await fixture.whenStable();
      await component['history'].positionAndRead();
      expect(component['positioning'].viewportConfirmed()).toBe(true);
      expect(component['reads'].canObserveReadProgress()).toBe(true);
      expect(component['positioning'].followingLatest()).toBe(last === 149);
      expect(component['history'].showDownButton()).toBe(last !== 149);
      expect(component['positioning'].visibleScrollAnchor).toEqual(anchor);
      expect(scroll.scrollTop).toBe(top);
    },
  );

  it.each([false, true])(
    'pages past a recalled continuation before confirming the viewport (interrupted: %s)',
    async (interrupted) => {
      await openHistoryForResume(300);
      vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ after: encodeId('149') });
      const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
      (await historyAround('149')).flush(historyPage(unreadRows(125, 174), { newerCursor: '174' }));
      expect(await opening).toBe(LoadResult.Success);
      for (const row of component['conversation'].items().slice(25))
        events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
      fixture.detectChanges();
      let page = await peer.expectAsync('messages.list', nextUnreadPage);
      if (interrupted) {
        const jump = component['history'].navigateReply(encodeId('300'));
        const request = await historyAround('300');
        request.flush(historyPage(resumeRows(301, 324)));
        expect(await jump).toBe(LoadResult.Missing);
        page.flush(historyPage(unreadRows(190, 224)));
        page = await peer.expectAsync('messages.list', nextUnreadPage);
      }
      expect(component['positioning'].viewportConfirmed()).toBe(false);
      page.flush(historyPage(unreadRows(175, 224)));
      await renderHistory();
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('175'));
      expect(component['positioning'].viewportConfirmed()).toBe(true);
    },
  );

  it('keeps the current window when a remote reaction was withdrawn', async () => {
    await openHistoryForResume(300);
    expect(component['positioning'].viewportConfirmed()).toBe(true);
    component['attention']['applyReactionSnapshot']([encodeId('210')]);
    const jumping = component['attention'].jumpToNextReaction();
    const req = await historyAround('210');
    req.flush(historyPage(resumeRows(185, 234), { olderCursor: '185', newerCursor: '234' }));
    await jumping;
    await renderHistory();
    expect({
      first: decodeId(component['conversation'].items()[0].id),
      targets: component['attention']['reactionTargets']().length,
      confirmed: component['positioning'].viewportConfirmed(),
      down: component['history'].showDownButton(),
      read: component['reads'].canObserveReadProgress(),
    }).toEqual({ first: '100', targets: 0, confirmed: true, down: true, read: true });
    expect(component['conversation'].error()).toBeUndefined();
    expect(scroll.scrollTop).toBe(300);
  });

  it.each([false, true])('resumes the pending position when an explicit jump fails (network: %s)', async (network) => {
    await openHistoryForResume(300);
    vi.spyOn(TestBed.inject(ReadingPositions), 'get').mockResolvedValue({ messageId: encodeId('175') });
    const opening = component['history'].goTo({ type: ConversationTargetKind.Resume });
    (await historyAround('175')).flush(historyPage(resumeRows(150, 199)));
    expect(await opening).toBe(LoadResult.Success);
    expect(component['positioning'].viewportConfirmed()).toBe(false);
    const jumping = component['history'].navigateReply(encodeId('210'));
    const req = await historyAround('210');
    if (network) req.error(RpcErrorCode.Unavailable);
    else req.flush(historyPage(resumeRows(211, 234)));
    expect(await jumping).toBe(network ? LoadResult.Failed : LoadResult.Missing);
    await renderHistory();
    expect({
      confirmed: component['positioning'].viewportConfirmed(),
      down: component['history'].showDownButton(),
      read: component['reads'].canObserveReadProgress(),
      top: scroll.scrollTop,
    }).toEqual({ confirmed: true, down: true, read: true, top: 1000 });
  });

  it('restores the last measured viewport if a jump target disappears before render', async () => {
    await openHistoryForResume(300);
    const anchor = component['positioning'].visibleScrollAnchor;
    const jump = component['history'].navigateReply(encodeId('160'));
    const req = await historyAround('160');
    req.flush(historyPage(resumeRows(100, 160)));
    expect(await jump).toBe(LoadResult.Success);
    const row = component['conversation'].items().at(-1)!;
    events.next({ type: ServerWsMessageType.messageDeleted, payload: { ...row, isDeleted: true } });
    fixture.detectChanges();
    await renderHistory();
    expect(component['positioning'].viewportConfirmed()).toBe(true);
    expect(component['positioning'].visibleScrollAnchor).toEqual(anchor);
    expect(component['reads'].canObserveReadProgress()).toBe(true);
  });

  it.each([
    { timing: 'before', retry: true },
    { timing: 'during', retry: false },
  ])(
    'restores the retained viewport after sync $timing the transition to a thread (retry: $retry)',
    async ({ timing, retry }) => {
      await openHistoryForResume(1900);
      await component['history'].goTo({ type: ConversationTargetKind.Latest });
      await fixture.whenStable();
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('147'));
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
      await component['history'].positionAndRead();
      let requestId = 2;
      const around = () =>
        peer.expectAsync('messageSync.page', { chatId: wireChat.id, max: 50, around: '147', requestId });
      if (retry) {
        (await around()).error(RpcErrorCode.Unavailable);
        await fixture.whenStable();
        await component['history'].positionAndRead();
        peer.expectNone('messageSync.page');
        expect(component['positioning'].viewportConfirmed()).toBe(false);
        requestId++;
        component['history'].retry();
      }
      const page = await around();
      expect(component['reads'].canObserveReadProgress()).toBe(false);
      response(requestId, 136, 160, otherSender);
      page.flush({});
      await renderHistory();
      expect(component['positioning'].visibleScrollAnchor?.messageId).toBe(encodeId('147'));
      expect(component['positioning'].viewportConfirmed()).toBe(true);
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
      expect(component['positioning'].visibleScrollAnchor).toMatchObject({ messageId: encodeId('100') });

      component.ionViewDidLeave();
      enterHistory();
      const replacement = await historyAround('100');
      await component['history'].positionAndRead();
      if (destination === 'back from bottom') {
        await scrollHistoryTo(scroll.scrollHeight);
        expect(component['positioning'].atBottom()).toBe(true);
      }
      if (nearBottom) startReadingScroll(scroll.scrollHeight - 120);
      else await scrollHistoryTo(atLatest ? scroll.scrollHeight : (145 - 100) * 40 + 8);
      expect(component['positioning'].atBottom()).toBe(atLatest);
      expect(save).not.toHaveBeenCalledWith(expect.anything(), undefined);
      replacement.flush(historyPage(resumeRows(75, 125), { olderCursor: '75', newerCursor: '125' }));
      const recentered = await historyAround(anchorId);
      if (nearBottom) await component['history'].onScrollEnd();
      const anchor = component['positioning'].visibleScrollAnchor;
      expect(anchor?.resumeAfter).toBe(atLatest ? encodeId('149') : undefined);
      expect(component['conversation'].items().at(0)?.id).toBe(encodeId('100'));
      const first = atLatest ? 110 : 120;
      const last = atLatest || nearBottom ? 159 : 149;
      recentered.flush(historyPage(resumeRows(first, last), { olderCursor: String(first) }));
      await renderHistory();
      expect(component['conversation'].items().at(0)?.id).toBe(encodeId(String(first)));
      expect(component['conversation'].items().at(-1)?.id).toBe(encodeId(String(last)));
      expect(component['positioning'].visibleScrollAnchor).toEqual({ ...anchor, resumeAfter: undefined });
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
      expect(component['positioning'].atBottom()).toBe(false);
      component.ionViewDidLeave();
      component.ionViewWillEnter();
      fixture.detectChanges();

      const params = { chatId: wireChat.id, max: 50 };
      const request = await peer.expectAsync('messages.list', params);
      expect(component['conversation'].provisional()).toBe(true);
      expect(fixture.nativeElement.querySelector('[data-message-id="149"]')).not.toBeNull();
      request.error(RpcErrorCode.Unavailable);
      await vi.waitFor(() => expect(component['conversation'].error()).toBe(ConversationError.Open));
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-message-id="149"]')).not.toBeNull();

      component['history'].retry();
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
});
