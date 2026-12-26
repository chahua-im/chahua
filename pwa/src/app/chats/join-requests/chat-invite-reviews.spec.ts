import { AccountStorage, AccountStore } from '../../storage/account-storage';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { mockRealtime, testUser } from '../../api/testing';
import { SessionStore } from '../../session/session-store';
import { InviteJoinRequestDecision, ServerWsMessageType, type ServerWsMessage } from '../../../generated/models';
import { JoinRequestInbox } from './join-request-inbox';
import { ChatInviteReviews } from './chat-invite-reviews';

it('keeps loaded applications during a refresh and removes only the reviewed row', async () => {
  TestBed.configureTestingModule({
    providers: [
      provideRpcTesting(),
      { provide: Connection, useValue: mockRealtime() },
      { provide: SessionStore, useValue: { user: signal(testUser) } },
    ],
  });
  const peer = TestBed.inject(RpcTestPeer);
  peer.authenticate();
  const fixture = TestBed.createComponent(ChatInviteReviews);
  fixture.componentRef.setInput('chatId', encodeId('80'));
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector('ion-list .skeleton-line')).not.toBeNull();
  const first = {
    id: '11',
    inviteId: '22',
    chatId: '80',
    applicantUid: 9,
    applicantName: '申请人甲',
    verificationQuestion: '怎么找到群邀请？',
    verificationMessage: '周末计划群',
    status: 'pending',
    createdAt: '2026-01-01T00:00:00Z',
  };
  const second = {
    ...first,
    id: '12',
    applicantUid: 10,
    applicantName: '申请人乙',
    verificationQuestion: undefined,
    verificationMessage: '想参加下次活动',
  };
  peer.expect('invites.listJoinRequests').flush({ requests: [first, second] });
  await fixture.whenStable();
  fixture.detectChanges();
  const row = fixture.nativeElement.querySelector('ion-item');
  expect(row.textContent).toContain('怎么找到群邀请？');
  expect(row.textContent).toContain('周末计划群');
  expect(fixture.nativeElement.querySelectorAll('ion-item')[1].textContent).toContain('想参加下次活动');
  const refreshing = fixture.componentInstance['load']();
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector('ion-item')).toBe(row);
  peer.expect('invites.listJoinRequests').flush({ requests: [first, second] });
  await refreshing;

  const decision = fixture.componentInstance['decide'](encodeId('11'), InviteJoinRequestDecision.approve);
  fixture.detectChanges();
  const [working, available] = fixture.nativeElement.querySelectorAll('ion-item');
  expect(working.querySelector('ion-button').disabled).toBe(true);
  expect(available.querySelector('ion-button').disabled).toBe(false);
  peer.expect('invites.decideJoinRequest', { requestId: '11', decision: 'approve' }).error(RpcErrorCode.Conflict);
  await decision;
  fixture.detectChanges();
  expect(fixture.nativeElement.textContent).not.toContain('申请人甲');
  expect(fixture.nativeElement.textContent).toContain('申请人乙');
  expect(fixture.componentInstance['notice']()).toBe('chats.invites.alreadyReviewed');
  fixture.destroy();
  peer.verify();
});

it('uses one refresh for a decision and its delayed echo, and skips healthy foreground refreshes', async () => {
  const user = signal(testUser);
  const events = new Subject<ServerWsMessage>();
  const resync = new Subject<ResyncReason>();
  TestBed.configureTestingModule({
    providers: [
      provideRpcTesting(),
      { provide: Connection, useValue: mockRealtime({ events$: events, resync$: resync }) },
      { provide: SessionStore, useValue: { user } },
    ],
  });
  const peer = TestBed.inject(RpcTestPeer);
  peer.authenticate();
  const inbox = TestBed.inject(JoinRequestInbox);
  TestBed.inject(AccountStorage).set(AccountStore.Usage, 'managedGroupIds', ['80']);
  inbox.start();
  const fixture = TestBed.createComponent(ChatInviteReviews);
  const chatId = encodeId('80');
  fixture.componentRef.setInput('chatId', chatId);
  fixture.detectChanges();
  const row = {
    id: '11',
    inviteId: '22',
    chatId: '80',
    applicantUid: 9,
    status: 'pending',
    createdAt: '2026-01-01T00:00:00Z',
  };
  peer.expect('invites.listJoinRequests').flush({ requests: [row] });
  (await peer.expectAsync('invites.pendingChats')).flush({ chats: [{ chatId: '80', count: 1 }] });
  const component = fixture.componentInstance;
  const before = component['rows']();
  user.set({ ...testUser, showUnreadMessageCount: !testUser.showUnreadMessageCount });
  fixture.detectChanges();
  expect(component['rows']()).toBe(before);
  fixture.componentRef.setInput('active', false);
  fixture.detectChanges();
  fixture.componentRef.setInput('active', true);
  fixture.detectChanges();
  peer.expectNone('invites.listJoinRequests');
  const refresh = component['load']();
  const stale = peer.expect('invites.listJoinRequests');
  const decision = component['decide'](encodeId('11'), InviteJoinRequestDecision.reject);
  peer.expect('invites.decideJoinRequest').flush({ ...row, status: 'rejected' });
  await decision;
  expect(component['rows']()).toEqual([]);
  stale.flush({ requests: [row, { ...row, id: '12', applicantUid: 10 }] });
  await refresh;
  expect(component['rows']()?.map((request) => request.id)).toEqual([encodeId('12')]);
  vi.useFakeTimers();
  try {
    resync.next(ResyncReason.Foreground);
    await vi.advanceTimersByTimeAsync(3000);
    peer.expectNone('invites.pendingChats');
    peer.expectNone('invites.listJoinRequests');

    fixture.componentRef.setInput('active', false);
    fixture.detectChanges();
    for (let i = 0; i < 100; i++)
      events.next({ type: ServerWsMessageType.inviteJoinRequestsChanged, payload: { chatId } });
    vi.advanceTimersByTime(499);
    peer.expectNone('invites.listJoinRequests');
    vi.advanceTimersByTime(1);
    peer.expectNone('invites.listJoinRequests');
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    peer.expect('invites.listJoinRequests').flush({ requests: [] });
    peer.expectNone('invites.pendingChats');
    await vi.advanceTimersByTimeAsync(2500);
    peer.expect('invites.pendingChats').flush({ chats: [] });
    expect(inbox.count()).toBe(0);

    resync.next(ResyncReason.Connected);
    vi.advanceTimersByTime(500);
    peer.expect('invites.pendingChats').error(RpcErrorCode.Unavailable);
    peer.expect('invites.listJoinRequests').error(RpcErrorCode.Unavailable);
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox.error()).toBe(true);
    expect(component['failed']()).toBe(true);
    resync.next(ResyncReason.Foreground);
    vi.advanceTimersByTime(500);
    peer.expect('invites.pendingChats').flush({ chats: [] });
    peer.expect('invites.listJoinRequests').flush({ requests: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox.error()).toBe(false);
    expect(component['failed']()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
  fixture.destroy();
  peer.verify();
});
