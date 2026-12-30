import { SessionStore } from '../session/session-store';
import { TestBed } from '@angular/core/testing';
import {
  GroupKind,
  LinkPreviewStatus,
  MembershipMessageVisibility,
  MessageType,
  ServerWsMessageType,
  SystemMessageKind,
  type ThreadListItem,
} from '../../generated/models';
import { ChatChangeKind, ChatStore } from '../chats/chat-store';
import { ChatListStore } from '../chats/chat-list-store';
import { Connection, ResyncReason } from '../api/connection';
import { Subject } from 'rxjs';
import { RpcErrorCode } from '../api/rpc-error';
import { RpcTransport } from '../api/rpc-transport';
import { RpcTestPeer, provideRpcTesting, type RpcTestRequest } from '../api/rpc-testing';
import { decodeId, encodeId, type SnowflakeID } from '../api/snowflake-id';
import { mockRealtime, testUser, testChat, testMessage, wireChat, wireMessage, wireUnreadState } from '../api/testing';
import { MessageActions } from '../messages/message-actions';
import { isVisibleMessage } from '../messages/message-visibility';
import { ConversationError, ConversationStore, LoadResult, PageDirection } from './conversation-store';
import { RecentConversationWindows } from './recent-conversation-windows';

const message = (id: string) => ({ ...testMessage, id: encodeId(id) });
const wire = (id: string) => ({ ...wireMessage, id });

