import { ModalButton } from '../../ui/modal-button';
import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonLabel,
  IonProgressBar,
  IonSearchbar,
  IonSegment,
  IonSegmentButton,
  IonSpinner,
  IonTitle,
  IonToast,
  IonToolbar,
  type InfiniteScrollCustomEvent,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  StickerPackVisibility,
  StickerPackSort,
  type SnowflakeID,
  type StickerPackDiscoveryItem,
  type StickerPackChangedPayload,
} from '../../../generated/models';
import { decodeId } from '../../api/snowflake-id';
import { Localization } from '../../i18n/localization';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { fillScrollViewport } from '../../scrolling/fill-scroll-viewport';
import { SessionStore } from '../../session/session-store';
import { StickerPreferences } from '../../settings/sticker-preferences';
import { StickerEditor, type StickerEditorValue } from '../../settings/sticker-editor/sticker-editor';
import { LoadError } from '../../ui/load-error/load-error';
import { StickerMedia } from '../sticker-media';
import { applyPackChange, StickerUpdates } from '../sticker-updates';

@Component({
  selector: 'app-sticker-discovery',
  host: { class: 'ion-page' },
  templateUrl: './sticker-discovery.html',
  styleUrl: './sticker-discovery.scss',
  imports: [
    ModalButton,
    StickerEditor,
    StickerMedia,
    RouterLink,
    ContentScrollbars,
    LoadError,
    TranslocoPipe,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonLabel,
    IonProgressBar,
    IonSearchbar,
    IonSegment,
    IonSegmentButton,
    IonSpinner,
    IonTitle,
    IonToast,
    IonToolbar,
  ],
})
export class StickerDiscovery {
  protected readonly panels = inject(PanelNavigation);
  protected readonly query = signal('');
  protected readonly sort = signal(StickerPackSort.trending);
  protected readonly Sort = StickerPackSort;
  protected readonly decodeId = decodeId;
  protected readonly packs = signal<StickerPackDiscoveryItem[]>([]);
  protected readonly loading = signal(false);
  protected readonly loaded = signal(false);
  protected readonly error = signal(false);
  protected readonly loadingMore = signal(false);
  protected readonly recentWindowDays = signal(30);
  protected readonly adding = signal(new Set<SnowflakeID>());
  protected readonly addFailed = signal(false);
  protected readonly createOpen = signal(false);
  protected readonly creating = signal(false);
  protected readonly createFailed = signal(false);
  private readonly editor = viewChild(StickerEditor);
  private readonly router = inject(Router);
  private readonly api = inject(RpcApi);
  private readonly session = inject(SessionStore);
  private readonly uid = computed(() => this.session.user()?.uid);
  private readonly updates = inject(StickerUpdates);
  private readonly preferences = inject(StickerPreferences);
  private readonly destroy = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly content = viewChild(IonContent);
  private readonly subscriptionOverrides = new Map<SnowflakeID, boolean>();
  private readonly changes = new Map<SnowflakeID, StickerPackChangedPayload>();
  private readonly deleted = new Set<SnowflakeID>();
  private version = 0;
  private readonly displayedQuery = signal('');
  protected readonly displayedSort = signal(StickerPackSort.trending);
  private readonly displayedOffset = signal<number | undefined>(undefined);
  protected readonly matchesDisplayed = computed(
    () => this.query().trim() === this.displayedQuery() && this.sort() === this.displayedSort(),
  );
  protected readonly nextOffset = computed(() => (this.matchesDisplayed() ? this.displayedOffset() : undefined));
  private readonly statsTime = signal(0);
  private readonly locale = inject(Localization).locale;
  private readonly relativeTime = computed(() => new Intl.RelativeTimeFormat(this.locale(), { numeric: 'auto' }));

  protected changeSort(value: string | number | undefined) {
    if (value === StickerPackSort.latest || value === StickerPackSort.trending || value === StickerPackSort.subscribers)
      this.sort.set(value);
  }

