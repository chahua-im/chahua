import { afterRenderEffect, computed, effect, inject, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavController } from '@ionic/angular';
import { type Subscription } from 'rxjs';
import { decodeId, type SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { MessageSync } from '../../messages/message-sync';
import { isMembershipMessage } from '../../messages/system-message';
import { SessionStore } from '../../session/session-store';
import { ConversationNavigation, ConversationTargetKind, MessageNavigation } from '../conversation-navigation';
import { ConversationError, ConversationStore, LoadResult, PageDirection } from '../conversation-store';
import type { BlockedGroup, NoticeGroup } from '../message-rows';
import { ReadingPositions } from '../reading-positions';
import { type ConversationAttention } from './attention';
import { type ConversationEditor } from './editor';
import {
  type ConversationPosition,
  FollowMode,
  NavigationOrigin,
  type NavigationTarget,
  PositioningTask,
  PositionKind,
  type ScrollPosition,
  type ViewportAnchor,
  type ViewportPosition,
  type ViewportReplacement,
} from './position';
import { type ConversationReads } from './reads';
import { type ConversationScope } from './scope';
import { BOTTOM_TOLERANCE_PX, type ConversationScroll } from './scroll';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';
import { type MessageSelection } from './message-selection';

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

/** Open and page message windows, then apply the requested position after rendering. */
export class ConversationHistory {
  private readonly session = inject(SessionStore);
  private readonly conversation = inject(ConversationStore);
  private readonly messageSync = inject(MessageSync);
  private readonly readingPositions = inject(ReadingPositions);
  private readonly navigation = inject(ConversationNavigation);
  private readonly blocks = inject(BlockedGroupMessages);
  private readonly nav = inject(NavController);

  constructor(
    private readonly view: Pick<
      ConversationView,
      'composer' | 'content' | 'contentElement' | 'forwardCovered' | 'messageElements' | 'messages' | 'unreadSeparator'
    >,
    private readonly scope: ConversationScope,
    private readonly timeline: ConversationTimeline,
    private readonly positioning: ConversationPosition,
    private readonly selection: MessageSelection,
    private readonly editor: ConversationEditor,
    private readonly reads: ConversationReads,
    private readonly scroll: ConversationScroll,
    private readonly attention: ConversationAttention,
  ) {
    this.conversation.setSyncWindow(() => {
      if (!this.scope.isCurrent()) return;
      // The store is taking ownership of this window, even when reusing an in-flight read.
      this.positioning.resetPositioning();
      return this.replaceViewport();
    });
  }

  /** Opening the parent chat is a destination jump, not a history Back action. */
  backToChat(messageId = this.scope.threadId()) {
    if (!messageId) return;
    void this.nav.navigateForward(['/chats/chat', decodeId(this.scope.id())], {
      info: new MessageNavigation(this.scope.id(), undefined, messageId),
    });
  }

  private rowTop(element: HTMLElement) {
    return element.getBoundingClientRect().top - this.view.contentElement()!.nativeElement.getBoundingClientRect().top;
  }

  toggleText(messageId: SnowflakeID | undefined, key: string) {
    const expanded = this.timeline.textExpanded(messageId, key);
    this.positioning.pauseFollowing();
    const row = this.timeline.rowElement(key);
    if (row) {
      const top = this.rowTop(row);
      // Keep the collapsed row visible even when reading the end of a long message.
      this.positioning.adjustLayout({ type: PositionKind.Row, key, topInset: expanded ? Math.max(0, top) : top });
    }
    this.timeline.setTextExpanded(messageId ?? key, !expanded, key);
  }

  toggleBlocked(group: BlockedGroup) {
    this.positioning.pauseFollowing();
    const messageId = group.messages[0].id;
    const topInset = this.rowTop(this.timeline.messageElement(messageId)!);
    this.positioning.adjustLayout({ type: PositionKind.Anchor, messageId, topInset });
    this.timeline.toggleBlocked(group);
  }

  toggleNotices({ ids, expanded }: NoticeGroup) {
    this.positioning.pauseFollowing();
    const messageId = ids[0];
    const top = this.rowTop(this.timeline.messageElement(messageId)!);
    this.positioning.adjustLayout({
      type: PositionKind.Anchor,
      messageId,
      topInset: expanded ? Math.max(0, top) : top,
      throughId: expanded ? undefined : ids.at(-1),
    });
    this.timeline.expandedNotices.update((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (expanded) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  readonly showDownButton = computed(
    () =>
      (this.positioning.navigatingReply() ||
        this.positioning.navigatingDown() ||
        (this.positioning.viewportConfirmed() &&
          (!this.positioning.atBottom() ||
            !!this.conversation.page()?.newerCursor ||
            this.positioning.returnMessageIds().length > 0 ||
            (this.conversation.atLatest() &&
              this.positioning.followMode() === FollowMode.Reading &&
              this.timeline.messageEntries().length > 0)))) &&
      !this.view.composer()?.voiceActive(),
  );

  async goTo(target: NavigationTarget, replying = false, fromId?: SnowflakeID, startedAt?: number) {
    const resume = target.type === ConversationTargetKind.Resume;
    if (this.positioning.explicitNavigation() || (resume && this.positioning.pendingNavigation())) return;
    this.scroll.measurePendingReadingScroll();
    this.reads.cancelReadPause();
    this.positioning.saveReadingPosition();
    this.scroll.endReadingScroll();
    const entry = this.scope.entryKey();
    const uid = this.session.user()?.uid;
    const provisional = this.conversation.provisional();
    if (target.type === ConversationTargetKind.Message) this.timeline.setTextExpanded(target.messageId, true);
    const task = new PositioningTask(target);
    this.positioning.task.set(task);
    // A retry on the same cached rows keeps the user's intervening scroll.
    this.positioning.replacement = resume && provisional ? { manual: this.positioning.replacement?.manual } : undefined;
    const replacement = this.positioning.replacement;
    const isNavigating = () =>
      task === this.positioning.task() && this.scope.isCurrent(entry) && uid === this.session.user()?.uid;
    this.attention.pauseVisibility();
    this.selection.resetDirection();
    let spinner: Subscription | undefined;
    try {
      this.positioning.retryAction = () => void this.goTo(target, replying, fromId);
      const unread = target.type === ConversationTargetKind.Unread;
      const remember = resume && this.positioning.rememberReadingPosition();
      let resumeAnchor =
        remember && provisional && !replacement?.manual && this.positioning.followMode() === FollowMode.Reading
          ? this.positioning.visibleScrollAnchor
          : undefined;
      const cachedTail = resumeAnchor?.resumeAfter;
      if (remember && this.positioning.resumeAfter != null && !replacement?.manual)
        resumeAnchor = this.positioning.continuationAnchor(entry, this.positioning.resumeAfter);
      // A new visit resumes after the cached tail even if its read was already acknowledged.
      if (cachedTail != null)
        resumeAnchor = { type: PositionKind.Anchor, messageId: cachedTail, resumeAfter: cachedTail };
      const savedPosition =
        remember && !resumeAnchor && !replacement?.manual ? this.readingPositions.get(entry) : undefined;
      const resumeViewport = () => replacement && this.sampleReplacement(replacement, true);
      if (!provisional) {
        this.positioning.clearPosition();
      } else if (
        target.type === ConversationTargetKind.Message &&
        this.timeline.messageEntries().some((row) => row.confirmed?.id === target.messageId)
      ) {
        this.positioning.adjustLayout({ type: PositionKind.Message, messageId: target.messageId });
      }
      let around: SnowflakeID | undefined;
      if (resume) {
        const boundary = this.reads.readEntryBoundary(entry, remember);
        if (savedPosition) {
          const saved = await savedPosition;
          if (!isNavigating()) return;
          if (saved != null && !replacement?.manual) {
            resumeAnchor =
              'after' in saved
                ? this.positioning.continuationAnchor(entry, saved.after)
                : { type: PositionKind.Anchor, ...saved };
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
        const scroll = await this.view.content()?.getScrollElement();
        if (!scroll || !isNavigating()) return;
        this.scroll.measurePendingReadingScroll();
        if (!isNavigating()) return;
        around = this.unreachedBoundary(scroll);
      }
      const reaction = target.origin === NavigationOrigin.Reaction;
      let reactionId: SnowflakeID | undefined;
      const opening = this.conversation.open(
        around,
        target.type === ConversationTargetKind.Message,
        this.timeline.hideMembershipMessages(),
        {
          acceptTarget: reaction
            ? (message, page) => {
                reactionId = this.attention.reactionTargetOnPage(message, page);
                return reactionId != null;
              }
            : target.origin === NavigationOrigin.Mention && this.scope.blockedGroupUsers()?.size
              ? (message) => !!message && !this.blocks.hides(message)
              : undefined,
          unreadAfter: unread ? around : undefined,
          needsMessagesAfterAnchor:
            provisional && resume && (!resumeAnchor || resumeAnchor.resumeAfter != null) && !resumeViewport(),
          scrolledTarget: () => {
            if (!isNavigating()) return;
            if (provisional && resume) return viewportTarget(resumeViewport() ?? resumeAnchor, replacement?.paused);
            this.scroll.measurePendingReadingScroll();
            return undefined;
          },
        },
      );
      spinner = this.positioning.scheduleAttentionSpinner(target, startedAt);
      const loaded = await opening;
      if (!isNavigating()) return;
      if (loaded !== LoadResult.Success) return loaded;
      if (reaction && target.type === ConversationTargetKind.Message) {
        const id = reactionId ?? target.messageId;
        if (!this.attention.hasReaction(this.conversation.items().find((item) => item.id === id)))
          return LoadResult.Missing;
      }
      if (!resume) this.positioning.resumeAfter = undefined;
      const latest = target.type === ConversationTargetKind.Latest || (unread && around == null);
      if (latest) {
        this.positioning.viewingJumpTarget = false;
        this.positioning.returnMessageIds.set([]);
      } else if (target.type === ConversationTargetKind.Message && fromId && fromId > target.messageId) {
        this.positioning.returnMessageIds.update((ids) => (ids.at(-1) === fromId ? ids : [...ids, fromId]));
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
        position = {
          type: reaction ? PositionKind.Reaction : PositionKind.Message,
          messageId: reactionId ?? target.messageId,
        };
      } else {
        const boundary = resume ? this.timeline.entryReadId() : around;
        if (boundary != null) position = { type: PositionKind.Unread, boundary, divider: resume };
      }
      if (position.type === PositionKind.Bottom && !viewport) this.positioning.setReadingMode(FollowMode.Following);
      else if (position.type !== PositionKind.Latest && (!replacement?.paused || viewport !== replacement.paused))
        this.positioning.setReadingMode(FollowMode.Reading);
      if (replacement && replacement === this.positioning.replacement) this.positioning.replacement = undefined;
      this.positioning.place(position, task);
      if (replying && target.type === ConversationTargetKind.Message) {
        const message = this.conversation.items().find(({ id }) => id === target.messageId);
        if (message) this.editor.startReply(message);
      }
      return LoadResult.Success;
    } finally {
      spinner?.unsubscribe();
      task.finishOpen();
    }
  }

  // Resolve the original target on every render, including after paging. A previous
  // fallback may itself have been recalled while the DOM was catching up.
  private renderedPosition(position: ScrollPosition): ScrollPosition | undefined {
    if (position.type === PositionKind.Unread) {
      const unread = this.timeline.firstUnreadAfter(position.boundary);
      if (unread != null) return position.divider ? position : { type: PositionKind.Anchor, messageId: unread };
      if (this.conversation.page()?.newerCursor == null) return { type: PositionKind.Latest };
      // On entry, own messages and thread tombstones can anchor a page without a divider.
      // An explicit unread jump must instead keep looking for the next unread message.
      if (!position.divider) return undefined;
      const first = this.timeline.firstMessageAfter(position.boundary);
      return first != null ? { type: PositionKind.Anchor, messageId: first } : { type: PositionKind.Bottom };
    }
    if (position.type === PositionKind.Message && this.timeline.hideMembershipMessages()) {
      const message = this.conversation.items().find(({ id }) => id === position.messageId);
      if (message && isMembershipMessage(message)) {
        const visible = this.timeline.messageEntries().filter((row) => row.confirmed);
        const neighbour = visible.find((row) => row.confirmed!.id > position.messageId) ?? visible.at(-1);
        return neighbour ? { ...position, messageId: neighbour.confirmed!.id } : { type: PositionKind.Bottom };
      }
    }
    if (position.type !== PositionKind.Anchor) return position;
    const after = this.conversation.provisional() ? undefined : position.resumeAfter;
    let anchor: SnowflakeID | undefined;
    let next: SnowflakeID | undefined;
    for (const { confirmed } of this.timeline.messageEntries()) {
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
    if (this.conversation.provisional() && this.positioning.visibleScrollAnchor?.resumeAfter != null)
      return this.positioning.visibleScrollAnchor;
    if (
      this.positioning.followingLatest() &&
      this.positioning.atBottom() &&
      this.conversation.page()?.newerCursor == null &&
      !this.positioning.automaticScrollPaused()
    )
      return { type: PositionKind.Bottom };
    return (
      this.positioning.viewport?.nonMembershipAnchor ??
      this.positioning.visibleScrollAnchor ?? { type: PositionKind.Bottom }
    );
  }

  private sampleReplacement(replacement: ViewportReplacement, allowPause: boolean) {
    this.scroll.measurePendingReadingScroll();
    if (replacement.manual) return replacement.manual;
    if (allowPause && (this.conversation.provisional() || !replacement.paused))
      replacement.paused = this.positioning.pausedReadingAnchor() ?? replacement.paused;
    return replacement.paused;
  }

  private replaceViewport(position = this.refreshViewportPosition(), task?: PositioningTask) {
    const entry = this.scope.entryKey();
    const replacement: ViewportReplacement = {};
    this.positioning.replacement = replacement;
    const current = () => this.scope.isCurrent(entry) && replacement === this.positioning.replacement;
    return {
      around: position.type === PositionKind.Anchor ? position.messageId : undefined,
      scrolledTarget: () => {
        if (!current()) return;
        const viewport = this.sampleReplacement(replacement, position.type === PositionKind.Bottom);
        return viewportTarget(viewport ?? position, replacement.paused);
      },
      restore: () => {
        if (!current()) return;
        this.positioning.replacement = undefined;
        const viewport = replacement.manual;
        const target =
          viewport ??
          replacement.paused ??
          (position.type === PositionKind.Bottom ? this.refreshViewportPosition() : position);
        const restored: ScrollPosition =
          viewport?.type === PositionKind.Bottom
            ? { type: PositionKind.Latest }
            : target.type === PositionKind.Bottom && this.positioning.followingLatest()
              ? { ...target, pausedAnchor: this.positioning.visibleScrollAnchor }
              : target;
        if (task && task === this.positioning.task()) this.positioning.place(restored, task);
        else if (!this.positioning.explicitNavigation()) this.positioning.restorePosition(restored);
      },
    };
  }

  async reloadViewport(hide: boolean, position = this.refreshViewportPosition()) {
    if (this.positioning.explicitNavigation()) return;
    const task = new PositioningTask({ type: ConversationTargetKind.Resume });
    this.positioning.task.set(task);
    const replacement = this.replaceViewport(position, task);
    this.positioning.retryAction = () => void this.reloadViewport(this.timeline.hideMembershipMessages(), position);
    if (position.type === PositionKind.Anchor && this.conversation.viewportOutsidePage(position))
      this.positioning.restorePosition(position);
    else this.positioning.adjustLayout(position);
    try {
      const result = await this.conversation.open(replacement.around, false, hide, replacement);
      // Leave the retry to the error action instead of restarting it on every render.
      if (task === this.positioning.task() && result === LoadResult.Failed && !this.positioning.viewportConfirmed())
        this.positioning.awaitViewport();
    } finally {
      task.finishOpen();
    }
  }

  navigateReply(messageId: SnowflakeID, fromId?: SnowflakeID) {
    if (this.positioning.explicitNavigation()) return;
    if (fromId != null && fromId === this.scope.threadId()) return this.backToChat(messageId);
    return this.goTo(
      { type: ConversationTargetKind.Message, messageId, origin: NavigationOrigin.Reply },
      false,
      fromId,
    );
  }

  async navigateDown() {
    if (this.positioning.explicitNavigation()) return;
    const entry = this.scope.entryKey();
    const messageId = this.positioning.returnMessageIds().at(-1);
    const origin = NavigationOrigin.Down;
    const reached = await this.goTo(
      messageId != null
        ? { type: ConversationTargetKind.Message, messageId, origin }
        : this.reads.unreadBoundary() != null
          ? { type: ConversationTargetKind.Unread, origin }
          : { type: ConversationTargetKind.Latest, origin },
    );
    if (entry !== this.scope.entryKey()) return;
    // A deleted return target must not trap the button; network failures remain retryable.
    if (messageId && (reached === LoadResult.Success || reached === LoadResult.Missing))
      this.positioning.returnMessageIds.update((ids) => ids.filter((id) => id !== messageId));
  }

  private unreachedBoundary(scroll: HTMLElement) {
    const boundary = this.reads.unreadBoundary();
    if (boundary == null) return;
    const unread = this.reads.unreadStartId();
    const element = unread && this.timeline.messageElement(unread);
    // A visible or passed unread start counts as reached, even on cached rows.
    if (element && element.getBoundingClientRect().top < scroll.getBoundingClientRect().bottom) return;
    if (!this.conversation.provisional() && unread == null && this.conversation.page()?.newerCursor == null) return;
    return boundary;
  }

  retry() {
    if (this.conversation.retrySyncWindow()) return;
    if (typeof this.positioning.retryAction === 'function') this.positioning.retryAction();
    // Access can return after revocation discarded the entire window and its navigation.
    else if (!this.conversation.page() && this.scope.accessible())
      void this.goTo({ type: ConversationTargetKind.Resume });
  }

  suspend() {
    this.conversation.cancelLoading();
    if (this.conversation.provisional())
      this.positioning.retryAction = () => void this.reloadViewport(this.timeline.hideMembershipMessages());
  }

  restoreConversation() {
    if (!this.scope.accessible()) return;
    const error = this.conversation.error();
    if (this.conversation.provisional() || error === ConversationError.Open) {
      // Keep the entry's navigation and positioning rather than racing it with reconnect paging.
      if (error !== ConversationError.Missing && !this.positioning.pendingNavigation() && !this.conversation.loading())
        this.retry();
      return;
    }
    void this.conversation.reconnect();
  }

  private waitForNewer(target: Extract<ScrollPosition, { type: PositionKind.Anchor | PositionKind.Unread }>) {
    const cursor = this.conversation.page()?.newerCursor;
    if (cursor == null) return false;
    this.positioning.contentGeometry = undefined;
    if (!this.conversation.canLoad(PageDirection.Newer)) return true;
    // A legacy cursor can stay unchanged after a recall. Stop if paging made no progress.
    if (target.lastRequestedCursor === cursor) return false;
    const task = this.positioning.task();
    const owner = task?.position() === target ? task : new PositioningTask({ type: ConversationTargetKind.Resume });
    void this.loadForPosition(owner, { ...target, lastRequestedCursor: cursor });
    return true;
  }

  private async loadForPosition(task: PositioningTask, position: ScrollPosition) {
    this.positioning.task.set(task);
    this.positioning.layout.set(undefined);
    this.positioning.retryAction = undefined;
    // An interrupted request did not consume its cursor. A failed one needs an explicit retry.
    if (task.target.type === ConversationTargetKind.Resume && position.type === PositionKind.Anchor)
      this.positioning.restorePosition({ ...position, lastRequestedCursor: undefined });
    else this.positioning.awaitViewport();
    const result = await task.loadMore(this.conversation, position);
    if (task === this.positioning.task() && result === LoadResult.Failed) {
      this.positioning.awaitViewport();
      this.positioning.retryAction = { target: task.target, position };
    }
  }

  async positionAndRead() {
    const entry = this.scope.entryKey();
    const task = this.positioning.task();
    const scroll = await this.view.content()?.getScrollElement();
    if (
      !scroll ||
      this.scope.leaving ||
      !this.scope.isCurrent(entry) ||
      task !== this.positioning.task() ||
      this.view.forwardCovered()
    )
      return;
    // A response can replace the range while getScrollElement is awaiting.
    // Defer positioning until Angular has rendered the corresponding rows.
    if (!this.timeline.rowsRendered()) return;
    if (this.positioning.automaticScrollPaused()) this.positioning.pauseFollowing();
    if (this.positioning.position()) this.scroll.measurePendingReadingScroll();
    if (task?.loading() && task.position()) return;
    const pending = this.positioning.position();
    // A pause can arrive after the replacement was accepted but before its rows rendered.
    const paused =
      pending?.type === PositionKind.Bottom && this.positioning.followMode() === FollowMode.Paused
        ? pending.pausedAnchor
        : undefined;
    const target = paused ?? pending;
    // Only a trusted viewport can require a different window. Layout compensation
    // and direct message searches may legitimately use a visible neighbour.
    if (
      target?.type === PositionKind.Anchor &&
      target.visibleThrough != null &&
      (paused || (!task?.position() && !this.positioning.layout())) &&
      !this.conversation.provisional() &&
      this.conversation.viewportOutsidePage(target)
    ) {
      void this.reloadViewport(this.timeline.hideMembershipMessages(), target);
      return;
    }
    let position = target && this.renderedPosition(target);
    if (!position && (target?.type === PositionKind.Unread || target?.type === PositionKind.Anchor)) {
      if (this.waitForNewer(target)) return;
      position = { type: PositionKind.Bottom };
    }
    if (position?.type === PositionKind.Follow) {
      const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      const moved = this.scroll.readingScrollMoved(scroll.scrollTop, maxTop);
      if (
        !this.positioning.followingLatest() ||
        !this.conversation.atLatest() ||
        this.conversation.provisional() ||
        moved
      ) {
        this.positioning.clearPosition();
        this.scroll.measureScroll(scroll, moved);
        return;
      }
    }
    if (target && position) {
      const restoringViewport = isViewportRestore(position);
      if (position.type !== PositionKind.Follow && !restoringViewport) this.scroll.endReadingScroll();
      if (
        position.type === PositionKind.Bottom ||
        position.type === PositionKind.Latest ||
        position.type === PositionKind.Follow
      ) {
        const before = scroll.scrollTop;
        scroll.scrollTop = scroll.scrollHeight;
        this.scroll.compensateReadingScroll(scroll.scrollTop - before);
      } else if (position.type === PositionKind.Unread) {
        const element = this.view.unreadSeparator()?.nativeElement;
        if (element) {
          const top = scroll.scrollTop + element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
          scroll.scrollTop = Math.max(0, Math.min(top, scroll.scrollHeight - scroll.clientHeight));
        }
      } else {
        const message =
          position.type === PositionKind.Row
            ? this.timeline.rowElement(position.key)
            : this.timeline.messageElement(position.messageId);
        // An equally sized replacement can still have different rows in the DOM.
        if (!message) {
          if (position.type !== PositionKind.Anchor) this.positioning.clearPosition();
          return;
        }
        if (position.type === PositionKind.Message || position.type === PositionKind.Reaction)
          this.positioning.viewingJumpTarget = true;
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
        let inset =
          position.type === PositionKind.Anchor
            ? (offset ?? position.topInset ?? 0)
            : position.type === PositionKind.Row
              ? position.topInset
              : Math.max(0, (scroll.clientHeight - element.offsetHeight) / 2);
        // Reveal the expanded card without moving its heading above the viewport.
        if (position.type === PositionKind.Anchor && position.throughId != null) {
          const end = this.timeline.messageElement(position.throughId);
          if (end) {
            const height = end.getBoundingClientRect().bottom - rect.top;
            inset = Math.min(inset, Math.max(0, scroll.clientHeight - height));
          }
        }
        const before = scroll.scrollTop;
        const top = before + edge - scroll.getBoundingClientRect().top - inset;
        scroll.scrollTop = top;
        this.scroll.compensateReadingScroll(scroll.scrollTop - before);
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
          this.positioning.setReadingMode(FollowMode.Following);
          if (position.type === PositionKind.Latest) this.positioning.recordLatest(entry);
        }
      }
      if (pending !== this.positioning.layout()) this.positioning.confirmViewport();
      this.positioning.clearPosition();
      this.positioning.contentGeometry = undefined;
      this.selection.endScroll();
    }
    this.scroll.measureScroll(scroll, false);
  }

  onScrollStart() {
    this.reads.cancelReadPause();
    this.positioning.scrolling.scrollStart();
    this.selection.beginScroll();
  }

  async onScrollEnd() {
    const entry = this.scope.entryKey();
    const task = this.positioning.task();
    this.selection.endScroll();
    this.positioning.scrolling.scrollEnd();
    await this.positioning.scrolling.wait();
    if (!this.positioning.scrolling.idle() || task !== this.positioning.task() || !this.scope.isCurrent(entry)) return;
    this.scroll.measurePendingReadingScroll();
    this.scroll.endReadingScroll();
    this.positioning.saveReadingPosition();
    if (this.conversation.provisional() && !this.positioning.task() && this.positioning.replacement?.manual)
      void this.goTo({ type: ConversationTargetKind.Resume });
  }

  async onScroll() {
    this.reads.cancelReadPause();
    const entry = this.scope.entryKey();
    const task = this.positioning.task();
    const provisional = this.conversation.provisional();
    const bounds = await this.scroll.trackScroll(true);
    if (
      !bounds ||
      !this.scope.isCurrent(entry) ||
      task !== this.positioning.task() ||
      !this.scope.entered ||
      this.positioning.position() ||
      this.view.forwardCovered()
    )
      return;
    if (!this.positioning.viewportConfirmed() || provisional || this.conversation.provisional()) return;
    const { height, above, below } = bounds;
    const threshold = height * 1.5;
    const older = this.conversation.canLoad(PageDirection.Older) && above < threshold;
    const newer = this.conversation.canLoad(PageDirection.Newer) && below < threshold;
    if (older && (!newer || above < below)) void this.loadPage(PageDirection.Older);
    else if (newer) void this.loadPage(PageDirection.Newer);
  }

  retryNewer() {
    const retry = this.positioning.retryAction;
    if (!retry || typeof retry === 'function') return this.loadPage(PageDirection.Newer);
    if (this.scope.isCurrent() && this.conversation.canLoad(PageDirection.Newer))
      return this.loadForPosition(new PositioningTask(retry.target), retry.position);
    return;
  }

  async loadPage(direction: PageDirection) {
    if (!this.conversation.canLoad(direction) || !this.scope.isCurrent()) return;
    // A regular page request replaces the previous page error and its retry action.
    if (typeof this.positioning.retryAction !== 'function') this.positioning.retryAction = undefined;
    if (direction === PageDirection.Newer) {
      await this.conversation.load(direction);
      return;
    }

    const entry = this.scope.entryKey();
    const task = this.positioning.task();
    const scroll = await this.view.content()?.getScrollElement();
    if (!this.scope.isCurrent(entry) || task !== this.positioning.task()) return;
    await this.conversation.load(direction, async () => {
      if (!scroll) return;
      await this.positioning.scrolling.wait();
      if (!this.scope.isCurrent(entry) || task !== this.positioning.task()) return;
      const top = scroll.getBoundingClientRect().top;
      const index = this.view
        .messageElements()
        .findIndex(({ nativeElement }) => nativeElement.getBoundingClientRect().bottom > top);
      const element = this.view.messageElements()[index]?.nativeElement;
      const messageId = this.view.messages()[index]?.message().id;
      if (element && messageId && !this.positioning.pendingNavigation() && !this.positioning.position())
        this.positioning.adjustLayout({
          type: PositionKind.Anchor,
          messageId,
          // Prepending can remove this message's author header; preserve the content below it.
          offset: element.getBoundingClientRect().bottom - top,
        });
    });
  }

  // Let the page activate the new entry before consuming its one-shot route targets.
  bindNavigation() {
    effect(() => {
      const replyId = this.scope.reply();
      this.scope.entryKey();
      if (replyId && this.scope.active())
        untracked(() => void this.goTo({ type: ConversationTargetKind.Message, messageId: replyId }, true));
    });
    effect(() => {
      if (!this.scope.isCurrent()) return;
      const messageId = this.navigation.takeMessageTarget(this.scope.id(), this.scope.threadId());
      if (messageId) untracked(() => void this.goTo({ type: ConversationTargetKind.Message, messageId }));
    });
    this.navigation.requests$.pipe(takeUntilDestroyed()).subscribe(({ chatId, target, threadId }) => {
      if (this.scope.isCurrent() && chatId === this.scope.id() && threadId === this.scope.threadId())
        void this.goTo(target);
    });
    effect(() => {
      const hide = this.timeline.hideMembershipMessages();
      const active = this.scope.active();
      const page = this.conversation.page();
      if (this.positioning.explicitNavigation()) return;
      untracked(() => {
        if (!active || !page || this.messageSync.active() || hide === this.conversation.hideMembershipMessages) return;
        void this.reloadViewport(hide);
      });
    });
    afterRenderEffect(() => {
      if (!this.timeline.rowsRendered()) return;
      this.scroll.captureWindow();
      this.view.messageElements();
      this.positioning.position();
      this.timeline.entryBoundary();
      this.positioning.task()?.loading();
      this.conversation.pagingDirection();
      this.positioning.pendingNavigation();
      this.conversation.provisional();
      this.conversation.loading();
      if (!this.scope.active()) return;
      if (!this.reads.canObserveReadProgress()) this.reads.cancelReadPause();
      if (this.positioning.automaticScrollPaused()) untracked(() => this.positioning.pauseFollowing());
      if (!this.view.forwardCovered()) void this.positionAndRead();
    });
  }
}
