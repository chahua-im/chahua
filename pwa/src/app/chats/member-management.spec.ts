import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AlertController, type AlertOptions } from '@ionic/angular';
import { TranslocoService } from '@jsverse/transloco';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { GroupRole, ServerWsMessageType, SpeakingMode, type ServerWsMessage } from '../../generated/models';
import { Connection } from '../api/connection';
import { provideRpcTesting, RpcTestPeer } from '../api/rpc-testing';
import { encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testUser, wireChat } from '../api/testing';
import { SessionStore } from '../session/session-store';
import { ChatStore } from './chat-store';
import { ManagedGroups } from './managed-groups';
import { confirmMemberRemoval, DeleteMessages } from './member-management';
import { profileMembership } from './profile-membership';

const target = {
  uid: 2,
  username: '小李',
  gender: 0,
  role: GroupRole.member,
  speakingMode: SpeakingMode.unrestricted,
  joinedAt: '',
};

describe('Group member management', () => {
  let peer: RpcTestPeer;
  let events: Subject<ServerWsMessage>;
  const create = vi.fn<(options: AlertOptions) => unknown>();
  beforeEach(() => {
    create.mockReset();
    events = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: AlertController, useValue: { create } },
        { provide: Connection, useValue: mockRealtime({ events$: events }) },
        { provide: SessionStore, useValue: { user: signal(testUser) } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => peer.verify());

  function membership() {
    const profile = TestBed.runInInjectionContext(() => profileMembership(signal(testChat.id), signal(target)));
    TestBed.tick();
    return profile.member;
  }

  function memberRead() {
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    return peer.expectAsync('groups.listMembers', { chatId: wireChat.id, after: target.uid - 1, limit: 1 });
  }

  it('skips group reads when managing only a different group, then reacts to promotion', async () => {
    const managed = TestBed.inject(ManagedGroups);
    const other = encodeId('9007199254740997');
    managed.add(other);
    const member = membership();
    expect(member()).toBeNull();
    peer.expectNone('groups.get');
    peer.expectNone('groups.listMembers');
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        uid: testUser.uid,
        role: GroupRole.admin,
        speakingMode: SpeakingMode.unrestricted,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.unrestricted,
      },
    });
    TestBed.tick();
    (await memberRead()).flush({ canManageMembers: true, members: [target] });
    await Promise.resolve();
    expect(member()?.uid).toBe(target.uid);
    expect(managed.has(other)).toBe(true);
    expect(managed.has(testChat.id)).toBe(true);
  });

  it.each([
    [3, true],
    [2, false],
  ] as const)('rejects a different member or missing authorization (%i, %s)', async (uid, canManageMembers) => {
    const managed = TestBed.inject(ManagedGroups);
    managed.add(testChat.id);
    const member = membership();
    (await memberRead()).flush({ canManageMembers, members: [{ ...target, uid }] });
    await Promise.resolve();
    expect(member()).toBeNull();
    expect(TestBed.inject(ChatStore).get(testChat.id)?.myRole).toBe(
      canManageMembers ? GroupRole.admin : GroupRole.member,
    );
    expect(managed.has(testChat.id)).toBe(canManageMembers);
  });

  function confirm(role: 'cancel' | 'confirm', values?: DeleteMessages) {
    create.mockResolvedValueOnce({ present: vi.fn(), onDidDismiss: async () => ({ role, data: { values } }) });
    return confirmMemberRemoval(TestBed.inject(AlertController), TestBed.inject(TranslocoService), target);
  }

  it('defaults to keeping messages and highlights only destructive actions', async () => {
    expect(await confirm('cancel', DeleteMessages.All)).toBeUndefined();
    const [options] = create.mock.calls[0];
    expect(options.cssClass).toBe('member-removal-confirmation');
    expect(options.buttons?.map((button) => (typeof button === 'string' ? undefined : button.cssClass))).toEqual([
      undefined,
      'confirm-action',
    ]);
    expect(options.inputs?.map(({ type, checked, value, cssClass }) => [type, !!checked, value, cssClass])).toEqual([
      ['radio', true, undefined, undefined],
      ['radio', false, 'last24h', 'recall-option'],
      ['radio', false, 'all', 'recall-option'],
    ]);
  });

  it.each([undefined, DeleteMessages.All])('sends the confirmed recall choice %s', async (deleteMessages) => {
    const choice = await confirm('confirm', deleteMessages);
    expect(choice).toEqual({ deleteMessages });
    const operation = TestBed.inject(ChatStore).removeMember(testChat.id, target.uid, choice!.deleteMessages);
    peer.expect('groups.removeMember', { chatId: wireChat.id, uid: target.uid, deleteMessages }).flush(null);
    await operation;
  });
});
