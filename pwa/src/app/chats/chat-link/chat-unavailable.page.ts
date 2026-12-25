import { Component, inject } from '@angular/core';
import { IonButton, IonContent, IonIcon, NavController } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { lockClosedOutline } from 'ionicons/icons';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';

@Component({
  selector: 'app-chat-unavailable',
  imports: [ContentScrollbars, IonButton, IonContent, IonIcon, TranslocoPipe],
  template: `
    <ion-content appScrollbars>
      <section class="ion-padding ion-text-center">
        <ion-icon [icon]="lock" color="medium" />
        <h1>{{ 'chats.unavailable.title' | transloco }}</h1>
        <p>{{ 'chats.unavailable.description' | transloco }}</p>
        <ion-button (click)="backToChats()">{{ 'chats.unavailable.back' | transloco }}</ion-button>
      </section>
    </ion-content>
  `,
  styles: `
    section {
      min-height: 100%;
      max-width: 360px;
      margin: auto;
      display: grid;
      align-content: center;
      justify-items: center;
      gap: 16px;
    }
    ion-icon {
      font-size: 48px;
    }
    h1 {
      margin: 0;
      font-size: var(--app-font-heading);
      line-height: var(--app-line-heading);
    }
    p {
      margin: 0;
      color: var(--ion-color-medium);
      line-height: 1.6;
    }
  `,
})
export class ChatUnavailablePage {
  private readonly nav = inject(NavController);
  protected readonly lock = lockClosedOutline;

  protected backToChats() {
    return this.nav.navigateBack('/chats', { replaceUrl: true });
  }
}
