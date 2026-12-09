import { Directive, effect, input, signal } from '@angular/core';
import { translateSignal } from '@jsverse/transloco';

@Directive({
  selector: 'a[appOpenPdf]',
  exportAs: 'openPdf',
  host: { '(click)': 'open($event)' },
})
export class OpenPdf {
  readonly appOpenPdf = input<string>();
  readonly loading = signal(false);
  readonly failed = signal(false);
  private readonly opening = translateSignal('messages.media.pdfOpening');
  private request?: AbortController;

  constructor() {
    effect((onCleanup) => {
      this.appOpenPdf();
      this.failed.set(false);
      onCleanup(() => this.request?.abort());
    });
  }

  protected async open(event: MouseEvent) {
    const url = this.appOpenPdf();
    if (!url) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.loading()) return;

    // Open while the click still grants permission to create a new tab.
    const tab = window.open('', '_blank');
    this.failed.set(!tab);
    if (!tab) return;

    const request = (this.request = new AbortController());
    this.loading.set(true);
    let objectUrl: string | undefined;
    // A completed PDF belongs to its browser tab and survives removal of the file card.
    const watchTab = window.setInterval(() => {
      if (!tab.closed) return;
      window.clearInterval(watchTab);
      request.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }, 1000);
    try {
      tab.opener = null;
      tab.document.title = this.opening();
      tab.document.body.textContent = this.opening();
      const response = await fetch(url, { credentials: 'omit', signal: request.signal });
      if (!response.ok) throw new Error('PDF attachment unavailable');
      const file = await response.blob();
      if ((await file.slice(0, 5).text()) !== '%PDF-') throw new Error('Invalid PDF header');
      if (tab.closed || request.signal.aborted || this.appOpenPdf() !== url) return;
      const previewUrl = URL.createObjectURL(file.slice(0, file.size, 'application/pdf'));
      try {
        tab.location.replace(previewUrl);
        objectUrl = previewUrl;
      } finally {
        if (!objectUrl) URL.revokeObjectURL(previewUrl);
      }
    } catch {
      if (!request.signal.aborted) this.failed.set(true);
    } finally {
      this.request = undefined;
      this.loading.set(false);
      if (!objectUrl) {
        tab.close();
        window.clearInterval(watchTab);
      }
    }
  }
}
