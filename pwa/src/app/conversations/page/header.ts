import {
  afterRenderEffect,
  computed,
  type EffectCleanupRegisterFn,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import {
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
import { ConversationNavigation } from '../conversation-navigation';
import { type ConversationScope } from './scope';
import { type ConversationThread } from './thread';
import { type ConversationView } from './view';
import { type MessageSelection } from './message-selection';

/** Toolbar layout, chat identity, sidebar controls and mute actions. */
export class ConversationHeader {
  private readonly panels = inject(PanelNavigation);
  private readonly navigation = inject(ConversationNavigation);
  private readonly chatInfo = inject(ChatStore);
  private readonly router = inject(Router);

  readonly largeScreen = this.panels.largeScreen;
  readonly sidebarOpen = this.panels.sidebar;
  readonly stickerSidebarOpen = computed(
    () => this.largeScreen() && !this.selection.selecting() && !!this.view.composer()?.stickersVisible(),
  );
  constructor(
    private readonly view: Pick<
      ConversationView,
      'actionsMenu' | 'composer' | 'muteError' | 'muteMenu' | 'titleText' | 'toolbar' | 'toolbarActions'
    >,
    private readonly scope: ConversationScope,
    private readonly thread: ConversationThread,
    private readonly selection: MessageSelection,
  ) {
    afterRenderEffect(() => {
      if (this.largeScreen() || this.scope.threadId()) void this.view.actionsMenu().dismiss();
    });
    afterRenderEffect((onCleanup) => {
      if (!this.scope.threadId()) this.observeToolbar(onCleanup);
    });
    afterRenderEffect(() => {
      if (this.scope.threadId()) return;
      this.chatTitle();
      this.largeScreen();
      untracked(() => this.measureToolbar());
    });
  }

  readonly infoIcon = informationCircleOutline;

  details() {
    if (this.largeScreen()) this.panels.toggleInfo();
    else {
      this.view.composer()?.closeStickers();
      void this.router.navigate([
        '/chats/chat',
        decodeId(this.scope.id()),
        ...(this.scope.threadId() ? ['thread', decodeId(this.scope.threadId()!)] : []),
        'info',
      ]);
    }
  }

  readonly toolbarIcons = {
    chatbubbles,
    searchOutline,
    notificationsOutline,
    notificationsOffOutline,
    chevronBack,
    ellipsisVertical,
  };

  search() {
    return this.navigation.search(this.scope.id());
  }

  private readonly collapsedCount = signal(0);
  readonly collapsed = computed(() => {
    const count = this.scope.threadId() ? 0 : this.collapsedCount();
    const wide = this.largeScreen();
    return { info: !wide && count > 0, search: count >= (wide ? 1 : 2) };
  });

  private headingWidth(text: HTMLElement) {
    const range = document.createRange();
    const name = text.querySelector('.conversation-name')!;
    range.selectNodeContents(name);
    const nameWidth = range.getBoundingClientRect().width;
    const status = text.querySelector('.conversation-subtitle, app-user-presence, app-group-presence');
    const counts = status?.querySelector<HTMLElement>('.group-counts');
    if (counts) {
      // Wrapped member counts still take priority over collapsible buttons.
      const gap = counts.childElementCount > 1 ? parseFloat(getComputedStyle(counts).columnGap) || 0 : 0;
      const fullWidth = Array.from(counts.children).reduce((sum, child) => sum + child.scrollWidth, gap);
      return Math.max(nameWidth, fullWidth);
    }
    if (!status) return nameWidth;
    range.selectNodeContents(status);
    return Math.max(nameWidth, range.getBoundingClientRect().width);
  }

  private measureToolbar() {
    if (this.scope.threadId()) return;
    const text = this.view.titleText()?.nativeElement;
    const title = text?.parentElement;
    const actions = this.view.toolbarActions()?.nativeElement;
    if (!text || !title || !actions?.offsetWidth) return;
    const buttonWidth = (selector: string) => {
      const element = actions.querySelector<HTMLElement>(selector)!;
      const style = getComputedStyle(element);
      return element.offsetWidth + (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0);
    };
    const avatar = title.firstElementChild as HTMLElement;
    const gap = parseFloat(getComputedStyle(title).columnGap) || 0;
    const wide = this.largeScreen();
    const heading = this.headingWidth(text);
    const available =
      title.clientWidth + actions.offsetWidth - avatar.offsetWidth - gap - (wide ? Math.min(heading, 320) : heading);
    const shortcuts = buttonWidth('.mute-action') + buttonWidth('.search-action');
    let count = 0;
    if (shortcuts + buttonWidth('.info-action') > available) {
      count = !wide && shortcuts + buttonWidth('.overflow-action') > available ? 2 : 1;
    }
    if (!wide && !count && this.collapsedCount()) void this.view.actionsMenu().dismiss();
    this.collapsedCount.set(count);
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
    const chat = this.scope.conversationInfo();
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

  private observeToolbar(onCleanup: EffectCleanupRegisterFn) {
    const toolbar = this.view.toolbar()?.nativeElement;
    const text = this.view.titleText()?.nativeElement;
    const actions = this.view.toolbarActions()?.nativeElement;
    if (!toolbar || !text || !actions) return;
    const resize = new ResizeObserver(() => this.measureToolbar());
    resize.observe(toolbar);
    resize.observe(text);
    resize.observe(actions);
    // Presence can change its intrinsic width without resizing the clipped heading.
    const contents = new MutationObserver(() => this.measureToolbar());
    contents.observe(text, { childList: true, characterData: true, subtree: true });
    onCleanup(() => {
      resize.disconnect();
      contents.disconnect();
    });
  }
}
