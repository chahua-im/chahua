import { Component } from '@angular/core';

@Component({
  selector: 'app-parent-chat-icon',
  template: `
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M20 10V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h2v4l4-4h2" />
      <path d="M21 21v-5a3 3 0 0 0-3-3h-6m3-3-3 3 3 3" />
    </svg>
  `,
  styles: `
    :host {
      display: inline-flex;
    }
  `,
})
export class ParentChatIcon {}
