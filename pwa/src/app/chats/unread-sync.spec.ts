import { DestroyRef, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import {
  ServerWsMessageType,
  UnreadCategory,
  type ConversationRef,
  type ConversationState,
  type ReadChange,
  type ServerWsMessage,
  type UnreadCollection,
  type UnreadSnapshotRequest,
  type UnreadSnapshotResponse,
  type UnreadState,
  type UnreadStatesRequest,
  type UnreadStatesResponse,
} from '../../generated/models';
import { RpcApi } from '../../generated/rpc-api';
import { Connection, ResyncReason } from '../api/connection';
import { encodeId } from '../api/snowflake-id';
import { mockRealtime, testChat, testMessage, testUser } from '../api/testing';
import { MessageSync } from '../messages/message-sync';
import { Diagnostics } from '../pwa/diagnostics';
import { SessionStore } from '../session/session-store';
import { appBadgeFromCollections } from './conversation-views';
import { createUnreadSync, type UnreadSync } from './unread-sync';

const a = { chatId: testChat.id };
const b = { chatId: encodeId('9007199254740994') };
const aThread = { ...a, threadId: testMessage.id };

function state(scope: ConversationRef, unreadMessageCount: number, changes: Partial<UnreadState> = {}): UnreadState {
  return {
    ...scope,
    category: scope.threadId == null ? UnreadCategory.group : UnreadCategory.thread,
    archived: false,
    muted: false,
    hasUnreadMention: false,
    hasUnreadReaction: false,
    lastReadMessageId: null,
    reactionsReadAt: null,
    unreadMessageCount,
    ...changes,
  };
}

function totals(unreadMessageCount: number, unreadConversationCount: number): UnreadCollection[] {
  return [
    {
      category: UnreadCategory.group,
      archived: false,
      muted: false,
      unreadMessageCount,
      unreadConversationCount,
      badgeConversationCount: unreadConversationCount,
      hasUnreadMention: false,
      hasUnreadReaction: false,
    },
  ];
}

const tick = () => Promise.resolve();

interface Request<Params, Result> {
  params: Params;
  result: Subject<Result>;
}

function reply<Result>(request: { result: Subject<Result> }, result: Result) {
  request.result.next(result);
  request.result.complete();
}

describe('negotiated unread sync', () => {
  let sync: UnreadSync;
  const events$ = new Subject<ServerWsMessage>();
  const resync$ = new Subject<ResyncReason>();
  const connected = signal(true);
  const unreadSync = signal(true);
  const messageSync = signal(false);
  const waitForResume = vi.fn<() => Promise<void>>();
  const user = signal(testUser);
  const diagnostics = { record: vi.fn(), recordError: vi.fn() };
  const snapshots: Request<UnreadSnapshotRequest, UnreadSnapshotResponse>[] = [];
  const selections: Request<UnreadStatesRequest, UnreadStatesResponse>[] = [];

  function page(index: number, contributions: UnreadState[], fields: Partial<UnreadSnapshotResponse> = {}) {
    reply(snapshots[index], { complete: true, personalRevision: '1', sharedRevision: '1', contributions, ...fields });
  }

  function selected(index: number, states: UnreadState[], personalRevision = '1', sharedRevision = '1') {
    reply(selections[index], { personalRevision, sharedRevision, states });
  }

  function message() {
    events$.next({
      type: ServerWsMessageType.message,
      payload: { ...testMessage, sender: { ...testMessage.sender, uid: 2 } },
    });
  }

  function personal(change: ReadChange) {
    events$.next({ type: ServerWsMessageType.conversationReadStateChanged, payload: { change } });
  }

  const group = () =>
    sync.collections()?.find((entry) => entry.category === UnreadCategory.group && !entry.archived && !entry.muted);

  beforeEach(() => {
    snapshots.length = selections.length = 0;
    connected.set(true);
    unreadSync.set(true);
    messageSync.set(false);
    waitForResume.mockReset().mockResolvedValue(undefined);
    user.set(testUser);
    diagnostics.record.mockClear();
    diagnostics.recordError.mockClear();
    TestBed.configureTestingModule({
      providers: [
        { provide: Connection, useValue: mockRealtime({ events$, resync$, connected, unreadSync }) },
        { provide: SessionStore, useValue: { user } },
        { provide: MessageSync, useValue: { active: messageSync, waitForResume, canNotify: () => true } },
        { provide: Diagnostics, useValue: diagnostics },
        {
          provide: RpcApi,
          useValue: {
            chats: {
              getUnreadSnapshot: (params: UnreadSnapshotRequest) => {
                const result = new Subject<UnreadSnapshotResponse>();
                snapshots.push({ params, result });
                return result;
              },
              getUnreadStates: (params: UnreadStatesRequest) => {
                const result = new Subject<UnreadStatesResponse>();
                selections.push({ params, result });
                return result;
              },
            },
          },
        },
      ],
    });
    sync = TestBed.runInInjectionContext(() =>
      createUnreadSync(inject(Connection), inject(SessionStore), inject(RpcApi), inject(DestroyRef), () => false),
    );
  });

  it('ignores a mute for an unseen topic, but protects an overlapping unread scan', async () => {
    const mute = () =>
      events$.next({
        type: ServerWsMessageType.threadMembershipChanged,
        payload: {
          chatId: a.chatId,
          threadRootId: aThread.threadId,
          muteOnly: true,
          status: { subscribed: true, archived: false, muted: true },
        },
      });
    sync.activate();
    mute();
    page(0, [state(aThread, 1, { subscribed: true })]);
    await tick();
    expect(selections[0].params.conversations).toEqual([aThread]);
    selected(0, []);
    mute();
    await tick();
    expect(selections).toHaveLength(1);
  });

  it('batches distinct watched scopes and reuses zero and omitted selections without an account snapshot', async () => {
    const scopes = Array.from({ length: 101 }, (_, i) => ({ chatId: encodeId(String(100 + i)) }));
    const accept = vi.fn<(states: ConversationState[]) => void>();
    const release = sync.watch([...scopes, scopes[0]], accept);
    const first = sync.select(scopes[0]);
    await tick();
    expect(selections[0].params.conversations).toEqual(scopes.slice(0, 100));
    selected(
      0,
      scopes.slice(0, 100).map((scope) => state(scope, 0)),
    );
    expect(accept.mock.lastCall?.[0].map(({ chatId }) => chatId)).toEqual(
      scopes.slice(0, 100).map(({ chatId }) => chatId),
    );
    await tick();
    expect(selections[1].params.conversations).toEqual([scopes[100]]);
    selected(1, []);
    await expect(first).resolves.toMatchObject({ accessible: true, unreadCount: 0 });
    expect(accept.mock.lastCall?.[0]).toMatchObject([{ ...scopes[100], accessible: false }]);
    release();
    await expect(sync.select(scopes[100])).resolves.toMatchObject({ accessible: false });
    expect(selections).toHaveLength(2);
    expect(snapshots).toHaveLength(0);
  });

  it('shows the first summary immediately and repairs keys touched again during reconciliation', async () => {
    sync.activate();
    page(0, [state(a, 2)], { collections: totals(4, 2), complete: false, nextAfter: a });
    expect(group()?.unreadMessageCount).toBe(4);
    expect(sync.loading()).toBe(false);
    await tick();
    expect(snapshots[1].params.after).toEqual(a);
    message();
    page(1, [state(b, 2)]);
    await tick();
    expect(selections[0].params.conversations).toEqual([a]);
    personal({ kind: 'markedUnread', state: state(a, 5), personalRevision: '2' });
    selected(0, [state(a, 3)]);
    expect(group()?.unreadMessageCount).toBe(4);
    await tick();
    expect(selections[1].params.conversations).toEqual([a]);
    selected(1, [state(a, 5)], '2');
    expect(group()).toMatchObject({ unreadMessageCount: 7, unreadConversationCount: 2 });
    sync.activate();
    expect(snapshots).toHaveLength(2);
  });

  it('does not starve other snapshot keys while the first repair batch keeps changing', async () => {
    sync.activate();
    const scopes = Array.from({ length: 101 }, (_, i) => ({ chatId: encodeId(String(100 + i)) }));
    for (const scope of scopes) sync.invalidate(scope);
    page(0, []);
    await tick();
    expect(selections[0].params.conversations).toEqual(scopes.slice(0, 100));
    for (const scope of scopes.slice(0, 100)) sync.invalidate(scope);
    selected(0, []);
    await tick();
    expect(selections[1].params.conversations).toContainEqual(scopes[100]);
  });

  it('orders personal revisions independently for reading and reactions, including RPC echoes', async () => {
    const seen: ConversationState[] = [];
    const rewound: ConversationRef[] = [];
    sync.changes$.subscribe((states) => seen.push(...states));
    sync.rewound$.subscribe((scope) => rewound.push(scope));
    const lookup = sync.select(a);
    await tick();
    selected(0, [state(a, 2, { hasUnreadReaction: true })], '9007199254740992');
    await lookup;
    personal({
      ...a,
      kind: 'reactionsRead',
      hasUnreadReaction: false,
      reactionsReadAt: '2026-09-05T12:00:01Z',
      personalRevision: '9007199254740995',
    });
    personal({
      kind: 'markedUnread',
      state: state(a, 4, { hasUnreadReaction: true }),
      personalRevision: '9007199254740994',
    });
    expect(seen.at(-1)).toMatchObject({ unreadCount: 4, unreadReactions: 0 });
    sync.advanced(a, { lastReadMessageId: testMessage.id, caughtUp: true, personalRevision: '9007199254740993' });
    expect(seen.at(-1)).toMatchObject({ unreadCount: 4, unreadReactions: 0 });
    const response = { lastReadMessageId: testMessage.id, caughtUp: true, personalRevision: '9007199254740996' };
    sync.advanced(a, response);
    const accepted = seen.length;
    personal({ ...a, ...response, kind: 'advanced' });
    expect(seen).toHaveLength(accepted);
    personal({ kind: 'markedUnread', state: state(a, 4), personalRevision: '9007199254740994' });
    expect(rewound).toEqual([a]);
    expect(seen.at(-1)).toMatchObject({ lastReadMessageId: testMessage.id, unreadCount: 0, unreadReactions: 0 });
    expect(selections).toHaveLength(1);
  });

  it('does not let late pages or a selective reply restore a revoked chat or its threads', async () => {
    sync.activate();
    const lookup = sync.select(aThread);
    await tick();
    page(0, [state(a, 2)], { collections: totals(6, 2), complete: false, nextAfter: a });
    await tick();
    sync.revoke(a.chatId);
    await expect(lookup).resolves.toMatchObject({ accessible: false });
    selected(0, [state(aThread, 5, { subscribed: true })]);
    page(1, [state(aThread, 5, { subscribed: true }), state(b, 4)]);
    expect(group()).toMatchObject({ unreadMessageCount: 4, unreadConversationCount: 1 });
    expect(sync.collections()?.find((entry) => entry.category === UnreadCategory.thread)?.unreadConversationCount).toBe(
      0,
    );
    await expect(sync.select(a)).resolves.toMatchObject({ accessible: false });
  });

  it('keeps warm same-account counts during reconnect without leaking them to another account', async () => {
    sync.activate();
    page(0, [state(a, 3)], { complete: false, nextAfter: a, collections: totals(3, 1) });
    await tick();
    connected.set(false);
    TestBed.tick();
    connected.set(true);
    resync$.next(ResyncReason.Connected);
    expect(group()?.unreadMessageCount).toBe(3);
    expect(snapshots[2].params.after).toBeUndefined();
    page(1, [state(b, 19)]);
    expect(group()?.unreadMessageCount).toBe(3);
    user.set({ ...testUser, uid: 2 });
    expect(sync.collections()).toBeUndefined();
    page(2, [state(a, 30)]);
    expect(sync.collections()).toBeUndefined();
    TestBed.tick();
    page(3, [state(b, 5)]);
    expect(group()?.unreadMessageCount).toBe(5);
  });

  it('waits for message resume before either RPC and does not calibrate each replayed chat', async () => {
    sync.activate();
    page(0, [state(a, 2)]);
    let resumed!: () => void;
    waitForResume.mockReturnValue(
      new Promise<void>((resolve) => {
        resumed = resolve;
      }),
    );

    connected.set(false);
    TestBed.tick();
    messageSync.set(true);
    connected.set(true);
    resync$.next(ResyncReason.Connected);
    message();
    const lookup = sync.select(b);
    await tick();
    expect(waitForResume).toHaveBeenCalledOnce();
    expect(group()?.unreadMessageCount).toBe(2);
    expect(snapshots).toHaveLength(1);
    expect(selections).toHaveLength(0);

    resumed();
    await tick();
    await tick();
    expect(snapshots[1].params.after).toBeUndefined();
    expect(selections[0].params.conversations).toEqual([b]);
    selected(0, [state(b, 1)]);
    page(1, [state(a, 3), state(b, 1)]);
    await expect(lookup).resolves.toMatchObject({ unreadCount: 1 });
    expect(group()?.unreadMessageCount).toBe(4);
    expect(selections).toHaveLength(1);
  });

  it('waits for a fresh read cursor after reconnect even if a metadata change arrives first', async () => {
    const accept = vi.fn<(states: ConversationState[]) => void>();
    const changes = vi.fn<(states: ConversationState[]) => void>();
    sync.changes$.subscribe(changes);
    sync.watch([a], accept);
    await tick();
    selected(0, [state(a, 0, { lastReadMessageId: testMessage.id })]);
    expect(accept).toHaveBeenCalledOnce();
    expect(changes).toHaveBeenCalledOnce();

    connected.set(false);
    TestBed.tick();
    connected.set(true);
    resync$.next(ResyncReason.Connected);
    events$.next({ type: ServerWsMessageType.chatArchiveStateChanged, payload: { ...a, archived: true } });
    expect(accept).toHaveBeenCalledOnce();
    expect(changes).toHaveBeenCalledOnce();

    await tick();
    selected(1, [state(a, 3, { archived: true })], '2');
    expect(accept.mock.lastCall?.[0]).toMatchObject([{ ...a, unreadCount: 3, lastReadMessageId: undefined }]);
    expect(accept).toHaveBeenCalledTimes(2);
  });

  it('keeps counts capped without losing the exact sum and updates a known scope without reading it again', async () => {
    sync.activate();
    page(0, [state(a, 400), state(b, 700), state(aThread, 0, { subscribed: true, hasUnreadReaction: true })]);
    expect(group()).toMatchObject({ unreadMessageCount: 1000, unreadConversationCount: 2 });
    expect(
      sync.collections()?.find((entry) => entry.category === UnreadCategory.thread && !entry.archived && !entry.muted),
    ).toMatchObject({ unreadConversationCount: 0, hasUnreadReaction: true });
    message();
    sync.revoke(b.chatId);
    await tick();
    expect(group()).toMatchObject({ unreadMessageCount: 401, unreadConversationCount: 1 });
    expect(selections).toHaveLength(0);
  });

  it('replaces warm totals as soon as the new first page arrives on manual refresh', async () => {
    sync.activate();
    page(0, [state(a, 3)]);
    sync.refresh();
    sync.refresh();
    await tick();
    expect(snapshots).toHaveLength(2);
    expect(group()?.unreadMessageCount).toBe(3);
    page(1, [state(a, 1)], { complete: false, nextAfter: a, collections: totals(2, 2) });
    expect(group()).toMatchObject({ unreadMessageCount: 2, unreadConversationCount: 2 });
    await tick();
    page(2, [state(b, 1)]);
    expect(group()).toMatchObject({ unreadMessageCount: 2, unreadConversationCount: 2 });
  });

  it('keeps an inaccessible selective result when an older snapshot page contains the same chat', async () => {
    sync.activate();
    page(0, [state(a, 1)], { complete: false, nextAfter: a, collections: totals(4, 2) });
    const lookup = sync.select(b);
    await tick();
    selected(0, [], '5', '5');
    await expect(lookup).resolves.toMatchObject({ accessible: false });
    page(1, [state(b, 3)], { personalRevision: '4', sharedRevision: '4' });
    expect(group()).toMatchObject({ unreadMessageCount: 1, unreadConversationCount: 1 });
    await expect(sync.select(b)).resolves.toMatchObject({ accessible: false });
  });

  it('reports missing unread sync without attempting account or selective requests', async () => {
    unreadSync.set(false);
    sync.activate();
    sync.invalidate(a);
    message();
    await tick();
    expect(snapshots).toHaveLength(0);
    expect(selections).toHaveLength(0);
    expect(sync.error()).toBe(true);
    expect(sync.loading()).toBe(false);
    expect(diagnostics.recordError).toHaveBeenCalledExactlyOnceWith('unread.negotiation.failed', expect.any(Error));
    await expect(sync.select(a)).rejects.toMatchObject({ kind: 'disconnected' });
  });

  it.each(['continuation', 'repair'] as const)(
    'recovers a failed %s on the next coalesced invalidation',
    async (step) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        sync.activate();
        const failure = new Error('temporary failure');
        if (step === 'continuation') {
          page(0, [state(a, 4)], { complete: false, nextAfter: a, collections: totals(9, 2) });
          await tick();
          snapshots[1].result.error(failure);
        } else {
          sync.invalidate(a);
          page(0, [state(a, 4)], { collections: totals(9, 2) });
          await tick();
          selections[0].result.error(failure);
        }
        expect(sync.error()).toBe(true);
        expect(group()?.unreadMessageCount).toBe(9);
        const requests = snapshots.length;
        vi.advanceTimersByTime(1000);
        expect(snapshots).toHaveLength(requests);

        sync.invalidate(a);
        sync.invalidate(b);
        vi.advanceTimersByTime(1000);
        expect(snapshots).toHaveLength(requests + 1);
        expect(snapshots[requests].params.after).toBeUndefined();
        expect(group()?.unreadMessageCount).toBe(9);
        page(requests, [state(b, 3)]);
        expect(group()?.unreadMessageCount).toBe(3);
        expect(sync.error()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('applies a known timed mute expiry even when its conversation calibration is still pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const mutedUntil = new Date(Date.now() + 500).toISOString();
      sync.activate();
      page(0, [state(a, 2, { muted: true, muteOverride: false, mutedUntil })]);
      expect(appBadgeFromCollections(sync.collections()!, false)).toBe(0);
      sync.invalidate(a);
      await tick();
      expect(selections[0].params.conversations).toEqual([a]);
      vi.advanceTimersByTime(500);
      await tick();
      expect(appBadgeFromCollections(sync.collections()!, false)).toBe(1);
      selections[0].result.error(new Error('temporarily unavailable'));
      await tick();
      expect(appBadgeFromCollections(sync.collections()!, false)).toBe(1);
      expect(selections).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts each eligible conversation once across attention, mute expiry, and reconciliation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const c = { chatId: encodeId('9007199254740995') };
      const d = { chatId: encodeId('9007199254740996') };
      const until = new Date(Date.now() + 500).toISOString();
      const badge = (messages = false) => appBadgeFromCollections(sync.collections()!, messages);
      sync.activate();
      page(0, [
        state(a, 2, { muted: true, muteOverride: false, mutedUntil: until }),
        state(b, 0, { hasUnreadReaction: true }),
        state(c, 1, { muted: true, muteOverride: true, hasUnreadMention: true, hasUnreadReaction: true }),
        state(d, 8, { archived: true, hasUnreadMention: true }),
        state(aThread, 9, { subscribed: true, hasUnreadReaction: true }),
      ]);
      expect([badge(), badge(true)]).toEqual([3, 9]);

      vi.advanceTimersByTime(500);
      await tick();
      expect([badge(), badge(true)]).toEqual([4, 11]);
      expect(selections).toHaveLength(0);

      personal({
        ...b,
        kind: 'reactionsRead',
        personalRevision: '2',
        reactionsReadAt: new Date().toISOString(),
        hasUnreadReaction: false,
      });
      await tick();
      expect(badge()).toBe(3);
      events$.next({
        type: ServerWsMessageType.notificationSettingsChanged,
        payload: { muteGroupChatsByDefault: true, muteDirectChatsByDefault: false },
      });
      await tick();
      expect([badge(), badge(true)]).toEqual([3, 11]); // A's explicit override survives the new default.
      sync.invalidate(c);
      await tick();
      expect(selections[0].params.conversations).toEqual([c]);
      selected(0, [state(c, 1, { muted: true, muteOverride: true })], '3');
      await tick();
      expect(badge()).toBe(2);
      sync.invalidate(aThread);
      await tick();
      selected(1, [state(aThread, 9, { subscribed: false })], '4');
      await tick();
      expect([badge(), badge(true)]).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });
});
