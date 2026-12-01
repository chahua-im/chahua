import { messageLinkSummary } from '../link-summary';
import { Component, computed, inject, Injector, input, untracked } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { AsyncPipe, NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';
import { MessageType, type MessageResponse, type SnowflakeID } from '../../../generated/models';
import { MediaKind, attachmentKind } from '../message-attachments/media-kind';
import { messageLink } from '../message-link';
import { placeholderLabel } from '../forward-placeholder';
import { PinNoticePreviews } from '../pin-notice-previews';
import { isPinNotice, systemMessagePresentation } from '../system-message';
import { MarkdownSummary } from './markdown-summary';

type PreviewSource = Pick<MessageResponse, 'message' | 'messageType'> &
  Partial<
    Pick<
      MessageResponse,
      'isDeleted' | 'mentions' | 'sender' | 'systemLinks' | 'systemKind' | 'replyRootId' | 'chatId' | 'metadata'
    >
  > & {
    attachments: readonly { kind: string }[];
    sticker?: Pick<NonNullable<MessageResponse['sticker']>, 'emoji'>;
  };

@Component({
  selector: 'app-message-preview',
  templateUrl: './message-preview.html',
  imports: [AsyncPipe, NgTemplateOutlet, MarkdownSummary, RouterLink, TranslocoPipe],
  host: {
    '[class.action]':
      'message().isDeleted || message().messageType === MessageType.placeholder || message().messageType === MessageType.system || message().messageType === MessageType.invite || !message().message?.trim()',
  },
  styles: `
    :host(.action) {
      color: var(--message-action-color, inherit);
    }
    :host(.pin-notice) {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      white-space: nowrap;

      .notice-prefix {
        display: flex;
        max-width: 100%;
      }
      .notice-actor,
      .notice-target {
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .notice-action {
        white-space: pre;
      }
    }
    a {
      color: var(--message-preview-link-color, var(--ion-color-primary));
      text-decoration: none;
    }
  `,
})
export class MessagePreview {
  readonly message = input.required<PreviewSource>();
  readonly emptyText = input('');
  readonly interactive = input(false);
  readonly chatId = input<SnowflakeID>();
  readonly threadId = input<SnowflakeID>();
  readonly freezePinTarget = input(false);
  private readonly injector = inject(Injector);
  private readonly sourceChat = computed(() => this.message().chatId ?? this.chatId());
  private readonly sourceThread = computed(() => this.message().replyRootId ?? this.threadId());
  private readonly targetId = computed(() => {
    const message = this.message();
    return !message.isDeleted && isPinNotice(message.systemKind) ? message.systemLinks?.messageId : undefined;
  });
  protected readonly pinTarget = computed(() => {
    const chat = this.sourceChat();
    const target = this.targetId();
    if (chat == null || target == null) return;
    const thread = this.sourceThread();
    const previews = untracked(() => this.injector.get(PinNoticePreviews));
    return previews.watch(chat, target, thread, this.freezePinTarget());
  });
  protected readonly linkSummary = computed(() => messageLinkSummary(this.message()));
  protected readonly MessageType = MessageType;
  protected readonly placeholderLabel = placeholderLabel;
  protected readonly systemMessage = computed(() => systemMessagePresentation(this.message()));
  protected readonly messageRoute = computed(() => {
    const { chatId, systemLinks } = this.message();
    return chatId != null && systemLinks?.messageId != null ? messageLink(chatId, systemLinks.messageId) : undefined;
  });
  protected readonly MediaKind = MediaKind;
  protected readonly media = computed(() => [
    ...new Set(
      this.message().attachments.map((attachment) => attachmentKind(this.message().messageType, attachment.kind)),
    ),
  ]);
}
