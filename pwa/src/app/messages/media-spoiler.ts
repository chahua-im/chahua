import { afterNextRender, Component, DestroyRef, ElementRef, inject, input, viewChild } from '@angular/core';
import { SpoilerParticles } from '../markdown/spoiler-particles';
import { VideoPreview } from './video-preview';

@Component({
  selector: 'app-media-spoiler',
  imports: [VideoPreview],
  template: `
    @if (url(); as src) {
      @if (video()) {
        <video appVideoPreview [src]="src" muted playsinline preload="metadata"></video>
      } @else {
        <img [src]="src" loading="lazy" decoding="async" draggable="false" />
      }
    }
    <canvas #particles></canvas>
  `,
  styles: `
    :host {
      position: absolute;
      inset: 0;
      overflow: hidden;
      container-type: size;
      background: var(--ion-color-medium);
      color: white;
    }
    img,
    video,
    canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    }
    img,
    video {
      object-fit: cover;
      filter: blur(64px);
      filter: blur(max(26px, 16cqmax));
      opacity: 0.75;
    }
    canvas {
      background: rgb(0 0 0 / 24%);
    }
  `,
})
export class MediaSpoiler {
  readonly url = input<string>();
  readonly video = input(false);
  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('particles');

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      const particles = new SpoilerParticles(host, this.canvas().nativeElement);
      destroy.onDestroy(() => particles.destroy());
    });
  }
}
