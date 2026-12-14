import { NgTemplateOutlet } from '@angular/common';
import { Component, contentChild, input, output, signal, TemplateRef } from '@angular/core';
import { By } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { AlertController, IonModal, IonPopover, IonToast, provideIonicAngular } from '@ionic/angular';
import { TranslocoService } from '@jsverse/transloco';
import { firstValueFrom } from 'rxjs';
import { GroupKind, InviteType, SpeakingMode, type InviteResponse } from '../../../generated/models';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { decodeId, encodeId } from '../../api/snowflake-id';
import { ChatListStore } from '../chat-list-store';
import { ChatStore } from '../chat-store';
import { ChatInvites } from './chat-invites';
import { DiscardChanges } from '../../navigation/discard-changes';
import { ChatPicker, ChatPickerScope } from '../chat-picker/chat-picker';

@Component({
  selector: 'ion-modal',
  imports: [NgTemplateOutlet],
  template: '@if (isOpen()) { <ng-container [ngTemplateOutlet]="content() ?? null" /> }',
})
class ModalStub {
  readonly content = contentChild(TemplateRef);
  readonly isOpen = input(false);
  readonly canDismiss = input(true);
  readonly didPresent = output<void>();
  readonly willDismiss = output<void>();
  readonly didDismiss = output<void>();
}

@Component({
  selector: 'ion-popover',
  imports: [NgTemplateOutlet],
  template: '@if (open()) { <ng-container [ngTemplateOutlet]="content() ?? null" /> }',
})
class PopoverStub {
  readonly content = contentChild(TemplateRef);
  readonly open = signal(false);
  readonly arrow = input(true);
  present() {
    this.open.set(true);
  }
}

@Component({ selector: 'ion-toast', template: '' })
class ToastStub {
  readonly isOpen = input(false);
  readonly message = input<string>();
  readonly duration = input(0);
  readonly didDismiss = output<void>();
}

