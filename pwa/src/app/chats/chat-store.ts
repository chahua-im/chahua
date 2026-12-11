import { mentionsUser } from '../markdown/mentions';
import { computed, DestroyRef, effect, inject, linkedSignal, Service, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EmptyError, filter, firstValueFrom, from, race, Subject, takeUntil, timer, type Observable } from 'rxjs';
import { RpcApi } from '../../generated/rpc-api';
import { notificationMuted } from './notification-setting';
import { allowsSpeaking, effectiveSpeakingMode, SpeakingAction } from './speaking';
import type { FriendRelationshipResponse } from '../../generated/models';
import {
  ServerWsMessageType,
  MessageType,
  type PrivacyExceptionKind,
  type MembershipMessagePolicy,
  SpeakingMode,
  type GroupSpeakingModeResponse,
  type MemberSpeakingModeResponse,
  NotificationSettingMode,
  type NotificationSettingsResponse,
  type UpdateNotificationSettingRequest,
  type NotificationException,
  type NotificationExceptionsCleared,
  GroupKind,
  type ChatListItem,
  type GroupInfoResponse,
  type ReadStateResponse,
  type ReadReceiptChangedPayload,
  type MessagePreview,
  type MessageResponse,
  type ThreadListItem,
  type ThreadUpdatePayload,
  MessageSyncResetReason,
  type ThreadSubscriptionStatusResponse,
} from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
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
import { isMembershipMessage } from '../messages/system-message';
import { MessageSync, requiresMessagePurge } from '../messages/message-sync';
import { ChatPins } from './chat-pins';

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
  'unreadCount' | 'unreadMentions' | 'unreadReactions' | 'lastReadMessageId' | 'archived'
>;
type ThreadRead = { state: ReadStateResponse; version: number; dirty: boolean };

const START_OF_HISTORY = encodeId('0');

export function unreadHistoryBoundary(read?: ReadStateResponse, start = START_OF_HISTORY) {
  return read?.unreadCount ? (read.lastReadMessageId ?? start) : undefined;
}

type ThreadReadRefresh = {
  promise: Promise<ReadStateResponse>;
  consumers: Set<(() => boolean) | undefined>;
};
type ThreadActivity = Pick<ThreadUpdatePayload, 'chatId' | 'replyCount' | 'lastReplyAt'>;
type ThreadActivityUpdate = { activity?: ThreadActivity; previousVersion: number };

