import { Component, reflectComponentType, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { RpcTestPeer, provideRpcTesting } from '../api/rpc-testing';
import { decodeId, encodeId } from '../api/snowflake-id';
import { testMessage } from '../api/testing';
import { ChatDetails } from '../chats/chat-details/chat-details';
import { ConversationPage } from '../conversations/page/conversation.page';
import {
  FriendRequestDirection,
  FriendRequestStatus,
  GroupKind,
  type FriendRequestHistoryEntry,
} from '../../generated/models';
import { ChatListStore } from '../chats/chat-list-store';
import { StartChat, StartChatKind } from '../chats/start-chat/start-chat';
import { MediaKind } from '../messages/message-attachments/media-kind';
import { MediaViewer } from '../messages/media-viewer/media-viewer';
import { StickerPicker } from '../messages/sticker-picker/sticker-picker';
import { NotificationCategoryPage } from '../settings/notification-settings/notification-category-page';
import { StickerPackDetail } from '../settings/sticker-pack-detail/sticker-pack-detail';
import { panelComponents } from '../panel-routes';
import { matchPanel, panelDefinitions, panelInputs } from './panel-definitions';
import { Connection } from '../api/connection';
import { PanelPage } from './panel-page';
import { PanelNavigation } from './panel-navigation';
import { PrivacySettings } from '../settings/privacy-settings/privacy-settings';

@Component({ template: '<div>Retained page</div>' })
class ResumablePage {
  panelResume = vi.fn();
}

describe('Panel routes', () => {
  it.each(panelDefinitions)('binds only supported component inputs for $path', (definition) => {
    const path = definition.path.replace(/:\w+/g, '9007199254740993');
    const matched = matchPanel(path.split('/'))!;
    const inputs = { ...matched.definition.props, ...panelInputs(matched.definition, matched.params) };
    const supported = reflectComponentType(panelComponents[definition.content])!.inputs.map(
      (input) => input.templateName,
    );
    expect(Object.keys(inputs).every((key) => supported.includes(key))).toBe(true);
  });
});

describe('Panel preloading', () => {
  let peer: RpcTestPeer;
  const lookup = { requestId: '9007199254740993' };
  const request: FriendRequestHistoryEntry = {
    id: encodeId('9007199254740993'),
    direction: FriendRequestDirection.incoming,
    status: FriendRequestStatus.pending,
    createdAt: '2026-11-07T00:00:00Z',
    from: { uid: 2, username: 'Alice', gender: 0 },
    to: { uid: 1, username: 'Me', gender: 0 },
    question: '在哪里认识的？',
    message: '同学\n一起上过课',
  };
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRpcTesting()] });
    TestBed.overrideComponent(PanelPage, { set: { template: '' } });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });

  it.each([
    { path: '/chats/new', component: StartChat, props: { kind: StartChatKind.Create } },
    { path: '/chats/add-friend', component: StartChat, props: { kind: StartChatKind.Friend } },
    { path: '/chats/join', component: StartChat, props: { kind: StartChatKind.Join } },
    { path: '/chats/join/a%2Fb%26c', component: StartChat, props: { kind: StartChatKind.Join, code: 'a/b&c' } },
    { path: '/settings/notifications/dm', component: NotificationCategoryPage, props: { kind: GroupKind.dm } },
    { path: '/settings/notifications/group', component: NotificationCategoryPage, props: { kind: GroupKind.group } },
    {
      path: '/settings/stickers/9007199254740993',
      component: StickerPackDetail,
      props: { packId: encodeId('9007199254740993') },
    },
    {
      path: '/stickers/9007199254740993',
      component: StickerPicker,
      props: { packId: encodeId('9007199254740993'), selectable: false },
    },
    {
      path: '/chats/chat/100/stickers/9007199254740993',
      component: StickerPicker,
      props: { packId: encodeId('9007199254740993'), selectable: false },
    },
    {
      path: '/sticker/9007199254740993',
      component: StickerPicker,
      props: { stickerId: encodeId('9007199254740993'), selectable: false },
    },
  ])('loads $path with its declared component and typed inputs', ({ path, component, props }) => {
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', path);
    fixture.detectChanges();
    expect(fixture.componentInstance['content']()).toEqual({ component, props });
    expect(fixture.componentInstance['failed']()).toBe(false);
    peer.expectNone('users.get');
    peer.expectNone('messages.get');
  });

  it.each(['known', 'missing', 'other-thread', 'other-chat'] as const)(
    'uses the source thread root only for its own scope (%s)',
    async (scope) => {
      const fixture = TestBed.createComponent(PanelPage);
      const source = Object.assign(Object.create(ConversationPage.prototype), {
        detailsContext: signal({
          chatId: scope === 'other-chat' ? encodeId('999') : testMessage.chatId,
          threadId: scope === 'other-thread' ? encodeId('999') : testMessage.id,
          threadRoot: scope === 'missing' ? undefined : testMessage,
          forwardTopic: vi.fn(),
        }),
      });
      fixture.componentRef.setInput(
        'path',
        `/chats/chat/${decodeId(testMessage.chatId)}/thread/${decodeId(testMessage.id)}/info`,
      );
      fixture.componentRef.setInput('source', source);
      fixture.detectChanges();
      const fetchedRoot = { ...testMessage, message: 'Fetched root' };
      if (scope === 'known') {
        peer.expectNone('messages.get');
        expect(fixture.componentInstance['content']()).toBeDefined();
      } else {
        expect(fixture.componentInstance['inputs']()).toMatchObject({
          panelLoading: true,
          chatId: testMessage.chatId,
          threadId: testMessage.id,
        });
        expect(fixture.componentInstance['inputs']()['threadRoot']).toBeUndefined();
        peer
          .expect('messages.get', { chatId: decodeId(testMessage.chatId), messageId: decodeId(testMessage.id) })
          .flush(fetchedRoot);
        await fixture.whenStable();
      }
      const inputs = fixture.componentInstance['inputs']();
      expect(inputs['panelLoading']).toBeFalsy();
      expect(inputs['threadRoot']).toEqual(scope === 'known' ? testMessage : fetchedRoot);
      expect(inputs['forwardTopic']).toBe(
        scope === 'known' || scope === 'missing' ? source.detailsContext().forwardTopic : undefined,
      );
      const supported = reflectComponentType(ChatDetails)!.inputs.map((input) => input.templateName);
      expect(Object.keys(inputs).every((key) => supported.includes(key))).toBe(true);
      if (scope === 'known') {
        const updatedRoot = { ...testMessage, message: 'Updated while open' };
        source.detailsContext.set({ ...source.detailsContext(), threadRoot: updatedRoot });
        expect(fixture.componentInstance['inputs']()['threadRoot']).toBe(updatedRoot);
        peer.expectNone('messages.get');
      }
    },
  );

  it('keeps the group source separate from the profile DM and user ID', async () => {
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/profile/2/group/9007199254740993');
    fixture.detectChanges();
    peer.expect('users.get', { uid: 2, groupId: '9007199254740993' }).flush({ uid: 2, username: 'Alice', gender: 0 });
    await fixture.whenStable();
    const props = fixture.componentInstance['inputs']();
    expect(props).toMatchObject({ sourceGroupId: encodeId('9007199254740993'), user: { uid: 2 } });
    expect(props?.['chatId']).toBeUndefined();
  });

  it('defers a covered profile and reuses forum data without carrying group rights to another panel', async () => {
    const first = TestBed.createComponent(PanelPage);
    first.componentRef.setInput('path', '/profile/2/group/100');
    first.componentRef.setInput('active', false);
    first.detectChanges();
    peer.expectNone('users.get');
    first.componentRef.setInput('active', true);
    first.detectChanges();
    const user = { uid: 2, username: 'Alice', gender: 0, medals: [] };
    peer.expect('users.get', { uid: 2, groupId: '100' }).flush({
      ...user,
      groupMembership: { name: '群一', joinedAt: '2026-11-07T00:00:00Z' },
    });
    await first.whenStable();
    first.destroy();
    const second = TestBed.createComponent(PanelPage);
    second.componentRef.setInput('path', '/profile/2/group/200');
    second.detectChanges();
    await second.whenStable();
    expect(second.componentInstance['inputs']()).toMatchObject({
      user,
      membershipPending: true,
      sourceGroupId: encodeId('200'),
    });
    expect(second.componentInstance['inputs']()['user']).not.toHaveProperty('groupMembership');
    peer.expectNone('users.get');
  });

  it('ignores a late profile lookup after its panel is removed', async () => {
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/profile/2');
    fixture.detectChanges();
    const request = peer.expect('users.get', { uid: 2 });
    fixture.destroy();
    request.flush({ uid: 2, username: 'Alice', gender: 0 });
    await Promise.resolve();
    expect(fixture.componentInstance['content']()?.props['panelLoading']).toBe(true);
    expect(fixture.componentInstance['content']()?.props['user']).toBeUndefined();
  });

  it.each([true, false])('closes draft media when its source is gone (initially available: %s)', (available) => {
    const panels = TestBed.inject(PanelNavigation);
    const back = vi.spyOn(panels, 'back').mockResolvedValue(true);
    const id = encodeId('405');
    const stillInDraft = signal(available);
    const media = [{ url: 'blob:photo', kind: MediaKind.Image }];
    const source = Object.assign(Object.create(ConversationPage.prototype), {
      draftAttachmentPreview: vi.fn(() => (available ? { media, initial: 0, available: stillInDraft } : undefined)),
    });
    panels.state.set({ media: { draftAttachmentId: id } });
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('source', source);
    fixture.componentRef.setInput('path', '/media');
    fixture.detectChanges();
    expect(source.draftAttachmentPreview).toHaveBeenCalledWith(id);
    if (available) {
      expect(fixture.componentInstance['content']()).toEqual({ component: MediaViewer, props: { media, initial: 0 } });
      expect(back).not.toHaveBeenCalled();
      stillInDraft.set(false);
      fixture.detectChanges();
    }
    expect(fixture.componentInstance['sourcePreviewLost']()).toBe(true);
    expect(back).toHaveBeenCalledOnce();
    if (available) {
      fixture.componentRef.setInput('active', false);
      fixture.detectChanges();
      const currentMedia = [{ url: 'blob:other-photo', kind: MediaKind.Image }];
      source.draftAttachmentPreview.mockReturnValueOnce({ media: currentMedia, initial: 0, available: signal(true) });
      panels.state.set({ media: { draftAttachmentId: id } });
      fixture.componentRef.setInput('active', true);
      fixture.detectChanges();
      expect(fixture.componentInstance['sourcePreviewLost']()).toBe(false);
      expect(fixture.componentInstance['content']()?.props['media']).toEqual(currentMedia);
      expect(back).toHaveBeenCalledOnce();
    }
    back.mockRestore();
  });

  it.each([
    ['/sticker/405', undefined],
    ['/stickers/406/sticker/405', encodeId('406')],
  ])('opens %s in the sticker details with the source picker preview', (path, packId) => {
    const panels = TestBed.inject(PanelNavigation);
    const stickerId = encodeId('405');
    const initialPreview = { sticker: { id: stickerId }, recordUsage: vi.fn() };
    const source = Object.assign(Object.create(ConversationPage.prototype), {
      stickerPreview: vi.fn(() => initialPreview),
      id: signal(encodeId('409')),
      threadId: signal(undefined),
      canSendSticker: signal(false),
    });
    panels.state.set({ stickerPreviewPath: path });
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('source', source);
    fixture.componentRef.setInput('path', path);
    fixture.detectChanges();
    expect(source.stickerPreview).toHaveBeenCalledExactlyOnceWith(stickerId, packId);
    expect(fixture.componentInstance['content']()).toEqual({
      component: StickerPicker,
      props: { selectable: false, stickerId, ...(packId ? { packId } : {}), initialPreview },
    });
  });

  it.each(['/sticker/405', '/stickers/405'])('binds %s sending to the active conversation and topic', (path) => {
    const id = signal(encodeId('406'));
    const threadId = signal(encodeId('407'));
    const canSendSticker = signal(true);
    const sendSticker = vi.fn().mockReturnValue(true);
    const source = Object.assign(Object.create(ConversationPage.prototype), {
      id,
      threadId,
      canSendSticker,
      sendSticker,
    });
    const sticker = { id: encodeId('405') } as Parameters<ConversationPage['sendSticker']>[0];
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('source', source);
    fixture.componentRef.setInput('path', path);
    fixture.detectChanges();
    const send = fixture.componentInstance['inputs']()['sendToConversation'] as typeof source.sendSticker;
    expect(send(sticker)).toBe(true);
    expect(sendSticker).toHaveBeenCalledExactlyOnceWith(sticker);

    threadId.set(encodeId('408'));
    expect(send(sticker)).toBe(false);
    id.set(encodeId('409'));
    expect(send(sticker)).toBe(false);
    canSendSticker.set(false);
    expect(fixture.componentInstance['inputs']()['sendToConversation']).toBeUndefined();
    expect(sendSticker).toHaveBeenCalledOnce();
  });

  async function loadedRequest() {
    const list = TestBed.inject(ChatListStore).friendRequests(false);
    const release = list.activate();
    (await peer.expectAsync('friends.listRequests', { archived: false })).flush({
      requests: [{ ...request, id: lookup.requestId }],
    });
    await list.ensure();
    return { list, release };
  }

  it.each([false, true])('shares the pending list when opening a request (refreshing: %s)', async (refreshing) => {
    const { list, release } = await loadedRequest();
    const refresh = refreshing ? list.refresh() : undefined;
    const pending = refreshing ? await peer.expectAsync('friends.listRequests', { archived: false }) : undefined;
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/profile/2/request/9007199254740993');
    fixture.detectChanges();
    peer.expectNone('friends.listRequests');
    const current = { ...request, message: refreshing ? '新消息' : request.message };
    pending?.flush({ requests: [{ ...current, id: lookup.requestId }] });
    await refresh;
    await vi.waitFor(() =>
      expect(fixture.componentInstance['content']()?.props).toMatchObject({
        user: request.from,
        friendRequest: current,
      }),
    );
    peer.expectNone('friends.listRequests');
    peer.expectNone('users.get');
    release();
  });

  it('rechecks an invalidated pending request when reopening its profile', async () => {
    const { list, release } = await loadedRequest();
    release();
    await list.refresh();
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/profile/2/request/9007199254740993');
    fixture.detectChanges();
    const resolved = { ...request, status: FriendRequestStatus.rejected };
    peer.expect('friends.listRequests', lookup).flush({ requests: [resolved] });
    await fixture.whenStable();
    expect(fixture.componentInstance['content']()?.props['friendRequest']).toEqual(resolved);
  });

  it.each([FriendRequestDirection.incoming, FriendRequestDirection.outgoing])(
    'restores an uncached %s request from its URL',
    async (direction) => {
      const fixture = TestBed.createComponent(PanelPage);
      fixture.componentRef.setInput('path', '/profile/2/request/9007199254740993');
      fixture.detectChanges();
      const restored =
        direction === FriendRequestDirection.incoming
          ? request
          : { ...request, direction, from: request.to, to: request.from, status: FriendRequestStatus.accepted };
      peer.expect('friends.listRequests', lookup).flush({ requests: [restored] });
      await fixture.whenStable();
      expect(fixture.componentInstance['content']()?.props).toMatchObject({
        user: request.from,
        friendRequest: restored,
      });
    },
  );

  it('keeps an unavailable request in the panel and supports retry', async () => {
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/profile/2/request/9007199254740993');
    fixture.detectChanges();
    peer.expect('friends.listRequests', lookup).flush({ requests: [] });
    await fixture.whenStable();
    expect(fixture.componentInstance['failed']()).toBe(true);
    const retry = fixture.componentInstance['load']();
    peer.expect('friends.listRequests', lookup).flush({ requests: [request] });
    await retry;
    expect(fixture.componentInstance['failed']()).toBe(false);
    expect(fixture.componentInstance['content']()?.props['friendRequest']).toEqual(request);
  });

  it('does not restore a request after its panel has closed', async () => {
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/profile/2/request/9007199254740993');
    fixture.detectChanges();
    const pending = peer.expect('friends.listRequests', lookup);
    fixture.destroy();
    pending.flush({ requests: [request] });
    await Promise.resolve();
    expect(fixture.componentInstance['content']()?.props['panelLoading']).toBe(true);
    expect(fixture.componentInstance['content']()?.props['user']).toBeUndefined();
  });
});

