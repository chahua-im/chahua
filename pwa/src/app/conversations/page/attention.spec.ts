import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { type MessageResponse, NotificationType } from '../../../generated/models';
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer, type RpcTestRequest } from '../../api/rpc-testing';
import { decodeId, encodeId } from '../../api/snowflake-id';
import { testChat, testMessage, testUser, wireChat } from '../../api/testing';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { SessionStore } from '../../session/session-store';
import { ConversationNavigation } from '../conversation-navigation';
import { ConversationStore, LoadResult } from '../conversation-store';
import { ConversationAttention } from './attention';
import { ConversationPosition, type NavigationTarget } from './position';
import { ConversationScope } from './scope';
import { ConversationTimeline } from './timeline';

describe('ConversationAttention', () => {
  const chatId = wireChat.id;
  const first = '2026-10-20T00:00:00Z';
  const second = '2026-10-20T00:00:01Z';
  const third = '2026-10-20T00:00:02Z';
  const blocked = signal(new Set<number>());
  const items = signal<MessageResponse[]>([]);
  const goTo = vi.fn<(target: NavigationTarget, startedAt: number) => Promise<LoadResult>>();
  let peer: RpcTestPeer;
  let attention: ConversationAttention;

  beforeEach(() => {
    items.set([]);
    blocked.set(new Set());
    goTo.mockReset().mockResolvedValue(LoadResult.Success);
    TestBed.configureTestingModule({
      providers: [
        ...provideRpcTesting(),
        { provide: SessionStore, useValue: { user: signal(testUser) } },
        { provide: BlockedGroupMessages, useValue: { activeIds: blocked } },
        { provide: ConversationNavigation, useValue: { isOpen: () => true } },
        { provide: ConversationStore, useValue: { items } },
        { provide: ConversationTimeline, useValue: { rows: signal([]) } },
        {
          provide: ConversationPosition,
          useValue: { viewportConfirmed: signal(false), explicitNavigation: signal(undefined) },
        },
        {
          provide: ChatStore,
          useValue: {
            get: () => testChat,
            conversationInfo: () => testChat,
            cachedUnreadReactions: vi.fn(),
            cachedUnreadMentions: vi.fn().mockReturnValue(0),
            lastReadMessageId: () => undefined,
            knownSender: () => undefined,
            applyReactionRead: vi.fn(),
          },
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    attention = TestBed.runInInjectionContext(() => {
      const scope = new ConversationScope(signal(testChat.id), signal(undefined), signal(undefined));
      scope.active.set(true);
      return new ConversationAttention(
        { content: signal(undefined), messageElements: signal([]), readingCovered: signal(false) },
        scope,
        TestBed.inject(ConversationTimeline),
        TestBed.inject(ConversationPosition),
        goTo,
      );
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    peer.verify();
  });

  function notify(id: string, actorUid = 2, notificationType: NotificationType = NotificationType.reaction) {
    attention.notify({ chatId: testChat.id, messageId: encodeId(id), actorUid, notificationType });
  }

  function snapshot(after?: string) {
    return peer.expect('chats.listUnreadReactions', after ? { chatId, after } : { chatId });
  }

  async function respond(request: RpcTestRequest, messageIds: string[], readThrough = first) {
    request.flush({ messageIds, readThrough });
    // Let the firstValueFrom continuation apply the snapshot before the next event.
    await Promise.resolve();
  }

  function start(...messageIds: string[]) {
    attention.enter();
    return respond(snapshot(), messageIds);
  }

  function acknowledge(readThrough = first) {
    return peer.expect('chats.acknowledgeReactions', { chatId, readThrough });
  }

  // Simulate the visibility observer's callback. The page tests exercise its actual dwell timer.
  function seen(id: string) {
    attention['dismissReaction'](encodeId(id));
  }

  function targets() {
    return attention['reactionTargets']().map(decodeId);
  }

  it('keeps the jump available until every target is seen and acknowledges only once', async () => {
    await start('102', '101');
    seen('101');
    expect(targets()).toEqual(['102']);
    expect(attention.canJumpReaction()).toBe(true);
    peer.expectNone('chats.acknowledgeReactions');
    seen('102');
    expect(attention.canJumpReaction()).toBe(false);
    const ack = acknowledge();
    await attention.jumpToNextReaction();
    expect(goTo).not.toHaveBeenCalled();
    peer.expectNone('chats.acknowledgeReactions');
    ack.flush({ unreadReactions: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    attention.enter();
    peer.expectNone('chats.acknowledgeReactions');
  });

  it.each([false, true])(
    'keeps a visible offscreen reaction before the snapshot despite a later blocked actor (summary: %s)',
    async (summary) => {
      blocked.set(new Set([2]));
      notify('90', 3);
      const request = snapshot();
      if (summary)
        attention.updateReactions(encodeId('90'), [{ emoji: '👍', count: 2, reactors: [{ uid: 3 }, { uid: 2 }] }]);
      notify('90', 2);
      expect(targets()).toEqual([]);
      await respond(request, ['90']);
      expect(targets()).toEqual(['90']);
      peer.expectNone('chats.listUnreadReactions');
    },
  );

  it('keeps the viewed boundary and the newer blocked hint on the same message', async () => {
    blocked.set(new Set([2]));
    await start('101', '102');
    seen('101');
    notify('101');
    attention.updateReactions(encodeId('102'), [{ emoji: '👍', count: 1, reactors: [{ uid: 2 }] }]);
    attention.enter();
    acknowledge().flush({ unreadReactions: 1 });
    const delta = await peer.expectAsync('chats.listUnreadReactions', { chatId, after: first });
    await respond(delta, ['101'], second);
    expect(targets()).toEqual([]);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it('merges sorted unique targets and restores a visited target only with a new reaction', async () => {
    await start('101', '102');
    seen('101');
    notify('103');
    await respond(snapshot(first), ['102', '103'], second);
    expect(targets()).toEqual(['103', '102']);
    notify('101');
    await respond(snapshot(second), ['101'], third);
    expect(targets()).toEqual(['103', '102', '101']);
  });

  it('advances an empty delta without restoring viewed targets or dropping pending ones', async () => {
    await start('102', '101');
    seen('101');
    notify('101');
    await respond(snapshot(first), [], second);
    expect(targets()).toEqual(['102']);
    notify('103');
    await respond(snapshot(second), ['103'], third);
    expect(targets()).toEqual(['103', '102']);
  });

  it('retries a failed delta from the last successful boundary without acknowledging', async () => {
    await start('101');
    notify('102');
    snapshot(first).error(RpcErrorCode.Unavailable);
    await Promise.resolve();
    seen('101');
    peer.expectNone('chats.acknowledgeReactions');
    attention.enter();
    await respond(snapshot(first), ['102'], second);
    expect(targets()).toEqual(['102']);
  });

  it.each([false, true])(
    'waits for the pending delta before acknowledging (returning target: %s)',
    async (returning) => {
      await start(...(returning ? ['102', '101'] : ['101']));
      if (returning) seen('101');
      notify('102');
      const delta = snapshot(first);
      seen(returning ? '102' : '101');
      peer.expectNone('chats.acknowledgeReactions');
      // The delta can include a new reaction on 101 before its own notification arrives.
      const next = returning ? '101' : '102';
      await respond(delta, [next], second);
      expect(targets()).toEqual([next]);
      peer.expectNone('chats.acknowledgeReactions');
      seen(next);
      acknowledge(second).flush({ unreadReactions: 0 });
    },
  );

  it('keeps a new reaction on the same target during a jump', async () => {
    await start('101');
    goTo.mockImplementationOnce(async () => {
      notify('101');
      await respond(snapshot(first), ['101'], second);
      return LoadResult.Success;
    });
    await attention.jumpToNextReaction();
    expect(goTo).toHaveBeenCalledOnce();
    expect(targets()).toEqual(['101']);
    peer.expectNone('chats.acknowledgeReactions');
  });

  it.each([false, true])(
    'queries newer reactions only after acknowledgement (notification in flight: %s)',
    async (notified) => {
      await start('101');
      seen('101');
      const ack = acknowledge();
      if (notified) notify('101');
      peer.expectNone('chats.listUnreadReactions');
      ack.flush({ unreadReactions: 1 });
      const delta = await peer.expectAsync('chats.listUnreadReactions', { chatId, after: first });
      await respond(delta, ['101'], second);
      expect(targets()).toEqual(['101']);
      peer.expectNone('chats.acknowledgeReactions');
    },
  );

  it('resolves a page of missing targets with one jump and one acknowledgement', async () => {
    await start('101', '102', '103');
    goTo.mockImplementationOnce(async () => {
      expect(
        attention.reactionTargetOnPage(undefined, {
          messages: [],
          chatSettings: testUser,
          membershipMessagePolicy: testChat.membershipMessagePolicy,
        }),
      ).toBeUndefined();
      return LoadResult.Missing;
    });
    await attention.jumpToNextReaction();
    expect(goTo).toHaveBeenCalledOnce();
    expect(targets()).toEqual([]);
    acknowledge().flush({ unreadReactions: 0 });
  });

  it('retries a failed jump but skips a confirmed missing target in oldest-first order', async () => {
    await start('102', '101');
    goTo.mockResolvedValueOnce(LoadResult.Failed).mockResolvedValueOnce(LoadResult.Missing);
    await attention.jumpToNextReaction();
    expect(targets()).toEqual(['102', '101']);
    await attention.jumpToNextReaction();
    expect(goTo.mock.calls.map(([target]) => target)).toMatchObject(
      ['101', '101', '102'].map((id) => ({ messageId: encodeId(id) })),
    );
    expect(targets()).toEqual(['102']);
    peer.expectNone('chats.acknowledgeReactions');
    seen('102');
    expect(attention.canJumpReaction()).toBe(false);
    acknowledge().flush({ unreadReactions: 0 });
  });

  it('coalesces notifications during a snapshot into one additional delta', async () => {
    notify('101');
    const pending = snapshot();
    notify('102');
    notify('102');
    notify('102');
    await respond(pending, ['101']);
    await respond(snapshot(first), ['102'], second);
    expect(targets()).toEqual(['102', '101']);
  });

  it('keeps the cursor unchanged when the initial snapshot fails', async () => {
    notify('101');
    snapshot().error(RpcErrorCode.Internal);
    await Promise.resolve();
    peer.expectNone('chats.acknowledgeReactions');
    await start('101');
    expect(targets()).toEqual(['101']);
  });

  it('remembers a blocked actor outside the window until a visible actor reacts', async () => {
    blocked.set(new Set([2]));
    notify('90');
    peer.expectNone('chats.listUnreadReactions');
    notify('101', 3);
    await respond(snapshot(), ['101', '90']);
    expect(targets()).toEqual(['101']);
    notify('90', 3);
    await respond(snapshot(first), ['90'], second);
    expect(targets()).toEqual(['101', '90']);
    peer.expectNone('reactions.list');
  });

  it('keeps visible targets until a full reconnect snapshot replaces the old list', async () => {
    blocked.set(new Set([2]));
    notify('90');
    notify('101', 3);
    await respond(snapshot(), ['102', '101', '90']);
    expect(targets()).toEqual(['102', '101']);

    attention.invalidate();
    attention.enter();
    expect(targets()).toEqual(['102', '101']);
    snapshot().error(RpcErrorCode.Unavailable);
    await Promise.resolve();
    expect(targets()).toEqual(['102', '101']);

    attention.enter();
    await respond(snapshot(), ['101'], second);
    expect(targets()).toEqual(['101']);
    seen('101');
    acknowledge(second).flush({ unreadReactions: 0 });
  });

  it('rechecks known sources when rows leave the window and the block list changes', async () => {
    blocked.set(new Set([2]));
    const reaction = { emoji: '👍', count: 1, reactors: [{ uid: 2 }] };
    items.set([
      { ...testMessage, id: encodeId('101'), clientGeneratedId: '101', reactions: [reaction] },
      { ...testMessage, id: encodeId('102'), clientGeneratedId: '102', reactions: [{ ...reaction, count: 2 }] },
    ]);
    await start('101', '102', '103');
    expect(targets()).toEqual(['103', '102']);
    items.set([]);
    expect(targets()).toEqual(['103', '102']);
    blocked.set(new Set());
    expect(targets()).toEqual(['103', '102', '101']);
    blocked.set(new Set([2]));
    expect(targets()).toEqual(['103', '102']);
    attention.updateReactions(encodeId('101'), [{ ...reaction, count: 2, reactors: [{ uid: 2 }, { uid: 3 }] }]);
    expect(targets()).toEqual(['103', '102', '101']);
  });

  it('ignores blocked mentions and replies even when their IDs arrive in a pending snapshot', async () => {
    blocked.set(new Set([2]));
    const store = TestBed.inject(ChatStore);
    vi.mocked(store.cachedUnreadReactions).mockReturnValue(0);
    vi.mocked(store.cachedUnreadMentions).mockReturnValue(undefined);
    attention.enter();
    const pending = peer.expect('chats.listMentions', { chatId });
    notify('101', 2, NotificationType.mention);
    notify('102', 2, NotificationType.reply);
    pending.flush({ messageIds: ['101', '102', '103'] });
    await Promise.resolve();
    expect(attention.mentionRemaining()).toBe(1);
    await attention.jumpToNextMention();
    expect(goTo.mock.calls[0][0]).toMatchObject({ messageId: encodeId('103') });
  });

  it('coalesces mention notifications before and during a query and merges its targets', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const mention = (id: string) => notify(id, 2, NotificationType.mention);
    mention('101');
    mention('101');
    await vi.advanceTimersByTimeAsync(99);
    peer.expectNone('chats.listMentions');
    await vi.advanceTimersByTimeAsync(1);
    const pending = peer.expect('chats.listMentions', { chatId });
    mention('102');
    pending.flush({ messageIds: ['101'] });
    await vi.advanceTimersByTimeAsync(100);
    peer.expect('chats.listMentions', { chatId }).flush({ messageIds: ['102', '101'] });
    await vi.advanceTimersByTimeAsync(100);
    expect(attention.mentionRemaining()).toBe(2);
    await attention.jumpToNextMention();
    expect(goTo.mock.calls[0][0]).toMatchObject({ messageId: encodeId('101') });
    expect(attention.mentionRemaining()).toBe(1);
  });
});
