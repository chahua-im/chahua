import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DiscardChanges } from '../../navigation/discard-changes';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { Subject } from 'rxjs';
import { GroupRole, ServerWsMessageType, SpeakingMode, type ServerWsMessage } from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { mockRealtime, testChat, testUser, wireChat } from '../../api/testing';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { SessionStore } from '../../session/session-store';
import { ChatStore } from '../chat-store';
import { SpeakingAction } from '../speaking';
import { StartChat, StartChatKind } from './start-chat';

describe('StartChat', () => {
  let peer: RpcTestPeer;
  let store: ChatStore;
  let resync: Subject<ResyncReason>;
  let events: Subject<ServerWsMessage>;
  const navigate = vi.fn().mockResolvedValue(true);
  const details = {
    ...wireChat,
    myRole: GroupRole.member,
    speakingMode: SpeakingMode.unrestricted,
    mySpeakingMode: SpeakingMode.unrestricted,
  };
  const detailParams = { chatId: wireChat.id };

  beforeEach(() => {
    resync = new Subject();
    events = new Subject();
    navigate.mockClear();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        { provide: Connection, useValue: mockRealtime({ events$: events, resync$: resync }) },
        { provide: SessionStore, useValue: { user: signal(testUser) } },
        { provide: ConversationNavigation, useValue: { open: navigate } },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    store = TestBed.inject(ChatStore);
  });
  afterEach(() => peer.verify());

  async function invite(alreadyMember = false) {
    const fixture = TestBed.createComponent(StartChat);
    fixture.componentRef.setInput('kind', StartChatKind.Join);
    fixture.componentRef.setInput('code', 'join-code');
    fixture.detectChanges();
    const component = fixture.componentInstance;
    peer.expect('invites.getByCode', { inviteCode: 'join-code' }).flush({
      alreadyMember,
      canJoin: !alreadyMember,
      chat: details,
      invite: { id: '100', chatId: wireChat.id, code: 'join-code', inviteType: 'generic', createdAt: '' },
    });
    return component;
  }

  function preview(code = 'join-code') {
    return {
      alreadyMember: false,
      canJoin: true,
      chat: details,
      invite: { id: '100', chatId: wireChat.id, code, inviteType: 'generic', createdAt: '' },
    };
  }

  function join(code?: string) {
    const fixture = TestBed.createComponent(StartChat);
    fixture.componentRef.setInput('kind', StartChatKind.Join);
    if (code) fixture.componentRef.setInput('code', code);
    fixture.detectChanges();
    return fixture;
  }

  it('refreshes only pending applications on foreground', () => {
    const fixture = join('join-code');
    peer.expect('invites.getByCode').flush(preview());
    resync.next(ResyncReason.Foreground);
    fixture.detectChanges();
    peer.expectNone('invites.getByCode');
    const pending = { ...preview(), canJoin: false, requestStatus: 'pending' };
    fixture.componentInstance['retryLookup']();
    fixture.detectChanges();
    peer.expect('invites.getByCode').flush(pending);
    resync.next(ResyncReason.Foreground);
    fixture.detectChanges();
    peer.expect('invites.getByCode').flush({ ...pending, requestStatus: 'rejected' });
    resync.next(ResyncReason.Foreground);
    fixture.detectChanges();
    peer.expectNone('invites.getByCode');
  });

  it('guards route exits and clears the form only after confirming discard', async () => {
    const register = vi.spyOn(TestBed.inject(PanelNavigation), 'registerLeaveCheck');
    const fixture = TestBed.createComponent(StartChat);
    fixture.componentRef.setInput('panelPath', '/chats/new');
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const leave = register.mock.calls[0][1];
    const confirm = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    component['values'].set({ name: '未提交群名', code: '', verificationMessage: '' });
    expect(await leave()).toBe(false);
    expect(component['values']().name).toBe('未提交群名');
    confirm.mockResolvedValue(true);
    expect(await leave()).toBe(true);
    expect(component['values']()).toEqual({ name: '', code: '', verificationMessage: '' });
    expect(await leave()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    fixture.destroy();
    peer.expectNone('groups.create');
  });

  it('blocks exit during submission and allows successful creation to navigate without discard confirmation', async () => {
    const fixture = TestBed.createComponent(StartChat);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    component['values'].set({ name: '新群', code: '', verificationMessage: '' });
    const confirm = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm');
    navigate.mockImplementationOnce(async () => {
      expect(await component['canLeave']()).toBe(true);
      return true;
    });
    const saving = component['submit']();
    expect(await component['canLeave']()).toBe(false);
    peer.expect('groups.create', { name: '新群' }).flush(wireChat);
    await saving;
    expect(navigate).toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('shows details immediately when opened from an invitation card or link', () => {
    const fixture = join('join-code');
    expect(fixture.nativeElement.querySelector('ion-skeleton-text')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('input')).toBeNull();
    const profile = fixture.nativeElement.querySelector('.invite-profile');
    const avatar = profile.querySelector('app-chat-avatar');
    const name = profile.querySelector('h2');
    const validity = fixture.nativeElement.querySelector('.invite-validity');
    peer.expect('invites.getByCode', { inviteCode: 'join-code' }).flush(preview());
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.invite-profile')).toBe(profile);
    expect(profile.querySelector('app-chat-avatar')).toBe(avatar);
    expect(profile.querySelector('h2')).toBe(name);
    expect(fixture.nativeElement.querySelector('.invite-validity')).toBe(validity);
    expect(fixture.nativeElement.textContent).toContain(details.name);
    expect(fixture.nativeElement.textContent).not.toContain('查看邀请');
    peer.expectNone('invites.redeem');
  });

  it('submits an application and refreshes the same invitation in place when approved', async () => {
    const fixture = join('join-code');
    const component = fixture.componentInstance;
    const review = { ...preview(), canJoin: false, canApply: true };
    peer.expect('invites.getByCode', { inviteCode: 'join-code' }).flush(review);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('申请加入');
    const profile = fixture.nativeElement.querySelector('.invite-profile');
    const submit = component['submit']();
    peer.expect('invites.apply', { code: 'join-code' }).flush({ status: 'pending' });
    await submit;
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('审核中');
    expect(fixture.nativeElement.querySelector('.invite-submit').disabled).toBe(true);
    peer.expectNone('invites.redeem');
    expect(navigate).not.toHaveBeenCalled();

    events.next({ type: ServerWsMessageType.chatMembershipChanged, payload: { chatId: testChat.id } });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.invite-profile')).toBe(profile);
    (await peer.expectAsync('invites.getByCode', { inviteCode: 'join-code' })).flush({
      ...review,
      invite: { ...review.invite, expiresAt: '2020-01-01T00:00:00Z' },
      alreadyMember: true,
      canApply: false,
      requestStatus: 'approved',
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('打开群组');
    expect(fixture.nativeElement.querySelector('.invite-submit').disabled).toBe(false);
  });

  it('discards the hidden answer and lets the user open a chat joined another way', async () => {
    const register = vi.spyOn(TestBed.inject(PanelNavigation), 'registerLeaveCheck');
    const fixture = join('join-code');
    fixture.componentRef.setInput('panelPath', '/chats/join/join-code');
    fixture.detectChanges();
    const leave = register.mock.calls.at(-1)![1];
    const component = fixture.componentInstance;
    const review = { ...preview(), canJoin: false, canApply: true };
    peer.expect('invites.getByCode').flush(review);
    fixture.detectChanges();
    component['fields'].verificationMessage().value.set('未提交的回答');
    events.next({ type: ServerWsMessageType.chatMembershipChanged, payload: { chatId: testChat.id } });
    fixture.detectChanges();
    peer.expect('invites.getByCode').flush({ ...review, alreadyMember: true, canApply: false });
    fixture.detectChanges();
    expect(component['values']().verificationMessage).toBe('');
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBeNull();
    const confirm = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm');
    navigate.mockImplementationOnce(async () => leave());
    await component['submit']();
    expect(navigate).toHaveBeenCalledWith(testChat.id);
    expect(await navigate.mock.results[0].value).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    peer.expectNone('invites.apply');
    peer.expectNone('invites.redeem');
  });

  it('ignores a background preview that arrives after an application succeeds', async () => {
    const fixture = join('join-code');
    const component = fixture.componentInstance;
    const available = { ...preview(), canJoin: false, canApply: true };
    peer.expect('invites.getByCode').flush(available);
    fixture.detectChanges();
    component['retryLookup']();
    fixture.detectChanges();
    const stale = peer.expect('invites.getByCode');
    const submit = component['submit']();
    peer.expect('invites.apply').flush({ status: 'pending' });
    await submit;
    stale.flush(available);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('审核中');
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBeNull();
    expect(fixture.nativeElement.querySelector('.invite-submit').disabled).toBe(true);
  });

  it('requires a nonblank answer and keeps the draft when sending fails', async () => {
    const fixture = join('join-code');
    const component = fixture.componentInstance;
    const invite = preview().invite;
    const question = '在哪里看到群邀请？\n' + '请详细说明'.repeat(18);
    peer.expect('invites.getByCode', { inviteCode: 'join-code' }).flush({
      ...preview(),
      canJoin: false,
      canApply: true,
      invite: { ...invite, requiresApproval: true, approvalQuestion: question },
    });
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('.invite-submit');
    const textarea = fixture.nativeElement.querySelector('ion-textarea');
    expect(fixture.nativeElement.querySelector('.approval-question').textContent).toBe(question);
    expect(button.disabled).toBe(true);
    component['fields'].verificationMessage().value.set('   ');
    await component['submit']();
    peer.expectNone('invites.apply');

    component['fields'].verificationMessage().value.set('  周末计划群  ');
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
    const first = component['submit']();
    peer
      .expect('invites.apply', { code: 'join-code', verificationMessage: '周末计划群' })
      .error(RpcErrorCode.Unavailable);
    await first;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBe(textarea);
    expect(component['values']().verificationMessage).toBe('  周末计划群  ');

    const retry = component['submit']();
    peer.expect('invites.apply', { code: 'join-code', verificationMessage: '周末计划群' }).flush({ status: 'pending' });
    await retry;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBeNull();
    expect(component['values']().verificationMessage).toBe('');
  });

  it.each(['join-code', 'https://example.com/chats/join/join-code'])(
    'automatically previews a pasted code or link: %s',
    async (value) => {
      const fixture = join();
      peer.expectNone('invites.getByCode');
      const input: HTMLInputElement = fixture.nativeElement.querySelector('input');
      input.value = value;
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      (await peer.expectAsync('invites.getByCode', { inviteCode: 'join-code' })).flush(preview());
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain(details.name);
      expect(fixture.nativeElement.textContent).not.toContain('查看邀请');
      expect(fixture.componentInstance['previewValid']()).toBe(true);
      peer.expectNone('invites.redeem');
    },
  );

  it('discards late previews after editing or clearing the code', async () => {
    const fixture = join();
    const component = fixture.componentInstance;
    component['values'].update((value) => ({ ...value, code: 'old-code' }));
    fixture.detectChanges();
    const old = await peer.expectAsync('invites.getByCode', { inviteCode: 'old-code' });
    component['values'].update((value) => ({ ...value, code: 'new-code' }));
    fixture.detectChanges();
    const current = await peer.expectAsync('invites.getByCode', { inviteCode: 'new-code' });
    old.flush(preview('old-code'));
    expect(component['preview']()).toBeUndefined();
    expect(component['previewValid']()).toBe(false);
    component['values'].update((value) => ({ ...value, code: '' }));
    fixture.detectChanges();
    current.flush(preview('new-code'));
    expect(component['preview']()).toBeUndefined();
    expect(component['busy']()).toBe(false);
  });

  it('allows retrying an automatic preview that failed', () => {
    const fixture = join('join-code');
    peer.expect('invites.getByCode').error(-32603);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error')).not.toBeNull();
    fixture.nativeElement.querySelector('app-load-error ion-button').click();
    fixture.detectChanges();
    peer.expect('invites.getByCode', { inviteCode: 'join-code' }).flush(preview());
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
    expect(fixture.componentInstance['previewValid']()).toBe(true);
  });

  it.each([
    [RpcErrorCode.BadRequest, '无效的邀请码'],
    [RpcErrorCode.NotFound, '邀请不存在'],
    [RpcErrorCode.Gone, '邀请已过期'],
    [RpcErrorCode.Forbidden, '无法使用此邀请'],
  ])('explains unavailable invites without retry or join actions (%s)', (code, message) => {
    const fixture = join('join-code');
    peer.expect('invites.getByCode').error(code);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(message);
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
    expect(fixture.nativeElement.querySelector('.invite-submit')).toBeNull();
    expect(fixture.componentInstance['previewValid']()).toBe(false);
    peer.expectNone('invites.redeem');
  });

  it('clears an unavailable explanation when opening a valid invitation', () => {
    const fixture = join('old-code');
    peer.expect('invites.getByCode').error(RpcErrorCode.Gone);
    fixture.detectChanges();
    fixture.componentRef.setInput('code', 'join-code');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('邀请已过期');
    peer.expect('invites.getByCode', { inviteCode: 'join-code' }).flush(preview());
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(details.name);
    expect(fixture.componentInstance['previewValid']()).toBe(true);
    expect(fixture.nativeElement.querySelector('.invite-submit')).not.toBeNull();
  });

  it('replaces a preview with an explanation when the invite becomes invalid before joining', async () => {
    const fixture = join('join-code');
    peer.expect('invites.getByCode').flush(preview());
    const joining = fixture.componentInstance['submit']();
    peer.expect('invites.redeem').error(RpcErrorCode.Gone);
    await joining;
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('邀请已过期');
    expect(fixture.nativeElement.querySelector('.invite-submit')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('shows group details with a disabled not-invited button and never attempts to join', async () => {
    const fixture = join('join-code');
    peer.expect('invites.getByCode').flush({
      ...preview(),
      canJoin: false,
      invite: { ...preview().invite, inviteType: 'targeted' },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(details.name);
    const button = fixture.nativeElement.querySelector('.invite-submit');
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain('未受邀');
    await fixture.componentInstance['submit']();
    peer.expectNone('invites.redeem');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('refreshes eligibility after a join is rejected without hiding the known group profile', async () => {
    const fixture = join('join-code');
    peer.expect('invites.getByCode').flush(preview());
    fixture.detectChanges();
    const joining = fixture.componentInstance['submit']();
    peer.expect('invites.redeem').error(RpcErrorCode.Forbidden);
    const refresh = await peer.expectAsync('invites.getByCode');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(details.name);
    expect(fixture.nativeElement.querySelector('ion-skeleton-text')).toBeNull();
    refresh.flush({ ...preview(), canJoin: false });
    await joining;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.invite-submit').disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('不符合入群条件');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('ignores an eligibility refresh after opening a different invitation', async () => {
    const fixture = join('join-code');
    peer.expect('invites.getByCode').flush(preview());
    const joining = fixture.componentInstance['submit']();
    peer.expect('invites.redeem').error(RpcErrorCode.Forbidden);
    const refresh = await peer.expectAsync('invites.getByCode');
    fixture.componentRef.setInput('code', 'new-code');
    fixture.detectChanges();
    const current = peer.expect('invites.getByCode', { inviteCode: 'new-code' });
    refresh.flush({ ...preview(), canJoin: false });
    await joining;
    fixture.detectChanges();
    expect(fixture.componentInstance['preview']()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('ion-skeleton-text')).not.toBeNull();
    current.flush(preview('new-code'));
    fixture.detectChanges();
    expect(fixture.componentInstance['previewValid']()).toBe(true);
  });

  it('keeps a used targeted invite visible while disabling repeat redemption', async () => {
    const fixture = join('join-code');
    const value = preview();
    peer.expect('invites.getByCode').flush({
      ...value,
      canJoin: false,
      invite: { ...value.invite, inviteType: 'targeted', targetUid: testUser.uid, usedAt: '2026-01-01T00:00:00Z' },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(details.name);
    const button = fixture.nativeElement.querySelector('.invite-submit');
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain('邀请已使用');
    await fixture.componentInstance['submit']();
    peer.expectNone('invites.redeem');
  });

  it('discards an automatic preview after signing out', () => {
    const fixture = join('join-code');
    const request = peer.expect('invites.getByCode');
    TestBed.inject(SessionStore).user.set(undefined);
    fixture.detectChanges();
    request.flush(preview());
    expect(fixture.componentInstance['preview']()).toBeUndefined();
    expect(fixture.componentInstance['previewValid']()).toBe(false);
    peer.expectNone('invites.getByCode');
  });

  async function restrict() {
    const loading = store.ensureDetails(testChat.id);
    peer.expect('groups.get', detailParams).flush({ ...details, mySpeakingMode: SpeakingMode.readOnly });
    await loading;
    expect(store.canSpeak(testChat.id, SpeakingAction.ChatMessage)).toBe(false);
  }

  it('replaces the previous membership restriction on rejoin without another detail request', async () => {
    await restrict();
    const component = await invite();
    const joining = component['submit']();
    peer.expect('invites.redeem', { code: 'join-code' }).flush({ chat: details });
    await joining;
    await store.ensureDetails(testChat.id);
    expect(store.canSpeak(testChat.id, SpeakingAction.ChatMessage)).toBe(true);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(testChat.id);
    peer.expectNone('groups.get');
  });

  it('does not restore the old membership from a detail read pending before rejoin', async () => {
    await restrict();
    const component = await invite();
    store.invalidate();
    const loading = store.ensureDetails(testChat.id);
    const oldDetails = peer.expect('groups.get', detailParams);
    const joining = component['submit']();
    peer.expect('invites.redeem', { code: 'join-code' }).flush({ chat: details });
    await joining;
    oldDetails.flush({ ...details, mySpeakingMode: SpeakingMode.readOnly });
    await loading;
    expect(store.canSpeak(testChat.id, SpeakingAction.ChatMessage)).toBe(true);
  });

  it('preserves restrictions received after the rejoin request started', async () => {
    const component = await invite();
    const joining = component['submit']();
    events.next({
      type: ServerWsMessageType.memberSpeakingModeChanged,
      payload: {
        chatId: testChat.id,
        uid: testUser.uid,
        role: GroupRole.member,
        speakingMode: SpeakingMode.readOnly,
        groupSpeakingMode: SpeakingMode.unrestricted,
        effectiveSpeakingMode: SpeakingMode.readOnly,
      },
    });
    peer.expect('invites.redeem', { code: 'join-code' }).flush({ chat: details });
    await joining;
    expect(store.canSpeak(testChat.id, SpeakingAction.ChatMessage)).toBe(false);
    await store.ensureDetails(testChat.id);
    peer.expectNone('groups.get');
  });

  it('does not replace current permissions with an already-member invite preview', async () => {
    await restrict();
    const component = await invite(true);
    await component['submit']();
    expect(store.canSpeak(testChat.id, SpeakingAction.ChatMessage)).toBe(false);
    expect(navigate).toHaveBeenCalledOnce();
    peer.expectNone('invites.redeem');
  });

  it('discards the joined state and navigation after an account switch', async () => {
    const component = await invite();
    const joining = component['submit']();
    TestBed.inject(SessionStore).user.set({ ...testUser, uid: 2 });
    peer.expect('invites.redeem', { code: 'join-code' }).flush({ chat: details });
    await joining;
    expect(store.get(testChat.id)).toBeUndefined();
    expect(navigate).not.toHaveBeenCalled();
  });
});
