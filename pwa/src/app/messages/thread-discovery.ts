import { computed, DestroyRef, effect, EnvironmentInjector, inject, signal, untracked } from '@angular/core';
import type { ActiveThread, MessageSyncBatch, ThreadActivity, ThreadDiscoverySnapshot } from '../../generated/models';
import { RpcApi } from '../../generated/rpc-api';
import type { SnowflakeID } from '../api/snowflake-id';
import { toMessagePreview } from './message-change';

export enum Heat {
  Normal,
  Warm,
  Hot,
}
export type LiveThread = ActiveThread & { heat: Heat };

export function threadHeat(activity: ThreadActivity, now: number) {
  const end = Date.parse(activity.activeUntil);
  const hot = activity.hotUntil ? Date.parse(activity.hotUntil) : 0;
  const warm = activity.warmUntil ? Date.parse(activity.warmUntil) : 0;
  if (end > now && hot > now) return { heat: Heat.Hot, until: Math.min(end, hot) };
  if (end > now && warm > now) return { heat: Heat.Warm, until: Math.min(end, warm) };
  return { heat: Heat.Normal, until: end };
}

function byRecent(a: LiveThread, b: LiveThread) {
  return Date.parse(b.activity.lastReplyAt) - Date.parse(a.activity.lastReplyAt) || a.threadRootId - b.threadRootId;
}

/** A single group projection, shared by the conversation and its retained list page. */
export class ThreadDiscovery {
  private readonly api = inject(RpcApi);
  private readonly owners = new Set<object>();
  private readonly account = signal(0);
  private readonly chat = signal<SnowflakeID | undefined>(undefined);
  private readonly items = signal<LiveThread[] | undefined>(undefined);
  private readonly byRoot = new Map<SnowflakeID, ActiveThread>();
  readonly failed = signal(false);
  readonly loading = signal(false);
  private offset = 0;
  private expiry?: ReturnType<typeof setTimeout>;
  private serial = 0;
  private pending?: number;
  private ready = false;
  private watching?: SnowflakeID;
  private continuous = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.disconnect();
      clearTimeout(this.expiry);
    });
  }

  bind(id: () => SnowflakeID, visible: () => boolean) {
    const owner = {};
    // Ionic detaches cached pages before their visibility change reaches view effects.
    const binding = effect(
      (cleanup) => {
        this.account();
        if (!visible()) return;
        const chatId = id();
        untracked(() => this.watch(owner, chatId));
        cleanup(() => {
          this.owners.delete(owner);
          // Ionic can transfer ownership to the list in the same render pass.
          queueMicrotask(() => {
            if (!this.owners.size) this.stop();
          });
        });
      },
      { injector: inject(EnvironmentInjector), manualCleanup: true },
    );
    inject(DestroyRef).onDestroy(() => binding.destroy());
    return computed(() => (this.chat() === id() ? this.items() : undefined));
  }

  private watch(owner: object, chatId: SnowflakeID) {
    this.owners.add(owner);
    if (this.chat() !== chatId) {
      this.clear();
      this.chat.set(chatId);
    }
    if (this.watching !== chatId || !this.continuous) this.retry();
  }

  private stop() {
    const chatId = this.watching;
    this.continuous = false;
    this.cancel();
    this.watching = undefined;
    if (this.ready && chatId != null) {
      this.api.threadDiscovery
        .snapshot({ chatId, requestId: ++this.serial, stop: true })
        .subscribe({ error: () => {} });
    }
  }

  private cancel() {
    this.pending = undefined;
    this.loading.set(false);
  }

  private clear() {
    clearTimeout(this.expiry);
    this.cancel();
    this.continuous = false;
    this.failed.set(false);
    this.items.set(undefined);
    this.byRoot.clear();
  }

  disconnect() {
    this.ready = false;
    this.cancel();
  }

  reset() {
    this.disconnect();
    this.clear();
    this.watching = undefined;
    this.chat.set(undefined);
    this.owners.clear();
    this.account.update((n) => n + 1);
  }

  invalidate(chatId: SnowflakeID, revoked: boolean, purge: boolean) {
    if (this.chat() !== chatId) return;
    this.continuous = false;
    if (revoked) {
      this.clear();
      this.watching = undefined;
      return;
    }
    if (purge) {
      clearTimeout(this.expiry);
      this.items.set(undefined);
      this.byRoot.clear();
    }
    this.retry();
  }

  get resumeChatId() {
    return this.continuous && this.owners.size ? this.chat() : undefined;
  }

  resumed(resumedChat?: SnowflakeID) {
    this.ready = true;
    // The user may have navigated away after the final resume chunk was sent.
    if (resumedChat != null && !this.owners.size) {
      this.watching = resumedChat;
      this.stop();
      return;
    }
    if (!this.continuous) this.retry();
  }

  retry() {
    const chatId = this.chat();
    if (!this.ready || chatId == null || !this.owners.size || this.pending != null) return;
    const requestId = ++this.serial;
    this.watching = chatId;
    this.pending = requestId;
    this.loading.set(true);
    // The control acknowledgement always follows its snapshot event.
    const missing = () => {
      if (this.pending !== requestId) return;
      this.cancel();
      this.failed.set(true);
    };
    this.api.threadDiscovery.snapshot({ chatId, requestId }).subscribe({ error: missing, complete: missing });
  }

  receive(snapshot: ThreadDiscoverySnapshot, cursor?: string) {
    if (this.pending !== snapshot.requestId || this.chat() !== snapshot.chatId) return;
    this.cancel();
    if (snapshot.at == null || snapshot.at !== cursor) {
      if (snapshot.at == null) this.clear();
      this.failed.set(true);
      return;
    }
    this.offset = Date.parse(snapshot.serverNow) - Date.now();
    this.continuous = true;
    this.failed.set(false);
    this.update(snapshot.items);
  }

  apply({ chatId, changes }: MessageSyncBatch) {
    if (this.chat() !== chatId) return;
    if (!this.items()) return;
    let changed = false;
    for (const change of changes) {
      if (change.kind === 'delete') {
        if (change.threadRootId == null && this.byRoot.delete(change.messageId)) changed = true;
        continue;
      }
      const { message } = change;
      if (message.replyRootId != null) continue;
      const info = message.threadInfo;
      if (this.continuous && info?.activity) {
        this.byRoot.set(message.id, {
          threadRootId: message.id,
          rootPreview: message.isDeleted ? null : toMessagePreview(message),
          replyCount: info.replyCount,
          activity: info.activity,
        });
        changed = true;
      } else if (this.byRoot.delete(message.id)) changed = true;
    }
    if (changed) this.refreshTime();
  }

  refreshTime() {
    if (this.items()) this.update([...this.byRoot.values()]);
  }

  private update(items: ActiveThread[]) {
    clearTimeout(this.expiry);
    this.byRoot.clear();
    const now = Date.now() + this.offset;
    let deadline = Infinity;
    const live: LiveThread[] = [];
    for (const item of items) {
      const { heat, until } = threadHeat(item.activity, now);
      if (until <= now) continue;
      this.byRoot.set(item.threadRootId, item);
      deadline = Math.min(deadline, until);
      live.push({ ...item, heat });
    }
    this.items.set(live.sort(byRecent));
    if (live.length) this.expiry = setTimeout(() => this.refreshTime(), deadline - now);
  }
}
