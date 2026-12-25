import { MessageNavigation } from '../conversation-navigation';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular';
import { vi } from 'vitest';
import { GroupKind, GroupRole, ServerWsMessageType } from '../../../generated/models';
import { Connection } from '../../api/connection';
import { RpcErrorCode } from '../../api/rpc-error';
import { RpcTestPeer, provideRpcTesting } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testUser, wireChat, wireMessage } from '../../api/testing';
import { ChatDatePipe } from '../../chats/chat-date.pipe';
import { pinOffOutline } from '../../messages/pin-off-outline';
import { SessionStore } from '../../session/session-store';
import { PinnedMessagesPage } from './pinned-messages.page';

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
      providers: [provideIonicAngular({ animated: false }), provideRouter([]), provideRpcTesting(), SessionStore],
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

  const pair = [
    { id: '201', chatId: wireChat.id, pinnedBy: 1, pinnedAt: '2026-09-06T12:00:00Z', message: wireMessage },
    {
      id: '200',
      chatId: wireChat.id,
      pinnedBy: 1,
      pinnedAt: '2026-09-07T12:00:00Z',
      message: {
        ...wireMessage,
        id: '151',
        createdAt: '2026-09-01T12:00:00Z',
        message: '旧消息',
        attachments: [{ id: '300', kind: 'image/jpeg', url: '/unused', size: 10 }],
      },
    },
  ];
  async function loadPair(thread = false, role = GroupRole.admin, dm = false) {
    fixture.componentRef.setInput('id', wireChat.id);
    if (thread) fixture.componentRef.setInput('threadId', '100');
    fixture.detectChanges();
    peer
      .expect('groups.get')
      .flush({ ...wireChat, myRole: role, ...(dm ? { kind: GroupKind.dm, peer: { uid: 2 } } : {}) });
    peer.expect(thread ? 'pins.listForThread' : 'pins.list').flush({ pins: structuredClone(pair) });
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const rowIds = () => page['rows']().map((pin) => pin.id);
  function moveFirst() {
    fixture.nativeElement.querySelector('ion-reorder-group').dispatchEvent(
      new CustomEvent('ionReorderEnd', {
        detail: { from: 0, to: 1, complete: (ids: number[]) => ids.reverse() },
      }),
    );
    fixture.detectChanges();
  }

  it.each([false, true])(
    'orders by pin time, previews media as text and saves one shared order (thread: %s)',
    async (thread) => {
      await loadPair(thread);
      const root: HTMLElement = fixture.nativeElement;
      expect(root.querySelector('app-message-preview')?.textContent).toContain('[图片] 旧消息');
      expect(root.querySelector('ion-label img, ion-label video, app-message-attachments')).toBeNull();
      const original = [encodeId('200'), encodeId('201')];
      expect(rowIds()).toEqual(original);
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      root.querySelector<HTMLElement>('ion-buttons[slot=end] ion-button')!.click();
      fixture.detectChanges();
      expect(root.querySelectorAll('ion-reorder')).toHaveLength(2);
      expect(root.querySelector('ion-item ion-button')).toBeNull();
      moveFirst();
      root.querySelector<HTMLElement>('ion-item')!.click();
      expect(navigate).not.toHaveBeenCalled();
      expect(rowIds()).toEqual([...original].reverse());
      expect(
        page['pins']()
          .visible()
          .map((p) => p.id),
      ).toEqual(original);
      root.querySelector<HTMLElement>('ion-buttons[slot=start] ion-button')!.click();
      fixture.detectChanges();
      expect(rowIds()).toEqual(original);
      page['startSorting']();
      fixture.detectChanges();
      moveFirst();
      const params = {
        chatId: wireChat.id,
        ...(thread ? { threadRootId: '100' } : {}),
        pinIds: ['201', '200'],
      };
      const saving = page['saveOrder']();
      const method = thread ? 'pins.reorderForThread' : 'pins.reorder';
      peer.expect(method, params).flush(params);
      await saving;
      expect(rowIds()).toEqual([...original].reverse());
      page['startSorting']();
      page['restoreOrder']();
      expect(rowIds()).toEqual(original);
      const restoring = page['saveOrder']();
      const restored = { ...params, pinIds: ['200', '201'] };
      peer.expect(method, restored).flush(restored);
      await restoring;
      expect(rowIds()).toEqual(original);
      expect(page['rows']()[0].pinnedAt).toBe(pair[1].pinnedAt);
    },
  );

  it('keeps the local order for retry when saving fails', async () => {
    await loadPair();
    page['startSorting']();
    fixture.detectChanges();
    moveFirst();
    const saving = page['saveOrder']();
    peer.expect('pins.reorder').error(RpcErrorCode.Unavailable);
    await saving;
    expect(page['notice']()).toBe('conversation.pinOrderFailed');
    expect(rowIds()).toEqual([encodeId('201'), encodeId('200')]);
    const retry = page['saveOrder']();
    peer
      .expect('pins.reorder', { chatId: wireChat.id, pinIds: ['201', '200'] })
      .flush({ chatId: wireChat.id, pinIds: ['201', '200'] });
    await retry;
    expect(page['draft']()).toBeUndefined();
  });

  it('reloads changed list membership without clearing rows during the request', async () => {
    await loadPair();
    page['startSorting']();
    fixture.detectChanges();
    moveFirst();
    const saving = page['saveOrder']();
    peer.expect('pins.reorder').error(RpcErrorCode.Conflict);
    const list = await peer.expectAsync('pins.list');
    expect(page['draft']()).toBeUndefined();
    expect(page['notice']()).toBe('conversation.pinOrderChanged');
    expect(rowIds()).toHaveLength(2);
    list.flush({ pins: [structuredClone(pair[0])] });
    await saving;
    expect(rowIds()).toEqual([encodeId('201')]);
  });

  it('keeps the draft across another admin’s save and lets the final submission win', async () => {
    await loadPair();
    page['startSorting']();
    peer.notify('events.pinsReordered', { chatId: wireChat.id, pinIds: ['201', '200'] });
    await settle();
    expect(page['draft']()).toBeDefined();
    expect(page['notice']()).toBeUndefined();
    expect(rowIds()).toEqual([encodeId('200'), encodeId('201')]);
    expect(page['pins']().visible()[0].id).toBe(encodeId('201'));
    const saving = page['saveOrder']();
    const params = { chatId: wireChat.id, pinIds: ['200', '201'] };
    peer.expect('pins.reorder', params).flush(params);
    await saving;
    expect(page['draft']()).toBeUndefined();
    expect(rowIds()).toEqual([encodeId('200'), encodeId('201')]);
    peer.expectNone('pins.list');
  });

  it('cancels the draft when a pin is removed', async () => {
    await loadPair();
    page['startSorting']();
    peer.notify('events.pinRemoved', { chatId: wireChat.id, pinId: '200', messageId: '151' });
    await settle();
    expect(page['draft']()).toBeUndefined();
    expect(page['notice']()).toBe('conversation.pinOrderChanged');
    expect(rowIds()).toEqual([encodeId('201')]);
    peer.expectNone('pins.reorder');
  });

  it('drops a recalled root and cancels sorting when the last reply disappears during a refresh', async () => {
    await loadPair();
    const pins = page['pins']();
    const root = pins.visible()[0].message;
    const connection = TestBed.inject(Connection);
    const recalled = { isDeleted: true, message: undefined, threadInfo: { replyCount: 1 } };
    connection.acceptChange({
      type: ServerWsMessageType.messageUpdated,
      restoreToTimeline: true,
      payload: { ...root, ...recalled },
    });
    await settle();
    expect(rowIds()).toEqual([encodeId('200'), encodeId('201')]);
    page['startSorting']();
    pins.invalidate();
    const refreshing = pins.ensure();
    const held = peer.expect('pins.list');
    connection.acceptChange({
      type: ServerWsMessageType.messagesBulkDeleted,
      removeFromTimeline: true,
      payload: { chatId: root.chatId, messageIds: [root.id], threadRootIds: [] },
    });
    await settle();
    expect(rowIds()).toEqual([encodeId('201')]);
    expect(page['draft']()).toBeUndefined();
    expect(page['notice']()).toBe('conversation.pinOrderChanged');
    held.flush({ pins: structuredClone([pair[0], { ...pair[1], message: { ...pair[1].message, ...recalled } }]) });
    await refreshing;
    expect(rowIds()).toEqual([encodeId('201')]);
    peer.expectNone('pins.reorder');
    peer.expectNone('pins.list');
  });

  it('hides sorting for regular group members', async () => {
    await loadPair(false, GroupRole.member);
    expect(page['canSort']()).toBe(false);
    expect(fixture.nativeElement.querySelector('ion-buttons[slot=end] ion-button')).toBeNull();
  });

  it.each([true, false])('offers shared DM sorting only while writable (%s)', async (canDm) => {
    await loadPair(false, GroupRole.member, true);
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ canDm });
    await settle();
    expect(page['canSort']()).toBe(canDm);
    expect(fixture.nativeElement.querySelectorAll('ion-item ion-button')).toHaveLength(canDm ? 2 : 0);
  });

  it('checks DM write access for unpin even when there is only one pin', async () => {
    fixture.componentRef.setInput('id', wireChat.id);
    fixture.detectChanges();
    peer.expect('groups.get').flush({ ...wireChat, kind: GroupKind.dm, peer: { uid: 2 } });
    peer.expect('pins.list').flush({ pins: [structuredClone(pair[0])] });
    const relationship = await peer.expectAsync('friends.getRelationship', { uid: 2 });
    expect(fixture.nativeElement.querySelector('ion-item ion-button')).toBeNull();
    relationship.flush({ canDm: true });
    await settle();
    expect(fixture.nativeElement.querySelector('ion-item ion-button')).not.toBeNull();
    expect(page['canSort']()).toBe(false);
  });

  async function settle() {
    for (let step = 0; step < 8; step++) await Promise.resolve();
    fixture.detectChanges();
  }

  it('renders scoped pins without a composer or real-conversation read requests', async () => {
    const pin = await pins(GroupRole.admin, true);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('置顶消息');
    expect(fixture.nativeElement.querySelector('app-message')).toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-preview')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('time').textContent).toBe(
      TestBed.runInInjectionContext(() => new ChatDatePipe()).transform(pin.pinnedAt),
    );
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-footer')).toBeNull();
    expect(page['backHref']()).toBe(`/chats/chat/${wireChat.id}/thread/100`);
    expect(fixture.nativeElement.querySelector('.collection-actions')).toBeNull();
    expect(fixture.nativeElement.querySelector('.message-date, .floating-date')).toBeNull();
    const row = fixture.nativeElement.querySelector('ion-item');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(fixture.nativeElement.querySelector('app-message-menu')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    row.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', '100'], {
      info: new MessageNavigation(encodeId(wireChat.id), encodeId('100'), encodeId(wireMessage.id)),
    });
    peer.expectNone('chats.getUnreadCount');
    peer.expectNone('threads.getReadState');
  });

  it('opens a pinned topic separately from locating its root and pauses navigation while sorting', async () => {
    await loadPair();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.pinned-thread')).toBeNull();
    const message = page['rows']()[0].message;
    TestBed.inject(Connection).acceptChange({
      type: ServerWsMessageType.messageUpdated,
      payload: { ...message, threadInfo: { replyCount: 1 } },
    });
    await settle();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const button = root.querySelector<HTMLIonButtonElement>('.pinned-thread')!;
    button.click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/chats/chat', wireChat.id, 'thread', '151']);
    root.querySelector<HTMLElement>('ion-item')!.click();
    expect(navigate).toHaveBeenLastCalledWith(['/chats/chat', wireChat.id], {
      info: new MessageNavigation(message.chatId, undefined, message.id),
    });
    page['startSorting']();
    fixture.detectChanges();
    expect(root.querySelector('.pinned-thread')).toBe(button);
    expect(button.disabled).toBe(true);
    button.click();
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('omits recalled pins from the list, including initial loading: %s', async (deleted) => {
    const pin = await pins(GroupRole.admin, false, deleted);
    if (!deleted)
      TestBed.inject(Connection).acceptChange({
        type: ServerWsMessageType.messageDeleted,
        payload: { ...pin.message, isDeleted: true },
      });
    await settle();
    expect(page['visible']()).toEqual([]);
    expect(fixture.nativeElement.querySelector('app-message, .message-date')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-content').textContent).toContain('暂无置顶消息');
  });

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
    expect(page['visible']()).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('.pinned-thread')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-message-preview')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('ion-content').textContent).toContain('消息已删除');
    expect(fixture.nativeElement.querySelector('ion-content').textContent).not.toContain('暂无置顶消息');
  });

  const dismiss = (role: string) => page['confirmUnpin'](new CustomEvent('didDismiss', { detail: { role } }));

  it.each([false, true])(
    'confirms unpin without navigating and removes only the selected pin (thread: %s)',
    async (thread) => {
      await pins(GroupRole.admin, thread);
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      const alert = fixture.nativeElement.querySelector('ion-alert') as HTMLIonAlertElement;
      const open = vi.spyOn(alert, 'isOpen', 'set').mockImplementation(() => {});
      const button = fixture.nativeElement.querySelector('ion-item ion-button');
      expect(button.querySelector('ion-icon').icon).toBe(pinOffOutline);
      const method = thread ? 'pins.deleteForThread' : 'pins.delete';
      button.click();
      fixture.detectChanges();
      expect(open).toHaveBeenCalledWith(true);
      await dismiss('cancel');
      fixture.detectChanges();
      peer.expectNone(method);
      expect(rowIds()).toEqual([encodeId('200')]);
      button.click();
      const removing = dismiss('confirm');
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('ion-item ion-spinner')).not.toBeNull();
      peer
        .expect(method, { chatId: wireChat.id, ...(thread ? { threadRootId: '100' } : {}), pinId: '200' })
        .flush(null);
      await removing;
      expect(navigate).not.toHaveBeenCalled();
      expect(rowIds()).toEqual([]);
      expect(page['notice']()).toBe('messages.menu.notice.unpinned');
    },
  );

  it('does not remove a replacement pin for the same message while confirmation is open', async () => {
    await pins();
    fixture.nativeElement.querySelector('ion-item ion-button').click();
    peer.notify('events.pinRemoved', { chatId: wireChat.id, messageId: wireMessage.id, pinId: '200' });
    peer.notify('events.pinAdded', {
      chatId: wireChat.id,
      messageId: wireMessage.id,
      pinId: '201',
      pin: structuredClone(pair[0]),
    });
    await dismiss('confirm');
    expect(rowIds()).toEqual([encodeId('201')]);
    peer.expectNone('pins.delete');
  });

  it('keeps the row and allows retry when unpin fails', async () => {
    await pins();
    fixture.nativeElement.querySelector('ion-item ion-button').click();
    const removing = dismiss('confirm');
    peer.expect('pins.delete').error(RpcErrorCode.Unavailable);
    await removing;
    fixture.detectChanges();
    expect(page['notice']()).toBe('messages.menu.notice.failed');
    expect(rowIds()).toEqual([encodeId('200')]);
    expect(fixture.nativeElement.querySelector('ion-item ion-button').disabled).toBeFalsy();
  });

  it('does not offer unpin to regular members', async () => {
    await pins(GroupRole.member);
    expect(fixture.nativeElement.querySelector('ion-item ion-button')).toBeNull();
    peer.expectNone('pins.delete');
  });
});
