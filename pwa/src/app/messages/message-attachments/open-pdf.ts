import { Directive, effect, inject, input, signal } from '@angular/core';
import { translateSignal } from '@jsverse/transloco';
import { Localization } from '../../i18n/localization';

@Directive({
  selector: 'a[appOpenPdf]',
  exportAs: 'openPdf',
  host: { '(click)': 'open($event)' },
})
export class OpenPdf {
  readonly appOpenPdf = input<string>();
  readonly pdfSize = input<number>();
  readonly loading = signal(false);
  readonly failed = signal(false);
  private readonly opening = translateSignal('messages.media.pdfOpening');
  private readonly locale = inject(Localization).locale;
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
      const { progress, percentage } = this.showProgress(tab.document);
      const response = await fetch(url, { credentials: 'omit', signal: request.signal });
      if (!response.ok) throw new Error('PDF attachment unavailable');
      const file = await this.readFile(response, progress, percentage);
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

  private showProgress(document: Document) {
    document.documentElement.lang = this.locale();
    document.title = this.opening();

    const viewport = document.createElement('meta');
    viewport.name = 'viewport';
    viewport.content = 'width=device-width, initial-scale=1';
    const style = document.createElement('style');
    style.textContent = `
      :root {
        color-scheme: light dark;
      }
      body {
        box-sizing: border-box;
        display: grid;
        place-items: center;
        min-block-size: 100dvh;
        margin: 0;
        padding: 1.5rem;
        font: 1rem/1.5 system-ui, sans-serif;
      }
      main {
        display: grid;
        gap: 0.75rem;
        inline-size: min(100%, 20rem);
        text-align: center;
      }
      p {
        margin: 0;
        font-size: 1.25rem;
        font-weight: 600;
      }
      progress {
        inline-size: 100%;
        block-size: 0.75rem;
      }
      span {
        min-block-size: 1.5em;
        font-size: 0.9375rem;
        font-variant-numeric: tabular-nums;
      }
    `;
    document.head.append(viewport, style);

    const content = document.createElement('main');
    const status = document.createElement('p');
    status.textContent = document.title;
    const progress = document.createElement('progress');
    const percentage = document.createElement('span');
    content.append(status, progress, percentage);
    document.body.replaceChildren(content);
    return { progress, percentage };
  }

  private readFile(response: Response, progress: HTMLProgressElement, percentage: HTMLSpanElement) {
    const encoding = response.headers.get('Content-Encoding');
    const responseSize =
      encoding == null || encoding === 'identity' ? Number(response.headers.get('Content-Length')) : 0;
    const total = this.pdfSize() || responseSize;
    if (!response.body || !Number.isSafeInteger(total) || total <= 0) return response.blob();

    const format = new Intl.NumberFormat(this.locale(), { style: 'percent' });
    progress.max = 100;
    progress.value = 0;
    percentage.textContent = format.format(0);
    let received = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received <= total) {
            const value = Math.floor((received / total) * 100);
            if (value !== progress.value) {
              progress.value = value;
              percentage.textContent = format.format(value / 100);
            }
          } else if (progress.hasAttribute('value')) {
            progress.removeAttribute('value');
            percentage.textContent = '';
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body).blob();
  }
}
