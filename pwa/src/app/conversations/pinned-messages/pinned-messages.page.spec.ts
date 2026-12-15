import { By } from '@angular/platform-browser';
import { Message } from '../../messages/message/message';
import { MessageNavigation } from '../conversation-navigation';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular';
import { vi } from 'vitest';
import { GroupRole, MessageType, ServerWsMessageType, type MessageResponse } from '../../../generated/models';
import { Connection } from '../../api/connection';
import { RpcTestPeer, provideRpcTesting } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testMessage, testUser, wireChat, wireMessage } from '../../api/testing';
import { MessageAction } from '../../messages/message-menu/message-menu';
import { MessageNotice } from '../../messages/message-notice';
import { SessionStore } from '../../session/session-store';
import { Preferences } from '../../settings/preferences';
import { PinnedMessagesPage } from './pinned-messages.page';

const savedSnapshot = () => ({
  id: '500',
  originalChatId: wireChat.id,
  originalMessageId: wireMessage.id,
  originalThreadRootId: '100',
  originalCreatedAt: '2026-08-01T12:00:00Z',
  originalSenderUid: 1,
  savedAt: '2026-09-07T12:00:00Z',
  canLocateContext: true,
  chat: { id: wireChat.id, name: '保存时的群名' },
  sender: { uid: 1, name: '保存时的作者', gender: 0 },
  message: '收藏快照内容',
  messageType: MessageType.text,
  attachments: [],
  mentions: [],
});