  protected createdAgo(createdAt: string) {
    const minutes = Math.max(0, Math.floor((this.statsTime() - Date.parse(createdAt)) / 60000));
    const format = this.relativeTime();
    if (!minutes) return format.format(0, 'second');
    if (minutes < 60) return format.format(-minutes, 'minute');
    if (minutes < 1440) return format.format(-Math.floor(minutes / 60), 'hour');
    return format.format(-Math.floor(minutes / 1440), 'day');
  }

  constructor() {
    fillScrollViewport(
      this.loading,
      this.error,
      this.nextOffset,
      () => this.load(true),
      computed(() => this.packs().length),
    );
    this.updates.remote.pipe(takeUntilDestroyed()).subscribe((change) => {
      if (this.loading()) this.changes.set(change.packId, change);
      this.packs.update((packs) =>
        packs.flatMap((pack) => (pack.id === change.packId ? this.applyChange(pack, change) : [pack])),
      );
    });
    this.updates.reconnect.pipe(takeUntilDestroyed()).subscribe(() => void this.load());
    this.updates.membership.pipe(takeUntilDestroyed()).subscribe(({ packId, isSubscribed }) => {
      if (isSubscribed) this.setSubscribed(packId, true);
    });
    this.updates.subscribed.pipe(takeUntilDestroyed()).subscribe((pack) => this.setSubscribed(pack.id, true));
    this.updates.removed.pipe(takeUntilDestroyed()).subscribe(({ id, deleted }) => {
      if (deleted) {
        this.deleted.add(id);
        this.packs.update((packs) => packs.filter((pack) => pack.id !== id));
      } else this.setSubscribed(id, false);
    });
    effect(() => {
      this.uid();
      untracked(() => {
        ++this.version;
        this.packs.set([]);
        this.displayedOffset.set(undefined);
        this.loaded.set(false);
        this.error.set(false);
        this.adding.set(new Set());
        this.addFailed.set(false);
        this.createOpen.set(false);
        this.creating.set(false);
        this.createFailed.set(false);
        this.subscriptionOverrides.clear();
        this.deleted.clear();
      });
    });
    effect(() => {
      const uid = this.uid();
      this.query();
      this.sort();
      untracked(() => {
        if (uid != null) void this.load();
        else this.loading.set(false);
      });
    });
  }

  private applyChange(pack: StickerPackDiscoveryItem, change: StickerPackChangedPayload) {
    if (change.deleted || change.visibility === StickerPackVisibility.private || !change.stickerCount) return [];
    return [{ ...applyPackChange(pack, change), previewStickers: change.previewStickers }];
  }

  protected createPack() {
    this.createFailed.set(false);
    this.createOpen.set(true);
  }

  protected async savePack({ name }: StickerEditorValue) {
    if (this.creating() || !name.trim()) return;
    const uid = this.uid();
    this.creating.set(true);
    this.createFailed.set(false);
    try {
      const pack = await firstValueFrom(this.api.stickers.createPack({ name: name.trim() }));
      if (this.uid() !== uid) return;
      this.updates.changed.next({ ...pack, stickers: [] });
      this.preferences.upsertPackOrderItem({ stickerPackId: pack.id, lastUsedOn: Date.now() });
      if (this.destroy.destroyed) return;
      await this.editor()?.dismiss();
      if (this.destroy.destroyed || this.uid() !== uid) return;
      this.createOpen.set(false);
      await this.router.navigate(['/settings/stickers', decodeId(pack.id)]);
    } catch {
      if (!this.destroy.destroyed && this.uid() === uid) this.createFailed.set(true);
    } finally {
      if (!this.destroy.destroyed && this.uid() === uid) this.creating.set(false);
    }
  }

  protected async more(event: InfiniteScrollCustomEvent) {
    try {
      await this.load(true);
    } finally {
      await event.target.complete();
    }
  }

