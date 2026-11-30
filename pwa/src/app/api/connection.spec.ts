import { RpcErrorCode } from './rpc-error';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { provideChahuaBaseUrl } from '../../generated/endpoints/chahua.base-url';
import { LinkPreviewStatus, MessageType, SystemMessageKind, ServerWsMessageType } from '../../generated/models';
import { RpcTestPeer, provideRpcTesting } from './rpc-testing';
import { Connection, ResyncReason } from './connection';
import { testChat, testMessage, wireChat, wireMessage } from './testing';

describe('Connection', () => {
  let peer: RpcTestPeer;
  let connection: Connection;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideChahuaBaseUrl('/_api'), provideRpcTesting()],
    });
    peer = TestBed.inject(RpcTestPeer);
    connection = TestBed.inject(Connection);
  });

  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('uses the delivered pin summary and clears it for a target already recalled, without a lookup', () => {
    const messages = vi.fn();
    connection.messages$.subscribe(messages);
    peer.authenticate();
    const target = { ...wireMessage, id: '101', replyRootId: '100', mentions: [] };
    const notice = {
      ...wireMessage,
      messageType: MessageType.system,
      systemKind: SystemMessageKind.message_pinned,
      systemLinks: { messageId: target.id },
    };
    const pin = (id: string) =>
      peer.notify('events.message', { ...notice, id, pinTargetPreview: { ...target, message: '周五' } });
    peer.notify('events.messageUpdated', { ...target, message: '周六' });
    pin('102');
    expect(messages.mock.lastCall?.[0].pinTargetPreview.message).toBe('周五');
    peer.notify('events.messagesBulkDeleted', { chatId: wireChat.id, messageIds: [target.id] });
    pin('103');
    expect(messages.mock.lastCall?.[0].pinTargetPreview).toBeUndefined();
    peer.expectNone('messages.get');
  });

  it('translates decoded RPC notifications and acknowledges typed watch scopes', () => {
    const messages = vi.fn();
    const events = vi.fn();
    const resync = vi.fn();
    connection.messages$.subscribe(messages);
    connection.events$.subscribe(events);
    connection.resync$.subscribe(resync);

    peer.authenticate();
    expect(connection.connected()).toBe(true);
    expect(resync).toHaveBeenCalledWith(ResyncReason.Connected);

    connection.watchPresence(7, [2], [testChat.id]);
    peer.expect('presence.watch', { requestId: 7, userIds: [2], chatIds: [wireChat.id] }).flush(null);
    connection.watchConversationUnread(
      8,
      [
        {
          key: 'custom',
          selector: {
            include: [{ chatId: testChat.id, threadId: testMessage.id }],
            exclude: [{ chatId: testChat.id }],
          },
        },
      ],
      true,
    );
    peer
      .expect('conversations.watchUnread', {
        requestId: 8,
        appBadge: true,
        views: [
          {
            key: 'custom',
            selector: {
              include: [{ chatId: wireChat.id, threadId: wireMessage.id }],
              exclude: [{ chatId: wireChat.id }],
            },
          },
        ],
      })
      .flush(null);
    connection.watchConversationStates(9, [{ chatId: testChat.id, threadId: testMessage.id }]);
    peer
      .expect('conversations.watchStates', {
        requestId: 9,
        conversations: [{ chatId: wireChat.id, threadId: wireMessage.id }],
      })
      .flush(null);

    peer.notify('events.conversationStates', {
      requestId: 9,
      full: true,
      states: [
        {
          chatId: wireChat.id,
          threadId: wireMessage.id,
          lastReadMessageId: wireMessage.id,
          accessible: true,
          unreadCount: 0,
          unreadMentions: 0,
          unreadReactions: 0,
        },
      ],
    });
    peer.notify('events.message', wireMessage);
    peer.notify('events.messagesBulkDeleted', { chatId: wireChat.id, messageIds: [wireMessage.id] });
    peer.notify('events.chatMembershipChanged', { chatId: wireChat.id });
    peer.notify('events.chatArchiveStateChanged', { chatId: wireChat.id, archived: false, mutedUntil: null });
    peer.notify('events.unknown', { ignored: true });

    expect(events).toHaveBeenNthCalledWith(1, {
      type: ServerWsMessageType.conversationStates,
      payload: expect.objectContaining({
        states: [
          expect.objectContaining({
            chatId: testChat.id,
            threadId: testMessage.id,
            lastReadMessageId: testMessage.id,
          }),
        ],
      }),
    });
    expect(messages).toHaveBeenCalledWith(testMessage);
    expect(events).toHaveBeenNthCalledWith(3, {
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [testMessage.id] },
    });
    expect(events).toHaveBeenNthCalledWith(4, {
      type: ServerWsMessageType.chatMembershipChanged,
      payload: { chatId: testChat.id },
    });
    expect(events).toHaveBeenLastCalledWith({
      type: ServerWsMessageType.chatArchiveStateChanged,
      payload: { chatId: testChat.id, archived: false, mutedUntil: null },
    });
  });

  it('decodes coherent main unread chat IDs and account settings events', () => {
    const events = vi.fn();
    connection.events$.subscribe(events);
    peer.authenticate();
    peer.notify('events.conversationUnread', {
      requestId: 1,
      full: true,
      summaries: [],
      appBadgeCount: 1000,
      mainUnread: {
        showUnreadMessageCount: true,
        chats: [{ chatId: wireChat.id, unreadCount: 1000 }],
      },
    });
    expect(events).toHaveBeenLastCalledWith({
      type: ServerWsMessageType.conversationUnread,
      payload: {
        requestId: 1,
        full: true,
        summaries: [],
        appBadgeCount: 1000,
        mainUnread: {
          showUnreadMessageCount: true,
          chats: [{ chatId: testChat.id, unreadCount: 1000 }],
        },
      },
    });
    peer.notify('events.chatSettingsChanged', { showMembershipMessages: false, showUnreadMessageCount: true });
    expect(events).toHaveBeenLastCalledWith({
      type: ServerWsMessageType.chatSettingsChanged,
      payload: { showMembershipMessages: false, showUnreadMessageCount: true },
    });
  });

  it('ignores a send response delivered after the recall notification', () => {
    const messages = vi.fn();
    connection.messages$.subscribe(messages);
    connection.acceptChange({ type: ServerWsMessageType.messageDeleted, payload: { ...testMessage, isDeleted: true } });
    connection.accept(testMessage);
    expect(messages).not.toHaveBeenCalled();
  });

  it('delivers distinct edited and deleted notifications after the original message echo is deduplicated', () => {
    const messages = vi.fn();
    const changes = vi.fn();
    connection.messages$.subscribe(messages);
    connection.changes$.subscribe(changes);

    peer.authenticate();
    connection.accept(testMessage);
    peer.notify('events.message', wireMessage);
    peer.notify('events.messageUpdated', { ...wireMessage, message: 'edited' });
    peer.notify('events.messageDeleted', { ...wireMessage, isDeleted: true });

    expect(messages).toHaveBeenCalledOnce();
    expect(changes).toHaveBeenCalledTimes(2);
    expect(changes).toHaveBeenNthCalledWith(1, {
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, message: 'edited' },
    });
    expect(changes).toHaveBeenNthCalledWith(2, {
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, isDeleted: true },
    });
  });

  it.each(['events.messageDeleted', 'events.messagesBulkDeleted'] as const)(
    'keeps %s ahead of late message snapshots across a reconnect',
    (method) => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const changes = vi.fn();
      const events = vi.fn();
      connection.changes$.subscribe(changes);
      connection.events$.subscribe(events);
      const metadata = {
        linkPreviews: [{ url: 'https://example.test/', title: 'Late preview', status: LinkPreviewStatus.ready }],
      };
      const lateEdit = {
        type: ServerWsMessageType.messageUpdated,
        payload: { ...testMessage, metadata },
      } as const;

      peer.authenticate();
      if (method === 'events.messageDeleted') peer.notify(method, { ...wireMessage, isDeleted: true });
      else peer.notify(method, { chatId: wireChat.id, messageIds: [wireMessage.id], complete: true });
      expect(changes).toHaveBeenCalledOnce();
      expect(events).toHaveBeenCalledOnce();

      peer.notify('events.messageUpdated', { ...wireMessage, metadata });
      peer.disconnect();
      vi.advanceTimersByTime(1_000);
      peer.open();
      peer.expect('session.open').flush({
        protocolVersion: 1,
        authenticated: true,
        uid: 1,
        clientId: 'fixture-client',
      });
      connection.acceptChange(lateEdit);
      expect(changes).toHaveBeenCalledOnce();
      expect(events).toHaveBeenCalledOnce();

      const tombstone = { ...testMessage, isDeleted: true, message: undefined };
      connection.acceptChange({ type: ServerWsMessageType.messageUpdated, payload: tombstone });
      expect(changes).toHaveBeenLastCalledWith({ type: ServerWsMessageType.messageUpdated, payload: tombstone });
      connection.reset();
      connection.acceptChange(lateEdit);
      expect(changes).toHaveBeenLastCalledWith(lateEdit);
    },
  );

  it('emits Foreground resync only while the transport is authenticated', () => {
    vi.useFakeTimers();
    let hidden = true;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    const resync = vi.fn();
    connection.resync$.subscribe(resync);

    peer.authenticate();
    resync.mockClear();
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(resync).toHaveBeenCalledWith(ResyncReason.Foreground);

    peer.disconnect();
    resync.mockClear();
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(resync).not.toHaveBeenCalled();
  });
  it('emits one Connected resync for each authenticated bind and resets message deduplication on account change', () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const resync = vi.fn();
    const messages = vi.fn();
    connection.resync$.subscribe(resync);
    connection.messages$.subscribe(messages);

    peer.authenticate();
    connection.reset();
    connection.accept(testMessage);
    connection.reset();
    connection.accept(testMessage);
    expect(messages).toHaveBeenCalledTimes(2);

    peer.disconnect();
    vi.advanceTimersByTime(1_000);
    peer.open();
    peer.expect('session.open').flush({
      protocolVersion: 1,
      authenticated: true,
      uid: 1,
      clientId: 'fixture-client',
    });

    expect(resync).toHaveBeenCalledTimes(2);
  });
  it.each(['presence.watch', 'conversations.watchStates', 'conversations.watchUnread'] as const)(
    'retries only the latest %s scope, including clearing the scope',
    (method) => {
      vi.useFakeTimers();
      peer.authenticate();
      const failed = vi.fn();
      const watch = (requestId: number) => {
        if (method === 'presence.watch') connection.watchPresence(requestId, [], [], failed);
        else if (method === 'conversations.watchStates') connection.watchConversationStates(requestId, [], failed);
        else connection.watchConversationUnread(requestId, [], false, failed);
      };
      watch(1);
      peer.expect(method).error(RpcErrorCode.Unavailable);
      expect(failed).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1_000);
      peer.expect(method, (params) => params['requestId'] === 1).error(RpcErrorCode.Internal);
      watch(2);
      peer.expect(method, (params) => params['requestId'] === 2).flush(null);
      vi.advanceTimersByTime(30_000);
      peer.expectNone(method);
    },
  );

  it.each([RpcErrorCode.Forbidden, RpcErrorCode.InvalidParams])(
    'reports permanent watch failure without retrying: %s',
    (code) => {
      vi.useFakeTimers();
      peer.authenticate();
      const failed = vi.fn();
      connection.watchPresence(1, [2], [], failed);
      peer.expect('presence.watch').error(code);
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code }));
      vi.advanceTimersByTime(120_000);
      peer.expectNone('presence.watch');
    },
  );

  it.each(['disconnect', 'account', 'destroy'])('cancels watch retries on %s', (reason) => {
    vi.useFakeTimers();
    peer.authenticate();
    connection.watchPresence(1, [2], []);
    peer.expect('presence.watch').error(RpcErrorCode.Unavailable);
    if (reason === 'disconnect') peer.disconnect();
    else if (reason === 'account') connection.reset();
    else TestBed.resetTestingModule();
    vi.advanceTimersByTime(10_000);
    peer.expectNone('presence.watch');
  });
});
