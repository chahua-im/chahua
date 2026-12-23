import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router, RouterLink } from '@angular/router';
import { vi } from 'vitest';
import { GroupKind } from '../../../generated/models';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testChat, testMessage, wireChat, wireMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { toMessagePreview } from '../../messages/message-change';
import { MessageSync } from '../../messages/message-sync';
import { ActiveThreadsPage } from './active-threads.page';

describe('ActiveThreadsPage', () => {
  it('skips discovery on a direct link to a known DM', () => {
    TestBed.configureTestingModule({ providers: [provideRpcTesting(), provideRouter([])] });
    const peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm }]);
    const fixture = TestBed.createComponent(ActiveThreadsPage);
    fixture.componentRef.setInput('id', wireChat.id);
    TestBed.inject(MessageSync).discovery.resumed();
    fixture.detectChanges();
    TestBed.tick();
    peer.expectNone('threadDiscovery.snapshot');
    expect(fixture.nativeElement.querySelector('app-load-error')).not.toBeNull();
    peer.verify();
  });

  function open() {
    TestBed.configureTestingModule({ providers: [provideRpcTesting(), provideRouter([])] });
    const peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    const fixture = TestBed.createComponent(ActiveThreadsPage);
    fixture.componentRef.setInput('id', wireChat.id);
    const discovery = TestBed.inject(MessageSync).discovery;
    discovery.resumed();
    fixture.detectChanges();
    TestBed.tick();
    const request = peer.expect('threadDiscovery.snapshot');
    const now = Date.now();
    const date = (ms: number) => new Date(now + ms).toISOString();
    const activity = { lastReplyAt: date(0), activeUntil: date(150000) };
    const item = { threadRootId: testMessage.id, rootPreview: toMessagePreview(testMessage), replyCount: 7, activity };
    const removed = {
      ...item,
      threadRootId: encodeId('101'),
      rootPreview: null,
      activity: { ...activity, lastReplyAt: date(-1000) },
    };
    discovery.receive(
      {
        chatId: testChat.id,
        at: 'a',
        requestId: Number(request.params?.['requestId']),
        serverNow: date(0),
        items: [removed, item],
      },
      'a',
    );
    request.flush({});
    fixture.detectChanges();
    return { fixture, peer, discovery, activity, date };
  }

  it('keeps blocked and withdrawn roots reachable without revealing sender details', () => {
    const { fixture, peer, discovery } = open();
    const root: HTMLElement = fixture.nativeElement;
    const rows = root.querySelectorAll('app-chat-list-item');
    expect(rows[0].textContent).toContain(testMessage.message);
    expect(rows[1].textContent).toContain('消息已删除');
    const link = fixture.debugElement.query(By.css('ion-item')).injector.get(RouterLink).urlTree!;
    expect(TestBed.inject(Router).serializeUrl(link)).toBe(`/chats/chat/${wireChat.id}/thread/${wireMessage.id}`);
    vi.spyOn(TestBed.inject(BlockedGroupMessages), 'hides').mockReturnValue(true);
    discovery.refreshTime();
    fixture.detectChanges();
    expect(rows[0].textContent).toContain('已屏蔽');
    expect(rows[0].textContent).not.toContain(testMessage.sender.name);
    expect(rows[0].textContent).not.toContain(testMessage.message);
    expect(rows[0].textContent).toContain('7 条回复');
    discovery.invalidate(testChat.id, true, true);
    fixture.detectChanges();
    expect(root.querySelectorAll('app-chat-list-item')).toHaveLength(0);
    peer.verify();
  });

  it('holds row order while reading, resumes recency order at the top and stops even in a detached view', async () => {
    const { fixture, peer, discovery, activity, date } = open();
    const page = fixture.componentInstance;
    page['scrolled'].set(true);
    fixture.detectChanges();
    discovery.apply({
      chatId: testChat.id,
      from: 'a',
      to: 'b',
      changes: [
        {
          kind: 'upsert',
          appeared: false,
          message: {
            ...testMessage,
            id: encodeId('101'),
            isDeleted: true,
            threadInfo: { replyCount: 19, activity: { ...activity, lastReplyAt: date(100) } },
          },
        },
      ],
    });
    fixture.detectChanges();
    expect(page['items']()?.[1].replyCount).toBe(19);
    page['scrolled'].set(false);
    fixture.detectChanges();
    expect(page['items']()?.[0].replyCount).toBe(19);
    fixture.changeDetectorRef.detach();
    page.ionViewDidLeave();
    TestBed.tick();
    await Promise.resolve();
    const stop = peer.expect('threadDiscovery.snapshot');
    expect(stop.params?.['stop']).toBe(true);
    stop.flush({});
    peer.verify();
  });
});
