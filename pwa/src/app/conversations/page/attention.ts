import { DOCUMENT } from '@angular/common';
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
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { at, heartOutline } from 'ionicons/icons';
import { firstValueFrom, Subject, takeUntil, timer } from 'rxjs';
import {
  GroupKind,
  type MessageResponse,
  type NotificationPayload,
  NotificationType,
  type ReactionSummary,
} from '../../../generated/models';
import { RpcApi } from '../../../generated/rpc-api';
import { RpcTransportError } from '../../api/rpc-error';
import { type SnowflakeID } from '../../api/snowflake-id';
import { ChatStore } from '../../chats/chat-store';
import { visibleReactions } from '../../messages/reaction-state';
import { SessionStore } from '../../session/session-store';
import { ConversationTargetKind } from '../conversation-navigation';
import { ConversationStore, LoadResult } from '../conversation-store';
import { coversMessage, type MessageRange } from '../conversation-window';
import { ReactionVisibility } from '../reaction-visibility';
import { type ConversationPosition, NavigationOrigin, type NavigationTarget } from './position';
import { type ConversationEntry, type ConversationScope } from './scope';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';

enum SnapshotState {
  Unknown,
  Invalidated,
  Current,
}

enum ReactionState {
  Notified,
  Pending,
  Viewed,
}

type ReactionTarget = {
  state: ReactionState;
  // A notification identifies only its actor. A loaded summary supersedes that hint.
  source?: ReactionSummary[] | number;
};

