import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  AttachmentUploadPurpose,
  LinkPreviewStatus,
  LinkPreviewInputStatus,
  MessageType,
  SpeakingMode,
  ServerWsMessageType,
  type MessageResponse,
  type ServerWsMessage,
} from '../../generated/models';
import { Connection } from '../api/connection';
import { ToastController } from '@ionic/angular';
import { RpcErrorCode } from '../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../api/rpc-testing';
import { RpcConnectionFailure, RpcTransport } from '../api/rpc-transport';
import { decodeId, encodeId, type SnowflakeID } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireMessage } from '../api/testing';
import { ChatStore } from '../chats/chat-store';
import { SessionStore } from '../session/session-store';
import { MediaReveals } from './media-reveals';
import { MessageDelivery } from './message-delivery';
import { MessageOutbox } from './message-outbox';
import { UploadStatus, type AttachmentUpload } from './upload';

const text = { messageType: MessageType.text, attachmentIds: [] };
const chatId = decodeId(testChat.id);

function wireAccepted(clientGeneratedId: string, id = '9007199254741100', message?: string) {
  return { ...wireMessage, id, clientGeneratedId, ...(message === undefined ? {} : { message }) };
}

describe('MessageOutbox', () => {
  let outbox: MessageOutbox;
  let leaveConversation: () => void;
  let peer: RpcTestPeer;
  let live: Subject<MessageResponse>;
  let resync: Subject<void>;
  let events: Subject<ServerWsMessage>;
  let realtime: ReturnType<typeof mockRealtime>;
  let session: { user: WritableSignal<typeof testUser | undefined> };

  beforeEach(() => {
    events = new Subject();
    live = new Subject();
    resync = new Subject();
    session = { user: signal<typeof testUser | undefined>(testUser) };
    realtime = mockRealtime({ messages$: live, resync$: resync, events$: events });
    TestBed.configureTestingModule({
      providers: [
        ...provideRpcTesting(),
        { provide: Connection, useValue: realtime },
        { provide: SessionStore, useValue: session },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    outbox = TestBed.inject(MessageOutbox);
    leaveConversation = outbox.retainConversation(testChat.id);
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

  function accepted(item: { clientGeneratedId: string }, index = 0, message?: string) {
    return wireAccepted(item.clientGeneratedId, String(9007199254741100n + BigInt(index)), message);
  }

  function upload() {
    let finish!: (id: SnowflakeID | undefined) => void;
    const result = new Promise<SnowflakeID | undefined>((resolve) => (finish = resolve));
    const item = {
      file: new File(['data'], 'photo.jpg', { type: 'image/jpeg' }),
      url: 'blob:local-photo',
      purpose: AttachmentUploadPurpose.media,
      state: signal({
        status: UploadStatus.Uploading,
        progress: 0.25,
        width: 320,
        height: 200,
        id: undefined as SnowflakeID | undefined,
      }),
      retry: vi.fn(() => result),
      dispose: vi.fn(),
    };
    return {
      item: item as unknown as AttachmentUpload,
      finish: (id: SnowflakeID | undefined) => {
        item.state.update((state) => ({ ...state, id, status: id == null ? UploadStatus.Failed : UploadStatus.Ready }));
        finish(id);
      },
      state: item.state,
      dispose: item.dispose,
    };
  }

  it('redacts a pending reply when its quoted message is recalled and the send subsequently fails', async () => {
    const reply = outbox.enqueue(testChat.id, undefined, '回复正文', text, testMessage);
    const request = await peer.expectAsync('messages.send', (params) => params['replyToId'] === wireMessage.id);
    expect(reply.message().replyToMessage?.message).toBe(testMessage.message);
    events.next({
      type: ServerWsMessageType.messageDeleted,
      payload: { ...testMessage, message: undefined, isDeleted: true },
    });
    const quote = reply.message().replyToMessage;
    expect(quote).toMatchObject({ isDeleted: true, message: undefined });
    request.error(RpcErrorCode.NotFound);
    await vi.waitFor(() => expect(reply.delivery()).toBe(MessageDelivery.Failed));
    expect(reply.message().replyToMessage).toBe(quote);
    expect(reply.message().message).toBe('回复正文');
  });

  it('retains a failed forward comment in its destination and retries just that message', async () => {
    leaveConversation();
    const comment = outbox.enqueue(testChat.id, encodeId('99'), 'comment', { ...text, markRead: false });
    const request = {
      chatId,
      threadId: '99',
      markRead: false,
      clientGeneratedId: comment.clientGeneratedId,
      message: 'comment',
      ...text,
    };
    peer.expect('messages.sendInThread', request).error(RpcErrorCode.Unavailable);
    await comment.operation;
    expect(outbox.items()).toEqual([comment]);
    expect(comment.delivery()).toBe(MessageDelivery.Failed);
    const retry = outbox.retry(comment);
    peer.expect('messages.sendInThread', request).flush({ ...accepted(comment), replyRootId: '99' });
    await retry;
    peer.expectNone('messages.sendForward');
    expect(outbox.items()).toEqual([]);
  });

  it('sends link choices in creates and metadata-only edits', async () => {
    const url = 'https://example.com/';
    const metadata = { linkPreviews: [{ url, status: LinkPreviewInputStatus.disabled }] };
    const item = outbox.enqueue(testChat.id, undefined, url, { ...text, metadata });
    await Promise.resolve();
    const sent = peer.expect('messages.send');
    expect(sent.params).toMatchObject({ metadata });
    sent.flush({
      ...wireAccepted(item.clientGeneratedId),
      message: url,
      metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.disabled }] },
    });
    await item.operation;
    const edited = outbox.enqueueEdit({ ...testMessage, message: url }, undefined, url, { ...text, metadata });
    await Promise.resolve();
    const patch = peer.expect('messages.edit');
    expect(patch.params).toMatchObject({ metadata, message: url });
    patch.flush({
      ...wireMessage,
      message: url,
      metadata: { linkPreviews: [{ url, status: LinkPreviewStatus.disabled }] },
    });
    await edited.operation;
  });

  it('sends decimal IDs in one flat request and accepts its confirmation through Connection', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '保留消息', text, testMessage);
    const request = peer.expect('messages.send', {
      chatId,
      clientGeneratedId: item.clientGeneratedId,
      messageType: MessageType.text,
      message: '保留消息',
      attachmentIds: [],
      replyToId: decodeId(testMessage.id),
    });
    request.flush(wireAccepted(item.clientGeneratedId));
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
    expect(item.confirmed()?.id).toBe(encodeId('9007199254741100'));
  });

  it('keeps same-conversation creates serial while another conversation progresses', async () => {
    const first = outbox.enqueue(testChat.id, undefined, 'first', text);
    const second = outbox.enqueue(testChat.id, undefined, 'second', text);
    const otherChat = encodeId('9007199254741999');
    const other = outbox.enqueue(otherChat, undefined, 'other', text);
    const firstRequest = peer.expect('messages.send', (params) => params['message'] === 'first');
    const otherRequest = peer.expect('messages.send', (params) => params['message'] === 'other');
    peer.expectNone('messages.send');
    otherRequest.flush({ ...wireAccepted(other.clientGeneratedId, '9007199254741101'), chatId: decodeId(otherChat) });
    firstRequest.flush(wireAccepted(first.clientGeneratedId));
    await Promise.all([first.operation, other.operation]);
    peer
      .expect('messages.send', {
        chatId,
        clientGeneratedId: second.clientGeneratedId,
        messageType: MessageType.text,
        message: 'second',
        attachmentIds: [],
      })
      .flush(wireAccepted(second.clientGeneratedId, '9007199254741102'));
    await second.operation;
  });

  it('retains a stable operation ID and retries only transient failures', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'retry', text);
    const first = peer.expect('messages.send');
    first.error(RpcErrorCode.Unavailable);
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    const retry = outbox.retry(item);
    peer
      .expect('messages.send', {
        chatId,
        clientGeneratedId: item.clientGeneratedId,
        messageType: MessageType.text,
        message: 'retry',
        attachmentIds: [],
      })
      .flush(wireAccepted(item.clientGeneratedId));
    await retry;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
  });

  it('does not retry a speaking restriction on resync and preserves its explicit retry identity', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'restricted', text);
    peer.expect('messages.send').error(RpcErrorCode.SpeakingRestricted, 'Speaking is restricted', {
      code: 'speakingRestricted',
      effectiveSpeakingMode: SpeakingMode.readOnly,
    });
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(item.speakingRestriction?.()).toBe(SpeakingMode.readOnly);
    resync.next();
    peer.expectNone('messages.send');
    const retry = outbox.retry(item);
    peer
      .expect('messages.send', (params) => params['clientGeneratedId'] === item.clientGeneratedId)
      .flush(wireAccepted(item.clientGeneratedId));
    await retry;
  });

  it('keeps a group restriction failure for manual retry after the account is allowed again', async () => {
    TestBed.inject(ChatStore).remember([testChat]);
    const item = outbox.enqueue(testChat.id, undefined, '保留待发送消息', text);
    peer.expect('messages.send').error(RpcErrorCode.Forbidden, 'Restricted', { reason: 'groupChatWriteRestricted' });
    session.user.set({ ...testUser, groupChatWriteRestricted: true });
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(item.groupChatWriteRejected?.()).toBe(true);
    expect(item.message().message).toBe('保留待发送消息');

    await outbox.retry(item);
    resync.next();
    (await peer.expectAsync('users.getNotificationSettings')).flush(testUser);
    peer.expectNone('messages.send');

    session.user.set({ ...testUser, groupChatWriteRestricted: false });
    const retry = outbox.retry(item);
    peer
      .expect('messages.send', (params) => params['clientGeneratedId'] === item.clientGeneratedId)
      .flush(wireAccepted(item.clientGeneratedId));
    await retry;
    expect(item.groupChatWriteRejected?.()).toBe(false);
    expect(item.delivery()).toBe(MessageDelivery.Sent);
  });

  it('lets an echo win over a late failed response without replaying the mutation', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'echo', text);
    const request = peer.expect('messages.send');
    live.next({ ...testMessage, sender: item.message().sender, clientGeneratedId: item.clientGeneratedId });
    request.error(RpcErrorCode.Internal);
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
    peer.expectNone('messages.send');
  });

  it('edits only after the create acknowledgement and preserves the newest body', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'original', text);
    const create = peer.expect('messages.send');
    outbox.edit(item, 'latest edit', text);
    create.flush(wireAccepted(item.clientGeneratedId));
    (
      await peer.expectAsync('messages.edit', {
        chatId,
        messageId: '9007199254741100',
        message: 'latest edit',
        attachmentIds: [],
      })
    ).flush({ ...wireAccepted(item.clientGeneratedId), message: 'latest edit', isEdited: true });
    await item.operation;
    expect(item.message().message).toBe('latest edit');
  });

  it('discards metadata from a cancelled acknowledgement and deletion event', async () => {
    const changes = vi.fn();
    events.subscribe(changes);
    const item = outbox.enqueue(testChat.id, undefined, 'cancel', text);
    const create = peer.expect('messages.send');
    await outbox.cancel(item);
    create.flush({
      ...wireAccepted(item.clientGeneratedId),
      metadata: { linkPreviews: [{ url: 'https://example.com/', status: LinkPreviewStatus.ready, title: 'Example' }] },
    });
    await item.operation;
    (await peer.expectAsync('messages.delete', { chatId, messageId: '9007199254741100' })).flush(null);
    await vi.waitFor(() =>
      expect(changes).toHaveBeenCalledWith(
        expect.objectContaining({
          type: ServerWsMessageType.messageDeleted,
          payload: expect.objectContaining({ metadata: undefined }),
        }),
      ),
    );
    expect(item.confirmed()?.metadata).toBeUndefined();
    expect(item.message().metadata).toBeUndefined();
  });

  it('cancels a sent create, ignores its late result for display, and deletes the discovered server message', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'cancel', text);
    const create = peer.expect('messages.send');
    await outbox.cancel(item);
    expect(item.cancelled()).toBe(true);
    create.flush(wireAccepted(item.clientGeneratedId));
    await item.operation;
    (await peer.expectAsync('messages.delete', { chatId, messageId: '9007199254741100' })).flush(null);
    expect(item.message().message).toBeUndefined();
  });

  it('stages acknowledged audio as server data and releases its upload only after range handoff', async () => {
    const media = upload();
    media.finish(encodeId('123'));
    const item = outbox.enqueue(testChat.id, undefined, '', {
      messageType: MessageType.audio,
      attachmentIds: [],
      uploads: [media.item],
    });
    peer.expect('messages.send').flush({ ...accepted(item), messageType: MessageType.audio });
    await item.operation;
    expect(item.published()).toBe(false);
    live.next({
      ...testMessage,
      id: encodeId('9007199254741100'),
      clientGeneratedId: item.clientGeneratedId,
      messageType: MessageType.audio,
    });
    outbox.release([item.confirmed()!]);
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it('waits for audio publication without cancelling the selected row', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '', { messageType: MessageType.audio, attachmentIds: [] });
    peer.expect('messages.send').flush({ ...accepted(item), messageType: MessageType.audio });
    await item.operation;
    const waiting = outbox.waitForPublication(item);
    live.next({
      ...testMessage,
      id: encodeId('9007199254741100'),
      clientGeneratedId: item.clientGeneratedId,
      messageType: MessageType.audio,
    });
    await expect(waiting).resolves.toMatchObject({ clientGeneratedId: item.clientGeneratedId });
    expect(item.cancelled()).toBe(false);
  });

  it('times out publication waiting while retaining acknowledged audio', async () => {
    vi.useFakeTimers();
    const item = outbox.enqueue(testChat.id, undefined, '', { messageType: MessageType.audio, attachmentIds: [] });
    peer.expect('messages.send').flush({ ...accepted(item), messageType: MessageType.audio });
    await item.operation;
    const waiting = outbox.waitForPublication(item).catch((error) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await waiting).name).toBe('TimeoutError');
    expect(item.confirmed()).toBeDefined();
  });

  it('publishes a complete local row and releases it only after range handoff', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '本地消息', text, testMessage);
    expect(item.message()).toMatchObject({
      message: '本地消息',
      sender: testMessage.sender,
      replyToMessage: testMessage,
    });
    peer
      .expect('messages.send', (params) => params['replyToId'] === decodeId(testMessage.id))
      .flush(accepted(item, 0, '本地消息'));
    await item.operation;
    outbox.release([item.confirmed()!]);
    expect(outbox.items()).toEqual([]);
  });

  it('resolves masked uploads to exact wire IDs and supports a mask-only edit', async () => {
    const media = upload();
    const id = '9100000000000000019';
    const item = outbox.enqueue(testChat.id, undefined, '', {
      ...text,
      uploads: [media.item],
      spoilered: [media.item],
    });
    expect(item.message().attachments[0].spoilered).toBe(true);
    const reveals = TestBed.inject(MediaReveals);
    reveals.reveal(undefined, item.message().attachments[0]);
    media.finish(encodeId(id));
    const create = await peer.expectAsync('messages.send');
    expect(create.params?.['spoileredAttachmentIds']).toEqual([id]);
    const attachment = { id, url: '/media/one', fileName: 'one.jpg', kind: 'image/jpeg', size: 4 };
    create.flush({ ...accepted(item), message: '', attachments: [{ ...attachment, spoilered: true }] });
    await vi.waitFor(() => expect(item.confirmed()?.attachments[0].spoilered).toBe(true));
    const original = item.confirmed()!;
    expect(reveals.masked(original.id, original.attachments[0])).toBe(false);
    outbox.release([original]);
    const edit = outbox.enqueueEdit(original, undefined, '', { ...text, attachmentIds: [encodeId(id)], spoilered: [] });
    expect(edit.message().attachments[0].spoilered).toBe(false);
    const patch = await peer.expectAsync('messages.edit');
    expect(patch.params?.['spoileredAttachmentIds']).toEqual([]);
    patch.flush({ ...accepted(item), message: '', isEdited: true, attachments: [attachment] });
    await edit.operation;
  });

  it('lets text pass uploads and queues ready attachments behind a create', async () => {
    const media = upload();
    const attachment = outbox.enqueue(testChat.id, undefined, '', { ...text, uploads: [media.item] });
    const message = outbox.enqueue(testChat.id, undefined, '边传边聊', text);
    peer.expect('messages.send', (params) => params['message'] === '边传边聊').flush(accepted(message, 1, '边传边聊'));
    await message.operation;
    media.finish(encodeId('7'));
    await vi.waitFor(() =>
      peer
        .expect('messages.send', (params) => (params['attachmentIds'] as unknown[]).includes('7'))
        .flush({
          ...accepted(attachment),
          attachments: [{ id: '7', url: '/photo', fileName: 'photo.jpg', kind: 'image/jpeg', size: 4 }],
        }),
    );
    await attachment.operation;
    outbox.release([attachment.confirmed()!]);
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it('keeps a realtime confirmation when its RPC response later fails', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '已被服务器接收', text);
    const request = peer.expect('messages.send');
    live.next({ ...testMessage, sender: item.message().sender, clientGeneratedId: item.clientGeneratedId });
    request.error(RpcErrorCode.Internal);
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
  });

  it('does not send failed uploads and retains their preview for retry', async () => {
    const media = upload();
    const item = outbox.enqueue(testChat.id, undefined, '', { ...text, uploads: [media.item] });
    media.finish(undefined);
    await item.operation;
    peer.expectNone('messages.send');
    expect(item.message().attachments[0].url).toBe(media.item.url);
  });

  it('retries the whole failed create and sends after all uploads are ready', async () => {
    const first = upload();
    const second = upload();
    first.item.retryable = second.item.retryable = false;
    const item = outbox.enqueue(testChat.id, undefined, '', { ...text, uploads: [first.item, second.item] });
    first.finish(undefined);
    second.finish(undefined);
    await item.operation;
    vi.mocked(first.item.retry).mockImplementation(async () => {
      const id = encodeId('7');
      first.state.update((state) => ({ ...state, id, status: UploadStatus.Ready }));
      return id;
    });
    vi.mocked(second.item.retry).mockImplementation(async () => {
      const id = encodeId('8');
      second.state.update((state) => ({ ...state, id, status: UploadStatus.Ready }));
      return id;
    });
    const retry = outbox.retryFromBubble(item);
    (await peer.expectAsync('messages.send', (params) => (params['attachmentIds'] as unknown[]).length === 2)).flush(
      accepted(item),
    );
    await retry;
  });

  it.each([MessageType.file, MessageType.audio, MessageType.text])(
    'keeps a failed %s attachment until the whole create is cancelled',
    async (messageType) => {
      const media = upload();
      const item = outbox.enqueue(testChat.id, undefined, '', {
        messageType,
        attachmentIds: [],
        uploads: [media.item],
      });
      expect(item.message().clientGeneratedId).toBe(item.clientGeneratedId);
      media.finish(undefined);
      await item.operation;
      outbox.removeUpload(item, media.item);
      expect(item.uploads).toEqual([media.item]);
      await outbox.cancel(item);
      expect(outbox.items()).not.toContain(item);
      peer.expectNone('messages.send');
    },
  );

  it('drops empty edits whose only newly selected upload fails', async () => {
    const media = upload();
    const item = outbox.enqueueEdit(testMessage, undefined, '', { ...text, uploads: [media.item] });
    media.finish(undefined);
    await item.operation;
    outbox.removeUpload(item, media.item);
    expect(outbox.items()).not.toContain(item);
    peer.expectNone('messages.edit');
  });

  it('retains another new attachment after removing a failed edit upload', async () => {
    const ready = upload();
    const failed = upload();
    const item = outbox.enqueueEdit(testMessage, undefined, testMessage.message!, {
      ...text,
      uploads: [ready.item, failed.item],
    });
    ready.finish(encodeId('7'));
    failed.finish(undefined);
    await item.operation;
    outbox.removeUpload(item, failed.item);
    await vi.waitFor(() =>
      peer
        .expect('messages.edit', (params) => (params['attachmentIds'] as unknown[]).includes('7'))
        .flush(accepted(item)),
    );
    await item.operation;
  });

  it('acknowledges audio but retains local playback until publication', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '', {
      messageType: MessageType.audio,
      attachmentIds: [encodeId('7')],
    });
    const local = item.message();
    peer.expect('messages.send').flush({ ...accepted(item), messageType: MessageType.audio });
    await item.operation;
    expect(item.message()).toEqual(local);
    live.next({
      ...testMessage,
      id: encodeId('9007199254741100'),
      clientGeneratedId: item.clientGeneratedId,
      messageType: MessageType.audio,
      message: '音频已发布',
    });
    expect(item.published()).toBe(true);
  });

  it('does not overwrite early audio publication with a late creation response', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '', { messageType: MessageType.audio, attachmentIds: [] });
    const published = {
      ...testMessage,
      sender: item.message().sender,
      clientGeneratedId: item.clientGeneratedId,
      messageType: MessageType.audio,
      message: '发布后信息',
    };
    live.next(published);
    peer.expect('messages.send').flush({ ...accepted(item), messageType: MessageType.audio });
    await item.operation;
    expect(item.message()).toBe(published);
  });

  it('checks acknowledged audio on resync and retains it when get returns NotFound', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '', { messageType: MessageType.audio, attachmentIds: [] });
    peer.expect('messages.send').flush({ ...accepted(item), messageType: MessageType.audio });
    await item.operation;
    resync.next();
    peer.expect('messages.get', { chatId, messageId: '9007199254741100' }).error(RpcErrorCode.NotFound);
    expect(item.delivery()).toBe(MessageDelivery.Sent);
    const publication = await vi.waitFor(() => {
      resync.next();
      return peer.expect('messages.get', { chatId, messageId: '9007199254741100' });
    });
    publication.flush({ ...accepted(item), messageType: MessageType.audio });
    await vi.waitFor(() => expect(item.published()).toBe(true));
  });

  it('keeps thread sends separate and cancels queued uploads on account change', async () => {
    const threadId = encodeId('9');
    const topic = outbox.enqueue(testChat.id, threadId, '话题', text);
    peer.expect('messages.sendInThread', (params) => params['threadId'] === decodeId(threadId)).flush(accepted(topic));
    await topic.operation;
    const media = upload();
    const pending = outbox.enqueue(testChat.id, undefined, '', { ...text, uploads: [media.item] });
    session.user.set(undefined);
    await vi.waitFor(() => expect(media.dispose).toHaveBeenCalledOnce());
    media.finish(encodeId('7'));
    await pending.operation;
    peer.expectNone('messages.send');
  });

  it('lets later messages pass rejected creates and makes manual retry wait for their acknowledgement', async () => {
    const first = outbox.enqueue(testChat.id, undefined, 'first', text);
    const second = outbox.enqueue(testChat.id, undefined, 'second', text);
    peer.expect('messages.send', (params) => params['message'] === 'first').error(RpcErrorCode.BadRequest);
    await first.operation;
    peer.expect('messages.send', (params) => params['message'] === 'second').flush(accepted(second, 1, 'second'));
    const retry = outbox.retry(first);
    await second.operation;
    peer.expect('messages.send', (params) => params['message'] === 'first').flush(accepted(first, 2, 'first'));
    await retry;
  });

  it('makes automatic transient retry wait behind a newer create', async () => {
    vi.useFakeTimers();
    const first = outbox.enqueue(testChat.id, undefined, 'first', text);
    const second = outbox.enqueue(testChat.id, undefined, 'second', text);
    peer.expect('messages.send', (params) => params['message'] === 'first').error(RpcErrorCode.Unavailable);
    await first.operation;
    peer.expect('messages.send', (params) => params['message'] === 'second').flush(accepted(second, 1, 'second'));
    await second.operation;
    await vi.advanceTimersByTimeAsync(1_000);
    peer.expect('messages.send', (params) => params['message'] === 'first').flush(accepted(first, 2, 'first'));
    await first.operation;
  });

  it('edits the caption before a create starts and retains its attachment without a patch', async () => {
    const media = upload();
    const item = outbox.enqueue(testChat.id, undefined, 'old', { ...text, uploads: [media.item] });
    outbox.edit(item, 'new', text);
    expect(item.uploads).toEqual([media.item]);
    media.finish(encodeId('7'));
    await vi.waitFor(() =>
      peer.expect('messages.send', (params) => params['message'] === 'new').flush(accepted(item, 0, 'new')),
    );
    await item.operation;
    outbox.release([item.confirmed()!]);
    expect(media.dispose).toHaveBeenCalledOnce();
    peer.expectNone('messages.edit');
  });
  it('freezes a started create across retry and patches only after acknowledgement', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'original', text);
    const first = peer.expect('messages.send');
    outbox.edit(item, 'latest edit', text);
    first.error(RpcErrorCode.Unavailable);
    await item.operation;
    const retry = outbox.retry(item);
    peer.expect('messages.send', (params) => params['message'] === 'original').flush(accepted(item));
    await vi.waitFor(() =>
      peer
        .expect('messages.edit', (params) => params['message'] === 'latest edit')
        .flush({ ...accepted(item), message: 'latest edit', isEdited: true }),
    );
    await retry;
  });

  it('allows the next create after an echo while its HTTP-era equivalent acknowledgement and edit remain pending', async () => {
    const first = outbox.enqueue(testChat.id, undefined, 'first', text);
    const request = peer.expect('messages.send');
    const second = outbox.enqueue(testChat.id, undefined, 'second', text);
    outbox.edit(first, 'edited', text);
    live.next({ ...testMessage, sender: first.message().sender, clientGeneratedId: first.clientGeneratedId });
    peer.expect('messages.send', (params) => params['message'] === 'second').flush(accepted(second, 1, 'second'));
    request.flush(accepted(first));
    await vi.waitFor(() =>
      peer.expect('messages.edit').flush({ ...accepted(first), message: 'edited', isEdited: true }),
    );
    await Promise.all([first.operation, second.operation]);
  });

  it('keeps an explicit clear when a caption supersedes an unsuccessful mask edit', async () => {
    const photo = { id: '7', url: '/photo', fileName: 'photo.jpg', kind: 'image/jpeg', size: 4 };
    const original = { ...testMessage, attachments: [{ ...photo, id: encodeId(photo.id), spoilered: true }] };
    const selected = { ...text, attachmentIds: [encodeId(photo.id)] };
    const item = outbox.enqueueEdit(original, undefined, 'one', { ...selected, spoilered: [] });
    const first = peer.expect('messages.edit');
    outbox.edit(item, 'two', selected);
    expect(item.message().attachments[0].spoilered).toBe(false);
    first.error(RpcErrorCode.Unavailable);
    const latest = await peer.expectAsync('messages.edit');
    expect(latest.params?.['spoileredAttachmentIds']).toEqual([]);
    latest.flush({ ...wireMessage, message: 'two', isEdited: true, attachments: [photo] });
    await item.operation;
  });

  it('coalesces edits, ignores older acknowledgements and releases only the final range', async () => {
    const item = outbox.enqueueEdit(testMessage, undefined, 'one', text);
    const first = peer.expect('messages.edit');
    expect(outbox.enqueueEdit(testMessage, undefined, 'two', text)).toBe(item);
    outbox.edit(item, 'three', text);
    const older = { ...testMessage, message: 'one', isEdited: true };
    events.next({ type: ServerWsMessageType.messageUpdated, payload: older });
    first.flush({ ...wireMessage, message: 'one', isEdited: true });
    await vi.waitFor(() =>
      peer
        .expect('messages.edit', (params) => params['message'] === 'three')
        .flush({ ...wireMessage, message: 'three', isEdited: true }),
    );
    await item.operation;
    outbox.release([older]);
    expect(outbox.items()).toContain(item);
    const latest = { ...testMessage, message: 'three', isEdited: true };
    outbox.release([latest]);
    expect(outbox.items()).toEqual([]);
  });

  it('retains original uploads referenced by an uncertain create until acknowledgement', async () => {
    const media = upload();
    const item = outbox.enqueue(testChat.id, undefined, 'photo', { ...text, uploads: [media.item] });
    media.finish(encodeId('7'));
    const request = await vi.waitFor(() => peer.expect('messages.send'));
    outbox.edit(item, 'new caption', text);
    request.error(RpcErrorCode.Unavailable);
    await item.operation;
    expect(media.dispose).not.toHaveBeenCalled();
    const retry = outbox.retry(item);
    peer
      .expect('messages.send', (params) => (params['attachmentIds'] as unknown[]).includes('7'))
      .flush(accepted(item));
    await vi.waitFor(() =>
      peer
        .expect('messages.edit', (params) => (params['attachmentIds'] as unknown[]).includes('7'))
        .flush({ ...accepted(item), message: 'new caption', isEdited: true }),
    );
    await retry;
    outbox.release([item.confirmed()!]);
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it.each([UploadStatus.Processing, UploadStatus.Uploading])(
    'cancels attachment work in %s and lets the next create run',
    async (status) => {
      const media = upload();
      media.state.update((state) => ({ ...state, status }));
      const item = outbox.enqueue(testChat.id, undefined, '', { ...text, uploads: [media.item] });
      const next = outbox.enqueue(testChat.id, undefined, 'next', text);
      await outbox.cancel(item);
      peer.expect('messages.send', (params) => params['message'] === 'next').flush(accepted(next));
      await next.operation;
      expect(media.dispose).toHaveBeenCalledOnce();
    },
  );

  it('deletes a discovered cancelled create independently of its late send response', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'cancel', text);
    const request = peer.expect('messages.send');
    await outbox.cancel(item);
    live.next({ ...testMessage, sender: item.message().sender, clientGeneratedId: item.clientGeneratedId });
    peer.expect('messages.delete').flush(null);
    request.flush(accepted(item));
    await item.operation;
    expect(item.cancelled()).toBe(true);
  });

  it.each([
    [true, RpcErrorCode.Forbidden],
    [false, RpcErrorCode.Forbidden],
    [true, RpcErrorCode.Overloaded],
    [false, RpcErrorCode.Overloaded],
  ] as const)(
    'discards a definitively rejected create without a reload warning (cancel first: %s, code: %s)',
    async (cancelFirst, code) => {
      const item = outbox.enqueue(testChat.id, undefined, 'denied', text);
      const request = peer.expect('messages.send');
      if (cancelFirst) await outbox.cancel(item);
      request.error(code);
      await item.operation;
      if (!cancelFirst) await outbox.cancel(item);
      expect(outbox.items()).not.toContain(item);
      expect(outbox.hasUnfinishedChanges()).toBe(false);
      peer.expectNone('messages.delete');
    },
  );

  it('discovers an unknown cancelled create from a normal range', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'unknown', text);
    const request = peer.expect('messages.send');
    await outbox.cancel(item);
    request.error(RpcErrorCode.Internal);
    await item.operation;
    expect(outbox.hasUnfinishedChanges()).toBe(true);
    const created = { ...testMessage, sender: item.message().sender, clientGeneratedId: item.clientGeneratedId };
    outbox.release([created]);
    peer.expect('messages.delete').flush(null);
    await vi.waitFor(() => expect(outbox.hasUnfinishedChanges()).toBe(false));
    expect(item.cancelled()).toBe(true);
  });

  it('waits for audio publication before deleting an acknowledged cancelled create', async () => {
    const item = outbox.enqueue(testChat.id, undefined, '', { messageType: MessageType.audio, attachmentIds: [] });
    const request = peer.expect('messages.send');
    await outbox.cancel(item);
    request.flush({ ...accepted(item), messageType: MessageType.audio });
    await item.operation;
    peer.expectNone('messages.delete');
    resync.next();
    peer.expect('messages.get').flush({ ...accepted(item), messageType: MessageType.audio });
    await vi.waitFor(() => peer.expect('messages.delete').flush(null));
  });

  it('recovers a timed out send on resync with its frozen client ID', async () => {
    vi.useFakeTimers();
    const item = outbox.enqueue(testChat.id, undefined, 'retry', text);
    const timedOut = peer.expect('messages.send');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    timedOut.flush(accepted(item));
    resync.next();
    peer
      .expect('messages.send', (params) => params['clientGeneratedId'] === item.clientGeneratedId)
      .flush(accepted(item));
    await item.operation;
  });

  it('sends and accepts acknowledgements despite an offline hint or event', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const item = outbox.enqueue(testChat.id, undefined, 'offline hint', text);
    const request = peer.expect('messages.send');
    window.dispatchEvent(new Event('offline'));
    await Promise.resolve();
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    request.flush(accepted(item));
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
  });

  it.each([RpcErrorCode.Unavailable, RpcErrorCode.DispatcherInternal])(
    'automatically retries RPC error %s with the same payload despite an offline hint',
    async (code) => {
      vi.useFakeTimers();
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const item = outbox.enqueue(testChat.id, undefined, 'retry', text);
      const request = peer.expect('messages.send');
      request.error(code);
      await item.operation;
      expect(item.delivery()).toBe(MessageDelivery.Failed);
      await vi.advanceTimersByTimeAsync(1_000);
      peer.expect('messages.send', request.params).flush(accepted(item));
      await item.operation;
      expect(item.delivery()).toBe(MessageDelivery.Sent);
    },
  );

  it('preserves permanent errors despite an offline hint and permits explicit retry', async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const item = outbox.enqueue(testChat.id, undefined, 'retry', text);
    const request = peer.expect('messages.send');
    request.error(RpcErrorCode.Forbidden);
    await item.operation;
    await vi.advanceTimersByTimeAsync(60_000);
    resync.next();
    peer.expectNone('messages.send');
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    const retry = outbox.retry(item);
    peer.expect('messages.send', request.params).flush(accepted(item));
    await retry;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
  });

  it('parks manual retry while disconnected and resends the original body once on authentication', async () => {
    vi.useFakeTimers();
    const item = outbox.enqueue(testChat.id, undefined, 'retry after reconnect', text);
    const request = peer.expect('messages.send');
    realtime.connected.set(false);
    peer.disconnect();
    await item.operation;
    request.flush(accepted(item));
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    await outbox.retry(item);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1100);
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    expect(item.operation).toBeUndefined();
    peer.expectNone('messages.send');
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    peer.authenticate();
    realtime.connected.set(true);
    resync.next();
    resync.next();
    peer.expect('messages.send', request.params).flush(accepted(item));
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
    peer.expectNone('messages.send');
  });

  it('marks a retained confirmed message as unfinished when edited after reconnect has stopped', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'original', text);
    peer.expect('messages.send').flush(accepted(item, 0, 'original'));
    await item.operation;
    realtime.connected.set(false);
    realtime.failure.set(RpcConnectionFailure.Incompatible);
    TestBed.tick();
    expect(outbox.hasUnfinishedChanges()).toBe(false);
    outbox.edit(item, 'local edit', text);
    expect(outbox.hasUnfinishedChanges()).toBe(true);
    expect(item.confirmed()?.message).toBe('original');
    expect(item.message().message).toBe('local edit');
    peer.expectNone('messages.edit');
    expect(item.delivery()).toBe(MessageDelivery.Failed);
  });

  it('ends queued clocks when automatic reconnect stops and preserves confirmed messages', async () => {
    const confirmed = outbox.enqueue(testChat.id, undefined, 'sent', text);
    peer.expect('messages.send').flush(accepted(confirmed));
    await confirmed.operation;
    realtime.connected.set(false);
    const first = outbox.enqueue(testChat.id, undefined, 'queued one', text);
    const second = outbox.enqueue(testChat.id, undefined, 'queued two', text);
    realtime.failure.set(RpcConnectionFailure.Incompatible);
    TestBed.tick();
    await outbox.retry(first);
    expect([first.delivery(), second.delivery()]).toEqual([MessageDelivery.Failed, MessageDelivery.Failed]);
    expect(confirmed.delivery()).toBe(MessageDelivery.Sent);
    peer.expectNone('messages.send');
  });

  it('recovers a disconnected send on resync without an online browser event', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const item = outbox.enqueue(testChat.id, undefined, 'disconnected', text);
    const request = peer.expect('messages.send');
    peer.disconnect();
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    request.flush(accepted(item)); // A response on the closed socket cannot acknowledge the task.
    peer.authenticate();
    resync.next();
    peer.expect('messages.send', request.params).flush(accepted(item));
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
  });

  it('retries transient deletes and releases reload protection after a definitive refusal', async () => {
    vi.useFakeTimers();
    const present = vi.fn();
    vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
      present,
    } as unknown as HTMLIonToastElement);
    const item = outbox.enqueue(testChat.id, undefined, 'cancel', text);
    peer.expect('messages.send').flush(accepted(item));
    await item.operation;
    const cancellation = outbox.cancel(item);
    peer.expect('messages.delete').error(RpcErrorCode.Unavailable);
    await cancellation;
    await vi.advanceTimersByTimeAsync(1_000);
    peer.expect('messages.delete').error(RpcErrorCode.Forbidden);
    await vi.advanceTimersByTimeAsync(60_000);
    peer.expectNone('messages.delete');
    expect(outbox.hasUnfinishedChanges()).toBe(false);
    expect(outbox.items()).not.toContain(item);
    expect(present).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'keeps a confirmed recall final across an edit reply (recall first: %s)',
    async (recallFirst) => {
      const item = outbox.enqueueEdit(testMessage, undefined, 'edit', text);
      const patch = peer.expect('messages.edit');
      const recall = outbox.cancel(item);
      const deletion = peer.expect('messages.delete');
      if (recallFirst) {
        deletion.flush(null);
        await recall;
      }
      patch.flush({ ...wireMessage, message: 'edit', isEdited: true });
      await item.operation;
      if (!recallFirst) {
        deletion.flush(null);
        await recall;
      }
      events.next({ type: ServerWsMessageType.messageUpdated, payload: { ...testMessage, message: 'edit' } });
      expect(item.cancelled()).toBe(true);
      expect(item.confirmed()).toMatchObject({ isDeleted: true, message: undefined });
      expect(outbox.hasUnfinishedChanges()).toBe(false);
      peer.expectNone('messages.edit');
      peer.expectNone('messages.delete');
    },
  );

  it.each([false, true])(
    'retains only the dispatched edit for manual retry after both refusals (recall first: %s)',
    async (recallFirst) => {
      const present = vi.fn();
      vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
        present,
      } as unknown as HTMLIonToastElement);
      const item = outbox.enqueueEdit(testMessage, undefined, 'dispatched', text);
      const patch = peer.expect('messages.edit');
      outbox.edit(item, 'never dispatched', text);
      const recall = outbox.cancel(item);
      const deletion = peer.expect('messages.delete');
      if (recallFirst) {
        deletion.error(RpcErrorCode.Forbidden);
        await recall;
      }
      patch.error(RpcErrorCode.Forbidden);
      await item.operation;
      if (!recallFirst) {
        deletion.error(RpcErrorCode.Forbidden);
        await recall;
      }
      leaveConversation();
      resync.next();
      outbox.retainConversation(testChat.id);
      expect(item.message().message).toBe(testMessage.message);
      expect(item.delivery()).toBe(MessageDelivery.Failed);
      expect(outbox.hasUnfinishedChanges()).toBe(true);
      expect(present).toHaveBeenCalledOnce();
      peer.expectNone('messages.edit');
      const retry = outbox.retry(item);
      peer.expect('messages.edit', patch.params).flush({ ...wireMessage, message: 'dispatched', isEdited: true });
      await retry;
      expect(item.message().message).toBe('dispatched');
      expect(outbox.hasUnfinishedChanges()).toBe(false);
      peer.expectNone('messages.delete');
    },
  );

  it('discards a queued edit after an older edit was refused and leaves no work after recall refusal', async () => {
    const present = vi.fn();
    vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
      present,
    } as unknown as HTMLIonToastElement);
    const item = outbox.enqueueEdit(testMessage, undefined, 'refused', text);
    const patch = peer.expect('messages.edit');
    const media = upload();
    outbox.edit(item, 'waiting for upload', { ...text, uploads: [media.item] });
    patch.error(RpcErrorCode.Forbidden);
    await vi.waitFor(() => expect(media.item.retry).toHaveBeenCalledOnce());
    const recall = outbox.cancel(item);
    peer.expect('messages.delete').error(RpcErrorCode.Forbidden);
    await recall;
    media.finish(encodeId('7'));
    await item.operation;
    expect(item.message().message).toBe(testMessage.message);
    expect(outbox.hasUnfinishedChanges()).toBe(false);
    expect(media.dispose).toHaveBeenCalledOnce();
    resync.next();
    peer.expectNone('messages.edit');
  });

  it('can recall the restored message again while its refusal toast is opening', async () => {
    let presented!: () => void;
    const present = vi.fn(() => new Promise<void>((resolve) => (presented = resolve)));
    vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
      present,
    } as unknown as HTMLIonToastElement);
    const item = outbox.enqueueEdit(testMessage, undefined, 'edit', text);
    const patch = peer.expect('messages.edit');
    const first = outbox.cancel(item);
    peer.expect('messages.delete').error(RpcErrorCode.Forbidden);
    await vi.waitFor(() => expect(present).toHaveBeenCalledOnce());
    const second = outbox.cancel(item);
    const deletion = peer.expect('messages.delete');
    presented();
    await first;
    resync.next();
    peer.expectNone('messages.delete');
    deletion.flush(null);
    await second;
    patch.flush({ ...wireMessage, message: 'edit' });
    await item.operation;
    expect(item.confirmed()?.isDeleted).toBe(true);
    expect(outbox.hasUnfinishedChanges()).toBe(false);
  });

  it('recovers an edit from history after losing both replies, leaving the chat and reconnecting', async () => {
    const present = vi.fn();
    vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
      present,
    } as unknown as HTMLIonToastElement);
    const item = outbox.enqueueEdit(testMessage, undefined, 'dispatched', text);
    const patch = peer.expect('messages.edit');
    const recall = outbox.cancel(item);
    const deletion = peer.expect('messages.delete');
    leaveConversation();
    realtime.connected.set(false);
    peer.disconnect();
    await Promise.all([item.operation, recall]);
    patch.flush({ ...wireMessage, message: 'dispatched' });
    deletion.flush(null);
    expect(outbox.hasUnfinishedChanges()).toBe(true);
    expect(item.cancelled()).toBe(true);
    peer.authenticate();
    realtime.connected.set(true);
    resync.next();
    peer.expect('messages.delete').error(RpcErrorCode.Forbidden);
    await vi.waitFor(() => expect(present).toHaveBeenCalledOnce());
    resync.next();
    peer.expectNone('messages.edit');
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    outbox.retainConversation(testChat.id);
    outbox.release([{ ...testMessage, message: 'dispatched', isEdited: true }]);
    expect(item.confirmed()?.message).toBe('dispatched');
    expect(outbox.hasUnfinishedChanges()).toBe(false);
    peer.expectNone('messages.edit');
    peer.expectNone('messages.delete');
  });

  it('restores the confirmed create when its acknowledgement arrives after cancel and recall is refused', async () => {
    const accept = vi.spyOn(realtime, 'accept');
    const present = vi.fn();
    vi.spyOn(TestBed.inject(ToastController), 'create').mockResolvedValue({
      present,
    } as unknown as HTMLIonToastElement);
    const item = outbox.enqueue(testChat.id, undefined, 'real text', text);
    const create = peer.expect('messages.send');
    await outbox.cancel(item);
    create.flush(accepted(item, 0, 'real text'));
    (await peer.expectAsync('messages.delete')).error(RpcErrorCode.Forbidden, 'restricted', {
      reason: 'groupChatWriteRestricted',
    });
    await vi.waitFor(() => expect(present).toHaveBeenCalledOnce());
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ message: 'real text' }));
    expect(outbox.items()).not.toContain(item);
    expect(outbox.hasUnfinishedChanges()).toBe(false);
  });

  it('retains an ambiguous create across a later admission refusal until its recall is confirmed', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'unknown', text);
    peer.expect('messages.send').error(RpcErrorCode.Internal);
    await item.operation;
    const retry = outbox.retry(item);
    peer.expect('messages.send').error(RpcErrorCode.Overloaded);
    await retry;
    await outbox.cancel(item);
    expect(outbox.hasUnfinishedChanges()).toBe(true);
    outbox.release([{ ...testMessage, sender: item.message().sender, clientGeneratedId: item.clientGeneratedId }]);
    peer.expect('messages.delete').flush(null);
    await vi.waitFor(() => expect(outbox.hasUnfinishedChanges()).toBe(false));
  });

  it('saves an editor after handoff using server attachment metadata rather than a disposed blob', async () => {
    const media = upload();
    const item = outbox.enqueue(testChat.id, undefined, 'before', { ...text, uploads: [media.item] });
    media.finish(encodeId('7'));
    const create = await vi.waitFor(() => peer.expect('messages.send'));
    const attachment = { id: '7', url: '/media/published', fileName: 'photo.jpg', kind: 'image/jpeg', size: 4 };
    create.flush({ ...accepted(item), attachments: [attachment], hasAttachments: true });
    await item.operation;
    outbox.release([item.confirmed()!]);
    const edit = outbox.edit(item, 'after', { ...text, uploads: [media.item] });
    peer
      .expect('messages.edit', (params) => (params['attachmentIds'] as unknown[]).includes('7'))
      .flush({ ...accepted(edit), attachments: [attachment], message: 'after', isEdited: true });
    await edit.operation;
  });

  it('restores a released item as a cancellation tombstone for an open recall menu', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'before', text);
    peer.expect('messages.send').flush(accepted(item));
    await item.operation;
    outbox.release([item.confirmed()!]);
    const cancellation = outbox.cancel(item);
    peer.expect('messages.delete').flush(null);
    await cancellation;
    expect(item.cancelled()).toBe(true);
  });

  it('disposes newly selected uploads when editing races with cancellation', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'cancel', text);
    const request = peer.expect('messages.send');
    await outbox.cancel(item);
    const media = upload();
    outbox.edit(item, 'late edit', { ...text, uploads: [media.item] });
    expect(media.dispose).toHaveBeenCalledOnce();
    request.flush(accepted(item));
    (await peer.expectAsync('messages.delete')).flush(null);
    await item.operation;
  });

  it('lets text pass failed uploads and failed attachment sends', async () => {
    const media = upload();
    const attachment = outbox.enqueue(testChat.id, undefined, 'media', { ...text, uploads: [media.item] });
    media.finish(undefined);
    await attachment.operation;
    const textItem = outbox.enqueue(testChat.id, undefined, 'chatting', text);
    peer.expect('messages.send', (params) => params['message'] === 'chatting').flush(accepted(textItem));
    await textItem.operation;
    expect(attachment.delivery()).toBe(MessageDelivery.Failed);
  });

  it('releases attachments on recall while retaining operation identity for a late response', async () => {
    const media = upload();
    const item = outbox.enqueue(testChat.id, undefined, 'large attachment', { ...text, uploads: [media.item] });
    media.finish(encodeId('7'));
    const request = await vi.waitFor(() => peer.expect('messages.send'));
    await outbox.cancel(item);
    expect(media.dispose).toHaveBeenCalledOnce();
    request.error(RpcErrorCode.Internal);
    await item.operation;
    expect(item.clientGeneratedId).toBeTruthy();
  });

  it('continues the latest edit when an event acknowledges a failed earlier patch', async () => {
    const item = outbox.enqueueEdit(testMessage, undefined, 'one', text);
    peer.expect('messages.edit').error(RpcErrorCode.Unavailable);
    outbox.edit(item, 'two', text);
    await item.operation;
    events.next({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...testMessage, message: 'one', isEdited: true },
    });
    peer
      .expect('messages.edit', (params) => params['message'] === 'two')
      .flush({ ...wireMessage, message: 'two', isEdited: true });
    await item.operation;
  });

  it('keeps the new edit unfinished after an older edit fails, and only confirms the submitted revision', async () => {
    const item = outbox.enqueueEdit(testMessage, undefined, 'A', text);
    const old = peer.expect('messages.edit');
    outbox.edit(item, 'B', text);
    old.error(RpcErrorCode.Forbidden);
    const latest = await peer.expectAsync('messages.edit', (params) => params['message'] === 'B');
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    expect(outbox.hasUnfinishedChanges()).toBe(true);
    latest.flush({ ...wireMessage, message: 'B', isEdited: true });
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Sent);
    expect(outbox.hasUnfinishedChanges()).toBe(false);
  });

  it('does not revive a permanently rejected edit when a duplicate create echo arrives', async () => {
    const item = outbox.enqueue(testChat.id, undefined, 'created', text);
    peer.expect('messages.send').flush(accepted(item));
    await item.operation;
    outbox.edit(item, 'rejected edit', text);
    peer.expect('messages.edit').error(RpcErrorCode.Forbidden);
    await item.operation;
    live.next({ ...testMessage, sender: item.message().sender, clientGeneratedId: item.clientGeneratedId });
    expect(item.delivery()).toBe(MessageDelivery.Failed);
  });
});

