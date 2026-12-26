import { Component, computed, DestroyRef, effect, inject, input, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { IonButton, IonItem, IonLabel, IonList, IonSpinner, IonToast } from '@ionic/angular';
import { auditTime, firstValueFrom, Subject } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  InviteJoinRequestDecision,
  ServerWsMessageType,
  type InviteJoinRequestResponse,
  type SnowflakeID,
} from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcError, RpcErrorCode } from '../../api/rpc-error';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import { SessionStore } from '../../session/session-store';
import { LoadError } from '../../ui/load-error/load-error';
import { ChatAvatar } from '../chat-avatar/chat-avatar';
import { JoinRequestInbox } from './join-request-inbox';

@Component({
  selector: 'app-chat-invite-reviews',
  imports: [
    ChatAvatar,
    IonButton,
    IonItem,
    IonLabel,
    IonList,
    IonSpinner,
    IonToast,
    LoadError,
    LocalDatePipe,
    RouterLink,
    TranslocoPipe,
  ],
  templateUrl: './chat-invite-reviews.html',
  styles: `
    .verification-text {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
  `,
})
export class ChatInviteReviews {
  readonly chatId = input.required<SnowflakeID>();
  readonly active = input(true);
  private readonly api = inject(RpcApi);
  private readonly connection = inject(Connection);
  private readonly session = inject(SessionStore);
  private readonly inbox = inject(JoinRequestInbox);
  private readonly destroy = inject(DestroyRef);
  private readonly uid = computed(() => this.session.user()?.uid);
  private readonly scope = computed(() => ({ chatId: this.chatId(), uid: this.uid() }));
  private readonly removedDuringLoad = new Set<SnowflakeID>();
  protected readonly rows = linkedSignal<InviteJoinRequestResponse[] | undefined>(() => {
    this.scope();
    return undefined;
  });
  protected readonly loading = signal(false);
  protected readonly cursor = signal<string | undefined>(undefined);
  protected readonly failed = signal(false);
  protected readonly failureWasMore = signal(false);
  protected readonly working = signal<ReadonlyMap<SnowflakeID, InviteJoinRequestDecision>>(new Map());
  private readonly refreshes = new Subject<void>();
  protected readonly notice = signal<string | undefined>(undefined);
  protected readonly Decision = InviteJoinRequestDecision;
  private loadingVersion = 0;
  private refreshQueued = false;

  constructor() {
    effect(() => {
      this.scope();
      this.loadingVersion++;
      this.refreshQueued = false;
      this.loading.set(false);
      this.cursor.set(undefined);
      this.working.set(new Map());
      this.notice.set(undefined);
      this.failed.set(false);
    });
    effect(() => {
      this.scope();
      if (this.active())
        untracked(() => {
          if (!this.loading() && (this.refreshQueued || !this.rows() || this.failed())) void this.load();
        });
    });
    this.refreshes.pipe(auditTime(500), takeUntilDestroyed()).subscribe(() => {
      if (!this.active() || this.loading()) this.refreshQueued = true;
      else void this.load();
    });
    this.connection.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      if (reason !== ResyncReason.Foreground || this.failed()) this.refreshes.next();
    });
    this.connection.events$.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event.type === ServerWsMessageType.inviteJoinRequestsChanged && event.payload.chatId === this.chatId()) {
        this.refreshes.next();
      }
    });
  }

  protected async load(more = false) {
    if (more && this.loading()) return;
    this.refreshQueued = false;
    const version = ++this.loadingVersion;
    this.removedDuringLoad.clear();
    const scope = this.scope();
    this.loading.set(true);
    this.failed.set(false);
    this.failureWasMore.set(more);
    try {
      const response = await firstValueFrom(
        this.api.invites
          .listJoinRequests({
            chatId: scope.chatId,
            after: more ? this.cursor() : undefined,
            limit: 30,
          })
          .pipe(takeUntilDestroyed(this.destroy)),
      );
      if (version !== this.loadingVersion || scope !== this.scope()) return;
      const pending = response.requests.filter((entry) => !this.removedDuringLoad.has(entry.id));
      this.rows.update((rows) =>
        more ? [...(rows ?? []), ...pending.filter((entry) => !rows?.some((row) => row.id === entry.id))] : pending,
      );
      this.cursor.set(response.nextCursor);
    } catch (error) {
      if (version !== this.loadingVersion || scope !== this.scope() || this.destroy.destroyed) return;
      if (error instanceof RpcError && error.code === RpcErrorCode.Forbidden) {
        this.rows.set(undefined);
        this.cursor.set(undefined);
      }
      this.failed.set(true);
    } finally {
      if (version === this.loadingVersion && scope === this.scope()) {
        this.loading.set(false);
        if (this.refreshQueued && !this.destroy.destroyed && this.active()) void this.load();
      }
    }
  }

  protected async decide(id: SnowflakeID, decision: InviteJoinRequestDecision) {
    if (this.working().has(id)) return;
    const scope = this.scope();
    this.working.update((rows) => new Map([...rows, [id, decision]]));
    this.notice.set(undefined);
    try {
      await firstValueFrom(
        this.api.invites.decideJoinRequest({ requestId: id, decision }).pipe(takeUntilDestroyed(this.destroy)),
      );
      if (scope !== this.scope()) return;
      // The server also notifies the reviewer. Only the event triggers a refresh.
      this.remove(id);
    } catch (error) {
      if (scope !== this.scope() || this.destroy.destroyed) return;
      if (
        error instanceof RpcError &&
        (error.code === RpcErrorCode.Conflict ||
          error.code === RpcErrorCode.Gone ||
          error.code === RpcErrorCode.NotFound)
      ) {
        this.remove(id);
        this.inbox.refresh();
        this.refreshes.next();
        this.notice.set('chats.invites.alreadyReviewed');
      } else if (error instanceof RpcError && error.code === RpcErrorCode.Forbidden) {
        this.notice.set('chats.invites.reviewForbidden');
        this.rows.set(undefined);
        if (this.active()) void this.load();
      } else {
        this.notice.set('chats.invites.decisionFailed');
      }
    } finally {
      if (scope === this.scope()) this.working.update((rows) => new Map([...rows].filter(([row]) => row !== id)));
    }
  }

  private remove(id: SnowflakeID) {
    if (this.loading()) this.removedDuringLoad.add(id);
    this.rows.update((rows) => rows?.filter((row) => row.id !== id));
  }
}
