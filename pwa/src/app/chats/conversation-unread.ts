import { computed, untracked } from '@angular/core';
import type { SessionStore } from '../session/session-store';
import { appBadgeFromCollections, builtinConversationViews, summarizeBuiltinUnread } from './conversation-views';
import type { UnreadSync } from './unread-sync';

const views = builtinConversationViews();

/** Shared account snapshots for tabs, archive entries, titles and the app icon. */
export function conversationUnread(session: SessionStore, sync: UnreadSync) {
  return {
    value: computed(() => {
      const collections = sync.collections();
      return collections && views.map((view) => summarizeBuiltinUnread(view, collections));
    }),
    appBadgeCount: computed(() => {
      const collections = sync.collections();
      return collections && appBadgeFromCollections(collections, session.user()?.showUnreadMessageCount ?? false);
    }),
    loading: sync.loading,
    error: sync.error,
    activate: () => untracked(sync.activate),
    refresh: sync.refresh,
  };
}
