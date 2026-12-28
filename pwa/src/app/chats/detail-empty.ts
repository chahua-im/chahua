import { Component, input } from '@angular/core';
import { IonIcon } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';

@Component({
  selector: 'app-detail-empty',
  imports: [IonIcon, TranslocoPipe],
  template: `
    <ion-icon [icon]="icon()" />
    {{ 'chats.details.empty' | transloco }}
  `,
  styles: `
    :host {
      display: grid;
      justify-items: center;
      gap: 10px;
      padding: 20% 16px;
      color: var(--ion-color-medium);
    }
    ion-icon {
      font-size: 44px;
    }
  `,
})
export class DetailEmpty {
  readonly icon = input.required<string>();
}
