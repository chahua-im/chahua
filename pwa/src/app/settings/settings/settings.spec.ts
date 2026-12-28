import { AccountStorage, AccountStore } from '../../storage/account-storage';
import { AdvancedSettings } from '../advanced-settings/advanced-settings';
import { signal, type Type, type WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideIonicAngular, ToastController } from '@ionic/angular';
import { type Mock, vi } from 'vitest';
import {
  FriendAddVerificationMode as Mode,
  GroupKind,
  PresenceVisibility,
  type FriendSettingsResponse,
  type PresenceSettingsResponse,
} from '../../../generated/models';
import { RpcTestPeer, provideRpcTesting } from '../../api/rpc-testing';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { Presence } from '../../presence/presence';
import { AppUpdates, UpdateCheckResult } from '../../pwa/app-updates';
import { Diagnostics } from '../../pwa/diagnostics';
import { PushNotificationError, PushNotifications } from '../../pwa/push-notifications';
import { SessionStore } from '../../session/session-store';
import { ChatOpenPosition } from '../chat-open-position';
import { ChatOpenPositionSettings } from '../chat-open-position-settings/chat-open-position-settings';
import { ColorMode } from '../color-mode';
import { FriendVerificationSettings } from '../friend-verification-settings/friend-verification-settings';
import { GeneralSettings } from '../general-settings/general-settings';
import { NotificationSettings } from '../notification-settings/notification-settings';
import { Preferences } from '../preferences';
import { PresenceSettings } from '../presence-settings/presence-settings';
import { StickerPreferences } from '../sticker-preferences';
import { StickerSettings } from '../sticker-settings/sticker-settings';
import { testUser } from '../../api/testing';
import { Settings } from './settings';

