import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { Component, DestroyRef, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TranslocoPipe } from '@jsverse/transloco';
import {
  IonContent,
  IonIcon,
  IonLabel,
  IonSegment,
  IonSegmentButton,
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonList,
  IonSpinner,
  type InfiniteScrollCustomEvent,
} from '@ionic/angular';
import { chatbubblesOutline, flame } from 'ionicons/icons';
import { firstValueFrom, Subject, takeUntil } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { ThreadOrder, type MessageResponse, type SnowflakeID } from '../../../generated/models';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { MessagePreview } from '../../messages/message-preview/message-preview';
import { Heat, threadHeat } from '../../messages/thread-discovery';
import { BlockedGroupMessages } from '../blocked-group-messages';
import { ChatListItem } from '../chat-list-item/chat-list-item';
import { DetailEmpty } from '../detail-empty';
import { DetailListSkeleton } from '../detail-list-skeleton';
import { LoadError } from '../../ui/load-error/load-error';

@Component({
  selector: 'app-chat-threads',
  host: { class: 'detail-list' },
  templateUrl: './chat-threads.html',
  styles: `
    .topic-meta,
    .last-reply {
      display: flex;
      align-items: baseline;
    }
    .topic-meta {
      gap: 0.3em;
    }
    .last-reply {
      color: var(--ion-color-medium);
    }
    .last-reply .author {
      flex: none;
      max-width: 40%;
    }
    .last-reply app-message-preview {
      margin-inline-start: 0.3em;
    }
    .topic-meta .author,
    .last-reply .author,
    .last-reply app-message-preview {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    ion-icon {
      vertical-align: middle;
    }
  `,
  imports: [
    IonIcon,
    IonLabel,
    IonSegment,
    IonSegmentButton,
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonList,
    IonSpinner,
    DetailEmpty,
    DetailListSkeleton,
    LoadError,
    ChatListItem,
    MessagePreview,
    TranslocoPipe,
  ],
})
export class ChatThreads {
  protected readonly blocks = inject(BlockedGroupMessages);
  readonly group = input.required<boolean>();
  readonly chatId = input.required<SnowflakeID>();
  protected readonly items = signal<MessageResponse[]>([]);
  protected readonly Order = ThreadOrder;
  protected readonly order = signal(ThreadOrder.recent);
  protected readonly failedOrder = signal<ThreadOrder | undefined>(undefined);
  // Keep timestamps and cursor consistent with the visible rows while switching.
  protected readonly displayedOrder = signal(ThreadOrder.recent);
  private readonly segment = viewChild.required(IonSegment);
  protected readonly Heat = Heat;
  protected readonly flame = flame;
  protected readonly chatbubblesOutline = chatbubblesOutline;
  protected readonly heat = signal(new Map<SnowflakeID, Heat>());
  protected readonly cursor = signal<string | undefined>(undefined);
  protected readonly loaded = signal(false);
  protected readonly loading = signal(false);
  protected readonly error = signal(false);
  protected readonly retryable = signal(true);
  protected readonly opening = signal(false);
  protected readonly openFailed = signal(false);
  protected retryMore = false;
  private readonly content = inject(IonContent, { optional: true });
  private readonly api = inject(RpcApi);
  private readonly navigation = inject(ConversationNavigation);
  private readonly destroy = inject(DestroyRef);
  private readonly cancel = new Subject<void>();
  private version = 0;

