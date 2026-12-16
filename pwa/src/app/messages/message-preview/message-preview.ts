import type { SnowflakeID } from '../../api/snowflake-id';
import { profileRoute } from '../../navigation/profile-route';
import { messageLinkSummary } from '../link-summary';
import { Component, computed, inject, input } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';
import { MessageType, type MessageResponse } from '../../../generated/models';
import { MediaKind, attachmentKind } from '../message-attachments/media-kind';
import { messageLink } from '../message-link';
import { placeholderLabel } from '../forward-placeholder';
import { systemMessagePresentation } from '../system-message';
import { Localization } from '../../i18n/localization';
import { stickerCaption } from '../sticker-name';
import { MarkdownSummary } from './markdown-summary';

type PreviewSource = Pick<MessageResponse, 'message' | 'messageType'> &
  Partial<
    Pick<
      MessageResponse,
      'isDeleted' | 'mentions' | 'sender' | 'systemLinks' | 'pinTargetPreview' | 'systemKind' | 'chatId' | 'metadata'
    >
  > & {
    attachments: readonly { kind: string }[];
    sticker?: Pick<NonNullable<MessageResponse['sticker']>, 'emoji' | 'name'>;
  };

@Component({
  selector: 'app-message-preview',
  templateUrl: './message-preview.html',
  imports: [NgTemplateOutlet, MarkdownSummary, RouterLink, TranslocoPipe],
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
  protected readonly profileRoute = profileRoute;
  readonly message = input.required<PreviewSource>();
  private readonly locale = inject(Localization).locale;
  protected readonly caption = computed(() => stickerCaption(this.message().sticker, this.locale()));
  readonly emptyText = input('');
  readonly groupId = input<SnowflakeID>();
  readonly interactive = input(false);
  protected readonly linkSummary = computed(() => messageLinkSummary(this.message()));
  protected readonly MessageType = MessageType;
  protected readonly placeholderLabel = placeholderLabel;
  protected readonly systemMessage = computed(() => systemMessagePresentation(this.message()));
  protected readonly messageRoute = computed(() => {
    const { chatId, systemLinks } = this.message();
    return chatId != null && systemLinks?.messageId != null ? messageLink(chatId, systemLinks.messageId) : undefined;
  });
  protected readonly MediaKind = MediaKind;
  protected readonly media = computed(() => {
    const { attachments, messageType } = this.message();
    return attachments.map(({ kind }) => attachmentKind(messageType, kind));
  });
}
