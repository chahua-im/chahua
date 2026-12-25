import { vi } from 'vitest';
import {
  GroupKind,
  NotificationType,
  ServerWsMessageType,
  MessageType,
  SystemMessageKind,
  UnreadCategory,
  type ConversationRef,
  type MessageResponse,
  type UnreadState,
} from '../../generated/models';
import { encodeId, type SnowflakeID } from '../api/snowflake-id';
import { testChat, testMessage } from '../api/testing';
import { notificationMuted } from './notification-setting';
import { createUnreadEvents } from './unread-events';

const chat = { chatId: testChat.id };
const id = (offset: number) => encodeId(String(9_007_199_254_741_000n + BigInt(offset)));
const thread = { ...chat, threadId: id(50) };
const key = (scope: ConversationRef) => scope.threadId ?? scope.chatId;
const time = '2026-10-23T00:00:00Z';

function fixture(initial: Partial<UnreadState> = {}) {
  const states = new Map<SnowflakeID, UnreadState>();
  const watched = new Set<SnowflakeID>();
  const revoked = new Set<ConversationRef['chatId']>();
  const revisions = new Map<string, bigint>();
  const settings = { live: true, showMembership: true };
  let defaults = { muteGroupChatsByDefault: false, muteDirectChatsByDefault: false };
  const invalidate = vi.fn<(scope: ConversationRef) => void>();
  const invalidateChat = vi.fn<(chatId: ConversationRef['chatId']) => void>();
  const refresh = vi.fn();
  const patch = (scope: ConversationRef, changes: Partial<UnreadState>) => {
    const before = states.get(key(scope));
    if (before) states.set(key(scope), { ...before, ...changes });
  };
  const blocked = new Set<number>();
  const events = createUnreadEvents({
    isBlocked: (uid) => blocked.has(uid),
    isGroup: (scope) => scope.threadId === thread.threadId,
    get: (scope) => states.get(key(scope)),
    tracks: (scope) => watched.has(key(scope)) || states.has(key(scope)),
    patch,
    personal(scope, field, revision) {
      if (revoked.has(scope.chatId)) return false;
      const fieldKey = `${key(scope)}:${field}`;
      const next = BigInt(revision);
      if (next <= (revisions.get(fieldKey) ?? 0n)) return false;
      revisions.set(fieldKey, next);
      return true;
    },
    replace(state, revision) {
      const previous = states.get(key(state));
      states.set(
        key(state),
        previous && (revisions.get(`${key(state)}:reaction`) ?? 0n) > BigInt(revision)
          ? { ...state, hasUnreadReaction: previous.hasUnreadReaction, reactionsReadAt: previous.reactionsReadAt }
          : state,
      );
    },
    invalidate,
    invalidateChat,
    revoke(chatId) {
      revoked.add(chatId);
      for (const state of states.values()) if (state.chatId === chatId) states.delete(key(state));
    },
    restore(chatId) {
      revoked.delete(chatId);
    },
    mutateChat: (chatId, changes) => patch({ chatId }, changes),
    notificationDefaults: () => defaults,
    applyNotificationDefaults(next) {
      defaults = next;
      for (const state of states.values()) {
        if (state.threadId != null) continue;
        const kind = state.category === UnreadCategory.dm ? GroupKind.dm : GroupKind.group;
        patch(state, { muted: notificationMuted(kind, state, next) });
      }
    },
    showMembershipMessages: () => settings.showMembership,
    uid: () => 1,
    isLive: () => settings.live,
    refresh,
  });
  function install(scope: ConversationRef, changes: Partial<UnreadState> = {}) {
    const state: UnreadState = {
      ...scope,
      category: scope.threadId == null ? UnreadCategory.group : UnreadCategory.thread,
      archived: false,
      muted: false,
      unreadMessageCount: 0,
      lastReadMessageId: id(10),
      hasUnreadMention: false,
      hasUnreadReaction: false,
      reactionsReadAt: time,
      ...changes,
    };
    states.set(key(scope), state);
    events.calibrated(scope, state);
  }
  install(chat, initial);
  const message = (offset: number, fields: Partial<MessageResponse> = {}): MessageResponse => ({
    ...testMessage,
    id: id(offset),
    sender: { ...testMessage.sender, uid: 2 },
    ...fields,
  });
  const publish = (offset: number, fields?: Partial<MessageResponse>) =>
    events.receive({ type: ServerWsMessageType.message, payload: message(offset, fields) });
  const advance = (offset: number, caughtUp: boolean, personalRevision: string, scope: ConversationRef = chat) =>
    events.personal({ kind: 'advanced', ...scope, lastReadMessageId: id(offset), caughtUp, personalRevision });
  const reaction = (createdAt: string, added = true) =>
    events.receive({
      type: ServerWsMessageType.notification,
      payload: {
        ...chat,
        notificationType: NotificationType.reaction,
        actorUid: 2,
        messageId: id(3),
        reaction: { added, createdAt },
      },
    });
  return {
    ...events,
    blocked,
    state: (scope = chat) => states.get(key(scope)),
    settings,
    watch: (scope: ConversationRef) => watched.add(key(scope)),
    forget: (scope: ConversationRef) => states.delete(key(scope)),
    invalidate,
    invalidateChat,
    refresh,
    install,
    message,
    publish,
    advance,
    reaction,
  };
}