describe('Retained panel activation', () => {
  let peer: RpcTestPeer;
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRpcTesting()] });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
  });
  afterEach(() => {
    try {
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.unstubAllGlobals();
    }
  });

  it('mounts the profile before users.get and keeps the panel across failure and retry', async () => {
    vi.spyOn(TestBed.inject(Connection), 'watchPresence').mockImplementation(() => {});
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/profile/2');
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const overview = el.querySelector('app-chat-details ion-content');
    expect(overview?.querySelector('.profile-avatar.skeleton-block')).not.toBeNull();
    expect(overview?.querySelectorAll('.medal-placeholder')).toHaveLength(4);
    expect(el.querySelector('.loading-status')).toBeNull();
    peer.expect('users.get', { uid: 2 }).error(1503);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['failed']()).toBe(true);
    expect(el.querySelector('.profile-avatar.skeleton-block')).toBeNull();
    el.querySelector<HTMLElement>('app-load-error ion-button')!.click();
    fixture.detectChanges();
    expect(el.querySelector('.profile-avatar.skeleton-block')).not.toBeNull();
    peer.expect('users.get', { uid: 2 }).flush({ uid: 2, username: '小林', gender: 2, medals: [] });
    (await peer.expectAsync('friends.getRelationship', { uid: 2 })).flush({ peerUid: 2, isFriend: false });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['failed']()).toBe(false);
    expect(fixture.componentInstance['content']()?.props['user']).toMatchObject({ uid: 2, username: '小林' });
    peer.expectNone('users.search');
    expect(el.querySelector('app-chat-details ion-content')).toBe(overview);
    expect(overview?.querySelector('.profile h2')?.textContent).toContain('小林');
    expect(el.querySelector('app-forum-profile ion-list, .action-placeholder, app-load-error')).toBeNull();
  });

  it('shows the new text and download when reopening during a previous preview’s dismissal', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const fetch = vi.fn().mockResolvedValue(new Response('The new text'));
    vi.stubGlobal('fetch', fetch);
    const panels = TestBed.inject(PanelNavigation);
    const photo = { url: '/photo.png', kind: MediaKind.Image };
    const text = { url: '/notes.txt', kind: MediaKind.Text, fileName: 'notes.txt' };
    panels.state.set({ media: [photo], initial: 0 });
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/media');
    fixture.detectChanges();
    const oldViewer = fixture.nativeElement.querySelector('app-media-viewer');
    expect(oldViewer.querySelector('.tools a').getAttribute('href')).toBe(photo.url);

    fixture.componentRef.setInput('active', false);
    panels.state.set({});
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-media-viewer')).toBe(oldViewer);

    panels.state.set({ media: [text], initial: 0 });
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    await fixture.whenStable();
    const newViewer = fixture.nativeElement.querySelector('app-media-viewer');
    expect(newViewer).not.toBe(oldViewer);
    expect(newViewer.querySelector('pre').textContent).toBe('The new text');
    expect(newViewer.querySelector('.tools a').getAttribute('href')).toBe(text.url);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(text.url, expect.objectContaining({ credentials: 'omit' }));
  });

  it.each([true, false])('refreshes only previously hidden instances (initially active: %s)', async (active) => {
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/settings');
    fixture.componentRef.setInput('active', active);
    fixture.componentInstance['content'].set({ component: ResumablePage, props: {} });
    fixture.detectChanges();
    await fixture.whenStable();
    const page = fixture.componentInstance['outlet']()!.componentInstance as ResumablePage;
    expect(page.panelResume).not.toHaveBeenCalled();
    if (active) {
      fixture.componentRef.setInput('active', false);
      fixture.detectChanges();
    }
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(page.panelResume).toHaveBeenCalledOnce();
    fixture.detectChanges();
    expect(page.panelResume).toHaveBeenCalledOnce();
    expect(fixture.componentInstance['outlet']()!.componentInstance).toBe(page);
  });

  it('refreshes a copied privacy parent on first display while preserving known summary DOM', async () => {
    const fixture = TestBed.createComponent(PanelPage);
    fixture.componentRef.setInput('path', '/settings/privacy');
    fixture.componentRef.setInput('active', false);
    fixture.detectChanges();
    await Promise.resolve();
    TestBed.tick();
    fixture.detectChanges();
    const flush = (visibility: string, exceptionCount: number) => {
      peer.expect('blocks.list').flush({ blocks: [] });
      peer.expect('friends.getSettings').flush({ mode: 'direct' });
      peer.expect('privacy.getPresenceSettings').flush({ visibility, exceptionCount });
      peer.expect('privacy.getReadReceiptSettings').flush({ visibility: 'friends', exceptionCount: 0 });
    };
    flush('everyone', 0);
    await fixture.whenStable();
    fixture.detectChanges();
    const page = fixture.componentInstance['outlet']()!.componentInstance as PrivacySettings;
    const summary = fixture.nativeElement.querySelector('ion-item[href="/settings/presence"] ion-note') as HTMLElement;
    expect(summary.textContent).toContain('所有人');
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    await Promise.resolve();
    TestBed.tick();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-item[href="/settings/presence"] ion-note')).toBe(summary);
    expect(summary.textContent).toContain('所有人');
    flush('nobody', 2);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['outlet']()!.componentInstance).toBe(page);
    expect(summary.textContent).toContain('不允许任何人');
    expect(summary.textContent).toContain('2 个例外');
  });
});
