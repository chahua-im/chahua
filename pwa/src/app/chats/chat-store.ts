import type { DeleteMessages } from './member-management';
import { JoinRequestInbox } from './join-requests/join-request-inbox';
import { mentionsUser } from '../markdown/mentions';
import { computed, DestroyRef, effect, inject, linkedSignal, Service, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  EmptyError,
  filter,
  finalize,
  firstValueFrom,
  of,
  share,
  Subject,
  takeUntil,
  tap,
  type Observable,
} from 'rxjs';
import type { UserProfileResponse } from '../../generated/rpc-models';
import { RpcApi } from '../../generated/rpc-api';
import { BlockedGroupMessages } from './blocked-group-messages';
import { notificationMuted } from './notification-setting';
import { allowsSpeaking, effectiveSpeakingMode, SpeakingAction } from './speaking';
import type { FriendRelationshipResponse } from '../../generated/models';
import {
  ServerWsMessageType,
  SystemMessageKind,
  MessageType,
  type PrivacyExceptionKind,
  type MembershipMessagePolicy,
  SpeakingMode,
  type GroupSpeakingModeResponse,
  type MemberSpeakingModeResponse,
  type MemberResponse,
  NotificationSettingMode,
  type NotificationSettingsResponse,
  type UpdateNotificationSettingRequest,
  type NotificationException,
  type NotificationExceptionsCleared,
  GroupKind,
  GroupRole,
  type ChatListItem,
  type GroupInfoResponse,
  type ReadStateResponse,
  type ReadReceiptChangedPayload,
  type ReadReceiptResponse,
  type MessagePreview,
  type MessageResponse,
  type ThreadListItem,
  type ThreadUpdatePayload,
  MessageSyncResetReason,
  type ThreadSubscriptionStatusResponse,
} from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
import { RpcError, RpcErrorCode, RpcTransportError } from '../api/rpc-error';
import { SessionStore } from '../session/session-store';
import { conversationStates } from './conversation-states';
import type { ConversationRef, ConversationState } from '../../generated/models';
import { activeQuery } from '../api/query';
import { encodeId, type SnowflakeID } from '../api/snowflake-id';
import {
  isMessageChange,
  recalledMessageIds,
  redactRecalledPreview,
  replacePinTarget,
  toMessagePreview,
  type MessageChange,
} from '../messages/message-change';
import { isMembershipMessage, isThreadNotice } from '../messages/system-message';
import { MessageSync, requiresMessagePurge } from '../messages/message-sync';
import { ChatPins } from './chat-pins';
import { createUnreadSync } from './unread-sync';

// A cached forum profile has no viewer-specific membership snapshot.
export type UserProfile = Omit<UserProfileResponse, 'commonGroupCount'> & { commonGroupCount?: number };
type ProfileRead = { version: number; result: Observable<UserProfile>; membershipPending: boolean };

export type ChatInfo = Pick<ChatListItem, 'kind' | 'name' | 'avatar' | 'peer'> &
  Partial<
    Pick<
      GroupInfoResponse,
      'myRole' | 'description' | 'visibility' | 'speakingMode' | 'mySpeakingMode' | 'effectiveSpeakingMode'
    >
  >;
type SpeakingState = Pick<ChatInfo, 'myRole' | 'speakingMode' | 'mySpeakingMode' | 'effectiveSpeakingMode'>;
type ChatSummary = Pick<ChatListItem, 'lastMessage' | 'lastMessageAt' | 'archived' | 'mutedUntil' | 'muteOverride'>;
type ChatState = Partial<Pick<ChatListItem, 'archived' | 'mutedUntil' | 'muteOverride'>>;
const stateFields = ['archived', 'mutedUntil', 'muteOverride'] as const;
type ThreadSummary = Omit<
  ThreadListItem,
  'unreadCount' | 'unreadMentions' | 'unreadReactions' | 'lastReadMessageId' | 'archived' | 'muted'
>;
type CachedRead = { state: ReadStateResponse; dirty: boolean };

const START_OF_HISTORY = encodeId('0');

export function isGroupReadDenial(error: unknown) {
  return error instanceof RpcError && (error.code === RpcErrorCode.Forbidden || error.code === RpcErrorCode.NotFound);
}

export function unreadHistoryBoundary(read?: ReadStateResponse, start = START_OF_HISTORY) {
  return read?.unreadCount ? (read.lastReadMessageId ?? start) : undefined;
}

type ThreadActivity = Pick<ThreadUpdatePayload, 'chatId' | 'replyCount' | 'lastReplyAt'>;
type ThreadActivityUpdate = { activity?: ThreadActivity; previousVersion: number };

function sameThreadActivity(left: ThreadActivity, right: ThreadActivity) {
  return left.chatId === right.chatId && left.replyCount === right.replyCount && left.lastReplyAt === right.lastReplyAt;
}
type DetailRead = { result: Promise<void>; consumers: Set<() => boolean> };

// A reconnect can invalidate a request mid-flight. Retry only for consumers still
// using this scope, including non-panel callers sharing the same request.
function shareDetailRead(
  reads: Map<SnowflakeID, DetailRead>,
  id: SnowflakeID,
  active: () => boolean,
  read: (needed: () => boolean) => Promise<void>,
) {
  const pending = reads.get(id);
  if (pending) {
    pending.consumers.add(active);
    return pending.result;
  }
  const consumers = new Set([active]);
  const result = read(() => [...consumers].some((visible) => visible())).finally(() => {
    if (reads.get(id)?.result === result) reads.delete(id);
  });
  reads.set(id, { result, consumers });
  return result;
}

type PendingRead = { target: SnowflakeID; queued?: SnowflakeID; promise: Promise<void> };
type Subscription = { chatId: SnowflakeID; status?: ThreadSubscriptionStatusResponse; version: number; dirty: boolean };
type SubscriptionWrite = { change?: Partial<ThreadSubscriptionStatusResponse>; result: Promise<void> };
export enum ChatChangeKind {
  Read,
  Membership,
  Attention,
  MembershipMessagePolicy,
  MessagePurge,
  Restored,
  Removed,
  PreviewRecalled,
  PinPreviewStale,
}

@Service()
export class ChatStore {
  private readonly rpc = inject(RpcApi);
  private readonly relationships = computed(() => {
    this.mentionAccount();
    return new Map<number, ReturnType<typeof activeQuery<FriendRelationshipResponse | undefined>>>();
  });
  relationship(uid: number) {
    let query = this.relationships().get(uid);
    if (!query) {
      query = activeQuery<FriendRelationshipResponse | undefined>(
        this.destroyRef,
        (cancel) => firstValueFrom(this.rpc.friends.getRelationship({ uid }).pipe(takeUntil(cancel))),
        undefined,
      );
      this.relationships().set(uid, query);
    }
    return query;
  }

  refreshRelationship(uid: number) {
    return this.relationships().get(uid)?.refresh();
  }

  private readonly profiles = computed(() => {
    this.mentionAccount();
    return {
      cached: new Map<number, { profile: UserProfile; expires: number }>(),
      pending: new Map<string, ProfileRead>(),
      membershipVersions: new Map<number | undefined, number>(),
    };
  });
  getProfile(uid: number, groupId?: SnowflakeID): ProfileRead {
    const { cached, pending } = this.profiles();
    const key = `${uid}/${groupId}`;
    const current = pending.get(key);
    if (current) return current;
    const version = this.snapshot();
    const hit = cached.get(uid);
    if (hit && hit.expires > Date.now())
      return { version, result: of(hit.profile), membershipPending: groupId != null || uid !== this.mentionAccount() };

    const result = this.usersApi.get({ uid, groupId }).pipe(
      takeUntilDestroyed(this.destroyRef),
      filter(() => this.profiles().cached === cached),
      // Group membership and management rights must be checked for every new panel.
      tap(({ groupMembership, commonGroupCount, ...profile }) => {
        cached.delete(uid);
        cached.set(uid, { profile, expires: Date.now() + 5 * 60_000 });
        if (cached.size > 128) cached.delete(cached.keys().next().value!);
      }),
      finalize(() => pending.delete(key)),
      // A sidebar can close and reopen before the same RPC returns.
      share({ resetOnRefCountZero: false }),
    );
    const read = { version, result, membershipPending: false };
    pending.set(key, read);
    return read;
  }

