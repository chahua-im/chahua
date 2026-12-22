import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  afterRenderEffect,
  computed,
  DestroyRef,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { at, heartOutline } from 'ionicons/icons';
import { firstValueFrom, Subject, takeUntil, timer } from 'rxjs';
import { GroupKind, type MessageResponse, type NotificationPayload, NotificationType } from '../../../generated/models';
import { RpcApi } from '../../../generated/rpc-api';
import { RpcTransportError } from '../../api/rpc-error';
import { type SnowflakeID } from '../../api/snowflake-id';
import { ChatStore } from '../../chats/chat-store';
import { visibleReactions } from '../../messages/reaction-state';
import { SessionStore } from '../../session/session-store';
import { ConversationTargetKind } from '../conversation-navigation';
import { ConversationStore, LoadResult } from '../conversation-store';
import { ReactionVisibility } from '../reaction-visibility';
import { type ConversationPosition, NavigationOrigin, type NavigationTarget } from './position';
import { type ConversationEntry, type ConversationScope } from './scope';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';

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
  private readonly reactionJumpIds = signal<SnowflakeID[]>([]);
  private readonly reactionTargets = computed(() => {
    const ids = this.reactionJumpIds();
    if (!ids.length || !this.scope.blockedGroupUsers()?.size) return ids;
    const messages = this.loadedTargets();
    return ids.filter((id) => {
      const message = messages.get(id);
      return !message?.reactions?.length || this.hasReaction(message);
    });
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
  private reactionAck?: { readThrough: string };
  private reactionVisibility?: ReactionVisibility;
  private readonly visitedReactions = new Set<SnowflakeID>();
  private reactionFresh = false;
  private reactionChanged = false;
  private mentionRequest?: { cancel: Subject<void>; promise: Promise<void> };
  private mentionDirty = true;
  private mentionChanged = false;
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
    effect(() => {
      if (this.view.readingCovered()) {
        // Retain the session and jump targets; discard the covered snapshot until the panel closes.
        this.pauseVisibility();
        this.reactionFresh = false;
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
    if (this.scope.blockedGroupUsers()?.has(actorUid)) {
      if (notificationType !== NotificationType.reaction) this.dismissMentions([messageId]);
      return;
    }
    if (notificationType === NotificationType.reaction) {
      this.invalidateReactions(messageId);
      void this.enterReactionSession();
    } else {
      this.mentionsChanged();
    }
  }

  mentionsChanged() {
    this.invalidateMentions();
    void this.enterMentionSession();
  }

  invalidate() {
    // Missed notifications can add new reactions to previously visited messages.
    this.visitedReactions.clear();
    this.pauseVisibility();
    this.reactionReadThrough = undefined;
    this.reactionRequest = undefined;
    this.invalidateReactions();
    this.invalidateMentions();
  }

  private invalidateMentions() {
    this.mentionDirty = true;
    this.mentionChanged = true;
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
    this.pauseVisibility();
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
    if (!this.scope.isCurrent()) return;
    this.reactionSessionEntered = true;
    if (this.document.hidden || this.view.readingCovered() || this.reactionRequest || this.reactionAck) return;
    if (this.reactionFresh) {
      void this.completeReactionViewing();
      return;
    }
    if (!this.reactionChanged && this.chatInfo.cachedUnreadReactions(this.scope.id(), this.scope.threadId()) === 0) {
      this.reactionFresh = true;
      void this.completeReactionViewing();
      return;
    }
    const entry = this.scope.entryKey();
    const chatId = this.scope.id();
    const threadId = this.scope.threadId();
    const request: NonNullable<ConversationAttention['reactionRequest']> = { again: false };
    this.reactionRequest = request;
    try {
      do {
        request.again = false;
        const response = await firstValueFrom(
          this.api.chats
            .listUnreadReactions({ chatId, threadId, after: this.reactionReadThrough })
            .pipe(takeUntilDestroyed(this.destroyRef)),
        );
        if (
          this.reactionRequest !== request ||
          !this.scope.isCurrent(entry) ||
          this.document.hidden ||
          this.view.readingCovered()
        )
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
      } while (
        request.again &&
        this.reactionRequest === request &&
        this.scope.isCurrent(entry) &&
        !this.document.hidden
      );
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
      !this.scope.isCurrent() ||
      this.document.hidden ||
      this.view.readingCovered()
    )
      return;
    const ack = { readThrough };
    this.reactionAck = ack;
    const unread = await this.ackReactions(this.scope.entryKey(), readThrough);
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
    if (!this.mentionDirty) return Promise.resolve();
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
          if (this.mentionRequest !== request || !this.scope.isCurrent(entry) || this.document.hidden) return;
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
