import { computed, DestroyRef, effect, inject, signal, untracked } from '@angular/core';
import type { IonSearchbar } from '@ionic/angular';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import type { StickerSearchItem } from '../../../generated/rpc-models';
import type { SnowflakeID, StickerSummary } from '../../../generated/models';
import { SessionStore } from '../../session/session-store';
import { AccountStorage, AccountStore } from '../../storage/account-storage';
import { withFavoriteFlags } from '../sticker-updates';

const maxEmojiTerms = 64;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function limitEmojiTerms(value: string) {
  if (value.length <= maxEmojiTerms) return value;
  const terms = new Set<string>();
  for (const { segment, index } of graphemes.segment(value)) {
    // Plain digits, # and * only become emoji as part of a keycap sequence.
    if (!/\p{Emoji}/u.test(segment) || /^[0-9#*]$/u.test(segment)) continue;
    terms.add(segment.replaceAll('\ufe0f', ''));
    if (terms.size > maxEmojiTerms) return value.slice(0, index);
  }
  return value;
}

async function keywordEmojis(q: string) {
  // Direct emoji queries are segmented by the server and need no dictionary.
  if (!/[\p{Letter}\p{Number}]/u.test(q)) return [];
  const { default: catalog } = await import('../emoji-picker/picker-emojis.generated.json');
  const word = q.toLowerCase();
  return catalog.emojis
    .filter(({ keywords }) => keywords.includes(word))
    .slice(0, maxEmojiTerms)
    .map(({ char }) => char);
}

interface SearchRequest {
  q: string;
  refresh: boolean;
}

/** Local to one picker. An empty query shows shortcuts, undefined closes search. */
export class StickerSearch {
  private readonly api = inject(RpcApi);
  private readonly storage = inject(AccountStorage);
  private readonly session = inject(SessionStore);
  private readonly uid = computed(() => this.session.user()?.uid);
  readonly recent = computed(() => this.storage.read(AccountStore.Usage, 'recentStickerSearches', []));
  readonly query = signal<string | undefined>(undefined);
  readonly open = computed(() => this.query() != null);
  readonly results = signal<StickerSearchItem[] | undefined>(undefined);
  private readonly pending = new Map<string, SearchRequest>();
  private readonly active = signal<SearchRequest | undefined>(undefined);
  private readonly term = computed(() => this.query()?.trim() ?? '');
  readonly loading = computed(() => this.active()?.q === this.term());
  readonly canSubmit = computed(() => !!this.term() && !this.loading());
  readonly error = signal(false);
  private timer?: ReturnType<typeof setTimeout>;
  readonly stale = signal(true);

  constructor(
    private readonly resetScroll: () => void,
    private readonly beginRead: () => Map<SnowflakeID, StickerSummary>,
    private readonly endRead: (overrides: Map<SnowflakeID, StickerSummary>) => void,
    private readonly interacted: () => void,
  ) {
    effect(() => {
      this.uid();
      untracked(() => this.change(undefined));
    });
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.timer);
      this.active.set(undefined);
      this.pending.clear();
    });
  }

  input(bar: IonSearchbar, value = bar.value ?? '', event?: Event) {
    if (event instanceof InputEvent && event.isComposing) return;
    this.interacted();
    const limited = limitEmojiTerms(value);
    if (limited !== value) bar.value = limited;
    this.change(limited);
  }

  change(value: string | undefined) {
    const previous = this.term();
    this.query.set(value);
    const q = value?.trim();
    if (q && q === previous) return;
    clearTimeout(this.timer);
    this.error.set(false);
    this.stale.set(true);
    if (!q) {
      if (value == null) this.pending.clear();
      this.active.set(undefined);
      this.results.set(undefined);
      this.resetScroll();
    }
  }

  key(event: KeyboardEvent) {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.repeat) return;
    event.preventDefault();
    this.submit();
  }

  submit(term?: string) {
    if (term != null) this.change(term);
    this.interacted();
    this.runSearch();
  }

  private runSearch() {
    if (!this.canSubmit()) return;
    clearTimeout(this.timer);
    this.error.set(false);
    const q = this.term();
    // Reuse a pending request even after clearing the field or submitting another term.
    const pending = this.pending.get(q);
    if (pending) this.active.set(pending);
    else void this.load(q);
  }

  // Only refresh submitted searches. Pack updates must never submit the draft.
  refresh() {
    for (const request of this.pending.values()) request.refresh = true;
    if (!this.active() && !this.stale()) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.runSearch(), 250);
    }
  }

  excludeSource(matches: (item: StickerSearchItem) => boolean) {
    this.results.update((items) =>
      items?.flatMap((item) => {
        if (!matches(item)) return [item];
        return item.isFavorited ? [{ ...item, packId: undefined }] : [];
      }),
    );
  }

  clearRecent() {
    this.storage.set(AccountStore.Usage, 'recentStickerSearches', undefined);
  }

  private async load(q: string) {
    const uid = this.uid();
    const request = { q, refresh: false };
    this.pending.set(q, request);
    this.active.set(request);
    const current = () => this.active() === request && uid === this.uid();
    const usable = () => current() && this.term() === q && !request.refresh;
    try {
      const emojis = await keywordEmojis(q);
      if (!usable()) return;
      const overrides = this.beginRead();
      try {
        const { stickers } = await firstValueFrom(this.api.stickers.search({ q, emojis, limit: 40, offset: 0 }));
        if (!usable()) return;
        this.results.set(withFavoriteFlags(stickers, overrides));
      } finally {
        this.endRead(overrides);
      }
      if (this.stale()) {
        this.resetScroll();
        this.stale.set(false);
        this.storage.set(
          AccountStore.Usage,
          'recentStickerSearches',
          [q, ...this.recent().filter((term) => term !== q)].slice(0, 8),
        );
      }
    } catch {
      if (!usable()) return;
      if (this.stale()) this.results.set(undefined);
      this.error.set(true);
    } finally {
      if (this.pending.get(q) === request) this.pending.delete(q);
      if (current()) {
        this.active.set(undefined);
        if (request.refresh && this.term() === q) this.runSearch();
      }
    }
  }
}
