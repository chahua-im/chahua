import { Component } from '@angular/core';

@Component({
  selector: 'app-downloading-icon',
  template: `
    <svg
      width="1em"
      height="1em"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M7 8h-.5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2H17" />
      <path class="arrow" d="M12 2v11m-3.5-3.5L12 13l3.5-3.5" />
    </svg>
  `,
  styles: `
    :host {
      display: inline-flex;
      flex: none;
    }
    .arrow {
      animation: download 1.1s ease-in-out infinite;
    }
    @keyframes download {
      0% {
        opacity: 0;
        transform: translateY(-8%);
      }
      15%,
      65% {
        opacity: 1;
      }
      100% {
        opacity: 0;
        transform: translateY(25%);
      }
    }
  `,
})
export class DownloadingIcon {}
