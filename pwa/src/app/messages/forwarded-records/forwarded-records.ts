import { NgTemplateOutlet } from '@angular/common';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { Component, computed, DestroyRef, effect, ElementRef, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import {
  IonContent,
  IonButton,
  IonButtons,
  IonHeader,
  IonIcon,
  IonTitle,
  IonToolbar,
  IonSpinner,
  IonRouterOutlet,
  NavController,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { chevronBack, documentTextOutline } from 'ionicons/icons';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { ServerWsMessageType, type ForwardedMessagesResponse } from '../../../generated/models';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { Connection, ResyncReason } from '../../api/connection';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { MessageNavigation } from '../../conversations/conversation-navigation';
import { LoadError } from '../../ui/load-error/load-error';
import { SessionStore } from '../../session/session-store';
import { VoicePlayback } from '../voice-player/voice-playback';
import { RecordMessageList } from './record-message-list';
import { forwardedRecordContents } from './forwarded-record-content';

@Component({
  selector: 'app-forwarded-records',
  templateUrl: './forwarded-records.html',
  styleUrl: '../../conversations/conversation-header.scss',
  host: { class: 'ion-page' },
  imports: [
    RecordMessageList,
    ContentScrollbars,
    NgTemplateOutlet,
    LoadError,
    TranslocoPipe,
    IonContent,
    IonButton,
    IonButtons,
    IonHeader,
    IonIcon,
    IonTitle,
    IonToolbar,
    IonSpinner,
  ],
  styles: `
    ion-content {
      --background: var(--app-conversation-background);
    }
    .records-icon {
      font-size: 24px;
      flex-shrink: 0;
    }
  `,
})
export class ForwardedRecords {
  protected readonly recordsIcon = documentTextOutline;
  protected readonly backIcon = chevronBack;
  readonly chatId = input<SnowflakeID | undefined, string | undefined>(undefined, {
    alias: 'id',
    transform: (id) => (id ? encodeId(id) : undefined),
  });
  readonly messageId = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: (id) => (id ? encodeId(id) : undefined),
  });
  readonly savedId = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: (id) => (id ? encodeId(id) : undefined),
  });
  readonly bundleId = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: (id) => (id ? encodeId(id) : undefined),
  });
  private readonly api = inject(RpcApi);
  private readonly router = inject(Router);
  private readonly nav = inject(NavController);
  private readonly outlet = inject(IonRouterOutlet, { optional: true });
  protected readonly session = inject(SessionStore);
  private readonly playback = inject(VoicePlayback);
  private readonly connection = inject(Connection);
  private readonly metadata = inject(ChatStore);
  private readonly owner = computed(() => this.session.user()?.uid);
  protected readonly active = signal(true);
  private dirty = false;
  private version = 0;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly data = signal<ForwardedMessagesResponse | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  protected readonly unavailable = signal(false);
  protected readonly messages = computed(() => {
    const data = this.data();
    return data ? forwardedRecordContents(data) : [];
  });
  protected readonly backHref = computed(() => {
    const root =
      this.savedId() != null
        ? `/chats/saved/${decodeId(this.savedId()!)}/forwarded`
        : `/chats/chat/${decodeId(this.chatId()!)}/message/${decodeId(this.messageId()!)}/forwarded`;
    if (this.bundleId() != null) return root;
    return this.savedId() != null ? '/chats/saved' : `/chats/chat/${decodeId(this.chatId()!)}`;
  });
  protected back() {
    // Follow browser history; outlet.pop() navigates to another URL and adds a history entry.
    if (this.outlet?.canGoBack()) {
      this.nav.back();
    } else {
      const chatId = this.chatId();
      const messageId = this.messageId();
      const info =
        chatId != null && messageId != null && this.bundleId() == null
          ? new MessageNavigation(chatId, undefined, messageId)
          : undefined;
      void this.nav.navigateBack(this.backHref(), { replaceUrl: true, info });
    }
  }
  constructor() {
    effect(() => {
      this.chatId();
      this.messageId();
      this.savedId();
      this.bundleId();
      this.owner();
      untracked(() => {
        this.version++;
        this.data.set(undefined);
        this.loading.set(false);
        void this.load();
      });
    });
    effect((onCleanup) => {
      const chatId = this.chatId();
      if (this.active() && this.savedId() == null && chatId != null)
        onCleanup(this.metadata.watchReadStates([{ chatId }]));
    });
    this.connection.changes$.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (this.savedId() != null || event.payload.chatId !== this.chatId()) return;
      if (
        (event.type === ServerWsMessageType.messageDeleted && event.payload.id === this.messageId()) ||
        (event.type === ServerWsMessageType.messagesBulkDeleted && event.payload.messageIds.includes(this.messageId()!))
      )
        this.invalidate();
    });
    this.metadata.changes$.pipe(takeUntilDestroyed()).subscribe((change) => {
      if (
        this.savedId() == null &&
        change.kind === ChatChangeKind.Removed &&
        change.chatId === this.chatId() &&
        change.threadId == null
      )
        this.invalidate();
    });
    this.connection.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      if (reason === ResyncReason.Foreground && this.connection.connected() && !this.failed()) return;
      this.dirty = true;
      if (this.active()) this.refresh();
    });
  }
  ionViewWillEnter() {
    this.active.set(true);
    if (this.dirty) this.refresh();
  }
  ionViewWillLeave() {
    this.active.set(false);
    this.playback.pause();
  }
  private invalidate() {
    this.version++;
    this.data.set(undefined);
    this.loading.set(false);
    this.unavailable.set(true);
    this.failed.set(true);
    if (this.active()) this.playback.pause();
  }
  private refresh() {
    this.version++;
    this.loading.set(false);
    void this.load();
  }
  protected async load() {
    if (this.loading()) return;
    this.dirty = false;
    const version = this.version;
    this.loading.set(true);
    this.failed.set(false);
    this.unavailable.set(false);
    try {
      const savedId = this.savedId();
      const bundleId = this.bundleId();
      const request =
        savedId != null
          ? bundleId != null
            ? this.api.savedMessages.listForwardedBundleMessages({ savedMessageId: savedId, bundleId })
            : this.api.savedMessages.listForwardedMessages({ savedMessageId: savedId })
          : bundleId != null
            ? this.api.messages.listForwardedBundleMessages({
                chatId: this.chatId()!,
                messageId: this.messageId()!,
                bundleId,
              })
            : this.api.messages.listForwardedMessages({ chatId: this.chatId()!, messageId: this.messageId()! });
      const data = await firstValueFrom(request.pipe(takeUntilDestroyed(this.destroyRef)));
      if (!this.destroyRef.destroyed && version === this.version) this.data.set(data);
    } catch (error) {
      if (!this.destroyRef.destroyed && version === this.version) {
        if (
          error instanceof RpcError &&
          [RpcErrorCode.Forbidden, RpcErrorCode.NotFound, RpcErrorCode.Gone].includes(error.code)
        )
          this.invalidate();
        else this.failed.set(true);
      }
    } finally {
      if (!this.destroyRef.destroyed && version === this.version) this.loading.set(false);
    }
  }
  protected jump(id: SnowflakeID) {
    this.host.nativeElement
      .querySelector(`[data-message-id="${decodeId(id)}"]`)
      ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  protected child(bundleId: SnowflakeID) {
    const root =
      this.savedId() != null
        ? ['/chats/saved', decodeId(this.savedId()!), 'forwarded']
        : ['/chats/chat', decodeId(this.chatId()!), 'message', decodeId(this.messageId()!), 'forwarded'];
    void this.router.navigate([...root, decodeId(bundleId)]);
  }
}
