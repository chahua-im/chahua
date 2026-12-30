import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TranslocoPipe } from '@jsverse/transloco';
import {
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonItem,
  IonLabel,
  IonList,
  type InfiniteScrollCustomEvent,
} from '@ionic/angular';
import { peopleOutline } from 'ionicons/icons';
import { firstValueFrom, Subject, takeUntil } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import type { CommonGroup } from '../../../generated/rpc-models';
import type { SnowflakeID } from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { ConversationNavigation } from '../../conversations/conversation-navigation';
import { fillScrollViewport } from '../../scrolling/fill-scroll-viewport';
import { SessionStore } from '../../session/session-store';
import { LoadError } from '../../ui/load-error/load-error';
import { ChatAvatar } from '../chat-avatar/chat-avatar';
import { ChatStore, isGroupReadDenial } from '../chat-store';
import { DetailEmpty } from '../detail-empty';
import { DetailListSkeleton } from '../detail-list-skeleton';

@Component({
  selector: 'app-common-groups',
  imports: [
    ChatAvatar,
    DetailEmpty,
    DetailListSkeleton,
    LoadError,
    TranslocoPipe,
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonItem,
    IonLabel,
    IonList,
  ],
  template: `
    @if (groups()?.length) {
      <ion-list>
        @for (group of groups(); track group.id) {
          <ion-item [button]="true" [detail]="true" (click)="navigation.openCommonGroup(group.id)">
            <app-chat-avatar
              class="outlined"
              slot="start"
              [size]="40"
              [entry]="{ avatar: group.avatar, title: group.name }"
            />
            <ion-label>{{ group.name }}</ion-label>
          </ion-item>
        }
      </ion-list>
    }
    @if (cursor() != null && !error()) {
      <ion-infinite-scroll threshold="100px" (ionInfinite)="more($event)">
        <ion-infinite-scroll-content />
      </ion-infinite-scroll>
    }
    @if (error()) {
      <app-load-error compact [message]="'common.loadFailed' | transloco" (retry)="load(retryMore)" />
    } @else if (!groups()) {
      <app-detail-list-skeleton />
    } @else if (!groups()?.length) {
      <app-detail-empty [icon]="people" message="chats.details.noCommonGroups" />
    }
  `,
})
export class CommonGroups {
  readonly uid = input.required<number>();
  readonly active = input(true);
  readonly loaded = output<{ groups: CommonGroup[]; version: number }>();
  protected readonly navigation = inject(ConversationNavigation);
  protected readonly people = peopleOutline;
  private readonly api = inject(RpcApi);
  private readonly store = inject(ChatStore);
  private readonly destroy = inject(DestroyRef);
  private readonly session = inject(SessionStore);
  private readonly account = computed(() => this.session.user()?.uid);
  private readonly scope = computed(() => ({ uid: this.uid(), account: this.account() }));
  protected readonly groups = linkedSignal({
    source: this.scope,
    computation: (): CommonGroup[] | undefined => undefined,
  });
  protected readonly cursor = linkedSignal({
    source: this.scope,
    computation: (): SnowflakeID | undefined => undefined,
  });
  protected readonly error = signal(false);
  private readonly loading = signal(false);
  private readonly cancel = new Subject<void>();
  private requested?: ReturnType<typeof this.scope>;
  private version = 0;
  protected retryMore = false;

  constructor() {
    fillScrollViewport(this.loading, this.error, this.cursor, () => this.load(true));
    effect(() => {
      if (this.active() && this.scope() !== this.requested) untracked(() => void this.load());
    });
    this.store.membershipChanges$.pipe(takeUntilDestroyed()).subscribe(({ chatId, uid, removed }) => {
      if (uid != null && uid !== this.uid()) return;
      if (removed) this.groups.update((groups) => groups?.filter((group) => group.id !== chatId));
      this.refresh();
    });
    inject(Connection)
      .resync$.pipe(takeUntilDestroyed())
      .subscribe((reason) => {
        if (reason === ResyncReason.Connected) this.refresh();
      });
  }

  private refresh() {
    this.requested = undefined;
    this.version++;
    this.cancel.next();
    if (this.active()) void this.load();
  }

  protected async more(event: InfiniteScrollCustomEvent) {
    try {
      await this.load(true);
    } finally {
      await event.target.complete();
    }
  }

  protected async load(more = false) {
    if (!this.active() || (more && (this.loading() || this.cursor() == null))) return;
    const scope = this.scope();
    const request = ++this.version;
    this.requested = scope;
    this.retryMore = more;
    this.loading.set(true);
    this.error.set(false);
    const current = () => !this.destroy.destroyed && request === this.version && this.scope() === scope;
    const version = this.store.snapshot();
    // Preserve the entire visible range while replacing an older snapshot after reconnecting.
    const target = more ? 0 : (this.groups()?.length ?? 0);
    const groups = more ? [...this.groups()!] : [];
    let after = more ? this.cursor() : undefined;
    try {
      do {
        const page = await firstValueFrom(
          this.api.users
            .listCommonGroups({ uid: scope.uid, after, limit: 50 })
            .pipe(takeUntil(this.cancel), takeUntilDestroyed(this.destroy)),
        );
        if (!current()) return;
        groups.push(...page.groups);
        after = page.nextCursor;
        if (!this.active() && after != null && groups.length < target) {
          this.requested = undefined;
          return;
        }
      } while (after != null && groups.length < target);
      this.groups.set(groups);
      this.cursor.set(after);
      if (after == null) this.loaded.emit({ groups, version });
    } catch (error) {
      if (!current()) return;
      if (isGroupReadDenial(error)) {
        this.groups.set([]);
        this.cursor.set(undefined);
        this.loaded.emit({ groups: [], version });
      }
      this.error.set(true);
    } finally {
      if (current()) this.loading.set(false);
    }
  }
}
