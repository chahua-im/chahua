import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  afterRenderEffect,
  ChangeDetectorRef,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  input,
  untracked,
  viewChild,
  viewChildren,
  type OnDestroy,
  type Signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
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
import { chevronDown, chevronUpOutline, closeCircleOutline, listOutline } from 'ionicons/icons';
import { GroupKind, ServerWsMessageType, type ServerWsMessage, type StickerSummary } from '../../../generated/models';
import { Connection, ResyncReason } from '../../api/connection';
import { connectionStatus } from '../../api/connection-status';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import { ChatMute } from '../../chats/chat-mute/chat-mute';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { ContextPress } from '../../ui/context-press';
import { DraftLinkPreviews } from '../../messages/draft-link-previews';
import { ForwardPicker } from '../../messages/forward-picker/forward-picker';
import { ForwardedLabel } from '../../messages/forwarded-label';
import { MessageActions } from '../../messages/message-actions';
import { isMessageChange, recalledMessageIds } from '../../messages/message-change';
import { MessageComposer } from '../../messages/message-composer/message-composer';
import { MessageDatePipe } from '../../messages/message-date.pipe';
import { MessageLinkPreviews } from '../../messages/message-link-previews';
import { MessageMenu } from '../../messages/message-menu/message-menu';
import { MessageOutbox } from '../../messages/message-outbox';
import { MessagePreview } from '../../messages/message-preview/message-preview';
import { MessageSync, requiresMessagePurge } from '../../messages/message-sync';
import { Message } from '../../messages/message/message';
import { VoiceBar } from '../../messages/voice-player/voice-bar';
import { VoicePlayback } from '../../messages/voice-player/voice-playback';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { profileRoute } from '../../navigation/profile-route';
import { GroupPresenceDisplay, UserPresenceDisplay } from '../../presence/presence-display';
import { DiagnosticsActions } from '../../pwa/diagnostics-actions';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { SessionStore } from '../../session/session-store';
import { Preferences } from '../../settings/preferences';
import { LoadError } from '../../ui/load-error/load-error';
import { ParentChatIcon } from '../../ui/parent-chat-icon';
import { ConversationNavigation, ConversationTargetKind, parseMessageId } from '../conversation-navigation';
import { ConversationError, ConversationStore, PageDirection } from '../conversation-store';
import { ConversationViewportHeader } from '../conversation-viewport-header';
import { ConversationAttention } from './attention';
import { ConversationEditor } from './editor';
import { GroupStatus } from './group-status';
import { ConversationHeader } from './header';
import { ConversationHistory } from './history';
import { ConversationPins } from './pins';
import { ConversationPosition, NavigationOrigin, PositionKind } from './position';
import { ConversationReads } from './reads';
import { ConversationScope } from './scope';
import { ConversationScroll } from './scroll';
import { ConversationThread, ThreadError } from './thread';
import { ConversationTimeline } from './timeline';
import { type ConversationView } from './view';
import { MessageListSkeleton } from './message-list-skeleton';
import { MessageSelection } from './message-selection';
import { PeerReadReceipts } from './peer-read-receipts';
import { SelectionRangeButton } from './selection-range-button';

