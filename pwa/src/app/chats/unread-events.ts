import {
  GroupKind,
  NotificationType,
  ServerWsMessageType,
  UnreadCategory,
  type ChatNotificationSettingResponse,
  type ConversationRef,
  type MessageResponse,
  type NotificationPayload,
  type NotificationSettingsResponse,
  type ReadChange,
  type ServerWsMessage,
  type UnreadState,
} from '../../generated/models';
import type { SnowflakeID } from '../api/snowflake-id';
import { mentionsUser } from '../markdown/mentions';
import type { MessageChange } from '../messages/message-change';
import { isMembershipMessage, isThreadNotice } from '../messages/system-message';
import { notificationPermanentlyMuted, threadMuted } from './notification-setting';

interface Callbacks {
  get(scope: ConversationRef, allowStale?: boolean): UnreadState | undefined;
  tracks(scope: ConversationRef): boolean;
  patch(scope: ConversationRef, fields: Partial<UnreadState>): void;
  personal(scope: ConversationRef, field: 'message' | 'reaction', revision: string): boolean;
  replace(state: UnreadState, revision: string): void;
  invalidate(scope: ConversationRef): void;
  invalidateChat(chatId: SnowflakeID): void;
  revoke(chatId: SnowflakeID): void;
  restore(chatId: SnowflakeID): void;
  mutateChat(
    chatId: SnowflakeID,
    fields: Partial<Pick<UnreadState, 'archived' | 'muted' | 'mutedUntil' | 'muteOverride'>>,
  ): void;
  notificationDefaults(): NotificationSettingsResponse;
  applyNotificationDefaults(defaults: NotificationSettingsResponse): void;
  showMembershipMessages(): boolean;
  isLive(chatId: SnowflakeID): boolean;
  isBlocked(uid: number): boolean;
  isGroup(scope: ConversationRef): boolean;
  uid(): number | undefined;
  refresh(): void;
}

interface Arrival {
  /** The publication was delivered, even if we didn't add it to the count. */
  appeared: boolean;
  eligible: boolean;
  incremented: boolean;
  /** A selection overlapped the directed notification and may already count the delayed publication. */
  possiblyCounted?: boolean;
  mentioned: boolean;
  replied: boolean;
}

interface Reaction {
  messageId: SnowflakeID;
  at: string;
  removed: boolean;
}

interface Activity {
  scope: ConversationRef;
  messages: Map<SnowflakeID, Arrival | null>;
  reactions?: Map<string, Reaction>;
  /** A subscriber-only activity frame can reach us before the corresponding message publication. */
  threadUpdateThrough?: string;
  /** Older arrivals may already be included in the count after ledger eviction. */
  forgottenThrough?: SnowflakeID;
  forgottenReactions?: boolean;
}

export const MAX_UNREAD = 1_000;
const MAX_DELAY = 2_147_483_647;
const INDEFINITE_MUTE = Date.parse('9999-12-31T23:59:59Z');
const scopeKey = ({ chatId, threadId }: ConversationRef) => `${chatId}:${threadId ?? ''}`;
const messageScope = ({ chatId, replyRootId }: MessageResponse): ConversationRef => ({ chatId, threadId: replyRootId });
const after = (id: SnowflakeID, cursor: SnowflakeID | null) => cursor == null || id > cursor;
const hasMessageCount = ({ threadId, subscribed, reactionsReadAt }: UnreadState) =>
  threadId == null || subscribed === true || reactionsReadAt != null;

