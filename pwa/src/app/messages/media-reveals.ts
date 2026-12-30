import { computed, inject, linkedSignal, Service } from '@angular/core';
import type { SnowflakeID } from '../api/snowflake-id';
import { SessionStore } from '../session/session-store';

type Media = { id?: SnowflakeID; url: string; spoilered?: boolean };

// Only explicit reveals survive navigation. Never put them in history or persistent storage.
@Service()
export class MediaReveals {
  private readonly session = inject(SessionStore);
  private readonly uid = computed(() => this.session.user()?.uid);
  private readonly revealed = linkedSignal({ source: this.uid, computation: () => new Set<string>() });

  masked(messageId: SnowflakeID | undefined, item: Media) {
    return !!item.spoilered && !this.revealed().has(this.key(messageId, item));
  }

  reveal(messageId: SnowflakeID | undefined, item: Media) {
    this.revealed.update((keys) => new Set(keys).add(this.key(messageId, item)));
  }

  confirmUpload(url: string, messageId: SnowflakeID, item: Media) {
    if (item.spoilered && this.revealed().has(url)) this.reveal(messageId, item);
  }

  private key(messageId: SnowflakeID | undefined, item: Media) {
    return messageId != null && item.id != null ? messageId + '/' + item.id : item.url;
  }
}
