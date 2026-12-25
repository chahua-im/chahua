import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { ServerWsMessageType, type PinResponse, type ServerWsMessage } from '../../generated/models';
import { Connection, ResyncReason } from '../api/connection';
import { RpcErrorCode } from '../api/rpc-error';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { decodeId, encodeId } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';
import { mockRealtime, testChat, testMessage, testUser, wireMessage, wireUnreadState } from '../api/testing';
import type { ChatPins } from './chat-pins';
import { ChatStore } from './chat-store';

const threadId = encodeId('9007199254741005');
const otherChatId = encodeId('9007199254741020');
const pin: PinResponse = {
  id: encodeId('9007199254741010'),
  chatId: testChat.id,
  message: testMessage,
  pinnedBy: testUser.uid,
  pinnedAt: testMessage.createdAt,
};
const wirePin = { ...pin, id: decodeId(pin.id), chatId: decodeId(pin.chatId), message: wireMessage };

async function settle() {
  for (let step = 0; step < 8; step++) await Promise.resolve();
}

describe('ChatStore pins', () => {
  let conversation: ChatPins;
  let peer: RpcTestPeer;
  let scope: EnvironmentInjector;
  let events: Subject<ServerWsMessage>;
  let resync: Subject<ResyncReason | void>;

  beforeEach(() => {
    events = new Subject();
    resync = new Subject();
    TestBed.configureTestingModule({
      providers: [
        ...provideRpcTesting(),
        {
          provide: Connection,
          useValue: mockRealtime({ events$: events, resync$: resync }),
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    TestBed.inject(SessionStore).user.set(testUser);
    scope = createEnvironmentInjector([ChatStore], TestBed.inject(EnvironmentInjector));
    conversation = scope.get(ChatStore).pins(testChat.id);
  });

  afterEach(() => {
    try {
      scope.destroy();
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });

  function added(entry = pin) {
    events.next({
      type: ServerWsMessageType.pinAdded,
      payload: { chatId: testChat.id, messageId: testMessage.id, pinId: entry.id, pin: entry },
    });
  }

  function removed() {
    events.next({
      type: ServerWsMessageType.pinRemoved,
      payload: { chatId: testChat.id, messageId: testMessage.id, pinId: pin.id },
    });
  }

  async function loadPins(pins: object[] = []) {
    const loading = conversation.ensure();
    peer.expect('pins.list', { chatId: decodeId(testChat.id) }).flush({ pins: structuredClone(pins) });
    await loading;
  }

  it.each([false, true])('deduplicates pin creation and its echo (echo first: %s)', async (echoFirst) => {
    await loadPins();
    const creating = conversation.set(testMessage, true);
    await settle();
    const request = peer.expect('pins.create', { chatId: decodeId(testChat.id), messageId: decodeId(testMessage.id) });
    if (echoFirst) added();
    else {
      events.next({
        type: ServerWsMessageType.reactionUpdated,
        payload: { chatId: testChat.id, messageId: encodeId('333'), reactions: [] },
      });
    }
    request.flush(structuredClone(wirePin));
    await creating;
    if (!echoFirst) added();
    expect(conversation.items()).toEqual([pin]);
    peer.expectNone('pins.list');

    const deleting = conversation.set(testMessage, false);
    await settle();
    peer.expect('pins.delete', { chatId: decodeId(testChat.id), pinId: decodeId(pin.id) }).flush(null);
    await deleting;
    removed();
    expect(conversation.items()).toEqual([]);
  });

  it('keeps the confirmed pin intention when another user has already completed it', async () => {
    await loadPins([wirePin]);
    removed();
    await conversation.set(testMessage, false);
    expect(conversation.items()).toEqual([]);
    peer.expectNone('pins.delete');

    const replacement = { ...pin, id: encodeId('9007199254741011') };
    added(replacement);
    await conversation.set(testMessage, true);
    expect(conversation.items()).toEqual([replacement]);
    peer.expectNone('pins.create');
  });

  it('does not restore a pin removed while its create response was still in flight', async () => {
    await loadPins();
    const creating = conversation.set(testMessage, true);
    await settle();
    const request = peer.expect('pins.create', { chatId: decodeId(testChat.id), messageId: decodeId(testMessage.id) });
    added();
    removed();
    request.flush(structuredClone(wirePin));
    await creating;
    expect(conversation.items()).toEqual([]);
    peer.expectNone('pins.list');
  });

  it('keeps chat and thread pin scopes separate and applies all thread pin mutations', async () => {
    conversation = scope.get(ChatStore).pins(testChat.id, threadId);
    const threadParams = { chatId: decodeId(testChat.id), threadRootId: decodeId(threadId) };
    const loading = conversation.ensure();
    peer.expect('pins.listForThread', threadParams).flush({ pins: [] });
    await loading;
    added();
    events.next({
      type: ServerWsMessageType.threadPinAdded,
      payload: { chatId: otherChatId, threadRootId: threadId, messageId: testMessage.id, pinId: pin.id, pin },
    });
    expect(conversation.items()).toEqual([]);

    const creating = conversation.set(testMessage, true);
    await settle();
    peer.expect('pins.createForThread', { ...threadParams, messageId: decodeId(testMessage.id) }).flush({
      ...structuredClone(wirePin),
      threadRootId: decodeId(threadId),
    });
    await creating;
    expect(conversation.get(testMessage.id)?.threadRootId).toBe(threadId);
    const threadPin = { ...pin, threadRootId: threadId };
    events.next({
      type: ServerWsMessageType.threadPinAdded,
      payload: {
        chatId: testChat.id,
        threadRootId: threadId,
        messageId: testMessage.id,
        pinId: pin.id,
        pin: threadPin,
      },
    });
    expect(conversation.items()).toEqual([threadPin]);

    const deleting = conversation.set(testMessage, false);
    await settle();
    peer.expect('pins.deleteForThread', { ...threadParams, pinId: decodeId(pin.id) }).flush(null);
    await deleting;
    events.next({
      type: ServerWsMessageType.threadPinRemoved,
      payload: { chatId: testChat.id, threadRootId: threadId, messageId: testMessage.id, pinId: pin.id },
    });
    expect(conversation.items()).toEqual([]);
  });

  it('does not apply a pin mutation to the new context after navigation', async () => {
    await loadPins();
    const creating = conversation.set(testMessage, true);
    await settle();
    const request = peer.expect('pins.create', { chatId: decodeId(testChat.id), messageId: decodeId(testMessage.id) });
    conversation = scope.get(ChatStore).pins(otherChatId);
    request.flush(structuredClone(wirePin));
    await creating;
    expect(conversation.items()).toEqual([]);
    peer.expectNone('pins.list');
  });

  it('shares the pin lookup and refreshes after reconnect without dropping the displayed pins', async () => {
    const pending = conversation.ensure();
    expect(conversation.ensure()).toBe(pending);
    expect(conversation.loading()).toBe(true);
    peer.expect('pins.list', { chatId: decodeId(testChat.id) }).flush({ pins: [structuredClone(wirePin)] });
    await pending;
    expect(conversation.loading()).toBe(false);
    expect(conversation.get(testMessage.id)).toEqual(pin);
    await conversation.ensure();
    peer.expectNone('pins.list');

    resync.next(ResyncReason.Foreground);
    await conversation.ensure();
    peer.expectNone('pins.list');
    expect(conversation.items()).toEqual([pin]);

    resync.next(ResyncReason.Connected);
    peer.expect('users.getNotificationSettings').flush(testUser);
    expect(conversation.items()).toEqual([pin]);
    await loadPins();
    expect(conversation.items()).toEqual([]);
  });

  it('merges the last broadcast into a delayed snapshot and puts new pins before manual ranks', async () => {
    const earlier = encodeId('91');
    const later = encodeId('92');
    const loading = conversation.ensure();
    const held = peer.expect('pins.list');
    const order = (pinIds: (typeof pin.id)[]) =>
      events.next({
        type: ServerWsMessageType.pinsReordered,
        payload: { chatId: testChat.id, pinIds },
      });
    order([later, pin.id, earlier]);
    order([earlier, pin.id, later]);
    added({ ...pin, id: later, message: { ...testMessage, id: encodeId('51') } });
    held.flush({ pins: [structuredClone(wirePin), { ...wirePin, id: '91', message: { ...wireMessage, id: '52' } }] });
    await loading;
    expect(conversation.visible().map((p) => p.id)).toEqual([earlier, pin.id, later]);
    const fresh = encodeId('93');
    added({ ...pin, id: fresh, message: { ...testMessage, id: encodeId('1') }, pinnedAt: '2026-11-03T04:00:00Z' });
    expect(conversation.visible().map((p) => p.id)).toEqual([fresh, earlier, pin.id, later]);
    expect(conversation.lastAddedId()).toBe(fresh);
    removed();
    expect(conversation.visible().map((p) => p.id)).toEqual([fresh, earlier, later]);
    peer.expectNone('pins.list');
  });

  it('accepts a fresh order after reconnect even if the last live order differs', async () => {
    const second = { ...wirePin, id: '91', message: { ...wireMessage, id: '52' } };
    await loadPins([wirePin, second]);
    events.next({
      type: ServerWsMessageType.pinsReordered,
      payload: {
        chatId: testChat.id,
        pinIds: [encodeId('91'), pin.id],
      },
    });
    expect(conversation.visible()[0].id).toBe(encodeId('91'));
    conversation.invalidate();
    await loadPins([
      { ...wirePin, sortOrder: 1 },
      { ...second, sortOrder: 2 },
    ]);
    expect(conversation.visible()[0].id).toBe(pin.id);
  });

  it('preserves newer orders when a previous save completes late and ignores a response after a purge', async () => {
    const second = { ...wirePin, id: '91', message: { ...wireMessage, id: '52' } };
    await loadPins([wirePin, second]);
    const reversed = [encodeId('91'), pin.id];
    const saving = conversation.reorder(reversed);
    const held = peer.expect('pins.reorder');
    events.next({
      type: ServerWsMessageType.pinsReordered,
      payload: {
        chatId: testChat.id,
        pinIds: [pin.id, encodeId('91')],
      },
    });
    held.flush({ chatId: wirePin.chatId, pinIds: ['91', wirePin.id] });
    await saving;
    expect(conversation.visible().map((p) => p.id)).toEqual([pin.id, encodeId('91')]);
    const next = conversation.reorder(reversed);
    const purged = peer.expect('pins.reorder');
    conversation.clear();
    purged.flush({ chatId: wirePin.chatId, pinIds: ['91', wirePin.id] });
    await next;
    await loadPins([wirePin, second]);
    expect(conversation.visible().map((p) => p.id)).toEqual([pin.id, encodeId('91')]);
  });

  it('replays additions and removals received while the pin list is loading', async () => {
    const pending = conversation.ensure();
    const stale = peer.expect('pins.list', { chatId: decodeId(testChat.id) });
    added();
    expect(conversation.items()).toEqual([pin]);
    removed();
    added();
    expect(conversation.items()).toEqual([]);
    stale.flush({ pins: [structuredClone(wirePin)] });
    await pending;
    expect(conversation.items()).toEqual([]);
    peer.expectNone('pins.list');
  });

  it.each([false, true])(
    'only revalidates a conflicting edit during a pin list read (already included: %s)',
    async (included) => {
      await loadPins([wirePin]);
      conversation.invalidate();
      const pending = conversation.ensure();
      const held = peer.expect('pins.list', { chatId: decodeId(testChat.id) });
      events.next({
        type: ServerWsMessageType.messageUpdated,
        payload: { ...testMessage, message: '第二版', isEdited: true },
      });
      expect(conversation.get(testMessage.id)?.message.message).toBe('第二版');
      const expected = included ? '第二版' : '第三版';
      const latest = { ...wirePin, message: { ...wireMessage, message: expected, isEdited: true } };
      held.flush({ pins: [latest] });
      if (!included) {
        const refresh = await peer.expectAsync('pins.list', { chatId: decodeId(testChat.id) });
        expect(conversation.get(testMessage.id)?.message.message).toBe('第二版');
        refresh.flush({ pins: [latest] });
      }
      await pending;
      expect(conversation.get(testMessage.id)?.message.message).toBe(expected);
      peer.expectNone('pins.list');
    },
  );

  it('keeps the account reaction state from the list when a remote pin echo is also received', async () => {
    const pending = conversation.ensure();
    const held = peer.expect('pins.list', { chatId: decodeId(testChat.id) });
    const reaction = { emoji: '👍', count: 1 };
    events.next({
      type: ServerWsMessageType.pinAdded,
      payload: {
        chatId: testChat.id,
        messageId: testMessage.id,
        pinId: pin.id,
        pin: {
          ...pin,
          pinnedBy: 2,
          message: {
            ...testMessage,
            reactions: [{ ...reaction, reactedByMe: true, reactors: [{ uid: 2 }] }],
          },
        },
      },
    });
    expect(conversation.get(testMessage.id)?.message.reactions[0].reactedByMe).toBe(false);
    held.flush({
      pins: [
        {
          ...wirePin,
          pinnedBy: 2,
          message: {
            ...wireMessage,
            reactions: [{ ...reaction, reactedByMe: true, reactors: [{ uid: testUser.uid }] }],
          },
        },
      ],
    });
    await pending;
    expect(conversation.get(testMessage.id)?.message.reactions[0].reactedByMe).toBe(true);
    peer.expectNone('pins.list');
  });

  it.each([false, true])('redacts pinned replies without refetching for a recall (in flight: %s)', async (loading) => {
    const quoteId = '9007199254741001';
    const replyPin = { ...wirePin, message: { ...wireMessage, replyToMessage: { ...wireMessage, id: quoteId } } };
    if (!loading) await loadPins([replyPin]);
    const pending = conversation.ensure();
    const request = loading ? peer.expect('pins.list', { chatId: decodeId(testChat.id) }) : undefined;
    events.next({
      type: ServerWsMessageType.reactionUpdated,
      payload: { chatId: testChat.id, messageId: encodeId('333'), reactions: [] },
    });
    if (loading) {
      events.next({
        type: ServerWsMessageType.messagesBulkDeleted,
        payload: { chatId: testChat.id, messageIds: [encodeId(quoteId)] },
      });
    } else {
      events.next({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...testMessage, id: encodeId(quoteId), isDeleted: true },
      });
    }
    request?.flush({ pins: [replyPin] });
    await pending;
    expect(conversation.get(testMessage.id)?.message.replyToMessage).toMatchObject({
      id: encodeId(quoteId),
      isDeleted: true,
      message: undefined,
    });
    peer.expectNone('pins.list');
  });

  it('does not let an earlier context reply replace or clear the new context loading state', async () => {
    const previous = conversation.ensure();
    const stale = peer.expect('pins.list', { chatId: decodeId(testChat.id) });
    conversation = scope.get(ChatStore).pins(otherChatId);
    const current = conversation.ensure();
    const next = peer.expect('pins.list', { chatId: decodeId(otherChatId) });
    stale.flush({ pins: [structuredClone(wirePin)] });
    await previous;
    expect(conversation.loading()).toBe(true);
    expect(conversation.items()).toEqual([]);
    next.flush({ pins: [] });
    await current;
    expect(conversation.loading()).toBe(false);
  });

  it('shares loaded pins across page owners without a timeline or a second request', async () => {
    const shared = scope.get(ChatStore).pins(testChat.id);
    expect(shared).toBe(conversation);
    await loadPins([wirePin]);
    await shared.ensure();
    expect(shared.items()).toEqual([pin]);
    peer.expectNone('pins.list');
  });

  it('recovers from pin lookup failure and ignores a real late retry reply after destruction', async () => {
    const pending = conversation.ensure();
    const failure = expect(pending).rejects.toBeDefined();
    peer.expect('pins.list', { chatId: decodeId(testChat.id) }).error(RpcErrorCode.Unavailable);
    await failure;
    expect(conversation.loading()).toBe(false);
    const retry = conversation.ensure();
    const cancelled = expect(retry).rejects.toBeDefined();
    const request = peer.expect('pins.list', { chatId: decodeId(testChat.id) });
    scope.destroy();
    request.flush({ pins: [structuredClone(wirePin)] });
    await cancelled;
    scope = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
  });
  it('clears revoked pin scopes and fences held replies and events without affecting other scopes', async () => {
    const store = scope.get(ChatStore);
    const thread = store.pins(testChat.id, threadId);
    const other = store.pins(otherChatId);
    store.watchReadStates([{ chatId: testChat.id }, { chatId: testChat.id, threadId }]);
    TestBed.tick();
    async function publish(accessible: boolean, scopeThreadId?: typeof threadId) {
      store.unreadSync.invalidate({ chatId: testChat.id, threadId: scopeThreadId });
      const request = await peer.expectAsync('chats.getUnreadStates');
      const refs = request.params?.['conversations'] as { chatId: string; threadId?: string }[];
      request.flush({
        sharedRevision: '1',
        personalRevision: '1',
        states: refs
          .filter((ref) => accessible || ref.threadId !== (scopeThreadId && decodeId(scopeThreadId)))
          .map((ref) => wireUnreadState(ref)),
      });
    }
    await publish(true, threadId);
    await loadPins([wirePin]);
    const threadLoading = thread.ensure();
    const held = peer.expect('pins.listForThread', { chatId: decodeId(testChat.id), threadRootId: decodeId(threadId) });
    const otherLoading = other.ensure();
    peer.expect('pins.list', { chatId: decodeId(otherChatId) }).flush({ pins: [structuredClone(wirePin)] });
    await otherLoading;
    await publish(false, threadId);
    held.flush({ pins: [structuredClone(wirePin)] });
    await threadLoading;
    events.next({
      type: ServerWsMessageType.threadPinAdded,
      payload: { chatId: testChat.id, threadRootId: threadId, messageId: testMessage.id, pinId: pin.id, pin },
    });
    expect(thread.items()).toEqual([]);
    expect(conversation.items()).toEqual([pin]);
    expect(other.items()).toEqual([pin]);
    conversation.invalidate();
    const oldLoading = conversation.ensure();
    const oldPins = peer.expect('pins.list', { chatId: decodeId(testChat.id) });
    await publish(false);
    expect(conversation.items()).toEqual([]);
    expect(other.items()).toEqual([pin]);
    added();
    expect(conversation.items()).toEqual([]);
    await publish(true);
    oldPins.flush({ pins: [structuredClone(wirePin)] });
    await oldLoading;
    expect(conversation.items()).toEqual([]);
    const refreshed = conversation.ensure();
    peer.expect('pins.list', { chatId: decodeId(testChat.id) }).flush({ pins: [structuredClone(wirePin)] });
    await refreshed;
    expect(conversation.items()).toEqual([pin]);
  });

  it('applies remote changes to pinned messages while retaining personal reaction state', async () => {
    await loadPins([
      {
        ...wirePin,
        message: { ...structuredClone(wireMessage), reactions: [{ emoji: '👍', count: 1, reactedByMe: true }] },
      },
    ]);
    events.next({
      type: ServerWsMessageType.reactionUpdated,
      payload: { chatId: testChat.id, messageId: testMessage.id, reactions: [{ emoji: '👍', count: 2 }] },
    });
    expect(conversation.get(testMessage.id)?.message.reactions[0]).toMatchObject({ count: 2, reactedByMe: true });
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, message: '更新后的置顶内容', reactions: [{ emoji: '👍', count: 2 }] },
    });
    expect(conversation.get(testMessage.id)?.message.message).toBe('更新后的置顶内容');
    expect(conversation.get(testMessage.id)?.message.reactions[0].reactedByMe).toBe(true);
    events.next({
      type: ServerWsMessageType.messagesBulkDeleted,
      payload: { chatId: testChat.id, messageIds: [testMessage.id] },
    });
    expect(conversation.get(testMessage.id)?.message).toMatchObject({
      isDeleted: true,
      message: undefined,
      attachments: [],
      mentions: [],
      sticker: undefined,
    });
  });
});