describe('MessageOutbox with message sync', () => {
  it.each([false, true])('settles a send once when the batch arrives before a send failure: %s', async (fails) => {
    TestBed.configureTestingModule({
      providers: [...provideRpcTesting(), { provide: SessionStore, useValue: { user: signal(testUser) } }],
    });
    const peer = TestBed.inject(RpcTestPeer);
    try {
      const connection = TestBed.inject(Connection);
      const outbox = TestBed.inject(MessageOutbox);
      outbox.retainConversation(testChat.id);
      const rows = new Map<SnowflakeID, MessageResponse>();
      const arrivals = vi.fn((message: MessageResponse) => rows.set(message.id, message));
      connection.messages$.subscribe(arrivals);
      connection.changes$.subscribe((event) => {
        if (event.type === ServerWsMessageType.messageUpdated && rows.has(event.payload.id))
          rows.set(event.payload.id, event.payload);
      });

      TestBed.inject(RpcTransport).open({ token: 'fixture-token', appVersion: 'test' }).subscribe();
      peer.open();
      peer.expect('session.open').flush({
        protocolVersion: 1,
        authenticated: true,
        uid: testUser.uid,
        clientId: 'fixture-client',
        messageSync: 1,
      });
      const resume = await peer.expectAsync('messageSync.resume');
      peer.notify('events.messageSyncReset', { chatId, cursor: 'baseline', reason: 'noBaseline' });
      resume.flush({});

      const item = outbox.enqueue(testChat.id, undefined, 'coalesced', text);
      const settled = vi.fn();
      const operation = item.operation!.then(settled);
      const sent = peer.expect('messages.send');
      const message = wireAccepted(item.clientGeneratedId);
      if (!fails) {
        sent.flush(message);
        await operation;
      }

      const reactions = [{ emoji: '👍', count: 2, reactedByMe: true }];
      peer.notify('events.messageSyncBatch', {
        chatId,
        from: 'baseline',
        to: 'after',
        changes: [{ kind: 'upsert', appeared: true, message: { ...message, reactions } }],
      });
      if (fails) sent.error(RpcErrorCode.Unavailable, 'Send result unavailable');
      await operation;
      await Promise.resolve();

      expect(settled).toHaveBeenCalledOnce();
      expect(item.delivery()).toBe(MessageDelivery.Sent);
      expect(outbox.items()).toEqual([item]);
      expect(arrivals).toHaveBeenCalledOnce();
      expect([...rows.values()]).toEqual([expect.objectContaining({ id: encodeId(message.id), reactions })]);
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.restoreAllMocks();
    }
  });
});

