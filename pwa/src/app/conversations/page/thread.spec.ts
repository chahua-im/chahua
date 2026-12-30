import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom, Subject } from 'rxjs';
import { vi } from 'vitest';
import { SpeakingMode, type MessageResponse, type ThreadSubscriptionStatusResponse } from '../../../generated/models';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { testChat, testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { ChatStore } from '../../chats/chat-store';
import { allowsSpeaking, type SpeakingAction } from '../../chats/speaking';
import { SessionStore } from '../../session/session-store';
import { ConversationNavigation } from '../conversation-navigation';
import { ConversationStore } from '../conversation-store';
import { ConversationScope } from './scope';
import { ConversationThread, ThreadError } from './thread';

describe('ConversationThread', () => {
  const rootId = encodeId('100');
  const subscription = signal<ThreadSubscriptionStatusResponse | undefined>(undefined);
  let scope: ConversationScope;
  let thread: ConversationThread;
  let peer: RpcTestPeer;
  let inbox: ChatStore;
  const windowMessages = signal<MessageResponse[]>([]);

  beforeEach(() => {
    windowMessages.set([]);
    subscription.set({ subscribed: false, archived: false, muted: false });
    TestBed.configureTestingModule({
      providers: [
        ...provideRpcTesting(),
        { provide: SessionStore, useValue: { user: signal(testUser) } },
        { provide: BlockedGroupMessages, useValue: { hides: () => false } },
        { provide: ConversationNavigation, useValue: { isOpen: () => true } },
        { provide: ConversationStore, useValue: { items: windowMessages } },
        {
          provide: ChatStore,
          useValue: {
            conversationInfo: () => testChat,
            isAccessible: () => true,
            threadSummary: () => undefined,
            canSpeak: (_id: SnowflakeID, action: SpeakingAction) => allowsSpeaking(SpeakingMode.repliesOnly, action),
            subscription,
            cachedSubscription: subscription,
            loadSubscription: vi.fn().mockResolvedValue(undefined),
            subscribeThread: vi.fn().mockResolvedValue(undefined),
            setThreadArchived: vi.fn().mockResolvedValue(undefined),
          },
        },
      ],
    });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    inbox = TestBed.inject(ChatStore);
    TestBed.runInInjectionContext(() => {
      scope = new ConversationScope(signal(testChat.id), signal(rootId), signal(undefined));
      scope.active.set(true);
      thread = new ConversationThread(scope);
      thread.watchSubscription();
    });
    TestBed.tick();
  });

  afterEach(() => peer.verify());

  function respondWithRoot(replyCount: number) {
    peer.expect('messages.get', { chatId: wireChat.id, messageId: '100' }).flush({
      ...wireMessage,
      id: '100',
      threadInfo: { replyCount },
    });
  }

  it('keeps the restored title while refreshing a root displaced by the 50th reply', async () => {
    const root = { ...testMessage, id: rootId, threadInfo: { replyCount: 49 } };
    const replies = Array.from({ length: 50 }, (_, i) => ({
      ...testMessage,
      id: encodeId(String(101 + i)),
      replyRootId: rootId,
    }));
    windowMessages.set([root, ...replies.slice(0, 49)]);
    await thread.loadThreadRoot();
    expect(thread.threadRoot()).toBe(root);
    peer.expectNone('messages.get');
    windowMessages.set(replies);
    TestBed.tick();
    expect(thread.threadRoot()).toBe(root);
    respondWithRoot(50);
    await Promise.resolve();
    expect(thread['topicMessageCount']()).toBe(51);
    windowMessages.set(replies.slice(1));
    TestBed.tick();
    peer.expectNone('messages.get');
  });

  it('keeps the latest reply count when the root read started before the last reply disappeared', async () => {
    const loading = thread.loadThreadRoot();
    const update = { chatId: testChat.id, threadRootId: rootId, replyCount: 0, lastReplyAt: testMessage.createdAt };
    thread.updateRoot(update);
    respondWithRoot(1);
    await loading;
    expect(thread.threadRoot()?.message).toBe(testMessage.message);
    expect(thread['topicMessageCount']()).toBe(1);
    expect(thread.canSendMessage()).toBe(false);
    thread.updateRoot({ ...update, replyCount: 1 });
    expect(thread.canSendMessage()).toBe(true);
  });

  it('redacts a root recalled before the detail response arrives', async () => {
    const loading = thread.loadThreadRoot();
    thread.onRecall(new Set([rootId]));
    respondWithRoot(2);
    await loading;
    expect(thread.threadRoot()?.isDeleted).toBe(true);
    expect(thread.threadRoot()?.message).toBeUndefined();
    expect(thread['topicMessageCount']()).toBe(2);
  });

  it('keeps a live root edit when its earlier detail response arrives late', async () => {
    const loading = thread.loadThreadRoot();
    thread.replaceRoot({ ...testMessage, id: rootId, message: '新内容', threadInfo: { replyCount: 2 } });
    respondWithRoot(1);
    await loading;
    expect(thread.threadRoot()?.message).toBe('新内容');
    expect(thread['topicMessageCount']()).toBe(3);
  });

  it('uses the inbox subscription as the only state for following, archiving and restoring a topic', async () => {
    const action = () => thread.threadAction()?.label;
    await thread.updateThread();
    expect(inbox.subscribeThread).toHaveBeenCalledWith(testChat.id, rootId);
    expect(action()).toBe('conversation.actions.subscribeThread');

    subscription.set({ subscribed: true, archived: false, muted: false });
    expect(action()).toBe('conversation.actions.archiveThread');
    await thread.updateThread();
    expect(inbox.setThreadArchived).toHaveBeenLastCalledWith(testChat.id, rootId, true);
    expect(action()).toBe('conversation.actions.archiveThread');

    subscription.set({ subscribed: true, archived: true, muted: false });
    expect(action()).toBe('conversation.actions.unarchiveThread');
    await thread.updateThread();
    expect(inbox.setThreadArchived).toHaveBeenLastCalledWith(testChat.id, rootId, false);
    expect(action()).toBe('conversation.actions.unarchiveThread');
    subscription.set({ subscribed: true, archived: false, muted: false });
    expect(action()).toBe('conversation.actions.archiveThread');
  });

  it('shows the subscribe action before the status arrives and acts on what it showed', async () => {
    subscription.set(undefined);
    expect(thread.threadAction()?.label).toBe('conversation.actions.subscribeThread');
    const updating = thread.updateThread();
    expect(thread.threadUpdating()).toBe(true);
    subscription.set({ subscribed: true, archived: false, muted: false });
    await updating;
    expect(inbox.loadSubscription).toHaveBeenCalledWith(testChat.id, rootId);
    expect(inbox.subscribeThread).not.toHaveBeenCalled();
    expect(inbox.setThreadArchived).not.toHaveBeenCalled();
    expect(thread.threadUpdating()).toBe(false);
  });

  it('loads a missing canonical subscription after the owner invalidates it', () => {
    subscription.set(undefined);
    TestBed.tick();
    expect(inbox.loadSubscription).toHaveBeenCalledOnce();
    expect(inbox.loadSubscription).toHaveBeenCalledWith(testChat.id, rootId);
    expect(thread['subscription']()).toBeUndefined();
  });

  it('does not report a subscription failure from an earlier visit to the same topic', async () => {
    vi.mocked(inbox.loadSubscription).mockRejectedValueOnce(new Error('Previous visit failed'));
    const loading = thread.loadSubscription();
    scope.entryVersion.update((version) => version + 1);
    await loading;
    expect(thread.threadError()).toBeUndefined();
  });

  it('keeps a new topic action busy when a previous visit’s action finishes', async () => {
    const newAction = new Subject<void>();
    vi.mocked(inbox.subscribeThread)
      .mockRejectedValueOnce(new Error('Previous action failed'))
      .mockReturnValueOnce(firstValueFrom(newAction));
    const oldUpdating = thread.updateThread();
    scope.entryVersion.update((version) => version + 1);
    expect(thread.threadUpdating()).toBe(false);
    const newUpdating = thread.updateThread();
    await oldUpdating;
    expect(thread.threadUpdating()).toBe(true);
    expect(thread.threadError()).toBeUndefined();
    newAction.error(new Error('Current action failed'));
    await newUpdating;
    expect(thread.threadUpdating()).toBe(false);
    expect(thread.threadError()).toBe(ThreadError.Update);
  });
});
