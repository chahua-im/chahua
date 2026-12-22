import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { ModalController } from '@ionic/angular';
import { vi } from 'vitest';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testChat, wireChat, wireMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../blocked-group-messages';
import { ChatThreads } from './chat-threads';

const threadParams = (chatId = wireChat.id, cursor?: string) => ({
  chatId,
  limit: 50,
  order: 'newest',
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
  function open() {
    const fixture = TestBed.createComponent(ChatThreads);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('group', true);
    fixture.detectChanges();
    return fixture;
  }

  it('renders thread roots in backend newest order, including recalled roots', async () => {
    const fixture = open();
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
    expect(rows[1].textContent).toContain('话题');
    expect(rows[1].textContent).not.toContain('消息已删除');
    peer.expectNone('messages.list');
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
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [{ ...topic }], nextCursor: '100' });
    await fixture.whenStable();
    fixture.detectChanges();
    const infinite = fixture.nativeElement.querySelector('ion-infinite-scroll');
    const complete = vi.fn().mockResolvedValue(undefined);
    infinite.complete = complete;
    infinite.dispatchEvent(new CustomEvent('ionInfinite'));
    peer.expect('threads.listForChat', threadParams(wireChat.id, '100')).flush({
      threads: [{ ...topic, id: '99' }],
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
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [{ ...topic }], nextCursor: '100' });
    await fixture.whenStable();
    const component = fixture.componentInstance;
    const next = component['load'](true);
    peer.expect('threads.listForChat', threadParams(wireChat.id, '100')).error(1503);
    await next;
    expect(component['items']()).toHaveLength(1);
    expect(component['cursor']()).toBe(encodeId('100'));
    expect(component['error']()).toBe(true);
    const retry = component['load'](true);
    peer.expect('threads.listForChat', threadParams(wireChat.id, '100')).flush({ threads: [{ ...topic, id: '99' }] });
    await retry;
    expect(component['items']()).toHaveLength(2);
    expect(component['error']()).toBe(false);
  });

  it('keeps known rows during refresh and retries the first page rather than the retained cursor', async () => {
    const fixture = open();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic], nextCursor: '100' });
    await fixture.whenStable();
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('app-chat-list-item');
    const refreshing = fixture.componentInstance['load']();
    const refresh = peer.expect('threads.listForChat', threadParams());
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-chat-list-item')).toBe(row);
    expect(fixture.nativeElement.querySelector('.page-loading')).toBeNull();
    refresh.error(1503);
    await refreshing;
    fixture.detectChanges();
    fixture.nativeElement.querySelector('app-load-error ion-button').click();
    peer.expect('threads.listForChat', threadParams()).flush({
      threads: [{ ...topic, message: 'Updated root' }],
      nextCursor: null,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-chat-list-item')).toBe(row);
    expect(row.textContent).toContain('Updated root');
    expect(fixture.nativeElement.querySelector('ion-infinite-scroll')).toBeNull();
  });

  it('clears revoked content and rejects an older successful response', async () => {
    const fixture = open();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [topic], nextCursor: '100' });
    await fixture.whenStable();
    const olderLoad = fixture.componentInstance['load']();
    const older = peer.expect('threads.listForChat', threadParams());
    const currentLoad = fixture.componentInstance['load']();
    peer.expect('threads.listForChat', threadParams()).error(1003);
    await currentLoad;
    older.flush({ threads: [topic], nextCursor: '100' });
    await olderLoad;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-chat-list-item')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-infinite-scroll')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-load-error')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-load-error ion-button')).toBeNull();
  });

  it('cancels prior chat reads and ignores them after the scope changes or is destroyed', async () => {
    const fixture = open();
    const previous = peer.expect('threads.listForChat', threadParams());
    fixture.componentRef.setInput('chatId', encodeId('200'));
    fixture.detectChanges();
    previous.flush({ threads: [topic] });
    peer.expect('threads.listForChat', threadParams('200')).flush({ threads: [{ ...topic, chatId: '200' }] });
    await fixture.whenStable();
    expect(fixture.componentInstance['items']()[0].chatId).toBe(encodeId('200'));
    const request = fixture.componentInstance['load']();
    const pending = peer.expect('threads.listForChat', threadParams('200'));
    fixture.destroy();
    pending.flush({ threads: [{ ...topic, chatId: '200' }] });
    await request;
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
