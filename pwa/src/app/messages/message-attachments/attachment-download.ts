import { signal } from '@angular/core';

interface Downloadable {
  url: string;
  fileName?: string;
}

export function attachmentDownload(onFailure: () => void) {
  const pending = signal<readonly Downloadable[]>([]);

  async function start(event: MouseEvent, item: Downloadable) {
    // Keep native links for unnamed previews (avatars) and same-origin files.
    if (!item.fileName || new URL(item.url, document.baseURI).origin === location.origin) return;
    event.preventDefault();
    if (pending().includes(item)) return;
    pending.update((items) => [...items, item]);
    try {
      // Browsers ignore the download attribute on cross-origin storage URLs.
      const response = await fetch(item.url, { credentials: 'omit' });
      if (!response.ok) throw new Error('Attachment unavailable');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = item.fileName;
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      link.click();
    } catch {
      onFailure();
    } finally {
      pending.update((items) => items.filter((current) => current !== item));
    }
  }

  return { pending: pending.asReadonly(), start };
}
