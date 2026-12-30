import { Location } from '@angular/common';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { IonActionSheet, IonPopover, IonRouterOutlet, NavController } from '@ionic/angular';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { GroupKind, ServerWsMessageType, type ServerWsMessage } from '../../../generated/models';
import { RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testChat, testMessage, wireChat } from '../../api/testing';
import { ChatStore } from '../../chats/chat-store';
import { MessageNavigation } from '../conversation-navigation';
import { ConversationPage } from './conversation.page';
import { setupConversationPage } from './page.testing';

describe('ConversationPage header', () => {
  const { current, enterThread, settleMetadata } = setupConversationPage();
  let component: ConversationPage;
  let fixture: ComponentFixture<ConversationPage>;
  let peer: RpcTestPeer;
  let events: Subject<ServerWsMessage>;

  beforeEach(() => {
    ({ component, fixture, peer, events } = current());
  });

  async function openThread() {
    await enterThread();
    await settleMetadata();
  }

  it('keeps one subtitle line for the parent chat and connection status in a thread', async () => {
    await openThread();
    const { realtime } = current();
    const heading: HTMLElement = fixture.nativeElement.querySelector('.conversation-heading');
    const subtitle = heading.querySelector('.conversation-subtitle')!;
    expect(heading.querySelector('.conversation-name')!.textContent.trim()).toBe(testMessage.message);
    expect(heading.querySelector('app-group-presence, app-user-presence')).toBeNull();
    expect(subtitle.textContent.trim()).toBe(testChat.name);

    realtime.connected.set(false);
    fixture.detectChanges();
    expect(heading.querySelector('.connection-status')).toBe(subtitle);
    expect(subtitle.textContent.trim()).toBe('正在重新连接…');

    TestBed.inject(ChatStore).remember([{ ...testChat, name: '新的群名称' }]);
    realtime.connected.set(true);
    fixture.detectChanges();
    expect(heading.querySelector('.conversation-subtitle')).toBe(subtitle);
    expect(subtitle.textContent.trim()).toBe('新的群名称');
  });

  it('offers search without parent-chat navigation in a regular conversation', () => {
    expect(fixture.nativeElement.querySelector('.parent-chat-button')).toBeNull();
    const button = [...fixture.nativeElement.querySelectorAll('ion-header ion-button')].find(
      (element) => element.querySelector('ion-icon')?.icon === component['header'].toolbarIcons.searchOutline,
    );
    expect(button).toBeDefined();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'search']);
  });

  it('offers topic forwarding only while the topic holds at most 100 messages', async () => {
    await openThread();
    const forwardButton = () =>
      [...fixture.nativeElement.querySelectorAll('ion-header ion-button')].find(
        (element: HTMLElement) =>
          element.querySelector('ion-icon')?.icon === component['header'].toolbarIcons.forwardOutline,
      );
    const update = (replyCount: number) =>
      events.next({
        type: ServerWsMessageType.threadUpdate,
        payload: {
          chatId: testChat.id,
          threadRootId: encodeId('100'),
          replyCount,
          lastReplyAt: '2026-10-22T00:00:00Z',
        },
      });
    update(99);
    fixture.detectChanges();
    expect(forwardButton()).toBeDefined();
    forwardButton()!.click();
    expect(component['thread'].topicForwardOpen()).toBe(true);
    component['thread'].topicForwardOpen.set(false);
    update(100);
    fixture.detectChanges();
    expect(forwardButton()).toBeUndefined();
    const resize = mockToolbar();
    expect(resize(280)).toEqual(['parent-chat-button', 'overflow-action']);
    const popover: HTMLElement = fixture.nativeElement.querySelector(':scope > ion-popover');
    popover.dispatchEvent(new CustomEvent('ionMount'));
    const header = component['header'];
    expect(toolbarMenuIcons(popover)).toEqual([
      component['thread'].threadAction()!.icon,
      header.toolbarIcons.searchOutline,
      header.infoIcon,
    ]);
  });

  it('goes back through real history from the mobile header', () => {
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const button = fixture.nativeElement.querySelector(
      ':scope > ion-header ion-buttons[slot="start"] ion-button',
    ) as HTMLElement;
    button.click();
    expect(back).toHaveBeenCalledOnce();
  });

  it('returns to common groups even when Ionic reused its first page', () => {
    vi.mocked(TestBed.inject(IonRouterOutlet).canGoBack).mockReturnValue(false);
    component['panels'].state.set({ fromCommonGroups: true });
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    component['back']();
    expect(back).toHaveBeenCalledOnce();
  });

  it('returns a directly opened conversation to the list without leaving the app', () => {
    vi.mocked(TestBed.inject(IonRouterOutlet).canGoBack).mockReturnValue(false);
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateBack').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector(
      ':scope > ion-header ion-buttons[slot="start"] ion-button',
    ) as HTMLElement;
    button.click();
    expect(back).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/chats'], { replaceUrl: true });
  });

  it('returns a directly opened thread to its parent conversation', async () => {
    await openThread();
    vi.mocked(TestBed.inject(IonRouterOutlet).canGoBack).mockReturnValue(false);
    const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => {});
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateBack').mockResolvedValue(true);
    component['back']();
    expect(back).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], { replaceUrl: true });
  });

  it('opens the parent chat at the message quoted by the thread root', async () => {
    await openThread();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const quoted = { ...testMessage, id: encodeId('99'), mentions: [] };
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...component['conversation'].items()[0], replyToMessage: quoted },
    });
    fixture.detectChanges();
    fixture.nativeElement.querySelector('[data-message-id="100"] button.reply-preview').click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(testChat.id, undefined, quoted.id),
    });
    peer.expectNone('messages.list');
  });

  it('stays in the thread when a reply quotes the root', async () => {
    await openThread();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const [root, reply] = component['conversation'].items();
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...reply, replyToMessage: { ...root, mentions: [] } },
    });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    element.querySelector<HTMLElement>('[data-message-id="100"]')!.animate = vi.fn();
    element.querySelector<HTMLButtonElement>('[data-message-id="101"] button.reply-preview')!.click();
    await fixture.whenStable();
    expect(navigate).not.toHaveBeenCalled();
    expect(component['positioning'].returnMessageIds()).toEqual([reply.id]);
  });

  it('keeps the parent chat on the right when the toolbar collapses and opens the root message', async () => {
    await openThread();
    const resize = mockToolbar();
    const navigate = vi.spyOn(TestBed.inject(NavController), 'navigateForward').mockResolvedValue(true);
    const button = fixture.nativeElement.querySelector('.toolbar-actions .parent-chat-button') as HTMLElement;
    expect(button.querySelector('app-parent-chat-icon')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('ion-buttons[slot="start"] .parent-chat-button')).toBeNull();
    expect(resize(180)).toEqual(['parent-chat-button', 'overflow-action']);
    expect(fixture.nativeElement.querySelector('.toolbar-actions .parent-chat-button')).toBe(button);
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(testChat.id, undefined, encodeId('100')),
    });
  });

  function toolbarMenuIcons(popover: HTMLElement) {
    return Array.from(popover.querySelectorAll('ion-icon'), (icon) => icon.icon);
  }

  function mockToolbar(headingWidth = 200) {
    const title: HTMLElement = fixture.nativeElement.querySelector('.conversation-title');
    const actions: HTMLElement = fixture.nativeElement.querySelector('.toolbar-actions');
    const buttons = () => Array.from(actions.querySelectorAll<HTMLElement>('ion-button'));
    const visible = () => buttons().filter((button) => !button.classList.contains('collapsed-action'));
    const renderedWidth = () => visible().reduce((total, button) => total + button.offsetWidth, 0);
    let width = 0;
    Object.defineProperty(actions, 'offsetWidth', { get: renderedWidth });
    Object.defineProperty(title, 'clientWidth', { get: () => Math.max(0, width - renderedWidth()) });
    Object.defineProperty(title.firstElementChild, 'offsetWidth', { value: 32 });
    title.style.columnGap = '8px';
    const range = document.createRange();
    Object.defineProperty(range, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, headingWidth, 20) });
    vi.spyOn(document, 'createRange').mockReturnValue(range);
    return (newWidth: number) => {
      width = newWidth;
      for (const button of buttons()) {
        const size = button.classList.contains('overflow-action') ? 32 : 44;
        Object.defineProperty(button, 'offsetWidth', { value: size, configurable: true });
        button.style.margin = '0';
      }
      component['header']['measureToolbar']();
      fixture.detectChanges();
      return visible().map((button) => button.classList[0]);
    };
  }

  it.each([GroupKind.group, GroupKind.dm])(
    'keeps mute visible and moves only hidden %s buttons to the menu',
    (kind) => {
      TestBed.inject(ChatStore).remember([{ ...testChat, kind }]);
      fixture.detectChanges();
      if (kind === GroupKind.dm) peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
      const resize = mockToolbar();
      const present = vi.spyOn(IonPopover.prototype, 'present').mockResolvedValue();
      const dismiss = vi.spyOn(IonPopover.prototype, 'dismiss').mockResolvedValue(true);
      expect(resize(372)).toEqual(['mute-action', 'search-action', 'info-action']);
      expect(resize(365)).toEqual(['mute-action', 'search-action', 'overflow-action']);
      fixture.nativeElement.querySelector('.toolbar-actions .overflow-action').click();
      expect(present).toHaveBeenCalledOnce();
      const popover: HTMLElement = fixture.nativeElement.querySelector(':scope > ion-popover');
      popover.dispatchEvent(new CustomEvent('ionMount'));
      fixture.detectChanges();
      const header = component['header'];
      expect(toolbarMenuIcons(popover)).toEqual([header.infoIcon]);
      expect(resize(260)).toEqual(['mute-action', 'overflow-action']);
      expect(toolbarMenuIcons(popover)).toEqual([header.toolbarIcons.searchOutline, header.infoIcon]);
      expect(dismiss).not.toHaveBeenCalled();
      expect(resize(400)).toEqual(['mute-action', 'search-action', 'info-action']);
      expect(dismiss).toHaveBeenCalledOnce();
    },
  );

  it('gives full group counts priority and progressively collapses and restores actions', () => {
    const resize = mockToolbar();
    const counts = document.createElement('span');
    counts.className = 'group-counts';
    counts.style.columnGap = '8px';
    counts.innerHTML = '<span></span><span></span>';
    fixture.nativeElement.querySelector('app-group-presence').append(counts);
    let memberWidth = 0;
    Object.defineProperty(counts.children[0], 'scrollWidth', { get: () => memberWidth });
    Object.defineProperty(counts.children[1], 'scrollWidth', { value: 80 });
    for (const [natural, visible] of [
      [240, 3],
      [270, 2],
      [300, 1],
      [380, 1],
      [300, 1],
      [240, 3],
    ]) {
      memberWidth = natural - 88;
      const expected = ['mute-action', 'search-action', 'info-action'].slice(0, visible);
      if (visible < 3) expected.push('overflow-action');
      expect(resize(440)).toEqual(expected);
      expect(resize(440)).toEqual(expected);
    }
    counts.lastElementChild!.remove();
    memberWidth = 200;
    expect(resize(372)).toEqual(['mute-action', 'search-action', 'info-action']);
  });

  it('keeps mute and the sidebar toggle when search no longer fits on desktop', () => {
    component['header'].largeScreen.set(true);
    fixture.detectChanges();
    const resize = mockToolbar();
    expect(resize(372)).toEqual(['mute-action', 'search-action', 'info-action']);
    expect(resize(371)).toEqual(['mute-action', 'info-action']);
    expect(resize(200)).toEqual(['mute-action', 'info-action']);
    component['header'].largeScreen.set(false);
    fixture.detectChanges();
    expect(resize(200)).toEqual(['mute-action', 'overflow-action']);
  });

  it('hides desktop topic shortcuts from right to left while keeping the sidebar toggle last', async () => {
    await openThread();
    current().subscriptions.set(new Map([[encodeId('100'), { subscribed: true, archived: false, muted: false }]]));
    component['header'].largeScreen.set(true);
    fixture.detectChanges();
    const resize = mockToolbar(1000);
    const fixed = ['parent-chat-button', 'mute-action'];
    const shortcuts = ['thread-action', 'search-action', 'forward-action'];
    // 320 for the heading, 40 for the avatar and gap, 132 for three fixed buttons.
    for (const count of [3, 2, 1, 0, 1, 2, 3]) {
      expect(resize(492 + count * 44)).toEqual([...fixed, ...shortcuts.slice(0, count), 'info-action']);
    }
    expect(resize(300)).toEqual([...fixed, 'info-action']);
  });

  it('folds topic actions from the right, preserving parent chat and any available mute action', async () => {
    await openThread();
    const resize = mockToolbar();
    const parent = 'parent-chat-button';
    const more = 'overflow-action';
    const actions = ['thread-action', 'search-action', 'forward-action', 'info-action'];
    expect(resize(520)).toEqual([parent, ...actions]);
    const subscribe = (archived: boolean) => {
      current().subscriptions.set(new Map([[encodeId('100'), { subscribed: true, archived, muted: archived }]]));
      fixture.detectChanges();
    };
    subscribe(false);
    const fixed = [parent, 'mute-action'];
    expect(resize(504)).toEqual([...fixed, ...actions]);
    const popover: HTMLElement = fixture.nativeElement.querySelector(':scope > ion-popover');
    popover.dispatchEvent(new CustomEvent('ionMount'));
    const header = component['header'];
    const icons = [
      component['thread'].threadAction()!.icon,
      header.toolbarIcons.searchOutline,
      header.toolbarIcons.forwardOutline,
      header.infoIcon,
    ];
    for (const count of [3, 2, 1, 0, 1, 2, 3]) {
      expect(resize(360 + count * 44)).toEqual([...fixed, ...actions.slice(0, count), more]);
      expect(toolbarMenuIcons(popover)).toEqual(icons.slice(count));
    }
    expect(resize(200)).toEqual([...fixed, more]);
    subscribe(true);
    expect(resize(260)).toEqual([parent, more]);
    expect(toolbarMenuIcons(popover)[0]).toBe(component['thread'].threadAction()!.icon);
    expect(resize(520)).toEqual([parent, ...actions]);
  });

  it('shares mute updates with the list and reflects websocket changes without another detail request', async () => {
    const muting = component['header'].toggleMute();
    await component['header'].toggleMute(); // A second tap while busy must not submit a duplicate.
    const request = await peer.expectAsync(
      'groups.updateNotificationSetting',
      (params) => params['chatId'] === wireChat.id,
    );
    expect(request.params).toEqual({ chatId: wireChat.id, mode: 'temporarilyMuted', durationSeconds: 3600 });
    request.flush({ mutedUntil: '9999-12-31T23:59:59Z', archived: false });
    await muting;
    expect(component['header'].muted()).toBe(true);
    expect(TestBed.inject(ChatStore).chatState(testChat.id)?.mutedUntil).toBe('9999-12-31T23:59:59Z');
    events.next({
      type: ServerWsMessageType.chatNotificationSettingChanged,
      payload: {
        chatId: testChat.id,
        kind: GroupKind.group,
        archived: false,
        mutedUntil: undefined,
        muteOverride: false,
        isMuted: false,
      },
    });
    expect(component['header'].muted()).toBe(false);
  });

  it('uses shared mute state and can unmute from the conversation', async () => {
    const store = TestBed.inject(ChatStore);
    store.acceptChats([{ ...testChat, mutedUntil: '9999-12-31T23:59:59Z' }], store.snapshot());
    expect(fixture.componentInstance['header'].muted()).toBe(true);
    vi.mocked(IonActionSheet.prototype.onDidDismiss).mockResolvedValueOnce({
      role: 'selected',
      data: { mode: 'alwaysUnmuted' },
    });
    const unmuting = fixture.componentInstance['header'].toggleMute();
    (await peer.expectAsync('groups.updateNotificationSetting', (params) => params['chatId'] === wireChat.id)).flush({
      mutedUntil: null,
      muteOverride: false,
    });
    await unmuting;
    expect(fixture.componentInstance['header'].muted()).toBe(false);
  });
});
