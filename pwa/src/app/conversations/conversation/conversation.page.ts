import { profileRoute } from '../../navigation/profile-route';
import { MessageLinkPreviews } from '../../messages/message-link-previews';
import { DraftLinkPreviews } from '../../messages/draft-link-previews';
import { draftLinkUrls } from '../../messages/draft-link-urls';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectorRef,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
  viewChildren,
  type OnDestroy,
  type Signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { isAppForeground } from '../../pwa/app-foreground';
import {
  IonAlert,
  IonBadge,
  IonButton,
  IonButtons,
  IonContent,
  IonFab,
  IonFabButton,
  IonFooter,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonPopover,
  IonRouterOutlet,
  IonSpinner,
  IonTitle,
  IonToast,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { registerEscape } from '../../navigation/escape-navigation';
import { DiscardChanges, DiscardReason } from '../../navigation/discard-changes';
import {
  archive,
  archiveOutline,
  arrowRedoOutline,
  arrowUndoOutline,
  at,
  chatbubbles,
  chevronBack,
  chevronDown,
  chevronUpOutline,
  closeCircleOutline,
  closeOutline,
  createOutline,
  ellipsisVertical,
  heartOutline,
  informationCircleOutline,
  listOutline,
  linkOutline,
  notificationsOffOutline,
  notificationsOutline,
  optionsOutline,
  searchOutline,
  trashOutline,
} from 'ionicons/icons';
import {
  finalize,
  firstValueFrom,
  forkJoin,
  of,
  shareReplay,
  Subject,
  takeUntil,
  timer,
  type Observable,
  type Subscription,
} from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  GroupKind,
  GroupRole,
  LinkPreviewInputStatus,
  LinkPreviewStatus,
  type LinkPreviewInput,
  type MentionInfo,
  MessageType,
  NotificationType,
  ServerWsMessageType,
  type MessageResponse,
  type PinResponse,
  type StickerSummary,
  type ThreadUpdatePayload,
} from '../../../generated/models';
import { connectionStatus } from '../../api/connection-status';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcError, RpcErrorCode, RpcTransportError } from '../../api/rpc-error';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { ChatAvatar, conversationAvatar } from '../../chats/chat-avatar/chat-avatar';
import { ChatMute } from '../../chats/chat-mute/chat-mute';
import { ChatChangeKind, ChatStore, unreadHistoryBoundary } from '../../chats/chat-store';
import { SpeakingAction } from '../../chats/speaking';
import { MAX_UNREAD } from '../../chats/unread-events';
import { ForwardPicker } from '../../messages/forward-picker/forward-picker';
import { ForwardedLabel } from '../../messages/forwarded-label';
import {
  canForward,
  canSelect,
  ForwardSelectionError,
  forwardSourceMessage,
  MAX_FORWARD_MESSAGES,
} from '../../messages/forwarding';
import { MessageActions } from '../../messages/message-actions';
import { isMessageChange, recalledMessageIds, redactDeletedMessage } from '../../messages/message-change';
import { MessageComposer, type Composition } from '../../messages/message-composer/message-composer';
import { AvatarMention } from '../../messages/avatar-mention';
import { allMentionOffsets } from '../../markdown/mentions';
import { MessageDatePipe } from '../../messages/message-date.pipe';
import { MessageMenu } from '../../messages/message-menu/message-menu';
import { MessageDelivery } from '../../messages/message-delivery';
import { MessageOutbox, type OutgoingMessage } from '../../messages/message-outbox';
import { MessageSync, requiresMessagePurge } from '../../messages/message-sync';
import { MessagePreview } from '../../messages/message-preview/message-preview';
import { isVisibleMessage } from '../../messages/message-visibility';
import { visibleReactions } from '../../messages/reaction-state';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { Message, type MessageContent } from '../../messages/message/message';
import { isMembershipMessage } from '../../messages/system-message';
import { userColors } from '../../messages/user-colors';
import { VoiceBar } from '../../messages/voice-player/voice-bar';
import { VoicePlayback } from '../../messages/voice-player/voice-playback';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { GroupPresenceDisplay, UserPresenceDisplay } from '../../presence/presence-display';
import { DiagnosticsActions } from '../../pwa/diagnostics-actions';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { scrollActivity } from '../../scrolling/scroll-activity';
import { SessionStore } from '../../session/session-store';
import { ChatOpenPosition } from '../../settings/chat-open-position';
import { Preferences } from '../../settings/preferences';
import { LoadError } from '../../ui/load-error/load-error';
import {
  ConversationNavigation,
  ConversationTargetKind,
  MessageNavigation,
  parseMessageId,
  type ConversationTarget,
} from '../conversation-navigation';
import { ConversationError, ConversationStore, LoadResult, PageDirection } from '../conversation-store';
import { isUnreadMessage, type MessageAnchor, type MessageRange } from '../conversation-window';
import { ConversationViewportHeader } from '../conversation-viewport-header';
import { ReactionVisibility } from '../reaction-visibility';
import { DraftStore } from '../draft-store';
import { type ReadingPosition, ReadingPositions } from '../reading-positions';
import {
  groupBlockedRows,
  type BlockedGroup,
  messageRows,
  showMessageDetails,
  stickyAvatarOffset,
  viewportBottomRow,
} from '../message-rows';
import { MessageListSkeleton } from './message-list-skeleton';
import {
  countThrough,
  excludeRecalled,
  includeArrival,
  readCoverage,
  ReadTargets,
  remainingUnread,
  type ReadCoverage,
  type ReadTarget,
  type UnreadBase,
} from './unread-progress';
import { SelectionRangeButton } from './selection-range-button';
import { findSelectionInterval, selectionDirectionAfterScroll, type SelectionEdges } from './selection-range';

const enum PositionKind {
  Bottom,
  Latest,
  Unread,
  Message,
  Reaction,
  Anchor,
  Follow,
}

const enum ViewportPhase {
  Pending,
  Restoring,
  Confirmed,
}

type ViewportState =
  | { phase: ViewportPhase.Pending | ViewportPhase.Confirmed }
  | { phase: ViewportPhase.Restoring; position: ScrollPosition };

const enum FollowMode {
  Following,
  Paused,
  Reading,
}

export enum ThreadError {
  Load = 1,
  Update,
}

enum ThreadActionKind {
  Subscribe,
  Archive,
  Unarchive,
}

enum NavigationOrigin {
  Down,
  Pinned,
  Reaction,
  Mention,
  Reply,
}

type NavigationTarget = (ConversationTarget | { type: ConversationTargetKind.Unread }) & {
  origin?: NavigationOrigin;
};

enum PositioningPhase {
  Idle,
  Loading,
  Positioning,
}

type PositioningState =
  | { phase: PositioningPhase.Idle; position?: undefined }
  | { phase: PositioningPhase.Loading; position?: ScrollPosition }
  | { phase: PositioningPhase.Positioning; position: ScrollPosition };

class PositioningTask {
  private readonly state = signal<PositioningState>({ phase: PositioningPhase.Loading });
  readonly pending = computed(() => this.state().phase !== PositioningPhase.Idle);
  readonly loading = computed(() => this.state().phase === PositioningPhase.Loading);
  readonly position = computed(() => this.state().position);

  constructor(readonly target: NavigationTarget) {}

  place(position: ScrollPosition) {
    this.state.set({ phase: PositioningPhase.Positioning, position });
  }

  async loadMore(store: ConversationStore, position: ScrollPosition) {
    const loading = { phase: PositioningPhase.Loading, position } as const;
    this.state.set(loading);
    const result = await store.load(PageDirection.Newer);
    if (this.state() !== loading) return LoadResult.Cancelled;
    if (result === LoadResult.Success) this.place(position);
    else this.finish();
    return result;
  }

  finishOpen() {
    if (this.loading() && !this.position()) this.finish();
  }

  finish() {
    this.state.set({ phase: PositioningPhase.Idle });
  }
}

const ATTENTION_SPINNER_DELAY_MS = 150;
const READ_PAUSE_MS = 1000;
const CAPPED_READ_INTERVAL = 100;
const READING_SCROLL_INTENT_MS = 1000;
const BOTTOM_TOLERANCE_PX = 1;

type SelectedMessage = MessageResponse | OutgoingMessage;

type ViewportAnchor = MessageAnchor & {
  type: PositionKind.Anchor;
  alignFallbackToTop?: boolean;
  topInset?: number;
  skipDeleted?: boolean;
};
type ViewportPosition = { type: PositionKind.Bottom; pausedAnchor?: ViewportAnchor } | ViewportAnchor;

interface ViewportReplacement {
  manual?: ViewportPosition;
  paused?: ViewportAnchor;
}

interface ReadingViewport {
  anchor: ViewportAnchor;
  nonMembershipAnchor?: ViewportAnchor;
}

type ScrollPosition =
  | (ViewportPosition & { lastRequestedCursor?: SnowflakeID })
  | { type: PositionKind.Latest }
  | { type: PositionKind.Follow }
  | { type: PositionKind.Unread; boundary: SnowflakeID; divider: boolean; lastRequestedCursor?: SnowflakeID }
  | { type: PositionKind.Message | PositionKind.Reaction; messageId: SnowflakeID };

function viewportTarget(viewport?: ViewportPosition, pausedAnchor?: ViewportAnchor) {
  if (!viewport) return;
  if (viewport.type === PositionKind.Bottom) return { around: undefined };
  return {
    around: viewport.messageId,
    visibleThrough: viewport.visibleThrough,
    preferCentered: viewport === pausedAnchor,
  };
}

function isViewportRestore(position: ScrollPosition | undefined) {
  return (
    (position?.type === PositionKind.Anchor && position.visibleThrough != null) ||
    (position?.type === PositionKind.Bottom && position.pausedAnchor != null)
  );
}

interface ConversationEntry {
  chatId: SnowflakeID;
  threadId?: SnowflakeID;
  version: number;
}

interface ReadProgress {
  entry: ConversationEntry;
  uid: number;
  message: ReadTarget;
}

@Component({
  selector: 'app-conversation',
  templateUrl: './conversation.page.html',
  styleUrls: ['../conversation-header.scss', './conversation.page.scss'],
  providers: [ConversationStore, MessageActions],
  host: {
    '[class.details-open]': 'sidebarOpen() || stickerSidebarOpen()',
    '(dragover)': 'composer()?.dragover($event)',
    '(drop)': 'composer()?.drop($event)',
    '(document:visibilitychange)': 'visibilityChanged()',
    '(window:focus)': 'windowActivityChanged()',
    '(window:blur)': 'windowActivityChanged()',
    '(window:pagehide)': 'saveDraft(); flushReadingPosition(); flushReadProgress()',
  },
  imports: [
    ConversationViewportHeader,
    ForwardPicker,
    ForwardedLabel,
    AvatarMention,
    ContentScrollbars,
    MessageDatePipe,
    TranslocoPipe,
    GroupPresenceDisplay,
    UserPresenceDisplay,
    ChatMute,
    ChatAvatar,
    RouterLink,
    Message,
    MessageMenu,
    MessageListSkeleton,
    MessageComposer,
    DraftLinkPreviews,
    MessageLinkPreviews,
    MessagePreview,
    SelectionRangeButton,
    VoiceBar,
    LoadError,
    DiagnosticsActions,
    NgTemplateOutlet,
    IonAlert,
    IonBadge,
    IonButton,
    IonButtons,
    IonContent,
    IonFab,
    IonFabButton,
    IonFooter,
    IonHeader,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonPopover,
    IonSpinner,
    IonTitle,
    IonToolbar,
    IonToast,
  ],
})
export class ConversationPage implements OnDestroy {
  protected readonly profileRoute = profileRoute;
  readonly detailsContext = computed(() => ({
    chatId: this.id(),
    threadId: this.threadId(),
    threadRoot: this.threadRoot(),
  }));
  protected readonly stickySender = signal<MessageContent['sender'] | undefined>(undefined);
  protected readonly stickyOffset = signal(0);
  protected readonly stickyRow = signal<number | undefined>(undefined);
  private readonly wide = window.matchMedia('(min-width: 1200px)');
  protected readonly largeScreen = signal(this.wide.matches);
  private readonly panels = inject(PanelNavigation);
  protected readonly sidebarOpen = computed(() => this.panels.sidebar());
  protected readonly stickerSidebarOpen = computed(
    () => this.largeScreen() && !this.selecting() && !!this.composer()?.stickersVisible(),
  );
  protected stickersOpened() {
    if (this.largeScreen() && this.sidebarOpen()) void this.panels.close();
  }
  protected readonly infoIcon = informationCircleOutline;
  protected details() {
    this.composer()?.closeStickers();
    if (this.sidebarOpen()) void this.panels.close();
    else
      void this.router.navigate([
        '/chats/chat',
        decodeId(this.id()),
        ...(this.threadId() ? ['thread', decodeId(this.threadId()!)] : []),
        'info',
      ]);
  }
  protected readonly toolbarIcons = {
    chatbubbles,
    searchOutline,
    forwardOutline: arrowRedoOutline,
    notificationsOutline,
    notificationsOffOutline,
    chevronBack,
    ellipsisVertical,
  };
  protected search() {
    return this.router.navigate(['/chats/chat', decodeId(this.id()), 'search']);
  }
  protected readonly compactToolbar = signal(false);
  protected readonly groupToolbar = computed(() => !this.threadId() && !this.chatTitle().isDm);
  protected readonly groupVisibleActions = signal(3);
  private readonly groupActions = viewChild('groupActions', { read: ElementRef }) as Signal<
    ElementRef<HTMLElement> | undefined
  >;
  private readonly toolbar = viewChild('toolbar', { read: ElementRef }) as Signal<ElementRef<HTMLElement> | undefined>;
  private readonly toolbarActions = viewChild('toolbarActions', { read: ElementRef }) as Signal<
    ElementRef<HTMLElement> | undefined
  >;
  private readonly titleText = viewChild<ElementRef<HTMLElement>>('titleText');
  private expandedActionsWidth = 0;

