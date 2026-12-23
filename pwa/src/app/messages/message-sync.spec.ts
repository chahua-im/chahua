import { signal } from '@angular/core';
import { Heat } from './thread-discovery';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { vi } from 'vitest';
import { Connection, ResyncReason } from '../api/connection';
import { RpcTestPeer, provideRpcTesting, type RpcTestRequest } from '../api/rpc-testing';
import { RpcTransport } from '../api/rpc-transport';
import { decodeId, encodeId } from '../api/snowflake-id';
import { wireChat, wireMessage } from '../api/testing';
import { MessageSync } from './message-sync';

const chatId = wireChat.id;

function open(peer: RpcTestPeer, uid = 1) {
  TestBed.inject(RpcTransport).open({ token: 'fixture', appVersion: 'test' }).subscribe();
  peer.open();
  peer
    .expect('session.open')
    .flush({ protocolVersion: 1, authenticated: true, uid, clientId: 'fixture', messageSync: 1 });
}

function baseline(peer: RpcTestPeer, chatId: string, cursor: string) {
  peer.notify('events.messageSyncReset', { chatId, cursor, reason: 'noBaseline' });
}

describe('MessageSync', () => {
  let peer: RpcTestPeer;
  let sync: MessageSync;
  let connection: Connection;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRpcTesting()] });
    peer = TestBed.inject(RpcTestPeer);
    connection = TestBed.inject(Connection);
    sync = TestBed.inject(MessageSync);
  });

  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.restoreAllMocks();
    }
  });

  it('starts an empty resume before publishing Connected and sends 129 checkpoints in two chunks', async () => {
    let claimed: RpcTestRequest | undefined;
    const watching = connection.resync$.subscribe((state) => {
      if (state === ResyncReason.Connected) claimed = peer.expect('messageSync.resume');
    });
    open(peer);
    watching.unsubscribe();
    expect(claimed?.params).toEqual({ chats: [], last: true });
    const ids = Array.from({ length: 129 }, (_, index) => String(9007199254740993n + BigInt(index)));
    for (const [index, id] of ids.entries()) baseline(peer, id, `cursor-${index}`);
    claimed!.flush({});
    await sync.waitForResume();

    const owner = {};
    sync.setPriority(encodeId(ids[128]), owner);
    sync.clearPriority({});
    open(peer);
    const first = peer.expect('messageSync.resume');
    expect(first.params).toEqual({
      chats: ids.slice(0, 128).map((chatId, index) => ({ chatId, cursor: `cursor-${index}` })),
      last: false,
    });
    peer.expectNone('messageSync.resume');
    first.flush({});
    const second = await peer.expectAsync('messageSync.resume');
    expect(second.params).toEqual({
      chats: [{ chatId: ids[128], cursor: 'cursor-128' }],
      last: true,
      priorityChatId: ids[128],
    });
    second.flush({});
    await sync.waitForResume();
  });

  it('finishes the visible chat on its ready frame while other chats are still resuming', async () => {
    open(peer);
    baseline(peer, chatId, 'visible');
    baseline(peer, '321', 'other');
    peer.expect('messageSync.resume').flush({});
    await sync.waitForResume();

    const owner = {};
    const visible = encodeId(chatId);
    sync.setPriority(visible, owner);
    open(peer);
    const resume = peer.expect('messageSync.resume');
    expect(sync.replayingChat()).toBe(visible);
    peer.notify('events.messageSyncReady', { chatId: '321', cursor: 'other' });
    expect(sync.replayingChat()).toBe(visible);
    peer.notify('events.messageSyncReady', { chatId, cursor: 'visible' });
    expect(sync.replayingChat()).toBeUndefined();
    resume.flush({});
    await sync.waitForResume();
  });

  it.each(['wrong', undefined])(
    'reconnects and applies nothing when the installed baseline does not match (%s)',
    (from) => {
      const reconnect = vi.spyOn(TestBed.inject(RpcTransport), 'reconnect');
      const changes = vi.fn();
      connection.changes$.subscribe(changes);
      open(peer);
      const resume = peer.expect('messageSync.resume');
      if (from != null) baseline(peer, chatId, 'baseline');
      resume.flush({});
      peer.notify('events.messageSyncBatch', {
        chatId,
        from: from ?? 'missing checkpoint',
        to: 'next',
        changes: [{ kind: 'upsert', appeared: true, message: wireMessage }],
      });
      expect(reconnect).toHaveBeenCalledOnce();
      expect(changes).not.toHaveBeenCalled();
    },
  );

  it('ignores an old acknowledgement across account switches and keeps wire IDs lossless', async () => {
    open(peer);
    baseline(peer, chatId, 'first user');
    const prior = peer.expect('messageSync.resume');
    const previous = sync.waitForResume().catch((error: unknown) => error);
    open(peer, 2);
    const current = peer.expect('messageSync.resume', { chats: [], last: true });
    prior.flush({});
    expect(await previous).toEqual(expect.objectContaining({ kind: 'disconnected' }));
    const settled = vi.fn();
    const wait = sync.waitForResume().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    const id = '9223372036854775807';
    baseline(peer, id, 'new baseline');
    current.flush({});
    await wait;
    const changes = vi.fn();
    connection.changes$.subscribe(changes);
    peer.notify('events.messageSyncBatch', {
      chatId: id,
      from: 'new baseline',
      to: 'next',
      changes: [{ kind: 'delete', messageId: '9223372036854775806', threadRootId: '9223372036854775805' }],
    });
    const [{ payload }] = changes.mock.calls[0];
    expect(decodeId(payload.chatId)).toBe(id);
    expect(payload.messageIds.map(decodeId)).toEqual(['9223372036854775806']);
    expect(payload.threadRootIds.map(decodeId)).toEqual(['9223372036854775805']);
  });

  it('round-trips a page request ID above 32 bits through the generated codec', async () => {
    open(peer);
    const resume = peer.expect('messageSync.resume');
    baseline(peer, chatId, 'baseline');
    resume.flush({});
    sync['requestId'] = 2 ** 32 - 1;
    const loaded = firstValueFrom(sync.page({ chatId: encodeId(chatId) }, () => {}));
    const page = await peer.expectAsync('messageSync.page', { chatId, requestId: 2 ** 32 });
    peer.notify('events.messageSyncPageResult', { chatId, requestId: 2 ** 32, at: null, page: null });
    page.flush({});
    expect(await loaded).toEqual({ chatId: encodeId(chatId), requestId: 2 ** 32, at: null, page: null });
  });

  describe('group thread discovery', () => {
    const id = encodeId(chatId);
    const visible = signal(true);
    const lastReplyAt = '2026-12-01T12:00:00Z';
    const activity = {
      lastReplyAt,
      hotUntil: '2026-12-01T12:00:01Z',
      warmUntil: '2026-12-01T12:00:02Z',
      activeUntil: '2026-12-01T12:00:03Z',
    };
    const item = { threadRootId: wireMessage.id, replyCount: 9, rootPreview: wireMessage, activity };
    function snapshot(request: RpcTestRequest, at = 'initial') {
      peer.notify('events.threadDiscoverySnapshot', {
        ...request.params,
        at,
        chatId,
        serverNow: lastReplyAt,
        items: [item],
      });
      request.flush({});
    }
    const bind = () => TestBed.runInInjectionContext(() => sync.discovery.bind(() => id, visible));
    beforeEach(async () => {
      visible.set(true);
      open(peer);
      baseline(peer, chatId, 'initial');
      peer.expect('messageSync.resume').flush({});
      await sync.waitForResume();
    });
    afterEach(() => vi.useRealTimers());

    it('shares one snapshot and expires both heat levels and the item by server time without polling', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const items = bind();
      const other = bind();
      TestBed.tick();
      const request = peer.expect('threadDiscovery.snapshot');
      expect(request.params?.['chatId']).toBe(chatId);
      snapshot(request);
      expect(other()).toBe(items());
      expect(items()?.[0].threadRootId).toBe(encodeId(wireMessage.id));
      expect(items()?.[0].rootPreview?.id).toBe(encodeId(wireMessage.id));
      expect(items()?.[0].heat).toBe(Heat.Hot);
      vi.advanceTimersByTime(1000);
      expect(items()?.[0].heat).toBe(Heat.Warm);
      vi.advanceTimersByTime(1000);
      expect(items()?.[0].heat).toBe(Heat.Normal);
      vi.advanceTimersByTime(1000);
      expect(items()).toEqual([]);
      peer.expectNone('threadDiscovery.snapshot');
      visible.set(false);
      TestBed.tick();
      await Promise.resolve();
      const stop = peer.expect('threadDiscovery.snapshot');
      expect(stop.params?.['stop']).toBe(true);
      stop.flush({});
    });

    it('applies out-of-window roots, withheld previews and removals on the continuous cursor', async () => {
      const items = bind();
      TestBed.tick();
      snapshot(peer.expect('threadDiscovery.snapshot'));
      const update = { ...wireMessage, id: '403', threadInfo: { replyCount: 15, activity } };
      const batch = (from: string, to: string, changes: unknown[]) =>
        peer.notify('events.messageSyncBatch', { chatId, from, to, changes });
      batch('initial', 'a', [{ kind: 'upsert', message: update, appeared: false }]);
      expect(items()?.map((t) => decodeId(t.threadRootId))).toEqual(['403', wireMessage.id]);
      batch('a', 'b', [
        { kind: 'upsert', message: { ...update, isDeleted: true }, appeared: false },
        { kind: 'delete', messageId: '101', threadRootId: '403' },
      ]);
      expect(items()?.[0].rootPreview).toBeNull();
      open(peer);
      const resume = peer.expect('messageSync.resume');
      expect(resume.params?.['threadDiscoveryChatId']).toBe(chatId);
      batch('b', 'c', [{ kind: 'upsert', message: wireMessage, appeared: false }]);
      peer.notify('events.messageSyncReady', { chatId, cursor: 'c' });
      resume.flush({});
      await sync.waitForResume();
      expect(items()?.length).toBe(1);
      peer.expectNone('threadDiscovery.snapshot');
      batch('c', 'd', [{ kind: 'delete', messageId: '403', threadRootId: null }]);
      expect(items()).toEqual([]);
      peer.notify('events.messageSyncRevoked', { chatId });
      expect(items()).toBeUndefined();
    });

    it('rejects stale snapshots, allows a retry and clears on access reset or account change', async () => {
      const items = bind();
      TestBed.tick();
      snapshot(peer.expect('threadDiscovery.snapshot'), 'outdated');
      expect(items()).toBeUndefined();
      expect(sync.discovery.failed()).toBe(true);
      sync.discovery.retry();
      snapshot(peer.expect('threadDiscovery.snapshot'));
      expect(items()).toHaveLength(1);
      peer.notify('events.messageSyncReset', { chatId, reason: 'visibilityChanged', cursor: 'changed' });
      expect(items()).toBeUndefined();
      const late = peer.expect('threadDiscovery.snapshot');
      peer.notify('events.messageSyncRevoked', { chatId });
      snapshot(late, 'changed');
      expect(items()).toBeUndefined();
      sync.reset();
      expect(sync.discovery.resumeChatId).toBeUndefined();
    });
  });
});
