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

  afterEach(() => peer.verify());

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
});
