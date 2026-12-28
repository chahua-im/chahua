import { profileRoute } from '../../navigation/profile-route';
import { ChatAvatar } from '../chat-avatar/chat-avatar';
import { RouterLink } from '@angular/router';
import { Component, DestroyRef, computed, effect, inject, input, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TranslocoPipe } from '@jsverse/transloco';
import {
  IonContent,
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonItem,
  IonLabel,
  IonList,
  IonNote,
  IonSearchbar,
  type InfiniteScrollCustomEvent,
} from '@ionic/angular';
import { firstValueFrom, Subject, takeUntil } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  GroupRole,
  SpeakingMode,
  UserSearchMode,
  type MemberResponse,
  type SnowflakeID,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { ChatStore } from '../chat-store';
import { fillScrollViewport } from '../../scrolling/fill-scroll-viewport';
import { DetailListSkeleton } from '../detail-list-skeleton';
import { DetailEmpty } from '../detail-empty';
import { LoadError } from '../../ui/load-error/load-error';
import { SessionStore } from '../../session/session-store';

@Component({
  selector: 'app-chat-members',
  host: { class: 'detail-list' },
  templateUrl: './chat-members.html',
  imports: [
    RouterLink,
    IonSearchbar,
    ChatAvatar,
    DetailListSkeleton,
    DetailEmpty,
    LoadError,
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonNote,
    IonList,
    IonItem,
    IonLabel,
    TranslocoPipe,
  ],
})
export class ChatMembers {
  protected readonly profileRoute = profileRoute;
  readonly chatId = input.required<SnowflakeID>();
  readonly active = input(true);
  private refreshPending = false;
  protected readonly canManage = computed(() => this.store.get(this.chatId())?.myRole === GroupRole.admin);
  protected readonly Role = GroupRole;
  protected readonly Mode = SpeakingMode;
  private readonly store = inject(ChatStore);
  private readonly realtime = inject(Connection);
  private readonly session = inject(SessionStore);
  private readonly currentUid = computed(() => this.session.user()?.uid);
  private readonly content = inject(IonContent, { optional: true });
  private readonly api = inject(RpcApi);
  private readonly destroy = inject(DestroyRef);
  private readonly scope = computed(() => ({ chatId: this.chatId(), uid: this.currentUid() }));
  protected readonly query = linkedSignal({ source: this.scope, computation: () => '' });
  private readonly searchQuery = computed(() => this.query().trim());
  private readonly search = computed(() => ({ scope: this.scope(), q: this.searchQuery() }));
  private readonly loaded = linkedSignal({ source: this.search, computation: () => false });
  protected readonly initialLoad = computed(() => this.loading() && !this.members().length && !this.loaded());
  private requestedSearch?: ReturnType<typeof this.search>;
  private readonly cancelLoad = new Subject<void>();
  private version = 0;
  private memberRevision = 0;
  private readonly memberUpdates = linkedSignal(() => {
    this.scope();
    return new Map<number, { state?: Pick<MemberResponse, 'role' | 'speakingMode'>; revision: number }>();
  });
  protected readonly members = linkedSignal({ source: this.scope, computation: (): MemberResponse[] => [] });
  protected readonly cursor = linkedSignal({ source: this.scope, computation: (): number | undefined => undefined });
  protected readonly loading = signal(false);
  protected readonly error = signal(false);
  constructor() {
    this.store.memberChanges$.pipe(takeUntilDestroyed()).subscribe(({ chatId, uid, state }) => {
      if (chatId !== this.chatId()) return;
      this.memberUpdates().set(uid, { state, revision: ++this.memberRevision });
      this.members.update((members) =>
        state
          ? members.map((member) => (member.uid === uid ? { ...member, ...state } : member))
          : members.filter((member) => member.uid !== uid),
      );
    });
    this.realtime.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      if (reason === ResyncReason.Foreground && this.realtime.connected()) return;
      if (this.active()) void this.load(false, true);
      else this.refreshPending = true;
    });
    fillScrollViewport(this.loading, this.error, this.cursor, () => this.load(true));
    effect(() => {
      if (!this.active()) return;
      const search = this.search();
      untracked(() => {
        if (search !== this.requestedSearch) void this.load();
        else if (this.refreshPending) void this.load(false, true);
      });
    });
  }
  protected async more(event: InfiniteScrollCustomEvent) {
    try {
      await this.load(true);
    } finally {
      await event.target.complete();
    }
  }
  protected async load(more = false, refresh = false) {
    if (!this.active() || (more && (this.loading() || this.cursor() == null))) return;
    this.refreshPending = false;
    const version = ++this.version;
    const revision = this.memberRevision;
    const targetCount = refresh ? this.members().length : 0;
    const search = this.search();
    this.requestedSearch = search;
    this.cancelLoad.next();
    if (!more) {
      this.cursor.set(undefined);
    }
    this.loading.set(true);
    this.error.set(false);
    let readVersion: number;
    try {
      const loaded: MemberResponse[] = [];
      let cursor = more ? this.cursor() : undefined;
      do {
        readVersion = this.store.snapshot();
        const page = await firstValueFrom(
          this.api.groups
            .listMembers({
              chatId: search.scope.chatId,
              limit: 40,
              q: search.q || undefined,
              mode: UserSearchMode.autocomplete,
              after: cursor,
            })
            .pipe(takeUntil(this.cancelLoad), takeUntilDestroyed(this.destroy)),
        );
        if (version !== this.version || search !== this.search()) return;
        if (page.canManageMembers === false)
          this.store.acceptManagementDenial(search.scope.chatId, readVersion, GroupRole.member);
        loaded.push(...page.members);
        cursor = page.nextCursor;
        if (!this.active() && cursor != null && loaded.length < targetCount) {
          this.refreshPending = true;
          return;
        }
      } while (cursor != null && loaded.length < targetCount);
      const members = loaded.flatMap((member) => {
        const latest = this.memberUpdates().get(member.uid);
        if (!latest || latest.revision <= revision) return [member];
        return latest.state ? [{ ...member, ...latest.state }] : [];
      });
      if (!more && !refresh && this.members().length) void this.content?.scrollToTop();
      this.loaded.set(true);
      this.members.update((items) => (more ? [...items, ...members] : members));
      this.cursor.set(cursor);
    } catch (error) {
      if (version !== this.version || search !== this.search()) return;
      this.store.acceptGroupReadError(search.scope.chatId, readVersion!, error);
      this.error.set(true);
    } finally {
      if (version === this.version) this.loading.set(false);
    }
  }
}