describe('Invite management', () => {
  const invite: InviteResponse = {
    id: encodeId('3'),
    chatId: encodeId('4'),
    code: 'test-code',
    inviteType: InviteType.generic,
    createdAt: '2026-01-01T00:00:00Z',
    creatorUid: 1,
    requiresApproval: false,
  };
  const wire = { ...invite, id: '3', chatId: '4' };
  let peer: RpcTestPeer;
  function setup(render = true) {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    TestBed.configureTestingModule({
      providers: [
        provideIonicAngular({ animated: false }),
        provideRpcTesting(),
        {
          provide: ChatListStore,
          useValue: {
            chats: () => ({
              items: () => [],
              loading: () => false,
              loadingMore: () => false,
              listError: () => undefined,
              hasMore: () => false,
              loadedThrough: () => -Infinity,
              activate: () => () => {},
            }),
          },
        },
        {
          provide: AlertController,
          useValue: {
            create: async () => ({
              present: async () => {},
              dismiss: async () => {},
              onDidDismiss: async () => ({ role: 'confirm' }),
            }),
          },
        },
        {
          provide: ChatStore,
          useValue: {
            ensureDetails: async () => {},
            canSpeak: () => true,
            groupChatWriteRestricted: () => false,
            isAccessible: () => true,
            speakingMode: () => SpeakingMode.readOnly,
            get: () => ({ peer: { uid: 9 } }),
          },
        },
      ],
    });
    if (render) {
      // Keep Ionic presentation tasks from outliving the fixture and its browser mocks.
      TestBed.overrideComponent(ChatInvites, {
        remove: { imports: [IonModal, IonPopover, IonToast] },
        add: { imports: [ModalStub, PopoverStub, ToastStub] },
      });
    } else {
      // Delivery and retry tests need the component effects, but no Ionic controls.
      TestBed.overrideComponent(ChatInvites, { set: { template: '', imports: [] } });
    }
    TestBed.overrideComponent(ChatPicker, { set: { template: '' } });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  }
  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.unstubAllGlobals();
    }
  });
  async function inviteActions() {
    return (await page(false)).componentInstance;
  }
  async function page(render = true) {
    setup(render);
    if (!render) await firstValueFrom(TestBed.inject(TranslocoService).load('zh-CN'));
    const fixture = TestBed.createComponent(ChatInvites);
    fixture.componentRef.setInput('chatId', invite.chatId);
    fixture.detectChanges();
    peer
      .expect('invites.list', { groupId: '4', activeOnly: true, limit: 30 })
      .flush({ invites: [wire], nextCursor: 'cursor-1' });
    await fixture.whenStable();
    fixture.detectChanges();
    peer.expectNone('groups.list');
    return fixture;
  }
  it('shows only active invitations and preserves rows while loading the next page', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    expect(fixture.nativeElement.textContent).not.toContain('历史邀请');
    expect(fixture.nativeElement.textContent).not.toContain('刷新');
    expect(fixture.nativeElement.querySelector('h3').textContent.trim()).toBe('任何持有链接的用户');
    expect(fixture.nativeElement.querySelector('.invite-header + p').textContent.trim()).toBe('直接加入');
    expect(fixture.nativeElement.querySelectorAll('.invite-header h3 + .invite-actions ion-button')).toHaveLength(3);
    peer.expectNone('invites.list');
    const pending = component['load'](true);
    expect(component['list']().rows).toEqual([invite]);
    peer
      .expect('invites.list', { groupId: '4', activeOnly: true, limit: 30, after: 'cursor-1' })
      .error(RpcErrorCode.Unavailable);
    await pending;
    expect(component['list']().rows).toEqual([invite]);
    expect(component['list']().failedMore).toBe(true);
    const retry = component['load'](true);
    peer
      .expect('invites.list', { groupId: '4', activeOnly: true, limit: 30, after: 'cursor-1' })
      .flush({ invites: [{ ...wire, id: '2' }] });
    await retry;
    expect(component['list']().rows.map((row) => decodeId(row.id))).toEqual(['3', '2']);
  });
  it('defaults to seven days and presents the generated invite without sending it', async () => {
    const component = await inviteActions();
    component['startCreate']();
    const before = Date.now();
    const created = component['create']();
    const request = peer.expect('invites.create');
    const expires = Date.parse(request.params!['expiresAt'] as string);
    expect(expires - before).toBeGreaterThanOrEqual(7 * 86400000);
    expect(expires - before).toBeLessThan(7 * 86400000 + 1000);
    request.flush(wire);
    await created;
    expect(component['creating']()).toBe(false);
    expect(component['list']().rows[0].id).toBe(invite.id);
    peer.expectNone('invites.send');
  });
  it('creates an approval link with a question and a group membership requirement', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    const response = directInvite(component, InviteType.generic);
    component['requiresApproval'].set(true);
    component['verification'].set(component['Verification'].Question);
    expect(component['canCreate']()).toBe(false);
    const question = '你是从哪里找到这个群的？';
    component['fields'].approvalQuestion().value.set(' ' + question + ' ');
    const created = component['create']();
    const request = peer.expect('invites.create');
    expect(request.params).toMatchObject({
      inviteType: InviteType.generic,
      requiresApproval: true,
      approvalQuestion: question,
      requirement: { type: 'chatMembership', chatId: '12' },
    });
    expect(request.params?.['requiredChatId']).toBeUndefined();
    request.flush({ ...response, requiresApproval: true, approvalQuestion: question });
    await created;
    fixture.detectChanges();
    const label = fixture.nativeElement.querySelector('ion-label');
    expect(label.querySelector('h3').textContent.trim()).toBe('「条件群」的成员');
    expect(label.querySelector('.invite-header + p').textContent.trim()).toBe('回答问题并通过审核后加入');
    expect(label.querySelector('.invite-header + p + p').textContent.trim()).toBe('审核问题：' + question);
  });

  it('accepts zero as a minimum reading permission and rejects fractions', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    component['startCreate']();
    component['editorReady'].set(true);
    component['openConditions']();
    component['toggleCondition'](component['Requirement'].ReadAccess, true);
    fixture.detectChanges();
    const field: HTMLInputElement = fixture.nativeElement.querySelector('input[type="number"]');
    const edit = (value: string) => {
      field.value = value;
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    expect(component['canConfirmConditions']()).toBe(false);
    const info = field.closest('ion-item')!.querySelector('ion-button')!;
    const popover = fixture.debugElement.queryAll(By.directive(PopoverStub)).at(-1)!.componentInstance as PopoverStub;
    expect(info.disabled).toBe(true);
    edit('10');
    expect(info.disabled).toBe(false);
    peer.expectNone('invites.readAccessGroups');
    info.click();
    fixture.detectChanges();
    peer.expect('invites.readAccessGroups', { chatId: '4' }).flush({
      groups: [
        { id: 1, name: '普通会员', readAccess: 0 },
        { id: 2, name: '高级会员', readAccess: 10, chatGroupColor: '#2673DD', chatGroupColorDark: '#8CB9FF' },
        { id: 3, name: '版主', readAccess: 255 },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const groups = () => fixture.nativeElement.querySelector('.group-tags')?.textContent;
    expect(groups()).toContain('高级会员');
    const [colored, plain] = fixture.nativeElement.querySelectorAll('.group-tags span');
    expect(colored.style.getPropertyValue('--group-light')).toBe('#2673DD');
    expect(colored.style.getPropertyValue('--group-dark')).toBe('#8CB9FF');
    expect(plain.classList.contains('uncolored')).toBe(true);
    expect(groups()).toContain('版主');
    expect(groups()).not.toContain('普通会员');
    expect(component['canConfirmConditions']()).toBe(true);
    popover.open.set(false);
    fixture.detectChanges();
    expect(groups()).toBeUndefined();
    edit('11');
    expect(info.disabled).toBe(true);
    expect(component['canConfirmConditions']()).toBe(false);
    edit('5.5');
    expect(component['canConfirmConditions']()).toBe(false);
    edit('0');
    expect(info.disabled).toBe(false);
    info.click();
    fixture.detectChanges();
    expect(groups()).toContain('普通会员');
    peer.expectNone('invites.readAccessGroups');
    component['confirmConditions']();
    const created = component['create']();
    const requirement = { type: 'minimumReadAccess', minimum: 0 };
    const request = peer.expect('invites.create');
    expect(request.params?.['requirement']).toEqual(requirement);
    request.flush({ ...wire, requirement });
    await created;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('h3').textContent.trim()).toBe('论坛阅读权限 ≥ 0 的用户');
  });

  it('preserves medal selections across search and cancellation and submits any-of matching', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    component['startCreate']();
    component['editorReady'].set(true);
    component['openConditions']();
    component['toggleCondition'](component['Requirement'].Medals, true);
    fixture.detectChanges();
    expect(component['canCreate']()).toBe(false);
    peer.expect('invites.medalCatalog', { chatId: '4' }).flush({
      medals: [
        { id: 4, name: '原创作者' },
        { id: 17, name: '优秀译者' },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.medal-tags ion-button')).toHaveLength(2);
    const tag = fixture.nativeElement.querySelector('.medal-tags ion-button');
    tag.click();
    fixture.detectChanges();
    expect(tag.fill).toBe('solid');
    tag.click();
    fixture.detectChanges();
    expect(tag.fill).toBe('outline');
    tag.click();
    component['medalQuery'].set('译者');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.medal-tags ion-button').textContent).toContain('优秀译者');
    expect(component['draftMedals']().has(4)).toBe(true);
    component['confirmMedals']();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('已选 1 枚');
    expect(fixture.nativeElement.textContent).not.toContain('持有其中任意一枚');
    component['openMedalPicker']();
    expect(component['medalQuery']()).toBe('');
    fixture.detectChanges();
    component['toggleMedal'](17);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('持有其中任意一枚');
    component['medalPickerOpen'].set(false);
    expect(component['selectedMedals']()).toEqual([4]);
    component['openMedalPicker']();
    component['toggleMedal'](17);
    component['confirmMedals']();
    component['confirmConditions']();
    const created = component['create']();
    const requirement = { type: 'medals', medalIds: [4, 17] };
    const request = peer.expect('invites.create');
    expect(request.params?.['requirement']).toEqual(requirement);
    request.flush({ ...wire, requirement });
    await created;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('h3').textContent.trim()).toBe(
      '持有任意一枚论坛勋章的用户：原创作者、优秀译者',
    );
    const next = component['load'](true);
    peer.expect('invites.list').flush({
      invites: [{ ...wire, id: '2', requirement: { type: 'medals', medalIds: [17] } }],
    });
    await next;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('h3')[1].textContent.trim()).toBe('持有论坛勋章「优秀译者」的用户');
    peer.expectNone('invites.medalCatalog');
  });

  it.each(['allOf', 'anyOf'] as const)(
    'combines all three conditions using %s and preserves a cancelled edit',
    async (mode) => {
      const fixture = await page();
      const component = fixture.componentInstance;
      directInvite(component, InviteType.generic);
      component['editorReady'].set(true);
      component['openConditions']();
      component['toggleCondition'](component['Requirement'].ReadAccess, true);
      component['fields'].minimumReadAccess().value.set(5);
      component['toggleCondition'](component['Requirement'].Medals, true);
      fixture.detectChanges();
      peer.expectNone('invites.readAccessGroups');
      peer.expect('invites.medalCatalog').flush({
        medals: [
          { id: 4, name: '原创作者' },
          { id: 17, name: '优秀译者' },
        ],
      });
      await fixture.whenStable();
      expect(component['canConfirmConditions']()).toBe(false);
      if (mode === 'anyOf') component['toggleMedal'](4);
      component['toggleMedal'](17);
      component['confirmMedals']();
      expect(component['combination']()).toBe('allOf');
      if (mode === 'anyOf') component['combination'].set(component['Combination'].Any);
      component['confirmConditions']();
      component['openConditions']();
      component['toggleCondition'](component['Requirement'].Chat, false);
      component['editingConditions'].set(false);
      expect(component['canSendDirect']()).toBe(mode === 'allOf');
      component['requiresApproval'].set(true);
      const created = component['create']();
      const request = peer.expect('invites.create');
      const requirement = {
        type: mode,
        rules: [
          { type: 'chatMembership', chatId: '12' },
          { type: 'minimumReadAccess', minimum: 5 },
          { type: 'medals', medalIds: mode === 'anyOf' ? [4, 17] : [17] },
        ],
      };
      expect(request.params?.['requirement']).toEqual(requirement);
      expect(request.params?.['requiredChatId']).toBeUndefined();
      request.flush({ ...wire, requirement, requiresApproval: true, requiredChatId: mode === 'allOf' ? '12' : null });
      await created;
      fixture.detectChanges();
      const label: HTMLElement = fixture.nativeElement.querySelector('ion-label');
      expect(label.querySelector('h3')!.textContent.trim()).toBe(
        mode === 'allOf' ? '满足全部条件的用户' : '满足任一条件的用户',
      );
      expect(Array.from(label.querySelectorAll('li'), (item) => item.textContent.trim())).toEqual([
        '「条件群」的成员',
        '论坛阅读权限 ≥ 5',
        mode === 'anyOf' ? '持有任意一枚论坛勋章：原创作者、优秀译者' : '持有论坛勋章：优秀译者',
      ]);
      expect(label.querySelector('ul + p')!.textContent.trim()).toBe('管理员审核后加入');
      if (mode === 'anyOf') {
        await component['startShare'](component['list']().rows[0]);
        expect(component['picker']()).toBe(component['Picker'].Destination);
      }
    },
  );

  function directInvite(component: ChatInvites, type: InviteType.generic | InviteType.targeted) {
    component['startCreate']();
    if (type === InviteType.targeted) {
      void component['change'](type);
      component['target'].set({ uid: 9, username: '小张', gender: 0 });
    } else {
      component['openConditions']();
      component['requiredGroup'].set({
        chatId: encodeId('12'),
        name: '条件群',
        kind: GroupKind.group,
        avatar: {},
        time: 0,
      });
      component['toggleCondition'](component['Requirement'].Chat, true);
      component['confirmConditions']();
    }
    return {
      ...wire,
      id: '30',
      inviteType: type,
      targetUid: type === InviteType.targeted ? 9 : undefined,
      requirement: type === InviteType.generic ? { type: 'chatMembership', chatId: '12' } : undefined,
      requiredChatId: type === InviteType.generic ? '12' : undefined,
    };
  }
  it('keeps the invitation form usable while disabling direct send to the required group', async () => {
    const fixture = await page();
    const store = TestBed.inject(ChatStore);
    vi.spyOn(store, 'groupChatWriteRestricted').mockImplementation((_id, kind) => kind === GroupKind.group);
    const component = fixture.componentInstance;
    directInvite(component, InviteType.generic);
    fixture.detectChanges();

    const buttons = fixture.nativeElement.querySelectorAll('.create-actions ion-button');
    expect(buttons[0].disabled).toBe(false);
    expect(buttons[1].disabled).toBe(true);
    await component['create'](true);
    peer.expectNone('invites.create');
    peer.expectNone('invites.send');
  });

  it.each([InviteType.targeted, InviteType.generic] as const)(
    'creates a %s invite once and sends it to the selected recipient after confirmation',
    async (type) => {
      const component = await inviteActions();
      const result = directInvite(component, type);
      const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
      const details = vi.spyOn(TestBed.inject(ChatStore), 'ensureDetails');
      const sending = component['create'](true);
      expect(component['canCreate']()).toBe(false);
      await component['create'](true);
      expect(alerts).not.toHaveBeenCalled();
      peer.expectNone('invites.send');
      peer.expectNone('invites.create');
      if (type === InviteType.targeted)
        (await peer.expectAsync('friends.getRelationship', { uid: 9 })).flush({
          isFriend: true,
          canDm: true,
          dmChatId: '11',
        });
      (await peer.expectAsync('invites.create')).flush(result);
      const request = await peer.expectAsync('invites.send');
      expect(alerts).toHaveBeenCalledOnce();
      expect(request.params).toMatchObject({
        sourceChatId: '4',
        inviteId: '30',
        destinationChatId: type === InviteType.targeted ? '11' : '12',
      });
      request.flush({ invite: result });
      await sending;
      expect(component['creating']()).toBe(false);
      expect(component['list']().rows.some((row) => row.id === encodeId('30'))).toBe(true);
      expect(component['notice']()).toBe(
        type === InviteType.targeted ? '邀请已发送到「小张」' : '邀请已发送到「条件群」',
      );
      if (type === InviteType.targeted) expect(details).not.toHaveBeenCalled();
      else expect(details).toHaveBeenCalledExactlyOnceWith(encodeId('12'));
      peer.expectNone('invites.create');
    },
  );
  it('preserves the generated invite after sending fails and retries only the send', async () => {
    const component = await inviteActions();
    const result = directInvite(component, InviteType.generic);
    const sending = component['create'](true);
    (await peer.expectAsync('invites.create')).flush(result);
    const request = await peer.expectAsync('invites.send');
    request.error(RpcErrorCode.Unavailable);
    await sending;
    const created = component['list']().rows.find((row) => row.id === encodeId('30'))!;
    expect(created.requiredChatName).toBe('条件群');
    expect(component['creating']()).toBe(false);
    expect(component['notice']()).toBeUndefined();
    const retry = component['startShare'](created);
    const retried = await peer.expectAsync('invites.send');
    expect(retried.params).toEqual(request.params);
    retried.flush({ invite: result });
    await retry;
    peer.expectNone('invites.create');
  });
  it('keeps creation inputs and never starts sending when generation fails', async () => {
    const component = await inviteActions();
    directInvite(component, InviteType.targeted);
    const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
    const sending = component['create'](true);
    peer.expect('friends.getRelationship', { uid: 9 }).flush({ canDm: true, dmChatId: '11' });
    (await peer.expectAsync('invites.create')).error(RpcErrorCode.Unavailable);
    await sending;
    expect(component['creating']()).toBe(true);
    expect(component['target']()?.uid).toBe(9);
    expect(component['operationError']()).toBe('chats.invites.createFailed');
    expect(alerts).toHaveBeenCalledOnce();
    peer.expectNone('invites.send');
  });
  it.each([true, false])('cancelling confirmation stops targeted delivery (creating: %s)', async (creating) => {
    const component = await inviteActions();
    if (creating) directInvite(component, InviteType.targeted);
    vi.spyOn(TestBed.inject(AlertController), 'create').mockResolvedValue({
      present: async () => {},
      dismiss: async () => {},
      onDidDismiss: async () => ({ role: 'cancel' }),
    } as unknown as HTMLIonAlertElement);
    const sending = creating
      ? component['create'](true)
      : component['startShare']({ ...invite, inviteType: InviteType.targeted, targetUid: 9 });
    peer.expect('friends.getRelationship', { uid: 9 }).flush({ canDm: true, dmChatId: '11' });
    await sending;
    expect(component['list']().rows).toEqual([invite]);
    expect(component['creating']()).toBe(creating);
    if (!creating) expect(component['picker']()).toBeUndefined();
    peer.expectNone('invites.create');
    peer.expectNone('friends.getRelationship');
    peer.expectNone('invites.send');
  });
  it.each([true, false])('checks group permissions before confirmation (creating: %s)', async (creating) => {
    const component = await inviteActions();
    if (creating) directInvite(component, InviteType.generic);
    const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
    let checked!: () => void;
    vi.spyOn(TestBed.inject(ChatStore), 'ensureDetails').mockReturnValue(
      new Promise<void>((resolve) => (checked = resolve)),
    );
    vi.spyOn(TestBed.inject(ChatStore), 'canSpeak').mockReturnValue(false);
    const sending = creating
      ? component['create'](true)
      : component['startShare']({
          ...invite,
          requirement: { type: 'chatMembership', chatId: encodeId('12') },
          requiredChatId: encodeId('12'),
        });
    expect(component['busy']()).toBe(true);
    expect(alerts).not.toHaveBeenCalled();
    checked();
    await sending;
    expect(alerts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        header: '无法发送邀请',
        message: '当前禁止发言，无法发送或编辑消息。',
        buttons: [expect.objectContaining({ role: 'cancel' })],
      }),
    );
    expect(component['notice']()).toBeUndefined();
    expect(component['busy']()).toBe(false);
    if (creating) expect(component['creating']()).toBe(true);
    peer.expectNone('invites.create');
    peer.expectNone('invites.send');
  });
  it.each([
    { creating: true, relationship: { canDm: false }, message: '尚无可用私聊' },
    { creating: false, relationship: { isFriend: false }, message: '尚无可用私聊' },
    { creating: true, relationship: { canDm: false, dmChatId: '11', blocking: true }, message: '你已将对方拉黑' },
    { creating: false, relationship: { canDm: false, dmChatId: '11', blockedBy: true }, message: '对方暂时无法接收' },
    { creating: false, relationship: { canDm: false, dmChatId: '11' }, message: '你们已不是好友' },
  ])(
    'shows only an explanation for an unavailable private recipient: $message (creating: $creating)',
    async ({ creating, relationship, message }) => {
      const component = await inviteActions();
      if (creating) directInvite(component, InviteType.targeted);
      const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
      const sending = creating
        ? component['create'](true)
        : component['startShare']({
            ...invite,
            inviteType: InviteType.targeted,
            targetUid: 9,
          });
      expect(alerts).not.toHaveBeenCalled();
      peer.expect('friends.getRelationship', { uid: 9 }).flush(relationship);
      await sending;
      expect(alerts).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          header: '无法发送邀请',
          message: expect.stringContaining(message),
          buttons: [expect.objectContaining({ role: 'cancel' })],
        }),
      );
      expect(component['notice']()).toBeUndefined();
      expect(component['busy']()).toBe(false);
      peer.expectNone('invites.create');
      peer.expectNone('invites.send');
    },
  );
  it('checks private recipients selected in the generic invite picker', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
    await component['startShare'](invite);
    fixture.detectChanges();
    const picker = fixture.debugElement.query(By.directive(ChatPicker)).componentInstance as ChatPicker;
    expect(picker.backButton()).toBe(false);
    const sending = component['chooseChat'](
      { chatId: encodeId('11'), name: '好友', kind: GroupKind.dm, avatar: {}, time: 0 },
      () => true,
    );
    peer.expect('friends.getRelationship', { uid: 9 }).flush({ canDm: false, dmChatId: '11', blocking: true });
    expect(await sending).toBe(false);
    expect(alerts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ header: '无法发送邀请' }));
    expect(component['picker']()).toBe(component['Picker'].Destination);
    peer.expectNone('invites.send');
  });
  it('explains a failed permissions check without claiming permission was denied', async () => {
    const component = await inviteActions();
    const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
    const sending = component['startShare']({ ...invite, inviteType: InviteType.targeted, targetUid: 9 });
    peer.expect('friends.getRelationship').error(RpcErrorCode.Unavailable);
    await sending;
    expect(alerts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        header: '无法发送邀请',
        message: '暂时无法检查发送权限，请稍后重试。',
      }),
    );
    expect(component['notice']()).toBeUndefined();
    peer.expectNone('invites.send');
  });
  it('rechecks a group restriction changed while confirmation was open', async () => {
    const component = await inviteActions();
    const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
    alerts.mockResolvedValueOnce({
      present: async () => {},
      dismiss: async () => {},
      onDidDismiss: async () => {
        vi.spyOn(TestBed.inject(ChatStore), 'canSpeak').mockReturnValue(false);
        return { role: 'confirm' };
      },
    } as unknown as HTMLIonAlertElement);
    await component['startShare']({
      ...invite,
      requirement: { type: 'chatMembership', chatId: encodeId('12') },
      requiredChatId: encodeId('12'),
    });
    expect(alerts).toHaveBeenLastCalledWith(expect.objectContaining({ header: '无法发送邀请' }));
    expect(alerts).toHaveBeenCalledTimes(2);
    peer.expectNone('invites.send');
  });
  it('discards a delayed permission check after switching chats', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    directInvite(component, InviteType.targeted);
    const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
    const sending = component['create'](true);
    const request = peer.expect('friends.getRelationship');
    fixture.componentRef.setInput('chatId', encodeId('5'));
    fixture.detectChanges();
    peer.expect('invites.list').flush({ invites: [] });
    request.flush({ canDm: true, dmChatId: '11' });
    await sending;
    expect(alerts).not.toHaveBeenCalled();
    peer.expectNone('invites.create');
    peer.expectNone('invites.send');
  });
  it('does not start sending a newly generated invite after switching chats', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    const result = directInvite(component, InviteType.targeted);
    const alerts = vi.spyOn(TestBed.inject(AlertController), 'create');
    const sending = component['create'](true);
    peer.expect('friends.getRelationship', { uid: 9 }).flush({ canDm: true, dmChatId: '11' });
    const request = await peer.expectAsync('invites.create');
    fixture.componentRef.setInput('chatId', encodeId('5'));
    fixture.detectChanges();
    peer.expect('invites.list').flush({ invites: [] });
    request.flush(result);
    await sending;
    expect(component['list']().rows).toEqual([]);
    expect(alerts).toHaveBeenCalledOnce();
    peer.expectNone('friends.getRelationship');
    peer.expectNone('invites.send');
  });
  it('rejects missing or past custom expiry and preserves creation input on failure', async () => {
    const component = await inviteActions();
    component['startCreate']();
    component['changeExpiry']('custom');
    for (const expiry of ['', 'invalid', '2000-01-01T12:00']) {
      component['fields'].expiry().value.set(expiry);
      await component['create']();
    }
    peer.expectNone('invites.create');
    const expiry = '2099-01-01T12:00';
    component['fields'].expiry().value.set(expiry);
    const failed = component['create']();
    peer.expect('invites.create').error(RpcErrorCode.Unavailable);
    await failed;
    expect(component['values']().expiry).toBe(expiry);
    expect(component['operationError']()).toBe('chats.invites.createFailed');
    expect(component['creating']()).toBe(true);
  });
  it('retains the selected invite and destination on send failure and reuses the send id on retry', async () => {
    const component = await inviteActions();
    component['startShare'](invite);
    component['selectDestination']({
      chatId: encodeId('10'),
      name: '摄影交流',
      kind: GroupKind.group,
      avatar: {},
      time: 0,
    });
    const failed = component['chooseChat'](component['destination']()!, () => true);
    const request = await peer.expectAsync('invites.send');
    expect(request.params).toMatchObject({ sourceChatId: '4', inviteId: '3', destinationChatId: '10' });
    request.error(RpcErrorCode.Unavailable);
    await failed;
    expect(component['notice']()).toBeUndefined();
    expect(component['selected']()).toBe(invite);
    expect(component['destination']()?.name).toBe('摄影交流');
    await component['startShare'](invite);
    const retry = component['chooseChat'](component['destination']()!, () => true);
    const retried = await peer.expectAsync('invites.send');
    expect(retried.params).toEqual(request.params);
    retried.flush({ invite: wire });
    await retry;
    expect(component['notice']()).toBe('邀请已发送到「摄影交流」');
    expect(component['creating']()).toBe(false);
    peer.expectNone('invites.create');
  });
  it('selects a private destination without sending until confirmation or loading group details', async () => {
    const component = await inviteActions();
    const details = vi.spyOn(TestBed.inject(ChatStore), 'ensureDetails');
    const destination = { chatId: encodeId('11'), name: '好友', kind: GroupKind.dm, avatar: {}, time: 0 };
    component['startShare'](invite);
    const pending = component['chooseChat'](destination, () => true);
    expect(component['destination']()).toEqual(destination);
    peer.expectNone('invites.send');
    peer.expect('friends.getRelationship', { uid: 9 }).flush({ canDm: true, dmChatId: '11' });
    (await peer.expectAsync('invites.send', (params) => params['destinationChatId'] === '11')).flush({ invite: wire });
    await pending;
    expect(details).not.toHaveBeenCalled();
    expect(component['notice']()).toBe('邀请已发送到「好友」');
  });
  it('keeps the membership condition separate from the selected sending destination', async () => {
    const component = await inviteActions();
    component['startCreate']();
    component['toggleCondition'](component['Requirement'].Chat, true);
    const condition = { chatId: encodeId('12'), name: '条件群', kind: GroupKind.group, avatar: {}, time: 0 };
    component['picker'].set(component['Picker'].GroupCondition);
    await component['chooseChat'](condition, () => true);
    component['startShare'](invite);
    const destination = { ...condition, chatId: encodeId('13'), name: '目的群' };
    vi.spyOn(TestBed.inject(AlertController), 'create').mockResolvedValue({
      present: async () => {},
      dismiss: async () => {},
      onDidDismiss: async () => ({ role: 'cancel' }),
    } as unknown as HTMLIonAlertElement);
    expect(await component['chooseChat'](destination, () => true)).toBe(false);
    expect(component['requiredGroup']()).toBe(condition);
    expect(component['destination']()).toBe(destination);
    peer.expectNone('invites.send');
  });
  it('does not send when the picker target becomes unavailable during confirmation', async () => {
    const component = await inviteActions();
    let confirm!: (value: { role: string }) => void;
    const dismissed = new Promise<{ role: string }>((resolve) => (confirm = resolve));
    vi.spyOn(TestBed.inject(AlertController), 'create').mockResolvedValue({
      present: async () => {},
      dismiss: async () => {},
      onDidDismiss: () => dismissed,
    } as unknown as HTMLIonAlertElement);
    await component['startShare'](invite);
    let available = true;
    const sending = component['chooseChat'](
      { chatId: encodeId('10'), kind: GroupKind.group, avatar: {}, time: 0 },
      () => available,
    );
    await Promise.resolve();
    available = false;
    confirm({ role: 'confirm' });
    expect(await sending).toBe(false);
    peer.expectNone('invites.send');
  });
  it('confirms membership invitations and sends straight to the required group', async () => {
    const component = await inviteActions();
    const sending = component['startShare']({
      ...invite,
      requirement: { type: 'chatMembership', chatId: encodeId('12') },
      requiredChatId: encodeId('12'),
      requiredChatName: '条件群',
    });
    (await peer.expectAsync('invites.send', (params) => params['destinationChatId'] === '12')).flush({ invite: wire });
    await sending;
    expect(component['picker']()).toBeUndefined();
    expect(component['creating']()).toBe(false);
    expect(component['notice']()).toBe('邀请已发送到「条件群」');
  });
  it('checks the specified user private chat before confirmation', async () => {
    const component = await inviteActions();
    const sending = component['startShare']({
      ...invite,
      inviteType: InviteType.targeted,
      targetUid: 9,
      targetName: '小张',
    });
    (await peer.expectAsync('friends.getRelationship', { uid: 9 })).flush({
      isFriend: true,
      canDm: true,
      dmChatId: '11',
    });
    (await peer.expectAsync('invites.send', (params) => params['destinationChatId'] === '11')).flush({ invite: wire });
    await sending;
    expect(component['picker']()).toBeUndefined();
    expect(component['notice']()).toBe('邀请已发送到「小张」');
  });
  it('ignores direct sending confirmation after changing chats', async () => {
    const fixture = await page();
    let confirm!: (result: { role: string }) => void;
    const dismissed = new Promise<{ role: string }>((resolve) => (confirm = resolve));
    vi.spyOn(TestBed.inject(AlertController), 'create').mockResolvedValue({
      present: async () => {},
      dismiss: async () => {},
      onDidDismiss: () => dismissed,
    } as unknown as HTMLIonAlertElement);
    const sending = fixture.componentInstance['startShare']({
      ...invite,
      inviteType: InviteType.targeted,
      targetUid: 9,
    });
    peer.expect('friends.getRelationship', { uid: 9 }).flush({ canDm: true, dmChatId: '11' });
    await Promise.resolve();
    fixture.componentRef.setInput('chatId', encodeId('5'));
    fixture.detectChanges();
    peer.expect('invites.list').flush({ invites: [] });
    confirm({ role: 'confirm' });
    await sending;
    peer.expectNone('friends.getRelationship');
    peer.expectNone('invites.send');
  });
  it('removes a revoked invitation without requesting history', async () => {
    const component = await inviteActions();
    const pending = component['revoke'](invite);
    (await peer.expectAsync('invites.delete', { inviteId: '3' })).flush(null);
    await pending;
    expect(component['list']().rows).toEqual([]);
    peer.expectNone('invites.list');
  });
  it('creates permanent invitations without an expiration and limits targeted invitations to the selected user', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    component['startCreate']();
    component['changeExpiry']('never');
    component['change'](InviteType.targeted);
    await component['create']();
    peer.expectNone('invites.create');
    expect(component['picker']()).toBe(component['Picker'].User);
    fixture.detectChanges();
    const modal = fixture.debugElement.query(By.directive(ModalStub)).componentInstance as ModalStub;
    expect(modal.isOpen()).toBe(true);
    expect(fixture.debugElement.query(By.directive(ChatPicker))).toBeNull();
    modal.didPresent.emit();
    fixture.detectChanges();
    const picker = fixture.debugElement.query(By.directive(ChatPicker)).componentInstance as ChatPicker;
    expect(picker.scope()).toBe(ChatPickerScope.Users);
    picker.userSelected.emit({ uid: 9, username: '小张', gender: 0 });
    picker.closed.emit();
    expect(component['target']()?.uid).toBe(9);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('小张');
    const created = component['create']();
    const request = peer.expect('invites.create');
    expect(request.params).toEqual({ chatId: '4', inviteType: 'targeted', targetUid: 9 });
    request.flush({ ...wire, inviteType: 'targeted', targetUid: 9 });
    await created;
    expect(component['list']().rows[0].targetName).toBe('小张');
    fixture.detectChanges();
    expect(modal.isOpen()).toBe(false);
  });
  it('confirms cancel and browser back, then clears the dismissed invitation form', async () => {
    const fixture = await page();
    const component = fixture.componentInstance;
    component['startCreate']();
    component['expiry'].set(component['Expiry'].Never);
    const confirm = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
    expect(await component['canDismiss']()).toBe(false);
    expect(component['creating']()).toBe(true);
    expect(await component['canDismiss'](undefined, 'back')).toBe(false);
    expect(component['expiry']()).toBe(component['Expiry'].Never);
    confirm.mockResolvedValue(true);
    expect(await component['canDismiss']()).toBe(true);
    component['resetCreate']();
    expect(component['creating']()).toBe(false);
    expect(component['expiry']()).toBe(component['Expiry'].Week);
    expect(component['type']()).toBe(InviteType.generic);
    expect(component['values']()).toEqual({ expiry: '', approvalQuestion: '', minimumReadAccess: null });
    peer.expectNone('invites.create');
  });

  it.each([InviteType.targeted, InviteType.generic] as const)(
    'opens the %s picker immediately and returns to the same form on cancel',
    async (type) => {
      const fixture = await page();
      const component = fixture.componentInstance;
      component['startCreate']();
      component['changeExpiry']('never');
      fixture.detectChanges();
      const modal = fixture.debugElement.query(By.directive(ModalStub)).componentInstance as ModalStub;
      modal.didPresent.emit();
      if (type === InviteType.targeted) await component['change'](type);
      else {
        component['openConditions']();
        component['toggleCondition'](component['Requirement'].Chat, true);
      }
      fixture.detectChanges();
      if (type === InviteType.generic) peer.expect('groups.list').flush({ groups: [] });
      const picker = fixture.debugElement.query(By.directive(ChatPicker)).componentInstance as ChatPicker;
      expect(picker.backButton()).toBe(true);
      expect(picker.scope()).toBe(type === InviteType.targeted ? ChatPickerScope.Users : ChatPickerScope.JoinedGroups);
      if (type === InviteType.targeted) picker.userSelected.emit({ uid: 9, username: '用户A', gender: 0 });
      else
        await component['chooseChat'](
          { chatId: encodeId('12'), name: '群聊A', kind: GroupKind.group, avatar: { title: '群聊A' }, time: 0 },
          () => true,
        );
      picker.closed.emit();
      fixture.detectChanges();
      expect(component['type']()).toBe(type);
      expect(fixture.nativeElement.textContent).toContain(type === InviteType.targeted ? '用户A' : '群聊A');
      component['picker'].set(
        type === InviteType.targeted ? component['Picker'].User : component['Picker'].GroupCondition,
      );
      fixture.detectChanges();
      if (type === InviteType.generic) peer.expect('groups.list').flush({ groups: [] });
      const reopened = fixture.debugElement.query(By.directive(ChatPicker)).componentInstance as ChatPicker;
      expect(reopened.backButton()).toBe(true);
      reopened.closed.emit();
      fixture.detectChanges();
      expect(modal.isOpen()).toBe(true);
      expect(component['expiry']()).toBe(component['Expiry'].Never);
      expect(component['type']()).toBe(type);
      if (type === InviteType.generic) component['confirmConditions']();
      expect(component['target']()?.username ?? component['requiredGroup']()?.name).toBe(
        type === InviteType.targeted ? '用户A' : '群聊A',
      );
      expect(component['canCreate']()).toBe(true);
      peer.expectNone('invites.create');
    },
  );
  it('ignores a list response after switching chats', async () => {
    setup(false);
    const fixture = TestBed.createComponent(ChatInvites);
    fixture.componentRef.setInput('chatId', invite.chatId);
    fixture.detectChanges();
    const old = peer.expect('invites.list');
    fixture.componentRef.setInput('chatId', encodeId('5'));
    fixture.detectChanges();
    peer.expect('invites.list', { groupId: '5', activeOnly: true, limit: 30 }).flush({ invites: [] });
    old.flush({ invites: [wire] });
    await fixture.whenStable();
    expect(fixture.componentInstance['list']().rows).toEqual([]);
  });
  it('keeps group selection requests and retries local to their picker', async () => {
    setup();
    const fixture = TestBed.createComponent(ChatPicker);
    fixture.componentRef.setInput('scope', ChatPickerScope.JoinedGroups);
    fixture.componentRef.setInput('title', '选择群聊');
    fixture.componentRef.setInput('choose', () => true);
    fixture.componentRef.setInput('excludedId', invite.chatId);
    fixture.detectChanges();
    peer.expect('groups.list').error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    expect(fixture.componentInstance['groupsError']()).toBe(true);
    const retry = fixture.componentInstance['loadGroups']();
    peer.expect('groups.list').flush({
      groups: [
        { id: '4', name: 'Current' },
        { id: '10', name: 'Other' },
      ],
    });
    await retry;
    expect(fixture.componentInstance['targets']().map((group) => group.name)).toEqual(['Other']);
    peer.expectNone('invites.list');
  });
});
