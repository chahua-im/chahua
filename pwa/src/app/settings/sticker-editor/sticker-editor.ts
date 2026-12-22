import { PanelModalMotion } from '../../navigation/panel-motion';
import { stickerNameWidth } from '../../messages/sticker-name';
import type { StickerSummary } from '../../../generated/models';
import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  TemplateRef,
  viewChild,
} from '@angular/core';
import { DiscardChanges } from '../../navigation/discard-changes';
import { applyWhen, disabled, form, FormField, pattern, required } from '@angular/forms/signals';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { TranslocoPipe } from '@jsverse/transloco';
import { addOutline, removeCircleOutline } from 'ionicons/icons';
import { StickerMedia } from '../../messages/sticker-media';
import { EmojiPanel, emojiPanelAnimation } from '../../messages/emoji-panel/emoji-panel';
import { extractEmojiSequences } from '../emoji-sequences';
import { StickerPackVisibility } from '../../../generated/models';
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonInput,
  IonItem,
  IonList,
  IonModal,
  IonNote,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';

export interface StickerEditorValue {
  name: string;
  emoji: string;
  visibility?: StickerPackVisibility;
}

@Component({
  selector: 'app-sticker-editor',
  imports: [
    PanelModalMotion,
    ContentScrollbars,
    EmojiPanel,
    StickerMedia,
    NgTemplateOutlet,
    FormField,
    TranslocoPipe,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonIcon,
    IonInput,
    IonItem,
    IonList,
    IonModal,
    IonNote,
    IonSelect,
    IonSelectOption,
    IonSpinner,
    IonTitle,
    IonToolbar,
  ],
  template: `
    <ion-modal appPanelMotion="task" [isOpen]="true" [canDismiss]="canDismiss" (didDismiss)="closed.emit()" #modal>
      <ng-template>
        <ion-header>
          <ion-toolbar class="form-toolbar">
            <ion-buttons slot="start">
              <ion-button [disabled]="busy()" (click)="modal.dismiss()">{{ 'common.cancel' | transloco }}</ion-button>
            </ion-buttons>
            <ion-title>{{ title() }}</ion-title>
            <ion-buttons slot="end">
              <ion-button [disabled]="cannotSave()" (click)="submit()">
                @let saving = busy() && !removing();
                <span class="action-content" [class.busy]="saving">
                  <span class="action-label">{{ 'common.save' | transloco }}</span>
                  @if (saving) {
                    <ion-spinner />
                  }
                </span>
              </ion-button>
            </ion-buttons>
          </ion-toolbar>
        </ion-header>
        <ion-content appScrollbars color="light">
          <ion-list [inset]="true" [class.sticker-group]="!!sticker()">
            @if (sticker(); as current) {
              <div class="preview">
                <app-sticker-media [media]="current.media" />
              </div>
            }
            <ng-container [ngTemplateOutlet]="content() ?? null" />
            @if (withEmoji()) {
              <ion-item>
                <ion-input
                  [label]="'stickers.emojiLabel' | transloco"
                  [placeholder]="'stickers.emojiExample' | transloco"
                  [formField]="fields.emoji"
                />
                <ion-button slot="end" fill="clear" [disabled]="busy()" (click)="openEmojiPicker()">
                  <ion-icon slot="icon-only" [icon]="emojiIcon" />
                </ion-button>
              </ion-item>
            }
            <ion-item lines="none"
              ><ion-input
                [maxlength]="withEmoji() ? undefined : 255"
                [label]="'common.name' | transloco"
                [placeholder]="
                  withEmoji() && !sticker() && !value().emoji.trim() ? ('stickers.requiredHint' | transloco) : undefined
                "
                [formField]="fields.name"
              />
              @if (withEmoji()) {
                <ion-note slot="end">{{ nameWidth() ?? '—' }}/12</ion-note>
              }
            </ion-item>
            @if (nameError(); as invalid) {
              <ion-item lines="none"
                ><ion-note color="danger">{{ invalid | transloco }}</ion-note></ion-item
              >
            }
            @if (initialVisibility() != null) {
              <ion-item>
                <ion-select
                  [label]="'settings.stickerPack.visibility' | transloco"
                  [value]="value().visibility"
                  [disabled]="busy()"
                  [cancelText]="'common.cancel' | transloco"
                  [okText]="'common.confirm' | transloco"
                  (ionChange)="setVisibility($event.detail.value)"
                >
                  <ion-select-option [value]="Visibility.public">{{
                    'settings.stickerPack.public' | transloco
                  }}</ion-select-option>
                  <ion-select-option [value]="Visibility.private">{{
                    'settings.stickerPack.private' | transloco
                  }}</ion-select-option>
                </ion-select>
              </ion-item>
              @if (value().visibility === Visibility.private) {
                <ion-item lines="none">
                  <ion-note color="danger">{{ 'settings.stickerPack.visibilityHint' | transloco }}</ion-note>
                </ion-item>
              }
            }
            @if (error()) {
              <ion-item lines="none"
                ><ion-note color="danger">{{ error() }}</ion-note></ion-item
              >
            }
          </ion-list>
          @if (sticker()) {
            <ion-list [inset]="true" class="sticker-group">
              <ion-item
                [button]="true"
                [detail]="false"
                lines="none"
                [disabled]="busy()"
                (click)="removeRequested.emit()"
              >
                <span class="remove-sticker">
                  @if (removing()) {
                    <ion-spinner />
                  } @else {
                    <ion-icon [icon]="removeIcon" />
                  }
                  {{ 'settings.stickerPack.removeFromPack' | transloco }}
                </span>
              </ion-item>
            </ion-list>
          }
        </ion-content>
      </ng-template>
    </ion-modal>
    <ion-modal
      [enterAnimation]="enterEmojiAnimation"
      [leaveAnimation]="leaveEmojiAnimation"
      class="emoji-panel-modal"
      [keepContentsMounted]="true"
      [isOpen]="choosingEmoji()"
      (didDismiss)="choosingEmoji.set(false)"
    >
      <ng-template>
        <app-emoji-panel
          [active]="choosingEmoji()"
          [title]="'stickers.emojiLabel' | transloco"
          (chosen)="chooseEmoji($event)"
          (back)="choosingEmoji.set(false)"
          (dismissed)="choosingEmoji.set(false)"
        />
      </ng-template>
    </ion-modal>
  `,
  styles: `
    .sticker-group {
      --ion-item-background: light-dark(#fff, var(--ion-background-color-step-100, #1a1a1a));
    }
    .preview {
      display: grid;
      place-items: center;
      padding-block: 24px 16px;
    }
    .preview app-sticker-media {
      width: 120px;
      aspect-ratio: 1;
    }
    .remove-sticker {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      gap: 6px;
      color: var(--ion-color-danger);
    }
    .remove-sticker :is(ion-icon, ion-spinner) {
      width: 1.25em;
      height: 1.25em;
      color: inherit;
    }
  `,
})
export class StickerEditor {
  readonly title = input.required<string>();
  readonly initialName = input('');
  readonly initialVisibility = input<StickerPackVisibility>();
  readonly sticker = input<StickerSummary>();
  readonly withEmoji = input(false);
  readonly busy = input(false);
  readonly removing = input(false);
  readonly error = input<string>();
  readonly content = input<TemplateRef<unknown>>();
  readonly saveDisabled = input(false);
  readonly closed = output<void>();
  readonly removeRequested = output<void>();
  readonly confirmed = output<StickerEditorValue>();
  private readonly modal = viewChild.required(IonModal);
  private readonly discardChanges = inject(DiscardChanges);
  protected readonly canDismiss = async (_data?: unknown, role?: string) => {
    if (role === 'saved' || role === 'navigate' || role === 'parent-dismissed' || role === 'parent-removed')
      return true;
    if (this.busy()) return false;
    const value = this.value();
    const changed = this.withEmoji()
      ? this.stickerChanged()
      : value.name !== this.initialName() || !!value.emoji || value.visibility !== this.initialVisibility();
    return !changed || this.discardChanges.confirm();
  };

