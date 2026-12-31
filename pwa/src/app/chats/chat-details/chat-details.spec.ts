import { ManagedGroups } from '../managed-groups';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { MediaKind } from '../../messages/message-attachments/media-kind';
import { IonActionSheet, AlertController, IonToast, ModalController } from '@ionic/angular';
import { archiveOffOutline } from '../../ui/archive-off-outline';
import { archiveOutline, chatbubblesOutline, notificationsOffOutline, notificationsOutline } from 'ionicons/icons';
import { firstValueFrom, Subject } from 'rxjs';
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
  MessageType,
  PrivacyExceptionKind,
  ChatMembershipChangeKind,
  ServerWsMessageType,
  SpeakingMode,
  SystemMessageKind,
  type ServerWsMessage,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { decodeId, encodeId } from '../../api/snowflake-id';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { BlockedGroupMessages } from '../blocked-group-messages';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { DiscardChanges } from '../../navigation/discard-changes';
import { Presence } from '../../presence/presence';
import { SessionStore } from '../../session/session-store';
import { JoinRequestInbox } from '../join-requests/join-request-inbox';
import { ChatListStore, FriendRequestAction } from '../chat-list-store';
import { ChatStore } from '../chat-store';
import { ChatDetails, DetailView } from './chat-details';

const threadParams = (chatId = wireChat.id) => ({ chatId, limit: 50, order: 'recent', includeLastReply: true });
const attachmentParams = (kind: ChatAttachmentKindFilter) => ({
  chatId: wireChat.id,
  kind,
  includeSender: kind === ChatAttachmentKindFilter.other,
  limit: 36,
});

