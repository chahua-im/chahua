import { ConversationCategory, UnreadCategory, type UnreadCollection } from '../../generated/models';
import { encodeId } from '../api/snowflake-id';
import {
  appBadgeFromCollections,
  builtinConversationViews,
  containsConversation,
  conversationView,
  summarizeBuiltinUnread,
} from './conversation-views';
import { ListTab } from './list-tabs';

describe('conversation view definitions', () => {
  it('uses distinct collection keys for archives and the message thread preference', () => {
    const views = builtinConversationViews();
    expect(new Set(views.map((view) => view.key)).size).toBe(10);
    expect(
      conversationView({ tab: ListTab.Friends, archived: false, requestHistory: false }, true).selector.categories,
    ).toEqual([ConversationCategory.dm]);
    const selection = { tab: ListTab.Messages, archived: false, requestHistory: false };
    expect(conversationView(selection, false).selector.categories).toEqual([
      ConversationCategory.group,
      ConversationCategory.dm,
    ]);
    expect(conversationView(selection, true).selector.categories).toHaveLength(4);
  });

  it('includes threads in the app badge and caps only the message total', () => {
    const collections: UnreadCollection[] = [
      {
        category: UnreadCategory.group,
        archived: false,
        muted: false,
        unreadMessageCount: 1000,
        unreadConversationCount: 900,
        badgeConversationCount: 900,
        hasUnreadMention: false,
        hasUnreadReaction: false,
      },
      {
        category: UnreadCategory.dm,
        archived: false,
        muted: false,
        unreadMessageCount: 700,
        unreadConversationCount: 650,
        badgeConversationCount: 651,
        hasUnreadMention: false,
        hasUnreadReaction: false,
      },
      {
        category: UnreadCategory.thread,
        archived: false,
        muted: false,
        unreadMessageCount: 5,
        unreadConversationCount: 2,
        badgeConversationCount: 2,
        hasUnreadMention: true,
        hasUnreadReaction: true,
      },
    ];
    const messages = { tab: ListTab.Messages, archived: false, requestHistory: false };
    expect(summarizeBuiltinUnread(conversationView(messages, true), collections)).toMatchObject({
      unreadUnmutedMessageCount: 1000,
      unreadUnmutedConversationCount: 1552,
      unreadUnmutedAttentionCount: 1,
    });
    expect(summarizeBuiltinUnread(conversationView(messages, false), collections).unreadUnmutedAttentionCount).toBe(0);
    expect(appBadgeFromCollections(collections, true)).toBe(1000);
    expect(appBadgeFromCollections(collections, false)).toBe(1553);
    expect(appBadgeFromCollections([collections[2]], true)).toBe(5);
  });

  it('keeps explicit chats separate from threads and applies exclusions before inclusion', () => {
    const main = { chatId: encodeId('9007199254740993') };
    const thread = { ...main, threadId: encodeId('9007199254740995') };
    const selector = { include: [main], archived: false };
    expect(containsConversation(selector, main, ConversationCategory.dm, false)).toBe(true);
    expect(containsConversation(selector, thread, ConversationCategory.dmThread, false)).toBe(false);
    expect(
      containsConversation(
        { ...selector, categories: [ConversationCategory.dm], exclude: [main] },
        main,
        ConversationCategory.dm,
        false,
      ),
    ).toBe(false);
    expect(containsConversation(selector, main, ConversationCategory.dm, true)).toBe(false);
  });
});