  private readonly api = this.rpc.chats;
  private readonly usersApi = this.rpc.users;
  private readonly stateVersions = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, Partial<Record<keyof ChatState, number>>>();
  });
  private readonly pendingStateWrites = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, Partial<Record<keyof ChatState, number>>>();
  });
  private readonly privacyOverrides = new Subject<{ kind: PrivacyExceptionKind; uid?: number; share?: boolean }>();
  readonly privacyOverrides$ = this.privacyOverrides.asObservable();
  publishPrivacyOverride(kind: PrivacyExceptionKind, uid?: number, share?: boolean) {
    this.privacyOverrides.next({ kind, uid, share });
  }
  private readonly preferenceChanges = new Subject<GroupKind>();
  readonly preferenceChanges$ = this.preferenceChanges.asObservable();
  readonly defaultsError = signal(false);
  readonly defaultsLoading = signal(false);
  readonly defaultsSaving = signal(false);
  readonly notificationDefaults = computed(() => {
    const user = this.session.user();
    return (
      user && {
        muteGroupChatsByDefault: user.muteGroupChatsByDefault,
        muteDirectChatsByDefault: user.muteDirectChatsByDefault,
      }
    );
  });
  private defaultsVersion = 0;
  private defaultsRequest?: Promise<void>;
  private defaultsDirty = false;
  private readonly notificationWriteVersions = new Map<SnowflakeID, number>();
  private readonly remoteClearVersions = new Map<GroupKind, number>();
  private readonly remotePreferenceVersions = new Map<SnowflakeID, number>();

  private readonly membershipPolicies = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, MembershipMessagePolicy>();
  });

  membershipPolicy(id: SnowflakeID) {
    if (!this.isAccessible(id)) return undefined;
    return this.membershipPolicies().get(id);
  }

  membershipPolicyRequestGeneration() {
    return this.revision;
  }

  async refreshMembershipPolicy(id: SnowflakeID) {
    this.revision++;
    this.fresh.delete(id);
    this.detailsFresh.delete(id);
    // Coalesce a burst of notifications with the existing metadata request.
    await Promise.resolve();
    if (this.entries().has(id) || this.requests.has(id)) await this.ensureDetails(id);
  }

  acceptMembershipPolicy(id: SnowflakeID, policy?: MembershipMessagePolicy, generation = this.revision) {
    if (generation !== this.revision) return false;
    if (!policy) return true;
    const previous = this.membershipPolicy(id);
    if (previous?.visibility === policy.visibility && previous.canView === policy.canView) return true;
    this.membershipPolicies.update((entries) => new Map(entries).set(id, policy));
    if (!policy.canView) {
      const summary = this.summaries().get(id);
      if (summary?.value.lastMessage && isMembershipMessage(summary.value.lastMessage)) {
        this.summaries.update((entries) =>
          new Map(entries).set(id, {
            ...summary,
            value: { ...summary.value, lastMessage: undefined, lastMessageAt: undefined },
            previewVersion: this.snapshot(),
          }),
        );
      }
    }
    if (previous && previous.canView !== policy.canView) this.changed(ChatChangeKind.MembershipMessagePolicy, id);
    return true;
  }

  private readonly groupsApi = this.rpc.groups;
  private readonly membersApi = this.rpc.groups;
  private readonly speakingStates = linkedSignal(() => {
    this.mentionAccount();
    return new Map<
      SnowflakeID,
      { value: SpeakingState; groupVersion: number; memberVersion: number; roleVersion: number }
    >();
  });
  private readonly memberChanges = new Subject<{
    chatId: SnowflakeID;
    uid: number;
    state?: Pick<MemberResponse, 'role' | 'speakingMode'>;
  }>();
  readonly memberChanges$ = this.memberChanges.asObservable();
  private readonly membershipChanges = new Subject<{ chatId: SnowflakeID; uid?: number; removed: boolean }>();
  readonly membershipChanges$ = this.membershipChanges.asObservable();
  membershipChangedSince(uid: number, version: number) {
    const versions = this.profiles().membershipVersions;
    // Viewer changes affect every profile. Other members only affect their own.
    return Math.max(versions.get(undefined) ?? 0, versions.get(uid) ?? 0) > version;
  }
  private membershipChanged(chatId: SnowflakeID, removed: boolean, uid?: number) {
    this.profiles().membershipVersions.set(uid, this.snapshot());
    this.membershipChanges.next({ chatId, removed, uid });
  }
  private readonly memberVersions = linkedSignal(() => {
    this.mentionAccount();
    return new Map<string, number>();
  });
  private readonly pendingSpeakingWrites = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, number>();
  });
  private readonly threadsApi = this.rpc.threads;
  private readonly destroyRef = inject(DestroyRef);
  private readonly realtime = inject(Connection);
  private readonly session = inject(SessionStore);
  private readonly blocks = inject(BlockedGroupMessages);
  private readonly messageSync = inject(MessageSync);
  private readonly joinRequests = inject(JoinRequestInbox);
  private readonly revokedChats = new Set<SnowflakeID>();
  private readonly revokedThreads = new Map<SnowflakeID, Set<SnowflakeID>>();
  private readonly accessWatches = new Map<SnowflakeID, () => void>();
  private readonly mentionAccount = computed(() => this.session.user()?.uid);
  private readonly inaccessible = linkedSignal(() => {
    this.mentionAccount();
    return new Set<SnowflakeID>();
  });
  private readonly accessVersions = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, number>();
  });
  isAccessible(chatId: SnowflakeID, threadId?: SnowflakeID): boolean {
    const inaccessible = this.inaccessible();
    return !inaccessible.has(chatId) && (threadId == null || !inaccessible.has(threadId));
  }
  acceptsSnapshot(chatId: SnowflakeID, version: number, threadId?: SnowflakeID): boolean {
    return (
      this.isAccessible(chatId, threadId) &&
      Math.max(
        this.accessVersions().get(chatId) ?? 0,
        threadId == null ? 0 : (this.accessVersions().get(threadId) ?? 0),
      ) <= version
    );
  }
  // Fence chat and thread list responses that were already in flight when sync reset.
  private listReads = 0;
  private readonly pinResetVersions = new Map<SnowflakeID, number>();

  trackListPreviewRead() {
    this.listReads++;
    return () => {
      if (--this.listReads === 0) this.pinResetVersions.clear();
    };
  }

  private listPreview(
    preview: MessagePreview,
    version: number,
    chatId: SnowflakeID,
    threadId?: SnowflakeID,
  ): MessagePreview;
  private listPreview(
    preview: MessagePreview | undefined,
    version: number,
    chatId: SnowflakeID,
    threadId?: SnowflakeID,
  ): MessagePreview | undefined;
  private listPreview(
    preview: MessagePreview | undefined,
    version: number,
    chatId: SnowflakeID,
    threadId?: SnowflakeID,
  ) {
    const current = this.realtime.redactKnownRecallPreview(preview);
    if (current?.pinTargetPreview && version < (this.pinResetVersions.get(chatId) ?? 0)) {
      // The row may be entering a list for the first time. Wait for its ID to be installed.
      const redacted = { ...current, pinTargetPreview: undefined };
      queueMicrotask(() => {
        if (this.destroyRef.destroyed) return;
        const thread = threadId == null ? undefined : this.threadSummaries().get(threadId)?.value;
        const accepted =
          threadId == null
            ? this.summaries().get(chatId)?.value.lastMessage === redacted
            : thread?.threadRootMessage === redacted || thread?.lastReply === redacted;
        if (accepted) this.changed(ChatChangeKind.PinPreviewStale, chatId, threadId);
      });
      return redacted;
    }
    return current;
  }

  private readonly knownMentions = new Map<SnowflakeID, { senderUid: number; mentioned: boolean; version: number }>();
  private readonly entries = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, ChatInfo>();
  });
  private readonly fresh = new Set<SnowflakeID>();
  private readonly detailsFresh = new Set<SnowflakeID>();
  private readonly requests = new Map<SnowflakeID, DetailRead>();
  private revision = 0;
  private version = 0;
  private readonly summaries = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, { value: Partial<ChatSummary>; previewVersion: number; stateVersion: number }>();
  });
  private readonly readStates = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, CachedRead>();
  });
  /** Peer receipts backing DM previews in the chat list, keyed by chat or thread root. */
  private readonly peerReads = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, SnowflakeID | undefined>();
  });
  private readonly threadPeerReads = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, SnowflakeID | undefined>();
  });
  private readonly peerRevisions = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, bigint>();
  });
  private readonly peerReadVersions = new Map<SnowflakeID, number>();
  private readonly threadPeerReadVersions = new Map<SnowflakeID, number>();
  private readonly peerReadRequests = new Map<SnowflakeID, { again: boolean }>();
  private readonly peerReceiptReads = new Map<
    SnowflakeID,
    { chatId: SnowflakeID; uid: number | undefined; generation: number; result: Observable<ReadReceiptResponse> }
  >();
  private readonly receiptPrivacyVersions = new Map<SnowflakeID, number>();
  private readConnectionVersion = 0;
  private readonly rewinds = new Map<SnowflakeID, Promise<void>>();
  private readonly threadSummaries = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, { value: ThreadSummary; version: number }>();
  });
  private readonly threadReads = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, CachedRead>();
  });
  private readonly threadActivityUpdates = new WeakMap<{ version: number }, ThreadActivityUpdate>();
  private readonly subscriptions = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, Subscription>();
  });
  private subscriptionVersion = 0;
  private readonly subscriptionRequests = new Map<SnowflakeID, DetailRead>();
  private readonly subscriptionWrites = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, SubscriptionWrite[]>();
  });
  private readonly readRequests = new Map<SnowflakeID, PendingRead>();
  private readonly pinScopes = new Map<SnowflakeID, ChatPins>();
  private readonly changes = new Subject<{
    kind: ChatChangeKind;
    chatId: SnowflakeID;
    threadId?: SnowflakeID;
    readThrough?: SnowflakeID;
    rewound?: boolean;
  }>();
  private markedUnreadKey?: SnowflakeID;
  readonly changes$ = this.changes.asObservable();
  readonly unreadSync = createUnreadSync(
    this.realtime,
    this.session,
    this.rpc,
    this.destroyRef,
    ({ chatId, threadId }) => this.conversationInfo(chatId, threadId)?.kind === GroupKind.group,
  );
  private readonly stateWatch = conversationStates(this.session, this.unreadSync, (states) =>
    this.acceptReadStates(states),
  );
  watchReadStates(scopes: readonly ConversationRef[]) {
    return this.stateWatch.watch(scopes);
  }
  private removeAccess(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const key = threadId ?? chatId;
    this.inaccessible.update((scopes) => new Set(scopes).add(key));
    this.accessVersions().set(key, this.snapshot());
    this.clearReadScope(key, threadId != null);
    if (threadId == null) {
      for (const [rootId, { value }] of this.threadSummaries()) {
        if (value.chatId === chatId) this.clearReadScope(rootId, true);
      }
      for (const [rootId, subscription] of this.subscriptions()) {
        if (subscription.chatId === chatId && !this.threadSummaries().has(rootId)) this.clearReadScope(rootId, true);
      }
    }
    for (const pins of this.pinScopes.values()) {
      if (pins.chatId === chatId && (!threadId || pins.threadId === threadId)) pins.clear();
    }
    // List caches need the thread ownership before its summaries are removed.
    this.changed(ChatChangeKind.Removed, chatId, threadId);
    if (!threadId) {
      this.fresh.delete(chatId);
      this.detailsFresh.delete(chatId);
      this.requests.delete(chatId);
      this.entries.update((entries) => {
        const next = new Map(entries);
        next.delete(chatId);
        return next;
      });
      this.summaries.update((summaries) => {
        const next = new Map(summaries);
        next.delete(chatId);
        return next;
      });
    }
    this.threadSummaries.update((summaries) => {
      const next = new Map(summaries);
      for (const [id, summary] of next) {
        if (summary.value.chatId === chatId && (!threadId || id === threadId)) next.delete(id);
      }
      return next;
    });
  }

  private clearReadScope(key: SnowflakeID, thread: boolean) {
    this.readRequests.delete(key);
    this.peerReadRequests.delete(key);
    const states = thread ? this.threadReads : this.readStates;
    if (states().has(key)) {
      const next = new Map(states());
      next.delete(key);
      states.set(next);
    }
    const receipts = thread ? this.threadPeerReads : this.peerReads;
    if (receipts().has(key)) {
      const next = new Map(receipts());
      next.delete(key);
      receipts.set(next);
    }
  }

  private invalidatePinPreviews(chatId: SnowflakeID) {
    if (this.listReads) this.pinResetVersions.set(chatId, this.snapshot());
    const entry = this.summaries().get(chatId);
    const last = entry?.value.lastMessage;
    if (entry && last?.pinTargetPreview) {
      this.summaries.update((rows) =>
        new Map(rows).set(chatId, {
          ...entry,
          value: { ...entry.value, lastMessage: { ...last, pinTargetPreview: undefined } },
        }),
      );
      this.changed(ChatChangeKind.PinPreviewStale, chatId);
    }
    const threads = new Map(this.threadSummaries());
    const dirty: SnowflakeID[] = [];
    for (const [rootId, entry] of threads) {
      const { threadRootMessage, lastReply } = entry.value;
      if (entry.value.chatId !== chatId || !(threadRootMessage.pinTargetPreview || lastReply?.pinTargetPreview))
        continue;
      const next = {
        ...entry,
        value: {
          ...entry.value,
          threadRootMessage: threadRootMessage.pinTargetPreview
            ? { ...threadRootMessage, pinTargetPreview: undefined }
            : threadRootMessage,
          lastReply: lastReply?.pinTargetPreview ? { ...lastReply, pinTargetPreview: undefined } : lastReply,
        },
      };
      const activity = this.threadActivityUpdates.get(entry);
      if (activity) this.threadActivityUpdates.set(next, activity);
      threads.set(rootId, next);
      dirty.push(rootId);
    }
    if (dirty.length) this.threadSummaries.set(threads);
    for (const rootId of dirty) this.changed(ChatChangeKind.PinPreviewStale, chatId, rootId);
  }

  private purgeMessages(chatId: SnowflakeID) {
    const version = this.snapshot();
    this.accessVersions().set(chatId, version);
    for (const pins of this.pinScopes.values()) if (pins.chatId === chatId) pins.clear();
    this.summaries.update((summaries) => {
      const current = summaries.get(chatId);
      if (!current) return summaries;
      return new Map(summaries).set(chatId, {
        ...current,
        value: { ...current.value, lastMessage: undefined, lastMessageAt: undefined },
        previewVersion: version,
      });
    });
    this.changed(ChatChangeKind.MessagePurge, chatId);
    this.threadSummaries.update((summaries) => {
      const next = new Map(summaries);
      for (const [id, summary] of next) if (summary.value.chatId === chatId) next.delete(id);
      return next;
    });
  }
  threadBelongsTo(rootId: SnowflakeID, chatId: SnowflakeID) {
    return this.threadSummaries().get(rootId)?.value.chatId === chatId;
  }

  private acceptReadStates(states: ConversationState[]) {
    for (const {
      chatId,
      threadId,
      accessible,
      lastReadMessageId,
      unreadCount,
      unreadMentions,
      unreadReactions,
    } of states) {
      const key = threadId ?? chatId;
      const markedUnread = this.markedUnreadKey === key;
      if (markedUnread) this.markedUnreadKey = undefined;
      if (this.revokedChats.has(chatId) || (threadId != null && !this.isAccessible(chatId))) continue;
      const regainedAccess = accessible && this.inaccessible().has(key);
      if (!accessible) {
        if (this.isAccessible(chatId, threadId)) {
          this.removeAccess(chatId, threadId);
          if (threadId == null) this.joinRequests.removeChat(chatId);
        }
        continue;
      }
      if (regainedAccess) {
        this.inaccessible.update((scopes) => {
          const next = new Set(scopes);
          next.delete(key);
          return next;
        });
        if (threadId == null) {
          this.accessWatches.get(chatId)?.();
          this.accessWatches.delete(chatId);
        }
      }
      const reads = threadId == null ? this.readStates : this.threadReads;
      const current = reads().get(key);
      const previous = current?.state.lastReadMessageId;
      const rewound = markedUnread || (previous != null && (lastReadMessageId == null || lastReadMessageId < previous));
      if (
        !rewound &&
        current &&
        !current.dirty &&
        current.state.lastReadMessageId === lastReadMessageId &&
        current.state.unreadCount === unreadCount &&
        current.state.unreadMentions === unreadMentions &&
        current.state.unreadReactions === unreadReactions
      )
        continue;
      if (rewound) {
        const pending = this.readRequests.get(key);
        if (pending) pending.queued = undefined;
      }
      const state = { lastReadMessageId, unreadCount, unreadMentions, unreadReactions };
      reads.update((entries) => new Map(entries).set(key, { state, dirty: false }));
      if (regainedAccess) this.changed(ChatChangeKind.Restored, chatId, threadId);
      if (rewound) this.changes.next({ kind: ChatChangeKind.Read, chatId, threadId, rewound: true });
      else
        this.changed(
          ChatChangeKind.Read,
          chatId,
          threadId,
          lastReadMessageId != null && (previous == null || lastReadMessageId > previous)
            ? lastReadMessageId
            : undefined,
        );
    }
  }

  private readonly receiptPrivacyChanges = new Subject<number | undefined>();
  readonly receiptPrivacyChanges$ = this.receiptPrivacyChanges.asObservable();

  invalidateReadReceiptPrivacy(peerUid?: number) {
    const chatIds = new Set([
      ...[...this.peerReceiptReads.values()].map(({ chatId }) => chatId),
      ...[...this.peerReads().keys()].filter((chatId) => this.get(chatId)?.kind === GroupKind.dm),
      ...[...this.threadSummaries().values()]
        .filter(({ value }) => value.chatKind === GroupKind.dm)
        .map(({ value }) => value.chatId),
    ]);
    for (const chatId of chatIds) {
      const peer = this.get(chatId)?.peer?.uid;
      // Thread-only list snapshots may not contain the DM peer's profile.
      if (peerUid == null || peer == null || peer === peerUid) this.applyPeerRead({ chatId, privacyChanged: true });
    }
    this.receiptPrivacyChanges.next(peerUid);
  }

  private readonly muteTime = signal(Date.now());

  mutedUntil(chatId: SnowflakeID) {
    return this.chatState(chatId)?.mutedUntil;
  }

  isTemporarilyMuted(chatId: SnowflakeID) {
    this.muteTime();
    return Date.parse(this.mutedUntil(chatId) ?? '') > Date.now();
  }

  isMuted(chatId: SnowflakeID) {
    this.muteTime();
    return notificationMuted(this.get(chatId)?.kind, this.chatState(chatId), this.notificationDefaults());
  }

  async refreshNotificationDefaults() {
    if (!this.session.user()) return;
    this.defaultsDirty = true;
    if (this.defaultsSaving()) return;
    if (this.defaultsRequest) return this.defaultsRequest;
    const uid = this.session.user()?.uid;
    this.defaultsLoading.set(true);
    const run = async () => {
      do {
        this.defaultsDirty = false;
        const version = ++this.defaultsVersion;
        this.defaultsError.set(false);
        try {
          const saved = await this.response(this.usersApi.getNotificationSettings());
          if (this.session.user()?.uid !== uid || this.destroyRef.destroyed) return;
          if (version === this.defaultsVersion && !this.defaultsDirty) this.acceptDefaults(saved);
        } catch {
          if (this.session.user()?.uid !== uid || this.destroyRef.destroyed) return;
          if (version === this.defaultsVersion) this.defaultsError.set(true);
        }
      } while (this.defaultsDirty && !this.defaultsSaving());
    };
    const request = run().finally(() => {
      if (this.defaultsRequest === request) {
        this.defaultsRequest = undefined;
        this.defaultsLoading.set(false);
      }
    });
    this.defaultsRequest = request;
    return request;
  }

  private acceptDefaults(saved: NotificationSettingsResponse) {
    this.defaultsVersion++;
    this.session.user.update((user) => user && { ...user, ...saved });
    this.defaultsError.set(false);
  }

  async setNotificationDefault(kind: GroupKind, muted: boolean) {
    const previous = this.notificationDefaults();
    if (!previous || this.defaultsSaving()) return;
    const key = kind === GroupKind.dm ? 'muteDirectChatsByDefault' : 'muteGroupChatsByDefault';
    const uid = this.session.user()?.uid;
    this.acceptDefaults({ ...previous, [key]: muted });
    const version = this.defaultsVersion;
    this.defaultsSaving.set(true);
    try {
      const saved = await this.response(this.usersApi.updateNotificationSettings({ [key]: muted }));
      if (this.session.user()?.uid === uid && this.defaultsVersion === version) this.acceptDefaults(saved);
    } catch (error) {
      if (this.session.user()?.uid === uid && this.defaultsVersion === version) this.acceptDefaults(previous);
      throw error;
    } finally {
      if (this.session.user()?.uid === uid) {
        this.defaultsSaving.set(false);
        if (this.defaultsDirty) void this.refreshNotificationDefaults();
      }
    }
  }

  acceptNotificationExceptions(rows: readonly NotificationException[], version: number) {
    this.remember(rows.map((row) => ({ ...row, id: row.chatId })));
    this.applyChatStates(
      rows.map((row) => [row.chatId, row] as const),
      version,
      true,
    );
  }

  constructor() {
    let account = this.session.user()?.uid;
    effect(() => {
      const uid = this.mentionAccount();
      if (uid === account) return;
      account = uid;
      this.revokedChats.clear();
      this.revokedThreads.clear();
      this.rewinds.clear();
      this.requests.clear();
      this.readRequests.clear();
      this.subscriptionRequests.clear();
      this.peerReadRequests.clear();
      this.peerReceiptReads.clear();
      this.peerReadVersions.clear();
      this.threadPeerReadVersions.clear();
      this.receiptPrivacyVersions.clear();
      this.clearAccessWatches();
      this.defaultsVersion++;
      this.defaultsRequest = undefined;
      this.defaultsDirty = false;
      this.remotePreferenceVersions.clear();
      this.remoteClearVersions.clear();
      this.notificationWriteVersions.clear();
      this.defaultsSaving.set(false);
      this.defaultsLoading.set(false);
      this.defaultsError.set(false);
      this.invalidate();
      for (const pins of this.pinScopes.values()) pins.clear();
      this.pinScopes.clear();
    });
    this.unreadSync.changes$.pipe(takeUntilDestroyed()).subscribe((states) => this.acceptReadStates(states));
    this.unreadSync.rewound$.pipe(takeUntilDestroyed()).subscribe(({ chatId, threadId }) => {
      // UnreadSync signals an accepted markedUnread immediately before delivering its state.
      this.markedUnreadKey = threadId ?? chatId;
    });
    this.messageSync.revoked$.pipe(takeUntilDestroyed()).subscribe(({ chatId }) => {
      const threads = new Set<SnowflakeID>();
      for (const [id, summary] of this.threadSummaries()) {
        if (summary.value.chatId === chatId) threads.add(id);
      }
      for (const [id, subscription] of this.subscriptions()) {
        if (subscription.chatId === chatId) threads.add(id);
      }
      for (const pins of this.pinScopes.values()) {
        if (pins.chatId === chatId && pins.threadId != null) threads.add(pins.threadId);
      }
      this.revokedThreads.set(chatId, threads);
      this.revokedChats.add(chatId);
      this.removeAccess(chatId);
      this.unreadSync.revoke(chatId);
    });
    this.messageSync.resets$.pipe(takeUntilDestroyed()).subscribe(({ chatId, reason }) => {
      if (
        reason === MessageSyncResetReason.noBaseline &&
        (this.revokedChats.delete(chatId) || this.inaccessible().has(chatId))
      ) {
        const threads = this.revokedThreads.get(chatId);
        this.revokedThreads.delete(chatId);
        this.accessVersions().set(chatId, this.snapshot());
        this.inaccessible.update((scopes) => {
          const next = new Set(scopes);
          next.delete(chatId);
          for (const id of threads ?? []) next.delete(id);
          return next;
        });
        this.unreadSync.restore(chatId);
        this.changed(ChatChangeKind.Restored, chatId);
      }
      if (requiresMessagePurge(reason)) this.purgeMessages(chatId);
      else if (reason === MessageSyncResetReason.expired || reason === MessageSyncResetReason.tooLarge)
        this.invalidatePinPreviews(chatId);
    });
    effect((onCleanup) => {
      this.muteTime();
      const now = Date.now();
      const ids = new Set([...this.entries().keys(), ...this.summaries().keys()]);
      const expirations = [...ids]
        .map((id) => ({ id, until: Date.parse(this.mutedUntil(id) ?? '') }))
        .filter(({ until }) => until > now && until - now <= 7 * 86400_000);
      if (!expirations.length) return;
      const timer = setTimeout(
        () => {
          const current = Date.now();
          this.muteTime.set(current);
          for (const { id, until } of expirations) if (until <= current) this.changed(ChatChangeKind.Read, id);
        },
        Math.max(0, Math.min(...expirations.map(({ until }) => until)) - Date.now()),
      );
      onCleanup(() => clearTimeout(timer));
    });
    effect(() => {
      this.mentionAccount();
      this.knownMentions.clear();
      this.pinResetVersions.clear();
    });
    effect(() => {
      if (!this.realtime.connected()) this.clearPeerReceipts();
    });
    this.realtime.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      if (reason === ResyncReason.Connected) {
        this.clearPeerReceipts();
        if (this.messageSync.active()) {
          this.clearAccessWatches();
        } else if (this.revokedChats.size) {
          // Keep the access fence until a new server snapshot confirms rejoin.
          // A removed chat no longer contributes to the list's visible watch.
          for (const chatId of this.revokedChats) {
            this.accessWatches.set(chatId, this.stateWatch.watch([{ chatId }]));
          }
          this.revokedChats.clear();
          this.revokedThreads.clear();
        }
      }
      this.muteTime.set(Date.now());
      for (const query of this.relationships().values()) void query.refresh();
      this.invalidate();
      // Group metadata and relationship policy have no complete change stream.
      // Read, subscription and pin state do; retain them on a healthy foreground.
      if (reason === ResyncReason.Foreground && this.realtime.connected()) return;
      void this.refreshNotificationDefaults();
      this.invalidateReads();
      this.invalidateThreadReads();
      this.invalidateSubscriptions();
      for (const pins of this.pinScopes.values()) pins.invalidate();
    });
    this.realtime.events$.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event.type === ServerWsMessageType.messageUpdated) {
        const message = event.payload;
        const kind = this.conversationInfo(message.chatId, message.replyRootId)?.kind;
        const previous = this.knownMentions.get(message.id)?.mentioned;
        const next = mentionsUser(message, this.session.user()?.uid);
        this.rememberMentions([message]);
        if (
          (previous == null
            ? next || this.cachedUnreadMentions(message.chatId, message.replyRootId) !== 0
            : previous !== next) &&
          kind !== GroupKind.dm &&
          !(kind === GroupKind.group && this.blocks.hides(message))
        ) {
          this.changed(ChatChangeKind.Attention, message.chatId, message.replyRootId);
        }
      }
      if (isMessageChange(event)) {
        this.receiveChange(event);
        for (const pins of this.pinScopes.values()) pins.receiveChange(event);
      }
      switch (event.type) {
        case ServerWsMessageType.chatMembershipChanged:
          this.membershipChanged(event.payload.chatId, false);
          break;
        case ServerWsMessageType.membershipMessagePolicyChanged:
          // Notifications carry no setting snapshot. Failed reads remain stale and retry on normal access.
          void this.refreshMembershipPolicy(event.payload.chatId).catch(() => {});
          break;
        case ServerWsMessageType.groupSpeakingModeChanged:
          this.acceptGroupSpeakingMode(event.payload);
          break;
        case ServerWsMessageType.memberSpeakingModeChanged:
          this.acceptMemberSpeakingMode(event.payload);
          break;
        case ServerWsMessageType.readReceiptChanged:
          if (event.payload.privacyChanged || event.payload.peerLastReadMessageId != null)
            this.applyPeerRead(event.payload);
          break;
        case ServerWsMessageType.friendshipRemoved:
          void this.refreshRelationship(event.payload.actorUid);
          break;
        case ServerWsMessageType.friendRequestResolved:
          void this.refreshRelationship(event.payload.byUid);
          break;
        case ServerWsMessageType.message:
          if (isMembershipMessage(event.payload)) {
            const { chatId, sender, systemKind, systemLinks } = event.payload;
            const uid =
              systemKind === SystemMessageKind.member_left || systemKind === SystemMessageKind.member_joined
                ? sender.uid
                : systemLinks?.uid;
            // Our own joins and revocations have dedicated events, including in groups with hidden announcements.
            if (uid != null && uid !== this.mentionAccount())
              this.membershipChanged(
                chatId,
                systemKind === SystemMessageKind.member_left || systemKind === SystemMessageKind.member_removed,
                uid,
              );
          }
          this.rememberMentions([event.payload]);
          if (event.payload.replyRootId) {
            this.receiveThreadMessage(event.payload, event.payload.replyRootId);
          } else this.receiveMessage(event.payload);
          break;
        case ServerWsMessageType.threadUpdate: {
          const { threadRootId, replyCount, lastReplyAt } = event.payload;
          const current = this.threadSummaries().get(threadRootId);
          if (current && !this.threadUpdateNeedsRow(event.payload)) {
            const next = { value: { ...current.value, replyCount, lastReplyAt }, version: ++this.version };
            this.recordThreadActivity(current, next, event.payload);
            this.threadSummaries.update((entries) => new Map(entries).set(threadRootId, next));
          }
          break;
        }
        case ServerWsMessageType.threadMembershipChanged:
          if (event.payload.status)
            this.receiveSubscription(
              event.payload.chatId,
              event.payload.threadRootId,
              event.payload.status,
              event.payload.muteOnly,
            );
          else this.invalidateSubscriptions(event.payload.threadRootId);
          break;
        case ServerWsMessageType.notificationExceptionsCleared: {
          const version = this.snapshot();
          this.remoteClearVersions.set(event.payload.kind, version);
          for (const id of event.payload.chatIds) this.remotePreferenceVersions.set(id, version);
          this.applyClearedExceptions(event.payload, version);
          break;
        }
        case ServerWsMessageType.notificationSettingsChanged:
          this.acceptDefaults(event.payload);
          break;
        case ServerWsMessageType.chatNotificationSettingChanged:
          this.remotePreferenceVersions.set(event.payload.chatId, this.snapshot());
          this.notificationWriteVersions.set(event.payload.chatId, this.snapshot());
          this.applyChatState(event.payload.chatId, event.payload);
          this.preferenceChanges.next(event.payload.kind);
          break;
        case ServerWsMessageType.chatArchiveStateChanged:
          this.applyChatState(event.payload.chatId, event.payload);
          break;
        case ServerWsMessageType.pinsReordered: {
          const { chatId, threadRootId } = event.payload;
          const pins = this.pinScopes.get(threadRootId ?? chatId);
          if (pins?.chatId === chatId) pins.applyOrder(event.payload);
          break;
        }
        case ServerWsMessageType.pinAdded:
        case ServerWsMessageType.pinRemoved:
        case ServerWsMessageType.threadPinAdded:
        case ServerWsMessageType.threadPinRemoved: {
          const { chatId, threadRootId, pinId, pin } = event.payload;
          const pins = this.pinScopes.get(threadRootId ?? chatId);
          const removed =
            event.type === ServerWsMessageType.pinRemoved || event.type === ServerWsMessageType.threadPinRemoved;
          if (pins?.chatId === chatId && (removed || pin)) pins.apply(pinId, removed ? undefined : pin);
          break;
        }
      }
    });
  }

  private clearAccessWatches() {
    for (const stop of this.accessWatches.values()) stop();
    this.accessWatches.clear();
  }

  private clearPeerReceipts() {
    this.readConnectionVersion = this.snapshot();
    this.peerReads.set(new Map());
    this.threadPeerReads.set(new Map());
  }

  /** Update loaded DM previews from an authorized receipt or an invalidation. */
  applyPeerRead({
    chatId,
    threadRootId,
    readerUid,
    privacyChanged,
    peerLastReadMessageId,
    personalRevision,
  }: ReadReceiptChangedPayload) {
    if (privacyChanged) {
      this.receiptPrivacyVersions.set(chatId, ++this.version);
      if (this.peerReads().has(chatId)) void this.refreshPeerRead(chatId, undefined, true);
      for (const [rootId, { value }] of this.threadSummaries()) {
        if (value.chatId === chatId && value.chatKind === GroupKind.dm) void this.refreshPeerRead(chatId, rootId, true);
      }
      return;
    }
    if (this.session.user() == null || !this.isAccessible(chatId, threadRootId)) return;
    const info = this.conversationInfo(chatId, threadRootId ?? undefined);
    if (
      info?.kind !== GroupKind.dm ||
      readerUid === this.session.user()?.uid ||
      (readerUid != null && info.peer && readerUid !== info.peer.uid)
    )
      return;
    if (threadRootId && !this.threadSummaries().has(threadRootId)) return;
    if (peerLastReadMessageId != null && personalRevision != null) {
      const key = threadRootId ?? chatId;
      const revision = BigInt(personalRevision);
      if ((this.peerRevisions().get(key) ?? -1n) >= revision) return;
      this.peerRevisions().set(key, revision);
      const reads = threadRootId ? this.threadPeerReads : this.peerReads;
      const versions = threadRootId ? this.threadPeerReadVersions : this.peerReadVersions;
      versions.set(key, this.snapshot());
      reads.update((entries) => new Map(entries).set(key, peerLastReadMessageId));
      return;
    }
    void this.refreshPeerRead(chatId, threadRootId);
  }

  private async refreshPeerRead(chatId: SnowflakeID, threadId?: SnowflakeID, clear = false) {
    const key = threadId ?? chatId;
    const reads = threadId ? this.threadPeerReads : this.peerReads;
    const versions = threadId ? this.threadPeerReadVersions : this.peerReadVersions;
    versions.set(key, ++this.version);
    if (clear) reads.update((entries) => new Map(entries).set(key, undefined));
    const pending = this.peerReadRequests.get(key);
    if (pending) {
      pending.again = true;
      return;
    }
    const request = { again: false };
    this.peerReadRequests.set(key, request);
    const uid = this.session.user()?.uid;
    try {
      do {
        request.again = false;
        const version = versions.get(key)!;
        try {
          const receipt = await this.response(this.getPeerRead(chatId, threadId));
          if (!this.acceptsReadResponse({ chatId, threadId }, uid, version)) return;
          if (versions.get(key) === version && version >= this.readConnectionVersion)
            reads.update((entries) => new Map(entries).set(key, receipt.lastReadMessageId));
        } catch {
          // A failed refresh keeps the last authorized receipt; privacy invalidation already cleared it.
        }
      } while (request.again && !this.destroyRef.destroyed && this.session.user()?.uid === uid);
    } finally {
      if (this.peerReadRequests.get(key) === request) this.peerReadRequests.delete(key);
    }
  }

  /** Share the authorized wire read between list and page callers of the same scope. */
  getPeerRead(chatId: SnowflakeID, threadId?: SnowflakeID): Observable<ReadReceiptResponse> {
    const key = threadId ?? chatId;
    const uid = this.session.user()?.uid;
    const scope = { chatId, threadId };
    this.requireReadScope(scope, uid);
    const generation = Math.max(
      this.receiptPrivacyVersions.get(chatId) ?? 0,
      this.readConnectionVersion,
      this.accessVersions().get(chatId) ?? 0,
      threadId == null ? 0 : (this.accessVersions().get(threadId) ?? 0),
    );
    const pending = this.peerReceiptReads.get(key);
    if (pending && pending.uid === uid && pending.generation === generation) return pending.result;
    // A privacy change needs a fresh authorization even if an older read is still in flight.
    const result = this.api.getReadReceipt(scope).pipe(
      finalize(() => {
        if (this.peerReceiptReads.get(key)?.result === result) this.peerReceiptReads.delete(key);
      }),
      share(),
    );
    this.peerReceiptReads.set(key, { chatId, uid, generation, result });
    return result;
  }

  snapshot() {
    return ++this.version;
  }

  /** Reuse an active conversation's authorized response for already loaded list previews. */
  acceptPeerRead(
    chatId: SnowflakeID,
    threadId: SnowflakeID | undefined,
    readThrough: SnowflakeID | undefined,
    version: number,
  ) {
    const key = threadId ?? chatId;
    const reads = threadId ? this.threadPeerReads : this.peerReads;
    const versions = threadId ? this.threadPeerReadVersions : this.peerReadVersions;
    if (
      !this.acceptsSnapshot(chatId, version, threadId) ||
      !reads().has(key) ||
      Math.max(versions.get(key) ?? 0, this.receiptPrivacyVersions.get(chatId) ?? 0, this.readConnectionVersion) >
        version
    )
      return;
    versions.set(key, version);
    reads.update((entries) => new Map(entries).set(key, readThrough));
  }

  pins(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const key = threadId ?? chatId;
    let pins = this.pinScopes.get(key);
    if (!pins) {
      pins = new ChatPins(
        chatId,
        threadId,
        this.rpc.pins,
        this.realtime,
        this.destroyRef,
        () => this.isAccessible(chatId, threadId),
        () => this.session.user()?.uid,
      );
      this.pinScopes.set(key, pins);
    }
    return pins;
  }
  get(id: SnowflakeID): ChatInfo | undefined {
    if (!this.isAccessible(id)) return undefined;
    const info = this.entries().get(id);
    const speaking = this.speakingStates().get(id)?.value;
    return info && speaking ? { ...info, ...speaking } : info;
  }
  conversationInfo(chatId: SnowflakeID, threadId?: SnowflakeID): ChatInfo | undefined {
    const chat = this.get(chatId);
    if (chat || threadId == null) return chat;
    const thread = this.threadSummary(threadId);
    if (thread?.chatId !== chatId) return undefined;
    return { kind: thread.chatKind, name: thread.chatName, avatar: thread.chatAvatar, peer: thread.peer };
  }
  speakingMode(chatId: SnowflakeID) {
    if (!this.isAccessible(chatId)) return undefined;
    return this.speakingStates().get(chatId)?.value.effectiveSpeakingMode;
  }
  groupChatWriteRestricted(chatId: SnowflakeID, kind = this.get(chatId)?.kind) {
    return kind === GroupKind.group && this.session.user()?.groupChatWriteRestricted === true;
  }
  groupChatWriteDisabled(chatId: SnowflakeID, kind = this.get(chatId)?.kind) {
    return kind !== GroupKind.dm && this.session.user()?.groupChatWriteRestricted === true;
  }
  canSpeak(chatId: SnowflakeID, action: SpeakingAction, kind = this.get(chatId)?.kind) {
    return (
      kind === GroupKind.dm ||
      (!this.groupChatWriteDisabled(chatId, kind) && allowsSpeaking(this.speakingMode(chatId), action))
    );
  }
  private applySpeakingState(chatId: SnowflakeID, patch: SpeakingState, version = this.snapshot(), fromRead = false) {
    const previous = this.speakingStates().get(chatId);
    const value = { ...previous?.value };
    let groupVersion = previous?.groupVersion ?? 0;
    let roleVersion = previous?.roleVersion ?? 0;
    let memberVersion = previous?.memberVersion ?? 0;
    if ('speakingMode' in patch && version >= groupVersion && !(fromRead && this.pendingSpeakingWrites().has(chatId))) {
      value.speakingMode = patch.speakingMode;
      groupVersion = version;
    }
    if ('myRole' in patch && version >= roleVersion) {
      value.myRole = patch.myRole;
      roleVersion = version;
    }
    if (('mySpeakingMode' in patch || fromRead) && version >= memberVersion) {
      value.mySpeakingMode = patch.mySpeakingMode;
      memberVersion = version;
    }
    value.effectiveSpeakingMode = effectiveSpeakingMode(value.myRole, value.speakingMode, value.mySpeakingMode);
    this.speakingStates.update((states) =>
      new Map(states).set(chatId, { value, groupVersion, memberVersion, roleVersion }),
    );
  }
  // Profile links can receive live changes even before the chat itself has been loaded.
  profileGroupChanges(chatId: SnowflakeID, uid: number, version: number) {
    const state = this.speakingStates().get(chatId);
    return {
      roleChanged: !!state && state.roleVersion > version,
      role: state?.value.myRole,
      speakingMode: state && state.groupVersion > version ? state.value.speakingMode : undefined,
      memberChanged: (this.memberVersions().get(`${chatId}/${uid}`) ?? 0) > version,
    };
  }

  groupReadDenied(chatId: SnowflakeID) {
    const state = this.speakingStates().get(chatId);
    return (
      !!state && state.roleVersion > 0 && state.value.myRole == null && this.acceptsSnapshot(chatId, state.roleVersion)
    );
  }

  // A rejected group read does not establish membership. Access sync owns removal and rejoin.
  acceptGroupReadError(chatId: SnowflakeID, version: number, error: unknown) {
    if (isGroupReadDenial(error)) this.acceptManagementDenial(chatId, version, undefined);
  }

  acceptManagementDenial(chatId: SnowflakeID, version: number, myRole: GroupRole.member | undefined) {
    if (!this.acceptsSnapshot(chatId, version) || (this.speakingStates().get(chatId)?.roleVersion ?? 0) > version)
      return;
    if (myRole == null) this.detailsFresh.delete(chatId);
    this.applySpeakingState(chatId, { myRole }, version);
    this.joinRequests.removeChat(chatId);
  }
  private acceptGroupSpeakingMode(state: GroupSpeakingModeResponse, version = this.snapshot()) {
    this.applySpeakingState(state.chatId, { speakingMode: state.speakingMode }, version);
  }
  private acceptMemberSpeakingMode(state: MemberSpeakingModeResponse, version = this.snapshot()) {
    const key = `${state.chatId}/${state.uid}`;
    if ((this.memberVersions().get(key) ?? 0) > version) return;
    this.memberVersions().set(key, version);
    this.applySpeakingState(
      state.chatId,
      {
        speakingMode: state.groupSpeakingMode,
        ...(state.uid === this.session.user()?.uid ? { myRole: state.role, mySpeakingMode: state.speakingMode } : {}),
      },
      version,
    );
    this.memberChanges.next({
      chatId: state.chatId,
      uid: state.uid,
      state: { role: state.role, speakingMode: state.speakingMode },
    });
  }
  async setMemberRole(chatId: SnowflakeID, uid: number, role: GroupRole) {
    const account = this.session.user()?.uid;
    const version = this.snapshot();
    const member = await this.response(this.membersApi.updateMember({ chatId, uid, role }));
    const key = `${chatId}/${uid}`;
    if (account !== this.session.user()?.uid || (this.memberVersions().get(key) ?? 0) > version) return;
    this.memberVersions().set(key, version);
    this.memberChanges.next({ chatId, uid, state: { role: member.role, speakingMode: member.speakingMode } });
  }
  async removeMember(chatId: SnowflakeID, uid: number, deleteMessages?: DeleteMessages) {
    const account = this.session.user()?.uid;
    await this.response(this.membersApi.removeMember({ chatId, uid, deleteMessages }));
    if (account !== this.session.user()?.uid) return;
    this.memberVersions().set(`${chatId}/${uid}`, this.snapshot());
    this.membershipChanged(chatId, true, uid);
    this.memberChanges.next({ chatId, uid });
  }
  async setSpeakingMode(chatId: SnowflakeID, speakingMode: SpeakingMode) {
    const uid = this.session.user()?.uid;
    const version = this.snapshot();
    this.pendingSpeakingWrites().set(chatId, version);
    try {
      const state = await this.response(this.groupsApi.updateSpeakingMode({ chatId, speakingMode }));
      if (uid !== this.session.user()?.uid) return;
      const current = this.speakingStates().get(chatId);
      // A WS snapshot is authoritative even if this RPC response arrives later.
      this.acceptGroupSpeakingMode(
        current && current.groupVersion > version ? { chatId, speakingMode: current.value.speakingMode! } : state,
      );
    } finally {
      if (this.pendingSpeakingWrites().get(chatId) === version) this.pendingSpeakingWrites().delete(chatId);
    }
  }
  async setMemberSpeakingMode(chatId: SnowflakeID, uid: number, speakingMode: SpeakingMode) {
    const account = this.session.user()?.uid;
    const version = this.snapshot();
    const state = await this.response(this.membersApi.updateMemberSpeakingMode({ chatId, uid, speakingMode }));
    if (account === this.session.user()?.uid) {
      this.acceptMemberSpeakingMode(state, version);
    }
  }
  remember(chats: readonly (ChatInfo & { id: SnowflakeID; membershipMessagePolicy?: MembershipMessagePolicy })[]) {
    chats = chats.filter((chat) => this.isAccessible(chat.id));
    if (!chats.length) return;
    for (const chat of chats) this.acceptMembershipPolicy(chat.id, chat.membershipMessagePolicy);
    this.entries.update((entries) => {
      const next = new Map(entries);
      for (const { id, kind, name, avatar, peer } of chats) {
        next.set(id, { ...entries.get(id), kind, name, avatar, peer });
        this.fresh.add(id);
      }
      return next;
    });
  }
  invalidate() {
    this.revision++;
    this.fresh.clear();
    this.detailsFresh.clear();
  }
  ensure(id: SnowflakeID, active?: () => boolean): Promise<void> {
    if (this.fresh.has(id)) return Promise.resolve();
    return this.ensureDetails(id, active);
  }
  acceptJoinedChat(chat: GroupInfoResponse, version: number) {
    if (!this.isAccessible(chat.id) || (this.accessVersions().get(chat.id) ?? 0) > version) return;
    this.remember([chat]);
    this.applyDetails(chat, version);
  }
  private applyDetails(chat: GroupInfoResponse, version: number) {
    if (!this.isAccessible(chat.id) || (this.accessVersions().get(chat.id) ?? 0) > version) return;
    const { id, myRole, description, visibility } = chat;
    this.applySpeakingState(id, chat, version, true);
    if (chat.kind === GroupKind.group) {
      const role = this.speakingStates().get(id)?.value.myRole;
      if (role === GroupRole.admin) this.joinRequests.discoveredAdmin(id);
      else if (role === GroupRole.member) this.joinRequests.removeChat(id);
    }
    this.applyChatStates([[id, chat]], version, true);
    this.entries.update((entries) =>
      new Map(entries).set(id, { ...entries.get(id)!, myRole, description, visibility }),
    );
    this.detailsFresh.add(id);
  }
  ensureDetails(id: SnowflakeID, active = () => true): Promise<void> {
    if (!this.isAccessible(id)) return Promise.resolve();
    if (this.detailsFresh.has(id)) return Promise.resolve();
    return shareDetailRead(this.requests, id, active, async (needed) => {
      while (!this.destroyRef.destroyed && !this.detailsFresh.has(id) && needed()) {
        const revision = this.revision;
        const cached = this.entries().get(id);
        const version = this.snapshot();
        const uid = this.session.user()?.uid;
        let chat: GroupInfoResponse;
        try {
          chat = await firstValueFrom(this.groupsApi.get({ chatId: id }).pipe(takeUntilDestroyed(this.destroyRef)));
        } catch (error) {
          if (uid === this.session.user()?.uid && revision === this.revision)
            this.acceptGroupReadError(id, version, error);
          throw error;
        }
        if (!this.isAccessible(id) || (this.accessVersions().get(id) ?? 0) > version) return;
        if (uid !== this.session.user()?.uid) return;
        if (revision !== this.revision) continue;
        if (this.entries().get(id) === cached) this.remember([chat]);
        if (!this.acceptMembershipPolicy(id, chat.membershipMessagePolicy)) continue;
        this.applyDetails(chat, version);
      }
    });
  }

  chatState(id: SnowflakeID) {
    if (!this.isAccessible(id)) return undefined;
    const summary = this.summaries().get(id);
    return summary?.stateVersion ? summary.value : undefined;
  }

  chat(id: SnowflakeID): ChatListItem {
    // Query membership only contains IDs accepted from a complete list response.
    return {
      id,
      membershipMessagePolicy: this.membershipPolicy(id),
      ...this.entries().get(id)!,
      ...this.summaries().get(id)?.value,
      ...(this.readStates().get(id)?.state ?? { unreadCount: 0 }),
      peerLastReadMessageId: this.peerReads().get(id),
      isMuted: this.isMuted(id),
    } as ChatListItem;
  }

  acceptChats(chats: readonly ChatListItem[], version: number, policyGeneration = this.revision) {
    chats = chats.filter((chat) => this.isAccessible(chat.id) && (this.accessVersions().get(chat.id) ?? 0) <= version);
    if (policyGeneration !== this.revision) return;
    const summaries = new Map(this.summaries());
    for (const chat of chats) {
      const current = summaries.get(chat.id);
      const lastMessage = this.listPreview(chat.lastMessage, version, chat.id);
      if (lastMessage) this.rememberMentions([lastMessage], version);
      // A newer arrival only wins if it is still visible under this response's policy.
      const previewRevoked =
        chat.membershipMessagePolicy?.canView === false &&
        current?.value.lastMessage &&
        isMembershipMessage(current.value.lastMessage);
      const acceptPreview = !current || current.previewVersion <= version || previewRevoked;
      let previewVersion = Math.max(current?.previewVersion ?? 0, version);
      if (acceptPreview && lastMessage?.isDeleted && lastMessage !== chat.lastMessage) {
        const known = current?.value.lastMessage;
        if (known?.id !== lastMessage.id || !known.isDeleted) {
          previewVersion = ++this.version;
          this.checkRecalledPreview(chat.id, lastMessage.id);
        }
      }
      summaries.set(chat.id, {
        value: {
          ...(current?.value ?? {}),
          ...(acceptPreview ? { lastMessage, lastMessageAt: chat.lastMessageAt } : {}),
        },
        previewVersion,
        stateVersion: Math.max(current?.stateVersion ?? 0, version),
      });
    }
    this.applyChatStates(
      chats.map((chat) => [chat.id, chat] as const),
      version,
      true,
      summaries,
    );
    this.peerReads.update((reads) => {
      const next = new Map(reads);
      for (const chat of chats) {
        if (
          Math.max(
            this.peerReadVersions.get(chat.id) ?? 0,
            this.receiptPrivacyVersions.get(chat.id) ?? 0,
            this.readConnectionVersion,
          ) > version
        )
          continue;
        next.set(chat.id, chat.peerLastReadMessageId);
        this.peerReadVersions.set(chat.id, version);
      }
      return next;
    });
    // Commit the authorized preview before policy notifications can clear it or trigger another read.
    this.remember(chats);
  }

  private receiveMessage(message: MessageResponse) {
    if (!this.isAccessible(message.chatId)) return;
    const previous = this.summaries().get(message.chatId)?.value.lastMessage;
    if (previous?.id === message.id) return;
    if (
      !this.isChatMessageVisible(message) ||
      (previous && previous.id > message.id && this.isChatMessageVisible({ ...previous, chatId: message.chatId }))
    )
      return;
    const preview = toMessagePreview(message);
    this.updatePreview(message.chatId, preview);
  }

  private receiveThreadMessage(message: MessageResponse, rootId: SnowflakeID) {
    if (!this.isAccessible(message.chatId, rootId)) return;
    const current = this.threadSummaries().get(rootId);
    // Membership and unknown threads still come from the list query.
    if (!current || (current.value.lastReply && current.value.lastReply.id >= message.id)) return;
    this.threadSummaries.update((summaries) =>
      new Map(summaries).set(rootId, {
        value: {
          ...current.value,
          lastReply: toMessagePreview(message),
          lastReplyAt: message.createdAt,
          replyCount:
            message.messageType === MessageType.system
              ? current.value.replyCount
              : Math.max(1, current.value.replyCount),
        },
        version: ++this.version,
      }),
    );
  }

  /** Whether this row can affect the chat list, including a refresh for an unloaded chat. */
  isChatMessageVisible(message: Pick<MessageResponse, 'chatId' | 'messageType' | 'systemKind'>) {
    if (isThreadNotice(message)) return false;
    return (
      (this.session.user()?.showMembershipMessages !== false &&
        this.membershipPolicy(message.chatId)?.canView !== false) ||
      this.get(message.chatId)?.kind === GroupKind.dm ||
      !isMembershipMessage(message)
    );
  }

  private updatePreview(chatId: SnowflakeID, preview: MessagePreview) {
    const current = this.summaries().get(chatId);
    const version = ++this.version;
    this.summaries.update((items) =>
      new Map(items).set(chatId, {
        value: {
          ...current?.value,
          lastMessage: preview,
          lastMessageAt: preview.createdAt,
        },
        previewVersion: version,
        stateVersion: current?.stateVersion ?? 0,
      }),
    );
  }

  /** A loaded, contiguous latest range can resolve a recall without another list read. */
  restoreChatPreview(chatId: SnowflakeID, deletedIds: ReadonlySet<SnowflakeID>, previous?: MessageResponse) {
    const current = this.summaries().get(chatId);
    if (!current?.value.lastMessage || !deletedIds.has(current.value.lastMessage.id)) return;
    this.summaries.update((summaries) =>
      new Map(summaries).set(chatId, {
        ...current,
        value: {
          ...current.value,
          lastMessage: previous && toMessagePreview(previous),
          lastMessageAt: previous?.createdAt,
        },
        previewVersion: ++this.version,
      }),
    );
  }

  restoreThreadPreview(
    chatId: SnowflakeID,
    rootId: SnowflakeID,
    deletedIds: ReadonlySet<SnowflakeID>,
    previous?: MessageResponse,
  ) {
    const current = this.threadSummaries().get(rootId);
    if (current?.value.chatId !== chatId || !current.value.lastReply || !deletedIds.has(current.value.lastReply.id))
      return;
    this.threadSummaries.update((summaries) =>
      new Map(summaries).set(rootId, {
        value: {
          ...current.value,
          lastReply: previous && toMessagePreview(previous),
          lastReplyAt: previous?.createdAt ?? current.value.subscribedAt,
          // Only a complete range can prove there are no remaining replies.
          replyCount: previous ? current.value.replyCount : 0,
        },
        version: ++this.version,
      }),
    );
    return true;
  }

  private receiveChange(change: MessageChange) {
    if (change.type === ServerWsMessageType.reactionUpdated) return;
    const { chatId } = change.payload;
    const incoming =
      change.type === ServerWsMessageType.messagesBulkDeleted ? undefined : toMessagePreview(change.payload);
    const deleted = new Set(recalledMessageIds(change));
    const edited = deleted.size ? undefined : incoming;
    const directlyChanged = (id: SnowflakeID) => id === incoming?.id || deleted.has(id);
    const update = (message: MessagePreview): MessagePreview => {
      if (incoming && message.id === incoming.id) return incoming;
      if (edited) return replacePinTarget(message, edited);
      return redactRecalledPreview(message, deleted)!;
    };
    const current = this.summaries().get(chatId);
    const latest = current?.value.lastMessage;
    if (latest) {
      const next = update(latest);
      if (next !== latest && !(latest.isDeleted && next.isDeleted)) {
        if (directlyChanged(latest.id)) {
          this.updatePreview(chatId, next);
          if (change.type === ServerWsMessageType.messageUpdated && next.isDeleted)
            this.checkRecalledPreview(chatId, next.id);
        } else {
          // Changing the embedded target says nothing about which message is latest.
          this.summaries.update((entries) =>
            new Map(entries).set(chatId, {
              ...current,
              value: { ...current.value, lastMessage: next },
            }),
          );
        }
      }
    }
    this.threadSummaries.update(
      (entries) =>
        new Map(
          [...entries].map(([id, entry]) => {
            if (entry.value.chatId !== chatId) return [id, entry];
            const root = update(entry.value.threadRootMessage);
            const last = entry.value.lastReply && update(entry.value.lastReply);
            if (root === entry.value.threadRootMessage && last === entry.value.lastReply) return [id, entry];
            const rootChanged = root !== entry.value.threadRootMessage && directlyChanged(root.id);
            const lastChanged = last && last !== entry.value.lastReply && directlyChanged(last.id);
            const next = {
              value: { ...entry.value, threadRootMessage: root, lastReply: last },
              version: rootChanged || lastChanged ? ++this.version : entry.version,
            };
            if (!lastChanged) {
              const activity =
                this.threadActivityUpdates.get(entry) ?? (rootChanged ? { previousVersion: entry.version } : undefined);
              if (activity) this.threadActivityUpdates.set(next, activity);
            }
            return [id, next];
          }),
        ),
    );
  }

  private checkRecalledPreview(chatId: SnowflakeID, messageId: SnowflakeID, threadId?: SnowflakeID) {
    // Let the current list snapshot commit and the loaded timeline restore any known predecessor first.
    queueMicrotask(() => {
      if (this.destroyRef.destroyed) return;
      const preview = threadId
        ? this.threadSummaries().get(threadId)?.value.lastReply
        : this.summaries().get(chatId)?.value.lastMessage;
      if (preview?.id === messageId && preview.isDeleted)
        this.changed(ChatChangeKind.PreviewRecalled, chatId, threadId);
    });
  }

  knownSender(id: SnowflakeID) {
    return this.knownMentions.get(id)?.senderUid;
  }

  rememberMentions(
    messages: readonly (Pick<MessageResponse, 'id' | 'message' | 'sender' | 'mentions' | 'metadata' | 'forwardedFrom'> &
      Pick<MessagePreview, 'forwardedFromName'>)[],
    version = ++this.version,
  ) {
    for (const message of messages) {
      if ((this.knownMentions.get(message.id)?.version ?? 0) > version) continue;
      this.knownMentions.delete(message.id);
      this.knownMentions.set(message.id, {
        senderUid: message.sender.uid,
        mentioned: !message.forwardedFromName && mentionsUser(message, this.session.user()?.uid),
        version,
      });
      if (this.knownMentions.size > 256) this.knownMentions.delete(this.knownMentions.keys().next().value!);
    }
  }

  private acceptsReadResponse({ chatId, threadId }: ConversationRef, uid: number | undefined, version: number) {
    return (
      !this.destroyRef.destroyed && uid === this.session.user()?.uid && this.acceptsSnapshot(chatId, version, threadId)
    );
  }

  private requireReadScope(scope: ConversationRef, uid: number | undefined) {
    if (!this.acceptsReadResponse(scope, uid, this.version)) throw new EmptyError();
  }

  private async selectUnread(scope: ConversationRef) {
    const uid = this.session.user()?.uid;
    const version = this.version;
    this.requireReadScope(scope, uid);
    const state = await this.unreadSync.select(scope);
    if (this.readConnectionVersion > version || !this.acceptsReadResponse(scope, uid, version)) throw new EmptyError();
    if (!state.accessible) throw new EmptyError();
    // A newer event may already have replaced the selected state.
    return this.cachedScopeRead(scope.chatId, scope.threadId)?.state ?? state;
  }

  private cachedScopeRead(chatId: SnowflakeID, threadId?: SnowflakeID) {
    if (!this.isAccessible(chatId, threadId)) return undefined;
    return threadId == null ? this.readStates().get(chatId) : this.threadReads().get(threadId);
  }

  pendingReadThrough(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const request = this.readRequests.get(threadId ?? chatId);
    return request?.queued ?? request?.target;
  }

  cachedReadState(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return read && !read.dirty && this.unreadSync.isFresh({ chatId, threadId }) ? read.state : undefined;
  }

  lastReadMessageId(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return read?.state.lastReadMessageId;
  }

  unreadCount(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return read?.state.unreadCount ?? 0;
  }

  unreadReactions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return read?.state.unreadReactions ?? 0;
  }

  cachedUnreadReactions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return read && !read.dirty && this.unreadSync.isFresh({ chatId, threadId })
      ? read.state.unreadReactions
      : undefined;
  }

  cachedUnreadMentions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return read && !read.dirty && this.unreadSync.isFresh({ chatId, threadId }) ? read.state.unreadMentions : undefined;
  }

  unreadMentions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return read?.state.unreadMentions ?? 0;
  }

  /** Reconcile an unversioned reaction acknowledgement without replacing ordered events. */
  applyReactionRead(chatId: SnowflakeID, threadId: SnowflakeID | undefined, unreadReactions: number) {
    if (
      this.isAccessible(chatId, threadId) &&
      this.cachedUnreadReactions(chatId, threadId) !== Number(unreadReactions > 0)
    )
      this.unreadSync.invalidate({ chatId, threadId });
  }

  /**
   * Cursor before the current unread messages, including the beginning of unread history.
   * Shares its source and dirty tolerance with unreadCount so navigation can use it mid-refresh.
   */
  unreadBoundary(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = this.cachedScopeRead(chatId, threadId);
    return unreadHistoryBoundary(read?.state, threadId);
  }

  private invalidateReads() {
    this.readStates.update((states) => new Map([...states].map(([id, read]) => [id, { ...read, dirty: true }])));
  }

  private applyChatState(chatId: SnowflakeID, state: ChatState, version = this.snapshot()) {
    this.applyChatStates([[chatId, state]], version);
  }

  private applyChatStates(
    updates: readonly (readonly [SnowflakeID, ChatState])[],
    version: number,
    fromRead = false,
    items = new Map(this.summaries()),
  ) {
    if (!updates.length) return;
    const allVersions = new Map(this.stateVersions());
    const pending = this.pendingStateWrites();
    for (const [chatId, state] of updates) {
      const current = items.get(chatId);
      const versions = { ...allVersions.get(chatId) };
      const patch: ChatState = {};
      for (const key of stateFields) {
        // A read started during a save can still reflect the state before commit.
        // Only another write or a server event can supersede the pending fields.
        if (fromRead && pending.get(chatId)?.[key] != null) continue;
        if (key in state && (versions[key] ?? 0) <= version) {
          Object.assign(patch, { [key]: state[key] });
          versions[key] = version;
        }
      }
      allVersions.set(chatId, versions);
      items.set(chatId, {
        value: { ...current?.value, ...patch },
        previewVersion: current?.previewVersion ?? 0,
        stateVersion: Math.max(current?.stateVersion ?? 0, version),
      });
    }
    this.stateVersions.set(allVersions);
    this.summaries.set(items);
  }

  private changed(kind: ChatChangeKind, chatId: SnowflakeID, threadId?: SnowflakeID, readThrough?: SnowflakeID) {
    if (threadId == null && (kind === ChatChangeKind.Removed || kind === ChatChangeKind.Restored))
      this.membershipChanged(chatId, kind === ChatChangeKind.Removed);
    this.changes.next({ kind, chatId, threadId, readThrough });
  }
  getReadState(chatId: SnowflakeID): Promise<ReadStateResponse> {
    const cached = this.cachedReadState(chatId);
    return cached ? Promise.resolve(cached) : this.selectUnread({ chatId });
  }

  markRead(chatId: SnowflakeID, messageId: SnowflakeID): Promise<void> {
    if (this.rewinds.has(chatId)) return Promise.resolve();
    return this.markConversationRead({ chatId }, messageId);
  }

  private markConversationRead(scope: ConversationRef, messageId: SnowflakeID): Promise<void> {
    const { chatId, threadId } = scope;
    const key = threadId ?? chatId;
    if (this.destroyRef.destroyed || !this.isAccessible(chatId, threadId)) return Promise.resolve();
    if (!this.unreadSync.available()) return Promise.reject(new RpcTransportError('disconnected'));
    const current = this.readRequests.get(key);
    if (current) {
      if (messageId > (current.queued ?? current.target)) current.queued = messageId;
      return current.promise;
    }
    const uid = this.session.user()?.uid;
    const version = this.version;
    const valid = () => this.acceptsReadResponse(scope, uid, version) && this.readConnectionVersion <= version;
    const acknowledged = () => {
      const read = this.cachedScopeRead(chatId, threadId);
      return !read?.dirty && this.unreadSync.isFresh(scope) ? read?.state.lastReadMessageId : undefined;
    };
    const previous = acknowledged();
    if (previous != null && messageId <= previous) return Promise.resolve();
    const request: PendingRead = { target: messageId, promise: Promise.resolve() };
    request.promise = (async () => {
      do {
        const target = request.target;
        const cursor = acknowledged();
        if (cursor != null && target <= cursor) return;
        const result = await this.response(this.api.advanceRead({ ...scope, messageId: target })).catch(
          (error: unknown) => {
            if (valid()) this.reconcileUnknownRead(scope, error);
            throw error;
          },
        );
        if (!valid()) return;
        this.unreadSync.advanced(scope, result);
        if (this.readRequests.get(key) !== request) return;
        const known = this.cachedScopeRead(chatId, threadId);
        if (!known || known.dirty || !this.unreadSync.isFresh(scope)) await this.selectUnread(scope);
        const through = this.lastReadMessageId(chatId, threadId);
        const queued = request.queued;
        if (queued == null || queued <= target || (through != null && queued <= through)) return;
        request.target = queued;
        request.queued = undefined;
      } while (valid() && this.readRequests.get(key) === request);
    })()
      .catch((error: unknown) => {
        if (!this.destroyRef.destroyed && uid === this.session.user()?.uid) throw error;
      })
      .finally(() => {
        if (this.readRequests.get(key) === request) this.readRequests.delete(key);
      });
    this.readRequests.set(key, request);
    return request.promise;
  }

  private reconcileUnknownRead(scope: ConversationRef, error: unknown) {
    // Publication can fail after commit. An access/target error also invalidates the known scope.
    if (
      (error instanceof RpcTransportError && error.sent) ||
      (error instanceof RpcError &&
        (error.code === RpcErrorCode.Internal ||
          error.code === RpcErrorCode.DispatcherInternal ||
          error.code === RpcErrorCode.NotFound ||
          error.code === RpcErrorCode.Forbidden))
    ) {
      const key = scope.threadId ?? scope.chatId;
      const reads = scope.threadId == null ? this.readStates : this.threadReads;
      const current = reads().get(key);
      if (current && !current.dirty) reads.update((entries) => new Map(entries).set(key, { ...current, dirty: true }));
      this.unreadSync.invalidate(scope);
      // Don't repeat the write. A live connection can reconcile even an unselected scope.
      void this.selectUnread(scope).catch(() => {});
    }
  }
  markUnread(chatId: SnowflakeID): Promise<void> {
    const pending = this.rewinds.get(chatId);
    if (pending) return pending;
    if (!this.unreadSync.available()) return Promise.reject(new RpcTransportError('disconnected'));
    const scope = { chatId };
    const uid = this.session.user()?.uid;
    const version = this.version;
    const valid = () => this.acceptsReadResponse(scope, uid, version) && this.readConnectionVersion <= version;
    const reading = this.readRequests.get(chatId);
    this.readRequests.delete(chatId);
    const action = (async () => {
      // A sent read must settle before rewinding; its queued higher target is discarded.
      if (reading) await reading.promise.catch(() => undefined);
      if (!valid()) return;
      try {
        await this.response(this.api.markAsUnread(scope));
      } catch (error) {
        if (valid()) this.reconcileUnknownRead(scope, error);
        throw error;
      }
      if (!valid()) return;
      // The response has no revision, so reconcile instead of overwriting ordered events.
      const previous = this.lastReadMessageId(chatId);
      this.unreadSync.invalidate(scope);
      const state = await this.selectUnread(scope);
      // An already-unread cursor produces no server event. Release any submitted
      // higher watermark so the page can acknowledge it on the next visit.
      if (valid() && state.unreadCount && state.lastReadMessageId === previous)
        this.changes.next({ kind: ChatChangeKind.Read, chatId, rewound: true });
    })().finally(() => {
      if (this.rewinds.get(chatId) === action) this.rewinds.delete(chatId);
    });
    this.rewinds.set(chatId, action);
    return action;
  }

  isArchiving(chatId: SnowflakeID) {
    return this.pendingStateWrites().get(chatId)?.archived != null;
  }
  setArchived(chatId: SnowflakeID, archived: boolean) {
    if (this.isArchiving(chatId)) return Promise.resolve();
    return this.changeChatState(
      chatId,
      { archived },
      archived ? this.api.archive({ chatId }) : this.api.unarchive({ chatId }),
    );
  }
  setMuted(chatId: SnowflakeID, muted: boolean, durationSeconds?: number) {
    return this.setNotificationSetting(chatId, {
      mode: muted
        ? durationSeconds
          ? NotificationSettingMode.temporarilyMuted
          : NotificationSettingMode.alwaysMuted
        : NotificationSettingMode.alwaysUnmuted,
      ...(durationSeconds ? { durationSeconds } : {}),
    });
  }
  async setNotificationSetting(chatId: SnowflakeID, command: UpdateNotificationSettingRequest) {
    const state: ChatState =
      command.mode === NotificationSettingMode.temporarilyMuted
        ? { mutedUntil: new Date(Date.now() + command.durationSeconds! * 1000).toISOString() }
        : {
            mutedUntil: undefined,
            muteOverride:
              command.mode === NotificationSettingMode.inherit
                ? undefined
                : command.mode === NotificationSettingMode.alwaysMuted,
          };
    this.notificationWriteVersions.set(chatId, this.snapshot());
    const revision = this.remotePreferenceVersions.get(chatId);
    const uid = this.session.user()?.uid;
    await this.changeChatState(chatId, state, this.groupsApi.updateNotificationSetting({ chatId, ...command }));
    const kind = this.get(chatId)?.kind;
    if (kind && uid === this.session.user()?.uid && revision === this.remotePreferenceVersions.get(chatId))
      this.preferenceChanges.next(kind);
  }
  async clearNotificationExceptions(kind: GroupKind) {
    const uid = this.session.user()?.uid;
    const version = this.snapshot();
    const remote = this.remoteClearVersions.get(kind);
    const result = await this.response(this.usersApi.clearNotificationExceptions({ kind }));
    if (this.destroyRef.destroyed || uid !== this.session.user()?.uid || remote !== this.remoteClearVersions.get(kind))
      return;
    // Reads started during the write can still contain the old preference. Only
    // a newer preference write/event, rather than such a read, wins over this result.
    const chatIds = result.chatIds.filter((id) => (this.notificationWriteVersions.get(id) ?? 0) <= version);
    this.applyClearedExceptions({ ...result, chatIds }, this.snapshot());
  }

  private applyClearedExceptions(result: NotificationExceptionsCleared, version: number) {
    for (const id of result.chatIds) this.notificationWriteVersions.set(id, version);
    this.applyChatStates(
      result.chatIds.map((id) => [id, { muteOverride: undefined, mutedUntil: undefined }] as const),
      version,
    );
    this.preferenceChanges.next(result.kind);
  }

  private async changeChatState(chatId: SnowflakeID, state: ChatState, request: Observable<unknown>) {
    const previous = this.chatState(chatId);
    const uid = this.session.user()?.uid;
    const version = this.snapshot();
    const pending = { ...this.pendingStateWrites().get(chatId) };
    for (const key of stateFields) if (key in state) pending[key] = version;
    this.pendingStateWrites.update((writes) => new Map(writes).set(chatId, pending));
    this.applyChatState(chatId, state, version);
    const applyCurrent = (next: ChatState | undefined) => {
      const patch: ChatState = {};
      for (const key of stateFields) {
        if (
          key in state &&
          this.pendingStateWrites().get(chatId)?.[key] === version &&
          this.stateVersions().get(chatId)?.[key] === version
        )
          Object.assign(patch, { [key]: next?.[key] });
      }
      this.applyChatState(chatId, patch);
    };
    try {
      const confirmed = (await this.response(request)) as ChatState | null;
      if (this.destroyRef.destroyed || this.session.user()?.uid !== uid) return;
      // Advance the version even for 204 responses to reject reads begun mid-save.
      applyCurrent(confirmed ?? state);
      this.changed(ChatChangeKind.Read, chatId);
      // A notification save must not confirm a concurrent optimistic archive.
      if (state.archived != null) this.changed(ChatChangeKind.Membership, chatId);
    } catch (error) {
      if (!this.destroyRef.destroyed && this.session.user()?.uid === uid) applyCurrent(previous);
      throw error;
    } finally {
      if (this.session.user()?.uid === uid) {
        this.pendingStateWrites.update((writes) => {
          const pending = { ...writes.get(chatId) };
          for (const key of stateFields) if (pending[key] === version) delete pending[key];
          const next = new Map(writes);
          if (Object.keys(pending).length) next.set(chatId, pending);
          else next.delete(chatId);
          return next;
        });
      }
    }
  }

  /** Known thread content, independent of whether it belongs in the subscribed list. */
  threadSummary(rootId: SnowflakeID) {
    const summary = this.threadSummaries().get(rootId)?.value;
    return summary && this.isAccessible(summary.chatId, rootId) ? summary : undefined;
  }

  thread(rootId: SnowflakeID): ThreadListItem | undefined {
    const summary = this.threadSummary(rootId);
    if (!summary || summary.replyCount === 0) return undefined;
    const status = this.cachedSubscription(summary.chatId, rootId);
    if (status && !status.subscribed) return undefined;
    return {
      ...summary,
      archived: status?.archived ?? false,
      muted: status?.muted ?? false,
      ...(this.threadReads().get(rootId)?.state ?? { unreadCount: 0 }),
      peerLastReadMessageId: this.threadPeerReads().get(rootId),
    };
  }

  acceptThreads(
    threads: readonly ThreadListItem[],
    version: number,
    subscriptionVersion: number,
    refreshedRoot?: SnowflakeID,
  ) {
    threads = threads.filter((thread) => {
      const rootId = thread.threadRootMessage.id;
      return (
        this.isAccessible(thread.chatId, rootId) &&
        Math.max(this.accessVersions().get(thread.chatId) ?? 0, this.accessVersions().get(rootId) ?? 0) <= version
      );
    });
    const summaries = new Map(this.threadSummaries());
    for (const thread of threads) {
      const { archived, muted, unreadCount, unreadMentions, unreadReactions, lastReadMessageId, ...summary } = thread;
      const rootId = summary.threadRootMessage.id;
      const threadRootMessage = this.listPreview(summary.threadRootMessage, version, thread.chatId, rootId);
      const lastReply = this.listPreview(summary.lastReply, version, thread.chatId, rootId);
      this.rememberMentions(lastReply ? [threadRootMessage, lastReply] : [threadRootMessage], version);
      const current = summaries.get(rootId);
      const rowActivity =
        rootId === refreshedRoot && !(lastReply?.isDeleted && lastReply !== summary.lastReply) ? summary : undefined;
      let summaryVersion = this.threadSnapshotVersion(current, version, rowActivity);
      if (summaryVersion != null) {
        if (lastReply?.isDeleted && lastReply !== summary.lastReply) {
          const known = current?.value.lastReply;
          if (known?.id !== lastReply.id || !known.isDeleted) {
            summaryVersion = ++this.version;
            this.checkRecalledPreview(thread.chatId, lastReply.id, rootId);
          }
        }
        const root = current && current.version > version ? current.value.threadRootMessage : threadRootMessage;
        summaries.set(rootId, { value: { ...summary, threadRootMessage: root, lastReply }, version: summaryVersion });
      }
      if ((this.subscriptions().get(rootId)?.version ?? 0) <= subscriptionVersion)
        this.setSubscription(thread.chatId, rootId, { subscribed: true, archived, muted }, subscriptionVersion);
    }
    this.threadSummaries.set(summaries);
    this.threadPeerReads.update((reads) => {
      const next = new Map(reads);
      for (const thread of threads) {
        const rootId = thread.threadRootMessage.id;
        if (
          Math.max(
            this.threadPeerReadVersions.get(rootId) ?? 0,
            this.receiptPrivacyVersions.get(thread.chatId) ?? 0,
            this.readConnectionVersion,
          ) > version
        )
          continue;
        next.set(rootId, thread.peerLastReadMessageId);
        this.threadPeerReadVersions.set(rootId, version);
      }
      return next;
    });
  }

  private recordThreadActivity(current: { version: number }, next: { version: number }, activity: ThreadActivity) {
    const previous = this.threadActivityUpdates.get(current);
    this.threadActivityUpdates.set(next, {
      activity,
      previousVersion:
        previous && (!previous.activity || sameThreadActivity(previous.activity, activity))
          ? previous.previousVersion
          : current.version,
    });
  }

  private threadSnapshotVersion(current: { version: number } | undefined, version: number, row?: ThreadActivity) {
    if (!current || current.version <= version) return version;
    // An in-flight row can already include the notification that advanced the version.
    // Any other update keeps its version fence.
    const update = this.threadActivityUpdates.get(current);
    if (row && update?.activity && update.previousVersion <= version && sameThreadActivity(update.activity, row))
      return current.version;
    return undefined;
  }

  threadUpdateNeedsRow({ chatId, threadRootId, replyCount }: ThreadUpdatePayload) {
    if (replyCount !== 0) return false;
    const summary = this.threadSummary(threadRootId);
    // A zero-count notification can arrive after a row that already contains a newer reply.
    return summary?.chatId === chatId && !!summary.lastReply && !summary.lastReply.isDeleted;
  }

  private invalidateThreadReads() {
    this.threadReads.update((reads) => new Map([...reads].map(([id, read]) => [id, { ...read, dirty: true }])));
  }

  getThreadReadState(
    chatId: SnowflakeID,
    rootId: SnowflakeID,
    { isNeeded }: { isNeeded?: () => boolean } = {},
  ): Promise<ReadStateResponse> {
    const cached = this.cachedScopeRead(chatId, rootId);
    if (cached && !cached.dirty && this.unreadSync.isFresh({ chatId, threadId: rootId }))
      return Promise.resolve(cached.state);
    return isNeeded && !isNeeded() ? Promise.reject(new EmptyError()) : this.selectUnread({ chatId, threadId: rootId });
  }

  threadReadState(chatId: SnowflakeID, rootId: SnowflakeID) {
    const read = this.threadReads().get(rootId);
    return this.threadSummaries().get(rootId)?.value.chatId === chatId &&
      read &&
      !read.dirty &&
      this.unreadSync.isFresh({ chatId, threadId: rootId })
      ? { lastReadMessageId: read.state.lastReadMessageId }
      : undefined;
  }

  subscriptionSnapshot() {
    return ++this.subscriptionVersion;
  }
  // List membership must never depend on an action that has not been committed.
  confirmedSubscription(chatId: SnowflakeID, rootId: SnowflakeID) {
    const entry = this.subscriptions().get(rootId);
    return entry?.chatId === chatId && !entry.dirty ? entry.status : undefined;
  }
  subscription(chatId: SnowflakeID, rootId: SnowflakeID) {
    return this.projectSubscription(rootId, this.confirmedSubscription(chatId, rootId));
  }
  cachedSubscription(chatId: SnowflakeID, rootId: SnowflakeID) {
    const entry = this.subscriptions().get(rootId);
    return entry?.chatId === chatId ? this.projectSubscription(rootId, entry.status) : undefined;
  }
  private projectSubscription(rootId: SnowflakeID, status?: ThreadSubscriptionStatusResponse) {
    if (!status) return;
    const writes = this.subscriptionWrites().get(rootId);
    if (!writes) return status;
    const display = { ...status };
    for (const write of writes) Object.assign(display, write.change);
    return display;
  }
  private receiveSubscription(
    chatId: SnowflakeID,
    rootId: SnowflakeID,
    status: ThreadSubscriptionStatusResponse,
    muteOnly = false,
  ) {
    // A delayed mute notification cannot undo a newer archive or unsubscribe.
    const known = muteOnly && this.confirmedSubscription(chatId, rootId);
    this.setSubscription(chatId, rootId, known ? { ...known, muted: status.muted } : status);
    // Supersede only writes covered by this event. Unsent choices still apply in order.
    const queue = this.subscriptionWrites().get(rootId);
    if (queue && (!muteOnly || queue[0].change?.muted != null)) {
      const [active, ...waiting] = queue;
      this.subscriptionWrites.update((current) =>
        new Map(current).set(rootId, [{ result: active.result }, ...waiting]),
      );
    }
  }
  private setSubscription(
    chatId: SnowflakeID,
    rootId: SnowflakeID,
    status: ThreadSubscriptionStatusResponse | undefined,
    version = ++this.subscriptionVersion,
  ) {
    this.subscriptions.update((entries) =>
      new Map(entries).set(rootId, {
        chatId,
        status: status ?? entries.get(rootId)?.status,
        dirty: !status,
        version,
      }),
    );
  }
  private invalidateSubscriptions(rootId?: SnowflakeID) {
    const entries = this.subscriptions();
    const affected = rootId ? [...entries].filter(([id]) => id === rootId) : [...entries];
    for (const [id, entry] of affected) this.setSubscription(entry.chatId, id, undefined);
  }
  loadSubscription(chatId: SnowflakeID, rootId: SnowflakeID, active = () => true): Promise<void> {
    const scope = { chatId, threadId: rootId };
    const uid = this.session.user()?.uid;
    const accessVersion = this.version;
    if (this.confirmedSubscription(chatId, rootId) || !this.acceptsReadResponse(scope, uid, accessVersion))
      return Promise.resolve();
    return shareDetailRead(this.subscriptionRequests, rootId, active, async (needed) => {
      if (!this.subscriptions().has(rootId)) this.setSubscription(chatId, rootId, undefined);
      try {
        while (needed()) {
          const version = ++this.subscriptionVersion;
          const status = await this.response(this.threadsApi.getSubscriptionStatus({ chatId, threadRootId: rootId }));
          if (!this.acceptsReadResponse(scope, uid, accessVersion)) return;
          if (this.subscriptions().get(rootId)!.version <= version) {
            this.setSubscription(chatId, rootId, status, version);
            return;
          }
          if (this.confirmedSubscription(chatId, rootId)) return;
        }
      } catch (error) {
        if (this.acceptsReadResponse(scope, uid, accessVersion)) throw error;
      }
    });
  }
  private updateSubscription(
    chatId: SnowflakeID,
    rootId: SnowflakeID,
    change: Partial<ThreadSubscriptionStatusResponse>,
    request: Observable<unknown>,
  ) {
    const scope = { chatId, threadId: rootId };
    const uid = this.session.user()?.uid;
    const accessVersion = this.version;
    const writes = this.subscriptionWrites().get(rootId) ?? [];
    const last = writes.at(-1);
    const valid = () => this.acceptsReadResponse(scope, uid, accessVersion);
    const run = async () => {
      if (!valid()) return;
      await this.response(request);
      if (!valid()) return;
      const patch = this.subscriptionWrites().get(rootId)?.[0].change;
      if (patch) {
        const status = this.confirmedSubscription(chatId, rootId);
        if (status) this.setSubscription(chatId, rootId, { ...status, ...patch });
        else {
          this.setSubscription(chatId, rootId, undefined);
          await this.loadSubscription(chatId, rootId);
          if (!valid()) return;
        }
      }
      if (change.muted == null) this.changed(ChatChangeKind.Membership, chatId, rootId);
    };
    const result = last ? last.result.then(run, run) : run();
    this.subscriptionWrites.update((current) => new Map(current).set(rootId, [...writes, { change, result }]));
    // On failure only the rejected patch disappears. Reads and pushes remain authoritative.
    const finish = () => {
      const queue = this.subscriptionWrites().get(rootId);
      if (queue?.[0].result !== result) return;
      this.subscriptionWrites.update((current) => {
        const next = new Map(current);
        if (queue.length > 1) next.set(rootId, queue.slice(1));
        else next.delete(rootId);
        return next;
      });
    };
    void result.then(finish, finish);
    return result;
  }
  setThreadMuted(chatId: SnowflakeID, rootId: SnowflakeID, muted: boolean) {
    return this.updateSubscription(
      chatId,
      rootId,
      { muted },
      this.threadsApi.setMuted({ chatId, threadRootId: rootId, muted }),
    );
  }
  setThreadArchived(chatId: SnowflakeID, rootId: SnowflakeID, archived: boolean) {
    return this.updateSubscription(
      chatId,
      rootId,
      { archived },
      archived
        ? this.threadsApi.archive({ chatId, threadRootId: rootId })
        : this.threadsApi.unarchive({ chatId, threadRootId: rootId }),
    );
  }
  subscribeThread(chatId: SnowflakeID, rootId: SnowflakeID) {
    return this.updateSubscription(
      chatId,
      rootId,
      { subscribed: true },
      this.threadsApi.subscribe({ chatId, threadRootId: rootId }),
    );
  }
  unsubscribeThread(chatId: SnowflakeID, rootId: SnowflakeID) {
    return this.updateSubscription(
      chatId,
      rootId,
      { subscribed: false },
      this.threadsApi.unsubscribe({ chatId, threadRootId: rootId }),
    );
  }
  markThreadRead(chatId: SnowflakeID, rootId: SnowflakeID, messageId: SnowflakeID): Promise<void> {
    return this.markConversationRead({ chatId, threadId: rootId }, messageId);
  }
  private response<T>(source: Observable<T>) {
    return firstValueFrom(source.pipe(takeUntilDestroyed(this.destroyRef)));
  }
}
