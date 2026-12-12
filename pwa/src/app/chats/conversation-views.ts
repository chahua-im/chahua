import {
  ConversationCategory,
  UnreadCategory,
  type ConversationRef,
  type ConversationSelector,
  type ConversationUnreadSummary,
  type ConversationView,
  type UnreadCollection,
} from '../../generated/models';
import { ListTab, type ListSelection } from './list-tabs';

export const mainCategories = [ConversationCategory.group, ConversationCategory.dm];
export const threadCategories = [ConversationCategory.groupThread, ConversationCategory.dmThread];

export function conversationView(selection: ListSelection, showThreadsInMessages: boolean): ConversationView {
  const { tab, archived } = selection;
  const categories =
    tab === ListTab.Groups
      ? [ConversationCategory.group]
      : tab === ListTab.Friends
        ? [ConversationCategory.dm]
        : tab === ListTab.Threads
          ? threadCategories
          : [...mainCategories, ...(showThreadsInMessages ? threadCategories : [])];
  return {
    key: `${tab}${tab === ListTab.Messages && showThreadsInMessages ? '-with-threads' : ''}${archived ? '-archived' : ''}`,
    selector: { categories, archived },
  };
}

/** Both message-tab variants are fetched together, so changing the preference cannot reuse another collection's total. */
export function builtinConversationViews(): ConversationView[] {
  return [false, true].flatMap((archived) => [
    ...Object.values(ListTab).map((tab) => conversationView({ tab, archived, requestHistory: false }, false)),
    conversationView({ tab: ListTab.Messages, archived, requestHistory: false }, true),
  ]);
}

/** Snapshot bins contain flags, not counts, for mention and reaction attention. */
export function summarizeBuiltinUnread(
  { key, selector }: ConversationView,
  collections: readonly UnreadCollection[],
): ConversationUnreadSummary {
  const summary: ConversationUnreadSummary = {
    key,
    unreadAttentionCount: 0,
    unreadConversationCount: 0,
    unreadMessageCount: 0,
    unreadUnmutedAttentionCount: 0,
    unreadUnmutedConversationCount: 0,
    unreadUnmutedMessageCount: 0,
  };
  const categories = selector.categories;
  for (const collection of collections) {
    if (collection.archived !== (selector.archived ?? false)) continue;
    const matches =
      collection.category === UnreadCategory.thread
        ? categories?.includes(ConversationCategory.groupThread) || categories?.includes(ConversationCategory.dmThread)
        : categories?.includes(
            collection.category === UnreadCategory.group ? ConversationCategory.group : ConversationCategory.dm,
          );
    if (!matches) continue;
    summary.unreadMessageCount = Math.min(1000, summary.unreadMessageCount + collection.unreadMessageCount);
    summary.unreadConversationCount += collection.unreadConversationCount;
    if (collection.hasUnreadMention) summary.unreadAttentionCount = 1;
    if (collection.muted) continue;
    summary.unreadUnmutedMessageCount = Math.min(
      1000,
      summary.unreadUnmutedMessageCount + collection.unreadMessageCount,
    );
    summary.unreadUnmutedConversationCount += collection.unreadConversationCount;
    if (collection.hasUnreadMention) summary.unreadUnmutedAttentionCount = 1;
  }
  return summary;
}

export function appBadgeFromCollections(collections: readonly UnreadCollection[], countMessages: boolean) {
  let count = 0;
  for (const collection of collections) {
    if (collection.archived || collection.category === UnreadCategory.thread) continue;
    if (!countMessages) count += collection.badgeConversationCount;
    else if (!collection.muted) count += collection.unreadMessageCount;
  }
  return countMessages ? Math.min(1000, count) : count;
}

export function containsConversation(
  selector: ConversationSelector,
  scope: ConversationRef,
  category: ConversationCategory,
  archived: boolean,
): boolean {
  const same = (ref: ConversationRef) =>
    ref.chatId === scope.chatId && (ref.threadId ?? null) === (scope.threadId ?? null);
  return (
    (selector.archived ?? false) === archived &&
    !selector.exclude?.some(same) &&
    (!!selector.categories?.includes(category) || !!selector.include?.some(same))
  );
}
