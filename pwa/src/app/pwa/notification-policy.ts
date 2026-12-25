import { mentionTokens, mentionsUser } from '../markdown/mentions';
import { notificationMuted, threadMuted } from '../chats/notification-setting';
import type { NotificationSettingsResponse } from '../../generated/models';
import { stickerCaption } from '../messages/sticker-name';
import { placeholderLabel } from '../messages/forward-placeholder';
import {
  GroupKind,
  MessageType,
  type MessageResponse,
  type ThreadSubscriptionStatusResponse,
} from '../../generated/models';

/** Matches the server's push policy using the membership information already available locally. */
export function shouldNotify(
  message: MessageResponse,
  uid: number,
  chat: { kind?: GroupKind; archived?: boolean; mutedUntil?: string; muteOverride?: boolean } | undefined,
  thread: ThreadSubscriptionStatusResponse | undefined,
  now = Date.now(),
  defaults?: NotificationSettingsResponse,
): boolean {
  if (message.sender.uid === uid || message.isDeleted || message.messageType === MessageType.system) return false;
  const directed = chat?.kind === GroupKind.group;
  const replied = directed && message.replyToMessage?.sender.uid === uid;
  if (replied && !message.replyRootId) return true;
  if (chat?.archived) return false;
  const mentioned = directed && mentionsUser(message, uid);
  if (message.replyRootId) return mentioned || replied || !!(thread?.subscribed && !threadMuted(thread));
  return mentioned || !notificationMuted(chat?.kind, chat, defaults, now);
}

/** System notifications need plain text, including expanded mentions and media-only messages. */
export function notificationText(message: MessageResponse, translate: (key: string) => string): string {
  if (message.isDeleted) return translate('messages.preview.deleted');
  if (message.messageType === MessageType.placeholder) return translate(placeholderLabel(message.message));
  if (message.messageType === MessageType.forwarded) return translate('messages.preview.forwarded');
  if (message.messageType === MessageType.invite) return translate('pwa.notification.invite');
  if (message.message?.trim()) {
    const text = message.message;
    let result = '';
    let cursor = 0;
    for (const { uid, start, end } of mentionTokens(text, message.metadata?.mentionsEveryone)) {
      const name =
        uid === 'all'
          ? translate('messages.composer.allMembers')
          : (message.mentions?.find((m) => m.uid === uid)?.username ?? uid);
      result += text.slice(cursor, start) + '@' + name;
      cursor = end;
    }
    return result + text.slice(cursor);
  }
  switch (message.messageType) {
    case MessageType.sticker:
      return [translate('pwa.notification.sticker'), stickerCaption(message.sticker)].filter(Boolean).join(' ');
    case MessageType.audio:
      return translate('pwa.notification.audio');
    case MessageType.file:
      return translate('pwa.notification.file');
  }
  const kind = message.attachments[0]?.kind;
  return kind?.startsWith('image/')
    ? translate('pwa.notification.image')
    : kind?.startsWith('video/')
      ? translate('pwa.notification.video')
      : translate('pwa.notification.message');
}
