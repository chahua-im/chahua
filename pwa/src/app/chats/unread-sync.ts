import { computed, effect, inject, signal, untracked, type DestroyRef, type Signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, Subscription, type Observable } from 'rxjs';
import {
  GroupKind,
  UnreadCategory,
  type AdvanceReadResponse,
  type ConversationRef,
  type ConversationState,
  type NotificationSettingsResponse,
  type UnreadCollection,
  type UnreadState,
} from '../../generated/models';
import type { RpcApi } from '../../generated/rpc-api';
import { ResyncReason, type Connection } from '../api/connection';
import { RpcTransportError } from '../api/rpc-error';
import type { SnowflakeID } from '../api/snowflake-id';
import { MessageSync } from '../messages/message-sync';
import { Diagnostics } from '../pwa/diagnostics';
import type { SessionStore } from '../session/session-store';
import { notificationMuted } from './notification-setting';
import { BlockedGroupMessages } from './blocked-group-messages';
import { createUnreadEvents } from './unread-events';

const BATCH_SIZE = 100;
const DETAIL_LIMIT = 1024;
const COUNT_CAP = 1000;
const SNAPSHOT_RECOVERY_DELAY_MS = 1_000;
const categories = [UnreadCategory.group, UnreadCategory.dm, UnreadCategory.thread];
const key = ({ chatId, threadId }: ConversationRef) => `${chatId}:${threadId ?? ''}`;
const ref = ({ chatId, threadId }: ConversationRef): ConversationRef =>
  threadId == null ? { chatId } : { chatId, threadId };

// Revisions are canonical decimal strings, not Snowflake IDs or safe JS integers.
const older = (left: string, right: string) =>
  left.length < right.length || (left.length === right.length && left < right);

type Field = 'message' | 'reaction';
interface Entry {
  readonly scope: ConversationRef;
  readonly generation: number;
  readonly state?: UnreadState;
  readonly missing?: boolean;
  readonly stale?: boolean;
  readonly shared?: string;
  readonly message?: string;
  readonly reaction?: string;
}

function detail({ scope, state }: Entry): ConversationState {
  return {
    ...scope,
    accessible: state != null,
    lastReadMessageId: state?.lastReadMessageId ?? undefined,
    unreadCount: state?.unreadMessageCount ?? 0,
    unreadMentions: Number(state?.hasUnreadMention ?? false),
    unreadReactions: Number(state?.hasUnreadReaction ?? false),
  };
}

function contributes(state: UnreadState | undefined): state is UnreadState {
  return (
    state != null &&
    (state.category !== UnreadCategory.thread || state.subscribed === true) &&
    (state.unreadMessageCount > 0 || state.hasUnreadMention || state.hasUnreadReaction)
  );
}

/** Only contributing rows belong in the account map. The chat index bounds chat-wide mutations. */
class Contributions {
  readonly chats = new Map<SnowflakeID, Map<SnowflakeID | undefined, Entry>>();
  private readonly totals = categories.flatMap((category) =>
    [false, true].flatMap((archived) =>
      [false, true].map((muted) => ({
        category,
        archived,
        muted,
        messages: 0,
        conversations: 0,
        badgeConversations: 0,
        mentions: 0,
        reactions: 0,
      })),
    ),
  );

  get({ chatId, threadId }: ConversationRef): Entry | undefined {
    return this.chats.get(chatId)?.get(threadId ?? undefined);
  }

  set(scope: ConversationRef, entry?: Entry): boolean {
    const threadId = scope.threadId ?? undefined;
    let threads = this.chats.get(scope.chatId);
    const previous = threads?.get(threadId)?.state;
    const next = entry?.state;
    const contribution = contributes(next) ? next : undefined;
    const changed =
      previous?.category !== contribution?.category ||
      previous?.archived !== contribution?.archived ||
      previous?.muted !== contribution?.muted ||
      previous?.unreadMessageCount !== contribution?.unreadMessageCount ||
      previous?.hasUnreadMention !== contribution?.hasUnreadMention ||
      previous?.hasUnreadReaction !== contribution?.hasUnreadReaction;
    if (changed) {
      if (previous) this.add(previous, -1);
      if (contribution) this.add(contribution, 1);
    }
    if (entry && contribution) {
      if (!threads) {
        threads = new Map();
        this.chats.set(scope.chatId, threads);
      }
      threads.set(threadId, entry);
    } else if (threads?.delete(threadId) && !threads.size) this.chats.delete(scope.chatId);
    return changed;
  }

