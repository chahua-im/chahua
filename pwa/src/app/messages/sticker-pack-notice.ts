import { Component, input } from '@angular/core';
import { IonIcon } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { lockClosedOutline, trashOutline } from 'ionicons/icons';
import { PackNotice } from './sticker-updates';

@Component({
  selector: 'app-sticker-pack-notice',
  imports: [IonIcon, TranslocoPipe],
  template: `
    @let key = 'stickers.packNotice.' + notice();
    <ion-icon [icon]="notice() === PackNotice.Private ? icons.lockClosedOutline : icons.trashOutline" />
    <div>
      <strong>{{ key + '.title' | transloco }}</strong>
      <p>{{ key + '.hint' | transloco }}</p>
    </div>
    <ng-content />
  `,
  styles: `
    :host {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 8px 12px 0;
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(var(--ion-color-medium-rgb), 0.1);
      font-size: var(--app-font-compact);
      line-height: var(--app-line-compact);
    }
    ion-icon {
      flex: none;
      font-size: 20px;
      color: var(--ion-color-medium);
    }
    div {
      flex: 1;
      overflow-wrap: anywhere;
    }
    strong {
      font-weight: 600;
    }
    p {
      margin: 3px 0 0;
      color: var(--ion-text-color-step-350, var(--ion-color-medium));
      font-size: var(--app-font-caption);
      line-height: var(--app-line-caption);
    }
  `,
})
export class StickerPackNotice {
  readonly notice = input.required<PackNotice>();
  protected readonly PackNotice = PackNotice;
  protected readonly icons = { lockClosedOutline, trashOutline };
}
