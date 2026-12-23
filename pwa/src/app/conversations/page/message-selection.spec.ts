import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { MessageType } from '../../../generated/models';
import { Connection } from '../../api/connection';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { ForwardSelectionError } from '../../messages/forwarding';
import { MessageActions } from '../../messages/message-actions';
import { MessageOutbox } from '../../messages/message-outbox';
import { SessionStore } from '../../session/session-store';
import { ConversationNavigation } from '../conversation-navigation';
import { ConversationStore } from '../conversation-store';
import { MessageSelection } from './message-selection';
import { ConversationPosition } from './position';
import { ConversationScope } from './scope';
import { ConversationTimeline } from './timeline';

describe('MessageSelection', () => {
  const second = { ...testMessage, id: encodeId('902'), clientGeneratedId: 'second' };
  let realtime: ReturnType<typeof mockRealtime>;
  let peer: RpcTestPeer;
  let outbox: MessageOutbox;
  let selection: MessageSelection;

  beforeEach(() => {
    realtime = mockRealtime();
    TestBed.configureTestingModule({
      providers: [
        ...provideRpcTesting(),
        MessageActions,
        { provide: Connection, useValue: realtime },
        { provide: SessionStore, useValue: { user: signal(testUser) } },
        { provide: BlockedGroupMessages, useValue: { enabled: () => false } },
        { provide: ConversationNavigation, useValue: { isOpen: () => true } },
        { provide: ConversationStore, useValue: {} },
        { provide: ConversationPosition, useValue: {} },
        { provide: ConversationTimeline, useValue: {} },
        {
          provide: ChatStore,
          useValue: {
            conversationInfo: () => testChat,
            groupChatWriteDisabled: () => false,
            groupChatWriteRestricted: () => false,
          },
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    outbox = TestBed.inject(MessageOutbox);
    outbox.retainConversation(testChat.id);
    selection = TestBed.runInInjectionContext(() => {
      const scope = new ConversationScope(signal(testChat.id), signal(undefined), signal(undefined));
      scope.active.set(true);
      return new MessageSelection(
        { messageElements: signal([]) },
        scope,
        TestBed.inject(ConversationTimeline),
        TestBed.inject(ConversationPosition),
        async () => undefined,
      );
    });
  });

  afterEach(() => peer.verify());

  function recallSelection() {
    selection.recallSelection();
    return selection.confirmRecallSelection(new CustomEvent('dismiss', { detail: { role: 'confirm' } }));
  }

  function batch(...messageIds: string[]) {
    return peer.expect('messages.deleteMany', { chatId: wireChat.id, messageIds });
  }

  async function acknowledgedSelection(messageType = MessageType.text) {
    const item = outbox.enqueue(testChat.id, undefined, 'queued', { messageType, attachmentIds: [] });
    peer
      .expect('messages.send', (params) => params['chatId'] === wireChat.id)
      .flush({
        ...wireMessage,
        id: '901',
        messageType,
        clientGeneratedId: item.clientGeneratedId,
      });
    await item.operation;
    selection.beginSelection(item);
    return item;
  }

  it('allows a selected invite to be forwarded only as part of a merge', () => {
    const invite = { ...testMessage, id: encodeId('902'), messageType: MessageType.invite };
    selection.beginSelection(invite);
    selection.forwardSelection();
    expect(selection.forwardSources()).toEqual([]);
    expect(selection.forwardError()).toBe(ForwardSelectionError.Unavailable);
    expect(selection.selectedMessages().get(invite.id)).toBe(invite);

    selection.toggleSelection(testMessage);
    selection.forwardSelection();
    expect(selection.forwardSources()).toEqual([invite, testMessage]);
    expect(selection.forwardError()).toBeUndefined();
  });

  it('preserves the entire selection when a batch is rejected', async () => {
    selection.beginSelection(testMessage);
    selection.toggleSelection(second);
    const recall = recallSelection();
    batch(wireMessage.id, '902').error(RpcErrorCode.Forbidden);
    await recall;
    expect(selection.recallResult()).toEqual({ succeeded: 0, failed: 2 });
    expect(selection.selectedMessages().size).toBe(2);
  });

  it('does not let a late batch response change a new selection', async () => {
    selection.beginSelection(testMessage);
    const recall = recallSelection();
    const request = batch(wireMessage.id);
    selection.cancelSelection();
    selection.beginSelection(second);
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect([...selection.selectedMessages().values()]).toEqual([second]);
    expect(selection.recallResult()).toBeUndefined();
    expect(selection.recalling()).toBe(false);
  });

  it('keeps a rejected queued recall selected and reports success only after a successful retry', async () => {
    const item = await acknowledgedSelection();
    const recall = recallSelection();
    await Promise.resolve();
    batch('901').error(RpcErrorCode.Forbidden);
    await recall;
    expect(selection.recallResult()).toEqual({ succeeded: 0, failed: 1 });
    expect(selection.selectedMessages().size).toBe(1);
    expect(selection.canRecallSelection()).toBe(true);
    expect(item.cancelled()).toBe(false);
    const retry = recallSelection();
    await Promise.resolve();
    batch('901').flush({ chatId: wireChat.id, messageIds: ['901'], complete: true, threadRootIds: [] });
    await retry;
    expect(selection.recallResult()).toEqual({ succeeded: 1, failed: 0 });
    expect(selection.selecting()).toBe(false);
  });

  it('waits for selected audio publication and then confirms its server deletion', async () => {
    const item = await acknowledgedSelection(MessageType.audio);
    const recall = recallSelection();
    await Promise.resolve();
    expect(selection.recalling()).toBe(true);
    expect(selection.recallResult()).toBeUndefined();
    expect(item.cancelled()).toBe(false);
    peer.expectNone('messages.deleteMany');
    peer.expectNone('messages.delete');
    realtime.accept(item.confirmed()!);
    await Promise.resolve();
    (await peer.expectAsync('messages.deleteMany', { chatId: wireChat.id, messageIds: ['901'] })).flush({
      chatId: wireChat.id,
      messageIds: ['901'],
      complete: true,
      threadRootIds: [],
    });
    await recall;
    expect(selection.recallResult()).toEqual({ succeeded: 1, failed: 0 });
  });

  it('does not issue a late bulk recall after leaving a selection that waits for audio publication', async () => {
    const item = await acknowledgedSelection(MessageType.audio);
    const recall = recallSelection();
    selection.cancelSelection();
    realtime.accept(item.confirmed()!);
    await recall;
    peer.expectNone('messages.deleteMany');
    peer.expectNone('messages.delete');
    expect(selection.recallResult()).toBeUndefined();
    expect(item.cancelled()).toBe(false);
  });

  it('batches published audio with other selected messages and skips remote recalls during the wait', async () => {
    const item = await acknowledgedSelection(MessageType.audio);
    selection.toggleSelection(testMessage);
    const other = { ...testMessage, id: encodeId('903'), clientGeneratedId: 'other-selected' };
    selection.toggleSelection(other);
    const recall = recallSelection();
    peer.expectNone('messages.deleteMany');
    selection.removeRecalled(new Set([other.id]));
    realtime.accept(item.confirmed()!);
    await Promise.resolve();
    const request = await peer.expectAsync('messages.deleteMany', (params) => params['chatId'] === wireChat.id);
    expect(request.params).toEqual({ chatId: wireChat.id, messageIds: ['901', wireMessage.id] });
    request.flush({ chatId: wireChat.id, messageIds: ['901', wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect(selection.recallResult()).toEqual({ succeeded: 2, failed: 0 });
    expect(selection.selecting()).toBe(false);
  });

  it('keeps an audio publication failure selected while recalling the ready messages in one batch', async () => {
    const item = await acknowledgedSelection(MessageType.audio);
    vi.spyOn(outbox, 'waitForPublication').mockRejectedValue(new Error('publication timeout'));
    selection.toggleSelection(testMessage);
    const recall = recallSelection();
    await Promise.resolve();
    const request = batch(wireMessage.id);
    request.flush({ chatId: wireChat.id, messageIds: [wireMessage.id], complete: true, threadRootIds: [] });
    await recall;
    expect(selection.recallResult()).toEqual({ succeeded: 1, failed: 1 });
    expect([...selection.selectedMessages().values()]).toEqual([item]);
    expect(item.cancelled()).toBe(false);
  });
});