  private measureToolbar() {
    if (this.groupToolbar()) {
      this.measureGroupToolbar();
      return;
    }
    const text = this.titleText()?.nativeElement;
    const actions = this.toolbarActions()?.nativeElement;
    const title = text?.parentElement;
    const available = title?.clientWidth ?? 0;
    const actionsWidth = actions?.offsetWidth ?? 0;
    if (!text || !title || !available || !actionsWidth) return;
    const preview = text.querySelector('app-message-preview');
    const naturalText = Math.max(text.offsetWidth, text.scrollWidth, preview?.scrollWidth ?? 0);
    const avatar = title.firstElementChild as HTMLElement;
    const gap = parseFloat(getComputedStyle(title).columnGap) || 0;
    const natural = avatar.offsetWidth + gap + naturalText;
    const expanded = this.compactToolbar() ? available - this.expandedActionsWidth + actionsWidth : available;
    if (!this.compactToolbar()) this.expandedActionsWidth = actionsWidth;
    this.compactToolbar.set(this.compactToolbar() ? natural + 1 > expanded : natural > expanded);
  }
  private measureGroupToolbar() {
    const text = this.titleText()?.nativeElement;
    const title = text?.parentElement;
    const actions = this.groupActions()?.nativeElement;
    if (!text || !title?.clientWidth || !actions?.offsetWidth) return;
    const name = text.querySelector('.conversation-name')!;
    const range = document.createRange();
    range.selectNodeContents(name);
    const nameWidth = range.getBoundingClientRect().width;
    const status = text.querySelector('.connection-status');
    if (status) range.selectNodeContents(status);
    const counts = text.querySelector<HTMLElement>('.group-counts');
    const countWidths = counts ? Array.from(counts.children, (element) => (element as HTMLElement).scrollWidth) : [];
    const natural = Math.max(
      nameWidth,
      status ? range.getBoundingClientRect().width : 0,
      countWidths.reduce((sum, width) => sum + width, 0) +
        (counts ? parseFloat(getComputedStyle(counts).columnGap) || 0 : 0),
    );
    const width = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      return element.offsetWidth + (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0);
    };
    const buttons = Array.from(actions.querySelectorAll<HTMLElement>('ion-button:not(.overflow-action)'));
    const more = actions.querySelector<HTMLElement>('.overflow-action')!;
    const avatar = title.firstElementChild as HTMLElement;
    const available =
      title.clientWidth +
      actions.offsetWidth -
      avatar.offsetWidth -
      (parseFloat(getComputedStyle(title).columnGap) || 0);
    let visible = buttons.length;
    while (visible > 0) {
      const actionsWidth =
        buttons.slice(0, visible).reduce((sum, button) => sum + width(button), 0) +
        (visible < buttons.length ? width(more) : 0);
      if (natural + actionsWidth <= available) break;
      visible--;
    }
    this.groupVisibleActions.set(visible);
  }
  protected readonly muteBusy = linkedSignal({ source: () => this.entryKey(), computation: () => false });
  protected readonly muted = computed(() => this.chatInfo.isMuted(this.id()));
  private readonly muteMenu = viewChild.required(ChatMute);
  private readonly muteError = viewChild.required<IonToast>('muteError');
  protected async toggleMute() {
    if (this.muteBusy()) return;
    const entry = this.entryKey();
    this.muteBusy.set(true);
    try {
      await this.muteMenu().toggle(this.id());
    } catch {
      if (entry === this.entryKey()) await this.muteError().present();
    } finally {
      if (entry === this.entryKey()) this.muteBusy.set(false);
    }
  }
  private readonly editTarget = linkedSignal<MessageResponse | OutgoingMessage | undefined>(() => {
    this.entryVersion();
    return undefined;
  });
  protected readonly editing = computed(() => {
    const target = this.editTarget();
    return target && ('delivery' in target ? untracked(target.message) : target);
  });
  protected readonly editingPendingCreate = computed(() => {
    const target = this.editTarget();
    return !!target && 'delivery' in target && !target.editId && this.editing()?.id == null;
  });
  private readonly initialEditLinks = computed(() => {
    const target = this.editTarget();
    const choices = target && 'delivery' in target ? untracked(() => target.body.metadata?.linkPreviews) : undefined;
    return (
      choices ??
      (this.editing()?.metadata?.linkPreviews ?? [])
        .filter((preview) => preview.status === LinkPreviewStatus.disabled)
        .map(({ url }) => ({ url, status: LinkPreviewInputStatus.disabled }))
    );
  });
  protected readonly editingUploads = computed(() => {
    const target = this.editTarget();
    return target && 'delivery' in target ? untracked(() => target.uploads) : [];
  });
  protected startEdit(message: MessageResponse | OutgoingMessage) {
    const content = 'delivery' in message ? message.message() : message;
    if (
      !this.chatInfo.canSpeak(
        this.id(),
        content.replyRootId ? SpeakingAction.ThreadReply : SpeakingAction.ChatMessage,
        this.conversationInfo()?.kind,
      )
    )
      return;
    this.editTarget.set(message);
    this.editText.set(this.editing()?.message ?? '');
    this.editLinks.set([...this.initialEditLinks()]);
    this.linkPreviewOpen.set(false);
    void this.composer()?.setFocus();
  }
  protected editLastMessage() {
    const row = [...this.rows()]
      .reverse()
      .find(
        (row) =>
          row.message.sender.uid === this.session.user()?.uid &&
          !row.message.isDeleted &&
          row.message.messageType === MessageType.text &&
          !row.message.forwardedFrom,
      );
    const message = row?.outgoing ?? row?.confirmed;
    if (message) this.startEdit(message);
  }
  private readonly discardChanges = inject(DiscardChanges);
  private readonly injector = inject(Injector);
  protected async escapeComposer() {
    if (this.linkPreviewOpen()) {
      this.linkPreviewOpen.set(false);
      return true;
    }
    const entry = this.entryKey();
    const composer = this.composer();
    if (this.selecting()) {
      this.cancelSelection();
      return true;
    }
    if (composer?.voiceActive()) {
      if (await this.discardChanges.confirm(DiscardReason.Recording)) {
        if (this.isCurrent(entry)) {
          composer.cancelRecording();
          afterNextRender(() => void composer.setFocus(), { injector: this.injector });
        }
      }
      return true;
    }
    if (this.editing()) {
      const target = this.editTarget();
      if (this.hasEditChanges() && !(await this.discardChanges.confirm(DiscardReason.MessageEdit))) return true;
      if (!this.isCurrent(entry) || target !== this.editTarget()) return true;
      this.cancelEdit();
    } else if (this.replyTo() || this.savedReplyId()) this.cancelReply();
    else {
      if (composer?.hasUnsavedAttachments()) {
        if (!(await this.discardChanges.confirm(DiscardReason.Attachments)) || !this.isCurrent(entry)) return true;
      }
      return false;
    }
    afterNextRender(() => void this.composer()?.setFocus(), { injector: this.injector });
    return true;
  }
  protected cancelEdit() {
    this.editTarget.set(undefined);
    this.editText.set('');
    this.editLinks.set([]);
    this.linkPreviewOpen.set(false);
  }
  private hasEditChanges() {
    const editing = this.editing();
    if (!editing) return false;
    const disabled = new Set(
      this.editLinks()
        .filter((choice) => choice.status === LinkPreviewInputStatus.disabled)
        .map(({ url }) => url),
    );
    return (
      this.editText() !== (editing.message ?? '') ||
      !!this.composer()?.hasAttachmentEdits() ||
      draftLinkUrls(this.editText()).some(
        (url) =>
          disabled.has(url) !==
          this.initialEditLinks().some(
            (preview) => preview.url === url && preview.status === LinkPreviewInputStatus.disabled,
          ),
      )
    );
  }

  private async confirmLeaveEdit() {
    if (!this.hasEditChanges()) return true;
    const entry = this.entryKey();
    const target = this.editTarget();
    return (
      (await this.discardChanges.confirm(DiscardReason.MessageEdit)) &&
      entry === this.entryKey() &&
      target === this.editTarget()
    );
  }

  protected readonly PageDirection = PageDirection;
  protected readonly ConversationTargetKind = ConversationTargetKind;
  protected readonly ConversationError = ConversationError;
  protected readonly ThreadError = ThreadError;
  protected readonly session = inject(SessionStore);
  protected readonly preferences = inject(Preferences);
  protected readonly conversation = inject(ConversationStore);
  private readonly messageSync = inject(MessageSync);
  private readonly chatInfo = inject(ChatStore);
  private readonly router = inject(Router);
  private readonly drafts = inject(DraftStore);
  private readonly readingPositions = inject(ReadingPositions);
  protected readonly outbox = inject(MessageOutbox);
  private readonly messageActions = inject(MessageActions);
  private selectionVersion = 0;
  protected readonly selectionIcons = {
    cancel: closeOutline,
    forward: arrowRedoOutline,
    recall: trashOutline,
  };
  protected readonly recalling = signal(false);
  protected readonly pendingRecall = signal<readonly SelectedMessage[] | undefined>(undefined);
  protected readonly recallResult = signal<{ succeeded: number; failed: number } | undefined>(undefined);
  protected readonly canRecallSelection = computed(
    () =>
      this.selectedMessages().size > 0 &&
      [...this.selectedMessages().values()].every((message) => this.canRecallSelectedMessage(message)),
  );
  private readonly conversationInfo = computed(() => this.chatInfo.conversationInfo(this.id(), this.threadId()));
  protected readonly groupChatWriteRestricted = computed(() =>
    this.chatInfo.groupChatWriteRestricted(this.id(), this.conversationInfo()?.kind),
  );
  protected readonly groupChatWriteDisabled = computed(() =>
    this.chatInfo.groupChatWriteDisabled(this.id(), this.conversationInfo()?.kind),
  );
  protected readonly selecting = signal(false);
  protected readonly selectedMessages = signal<ReadonlyMap<SnowflakeID | string, SelectedMessage>>(new Map());
  private readonly selectionDirection = signal<PageDirection | undefined>(undefined);
  private selectionScroll?: { top: number; edges: SelectionEdges };
  private readonly selectionEdges = signal<SelectionEdges>(
    {},
    {
      equal: (a, b) =>
        a[PageDirection.Older] === b[PageDirection.Older] && a[PageDirection.Newer] === b[PageDirection.Newer],
    },
  );
  private readonly selectionAnchors = computed(() => {
    let oldest: SnowflakeID | undefined;
    let newest: SnowflakeID | undefined;
    for (const source of this.selectedMessages().values()) {
      const message = forwardSourceMessage(source);
      if (!message || !canSelect(message)) continue;
      if (oldest == null || message.id < oldest) oldest = message.id;
      if (newest == null || message.id > newest) newest = message.id;
    }
    return { [PageDirection.Older]: oldest, [PageDirection.Newer]: newest };
  });
  private readonly selectionCandidates = computed(() => {
    const byId = new Map<SnowflakeID, SelectedMessage>();
    for (const row of this.rows()) {
      if (row.blockedGroup && !row.blockedGroup.expanded) continue;
      const source = row.outgoing ?? row.confirmed!;
      const message = forwardSourceMessage(source);
      if (message && canSelect(message)) byId.set(message.id, source);
    }
    // An acknowledged outbox row can appear out of server ID order.
    const ids = [...byId.keys()].sort((a, b) => a - b);
    return { sources: ids.map((id) => byId.get(id)!), indices: new Map(ids.map((id, index) => [id, index])) };
  });
  protected readonly selectionRange = computed(() => {
    if (!this.selecting() || this.recalling() || this.pendingNavigation() || this.conversation.loading()) return;
    const direction = this.selectionDirection();
    if (direction == null) return;
    const interval = this.selectionInterval(direction, this.selectionEdges()[direction]);
    if (!interval) return;
    const count = interval.end - interval.start;
    const remaining = this.selectionLimit - this.selectedMessages().size;
    return { ...interval, direction, count, remaining, overLimit: count > remaining };
  });
  private selectionInterval(direction: PageDirection, edge: SnowflakeID | undefined) {
    return findSelectionInterval(
      direction,
      this.selectionAnchors()[direction],
      edge,
      this.conversation.page(),
      () => this.selectionCandidates().indices,
    );
  }
  protected readonly forwardSources = signal<readonly SelectedMessage[]>([]);
  protected readonly topicForwardOpen = signal(false);
  protected readonly selectionLimit = MAX_FORWARD_MESSAGES;
  protected readonly canSelect = (source: SelectedMessage) => {
    const message = forwardSourceMessage(source);
    return !!message && canSelect(message);
  };
  protected readonly forwardError = signal<ForwardSelectionError | undefined>(undefined);
  private selectionKey(message: SelectedMessage) {
    return 'delivery' in message || this.selectedMessages().has(message.clientGeneratedId)
      ? message.clientGeneratedId
      : message.id;
  }
  protected isSelected(id: SnowflakeID | undefined, clientGeneratedId: string) {
    return this.selectedMessages().has(clientGeneratedId) || (id != null && this.selectedMessages().has(id));
  }
  protected beginSelection(message: SelectedMessage) {
    if (!this.canSelect(message)) return;
    this.selectionVersion++;
    this.recallResult.set(undefined);
    this.selectionScroll = undefined;
    this.selectionDirection.set(undefined);
    this.selecting.set(true);
    this.forwardError.set(undefined);
    const key = 'delivery' in message ? message.clientGeneratedId : message.id;
    this.selectedMessages.set(new Map([[key, message]]));
  }
  protected toggleSelection(message: SelectedMessage) {
    if (this.recalling() || !this.canSelect(message)) return;
    this.forwardError.set(undefined);
    const key = this.selectionKey(message);
    this.selectedMessages.update((selected) => {
      const next = new Map(selected);
      if (next.has(key)) next.delete(key);
      else if (next.size < MAX_FORWARD_MESSAGES) next.set(key, message);
      return next;
    });
  }
  protected async selectToHere(direction: PageDirection) {
    const version = this.selectionVersion;
    const navigation = this.positioningTask();
    const bounds = await this.trackScroll();
    if (
      !bounds?.measured ||
      version !== this.selectionVersion ||
      navigation !== this.positioningTask() ||
      !this.isCurrent()
    )
      return;
    const range = this.selectionRange();
    if (range?.direction !== direction || range.overLimit) return;

    const next = new Map(this.selectedMessages());
    for (const source of this.selectionCandidates().sources.slice(range.start, range.end))
      next.set(this.selectionKey(source), source);
    this.forwardError.set(undefined);
    this.selectionDirection.set(undefined);
    this.selectedMessages.set(next);
  }
  protected cancelSelection() {
    this.selectionVersion++;
    this.recalling.set(false);
    this.pendingRecall.set(undefined);
    this.recallResult.set(undefined);
    this.selecting.set(false);
    this.selectionScroll = undefined;
    this.selectionDirection.set(undefined);
    this.forwardError.set(undefined);
    this.selectedMessages.set(new Map());
  }
  protected forwardSelection() {
    if (this.recalling() || !this.selectedMessages().size) return;
    this.forwardError.set(undefined);
    const sources = [...this.selectedMessages().values()];
    if (
      sources.some((source) => {
        const message = forwardSourceMessage(source);
        return !message || !canForward(message, sources.length);
      })
    ) {
      this.forwardError.set(ForwardSelectionError.Unavailable);
      return;
    }
    this.forwardSources.set(sources);
  }

  private canRecallSelectedMessage(selected: SelectedMessage) {
    const message = 'delivery' in selected ? selected.message() : selected;
    const chat = this.conversationInfo();
    return (
      !message.isDeleted &&
      !this.groupChatWriteDisabled() &&
      !(chat?.kind === GroupKind.dm && this.relationship()?.canDm === false) &&
      (chat?.myRole === GroupRole.admin || message.sender.uid === this.session.user()?.uid)
    );
  }
  protected recallSelection() {
    if (!this.recalling() && this.canRecallSelection()) this.pendingRecall.set([...this.selectedMessages().values()]);
  }
  protected async confirmRecallSelection(event: CustomEvent<{ role?: string }>) {
    const messages = this.pendingRecall();
    this.pendingRecall.set(undefined);
    if (event.detail.role !== 'confirm' || !messages || this.recalling() || this.groupChatWriteDisabled()) return;
    const version = this.selectionVersion;
    const entry = this.entryKey();
    const current = () => !this.destroyRef.destroyed && version === this.selectionVersion && entry === this.entryKey();
    this.recalling.set(true);
    this.recallResult.set(undefined);
    let succeeded = 0;
    let failed = 0;
    const ready: { key: SnowflakeID | string; message: MessageResponse }[] = [];
    for (const message of messages) {
      if (!current()) return;
      const key = this.selectionKey(message);
      if (!this.selectedMessages().has(key)) continue;
      if (!this.canRecallSelectedMessage(message)) {
        failed++;
        continue;
      }
      try {
        const published = 'delivery' in message ? await this.outbox.waitForPublication(message) : message;
        if (!current()) return;
        if (!this.selectedMessages().has(key)) continue;
        ready.push({ key, message: published });
      } catch {
        if (!current()) return;
        failed++;
      }
    }
    if (!current()) return;
    // Publication waits may have allowed remote deletions or permission changes.
    const batch = ready.filter(({ key, message }) => {
      if (!this.selectedMessages().has(key)) return false;
      if (this.canRecallSelectedMessage(message)) return true;
      failed++;
      return false;
    });
    if (batch.length) {
      try {
        const result = await this.messageActions.recallMany(
          entry.chatId,
          batch.map(({ message }) => message),
        );
        if (!current()) return;
        const deleted = new Set(result.messageIds);
        succeeded = batch.filter(({ message }) => deleted.has(message.id)).length;
        failed += batch.length - succeeded;
        this.selectedMessages.update((selected) => {
          const next = new Map(selected);
          for (const { key, message } of batch) if (deleted.has(message.id)) next.delete(key);
          return next;
        });
      } catch {
        if (!current()) return;
        failed += batch.length;
      }
    }
    this.recalling.set(false);
    if (!this.selectedMessages().size) this.cancelSelection();
    this.recallResult.set({ succeeded, failed });
  }

  private readonly destroyRef = inject(DestroyRef);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly api = inject(RpcApi);
  protected readonly connectionStatus = connectionStatus(
    () =>
      this.active() &&
      this.accessible() &&
      (this.messageSync.replayingChat() === this.id() || this.conversation.recovering())
        ? this.entryKey()
        : undefined,
    'connection.syncingMessages',
  );
  protected readonly realtime = inject(Connection);
  private readonly navigation = inject(ConversationNavigation);
  protected readonly document = inject(DOCUMENT);
  private readonly hostElement = inject(ElementRef<HTMLElement>);
  private readonly composerFooter = viewChild.required('composerFooter', { read: ElementRef<HTMLElement> });
  private readonly content = viewChild(IonContent);
  private readonly contentElement = viewChild(IonContent, { read: ElementRef<HTMLElement> });
  private readonly messageContent = viewChild.required<ElementRef<HTMLElement>>('messageContent');
  protected readonly composer = viewChild(MessageComposer);
  draftAttachmentPreview(id: SnowflakeID) {
    return this.composer()?.draftAttachmentPreview(id);
  }
  stickerPreview(stickerId: SnowflakeID, packId?: SnowflakeID) {
    return this.composer()?.stickerPreview(stickerId, packId);
  }
  readonly canSendSticker = computed(
    () => this.accessible() && !this.selecting() && !!this.composer()?.canSendSticker(),
  );
  sendSticker(sticker: StickerSummary) {
    return this.canSendSticker() && (this.composer()?.sticker(sticker) ?? false);
  }
  private readonly unreadSeparator = viewChild<ElementRef<HTMLElement>>('unreadSeparator');
  protected readonly menu = viewChild(MessageMenu);
  private readonly forwardCovered = computed(
    () => this.forwardSources().length > 0 || this.topicForwardOpen() || this.menu()?.forwardOpen() === true,
  );
  private readonly readingCovered = computed(() => this.panels.covered() || this.forwardCovered());
  private readonly messages = viewChildren(Message);
  private readonly messageElements = viewChildren(Message, { read: ElementRef<HTMLElement> });
  protected readonly isGroup = computed(() => this.conversationInfo()?.kind === GroupKind.group);
  protected readonly profileGroupId = computed(() => (this.isGroup() ? this.id() : undefined));
  readonly id = input.required<SnowflakeID, string>({ transform: encodeId });
  readonly threadId = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: (id) => (id ? encodeId(id) : undefined),
  });
  readonly reply = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: parseMessageId,
  });
  private readonly entryVersion = signal(0);
  private readonly entryKey = computed<ConversationEntry>(() => ({
    chatId: this.id(),
    threadId: this.threadId(),
    version: this.entryVersion(),
  }));
  protected readonly accessible = computed(() => this.chatInfo.isAccessible(this.id(), this.threadId()));
  protected readonly blocks = inject(BlockedGroupMessages);
  protected readonly blockedGroupUsers = computed(() => (this.isGroup() ? this.blocks.activeIds() : undefined));
  protected readonly waitingForBlocks = computed(() => this.isGroup() && this.blocks.waiting());
  protected readonly chatTitle = computed(() => {
    const chat = this.chatInfo.get(this.id());
    const isDm = chat?.kind === GroupKind.dm;
    return {
      name: isDm ? chat.peer?.username : chat?.name,
      isDm,
      avatar: conversationAvatar(
        chat,
        this.waitingForBlocks() || this.blockedRoot() ? undefined : this.threadRoot(),
        !!this.threadId(),
      ),
    };
  });
  protected readonly showMessageDetails = computed(() =>
    showMessageDetails(this.chatInfo.get(this.id())?.kind, this.preferences),
  );
  protected readonly allMentionEnabled = computed(
    () => this.mentionsEnabled() && !this.threadId() && this.chatInfo.get(this.id())?.myRole === GroupRole.admin,
  );
  protected readonly mentionsEnabled = computed(() => this.chatInfo.get(this.id())?.kind === GroupKind.group);
  protected readonly stickyAvatarsEnabled = computed(
    () => !this.selecting() && this.showMessageDetails() && !this.preferences.showAllAvatars(),
  );
  private readonly loadedThreadRoot = linkedSignal({
    source: this.entryKey,
    computation: (): MessageResponse | undefined => undefined,
  });
  private threadRootUpdate?: ThreadUpdatePayload;
  private threadRootVersion = 0;
  private threadRootRead?: { entry: ConversationEntry; request: Observable<MessageResponse> };
  protected readonly blockedRoot = computed(() => {
    const root = this.threadRoot();
    return root && this.isGroup() && this.blocks.hides(root);
  });
  protected readonly threadRoot = computed(() => {
    if (!this.accessible()) return undefined;
    const rootId = this.threadId();
    return rootId
      ? (this.conversation.items().find((message) => message.id === rootId) ??
          this.chatInfo.threadSummary(rootId)?.threadRootMessage ??
          this.loadedThreadRoot())
      : undefined;
  });
  /** Root plus replies; a root without threadInfo has no live replies. */
  private readonly topicMessageCount = computed(() => {
    if (!this.accessible()) return undefined;
    const rootId = this.threadId();
    if (!rootId) return undefined;
    const root = this.threadRoot();
    const rootCount = root?.isDeleted ? 0 : 1;
    if (root && 'threadInfo' in root) return (root.threadInfo?.replyCount ?? 0) + rootCount;
    const replies = this.chatInfo.threadSummary(rootId)?.replyCount;
    if (replies != null) return replies + rootCount;
    return root ? rootCount : undefined;
  });
  protected readonly canSendMessage = computed(() => {
    if (!this.accessible()) return false;
    const threadId = this.threadId();
    const root = this.threadRoot();
    const existing =
      root && 'threadInfo' in root
        ? !!root.threadInfo
        : !!(threadId && this.chatInfo.threadSummary(threadId)?.replyCount);
    return this.chatInfo.canSpeak(
      this.id(),
      !threadId ? SpeakingAction.ChatMessage : existing ? SpeakingAction.ThreadReply : SpeakingAction.CreateThread,
      this.conversationInfo()?.kind,
    );
  });
  protected readonly speakingRestriction = computed(() => {
    if (this.groupChatWriteDisabled()) return undefined;
    const editing = this.editing();
    const allowed = editing
      ? this.chatInfo.canSpeak(
          this.id(),
          editing.replyRootId ? SpeakingAction.ThreadReply : SpeakingAction.ChatMessage,
          this.conversationInfo()?.kind,
        )
      : this.canSendMessage();
    return allowed ? undefined : this.chatInfo.speakingMode(this.id());
  });
  protected readonly canForwardTopic = computed(() => {
    const count = this.topicMessageCount();
    return count != null && count > 0 && count <= MAX_FORWARD_MESSAGES;
  });
  protected openTopicForward() {
    if (this.canForwardTopic()) this.topicForwardOpen.set(true);
  }
  private async loadThreadRoot() {
    const entry = this.entryKey();
    if (!entry.threadId || !this.accessible() || this.threadRoot()) return;
    const previousUpdate = this.threadRootUpdate;
    const version = this.threadRootVersion;
    try {
      const root = await firstValueFrom(
        this.readMessage(entry, entry.threadId).pipe(takeUntilDestroyed(this.destroyRef)),
      );
      if (
        version === this.threadRootVersion &&
        this.isCurrent(entry) &&
        this.accessible() &&
        !this.loadedThreadRoot()
      ) {
        const update = this.threadRootUpdate;
        this.loadedThreadRoot.set(
          update && update !== previousUpdate
            ? { ...root, threadInfo: update.replyCount > 0 ? { replyCount: update.replyCount } : undefined }
            : root,
        );
      }
    } catch {
      /* The conversation can remain usable when the root is unavailable. */
    }
  }

  private readMessage(entry: ConversationEntry, messageId: SnowflakeID) {
    if (messageId !== entry.threadId) return this.api.messages.get({ chatId: entry.chatId, messageId });
    if (this.threadRootRead?.entry === entry) return this.threadRootRead.request;
    const request = this.api.messages.get({ chatId: entry.chatId, messageId }).pipe(
      finalize(() => {
        if (this.threadRootRead?.request === request) this.threadRootRead = undefined;
      }),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    this.threadRootRead = { entry, request };
    return request;
  }
  private readonly nav = inject(NavController);
  private readonly outlet = inject(IonRouterOutlet, { optional: true });
  protected readonly showBackToChat = computed(() => !!this.threadId());

  /** Mobile follows real history, matching the browser's back gesture. */
  protected back() {
    if (this.selecting()) {
      this.cancelSelection();
      return;
    }
    if (this.outlet?.canGoBack()) {
      void this.nav.back();
    } else {
      void this.nav.navigateBack(this.threadId() ? ['/chats/chat', decodeId(this.id())] : ['/chats'], {
        replaceUrl: true,
      });
    }
  }

  /** Opening the parent chat is a destination jump, not a history Back action. */
  protected backToChat(messageId = this.threadId()) {
    if (!messageId) return;
    void this.nav.navigateForward(['/chats/chat', decodeId(this.id())], {
      info: new MessageNavigation(this.id(), undefined, messageId),
    });
  }
  protected readonly subscription = computed(() => {
    const threadId = this.threadId();
    return threadId ? this.chatInfo.subscription(this.id(), threadId) : undefined;
  });
  protected readonly threadLoading = linkedSignal({ source: this.entryKey, computation: () => false });
  protected readonly threadUpdating = linkedSignal({ source: this.entryKey, computation: () => false });
  /** The button renders before the subscription status arrives, assuming an unsubscribed thread. */
  protected readonly threadAction = computed(() => {
    if (!this.threadId()) return undefined;
    const status = this.subscription();
    if (!status?.subscribed)
      return {
        kind: ThreadActionKind.Subscribe,
        icon: notificationsOutline,
        label: 'conversation.actions.subscribeThread',
      };
    return status.archived
      ? { kind: ThreadActionKind.Unarchive, icon: archive, label: 'conversation.actions.unarchiveThread' }
      : { kind: ThreadActionKind.Archive, icon: archiveOutline, label: 'conversation.actions.archiveThread' };
  });
  protected readonly threadError = linkedSignal({
    source: this.entryKey,
    computation: (): ThreadError | undefined => undefined,
  });
  private readonly receiptScope = computed(() => {
    const chat = this.chatInfo.get(this.id());
    const uid = this.session.user()?.uid;
    if (chat?.kind !== GroupKind.dm || uid == null || !this.accessible()) return undefined;
    return { chatId: this.id(), threadId: this.threadId(), uid };
  });
  private readonly receiptScopeKey = computed(() => {
    const scope = this.receiptScope();
    return scope && `${scope.chatId}:${scope.threadId ?? ''}:${scope.uid}`;
  });
  private readonly readReceiptId = linkedSignal({
    source: this.receiptScopeKey,
    computation: (): SnowflakeID | undefined => undefined,
  });
  private readonly rootReadReceiptId = linkedSignal({
    source: this.receiptScopeKey,
    computation: (): SnowflakeID | undefined => undefined,
  });
  private readonly receiptFresh = linkedSignal({ source: this.receiptScopeKey, computation: () => 0 });
  private readonly receiptRevisions = linkedSignal({
    source: this.receiptScopeKey,
    computation: (): { scope?: bigint; root?: bigint } => ({}),
  });
  private receiptRequestVersion = 0;
  private receiptRequest?: { key: string; again: number };
  protected readonly isReadByPeer = (message: MessageContent) => {
    const threadId = this.threadId();
    const receipt =
      threadId && message.id === threadId && message.replyRootId == null
        ? this.rootReadReceiptId()
        : (message.replyRootId ?? undefined) === threadId
          ? this.readReceiptId()
          : undefined;
    return !!receipt && !!message.id && message.id <= receipt;
  };
  private async refreshReadReceipt(clear = false, changed = false, mask = 3) {
    const scope = this.receiptScope();
    const key = this.receiptScopeKey();
    if (!clear && key && this.receiptRequest?.key === key) {
      if (changed) this.receiptRequest.again |= mask;
      return;
    }
    if (clear) this.clearPeerReads();
    const version = ++this.receiptRequestVersion;
    if (!scope || !this.active() || !key) return;
    const request = { key, again: mask };
    this.receiptRequest = request;
    try {
      do {
        const requested = request.again;
        request.again = 0;
        this.receiptFresh.update((fresh) => fresh & ~requested);
        const listVersion = this.chatInfo.snapshot();
        const revisions = this.receiptRevisions();
        const receipts = await firstValueFrom(
          forkJoin({
            scope: requested & 1 ? this.chatInfo.getPeerRead(scope.chatId, scope.threadId) : of(undefined),
            root: requested & 2 && scope.threadId ? this.chatInfo.getPeerRead(scope.chatId) : of(undefined),
          }).pipe(takeUntilDestroyed(this.destroyRef)),
        );
        const current = this.receiptScope();
        if (
          version === this.receiptRequestVersion &&
          current &&
          current.chatId === scope.chatId &&
          current.threadId === scope.threadId &&
          current.uid === scope.uid &&
          this.active() &&
          !this.destroyRef.destroyed
        ) {
          const latest = this.receiptRevisions();
          if (receipts.scope && revisions.scope === latest.scope) {
            this.readReceiptId.set(receipts.scope.lastReadMessageId);
            this.chatInfo.acceptPeerRead(scope.chatId, scope.threadId, receipts.scope.lastReadMessageId, listVersion);
          }
          if (receipts.root && revisions.root === latest.root) {
            this.rootReadReceiptId.set(receipts.root.lastReadMessageId);
            this.chatInfo.acceptPeerRead(scope.chatId, undefined, receipts.root.lastReadMessageId, listVersion);
          }
          this.receiptFresh.update((fresh) => fresh | requested);
        }
      } while (request.again && this.receiptRequest === request && this.active() && key === this.receiptScopeKey());
    } catch {
      // A failed refresh preserves a known authorized receipt; a privacy invalidation already cleared it.
    } finally {
      if (this.receiptRequest === request) this.receiptRequest = undefined;
    }
  }
  private invalidateReadReceipt(privacyChanged = false) {
    void this.refreshReadReceipt(privacyChanged);
  }

  private clearPeerReads() {
    this.receiptRequestVersion++;
    this.receiptRequest = undefined;
    this.receiptFresh.set(0);
    this.readReceiptId.set(undefined);
    this.rootReadReceiptId.set(undefined);
  }

  private receivePeerRead(mask: number, messageId: SnowflakeID, revision: string) {
    if (!this.receiptScope()) return;
    const key = mask === 1 ? 'scope' : 'root';
    const revisions = this.receiptRevisions();
    const previous = revisions[key];
    const next = BigInt(revision);
    if (previous != null && next <= previous) return;
    this.receiptRevisions.set({ ...revisions, [key]: next });
    (mask === 1 ? this.readReceiptId : this.rootReadReceiptId).set(messageId);
    this.receiptFresh.update((fresh) => fresh | mask);
  }

  private readonly olderCursor = computed(() => this.conversation.page()?.olderCursor);
  protected readonly outgoing = computed(() => this.outbox.items().filter((item) => item.chatId === this.id()));
  protected readonly hideMembershipMessages = computed(
    // Membership actions belong to groups; do not flash them while metadata is still loading.
    () =>
      !this.threadId() &&
      this.chatInfo.get(this.id())?.kind !== GroupKind.dm &&
      (!this.preferences.showMembershipMessages() || this.chatInfo.membershipPolicy(this.id())?.canView === false),
  );
  private readonly messageEntries = computed(() => {
    if (!this.accessible()) return [];
    const messages = this.conversation.items();
    const hideMembershipMessages = this.hideMembershipMessages();
    const known = new Set(messages.map((message) => message.clientGeneratedId));
    const entries: { key: string; message: MessageContent; confirmed?: MessageResponse; outgoing?: OutgoingMessage }[] =
      [];
    for (const message of messages) {
      if (!isVisibleMessage(message) || (hideMembershipMessages && isMembershipMessage(message))) continue;
      const outgoing = message.isDeleted
        ? undefined
        : this.outgoing().find(
            (item) => item.editId === message.id || item.clientGeneratedId === message.clientGeneratedId,
          );
      if (outgoing?.cancelled()) continue;
      const preview = outgoing?.message();
      entries.push({
        key: message.clientGeneratedId || decodeId(message.id),
        message: preview
          ? {
              ...message,
              message: preview.message,
              attachments: preview.attachments,
              mentions: preview.mentions,
              metadata: preview.metadata ?? message.metadata,
              isEdited: preview.isEdited,
            }
          : message,
        confirmed: message,
        outgoing,
      });
    }
    const olderCursor = this.olderCursor();
    for (const outgoing of this.outgoing()) {
      const confirmedId = outgoing.confirmed()?.id;
      if (
        outgoing.editId ||
        outgoing.cancelled() ||
        outgoing.threadId !== this.threadId() ||
        (outgoing.delivery() === MessageDelivery.Sent &&
          olderCursor != null &&
          confirmedId != null &&
          confirmedId < olderCursor) ||
        known.has(outgoing.clientGeneratedId)
      )
        continue;
      entries.push({ key: outgoing.clientGeneratedId, message: outgoing.message(), outgoing });
    }
    return entries;
  });
  private readonly expandedMessages = linkedSignal(() => {
    this.entryKey();
    this.blocks.activeIds();
    return new Set<SnowflakeID>();
  });

  protected toggleBlocked(group: BlockedGroup) {
    const messageId = group.messages[0].id;
    const topInset =
      this.messageElement(messageId)!.getBoundingClientRect().top -
      this.contentElement()!.nativeElement.getBoundingClientRect().top;
    this.pauseFollowing();
    this.adjustLayout({ type: PositionKind.Anchor, messageId, topInset });
    this.expandedMessages.update((current) => {
      const next = new Set(current);
      for (const message of group.messages) {
        if (group.expanded) next.delete(message.id);
        else next.add(message.id);
      }
      return next;
    });
  }

  protected readonly rows = computed(() => {
    const entries = this.waitingForBlocks() ? [] : this.messageEntries();
    const unreadId = this.firstUnreadId();
    const unreadIndex = unreadId == null ? -1 : entries.findIndex((entry) => entry.message.id === unreadId);
    const rows = messageRows(
      entries.map((entry) => entry.message),
      unreadIndex,
    ).map((row, index) => ({
      ...row,
      ...entries[index],
    }));
    const filter = this.isGroup() && !!this.blocks.activeIds()?.size;
    return groupBlockedRows(
      rows,
      filter ? (message) => this.blocks.hides(message) : undefined,
      this.expandedMessages(),
      unreadIndex,
      this.threadId(),
    );
  });
  // Compare the actual bindings once per change, not on every scroll event.
  private readonly rowsRendered = computed(() => {
    const rows = this.rows();
    const messages = this.messages();
    return (
      !this.waitingForBlocks() &&
      rows.length === messages.length &&
      rows.every(
        (row, index) =>
          messages[index].message() === row.message && messages[index].blockedGroup() === row.blockedGroup,
      )
    );
  });
  private renderedWindow?: {
    entry: ConversationEntry;
    rows: ReturnType<ConversationPage['rows']>;
    page: MessageRange;
  };

  /** Message node by id; messageElements stays index-aligned with messages. */
  private messageElement(messageId: SnowflakeID): HTMLElement | undefined {
    const index = this.messages().findIndex((message) => {
      if (message.message().id === messageId) return true;
      const group = message.blockedGroup();
      return group && !group.expanded && group.messages.some((item) => item.id === messageId);
    });
    return this.messageElements()[index]?.nativeElement;
  }
  protected readonly peerUid = computed(() => this.conversationInfo()?.peer?.uid);
  protected readonly relationship = computed(() => {
    const uid = this.peerUid();
    return uid ? this.chatInfo.relationship(uid).value() : undefined;
  });
  protected readonly scrolling = scrollActivity();
  private readonly followMode = signal(FollowMode.Following);

  private setReadingMode(mode: FollowMode) {
    this.followMode.set(mode === FollowMode.Following && this.automaticScrollPaused() ? FollowMode.Paused : mode);
  }

  private followingLatest() {
    return this.followMode() === FollowMode.Following;
  }
  private contentGeometry?: {
    entry: ConversationEntry;
    height: number;
    viewportHeight: number;
    scrollTop: number;
    clampedScrollTop: number;
    anchor: HTMLElement;
    anchorHeight: number;
    bottom: number;
    followingBottom: boolean;
  };
  private readonly floatingDate = viewChild.required<ElementRef<HTMLElement>>('floatingDate');
  private readonly dateSeparators = viewChildren<ElementRef<HTMLElement>>('dateSeparator');
  protected readonly dateColliding = signal(false);
  protected readonly hiddenDateKey = signal<string | number | undefined>(undefined);
  protected readonly visibleDate = signal<string | undefined>(undefined);
  protected readonly active = signal(false);
  private entered = false;
  private leaving = false;
  private readonly readTargets = new ReadTargets();
  private readonly pendingRead = signal<ReadProgress | undefined>(undefined);
  private readonly submittedRead = signal<ReadProgress | undefined>(undefined);
  private readPause?: ReturnType<typeof setTimeout>;
  private acknowledgedReadId?: SnowflakeID;
  private lastReadAttemptId?: SnowflakeID;
  private readViewport?: {
    rows: readonly { key: string }[];
    first: number;
    end: number;
    top: number;
    through?: SnowflakeID;
  };
  private readonly positioningTask = linkedSignal({
    source: this.entryKey,
    computation: (): PositioningTask | undefined => undefined,
  });
  private subscriptionVersion = 0;
  private retryAction?: (() => void) | { target: NavigationTarget; position: ScrollPosition };
  // Recovery belongs to the window. A jump can suspend it without consuming it.
  private readonly viewportState = linkedSignal({
    source: this.entryKey,
    computation: (): ViewportState => ({ phase: ViewportPhase.Pending }),
  });
  private readonly viewportConfirmed = computed(() => this.viewportState().phase === ViewportPhase.Confirmed);
  private readonly layout = signal<ScrollPosition | undefined>(undefined);
  private readonly position = computed(() => {
    const task = this.positioningTask();
    const active = task?.position() ?? this.layout();
    if (active || (!this.conversation.provisional() && (task?.pending() || this.conversation.loading()))) return active;
    const state = this.viewportState();
    return state.phase === ViewportPhase.Restoring ? state.position : undefined;
  });

  private restorePosition(position: ScrollPosition) {
    this.layout.set(undefined);
    this.viewportState.set({ phase: ViewportPhase.Restoring, position });
  }

  private adjustLayout(position: ScrollPosition) {
    this.layout.set(position);
  }

  private place(position: ScrollPosition, task: PositioningTask) {
    if (!this.viewportConfirmed() && task.target.type === ConversationTargetKind.Resume) this.restorePosition(position);
    else this.layout.set(undefined);
    task.place(position);
  }

  private resetPositioning() {
    this.positioningTask.set(undefined);
    this.retryAction = undefined;
    this.layout.set(undefined);
  }

  private clearPosition() {
    const task = this.positioningTask();
    if (task?.position()) task.finish();
    this.layout.set(undefined);
  }
  private replacement?: ViewportReplacement;
  private viewport?: ReadingViewport;
  private get visibleScrollAnchor() {
    return this.viewport?.anchor;
  }
  private resumeAfter?: SnowflakeID;
  private readingScroll?: { scroll: HTMLElement; top: number; until: number };
  private viewingJumpTarget = false;
  private pendingReadingPosition?: { entry: ConversationEntry; uid: number; position: ReadingPosition | undefined };
  // The entry read belongs to the visit, even if a different task takes over scrolling.
  private readonly accountUid = computed(() => this.session.user()?.uid);
  private readonly entryBoundary = linkedSignal({
    source: () => [this.entryKey(), this.accountUid()],
    computation: (): SnowflakeID | Promise<SnowflakeID | undefined> | undefined => undefined,
  });
  private readonly entryReadId = computed(() => {
    const boundary = this.entryBoundary();
    return boundary instanceof Promise ? undefined : boundary;
  });
  private firstUnreadAfter(boundary?: SnowflakeID) {
    if (!boundary) return undefined;
    const uid = this.session.user()?.uid;
    return this.messageEntries().find(({ confirmed }) => confirmed && isUnreadMessage(confirmed, boundary, uid))
      ?.confirmed?.id;
  }
  private firstMessageAfter(boundary: SnowflakeID) {
    return this.messageEntries().find(({ confirmed }) => confirmed && confirmed.id > boundary)?.confirmed?.id;
  }
  /** Divider on screen: the read position captured on entry, so it does not follow reading progress. */
  protected readonly firstUnreadId = computed(() => this.firstUnreadAfter(this.entryReadId()));
  // Index the loaded, countable rows once per window, not once per scroll event.
  private readonly readableIds = computed(() => {
    const entry = this.entryKey();
    const ids: SnowflakeID[] = [];
    for (const { confirmed } of this.messageEntries()) {
      if (this.readableMessage(entry, confirmed)) ids.push(confirmed.id);
    }
    return ids;
  });
  // A read acknowledgement can advance the cursor before its count is recalibrated.
  // Keep the previous pair together during that gap so the badge doesn't flash back.
  private readonly downReadBase = linkedSignal({
    source: this.entryKey,
    computation: (entry, previous): UnreadBase => {
      const { chatId, threadId } = entry;
      const count = this.chatInfo.unreadCount(chatId, threadId);
      const boundary = this.chatInfo.unreadBoundary(chatId, threadId);
      const submitted = this.submittedRead();
      if (
        count > 0 &&
        previous?.source === entry &&
        submitted?.entry === entry &&
        submitted.uid === this.accountUid() &&
        !this.chatInfo.cachedReadState(chatId, threadId)
      )
        return previous.value;
      return { count, boundary };
    },
  });
  // Pending and submitted reads share one local index for this visit.
  private readonly readProgress = computed(() => this.pendingRead() ?? this.submittedRead());
  private readonly localRead = linkedSignal({
    source: () => ({ progress: this.readProgress(), hidden: this.hideMembershipMessages() }),
    computation: ({ progress, hidden }, previous): ReadCoverage | undefined => {
      if (!progress || progress.entry !== this.entryKey() || progress.uid !== this.accountUid()) return;
      const last = previous?.source.progress;
      const prior =
        last?.entry === progress.entry && last.uid === progress.uid && previous?.source.hidden === hidden
          ? previous.value
          : undefined;
      if (this.conversation.provisional() || this.conversation.loading()) return prior;
      return readCoverage(
        progress.message.id,
        { ids: this.readableIds(), olderCursor: this.olderCursor(), atLatest: this.conversation.atLatest() },
        this.downReadBase(),
        prior,
      );
    },
  });
  // A partial window loses recalled rows before the shared count is recalibrated.
  // Don't let removing a local deduction temporarily increase the badge.
  private readonly calibratingRecall = signal(false);
  private readonly downUnread = linkedSignal({
    source: this.readProgress,
    computation: (progress, previous): UnreadBase => {
      const base = this.downReadBase();
      const coverage = this.localRead();
      if (!progress || !coverage) return base;
      const remaining = remainingUnread(base, progress.message.id, coverage);
      if (
        !coverage.complete &&
        this.calibratingRecall() &&
        previous?.source &&
        previous.source.entry === progress.entry &&
        previous.source.uid === progress.uid &&
        remaining.count > previous.value.count
      ) {
        return { count: previous.value.count, boundary: previous.value.count ? remaining.boundary : undefined };
      }
      return remaining;
    },
  });
  private readonly unreadBoundary = computed(() => this.downUnread().boundary);
  private readonly unreadStartId = computed(() => this.firstUnreadAfter(this.unreadBoundary()));
  protected readonly atBottom = signal(true);
  private readonly returnMessageIds = linkedSignal({
    source: this.entryKey,
    computation: (): SnowflakeID[] => [],
  });
  protected readonly showDownButton = computed(
    () =>
      (this.navigatingReply() ||
        this.navigatingDown() ||
        (this.viewportConfirmed() &&
          (!this.atBottom() ||
            !!this.conversation.page()?.newerCursor ||
            this.returnMessageIds().length > 0 ||
            (this.conversation.atLatest() &&
              this.followMode() === FollowMode.Reading &&
              this.messageEntries().length > 0)))) &&
      !this.composer()?.voiceActive(),
  );
  protected readonly navigatingDown = computed(() => this.loadingNavigation()?.origin === NavigationOrigin.Down);
  protected readonly navigatingReply = computed(() => this.loadingNavigation()?.origin === NavigationOrigin.Reply);
  protected readonly unreadCount = computed(() => this.downUnread().count);
  // Unread lists only contain IDs. Keep unknown targets until an ordinary jump loads them.
  private readonly loadedTargets = computed(
    () => new Map(this.conversation.items().map((message) => [message.id, message])),
  );
  protected readonly reactionIcon = heartOutline;
  protected readonly reactionJumpIds = signal<SnowflakeID[]>([]);
  private readonly reactionTargets = computed(() => {
    const ids = this.reactionJumpIds();
    if (!ids.length || !this.blockedGroupUsers()?.size) return ids;
    const messages = this.loadedTargets();
    return ids.filter((id) => {
      const message = messages.get(id);
      return !message?.reactions?.length || this.hasReaction(message);
    });
  });
  protected readonly reactionRemaining = computed(() => this.reactionTargets().length);
  protected readonly canJumpReaction = computed(() => this.active() && this.reactionRemaining() > 0);
  protected readonly mentionIcon = at;
  protected readonly mentionJumpIds = signal<SnowflakeID[]>([]);
  private readonly mentionTargets = computed(() => {
    const ids = this.mentionJumpIds();
    const blocked = this.blockedGroupUsers();
    if (!ids.length || !blocked?.size) return ids;
    const messages = this.loadedTargets();
    return ids.filter((id) => {
      const uid = messages.get(id)?.sender.uid ?? this.chatInfo.knownSender(id);
      return uid == null || !blocked.has(uid);
    });
  });
  protected readonly mentionRemaining = computed(() => this.mentionTargets().length);
  protected readonly canJumpMention = computed(
    () => this.active() && this.mentionsEnabled() && this.mentionRemaining() > 0,
  );
  private readonly stateWatchVisible = signal(!document.hidden);
  private reactionSessionEntered = false;
  private reactionRequest?: { again: boolean };
  private reactionReadThrough?: string;
  private reactionAck?: { readThrough: string };
  private reactionVisibility?: ReactionVisibility;
  private readonly visitedReactions = new Set<SnowflakeID>();
  private reactionFresh = false;
  private reactionChanged = false;
  private mentionRequest?: { cancel: Subject<void>; promise: Promise<void> };
  private mentionDirty = true;
  private mentionChanged = false;
  private readonly dismissedMentions = new Set<SnowflakeID>();
  private readonly playback = inject(VoicePlayback);
  protected readonly savedReplyId = linkedSignal({
    source: this.entryVersion,
    computation: (): SnowflakeID | undefined => undefined,
  });
  protected readonly savedReplyDeleted = linkedSignal({ source: this.entryVersion, computation: () => false });
  private replyLookup?: Subject<void>;
  /** The current or completed quote lookup can be reused until the checkpoint or connection changes. */
  private replyLookupGeneration?: number;
  private replyNeedsRefresh = false;
  // Route cleanup saves the previous input before activate advances entryVersion.
  protected readonly draft = linkedSignal({ source: this.entryVersion, computation: () => '' });
  protected readonly draftMentions = linkedSignal({
    source: this.entryVersion,
    computation: () => new Map<number, MentionInfo>(),
  });
  protected readonly editText = linkedSignal({ source: this.entryVersion, computation: () => '' });
  protected readonly draftLinks = linkedSignal({
    source: this.entryVersion,
    computation: (): readonly LinkPreviewInput[] => [],
  });
  protected readonly editLinks = linkedSignal({
    source: this.entryVersion,
    computation: (): readonly LinkPreviewInput[] => [],
  });
  protected readonly linkPreviewOpen = linkedSignal({ source: this.entryVersion, computation: () => false });
  protected readonly linkPreviewText = computed(() => (this.editing() ? this.editText() : this.draft()));
  protected readonly linkPreviewChoices = computed(() => (this.editing() ? this.editLinks() : this.draftLinks()));
  protected readonly draftUrls = computed(() => draftLinkUrls(this.linkPreviewText()));
  protected readonly linkPreviewScope = computed(
    () =>
      `${this.session.user()?.uid}/${this.entryVersion()}/${this.id()}/${this.threadId()}/${this.editing() ? 'edit:' + this.editTarget()!.clientGeneratedId : 'send'}`,
  );
  protected readonly draftPreviewColors = computed(() => {
    const user = this.session.user();
    return userColors(user?.username ?? String(user?.uid));
  });
  protected readonly linkPreviewPanel = viewChild(DraftLinkPreviews);
  protected readonly linkIcon = linkOutline;
  protected readonly advancedIcon = optionsOutline;
  protected setLinkChoices(choices: readonly LinkPreviewInput[]) {
    (this.editing() ? this.editLinks : this.draftLinks).set(choices);
  }
  protected readonly replyTo = linkedSignal({
    source: this.entryVersion,
    computation: (): MessageResponse | undefined => undefined,
  });
  protected readonly composerContextColors = computed(() => {
    const sender = this.editing()?.sender ?? this.replyTo()?.sender;
    return sender ? userColors(sender.name ?? String(sender.uid)) : undefined;
  });
  protected readonly editContextIcon = createOutline;
  protected readonly replyContextIcon = arrowUndoOutline;
  protected readonly closeIcon = closeCircleOutline;
  protected readonly downIcon = chevronDown;
  protected readonly upIcon = chevronUpOutline;
  protected readonly listIcon = listOutline;
  protected readonly pins = computed(() => this.chatInfo.pins(this.id(), this.threadId()));
  protected readonly visiblePins = linkedSignal({
    source: () => ({
      entry: this.entryKey(),
      accessible: this.accessible(),
      idle: this.scrolling.idle(),
      pinPurgeGeneration: this.pins().pinPurgeGeneration(),
      pins: this.pins()
        .items()
        .filter((pin) => isVisibleMessage(pin.message))
        .sort((a, b) => b.message.id - a.message.id),
    }),
    computation: ({ entry, accessible, idle, pins, pinPurgeGeneration }, previous): PinResponse[] =>
      // An access fence takes precedence over scroll-time visibility deferral.
      !accessible
        ? []
        : !previous ||
            entry !== previous.source.entry ||
            pinPurgeGeneration !== previous.source.pinPurgeGeneration ||
            idle ||
            !!pins.length === !!previous.value.length
          ? pins
          : previous.value,
  });
  protected readonly selectedPinId = linkedSignal({
    source: this.visiblePins,
    computation: (pins, previous): SnowflakeID | undefined =>
      pins.find((pin) => pin.id === previous?.value)?.id ?? pins[0]?.id,
  });
  protected readonly selectedPin = computed(() => this.visiblePins().find((pin) => pin.id === this.selectedPinId()));
  protected readonly selectedPinIndex = computed(() =>
    this.visiblePins().findIndex((pin) => pin.id === this.selectedPinId()),
  );
  protected readonly pinsFailed = linkedSignal({ source: this.entryKey, computation: () => false });

  protected async loadPins() {
    const entry = this.entryKey();
    try {
      await this.pins().ensure();
      if (this.isCurrent(entry)) this.pinsFailed.set(false);
    } catch {
      if (this.isCurrent(entry)) this.pinsFailed.set(true);
    }
  }

  protected async locatePin() {
    const pin = this.selectedPin();
    if (!pin || this.explicitNavigation()) return;
    const entry = this.entryKey();
    const reached = await this.goTo({
      type: ConversationTargetKind.Message,
      messageId: pin.message.id,
      origin: NavigationOrigin.Pinned,
    });
    if (reached !== LoadResult.Success || !this.isCurrent(entry)) return;
    const pins = this.visiblePins();
    const index = pins.findIndex((item) => item.id === pin.id);
    this.selectedPinId.set(pins[(index + 1) % pins.length]?.id);
  }

  protected readonly pinsHref = computed(
    () => `/chats/chat/${decodeId(this.id())}${this.threadId() ? `/thread/${decodeId(this.threadId()!)}` : ''}/pins`,
  );

  constructor() {
    // Read native movement against the outgoing bindings before Angular replaces them.
    effect(() => {
      this.rows();
      untracked(() => {
        if (this.readingScroll && !this.rowsRendered()) this.measurePendingReadingScroll();
      });
    });
    effect(() => {
      if (!this.selecting() || !this.isGroup() || !this.blocks.enabled()) return;
      const selected = this.selectedMessages();
      const visible = [...selected].filter(([, source]) => {
        const message = forwardSourceMessage(source);
        return !message || !this.blocks.hides(message) || this.expandedMessages().has(message.id);
      });
      if (visible.length !== selected.size) this.selectedMessages.set(new Map(visible));
    });
    this.conversation.setSyncWindow(() => {
      if (!this.isCurrent()) return;
      // The store is taking ownership of this window, even when reusing an in-flight read.
      this.resetPositioning();
      return this.replaceViewport();
    });
    this.conversation.replacedWindows$.pipe(takeUntilDestroyed()).subscribe(({ page, recovery }) => {
      if (!this.isCurrent()) return;
      if (this.visibleScrollAnchor) this.restorePosition(this.visibleScrollAnchor);
      else this.viewportState.set({ phase: ViewportPhase.Pending });
      if (recovery) this.refreshReplyFromWindow(page);
    });
    this.messageSync.resets$.pipe(takeUntilDestroyed()).subscribe(({ chatId, reason }) => {
      if (chatId !== this.id()) return;
      this.threadRootRead = undefined;
      this.replyLookupGeneration = undefined;
      if (requiresMessagePurge(reason)) this.clearMessagePreviews();
      else this.invalidateReadCoverage();
    });
    registerEscape(() => (this.active() ? this.escapeComposer() : false));
    this.chatInfo.receiptPrivacyChanges$.pipe(takeUntilDestroyed()).subscribe((peerUid) => {
      if (peerUid == null || peerUid === this.peerUid()) this.invalidateReadReceipt(true);
    });
    effect(() => {
      if (!this.realtime.connected()) untracked(() => this.clearPeerReads());
    });
    effect((onCleanup) => {
      const uid = this.peerUid();
      if (this.active() && uid && uid !== this.session.user()?.uid)
        onCleanup(this.chatInfo.relationship(uid).activate());
    });
    effect(() => {
      if (!this.receiptScopeKey() || !this.active()) {
        this.receiptRequestVersion++;
        this.receiptRequest = undefined;
        return;
      }
      untracked(() => this.invalidateReadReceipt());
    });
    const resize = () => {
      this.largeScreen.set(this.wide.matches);
    };
    effect(() => {
      if (this.sidebarOpen()) untracked(() => this.composer()?.closeStickers());
    });
    this.wide.addEventListener('change', resize);
    this.destroyRef.onDestroy(() => this.wide.removeEventListener('change', resize));
    effect((onCleanup) => {
      const id = this.id();
      const threadId = this.threadId();
      untracked(() => this.activate(id, threadId));
      const entry = untracked(this.entryKey);
      onCleanup(() =>
        untracked(() => {
          this.measurePendingReadingScroll(true, entry);
          this.saveDraft({ chatId: id, threadId });
          this.flushReadProgress();
          void this.leaveReactionSession(entry);
        }),
      );
    });
    effect((onCleanup) => {
      if (!this.active()) return;
      const path = `/chats/chat/${decodeId(this.id())}${this.threadId() ? `/thread/${decodeId(this.threadId()!)}` : ''}`;
      onCleanup(this.panels.registerLeaveCheck(path, () => this.confirmLeaveEdit()));
    });
    effect((onCleanup) => {
      if (!this.active() || !this.hasEditChanges()) return;
      // Keep the browser's back/forward cache available when no edit needs protection.
      const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
      window.addEventListener('beforeunload', beforeUnload);
      onCleanup(() => window.removeEventListener('beforeunload', beforeUnload));
    });
    effect(() => {
      const replyId = this.reply();
      this.entryKey();
      if (replyId && this.active())
        untracked(() => void this.goTo({ type: ConversationTargetKind.Message, messageId: replyId }, true));
    });
    effect(() => {
      if (!this.isCurrent()) return;
      const messageId = this.navigation.takeMessageTarget(this.id(), this.threadId());
      if (messageId) untracked(() => void this.goTo({ type: ConversationTargetKind.Message, messageId }));
    });
    effect(() => {
      const { threadId } = this.entryKey();
      if (this.active() && threadId && !this.subscription()) untracked(() => void this.loadSubscription());
    });
    effect((onCleanup) => {
      if (this.active()) onCleanup(this.chatInfo.watchReadStates([{ chatId: this.id(), threadId: this.threadId() }]));
    });
    // A recall and a concurrent arrival may leave the shared total unchanged.
    this.chatInfo.unreadSync.changes$.pipe(takeUntilDestroyed()).subscribe((states) => {
      if (
        this.calibratingRecall() &&
        states.some((state) => state.chatId === this.id() && (state.threadId ?? undefined) === this.threadId())
      )
        this.calibratingRecall.set(false);
    });
    this.chatInfo.changes$.pipe(takeUntilDestroyed()).subscribe(({ kind, chatId, threadId, readThrough, rewound }) => {
      if (kind === ChatChangeKind.MessagePurge && chatId === this.id() && this.isCurrent()) void this.loadPins();
      if (
        kind === ChatChangeKind.Removed &&
        chatId === this.id() &&
        (threadId == null || threadId === this.threadId())
      ) {
        this.clearMessagePreviews();
      }
      if (
        kind === ChatChangeKind.Restored &&
        chatId === this.id() &&
        (threadId == null || threadId === this.threadId()) &&
        this.isCurrent()
      ) {
        this.restoreConversation();
        return;
      }
      if (chatId !== this.id() || (threadId ?? undefined) !== (this.threadId() ?? undefined)) return;
      if (kind === ChatChangeKind.Read) {
        if (rewound) this.resetReadProgress();
        else if (this.chatInfo.unreadSync.isFresh(this.entryKey())) this.calibratingRecall.set(false);
        this.observeAcknowledgedRead();
        if (readThrough != null) this.dismissReadThrough(readThrough);
        return;
      }
      if (kind !== ChatChangeKind.Attention) return;
      this.mentionDirty = true;
      this.mentionChanged = true;
      void this.enterMentionSession();
    });
    this.realtime.messages$.pipe(takeUntilDestroyed()).subscribe((message) => {
      if (!this.isCurrent() || !this.conversation.accepts(message)) return;
      if (
        this.readableMessage(this.entryKey(), message) &&
        !(this.hideMembershipMessages() && isMembershipMessage(message))
      ) {
        const progress = this.readProgress();
        if (progress)
          this.localRead.update((coverage) => coverage && includeArrival(coverage, progress.message.id, message.id));
      }
      if (this.automaticScrollPaused()) this.pauseFollowing();
      const follow =
        this.followingLatest() &&
        this.atBottom() &&
        this.conversation.atLatest() &&
        !this.conversation.provisional() &&
        this.contentGeometry?.followingBottom !== false &&
        !this.pendingNavigation() &&
        !this.position();
      if (!this.messageSync.active()) this.conversation.receive(message);
      if (follow) this.adjustLayout({ type: PositionKind.Follow });
    });
    this.realtime.events$.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event.type === ServerWsMessageType.readReceiptChanged && event.payload.chatId === this.id()) {
        const { readerUid, threadRootId, privacyChanged, peerLastReadMessageId, personalRevision } = event.payload;
        if (privacyChanged || readerUid == null) void this.refreshReadReceipt(privacyChanged === true, true);
        else if (readerUid !== this.session.user()?.uid) {
          const mask =
            (threadRootId ?? undefined) === this.threadId() ? 1 : threadRootId == null && this.threadId() ? 2 : 0;
          if (mask && peerLastReadMessageId != null && personalRevision != null)
            this.receivePeerRead(mask, peerLastReadMessageId, personalRevision);
          else if (mask) void this.refreshReadReceipt(false, true, mask);
        }
      }
      if ('chatId' in event.payload && event.payload.chatId === this.id()) {
        const recalled = isMessageChange(event) ? recalledMessageIds(event) : undefined;
        if (recalled?.length) {
          const ids = new Set(recalled);
          this.recallReadProgress(ids);
          const replyId = this.replyTo()?.id ?? this.savedReplyId();
          if (replyId != null && ids.has(replyId)) this.markReplyDeleted();
          if (this.selectedMessages().size) {
            this.selectedMessages.update(
              (selected) =>
                new Map(
                  [...selected].filter(([, item]) => {
                    const message = 'delivery' in item ? item.confirmed() : item;
                    return !message || !ids.has(message.id);
                  }),
                ),
            );
          }
          this.dismissMentions(recalled);
        } else if (event.type === ServerWsMessageType.messageUpdated) {
          const key = this.selectionKey(event.payload);
          if (this.selectedMessages().has(key))
            this.selectedMessages.update((selected) => new Map(selected).set(key, event.payload));
        }
      }
      if (
        this.accessible() &&
        event.type === ServerWsMessageType.threadUpdate &&
        event.payload.chatId === this.id() &&
        event.payload.threadRootId === this.threadId()
      ) {
        this.threadRootUpdate = event.payload;
        const threadInfo = event.payload.replyCount > 0 ? { replyCount: event.payload.replyCount } : undefined;
        this.loadedThreadRoot.update((root) => root && { ...root, threadInfo });
      }
      if (!this.isCurrent() || !this.accessible()) return;
      if (event.type === ServerWsMessageType.messageUpdated && event.payload.id === this.threadId())
        this.loadedThreadRoot.set(event.payload);
      if (
        event.type === ServerWsMessageType.threadMembershipChanged &&
        event.payload.chatId === this.id() &&
        event.payload.threadRootId === this.threadId()
      ) {
        void this.loadSubscription();
      }
      if (
        event.type === ServerWsMessageType.notification &&
        event.payload.chatId === this.id() &&
        (event.payload.threadRootId ?? null) === (this.threadId() ?? null)
      ) {
        const { actorUid, messageId, notificationType } = event.payload;
        if (this.blockedGroupUsers()?.has(actorUid)) {
          if (notificationType !== NotificationType.reaction) this.dismissMentions([messageId]);
          return;
        }
        if (notificationType === NotificationType.reaction) {
          this.invalidateReactions(messageId);
          void this.enterReactionSession();
        } else {
          this.mentionDirty = true;
          this.mentionChanged = true;
          void this.enterMentionSession();
        }
      }
    });
    this.realtime.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      if (reason === ResyncReason.Connected && !this.messageSync.active()) {
        this.invalidateReadCoverage();
        this.stopReplyLookup();
        this.replyNeedsRefresh = true;
      }
      if (reason !== ResyncReason.Foreground) {
        // Missed notifications can add new reactions to previously visited messages.
        this.visitedReactions.clear();
        this.reactionVisibility?.watch(new Map());
        this.reactionReadThrough = undefined;
        this.reactionRequest = undefined;
        this.invalidateReactions();
        this.mentionDirty = true;
        this.mentionChanged = true;
      }
      const clearReceipts = reason === ResyncReason.Connected;
      if (this.isCurrent()) {
        const entry = this.entryKey();
        if (this.replyNeedsRefresh) void this.restoreReply();
        void this.enterReactionSession();
        void this.enterMentionSession();
        if (reason === ResyncReason.Foreground && this.realtime.connected()) {
          // Current pages receive messages even while the document is hidden.
          // Retry failed reads, but do not re-read successful event-backed data.
          if (this.conversation.error()) this.restoreConversation();
          void this.loadPins();
          if (this.threadError()) void this.loadSubscription();
          const missingReceipts = 3 & ~this.receiptFresh();
          if (missingReceipts) void this.refreshReadReceipt(false, false, missingReceipts);
          void this.loadChatInfo()
            .catch(() => {})
            .then(() => {
              if (this.isCurrent(entry)) void this.trackScroll();
            });
          return;
        }
        this.restoreConversation();
        void this.loadPins();
        this.invalidateReadReceipt(clearReceipts);
        void this.refreshConversationMetadata()
          .catch(() => {})
          .then(() => {
            if (this.isCurrent(entry)) void this.trackScroll();
          });
      } else if (clearReceipts) this.clearPeerReads();
    });
    this.navigation.requests$.pipe(takeUntilDestroyed()).subscribe(({ chatId, target, threadId }) => {
      if (this.isCurrent() && chatId === this.id() && threadId === this.threadId()) void this.goTo(target);
    });
    effect(() => {
      // A retained row must not retire confirmation before its replacement is accepted.
      if (this.conversation.provisional()) return;
      const messages = this.conversation.items();
      this.outgoing(); // A restored local create may already be present in this window.
      untracked(() => this.outbox.release(messages));
    });
    effect(() => {
      if (!this.conversation.atLatest()) return;
      const olderCursor = this.olderCursor();
      for (const item of this.outgoing()) {
        const confirmed = item.confirmed();
        if (!confirmed || item.threadId !== this.threadId() || !this.conversation.accepts(confirmed)) continue;
        const message = this.outbox.handoff(item, olderCursor);
        if (message) untracked(() => this.conversation.receive(message));
      }
    });
    effect(() => {
      const target = this.editTarget();
      if (target && 'delivery' in target && target.cancelled()) untracked(() => this.cancelEdit());
    });
    afterNextRender(() => void this.observeResize());
    afterNextRender(() => void this.observeReactionVisibility());
    afterRenderEffect({ read: () => this.syncReactionVisibility() });
    afterNextRender(() => this.observeComposer());
    afterNextRender(() => this.observeToolbar());
    effect(() => {
      const hide = this.hideMembershipMessages();
      const active = this.active();
      const page = this.conversation.page();
      if (this.explicitNavigation()) return;
      untracked(() => {
        if (!active || !page || this.messageSync.active() || hide === this.conversation.hideMembershipMessages) return;
        void this.reloadViewport(hide);
      });
    });
    afterRenderEffect(() => {
      this.chatTitle();
      this.threadId();
      this.threadRoot();
      untracked(() => this.measureToolbar());
    });
    afterRenderEffect(() => {
      if (!this.rowsRendered()) return;
      const page = this.conversation.page();
      this.renderedWindow = page ? { entry: this.entryKey(), rows: this.rows(), page } : undefined;
      this.messageElements();
      this.position();
      this.entryBoundary();
      this.positioningTask()?.loading();
      this.conversation.pagingDirection();
      this.pendingNavigation();
      this.conversation.provisional();
      this.conversation.loading();
      if (!this.active()) return;
      if (!this.canObserveReadProgress()) this.cancelReadPause();
      if (this.automaticScrollPaused()) untracked(() => this.pauseFollowing());
      if (!this.forwardCovered()) void this.positionAndRead();
    });
    effect(() => {
      if (this.readingCovered()) {
        // Retain the session and jump targets; discard the covered snapshot until the panel closes.
        this.reactionVisibility?.watch(new Map());
        this.reactionFresh = false;
        this.reactionRequest = undefined;
      } else if (this.entered) untracked(() => void this.enterReactionSession());
    });
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (
        event instanceof NavigationEnd &&
        !this.active() &&
        this.conversation.page() &&
        !this.coveredByPage() &&
        event.urlAfterRedirects.split(/[?#]/)[0] !== `/chats/chat/${decodeId(this.id())}`
      ) {
        this.leave();
        this.changeDetector.detectChanges();
      }
    });
  }

  ngOnDestroy() {
    this.leave();
  }

  private releaseOutbox?: () => void;

  private activate(id: SnowflakeID, threadId?: SnowflakeID) {
    this.leaving = false;
    this.resetReadProgress();
    this.stopReplyLookup();
    this.replyNeedsRefresh = false;
    this.saveReadingPosition();
    this.readingScroll = undefined;
    this.retainConversation();
    this.viewingJumpTarget = false;
    this.viewport = undefined;
    this.resumeAfter = undefined;
    this.contentGeometry = undefined;
    this.followMode.set(FollowMode.Following);
    this.replacement = undefined;
    const previous = this.releaseOutbox;
    this.releaseOutbox = this.outbox.retainConversation(id, threadId);
    previous?.();
    this.resetReactionSession();
    this.resetMentionSession();
    this.scrolling.reset();
    this.entryVersion.update((version) => version + 1);
    this.active.set(true);
    this.messageSync.setPriority(id, this);
    this.atBottom.set(false);
    this.resetPositioning();
    this.conversation.reset(id, threadId);
    const recent = this.conversation.takeRecent(this.hideMembershipMessages());
    if (recent) {
      if (this.rememberReadingPosition()) this.resumeAfter = recent.resumeAfter;
      if (!recent.atBottom) this.setReadingMode(FollowMode.Reading);
      if (recent.anchor) this.viewport = { anchor: { type: PositionKind.Anchor, ...recent.anchor } };
      this.restorePosition(
        !recent.atBottom && this.visibleScrollAnchor
          ? { ...this.visibleScrollAnchor, alignFallbackToTop: true }
          : { type: PositionKind.Bottom },
      );
    }
    const draft = this.drafts.get(id, threadId);
    this.draft.set(draft?.text ?? '');
    this.draftMentions.set(new Map(draft?.mentions?.map((mention) => [mention.uid, { ...mention, gender: 0 }])));
    this.draftLinks.set(draft?.linkPreviews ?? []);
    this.savedReplyId.set(draft?.replyTo ? encodeId(draft.replyTo) : undefined);
    if (draft?.replyTo && !this.reply()) void this.restoreReply(encodeId(draft.replyTo));
    if (this.entered) {
      void this.enterReactionSession();
      void this.enterMentionSession();
    }
    void this.loadPins();
    void this.loadThreadRoot();
    void this.loadChatInfo().catch(() => {});
    if (!this.reply() && !this.navigation.hasMessageTarget(id, threadId))
      void this.goTo({ type: ConversationTargetKind.Resume });
  }

  ionViewWillEnter() {
    this.leaving = false;
    if (this.active()) return;
    if (!this.conversation.page()) {
      this.activate(this.id(), this.threadId());
      return;
    }
    this.active.set(true);
    this.messageSync.setPriority(this.id(), this);
    if (this.replyNeedsRefresh) void this.restoreReply();
    if (!this.navigation.hasMessageTarget(this.id(), this.threadId())) {
      // A retained DOM can keep scrolling during the exit animation.
      if (this.visibleScrollAnchor) this.restorePosition({ ...this.visibleScrollAnchor, alignFallbackToTop: true });
      if (this.conversation.provisional()) this.restoreConversation();
      else void this.conversation.reconnect();
    }
    void this.loadPins();
    void this.refreshConversationMetadata().catch(() => {});
  }

  ionViewDidEnter() {
    this.entered = true;
    this.syncReactionVisibility();
    void this.positionAndRead();
    void this.enterReactionSession();
    void this.enterMentionSession();
  }

  ionViewWillLeave() {
    this.flushReadingPosition();
    this.readingScroll = undefined;
    this.leaving = true;
    this.flushReadProgress();
    this.saveDraft();
    void this.leaveReactionSession();
  }

  ionViewDidLeave() {
    // Topic and detail pages retain the conversation for browser Back.
    this.leave(this.coveredByPage() && !!this.conversation.page());
    // Ionic detaches cached pages; apply resource cleanup after the transition.
    this.changeDetector.detectChanges();
  }

  private coveredByPage() {
    return (
      this.router.routerState.snapshot.root.firstChild?.data['modal'] ||
      this.router.routerState.snapshot.root.firstChild?.data['preserveConversation'] ||
      (!this.threadId() && this.router.url.startsWith(`/chats/chat/${decodeId(this.id())}/thread/`))
    );
  }

  private isCurrent(entry = this.entryKey()) {
    return entry === this.entryKey() && this.active() && this.navigation.isOpen(this.id(), this.threadId());
  }

  private retainConversation() {
    const pending = this.positioningTask()?.position();
    if (this.viewingJumpTarget || pending?.type === PositionKind.Message || pending?.type === PositionKind.Reaction)
      return;
    const atBottom = this.atBottom() && this.followingLatest() && this.conversation.atLatest();
    this.conversation.retainRecent(atBottom ? undefined : this.visibleScrollAnchor, {
      atBottom,
      resumeAfter: this.rememberReadingPosition() ? this.resumeAfter : undefined,
    });
  }

  private leave(retainRange = false) {
    this.measurePendingReadingScroll(true);
    this.flushReadProgress();
    const data = this.router.routerState.snapshot.root.firstChild?.data;
    const retainComposer = retainRange && (data?.['modal'] || data?.['preserveConversation']);
    this.saveDraft();
    this.saveReadingPosition();
    this.readingScroll = undefined;
    this.stopReplyLookup();
    this.linkPreviewOpen.set(false);
    this.scrolling.reset();
    this.active.set(false);
    this.messageSync.clearPriority(this);
    this.cancelEdit();
    this.entered = false;
    this.replacement = undefined;
    if (!retainRange) this.retainConversation();
    this.resetPositioning();
    this.resetReactionSession();
    this.resetMentionSession(retainRange);
    if (retainRange) {
      this.conversation.cancelLoading();
      if (this.conversation.provisional())
        this.retryAction = () => void this.reloadViewport(this.hideMembershipMessages());
      this.playback.pause();
    } else {
      this.viewport = undefined;
      this.resumeAfter = undefined;
      this.contentGeometry = undefined;
      this.entryVersion.update((version) => version + 1);
      this.releaseOutbox?.();
      this.releaseOutbox = undefined;
      this.conversation.reset();
      this.renderedWindow = undefined;
      this.rows();
      this.draft.set('');
      this.replyTo.set(undefined);
    }
    this.cancelSelection();
    this.forwardSources.set([]);
    this.topicForwardOpen.set(false);
    this.menu()?.reset();
    if (!retainComposer) this.composer()?.reset();
  }

  protected readonly pendingNavigation = computed(() => {
    const task = this.positioningTask();
    return task?.pending() ? task.target : undefined;
  });
  protected readonly loadingNavigation = computed(() => {
    const task = this.positioningTask();
    if (!task?.loading()) return;
    const loading = task.position()
      ? this.conversation.pagingDirection() === PageDirection.Newer
      : this.conversation.loading();
    return loading ? task.target : undefined;
  });
  protected readonly explicitNavigation = computed(() => {
    const target = this.pendingNavigation();
    return target && target.type !== ConversationTargetKind.Resume ? target : undefined;
  });
  protected readonly NavigationOrigin = NavigationOrigin;
  protected readonly pinnedJumpId = computed(() => {
    const target = this.loadingNavigation();
    return target?.type === ConversationTargetKind.Message && target.origin === NavigationOrigin.Pinned
      ? target.messageId
      : undefined;
  });
  protected readonly attentionSpinner = linkedSignal({
    source: this.loadingNavigation,
    computation: (): NavigationOrigin | undefined => undefined,
  });

  private scheduleAttentionSpinner(target: NavigationTarget, startedAt?: number) {
    const { origin } = target;
    if (origin !== NavigationOrigin.Reaction && origin !== NavigationOrigin.Mention) return undefined;
    const elapsed = startedAt == null ? 0 : performance.now() - startedAt;
    const delay = Math.ceil(ATTENTION_SPINNER_DELAY_MS - elapsed);
    if (delay <= 0) {
      if (this.loadingNavigation() === target) this.attentionSpinner.set(origin);
      return undefined;
    }
    return timer(delay)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.loadingNavigation() === target) this.attentionSpinner.set(origin);
      });
  }

  private continuationAnchor(entry: ConversationEntry, after: SnowflakeID): ViewportAnchor | undefined {
    const cursor = this.chatInfo.lastReadMessageId(entry.chatId, entry.threadId);
    this.resumeAfter = this.readingPositions.acknowledge(entry, after, cursor);
    if (this.resumeAfter != null) return { type: PositionKind.Anchor, messageId: after, resumeAfter: after };
    return undefined;
  }

  private readEntryBoundary(entry: ConversationEntry, remember: boolean) {
    // Share an in-flight lookup. A new resume must still consult the store for corrected cursors.
    const current = this.entryBoundary();
    if (current instanceof Promise) return current;
    const uid = this.session.user()?.uid;
    const sameVisit = () => this.entryKey() === entry && this.session.user()?.uid === uid;
    const boundary = this.resolveReadBoundary(entry, remember, sameVisit);
    this.entryBoundary.set(boundary);
    if (boundary instanceof Promise) {
      void boundary.then((id) => {
        if (this.entryBoundary() === boundary) this.entryBoundary.set(id);
      });
    }
    return boundary;
  }

  private resolveReadBoundary(entry: ConversationEntry, remember: boolean, isNeeded: () => boolean) {
    const { chatId, threadId } = entry;
    const pending = this.chatInfo.pendingReadThrough(chatId, threadId);
    const effective = (id?: SnowflakeID) => (pending && id != null && pending > id ? pending : id);
    if (threadId != null) {
      const boundary = (read: { lastReadMessageId?: SnowflakeID }) =>
        !remember && this.chatInfo.unreadCount(chatId, threadId) === 0
          ? undefined
          : effective(read.lastReadMessageId ?? threadId);
      const cached = this.chatInfo.threadReadState(chatId, threadId);
      return cached
        ? boundary(cached)
        : this.chatInfo.getThreadReadState(chatId, threadId, { isNeeded }).then(boundary, () => threadId);
    }
    const cached = this.chatInfo.cachedReadState(chatId);
    return cached
      ? effective(unreadHistoryBoundary(cached))
      : this.chatInfo.getReadState(chatId).then(
          (read) => effective(unreadHistoryBoundary(read)),
          () => undefined,
        );
  }

  protected async goTo(target: NavigationTarget, replying = false, fromId?: SnowflakeID, startedAt?: number) {
    const resume = target.type === ConversationTargetKind.Resume;
    if (this.explicitNavigation() || (resume && this.pendingNavigation())) return;
    this.measurePendingReadingScroll();
    this.cancelReadPause();
    this.saveReadingPosition();
    this.readingScroll = undefined;
    const entry = this.entryKey();
    const uid = this.session.user()?.uid;
    const provisional = this.conversation.provisional();
    const task = new PositioningTask(target);
    this.positioningTask.set(task);
    // A retry on the same cached rows keeps the user's intervening scroll.
    this.replacement = resume && provisional ? { manual: this.replacement?.manual } : undefined;
    const replacement = this.replacement;
    const isNavigating = () =>
      task === this.positioningTask() && this.isCurrent(entry) && uid === this.session.user()?.uid;
    this.reactionVisibility?.watch(new Map());
    this.selectionDirection.set(undefined);
    let spinner: Subscription | undefined;
    try {
      this.retryAction = () => void this.goTo(target, replying, fromId);
      const unread = target.type === ConversationTargetKind.Unread;
      const remember = resume && this.rememberReadingPosition();
      let resumeAnchor =
        remember && provisional && !replacement?.manual && this.followMode() === FollowMode.Reading
          ? this.visibleScrollAnchor
          : undefined;
      const cachedTail = resumeAnchor?.resumeAfter;
      if (remember && this.resumeAfter != null && !replacement?.manual)
        resumeAnchor = this.continuationAnchor(entry, this.resumeAfter);
      // A new visit resumes after the cached tail even if its read was already acknowledged.
      if (cachedTail != null)
        resumeAnchor = { type: PositionKind.Anchor, messageId: cachedTail, resumeAfter: cachedTail };
      const savedPosition =
        remember && !resumeAnchor && !replacement?.manual ? this.readingPositions.get(entry) : undefined;
      const resumeViewport = () => replacement && this.sampleReplacement(replacement, true);
      if (!provisional) {
        this.clearPosition();
      } else if (
        target.type === ConversationTargetKind.Message &&
        this.messageEntries().some((row) => row.confirmed?.id === target.messageId)
      ) {
        this.adjustLayout({ type: PositionKind.Message, messageId: target.messageId });
      }
      let around: SnowflakeID | undefined;
      if (resume) {
        const boundary = this.readEntryBoundary(entry, remember);
        if (savedPosition) {
          const saved = await savedPosition;
          if (!isNavigating()) return;
          if (saved != null && !replacement?.manual) {
            resumeAnchor =
              'after' in saved ? this.continuationAnchor(entry, saved.after) : { type: PositionKind.Anchor, ...saved };
          }
        }
        if (!replacement?.manual)
          around = resumeAnchor?.messageId ?? (boundary instanceof Promise ? await boundary : boundary);
        if (!isNavigating()) return;
        // Choose the request anchor after replay too, in case browsing started during resume.
        if (provisional && this.messageSync.active()) {
          try {
            await this.messageSync.waitForResume();
          } catch {
            return;
          }
          if (!isNavigating()) return;
        }
        // Read state can arrive after the user has started browsing the restored rows.
        const viewport = resumeViewport();
        if (viewport) around = viewport.type === PositionKind.Anchor ? viewport.messageId : undefined;
      } else if (target.type === ConversationTargetKind.Message) {
        around = target.messageId;
      } else if (unread) {
        const scroll = await this.content()?.getScrollElement();
        if (!scroll || !isNavigating()) return;
        this.measurePendingReadingScroll();
        if (!isNavigating()) return;
        around = this.unreachedBoundary(scroll);
      }
      const reaction = target.origin === NavigationOrigin.Reaction;
      const opening = this.conversation.open(
        around,
        target.type === ConversationTargetKind.Message,
        this.hideMembershipMessages(),
        {
          acceptTarget: reaction
            ? (message) => this.hasReaction(message)
            : target.origin === NavigationOrigin.Mention && this.blockedGroupUsers()?.size
              ? (message) => !this.blocks.hides(message)
              : undefined,
          unreadAfter: unread ? around : undefined,
          needsMessagesAfterAnchor:
            provisional && resume && (!resumeAnchor || resumeAnchor.resumeAfter != null) && !resumeViewport(),
          scrolledTarget: () => {
            if (!isNavigating()) return;
            if (provisional && resume) return viewportTarget(resumeViewport() ?? resumeAnchor, replacement?.paused);
            this.measurePendingReadingScroll();
            return undefined;
          },
        },
      );
      spinner = this.scheduleAttentionSpinner(target, startedAt);
      const loaded = await opening;
      if (!isNavigating()) return;
      if (loaded !== LoadResult.Success) return loaded;
      if (
        reaction &&
        target.type === ConversationTargetKind.Message &&
        !this.hasReaction(this.conversation.items().find((item) => item.id === target.messageId))
      )
        return LoadResult.Missing;
      if (!resume) this.resumeAfter = undefined;
      const latest = target.type === ConversationTargetKind.Latest || (unread && around == null);
      if (latest) {
        this.viewingJumpTarget = false;
        this.returnMessageIds.set([]);
      } else if (target.type === ConversationTargetKind.Message && fromId && fromId > target.messageId) {
        this.returnMessageIds.update((ids) => (ids.at(-1) === fromId ? ids : [...ids, fromId]));
      }
      const scrolled = resumeViewport();
      const viewport = scrolled ?? resumeAnchor;
      let position: ScrollPosition = { type: PositionKind.Bottom };
      if (latest || scrolled?.type === PositionKind.Bottom) {
        position = { type: PositionKind.Latest };
      } else if (viewport) {
        position =
          viewport.type === PositionKind.Anchor
            ? { ...viewport, alignFallbackToTop: true, skipDeleted: viewport === resumeAnchor }
            : viewport;
      } else if (target.type === ConversationTargetKind.Message) {
        position = { type: reaction ? PositionKind.Reaction : PositionKind.Message, messageId: target.messageId };
      } else {
        const boundary = resume ? this.entryReadId() : around;
        if (boundary != null) position = { type: PositionKind.Unread, boundary, divider: resume };
      }
      if (position.type === PositionKind.Bottom && !viewport) this.setReadingMode(FollowMode.Following);
      else if (position.type !== PositionKind.Latest && (!replacement?.paused || viewport !== replacement.paused))
        this.setReadingMode(FollowMode.Reading);
      if (replacement && replacement === this.replacement) this.replacement = undefined;
      this.place(position, task);
      if (replying && target.type === ConversationTargetKind.Message) {
        const message = this.conversation.items().find(({ id }) => id === target.messageId);
        if (message) this.startReply(message);
      }
      return LoadResult.Success;
    } finally {
      spinner?.unsubscribe();
      task.finishOpen();
    }
  }

  private clearMessagePreviews() {
    this.resetReadProgress();
    this.threadRootVersion++;
    this.threadRootRead = undefined;
    this.threadRootUpdate = undefined;
    this.loadedThreadRoot.set(undefined);
    this.resetPositioning();
    this.viewportState.set({ phase: ViewportPhase.Pending });
    this.renderedWindow = undefined;
    this.cancelReply();
    this.cancelEdit();
    this.cancelSelection();
    this.forwardSources.set([]);
    this.topicForwardOpen.set(false);
    this.linkPreviewOpen.set(false);
  }

  // Resolve the original target on every render, including after paging. A previous
  // fallback may itself have been recalled while the DOM was catching up.
  private renderedPosition(position: ScrollPosition): ScrollPosition | undefined {
    if (position.type === PositionKind.Unread) {
      const unread = this.firstUnreadAfter(position.boundary);
      if (unread != null) return position.divider ? position : { type: PositionKind.Anchor, messageId: unread };
      if (this.conversation.page()?.newerCursor == null) return { type: PositionKind.Latest };
      // On entry, own messages and thread tombstones can anchor a page without a divider.
      // An explicit unread jump must instead keep looking for the next unread message.
      if (!position.divider) return undefined;
      const first = this.firstMessageAfter(position.boundary);
      return first != null ? { type: PositionKind.Anchor, messageId: first } : { type: PositionKind.Bottom };
    }
    if (position.type === PositionKind.Message && this.hideMembershipMessages()) {
      const message = this.conversation.items().find(({ id }) => id === position.messageId);
      if (message && isMembershipMessage(message)) {
        const visible = this.messageEntries().filter((row) => row.confirmed);
        const neighbour = visible.find((row) => row.confirmed!.id > position.messageId) ?? visible.at(-1);
        return neighbour ? { ...position, messageId: neighbour.confirmed!.id } : { type: PositionKind.Bottom };
      }
    }
    if (position.type !== PositionKind.Anchor) return position;
    const after = this.conversation.provisional() ? undefined : position.resumeAfter;
    let anchor: SnowflakeID | undefined;
    let next: SnowflakeID | undefined;
    for (const { confirmed } of this.messageEntries()) {
      if (!confirmed || (position.skipDeleted && confirmed.isDeleted)) continue;
      if (anchor == null || anchor < position.messageId) anchor = confirmed.id;
      if (after != null && !confirmed.isDeleted && confirmed.id > after) next ??= confirmed.id;
      if (anchor >= position.messageId && (after == null || next != null)) break;
    }
    if (after != null) {
      if (next == null && this.conversation.page()?.newerCursor == null) return { type: PositionKind.Latest };
      if (!isViewportRestore(position))
        return next == null ? undefined : { type: PositionKind.Anchor, messageId: next };
    }
    if (anchor == null) return { type: PositionKind.Bottom };
    if (anchor === position.messageId) return position;
    return {
      ...position,
      messageId: anchor,
      offset: position.alignFallbackToTop || position.resumeAfter != null ? undefined : position.offset,
    };
  }

  private refreshViewportPosition(): ViewportPosition {
    if (this.conversation.provisional() && this.visibleScrollAnchor?.resumeAfter != null)
      return this.visibleScrollAnchor;
    if (
      this.followingLatest() &&
      this.atBottom() &&
      this.conversation.page()?.newerCursor == null &&
      !this.automaticScrollPaused()
    )
      return { type: PositionKind.Bottom };
    return this.viewport?.nonMembershipAnchor ?? this.visibleScrollAnchor ?? { type: PositionKind.Bottom };
  }

  private sampleReplacement(replacement: ViewportReplacement, allowPause: boolean) {
    this.measurePendingReadingScroll();
    if (replacement.manual) return replacement.manual;
    if (allowPause && (this.conversation.provisional() || !replacement.paused))
      replacement.paused = this.pausedReadingAnchor() ?? replacement.paused;
    return replacement.paused;
  }

  private replaceViewport(position = this.refreshViewportPosition(), task?: PositioningTask) {
    const entry = this.entryKey();
    const replacement: ViewportReplacement = {};
    this.replacement = replacement;
    const current = () => this.isCurrent(entry) && replacement === this.replacement;
    return {
      around: position.type === PositionKind.Anchor ? position.messageId : undefined,
      scrolledTarget: () => {
        if (!current()) return;
        const viewport = this.sampleReplacement(replacement, position.type === PositionKind.Bottom);
        return viewportTarget(viewport ?? position, replacement.paused);
      },
      restore: () => {
        if (!current()) return;
        this.replacement = undefined;
        const viewport = replacement.manual;
        const target =
          viewport ??
          replacement.paused ??
          (position.type === PositionKind.Bottom ? this.refreshViewportPosition() : position);
        const restored: ScrollPosition =
          viewport?.type === PositionKind.Bottom
            ? { type: PositionKind.Latest }
            : target.type === PositionKind.Bottom && this.followingLatest()
              ? { ...target, pausedAnchor: this.visibleScrollAnchor }
              : target;
        if (task && task === this.positioningTask()) this.place(restored, task);
        else if (!this.explicitNavigation()) this.restorePosition(restored);
      },
    };
  }

  private async reloadViewport(hide: boolean, position = this.refreshViewportPosition()) {
    if (this.explicitNavigation()) return;
    const task = new PositioningTask({ type: ConversationTargetKind.Resume });
    this.positioningTask.set(task);
    const replacement = this.replaceViewport(position, task);
    this.retryAction = () => void this.reloadViewport(this.hideMembershipMessages(), position);
    if (position.type === PositionKind.Anchor && this.conversation.viewportOutsidePage(position))
      this.restorePosition(position);
    else this.adjustLayout(position);
    try {
      const result = await this.conversation.open(replacement.around, false, hide, replacement);
      // Leave the retry to the error action instead of restarting it on every render.
      if (task === this.positioningTask() && result === LoadResult.Failed && !this.viewportConfirmed())
        this.viewportState.set({ phase: ViewportPhase.Pending });
    } finally {
      task.finishOpen();
    }
  }

  protected navigateReply(messageId: SnowflakeID, fromId?: SnowflakeID) {
    if (this.explicitNavigation()) return;
    if (fromId != null && fromId === this.threadId()) return this.backToChat(messageId);
    return this.goTo(
      { type: ConversationTargetKind.Message, messageId, origin: NavigationOrigin.Reply },
      false,
      fromId,
    );
  }

  protected async navigateDown() {
    if (this.explicitNavigation()) return;
    const entry = this.entryKey();
    const messageId = this.returnMessageIds().at(-1);
    const origin = NavigationOrigin.Down;
    const reached = await this.goTo(
      messageId != null
        ? { type: ConversationTargetKind.Message, messageId, origin }
        : this.unreadBoundary() != null
          ? { type: ConversationTargetKind.Unread, origin }
          : { type: ConversationTargetKind.Latest, origin },
    );
    if (entry !== this.entryKey()) return;
    // A deleted return target must not trap the button; network failures remain retryable.
    if (messageId && (reached === LoadResult.Success || reached === LoadResult.Missing))
      this.returnMessageIds.update((ids) => ids.filter((id) => id !== messageId));
  }

  private unreachedBoundary(scroll: HTMLElement) {
    const boundary = this.unreadBoundary();
    if (boundary == null) return;
    const unread = this.unreadStartId();
    const element = unread && this.messageElement(unread);
    // A visible or passed unread start counts as reached, even on cached rows.
    if (element && element.getBoundingClientRect().top < scroll.getBoundingClientRect().bottom) return;
    if (!this.conversation.provisional() && unread == null && this.conversation.page()?.newerCursor == null) return;
    return boundary;
  }

  private windowPausesFollowing() {
    return this.document.hidden || (this.preferences.pauseFollowingOnBlur() && !this.document.hasFocus());
  }

  private automaticScrollPaused() {
    return this.windowPausesFollowing() || this.messagesCovered();
  }

  private messagesCovered() {
    return this.forwardCovered() || this.panels.coversMessages(this.contentElement()?.nativeElement);
  }

  private pauseFollowing() {
    if (this.followingLatest()) this.followMode.set(FollowMode.Paused);
    if (this.position()?.type === PositionKind.Follow) this.clearPosition();
  }

  private pausedReadingAnchor() {
    const covered = this.automaticScrollPaused();
    if (covered) this.pauseFollowing();
    return covered || this.followMode() === FollowMode.Paused ? this.visibleScrollAnchor : undefined;
  }

  protected windowActivityChanged() {
    if (!this.active()) return;
    this.cancelReadPause();
    if (this.windowPausesFollowing()) this.pauseFollowing();
    else void this.trackScroll();
  }

  protected visibilityChanged() {
    this.windowActivityChanged();
    this.stateWatchVisible.set(!this.document.hidden);
    if (this.document.hidden) {
      this.reactionVisibility?.watch(new Map());
      this.saveDraft();
      this.flushReadingPosition();
      this.resetMentionSession(true);
    } else {
      void this.enterReactionSession();
      void this.enterMentionSession();
    }
  }

  private invalidateReactions(messageId?: SnowflakeID) {
    if (messageId != null) {
      this.visitedReactions.delete(messageId);
      this.reactionVisibility?.forget(messageId);
    }
    this.reactionFresh = false;
    this.reactionChanged = true;
    if (this.reactionRequest) this.reactionRequest.again = true;
  }

  private resetReactionSession() {
    this.reactionVisibility?.watch(new Map());
    this.reactionFresh = false;
    this.reactionChanged = false;
    this.reactionSessionEntered = false;
    this.reactionRequest = undefined;
    this.reactionReadThrough = undefined;
    this.reactionAck = undefined;
    this.visitedReactions.clear();
    this.reactionJumpIds.set([]);
  }

  private async enterReactionSession() {
    if (!this.isCurrent()) return;
    this.reactionSessionEntered = true;
    if (this.document.hidden || this.readingCovered() || this.reactionRequest || this.reactionAck) return;
    if (this.reactionFresh) {
      void this.completeReactionViewing();
      return;
    }
    if (!this.reactionChanged && this.chatInfo.cachedUnreadReactions(this.id(), this.threadId()) === 0) {
      this.reactionFresh = true;
      void this.completeReactionViewing();
      return;
    }
    const entry = this.entryKey();
    const chatId = this.id();
    const threadId = this.threadId();
    const request: NonNullable<ConversationPage['reactionRequest']> = { again: false };
    this.reactionRequest = request;
    try {
      do {
        request.again = false;
        const response = await firstValueFrom(
          this.api.chats
            .listUnreadReactions({ chatId, threadId, after: this.reactionReadThrough })
            .pipe(takeUntilDestroyed(this.destroyRef)),
        );
        if (this.reactionRequest !== request || !this.isCurrent(entry) || this.document.hidden || this.readingCovered())
          return;
        // A returned id has a reaction newer than the previous snapshot, even if already visited.
        for (const id of response.messageIds) {
          this.visitedReactions.delete(id);
          this.reactionVisibility?.forget(id);
        }
        this.reactionJumpIds.update((ids) => [...new Set([...ids, ...response.messageIds])].sort((a, b) => b - a));
        this.reactionReadThrough = response.readThrough;
        if (!request.again) {
          this.reactionFresh = true;
          this.reactionChanged = false;
        }
      } while (request.again && this.reactionRequest === request && this.isCurrent(entry) && !this.document.hidden);
    } catch {
      // Keep the server cursor and session targets on failure; entry/resync retries.
    } finally {
      if (this.reactionRequest === request) {
        this.reactionRequest = undefined;
        void this.completeReactionViewing();
      }
    }
  }

  private async completeReactionViewing() {
    const readThrough = this.reactionReadThrough;
    if (
      !readThrough ||
      !this.visitedReactions.size ||
      this.reactionJumpIds().length ||
      this.reactionRequest ||
      this.reactionAck ||
      !this.reactionFresh ||
      !this.isCurrent() ||
      this.document.hidden ||
      this.readingCovered()
    )
      return;
    const ack = { readThrough };
    this.reactionAck = ack;
    const unread = await this.ackReactions(this.entryKey(), readThrough);
    if (this.reactionAck !== ack) return;
    this.reactionAck = undefined;
    if (unread == null) {
      if (!this.reactionFresh) void this.enterReactionSession();
      return;
    }
    // Queries wait for this acknowledgement, so their targets now refer only to newer reactions.
    this.visitedReactions.clear();
    if (unread > 0) this.invalidateReactions();
    void this.enterReactionSession();
  }

  private async ackReactions(entry: ConversationEntry, readThrough?: string) {
    const { chatId, threadId } = entry;
    const uid = this.session.user()?.uid;
    try {
      const response = await firstValueFrom(this.api.chats.acknowledgeReactions({ chatId, threadId, readThrough }));
      if (entry === this.entryKey() && uid === this.session.user()?.uid)
        this.chatInfo.applyReactionRead(chatId, threadId, response.unreadReactions);
      return response.unreadReactions;
    } catch (error) {
      if (error instanceof RpcTransportError && error.sent && uid != null && uid === this.session.user()?.uid)
        this.chatInfo.unreadSync.invalidate({ chatId, threadId });
      // Leave the cursor unchanged so the next entry retries.
      return undefined;
    }
  }

  private async leaveReactionSession(entry = this.entryKey()) {
    const entered = this.reactionSessionEntered;
    this.resetReactionSession();
    // The router already points at the destination during ionViewWillLeave.
    if (entered) await this.ackReactions(entry);
  }

  private hasReaction(message?: MessageResponse) {
    return (
      !!message && !message.isDeleted && !!visibleReactions(message.reactions ?? [], this.blockedGroupUsers()).length
    );
  }

  protected async jumpToNextReaction() {
    if (this.explicitNavigation()) return;
    const startedAt = performance.now();
    while (this.reactionTargets().length) {
      const target = this.reactionTargets().at(-1)!;
      const entry = this.entryKey();
      const reached = await this.goTo(
        { type: ConversationTargetKind.Message, messageId: target, origin: NavigationOrigin.Reaction },
        false,
        undefined,
        startedAt,
      );
      if (entry !== this.entryKey() || !this.reactionSessionEntered) return;
      const message = this.conversation.items().find((item) => item.id === target);
      const missing = reached === LoadResult.Missing;
      if (missing || (reached === LoadResult.Success && message && !this.hasReaction(message))) {
        this.dismissReaction(target);
        continue;
      }
      return;
    }
  }

  private dismissReaction(id: SnowflakeID) {
    this.reactionVisibility?.forget(id);
    this.visitedReactions.add(id);
    this.reactionJumpIds.update((ids) => ids.filter((target) => target !== id));
    void this.completeReactionViewing();
  }

  private canReadReactions() {
    return (
      this.isCurrent() &&
      this.viewportConfirmed() &&
      this.stateWatchVisible() &&
      !this.document.hidden &&
      !this.readingCovered() &&
      !this.conversation.provisional() &&
      !this.conversation.loading() &&
      !this.pendingNavigation() &&
      !this.position() &&
      this.entered &&
      this.reactionSessionEntered
    );
  }

  private async observeReactionVisibility() {
    const scroll = await this.content()?.getScrollElement();
    if (!scroll || this.destroyRef.destroyed) return;
    this.reactionVisibility = new ReactionVisibility(scroll, (id) => {
      if (this.canReadReactions()) this.dismissReaction(id);
    });
    this.destroyRef.onDestroy(() => this.reactionVisibility?.disconnect());
    this.syncReactionVisibility();
  }

  private syncReactionVisibility() {
    const ids = new Set(this.reactionTargets());
    const elements = this.messageElements();
    const rows = this.rows();
    const targets = new Map<Element, SnowflakeID>();
    if (this.canReadReactions() && this.rowsRendered()) {
      rows.forEach((row, index) => {
        const id = row.confirmed?.id;
        if (id == null || !ids.has(id)) return;
        const reactions = elements[index].nativeElement.querySelector('app-message-reactions');
        if (reactions) targets.set(reactions, id);
      });
    }
    this.reactionVisibility?.watch(targets);
  }

  private resetMentionSession(retain = false) {
    if (this.mentionRequest) {
      this.mentionDirty = true;
      this.mentionRequest.cancel.next();
      this.mentionRequest = undefined;
    }
    if (!retain) {
      this.mentionDirty = true;
      this.mentionChanged = false;
      this.mentionJumpIds.set([]);
      this.dismissedMentions.clear();
    }
  }

  private dismissMentions(ids: readonly SnowflakeID[]) {
    for (const id of ids) this.dismissedMentions.add(id);
    this.mentionJumpIds.update((targets) => targets.filter((id) => !this.dismissedMentions.has(id)));
  }

  /** Ordinary message reads dismiss mentions; reactions use their own viewport visibility. */
  private dismissReadThrough(readThrough: SnowflakeID) {
    this.mentionJumpIds.update((ids) => ids.filter((id) => id > readThrough));
  }

  private enterMentionSession(): Promise<void> {
    if (this.document.hidden || !this.isCurrent()) return Promise.resolve();
    if (this.chatInfo.get(this.id())?.kind === GroupKind.dm) {
      this.resetMentionSession();
      return Promise.resolve();
    }
    if (this.mentionRequest) return this.mentionRequest.promise;
    if (!this.mentionDirty) return Promise.resolve();
    const entry = this.entryKey();
    const chatId = this.id();
    const threadId = this.threadId();
    const request = { cancel: new Subject<void>(), promise: Promise.resolve() };
    this.mentionRequest = request;
    request.promise = (async () => {
      try {
        if (!this.chatInfo.get(chatId)) await this.chatInfo.ensure(chatId);
        if (this.mentionRequest !== request || !this.isCurrent(entry) || this.document.hidden) return;
        if (this.chatInfo.get(chatId)?.kind !== GroupKind.group) return;
        // Unknown and dirty counts must not be mistaken for a confirmed zero.
        if (!this.mentionChanged && this.chatInfo.cachedUnreadMentions(chatId, threadId) === 0) {
          this.mentionDirty = false;
          return;
        }
        do {
          // New data is coalesced; lifecycle callers simply share this operation.
          if (this.mentionChanged)
            await firstValueFrom(timer(100).pipe(takeUntil(request.cancel), takeUntilDestroyed(this.destroyRef)));
          this.mentionDirty = false;
          this.mentionChanged = false;
          const response = await firstValueFrom(
            this.api.chats
              .listMentions({ chatId, threadId })
              .pipe(takeUntil(request.cancel), takeUntilDestroyed(this.destroyRef)),
          );
          if (this.mentionRequest !== request || !this.isCurrent(entry) || this.document.hidden) return;
          const read = this.chatInfo.lastReadMessageId(chatId, threadId);
          this.mentionJumpIds.update((ids) =>
            [...new Set([...ids, ...response.messageIds])]
              .filter((id) => (read == null || id > read) && !this.dismissedMentions.has(id))
              .sort((a, b) => b - a),
          );
        } while (this.mentionDirty);
      } catch {
        if (this.mentionRequest === request) this.mentionDirty = true;
      } finally {
        if (this.mentionRequest === request) this.mentionRequest = undefined;
      }
    })();
    return request.promise;
  }

  protected async jumpToNextMention() {
    if (this.explicitNavigation()) return;
    const startedAt = performance.now();
    while (this.mentionTargets().length) {
      const target = this.mentionTargets().at(-1)!;
      const entry = this.entryKey();
      const reached = await this.goTo(
        { type: ConversationTargetKind.Message, messageId: target, origin: NavigationOrigin.Mention },
        false,
        undefined,
        startedAt,
      );
      if (entry !== this.entryKey()) return;
      const missing = reached === LoadResult.Missing;
      if (reached === LoadResult.Success || missing) this.dismissMentions([target]);
      if (reached === LoadResult.Success || !missing) return;
    }
  }

  protected retry() {
    if (this.conversation.retrySyncWindow()) return;
    if (typeof this.retryAction === 'function') this.retryAction();
    // Access can return after revocation discarded the entire window and its navigation.
    else if (!this.conversation.page() && this.accessible()) void this.goTo({ type: ConversationTargetKind.Resume });
  }

  private restoreConversation() {
    if (!this.accessible()) return;
    const error = this.conversation.error();
    if (this.conversation.provisional() || error === ConversationError.Open) {
      // Keep the entry's navigation and positioning rather than racing it with reconnect paging.
      if (error !== ConversationError.Missing && !this.pendingNavigation() && !this.conversation.loading())
        this.retry();
      return;
    }
    void this.conversation.reconnect();
  }

  private observeToolbar() {
    const toolbar = this.toolbar()?.nativeElement;
    const text = this.titleText()?.nativeElement;
    if (!toolbar || !text) return;
    const resize = new ResizeObserver(() => this.measureToolbar());
    resize.observe(toolbar);
    resize.observe(text);
    // Presence can change its intrinsic width without resizing the clipped heading.
    const contents = new MutationObserver(() => this.measureToolbar());
    contents.observe(text, { childList: true, characterData: true, subtree: true });
    this.destroyRef.onDestroy(() => {
      resize.disconnect();
      contents.disconnect();
    });
  }

  /** Publish the composer height so page overlays can sit above it. */
  private observeComposer() {
    const footer = this.composerFooter().nativeElement;
    const resize = new ResizeObserver(() => {
      this.hostElement.nativeElement.style.setProperty('--app-footer-height', `${footer.offsetHeight}px`);
    });
    resize.observe(footer);
    this.destroyRef.onDestroy(() => resize.disconnect());
  }

  private async observeResize() {
    const scroll = await this.content()?.getScrollElement();
    if (!scroll || this.destroyRef.destroyed) return;
    let entry = this.entryKey();
    const contentTop = () => scroll.getBoundingClientRect().top - document.body.getBoundingClientRect().top;
    let top = contentTop();
    const resize = new ResizeObserver(() => {
      if (!this.isCurrent()) return;
      const nextTop = contentTop();
      const offset = entry === this.entryKey() ? nextTop - top : 0;
      entry = this.entryKey();
      top = nextTop;
      if (this.position() || this.forwardCovered()) return;
      const scrollTop = scroll.scrollTop;
      if (this.automaticScrollPaused()) this.pauseFollowing();
      if (
        this.followingLatest() &&
        this.atBottom() &&
        this.conversation.atLatest() &&
        this.contentGeometry?.followingBottom !== false &&
        !this.readingScrollMoved(scrollTop, Math.max(0, scroll.scrollHeight - scroll.clientHeight))
      ) {
        scroll.scrollTop = scroll.scrollHeight;
      } else if (offset) {
        // A changing header moves the viewport; keep messages at their screen positions.
        scroll.scrollTop += offset;
      }
      this.compensateReadingScroll(scroll.scrollTop - scrollTop);
      if (this.selectionScroll) this.selectionScroll.top += scroll.scrollTop - scrollTop;
      void this.trackScroll();
    });
    resize.observe(scroll);
    resize.observe(this.messageContent().nativeElement);
    const inputs = new AbortController();
    const content = this.contentElement()?.nativeElement;
    const inputOptions = { capture: true, passive: true, signal: inputs.signal };
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
      content?.addEventListener(type, (event: Event) => this.noteReadingScroll(event, scroll), inputOptions);
    }
    content?.addEventListener(
      'pointermove',
      (event: PointerEvent) => {
        const target = event.target;
        // A pause can end Ionic's scroll event sequence while the scrollbar still holds the pointer.
        if (
          target instanceof Element &&
          target.hasPointerCapture?.(event.pointerId) &&
          target.closest('.os-scrollbar')?.parentElement === content
        )
          this.noteReadingScroll(event, scroll);
      },
      inputOptions,
    );
    this.destroyRef.onDestroy(() => {
      resize.disconnect();
      inputs.abort();
    });
  }

  private waitForNewer(target: Extract<ScrollPosition, { type: PositionKind.Anchor | PositionKind.Unread }>) {
    const cursor = this.conversation.page()?.newerCursor;
    if (cursor == null) return false;
    this.contentGeometry = undefined;
    if (!this.conversation.canLoad(PageDirection.Newer)) return true;
    // A legacy cursor can stay unchanged after a recall. Stop if paging made no progress.
    if (target.lastRequestedCursor === cursor) return false;
    const task = this.positioningTask();
    const owner = task?.position() === target ? task : new PositioningTask({ type: ConversationTargetKind.Resume });
    void this.loadForPosition(owner, { ...target, lastRequestedCursor: cursor });
    return true;
  }

  private async loadForPosition(task: PositioningTask, position: ScrollPosition) {
    this.positioningTask.set(task);
    this.layout.set(undefined);
    this.retryAction = undefined;
    // An interrupted request did not consume its cursor. A failed one needs an explicit retry.
    if (task.target.type === ConversationTargetKind.Resume && position.type === PositionKind.Anchor)
      this.restorePosition({ ...position, lastRequestedCursor: undefined });
    else this.viewportState.set({ phase: ViewportPhase.Pending });
    const result = await task.loadMore(this.conversation, position);
    if (task === this.positioningTask() && result === LoadResult.Failed) {
      this.viewportState.set({ phase: ViewportPhase.Pending });
      this.retryAction = { target: task.target, position };
    }
  }

  private async positionAndRead() {
    const entry = this.entryKey();
    const task = this.positioningTask();
    const scroll = await this.content()?.getScrollElement();
    if (!scroll || this.leaving || !this.isCurrent(entry) || task !== this.positioningTask() || this.forwardCovered())
      return;
    // A response can replace the range while getScrollElement is awaiting.
    // Defer positioning until Angular has rendered the corresponding rows.
    if (!this.rowsRendered()) return;
    if (this.automaticScrollPaused()) this.pauseFollowing();
    if (this.position()) this.measurePendingReadingScroll();
    if (task?.loading() && task.position()) return;
    const pending = this.position();
    // A pause can arrive after the replacement was accepted but before its rows rendered.
    const paused =
      pending?.type === PositionKind.Bottom && this.followMode() === FollowMode.Paused
        ? pending.pausedAnchor
        : undefined;
    const target = paused ?? pending;
    // Only a trusted viewport can require a different window. Layout compensation
    // and direct message searches may legitimately use a visible neighbour.
    if (
      target?.type === PositionKind.Anchor &&
      target.visibleThrough != null &&
      (paused || (!task?.position() && !this.layout())) &&
      !this.conversation.provisional() &&
      this.conversation.viewportOutsidePage(target)
    ) {
      void this.reloadViewport(this.hideMembershipMessages(), target);
      return;
    }
    let position = target && this.renderedPosition(target);
    if (!position && (target?.type === PositionKind.Unread || target?.type === PositionKind.Anchor)) {
      if (this.waitForNewer(target)) return;
      position = { type: PositionKind.Bottom };
    }
    if (position?.type === PositionKind.Follow) {
      const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      const moved = this.readingScrollMoved(scroll.scrollTop, maxTop);
      if (!this.followingLatest() || !this.conversation.atLatest() || this.conversation.provisional() || moved) {
        this.clearPosition();
        this.measureScroll(scroll, moved);
        return;
      }
    }
    if (target && position) {
      const restoringViewport = isViewportRestore(position);
      if (position.type !== PositionKind.Follow && !restoringViewport) this.readingScroll = undefined;
      if (
        position.type === PositionKind.Bottom ||
        position.type === PositionKind.Latest ||
        position.type === PositionKind.Follow
      ) {
        const before = scroll.scrollTop;
        scroll.scrollTop = scroll.scrollHeight;
        this.compensateReadingScroll(scroll.scrollTop - before);
      } else if (position.type === PositionKind.Unread) {
        const element = this.unreadSeparator()?.nativeElement;
        if (element) {
          const top = scroll.scrollTop + element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
          scroll.scrollTop = Math.max(0, Math.min(top, scroll.scrollHeight - scroll.clientHeight));
        }
      } else {
        const message = this.messageElement(position.messageId);
        // An equally sized replacement can still have different rows in the DOM.
        if (!message) {
          if (position.type !== PositionKind.Anchor) this.clearPosition();
          return;
        }
        if (position.type === PositionKind.Message || position.type === PositionKind.Reaction)
          this.viewingJumpTarget = true;
        const element =
          position.type === PositionKind.Reaction
            ? (message.querySelector<HTMLElement>('app-message-reactions') ?? message)
            : message;
        const rect = element.getBoundingClientRect();
        let offset = position.type === PositionKind.Anchor ? position.offset : undefined;
        // Ignore a stale inset only when a measurable viewport would exclude the entire row.
        if (offset != null && scroll.clientHeight > 0 && (offset <= 0 || offset - rect.height >= scroll.clientHeight))
          offset = undefined;
        const edge = offset == null ? rect.top : rect.bottom;
        const inset =
          position.type === PositionKind.Anchor
            ? (offset ?? position.topInset ?? 0)
            : Math.max(0, (scroll.clientHeight - element.offsetHeight) / 2);
        const before = scroll.scrollTop;
        const top = before + edge - scroll.getBoundingClientRect().top - inset;
        scroll.scrollTop = top;
        this.compensateReadingScroll(scroll.scrollTop - before);
        if (
          target.type === PositionKind.Anchor &&
          restoringViewport &&
          Math.round(scroll.scrollTop) < Math.round(top) &&
          !this.conversation.provisional() &&
          this.waitForNewer(target)
        )
          return;
        if (position.type === PositionKind.Message || position.type === PositionKind.Reaction)
          message.animate([{ backgroundColor: 'var(--ion-color-primary-tint)' }, { backgroundColor: 'transparent' }], {
            duration: 1200,
          });
      }
      if (position.type === PositionKind.Latest || position.type === PositionKind.Unread) {
        const atLatest =
          !this.conversation.provisional() &&
          this.conversation.atLatest() &&
          scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < BOTTOM_TOLERANCE_PX;
        if (atLatest) {
          this.setReadingMode(FollowMode.Following);
          if (position.type === PositionKind.Latest) this.recordLatest(entry);
        }
      }
      if (pending !== this.layout()) this.viewportState.set({ phase: ViewportPhase.Confirmed });
      this.clearPosition();
      this.contentGeometry = undefined;
      this.selectionScroll = undefined;
    }
    this.measureScroll(scroll, false);
  }

  protected async trackScroll(fromScrollEvent = false) {
    const entry = this.entryKey();
    const task = this.positioningTask();
    const scroll = await this.content()?.getScrollElement();
    if (!scroll || this.leaving || !this.isCurrent(entry) || task !== this.positioningTask() || this.forwardCovered())
      return;
    return this.measureScroll(scroll, fromScrollEvent);
  }

  private measureScroll(scroll: HTMLElement, fromScrollEvent: boolean, leaving = false, entry = this.entryKey()) {
    const previous = this.contentGeometry;
    const height = scroll.clientHeight;
    const scrollHeight = scroll.scrollHeight;
    const maxTop = Math.max(0, scrollHeight - height);
    const incomingTop = Math.min(maxTop, Math.max(0, scroll.scrollTop));
    const readingMoved = this.readingScrollMoved(incomingTop, maxTop);
    const userScrolled = fromScrollEvent && readingMoved;
    // Native movement can still belong to the old window while the replacement awaits render.
    const stale = !this.rowsRendered();
    const rendered = stale ? this.renderedWindow : undefined;
    if (stale && (!userScrolled || rendered?.entry !== entry)) return;
    const position = this.position();
    if (userScrolled) {
      this.viewportState.set({ phase: ViewportPhase.Confirmed });
      if (typeof this.retryAction !== 'function') this.retryAction = undefined;
      // A resume can still calibrate the window around the user's new viewport.
      // An explicit jump would replace those rows, so cancel its read as well.
      if (this.explicitNavigation()) {
        this.positioningTask.set(undefined);
        this.conversation.cancelLoading();
        this.replacement = this.conversation.provisional() ? {} : undefined;
        this.retryAction = () => void this.reloadViewport(this.hideMembershipMessages());
      }
      if (position) this.clearPosition();
    }
    const provisional = stale || this.conversation.provisional();
    if (
      !stale &&
      previous?.entry === entry &&
      (previous.height !== scrollHeight || previous.viewportHeight !== height) &&
      !this.position()
    ) {
      if (this.automaticScrollPaused()) this.pauseFollowing();
      if (
        !readingMoved &&
        this.followingLatest() &&
        previous.followingBottom &&
        this.conversation.atLatest() &&
        (scroll.scrollTop === previous.scrollTop || maxTop - incomingTop < BOTTOM_TOLERANCE_PX)
      ) {
        scroll.scrollTop = scrollHeight;
      } else if (previous.height !== scrollHeight && previous.anchorHeight > 0 && previous.anchor.isConnected) {
        // Preserve the visible message's bottom when asynchronous content above
        // it changes height, while retaining any intervening user scroll.
        const bottom = previous.anchor.getBoundingClientRect().bottom - scroll.getBoundingClientRect().top;
        scroll.scrollTop += bottom - previous.bottom + scroll.scrollTop - previous.scrollTop;
      }
    }
    const top = scroll.scrollTop;
    const currentTop = Math.min(maxTop, Math.max(0, top));
    const bounds = {
      height,
      above: currentTop,
      below: maxTop - currentTop,
      measured: false,
    };
    const atBottom = bounds.below < BOTTOM_TOLERANCE_PX;
    this.atBottom.set(atBottom);
    const loading = this.conversation.loading() && !provisional;
    const page = this.conversation.page();
    const atWindowTail =
      atBottom && (rendered ? rendered.page.newerCursor == null : !!page && page.newerCursor == null);
    const atLatest = atWindowTail && !provisional && !loading;
    if (!this.entered || this.position() || !this.viewportConfirmed()) return bounds;
    const rows = rendered?.rows ?? this.rows();
    const viewport = scroll.getBoundingClientRect();
    const allElements = this.messageElements();
    const first = this.firstVisibleRow(viewport.top);
    const geometryAnchor = allElements[first]?.nativeElement;
    const anchorRect = geometryAnchor?.getBoundingClientRect();
    this.compensateReadingScroll(currentTop - incomingTop);
    if (
      userScrolled ||
      (this.followMode() === FollowMode.Paused && !provisional && !loading && !this.automaticScrollPaused())
    )
      this.setReadingMode(atLatest ? FollowMode.Following : FollowMode.Reading);
    this.contentGeometry =
      geometryAnchor && anchorRect
        ? {
            entry,
            height: scrollHeight,
            viewportHeight: height,
            scrollTop: top,
            clampedScrollTop: currentTop,
            anchor: geometryAnchor,
            anchorHeight: anchorRect.height,
            bottom: anchorRect.bottom - viewport.top,
            followingBottom: this.followingLatest() && atLatest,
          }
        : undefined;
    if ((this.document.hidden && !leaving) || this.panels.covered()) return bounds;

    const bottomLow = viewportBottomRow(allElements, viewport.bottom);
    const cachedTail = provisional && !userScrolled ? this.visibleScrollAnchor?.resumeAfter : undefined;
    this.viewport = this.measureReadingViewport(rows, first, bottomLow, viewport, anchorRect?.bottom);
    if (cachedTail != null && this.viewport)
      this.viewport.anchor = { ...this.viewport.anchor, resumeAfter: cachedTail };
    if (userScrolled) {
      this.viewingJumpTarget = false;
      this.readingScroll = { scroll, top: currentTop, until: performance.now() + READING_SCROLL_INTENT_MS };
      if (atLatest) this.recordLatest(entry);
      else {
        const anchor = this.visibleScrollAnchor;
        if (atWindowTail && this.viewport && anchor?.visibleThrough != null) {
          // A read acknowledgement can retire the bookmark before calibration finishes.
          this.viewport.anchor = { ...anchor, resumeAfter: anchor.visibleThrough };
          this.recordContinuation(entry, anchor.visibleThrough);
        } else {
          this.resumeAfter = undefined;
          if (anchor && this.rememberReadingPosition()) {
            const { messageId, offset } = anchor;
            this.stageReadingPosition(entry, { messageId, offset });
          }
        }
        const replacement = this.replacement;
        if (replacement) replacement.manual = this.visibleScrollAnchor;
      }
    }
    if (stale) {
      const anchor = this.visibleScrollAnchor;
      if (!anchor || !rendered || !page) return;
      const uncovered = this.conversation.retainUncoveredViewport(rendered.page, anchor);
      // A retained parent resumes its provisional range on return from a thread.
      if (leaving && !this.document.hidden) return;
      if (uncovered) void this.reloadViewport(this.hideMembershipMessages(), anchor);
      else this.restorePosition(anchor);
      return;
    }
    if (loading) return bounds;
    const departing = leaving ? entry : undefined;
    if (viewport.height > 0 && this.canObserveReadProgress(departing))
      this.observeReadProgress(scroll, viewport, first, bottomLow, currentTop, departing);
    else this.cancelReadPause();
    if (leaving) return bounds;

    bounds.measured = true;
    this.updateStickyAvatar(bottomLow, viewport.bottom);
    if (this.selecting()) {
      this.trackSelectionScroll(first, Math.min(bottomLow, rows.length - 1), viewport, fromScrollEvent, {
        previous: previous?.entry === entry ? previous.clampedScrollTop : undefined,
        incoming: incomingTop,
        current: currentTop,
        max: maxTop,
      });
    }
    this.visibleDate.set(rows[first]?.message.createdAt);
    this.updateFloatingDate(first, viewport.top);
    return bounds;
  }

  private updateStickyAvatar(index: number, viewportBottom: number) {
    const row = this.rows()[index];
    const offset =
      this.stickyAvatarsEnabled() && row
        ? stickyAvatarOffset(this.messageElements()[index]?.nativeElement, viewportBottom, row.first)
        : undefined;
    // Retain the hidden avatar so reappearing within the same group reuses its loaded image.
    if (offset != null) this.stickySender.set(row.message.sender);
    this.stickyRow.set(offset != null ? index : undefined);
    this.stickyOffset.set(offset ?? 0);
  }

  private measureReadingViewport(
    rows: ReturnType<ConversationPage['rows']>,
    first: number,
    bottomRow: number,
    viewport: DOMRect,
    firstBottom?: number,
  ): ReadingViewport | undefined {
    const elements = this.messageElements();
    let last = Math.min(bottomRow, rows.length - 1);
    if (last >= first && elements[last].nativeElement.getBoundingClientRect().top >= viewport.bottom) last--;
    while (last >= first && !rows[last].confirmed) last--;
    const visibleThrough = last >= first ? this.readThrough(rows[last])?.id : undefined;
    let anchor = first;
    while (rows[anchor] && !rows[anchor].confirmed) anchor++;
    const confirmed = rows[anchor]?.confirmed;
    const bottom = anchor === first ? firstBottom : elements[anchor]?.nativeElement.getBoundingClientRect().bottom;
    if (!confirmed || bottom == null) return undefined;
    const visible: ViewportAnchor = {
      type: PositionKind.Anchor,
      messageId: confirmed.id,
      offset: bottom - viewport.top,
      visibleThrough,
    };
    if (!isMembershipMessage(rows[anchor].message)) return { anchor: visible };

    // Only the first visible membership row needs a separate fallback when filters change.
    while (rows[anchor] && (!rows[anchor].confirmed || isMembershipMessage(rows[anchor].message))) anchor++;
    const fallback = rows[anchor]?.confirmed;
    if (!fallback) return { anchor: visible };
    return {
      anchor: visible,
      nonMembershipAnchor: {
        type: PositionKind.Anchor,
        messageId: fallback.id,
        offset: elements[anchor].nativeElement.getBoundingClientRect().bottom - viewport.top,
        visibleThrough,
      },
    };
  }

  private rememberReadingPosition() {
    return this.preferences.chatOpenPosition() === ChatOpenPosition.LastReading;
  }

  private noteReadingScroll(event: Event, scroll: HTMLElement) {
    if (this.leaving) return;
    if (event instanceof WheelEvent && event.ctrlKey) return;
    if (
      event instanceof KeyboardEvent &&
      !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
    )
      return;
    if (
      event.type === 'pointerdown' &&
      event.target !== this.contentElement()?.nativeElement &&
      !(event.target instanceof Element && event.target.closest('.os-scrollbar'))
    )
      return;
    const now = performance.now();
    if (this.readingScroll && this.readingScroll.until > now) {
      this.readingScroll.until = now + READING_SCROLL_INTENT_MS;
    } else {
      const top = Math.max(0, scroll.scrollTop);
      this.readingScroll = { scroll, top, until: now + READING_SCROLL_INTENT_MS };
    }
  }

  private compensateReadingScroll(delta: number) {
    if (this.readingScroll && delta) this.readingScroll.top = Math.max(0, this.readingScroll.top + delta);
  }

  private readingScrollMoved(top: number, maxTop: number) {
    const reading = this.readingScroll;
    return (
      reading != null &&
      reading.until > performance.now() &&
      Math.min(maxTop, reading.top) !== Math.min(maxTop, Math.max(0, top))
    );
  }

  private measurePendingReadingScroll(leaving = false, entry = this.entryKey()) {
    // Native scrolling can move before Ionic delivers ionScroll to the page.
    const scroll = this.readingScroll?.scroll;
    if (
      scroll &&
      (leaving ? this.active() : this.isCurrent()) &&
      !this.forwardCovered() &&
      this.readingScrollMoved(scroll.scrollTop, Math.max(0, scroll.scrollHeight - scroll.clientHeight))
    )
      this.measureScroll(scroll, true, leaving, entry);
  }

  private readableMessage(entry: ConversationEntry, message?: MessageResponse): message is MessageResponse {
    return !!message && !message.isDeleted && !message.audioPending && message.id !== entry.threadId;
  }

  private readThrough(row: ReturnType<ConversationPage['rows']>[number]) {
    const group = row.blockedGroup;
    if (!group || group.expanded) return row.confirmed;
    for (let index = group.messages.length - 1; index >= 0; index--) {
      if (!group.messages[index].audioPending) return group.messages[index];
    }
    return undefined;
  }

  private lastReadableId(entry: ConversationEntry) {
    const rows = this.rows();
    for (let index = rows.length - 1; index >= 0; index--) {
      const message = this.readThrough(rows[index]);
      if (this.readableMessage(entry, message)) return message.id;
    }
    return undefined;
  }

  private recordLatest(entry: ConversationEntry) {
    const last = this.lastReadableId(entry);
    const acknowledged = this.chatInfo.lastReadMessageId(entry.chatId, entry.threadId);
    const replacement = this.replacement;
    if (replacement) replacement.manual = { type: PositionKind.Bottom };
    this.viewingJumpTarget = false;
    this.recordContinuation(entry, last != null && (acknowledged == null || acknowledged < last) ? last : undefined);
  }

  private recordContinuation(entry: ConversationEntry, after?: SnowflakeID) {
    this.resumeAfter = after;
    if (this.rememberReadingPosition()) this.stageReadingPosition(entry, after == null ? undefined : { after });
  }

  private stageReadingPosition(entry: ConversationEntry, position: ReadingPosition | undefined) {
    const uid = this.session.user()?.uid;
    if (uid == null) return;
    this.pendingReadingPosition = { uid, entry, position };
    if (this.scrolling.idle()) this.saveReadingPosition();
  }

  protected flushReadingPosition() {
    this.measurePendingReadingScroll(true);
    this.saveReadingPosition();
  }

  private saveReadingPosition() {
    const pending = this.pendingReadingPosition;
    this.pendingReadingPosition = undefined;
    if (
      pending &&
      pending.uid === this.session.user()?.uid &&
      this.rememberReadingPosition() &&
      this.chatInfo.isAccessible(pending.entry.chatId, pending.entry.threadId)
    )
      void this.readingPositions.set(pending.entry, pending.position);
  }

  private updateFloatingDate(first: number, viewportTop: number) {
    const floating = this.floatingDate().nativeElement;
    const floatingTop = viewportTop + floating.offsetTop;
    const floatingBottom = floatingTop + floating.offsetHeight;
    const overlapMargin = 1;
    const dates = this.dateSeparators();
    let dateLow = 0,
      dateHigh = dates.length;
    while (dateLow < dateHigh) {
      const mid = (dateLow + dateHigh) >>> 1;
      if (dates[mid].nativeElement.getBoundingClientRect().bottom < floatingTop - overlapMargin) dateLow = mid + 1;
      else dateHigh = mid;
    }
    const nextDate = dates[dateLow]?.nativeElement.getBoundingClientRect();
    this.dateColliding.set(!!nextDate && nextDate.top <= floatingBottom + overlapMargin);
    const rows = this.rows();
    let dateRow = first;
    while (dateRow > 0 && !rows[dateRow]?.dateBreak) dateRow--;
    this.hiddenDateKey.set(rows[dateRow]?.key);
  }

  private firstVisibleRow(top: number) {
    const allElements = this.messageElements();
    let first = 0,
      last = allElements.length - 1;
    while (first < last) {
      const middle = (first + last) >>> 1;
      if (allElements[middle].nativeElement.getBoundingClientRect().bottom <= top) first = middle + 1;
      else last = middle;
    }
    return first;
  }

  private canObserveReadProgress(departing?: ConversationEntry) {
    // The router may already point at the next chat while the old rows are still visible.
    return (
      this.entered &&
      this.viewportConfirmed() &&
      !this.leaving &&
      (departing
        ? this.active() && this.chatInfo.isAccessible(departing.chatId, departing.threadId)
        : this.isCurrent() && this.accessible()) &&
      !this.position() &&
      !this.pendingNavigation() &&
      !this.viewingJumpTarget &&
      this.rowsRendered() &&
      !!this.conversation.page() &&
      !this.conversation.provisional() &&
      !this.conversation.loading() &&
      !(this.entryBoundary() instanceof Promise) &&
      isAppForeground(this.document) &&
      !this.messagesCovered()
    );
  }

  private observeReadProgress(
    scroll: HTMLElement,
    viewport: DOMRect,
    first: number,
    bottomRow: number,
    top: number,
    departing?: ConversationEntry,
  ) {
    const uid = this.session.user()?.uid;
    if (uid == null) return;
    const entry = departing ?? this.entryKey();
    const acknowledged = this.observeAcknowledgedRead(entry);
    const rows = this.rows();
    const elements = this.messageElements();
    let end = Math.min(bottomRow + 1, rows.length);
    if (end > first && elements[end - 1].nativeElement.getBoundingClientRect().top >= viewport.bottom) end--;
    if (first < end && elements[first].nativeElement.getBoundingClientRect().bottom <= viewport.top) first = end;

    let visible: MessageResponse | undefined;
    let visibleIndex = end - 1;
    for (let index = end - 1; index >= first; index--) {
      const message = this.readThrough(rows[index]);
      if (!this.readableMessage(entry, message)) continue;
      const rect = elements[index].nativeElement.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > viewport.top && rect.bottom <= viewport.bottom) {
        visible = message;
        visibleIndex = index;
        break;
      }
    }

    const previous = this.readViewport;
    // Compare visible rows even when the viewport did not move, such as after async media layout.
    const through = visible?.id;
    if (
      !previous ||
      previous.top !== top ||
      previous.through !== through ||
      previous.end - previous.first !== end - first
    ) {
      this.cancelReadPause();
    } else if (previous.rows !== rows || previous.first !== first) {
      for (let index = first; index < end; index++) {
        if (rows[index].key === previous.rows[previous.first + index - first].key) continue;
        this.cancelReadPause();
        break;
      }
    }
    if (
      previous?.rows !== rows ||
      previous.first !== first ||
      previous.end !== end ||
      previous.top !== top ||
      previous.through !== through
    )
      this.readViewport = { rows, first, end, top, through };

    if (visible) {
      const id = visible.id;
      if (this.returnMessageIds().some((target) => target <= id))
        this.returnMessageIds.update((ids) => ids.filter((target) => target > id));
      const pending = this.pendingRead();
      const submitted = this.submittedRead();
      const advanced =
        (acknowledged == null || id > acknowledged) &&
        (!submitted || submitted.entry !== entry || submitted.uid !== uid || id > submitted.message.id) &&
        (!pending || pending.entry !== entry || pending.uid !== uid || id > pending.message.id);
      if (advanced) {
        // Rows between the first visible row and the last visible end also end in the viewport.
        for (let index = first; index <= visibleIndex; index++) {
          const message = this.readThrough(rows[index]);
          if (!this.readableMessage(entry, message)) continue;
          if ((submitted && message.id <= submitted.message.id) || (acknowledged != null && message.id <= acknowledged))
            continue;
          const group = rows[index].blockedGroup;
          if (group && !group.expanded) {
            for (const item of group.messages) {
              if (this.readableMessage(entry, item)) this.readTargets.observe(item);
            }
          } else this.readTargets.observe(message);
        }
        this.pendingRead.set({ entry, uid, message: visible });
      }
      // Capture the window now, even if a jump replaces it before the next render.
      const coverage = advanced && !departing ? this.localRead() : undefined;
      if (this.pendingRead() && this.conversation.atLatest() && visible.id === this.lastReadableId(entry)) {
        if (
          this.followingLatest() &&
          this.atBottom() &&
          this.resumeAfter !== id &&
          (acknowledged == null || id > acknowledged)
        )
          this.recordContinuation(entry, id);
        this.flushReadProgress();
        return;
      }
      if (coverage && this.unreadCount() >= MAX_UNREAD) {
        // Count only new rows since the last write attempt, even if its response is late or failed.
        const { ids } = coverage;
        const start = Math.max(countThrough(ids, acknowledged), countThrough(ids, this.lastReadAttemptId));
        if (countThrough(ids, id) - start >= CAPPED_READ_INTERVAL) {
          this.flushReadProgress();
          return;
        }
      }
    }
    if (!departing && this.pendingRead() && this.readPause == null) {
      const pause = setTimeout(() => {
        // A native scroll or resize can precede its delivered event.
        if (this.readPause !== pause) return;
        const bounds = scroll.getBoundingClientRect();
        const elements = this.messageElements();
        if (!this.canObserveReadProgress() || bounds.height <= 0) {
          this.cancelReadPause();
          return;
        }
        const top = Math.max(0, Math.min(scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight));
        this.observeReadProgress(
          scroll,
          bounds,
          this.firstVisibleRow(bounds.top),
          viewportBottomRow(elements, bounds.bottom),
          top,
        );
        if (this.readPause === pause) this.flushReadProgress();
      }, READ_PAUSE_MS);
      this.readPause = pause;
    }
  }

  private observeAcknowledgedRead(entry = this.entryKey()) {
    const cursor = this.chatInfo.lastReadMessageId(entry.chatId, entry.threadId);
    if (this.resumeAfter != null && cursor != null && this.rememberReadingPosition()) {
      this.resumeAfter = this.readingPositions.acknowledge(entry, this.resumeAfter, cursor);
      if (this.resumeAfter == null && this.pendingReadingPosition?.entry === entry)
        this.stageReadingPosition(entry, undefined);
    }
    if (this.acknowledgedReadId != null && (cursor == null || cursor < this.acknowledgedReadId))
      this.resetReadProgress();
    this.acknowledgedReadId = cursor;
    return cursor;
  }

  private cancelReadPause() {
    clearTimeout(this.readPause);
    this.readPause = undefined;
  }

  private recallReadProgress(ids: ReadonlySet<SnowflakeID>) {
    const pending = this.pendingRead();
    if (!pending && !this.submittedRead()) return;
    if (!this.chatInfo.unreadSync.isFresh(this.entryKey())) this.calibratingRecall.set(true);
    this.localRead.update((coverage) => coverage && excludeRecalled(coverage, ids));
    if (!pending) return;
    const message = this.readTargets.recall(ids);
    if (ids.has(pending.message.id)) this.pendingRead.set(message && { ...pending, message });
  }

  private invalidateReadCoverage() {
    this.calibratingRecall.set(false);
    this.localRead.set(undefined);
    this.readTargets.clear();
  }

  private resetReadProgress() {
    this.cancelReadPause();
    this.invalidateReadCoverage();
    this.pendingRead.set(undefined);
    this.submittedRead.set(undefined);
    this.acknowledgedReadId = undefined;
    this.lastReadAttemptId = undefined;
    this.readViewport = undefined;
  }

  protected flushReadProgress() {
    this.cancelReadPause();
    this.readViewport = undefined;
    const pending = this.pendingRead();
    this.readTargets.clear();
    this.pendingRead.set(undefined);
    if (!pending || pending.uid !== this.session.user()?.uid) return;
    const { chatId, threadId } = pending.entry;
    const { message } = pending;
    const acknowledged = this.chatInfo.lastReadMessageId(chatId, threadId);
    if (
      !this.chatInfo.isAccessible(chatId, threadId) ||
      (acknowledged != null && message.id <= acknowledged) ||
      (isMembershipMessage(message) &&
        !threadId &&
        (!this.preferences.showMembershipMessages() || this.chatInfo.membershipPolicy(chatId)?.canView === false))
    )
      return;
    this.lastReadAttemptId = message.id;
    this.submittedRead.set(pending);
    const clearSubmitted = () => {
      if (this.submittedRead() === pending) this.submittedRead.set(undefined);
    };
    void (
      threadId ? this.chatInfo.markThreadRead(chatId, threadId, message.id) : this.chatInfo.markRead(chatId, message.id)
    ).then(() => {
      const cursor = this.chatInfo.lastReadMessageId(chatId, threadId);
      if (cursor != null && cursor >= message.id) clearSubmitted();
    }, clearSubmitted);
  }

  private trackSelectionScroll(
    first: number,
    last: number,
    viewport: DOMRect,
    fromScrollEvent: boolean,
    top: { previous?: number; incoming: number; current: number; max: number },
  ) {
    if (this.selectionScroll && !fromScrollEvent) this.selectionScroll.top += top.current - top.incoming;
    // Ionic emits scroll after a layout read, which can already have measured the new position.
    const previousTop = this.selectionScroll?.top ?? top.previous;
    const scrollDirection =
      fromScrollEvent && !this.pendingNavigation() && previousTop != null && top.incoming !== previousTop
        ? top.incoming > previousTop
          ? PageDirection.Newer
          : PageDirection.Older
        : undefined;
    const reachedEdge = scrollDirection === PageDirection.Newer ? top.max - top.incoming < 1 : top.incoming < 1;
    const edges = this.visibleSelectionEdges(first, last, viewport);
    const direction = this.selectionDirection();
    if (scrollDirection != null && direction !== scrollDirection) {
      this.selectionDirection.set(
        selectionDirectionAfterScroll(
          direction,
          scrollDirection,
          edges,
          this.selectionScroll?.edges ?? this.selectionEdges(),
          reachedEdge,
          (side, edge) => !!this.selectionInterval(side, edge),
        ),
      );
    }
    this.selectionEdges.set(edges);
    if (fromScrollEvent && this.scrolling.moving())
      this.selectionScroll = { top: top.current, edges: this.selectionEdges() };
  }

  private visibleSelectionEdges(first: number, last: number, viewport: DOMRect): SelectionEdges {
    const rows = this.rows();
    const elements = this.messageElements();
    let oldest: SnowflakeID | undefined;
    let newest: SnowflakeID | undefined;
    for (let index = first; index <= last; index++) {
      const row = rows[index];
      if (row.blockedGroup && !row.blockedGroup.expanded) continue;
      const message = forwardSourceMessage(row.outgoing ?? row.confirmed!);
      if (!message || !canSelect(message)) continue;
      const rect = elements[index].nativeElement.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      if (oldest == null || message.id < oldest) oldest = message.id;
      if (newest == null || message.id > newest) newest = message.id;
    }
    return { [PageDirection.Older]: oldest, [PageDirection.Newer]: newest };
  }

  protected onScrollStart() {
    this.cancelReadPause();
    this.scrolling.scrollStart();
    const geometry = this.contentGeometry;
    if (this.selecting() && geometry?.entry === this.entryKey())
      this.selectionScroll = { top: geometry.clampedScrollTop, edges: this.selectionEdges() };
  }

  protected async onScrollEnd() {
    const entry = this.entryKey();
    const task = this.positioningTask();
    this.selectionScroll = undefined;
    this.scrolling.scrollEnd();
    await this.scrolling.wait();
    if (!this.scrolling.idle() || task !== this.positioningTask() || !this.isCurrent(entry)) return;
    this.measurePendingReadingScroll();
    this.readingScroll = undefined;
    this.saveReadingPosition();
    if (this.conversation.provisional() && !this.positioningTask() && this.replacement?.manual)
      void this.goTo({ type: ConversationTargetKind.Resume });
  }

  protected async onScroll() {
    this.cancelReadPause();
    const entry = this.entryKey();
    const task = this.positioningTask();
    const provisional = this.conversation.provisional();
    const bounds = await this.trackScroll(true);
    if (
      !bounds ||
      !this.isCurrent(entry) ||
      task !== this.positioningTask() ||
      !this.entered ||
      this.position() ||
      this.forwardCovered()
    )
      return;
    if (!this.viewportConfirmed() || provisional || this.conversation.provisional()) return;
    const { height, above, below } = bounds;
    const threshold = height * 1.5;
    const older = this.conversation.canLoad(PageDirection.Older) && above < threshold;
    const newer = this.conversation.canLoad(PageDirection.Newer) && below < threshold;
    if (older && (!newer || above < below)) void this.loadPage(PageDirection.Older);
    else if (newer) void this.loadPage(PageDirection.Newer);
  }

  protected retryNewer() {
    const retry = this.retryAction;
    if (!retry || typeof retry === 'function') return this.loadPage(PageDirection.Newer);
    if (this.isCurrent() && this.conversation.canLoad(PageDirection.Newer))
      return this.loadForPosition(new PositioningTask(retry.target), retry.position);
    return;
  }

  protected async loadPage(direction: PageDirection) {
    if (!this.conversation.canLoad(direction) || !this.isCurrent()) return;
    // A regular page request replaces the previous page error and its retry action.
    if (typeof this.retryAction !== 'function') this.retryAction = undefined;
    if (direction === PageDirection.Newer) {
      await this.conversation.load(direction);
      return;
    }

    const entry = this.entryKey();
    const task = this.positioningTask();
    const scroll = await this.content()?.getScrollElement();
    if (!this.isCurrent(entry) || task !== this.positioningTask()) return;
    await this.conversation.load(direction, async () => {
      if (!scroll) return;
      await this.scrolling.wait();
      if (!this.isCurrent(entry) || task !== this.positioningTask()) return;
      const top = scroll.getBoundingClientRect().top;
      const index = this.messageElements().findIndex(
        ({ nativeElement }) => nativeElement.getBoundingClientRect().bottom > top,
      );
      const element = this.messageElements()[index]?.nativeElement;
      const messageId = this.messages()[index]?.message().id;
      if (element && messageId && !this.pendingNavigation() && !this.position())
        this.adjustLayout({
          type: PositionKind.Anchor,
          messageId,
          // Prepending can remove this message's author header; preserve the content below it.
          offset: element.getBoundingClientRect().bottom - top,
        });
    });
  }

  protected updateDraft(text: string) {
    (this.editing() ? this.editText : this.draft).set(text);
    const urls = draftLinkUrls(text);
    const choices = this.editing() ? this.editLinks : this.draftLinks;
    choices.update((items) => items.filter((item) => urls.includes(item.url)));
    if (!urls.length) this.linkPreviewOpen.set(false);
  }

  protected saveDraft({ chatId, threadId } = { chatId: this.id(), threadId: this.threadId() }) {
    if (this.active() && this.session.user())
      this.drafts.save(
        chatId,
        threadId,
        this.draft(),
        this.replyTo()?.id ?? this.savedReplyId(),
        this.draftLinks(),
        this.draftMentions(),
      );
  }

  protected cancelReply() {
    this.stopReplyLookup();
    this.replyNeedsRefresh = false;
    this.replyTo.set(undefined);
    this.savedReplyId.set(undefined);
    this.savedReplyDeleted.set(false);
  }

  private markReplyDeleted() {
    this.replyNeedsRefresh = false;
    const reply = this.replyTo();
    if (!reply) this.savedReplyDeleted.set(true);
    else if (!reply.isDeleted) this.replyTo.set(redactDeletedMessage(reply));
  }

  private refreshReplyFromWindow(page: MessageRange) {
    const reply = this.replyTo();
    const messageId = reply?.id ?? this.savedReplyId();
    if (messageId == null || reply?.isDeleted || this.savedReplyDeleted()) return;
    const message = page.messages.find(({ id }) => id === messageId);
    if (message) {
      this.stopReplyLookup();
      this.replyNeedsRefresh = false;
      this.replyTo.set(message);
      return;
    }
    const first = page.messages[0]?.id;
    const last = page.messages.at(-1)?.id;
    const coversReply =
      (!page.olderCursor || (first != null && first <= messageId)) &&
      (!page.newerCursor || (last != null && messageId <= last));
    if (coversReply) {
      this.stopReplyLookup();
      this.markReplyDeleted();
    } else if (this.replyLookupGeneration !== this.messageSync.connectionGeneration) {
      this.stopReplyLookup();
      void this.restoreReply(messageId);
    }
  }

  private stopReplyLookup() {
    this.replyLookup?.next();
    this.replyLookup = undefined;
    this.replyLookupGeneration = undefined;
  }

  private async restoreReply(messageId = this.replyTo()?.id ?? this.savedReplyId()) {
    if (messageId == null || this.replyTo()?.isDeleted || this.savedReplyDeleted()) {
      this.replyNeedsRefresh = false;
      return;
    }
    const entry = this.entryKey();
    if (this.replyLookup || !this.active() || !this.accessible()) return;
    const lookup = (this.replyLookup = new Subject<void>());
    this.replyLookupGeneration = this.messageSync.connectionGeneration;
    this.replyNeedsRefresh = true;
    const isRestoring = () => this.replyLookup === lookup && this.isCurrent(entry);
    try {
      const message = await firstValueFrom(
        this.readMessage(entry, messageId).pipe(takeUntil(lookup), takeUntilDestroyed(this.destroyRef)),
      );
      if (isRestoring()) {
        const result =
          this.savedReplyDeleted() || this.replyTo()?.isDeleted
            ? redactDeletedMessage(message)
            : this.realtime.redactKnownRecalls(message);
        this.replyTo.set(result);
        this.replyNeedsRefresh = false;
      }
    } catch (error) {
      if (isRestoring() && error instanceof RpcError && error.code === RpcErrorCode.NotFound) this.markReplyDeleted();
    } finally {
      if (this.replyLookup === lookup) {
        this.replyLookup = undefined;
        if (this.replyNeedsRefresh) this.replyLookupGeneration = undefined;
      }
    }
  }

  protected async sendMessage(composition: Composition = { messageType: MessageType.text, attachmentIds: [] }) {
    if (this.groupChatWriteDisabled() || this.speakingRestriction()) return;
    const target = this.editTarget();
    if (
      composition.messageType === MessageType.text &&
      (this.draftUrls().length || this.initialEditLinks().length || this.editing()?.metadata?.linkPreviews.length)
    ) {
      const choices = [...this.linkPreviewChoices()];
      if (target) {
        for (const url of this.draftUrls()) {
          if (
            !choices.some((choice) => choice.url === url) &&
            this.initialEditLinks().some(
              (preview) => preview.url === url && preview.status === LinkPreviewInputStatus.disabled,
            )
          )
            choices.push({ url, status: LinkPreviewInputStatus.enabled });
        }
      }
      const previews = this.linkPreviewPanel()?.snapshot() ?? [];
      composition = {
        ...composition,
        metadata: choices.length || target ? { linkPreviews: choices } : undefined,
        previewMetadata: { linkPreviews: previews },
      };
    }
    const text = (target ? this.editText() : this.draft()).trim();
    const wasActive = this.editing()?.metadata?.mentionsEveryone === true;
    if ((wasActive || this.allMentionEnabled()) && composition.messageType === MessageType.text) {
      const active = allMentionOffsets(text).size > 0;
      if (active || wasActive) {
        composition = {
          ...composition,
          previewMetadata: { linkPreviews: composition.previewMetadata?.linkPreviews ?? [], mentionsEveryone: active },
        };
      }
    }
    if (target && 'delivery' in target && this.editingPendingCreate()) {
      // A create may have been acknowledged with server attachments while its caption editor was open.
      const confirmed = target.confirmed();
      if (confirmed)
        composition = { ...composition, attachmentIds: confirmed.attachments.map((attachment) => attachment.id) };
    }
    if (!text && !composition.attachmentIds.length && !composition.uploads?.length && !composition.sticker) return;
    if (target) {
      const item =
        'delivery' in target
          ? this.outbox.edit(target, text, composition)
          : this.outbox.enqueueEdit(target, this.threadId(), text, composition);
      this.cancelEdit();
      return item.operation;
    }
    const item = this.outbox.enqueue(
      this.id(),
      this.threadId(),
      text,
      composition,
      this.replyTo(),
      this.replyTo()?.id ?? this.savedReplyId(),
      this.savedReplyDeleted(),
    );
    if (composition.messageType === MessageType.text) {
      this.draft.set('');
      this.draftMentions.set(new Map());
      this.draftLinks.set([]);
      this.linkPreviewOpen.set(false);
      this.drafts.clear(this.id(), this.threadId());
    }
    this.cancelReply();
    void this.goTo({ type: ConversationTargetKind.Latest });
    return item.operation;
  }

  private loadChatInfo() {
    const id = this.id();
    return this.chatInfo.get(id)?.kind === GroupKind.dm ? this.chatInfo.ensure(id) : this.chatInfo.ensureDetails(id);
  }

  private async refreshConversationMetadata() {
    await Promise.all([
      this.loadChatInfo(),
      this.loadThreadRoot(),
      this.threadId() ? this.loadSubscription() : this.chatInfo.getReadState(this.id()),
    ]);
  }

  protected async loadSubscription() {
    const threadId = this.threadId();
    if (!threadId || this.threadLoading()) return;
    const entry = this.entryKey();
    const version = ++this.subscriptionVersion;
    this.threadLoading.set(true);
    this.threadError.set(undefined);
    try {
      await this.chatInfo.loadSubscription(this.id(), threadId);
    } catch {
      if (this.isCurrent(entry) && version === this.subscriptionVersion) this.threadError.set(ThreadError.Load);
    } finally {
      if (this.isCurrent(entry) && version === this.subscriptionVersion) this.threadLoading.set(false);
    }
  }

  protected async updateThread() {
    const threadId = this.threadId();
    const action = this.threadAction();
    if (!threadId || !action || this.threadUpdating()) return;
    const entry = this.entryKey();
    this.threadUpdating.set(true);
    this.threadError.set(undefined);
    try {
      let status = this.subscription();
      if (!status) {
        // The tap landed before the status arrived; wait for the shared read instead of acting blind.
        try {
          await this.chatInfo.loadSubscription(this.id(), threadId);
        } catch {
          if (this.isCurrent(entry)) this.threadError.set(ThreadError.Load);
          return;
        }
        if (!this.isCurrent(entry)) return;
        status = this.subscription();
        if (!status) return;
      }
      const archived = status.subscribed && status.archived;
      if (action.kind === ThreadActionKind.Subscribe && !status.subscribed) {
        await this.chatInfo.subscribeThread(this.id(), threadId);
      } else if (action.kind === ThreadActionKind.Archive && status.subscribed && !archived) {
        await this.chatInfo.setThreadArchived(this.id(), threadId, true);
      } else if (action.kind === ThreadActionKind.Unarchive && archived) {
        await this.chatInfo.setThreadArchived(this.id(), threadId, false);
      }
    } catch {
      if (this.isCurrent(entry)) this.threadError.set(ThreadError.Update);
    } finally {
      if (this.isCurrent(entry)) this.threadUpdating.set(false);
    }
  }

  protected openThread(rootId: SnowflakeID) {
    void this.router.navigate(['/chats/chat', decodeId(this.id()), 'thread', decodeId(rootId)]);
  }

  protected startReply(message: MessageResponse) {
    if (!this.canSendMessage()) return;
    this.stopReplyLookup();
    this.replyNeedsRefresh = false;
    this.replyTo.set(this.realtime.redactKnownRecalls(message));
    this.savedReplyId.set(undefined);
    this.savedReplyDeleted.set(false);
    if (!this.pendingNavigation() && this.followingLatest() && this.atBottom())
      this.adjustLayout({ type: PositionKind.Follow });
    void this.composer()?.setFocus();
  }
}
