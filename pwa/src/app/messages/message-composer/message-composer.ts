import type { MessageMetadataInput, MessageMetadataResponse } from '../../../generated/models';
import { NgTemplateOutlet } from '@angular/common';
import { Router } from '@angular/router';
import {
  afterRenderEffect,
  ChangeDetectorRef,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  linkedSignal,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { translateSignal, TranslocoPipe } from '@jsverse/transloco';
import {
  IonAlert,
  IonBadge,
  IonButtons,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonPopover,
  IonSpinner,
  IonTextarea,
  IonTitle,
  IonToast,
  IonToolbar,
  isPlatform,
} from '@ionic/angular';
import {
  alertCircleOutline,
  attachOutline,
  closeOutline,
  documentOutline,
  happyOutline,
  imageOutline,
  people,
  send,
  videocamOutline,
} from 'ionicons/icons';
import { switchMap, timer, type Subscription } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import { SessionStore } from '../../session/session-store';
import {
  AttachmentUploadPurpose,
  MessageType,
  type SpeakingMode,
  UserSearchMode,
  type AttachmentResponse,
  type FriendRelationshipResponse,
  type MemberResponse,
  type MentionInfo,
  type MessageResponse,
  type SnowflakeID,
  type StickerSummary,
} from '../../../generated/models';
import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import { mayBeMediaFile } from '../media-processing/file-type';
import { FileAudio } from '../message-attachments/file-audio';
import { isVisualMedia, mediaKind, MediaKind } from '../message-attachments/media-kind';
import { OpenPdf } from '../message-attachments/open-pdf';
import { openDraftMediaViewer } from '../media-viewer/media-viewer';
import type { MessageContent } from '../message/message';
import { StickerLibrary } from './sticker-library';
import { AttachmentUploads, AttachmentUpload, UploadStatus } from '../upload';
import { UploadProgress } from '../upload-progress/upload-progress';
import { UploadFailure } from '../upload-failure';
import { VideoPreview } from '../video-preview';
import { VoicePlayer } from '../voice-player/voice-player';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { VoiceRecorder } from '../voice-recorder/voice-recorder';
import { displayText, editText, wireText, type EditableText } from './mention-text';
import { MENTION_LIMIT, recentMentionSenders } from './mention-candidates';
import { textFileName } from './text-file-name';
import { shortcutFormatKind, wrapInlineFormat, type InlineFormatKind } from './text-format';
import { findCodeRegions } from '../../markdown/code-regions';
import { MediaSpoiler } from '../media-spoiler';
import { ContextPress } from '../../ui/context-press';
import { ModalButton } from '../../ui/modal-button';
import { SidebarFrame } from '../../layout/sidebar-frame';
import { EscapePriority, registerEscape } from '../../navigation/escape-navigation';
const LONG_TEXT_BYTES = 12 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;

enum LengthAction {
  Send = 'send',
  File = 'file',
}

type MediaSelection = SnowflakeID | AttachmentUpload;

export interface Composition {
  spoilered?: readonly MediaSelection[];
  convertedText?: boolean;
  metadata?: MessageMetadataInput;
  previewMetadata?: MessageMetadataResponse;
  messageType: MessageType;
  attachmentIds: SnowflakeID[];
  sticker?: StickerSummary;
  uploads?: AttachmentUpload[];
  mentions?: MentionInfo[];
}
interface MentionRange {
  query: string;
  start: number;
  end: number;
}
interface MentionQuery extends MentionRange {
  key: string;
  input: HTMLTextAreaElement;
}
type MentionCandidate = MentionInfo | 'all';

function mentionAtCaret(input: HTMLTextAreaElement): MentionRange | undefined {
  const end = input.selectionEnd;
  if (input.selectionStart !== end) return undefined;
  const match = input.value.slice(0, end).match(/(?:^|\s)@([^\s@\[\]]*)$/);
  return match ? { query: match[1], start: end - match[1].length - 1, end } : undefined;
}
@Component({
  selector: 'app-message-composer',
  templateUrl: './message-composer.html',
  styleUrl: './message-composer.scss',
  imports: [
    ContextPress,
    IonPopover,
    MediaSpoiler,
    SidebarFrame,
    ContentScrollbars,
    TranslocoPipe,
    NgTemplateOutlet,
    ChatAvatar,
    IonAlert,
    IonBadge,
    ModalButton,
    IonButtons,
    IonTitle,
    IonToast,
    IonToolbar,
    VideoPreview,
    VoicePlayer,
    FileAudio,
    OpenPdf,
    IonIcon,
    IonSpinner,
    IonTextarea,
    UploadProgress,
    UploadFailure,
    IonList,
    IonItem,
    IonLabel,
    StickerLibrary,
    VoiceRecorder,
  ],
  host: {
    '(document:click)': 'outside($event)',
    '[class.drag-over]': 'dragDepth() > 0',
    '(dragenter)': 'dragenter($event)',
    '(dragover)': 'dragover($event)',
    '(dragleave)': 'dragleave()',
    '(drop)': 'drop($event)',
    '(document:dragend)': 'dragDepth.set(0)',
  },
})
export class MessageComposer {
  readonly text = model('');
  readonly mentionInfos = model(new Map<number, MentionInfo>());
  readonly disabled = input(false);
  readonly placeholder = input<string>();
  readonly dockStickers = input(false);
  readonly stickersOpen = input(false);
  readonly stickersChange = output<boolean>();
  readonly relationship = input<FriendRelationshipResponse>();
  readonly restriction = input<SpeakingMode>();
  readonly groupChatWriteRestricted = input(false);
  readonly writePermissionPending = input(false);
  protected readonly writeDisabled = computed(
    () => this.disabled() || this.groupChatWriteRestricted() || this.writePermissionPending() || !!this.restriction(),
  );
  protected readonly blocked = signal(false);
  private canWrite() {
    if (this.writeDisabled()) return false;
    const allowed = this.relationship()?.canDm !== false;
    this.blocked.set(!allowed);
    return allowed;
  }
  readonly chatId = input.required<SnowflakeID>();
  readonly mentionsEnabled = input(true);
  readonly allMentionEnabled = input(false);
  readonly mentionMessages = input<readonly MessageResponse[]>([]);
  readonly replySenderUid = input<number>();
  readonly editing = input<MessageContent>();
  readonly editRecalled = input(false);
  readonly attachmentsLocked = input(false);
  readonly editingUploads = input<readonly AttachmentUpload[]>([]);
  readonly forwarding = input(false);
  readonly forwardSubmitted = output<MentionInfo[]>();
  readonly submitted = output<Composition>();
  readonly editLast = output<void>();
  protected readonly icons = {
    alertCircleOutline,
    attachOutline,
    happyOutline,
    send,
    closeOutline,
    imageOutline,
    documentOutline,
    videocamOutline,
    people,
  };
  private readonly mobile = isPlatform('ios') || isPlatform('android');
  protected readonly windows = navigator.userAgent.includes('Windows');
  protected readonly macOS = !isPlatform('ios') && navigator.userAgent.includes('Macintosh');
  protected readonly Status = UploadStatus;
  protected readonly MediaKind = MediaKind;
  protected readonly mediaKind = mediaKind;
  private readonly router = inject(Router);
  private readonly api = inject(RpcApi);
  private readonly attachmentUploads = inject(AttachmentUploads);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly voice = viewChild(VoiceRecorder);
  protected readonly Purpose = AttachmentUploadPurpose;
  readonly stickersVisible = computed(
    () => this.stickersOpen() && !this.writeDisabled() && !this.editing() && !this.forwarding() && !this.voiceActive(),
  );
  protected readonly dragDepth = signal(0);
  readonly voiceActive = signal(false);
  private readonly destroy = inject(DestroyRef);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly textarea = viewChild(IonTextarea);
  private readonly library = viewChild(StickerLibrary);
  private draftUploads?: { uploads: AttachmentUpload[]; spoilered: ReadonlySet<MediaSelection> };
  protected readonly spoilered = signal<ReadonlySet<MediaSelection>>(new Set());
  protected readonly mediaMenu = signal<{ item: MediaSelection; event: MouseEvent } | undefined>(undefined);

  protected toggleSpoiler(item: MediaSelection) {
    this.spoilered.update((current) => {
      const next = new Set(current);
      if (!next.delete(item)) next.add(item);
      return next;
    });
  }

  private originalMasks() {
    const masks = new Set<MediaSelection>();
    for (const attachment of this.editing()?.attachments ?? []) {
      if (!attachment.spoilered) continue;
      const item = attachment.id ?? this.editingUploads().find((upload) => upload.url === attachment.url);
      if (item != null) masks.add(item);
    }
    return masks;
  }

  protected readonly uploads = signal<AttachmentUpload[]>([]);
  protected readonly borrowedUploads = linkedSignal(() => this.editingUploads());
  protected readonly selectedUploads = computed(() => [...this.borrowedUploads(), ...this.uploads()]);
  protected readonly existing = signal<AttachmentResponse[]>([]);
  protected readonly error = computed(() =>
    this.selectedUploads().some((u) => u.state().status === UploadStatus.Failed),
  );
  private readonly recentSenders = computed(() => recentMentionSenders(this.mentionMessages()));
  private readonly mentionResults = signal<
    { key: string; recent: MentionInfo[]; members?: MemberResponse[] } | undefined
  >(undefined);
  private readonly allName = translateSignal('messages.composer.allMembers');
  private readonly activeMentionQuery = signal<MentionQuery | undefined>(undefined);
  private readonly explicitMentionUid = linkedSignal<MentionQuery | undefined, number | 'all' | undefined>({
    source: this.activeMentionQuery,
    computation: () => undefined,
  });
  private readonly suggestedMembers = computed(() => {
    const results = this.mentionResults();
    if (!results) return [];
    // Freeze the order, but drop recalled local speakers and filter departures even on cache hits.
    const { senders, departed } = this.recentSenders();
    const reply = this.activeMentionQuery()?.query ? undefined : this.replySenderUid();
    const ordered = new Map<number, MentionInfo>();
    for (const sender of results.recent) {
      if (senders.has(sender.uid)) ordered.set(sender.uid, sender);
    }
    for (const member of results.members ?? []) {
      if (member.uid !== this.mentionAccount() && !departed.has(member.uid)) ordered.set(member.uid, member);
    }
    if (reply != null) ordered.delete(reply);
    return [...ordered.values()].slice(0, MENTION_LIMIT);
  });
  protected readonly candidates = computed(() => {
    const query = this.activeMentionQuery()?.query.toLowerCase();
    const showAll =
      this.allMentionEnabled() && query != null && (this.allName().toLowerCase().startsWith(query) || query === 'all');
    const members = this.suggestedMembers();
    return showAll ? ['all' as const, ...members] : members;
  });
  protected readonly memberResultsCurrent = computed(() => {
    const results = this.mentionResults();
    return results != null && results.key === this.activeMentionQuery()?.key;
  });
  private readonly selectableCandidates = computed(() =>
    this.memberResultsCurrent() ? this.candidates() : this.candidates().filter((member) => member === 'all'),
  );
  protected readonly selectedSuggestion = computed(() => {
    const candidates = this.selectableCandidates();
    const uid = this.explicitMentionUid();
    return uid == null
      ? candidates.find((member) => member !== 'all')
      : candidates.find((member) => (member === 'all' ? member : member.uid) === uid);
  });
  private readonly mentionList = viewChild('mentionList', { read: ElementRef<HTMLElement> });
  protected readonly mixedAttachments = signal(false);
  protected readonly tooMany = signal(false);
  protected readonly unsupported = signal(false);
  private mentionVersion = 0;
  private readonly session = inject(SessionStore);
  private readonly mentionAccount = computed(() => this.session.user()?.uid);
  private mentionSearch?: Subscription;
  private readonly mentionCache = new Map<string, { at: number; members: MemberResponse[] }>();
  private readonly editMentions = linkedSignal(
    () => new Map(this.editing()?.mentions?.map((mention) => [mention.uid, mention] as const)),
  );
  private readonly currentMentions = computed(() => (this.editing() ? this.editMentions() : this.mentionInfos()));
  private readonly mentionNames = computed(
    () => new Map([...this.currentMentions().values()].map((m) => [m.uid, m.username ?? ''])),
  );
  private readonly attachmentMenu = viewChild<ElementRef<HTMLDivElement>>('attachmentMenu');
  protected readonly pickingAttachment = signal(false);
  private cancelAttachmentPicker?: () => void;
  protected openAttachments(menu: HTMLDivElement, button: HTMLButtonElement) {
    if (this.attachmentsLocked() || this.writeDisabled()) return;
    this.cancelAttachmentPicker?.();
    if (!this.dockStickers()) this.closeStickers();
    const rect = button.getBoundingClientRect();
    menu.style.left = `${rect.left}px`;
    menu.style.top = `${rect.top}px`;
    // Ionic popovers unconditionally blur the active element before presenting.
    menu.showPopover();
  }
  protected pickAttachment(menu: HTMLDivElement, picker: HTMLInputElement) {
    if (this.attachmentsLocked() || this.writeDisabled()) return;
    this.cancelAttachmentPicker?.();
    menu.hidePopover();
    const active = this.host.nativeElement.ownerDocument.activeElement;
    const closingKeyboard = isPlatform('android') && active?.matches('textarea, input');
    if (active instanceof HTMLElement) active.blur();
    const openPicker = () => {
      // Returning from a native picker can make the page visible before change or cancel fires.
      this.pickingAttachment.set(true);
      picker.click();
    };
    if (!closingKeyboard) return openPicker();

    // Android WebView can retain the IME-sized window if another Activity opens
    // during keyboard dismissal. Let its resize animation finish first.
    const viewport = window.visualViewport;
    const started = performance.now();
    const cleanup = () => {
      window.clearTimeout(idle);
      window.clearTimeout(deadline);
      window.removeEventListener('resize', resized);
      viewport?.removeEventListener('resize', resized);
      viewport?.removeEventListener('scroll', resized);
      this.host.nativeElement.removeEventListener('focusin', cleanup);
      this.cancelAttachmentPicker = undefined;
    };
    const open = () => {
      cleanup();
      openPicker();
    };
    const resized = () => {
      window.clearTimeout(idle);
      idle = window.setTimeout(open, Math.max(150, 400 - (performance.now() - started)));
    };
    let idle = window.setTimeout(open, 400);
    // Stay within Chromium's transient user activation, including missing or
    // continuous viewport events, so the file chooser still opens from this tap.
    const deadline = window.setTimeout(open, 1000);
    window.addEventListener('resize', resized);
    viewport?.addEventListener('resize', resized);
    viewport?.addEventListener('scroll', resized);
    this.host.nativeElement.addEventListener('focusin', cleanup);
    this.cancelAttachmentPicker = cleanup;
  }
  protected readonly display = computed(() => {
    const editing = this.editing();
    const active = this.allMentionEnabled() || editing?.metadata?.mentionsEveryone;
    return displayText(this.text(), this.mentionNames(), active ? this.allName() : '');
  });
  protected readonly canSend = computed(
    () =>
      !this.writeDisabled() &&
      !this.editRecalled() &&
      !this.voiceActive() &&
      (this.forwarding() ||
        ((this.attachmentsLocked() || !this.error()) &&
          (!!this.text().trim() || !!this.existing().length || !!this.selectedUploads().length))),
  );
  readonly canSendSticker = computed(
    () =>
      !this.forwarding() &&
      !this.editing() &&
      !this.voiceActive() &&
      !this.writeDisabled() &&
      this.relationship()?.canDm !== false,
  );
  protected readonly visualUploads = computed(() =>
    this.selectedUploads().filter((u) => u.purpose !== AttachmentUploadPurpose.voice),
  );
  protected readonly attachmentPurpose = computed(() => this.visualUploads()[0]?.purpose);
  protected fileExtension(name: string) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1) : '';
  }
  protected canViewAttachment(kind: MediaKind) {
    return isVisualMedia(kind) || kind === MediaKind.Text;
  }
  protected openAttachmentPreview(id: SnowflakeID) {
    return openDraftMediaViewer(this.router, id);
  }
  draftAttachmentPreview(id: SnowflakeID) {
    const available = this.visualUploads().flatMap((upload) => {
      const preview = upload.preview();
      if (!preview) return [];
      const kind = mediaKind(preview.kind);
      return this.canViewAttachment(kind) ? [{ upload, media: { ...preview, kind } }] : [];
    });
    const selected = available.find(({ upload }) => upload.state().id === id);
    if (!selected) return undefined;
    const group =
      selected.upload.purpose === AttachmentUploadPurpose.media && isVisualMedia(selected.media.kind)
        ? available.filter(
            ({ upload, media }) => upload.purpose === AttachmentUploadPurpose.media && isVisualMedia(media.kind),
          )
        : [selected];
    return {
      media: group.map(({ media }) => media),
      initial: group.indexOf(selected),
      available: () => group.every(({ upload }) => !!upload.preview() && this.visualUploads().includes(upload)),
    };
  }
  stickerPreview(stickerId: SnowflakeID, packId?: SnowflakeID) {
    return this.library()?.picker?.stickerPreview(stickerId, packId);
  }
  protected readonly useVoice = computed(
    () =>
      this.voiceActive() ||
      (!this.forwarding() &&
        !this.editing() &&
        !this.text().trim() &&
        !this.existing().length &&
        !this.selectedUploads().length),
  );
  protected async toggleStickers() {
    if (this.writeDisabled()) return;
    const open = !this.stickersVisible();
    this.stickersChange.emit(open);
    if (open && !this.dockStickers()) (await this.textarea()?.getInputElement())?.blur();
  }
  closeStickers() {
    if (this.stickersOpen()) this.stickersChange.emit(false);
  }
  protected outside(event: Event) {
    const target = event.target as HTMLElement;
    if (
      !this.dockStickers() &&
      this.stickersVisible() &&
      !this.host.nativeElement.contains(target) &&
      !target.closest('ion-modal,ion-popover,ion-alert,ion-action-sheet')
    )
      this.closeStickers();
  }
  constructor() {
    afterRenderEffect({
      earlyRead: () => {
        // A refreshed list can move the selected row without changing its identity.
        this.candidates();
        return this.selectedMentionPosition();
      },
      write: (scroll) => {
        const position = scroll();
        if (position?.scrollTop != null) position.list.scrollTop = position.scrollTop;
      },
    });
    registerEscape(() => {
      if (!this.candidates().length) return false;
      this.closeMentionSuggestions();
      return true;
    }, EscapePriority.Suggestion);
    registerEscape(() => {
      if (!this.stickersVisible()) return false;
      if (this.library()?.picker?.closeSearch()) return true;
      this.closeStickers();
      return true;
    }, EscapePriority.Sidebar);
    let previousChat: SnowflakeID | undefined;
    effect(() => {
      const chatId = this.chatId();
      const message = this.editing();
      untracked(() => {
        if (previousChat !== chatId) {
          this.reset();
          previousChat = chatId;
        } else {
          if (message && !this.draftUploads) {
            this.draftUploads = { uploads: this.uploads(), spoilered: this.spoilered() };
            this.uploads.set([]);
          }
          this.resetCurrent();
          if (!message && this.draftUploads) {
            this.uploads.set(this.draftUploads.uploads);
            this.spoilered.set(this.draftUploads.spoilered);
            this.draftUploads = undefined;
          }
        }
        this.existing.set(
          message?.attachments.filter((attachment): attachment is AttachmentResponse => attachment.id != null) ?? [],
        );
        this.borrowedUploads.set(message ? this.editingUploads() : []);
        if (message) this.spoilered.set(this.originalMasks());
      });
    });
    effect(() => {
      this.mentionAccount();
      this.mentionsEnabled();
      untracked(() => this.closeMentionSuggestions());
    });
    this.destroy.onDestroy(() => this.reset());
  }

  private async applyFormat(kind: InlineFormatKind) {
    const input = await this.textarea()?.getInputElement();
    if (!input || this.writeDisabled()) return;
    const display = this.display();
    const result = wrapInlineFormat(
      display.text,
      {
        start: input.selectionStart,
        end: input.selectionEnd,
      },
      kind,
      display.mentions,
    );
    if (!result) return;
    this.text.set(wireText(result));
    window.setTimeout(() => {
      input.setSelectionRange(result.selectionStart, result.selectionEnd);
    }, 0);
  }
  setFocus() {
    return this.textarea()?.setFocus();
  }
  hasUnsavedAttachments() {
    return this.uploads().length > 0;
  }
  hasUnsavedMedia() {
    return (
      this.pickingAttachment() ||
      this.voiceActive() ||
      this.hasUnsavedAttachments() ||
      !!this.draftUploads?.uploads.length
    );
  }
  hasAttachmentEdits() {
    const original = this.editing()?.attachments ?? [];
    const masks = this.originalMasks();
    return (
      this.spoilered().size !== masks.size ||
      [...masks].some((item) => !this.spoilered().has(item)) ||
      this.uploads().length > 0 ||
      this.borrowedUploads().length !== this.editingUploads().length ||
      this.existing().length !== original.length
    );
  }
  cancelRecording() {
    this.voice()?.reset();
    this.discardVoice();
  }
  reset() {
    this.draftUploads?.uploads.forEach((upload) => upload.dispose());
    this.draftUploads = undefined;
    this.resetCurrent();
  }
  private resetCurrent() {
    this.mediaMenu.set(undefined);
    this.spoilered.set(new Set());
    this.cancelAttachmentPicker?.();
    this.pickingAttachment.set(false);
    const menu = this.attachmentMenu()?.nativeElement;
    if (menu?.matches(':popover-open')) menu.hidePopover();
    for (const upload of this.uploads()) upload.dispose();
    this.uploads.set([]);
    this.borrowedUploads.set([]);
    this.existing.set([]);
    this.voice()?.reset();
    this.dragDepth.set(0);
    this.closeMentionSuggestions();
    this.mixedAttachments.set(false);
    this.tooMany.set(false);
    this.unsupported.set(false);
  }
  protected files(event: Event, purpose: AttachmentUploadPurpose) {
    this.pickingAttachment.set(false);
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!this.dockStickers()) this.closeStickers();
    for (const file of files) this.addFile(file, purpose);
  }

  protected dragenter(event: DragEvent) {
    if (!this.attachmentsLocked() && !this.writeDisabled() && event.dataTransfer?.types.includes('Files'))
      this.dragDepth.update((depth) => depth + 1);
  }
  dragover(event: DragEvent) {
    const transfer = event.dataTransfer;
    if (!transfer?.types.includes('Files')) return;
    event.preventDefault();
    transfer.dropEffect = this.attachmentsLocked() || this.writeDisabled() ? 'none' : 'copy';
  }
  protected dragleave() {
    this.dragDepth.update((depth) => Math.max(0, depth - 1));
  }
  drop(event: DragEvent) {
    this.dragDepth.set(0);
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    event.stopPropagation();
    this.addTransferredFiles(Array.from(event.dataTransfer.files));
  }
  protected paste(event: ClipboardEvent) {
    if (this.forwarding()) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    this.addTransferredFiles(files);
  }
  private addTransferredFiles(files: File[]) {
    if (this.forwarding() || this.attachmentsLocked() || this.writeDisabled()) return;
    const media = mayBeMediaFile(files[0]);
    if (files.some((file) => mayBeMediaFile(file) !== media)) {
      this.mixedAttachments.set(true);
      return;
    }
    const purpose = media ? AttachmentUploadPurpose.media : AttachmentUploadPurpose.file;
    for (const file of files) this.addFile(file, purpose);
  }
  private addFile(file: File, purpose: AttachmentUploadPurpose) {
    if (this.attachmentsLocked() || this.writeDisabled()) return;
    if (this.forwarding() && purpose !== AttachmentUploadPurpose.voice) return;
    const current = this.attachmentPurpose();
    if (purpose !== AttachmentUploadPurpose.voice && current && purpose !== current) {
      this.mixedAttachments.set(true);
      return;
    }
    if (this.selectedUploads().length + this.existing().length >= 20) {
      this.tooMany.set(true);
      return;
    }
    if (this.editing() && purpose !== AttachmentUploadPurpose.media) {
      this.unsupported.set(true);
      return;
    }
    const upload = this.attachmentUploads.create(file, purpose);
    this.uploads.update((items) => [...items, upload]);
    return upload;
  }
  protected remove(upload: AttachmentUpload) {
    if (this.attachmentsLocked()) return;
    if (this.spoilered().has(upload)) this.toggleSpoiler(upload);
    if (this.uploads().includes(upload)) upload.dispose();
    this.borrowedUploads.update((items) => items.filter((item) => item !== upload));
    this.uploads.update((items) => items.filter((item) => item !== upload));
  }
  protected removeExisting(id: SnowflakeID) {
    if (this.attachmentsLocked()) return;
    if (this.spoilered().has(id)) this.toggleSpoiler(id);
    this.existing.update((items) => items.filter((item) => item.id !== id));
  }
  private cancelMentionSearch() {
    this.mentionVersion++;
    this.mentionSearch?.unsubscribe();
    this.mentionSearch = undefined;
    this.activeMentionQuery.set(undefined);
  }
  private closeMentionSuggestions() {
    this.cancelMentionSearch();
    this.mentionResults.set(undefined);
  }
  protected mentionCaretChanged() {
    if (this.activeMentionQuery() && !this.currentMentionQuery()) this.closeMentionSuggestions();
  }
  private currentMentionQuery() {
    const active = this.activeMentionQuery();
    if (!active) return undefined;
    const caret = mentionAtCaret(active.input);
    if (
      caret?.start === active.start &&
      caret.end === active.end &&
      caret.query === active.query &&
      this.display().text.slice(active.start, active.end) === '@' + active.query
    )
      return active;
    return undefined;
  }
  private selectedMentionPosition() {
    const member = this.selectedSuggestion();
    if (!member) return undefined;
    const list = this.mentionList()?.nativeElement;
    const uid = member === 'all' ? member : member.uid;
    const item = list?.querySelector(`ion-item.selected[data-mention-uid="${uid}"]`);
    if (!list || !item) return undefined;
    const top = list.getBoundingClientRect().top + list.clientTop;
    const bottom = top + list.clientHeight;
    const bounds = item.getBoundingClientRect();
    const delta = Math.min(0, bounds.top - top) || Math.max(0, bounds.bottom - bottom);
    return { list, scrollTop: delta ? list.scrollTop + delta : undefined };
  }
  protected beforeInput(event: Event) {
    if (!(event instanceof InputEvent) || event.isComposing || !event.inputType.startsWith('delete')) return;
    const input = event.target;
    if (!(input instanceof HTMLTextAreaElement)) return;
    const display = this.display();
    let start = input.selectionStart;
    let end = input.selectionEnd;
    let from = start;
    let to = end;
    if (start === end) {
      if (event.inputType.endsWith('Backward')) {
        if (event.inputType === 'deleteWordBackward') while (from > 0 && /\s/.test(display.text[from - 1])) from--;
        from = Math.max(0, from - 1);
      } else if (event.inputType.endsWith('Forward')) {
        if (event.inputType === 'deleteWordForward')
          while (to < display.text.length && /\s/.test(display.text[to])) to++;
        to = Math.min(display.text.length, to + 1);
      }
    }
    for (const mention of display.mentions) {
      if (mention.start < to && from < mention.end) {
        start = Math.min(start, mention.start);
        end = Math.max(end, mention.end);
      }
    }
    // Let the native deletion operate on the expanded selection, preserving undo.
    input.setSelectionRange(start, end);
  }
  protected compositionEnded(event: CompositionEvent) {
    // The final caret can settle after the last input event.
    const input = event.target;
    if (input instanceof HTMLTextAreaElement) void this.changed(input.value, event);
  }
  protected async changed(text: string, event?: Event) {
    if (this.writeDisabled()) return;
    this.text.set(wireText(editText(this.display(), text)));
    const version = ++this.mentionVersion;
    const input =
      event?.target instanceof HTMLTextAreaElement ? event.target : await this.textarea()?.getInputElement();
    if (version !== this.mentionVersion) return;
    const range = input && mentionAtCaret(input);
    if (!input || !range || !this.mentionsEnabled()) {
      this.closeMentionSuggestions();
      return;
    }
    const chatId = this.chatId();
    const q = range.query;
    const self = this.mentionAccount();
    const key = `${self}:${chatId}:${q}`;
    const cached = this.mentionCache.get(key);
    const fresh = cached && Date.now() - cached.at < 30_000;
    const active = this.activeMentionQuery();
    if (key !== active?.key) {
      this.cancelMentionSearch();
      this.activeMentionQuery.set({ ...range, key, input });
    } else {
      if (active.start !== range.start) this.activeMentionQuery.set({ ...range, key, input });
      if (this.mentionSearch || fresh) return;
    }
    // Keep the order stable while the user is choosing, even as new messages arrive.
    const prefix = q.toLowerCase();
    const recent = [...this.recentSenders().senders.values()]
      .reverse()
      .filter((m) => m.uid !== self && (!prefix || m.username?.toLowerCase().startsWith(prefix)));
    if (recent.length) {
      this.mentionResults.set({ key, recent });
      if (!q && this.suggestedMembers().length === MENTION_LIMIT) return;
    }
    const showResults = (members: MemberResponse[]) => {
      // A completed keyword search is authoritative for matches and member profiles.
      const matches = q ? recent.filter(({ uid }) => members.some((m) => m.uid === uid)) : recent;
      this.mentionResults.set({ key, recent: matches, members });
    };
    if (fresh) {
      showResults(cached.members);
      return;
    }
    this.mentionSearch = timer(200)
      .pipe(
        switchMap(() =>
          this.api.groups.listMembers({ chatId, q, mode: UserSearchMode.autocomplete, limit: MENTION_LIMIT }),
        ),
      )
      .subscribe({
        next: ({ members }) => {
          this.mentionCache.delete(key);
          this.mentionCache.set(key, { at: Date.now(), members });
          if (this.mentionCache.size > 32) this.mentionCache.delete(this.mentionCache.keys().next().value!);
          showResults(members);
        },
        error: () => {
          this.mentionSearch = undefined;
          if (!recent.length) this.mentionResults.set(undefined);
        },
        complete: () => {
          this.mentionSearch = undefined;
        },
      });
  }
  async insertMention(sender: MessageContent['sender']) {
    if (this.writeDisabled() || this.voiceActive()) return;
    const input = await this.textarea()?.getInputElement();
    if (input) {
      await this.insertMentionAt(
        { ...sender, username: sender.name },
        { start: input.selectionStart, end: input.selectionEnd },
      );
    }
  }
  protected async mention(member: MentionCandidate) {
    const range = this.currentMentionQuery();
    if (!range) this.closeMentionSuggestions();
    else if (this.selectableCandidates().includes(member)) await this.insertMentionAt(member, range);
  }
  private async insertMentionAt(member: MentionCandidate, { start, end }: Pick<MentionRange, 'start' | 'end'>) {
    if (this.writeDisabled()) return;
    const uid = member === 'all' ? member : member.uid;
    const name = member === 'all' ? this.allName() : member.username || 'User ' + uid;
    const token = '@' + name + ' ';
    const old = this.display();
    const caret = start + token.length;
    const shift = caret - end;
    const display: EditableText = {
      text: old.text.slice(0, start) + token + old.text.slice(end),
      mentions: [
        ...old.mentions.filter((span) => span.end <= start),
        { uid, start, end: caret - 1 },
        ...old.mentions
          .filter((span) => span.start >= end)
          .map((span) => ({ ...span, start: span.start + shift, end: span.end + shift })),
      ],
    };
    if (member !== 'all') {
      const { uid, avatarUrl, gender, userGroup, username } = member;
      const infos = this.editing() ? this.editMentions : this.mentionInfos;
      infos.update((mentions) => new Map(mentions).set(uid, { uid, avatarUrl, gender, userGroup, username }));
    }
    this.text.set(wireText(display));
    this.closeMentionSuggestions();
    // Apply the textarea value before placing the caret; a later value write resets it.
    this.changeDetector.detectChanges();
    await this.setFocus();
    const input = await this.textarea()?.getInputElement();
    input?.setSelectionRange(caret, caret);
  }

  mentionSnapshot(): MentionInfo[] {
    const display = this.display();
    const known = this.currentMentions();
    const regions = findCodeRegions(display.text);
    const snapshot = new Map<number, MentionInfo>();
    for (const { uid, start, end } of display.mentions) {
      if (uid === 'all' || regions.some((region) => start >= region.start && start < region.end)) continue;
      const info = known.get(uid);
      snapshot.set(uid, { ...info, uid, gender: info?.gender ?? 0, username: display.text.slice(start + 1, end) });
    }
    return [...snapshot.values()];
  }
  protected readonly lengthPrompt = linkedSignal((): { oversized: boolean; fileName?: string } | undefined => {
    // A dismissal can arrive after the draft or conversation has been replaced.
    this.text();
    this.editing();
    this.chatId();
    this.selectedUploads();
    return undefined;
  });
  private readonly textFileBase = translateSignal('messages.composer.textFileBase');
  private readonly backLabel = translateSignal('messages.composer.backToEdit');
  private readonly sendLabel = translateSignal('messages.composer.sendAnyway');
  private readonly saveLabel = translateSignal('messages.composer.saveAnyway');
  private readonly fileLabel = translateSignal('messages.composer.sendTextFile');
  protected readonly lengthButtons = computed(() => {
    const prompt = this.lengthPrompt();
    if (!prompt) return [];
    const buttons = [{ text: this.backLabel(), role: 'cancel' }];
    if (!prompt.oversized)
      buttons.push({ text: this.editing() ? this.saveLabel() : this.sendLabel(), role: LengthAction.Send });
    if (prompt.fileName) buttons.push({ text: this.fileLabel(), role: LengthAction.File });
    return buttons;
  });

  protected resolveLengthPrompt(role?: string) {
    const prompt = this.lengthPrompt();
    this.lengthPrompt.set(undefined);
    if (!prompt || (role !== LengthAction.Send && role !== LengthAction.File) || !this.canSend() || !this.canWrite())
      return;
    if (role === LengthAction.File && prompt.fileName) {
      const file = new File([this.display().text], prompt.fileName, { type: 'text/plain' });
      const upload = this.attachmentUploads.create(file, AttachmentUploadPurpose.file);
      this.handoff(MessageType.file, [upload], true);
    } else if (role === LengthAction.Send && !prompt.oversized) {
      this.submitText();
    }
  }

  private submitText() {
    if (this.forwarding()) this.forwardSubmitted.emit(this.mentionSnapshot());
    else this.handoff(MessageType.text, this.selectedUploads());
  }

  private handoff(messageType: MessageType, uploads: AttachmentUpload[], convertedText = false) {
    if (!this.canWrite()) return false;
    if (messageType === MessageType.text || convertedText) this.closeMentionSuggestions();
    // Detach before emitting: the receiver may synchronously reset or destroy the composer.
    this.uploads.update((items) => items.filter((item) => !uploads.includes(item)));
    this.borrowedUploads.update((items) => items.filter((item) => !uploads.includes(item)));
    const attachmentIds = this.existing().map((attachment) => attachment.id);
    const spoilered = [...attachmentIds, ...uploads].filter((item) => this.spoilered().has(item));
    const sendMasks = spoilered.length > 0 || this.editing()?.attachments.some((item) => item.spoilered);
    if (messageType === MessageType.text) this.spoilered.set(new Set());
    this.submitted.emit({
      messageType,
      attachmentIds,
      ...(sendMasks ? { spoilered } : {}),
      uploads,
      ...(convertedText ? { convertedText } : {}),
      ...(messageType === MessageType.text ? { mentions: this.mentionSnapshot() } : {}),
    });
    return true;
  }
  submit() {
    if (this.lengthPrompt() || !this.canSend() || !this.canWrite()) return;
    const uploads = this.selectedUploads();
    if (!this.editing() && !this.forwarding()) {
      const files = uploads.filter((u) => u.purpose === AttachmentUploadPurpose.file);
      const voice = uploads.find((u) => u.purpose === AttachmentUploadPurpose.voice);
      if (files.length) return void this.handoff(MessageType.file, files);
      if (voice) return void this.handoff(MessageType.audio, [voice]);
    }
    // The editor trims the serialized Markdown (including mention tokens) before enqueueing.
    const bytes = new TextEncoder().encode(this.text().trim()).length;
    if (bytes > LONG_TEXT_BYTES) {
      const convertible = !this.editing() && !this.forwarding() && !uploads.length && !this.existing().length;
      this.lengthPrompt.set({
        oversized: bytes > MAX_TEXT_BYTES,
        fileName: convertible ? textFileName(this.display().text, this.textFileBase()) : undefined,
      });
      return;
    }
    this.submitText();
  }
  sticker(sticker: StickerSummary) {
    if (!this.canWrite() || !this.canSendSticker()) return false;
    if (!this.dockStickers()) this.closeStickers();
    this.submitted.emit({ messageType: MessageType.sticker, attachmentIds: [], sticker });
    return true;
  }
  protected sendVoice(file: File) {
    if (this.editing() || !this.canWrite()) return;
    const upload = this.addFile(file, AttachmentUploadPurpose.voice);
    if (!upload) return;
    if (this.handoff(MessageType.audio, [upload]) !== false) this.voice()?.reset();
  }
  protected discardVoice() {
    for (const upload of this.uploads()) if (upload.purpose === AttachmentUploadPurpose.voice) this.remove(upload);
  }
  protected key(event: KeyboardEvent) {
    if (this.writeDisabled() || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      this.enter(event);
      return;
    }
    if (this.candidates().length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      if (!this.currentMentionQuery()) {
        this.closeMentionSuggestions();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const candidates = this.selectableCandidates();
      if (candidates.length) {
        const selected = this.selectedSuggestion();
        const index = selected == null ? -1 : candidates.indexOf(selected);
        const next = event.key === 'ArrowDown' ? index + 1 : (index < 0 ? 0 : index) - 1;
        const member = candidates[(next + candidates.length) % candidates.length];
        this.explicitMentionUid.set(member === 'all' ? member : member.uid);
      }
      return;
    }
    if (!event.altKey && (event.ctrlKey || event.metaKey)) {
      const kind = shortcutFormatKind(event);
      if (kind) {
        event.preventDefault();
        void this.applyFormat(kind);
        return;
      }
    }
    if (
      event.key === 'ArrowUp' &&
      !this.forwarding() &&
      !this.text() &&
      !this.editing() &&
      !this.selectedUploads().length
    ) {
      event.preventDefault();
      this.editLast.emit();
      return;
    }
  }
  private enter(event: KeyboardEvent) {
    // The rendered list can still be open after the search returns no candidates.
    if (this.mentionList() || this.candidates().length) {
      const range = this.currentMentionQuery();
      const selected = this.selectedSuggestion();
      if (range && !selected && event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (!range) {
        this.closeMentionSuggestions();
      } else if (selected && !event.repeat) {
        const position = this.selectedMentionPosition();
        if (!position) return;
        if (position.scrollTop != null) position.list.scrollTop = position.scrollTop;
        else void this.insertMentionAt(selected, range);
      }
    } else if (!event.shiftKey && !this.mobile) {
      event.preventDefault();
      if (!event.repeat) this.submit();
    }
  }
}
