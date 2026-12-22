import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { MessageType } from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
import { provideRpcTesting, RpcTestPeer } from '../api/rpc-testing';
import { mockRealtime, testMessage, testUser } from '../api/testing';
import { SessionStore } from '../session/session-store';
import { AccountStorage, AccountStore } from '../storage/account-storage';
import { BlockedGroupMessages } from './blocked-group-messages';

describe('BlockedGroupMessages', () => {
  const sender = { ...testMessage.sender, uid: 42 };
  const message = { ...testMessage, sender };
  const snapshot = { blocks: [{ user: sender, since: '' }] };
  let peer: RpcTestPeer;
  let blocks: BlockedGroupMessages;
  const resync = new Subject<ResyncReason>();
  const user = signal(testUser);

  beforeEach(() => {
    user.set(testUser);
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: Connection, useValue: mockRealtime({ resync$: resync }) },
        { provide: SessionStore, useValue: { user } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    blocks = TestBed.inject(BlockedGroupMessages);
  });

  afterEach(() => peer.verify());

  it('waits for the first snapshot only and retains known IDs across delayed or failed reconnects', () => {
    TestBed.tick();
    expect(blocks.enabled()).toBe(false);
    expect(peer.match('blocks.list')).toHaveLength(0);
    TestBed.inject(AccountStorage).set(AccountStore.Preferences, 'hideBlockedGroupMessages', true);
    TestBed.tick();
    expect(blocks.waiting()).toBe(true);
    peer.expect('blocks.list').flush(snapshot);
    expect(blocks.hides(message)).toBe(true);
    expect(blocks.hides({ ...message, messageType: MessageType.system })).toBe(false);
    expect(blocks.hides({ ...message, isDeleted: true })).toBe(false);
    resync.next(ResyncReason.Connected);
    TestBed.tick();
    expect(blocks.waiting()).toBe(false);
    expect(blocks.hides(message)).toBe(true);
    peer.expect('blocks.list').error(1503);
    expect(blocks.failed()).toBe(true);
    expect(blocks.hides(message)).toBe(true);
    blocks.refresh();
    TestBed.tick();
    peer.expect('blocks.list').flush({ blocks: [] });
    expect(blocks.hides(message)).toBe(false);
  });

  it('keeps local block and unblock confirmations ahead of an older snapshot', () => {
    blocks.setEnabled(true);
    TestBed.tick();
    const request = peer.expect('blocks.list');
    blocks.setBlocked(42, true);
    expect(blocks.hides(message)).toBe(true);
    request.flush({ blocks: [] });
    expect(blocks.hides(message)).toBe(true);
    resync.next(ResyncReason.Foreground);
    TestBed.tick();
    blocks.setBlocked(42, false);
    peer.expect('blocks.list').flush(snapshot);
    expect(blocks.hides(message)).toBe(false);
    blocks.setEnabled(false);
    TestBed.tick();
    resync.next(ResyncReason.Connected);
    TestBed.tick();
    expect(peer.match('blocks.list')).toHaveLength(0);
  });

  it('discards account data and late responses on account change', () => {
    blocks.setEnabled(true);
    TestBed.tick();
    peer.expect('blocks.list').flush(snapshot);
    blocks.refresh();
    TestBed.tick();
    const stale = peer.expect('blocks.list');
    user.set({ ...testUser, uid: 9 });
    expect(blocks.hides(message)).toBe(false);
    TestBed.tick();
    peer.expect('blocks.list').flush({ blocks: [] });
    stale.flush(snapshot);
    expect(blocks.hides(message)).toBe(false);
  });
});
