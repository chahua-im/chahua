import {
  ServerWsMessageType,
  MessageType,
  type MessagePreview,
  type MessageResponse,
  type ServerWsMessage,
  type ThreadUpdatePayload,
} from '../../generated/models';
import type { SnowflakeID } from '../api/snowflake-id';
import { isThreadNotice } from './system-message';
import { preserveReactionOwnership } from './reaction-state';

export type MessageChange =
  | (Extract<ServerWsMessage, { type: 'messageUpdated' }> & { restoreToTimeline?: true })
  | (Extract<ServerWsMessage, { type: 'messagesBulkDeleted' }> & {
      removeFromTimeline?: true;
      recallEcho?: true;
      threadRepliesOnly?: true;
    })
  | (Extract<ServerWsMessage, { type: 'messageDeleted' }> & { fromRecallRpc?: true; recallEcho?: true })
  | Extract<ServerWsMessage, { type: 'reactionUpdated' }>;

export function threadInfoFromUpdate({ replyCount, lastReplyAt }: ThreadUpdatePayload) {
  return replyCount > 0 ? { replyCount, lastReplyAt } : undefined;
}

export function isMessageChange(event: ServerWsMessage): event is MessageChange {
  return (
    event.type === ServerWsMessageType.messageUpdated ||
    event.type === ServerWsMessageType.messageDeleted ||
    event.type === ServerWsMessageType.messagesBulkDeleted ||
    event.type === ServerWsMessageType.reactionUpdated
  );
}

export type PinChange = Extract<
  ServerWsMessage,
  { type: 'pinAdded' | 'pinRemoved' | 'threadPinAdded' | 'threadPinRemoved' }
>;

export function recalledMessageIds(event: MessageChange): readonly SnowflakeID[] | undefined {
  if (event.type === ServerWsMessageType.messagesBulkDeleted) return event.payload.messageIds;
  if (
    event.type === ServerWsMessageType.messageDeleted ||
    (event.type === ServerWsMessageType.messageUpdated && event.payload.isDeleted)
  )
    return [event.payload.id];
  return undefined;
}

export function replaceEditedMessage(current: MessageResponse, next: MessageResponse): MessageResponse {
  const quote = current.replyToMessage;
  const incoming = next.replyToMessage;
  return {
    ...next,
    // A late edit of the reply must not restore the embedded body of an already recalled message.
    replyToMessage: quote?.isDeleted && quote.id === incoming?.id && !incoming.isDeleted ? quote : incoming,
    reactions: preserveReactionOwnership(current.reactions, next.reactions),
  };
}

export function redactDeletedMessage(message: MessageResponse): MessageResponse {
  return {
    ...message,
    isDeleted: true,
    threadTargetPreview: undefined,
    pinTargetPreview: undefined,
    forwardedFrom: undefined,
    canJumpToOriginalReply: undefined,
    forwardedPreview: undefined,
    forwardedThreadReplyCount: undefined,
    forwardedBundleId: undefined,
    message: message.message == null ? message.message : undefined,
    metadata: undefined,
    attachments: [],
    mentions: [],
    sticker: undefined,
  };
}

export function recallConfirmation(message: MessageResponse): MessageChange {
  return {
    type: ServerWsMessageType.messageDeleted,
    fromRecallRpc: true,
    payload: redactRecallConfirmation(message),
  };
}

function redactRecallConfirmation(message: MessageResponse): MessageResponse {
  return { ...redactDeletedMessage(message), hasAttachments: false, reactions: [] };
}

/** MessageSync only removes a recalled root from the timeline once its topic has no live replies. */
export function redactRemovedMessage(message: MessageResponse): MessageResponse {
  return { ...redactDeletedMessage(message), threadInfo: undefined };
}

type ReplyPreview = Omit<MessagePreview, 'clientGeneratedId'>;
type MessageIdLookup = Pick<ReadonlySet<SnowflakeID>, 'has' | 'size'>;

export function redactDeletedPreview<T extends ReplyPreview>(quote: T): T {
  return {
    ...quote,
    isDeleted: true,
    pinTargetPreview: undefined,
    message: undefined,
    metadata: undefined,
    systemLinks: undefined,
    forwardedFromName: undefined,
    attachments: [],
    mentions: [],
    sticker: undefined,
  };
}

export function redactRecalledReply<T extends { replyToMessage?: ReplyPreview }>(
  message: T,
  recalledIds: MessageIdLookup,
): T {
  const quote = message.replyToMessage;
  const replyToMessage = redactRecalledPreview(quote, recalledIds);
  return replyToMessage === quote ? message : { ...message, replyToMessage };
}

export function redactRecalledPreview<T extends ReplyPreview>(quote: T | undefined, recalledIds: MessageIdLookup) {
  if (!quote || quote.isDeleted) return quote;
  return recalledIds.has(quote.id) ? redactDeletedPreview(quote) : redactPinTarget(quote, recalledIds);
}

export function redactRecalledCitations(message: MessageResponse, recalledIds: MessageIdLookup): MessageResponse {
  if (!recalledIds.size) return message;
  const threadTargetPreview = redactRecalledPreview(message.threadTargetPreview, recalledIds);
  const current = threadTargetPreview === message.threadTargetPreview ? message : { ...message, threadTargetPreview };
  const updated = redactRecalledReply(redactPinTarget(current, recalledIds), recalledIds);
  const originalReply = updated.forwardedFrom?.originalReplyTo;
  // A forwarded quote is a snapshot. The recall only invalidates its live jump target.
  return updated.canJumpToOriginalReply && originalReply && recalledIds.has(originalReply.id)
    ? { ...updated, canJumpToOriginalReply: undefined }
    : updated;
}

