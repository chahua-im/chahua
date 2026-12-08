import { ChangeDetectorRef, Component, computed, inject, signal, viewChild } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import type { ActionSheetButton } from '@ionic/core';
import { notificationPermanentlyMuted } from '../notification-setting';
import { IonActionSheet } from '@ionic/angular';
import type { SnowflakeID } from '../../api/snowflake-id';
import { NotificationSettingMode, type UpdateNotificationSettingRequest } from '../../../generated/models';
import { SessionStore } from '../../session/session-store';
import { ChatStore } from '../chat-store';

type SettingButton = ActionSheetButton<UpdateNotificationSettingRequest>;

@Component({
  selector: 'app-chat-mute',
  imports: [IonActionSheet, TranslocoPipe],
  templateUrl: './chat-mute.html',
})
export class ChatMute {
  private readonly store = inject(ChatStore);
  private readonly session = inject(SessionStore);
  private readonly sheet = viewChild.required(IonActionSheet);
  private readonly choosing = signal(false);
  private readonly view = inject(ChangeDetectorRef);
  private readonly chatId = signal<SnowflakeID | undefined>(undefined);
  protected readonly editingException = signal(false);
  private readonly choosingDuration = signal(false);
  private readonly muteOverride = computed(() => {
    const chatId = this.chatId();
    return chatId == null ? undefined : this.store.chatState(chatId)?.muteOverride;
  });
  private readonly defaultMuted = computed(() => {
    const chatId = this.chatId();
    return (
      chatId != null &&
      notificationPermanentlyMuted(this.store.get(chatId)?.kind, undefined, this.store.notificationDefaults())
    );
  });
  private readonly temporarilyMuted = computed(() => {
    const chatId = this.chatId();
    return chatId != null && this.store.isTemporarilyMuted(chatId);
  });
  private readonly permanentlyMuted = computed(() => this.muteOverride() ?? this.defaultMuted());
  private readonly muted = computed(() => this.temporarilyMuted() || this.permanentlyMuted());
  protected readonly durationMenu = computed(() => this.choosingDuration() && !this.permanentlyMuted());
  protected readonly Mode = NotificationSettingMode;

  protected readonly showDurations = () => {
    if (!this.permanentlyMuted()) this.choosingDuration.set(true);
    return false;
  };

  protected readonly backToOptions = () => {
    this.choosingDuration.set(false);
    return false;
  };

  private unmuteCommand(): UpdateNotificationSettingRequest {
    return {
      mode:
        this.defaultMuted() || (this.temporarilyMuted() && this.muteOverride() === false)
          ? NotificationSettingMode.alwaysUnmuted
          : NotificationSettingMode.inherit,
    };
  }

  protected notificationButtons(choices: {
    inherit: SettingButton;
    alwaysNotify: SettingButton;
    alwaysMute: SettingButton;
    inheritMuted: SettingButton;
    unmuteLabel: string;
    temporary: SettingButton;
    cancel: SettingButton;
  }) {
    if (!this.editingException()) {
      if (this.muted()) return [{ text: choices.unmuteLabel, data: this.unmuteCommand() }, choices.cancel];
      return [this.defaultMuted() ? choices.inheritMuted : choices.alwaysMute, choices.temporary, choices.cancel];
    }

    const override = this.muteOverride();
    const current = override == null ? choices.inherit : override ? choices.alwaysMute : choices.alwaysNotify;
    const options = [choices.inherit, choices.alwaysNotify, choices.alwaysMute];
    if (!this.temporarilyMuted()) options.splice(options.indexOf(current), 1);
    if (!this.permanentlyMuted()) options.push(choices.temporary);
    return [...options, choices.cancel];
  }

  toggle(chatId: SnowflakeID) {
    return this.change(chatId, false);
  }

  edit(chatId: SnowflakeID) {
    return this.change(chatId, true);
  }

  private async change(chatId: SnowflakeID, editingException: boolean) {
    if (this.choosing()) return;
    const uid = this.session.user()?.uid;
    this.choosing.set(true);
    this.chatId.set(chatId);
    this.editingException.set(editingException);
    this.choosingDuration.set(false);
    try {
      if (!editingException && this.muted()) {
        await this.store.setNotificationSetting(chatId, this.unmuteCommand());
        return;
      }
      // Bind this chat’s current choices before Ionic presents the overlay.
      this.view.detectChanges();
      const sheet = this.sheet();
      await sheet.present();
      const { data } = await sheet.onDidDismiss<UpdateNotificationSettingRequest>();
      if (data && this.session.user()?.uid === uid) await this.store.setNotificationSetting(chatId, data);
    } finally {
      this.choosing.set(false);
    }
  }
}
