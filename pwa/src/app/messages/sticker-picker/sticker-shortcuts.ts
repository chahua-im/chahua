import { computed, inject, Service, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { StickerSummary } from '../../../generated/models';
import { RpcApi } from '../../../generated/rpc-api';
import { extractEmojiSequences } from '../../settings/emoji-sequences';
import { PickerRecents } from '../emoji-picker/picker-preferences';

// Defer similar reactions until other choices have had a chance to appear.
const reactions = ['😀😃😄😁😆😅😂🤣😹', '🥲😢😭😿', '😠😡🤬😤', '😍🥰😘😻', '😯😮😲😱'];
const key = (emoji: string) => emoji.replaceAll('\ufe0f', '');

@Service()
export class StickerShortcuts {
  private readonly api = inject(RpcApi);
  private readonly recents = inject(PickerRecents);
  private readonly candidates = signal<readonly string[] | undefined>(undefined);
  private expiresAt = 0;
  readonly loading = signal(false);
  readonly initialLoad = computed(() => this.loading() && !this.candidates());

  async refresh() {
    if (this.loading() || Date.now() < this.expiresAt) return;
    this.loading.set(true);
    try {
      const { emojis, maxAgeSeconds } = await firstValueFrom(this.api.stickers.searchShortcuts());
      this.candidates.set(emojis);
      this.expiresAt = Date.now() + maxAgeSeconds * 1000;
    } catch {
      // Keep the last public list through disconnects.
      this.candidates.update((current) => current ?? []);
      this.expiresAt = Date.now() + 60_000;
    } finally {
      this.loading.set(false);
    }
  }

  select(favorites: readonly StickerSummary[]) {
    const ranked = this.candidates();
    if (!ranked) return [];
    const pool = ranked.length ? ranked : favorites.flatMap((item) => extractEmojiSequences(item.emoji));
    const available = new Map(pool.map((emoji) => [key(emoji), emoji]));
    const picks: string[] = [];
    for (const { char } of this.recents.recents()) {
      const emoji = available.get(key(char));
      if (!emoji) continue;
      picks.push(emoji);
      available.delete(key(char));
      if (picks.length === 4) break;
    }
    const group = (emoji: string) => reactions.find((set) => set.includes(emoji)) ?? emoji;
    const used = new Set(picks.map(group));
    const deferred: string[] = [];
    for (const emoji of available.values()) {
      const reaction = group(emoji);
      if (used.has(reaction)) deferred.push(emoji);
      else picks.push(emoji);
      used.add(reaction);
      if (picks.length === 12) break;
    }
    return picks.concat(deferred).slice(0, 12);
  }
}
