import { Component, inject } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import {
  IonBadge,
  IonButtons,
  IonContent,
  IonHeader,
  IonItem,
  IonLabel,
  IonList,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { LoadError } from '../../ui/load-error/load-error';
import { ModalButton } from '../../ui/modal-button';
import { JoinRequestInbox } from './join-request-inbox';

@Component({
  selector: 'app-join-request-chats',
  host: { class: 'ion-page' },
  imports: [
    ContentScrollbars,
    IonBadge,
    IonButtons,
    IonContent,
    IonHeader,
    IonItem,
    IonLabel,
    IonList,
    IonSpinner,
    IonTitle,
    IonToolbar,
    LoadError,
    ModalButton,
    TranslocoPipe,
  ],
  template: `
    <ion-header>
      <ion-toolbar>
        @if (panels.showBack()) {
          <ion-buttons slot="start"><app-modal-button back (pressed)="panels.back()" /></ion-buttons>
        }
        <ion-title>{{ 'chats.invites.requests' | transloco }}</ion-title>
        @if (panels.showClose()) {
          <ion-buttons slot="end"><app-modal-button (pressed)="panels.close()" /></ion-buttons>
        }
      </ion-toolbar>
    </ion-header>
    <ion-content appScrollbars>
      @if (inbox.error()) {
        <app-load-error compact [message]="'chats.invites.requestsFailed' | transloco" (retry)="inbox.refresh()" />
      }
      @if (inbox.chats(); as chats) {
        @if (chats.length) {
          <ion-list [inset]="true">
            @for (chat of chats; track chat.chatId) {
              <ion-item [button]="true" (click)="inbox.open(chat.chatId)">
                <ion-label>{{ chat.chatName || ('conversation.chat' | transloco) }}</ion-label>
                <ion-badge slot="end">{{ chat.count }}</ion-badge>
              </ion-item>
            }
          </ion-list>
        } @else {
          <p class="ion-padding ion-text-center">{{ 'chats.invites.noRequests' | transloco }}</p>
        }
      } @else if (!inbox.error()) {
        <div class="loading-status"><ion-spinner /></div>
      }
    </ion-content>
  `,
})
export class JoinRequestChats {
  protected readonly inbox = inject(JoinRequestInbox);
  protected readonly panels = inject(PanelNavigation);

  constructor() {
    if (this.inbox.error()) this.inbox.refresh();
  }
}
