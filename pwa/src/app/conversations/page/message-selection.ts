import { computed, DestroyRef, effect, inject, signal } from '@angular/core';
import { arrowRedoOutline, closeOutline, trashOutline } from 'ionicons/icons';
import { GroupKind, GroupRole, type MessageResponse } from '../../../generated/models';
import { type SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import {
  canForward,
  canSelect,
  ForwardSelectionError,
  forwardSourceMessage,
  MAX_FORWARD_MESSAGES,
} from '../../messages/forwarding';
import { MessageActions } from '../../messages/message-actions';
import { MessageOutbox, type OutgoingMessage } from '../../messages/message-outbox';
import { SessionStore } from '../../session/session-store';
import { ConversationStore, PageDirection } from '../conversation-store';
import { coversMessage, type MessageRange } from '../conversation-window';
import { type ConversationPosition } from './position';
import { type ConversationScope } from './scope';
import { type ConversationTimeline } from './timeline';
import { type ConversationView } from './view';
import { findSelectionInterval, selectionDirectionAfterScroll, type SelectionEdges } from './selection-range';

type SelectedMessage = MessageResponse | OutgoingMessage;

/** Selection range, forwarding and bulk recall for the current conversation. */
export class MessageSelection {
  private readonly session = inject(SessionStore);
  private readonly conversation = inject(ConversationStore);
  private readonly outbox = inject(MessageOutbox);
  private readonly messageActions = inject(MessageActions);
  private readonly destroyRef = inject(DestroyRef);
  private readonly blocks = inject(BlockedGroupMessages);

  private selectionVersion = 0;
  readonly selectionIcons = {
    cancel: closeOutline,
    forward: arrowRedoOutline,
    recall: trashOutline,
  };
  readonly recalling = signal(false);
  readonly pendingRecall = signal<readonly SelectedMessage[] | undefined>(undefined);
  readonly recallResult = signal<{ succeeded: number; failed: number } | undefined>(undefined);
  readonly canRecallSelection = computed(
    () =>
      this.selectedMessages().size > 0 &&
      [...this.selectedMessages().values()].every((message) => this.canRecallSelectedMessage(message)),
  );
  readonly selecting = signal(false);
  readonly selectedMessages = signal<ReadonlyMap<SnowflakeID | string, SelectedMessage>>(new Map());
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
    for (const row of this.timeline.rows()) {
      if (row.blockedGroup && !row.blockedGroup.expanded) continue;
      const source = row.outgoing ?? row.confirmed!;
      const message = forwardSourceMessage(source);
      if (message && canSelect(message)) byId.set(message.id, source);
    }
    // An acknowledged outbox row can appear out of server ID order.
    const ids = [...byId.keys()].sort((a, b) => a - b);
    return { sources: ids.map((id) => byId.get(id)!), indices: new Map(ids.map((id, index) => [id, index])) };
  });
  readonly selectionRange = computed(() => {
    if (!this.selecting() || this.recalling() || this.positioning.pendingNavigation() || this.conversation.loading())
      return;
    const direction = this.selectionDirection();
    if (direction == null) return;
    const interval = this.selectionInterval(direction, this.selectionEdges()[direction]);
    if (!interval) return;
    const count = interval.end - interval.start;
    const remaining = this.selectionLimit - this.selectedMessages().size;
    return { ...interval, direction, count, remaining, overLimit: count > remaining };
  });

  constructor(
    private readonly view: Pick<ConversationView, 'messageElements'>,
    private readonly scope: ConversationScope,
    private readonly timeline: ConversationTimeline,
    private readonly positioning: ConversationPosition,
    private readonly trackScroll: () => Promise<{ measured: boolean } | undefined>,
  ) {
    effect(() => {
      if (!this.selecting() || !this.scope.isGroup() || !this.blocks.enabled()) return;
      const selected = this.selectedMessages();
      const visible = [...selected].filter(([, source]) => {
        const message = forwardSourceMessage(source);
        return !message || !this.blocks.hides(message) || this.timeline.expandedMessages().has(message.id);
      });
      if (visible.length !== selected.size) this.selectedMessages.set(new Map(visible));
    });
  }

  private selectionInterval(direction: PageDirection, edge: SnowflakeID | undefined) {
    return findSelectionInterval(
      direction,
      this.selectionAnchors()[direction],
      edge,
      this.conversation.page(),
      () => this.selectionCandidates().indices,
    );
  }

  readonly forwardSources = signal<readonly SelectedMessage[]>([]);
  readonly selectionLimit = MAX_FORWARD_MESSAGES;
  readonly canSelect = (source: SelectedMessage) => {
    const message = forwardSourceMessage(source);
    return !!message && canSelect(message);
  };
  readonly forwardError = signal<ForwardSelectionError | undefined>(undefined);

  removeRecalled(ids: ReadonlySet<SnowflakeID>) {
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
  }

  reconcileWindow(page: MessageRange) {
    const selected = this.selectedMessages();
    if (!selected.size) return;
    const current = new Map(page.messages.map((message) => [message.id, message]));
    const next = new Map(selected);
    for (const [key, source] of selected) {
      const message = forwardSourceMessage(source);
      if (!message) continue;
      const replacement = current.get(message.id);
      if (replacement && canSelect(replacement)) next.set(key, replacement);
      else if (replacement || coversMessage(page, message.id)) next.delete(key);
    }
    this.selectedMessages.set(next);
  }

  updateMessage(message: MessageResponse) {
    const key = this.selectionKey(message);
    if (this.selectedMessages().has(key))
      this.selectedMessages.update((selected) => new Map(selected).set(key, message));
  }

  reset() {
    this.cancelSelection();
    this.forwardSources.set([]);
  }

  private selectionKey(message: SelectedMessage) {
    return 'delivery' in message || this.selectedMessages().has(message.clientGeneratedId)
      ? message.clientGeneratedId
      : message.id;
  }

  isSelected(id: SnowflakeID | undefined, clientGeneratedId: string) {
    return this.selectedMessages().has(clientGeneratedId) || (id != null && this.selectedMessages().has(id));
  }

  beginSelection(message: SelectedMessage) {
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

  toggleSelection(message: SelectedMessage) {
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

  async selectToHere(direction: PageDirection) {
    const version = this.selectionVersion;
    const navigation = this.positioning.task();
    const bounds = await this.trackScroll();
    if (
      !bounds?.measured ||
      version !== this.selectionVersion ||
      navigation !== this.positioning.task() ||
      !this.scope.isCurrent()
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

  cancelSelection() {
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

  forwardSelection() {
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
    const chat = this.scope.conversationInfo();
    return (
      !message.isDeleted &&
      !this.scope.groupChatWriteDisabled() &&
      !(chat?.kind === GroupKind.dm && this.scope.relationship()?.canDm === false) &&
      (chat?.myRole === GroupRole.admin || message.sender.uid === this.session.user()?.uid)
    );
  }

  recallSelection() {
    if (!this.recalling() && this.canRecallSelection()) this.pendingRecall.set([...this.selectedMessages().values()]);
  }

  async confirmRecallSelection(event: CustomEvent<{ role?: string }>) {
    const messages = this.pendingRecall();
    this.pendingRecall.set(undefined);
    if (event.detail.role !== 'confirm' || !messages || this.recalling() || this.scope.groupChatWriteDisabled()) return;
    const version = this.selectionVersion;
    const entry = this.scope.entryKey();
    const current = () =>
      !this.destroyRef.destroyed && version === this.selectionVersion && entry === this.scope.entryKey();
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

  beginScroll() {
    const geometry = this.positioning.contentGeometry;
    if (this.selecting() && geometry?.entry === this.scope.entryKey())
      this.selectionScroll = { top: geometry.clampedScrollTop, edges: this.selectionEdges() };
  }

  endScroll() {
    this.selectionScroll = undefined;
  }

  compensateScroll(delta: number) {
    if (this.selectionScroll) this.selectionScroll.top += delta;
  }

  resetDirection() {
    this.selectionDirection.set(undefined);
  }

  trackSelectionScroll(
    first: number,
    last: number,
    viewport: DOMRect,
    fromScrollEvent: boolean,
    top: { previous?: number; incoming: number; current: number; max: number },
  ) {
    if (!fromScrollEvent) this.compensateScroll(top.current - top.incoming);
    // Ionic emits scroll after a layout read, which can already have measured the new position.
    const previousTop = this.selectionScroll?.top ?? top.previous;
    const scrollDirection =
      fromScrollEvent && !this.positioning.pendingNavigation() && previousTop != null && top.incoming !== previousTop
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
    if (fromScrollEvent && this.positioning.scrolling.moving())
      this.selectionScroll = { top: top.current, edges: this.selectionEdges() };
  }

  private visibleSelectionEdges(first: number, last: number, viewport: DOMRect): SelectionEdges {
    const rows = this.timeline.rows();
    const elements = this.view.messageElements();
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
}
