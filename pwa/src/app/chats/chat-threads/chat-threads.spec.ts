import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { ModalController } from '@ionic/angular';
import { vi } from 'vitest';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testChat, wireChat, wireMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../blocked-group-messages';
import { ChatDatePipe } from '../chat-date.pipe';
import { ChatThreads } from './chat-threads';

const threadParams = (chatId = wireChat.id, cursor?: string) => ({
  chatId,
  limit: 50,
  order: 'recent',
  includeLastReply: true,
  ...(cursor == null ? {} : { cursor }),
});
let topic = { ...wireMessage, threadInfo: { replyCount: 4 } };

describe('ChatThreads', () => {
  let peer: RpcTestPeer;
  const modals = { getTop: vi.fn().mockResolvedValue(undefined), dismiss: vi.fn().mockResolvedValue(true) };
  beforeEach(() => {
    topic = { ...wireMessage, threadInfo: { replyCount: 4 } };
    TestBed.configureTestingModule({
      providers: [provideRpcTesting(), provideRouter([]), { provide: ModalController, useValue: modals }],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => peer.verify());
  function open(group = true) {
    const fixture = TestBed.createComponent(ChatThreads);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('group', group);
    fixture.detectChanges();
    return fixture;
  }

  function selectOrder(segment: HTMLIonSegmentElement, value: string) {
    // Ionic selects the tab before emitting, even if the request fails before the next render.
    segment.value = value;
    segment.dispatchEvent(new CustomEvent('ionChange', { detail: { value } }));
  }

  it('renders thread roots in backend recent order, including recalled roots', async () => {
    const fixture = open();
    expect(fixture.nativeElement.querySelector('app-detail-list-skeleton .chat-entry')).not.toBeNull();
    peer.expect('threads.listForChat', threadParams()).flush({
      threads: [
        { ...topic, id: '102', message: '当前话题' },
        { ...topic, id: '101', isDeleted: true, message: undefined },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['items']().map((root) => root.id)).toEqual([encodeId('102'), encodeId('101')]);
    const rows = fixture.nativeElement.querySelectorAll('app-chat-list-item');
    expect(rows[0].textContent).toContain('当前话题');
    expect(rows[0].textContent).toContain('4 条回复');
    expect(rows[1].textContent).toContain('原消息已撤回');
    expect(rows[1].textContent).not.toContain('消息已删除');
    peer.expectNone('messages.list');
  });

  it('shares history ordering and previews with DMs without group blocking or heat', async () => {
    const fixture = open(false);
    const hides = vi.spyOn(TestBed.inject(BlockedGroupMessages), 'hidesThreadPreview').mockReturnValue(true);
    const lastReply = { ...wireMessage, id: '205', message: 'Private reply' };
    const until = new Date(Date.now() + 60000).toISOString();
    const activity = { lastReplyAt: lastReply.createdAt, hotUntil: until, activeUntil: until };
    peer.expect('threads.listForChat', threadParams()).flush({
      threads: [{ ...topic, threadInfo: { replyCount: 4, lastReply, activity } }],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('app-chat-list-item');
    expect(row.textContent).toContain(topic.message);
    expect(row.querySelector('.last-reply').textContent).toContain(lastReply.message);
    expect(row.querySelector('[slot=title] ion-icon')).toBeNull();
    expect(hides).not.toHaveBeenCalled();
    const segment = fixture.nativeElement.querySelector('ion-segment');
    const options: HTMLIonSegmentButtonElement[] = Array.from(segment.querySelectorAll('ion-segment-button'));
    expect(options.map((button) => button.value)).toEqual(['recent', 'mostReplies', 'newest']);
    expect(options.map((button) => button.textContent.trim())).toEqual(['最近活跃', '最多回复', '最近开启']);
    for (const value of ['mostReplies', 'newest']) {
      selectOrder(segment, value);
      peer.expect('threads.listForChat', { ...threadParams(), order: value }).flush({ threads: [topic] });
      await fixture.whenStable();
    }
    peer.expectNone('threadDiscovery.snapshot');
  });

  it('shows the initial message time only while the newest results are displayed', async () => {
    const fixture = open();
    const lastReply = { ...wireMessage, id: '205', createdAt: '2026-10-14T12:00:00Z', message: 'Latest' };
    const page = { threads: [{ ...topic, threadInfo: { replyCount: 4, lastReply } }] };
    const date = TestBed.runInInjectionContext(() => new ChatDatePipe());
    const timestamp = () => fixture.nativeElement.querySelector('.timestamp').textContent.trim();
    peer.expect('threads.listForChat', threadParams()).flush(page);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(timestamp()).toBe(date.transform(lastReply.createdAt));
    const segment = fixture.nativeElement.querySelector('ion-segment');
    selectOrder(segment, 'newest');
    fixture.detectChanges();
    expect(timestamp()).toBe(date.transform(lastReply.createdAt));
    peer.expect('threads.listForChat', { ...threadParams(), order: 'newest' }).flush(page);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(timestamp()).toBe(date.transform(topic.createdAt));
    expect(fixture.nativeElement.querySelector('.last-reply').textContent).toContain(lastReply.message);
    selectOrder(segment, 'mostReplies');
    fixture.detectChanges();
    expect(timestamp()).toBe(date.transform(topic.createdAt));
    peer.expect('threads.listForChat', { ...threadParams(), order: 'mostReplies' }).flush(page);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(timestamp()).toBe(date.transform(lastReply.createdAt));
  });

  it('keeps visible rows while switching and ignores superseded sort results', async () => {
    const fixture = open();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic], nextCursor: 'r:123:100' });
    await fixture.whenStable();
    fixture.detectChanges();
    const segment = fixture.nativeElement.querySelector('ion-segment');
    selectOrder(segment, 'newest');
    const previous = peer.expect('threads.listForChat', { ...threadParams(), order: 'newest' });
    expect(fixture.componentInstance['items']()).toHaveLength(1);
    expect(fixture.componentInstance['cursor']()).toBe('r:123:100');
    selectOrder(segment, 'mostReplies');
    peer.expect('threads.listForChat', { ...threadParams(), order: 'mostReplies' }).flush({
      threads: [{ ...topic, message: 'Most replies' }],
      nextCursor: 'c:4:100',
    });
    previous.flush({ threads: [] });
    await fixture.whenStable();
    expect(fixture.componentInstance['items']()[0].message).toBe('Most replies');
    expect(fixture.componentInstance['cursor']()).toBe('c:4:100');
  });

  it('restores the selected order and retries a failed sort without sending the displayed cursor', async () => {
    const fixture = open();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic], nextCursor: 'r:123:100' });
    await fixture.whenStable();
    fixture.detectChanges();
    const root = fixture.nativeElement;
    const segment = root.querySelector('ion-segment');
    const original = root.querySelector('app-chat-list-item');
    expect(segment.closest('.detail-filters')).not.toBeNull();
    const params = { ...threadParams(), order: 'mostReplies' };
    selectOrder(segment, 'mostReplies');
    fixture.detectChanges();
    expect(segment.value).toBe('mostReplies');
    expect(root.querySelector('app-chat-list-item')).toBe(original);
    expect(root.querySelector('app-detail-list-skeleton')).toBeNull();
    peer.expect('threads.listForChat', params).error(1503);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(segment.value).toBe('recent');
    expect(root.querySelector('app-chat-list-item')).toBe(original);
    expect(fixture.componentInstance['cursor']()).toBe('r:123:100');
    expect(root.querySelector('ion-infinite-scroll')).not.toBeNull();
    const retry = root.querySelector('ion-segment + app-load-error ion-button');
    retry.click();
    peer
      .expect('threads.listForChat', params)
      .flush({ threads: [{ ...topic, message: 'Most replies' }], nextCursor: 'c:4:100' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(segment.value).toBe('mostReplies');
    expect(root.querySelector('app-chat-list-item')).toBe(original);
    expect(original.textContent).toContain('Most replies');
    expect(fixture.componentInstance['cursor']()).toBe('c:4:100');
    expect(root.querySelector('app-load-error')).toBeNull();
  });

  it('can reselect a failed order, cancel it and continue the original page', async () => {
    const fixture = open(false);
    const component = fixture.componentInstance;
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic], nextCursor: 'r:123:100' });
    await fixture.whenStable();
    fixture.detectChanges();
    const params = { ...threadParams(), order: 'newest' };
    const segment = fixture.nativeElement.querySelector('ion-segment');
    selectOrder(segment, 'newest');
    peer.expect('threads.listForChat', params).error(1503);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(segment.value).toBe('recent');
    selectOrder(segment, 'newest');
    const stale = peer.expect('threads.listForChat', params);
    // Cancel after the response arrives but before its continuation updates the visible rows.
    stale.flush({ threads: [] });
    selectOrder(segment, 'recent');
    await fixture.whenStable();
    expect(component['items']()).toHaveLength(1);
    const next = component['load'](true);
    peer
      .expect('threads.listForChat', threadParams(wireChat.id, 'r:123:100'))
      .flush({ threads: [{ ...topic, id: '90' }] });
    await next;
    expect(component['items']()).toHaveLength(2);
    expect(component['failedOrder']()).toBeUndefined();
  });

  it('clears rows and retry controls on loss of access even if an earlier sort succeeds late', async () => {
    const fixture = open();
    const component = fixture.componentInstance;
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic], nextCursor: 'r:123:100' });
    await fixture.whenStable();
    fixture.detectChanges();
    const root = fixture.nativeElement;
    const segment = root.querySelector('ion-segment');
    selectOrder(segment, 'newest');
    const older = peer.expect('threads.listForChat', { ...threadParams(), order: 'newest' });
    selectOrder(segment, 'mostReplies');
    peer.expect('threads.listForChat', { ...threadParams(), order: 'mostReplies' }).error(1003);
    await fixture.whenStable();
    older.flush({ threads: [topic], nextCursor: '100' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['items']()).toHaveLength(0);
    expect(component['cursor']()).toBeUndefined();
    expect(component['failedOrder']()).toBeUndefined();
    expect(component['retryable']()).toBe(false);
    expect(root.querySelector('app-chat-list-item')).toBeNull();
    expect(root.querySelector('ion-infinite-scroll')).toBeNull();
    expect(root.querySelector('app-load-error')).not.toBeNull();
    expect(root.querySelector('app-load-error ion-button')).toBeNull();
  });

  it('displays the last reply under recalled roots and independently hides blocked replies', async () => {
    const fixture = open();
    const reply = { ...wireMessage, id: '202', message: 'Latest', sender: { ...wireMessage.sender, name: 'Author' } };
    vi.spyOn(TestBed.inject(BlockedGroupMessages), 'hides').mockImplementation((m) => m.sender.name === 'Hidden');
    peer.expect('threads.listForChat', threadParams()).flush({
      threads: [
        { ...topic, isDeleted: true, message: undefined, threadInfo: { replyCount: 4, lastReply: reply } },
        {
          ...topic,
          id: '203',
          threadInfo: {
            replyCount: 2,
            lastReply: { ...reply, id: '204', message: 'Secret', sender: { ...reply.sender, name: 'Hidden' } },
          },
        },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const rows = fixture.nativeElement.querySelectorAll('app-chat-list-item');
    expect(rows[0].textContent).toContain('原消息已撤回');
    expect(rows[0].querySelector('.last-reply .author').textContent).toContain('Author');
    expect(rows[0].querySelector('.last-reply app-message-preview').textContent).toContain('Latest');
    expect(rows[1].textContent).toContain('[已屏蔽的消息]');
    expect(rows[1].textContent).not.toMatch(/Hidden|Secret/);
    peer.expectNone('messages.list');
  });

  it('downgrades heat at the supplied deadlines without refetching the page', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const fixture = open();
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      const activity = { lastReplyAt: at(0), hotUntil: at(1000), warmUntil: at(2000), activeUntil: at(3000) };
      peer
        .expect('threads.listForChat', threadParams())
        .flush({ threads: [{ ...topic, threadInfo: { replyCount: 8, activity } }] });
      await Promise.resolve();
      fixture.detectChanges();
      const badge = () => fixture.nativeElement.querySelector('[slot=title] ion-icon');
      expect(badge().color).toBe('danger');
      vi.advanceTimersByTime(1000);
      fixture.detectChanges();
      expect(badge().color).toBe('warning');
      vi.advanceTimersByTime(1000);
      fixture.detectChanges();
      expect(badge()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the reply count and topic row when a group root is blocked', async () => {
    const fixture = open();
    vi.spyOn(TestBed.inject(BlockedGroupMessages), 'hides').mockReturnValue(true);
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic] });
    await fixture.whenStable();
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('app-chat-list-item');
    expect(row.textContent).toContain('[已屏蔽的消息]');
    expect(row.textContent).toContain('4 条回复');
    expect(row.textContent).not.toContain(topic.sender.name);
    fixture.componentRef.setInput('group', false);
    fixture.detectChanges();
    expect(row.textContent).toContain(topic.message);
  });

  it('uses the returned cursor for continuation and removes infinite scroll at null', async () => {
    const fixture = open();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [{ ...topic }], nextCursor: 'r:123:100' });
    await fixture.whenStable();
    fixture.detectChanges();
    const infinite = fixture.nativeElement.querySelector('ion-infinite-scroll');
    const complete = vi.fn().mockResolvedValue(undefined);
    infinite.complete = complete;
    infinite.dispatchEvent(new CustomEvent('ionInfinite'));
    peer.expect('threads.listForChat', threadParams(wireChat.id, 'r:123:100')).flush({
      threads: [topic, { ...topic, id: '99' }],
      nextCursor: null,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(complete).toHaveBeenCalledOnce();
    expect(fixture.componentInstance['items']()).toHaveLength(2);
    expect(fixture.componentInstance['cursor']()).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-infinite-scroll')).toBeNull();
  });

  it('keeps loaded topics and the cursor after a failed continuation', async () => {
    const fixture = open();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [{ ...topic }], nextCursor: 'r:123:100' });
    await fixture.whenStable();
    const component = fixture.componentInstance;
    const next = component['load'](true);
    peer.expect('threads.listForChat', threadParams(wireChat.id, 'r:123:100')).error(1503);
    await next;
    expect(component['items']()).toHaveLength(1);
    expect(component['cursor']()).toBe('r:123:100');
    expect(component['error']()).toBe(true);
    const retry = component['load'](true);
    peer
      .expect('threads.listForChat', threadParams(wireChat.id, 'r:123:100'))
      .flush({ threads: [{ ...topic, id: '99' }] });
    await retry;
    expect(component['items']()).toHaveLength(2);
    expect(component['error']()).toBe(false);
  });

  it('retries a failed initial page from the error button', async () => {
    const fixture = open();
    const root = fixture.nativeElement;
    peer.expect('threads.listForChat', threadParams()).error(1503);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('app-detail-empty')).toBeNull();
    root.querySelector('app-load-error ion-button').click();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('app-chat-list-item').textContent).toContain(topic.message);
    expect(root.querySelector('app-load-error')).toBeNull();
  });

  it('cancels prior chat reads and ignores them after the scope changes or is destroyed', async () => {
    const fixture = open();
    const previous = peer.expect('threads.listForChat', threadParams());
    fixture.componentRef.setInput('chatId', encodeId('200'));
    fixture.detectChanges();
    previous.flush({ threads: [topic] });
    peer.expect('threads.listForChat', threadParams('200')).flush({ threads: [{ ...topic, chatId: '200' }] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['items']()[0].chatId).toBe(encodeId('200'));
    selectOrder(fixture.nativeElement.querySelector('ion-segment'), 'newest');
    const pending = peer.expect('threads.listForChat', { ...threadParams('200'), order: 'newest' });
    fixture.destroy();
    pending.flush({ threads: [] });
    await Promise.resolve();
    expect(fixture.componentInstance['items']()[0].chatId).toBe(encodeId('200'));
  });

  it('opens the selected topic after dismissing the information modal', async () => {
    const fixture = open();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [{ ...topic }] });
    await fixture.whenStable();
    modals.getTop.mockResolvedValueOnce({});
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    await fixture.componentInstance['open'](fixture.componentInstance['items']()[0]);
    expect(modals.dismiss).toHaveBeenCalledWith(undefined, 'navigate');
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', wireMessage.id]);
  });
});
