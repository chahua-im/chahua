import { computed, effect, inject, signal, type Signal } from '@angular/core';
import { GroupKind, GroupRole } from '../../../generated/models';
import { type SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { SessionStore } from '../../session/session-store';
import { ConversationNavigation } from '../conversation-navigation';

export interface ConversationEntry {
  chatId: SnowflakeID;
  threadId?: SnowflakeID;
  version: number;
}

/** Route identity and the lifetime of a single visit, including retained Ionic views. */
export class ConversationScope {
  private readonly session = inject(SessionStore);
  private readonly chatInfo = inject(ChatStore);
  private readonly navigation = inject(ConversationNavigation);
  private readonly blocks = inject(BlockedGroupMessages);

  readonly conversationInfo = computed(() => this.chatInfo.conversationInfo(this.id(), this.threadId()));
  readonly groupChatWriteRestricted = computed(() =>
    this.chatInfo.groupChatWriteRestricted(this.id(), this.conversationInfo()?.kind),
  );
  readonly groupChatWriteDisabled = computed(() =>
    this.chatInfo.groupChatWriteDisabled(this.id(), this.conversationInfo()?.kind),
  );
  readonly isGroup = computed(() => this.conversationInfo()?.kind === GroupKind.group);
  readonly profileGroupId = computed(() => (this.isGroup() ? this.id() : undefined));
  readonly entryVersion = signal(0);
  readonly entryKey = computed<ConversationEntry>(() => ({
    chatId: this.id(),
    threadId: this.threadId(),
    version: this.entryVersion(),
  }));
  readonly accessible = computed(() => this.chatInfo.isAccessible(this.id(), this.threadId()));
  readonly blockedGroupUsers = computed(() => (this.isGroup() ? this.blocks.activeIds() : undefined));
  readonly waitingForBlocks = computed(() => this.isGroup() && this.blocks.waiting());
  readonly allMentionEnabled = computed(
    () => this.mentionsEnabled() && !this.threadId() && this.chatInfo.get(this.id())?.myRole === GroupRole.admin,
  );
  readonly mentionsEnabled = computed(() => this.chatInfo.get(this.id())?.kind === GroupKind.group);
  readonly peerUid = computed(() => this.conversationInfo()?.peer?.uid);
  readonly relationship = computed(() => {
    const uid = this.peerUid();
    return uid ? this.chatInfo.relationship(uid).value() : undefined;
  });
  readonly active = signal(false);
  entered = false;
  leaving = false;
  readonly accountUid = computed(() => this.session.user()?.uid);
  readonly stateWatchVisible = signal(!document.hidden);

  constructor(
    readonly id: Signal<SnowflakeID>,
    readonly threadId: Signal<SnowflakeID | undefined>,
    readonly reply: Signal<SnowflakeID | undefined>,
  ) {
    effect((onCleanup) => {
      const uid = this.peerUid();
      if (this.active() && uid && uid !== this.session.user()?.uid)
        onCleanup(this.chatInfo.relationship(uid).activate());
    });
  }

  isCurrent(entry = this.entryKey()) {
    return entry === this.entryKey() && this.active() && this.navigation.isOpen(this.id(), this.threadId());
  }

  watchReadStates() {
    effect((onCleanup) => {
      if (this.active()) onCleanup(this.chatInfo.watchReadStates([{ chatId: this.id(), threadId: this.threadId() }]));
    });
  }
}
