import { computed, effect, inject, linkedSignal, untracked } from '@angular/core';
import { GroupKind, MessageType, type MessageResponse } from '../../../generated/models';
import { decodeId, type SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { MessageDelivery } from '../../messages/message-delivery';
import { MessageOutbox, type OutgoingMessage } from '../../messages/message-outbox';
import { isVisibleMessage } from '../../messages/message-visibility';
import { type MessageContent } from '../../messages/message/message';
import { isMembershipMessage } from '../../messages/system-message';
import { SessionStore } from '../../session/session-store';
import { Preferences } from '../../settings/preferences';
import { ConversationStore } from '../conversation-store';
import { isEntryAnchor, isUnreadMessage } from '../conversation-window';
import {
  type BlockedGroup,
  foldThreadNotices,
  groupBlockedRows,
  messageRows,
  showMessageDetails,
} from '../message-rows';
import { type ConversationEntry, type ConversationScope } from './scope';
import { type ConversationView } from './view';

/** Merge confirmed messages and the outbox, then project them onto rendered rows. */
export class ConversationTimeline {
  private readonly session = inject(SessionStore);
  private readonly preferences = inject(Preferences);
  private readonly conversation = inject(ConversationStore);
  private readonly chatInfo = inject(ChatStore);
  private readonly outbox = inject(MessageOutbox);
  private readonly blocks = inject(BlockedGroupMessages);

  readonly showMessageDetails = computed(() =>
    showMessageDetails(this.chatInfo.get(this.scope.id())?.kind, this.preferences),
  );

  readonly olderCursor = computed(() => this.conversation.page()?.olderCursor);
  private readonly outgoing = computed(() => this.outbox.items().filter((item) => item.chatId === this.scope.id()));
  readonly hideMembershipMessages = computed(
    // Membership actions belong to groups; do not flash them while metadata is still loading.
    () =>
      !this.scope.threadId() &&
      this.chatInfo.get(this.scope.id())?.kind !== GroupKind.dm &&
      (!this.preferences.showMembershipMessages() ||
        this.chatInfo.membershipPolicy(this.scope.id())?.canView === false),
  );
  readonly messageEntries = computed(() => {
    if (!this.scope.accessible()) return [];
    const messages = this.conversation.items();
    const hideMembershipMessages = this.hideMembershipMessages();
    const known = new Set(messages.map((message) => message.clientGeneratedId));
    const entries: { key: string; message: MessageContent; confirmed?: MessageResponse; outgoing?: OutgoingMessage }[] =
      [];
    for (const message of messages) {
      if (!isVisibleMessage(message) || (hideMembershipMessages && isMembershipMessage(message))) continue;
      const outgoing = message.isDeleted
        ? undefined
        : this.outgoing().find(
            (item) => item.editId === message.id || item.clientGeneratedId === message.clientGeneratedId,
          );
      if (outgoing?.cancelled()) continue;
      const preview = outgoing?.message();
      entries.push({
        key: message.clientGeneratedId || decodeId(message.id),
        message: preview
          ? {
              ...message,
              message: preview.message,
              attachments: preview.attachments,
              mentions: preview.mentions,
              metadata: preview.metadata ?? message.metadata,
              isEdited: preview.isEdited,
            }
          : message,
        confirmed: message,
        outgoing,
      });
    }
    const olderCursor = this.olderCursor();
    for (const outgoing of this.outgoing()) {
      const confirmedId = outgoing.confirmed()?.id;
      if (
        outgoing.editId ||
        outgoing.cancelled() ||
        outgoing.threadId !== this.scope.threadId() ||
        (outgoing.delivery() === MessageDelivery.Sent &&
          olderCursor != null &&
          confirmedId != null &&
          confirmedId < olderCursor) ||
        known.has(outgoing.clientGeneratedId)
      )
        continue;
      entries.push({ key: outgoing.clientGeneratedId, message: outgoing.message(), outgoing });
    }
    return entries;
  });
  readonly expandedText = linkedSignal(() => {
    this.scope.entryKey();
    return new Set<SnowflakeID | string>();
  });

  // A local row keeps its key when its server id arrives.
  textExpanded(id: SnowflakeID | undefined, key: string) {
    const expanded = this.expandedText();
    return expanded.has(key) || (id != null && expanded.has(id));
  }

  setTextExpanded(id: SnowflakeID | string, expanded: boolean, localKey?: string) {
    this.expandedText.update((current) => {
      const next = new Set(current);
      if (localKey) next.delete(localKey);
      if (expanded) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  readonly expandedMessages = linkedSignal(() => {
    this.scope.entryKey();
    this.blocks.activeIds();
    return new Set<SnowflakeID>();
  });
  readonly expandedNotices = linkedSignal(() => {
    this.scope.entryKey();
    return new Set<SnowflakeID>();
  });

  constructor(
    private readonly view: Pick<ConversationView, 'messageElements' | 'messages'>,
    private readonly scope: ConversationScope,
  ) {}

  toggleBlocked(group: BlockedGroup) {
    this.expandedMessages.update((current) => {
      const next = new Set(current);
      for (const message of group.messages) {
        if (group.expanded) next.delete(message.id);
        else next.add(message.id);
      }
      return next;
    });
  }

  readonly rows = computed(() => {
    const entries = this.scope.waitingForBlocks() ? [] : this.messageEntries();
    const unreadId = this.firstUnreadId();
    const unreadIndex = unreadId == null ? -1 : entries.findIndex((entry) => entry.message.id === unreadId);
    const rows = messageRows(
      entries.map((entry) => entry.message),
      unreadIndex,
    ).map((row, index) => ({
      ...row,
      ...entries[index],
    }));
    const filter = this.scope.isGroup() && !!this.blocks.activeIds()?.size;
    const grouped = groupBlockedRows(
      rows,
      filter ? (message) => this.blocks.hides(message) : undefined,
      this.expandedMessages(),
      unreadIndex,
      this.scope.threadId(),
    );
    return foldThreadNotices(grouped, this.expandedNotices());
  });
  // Compare the actual bindings once per change, not on every scroll event.
  readonly rowsRendered = computed(() => {
    const rows = this.rows();
    const messages = this.view.messages();
    return (
      !this.scope.waitingForBlocks() &&
      rows.length === messages.length &&
      rows.every(
        (row, index) =>
          messages[index].message() === row.message &&
          messages[index].blockedGroup() === row.blockedGroup &&
          messages[index].noticeGroup() === row.noticeGroup,
      )
    );
  });

  rowElement(key: string): HTMLElement | undefined {
    const index = this.rows().findIndex((row) => row.key === key);
    return this.view.messageElements()[index]?.nativeElement;
  }

  /** Message node by id; messageElements stays index-aligned with messages. */
  messageElement(messageId: SnowflakeID): HTMLElement | undefined {
    const index = this.view.messages().findIndex((message) => {
      if (message.message().id === messageId) return true;
      const notices = message.noticeGroup();
      if (notices && !notices.expanded && notices.ids.includes(messageId)) return true;
      const group = message.blockedGroup();
      return group && !group.expanded && group.messages.some((item) => item.id === messageId);
    });
    return this.view.messageElements()[index]?.nativeElement;
  }

  // The entry read belongs to the visit, even if a different task takes over scrolling.
  readonly entryBoundary = linkedSignal({
    source: () => [this.scope.entryKey(), this.scope.accountUid()],
    computation: (): SnowflakeID | Promise<SnowflakeID | undefined> | undefined => undefined,
  });
  readonly entryReadId = computed(() => {
    const boundary = this.entryBoundary();
    return boundary instanceof Promise ? undefined : boundary;
  });

  firstUnreadAfter(boundary?: SnowflakeID) {
    if (!boundary) return undefined;
    const uid = this.session.user()?.uid;
    return this.messageEntries().find(({ confirmed }) => confirmed && isUnreadMessage(confirmed, boundary, uid))
      ?.confirmed?.id;
  }

  firstEntryAnchor(boundary: SnowflakeID) {
    return this.messageEntries().find(({ confirmed }) => confirmed && isEntryAnchor(confirmed, boundary))?.confirmed
      ?.id;
  }

  /** Divider on screen: the read position captured on entry, so it does not follow reading progress. */
  readonly firstUnreadId = computed(() => this.firstUnreadAfter(this.entryReadId()));
  // Index the loaded, countable rows once per window, not once per scroll event.
  readonly readableIds = computed(() => {
    const entry = this.scope.entryKey();
    const ids: SnowflakeID[] = [];
    for (const { confirmed } of this.messageEntries()) {
      if (this.readableMessage(entry, confirmed)) ids.push(confirmed.id);
    }
    return ids;
  });

  readableMessage(entry: ConversationEntry, message?: MessageResponse): message is MessageResponse {
    return (
      !!message &&
      message.messageType !== MessageType.system &&
      !message.isDeleted &&
      !message.audioPending &&
      message.id !== entry.threadId
    );
  }

  readThrough(row: ReturnType<ConversationTimeline['rows']>[number]) {
    const group = row.blockedGroup;
    if (!group || group.expanded) return row.confirmed;
    for (let index = group.messages.length - 1; index >= 0; index--) {
      if (!group.messages[index].audioPending) return group.messages[index];
    }
    return undefined;
  }

  lastReadableId(entry: ConversationEntry) {
    const rows = this.rows();
    for (let index = rows.length - 1; index >= 0; index--) {
      const message = this.readThrough(rows[index]);
      if (this.readableMessage(entry, message)) return message.id;
    }
    return undefined;
  }

  firstVisibleRow(top: number) {
    const allElements = this.view.messageElements();
    let first = 0,
      last = allElements.length - 1;
    while (first < last) {
      const middle = (first + last) >>> 1;
      if (allElements[middle].nativeElement.getBoundingClientRect().bottom <= top) first = middle + 1;
      else last = middle;
    }
    return first;
  }

  private release?: () => void;

  retainOutbox(id: SnowflakeID, threadId?: SnowflakeID) {
    const previous = this.release;
    this.release = this.outbox.retainConversation(id, threadId);
    previous?.();
  }

  releaseOutbox() {
    this.release?.();
    this.release = undefined;
  }

  bindOutbox() {
    effect(() => {
      // A retained row must not retire confirmation before its replacement is accepted.
      if (this.conversation.provisional()) return;
      const messages = this.conversation.items();
      this.outgoing(); // A restored local create may already be present in this window.
      untracked(() => this.outbox.release(messages));
    });
    effect(() => {
      if (!this.conversation.atLatest()) return;
      const olderCursor = this.olderCursor();
      for (const item of this.outgoing()) {
        const confirmed = item.confirmed();
        if (!confirmed || item.threadId !== this.scope.threadId() || !this.conversation.accepts(confirmed)) continue;
        const message = this.outbox.handoff(item, olderCursor);
        if (message) untracked(() => this.conversation.receive(message));
      }
    });
  }
}
