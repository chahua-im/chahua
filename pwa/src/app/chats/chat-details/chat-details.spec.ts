import { ManagedGroups } from '../managed-groups';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { MediaKind } from '../../messages/message-attachments/media-kind';
import { IonActionSheet, AlertController, IonToast, ModalController } from '@ionic/angular';
import { archive, archiveOutline, notificationsOffOutline, notificationsOutline } from 'ionicons/icons';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  ChatAttachmentKindFilter,
  FriendPresenceOverride,
  FriendReadReceiptOverride,
  FriendRequestDirection,
  FriendRequestStatus,
  GroupKind,
  GroupRole,
  MembershipMessageVisibility,
  PrivacyExceptionKind,
  ServerWsMessageType,
  SpeakingMode,
  type ServerWsMessage,
} from '../../../generated/models';
import { Connection } from '../../api/connection';
import { decodeId, encodeId } from '../../api/snowflake-id';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { DiscardChanges } from '../../navigation/discard-changes';
import { Presence } from '../../presence/presence';
import { SessionStore } from '../../session/session-store';
import { JoinRequestInbox } from '../join-requests/join-request-inbox';
import { ChatListStore } from '../chat-list-store';
import { ChatStore } from '../chat-store';
import { ChatDetails, DetailView } from './chat-details';

const threadParams = (chatId = wireChat.id) => ({ chatId, limit: 50, order: 'newest' });
const attachmentParams = (kind: ChatAttachmentKindFilter) => ({ chatId: wireChat.id, kind, limit: 36 });

