import { ChatStore } from '../chat-store';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  GroupRole,
  SpeakingMode,
  ServerWsMessageType,
  type ServerWsMessage,
  type MemberResponse,
} from '../../../generated/models';
import { decodeId, encodeId } from '../../api/snowflake-id';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { mockRealtime, testChat, testUser, wireChat } from '../../api/testing';
import { Connection } from '../../api/connection';
import { SessionStore } from '../../session/session-store';
import { ChatMembers } from './chat-members';

const member: MemberResponse = {
  uid: 2,
  username: '成员甲',
  gender: 0,
  role: GroupRole.member,
  joinedAt: '',
  speakingMode: SpeakingMode.unrestricted,
};
const admin: MemberResponse = { ...member, uid: 3, username: '管理员乙', role: GroupRole.admin };
const self: MemberResponse = { ...admin, uid: testUser.uid, username: testUser.username };
const membersParams = (params: Record<string, unknown> = {}) => ({
  chatId: wireChat.id,
  limit: 40,
  mode: 'autocomplete',
  ...params,
});

describe('ChatMembers', () => {
  let peer: RpcTestPeer;
  let events: Subject<ServerWsMessage>;
  let resync: Subject<void>;
  beforeEach(() => {
    events = new Subject();
    resync = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: Connection, useValue: mockRealtime({ events$: events, resync$: resync }) },
        { provide: SessionStore, useValue: { user: signal(testUser) } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => peer.verify());

  async function open(canManage = true, row = member) {
    const myRole = canManage ? GroupRole.admin : GroupRole.member;
    const fixture = TestBed.createComponent(ChatMembers);
    fixture.componentRef.setInput('chatId', testChat.id);
    const details = TestBed.inject(ChatStore).ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole });
    await details;
    fixture.detectChanges();
    peer
      .expect('groups.listMembers', membersParams())
      .flush({ members: [{ ...self, role: myRole }, row, admin], canManageMembers: canManage });
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }

  function search(fixture: Awaited<ReturnType<typeof open>>, query: string) {
    fixture.nativeElement
      .querySelector('ion-searchbar')
      .dispatchEvent(new CustomEvent('ionInput', { detail: { value: query } }));
    fixture.detectChanges();
  }

  it('only shows member skeletons for a new query, retaining a known empty result on reconnect', async () => {
    const fixture = TestBed.createComponent(ChatMembers);
    fixture.componentRef.setInput('chatId', testChat.id);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('app-detail-list-skeleton .avatar')).not.toBeNull();
    peer.expect('groups.listMembers').flush({ members: [] });
    await fixture.whenStable();
    search(fixture, '无人');
    expect(el.querySelector('app-detail-list-skeleton')).not.toBeNull();
    peer.expect('groups.listMembers').flush({ members: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    const empty = el.querySelector('app-detail-empty');
    expect(empty).not.toBeNull();
    resync.next();
    peer.expect('users.getNotificationSettings', {}).flush({});
    fixture.detectChanges();
    expect(el.querySelector('app-detail-list-skeleton')).toBeNull();
    expect(el.querySelector('app-detail-empty')).toBe(empty);
    peer.expect('groups.listMembers').flush({ members: [member] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.textContent).toContain(member.username);
  });

  it('keeps a member removed from their profile out of a delayed search', async () => {
    const fixture = await open();
    search(fixture, '成员');
    const read = peer.expect('groups.listMembers', membersParams({ q: '成员' }));
    const removal = TestBed.inject(ChatStore).removeMember(testChat.id, member.uid);
    peer.expect('groups.removeMember', { chatId: wireChat.id, uid: member.uid }).flush(null);
    await removal;
    read.flush({ members: [member] });
    await fixture.whenStable();
    expect(fixture.componentInstance['members']()).toEqual([]);
  });

  it('applies member restrictions and protects live updates from delayed searches and saves', async () => {
    const fixture = await open();
    const component = fixture.componentInstance;
    search(fixture, '成员');
    const read = peer.expect('groups.listMembers', membersParams({ q: '成员' }));
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        uid: member.uid,
        role: GroupRole.member,
        speakingMode: SpeakingMode.readOnly,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.readOnly,
      },
    });
    read.flush({ members: [member] });
    await fixture.whenStable();
    expect(component['members']()[0].speakingMode).toBe(SpeakingMode.readOnly);
    const saving = TestBed.inject(ChatStore).setMemberSpeakingMode(testChat.id, member.uid, SpeakingMode.unrestricted);
    const request = peer.expect('groups.updateMemberSpeakingMode', {
      chatId: wireChat.id,
      uid: member.uid,
      speakingMode: SpeakingMode.unrestricted,
    });
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        uid: member.uid,
        role: GroupRole.member,
        speakingMode: SpeakingMode.repliesOnly,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.repliesOnly,
      },
    });
    request.flush({
      chatId: testChat.id,
      uid: member.uid,
      role: GroupRole.member,
      speakingMode: SpeakingMode.unrestricted,
      groupSpeakingMode: SpeakingMode.unrestricted,
      effectiveSpeakingMode: SpeakingMode.unrestricted,
    });
    await saving;
    expect(component['members']()[0].speakingMode).toBe(SpeakingMode.repliesOnly);
  });

  it('defers reconnect reads while covered and keeps known rows until the refresh arrives', async () => {
    const fixture = await open();
    fixture.componentRef.setInput('active', false);
    fixture.detectChanges();
    resync.next();
    peer.expect('users.getNotificationSettings').flush({});
    peer.expectNone('groups.listMembers');
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    const refresh = peer.expect('groups.listMembers', membersParams());
    expect(fixture.nativeElement.textContent).toContain(member.username);
    refresh.flush({ members: [self, admin] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain(member.username);
  });

  it('refreshes loaded members on reconnect without clearing rows', async () => {
    const fixture = await open();
    const row = fixture.nativeElement.querySelectorAll('ion-list > ion-item')[1];
    resync.next();
    peer.expect('users.getNotificationSettings', {}).flush({});
    const refresh = peer.expect('groups.listMembers', membersParams());
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('ion-list > ion-item')[1]).toBe(row);
    refresh.flush({ members: [self, { ...member, speakingMode: SpeakingMode.readOnly }, admin] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('ion-list > ion-item')[1]).toBe(row);
    expect(row.textContent).toContain('禁止发言');
    search(fixture, '成员');
    peer.expect('groups.listMembers', membersParams({ q: '成员' })).flush({
      members: [{ ...member, speakingMode: SpeakingMode.readOnly }, admin],
      canManageMembers: false,
    });
    await fixture.whenStable();
    expect(TestBed.inject(ChatStore).get(testChat.id)?.myRole).toBe(GroupRole.member);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('禁止发言');
    peer.expectNone('groups.get');
    expect(fixture.nativeElement.querySelector('ion-note').textContent).toContain('管理员');
    peer.expectNone('groups.listMembers');
  });

  it('clears cached management permissions when a member search is forbidden', async () => {
    const fixture = await open();
    search(fixture, '成员');
    peer.expect('groups.listMembers', membersParams({ q: '成员' })).error(RpcErrorCode.Forbidden);
    await fixture.whenStable();
    expect(TestBed.inject(ChatStore).get(testChat.id)?.myRole).toBeUndefined();
    peer.expectNone('groups.get');
  });

  it.each([false, true])('ignores a delayed denial after a newer promotion (RPC error: %s)', async (rejected) => {
    const fixture = await open(false);
    search(fixture, '成员');
    const read = peer.expect('groups.listMembers', membersParams({ q: '成员' }));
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
    if (rejected) read.error(RpcErrorCode.Forbidden);
    else read.flush({ members: [member], canManageMembers: false });
    await fixture.whenStable();
    expect(TestBed.inject(ChatStore).get(testChat.id)?.myRole).toBe(GroupRole.admin);
  });

  it('searches all group members like mentions and keeps rows until the response arrives', async () => {
    const fixture = await open();
    const row = fixture.nativeElement.querySelectorAll('ion-list > ion-item')[1];
    search(fixture, ' 成员 ');
    const request = peer.expect('groups.listMembers', membersParams({ q: '成员' }));
    expect(fixture.nativeElement.querySelectorAll('ion-list > ion-item')).toHaveLength(3);
    expect(fixture.nativeElement.querySelector('app-detail-list-skeleton')).toBeNull();
    request.flush({ members: [member], nextCursor: member.uid, canManageMembers: true });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-list > ion-item')).toBe(row);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    row.click();
    expect(navigate.mock.calls[0][0].toString()).toBe('/profile/2/group/' + wireChat.id);
    const more = fixture.componentInstance['load'](true);
    const next = peer.expect('groups.listMembers', membersParams({ q: '成员', after: member.uid }));
    next.flush({ members: [admin], canManageMembers: true });
    await more;
    expect(fixture.componentInstance['members']()).toEqual([member, admin]);
  });

  it('cancels outdated searches and pagination, and restores the full list when cleared', async () => {
    const fixture = await open();
    search(fixture, '甲');
    const obsolete = peer.expect('groups.listMembers', membersParams({ q: '甲' }));
    search(fixture, '乙');
    const current = peer.expect('groups.listMembers', membersParams({ q: '乙' }));
    current.flush({ members: [admin], nextCursor: admin.uid });
    obsolete.flush({ members: [member] });
    await fixture.whenStable();
    const more = fixture.componentInstance['load'](true);
    const pagination = peer.expect('groups.listMembers', membersParams({ q: '乙', after: admin.uid }));
    search(fixture, '');
    pagination.flush({ members: [member] });
    const cleared = peer.expect('groups.listMembers', membersParams());
    cleared.flush({ members: [self, member, admin] });
    await more;
    await fixture.whenStable();
    expect(fixture.componentInstance['members']()).toEqual([self, member, admin]);
    expect(fixture.componentInstance['error']()).toBe(false);
  });

  it('retains results on search failure and shows an empty state only after successful retry', async () => {
    const fixture = await open(false);
    const initial = fixture.componentInstance['members']();
    expect(initial).toHaveLength(3);
    search(fixture, '不存在');
    peer.expect('groups.listMembers', membersParams({ q: '不存在' })).error(RpcErrorCode.Internal);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['members']()).toEqual(initial);
    expect(fixture.nativeElement.querySelector('app-load-error')).not.toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('没有找到匹配的群成员');
    const retry = fixture.componentInstance['load']();
    peer.expect('groups.listMembers', membersParams({ q: '不存在' })).flush({ members: [] });
    await retry;
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('没有找到匹配的群成员');
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
  });

  it('resets the search and cancels old reads when changing groups', async () => {
    const fixture = await open();
    search(fixture, '甲');
    const obsolete = peer.expect('groups.listMembers', membersParams({ q: '甲' }));
    fixture.componentRef.setInput('chatId', encodeId('9007199254740995'));
    fixture.detectChanges();
    obsolete.flush({ members: [member] });
    expect(fixture.componentInstance['query']()).toBe('');
    expect(fixture.componentInstance['members']()).toEqual([]);
    const request = peer.expect('groups.listMembers', {
      chatId: decodeId(encodeId('9007199254740995')),
      limit: 40,
      mode: 'autocomplete',
    });
    request.flush({ members: [admin] });
    await fixture.whenStable();
    expect(fixture.componentInstance['members']()).toEqual([admin]);
  });

  it('keeps role labels and hides restrictions and action menus for ordinary members', async () => {
    const fixture = await open(false, { ...member, speakingMode: SpeakingMode.readOnly });
    const list = fixture.nativeElement.querySelector('ion-list');
    expect(list.textContent).toContain('管理员');
    expect(list.textContent).not.toContain('禁止发言');
    expect(list.querySelector('ion-button, ion-popover')).toBeNull();
    expect(list.querySelectorAll('ion-item')[1].getAttribute('href')).toBe('/profile/2/group/' + wireChat.id);
  });

  it('updates the role label in place only after the write succeeds', async () => {
    const fixture = await open();
    const row = fixture.nativeElement.querySelectorAll('ion-list > ion-item')[1];
    expect(fixture.nativeElement.querySelector('ion-list ion-button, ion-popover')).toBeNull();
    const operation = TestBed.inject(ChatStore).setMemberRole(testChat.id, member.uid, GroupRole.admin);
    fixture.detectChanges();
    expect(row.querySelector('ion-note')).toBeNull();
    peer
      .expect('groups.updateMember', { chatId: wireChat.id, uid: member.uid, role: GroupRole.admin })
      .flush({ ...member, role: GroupRole.admin });
    await operation;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('ion-list > ion-item')[1]).toBe(row);
    expect(row.querySelector('ion-note').textContent).toContain('管理员');
    peer.expectNone('groups.listMembers');
  });

  it('ignores a delayed response after switching groups', async () => {
    const fixture = await open();
    const operation = TestBed.inject(ChatStore).setMemberRole(testChat.id, member.uid, GroupRole.admin);
    const request = peer.expect('groups.updateMember', { chatId: wireChat.id, uid: member.uid, role: GroupRole.admin });
    fixture.componentRef.setInput('chatId', encodeId('9007199254740995'));
    fixture.detectChanges();
    peer
      .expect('groups.listMembers', { chatId: decodeId(encodeId('9007199254740995')), limit: 40, mode: 'autocomplete' })
      .flush({ members: [member], canManageMembers: true });
    await fixture.whenStable();
    request.flush({ ...member, role: GroupRole.admin });
    await operation;
    expect(fixture.componentInstance['members']()).toEqual([member]);
  });
});
