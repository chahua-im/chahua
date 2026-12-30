import { provideHttpClient } from '@angular/common/http';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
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
import { PickerRecents } from '../emoji-picker/picker-preferences';
import { StickerUpdates } from '../sticker-updates';
import { StickerPicker } from './sticker-picker';
import { StickerSearch } from './sticker-search';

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
    await vi.waitFor(() => expect(fixture.componentInstance['libraryLoading']()).toBe(false), { interval: 1 });
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('.sticker-item') as HTMLButtonElement;
    expect(button).not.toBeNull();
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

  async function waitForDetail(fixture: ComponentFixture<StickerPicker>) {
    await vi.waitFor(() => expect(fixture.componentInstance['busy']()).toBe(false), { interval: 1 });
    fixture.detectChanges();
  }

  async function renderDetails(rpc = peer(), detail = wirePack) {
    const fixture = TestBed.createComponent(StickerPicker);
    fixture.componentRef.setInput('selectable', false);
    fixture.componentRef.setInput('stickerId', sticker.id);
    fixture.detectChanges();
    rpc.expect('stickers.get', { stickerId: '101' }).flush({ ...wireSticker, pack: wireSummary(pack) });
    (await rpc.expectAsync('stickers.getPack', { packId: '103' })).flush(detail);
    await waitForDetail(fixture);
    return { fixture, rpc };
  }

  function setupSearch() {
    const rpc = peer();
    const endRead = vi.fn();
    const interacted = vi.fn();
    const search = TestBed.runInInjectionContext(
      () => new StickerSearch(vi.fn(), () => new Map(), endRead, interacted),
    );
    TestBed.tick();
    return { rpc, search, endRead, interacted };
  }

  function waitForResults(search: StickerSearch) {
    return vi.waitFor(() => expect(search.loading()).toBe(false), { interval: 1 });
  }

  // The RPC continuation can update signals after Angular has already reported stability.
  async function waitForSearch(fixture: ComponentFixture<StickerPicker>) {
    await waitForResults(fixture.componentInstance['search']);
    fixture.detectChanges();
  }

  it('combines public shortcuts with local recents and shares the cache through expiry and refresh errors', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const recents = TestBed.inject(PickerRecents);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const [index, char] of ['🐟', '🎉', '🚗', '❤', '🍵', '🐶'].entries()) {
      clock.mockReturnValue(now - (5 - index) * 1000);
      recents.addRecent({ char, name: char, category: 'recent', keywords: [], hasSkinTone: false });
    }
    const open = () => {
      picker['openSearch']();
      fixture.detectChanges();
    };
    const items = () => picker['shortcutEmojis']();
    try {
      open();
      const first = rpc.expect('stickers.searchShortcuts', {});
      expect(items()).toEqual([]);
      expect(fixture.nativeElement.querySelectorAll('.search-shortcuts .skeleton-block')).toHaveLength(12);
      picker.closeSearch();
      open();
      rpc.expectNone('stickers.searchShortcuts');
      first.flush({
        emojis: ['😂', '🤣', '😆', '😡', '💀', '🤔', '🙄', '🎈', '🥺', '🐟', '🎉', '🚗', '❤️', '🍵'],
        maxAgeSeconds: 10,
      });
      await fixture.whenStable();
      expect(items()).toEqual(['🍵', '❤️', '🚗', '🎉', '😂', '😡', '💀', '🤔', '🙄', '🎈', '🥺', '🐟']);
      picker.closeSearch();
      clock.mockReturnValue(now + 9999);
      open();
      rpc.expectNone('stickers.searchShortcuts');
      recents.clearRecents();
      expect(items()[0]).toBe('😂');
      expect(items().length).toBe(12);
      picker.closeSearch();
      clock.mockReturnValue(now + 10001);
      open();
      const refresh = rpc.expect('stickers.searchShortcuts');
      expect(items()[0]).toBe('😂');
      refresh.error(RpcErrorCode.NotFound);
      await fixture.whenStable();
      expect(picker['shortcuts'].loading()).toBe(false);
      expect(items()[0]).toBe('😂');
      rpc.expectNone('stickers.search');
    } finally {
      clock.mockRestore();
    }
  });

  it('falls back to distinct whole emoji from favorites when public inventory is empty', async () => {
    const { fixture, rpc } = await render(true, true, [{ ...sticker, emoji: '🍵👩‍💻🍵' }]);
    const picker = fixture.componentInstance;
    picker['openSearch']();
    rpc.expect('stickers.searchShortcuts').flush({ emojis: [], maxAgeSeconds: 86400 });
    await fixture.whenStable();
    expect(picker['shortcuts'].loading()).toBe(false);
    expect(picker['shortcutEmojis']()).toEqual(['🍵', '👩‍💻']);
    rpc.expectNone('stickers.search');
  });

  it('falls back to favorites after the first public shortcut request fails', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    picker['openSearch']();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.search-shortcuts button')).toBeNull();
    rpc.expect('stickers.searchShortcuts').error(RpcErrorCode.Unavailable);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.search-shortcuts .skeleton-block')).toBeNull();
    expect(picker['shortcutEmojis']()).toEqual(['🍵']);
  });

  it('preserves a known empty result while refreshing the same search', async () => {
    const { fixture, rpc } = await render();
    const search = fixture.componentInstance['search'];
    search.submit('🍵');
    (await rpc.expectAsync('stickers.search')).flush({ stickers: [], hasMore: false });
    await waitForSearch(fixture);
    const root: HTMLElement = fixture.nativeElement;
    const empty = root.querySelector('.sticker-search .empty');
    expect(empty).not.toBeNull();
    search.submit();
    const refresh = await rpc.expectAsync('stickers.search');
    fixture.detectChanges();
    expect(root.querySelector('.sticker-search .sticker-skeleton')).toBeNull();
    expect(root.querySelector('.sticker-search .empty')).toBe(empty);
    refresh.flush({ stickers: [wireSticker], hasMore: false });
    await waitForSearch(fixture);
    expect(root.querySelector('.sticker-search .sticker-item')).not.toBeNull();
  });

  it('searches only the first page, sends a global result, and restores the library', async () => {
    const { fixture, rpc, selected, button } = await render();
    const root: HTMLElement = fixture.nativeElement;
    const picker = fixture.componentInstance;
    const library = root.querySelector<HTMLElement>('.sticker-library')!;
    library.scrollTop = 52;
    root.querySelector<HTMLButtonElement>('.search-trigger')!.click();
    fixture.detectChanges();
    rpc.expectNone('stickers.search');
    rpc.expect('stickers.searchShortcuts').flush({ emojis: ['😂'], maxAgeSeconds: 86400 });
    await vi.waitFor(() => expect(picker['shortcutEmojis']()).toEqual(['😂']), { interval: 1 });
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.search-shortcuts button')!.click();
    const first = await rpc.expectAsync('stickers.search', { q: '😂', emojis: [], limit: 40, offset: 0 });
    const result = { ...wireSticker, id: '105', packId: '106', emoji: '😂' };
    first.flush({ stickers: [result], hasMore: true });
    await waitForSearch(fixture);
    const tile = root.querySelector<HTMLButtonElement>('.sticker-search .sticker-item')!;
    expect(tile).not.toBeNull();
    tile.click();
    const decoded = { ...sticker, id: encodeId('105'), packId: encodeId('106'), emoji: '😂' };
    expect(selected).toHaveBeenCalledExactlyOnceWith(decoded);
    expect(picker.stickerPreview(decoded.id)?.sticker).toEqual(decoded);
    expect(picker['search'].recent()).toEqual(['😂']);
    root.querySelector('.sticker-search .sticker-library')!.dispatchEvent(new Event('scroll'));
    rpc.expectNone('stickers.search');
    picker['search'].change('');
    fixture.detectChanges();
    const recent = root.querySelector<HTMLButtonElement>('.recent-searches button')!;
    expect(recent.textContent).toContain('😂');
    recent.click();
    (await rpc.expectAsync('stickers.search', { q: '😂', emojis: [], limit: 40, offset: 0 })).flush({
      stickers: [result],
      hasMore: false,
    });
    await waitForSearch(fixture);
    picker['search'].clearRecent();
    expect(picker['search'].recent()).toEqual([]);
    root.querySelector<HTMLButtonElement>('.sticker-search app-modal-button button')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.sticker-search')).toBeNull();
    expect(root.querySelector('.sticker-item')).toBe(button);
    expect(library.scrollTop).toBe(52);
  });

  it('limits pasted emoji to 64 distinct whole terms, including after composition', async () => {
    const { fixture, rpc } = await render();
    const search = fixture.componentInstance['search'];
    search.change('');
    fixture.detectChanges();
    const input = fixture.nativeElement.querySelector('.sticker-search ion-searchbar');
    const faces = Array.from({ length: 62 }, (_, i) => String.fromCodePoint(0x1f600 + i)).join('');
    const accepted = faces + '😀❤❤️👩‍💻';
    input.value = accepted + '🧑‍🚀';
    input.dispatchEvent(new CustomEvent('ionInput', { detail: { value: input.value } }));
    expect(input.value).toBe(accepted);
    input.value = accepted + '🐈';
    input.dispatchEvent(new CompositionEvent('compositionend'));
    expect(input.value).toBe(accepted);
    expect(search.query()).toBe(accepted);
    rpc.expectNone('stickers.search');
    fixture.detectChanges();
    fixture.nativeElement.querySelector('.search-heading ion-button').click();
    (await rpc.expectAsync('stickers.search', { q: accepted, emojis: [], limit: 40, offset: 0 })).flush({
      stickers: [],
      hasMore: false,
    });
    await waitForSearch(fixture);
    expect(search.recent()).toEqual([accepted]);
    expect(search.error()).toBe(false);
  });

  it('keeps results on refresh errors and removes unrelated results when a new query fails', async () => {
    const { fixture, rpc } = await render();
    const search = fixture.componentInstance['search'];
    const root: HTMLElement = fixture.nativeElement;
    search.submit('🍵');
    (await rpc.expectAsync('stickers.search')).flush({ stickers: [wireSticker], hasMore: false });
    await waitForSearch(fixture);
    const tile = root.querySelector('.sticker-search .sticker-item')!;
    expect(tile).not.toBeNull();
    search.submit();
    (await rpc.expectAsync('stickers.search')).error(1503);
    await waitForSearch(fixture);
    expect(search.error()).toBe(true);
    expect(root.querySelector('.sticker-search .sticker-item')).toBe(tile);
    expect(root.querySelector<HTMLElement>('.sticker-search .sticker-grid')!.inert).toBe(false);
    search.submit('🐈');
    fixture.detectChanges();
    expect(root.querySelector<HTMLElement>('.sticker-search .sticker-grid')!.inert).toBe(true);
    (await rpc.expectAsync('stickers.search')).error(1503);
    await waitForSearch(fixture);
    expect(search.error()).toBe(true);
    expect(root.querySelector('.sticker-search .sticker-item')).toBeNull();
    expect(search.recent()).toEqual(['🍵']);
    search.submit();
    (await rpc.expectAsync('stickers.search', { q: '🐈', emojis: [], limit: 40, offset: 0 })).flush({
      stickers: [],
      hasMore: false,
    });
    await waitForSearch(fixture);
    expect(search.recent()).toEqual(['🐈', '🍵']);
    expect(search.error()).toBe(false);
  });

  function openPreview(preview: ReturnType<StickerPicker['stickerPreview']>) {
    const detail = TestBed.createComponent(StickerPicker);
    detail.componentRef.setInput('selectable', false);
    detail.componentRef.setInput('stickerId', sticker.id);
    detail.componentRef.setInput('initialPreview', preview);
    detail.detectChanges();
    expect(detail.componentInstance['chosen']()?.id).toBe(sticker.id);
    return detail.componentInstance;
  }

  it.each(['available', 'favorite only'])('opens a preview from a search result (%s)', async (state) => {
    const { fixture, rpc } = await render();
    const source = fixture.componentInstance;
    source['search'].submit('🍵');
    const hit =
      state === 'favorite only'
        ? { ...wireSticker, isFavorited: true, packId: null }
        : { ...wireSticker, packId: '103' };
    (await rpc.expectAsync('stickers.search')).flush({ stickers: [hit], hasMore: false });
    await waitForSearch(fixture);
    const picker = openPreview(source.stickerPreview(sticker.id));
    if (state === 'available') rpc.expect('stickers.getPack', { packId: '103' }).flush(wirePack);
    else rpc.expect('stickers.get', { stickerId: '101' }).flush({ ...wireSticker, pack: null });
    await vi.waitFor(() => expect(picker['loadingPack']()).toBe(false), { interval: 1 });
    expect(picker['pack']()?.id).toBe(state === 'available' ? pack.id : undefined);
    expect(picker['chosen']()?.id).toBe(sticker.id);
    expect(picker['error']()).toBe(false);
  });

  it.each(['unavailable', 'removed'])('rechecks stale search result membership (%s)', async (state) => {
    const rpc = peer();
    const picker = openPreview({ sticker, sourcePackId: pack.id, recordUsage: vi.fn() });
    rpc.expectNone('stickers.get');
    const request = rpc.expect('stickers.getPack', { packId: '103' });
    if (state === 'unavailable') request.error(RpcErrorCode.NotFound);
    else request.flush({ ...wirePack, stickers: [], stickerCount: 0 });
    (await rpc.expectAsync('stickers.get', { stickerId: '101' })).flush({ ...wireSticker, pack: null });
    await vi.waitFor(() => expect(picker['loadingPack']()).toBe(false), { interval: 1 });
    expect(picker['pack']()).toBeUndefined();
    expect(picker['chosen']()?.id).toBe(sticker.id);
    expect(picker['error']()).toBe(false);
  });

  it('waits for Enter, ignores composition and repeats, expands keywords and discards delayed replies', async () => {
    const { fixture, rpc } = await render();
    const search = fixture.componentInstance['search'];
    search.change('');
    fixture.detectChanges();
    const input = fixture.nativeElement.querySelector('.sticker-search ion-searchbar');
    const event = new InputEvent('input', { isComposing: true });
    input.dispatchEvent(new CustomEvent('ionInput', { detail: { value: 'xiao', event } }));
    expect(search.query()).toBe('');
    input.dispatchEvent(new CustomEvent('ionInput', { detail: { value: '笑' } }));
    input.value = '笑哭';
    input.dispatchEvent(new CompositionEvent('compositionend'));
    rpc.expectNone('stickers.search');
    const enter = (init: KeyboardEventInit = {}) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init }));
    enter({ isComposing: true });
    enter({ repeat: true });
    expect(search.loading()).toBe(false);
    enter();
    const delayed = await rpc.expectAsync('stickers.search', { q: '笑哭', emojis: ['😂'], limit: 40, offset: 0 });
    enter();
    search.change('笑哭猫');
    expect(search.canSubmit()).toBe(true);
    search.change(' 笑哭 ');
    expect(search.canSubmit()).toBe(false);
    enter();
    search.submit('😭');
    (await rpc.expectAsync('stickers.search')).flush({ stickers: [wireSticker], hasMore: false });
    await waitForSearch(fixture);
    expect(search.results()).toEqual([sticker]);
    delayed.flush({ stickers: [], hasMore: false });
    await Promise.resolve();
    expect(search.results()).toEqual([sticker]);
    expect(search.recent()).toEqual(['😭']);
    search.change('  ');
    expect(search.results()).toBeUndefined();
    rpc.expectNone('stickers.search');
  });

  it('keeps drafts local across pack updates and only enables results after submission', async () => {
    const { fixture, rpc } = await render();
    const search = fixture.componentInstance['search'];
    const root: HTMLElement = fixture.nativeElement;
    search.change('');
    fixture.detectChanges();
    const button = root.querySelector<HTMLIonButtonElement>('.search-heading ion-button')!;
    expect(button.disabled).toBe(true);
    search.change('🍵');
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
    expect(root.querySelector('.sticker-search .empty')).toBeNull();
    expect(root.querySelector('.sticker-search .sticker-skeleton')).toBeNull();
    vi.useFakeTimers();
    search.refresh();
    await vi.advanceTimersByTimeAsync(1000);
    rpc.expectNone('stickers.search');
    vi.useRealTimers();
    button.click();
    const request = await rpc.expectAsync('stickers.search');
    fixture.detectChanges();
    expect(button.disabled).toBe(true);
    request.flush({ stickers: [wireSticker], hasMore: false });
    await waitForSearch(fixture);
    const tile = root.querySelector('.sticker-search .sticker-item');
    expect(tile).not.toBeNull();
    vi.useFakeTimers();
    search.refresh();
    search.change('🍋');
    search.refresh();
    await vi.advanceTimersByTimeAsync(1000);
    rpc.expectNone('stickers.search');
    vi.useRealTimers();
    fixture.detectChanges();
    expect(root.querySelector('.sticker-search .sticker-item')).toBe(tile);
    const grid = root.querySelector<HTMLElement>('.sticker-search .sticker-grid')!;
    expect(grid.inert).toBe(true);
    button.click();
    (await rpc.expectAsync('stickers.search', { q: '🍋', emojis: [], limit: 40, offset: 0 })).flush({
      stickers: [],
      hasMore: false,
    });
    await waitForSearch(fixture);
    expect(grid.inert).toBe(false);
    expect(grid.querySelector('.empty')).not.toBeNull();
    search.change('  ');
    fixture.detectChanges();
    expect(button.disabled).toBe(true);
    expect(root.querySelector('.search-shortcuts')).not.toBeNull();
    expect(root.querySelector('.recent-searches')).not.toBeNull();
  });

  it('reuses pending requests across clearing and switching terms, but never after closing', async () => {
    const { rpc, search } = setupSearch();
    search.submit('🍵');
    const tea = await rpc.expectAsync('stickers.search');
    search.change('');
    search.submit('🍵');
    search.submit('🍋');
    const lemon = await rpc.expectAsync('stickers.search', { q: '🍋', emojis: [], limit: 40, offset: 0 });
    search.submit('🍵');
    await Promise.resolve();
    rpc.expectNone('stickers.search');
    tea.flush({ stickers: [wireSticker], hasMore: false });
    await waitForResults(search);
    expect(search.results()).toEqual([sticker]);
    search.change(undefined);
    search.submit('🍋');
    const reopened = await rpc.expectAsync('stickers.search');
    lemon.flush({ stickers: [wireSticker], hasMore: false });
    await Promise.resolve();
    expect(search.results()).toBeUndefined();
    reopened.flush({ stickers: [], hasMore: false });
    await waitForResults(search);
    expect(search.results()).toEqual([]);
  });

  it('counts only the user submission when results refresh during and after a search', async () => {
    const { rpc, search, interacted } = setupSearch();
    const empty = { stickers: [], hasMore: false };
    search.submit('🍵');
    const first = await rpc.expectAsync('stickers.search');
    search.refresh();
    first.flush(empty);
    (await rpc.expectAsync('stickers.search')).flush(empty);
    await waitForResults(search);
    vi.useFakeTimers();
    search.refresh();
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    rpc.expect('stickers.search').flush(empty);
    await waitForResults(search);
    expect(interacted).toHaveBeenCalledOnce();
  });

  it('does not apply a pending result or its refresh to an unsubmitted draft', async () => {
    const { rpc, search, endRead } = setupSearch();
    search.submit('🍵');
    const pending = await rpc.expectAsync('stickers.search');
    search.refresh();
    search.change('🐈');
    pending.flush({ stickers: [wireSticker], hasMore: false });
    await vi.waitFor(() => expect(endRead).toHaveBeenCalledOnce(), { interval: 1 });
    expect(search.loading()).toBe(false);
    expect(search.results()).toBeUndefined();
    expect(search.recent()).toEqual([]);
    rpc.expectNone('stickers.search');
  });

  it('retains the grid while refreshing, reconciles favorites, and invalidates private results', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const search = picker['search'];
    search.submit('🙄');
    const results = { stickers: [{ ...wireSticker, packId: '103' }], hasMore: false };
    (await rpc.expectAsync('stickers.search')).flush(results);
    await waitForSearch(fixture);
    expect(search.results()).toHaveLength(1);
    const tile = fixture.nativeElement.querySelector('.sticker-search .sticker-item');
    expect(tile).not.toBeNull();
    search.submit();
    const late = await rpc.expectAsync('stickers.search');
    TestBed.inject(StickerUpdates).favoriteChanged.next({ ...sticker, isFavorited: true });
    late.flush(results);
    await waitForSearch(fixture);
    expect(fixture.nativeElement.querySelector('.sticker-search .sticker-item')).toBe(tile);
    expect(search.results()?.[0].isFavorited).toBe(true);
    TestBed.inject(StickerUpdates).favoriteChanged.next(sticker);
    search.submit();
    const stale = await rpc.expectAsync('stickers.search');
    rpc.notify('events.stickerPackChanged', { ...wireChange, visibility: 'private', contentChanged: false });
    expect(search.results()).toEqual([]);
    stale.flush(results);
    (await rpc.expectAsync('stickers.search')).flush({ stickers: [], hasMore: false });
    await waitForSearch(fixture);
    expect(search.results()).toEqual([]);
  });

  it('skips pack renames and empty pack creation, including the automatic subscription', async () => {
    const { fixture, rpc } = await render();
    const search = fixture.componentInstance['search'];
    const updates = TestBed.inject(StickerUpdates);
    search.submit('🍵');
    (await rpc.expectAsync('stickers.search')).flush({ stickers: [wireSticker], hasMore: false });
    await waitForSearch(fixture);
    vi.useFakeTimers();
    updates.changed.next({ ...pack, name: 'Renamed' });
    rpc.notify('events.stickerPackChanged', { ...wireChange, name: 'Renamed', contentChanged: false });
    const created = { ...pack, id: encodeId('104'), stickers: [], stickerCount: 0, isSubscribed: true };
    updates.changed.next(created);
    updates.subscribed.next(created);
    await vi.advanceTimersByTimeAsync(250);
    expect(search.loading()).toBe(false);
    rpc.expectNone('stickers.search');
    updates.captionEdited.next({ ...pack, stickers: [{ ...sticker, emoji: '🍋' }] });
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    rpc.expect('stickers.search').flush({ stickers: [], hasMore: false });
    await waitForSearch(fixture);
    expect(search.results()).toEqual([]);
  });

  it.each(['success', 'error'])('merges updates during a slow search into one follow-up after %s', async (outcome) => {
    const { fixture, rpc } = await render();
    const search = fixture.componentInstance['search'];
    const updates = TestBed.inject(StickerUpdates);
    search.submit('🍵');
    const pending = await rpc.expectAsync('stickers.search');
    vi.useFakeTimers();
    for (let i = 0; i < 4; i++) {
      updates.captionEdited.next(pack);
      await vi.advanceTimersByTimeAsync(360);
      rpc.expectNone('stickers.search');
    }
    vi.useRealTimers();
    if (outcome === 'success') pending.flush({ stickers: [wireSticker], hasMore: false });
    else pending.error(1503);
    const followUp = await rpc.expectAsync('stickers.search', { q: '🍵', emojis: [], limit: 40, offset: 0 });
    expect(search.results()).toBeUndefined();
    expect(search.loading()).toBe(true);
    expect(search.error()).toBe(false);
    followUp.flush({ stickers: [], hasMore: false });
    await waitForSearch(fixture);
    expect(search.results()).toEqual([]);
    rpc.expectNone('stickers.search');
  });

  it('lets a new query bypass an invalidated request and drops the old refresh', async () => {
    const { rpc, search } = setupSearch();
    search.submit('🍵');
    const old = await rpc.expectAsync('stickers.search');
    search.refresh();
    search.submit('🍋');
    const latest = await rpc.expectAsync('stickers.search', { q: '🍋', emojis: [], limit: 40, offset: 0 });
    old.flush({ stickers: [wireSticker], hasMore: false });
    latest.flush({ stickers: [], hasMore: false });
    await waitForResults(search);
    expect(search.recent()).toEqual(['🍋']);
    expect(search.results()).toEqual([]);
    rpc.expectNone('stickers.search');
  });

  it('coalesces pack changes and ignores a late response after closing search', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const search = picker['search'];
    search.submit('😂');
    (await rpc.expectAsync('stickers.search')).flush({ stickers: [], hasMore: false });
    await waitForSearch(fixture);
    const updates = TestBed.inject(StickerUpdates);
    vi.useFakeTimers();
    updates.captionEdited.next(pack);
    await vi.advanceTimersByTimeAsync(200);
    updates.added.next({ pack, sticker });
    await vi.advanceTimersByTimeAsync(249);
    rpc.expectNone('stickers.search');
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    const pending = rpc.expect('stickers.search');
    updates.captionEdited.next(pack);
    expect(picker.closeSearch()).toBe(true);
    pending.flush({ stickers: [wireSticker], hasMore: false });
    await Promise.resolve();
    expect(search.results()).toBeUndefined();
    expect(search.open()).toBe(false);
    expect(picker.closeSearch()).toBe(false);
  });

  it('retries a failed query and clears search on account changes', async () => {
    const { rpc, search } = setupSearch();
    search.submit('😭');
    (await rpc.expectAsync('stickers.search')).error(1503);
    await waitForResults(search);
    expect(search.error()).toBe(true);
    search.submit();
    const reply = await rpc.expectAsync('stickers.search');
    TestBed.inject(SessionStore).user.set({ ...TestBed.inject(SessionStore).user()!, uid: 222 });
    TestBed.tick();
    reply.flush({ stickers: [wireSticker], hasMore: false });
    await Promise.resolve();
    expect(search.open()).toBe(false);
    expect(search.results()).toBeUndefined();
    expect(search.recent()).toEqual([]);
  });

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
    await vi.waitFor(() => expect(packs()).toContain(encodeId(packId)), { interval: 1 });
    rpc.notify('events.stickerPackOrderUpdated', { order: [], subscription: { packId, isSubscribed: false } });
    expect(packs()).toEqual([pack.id]);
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
    expect(detail.componentInstance['pack']()?.isSubscribed).toBe(true);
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
    expect(picker['pack']()?.name).toBe('Third');
    rpc.expectNone('stickers.getPack');
    if (result === 'success') first.flush({ ...wirePack, stickers: [] });
    else first.error(1503);
    const followUp = await rpc.expectAsync('stickers.getPack');
    expect(picker['stickers']()).toEqual([sticker]);
    followUp.flush({ ...wirePack, name: 'Third', stickers: [{ ...wireSticker, name: '茶' }] });
    await vi.waitFor(() => expect(picker['stickers']()[0].name).toBe('茶'), { interval: 1 });
    rpc.expectNone('stickers.getPack');
  });

  it('updates an open public detail without replacing the selected sticker', async () => {
    const { fixture, rpc } = await renderDetails();
    const picker = fixture.componentInstance;
    for (const isSubscribed of [true, false]) {
      rpc.notify('events.stickerPackOrderUpdated', { order: [], subscription: { packId: '103', isSubscribed } });
      expect(picker['pack']()?.isSubscribed).toBe(isSubscribed);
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
      expect(picker['packInfo']()?.isSubscribed).toBe(false);
      tiles.error(1503);
      await waitForDetail(fixture);
      const button = fixture.nativeElement.querySelector('ion-footer ion-button');
      expect(button.textContent.trim()).toBe('订阅贴纸包');
      expect(button.disabled).toBe(true);
      rpc.expectNone('stickers.getPack');
    },
  );

  it('refreshes only the preview during search and catches up the covered library once on return', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack').flush(wirePack);
    await opening;
    picker['search'].change('');
    rpc.notify('events.stickerPackChanged', wireChange);
    rpc.notify('events.stickerPackChanged', { ...wireChange, name: 'Updated' });
    expect(picker['pack']()?.name).toBe('Updated');
    rpc.expectNone('stickers.getPack');
    const preview = await renderDetails(rpc);
    rpc.notify('events.stickerPackChanged', wireChange);
    const changed = { ...wirePack, stickers: [{ ...wireSticker, emoji: '🍋' }] };
    rpc.expect('stickers.getPack').flush(changed);
    await vi.waitFor(() => expect(preview.fixture.componentInstance['stickers']()[0].emoji).toBe('🍋'), {
      interval: 1,
    });
    rpc.expectNone('stickers.getPack');
    preview.fixture.destroy();
    picker.closeSearch();
    expect(picker['stickers']()).toEqual([sticker]);
    rpc.expect('stickers.getPack').flush(changed);
    await vi.waitFor(() => expect(picker['stickers']()[0].emoji).toBe('🍋'), { interval: 1 });
    rpc.expectNone('stickers.getPack');
  });

  it('ignores a stale in-flight library response under search and restores the selected pack without an error', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    const stale = rpc.expect('stickers.getPack');
    picker['search'].change('');
    rpc.notify('events.stickerPackChanged', wireChange);
    stale.flush(wirePack);
    await opening;
    expect(picker['stickers']()).toEqual([]);
    rpc.expectNone('stickers.getPack');
    picker.closeSearch();
    rpc.expect('stickers.getPack').flush({ ...wirePack, stickers: [{ ...wireSticker, emoji: '🍋' }] });
    await vi.waitFor(() => expect(picker['stickers']()[0].emoji).toBe('🍋'), { interval: 1 });
    expect(picker['error']()).toBe(false);
  });

  it.each(['private', 'removed'])('drops a deferred refresh when the pack becomes %s', async (state) => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const opening = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack').flush(wirePack);
    await opening;
    picker['search'].change('');
    rpc.notify('events.stickerPackChanged', wireChange);
    if (state === 'private')
      rpc.notify('events.stickerPackChanged', { ...wireChange, visibility: 'private', contentChanged: false });
    else TestBed.inject(StickerUpdates).removed.next({ id: pack.id, deleted: true });
    expect(picker['contents']().get(pack.id)?.stickers ?? []).toEqual([]);
    picker.closeSearch();
    rpc.expectNone('stickers.getPack');
  });

  it('updates inactive covers and defers invalidated tiles until the next visit', async () => {
    const { fixture, rpc } = await render();
    const picker = fixture.componentInstance;
    const change = { ...wireChange, name: '新版', previewStickers: [wireSticker] };
    rpc.notify('events.stickerPackChanged', change);
    expect(picker['packs']()[0].previewSticker?.id).toBe(sticker.id);
    rpc.expectNone('stickers.getPack');
    const opening = picker['openPack'](pack.id);
    rpc.expect('stickers.getPack').flush(wirePack);
    await opening;
    picker['selectFavorites']();
    picker['hasTouchInput'].set(true);
    fixture.detectChanges();
    rpc.notify('events.stickerPackChanged', change);
    expect(picker['packs']()[0].name).toBe('新版');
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
    expect(picker['packs']()[0].name).toBe('Second');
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
    expect(picker['packs']()[0].name).toBe('Updated');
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
    expect(picker['pack']()?.visibility).toBe(StickerPackVisibility.private);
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
    expect(fixture.componentInstance['pack']()?.deletedAt).toBe(sticker.createdAt);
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
    await vi.waitFor(() => expect(picker['stickers']()).toHaveLength(2), { interval: 1 });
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
    expect(picker['stickers']()).toEqual([]);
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

  it('previews the selected sticker, updates favorites and subscriptions, and sends only on confirmation', async () => {
    const rpc = peer();
    const described = { ...wireSticker, name: '喝茶时间' };
    const other = {
      ...wireSticker,
      id: '104',
      isFavorited: true,
      emoji: '😼',
      name: '偷乐',
      media: { ...wireSticker.media, url: 'https://example.test/other.png' },
    };
    const { fixture } = await renderDetails(rpc, { ...wirePack, stickers: [other, described], stickerCount: 2 });
    const send = vi.fn().mockReturnValue(true);
    fixture.componentRef.setInput('sendToConversation', send);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-title').textContent).toContain('Tea');
    expect(fixture.nativeElement.querySelector('.subtitle').textContent).toContain('2 张贴纸');
    rpc.expectNone('stickers.listFavorites');
    const items = fixture.nativeElement.querySelectorAll('.sticker-item');
    expect(items).toHaveLength(2);
    expect(items[1].classList.contains('selected')).toBe(true);
    expect(fixture.nativeElement.querySelector('.sticker-hero img').src).toBe(sticker.media.url);
    const caption = fixture.nativeElement.querySelector('.sticker-hero-caption');
    expect(caption.textContent).toContain(sticker.emoji);
    expect(caption.querySelector('.sticker-hero-description').textContent).toBe('喝茶时间');
    items[0].click();
    fixture.detectChanges();
    expect(items[0].classList.contains('selected')).toBe(true);
    expect(fixture.nativeElement.querySelector('.sticker-hero img').src).toBe(other.media.url);
    expect(caption.textContent).toContain(other.emoji);
    expect(caption.querySelector('.sticker-hero-description').textContent).toBe('偷乐');
    expect(send).not.toHaveBeenCalled();
    expect(modals.dismiss).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('.pack-bar')).toBeNull();
    const [favorite, sendButton] = fixture.nativeElement.querySelectorAll('.sticker-hero-actions ion-button');
    expect(favorite.fill).toBe('outline');
    expect(sendButton.fill).toBe('solid');
    expect(favorite.textContent).toContain('取消收藏');
    expect(favorite.color).toBe('danger');
    favorite.click();
    rpc.expect('stickers.unfavorite', { stickerId: '104' }).flush(null);
    await fixture.whenStable();
    expect(favorite.textContent.trim()).toBe('收藏');
    expect(favorite.color).toBe('primary');
    favorite.click();
    rpc.expect('stickers.favorite', { stickerId: '104' }).flush(null);
    await fixture.whenStable();
    const footerButtons = fixture.nativeElement.querySelectorAll('ion-footer ion-button');
    expect(footerButtons).toHaveLength(1);
    const [subscribe] = footerButtons;
    subscribe.click();
    rpc.expect('stickers.subscribeToPack', { packId: '103' }).flush(null);
    await fixture.whenStable();
    expect(subscribe.textContent).toContain('取消订阅');
    expect(subscribe.color).toBe('danger');
    expect(fixture.componentInstance['chosen']()?.isFavorited).toBe(true);
    subscribe.click();
    rpc.expect('stickers.unsubscribeFromPack', { packId: '103' }).flush(null);
    await fixture.whenStable();
    expect(subscribe.textContent).toContain('订阅贴纸包');
    expect(subscribe.color).toBe('primary');

    const close = vi.spyOn(TestBed.inject(PanelNavigation), 'close').mockResolvedValue(true);
    sendButton.click();
    sendButton.click();
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: encodeId(other.id) }));
    expect(close).toHaveBeenCalledOnce();
    close.mockRestore();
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
    await waitForDetail(fixture);
    expect(subscribe.disabled).toBe(false);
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
    await waitForDetail(fixture);
    const retry = element.querySelector<HTMLElement>('.sticker-grid app-load-error ion-button')!;
    expect(retry).not.toBeNull();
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
    const caption = fixture.nativeElement.querySelector('.sticker-hero-caption');
    expect(caption.textContent.trim()).toBe(sticker.emoji);
    expect(caption.querySelector('.sticker-hero-description')).toBeNull();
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
      await waitForDetail(fixture);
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
    await vi.waitFor(() => expect(fixture.componentInstance['libraryLoading']()).toBe(false), { interval: 1 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.sticker-skeleton')).toHaveLength(0);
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
    TestBed.inject(StickerUpdates).captionEdited.next({ ...pack, stickers: [edited] });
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
    TestBed.inject(StickerUpdates).captionEdited.next({ ...pack, stickers: [cleared] });
    replyLibrary(rpc, [favorite]);
    await vi.waitFor(() => expect(fixture.componentInstance['stickers']()).toEqual([cleared]), { interval: 1 });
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
