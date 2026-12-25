import { computed, DestroyRef, effect, EnvironmentInjector, inject, linkedSignal, untracked } from '@angular/core';
import { chatbubblesOutline, flame, pinOutline } from 'ionicons/icons';
import { decodeId, type SnowflakeID } from '../../api/snowflake-id';
import { MessageSync } from '../../messages/message-sync';
import { Heat, type LiveThread } from '../../messages/thread-discovery';
import { AccountStorage, AccountStore } from '../../storage/account-storage';
import { LoadResult } from '../conversation-store';
import type { ConversationPins } from './pins';
import type { ConversationScope } from './scope';

interface Round {
  ids: SnowflakeID[];
  index: number;
}

/** Preserve this turn across edits and append arrivals without reordering the round. */
function reconcileRound(items: LiveThread[], previous?: Round): Round {
  const pending = new Set(items.map((t) => t.threadRootId));
  if (!previous) return { ids: [...pending], index: 0 };
  const index = previous.ids.slice(0, previous.index).filter((id) => pending.has(id)).length;
  const ids = previous.ids.filter((id) => pending.delete(id));
  ids.push(...pending);
  return index < ids.length ? { ids, index } : { ids: items.map((t) => t.threadRootId), index: 0 };
}

export class GroupStatus {
  private readonly storage = inject(AccountStorage);
  readonly discovery = inject(MessageSync).discovery;
  readonly icons = { chatbubblesOutline, flame, pinOutline };
  readonly Heat = Heat;
  readonly group = computed(() => this.scope.isGroup() && !this.scope.threadId() && this.scope.accessible());
  readonly href = computed(() => '/chats/chat/' + decodeId(this.scope.id()) + '/active-threads');
  private readonly key = computed(() => `groupStatus:${decodeId(this.scope.id())}` as const);
  readonly folded = computed(() =>
    this.storage.read(AccountStore.Preferences, this.key(), {
      pins: false,
      threads: false,
      foldedThroughPinId: undefined,
    }),
  );

  toggle(section: 'pins' | 'threads', latestPinId?: SnowflakeID) {
    const value = this.folded();
    this.storage.set(
      AccountStore.Preferences,
      this.key(),
      section === 'pins'
        ? { ...value, pins: !value.pins, foldedThroughPinId: latestPinId }
        : { ...value, threads: !value.threads },
    );
  }

  watchPins(pins: ConversationPins) {
    effect(() => {
      if (!this.scope.active() || !this.group() || !this.idle()) return;
      const status = this.folded();
      if (!status.pins) return;
      const latest = pins.latestPinId();
      // Without a baseline, only a live addition can be identified as new.
      if (status.foldedThroughPinId === undefined && (latest == null || latest !== pins.pins().lastAddedId())) {
        if (pins.loadResult() === LoadResult.Success) {
          this.storage.set(AccountStore.Preferences, this.key(), { ...status, foldedThroughPinId: latest ?? null });
        }
        return;
      }
      if (latest == null || (status.foldedThroughPinId != null && latest <= status.foldedThroughPinId)) return;
      pins.selectPin(latest);
      this.toggle('pins');
    });
  }

  private readonly live = this.discovery.bind(
    () => this.scope.id(),
    () => this.scope.active() && this.group(),
  );
  readonly items = computed(() => (this.group() ? (this.live() ?? []) : []));
  readonly heated = computed(() => this.items().some((item) => item.heat !== Heat.Normal));
  readonly rowVisible = linkedSignal({
    source: () => ({ group: this.group(), id: this.scope.id(), idle: this.idle(), visible: !!this.items().length }),
    computation: ({ group, id, idle, visible }, prev): boolean =>
      group && (!idle && prev?.source.id === id ? prev.value : visible),
  });
  readonly round = linkedSignal({
    source: () => ({ uid: this.scope.accountUid(), id: this.scope.id(), items: this.items() }),
    computation: ({ id, uid, items }, prev): Round =>
      reconcileRound(items, prev?.source.id === id && prev.source.uid === uid ? prev.value : undefined),
  });
  private readonly root = computed(() => this.round().ids[this.round().index]);
  readonly current = computed(() => this.items().find((t) => t.threadRootId === this.root()));
  private readonly showing = computed(() => this.rowVisible() && !this.folded().threads && this.scope.active());
  readonly hovering = linkedSignal({ source: this.showing, computation: () => false });
  private readonly pressed = linkedSignal({ source: this.showing, computation: () => false });
  private startX = 0;
  private pressedId?: SnowflakeID;
  private swiped = false;
  private readonly playing = computed(
    () =>
      this.showing() &&
      this.scope.stateWatchVisible() &&
      this.idle() &&
      !this.covered() &&
      this.items().length > 1 &&
      !this.hovering() &&
      !this.pressed(),
  );

  constructor(
    private readonly scope: ConversationScope,
    private readonly idle: () => boolean,
    private readonly covered: () => boolean,
  ) {
    const rotation = effect(
      (cleanup) => {
        const id = this.root();
        if (id == null || !this.playing()) return;
        const seconds = 6 + (untracked(this.current)?.heat ?? Heat.Normal);
        const timer = setTimeout(() => this.advance(1), seconds * 1000);
        cleanup(() => clearTimeout(timer));
      },
      { injector: inject(EnvironmentInjector), manualCleanup: true },
    );
    inject(DestroyRef).onDestroy(() => rotation.destroy());
  }

  private advance(step: number) {
    const { ids, index } = this.round();
    if (ids.length < 2) return;
    const next = index + step;
    if (next < ids.length) {
      this.round.set({ ids, index: next < 0 ? ids.length - 1 : next });
      return;
    }
    const fresh = reconcileRound(this.items());
    // A newly hot last item must not also take the first turn of the next round.
    if (fresh.ids[0] === ids[index]) fresh.ids.push(fresh.ids.shift()!);
    this.round.set(fresh);
  }

  press(event: PointerEvent) {
    if (!event.isPrimary) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.startX = event.clientX;
    this.pressedId = this.root();
    this.swiped = false;
    this.pressed.set(true);
  }

  release(event: PointerEvent) {
    if (!event.isPrimary || !this.pressed()) return;
    this.pressed.set(false);
    const dx = event.clientX - this.startX;
    this.swiped = event.type === 'pointercancel' || Math.abs(dx) > 32;
    if (event.type === 'pointerup' && this.swiped) this.advance(dx < 0 ? 1 : -1);
  }

  canOpen(event: MouseEvent, item: LiveThread) {
    return event.detail === 0 || (!this.swiped && this.pressedId === item.threadRootId);
  }
}
