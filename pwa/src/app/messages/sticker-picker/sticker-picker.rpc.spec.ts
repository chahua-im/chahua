import { provideHttpClient } from '@angular/common/http';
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
import { RpcErrorCode } from '../../api/rpc-error';
import { provideRpcTesting, RpcTestPeer } from '../../api/rpc-testing';
import { decodeId, encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { SessionStore } from '../../session/session-store';
import { StickerPreferences } from '../../settings/sticker-preferences';
import { StickerUpdates } from '../sticker-updates';
import { StickerPicker } from './sticker-picker';

const sticker: StickerSummary = {
  id: encodeId('101'),
  createdAt: '2026-09-08T00:00:00Z',
  emoji: '🍵',
  name: '',
  isFavorited: false,
  media: { id: encodeId('102'), contentType: 'image/png', size: 12, url: 'https://example.test/sticker.png' },
};
const pack: StickerPackDetailResponse = {
  id: encodeId('103'),
  name: 'Tea',
  createdAt: sticker.createdAt,
  updatedAt: sticker.createdAt,
  ownerUid: 1,
  isSubscribed: false,
  visibility: StickerPackVisibility.public,
  stickerCount: 1,
  stickers: [sticker],
};
const wireSticker = { ...sticker, id: '101', media: { ...sticker.media, id: '102' } };
const wirePack = { ...pack, id: '103', stickers: [wireSticker] };
const wireChange = {
  packId: '103',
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

describe('StickerPicker selection during RPC requests', () => {
  const modals = { dismiss: vi.fn().mockResolvedValue(true) };
  const preferences = {
    autoSortPacksEnabled: vi.fn(() => false),
    autoSortFavoritesEnabled: vi.fn(() => false),
    packOrder: vi.fn(() => [] as { stickerPackId: SnowflakeID; lastUsedOn: number }[]),
    favoriteStickerOrder: vi.fn(() => [] as { stickerId: SnowflakeID; lastUsedOn: number }[]),
    upsertPackOrderItem: vi.fn(),
    syncPackOrder: vi.fn(async () => {}),
    upsertFavoriteStickerOrderItem: vi.fn(),
  };

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.clearAllMocks();
    preferences.autoSortPacksEnabled.mockReset();
    preferences.autoSortFavoritesEnabled.mockReset();
    preferences.packOrder.mockReset();
    preferences.favoriteStickerOrder.mockReset();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideChahuaBaseUrl('/_api'),
        provideRpcTesting(),
        { provide: ModalController, useValue: modals },
        { provide: StickerPreferences, useValue: preferences },
        {
          provide: AlertController,
          useValue: {
            create: async () => ({
              present: async () => {},
              onDidDismiss: async () => ({ role: 'confirm', data: { values: { name: 'Tea' } } }),
            }),
          },
        },
      ],
    });
  });

  afterEach(() => {
    try {
      TestBed.inject(RpcTestPeer).verify();
    } finally {
      try {
        TestBed.resetTestingModule();
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    }
  });

  function peer() {
    const rpc = TestBed.inject(RpcTestPeer);
    rpc.authenticate();
    return rpc;
  }

  function replyLibrary(rpc: RpcTestPeer, favorites: StickerSummary[] = [sticker]) {
    rpc.expect('stickers.listFavorites').flush({
      stickers: favorites.map((item) => ({
        ...item,
        id: decodeId(item.id),
        media: { ...item.media, id: decodeId(item.media.id) },
      })),
    });
    rpc.expect('stickers.listSubscribedPacks').flush({ packs: [wireSummary(pack)] });
    rpc.expect('stickers.listOwnedPacks').flush({ packs: [] });
  }

  async function render(embedded = true, selectable = true, favorites: StickerSummary[] = [sticker]) {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('embedded', embedded);
    fixture.componentRef.setInput('selectable', selectable);
    const selected = vi.fn();
    fixture.componentInstance.selected.subscribe(selected);
    fixture.detectChanges();
    replyLibrary(rpc, favorites);
    await vi.waitFor(
      () => {
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.sticker-item')).not.toBeNull();
      },
      { interval: 1 },
    );
    const button = fixture.nativeElement.querySelector('.sticker-item') as HTMLButtonElement;
    const pointer = (type: string) =>
      button.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          isPrimary: true,
          pointerType: 'touch',
          clientX: 100,
          clientY: 100,
        }),
      );
    return { fixture, rpc, button, pointer, selected };
  }

  async function renderDetails(rpc = peer()) {
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('stickerId', sticker.id);
    fixture.detectChanges();
    rpc.expect('stickers.get', { stickerId: '101' }).flush({ ...wireSticker, pack: wireSummary(pack) });
    (await rpc.expectAsync('stickers.getPack', { packId: '103' })).flush(wirePack);
    await vi.waitFor(() => expect(fixture.componentInstance['busy']()).toBe(false), { interval: 1 });
    fixture.detectChanges();
    return { fixture, rpc };
  }

  it('links owners to pack management and never sends a subscription request', async () => {
    TestBed.overrideProvider(SessionStore, { useValue: { user: () => ({ uid: pack.ownerUid }) } });
    const { fixture, rpc } = await renderDetails();
    const button = fixture.nativeElement.querySelector('ion-footer ion-button');
    expect(button.textContent).toContain('管理贴纸包');
    expect(button.getAttribute('href')).toContain('/settings/stickers/103');
    await fixture.componentInstance['subscribe']();
    rpc.expectNone('stickers.subscribeToPack');
  });

  it('keeps a deleted public pack usable if the subscriber cancels the warning', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack').flush({ ...wirePack, isSubscribed: true, deletedAt: sticker.createdAt });
    await opening;
    fixture.detectChanges();
    const notice = fixture.nativeElement.querySelector('app-sticker-pack-notice');
    expect(notice.textContent).toContain('仍可使用');
    expect(notice.textContent).toContain('无法重新订阅');
    const confirm = vi.spyOn(TestBed.inject(AlertController), 'create');
    await picker['subscribe']();
    expect(confirm.mock.calls[0][0]?.message).toContain('无法重新订阅');
    rpc.expectNone('stickers.unsubscribeFromPack');
    expect(picker['pack']()?.isSubscribed).toBe(true);
    expect(picker['stickers']()).toEqual([sticker]);
  });

  it('applies subscription changes from another device without treating reorder events as subscriptions', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const packs = () => picker['packs']().map((item) => item.id);
    rpc.notify('events.stickerPackOrderUpdated', { order: [] });
    expect(packs()).toEqual([pack.id]);
    const packId = '9007199254740993';
    rpc.notify('events.stickerPackOrderUpdated', { order: [], subscription: { packId, isSubscribed: true } });
    (await rpc.expectAsync('stickers.getPack', { packId })).flush({ ...wirePack, id: packId, isSubscribed: true });
    await vi.waitFor(() => expect(packs()).toContain(encodeId(packId)));
    rpc.notify('events.stickerPackOrderUpdated', { order: [], subscription: { packId, isSubscribed: false } });
    await vi.waitFor(() => expect(packs()).toEqual([pack.id]));
    expect(picker['stickers']()).toEqual([sticker]);
    rpc.expectNone('stickers.listFavorites');
  });

  it('uses the local subscription summary when the event arrives before the reply', async () => {
    const { fixture, rpc } = await render();
    TestBed.inject(StickerUpdates).removed.next({ id: pack.id, deleted: false });
    const { fixture: detail } = await renderDetails(rpc);
    const adding = detail.componentInstance['subscribe']();
    const request = rpc.expect('stickers.subscribeToPack', { packId: '103' });
    rpc.notify('events.stickerPackOrderUpdated', { order: [], subscription: { packId: '103', isSubscribed: true } });
    await vi.waitFor(() => expect(detail.componentInstance['pack']()?.isSubscribed).toBe(true));
    rpc.expectNone('stickers.getPack');
    request.flush(null);
    await adding;
    expect(fixture.componentInstance['packs']().map((item) => item.id)).toEqual([pack.id]);
    rpc.expectNone('stickers.getPack');
  });

  it.each(['success', 'error'])('collapses changes during a stale %s into one follow-up', async (result) => {
    const { fixture, rpc } = await renderDetails();
    const picker = fixture.componentInstance;
    rpc.notify('events.stickerPackChanged', wireChange);
    const first = await rpc.expectAsync('stickers.getPack');
    for (const name of ['Second', 'Third']) rpc.notify('events.stickerPackChanged', { ...wireChange, name });
    await vi.waitFor(() => expect(picker['pack']()?.name).toBe('Third'));
    rpc.expectNone('stickers.getPack');
    if (result === 'success') first.flush({ ...wirePack, stickers: [] });
    else first.error(1503);
    const followUp = await rpc.expectAsync('stickers.getPack');
    expect(picker['stickers']()).toEqual([sticker]);
    followUp.flush({ ...wirePack, name: 'Third', stickers: [{ ...wireSticker, name: '茶' }] });
    await vi.waitFor(() => expect(picker['stickers']()[0].name).toBe('茶'));
    rpc.expectNone('stickers.getPack');
  });

  it('updates an open public detail without replacing the selected sticker', async () => {
    const { fixture, rpc } = await renderDetails();
    const picker = fixture.componentInstance;
    for (const isSubscribed of [true, false]) {
      rpc.notify('events.stickerPackOrderUpdated', { order: [], subscription: { packId: '103', isSubscribed } });
      await vi.waitFor(() => expect(picker['pack']()?.isSubscribed).toBe(isSubscribed));
      expect(picker['chosen']()?.id).toBe(sticker.id);
    }
    rpc.expectNone('stickers.getPack');
  });

  it.each(['summary', 'tiles'])(
    'keeps an unsubscribe during the %s request after a failed grid read',
    async (stage) => {
      const rpc = peer();
      const fixture = TestBed.createComponent(StickerPicker);
      fixture.componentRef.setInput('selectable', false);
      fixture.componentRef.setInput('stickerId', sticker.id);
      fixture.detectChanges();
      const summary = rpc.expect('stickers.get');
      const unsubscribe = () =>
        rpc.notify('events.stickerPackOrderUpdated', {
          order: [],
          subscription: { packId: '103', isSubscribed: false },
        });
      if (stage === 'summary') unsubscribe();
      summary.flush({ ...wireSticker, pack: { ...wireSummary(pack), isSubscribed: true } });
      const tiles = await rpc.expectAsync('stickers.getPack');
      if (stage === 'tiles') unsubscribe();
      const picker = fixture.componentInstance;
      await vi.waitFor(() => expect(picker['packInfo']()?.isSubscribed).toBe(false));
      tiles.error(1503);
      await vi.waitFor(() => expect(picker['busy']()).toBe(false));
      fixture.detectChanges();
      const button = fixture.nativeElement.querySelector('ion-footer ion-button');
      expect(button.textContent.trim()).toBe('订阅贴纸包');
      expect(button.disabled).toBe(true);
      rpc.expectNone('stickers.getPack');
    },
  );

  it('updates inactive covers and defers invalidated tiles until the next visit', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const change = { ...wireChange, name: '新版', previewStickers: [wireSticker] };
    rpc.notify('events.stickerPackChanged', change);
    await vi.waitFor(() => expect(picker['packs']()[0].previewSticker?.id).toBe(sticker.id));
    rpc.expectNone('stickers.getPack');
    const opening = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack').flush(wirePack);
    await opening;
    picker['selectFavorites']();
    picker['hasTouchInput'].set(true);
    fixture.detectChanges();
    rpc.notify('events.stickerPackChanged', change);
    await vi.waitFor(() => expect(picker['packs']()[0].name).toBe('新版'));
    fixture.detectChanges();
    rpc.expectNone('stickers.getPack');
    const visit = picker['loadGroup'](pack.id);
    rpc.expect('stickers.getPack').flush({ ...wirePack, name: '新版', stickers: [{ ...wireSticker, emoji: '🍊' }] });
    await visit;
    expect(picker['contents']().get(pack.id)?.stickers[0].emoji).toBe('🍊');
  });

  it('merges the latest rename into an in-flight pack read without restarting it', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    const pending = rpc.expect('stickers.getPack');
    for (const name of ['First', 'Second'])
      rpc.notify('events.stickerPackChanged', { ...wireChange, name, contentChanged: false });
    await vi.waitFor(() => expect(picker['packs']()[0].name).toBe('Second'));
    rpc.expectNone('stickers.getPack');
    pending.flush(wirePack);
    await opening;
    expect(picker['pack']()?.name).toBe('Second');
    expect(picker['stickers']()).toEqual([sticker]);
  });

  it('drops a pending read when an inactive pack changes and fetches on the next visit', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    const pending = rpc.expect('stickers.getPack');
    picker['selectFavorites']();
    rpc.notify('events.stickerPackChanged', { ...wireChange, name: 'Updated' });
    await vi.waitFor(() => expect(picker['packs']()[0].name).toBe('Updated'));
    rpc.expectNone('stickers.getPack');
    pending.flush(wirePack);
    await opening;
    expect(picker['contents']().has(pack.id)).toBe(false);
    const visit = picker['loadGroup'](pack.id);
    rpc.expect('stickers.getPack').flush({ ...wirePack, name: 'Updated' });
    await visit;
    expect(picker['contents']().get(pack.id)?.stickers).toEqual([sticker]);
  });

  it.each(['failed', 'pending'])('replaces a %s read with the private notice without a retry', async (state) => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    const pending = rpc.expect('stickers.getPack');
    if (state === 'failed') {
      pending.error(1503);
      await opening;
      expect(picker['groupErrors']().has(pack.id)).toBe(true);
    }
    rpc.notify('events.stickerPackChanged', {
      ...wireChange,
      visibility: 'private',
      stickerCount: 0,
      contentChanged: false,
    });
    await vi.waitFor(() => expect(picker['pack']()?.visibility).toBe(StickerPackVisibility.private));
    if (state === 'pending') pending.flush(wirePack);
    await opening;
    fixture.detectChanges();
    expect(picker['stickers']()).toEqual([]);
    expect(picker['groupErrors']().has(pack.id)).toBe(false);
    expect(picker['error']()).toBe(false);
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
    rpc.expectNone('stickers.getPack');
  });

  it('keeps the current pack usable across metadata-only events and deletion without rereading it', async () => {
    const { fixture, rpc } = await renderDetails();
    rpc.notify('events.stickerPackChanged', {
      ...wireChange,
      contentChanged: false,
      deleted: true,
      deletedAt: sticker.createdAt,
    });
    await vi.waitFor(() => expect(fixture.componentInstance['pack']()?.deletedAt).toBe(sticker.createdAt));
    expect(fixture.componentInstance['chosen']()?.id).toBe(sticker.id);
    rpc.expectNone('stickers.getPack');
  });

  it('does not count the same sticker twice if the remote pack arrives before the upload response', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack').flush(wirePack);
    await opening;
    const added = { ...sticker, id: encodeId('104') };
    rpc.notify('events.stickerPackChanged', { ...wireChange, stickerCount: 2 });
    (await rpc.expectAsync('stickers.getPack')).flush({
      ...wirePack,
      stickerCount: 2,
      stickers: [wireSticker, { ...wireSticker, id: '104' }],
    });
    await vi.waitFor(() => expect(picker['stickers']()).toHaveLength(2));
    TestBed.inject(StickerUpdates).added.next({ pack, sticker: added });
    expect(picker['stickers']()).toHaveLength(2);
    expect(picker['packs']()[0].stickerCount).toBe(2);
  });

  it('retains a private subscription without exposing its old tiles, then restores it on publication', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const pending = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack', { packId: '103' }).flush({ ...wirePack, isSubscribed: true });
    await pending;
    rpc.notify('events.stickerPackChanged', {
      ...wireChange,
      visibility: 'private',
      stickerCount: 0,
      contentChanged: false,
    });
    await vi.waitFor(() => expect(picker['stickers']()).toEqual([]));
    rpc.expectNone('stickers.getPack');
    await fixture.whenStable();
    fixture.detectChanges();
    const notice = fixture.nativeElement.querySelector('app-sticker-pack-notice');
    expect(notice.textContent).toContain('重新公开后将自动恢复');
    expect(notice.querySelector('ion-button').textContent).toContain('取消订阅');
    expect(picker['packs']().map((p) => p.id)).toContain(pack.id);
    rpc.notify('events.stickerPackChanged', { ...wireChange, visibility: 'public', deleted: false });
    (await rpc.expectAsync('stickers.getPack', { packId: '103' })).flush({ ...wirePack, isSubscribed: true });
    await fixture.whenStable();
    expect(picker['stickers']()[0].id).toBe(sticker.id);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-sticker-pack-notice')).toBeNull();
  });
  it('keeps local additions when an older pack RPC response arrives', async () => {
    const { fixture, rpc } = await renderDetails();
    const picker = fixture.componentInstance;
    const pending = picker['openPack'](pack.id);
    const response = rpc.expect('stickers.getPack', { packId: decodeId(pack.id) });
    const added = { ...sticker, id: encodeId('109') };
    TestBed.inject(StickerUpdates).added.next({ pack, sticker: added });
    expect(picker['stickers']()).toEqual([sticker, added]);
    response.flush(wirePack);
    await pending;
    expect(picker['stickers']()).toEqual([sticker, added]);
    expect(picker['pack']()?.stickerCount).toBe(2);
  });

  it('keeps a newly added pack when an older library RPC response arrives', async () => {
    const { fixture, rpc } = await render();
    const pending = fixture.componentInstance['load']();
    const newPack = { ...pack, id: encodeId('120'), stickerCount: 0 };
    TestBed.inject(StickerUpdates).added.next({ pack: newPack, sticker });
    replyLibrary(rpc);
    await pending;
    expect(fixture.componentInstance['packs']().find((item) => item.id === newPack.id)?.stickerCount).toBe(1);
  });

  it('opens the whole pack, selects the message sticker and changes selection without sending', async () => {
    const rpc = peer();
    const other = { ...sticker, id: encodeId('104'), isFavorited: true };
    const { fixture } = await renderDetails(rpc);
    const picker = fixture.componentInstance;
    picker['setContent']({ ...pack, stickers: [other, sticker], stickerCount: 2 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('Tea');
    expect(fixture.nativeElement.querySelector('.subtitle').textContent).toContain('2 张贴纸');
    rpc.expectNone('stickers.listFavorites');
    const items = fixture.nativeElement.querySelectorAll('.sticker-item');
    expect(items).toHaveLength(2);
    expect(items[1].classList.contains('selected')).toBe(true);
    items[0].click();
    fixture.detectChanges();
    expect(items[0].classList.contains('selected')).toBe(true);
    expect(modals.dismiss).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('.pack-bar')).toBeNull();
    const favorite = fixture.nativeElement.querySelector('.sticker-hero-actions ion-button');
    expect(favorite.textContent).toContain('取消收藏');
    expect(favorite.color).toBe('danger');
    const unfavorite = picker['favorite'](other);
    rpc.expect('stickers.unfavorite', { stickerId: '104' }).flush(null);
    await unfavorite;
    fixture.detectChanges();
    expect(favorite.textContent.trim()).toBe('收藏');
    expect(favorite.color).toBe('primary');
    const refavorite = picker['favorite'](picker['chosen']()!);
    rpc.expect('stickers.favorite', { stickerId: '104' }).flush(null);
    await refavorite;
    fixture.detectChanges();
    const subscribe = fixture.nativeElement.querySelector('ion-footer ion-button');
    const subscribing = picker['subscribe']();
    rpc.expect('stickers.subscribeToPack', { packId: '103' }).flush(null);
    await subscribing;
    fixture.detectChanges();
    expect(subscribe.textContent).toContain('取消订阅');
    expect(subscribe.color).toBe('danger');
    expect(picker['chosen']()?.isFavorited).toBe(true);
    const unsubscribing = picker['subscribe']();
    rpc.expect('stickers.unsubscribeFromPack', { packId: '103' }).flush(null);
    await unsubscribing;
    fixture.detectChanges();
    expect(subscribe.textContent).toContain('订阅贴纸包');
    expect(subscribe.color).toBe('primary');
  });

  it('opens a market pack in the sticker detail layout and previews the selected sticker', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('packId', pack.id);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const mediaFrame = element.querySelector('.sticker-hero-media')!;
    expect(mediaFrame.querySelector('.sticker-hero-skeleton')).not.toBeNull();

    const other = {
      ...wireSticker,
      id: '104',
      emoji: '😼',
      name: '偷乐',
      media: { ...wireSticker.media, id: '105', url: '/other.png' },
    };
    rpc.expect('stickers.getPack', { packId: '103' }).flush({
      ...wirePack,
      ownerName: '阿青',
      stickerCount: 2,
      stickers: [wireSticker, other],
    });
    await fixture.whenStable();
    fixture.detectChanges();

    const tiles = element.querySelectorAll<HTMLButtonElement>('.sticker-item');
    const hero = element.querySelector<HTMLElement>('.sticker-hero')!;
    const creator = element.querySelector('.subtitle a');
    expect(creator?.textContent).toBe('阿青');
    expect(creator?.getAttribute('href')).toBe('/profile/1');
    expect(element.querySelector('.subtitle')?.textContent).toContain('2 张贴纸');
    expect(hero.querySelector('.sticker-hero-media')).toBe(mediaFrame);
    expect(mediaFrame.querySelector('.sticker-hero-skeleton')).toBeNull();
    const firstImage = mediaFrame.querySelector('img')!;
    expect(firstImage.getAttribute('src')).toBe(sticker.media.url);
    expect(mediaFrame.querySelector('.sticker-media-skeleton')).not.toBeNull();
    firstImage.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    expect(firstImage.classList.contains('loaded')).toBe(true);
    expect(tiles[0].classList.contains('selected')).toBe(true);
    tiles[1].click();
    fixture.detectChanges();
    expect(element.querySelector('.subtitle a')).toBe(creator);
    expect(tiles[1].classList.contains('selected')).toBe(true);
    expect(hero.querySelector('img:not(.loaded)')?.getAttribute('src')).toBe(other.media.url);
    expect(hero.querySelector('.sticker-hero-caption')?.textContent).toContain(other.emoji);
    expect(hero.querySelector('.sticker-hero-description')?.textContent?.trim()).toBe(other.name);
    expect(modals.dismiss).not.toHaveBeenCalled();
    const [favorite, send] = hero.querySelectorAll<HTMLIonButtonElement>('ion-button');
    expect(favorite.fill).toBe('outline');
    expect(send.disabled).toBe(true);
    expect(element.querySelectorAll('ion-footer ion-button')).toHaveLength(1);
    rpc.expectNone('stickers.get');

    const close = vi.spyOn(TestBed.inject(PanelNavigation), 'close').mockResolvedValue(true);
    const submit = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    fixture.componentRef.setInput('sendToConversation', submit);
    fixture.detectChanges();
    send.click();
    expect(close).not.toHaveBeenCalled();
    send.click();
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ id: encodeId(other.id) }));
    expect(close).toHaveBeenCalledOnce();
    close.mockRestore();
  });

  it('fills in a chat sticker preview as the sticker, pack summary and tiles arrive', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('stickerId', sticker.id);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelectorAll('ion-title .skeleton-line')).toHaveLength(2);
    expect(element.querySelector('.sticker-hero-caption .skeleton-line')).not.toBeNull();
    expect(element.querySelector('.sticker-hero-actions .skeleton-label')).not.toBeNull();
    expect(element.querySelector('.pack-description .skeleton-line')).not.toBeNull();
    expect(element.querySelectorAll('.sticker-grid .sticker-skeleton')).toHaveLength(12);
    const subscribe = element.querySelector<HTMLIonButtonElement>('ion-footer ion-button')!;
    expect(subscribe.querySelector('.skeleton-label')).not.toBeNull();
    expect(subscribe.disabled).toBe(true);

    const metadata = { ownerName: '阿青', description: '下午茶', stickerCount: 2 };
    rpc.expect('stickers.get', { stickerId: '101' }).flush({
      ...wireSticker,
      pack: { ...wireSummary(pack), ...metadata },
    });
    const request = await rpc.expectAsync('stickers.getPack', { packId: '103' });
    fixture.detectChanges();
    const creator = element.querySelector('.subtitle a');
    expect(creator?.textContent).toBe(metadata.ownerName);
    expect(element.querySelector('ion-title')?.textContent).toContain(pack.name);
    expect(element.querySelector('.subtitle')?.textContent).toContain('2 张贴纸');
    expect(element.querySelector('.sticker-hero-caption')?.textContent).toContain(sticker.emoji);
    expect(element.querySelector('.pack-description')?.textContent).toContain(metadata.description);
    expect(element.querySelector('.skeleton-line, .skeleton-label')).toBeNull();
    expect(element.querySelectorAll('.sticker-grid .sticker-skeleton')).toHaveLength(2);
    expect(subscribe.disabled).toBe(true);

    request.flush({ ...wirePack, ...metadata, stickers: [wireSticker, { ...wireSticker, id: '104' }] });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(subscribe.disabled).toBe(false);
    });
    expect(element.querySelector('.subtitle a')).toBe(creator);
    expect(element.querySelector('ion-footer ion-button')).toBe(subscribe);
    expect(element.querySelector('.sticker-skeleton')).toBeNull();
    expect(element.querySelectorAll('.sticker-grid .immediate-skeleton .sticker-media-skeleton')).toHaveLength(2);
  });

  it('keeps the known pack summary when loading its stickers fails and retries only the grid', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('stickerId', sticker.id);
    fixture.detectChanges();
    rpc.expect('stickers.get', { stickerId: '101' }).flush({ ...wireSticker, pack: wireSummary(pack) });
    const request = await rpc.expectAsync('stickers.getPack', { packId: '103' });
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const hero = element.querySelector<HTMLImageElement>('.sticker-hero img')!;
    expect(hero.src).toBe(sticker.media.url);
    request.error(1503);
    const retry = await vi.waitFor(() => {
      fixture.detectChanges();
      const button = element.querySelector<HTMLElement>('.sticker-grid app-load-error ion-button');
      expect(button).not.toBeNull();
      return button!;
    });
    expect(element.querySelector('ion-title')?.textContent).toContain(pack.name);
    expect(element.querySelector('.sticker-skeleton, .skeleton-line, .skeleton-label')).toBeNull();
    expect(retry.textContent).toContain('重试');
    retry.click();
    fixture.detectChanges();
    expect(element.querySelector('.sticker-hero img')).toBe(hero);
    expect(element.querySelectorAll('.sticker-skeleton')).toHaveLength(1);
    expect(element.querySelector('.skeleton-line, .skeleton-label')).toBeNull();
    rpc.expect('stickers.getPack', { packId: '103' }).flush(wirePack);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element.querySelector('.sticker-grid .sticker-item')).not.toBeNull();
    const creator = fixture.nativeElement.querySelector('.subtitle a');
    expect(creator?.textContent).toBe('用户 1');
    expect(creator?.getAttribute('href')).toBe('/profile/1');
    expect(fixture.componentInstance['pack']()?.id).toBe(pack.id);
    expect(fixture.componentInstance['chosen']()?.id).toBe(sticker.id);
    rpc.expectNone('stickers.listFavorites');
  });

  it('keeps an ungrouped sticker available for individual favorites', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('stickerId', sticker.id);
    fixture.detectChanges();
    rpc.expect('stickers.get', { stickerId: '101' }).flush({ ...wireSticker, pack: null });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['chosen']()?.id).toBe(sticker.id);
    rpc.expectNone('stickers.getPack');
    const [favorite, send] = fixture.nativeElement.querySelectorAll('.sticker-hero-actions ion-button');
    expect(favorite.disabled).toBe(false);
    expect(send.disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.sticker-pack-status')?.textContent).toContain('暂无可查看的贴纸包');
    expect(fixture.nativeElement.querySelector('.sticker-grid, ion-footer')).toBeNull();
  });

  it('keeps a favorite preview through a pack lookup failure and allows retrying in the same panel', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('stickerId', sticker.id);
    const favorite = { ...sticker, isFavorited: true, name: '茶杯' };
    fixture.componentRef.setInput('initialPreview', { sticker: favorite, recordUsage: vi.fn() });
    const send = vi.fn().mockReturnValue(true);
    const close = vi.spyOn(TestBed.inject(PanelNavigation), 'close').mockResolvedValue(true);
    fixture.componentRef.setInput('sendToConversation', send);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const hero = element.querySelector('.sticker-hero img');
    expect(hero).not.toBeNull();
    expect(element.querySelector('.sticker-hero-caption')?.textContent).toContain('茶杯');
    expect(element.querySelector('.sticker-hero .skeleton-line, .sticker-grid .sticker-item')).toBeNull();
    expect(element.querySelector('.sticker-grid .sticker-skeleton')).not.toBeNull();

    rpc.expect('stickers.get', { stickerId: '101' }).error(1503);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element.querySelector('.sticker-hero img')).toBe(hero);
    const status = element.querySelector('.sticker-pack-status')!;
    expect(status.textContent).toContain('贴纸包加载失败');
    expect(element.querySelector('.sticker-grid, ion-footer, .skeleton-line')).toBeNull();
    const retry = status.querySelector<HTMLElement>('app-load-error ion-button')!;
    expect(retry.textContent).toContain('重试');
    retry.click();
    fixture.detectChanges();
    expect(element.querySelector('.sticker-grid .sticker-skeleton')).not.toBeNull();
    expect(element.querySelector('.sticker-hero img')).toBe(hero);
    rpc.expect('stickers.get', { stickerId: '101' }).flush({
      ...wireSticker,
      name: favorite.name,
      isFavorited: true,
      pack: null,
    });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element.querySelector('.sticker-hero img')).toBe(hero);
    expect(element.querySelector('.sticker-pack-status')?.textContent).toContain('暂无可查看的贴纸包');
    expect(element.querySelector('app-load-error, ion-spinner')).toBeNull();
    expect(element.querySelector('.sticker-grid, ion-footer')).toBeNull();
    const [favoriteButton, sendButton] = element.querySelectorAll<HTMLIonButtonElement>(
      '.sticker-hero-actions ion-button',
    );
    expect(favoriteButton.textContent).toContain('取消收藏');
    expect(favoriteButton.disabled).toBe(false);
    expect(sendButton.disabled).toBe(false);
    sendButton.click();
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sticker.id }));
    expect(close).toHaveBeenCalledOnce();
    rpc.expectNone('stickers.getPack');
    rpc.expectNone('stickers.listFavorites');
  });

  it('opens the only associated pack without a switcher and retains the sticker on removal', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('stickerId', sticker.id);
    fixture.detectChanges();
    rpc.expect('stickers.get', { stickerId: '101' }).flush({ ...wireSticker, pack: wireSummary(pack) });
    (await rpc.expectAsync('stickers.getPack', { packId: '103' })).flush(wirePack);
    await fixture.whenStable();
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('.pack-bar')).toBeNull();
    expect(fixture.componentInstance['chosen']()?.id).toBe(sticker.id);
    const updates = TestBed.inject(StickerUpdates);
    updates.removed.next({ id: pack.id, deleted: true });
    fixture.detectChanges();
    expect(element.querySelector('.sticker-pack-status')?.textContent).toContain('暂无可查看的贴纸包');
    expect(element.querySelector('.sticker-hero img')).not.toBeNull();
    expect(element.querySelector('.sticker-grid, ion-footer')).toBeNull();
  });

  it.each([true, false])(
    'keeps the selected sticker independent of a refreshed pack (still available: %s)',
    async (available) => {
      const rpc = peer();
      const send = vi.fn().mockReturnValue(true);
      vi.spyOn(TestBed.inject(PanelNavigation), 'close').mockResolvedValue(true);
      const fixture = TestBed.createComponent(StickerPicker);
      fixture.componentRef.setInput('selectable', false);
      fixture.componentRef.setInput('packId', pack.id);
      fixture.componentRef.setInput('stickerId', sticker.id);
      fixture.componentRef.setInput('initialPreview', { sticker, pack, recordUsage: vi.fn() });
      fixture.componentRef.setInput('sendToConversation', send);
      fixture.detectChanges();

      const element: HTMLElement = fixture.nativeElement;
      const hero = element.querySelector('.sticker-hero img');
      expect(hero).not.toBeNull();
      expect(element.querySelector('.sticker-skeleton, .skeleton-line, .skeleton-label')).toBeNull();
      const other = {
        ...wireSticker,
        id: '105',
        media: { ...wireSticker.media, url: 'https://example.test/other.png' },
      };
      rpc.expect('stickers.getPack', { packId: '103' }).flush({ ...wirePack, stickers: [other] });
      const detail = await rpc.expectAsync('stickers.get', { stickerId: '101' });
      fixture.detectChanges();
      expect(element.querySelector('.sticker-hero img')).toBe(hero);
      const sendButton = element.querySelectorAll<HTMLIonButtonElement>('.sticker-hero-actions ion-button')[1];
      expect(sendButton.disabled).toBe(true);

      if (available) detail.flush({ ...wireSticker, pack: null });
      else detail.error(RpcErrorCode.NotFound);
      await fixture.whenStable();
      fixture.detectChanges();

      if (available) {
        expect(element.querySelector('.sticker-hero img')).toBe(hero);
        expect(sendButton.disabled).toBe(false);
        sendButton.click();
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sticker.id }));
      } else {
        expect(element.querySelector('.sticker-hero img')).toBeNull();
        expect(element.querySelector('.sticker-hero-media')?.textContent).toContain('贴纸加载失败');
        expect(sendButton.disabled).toBe(true);
        element.querySelector<HTMLButtonElement>('.sticker-grid .sticker-item')!.click();
        fixture.detectChanges();
        expect(sendButton.disabled).toBe(false);
        sendButton.click();
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: encodeId(other.id) }));
      }
    },
  );

  it.each([false, true])(
    'rechecks sticker membership after losing access to the pack (access restored: %s)',
    async (restored) => {
      const rpc = peer();
      const fixture = TestBed.createComponent(StickerPicker);
      fixture.componentRef.setInput('selectable', false);
      fixture.componentRef.setInput('stickerId', sticker.id);
      fixture.componentRef.setInput('initialPreview', { sticker, recordUsage: vi.fn() });
      fixture.detectChanges();
      const element: HTMLElement = fixture.nativeElement;
      const hero = element.querySelector('.sticker-hero img');
      rpc.expect('stickers.get', { stickerId: '101' }).flush({ ...wireSticker, pack: wireSummary(pack) });
      (await rpc.expectAsync('stickers.getPack', { packId: '103' })).error(RpcErrorCode.NotFound);

      const lookup = await rpc.expectAsync('stickers.get', { stickerId: '101' });
      fixture.detectChanges();
      expect(element.querySelector('.sticker-hero img')).toBe(hero);
      lookup.flush({ ...wireSticker, pack: restored ? wireSummary(pack) : null });
      if (restored) (await rpc.expectAsync('stickers.getPack', { packId: '103' })).flush(wirePack);
      await vi.waitFor(() => expect(fixture.componentInstance['busy']()).toBe(false), { interval: 1 });
      fixture.detectChanges();
      expect(element.querySelector('.sticker-hero img')).toBe(hero);
      expect(element.querySelector('app-load-error')).toBeNull();
      if (restored) {
        expect(fixture.componentInstance['pack']()?.id).toBe(pack.id);
        expect(element.querySelector('ion-title')?.textContent).toContain(pack.name);
      } else expect(element.querySelector('.sticker-pack-status')?.textContent).toContain('暂无可查看的贴纸包');
    },
  );

  it('shows sticker skeletons instead of a spinner while the library loads', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('embedded', true);
    fixture.detectChanges();
    const favorites = rpc.expect('stickers.listFavorites');
    rpc.expect('stickers.listSubscribedPacks').flush({ packs: [wireSummary(pack)] });
    rpc.expect('stickers.listOwnedPacks').flush({ packs: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.sticker-skeleton > .skeleton-block')).toHaveLength(12);
    expect(fixture.nativeElement.querySelector('ion-spinner')).toBeNull();
    favorites.flush({ stickers: [wireSticker] });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelectorAll('.sticker-skeleton')).toHaveLength(0);
    });
    expect(fixture.nativeElement.querySelector('.sticker-item img')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.sticker-item .sticker-media-skeleton')).not.toBeNull();
  });

  it('keeps cached favorites interactive without reloading when their tab is clicked', async () => {
    const { fixture, button, selected, rpc } = await render();
    const tab = fixture.nativeElement.querySelector('.pack-tab') as HTMLButtonElement;
    tab.click();
    fixture.detectChanges();
    expect(tab.disabled).toBe(false);
    expect(fixture.nativeElement.querySelector('.sticker-skeleton')).toBeNull();
    expect(fixture.nativeElement.querySelector('.sticker-item')).toBe(button);
    button.click();
    expect(selected).toHaveBeenCalledExactlyOnceWith(sticker);
    expect(modals.dismiss).not.toHaveBeenCalled();
    rpc.expectNone('stickers.listFavorites');
    rpc.expectNone('stickers.listSubscribedPacks');
    rpc.expectNone('stickers.listOwnedPacks');
  });

  it('sends edited captions from favorites without reloading or changing membership and order', async () => {
    const favorite = { ...sticker, isFavorited: true };
    const other = { ...favorite, id: encodeId('104') };
    const { fixture, rpc, button, selected } = await render(true, true, [favorite, other]);
    const edited = { ...sticker, emoji: '🍋', name: '柠檬' };
    TestBed.inject(StickerUpdates).changed.next({ ...pack, stickers: [edited] });
    fixture.detectChanges();
    expect(fixture.componentInstance['stickers']()).toEqual([{ ...edited, isFavorited: true }, other]);
    expect(fixture.nativeElement.querySelector('.sticker-item')).toBe(button);
    button.click();
    expect(selected).toHaveBeenCalledExactlyOnceWith({ ...edited, isFavorited: true });
    rpc.expectNone('stickers.listFavorites');
    rpc.expectNone('stickers.getPack');
  });

  it('does not restore cleared captions from an older favorites response', async () => {
    const rpc = peer();
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('embedded', true);
    fixture.detectChanges();
    const favorite = { ...sticker, name: '茶', isFavorited: true };
    const cleared = { ...favorite, emoji: '', name: '' };
    TestBed.inject(StickerUpdates).changed.next({ ...pack, stickers: [cleared] });
    replyLibrary(rpc, [favorite]);
    await vi.waitFor(() => expect(fixture.componentInstance['stickers']()).toEqual([cleared]));
    rpc.expectNone('stickers.listFavorites');
    rpc.expectNone('stickers.getPack');
  });

  it('shows the selected pack placeholder immediately and allows returning to favorites during loading', async () => {
    const { fixture, button, rpc } = await render(false);

    const tabs = fixture.nativeElement.querySelectorAll('.pack-tabs button');
    tabs[1].click();
    fixture.detectChanges();
    const request = rpc.expect('stickers.getPack', { packId: '103' });
    expect(fixture.componentInstance['activeId']()).toBe(pack.id);
    expect(tabs[1].classList.contains('selected')).toBe(true);
    expect(button.isConnected).toBe(false);
    expect(fixture.nativeElement.querySelector('.sticker-item')).toBeNull();
    expect(fixture.nativeElement.querySelector('.sticker-skeleton')).not.toBeNull();
    expect(tabs[0].disabled).toBe(false);
    tabs[0].click();
    fixture.detectChanges();
    expect(fixture.componentInstance['activeId']()).toBeUndefined();
    const favorite = fixture.nativeElement.querySelector('.sticker-item');
    expect(favorite).not.toBeNull();
    request.flush(wirePack);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance['activeId']()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.sticker-item')).toBe(favorite);
  });

  it.each([false, true])('sends while changing favorite status from %s', async (isFavorited) => {
    const item = { ...sticker, isFavorited };
    const { fixture, rpc, selected } = await render(true, true, [item]);
    const opening = fixture.componentInstance['openPack'](pack.id);
    rpc.expect('stickers.getPack').flush({ ...wirePack, stickers: [{ ...wireSticker, isFavorited }] });
    await opening;
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('.sticker-item') as HTMLButtonElement;
    const favorite = fixture.componentInstance['favorite'](item);
    const request = rpc.expect(isFavorited ? 'stickers.unfavorite' : 'stickers.favorite', { stickerId: '101' });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.sticker-skeleton')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-spinner')).toBeNull();
    expect(button.disabled).toBe(false);
    button.click();
    expect(selected).toHaveBeenCalledExactlyOnceWith({ ...item, isFavorited: !isFavorited });
    request.flush(null);
    await favorite;
    fixture.detectChanges();
    button.click();
    expect(selected).toHaveBeenLastCalledWith({ ...item, isFavorited: !isFavorited });
  });

  it('keeps favorite state in the pack itself when a later subscription updates its metadata', async () => {
    const { fixture, rpc } = await render(false);
    const picker = fixture.componentInstance;
    const opened = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack', { packId: '103' }).flush(wirePack);
    await opened;
    const favorite = picker['favorite'](sticker);
    rpc.expect('stickers.favorite', { stickerId: '101' }).flush(null);
    await favorite;
    expect(picker['pack']()?.stickers).toBe(picker['stickers']());
    expect(picker['stickers']()[0].isFavorited).toBe(true);
    const subscription = picker['subscribe']();
    rpc.expect('stickers.subscribeToPack', { packId: '103' }).flush(null);
    await subscription;
    expect(picker['pack']()?.isSubscribed).toBe(true);
    expect(picker['stickers']()[0].isFavorited).toBe(true);
  });

  it('sends while subscribing to a pack', async () => {
    const { fixture, rpc } = await render(false);
    fixture.componentRef.setInput('packId', pack.id);
    fixture.detectChanges();
    const opening = rpc.expect('stickers.getPack', { packId: '103' });
    opening.flush(wirePack);
    await vi.waitFor(() => expect(fixture.componentInstance['pack']()?.id).toBe(pack.id), { interval: 1 });
    expect(fixture.componentInstance['busy']()).toBe(false);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('.sticker-item') as HTMLButtonElement;
    const subscription = fixture.componentInstance['subscribe']();
    const request = rpc.expect('stickers.subscribeToPack', { packId: '103' });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.sticker-skeleton')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-spinner')).toBeNull();
    expect(button.disabled).toBe(false);
    button.click();
    expect(modals.dismiss).toHaveBeenCalledExactlyOnceWith(sticker, 'send');
    request.flush(null);
    await subscription;
  });

  it.each([true, false])('does not send in browse mode with embedded=%s, even during a request', async (embedded) => {
    const { fixture, rpc, button, selected } = await render(embedded, false);
    const favorite = fixture.componentInstance['favorite'](sticker);
    const request = rpc.expect('stickers.favorite', { stickerId: '101' });
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
    button.click();
    expect(selected).not.toHaveBeenCalled();
    expect(modals.dismiss).not.toHaveBeenCalled();
    request.flush(null);
    await favorite;
  });

  it('keeps a long press from sending and allows the next tap during a request', async () => {
    const { fixture, rpc, button, pointer, selected } = await render();
    const favorite = fixture.componentInstance['favorite'](sticker);
    const request = rpc.expect('stickers.favorite', { stickerId: '101' });
    vi.useFakeTimers();
    pointer('pointerdown');
    vi.advanceTimersByTime(400);
    pointer('pointerup');
    button.click();
    expect(fixture.componentInstance['menu']()?.sticker).toEqual(sticker);
    expect(selected).not.toHaveBeenCalled();
    fixture.componentInstance['menu'].set(undefined);
    pointer('pointerdown');
    pointer('pointerup');
    button.click();
    expect(selected).toHaveBeenCalledExactlyOnceWith(sticker);
    request.flush(null);
    await favorite;
  });

  it('restores a favorite immediately after a failed optimistic removal', async () => {
    const item = { ...sticker, isFavorited: true };
    const { fixture, rpc } = await render(true, true, [item]);
    const picker = fixture.componentInstance;
    const operation = picker['favorite'](item);
    expect(picker['stickers']()).toEqual([]);
    rpc.expect('stickers.unfavorite', { stickerId: '101' }).error(1503);
    await operation;
    expect(picker['stickers']()[0]).toEqual(item);
    expect(picker['favoriteFailed']()).toBe(true);
  });

  it('restores a pack subscription after a failed optimistic change', async () => {
    const { fixture, rpc } = await render(false);
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack', { packId: '103' }).flush(wirePack);
    await opening;
    const previous = picker['pack']()!;
    const operation = picker['subscribe']();
    expect(picker['pack']()?.isSubscribed).toBe(!previous.isSubscribed);
    rpc.expect('stickers.subscribeToPack', { packId: '103' }).error(1503);
    await operation;
    expect(picker['pack']()).toEqual(previous);
    expect(picker['error']()).toBe(true);
  });

  it('records pack usage only inside the auto-sort window while sending', async () => {
    preferences.autoSortPacksEnabled.mockReturnValue(true);
    const { fixture, rpc } = await render();
    const opening = fixture.componentInstance['openPack'](pack.id);
    rpc.expect('stickers.getPack', { packId: '103' }).flush(wirePack);
    await opening;
    fixture.componentInstance['send'](sticker);
    const item = { stickerPackId: pack.id, lastUsedOn: expect.any(Number) };
    expect(preferences.upsertPackOrderItem).toHaveBeenCalledWith(item);
    expect(preferences.syncPackOrder).toHaveBeenCalledWith([{ ...item, isAutoSort: true }]);
    preferences.upsertPackOrderItem.mockClear();
    preferences.syncPackOrder.mockClear();
    preferences.packOrder.mockReturnValue(
      Array.from({ length: 20 }, (_, index) => ({
        stickerPackId: encodeId(String(900 + index)),
        lastUsedOn: 1000 - index,
      })),
    );
    fixture.componentInstance['libraryPacks'].update((packs) => [
      ...Array.from({ length: 20 }, (_, index) => ({ ...pack, id: encodeId(String(900 + index)) })),
      ...packs,
    ]);
    fixture.componentInstance['send'](sticker);
    expect(preferences.upsertPackOrderItem).not.toHaveBeenCalled();
  });

  it('records favorite usage and re-sorts the favorites view', async () => {
    preferences.autoSortFavoritesEnabled.mockReturnValue(true);
    const other = { ...sticker, id: encodeId('104') };
    const { fixture, button, selected } = await render(true, true, [sticker, other]);
    preferences.favoriteStickerOrder.mockReturnValue([{ stickerId: other.id, lastUsedOn: Date.now() }]);
    button.click();
    expect(selected).toHaveBeenCalledExactlyOnceWith(sticker);
    expect(preferences.upsertFavoriteStickerOrderItem).toHaveBeenCalledWith({
      stickerId: sticker.id,
      lastUsedOn: expect.any(Number),
    });
    expect(fixture.componentInstance['stickers']().map((item) => item.id)).toEqual([other.id, sticker.id]);
  });
});
