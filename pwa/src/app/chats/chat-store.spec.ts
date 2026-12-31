import { ManagedGroups } from './managed-groups';
import { JoinRequestInbox } from './join-requests/join-request-inbox';
import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom, Subject, switchMap, take } from 'rxjs';
import { vi } from 'vitest';
import {
  GroupKind,
  GroupRole,
  MembershipMessageVisibility,
  MessageType,
  ChatMembershipChangeKind,
  ServerWsMessageType,
  SpeakingMode,
  SystemMessageKind,
  UnreadCategory,
  type ChatListItem,
  type ServerWsMessage,
} from '../../generated/models';
import { RpcErrorCode } from '../api/rpc-error';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { Connection, ResyncReason } from '../api/connection';
import { decodeId, encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage, wireUnreadState } from '../api/testing';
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
  const main = { chatId: wireChat.id };
  const revisions = { sharedRevision: '1', personalRevision: '1' };
  async function publish(accessible: boolean, threadId?: typeof testChat.id) {
    store.unreadSync.invalidate({ chatId: testChat.id, threadId });
    const scope: { chatId: string; threadId?: string } =
      threadId == null ? main : { ...main, threadId: decodeId(threadId) };
    const request = await peer.expectAsync('chats.getUnreadStates');
    expect(request.params?.['conversations']).toContainEqual(scope);
    const scopes = request.params!['conversations'] as (typeof scope)[];
    request.flush({
      ...revisions,
      states: scopes
        .filter((item) => item.threadId !== scope.threadId || accessible)
        .map((item) => wireUnreadState(item)),
    });
  }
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
    resync = new Subject();
    events = new Subject();
    TestBed.configureTestingModule({
      providers: [
        provideRpcTesting(),
        {
          provide: Connection,
          useValue: mockRealtime({ resync$: resync, events$: events }),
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

  it('keeps the last ordinary chat preview for every kind of system message', () => {
    const previous = { ...testMessage, id: encodeId('100'), mentions: [] };
    store.acceptChats([{ ...testChat, lastMessage: previous }], store.snapshot());
    for (const systemKind of Object.values(SystemMessageKind)) {
      events.next({
        type: ServerWsMessageType.message,
        payload: { ...testMessage, id: encodeId('101'), messageType: MessageType.system, systemKind },
      });
      expect(store.chat(testChat.id).lastMessage?.id).toBe(previous.id);
    }
  });

  it('ignores system previews in chat and thread snapshots and accepts later ordinary messages', () => {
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
      muted: false,
      subscribedAt: root.createdAt,
      archived: false,
      unreadCount: 0,
    };
    const threadPin = { ...notice, id: encodeId('103'), systemKind: SystemMessageKind.thread_message_pinned };
    store.acceptChats([{ ...testChat, lastMessage: notice }], store.snapshot());
    store.acceptThreads([{ ...thread, lastReply: threadPin }], store.snapshot(), store.subscriptionSnapshot());
    const version = store.snapshot();
    events.next({ type: ServerWsMessageType.messageUpdated, payload: { ...target, message: 'Edited' } });
    expect(store.chat(testChat.id).lastMessage).toBeUndefined();
    expect(store.thread(root.id)?.lastReply).toBeUndefined();
    const latest = { ...root, id: encodeId('200') };
    const reply = { ...target, id: encodeId('201') };
    store.acceptChats([{ ...testChat, lastMessage: latest }], version);
    store.acceptThreads([{ ...thread, lastReply: reply }], version, store.subscriptionSnapshot());
    expect(store.chat(testChat.id).lastMessage?.id).toBe(latest.id);
    expect(store.thread(root.id)?.lastReply?.id).toBe(reply.id);
  });

  it('keeps group membership snapshots current when a friendship is accepted', () => {
    const changed = vi.fn();
    const sub = store.membershipChanges$.subscribe(changed);
    const version = store.snapshot();
    events.next({
      type: ServerWsMessageType.chatMembershipChanged,
      payload: { kind: ChatMembershipChangeKind.friendship_accepted, chatId: testChat.id },
    });
    expect(changed).not.toHaveBeenCalled();
    expect(store.membershipChangedSince(testUser.uid, version)).toBe(false);
    sub.unsubscribe();
  });

  it('restores a message-sync-revoked chat only after a fresh unread selection', async () => {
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
    TestBed.tick();
    await publish(false);
    expect(store.isAccessible(testChat.id)).toBe(false);
    events.next({
      type: ServerWsMessageType.chatMembershipChanged,
      payload: { kind: ChatMembershipChangeKind.group_joined, chatId: testChat.id },
    });
    await publish(true);
    expect(store.isAccessible(testChat.id)).toBe(true);
    store.acceptChats([testChat], store.snapshot());
    expect(store.get(testChat.id)?.name).toBe(testChat.name);
    for (const request of peer.match('users.getNotificationSettings')) request.flush({});
  });

  it('defers policy reads for list-only groups and ignores just the stale policy in a pending page', async () => {
    store.acceptChats([testChat], store.snapshot());
    const pending = store.snapshot();
    const other = { ...testChat, id: encodeId('90') };
    events.next({ type: ServerWsMessageType.membershipMessagePolicyChanged, payload: { chatId: testChat.id } });
    await Promise.resolve();
    const preview = { ...testMessage, mentions: [] };
    store.acceptChats([{ ...testChat, lastMessage: preview }, other], pending);
    expect(store.chat(testChat.id).lastMessage?.id).toBe(preview.id);
    expect(store.membershipPolicy(testChat.id)).toBeUndefined();
    expect(store.membershipPolicy(other.id)).toEqual(other.membershipMessagePolicy);
    peer.expectNone('groups.get');
    const read = store.ensureDetails(testChat.id);
    (await peer.expectAsync('groups.get', { chatId: wireChat.id })).flush({
      ...response,
      membershipMessagePolicy: { visibility: MembershipMessageVisibility.nobody, canView: false },
    });
    await read;
    expect(store.membershipPolicy(testChat.id)?.canView).toBe(false);
  });

  it('ignores membership previews and rejects old policy snapshots', async () => {
    const session = TestBed.inject(SessionStore);
    const message = {
      ...testMessage,
      mentions: [],
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
    };
    store.acceptChats([{ ...testChat, lastMessage: message, lastMessageAt: message.createdAt }], store.snapshot());
    const staleVersion = store.snapshot();
    store.beginMembershipPolicyRead(testChat.id);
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
    expect(store.chat(testChat.id).lastMessage).toBeUndefined();
    store.acceptChats([{ ...testChat, lastMessage: message }], staleVersion);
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

  describe('read progress', () => {
    const chatState = {
      chatId: wireChat.id,
      category: UnreadCategory.group,
      archived: false,
      muted: false,
      unreadMessageCount: 4,
      lastReadMessageId: '100',
      reactionsReadAt: null,
      hasUnreadMention: true,
      hasUnreadReaction: true,
    };
    const selectChat = () => peer.expectAsync('chats.getUnreadStates', { conversations: [{ chatId: wireChat.id }] });
    const sid = encodeId;

    it('updates an unselected chat from compact advance without replacing reaction state or reloading summaries', async () => {
      const initial = store.getReadState(testChat.id);
      (await selectChat()).flush({ sharedRevision: '1', personalRevision: '1', states: [chatState] });
      await initial;

      // The list page has not yet caught up to either the selected state or the advance.
      store.acceptChats([{ ...testChat, lastReadMessageId: sid('99'), unreadCount: 50 }], store.snapshot());
      expect(store.chat(testChat.id).unreadCount).toBe(4);
      expect(store.chat(testChat.id).lastReadMessageId).toBe(sid('100'));

      const reading = store.markRead(testChat.id, sid('150'));
      const first = peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '150' });
      expect(store.pendingReadThrough(testChat.id)).toBe(sid('150'));
      expect(store.markRead(testChat.id, sid('148'))).toBe(reading);
      expect(store.markRead(testChat.id, sid('190'))).toBe(reading);
      expect(store.pendingReadThrough(testChat.id)).toBe(sid('190'));
      first.flush({ lastReadMessageId: '200', caughtUp: true, personalRevision: '2' });
      await reading;
      expect(store.pendingReadThrough(testChat.id)).toBeUndefined();

      expect(store.chat(testChat.id)).toMatchObject({
        lastReadMessageId: sid('200'),
        unreadCount: 0,
        unreadMentions: 0,
        unreadReactions: 1,
      });
      peer.expectNone('chats.advanceRead');
      peer.expectNone('chats.getUnreadStates');
      peer.expectNone('chats.getUnreadSnapshot');
      peer.expectNone('chats.markAsRead');
      peer.expectNone('conversations.watchStates');
    });

    it.each(['snapshot', 'selection'])(
      'does not replay a %s over a newer read event before the caller resumes',
      async (source) => {
        if (source === 'snapshot') {
          store.unreadSync.activate();
          peer.expect('chats.getUnreadSnapshot').flush({ ...revisions, contributions: [chatState], complete: true });
        }
        const opening = store.getReadState(testChat.id);
        if (source === 'selection') (await selectChat()).flush({ ...revisions, states: [chatState] });
        events.next({
          type: ServerWsMessageType.conversationReadStateChanged,
          payload: {
            change: {
              kind: 'advanced',
              chatId: testChat.id,
              lastReadMessageId: sid('230'),
              caughtUp: true,
              personalRevision: '2',
            },
          },
        });
        await expect(opening).resolves.toMatchObject({ lastReadMessageId: sid('230'), unreadCount: 0 });
        expect(store.lastReadMessageId(testChat.id)).toBe(sid('230'));
      },
    );

    it('keeps newer selected progress when an older advance response arrives last', async () => {
      const release = store.watchReadStates([{ chatId: testChat.id }]);
      TestBed.tick();
      const initial = store.getReadState(testChat.id);
      (await selectChat()).flush({ sharedRevision: '1', personalRevision: '1', states: [chatState] });
      await initial;

      const reading = store.markRead(testChat.id, sid('150'));
      const held = peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '150' });
      events.next({
        type: ServerWsMessageType.conversationReadStateChanged,
        payload: {
          change: {
            kind: 'advanced',
            chatId: testChat.id,
            lastReadMessageId: sid('230'),
            caughtUp: true,
            personalRevision: '3',
          },
        },
      });
      expect(store.lastReadMessageId(testChat.id)).toBe(sid('230'));

      held.flush({ lastReadMessageId: '190', caughtUp: true, personalRevision: '2' });
      await reading;
      expect(store.lastReadMessageId(testChat.id)).toBe(sid('230'));
      release();
      peer.expectNone('conversations.watchStates');
    });

    it.each([undefined, '155'])('does not replay pre-rewind progress (queued: %s)', async (queued) => {
      const initial = store.getReadState(testChat.id);
      (await selectChat()).flush({ sharedRevision: '1', personalRevision: '1', states: [chatState] });
      await initial;

      const rewinds = vi.fn();
      store.changes$.subscribe(({ kind, rewound, readThrough }) => {
        if (kind === ChatChangeKind.Read && rewound) rewinds(readThrough);
      });
      const reading = store.markRead(testChat.id, sid('150'));
      const held = peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '150' });
      if (queued) expect(store.markRead(testChat.id, sid(queued))).toBe(reading);
      events.next({
        type: ServerWsMessageType.conversationReadStateChanged,
        payload: {
          change: {
            kind: 'markedUnread',
            personalRevision: '3',
            state: { ...chatState, chatId: testChat.id, lastReadMessageId: sid('140'), unreadMessageCount: 1 },
          },
        },
      });

      // The rewind advanced relative to the old local baseline (100), but happened after read 150 on the server.
      held.flush({ lastReadMessageId: '150', caughtUp: true, personalRevision: '2' });
      await Promise.resolve();
      await Promise.resolve();
      peer.expectNone('chats.advanceRead');
      await reading;
      expect(rewinds).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(store.lastReadMessageId(testChat.id)).toBe(sid('140'));
      expect(store.unreadCount(testChat.id)).toBe(1);
    });

    it('uses a scoped compact advance and selectively calibrates an unselected thread without a baseline', async () => {
      const threadId = sid('400');
      const reading = store.markThreadRead(testChat.id, threadId, sid('405'));
      peer.expect('chats.advanceRead', { chatId: wireChat.id, threadId: '400', messageId: '405' }).flush({
        lastReadMessageId: '407',
        caughtUp: false,
        personalRevision: '2',
      });
      (
        await peer.expectAsync('chats.getUnreadStates', { conversations: [{ chatId: wireChat.id, threadId: '400' }] })
      ).flush({
        sharedRevision: '1',
        personalRevision: '2',
        states: [
          {
            ...chatState,
            threadId: '400',
            category: UnreadCategory.thread,
            lastReadMessageId: '407',
            unreadMessageCount: 2,
            subscribed: false,
          },
        ],
      });
      await reading;
      expect(store.lastReadMessageId(testChat.id, threadId)).toBe(sid('407'));
      expect(store.unreadCount(testChat.id, threadId)).toBe(2);
      expect(store.lastReadMessageId(testChat.id)).toBeUndefined();
      peer.expectNone('threads.markAsRead');
      peer.expectNone('threads.subscribe');
    });

    it('calibrates an ambiguous advance without assuming the requested cursor committed', async () => {
      const failed = expect(store.markRead(testChat.id, sid('150'))).rejects.toMatchObject({
        code: RpcErrorCode.Internal,
      });
      peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '150' }).error(RpcErrorCode.Internal);
      await failed;
      expect(store.lastReadMessageId(testChat.id)).toBeUndefined();

      const calibration = store.getReadState(testChat.id);
      (await selectChat()).flush({
        sharedRevision: '1',
        personalRevision: '2',
        states: [{ ...chatState, lastReadMessageId: '160', unreadMessageCount: 3 }],
      });
      await calibration;
      expect(store.lastReadMessageId(testChat.id)).toBe(sid('160'));
      expect(store.unreadCount(testChat.id)).toBe(3);
      peer.expectNone('chats.advanceRead');
      peer.expectNone('chats.getUnreadSnapshot');
    });

    it('rewinds only after the sent advance settles and ignores the unversioned rewind response', async () => {
      const initial = store.getReadState(testChat.id);
      (await selectChat()).flush({
        sharedRevision: '1',
        personalRevision: '1',
        states: [{ ...chatState, unreadMessageCount: 0, lastReadMessageId: '150' }],
      });
      await initial;

      const reading = store.markRead(testChat.id, sid('155'));
      const advance = peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '155' });
      void store.markRead(testChat.id, sid('165'));
      const rewind = store.markUnread(testChat.id);
      peer.expectNone('chats.markAsUnread');
      advance.flush({ lastReadMessageId: '155', caughtUp: true, personalRevision: '2' });
      await reading;

      const held = await peer.expectAsync('chats.markAsUnread', { chatId: wireChat.id });
      events.next({
        type: ServerWsMessageType.conversationReadStateChanged,
        payload: {
          change: {
            kind: 'advanced',
            chatId: testChat.id,
            lastReadMessageId: sid('180'),
            caughtUp: true,
            personalRevision: '4',
          },
        },
      });
      held.flush({ lastReadMessageId: '149', unreadCount: 1, unreadMentions: 1, unreadReactions: 1 });
      (await selectChat()).flush({
        sharedRevision: '1',
        personalRevision: '4',
        states: [{ ...chatState, unreadMessageCount: 0, lastReadMessageId: '180' }],
      });
      await rewind;
      expect(store.lastReadMessageId(testChat.id)).toBe(sid('180'));
      expect(store.unreadCount(testChat.id)).toBe(0);
      peer.expectNone('chats.advanceRead');
      peer.expectNone('chats.getUnreadSnapshot');
    });

    it('keeps progress on a rejected rewind and retries with an authoritative selection', async () => {
      const initial = store.getReadState(testChat.id);
      (await selectChat()).flush({
        ...revisions,
        states: [{ ...chatState, unreadMessageCount: 0, lastReadMessageId: '180' }],
      });
      await initial;
      const rejected = expect(store.markUnread(testChat.id)).rejects.toMatchObject({ code: RpcErrorCode.BadRequest });
      peer.expect('chats.markAsUnread', main).error(RpcErrorCode.BadRequest);
      await rejected;
      expect(store.lastReadMessageId(testChat.id)).toBe(sid('180'));
      peer.expectNone('chats.getUnreadStates');

      const retry = store.markUnread(testChat.id);
      peer.expect('chats.markAsUnread', main).flush({ lastReadMessageId: '175', unreadCount: 1 });
      (await selectChat()).flush({
        ...revisions,
        personalRevision: '2',
        states: [{ ...chatState, unreadMessageCount: 1, lastReadMessageId: '175' }],
      });
      await retry;
      expect(store.lastReadMessageId(testChat.id)).toBe(sid('175'));
      expect(store.unreadCount(testChat.id)).toBe(1);
    });

    it('does not apply a held advance response after the account changes', async () => {
      const reading = store.markRead(testChat.id, sid('150'));
      const held = peer.expect('chats.advanceRead', { chatId: wireChat.id, messageId: '150' });
      TestBed.inject(SessionStore).user.set({ ...testUser, uid: 8 });
      held.flush({ lastReadMessageId: '170', caughtUp: true, personalRevision: '2' });
      await reading;
      expect(store.lastReadMessageId(testChat.id)).toBeUndefined();
      peer.expectNone('chats.getUnreadStates');
    });

    it('fences old DM receipt responses and rejects duplicate cursors after privacy changes', async () => {
      const dm = { ...testChat, kind: GroupKind.dm, peer: { uid: 2, gender: 0 } };
      store.acceptChats([dm], store.snapshot());
      store.applyPeerRead({ chatId: testChat.id, readerUid: 2 });
      const stale = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
      const receipt = (lastReadMessageId: string, personalRevision: string) =>
        events.next({
          type: ServerWsMessageType.readReceiptChanged,
          payload: {
            chatId: testChat.id,
            readerUid: 2,
            peerLastReadMessageId: sid(lastReadMessageId),
            personalRevision,
          },
        });
      receipt('110', '9007199254740992');
      receipt('130', '9007199254740993');
      receipt('120', '9007199254740992');
      stale.flush({ lastReadMessageId: '105' });
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBe(sid('130'));
      peer.expectNone('chats.getReadReceipt');

      store.applyPeerRead({ chatId: testChat.id, privacyChanged: true });
      receipt('130', '9007199254740993');
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      peer.expect('chats.getReadReceipt', { chatId: wireChat.id }).flush({});
      await Promise.resolve();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
    });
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

  it('reconciles an acknowledgement without trusting its unversioned reaction count', async () => {
    const read = store.getReadState(testChat.id);
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [main] })).flush({
      ...revisions,
      states: [wireUnreadState(main, { hasUnreadReaction: true })],
    });
    await read;
    store.acceptChats([testChat], store.snapshot());
    expect(store.chat(testChat.id).unreadReactions).toBe(1);
    store.watchReadStates([{ chatId: testChat.id }]);
    TestBed.tick();
    store.applyReactionRead(testChat.id, undefined, 0);
    expect(store.chat(testChat.id).unreadReactions).toBe(1);
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [main] })).flush({
      ...revisions,
      personalRevision: '2',
      states: [wireUnreadState(main)],
    });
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
          muted: false,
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
    expect(store.threadSummary(rootId)?.lastReply).toBeUndefined();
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
      muted: false,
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

    it('shares one fresh receipt for the list and page after local privacy invalidation', async () => {
      store.acceptChats([{ ...testChat, kind: GroupKind.dm, peerLastReadMessageId: testMessage.id }], store.snapshot());
      const oldPageRead = firstValueFrom(store.getPeerRead(testChat.id));
      const old = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
      const fresh = store.receiptPrivacyChanges$.pipe(
        take(1),
        switchMap(() => store.getPeerRead(testChat.id)),
      );
      const freshPageRead = firstValueFrom(fresh);

      store.invalidateReadReceiptPrivacy();
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeUndefined();
      const replacement = peer.expect('chats.getReadReceipt', { chatId: wireChat.id });
      replacement.flush({ lastReadMessageId: null });
      expect((await freshPageRead).lastReadMessageId).toBeNull();
      old.flush({ lastReadMessageId: wireMessage.id });
      await oldPageRead;
      expect(store.chat(testChat.id).peerLastReadMessageId).toBeNull();
      peer.expectNone('chats.getReadReceipt');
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

  it('keeps thread reaction state independent from the chat scope', async () => {
    const rootId = encodeId('9007199254741999');
    const thread = {
      chatId: testChat.id,
      chatKind: testChat.kind,
      chatName: testChat.name ?? '测试群',
      threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
      replyCount: 1,
      lastReplyAt: '2026-09-05T12:00:00Z',
      muted: false,
      subscribedAt: '2026-09-05T12:00:00Z',
      archived: false,
      unreadCount: 3,
      unreadMentions: 0,
      unreadReactions: 2,
    };
    store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
    const threadScope = { ...main, threadId: decodeId(rootId) };
    const chatRead = store.getReadState(testChat.id);
    const threadRead = store.getThreadReadState(testChat.id, rootId);
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [main, threadScope] })).flush({
      ...revisions,
      states: [main, threadScope].map((scope) => wireUnreadState(scope, { hasUnreadReaction: true })),
    });
    await Promise.all([chatRead, threadRead]);
    expect(store.thread(rootId)?.unreadReactions).toBe(1);
    events.next({
      type: ServerWsMessageType.conversationReadStateChanged,
      payload: {
        change: {
          kind: 'reactionsRead',
          chatId: testChat.id,
          threadId: rootId,
          personalRevision: '2',
          hasUnreadReaction: false,
          reactionsReadAt: testMessage.createdAt,
        },
      },
    });
    expect(store.thread(rootId)?.unreadReactions).toBe(0);
    expect(store.unreadReactions(testChat.id)).toBe(1);
  });

  it('fences held details and list snapshots on root revocation, including while rewinding', async () => {
    const other = { ...testChat, id: encodeId('400'), name: 'other' };
    const oldVersion = store.snapshot();
    store.acceptChats([testChat, other], oldVersion);
    store.watchReadStates([{ chatId: testChat.id }]);
    TestBed.tick();
    await publish(true);
    const detail = store.ensureDetails(testChat.id);
    const held = peer.expect('groups.get', { chatId: wireChat.id });
    const rewind = store.markUnread(testChat.id);
    const heldRewind = peer.expect('chats.markAsUnread', { chatId: wireChat.id });
    const removed = vi.fn();
    store.changes$.subscribe((event) => {
      if (event.kind === ChatChangeKind.Removed) removed(store.isAccessible(event.chatId, event.threadId));
    });
    await publish(false);
    expect(removed).toHaveBeenCalledWith(false);
    expect(store.get(testChat.id)).toBeUndefined();
    expect(store.chat(testChat.id).lastMessage).toBeUndefined();
    expect(store.get(other.id)?.name).toBe('other');
    held.flush(response);
    heldRewind.flush({ unreadCount: 0, unreadMentions: 0, unreadReactions: 0 });
    await Promise.all([detail, rewind]);
    store.acceptChats([{ ...testChat, name: 'old' }, other], oldVersion);
    expect(store.get(testChat.id)).toBeUndefined();
    await publish(true);
    store.acceptChats([{ ...testChat, name: 'old' }], oldVersion);
    expect(store.get(testChat.id)).toBeUndefined();
    store.acceptChats([{ ...testChat, name: 'new' }], store.snapshot());
    expect(store.get(testChat.id)?.name).toBe('new');
  });

  it('isolates thread revocation, fences old lists and resets access on account switch', async () => {
    const rootId = encodeId('500');
    const otherRoot = encodeId('501');
    const thread = {
      chatId: testChat.id,
      chatKind: testChat.kind,
      chatName: testChat.name ?? 'chat',
      threadRootMessage: { ...testMessage, id: rootId, mentions: [] },
      replyCount: 1,
      lastReplyAt: testMessage.createdAt,
      muted: false,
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
    await publish(true, rootId);
    await publish(false, rootId);
    expect(store.isAccessible(testChat.id)).toBe(true);
    expect(store.isAccessible(testChat.id, rootId)).toBe(false);
    expect(store.threadSummary(rootId)).toBeUndefined();
    expect(store.threadSummary(otherRoot)).toBeDefined();
    await publish(true, rootId);
    store.acceptThreads([thread], version, subscriptionVersion);
    expect(store.threadSummary(rootId)).toBeUndefined();
    store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
    expect(store.threadSummary(rootId)).toBeDefined();
    await publish(false);
    expect(store.isAccessible(testChat.id, otherRoot)).toBe(false);
    expect(store.threadSummary(otherRoot)).toBeUndefined();
    TestBed.inject(SessionStore).user.set({ ...testUser, uid: 2 });
    expect(store.isAccessible(testChat.id, rootId)).toBe(true);
  });

  it('loads pending counts when group details first reveal an administrator', async () => {
    vi.useFakeTimers();
    TestBed.inject(JoinRequestInbox).start();
    TestBed.tick();
    vi.advanceTimersByTime(1);
    peer.expectNone('invites.pendingChats');
    const first = store.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush(response);
    await first;
    vi.advanceTimersByTime(1);
    peer.expect('invites.pendingChats').flush({ chats: [] });
    store.invalidate();
    const second = store.ensureDetails(testChat.id);
    peer.expect('groups.get', { chatId: wireChat.id }).flush(response);
    await second;
    vi.advanceTimersByTime(3000);
    peer.expectNone('invites.pendingChats');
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

  it('keeps a newer management denial while accepting speaking restrictions from pending details', async () => {
    const details = store.ensureDetails(testChat.id);
    store.acceptManagementDenial(testChat.id, store.snapshot(), GroupRole.member);
    peer.expect('groups.get', { chatId: wireChat.id }).flush({
      ...response,
      myRole: GroupRole.admin,
      speakingMode: SpeakingMode.readOnly,
    });
    await details;
    expect(store.get(testChat.id)?.myRole).toBe(GroupRole.member);
    expect(store.speakingMode(testChat.id)).toBe(SpeakingMode.readOnly);
    await store.ensureDetails(testChat.id);
    peer.expectNone('groups.get');
    peer.expectNone('invites.pendingChats');
  });

  it.each([RpcErrorCode.Forbidden, RpcErrorCode.NotFound, RpcErrorCode.Unavailable])(
    'clears cached management only on confirmed access loss and accepts a later authorized read (%i)',
    async (code) => {
      const managed = TestBed.inject(ManagedGroups);
      const initial = store.ensureDetails(testChat.id);
      peer.expect('groups.get', { chatId: wireChat.id }).flush(response);
      await initial;
      expect(managed.has(testChat.id)).toBe(true);
      store.invalidate();
      const refresh = store.ensureDetails(testChat.id);
      peer.expect('groups.get', { chatId: wireChat.id }).error(code);
      await expect(refresh).rejects.toMatchObject({ code });
      const transient = code === RpcErrorCode.Unavailable;
      expect(store.get(testChat.id)?.myRole).toBe(transient ? GroupRole.admin : undefined);
      expect(managed.has(testChat.id)).toBe(transient);
      const retry = store.ensureDetails(testChat.id);
      peer.expect('groups.get', { chatId: wireChat.id }).flush(response);
      await retry;
      expect(store.get(testChat.id)?.myRole).toBe(GroupRole.admin);
      expect(managed.has(testChat.id)).toBe(true);
    },
  );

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
    const loading = store.getThreadReadState(testChat.id, testChat.id);
    const scope = { ...main, threadId: wireChat.id };
    (await peer.expectAsync('chats.getUnreadStates', { conversations: [scope] })).flush({
      ...revisions,
      states: [wireUnreadState(scope, { lastReadMessageId: wireMessage.id })],
    });
    expect(await loading).toMatchObject({ lastReadMessageId: testMessage.id, unreadCount: 0 });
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
    TestBed.inject(SessionStore).user.set(testUser);
    TestBed.tick();
    const mutedUntil = '2026-09-08T10:00:02Z';
    store.acceptChats([{ ...testChat, mutedUntil }], store.snapshot());
    const read = store.getReadState(testChat.id);
    await Promise.resolve();
    const scope = { chatId: wireChat.id };
    peer.expect('chats.getUnreadStates', { conversations: [scope] }).flush({
      sharedRevision: '1',
      personalRevision: '1',
      states: [wireUnreadState(scope, { muted: true, mutedUntil, muteOverride: false, unreadMessageCount: 2 })],
    });
    await read;
    TestBed.tick();
    expect(store.isMuted(testChat.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(2001);
    TestBed.tick();
    expect(store.isMuted(testChat.id)).toBe(false);
    expect(store.chat(testChat.id).unreadCount).toBe(testChat.unreadCount);
    peer.expectNone('messages.list');
  });
});
