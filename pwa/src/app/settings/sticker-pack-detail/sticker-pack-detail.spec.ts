import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AlertController, ModalController } from '@ionic/angular';
import { vi } from 'vitest';
import { provideChahuaBaseUrl } from '../../../generated/endpoints/chahua.base-url';
import {
  StickerPackVisibility,
  type StickerPackDetailResponse,
  type StickerPackSummary,
  type StickerSummary,
} from '../../../generated/models';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { testUser } from '../../api/testing';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { SessionStore } from '../../session/session-store';
import { StickerEditor } from '../sticker-editor/sticker-editor';
import { StickerPreferences } from '../sticker-preferences';
import { StickerUpdates } from '../../messages/sticker-updates';
import { StickerPackDetail } from './sticker-pack-detail';

const sticker: StickerSummary = {
  id: encodeId('101'),
  createdAt: '2026-09-08T00:00:00Z',
  emoji: '🍵',
  name: '',
  isFavorited: false,
  media: { id: encodeId('102'), contentType: 'image/png', size: 12, url: 'https://example.test/sticker.png' },
};
const pack: StickerPackDetailResponse = {
  id: encodeId('201'),
  name: '我的包',
  createdAt: sticker.createdAt,
  updatedAt: sticker.createdAt,
  ownerUid: 1,
  isSubscribed: true,
  visibility: StickerPackVisibility.public,
  stickerCount: 1,
  stickers: [sticker],
};
const wireSticker = { ...sticker, id: '101', media: { ...sticker.media, id: '102' } };
const wirePack = { ...pack, id: '201', stickers: [wireSticker] };
const wireChange = {
  packId: '201',
  name: pack.name,
  updatedAt: pack.updatedAt,
  previewStickers: [],
  stickerCount: 1,
  contentChanged: true,
  deleted: false,
  visibility: 'public' as const,
};
const wireSummary = (value: StickerPackSummary) => ({
  ...value,
  id: decodeId(value.id),
  previewSticker: value.previewSticker && {
    ...value.previewSticker,
    id: decodeId(value.previewSticker.id),
    media: { ...value.previewSticker.media, id: decodeId(value.previewSticker.media.id) },
  },
});