function sameThreadActivity(left: ThreadActivity, right: ThreadActivity) {
  return left.chatId === right.chatId && left.replyCount === right.replyCount && left.lastReplyAt === right.lastReplyAt;
}
interface ChatReadOperation {
  version: number;
  refresh?: { promise: Promise<ReadStateResponse>; retryOnChange: boolean };
  read?: { messageId: SnowflakeID; promise: Promise<void>; sent: boolean };
  rewind?: Promise<void>;
}
type Subscription = { chatId: SnowflakeID; status?: ThreadSubscriptionStatusResponse; version: number; dirty: boolean };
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
  private readonly relationships = new Map<
    number,
    ReturnType<typeof activeQuery<FriendRelationshipResponse | undefined>>
  >();
  relationship(uid: number) {
    let query = this.relationships.get(uid);
    if (!query) {
      query = activeQuery<FriendRelationshipResponse | undefined>(
        this.destroyRef,
        (cancel) => firstValueFrom(this.rpc.friends.getRelationship({ uid }).pipe(takeUntil(cancel))),
        undefined,
      );
      this.relationships.set(uid, query);
    }
    return query;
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
    return new Map<SnowflakeID, { value: SpeakingState; groupVersion: number; memberVersion: number }>();
  });
  private readonly memberSpeakingChanges = new Subject<MemberSpeakingModeResponse>();
  readonly memberSpeakingChanges$ = this.memberSpeakingChanges.asObservable();
  private readonly memberSpeakingVersions = linkedSignal(() => {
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
  private readonly messageSync = inject(MessageSync);
  private readonly revokedChats = new Set<SnowflakeID>();
  private readonly revokedThreads = new Map<SnowflakeID, Set<SnowflakeID>>();
  private readonly legacyAccessWatches = new Map<SnowflakeID, () => void>();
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

  private readonly knownMentions = new Map<SnowflakeID, { mentioned: boolean; version: number }>();
  private readonly scheduledReads = new Map<SnowflakeID, Promise<ReadStateResponse | undefined>>();
  private readonly chatRowReads = new Map<SnowflakeID, Promise<void>>();
  private readonly threadRowReads = new Map<SnowflakeID, Promise<void>>();
  private readonly threadReadRefreshes = new Map<SnowflakeID, ThreadReadRefresh>();
  private readonly entries = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, ChatInfo>();
  });
  private readonly fresh = new Set<SnowflakeID>();
  private readonly detailsFresh = new Set<SnowflakeID>();
  private readonly requests = new Map<SnowflakeID, Promise<void>>();
  private revision = 0;
  private version = 0;
  private readonly summaries = linkedSignal(() => {
    this.mentionAccount();
    return new Map<SnowflakeID, { value: Partial<ChatSummary>; previewVersion: number; stateVersion: number }>();
  });
  private readonly readStates = signal(
    new Map<SnowflakeID, { state: ReadStateResponse; version: number; dirty: boolean }>(),
  );
  /** Peer receipts backing DM previews in the chat list, keyed by chat or thread root. */
  private readonly peerReads = signal(new Map<SnowflakeID, SnowflakeID | undefined>());
  private readonly threadPeerReads = signal(new Map<SnowflakeID, SnowflakeID | undefined>());
  private readonly peerReadVersions = new Map<SnowflakeID, number>();
  private readonly threadPeerReadVersions = new Map<SnowflakeID, number>();
  private readonly peerReadRequests = new Map<SnowflakeID, { again: boolean }>();
  private readonly receiptPrivacyVersions = new Map<SnowflakeID, number>();
  private readonly readOperations = new Map<SnowflakeID, ChatReadOperation>();
  private readonly threadSummaries = signal(new Map<SnowflakeID, { value: ThreadSummary; version: number }>());
  private readonly threadReads = signal(new Map<SnowflakeID, ThreadRead>());
  private readonly threadRowActivity = new WeakMap<ThreadRead, ThreadActivity>();
  private readonly threadActivityUpdates = new WeakMap<{ version: number }, ThreadActivityUpdate>();
  private readonly subscriptions = signal(new Map<SnowflakeID, Subscription>());
  private subscriptionVersion = 0;
  private readonly subscriptionRequests = new Map<SnowflakeID, Promise<void>>();
  private readonly readRequests = new Map<SnowflakeID, { messageId: SnowflakeID; promise: Promise<void> }>();
  private readonly pinScopes = new Map<SnowflakeID, ChatPins>();
  private readonly changes = new Subject<{
    kind: ChatChangeKind;
    chatId: SnowflakeID;
    threadId?: SnowflakeID;
    readThrough?: SnowflakeID;
  }>();
  readonly changes$ = this.changes.asObservable();
  private readonly stateWatch = conversationStates(this.realtime, this.session, this.destroyRef, (states) =>
    this.acceptReadStates(states),
  );
  watchReadStates(scopes: readonly ConversationRef[]) {
    return this.stateWatch.watch(scopes);
  }
  private removeAccess(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const key = threadId ?? chatId;
    this.inaccessible.update((scopes) => new Set(scopes).add(key));
    this.accessVersions().set(key, this.snapshot());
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
    for (const state of states) {
      const { chatId, threadId, accessible } = state;
      if (this.revokedChats.has(chatId)) continue;
      const key = threadId ?? chatId;
      const regainedAccess = accessible && this.inaccessible().has(key);
      const restored = regainedAccess && threadId == null;
      if (!accessible) this.removeAccess(chatId, threadId);
      else if (regainedAccess) {
        this.inaccessible.update((scopes) => {
          const next = new Set(scopes);
          next.delete(key);
          return next;
        });
        if (restored) {
          this.legacyAccessWatches.get(chatId)?.();
          this.legacyAccessWatches.delete(chatId);
        }
      }
      // Local mutations establish their own cursor. Replace the watch after their
      // response, so a snapshot started before the mutation cannot undo it.
      if (
        accessible &&
        (threadId
          ? this.readRequests.has(threadId)
          : this.readOperations.get(chatId)?.read || this.readOperations.get(chatId)?.rewind)
      ) {
        if (restored) this.changed(ChatChangeKind.Restored, chatId, threadId);
        continue;
      }
      if (threadId)
        this.threadReads.update((reads) =>
          new Map(reads).set(threadId, { state, version: ++this.version, dirty: false }),
        );
      else {
        const operation = this.readOperations.get(chatId);
        if (operation) operation.version++;
        this.applyReadState(chatId, state);
      }
      if (restored) this.changed(ChatChangeKind.Restored, chatId, threadId);
      if (accessible) this.changed(ChatChangeKind.Read, chatId, threadId);
    }
  }

  private readonly receiptPrivacyChanges = new Subject<number | undefined>();
  readonly receiptPrivacyChanges$ = this.receiptPrivacyChanges.asObservable();

  invalidateReadReceiptPrivacy(peerUid?: number) {
    this.receiptPrivacyChanges.next(peerUid);
    const chatIds = new Set([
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
      this.scheduledReads.clear();
      this.readOperations.clear();
      this.clearLegacyAccessWatches();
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
      this.stateWatch.refresh();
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
        this.stateWatch.refresh();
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
    this.realtime.resync$.pipe(takeUntilDestroyed()).subscribe((reason) => {
      if (reason === ResyncReason.Connected) {
        if (this.messageSync.active()) {
          this.clearLegacyAccessWatches();
        } else if (this.revokedChats.size) {
          // Keep the access fence until a new server snapshot confirms rejoin.
          // A removed chat no longer contributes to the list's visible watch.
          for (const chatId of this.revokedChats) {
            this.legacyAccessWatches.set(chatId, this.stateWatch.watch([{ chatId }]));
          }
          this.revokedChats.clear();
          this.revokedThreads.clear();
          this.stateWatch.refresh();
        }
      }
      this.muteTime.set(Date.now());
      for (const query of this.relationships.values()) void query.refresh();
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
        const previous = this.knownMentions.get(message.id)?.mentioned;
        const next = mentionsUser(message, this.session.user()?.uid);
        this.rememberMentions([message]);
        if (
          (previous == null
            ? next || this.cachedUnreadMentions(message.chatId, message.replyRootId) !== 0
            : previous !== next) &&
          this.get(message.chatId)?.kind !== GroupKind.dm
        ) {
          if (message.replyRootId) this.invalidateThreadReads([message.replyRootId]);
          else this.invalidateReads(new Set([message.chatId]));
          this.changed(ChatChangeKind.Attention, message.chatId, message.replyRootId);
        }
      }
      if (isMessageChange(event)) {
        this.receiveChange(event);
        for (const pins of this.pinScopes.values()) pins.receiveChange(event);
      }
      switch (event.type) {
        case ServerWsMessageType.chatMembershipChanged:
          // Legacy servers do not push a fresh access snapshot on every rejoin.
          if (this.legacyAccessWatches.has(event.payload.chatId)) this.stateWatch.refresh();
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
          if (event.payload.privacyChanged) this.applyPeerRead(event.payload);
          break;
        case ServerWsMessageType.friendshipRemoved:
          void this.relationships.get(event.payload.actorUid)?.refresh();
          break;
        case ServerWsMessageType.friendRequestResolved:
          void this.relationships.get(event.payload.byUid)?.refresh();
          break;
        case ServerWsMessageType.message:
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
            this.setSubscription(event.payload.chatId, event.payload.threadRootId, event.payload.status);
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

  private clearLegacyAccessWatches() {
    for (const stop of this.legacyAccessWatches.values()) stop();
    this.legacyAccessWatches.clear();
  }

  /** Chat-list previews request the authorized peer receipt after an invalidation event. */
  applyPeerRead({ chatId, threadRootId, readerUid, privacyChanged }: ReadReceiptChangedPayload) {
    if (privacyChanged) {
      this.receiptPrivacyVersions.set(chatId, ++this.version);
      if (this.peerReads().has(chatId)) void this.refreshPeerRead(chatId, undefined, true);
      for (const [rootId, { value }] of this.threadSummaries()) {
        if (value.chatId === chatId && value.chatKind === GroupKind.dm) void this.refreshPeerRead(chatId, rootId, true);
      }
      return;
    }
    const kind =
      this.get(chatId)?.kind ?? (threadRootId ? this.threadSummaries().get(threadRootId)?.value.chatKind : undefined);
    if (kind !== GroupKind.dm || readerUid === this.session.user()?.uid) return;
    if (threadRootId && !this.threadSummaries().has(threadRootId)) return;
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
        const version = versions.get(key);
        try {
          const receipt = await this.response(this.api.getReadReceipt({ chatId, ...(threadId ? { threadId } : {}) }));
          if (this.destroyRef.destroyed || this.session.user()?.uid !== uid) return;
          if (versions.get(key) === version)
            reads.update((entries) => new Map(entries).set(key, receipt.lastReadMessageId));
        } catch {
          // A failed refresh keeps the last authorized receipt; privacy invalidation already cleared it.
        }
      } while (request.again && !this.destroyRef.destroyed && this.session.user()?.uid === uid);
    } finally {
      this.peerReadRequests.delete(key);
    }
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
    if (!reads().has(key) || Math.max(versions.get(key) ?? 0, this.receiptPrivacyVersions.get(chatId) ?? 0) > version)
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
    let memberVersion = previous?.memberVersion ?? 0;
    if ('speakingMode' in patch && version >= groupVersion && !(fromRead && this.pendingSpeakingWrites().has(chatId))) {
      value.speakingMode = patch.speakingMode;
      groupVersion = version;
    }
    if ('myRole' in patch && version >= memberVersion) {
      value.myRole = patch.myRole;
      value.mySpeakingMode = patch.mySpeakingMode;
      memberVersion = version;
    }
    value.effectiveSpeakingMode = effectiveSpeakingMode(value.myRole, value.speakingMode, value.mySpeakingMode);
    this.speakingStates.update((states) => new Map(states).set(chatId, { value, groupVersion, memberVersion }));
  }
  private acceptGroupSpeakingMode(state: GroupSpeakingModeResponse, version = this.snapshot()) {
    this.applySpeakingState(state.chatId, { speakingMode: state.speakingMode }, version);
  }
  private acceptMemberSpeakingMode(state: MemberSpeakingModeResponse, version = this.snapshot()) {
    const key = `${state.chatId}/${state.uid}`;
    if ((this.memberSpeakingVersions().get(key) ?? 0) > version) return;
    this.memberSpeakingVersions().set(key, version);
    this.applySpeakingState(
      state.chatId,
      {
        speakingMode: state.groupSpeakingMode,
        ...(state.uid === this.session.user()?.uid ? { myRole: state.role, mySpeakingMode: state.speakingMode } : {}),
      },
      version,
    );
    this.memberSpeakingChanges.next(state);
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
  ensure(id: SnowflakeID): Promise<void> {
    if (this.fresh.has(id)) return Promise.resolve();
    return this.ensureDetails(id);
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
    this.applyChatStates([[id, chat]], version, true);
    this.entries.update((entries) =>
      new Map(entries).set(id, { ...entries.get(id)!, myRole, description, visibility }),
    );
    this.detailsFresh.add(id);
  }
  ensureDetails(id: SnowflakeID): Promise<void> {
    if (!this.isAccessible(id)) return Promise.resolve();
    if (this.detailsFresh.has(id)) return Promise.resolve();
    const pending = this.requests.get(id);
    if (pending) return pending;
    const request = (async () => {
      while (!this.destroyRef.destroyed && !this.detailsFresh.has(id)) {
        const revision = this.revision;
        const cached = this.entries().get(id);
        const version = this.snapshot();
        const uid = this.session.user()?.uid;
        const chat = await firstValueFrom(this.groupsApi.get({ chatId: id }).pipe(takeUntilDestroyed(this.destroyRef)));
        if (!this.isAccessible(id) || (this.accessVersions().get(id) ?? 0) > version) return;
        if (uid !== this.session.user()?.uid) return;
        if (revision !== this.revision) continue;
        if (this.entries().get(id) === cached) this.remember([chat]);
        if (!this.acceptMembershipPolicy(id, chat.membershipMessagePolicy)) continue;
        this.applyDetails(chat, version);
      }
    })().finally(() => {
      if (this.requests.get(id) === request) this.requests.delete(id);
    });
    this.requests.set(id, request);
    return request;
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
      ...this.readStates().get(id)!.state,
      peerLastReadMessageId: this.peerReads().get(id),
      isMuted: this.isMuted(id),
    } as ChatListItem;
  }

  acceptChats(chats: readonly ChatListItem[], version: number, policyGeneration = this.revision) {
    chats = chats.filter((chat) => this.isAccessible(chat.id) && (this.accessVersions().get(chat.id) ?? 0) <= version);
    if (policyGeneration !== this.revision) return;
    const summaries = new Map(this.summaries());
    const reads = new Map(this.readStates());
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
      if ((reads.get(chat.id)?.version ?? 0) <= version)
        reads.set(chat.id, {
          state: {
            lastReadMessageId: chat.lastReadMessageId,
            unreadCount: chat.unreadCount,
            unreadMentions: chat.unreadMentions ?? 0,
            unreadReactions: chat.unreadReactions ?? 0,
          },
          version,
          dirty: false,
        });
    }
    this.applyChatStates(
      chats.map((chat) => [chat.id, chat] as const),
      version,
      true,
      summaries,
    );
    this.readStates.set(reads);
    this.peerReads.update((reads) => {
      const next = new Map(reads);
      for (const chat of chats) {
        if (Math.max(this.peerReadVersions.get(chat.id) ?? 0, this.receiptPrivacyVersions.get(chat.id) ?? 0) > version)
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
    if (previous?.id === message.id) {
      const lastRead = this.readStates().get(message.chatId)?.state.lastReadMessageId;
      if (
        !previous.isDeleted &&
        message.sender.uid === this.session.user()?.uid &&
        (!lastRead || lastRead < message.id)
      )
        this.invalidateReads(new Set([message.chatId]));
      return;
    }
    this.invalidateReads(new Set([message.chatId]));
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

  isChatMessageVisible(message: Pick<MessageResponse, 'chatId' | 'messageType' | 'systemKind'>) {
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

  rememberMentions(
    messages: readonly (Pick<MessageResponse, 'id' | 'message' | 'sender' | 'mentions' | 'metadata' | 'forwardedFrom'> &
      Pick<MessagePreview, 'forwardedFromName'>)[],
    version = ++this.version,
  ) {
    for (const message of messages) {
      if ((this.knownMentions.get(message.id)?.version ?? 0) > version) continue;
      this.knownMentions.delete(message.id);
      this.knownMentions.set(message.id, {
        mentioned: !message.forwardedFromName && mentionsUser(message, this.session.user()?.uid),
        version,
      });
      if (this.knownMentions.size > 256) this.knownMentions.delete(this.knownMentions.keys().next().value!);
    }
  }

  /** A targeted list read can satisfy an unread refresh with the same row's read state. */
  shareListRowRead(id: SnowflakeID, request: Promise<void>, kind: 'chat' | 'thread') {
    const rows = kind === 'thread' ? this.threadRowReads : this.chatRowReads;
    const shared = Promise.allSettled([rows.get(id), request]).then(() => {
      if (rows.get(id) === shared) rows.delete(id);
    });
    rows.set(id, shared);
  }

  private async readAfterListRow<T>(scope: ConversationRef, uid: number | undefined, cached: () => T | undefined) {
    const { chatId, threadId } = scope;
    const rows = threadId == null ? this.chatRowReads : this.threadRowReads;
    const id = threadId ?? chatId;
    let row = rows.get(id);
    this.requireReadScope(scope, uid);
    if (!row) return;
    const changed = this.changes$.pipe(
      filter((change) => {
        if (change.chatId !== chatId) return false;
        return change.kind === ChatChangeKind.Removed
          ? change.threadId == null || change.threadId === threadId
          : change.kind === ChatChangeKind.Read && (change.threadId ?? undefined) === threadId && cached() != null;
      }),
    );
    while (true) {
      const read = cached();
      if (read != null || !row) return read;
      await this.response(race(from(row), changed));
      this.requireReadScope(scope, uid);
      row = rows.get(id);
    }
  }

  private requireReadScope({ chatId, threadId }: ConversationRef, uid: number | undefined) {
    if (this.destroyRef.destroyed || uid !== this.session.user()?.uid || !this.isAccessible(chatId, threadId))
      throw new EmptyError();
  }

  private watchedReadState(chatId: SnowflakeID) {
    return this.stateWatch.ready({ chatId }) ? this.readStates().get(chatId)?.state : undefined;
  }

  scheduleReadState(chatId: SnowflakeID): Promise<ReadStateResponse | undefined> {
    const cached = this.watchedReadState(chatId);
    if (cached) return Promise.resolve(cached);
    const pending = this.scheduledReads.get(chatId);
    if (pending) return pending;
    const uid = this.session.user()?.uid;
    const scope = { chatId };
    const request = this.response(timer(100))
      .then(async () => {
        this.requireReadScope(scope, uid);
        const currentReadState = () => this.watchedReadState(chatId) ?? this.cachedReadState(chatId);
        const cached = currentReadState() ?? (await this.readAfterListRow(scope, uid, currentReadState));
        if (cached) return cached;
        await this.stateWatch.waitForSnapshot(scope);
        this.requireReadScope(scope, uid);
        const current = currentReadState();
        if (current) return current;
        if (!this.stateWatch.selected(scope)) return this.getReadState(chatId);
        return this.stateWatch.claimFallback(scope) ? this.readState(chatId, false) : undefined;
      })
      .finally(() => {
        if (this.scheduledReads.get(chatId) === request) this.scheduledReads.delete(chatId);
      });
    this.scheduledReads.set(chatId, request);
    return request;
  }

  cachedReadState(chatId: SnowflakeID) {
    const read = this.readStates().get(chatId);
    return read && !read.dirty ? read.state : undefined;
  }

  lastReadMessageId(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = threadId ? this.threadReads().get(threadId) : this.readStates().get(chatId);
    return read?.state.lastReadMessageId;
  }

  unreadCount(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = threadId ? this.threadReads().get(threadId) : this.readStates().get(chatId);
    return read?.state.unreadCount ?? 0;
  }

  unreadReactions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = threadId ? this.threadReads().get(threadId) : this.readStates().get(chatId);
    return read?.state.unreadReactions ?? 0;
  }

  cachedUnreadReactions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = threadId ? this.threadReads().get(threadId) : this.readStates().get(chatId);
    return read && !read.dirty ? read.state.unreadReactions : undefined;
  }

  cachedUnreadMentions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = threadId ? this.threadReads().get(threadId) : this.readStates().get(chatId);
    return read && !read.dirty ? read.state.unreadMentions : undefined;
  }

  unreadMentions(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = threadId ? this.threadReads().get(threadId) : this.readStates().get(chatId);
    return read?.state.unreadMentions ?? 0;
  }

  /** Apply a chat-level reaction acknowledge response (count for the scope). */
  applyReactionRead(chatId: SnowflakeID, threadId: SnowflakeID | undefined, unreadReactions: number) {
    if (this.stateWatch.selected({ chatId, threadId })) this.stateWatch.refresh();
    const version = ++this.version;
    if (threadId) {
      const current = this.threadReads().get(threadId);
      if (!current) return;
      this.threadReads.update((reads) =>
        new Map(reads).set(threadId, {
          ...current,
          state: { ...current.state, unreadReactions },
          version,
        }),
      );
      return;
    }
    // Invalidate any in-flight read response so it cannot restore the old count.
    const operation = this.readOperation(chatId);
    operation.version++;
    this.releaseReadOperation(chatId, operation);
    const current = this.readStates().get(chatId);
    if (!current) return;
    this.readStates.update((states) =>
      new Map(states).set(chatId, {
        ...current,
        state: { ...current.state, unreadReactions },
        version,
      }),
    );
  }

  /**
   * Cursor before the current unread messages, including the beginning of unread history.
   * Shares its source and dirty tolerance with unreadCount so navigation can use it mid-refresh.
   */
  unreadBoundary(chatId: SnowflakeID, threadId?: SnowflakeID) {
    const read = threadId ? this.threadReads().get(threadId) : this.readStates().get(chatId);
    return unreadHistoryBoundary(read?.state, threadId);
  }

  invalidateReads(ids?: ReadonlySet<SnowflakeID>) {
    const version = ++this.version;
    this.readStates.update(
      (states) =>
        new Map(
          [...states].map(([id, read]) => (!ids || ids.has(id) ? [id, { ...read, dirty: true, version }] : [id, read])),
        ),
    );
    for (const [id, operation] of this.readOperations) if (!ids || ids.has(id)) operation.version++;
  }

  private applyReadState(chatId: SnowflakeID, state: ReadStateResponse) {
    this.readStates.update((states) => new Map(states).set(chatId, { state, version: ++this.version, dirty: false }));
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
    this.changes.next({ kind, chatId, threadId, readThrough });
  }
  getReadState(chatId: SnowflakeID): Promise<ReadStateResponse> {
    return this.readState(chatId, true);
  }

  private readState(chatId: SnowflakeID, retryOnChange: boolean): Promise<ReadStateResponse> {
    const current = this.readOperations.get(chatId)?.refresh;
    if (current) {
      current.retryOnChange ||= retryOnChange;
      return current.promise;
    }
    const cached = this.cachedReadState(chatId);
    return cached ? Promise.resolve(cached) : this.refreshUnread(chatId, retryOnChange);
  }
  private refreshUnread(chatId: SnowflakeID, retryOnChange = true): Promise<ReadStateResponse> {
    const operation = this.readOperation(chatId);
    operation.version++;
    const current = operation.refresh;
    if (current) {
      current.retryOnChange ||= retryOnChange;
      return current.promise;
    }
    const uid = this.session.user()?.uid;
    const request = (async () => {
      while (true) {
        const version = operation.version;
        const state = await firstValueFrom(
          this.api.getUnreadCount({ chatId }).pipe(takeUntilDestroyed(this.destroyRef)),
        );
        this.requireReadScope({ chatId }, uid);
        // A message or successful read arrived during this request; its count may already be included.
        if (version !== operation.version) {
          const watched = this.watchedReadState(chatId);
          if (watched) return watched;
          // Live badge updates leave the known counts in place after an invalidated fallback.
          if (!operation.refresh?.retryOnChange) return this.readStates().get(chatId)?.state ?? state;
          continue;
        }
        this.applyReadState(chatId, state);
        return state;
      }
    })().finally(() => {
      operation.refresh = undefined;
      this.releaseReadOperation(chatId, operation);
    });
    operation.refresh = { promise: request, retryOnChange };
    return request;
  }
  markRead(chatId: SnowflakeID, messageId: SnowflakeID): Promise<void> {
    const operation = this.readOperation(chatId);
    if (operation.rewind) return Promise.resolve();
    const current = operation.read;
    if (current) {
      if (messageId > current.messageId) current.messageId = messageId;
      return current.promise;
    }
    const lastRead = this.readStates().get(chatId)?.state.lastReadMessageId;
    if (lastRead && messageId <= lastRead) {
      this.releaseReadOperation(chatId, operation);
      return Promise.resolve();
    }
    const request = { messageId, promise: Promise.resolve(), sent: false };
    request.promise = (async () => {
      while (true) {
        await firstValueFrom(timer(1000).pipe(takeUntilDestroyed(this.destroyRef)), { defaultValue: 0 });
        if (this.destroyRef.destroyed || operation.read !== request || !this.isAccessible(chatId)) return;
        const target = request.messageId;
        const version = operation.version;
        const accessVersion = this.version;
        const refreshing = !!operation.refresh;
        request.sent = true;
        let state = await firstValueFrom(
          this.api.markAsRead({ chatId, messageId: target }).pipe(takeUntilDestroyed(this.destroyRef)),
        );
        if (!this.isAccessible(chatId) || (this.accessVersions().get(chatId) ?? 0) > accessVersion) return;
        this.changed(ChatChangeKind.Read, chatId, undefined, state.lastReadMessageId ?? target);
        const lastRead = this.readStates().get(chatId)?.state.lastReadMessageId;
        if (!lastRead || (state.lastReadMessageId && state.lastReadMessageId >= lastRead)) {
          this.applyReadState(chatId, state);
        }
        if (operation.read !== request) return;
        // Concurrent WebSocket/GET snapshots may straddle this read; reconcile without guessing a delta.
        if (this.stateWatch.selected({ chatId })) this.stateWatch.refresh();
        else if (refreshing || version !== operation.version) state = await this.refreshUnread(chatId);
        request.sent = false;
        if (operation.read !== request || request.messageId <= (state.lastReadMessageId ?? target)) return;
      }
    })().finally(() => {
      if (operation.read === request) operation.read = undefined;
      this.releaseReadOperation(chatId, operation);
    });
    operation.read = request;
    return request.promise;
  }
  markUnread(chatId: SnowflakeID): Promise<void> {
    const operation = this.readOperation(chatId);
    const current = operation.rewind;
    if (current) return current;
    const reading = operation.read;
    operation.read = undefined;
    const action = (async () => {
      // A sent read must settle first; a target still waiting for its timer can be discarded.
      if (reading?.sent) await reading.promise.catch(() => undefined);
      if (this.destroyRef.destroyed) return;
      const version = operation.version;
      const accessVersion = this.version;
      const refreshing = !!operation.refresh;
      const state = await firstValueFrom(this.api.markAsUnread({ chatId }).pipe(takeUntilDestroyed(this.destroyRef)));
      if (!this.isAccessible(chatId) || (this.accessVersions().get(chatId) ?? 0) > accessVersion) return;
      if (this.destroyRef.destroyed) return;
      this.applyReadState(chatId, state);
      this.changed(ChatChangeKind.Read, chatId);
      if (this.stateWatch.selected({ chatId })) this.stateWatch.refresh();
      else if (refreshing || version !== operation.version) await this.refreshUnread(chatId);
    })().finally(() => {
      operation.rewind = undefined;
      this.releaseReadOperation(chatId, operation);
    });
    operation.rewind = action;
    return action;
  }
  private readOperation(chatId: SnowflakeID) {
    let operation = this.readOperations.get(chatId);
    if (!operation) {
      operation = { version: 0 };
      this.readOperations.set(chatId, operation);
    }
    return operation;
  }
  private releaseReadOperation(chatId: SnowflakeID, operation: ChatReadOperation) {
    if (operation.refresh || operation.read || operation.rewind) return;
    if (this.readOperations.get(chatId) === operation) this.readOperations.delete(chatId);
  }
  setArchived(chatId: SnowflakeID, archived: boolean) {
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
    this.pendingStateWrites().set(chatId, pending);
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
      this.changed(ChatChangeKind.Membership, chatId);
    } catch (error) {
      if (!this.destroyRef.destroyed && this.session.user()?.uid === uid) applyCurrent(previous);
      throw error;
    } finally {
      if (this.session.user()?.uid === uid) {
        const pending = this.pendingStateWrites().get(chatId);
        if (pending) {
          for (const key of stateFields) if (pending[key] === version) delete pending[key];
          if (!Object.keys(pending).length) this.pendingStateWrites().delete(chatId);
        }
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
    const status = this.subscriptions().get(rootId)?.status;
    if (status && !status.subscribed) return undefined;
    return {
      ...summary,
      archived: status?.archived ?? false,
      ...this.threadReads().get(rootId)!.state,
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
    const reads = new Map(this.threadReads());
    for (const thread of threads) {
      const { archived, unreadCount, unreadMentions, unreadReactions, lastReadMessageId, ...summary } = thread;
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
      const readVersion = this.threadSnapshotVersion(reads.get(rootId), version, rowActivity);
      if (readVersion != null) {
        const read: ThreadRead = {
          state: {
            lastReadMessageId,
            unreadCount,
            unreadMentions: unreadMentions ?? 0,
            unreadReactions: unreadReactions ?? 0,
          },
          version: readVersion,
          dirty: false,
        };
        reads.set(rootId, read);
        if (rowActivity && readVersion === version) {
          const { chatId, replyCount, lastReplyAt } = rowActivity;
          this.threadRowActivity.set(read, { chatId, replyCount, lastReplyAt });
        }
      }
      if ((this.subscriptions().get(rootId)?.version ?? 0) <= subscriptionVersion)
        this.setSubscription(thread.chatId, rootId, { subscribed: true, archived }, subscriptionVersion);
    }
    this.threadSummaries.set(summaries);
    this.threadReads.set(reads);
    this.threadPeerReads.update((reads) => {
      const next = new Map(reads);
      for (const thread of threads) {
        const rootId = thread.threadRootMessage.id;
        if (
          Math.max(this.threadPeerReadVersions.get(rootId) ?? 0, this.receiptPrivacyVersions.get(thread.chatId) ?? 0) >
          version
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

  threadUpdateNeedsRead(update: ThreadUpdatePayload) {
    // A row already carries the read state for its activity. Only reuse it for a
    // matching notification while that exact read state is still current.
    const { threadRootId } = update;
    const read = this.threadReads().get(threadRootId);
    const version = ++this.version;
    if (!read) return true;
    const activity = this.threadRowActivity.get(read);
    this.threadRowActivity.delete(read);
    if (!read.dirty && activity && sameThreadActivity(activity, update)) return false;
    const next = { ...read, dirty: true, version };
    this.recordThreadActivity(read, next, update);
    this.threadReads.update((reads) => new Map(reads).set(threadRootId, next));
    return true;
  }

  invalidateThreadReads(rootIds?: readonly SnowflakeID[]) {
    const version = ++this.version;
    this.threadReads.update(
      (reads) =>
        new Map(
          [...reads].map(([id, read]) =>
            !rootIds || rootIds.includes(id) ? [id, { ...read, dirty: true, version }] : [id, read],
          ),
        ),
    );
  }

  getThreadReadState(
    chatId: SnowflakeID,
    rootId: SnowflakeID,
    { immediate = false, isNeeded }: { immediate?: boolean; isNeeded?: () => boolean } = {},
  ): Promise<ReadStateResponse> {
    const pending = this.threadReadRefreshes.get(rootId);
    if (pending) {
      pending.consumers.add(isNeeded);
      return pending.promise;
    }
    const scope = { chatId, threadId: rootId };
    const readCache = () => {
      const cached = this.threadReads().get(rootId);
      return cached && (!cached.dirty || (!immediate && this.stateWatch.ready(scope))) ? cached.state : undefined;
    };
    const cached = readCache();
    if (cached) return Promise.resolve(cached);
    const uid = this.session.user()?.uid;
    const consumers = new Set([isNeeded]);
    const promise = (async () => {
      let delay = !immediate;
      while (true) {
        if (delay) await this.response(timer(100));
        delay = true;
        this.requireReadScope(scope, uid);
        const shared = this.threadRowReads.has(rootId) ? await this.readAfterListRow(scope, uid, readCache) : undefined;
        const read = shared ?? readCache();
        if (read) return read;
        if (![...consumers].some((needsRead) => !needsRead || needsRead())) throw new EmptyError();
        const version = this.version;
        const state = await this.response(this.threadsApi.getReadState({ chatId, threadRootId: rootId }));
        const current = this.threadReads().get(rootId);
        if (current && current.version > version) {
          if (!current.dirty) return current.state;
          continue;
        }
        this.threadReads.update((states) =>
          new Map(states).set(rootId, { state, version: ++this.version, dirty: false }),
        );
        return state;
      }
    })().finally(() => this.threadReadRefreshes.delete(rootId));
    this.threadReadRefreshes.set(rootId, { promise, consumers });
    return promise;
  }

  threadReadState(chatId: SnowflakeID, rootId: SnowflakeID) {
    const read = this.threadReads().get(rootId);
    return this.threadSummaries().get(rootId)?.value.chatId === chatId && read && !read.dirty
      ? { lastReadMessageId: read.state.lastReadMessageId }
      : undefined;
  }

  subscriptionSnapshot() {
    return ++this.subscriptionVersion;
  }
  subscription(chatId: SnowflakeID, rootId: SnowflakeID) {
    const entry = this.subscriptions().get(rootId);
    return entry?.chatId === chatId && !entry.dirty ? entry.status : undefined;
  }
  cachedSubscription(chatId: SnowflakeID, rootId: SnowflakeID) {
    const entry = this.subscriptions().get(rootId);
    return entry?.chatId === chatId ? entry.status : undefined;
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
  loadSubscription(chatId: SnowflakeID, rootId: SnowflakeID): Promise<void> {
    if (this.subscription(chatId, rootId) || this.destroyRef.destroyed) return Promise.resolve();
    const pending = this.subscriptionRequests.get(rootId);
    if (pending) return pending;
    if (!this.subscriptions().has(rootId)) this.setSubscription(chatId, rootId, undefined);
    const request = (async () => {
      while (!this.destroyRef.destroyed) {
        const version = ++this.subscriptionVersion;
        const status = await this.response(this.threadsApi.getSubscriptionStatus({ chatId, threadRootId: rootId }));
        if (this.destroyRef.destroyed) return;
        if (this.subscriptions().get(rootId)!.version <= version) {
          this.setSubscription(chatId, rootId, status, version);
          return;
        }
        if (this.subscription(chatId, rootId)) return;
      }
    })()
      .catch((error: unknown) => {
        if (!this.destroyRef.destroyed) throw error;
      })
      .finally(() => this.subscriptionRequests.delete(rootId));
    this.subscriptionRequests.set(rootId, request);
    return request;
  }
  private async updateSubscription(
    chatId: SnowflakeID,
    rootId: SnowflakeID,
    change: Partial<ThreadSubscriptionStatusResponse>,
    request: Observable<unknown>,
  ) {
    const previous = this.cachedSubscription(chatId, rootId);
    if (previous) this.setSubscription(chatId, rootId, { ...previous, ...change });
    const version = this.subscriptions().get(rootId)?.version;
    try {
      await this.response(request);
      if (this.destroyRef.destroyed) return;
      this.changed(ChatChangeKind.Membership, chatId, rootId);
      if (!previous) {
        this.setSubscription(chatId, rootId, undefined);
        await this.loadSubscription(chatId, rootId);
      }
    } catch (error) {
      if (!this.destroyRef.destroyed && previous && this.subscriptions().get(rootId)?.version === version)
        this.setSubscription(chatId, rootId, previous);
      throw error;
    }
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
    if (this.destroyRef.destroyed) return Promise.resolve();
    const current = this.readRequests.get(rootId);
    if (current) {
      if (messageId > current.messageId) current.messageId = messageId;
      return current.promise;
    }
    const previous = this.threadReads().get(rootId)?.state.lastReadMessageId;
    if (previous && messageId <= previous) return Promise.resolve();
    const request = { messageId, promise: Promise.resolve() };
    request.promise = (async () => {
      while (!this.destroyRef.destroyed) {
        await this.response(timer(1000));
        if (this.destroyRef.destroyed || !this.isAccessible(chatId, rootId)) return;
        const target = request.messageId;
        const version = this.snapshot();
        let state = await this.response(
          this.threadsApi.markAsRead({ chatId, threadRootId: rootId, messageId: target }),
        );
        if (
          !this.isAccessible(chatId, rootId) ||
          Math.max(this.accessVersions().get(chatId) ?? 0, this.accessVersions().get(rootId) ?? 0) > version
        )
          return;
        const current = this.threadReads().get(rootId);
        if (!this.stateWatch.selected({ chatId, threadId: rootId }) && current && current.version > version) {
          state =
            !current.dirty && (current.state.lastReadMessageId ?? rootId) >= (state.lastReadMessageId ?? rootId)
              ? current.state
              : await this.getThreadReadState(chatId, rootId);
        }
        if (this.destroyRef.destroyed) return;
        this.changed(ChatChangeKind.Read, chatId, rootId, state.lastReadMessageId ?? target);
        this.threadReads.update((states) =>
          new Map(states).set(rootId, { state, version: ++this.version, dirty: false }),
        );
        if (this.stateWatch.selected({ chatId, threadId: rootId })) this.stateWatch.refresh();
        if (request.messageId <= (state.lastReadMessageId ?? target)) return;
      }
    })()
      .catch((error: unknown) => {
        if (!this.destroyRef.destroyed) throw error;
      })
      .finally(() => this.readRequests.delete(rootId));
    this.readRequests.set(rootId, request);
    return request.promise;
  }
  private response<T>(source: Observable<T>) {
    return firstValueFrom(source.pipe(takeUntilDestroyed(this.destroyRef)));
  }
}
