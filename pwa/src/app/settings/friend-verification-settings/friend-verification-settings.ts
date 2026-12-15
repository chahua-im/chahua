import { ModalButton } from '../../ui/modal-button';
import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { applyWhen, disabled, form, FormField, maxLength, pattern, required } from '@angular/forms/signals';
import {
  AlertController,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonRadio,
  IonRadioGroup,
  IonSpinner,
  IonTextarea,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import {
  banOutline,
  chatbubbleOutline,
  checkmarkCircleOutline,
  helpCircleOutline,
  personAddOutline,
} from 'ionicons/icons';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { FriendAddVerificationMode } from '../../../generated/models';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { LoadError } from '../../ui/load-error/load-error';

@Component({
  selector: 'app-friend-verification-settings',
  templateUrl: './friend-verification-settings.html',
  styleUrl: '../settings/settings.scss',
  styles: `
    ion-toolbar ion-button {
      min-height: 44px;
    }
  `,
  imports: [
    ModalButton,
    ContentScrollbars,
    FormField,
    LoadError,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonRadio,
    IonRadioGroup,
    IonSpinner,
    IonTextarea,
    IonTitle,
    IonToolbar,
    TranslocoPipe,
  ],
  host: { class: 'ion-page' },
})
export class FriendVerificationSettings {
  private readonly friends = inject(RpcApi);
  private readonly alerts = inject(AlertController);
  private readonly transloco = inject(TranslocoService);
  protected readonly panels = inject(PanelNavigation);
  protected readonly autoAcceptIcon = personAddOutline;
  protected readonly allowIcon = checkmarkCircleOutline;
  protected readonly messageIcon = chatbubbleOutline;
  protected readonly questionIcon = helpCircleOutline;
  protected readonly forbidIcon = banOutline;
  protected readonly Mode = FriendAddVerificationMode;
  protected readonly loading = signal(true);
  protected readonly saving = signal(false);
  protected readonly showSaving = signal(false);
  protected readonly loadError = signal(false);
  protected readonly saveError = signal(false);
  protected readonly verification = signal({ mode: FriendAddVerificationMode.require_approval, question: '' });
  private readonly applied = signal({ mode: FriendAddVerificationMode.require_approval, question: '' });
  protected readonly dirty = computed(() => {
    const value = this.verification();
    return (
      value.mode !== this.applied().mode ||
      (value.mode === FriendAddVerificationMode.require_answer && value.question.trim() !== this.applied().question)
    );
  });
  private discardConfirmation?: Promise<boolean>;
  protected readonly verificationForm = form(this.verification, (fields) => {
    disabled(fields, () => this.loading() || this.loadError());
    applyWhen(
      fields,
      ({ value }) => value().mode === FriendAddVerificationMode.require_answer,
      (questionFields) => {
        required(questionFields.question);
        pattern(questionFields.question, /\S/);
        maxLength(questionFields.question, 100);
      },
    );
  });

  constructor() {
    void this.loadVerification();
    inject(DestroyRef).onDestroy(
      this.panels.registerLeaveCheck('/settings/friend-verification', () => this.canDismiss()),
    );
  }

  async canDismiss(role?: string): Promise<boolean> {
    if (role === 'saved') return true;
    if (this.saving()) return false;
    if (!this.dirty()) {
      this.verification.set(this.applied());
      return true;
    }
    this.discardConfirmation ??= this.confirmDiscard().finally(() => {
      this.discardConfirmation = undefined;
    });
    return this.discardConfirmation;
  }

  private async confirmDiscard() {
    const alert = await this.alerts.create({
      header: this.transloco.translate('settings.friendVerification.discardTitle'),
      buttons: [
        { text: this.transloco.translate('common.cancel'), role: 'cancel' },
        { text: this.transloco.translate('settings.friendVerification.discard'), role: 'destructive' },
      ],
    });
    await alert.present();
    const discard = (await alert.onDidDismiss()).role === 'destructive';
    if (discard) this.verification.set(this.applied());
    return discard;
  }

  protected async loadVerification() {
    this.loading.set(true);
    this.loadError.set(false);
    try {
      const settings = await firstValueFrom(this.friends.friends.getSettings());
      this.verification.set({ mode: settings.mode, question: settings.question ?? '' });
      this.applied.set(this.verification());
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  protected chooseMode(mode: FriendAddVerificationMode) {
    if (this.saving() || mode === this.verification().mode) return;
    this.verification.update((value) => ({ ...value, mode }));
    this.saveError.set(false);
    if (mode !== FriendAddVerificationMode.require_answer) void this.saveVerification();
  }

  protected async saveVerification() {
    if (this.saving() || this.verificationForm().disabled() || this.verificationForm().invalid()) return;
    this.saving.set(true);
    const spinnerTimer = setTimeout(() => this.showSaving.set(true), 150);
    const { mode, question } = this.verification();
    try {
      const settings = await firstValueFrom(
        this.friends.friends.updateSettings({
          mode,
          ...(mode === FriendAddVerificationMode.require_answer ? { question: question.trim() } : {}),
        }),
      );
      this.verification.set({ mode: settings.mode, question: settings.question ?? '' });
      this.applied.set(this.verification());
      this.saveError.set(false);
    } catch {
      this.saveError.set(true);
      return;
    } finally {
      clearTimeout(spinnerTimer);
      this.showSaving.set(false);
      this.saving.set(false);
    }
    if (mode === FriendAddVerificationMode.require_answer) await this.panels.back();
  }
}
