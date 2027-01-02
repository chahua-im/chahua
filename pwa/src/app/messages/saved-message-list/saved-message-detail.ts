import { Component, computed, input } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { MessageType, type SavedMessageResponse } from '../../../generated/models';
import { InviteCard } from '../invite-card/invite-card';
import { MessageAttachments } from '../message-attachments/message-attachments';
import { MessageDatePipe } from '../message-date.pipe';
import { MessageLinkPreviews } from '../message-link-previews';
import { MessagePreview } from '../message-preview/message-preview';
import { MessageText } from '../message-text/message-text';
import { savedMessageContent } from './saved-message-content';

@Component({
  selector: 'app-saved-message-detail',
  imports: [
    InviteCard,
    MessageAttachments,
    MessageDatePipe,
    MessageLinkPreviews,
    MessagePreview,
    MessageText,
    TranslocoPipe,
  ],
  template: `
    @let saved = item();
    @let sender = saved.sender.name ?? ('chats.content.userWithUid' | transloco: { uid: saved.sender.uid });
    <header>
      <strong
        >{{ sender }}
        @if (saved.chat.name && saved.chat.name !== sender) {
          · {{ saved.chat.name }}
        }
      </strong>
      <div class="dates">
        <time [attr.datetime]="saved.originalCreatedAt">
          {{ 'conversation.originalSentAt' | transloco: { date: (saved.originalCreatedAt | messageDate: 'dateTime') } }}
        </time>
        <time [attr.datetime]="saved.savedAt">
          {{ 'conversation.savedAt' | transloco: { date: (saved.savedAt | messageDate: 'dateTime') } }}
        </time>
      </div>
    </header>
    @if (saved.messageType === Type.invite) {
      <app-invite-card [code]="saved.message ?? ''" />
    } @else if (saved.messageType === Type.placeholder || saved.messageType === Type.system) {
      <app-message-preview [message]="saved" />
    } @else {
      @if (saved.message; as text) {
        <app-message-text
          [text]="text"
          [mentions]="saved.mentions"
          [mentionsEveryone]="!!saved.metadata?.mentionsEveryone"
          [profilesEnabled]="false"
        />
      }
      @if (saved.attachments.length || saved.sticker) {
        <app-message-attachments [message]="content()" [dockEnabled]="false" />
      } @else if (!saved.message) {
        <app-message-preview [message]="saved" />
      }
      @if (saved.metadata?.linkPreviews?.length) {
        <app-message-link-previews [previews]="saved.metadata!.linkPreviews" [interactive]="true" />
      }
    }
  `,
  styles: `
    :host {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 16px;
      max-width: 720px;
      margin-inline: auto;
      padding: 20px 16px;
      overflow-wrap: anywhere;
    }
    .dates {
      display: flex;
      flex-wrap: wrap;
      gap: 2px 16px;
      margin-top: 6px;
      color: var(--ion-color-medium);
      font-size: var(--app-font-caption);
      line-height: var(--app-line-caption);
    }
    app-message-text {
      white-space: pre-wrap;
      line-height: 1.55;
      user-select: text;
      -webkit-user-select: text;
    }
    app-message-attachments {
      max-width: 100%;
      border-radius: 10px;
      overflow: clip;
    }
  `,
})
export class SavedMessageDetail {
  readonly item = input.required<SavedMessageResponse>();
  protected readonly Type = MessageType;
  protected readonly content = computed(() => savedMessageContent(this.item()));
}