@Component({
  selector: 'app-conversation',
  templateUrl: './conversation.page.html',
  styleUrls: ['../conversation-header.scss', './conversation.page.scss', './group-status.scss'],
  providers: [ConversationStore, MessageActions],
  host: {
    '[class.details-open]': 'header.sidebarOpen() || header.stickerSidebarOpen()',
    '(dragover)': 'composer()?.dragover($event)',
    '(drop)': 'composer()?.drop($event)',
    '(document:visibilitychange)': 'visibilityChanged()',
    '(window:focus)': 'scroll.windowActivityChanged()',
    '(window:blur)': 'scroll.windowActivityChanged()',
    '(window:pagehide)': 'editor.saveDraft(); scroll.flushReadingPosition(); reads.flushReadProgress()',
  },
  imports: [
    ConversationViewportHeader,
    ForwardPicker,
    ForwardedLabel,
    ContextPress,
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
    ParentChatIcon,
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
  readonly id = input.required<SnowflakeID, string>({ transform: encodeId });
  readonly threadId = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: (id) => (id ? encodeId(id) : undefined),
  });
  readonly reply = input<SnowflakeID | undefined, string | undefined>(undefined, {
    transform: parseMessageId,
  });

  protected readonly panels = inject(PanelNavigation);
  protected readonly session = inject(SessionStore);
  protected readonly preferences = inject(Preferences);
  protected readonly conversation = inject(ConversationStore);
  private readonly messageSync = inject(MessageSync);
  private readonly chatInfo = inject(ChatStore);
  private readonly router = inject(Router);
  protected readonly outbox = inject(MessageOutbox);
  private readonly changeDetector = inject(ChangeDetectorRef);
  protected readonly realtime = inject(Connection);
  private readonly navigation = inject(ConversationNavigation);
  private readonly document = inject(DOCUMENT);
  protected readonly blocks = inject(BlockedGroupMessages);
  private readonly nav = inject(NavController);
  private readonly outlet = inject(IonRouterOutlet, { optional: true });
  private readonly playback = inject(VoicePlayback);

  private readonly toolbar = viewChild('toolbar', { read: ElementRef }) as Signal<ElementRef<HTMLElement> | undefined>;
  private readonly toolbarActions = viewChild('toolbarActions', { read: ElementRef }) as Signal<
    ElementRef<HTMLElement> | undefined
  >;
  private readonly actionsMenu = viewChild.required<IonPopover>('actionsMenu');
  private readonly titleText = viewChild<ElementRef<HTMLElement>>('titleText');
  private readonly muteMenu = viewChild.required(ChatMute);
  private readonly muteError = viewChild.required<IonToast>('muteError');
  private readonly composerFooter = viewChild.required('composerFooter', { read: ElementRef<HTMLElement> });
  private readonly content = viewChild(IonContent);
  private readonly contentElement = viewChild(IonContent, { read: ElementRef<HTMLElement> });
  private readonly messageContent = viewChild.required<ElementRef<HTMLElement>>('messageContent');
  protected readonly composer = viewChild(MessageComposer);
  private readonly unreadSeparator = viewChild<ElementRef<HTMLElement>>('unreadSeparator');
  protected readonly menu = viewChild(MessageMenu);
  private readonly messages = viewChildren(Message);
  private readonly messageElements = viewChildren(Message, { read: ElementRef<HTMLElement> });
  private readonly floatingDate = viewChild.required<ElementRef<HTMLElement>>('floatingDate');
  private readonly statusCapsules = viewChild<ElementRef<HTMLElement>>('statusCapsules');
  private readonly dateSeparators = viewChildren<ElementRef<HTMLElement>>('dateSeparator');
  protected readonly linkPreviewPanel = viewChild(DraftLinkPreviews);

  private readonly forwardCovered = computed(
    () =>
      this.selection.forwardSources().length > 0 ||
      this.thread.topicForwardOpen() ||
      this.menu()?.forwardOpen() === true,
  );
  private readonly readingCovered = computed(() => this.panels.covered() || this.forwardCovered());

  private readonly view: ConversationView = {
    toolbar: this.toolbar,
    toolbarActions: this.toolbarActions,
    actionsMenu: this.actionsMenu,
    titleText: this.titleText,
    muteMenu: this.muteMenu,
    muteError: this.muteError,
    composerFooter: this.composerFooter,
    content: this.content,
    contentElement: this.contentElement,
    messageContent: this.messageContent,
    composer: this.composer,
    unreadSeparator: this.unreadSeparator,
    messages: this.messages,
    messageElements: this.messageElements,
    floatingDate: this.floatingDate,
    dateSeparators: this.dateSeparators,
    linkPreviewPanel: this.linkPreviewPanel,
    forwardCovered: this.forwardCovered,
    readingCovered: this.readingCovered,
  };

  protected readonly scope = new ConversationScope(this.id, this.threadId, this.reply);
  protected readonly timeline = new ConversationTimeline(this.view, this.scope);
  protected readonly positioning = new ConversationPosition(this.view, this.scope, this.timeline);
  protected readonly thread = new ConversationThread(this.scope);
  protected readonly receipts = new PeerReadReceipts(this.scope);
  protected readonly selection: MessageSelection = new MessageSelection(
    this.view,
    this.scope,
    this.timeline,
    this.positioning,
    () => this.scroll.trackScroll(),
  );
  protected readonly header = new ConversationHeader(this.view, this.scope, this.thread, this.selection);
  protected readonly editor = new ConversationEditor(
    this.view,
    this.scope,
    this.timeline,
    this.positioning,
    this.thread,
    this.selection,
    (target) => void this.history.goTo(target),
  );
  protected readonly reads = new ConversationReads(this.view, this.scope, this.timeline, this.positioning);
  protected readonly scroll = new ConversationScroll(
    this.view,
    this.scope,
    this.timeline,
    this.positioning,
    this.selection,
    this.reads,
    (hide, anchor) => void this.history.reloadViewport(hide, anchor),
  );
  protected readonly attention = new ConversationAttention(
    this.view,
    this.scope,
    this.timeline,
    this.positioning,
    (target, startedAt) => this.history.goTo(target, false, undefined, startedAt),
  );
  protected readonly history: ConversationHistory = new ConversationHistory(
    this.view,
    this.scope,
    this.timeline,
    this.positioning,
    this.selection,
    this.editor,
    this.reads,
    this.scroll,
    this.attention,
  );
  protected readonly pinBar = new ConversationPins(this.scope, this.positioning, this.history);

  protected readonly groupStatus = new GroupStatus(
    this.scope,
    this.positioning.scrolling.idle,
    () =>
      this.readingCovered() ||
      !!this.menu()?.showing() ||
      this.selection.selecting() ||
      !!this.positioning.explicitNavigation(),
  );
  protected readonly profileRoute = profileRoute;
  readonly detailsContext = computed(() => ({
    chatId: this.id(),
    threadId: this.threadId(),
    threadRoot: this.thread.threadRoot(),
    rootStatus: this.thread.rootStatus(),
    retryRoot: () => this.thread.loadThreadRoot(),
    forwardTopic: this.thread.canForwardTopic() ? () => this.thread.openTopicForward() : undefined,
  }));

  protected readonly NavigationOrigin = NavigationOrigin;
  protected readonly PageDirection = PageDirection;
  protected readonly ConversationTargetKind = ConversationTargetKind;
  protected readonly ConversationError = ConversationError;
  protected readonly ThreadError = ThreadError;
  protected readonly connectionStatus = connectionStatus(
    () =>
      this.scope.active() &&
      this.scope.accessible() &&
      (this.messageSync.replayingChat() === this.id() || this.conversation.recovering())
        ? this.scope.entryKey()
        : undefined,
    'connection.syncingMessages',
  );

  constructor() {
    afterRenderEffect((onCleanup) => {
      const capsules = this.statusCapsules()?.nativeElement;
      const content = this.contentElement()?.nativeElement;
      if (!capsules || !content) return;
      const resize = new ResizeObserver(([entry]) => {
        content.style.setProperty('--status-capsules-width', `${entry.contentRect.width}px`);
      });
      resize.observe(capsules);
      onCleanup(() => {
        resize.disconnect();
        content.style.removeProperty('--status-capsules-width');
      });
    });
    this.conversation.replacedWindows$.pipe(takeUntilDestroyed()).subscribe(({ page, recovery }) => {
      if (!this.scope.isCurrent()) return;
      if (this.positioning.visibleScrollAnchor) this.positioning.restorePosition(this.positioning.visibleScrollAnchor);
      else this.positioning.awaitViewport();
      if (recovery) {
        this.editor.reconcileWindow(page);
        this.selection.reconcileWindow(page);
      }
    });
    this.messageSync.resets$.pipe(takeUntilDestroyed()).subscribe(({ chatId, reason }) => {
      if (chatId !== this.id()) return;
      this.thread.invalidateRootRead();
      this.editor.invalidateReplyLookup();
      if (requiresMessagePurge(reason)) {
        this.clearMessagePreviews();
        if (this.scope.isCurrent()) void this.thread.loadThreadRoot();
      } else this.reads.invalidateReadCoverage();
    });
    effect((onCleanup) => {
      const id = this.id();
      const threadId = this.threadId();
      untracked(() => this.activate(id, threadId));
      const entry = untracked(this.scope.entryKey);
      onCleanup(() =>
        untracked(() => {
          this.scroll.measurePendingReadingScroll(true, entry);
          this.editor.saveDraft({ chatId: id, threadId });
          this.reads.flushReadProgress();
          void this.attention.leaveReactionSession(entry);
        }),
      );
    });
    // Register after activation so route targets and data always use the new entry.
    this.history.bindNavigation();
    this.thread.watchSubscription();
    this.groupStatus.watchPins(this.pinBar);
    this.scope.watchReadStates();
    this.timeline.bindOutbox();

    this.chatInfo.changes$.pipe(takeUntilDestroyed()).subscribe(({ kind, chatId, threadId, readThrough, rewound }) => {
      if (chatId !== this.id()) return;
      if (kind === ChatChangeKind.MessagePurge && this.scope.isCurrent()) void this.pinBar.loadPins();
      if (threadId == null || threadId === this.threadId()) {
        if (kind === ChatChangeKind.Removed) this.clearMessagePreviews();
        if (kind === ChatChangeKind.Restored && this.scope.isCurrent()) {
          void this.thread.loadThreadRoot();
          this.history.restoreConversation();
        }
      }
      if ((threadId ?? undefined) !== this.threadId()) return;
      if (kind === ChatChangeKind.Read) {
        this.reads.acknowledged(rewound);
        if (readThrough != null) this.attention.dismissReadThrough(readThrough);
        return;
      }
      if (kind !== ChatChangeKind.Attention) return;
      this.attention.mentionsChanged();
    });
    this.realtime.messages$.pipe(takeUntilDestroyed()).subscribe((message) => {
      if (!this.scope.isCurrent() || !this.conversation.accepts(message)) return;
      this.reads.arrived(message);
      const follow = this.positioning.shouldFollowArrival();
      if (!this.messageSync.active()) this.conversation.receive(message);
      if (follow) this.positioning.adjustLayout({ type: PositionKind.Follow });
    });
    this.realtime.events$.pipe(takeUntilDestroyed()).subscribe((event) => this.onEvent(event));
    this.realtime.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => this.resync(reason));
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (
        event instanceof NavigationEnd &&
        !this.scope.active() &&
        this.conversation.page() &&
        !this.coveredByPage() &&
        !this.navigation.isOpen(this.id(), this.threadId())
      ) {
        this.leave();
        this.changeDetector.detectChanges();
      }
    });
  }

  draftAttachmentPreview(id: SnowflakeID) {
    return this.composer()?.draftAttachmentPreview(id);
  }

  stickerPreview(stickerId: SnowflakeID, packId?: SnowflakeID) {
    return this.composer()?.stickerPreview(stickerId, packId);
  }

  readonly canSendSticker = computed(
    () => this.scope.accessible() && !this.selection.selecting() && !!this.composer()?.canSendSticker(),
  );

  sendSticker(sticker: StickerSummary) {
    return this.canSendSticker() && (this.composer()?.sticker(sticker) ?? false);
  }

  protected readonly showBackToChat = computed(() => !!this.threadId());

  /** Mobile follows real history, matching the browser's back gesture. */
  protected back() {
    if (this.selection.selecting()) {
      this.selection.cancelSelection();
      return;
    }
    // Ionic can reuse a group at the bottom of its stack even though browser history has the list.
    if (this.outlet?.canGoBack() || this.panels.state()?.['fromCommonGroups']) {
      void this.nav.back();
    } else {
      void this.nav.navigateBack(this.threadId() ? ['/chats/chat', decodeId(this.id())] : ['/chats'], {
        replaceUrl: true,
      });
    }
  }

  protected readonly closeIcon = closeCircleOutline;
  protected readonly downIcon = chevronDown;
  protected readonly upIcon = chevronUpOutline;
  protected readonly listIcon = listOutline;

  private onEvent(event: ServerWsMessage) {
    if (event.type === ServerWsMessageType.readReceiptChanged && event.payload.chatId === this.id()) {
      this.receipts.changed(event.payload);
    }
    if ('chatId' in event.payload && event.payload.chatId === this.id()) {
      const recalled = isMessageChange(event) ? recalledMessageIds(event) : undefined;
      if (recalled?.length) {
        const ids = new Set(recalled);
        this.reads.recallReadProgress(ids);
        this.editor.onRecall(ids);
        this.thread.onRecall(ids);
        this.selection.removeRecalled(ids);
        this.attention.dismissMentions(recalled);
      } else if (event.type === ServerWsMessageType.reactionUpdated) {
        this.attention.updateReactions(event.payload.messageId, event.payload.reactions);
      } else if (event.type === ServerWsMessageType.messageUpdated) {
        this.attention.updateReactions(event.payload.id, event.payload.reactions);
        this.selection.updateMessage(event.payload);
        this.editor.updateReply(event.payload);
        if (this.scope.accessible() && event.payload.id === this.threadId()) this.thread.replaceRoot(event.payload);
      }
    }
    if (
      this.scope.accessible() &&
      event.type === ServerWsMessageType.threadUpdate &&
      event.payload.chatId === this.id() &&
      event.payload.threadRootId === this.threadId()
    ) {
      this.thread.updateRoot(event.payload);
    }
    if (!this.scope.isCurrent() || !this.scope.accessible()) return;
    if (
      event.type === ServerWsMessageType.threadMembershipChanged &&
      event.payload.chatId === this.id() &&
      event.payload.threadRootId === this.threadId()
    ) {
      void this.thread.loadSubscription();
    }
    if (
      event.type === ServerWsMessageType.notification &&
      event.payload.chatId === this.id() &&
      (event.payload.threadRootId ?? null) === (this.threadId() ?? null)
    ) {
      this.attention.notify(event.payload);
    }
  }

  private resync(reason: ResyncReason) {
    const reconnect = reason === ResyncReason.Connected;
    if (reconnect && !this.messageSync.active()) {
      this.reads.invalidateReadCoverage();
      this.editor.resetReplyLookup(true);
    }
    if (reason !== ResyncReason.Foreground) this.attention.invalidate();
    if (!this.scope.isCurrent()) {
      if (reconnect) this.receipts.clearPeerReads();
      return;
    }
    const entry = this.scope.entryKey();
    this.editor.refreshReply();
    this.attention.enter();
    const foreground = reason === ResyncReason.Foreground && this.realtime.connected();
    // Current pages still receive events while hidden. Only retry failed reads on foreground.
    if (!foreground || this.conversation.error()) this.history.restoreConversation();
    void this.pinBar.loadPins();
    if (foreground) {
      if (this.thread.threadError()) void this.thread.loadSubscription();
      this.receipts.retryMissing();
    } else {
      this.receipts.invalidateReadReceipt(reconnect);
    }
    const metadata = foreground ? this.loadChatInfo() : this.refreshConversationMetadata();
    void metadata
      .catch(() => {})
      .then(() => {
        if (this.scope.isCurrent(entry)) void this.scroll.trackScroll();
      });
  }

  ngOnDestroy() {
    this.leave();
  }

  private activate(id: SnowflakeID, threadId?: SnowflakeID) {
    this.scope.leaving = false;
    this.reads.resetReadProgress();
    this.editor.resetReplyLookup();
    this.positioning.saveReadingPosition();
    this.scroll.endReadingScroll();
    this.positioning.retainConversation();
    this.positioning.resetViewport();
    this.timeline.retainOutbox(id, threadId);
    this.attention.reset();
    this.positioning.scrolling.reset();
    this.scope.entryVersion.update((version) => version + 1);
    this.scope.active.set(true);
    this.messageSync.setPriority(id, this);
    this.positioning.atBottom.set(false);
    this.positioning.resetPositioning();
    this.conversation.reset(id, threadId);
    this.positioning.restoreRecent();
    this.editor.restoreDraft();
    if (this.scope.entered) this.attention.enter();
    void this.pinBar.loadPins();
    void this.thread.loadThreadRoot();
    void this.loadChatInfo().catch(() => {});
    if (!this.reply() && !this.navigation.hasMessageTarget(id, threadId))
      void this.history.goTo({ type: ConversationTargetKind.Resume });
  }

  ionViewWillEnter() {
    this.scope.leaving = false;
    if (this.scope.active()) return;
    if (!this.conversation.page()) {
      this.activate(this.id(), this.threadId());
      return;
    }
    this.scope.active.set(true);
    this.messageSync.setPriority(this.id(), this);
    this.editor.refreshReply();
    if (!this.navigation.hasMessageTarget(this.id(), this.threadId())) {
      // A retained DOM can keep scrolling during the exit animation.
      if (this.positioning.visibleScrollAnchor)
        this.positioning.restorePosition({ ...this.positioning.visibleScrollAnchor, alignFallbackToTop: true });
      if (this.conversation.provisional()) this.history.restoreConversation();
      else void this.conversation.reconnect();
    }
    void this.pinBar.loadPins();
    void this.refreshConversationMetadata().catch(() => {});
  }

  ionViewDidEnter() {
    this.scope.entered = true;
    this.attention.syncReactionVisibility();
    void this.history.positionAndRead();
    this.attention.enter();
  }

  ionViewWillLeave() {
    this.scroll.flushReadingPosition();
    this.scroll.endReadingScroll();
    this.scope.leaving = true;
    this.reads.flushReadProgress();
    this.editor.saveDraft();
    void this.attention.leaveReactionSession();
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

  private leave(retainRange = false) {
    this.scroll.measurePendingReadingScroll(true);
    this.reads.flushReadProgress();
    const data = this.router.routerState.snapshot.root.firstChild?.data;
    const retainComposer = retainRange && (data?.['modal'] || data?.['preserveConversation']);
    this.editor.saveDraft();
    this.positioning.saveReadingPosition();
    this.scroll.endReadingScroll();
    this.editor.stopReplyLookup();
    this.editor.linkPreviewOpen.set(false);
    this.positioning.scrolling.reset();
    this.scope.active.set(false);
    this.messageSync.clearPriority(this);
    this.editor.cancelEdit();
    this.scope.entered = false;
    this.positioning.replacement = undefined;
    if (!retainRange) this.positioning.retainConversation();
    this.positioning.resetPositioning();
    this.attention.reset(retainRange);
    if (retainRange) {
      this.history.suspend();
      this.playback.pause();
    } else {
      this.positioning.clearGeometry();
      this.scope.entryVersion.update((version) => version + 1);
      this.timeline.releaseOutbox();
      this.conversation.reset();
      this.scroll.clearWindow();
      this.timeline.rows();
      this.editor.clearDraft();
    }
    this.selection.reset();
    this.thread.topicForwardOpen.set(false);
    this.menu()?.reset();
    if (!retainComposer) this.composer()?.reset();
  }

  private clearMessagePreviews() {
    this.reads.resetReadProgress();
    this.thread.clearRoot();
    this.positioning.resetPositioning();
    this.positioning.awaitViewport();
    this.scroll.clearWindow();
    this.editor.cancelReply();
    this.editor.cancelEdit();
    this.selection.reset();
    this.thread.topicForwardOpen.set(false);
    this.editor.linkPreviewOpen.set(false);
  }

  protected visibilityChanged() {
    this.scroll.windowActivityChanged();
    this.scope.stateWatchVisible.set(!this.document.hidden);
    if (this.document.hidden) {
      this.attention.pauseVisibility();
      this.editor.saveDraft();
      this.scroll.flushReadingPosition();
      this.attention.resetMentionSession(true);
    } else {
      this.attention.enter();
    }
  }

  private loadChatInfo() {
    const id = this.id();
    return this.chatInfo.get(id)?.kind === GroupKind.dm ? this.chatInfo.ensure(id) : this.chatInfo.ensureDetails(id);
  }

  private async refreshConversationMetadata() {
    await Promise.all([
      this.loadChatInfo(),
      this.thread.loadThreadRoot(),
      this.threadId() ? this.thread.loadSubscription() : this.chatInfo.getReadState(this.id()),
    ]);
  }
}
