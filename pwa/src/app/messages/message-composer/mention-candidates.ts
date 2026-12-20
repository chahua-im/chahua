import { MessageType, SystemMessageKind, type MentionInfo, type MessageResponse } from '../../../generated/models';

export const MENTION_LIMIT = 8;

export function recentMentionSenders(messages: readonly MessageResponse[]) {
  const senders = new Map<number, MentionInfo>();
  const departed = new Set<number>();
  for (const message of messages.slice(-100)) {
    if (message.isDeleted) continue;
    const { sender, systemKind, systemLinks } = message;
    if (message.messageType === MessageType.system) {
      const uid =
        systemKind === SystemMessageKind.member_left || systemKind === SystemMessageKind.member_joined
          ? sender.uid
          : systemLinks?.uid;
      if (uid == null) continue;
      if (systemKind === SystemMessageKind.member_left || systemKind === SystemMessageKind.member_removed) {
        departed.add(uid);
        senders.delete(uid);
      } else if (systemKind === SystemMessageKind.member_joined || systemKind === SystemMessageKind.member_added) {
        departed.delete(uid);
      }
      continue;
    }
    departed.delete(sender.uid);
    // Move a repeat sender to their latest position in the window.
    senders.delete(sender.uid);
    senders.set(sender.uid, { ...sender, username: sender.name });
  }
  return { senders, departed };
}