function redactPinTarget<T extends { pinTargetPreview?: MessagePreview }>(message: T, ids: MessageIdLookup): T {
  return message.pinTargetPreview && ids.has(message.pinTargetPreview.id)
    ? { ...message, pinTargetPreview: undefined }
    : message;
}

/** Only replace an authorized, embedded target. A fresh server notice supplies its initial content. */
export function replacePinTarget<T extends { pinTargetPreview?: MessagePreview }>(
  message: T,
  target: MessagePreview,
): T {
  const current = message.pinTargetPreview;
  return current?.id === target.id && current !== target
    ? { ...message, pinTargetPreview: target.pinTargetPreview ? { ...target, pinTargetPreview: undefined } : target }
    : message;
}

export function replaceMessageCitation(message: MessageResponse, preview: MessagePreview): MessageResponse {
  const quote = message.replyToMessage;
  return quote?.id === preview.id && !quote.isDeleted && quote !== preview
    ? { ...message, replyToMessage: preview }
    : message;
}

/** Mirrors the server's MessagePreview shape embedded as replyToMessage. */
export function toMessagePreview(message: MessageResponse): MessagePreview {
  return {
    pinTargetPreview: message.pinTargetPreview,
    metadata: message.metadata,
    id: message.id,
    clientGeneratedId: message.clientGeneratedId,
    forwardedFromName: message.forwardedFrom?.sender.name,
    createdAt: message.createdAt,
    sender: message.sender,
    message: message.message,
    messageType: message.messageType,
    systemKind: message.systemKind,
    systemLinks: message.systemLinks,
    sticker: message.sticker ? { emoji: message.sticker.emoji, name: message.sticker.name } : message.sticker,
    attachments: message.attachments.map(({ kind, fileName }) =>
      message.messageType === MessageType.file && message.attachments.length === 1 ? { kind, fileName } : { kind },
    ),
    isDeleted: message.isDeleted,
    mentions: message.mentions ?? [],
  };
}

export function replaceThreadTarget(message: MessageResponse, root: SnowflakeID, preview?: MessagePreview) {
  if (!isThreadNotice(message) || message.systemLinks?.messageId !== root || message.threadTargetPreview === preview)
    return message;
  return { ...message, threadTargetPreview: preview };
}

/** Applies an event to snapshots already held by a chat, including their embedded references. */
export function messageChangePatch(event: MessageChange): (message: MessageResponse) => MessageResponse {
  const patch = patchContent(event);
  if (
    event.type === ServerWsMessageType.messageUpdated ||
    (event.type === ServerWsMessageType.messageDeleted && !event.fromRecallRpc)
  ) {
    const root = event.payload;
    if (!root.replyRootId) {
      let preview: MessagePreview | undefined;
      return (message) => {
        const updated = patch(message);
        if (!isThreadNotice(updated) || updated.systemLinks?.messageId !== root.id) return updated;
        if (root.threadInfo)
          preview ??= toMessagePreview(
            root.isDeleted || event.type === ServerWsMessageType.messageDeleted ? redactDeletedMessage(root) : root,
          );
        return replaceThreadTarget(updated, root.id, preview);
      };
    }
  }
  if (event.type === ServerWsMessageType.messagesBulkDeleted && event.removeFromTimeline) {
    const removed = new Set(event.payload.messageIds);
    return (message) => {
      const next = patch(message);
      const target = next.threadTargetPreview;
      return target && removed.has(target.id) ? replaceThreadTarget(next, target.id) : next;
    };
  }
  return patch;
}

function patchContent(event: MessageChange): (message: MessageResponse) => MessageResponse {
  switch (event.type) {
    case ServerWsMessageType.messageUpdated:
    case ServerWsMessageType.messageDeleted: {
      const next = event.payload;
      if (event.type === ServerWsMessageType.messageDeleted || next.isDeleted) {
        const recalled = new Set([next.id]);
        if (event.type === ServerWsMessageType.messageDeleted && event.fromRecallRpc) {
          return (message) =>
            message.id === next.id ? redactRecallConfirmation(message) : redactRecalledCitations(message, recalled);
        }
        let replacement: MessageResponse | undefined;
        return (message) =>
          message.id === next.id
            ? replaceEditedMessage(message, (replacement ??= redactDeletedMessage(next)))
            : redactRecalledCitations(message, recalled);
      }
      let preview: MessagePreview | undefined;
      return (message) => {
        if (message.id === next.id) return replaceEditedMessage(message, next);
        if (message.replyToMessage?.id !== next.id && message.pinTargetPreview?.id !== next.id) return message;
        preview ??= toMessagePreview(next);
        return replaceMessageCitation(replacePinTarget(message, preview), preview);
      };
    }
    case ServerWsMessageType.messagesBulkDeleted: {
      const recalled = new Set(event.payload.messageIds);
      const redact = event.removeFromTimeline ? redactRemovedMessage : redactDeletedMessage;
      return (message) => (recalled.has(message.id) ? redact(message) : redactRecalledCitations(message, recalled));
    }
    default: {
      const { messageId, reactions } = event.payload;
      return (message) =>
        message.id === messageId
          ? { ...message, reactions: preserveReactionOwnership(message.reactions, reactions) }
          : message;
    }
  }
}