  private add(state: UnreadState, direction: 1 | -1) {
    const index = categories.indexOf(state.category) * 4 + Number(state.archived) * 2 + Number(state.muted);
    const total = this.totals[index];
    total.messages += direction * state.unreadMessageCount;
    total.conversations += direction * Number(state.unreadMessageCount > 0);
    if (
      !state.archived &&
      ((!state.muted && state.unreadMessageCount > 0) || state.hasUnreadMention || state.hasUnreadReaction)
    )
      total.badgeConversations += direction;
    total.mentions += direction * Number(state.hasUnreadMention);
    total.reactions += direction * Number(state.hasUnreadReaction);
  }

  collections(): UnreadCollection[] {
    return this.totals.map(
      ({ category, archived, muted, messages, conversations, badgeConversations, mentions, reactions }) => ({
        category,
        archived,
        muted,
        unreadMessageCount: Math.min(COUNT_CAP, messages),
        unreadConversationCount: conversations,
        badgeConversationCount: badgeConversations,
        hasUnreadMention: mentions > 0,
        hasUnreadReaction: reactions > 0,
      }),
    );
  }
}

interface Scan {
  readonly rows: Contributions;
  readonly touched: Map<string, ConversationRef>;
  readonly omitted: Map<string, { sharedRevision: string; personalRevision: string }>;
  readonly subscription: Subscription;
  readonly generation: number;
  complete: boolean;
  suppressSummary: boolean;
}

interface Selection {
  readonly scope: ConversationRef;
  readonly waiters: { resolve(state: ConversationState): void; reject(error: unknown): void }[];
  touched: boolean;
  calibration: boolean;
}

interface Watch {
  readonly uid: number | undefined;
  readonly refs: Map<string, ConversationRef>;
  readonly accept: (states: ConversationState[]) => void;
}

export interface UnreadSync {
  readonly collections: Signal<readonly UnreadCollection[] | undefined>;
  readonly available: Signal<boolean>;
  readonly loading: Signal<boolean>;
  readonly error: Signal<boolean>;
  readonly stateErrors: Signal<ReadonlySet<SnowflakeID>>;
  readonly changes$: Observable<ConversationState[]>;
  readonly rewound$: Observable<ConversationRef>;
  activate(): () => void;
  refresh(): void;
  retryStates(ids: readonly SnowflakeID[]): void;
  watch(refs: readonly ConversationRef[], accept: Watch['accept']): () => void;
  isFresh(scope: ConversationRef): boolean;
  select(scope: ConversationRef): Promise<ConversationState>;
  advanced(scope: ConversationRef, result: AdvanceReadResponse): void;
  invalidate(scope: ConversationRef): void;
  revoke(chatId: SnowflakeID): void;
  restore(chatId: SnowflakeID): void;
}

