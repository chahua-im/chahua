import { Component, computed, inject, input, output } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { IonIcon } from '@ionic/angular';
import { chatbubblesOutline, chevronDown, chevronForward, chevronUp } from 'ionicons/icons';
import { SystemMessageKind, type MessageResponse } from '../../../generated/models';
import type { SnowflakeID } from '../../api/snowflake-id';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { MessagePreview } from '../message-preview/message-preview';

@Component({
  selector: 'app-thread-notice',
  imports: [IonIcon, MessagePreview, TranslocoPipe],
  host: { '[class.first]': 'first()', '[class.last]': 'last()' },
  template: `
    @if (first()) {
      <div class="heading">
        <ion-icon [icon]="icons.chatbubblesOutline" />{{ 'conversation.threadActivity' | transloco }}
      </div>
    }
    @let root = target();
    <button type="button" [disabled]="!root || !interactive()" (click)="enter()">
      <span class="reason">
        @let sender = message().sender;
        @let name = sender.name ?? sender.uid;
        @let resumed = message().systemKind === revived;
        @if (intervalDays(); as days) {
          {{
            (resumed ? 'conversation.threadRevivedAfter' : 'conversation.threadStartedOnMessage')
              | transloco: { name, days }
          }}
        } @else {
          {{ (resumed ? 'conversation.threadRevived' : 'conversation.threadStarted') | transloco: { name } }}
        }
      </span>
      <span class="excerpt">
        @if (!root) {
          {{ 'conversation.threadGone' | transloco }}
        } @else if (blocks.hidesThreadPreview(root)) {
          {{ 'conversation.blockedPreview' | transloco }}
        } @else {
          <app-message-preview [message]="root" />
        }
      </span>
      @if (root && interactive()) {
        <ion-icon [icon]="icons.chevronForward" />
      }
    </button>
    @if (expanded() != null) {
      <button class="toggle" type="button" [disabled]="!interactive()" (click)="toggle.emit()">
        {{ (expanded() ? 'messages.message.collapseText' : 'conversation.expandNotices') | transloco }}
        <ion-icon [icon]="expanded() ? icons.chevronUp : icons.chevronDown" />
      </button>
    }
  `,
  styles: `
    :host {
      display: block;
      margin-inline: auto;
      width: min(420px, calc(100% - 32px));
      background: var(--app-received-bubble-background);
      border-inline: 1px solid var(--ion-color-step-150);
      overflow: hidden;
      --label: var(--ion-color-step-650, var(--ion-color-medium));
    }
    :host(.first) {
      margin-top: 10px;
      border-top: 1px solid var(--ion-color-step-150);
      border-radius: 14px 14px 0 0;
    }
    :host(.last) {
      margin-bottom: 10px;
      border-bottom: 1px solid var(--ion-color-step-150);
      border-end-start-radius: 14px;
      border-end-end-radius: 14px;
    }
    .heading {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 10px 14px 0;
      color: var(--ion-color-primary);
      font-weight: 600;
      font-size: 0.875rem;
    }
    button {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 2px 10px;
      text-align: start;
      line-height: 1.4;
      padding: 9px 14px;
      background: transparent;
      color: inherit;
      width: 100%;
      font-size: 0.9375rem;
    }
    :host(:not(.first)) button {
      border-top: 1px solid rgba(var(--ion-text-color-rgb), 0.09);
    }
    button:enabled:is(:hover, :focus-visible) {
      background: rgba(var(--ion-color-primary-rgb), 0.07);
    }
    button:disabled {
      cursor: default;
    }
    .reason,
    button ion-icon {
      color: var(--label);
    }
    .reason {
      font-size: 0.8125rem;
      overflow-wrap: anywhere;
    }
    .excerpt {
      grid-column: 1;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    button ion-icon {
      grid-area: 1 / 2 / 3 / 3;
      align-self: center;
    }
    .toggle {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 4px;
      color: var(--ion-color-primary);
      font-size: 0.875rem;
    }
    .toggle ion-icon {
      color: inherit;
    }
  `,
})
export class ThreadNotice {
  readonly message =
    input.required<
      Pick<MessageResponse, 'systemKind' | 'systemLinks' | 'threadTargetPreview' | 'createdAt' | 'sender'>
    >();
  readonly first = input.required<boolean>();
  readonly last = input.required<boolean>();
  readonly interactive = input.required<boolean>();
  readonly expanded = input<boolean>();
  readonly toggle = output<void>();
  readonly open = output<SnowflakeID>();
  protected readonly icons = { chatbubblesOutline, chevronDown, chevronForward, chevronUp };
  protected readonly revived = SystemMessageKind.thread_revived;
  protected readonly blocks = inject(BlockedGroupMessages);
  protected readonly target = computed(() => {
    const { threadTargetPreview, systemLinks } = this.message();
    return threadTargetPreview?.id === systemLinks?.messageId ? threadTargetPreview : undefined;
  });
  protected readonly intervalDays = computed(() => {
    const { systemLinks, systemKind, createdAt } = this.message();
    // Only a start notice can recover a missing interval from the root.
    if (systemLinks?.threadIntervalDays != null || systemKind === this.revived) return systemLinks?.threadIntervalDays;
    const root = this.target();
    return root && Math.floor((Date.parse(createdAt) - Date.parse(root.createdAt)) / 86_400_000);
  });

  protected enter() {
    const root = this.target();
    if (root && this.interactive()) this.open.emit(root.id);
  }
}
