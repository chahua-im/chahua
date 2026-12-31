import { AccountStorage, AccountStore } from '../../storage/account-storage';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { ToastController } from '@ionic/angular';
import { Subject } from 'rxjs';
import {
  GroupRole,
  ChatMembershipChangeKind,
  ServerWsMessageType,
  SpeakingMode,
  type ServerWsMessage,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { mockRealtime, testUser } from '../../api/testing';
import { MessageSync } from '../../messages/message-sync';
import { SessionStore } from '../../session/session-store';
import { JoinRequestInbox, joinReviewPath } from './join-request-inbox';

afterEach(() => {
  vi.useRealTimers();
});

it('updates the review count without a toast and clears counts on account switch', async () => {
  const user = signal(testUser);
  const events = new Subject<ServerWsMessage>();
  const navigate = vi.fn().mockResolvedValue(true);
  const createToast = vi.fn();
  TestBed.configureTestingModule({
    providers: [
      provideRpcTesting(),
      { provide: Connection, useValue: mockRealtime({ events$: events }) },
      { provide: SessionStore, useValue: { user } },
      { provide: Router, useValue: { navigateByUrl: navigate } },
      { provide: ToastController, useValue: { create: createToast } },
    ],
  });
  const peer = TestBed.inject(RpcTestPeer);
  peer.authenticate();
  const inbox = TestBed.inject(JoinRequestInbox);
  inbox.start();
  TestBed.tick();
  peer.expectNone('invites.pendingChats');
  expect(inbox.count()).toBe(0);

  vi.useFakeTimers();
  const chatId = encodeId('80');
  events.next({
    type: ServerWsMessageType.chatMembershipChanged,
    payload: { kind: ChatMembershipChangeKind.group_joined, chatId },
  });
  vi.advanceTimersByTime(3000);
  peer.expectNone('invites.pendingChats');
  for (let i = 0; i < 100; i++)
    events.next({ type: ServerWsMessageType.inviteJoinRequestsChanged, payload: { chatId } });
  vi.advanceTimersByTime(2999);
  peer.expectNone('invites.pendingChats');
  vi.advanceTimersByTime(1);
  peer.expect('invites.pendingChats').flush({
    chats: [{ chatId: '80', chatName: '待审核的群', count: 2 }],
  });
  expect(inbox.count()).toBe(2);
  expect(inbox.countFor(chatId)).toBe(2);
  expect(createToast).not.toHaveBeenCalled();
  await inbox.open(chatId);
  expect(navigate).toHaveBeenCalledWith(joinReviewPath(chatId));
  events.next({ type: ServerWsMessageType.inviteJoinRequestsChanged, payload: { chatId } });
  vi.advanceTimersByTime(3000);
  const stale = peer.expect('invites.pendingChats');
  events.next({ type: ServerWsMessageType.inviteJoinRequestsChanged, payload: { chatId } });
  vi.advanceTimersByTime(3000);
  peer.expectNone('invites.pendingChats');
  events.next({
    type: ServerWsMessageType.memberSpeakingModeChanged,
    payload: {
      chatId,
      uid: testUser.uid,
      role: GroupRole.member,
      speakingMode: SpeakingMode.unrestricted,
      groupSpeakingMode: SpeakingMode.unrestricted,
      effectiveSpeakingMode: SpeakingMode.unrestricted,
    },
  });
  expect(inbox.count()).toBe(0);
  stale.flush({ chats: [{ chatId: '80', chatName: '已失去权限的群', count: 5 }] });
  expect(inbox.count()).toBe(0);
  vi.advanceTimersByTime(0);
  peer.expectNone('invites.pendingChats');
  const storage = TestBed.inject(AccountStorage);
  expect(storage.read(AccountStore.Usage, 'managedGroupIds', [])).toEqual([]);
  events.next({ type: ServerWsMessageType.inviteJoinRequestsChanged, payload: { chatId } });
  vi.advanceTimersByTime(3000);
  const oldAccountRequest = peer.expect('invites.pendingChats');
  expect(storage.read(AccountStore.Usage, 'managedGroupIds', [])).toEqual(['80']);
  storage.deactivate();
  user.set({ ...testUser, uid: testUser.uid + 1 });
  TestBed.tick();
  vi.advanceTimersByTime(3000);
  oldAccountRequest.flush({ chats: [{ chatId: '80', chatName: '旧账号的群', count: 5 }] });
  expect(inbox.count()).toBe(0);
  peer.expectNone('invites.pendingChats');
  peer.verify();
});

it('refreshes after reconnect only while at least one managed group remains', async () => {
  const resync = new Subject<ResyncReason>();
  TestBed.configureTestingModule({
    providers: [
      provideRpcTesting(),
      { provide: Connection, useValue: mockRealtime({ resync$: resync }) },
      { provide: SessionStore, useValue: { user: signal(testUser) } },
    ],
  });
  const peer = TestBed.inject(RpcTestPeer);
  peer.authenticate();
  const storage = TestBed.inject(AccountStorage);
  storage.set(AccountStore.Usage, 'managedGroupIds', ['80', '81']);
  const inbox = TestBed.inject(JoinRequestInbox);
  inbox.start();
  TestBed.tick();
  (await peer.expectAsync('invites.pendingChats')).flush({ chats: [] });
  expect(storage.read(AccountStore.Usage, 'managedGroupIds', [])).toEqual(['80', '81']);
  inbox.removeChat(encodeId('80'));
  resync.next(ResyncReason.Connected);
  (await peer.expectAsync('invites.pendingChats')).flush({ chats: [] });
  inbox.removeChat(encodeId('81'));
  vi.useFakeTimers();
  resync.next(ResyncReason.Connected);
  vi.advanceTimersByTime(3000);
  peer.expectNone('invites.pendingChats');
  peer.verify();
});

it('drops revoked chats immediately and preserves unrelated counts from a late response', async () => {
  TestBed.configureTestingModule({
    providers: [
      provideRpcTesting(),
      { provide: Connection, useValue: mockRealtime() },
      { provide: SessionStore, useValue: { user: signal(testUser) } },
    ],
  });
  const peer = TestBed.inject(RpcTestPeer);
  peer.authenticate();
  const sync = TestBed.inject(MessageSync);
  vi.spyOn(sync, 'active').mockReturnValue(true);
  const inbox = TestBed.inject(JoinRequestInbox);
  inbox.start();
  TestBed.tick();
  inbox.discoveredAdmin(encodeId('80'));
  const removed = { chatId: '80', count: 2 };
  const other = { chatId: '81', count: 1 };
  (await peer.expectAsync('invites.pendingChats')).flush({ chats: [removed, other] });
  inbox.refresh();
  const stale = await peer.expectAsync('invites.pendingChats');
  const chatId = encodeId('80');
  sync.receive({ type: ServerWsMessageType.messageSyncRevoked, payload: { chatId } }, TestBed.inject(Connection));
  expect(inbox.count()).toBe(1);
  stale.flush({ chats: [removed, { ...other, count: 3 }] });
  expect(inbox.countFor(chatId)).toBe(0);
  expect(inbox.count()).toBe(3);
  expect(TestBed.inject(AccountStorage).read(AccountStore.Usage, 'managedGroupIds', [])).toEqual(['81']);
  peer.verify();
});
