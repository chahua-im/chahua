import { PanelModalMotion } from '../../navigation/panel-motion';
import { NgTemplateOutlet } from '@angular/common';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import {
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
  computed,
  afterNextRender,
  Injector,
  untracked,
} from '@angular/core';
import { IonContent, IonModal, IonHeader, IonToolbar, IonTitle, IonButtons, IonSpinner } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { first, map, of, type Observable, type Subscription } from 'rxjs';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { RpcApi } from '../../../generated/rpc-api';
import type { SnowflakeID } from '../../../generated/models';
import type { ChatPickerTarget } from '../../chats/chat-picker/chat-picker';
import { ChatStore } from '../../chats/chat-store';
import { LoadError } from '../../ui/load-error/load-error';
import { ModalButton } from '../../ui/modal-button';
import { RecordMessageList, type RecordMessage } from '../forwarded-records/record-message-list';
import { forwardedRecordContents } from '../forwarded-records/forwarded-record-content';

import type { ForwardPreview } from './forward-preview';

interface RecordLocation {
  messageId: SnowflakeID;
  bundleId?: SnowflakeID;
}

interface Frame {
  messages: RecordMessage[];
  scrollTop: number;
  location?: RecordLocation;
}

@Component({
  selector: 'app-forward-details',
  imports: [
    PanelModalMotion,
    IonContent,
    IonModal,
    IonHeader,
    IonToolbar,
    IonTitle,
    IonButtons,
    IonSpinner,
    TranslocoPipe,
    RecordMessageList,
    ContentScrollbars,
    NgTemplateOutlet,
    LoadError,
    ModalButton,
  ],
  template: `
    <ion-modal
      appPanelMotion="child"
      class="forward-details-modal"
      [isOpen]="open()"
      [canDismiss]="canDismiss"
      (didPresent)="position()"
      (willDismiss)="dismissing()"
      (didDismiss)="closed.emit()"
    >
      <ng-template>
        <ion-header>
          <ion-toolbar>
            @if (canGoBack()) {
              <ion-buttons slot="start">
                <app-modal-button back (pressed)="back()" />
              </ion-buttons>
            }
            <ion-title>{{
              (forwardPreview() || frames().length > 1 ? 'messages.forward.records' : 'messages.forward.recent')
                | transloco
            }}</ion-title>
            <ion-buttons slot="end">
              <app-modal-button (pressed)="close()" />
            </ion-buttons>
          </ion-toolbar>
        </ion-header>
        <ion-content
          class="message-viewport"
          appScrollbars
          [scrollEvents]="true"
          (ionScrollStart)="records.onScrollStart()"
          (ionScroll)="records.trackScroll()"
          (ionScrollEnd)="records.onScrollEnd()"
        >
          <app-record-message-list
            #records
            [messages]="frames().at(-1)?.messages ?? []"
            [recentChatKind]="forwardPreview() ? undefined : target().kind"
            [preview]="true"
            [active]="open()"
            [hideMessages]="loading() || failed()"
            (bundleOpened)="child($event)"
          />
          <ng-container [ngTemplateOutlet]="records.fixed()" />
          @if (loading()) {
            <div class="page-loading"><ion-spinner /></div>
          }
          @if (failed()) {
            <app-load-error
              [message]="
                (unavailable() ? 'messages.forward.recordsUnavailable' : 'conversation.loadFailed') | transloco
              "
              [retryable]="!unavailable()"
              (retry)="load(pendingLocation)"
            />
          }
        </ion-content>
      </ng-template>
    </ion-modal>
  `,
  styles: `
    ion-content {
      --background: var(--app-conversation-background);
    }
    ion-modal {
      --width: min(760px, 100vw);
      --height: min(820px, 90dvh);
    }
    @media (max-width: 767px) {
      ion-modal {
        --width: 100%;
        --height: 100%;
        --border-radius: 0;
      }
    }
  `,
})
export class ForwardDetails {
  readonly forwardPreview = input<ForwardPreview>();
  readonly target = input.required<ChatPickerTarget>();
  readonly closed = output<void>();
  readonly sourceUnavailable = output<void>();
  private readonly api = inject(RpcApi);
  private readonly metadata = inject(ChatStore);
  private readonly injector = inject(Injector);
  private readonly modal = viewChild(IonModal);
  private readonly destroyRef = inject(DestroyRef);
  private readonly content = viewChild(IonContent);
  protected readonly open = signal(true);
  protected readonly frames = signal<Frame[]>([]);
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  protected readonly unavailable = signal(false);
  private readonly chatId = computed(() => this.target().chatId);
  private readonly threadId = computed(() => this.target().threadId);
  private readonly targetAccessible = computed(() =>
    this.forwardPreview()
      ? this.metadata.isAccessible(this.forwardPreview()!.source.chatId)
      : this.metadata.isAccessible(this.chatId(), this.threadId()),
  );
  protected readonly canGoBack = computed(
    () => this.frames().length > 1 || ((this.loading() || this.failed()) && this.frames().length > 0),
  );
  protected readonly canDismiss = (_data?: unknown, role?: string) => {
    if (role === 'close' || role === 'navigate' || role === 'parent-dismissed' || role === 'parent-removed')
      return true;
    if (this.canGoBack()) {
      this.back();
      return false;
    }
    return true;
  };
  protected pendingLocation?: RecordLocation;
  private read?: Subscription;
  constructor() {
    this.destroyRef.onDestroy(() => this.read?.unsubscribe());
    effect(() => {
      if (!this.forwardPreview()) {
        this.chatId();
        this.threadId();
      }
      untracked(() => this.load());
    });
    effect(() => {
      if (this.targetAccessible() || (!this.forwardPreview() && untracked(this.frames).length > 0)) return;
      this.read?.unsubscribe();
      this.frames.set([]);
      this.loading.set(false);
      this.failed.set(true);
      this.unavailable.set(true);
    });
  }
  protected load(location?: RecordLocation) {
    if (!this.open() || !this.targetAccessible()) return;
    this.read?.unsubscribe();
    this.pendingLocation = location;
    this.loading.set(true);
    this.failed.set(false);
    this.unavailable.set(false);

    const preview = this.forwardPreview();
    let loadedLocation = location;
    let records: Observable<RecordMessage[]>;
    if (preview?.records && !location) {
      records = of(preview.records);
    } else if (preview) {
      loadedLocation = location ?? { messageId: preview.source.id };
      const { messageId, bundleId } = loadedLocation;
      const chatId = preview.source.chatId;
      const page =
        bundleId == null
          ? this.api.messages.listForwardedMessages({ chatId, messageId })
          : this.api.messages.listForwardedBundleMessages({ chatId, messageId, bundleId });
      records = page.pipe(map(forwardedRecordContents));
    } else {
      const { chatId, threadId } = this.target();
      records = this.api.messages
        .list({ chatId, threadId, max: 20 })
        .pipe(map((page) => [...page.messages].sort((a, b) => a.id - b.id)));
    }
    this.read = records.pipe(first()).subscribe({
      next: (messages) => {
        const frame = { messages, scrollTop: preview ? 0 : -1, location: loadedLocation };
        this.frames.update((frames) => (location == null ? [frame] : [...frames, frame]));
        this.loading.set(false);
        afterNextRender(() => this.position(), { injector: this.injector });
      },
      error: (error: unknown) => {
        this.loading.set(false);
        this.failed.set(true);
        this.unavailable.set(
          error instanceof RpcError &&
            [RpcErrorCode.Forbidden, RpcErrorCode.NotFound, RpcErrorCode.Gone].includes(error.code),
        );
        if (this.unavailable()) this.frames.set([]);
        if (preview && this.unavailable()) this.sourceUnavailable.emit();
      },
    });
  }
  protected async child(message: RecordMessage) {
    const frame = this.frames().at(-1);
    const parent = frame?.location;
    if (!this.forwardPreview() || this.loading() || message.forwardedBundleId == null || message.id == null) return;
    const location = parent
      ? { messageId: parent.messageId, bundleId: message.forwardedBundleId }
      : { messageId: message.id };
    const element = await this.content()?.getScrollElement();
    if (this.destroyRef.destroyed || !this.open() || frame !== this.frames().at(-1)) return;
    this.frames.update((frames) =>
      frames.map((frame, i) => (i === frames.length - 1 ? { ...frame, scrollTop: element?.scrollTop ?? 0 } : frame)),
    );
    this.load(location);
  }
  protected back() {
    this.read?.unsubscribe();
    const pending = this.loading() || this.failed();
    this.loading.set(false);
    this.failed.set(false);
    this.unavailable.set(false);
    if (!pending) this.frames.update((frames) => frames.slice(0, -1));
    afterNextRender(() => this.position(), { injector: this.injector });
  }
  protected position() {
    const frame = this.frames().at(-1);
    if (!frame || this.loading() || this.failed()) return;
    if (frame.scrollTop < 0) void this.content()?.scrollToBottom(0);
    else void this.content()?.scrollToPoint(undefined, frame.scrollTop, 0);
  }
  protected dismissing() {
    this.open.set(false);
    this.read?.unsubscribe();
  }
  protected close() {
    void this.modal()?.dismiss(undefined, 'close');
  }
}
