import { Router } from '@angular/router';
import { Component, computed, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TranslocoPipe } from '@jsverse/transloco';
import {
  IonButton,
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonItem,
  IonLabel,
  IonList,
  IonSpinner,
  type InfiniteScrollCustomEvent,
} from '@ionic/angular';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  AttachmentState,
  ChatAttachmentKindFilter,
  type ChatAttachmentResponse,
  type SnowflakeID,
} from '../../../generated/models';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { openMediaViewer } from '../../messages/media-viewer/media-viewer';
import { mediaKind, MediaKind } from '../../messages/message-attachments/media-kind';
import { fillScrollViewport } from '../../scrolling/fill-scroll-viewport';
import { LoadError } from '../../ui/load-error/load-error';
@Component({
  selector: 'app-chat-attachments',
  templateUrl: './chat-attachments.html',
  styleUrl: './chat-attachments.scss',
  imports: [
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonLabel,
    IonItem,
    IonList,
    IonButton,
    IonSpinner,
    LoadError,
    TranslocoPipe,
  ],
})
export class ChatAttachments {
  readonly chatId = input.required<SnowflakeID>();
  readonly threadId = input<SnowflakeID>();
  protected readonly Kind = ChatAttachmentKindFilter;
  readonly kind = input(ChatAttachmentKindFilter.image);
  protected readonly items = signal<ChatAttachmentResponse[]>([]);
  protected readonly cursor = signal<SnowflakeID | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly locating = signal<SnowflakeID | undefined>(undefined);
  protected readonly locateFailed = signal(false);
  protected readonly opening = signal<SnowflakeID | undefined>(undefined);
  protected readonly openFailed = signal(false);
  protected readonly error = signal(false);
  private readonly api = inject(RpcApi);
  private readonly navigation = inject(ConversationNavigation);
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);
  private readonly scope = computed(() => ({
    chatId: this.chatId(),
    threadId: this.threadId(),
    kind: this.kind(),
  }));
  private version = 0;
  constructor() {
    fillScrollViewport(this.loading, this.error, this.cursor, () => this.load(true));
    effect(() => {
      this.opening.set(undefined);
      this.locating.set(undefined);
      this.openFailed.set(false);
      this.locateFailed.set(false);
      void this.load();
    });
  }
  protected async more(event: InfiniteScrollCustomEvent) {
    try {
      await this.load(true);
    } finally {
      await event.target.complete();
    }
  }
  protected async load(more = false) {
    if (more && (this.loading() || this.cursor() == null)) return;
    const version = ++this.version;
    if (!more) {
      this.items.set([]);
      this.cursor.set(undefined);
    }
    this.loading.set(true);
    this.error.set(false);
    try {
      const page = await firstValueFrom(
        this.api.attachments
          .listForChat({
            ...this.scope(),
            limit: 36,
            before: more ? this.cursor() : undefined,
          })
          .pipe(takeUntilDestroyed(this.destroy)),
      );
      if (version !== this.version) return;
      this.items.update((items) => (more ? [...items, ...page.attachments] : page.attachments));
      this.cursor.set(page.olderCursor);
    } catch {
      if (version === this.version) this.error.set(true);
    } finally {
      if (version === this.version) this.loading.set(false);
    }
  }
  protected async view(item: ChatAttachmentResponse, event?: Event) {
    event?.preventDefault();
    if (this.opening()) return;
    const scope = this.scope();
    this.opening.set(item.id);
    this.openFailed.set(false);
    try {
      const message = await firstValueFrom(
        this.api.messages
          .get({ chatId: scope.chatId, messageId: item.messageId })
          .pipe(takeUntilDestroyed(this.destroy)),
      );
      if (this.destroy.destroyed || this.scope() !== scope) return;
      const media = message.attachments
        .map((attachment) => ({ ...attachment, kind: mediaKind(attachment.kind) }))
        .filter((attachment) => attachment.kind === MediaKind.Image || attachment.kind === MediaKind.Video);
      const initial = media.findIndex((attachment) => attachment.id === item.id);
      if (
        message.attachments.some(
          (attachment) => attachment.id === item.id && attachment.state === AttachmentState.unavailable,
        )
      ) {
        this.items.update((items) => items.filter((attachment) => attachment.id !== item.id));
      } else if (message.isDeleted) {
        await openMediaViewer(this.router, [{ ...item, kind: mediaKind(item.kind) }], 0);
      } else if (initial < 0) {
        this.items.update((items) => items.filter((attachment) => attachment.id !== item.id));
      } else {
        await openMediaViewer(this.router, media, initial);
      }
    } catch {
      if (!this.destroy.destroyed && this.scope() === scope) this.openFailed.set(true);
    } finally {
      if (this.scope() === scope) this.opening.set(undefined);
    }
  }
  protected async locate(item: ChatAttachmentResponse) {
    if (this.locating()) return;
    const scope = this.scope();
    this.locating.set(item.id);
    this.locateFailed.set(false);
    try {
      let threadId = scope.threadId;
      if (threadId == null) {
        const message = await firstValueFrom(
          this.api.messages
            .get({ chatId: scope.chatId, messageId: item.messageId })
            .pipe(takeUntilDestroyed(this.destroy)),
        );
        if (this.destroy.destroyed || this.scope() !== scope) return;
        threadId = message.replyRootId;
      }
      await this.navigation.open(scope.chatId, threadId, item.messageId);
    } catch {
      if (!this.destroy.destroyed && this.scope() === scope) this.locateFailed.set(true);
    } finally {
      if (this.scope() === scope) this.locating.set(undefined);
    }
  }
}