  constructor() {
    effect((onCleanup) => {
      this.chatId();
      this.version++;
      this.items.set([]);
      this.cursor.set(undefined);
      this.loaded.set(false);
      this.retryable.set(true);
      this.error.set(false);
      this.loading.set(false);
      this.displayedOrder.set(ThreadOrder.recent);
      this.order.set(ThreadOrder.recent);
      this.failedOrder.set(undefined);
      untracked(() => void this.load());
      onCleanup(() => {
        this.version++;
        this.cancel.next();
      });
    });
    effect((onCleanup) => {
      if (!this.group()) {
        this.heat.set(new Map());
        return;
      }
      const roots = this.items();
      let timer: ReturnType<typeof setTimeout>;
      const update = () => {
        const now = Date.now();
        const badges = new Map<SnowflakeID, Heat>();
        let next = Infinity;
        for (const root of roots) {
          const activity = root.threadInfo?.activity;
          if (!activity) continue;
          const { heat, until } = threadHeat(activity, now);
          if (heat === Heat.Normal) continue;
          badges.set(root.id, heat);
          next = Math.min(next, until);
        }
        this.heat.set(badges);
        if (next !== Infinity) timer = setTimeout(update, next - now);
      };
      update();
      onCleanup(() => clearTimeout(timer));
    });
  }

  protected sort(order: unknown) {
    if (order !== ThreadOrder.newest && order !== ThreadOrder.recent && order !== ThreadOrder.mostReplies) return;
    if (order === this.order()) return;
    this.cancel.next();
    this.order.set(order);
    if (this.failedOrder() !== order) this.failedOrder.set(undefined);
    if (this.loaded() && order === this.displayedOrder()) {
      this.version++;
      this.loading.set(false);
      return;
    }
    void this.load();
  }

  protected async more(event: InfiniteScrollCustomEvent) {
    try {
      await this.load(true);
    } finally {
      await event.target.complete();
    }
  }
  protected async load(more = false) {
    const cursor = this.cursor();
    if (more && (this.loading() || cursor == null)) return;
    const version = ++this.version;
    const order = this.order();
    this.loading.set(true);
    this.error.set(false);
    this.retryMore = more;
    this.retryable.set(true);
    try {
      const page = await firstValueFrom(
        this.api.threads
          .listForChat({
            chatId: this.chatId(),
            limit: 50,
            cursor: more && cursor != null ? cursor : undefined,
            order,
            includeLastReply: true,
          })
          .pipe(takeUntil(this.cancel), takeUntilDestroyed(this.destroy)),
      );
      if (version !== this.version || this.destroy.destroyed) return;
      this.items.update((items) => {
        if (!more) return page.threads;
        // A topic can move across the cursor when replies arrive or are recalled.
        const seen = new Set(items.map((root) => root.id));
        return [...items, ...page.threads.filter((root) => !seen.has(root.id))];
      });
      if (order !== this.displayedOrder()) void this.content?.scrollToTop();
      this.displayedOrder.set(order);
      this.failedOrder.set(undefined);
      this.cursor.set(page.nextCursor);
      this.loaded.set(true);
    } catch (error) {
      if (version === this.version && !this.destroy.destroyed) {
        const retryable = !(
          error instanceof RpcError &&
          [RpcErrorCode.Unauthorized, RpcErrorCode.Forbidden, RpcErrorCode.NotFound, RpcErrorCode.Gone].includes(
            error.code,
          )
        );
        const displayed = this.displayedOrder();
        if (retryable && this.loaded() && order !== displayed) {
          this.order.set(displayed);
          // Ionic already selected the tab, even if the request failed before change detection.
          this.segment().value = displayed;
          this.failedOrder.set(order);
          return;
        }
        this.failedOrder.set(undefined);
        if (!retryable) {
          this.loaded.set(false);
          this.items.set([]);
          this.cursor.set(undefined);
        }
        this.retryable.set(retryable);
        this.error.set(true);
      }
    } finally {
      if (version === this.version) this.loading.set(false);
    }
  }

  protected async open(root: MessageResponse) {
    if (this.opening()) return;
    this.opening.set(true);
    this.openFailed.set(false);
    try {
      await this.navigation.open(root.chatId, root.id);
    } catch {
      if (!this.destroy.destroyed) this.openFailed.set(true);
    } finally {
      this.opening.set(false);
    }
  }
}