describe('StickerPackDetail', () => {
  let peer: RpcTestPeer;
  let http: HttpTestingController;
  let preferences = { removePackOrderItem: vi.fn() };
  let alerts = { create: vi.fn() };
  let dismiss = vi.fn();

  beforeEach(() => {
    preferences = { removePackOrderItem: vi.fn() };
    alerts = {
      create: vi.fn(async () => ({
        present: async () => {},
        onDidDismiss: async () => ({ role: 'destructive' }),
      })),
    };
    dismiss = vi.fn().mockResolvedValue(true);
    TestBed.configureTestingModule({
      providers: [
        provideChahuaBaseUrl('/_api'),
        provideRpcTesting(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ModalController, useValue: { dismiss } },
        { provide: PanelNavigation, useValue: { back: dismiss, close: dismiss, registerLeaveCheck: () => () => {} } },
        { provide: AlertController, useValue: alerts },
        { provide: StickerPreferences, useValue: preferences },
        { provide: SessionStore, useValue: { user: signal({ ...testUser }) } },
      ],
    });
    TestBed.overrideComponent(StickerEditor, { set: { template: '<ion-modal [canDismiss]="canDismiss" />' } });
    peer = TestBed.inject(RpcTestPeer);
    peer.authenticate();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    try {
      http.verify();
      peer.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });

  function page(packId: SnowflakeID = pack.id) {
    const fixture = TestBed.createComponent(StickerPackDetail);
    fixture.componentRef.setInput('packId', packId);
    fixture.detectChanges();
    return fixture;
  }

  async function loaded() {
    const fixture = page();
    peer.expect('stickers.getPack', { packId: '201' }).flush(wirePack);
    await vi.waitFor(() => expect(fixture.componentInstance['pack']()).toBeDefined(), { interval: 1 });
    fixture.detectChanges();
    return fixture;
  }

  it('loads the pack and offers rename, delete and add for owned packs', async () => {
    const fixture = await loaded();
    expect(fixture.componentInstance['owned']()).toBe(true);
    expect(fixture.nativeElement.querySelector('.cell.add')).not.toBeNull();
  });

  it('discards an initial public response when the pack became private during the read', async () => {
    const component = page().componentInstance;
    const initial = peer.expect('stickers.getPack');
    peer.notify('events.stickerPackChanged', {
      ...wireChange,
      visibility: 'private',
      contentChanged: false,
      stickerCount: 0,
    });
    initial.flush({ ...wirePack, ownerUid: 2 });
    const current = await peer.expectAsync('stickers.getPack');
    expect(component['pack']()).toBeUndefined();
    current.flush({ ...wirePack, ownerUid: 2, visibility: 'private', stickerCount: 0, stickers: [] });
    await vi.waitFor(() => expect(component['pack']()?.stickers).toEqual([]));
  });

  it('refreshes private pack edits from another owner device without first removing the tiles', async () => {
    const fixture = await loaded();
    const component = fixture.componentInstance;
    peer.notify('events.stickerPackChanged', { ...wireChange, visibility: 'private', deleted: false });
    const read = await peer.expectAsync('stickers.getPack', { packId: '201' });
    expect(component['pack']()?.stickers).toEqual([sticker]);
    read.flush({ ...wirePack, visibility: 'private', name: '新名称', stickers: [] });
    await vi.waitFor(() => expect(component['pack']()?.name).toBe('新名称'));
    expect(component['pack']()?.stickers).toEqual([]);
    peer.notify('events.stickerPackChanged', { ...wireChange, visibility: 'private', deleted: true });
    await vi.waitFor(() => expect(component['pack']()).toBeUndefined());
    peer.expectNone('stickers.getPack');
  });

  it('offers an inline retry when a republished pack fails to refresh', async () => {
    const fixture = page();
    const component = fixture.componentInstance;
    const subscribed = { ...wirePack, ownerUid: 2 };
    peer.expect('stickers.getPack').flush({ ...subscribed, visibility: 'private', stickerCount: 0, stickers: [] });
    await vi.waitFor(() => expect(component['pack']()?.visibility).toBe(StickerPackVisibility.private));
    peer.notify('events.stickerPackChanged', { ...wireChange, contentChanged: false });
    (await peer.expectAsync('stickers.getPack')).error(1503);
    await vi.waitFor(() => expect(component['error']()).toBe(true));
    fixture.detectChanges();
    const grid = fixture.nativeElement.querySelector('.grid');
    expect(grid).not.toBeNull();
    fixture.nativeElement.querySelector('app-load-error.compact ion-button').click();
    peer.expect('stickers.getPack', { packId: '201' }).flush(subscribed);
    await vi.waitFor(() => expect(component['pack']()?.stickers).toEqual([sticker]));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.grid')).toBe(grid);
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
  });

  it('waits for a local rename before refreshing a concurrent pack change', async () => {
    const component = (await loaded()).componentInstance;
    component['rename']();
    const saving = component['saveName']({ name: 'New', emoji: '' });
    const write = peer.expect('stickers.updatePack');
    peer.notify('events.stickerPackChanged', { ...wireChange, visibility: 'public', deleted: false });
    peer.expectNone('stickers.getPack');
    write.flush({ ...wirePack, name: 'New' });
    await saving;
    expect(component['pack']()?.name).toBe('New');
    expect(component['renaming']()).toBe(false);
    (await peer.expectAsync('stickers.getPack')).flush({ ...wirePack, name: 'New', stickers: [] });
    await vi.waitFor(() => expect(component['pack']()?.stickers).toEqual([]));
  });

  it('warns about losing access to a deleted public pack before unsubscribing', async () => {
    const fixture = page();
    peer.expect('stickers.getPack').flush({ ...wirePack, ownerUid: 2, deletedAt: sticker.createdAt });
    await vi.waitFor(() => expect(fixture.componentInstance['pack']()).toBeDefined());
    const unsubscribe = fixture.componentInstance['unsubscribe']();
    const request = await peer.expectAsync('stickers.unsubscribeFromPack');
    expect(alerts.create.mock.calls[0][0].message).toContain('无法重新订阅');
    request.flush(null);
    await unsubscribe;
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('keeps the sticker cell mounted while its media settles', async () => {
    const fixture = await loaded();
    const image: HTMLImageElement = fixture.nativeElement.querySelector('.grid .cell img');
    expect(fixture.nativeElement.querySelector('.grid .cell .sticker-media-skeleton')).not.toBeNull();
    expect(image.classList.contains('loaded')).toBe(false);
    image.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.grid .cell img.loaded')).toBe(image);
  });

  it.each([
    { draft: { name: '', emoji: '🍋' }, remote: { name: '茶' }, patch: { emoji: '🍋' } },
    { draft: { name: '茶', emoji: sticker.emoji }, remote: { emoji: '🍋' }, patch: { name: '茶' } },
  ])('only submits $patch when another device changed the other field', async ({ draft, remote, patch }) => {
    const component = (await loaded()).componentInstance;
    component['editSticker'](sticker);
    peer.notify('events.stickerPackChanged', wireChange);
    (await peer.expectAsync('stickers.getPack')).flush({ ...wirePack, stickers: [{ ...wireSticker, ...remote }] });
    await vi.waitFor(() => expect(component['pack']()?.stickers[0]).toMatchObject(remote));
    const saving = component['updateSticker'](draft);
    peer.expect('stickers.update', { stickerId: '101', ...patch }).flush({ ...wireSticker, ...remote, ...patch });
    await saving;
    expect(component['pack']()?.stickers[0]).toEqual({ ...sticker, ...remote, ...patch });
  });

  it('edits the original sticker in place and explicitly clears its metadata', async () => {
    const component = page().componentInstance;
    peer.expect('stickers.getPack').flush({ ...wirePack, stickers: [{ ...wireSticker, name: '茶' }] });
    await vi.waitFor(() => expect(component['pack']()).toBeDefined());
    component['editSticker'](component['pack']()!.stickers[0]);
    const saving = component['updateSticker']({ name: '', emoji: '' });
    peer
      .expect('stickers.update', { stickerId: '101', name: null, emoji: null })
      .flush({ ...wireSticker, emoji: '', name: '' });
    await saving;
    expect(component['pack']()?.stickers).toHaveLength(1);
    expect(component['pack']()?.stickers[0].id).toBe(sticker.id);
    expect(component['pack']()?.stickers[0].emoji).toBe('');
    expect(component['pack']()?.stickers[0].name).toBe('');
  });
  it('renames through the pack endpoint and updates the title signal', async () => {
    const changed = vi.spyOn(TestBed.inject(StickerUpdates).changed, 'next');
    const fixture = await loaded();
    const component = fixture.componentInstance;
    component['rename']();
    const save = component['saveName']({ name: ' 新名 ', emoji: '' });
    const { stickers: _stickers, ...summary } = pack;
    peer
      .expect('stickers.updatePack', { packId: '201', name: '新名' })
      .flush(wireSummary({ ...summary, name: '新名' }));
    await save;
    expect(component['pack']()?.name).toBe('新名');
    expect(component['pack']()?.stickers).toEqual([sticker]);
    expect(component['renaming']()).toBe(false);
    expect(changed).toHaveBeenCalledExactlyOnceWith(component['pack']());
  });

  it('preserves a sticker created while a rename RPC is pending', async () => {
    const component = (await loaded()).componentInstance;
    component['rename']();
    const pending = component['saveName']({ name: 'Tea', emoji: '' });
    const added = { ...sticker, id: encodeId('109') };
    TestBed.inject(StickerUpdates).added.next({ pack, sticker: added });
    const { stickers: _stickers, ...summary } = pack;
    peer.expect('stickers.updatePack', { packId: '201', name: 'Tea' }).flush(wireSummary({ ...summary, name: 'Tea' }));
    await pending;
    expect(component['pack']()?.stickers).toEqual([sticker, added]);
  });

  it.each([StickerPackVisibility.private, StickerPackVisibility.public])(
    'saves visibility as %s without replacing sticker content or duplicating writes',
    async (visibility) => {
      const initial =
        visibility === StickerPackVisibility.public ? StickerPackVisibility.private : StickerPackVisibility.public;
      const fixture = TestBed.createComponent(StickerPackDetail);
      fixture.componentRef.setInput('packId', pack.id);
      fixture.detectChanges();
      peer.expect('stickers.getPack').flush({ ...wirePack, visibility: initial });
      await fixture.whenStable();
      fixture.detectChanges();
      const component = fixture.componentInstance;
      const image = fixture.nativeElement.querySelector('.cell img');
      expect(component['editor']()).toBeUndefined();
      component['rename']();
      fixture.detectChanges();
      const changed = vi.spyOn(TestBed.inject(StickerUpdates).changed, 'next');
      const saving = component['saveName']({ name: pack.name, emoji: '', visibility });
      await component['saveName']({ name: pack.name, emoji: '', visibility });
      fixture.detectChanges();
      const response = peer.expect('stickers.updatePack', { packId: '201', visibility });
      peer.expectNone('stickers.updatePack');
      expect(component['editor']()!.busy()).toBe(true);
      expect(component['pack']()?.visibility).toBe(initial);
      expect(fixture.nativeElement.querySelector('.cell img')).toBe(image);
      const added = { ...sticker, id: encodeId('110') };
      TestBed.inject(StickerUpdates).added.next({ pack, sticker: added });
      response.flush(wireSummary({ ...pack, visibility }));
      await saving;
      fixture.detectChanges();
      expect(component['pack']()?.visibility).toBe(visibility);
      expect(component['pack']()?.stickers).toEqual([sticker, added]);
      expect(component['pack']()?.stickerCount).toBe(2);
      expect(fixture.nativeElement.querySelector('.cell img')).toBe(image);
      expect(changed).toHaveBeenCalledExactlyOnceWith(component['pack']());
    },
  );

  it('keeps name and visibility edits open on failure and saves both on retry', async () => {
    const fixture = await loaded();
    const component = fixture.componentInstance;
    const changed = vi.spyOn(TestBed.inject(StickerUpdates).changed, 'next');
    const edits = { name: '新名', visibility: StickerPackVisibility.private };
    const draft = { ...edits, emoji: '' };
    const params = { packId: '201', ...edits };
    component['rename']();
    fixture.detectChanges();
    const editor = component['editor']()!;
    editor['value'].set(draft);
    const failing = component['saveName'](editor['value']());
    peer.expect('stickers.updatePack', params).error(1503);
    await failing;
    fixture.detectChanges();
    expect(component['editor']()).toBe(editor);
    expect(editor['value']()).toEqual(draft);
    expect(component['pack']()).toEqual(pack);
    expect(component['editorError']()).toBeTruthy();
    expect(component['busy']()).toBe(false);
    expect(changed).not.toHaveBeenCalled();

    const retry = component['saveName'](editor['value']());
    peer.expect('stickers.updatePack', params).flush(wireSummary({ ...pack, ...edits }));
    await retry;
    expect(component['pack']()).toEqual({ ...pack, ...edits });
    expect(component['renaming']()).toBe(false);
    expect(component['editorError']()).toBeUndefined();
    expect(changed).toHaveBeenCalledExactlyOnceWith(component['pack']());
  });

  it('does not expose visibility editing for another user’s pack', async () => {
    const fixture = TestBed.createComponent(StickerPackDetail);
    fixture.componentRef.setInput('packId', pack.id);
    fixture.detectChanges();
    peer.expect('stickers.getPack').flush({ ...wirePack, ownerUid: 2 });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['pack']()?.ownerUid).toBe(2);
    fixture.componentInstance['rename']();
    expect(fixture.componentInstance['renaming']()).toBe(false);
    await fixture.componentInstance['saveName']({
      name: pack.name,
      emoji: '',
      visibility: StickerPackVisibility.private,
    });
    peer.expectNone('stickers.updatePack');
  });

  it.each(['account', 'destroy', 'pack'])('ignores a delayed visibility response after %s changes', async (change) => {
    const fixture = TestBed.createComponent(StickerPackDetail);
    fixture.componentRef.setInput('packId', pack.id);
    fixture.detectChanges();
    peer.expect('stickers.getPack').flush(wirePack);
    await fixture.whenStable();
    const component = fixture.componentInstance;
    const changed = vi.spyOn(TestBed.inject(StickerUpdates).changed, 'next');
    const pending = component['saveName']({ name: pack.name, emoji: '', visibility: StickerPackVisibility.private });
    const response = peer.expect('stickers.updatePack');
    if (change === 'account') TestBed.inject(SessionStore).user.set({ ...testUser, uid: 2 });
    else if (change === 'destroy') fixture.destroy();
    else fixture.componentRef.setInput('packId', encodeId('202'));
    response.flush(wireSummary({ ...pack, visibility: StickerPackVisibility.private }));
    await pending;
    expect(changed).not.toHaveBeenCalled();
    expect(component['pack']()?.visibility).toBe(StickerPackVisibility.public);
  });

  it('removes a sticker from an owned pack after confirmation', async () => {
    const changed = vi.spyOn(TestBed.inject(StickerUpdates).stickerRemoved, 'next');
    const component = (await loaded()).componentInstance;
    const remove = component['removeSticker'](sticker);
    const request = await peer.expectAsync('stickers.removeFromPack', { packId: '201', stickerId: '101' });
    expect(component['removing']()).toBe(true);
    request.flush(null);
    await remove;
    expect(component['removing']()).toBe(false);
    expect(component['pack']()?.stickers).toEqual([]);
    expect(component['pack']()?.stickerCount).toBe(0);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ pack, stickerId: sticker.id });
  });

  it('does not publish a delayed removal after switching accounts', async () => {
    const component = (await loaded()).componentInstance;
    const changed = vi.spyOn(TestBed.inject(StickerUpdates).stickerRemoved, 'next');
    const pending = component['removeSticker'](sticker);
    const response = await peer.expectAsync('stickers.removeFromPack');
    TestBed.inject(SessionStore).user.set({ ...testUser, uid: 2 });
    response.flush(null);
    await pending;
    expect(changed).not.toHaveBeenCalled();
    expect(component['pack']()?.stickers).toEqual([sticker]);
  });

  it('deletes the pack, drops it from the order and closes the page', async () => {
    const removed = vi.spyOn(TestBed.inject(StickerUpdates).removed, 'next');
    const component = (await loaded()).componentInstance;
    const deletion = component['deletePack']();
    (await peer.expectAsync('stickers.deletePack', { packId: '201' })).flush(null);
    await deletion;
    expect(preferences.removePackOrderItem).toHaveBeenCalledWith(pack.id);
    expect(removed).toHaveBeenCalledExactlyOnceWith({ id: pack.id, deleted: true });
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('unsubscribes from a foreign pack and closes the page', async () => {
    const fixture = page();
    peer.expect('stickers.getPack', { packId: '201' }).flush({ ...wirePack, ownerUid: 2 });
    await vi.waitFor(() => expect(fixture.componentInstance['pack']()).toBeDefined());
    const component = fixture.componentInstance;
    expect(component['owned']()).toBe(false);
    const removed = vi.spyOn(TestBed.inject(StickerUpdates).removed, 'next');
    const unsubscribe = component['unsubscribe']();
    (await peer.expectAsync('stickers.unsubscribeFromPack', { packId: '201' })).flush(null);
    await unsubscribe;
    expect(preferences.removePackOrderItem).toHaveBeenCalledWith(pack.id);
    expect(removed).toHaveBeenCalledExactlyOnceWith({ id: pack.id, deleted: false });
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each(['deletePack', 'unsubscribe'] as const)('keeps open libraries unchanged when %s fails', async (action) => {
    const component = (await loaded()).componentInstance;
    const removed = vi.spyOn(TestBed.inject(StickerUpdates).removed, 'next');
    const pending = component[action]();
    (await peer.expectAsync(action === 'deletePack' ? 'stickers.deletePack' : 'stickers.unsubscribeFromPack')).error(
      1503,
    );
    await pending;
    expect(removed).not.toHaveBeenCalled();
    expect(preferences['removePackOrderItem']).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('uploads a sticker with its emoji and appends it to the pack', async () => {
    const added = vi.spyOn(TestBed.inject(StickerUpdates).added, 'next');
    const component = (await loaded()).componentInstance;
    const file = new File(['png-bytes'], 'tea.png', { type: 'image/png' });
    await component['upload']({ target: { files: [file], value: '' } } as unknown as Event);
    expect(component['uploadFile']()).toBeDefined();
    const saving = component['saveSticker']({ emoji: '🍵', name: '茶' });
    const request = http.expectOne('/_api/stickers/packs/201/stickers');
    expect(request.request.method).toBe('POST');
    const body = request.request.body as FormData;
    expect(body.get('emoji')).toBe('🍵');
    expect(body.get('name')).toBe('茶');
    peer.notify('events.stickerPackChanged', { ...wireChange, stickerCount: 2 });
    await vi.waitFor(() => expect(component['pack']()?.stickerCount).toBe(2));
    request.flush({ ...sticker, id: encodeId('105') });
    await saving;
    expect(component['pack']()?.stickers).toHaveLength(2);
    expect(component['pack']()?.stickerCount).toBe(2);
    peer.expectNone('stickers.getPack');
    expect(added).toHaveBeenCalledExactlyOnceWith({ pack, sticker: component['pack']()?.stickers[1] });
    expect(component['uploadFile']()).toBeUndefined();
  });

  it('rejects unsupported or oversized files with an explanation alert', async () => {
    const component = (await loaded()).componentInstance;
    const blob = new Blob([new ArrayBuffer(10 * 1024 * 1024 + 1)]);
    await component['upload']({
      target: { files: [new File([blob], 'big.bin', { type: 'application/octet-stream' })], value: '' },
    } as unknown as Event);
    http.expectNone('/_api/stickers/packs/201/stickers');
    expect(alerts.create).toHaveBeenLastCalledWith({
      header: '无法添加贴纸',
      message: '请选择 10 MB 以内的图片或 WebM 视频。',
      buttons: ['知道了'],
    });
  });

  it('survives a failed load through the retry path', async () => {
    const fixture = page();
    peer.expect('stickers.getPack', { packId: '201' }).error(1503);
    await vi.waitFor(() => expect(fixture.componentInstance['error']()).toBe(true));
    const retry = fixture.componentInstance['retry']();
    peer.expect('stickers.getPack', { packId: '201' }).flush(wirePack);
    await retry;
    expect(fixture.componentInstance['pack']()).toBeDefined();
  });

  it('keeps the editor mounted until its successful dismissal finishes', async () => {
    const fixture = await loaded();
    const component = fixture.componentInstance;
    component['rename']();
    fixture.detectChanges();
    let finish!: (dismissed: boolean) => void;
    const closing = vi.spyOn(component['editor']()!, 'dismiss').mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    const saving = component['saveName']({ name: '新名', emoji: '' });
    const { stickers: _stickers, ...summary } = pack;
    peer
      .expect('stickers.updatePack', { packId: '201', name: '新名' })
      .flush(wireSummary({ ...summary, name: '新名' }));
    await vi.waitFor(() => expect(closing).toHaveBeenCalledOnce());
    expect(component['renaming']()).toBe(true);
    expect(component['busy']()).toBe(true);
    finish(true);
    await saving;
    expect(component['renaming']()).toBe(false);
    expect(component['busy']()).toBe(false);
  });

  it('retains the selected upload after failure so it can be retried', async () => {
    const component = (await loaded()).componentInstance;
    const file = new File(['png-bytes'], 'tea.png', { type: 'image/png' });
    await component['upload']({ target: { files: [file], value: '' } } as unknown as Event);
    const selected = component['uploadFile']();
    const failed = component['saveSticker']({ emoji: '🍵', name: '茶' });
    http.expectOne('/_api/stickers/packs/201/stickers').error(new ProgressEvent('error'));
    await failed;
    expect(component['uploadFile']()).toBe(selected);
    expect(component['editorError']()).toBeTruthy();
    expect(component['pack']()?.stickers).toHaveLength(1);
    const retry = component['saveSticker']({ emoji: '🍵', name: '茶' });
    http.expectOne('/_api/stickers/packs/201/stickers').flush({ ...sticker, id: encodeId('105') });
    await retry;
    expect(component['uploadFile']()).toBeUndefined();
    expect(component['pack']()?.stickers).toHaveLength(2);
  });
});
