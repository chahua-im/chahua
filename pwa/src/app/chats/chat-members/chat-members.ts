import { profileRoute } from '../../navigation/profile-route';
import { ChatAvatar } from '../chat-avatar/chat-avatar';
import { RouterLink } from '@angular/router';
import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import {
  AlertController,
  IonButton,
  IonIcon,
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonItem,
  IonLabel,
  IonList,
  IonNote,
  IonPopover,
  IonSearchbar,
  IonSpinner,
  IonToast,
  type InfiniteScrollCustomEvent,
} from '@ionic/angular';
import { firstValueFrom, Subject, takeUntil } from 'rxjs';
import { ellipsisVertical } from 'ionicons/icons';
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
import { confirmMemberRemoval, type DeleteMessages } from '../member-management';
import { SpeakingModeSelect } from '../speaking-mode-select';
import { fillScrollViewport } from '../../scrolling/fill-scroll-viewport';
import { LoadError } from '../../ui/load-error/load-error';
import { SessionStore } from '../../session/session-store';

@Component({
  selector: 'app-chat-members',
  templateUrl: './chat-members.html',
  imports: [
    RouterLink,
    IonButton,
    IonIcon,
    IonPopover,
    IonSearchbar,
    IonToast,
    ChatAvatar,
    LoadError,
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonNote,
    IonList,
    IonItem,
    IonLabel,
    IonSpinner,
    TranslocoPipe,
    SpeakingModeSelect,
  ],
})
export class ChatMembers {
  protected readonly profileRoute = profileRoute;
  readonly chatId = input.required<SnowflakeID>();
  readonly canManage = input(false);
  protected readonly Role = GroupRole;
  protected readonly Mode = SpeakingMode;
  private readonly store = inject(ChatStore);
  private readonly realtime = inject(Connection);
  protected readonly moreIcon = ellipsisVertical;
  private readonly session = inject(SessionStore);
  protected readonly currentUid = computed(() => this.session.user()?.uid);
  private readonly api = inject(RpcApi);
  private readonly alerts = inject(AlertController);
  private readonly transloco = inject(TranslocoService);
  private readonly menu = viewChild.required<IonPopover>('menu');
  private readonly failure = viewChild.required<IonToast>('failure');
  private readonly destroy = inject(DestroyRef);
  private readonly scope = computed(() => ({ chatId: this.chatId(), uid: this.currentUid() }));
  protected readonly query = linkedSignal({ source: this.scope, computation: () => '' });
  private readonly searchQuery = computed(() => this.query().trim());
  private readonly search = computed(() => ({ scope: this.scope(), q: this.searchQuery() }));
  private requestedSearch?: ReturnType<typeof this.search>;
  private readonly cancelLoad = new Subject<void>();
  protected readonly selectedUid = linkedSignal<number | undefined>(() => {
    this.scope();
    this.canManage();
    return undefined;
  });
  protected readonly selected = computed(() => this.members().find((member) => member.uid === this.selectedUid()));
  protected readonly pending = linkedSignal<number | undefined>(() => {
    this.scope();
    return undefined;
  });
  private version = 0;
  private memberRevision = 0;
  private refreshPending = false;
  private readonly memberUpdates = linkedSignal(() => {
    this.scope();
    return new Map<number, { state?: Pick<MemberResponse, 'role' | 'speakingMode'>; revision: number }>();
  });
  protected readonly members = linkedSignal({ source: this.scope, computation: (): MemberResponse[] => [] });
  protected readonly cursor = linkedSignal({ source: this.scope, computation: (): number | undefined => undefined });
  protected readonly loading = signal(false);
  protected readonly error = signal(false);
  protected readonly busy = computed(() => this.loading() || this.pending() != null);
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
      if (this.pending() != null) this.refreshPending = true;
      else void this.load(false, true);
    });
    fillScrollViewport(this.busy, this.error, this.cursor, () => this.load(true));
    effect(() => {
      const search = this.search();
      if (this.pending() != null) return;
      untracked(() => {
        if (search !== this.requestedSearch) void this.load();
      });
    });
  }
  protected openMenu(event: MouseEvent, member: MemberResponse) {
    event.preventDefault();
    event.stopPropagation();
    if (this.busy() || !this.canManage() || member.uid === this.currentUid()) return;
    this.selectedUid.set(member.uid);
    void this.menu().present(event);
  }
  protected changeRole(member: MemberResponse) {
    return this.perform(member, { role: member.role === GroupRole.admin ? GroupRole.member : GroupRole.admin });
  }
  protected async changeSpeakingMode(member: MemberResponse, mode: SpeakingMode | undefined) {
    if (!mode || member.role === GroupRole.admin || this.busy() || !this.canManage()) return;
    const scope = this.scope();
    this.pending.set(member.uid);
    void this.menu().dismiss();
    try {
      await this.store.setMemberSpeakingMode(scope.chatId, member.uid, mode);
    } catch {
      if (this.isCurrent(scope)) void this.failure().present();
    } finally {
      if (this.isCurrent(scope)) this.finishOperation();
    }
  }
  private finishOperation() {
    this.pending.set(undefined);
    if (this.refreshPending) {
      this.refreshPending = false;
      void this.load(false, true);
    }
  }
  protected async remove(member: MemberResponse) {
    const scope = this.scope();
    await this.menu().dismiss();
    const action = await confirmMemberRemoval(this.alerts, this.transloco, member);
    if (action && this.isCurrent(scope)) await this.perform(member, action);
  }
  private isCurrent(scope: ReturnType<typeof this.scope>) {
    return !this.destroy.destroyed && this.scope() === scope;
  }
  private async perform(member: MemberResponse, action: { role: GroupRole } | { deleteMessages?: DeleteMessages }) {
    if (this.busy() || !this.canManage() || member.uid === this.currentUid()) return;
    const scope = this.scope();
    this.pending.set(member.uid);
    void this.menu().dismiss();
    try {
      if ('role' in action) await this.store.setMemberRole(scope.chatId, member.uid, action.role);
      else await this.store.removeMember(scope.chatId, member.uid, action.deleteMessages);
    } catch {
      if (this.isCurrent(scope)) void this.failure().present();
    } finally {
      if (this.isCurrent(scope)) this.finishOperation();
    }
  }
  protected async more(event: InfiniteScrollCustomEvent) {
    try {
      await this.load(true);
    } finally {
      await event.target.complete();
    }
  }
  protected async load(more = false, refresh = false) {
    if (this.pending() != null) return;
    if (more && (this.loading() || this.cursor() == null)) return;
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
    try {
      const loaded: MemberResponse[] = [];
      let cursor = more ? this.cursor() : undefined;
      do {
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
        loaded.push(...page.members);
        cursor = page.nextCursor;
      } while (cursor != null && loaded.length < targetCount);
      const members = loaded.flatMap((member) => {
        const latest = this.memberUpdates().get(member.uid);
        if (!latest || latest.revision <= revision) return [member];
        return latest.state ? [{ ...member, ...latest.state }] : [];
      });
      this.members.update((items) => (more ? [...items, ...members] : members));
      this.cursor.set(cursor);
    } catch {
      if (version === this.version) this.error.set(true);
    } finally {
      if (version === this.version) this.loading.set(false);
    }
  }
}
