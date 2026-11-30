import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  GroupKind,
  GroupRole,
  MembershipMessageVisibility,
  MessageType,
  ServerWsMessageType,
  SystemMessageKind,
  type ChatListItem,
  type ServerWsMessage,
} from '../../generated/models';
import { RpcErrorCode } from '../api/rpc-error';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { Connection, ResyncReason } from '../api/connection';
import { decodeId, encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage } from '../api/testing';
import { MessageSync } from '../messages/message-sync';
import { SessionStore } from '../session/session-store';
import { ChatChangeKind, ChatStore } from './chat-store';

it('keeps the previous chat preview when the send confirmation for a recalled message arrives late', () => {
  TestBed.configureTestingModule({ providers: [provideRpcTesting()] });
  const peer = TestBed.inject(RpcTestPeer);
  peer.authenticate();
  TestBed.inject(SessionStore).user.set(testUser);
  const store = TestBed.inject(ChatStore);
  const previous = { ...testMessage, id: encodeId('9007199254741002'), mentions: [] };
  store.acceptChats([{ ...testChat, lastMessage: previous, lastMessageAt: previous.createdAt }], store.snapshot());
  const connection = TestBed.inject(Connection);
  connection.acceptChange({
    type: ServerWsMessageType.messagesBulkDeleted,
    payload: { chatId: testChat.id, messageIds: [testMessage.id] },
  });

  connection.accept(testMessage);

  expect(store.chat(testChat.id).lastMessage?.id).toBe(previous.id);
  peer.verify();
});

