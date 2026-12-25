import {
  afterNextRender,
  afterRenderEffect,
  computed,
  DestroyRef,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import {
  arrowRedoOutline,
  chatbubbles,
  chevronBack,
  ellipsisVertical,
  informationCircleOutline,
  notificationsOffOutline,
  notificationsOutline,
  searchOutline,
} from 'ionicons/icons';
import { GroupKind } from '../../../generated/models';
import { decodeId } from '../../api/snowflake-id';
import { conversationAvatar } from '../../chats/chat-avatar/chat-avatar';
import { ChatStore } from '../../chats/chat-store';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { type ConversationScope } from './scope';
import { type ConversationThread } from './thread';
import { type ConversationView } from './view';
import { type MessageSelection } from './message-selection';

/** Toolbar layout, chat identity, sidebar controls and mute actions. */
export class ConversationHeader {
  private readonly panels = inject(PanelNavigation);
  private readonly chatInfo = inject(ChatStore);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  private readonly wide = window.matchMedia('(min-width: 1200px)');
  readonly largeScreen = signal(this.wide.matches);
  readonly sidebarOpen = computed(() => this.panels.sidebar());
  readonly stickerSidebarOpen = computed(
    () => this.largeScreen() && !this.selection.selecting() && !!this.view.composer()?.stickersVisible(),
  );

  constructor(
    private readonly view: Pick<
      ConversationView,
      'composer' | 'groupActions' | 'muteError' | 'muteMenu' | 'titleText' | 'toolbar' | 'toolbarActions'
    >,
    private readonly scope: ConversationScope,
    private readonly thread: ConversationThread,
    private readonly selection: MessageSelection,
  ) {
    const resize = () => {
      this.largeScreen.set(this.wide.matches);
    };
    effect(() => {
      if (this.sidebarOpen()) untracked(() => this.view.composer()?.closeStickers());
    });
    this.wide.addEventListener('change', resize);
    this.destroyRef.onDestroy(() => this.wide.removeEventListener('change', resize));
    afterNextRender(() => this.observeToolbar());
    afterRenderEffect(() => {
      this.chatTitle();
      this.scope.threadId();
      this.thread.threadRoot();
      this.showMute();
      untracked(() => this.measureToolbar());
    });
  }

  stickersOpened() {
    if (this.largeScreen() && this.sidebarOpen()) void this.panels.close();
  }

  readonly infoIcon = informationCircleOutline;

  details() {
    this.view.composer()?.closeStickers();
    if (this.sidebarOpen()) void this.panels.close();
    else
      void this.router.navigate([
        '/chats/chat',
        decodeId(this.scope.id()),
        ...(this.scope.threadId() ? ['thread', decodeId(this.scope.threadId()!)] : []),
        'info',
      ]);
  }

  readonly toolbarIcons = {
    chatbubbles,
    searchOutline,
    forwardOutline: arrowRedoOutline,
    notificationsOutline,
    notificationsOffOutline,
    chevronBack,
    ellipsisVertical,
  };

  search() {
    return this.router.navigate(['/chats/chat', decodeId(this.scope.id()), 'search']);
  }

  readonly compactToolbar = signal(false);
  readonly groupToolbar = computed(() => !this.scope.threadId() && !this.chatTitle().isDm);
  readonly groupVisibleActions = signal(3);
  private expandedActionsWidth = 0;

  private measureToolbar() {
    if (this.groupToolbar()) {
      this.measureGroupToolbar();
      return;
    }
    const text = this.view.titleText()?.nativeElement;
    const actions = this.view.toolbarActions()?.nativeElement;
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
    const text = this.view.titleText()?.nativeElement;
    const title = text?.parentElement;
    const actions = this.view.groupActions()?.nativeElement;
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

  readonly muteBusy = linkedSignal({ source: () => this.scope.entryKey(), computation: () => false });
  readonly showMute = computed(() => {
    const status = this.thread.displaySubscription();
    return !this.scope.threadId() || (status?.subscribed && !status.archived);
  });
  readonly muteDisabled = computed(
    () => this.muteBusy() || this.thread.threadUpdating() || (!!this.scope.threadId() && !this.thread.subscription()),
  );
  readonly muted = computed(() =>
    this.scope.threadId() ? this.thread.displaySubscription()?.muted : this.chatInfo.isMuted(this.scope.id()),
  );
  readonly muteLabel = computed(() =>
    this.muted()
      ? 'conversation.actions.unmute'
      : this.scope.threadId()
        ? 'conversation.actions.mute'
        : 'notificationPreferences.muteAction',
  );

  async toggleMute() {
    if (this.muteDisabled()) return;
    const entry = this.scope.entryKey();
    this.muteBusy.set(true);
    try {
      const threadId = this.scope.threadId();
      if (threadId) await this.chatInfo.setThreadMuted(this.scope.id(), threadId, !this.muted());
      else await this.view.muteMenu().toggle(this.scope.id());
    } catch {
      if (entry === this.scope.entryKey()) await this.view.muteError().present();
    } finally {
      if (entry === this.scope.entryKey()) this.muteBusy.set(false);
    }
  }

  readonly chatTitle = computed(() => {
    const chat = this.chatInfo.get(this.scope.id());
    const isDm = chat?.kind === GroupKind.dm;
    return {
      name: isDm ? chat.peer?.username : chat?.name,
      isDm,
      avatar: conversationAvatar(
        chat,
        this.scope.waitingForBlocks() || this.thread.blockedRoot() ? undefined : this.thread.threadRoot(),
        !!this.scope.threadId(),
      ),
    };
  });

  private observeToolbar() {
    const toolbar = this.view.toolbar()?.nativeElement;
    const text = this.view.titleText()?.nativeElement;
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
}