  protected async load(more = false) {
    const uid = this.uid();
    const q = this.query().trim();
    const sort = this.sort();
    const changedQuery = !this.matchesDisplayed();
    let offset = more ? this.nextOffset() : 0;
    if (offset == null || (more && this.loading())) return;
    const version = ++this.version;
    const refreshing = !more && !changedQuery && this.loaded();
    // A reconnect refreshes the visible ranking to its previous depth.
    const refreshDepth = refreshing ? this.packs().length : 0;
    // Only changes overlapping this read override the server's subscription snapshot.
    this.subscriptionOverrides.clear();
    for (const id of this.adding()) this.subscriptionOverrides.set(id, true);
    this.deleted.clear();
    this.changes.clear();
    this.loadingMore.set(more);
    this.loading.set(true);
    this.error.set(false);
    try {
      const rows: StickerPackDiscoveryItem[] = [];
      let page;
      do {
        page = await firstValueFrom(
          this.api.stickers
            .listPacks({ q: q || undefined, sort, limit: 20, offset })
            .pipe(takeUntilDestroyed(this.destroy)),
        );
        if (version !== this.version || this.uid() !== uid || this.destroy.destroyed) return;
        rows.push(...page.packs);
        offset += page.packs.length;
      } while (page.hasMore && offset < refreshDepth);
      const packs = rows
        .filter((pack) => !this.deleted.has(pack.id))
        .flatMap((pack) => {
          const change = this.changes.get(pack.id);
          return change ? this.applyChange(pack, change) : [pack];
        })
        .map((pack) => ({
          ...pack,
          isSubscribed: this.subscriptionOverrides.get(pack.id) ?? pack.isSubscribed,
        }));
      // Rankings can shift between pages. Keep one card per ID and advance by raw rows.
      const merged = new Map((more ? this.packs() : []).map((pack) => [pack.id, pack]));
      for (const pack of packs) merged.set(pack.id, pack);
      this.packs.set([...merged.values()]);
      this.displayedOffset.set(!q && page.hasMore ? offset : undefined);
      this.recentWindowDays.set(page.recentWindowDays);
      this.loaded.set(true);
      this.displayedQuery.set(q);
      this.displayedSort.set(sort);
      this.statsTime.set(Date.parse(page.statsUpdatedAt));
    } catch {
      if (!refreshing && version === this.version && this.uid() === uid && !this.destroy.destroyed)
        this.error.set(true);
    } finally {
      if (version === this.version && this.uid() === uid && !this.destroy.destroyed) {
        this.loading.set(false);
        this.loadingMore.set(false);
        if (changedQuery)
          afterNextRender(
            () => {
              if (version === this.version) void this.content()?.scrollToTop(0);
            },
            { injector: this.injector },
          );
        else if (refreshing && this.nextOffset() != null)
          afterNextRender(() => void this.continueAtBottom(version), { injector: this.injector });
      }
    }
  }

  panelResume() {
    // A refresh can finish while the details panel hides the scroll viewport.
    if (!this.loading() && !this.error() && this.nextOffset() != null) void this.continueAtBottom(this.version);
  }

  // Ionic may have emitted its last scroll event while the refresh was still loading.
  private async continueAtBottom(version: number) {
    const scroll = await this.content()?.getScrollElement();
    if (version !== this.version || this.destroy.destroyed || !scroll?.clientHeight) return;
    if (scroll.scrollHeight - scroll.scrollTop <= scroll.clientHeight + 1) await this.load(true);
  }

  private setSubscribed(id: SnowflakeID, isSubscribed: boolean) {
    this.subscriptionOverrides.set(id, isSubscribed);
    this.packs.update((packs) => packs.map((pack) => (pack.id === id ? { ...pack, isSubscribed } : pack)));
  }

  protected async add(pack: StickerPackDiscoveryItem) {
    if (pack.isSubscribed || this.adding().has(pack.id)) return;
    const uid = this.uid();
    this.adding.update((ids) => new Set(ids).add(pack.id));
    this.setSubscribed(pack.id, true);
    this.addFailed.set(false);
    try {
      await firstValueFrom(this.updates.subscribeToPack(pack.id));
      if (this.uid() !== uid) return;
      this.preferences.upsertPackOrderItem({ stickerPackId: pack.id, lastUsedOn: Date.now() });
      this.updates.subscribed.next({ ...pack, isSubscribed: true });
    } catch {
      if (this.uid() !== uid || this.destroy.destroyed) return;
      this.setSubscribed(pack.id, false);
      this.addFailed.set(true);
    } finally {
      if (this.uid() === uid && !this.destroy.destroyed)
        this.adding.update((ids) => new Set([...ids].filter((id) => id !== pack.id)));
    }
  }
}
