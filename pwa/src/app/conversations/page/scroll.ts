import { DOCUMENT } from '@angular/common';
import { afterNextRender, computed, DestroyRef, effect, ElementRef, inject, signal, untracked } from '@angular/core';
import { type MessageContent } from '../../messages/message/message';
import { isMembershipMessage } from '../../messages/system-message';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { Preferences } from '../../settings/preferences';
import { ConversationStore } from '../conversation-store';
import { type MessageRange } from '../conversation-window';
import { stickyAvatarOffset, viewportBottomRow } from '../message-rows';
import {
  type ConversationPosition,
  FollowMode,
  PositionKind,
  type ReadingViewport,
  type ViewportAnchor,
} from './position';
import { type ConversationReads } from './reads';
import { type ConversationEntry, type ConversationScope } from './scope';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';
import { type MessageSelection } from './message-selection';

export const BOTTOM_TOLERANCE_PX = 1;
const READING_SCROLL_INTENT_MS = 1000;

/** Measure the rendered window and distinguish native reading scrolls from layout compensation. */
export class ConversationScroll {
  private readonly panels = inject(PanelNavigation);
  private readonly preferences = inject(Preferences);
  private readonly conversation = inject(ConversationStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  private readonly hostElement = inject(ElementRef<HTMLElement>);

  readonly stickySender = signal<MessageContent['sender'] | undefined>(undefined);
  readonly stickyOffset = signal(0);
  readonly stickyRow = signal<number | undefined>(undefined);
  readonly stickyAvatarsEnabled = computed(
    () => !this.selection.selecting() && this.timeline.showMessageDetails() && !this.preferences.showAllAvatars(),
  );

  private readingScroll?: { scroll: HTMLElement; top: number; until: number };

  constructor(
    private readonly view: Pick<
      ConversationView,
      | 'composerFooter'
      | 'content'
      | 'contentElement'
      | 'dateSeparators'
      | 'floatingDate'
      | 'forwardCovered'
      | 'messageContent'
      | 'messageElements'
    >,
    private readonly scope: ConversationScope,
    private readonly timeline: ConversationTimeline,
    private readonly positioning: ConversationPosition,
    private readonly selection: MessageSelection,
    private readonly reads: ConversationReads,
    private readonly reloadViewport: (hide: boolean, anchor?: ViewportAnchor) => void,
  ) {
    // Read native movement against the outgoing bindings before Angular replaces them.
    effect(() => {
      this.timeline.rows();
      untracked(() => {
        if (this.readingScroll && !this.timeline.rowsRendered()) this.measurePendingReadingScroll();
      });
    });
    afterNextRender(() => void this.observeResize());
    afterNextRender(() => this.observeComposer());
  }

  private readonly reloadCurrentWindow = () => this.reloadViewport(this.timeline.hideMembershipMessages());

  captureWindow() {
    const page = this.conversation.page();
    this.renderedWindow = page ? { entry: this.scope.entryKey(), rows: this.timeline.rows(), page } : undefined;
  }

  clearWindow() {
    this.renderedWindow = undefined;
  }

  private renderedWindow?: {
    entry: ConversationEntry;
    rows: ReturnType<ConversationTimeline['rows']>;
    page: MessageRange;
  };
  readonly dateColliding = signal(false);
  readonly hiddenDateKey = signal<string | number | undefined>(undefined);
  readonly visibleDate = signal<string | undefined>(undefined);

  windowActivityChanged() {
    if (!this.scope.active()) return;
    this.reads.cancelReadPause();
    if (this.positioning.windowPausesFollowing()) this.positioning.pauseFollowing();
    else void this.trackScroll();
  }

  /** Publish the composer height so page overlays can sit above it. */
  private observeComposer() {
    const footer = this.view.composerFooter().nativeElement;
    const resize = new ResizeObserver(() => {
      this.hostElement.nativeElement.style.setProperty('--app-footer-height', `${footer.offsetHeight}px`);
    });
    resize.observe(footer);
    this.destroyRef.onDestroy(() => resize.disconnect());
  }

  private async observeResize() {
    const scroll = await this.view.content()?.getScrollElement();
    if (!scroll || this.destroyRef.destroyed) return;
    let entry = this.scope.entryKey();
    const contentTop = () => scroll.getBoundingClientRect().top - document.body.getBoundingClientRect().top;
    let top = contentTop();
    const resize = new ResizeObserver(() => {
      if (!this.scope.isCurrent()) return;
      const nextTop = contentTop();
      const offset = entry === this.scope.entryKey() ? nextTop - top : 0;
      entry = this.scope.entryKey();
      top = nextTop;
      if (this.positioning.position() || this.view.forwardCovered()) return;
      const scrollTop = scroll.scrollTop;
      if (this.positioning.automaticScrollPaused()) this.positioning.pauseFollowing();
      if (
        this.positioning.followingLatest() &&
        this.positioning.atBottom() &&
        this.conversation.atLatest() &&
        this.positioning.contentGeometry?.followingBottom !== false &&
        !this.readingScrollMoved(scrollTop, Math.max(0, scroll.scrollHeight - scroll.clientHeight))
      ) {
        scroll.scrollTop = scroll.scrollHeight;
      } else if (offset) {
        // A changing header moves the viewport; keep messages at their screen positions.
        scroll.scrollTop += offset;
      }
      this.compensateReadingScroll(scroll.scrollTop - scrollTop);
      this.selection.compensateScroll(scroll.scrollTop - scrollTop);
      void this.trackScroll();
    });
    resize.observe(scroll);
    resize.observe(this.view.messageContent().nativeElement);
    const inputs = new AbortController();
    const content = this.view.contentElement()?.nativeElement;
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

  async trackScroll(fromScrollEvent = false) {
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
    return this.measureScroll(scroll, fromScrollEvent);
  }

  measureScroll(scroll: HTMLElement, fromScrollEvent: boolean, leaving = false, entry = this.scope.entryKey()) {
    const previous = this.positioning.contentGeometry;
    const height = scroll.clientHeight;
    const scrollHeight = scroll.scrollHeight;
    const maxTop = Math.max(0, scrollHeight - height);
    const incomingTop = Math.min(maxTop, Math.max(0, scroll.scrollTop));
    const readingMoved = this.readingScrollMoved(incomingTop, maxTop);
    const userScrolled = fromScrollEvent && readingMoved;
    // Native movement can still belong to the old window while the replacement awaits render.
    const stale = !this.timeline.rowsRendered();
    const rendered = stale ? this.renderedWindow : undefined;
    if (stale && (!userScrolled || rendered?.entry !== entry)) return;
    if (userScrolled) this.positioning.onUserScroll(this.reloadCurrentWindow);
    const provisional = stale || this.conversation.provisional();
    if (
      !stale &&
      previous?.entry === entry &&
      (previous.height !== scrollHeight || previous.viewportHeight !== height) &&
      !this.positioning.position()
    ) {
      if (this.positioning.automaticScrollPaused()) this.positioning.pauseFollowing();
      if (
        !readingMoved &&
        this.positioning.followingLatest() &&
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
    this.positioning.atBottom.set(atBottom);
    const loading = this.conversation.loading() && !provisional;
    const page = this.conversation.page();
    const atWindowTail =
      atBottom && (rendered ? rendered.page.newerCursor == null : !!page && page.newerCursor == null);
    const atLatest = atWindowTail && !provisional && !loading;
    if (!this.scope.entered || this.positioning.position() || !this.positioning.viewportConfirmed()) return bounds;
    const rows = rendered?.rows ?? this.timeline.rows();
    const viewport = scroll.getBoundingClientRect();
    const allElements = this.view.messageElements();
    const first = this.timeline.firstVisibleRow(viewport.top);
    const geometryAnchor = allElements[first]?.nativeElement;
    const anchorRect = geometryAnchor?.getBoundingClientRect();
    this.compensateReadingScroll(currentTop - incomingTop);
    if (
      userScrolled ||
      (this.positioning.followMode() === FollowMode.Paused &&
        !provisional &&
        !loading &&
        !this.positioning.automaticScrollPaused())
    )
      this.positioning.setReadingMode(atLatest ? FollowMode.Following : FollowMode.Reading);
    this.positioning.contentGeometry =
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
            followingBottom: this.positioning.followingLatest() && atLatest,
          }
        : undefined;
    if ((this.document.hidden && !leaving) || this.panels.covered()) return bounds;

    const bottomLow = viewportBottomRow(allElements, viewport.bottom);
    const cachedTail = provisional && !userScrolled ? this.positioning.visibleScrollAnchor?.resumeAfter : undefined;
    this.positioning.viewport = this.measureReadingViewport(rows, first, bottomLow, viewport, anchorRect?.bottom);
    if (cachedTail != null && this.positioning.viewport)
      this.positioning.viewport.anchor = { ...this.positioning.viewport.anchor, resumeAfter: cachedTail };
    if (userScrolled) {
      this.positioning.viewingJumpTarget = false;
      this.readingScroll = { scroll, top: currentTop, until: performance.now() + READING_SCROLL_INTENT_MS };
      if (atLatest) this.positioning.recordLatest(entry);
      else {
        const anchor = this.positioning.visibleScrollAnchor;
        if (atWindowTail && this.positioning.viewport && anchor?.visibleThrough != null) {
          // A read acknowledgement can retire the bookmark before calibration finishes.
          this.positioning.viewport.anchor = { ...anchor, resumeAfter: anchor.visibleThrough };
          this.positioning.recordContinuation(entry, anchor.visibleThrough);
        } else {
          this.positioning.resumeAfter = undefined;
          if (anchor && this.positioning.rememberReadingPosition()) {
            const { messageId, offset } = anchor;
            this.positioning.stageReadingPosition(entry, { messageId, offset });
          }
        }
        const replacement = this.positioning.replacement;
        if (replacement) replacement.manual = this.positioning.visibleScrollAnchor;
      }
    }
    if (stale) {
      const anchor = this.positioning.visibleScrollAnchor;
      if (!anchor || !rendered || !page) return;
      const uncovered = this.conversation.retainUncoveredViewport(rendered.page, anchor);
      // A retained parent resumes its provisional range on return from a thread.
      if (leaving && !this.document.hidden) return;
      if (uncovered) void this.reloadViewport(this.timeline.hideMembershipMessages(), anchor);
      else this.positioning.restorePosition(anchor);
      return;
    }
    if (loading) return bounds;
    const departing = leaving ? entry : undefined;
    if (viewport.height > 0 && this.reads.canObserveReadProgress(departing))
      this.reads.observeReadProgress(scroll, viewport, first, bottomLow, currentTop, departing);
    else this.reads.cancelReadPause();
    if (leaving) return bounds;

    bounds.measured = true;
    this.updateStickyAvatar(bottomLow, viewport.bottom);
    if (this.selection.selecting()) {
      this.selection.trackSelectionScroll(first, Math.min(bottomLow, rows.length - 1), viewport, fromScrollEvent, {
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
    const row = this.timeline.rows()[index];
    const offset =
      this.stickyAvatarsEnabled() && row
        ? stickyAvatarOffset(this.view.messageElements()[index]?.nativeElement, viewportBottom, row.first)
        : undefined;
    // Retain the hidden avatar so reappearing within the same group reuses its loaded image.
    if (offset != null) this.stickySender.set(row.message.sender);
    this.stickyRow.set(offset != null ? index : undefined);
    this.stickyOffset.set(offset ?? 0);
  }

  private measureReadingViewport(
    rows: ReturnType<ConversationTimeline['rows']>,
    first: number,
    bottomRow: number,
    viewport: DOMRect,
    firstBottom?: number,
  ): ReadingViewport | undefined {
    const elements = this.view.messageElements();
    let last = Math.min(bottomRow, rows.length - 1);
    if (last >= first && elements[last].nativeElement.getBoundingClientRect().top >= viewport.bottom) last--;
    while (last >= first && !rows[last].confirmed) last--;
    const visibleThrough = last >= first ? this.timeline.readThrough(rows[last])?.id : undefined;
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

  private noteReadingScroll(event: Event, scroll: HTMLElement) {
    if (this.scope.leaving) return;
    if (event instanceof WheelEvent && event.ctrlKey) return;
    if (
      event instanceof KeyboardEvent &&
      !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
    )
      return;
    if (
      event.type === 'pointerdown' &&
      event.target !== this.view.contentElement()?.nativeElement &&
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

  compensateReadingScroll(delta: number) {
    if (this.readingScroll && delta) this.readingScroll.top = Math.max(0, this.readingScroll.top + delta);
  }

  readingScrollMoved(top: number, maxTop: number) {
    const reading = this.readingScroll;
    return (
      reading != null &&
      reading.until > performance.now() &&
      Math.min(maxTop, reading.top) !== Math.min(maxTop, Math.max(0, top))
    );
  }

  endReadingScroll() {
    this.readingScroll = undefined;
  }

  measurePendingReadingScroll(leaving = false, entry = this.scope.entryKey()) {
    // Native scrolling can move before Ionic delivers ionScroll to the page.
    const scroll = this.readingScroll?.scroll;
    if (
      scroll &&
      (leaving ? this.scope.active() : this.scope.isCurrent()) &&
      !this.view.forwardCovered() &&
      this.readingScrollMoved(scroll.scrollTop, Math.max(0, scroll.scrollHeight - scroll.clientHeight))
    )
      this.measureScroll(scroll, true, leaving, entry);
  }

  flushReadingPosition() {
    this.measurePendingReadingScroll(true);
    this.positioning.saveReadingPosition();
  }

  private updateFloatingDate(first: number, viewportTop: number) {
    const floating = this.view.floatingDate().nativeElement;
    const floatingTop = viewportTop + floating.offsetTop;
    const floatingBottom = floatingTop + floating.offsetHeight;
    const overlapMargin = 1;
    const dates = this.view.dateSeparators();
    let dateLow = 0,
      dateHigh = dates.length;
    while (dateLow < dateHigh) {
      const mid = (dateLow + dateHigh) >>> 1;
      if (dates[mid].nativeElement.getBoundingClientRect().bottom < floatingTop - overlapMargin) dateLow = mid + 1;
      else dateHigh = mid;
    }
    const nextDate = dates[dateLow]?.nativeElement.getBoundingClientRect();
    this.dateColliding.set(!!nextDate && nextDate.top <= floatingBottom + overlapMargin);
    const rows = this.timeline.rows();
    let dateRow = first;
    while (dateRow > 0 && !rows[dateRow]?.dateBreak) dateRow--;
    this.hiddenDateKey.set(rows[dateRow]?.key);
  }
}