/** Mention and reaction jump sessions, including reaction visibility and acknowledgement. */
export class ConversationAttention {
  private readonly session = inject(SessionStore);
  private readonly conversation = inject(ConversationStore);
  private readonly chatInfo = inject(ChatStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly api = inject(RpcApi);
  private readonly document = inject(DOCUMENT);

  // Unread lists only contain IDs. Keep unknown targets until an ordinary jump loads them.
  private readonly loadedTargets = computed(
    () => new Map(this.conversation.items().map((message) => [message.id, message])),
  );
  readonly reactionIcon = heartOutline;
  // Keep each target's last known summary when its row leaves the window.
  private readonly reactions = linkedSignal({
    source: () => (this.scope.blockedGroupUsers()?.size ? this.conversation.items() : undefined),
    computation: (messages, previous): Map<SnowflakeID, ReactionTarget> => {
      const targets = previous?.value ?? new Map<SnowflakeID, ReactionTarget>();
      if (!messages || !targets.size) return targets;
      let next = targets;
      for (const { id, reactions } of messages) {
        const target = targets.get(id);
        if (!target || target.state === ReactionState.Viewed || target.source === reactions) continue;
        if (next === targets) next = new Map(targets);
        next.set(id, { ...target, source: reactions });
      }
      return next;
    },
  });
  private readonly reactionTargets = computed(() => {
    const blocked = this.scope.blockedGroupUsers();
    const ids: SnowflakeID[] = [];
    for (const [id, { state, source }] of this.reactions()) {
      if (state !== ReactionState.Pending) continue;
      if (
        blocked?.size &&
        (typeof source === 'number' ? blocked.has(source) : source?.length && !visibleReactions(source, blocked).length)
      )
        continue;
      ids.push(id);
    }
    return ids.sort((a, b) => b - a);
  });
  readonly reactionRemaining = computed(() => this.reactionTargets().length);
  readonly canJumpReaction = computed(() => this.scope.active() && this.reactionRemaining() > 0);
  readonly mentionIcon = at;
  private readonly mentionJumpIds = signal<SnowflakeID[]>([]);
  private readonly mentionTargets = computed(() => {
    const ids = this.mentionJumpIds();
    const blocked = this.scope.blockedGroupUsers();
    if (!ids.length || !blocked?.size) return ids;
    const messages = this.loadedTargets();
    return ids.filter((id) => {
      const uid = messages.get(id)?.sender.uid ?? this.chatInfo.knownSender(id);
      return uid == null || !blocked.has(uid);
    });
  });
  readonly mentionRemaining = computed(() => this.mentionTargets().length);
  readonly canJumpMention = computed(
    () => this.scope.active() && this.scope.mentionsEnabled() && this.mentionRemaining() > 0,
  );
  private reactionSessionEntered = false;
  private reactionRequest?: { again: boolean };
  private reactionReadThrough?: string;
  private reactionAck?: Promise<number | undefined>;
  private reactionVisibility?: ReactionVisibility;
  private reactionSnapshot = SnapshotState.Unknown;
  private mentionRequest?: { cancel: Subject<void>; promise: Promise<void> };
  private mentionSnapshot = SnapshotState.Unknown;
  private readonly dismissedMentions = new Set<SnowflakeID>();

  constructor(
    private readonly view: Pick<ConversationView, 'content' | 'messageElements' | 'readingCovered'>,
    private readonly scope: ConversationScope,
    private readonly timeline: ConversationTimeline,
    private readonly positioning: ConversationPosition,
    private readonly goTo: (target: NavigationTarget, startedAt: number) => Promise<LoadResult | undefined>,
  ) {
    afterNextRender(() => void this.observeReactionVisibility());
    afterRenderEffect({ read: () => this.syncReactionVisibility() });
    // The last unknown target can become hidden after the visible ones were read.
    effect(() => {
      if (!this.reactionRemaining() && this.hasReactionState(ReactionState.Pending))
        untracked(() => void this.completeReactionViewing());
    });
    effect(() => {
      if (this.view.readingCovered()) {
        // Retain the session and jump targets; discard the covered snapshot until the panel closes.
        this.pauseVisibility();
        if (this.reactionSnapshot === SnapshotState.Current) this.reactionSnapshot = SnapshotState.Unknown;
        this.reactionRequest = undefined;
      } else if (this.scope.entered) untracked(() => void this.enterReactionSession());
    });
  }

  enter() {
    void this.enterReactionSession();
    void this.enterMentionSession();
  }

  reset(retain = false) {
    this.resetReactionSession();
    this.resetMentionSession(retain);
  }

  pauseVisibility() {
    this.reactionVisibility?.watch(new Map());
  }

  notify({ actorUid, messageId, notificationType }: NotificationPayload) {
    const blocked = this.scope.blockedGroupUsers()?.has(actorUid);
    if (notificationType === NotificationType.reaction) {
      const targets = this.reactions();
      const target = targets.get(messageId);
      // A blocked notification cannot disprove an earlier visible or unknown reaction.
      if (blocked && (target?.state === ReactionState.Pending || target?.source != null)) return;
      // Only a snapshot can rearm a viewed target. The notification belongs to a later boundary.
      const state = target?.state ?? ReactionState.Notified;
      this.reactions.set(new Map(targets).set(messageId, { state, source: actorUid }));
      if (blocked) return;
      this.reactionVisibility?.forget(messageId);
      this.invalidateReactions();
      void this.enterReactionSession();
    } else if (blocked) {
      this.dismissMentions([messageId]);
    } else {
      this.mentionsChanged();
    }
  }

  mentionsChanged() {
    this.mentionSnapshot = SnapshotState.Invalidated;
    void this.enterMentionSession();
  }

  invalidate() {
    // Keep visible targets stable until the full snapshot replaces them.
    this.reactions.set(new Map(this.reactionTargets().map((id) => [id, { state: ReactionState.Pending }])));
    this.pauseVisibility();
    this.reactionReadThrough = undefined;
    this.reactionRequest = undefined;
    this.invalidateReactions();
    this.mentionSnapshot = SnapshotState.Invalidated;
  }

  private invalidateReactions() {
    this.reactionSnapshot = SnapshotState.Invalidated;
    if (this.reactionRequest) this.reactionRequest.again = true;
  }

  private resetReactionSession() {
    this.pauseVisibility();
    this.reactionSnapshot = SnapshotState.Unknown;
    this.reactionSessionEntered = false;
    this.reactionRequest = undefined;
    this.reactionReadThrough = undefined;
    this.reactionAck = undefined;
    this.reactions.set(new Map());
  }

  private applyReactionSnapshot(ids: readonly SnowflakeID[], delta = false) {
    const previous = this.reactions();
    const targets = delta ? new Map(previous) : this.notificationHints();
    const loaded = this.scope.blockedGroupUsers()?.size ? this.loadedTargets() : undefined;
    for (const id of ids) {
      // Even a viewed ID has a new reaction if it appears in a delta.
      this.reactionVisibility?.forget(id);
      targets.set(id, { state: ReactionState.Pending, source: loaded?.get(id)?.reactions ?? previous.get(id)?.source });
    }
    this.reactions.set(targets);
  }

  private notificationHints() {
    const hints = new Map<SnowflakeID, ReactionTarget>();
    for (const [id, { state, source }] of this.reactions()) {
      // Viewing clears the old source, so a source on a viewed ID arrived afterwards.
      if (state !== ReactionState.Pending && source != null) hints.set(id, { state: ReactionState.Notified, source });
    }
    return hints;
  }

  private async enterReactionSession() {
    if (!this.scope.isCurrent()) return;
    this.reactionSessionEntered = true;
    if (this.document.hidden || this.view.readingCovered() || this.reactionRequest || this.reactionAck) return;
    if (
      this.reactionSnapshot === SnapshotState.Unknown &&
      this.chatInfo.cachedUnreadReactions(this.scope.id(), this.scope.threadId()) === 0
    )
      this.reactionSnapshot = SnapshotState.Current;
    if (this.reactionSnapshot === SnapshotState.Current) {
      void this.completeReactionViewing();
      return;
    }
    const entry = this.scope.entryKey();
    const chatId = this.scope.id();
    const threadId = this.scope.threadId();
    const request = { again: false };
    this.reactionRequest = request;
    try {
      do {
        request.again = false;
        const after = this.reactionReadThrough;
        const response = await firstValueFrom(
          this.api.chats.listUnreadReactions({ chatId, threadId, after }).pipe(takeUntilDestroyed(this.destroyRef)),
        );
        if (
          this.reactionRequest !== request ||
          !this.scope.isCurrent(entry) ||
          this.document.hidden ||
          this.view.readingCovered()
        )
          return;
        this.applyReactionSnapshot(response.messageIds, after != null);
        this.reactionReadThrough = response.readThrough;
        if (!request.again) this.reactionSnapshot = SnapshotState.Current;
      } while (request.again);
    } catch {
      // Keep the server cursor and session targets on failure; entry/resync retries.
    } finally {
      if (this.reactionRequest === request) {
        this.reactionRequest = undefined;
        void this.completeReactionViewing();
      }
    }
  }

  private hasReactionState(state: ReactionState) {
    for (const target of this.reactions().values()) if (target.state === state) return true;
    return false;
  }

  private async completeReactionViewing() {
    const readThrough = this.reactionReadThrough;
    if (
      !readThrough ||
      this.reactionRemaining() ||
      !this.hasReactionState(ReactionState.Viewed) ||
      this.reactionRequest ||
      this.reactionAck ||
      this.reactionSnapshot !== SnapshotState.Current ||
      !this.scope.isCurrent() ||
      this.document.hidden ||
      this.view.readingCovered()
    )
      return;
    const ack = this.ackReactions(this.scope.entryKey(), readThrough);
    this.reactionAck = ack;
    const unread = await ack;
    if (this.reactionAck !== ack) return;
    this.reactionAck = undefined;
    if (unread == null) {
      if (this.reactionSnapshot !== SnapshotState.Current) void this.enterReactionSession();
      return;
    }
    // Queries wait for this acknowledgement, so their targets now refer only to newer reactions.
    this.reactions.set(this.notificationHints());
    if (unread > 0) this.invalidateReactions();
    void this.enterReactionSession();
  }

  private async ackReactions(entry: ConversationEntry, readThrough?: string) {
    const { chatId, threadId } = entry;
    const uid = this.session.user()?.uid;
    try {
      const response = await firstValueFrom(this.api.chats.acknowledgeReactions({ chatId, threadId, readThrough }));
      if (entry === this.scope.entryKey() && uid === this.session.user()?.uid)
        this.chatInfo.applyReactionRead(chatId, threadId, response.unreadReactions);
      return response.unreadReactions;
    } catch (error) {
      if (error instanceof RpcTransportError && error.sent && uid != null && uid === this.session.user()?.uid)
        this.chatInfo.unreadSync.invalidate({ chatId, threadId });
      // Leave the cursor unchanged so the next entry retries.
      return undefined;
    }
  }

  async leaveReactionSession(entry = this.scope.entryKey()) {
    const entered = this.reactionSessionEntered;
    this.resetReactionSession();
    // The router already points at the destination during ionViewWillLeave.
    if (entered) await this.ackReactions(entry);
  }

  updateReactions(id: SnowflakeID, reactions: ReactionSummary[]) {
    if (!this.scope.blockedGroupUsers()?.size) return;
    const targets = this.reactions();
    const target = targets.get(id);
    if (target && target.state !== ReactionState.Viewed && target.source !== reactions)
      this.reactions.set(new Map(targets).set(id, { ...target, source: reactions }));
  }

  reactionTargetOnPage(target: MessageResponse | undefined, page: MessageRange) {
    if (target && this.hasReaction(target)) return target.id;
    // A rejected window is not installed. Resolve every covered target before trying another page.
    const messages = new Map(page.messages.map((message) => [message.id, message]));
    const targets = new Map(this.reactions());
    for (const [id, candidate] of targets) {
      if (candidate.state !== ReactionState.Pending) continue;
      const message = messages.get(id);
      if (!message && !coversMessage(page, id)) continue;
      if (!message?.reactions?.length || message.isDeleted) {
        this.reactionVisibility?.forget(id);
        targets.set(id, { state: ReactionState.Viewed });
      } else {
        targets.set(id, { ...candidate, source: message.reactions });
      }
    }
    this.reactions.set(targets);
    const next = this.reactionTargets().at(-1);
    return next != null && messages.has(next) ? next : undefined;
  }

  hasReaction(message?: MessageResponse) {
    return (
      !!message &&
      !message.isDeleted &&
      !!visibleReactions(message.reactions ?? [], this.scope.blockedGroupUsers()).length
    );
  }

  async jumpToNextReaction() {
    if (this.positioning.explicitNavigation()) return;
    const startedAt = performance.now();
    while (this.reactionTargets().length) {
      const target = this.reactionTargets().at(-1)!;
      const entry = this.scope.entryKey();
      const reached = await this.goTo(
        { type: ConversationTargetKind.Message, messageId: target, origin: NavigationOrigin.Reaction },
        startedAt,
      );
      if (entry !== this.scope.entryKey() || !this.reactionSessionEntered) return;
      if (reached !== LoadResult.Missing) return;
      if (this.reactionTargets().includes(target)) this.dismissReaction(target);
      else if (!this.reactionRemaining()) void this.completeReactionViewing();
    }
  }

  private dismissReaction(id: SnowflakeID) {
    this.reactionVisibility?.forget(id);
    this.reactions.update((targets) => new Map(targets).set(id, { state: ReactionState.Viewed }));
    void this.completeReactionViewing();
  }

  private canReadReactions() {
    return (
      this.scope.isCurrent() &&
      this.positioning.viewportConfirmed() &&
      this.scope.stateWatchVisible() &&
      !this.document.hidden &&
      !this.view.readingCovered() &&
      !this.conversation.provisional() &&
      !this.conversation.loading() &&
      !this.positioning.pendingNavigation() &&
      !this.positioning.position() &&
      this.scope.entered &&
      this.reactionSessionEntered
    );
  }

  private async observeReactionVisibility() {
    const scroll = await this.view.content()?.getScrollElement();
    if (!scroll || this.destroyRef.destroyed) return;
    this.reactionVisibility = new ReactionVisibility(scroll, (id) => {
      if (this.canReadReactions()) this.dismissReaction(id);
    });
    this.destroyRef.onDestroy(() => this.reactionVisibility?.disconnect());
    this.syncReactionVisibility();
  }

  syncReactionVisibility() {
    const ids = new Set(this.reactionTargets());
    const elements = this.view.messageElements();
    const rows = this.timeline.rows();
    const targets = new Map<Element, SnowflakeID>();
    if (this.canReadReactions() && this.timeline.rowsRendered()) {
      rows.forEach((row, index) => {
        const id = row.confirmed?.id;
        if (id == null || !ids.has(id)) return;
        const reactions = elements[index].nativeElement.querySelector('app-message-reactions');
        if (reactions) targets.set(reactions, id);
      });
    }
    this.reactionVisibility?.watch(targets);
  }

  resetMentionSession(retain = false) {
    if (this.mentionRequest) {
      this.mentionRequest.cancel.next();
      this.mentionRequest = undefined;
    }
    if (!retain) {
      this.mentionSnapshot = SnapshotState.Unknown;
      this.mentionJumpIds.set([]);
      this.dismissedMentions.clear();
    }
  }

  dismissMentions(ids: readonly SnowflakeID[]) {
    for (const id of ids) this.dismissedMentions.add(id);
    this.mentionJumpIds.update((targets) => targets.filter((id) => !this.dismissedMentions.has(id)));
  }

  /** Ordinary message reads dismiss mentions; reactions use their own viewport visibility. */
  dismissReadThrough(readThrough: SnowflakeID) {
    this.mentionJumpIds.update((ids) => ids.filter((id) => id > readThrough));
  }

  private enterMentionSession(): Promise<void> {
    if (this.document.hidden || !this.scope.isCurrent()) return Promise.resolve();
    if (this.chatInfo.get(this.scope.id())?.kind === GroupKind.dm) {
      this.resetMentionSession();
      return Promise.resolve();
    }
    if (this.mentionRequest) return this.mentionRequest.promise;
    if (this.mentionSnapshot === SnapshotState.Current) return Promise.resolve();
    const entry = this.scope.entryKey();
    const chatId = this.scope.id();
    const threadId = this.scope.threadId();
    const request = { cancel: new Subject<void>(), promise: Promise.resolve() };
    this.mentionRequest = request;
    request.promise = (async () => {
      try {
        if (!this.chatInfo.get(chatId)) await this.chatInfo.ensure(chatId);
        if (this.mentionRequest !== request || !this.scope.isCurrent(entry) || this.document.hidden) return;
        if (this.chatInfo.get(chatId)?.kind !== GroupKind.group) return;
        // Unknown and dirty counts must not be mistaken for a confirmed zero.
        if (
          this.mentionSnapshot === SnapshotState.Unknown &&
          this.chatInfo.cachedUnreadMentions(chatId, threadId) === 0
        ) {
          this.mentionSnapshot = SnapshotState.Current;
          return;
        }
        do {
          // New data is coalesced; lifecycle callers simply share this operation.
          if (this.mentionSnapshot === SnapshotState.Invalidated)
            await firstValueFrom(timer(100).pipe(takeUntil(request.cancel), takeUntilDestroyed(this.destroyRef)));
          this.mentionSnapshot = SnapshotState.Unknown;
          const response = await firstValueFrom(
            this.api.chats
              .listMentions({ chatId, threadId })
              .pipe(takeUntil(request.cancel), takeUntilDestroyed(this.destroyRef)),
          );
          if (this.mentionRequest !== request || !this.scope.isCurrent(entry) || this.document.hidden) return;
          const read = this.chatInfo.lastReadMessageId(chatId, threadId);
          this.mentionJumpIds.update((ids) =>
            [...new Set([...ids, ...response.messageIds])]
              .filter((id) => (read == null || id > read) && !this.dismissedMentions.has(id))
              .sort((a, b) => b - a),
          );
        } while (this.mentionSnapshot !== SnapshotState.Unknown);
        this.mentionSnapshot = SnapshotState.Current;
      } catch {
        // Retain the known targets and retry on the next entry.
      } finally {
        if (this.mentionRequest === request) this.mentionRequest = undefined;
      }
    })();
    return request.promise;
  }

  async jumpToNextMention() {
    if (this.positioning.explicitNavigation()) return;
    const startedAt = performance.now();
    while (this.mentionTargets().length) {
      const target = this.mentionTargets().at(-1)!;
      const entry = this.scope.entryKey();
      const reached = await this.goTo(
        { type: ConversationTargetKind.Message, messageId: target, origin: NavigationOrigin.Mention },
        startedAt,
      );
      if (entry !== this.scope.entryKey()) return;
      const missing = reached === LoadResult.Missing;
      if (reached === LoadResult.Success || missing) this.dismissMentions([target]);
      if (reached === LoadResult.Success || !missing) return;
    }
  }
}
