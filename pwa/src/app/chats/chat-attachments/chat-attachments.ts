import { Router } from '@angular/router';
import { Component, computed, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TranslocoPipe } from '@jsverse/transloco';
import {
  IonIcon,
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonItem,
  IonList,
  IonPopover,
  IonSpinner,
  IonToast,
  type InfiniteScrollCustomEvent,
} from '@ionic/angular';
import { documentOutline, documentsOutline, imagesOutline, playCircle, videocamOutline } from 'ionicons/icons';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  AttachmentState,
  ChatAttachmentKindFilter,
  type ChatAttachmentResponse,
  type SnowflakeID,
} from '../../../generated/models';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { MediaReveals } from '../../messages/media-reveals';
import { MediaSpoiler } from '../../messages/media-spoiler';
import { openMediaViewer } from '../../messages/media-viewer/media-viewer';
import { AttachmentDownloadUrl, injectIOSDownloads } from '../../messages/message-attachments/attachment-download';
import { DownloadingIcon } from '../../messages/message-attachments/downloading-icon';
import { FileSizePipe } from '../../messages/message-attachments/file-size.pipe';
import { OpenPdf } from '../../messages/message-attachments/open-pdf';
import { mediaKind, MediaKind } from '../../messages/message-attachments/media-kind';
import { fillScrollViewport } from '../../scrolling/fill-scroll-viewport';
import { LoadError } from '../../ui/load-error/load-error';
import { ContextPress } from '../../ui/context-press';
import { DetailEmpty } from '../detail-empty';

function fileRow(item: ChatAttachmentResponse) {
  const dot = item.fileName.lastIndexOf('.');
  const extension = dot > 0 ? item.fileName.slice(dot + 1) : '';
  return {
    item,
    preview: mediaKind(item.kind),
    extension,
    name: extension ? item.fileName.slice(0, dot) : item.fileName,
    type: item.kind.startsWith('audio/') ? 'audio' : extension.toLowerCase(),
  };
}

@Component({
  selector: 'app-chat-attachments',
  templateUrl: './chat-attachments.html',
  styleUrl: './chat-attachments.scss',
  imports: [
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonItem,
    IonList,
    IonPopover,
    IonIcon,
    IonSpinner,
    AttachmentDownloadUrl,
    DownloadingIcon,
    FileSizePipe,
    IonToast,
    LocalDatePipe,
    ContextPress,
    MediaSpoiler,
    DetailEmpty,
    OpenPdf,
    LoadError,
    TranslocoPipe,
  ],
})
export class ChatAttachments {
  readonly chatId = input.required<SnowflakeID | undefined>();
  readonly threadId = input<SnowflakeID>();
  protected readonly Kind = ChatAttachmentKindFilter;
  protected readonly MediaKind = MediaKind;
  protected readonly reveals = inject(MediaReveals);
  protected readonly menu = signal<{ item: ChatAttachmentResponse; event: MouseEvent } | undefined>(undefined);
  readonly kind = input(ChatAttachmentKindFilter.image);
  protected readonly items = signal<ChatAttachmentResponse[]>([]);
  protected readonly icons = { documentOutline, documentsOutline, imagesOutline, playCircle, videocamOutline };
  protected readonly fileMonths = computed(() => {
    const months = new Map<number, ReturnType<typeof fileRow>[]>();
    for (const item of this.items()) {
      const date = new Date(item.messageCreatedAt);
      const month = new Date(date.getFullYear(), date.getMonth()).getTime();
      const rows = months.get(month);
      if (rows) rows.push(fileRow(item));
      else months.set(month, [fileRow(item)]);
    }
    return Array.from(months, ([month, files]) => ({ month, files }));
  });
  protected readonly cursor = signal<SnowflakeID | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly notice = signal<string | undefined>(undefined);
  protected readonly download = injectIOSDownloads();
  protected readonly opening = signal<ChatAttachmentResponse | undefined>(undefined);
  protected readonly error = signal(false);
  private readonly api = inject(RpcApi);
  private readonly navigation = inject(ConversationNavigation);
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);
  private readonly scope = computed(() => {
    const chatId = this.chatId();
    return chatId == null ? undefined : { chatId, threadId: this.threadId(), kind: this.kind() };
  });
  private version = 0;
  constructor() {
    fillScrollViewport(this.loading, this.error, this.cursor, () => this.load(true));
    effect(() => {
      this.menu.set(undefined);
      this.opening.set(undefined);
      this.notice.set(undefined);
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
    const scope = this.scope();
    if (!scope) return;
    try {
      const page = await firstValueFrom(
        this.api.attachments
          .listForChat({
            ...scope,
            includeSender:
              scope.kind !== ChatAttachmentKindFilter.image && scope.kind !== ChatAttachmentKindFilter.video,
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
  protected attachmentKey(item: ChatAttachmentResponse) {
    // Forwarded messages can reference the same stored attachment.
    return `${item.messageId}/${item.id}`;
  }

  protected origin(item: ChatAttachmentResponse) {
    return {
      chatId: this.chatId(),
      messageId: item.messageId,
      sender: item.sender?.name,
      createdAt: item.messageCreatedAt,
    };
  }

  protected previewFile(event: MouseEvent, item: ChatAttachmentResponse, kind: MediaKind) {
    if (kind === MediaKind.Pdf) return;
    event.preventDefault();
    void this.view(item);
  }

  protected async view(item: ChatAttachmentResponse) {
    if (this.opening()) return;
    const scope = this.scope()!;
    this.opening.set(item);
    this.notice.set(undefined);
    const origin = this.origin(item);
    try {
      if (scope.kind === ChatAttachmentKindFilter.other) {
        await openMediaViewer(
          this.router,
          [
            {
              id: item.id,
              url: item.url,
              kind: mediaKind(item.kind),
              fileName: item.fileName,
              size: item.size,
              origin,
            },
          ],
          0,
        );
        return;
      }
      const message = await firstValueFrom(
        this.api.messages
          .get({ chatId: scope.chatId, messageId: item.messageId })
          .pipe(takeUntilDestroyed(this.destroy)),
      );
      if (this.destroy.destroyed || this.scope() !== scope) return;
      const media = message.attachments
        .map((attachment) => ({ ...attachment, kind: mediaKind(attachment.kind), origin }))
        .filter((attachment) => attachment.kind === MediaKind.Image || attachment.kind === MediaKind.Video);
      const initial = media.findIndex((attachment) => attachment.id === item.id);
      if (
        message.attachments.some(
          (attachment) => attachment.id === item.id && attachment.state === AttachmentState.unavailable,
        )
      ) {
        this.items.update((items) => items.filter((attachment) => attachment.id !== item.id));
      } else if (message.isDeleted) {
        await openMediaViewer(this.router, [{ ...item, kind: mediaKind(item.kind), origin }], 0);
      } else if (initial < 0) {
        this.items.update((items) => items.filter((attachment) => attachment !== item));
      } else {
        await openMediaViewer(this.router, media, initial);
      }
    } catch {
      if (!this.destroy.destroyed && this.scope() === scope) this.notice.set('chats.attachments.openFailed');
    } finally {
      if (this.scope() === scope) this.opening.set(undefined);
    }
  }
  protected async locate(item: ChatAttachmentResponse) {
    if (this.opening()) return;
    const scope = this.scope()!;
    this.opening.set(item);
    this.notice.set(undefined);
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
      if (!this.destroy.destroyed && this.scope() === scope) this.notice.set('chats.attachments.locateFailed');
    } finally {
      if (this.scope() === scope) this.opening.set(undefined);
    }
  }
}
