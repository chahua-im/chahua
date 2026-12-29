import { Component, input, resource } from '@angular/core';
import { IonContent, IonSpinner } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { LoadError } from '../../ui/load-error/load-error';

const TEXT_PREVIEW_BYTES = 128 * 1024;

@Component({
  selector: 'app-text-file-preview',
  imports: [ContentScrollbars, IonContent, IonSpinner, LoadError, TranslocoPipe],
  template: `
    <ion-content appScrollbars class="ion-padding">
      @if (preview.hasValue()) {
        @if (preview.value().truncated) {
          <p class="truncated">{{ 'messages.media.textTruncated' | transloco }}</p>
        }
        <pre>{{ preview.value().text }}</pre>
      } @else if (preview.error()) {
        <app-load-error
          class="ion-padding"
          [message]="'messages.media.textLoadFailed' | transloco"
          (retry)="preview.reload()"
        />
      } @else {
        <div class="loading-status"><ion-spinner /></div>
      }
    </ion-content>
  `,
  styles: `
    :host {
      display: block;
      flex: 1;
      min-height: 0;
      margin-top: calc(56px + var(--ion-safe-area-top, 0px));
    }
    :host-context(ion-app:has(app-download-bar section)) ion-content {
      --padding-bottom: calc(min(30dvh, 12rem) + 64px);
    }
    pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .truncated {
      color: var(--ion-color-medium);
      margin-top: 0;
    }
  `,
})
export class TextFilePreview {
  readonly url = input.required<string>();
  protected readonly preview = resource({
    params: () => this.url(),
    loader: async ({ params, abortSignal }) => {
      const response = await fetch(params, {
        credentials: 'omit',
        signal: AbortSignal.any([abortSignal, AbortSignal.timeout(30_000)]),
      });
      if (!response.ok || !response.body) throw new Error('Text attachment unavailable');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let remaining = TEXT_PREVIEW_BYTES;
      let text = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return { text: text + decoder.decode(), truncated: false };
          text += decoder.decode(value.subarray(0, remaining), { stream: true });
          if (value.length > remaining) return { text, truncated: true };
          remaining -= value.length;
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    },
  });
}
