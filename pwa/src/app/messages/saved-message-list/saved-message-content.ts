import type { SavedMessageResponse } from '../../../generated/models';
import type { MessageAttachmentSource } from '../message-attachments/message-attachments';

export function savedMessageContent(saved: SavedMessageResponse): MessageAttachmentSource {
  const sticker = saved.sticker;
  return {
    id: saved.originalMessageId,
    chatId: saved.originalChatId,
    sender: saved.sender,
    createdAt: saved.originalCreatedAt,
    messageType: saved.messageType,
    attachments: saved.attachments,
    sticker: sticker
      ? {
          id: sticker.id,
          emoji: sticker.emoji,
          name: sticker.name,
          media: { url: sticker.mediaUrl, contentType: sticker.mediaContentType },
        }
      : undefined,
  };
}
