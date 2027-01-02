import { Component, computed, inject, input, linkedSignal } from '@angular/core';
import { Router } from '@angular/router';
import { IonBadge, IonIcon } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { alertCircleOutline, imageOutline, linkOutline, playCircle } from 'ionicons/icons';
import { AttachmentState, type SavedMessageResponse } from '../../../generated/models';
import { ChatDatePipe } from '../../chats/chat-date.pipe';
import { messageLinkSummary } from '../link-summary';
import { MediaReveals } from '../media-reveals';
import { MediaSpoiler } from '../media-spoiler';
import { openMediaViewer } from '../media-viewer/media-viewer';
import { FileAudio } from '../message-attachments/file-audio';
import { FileBadge, fileExtension } from '../message-attachments/file-badge';
import { FileSizePipe } from '../message-attachments/file-size.pipe';
import { attachmentKind, isVisualMedia, mediaKind, MediaKind } from '../message-attachments/media-kind';
import { MarkdownSummary } from '../message-preview/markdown-summary';
import { MessagePreview } from '../message-preview/message-preview';
import { VideoPreview } from '../video-preview';
import { VoicePlayer } from '../voice-player/voice-player';

@Component({
  selector: 'app-saved-message-preview',
  templateUrl: './saved-message-preview.html',
  styleUrl: './saved-message-preview.scss',
  imports: [
    ChatDatePipe,
    FileAudio,
    FileBadge,
    FileSizePipe,
    IonBadge,
    IonIcon,
    MarkdownSummary,
    MediaSpoiler,
    MessagePreview,
    TranslocoPipe,
    VideoPreview,
    VoicePlayer,
  ],
})
export class SavedMessagePreview {
  readonly item = input.required<SavedMessageResponse>();
  private readonly router = inject(Router);
  protected readonly reveals = inject(MediaReveals);
  protected readonly icons = { alertCircleOutline, imageOutline, linkOutline, playCircle };
  protected readonly Kind = MediaKind;
  protected readonly unavailable = AttachmentState.unavailable;
  protected readonly first = computed(() => this.item().attachments.at(0));
  protected readonly kind = computed(() => {
    const first = this.first();
    return first && attachmentKind(this.item().messageType, first.kind);
  });
  protected readonly fileExtension = fileExtension;
  protected readonly fileAudio = computed(() => {
    const first = this.first();
    if (
      first &&
      this.kind() === MediaKind.File &&
      first.state !== this.unavailable &&
      mediaKind(first.kind) === MediaKind.Audio
    )
      return first.url;
    return;
  });
  protected readonly link = computed(() => {
    const item = this.item();
    const link = messageLinkSummary(item);
    if (!link?.title) return;
    return { title: link.title, host: new URL(link.url).hostname, image: item.metadata?.linkPreviews[0].image?.url };
  });
  protected readonly failed = linkedSignal({
    source: () => this.first()?.url ?? this.link()?.image,
    computation: () => false,
  });

  protected viewMedia(event: Event) {
    event.stopPropagation();
    const {
      originalMessageId: messageId,
      originalChatId: chatId,
      sender,
      originalCreatedAt: createdAt,
      attachments,
    } = this.item();
    const first = attachments[0];
    if (this.reveals.masked(messageId, first)) {
      this.reveals.reveal(messageId, first);
      return;
    }
    const origin = { messageId, chatId, sender: sender.name, createdAt };
    const album = attachments
      .map((item) => ({ ...item, kind: mediaKind(item.kind), origin }))
      .filter((item) => isVisualMedia(item.kind));
    void openMediaViewer(this.router, album, 0);
  }
}
