import { Component, input } from '@angular/core';
import type { StickersStickerMediaResponse } from '../../generated/models';
import { MediaLoaded } from './media-loaded';

@Component({
  selector: 'app-sticker-media',
  imports: [MediaLoaded],
  template: `
    @let file = media();
    @if (file.contentType.startsWith('video/')) {
      <video appMediaLoaded [src]="file.url" autoplay loop [muted]="true" playsinline preload="metadata"></video>
    } @else {
      <img appMediaLoaded [src]="file.url" [loading]="eager() ? 'eager' : 'lazy'" decoding="async" />
    }
    <span class="skeleton-block sticker-media-skeleton"></span>
  `,
  styles: `
    :host {
      display: block;
      position: relative;
      pointer-events: none;
    }
    img,
    video,
    .sticker-media-skeleton {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
    }
    img,
    video {
      object-fit: contain;
    }
    .sticker-media-skeleton {
      border-radius: 8px;
    }
    :host(:not(.immediate-skeleton)) .sticker-media-skeleton {
      visibility: hidden;
      animation:
        skeleton-pulse 1.4s ease-in-out 150ms infinite,
        reveal-sticker-skeleton 0s 150ms forwards;
    }
    .loaded + .sticker-media-skeleton {
      display: none;
    }
    @keyframes reveal-sticker-skeleton {
      to {
        visibility: visible;
      }
    }
  `,
})
export class StickerMedia {
  readonly media = input.required<StickersStickerMediaResponse>();
  readonly eager = input(false);
}
