import { DOCUMENT } from '@angular/common';
import { computed, DestroyRef, inject, linkedSignal, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { timer } from 'rxjs';
import { type SnowflakeID } from '../../api/snowflake-id';
import { ChatStore } from '../../chats/chat-store';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { scrollActivity } from '../../scrolling/scroll-activity';
import { SessionStore } from '../../session/session-store';
import { ChatOpenPosition } from '../../settings/chat-open-position';
import { Preferences } from '../../settings/preferences';
import { ConversationTargetKind, type ConversationTarget } from '../conversation-navigation';
import { ConversationStore, LoadResult, PageDirection } from '../conversation-store';
import { type MessageAnchor } from '../conversation-window';
import { ReadingPositions, type ReadingPosition } from '../reading-positions';
import { type ConversationEntry, type ConversationScope } from './scope';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';

export const enum PositionKind {
  Bottom,
  Latest,
  Unread,
  Message,
  Reaction,
  Anchor,
  Row,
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

export const enum FollowMode {
  Following,
  Paused,
  Reading,
}

export enum NavigationOrigin {
  Down,
  Pinned,
  Reaction,
  Mention,
  Reply,
}

export type NavigationTarget = (ConversationTarget | { type: ConversationTargetKind.Unread }) & {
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

export class PositioningTask {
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
export type ViewportAnchor = MessageAnchor & {
  type: PositionKind.Anchor;
  alignFallbackToTop?: boolean;
  topInset?: number;
  throughId?: SnowflakeID;
  skipDeleted?: boolean;
};
export type ViewportPosition = { type: PositionKind.Bottom; pausedAnchor?: ViewportAnchor } | ViewportAnchor;

export interface ViewportReplacement {
  manual?: ViewportPosition;
  paused?: ViewportAnchor;
}

export interface ReadingViewport {
  anchor: ViewportAnchor;
  nonMembershipAnchor?: ViewportAnchor;
}

export type ScrollPosition =
  | (ViewportPosition & { lastRequestedCursor?: SnowflakeID })
  | { type: PositionKind.Row; key: string; topInset: number }
  | { type: PositionKind.Latest }
  | { type: PositionKind.Follow }
  | { type: PositionKind.Unread; boundary: SnowflakeID; divider: boolean; lastRequestedCursor?: SnowflakeID }
  | { type: PositionKind.Message | PositionKind.Reaction; messageId: SnowflakeID };

/** Positioning tasks, follow mode and the reading position retained across visits. */
export class ConversationPosition {
  private readonly panels = inject(PanelNavigation);
  private readonly session = inject(SessionStore);
  private readonly preferences = inject(Preferences);
  private readonly conversation = inject(ConversationStore);
  private readonly chatInfo = inject(ChatStore);
  private readonly readingPositions = inject(ReadingPositions);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);

  readonly scrolling = scrollActivity();
  readonly followMode = signal(FollowMode.Following);

  constructor(
    private readonly view: Pick<ConversationView, 'contentElement' | 'forwardCovered'>,
    private readonly scope: ConversationScope,
    private readonly timeline: ConversationTimeline,
  ) {}

  shouldFollowArrival() {
    if (this.automaticScrollPaused()) this.pauseFollowing();
    return (
      this.followingLatest() &&
      this.atBottom() &&
      this.conversation.atLatest() &&
      !this.conversation.provisional() &&
      this.contentGeometry?.followingBottom !== false &&
      !this.pendingNavigation() &&
      !this.position()
    );
  }

  clearGeometry() {
    this.viewport = undefined;
    this.resumeAfter = undefined;
    this.contentGeometry = undefined;
  }

  resetViewport() {
    this.viewingJumpTarget = false;
    this.clearGeometry();
    this.followMode.set(FollowMode.Following);
    this.replacement = undefined;
  }

  retainConversation() {
    const pending = this.task()?.position();
    if (this.viewingJumpTarget || pending?.type === PositionKind.Message || pending?.type === PositionKind.Reaction)
      return;
    const atBottom = this.atBottom() && this.followingLatest() && this.conversation.atLatest();
    this.conversation.retainRecent(atBottom ? undefined : this.visibleScrollAnchor, {
      atBottom,
      resumeAfter: this.rememberReadingPosition() ? this.resumeAfter : undefined,
    });
  }

  restoreRecent() {
    const recent = this.conversation.takeRecent(this.timeline.hideMembershipMessages());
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
  }

  setReadingMode(mode: FollowMode) {
    this.followMode.set(mode === FollowMode.Following && this.automaticScrollPaused() ? FollowMode.Paused : mode);
  }

  followingLatest() {
    return this.followMode() === FollowMode.Following;
  }

  contentGeometry?: {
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
  readonly task = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (): PositioningTask | undefined => undefined,
  });
  retryAction?: (() => void) | { target: NavigationTarget; position: ScrollPosition };
  // Recovery belongs to the window. A jump can suspend it without consuming it.
  private readonly viewportState = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (): ViewportState => ({ phase: ViewportPhase.Pending }),
  });
  readonly viewportConfirmed = computed(() => this.viewportState().phase === ViewportPhase.Confirmed);
  readonly layout = signal<ScrollPosition | undefined>(undefined);
  readonly position = computed(() => {
    const task = this.task();
    const active = task?.position() ?? this.layout();
    if (active || (!this.conversation.provisional() && (task?.pending() || this.conversation.loading()))) return active;
    const state = this.viewportState();
    return state.phase === ViewportPhase.Restoring ? state.position : undefined;
  });

  awaitViewport() {
    this.viewportState.set({ phase: ViewportPhase.Pending });
  }

  confirmViewport() {
    this.viewportState.set({ phase: ViewportPhase.Confirmed });
  }

  restorePosition(position: ScrollPosition) {
    this.layout.set(undefined);
    this.viewportState.set({ phase: ViewportPhase.Restoring, position });
  }

  adjustLayout(position: ScrollPosition) {
    this.layout.set(position);
  }

  place(position: ScrollPosition, task: PositioningTask) {
    if (!this.viewportConfirmed() && task.target.type === ConversationTargetKind.Resume) this.restorePosition(position);
    else this.layout.set(undefined);
    task.place(position);
  }

  resetPositioning() {
    this.task.set(undefined);
    this.retryAction = undefined;
    this.layout.set(undefined);
  }

  clearPosition() {
    const task = this.task();
    if (task?.position()) task.finish();
    this.layout.set(undefined);
  }

  replacement?: ViewportReplacement;
  viewport?: ReadingViewport;

  get visibleScrollAnchor() {
    return this.viewport?.anchor;
  }

  resumeAfter?: SnowflakeID;
  viewingJumpTarget = false;
  pendingReadingPosition?: { entry: ConversationEntry; uid: number; position: ReadingPosition | undefined };
  readonly atBottom = signal(true);
  readonly returnMessageIds = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (): SnowflakeID[] => [],
  });
  readonly navigatingDown = computed(() => this.loadingNavigation()?.origin === NavigationOrigin.Down);
  readonly navigatingReply = computed(() => this.loadingNavigation()?.origin === NavigationOrigin.Reply);

  readonly pendingNavigation = computed(() => {
    const task = this.task();
    return task?.pending() ? task.target : undefined;
  });
  readonly loadingNavigation = computed(() => {
    const task = this.task();
    if (!task?.loading()) return;
    const loading = task.position()
      ? this.conversation.pagingDirection() === PageDirection.Newer
      : this.conversation.loading();
    return loading ? task.target : undefined;
  });
  readonly explicitNavigation = computed(() => {
    const target = this.pendingNavigation();
    return target && target.type !== ConversationTargetKind.Resume ? target : undefined;
  });
  readonly attentionSpinner = linkedSignal({
    source: this.loadingNavigation,
    computation: (): NavigationOrigin | undefined => undefined,
  });

  scheduleAttentionSpinner(target: NavigationTarget, startedAt?: number) {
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

  continuationAnchor(entry: ConversationEntry, after: SnowflakeID): ViewportAnchor | undefined {
    const cursor = this.chatInfo.lastReadMessageId(entry.chatId, entry.threadId);
    this.resumeAfter = this.readingPositions.acknowledge(entry, after, cursor);
    if (this.resumeAfter != null) return { type: PositionKind.Anchor, messageId: after, resumeAfter: after };
    return undefined;
  }

  windowPausesFollowing() {
    return this.document.hidden || (this.preferences.pauseFollowingOnBlur() && !this.document.hasFocus());
  }

  automaticScrollPaused() {
    return this.windowPausesFollowing() || this.messagesCovered();
  }

  messagesCovered() {
    return this.view.forwardCovered() || this.panels.coversMessages(this.view.contentElement()?.nativeElement);
  }

  onUserScroll(reload: () => void) {
    const position = this.position();
    this.confirmViewport();
    if (typeof this.retryAction !== 'function') this.retryAction = undefined;
    // A resume can still calibrate the window around the user's new viewport.
    // An explicit jump would replace those rows, so cancel its read as well.
    if (this.explicitNavigation()) {
      this.task.set(undefined);
      this.conversation.cancelLoading();
      this.replacement = this.conversation.provisional() ? {} : undefined;
      this.retryAction = reload;
    }
    if (position) this.clearPosition();
  }

  pauseFollowing() {
    if (this.followingLatest()) this.followMode.set(FollowMode.Paused);
    if (this.position()?.type === PositionKind.Follow) this.clearPosition();
  }

  pausedReadingAnchor() {
    const covered = this.automaticScrollPaused();
    if (covered) this.pauseFollowing();
    return covered || this.followMode() === FollowMode.Paused ? this.visibleScrollAnchor : undefined;
  }

  rememberReadingPosition() {
    return this.preferences.chatOpenPosition() === ChatOpenPosition.LastReading;
  }

  recordLatest(entry: ConversationEntry) {
    const last = this.timeline.lastReadableId(entry);
    const acknowledged = this.chatInfo.lastReadMessageId(entry.chatId, entry.threadId);
    const replacement = this.replacement;
    if (replacement) replacement.manual = { type: PositionKind.Bottom };
    this.viewingJumpTarget = false;
    this.recordContinuation(entry, last != null && (acknowledged == null || acknowledged < last) ? last : undefined);
  }

  recordContinuation(entry: ConversationEntry, after?: SnowflakeID) {
    this.resumeAfter = after;
    if (this.rememberReadingPosition()) this.stageReadingPosition(entry, after == null ? undefined : { after });
  }

  stageReadingPosition(entry: ConversationEntry, position: ReadingPosition | undefined) {
    const uid = this.session.user()?.uid;
    if (uid == null) return;
    this.pendingReadingPosition = { uid, entry, position };
    if (this.scrolling.idle()) this.saveReadingPosition();
  }

  saveReadingPosition() {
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
}
