import { signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { IonActionSheet } from '@ionic/angular';
import type { ActionSheetButton, OverlayEventDetail } from '@ionic/core';
import { vi } from 'vitest';
import { GroupKind, NotificationSettingMode, type UpdateNotificationSettingRequest } from '../../../generated/models';
import { testChat, testUser } from '../../api/testing';
import { SessionStore } from '../../session/session-store';
import { ChatStore } from '../chat-store';
import { ChatMute } from './chat-mute';

const Mode = NotificationSettingMode;

type Selection = OverlayEventDetail<UpdateNotificationSettingRequest>;

describe('chat notification actions', () => {
  const user = signal(testUser);
  const kind = signal(GroupKind.group);
  const state = signal<{ muteOverride?: boolean; mutedUntil?: string }>({});
  const now = signal(Date.now());
  const save = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => {
    defaults(GroupKind.group, false);
    save.mockClear();
    state.set({});
    now.set(Date.now());
    TestBed.configureTestingModule({
      providers: [
        { provide: SessionStore, useValue: { user } },
        {
          provide: ChatStore,
          useValue: {
            setNotificationSetting: save,
            get: () => ({ kind: kind() }),
            chatState: state,
            isTemporarilyMuted: () => Date.parse(state().mutedUntil ?? '') > now(),
            notificationDefaults: user,
          },
        },
      ],
    });
    vi.spyOn(IonActionSheet.prototype, 'present').mockResolvedValue();
    vi.spyOn(IonActionSheet.prototype, 'onDidDismiss').mockResolvedValue({ role: 'cancel' });
  });
  afterEach(() => vi.restoreAllMocks());

  function defaults(chatKind: GroupKind, muted: boolean) {
    kind.set(chatKind);
    user.set({
      ...testUser,
      muteGroupChatsByDefault: chatKind === GroupKind.group ? muted : !muted,
      muteDirectChatsByDefault: chatKind === GroupKind.dm ? muted : !muted,
    });
  }

  function render() {
    const fixture = TestBed.createComponent(ChatMute);
    fixture.detectChanges();
    const sheet = fixture.debugElement.query(By.directive(IonActionSheet)).componentInstance as IonActionSheet;
    const buttons = () => sheet.buttons as ActionSheetButton<UpdateNotificationSettingRequest>[];
    return { fixture, sheet, buttons, component: fixture.componentInstance };
  }

  function holdSheet() {
    let finish!: (result: Selection) => void;
    const result = new Promise<Selection>((resolve) => (finish = resolve));
    vi.mocked(IonActionSheet.prototype.onDidDismiss).mockReturnValueOnce(result);
    return finish;
  }

  it.each([
    [GroupKind.group, true, undefined, false, Mode.alwaysUnmuted],
    [GroupKind.group, true, true, false, Mode.alwaysUnmuted],
    [GroupKind.dm, true, false, true, Mode.alwaysUnmuted],
    [GroupKind.dm, false, true, false, Mode.inherit],
    [GroupKind.group, false, undefined, true, Mode.inherit],
    [GroupKind.dm, false, false, true, Mode.alwaysUnmuted],
  ] as const)(
    'unmutes %s directly (default muted %s, override %s, temporary %s) with %s',
    async (chatKind, defaultMuted, muteOverride, temporary, mode) => {
      defaults(chatKind, defaultMuted);
      state.set({ muteOverride, mutedUntil: temporary ? new Date(now() + 3600000).toISOString() : undefined });
      const { component } = render();
      await component.toggle(testChat.id);
      expect(IonActionSheet.prototype.present).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledExactlyOnceWith(testChat.id, { mode });
    },
  );

  it.each([
    [GroupKind.dm, true, false, '恢复默认（静音）', Mode.inherit],
    [GroupKind.group, false, undefined, '永久静音', Mode.alwaysMuted],
    [GroupKind.dm, false, false, '永久静音', Mode.alwaysMuted],
  ] as const)(
    'offers %s mute choices with the correct permanent option',
    async (chatKind, defaultMuted, muteOverride, label, mode) => {
      defaults(chatKind, defaultMuted);
      state.set({ muteOverride });
      const { component, buttons } = render();
      const opening = component.toggle(testChat.id);
      expect(buttons().map((button) => button.text)).toEqual([label, '临时静音', '取消']);
      expect(buttons().map((button) => button.role)).toEqual([
        mode === Mode.alwaysMuted ? 'destructive' : undefined,
        undefined,
        'cancel',
      ]);
      expect(buttons()[0].data).toEqual({ mode });
      expect(buttons()[1].data).toBeUndefined();
      await opening;
      expect(save).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'offers permanent and temporary mute in group details when enabled (default muted %s)',
    async (defaultMuted) => {
      defaults(GroupKind.group, defaultMuted);
      state.set({ muteOverride: false });
      const { component, buttons, sheet } = render();
      await component.openDetails(testChat.id);
      expect(sheet.header).toBe('通知设置');
      expect(buttons().map((b) => b.text)).toEqual(['永久静音', '临时静音', '取消']);
      expect(buttons()[0]).toMatchObject({ role: 'destructive', data: { mode: Mode.alwaysMuted } });
      expect(save).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])('waits for an explicit unmute in group details (default muted %s)', async (defaultMuted) => {
    defaults(GroupKind.group, defaultMuted);
    state.set({ muteOverride: true });
    const finish = holdSheet();
    const { component, buttons } = render();
    const opening = component.openDetails(testChat.id);
    expect(buttons().map((b) => b.text)).toEqual(['取消静音', '取消']);
    expect(save).not.toHaveBeenCalled();
    finish({ data: buttons()[0].data });
    await opening;
    expect(save).toHaveBeenCalledExactlyOnceWith(testChat.id, {
      mode: defaultMuted ? Mode.alwaysUnmuted : Mode.inherit,
    });
  });

  it('changes a temporary mute from group details without exposing account exceptions', async () => {
    state.set({ muteOverride: false, mutedUntil: new Date(now() + 3600000).toISOString() });
    const finish = holdSheet();
    const { component, buttons, fixture } = render();
    const opening = component.openDetails(testChat.id);
    const options = ['取消静音', '永久静音', '修改静音时长', '取消'];
    expect(buttons().map((b) => b.text)).toEqual(options);
    expect(buttons()[0].data).toEqual({ mode: Mode.alwaysUnmuted });
    expect(buttons()[1]).toMatchObject({ role: 'destructive', data: { mode: Mode.alwaysMuted } });
    buttons()[2].handler?.();
    fixture.detectChanges();
    expect(buttons()[0].text).toBe('1 小时');
    buttons()[4].handler?.();
    fixture.detectChanges();
    expect(buttons().map((b) => b.text)).toEqual(options);
    buttons()[2].handler?.();
    fixture.detectChanges();
    finish({ data: buttons()[2].data });
    await opening;
    expect(save).toHaveBeenCalledExactlyOnceWith(testChat.id, { mode: Mode.temporarilyMuted, durationSeconds: 86400 });
  });

  it('updates the open details menu when a temporary mute expires', async () => {
    const expires = now() + 1000;
    state.set({ mutedUntil: new Date(expires).toISOString() });
    const finish = holdSheet();
    const { component, fixture, buttons } = render();
    const opening = component.openDetails(testChat.id);
    expect(buttons().map((b) => b.text)).toContain('修改静音时长');
    now.set(expires);
    fixture.detectChanges();
    expect(buttons().map((b) => b.text)).toEqual(['永久静音', '临时静音', '取消']);
    finish({ role: 'cancel' });
    await opening;
    expect(save).not.toHaveBeenCalled();
  });

  it('switches to the duration choices and back without closing or saving', async () => {
    const finish = holdSheet();
    const { fixture, sheet, buttons, component } = render();
    const opening = component.toggle(testChat.id);
    expect(buttons()[1].handler?.()).toBe(false);
    fixture.detectChanges();
    expect(sheet.header).toBe('临时静音');
    expect(buttons().map((button) => button.text)).toEqual(['1 小时', '8 小时', '1 天', '7 天', '返回', '取消']);
    expect(
      buttons()
        .map((button) => button.data?.durationSeconds)
        .slice(0, 4),
    ).toEqual([3600, 28800, 86400, 604800]);
    expect(buttons()[4].handler?.()).toBe(false);
    fixture.detectChanges();
    expect(buttons().map((button) => button.text)).toEqual(['永久静音', '临时静音', '取消']);
    expect(IonActionSheet.prototype.present).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();

    buttons()[1].handler?.();
    fixture.detectChanges();
    finish({ data: buttons()[1].data });
    await opening;
    expect(save).toHaveBeenCalledExactlyOnceWith(testChat.id, { mode: Mode.temporarilyMuted, durationSeconds: 28800 });
  });

  it('keeps the current state when the duration menu is dismissed', async () => {
    const finish = holdSheet();
    const { fixture, component, buttons } = render();
    const opening = component.toggle(testChat.id);
    buttons()[1].handler?.();
    fixture.detectChanges();
    expect(buttons()[0].text).toBe('1 小时');
    finish({ role: 'backdrop' });
    await opening;
    expect(save).not.toHaveBeenCalled();
  });

  it('updates an open menu when account defaults or the chat exception change', async () => {
    state.set({ muteOverride: false });
    const finish = holdSheet();
    const { fixture, component, buttons } = render();
    const opening = component.toggle(testChat.id);
    expect(buttons()[0].text).toBe('永久静音');
    defaults(GroupKind.group, true);
    fixture.detectChanges();
    expect(buttons()[0].text).toBe('恢复默认（静音）');
    buttons()[1].handler?.();
    fixture.detectChanges();
    expect(buttons()[0].text).toBe('1 小时');
    state.set({ muteOverride: true });
    fixture.detectChanges();
    expect(buttons().map((button) => button.text)).toEqual(['取消静音', '取消']);
    finish({ role: 'cancel' });
    await opening;
    expect(save).not.toHaveBeenCalled();
  });

  it('ignores duplicate taps and a selection made after switching accounts', async () => {
    const finish = holdSheet();
    const { component } = render();
    const opening = component.toggle(testChat.id);
    await component.toggle(testChat.id);
    expect(IonActionSheet.prototype.present).toHaveBeenCalledOnce();
    user.set({ ...testUser, uid: 2 });
    finish({ data: { mode: Mode.alwaysMuted } });
    await opening;
    expect(save).not.toHaveBeenCalled();
  });

  it('opens the exception editor even for a muted chat, with a way to restore its default', async () => {
    state.set({ muteOverride: true });
    vi.mocked(IonActionSheet.prototype.onDidDismiss).mockResolvedValue({
      data: { mode: Mode.inherit },
    });
    const { component, sheet, buttons } = render();
    const editing = component.edit(testChat.id);
    expect(IonActionSheet.prototype.present).toHaveBeenCalledOnce();
    expect(sheet.header).toBe('通知设置');
    expect(buttons().map((button) => button.text)).toEqual(['恢复默认', '永久通知', '取消']);
    await editing;
    expect(save).toHaveBeenCalledExactlyOnceWith(testChat.id, { mode: Mode.inherit });
  });

  it('keeps the current long-term preference available in the exception editor until the temporary mute expires', async () => {
    const expires = now() + 1000;
    state.set({ mutedUntil: new Date(expires).toISOString() });
    const finish = holdSheet();
    const { fixture, component, buttons } = render();
    const opening = component.edit(testChat.id);
    expect(buttons().some((button) => button.data?.mode === Mode.inherit)).toBe(true);
    now.set(expires);
    fixture.detectChanges();
    expect(buttons().some((button) => button.data?.mode === Mode.inherit)).toBe(false);
    expect(buttons().some((button) => button.text === '临时静音')).toBe(true);
    finish({ role: 'cancel' });
    await opening;
  });
});
