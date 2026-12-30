import { reducedMotion } from '../../navigation/panel-animation';
import { StickerPackVisibility } from '../../../generated/models';
import { FocusSearch } from '../../ui/focus-search';
import { ModalButton } from '../../ui/modal-button';
import { LoadError } from '../../ui/load-error/load-error';
import { NgTemplateOutlet } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  afterNextRender,
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import {
  AlertController,
  IonButton,
  IonButtons,
  IonCol,
  IonContent,
  IonFooter,
  IonGrid,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonPopover,
  IonProgressBar,
  IonSearchbar,
  IonRow,
  IonTitle,
  IonToolbar,
  IonToast,
  ModalController,
} from '@ionic/angular';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { addOutline, cubeOutline, heart, searchOutline, settingsOutline } from 'ionicons/icons';
import { filter, firstValueFrom, merge, Subject, takeUntil } from 'rxjs';
import { CHAHUA_BASE_URL } from '../../../generated/endpoints/chahua.base-url';
import { RpcApi } from '../../../generated/rpc-api';
import type {
  SnowflakeID,
  StickerPackDetailResponse,
  StickerPackSummary,
  StickerPackChangedPayload,
  StickerSummary,
} from '../../../generated/models';
import { decodeId } from '../../api/snowflake-id';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { SessionStore } from '../../session/session-store';
import {
  AUTO_SORT_LIMIT,
  sortFavoriteStickersByPreference,
  sortStickerPacksByPreference,
  StickerPreferences,
} from '../../settings/sticker-preferences';
import { StickerEditor, type StickerEditorValue } from '../../settings/sticker-editor/sticker-editor';
import { StickerSearch } from './sticker-search';
import { StickerShortcuts } from './sticker-shortcuts';
import { StickerLibraryScroll } from './sticker-library-scroll';
import { StickerMedia } from '../sticker-media';
import { StickerPackNotice } from '../sticker-pack-notice';
import {
  confirmUnsubscribe,
  isDeletedPublicPack,
  isUnavailable,
  packNotice,
  applyPackChange,
  appendSticker,
  removePackSticker,
  withFavoriteFlags,
  StickerUpdates,
} from '../sticker-updates';
import { detectFileMimeType, isHeicLikeMedia, withDetectedMimeType } from '../media-processing/file-type';

const SWIPE_PREFETCH_MAX_AGE_MS = 5_000;

enum PackLookup {
  Loading,
  Ready,
  Failed,
}

enum PackReadResult {
  Ready,
  Failed,
  Unavailable,
}

interface StickerGroup {
  id?: SnowflakeID;
  name?: string;
  ownerUid?: number;
  content?: StickerContent;
  placeholderRows?: number;
  fetching?: boolean;
  uploadError: boolean;
  loading: boolean;
  error: boolean;
  preview?: -1 | 1;
}

type StickerContent = StickerPackDetailResponse | { stickers: StickerSummary[] };

function applyCaptions(content: StickerContent, edits: ReadonlyMap<SnowflakeID, StickerSummary>): StickerContent {
  if (!edits.size) return content;
  const stickers = content.stickers.map((item) => {
    const edit = edits.get(item.id);
    return edit ? { ...item, name: edit.name, emoji: edit.emoji } : item;
  });
  return { ...content, stickers };
}

interface StickerPreview {
  sticker: StickerSummary;
  pack?: StickerPackDetailResponse;
  sourcePackId?: SnowflakeID;
  recordUsage: (sticker: StickerSummary) => void;
}

interface PackRead {
  result: Promise<PackReadResult>;
  isSubscribed?: boolean;
}

interface PackTab {
  id?: SnowflakeID;
}
interface PackSwipe {
  id: number;
  x: number;
  y: number;
  width: number;
  horizontal: boolean;
  lastX: number;
  lastTime: number;
  velocity: number;
}

