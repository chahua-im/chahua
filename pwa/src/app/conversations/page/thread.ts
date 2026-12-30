import { computed, DestroyRef, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { archiveOffOutline } from '../../ui/archive-off-outline';
import { archiveOutline, notificationsOutline } from 'ionicons/icons';
import { finalize, firstValueFrom, shareReplay, type Observable } from 'rxjs';
import type { MessagePreview, MessageResponse, ThreadUpdatePayload } from '../../../generated/models';
import { RpcApi } from '../../../generated/rpc-api';
import { decodeId, type SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { SpeakingAction } from '../../chats/speaking';
import { redactDeletedMessage, redactDeletedPreview, threadInfoFromUpdate } from '../../messages/message-change';
import { MAX_FORWARD_MESSAGES } from '../../messages/forwarding';
import { ConversationStore } from '../conversation-store';
import { type ConversationEntry, type ConversationScope } from './scope';

export enum ThreadError {
  Load = 1,
  Update,
}

export enum ThreadRootStatus {
  Loading,
  Ready,
  Failed,
  Unavailable,
}

interface ThreadRootState {
  status: ThreadRootStatus;
  message?: MessageResponse | MessagePreview;
}

enum ThreadActionKind {
  Subscribe,
  Archive,
  Unarchive,
}

/** Thread root, reply permissions and subscription actions. */
export class ConversationThread {
  private readonly conversation = inject(ConversationStore);
  private readonly chatInfo = inject(ChatStore);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly api = inject(RpcApi);
  private readonly blocks = inject(BlockedGroupMessages);

  readonly topicForwardOpen = signal(false);
  private readonly loadedThreadRoot = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (): MessageResponse | undefined => undefined,
  });
  private readonly rootRecalled = linkedSignal({ source: () => this.scope.entryKey(), computation: () => false });
  private threadRootUpdate?: ThreadUpdatePayload;
  private threadRootVersion = 0;
  private threadRootRead?: { entry: ConversationEntry; request: Observable<MessageResponse> };
  readonly blockedRoot = computed(() => {
    const root = this.threadRoot();
    return root && this.scope.isGroup() && this.blocks.hides(root);
  });
  private readonly currentRoot = computed(() => {
    if (!this.scope.accessible()) return undefined;
    const rootId = this.scope.threadId();
    if (!rootId) return undefined;
    return (
      this.conversation.items().find((message) => message.id === rootId) ??
      this.chatInfo.threadSummary(rootId)?.threadRootMessage ??
      this.loadedThreadRoot()
    );
  });
  // A restored range may contain the root only until the fresh page replaces it.
  private readonly rootState = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (entry, previous): ThreadRootState => {
      if (!entry.threadId || !this.scope.accessible()) return { status: ThreadRootStatus.Unavailable };
      const message = this.currentRoot();
      if (message) return { status: ThreadRootStatus.Ready, message };
      return {
        status: ThreadRootStatus.Loading,
        message: previous?.source === entry ? previous.value.message : undefined,
      };
    },
  });
  readonly rootStatus = computed(() => this.rootState().status);
  readonly threadRoot = computed(() => {
    const root = this.rootState().message;
    // A separately fetched root can arrive after its recall, outside the current window.
    if (!root || root.isDeleted || !this.rootRecalled()) return root;
    return 'chatId' in root ? redactDeletedMessage(root) : redactDeletedPreview(root);
  });
  /** Root plus replies; a root without threadInfo has no live replies. */
  private readonly topicMessageCount = computed(() => {
    if (!this.scope.accessible()) return undefined;
    const rootId = this.scope.threadId();
    if (!rootId) return undefined;
    const root = this.threadRoot();
    const rootCount = root?.isDeleted ? 0 : 1;
    if (root && 'threadInfo' in root) return (root.threadInfo?.replyCount ?? 0) + rootCount;
    const replies = this.chatInfo.threadSummary(rootId)?.replyCount;
    if (replies != null) return replies + rootCount;
    return root ? rootCount : undefined;
  });
  readonly canSendMessage = computed(() => {
    if (!this.scope.accessible()) return false;
    const threadId = this.scope.threadId();
    const root = this.threadRoot();
    const existing =
      root && 'threadInfo' in root
        ? !!root.threadInfo
        : !!(threadId && this.chatInfo.threadSummary(threadId)?.replyCount);
    return this.chatInfo.canSpeak(
      this.scope.id(),
      !threadId ? SpeakingAction.ChatMessage : existing ? SpeakingAction.ThreadReply : SpeakingAction.CreateThread,
      this.scope.conversationInfo()?.kind,
    );
  });
  readonly canForwardTopic = computed(() => {
    const count = this.topicMessageCount();
    return count != null && count > 0 && count <= MAX_FORWARD_MESSAGES;
  });

  constructor(private readonly scope: ConversationScope) {
    effect(() => {
      const { status, message } = this.rootState();
      if (message && status === ThreadRootStatus.Loading && this.scope.active())
        untracked(() => void this.loadThreadRoot());
    });
  }

  openTopicForward() {
    if (this.canForwardTopic()) this.topicForwardOpen.set(true);
  }

  invalidateRootRead() {
    this.threadRootRead = undefined;
  }

  clearRoot() {
    this.threadRootVersion++;
    this.threadRootRead = undefined;
    this.threadRootUpdate = undefined;
    this.loadedThreadRoot.set(undefined);
    this.rootState.set({ status: this.scope.accessible() ? ThreadRootStatus.Loading : ThreadRootStatus.Unavailable });
  }

  onRecall(ids: ReadonlySet<SnowflakeID>) {
    const id = this.scope.threadId();
    if (id != null && ids.has(id)) this.rootRecalled.set(true);
  }

  updateRoot(update: ThreadUpdatePayload) {
    this.threadRootUpdate = update;
    const threadInfo = threadInfoFromUpdate(update);
    this.loadedThreadRoot.update((root) => root && { ...root, threadInfo });
  }

  replaceRoot(message: MessageResponse) {
    this.loadedThreadRoot.set(message);
  }

  async loadThreadRoot() {
    const entry = this.scope.entryKey();
    if (!entry.threadId || !this.scope.active()) return;
    const state = this.rootState();
    if (state.status === ThreadRootStatus.Unavailable || state.status === ThreadRootStatus.Ready) return;
    if (state.status === ThreadRootStatus.Failed) this.rootState.set({ ...state, status: ThreadRootStatus.Loading });
    const previousUpdate = this.threadRootUpdate;
    const version = this.threadRootVersion;
    try {
      const root = await firstValueFrom(
        this.readMessage(entry, entry.threadId).pipe(takeUntilDestroyed(this.destroyRef)),
      );
      if (
        version === this.threadRootVersion &&
        this.scope.isCurrent(entry) &&
        this.scope.accessible() &&
        !this.loadedThreadRoot()
      ) {
        const update = this.threadRootUpdate;
        this.loadedThreadRoot.set(
          update && update !== previousUpdate ? { ...root, threadInfo: threadInfoFromUpdate(update) } : root,
        );
      }
    } catch {
      if (
        version === this.threadRootVersion &&
        this.scope.isCurrent(entry) &&
        this.rootStatus() === ThreadRootStatus.Loading
      )
        this.rootState.update((state) => ({ ...state, status: ThreadRootStatus.Failed }));
    }
  }

  readMessage(entry: ConversationEntry, messageId: SnowflakeID) {
    if (messageId !== entry.threadId) return this.api.messages.get({ chatId: entry.chatId, messageId });
    if (this.threadRootRead?.entry === entry) return this.threadRootRead.request;
    const request = this.api.messages.get({ chatId: entry.chatId, messageId }).pipe(
      finalize(() => {
        if (this.threadRootRead?.request === request) this.threadRootRead = undefined;
      }),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    this.threadRootRead = { entry, request };
    return request;
  }

  readonly subscription = computed(() => {
    const threadId = this.scope.threadId();
    return threadId ? this.chatInfo.subscription(this.scope.id(), threadId) : undefined;
  });
  readonly displaySubscription = computed(() => {
    const threadId = this.scope.threadId();
    return threadId ? (this.subscription() ?? this.chatInfo.cachedSubscription(this.scope.id(), threadId)) : undefined;
  });
  private readonly threadLoading = linkedSignal({ source: () => this.scope.entryKey(), computation: () => false });
  readonly threadUpdating = linkedSignal({ source: () => this.scope.entryKey(), computation: () => false });
  /** The button renders before the subscription status arrives, assuming an unsubscribed thread. */
  readonly threadAction = computed(() => {
    if (!this.scope.threadId()) return undefined;
    const status = this.displaySubscription();
    if (!status?.subscribed)
      return {
        kind: ThreadActionKind.Subscribe,
        icon: notificationsOutline,
        label: 'conversation.actions.subscribeThread',
      };
    return status.archived
      ? { kind: ThreadActionKind.Unarchive, icon: archiveOffOutline, label: 'conversation.actions.unarchiveThread' }
      : { kind: ThreadActionKind.Archive, icon: archiveOutline, label: 'conversation.actions.archiveThread' };
  });
  readonly threadError = linkedSignal({
    source: () => this.scope.entryKey(),
    computation: (): ThreadError | undefined => undefined,
  });
  private subscriptionVersion = 0;

  async loadSubscription() {
    const threadId = this.scope.threadId();
    if (!threadId || this.threadLoading()) return;
    const entry = this.scope.entryKey();
    const version = ++this.subscriptionVersion;
    this.threadLoading.set(true);
    this.threadError.set(undefined);
    try {
      await this.chatInfo.loadSubscription(this.scope.id(), threadId);
    } catch {
      if (this.scope.isCurrent(entry) && version === this.subscriptionVersion) this.threadError.set(ThreadError.Load);
    } finally {
      if (entry === this.scope.entryKey() && version === this.subscriptionVersion) this.threadLoading.set(false);
    }
  }

  async updateThread() {
    const threadId = this.scope.threadId();
    const action = this.threadAction();
    if (!threadId || !action || this.threadUpdating()) return;
    const entry = this.scope.entryKey();
    this.threadUpdating.set(true);
    this.threadError.set(undefined);
    try {
      let status = this.subscription();
      if (!status) {
        // The tap landed before the status arrived; wait for the shared read instead of acting blind.
        try {
          await this.chatInfo.loadSubscription(this.scope.id(), threadId);
        } catch {
          if (this.scope.isCurrent(entry)) this.threadError.set(ThreadError.Load);
          return;
        }
        if (!this.scope.isCurrent(entry)) return;
        status = this.subscription();
        if (!status) return;
      }
      const archived = status.subscribed && status.archived;
      if (action.kind === ThreadActionKind.Subscribe && !status.subscribed) {
        await this.chatInfo.subscribeThread(this.scope.id(), threadId);
      } else if (action.kind === ThreadActionKind.Archive && status.subscribed && !archived) {
        await this.chatInfo.setThreadArchived(this.scope.id(), threadId, true);
      } else if (action.kind === ThreadActionKind.Unarchive && archived) {
        await this.chatInfo.setThreadArchived(this.scope.id(), threadId, false);
      }
    } catch {
      if (this.scope.isCurrent(entry)) this.threadError.set(ThreadError.Update);
    } finally {
      if (entry === this.scope.entryKey()) this.threadUpdating.set(false);
    }
  }

  openThread(rootId: SnowflakeID) {
    void this.router.navigate(['/chats/chat', decodeId(this.scope.id()), 'thread', decodeId(rootId)]);
  }

  watchSubscription() {
    effect(() => {
      const { threadId } = this.scope.entryKey();
      if (this.scope.active() && threadId && !this.subscription()) untracked(() => void this.loadSubscription());
    });
  }
}