describe('ChatStore', () => {
  let store: ChatStore;
  let peer: RpcTestPeer;
  let scope: EnvironmentInjector;
  let resync: Subject<ResyncReason | void>;
  let events: Subject<ServerWsMessage>;
  const watch = vi.fn<Connection['watchConversationStates']>();
  const publish = (accessible: boolean, chatId = testChat.id, threadId?: typeof testChat.id, full = false) =>
    events.next({
      type: ServerWsMessageType.conversationStates,
      payload: {
        requestId: watch.mock.calls.at(-1)![0],
        full,
        states: [{ chatId, threadId, accessible, unreadCount: 0, unreadMentions: 0, unreadReactions: 0 }],
      },
    });
  const response = {
    ...wireChat,
    kind: GroupKind.group,
    name: '小群',
    description: '群介绍',
    myRole: GroupRole.admin,
    visibility: 'private',
    createdAt: '2026-09-05T12:00:00Z',
    speakingMode: 'unrestricted',
  };

  beforeEach(() => {
    watch.mockReset();
    resync = new Subject();
    events = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        {
          provide: Connection,
          useValue: { ...mockRealtime({ resync$: resync, events$: events }), watchConversationStates: watch },
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    TestBed.inject(SessionStore).user.set(testUser);
    scope = createEnvironmentInjector([ChatStore], TestBed.inject(EnvironmentInjector));
    store = scope.get(ChatStore);
  });

  afterEach(() => {
    try {
      scope.destroy();
      peer.verify();
    } finally {
      vi.useRealTimers();
      TestBed.resetTestingModule();
    }
  });

  it('accepts newer chat and thread previews after the target of a cached pin notice is edited', () => {
    const root = { ...testMessage, id: encodeId('100'), mentions: [] };
    const target = { ...root, id: encodeId('101'), replyRootId: root.id };
    const notice = {
      ...root,
      id: encodeId('102'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.message_pinned,
      systemLinks: { messageId: target.id },
      pinTargetPreview: target,
    };
    const thread = {
      chatId: testChat.id,
      chatKind: testChat.kind,
      chatName: '测试群',
      threadRootMessage: root,
      replyCount: 1,
      lastReplyAt: root.createdAt,
      subscribedAt: root.createdAt,
      archived: false,
      unreadCount: 0,
    };
    const threadPin = { ...notice, id: encodeId('103'), systemKind: SystemMessageKind.thread_message_pinned };
    store.acceptChats([{ ...testChat, lastMessage: notice }], store.snapshot());
    store.acceptThreads([{ ...thread, lastReply: threadPin }], store.snapshot(), store.subscriptionSnapshot());
    const version = store.snapshot();
    events.next({ type: ServerWsMessageType.messageUpdated, payload: { ...target, message: 'Edited' } });
    expect(store.chat(testChat.id).lastMessage?.pinTargetPreview?.message).toBe('Edited');
    expect(store.thread(root.id)?.lastReply?.pinTargetPreview?.message).toBe('Edited');
    const latest = { ...root, id: encodeId('200') };
    const reply = { ...target, id: encodeId('201') };
    store.acceptChats([{ ...testChat, lastMessage: latest }], version);
    store.acceptThreads([{ ...thread, lastReply: reply }], version, store.subscriptionSnapshot());
    expect(store.chat(testChat.id).lastMessage?.id).toBe(latest.id);
    expect(store.thread(root.id)?.lastReply?.id).toBe(reply.id);
  });

  it('restores a sync-revoked chat only after a fresh legacy access snapshot', () => {
    const sync = TestBed.inject(MessageSync);
    const active = vi.spyOn(sync, 'active').mockReturnValue(true);
    sync.receive(
      {
        type: ServerWsMessageType.messageSyncRevoked,
        payload: { chatId: testChat.id },
      },
      TestBed.inject(Connection),
    );
    expect(store.isAccessible(testChat.id)).toBe(false);

    active.mockReturnValue(false);
    resync.next(ResyncReason.Connected);
    expect(store.isAccessible(testChat.id)).toBe(false);
    expect(watch.mock.lastCall?.[1]).toContainEqual({ chatId: testChat.id });
    publish(false, testChat.id, undefined, true);
    const previousRequest = watch.mock.lastCall?.[0];
    events.next({ type: ServerWsMessageType.chatMembershipChanged, payload: { chatId: testChat.id } });
    expect(watch.mock.lastCall?.[0]).not.toBe(previousRequest);
    expect(watch.mock.lastCall?.[1]).toContainEqual({ chatId: testChat.id });
    expect(store.isAccessible(testChat.id)).toBe(false);
    publish(true, testChat.id, undefined, true);
    expect(store.isAccessible(testChat.id)).toBe(true);
    store.acceptChats([testChat], store.snapshot());
    expect(store.get(testChat.id)?.name).toBe(testChat.name);
    for (const request of peer.match('users.getNotificationSettings')) request.flush({});
  });

  it('revokes cached membership previews, rejects old policy snapshots and keeps ordinary messages visible', async () => {
    const session = TestBed.inject(SessionStore);
    const message = {
      ...testMessage,
      mentions: [],
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
    };
    store.acceptChats([{ ...testChat, lastMessage: message, lastMessageAt: message.createdAt }], store.snapshot());
    const staleVersion = store.snapshot();
    const policyGeneration = store.membershipPolicyRequestGeneration();
    for (let i = 0; i < 2; i++) {
      events.next({ type: ServerWsMessageType.membershipMessagePolicyChanged, payload: { chatId: testChat.id } });
    }
    (await peer.expectAsync('groups.get', { chatId: wireChat.id })).flush({
      ...response,
      myRole: GroupRole.member,
      membershipMessagePolicy: { visibility: MembershipMessageVisibility.admins, canView: false },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.get(testChat.id)?.myRole).toBe(GroupRole.member);
    expect(store.isChatMessageVisible(message)).toBe(false);
    expect(store.isChatMessageVisible(testMessage)).toBe(true);
    expect(store.chat(testChat.id).lastMessage).toBeUndefined();
    store.acceptChats([{ ...testChat, lastMessage: message }], staleVersion, policyGeneration);
    expect(store.membershipPolicy(testChat.id)?.canView).toBe(false);
    expect(store.chat(testChat.id).lastMessage).toBeUndefined();
    session.user.set({ ...testUser, uid: 2 });
    expect(store.membershipPolicy(testChat.id)).toBeUndefined();
  });

  it.each([undefined, MessageType.system, MessageType.text])(
    'applies a restricted list preview before notifying consumers, preserving newer visible arrivals (%s)',
    (arrivalType) => {
      const membership = {
        ...testMessage,
        id: encodeId('100'),
        mentions: [],
        messageType: MessageType.system,
        systemKind: SystemMessageKind.member_joined,
        createdAt: '2026-10-25T11:00:00Z',
      };
      store.acceptChats(
        [{ ...testChat, lastMessage: membership, lastMessageAt: membership.createdAt }],
        store.snapshot(),
      );
      const version = store.snapshot();
      const arrival = {
        ...testMessage,
        id: encodeId('200'),
        messageType: arrivalType ?? MessageType.text,
        systemKind: arrivalType === MessageType.system ? SystemMessageKind.member_added : undefined,
        createdAt: '2026-10-25T12:00:00Z',
      };
      if (arrivalType) TestBed.inject(Connection).accept(arrival);
      const visible = { ...testMessage, id: encodeId('90'), mentions: [], createdAt: '2026-10-25T10:00:00Z' };
      const expected = arrivalType === MessageType.text ? arrival : visible;
      const observed: ChatListItem[] = [];
      const subscription = store.changes$.subscribe(({ kind }) => {
        if (kind === ChatChangeKind.MembershipMessagePolicy) observed.push(store.chat(testChat.id));
      });
      store.acceptChats(
        [
          {
            ...testChat,
            membershipMessagePolicy: { visibility: MembershipMessageVisibility.admins, canView: false },
            lastMessage: visible,
            lastMessageAt: visible.createdAt,
          },
        ],
        version,
      );
      subscription.unsubscribe();
      expect(store.chat(testChat.id).lastMessage?.id).toBe(expected.id);
      expect(store.chat(testChat.id).lastMessageAt).toBe(expected.createdAt);
      expect(observed.map((chat) => chat.lastMessage?.id)).toEqual([expected.id]);
      expect(store.membershipPolicy(testChat.id)?.canView).toBe(false);
    },
  );

  it('keeps the server cursor when a visible read confirmation also covers a hidden tail', async () => {
    vi.useFakeTimers();
    store.acceptChats([{ ...testChat, lastReadMessageId: encodeId('100'), unreadCount: 1 }], store.snapshot());
    const reading = store.markRead(testChat.id, encodeId('150'));
    await vi.advanceTimersByTimeAsync(1000);
    const request = peer.expect('chats.markAsRead', { chatId: wireChat.id, messageId: '150' });
    request.flush({ lastReadMessageId: '200', unreadCount: 0, unreadMentions: 0, unreadReactions: 0 });
    await reading;
    expect(store.chat(testChat.id).lastReadMessageId).toBe(encodeId('200'));
    expect(store.chat(testChat.id).unreadCount).toBe(0);
    await store.markRead(testChat.id, encodeId('150'));
    peer.expectNone('chats.markAsRead');
  });

  it('ignores hidden activity for previews without creating a separate read boundary', () => {
    TestBed.inject(SessionStore).user.set({ ...testUser, showMembershipMessages: false });
    const visible = { ...testMessage, id: encodeId('100'), mentions: [] };
    const hidden = {
      ...testMessage,
      id: encodeId('200'),
      createdAt: '2026-10-24T12:00:00Z',
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
      message: 'joined',
      mentions: [],
    };
    store.acceptChats([{ ...testChat, lastMessage: visible, lastMessageAt: visible.createdAt }], store.snapshot());
    const version = store.snapshot();
    TestBed.inject(Connection).accept({ ...hidden, id: encodeId('201') });
    store.acceptChats([{ ...testChat, lastMessage: visible, lastMessageAt: visible.createdAt }], version);
    expect(store.chat(testChat.id).lastMessage?.id).toBe(visible.id);
    expect(store.chat(testChat.id).lastMessageAt).toBe(visible.createdAt);
    TestBed.inject(Connection).accept({ ...visible, id: encodeId('150') });
    store.acceptChats([{ ...testChat, lastMessage: visible }], version);
    expect(store.chat(testChat.id).lastMessage?.id).toBe(encodeId('150'));
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...visible, id: encodeId('150'), message: 'edited preview' },
    });
    expect(store.chat(testChat.id).lastMessage?.message).toBe('edited preview');
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...visible, id: encodeId('150'), isDeleted: true },
    });
    expect(store.chat(testChat.id).lastMessage?.isDeleted).toBe(true);
  });

  it('retains projected chat information independently of later list results', async () => {
    store.remember([testChat]);
    store.remember([]);
    await store.ensure(testChat.id);
    expect(store.get(testChat.id)).toEqual({
      kind: testChat.kind,
      name: testChat.name,
      avatar: testChat.avatar,
      peer: testChat.peer,
    });
    peer.expectNone('groups.get');
  });

  it('carries chat-level unread reactions and clears them on acknowledge', () => {
    store.acceptChats([{ ...testChat, unreadReactions: 2 }], store.snapshot());
    expect(store.unreadReactions(testChat.id)).toBe(2);
    expect(store.chat(testChat.id).unreadReactions).toBe(2);

    store.applyReactionRead(testChat.id, undefined, 0);
    expect(store.unreadReactions(testChat.id)).toBe(0);
    expect(store.chat(testChat.id).unreadReactions).toBe(0);
    peer.expectNone('groups.get');
  });

  it('preserves temporary mute while archiving, unarchiving and rolling back a failed archive', async () => {
    const mutedUntil = new Date(Date.now() + 3600_000).toISOString();
    store.acceptChats([{ ...testChat, mutedUntil }], store.snapshot());
    const archived = store.setArchived(testChat.id, true);
    expect(store.chat(testChat.id).archived).toBe(true);
    expect(store.mutedUntil(testChat.id)).toBe(mutedUntil);
    peer.expect('chats.archive', { chatId: wireChat.id }).flush(null);
    await archived;
    const unarchived = store.setArchived(testChat.id, false);
    expect(store.chat(testChat.id).archived).toBe(false);
    expect(store.mutedUntil(testChat.id)).toBe(mutedUntil);
    peer.expect('chats.unarchive', { chatId: wireChat.id }).flush(null);
    await unarchived;
    const failed = store.setArchived(testChat.id, true);
    const rejection = expect(failed).rejects.toBeDefined();
    peer.expect('chats.archive', { chatId: wireChat.id }).error(RpcErrorCode.Internal);
    await rejection;
    expect(store.chat(testChat.id).archived).toBe(false);
    expect(store.mutedUntil(testChat.id)).toBe(mutedUntil);
  });

  it('hides a system-only thread until an ordinary reply arrives', () => {
    const rootId = encodeId('100');
    store.acceptThreads(
      [
        {
          chatId: testChat.id,
          chatKind: GroupKind.group,
          chatName: 'Thread',
          threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
          replyCount: 0,
          lastReplyAt: testMessage.createdAt,
          subscribedAt: testMessage.createdAt,
          archived: false,
          unreadCount: 0,
        },
      ],
      store.snapshot(),
      store.subscriptionSnapshot(),
    );
    const message = {
      ...testMessage,
      id: encodeId('101'),
      replyRootId: rootId,
      messageType: MessageType.system,
      systemKind: SystemMessageKind.thread_message_pinned,
    };
    events.next({ type: ServerWsMessageType.message, payload: message });
    expect(store.threadSummary(rootId)?.lastReply?.id).toBe(message.id);
    expect(store.threadSummary(rootId)?.replyCount).toBe(0);
    expect(store.thread(rootId)).toBeUndefined();
    events.next({
      type: ServerWsMessageType.message,
      payload: {
        ...testMessage,
        id: encodeId('102'),
        replyRootId: rootId,
      },
    });
    expect(store.threadSummary(rootId)?.replyCount).toBe(1);
    expect(store.thread(rootId)?.replyCount).toBe(1);
  });

  describe('peer receipt invalidation', () => {
    const rootId = encodeId('9007199254741999');
    const thread = {
      chatId: testChat.id,
      chatKind: GroupKind.dm,
      chatName: 'DM',
      threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
      replyCount: 1,
      lastReplyAt: testMessage.createdAt,
      subscribedAt: testMessage.createdAt,
      archived: false,
      unreadCount: 0,
      peerLastReadMessageId: testMessage.id,
    };

    it('merges conversation receipts by scope and rejects responses older than a list snapshot or privacy change', async () => {
      const dm = { ...testChat, kind: GroupKind.dm };
      store.acceptChats([dm], store.snapshot());
      store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
      store.acceptPeerRead(testChat.id, undefined, testMessage.id, store.snapshot());
      store.acceptPeerRead(testChat.id, rootId, encodeId('100'), store.snapshot());
      expect(store.chat(testChat.id).peerLastReadMessageId).toBe(testMessage.id);
      expect(store.thread(rootId)?.peerLastReadMessageId).toBe(encodeId('100'));

      const oldVersion = store.snapshot();
      store.acceptChats([dm], store.snapshot());
      store.acceptPeerRead(testChat.id, undefined, testMessage.id, oldVersion);
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();

      const beforePrivacy = store.snapshot();
      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      store.acceptPeerRead(testChat.id, undefined, testMessage.id, beforePrivacy);
      store.acceptPeerRead(testChat.id, rootId, testMessage.id, beforePrivacy);
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeUndefined();
      peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
      peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: decodeId(rootId) }).flush({});
      await Promise.resolve();
    });

    it('discards an in-flight receipt and old list snapshot after privacy is revoked', async () => {
      const dm = { ...testChat, kind: GroupKind.dm, peerLastReadMessageId: testMessage.id };
      store.acceptChats([dm], store.snapshot());
      store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
      const pending = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
      const listVersion = store.snapshot();
      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      store.acceptChats([dm], listVersion);
      pending.flush({ lastReadMessageId: wireMessage.id });
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: null });
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeNull();
    });

    it('does not let a delayed receipt restore a privacy-invalidated value', async () => {
      store.acceptChats([{ ...testChat, kind: GroupKind.dm, peerLastReadMessageId: undefined }], store.snapshot());
      store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
      const request = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      request.flush({ lastReadMessageId: wireMessage.id });
      await Promise.resolve();
      expect(store.chat(testChat.id)?.peerLastReadMessageId).toBeUndefined();
      peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: null });
    });

    it('clears and reauthorizes all thread scopes without a loaded parent chat', async () => {
      store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
      store.applyPeerRead({ chatId: testChat.id, threadRootId: rootId, readerUid: 2 });
      const pending = peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: decodeId(rootId) });
      const version = store.snapshot();
      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeUndefined();
      store.acceptThreads([thread], version, store.subscriptionSnapshot());
      pending.flush({ lastReadMessageId: wireMessage.id });
      await Promise.resolve();
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeUndefined();
      peer
        .expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: decodeId(rootId) })
        .flush({ lastReadMessageId: null });
      await Promise.resolve();
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeNull();
      peer.expectNone('chats.getReadReceipt');
    });

    it('does not expose a thread first loaded from a snapshot predating privacy invalidation', () => {
      const version = store.snapshot();
      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      store.acceptThreads([thread], version, store.subscriptionSnapshot());
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeUndefined();
    });

    it('restores the authorized receipt when sharing is enabled again', async () => {
      store.acceptChats([{ ...testChat, kind: GroupKind.dm }], store.snapshot());
      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: wireMessage.id });
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBe(testMessage.id);
    });

    it('coalesces successive peer reads and prevents an older result from replacing a newer list result', async () => {
      store.acceptChats([{ ...testChat, kind: GroupKind.dm }], store.snapshot());
      store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
      const pending = await peer.expectAsync('chats.getReadReceipt', { chatId: wireChat.id });
      store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
      store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
      peer.expectNone('chats.getReadReceipt');
      pending.flush({ lastReadMessageId: '100' });
      const next = await peer.expectAsync('chats.getReadReceipt', { chatId: wireChat.id });
      store.acceptChats([{ ...testChat, kind: GroupKind.dm, peerLastReadMessageId: testMessage.id }], store.snapshot());
      next.flush({ lastReadMessageId: '200' });
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBe(testMessage.id);
    });

    it('rechecks privacy after a failed in-flight refresh', async () => {
      store.acceptChats([{ ...testChat, kind: GroupKind.dm, peerLastReadMessageId: testMessage.id }], store.snapshot());
      store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
      const pending = await peer.expectAsync('chats.getReadReceipt', { chatId: wireChat.id });
      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      pending.error(RpcErrorCode.Internal);
      (await peer.expectAsync('chats.getReadReceipt', { chatId: wireChat.id })).flush({ lastReadMessageId: null });
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeNull();
    });

    it('applies a locally saved privacy change to cached chat and thread receipts', async () => {
      store.acceptChats(
        [{ ...testChat, kind: GroupKind.dm, peer: { uid: 2, gender: 0 }, peerLastReadMessageId: testMessage.id }],
        store.snapshot(),
      );
      store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
      store.invalidateReadReceiptPrivacy(2);
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeUndefined();
      peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({ lastReadMessageId: null });
      peer
        .expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: decodeId(rootId) })
        .flush({ lastReadMessageId: null });
      await Promise.resolve();
    });

    it('keeps unrelated chat and thread receipts stable during a scoped privacy event and delayed response', async () => {
      const otherId = encodeId('9007199254742999');
      const otherRoot = encodeId('9007199254743999');
      const dm = { ...testChat, kind: GroupKind.dm, peerLastReadMessageId: testMessage.id };
      store.acceptChats([dm, { ...dm, id: otherId }], store.snapshot());
      store.acceptThreads(
        [
          thread,
          {
            ...thread,
            chatId: otherId,
            threadRootMessage: { ...thread.threadRootMessage, id: otherRoot, chatId: otherId },
          },
        ],
        store.snapshot(),
        store.subscriptionSnapshot(),
      );
      const stale = store.snapshot();
      events.next({
        type: ServerWsMessageType.readReceiptChanged,
        payload: { chatId: testChat.id, privacyChanged: true },
      });
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeUndefined();
      expect(store.chat(otherId).peerLastReadMessageId).toBe(testMessage.id);
      expect(store.thread(otherRoot)?.peerLastReadMessageId).toBe(testMessage.id);
      const chatReceipt = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
      const threadReceipt = peer.expect('chats.getReadReceipt', { chatId: wireChat.id, threadId: decodeId(rootId) });

      store.acceptChats([dm], stale);
      store.acceptThreads([thread], stale, store.subscriptionSnapshot());
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeUndefined();
      chatReceipt.flush({ lastReadMessageId: null });
      threadReceipt.flush({ lastReadMessageId: null });
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeNull();
      expect(store.thread(rootId)?.peerLastReadMessageId).toBeNull();
      expect(store.chat(otherId).peerLastReadMessageId).toBe(testMessage.id);
      expect(store.thread(otherRoot)?.peerLastReadMessageId).toBe(testMessage.id);
    });
  });

  it('refreshes a loaded DM preview receipt when the peer reads', async () => {
    store.acceptChats([{ ...testChat, kind: GroupKind.dm }], store.snapshot());
    store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
    (await peer.expectAsync('chats.getReadReceipt', { chatId: wireChat.id })).flush({
      lastReadMessageId: wireMessage.id,
    });
    await Promise.resolve();
    expect(store.chat(testChat.id).peerLastReadMessageId).toBe(testMessage.id);
  });

  it('keeps thread reaction counts independent from the chat scope', () => {
    const rootId = encodeId('9007199254741999');
    const thread = {
      chatId: testChat.id,
      chatKind: testChat.kind,
      chatName: testChat.name ?? '测试群',
      threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
      replyCount: 1,
      lastReplyAt: '2026-09-05T12:00:00Z',
      subscribedAt: '2026-09-05T12:00:00Z',
      archived: false,
      unreadCount: 3,
      unreadMentions: 0,
      unreadReactions: 2,
    };
    store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
    expect(store.thread(rootId)?.unreadReactions).toBe(2);

    store.applyReactionRead(testChat.id, rootId, 0);
    expect(store.thread(rootId)?.unreadReactions).toBe(0);
    peer.expectNone('groups.get');
  });

  it('carries chat and thread unread mentions from list snapshots', () => {
    store.acceptChats([{ ...testChat, unreadMentions: 2 }], store.snapshot());
    expect(store.unreadMentions(testChat.id)).toBe(2);
    expect(store.chat(testChat.id).unreadMentions).toBe(2);

    const rootId = encodeId('9007199254741998');
    store.acceptThreads(
      [
        {
          chatId: testChat.id,
          chatKind: testChat.kind,
          chatName: testChat.name ?? '测试群',
          threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
          replyCount: 1,
          lastReplyAt: '2026-09-05T12:00:00Z',
          subscribedAt: '2026-09-05T12:00:00Z',
          archived: false,
          unreadCount: 0,
          unreadMentions: 1,
          unreadReactions: 0,
        },
      ],
      store.snapshot(),
      store.subscriptionSnapshot(),
    );
    expect(store.unreadMentions(testChat.id, rootId)).toBe(1);
    expect(store.thread(rootId)?.unreadMentions).toBe(1);
    peer.expectNone('groups.get');
  });
  it('fences held details and list snapshots on root revocation, including while rewinding', async () => {
    const other = { ...testChat, id: encodeId('400'), name: 'other' };
    const oldVersion = store.snapshot();
    store.acceptChats([testChat, other], oldVersion);
    store.watchReadStates([{ chatId: testChat.id }]);
    TestBed.tick();
    publish(true, testChat.id, undefined, true);
    const detail = store.ensureDetails(testChat.id);
    const held = peer.expect('groups.get', { chatId: wireChat.id });
    const rewind = store.markUnread(testChat.id);
    const heldRewind = peer.expect('chats.markAsUnread', { chatId: wireChat.id });
    const removed = vi.fn();
    store.changes$.subscribe((event) => {
      if (event.kind === ChatChangeKind.Removed) removed(store.isAccessible(event.chatId, event.threadId));
    });
    publish(false);
    expect(removed).toHaveBeenCalledWith(false);
    expect(store.get(testChat.id)).toBeUndefined();
    expect(store.chat(testChat.id).lastMessage).toBeUndefined();
    expect(store.get(other.id)?.name).toBe('other');
    held.flush(response);
    heldRewind.flush({ unreadCount: 0, unreadMentions: 0, unreadReactions: 0 });
    await Promise.all([detail, rewind]);
    store.acceptChats([{ ...testChat, name: 'old' }, other], oldVersion);
    expect(store.get(testChat.id)).toBeUndefined();
    publish(true);
    store.acceptChats([{ ...testChat, name: 'old' }], oldVersion);
    expect(store.get(testChat.id)).toBeUndefined();
    store.acceptChats([{ ...testChat, name: 'new' }], store.snapshot());
    expect(store.get(testChat.id)?.name).toBe('new');
  });

  it('isolates thread revocation, fences old lists and resets access on account switch', () => {
    const rootId = encodeId('500');
    const otherRoot = encodeId('501');
    const thread = {
      chatId: testChat.id,
      chatKind: testChat.kind,
      chatName: testChat.name ?? 'chat',
      threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
      replyCount: 1,
      lastReplyAt: testMessage.createdAt,
      subscribedAt: testMessage.createdAt,
      archived: false,
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    };
    const other = { ...thread, threadRootMessage: { ...thread.threadRootMessage, id: otherRoot } };
    const version = store.snapshot();
    const subscriptionVersion = store.subscriptionSnapshot();
    store.acceptThreads([thread, other], version, subscriptionVersion);
    store.watchReadStates([{ chatId: testChat.id, threadId: rootId }, { chatId: testChat.id }]);
    TestBed.tick();
    publish(true, testChat.id, rootId, true);
    publish(false, testChat.id, rootId);
    expect(store.isAccessible(testChat.id)).toBe(true);
    expect(store.isAccessible(testChat.id, rootId)).toBe(false);
    expect(store.threadSummary(rootId)).toBeUndefined();
    expect(store.threadSummary(otherRoot)).toBeDefined();
    publish(true, testChat.id, rootId);
    store.acceptThreads([thread], version, subscriptionVersion);
    expect(store.threadSummary(rootId)).toBeUndefined();
    store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
    expect(store.threadSummary(rootId)).toBeDefined();
    publish(false);
    expect(store.isAccessible(testChat.id, otherRoot)).toBe(false);
    expect(store.threadSummary(otherRoot)).toBeUndefined();
    TestBed.inject(SessionStore).user.set({ ...testUser, uid: 2 });
    expect(store.isAccessible(testChat.id, rootId)).toBe(true);
  });

  it('deduplicates detail requests and retains the fields used by the info panel', async () => {
    const first = store.ensure(testChat.id);
    expect(store.ensure(testChat.id)).toBe(first);
    peer.expect('groups.get', { chatId: wireChat.id }).flush(response);
    await first;
    expect(store.get(testChat.id)).toEqual({
      kind: GroupKind.group,
      name: '小群',
      avatar: undefined,
      peer: undefined,
      myRole: GroupRole.admin,
      mySpeakingMode: undefined,
      speakingMode: 'unrestricted',
      effectiveSpeakingMode: 'unrestricted',
      description: response.description,
      visibility: response.visibility,
    });
    await store.ensure(testChat.id);
    peer.expectNone('groups.get');
  });

  it('keeps displayed metadata during invalidation and fetches it only when requested', async () => {
    store.remember([testChat]);
    resync.next();
    peer.expect('users.getNotificationSettings', {}).flush({});
    expect(store.get(testChat.id)?.name).toBe(testChat.name);
    peer.expectNone('groups.get');
    const refresh = store.ensure(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...response, name: '新名字' });
    await refresh;
    expect(store.get(testChat.id)?.name).toBe('新名字');
  });

  it('does not replace a newer ingested list value with an older pending lookup', async () => {
    const request = store.ensure(testChat.id);
    const old = peer.expect('groups.get', { chatId: wireChat.id });
    store.remember([{ ...testChat, name: '列表里的新名字' }]);
    old.flush(response);
    await request;
    expect(store.get(testChat.id)?.name).toBe('列表里的新名字');
  });

  it('revalidates after a reconnect during the first lookup instead of committing that old response', async () => {
    const request = store.ensure(testChat.id);
    const old = peer.expect('groups.get', { chatId: wireChat.id });
    resync.next();
    peer.expect('users.getNotificationSettings', {}).flush({});
    expect(store.ensure(testChat.id)).toBe(request);
    old.flush(response);
    (await peer.expectAsync('groups.get', { chatId: wireChat.id })).flush({ ...response, name: '重连后的名字' });
    await request;
    expect(store.get(testChat.id)?.name).toBe('重连后的名字');
  });

  it('loads permissions despite a fresh list entry and preserves them when the list updates', async () => {
    store.remember([testChat]);
    await store.ensure(testChat.id);
    peer.expectNone('groups.get');
    expect(store.get(testChat.id)?.myRole).toBeUndefined();

    const details = store.ensureDetails(testChat.id);
    expect(store.ensureDetails(testChat.id)).toBe(details);
    peer.expect('groups.get', { chatId: wireChat.id }).flush(response);
    await details;
    expect(store.get(testChat.id)?.name).toBe(response.name);
    expect(store.get(testChat.id)?.myRole).toBe(GroupRole.admin);
    store.remember([{ ...testChat, name: '新的列表名称' }]);
    expect(store.get(testChat.id)?.name).toBe('新的列表名称');
    expect(store.get(testChat.id)?.description).toBe(response.description);
    expect(store.get(testChat.id)?.visibility).toBe(response.visibility);
    expect(store.get(testChat.id)?.myRole).toBe(GroupRole.admin);
    await store.ensureDetails(testChat.id);
    peer.expectNone('groups.get');
  });

  it('shares a details lookup with display loading and refreshes permissions after invalidation', async () => {
    const display = store.ensure(testChat.id);
    expect(store.ensureDetails(testChat.id)).toBe(display);
    peer.expect('groups.get', { chatId: wireChat.id }).flush(response);
    await display;
    resync.next();
    peer.expect('users.getNotificationSettings', {}).flush({});
    store.remember([testChat]);
    const details = store.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...response, myRole: GroupRole.member });
    await details;
    expect(store.get(testChat.id)?.myRole).toBe(GroupRole.member);
  });

  it('allows retry after failure and rejects a late response after the service is destroyed', async () => {
    const first = store.ensure(testChat.id);
    const failed = expect(first).rejects.toBeDefined();
    peer.expect('groups.get', { chatId: wireChat.id }).error(RpcErrorCode.Unavailable);
    await failed;
    const retry = store.ensure(testChat.id);
    const cancelled = expect(retry).rejects.toBeDefined();
    const pending = peer.expect('groups.get', { chatId: wireChat.id });
    scope.destroy();
    pending.flush(response);
    await cancelled;
    scope = createEnvironmentInjector([ChatStore], TestBed.inject(EnvironmentInjector));
    expect(scope.get(ChatStore).get(testChat.id)).toBeUndefined();
  });

  it('uses required chat and thread identifiers for a thread read refresh', async () => {
    vi.useFakeTimers();
    const loading = store.getThreadReadState(testChat.id, testChat.id);
    await vi.advanceTimersByTimeAsync(100);
    peer.expect('threads.getReadState', { chatId: wireChat.id, threadRootId: wireChat.id }).flush({ unreadCount: 0 });
    await loading;
  });
});

describe('mute expiry', () => {
  let store: ChatStore;
  let peer: RpcTestPeer;
  let scope: EnvironmentInjector;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideRpcTesting(), { provide: Connection, useValue: mockRealtime() }],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    scope = createEnvironmentInjector([ChatStore], TestBed.inject(EnvironmentInjector));
    store = scope.get(ChatStore);
  });

  afterEach(() => {
    try {
      scope.destroy();
      peer.verify();
    } finally {
      vi.useRealTimers();
      TestBed.resetTestingModule();
    }
  });

  it('expires an active mute without discarding unread data or fetching message history', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T10:00:00Z'));
    store.acceptChats([{ ...testChat, mutedUntil: '2026-09-08T10:00:02Z' }], store.snapshot());
    TestBed.tick();
    expect(store.isMuted(testChat.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(2001);
    TestBed.tick();
    expect(store.isMuted(testChat.id)).toBe(false);
    expect(store.chat(testChat.id).unreadCount).toBe(testChat.unreadCount);
    peer.expectNone('messages.list');
  });
});