export function createUnreadSync(
  connection: Connection,
  session: SessionStore,
  rpc: RpcApi,
  destroy: DestroyRef,
  isGroup: (scope: ConversationRef) => boolean,
): UnreadSync {
  const messageSync = inject(MessageSync);
  const blocks = inject(BlockedGroupMessages);
  const diagnostics = inject(Diagnostics);
  const account = computed(() => session.user()?.uid);
  const summary = signal<{ uid: number; collections: readonly UnreadCollection[] } | undefined>(undefined);
  const collections = computed(() => {
    const value = summary();
    return value?.uid === account() ? value?.collections : undefined;
  });
  const available = computed(() => connection.connected() && connection.unreadSync());
  const loading = signal(false);
  const error = signal(false);
  const stateErrors = signal<ReadonlySet<SnowflakeID>>(new Set());
  const changes = new Subject<ConversationState[]>();
  const rewound = new Subject<ConversationRef>();
  const details = new Map<string, Entry>();
  const revoked = new Set<SnowflakeID>();
  const queued = new Map<string, Selection>();
  let notificationDefaults: NotificationSettingsResponse | undefined;
  let flight: Map<string, Selection> | undefined;
  let selectionSubscription: Subscription | undefined;
  let selected: Watch | undefined;
  let aggregate: Contributions | undefined;
  let scan: Scan | undefined;
  let uid: number | undefined;
  let generation = 0;
  let consumers = 0;
  let connected = false;
  let unsupported = false;
  let waitingForResume = false;
  let recoverOnInvalidation = false;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let selectionScheduled = false;
  let refreshScheduled = false;
  let summaryScheduled = false;
  let provisional = false;
  let destroyed = false;

  function negotiated() {
    return !destroyed && uid != null && uid === account() && available();
  }

  function activeWatch() {
    return selected?.uid === uid ? selected : undefined;
  }

  function entry(scope: ConversationRef): Entry | undefined {
    const id = key(scope);
    const known = details.get(id) ?? aggregate?.get(scope);
    if (!fresh(known) && !scan?.touched.has(id)) return scan?.rows.get(scope) ?? known;
    return known;
  }

  function fresh(old: Entry | undefined): old is Entry {
    return old?.generation === generation && !old.stale && (old.state != null || old.missing === true);
  }

  function publishSummary(next: readonly UnreadCollection[]) {
    if (uid != null && uid === account()) summary.set({ uid, collections: next });
  }

  function scheduleSummary() {
    if (summaryScheduled) return;
    summaryScheduled = true;
    queueMicrotask(() => {
      summaryScheduled = false;
      if (!destroyed && consumers && aggregate && !provisional) publishSummary(aggregate.collections());
    });
  }

  function remember(value: Entry) {
    const id = key(value.scope);
    details.delete(id);
    details.set(id, value);
    if (details.size > DETAIL_LIMIT) details.delete(details.keys().next().value!);
    if (aggregate?.set(value.scope, value)) scheduleSummary();
  }

  function deliver(states: ConversationState[]) {
    if (!states.length) return;
    clearStateErrors(states);
    changes.next(states);
    const watch = activeWatch();
    if (!watch) return;
    const visible = states.filter((state) => watch.refs.has(key(state)));
    if (visible.length) watch.accept(visible);
  }

  function clearStateErrors(states: readonly ConversationState[]) {
    if (!stateErrors().size) return;
    const next = new Set(stateErrors());
    for (const state of states) next.delete(state.threadId ?? state.chatId);
    if (next.size !== stateErrors().size) stateErrors.set(next);
  }

  function touch(scope: ConversationRef) {
    const id = key(scope);
    const pending = flight?.get(id);
    if (pending) pending.touched = true;
    scan?.touched.set(id, ref(scope));
    scheduleRecovery();
  }

  function queue(scope: ConversationRef, calibration = false, force = false) {
    const id = key(scope);
    let job = queued.get(id) ?? (!force ? flight?.get(id) : undefined);
    if (!job) {
      job = { scope: ref(scope), waiters: [], touched: false, calibration };
      queued.set(id, job);
    } else if (calibration) job.calibration = true;
    scheduleSelections();
    return job;
  }

  function invalidate(scope: ConversationRef) {
    if (!negotiated() || revoked.has(scope.chatId)) return;
    const old = entry(scope);
    touch(scope);
    if (old && !old.stale) remember({ ...old, stale: true });
    if (activeWatch()?.refs.has(key(scope)) || (consumers && aggregate && !waitingForResume) || flight?.has(key(scope)))
      queue(scope, true);
  }

  function chatScopes(chatId: SnowflakeID) {
    const scopes = new Map<string, ConversationRef>();
    const add = (scope: ConversationRef) => {
      if (scope.chatId === chatId) scopes.set(key(scope), scope);
    };
    add({ chatId });
    for (const value of aggregate?.chats.get(chatId)?.values() ?? []) add(value.scope);
    for (const value of scan?.rows.chats.get(chatId)?.values() ?? []) add(value.scope);
    for (const { scope } of details.values()) add(scope);
    for (const scope of activeWatch()?.refs.values() ?? []) add(scope);
    for (const { scope } of queued.values()) add(scope);
    for (const { scope } of flight?.values() ?? []) add(scope);
    return scopes.values();
  }

  function invalidateChat(chatId: SnowflakeID) {
    for (const scope of chatScopes(chatId)) invalidate(scope);
  }

  function revoke(chatId: SnowflakeID) {
    if (!negotiated() || revoked.has(chatId)) return;
    revoked.add(chatId);
    if (scan) scan.suppressSummary = true;
    const removed: ConversationState[] = [];
    for (const scope of chatScopes(chatId)) {
      const id = key(scope);
      touch(scope);
      scan?.touched.delete(id);
      scan?.rows.set(scope);
      const missing = { scope, generation, missing: true };
      remember(missing);
      live.calibrated(scope, undefined);
      const job = queued.get(id);
      queued.delete(id);
      const state = detail(missing);
      removed.push(state);
      for (const waiter of job?.waiters ?? []) waiter.resolve(state);
      const pending = flight?.get(id);
      for (const waiter of pending?.waiters.splice(0) ?? []) waiter.resolve(state);
    }
    if (provisional) {
      provisional = false;
      // Provisional totals cannot be adjusted if we do not know the revoked contribution.
      if (aggregate) publishSummary(aggregate.collections());
      else {
        summary.set(undefined);
        loading.set(scan != null);
      }
    }
    deliver(removed);
    maybeFinishScan();
  }

  function restore(chatId: SnowflakeID) {
    if (!negotiated() || !revoked.delete(chatId)) return;
    invalidateChat(chatId);
  }

  function mergeState(
    state: UnreadState,
    revision: string,
    old: Entry | undefined,
    shared?: string,
  ): Entry | undefined {
    if (notificationDefaults && state.threadId == null) {
      const kind = state.category === UnreadCategory.dm ? GroupKind.dm : GroupKind.group;
      const muted = notificationMuted(kind, state, notificationDefaults);
      if (muted !== state.muted) state = { ...state, muted };
    }
    const scope = ref(state);
    const previous = old?.generation === generation ? old : undefined;
    const sharedRevision = shared ?? previous?.shared;
    if (!previous) return { scope, state, generation, shared: sharedRevision, message: revision, reaction: revision };
    if (shared && previous.shared && older(shared, previous.shared)) return;
    const keepMessage = previous.message != null && older(revision, previous.message);
    const keepReaction = previous.reaction != null && older(revision, previous.reaction);
    if (!(keepMessage || keepReaction))
      return { scope, state, generation, shared: sharedRevision, message: revision, reaction: revision };
    diagnostics.record('unread.stale', { reason: 'revision' });
    const known = previous.state;
    if (!known) return;
    const merged = { ...state };
    if (keepMessage) {
      merged.lastReadMessageId = known.lastReadMessageId;
      merged.unreadMessageCount = known.unreadMessageCount;
      merged.hasUnreadMention = known.hasUnreadMention;
    }
    if (keepReaction) {
      merged.reactionsReadAt = known.reactionsReadAt;
      merged.hasUnreadReaction = known.hasUnreadReaction;
    }
    return {
      scope,
      generation,
      state: merged,
      shared: sharedRevision,
      message: keepMessage ? previous.message : revision,
      reaction: keepReaction ? previous.reaction : revision,
    };
  }

  const live = createUnreadEvents({
    tracks: (scope) => {
      if (revoked.has(scope.chatId)) return false;
      const id = key(scope);
      return (
        !!activeWatch()?.refs.has(id) ||
        queued.has(id) ||
        !!flight?.has(id) ||
        !!details.get(id)?.state ||
        !!aggregate?.get(scope) ||
        !!scan?.rows.get(scope) ||
        !!scan?.touched.has(id)
      );
    },
    get: (scope, allowStale) => {
      if (revoked.has(scope.chatId)) return undefined;
      const old = entry(scope);
      return old?.generation === generation && (allowStale || !old.stale) ? old.state : undefined;
    },
    patch: (scope, patch) => {
      if (revoked.has(scope.chatId)) return;
      const old = entry(scope);
      touch(scope);
      if (!old?.state) return;
      for (const field in patch) {
        const name = field as keyof UnreadState;
        if (old.state[name] === patch[name]) continue;
        const updated = { ...old, state: { ...old.state, ...patch } };
        remember(updated);
        if (fresh(updated)) deliver([detail(updated)]);
        break;
      }
    },
    personal: (scope: ConversationRef, field: Field, revision: string) => {
      if (revoked.has(scope.chatId)) return false;
      const old = entry(scope);
      const previous = old?.generation === generation ? old[field] : undefined;
      if (previous != null && older(revision, previous)) {
        diagnostics.record('unread.stale', { reason: 'personal-event' });
        return false;
      }
      if (previous === revision) return false;
      touch(scope);
      remember({
        scope: ref(scope),
        ...old,
        generation,
        stale: old?.generation === generation ? old.stale : true,
        shared: old?.generation === generation ? old.shared : undefined,
        message: old?.generation === generation ? old.message : undefined,
        reaction: old?.generation === generation ? old.reaction : undefined,
        [field]: revision,
      });
      return true;
    },
    replace: (state, revision) => {
      if (revoked.has(state.chatId)) return;
      rewound.next(ref(state));
      touch(state);
      const updated = mergeState(state, revision, entry(state));
      if (!updated) {
        invalidate(state);
        return;
      }
      remember(updated);
      deliver([detail(updated)]);
    },
    invalidate,
    invalidateChat,
    notificationDefaults: () => notificationDefaults ?? session.user()!,
    applyNotificationDefaults: (defaults: NotificationSettingsResponse) => {
      notificationDefaults = defaults;
      const at = Date.now();
      const seen = new Set<SnowflakeID>();
      const apply = (value: Entry | undefined) => {
        if (!value?.state) return;
        const state = value.state;
        if (state.threadId != null || seen.has(state.chatId)) return;
        seen.add(state.chatId);
        touch(state);
        const kind = state.category === UnreadCategory.dm ? GroupKind.dm : GroupKind.group;
        const muted = notificationMuted(kind, state, defaults, at);
        if (muted !== state.muted) remember({ ...value, state: { ...state, muted } });
      };
      for (const value of [...details.values()]) apply(value);
      for (const threads of aggregate?.chats.values() ?? []) apply(threads.get(undefined));
      for (const threads of scan?.rows.chats.values() ?? []) apply(threads.get(undefined));
      for (const { scope } of flight?.values() ?? []) if (scope.threadId == null) touch(scope);
    },
    mutateChat: (chatId, patch) => {
      if (revoked.has(chatId)) return;
      const scope = { chatId };
      const old = entry(scope);
      touch(scope);
      if (!old?.state) return invalidate(scope);
      const updated = { ...old, state: { ...old.state, ...patch } };
      remember(updated);
      if (fresh(updated)) deliver([detail(updated)]);
    },
    revoke,
    restore,
    uid: () => uid,
    showMembershipMessages: () => session.user()?.showMembershipMessages ?? true,
    isGroup,
    isBlocked: (uid) => blocks.activeIds()?.has(uid) === true,
    isLive: (chatId) => messageSync.canNotify(chatId),
    refresh,
  });

  function scheduleSelections() {
    if (flight || selectionScheduled) return;
    selectionScheduled = true;
    queueMicrotask(() => {
      selectionScheduled = false;
      runSelections();
    });
  }

  function runSelections() {
    if (flight || waitingForResume || !negotiated()) return;
    const current = scan?.complete ? scan : undefined;
    let repairing = 0;
    for (const scope of current?.touched.values() ?? []) {
      queue(scope, true);
      if (++repairing === BATCH_SIZE) break;
    }
    const batch = new Map<string, Selection>();
    const watch = activeWatch();
    for (const [id, job] of queued) {
      queued.delete(id);
      if (revoked.has(job.scope.chatId)) continue;
      if (
        !job.waiters.length &&
        !watch?.refs.has(id) &&
        !(job.calibration && consumers && (aggregate || current?.touched.has(id)))
      )
        continue;
      job.touched = false;
      batch.set(id, job);
      // A busy key can become dirty again on every request. Let untouched batches
      // make progress before retrying those keys.
      if (current?.touched.delete(id)) current.touched.set(id, job.scope);
      if (batch.size === BATCH_SIZE) break;
    }
    if (!batch.size) return;
    const requestGeneration = generation;
    flight = batch;
    const subscription = (selectionSubscription = new Subscription());
    subscription.add(
      rpc.chats.getUnreadStates({ conversations: [...batch.values()].map(({ scope }) => scope) }).subscribe({
        next: ({ personalRevision, sharedRevision, states }) => {
          if (!negotiated() || generation !== requestGeneration || flight !== batch) {
            if (uid === account()) diagnostics.record('unread.stale', { reason: 'connection' });
            return;
          }
          const byKey = new Map(states.map((state) => [key(state), state]));
          const accepted: ConversationState[] = [];
          let discarded = 0;
          for (const [id, job] of batch) {
            const { scope } = job;
            if (revoked.has(scope.chatId)) continue;
            const old = entry(scope);
            const stale = old?.generation === generation && old.shared != null && older(sharedRevision, old.shared);
            const state = byKey.get(id);
            const value =
              job.touched || stale
                ? undefined
                : state
                  ? mergeState(state, personalRevision, old, sharedRevision)
                  : { scope, generation, shared: sharedRevision, missing: true };
            if (!value) {
              discarded++;
              if (
                current &&
                scan === current &&
                current.touched.has(id) &&
                !job.waiters.length &&
                !activeWatch()?.refs.has(id)
              )
                continue;
              const next = queue(scope, job.calibration, true);
              for (const waiter of job.waiters) next.waiters.push(waiter);
              continue;
            }
            if (scan) {
              if (scan === current) scan.touched.delete(id);
              if (!scan.touched.has(id)) {
                scan.rows.set(scope, value);
                if (!scan.complete && !value.state) scan.omitted.set(id, { sharedRevision, personalRevision });
                else scan.omitted.delete(id);
              }
            }
            remember(value);
            live.calibrated(scope, value.state);
            const resolved = detail(value);
            accepted.push(resolved);
            for (const waiter of job.waiters) waiter.resolve(resolved);
          }
          flight = undefined;
          selectionSubscription = undefined;
          if (discarded) diagnostics.record('unread.stale', { reason: 'selection-touched', count: discarded });
          deliver(accepted);
          maybeFinishScan();
          if (queued.size || scan?.complete) scheduleSelections();
        },
        error: (failure: unknown) => {
          if (!negotiated() || generation !== requestGeneration || flight !== batch) return;
          flight = undefined;
          selectionSubscription = undefined;
          for (const job of batch.values()) for (const waiter of job.waiters) waiter.reject(failure);
          const currentWatch = activeWatch();
          if (currentWatch) {
            const errors = new Set(stateErrors());
            for (const [id, { scope }] of batch) {
              if (currentWatch.refs.has(id) && !fresh(entry(scope))) errors.add(scope.threadId ?? scope.chatId);
            }
            if (errors.size !== stateErrors().size) stateErrors.set(errors);
          }
          if (current && scan === current && [...batch.keys()].some((id) => current.touched.has(id))) failScan(true);
          if (queued.size || scan?.complete) scheduleSelections();
        },
      }),
    );
  }

  function maybeFinishScan() {
    const current = scan;
    if (!current?.complete || current.touched.size) return;
    scan = undefined;
    provisional = false;
    recoverOnInvalidation = false;
    aggregate = current.rows;
    const watch = activeWatch();
    const visible: ConversationState[] = [];
    for (const [id, old] of details) {
      const replacement = aggregate.get(old.scope);
      if (replacement || contributes(old.state)) details.delete(id);
    }
    for (const threads of aggregate.chats.values()) {
      for (const value of threads.values()) live.calibrated(value.scope, value.state);
    }
    if (watch) {
      for (const scope of watch.refs.values()) {
        const value = entry(scope);
        if (fresh(value)) visible.push(detail(value));
        else queue(scope);
      }
    }
    publishSummary(aggregate.collections());
    loading.set(false);
    if (watch === selected && visible.length) {
      clearStateErrors(visible);
      watch?.accept(visible);
    }
  }

  function cancelScan() {
    scan?.subscription.unsubscribe();
    scan = undefined;
    loading.set(false);
  }

  function failScan(continuation: boolean) {
    cancelScan();
    recoverOnInvalidation ||= continuation || provisional;
    error.set(true);
  }

  function scheduleRecovery() {
    if (!recoverOnInvalidation || recoveryTimer != null || scan || !consumers || waitingForResume || !negotiated())
      return;
    // Let ordinary invalidations or a return to the foreground recover a failed
    // scan. Coalesce them during an outage instead of polling/retrying in a loop.
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      startSnapshot();
    }, SNAPSHOT_RECOVERY_DELAY_MS);
  }

  function startSnapshot() {
    if (!consumers || !negotiated() || scan) return;
    error.set(false);
    loading.set(!summary());
    if (waitingForResume) return;
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    const current: Scan = {
      rows: new Contributions(),
      touched: new Map(),
      omitted: new Map(),
      subscription: new Subscription(),
      generation,
      complete: false,
      suppressSummary: false,
    };
    scan = current;
    const isCurrent = () => scan === current && negotiated() && current.generation === generation;
    const page = (after?: ConversationRef) => {
      if (!isCurrent()) return;
      current.subscription.add(
        rpc.chats.getUnreadSnapshot({ limit: BATCH_SIZE, after }).subscribe({
          next: (result) => {
            if (!isCurrent()) return;
            if (!current.suppressSummary && result.collections != null && (!summary() || !current.touched.size)) {
              provisional = true;
              publishSummary(result.collections);
              loading.set(false);
            }
            for (const state of result.contributions) {
              if (revoked.has(state.chatId)) continue;
              const id = key(state);
              const omission = current.omitted.get(id);
              if (
                omission &&
                !older(omission.sharedRevision, result.sharedRevision) &&
                !older(omission.personalRevision, result.personalRevision)
              )
                continue;
              const value = mergeState(state, result.personalRevision, entry(state), result.sharedRevision);
              if (value) current.rows.set(state, value);
              else current.touched.set(id, ref(state));
            }
            const { nextAfter } = result;
            if (result.complete) {
              current.complete = true;
              if (current.touched.size) scheduleSelections();
              else maybeFinishScan();
            } else if (nextAfter != null) {
              queueMicrotask(() => page(ref(nextAfter)));
            } else failScan(true);
          },
          error: () => {
            if (isCurrent()) failScan(after != null);
          },
        }),
      );
    };
    page();
  }

  function refreshWatch() {
    const watch = activeWatch();
    if (!watch) return;
    const known: ConversationState[] = [];
    for (const scope of watch.refs.values()) {
      const value = revoked.has(scope.chatId) ? { scope, generation, missing: true } : entry(scope);
      // The store keeps its displayed value, but only current-connection state
      // may satisfy readers waiting for an authoritative starting cursor.
      if (fresh(value)) known.push(detail(value));
      else queue(scope);
    }
    if (known.length) {
      clearStateErrors(known);
      watch.accept(known);
    }
  }

  function cancelSelections() {
    const interrupted = new RpcTransportError('disconnected');
    selectionSubscription?.unsubscribe();
    selectionSubscription = undefined;
    for (const jobs of [flight, queued]) {
      for (const job of jobs?.values() ?? []) for (const waiter of job.waiters) waiter.reject(interrupted);
    }
    flight = undefined;
    queued.clear();
  }

  function endConnection() {
    generation++;
    waitingForResume = false;
    recoverOnInvalidation = false;
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    cancelScan();
    cancelSelections();
    live.reset();
    notificationDefaults = undefined;
    connected = false;
  }

  function syncContext(replacement = false) {
    const next = account();
    if (next !== uid) {
      endConnection();
      uid = next;
      aggregate = undefined;
      details.clear();
      revoked.clear();
      provisional = false;
      summary.set(undefined);
      error.set(false);
      stateErrors.set(new Set());
    } else if (replacement && connected) endConnection();
    const available = negotiated();
    if (!available && connected) endConnection();
    const missing = connection.connected() && !connection.unreadSync();
    if (missing) {
      if (!unsupported || replacement)
        diagnostics.recordError('unread.negotiation.failed', new Error('The server did not confirm unreadSync: 1'));
      error.set(true);
    } else if (unsupported) error.set(false);
    unsupported = missing;
    if (available && !connected) {
      connected = true;
      revoked.clear();
      if (messageSync.active()) {
        waitingForResume = true;
        startSnapshot();
        const requested = generation;
        // Connection starts MessageSync before emitting Connected; deferring
        // also covers reads called synchronously from the transport transition.
        queueMicrotask(() => {
          if (requested !== generation || !negotiated()) return;
          void messageSync.waitForResume().then(
            () => {
              if (requested !== generation || !negotiated()) return;
              waitingForResume = false;
              refreshWatch();
              startSnapshot();
              if (queued.size) scheduleSelections();
            },
            () => {
              // MessageSync owns reconnect on failure. Do not query against a
              // socket on which the catch-up checkpoint was not installed.
              if (requested === generation) cancelSelections();
            },
          );
        });
      } else {
        refreshWatch();
        startSnapshot();
      }
    }
    return available;
  }

  function refresh() {
    if (refreshScheduled || !syncContext()) return;
    refreshScheduled = true;
    const requested = generation;
    queueMicrotask(() => {
      refreshScheduled = false;
      if (requested !== generation || !negotiated()) return;
      for (const scope of activeWatch()?.refs.values() ?? []) invalidate(scope);
      refreshWatch();
      cancelScan();
      startSnapshot();
    });
  }

  effect(() => {
    account();
    connection.connected();
    connection.unreadSync();
    untracked(syncContext);
  });
  connection.resync$.pipe(takeUntilDestroyed(destroy)).subscribe((reason) => {
    if (reason === ResyncReason.Connected) syncContext(true);
    else if (reason === ResyncReason.Foreground) scheduleRecovery();
  });
  connection.events$.pipe(takeUntilDestroyed(destroy)).subscribe((event) => {
    if (syncContext()) live.receive(event);
  });
  destroy.onDestroy(() => {
    destroyed = true;
    endConnection();
    changes.complete();
    rewound.complete();
  });

  return {
    collections,
    available,
    loading: loading.asReadonly(),
    error: error.asReadonly(),
    stateErrors: stateErrors.asReadonly(),
    changes$: changes.asObservable(),
    rewound$: rewound.asObservable(),
    activate: () => {
      if (consumers++ === 0 && syncContext() && !aggregate) startSnapshot();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--consumers !== 0) return;
        // A view-to-view handoff can release and reacquire in the same render.
        queueMicrotask(() => {
          if (consumers || destroyed) return;
          clearTimeout(recoveryTimer);
          recoveryTimer = undefined;
          cancelScan();
          aggregate = undefined;
        });
      };
    },
    refresh,
    retryStates: (ids) => {
      if (!syncContext()) return;
      const errors = stateErrors();
      const watch = activeWatch();
      if (!watch || !errors.size) return;
      for (const scope of watch.refs.values()) {
        const id = scope.threadId ?? scope.chatId;
        if (errors.has(id) && ids.includes(id)) queue(scope);
      }
    },
    watch: (refs, accept) => {
      syncContext();
      const watch = (selected = {
        uid: account(),
        refs: new Map(refs.map((scope) => [key(scope), ref(scope)])),
        accept,
      });
      if (negotiated()) refreshWatch();
      return () => {
        if (selected === watch) selected = undefined;
      };
    },
    isFresh: (scope) => negotiated() && fresh(entry(scope)),
    select: async (scope: ConversationRef): Promise<ConversationState> => {
      if (!syncContext()) throw new RpcTransportError('disconnected');
      if (revoked.has(scope.chatId)) return detail({ scope: ref(scope), generation, missing: true });
      const known = entry(scope);
      if (fresh(known)) {
        // A snapshot entry may not have been watched. Publish it before the
        // caller resumes, in the same order as selective replies and live events.
        const state = detail(known);
        changes.next([state]);
        return state;
      }
      return new Promise<ConversationState>((resolve, reject) => {
        queue(scope).waiters.push({ resolve, reject });
      });
    },
    advanced: (scope: ConversationRef, result: AdvanceReadResponse) => {
      if (syncContext()) live.personal({ ...ref(scope), ...result, kind: 'advanced' });
    },
    invalidate: (scope: ConversationRef) => {
      if (syncContext()) invalidate(scope);
    },
    revoke: (chatId: SnowflakeID) => {
      if (syncContext()) live.revoke(chatId);
    },
    restore: (chatId: SnowflakeID) => {
      if (syncContext()) restore(chatId);
    },
  };
}