describe('ChatDetails', () => {
  let peer: RpcTestPeer;
  const events = new Subject<ServerWsMessage>();
  const resync = new Subject<ResyncReason>();
  const realtime = mockRealtime({ events$: events, resync$: resync });
  const alert = { present: vi.fn(), onDidDismiss: vi.fn() };
  let presence: Presence;
  let measureLayout: () => void;
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          measureLayout = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    alert.present.mockReset();
    alert.onDidDismiss.mockReset();
    vi.spyOn(IonToast.prototype, 'present').mockClear().mockResolvedValue();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: Connection, useValue: realtime },
        { provide: SessionStore, useValue: { user: signal(testUser) } },
        {
          provide: ChatListStore,
          useValue: { refreshChats: vi.fn(), refreshFriendChat: vi.fn(), decideRequest: vi.fn() },
        },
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
      vi.unstubAllGlobals();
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

  const target = {
    uid: 2,
    username: '小李',
    gender: 0,
    role: GroupRole.member,
    speakingMode: SpeakingMode.unrestricted,
    joinedAt: '',
  };
  const management = {
    role: GroupRole.member,
    speakingMode: SpeakingMode.unrestricted,
    groupSpeakingMode: SpeakingMode.unrestricted,
  };
  const sourceGroup = { name: testChat.name, joinedAt: '2025-08-16T12:00:00Z', management };
  async function profile(view = DetailView.Info, permissions: typeof management | null = management) {
    const fixture = createDetails();
    fixture.componentRef.setInput('user', {
      ...target,
      medals: [],
      commonGroupCount: 1,
      groupMembership: { ...sourceGroup, management: permissions },
    });
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('view', view);
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    return fixture;
  }
  function memberRead(groupId = wireChat.id) {
    return peer.expectAsync('users.getGroupMembership', { groupId, uid: target.uid });
  }

  const firstGroup = { id: wireChat.id, name: '摄影群', avatar: '/group.jpg' };
  const secondGroup = { id: '9007199254740999', name: '读书群' };
  const commonPage = { uid: target.uid, limit: 50 };

  it('shows a shared group count for a non-friend and loads the paginated list only on demand', async () => {
    const fixture = createDetails();
    const root: HTMLElement = fixture.nativeElement;
    fixture.componentRef.setInput('user', { ...target, medals: [], commonGroupCount: 2 });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({
      peerUid: 2,
      isFriend: false,
      blocking: true,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const entry = root.querySelector<HTMLElement>('ion-item:has(ion-note)')!;
    expect(entry.textContent).toContain('共同群聊');
    expect(entry.querySelector('ion-note')?.textContent).toBe('2');
    peer.expectNone('users.listCommonGroups');
    peer.expectNone('users.getGroupMembership');
    entry.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('.detail-page ion-title')?.textContent).toContain('(2)');
    expect(root.querySelector('app-common-groups app-detail-list-skeleton')).not.toBeNull();
    peer.expect('users.listCommonGroups', commonPage).flush({ groups: [firstGroup], nextCursor: firstGroup.id });
    await fixture.whenStable();
    fixture.detectChanges();
    const row = root.querySelector<HTMLElement>('app-common-groups ion-item')!;
    expect(row.textContent).toContain(firstGroup.name);
    expect(row.querySelector('app-chat-avatar')).not.toBeNull();
    const scroll = root.querySelector('ion-infinite-scroll')!;
    scroll.complete = vi.fn().mockResolvedValue(undefined);
    scroll.dispatchEvent(new CustomEvent('ionInfinite'));
    const next = { ...commonPage, after: firstGroup.id };
    peer.expect('users.listCommonGroups', next).error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(scroll.complete).toHaveBeenCalledOnce();
    expect(root.querySelector('app-common-groups ion-item')).toBe(row);
    root.querySelector<HTMLElement>('app-common-groups app-load-error ion-button')!.click();
    peer.expect('users.listCommonGroups', next).flush({ groups: [secondGroup], nextCursor: null });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('ion-infinite-scroll')).toBeNull();
    const rows = root.querySelectorAll<HTMLElement>('app-common-groups ion-item');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toBe(row);
    const navigate = vi.spyOn(TestBed.inject(ConversationNavigation), 'openCommonGroup').mockResolvedValue(true);
    rows[1].click();
    expect(navigate).toHaveBeenCalledWith(encodeId(secondGroup.id));
    fixture.componentInstance['back']();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    expect(root.querySelector('ion-item:has(ion-note)')).toBe(entry);
  });

  it.each(['uncached', 'listed', 'summary', 'partial', 'stale'])(
    'only reuses complete, fresh DM data (%s)',
    async (source) => {
      const store = TestBed.inject(ChatStore);
      const dm = { ...testChat, kind: GroupKind.dm, peer: target };
      if (source === 'summary' || source === 'partial') store.remember([dm]);
      else if (source !== 'uncached') store.acceptChats([dm], store.snapshot());
      if (source === 'partial') {
        events.next({
          type: ServerWsMessageType.notificationExceptionsCleared,
          payload: { kind: GroupKind.dm, chatIds: [dm.id] },
        });
      }
      if (source === 'stale') store.invalidate();
      const fixture = createDetails();
      fixture.componentRef.setInput('chatId', dm.id);
      fixture.componentRef.setInput('currentConversation', true);
      fixture.detectChanges();
      const actions: HTMLElement = fixture.nativeElement.querySelector('.quick-actions');
      expect(actions.querySelector('ion-button')).toBeNull();
      expect(actions.querySelector('.action-placeholder')).not.toBeNull();
      expect(fixture.nativeElement.querySelector('.details-content app-profile-description')).toBeNull();
      if (source === 'listed') peer.expectNone('groups.get');
      else
        peer
          .expect('groups.get', { chatId: wireChat.id })
          .flush({ ...wireChat, kind: GroupKind.dm, peer: target, archived: true });
      const relationship = await peer.expectAsync('friends.getRelationship', { uid: 2 });
      fixture.detectChanges();
      expect(actions.querySelector('ion-button')).toBeNull();
      relationship.flush({ peerUid: 2, isFriend: true });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(actions.querySelectorAll('ion-button')).toHaveLength(3);
      const search = actions.children[1];
      expect(fixture.nativeElement.textContent).not.toContain('隐私设置');
      peer.expect('users.get', { uid: 2 }).flush({ ...target, medals: [], commonGroupCount: 3 });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain('共同群聊');
      expect(fixture.componentInstance['notificationStatus']()).toBeDefined();
      expect(actions.children[1]).toBe(search);
      expect(fixture.nativeElement.textContent).toContain('隐私设置');
      expect(actions.querySelector('.action-placeholder')).toBeNull();
      expect(Array.from(actions.children, (button) => button.textContent.trim())).toEqual([
        '个人空间',
        '搜索',
        source === 'listed' ? '归档' : '取消归档',
      ]);
    },
  );

  it('checks a cached DM profile without reusing the count, and hides the entry when there are no groups', async () => {
    const store = TestBed.inject(ChatStore);
    const prime = firstValueFrom(store.getProfile(2).result);
    peer.expect('users.get', { uid: 2 }).flush({ ...target, medals: [], commonGroupCount: 3, signature: '你好' });
    await prime;
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, kind: GroupKind.dm, peer: target });
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: true });
    const count = await peer.expectAsync('users.getGroupMembership', { uid: 2 });
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.textContent).toContain('你好');
    expect(root.textContent).not.toContain('共同群聊');
    count.flush({ commonGroupCount: 0, groupMembership: null });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.textContent).not.toContain('共同群聊');
    expect(root.textContent).toContain('隐私设置');
    peer.expectNone('users.get');
    peer.expectNone('users.listCommonGroups');
  });

  it('keeps shared rows on reconnect and ignores delayed results after a departure', async () => {
    const fixture = await profile(DetailView.CommonGroups);
    const root: HTMLElement = fixture.nativeElement;
    peer.expect('users.listCommonGroups', commonPage).flush({ groups: [firstGroup] });
    await fixture.whenStable();
    fixture.detectChanges();
    const row = root.querySelector('app-common-groups ion-item');
    expect(row?.textContent).toContain(firstGroup.name);
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush(testUser);
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    const count = await memberRead();
    const stale = peer.expect('users.listCommonGroups', commonPage);
    fixture.detectChanges();
    expect(root.querySelector('app-common-groups ion-item')).toBe(row);
    expect(root.querySelector('app-common-groups app-detail-list-skeleton')).toBeNull();
    events.next({
      type: ServerWsMessageType.message,
      payload: {
        ...testMessage,
        messageType: MessageType.system,
        systemKind: SystemMessageKind.member_left,
        sender: target,
      },
    });
    fixture.detectChanges();
    expect(root.querySelector('app-common-groups ion-item')).toBeNull();
    count.flush({ commonGroupCount: 1, groupMembership: sourceGroup });
    stale.flush({ groups: [firstGroup] });
    peer.expect('users.listCommonGroups', commonPage).flush({ groups: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('app-common-groups')?.textContent).toContain('暂无共同群聊');
    expect(fixture.componentInstance['membership'].commonCount()).toBe(0);
    expect(fixture.componentInstance['sourceMembership']()).toBeUndefined();
  });

  it('uses the complete list to correct a stale source membership even without a departure message', async () => {
    const fixture = await profile();
    const component = fixture.componentInstance;
    const old = component['membership'].refresh();
    const stale = await memberRead();
    await component['openPage'](DetailView.CommonGroups);
    fixture.detectChanges();
    peer.expect('users.listCommonGroups', commonPage).flush({ groups: [secondGroup] });
    await fixture.whenStable();
    stale.flush({ groupMembership: sourceGroup, commonGroupCount: 2 });
    await old;
    component['back']();
    fixture.detectChanges();
    expect(component['membership'].commonCount()).toBe(1);
    expect(component['sourceMembership']()).toBeUndefined();
    expect(component['membership'].member()).toBeNull();
  });

  it('rechecks the count when the viewer joins a group while a profile is still loading', async () => {
    const fixture = createDetails();
    const store = TestBed.inject(ChatStore);
    const version = store.snapshot();
    events.next({
      type: ServerWsMessageType.chatMembershipChanged,
      payload: { kind: ChatMembershipChangeKind.group_joined, chatId: testChat.id },
    });
    fixture.componentRef.setInput('profileReadVersion', version);
    fixture.componentRef.setInput('user', { ...target, medals: [], commonGroupCount: 0 });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: true });
    (await peer.expectAsync('users.getGroupMembership', { uid: 2 })).flush({ commonGroupCount: 2 });
    await fixture.whenStable();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const entry = root.querySelector('ion-item:has(ion-note)')!;
    expect(entry.textContent).toContain('共同群聊');
    expect(entry.querySelector('ion-note')?.textContent).toBe('2');
    expect(entry.nextElementSibling?.textContent).toContain('隐私设置');
    peer.expectNone('users.listCommonGroups');
  });

  it('drops the previous user’s list and count immediately when the profile switches', async () => {
    const fixture = await profile(DetailView.CommonGroups);
    const old = peer.expect('users.listCommonGroups', commonPage);
    fixture.componentRef.setInput('user', { ...target, uid: 3, medals: [], commonGroupCount: 0 });
    fixture.componentRef.setInput('sourceGroupId', undefined);
    fixture.componentRef.setInput('view', DetailView.Info);
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 3 })).flush({ peerUid: 3, isFriend: false });
    old.flush({ groups: [firstGroup] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain(firstGroup.name);
    expect(fixture.componentInstance['membership'].commonCount()).toBe(0);
    fixture.componentRef.setInput('user', { ...testUser, medals: [], commonGroupCount: 9 });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('共同群聊');
  });

  it('falls back to the profile and shows the source join date on a non-admin management link', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('view', DetailView.MemberManagement);
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('user', {
      ...target,
      userGroup: { groupId: 15, name: '资深会员', chatGroupColor: '#8550ac' },
      medals: [],
      customStatus: '周末摄影师',
      signature: '喜欢拍日落',
      commonGroupCount: 1,
      registeredAt: '2018-06-12T12:00:00Z',
      groupMembership: { name: '摄影群', joinedAt: '2025-08-16T12:00:00Z' },
    });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({
      peerUid: 2,
      isFriend: false,
      hasPendingOutgoingRequest: true,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    peer.expectNone('users.getGroupMembership');
    peer.expectNone('groups.get');
    const intro = root.querySelector('app-forum-profile app-profile-description')!;
    expect(intro.querySelector('.custom-status')?.textContent).toBe('周末摄影师');
    expect(intro.querySelector('.custom-status + .copy')?.textContent).toBe('喜欢拍日落');
    expect(intro.querySelector('.label')).toBeNull();
    const source = root.querySelector('app-forum-profile + .source-group');
    expect(source?.textContent).toContain('摄影群');
    expect(source?.textContent).toContain('2025');
    expect(source?.nextElementSibling?.textContent).toContain('共同群聊');
    expect(root.textContent).not.toContain('成员管理');
    expect(root.querySelector('.profile')?.textContent).not.toContain('周末摄影师');
    expect(root.querySelector('.profile')?.textContent).not.toContain('资深会员');
    expect(root.querySelector('.forum')?.textContent).toContain('资深会员');
    expect(root.querySelector('.forum')?.textContent).toContain('注册时间：2018年6月');
    expect(root.querySelector('.forum ion-icon')).toBeNull();
    expect(root.querySelector('.quick-actions')?.textContent).toContain('已发送申请');
    expect(root.querySelector('.relationship-actions:last-child')?.textContent?.trim()).toBe('拉黑');
    peer.expectNone('users.get');
    peer.expectNone('groups.listMembers');
    fixture.componentRef.setInput('sourceGroupId', undefined);
    fixture.detectChanges();
    expect(root.querySelector('.source-group')).toBeNull();
  });

  it('retains a visible profile during refresh and ignores a late response from another group', async () => {
    const fixture = createDetails();
    const root: HTMLElement = fixture.nativeElement;
    const first = {
      ...testUser,
      medals: [],
      customStatus: '摄影师',
      groupMembership: { name: '摄影群', joinedAt: '2025-08-16T12:00:00Z' },
    };
    fixture.componentRef.setInput('user', first);
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.detectChanges();
    const refreshing = fixture.componentInstance['membership'].refresh();
    const old = await peer.expectAsync('users.getGroupMembership', { uid: testUser.uid, groupId: wireChat.id });
    fixture.detectChanges();
    expect(root.querySelector('.source-group')?.textContent).toContain('摄影群');
    expect(root.querySelector('.custom-status')?.textContent).toContain('摄影师');
    fixture.componentRef.setInput('sourceGroupId', encodeId('9007199254740997'));
    fixture.detectChanges();
    expect(root.querySelector('.source-group')).toBeNull();
    fixture.componentRef.setInput('user', {
      ...first,
      groupMembership: { name: '读书群', joinedAt: '2026-08-16T12:00:00Z' },
    });
    fixture.detectChanges();
    old.flush(first);
    await refreshing;
    fixture.detectChanges();
    expect(root.querySelector('.source-group')?.textContent).toContain('读书群');
    expect(root.querySelector('.source-group')?.textContent).not.toContain('2025');
  });

  it('uses anonymous placeholders until the source group and profile fields are known', () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('panelLoading', true);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.icon-placeholder')).not.toBeNull();
    expect(root.querySelector('ion-item ion-icon')).toBeNull();
    expect(root.querySelector('app-forum-profile')?.textContent?.trim()).toBe('');
  });

  it('keeps the gender badge on the avatar and shows a title alone without a signature placeholder', () => {
    const fixture = createDetails();
    const root: HTMLElement = fixture.nativeElement;
    const user = { ...testUser, gender: 2, medals: [], customStatus: '<b>摄影师</b>', signature: '  ' };
    fixture.componentRef.setInput('user', user);
    fixture.detectChanges();
    expect(root.querySelector('.profile-avatar .gender.female')).not.toBeNull();
    expect(root.querySelector('.profile-title')?.textContent?.trim()).toBe(testUser.username);
    expect(root.querySelector('.profile-title .gender')).toBeNull();
    expect(root.querySelector('.profile h2 + app-user-presence')).not.toBeNull();
    const intro = root.querySelector('app-forum-profile app-profile-description')!;
    expect(intro.textContent?.trim()).toBe(user.customStatus);
    expect(intro.querySelector('b, .copy, .label, button, .skeleton-line')).toBeNull();

    fixture.componentRef.setInput('user', { ...user, customStatus: ' ', registeredAt: '2018-06-12T12:00:00Z' });
    fixture.detectChanges();
    expect(root.querySelector('app-forum-profile app-profile-description')).toBeNull();
    expect(root.querySelector('.forum')?.textContent).toContain('注册时间：2018年6月');
  });

  it('renders the signature alone as plain text and drops the card when all forum fields are empty', () => {
    const fixture = createDetails();
    const root: HTMLElement = fixture.nativeElement;
    const user = { uid: testUser.uid, username: '小满', gender: 0, medals: [] };
    const signature = '<b>第一行</b>\n第二行';
    fixture.componentRef.setInput('user', { ...user, signature });
    fixture.detectChanges();
    expect(root.querySelector('app-forum-profile :is(.label, .custom-status, .skeleton-line)')).toBeNull();
    expect(root.querySelector('app-forum-profile .copy')?.textContent).toBe(signature);
    expect(root.querySelector('.copy b')).toBeNull();
    fixture.componentRef.setInput('user', user);
    fixture.detectChanges();
    expect(root.querySelector('app-forum-profile ion-list')).toBeNull();
    expect(root.querySelector('.quick-actions')?.textContent).toContain('个人空间');
    expect(root.querySelector<HTMLIonButtonElement>('.quick-actions ion-button')?.href).toBe(
      'https://forum.example/wetty3/profile/1',
    );
  });

  it('ignores a one-pixel rounding difference when measuring a signature after resize', () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('user', { ...testUser, medals: [], signature: '第一行\n第二行\n第三行' });
    fixture.detectChanges();
    const intro: HTMLElement = fixture.nativeElement.querySelector('app-profile-description.intro');
    const copy = intro.querySelector('.copy')!;
    let height = 75;
    Object.defineProperties(copy, { clientHeight: { value: 74 }, scrollHeight: { get: () => height } });
    measureLayout();
    fixture.detectChanges();
    expect(intro.querySelector('button')).toBeNull();
    height = 99;
    measureLayout();
    fixture.detectChanges();
    expect(intro.querySelector('button')?.textContent.trim()).toBe('展开全文');
    height = 75;
    measureLayout();
    fixture.detectChanges();
    expect(intro.querySelector('button')).toBeNull();
  });

  it('hides a previously known join date when the target leaves without clearing the viewer’s admin status', async () => {
    TestBed.inject(ManagedGroups).add(testChat.id);
    const fixture = createDetails();
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('user', {
      ...target,
      medals: [],
      groupMembership: sourceGroup,
    });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    expect(fixture.nativeElement.querySelector('.source-group')).not.toBeNull();
    const refreshing = fixture.componentInstance['membership'].refresh();
    (await memberRead()).flush({ groupMembership: null });
    await refreshing;
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.source-group')).toBeNull();
    expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(true);
  });

  async function incomingRequest() {
    const fixture = createDetails();
    const request = {
      id: encodeId('9007199254740993'),
      createdAt: '2026-11-07T00:00:00Z',
      direction: FriendRequestDirection.incoming,
      status: FriendRequestStatus.pending,
      from: target,
      to: testUser,
    };
    fixture.componentRef.setInput('user', target);
    fixture.componentRef.setInput('friendRequest', request);
    fixture.detectChanges();
    (await peer.expectAsync('users.get', { uid: 2 })).flush({ ...target, username: '朋友', medals: [] });
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.quick-actions').textContent).toContain('处理申请');
    return { fixture, request, decide: vi.mocked(TestBed.inject(ChatListStore).decideRequest) };
  }

  it('updates and clears request details alongside the same profile', async () => {
    const { fixture, request } = await incomingRequest();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.profile')?.textContent).toContain(target.username);
    expect(root.querySelector('.quick-actions')?.textContent).toContain('个人空间');
    const question = '你在哪里认识我？\n请详细说明';
    const answer = '同学\n一起上过课';
    const message = '你好\n想和你聊聊';
    for (const [fields, label, lines] of [
      [{ question, message: answer }, '回答', [question, answer]],
      [{ message }, '验证信息', [message]],
      [{}, '验证信息', ['未填写']],
    ] as const) {
      fixture.componentRef.setInput('friendRequest', { ...request, ...fields });
      fixture.detectChanges();
      const details = root.querySelector('.request-details')!;
      expect(details.textContent).toContain('好友请求详情');
      expect(details.textContent).toContain(label);
      expect([...details.querySelectorAll('p')].map((p) => p.textContent)).toEqual(lines);
    }
    fixture.componentRef.setInput('friendRequest', undefined);
    fixture.detectChanges();
    expect(root.querySelector('.request-details')).toBeNull();
  });

  it.each(['cancel', 'accept', 'reject'])('handles an incoming request from the profile: %s', async (role) => {
    const { fixture, request, decide } = await incomingRequest();
    alert.onDidDismiss.mockResolvedValueOnce({ role });
    await fixture.componentInstance['reviewRequest']();
    if (role === 'cancel') expect(decide).not.toHaveBeenCalled();
    else
      expect(decide).toHaveBeenCalledWith(
        request.id,
        role === 'accept' ? FriendRequestAction.Accept : FriendRequestAction.Reject,
        expect.any(Function),
      );
  });

  it('keeps a failed request actionable without offering a chat details retry', async () => {
    const { fixture, request, decide } = await incomingRequest();
    decide.mockRejectedValueOnce(new RpcError(RpcErrorCode.Unavailable, 'Unavailable'));
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'accept' });
    await fixture.componentInstance['reviewRequest']();
    fixture.detectChanges();
    expect(IonToast.prototype.present).toHaveBeenCalledOnce();
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
    const button = fixture.nativeElement.querySelector('.quick-actions .primary');
    expect(button.disabled).toBe(false);
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'reject' });
    button.click();
    await fixture.whenStable();
    expect(decide).toHaveBeenLastCalledWith(request.id, FriendRequestAction.Reject, expect.any(Function));
    expect(TestBed.inject(PanelNavigation).back).toHaveBeenCalledOnce();
  });

  it.each([true, false])('reconciles a decision made on another device (accepted: %s)', async (accepted) => {
    const { fixture, decide } = await incomingRequest();
    decide.mockRejectedValueOnce(new RpcError(RpcErrorCode.Conflict, 'Already handled'));
    alert.onDidDismiss.mockResolvedValueOnce({ role: accepted ? 'reject' : 'accept' });
    const reviewing = fixture.componentInstance['reviewRequest']();
    const read = await peer.expectAsync('friends.getRelationship', { uid: target.uid });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.quick-actions').textContent).not.toContain('处理申请');
    read.flush({
      peerUid: target.uid,
      isFriend: accepted,
      canDm: accepted,
      dmChatId: accepted ? wireChat.id : undefined,
    });
    await reviewing;
    fixture.detectChanges();
    if (accepted) peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, kind: GroupKind.dm });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.request-details').textContent).toContain('好友申请已处理');
    expect(fixture.componentInstance['relationship']()?.canDm).toBe(accepted);
    const lists = TestBed.inject(ChatListStore);
    expect(lists.refreshChats).not.toHaveBeenCalled();
    if (accepted) expect(lists.refreshFriendChat).toHaveBeenCalledExactlyOnceWith(testChat.id);
    else expect(lists.refreshFriendChat).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
    await fixture.componentInstance['reviewRequest']();
    expect(decide).toHaveBeenCalledOnce();
  });

  it('keeps the user’s own join date and shows imageless medals by name without a date or group', () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('user', {
      ...testUser,
      groupMembership: { name: '摄影群', joinedAt: '2025-08-16T12:00:00Z' },
      medals: [
        { id: 1, name: '摄影达人' },
        { id: 2, name: '原创作者', imageUrl: null },
      ],
    });
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.source-group')?.textContent).toContain('摄影群');
    expect(root.querySelector('.relationship-actions')).toBeNull();
    const row = root.querySelector('.forum')!;
    expect(row.querySelector('.registration, .group, ion-icon')).toBeNull();
    expect(Array.from(row.querySelectorAll('.medals .tag'), (tag) => tag.textContent)).toEqual([
      '摄影达人',
      '原创作者',
    ]);
  });

  it('shows every medal in order with the registration date and user group in a single non-interactive item', () => {
    const fixture = createDetails();
    const medals = Array.from({ length: 7 }, (_, id) => ({
      id,
      name: '勋章' + id,
      imageUrl: id ? '/medal-' + id + '.gif' : undefined,
    }));
    fixture.componentRef.setInput('user', {
      ...testUser,
      registeredAt: '2018-06-12T12:00:00Z',
      userGroup: { groupId: 15, name: '资深会员' },
      medals,
    });
    fixture.detectChanges();
    const forum: HTMLElement = fixture.nativeElement.querySelector('app-forum-profile');
    expect(forum.querySelectorAll('ion-item')).toHaveLength(1);
    expect(forum.querySelector('ion-item')?.button).toBeFalsy();
    expect(forum.querySelector('ion-icon, small')).toBeNull();
    const row = forum.querySelector('.forum')!;
    expect(row.textContent).toContain('注册时间：2018年6月');
    expect(row.querySelector('.group')?.textContent).toContain('资深会员');
    const gallery = row.querySelector('.medals')!;
    const images = gallery.querySelectorAll('img');
    expect(images).toHaveLength(6);
    expect(images[0].getAttribute('loading')).toBe('lazy');
    expect(images[5].title).toBe('勋章6');
    images[1].dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(gallery.querySelector('img')).toBe(images[0]);
    expect(Array.from(gallery.children, (el) => el.getAttribute('title') ?? el.textContent)).toEqual(
      medals.map((m) => m.name),
    );
  });

  it('moves the whole medal strip after the group on wrap and restores it when the row fits', () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('user', {
      ...testUser,
      registeredAt: '2018-06-12T12:00:00Z',
      userGroup: { groupId: 15, name: '资深会员' },
      medals: [{ id: 1, name: '摄影达人', imageUrl: '/photo.gif' }],
    });
    fixture.detectChanges();
    const row: HTMLElement = fixture.nativeElement.querySelector('.forum');
    const gallery = row.querySelector<HTMLElement>('.medals')!;
    let height = 28;
    Object.defineProperty(row, 'offsetHeight', { get: () => height });
    Object.defineProperty(gallery, 'offsetHeight', { value: 28 });
    for (height of [28, 62, 28]) {
      measureLayout();
      fixture.detectChanges();
      expect(row.classList.contains('stacked')).toBe(height > 28);
      expect(row.querySelector('.medals')).toBe(gallery);
    }
  });

  it('keeps the name of a failed medal until the image changes', () => {
    const fixture = createDetails();
    const medal = { id: 1, name: '摄影达人', imageUrl: '/broken.gif' };
    fixture.componentRef.setInput('user', { ...testUser, medals: [medal] });
    fixture.detectChanges();
    const gallery: HTMLElement = fixture.nativeElement.querySelector('.forum .medals');
    gallery.querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(gallery.querySelector('.tag')?.textContent).toBe('摄影达人');
    fixture.componentRef.setInput('user', { ...testUser, medals: [{ ...medal }] });
    fixture.detectChanges();
    expect(gallery.querySelector('img')).toBeNull();
    fixture.componentRef.setInput('user', { ...testUser, medals: [{ ...medal, imageUrl: '/new.gif' }] });
    fixture.detectChanges();
    expect(gallery.querySelector('img')?.getAttribute('src')).toBe('/new.gif');
    expect(gallery.querySelector('.tag')).toBeNull();
  });

  it('offers management without a DM, and sends role, restriction and removal to the source group', async () => {
    const fixture = await profile();
    const component = fixture.componentInstance;
    peer.expectNone('groups.get');
    peer.expectNone('groups.listMembers');
    peer.expectNone('users.getGroupMembership');
    const path = '/profile/2/group/' + wireChat.id;
    fixture.componentRef.setInput('panelPath', path);
    const returnToOverview = vi.spyOn(TestBed.inject(PanelNavigation), 'returnToOverview').mockResolvedValue(true);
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
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'cancel', data: { values: 'all' } });
    await component['manageMember'](component['MemberAction'].Remove);
    peer.expectNone('groups.removeMember');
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
    expect(fixture.nativeElement.textContent).not.toContain('共同群聊');
  });

  it.each([
    [GroupRole.member, '普通成员', '将 小李 设为管理员？'],
    [GroupRole.admin, '管理员', '解除 小李 的管理员身份？'],
  ] as const)('shows the current role and confirms changing %s before writing', async (role, label, title) => {
    const fixture = await profile(DetailView.MemberManagement, { ...management, role });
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
    const fixture = await profile(DetailView.MemberSpeaking, { ...management, speakingMode: SpeakingMode.threadsOnly });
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

  it('keeps a role confirmation valid when another group changes its speaking mode', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    await fixture.whenStable();
    alert.onDidDismiss.mockImplementationOnce(async () => {
      events.next({
        type: ServerWsMessageType.groupSpeakingModeChanged,
        payload: { chatId: encodeId('9007199254740997'), speakingMode: SpeakingMode.readOnly },
      });
      return { role: 'confirm' };
    });
    const component = fixture.componentInstance;
    const promoting = component['manageMember'](component['MemberAction'].Role);
    (
      await peer.expectAsync('groups.updateMember', { chatId: wireChat.id, uid: target.uid, role: GroupRole.admin })
    ).flush({ ...target, role: GroupRole.admin });
    await promoting;
    expect(component['membership'].member()?.role).toBe(GroupRole.admin);
  });

  it.each([
    { uid: testUser.uid, role: GroupRole.member, page: DetailView.Info },
    { uid: target.uid, role: GroupRole.admin, page: DetailView.MemberManagement },
  ])('discards a role confirmation when user $uid changes role during the alert', async ({ uid, role, page }) => {
    const fixture = await profile(DetailView.MemberManagement);
    await fixture.whenStable();
    const component = fixture.componentInstance;
    alert.onDidDismiss.mockImplementationOnce(async () => {
      events.next({
        type: ServerWsMessageType.memberSpeakingModeChanged,
        payload: {
          chatId: testChat.id,
          uid,
          role,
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
    expect(component['page']()).toBe(page);
  });

  it('discards a removal confirmation after leaving the source group profile', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    await fixture.whenStable();
    fixture.detectChanges();
    const component = fixture.componentInstance;
    alert.onDidDismiss.mockImplementationOnce(async () => {
      fixture.componentRef.setInput('sourceGroupId', undefined);
      fixture.detectChanges();
      return { role: 'confirm' };
    });
    await component['manageMember'](component['MemberAction'].Remove);
    peer.expectNone('groups.removeMember');
    expect(component['page']()).toBe(DetailView.Info);
  });

  async function openStaleGroupProfile(view: DetailView) {
    const fixture = createDetails();
    const version = TestBed.inject(ChatStore).snapshot();
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('view', view);
    fixture.componentRef.setInput('panelLoading', true);
    fixture.detectChanges();
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        uid: target.uid,
        role: GroupRole.member,
        speakingMode: SpeakingMode.readOnly,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.readOnly,
      },
    });
    fixture.componentRef.setInput('user', { ...target, medals: [], groupMembership: sourceGroup });
    fixture.componentRef.setInput('profileReadVersion', version);
    fixture.componentRef.setInput('panelLoading', false);
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    const read = await memberRead();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(view);
    if (view !== DetailView.Info)
      expect(fixture.nativeElement.querySelector('.detail-page .skeleton-line')).not.toBeNull();
    return { fixture, read };
  }

  it('retries a failed source group check on the profile without reloading the user', async () => {
    const { fixture, read } = await openStaleGroupProfile(DetailView.Info);
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.user-overview ion-item .skeleton-line')).not.toBeNull();
    read.error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('.source-group')).toBeNull();
    root.querySelector<HTMLElement>('.user-overview app-load-error ion-button')!.click();
    const retry = await memberRead();
    fixture.detectChanges();
    expect(root.querySelector('.user-overview ion-item .skeleton-line')).not.toBeNull();
    retry.flush({ groupMembership: sourceGroup });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('.source-group')?.textContent).toContain('成员管理');
    expect(root.querySelector('app-load-error')).toBeNull();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    peer.expectNone('users.get');
  });

  it.each([DetailView.MemberManagement, DetailView.MemberSpeaking])(
    'keeps member page %i while rechecking a change received during the profile read',
    async (view) => {
      const { fixture, read } = await openStaleGroupProfile(view);
      read.flush({
        groupMembership: { ...sourceGroup, management: { ...management, speakingMode: SpeakingMode.readOnly } },
      });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(fixture.componentInstance['page']()).toBe(view);
      expect(fixture.componentInstance['membership'].member()?.speakingMode).toBe(SpeakingMode.readOnly);
      expect(fixture.nativeElement.querySelector('.detail-page .skeleton-line')).toBeNull();
    },
  );

  it('leaves a direct management link when the membership recheck is denied', async () => {
    const { fixture, read } = await openStaleGroupProfile(DetailView.MemberManagement);
    read.error(RpcErrorCode.Forbidden);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
  });

  it('retries a transient membership failure without losing the management link', async () => {
    const { fixture, read } = await openStaleGroupProfile(DetailView.MemberManagement);
    read.error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.MemberManagement);
    fixture.nativeElement.querySelector('.detail-page app-load-error ion-button').click();
    (await memberRead()).flush({ groupMembership: sourceGroup });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['membership'].member()?.uid).toBe(target.uid);
    expect(fixture.componentInstance['page']()).toBe(DetailView.MemberManagement);
  });

  it('drops admin rights on denial and uses the next profile’s membership without another lookup', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    TestBed.inject(ManagedGroups).add(testChat.id);
    const read = fixture.componentInstance['membership'].refresh();
    (await memberRead()).error(RpcErrorCode.Forbidden);
    await read;
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    expect(TestBed.inject(ChatStore).get(testChat.id)?.myRole).toBeUndefined();
    expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(false);
    fixture.destroy();

    const next = createDetails();
    next.componentRef.setInput('user', {
      ...target,
      uid: 3,
      medals: [],
      groupMembership: { name: sourceGroup.name, joinedAt: sourceGroup.joinedAt },
    });
    next.componentRef.setInput('sourceGroupId', testChat.id);
    next.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 3 })).flush({ peerUid: 3, isFriend: false });
    await next.whenStable();
    next.detectChanges();
    expect(next.nativeElement.querySelector('.source-group')?.textContent).toContain(sourceGroup.name);
    peer.expectNone('users.getGroupMembership');
    peer.expectNone('groups.get');
    peer.expectNone('groups.listMembers');
  });

  it('clears a stale admin cache from a direct link without another membership lookup', async () => {
    TestBed.inject(ManagedGroups).add(testChat.id);
    const fixture = await profile(DetailView.MemberManagement, null);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    expect(fixture.nativeElement.textContent).toContain('小李');
    expect(TestBed.inject(ManagedGroups).has(testChat.id)).toBe(false);
    peer.expectNone('users.getGroupMembership');
    peer.expectNone('groups.listMembers');
  });

  it('ignores a previous group lookup and revokes a live management page on demotion', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    TestBed.inject(ManagedGroups).add(testChat.id);
    const read = fixture.componentInstance['membership'].refresh();
    const old = await memberRead();
    const next = '9007199254740997';
    TestBed.inject(ManagedGroups).add(encodeId(next));
    fixture.componentRef.setInput('sourceGroupId', encodeId(next));
    fixture.detectChanges();
    fixture.componentRef.setInput('user', { ...target, medals: [], groupMembership: sourceGroup });
    fixture.detectChanges();
    old.flush({ groupMembership: { ...sourceGroup, management: { ...management, role: GroupRole.admin } } });
    await read;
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
    await vi.waitFor(() => expect(fixture.componentInstance['error']()).toBe(true), { interval: 1 });
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Management);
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
    request.flush({
      ...wireChat,
      myRole: GroupRole.admin,
      membershipMessagePolicy: { visibility: 'admins', canView: true },
    });
    (await peer.expectAsync('groups.get', { chatId: wireChat.id })).flush({
      ...wireChat,
      myRole: GroupRole.admin,
      membershipMessagePolicy: { visibility: 'admins', canView: true },
    });
    await vi.waitFor(() => expect(component['busy']()).toBe(false), { interval: 1 });
    fixture.detectChanges();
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
    expect(fixture.nativeElement.querySelector('.members').textContent).not.toContain('群管理');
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
    request.flush({ chatId: wireChat.id, speakingMode: 'readOnly' });
    await vi.waitFor(() => expect(component['busy']()).toBe(false), { interval: 1 });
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
    expect(fixture.nativeElement.querySelector('.profile-avatar .gender')).toBeNull();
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
    await vi.waitFor(() => expect(fixture.componentInstance['busy']()).toBe(false), { interval: 1 });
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

  it('settles group membership controls together without delaying known chat actions', async () => {
    const store = TestBed.inject(ChatStore);
    store.acceptChats([testChat], store.snapshot());
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const search = root.querySelector('.quick-actions ion-button');
    expect(search?.textContent).toContain('搜索');
    expect(root.querySelector('.members')).toBeNull();
    expect(root.querySelector('.details-content .icon-placeholder')).not.toBeNull();
    peer.expect('groups.get').flush({ ...wireChat, myRole: GroupRole.admin });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('.quick-actions ion-button')).toBe(search);
    expect(Array.from(root.querySelectorAll('.members ion-item'), (row) => row.textContent.trim())).toEqual([
      '群管理',
      '群成员',
    ]);
    expect(root.querySelector('.details-content .icon-placeholder')).toBeNull();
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
    expect(fixture.nativeElement.querySelector('.field-edit, .group-policies')).toBeNull();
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

  it('retains the invite lists and segment while changing tabs without pushing a detail page', async () => {
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const path = '/chats/chat/100/info';
    fixture.componentRef.setInput('panelPath', path);
    fixture.componentRef.setInput('view', DetailView.Invites);
    fixture.detectChanges();
    peer.expect('invites.list').flush({ invites: [] });
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    const segment = root.querySelector('ion-segment')!;
    const list = root.querySelector('app-chat-invites')!;
    const reviews = root.querySelector('app-chat-invite-reviews')!;
    const panels = TestBed.inject(PanelNavigation);
    const replace = vi.spyOn(panels, 'replacePage').mockImplementation(async (_, view) => {
      fixture.componentRef.setInput('view', view);
      return true;
    });
    const animation = () => ({ cancel: vi.fn(), onfinish: null });
    const entering = vi.fn(animation);
    const leaving = vi.fn(animation);
    Object.assign(list.parentElement!, { animate: leaving });
    Object.assign(reviews.parentElement!, { animate: entering });
    const select = (value: DetailView) => {
      segment.dispatchEvent(new CustomEvent('ionChange', { detail: { value } }));
      fixture.detectChanges();
      expect(replace).toHaveBeenLastCalledWith(path, value);
      expect(root.querySelector('ion-segment')).toBe(segment);
      expect(root.querySelector('app-chat-invites')).toBe(list);
      expect(root.querySelector('app-chat-invite-reviews')).toBe(reviews);
    };
    select(DetailView.Review);
    const pending = peer.expect('invites.listJoinRequests');
    expect(entering).toHaveBeenCalledWith(
      [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }],
      expect.anything(),
    );
    select(DetailView.Invites);
    expect(leaving).toHaveBeenLastCalledWith(
      [{ transform: 'translateX(-100%)' }, { transform: 'translateX(0)' }],
      expect.anything(),
    );
    expect(entering.mock.results[0].value.cancel).toHaveBeenCalled();
    pending.flush({ requests: [] });
    await fixture.whenStable();
    expect(panels.updatePage).not.toHaveBeenCalled();
    expect(list.parentElement!.hidden).toBe(false);
    expect(reviews.parentElement!.hidden).toBe(true);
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

  it('shows live counts on the members entry and loads the searchable list only when opened', async () => {
    const counts = signal({ chatId: testChat.id, memberCount: 23, onlineCount: 0 });
    vi.spyOn(presence, 'groupLoading').mockReturnValue(false);
    vi.spyOn(presence, 'group').mockImplementation(() => counts());
    const fixture = await open({ ...wireChat, myRole: GroupRole.admin });
    const entry = fixture.nativeElement.querySelector('.members ion-item:last-child');
    expect(fixture.nativeElement.querySelector('.profile app-group-presence')).toBeNull();
    expect(entry.textContent).toContain('23位成员');
    expect(entry.textContent).toContain('0人在线');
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
    await fixture.whenStable();
    fixture.detectChanges();
    const threads = fixture.nativeElement.querySelector('app-chat-threads');
    expect(threads.querySelector('app-detail-list-skeleton')).not.toBeNull();
    expect(threads.querySelector('ion-segment, app-detail-empty')).toBeNull();
    peer.expect('threads.listForChat', threadParams()).flush({ threads: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(threads.querySelector('ion-segment, app-detail-list-skeleton')).toBeNull();
    expect(threads.querySelector('app-detail-empty ion-icon').icon).toBe(chatbubblesOutline);
    expect(threads.textContent.trim()).toBe('暂无内容');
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
    expect(fixture.nativeElement.textContent).not.toContain('本聊天收藏');
    expect(fixture.nativeElement.querySelector('app-saved-message-list')).toBeNull();
    peer.expectNone('savedMessages.listForChat');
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

  it('limits all three media categories to the current thread', async () => {
    const fixture = await open();
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.detectChanges();
    peer
      .expect('threads.getSubscriptionStatus', { chatId: wireChat.id, threadRootId: wireMessage.id })
      .flush({ subscribed: false, archived: false, muted: false });
    await fixture.whenStable();
    peer.expectNone('attachments.listForChat');
    for (const kind of [
      ChatAttachmentKindFilter.image,
      ChatAttachmentKindFilter.video,
      ChatAttachmentKindFilter.other,
    ] as const) {
      await fixture.componentInstance['openPage'](kind);
      fixture.detectChanges();
      peer
        .expect('attachments.listForChat', { ...attachmentParams(kind), threadId: wireMessage.id })
        .flush({ attachments: [] });
      await fixture.whenStable();
      fixture.componentInstance['back']();
      await fixture.whenStable();
    }
  });

  it('retries a failed media read and restores the members entry and scroll position', async () => {
    const fixture = await open();
    const component = fixture.componentInstance;
    const members = fixture.nativeElement.querySelector('.members ion-item:last-child');
    const kind = ChatAttachmentKindFilter.video;
    const scroll = document.createElement('div');
    scroll.scrollTop = 180;
    vi.spyOn(component['overview'](), 'getScrollElement').mockResolvedValue(scroll);
    const restore = vi.spyOn(component['overview'](), 'scrollToPoint').mockResolvedValue();
    fixture.nativeElement.querySelectorAll('.media-links ion-item')[2].click();
    await fixture.whenStable();
    fixture.detectChanges();
    const first = peer.expect('attachments.listForChat', attachmentParams(kind));
    first.error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent.trim()).toBe('视频');
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBe(members);
    fixture.detectChanges();
    const retry = fixture.nativeElement.querySelector('app-chat-attachments app-load-error ion-button');
    expect(retry).not.toBeNull();
    retry.click();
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
    const links = fixture.nativeElement.querySelectorAll('.media-links ion-item');
    links[1].click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.detail-page ion-title').textContent.trim()).toBe('图片');
    const prior = peer.expect('attachments.listForChat', attachmentParams(ChatAttachmentKindFilter.image));
    component['back']();
    fixture.detectChanges();
    links[3].click();
    await fixture.whenStable();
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
    expect(fixture.nativeElement.querySelector('app-profile-description .skeleton-line')).not.toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('群简介');
    expect(fixture.nativeElement.querySelector('app-chat-mute + ion-list .value-placeholder')).toBeNull();
    expect(fixture.componentInstance['busy']()).toBe(false);
    expect(fixture.nativeElement.querySelector('ion-content > .page-loading')).toBeNull();
    details.flush({ ...wireChat, description: '群介绍' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.profile').textContent).not.toContain('群介绍');
    const card = fixture.nativeElement.querySelector('app-profile-description');
    expect(card.textContent).toContain('群简介');
    const copy = card.querySelector('.copy.collapsed');
    expect(copy.textContent.trim()).toBe('群介绍');
    expect(card.querySelector('button')).toBeNull();
    Object.defineProperties(copy, { scrollHeight: { value: 96 }, clientHeight: { value: 72 } });
    measureLayout();
    fixture.detectChanges();
    card.querySelector('button').click();
    fixture.detectChanges();
    expect(copy.classList.contains('collapsed')).toBe(false);
    card.querySelector('button').click();
    fixture.detectChanges();
    expect(copy.classList.contains('collapsed')).toBe(true);
  });

  it('keeps a known empty description and notification setting while refreshing the same group', async () => {
    const store = TestBed.inject(ChatStore);
    store.remember([testChat]);
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('app-chat-mute + ion-list .value-placeholder')).not.toBeNull();
    peer.expect('groups.get').flush(wireChat);
    await vi.waitFor(() => expect(fixture.componentInstance['loading']()).toBe(false), { interval: 1 });
    fixture.detectChanges();
    const notification = el.querySelector('app-chat-mute + ion-list ion-note');
    expect(notification?.textContent).toContain('已开启');
    store.invalidate();
    const refresh = fixture.componentInstance['load']();
    fixture.detectChanges();
    expect(el.querySelector('.profile .skeleton-line, app-profile-description, .value-placeholder')).toBeNull();
    expect(el.querySelector('app-chat-mute + ion-list ion-note')).toBe(notification);
    peer.expect('groups.get').flush({ ...wireChat, description: '散步群' });
    await refresh;
    fixture.detectChanges();
    expect(el.querySelector('app-profile-description .copy')?.textContent).toContain('散步群');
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

  it('keeps cached details and the failed read retry available through a successful archive', async () => {
    const store = TestBed.inject(ChatStore);
    store.acceptChats([testChat], store.snapshot());
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).error(RpcErrorCode.Unavailable);
    await vi.waitFor(() => expect(fixture.componentInstance['error']()).toBe(true), { interval: 1 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.profile h2').textContent.trim()).toBe(testChat.name);
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).not.toBeNull();
    const retryButton = fixture.nativeElement.querySelector('app-load-error ion-button');
    expect(retryButton).not.toBeNull();
    const saving = fixture.componentInstance['setArchived'](testChat.id, true);
    peer.expect('chats.archive', { chatId: wireChat.id }).flush(null);
    await saving;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error ion-button')).toBe(retryButton);
    retryButton.click();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, archived: true });
    await vi.waitFor(() => expect(fixture.componentInstance['loading']()).toBe(false), { interval: 1 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
    peer.expectNone('threads.listForChat');
  });

  it('reuses a pending profile read when the last panel closes and reopens', async () => {
    const store = TestBed.inject(ChatStore);
    const first = store.getProfile(target.uid).result.subscribe();
    const request = peer.expect('users.get', { uid: target.uid });
    first.unsubscribe();

    const reopened = firstValueFrom(store.getProfile(target.uid).result);
    peer.expectNone('users.get');
    request.flush({ ...target, medals: [], commonGroupCount: 3 });
    expect((await reopened).commonGroupCount).toBe(3);
    expect(store.getProfile(target.uid).membershipPending).toBe(true);
  });

  it('retries a profile read that failed while no panel was open', async () => {
    const store = TestBed.inject(ChatStore);
    const first = store.getProfile(target.uid).result.subscribe();
    first.unsubscribe();
    peer.expect('users.get', { uid: target.uid }).error(RpcErrorCode.Unavailable);
    const retry = firstValueFrom(store.getProfile(target.uid).result);
    peer.expect('users.get', { uid: target.uid }).flush({ ...target, medals: [], commonGroupCount: 1 });
    expect((await retry).commonGroupCount).toBe(1);
  });

  it('shares in-flight reads and caches only the forum profile for five minutes per account', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const store = TestBed.inject(ChatStore);
    const read = () => firstValueFrom(store.getProfile(2, testChat.id).result);
    const a = read();
    const b = read();
    const group = peer.expect('users.get', { uid: 2, groupId: wireChat.id });
    const other = firstValueFrom(store.getProfile(2).result);
    peer.expect('users.get', { uid: 2 }).flush({ ...target, medals: [] });
    group.flush({ ...target, medals: [], groupMembership: sourceGroup, commonGroupCount: 4 });
    expect((await a).groupMembership).toEqual(sourceGroup);
    expect(await b).toBe(await a);
    expect((await other).groupMembership).toBeUndefined();
    const cached = store.getProfile(2, testChat.id);
    expect(cached.membershipPending).toBe(true);
    const forum = await firstValueFrom(cached.result);
    expect(forum.groupMembership).toBeUndefined();
    expect(forum.commonGroupCount).toBeUndefined();
    now.mockReturnValue(399_999);
    expect((await firstValueFrom(store.getProfile(2).result)).uid).toBe(2);
    peer.expectNone('users.get');
    now.mockReturnValue(400_000);
    const fresh = read();
    const previous = peer.expect('users.get', { uid: 2, groupId: wireChat.id });
    TestBed.inject(SessionStore).user.set({ ...testUser, uid: 3 });
    const next = read();
    peer.expect('users.get', { uid: 2, groupId: wireChat.id }).flush({ ...target, medals: [] });
    previous.flush({ ...target, medals: [], groupMembership: sourceGroup });
    await expect(fresh).rejects.toThrow();
    expect((await next).groupMembership).toBeUndefined();
    expect((await firstValueFrom(store.getProfile(2).result)).groupMembership).toBeUndefined();
    now.mockRestore();
  });

  it('keeps a cached forum profile visible while checking membership for a new management link', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('user', { ...target, medals: [], customStatus: '摄影师' });
    fixture.componentRef.setInput('sourceGroupId', testChat.id);
    fixture.componentRef.setInput('membershipPending', true);
    fixture.componentRef.setInput('view', DetailView.MemberManagement);
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    const check = await memberRead();
    const component = fixture.componentInstance;
    expect(component['profile']()?.customStatus).toBe('摄影师');
    expect(component['membership'].member()).toBeUndefined();
    expect(component['page']()).toBe(DetailView.MemberManagement);
    check.flush({ groupMembership: sourceGroup, commonGroupCount: 2 });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(component['membership'].member()?.uid).toBe(target.uid);
    expect(component['membership'].commonCount()).toBe(2);
    expect(component['page']()).toBe(DetailView.MemberManagement);
    peer.expectNone('users.get');
  });

  it('defers hidden membership and relationship checks, applying a demotion immediately', async () => {
    const fixture = await profile(DetailView.MemberManagement);
    const component = fixture.componentInstance;
    await component['relationshipQuery']()!.ensure();
    fixture.componentRef.setInput('panelActive', false);
    fixture.detectChanges();
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush(testUser);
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
    await fixture.whenStable();
    expect(component['membership'].member()).toBeNull();
    expect(component['page']()).toBe(DetailView.Info);
    expect(component['sourceMembership']()?.joinedAt).toBe(sourceGroup.joinedAt);
    peer.expectNone('users.getGroupMembership');
    peer.expectNone('friends.getRelationship');
    fixture.componentRef.setInput('panelActive', true);
    fixture.detectChanges();
    const check = await memberRead();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    expect(component['sourceMembership']()?.joinedAt).toBe(sourceGroup.joinedAt);
    check.flush({ groupMembership: null });
    await fixture.whenStable();
    expect(component['sourceMembership']()).toBeUndefined();
  });

  it('only loads a DM profile when the overview becomes visible and reuses it on return', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('view', DetailView.Privacy);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, kind: GroupKind.dm, peer: target });
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: true });
    (await peer.expectAsync('friends.getPresenceSettings', { uid: 2 })).flush({
      override: FriendPresenceOverride.inherit,
    });
    peer.expect('friends.getReadReceiptSettings', { uid: 2 }).flush({ override: FriendReadReceiptOverride.inherit });
    await fixture.whenStable();
    peer.expectNone('users.get');
    fixture.componentRef.setInput('panelActive', false);
    fixture.componentRef.setInput('view', DetailView.Info);
    fixture.detectChanges();
    peer.expectNone('users.get');
    fixture.componentRef.setInput('panelActive', true);
    fixture.detectChanges();
    (await peer.expectAsync('users.get', { uid: 2 })).flush({ ...target, medals: [], customStatus: '摄影师' });
    await fixture.whenStable();
    fixture.componentRef.setInput('view', DetailView.Privacy);
    fixture.detectChanges();
    fixture.componentRef.setInput('view', DetailView.Info);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-forum-profile .custom-status').textContent).toContain('摄影师');
    peer.expectNone('users.get');
  });

  it('loads a known peer relationship in parallel without blocking the profile or media', async () => {
    const friend = { uid: 2, username: '朋友', gender: 0 };
    TestBed.inject(ChatStore).remember([{ ...testChat, kind: GroupKind.dm, peer: friend }]);
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    const details = peer.expect('groups.get', { chatId: wireChat.id });
    const relationship = await peer.expectAsync('friends.getRelationship', { uid: 2 });
    expect(fixture.nativeElement.querySelector('.profile h2').textContent.trim()).toBe('朋友');
    peer.expectNone('threads.listForChat');
    details.flush({ ...wireChat, kind: GroupKind.dm, peer: friend });
    await vi.waitFor(() => expect(fixture.componentInstance['chat']()?.kind).toBe(GroupKind.dm), { interval: 1 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-content > .page-loading')).toBeNull();
    (await peer.expectAsync('users.get', { uid: 2 })).flush({ uid: 2, username: '朋友', gender: 0, medals: [] });
    relationship.flush({ peerUid: 2, isFriend: true });
    await fixture.whenStable();
    fixture.detectChanges();
    peer.expectNone('friends.getPresenceSettings');
    peer.expectNone('friends.getReadReceiptSettings');
    expect(fixture.nativeElement.querySelectorAll('.relationship-actions ion-item')).toHaveLength(2);
    await fixture.componentInstance['openPage'](DetailView.Privacy);
    fixture.detectChanges();
    (await peer.expectAsync('friends.getPresenceSettings', { uid: 2 })).flush({
      override: FriendPresenceOverride.inherit,
    });
    peer.expect('friends.getReadReceiptSettings', { uid: 2 }).flush({ override: FriendReadReceiptOverride.inherit });
    await fixture.whenStable();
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
    update.flush({ override: FriendPresenceOverride.hide });
    await fixture.whenStable();
    expect(presence.invalidateUsers).toHaveBeenCalledWith([2]);
    expect(fixture.nativeElement.querySelector('ion-segment-button')).toBeNull();
    expect(fixture.nativeElement.querySelector('.media-links').textContent).toContain('话题');
    expect(fixture.nativeElement.querySelector('.members ion-item:last-child')).toBeNull();
  });

  it('shows an uncached profile before its friend relationship arrives', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.profile-avatar.skeleton-block')).not.toBeNull();
    const media = fixture.nativeElement.querySelector('.media-links');
    expect(media.textContent).toContain('图片');
    peer.expectNone('threads.listForChat');
    peer.expect('groups.get', { chatId: wireChat.id }).flush({
      ...wireChat,
      kind: GroupKind.dm,
      peer: { uid: 2, username: '朋友', gender: 0, userGroup: { groupId: 15, name: '资深会员' } },
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.profile h2')?.textContent.trim()).toBe('朋友');
    });
    expect(fixture.nativeElement.querySelector('ion-content > .page-loading')).toBeNull();
    expect(fixture.nativeElement.querySelector('.media-links')).toBe(media);
    expect(fixture.nativeElement.querySelector('.profile-avatar.skeleton-block')).toBeNull();
    expect(fixture.nativeElement.querySelector('.profile-avatar .gender:not(.female)')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-forum-profile .skeleton-line')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-forum-profile').textContent.trim()).toBe('');
    expect(fixture.nativeElement.querySelector('.quick-actions ion-button')).toBeNull();
    expect(fixture.nativeElement.querySelector('.action-placeholder')).not.toBeNull();
    (await peer.expectAsync('users.get', { uid: 2 })).flush({
      uid: 2,
      username: '朋友',
      gender: 0,
      medals: [],
      commonGroupCount: 2,
      userGroup: { groupId: 15, name: '资深会员' },
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-forum-profile').textContent).toContain('资深会员');
    expect(fixture.nativeElement.textContent).not.toContain('共同群聊');
    expect(fixture.nativeElement.querySelector('.quick-actions ion-button')).toBeNull();
    peer.expect('friends.getRelationship', { uid: 2 }).flush({ peerUid: 2, isFriend: true });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.quick-actions ion-button').href).toBe(
      'https://forum.example/wetty3/profile/2',
    );
    expect(fixture.nativeElement.textContent).toContain('共同群聊');
    expect(fixture.nativeElement.textContent).toContain('隐私设置');
    peer.expectNone('friends.getPresenceSettings');
    peer.expectNone('friends.getReadReceiptSettings');
  });

  it('reveals the available controls and forum tag when profile and relationship reads fail', async () => {
    const store = TestBed.inject(ChatStore);
    store.acceptChats(
      [{ ...testChat, kind: GroupKind.dm, peer: { ...target, userGroup: { groupId: 15, name: '资深会员' } } }],
      store.snapshot(),
    );
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    (await peer.expectAsync('users.get')).error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('.forum')?.textContent).toContain('资深会员');
    expect(root.querySelector('.quick-actions ion-button')).toBeNull();
    peer.expect('friends.getRelationship').error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(
      Array.from(root.querySelectorAll('.quick-actions ion-button'), (button) => button.textContent.trim()),
    ).toEqual(['个人空间', '搜索', '归档']);
    expect(root.querySelector('.action-placeholder, .icon-placeholder')).toBeNull();
    expect(root.querySelector('app-load-error')).not.toBeNull();
  });

  it('keeps a directly opened gallery pending until the relationship supplies a chat ID', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('panelLoading', true);
    fixture.componentRef.setInput('view', ChatAttachmentKindFilter.image);
    fixture.detectChanges();
    const grid = fixture.nativeElement.querySelector('.media');
    expect(grid.querySelector('.skeleton-block')).not.toBeNull();
    peer.expectNone('attachments.listForChat');
    fixture.componentRef.setInput('panelLoading', false);
    fixture.componentRef.setInput('user', { uid: 2, username: '朋友', gender: 0 });
    fixture.detectChanges();
    peer.expectNone('attachments.listForChat');
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({
      peerUid: 2,
      isFriend: true,
      dmChatId: wireChat.id,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.media')).toBe(grid);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, kind: GroupKind.dm });
    peer.expect('attachments.listForChat', attachmentParams(ChatAttachmentKindFilter.image)).flush({ attachments: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(grid.querySelector('.skeleton-block')).toBeNull();
  });

  it.each([ChatAttachmentKindFilter.image, ChatAttachmentKindFilter.video, ChatAttachmentKindFilter.other])(
    'returns a direct %s link to the profile when there is no DM',
    async (kind) => {
      const fixture = createDetails();
      const replace = vi.spyOn(TestBed.inject(PanelNavigation), 'replacePage').mockResolvedValue(true);
      fixture.componentRef.setInput('panelPath', '/profile/2');
      fixture.componentRef.setInput('user', { ...target, medals: [] });
      fixture.componentRef.setInput('view', kind);
      fixture.detectChanges();
      const read = await peer.expectAsync('friends.getRelationship', { uid: target.uid });
      expect(fixture.componentInstance['page']()).toBe(kind);
      read.flush({ peerUid: target.uid, isFriend: false });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
      expect(replace).toHaveBeenCalledExactlyOnceWith('/profile/2', DetailView.Info);
      peer.expectNone('attachments.listForChat');
    },
  );

  it('waits for a stale negative relationship to refresh before leaving a media link', async () => {
    const relationship = TestBed.inject(ChatStore).relationship(target.uid);
    const release = relationship.activate();
    (await peer.expectAsync('friends.getRelationship')).flush({ peerUid: target.uid, isFriend: false });
    await relationship.ensure();
    release();
    events.next({
      type: ServerWsMessageType.friendRequestResolved,
      payload: { byUid: target.uid, status: FriendRequestStatus.accepted, requestId: encodeId('9007199254740993') },
    });
    const fixture = createDetails();
    const kind = ChatAttachmentKindFilter.video;
    fixture.componentRef.setInput('view', kind);
    fixture.componentRef.setInput('user', { ...target, medals: [] });
    fixture.detectChanges();
    const refresh = await peer.expectAsync('friends.getRelationship', { uid: target.uid });
    expect(fixture.componentInstance['page']()).toBe(kind);
    peer.expectNone('attachments.listForChat');
    const refreshing = relationship.ensure();
    refresh.error(RpcErrorCode.Unavailable);
    await refreshing;
    await fixture.whenStable();
    fixture.detectChanges();
    expect(relationship.error()).toBe(true);
    expect(fixture.componentInstance['page']()).toBe(kind);
    fixture.nativeElement.querySelector('.detail-page app-load-error ion-button').click();
    (await peer.expectAsync('friends.getRelationship')).flush({
      peerUid: target.uid,
      isFriend: true,
      dmChatId: wireChat.id,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, kind: GroupKind.dm });
    peer.expect('attachments.listForChat', attachmentParams(kind)).flush({ attachments: [] });
    await fixture.whenStable();
    expect(fixture.componentInstance['page']()).toBe(kind);
  });

  it('keeps a directly opened privacy page through delayed relationship loading and retry', async () => {
    const fixture = createDetails();
    const component = fixture.componentInstance;
    fixture.componentRef.setInput('user', { uid: 2, username: '朋友', gender: 0 });
    fixture.componentRef.setInput('view', DetailView.Privacy);
    fixture.detectChanges();
    expect(component['page']()).toBe(DetailView.Privacy);
    expect(fixture.nativeElement.querySelectorAll('.detail-page ion-select.loading-value')).toHaveLength(2);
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
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('ion-select.loading-value')).toHaveLength(2);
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
    fixture.componentRef.setInput('view', DetailView.Privacy);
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
    fixture.componentRef.setInput('view', DetailView.Privacy);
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
    const invalidate = vi.spyOn(TestBed.inject(ChatStore), 'invalidate');
    const saving = component['save'](Name);
    await component['save'](Name);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('h2 .field-edit ion-spinner')).not.toBeNull();
    const patch = peer.expect('groups.update', { chatId: wireChat.id, name: '新群名' });
    patch.flush(null);
    (await peer.expectAsync('groups.get', { chatId: wireChat.id })).flush({
      ...wireChat,
      name: '新群名',
      myRole: GroupRole.admin,
      description: '原简介',
    });
    await saving;
    fixture.detectChanges();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(TestBed.inject(ChatListStore).refreshChats).toHaveBeenCalledOnce();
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
    patch.error(RpcErrorCode.Unavailable);
    await saving;
    expect(component['busy']()).toBe(false);
    expect(component['edits']().description?.value).toBe('');
    expect(IonToast.prototype.present).toHaveBeenCalled();
    const retry = component['save'](field);
    peer.expect('groups.update', { chatId: wireChat.id, description: '' }).flush(null);
    (await peer.expectAsync('groups.get', { chatId: wireChat.id })).flush({
      ...wireChat,
      myRole: GroupRole.admin,
      description: '',
    });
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
        .flush({ subscribed: false, archived: false, muted: false });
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
    (await peer.expectAsync('groups.get', { chatId: wireChat.id })).flush({
      ...wireChat,
      name: '旧群改名',
      myRole: GroupRole.admin,
    });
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
    const request = await peer.expectAsync('groups.removeMember', { chatId: wireChat.id, uid: testUser.uid });
    expect(fixture.componentInstance['busy']()).toBe(true);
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

  it('uses just back on a full-screen overview and keeps both actions on a child page', async () => {
    const panels = TestBed.inject(PanelNavigation);
    panels.fullScreenPage.set(true);
    const fixture = await open();
    const root: HTMLElement = fixture.nativeElement;
    const header = root.querySelector(':scope > ion-header')!;
    expect(header.querySelector('app-modal-button[back]')).not.toBeNull();
    expect(header.querySelector('ion-buttons[slot="end"]')).toBeNull();
    await fixture.componentInstance['openPage'](DetailView.Members);
    fixture.detectChanges();
    flushMembers();
    await fixture.whenStable();
    const child = root.querySelector('.detail-page ion-header')!;
    expect(child.querySelectorAll('app-modal-button')).toHaveLength(2);
    child.querySelector<HTMLButtonElement>('app-modal-button[back] button')!.click();
    fixture.detectChanges();
    expect(fixture.componentInstance['page']()).toBe(DetailView.Info);
    panels.fullScreenPage.set(false);
    fixture.detectChanges();
    expect(header.querySelector('app-modal-button[back]')).toBeNull();
    expect(header.querySelector('ion-buttons[slot="end"]')).not.toBeNull();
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

  it.each([GroupRole.member, GroupRole.admin])(
    'offers search and archive in both group layouts for %s',
    async (myRole) => {
      const fixture = await open({ ...wireChat, myRole });
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      fixture.componentRef.setInput('currentConversation', true);
      const root: HTMLElement = fixture.nativeElement;
      for (const wide of [false, true]) {
        TestBed.inject(PanelNavigation).largeScreen.set(wide);
        fixture.detectChanges();
        const buttons = root.querySelectorAll<HTMLIonButtonElement>('.quick-actions ion-button');
        expect(Array.from(buttons, (button) => button.textContent.trim())).toEqual(['搜索', '归档']);
        buttons[0].click();
        expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'search']);
      }
    },
  );

  it('toggles the shared archive state in place and rolls back a failed save without muting', async () => {
    const fixture = await open();
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const save = vi.fn(component['setArchived'].bind(component));
    component['setArchived'] = save;
    const store = TestBed.inject(ChatStore);
    const root: HTMLElement = fixture.nativeElement;
    const action = root.querySelector<HTMLIonButtonElement>('.quick-actions ion-button:last-child')!;
    const params = { chatId: wireChat.id };
    const close = vi.spyOn(TestBed.inject(PanelNavigation), 'close');
    for (const archived of [true, false]) {
      action.click();
      fixture.detectChanges();
      expect(action.disabled).toBe(true);
      expect(action.textContent.trim()).toBe(archived ? '取消归档' : '归档');
      expect(action.querySelector('ion-icon')?.icon).toBe(archived ? archiveOffOutline : archiveOutline);
      expect(store.chatState(testChat.id)?.archived).toBe(archived);
      peer.expect(archived ? 'chats.archive' : 'chats.unarchive', params).flush(null);
      await save.mock.results.at(-1)!.value;
      fixture.detectChanges();
      expect(action.disabled).toBe(false);
      expect(root.querySelector('.quick-actions ion-button:last-child')).toBe(action);
      expect(store.isMuted(testChat.id)).toBe(false);
    }
    action.click();
    peer.expect('chats.archive', params).error(RpcErrorCode.Unavailable);
    await save.mock.results.at(-1)!.value;
    fixture.detectChanges();
    expect(action.textContent.trim()).toBe('归档');
    expect(action.disabled).toBe(false);
    expect(IonToast.prototype.present).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('prevents a second archive write from details while the list is saving and unlocks after rollback', async () => {
    const fixture = await open();
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    const store = TestBed.inject(ChatStore);
    const action = fixture.nativeElement.querySelector('.quick-actions ion-button:last-child');
    const saving = store.setArchived(testChat.id, true);
    const rejection = expect(saving).rejects.toBeDefined();
    fixture.detectChanges();
    expect(action.disabled).toBe(true);
    expect(action.textContent.trim()).toBe('取消归档');
    await store.setArchived(testChat.id, false);
    peer.expectNone('chats.unarchive');
    peer.expect('chats.archive', { chatId: wireChat.id }).error(RpcErrorCode.Unavailable);
    await rejection;
    fixture.detectChanges();
    expect(action.disabled).toBe(false);
    expect(action.textContent.trim()).toBe('归档');
  });

  it('uses an archive event immediately and ignores a stale group response', async () => {
    TestBed.inject(ChatStore).remember([testChat]);
    const fixture = createDetails();
    const root: HTMLElement = fixture.nativeElement;
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    const details = peer.expect('groups.get', { chatId: wireChat.id });
    const actions = root.querySelector('.quick-actions')!;
    expect(actions.children).toHaveLength(2);
    expect(actions.querySelectorAll('.action-placeholder')).toHaveLength(2);
    expect(root.querySelector('.members')).toBeNull();
    events.next({
      type: ServerWsMessageType.chatArchiveStateChanged,
      payload: { chatId: testChat.id, archived: true },
    });
    fixture.detectChanges();
    const action = root.querySelector('.quick-actions ion-button:last-child')!;
    expect(action.textContent.trim()).toBe('取消归档');
    details.flush(wireChat);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('.quick-actions ion-button:last-child')).toBe(action);
    expect(action.textContent.trim()).toBe('取消归档');
  });

  it.each([false, true])(
    'opens parent chat search and available forwarding from topic details (wide: %s)',
    async (wide) => {
      const fixture = await open();
      const forward = vi.fn();
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      fixture.componentRef.setInput('currentConversation', true);
      fixture.componentRef.setInput('threadId', testMessage.id);
      fixture.componentRef.setInput('panelLoading', true);
      TestBed.inject(PanelNavigation).largeScreen.set(wide);
      fixture.detectChanges();
      const actions: HTMLElement = fixture.nativeElement.querySelector('.quick-actions');
      expect(actions.querySelectorAll('.action-placeholder')).toHaveLength(4);
      expect(actions.querySelector('ion-button')).toBeNull();
      peer
        .expect('threads.getSubscriptionStatus', { chatId: wireChat.id, threadRootId: decodeId(testMessage.id) })
        .flush({ subscribed: false, archived: false, muted: false });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(actions.querySelector('ion-button')).toBeNull();
      fixture.componentRef.setInput('threadRoot', testMessage);
      fixture.componentRef.setInput('panelLoading', false);
      fixture.componentRef.setInput('forwardTopic', forward);
      fixture.detectChanges();
      const buttons = () => [...fixture.nativeElement.querySelectorAll('.quick-actions ion-button')] as HTMLElement[];
      expect(actions.querySelector('.action-placeholder')).toBeNull();
      expect(buttons().map((button) => button.textContent?.trim())).toEqual(['查看原消息', '搜索', '订阅', '转发']);
      buttons()[1].click();
      expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'search']);
      buttons()[3].click();
      expect(forward).toHaveBeenCalledOnce();
      fixture.componentRef.setInput('forwardTopic', undefined);
      fixture.detectChanges();
      expect(buttons().map((button) => button.textContent?.trim())).toEqual(['查看原消息', '搜索', '订阅']);
      expect(actions.children).toHaveLength(3);
    },
  );

  it('does not retry stale details and subscription reads behind a covering panel', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('threadRoot', testMessage);
    fixture.detectChanges();
    const details = peer.expect('groups.get');
    const subscription = peer.expect('threads.getSubscriptionStatus');
    fixture.componentRef.setInput('panelActive', false);
    fixture.detectChanges();
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush({});
    details.flush({ ...wireChat });
    subscription.flush({ subscribed: true, archived: false, muted: false });
    await vi.waitFor(() => expect(fixture.componentInstance['loading']()).toBe(false), { interval: 1 });
    peer.expectNone('groups.get');
    peer.expectNone('threads.getSubscriptionStatus');
    fixture.componentRef.setInput('panelActive', true);
    fixture.detectChanges();
    peer.expect('groups.get').flush({ ...wireChat });
    peer.expect('threads.getSubscriptionStatus').flush({ subscribed: false, archived: false, muted: false });
    await fixture.whenStable();
  });

  it('keeps hidden thread details, applying pushed state and checking only missing data on resume', async () => {
    const fixture = await open();
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('threadRoot', testMessage);
    fixture.detectChanges();
    const params = { chatId: wireChat.id, threadRootId: wireMessage.id };
    const status = { subscribed: true, archived: false, muted: false };
    const store = TestBed.inject(ChatStore);
    const initial = store.loadSubscription(testChat.id, testMessage.id);
    peer.expect('threads.getSubscriptionStatus', params).flush(status);
    await initial;
    fixture.componentRef.setInput('panelActive', false);
    fixture.detectChanges();
    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush({});
    fixture.detectChanges();
    const component = fixture.componentInstance;
    expect(component['cachedSubscription']()).toEqual(status);
    peer.expectNone('groups.get');
    peer.expectNone('threads.getSubscriptionStatus');
    const payload = { chatId: testChat.id, threadRootId: testMessage.id };
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: { ...payload, status: { ...status, muted: true } },
    });
    fixture.componentRef.setInput('panelActive', true);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat });
    peer.expectNone('threads.getSubscriptionStatus');
    expect(component['cachedSubscription']()?.muted).toBe(true);
    fixture.componentRef.setInput('panelActive', false);
    fixture.detectChanges();
    events.next({ type: ServerWsMessageType.threadMembershipChanged, payload });
    fixture.detectChanges();
    peer.expectNone('threads.getSubscriptionStatus');
    fixture.componentRef.setInput('panelActive', true);
    fixture.detectChanges();
    peer.expect('threads.getSubscriptionStatus', params).flush(status);
    await vi.waitFor(() => expect(component['subscription']()?.muted).toBe(false), { interval: 1 });
  });

  it.each([false, true])(
    'renders a known root before chat details only when safe (filtering: %s)',
    async (filtering) => {
      const blocks = TestBed.inject(BlockedGroupMessages);
      vi.spyOn(blocks, 'enabled').mockReturnValue(filtering);
      TestBed.tick();
      if (filtering) peer.expect('blocks.list').flush({ blocks: [{ user: testMessage.sender, since: '' }] });
      const fixture = createDetails();
      fixture.componentRef.setInput('chatId', testChat.id);
      fixture.componentRef.setInput('threadId', testMessage.id);
      fixture.componentRef.setInput('threadRoot', testMessage);
      fixture.detectChanges();
      const root: HTMLElement = fixture.nativeElement;
      expect(root.querySelector('.topic-source .skeleton-line')).not.toBeNull();
      expect(root.querySelector('.profile-title')?.textContent?.includes(testMessage.message!)).toBe(!filtering);
      expect(root.querySelector('.topic-author')?.textContent?.includes(testUser.username)).toBe(!filtering);
      expect(!!root.querySelector('.topic-stats .skeleton-line')).toBe(filtering);
      peer.expect('groups.get').flush(wireChat);
      peer.expect('threads.getSubscriptionStatus').flush({ subscribed: false, archived: false, muted: false });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(root.querySelector('.profile-title')?.textContent?.includes(testMessage.message!)).toBe(!filtering);
      expect(root.querySelector('.topic-stats .skeleton-line')).toBeNull();
      expect(root.querySelector('.topic-source')?.textContent).toContain(testChat.name);
    },
  );

  it('keeps navigation after transient topic failures and removes it when the topic becomes unavailable', async () => {
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('currentConversation', true);
    fixture.componentRef.setInput('retryPanel', vi.fn());
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.action-placeholder')).toHaveLength(3);
    peer.expect('groups.get').error(RpcErrorCode.Unavailable);
    peer.expect('threads.getSubscriptionStatus').error(RpcErrorCode.Unavailable);
    await vi.waitFor(
      () => {
        expect(fixture.componentInstance['error']()).toBe(true);
        expect(fixture.componentInstance['subscriptionError']()).toBe(true);
      },
      { interval: 1 },
    );
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(
      Array.from(root.querySelectorAll('.quick-actions ion-button'), (button) => button.textContent.trim()),
    ).toEqual(['查看原消息', '搜索']);
    expect(root.querySelector('app-load-error ion-button')).not.toBeNull();
    fixture.componentRef.setInput('threadUnavailable', true);
    fixture.detectChanges();
    expect(root.querySelector('.quick-actions, .media-links, app-load-error ion-button')).toBeNull();
  });

  it('settles topic actions on failure without guessing subscription state', async () => {
    const fixture = await open();
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('panelLoading', true);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const media = el.querySelector('.media-links');
    expect(el.querySelector('.profile-title .skeleton-line')).not.toBeNull();
    expect(el.querySelector('.topic-stats .skeleton-line')).not.toBeNull();
    const action = () => el.querySelector<HTMLIonButtonElement>('.quick-actions ion-button:nth-child(2)');
    expect(el.querySelector('.quick-actions ion-button')).toBeNull();
    expect(el.querySelector('.details-content .icon-placeholder')).toBeNull();
    expect(el.querySelector('.details-content')?.textContent).not.toContain('消息通知');
    expect(el.querySelector('.action-placeholder')).not.toBeNull();
    fixture.componentRef.setInput('threadRoot', testMessage);
    fixture.componentRef.setInput('panelLoading', false);
    fixture.detectChanges();
    expect(el.querySelector('.profile-title')?.textContent).toContain(testMessage.message);
    expect(el.querySelector('.action-placeholder')).not.toBeNull();
    peer.expect('threads.getSubscriptionStatus').error(RpcErrorCode.Unavailable);
    await vi.waitFor(() => expect(fixture.componentInstance['subscriptionError']()).toBe(true), { interval: 1 });
    fixture.detectChanges();
    expect(action()).toBeNull();
    expect(el.querySelector('.quick-actions')?.textContent).toContain('查看原消息');
    expect(el.querySelector('.action-placeholder')).toBeNull();
    el.querySelector<HTMLElement>('app-load-error ion-button')!.click();
    fixture.detectChanges();
    expect(el.querySelector('.action-placeholder')).not.toBeNull();
    peer.expect('threads.getSubscriptionStatus').flush({ subscribed: true, archived: false, muted: false });
    await vi.waitFor(() => expect(fixture.componentInstance['subscription']()?.subscribed).toBe(true), { interval: 1 });
    fixture.detectChanges();
    expect(el.querySelector('.media-links')).toBe(media);
    expect(el.querySelector('.members + ion-list:has(ion-toggle) + .media-links')).toBe(media);
    expect(action()?.textContent?.trim()).toBe('归档');
    expect(action()?.disabled).toBe(false);
    expect(el.querySelector('.action-placeholder,app-load-error')).toBeNull();

    const saving = fixture.componentInstance['updateThread']();
    peer.expect('threads.archive').error(RpcErrorCode.Unavailable);
    await saving;
    fixture.detectChanges();
    expect(IonToast.prototype.present).toHaveBeenCalledOnce();
    expect(el.querySelector('app-load-error')).toBeNull();
    expect(action()?.textContent?.trim()).toBe('归档');
  });

  it('shows thread details and switches one action from subscription to archive and unarchive', async () => {
    const fixture = await open();
    expect(fixture.nativeElement.querySelector('.quick-actions')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('退群');
    fixture.componentRef.setInput('threadId', testMessage.id);
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 14, 30);
    fixture.componentRef.setInput('threadRoot', {
      ...testMessage,
      threadInfo: { replyCount: 12, lastReplyAt: yesterday.toISOString() },
    });
    fixture.detectChanges();
    peer.expectNone('threads.listParticipants');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-segment-button')).toBeNull();
    expect(fixture.nativeElement.querySelector('.media-links').textContent).not.toContain('话题');
    expect(fixture.nativeElement.querySelector('.members').textContent).toContain('话题参与者');
    expect(fixture.nativeElement.querySelector('app-group-presence')).toBeNull();
    await fixture.componentInstance['openPage'](DetailView.Members);
    fixture.detectChanges();
    const params = { chatId: wireChat.id, threadRootId: wireMessage.id };
    peer.expect('threads.listParticipants', { ...params, limit: 100 }).flush({ participants: [testMessage.sender] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-thread-participants ion-item').getAttribute('href')).toBe(
      '/profile/' + testMessage.sender.uid + '/group/' + wireChat.id,
    );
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
    peer.expect('threads.getSubscriptionStatus', params).flush({ subscribed: false, archived: false, muted: false });
    await fixture.whenStable();
    fixture.detectChanges();
    const buttons = () => [...fixture.nativeElement.querySelectorAll('.quick-actions ion-button')] as HTMLElement[];
    expect(buttons().map((button) => button.textContent?.trim())).toEqual(['查看原消息', '订阅']);
    expect(fixture.nativeElement.querySelector('ion-title').textContent.trim()).toBe('话题信息');
    const toggle = () => fixture.nativeElement.querySelector('ion-toggle');
    expect(toggle()).toBeNull();
    expect(fixture.nativeElement.querySelector('.topic-author').textContent.trim()).toBe(testMessage.sender.name);
    expect(fixture.nativeElement.querySelector('.topic-stats').textContent).toContain('12 条回复');
    expect(fixture.nativeElement.querySelector('.topic-stats').textContent).toContain('最后回复于昨天 14:30');
    const navigate = vi.spyOn(TestBed.inject(ConversationNavigation), 'open').mockResolvedValue(true);
    const source = fixture.nativeElement.querySelector('.topic-source');
    expect(source.textContent.trim()).toBe(testChat.name);
    source.click();
    expect(buttons()[0].querySelector('app-parent-chat-icon')).not.toBeNull();
    buttons()[0].click();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenCalledWith(testChat.id, undefined, testMessage.id);
    expect(buttons()[1].querySelector('ion-icon')?.icon).toBe(notificationsOutline);
    const component = fixture.componentInstance;
    const update = vi.fn(component['updateThread'].bind(component));
    component['updateThread'] = update;
    const scope = { chatId: testChat.id, threadRootId: testMessage.id };
    for (const [method, label, icon] of [
      ['threads.subscribe', '归档', archiveOutline],
      ['threads.archive', '取消归档', archiveOffOutline],
      ['threads.unarchive', '归档', archiveOutline],
    ] as const) {
      buttons()[1].click();
      fixture.detectChanges();
      expect(buttons()[1].querySelector('ion-spinner')).toBeNull();
      expect(buttons()[1].textContent?.trim()).toBe(label);
      const write = peer.expect(method, params);
      const archived = method === 'threads.archive';
      const status = { subscribed: true, archived, muted: false };
      // Exercise a legacy push once. Current pushes carry the status before the write resolves.
      const legacy = method === 'threads.subscribe';
      events.next({
        type: ServerWsMessageType.threadMembershipChanged,
        payload: legacy ? scope : { ...scope, status },
      });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(buttons()[1].textContent?.trim()).toBe(label);
      expect(toggle().checked).toBe(!archived);
      expect(toggle().disabled).toBe(true);
      if (legacy) {
        peer.expect('threads.getSubscriptionStatus', params).flush(status);
        await fixture.whenStable();
      }
      write.flush(null);
      await update.mock.results.at(-1)!.value;
      await fixture.whenStable();
      fixture.detectChanges();
      peer.expectNone('threads.getSubscriptionStatus');
      expect(buttons().map((button) => button.textContent?.trim())).toEqual(['查看原消息', label]);
      expect(toggle().checked).toBe(!archived);
      expect(toggle().disabled).toBe(archived);
      expect(fixture.nativeElement.textContent.includes('话题归档期间自动静音')).toBe(archived);
      expect(buttons()[1].querySelector('ion-icon')?.icon).toBe(icon);
    }
    expect(fixture.nativeElement.querySelector('.avatar-badge').textContent.trim()).toBe('测');
    expect(fixture.nativeElement.querySelector('app-chat-avatar').style.getPropertyValue('--avatar-size')).toBe('88px');
  });

  it('shares the notification toggle with the conversation and restores the latest preference on failure', async () => {
    const fixture = await open();
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('threadRoot', testMessage);
    fixture.detectChanges();
    const settle = async () => {
      await Promise.resolve();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const params = { chatId: wireChat.id, threadRootId: wireMessage.id };
    peer.expect('threads.getSubscriptionStatus', params).flush({ subscribed: true, archived: false, muted: false });
    await settle();
    const store = TestBed.inject(ChatStore);
    const toggle = fixture.nativeElement.querySelector('ion-toggle');
    const change = (checked: boolean) => {
      toggle.checked = checked;
      toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked } }));
      fixture.detectChanges();
    };
    expect(toggle.checked).toBe(true);
    change(false);
    expect(store.subscription(testChat.id, testMessage.id)?.muted).toBe(true);
    expect(toggle.disabled).toBe(true);
    peer.expect('threads.setMuted', { ...params, muted: true }).flush(null);
    await settle();
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(false);
    change(true);
    expect(toggle.checked).toBe(true);
    peer.expect('threads.setMuted', { ...params, muted: false }).error(RpcErrorCode.Internal);
    await settle();
    expect(toggle.checked).toBe(false);
    expect(IonToast.prototype.present).toHaveBeenCalled();
    const payload = { chatId: testChat.id, threadRootId: testMessage.id };
    events.next({ type: ServerWsMessageType.threadMembershipChanged, payload });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-toggle')).toBe(toggle);
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    const refresh = peer.expect('threads.getSubscriptionStatus', params);
    events.next({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: {
        ...payload,
        status: { subscribed: true, archived: false, muted: false },
      },
    });
    fixture.detectChanges();
    expect(toggle.checked).toBe(true);
    refresh.flush({ subscribed: true, archived: true, muted: true });
    await settle();
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    peer.expectNone('threads.setMuted');
  });

  it('uses the last remaining reply after a recall even when group activity is newer', async () => {
    const fixture = await open();
    const now = new Date();
    const activity = { lastReplyAt: now.toISOString(), activeUntil: new Date(+now + 300_000).toISOString() };
    const lastReplyAt = new Date(+now - 60_000).toISOString();
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('threadRoot', {
      ...testMessage,
      threadInfo: { replyCount: 2, lastReplyAt, activity },
    });
    fixture.detectChanges();
    peer
      .expect('threads.getSubscriptionStatus', { chatId: wireChat.id, threadRootId: wireMessage.id })
      .flush({ subscribed: false, archived: false, muted: false });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['threadStats']()).toEqual({ replyCount: 2, lastReplyAt });
    fixture.componentRef.setInput('threadRoot', testMessage);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.topic-stats').textContent.trim()).toBe('0 条回复');
  });

  it('does not expose a blocked author or invent a last reply time', async () => {
    const fixture = await open();
    const blocked = signal(true);
    vi.spyOn(TestBed.inject(BlockedGroupMessages), 'hides').mockImplementation(blocked);
    fixture.componentRef.setInput('threadId', testMessage.id);
    fixture.componentRef.setInput('threadRoot', {
      ...testMessage,
      threadInfo: {
        replyCount: 2,
        activity: { lastReplyAt: testMessage.createdAt, activeUntil: testMessage.createdAt },
      },
    });
    fixture.detectChanges();
    peer
      .expect('threads.getSubscriptionStatus', { chatId: wireChat.id, threadRootId: wireMessage.id })
      .flush({ subscribed: false, archived: false, muted: false });
    await Promise.resolve();
    await fixture.whenStable();
    fixture.detectChanges();
    const profile = fixture.nativeElement.querySelector('.profile');
    expect(profile.textContent).not.toContain(testMessage.sender.name);
    expect(profile.textContent).not.toContain(testMessage.message);
    expect(profile.querySelector('.topic-stats').textContent.trim()).toBe('2 条回复');
    blocked.set(false);
    fixture.detectChanges();
    expect(profile.textContent).toContain(testMessage.sender.name);
    fixture.componentRef.setInput('threadRoot', { ...testMessage, isDeleted: true });
    fixture.detectChanges();
    expect(profile.querySelector('.topic-author')).toBeNull();
  });

  it.each([false, true])('uses danger styling only when blocking a user (already blocked: %s)', async (blocking) => {
    const fixture = createDetails();
    fixture.componentRef.setInput('user', { uid: 2, username: '小李', gender: 0 });
    fixture.detectChanges();
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false, blocking });
    await fixture.whenStable();
    alert.onDidDismiss.mockResolvedValueOnce({ role: 'cancel' });
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const block = root.querySelector<HTMLElement>('.relationship-actions ion-item');
    if (blocking) {
      expect(block).toBeNull();
      root.querySelector<HTMLElement>('.quick-actions ion-button:last-child')!.click();
    } else {
      expect(block?.textContent?.trim()).toBe('拉黑');
      block!.click();
    }
    const [options] = vi.mocked(TestBed.inject(AlertController).create).mock.calls[0];
    expect(options?.cssClass).toBe(blocking ? undefined : 'block-user-confirmation');
    expect(options?.buttons?.map((button) => (typeof button === 'string' ? undefined : button.cssClass))).toEqual([
      undefined,
      'confirm-action',
    ]);
  });

  it('deletes a confirmed friend through the friend endpoint, not the group member endpoint', async () => {
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = createDetails();
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    peer
      .expect('groups.get', { chatId: wireChat.id })
      .flush({ ...wireChat, kind: GroupKind.dm, peer: { uid: 2, username: '朋友', gender: 0 } });
    (await peer.expectAsync('users.get', { uid: 2 })).flush({ uid: 2, username: '朋友', gender: 0, medals: [] });
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: true });
    await Promise.resolve();
    fixture.detectChanges();
    peer.expectNone('threads.listForChat');
    await fixture.whenStable();
    fixture.detectChanges();
    peer.expectNone('friends.getPresenceSettings');
    peer.expectNone('friends.getReadReceiptSettings');
    const relationshipActions = fixture.nativeElement.querySelector(
      '.details-content + .relationship-actions:last-child',
    );
    expect(
      [...relationshipActions.querySelectorAll('ion-item')].map((label: Element) => label.textContent.trim()),
    ).toEqual(['解除好友', '拉黑']);
    const actions = () =>
      [...fixture.nativeElement.querySelectorAll('.quick-actions ion-button')].map((button: Element) =>
        button.textContent?.trim(),
      );
    expect(actions()).toEqual(['个人空间', '发消息']);
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();
    expect(actions()).toEqual(['个人空间', '搜索', '归档']);
    expect(fixture.nativeElement.querySelector('.quick-actions.personal')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-chat-mute')).not.toBeNull();
    TestBed.inject(PanelNavigation).largeScreen.set(true);
    fixture.detectChanges();
    expect(actions()).toEqual(['个人空间', '搜索', '归档']);
    expect(fixture.nativeElement.querySelector('app-chat-mute')).not.toBeNull();
    fixture.componentRef.setInput('currentConversation', false);
    fixture.detectChanges();
    expect(actions()).toEqual(['个人空间', '发消息']);
    expect(fixture.nativeElement.querySelector('app-chat-mute')).toBeNull();
    fixture.componentRef.setInput('currentConversation', true);
    fixture.detectChanges();

    await fixture.componentInstance['openPage'](DetailView.Privacy);
    fixture.detectChanges();
    const presenceRead = await peer.expectAsync('friends.getPresenceSettings', { uid: 2 });
    const receiptRead = peer.expect('friends.getReadReceiptSettings', { uid: 2 });
    expect(fixture.nativeElement.querySelector('ion-segment-button')).toBeNull();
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
    presenceRead.flush({ override: FriendPresenceOverride.share });
    receiptRead.flush({ override: FriendReadReceiptOverride.share });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['presenceOverride']()).toBeUndefined();
    expect(fixture.componentInstance['receiptOverride']()).toBeUndefined();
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