describe('ChatDetails', () => {
  let peer: RpcTestPeer;
  const events = new Subject<ServerWsMessage>();
  const realtime = mockRealtime({ events$: events });
  const alert = { present: vi.fn(), onDidDismiss: vi.fn() };
  let presence: Presence;
  beforeEach(() => {
    vi.spyOn(IonToast.prototype, 'present').mockResolvedValue();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: Connection, useValue: realtime },
        { provide: SessionStore, useValue: { user: signal(testUser) } },
        { provide: ChatListStore, useValue: { refreshChats: vi.fn() } },
        { provide: AlertController, useValue: { create: vi.fn().mockResolvedValue(alert) } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    presence = TestBed.inject(Presence);
    vi.spyOn(presence, 'invalidateUsers');
  });
  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });

  function createDetails() {
    const fixture = TestBed.createComponent(ChatDetails);
    const panels = TestBed.inject(PanelNavigation);
    const history: (string | number)[] = [];
    vi.spyOn(panels, 'updatePage').mockImplementation(async (view) => {
      history.push(fixture.componentInstance['page']());
      fixture.componentRef.setInput('view', view);
      return true;
    });
    vi.spyOn(panels, 'back').mockImplementation(async () => {
      fixture.componentRef.setInput('view', history.pop() ?? DetailView.Info);
      return true;
    });
    return fixture;
  }

  function flushMembers(chatId = wireChat.id) {
    peer
      .expect('groups.listMembers', { chatId, limit: 40, mode: 'autocomplete' })
      .flush({ members: [], canManageMembers: false });
  }

  async function open(
    chat: typeof wireChat & {
      mutedUntil?: string;
      avatar?: string;
      myRole?: GroupRole;
      description?: string;
      speakingMode?: SpeakingMode;
    } = { ...wireChat },
  ) {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush(chat);
    await Promise.resolve();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }

  it.each([
    { question: '你在哪里认识我？\n请详细说明', message: '同学\n一起上过课' },
    { question: undefined, message: '你好\n想和你聊聊' },
    { question: undefined, message: undefined },
  ])('shows full request details alongside the profile: %j', async ({ question, message }) => {
    const fixture = createDetails();
    const user = { uid: 2, username: '小李', gender: 0 };
    fixture.componentRef.setInput('user', user);
    fixture.componentRef.setInput('friendRequest', {
      id: encodeId('9007199254740993'),
      createdAt: '2026-11-07T00:00:00Z',
      direction: FriendRequestDirection.incoming,
      status: FriendRequestStatus.pending,
      from: user,
      to: testUser,
      question,
      message,
    });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.profile').textContent).toContain('小李');
    const details = fixture.nativeElement.querySelector('.request-details');
    expect(details.textContent).toContain('好友请求详情');
    expect([...details.querySelectorAll('p')].map((p: Element) => p.textContent)).toEqual(
      question ? [question, message] : [message ?? '未填写'],
    );
    expect(details.textContent).toContain(question ? '回答' : '验证信息');
    expect(fixture.nativeElement.querySelector('.quick-actions').textContent).toContain('个人空间');
    fixture.componentRef.setInput('friendRequest', undefined);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.request-details')).toBeNull();
  });

  const target = {
    uid: 2,
    username: '小李',
    gender: 0,
    role: GroupRole.member,
    speakingMode: SpeakingMode.unrestricted,
    joinedAt: '',
  };
  async function profile(view = DetailView.Info, knownAdmin = true) {
    if (knownAdmin) TestBed.inject(ManagedGroups).add(testChat.id);
    const fixture = createDetails();
    fixture.componentRef.setInput('user', target);
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('view', view);
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    return fixture;
  }
  async function memberRead(groupId = wireChat.id) {
    peer.expect('groups.get', { chatId: groupId }).flush({ ...wireChat, id: groupId, myRole: GroupRole.admin });
    return peer.expectAsync('groups.listMembers', { chatId: groupId, after: 1, limit: 1 });
  }
  it('offers management without a DM, and sends role, restriction and removal to the source group', async () => {
    const fixture = await profile();
    const component = fixture.componentInstance;
    const path = '/profile/2/group/' + wireChat.id;
    fixture.componentRef.setInput('panelPath', path);
    const returnToOverview = vi.spyOn(TestBed.inject(PanelNavigation), 'returnToOverview').mockResolvedValue(true);
    (await memberRead()).flush({ canManageMembers: true, members: [target] });
    await fixture.whenStable();
    fixture.detectChanges();
    const entry = fixture.nativeElement.querySelector('ion-item:has(ion-note)');
    expect(entry.textContent).toContain('成员管理');
    entry.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.MemberManagement);
    expect(fixture.nativeElement.querySelector('.detail-page').textContent).toContain('小李');
    await component['openPage'](DetailView.MemberSpeaking);
    fixture.detectChanges();
    const mute = component['manageMember'](SpeakingMode.readOnly);
    peer
      .expect('groups.updateMemberSpeakingMode', { chatId: wireChat.id, uid: 2, speakingMode: SpeakingMode.readOnly })
      .flush({
        chatId: wireChat.id,
        uid: 2,
        role: GroupRole.member,
        speakingMode: SpeakingMode.readOnly,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.readOnly,
      });
    await mute;
    component['back']();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.detail-page').textContent).toContain('禁止发言');
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'confirm' });
    const promote = component['manageMember'](component['MemberAction'].Role);
    (await peer.expectAsync('groups.updateMember', { chatId: wireChat.id, uid: 2, role: GroupRole.admin })).flush({
      ...target,
      role: GroupRole.admin,
    });
    await promote;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.detail-page').textContent).toContain('解除管理员');
    expect(fixture.nativeElement.querySelector('.detail-page').textContent).not.toContain('个人发言限制');
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'confirm', data: { values: 'last24h' } });
    const removing = component['manageMember'](component['MemberAction'].Remove);
    (await peer.expectAsync('groups.removeMember', { chatId: wireChat.id, uid: 2, deleteMessages: 'last24h' })).flush(
      null,
    );
    await removing;
    fixture.detectChanges();
    expect(returnToOverview).toHaveBeenCalledWith(path);
    expect(component['page']()).toBe(DetailView.Info);
    expect(fixture.nativeElement.textContent).not.toContain('成员管理');
  });

  it.each([
    [GroupRole.member, '普通成员', '将 小李 设为管理员？'],
    [GroupRole.admin, '管理员', '解除 小李 的管理员身份？'],
  ] as const)('shows the current role and confirms changing %s before writing', async (role, label, title) => {
    const fixture = await profile(DetailView.MemberManagement);
    (await memberRead()).flush({ canManageMembers: true, members: [{ ...target, role }] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.detail-page ion-note').textContent.trim()).toBe(label);
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'cancel' });
    const component = fixture.componentInstance;
    await component['manageMember'](component['MemberAction'].Role);
    const [options] = vi.mocked(TestBed.inject(AlertController).create).mock.calls[0];
    expect(options?.header).toBe(title);
    expect(options?.message).toBeUndefined();
    peer.expectNone('groups.updateMember');
  });

  it('combines group and personal restrictions and updates the explanation on group changes', async () => {
    const fixture = await profile(DetailView.MemberSpeaking);
    (await memberRead()).flush({
      canManageMembers: true,
      members: [{ ...target, speakingMode: SpeakingMode.threadsOnly }],
    });
    await fixture.whenStable();
    const change = (speakingMode: SpeakingMode) => {
      events.next({
        type: ServerWsMessageType.groupSpeakingModeChanged,
        payload: { chatId: testChat.id, speakingMode },
      });
      fixture.detectChanges();
      return fixture.nativeElement.querySelector('.detail-page .policy-note').textContent;
    };
    expect(change(SpeakingMode.repliesOnly)).toContain('实际发言权限为「仅回复已有话题」');
    expect(change(SpeakingMode.unrestricted)).toContain('实际发言权限为「仅限话题内发言」');
  });

  it.each([undefined, 'last24h', 'all'])('confirms profile removal with recall choice %s', async (deleteMessages) => {
    const fixture = await profile(DetailView.MemberManagement);
    (await memberRead()).flush({ canManageMembers: true, members: [target] });
    await fixture.whenStable();
    const component = fixture.componentInstance;
    const remove = () => component['manageMember'](component['MemberAction'].Remove);
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'cancel', data: { values: 'all' } });
    await remove();
    const [options] = vi.mocked(TestBed.inject(AlertController).create).mock.calls[0];
    expect(options?.cssClass).toBe('member-removal-confirmation');
    expect(options?.buttons?.map((button) => (typeof button === 'string' ? undefined : button.cssClass))).toEqual([
      undefined,
      'confirm-action',
    ]);
    expect(options?.inputs?.map(({ type, checked, value, cssClass }) => [type, !!checked, value, cssClass])).toEqual([
      ['radio', true, undefined, undefined],
      ['radio', false, 'last24h', 'recall-option'],
      ['radio', false, 'all', 'recall-option'],
    ]);
    peer.expectNone('groups.removeMember');
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'confirm', data: { values: deleteMessages } });
    const operation = remove();
    (
      await peer.expectAsync('groups.removeMember', {
        chatId: wireChat.id,
        uid: target.uid,
        ...(deleteMessages ? { deleteMessages } : {}),
      })
    ).flush(null);
    await operation;
    expect(component['membership'].member()).toBeNull();
  });

  it('discards a role confirmation if permissions change while the alert is open', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    (await memberRead()).flush({ canManageMembers: true, members: [target] });
    await fixture.whenStable();
    const component = fixture.componentInstance;
    alert.onDidDismiss.mockImplementationOnce(async () => {
      events.next({
        type: ServerWsMessageType.memberSpeakingModeChanged,
        payload: {
          chatId: testChat.id,
          uid: testUser.uid,
          role: GroupRole.member,
          speakingMode: SpeakingMode.unrestricted,
          groupSpeakingMode: SpeakingMode.unrestricted,
          effectiveSpeakingMode: SpeakingMode.unrestricted,
        },
      });
      return { role: 'confirm' };
    });
    await component['manageMember'](component['MemberAction'].Role);
    fixture.detectChanges();
    peer.expectNone('groups.updateMember');
    expect(component['page']()).toBe(DetailView.Info);
  });

  it('discards a removal confirmation after leaving the source group profile', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    (await memberRead()).flush({ canManageMembers: true, members: [target] });
    await fixture.whenStable();
    fixture.detectChanges();
    const component = fixture.componentInstance;
    let close!: (result: { role: string }) => void;
    alert.onDidDismiss.mockReturnValueOnce(new Promise((done) => (close = done)));
    const removing = component['manageMember'](component['MemberAction'].Remove);
    await vi.waitFor(() => expect(alert.onDidDismiss).toHaveBeenCalled());
    fixture.componentRef.setInput('sourceGroupId', undefined);
    fixture.detectChanges();
    close({ role: 'confirm' });
    await removing;
    peer.expectNone('groups.removeMember');
    expect(component['page']()).toBe(DetailView.Info);
  });

  it('skips group reads for unknown groups even when managing another group, then reacts to promotion', async () => {
    const managed = TestBed.inject(ManagedGroups);
    const other = encodeId('9007199254740997');
    managed.add(other);
    const fixture = await profile(DetailView.Info, false);
    await fixture.whenStable();
    peer.expectNone('groups.get');
    peer.expectNone('groups.listMembers');
    expect(fixture.componentInstance['membership'].member()).toBeNull();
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
    fixture.detectChanges();
    (await memberRead()).flush({ canManageMembers: true, members: [target] });
    await fixture.whenStable();
    expect(fixture.componentInstance['membership'].member()?.uid).toBe(target.uid);
    expect(managed.has(other)).toBe(true);
    expect(managed.has(testChat.id)).toBe(true);
  });

  it('skips all group reads for a direct management link on a new device', async () => {
    const fixture = await profile(DetailView.MemberManagement, false);
    await fixture.whenStable();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    peer.expectNone('groups.get');
    peer.expectNone('groups.listMembers');
  });

  it.each([RpcErrorCode.Forbidden, RpcErrorCode.Unavailable])(
    'only drops a stored group on confirmed access loss (%i)',
    async (code) => {
      const fixture = await profile();
      peer.expect('groups.get', { chatId: wireChat.id }).error(code);
      await fixture.whenStable();
      expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(code === RpcErrorCode.Unavailable);
      peer.expectNone('groups.listMembers');
    },
  );

  it.each([RpcErrorCode.Forbidden, RpcErrorCode.NotFound])(
    'forgets a cached administrator after a rejected member read and skips the next profile (%i)',
    async (code) => {
      const fixture = await profile(DetailView.MemberManagement);
      (await memberRead()).error(code);
      await fixture.whenStable();
      fixture.detectChanges();
      expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
      expect(TestBed.inject(ChatStore).get(testChat.id)?.myRole).toBeUndefined();
      expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(false);
      fixture.destroy();

      const next = createDetails();
      next.componentRef.setInput('user', { ...target, uid: 3 });
      next.componentRef.setInput('sourceGroupId', testChat.id);
      next.detectChanges();
      (await peer.expectAsync('friends.getRelationship', { uid: 3 })).flush({ peerUid: 3, isFriend: false });
      await next.whenStable();
      peer.expectNone('groups.get');
      peer.expectNone('groups.listMembers');
    },
  );

  it('does not query the target for non-admins, even on a direct management link', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.member });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    expect(fixture.nativeElement.textContent).toContain('小李');
    expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(false);
    peer.expectNone('groups.listMembers');
  });

  it.each([
    [3, true],
    [2, false],
  ] as const)('rejects a different member or missing authorization (%i, %s)', async (uid, canManageMembers) => {
    const fixture = await profile(DetailView.MemberManagement);
    (await memberRead()).flush({ canManageMembers, members: [{ ...target, uid }] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    expect(fixture.nativeElement.textContent).not.toContain('成员管理');
    expect(TestBed.inject(ChatStore).get(testChat.id)?.myRole).toBe(
      canManageMembers ? GroupRole.admin : GroupRole.member,
    );
    expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(canManageMembers);
    peer.expectNone('groups.removeMember');
  });

  it('ignores a previous group lookup and revokes a live management page on demotion', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    const old = await memberRead();
    const next = '9007199254740997';
    TestBed.inject(ManagedGroups).add(encodeId(next));
    fixture.componentRef.setInput('sourceGroupId', encodeId(next));
    fixture.detectChanges();
    (await memberRead(next)).flush({ canManageMembers: true, members: [target] });
    old.flush({ canManageMembers: true, members: [{ ...target, role: GroupRole.admin }] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['membership'].member()?.role).toBe(GroupRole.member);
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: encodeId(next),
        uid: testUser.uid,
        role: GroupRole.member,
        speakingMode: SpeakingMode.unrestricted,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.unrestricted,
      },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    expect(fixture.componentInstance['membership'].member()).toBeNull();
    expect(TestBed.inject(ManagedGroups).has(encodeId(next))).toBe(false);
    expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(true);
  });

  it('keeps a management deep link while the group role loads, including a failed read and retry', async () => {
    TestBed.inject(ChatStore).remember([testChat]);
    const fixture = TestBed.createComponent(ChatDetails);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('view', DetailView.Management);
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Management);
    peer.expect('groups.get', { chatId: wireChat.id }).error(RpcErrorCode.Unavailable);
    await vi.waitFor(() => expect(fixture.componentInstance['error']()).toBe(true));
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Management);
    expect(fixture.componentInstance['error']()).toBe(true);
    const retry = fixture.componentInstance['load']();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
    await retry;
    fixture.detectChanges();
    expect(fixture.componentInstance['canManage']()).toBe(true);
    expect(fixture.componentInstance['page']()).toBe(DetailView.Management);
    peer.expectNone('threads.listForChat');
  });

  it('exits group management when a details refresh confirms access loss', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    await component['openPage'](DetailView.Management);
    fixture.detectChanges();
    TestBed.inject(ChatStore).invalidate();
    const refresh = component['load']();
    peer.expect('groups.get', { chatId: wireChat.id }).error(RpcErrorCode.Forbidden);
    await refresh;
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Info);
    expect(component['canManage']()).toBe(false);
    peer.expectNone('groups.get');
  });

  it('returns a revoked management view to the overview in both the component and panel URL', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    const path = `/chats/chat/${wireChat.id}/info`;
    fixture.componentRef.setInput('panelPath', path);
    await component['openPage'](DetailView.Management);
    fixture.detectChanges();
    const replace = vi.spyOn(TestBed.inject(PanelNavigation), 'replacePage').mockResolvedValue(true);
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        uid: testUser.uid,
        role: GroupRole.member,
        speakingMode: SpeakingMode.unrestricted,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.unrestricted,
      },
    });
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Info);
    expect(replace).toHaveBeenCalledExactlyOnceWith(path, DetailView.Info);
  });

  it('saves group visibility, disables changes while saving and restores the saved option after a failure', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    await component['openPage'](DetailView.Management);
    fixture.detectChanges();
    const entry = fixture.nativeElement.querySelector('.detail-page ion-item:has(ion-note)');
    expect(entry.textContent).toContain('成员变动消息');
    expect(entry.textContent).toContain('全体成员可见');
    expect(fixture.nativeElement.querySelector('.detail-page ion-select')).toBeNull();
    entry.click();
    await fixture.whenStable();
    fixture.detectChanges();
    const selector = fixture.nativeElement.querySelector('ion-radio-group');
    expect(selector.value).toBe(MembershipMessageVisibility.members);
    expect(selector.querySelectorAll('ion-radio')).toHaveLength(3);
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent).toContain('成员变动消息');
    expect(fixture.nativeElement.querySelector('.detail-page ion-list + .list-note').textContent).toContain(
      '进退群消息',
    );
    selector.dispatchEvent(new CustomEvent('ionChange', { detail: { value: MembershipMessageVisibility.admins } }));
    fixture.detectChanges();
    expect(selector.querySelector('ion-radio').disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.policy-note ion-spinner')).not.toBeNull();
    const request = peer.expect('groups.update', {
      chatId: wireChat.id,
      membershipMessageVisibility: MembershipMessageVisibility.admins,
    });
    expect(request.params).toEqual({
      chatId: wireChat.id,
      membershipMessageVisibility: MembershipMessageVisibility.admins,
    });
    request.flush({
      ...wireChat,
      myRole: GroupRole.admin,
      membershipMessagePolicy: { visibility: 'admins', canView: true },
    });
    await Promise.resolve();
    await Promise.resolve();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({
      ...wireChat,
      myRole: GroupRole.admin,
      membershipMessagePolicy: { visibility: 'admins', canView: true },
    });
    await fixture.whenStable();
    fixture.detectChanges();
    await vi.waitFor(() => expect(component['busy']()).toBe(false));
    expect(component['membershipVisibility']()).toBe(MembershipMessageVisibility.admins);
    const failing = component['saveMembershipVisibility'](MembershipMessageVisibility.nobody);
    fixture.detectChanges();
    expect(selector.value).toBe(MembershipMessageVisibility.nobody);
    peer
      .expect('groups.update', { chatId: wireChat.id, membershipMessageVisibility: MembershipMessageVisibility.nobody })
      .error(RpcErrorCode.Internal);
    await failing;
    fixture.detectChanges();
    expect(selector.value).toBe(MembershipMessageVisibility.admins);
    expect(selector.querySelector('ion-radio').disabled).toBe(false);
    component['back']();
    await fixture.whenStable();
    expect(component['page']()).toBe(DetailView.Management);
    expect(fixture.nativeElement.querySelector('.detail-page ion-note').textContent).toContain('仅管理员可见');
  });

  it('keeps a newer policy received while a failed save is pending', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    const saving = component['saveMembershipVisibility'](MembershipMessageVisibility.admins);
    TestBed.inject(ChatStore).acceptMembershipPolicy(testChat.id, {
      visibility: MembershipMessageVisibility.nobody,
      canView: false,
    });
    peer
      .expect('groups.update', { chatId: wireChat.id, membershipMessageVisibility: MembershipMessageVisibility.admins })
      .error(RpcErrorCode.Internal);
    await saving;
    expect(component['membershipVisibility']()).toBe(MembershipMessageVisibility.nobody);
  });

  it('hides group policies for ordinary members and keeps the leave action', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.member, speakingMode: SpeakingMode.readOnly });
    expect(fixture.nativeElement.querySelector('ion-select')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('全群发言权限');
    expect(fixture.nativeElement.textContent).not.toContain('成员变动消息');
    expect(fixture.nativeElement.querySelector('ion-item:has(ion-label[color="danger"])').textContent).toContain(
      '退群',
    );
    await fixture.componentInstance['saveMembershipVisibility'](MembershipMessageVisibility.nobody);
    peer.expectNone('groups.update');
  });

  it('saves group restrictions, restores failed selections and removes management on live demotion', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin, speakingMode: SpeakingMode.unrestricted });
    const component = fixture.componentInstance;
    await component['openPage'](DetailView.Management);
    fixture.detectChanges();
    const entry = [...fixture.nativeElement.querySelectorAll('.detail-page ion-item')].find((row: Element) =>
      row.textContent?.includes('全群发言权限'),
    );
    expect(entry.textContent).toContain('不限制发言');
    expect(fixture.nativeElement.textContent).not.toContain('管理员不受发言限制');
    entry.click();
    await fixture.whenStable();
    fixture.detectChanges();
    const selector = fixture.nativeElement.querySelector('ion-radio-group');
    expect(selector.value).toBe(SpeakingMode.unrestricted);
    expect(selector.querySelectorAll('ion-radio')).toHaveLength(4);
    expect(fixture.nativeElement.querySelector('.detail-page ion-list + .list-note').textContent).toContain(
      '管理员不受发言限制',
    );
    selector.dispatchEvent(new CustomEvent('ionChange', { detail: { value: SpeakingMode.readOnly } }));
    fixture.detectChanges();
    expect(selector.querySelector('ion-radio').disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.policy-note ion-spinner')).not.toBeNull();
    const request = peer.expect('groups.updateSpeakingMode', {
      chatId: wireChat.id,
      speakingMode: SpeakingMode.readOnly,
    });
    expect(request.params).toEqual({ chatId: wireChat.id, speakingMode: SpeakingMode.readOnly });
    request.flush({ chatId: wireChat.id, speakingMode: 'readOnly' });
    await fixture.whenStable();
    await vi.waitFor(() => expect(component['busy']()).toBe(false));
    expect(component['speakingMode']()).toBe(SpeakingMode.readOnly);
    const failed = component['saveSpeakingMode'](SpeakingMode.unrestricted);
    peer
      .expect('groups.updateSpeakingMode', { chatId: wireChat.id, speakingMode: SpeakingMode.unrestricted })
      .error(RpcErrorCode.Forbidden);
    await failed;
    fixture.detectChanges();
    expect(selector.value).toBe(SpeakingMode.readOnly);
    expect(component['speakingMode']()).toBe(SpeakingMode.readOnly);
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        uid: testUser.uid,
        role: GroupRole.member,
        speakingMode: SpeakingMode.unrestricted,
        groupSpeakingMode: SpeakingMode.readOnly,
        effectiveSpeakingMode: SpeakingMode.readOnly,
      },
    });
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Info);
    expect(fixture.nativeElement.querySelector('ion-radio-group')).toBeNull();
    await component['saveSpeakingMode'](SpeakingMode.unrestricted);
    peer.expectNone('groups.updateSpeakingMode');
  });

  it('opens a group avatar in the existing viewer without exposing the URL in the route', async () => {
    const url = 'https://example.com/group.jpg';
    const fixture = await open({ ...wireChat, avatar: url, myRole: GroupRole.member });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture.nativeElement.querySelector('.avatar-preview').click();
    expect(navigate).toHaveBeenCalledWith(['/media'], {
      state: { media: [{ kind: MediaKind.Image, url }], initial: 0 },
    });
  });

  it('shows the notification state and opens the group menu even when muted', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.member });
    expect(fixture.nativeElement.querySelector('.avatar-preview')).toBeNull();
    const row = fixture.nativeElement.querySelector('app-chat-mute + ion-list ion-item');
    expect(row.textContent).toContain('已开启');
    expect(row.querySelector('ion-icon').icon).toBe(notificationsOutline);
    vi.spyOn(IonActionSheet.prototype, 'present').mockResolvedValue();
    vi.spyOn(IonActionSheet.prototype, 'onDidDismiss')
      .mockResolvedValueOnce({ role: 'destructive', data: { mode: 'alwaysMuted' } })
      .mockResolvedValue({ role: 'cancel' });
    row.click();
    (await peer.expectAsync('groups.updateNotificationSetting', { chatId: wireChat.id, mode: 'alwaysMuted' })).flush({
      chatId: wireChat.id,
      muteOverride: true,
      mutedUntil: null,
    });
    await vi.waitFor(() => expect(fixture.componentInstance['busy']()).toBe(false));
    fixture.detectChanges();
    expect(row.textContent).toContain('已静音');
    expect(row.querySelector('ion-icon').icon).toBe(notificationsOffOutline);
    row.click();
    await fixture.whenStable();
    expect(IonActionSheet.prototype.present).toHaveBeenCalledTimes(2);
    peer.expectNone('groups.updateNotificationSetting');
  });

  it('labels a temporary mute separately', async () => {
    const fixture = await open({ ...wireChat, mutedUntil: new Date(Date.now() + 3600000).toISOString() });
    const row = fixture.nativeElement.querySelector('app-chat-mute + ion-list ion-item');
    expect(row.textContent).toContain('临时静音');
    expect(row.querySelector('ion-icon').icon).toBe(notificationsOffOutline);
  });

  it('shows muted when the group default also mutes the chat after the timer expires', async () => {
    const fixture = await open({
      ...wireChat,
      muteOverride: undefined,
      mutedUntil: new Date(Date.now() + 3600000).toISOString(),
    });
    const row = fixture.nativeElement.querySelector('app-chat-mute + ion-list ion-item');
    expect(row.textContent).toContain('已静音');
  });

  it('groups management with members and places leave below media for admins', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const overview = fixture.nativeElement.querySelector('.details-content');
    expect(
      [...overview.querySelectorAll('.members ion-item')].map((item: Element) => item.textContent?.trim()),
    ).toEqual(['群管理', '群成员']);
    expect(overview.querySelector('.media-links + ion-list:last-child').textContent).toContain('退群');
    expect(fixture.nativeElement.querySelector('.quick-actions')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('入群管理');
    expect(fixture.nativeElement.querySelector('.field-edit, ion-select')).toBeNull();
  });

  it('keeps the members entry mounted and restores overview scroll when returning from management', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    const content = component['overview']();
    const scroll = document.createElement('div');
    scroll.scrollTop = 246;
    vi.spyOn(content, 'getScrollElement').mockResolvedValue(scroll);
    const restore = vi.spyOn(content, 'scrollToPoint').mockResolvedValue();
    const members = fixture.nativeElement.querySelector('.members ion-item:last-child');

    await component['openPage'](DetailView.Management);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-content').classList.contains('overview-covered')).toBe(true);
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBe(members);
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent).toContain('群管理');
    component['back']();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('ion-content').classList.contains('overview-covered')).toBe(false);

    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBe(members);
    expect(restore).toHaveBeenCalledWith(0, 246, 0);
    peer.expectNone('messages.list');
  });

  it('opens invitations inside management and returns through both pages without stacking a modal', async () => {
    const count = signal(0);
    vi.spyOn(TestBed.inject(JoinRequestInbox), 'countFor').mockImplementation((id) =>
      id === testChat.id ? count() : 0,
    );
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    const createModal = vi.spyOn(TestBed.inject(ModalController), 'create');
    expect(fixture.nativeElement.querySelector('.members ion-badge')).toBeNull();
    count.set(3);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.members ion-badge').textContent).toContain('3');
    fixture.nativeElement.querySelector('.members ion-item').click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Management);
    peer.expectNone('invites.list');
    const invite = fixture.nativeElement.querySelector('.detail-page ion-item:has(ion-badge)');
    expect(invite.textContent).toContain('入群管理');
    expect(invite.querySelector('ion-badge').textContent).toContain('3');
    count.set(0);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.members ion-badge, .detail-page ion-badge')).toBeNull();
    invite.click();
    await fixture.whenStable();
    fixture.detectChanges();
    peer.match('invites.list').forEach((request) => request.flush({ invites: [] }));
    peer.match('groups.list').forEach((request) => request.flush({ groups: [] }));
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-chat-invites')).not.toBeNull();
    expect(createModal).not.toHaveBeenCalled();
    component['back']();
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Management);
    expect(fixture.nativeElement.querySelector('app-chat-invites')).toBeNull();
    component['back']();
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Info);
  });

  it('ignores a pending panel entry after switching to a different chat', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    let resolve!: (element: HTMLElement) => void;
    vi.spyOn(component['overview'](), 'getScrollElement').mockReturnValue(new Promise((done) => (resolve = done)));
    const opening = component['openPage'](DetailView.Management);
    const nextId = encodeId('9007199254741993');
    fixture.componentRef.setInput('chatId', nextId);
    resolve(document.createElement('div'));
    await opening;
    expect(component['page']()).toBe(DetailView.Info);
    fixture.destroy();
  });

  it('has no chat-specific saved messages tab or menu entry', async () => {
    const fixture = await open();

    expect(fixture.nativeElement.textContent).not.toContain('本聊天收藏');
    expect(fixture.nativeElement.querySelector('app-saved-message-list')).toBeNull();
    peer.expectNone('savedMessages.listForChat');
  });

  it('shows live counts on the members entry and loads the searchable list only when opened', async () => {
    const counts = signal({ chatId: testChat.id, memberCount: 23, onlineCount: 4 });
    vi.spyOn(presence, 'groupLoading').mockReturnValue(false);
    vi.spyOn(presence, 'group').mockImplementation(() => counts());
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const entry = fixture.nativeElement.querySelector('.members ion-item:last-child');
    expect(fixture.nativeElement.querySelector('.profile app-group-presence')).toBeNull();
    expect(entry.textContent).toContain('23位成员');
    expect(entry.textContent).toContain('4人在线');
    counts.update((state) => ({ ...state, onlineCount: 5 }));
    fixture.detectChanges();
    expect(entry.textContent).toContain('5人在线');
    peer.expectNone('groups.listMembers');
    entry.click();
    await fixture.whenStable();
    fixture.detectChanges();
    flushMembers();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent).toContain('群成员');
    expect(fixture.nativeElement.querySelector('.detail-page app-chat-members ion-searchbar')).not.toBeNull();
    fixture.componentInstance['back']();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-chat-members')).toBeNull();
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBe(entry);
    peer.expectNone('groups.listMembers');
  });

  it('loads a direct topics link without loading members on entry or back', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('view', DetailView.Threads);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat });
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-chat-threads').textContent).toContain('暂无话题');
    peer.expectNone('groups.listMembers');
    fixture.componentInstance['back']();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).not.toBeNull();
  });

  it('opens topics alongside media on demand and preserves the members entry on return', async () => {
    const fixture = await open();
    const members = fixture.nativeElement.querySelector('.members ion-item:last-child');
    expect(members.textContent).toContain('群成员');
    expect(fixture.nativeElement.querySelector('.members ion-list-header, ion-segment')).toBeNull();
    const links = [...fixture.nativeElement.querySelectorAll('.media-links ion-item')];
    expect(links.map((el: Element) => el.textContent?.trim())).toEqual(['话题', '图片', '视频', '文件']);
    peer.expectNone('attachments.listForChat');
    peer.expectNone('threads.listForChat');
    links[0].click();
    await fixture.whenStable();
    fixture.detectChanges();
    peer
      .expect('threads.listForChat', threadParams())
      .flush({ threads: [{ ...wireMessage, threadInfo: { replyCount: 2 } }] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent).toContain('话题');
    expect(fixture.nativeElement.querySelector('.detail-page app-chat-threads').textContent).toContain('测试消息');
    fixture.componentInstance['back']();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-chat-threads')).toBeNull();
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBe(members);
    peer.expectNone('messages.list');
  });

  it.each([
    [ChatAttachmentKindFilter.image, '图片'],
    [ChatAttachmentKindFilter.video, '视频'],
    [ChatAttachmentKindFilter.other, '文件'],
  ] as const)('loads %s only on entry and returns to the same members entry after a retry', async (kind, title) => {
    const fixture = await open();
    const component = fixture.componentInstance;

    const members = fixture.nativeElement.querySelector('.members ion-item:last-child');
    peer.expectNone('attachments.listForChat');
    const scroll = document.createElement('div');
    scroll.scrollTop = 180;
    vi.spyOn(component['overview'](), 'getScrollElement').mockResolvedValue(scroll);
    const restore = vi.spyOn(component['overview'](), 'scrollToPoint').mockResolvedValue();
    await component['openPage'](kind);
    fixture.detectChanges();
    const first = peer.expect('attachments.listForChat', attachmentParams(kind));
    expect(first.params?.['kind']).toBe(kind);
    first.error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent.trim()).toBe(title);
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBe(members);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('app-chat-attachments app-load-error ion-button')).not.toBeNull();
    });
    (fixture.nativeElement.querySelector('app-chat-attachments app-load-error ion-button') as HTMLElement).click();
    peer.expect('attachments.listForChat', attachmentParams(kind)).flush({ attachments: [] });
    await fixture.whenStable();
    component['back']();
    await fixture.whenStable();

    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBe(members);
    expect(fixture.nativeElement.querySelector('app-chat-attachments')).toBeNull();
    expect(restore).toHaveBeenCalledWith(0, 180, 0);
    peer.expectNone('groups.listMembers');
    peer.expectNone('attachments.listForChat');
  });

  it('cancels an unfinished media read when returning and opens the next category independently', async () => {
    const fixture = await open();
    const component = fixture.componentInstance;
    await component['openPage'](ChatAttachmentKindFilter.image);
    fixture.detectChanges();
    const prior = peer.expect('attachments.listForChat', attachmentParams(ChatAttachmentKindFilter.image));
    component['back']();
    fixture.detectChanges();
    await component['openPage'](ChatAttachmentKindFilter.other);
    fixture.detectChanges();
    const current = peer.expect('attachments.listForChat', attachmentParams(ChatAttachmentKindFilter.other));
    prior.flush({ attachments: [{ id: 'stale' }] });
    current.flush({ attachments: [] });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent.trim()).toBe('文件');
    expect(fixture.nativeElement.querySelector('app-chat-attachments app-load-error')).toBeNull();
  });

  it('shows cached information and loads topics while details are still pending', async () => {
    const store = TestBed.inject(ChatStore);
    store.acceptChats([{ ...testChat, mutedUntil: '9999-12-31T23:59:59Z' }], store.snapshot());
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    const details = peer.expect('groups.get', { chatId: wireChat.id });
    expect(fixture.nativeElement.querySelector('.profile h2').textContent.trim()).toBe(testChat.name);
    expect(fixture.componentInstance['chat']()).toBe(store.get(testChat.id));
    expect(fixture.componentInstance['busy']()).toBe(false);
    expect(fixture.nativeElement.querySelector('ion-content > .page-loading')).toBeNull();
    details.flush({ ...wireChat, description: '群介绍' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.profile p').textContent.trim()).toBe('群介绍');
  });

  it('reuses shared details when the panel is reopened', async () => {
    const first = await open();
    first.destroy();
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.profile h2').textContent.trim()).toBe(testChat.name);
    peer.expectNone('groups.get');
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('keeps cached information and media available after detail loading fails', async () => {
    TestBed.inject(ChatStore).remember([testChat]);
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).error(RpcErrorCode.Unavailable);
    await vi.waitFor(() => expect(fixture.componentInstance['error']()).toBe(true));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.profile h2').textContent.trim()).toBe(testChat.name);
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).not.toBeNull();
    expect(fixture.componentInstance['error']()).toBe(true);
    const retry = fixture.componentInstance['load']();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat });
    await retry;
    expect(fixture.componentInstance['error']()).toBe(false);
    peer.expectNone('threads.listForChat');
  });

  it('loads a known peer relationship in parallel without blocking the profile or media', async () => {
    const friend = { uid: 2, username: '朋友', gender: 0 };
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm, peer: friend }]);
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    const details = peer.expect('groups.get', { chatId: wireChat.id });
    await Promise.resolve();
    const relationship = peer.expect('friends.getRelationship', { uid: 2 });
    expect(fixture.nativeElement.querySelector('.profile h2').textContent.trim()).toBe('朋友');
    peer.expectNone('threads.listForChat');
    details.flush({ ...wireChat, kind: GroupKind.dm, peer: friend });
    await vi.waitFor(() => expect(fixture.componentInstance['chat']()?.kind).toBe(GroupKind.dm));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-content > .page-loading')).toBeNull();
    relationship.flush({ peerUid: 2, isFriend: true });
    (await peer.expectAsync('friends.getPresenceSettings', { uid: 2 })).flush({
      override: FriendPresenceOverride.inherit,
    });
    peer.expect('friends.getReadReceiptSettings', { uid: 2 }).flush({ override: FriendReadReceiptOverride.inherit });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.quick-actions').textContent).toContain('解除好友');
    await fixture.componentInstance['openPage'](DetailView.Privacy);
    fixture.detectChanges();
    const notes = fixture.nativeElement.querySelectorAll('.detail-page ion-list:has(ion-select) + .list-note');
    expect(notes).toHaveLength(2);
    expect(notes[0].textContent).toContain('双方都允许分享时显示在线状态');
    expect(notes[1].textContent).toContain('双方都允许分享时显示已读回执');
    const selector: HTMLIonSelectElement = fixture.nativeElement.querySelector('ion-select');
    expect(selector.value).toBe(FriendPresenceOverride.inherit);
    selector.value = FriendPresenceOverride.hide;
    selector.dispatchEvent(new CustomEvent('ionChange', { detail: { value: FriendPresenceOverride.hide } }));
    const update = peer.expect('friends.updatePresenceSettings', { uid: 2, override: FriendPresenceOverride.hide });
    expect(update.params).toEqual({ uid: 2, override: FriendPresenceOverride.hide });
    update.flush({ override: FriendPresenceOverride.hide });
    await fixture.whenStable();
    expect(presence.invalidateUsers).toHaveBeenCalledWith([2]);
    expect(
      [...fixture.nativeElement.querySelectorAll('ion-segment-button')].map((el: Element) => el.textContent?.trim()),
    ).toEqual([]);
    expect(fixture.nativeElement.querySelector('.media-links').textContent).toContain('话题');
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBeNull();
  });

  it('shows an uncached profile before its friend relationship arrives', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-content > .page-loading')).not.toBeNull();
    peer.expectNone('threads.listForChat');
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...wireChat, kind: GroupKind.dm, peer: { uid: 2, username: '朋友', gender: 0 } });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.profile h2')?.textContent.trim()).toBe('朋友');
    });
    expect(fixture.nativeElement.querySelector('ion-content > .page-loading')).toBeNull();
    peer.expect('friends.getRelationship', { uid: 2 }).flush({ peerUid: 2, isFriend: true });
    (await peer.expectAsync('friends.getPresenceSettings', { uid: 2 })).flush({
      override: FriendPresenceOverride.inherit,
    });
    peer.expect('friends.getReadReceiptSettings', { uid: 2 }).flush({ override: FriendReadReceiptOverride.inherit });
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('keeps a directly opened privacy page through delayed relationship loading and retry', async () => {
    const fixture = createDetails();
    const component = fixture.componentInstance;
    fixture.componentRef.setInput('user', { uid: 2, username: '朋友', gender: 0 });
    fixture.componentRef.setInput('view', DetailView.Privacy);
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Privacy);
    expect(fixture.nativeElement.querySelector('ion-list ion-spinner')).not.toBeNull();
    const first = await peer.expectAsync('friends.getRelationship', { uid: 2 });
    const initial = component['relationshipQuery']()!.ensure();
    first.error(RpcErrorCode.Unavailable);
    await initial;
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Privacy);
    const retry = fixture.nativeElement.querySelector(
      'ion-content:not([hidden]) app-load-error ion-button',
    ) as HTMLElement;
    expect(retry).not.toBeNull();
    retry.click();
    const retrying = await peer.expectAsync('friends.getRelationship', { uid: 2 });
    const loaded = component['relationshipQuery']()!.ensure();
    retrying.flush({ peerUid: 2, isFriend: true });
    await loaded;
    (await peer.expectAsync('friends.getPresenceSettings', { uid: 2 })).flush({
      override: FriendPresenceOverride.share,
    });
    peer.expect('friends.getReadReceiptSettings', { uid: 2 }).flush({ override: FriendReadReceiptOverride.hide });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Privacy);
    expect(fixture.nativeElement.querySelectorAll('ion-select')).toHaveLength(2);
    const refresh = component['relationshipQuery']()!.refresh();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    await refresh;
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Info);
    expect(fixture.nativeElement.querySelector('ion-select')).toBeNull();
  });

  it('does not let a prior friend presence response overwrite the newly selected friend', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('user', { uid: 2, username: '甲', gender: 0 });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: true });
    const prior = await peer.expectAsync('friends.getPresenceSettings', { uid: 2 });
    const priorReceipt = peer.expect('friends.getReadReceiptSettings', { uid: 2 });

    fixture.componentRef.setInput('user', { uid: 3, username: '乙', gender: 0 });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 3 })).flush({ peerUid: 3, isFriend: true });
    const current = await peer.expectAsync('friends.getPresenceSettings', { uid: 3 });
    peer.expect('friends.getReadReceiptSettings', { uid: 3 }).flush({ override: FriendReadReceiptOverride.share });
    priorReceipt.flush({ override: FriendReadReceiptOverride.hide });
    current.flush({ override: FriendPresenceOverride.hide });
    prior.flush({ override: FriendPresenceOverride.inherit });
    await fixture.whenStable();
    fixture.detectChanges();

    await fixture.componentInstance['openPage'](DetailView.Privacy);
    fixture.detectChanges();
    expect((fixture.nativeElement.querySelector('ion-select') as HTMLIonSelectElement).value).toBe(
      FriendPresenceOverride.hide,
    );
    expect((fixture.nativeElement.querySelectorAll('ion-select')[1] as HTMLIonSelectElement).value).toBe(
      FriendReadReceiptOverride.share,
    );
  });

  it('keeps an open profile synchronized with exception edits and ignores older reads', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('user', { uid: 2, username: '甲', gender: 0 });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: true });
    const prior = await peer.expectAsync('friends.getPresenceSettings', { uid: 2 });
    const receipt = peer.expect('friends.getReadReceiptSettings', { uid: 2 });
    const store = TestBed.inject(ChatStore);
    store.publishPrivacyOverride(PrivacyExceptionKind.presence, 2, false);
    store.publishPrivacyOverride(PrivacyExceptionKind.readReceipts, 2, true);
    prior.flush({ override: FriendPresenceOverride.inherit });
    receipt.flush({ override: FriendReadReceiptOverride.hide });
    await fixture.whenStable();
    expect(fixture.componentInstance['presenceOverride']()).toBe(FriendPresenceOverride.hide);
    expect(fixture.componentInstance['receiptOverride']()).toBe(FriendReadReceiptOverride.share);
    store.publishPrivacyOverride(PrivacyExceptionKind.presence, 3, true);
    expect(fixture.componentInstance['presenceOverride']()).toBe(FriendPresenceOverride.hide);
    store.publishPrivacyOverride(PrivacyExceptionKind.presence);
    store.publishPrivacyOverride(PrivacyExceptionKind.readReceipts);
    expect(fixture.componentInstance['presenceOverride']()).toBe(FriendPresenceOverride.inherit);
    expect(fixture.componentInstance['receiptOverride']()).toBe(FriendReadReceiptOverride.inherit);
  });

  it('keeps the newest chat when a previous detail request completes later', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    const previous = peer.expect('groups.get', { chatId: wireChat.id });
    peer.expectNone('threads.listForChat');
    const nextId = encodeId('9007199254741993');
    fixture.componentRef.setInput('chatId', nextId);
    fixture.detectChanges();
    peer
      .expect('groups.get', { chatId: decodeId(nextId) })
      .flush({ ...wireChat, id: decodeId(nextId), name: '当前群' });
    await fixture.whenStable();
    fixture.detectChanges();
    previous.flush({ ...wireChat });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['chat']()?.name).toBe('当前群');
  });

  it('edits fields in place and saves only the chosen field, preserving another draft', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin, description: '原简介' });
    const component = fixture.componentInstance;
    await component['openPage'](DetailView.Management);
    fixture.detectChanges();
    const { Name, Description } = component['Field'];
    expect(fixture.nativeElement.querySelectorAll('.field-edit')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('.avatar-edit')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.group-editor')).not.toBeNull();
    component['edit'](Name);
    component['edit'](Description);
    fixture.detectChanges();
    const name = fixture.nativeElement.querySelector('input.profile-input') as HTMLInputElement;
    const description = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
    expect(name.value).toBe(wireChat.name);
    expect(description.value).toBe('原简介');
    name.value = '新群名';
    name.dispatchEvent(new Event('input'));
    description.value = '尚未保存的简介';
    description.dispatchEvent(new Event('input'));
    const saving = component['save'](Name);
    await component['save'](Name);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('h2 .field-edit ion-spinner')).not.toBeNull();
    const patch = peer.expect('groups.update', { chatId: wireChat.id, name: '新群名' });
    expect(patch.params).toEqual({ chatId: wireChat.id, name: '新群名' });
    patch.flush(null);
    await Promise.resolve();
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...wireChat, name: '新群名', myRole: GroupRole.admin, description: '原简介' });
    await saving;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.group-editor h2').textContent.trim()).toBe('新群名');
    expect(fixture.nativeElement.querySelector('input.profile-input')).toBeNull();
    expect(description.value).toBe('尚未保存的简介');
    expect(component['edits']().description?.value).toBe('尚未保存的简介');
  });

  it('keeps a failed field open for retry and permits clearing the description', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin, description: '原简介' });
    const component = fixture.componentInstance;
    await component['openPage'](DetailView.Management);
    fixture.detectChanges();
    const field = component['Field'].Description;
    component['edit'](field);
    component['fields'].description!.value().value.set('');
    const saving = component['save'](field);
    const patch = peer.expect('groups.update', { chatId: wireChat.id, description: '' });
    expect(patch.params).toEqual({ chatId: wireChat.id, description: '' });
    patch.error(RpcErrorCode.Unavailable);
    await saving;
    expect(component['busy']()).toBe(false);
    expect(component['edits']().description?.value).toBe('');
    expect(IonToast.prototype.present).toHaveBeenCalled();
    const retry = component['save'](field);
    peer.expect('groups.update', { chatId: wireChat.id, description: '' }).flush(null);
    await Promise.resolve();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin, description: '' });
    await retry;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('textarea')).toBeNull();
    expect(fixture.nativeElement.querySelector('.group-editor p').textContent).toContain('添加群简介');
  });

  it('does not save an empty name or unchanged text and ignores Enter during composition', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    const field = component['Field'].Name;
    component['edit'](field);
    await component['save'](field);
    expect(component['edits']().name).toBeUndefined();
    component['edit'](field);
    component['fields'].name!.value().value.set('   ');
    await component['save'](field);
    expect(component['edits']().name?.value).toBe('   ');
    component['fields'].name!.value().value.set('候选群名');
    component['editKeydown'](new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }), field);
    expect(component['edits']().name?.value).toBe('候选群名');
    const discard = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    await component['escapeEdit'](field);
    expect(component['edits']().name?.value).toBe('候选群名');
    discard.mockResolvedValue(true);
    await component['escapeEdit'](field);
    expect(component['edits']().name).toBeUndefined();
    peer.expectNone('groups.update');
  });

  it('checks all group edits before leaving, retains cancelled changes and clears confirmed edits', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin, description: '原简介' });
    const component = fixture.componentInstance;
    const register = vi.spyOn(TestBed.inject(PanelNavigation), 'registerLeaveCheck');
    fixture.componentRef.setInput('panelPath', '/chats/chat/100/info');
    fixture.detectChanges();
    const leave = register.mock.calls[0][1];
    component['edit'](component['Field'].Name);
    component['edit'](component['Field'].Description);
    component['fields'].description!.value().value.set('未保存简介');
    const confirm = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    expect(await leave()).toBe(false);
    expect(component['edits']().description?.value).toBe('未保存简介');
    confirm.mockResolvedValue(true);
    expect(await leave()).toBe(true);
    expect(component['edits']()).toEqual({ name: undefined, description: undefined });
    component['edit'](component['Field'].Description);
    expect(component['edits']().description?.value).toBe('原简介');
    expect(await leave()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    fixture.destroy();
    peer.expectNone('groups.update');
  });

  it('confirms the inline cancel button and does not discard edits made while confirmation is pending', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    component['edit'](component['Field'].Name);
    component['fields'].name!.value().value.set('修改');
    let resolve!: (discard: boolean) => void;
    vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockReturnValue(new Promise((done) => (resolve = done)));
    const discard = component['discardEdits']([component['Field'].Name]);
    component['fields'].name!.value().value.set('后续修改');
    resolve(true);
    expect(await discard).toBe(false);
    expect(component['edits']().name?.value).toBe('后续修改');
  });

  it.each([
    [GroupKind.group, GroupRole.member, false],
    [GroupKind.dm, GroupRole.admin, false],
    [GroupKind.group, GroupRole.admin, true],
  ])('does not allow editing for kind %s, role %s, topic %s', async (kind, myRole, thread) => {
    const fixture = await open({ ...wireChat, kind, myRole });
    const component = fixture.componentInstance;
    if (thread) {
      fixture.componentRef.setInput('threadId', testMessage.id);
      fixture.detectChanges();
      peer.expectNone('threads.listParticipants');
      peer
        .expect('threads.getSubscriptionStatus', { chatId: wireChat.id, threadRootId: decodeId(testMessage.id) })
        .flush({ subscribed: false, archived: false });
    }
    fixture.detectChanges();
    component['edit'](component['Field'].Name);
    expect(component['canManage']()).toBe(false);
    expect(component['edits']().name).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.field-edit')).toBeNull();
    expect(fixture.nativeElement.querySelector('.avatar-edit')).toBeNull();
  });

  it('refreshes the saved chat without closing a new chat field being edited', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const component = fixture.componentInstance;
    const field = component['Field'].Name;
    component['edit'](field);
    component['fields'].name!.value().value.set('旧群改名');
    const saving = component['save'](field);
    const patch = peer.expect('groups.update', { chatId: wireChat.id, name: '旧群改名' });
    const nextId = encodeId('9007199254741993');
    fixture.componentRef.setInput('chatId', nextId);
    fixture.detectChanges();
    peer
      .expect('groups.get', { chatId: decodeId(nextId) })
      .flush({ ...wireChat, id: decodeId(nextId), name: '当前群', myRole: GroupRole.admin });
    await fixture.whenStable();
    component['edit'](field);
    expect(component['busy']()).toBe(false);
    patch.flush(null);
    await Promise.resolve();
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...wireChat, name: '旧群改名', myRole: GroupRole.admin });
    await saving;
    expect(component['edits']().name?.value).toBe('当前群');
    expect(component['error']()).toBe(false);
  });

  it('does not navigate away when a leave request finishes after the panel was closed', async () => {
    const fixture = await open();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    alert.onDidDismiss.mockResolvedValue({ role: 'confirm' });
    const removeChat = vi.spyOn(TestBed.inject(JoinRequestInbox), 'removeChat');
    const leaving = fixture.componentInstance['leave']();
    await vi.waitFor(() => expect(fixture.componentInstance['busy']()).toBe(true));
    const request = peer.expect('groups.removeMember', { chatId: wireChat.id, uid: testUser.uid });
    fixture.destroy();
    request.flush(null);
    await leaving;
    expect(removeChat).toHaveBeenCalledWith(testChat.id);
    expect(TestBed.inject(ChatListStore).refreshChats).toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('closes the panel flow when the close button is tapped', async () => {
    const fixture = await open();
    fixture.detectChanges();
    const dismiss = vi.spyOn(TestBed.inject(PanelNavigation), 'close').mockResolvedValue(true);
    const overview = fixture.nativeElement.querySelector('ion-content');
    const header = overview.previousElementSibling;
    expect(header.tagName).toBe('ION-HEADER');
    expect(header.querySelector('ion-title').textContent.trim()).toBe('聊天信息');
    expect(overview.querySelector('app-modal-button[slot="fixed"]')).toBeNull();
    (header.querySelector('ion-buttons[slot="end"] button') as HTMLButtonElement).click();
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('offers a separate return to the source when the profile has parent panels', async () => {
    const panels = TestBed.inject(PanelNavigation);
    const paths = signal<string[]>([]);
    vi.spyOn(panels, 'paths').mockImplementation(paths);
    const fixture = await open();
    expect(fixture.nativeElement.querySelector(':scope > ion-header app-modal-button[back]')).toBeNull();
    paths.set(['/settings', '/profile/2']);
    fixture.detectChanges();
    const close = vi.spyOn(panels, 'close');
    (
      fixture.nativeElement.querySelector(':scope > ion-header ion-buttons[slot="start"] button') as HTMLButtonElement
    ).click();
    expect(panels.back).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('shows thread details and switches one action from subscription to archive and unarchive', async () => {
    const fixture = await open();
    expect(fixture.nativeElement.querySelector('.quick-actions')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('退群');
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('threadRoot', testMessage);
    fixture.detectChanges();
    peer.expectNone('threads.listParticipants');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(
      [...fixture.nativeElement.querySelectorAll('ion-segment-button')].map((el: Element) => el.textContent?.trim()),
    ).toEqual([]);
    expect(fixture.nativeElement.querySelector('.media-links').textContent).not.toContain('话题');
    expect(fixture.nativeElement.querySelector('.members').textContent).toContain('话题参与者');
    expect(fixture.nativeElement.querySelector('app-group-presence')).toBeNull();
    await fixture.componentInstance['openPage'](DetailView.Members);
    fixture.detectChanges();
    peer
      .expect('threads.listParticipants', { chatId: wireChat.id, threadRootId: decodeId(testMessage.id), limit: 100 })
      .flush({ participants: [testMessage.sender] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-thread-participants').textContent).toContain(
      testMessage.sender.name,
    );
    fixture.componentInstance['back']();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-thread-participants')).toBeNull();
    peer.expectNone('groups.listMembers');
    peer.expectNone('attachments.listForChat');
    peer.expectNone('savedMessages.listForChat');
    expect(fixture.nativeElement.querySelector('.profile h2').textContent.trim()).toBe(testMessage.message);
    peer
      .expect('threads.getSubscriptionStatus', { chatId: wireChat.id, threadRootId: decodeId(testMessage.id) })
      .flush({ subscribed: false, archived: false });
    await fixture.whenStable();
    fixture.detectChanges();
    const buttons = () => [...fixture.nativeElement.querySelectorAll('.quick-actions ion-button')] as HTMLElement[];
    expect(buttons().map((button) => button.textContent?.trim())).toEqual(['订阅']);
    expect(buttons()[0].querySelector('ion-icon')?.icon).toBe(notificationsOutline);
    expect(fixture.nativeElement.querySelector('.profile p').textContent.trim()).toBe(`${testChat.name} 中的话题`);
    for (const [method, endpoint, label, icon] of [
      ['PUT', 'subscribe', '归档', archiveOutline],
      ['PUT', 'archive', '已归档', archive],
      ['DELETE', 'archive', '归档', archiveOutline],
    ]) {
      buttons()[0].click();
      fixture.detectChanges();
      expect(buttons()[0].querySelector('ion-spinner')).toBeNull();
      expect(buttons()[0].textContent?.trim()).toBe(label);
      const write = peer.expect(
        endpoint === 'subscribe'
          ? 'threads.subscribe'
          : endpoint === 'archive' && method === 'PUT'
            ? 'threads.archive'
            : 'threads.unarchive',
        { chatId: wireChat.id, threadRootId: decodeId(testMessage.id) },
      );
      // The membership push can arrive before the write response.
      events.next({
        type: ServerWsMessageType.threadMembershipChanged,
        payload: { chatId: testChat.id, threadRootId: testMessage.id },
      });
      await fixture.whenStable();
      fixture.detectChanges();
      const refresh = peer.expect('threads.getSubscriptionStatus', {
        chatId: wireChat.id,
        threadRootId: decodeId(testMessage.id),
      });
      const loadingLabel = buttons()[0].textContent?.trim();
      refresh.flush({ subscribed: true, archived: label === '已归档' });
      await fixture.whenStable();
      write.flush(null);
      expect(loadingLabel).toBe(label);
      await fixture.whenStable();
      fixture.detectChanges();
      expect(buttons().map((button) => button.textContent?.trim())).toEqual([label]);
      await vi.waitFor(() => expect(buttons()[0].querySelector('ion-icon')?.icon).toBe(icon));
    }
    expect(fixture.nativeElement.querySelector('.avatar-badge').textContent.trim()).toBe('测');
    expect(fixture.nativeElement.querySelector('app-chat-avatar').style.getPropertyValue('--avatar-size')).toBe('88px');
  });

  it('deletes a confirmed friend through the friend endpoint, not the group member endpoint', async () => {
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...wireChat, kind: GroupKind.dm, peer: { uid: 2, username: '朋友', gender: 0 } });
    await Promise.resolve();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: true });
    (await peer.expectAsync('friends.getPresenceSettings', { uid: 2 })).flush({
      override: FriendPresenceOverride.inherit,
    });
    peer.expect('friends.getReadReceiptSettings', { uid: 2 }).flush({ override: FriendReadReceiptOverride.inherit });
    await Promise.resolve();
    fixture.detectChanges();
    peer.expectNone('threads.listForChat');
    await fixture.whenStable();
    fixture.detectChanges();
    const actions = () =>
      [...fixture.nativeElement.querySelectorAll('.quick-actions ion-button')].map((button: Element) =>
        button.textContent?.trim(),
      );
    expect(actions()).toEqual(['个人空间', '发消息', '解除好友', '拉黑']);
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    expect(actions()).toEqual(['个人空间', '解除好友', '拉黑']);

    await fixture.componentInstance['openPage'](DetailView.Privacy);
    fixture.detectChanges();
    expect(
      [...fixture.nativeElement.querySelectorAll('ion-segment-button')].map((el: Element) => el.textContent?.trim()),
    ).toEqual([]);
    expect(fixture.nativeElement.querySelector('.media-links').textContent).toContain('话题');
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBeNull();
    alert.onDidDismiss.mockResolvedValue({ role: 'confirm' });
    const deleting = fixture.componentInstance['leave']();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    peer.expect('friends.remove', { uid: 2 }).flush(null);
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    await deleting;
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-select')).toBeNull();
    peer.expectNone('friends.getPresenceSettings');
    expect(navigate).toHaveBeenCalledWith(['/chats']);
    expect(fixture.componentInstance['error']()).toBe(false);
  });

  it('does not leave a group when the confirmation is cancelled', async () => {
    const fixture = await open();
    alert.onDidDismiss.mockResolvedValue({ role: 'cancel' });
    await fixture.componentInstance['leave']();
    peer.expectNone('groups.removeMember');
    expect(fixture.componentInstance['busy']()).toBe(false);
  });
});
