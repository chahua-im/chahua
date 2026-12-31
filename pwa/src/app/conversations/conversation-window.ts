import { MessageType, type ListMessagesResponse, type MessageResponse } from '../../generated/models';
import type { SnowflakeID } from '../api/snowflake-id';
import { isVisibleMessage } from '../messages/message-visibility';

export type ConversationContext = Readonly<{ chatId: SnowflakeID; threadId?: SnowflakeID }>;
export type MessageAnchor = Readonly<{
  messageId: SnowflakeID;
  offset?: number;
  visibleThrough?: SnowflakeID;
  /** Tail reached by scrolling before the window was calibrated. */
  resumeAfter?: SnowflakeID;
}>;
export type MessageRange = Pick<
  ListMessagesResponse,
  'messages' | 'olderCursor' | 'newerCursor' | 'chatSettings' | 'membershipMessagePolicy'
>;

// Only a missing message inside the recovered range can be treated as removed.
export function coversMessage(page: MessageRange, id: SnowflakeID) {
  const first = page.messages[0]?.id;
  const last = page.messages.at(-1)?.id;
  return (
    (page.olderCursor == null || (first != null && first <= id)) &&
    (page.newerCursor == null || (last != null && id <= last))
  );
}

// Own messages and recalled thread roots can anchor entry without counting as unread.
export function isEntryAnchor(message: MessageResponse, after: SnowflakeID) {
  return message.id > after && message.messageType !== MessageType.system && isVisibleMessage(message);
}

export function isUnreadMessage(message: MessageResponse, after: SnowflakeID, uid?: number) {
  return isEntryAnchor(message, after) && !message.isDeleted && message.sender.uid !== uid;
}

export function acceptsConversationMessage(scope: ConversationContext | undefined, message: MessageResponse) {
  return (
    message.chatId === scope?.chatId &&
    (scope.threadId ? message.replyRootId === scope.threadId || message.id === scope.threadId : !message.replyRootId)
  );
}
