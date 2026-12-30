import { ManagedGroups } from '../managed-groups';
import { computed, DestroyRef, effect, inject, Service, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { finalize } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { GroupRole, ServerWsMessageType, type PendingInviteChat, type SnowflakeID } from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { decodeId } from '../../api/snowflake-id';
import { MessageSync } from '../../messages/message-sync';
import { SessionStore } from '../../session/session-store';
import { DetailView } from '../chat-details/detail-view';

export function joinReviewPath(chatId: SnowflakeID) {
  return '/chats/chat/' + decodeId(chatId) + '/info?view=' + DetailView.Review;
}

@Service()
export class JoinRequestInbox {
  private readonly api = inject(RpcApi);
  private readonly connection = inject(Connection);
  private readonly session = inject(SessionStore);
  private readonly uid = computed(() => this.session.user()?.uid);
  private readonly removedDuringLoad = new Set<SnowflakeID>();
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);
  private timer?: ReturnType<typeof setTimeout>;
  private loading = false;
  private queued = false;
  private readonly managed = inject(ManagedGroups);
  private readonly started = signal(false);
  private readonly result = signal<{ uid: number; chats: PendingInviteChat[] } | undefined>(undefined);
  private readonly errorUid = signal<number | undefined>(undefined);
  private revision = 0;
  readonly chats = computed(() => (this.result()?.uid === this.uid() ? this.result()?.chats : undefined));
  readonly error = computed(() => this.errorUid() != null && this.errorUid() === this.uid());
  readonly initialLoad = computed(
    () => this.started() && this.connection.connected() && this.managed.hasAny() && !this.chats() && !this.error(),
  );
  readonly count = computed(() => this.chats()?.reduce((total, chat) => total + chat.count, 0) ?? 0);

  constructor() {
    effect(() => {
      const uid = this.uid();
      if (!this.started()) return;
      untracked(() => {
        this.revision++;
        this.cancelTimer();
        this.loading = this.queued = false;
        this.result.set(undefined);
        this.errorUid.set(undefined);
        if (uid != null && this.managed.hasAny()) this.refresh();
      });
    });
    this.destroy.onDestroy(() => this.cancelTimer());
    this.connection.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      if (reason === ResyncReason.Connected ? this.managed.hasAny() : this.error()) this.refresh();
    });
    inject(MessageSync)
      .revoked$.pipe(takeUntilDestroyed())
      .subscribe(({ chatId }) => this.removeChat(chatId));
    this.connection.events$.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (this.uid() == null) return;
      if (event.type === ServerWsMessageType.inviteJoinRequestsChanged) {
        this.managed.add(event.payload.chatId);
        this.schedule(3000);
      } else if (event.type === ServerWsMessageType.memberSpeakingModeChanged && event.payload.uid === this.uid()) {
        const { chatId, role } = event.payload;
        if (role === GroupRole.admin) {
          this.managed.add(chatId);
          this.refresh();
        } else this.removeChat(chatId);
      }
    });
  }

  discoveredAdmin(chatId: SnowflakeID) {
    if (this.uid() == null || this.managed.has(chatId)) return;
    const first = !this.managed.hasAny();
    this.managed.add(chatId);
    if (first) this.refresh();
  }

  start() {
    this.started.set(true);
  }

  refresh() {
    this.cancelTimer();
    this.schedule(0);
  }

  private cancelTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay: number) {
    if (!this.started() || this.timer != null) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.load();
    }, delay);
  }

  private load() {
    const uid = this.uid();
    if (uid == null || !this.connection.connected()) return;
    if (this.loading) {
      this.queued = true;
      return;
    }
    this.loading = true;
    const revision = this.revision;
    const current = () => this.uid() === uid && this.revision === revision;
    this.removedDuringLoad.clear();
    this.errorUid.set(undefined);
    this.api.invites
      .pendingChats()
      .pipe(
        takeUntilDestroyed(this.destroy),
        finalize(() => {
          if (!current() || this.destroy.destroyed) return;
          this.loading = false;
          if (this.queued) {
            this.queued = false;
            this.refresh();
          }
        }),
      )
      .subscribe({
        next: ({ chats }) => {
          if (!current()) return;
          const remaining = chats.filter((chat) => !this.removedDuringLoad.has(chat.chatId));
          this.managed.add(...remaining.map((chat) => chat.chatId));
          this.result.set({ uid, chats: remaining });
        },
        error: () => {
          if (current() && this.managed.hasAny()) this.errorUid.set(uid);
        },
      });
  }

  removeChat(chatId: SnowflakeID) {
    this.managed.remove(chatId);
    if (!this.managed.hasAny()) {
      this.cancelTimer();
      this.queued = false;
      this.errorUid.set(undefined);
    }
    if (this.loading) this.removedDuringLoad.add(chatId);
    this.result.update(
      (result) => result && { ...result, chats: result.chats.filter((chat) => chat.chatId !== chatId) },
    );
  }

  countFor(chatId: SnowflakeID) {
    return this.chats()?.find((chat) => chat.chatId === chatId)?.count ?? 0;
  }

  open(chatId: SnowflakeID) {
    return this.router.navigateByUrl(joinReviewPath(chatId));
  }
}
