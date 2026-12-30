import { afterRenderEffect, Component, ElementRef, input, linkedSignal, signal, viewChild } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';

@Component({
  selector: 'app-profile-description',
  imports: [TranslocoPipe],
  template: `
    @if (customStatus(); as status) {
      <div class="custom-status">{{ status }}</div>
    }
    @if (text(); as description) {
      @if (label(); as key) {
        <div class="label">{{ key | transloco }}</div>
      }
      <div #copy class="copy" [class.collapsed]="!expanded()">{{ description }}</div>
      @if (overflow()) {
        <button type="button" (click)="expanded.set(!expanded())">
          {{ (expanded() ? 'messages.message.collapseText' : 'messages.message.expandText') | transloco }}
        </button>
      }
    } @else if (!customStatus()) {
      <div class="label"><span class="skeleton-line" style="width: 4em"></span></div>
      <div class="copy">
        <span class="skeleton-line"></span>
        <span class="skeleton-line" style="width: 65%"></span>
      </div>
    }
  `,
  styles: `
    :host {
      width: 100%;
      min-width: 0;
      padding-block: 13px;
      overflow-wrap: anywhere;
    }
    .custom-status {
      font-size: calc(var(--app-font-body) + 1px);
      line-height: calc(var(--app-line-body) + 1px);
      font-weight: 600;
      white-space: pre-line;
    }
    .label {
      margin-bottom: 5px;
      font-size: var(--app-font-caption);
      color: var(--ion-color-medium);
    }
    .custom-status + .copy {
      margin-top: 4px;
    }
    .copy {
      white-space: pre-line;
      line-height: 1.55;
    }
    :host(.intro) .copy {
      color: color-mix(in srgb, currentColor 80%, var(--ion-color-light));
    }
    .collapsed {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      overflow: hidden;
    }
    button {
      background: transparent;
      font: inherit;
      color: var(--ion-color-primary);
      margin-top: 4px;
    }
  `,
})
export class ProfileDescription {
  readonly label = input<string>();
  readonly customStatus = input<string>();
  readonly text = input<string>();
  protected readonly expanded = linkedSignal({ source: this.text, computation: () => false });
  protected readonly overflow = signal(false);
  private readonly copy = viewChild<ElementRef<HTMLElement>>('copy');

  constructor() {
    afterRenderEffect({
      read: (cleanup) => {
        this.text();
        const el = this.copy()?.nativeElement;
        if (!el || this.expanded()) return;
        // WebKit can round the two heights 1px apart at fractional zoom.
        const measure = () => this.overflow.set(el.scrollHeight > el.clientHeight + 1);
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        cleanup(() => observer.disconnect());
        measure();
      },
    });
  }
}
