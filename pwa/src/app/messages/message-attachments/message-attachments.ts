import { PanelModalMotion } from '../../navigation/panel-motion';
import { ModalButton } from '../../ui/modal-button';
import { Router } from '@angular/router';
import {
  afterRenderEffect,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import {
  IonBadge,
  IonIcon,
  IonSpinner,
  IonModal,
  IonHeader,
  IonToolbar,
  IonTitle,
  IonButtons,
  IonContent,
} from '@ionic/angular';
import {
  alertCircleOutline,
  chevronDownOutline,
  chevronUpOutline,
  documentAttachOutline,
  downloadOutline,
  micOutline,
  playCircle,
} from 'ionicons/icons';
import { AttachmentState, type MessageResponse, MessageType } from '../../../generated/models';
import type { SnowflakeID } from '../../api/snowflake-id';
import { openMediaViewer } from '../media-viewer/media-viewer';
import { MessageDelivery } from '../message-delivery';
import { MessageStatus } from '../message-status/message-status';
import { type AttachmentUpload, UploadStatus } from '../upload';
import { UploadProgress } from '../upload-progress/upload-progress';
import { UploadFailure } from '../upload-failure';
import { VoicePlayback, type VoiceDock } from '../voice-player/voice-playback';
import { VoicePlayer } from '../voice-player/voice-player';

import { MediaReveals } from '../media-reveals';
import { MediaSpoiler } from '../media-spoiler';
import { MediaLoaded } from '../media-loaded';
import { VideoPreview } from '../video-preview';
import { albumLayout } from './album-layout';
import { FileAudio } from './file-audio';
import { attachmentKind, mediaKind, MediaKind } from './media-kind';
import { OpenPdf } from './open-pdf';
import { AttachmentDownloadUrl, injectIOSDownloads } from './attachment-download';
import { DownloadingIcon } from './downloading-icon';
import { FileSizePipe } from './file-size.pipe';

type Attachment = MessageResponse['attachments'][number];
type Sticker = NonNullable<MessageResponse['sticker']>;
const collapsedFileCount = 3;
export type MessageAttachmentSource = Pick<
  MessageResponse,
  'messageType' | 'createdAt' | 'sender' | 'chatId' | 'replyRootId'
> & {
  id?: SnowflakeID;
  clientGeneratedId?: string;
  attachments: readonly (Pick<Attachment, 'url' | 'kind' | 'fileName' | 'size' | 'width' | 'height'> &
    Partial<Pick<Attachment, 'id' | 'state' | 'spoilered'>>)[];
  sticker?: Pick<Sticker, 'id' | 'emoji' | 'name'> & {
    media: Pick<Sticker['media'], 'url' | 'contentType' | 'width' | 'height'> & Partial<Pick<Sticker['media'], 'size'>>;
  };
};

@Component({
  selector: 'app-message-attachments',
  templateUrl: './message-attachments.html',
  styleUrl: './message-attachments.scss',
  imports: [
    PanelModalMotion,
    ModalButton,
    ContentScrollbars,
    MediaLoaded,
    MediaSpoiler,
    VideoPreview,
    VoicePlayer,
    FileAudio,
    AttachmentDownloadUrl,
    DownloadingIcon,
    FileSizePipe,
    OpenPdf,
    IonBadge,
    IonSpinner,
    IonIcon,
    IonModal,
    IonHeader,
    IonToolbar,
    IonTitle,
    IonButtons,
    IonContent,
    UploadProgress,
    UploadFailure,
    MessageStatus,
    LocalDatePipe,
    TranslocoPipe,
  ],
  host: {
    '[class.overlay-time]': 'overlayTime()',
    '[class.album]': 'album()',
    '[class.visual]': 'visual()',
    '[class.fill]': '!!single()',
    '[class.photo-only]': 'overlayTime() && single()?.kind === MediaKind.Image',
    '[style.width.px]': 'album() ? layout().intrinsicWidth : null',
    '[style.--media-width.px]': 'single()?.width',
    '[style.--media-height.px]': 'single()?.height',
    '[style.--media-ratio]': 'single()?.ratio',
    '[style.--time-min-width.px]': 'minWidth()',
  },
})
export class MessageAttachments {
  private readonly router = inject(Router);
  protected readonly reveals = inject(MediaReveals);
  protected reveal(item: ReturnType<typeof this.items>[number], event: Event) {
    event.stopPropagation();
    if (!this.staticPreview()) this.reveals.reveal(this.message().id, item);
  }
  private readonly playback = inject(VoicePlayback);
  protected readonly downloads = injectIOSDownloads();

  private origin() {
    const { chatId, id, sender, createdAt } = this.message();
    return { chatId, messageId: id, sender: sender.name, createdAt };
  }

  protected downloadFile(event: MouseEvent, item: ReturnType<typeof this.items>[number], openingPdf = false) {
    event.stopPropagation();
    if (!openingPdf) void this.downloads?.start(event, item, this.origin());
  }

  protected async view(key: SnowflakeID | string, event: Event) {
    event.preventDefault();
    if (this.message().messageType === MessageType.sticker) return;
    event.stopPropagation();
    const text = this.items().find((item) => item.previewKind === MediaKind.Text && (item.id ?? item.url) === key);
    const media = text ? [text] : this.viewerItems();
    const initial = media.findIndex((item) => (item.id ?? item.url) === key);
    if (initial < 0 || media[initial].state === AttachmentState.unavailable) return;
    const origin = this.origin();
    await openMediaViewer(
      this.router,
      media.map(({ id, url, previewKind: kind, fileName, width, height, size, state, spoilered }) => ({
        ...(spoilered ? { spoilered } : {}),
        id,
        url,
        kind,
        fileName,
        width,
        height,
        size,
        origin,
        state,
      })),
      initial,
    );
  }
  readonly message = input.required<MessageAttachmentSource>();
  readonly staticPreview = input(false);
  protected readonly voiceIcon = micOutline;
  readonly dockEnabled = input(true);
  readonly overlayTime = input(false);
  readonly outgoing = input(false);
  readonly delivery = input<MessageDelivery>();
  readonly read = input(false);
  readonly uploads = input<readonly AttachmentUpload[]>([]);
  readonly showUploadFailures = input(true);
  readonly retryDisabled = input(false);
  readonly retryUpload = output<AttachmentUpload>();
  readonly removeUpload = output<AttachmentUpload>();
  protected readonly showUploads = signal(false);
  private readonly uploadsModal = viewChild(IonModal);
  protected readonly hiddenItems = computed(() => this.items().slice(this.visibleItems().length));
  protected readonly hiddenUploadFailures = computed(() =>
    this.hiddenItems().some((item) => !!item.upload?.state().error),
  );
  protected readonly showAlbumFailures = computed(() => this.showUploadFailures() && this.hiddenUploadFailures());
  protected readonly failureIcon = alertCircleOutline;
  protected readonly viewerItems = computed(() =>
    this.items().filter((item) => item.previewKind === MediaKind.Image || item.previewKind === MediaKind.Video),
  );
  protected readonly availableViewerItems = computed(() =>
    this.viewerItems().filter((item) => item.state !== AttachmentState.unavailable),
  );
  protected async closeUploads() {
    await this.uploadsModal()?.dismiss();
  }
  protected async more(key: SnowflakeID | string, event: Event): Promise<void> {
    if (!this.showAlbumFailures()) {
      const available = this.availableViewerItems();
      const selected = available.find((item) => (item.id ?? item.url) === key) ?? available[0];
      if (selected) return this.view(selected.id ?? selected.url, event);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.showUploads.set(true);
  }
  protected readonly dock = computed<VoiceDock | undefined>(() => {
    const { id, chatId, replyRootId, sender, createdAt } = this.message();
    return id && this.dockEnabled()
      ? {
          messageId: id,
          chatId,
          threadId: replyRootId ?? undefined,
          label: sender.name ?? String(sender.uid),
          createdAt,
        }
      : undefined;
  });
  protected readonly MediaKind = MediaKind;
  protected readonly AttachmentState = AttachmentState;
  protected readonly Status = UploadStatus;
  protected readonly items = computed(() => {
    const message = this.message();
    const sticker = message.messageType === MessageType.sticker ? message.sticker : undefined;
    const attachments = sticker
      ? [
          {
            ...sticker.media,
            id: sticker.id,
            spoilered: false,
            kind: sticker.media.contentType,
            state: AttachmentState.available,
            fileName: sticker.name || sticker.emoji || 'sticker',
          },
        ]
      : message.attachments;
    return attachments.map((attachment) => {
      const upload =
        attachment.state === AttachmentState.unavailable
          ? undefined
          : this.uploads().find((upload) => upload.url === attachment.url);
      const state = upload?.state();
      const width = state?.width ?? attachment.width;
      const height = state?.height ?? attachment.height;
      // Older animated stickers and uploads can lack dimensions. Keep their fallback frame after loading.
      const knownSize = width != null && height != null && width > 0 && height > 0;
      const dimensions = knownSize ? { width, height } : { width: 240, height: 240 };
      const kind = attachmentKind(message.messageType, attachment.kind);
      const ratio = dimensions.width / dimensions.height;
      return {
        ...attachment,
        upload,
        kind,
        previewKind: mediaKind(state?.contentType ?? attachment.kind),
        sticker: !!sticker,
        pendingUpload:
          state?.status === UploadStatus.Processing || state?.status === UploadStatus.Uploading ? state : undefined,
        ...dimensions,
        ratio,
        // Only stickers and mixed non-album rows use a fixed inline width.
        displayWidth: sticker
          ? Math.min(dimensions.width, 160, 160 * ratio)
          : Math.min(dimensions.width, 420, 480 * ratio),
      };
    });
  });
  protected readonly album = computed(() => {
    const items = this.items();
    return items.length > 1 && this.visual();
  });
  /** Images and videos stretch with the bubble; audio and files keep their own width. */
  protected readonly visual = computed(() =>
    this.items().every((item) => item.kind === MediaKind.Image || item.kind === MediaKind.Video),
  );
  protected readonly single = computed(() => {
    const items = this.items();
    return items.length === 1 && this.visual() && !items[0].sticker ? items[0] : undefined;
  });
  private readonly videoBackdrop = viewChild<ElementRef<HTMLCanvasElement>>('videoBackdrop');
  private readonly previewVideo = viewChild<ElementRef<HTMLVideoElement>>('previewVideo');
  /** Keep the timestamp and its delivery status inside even the smallest media-only preview. */
  private readonly timePill = viewChild('timePill', { read: ElementRef<HTMLElement> });
  private readonly timePillWidth = signal(0);
  protected readonly timePillHeight = signal(0);
  protected readonly minWidth = computed(() => (this.overlayTime() && this.single() ? 2 * this.timePillWidth() : null));
  protected readonly extraFiles = computed(() =>
    this.message().messageType === MessageType.file && !this.staticPreview()
      ? Math.max(0, this.items().length - collapsedFileCount)
      : 0,
  );
  // The server echoes the local ID when blob URLs are replaced by confirmed attachments.
  private readonly messageKey = computed(() => {
    const { clientGeneratedId, id, attachments } = this.message();
    return clientGeneratedId || (id ?? attachments[0]?.url);
  });
  // Before the first expansion, skip creating the extra rows. Later folds keep PDF and audio owners alive.
  protected readonly filesExpanded = linkedSignal({
    source: this.messageKey,
    computation: (): boolean | undefined => undefined,
  });
  protected readonly expandIcon = chevronDownOutline;
  protected readonly collapseIcon = chevronUpOutline;
  protected readonly hiddenUploadsPending = computed(() => this.hiddenItems().some((item) => item.pendingUpload));
  protected readonly visibleItems = computed(() => {
    if (this.album()) return this.items().slice(0, 9);
    if (this.extraFiles() && !this.filesExpanded()) return this.items().slice(0, collapsedFileCount);
    return this.items();
  });
  protected readonly renderedItems = computed(() =>
    this.extraFiles() && this.filesExpanded() === false ? this.items() : this.visibleItems(),
  );
  private readonly displayMin = signal(Math.min(window.innerWidth, window.innerHeight));
  private readonly density = signal(window.devicePixelRatio);
  private readonly albumWidth = signal<number | undefined>(undefined);
  private readonly albumSizes = linkedSignal({
    source: this.items,
    computation: (items, previous): { width: number; height: number }[] =>
      items.map((item, index) => {
        const old = previous?.source[index];
        // Keep the initial frame, including the square fallback, while local media is processed.
        return old && (old.id ?? old.url) === (item.id ?? item.url)
          ? previous!.value[index]
          : { width: item.width, height: item.height };
      }),
  });
  protected readonly layout = computed(() =>
    albumLayout(this.albumSizes().slice(0, 9), this.albumWidth(), this.density(), {
      displayMin: this.displayMin() * this.density(),
      density: this.density(),
      outgoing: this.outgoing(),
      needShare: false,
    }),
  );

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterRenderEffect((onCleanup) => {
      const canvas = this.videoBackdrop()?.nativeElement;
      if (!canvas) return;
      const video = this.previewVideo()!.nativeElement;
      // Reuse the decoded still. A small copy is sufficient for blur, even on high-density screens.
      const draw = () => {
        if (canvas.width || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
        const scale = Math.min(1, 128 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
      };
      const clear = () => {
        canvas.width = 0;
      };
      video.addEventListener('loadeddata', draw);
      video.addEventListener('seeked', draw);
      video.addEventListener('emptied', clear);
      draw();
      onCleanup(() => {
        video.removeEventListener('loadeddata', draw);
        video.removeEventListener('seeked', draw);
        video.removeEventListener('emptied', clear);
      });
    });
    effect(() => {
      if (!this.dockEnabled() || this.staticPreview()) return;
      const { id, chatId, attachments } = this.message();
      if (id != null) untracked(() => this.playback.reconcileFile(chatId, id, attachments));
    });
    afterRenderEffect((onCleanup) => {
      if (!this.album()) return;
      const updateViewport = () => {
        this.displayMin.set(Math.min(window.innerWidth, window.innerHeight));
        this.density.set(window.devicePixelRatio);
      };
      updateViewport();
      const width = host.getBoundingClientRect().width;
      if (width) this.albumWidth.set(width);
      const observer = new ResizeObserver(([entry]) => {
        // Ionic also caches hidden pages whose measured width is zero.
        if (entry.contentRect.width) this.albumWidth.set(entry.contentRect.width);
      });
      observer.observe(host);
      window.addEventListener('resize', updateViewport);
      onCleanup(() => {
        observer.disconnect();
        window.removeEventListener('resize', updateViewport);
      });
    });
    afterRenderEffect((onCleanup) => {
      if (!this.single()) return;
      const pill = this.timePill()?.nativeElement;
      if (!pill) return;
      const measure = () => {
        const { width, height } = pill.getBoundingClientRect();
        this.timePillWidth.set(width);
        this.timePillHeight.set(height);
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(pill, { box: 'border-box' });
      onCleanup(() => observer.disconnect());
    });
  }

  protected readonly failed = linkedSignal(() => {
    this.message();
    return new Set<SnowflakeID | string>();
  });
  protected readonly playIcon = playCircle;
  protected readonly fileIcon = documentAttachOutline;
  protected readonly downloadIcon = downloadOutline;

  protected fail(key: SnowflakeID | string) {
    this.failed.update((failed) => new Set(failed).add(key));
  }
}
