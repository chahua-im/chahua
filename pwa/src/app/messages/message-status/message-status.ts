import { Component, computed, input } from '@angular/core';
import { IonIcon } from '@ionic/angular';
import { checkmarkDoneOutline, checkmarkOutline, cloudUploadOutline, timeOutline } from 'ionicons/icons';

import { MessageDelivery } from '../message-delivery';

@Component({
  selector: 'app-message-status',
  imports: [IonIcon],
  template: `
    @if (icon(); as statusIcon) {
      <ion-icon [icon]="statusIcon" />
    }
  `,
  styles: `
    :host {
      display: inline-flex;
      vertical-align: middle;
      font-size: 13px;
      width: 1em;
      height: 1em;
    }
    :host:empty {
      display: none;
    }
  `,
})
export class MessageStatus {
  readonly delivery = input<MessageDelivery>();
  readonly read = input(false);
  protected readonly icon = computed(() => {
    switch (this.delivery()) {
      case MessageDelivery.Uploading:
        return cloudUploadOutline;
      case MessageDelivery.Sending:
        return timeOutline;
      case MessageDelivery.Sent:
        return this.read() ? checkmarkDoneOutline : checkmarkOutline;
      default:
        return undefined;
    }
  });
}
