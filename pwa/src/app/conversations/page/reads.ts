import { DOCUMENT } from '@angular/common';
import { computed, inject, linkedSignal, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { type MessageResponse } from '../../../generated/models';
import { type SnowflakeID } from '../../api/snowflake-id';
import { ChatStore, unreadHistoryBoundary } from '../../chats/chat-store';
import { MAX_UNREAD } from '../../chats/unread-events';
import { isMembershipMessage } from '../../messages/system-message';
import { isAppForeground } from '../../pwa/app-foreground';
import { SessionStore } from '../../session/session-store';
import { Preferences } from '../../settings/preferences';
import { ConversationStore } from '../conversation-store';
import { viewportBottomRow } from '../message-rows';
import { ReadingPositions } from '../reading-positions';
import { type ConversationPosition } from './position';
import { type ConversationEntry, type ConversationScope } from './scope';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';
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

const READ_PAUSE_MS = 1000;
const CAPPED_READ_INTERVAL = 100;
interface ReadProgress {
  entry: ConversationEntry;
  uid: number;
  message: ReadTarget;
}

/** Track ordinary unread coverage and submit read progress for the current visit. */
export class ConversationReads {
  private readonly session = inject(SessionStore);
  private readonly preferences = inject(Preferences);
  private readonly conversation = inject(ConversationStore);
  private readonly chatInfo = inject(ChatStore);
  private readonly readingPositions = inject(ReadingPositions);
  private readonly document = inject(DOCUMENT);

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
  // A read acknowledgement can advance the cursor before its count is recalibrated.
  // Keep the previous pair together during that gap so the badge doesn't flash back.
  private readonly downReadBase = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (entry, previous): UnreadBase => {
      const { chatId, threadId } = entry;
      const count = this.chatInfo.unreadCount(chatId, threadId);
      const boundary = this.chatInfo.unreadBoundary(chatId, threadId);
      const submitted = this.submittedRead();
      if (
        count > 0 &&
        previous?.source === entry &&
        submitted?.entry === entry &&
        submitted.uid === this.scope.accountUid() &&
        !this.chatInfo.cachedReadState(chatId, threadId)
      )
        return previous.value;
      return { count, boundary };
    },
  });
  // Pending and submitted reads share one local index for this visit.
  private readonly readProgress = computed(() => this.pendingRead() ?? this.submittedRead());
  private readonly localRead = linkedSignal({
    source: () => ({ progress: this.readProgress(), hidden: this.timeline.hideMembershipMessages() }),
    computation: ({ progress, hidden }, previous): ReadCoverage | undefined => {
      if (!progress || progress.entry !== this.scope.entryKey() || progress.uid !== this.scope.accountUid()) return;
      const last = previous?.source.progress;
      const prior =
        last?.entry === progress.entry && last.uid === progress.uid && previous?.source.hidden === hidden
          ? previous.value
          : undefined;
      if (this.conversation.provisional() || this.conversation.loading()) return prior;
      return readCoverage(
        progress.message.id,
        {
          ids: this.timeline.readableIds(),
          olderCursor: this.timeline.olderCursor(),
          atLatest: this.conversation.atLatest(),
        },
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
  readonly unreadBoundary = computed(() => this.downUnread().boundary);
  readonly unreadStartId = computed(() => this.timeline.firstUnreadAfter(this.unreadBoundary()));
  readonly unreadCount = computed(() => this.downUnread().count);

  constructor(
    private readonly view: Pick<ConversationView, 'messageElements'>,
    private readonly scope: ConversationScope,
    private readonly timeline: ConversationTimeline,
    private readonly positioning: ConversationPosition,
  ) {
    // A recall and a concurrent arrival may leave the shared total unchanged.
    this.chatInfo.unreadSync.changes$.pipe(takeUntilDestroyed()).subscribe((states) => {
      if (
        this.calibratingRecall() &&
        states.some(
          (state) => state.chatId === this.scope.id() && (state.threadId ?? undefined) === this.scope.threadId(),
        )
      )
        this.calibratingRecall.set(false);
    });
  }

  readEntryBoundary(entry: ConversationEntry, remember: boolean) {
    // Share an in-flight lookup. A new resume must still consult the store for corrected cursors.
    const current = this.timeline.entryBoundary();
    if (current instanceof Promise) return current;
    const uid = this.session.user()?.uid;
    const sameVisit = () => this.scope.entryKey() === entry && this.session.user()?.uid === uid;
    const boundary = this.resolveReadBoundary(entry, remember, sameVisit);
    this.timeline.entryBoundary.set(boundary);
    if (boundary instanceof Promise) {
      void boundary.then((id) => {
        if (this.timeline.entryBoundary() === boundary) this.timeline.entryBoundary.set(id);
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

  canObserveReadProgress(departing?: ConversationEntry) {
    // The router may already point at the next chat while the old rows are still visible.
    return (
      this.scope.entered &&
      this.positioning.viewportConfirmed() &&
      !this.scope.leaving &&
      (departing
        ? this.scope.active() && this.chatInfo.isAccessible(departing.chatId, departing.threadId)
        : this.scope.isCurrent() && this.scope.accessible()) &&
      !this.positioning.position() &&
      !this.positioning.pendingNavigation() &&
      !this.positioning.viewingJumpTarget &&
      this.timeline.rowsRendered() &&
      !!this.conversation.page() &&
      !this.conversation.provisional() &&
      !this.conversation.loading() &&
      !(this.timeline.entryBoundary() instanceof Promise) &&
      isAppForeground(this.document) &&
      !this.positioning.messagesCovered()
    );
  }

  observeReadProgress(
    scroll: HTMLElement,
    viewport: DOMRect,
    first: number,
    bottomRow: number,
    top: number,
    departing?: ConversationEntry,
  ) {
    const uid = this.session.user()?.uid;
    if (uid == null) return;
    const entry = departing ?? this.scope.entryKey();
    const acknowledged = this.observeAcknowledgedRead(entry);
    const rows = this.timeline.rows();
    const elements = this.view.messageElements();
    let end = Math.min(bottomRow + 1, rows.length);
    if (end > first && elements[end - 1].nativeElement.getBoundingClientRect().top >= viewport.bottom) end--;
    if (first < end && elements[first].nativeElement.getBoundingClientRect().bottom <= viewport.top) first = end;

    let visible: MessageResponse | undefined;
    let visibleIndex = end - 1;
    for (let index = end - 1; index >= first; index--) {
      const message = this.timeline.readThrough(rows[index]);
      if (!this.timeline.readableMessage(entry, message)) continue;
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
      if (this.positioning.returnMessageIds().some((target) => target <= id))
        this.positioning.returnMessageIds.update((ids) => ids.filter((target) => target > id));
      const pending = this.pendingRead();
      const submitted = this.submittedRead();
      const advanced =
        (acknowledged == null || id > acknowledged) &&
        (!submitted || submitted.entry !== entry || submitted.uid !== uid || id > submitted.message.id) &&
        (!pending || pending.entry !== entry || pending.uid !== uid || id > pending.message.id);
      if (advanced) {
        // Rows between the first visible row and the last visible end also end in the viewport.
        for (let index = first; index <= visibleIndex; index++) {
          const message = this.timeline.readThrough(rows[index]);
          if (!this.timeline.readableMessage(entry, message)) continue;
          if ((submitted && message.id <= submitted.message.id) || (acknowledged != null && message.id <= acknowledged))
            continue;
          const group = rows[index].blockedGroup;
          if (group && !group.expanded) {
            for (const item of group.messages) {
              if (this.timeline.readableMessage(entry, item)) this.readTargets.observe(item);
            }
          } else this.readTargets.observe(message);
        }
        this.pendingRead.set({ entry, uid, message: visible });
      }
      // Capture the window now, even if a jump replaces it before the next render.
      const coverage = advanced && !departing ? this.localRead() : undefined;
      if (this.pendingRead() && this.conversation.atLatest() && visible.id === this.timeline.lastReadableId(entry)) {
        if (
          this.positioning.followingLatest() &&
          this.positioning.atBottom() &&
          this.positioning.resumeAfter !== id &&
          (acknowledged == null || id > acknowledged)
        )
          this.positioning.recordContinuation(entry, id);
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
        const elements = this.view.messageElements();
        if (!this.canObserveReadProgress() || bounds.height <= 0) {
          this.cancelReadPause();
          return;
        }
        const top = Math.max(0, Math.min(scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight));
        this.observeReadProgress(
          scroll,
          bounds,
          this.timeline.firstVisibleRow(bounds.top),
          viewportBottomRow(elements, bounds.bottom),
          top,
        );
        if (this.readPause === pause) this.flushReadProgress();
      }, READ_PAUSE_MS);
      this.readPause = pause;
    }
  }

  arrived(message: MessageResponse) {
    if (
      this.timeline.readableMessage(this.scope.entryKey(), message) &&
      !(this.timeline.hideMembershipMessages() && isMembershipMessage(message))
    ) {
      const progress = this.readProgress();
      if (progress)
        this.localRead.update((coverage) => coverage && includeArrival(coverage, progress.message.id, message.id));
    }
  }

  acknowledged(rewound?: boolean) {
    if (rewound) this.resetReadProgress();
    else if (this.chatInfo.unreadSync.isFresh(this.scope.entryKey())) this.calibratingRecall.set(false);
    this.observeAcknowledgedRead();
  }

  private observeAcknowledgedRead(entry = this.scope.entryKey()) {
    const cursor = this.chatInfo.lastReadMessageId(entry.chatId, entry.threadId);
    if (this.positioning.resumeAfter != null && cursor != null && this.positioning.rememberReadingPosition()) {
      this.positioning.resumeAfter = this.readingPositions.acknowledge(entry, this.positioning.resumeAfter, cursor);
      if (this.positioning.resumeAfter == null && this.positioning.pendingReadingPosition?.entry === entry)
        this.positioning.stageReadingPosition(entry, undefined);
    }
    if (this.acknowledgedReadId != null && (cursor == null || cursor < this.acknowledgedReadId))
      this.resetReadProgress();
    this.acknowledgedReadId = cursor;
    return cursor;
  }

  cancelReadPause() {
    clearTimeout(this.readPause);
    this.readPause = undefined;
  }

  recallReadProgress(ids: ReadonlySet<SnowflakeID>) {
    const pending = this.pendingRead();
    if (!pending && !this.submittedRead()) return;
    if (!this.chatInfo.unreadSync.isFresh(this.scope.entryKey())) this.calibratingRecall.set(true);
    this.localRead.update((coverage) => coverage && excludeRecalled(coverage, ids));
    if (!pending) return;
    const message = this.readTargets.recall(ids);
    if (ids.has(pending.message.id)) this.pendingRead.set(message && { ...pending, message });
  }

  invalidateReadCoverage() {
    this.calibratingRecall.set(false);
    this.localRead.set(undefined);
    this.readTargets.clear();
  }

  resetReadProgress() {
    this.cancelReadPause();
    this.invalidateReadCoverage();
    this.pendingRead.set(undefined);
    this.submittedRead.set(undefined);
    this.acknowledgedReadId = undefined;
    this.lastReadAttemptId = undefined;
    this.readViewport = undefined;
  }

  flushReadProgress() {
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
}
