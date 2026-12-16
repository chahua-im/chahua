import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ToastController } from '@ionic/angular';
import { TranslocoService } from '@jsverse/transloco';
import { openDB } from 'idb';
import { Subject } from 'rxjs';
import { MessageType } from '../../generated/models';
import { Connection } from '../api/connection';
import { RpcErrorCode } from '../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../api/rpc-testing';
import { encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser, wireMessage } from '../api/testing';
import { SessionStore } from '../session/session-store';
import { OUTBOX_LIFETIME, OutboxStorage, type OutboxRecord, type SavedOutgoing } from '../storage/outbox-storage';
import { stubIndexedDB } from '../storage/testing';
import { MessageDelivery } from './message-delivery';
import { MessageOutbox } from './message-outbox';

const text = { messageType: MessageType.text, attachmentIds: [] };
async function records(): Promise<SavedOutgoing[]> {
  const db = await openDB('chahua-outbox');
  try {
    return await db.getAll('outgoing');
  } finally {
    db.close();
  }
}

describe('durable new messages', () => {
  beforeEach(() => {
    stubIndexedDB();
    // Simulated tabs share an exclusive lock queue for each message.
    const pending = new Map<string, Promise<void>>();
    const locks = {
      async request(name: string, { ifAvailable }: LockOptions, callback: LockGrantedCallback<void | Promise<void>>) {
        const previous = pending.get(name);
        if (ifAvailable && previous) return Promise.resolve().then(() => callback(null));

        const granted = (previous ?? Promise.resolve()).then(() => callback({ name, mode: 'exclusive' }));
        const released = granted.catch(() => {});
        pending.set(name, released);
        try {
          await granted;
        } finally {
          if (pending.get(name) === released) pending.delete(name);
        }
      },
    };
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
  });
  afterEach(async () => {
    const storage = TestBed.inject(OutboxStorage);
    TestBed.resetTestingModule();
    await storage.closed;
    Reflect.deleteProperty(navigator, 'locks');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const present = vi.fn();
  function page(online: boolean, uid = testUser.uid) {
    TestBed.resetTestingModule();
    const resync = new Subject<void>();
    const connection = mockRealtime({ connected: signal(online), resync$: resync });
    TestBed.configureTestingModule({
      providers: [
        ...provideRpcTesting(),
        { provide: ToastController, useValue: { create: async () => ({ present }) } },
        { provide: TranslocoService, useValue: { translate: (key: string) => key } },
        { provide: Connection, useValue: connection },
        { provide: SessionStore, useValue: { user: signal({ ...testUser, uid }) } },
      ],
    });
    const peer = TestBed.inject(RpcTestPeer);
    peer.authenticate({ uid });
    const outbox = TestBed.inject(MessageOutbox);
    outbox.retainConversation(testChat.id);
    TestBed.tick();
    return { peer, outbox, connection, resync };
  }

  it('restores a queued edit in its thread with the same id and reply target after refresh', async () => {
    const first = page(false);
    const thread = encodeId('93'),
      reply = encodeId('95');
    const item = first.outbox.enqueue(testChat.id, thread, 'original', text, undefined, reply);
    expect(await item.saved).toBe(true);
    first.outbox.edit(item, 'edited offline', text);
    await vi.waitFor(async () => expect((await records())[0].body.message).toBe('edited offline'));
    const [saved] = await records();
    const next = page(true);
    const send = await next.peer.expectAsync(
      'messages.sendInThread',
      (params) => params['message'] === 'edited offline',
    );
    expect(send.params).toMatchObject({ clientGeneratedId: item.clientGeneratedId, threadId: '93', replyToId: '95' });
    expect((await records())[0].expiresAt).toBe(saved.expiresAt);
    send.flush({ ...wireMessage, clientGeneratedId: item.clientGeneratedId, message: 'edited offline' });
    await vi.waitFor(async () => expect(await records()).toEqual([]));
    next.peer.verify();
  });

  it.each([false, true])(
    'keeps the frozen create distinct from an edit or recall after a lost ACK (recall %s)',
    async (cancel) => {
      const first = page(true);
      const item = first.outbox.enqueue(testChat.id, undefined, 'original', text);
      const request = await first.peer.expectAsync('messages.send');
      if (cancel) await first.outbox.cancel(item);
      else first.outbox.edit(item, 'changed', text);
      await vi.waitFor(async () => {
        const [saved] = await records();
        expect(saved.frozen?.body.clientGeneratedId).toBe(item.clientGeneratedId);
        if (cancel) expect(saved.cancelled).toBe(true);
        else expect(saved.body.message).toBe('changed');
      });
      const next = page(true);
      const restored = await vi.waitFor(() => {
        const row = next.outbox.items()[0];
        expect(row).toBeDefined();
        return row;
      });
      const accepted = { ...wireMessage, clientGeneratedId: item.clientGeneratedId, message: 'original' };
      if (cancel) {
        next.peer.expectNone('messages.send');
        expect(restored.cancelled()).toBe(true);
        next.connection.accept({ ...testMessage, message: 'original', clientGeneratedId: item.clientGeneratedId });
        (await next.peer.expectAsync('messages.delete')).flush(null);
      } else {
        (await next.peer.expectAsync('messages.send', request.params)).flush(accepted);
        (await next.peer.expectAsync('messages.edit', (p) => p['message'] === 'changed')).flush({
          ...accepted,
          message: 'changed',
        });
      }
      await vi.waitFor(async () => expect(await records()).toEqual([]));
      next.peer.verify();
    },
  );

  it('restores refused stickers for explicit retry using only their sticker ID', async () => {
    const first = page(true);
    const sticker = {
      id: encodeId('99'),
      emoji: '🍵',
      name: '',
      createdAt: '',
      isFavorited: false,
      media: { id: encodeId('98'), url: '/sticker.png', size: 2, contentType: 'image/png' },
    };
    const item = first.outbox.enqueue(testChat.id, undefined, '', {
      ...text,
      messageType: MessageType.sticker,
      sticker,
    });
    (await first.peer.expectAsync('messages.send')).error(RpcErrorCode.Forbidden);
    await item.operation;
    await vi.waitFor(async () => expect((await records())[0].failed).toBe(true));
    expect(JSON.stringify(await records())).not.toContain('/sticker.png');
    const next = page(true);
    const restored = await vi.waitFor(() => {
      const row = next.outbox.items()[0];
      expect(row?.delivery()).toBe(MessageDelivery.Failed);
      return row;
    });
    next.resync.next();
    next.peer.expectNone('messages.send');
    const retry = next.outbox.retry(restored);
    (await next.peer.expectAsync('messages.send', (p) => p['stickerId'] === '99')).flush({
      ...wireMessage,
      clientGeneratedId: item.clientGeneratedId,
      messageType: MessageType.sticker,
    });
    await retry;
    await vi.waitFor(async () => expect(await records()).toEqual([]));
  });

  it.each([RpcErrorCode.Overloaded, RpcErrorCode.Forbidden])(
    'can replace a definitively refused create and preserves its retry policy across a refresh (%s)',
    async (reason) => {
      const first = page(true);
      const item = first.outbox.enqueue(testChat.id, undefined, 'before', text);
      (await first.peer.expectAsync('messages.send')).error(reason);
      await item.operation;
      await vi.waitFor(async () => expect((await records())[0].failed).toBe(true));
      const next = page(true);
      if (reason === RpcErrorCode.Forbidden) {
        const row = await vi.waitFor(() => {
          const restored = next.outbox.items()[0];
          expect(restored?.delivery()).toBe(MessageDelivery.Failed);
          return restored;
        });
        next.outbox.edit(row, 'after', text);
      }
      const body = reason === RpcErrorCode.Forbidden ? 'after' : 'before';
      const replay = await next.peer.expectAsync('messages.send', (p) => p['message'] === body);
      expect(replay.params?.['clientGeneratedId']).toBe(item.clientGeneratedId);
      replay.flush({ ...wireMessage, clientGeneratedId: item.clientGeneratedId, message: body });
      await vi.waitFor(async () => expect(await records()).toEqual([]));
      next.peer.verify();
    },
  );

  it('deletes a queued creation on cancel and skips expired records on startup', async () => {
    const first = page(false);
    const item = first.outbox.enqueue(testChat.id, undefined, 'remove me', text);
    await item.saved;
    await first.outbox.cancel(item);
    expect(await records()).toEqual([]);
    const expiring = first.outbox.enqueue(testChat.id, undefined, 'old', text);
    await expiring.saved;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + OUTBOX_LIFETIME + 1);
    const next = page(true);
    await vi.waitFor(async () => expect(await records()).toEqual([]));
    next.peer.expectNone('messages.send');
    expect(next.outbox.items()).toEqual([]);
  });

  it('keeps an offline cancellation after its cleanup transaction aborts', async () => {
    const first = page(false);
    const item = first.outbox.enqueue(testChat.id, undefined, 'cancelled', text);
    expect(await item.saved).toBe(true);
    const remove = IDBObjectStore.prototype.delete;
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(function (this: IDBObjectStore, key) {
      const request = remove.call(this, key);
      this.transaction.abort();
      return request;
    });
    await first.outbox.cancel(item);
    expect(first.outbox.items()).toEqual([]);
    expect((await records())[0]).toMatchObject({ cancelled: true });
    const next = page(true);
    await vi.waitFor(async () => expect(await records()).toEqual([]));
    next.peer.expectNone('messages.send');
  });

  it.each([1, 2])('retries the same bubble after storage write %i aborts before sending', async (attempt) => {
    const first = page(true);
    const put = IDBObjectStore.prototype.put;
    let writes = 0;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value) {
      const request = put.call(this, value);
      if (++writes === attempt) this.transaction.abort();
      return request;
    });
    const item = first.outbox.enqueue(testChat.id, undefined, 'retry storage', text);
    await vi.waitFor(() => expect(item.saveFailed?.()).toBe(true));
    await item.operation;
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(first.outbox.items()).toEqual([item]);
    expect(first.outbox.hasVolatileChanges()).toBe(attempt === 1);
    expect(writes).toBe(attempt === 2 ? 3 : 1);
    first.resync.next();
    first.peer.expectNone('messages.send');

    first.connection.connected.set(false);
    await first.outbox.retryFromBubble(item);
    expect(item.delivery()).toBe(MessageDelivery.Sending);
    expect(first.outbox.hasVolatileChanges()).toBe(false);
    first.peer.expectNone('messages.send');
    expect(await records()).toMatchObject([{ body: { clientGeneratedId: item.clientGeneratedId } }]);

    first.connection.connected.set(true);
    first.resync.next();
    const send = await first.peer.expectAsync('messages.send');
    expect(send.params).toMatchObject({ clientGeneratedId: item.clientGeneratedId, message: 'retry storage' });
    expect(await records()).toMatchObject([{ frozen: { body: { clientGeneratedId: item.clientGeneratedId } } }]);
    send.flush({ ...wireMessage, clientGeneratedId: item.clientGeneratedId, message: 'retry storage' });
    await vi.waitFor(async () => expect(await records()).toEqual([]));
    first.peer.verify();
  });

  it('holds an unsaved cancellation across reconnect and retries the cancellation from the bubble', async () => {
    const first = page(false);
    const item = first.outbox.enqueue(testChat.id, undefined, 'do not deliver', text);
    expect(await item.saved).toBe(true);
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value) {
      const request = put.call(this, value);
      this.transaction.abort();
      return request;
    });
    await first.outbox.cancel(item);
    expect(present).toHaveBeenCalled();
    expect(item.delivery()).toBe(MessageDelivery.Failed);
    expect(item.cancelled()).toBe(false);
    expect(first.outbox.hasVolatileChanges()).toBe(true);
    first.connection.connected.set(true);
    first.resync.next();
    expect((await records())[0].cancelled).toBe(false);
    first.peer.expectNone('messages.send');
    await first.outbox.retryFromBubble(item);
    expect(first.outbox.items()).toEqual([]);
    expect(await records()).toEqual([]);
    first.peer.expectNone('messages.send');
  });

  it('sends only the caption after refresh, dropping both unresolved attachment IDs and attachment-only messages', async () => {
    const first = page(false);
    const media = { ...text, attachmentIds: [encodeId('83')] };
    const pure = first.outbox.enqueue(testChat.id, undefined, '', media);
    const item = first.outbox.enqueue(testChat.id, encodeId('92'), 'caption', media, undefined, encodeId('95'));
    expect(await item.saved).toBe(true);
    expect(first.outbox.hasVolatileChanges()).toBe(true);
    const stored = await records();
    expect(stored).toHaveLength(1);
    expect(stored[0].body.attachmentIds).toEqual([]);
    const next = page(true);
    const send = await next.peer.expectAsync('messages.sendInThread');
    expect(send.params).toMatchObject({
      clientGeneratedId: item.clientGeneratedId,
      message: 'caption',
      attachmentIds: [],
      threadId: '92',
      replyToId: '95',
    });
    expect(next.outbox.items().some((row) => row.clientGeneratedId === pure.clientGeneratedId)).toBe(false);
    send.flush({ ...wireMessage, clientGeneratedId: item.clientGeneratedId, message: 'caption' });
    await vi.waitFor(async () => expect(await records()).toEqual([]));
    next.peer.verify();
  });

  it('keeps delivered attachments when caption replay discovers the original creation and an edit is pending', async () => {
    const first = page(true);
    const item = first.outbox.enqueue(testChat.id, undefined, 'original', { ...text, attachmentIds: [encodeId('83')] });
    expect((await first.peer.expectAsync('messages.send')).params?.['attachmentIds']).toEqual(['83']);
    first.outbox.edit(item, 'changed caption', text);
    await vi.waitFor(async () => {
      const [saved] = await records();
      expect(saved.body.message).toBe('changed caption');
      expect(saved.frozen?.body.attachmentIds).toEqual([]);
    });
    const next = page(true);
    const replay = await next.peer.expectAsync('messages.send');
    expect(replay.params).toMatchObject({
      clientGeneratedId: item.clientGeneratedId,
      message: 'original',
      attachmentIds: [],
    });
    const original = {
      ...wireMessage,
      clientGeneratedId: item.clientGeneratedId,
      message: 'original',
      hasAttachments: true,
      attachments: [{ id: '83', url: '/image', kind: 'image/png', fileName: 'photo.png', size: 42 }],
    };
    replay.error(RpcErrorCode.Conflict, 'conflict', { code: 'clientGeneratedIdConflict', existingMessage: original });
    const edit = await next.peer.expectAsync('messages.edit');
    expect(edit.params).toMatchObject({ message: 'changed caption', attachmentIds: ['83'] });
    edit.flush({ ...original, message: 'changed caption', isEdited: true });
    await vi.waitFor(async () => expect(await records()).toEqual([]));
    next.peer.verify();
  });

  it('scans on account and visibility changes while reconnect wakes the in-memory queue', async () => {
    const first = page(false);
    const item = first.outbox.enqueue(testChat.id, undefined, 'backlog', text);
    await item.saved;
    const scan = vi.spyOn(TestBed.inject(OutboxStorage), 'restore');
    const session = TestBed.inject(SessionStore);
    session.user.update((user) => user && { ...user, username: 'updated' });
    TestBed.tick();
    expect(scan).not.toHaveBeenCalled();
    first.connection.connected.set(true);
    first.resync.next();
    (await first.peer.expectAsync('messages.send')).flush({
      ...wireMessage,
      clientGeneratedId: item.clientGeneratedId,
    });
    await item.operation;
    expect(scan).not.toHaveBeenCalled();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(scan).toHaveBeenCalledTimes(1);
    await scan.mock.results[0].value;
    session.user.set({ ...testUser, uid: testUser.uid + 1 });
    TestBed.tick();
    expect(scan).toHaveBeenCalledTimes(2);
    expect(scan.mock.calls[1][0]).toBe(testUser.uid + 1);
    await scan.mock.results[1].value;
  });

  it('takes ownership only once across tabs and checks the current account', async () => {
    const first = page(false);
    const item = first.outbox.enqueue(testChat.id, undefined, 'private', text);
    await item.saved;
    const storage = TestBed.inject(OutboxStorage);
    const controller = new AbortController();
    const accept = vi.fn();
    await storage.restore(testUser.uid, controller.signal, accept);
    await storage.restore(testUser.uid + 1, controller.signal, accept);
    expect(accept).not.toHaveBeenCalled();
    await first.outbox.cancel(item);
    // Wait until the cancelled message's lock has been released.
    const environment = new URL('/_api', location.origin).href;
    await navigator.locks.request(
      'chahua-outbox:' + JSON.stringify([environment, testUser.uid, item.clientGeneratedId]),
      { mode: 'exclusive' },
      () => {},
    );
    expect(accept).not.toHaveBeenCalled();
    controller.abort();
  });

  it('allows only one of two simultaneous restorers to own an orphaned record', async () => {
    page(false, testUser.uid + 1);
    const storage = TestBed.inject(OutboxStorage);
    const expiresAt = Date.now() + OUTBOX_LIFETIME;
    const clientGeneratedId = crypto.randomUUID();
    const orphan = storage.create(testUser.uid, clientGeneratedId, expiresAt);
    await orphan.save({
      chatId: testChat.id,
      body: { ...text, clientGeneratedId, message: 'orphan' },
      revision: 0,
      expiresAt,
      cancelled: false,
      failed: false,
      retryable: true,
    });
    await orphan.close(false);
    const owners: OutboxRecord[] = [];
    const claim = () => storage.restore(testUser.uid, new AbortController().signal, (record) => owners.push(record));
    try {
      await Promise.all([claim(), claim()]);
      expect(owners).toHaveLength(1);
    } finally {
      await Promise.all(owners.map((record) => record.close(true)));
    }
  });

  it('expires queued text before sending on a delayed reconnect and only guards volatile changes', async () => {
    const first = page(false);
    const item = first.outbox.enqueue(testChat.id, undefined, 'text', text);
    expect(first.outbox.hasVolatileChanges()).toBe(true);
    await item.saved;
    expect(first.outbox.hasVolatileChanges()).toBe(false);
    const [stored] = await records();
    vi.spyOn(Date, 'now').mockReturnValue(stored.expiresAt);
    first.connection.connected.set(true);
    first.resync.next();
    first.peer.expectNone('messages.send');
    await vi.waitFor(async () => expect(await records()).toEqual([]));
    first.connection.connected.set(false);
    first.outbox.enqueueEdit(testMessage, undefined, 'edit', text);
    first.outbox.enqueue(testChat.id, undefined, '', { ...text, attachmentIds: [encodeId('99')] });
    expect(first.outbox.hasVolatileChanges()).toBe(true);
    expect(await records()).toEqual([]);
  });
});