describe('negotiated unread events', () => {
  it('ignores blocked group and thread alerts while preserving ordinary unread counts and DM reactions', () => {
    const f = fixture();
    f.blocked.add(2);
    f.install(thread, { subscribed: true });
    const metadata = { mentionsEveryone: true, linkPreviews: [] };
    f.publish(51, { metadata });
    f.publish(52, { metadata, replyRootId: thread.threadId });
    f.receive({ type: ServerWsMessageType.messageUpdated, payload: f.message(51, { metadata }) });
    for (const notificationType of [NotificationType.mention, NotificationType.reply]) {
      f.receive({
        type: ServerWsMessageType.notification,
        payload: { ...chat, threadRootId: thread.threadId, notificationType, actorUid: 2, messageId: id(52) },
      });
    }
    const createdAt = '2026-10-23T00:00:01Z';
    f.reaction(createdAt);
    for (const scope of [chat, thread])
      expect(f.state(scope)).toMatchObject({
        unreadMessageCount: 1,
        hasUnreadMention: false,
        hasUnreadReaction: false,
      });
    expect(f.invalidate).not.toHaveBeenCalled();
    f.forget(chat);
    f.receive({
      type: ServerWsMessageType.notification,
      payload: {
        ...chat,
        threadRootId: thread.threadId,
        notificationType: NotificationType.reaction,
        actorUid: 2,
        messageId: id(51),
        reaction: { added: true, createdAt },
      },
    });
    expect(f.state(thread)?.hasUnreadReaction).toBe(false);
    f.install(chat, { category: UnreadCategory.dm });
    f.reaction(createdAt);
    expect(f.state()?.hasUnreadReaction).toBe(true);
  });

  it('deduplicates visible arrivals and does not query for their sync updates or thread activity echoes', () => {
    const f = fixture();
    f.install(thread, { subscribed: true });
    const reply = { replyRootId: thread.threadId, isEdited: true };
    f.publish(52, reply);
    f.publish(51, reply);
    f.publish(52, reply);
    f.publish(53, { ...reply, audioPending: true });
    f.receive({ type: ServerWsMessageType.messageUpdated, payload: f.message(52, reply) });
    f.receive({
      type: ServerWsMessageType.threadUpdate,
      payload: { ...chat, threadRootId: thread.threadId, replyCount: 2, lastReplyAt: time },
    });
    expect(f.state(thread)?.unreadMessageCount).toBe(2);
    expect(f.state()?.unreadMessageCount).toBe(0);
    expect(f.invalidate).not.toHaveBeenCalled();
  });

  it('preserves later arrivals through caught-up, duplicate and out-of-order personal acknowledgements', () => {
    const f = fixture({ unreadMessageCount: 4, hasUnreadMention: true });
    f.publish(30, { metadata: { mentionsEveryone: true, linkPreviews: [] } });
    f.publish(22);
    f.advance(25, true, '9007199254740994');
    f.advance(21, true, '9007199254740993');
    f.advance(25, true, '9007199254740994');
    f.publish(24);
    expect(f.state()).toMatchObject({ lastReadMessageId: id(25), unreadMessageCount: 1, hasUnreadMention: true });
    f.advance(30, true, '9007199254740995');
    expect(f.state()).toMatchObject({ unreadMessageCount: 0, hasUnreadMention: false });
    expect(f.invalidate).not.toHaveBeenCalled();
  });

  it('deducts only observed arrivals on a partial read and targets a gap for calibration', () => {
    const f = fixture({ unreadMessageCount: 2 });
    f.publish(15);
    f.publish(21);
    f.advance(15, false, '2');
    expect(f.state()).toMatchObject({ lastReadMessageId: id(15), unreadMessageCount: 3 });
    expect(f.invalidate.mock.calls).toEqual([[{ ...chat, threadId: undefined }]]);
    const exact = fixture();
    exact.publish(15);
    exact.publish(21);
    exact.advance(15, false, '2');
    expect(exact.state()?.unreadMessageCount).toBe(1);
    expect(exact.invalidate).not.toHaveBeenCalled();
  });

  it('clears a consumed thread mention without waiting for the rest of the replies to be read', () => {
    const f = fixture();
    f.install(thread, { subscribed: true, lastReadMessageId: thread.threadId });
    f.publish(51, {
      replyRootId: thread.threadId,
      metadata: { mentionsEveryone: true, linkPreviews: [] },
    });
    f.publish(52, { replyRootId: thread.threadId });
    expect(f.state(thread)).toMatchObject({ unreadMessageCount: 2, hasUnreadMention: true });
    f.advance(51, false, '2', thread);
    expect(f.state(thread)).toMatchObject({ unreadMessageCount: 1, hasUnreadMention: false });
    expect(f.invalidate).not.toHaveBeenCalled();
  });

  it('keeps the count capped across arrivals and reconciles partial reads without guessing the tail', () => {
    const f = fixture({ unreadMessageCount: 999 });
    f.publish(11);
    f.publish(12);
    f.advance(11, false, '1');
    expect(f.state()).toMatchObject({ unreadMessageCount: 1000, lastReadMessageId: id(11) });
    expect(f.invalidate).toHaveBeenCalledOnce();
  });

  it('does not blind-clear on an own forward and uses an absolute marked-unread state', () => {
    const f = fixture({ unreadMessageCount: 3, lastReadMessageId: id(20) });
    f.publish(30, { sender: testMessage.sender, forwardedBundleId: id(28) });
    expect(f.state()?.unreadMessageCount).toBe(4);
    f.personal({
      kind: 'markedUnread',
      personalRevision: '2',
      state: { ...f.state()!, lastReadMessageId: id(10), unreadMessageCount: 9 },
    });
    f.advance(30, true, '1');
    expect(f.state()).toMatchObject({ lastReadMessageId: id(10), unreadMessageCount: 9 });
    expect(f.invalidate).toHaveBeenCalledOnce();
  });

  it('does not deduct old arrivals a second time after an absolute replacement', () => {
    const f = fixture();
    f.publish(20);
    f.personal({
      kind: 'markedUnread',
      personalRevision: '2',
      state: { ...f.state()!, lastReadMessageId: id(25), unreadMessageCount: 2 },
    });
    f.advance(26, false, '3');
    expect(f.state()).toMatchObject({ lastReadMessageId: id(26), unreadMessageCount: 2 });
    expect(f.invalidate).toHaveBeenCalledOnce();
  });

  it('applies the precise reaction read boundary independently from message progress', () => {
    const f = fixture({ unreadMessageCount: 1 });
    const boundary = '2026-10-23T00:00:00.123456Z';
    const newer = '2026-10-23T00:00:00.123457Z';
    f.reaction(newer);
    f.advance(12, true, '9');
    f.personal({
      kind: 'reactionsRead',
      ...chat,
      reactionsReadAt: boundary,
      hasUnreadReaction: false,
      personalRevision: '8',
    });
    expect(f.state()).toMatchObject({ unreadMessageCount: 0, hasUnreadReaction: true, reactionsReadAt: boundary });
    f.reaction(newer, false);
    expect(f.invalidate).toHaveBeenCalledOnce();
    f.install(chat, { reactionsReadAt: boundary, lastReadMessageId: id(12) });
    f.reaction(boundary);
    f.reaction('2026-10-23T00:00:00.123455Z');
    f.reaction(newer);
    expect(f.state()?.hasUnreadReaction).toBe(false);
  });

  it('keeps notification-only mention state separate from the message count', () => {
    const f = fixture();
    f.receive({
      type: ServerWsMessageType.notification,
      payload: { ...chat, actorUid: 2, messageId: id(12), notificationType: NotificationType.reply },
    });
    expect(f.state()).toMatchObject({ unreadMessageCount: 0, hasUnreadMention: true });
    f.publish(12);
    expect(f.state()).toMatchObject({ unreadMessageCount: 1, hasUnreadMention: true });
    f.advance(12, true, '1');
    expect(f.state()).toMatchObject({ unreadMessageCount: 0, hasUnreadMention: false });
  });

  it('does not count a delayed publication twice when a directed mention triggered an inclusive selection', () => {
    const f = fixture();
    f.forget(chat);
    f.receive({
      type: ServerWsMessageType.notification,
      payload: { ...chat, actorUid: 2, messageId: id(12), notificationType: NotificationType.mention },
    });
    expect(f.invalidate).toHaveBeenCalledOnce();
    f.install(chat, { unreadMessageCount: 1, hasUnreadMention: true });
    f.publish(12, { metadata: { mentionsEveryone: true, linkPreviews: [] } });
    f.publish(12);
    expect(f.state()).toMatchObject({ unreadMessageCount: 1, hasUnreadMention: true });
    expect(f.invalidate).toHaveBeenCalledTimes(2);
  });

  it('reconciles an edited mention and recalls without resurrecting a removed arrival', () => {
    const f = fixture();
    f.publish(15, { metadata: { mentionsEveryone: true, linkPreviews: [] } });
    f.receive({ type: ServerWsMessageType.messageUpdated, payload: f.message(15, { isEdited: true }) });
    expect(f.invalidate).toHaveBeenCalledOnce();
    f.receive({ type: ServerWsMessageType.messageDeleted, payload: f.message(15, { isDeleted: true }) });
    f.install(chat);
    f.publish(15);
    expect(f.state()).toMatchObject({ unreadMessageCount: 0, hasUnreadMention: false });
  });

  it('calibrates replayed or watched scopes without guessing unread messages in an unsubscribed thread', () => {
    const f = fixture({ unreadMessageCount: 1 });
    f.settings.live = false;
    f.publish(12);
    expect(f.state()?.unreadMessageCount).toBe(1);
    f.settings.live = true;
    f.watch(thread);
    f.publish(51, { replyRootId: thread.threadId });
    expect(f.state(thread)).toBeUndefined();
    expect(f.invalidate.mock.calls).toEqual([[{ ...chat, threadId: undefined }], [thread]]);
    f.install(thread, { subscribed: false, lastReadMessageId: null, reactionsReadAt: null });
    f.publish(52, { replyRootId: thread.threadId });
    expect(f.state(thread)?.unreadMessageCount).toBe(0);
    f.receive({
      type: ServerWsMessageType.threadMembershipChanged,
      payload: { ...chat, threadRootId: thread.threadId, status: { subscribed: true, archived: true, muted: false } },
    });
    expect(f.state(thread)).toMatchObject({ subscribed: true, archived: true, muted: true, unreadMessageCount: 0 });
    expect(f.invalidate).toHaveBeenLastCalledWith(thread);
  });

  it('reclassifies a muted topic without losing unread messages or mentions', () => {
    const f = fixture();
    f.install(thread, { subscribed: true, unreadMessageCount: 3, hasUnreadMention: true });
    for (const muted of [true, false]) {
      f.receive({
        type: ServerWsMessageType.threadMembershipChanged,
        payload: {
          ...chat,
          threadRootId: thread.threadId,
          muteOnly: true,
          status: { subscribed: true, archived: false, muted },
        },
      });
      expect(f.state(thread)).toMatchObject({ archived: false, muted, unreadMessageCount: 3, hasUnreadMention: true });
    }
    expect(f.invalidate).not.toHaveBeenCalled();
  });

  it('does not select untracked threads on group-wide replies, edits, recalls or mentions', () => {
    const f = fixture();
    const fields = { replyRootId: thread.threadId, metadata: { mentionsEveryone: true, linkPreviews: [] } };
    f.publish(51, fields);
    f.receive({ type: ServerWsMessageType.messageUpdated, payload: f.message(51, { ...fields, isEdited: true }) });
    f.receive({ type: ServerWsMessageType.messageDeleted, payload: f.message(51, { ...fields, isDeleted: true }) });
    f.receive({
      type: ServerWsMessageType.notification,
      payload: {
        ...chat,
        threadRootId: thread.threadId,
        actorUid: 2,
        messageId: id(51),
        notificationType: NotificationType.mention,
      },
    });
    expect(f.invalidate).not.toHaveBeenCalled();
  });

  it('discovers unknown threads through subscription activity without double-counting its delayed reply', () => {
    const f = fixture();
    f.receive({
      type: ServerWsMessageType.threadUpdate,
      payload: { ...chat, threadRootId: thread.threadId, replyCount: 1, lastReplyAt: time },
    });
    expect(f.invalidate.mock.calls).toEqual([[thread]]);
    f.install(thread, { subscribed: true, unreadMessageCount: 1 });
    f.publish(51, { replyRootId: thread.threadId, createdAt: time });
    expect(f.state(thread)?.unreadMessageCount).toBe(1);
    expect(f.invalidate.mock.calls).toEqual([[thread], [thread]]);
    f.install(thread, { subscribed: true, unreadMessageCount: 1 });
    f.publish(52, { replyRootId: thread.threadId, createdAt: '2026-10-23T00:00:01Z' });
    expect(f.state(thread)?.unreadMessageCount).toBe(2);
    expect(f.invalidate).toHaveBeenCalledTimes(2);
  });

  it('ignores discovery events without invalidation while counting other system messages', () => {
    const f = fixture();
    f.publish(11, { messageType: MessageType.system, systemKind: SystemMessageKind.thread_revived });
    f.publish(12, { messageType: MessageType.system, systemKind: SystemMessageKind.thread_started });
    expect(f.state()?.unreadMessageCount).toBe(0);
    expect(f.invalidate).not.toHaveBeenCalled();
    f.publish(13, { messageType: MessageType.system, systemKind: SystemMessageKind.message_pinned });
    expect(f.state()?.unreadMessageCount).toBe(1);
  });

  it('invalidates visibility changes without counting hidden membership messages', () => {
    const f = fixture();
    const systemMessage = { messageType: MessageType.system, systemKind: SystemMessageKind.member_joined };
    f.settings.showMembership = false;
    f.publish(11, systemMessage);
    expect(f.invalidate).not.toHaveBeenCalled();
    f.settings.showMembership = true;
    f.publish(12, systemMessage);
    expect(f.state()?.unreadMessageCount).toBe(0);
    expect(f.invalidate).toHaveBeenCalledOnce();
    f.receive({ type: ServerWsMessageType.membershipMessagePolicyChanged, payload: chat });
    expect(f.invalidateChat).toHaveBeenLastCalledWith(chat.chatId);
    f.receive({
      type: ServerWsMessageType.chatSettingsChanged,
      payload: { showMembershipMessages: true, showUnreadMessageCount: true },
    });
    expect(f.refresh).not.toHaveBeenCalled();
    f.receive({
      type: ServerWsMessageType.chatSettingsChanged,
      payload: { showMembershipMessages: false, showUnreadMessageCount: true },
    });
    expect(f.refresh).toHaveBeenCalledOnce();
  });

  it('cannot restore revoked contributions from a late personal event', () => {
    const f = fixture({ unreadMessageCount: 1 });
    f.install(thread, { subscribed: true, unreadMessageCount: 3 });
    const oldState = f.state()!;
    f.revoke(chat.chatId);
    f.personal({ kind: 'markedUnread', personalRevision: '5', state: oldState });
    f.advance(12, true, '6');
    expect(f.state()).toBeUndefined();
    expect(f.state(thread)).toBeUndefined();
    expect(f.invalidate).not.toHaveBeenCalled();
    f.receive({ type: ServerWsMessageType.chatMembershipChanged, payload: chat });
    expect(f.invalidateChat).toHaveBeenLastCalledWith(chat.chatId);
  });

  it('expires snapshot mutes against current defaults without inheriting them in a thread', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(time));
      const deadline = '2026-10-23T00:00:03Z';
      const f = fixture({ muted: true, mutedUntil: deadline, muteOverride: false, unreadMessageCount: 3 });
      f.install(thread, { subscribed: true, unreadMessageCount: 4 });
      f.receive({
        type: ServerWsMessageType.notificationSettingsChanged,
        payload: { muteGroupChatsByDefault: true, muteDirectChatsByDefault: true },
      });
      f.receive({ type: ServerWsMessageType.chatArchiveStateChanged, payload: { ...chat, archived: true } });
      vi.advanceTimersByTime(3_000);
      expect(f.state()).toMatchObject({ archived: true, muted: false, unreadMessageCount: 3 });
      expect(f.state(thread)).toMatchObject({ archived: false, muted: false, unreadMessageCount: 4 });
      expect(f.invalidate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
