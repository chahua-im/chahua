import { computed, effect, inject, linkedSignal, Service, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MessageType, type MessageResponse } from '../../generated/models';
import { RpcApi } from '../../generated/rpc-api';
import { Connection } from '../api/connection';
import { SessionStore } from '../session/session-store';
import { AccountStorage, AccountStore } from '../storage/account-storage';

type Preview = Pick<MessageResponse, 'sender' | 'messageType'> & { isDeleted?: boolean };

@Service()
export class BlockedGroupMessages {
  private readonly storage = inject(AccountStorage);
  private readonly session = inject(SessionStore);
  private readonly connection = inject(Connection);
  private readonly api = inject(RpcApi);
  readonly enabled = computed(() => this.storage.read(AccountStore.Preferences, 'hideBlockedGroupMessages', false));
  private readonly account = computed(() => this.session.user()?.uid);
  private readonly blocked = linkedSignal({
    source: this.account,
    computation: (): ReadonlySet<number> | undefined => undefined,
  });
  private readonly revision = signal(0);
  private pending?: Map<number, boolean>;
  readonly failed = signal(false);
  // On a cold start the first history page may beat blocks.list. Never show
  // unfiltered content while that initial snapshot is pending.
  readonly waiting = computed(() => this.enabled() && !this.blocked() && !this.failed() && this.connection.connected());
  readonly activeIds = computed(() => (this.enabled() ? this.blocked() : undefined));

  constructor() {
    this.connection.resync$.pipe(takeUntilDestroyed()).subscribe(() => this.refresh());
    effect((cleanup) => {
      const account = this.account();
      this.revision();
      this.failed.set(false);
      if (account == null || !this.enabled() || !this.connection.connected()) return;
      // Apply local changes confirmed while this snapshot was in flight.
      const changes = new Map<number, boolean>();
      this.pending = changes;
      const request = this.api.blocks.list().subscribe({
        next: ({ blocks }) => {
          if (account !== this.account()) return;
          const ids = new Set(blocks.map(({ user }) => user.uid));
          for (const [uid, blocked] of changes) {
            if (blocked) ids.add(uid);
            else ids.delete(uid);
          }
          this.blocked.update((current) =>
            current?.size === ids.size && [...ids].every((uid) => current.has(uid)) ? current : ids,
          );
          this.pending = undefined;
        },
        error: () => {
          this.failed.set(true);
          this.pending = undefined;
        },
      });
      cleanup(() => {
        request.unsubscribe();
        this.pending = undefined;
      });
    });
  }

  setEnabled(value: boolean) {
    // When enabling from Labs the currently visible history can stay mounted.
    if (value && !this.blocked()) this.blocked.set(new Set());
    this.storage.set(AccountStore.Preferences, 'hideBlockedGroupMessages', value);
  }

  refresh() {
    this.revision.update((version) => version + 1);
  }

  setBlocked(uid: number, blocked: boolean) {
    this.pending?.set(uid, blocked);
    if (!this.enabled() && !this.blocked()) return;
    const ids = new Set(this.blocked());
    if (blocked) ids.add(uid);
    else ids.delete(uid);
    this.blocked.set(ids);
  }

  hidesThreadPreview(message: Preview) {
    return (this.enabled() && !this.activeIds()) || this.hides(message);
  }

  hides(message: Preview) {
    return (
      !message.isDeleted &&
      message.messageType !== MessageType.system &&
      this.activeIds()?.has(message.sender.uid) === true
    );
  }
}