function timestampAfter(at: string, boundary: string | null): boolean {
  if (boundary == null) return true;
  const delta = Date.parse(at) - Date.parse(boundary);
  // Both timestamps are UTC. Date truncates backend microseconds, so break ties using the remaining digits.
  const fraction = (time: string) => (time.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0');
  return delta === 0 ? fraction(at) > fraction(boundary) : delta > 0;
}

/** Applies ephemeral events to known contributions; unknown scopes go through bounded selection instead. */
export function createUnreadEvents(callbacks: Callbacks) {
  const activity = new Map<string, Activity>();
  const muteTimers = new Map<SnowflakeID, ReturnType<typeof setTimeout>>();
  let showMembership = callbacks.showMembershipMessages();

  function blocked(scope: ConversationRef, uid: number, category?: UnreadCategory) {
    // A watched thread can have a read state without its parent in the unread snapshot.
    return (
      callbacks.isBlocked(uid) && (category == null ? callbacks.isGroup(scope) : category === UnreadCategory.group)
    );
  }

  function track(scope: ConversationRef) {
    const key = scopeKey(scope);
    let entry = activity.get(key);
    if (!entry) {
      entry = { scope, messages: new Map() };
      activity.set(key, entry);
    }
    return entry;
  }

  function storeArrival(entry: Activity, id: SnowflakeID, arrival: Arrival | null) {
    entry.messages.set(id, arrival);
    if (entry.messages.size <= MAX_UNREAD) return;
    const first = entry.messages.keys().next().value!;
    entry.messages.delete(first);
    if (entry.forgottenThrough == null || first > entry.forgottenThrough) entry.forgottenThrough = first;
  }

  function arrived(message: MessageResponse) {
    if (message.isDeleted || message.audioPending || isThreadNotice(message)) return;
    const scope = messageScope(message);
    const state = callbacks.get(scope);
    if (!state) {
      // Publications are sent to every member, including those not subscribed to this thread.
      if (scope.threadId == null || callbacks.tracks(scope)) callbacks.invalidate(scope);
      return;
    }
    if (!after(message.id, state.lastReadMessageId)) return;
    if (scope.threadId == null && state.category !== UnreadCategory.dm && isMembershipMessage(message)) {
      if (callbacks.showMembershipMessages()) callbacks.invalidate(scope);
      return;
    }
    const entry = track(scope);
    const previous = entry.messages.get(message.id);
    if (previous === null || previous?.appeared) return;
    if (!callbacks.isLive(scope.chatId) || (entry.forgottenThrough != null && message.id <= entry.forgottenThrough))
      return callbacks.invalidate(scope);

    // Unsubscribed threads with no saved read state deliberately have a zero count.
    const eligible = hasMessageCount(state);
    const overlaps =
      eligible &&
      (previous?.possiblyCounted ||
        (entry.threadUpdateThrough != null &&
          state.unreadMessageCount > 0 &&
          !timestampAfter(message.createdAt, entry.threadUpdateThrough)));
    const incremented = eligible && !overlaps && state.unreadMessageCount < MAX_UNREAD;
    const uid = callbacks.uid();
    const mentioned =
      message.sender.uid !== uid &&
      (scope.threadId == null
        ? state.category === UnreadCategory.group
        : callbacks.get({ chatId: scope.chatId })?.category === UnreadCategory.group) &&
      !callbacks.isBlocked(message.sender.uid) &&
      mentionsUser(message, uid);
    storeArrival(entry, message.id, {
      appeared: true,
      eligible,
      incremented,
      mentioned: mentioned || !!previous?.mentioned,
      replied: previous?.replied ?? false,
    });
    if (overlaps) return callbacks.invalidate(scope);
    if (eligible || mentioned) {
      callbacks.patch(scope, {
        ...(eligible && { unreadMessageCount: Math.min(MAX_UNREAD, state.unreadMessageCount + 1) }),
        ...(mentioned && { hasUnreadMention: true }),
      });
    }
  }

  function edited(message: MessageResponse) {
    if (isThreadNotice(message)) return;
    if (message.isDeleted) return recalled(message);
    if (!message.isEdited) return;
    const scope = messageScope(message);
    const state = callbacks.get(scope);
    if (state && !after(message.id, state.lastReadMessageId)) return;
    if (!state && scope.threadId != null && !callbacks.tracks(scope)) return;
    const category = scope.threadId == null ? state?.category : callbacks.get({ chatId: scope.chatId })?.category;
    if (category === UnreadCategory.dm || blocked(scope, message.sender.uid, category)) return;
    const known = activity.get(scopeKey(scope))?.messages.get(message.id);
    if (known === null) return;
    const mentioned = mentionsUser(message, callbacks.uid());
    if (known && category != null) {
      if (known.mentioned === mentioned) return;
      known.mentioned = mentioned;
    }
    if (mentioned || state?.hasUnreadMention) callbacks.invalidate(scope);
  }

  function recalled(message: MessageResponse) {
    if (isThreadNotice(message)) return;
    const scope = messageScope(message);
    const state = callbacks.get(scope);
    if (!state) {
      if (scope.threadId == null || callbacks.tracks(scope)) callbacks.invalidate(scope);
      return;
    }
    const entry = track(scope);
    if (entry.messages.get(message.id) === null) return;
    storeArrival(entry, message.id, null);
    if (entry.reactions) {
      for (const reaction of entry.reactions.values()) {
        if (reaction.messageId === message.id) reaction.removed = true;
      }
    }
    // A recall can shift the read cursor as well as remove mentions/reactions on the recalled message.
    if (state.hasUnreadReaction || state.lastReadMessageId === message.id || after(message.id, state.lastReadMessageId))
      callbacks.invalidate(scope);
  }

  function notify({
    chatId,
    threadRootId: threadId,
    messageId,
    notificationType,
    actorUid,
    reaction,
  }: NotificationPayload) {
    const scope = { chatId, threadId };
    const state = callbacks.get(scope);
    if (!state && threadId != null && !callbacks.tracks(scope)) return;
    const category = threadId == null ? state?.category : callbacks.get({ chatId })?.category;
    if (blocked(scope, actorUid, category)) return;
    if (notificationType !== NotificationType.reaction) {
      if (state && !after(messageId, state.lastReadMessageId)) return;
      if (category === UnreadCategory.dm) return;
      const entry = track(scope);
      const arrival = entry.messages.get(messageId);
      if (arrival === null) return;
      const next = arrival ?? {
        appeared: false,
        eligible: false,
        incremented: false,
        mentioned: false,
        replied: false,
      };
      if (notificationType === NotificationType.mention) {
        if (next.mentioned) return;
        next.mentioned = true;
      } else {
        if (next.replied) return;
        next.replied = true;
      }
      if (!arrival) storeArrival(entry, messageId, next);
      if (!state || category == null) callbacks.invalidate(scope);
      else callbacks.patch(scope, { hasUnreadMention: true });
      return;
    }
    if (!state || !reaction) return callbacks.invalidate(scope);
    if (!timestampAfter(reaction.createdAt, state.reactionsReadAt)) return;
    const entry = track(scope);
    if (entry.messages.get(messageId) === null) return;
    const changes = (entry.reactions ??= new Map());
    const key = `${messageId}:${actorUid}:${reaction.createdAt}`;
    const previous = changes.get(key);
    if (previous?.removed || (previous && reaction.added)) return;
    changes.set(key, { messageId, at: reaction.createdAt, removed: !reaction.added });
    if (changes.size > MAX_UNREAD) {
      changes.delete(changes.keys().next().value!);
      entry.forgottenReactions = true;
    }
    if (!reaction.added) {
      // A removal does not say whether it was the last unread reaction in this scope.
      callbacks.invalidate(scope);
    } else callbacks.patch(scope, { hasUnreadReaction: true });
  }

  function personal(change: ReadChange) {
    const { chatId, threadId } = change.kind === 'markedUnread' ? change.state : change;
    const scope = { chatId, threadId };
    if (!callbacks.personal(scope, change.kind === 'reactionsRead' ? 'reaction' : 'message', change.personalRevision))
      return;
    const entry = activity.get(scopeKey(scope));
    if (change.kind === 'markedUnread') {
      // The event is an absolute replacement. A live arrival can already be in that
      // snapshot; use observed later messages only as a lower bound, never add them.
      let later = 0;
      let mention = change.state.hasUnreadMention;
      if (entry) {
        for (const [id, message] of entry.messages) {
          if (!after(id, change.state.lastReadMessageId)) entry.messages.delete(id);
          else if (message) {
            later += Number(message.eligible);
            mention ||= message.mentioned || message.replied;
            message.incremented = false;
            if (!message.appeared) message.possiblyCounted = change.state.unreadMessageCount > 0;
          }
        }
      }
      const hasUnreadReaction = change.state.hasUnreadReaction || hasReactionAfter(entry, change.state.reactionsReadAt);
      callbacks.replace(
        {
          ...change.state,
          unreadMessageCount: Math.max(change.state.unreadMessageCount, later),
          hasUnreadMention: mention,
          hasUnreadReaction,
        },
        change.personalRevision,
      );
      if (threadId == null) scheduleMute(chatId, callbacks.get(scope)?.mutedUntil);
      if (later) callbacks.invalidate(scope);
      return;
    }

    const state = callbacks.get(scope);
    if (!state) return callbacks.invalidate(scope);
    if (change.kind === 'reactionsRead') {
      const at = change.reactionsReadAt;
      callbacks.patch(scope, {
        reactionsReadAt: at,
        hasUnreadReaction: change.hasUnreadReaction || hasReactionAfter(entry, at),
      });
      if (entry?.forgottenReactions) callbacks.invalidate(scope);
      if (entry?.reactions) {
        for (const [key, reaction] of entry.reactions) {
          if (!timestampAfter(reaction.at, at)) entry.reactions.delete(key);
        }
      }
      return;
    }

    const lastReadMessageId = change.lastReadMessageId;
    if (state.lastReadMessageId != null && (lastReadMessageId == null || lastReadMessageId < state.lastReadMessageId))
      return;
    let known = 0;
    let through = 0;
    let later = 0;
    let laterMention = false;
    if (entry) {
      for (const [id, message] of entry.messages) {
        if (message?.incremented) known++;
        if (after(id, lastReadMessageId)) {
          if (message?.eligible) {
            later++;
            if (change.caughtUp) message.incremented = true;
          }
          laterMention ||= !!message && (message.mentioned || message.replied);
        } else {
          if (message?.incremented) through++;
          entry.messages.delete(id);
        }
      }
    }
    const saturated = state.unreadMessageCount >= MAX_UNREAD;
    const exact = !saturated && state.unreadMessageCount === known;
    // Without saved thread state, directed mentions are independent of the zero message count.
    const exactMention = exact && hasMessageCount(state);
    const unreadMessageCount = change.caughtUp ? later : state.unreadMessageCount - (saturated ? 0 : through);
    callbacks.patch(scope, {
      lastReadMessageId,
      unreadMessageCount,
      hasUnreadMention: change.caughtUp || exactMention ? laterMention : state.hasUnreadMention,
    });
    if (
      saturated ||
      (entry?.forgottenThrough != null && after(entry.forgottenThrough, lastReadMessageId)) ||
      (!change.caughtUp && (!unreadMessageCount || (!exact && lastReadMessageId !== state.lastReadMessageId)))
    )
      callbacks.invalidate(scope);
  }

  function hasReactionAfter(entry: Activity | undefined, boundary: string | null) {
    for (const reaction of entry?.reactions?.values() ?? []) {
      if (!reaction.removed && timestampAfter(reaction.at, boundary)) return true;
    }
    return false;
  }

  function calibrated(scope: ConversationRef, state: UnreadState | undefined) {
    if (scope.threadId == null) scheduleMute(scope.chatId, state?.mutedUntil);
    const key = scopeKey(scope);
    const entry = activity.get(key);
    if (!entry) return;
    if (!state) {
      activity.delete(key);
      return;
    }
    if (!state.unreadMessageCount) entry.threadUpdateThrough = undefined;
    for (const [id, message] of entry.messages) {
      if (!after(id, state.lastReadMessageId)) entry.messages.delete(id);
      else if (message) {
        message.incremented = false;
        if (!message.appeared) message.possiblyCounted = state.unreadMessageCount > 0;
        if (!state.unreadMessageCount) message.eligible = false;
        if (!state.hasUnreadMention) {
          message.mentioned = false;
          message.replied = false;
        }
      }
    }
    if (entry.reactions) {
      for (const [key, reaction] of entry.reactions) {
        if (!timestampAfter(reaction.at, state.reactionsReadAt) || (!state.hasUnreadReaction && !reaction.removed))
          entry.reactions.delete(key);
      }
    }
    entry.forgottenReactions = false;
  }

  function clearMute(chatId: SnowflakeID) {
    clearTimeout(muteTimers.get(chatId));
    muteTimers.delete(chatId);
  }

  function scheduleMute(chatId: SnowflakeID, mutedUntil?: string) {
    clearMute(chatId);
    const until = Date.parse(mutedUntil ?? '');
    if (!(until < INDEFINITE_MUTE)) return;
    const expire = () => {
      const remaining = until - Date.now();
      if (remaining > 0) {
        muteTimers.set(chatId, setTimeout(expire, Math.min(MAX_DELAY, remaining)));
        return;
      }
      muteTimers.delete(chatId);
      const scope = { chatId };
      // A pending count calibration does not postpone a known mute expiry.
      const current = callbacks.get(scope, true);
      if (!current || current.mutedUntil !== mutedUntil || !current.muted) return;
      const kind = current.category === UnreadCategory.dm ? GroupKind.dm : GroupKind.group;
      const muted = notificationPermanentlyMuted(kind, current, callbacks.notificationDefaults());
      if (muted !== current.muted) callbacks.patch(scope, { muted });
    };
    expire();
  }

  function notificationSetting({
    chatId,
    archived,
    isMuted,
    muteOverride,
    mutedUntil,
  }: ChatNotificationSettingResponse) {
    callbacks.mutateChat(chatId, { muted: isMuted, muteOverride, mutedUntil, archived });
    scheduleMute(chatId, mutedUntil);
  }

  function revoke(chatId: SnowflakeID) {
    clearMute(chatId);
    for (const [key, entry] of activity) if (entry.scope.chatId === chatId) activity.delete(key);
    callbacks.revoke(chatId);
  }

  function reset() {
    activity.clear();
    showMembership = callbacks.showMembershipMessages();
    for (const timer of muteTimers.values()) clearTimeout(timer);
    muteTimers.clear();
  }

  function receive(event: ServerWsMessage) {
    switch (event.type) {
      case ServerWsMessageType.message:
        arrived(event.payload);
        break;
      case ServerWsMessageType.messageUpdated:
        edited(event.payload);
        break;
      case ServerWsMessageType.messageDeleted:
        if (!(event as Extract<MessageChange, { type: 'messageDeleted' }>).recallEcho) recalled(event.payload);
        break;
      case ServerWsMessageType.messagesBulkDeleted: {
        const { chatId, threadRootIds, messageIds, complete } = event.payload;
        const { recallEcho, threadRepliesOnly } = event as Extract<MessageChange, { type: 'messagesBulkDeleted' }>;
        if (recallEcho) return;
        const roots = new Set(threadRootIds);
        const ids = new Set(messageIds);
        for (const entry of activity.values()) {
          if (entry.scope.chatId !== chatId) continue;
          if (entry.scope.threadId != null ? !roots.has(entry.scope.threadId) : threadRepliesOnly) continue;
          for (const id of entry.messages.keys()) if (ids.has(id)) storeArrival(entry, id, null);
          for (const reaction of entry.reactions?.values() ?? []) {
            if (ids.has(reaction.messageId)) reaction.removed = true;
          }
        }
        if (complete === false) return;
        if (!threadRepliesOnly) callbacks.invalidate({ chatId });
        for (const threadId of roots) {
          const scope = { chatId, threadId };
          if (callbacks.tracks(scope)) callbacks.invalidate(scope);
        }
        break;
      }
      case ServerWsMessageType.notification:
        notify(event.payload);
        break;
      case ServerWsMessageType.conversationReadStateChanged:
        personal(event.payload.change);
        break;
      case ServerWsMessageType.threadUpdate: {
        const { chatId, threadRootId: threadId, replyCount, lastReplyAt } = event.payload;
        const scope = { chatId, threadId };
        if (!replyCount) {
          if (callbacks.tracks(scope)) callbacks.invalidate(scope);
        } else if (!callbacks.get(scope)) {
          // Calibrating before the publication arrives can already include that reply.
          const entry = track(scope);
          if (entry.threadUpdateThrough == null || timestampAfter(lastReplyAt, entry.threadUpdateThrough))
            entry.threadUpdateThrough = lastReplyAt;
          // A known, stale thread is already awaiting calibration. Activity metadata
          // alone cannot change its count; a publication or recall can.
          if (!callbacks.get(scope, true)) callbacks.invalidate(scope);
        }
        break;
      }
      case ServerWsMessageType.threadMembershipChanged: {
        const { chatId, threadRootId: threadId, status } = event.payload;
        const scope = { chatId, threadId };
        const state = callbacks.get(scope);
        if (event.payload.muteOnly && status) {
          // Patch also marks overlapping reads stale. A mute cannot create unread activity.
          callbacks.patch(scope, { muted: (state?.archived ?? status.archived) || status.muted });
        } else if (state && status) {
          callbacks.patch(scope, { ...status, muted: threadMuted(status) });
          if (status.subscribed && !state.subscribed) callbacks.invalidate(scope);
        } else if (status?.subscribed !== false || callbacks.tracks(scope)) callbacks.invalidate(scope);
        break;
      }
      case ServerWsMessageType.chatArchiveStateChanged:
        callbacks.mutateChat(event.payload.chatId, { archived: event.payload.archived });
        break;
      case ServerWsMessageType.chatNotificationSettingChanged:
        notificationSetting(event.payload);
        break;
      case ServerWsMessageType.notificationExceptionsCleared: {
        const muted = notificationPermanentlyMuted(event.payload.kind, undefined, callbacks.notificationDefaults());
        for (const chatId of event.payload.chatIds) {
          clearMute(chatId);
          callbacks.mutateChat(chatId, { muted, mutedUntil: undefined, muteOverride: undefined });
        }
        break;
      }
      case ServerWsMessageType.notificationSettingsChanged:
        callbacks.applyNotificationDefaults(event.payload);
        break;
      case ServerWsMessageType.chatSettingsChanged:
        if (showMembership !== event.payload.showMembershipMessages) {
          showMembership = event.payload.showMembershipMessages;
          callbacks.refresh();
        }
        break;
      case ServerWsMessageType.chatMembershipChanged:
        callbacks.restore(event.payload.chatId);
        callbacks.invalidateChat(event.payload.chatId);
        break;
      case ServerWsMessageType.membershipMessagePolicyChanged:
        callbacks.invalidateChat(event.payload.chatId);
        break;
    }
  }

  return { receive, personal, calibrated, revoke, reset };
}