@Component({
  selector: 'app-sticker-picker',
  templateUrl: './sticker-picker.html',
  styleUrl: './sticker-picker.scss',
  imports: [
    FocusSearch,
    ModalButton,
    LoadError,
    RouterLink,
    ContentScrollbars,
    StickerEditor,
    StickerMedia,
    StickerPackNotice,
    IonIcon,
    IonPopover,
    IonProgressBar,
    IonSearchbar,
    TranslocoPipe,
    NgTemplateOutlet,
    IonHeader,
    IonFooter,
    IonGrid,
    IonRow,
    IonCol,
    IonToolbar,
    IonToast,
    IonTitle,
    IonButtons,
    IonButton,
    IonContent,
    IonList,
    IonItem,
    IonLabel,
  ],
  host: { '[class.ion-page]': '!embedded()', '[class.embedded]': 'embedded()' },
})
export class StickerPicker {
  readonly selectable = input(true);
  readonly embedded = input(false);
  readonly grouped = input(false);
  readonly sendToConversation = input<(sticker: StickerSummary) => boolean>();
  readonly selected = output<StickerSummary>();
  readonly interacted = output<void>();
  protected readonly icons = { heart, cubeOutline, addOutline, searchOutline, settingsOutline };
  protected readonly decodeId = decodeId;
  protected readonly session = inject(SessionStore);
  private readonly preferences = inject(StickerPreferences);
  private readonly alerts = inject(AlertController);
  private readonly transloco = inject(TranslocoService);
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(CHAHUA_BASE_URL);
  protected readonly menu = signal<{ sticker: StickerSummary; packId?: SnowflakeID; event: Event } | undefined>(
    undefined,
  );
  private hold?: { timer: ReturnType<typeof setTimeout>; x: number; y: number };
  private swipe?: PackSwipe;
  private swipeFrame?: number;
  private swipeOffset = 0;
  private swipeAnimation?: Animation;
  protected readonly previewTileCount = signal(0);
  protected readonly swipeable = computed(() => this.embedded() && !this.grouped() && this.selectable());
  private readonly hasTouchInput = signal(navigator.maxTouchPoints > 0);
  private readonly injector = inject(Injector);
  private longPressed = false;
  readonly packId = input<SnowflakeID>();
  readonly stickerId = input<SnowflakeID>();
  readonly initialPreview = input<StickerPreview>();
  protected readonly PackLookup = PackLookup;
  protected readonly packLookup = linkedSignal({
    source: this.stickerId,
    computation: (): PackLookup => PackLookup.Loading,
  });
  protected readonly modals = inject(ModalController);
  protected readonly panels = inject(PanelNavigation);
  private readonly router = inject(Router);
  private readonly api = inject(RpcApi);
  private readonly updates = inject(StickerUpdates);
  private readonly libraryPacks = signal<StickerPackSummary[]>([]);
  protected readonly packs = computed(() =>
    this.selectable()
      ? sortStickerPacksByPreference(this.libraryPacks(), this.preferences.packOrder())
      : this.libraryPacks(),
  );
  private readonly destroyRef = inject(DestroyRef);
  private readonly contents = signal(new Map<SnowflakeID | undefined, StickerContent>());
  protected readonly activeId = signal<SnowflakeID | undefined>(undefined);
  private readonly content = computed<StickerContent>(() => this.contents().get(this.activeId()) ?? { stickers: [] });
  private readonly groupLoading = signal(new Set<SnowflakeID>());
  private readonly groupErrors = signal(new Set<SnowflakeID>());
  private readonly uploadErrors = signal(new Set<SnowflakeID>());
  private readonly invalidatedReads = new Subject<SnowflakeID>();
  private readonly packRequests = new Map<SnowflakeID, PackRead>();
  private readonly deferredGroups = new Map<SnowflakeID, 'cached' | 'refresh'>();
  private readonly swipePrefetchExpiresAt = new Map<SnowflakeID, number>();
  private readonly libraryReads = new Set<Map<SnowflakeID, StickerPackSummary>>();
  private libraryVersion = 0;
  private librarySuspended = false;
  private refreshOnResume = false;
  private selectionVersion = 0;
  private stickerReadSubscriptions?: Map<SnowflakeID, boolean>;
  private favoritesLoaded = false;
  private readonly libraryLoading = signal(false);
  private readonly libraryScroll = viewChild<ElementRef<HTMLElement>>('libraryScroll');
  private readonly packTrack = viewChild<ElementRef<HTMLElement>>('packTrack');
  private readonly groupElements = viewChildren<ElementRef<HTMLElement>>('groupSection');
  private readonly packTabViewport = viewChild<ElementRef<HTMLElement>>('packTabViewport');
  protected readonly packTabWidth = signal<number | undefined>(undefined);
  private readonly packTabs = viewChildren<ElementRef<HTMLElement>>('packTab');
  // Updating a cover must not restart swipe prefetch for the same tabs.
  private readonly tabIds = computed(
    () => {
      const ids = this.packs().map((pack) => pack.id);
      return this.selectable() ? [undefined, ...ids] : ids;
    },
    { equal: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) },
  );
  private readonly adjacentTabs = computed(() => {
    const ids = this.tabIds();
    const index = ids.indexOf(this.activeId());
    return {
      previous: index > 0 ? { id: ids[index - 1] } : undefined,
      next: index >= 0 && index < ids.length - 1 ? { id: ids[index + 1] } : undefined,
    };
  });
  protected readonly packNotice = packNotice;
  protected groupPack(content?: StickerContent) {
    return content && 'id' in content ? content : undefined;
  }
  protected readonly groups = computed<StickerGroup[]>(() => {
    if (!this.grouped()) {
      const groups: StickerGroup[] = [
        {
          id: this.activeId(),
          // The original sticker under the favorites key is only a hero while resolving its pack.
          content: this.loadingPack() ? undefined : this.contents().get(this.activeId()),
          uploadError: this.activeId() != null && this.uploadErrors().has(this.activeId()!),
          loading:
            this.busy() ||
            (this.activeId() == null ? this.libraryLoading() : this.groupLoading().has(this.activeId()!)),
          error: this.error() || (this.activeId() != null && this.groupErrors().has(this.activeId()!)),
          ownerUid: this.pack()?.ownerUid,
        },
      ];
      if (this.previewTileCount()) {
        const { previous, next } = this.adjacentTabs();
        if (previous) groups.push(this.previewGroup(previous.id, -1));
        if (next) groups.push(this.previewGroup(next.id, 1));
      }
      return groups;
    }
    return [
      {
        id: undefined,
        content: this.contents().get(undefined),
        placeholderRows: Math.ceil((this.contents().get(undefined)?.stickers.length ?? 0) / 4),
        uploadError: false,
        loading: this.busy() || this.libraryLoading(),
        error: this.error(),
      },
      ...this.packs().map((pack) => ({
        id: pack.id,
        name: pack.name,
        ownerUid: pack.ownerUid,
        content: this.contents().get(pack.id),
        placeholderRows: Math.ceil(
          ((this.contents().get(pack.id)?.stickers.length ?? pack.stickerCount) +
            (this.selectable() && pack.ownerUid === this.session.user()?.uid ? 1 : 0)) /
            4,
        ),
        fetching: this.groupLoading().has(pack.id),
        uploadError: this.uploadErrors().has(pack.id),
        loading: !this.contents().has(pack.id) && !this.groupErrors().has(pack.id),
        error: this.groupErrors().has(pack.id),
      })),
    ];
  });

  private previewGroup(id: SnowflakeID | undefined, preview: -1 | 1): StickerGroup {
    const content = this.contents().get(id);
    const error = id != null && this.groupErrors().has(id);
    return {
      id,
      content,
      preview,
      error,
      loading: !content && !error,
      uploadError: id != null && this.uploadErrors().has(id),
      ownerUid: id == null ? undefined : this.packs().find((pack) => pack.id === id)?.ownerUid,
    };
  }

  private setContent(content: StickerContent) {
    const id = 'id' in content ? content.id : undefined;
    this.contents.update((contents) => new Map(contents).set(id, content));
    this.activeId.set(id);
  }
  private readonly pendingSubscription = signal<{ packId: SnowflakeID; isSubscribed: boolean } | undefined>(undefined);
  protected readonly pack = computed(() => {
    const content = this.content();
    if (!('id' in content)) return undefined;
    const pending = this.pendingSubscription();
    return pending?.packId === content.id ? { ...content, isSubscribed: pending.isSubscribed } : content;
  });
  protected readonly loadingPack = computed(() => {
    if (this.selectable() || this.pack()) return false;
    const id = this.activeId();
    return id != null
      ? this.groupLoading().has(id)
      : this.stickerId() != null && this.packLookup() === PackLookup.Loading;
  });
  protected readonly packInfo = computed(() => {
    const pack = this.pack();
    if (pack || this.selectable()) return pack;
    return this.packs().find((summary) => summary.id === this.activeId());
  });
  protected readonly stickers = computed(() => this.content().stickers);
  protected readonly chosenId = linkedSignal(() => this.stickerId());
  protected readonly chosen = computed(() => {
    const id = this.chosenId();
    if (id == null) return this.stickers().at(0);
    const original = this.stickerId() === id ? this.contents().get(undefined)?.stickers.at(0) : undefined;
    return this.stickers().find((sticker) => sticker.id === id) ?? (original?.id === id ? original : undefined);
  });
  protected readonly sending = signal(false);
  protected readonly busy = signal(false);
  protected readonly pendingUpload = signal<{ file: File; packId: SnowflakeID } | undefined>(undefined);
  protected readonly uploadError = signal<string | undefined>(undefined);
  private readonly editor = viewChild(StickerEditor);
  protected readonly error = signal(false);
  protected readonly favoriteFailed = signal(false);
  private readonly searchScroll = viewChild<ElementRef<HTMLElement>>('searchScroll');
  protected readonly shortcuts = inject(StickerShortcuts);
  protected readonly shortcutEmojis = computed(() =>
    this.shortcuts.select(this.contents().get(undefined)?.stickers ?? []),
  );
  protected readonly waitingShortcuts = computed(
    () =>
      this.shortcuts.initialLoad() ||
      (!this.shortcutEmojis().length && this.libraryLoading() && !this.contents().has(undefined)),
  );
  protected readonly search = new StickerSearch(
    () => {
      const viewport = this.searchScroll()?.nativeElement;
      if (viewport) viewport.scrollTop = 0;
    },
    () => this.beginFavoriteRead(),
    (overrides) => this.favoriteReads.delete(overrides),
    () => this.interacted.emit(),
  );

  protected openSearch() {
    this.interacted.emit();
    this.cancelGesture();
    this.search.change('');
    void this.shortcuts.refresh();
  }

  closeSearch() {
    if (!this.search.open()) return false;
    this.cancelHold();
    this.search.change(undefined);
    for (const [id, mode] of this.deferredGroups) {
      if (!this.groupVisible(id)) {
        if (mode === 'refresh') this.removeContent(id);
      } else if (!this.grouped() && mode === 'refresh') void this.openPack(id);
      else void this.loadGroup(id, mode);
    }
    this.deferredGroups.clear();
    return true;
  }

  protected readonly scroll = new StickerLibraryScroll({
    grouped: this.grouped,
    embedded: this.embedded,
    activeId: this.activeId,
    groups: this.groups,
    viewport: this.libraryScroll,
    sections: this.groupElements,
    tabs: this.packTabs,
    tabIds: this.tabIds,
    select: (id) => {
      if (id !== this.activeId()) {
        this.interacted.emit();
        this.beginSelection();
      }
      this.activeId.set(id);
    },
    approach: (id) => this.requestGroup(id),
    resize: () => this.cancelGesture(),
  });

  resetLibraryInteraction() {
    this.cancelGesture();
    this.longPressed = false;
    this.menu.set(undefined);
  }

  suspendLibrary() {
    this.librarySuspended = true;
    this.resetLibraryInteraction();
  }

  resumeLibrary() {
    this.librarySuspended = false;
    if (this.refreshOnResume) {
      this.refreshOnResume = false;
      this.refreshAfterReconnect();
    }
    // Moving the grid into a new composer resets scrollTop before its docked width is applied.
    afterNextRender(() => this.scroll.restoreScrollAnchor(), { injector: this.injector });
  }

  private refreshAfterReconnect() {
    if (this.librarySuspended) {
      this.refreshOnResume = true;
      return;
    }
    this.search.refresh();
    if (this.stickerId() != null) void this.openSticker(this.stickerId()!);
    else if (this.packId() != null) void this.openPack(this.packId()!);
    else void this.load(true);
  }

  protected scrollPacks(event: WheelEvent) {
    const mode = event.deltaMode;
    if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY) return;
    const viewport = event.currentTarget as HTMLElement;
    if (viewport.scrollWidth <= viewport.clientWidth) return;
    const unit =
      mode === WheelEvent.DOM_DELTA_LINE
        ? parseFloat(getComputedStyle(viewport).fontSize)
        : mode === WheelEvent.DOM_DELTA_PAGE
          ? viewport.clientWidth
          : 1;
    viewport.scrollLeft += event.deltaY * unit;
    event.preventDefault();
  }

  constructor() {
    afterRenderEffect({
      read: (onCleanup) => {
        const viewport = this.packTabViewport()?.nativeElement;
        const count = this.packTabs().length;
        if (!viewport || !this.embedded()) return;
        const resize = () => {
          const width = viewport.clientWidth;
          if (!width) return;
          // Keep the right edge through the center of a cover, not its button padding.
          const style = getComputedStyle(viewport);
          const minimum = parseFloat(style.getPropertyValue('--pack-tab-min-width'));
          const gap = parseFloat(style.columnGap);
          const leading = parseFloat(style.paddingLeft);
          const trailing = parseFloat(style.paddingRight);
          const overflow = leading + trailing + count * minimum + Math.max(0, count - 1) * gap > width;
          const fullTabs = Math.max(0, Math.floor((width - leading - minimum / 2) / (minimum + gap)));
          this.packTabWidth.set(overflow ? (width - leading - fullTabs * gap) / (fullTabs + 0.5) : undefined);
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(viewport);
        onCleanup(() => observer.disconnect());
      },
    });

    this.updates.remote.pipe(takeUntilDestroyed()).subscribe((change) => {
      const id = change.packId;
      const uid = this.session.user()?.uid;
      const detail = this.groupPack(this.contents().get(id));
      const current = detail ?? this.libraryPacks().find((pack) => pack.id === id);
      if (change.contentChanged || change.deleted || current?.visibility !== change.visibility) {
        if (change.visibility === StickerPackVisibility.private && (!current || current.ownerUid !== uid))
          this.search.excludeSource((item) => item.packId === id);
        this.search.refresh();
      }
      if (!current) return;
      const owner = current.ownerUid === uid;
      if (change.deleted && owner) {
        this.updates.removed.next({ id, deleted: true });
        return;
      }
      const next = applyPackChange(current, change);
      // Summaries must not retain cached tiles after invalidation or a privacy change.
      if ('stickers' in next) delete next.stickers;
      const hidden = change.visibility === StickerPackVisibility.private && !owner;
      const visible = this.groupVisible(id);
      const stale = change.contentChanged || (!owner && current.visibility !== change.visibility);
      this.updatePackSummary(next);
      if (hidden || (stale && !visible)) this.invalidatedReads.next(id);
      if (hidden) {
        this.deferredGroups.delete(id);
        this.clearGroupError(id);
        if (this.activeId() === id) this.error.set(false);
        this.menu.set(undefined);
        this.contents.update((contents) => new Map(contents).set(id, { ...next, stickers: [] }));
        return;
      }
      if (stale && !visible) {
        // Drop only the cached tiles. The next approach or tab selection reads them again.
        this.swipePrefetchExpiresAt.delete(id);
        this.removeContent(id);
        return;
      }
      if (detail) this.contents.update((contents) => new Map(contents).set(id, applyPackChange(detail, change)));
      if (stale && visible) this.requestGroup(id, 'refresh');
    });
    this.updates.reconnect.pipe(takeUntilDestroyed()).subscribe(() => this.refreshAfterReconnect());
    this.updates.favoriteChanged.pipe(takeUntilDestroyed()).subscribe((sticker) => {
      this.setFavorite(sticker, sticker.isFavorited);
      if (!sticker.isFavorited)
        this.search.results.update((items) => items?.filter((item) => item.id !== sticker.id || item.packId != null));
      this.menu.update((menu) =>
        menu?.sticker.id === sticker.id
          ? { ...menu, sticker: { ...menu.sticker, isFavorited: sticker.isFavorited } }
          : menu,
      );
    });
    this.updates.membership.pipe(takeUntilDestroyed()).subscribe(async ({ packId, isSubscribed, local }) => {
      if (!isSubscribed) return;
      this.setPackSubscription(packId, true);
      if (local || this.packId() || this.stickerId() || this.libraryPacks().some((pack) => pack.id === packId)) return;
      await this.loadGroup(packId, 'refresh');
      const pack = this.groupPack(this.contents().get(packId));
      if (pack?.isSubscribed && !this.destroyRef.destroyed) this.updates.subscribed.next(pack);
    });
    this.updates.subscribed.pipe(takeUntilDestroyed()).subscribe((pack) => {
      this.setPackSubscription(pack.id, true);
      if (this.packId() || this.stickerId()) return;
      this.libraryPacks.update((packs) =>
        packs.some((item) => item.id === pack.id)
          ? packs.map((item) => (item.id === pack.id ? pack : item))
          : [...packs, pack],
      );
    });
    this.updates.removed.pipe(takeUntilDestroyed()).subscribe(({ id, deleted }) => {
      if (deleted || this.packs().find((pack) => pack.id === id)?.deletedAt)
        this.search.excludeSource((item) => item.packId === id);
      this.search.refresh();
      // Unsubscribing removes a library entry but keeps an explicitly opened detail available.
      const current = this.groupPack(this.contents().get(id));
      if (!deleted && (this.packId() || this.stickerId())) {
        this.setPackSubscription(id, false);
        if (!current || !packNotice(current, this.session.user()?.uid)) return;
      }
      if (deleted && this.pendingSubscription()?.packId === id) this.pendingSubscription.set(undefined);
      this.cancelGesture();
      this.swipePrefetchExpiresAt.delete(id);
      const packs = this.packs();
      const index = packs.findIndex((pack) => pack.id === id);
      this.libraryPacks.set(packs.filter((pack) => pack.id !== id));
      this.removeContent(id);
      for (const errors of [this.groupErrors, this.uploadErrors])
        errors.update((ids) => new Set([...ids].filter((item) => item !== id)));
      this.menu.set(undefined);
      if (this.activeId() === id) {
        const next = packs[index + 1]?.id ?? packs[index - 1]?.id;
        if (this.packId() === id) {
          this.beginSelection();
          this.error.set(true);
        } else if (this.grouped()) this.jumpToGroup(next);
        else if (next != null && this.stickerId() != null && this.packId() == null) void this.selectPack(next);
        else {
          this.beginSelection();
          this.activeId.set(undefined);
          this.scroll.jump();
        }
      }
    });
    this.updates.added.pipe(takeUntilDestroyed()).subscribe(({ pack, sticker }) => {
      this.contents.update((contents) => {
        const current = contents.get(pack.id);
        return current && 'id' in current ? new Map(contents).set(pack.id, appendSticker(current, sticker)) : contents;
      });
      const detail = this.groupPack(this.contents().get(pack.id));
      this.libraryPacks.update((packs) => {
        const existing = packs.find((item) => item.id === pack.id);
        if (!existing && (this.packId() || this.stickerId())) return packs;
        const current = existing ?? pack;
        const updated = {
          ...current,
          stickerCount: detail?.stickerCount ?? Math.max(current.stickerCount, pack.stickerCount + 1),
          previewSticker: current.previewSticker ?? sticker,
        };
        return existing ? packs.map((item) => (item.id === pack.id ? updated : item)) : [...packs, updated];
      });
    });
    this.updates.snapshots.pipe(takeUntilDestroyed()).subscribe((pack) => {
      const inLibrary = !this.packId() && !this.stickerId();
      this.contents.update((contents) => {
        const next = new Map(contents);
        if (inLibrary || contents.has(pack.id)) next.set(pack.id, pack);
        // The favorites or single-sticker preview has its own membership and ordering.
        const cached = contents.get(undefined);
        if (cached && pack.stickers.length)
          next.set(undefined, applyCaptions(cached, new Map(pack.stickers.map((item) => [item.id, item]))));
        return next;
      });
      this.libraryPacks.update((packs) =>
        packs.some((item) => item.id === pack.id)
          ? packs.map((item) => (item.id === pack.id ? pack : item))
          : inLibrary
            ? [...packs, pack]
            : packs,
      );
    });
    this.updates.stickerRemoved.pipe(takeUntilDestroyed()).subscribe(({ pack: source, stickerId }) => {
      const packId = source.id;
      this.search.excludeSource((item) => item.id === stickerId);
      this.search.refresh();
      const current = this.contents().get(packId);
      if (current && 'id' in current) {
        const updated = removePackSticker(current, stickerId);
        this.contents.update((contents) => new Map(contents).set(packId, updated));
        this.updatePackSummary(updated);
      } else {
        const summary = this.libraryPacks().find((pack) => pack.id === packId);
        const updated = removePackSticker(source, stickerId);
        if (summary || this.libraryReads.size)
          this.updatePackSummary({
            ...(summary ?? source),
            stickerCount: updated.stickerCount,
            previewSticker: updated.previewSticker,
          });
      }
    });
    merge(
      this.updates.captionEdited,
      this.updates.added,
      this.updates.subscribed.pipe(filter((pack) => pack.stickerCount > 0)),
    )
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.search.refresh());
    this.destroyRef.onDestroy(() => this.cancelGesture());
    effect(() => {
      if (!this.swipeable()) {
        untracked(() => this.cancelGesture());
        return;
      }
      if (!this.hasTouchInput() || this.search.open()) return;
      const { previous, next } = this.adjacentTabs();
      untracked(() => {
        for (const tab of [previous, next]) if (tab?.id != null) void this.loadGroup(tab.id, 'prefetch');
      });
    });
    effect(() => {
      const pack = this.packId();
      const sticker = this.stickerId();
      untracked(() => {
        const preview = this.initialPreview();
        if (preview) {
          this.setContent({ stickers: [preview.sticker] });
          if (preview.pack) this.setContent(preview.pack);
        }
        const source = pack ?? preview?.sourcePackId;
        if (source != null) void this.openPack(source);
        else if (sticker) void this.openSticker(sticker);
        else void this.load();
      });
    });
  }

  private beginSelection() {
    return ++this.selectionVersion;
  }

  private updatePackSummary(pack: StickerPackSummary) {
    for (const changes of this.libraryReads) changes.set(pack.id, pack);
    this.libraryPacks.update((packs) => packs.map((current) => (current.id === pack.id ? pack : current)));
  }

  private jumpToGroup(id?: SnowflakeID) {
    this.beginSelection();
    this.activeId.set(id);
    this.scroll.jump(id);
    if (id != null) this.requestGroup(id);
  }

  private groupVisible(id: SnowflakeID) {
    return this.grouped() ? this.scroll.renders(id) : this.activeId() === id;
  }

  // The covered library keeps its scroll position. Only the preview may need fresh tiles now.
  private requestGroup(id: SnowflakeID, mode: 'cached' | 'refresh' = 'cached') {
    if (!this.search.open()) {
      void this.loadGroup(id, mode);
      return;
    }
    if (mode === 'refresh') {
      this.invalidatedReads.next(id);
      this.swipePrefetchExpiresAt.delete(id);
    }
    if (this.deferredGroups.get(id) !== 'refresh') this.deferredGroups.set(id, mode);
  }

  protected selectFavorites() {
    this.interacted.emit();
    this.cancelGesture();
    if (this.grouped()) return this.jumpToGroup();
    return this.openFavorites();
  }

  private openFavorites() {
    this.beginSelection();
    this.error.set(false);
    this.activeId.set(undefined);
    return !this.contents().has(undefined) && !this.libraryLoading() ? this.load() : undefined;
  }

  protected loadGroup(id: SnowflakeID, mode: 'cached' | 'refresh' | 'prefetch' = 'cached'): Promise<PackReadResult> {
    const pending = this.packRequests.get(id);
    if (pending) return pending.result;
    if (mode !== 'refresh' && (this.contents().has(id) || this.groupErrors().has(id)))
      return Promise.resolve(this.contents().has(id) ? PackReadResult.Ready : PackReadResult.Failed);
    if (mode === 'prefetch') this.swipePrefetchExpiresAt.set(id, Date.now() + SWIPE_PREFETCH_MAX_AGE_MS);
    const request = this.readPack(id);
    this.packRequests.set(id, { result: request });
    return request;
  }

  private clearGroupError(id: SnowflakeID) {
    this.groupErrors.update((ids) => {
      const next = new Set(ids);
      next.delete(id);
      return next;
    });
  }

  private async readPack(id: SnowflakeID) {
    const uid = this.session.user()?.uid;
    const favorites = this.beginFavoriteRead();
    const removal = this.updates.removed.pipe(
      filter((event) => event.id === id && (event.deleted || (!this.packId() && !this.stickerId()))),
    );
    const cancel = merge(removal, this.invalidatedReads.pipe(filter((packId) => packId === id)));
    let cancelled = false;
    // Also cover a response already resolved but not yet committed by the await continuation.
    const subscription = cancel.subscribe(() => (cancelled = true));
    this.groupLoading.update((ids) => new Set(ids).add(id));
    this.clearGroupError(id);
    try {
      const response = await firstValueFrom(
        this.updates.getPack(id).pipe(takeUntil(cancel), takeUntilDestroyed(this.destroyRef)),
      );
      if (uid !== this.session.user()?.uid || cancelled || this.destroyRef.destroyed) return PackReadResult.Failed;
      const isSubscribed = this.packRequests.get(id)?.isSubscribed;
      // An older response may still include content that required the lost subscription.
      if (isSubscribed === false && packNotice(response, uid)) {
        this.removeContent(id);
        return PackReadResult.Unavailable;
      }
      const pack = isSubscribed == null ? response : { ...response, isSubscribed };
      this.contents.update((contents) => new Map(contents).set(id, this.applyFavoriteOverrides(pack, favorites)));
      this.updatePackSummary(pack);
      return PackReadResult.Ready;
    } catch (error) {
      const unavailable = isUnavailable(error);
      if (cancelled && this.contents().has(id)) return PackReadResult.Ready;
      if (!cancelled && !this.destroyRef.destroyed) {
        if (unavailable) this.removeContent(id);
        this.groupErrors.update((ids) => new Set(ids).add(id));
      }
      return unavailable ? PackReadResult.Unavailable : PackReadResult.Failed;
    } finally {
      subscription.unsubscribe();
      this.favoriteReads.delete(favorites);
      this.packRequests.delete(id);
      this.groupLoading.update((ids) => {
        const next = new Set(ids);
        next.delete(id);
        return next;
      });
    }
  }

  protected retryGroup(group: StickerGroup) {
    if (!this.grouped()) return this.retry();
    return group.id != null ? this.loadGroup(group.id, 'refresh') : this.load();
  }
  protected async upload(event: Event, packId = this.pack()?.id) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || packId == null || this.busy()) return;
    const pack = this.contents().get(packId);
    if (!pack || !('id' in pack)) return;
    const mimeType = await detectFileMimeType(file);
    if (
      (!mimeType.startsWith('image/') && mimeType !== 'video/webm') ||
      isHeicLikeMedia({ mimeType, fileName: file.name }) ||
      file.size > 10 * 1024 * 1024
    ) {
      const alert = await this.alerts.create({
        header: this.transloco.translate('stickers.invalidUploadTitle'),
        message: this.transloco.translate('stickers.invalidUploadMessage'),
        buttons: [this.transloco.translate('common.ok')],
      });
      await alert.present();
      return;
    }
    this.uploadError.set(undefined);
    this.pendingUpload.set({ file: withDetectedMimeType(file, mimeType), packId });
  }

  protected async saveUpload(values: StickerEditorValue) {
    const pending = this.pendingUpload();
    if (!pending || this.busy()) return;
    const pack = this.contents().get(pending.packId);
    if (!pack || !('id' in pack)) return;
    const uid = this.session.user()?.uid;
    this.busy.set(true);
    this.uploadError.set(undefined);
    this.uploadErrors.update((ids) => {
      const next = new Set(ids);
      next.delete(pending.packId);
      return next;
    });
    try {
      const body = new FormData();
      body.append('file', pending.file, pending.file.name);
      if (values.emoji) body.append('emoji', values.emoji);
      if (values.name) body.append('name', values.name);
      const sticker = await this.updates.writeContent(
        pack.id,
        this.http.post<StickerSummary>(`${this.baseUrl}/stickers/packs/${decodeId(pending.packId)}/stickers`, body),
      );
      if (this.session.user()?.uid !== uid) return;
      this.updates.added.next({ pack, sticker });
      await this.editor()?.dismiss();
    } catch {
      if (this.session.user()?.uid !== uid) return;
      this.uploadErrors.update((ids) => new Set(ids).add(pending.packId));
      this.uploadError.set(this.transloco.translate('stickers.addFailed'));
    } finally {
      if (this.session.user()?.uid === uid) this.busy.set(false);
    }
  }
  protected async load(refresh = false) {
    const version = ++this.libraryVersion;
    const uid = this.session.user()?.uid;
    const overrides = this.beginFavoriteRead();
    const selection = this.grouped() || refresh ? undefined : this.beginSelection();
    this.libraryLoading.set(true);
    this.error.set(false);
    // A library response started before a creation must not remove the new pack or its count.
    const additions = new Map<SnowflakeID, StickerPackSummary>();
    const removals = new Set<SnowflakeID>();
    const changes = new Map<SnowflakeID, StickerPackSummary>();
    this.libraryReads.add(changes);
    const removedPreviews = new Map<SnowflakeID, Set<SnowflakeID>>();
    const subscription = this.updates.added.subscribe(({ pack, sticker }) => {
      const changed = changes.get(pack.id);
      if (changed)
        changes.set(pack.id, {
          ...changed,
          stickerCount:
            this.groupPack(this.contents().get(pack.id))?.stickerCount ??
            Math.max(changed.stickerCount, pack.stickerCount + 1),
          previewSticker: changed.previewSticker ?? sticker,
        });
      const current = additions.get(pack.id) ?? pack;
      additions.set(pack.id, {
        ...current,
        stickerCount: current.stickerCount + 1,
        previewSticker: current.previewSticker ?? sticker,
      });
    });
    const remote = new Map<SnowflakeID, StickerPackChangedPayload>();
    subscription.add(this.updates.remote.subscribe((change) => remote.set(change.packId, change)));
    const edits = new Map<SnowflakeID, StickerSummary>();
    subscription.add(
      this.updates.snapshots.subscribe((pack) => {
        changes.set(pack.id, pack);
        for (const sticker of pack.stickers) edits.set(sticker.id, sticker);
      }),
    );
    subscription.add(
      this.updates.subscribed.subscribe((pack) => {
        changes.set(pack.id, pack);
        removals.delete(pack.id);
      }),
    );
    subscription.add(
      this.updates.stickerRemoved.subscribe(({ pack, stickerId }) => {
        const ids = removedPreviews.get(pack.id) ?? new Set<SnowflakeID>();
        ids.add(stickerId);
        removedPreviews.set(pack.id, ids);
      }),
    );
    subscription.add(this.updates.removed.subscribe(({ id }) => removals.add(id)));
    try {
      const [favorites, subscribed, owned] = await Promise.all([
        firstValueFrom(this.api.stickers.listFavorites()),
        firstValueFrom(this.api.stickers.listSubscribedPacks()),
        firstValueFrom(this.api.stickers.listOwnedPacks()),
      ]);
      if (version !== this.libraryVersion || this.destroyRef.destroyed || uid !== this.session.user()?.uid) return;
      const merged = new Map([...subscribed.packs, ...owned.packs].map((pack) => [pack.id, pack]));
      for (const [id, added] of additions) {
        const current = merged.get(id);
        merged.set(
          id,
          current
            ? {
                ...current,
                stickerCount: Math.max(current.stickerCount, added.stickerCount),
                previewSticker: current.previewSticker ?? added.previewSticker,
              }
            : added,
        );
      }
      for (const [id, change] of remote) {
        const pack = merged.get(id);
        if (pack) merged.set(id, applyPackChange(pack, change));
      }
      for (const [id, pack] of changes) merged.set(id, pack);
      for (const id of removals) merged.delete(id);
      for (const [id, pack] of merged)
        if (pack.previewSticker && removedPreviews.get(id)?.has(pack.previewSticker.id))
          merged.set(id, { ...pack, previewSticker: undefined });
      this.favoritesLoaded = true;
      const favoritesContent = this.applyFavoriteOverrides(
        {
          stickers: this.preferences.autoSortFavoritesEnabled()
            ? sortFavoriteStickersByPreference(favorites.stickers, this.preferences.favoriteStickerOrder())
            : favorites.stickers,
        },
        overrides,
        true,
      );
      const updatedFavorites = applyCaptions(favoritesContent, edits);
      if (this.grouped() || selection !== this.selectionVersion)
        this.contents.update((contents) => new Map(contents).set(undefined, updatedFavorites));
      else this.setContent(updatedFavorites);
      this.libraryPacks.set([...merged.values()]);
      if (refresh) {
        const active = this.activeId();
        if (active != null && !merged.has(active)) {
          this.beginSelection();
          this.activeId.set(undefined);
          this.scroll.jump();
        }
        for (const id of this.contents().keys()) {
          if (id == null) continue;
          const summary = merged.get(id);
          if (!summary || (summary.visibility === StickerPackVisibility.private && summary.ownerUid !== uid))
            this.removeContent(id);
          if (summary && this.groupVisible(id)) this.requestGroup(id, 'refresh');
          else this.removeContent(id);
        }
      }
    } catch {
      if (this.grouped() || this.activeId() == null) this.error.set(true);
    } finally {
      this.favoriteReads.delete(overrides);
      this.libraryReads.delete(changes);
      subscription.unsubscribe();
      if (version === this.libraryVersion) this.libraryLoading.set(false);
    }
  }
  protected selectPack(id: SnowflakeID) {
    this.interacted.emit();
    this.cancelGesture();
    if (this.grouped()) return this.jumpToGroup(id);
    const sticker = this.stickerId();
    if (sticker != null && this.packId() == null) {
      this.chosenId.set(sticker);
      return this.openPack(id);
    }
    return this.embedded() || this.selectable() ? this.openPack(id) : this.router.navigate(['/stickers', decodeId(id)]);
  }

  private async openPack(id: SnowflakeID, fromSwipe = false) {
    const freshPrefetch =
      fromSwipe && (this.swipePrefetchExpiresAt.get(id) ?? 0) > Date.now() && !this.groupErrors().has(id);
    // A nearby prefetch can satisfy the first swipe. Revisits refresh the displayed cache.
    this.swipePrefetchExpiresAt.delete(id);
    const selection = this.beginSelection();
    this.activeId.set(id);
    this.error.set(false);
    const result = await this.loadGroup(id, freshPrefetch ? 'cached' : 'refresh');
    if (this.destroyRef.destroyed || selection !== this.selectionVersion) return;
    const stickerId = this.stickerId();
    if (stickerId != null) {
      if (this.packId() == null && result === PackReadResult.Unavailable) {
        this.activeId.set(undefined);
        await this.openSticker(stickerId, { refreshMembership: false });
        return;
      }
      if (this.packId() === id || this.initialPreview()?.sourcePackId === id) {
        if (result === PackReadResult.Ready) {
          const sticker = this.stickers().find((item) => item.id === stickerId);
          if (!sticker) {
            // A search hit only hints at membership. An explicit pack route stays on that pack.
            await this.openSticker(stickerId, { keepPack: this.packId() === id });
            return;
          }
          this.contents.update((contents) => new Map(contents).set(undefined, { stickers: [sticker] }));
          this.packLookup.set(PackLookup.Ready);
        } else if (result === PackReadResult.Unavailable) this.removeContent(undefined);
      }
    }
    if (result !== PackReadResult.Ready && !this.grouped()) this.error.set(true);
  }
  private async openSticker(
    id: SnowflakeID,
    { keepPack = false, refreshMembership = true }: { keepPack?: boolean; refreshMembership?: boolean } = {},
  ): Promise<void> {
    const selection = this.beginSelection();
    const subscriptions = (this.stickerReadSubscriptions = new Map<SnowflakeID, boolean>());
    const favorites = this.beginFavoriteRead();
    const removed = new Set<SnowflakeID>();
    const removals = this.updates.removed.subscribe(({ id, deleted }) => {
      if (deleted) removed.add(id);
    });
    this.busy.set(true);
    this.error.set(false);
    this.packLookup.set(PackLookup.Loading);
    try {
      const sticker = await firstValueFrom(
        this.api.stickers.get({ stickerId: id }).pipe(takeUntilDestroyed(this.destroyRef)),
      );
      if (this.destroyRef.destroyed || selection !== this.selectionVersion) return;
      this.contents.update((contents) =>
        new Map(contents).set(undefined, this.applyFavoriteOverrides({ stickers: [sticker] }, favorites)),
      );
      this.packLookup.set(PackLookup.Ready);
      if (!keepPack) {
        const pack = sticker.pack && !removed.has(sticker.pack.id) ? sticker.pack : undefined;
        const isSubscribed = pack && subscriptions.get(pack.id);
        this.libraryPacks.set(pack ? [{ ...pack, isSubscribed: isSubscribed ?? pack.isSubscribed }] : []);
        this.activeId.set(pack?.id);
        if (!pack) return;
        const result = await this.loadGroup(pack.id, 'refresh');
        if (this.destroyRef.destroyed || selection !== this.selectionVersion) return;
        if (result === PackReadResult.Unavailable) {
          this.libraryPacks.update((current) => current.filter(({ id }) => id !== pack.id));
          this.activeId.set(undefined);
          // Refresh membership once. A second invalid pack leaves a retry instead of looping.
          if (refreshMembership) return await this.openSticker(id, { refreshMembership: false });
          this.packLookup.set(PackLookup.Failed);
        }
        if (result !== PackReadResult.Ready) this.error.set(true);
      }
    } catch (error) {
      if (!this.destroyRef.destroyed && selection === this.selectionVersion) {
        const unavailable = isUnavailable(error);
        if (unavailable) this.removeContent(undefined);
        if (keepPack && unavailable) this.packLookup.set(PackLookup.Ready);
        else {
          this.error.set(true);
          this.packLookup.set(PackLookup.Failed);
        }
      }
    } finally {
      removals.unsubscribe();
      this.favoriteReads.delete(favorites);
      if (this.stickerReadSubscriptions === subscriptions) {
        this.stickerReadSubscriptions = undefined;
        this.busy.set(false);
      }
    }
  }

  private removeContent(id: SnowflakeID | undefined) {
    if (id != null) this.deferredGroups.delete(id);
    this.contents.update((contents) => {
      const updated = new Map(contents);
      updated.delete(id);
      return updated;
    });
  }
  protected retry() {
    const pack = this.activeId();
    const sticker = this.stickerId();
    if (sticker != null && pack != null && pack === this.packId() && this.packLookup() === PackLookup.Failed)
      return this.openSticker(sticker, { keepPack: true });
    return pack ? this.openPack(pack) : sticker ? this.openSticker(sticker) : this.load();
  }
  private readonly favoriteReads = new Set<Map<SnowflakeID, StickerSummary>>();
  private pendingFavorite?: StickerSummary;
  private beginFavoriteRead() {
    const overrides = new Map<SnowflakeID, StickerSummary>();
    if (this.pendingFavorite) overrides.set(this.pendingFavorite.id, this.pendingFavorite);
    this.favoriteReads.add(overrides);
    return overrides;
  }
  private applyFavoriteOverrides(
    content: StickerContent,
    overrides: ReadonlyMap<SnowflakeID, StickerSummary>,
    favorites = false,
  ): StickerContent {
    let stickers = withFavoriteFlags(content.stickers, overrides);
    if (favorites) {
      stickers = stickers.filter((item) => overrides.get(item.id)?.isFavorited !== false);
      const ids = new Set(stickers.map((item) => item.id));
      for (const item of overrides.values()) if (item.isFavorited && !ids.has(item.id)) stickers.unshift(item);
      if (this.preferences.autoSortFavoritesEnabled())
        stickers = sortFavoriteStickersByPreference(stickers, this.preferences.favoriteStickerOrder());
    }
    return { ...content, stickers };
  }
  private setFavorite(sticker: StickerSummary, isFavorited: boolean) {
    const updated = { ...sticker, isFavorited };
    for (const overrides of this.favoriteReads) overrides.set(sticker.id, updated);
    const override = new Map([[sticker.id, updated]]);
    this.search.results.update((items) => items && withFavoriteFlags(items, override));
    this.contents.update(
      (contents) =>
        new Map(
          [...contents].map(([id, content]) => [
            id,
            this.applyFavoriteOverrides(content, override, id == null && this.favoritesLoaded),
          ]),
        ),
    );
  }
  protected async favorite(sticker: StickerSummary) {
    if (this.busy()) return;
    const uid = this.session.user()?.uid;
    this.busy.set(true);
    this.favoriteFailed.set(false);
    const previousFavorites = this.favoritesLoaded ? this.contents().get(undefined) : undefined;
    this.pendingFavorite = { ...sticker, isFavorited: !sticker.isFavorited };
    this.setFavorite(sticker, !sticker.isFavorited);
    try {
      await firstValueFrom(
        sticker.isFavorited
          ? this.api.stickers.unfavorite({ stickerId: sticker.id })
          : this.api.stickers.favorite({ stickerId: sticker.id }),
      );
      if (this.session.user()?.uid === uid)
        this.updates.favoriteChanged.next({ ...sticker, isFavorited: !sticker.isFavorited });
    } catch {
      this.setFavorite(sticker, sticker.isFavorited);
      if (previousFavorites) this.contents.update((contents) => new Map(contents).set(undefined, previousFavorites));
      this.favoriteFailed.set(true);
    } finally {
      this.pendingFavorite = undefined;
      this.busy.set(false);
    }
  }
  private setPackSubscription(id: SnowflakeID, isSubscribed: boolean) {
    this.stickerReadSubscriptions?.set(id, isSubscribed);
    const read = this.packRequests.get(id);
    if (read) read.isSubscribed = isSubscribed;
    const summary = this.libraryPacks().find((pack) => pack.id === id);
    if (summary && summary.isSubscribed !== isSubscribed) this.updatePackSummary({ ...summary, isSubscribed });
    this.contents.update((contents) => {
      const pack = contents.get(id);
      return pack && 'id' in pack && pack.isSubscribed !== isSubscribed
        ? new Map(contents).set(id, { ...pack, isSubscribed })
        : contents;
    });
  }

  protected async subscribe(pack = this.pack()) {
    if (!pack || this.busy()) return;
    const uid = this.session.user()?.uid;
    if (pack.ownerUid === uid) return;
    if (pack.isSubscribed && isDeletedPublicPack(pack)) {
      if (!(await confirmUnsubscribe(this.alerts, this.transloco, pack))) return;
      if (
        this.destroyRef.destroyed ||
        this.busy() ||
        this.session.user()?.uid !== uid ||
        !this.groupPack(this.contents().get(pack.id))?.isSubscribed
      )
        return;
    }
    const isSubscribed = !pack.isSubscribed;
    const pending = { packId: pack.id, isSubscribed };
    this.busy.set(true);
    this.error.set(false);
    this.pendingSubscription.set(pending);
    try {
      await firstValueFrom(
        isSubscribed
          ? this.updates.subscribeToPack(pack.id)
          : this.api.stickers.unsubscribeFromPack({ packId: pack.id }),
      );
      if (this.session.user()?.uid !== uid || this.pendingSubscription() !== pending) return;
      this.setPackSubscription(pack.id, isSubscribed);
      if (isSubscribed) {
        this.preferences.upsertPackOrderItem({ stickerPackId: pack.id, lastUsedOn: Date.now() });
        const latest = this.contents().get(pack.id);
        this.updates.subscribed.next({ ...(latest && 'id' in latest ? latest : pack), isSubscribed });
      } else {
        this.updates.removed.next({ id: pack.id, deleted: !!packNotice(pack, uid) });
        if (packNotice(pack, uid) && !this.selectable()) await this.panels.close();
      }
    } catch {
      if (this.session.user()?.uid === uid && this.activeId() === pack.id) this.error.set(true);
    } finally {
      this.pendingSubscription.set(undefined);
      this.busy.set(false);
    }
  }
  protected send(sticker: StickerSummary, sourceId: SnowflakeID | null = this.pack()?.id ?? null) {
    if (this.previewTileCount()) return;
    if (this.longPressed) {
      this.longPressed = false;
      return;
    }
    if (!this.selectable()) {
      this.chosenId.set(sticker.id);
      return;
    }
    this.submitSticker(sticker, sourceId);
  }
  protected sendChosen() {
    const sticker = this.chosen();
    if (!sticker || this.busy() || this.sending() || !this.sendToConversation()?.(sticker)) return;
    this.sending.set(true);
    const packId = this.activeId();
    const preview = this.initialPreview();
    const inPack = packId != null && this.stickers().some(({ id }) => id === sticker.id);
    if (preview && (preview.pack ? inPack : preview.sticker.id === sticker.id)) preview.recordUsage(sticker);
    else if (inPack) this.recordUsage(sticker, packId);
    void this.panels.close();
  }
  panelResume() {
    this.sending.set(false);
  }
  private submitSticker(sticker: StickerSummary, sourceId: SnowflakeID | null) {
    this.recordUsage(sticker, sourceId);
    if (this.embedded()) this.selected.emit(sticker);
    else void this.modals.dismiss(sticker, 'send');
  }
  private recordUsage(sticker: StickerSummary, sourceId: SnowflakeID | null) {
    if (sourceId != null) {
      if (!this.preferences.autoSortPacksEnabled()) return;
      // Message details list the sticker's packs, including packs outside the user's library.
      const order = this.preferences.packOrder();
      const packs = this.selectable()
        ? this.packs()
        : sortStickerPacksByPreference(
            order.map(({ stickerPackId }) => ({ id: stickerPackId })),
            order,
          );
      const index = packs.findIndex((item) => item.id === sourceId);
      if (index < 0 || index >= AUTO_SORT_LIMIT) return;
      const item = { stickerPackId: sourceId, lastUsedOn: Date.now() };
      this.preferences.upsertPackOrderItem(item);
      void this.preferences.syncPackOrder([{ ...item, isAutoSort: true }]);
    } else if (this.preferences.autoSortFavoritesEnabled()) {
      this.preferences.upsertFavoriteStickerOrderItem({ stickerId: sticker.id, lastUsedOn: Date.now() });
      const favorites = this.contents().get(undefined);
      if (favorites)
        this.contents.update((contents) =>
          new Map(contents).set(undefined, {
            stickers: sortFavoriteStickersByPreference(favorites.stickers, this.preferences.favoriteStickerOrder()),
          }),
        );
    }
  }
  protected press(sticker: StickerSummary, event: PointerEvent, packId?: SnowflakeID) {
    if (!this.selectable() || this.previewTileCount()) return;
    this.cancelHold();
    this.longPressed = false;
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    this.hold = {
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => this.showMenu(sticker, event, packId), 400),
    };
  }
  protected startPackSwipe(event: PointerEvent) {
    if (!this.swipeable() || this.busy() || this.swipeAnimation || event.pointerType !== 'touch') return;
    if (!event.isPrimary) {
      this.cancelGesture();
      return;
    }
    const width = (event.currentTarget as HTMLElement).clientWidth;
    if (!width) return;
    this.swipe = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      width,
      horizontal: false,
      lastX: event.clientX,
      lastTime: event.timeStamp,
      velocity: 0,
    };
  }
  protected move(event: PointerEvent) {
    if (this.hold && (Math.abs(event.clientX - this.hold.x) > 10 || Math.abs(event.clientY - this.hold.y) > 10))
      this.cancelHold();
    const swipe = this.swipe;
    if (!swipe || swipe.id !== event.pointerId) return;
    const dx = event.clientX - swipe.x;
    if (!swipe.horizontal) {
      const dy = Math.abs(event.clientY - swipe.y);
      if (Math.max(Math.abs(dx), dy) <= 10) return;
      if (dy >= Math.abs(dx)) {
        this.swipe = undefined;
        return;
      }
      swipe.horizontal = true;
      const viewport = event.currentTarget as HTMLElement;
      // Capture on the viewport so releasing the swipe never clicks a sticker.
      viewport.setPointerCapture(event.pointerId);
      const track = this.packTrack()!.nativeElement;
      track.style.setProperty('--pack-preview-top', `${viewport.scrollTop}px`);
      track.style.setProperty('--pack-preview-height', `${viewport.clientHeight}px`);
      this.previewTileCount.set(Math.max(1, Math.ceil(swipe.width / 84) * Math.ceil(viewport.clientHeight / 84)));
      this.hasTouchInput.set(true);
    }
    swipe.velocity = (event.clientX - swipe.lastX) / Math.max(event.timeStamp - swipe.lastTime, 16);
    swipe.lastX = event.clientX;
    swipe.lastTime = event.timeStamp;
    const { previous, next } = this.adjacentTabs();
    this.swipeOffset = Math.max(next ? -swipe.width : 0, Math.min(previous ? swipe.width : 0, dx));
    this.swipeFrame ??= requestAnimationFrame(() => {
      this.swipeFrame = undefined;
      this.packTrack()!.nativeElement.style.transform = `translateX(${this.swipeOffset}px)`;
    });
  }
  protected endPackSwipe(event: PointerEvent) {
    const swipe = this.swipe;
    this.cancelHold();
    if (!swipe || swipe.id !== event.pointerId) return;
    this.swipe = undefined;
    if (!swipe.horizontal) return;
    const dx = event.clientX - swipe.x;
    const direction = Math.sign(dx);
    const flick = Math.abs(dx) >= 32 && event.timeStamp - swipe.lastTime < 80 && direction * swipe.velocity >= 0.5;
    const { previous, next } = this.adjacentTabs();
    const target =
      Math.abs(dx) >= Math.max(48, swipe.width / 4) || flick ? (direction < 0 ? next : previous) : undefined;
    this.settlePackSwipe(target ? direction * swipe.width : 0, target);
  }
  protected cancelPackPointer(event: PointerEvent) {
    // A touch starts captured by its tile. Moving capture to the viewport releases that tile first.
    if (event.type === 'lostpointercapture' && event.target !== event.currentTarget) return;
    this.cancelHold();
    if (event.pointerId !== this.swipe?.id) return;
    const horizontal = this.swipe.horizontal;
    this.swipe = undefined;
    if (horizontal) this.settlePackSwipe(0);
  }
  private settlePackSwipe(destination: number, target?: PackTab) {
    if (this.swipeFrame != null) cancelAnimationFrame(this.swipeFrame);
    this.swipeFrame = undefined;
    if (!this.swipeable() || this.busy() || (!target && this.swipeOffset === 0)) {
      this.cancelGesture();
      return;
    }
    const track = this.packTrack()!.nativeElement;
    const animation = track.animate(
      [{ transform: `translateX(${this.swipeOffset}px)` }, { transform: `translateX(${destination}px)` }],
      { duration: reducedMotion() ? 0 : 200, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'forwards' },
    );
    this.swipeAnimation = animation;
    animation.onfinish = () => {
      if (this.swipeAnimation !== animation) return;
      if (!target) {
        this.cancelGesture();
        return;
      }
      const { previous, next } = this.adjacentTabs();
      const neighbor = destination < 0 ? next : previous;
      if (!neighbor || target.id !== neighbor.id) {
        this.cancelGesture();
        return;
      }
      this.previewTileCount.set(0);
      if (target.id == null) void this.openFavorites();
      else void this.openPack(target.id, true);
      this.scroll.jump(target.id);
      // Keep the incoming grid in place until it becomes the active section in the same render.
      afterNextRender(
        {
          write: () => {
            if (this.swipeAnimation === animation) this.cancelGesture();
          },
        },
        { injector: this.injector },
      );
    };
  }
  protected cancelGesture() {
    this.swipe = undefined;
    if (this.swipeFrame != null) cancelAnimationFrame(this.swipeFrame);
    this.swipeFrame = undefined;
    this.swipeAnimation?.cancel();
    this.swipeAnimation = undefined;
    this.swipeOffset = 0;
    this.previewTileCount.set(0);
    this.packTrack()?.nativeElement.style.removeProperty('transform');
    this.cancelHold();
  }
  protected cancelHold() {
    clearTimeout(this.hold?.timer);
    this.hold = undefined;
  }
  protected showMenu(sticker: StickerSummary, event: Event, packId?: SnowflakeID) {
    event.preventDefault();
    if (!this.selectable() || this.previewTileCount()) return;
    this.cancelGesture();
    this.longPressed = true;
    this.menu.set({ sticker, packId, event });
  }
  protected async openStickerPreview(popover: IonPopover) {
    const menu = this.menu();
    if (!menu || !(await popover.dismiss()) || this.destroyRef.destroyed) return;
    const { sticker, packId } = menu;
    if (!this.stickerPreview(sticker.id, packId)) return;
    const stickerPath = `/sticker/${decodeId(sticker.id)}`;
    const path = packId == null ? stickerPath : `/stickers/${decodeId(packId)}${stickerPath}`;
    return this.router.navigateByUrl(path, { state: { stickerPreviewPath: path } });
  }
  stickerPreview(stickerId: SnowflakeID, packId?: SnowflakeID): StickerPreview | undefined {
    const result = this.search.results()?.find((item) => item.id === stickerId);
    if (result)
      return {
        sticker: result,
        sourcePackId: result.packId,
        recordUsage: (selected) => {
          if (!this.destroyRef.destroyed) this.recordUsage(selected, result.packId ?? null);
        },
      };
    const content = this.contents().get(packId);
    const sticker = content?.stickers.find((item) => item.id === stickerId);
    if (!content || !sticker) return undefined;
    return {
      sticker,
      pack: 'id' in content ? content : undefined,
      recordUsage: (selected) => {
        if (!this.destroyRef.destroyed) this.recordUsage(selected, packId ?? null);
      },
    };
  }
  protected async toggleFavorite() {
    const sticker = this.menu()?.sticker;
    if (!sticker) return;
    this.menu.set(undefined);
    await this.favorite(sticker);
  }
}