it('drains frozen messages in order after automatic reconnect despite other wakeups', async () => {
  vi.useFakeTimers();
  const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  const browser = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  TestBed.configureTestingModule({
    providers: [...provideRpcTesting(), { provide: SessionStore, useValue: { user: signal(testUser) } }],
  });
  try {
    const peer = TestBed.inject(RpcTestPeer);
    const connection = TestBed.inject(Connection);
    const outbox = TestBed.inject(MessageOutbox);
    peer.authenticate();
    const first = outbox.enqueue(testChat.id, undefined, 'first', text);
    const original = peer.expect('messages.send');
    peer.disconnect();
    await first.operation;
    original.flush(wireAccepted(first.clientGeneratedId));
    const second = outbox.enqueue(testChat.id, undefined, 'second', text);
    expect(first.delivery()).toBe(MessageDelivery.Failed);
    await outbox.retry(first);
    browser.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    const socket = peer.latest;
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(1_200);
    expect(peer.latest).toBe(socket);
    expect(first.delivery()).toBe(MessageDelivery.Sending);
    peer.expectNone('messages.send');
    peer.open();
    peer
      .expect('session.open')
      .flush({ protocolVersion: 1, authenticated: true, uid: testUser.uid, clientId: 'fixture-client' });
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(connection.connected()).toBe(true);
    const sent = peer.expect('messages.send', original.params);
    peer.expectNone('messages.send');
    sent.flush(wireAccepted(first.clientGeneratedId));
    await first.operation;
    peer
      .expect('messages.send', (params) => params['message'] === 'second')
      .flush(wireAccepted(second.clientGeneratedId));
    await second.operation;
    expect(outbox.hasUnfinishedChanges()).toBe(false);
    peer.verify();
  } finally {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
