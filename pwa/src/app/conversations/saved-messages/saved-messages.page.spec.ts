import { MessageNavigation } from '../conversation-navigation';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { IonPopover, provideIonicAngular } from '@ionic/angular';
import { vi } from 'vitest';
import { Connection, ResyncReason } from '../../api/connection';
import { RpcErrorCode } from '../../api/rpc-error';
import { Subject } from 'rxjs';
import { AttachmentState, LinkPreviewStatus, MessageType } from '../../../generated/models';
import { RpcTestPeer, provideRpcTesting } from '../../api/rpc-testing';
import { encodeId } from '../../api/snowflake-id';
import { testUser, wireChat, wireMessage } from '../../api/testing';
import { VoicePlayback } from '../../messages/voice-player/voice-playback';
import { SavedMessageList } from '../../messages/saved-message-list/saved-message-list';
import { SessionStore } from '../../session/session-store';
import { Preferences } from '../../settings/preferences';
import { SavedMessagesPage } from './saved-messages.page';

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

describe('SavedMessagesPage', () => {
  let fixture: ComponentFixture<SavedMessagesPage>;
  let page: SavedMessagesPage;
  let peer: RpcTestPeer;

  beforeEach(async () => {
    // Keep menu state local. Ionic can otherwise attach a popover to document.body after teardown.
    vi.spyOn(IonPopover.prototype, 'isOpen', 'set').mockImplementation(() => {});
    await TestBed.configureTestingModule({
      imports: [SavedMessagesPage],
      providers: [
        provideIonicAngular({ animated: false }),
        provideRouter([
          { path: 'chats/saved', children: [] },
          { path: 'media', children: [], data: { modal: true } },
          { path: 'chats/saved/500/forwarded', children: [], data: { preserveConversation: true } },
          { path: 'chats', children: [] },
        ]),
        provideRpcTesting(),
        SessionStore,
        Preferences,
      ],
    }).compileComponents();
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    TestBed.inject(SessionStore).user.set(testUser);
    fixture = TestBed.createComponent(SavedMessagesPage);
    page = fixture.componentInstance;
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

  function list(): SavedMessageList {
    return fixture.debugElement.query(By.directive(SavedMessageList)).componentInstance;
  }

  async function settle() {
    // A refreshed range commits after the page reader and range reader settle.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await fixture.whenStable();
  }

  async function saved() {
    fixture.detectChanges();
    peer.expect('savedMessages.list', { limit: 50 }).flush({ savedMessages: [savedSnapshot()], nextCursor: '499' });
    await settle();
    fixture.detectChanges();
  }

  function refresh() {
    (TestBed.inject(Connection)['resync'] as Subject<ResyncReason>).next(ResyncReason.Foreground);
  }

  it.each([false, true])(
    'plays saved audio inline regardless of whether its source can be located (%s)',
    async (canLocateContext) => {
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      fixture.detectChanges();
      peer.expect('savedMessages.list', { limit: 50 }).flush({
        savedMessages: [
          {
            ...savedSnapshot(),
            canLocateContext,
            messageType: MessageType.file,
            attachments: [{ id: '800', url: '/audio.mp3', kind: 'audio/mpeg', fileName: 'audio.mp3' }],
          },
        ],
      });
      await settle();
      fixture.detectChanges();
      fixture.nativeElement.querySelector('app-file-audio ion-button').click();
      expect(play).toHaveBeenCalledOnce();
      expect(TestBed.inject(VoicePlayback).active()).toBeUndefined();
      await TestBed.inject(Router).navigateByUrl('/chats');
      page.ionViewDidLeave();
      expect(pause.mock.contexts).toContain(play.mock.contexts[0]);
    },
  );

  it('updates an open menu to the refreshed source permissions without replacing its row', async () => {
    await saved();
    const item = list()['saved']()[0];
    const event = new MouseEvent('contextmenu');
    const row = fixture.nativeElement.querySelector('app-saved-message-preview');
    list()['menu'].set({ item, event });
    refresh();
    expect(list()['menu']()?.item).toBe(item);
    peer.expect('savedMessages.list', { limit: 50 }).flush({
      savedMessages: [{ ...savedSnapshot(), canLocateContext: false }],
    });
    await settle();
    const selection = list()['menu']()!;
    expect(selection.item).toBe(list()['saved']()[0]);
    expect(selection.item.canLocateContext).toBe(false);
    expect(selection.event).toBe(event);
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).toBe(row);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    await list()['locateSaved'](selection.item);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('closes the menu for a remotely removed snapshot and ignores its stale delete action', async () => {
    await saved();
    const item = list()['saved']()[0];
    list()['menu'].set({ item, event: new MouseEvent('contextmenu') });
    refresh();
    peer.expect('savedMessages.list', { limit: 50 }).flush({ savedMessages: [] });
    await settle();
    expect(list()['menu']()).toBeUndefined();
    await list()['removeSaved'](item);
    peer.expectNone('savedMessages.delete');
    expect(list()['saved']()).toEqual([]);
    expect(list()['removing']()).toBe(false);
  });

  it('rolls back the current snapshot when a stale delete action fails after refresh', async () => {
    await saved();
    const previous = list()['saved']()[0];
    refresh();
    peer.expect('savedMessages.list', { limit: 50 }).flush({
      savedMessages: [{ ...savedSnapshot(), canLocateContext: false }],
    });
    await settle();
    const current = list()['saved']()[0];
    const removing = list()['removeSaved'](previous);
    peer.expect('savedMessages.delete', { savedMessageId: '500' }).error(RpcErrorCode.Unavailable);
    await removing;
    expect(list()['saved']()).toEqual([current]);
    expect(list()['saved']()[0].canLocateContext).toBe(false);
    expect(list()['removeFailed']()).toBe(true);
  });

  it('keeps rows and pagination on refresh failure and retries from the first page', async () => {
    await saved();
    const node = fixture.nativeElement.querySelector('app-saved-message-preview');
    refresh();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).toBe(node);
    expect(list()['nextCursor']()).toBe(encodeId('499'));
    peer.expect('savedMessages.list', { limit: 50 }).error(RpcErrorCode.Unavailable);
    await settle();
    fixture.detectChanges();
    expect(list()['failed']()).toBe(true);
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).toBe(node);
    expect(list()['nextCursor']()).toBe(encodeId('499'));
    list()['retry']();
    peer.expect('savedMessages.list', { limit: 50 }).flush({ savedMessages: [savedSnapshot()], nextCursor: '498' });
    await settle();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).toBe(node);
    expect(list()['nextCursor']()).toBe(encodeId('498'));
    expect(list()['failed']()).toBe(false);
  });

  it('refreshes the loaded depth atomically and retains rows if a later refresh page fails', async () => {
    await saved();
    const more = list()['load'](true);
    peer.expect('savedMessages.list', { limit: 50, before: '499' }).flush({
      savedMessages: [{ ...savedSnapshot(), id: '499' }],
      nextCursor: '498',
    });
    await more;
    const previous = list()['saved']();
    refresh();
    peer.expect('savedMessages.list', { limit: 50 }).flush({
      savedMessages: [{ ...savedSnapshot(), message: 'new snapshot' }],
      nextCursor: '499',
    });
    await settle();
    expect(list()['saved']()).toBe(previous);
    peer.expect('savedMessages.list', { limit: 50, before: '499' }).error(RpcErrorCode.Unavailable);
    await settle();
    expect(list()['saved']()).toBe(previous);
    expect(list()['nextCursor']()).toBe(encodeId('498'));
    list()['retry']();
    peer.expect('savedMessages.list', { limit: 50 }).flush({
      savedMessages: [{ ...savedSnapshot(), message: 'new snapshot' }],
      nextCursor: '499',
    });
    await settle();
    peer.expect('savedMessages.list', { limit: 50, before: '499' }).flush({
      savedMessages: [{ ...savedSnapshot(), id: '499' }],
      nextCursor: '497',
    });
    await settle();
    expect(list()['saved']()).toHaveLength(2);
    expect(list()['saved']()[0].message).toBe('new snapshot');
    expect(list()['nextCursor']()).toBe(encodeId('497'));
  });

  it('defers resync until an optimistic deletion settles and preserves its rollback', async () => {
    await saved();
    const removing = list()['removeSaved'](list()['saved']()[0]);
    refresh();
    refresh();
    peer.expectNone('savedMessages.list');
    peer.expect('savedMessages.delete').error(RpcErrorCode.Unavailable);
    await removing;
    expect(list()['saved']()).toHaveLength(1);
    expect(list()['removeFailed']()).toBe(true);
    peer.expect('savedMessages.list', { limit: 50 }).error(RpcErrorCode.Unavailable);
    await settle();
    expect(list()['saved']()).toHaveLength(1);
  });

  it('clears the old account and ignores its pending refresh response', async () => {
    await saved();
    refresh();
    const old = peer.expect('savedMessages.list');
    TestBed.inject(SessionStore).user.set({ ...testUser, uid: 2 });
    fixture.detectChanges();
    expect(list()['saved']()).toEqual([]);
    old.flush({ savedMessages: [savedSnapshot()] });
    peer.expect('savedMessages.list', { limit: 50 }).flush({ savedMessages: [{ ...savedSnapshot(), id: '501' }] });
    await settle();
    expect(
      list()
        ['saved']()
        .map((item) => item.id),
    ).toEqual([encodeId('501')]);
  });

  it('clears saved content when a refresh confirms access denial', async () => {
    await saved();
    refresh();
    peer.expect('savedMessages.list').error(RpcErrorCode.Forbidden);
    await settle();
    expect(list()['saved']()).toEqual([]);
    expect(list()['nextCursor']()).toBeUndefined();
    expect(list()['failed']()).toBe(true);
  });

  it('uses the save time in the list and both local timestamps in the snapshot detail', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2027, 0, 1, 12));
    fixture.detectChanges();
    peer.expect('savedMessages.list', { limit: 50 }).flush({
      savedMessages: [
        {
          ...savedSnapshot(),
          originalCreatedAt: new Date(2026, 11, 31, 14, 30).toISOString(),
          savedAt: new Date().toISOString(),
        },
      ],
    });
    await settle();
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('app-saved-message-preview');
    expect(row.querySelector('time').textContent.trim()).toBe('12:00');
    expect(fixture.nativeElement.querySelector('app-message')).toBeNull();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    row.click();
    expect(navigate).toHaveBeenCalledWith(['/chats/saved'], {
      queryParams: { detail: '500' },
      state: { fromSavedList: true },
    });
    fixture.componentRef.setInput('detail', '500');
    fixture.detectChanges();
    const detail = fixture.nativeElement.querySelector('app-saved-message-detail');
    expect(detail.textContent).toContain('昨天 14:30');
    expect(detail.textContent).toContain('今天 12:00');
    expect(detail.textContent).toContain('收藏快照内容');
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('收藏详情');
    fixture.componentRef.setInput('detail', undefined);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).toBe(row);
    expect(fixture.nativeElement.querySelector('app-saved-message-detail')).toBeNull();
    peer.expectNone('savedMessages.list');
  });

  it('paginates immutable saved snapshots and locates the original topic message', async () => {
    await saved();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('收藏');
    expect(fixture.nativeElement.textContent).toContain('保存时的群名');
    expect(fixture.nativeElement.textContent).toContain('保存时的作者');
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.reply-button')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-textarea')).toBeNull();
    expect(list()['saved']()[0]).not.toHaveProperty('clientGeneratedId');
    const loading = list()['load'](true);
    peer
      .expect('savedMessages.list', { limit: 50, before: '499' })
      .flush({ savedMessages: [savedSnapshot(), { ...savedSnapshot(), id: '499' }] });
    await loading;
    expect(
      list()
        ['saved']()
        .map((item) => item.id),
    ).toEqual([encodeId('500'), encodeId('499')]);
    expect(list()['nextCursor']()).toBeUndefined();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    await list()['locateSaved'](list()['saved']()[0]);
    expect(navigate).toHaveBeenCalledWith(['/chats/chat', wireChat.id, 'thread', '100'], {
      info: new MessageNavigation(encodeId(wireChat.id), encodeId('100'), encodeId(wireMessage.id)),
    });
    await list()['locateSaved']({ ...list()['saved']()[0], canLocateContext: false });
    expect(navigate).toHaveBeenCalledOnce();
  });

  it('removes a saved entry by snapshot ID rather than original message ID', async () => {
    await saved();
    const removing = list()['removeSaved'](list()['saved']()[0]);
    expect(list()['saved']()).toEqual([]);
    peer.expect('savedMessages.delete', { savedMessageId: '500' }).flush(null);
    await removing;
    expect(list()['saved']()).toEqual([]);
  });

  it('ignores an old saved page after leaving and reentering the virtual conversation', async () => {
    fixture.detectChanges();
    const old = peer.expect('savedMessages.list', { limit: 50 });
    page.ionViewDidLeave();
    fixture.detectChanges();
    page.ionViewDidEnter();
    fixture.detectChanges();
    peer.expect('savedMessages.list', { limit: 50 }).flush({ savedMessages: [{ ...savedSnapshot(), id: '501' }] });
    old.flush({ savedMessages: [savedSnapshot()] });
    await settle();
    expect(
      list()
        ['saved']()
        .map((item) => item.id),
    ).toEqual([encodeId('501')]);
    expect(list()['nextCursor']()).toBeUndefined();
  });

  it('cancels collection reads when the page is destroyed without accepting a late reply', async () => {
    fixture.detectChanges();
    const collection = list();
    const request = peer.expect('savedMessages.list', { limit: 50 });
    fixture.destroy();
    request.flush({ savedMessages: [savedSnapshot()] });
    expect(collection['saved']()).toEqual([]);
  });

  it('restores an optimistically removed snapshot if deletion fails', async () => {
    await saved();
    const item = list()['saved']()[0];
    const removing = list()['removeSaved'](item);
    expect(list()['saved']()).toEqual([]);
    peer.expect('savedMessages.delete', { savedMessageId: '500' }).error(1500);
    await removing;
    expect(list()['saved']()).toEqual([item]);
    expect(list()['removeFailed']()).toBe(true);
  });

  it('preserves saved rows beneath media details and releases them when leaving the collection', async () => {
    await saved();
    const node = fixture.nativeElement.querySelector('app-saved-message-preview');
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/media');
    page.ionViewDidLeave();
    await router.navigateByUrl('/chats/saved');
    page.ionViewDidEnter();
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).toBe(node);
    peer.expectNone('savedMessages.list');
    await router.navigateByUrl('/media');
    page.ionViewDidLeave();
    await router.navigateByUrl('/chats');
    expect(fixture.nativeElement.querySelector('app-saved-message-list')).toBeNull();
  });

  it('preserves the list when Back wins the race with the forwarded page transition', async () => {
    await saved();
    const collection = list();
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/chats/saved/500/forwarded');
    await router.navigateByUrl('/chats/saved');
    page.ionViewDidLeave();
    page.ionViewDidEnter();
    expect(list()).toBe(collection);
    expect(collection['nextCursor']()).toBe(encodeId('499'));
    peer.expectNone('savedMessages.list');
  });

  it('retains the loaded collection and pagination while reading forwarded records', async () => {
    await saved();
    const collection = list();
    const node = fixture.nativeElement.querySelector('app-saved-message-preview');
    await TestBed.inject(Router).navigateByUrl('/chats/saved/500/forwarded');
    page.ionViewDidLeave();
    expect(list()).toBe(collection);
    await TestBed.inject(Router).navigateByUrl('/chats/saved');
    page.ionViewDidEnter();
    expect(fixture.nativeElement.querySelector('app-saved-message-preview')).toBe(node);
    expect(list()['nextCursor']()).toBe(encodeId('499'));
    peer.expectNone('savedMessages.list');
  });

  it('offers the same menu by right click or the row action, including system snapshots', async () => {
    fixture.detectChanges();
    peer.expect('savedMessages.list', { limit: 50 }).flush({
      savedMessages: [{ ...savedSnapshot(), messageType: MessageType.system, message: 'joined the chat' }],
    });
    await settle();
    fixture.detectChanges();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate');
    const entry = fixture.nativeElement.querySelector('ion-item') as HTMLElement;
    entry.querySelector('ion-button')!.click();
    expect(list()['menu']()?.item.id).toBe(encodeId('500'));
    list()['menu'].set(undefined);
    entry.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }));
    expect(list()['menu']()?.item.id).toBe(encodeId('500'));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps a confirmed empty list while refreshing it', async () => {
    fixture.detectChanges();
    peer.expect('savedMessages.list').flush({ savedMessages: [] });
    await settle();
    refresh();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('暂无收藏');
    expect(fixture.nativeElement.querySelector('.page-loading')).toBeNull();
    peer.expect('savedMessages.list').flush({ savedMessages: [savedSnapshot()] });
    await settle();
    expect(fixture.nativeElement.textContent).toContain('收藏快照内容');
  });

  it('keeps unreadable sources viewable and drops detail when the snapshot is removed remotely', async () => {
    await saved();
    fixture.componentRef.setInput('detail', '500');
    fixture.detectChanges();
    const detail = fixture.nativeElement.querySelector('app-saved-message-detail');
    refresh();
    peer.expect('savedMessages.list').flush({ savedMessages: [{ ...savedSnapshot(), canLocateContext: false }] });
    await settle();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-saved-message-detail')).toBe(detail);
    fixture.nativeElement.querySelector('ion-buttons[slot=end] ion-button').click();
    expect(list()['menu']()?.item.canLocateContext).toBe(false);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    refresh();
    peer.expect('savedMessages.list').flush({ savedMessages: [] });
    await settle();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-saved-message-detail')).toBeNull();
    expect(navigate).toHaveBeenCalledWith('/chats/saved', { replaceUrl: true });
  });

  it('opens an album from its thumbnail without opening detail and preserves unavailable slots', async () => {
    const image = { id: '803', kind: 'image/png', fileName: 'photo.png', size: 128, url: '/image.png' };
    const unavailable = { ...image, id: '804', url: '/blocked.png', state: AttachmentState.unavailable };
    fixture.detectChanges();
    peer.expect('savedMessages.list').flush({
      savedMessages: [
        { ...savedSnapshot(), message: '**配图**', attachments: [image, unavailable] },
        { ...savedSnapshot(), id: '499', attachments: [unavailable] },
      ],
    });
    await settle();
    fixture.detectChanges();
    const rows = fixture.nativeElement.querySelectorAll('app-saved-message-preview');
    expect(rows[0].querySelector('strong').textContent).toBe('配图');
    expect(rows[0].querySelector('ion-badge').textContent.trim()).toBe('2');
    expect(rows[1].querySelector('img,video,button')).toBeNull();
    expect(rows[1].textContent).toContain('附件已不可用');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    rows[0].querySelector('button').click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/media'], {
      state: {
        initial: 0,
        media: [
          expect.objectContaining({
            url: image.url,
            origin: expect.objectContaining({ messageId: encodeId(wireMessage.id) }),
          }),
          expect.objectContaining({ state: AttachmentState.unavailable }),
        ],
      },
    });
  });

  it('shows the cached link title, hostname, thumbnail and file metadata, and opens records by saved id', async () => {
    const url = 'https://example.org/photo';
    fixture.detectChanges();
    peer.expect('savedMessages.list').flush({
      savedMessages: [
        {
          ...savedSnapshot(),
          message: url,
          metadata: {
            linkPreviews: [
              {
                url,
                status: LinkPreviewStatus.ready,
                title: '拍摄指南',
                image: { url: '/cached.png', width: 10, height: 10 },
              },
            ],
          },
        },
        {
          ...savedSnapshot(),
          id: '499',
          messageType: MessageType.file,
          attachments: [{ id: '800', kind: 'application/pdf', fileName: '路线图.pdf', size: 2048, url: '/map.pdf' }],
        },
        { ...savedSnapshot(), id: '498', messageType: MessageType.forwarded, forwardedBundleId: '999' },
      ],
    });
    await settle();
    fixture.detectChanges();
    const rows = fixture.nativeElement.querySelectorAll('app-saved-message-preview');
    expect(rows[0].textContent).toContain('拍摄指南');
    expect(rows[0].textContent).toContain('example.org');
    expect(rows[0].querySelector('img').getAttribute('src')).toBe('/cached.png');
    expect(rows[1].textContent).toContain('路线图.pdf');
    expect(rows[1].textContent).toContain('2.0 KB');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    rows[2].click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/chats/saved', '498', 'forwarded']);
  });
});