describe('ConversationStore', () => {
  let timeline: ConversationStore;
  let peer: RpcTestPeer;
  let resync: Subject<ResyncReason>;
  const messages = (params: Record<string, unknown> = {}) =>
    peer.expect('messages.list', { chatId: decodeId(testChat.id), max: 50, ...params });
  beforeEach(() => {
    resync = new Subject<ResyncReason>();
    TestBed.configureTestingModule({
      providers: [
        ConversationStore,
        { provide: Connection, useValue: mockRealtime({ resync$: resync }) },
        provideRpcTesting(),
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    timeline = TestBed.inject(ConversationStore);
    timeline.reset(testChat.id);
  });
  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });
  it('replays preview updates and bulk tombstones onto a delayed history page', async () => {
    const pending = {
      linkPreviews: [
        { url: 'https://example.com/', status: LinkPreviewStatus.pending, expiresAt: '2099-01-01T00:00:00Z' },
      ],
    };
    const ready = {
      linkPreviews: [{ url: 'https://example.com/', status: LinkPreviewStatus.ready, title: 'Example' }],
    };
    const opening = timeline.open();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')], olderCursor: '100' });
    await opening;
    const loading = timeline.load(PageDirection.Older);
    const held = messages({ before: '100' });
    timeline.update({ ...message('50'), metadata: pending });
    timeline.update({ ...message('50'), metadata: ready });
    timeline.delete(encodeId('60'));
    held.flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wire('50'), metadata: pending },
        { ...wire('60'), metadata: ready, forwardedThreadReplyCount: 12 },
      ],
    });
    await loading;
    expect(timeline.items().find((item) => item.id === encodeId('50'))?.metadata).toEqual(ready);
    const deleted = timeline.items().find((item) => item.id === encodeId('60'));
    expect(deleted?.isDeleted).toBe(true);
    expect(deleted?.metadata).toBeUndefined();
    expect(deleted?.forwardedThreadReplyCount).toBeUndefined();
  });

  it('replaces the overlap and keeps both uncovered edges while recentering', async () => {
    const opening = timeline.open(encodeId('30'));
    messages({ around: '30' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: ['20', '35', '40'].map(wire),
      olderCursor: '20',
      newerCursor: '40',
    });
    await opening;
    const rendered = {
      ...timeline.page()!,
      messages: ['10', '20', '30', '40', '50'].map(message),
      olderCursor: encodeId('10'),
      newerCursor: encodeId('50'),
    };
    expect(timeline.retainUncoveredViewport(rendered, { messageId: encodeId('50') })).toBe(true);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10', '20', '35', '40', '50']);
    expect(timeline.provisional()).toBe(true);
  });

  it('disables a cached forwarded reply jump when its original is recalled', () => {
    TestBed.inject(SessionStore).user.set(testUser);
    TestBed.inject(ChatStore).remember([testChat]);
    const recent = TestBed.inject(RecentConversationWindows);
    const scope = { chatId: testChat.id };
    const original = { ...message('100'), mentions: [] };
    const forward = {
      ...message('200'),
      canJumpToOriginalReply: true,
      forwardedFrom: {
        originalMessageId: encodeId('150'),
        originalChatId: scope.chatId,
        originalReplyTo: original,
        sender: original.sender,
      },
    };
    recent.keep(scope, {
      range: {
        chatSettings: { showMembershipMessages: true, showUnreadMessageCount: true },
        membershipMessagePolicy: testChat.membershipMessagePolicy,
        messages: [forward],
      },
      atBottom: true,
      hideMembershipMessages: false,
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: scope.chatId, messageIds: [original.id] },
    });
    const cached = recent.take(scope, false)!.range.messages[0];
    expect(cached.canJumpToOriginalReply).toBeUndefined();
    expect(cached.forwardedFrom?.originalReplyTo?.message).toBe(original.message);
  });

  it.each([
    { current: undefined, removed: undefined, clears: true },
    { current: '90', removed: undefined, clears: true },
    { current: '90', removed: '90', clears: true },
    { current: '90', removed: '91', clears: false },
    { current: undefined, removed: '90', clears: false },
  ])('invalidates only the revoked conversation scope ($current, $removed)', async ({ current, removed, clears }) => {
    TestBed.inject(SessionStore).user.set(testUser);
    const chats = TestBed.inject(ChatStore);
    const threadId = current ? encodeId(current) : undefined;
    timeline.reset(testChat.id, threadId);
    const params = current ? { threadId: current } : {};
    const opening = timeline.open();
    messages(params).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    const loading = timeline.load(PageDirection.Older);
    const held = messages({ ...params, before: '100' });
    const state = {
      chatId: testChat.id,
      threadId: removed ? encodeId(removed) : undefined,
      accessible: false,
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    };
    chats['acceptReadStates']([state]);
    expect(timeline.items().map(({ id }) => id)).toEqual(clears ? [] : [encodeId('100')]);
    expect(timeline.error()).toBe(clears ? ConversationError.Open : undefined);
    held.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('50')] });
    await loading;
    expect(timeline.items().map(({ id }) => id)).toEqual((clears ? [] : ['50', '100']).map(encodeId));
    if (clears) {
      chats['acceptReadStates']([{ ...state, accessible: true }]);
      const retry = timeline.open();
      messages(params).flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('110')] });
      expect(await retry).toBe(LoadResult.Success);
      expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('110')]);
    }
  });
  it('does not restore an opening response after revocation and permits a fresh retry after access returns', async () => {
    TestBed.inject(SessionStore).user.set(testUser);
    const chats = TestBed.inject(ChatStore);
    const opening = timeline.open();
    const held = messages();
    const state = {
      chatId: testChat.id,
      accessible: false,
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
    };
    chats['acceptReadStates']([state]);
    held.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    expect(await opening).toBe(LoadResult.Cancelled);
    expect(timeline.items()).toEqual([]);
    expect(timeline.error()).toBe(ConversationError.Open);

    const blockedRetry = timeline.open();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('101')] });
    expect(await blockedRetry).toBe(LoadResult.Failed);
    expect(timeline.items()).toEqual([]);
    expect(timeline.error()).toBe(ConversationError.Open);

    chats['acceptReadStates']([{ ...state, accessible: true }]);
    const retry = timeline.open();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('102')] });
    expect(await retry).toBe(LoadResult.Success);
    expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('102')]);
  });

  it.each(
    [
      { change: 'permission revoked', beforeShow: false, afterShow: false, beforeView: true, afterView: false },
      { change: 'permission restored', beforeShow: false, afterShow: false, beforeView: false, afterView: true },
      { change: 'preference disabled', beforeShow: true, afterShow: false, beforeView: false, afterView: false },
      { change: 'preference enabled', beforeShow: false, afterShow: true, beforeView: false, afterView: false },
    ].flatMap((scenario) => [false, true].map((knownBeforeRequest) => ({ ...scenario, knownBeforeRequest }))),
  )(
    'continues history and reconnects with unchanged filtering ($change, known before request: $knownBeforeRequest)',
    async ({ beforeShow, afterShow, beforeView, afterView, knownBeforeRequest }) => {
      const session = TestBed.inject(SessionStore);
      session.user.set({ ...testUser, showMembershipMessages: beforeShow });
      const chats = TestBed.inject(ChatStore);
      const policy = (canView: boolean) => ({ visibility: MembershipMessageVisibility.admins, canView });
      chats.remember([{ ...testChat, membershipMessagePolicy: policy(beforeView) }]);
      const opening = timeline.open(undefined, false, true);
      messages().flush({
        chatSettings: { showMembershipMessages: beforeShow },
        membershipMessagePolicy: policy(beforeView),
        messages: [wire('100')],
        olderCursor: '100',
      });
      await opening;

      const settings = { showMembershipMessages: afterShow, showUnreadMessageCount: false };
      const updatedPolicy = policy(afterView);
      if (knownBeforeRequest) {
        session.acceptChatSettings(settings, testUser.uid);
        chats.acceptMembershipPolicy(testChat.id, updatedPolicy);
      }
      for (const [before, id, olderCursor] of [
        ['100', '50', '50'],
        ['50', '25', undefined],
      ] as const) {
        const loading = timeline.load(PageDirection.Older);
        messages({ before: before }).flush({
          chatSettings: settings,
          membershipMessagePolicy: updatedPolicy,
          messages: [wire(id)],
          olderCursor,
        });
        await loading;
        expect(timeline.page()?.olderCursor).toBe(olderCursor ? encodeId(olderCursor) : undefined);
        expect(timeline.page()?.chatSettings).toEqual(settings);
        expect(timeline.page()?.membershipMessagePolicy).toEqual(updatedPolicy);
      }

      const reconnecting = timeline.reconnect();
      messages({ after: '100' }).flush({
        chatSettings: settings,
        membershipMessagePolicy: updatedPolicy,
        messages: [wire('150')],
      });
      await reconnecting;
      timeline.receive(message('200'));
      expect(timeline.items().map(({ id }) => id)).toEqual(['25', '50', '100', '150', '200'].map(encodeId));
      expect(timeline.atLatest()).toBe(true);
      expect(timeline.error()).toBeUndefined();
      expect(session.user()?.showMembershipMessages).toBe(afterShow);
    },
  );

  it('keeps a pending history page when another group changes its policy', async () => {
    TestBed.inject(SessionStore).user.set(testUser);
    const chats = TestBed.inject(ChatStore);
    const other = { ...testChat, id: encodeId('90') };
    chats.remember([testChat, other]);
    const opening = timeline.open();
    const request = messages();
    await chats.refreshMembershipPolicy(other.id);
    request.flush({
      chatSettings: { showMembershipMessages: true },
      membershipMessagePolicy: testChat.membershipMessagePolicy,
      messages: [wire('100')],
    });
    expect(await opening).toBe(LoadResult.Success);
    expect(timeline.items().map((message) => message.id)).toEqual([encodeId('100')]);
  });

  it('discards an in-flight page authorized before a group restriction and retries using the current policy', async () => {
    TestBed.inject(SessionStore).user.set(testUser);
    const chats = TestBed.inject(ChatStore);
    chats.remember([testChat]);
    const opening = timeline.open();
    const request = messages();
    const policy = { visibility: MembershipMessageVisibility.nobody, canView: false };
    const refreshing = chats.refreshMembershipPolicy(testChat.id);
    await Promise.resolve();
    peer
      .expect('groups.get', { chatId: decodeId(testChat.id) })
      .flush({ ...wireChat, membershipMessagePolicy: policy });
    await refreshing;
    request.flush({
      chatSettings: { showMembershipMessages: true },
      membershipMessagePolicy: testChat.membershipMessagePolicy,
      messages: [{ ...wire('100'), messageType: MessageType.system, systemKind: SystemMessageKind.member_joined }],
    });
    await Promise.resolve();
    await Promise.resolve();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      membershipMessagePolicy: policy,
      messages: [wire('90')],
    });
    expect(await opening).toBe(LoadResult.Success);
    expect(timeline.hideMembershipMessages).toBe(true);
    expect(timeline.items().map((message) => message.id)).toEqual([encodeId('90')]);
  });

  const unfilteredScopes = [
    { scope: 'DM', kind: GroupKind.dm, threadId: undefined },
    { scope: 'thread', kind: GroupKind.group, threadId: encodeId('90') },
  ].flatMap((scope) => [true, false].map((savedLocally) => ({ ...scope, savedLocally })));

  it.each(unfilteredScopes)(
    'continues $scope history after membership settings change (saved locally: $savedLocally)',
    async ({ kind, threadId, savedLocally }) => {
      const session = TestBed.inject(SessionStore);
      session.user.set(testUser);
      TestBed.inject(ChatStore).remember([{ ...testChat, kind }]);
      timeline.reset(testChat.id, threadId);
      const threadParams = threadId ? { threadId: decodeId(threadId) } : {};
      const opening = timeline.open();
      messages(threadParams).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [wire('100')],
        olderCursor: '100',
      });
      await opening;
      const settings = { showMembershipMessages: false, showUnreadMessageCount: false };
      if (savedLocally) session.acceptChatSettings(settings, testUser.uid);
      const loading = timeline.load(PageDirection.Older);
      messages({ ...threadParams, before: '100' }).flush({
        chatSettings: settings,
        messages: [wire('50')],
      });
      await loading;
      expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('50'), encodeId('100')]);
      expect(timeline.page()?.olderCursor).toBeUndefined();
      expect(timeline.page()?.chatSettings).toEqual(settings);
      expect(timeline.error()).toBeUndefined();
      expect(session.user()?.showMembershipMessages).toBe(false);
    },
  );

  it.each(unfilteredScopes)(
    'resumes $scope live delivery after reconnect with changed membership settings (saved locally: $savedLocally)',
    async ({ kind, threadId, savedLocally }) => {
      const session = TestBed.inject(SessionStore);
      session.user.set(testUser);
      TestBed.inject(ChatStore).remember([{ ...testChat, kind }]);
      timeline.reset(testChat.id, threadId);
      const threadParams = threadId ? { threadId: decodeId(threadId) } : {};
      const opening = timeline.open();
      messages(threadParams).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [wire('100')],
      });
      await opening;
      const settings = { showMembershipMessages: false, showUnreadMessageCount: false };
      if (savedLocally) session.acceptChatSettings(settings, testUser.uid);
      const reconnecting = timeline.reconnect();
      messages({ ...threadParams, after: '100' }).flush({
        chatSettings: settings,
        messages: [],
      });
      await reconnecting;
      expect(timeline.atLatest()).toBe(true);
      expect(timeline.error()).toBeUndefined();
      timeline.receive({ ...message('101'), replyRootId: threadId });
      expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('100'), encodeId('101')]);
      expect(session.user()?.showMembershipMessages).toBe(false);
    },
  );

  it('retries the first page with settings discovered from another device', async () => {
    const session = TestBed.inject(SessionStore);
    session.user.set(testUser);
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: false },
      messages: [wire('99')],
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(timeline.items()).toHaveLength(0);
    messages().flush({
      chatSettings: { showMembershipMessages: false },
      messages: [wire('100')],
    });
    expect(await opening).toBe(LoadResult.Success);
    expect(timeline.hideMembershipMessages).toBe(true);
    expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('100')]);
  });

  it('rejects a continuation using a different preference without clearing the loaded range', async () => {
    const session = TestBed.inject(SessionStore);
    session.user.set(testUser);
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    const loading = timeline.load(PageDirection.Older);
    messages({ before: '100' }).flush({
      chatSettings: { showMembershipMessages: false },
      messages: [wire('50')],
    });
    await loading;
    expect(session.user()?.showMembershipMessages).toBe(false);
    expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('100')]);
  });

  it('reconnects from the last loaded message and completes an empty filtered continuation', async () => {
    const opening = timeline.open(undefined, false, true);
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    const older = timeline.load(PageDirection.Older);
    messages({ before: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('50')],
    });
    await older;
    const reconnecting = timeline.reconnect();
    messages({ after: '100' }).flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await reconnecting;
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.items().map((message) => message.id)).toEqual([encodeId('50'), encodeId('100')]);
    peer.verify();
  });

  it('drops the old live boundary when a membership event becomes hidden', async () => {
    const opening = timeline.open();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    await opening;
    timeline.receive({
      ...message('200'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
    });
    const hiding = timeline.open(undefined, false, true);
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    await hiding;
    expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('100')]);
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.page()?.newerCursor).toBeUndefined();
    peer.verify();
  });

  it('does not create a forward gap for hidden live events while the latest page is loading', async () => {
    const session = TestBed.inject(SessionStore);
    session.user.set({ ...testUser, showMembershipMessages: false });
    const opening = timeline.open(undefined, false, true);
    timeline.receive({
      ...message('200'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
    });
    messages().flush({
      chatSettings: { showMembershipMessages: false },
      messages: [wire('100')],
    });
    await opening;
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.page()?.newerCursor).toBeUndefined();
    expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('100')]);
    peer.verify();
  });

  it('retains a confirmed empty filtered range while reconnecting and completes without a synthetic cursor', async () => {
    const opening = timeline.open(undefined, false, true);
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await opening;
    const previous = timeline.page();
    const reconnecting = timeline.reconnect();
    expect(timeline.page()).toBe(previous);
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await reconnecting;
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.page()?.newerCursor).toBeUndefined();
    peer.verify();
  });

  it('replaces a filtered range when showing membership messages and cancels obsolete filter responses', async () => {
    const first = timeline.open(undefined, false, true);
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
    });
    await first;
    const showing = timeline.open(undefined, false, false);
    const obsolete = messages();
    expect(timeline.items()).toHaveLength(1);
    const hiding = timeline.open(undefined, false, true);
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
    });
    obsolete.flush({ chatSettings: { showMembershipMessages: false }, messages: [wire('100')] });
    expect(timeline.items()).toEqual([message('100')]);
    expect(await showing).toBe(LoadResult.Cancelled);
    await hiding;
    expect(timeline.items()).toEqual([message('100')]);
    const restored = timeline.open(undefined, false, false);
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        wire('100'),
        {
          ...wire('260'),
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_left,
          message: 'left the chat',
        },
      ],
    });
    await restored;
    expect(timeline.items()).toHaveLength(2);
  });

  it.each([
    { scope: 'latest', show: true, around: undefined, empty: false },
    { scope: 'filtered latest', show: false, around: undefined, empty: false },
    { scope: 'exact link', show: true, around: encodeId('100'), empty: false },
    { scope: 'empty range', show: true, around: undefined, empty: true },
  ])('recovers arrivals when switching back during a preference refresh ($scope)', async ({ show, around, empty }) => {
    const session = TestBed.inject(SessionStore);
    session.user.set({ ...testUser, showMembershipMessages: show });
    const opening = timeline.open(undefined, false, !show);
    messages().flush({
      chatSettings: { showMembershipMessages: show },
      messages: empty ? [] : [wire('100')],
    });
    await opening;
    const previous = timeline.page();
    session.acceptChatSettings({ showMembershipMessages: !show, showUnreadMessageCount: false }, testUser.uid);
    const switching = timeline.open(undefined, false, show);
    const obsolete = messages();
    timeline.receive(message('101'));
    const membership = {
      ...wire('102'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.member_joined,
    };
    timeline.receive({ ...membership, id: encodeId('102'), chatId: testChat.id });
    session.acceptChatSettings({ showMembershipMessages: show, showUnreadMessageCount: false }, testUser.uid);
    const restoring = timeline.open(around, around != null, !show);
    expect(timeline.page()).toBe(previous);
    expect(timeline.loading()).toBe(true);
    const expected = [...(empty ? [] : [wire('100')]), wire('101'), ...(show ? [membership] : [])];
    const expectedIds = expected.map(({ id }) => encodeId(id));
    messages(around ? { around: '100' } : {}).flush({
      chatSettings: { showMembershipMessages: show },
      messages: expected,
    });
    obsolete.flush({ chatSettings: { showMembershipMessages: !show }, messages: [wire('100')] });
    expect(timeline.page()).toBe(previous);
    expect(await switching).toBe(LoadResult.Cancelled);
    expect(await restoring).toBe(LoadResult.Success);
    expect(timeline.items().map(({ id }) => id)).toEqual(expectedIds);
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.page()?.newerCursor).toBeUndefined();
    timeline.receive(message('103'));
    expect(timeline.items().at(-1)?.id).toBe(encodeId('103'));
    peer.verify();
  });

  it('retries a failed read after switching back without treating the retained range as current', async () => {
    const session = TestBed.inject(SessionStore);
    session.user.set(testUser);
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
    });
    await opening;
    const previous = timeline.page();
    session.acceptChatSettings({ showMembershipMessages: false, showUnreadMessageCount: false }, testUser.uid);
    const hiding = timeline.open(undefined, false, true);
    const obsolete = messages();
    timeline.receive(message('101'));
    session.acceptChatSettings({ showMembershipMessages: true, showUnreadMessageCount: false }, testUser.uid);
    const restoring = timeline.open(undefined, false, false);
    obsolete.flush({ chatSettings: { showMembershipMessages: false }, messages: [wire('100'), wire('101')] });
    expect(timeline.page()).toBe(previous);
    messages().error(RpcErrorCode.Unavailable, 'Unavailable');
    expect(await hiding).toBe(LoadResult.Cancelled);
    expect(await restoring).toBe(LoadResult.Failed);
    expect(timeline.error()).toBe(ConversationError.Open);
    expect(timeline.page()).toBe(previous);
    const retrying = timeline.open();
    expect(timeline.page()).toBe(previous);
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), wire('101')],
    });
    expect(await retrying).toBe(LoadResult.Success);
    expect(timeline.error()).toBeUndefined();
    expect(timeline.items().map(({ id }) => id)).toEqual([encodeId('100'), encodeId('101')]);
    expect(timeline.atLatest()).toBe(true);
  });

  it('does not mistake an explicitly returned hidden target for a missing message', async () => {
    const opening = timeline.open(encodeId('260'), true, true);
    messages({ around: '260' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        wire('100'),
        {
          ...wire('260'),
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_joined,
          message: 'joined the chat',
        },
      ],
    });
    expect(await opening).toBe(LoadResult.Success);
    expect(timeline.error()).toBeUndefined();
  });

  it('skips membership notices and keeps the join time above an older ordinary message on recall', async () => {
    const store = TestBed.inject(ChatStore);
    const session = TestBed.inject(SessionStore);
    session.user.set({ ...testUser, showMembershipMessages: true });
    const latest = message('100');
    const joinedAt = '2026-09-05T11:00:00Z';
    store.acceptChats(
      [{ ...testChat, joinedAt, lastMessage: { ...latest, mentions: [] }, lastMessageAt: latest.createdAt }],
      store.snapshot(),
    );
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wire('98'), createdAt: '2026-09-04T11:00:00Z' },
        {
          ...wire('99'),
          messageType: MessageType.system,
          systemKind: SystemMessageKind.member_joined,
          createdAt: '2026-09-05T11:01:00Z',
        },
        wire('100'),
      ],
    });
    await opening;
    session.acceptChatSettings({ showMembershipMessages: false, showUnreadMessageCount: false }, testUser.uid);
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...latest, isDeleted: true },
    });
    expect(store.chat(testChat.id)).toMatchObject({ lastMessage: { id: encodeId('98') }, lastMessageAt: joinedAt });
  });

  it('restores a recalled latest summary from the loaded range before any list response', async () => {
    const store = TestBed.inject(ChatStore);
    const previous = { ...message('99'), createdAt: '2026-09-04T12:00:00Z', message: 'previous' };
    const latest = message('100');
    store.acceptChats(
      [{ ...testChat, lastMessage: { ...latest, mentions: [] }, lastMessageAt: latest.createdAt }],
      store.snapshot(),
    );
    const staleVersion = store.snapshot();
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wire('99'), createdAt: previous.createdAt, message: 'previous' },
        wire('100'),
        { ...wire('101'), messageType: MessageType.system, systemKind: SystemMessageKind.group_speaking_mode_changed },
      ],
      olderCursor: '99',
    });
    await opening;
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...latest, isDeleted: true },
    });
    expect(store.chat(testChat.id).lastMessage?.id).toBe(previous.id);
    expect(store.chat(testChat.id).lastMessageAt).toBe(previous.createdAt);
    store.acceptChats(
      [{ ...testChat, lastMessage: { ...latest, mentions: [] }, lastMessageAt: latest.createdAt }],
      staleVersion,
    );
    expect(store.chat(testChat.id).lastMessage?.id).toBe(previous.id);
    peer.verify();
  });

  for (const edge of ['complete', 'older', 'newer', 'unknown'] as const) {
    it(`does not guess the predecessor beyond a ${edge} range`, async () => {
      const store = TestBed.inject(ChatStore);
      const latest = message(edge === 'unknown' ? '101' : '100');
      store.acceptChats(
        [{ ...testChat, lastMessage: { ...latest, mentions: [] }, lastMessageAt: latest.createdAt }],
        store.snapshot(),
      );
      const opening = timeline.open();
      messages().flush({
        chatSettings: { showMembershipMessages: true },
        messages: [wire('100')],
        olderCursor: edge === 'older' ? '100' : undefined,
        newerCursor: edge === 'newer' ? '100' : undefined,
      });
      await opening;
      TestBed.inject(Connection).acceptChange({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...latest, isDeleted: true },
      });
      if (edge === 'complete') {
        expect(store.chat(testChat.id).lastMessage).toBeUndefined();
        expect(store.chat(testChat.id).lastMessageAt).toBeUndefined();
      } else {
        expect(store.chat(testChat.id).lastMessage?.id).toBe(latest.id);
        expect(store.chat(testChat.id).lastMessageAt).toBe(latest.createdAt);
      }
      peer.verify();
    });
  }

  it('skips every recalled tail message in a bulk event without overwriting a newer summary', async () => {
    const store = TestBed.inject(ChatStore);
    const latest = message('101');
    store.acceptChats(
      [{ ...testChat, lastMessage: { ...latest, mentions: [] }, lastMessageAt: latest.createdAt }],
      store.snapshot(),
    );
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('99'), wire('100'), wire('101')],
    });
    await opening;
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: {
        chatId: testChat.id,
        messageIds: [encodeId('100'), encodeId('101')],
      },
    });
    expect(store.chat(testChat.id).lastMessage?.id).toBe(encodeId('99'));
    TestBed.inject(Connection).accept(message('102'));
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...latest, isDeleted: true },
    });
    expect(store.chat(testChat.id).lastMessage?.id).toBe(encodeId('102'));
  });

  for (const edge of ['previous', 'empty', 'older', 'newer', 'unknown', 'bulk', 'root'] as const) {
    it(`restores a recalled thread preview from a ${edge} range without a list response`, async () => {
      const store = TestBed.inject(ChatStore);
      const rootId = encodeId('90');
      const previous = { ...message('99'), replyRootId: rootId, createdAt: '2026-09-04T12:00:00Z' };
      const latest = { ...message(edge === 'unknown' ? '101' : '100'), replyRootId: rootId };
      const thread: ThreadListItem = {
        archived: false,
        chatId: testChat.id,
        chatKind: testChat.kind,
        chatName: 'Test',
        threadRootMessage: { ...message('90'), mentions: [] },
        lastReply: { ...latest, mentions: [] },
        lastReplyAt: latest.createdAt,
        replyCount: 2,
        unreadCount: 0,
        unreadMentions: 0,
        unreadReactions: 0,
        muted: false,
        subscribedAt: previous.createdAt,
      };
      store.acceptThreads([thread], store.snapshot(), store.subscriptionSnapshot());
      const staleVersion = store.snapshot();
      timeline.reset(testChat.id, rootId);
      const opening = timeline.open();
      messages({ threadId: '90' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [
          { ...wire('90'), threadInfo: { replyCount: 2 } },
          ...(['previous', 'bulk', 'root'].includes(edge)
            ? [{ ...wire('99'), replyRootId: '90', createdAt: previous.createdAt }]
            : []),
          { ...wire('100'), replyRootId: '90' },
          ...(edge === 'previous'
            ? [
                {
                  ...wire('101'),
                  replyRootId: '90',
                  messageType: MessageType.system,
                  systemKind: SystemMessageKind.thread_message_pinned,
                },
              ]
            : []),
        ],
        olderCursor: edge === 'older' ? '90' : undefined,
        newerCursor: edge === 'newer' ? '100' : undefined,
      });
      await opening;
      const connection = TestBed.inject(Connection);
      if (edge === 'bulk')
        connection.acceptChange({
          type: ServerWsMessageType.messagesBulkDeleted,
          payload: { chatId: testChat.id, messageIds: [previous.id, latest.id] },
        });
      else
        connection.acceptChange({
          type: ServerWsMessageType.messageDeleted,
          payload: { ...(edge === 'root' ? message('90') : latest), isDeleted: true },
        });
      const assertSummary = () => {
        if (edge === 'empty' || edge === 'bulk') {
          expect(store.thread(rootId)).toBeUndefined();
          expect(timeline.items().find((m) => m.id === rootId)?.threadInfo).toBeUndefined();
        } else {
          expect(store.thread(rootId)?.lastReply?.id).toBe(edge === 'previous' ? previous.id : latest.id);
          expect(store.thread(rootId)?.lastReplyAt).toBe(edge === 'previous' ? previous.createdAt : latest.createdAt);
        }
      };
      assertSummary();
      store.acceptThreads([thread], staleVersion, store.subscriptionSnapshot());
      assertSummary();
      if (edge === 'empty' || edge === 'previous') {
        const next = { ...message('102'), replyRootId: rootId };
        connection.accept(next);
        connection.acceptChange({ type: ServerWsMessageType.messageDeleted, payload: { ...latest, isDeleted: true } });
        expect(store.thread(rootId)?.lastReply?.id).toBe(next.id);
      }
      peer.verify();
    });
  }

  it('stores only the message range and current paging edges from RPC responses', async () => {
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
      newerCursor: null,
      nextCursor: '80',
      prevCursor: '120',
    });
    await opening;
    expect(timeline.page()).toEqual({
      chatSettings: { showMembershipMessages: true },
      messages: [message('100')],
      olderCursor: encodeId('100'),
      newerCursor: null,
    });
    const older = timeline.load(PageDirection.Older);
    messages({ before: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('99')],
      olderCursor: null,
      nextCursor: '1',
      prevCursor: '200',
    });
    await older;
    expect(timeline.page()).toEqual({
      chatSettings: { showMembershipMessages: true },
      messages: [message('99'), message('100')],
      olderCursor: null,
      newerCursor: null,
    });
  });

  it('buffers one fetched page until insertion is safe and preserves live arrivals', async () => {
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    let release!: () => void;
    const idle = new Promise<void>((resolve) => {
      release = resolve;
    });
    const older = timeline.load(PageDirection.Older, () => idle);
    messages({ before: '100' }).flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('99')] });
    await Promise.resolve();
    expect(timeline.items()).toEqual([message('100')]);
    expect(timeline.canLoad(PageDirection.Older)).toBe(false);
    timeline.receive(message('101'));
    release();
    await older;
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('99'), encodeId('100'), encodeId('101')]);
  });

  it('discards a buffered page after navigation', async () => {
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    let release!: () => void;
    const idle = new Promise<void>((resolve) => {
      release = resolve;
    });
    const older = timeline.load(PageDirection.Older, () => idle);
    messages({ before: '100' }).flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('99')] });
    await Promise.resolve();
    timeline.reset();
    release();
    expect(await older).toBe(LoadResult.Cancelled);
    expect(timeline.items()).toEqual([]);
  });

  it('cancels an in-flight RPC request and releases the range when its owner is destroyed', async () => {
    const opening = timeline.open();
    const request = messages();
    TestBed.resetTestingModule();
    request.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    expect(timeline.items()).toEqual([]);
    expect(await opening).toBe(LoadResult.Cancelled);
    expect(timeline.items()).toEqual([]);
    expect(timeline.error()).toBeUndefined();
  });

  it('cancels pagination without discarding the parent range and can catch up on return', async () => {
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    const page = timeline.page();
    const loading = timeline.load(PageDirection.Older);
    const request = messages({ before: '100' });
    timeline.cancelLoading();
    request.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('99')] });
    expect(timeline.page()).toBe(page);
    await loading;
    expect(timeline.page()).toBe(page);
    expect(timeline.paging()).toBe(false);
    expect(timeline.error()).toBeUndefined();
    const reconnecting = timeline.reconnect();
    messages({ after: '100' }).flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('101')] });
    await reconnecting;
    expect(timeline.items().map((message) => message.id)).toEqual([encodeId('100'), encodeId('101')]);
  });

  it('jumps directly to a distant message and keeps both paging edges independent', async () => {
    expect(timeline.atLatest()).toBe(false);
    expect(timeline.canLoad(PageDirection.Older)).toBe(false);
    const opening = timeline.open(encodeId('100'), true);
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), wire('101')],
      olderCursor: '100',
      newerCursor: '101',
    });
    await opening;
    expect(timeline.atLatest()).toBe(false);
    expect(timeline.canLoad(PageDirection.Older)).toBe(true);
    expect(timeline.canLoad(PageDirection.Newer)).toBe(true);
    const older = timeline.load(PageDirection.Older);
    expect(timeline.canLoad(PageDirection.Older)).toBe(false);
    expect(timeline.canLoad(PageDirection.Newer)).toBe(false);
    messages({ before: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('99')],
      olderCursor: null,
      newerCursor: null,
    });
    await older;
    expect(timeline.page()?.newerCursor).toBe(encodeId('101'));
    const newer = timeline.load(PageDirection.Newer);
    messages({ after: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('102')],
      newerCursor: null,
      olderCursor: '1',
    });
    expect(await newer).toBe(LoadResult.Success);
    expect(timeline.items().map((item) => item.id)).toEqual([
      encodeId('99'),
      encodeId('100'),
      encodeId('101'),
      encodeId('102'),
    ]);
    expect(timeline.page()?.olderCursor).toBeNull();
    expect(timeline.page()?.newerCursor).toBeNull();
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.canLoad(PageDirection.Older)).toBe(false);
    expect(timeline.canLoad(PageDirection.Newer)).toBe(false);
  });

  it('preserves the current range if around only returns a deleted target’s neighbours', async () => {
    const initial = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
    });
    await initial;
    const jump = timeline.open(encodeId('100'), true);
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('99'), wire('101')],
    });
    expect(await jump).toBe(LoadResult.Missing);
    expect(timeline.items()).toEqual([testMessage]);
    expect(timeline.error()).toBe(ConversationError.Missing);
  });

  it('does not stitch live messages onto a historical range or fetch the entire gap on reconnect', async () => {
    const opening = timeline.open(encodeId('100'));
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      newerCursor: '100',
      olderCursor: '100',
    });
    await opening;
    timeline.receive(testMessage);
    await timeline.reconnect();
    expect(timeline.items()).toEqual([message('100')]);
    const latest = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
    });
    await latest;
    expect(timeline.items()).toEqual([testMessage]);
  });

  it('fetches only one reconnect batch and retains previously loaded history', async () => {
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    const reconnect = timeline.reconnect();
    messages({ after: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('101')],
      newerCursor: '101',
    });
    await reconnect;
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('100'), encodeId('101')]);
    expect(timeline.page()?.newerCursor).toBe(encodeId('101'));
  });

  it('cancels old navigation and pagination requests after a later jump', async () => {
    const opening = timeline.open(encodeId('100'));
    const staleOpen = messages({ around: '100' });
    const latest = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wireMessage }],
      olderCursor: wireMessage.id,
    });
    await latest;
    staleOpen.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    expect(timeline.items()).toEqual([testMessage]);
    await opening;
    const paging = timeline.load(PageDirection.Older);
    const stalePage = messages({ before: wireMessage.id });
    await timeline.open(testMessage.id, true);
    stalePage.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('99')] });
    expect(timeline.items()).toEqual([testMessage]);
    await paging;
    expect(timeline.items()).toEqual([testMessage]);
    expect(timeline.loading()).toBe(false);
  });

  it('keeps a forward cursor for live messages arriving during an initial or reconnect request', async () => {
    const opening = timeline.open();
    timeline.receive(message('102'));
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      newerCursor: null,
    });
    await opening;
    expect(timeline.page()?.newerCursor).toBe(encodeId('100'));
    const newer = timeline.load(PageDirection.Newer);
    timeline.receive(message('103'));
    messages({ after: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('101'), wire('102')],
      newerCursor: null,
    });
    await newer;
    expect(timeline.page()?.newerCursor).toBe(encodeId('102'));
  });

  it('merges live messages arriving while older pages load without losing or duplicating them', async () => {
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await opening;
    const older = timeline.load(PageDirection.Older);
    expect(timeline.atLatest()).toBe(true);
    timeline.receive(message('101'));
    timeline.receive(message('101'));
    messages({ before: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('99')],
      olderCursor: null,
    });
    await older;
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('99'), encodeId('100'), encodeId('101')]);
    timeline.reset();
    expect(timeline.items()).toEqual([]);
  });

  it.each([PageDirection.Older, PageDirection.Newer])(
    'keeps the failed page direction until retry or navigation (%s)',
    async (direction) => {
      const opening = timeline.open();
      messages().flush({
        chatSettings: { showMembershipMessages: true },
        messages: [wire('100')],
        olderCursor: '100',
        newerCursor: '100',
      });
      await opening;
      const params = direction === PageDirection.Older ? { before: '100' } : { after: '100' };
      const loading = timeline.load(direction);
      messages(params).error(RpcErrorCode.Unavailable);
      expect(await loading).toBe(LoadResult.Failed);
      expect(timeline.errorDirection()).toBe(direction);
      expect(timeline.items()).toEqual([message('100')]);
      const retrying = timeline.load(direction);
      expect(timeline.errorDirection()).toBeUndefined();
      messages(params).error(RpcErrorCode.Unavailable);
      await retrying;
      expect(timeline.errorDirection()).toBe(direction);
      timeline.reset();
      expect(timeline.errorDirection()).toBeUndefined();
    },
  );

  it('retries a failed automatic catch-up from the retained cursor on the next reconnect', async () => {
    const opening = timeline.open();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    await opening;
    const catchup = timeline.reconnect();
    messages({ after: '100' }).error(RpcErrorCode.Unavailable);
    await catchup;
    expect(timeline.error()).toBe(ConversationError.Page);
    const retry = timeline.reconnect();
    expect(timeline.items()).toEqual([message('100')]);
    messages({ after: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('101')],
      newerCursor: null,
    });
    await retry;
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.error()).toBeUndefined();
    expect(timeline.items().map(({ id }) => id)).toEqual(['100', '101'].map(encodeId));
  });

  it('resumes an automatic catch-up cancelled while a detail page retained the range', async () => {
    const opening = timeline.open();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    await opening;
    const catchup = timeline.reconnect();
    const old = messages({ after: '100' });
    timeline.cancelLoading();
    await catchup;
    const retry = timeline.reconnect();
    messages({ after: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('101')],
    });
    await retry;
    old.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('999')] });
    expect(timeline.atLatest()).toBe(true);
    expect(timeline.items().map(({ id }) => id)).toEqual(['100', '101'].map(encodeId));
  });

  it('does not retry the old catch-up after navigating into history', async () => {
    const opening = timeline.open();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    await opening;
    const catchup = timeline.reconnect();
    messages({ after: '100' }).error(RpcErrorCode.Unavailable);
    await catchup;
    const history = timeline.open(encodeId('50'));
    messages({ around: '50' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('50')],
      newerCursor: '50',
    });
    await history;
    await timeline.reconnect();
    peer.expectNone('messages.list');
    expect(timeline.items()).toEqual([message('50')]);
  });

  it('reconciles a reconnect received while the initial request was in flight', async () => {
    const opening = timeline.open();
    await timeline.reconnect();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
    });
    await Promise.resolve();
    messages({ after: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('101')],
      newerCursor: null,
    });
    await opening;
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('100'), encodeId('101')]);
  });

  it('recovers the first live message when an empty initial snapshot arrives late', async () => {
    const opening = timeline.open();
    timeline.receive(message('100'));
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [] });
    await Promise.resolve();
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    await opening;
    expect(timeline.items()).toEqual([message('100')]);
  });
  it('can reach the end after a historical range receives a reconnect event', async () => {
    const opening = timeline.open(encodeId('100'));
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      newerCursor: '100',
    });
    await opening;
    await timeline.reconnect();
    const newer = timeline.load(PageDirection.Newer);
    messages({ after: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('101')],
      newerCursor: null,
    });
    await newer;
    expect(timeline.page()?.newerCursor).toBeNull();
  });

  it('scopes every topic page and reconnect request with the backend camelCase parameter', async () => {
    timeline.reset(testChat.id, encodeId('100'));
    const opening = timeline.open(encodeId('102'));
    messages({ around: '102', threadId: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wire('102'), replyRootId: '100' }],
      olderCursor: '102',
    });
    await opening;
    const older = timeline.load(PageDirection.Older);
    messages({ before: '102', threadId: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
    });
    await older;
    timeline.receive(message('105'));
    timeline.receive({ ...message('104'), replyRootId: encodeId('99') });
    timeline.receive({ ...message('103'), replyRootId: encodeId('100') });
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('100'), encodeId('102'), encodeId('103')]);
    const reconnect = timeline.reconnect();
    messages({ after: '103', threadId: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wire('106'), replyRootId: '100' }],
    });
    await reconnect;
    expect(timeline.items().map((item) => item.id)).toEqual([
      encodeId('100'),
      encodeId('102'),
      encodeId('103'),
      encodeId('106'),
    ]);
  });

  it('rejects a previous topic response when changing topics inside the same chat', async () => {
    timeline.reset(testChat.id, encodeId('100'));
    const oldOpening = timeline.open(encodeId('100'));
    const oldRequest = messages({ around: '100', threadId: '100' });
    timeline.reset(testChat.id, encodeId('200'));
    const opening = timeline.open(encodeId('200'));
    messages({ around: '200', threadId: '200' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('200')],
    });
    await opening;
    oldRequest.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('200')]);
    await oldOpening;
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('200')]);
  });

  it('patches edits and single or bulk deletions in historical ranges without adding unrelated messages', async () => {
    const opening = timeline.open(encodeId('100'));
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), wire('101'), wire('102')],
      olderCursor: '100',
      newerCursor: '102',
    });
    await opening;
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...message('100'), message: 'edited', isEdited: true },
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...message('101'), isDeleted: true },
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: {
        chatId: testChat.id,
        messageIds: [encodeId('102'), encodeId('99')],
      },
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...message('99'), message: 'outside the loaded range' },
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...message('100'), chatId: encodeId('999'), isDeleted: true },
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: encodeId('999'), messageIds: [encodeId('100')] },
    });
    expect(timeline.items().map((item) => item.id)).toEqual([encodeId('100'), encodeId('101'), encodeId('102')]);
    expect(timeline.items()[0]).toMatchObject({
      message: 'edited',
      isEdited: true,
      isDeleted: false,
    });
    expect(
      timeline
        .items()
        .slice(1)
        .every((item) => item.isDeleted),
    ).toBe(true);
    expect(timeline.page()).toMatchObject({
      olderCursor: encodeId('100'),
      newerCursor: encodeId('102'),
    });
  });

  it('preserves personal reaction state omitted from broadcasts and honors explicit changes and removals', async () => {
    const opening = timeline.open(encodeId('100'));
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wire('100'),
          reactions: [{ emoji: '👍', count: 1, reactedByMe: true }],
        },
      ],
      newerCursor: '100',
    });
    await opening;
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.reactionUpdated,
      payload: {
        chatId: testChat.id,
        messageId: encodeId('100'),
        reactions: [{ emoji: '👍', count: 2 }],
      },
    });
    expect(timeline.items()[0].reactions).toEqual([{ emoji: '👍', count: 2, reactedByMe: true }]);
    timeline.update({
      ...message('100'),
      message: 'edited',
      reactions: [{ emoji: '👍', count: 3 }],
    });
    expect(timeline.items()[0].reactions).toEqual([{ emoji: '👍', count: 3, reactedByMe: true }]);
    timeline.updateReactions(encodeId('100'), [{ emoji: '👍', count: 2, reactedByMe: false }]);
    expect(timeline.items()[0].reactions).toEqual([{ emoji: '👍', count: 2, reactedByMe: false }]);
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.reactionUpdated,
      payload: {
        chatId: encodeId('999'),
        messageId: encodeId('100'),
        reactions: [],
      },
    });
    expect(timeline.items()[0].reactions).toHaveLength(1);
    timeline.updateReactions(encodeId('100'), []);
    expect(timeline.items()[0].reactions).toEqual([]);
  });

  it('replays edits and deletions received before the initial or older-page snapshot arrives', async () => {
    const opening = timeline.open(encodeId('100'));
    timeline.update({ ...message('100'), message: 'edited while loading' });
    timeline.updateReactions(encodeId('100'), [{ emoji: '👍', count: 1, reactedByMe: true }]);
    expect(timeline.items()).toEqual([]);
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100')],
      olderCursor: '100',
      newerCursor: '100',
    });
    await opening;
    expect(timeline.items()[0]).toMatchObject({
      message: 'edited while loading',
      reactions: [{ emoji: '👍', count: 1, reactedByMe: true }],
    });
    const older = timeline.load(PageDirection.Older);
    timeline.update({
      ...message('99'),
      message: 'edited before paging completed',
    });
    timeline.delete(encodeId('98'));
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [encodeId('97')] },
    });
    messages({ before: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('97'), wire('98'), wire('99'), wire('100')],
    });
    await older;
    expect(timeline.items().map((item) => item.id)).toEqual([
      encodeId('97'),
      encodeId('98'),
      encodeId('99'),
      encodeId('100'),
    ]);
    expect(
      timeline
        .items()
        .slice(0, 2)
        .every((item) => item.isDeleted),
    ).toBe(true);
    expect(timeline.items()[2].message).toBe('edited before paging completed');
    expect(timeline.items()[3].message).toBe('edited while loading');
  });

  it('keeps live edits and known reaction ownership during a jump but accepts a later fresh snapshot', async () => {
    const opening = timeline.open(encodeId('100'));
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wire('100'),
          reactions: [{ emoji: '👍', count: 1, reactedByMe: true }],
        },
      ],
      newerCursor: '100',
    });
    await opening;
    const jump = timeline.open(encodeId('100'));
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: {
        ...message('100'),
        message: 'new edit',
        reactions: [{ emoji: '👍', count: 2 }],
      },
    });
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        {
          ...wire('100'),
          reactions: [{ emoji: '👍', count: 1, reactedByMe: false }],
        },
      ],
      newerCursor: '100',
    });
    await jump;
    expect(timeline.items()[0]).toMatchObject({
      message: 'new edit',
      reactions: [{ emoji: '👍', count: 2, reactedByMe: true }],
    });
    const fresh = timeline.open(encodeId('100'));
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wire('100'), message: 'later server state', reactions: [] }],
    });
    await fresh;
    expect(timeline.items()[0]).toMatchObject({
      message: 'later server state',
      reactions: [],
    });
  });

  it('reports a deleted exact target when its deletion arrives during the request', async () => {
    const opening = timeline.open(encodeId('100'), true);
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...message('100'), isDeleted: true },
    });
    messages({ around: '100' }).flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    expect(await opening).toBe(LoadResult.Missing);
    expect(timeline.error()).toBe(ConversationError.Missing);
    expect(timeline.items()).toEqual([]);
  });

  it('keeps a recalled thread root as an exact target', async () => {
    const opening = timeline.open(encodeId('100'), true);
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wire('100'), isDeleted: true, message: null, threadInfo: { replyCount: 2 } }],
    });
    expect(await opening).toBe(LoadResult.Success);
    expect(timeline.error()).toBeUndefined();
    expect(timeline.items()).toHaveLength(1);
    expect(await timeline.open(encodeId('100'), true)).toBe(LoadResult.Success);
  });

  it('redacts the recalled body and the quote snapshots that reference it', async () => {
    const opening = timeline.open(encodeId('100'));
    const quote = {
      ...wire('100'),
      forwardedFromName: '原作者',
      metadata: {
        linkPreviews: [{ url: 'https://example.com/', status: LinkPreviewStatus.ready, title: '链接标题' }],
      },
      mentions: [],
    };
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), { ...wire('101'), replyToMessage: quote }],
    });
    await opening;
    expect(timeline.items()[1].replyToMessage).toMatchObject({
      message: quote.message,
      forwardedFromName: quote.forwardedFromName,
      metadata: quote.metadata,
    });
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [encodeId('100')] },
    });
    expect(timeline.items()[0]).toMatchObject({
      isDeleted: true,
      message: undefined,
      attachments: [],
      mentions: [],
      sticker: undefined,
    });
    expect(timeline.items()[1].replyToMessage).toMatchObject({
      isDeleted: true,
      message: undefined,
      forwardedFromName: undefined,
      metadata: undefined,
      attachments: [],
      mentions: [],
      sticker: undefined,
    });
  });

  it('redacts quote snapshots in a page that arrives after the recall event', async () => {
    const opening = timeline.open(encodeId('100'));
    timeline.update({ ...message('100'), isDeleted: true, message: undefined, attachments: [] });
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), { ...wire('101'), replyToMessage: { ...wire('100'), mentions: [] } }],
    });
    await opening;
    expect(timeline.items()[1].replyToMessage?.isDeleted).toBe(true);
    expect(timeline.items()[1].replyToMessage?.message).toBeUndefined();
  });

  it('keeps a recalled quote through unrelated reactions and a delayed edit of its reply', async () => {
    const opening = timeline.open();
    messages().flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), { ...wire('101'), replyToMessage: { ...wire('100'), mentions: [] } }, wire('102')],
    });
    await opening;
    const connection = TestBed.inject(Connection);
    const reply = timeline.items()[1];
    connection.acceptChange({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...message('100'), isDeleted: true, message: undefined },
    });
    const recalled = timeline.items()[1];
    expect(recalled.replyToMessage?.isDeleted).toBe(true);
    timeline.updateReactions(encodeId('102'), []);
    expect(timeline.items()[1]).toBe(recalled);
    connection.acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...reply, message: '编辑后的回复' },
    });
    expect(timeline.items()[1].message).toBe('编辑后的回复');
    expect(timeline.items()[1].replyToMessage).toBe(recalled.replyToMessage);
  });

  it.each([false, true])(
    'only catches up after replacing the legacy tail when an arrival leaves a gap (%s)',
    async (arrival) => {
      const notice = {
        ...wire('102'),
        messageType: MessageType.system,
        systemKind: SystemMessageKind.message_pinned,
        systemLinks: { messageId: '99' },
        pinTargetPreview: { ...wire('99'), mentions: [] },
      };
      const range = { chatSettings: { showMembershipMessages: true }, messages: [notice] };
      const opening = timeline.open();
      messages().flush(range);
      await opening;
      resync.next(ResyncReason.Connected);
      const reconnect = timeline.reconnect();
      if (arrival) timeline.receive(message('103'));
      messages().flush(range);
      if (arrival) {
        const after = await peer.expectAsync('messages.list', { chatId: wireChat.id, max: 50, after: '102' });
        after.flush({ ...range, messages: [wire('103')] });
      }
      await reconnect;
      expect(timeline.items().at(-1)?.id).toBe(encodeId(arrival ? '103' : '102'));
      peer.expectNone('messages.list');
    },
  );

  it('replaces the visible pin preview after a legacy reconnect at a historical anchor', async () => {
    const notice = {
      ...wire('102'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.message_pinned,
      systemLinks: { messageId: '99' },
    };
    const range = { chatSettings: { showMembershipMessages: true }, newerCursor: '102' };
    const opening = timeline.open(encodeId('102'));
    messages({ around: '102' }).flush({
      ...range,
      messages: [{ ...notice, pinTargetPreview: { ...wire('99'), mentions: [] } }],
    });
    await opening;
    resync.next(ResyncReason.Connected);
    const reconnect = timeline.reconnect();
    expect(timeline.items()[0].pinTargetPreview?.id).toBe(encodeId('99'));
    messages({ around: '102' }).flush({ ...range, messages: [notice] });
    await reconnect;
    expect(timeline.items()[0].id).toBe(encodeId('102'));
    expect(timeline.items()[0].pinTargetPreview).toBeUndefined();
  });

  it('refreshes thread notices when a root outside the page changes or loses its last reply', async () => {
    const opening = timeline.open();
    const root = { ...message('99'), threadInfo: { replyCount: 1 }, message: 'new title' };
    const notice = {
      ...wire('102'),
      messageType: MessageType.system,
      systemKind: SystemMessageKind.thread_revived,
      systemLinks: { messageId: '99' },
      threadTargetPreview: { ...wire('99'), mentions: [] },
    };
    messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [notice], olderCursor: '102' });
    await opening;
    const target = () => timeline.items()[0].threadTargetPreview;
    expect(target()?.id).toBe(root.id);
    timeline.update(root);
    expect(target()?.message).toBe('new title');
    timeline.update({ ...root, isDeleted: true });
    expect(target()?.isDeleted).toBe(true);
    expect(target()?.message).toBeUndefined();
    const older = timeline.load(PageDirection.Older);
    timeline.update({ ...root, isDeleted: true, threadInfo: undefined });
    messages({ before: '102' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...notice, id: '101' }],
    });
    await older;
    expect(timeline.items().length).toBe(2);
    expect(timeline.items().every((m) => !m.threadTargetPreview)).toBe(true);
  });

  it.each([undefined, encodeId('100')])(
    'updates a loaded pin notice after editing its target and clears it on recall (target thread: %s)',
    async (replyRootId) => {
      const opening = timeline.open();
      const connection = TestBed.inject(Connection);
      const target = { ...message('101'), replyRootId, message: '编辑后的消息' };
      const notice = {
        ...wire('102'),
        messageType: MessageType.system,
        systemKind: SystemMessageKind.message_pinned,
        systemLinks: { messageId: '101' },
        pinTargetPreview: { ...wire('101'), mentions: [] },
      };
      messages().flush({ chatSettings: { showMembershipMessages: true }, messages: [notice], olderCursor: '102' });
      await opening;
      connection.acceptChange({ type: ServerWsMessageType.messageUpdated, payload: target });
      expect(timeline.items()[0].pinTargetPreview?.message).toBe(target.message);
      const older = timeline.load(PageDirection.Older);
      connection.acceptChange({
        type: ServerWsMessageType.messagesBulkDeleted,
        payload: { chatId: testChat.id, messageIds: [target.id] },
      });
      expect(timeline.items()[0].pinTargetPreview).toBeUndefined();
      messages({ before: '102' }).flush({
        chatSettings: { showMembershipMessages: true },
        messages: [{ ...notice, id: '99' }],
      });
      await older;
      expect(timeline.items()[0].id).toBe(encodeId('99'));
      expect(timeline.items()[0].pinTargetPreview).toBeUndefined();
      expect(timeline.items().at(-1)?.id).toBe(encodeId('102'));
    },
  );

  it('refreshes quote snapshots when the cited message is edited', async () => {
    const opening = timeline.open(encodeId('100'));
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), { ...wire('101'), replyToMessage: { ...wire('100'), mentions: [] } }],
    });
    await opening;
    timeline.update({ ...message('100'), message: '编辑后的消息', isEdited: true });
    expect(timeline.items()[0].message).toBe('编辑后的消息');
    expect(timeline.items()[1].replyToMessage).toEqual({
      id: encodeId('100'),
      clientGeneratedId: 'test-message',
      createdAt: '2026-09-05T12:00:00Z',
      sender: { uid: 1, name: '测试用户', gender: 0 },
      message: '编辑后的消息',
      messageType: MessageType.text,
      sticker: undefined,
      attachments: [],
      isDeleted: false,
      mentions: [],
    });
  });

  it('refreshes quote snapshots in a page that arrives after the edit event', async () => {
    const opening = timeline.open(encodeId('100'));
    timeline.update({ ...message('100'), message: '编辑后的消息', isEdited: true });
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('100'), { ...wire('101'), replyToMessage: { ...wire('100'), mentions: [] } }],
    });
    await opening;
    expect(timeline.items()[1].replyToMessage?.message).toBe('编辑后的消息');
  });

  it('keeps updates scoped to the active topic and clears pending updates after navigation', async () => {
    timeline.reset(testChat.id, encodeId('100'));
    const oldOpening = timeline.open(encodeId('100'));
    const oldRequest = messages({ around: '100', threadId: '100' });
    timeline.delete(encodeId('100'));
    timeline.reset(testChat.id, encodeId('200'));
    const opening = timeline.open(encodeId('200'));
    messages({ around: '200', threadId: '200' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [wire('200'), { ...wire('201'), replyRootId: '200' }],
      newerCursor: '201',
    });
    await opening;
    timeline.update({
      ...message('201'),
      replyRootId: encodeId('100'),
      message: 'another topic',
    });
    timeline.update({
      ...message('201'),
      replyRootId: encodeId('200'),
      message: 'this topic',
    });
    oldRequest.flush({ chatSettings: { showMembershipMessages: true }, messages: [wire('100')] });
    expect(timeline.items()[0].isDeleted).toBe(false);
    await oldOpening;
    expect(timeline.items()[0].isDeleted).toBe(false);
    expect(timeline.items()[1].message).toBe('this topic');
  });

  it('preserves reply counts received during loading and removes thread metadata after the last reply is deleted', async () => {
    const update = {
      chatId: testChat.id,
      threadRootId: encodeId('100'),
      replyCount: 3,
      lastReplyAt: testMessage.createdAt,
    };
    const opening = timeline.open(encodeId('100'));
    timeline.updateThread(update);
    messages({ around: '100' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wire('100'), threadInfo: { replyCount: 1 } }],
      newerCursor: '100',
    });
    await opening;
    expect(timeline.items()[0].threadInfo).toEqual({ replyCount: 3, lastReplyAt: testMessage.createdAt });
    timeline.updateThread({ ...update, chatId: encodeId('999'), replyCount: 0 });
    expect(timeline.items()[0].threadInfo).toEqual({ replyCount: 3, lastReplyAt: testMessage.createdAt });
    timeline.updateThread({ ...update, replyCount: 0 });
    expect(timeline.items()[0].threadInfo).toBeUndefined();
  });

  it('replays reply count changes for roots arriving in an older page without restoring cleared threads', async () => {
    const oldInfo = { replyCount: 1 };
    const opening = timeline.open(encodeId('101'));
    messages({ around: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [{ ...wire('101'), threadInfo: oldInfo }],
      olderCursor: '101',
      newerCursor: '101',
    });
    await opening;
    const older = timeline.load(PageDirection.Older);
    timeline.updateThread({
      chatId: testChat.id,
      threadRootId: encodeId('100'),
      replyCount: 2,
      lastReplyAt: testMessage.createdAt,
    });
    timeline.updateThread({
      chatId: testChat.id,
      threadRootId: encodeId('101'),
      replyCount: 0,
      lastReplyAt: testMessage.createdAt,
    });
    messages({ before: '101' }).flush({
      chatSettings: { showMembershipMessages: true },
      messages: [
        { ...wire('100'), threadInfo: oldInfo },
        { ...wire('101'), threadInfo: oldInfo },
      ],
    });
    await older;
    expect(timeline.items()[0].threadInfo).toEqual({ replyCount: 2, lastReplyAt: testMessage.createdAt });
    expect(timeline.items()[1].threadInfo).toBeUndefined();
    expect(timeline.page()?.newerCursor).toBe(encodeId('101'));
  });
});

