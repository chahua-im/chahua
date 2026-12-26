import { afterRenderEffect, Component, ElementRef, input, linkedSignal, signal, viewChild } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';

@Component({
  selector: 'app-profile-description',
  imports: [TranslocoPipe],
  template: `
    @if (text(); as description) {
      <div class="label">{{ label() | transloco }}</div>
      <div #copy class="copy" [class.collapsed]="!expanded()">{{ description }}</div>
      @if (overflow()) {
        <button type="button" (click)="expanded.set(!expanded())">
          {{ (expanded() ? 'messages.message.collapseText' : 'messages.message.expandText') | transloco }}
        </button>
      }
    } @else {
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
      padding-block: 13px;
    }
    .label {
      font-size: var(--app-font-caption);
      color: var(--ion-color-medium);
    }
    .copy {
      margin-top: 5px;
      white-space: pre-line;
      overflow-wrap: anywhere;
      line-height: 1.55;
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
  readonly label = input.required<string>();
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
        const measure = () => this.overflow.set(el.scrollHeight > el.clientHeight);
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        cleanup(() => observer.disconnect());
        measure();
      },
    });
  }
}
