import { computed, effect, signal, untracked } from '@angular/core';
import type { ConversationRef, ConversationState } from '../../generated/models';
import type { SessionStore } from '../session/session-store';
import type { UnreadSync } from './unread-sync';

const key = (scope: ConversationRef) => `${scope.chatId}:${scope.threadId ?? ''}`;
const MAX_SCOPES = 512;

/** Combines the scopes of the visible list and open conversation. */
export function conversationStates(
  session: SessionStore,
  sync: UnreadSync,
  accept: (states: ConversationState[]) => void,
) {
  const consumers = signal(new Map<symbol, readonly ConversationRef[]>());
  const account = computed(() => session.user()?.uid);
  const scopes = computed(
    () =>
      [...new Map([...consumers().values()].flat().map((scope) => [key(scope), scope])).values()]
        .sort((a, b) => a.chatId - b.chatId || (a.threadId ?? -Infinity) - (b.threadId ?? -Infinity))
        .slice(0, MAX_SCOPES),
    { equal: (a, b) => a.length === b.length && a.every((scope, i) => key(scope) === key(b[i])) },
  );

  effect((onCleanup) => {
    const uid = account();
    const refs = scopes();
    if (uid != null && refs.length) onCleanup(untracked(() => sync.watch(refs, accept)));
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
  };
}
