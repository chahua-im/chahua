import { computed, effect, signal, untracked, type DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter, firstValueFrom, merge, Subject, timer } from 'rxjs';
import { ServerWsMessageType, type ConversationRef, type ConversationState } from '../../generated/models';
import type { Connection } from '../api/connection';
import type { SessionStore } from '../session/session-store';

const key = (scope: ConversationRef) => `${scope.chatId}:${scope.threadId ?? ''}`;
const MAX_SCOPES = 512;
const SNAPSHOT_TIMEOUT_MS = 60_000;

/** Shared explicit watches for the currently loaded list and open conversation. */
export function conversationStates(
  connection: Connection,
  session: SessionStore,
  destroy: DestroyRef,
  accept: (states: ConversationState[]) => void,
) {
  const consumers = signal(new Map<symbol, readonly ConversationRef[]>());
  const account = computed(() => session.user()?.uid);
  const scopes = computed(
    () =>
      [...new Map([...consumers().values()].flat().map((scope) => [key(scope), scope])).values()]
        .sort((a, b) => key(a).localeCompare(key(b)))
        .slice(0, MAX_SCOPES),
    { equal: (a, b) => a.length === b.length && a.every((scope, i) => key(scope) === key(b[i])) },
  );
  let requestId = 0;
  let fullRequestId = 0;
  let failedRequestId = 0;
  let snapshotDeadline = 0;
  let watchedUid: number | undefined;
  let selected = new Set<string>();
  const fallbackTimes = new Map<string, number>();
  let subscribed = false;
  const changed = new Subject<void>();
  const isSelected = (scope: ConversationRef) =>
    connection.connected() && account() === watchedUid && selected.has(key(scope));
  const fail = (id: number) => {
    if (id !== requestId) return;
    fullRequestId = 0;
    failedRequestId = id;
    changed.next();
  };
  const publish = () => {
    fullRequestId = 0;
    const id = ++requestId;
    if (watchedUid !== account()) fallbackTimes.clear();
    watchedUid = account();
    selected = new Set();
    if (connection.connected() && watchedUid != null) {
      const refs = scopes();
      if (refs.length || subscribed) {
        subscribed = !!refs.length;
        selected = new Set(refs.map(key));
        snapshotDeadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
        connection.watchConversationStates(id, refs, () => fail(id));
      }
    }
    for (const scope of fallbackTimes.keys()) if (!selected.has(scope)) fallbackTimes.delete(scope);
    changed.next();
  };
  effect(() => {
    account();
    connection.connected();
    scopes();
    untracked(publish);
  });
  connection.events$.pipe(takeUntilDestroyed(destroy)).subscribe((event) => {
    if (
      (event.type !== ServerWsMessageType.conversationStates &&
        event.type !== ServerWsMessageType.conversationStatesError) ||
      !connection.connected() ||
      account() !== watchedUid ||
      event.payload.requestId !== requestId
    )
      return;
    if (event.type === ServerWsMessageType.conversationStatesError) {
      fail(event.payload.requestId);
      return;
    }
    if (!event.payload.full && fullRequestId !== requestId) return;
    if (event.payload.full) fullRequestId = requestId;
    accept(event.payload.states.filter((state) => selected.has(key(state))));
    if (event.payload.full) {
      fallbackTimes.clear();
      changed.next();
    }
  });
  destroy.onDestroy(() => {
    if (subscribed && connection.connected()) connection.watchConversationStates(++requestId, []);
  });
  return {
    watch: (refs: readonly ConversationRef[]) => {
      const token = Symbol();
      consumers.update((items) => new Map(items).set(token, refs));
      return () =>
        consumers.update((items) => {
          const next = new Map(items);
          next.delete(token);
          return next;
        });
    },
    selected: isSelected,
    ready: (scope: ConversationRef) => fullRequestId === requestId && isSelected(scope),
    waitForSnapshot: (scope: ConversationRef) => {
      const uid = account();
      const pending = () =>
        account() === uid && isSelected(scope) && fullRequestId !== requestId && failedRequestId !== requestId;
      const remaining = snapshotDeadline - Date.now();
      if (!pending() || remaining <= 0) return;
      // Share the current request and keep the original deadline across scope replacements.
      return firstValueFrom(
        merge(changed.pipe(filter(() => !pending())), timer(remaining)).pipe(takeUntilDestroyed(destroy)),
        {
          defaultValue: undefined,
        },
      );
    },
    claimFallback: (scope: ConversationRef) => {
      const scopeKey = key(scope);
      const now = Date.now();
      if ((fallbackTimes.get(scopeKey) ?? -Infinity) + SNAPSHOT_TIMEOUT_MS > now) return false;
      fallbackTimes.set(scopeKey, now);
      return true;
    },
    refresh: publish,
  };
}