  dismiss() {
    return this.modal().dismiss(undefined, 'saved');
  }

  protected readonly choosingEmoji = signal(false);
  protected readonly enterEmojiAnimation = (element: HTMLElement) => emojiPanelAnimation(element, true);
  protected readonly leaveEmojiAnimation = (element: HTMLElement) => emojiPanelAnimation(element, false);
  protected readonly emojiIcon = addOutline;
  protected readonly removeIcon = removeCircleOutline;
  protected openEmojiPicker() {
    if (!this.busy()) this.choosingEmoji.set(true);
  }
  protected chooseEmoji(emoji: string) {
    this.value.update((value) => ({ ...value, emoji: value.emoji + emoji }));
    this.choosingEmoji.set(false);
  }

  protected readonly Visibility = StickerPackVisibility;
  protected readonly value = linkedSignal<StickerEditorValue>(() => ({
    name: this.sticker()?.name ?? this.initialName(),
    emoji: this.sticker()?.emoji ?? '',
    ...(this.initialVisibility() != null ? { visibility: this.initialVisibility() } : {}),
  }));
  private readonly name = computed(() =>
    this.withEmoji()
      ? this.value().name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
      : this.value().name.trim(),
  );
  protected readonly nameWidth = computed(() => stickerNameWidth(this.name()));
  protected readonly nameError = computed(() => {
    if (!this.withEmoji()) return;
    const width = this.nameWidth();
    if (width == null) return 'stickers.invalidName';
    return width > 12 ? 'stickers.nameTooLong' : undefined;
  });
  private readonly stickerChanged = computed(
    () => this.value().emoji.trim() !== (this.sticker()?.emoji ?? '') || this.name() !== (this.sticker()?.name ?? ''),
  );
  protected setVisibility(visibility: StickerPackVisibility) {
    this.value.update((value) => ({ ...value, visibility }));
  }
  protected readonly validEmoji = computed(() => {
    if (!this.withEmoji()) return true;
    const value = this.value().emoji.trim();
    if (!value) return !!this.sticker() || !!this.name();
    const emojis = extractEmojiSequences(value);
    return emojis.length >= 1 && emojis.length <= 4 && emojis.join('') === value;
  });
  protected readonly fields = form(this.value, (fields) => {
    disabled(fields, () => this.busy());
    applyWhen(
      fields,
      () => !this.withEmoji(),
      (f) => {
        required(f.name);
        pattern(f.name, /\S/);
      },
    );
  });
  protected unchanged() {
    if (this.sticker()) return !this.stickerChanged();
    return (
      !this.withEmoji() &&
      !!this.initialName() &&
      this.name() === this.initialName() &&
      this.value().visibility === this.initialVisibility()
    );
  }
  protected readonly cannotSave = computed(
    () =>
      this.fields().disabled() ||
      this.fields().invalid() ||
      this.unchanged() ||
      this.saveDisabled() ||
      !this.validEmoji() ||
      !!this.nameError(),
  );
  protected submit() {
    if (this.cannotSave()) return;
    this.confirmed.emit({
      ...this.value(),
      name: this.name(),
      emoji: this.value().emoji.trim(),
    });
  }
}