describe('Settings', () => {
  let fixture: ComponentFixture<unknown>;
  let page: HTMLElement;
  let peer: RpcTestPeer;
  let goBack: Mock;
  let close: Mock;
  let notifications: {
    supported: boolean;
    permission: WritableSignal<NotificationPermission>;
    enabled: WritableSignal<boolean>;
    busy: WritableSignal<boolean>;
    error: WritableSignal<PushNotificationError | undefined>;
    refresh: Mock;
    setEnabled: Mock;
  };
  let updates: {
    supported: boolean;
    version: string;
    checking: WritableSignal<boolean>;
    available: WritableSignal<boolean>;
    check: Mock;
    reload: Mock;
  };
  let presence: { invalidateUsers: Mock };

  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    goBack = vi.fn().mockResolvedValue(true);
    close = vi.fn().mockResolvedValue(true);
    notifications = {
      supported: true,
      permission: signal<NotificationPermission>('granted'),
      enabled: signal(false),
      busy: signal(false),
      error: signal<PushNotificationError | undefined>(undefined),
      refresh: vi.fn().mockResolvedValue(undefined),
      setEnabled: vi.fn().mockResolvedValue(false),
    };
    updates = {
      supported: true,
      version: 'PWA2-1234',
      checking: signal(false),
      available: signal(false),
      check: vi.fn().mockResolvedValue(UpdateCheckResult.Current),
      reload: vi.fn(),
    };
    presence = { invalidateUsers: vi.fn() };
    TestBed.configureTestingModule({
      providers: [
        provideIonicAngular({ animated: false }),
        provideRouter([]),
        provideRpcTesting(),
        SessionStore,
        Preferences,
        {
          provide: PanelNavigation,
          useValue: {
            back: goBack,
            close,
            paths: () => [],
            showBack: () => false,
            showClose: () => true,
            registerLeaveCheck: () => () => {},
          },
        },
        { provide: PushNotifications, useValue: notifications },
        { provide: AppUpdates, useValue: updates },
        { provide: Presence, useValue: presence },
        {
          provide: StickerPreferences,
          useValue: {
            autoSortPacksEnabled: signal(false),
            autoSortFavoritesEnabled: signal(false),
            packOrder: signal([]),
            upsertPackOrderItem: vi.fn(),
            syncPackOrder: vi.fn(async () => {}),
          },
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    const session = TestBed.inject(SessionStore);
    session.user.set({ ...testUser, avatarUrl: '/avatar.jpg' });
    vi.spyOn(session, 'devUid').mockReturnValue(1);
    vi.spyOn(session, 'switchDevUid').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    peer.verify();
  });

  async function load(settings: FriendSettingsResponse = { mode: Mode.direct }) {
    peer.expect('friends.getSettings').flush(settings);
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function loadPresence(
    settings: PresenceSettingsResponse = { visibility: PresenceVisibility.everyone, exceptionCount: 0 },
  ) {
    peer.expect('privacy.getPresenceSettings').flush(settings);
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function mount<T>(type: Type<T>) {
    const next = TestBed.createComponent(type);
    fixture = next;
    page = next.nativeElement;
    next.detectChanges();
    await next.whenStable();
    return next.componentInstance;
  }

  async function openNotifications() {
    const settings = await mount(NotificationSettings);
    peer
      .expect('users.listNotificationExceptions', { kind: GroupKind.group, limit: 1 })
      .flush({ exceptions: [], totalCount: 0 });
    peer
      .expect('users.listNotificationExceptions', { kind: GroupKind.dm, limit: 1 })
      .flush({ exceptions: [], totalCount: 0 });
    await fixture.whenStable();
    return settings;
  }

  function back(current = fixture) {
    const element: HTMLElement = current.nativeElement;
    element.querySelector<HTMLButtonElement>('ion-buttons[slot="start"] app-modal-button[back] button')!.click();
    expect(goBack).toHaveBeenCalledOnce();
    goBack.mockClear();
    current.destroy();
  }

  async function choose(mode: Mode | PresenceVisibility) {
    const group: HTMLIonRadioGroupElement = page.querySelector('ion-radio-group')!;
    group.value = mode;
    group.dispatchEvent(new CustomEvent('ionChange', { detail: { value: mode } }));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function enterQuestion(question: string) {
    const textarea: HTMLIonTextareaElement = page.querySelector('ion-textarea')!;
    textarea.value = question;
    textarea.dispatchEvent(new CustomEvent('ionInput', { detail: { value: question } }));
    textarea.dispatchEvent(new CustomEvent('ionChange', { detail: { value: question } }));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('keeps manual copy and download together in Labs when error shortcuts are off', async () => {
    await mount(AdvancedSettings);
    expect(page.querySelector('ion-title')!.textContent).toBe('实验室');
    const [hideBlocked, , toggle] = page.querySelectorAll('ion-toggle');
    expect(hideBlocked.checked).toBe(false);
    expect(toggle.checked).toBe(true);
    toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: false } }));
    await fixture.whenStable();
    expect(TestBed.inject(Preferences).showDiagnosticsOnError()).toBe(false);
    const list = toggle.closest('ion-list')!;
    const [, copy, download] = list.querySelectorAll('ion-item');
    expect(copy.textContent).toContain('复制诊断信息');
    expect(download.textContent).toContain('下载诊断信息');
    const save = vi.spyOn(TestBed.inject(Diagnostics), 'download').mockResolvedValue(undefined);
    const toast = vi
      .spyOn(TestBed.inject(ToastController), 'create')
      .mockResolvedValue(
        Object.assign(document.createElement('ion-toast'), { present: vi.fn().mockResolvedValue(undefined) }),
      );
    download.click();
    await fixture.whenStable();
    expect(save).toHaveBeenCalledOnce();
    expect(toast).not.toHaveBeenCalled();
    save.mockRejectedValueOnce(new Error('Download failed'));
    download.click();
    await fixture.whenStable();
    expect(toast).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: '无法下载诊断信息' }));
    expect(download.disabled).toBe(false);
    toast.mockRestore();
    fixture.destroy();
    await mount(AdvancedSettings);
    expect(page.querySelectorAll('ion-toggle')[2].checked).toBe(false);
  });

  it('orders the settings menu and keeps secondary controls off the home page', async () => {
    await mount(Settings);
    const menu = page.querySelector('ion-list')!;
    expect(
      Array.from(menu.querySelectorAll('ion-item'), (item) => [item.getAttribute('href'), item.textContent?.trim()]),
    ).toEqual([
      ['/settings/notifications', '消息通知'],
      ['/settings/privacy', '隐私'],
      ['/settings/general', '聊天设置'],
      ['/settings/language', expect.stringMatching(/^语言/)],
      ['/settings/advanced', '实验室'],
    ]);
    expect(page.querySelector('app-diagnostics-actions')).toBeNull();
    expect(page.querySelector('ion-item[href="/settings/stickers"]')).toBeNull();
    expect(page.querySelector('ion-item[href="/settings/read-receipts"]')).toBeNull();
    expect(page.querySelector('ion-item[href="/settings/experimental"]')).toBeNull();
    expect(notifications.refresh).not.toHaveBeenCalled();
    expect(page.textContent).toContain(testUser.username);
    expect(page.querySelector('ion-avatar img')!.getAttribute('src')).toBe('/avatar.jpg');
    expect(page.querySelectorAll('ion-toggle')).toHaveLength(0);
    expect(page.querySelector('ion-radio-group')).toBeNull();
    expect(page.textContent).not.toContain('在“消息”标签页中显示话题');
    expect(page.textContent).not.toContain('需要我确认');
    peer.expectNone('friends.getSettings');
    peer.expectNone('privacy.getPresenceSettings');
  });

  it('keeps chat preferences on the chat settings page and preserves saved choices', async () => {
    await mount(GeneralSettings);
    expect(page.querySelector('ion-title')!.textContent).toBe('聊天设置');
    expect(page.textContent).not.toContain('语言');
    const range = page.querySelector('ion-range')!;
    range.dispatchEvent(new CustomEvent('ionInput', { detail: { value: 4 } }));
    expect(TestBed.inject(Preferences).chatFontSize()).toBe(4);
    expect(localStorage.getItem('chahua.preferences.chatFontSize')).toBe('4');
    await fixture.whenStable();
    const preview = page.querySelector<HTMLElement>('.font-preview')!;
    expect(preview.style.getPropertyValue('--preview-font-size')).toBe('20px');
    expect(preview.querySelectorAll('.preview-message')).toHaveLength(2);
    range.dispatchEvent(new CustomEvent('ionInput', { detail: { value: 2 } }));
    await fixture.whenStable();
    expect(preview.style.getPropertyValue('--preview-font-size')).toBe('');
    expect(preview.style.getPropertyValue('--preview-line-height')).toBe('');
    const toggles = Array.from(page.querySelectorAll('ion-toggle'));
    expect(toggles[2].checked).toBe(true);
    expect(toggles).toHaveLength(6);
    expect(toggles[3].textContent).toContain('显示群成员进出群消息');
    expect(toggles[4].textContent).toContain('显示未读消息数量');
    expect(toggles[4].checked).toBe(false);
    expect(toggles[5].textContent).toContain('在浏览器标题栏显示聊天名称');
    expect(toggles[5].checked).toBe(false);
    expect(page.textContent).not.toContain('窗口失焦时暂停跟随');
    expect(page.querySelector('ion-item[href="/settings/chat-open-position"]')).toBeNull();
    toggles[0].dispatchEvent(new CustomEvent('ionChange', { detail: { checked: false } }));
    toggles[1].dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true } }));
    toggles[2].dispatchEvent(new CustomEvent('ionChange', { detail: { checked: false } }));
    toggles[5].dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true } }));
    expect(TestBed.inject(Preferences).showChatNameInTitle()).toBe(true);
    expect(TestBed.inject(Preferences).showThreadsInMessages()).toBe(false);
    expect(TestBed.inject(Preferences).showAllAvatars()).toBe(true);
    expect(TestBed.inject(Preferences).showDmDetails()).toBe(false);
    expect(TestBed.inject(AccountStorage).read(AccountStore.Preferences, 'showThreadsInMessages', null)).toBe(false);
    expect(TestBed.inject(AccountStorage).read(AccountStore.Preferences, 'showAllAvatars', null)).toBe(true);
    expect(TestBed.inject(AccountStorage).read(AccountStore.Preferences, 'showDmDetails', null)).toBe(false);
    back();
    expect(close).not.toHaveBeenCalled();
    await mount(GeneralSettings);
    const restored = Array.from(page.querySelectorAll('ion-toggle'));
    expect(restored[0].checked).toBe(false);
    expect(restored[1].checked).toBe(true);
    expect(restored[2].checked).toBe(false);
    expect(restored[5].checked).toBe(true);
    const done = page.querySelector<HTMLButtonElement>('ion-buttons[slot="end"] app-modal-button button')!;
    done.click();
    expect(close).toHaveBeenCalledOnce();
    back();
    TestBed.inject(SessionStore).user.update((user) => user && { ...user, showMembershipMessages: false });
    await mount(GeneralSettings);
    expect(page.querySelector('ion-title')!.textContent).toBe('聊天设置');
    expect(page.querySelectorAll('ion-toggle')).toHaveLength(6);
    const membership = page.querySelectorAll('ion-toggle')[3];
    expect(membership.textContent).toContain('显示群成员进出群消息');
    expect(membership.checked).toBe(false);
    membership.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true } }));
    await fixture.whenStable();
    expect(membership.disabled).toBe(true);
    expect(TestBed.inject(Preferences).showMembershipMessages()).toBe(false);
    peer.expect('users.updateChatSettings', { showMembershipMessages: true }).flush({
      showMembershipMessages: true,
      showUnreadMessageCount: false,
    });
    await fixture.whenStable();
    expect(TestBed.inject(Preferences).showMembershipMessages()).toBe(true);
    expect(localStorage.getItem('chahua.preferences.showMembershipMessages')).toBeNull();
    back();
    await mount(GeneralSettings);
    expect(page.querySelectorAll('ion-toggle')[3].checked).toBe(true);
  });

  it('restores the saved membership choice on failure and allows retrying the toggle', async () => {
    await mount(GeneralSettings);
    const toggle = page.querySelectorAll('ion-toggle')[3];
    toggle.checked = false;
    toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: false } }));
    await fixture.whenStable();
    expect(toggle.disabled).toBe(true);
    expect(page.querySelector('ion-spinner')).not.toBeNull();
    peer.expect('users.updateChatSettings', { showMembershipMessages: false }).error(1503);
    await vi.waitFor(() => expect(toggle.checked).toBe(true), { interval: 1 });
    await fixture.whenStable();
    expect(toggle.disabled).toBe(false);
    expect(TestBed.inject(Preferences).showMembershipMessages()).toBe(true);
    expect(page.textContent).toContain('保存失败，请重试。');
    toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: false } }));
    peer.expect('users.updateChatSettings', { showMembershipMessages: false }).flush({
      showMembershipMessages: false,
      showUnreadMessageCount: false,
    });
    await fixture.whenStable();
    expect(toggle.checked).toBe(false);
    expect(TestBed.inject(Preferences).showMembershipMessages()).toBe(false);
    expect(page.textContent).not.toContain('保存失败，请重试。');
  });

  it('saves the account badge unit, rolls back failures and follows remote settings', async () => {
    await mount(GeneralSettings);
    const toggle = page.querySelectorAll('ion-toggle')[4];
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true } }));
    await fixture.whenStable();
    expect(toggle.disabled).toBe(true);
    expect(page.querySelector('ion-spinner')).not.toBeNull();
    peer.expect('users.updateChatSettings', { showUnreadMessageCount: true }).error(1503);
    await vi.waitFor(() => expect(toggle.checked).toBe(false), { interval: 1 });
    await fixture.whenStable();
    expect(toggle.disabled).toBe(false);
    expect(page.textContent).toContain('保存失败，请重试。');
    toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true } }));
    peer.expect('users.updateChatSettings', { showUnreadMessageCount: true }).flush({
      showMembershipMessages: true,
      showUnreadMessageCount: true,
    });
    await fixture.whenStable();
    expect(toggle.checked).toBe(true);
    expect(page.textContent).not.toContain('保存失败，请重试。');
    expect(localStorage.getItem('chahua.preferences.showUnreadMessageCount')).toBeNull();
    back();
    await mount(GeneralSettings);
    expect(page.querySelectorAll('ion-toggle')[4].checked).toBe(true);
    peer.notify('events.chatSettingsChanged', { showMembershipMessages: false, showUnreadMessageCount: false });
    await fixture.whenStable();
    expect(page.querySelectorAll('ion-toggle')[3].checked).toBe(false);
    expect(page.querySelectorAll('ion-toggle')[4].checked).toBe(false);
  });

  it('switches and persists the color mode from general settings', async () => {
    await mount(GeneralSettings);
    const group: HTMLIonRadioGroupElement = page.querySelector('ion-radio-group')!;
    expect(Array.from(group.querySelectorAll('ion-radio')).map((radio) => radio.value)).toEqual([
      ColorMode.System,
      ColorMode.Light,
      ColorMode.Dark,
    ]);
    group.value = ColorMode.Dark;
    group.dispatchEvent(new CustomEvent('ionChange', { detail: { value: ColorMode.Dark } }));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(TestBed.inject(Preferences).colorMode()).toBe(ColorMode.Dark);
    expect(localStorage.getItem('chahua.preferences.colorMode')).toBe('dark');
  });

  it('groups chat positioning and focus behavior in Labs and saves changes immediately', async () => {
    await mount(AdvancedSettings);
    const row = 'ion-item[href="/settings/chat-open-position"]';
    expect(page.querySelector(`${row} ion-note`)!.textContent?.trim()).toBe('未读位置');
    const toggle = page.querySelector(row)!.closest('ion-list')!.querySelector('ion-toggle')!;
    expect(toggle.textContent).toContain('窗口失焦时暂停跟随');
    expect(toggle.checked).toBe(false);
    toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true } }));
    expect(TestBed.inject(Preferences).pauseFollowingOnBlur()).toBe(true);

    const position = TestBed.createComponent(ChatOpenPositionSettings);
    position.detectChanges();
    const child: HTMLElement = position.nativeElement;
    expect(child.querySelector('ion-title')!.textContent?.trim()).toBe('打开聊天时定位到');
    const radios = child.querySelector('ion-radio-group')!;
    expect(radios.value).toBe(ChatOpenPosition.Unread);
    expect(Array.from(radios.querySelectorAll('ion-radio'), (radio) => radio.textContent?.trim())).toEqual([
      '上次阅读位置',
      '未读位置',
    ]);
    radios.value = ChatOpenPosition.LastReading;
    radios.dispatchEvent(new CustomEvent('ionChange', { detail: { value: ChatOpenPosition.LastReading } }));
    expect(TestBed.inject(Preferences).chatOpenPosition()).toBe(ChatOpenPosition.LastReading);

    back(position);
    await fixture.whenStable();
    expect(page.querySelector(`${row} ion-note`)!.textContent?.trim()).toBe('上次阅读位置');
    expect(toggle.checked).toBe(true);
  });

  it('saves the question from the toolbar and closes only after success', async () => {
    await mount(FriendVerificationSettings);
    await load({ mode: Mode.need_message });
    expect(Array.from(page.querySelectorAll('ion-radio')).map((radio) => radio.value)).toEqual([
      Mode.direct,
      Mode.need_message,
      Mode.question,
      Mode.forbid,
    ]);
    expect(
      Array.from(page.querySelectorAll('ion-button')).some((button) => button.textContent?.trim() === '保存'),
    ).toBe(false);
    await choose(Mode.question);
    await enterQuestion('   ');
    const apply = Array.from(page.querySelectorAll('ion-button')).find(
      (button) => button.textContent?.trim() === '保存',
    )!;
    expect(apply.disabled).toBe(true);
    peer.expectNone('friends.updateSettings');
    expect(page.textContent).not.toContain('请填写 1–100 字的问题');
    await enterQuestion('  我们在哪里认识的？  ');
    peer.expectNone('friends.updateSettings');
    expect(apply.disabled).toBe(false);
    apply.click();
    fixture.detectChanges();
    expect(apply.querySelector('ion-spinner')).toBeNull();
    expect(page.querySelector('.save-status')).toBeNull();
    expect(page.querySelector<HTMLElement>('ion-toolbar ion-buttons[slot="end"]')?.inert).toBe(true);
    peer
      .expect('friends.updateSettings', { mode: Mode.question, question: '我们在哪里认识的？' })
      .flush({ mode: Mode.question, question: '我们在哪里认识的？' });
    await fixture.whenStable();
    expect(goBack).toHaveBeenCalledWith();
    fixture.detectChanges();
    expect(page.textContent).not.toContain('已保存');
  });

  it('loads and saves presence privacy, invalidating all individual presence snapshots', async () => {
    await mount(PresenceSettings);
    peer.expect('privacy.listExceptions', { kind: 'presence' }).flush({ exceptions: [] });
    expect(page.querySelector('.list-note')).toBeNull();
    await loadPresence();
    expect(page.querySelector('ion-list + .list-note')?.textContent).toContain('双方都允许分享时显示在线状态');
    expect(Array.from(page.querySelectorAll('ion-radio')).map((radio) => radio.value)).toEqual([
      PresenceVisibility.everyone,
      PresenceVisibility.friends,
      PresenceVisibility.nobody,
    ]);
    expect(
      Array.from(page.querySelectorAll('ion-button')).some((button) => button.textContent?.trim() === '保存'),
    ).toBe(false);
    await choose(PresenceVisibility.nobody);
    await choose(PresenceVisibility.friends);
    peer
      .expect('privacy.updatePresenceSettings', { visibility: PresenceVisibility.nobody })
      .flush({ visibility: PresenceVisibility.nobody });
    await fixture.whenStable();
    expect(presence.invalidateUsers).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(page.textContent).toContain('已保存');
    });
  });

  it('retries the initial load and clears the old question when changing mode', async () => {
    const friend = await mount(FriendVerificationSettings);
    peer.expect('friends.getSettings').error(1503);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(page.querySelector('ion-radio-group')).toBeNull();
    expect(page.textContent).toContain('好友验证设置加载失败');
    const retry = Array.from(page.querySelectorAll('ion-button')).find((button) =>
      button.textContent?.includes('重试'),
    )!;
    retry.click();
    await load({ mode: Mode.question, question: '旧问题' });
    expect(friend['verification']()).toEqual({ mode: Mode.question, question: '旧问题' });
    await choose(Mode.forbid);
    expect(page.querySelector('ion-textarea')).toBeNull();
    expect(
      Array.from(page.querySelectorAll('ion-button')).some((button) => button.textContent?.trim() === '保存'),
    ).toBe(false);
    peer.expect('friends.updateSettings', { mode: Mode.forbid }).flush({ mode: Mode.forbid });
    await fixture.whenStable();
    expect(friend['verification']()).toEqual({ mode: Mode.forbid, question: '' });
  });

  it('keeps a failed edit available for retry and prevents overlapping saves', async () => {
    const friend = await mount(FriendVerificationSettings);
    await load();
    const toolbarAction = page.querySelector('ion-buttons[slot="end"] .action-content')!;
    expect(page.querySelector('.save-status')).toBeNull();
    vi.useFakeTimers();
    const choosing = choose(Mode.need_message);
    await vi.advanceTimersByTimeAsync(151);
    vi.useRealTimers();
    await choosing;
    expect(page.querySelector('ion-buttons[slot="end"] .action-content')).toBe(toolbarAction);
    expect(page.querySelector('ion-list')?.inert).toBe(true);
    expect(Array.from(page.querySelectorAll('ion-radio')).every((radio) => !radio.disabled)).toBe(true);
    expect(page.querySelector('.save-status')).toBeNull();
    expect(toolbarAction.querySelector('ion-spinner')).not.toBeNull();
    await friend['saveVerification']();
    peer.expect('friends.updateSettings', { mode: Mode.need_message }).error(1503);
    await fixture.whenStable();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(page.textContent).toContain('保存失败，请重试');
    });
    expect(friend['verification']().mode).toBe(Mode.need_message);
    const errorRow = page.querySelector('.save-status');
    Array.from(page.querySelectorAll('ion-button'))
      .find((button) => button.textContent?.includes('重试'))!
      .click();
    fixture.detectChanges();
    expect(page.querySelector('.save-status')).toBe(errorRow);
    peer.expect('friends.updateSettings', { mode: Mode.need_message }).flush({ mode: Mode.need_message });
    await fixture.whenStable();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(page.querySelector('.save-status')).toBeNull();
    });
    expect(page.textContent).not.toContain('已保存');
  });

  it('links to sticker settings from chat settings and loads its pack list', async () => {
    await mount(GeneralSettings);
    const item = Array.from(page.querySelectorAll('ion-item')).find(
      (entry) => entry.textContent?.trim() === '表情和贴纸',
    )!;
    expect(item.getAttribute('href')).toBe('/settings/stickers');
    fixture.destroy();
    await mount(StickerSettings);
    peer.expect('stickers.listOwnedPacks').flush({ packs: [] });
    peer.expect('stickers.listSubscribedPacks').flush({ packs: [] });
    await fixture.whenStable();
    expect(page.querySelector('ion-title')!.textContent).toBe('表情和贴纸');
  });

  it('requests notification permission only from its button', async () => {
    notifications.permission.set('default');
    await openNotifications();
    expect(page.querySelector('ion-toggle')!.disabled).toBe(true);
    const button = Array.from(page.querySelectorAll('ion-button')).find((item) =>
      item.textContent?.includes('申请通知权限'),
    )!;
    button.click();
    expect(notifications.setEnabled).toHaveBeenCalledWith(true);
    notifications.permission.set('granted');
    notifications.enabled.set(true);
    await fixture.whenStable();
    expect(page.textContent).not.toContain('申请通知权限');
    expect(page.querySelector('ion-toggle')!.disabled).toBe(false);
    expect(page.querySelector('ion-toggle')!.checked).toBe(true);
    back();
  });

  it('refreshes notification status without requesting permission and rolls back a denied toggle', async () => {
    const settings = await openNotifications();
    expect(notifications.refresh).toHaveBeenCalledOnce();
    expect(notifications.setEnabled).not.toHaveBeenCalled();
    const toast = vi.spyOn(settings['permissionToast'](), 'present').mockResolvedValue();
    notifications.setEnabled.mockImplementation(async () => {
      notifications.error.set(PushNotificationError.PermissionDenied);
      return false;
    });
    const toggle = page.querySelector('ion-toggle')!;
    toggle.checked = true;
    toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true } }));
    expect(notifications.setEnabled).toHaveBeenCalledWith(true);
    await fixture.whenStable();
    expect(toggle.checked).toBe(false);
    expect(toast).toHaveBeenCalledOnce();
    expect(page.querySelector('ion-list')!.textContent).not.toContain('通知权限已被拒绝');
  });

  it('shows blocked permission guidance, refreshes on focus and retries worker failures', async () => {
    notifications.permission.set('denied');
    fixture.destroy();
    await openNotifications();
    expect(page.querySelector('ion-list + .list-note')?.textContent).toContain('浏览器的网站设置');
    expect(page.textContent).not.toContain('申请通知权限');
    notifications.refresh.mockClear();
    window.dispatchEvent(new Event('focus'));
    expect(notifications.refresh).toHaveBeenCalledOnce();
    notifications.permission.set('granted');
    notifications.enabled.set(true);
    notifications.error.set(PushNotificationError.ServiceWorkerUnavailable);
    await fixture.whenStable();
    expect(page.querySelector('.list-note')).toBeNull();
    expect(page.querySelector('ion-list')?.textContent).toContain('通知服务暂不可用');
    Array.from(page.querySelectorAll('ion-button'))
      .find((button) => button.textContent?.includes('重试'))!
      .click();
    expect(notifications.setEnabled).toHaveBeenCalledWith(true);
  });

  it('replaces unsupported notifications with a note and disables the update row', async () => {
    notifications.supported = false;
    notifications.permission.set('default');
    updates.supported = false;
    await mount(Settings);
    expect(page.querySelector('ion-toggle')).toBeNull();
    const items = Array.from(page.querySelectorAll('ion-item'));
    expect(items.find((item) => item.textContent?.includes('检查更新'))?.disabled).toBe(true);
    fixture.destroy();
    await openNotifications();
    expect(page.querySelector('ion-list + .list-note')?.textContent).toContain('不支持消息通知');
    expect(page.querySelector('ion-toggle')!.disabled).toBe(true);
    expect(page.textContent).not.toContain('申请通知权限');
  });

  it('shows the version and check result, then reloads only when the update button is chosen', async () => {
    const home = await mount(Settings);
    const updateRow = Array.from(page.querySelectorAll('ion-item')).find((item) =>
      item.textContent?.includes('检查更新'),
    )!;
    expect(updateRow.querySelector('ion-note')?.textContent?.trim()).toBe('PWA2-1234');
    await home['checkUpdates']();
    await fixture.whenStable();
    expect(page.textContent).toContain('已是最新版本');
    updates.available.set(true);
    await fixture.whenStable();
    expect(updates.reload).not.toHaveBeenCalled();
    const reload = Array.from(page.querySelectorAll('ion-button')).find((button) =>
      button.textContent?.includes('立即更新'),
    )!;
    reload.click();
    expect(updates.reload).toHaveBeenCalledOnce();
  });
});
