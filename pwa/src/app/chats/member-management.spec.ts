import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AlertController, type AlertOptions } from '@ionic/angular';
import { TranslocoService } from '@jsverse/transloco';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { GroupRole, ServerWsMessageType, SpeakingMode, type ServerWsMessage } from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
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
  let resync: Subject<ResyncReason>;
  const create = vi.fn<(options: AlertOptions) => unknown>();
  beforeEach(() => {
    create.mockReset();
    events = new Subject();
    resync = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: AlertController, useValue: { create } },
        { provide: Connection, useValue: mockRealtime({ events$: events, resync$: resync }) },
        { provide: SessionStore, useValue: { user: signal(testUser) } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => peer.verify());

  const management = {
    role: GroupRole.member,
    speakingMode: SpeakingMode.unrestricted,
    groupSpeakingMode: SpeakingMode.unrestricted,
  };
  const groupMembership = { name: '群', joinedAt: '2025-01-02T12:00:00Z' };
  function membership(admin = false) {
    const user = {
      ...target,
      medals: [],
      commonGroupCount: 1,
      groupMembership: { ...groupMembership, management: admin ? management : undefined },
    };
    const profile = TestBed.runInInjectionContext(() =>
      profileMembership(signal(testChat.id), signal(user), signal(undefined), signal(false), signal(true)),
    );
    TestBed.tick();
    return profile;
  }

  function memberRead() {
    return peer.expect('users.getGroupMembership', { groupId: wireChat.id, uid: target.uid });
  }

  it('skips group reads when managing only a different group, then reacts to promotion', async () => {
    const managed = TestBed.inject(ManagedGroups);
    const other = encodeId('9007199254740997');
    managed.add(other);
    const { member } = membership();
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
    memberRead().flush({ groupMembership: { ...groupMembership, management } });
    await Promise.resolve();
    expect(member()?.uid).toBe(target.uid);
    expect(managed.has(other)).toBe(true);
    expect(managed.has(testChat.id)).toBe(true);
  });

  it.each([true, false])('only refreshes membership on reconnect, initial admin=%s', async (admin) => {
    const { member, source } = membership(admin);
    expect(!!member()).toBe(admin);
    expect(source()?.joinedAt).toBe(groupMembership.joinedAt);
    resync.next(ResyncReason.Foreground);
    peer.expectNone('users.getGroupMembership');
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings', {}).flush({});
    const request = memberRead();
    expect(!!member()).toBe(admin);
    request.flush({ groupMembership: { ...groupMembership, management: admin ? undefined : management } });
    await Promise.resolve();
    expect(!!member()).toBe(!admin);
    peer.expectNone('users.get');
    peer.expectNone('groups.listMembers');
    peer.expectNone('groups.get');
  });

  it('does not restore management from a late read after demotion or reuse it on promotion', async () => {
    const profile = membership(true);
    const roleChanged = (role: GroupRole) =>
      events.next({
        type: ServerWsMessageType.memberSpeakingModeChanged,
        payload: {
          chatId: testChat.id,
          uid: testUser.uid,
          role,
          speakingMode: SpeakingMode.unrestricted,
          groupSpeakingMode: SpeakingMode.unrestricted,
          effectiveSpeakingMode: SpeakingMode.unrestricted,
        },
      });
    const pending = profile.refresh();
    const stale = memberRead();
    roleChanged(GroupRole.member);
    stale.flush({ groupMembership: { ...groupMembership, management } });
    await pending;
    expect(profile.member()).toBeNull();
    expect(profile.source()?.joinedAt).toBe(groupMembership.joinedAt);
    roleChanged(GroupRole.admin);
    expect(profile.member()).toBeNull();
    memberRead().flush({
      groupMembership: { ...groupMembership, management: { ...management, role: GroupRole.admin } },
    });
    await Promise.resolve();
    expect(profile.member()?.role).toBe(GroupRole.admin);
  });

  it('does not restore a removed member from an in-flight refresh', async () => {
    const profile = membership(true);
    const pending = profile.refresh();
    const stale = memberRead();
    const remove = TestBed.inject(ChatStore).removeMember(testChat.id, target.uid);
    peer.expect('groups.removeMember', { chatId: wireChat.id, uid: target.uid }).flush(null);
    await remove;
    stale.flush({ groupMembership: { ...groupMembership, management } });
    await pending;
    expect(profile.source()).toBeUndefined();
    expect(profile.member()).toBeNull();
    expect(profile.commonCount()).toBe(0);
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