describe('PinnedMessagesPage', () => {
  let fixture: ComponentFixture<PinnedMessagesPage>;
  let page: PinnedMessagesPage;
  let peer: RpcTestPeer;

  beforeEach(async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    await TestBed.configureTestingModule({
      imports: [PinnedMessagesPage],
      providers: [
        provideIonicAngular({ animated: false }),
        provideRouter([]),
        provideRpcTesting(),
        SessionStore,
        Preferences,
      ],
    }).compileComponents();
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    TestBed.inject(SessionStore).user.set(testUser);
    fixture = TestBed.createComponent(PinnedMessagesPage);
    page = fixture.componentInstance;
  });

  afterEach(() => {
    peer.verify();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function pins(role = GroupRole.admin, thread = false, deleted = false) {
    fixture.componentRef.setInput('id', wireChat.id);
    if (thread) fixture.componentRef.setInput('threadId', '100');
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...structuredClone(wireChat), myRole: role });
    peer
      .expect(
        thread ? 'pins.listForThread' : 'pins.list',
        thread ? { chatId: wireChat.id, threadRootId: '100' } : { chatId: wireChat.id },
      )
      .flush({
        pins: [
          {
            id: '200',
            chatId: wireChat.id,
            pinnedAt: '2026-09-07T12:00:00Z',
            pinnedBy: 1,
            message: { ...structuredClone(wireMessage), isDeleted: deleted },
            ...(thread ? { threadRootId: '100' } : {}),
          },
        ],
      });
    await fixture.whenStable();
    fixture.detectChanges();
    return page['pins']().items()[0];
  }

  function select(message: MessageResponse) {
    page['menu']()!['selection'].set({
      messageId: message.id,
      element: document.createElement('div'),
      rect: new DOMRect(),
      own: true,
    });
  }

  async function settle() {
    for (let step = 0; step < 8; step++) await Promise.resolve();
    fixture.detectChanges();
  }

  it('renders scoped pins without a composer or real-conversation read requests', async () => {
    const pin = await pins(GroupRole.admin, true);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('置顶消息');
    expect(fixture.debugElement.query(By.directive(Message)).injector.get(Message).groupId()).toBe(testMessage.chatId);
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-footer')).toBeNull();
    expect(page['backHref']()).toBe(`/chats/chat/${wireChat.id}/thread/100`);
    expect(fixture.nativeElement.querySelector('.collection-actions')).toBeNull();
    expect(fixture.nativeElement.querySelector('.message-date')).not.toBeNull();
    page['locateMessage'](pin.message, pin.message.id);
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', '100'], {
      info: new MessageNavigation(encodeId(wireChat.id), encodeId('100'), encodeId(wireMessage.id)),
    });
    peer.expectNone('chats.getUnreadCount');
    peer.expectNone('threads.getReadState');
  });

  it.each([false, true])(
    'resolves incomplete reaction ownership before acting on a remote pin (list pending: %s)',
    async (listPending) => {
      fixture.componentRef.setInput('id', wireChat.id);
      fixture.detectChanges();
      peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...wireChat, myRole: GroupRole.admin });
      const pending = peer.expect('pins.list', { chatId: wireChat.id });
      if (!listPending) {
        pending.flush({ pins: [] });
        await fixture.whenStable();
      }
      const reaction = {
        emoji: '👍',
        count: 8,
        reactors: [{ uid: 2 }, { uid: 3 }, { uid: 4 }, { uid: 5 }, { uid: 6 }],
      };
      const pinId = '200';
      TestBed.inject(Connection).acceptPin({
        type: ServerWsMessageType.pinAdded,
        payload: {
          chatId: testMessage.chatId,
          messageId: testMessage.id,
          pinId: encodeId(pinId),
          pin: {
            id: encodeId(pinId),
            chatId: testMessage.chatId,
            pinnedAt: wireMessage.createdAt,
            pinnedBy: 2,
            message: { ...testMessage, reactions: [{ ...reaction, reactedByMe: false }] },
          },
        },
      });
      fixture.detectChanges();
      const message = page['messages']()[0];
      expect(message.reactions[0].reactedByMe).toBeUndefined();
      peer.expectNone('messages.get');
      const acting = page['menu']()!.reactTo(message, reaction.emoji);
      const authoritative = { ...wireMessage, reactions: [{ ...reaction, reactedByMe: true }] };
      if (listPending) {
        pending.flush({
          pins: [
            { id: pinId, chatId: wireChat.id, pinnedAt: wireMessage.createdAt, pinnedBy: 2, message: authoritative },
          ],
        });
      } else {
        const lookup = await peer.expectAsync('messages.get', { chatId: wireChat.id, messageId: wireMessage.id });
        lookup.flush(authoritative);
      }
      const removing = await peer.expectAsync('reactions.remove', {
        chatId: wireChat.id,
        messageId: wireMessage.id,
        emoji: reaction.emoji,
      });
      removing.flush(null);
      await acting;
      expect(page['messages']()[0].reactions[0].reactedByMe).toBe(false);
      peer.expectNone('reactions.add');
      peer.expectNone('messages.get');
      peer.expectNone('pins.list');
    },
  );

  it.each([false, true])(
    'omits recalled pins from messages and date groups, including initial loading: %s',
    async (deleted) => {
      const pin = await pins(GroupRole.admin, false, deleted);
      if (!deleted)
        TestBed.inject(Connection).acceptChange({
          type: ServerWsMessageType.messageDeleted,
          payload: { ...pin.message, isDeleted: true },
        });
      await settle();
      expect(page['messages']()).toEqual([]);
      expect(fixture.nativeElement.querySelector('app-message, .message-date')).toBeNull();
      expect(fixture.nativeElement.querySelector('.message-list').textContent).toContain('暂无置顶消息');
    },
  );

  it('keeps a recalled pin while its topic is still reachable', async () => {
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    peer.expect('groups.get', { chatId: wireChat.id }).flush({ ...structuredClone(wireChat), myRole: GroupRole.admin });
    peer.expect('pins.list', { chatId: wireChat.id }).flush({
      pins: [
        {
          id: '200',
          chatId: wireChat.id,
          pinnedAt: '2026-09-07T12:00:00Z',
          pinnedBy: 1,
          message: { ...structuredClone(wireMessage), isDeleted: true, message: null, threadInfo: { replyCount: 2 } },
        },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(page['messages']()).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('app-message')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.message-list').textContent).toContain('消息已删除');
    expect(fixture.nativeElement.querySelector('.message-list').textContent).not.toContain('暂无置顶消息');
  });

  it('requires confirmation before deleting a pin from its own thread scope', async () => {
    const pin = await pins(GroupRole.admin, true);
    const alert = fixture.nativeElement.querySelector('ion-alert') as HTMLIonAlertElement;
    const openAlert = vi.spyOn(alert, 'isOpen', 'set').mockImplementation(() => {});
    select(pin.message);
    await page['menu']()!['choose'](MessageAction.Pin);
    fixture.detectChanges();
    expect(openAlert).toHaveBeenCalledWith(true);
    peer.expectNone('pins.deleteForThread');
    await page['menu']()!['confirm'](new CustomEvent('didDismiss', { detail: { role: 'cancel' } }));
    expect(page['pins']().items()).toHaveLength(1);
    select(pin.message);
    await page['menu']()!['choose'](MessageAction.Pin);
    const removing = page['menu']()!['confirm'](new CustomEvent('didDismiss', { detail: { role: 'confirm' } }));
    await Promise.resolve();
    peer.expect('pins.deleteForThread', { chatId: wireChat.id, threadRootId: '100', pinId: '200' }).flush(null);
    await removing;
    expect(page['pins']().items()).toEqual([]);
  });

  it('does not offer or execute unpin for a regular member', async () => {
    const pin = await pins(GroupRole.member);
    expect(
      [...fixture.nativeElement.querySelectorAll('ion-button')].some((button) =>
        (button as HTMLElement).textContent?.includes('取消置顶'),
      ),
    ).toBe(false);
    select(pin.message);
    await page['menu']()!['choose'](MessageAction.Pin);
    expect(page['menu']()!['confirmation']()).toBeUndefined();
    await page['menu']()!['confirm'](new CustomEvent('didDismiss', { detail: { role: 'confirm' } }));
    peer.expectNone('pins.delete');
    page['menu']()!['selection'].set(undefined);
  });

  it('saves a pinned original message using the saved-messages API', async () => {
    const pin = await pins();
    select(pin.message);
    const saving = page['menu']()!['choose'](MessageAction.Save);
    await settle();
    peer.expect('savedMessages.listForChat', { chatId: wireChat.id, limit: 50 }).flush({ savedMessages: [] });
    await settle();
    peer.expect('savedMessages.save', { messageId: wireMessage.id }).flush(savedSnapshot());
    await saving;
    expect(page['menu']()!['notice']()).toBe(MessageNotice.Saved);
  });

  it('opens the original topic for replies and quoted-message jumps', async () => {
    const pin = await pins(GroupRole.admin, true);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    select(pin.message);
    await page['menu']()!['choose'](MessageAction.Reply);
    expect(navigate).toHaveBeenLastCalledWith(['/chats/chat', wireChat.id, 'thread', '100'], {
      queryParams: { reply: wireMessage.id },
    });
    page['locateMessage'](pin.message, encodeId('101'));
    expect(navigate).toHaveBeenLastCalledWith(['/chats/chat', wireChat.id, 'thread', '100'], {
      info: new MessageNavigation(encodeId(wireChat.id), encodeId('100'), encodeId('101')),
    });
    peer.expectNone('chats.getUnreadCount');
    peer.expectNone('threads.getReadState');
  });

  it('opens a pinned message as a topic from the normal message menu', async () => {
    const pin = await pins();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    select(pin.message);
    await page['menu']()!['choose'](MessageAction.Thread);
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', wireMessage.id]);
  });
});