describe('ConversationStore with message sync', () => {
  const chatId = wireChat.id;
  const settings = { showMembershipMessages: true, showUnreadMessageCount: false };
  let peer: RpcTestPeer;
  let timeline: ConversationStore;
  let cursor: string;

  function authenticate() {
    TestBed.inject(RpcTransport).open({ token: 'fixture-token', appVersion: 'test' }).subscribe();
    peer.open();
    peer.expect('session.open').flush({
      protocolVersion: 1,
      authenticated: true,
      uid: testUser.uid,
      clientId: 'fixture',
      messageSync: 1,
      unreadSync: 1,
    });
    return peer.expect('messageSync.resume');
  }

  function reset(next: string, reason: string) {
    cursor = next;
    peer.notify('events.messageSyncReset', { chatId, cursor, reason });
  }

  function batch(to: string, changes: unknown[]) {
    peer.notify('events.messageSyncBatch', { chatId, from: cursor, to, changes });
    cursor = to;
  }

  function page(request: RpcTestRequest, rows: object[], extra: object = {}, at = cursor) {
    peer.notify('events.messageSyncPageResult', {
      requestId: request.params!['requestId'],
      chatId,
      at,
      page: {
        chatSettings: settings,
        membershipMessagePolicy: testChat.membershipMessagePolicy,
        messages: rows,
        ...extra,
      },
    });
    request.flush({});
  }

  function flushListReads() {
    TestBed.tick();
    for (const request of peer.match('chats.getUnreadStates')) {
      const scopes = request.params!['conversations'] as { chatId: string; threadId?: string }[];
      request.flush({
        sharedRevision: '1',
        personalRevision: '1',
        states: scopes.map((scope) => wireUnreadState(scope)),
      });
    }
  }

  async function loadChatList(latestId: string, chatSettings = settings) {
    const list = TestBed.inject(ChatListStore).chats(false);
    const release = list.activate();
    (await peer.expectAsync('chats.list', { limit: 50 })).flush({
      chats: [{ ...wireChat, lastMessage: wire(latestId) }],
      chatSettings,
    });
    await vi.waitFor(() => expect(list.items()[0]?.lastMessage?.id).toBe(encodeId(latestId)));
    flushListReads();
    return { list, release };
  }

  const upsert = (id: string, message: string, appeared = false) => ({
    kind: 'upsert',
    appeared,
    message: { ...wire(id), message },
  });

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [ConversationStore, MessageActions, provideRpcTesting()] });
    peer = TestBed.inject(RpcTestPeer);
    TestBed.inject(Connection);
    const resume = authenticate();
    reset('baseline', 'noBaseline');
    resume.flush({});
    TestBed.inject(SessionStore).user.set(testUser);
    timeline = TestBed.inject(ConversationStore);
    timeline.reset(testChat.id);
  });

  afterEach(() => {
    try {
      peer.expectNone('messages.list');
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });

  it('uses the page checkpoint as a floor and keeps edits, creates and deletes received later', async () => {
    const opened = timeline.open();
    const request = await peer.expectAsync('messageSync.page');
    batch('snapshot', [upsert('10', 'batch before page')]);
    page(request, [{ ...wire('10'), message: 'page at snapshot' }, wire('20'), wire('30')]);
    batch('later', [
      upsert('20', 'later edit'),
      upsert('40', 'later create', true),
      { kind: 'delete', messageId: '30' },
    ]);
    expect(await opened).toBe(LoadResult.Success);
    expect(timeline.items().map((message) => [decodeId(message.id), message.message, message.isDeleted])).toEqual([
      ['10', 'page at snapshot', false],
      ['20', 'later edit', false],
      ['30', undefined, true],
      ['40', 'later create', false],
    ]);
  });

  it.each(['open', 'opening', 'inactive'])(
    'shows a thread root first seen after recall without delivering a new message (%s window)',
    async (state) => {
      const arrivals = vi.fn();
      TestBed.inject(Connection).messages$.subscribe(arrivals);
      const opened = timeline.open();
      page(await peer.expectAsync('messageSync.page'), [wire('10')]);
      if (state !== 'opening') await opened;
      if (state === 'inactive') {
        timeline.retainRecent(undefined, { atBottom: true });
        timeline.reset(encodeId('321'));
      }

      const threadInfo = { replyCount: 1 };
      batch('recalled-root', [
        { kind: 'upsert', appeared: true, message: { ...wire('20'), isDeleted: true, message: null, threadInfo } },
      ]);

      expect(await opened).toBe(LoadResult.Success);
      if (state === 'inactive') {
        timeline.reset(testChat.id);
        expect(timeline.takeRecent(false)).toBeDefined();
      }
      const visible = timeline.items().filter(isVisibleMessage);
      expect(visible.map(({ id }) => decodeId(id))).toEqual(['10', '20']);
      expect(visible[1]).toMatchObject({ isDeleted: true, message: null, threadInfo });
      expect(arrivals).not.toHaveBeenCalled();
      peer.expectNone('messageSync.page');
    },
  );

  it.each(['open', 'opening', 'inactive'])(
    'removes a recalled root after its last reply (%s window)',
    async (state) => {
      const root = { ...wire('20'), isDeleted: true, message: null, threadInfo: { replyCount: 1 } };
      const opened = timeline.open();
      page(await peer.expectAsync('messageSync.page'), [wire('10'), root, wire('30')]);
      if (state !== 'opening') await opened;
      if (state === 'inactive') {
        timeline.retainRecent(undefined, { atBottom: true });
        timeline.reset(encodeId('321'));
      }
      batch('last-reply-deleted', [
        { kind: 'delete', messageId: '20', threadRootId: null },
        { kind: 'delete', messageId: '25', threadRootId: '20' },
      ]);
      expect(await opened).toBe(LoadResult.Success);
      if (state === 'inactive') {
        timeline.reset(testChat.id);
        expect(timeline.takeRecent(false)).toBeDefined();
      }
      const visible = timeline.items().filter(isVisibleMessage);
      expect(visible.map(({ id }) => decodeId(id))).toEqual(['10', '30']);
      peer.expectNone('messageSync.page');
    },
  );

  it.each([false, true])(
    'keeps a thread removed by sync when the local recall is acknowledged (root already recalled: %s)',
    async (recallAlreadySynced) => {
      const opened = timeline.open();
      page(await peer.expectAsync('messageSync.page'), [wire('10'), { ...wire('20'), threadInfo: { replyCount: 1 } }]);
      await opened;
      const changes = vi.fn();
      TestBed.inject(Connection).changes$.subscribe(changes);
      const recall = TestBed.inject(MessageActions).recall(timeline.items()[1]);
      const request = peer.expect('messages.delete', { chatId, messageId: '20' });
      batch('last-reply-deleted', [
        recallAlreadySynced
          ? { kind: 'delete', messageId: '20', threadRootId: null }
          : upsert('20', wireMessage.message!),
        { kind: 'delete', messageId: '25', threadRootId: '20' },
      ]);
      changes.mockClear();

      request.flush(null);
      await recall;

      const visible = timeline.items().filter(isVisibleMessage);
      expect(visible.map(({ id }) => decodeId(id))).toEqual(['10']);
      if (recallAlreadySynced) expect(changes).not.toHaveBeenCalled();
      else expect(changes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fromRecallRpc: true }));
    },
  );

  it.each([true, false])(
    'uses the loaded predecessor for a recalled thread root (show membership: %s)',
    async (show) => {
      const chatSettings = { ...settings, showMembershipMessages: show };
      TestBed.inject(SessionStore).user.set({ ...testUser, showMembershipMessages: show });
      const previous = { ...wire('10'), createdAt: '2026-09-04T12:00:00Z' };
      const threadInfo = { replyCount: 1 };
      const opened = timeline.open(undefined, false, !show);
      page(await peer.expectAsync('messageSync.page'), [previous, { ...wire('20'), threadInfo }], { chatSettings });
      await opened;
      const chats = TestBed.inject(ChatStore);
      const root = { ...timeline.items()[1], mentions: [] };
      chats.acceptChats([{ ...testChat, lastMessage: root, lastMessageAt: root.createdAt }], chats.snapshot());
      const changes: ChatChangeKind[] = [];
      chats.changes$.subscribe(({ kind }) => changes.push(kind));

      batch('root-recalled', [
        { kind: 'upsert', appeared: false, message: { ...wire('20'), isDeleted: true, message: null, threadInfo } },
      ]);
      await Promise.resolve();

      const visible = timeline.items().filter(isVisibleMessage);
      expect(visible.map(({ id }) => decodeId(id))).toEqual(['10', '20']);
      expect(chats.chat(testChat.id)).toMatchObject({
        lastMessage: { id: encodeId('10'), isDeleted: false },
        lastMessageAt: previous.createdAt,
      });
      expect(changes).not.toContain(ChatChangeKind.PreviewRecalled);
      peer.expectNone('chats.list');
    },
  );

  it('redacts a stale first list response and loads its recalled preview once', async () => {
    const list = TestBed.inject(ChatListStore).chats(false);
    const release = list.activate();
    const first = await peer.expectAsync('chats.list', { limit: 50 });
    const threadInfo = { replyCount: 1 };
    batch('root-recalled-before-list', [
      { kind: 'upsert', appeared: false, message: { ...wire('20'), isDeleted: true, message: null, threadInfo } },
    ]);
    first.flush({ chats: [{ ...wireChat, lastMessage: wire('20') }], chatSettings: settings });

    const row = await peer.expectAsync('chats.list', { chatId, limit: 1, archived: false });
    expect(list.items()[0].lastMessage).toMatchObject({ id: encodeId('20'), isDeleted: true, message: undefined });
    row.flush({ chats: [{ ...wireChat, lastMessage: wire('10') }], chatSettings: settings });
    await vi.waitFor(() => expect(list.items()[0].lastMessage?.id).toBe(encodeId('10')));
    release();
    flushListReads();
    peer.expectNone('chats.list');
  });

  it('rechecks a preview recalled while its targeted list row was in flight', async () => {
    const { list, release } = await loadChatList('30');
    const recalledRoot = (id: string) => ({
      kind: 'upsert',
      appeared: false,
      message: { ...wire(id), isDeleted: true, message: null, threadInfo: { replyCount: 1 } },
    });
    batch('latest-recalled', [recalledRoot('30')]);
    const params = { chatId, limit: 1, archived: false };
    const row = await peer.expectAsync('chats.list', params);
    batch('previous-recalled', [recalledRoot('20')]);
    row.flush({ chats: [{ ...wireChat, lastMessage: wire('20') }], chatSettings: settings });

    const followup = await peer.expectAsync('chats.list', params);
    expect(list.items()[0].lastMessage).toMatchObject({ id: encodeId('20'), isDeleted: true, message: undefined });
    followup.flush({ chats: [{ ...wireChat, lastMessage: wire('10') }], chatSettings: settings });
    await vi.waitFor(() => expect(list.items()[0].lastMessage?.id).toBe(encodeId('10')));
    release();
    flushListReads();
    peer.expectNone('chats.list');
  });

  it.each(['tooLarge', 'expired'])(
    'keeps pin announcements out of the list after %s, including a late first page',
    async (reason) => {
      const lists = TestBed.inject(ChatListStore);
      const chats = lists.chats(false);
      const threads = lists.threads(false);
      const leaveChats = chats.activate();
      const leaveThreads = threads.activate();
      const pin = {
        ...wire('102'),
        messageType: MessageType.system,
        systemKind: SystemMessageKind.message_pinned,
        systemLinks: { messageId: '99' },
        pinTargetPreview: { ...wire('99'), mentions: [] },
        mentions: [],
      };
      const thread = {
        chatId,
        chatKind: GroupKind.group,
        threadRootMessage: { ...wire('20'), mentions: [] },
        lastReply: pin,
        muted: false,
        subscribedAt: pin.createdAt,
        lastReplyAt: pin.createdAt,
        replyCount: 1,
        unreadCount: 0,
        archived: false,
      };
      const firstThread = await peer.expectAsync('threads.list', { limit: 20, archived: false });
      (await peer.expectAsync('chats.list', { limit: 50 })).flush({
        chats: [
          { ...wireChat, lastMessage: pin },
          { ...wireChat, id: '42', lastMessage: { ...pin, id: '200' } },
        ],
        chatSettings: settings,
      });
      const row = () => chats.items().find((item) => item.id === testChat.id);
      await vi.waitFor(() => expect(row()).toBeDefined());
      expect(row()?.lastMessage).toBeUndefined();
      flushListReads();
      reset('gap', reason);
      firstThread.flush({ threads: [thread] });
      await vi.waitFor(() => expect(threads.items()).toHaveLength(1));
      expect(threads.items()[0].lastReply).toBeUndefined();
      expect(row()?.lastMessage).toBeUndefined();
      peer.expectNone('chats.list');
      peer.expectNone('threads.list');
      leaveChats();
      leaveThreads();
      flushListReads();
    },
  );

  it('calibrates a recalled chat preview without using the expired conversation range', async () => {
    const chatSettings = { ...settings, showMembershipMessages: false };
    TestBed.inject(SessionStore).user.set({ ...testUser, showMembershipMessages: false });
    const threadInfo = { replyCount: 1 };
    const opened = timeline.open(undefined, false, true);
    page(await peer.expectAsync('messageSync.page'), [wire('5'), wire('10'), { ...wire('20'), threadInfo }], {
      chatSettings,
    });
    await opened;
    const { list, release } = await loadChatList('20', chatSettings);
    timeline.retainRecent(undefined, { atBottom: true });
    timeline.reset(testChat.id);
    expect(timeline.takeRecent(true)).toBeDefined();
    reset('expired', 'expired');
    batch('root-recalled', [
      { kind: 'upsert', appeared: false, message: { ...wire('20'), isDeleted: true, message: null, threadInfo } },
    ]);
    const row = await peer.expectAsync('chats.list', { chatId, limit: 1, archived: false });
    expect(list.items()[0].lastMessage).toMatchObject({ id: encodeId('20'), isDeleted: true, message: null });
    row.flush({ chats: [{ ...wireChat, lastMessage: wire('5') }], chatSettings });
    await vi.waitFor(() => expect(list.items()[0].lastMessage?.id).toBe(encodeId('5')));
    release();
    flushListReads();
    peer.expectNone('chats.list');
  });

  it('redacts a stale first thread list response and reconciles only the recalled reply', async () => {
    const list = TestBed.inject(ChatListStore).threads(false);
    const release = list.activate();
    const first = await peer.expectAsync('threads.list', { limit: 20, archived: false });
    const threadInfo = { replyCount: 1 };
    const root = { ...wire('20'), isDeleted: true, message: null, threadInfo, mentions: [] };
    batch('recalls-before-thread-list', [
      { kind: 'upsert', appeared: false, message: root },
      { kind: 'delete', messageId: '25', threadRootId: '20' },
    ]);
    const thread = {
      archived: false,
      chatId,
      chatKind: testChat.kind,
      chatName: '测试群',
      threadRootMessage: { ...wire('20'), mentions: [] },
      lastReply: { ...wire('25'), mentions: [] },
      replyCount: 2,
      unreadCount: 0,
      unreadMentions: 0,
      unreadReactions: 0,
      lastReplyAt: wireMessage.createdAt,
      muted: false,
      subscribedAt: wireMessage.createdAt,
    };
    first.flush({ threads: [thread] });

    const row = await peer.expectAsync('threads.list', { rootId: '20', limit: 1, archived: false });
    expect(list.items()[0]).toMatchObject({
      threadRootMessage: { id: encodeId('20'), isDeleted: true, message: undefined },
      lastReply: { id: encodeId('25'), isDeleted: true, message: undefined },
    });
    row.flush({
      threads: [
        {
          ...thread,
          threadRootMessage: root,
          lastReply: { ...wire('24'), mentions: [] },
          replyCount: 1,
        },
      ],
    });
    await vi.waitFor(() => expect(list.items()[0].lastReply?.id).toBe(encodeId('24')));
    release();
    flushListReads();
    peer.expectNone('threads.list');
  });

  it.each([true, false])(
    'skips the parent chat row for reply-only recalls (RPC returns first: %s)',
    async (rpcFirst) => {
      const { release } = await loadChatList('30');
      const recalling = TestBed.inject(MessageActions).recallMany(testChat.id, [
        { id: encodeId('25'), replyRootId: encodeId('20') },
      ]);
      const confirmation = peer.expect('messages.deleteMany', { chatId, messageIds: ['25'] });
      const acknowledge = async () => {
        confirmation.flush({ chatId, messageIds: ['25'], complete: true, threadRootIds: ['20'] });
        await recalling;
      };
      if (rpcFirst) await acknowledge();
      batch('thread-reply-recalled', [
        { kind: 'upsert', appeared: false, message: { ...wire('20'), threadInfo: { replyCount: 1 } } },
        { kind: 'delete', messageId: '25', threadRootId: '20' },
      ]);
      if (!rpcFirst) await acknowledge();
      await Promise.resolve();
      peer.expectNone('chats.list');
      release();
      flushListReads();
    },
  );

  it('reconciles the parent chat row for a batch recalling both main messages and replies', async () => {
    const { list, release } = await loadChatList('30');
    batch('mixed-recall', [
      { kind: 'delete', messageId: '26', threadRootId: '20' },
      { kind: 'delete', messageId: '30', threadRootId: null },
    ]);
    (await peer.expectAsync('chats.list', { chatId, limit: 1, archived: false })).flush({
      chats: [{ ...wireChat, lastMessage: wire('20') }],
      chatSettings: settings,
    });
    await vi.waitFor(() => expect(list.items()[0].lastMessage?.id).toBe(encodeId('20')));
    release();
    flushListReads();
  });

  it('patches a loaded page once for an entire bulk recall and retains unchanged rows', async () => {
    const opened = timeline.open();
    page(
      await peer.expectAsync('messageSync.page'),
      Array.from({ length: 50 }, (_, index) => wire(String(1000 + index))),
    );
    await opened;
    const previousPage = timeline.page();
    const updates = vi.spyOn(timeline['currentPage'], 'update');
    batch(
      'bulk-recall',
      Array.from({ length: 100 }, (_, index) => ({
        kind: 'delete',
        messageId: String(1 + index),
        threadRootId: null,
      })),
    );
    expect(updates).toHaveBeenCalledOnce();
    expect(timeline.page()).toBe(previousPage);
  });

  it('applies a sync recall echo without restarting the list read started by the local confirmation', async () => {
    const list = TestBed.inject(ChatListStore).chats(false);
    const release = list.activate();
    (await peer.expectAsync('chats.list', { limit: 50 })).flush({
      chats: [{ ...wireChat, lastMessage: wire('20') }],
      chatSettings: settings,
    });
    await vi.waitFor(() => expect(list.items()[0]?.lastMessage?.id).toBe(encodeId('20')));
    const recall = TestBed.inject(MessageActions).recall(message('20'));
    peer.expect('messages.delete', { chatId, messageId: '20' }).flush(null);
    await recall;
    const row = await peer.expectAsync('chats.list', { chatId, limit: 1, archived: false });
    batch('recall-echo', [{ kind: 'delete', messageId: '20', threadRootId: null }]);
    row.flush({ chats: [{ ...wireChat, lastMessage: wire('10') }], chatSettings: settings });
    await vi.waitFor(() => expect(list.items()[0].lastMessage?.id).toBe(encodeId('10')));
    peer.expectNone('chats.list');

    batch('another-recall', [{ kind: 'delete', messageId: '10', threadRootId: null }]);
    (await peer.expectAsync('chats.list', { chatId, limit: 1, archived: false })).flush({
      chats: [wireChat],
      chatSettings: settings,
    });
    await vi.waitFor(() => expect(list.items()[0].lastMessage).toBeUndefined());
    release();
    flushListReads();
  });

  it.each([false, true])(
    'restores an older recalled root after an audio reply is published (older page: %s)',
    async (hasOlderPage) => {
      const arrivals = vi.fn();
      TestBed.inject(Connection).messages$.subscribe(arrivals);
      const opened = timeline.open();
      page(await peer.expectAsync('messageSync.page'), [wire('30')], { olderCursor: hasOlderPage ? '30' : null });
      await opened;

      const root = { ...wire('20'), isDeleted: true, message: null, threadInfo: { replyCount: 1 } };
      batch('audio-published', [
        { kind: 'upsert', appeared: false, message: root },
        {
          kind: 'upsert',
          appeared: true,
          message: { ...wire('25'), replyRootId: '20', messageType: MessageType.audio },
        },
      ]);

      const visible = timeline.items().filter(isVisibleMessage);
      expect(visible.map(({ id }) => decodeId(id))).toEqual(hasOlderPage ? ['30'] : ['20', '30']);
      if (!hasOlderPage) expect(visible[0].threadInfo).toEqual(root.threadInfo);
      expect(arrivals).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: encodeId('25') }));
      peer.expectNone('messageSync.page');
    },
  );

  it.each([false, true])('inserts a delayed arrival inside a historical interval (buffered: %s)', async (buffered) => {
    const opened = timeline.open(encodeId('20'));
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')], { newerCursor: '20' });
    if (!buffered) await opened;
    batch('published', [upsert('15', 'inside the window', true), upsert('25', 'beyond the window', true)]);
    expect(await opened).toBe(LoadResult.Success);
    expect(timeline.atLatest()).toBe(false);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10', '15', '20']);
  });

  it('keeps a covered historical range without a history read on reconnect', async () => {
    const opened = timeline.open(encodeId('20'));
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')], {
      olderCursor: '10',
      newerCursor: '20',
    });
    await opened;
    const resume = authenticate();
    expect(resume.params).toEqual({ chats: [{ chatId, cursor: 'baseline' }], last: true });
    const reconnecting = timeline.reconnect();
    batch('replayed', [upsert('10', 'edited offline'), upsert('40', 'outside historical edge', true)]);
    peer.notify('events.messageSyncReady', { chatId, cursor });
    resume.flush({});
    const defaults = peer.match('users.getNotificationSettings');
    for (const request of defaults) request.flush({});
    await reconnecting;
    peer.expectNone('messageSync.page');
    expect(timeline.page()?.olderCursor).toBe(encodeId('10'));
    expect(timeline.page()?.newerCursor).toBe(encodeId('20'));
    expect(timeline.items().map((message) => [decodeId(message.id), message.message])).toEqual([
      ['10', 'edited offline'],
      ['20', wireMessage.message],
    ]);
  });

  it.each([false, true])('restores an aligned inactive tail without history (initially empty: %s)', async (empty) => {
    const opened = timeline.open();
    page(await peer.expectAsync('messageSync.page'), empty ? [] : [wire('10'), wire('20')]);
    await opened;
    timeline.retainRecent(undefined, { atBottom: true });
    timeline.reset(encodeId('321'));
    if (!empty) {
      batch('hidden', [
        upsert('10', 'edited while away'),
        { kind: 'delete', messageId: '20', threadRootId: null },
        upsert('30', 'arrived while away', true),
      ]);
    }
    const resume = authenticate();
    for (const request of peer.match('users.getNotificationSettings')) request.flush({});
    timeline.reset(testChat.id);
    expect(timeline.takeRecent(false)).toBeDefined();
    const warm = timeline.open();
    const visible = timeline.items().filter((message) => !message.isDeleted);
    expect(visible.map(({ message }) => message)).toEqual(empty ? [] : ['edited while away', 'arrived while away']);
    expect(timeline.page()).toBeDefined();
    peer.expectNone('messageSync.page');

    peer.notify('events.messageSyncReady', { chatId, cursor });
    resume.flush({});
    expect(await warm).toBe(LoadResult.Success);
    expect(timeline.items().filter((message) => !message.isDeleted)).toEqual(visible);
    peer.expectNone('messageSync.page');
  });

  it.each([false, true])(
    'restores the entire visible interval from aligned history (over budget: %s)',
    async (large) => {
      const rows = (start: number, end: number) =>
        Array.from({ length: end - start + 1 }, (_, index) => wire(String(start + index)));
      const initial = timeline.open();
      page(await peer.expectAsync('messageSync.page'), rows(150, 199), { olderCursor: '150' });
      await initial;
      const older = timeline.load(PageDirection.Older);
      page(await peer.expectAsync('messageSync.page', (params) => params['before'] === '150'), rows(100, 149));
      await older;

      const anchor = { messageId: encodeId('140'), offset: 40, visibleThrough: encodeId(large ? '191' : '171') };
      timeline.retainRecent(anchor);
      timeline.reset(testChat.id);
      expect(timeline.takeRecent(false)?.anchor).toEqual(anchor);
      const retained = timeline.items();
      expect(retained).toHaveLength(50);
      expect(decodeId(retained[0].id)).toBe(large ? '139' : '122');
      expect(decodeId(retained.at(-1)!.id)).toBe(large ? '188' : '171');

      const restore = vi.fn();
      const reentry = timeline.open(anchor.messageId, false, false, {
        scrolledTarget: () => ({ around: anchor.messageId, visibleThrough: anchor.visibleThrough }),
        restore,
      });
      if (large) {
        const newer = await peer.expectAsync('messageSync.page', (params) => params['after'] === '188');
        expect(timeline.items()).toBe(retained);
        expect(timeline.provisional()).toBe(true);
        expect(restore).not.toHaveBeenCalled();
        page(newer, rows(189, 199));
      }
      expect(await reentry).toBe(LoadResult.Success);
      expect(timeline.provisional()).toBe(false);
      expect(timeline.items().some(({ id }) => id === anchor.visibleThrough)).toBe(true);
      if (!large) expect(timeline.items()).toBe(retained);
      expect(restore).toHaveBeenCalledOnce();
      peer.expectNone('messageSync.page');
    },
  );

  it('fetches unread history when an aligned cached range ends at the read cursor', async () => {
    const opened = timeline.open(encodeId('10'));
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')], { newerCursor: '20' });
    await opened;
    timeline.retainRecent({ messageId: encodeId('10') });
    timeline.reset(testChat.id);
    expect(timeline.takeRecent(false)).toBeDefined();

    const unread = timeline.open(encodeId('20'), false, false, { needsMessagesAfterAnchor: true });
    const replacement = await peer.expectAsync('messageSync.page', (params) => params['around'] === '20');
    expect(timeline.provisional()).toBe(true);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10', '20']);
    page(replacement, [wire('10'), wire('20'), wire('30')]);
    expect(await unread).toBe(LoadResult.Success);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10', '20', '30']);
    expect(timeline.provisional()).toBe(false);
  });

  it.each(['success', 'failure', 'switch'] as const)(
    'preserves synchronized edits after unread paging returns an empty page (%s)',
    async (outcome) => {
      const opened = timeline.open(encodeId('20'));
      page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')], { newerCursor: '20' });
      await opened;
      const unreadAfter = encodeId('20');
      const unread = timeline.open(unreadAfter, false, false, { unreadAfter });
      const next = await peer.expectAsync('messageSync.page', (params) => params['after'] === '20');
      const editedText = '已更新的消息';
      batch('edited-during-unread-lookup', [upsert('10', editedText), { kind: 'delete', messageId: '21' }]);
      expect(timeline.items()[0]?.message).toBe(editedText);
      page(next, []);

      if (outcome === 'switch') {
        timeline.reset(encodeId('321'));
        expect(await unread).toBe(LoadResult.Cancelled);
        expect(timeline.page()).toBeUndefined();
        peer.expectNone('messageSync.page');
        return;
      }

      const replacement = await peer.expectAsync('messageSync.page', (params) => params['around'] === '20');
      expect(timeline.items()[0]?.message).toBe(editedText);
      if (outcome === 'failure') {
        replacement.error(RpcErrorCode.Unavailable);
        expect(await unread).toBe(LoadResult.Failed);
        expect(timeline.error()).toBe(ConversationError.Open);
        expect(timeline.items()[0]?.message).toBe(editedText);
        return;
      }

      page(replacement, [{ ...wire('10'), message: editedText, isEdited: true }, wire('20')]);
      const finalText = '补读回包后的编辑';
      batch('edited-after-replacement', [upsert('10', finalText)]);
      expect(await unread).toBe(LoadResult.Success);
      expect(timeline.items()[0]?.message).toBe(finalText);
      expect(timeline.atLatest()).toBe(true);
    },
  );

  it('keeps the current window when a later page of the unread lookup fails', async () => {
    const opened = timeline.open(encodeId('10'));
    page(await peer.expectAsync('messageSync.page'), [wire('10')], { newerCursor: '10' });
    await opened;
    const options = { unreadAfter: encodeId('20') };
    const unread = timeline.open(options.unreadAfter, false, false, options);
    const recalled = { ...wire('21'), message: null, isDeleted: true, threadInfo: { replyCount: 1 } };
    page(await peer.expectAsync('messageSync.page', (params) => params['around'] === '20'), [recalled], {
      newerCursor: '21',
    });
    const newer = await peer.expectAsync('messageSync.page', (params) => params['after'] === '21');
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10']);
    newer.error(RpcErrorCode.Unavailable);
    expect(await unread).toBe(LoadResult.Failed);
    expect(timeline.error()).toBe(ConversationError.Open);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10']);

    const retry = timeline.open(options.unreadAfter, false, false, options);
    page(await peer.expectAsync('messageSync.page', (params) => params['around'] === '20'), [recalled], {
      newerCursor: '21',
    });
    page(await peer.expectAsync('messageSync.page', (params) => params['after'] === '21'), [
      { ...wire('22'), sender: { ...wireMessage.sender, uid: testUser.uid + 1 } },
    ]);
    expect(await retry).toBe(LoadResult.Success);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['22']);
    expect(timeline.page()?.olderCursor).toBe(encodeId('22'));
  });

  it.each([false, true])('holds an expired inactive range during one replacement (revoked: %s)', async (revoked) => {
    const opened = timeline.open();
    page(await peer.expectAsync('messageSync.page'), [wire('10')]);
    await opened;
    timeline.retainRecent(undefined, { atBottom: true });
    timeline.reset(encodeId('321'));
    const resume = authenticate();
    for (const request of peer.match('users.getNotificationSettings')) request.flush({});
    timeline.reset(testChat.id);
    expect(timeline.takeRecent(false)).toBeDefined();
    const warm = timeline.open();
    reset('expired-head', 'expired');
    expect(timeline.recovering()).toBe(true);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10']);
    peer.expectNone('messageSync.page');
    resume.flush({});
    const fresh = await peer.expectAsync('messageSync.page', { chatId, max: 50, requestId: 2 });
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10']);
    if (revoked) peer.notify('events.messageSyncRevoked', { chatId });
    page(fresh, [wire('20')], {}, 'expired-head');
    expect(await warm).toBe(revoked ? LoadResult.Cancelled : LoadResult.Success);
    expect(timeline.recovering()).toBe(false);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(revoked ? [] : ['20']);
    peer.expectNone('messageSync.page');
  });

  it('cold-loads a scope evicted by nine other retained windows', async () => {
    const opened = timeline.open();
    page(await peer.expectAsync('messageSync.page'), [wire('10')]);
    await opened;
    const range = timeline.page()!;
    timeline.retainRecent(undefined, { atBottom: true });
    timeline.reset();
    const recent = TestBed.inject(RecentConversationWindows);
    for (let i = 1; i <= 9; i++) {
      const chatId = encodeId(String(500 + i));
      const messages = range.messages.map((message) => ({ ...message, chatId }));
      recent.keep({ chatId }, { range: { ...range, messages }, atBottom: true, hideMembershipMessages: false });
    }
    timeline.reset(testChat.id);
    expect(timeline.takeRecent(false)).toBeUndefined();
    const reopened = timeline.open();
    expect(timeline.page()).toBeUndefined();
    page(await peer.expectAsync('messageSync.page'), [wire('20')]);
    expect(await reopened).toBe(LoadResult.Success);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['20']);
  });

  it('keeps a historical window until its anchor page can replace an expired range', async () => {
    const anchor = encodeId('20');
    const restore = vi.fn();
    timeline.setSyncWindow(() => ({ around: anchor, restore }));
    const initial = timeline.open(anchor);
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')], {
      olderCursor: '10',
      newerCursor: '20',
    });
    await initial;
    const rows = timeline.items();
    const opening = timeline.open(anchor);
    const matching = await peer.expectAsync('messageSync.page', (params) => params['around'] === '20');
    reset('expired-head', 'expired');
    expect(timeline.items()).toBe(rows);
    expect(restore).not.toHaveBeenCalled();
    page(matching, [wire('20'), wire('30')], { olderCursor: '20', newerCursor: '30' });
    expect(await opening).toBe(LoadResult.Success);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['20', '30']);
    expect(restore).toHaveBeenCalledOnce();
    peer.expectNone('messageSync.page');
  });

  it('keeps visible history while reloading around a scroll outside the pending sync window', async () => {
    const anchor = encodeId('20');
    const restore = vi.fn();
    let latestAnchor: SnowflakeID | undefined;
    timeline.setSyncWindow(() => ({
      around: anchor,
      scrolledTarget: () => (latestAnchor != null ? { around: latestAnchor } : undefined),
      restore,
    }));

    const initial = timeline.open(anchor);
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20'), wire('55')]);
    await initial;
    const rows = timeline.items();

    reset('expired-head', 'expired');
    const replacement = await peer.expectAsync('messageSync.page', (params) => params['around'] === '20');
    latestAnchor = encodeId('55');
    page(replacement, [wire('10'), wire('20'), wire('30')], { newerCursor: '30' });

    const rescoped = await peer.expectAsync('messageSync.page', (params) => params['around'] === '55');
    expect(timeline.items()).toBe(rows);
    expect(restore).not.toHaveBeenCalled();
    page(rescoped, [wire('50'), wire('55'), wire('60')], { olderCursor: '50' });

    await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['50', '55', '60']);
    peer.expectNone('messageSync.page');
  });

  it.each([false, true])('reconciles staged viewport rows across a sync checkpoint (reset: %s)', async (expired) => {
    const anchor = encodeId('20');
    const visibleThrough = encodeId(expired ? '50' : '40');
    const restore = vi.fn();
    const viewport = { around: anchor, scrolledTarget: () => ({ around: anchor, visibleThrough }), restore };
    timeline.setSyncWindow(() => viewport);
    const initial = timeline.open(anchor);
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')]);
    await initial;
    const retained = timeline.page();

    const opening = timeline.open(anchor, false, false, viewport);
    page(
      await peer.expectAsync('messageSync.page', (params) => params['around'] === '20'),
      [wire('10'), wire('20'), wire('30')],
      { olderCursor: '10', newerCursor: '30' },
    );
    const newer = await peer.expectAsync('messageSync.page', (params) => params['after'] === '30');
    expect(timeline.page()).toBe(retained);
    expect(restore).not.toHaveBeenCalled();
    if (expired) {
      reset('new-baseline', 'expired');
      page(newer, [wire('40')]);
      const restarted = await peer.expectAsync('messageSync.page', (params) => params['around'] === '20');
      expect(timeline.page()).toBe(retained);
      page(restarted, [wire('10'), wire('20'), { ...wire('30'), message: 'new text' }, wire('40')], {
        olderCursor: '10',
      });
    } else {
      batch('after-edit', [upsert('30', 'new text', false)]);
      page(newer, [wire('40')]);
    }
    expect(await opening).toBe(LoadResult.Success);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10', '20', '30', '40']);
    expect(timeline.items()[2].message).toBe('new text');
    expect(timeline.page()?.olderCursor).toBe(encodeId('10'));
    expect(restore).toHaveBeenCalledOnce();
    peer.expectNone('messageSync.page');
  });

  it('reopens a hidden expired window at its retained anchor on a legacy reconnect', async () => {
    timeline.setSyncWindow(() => undefined);
    const initial = timeline.open(encodeId('20'));
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')], {
      olderCursor: '10',
      newerCursor: '20',
    });
    await initial;
    reset('expired-head', 'expired');
    expect(timeline.canLoad(PageDirection.Older)).toBe(false);

    peer.authenticate();
    const reconnecting = timeline.reconnect();
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10', '20']);
    peer.expect('messages.list', { chatId, around: '20', max: 50 }).flush({
      chatSettings: settings,
      membershipMessagePolicy: testChat.membershipMessagePolicy,
      messages: [wire('20'), wire('30')],
      olderCursor: '20',
      newerCursor: '30',
    });
    for (const request of peer.match('users.getNotificationSettings')) request.flush({});
    await reconnecting;
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['20', '30']);
    expect(timeline.canLoad(PageDirection.Older)).toBe(true);
    expect(timeline.canLoad(PageDirection.Newer)).toBe(true);
  });

  it('does not replace the retained range with a page received before a reset', async () => {
    const anchor = encodeId('20');
    timeline.setSyncWindow(() => ({ around: anchor }));
    const initial = timeline.open(anchor);
    page(await peer.expectAsync('messageSync.page'), [wire('10'), wire('20')], { newerCursor: '20' });
    await initial;

    const opening = timeline.open(anchor);
    page(await peer.expectAsync('messageSync.page'), [wire('15'), wire('20')]);
    reset('new-head', 'expired');

    expect(await opening).toBe(LoadResult.Cancelled);
    expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['10', '20']);
    page(await peer.expectAsync('messageSync.page'), [wire('20'), wire('30')]);
    await vi.waitFor(() => expect(timeline.items().map(({ id }) => decodeId(id))).toEqual(['20', '30']));
  });

  it('clears a retained range when pagination reports the chat is inaccessible', async () => {
    const initial = timeline.open();
    page(await peer.expectAsync('messageSync.page'), [wire('20')], { olderCursor: '20' });
    await initial;

    const loading = timeline.load(PageDirection.Older);
    const request = await peer.expectAsync('messageSync.page');
    peer.notify('events.messageSyncPageResult', {
      requestId: request.params!['requestId'],
      chatId,
      at: null,
      page: null,
    });
    request.flush({});
    await loading;

    expect(timeline.page()).toBeUndefined();
    expect(timeline.error()).toBe(ConversationError.Open);
  });

  it.each(['visibilityChanged', 'revoked'])(
    'purges visible and retained ranges on %s and fences a delayed page',
    async (kind) => {
      const thread = TestBed.runInInjectionContext(() => new ConversationStore());
      const root = encodeId('200');
      thread.reset(testChat.id, root);
      thread.setSyncWindow(() => undefined);
      const one = timeline.open();
      page(await peer.expectAsync('messageSync.page'), [wire('101')], { olderCursor: '101' });
      await one;
      const two = thread.open();
      page(await peer.expectAsync('messageSync.page'), [wire('200')]);
      await two;
      const loading = timeline.load(PageDirection.Older);
      const delayed = await peer.expectAsync('messageSync.page');
      if (kind === 'revoked') peer.notify('events.messageSyncRevoked', { chatId });
      else reset('new visibility', kind);
      expect(timeline.items()).toEqual([]);
      expect(thread.items()).toEqual([]);
      page(delayed, [wire('50')], {}, 'baseline');
      await loading;
      if (kind === 'visibilityChanged') {
        const fresh = await peer.expectAsync('messageSync.page');
        expect(fresh.params!['threadId']).toBeUndefined();
        page(fresh, [wire('111')]);
        await vi.waitFor(() => expect(timeline.items()[0]?.id).toBe(encodeId('111')));
      } else {
        expect(timeline.error()).toBe(ConversationError.Open);
        expect(TestBed.inject(ChatStore).isAccessible(testChat.id)).toBe(false);
      }
      expect(thread.items()).toEqual([]);
    },
  );
});
