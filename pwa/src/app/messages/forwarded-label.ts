import { Component, input } from '@angular/core';
import { IonIcon } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { arrowRedoOutline } from 'ionicons/icons';

@Component({
  selector: 'app-forwarded-label',
  imports: [IonIcon, TranslocoPipe],
  template: `
    <ion-icon [icon]="icon" />
    <span>{{ 'messages.forward.from' | transloco: { name: name() ?? ('messages.forward.unknown' | transloco) } }}</span>
  `,
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      max-width: 100%;
      font-size: 0.85em;
      font-style: italic;
      font-weight: normal;
      color: var(--forward-muted, var(--ion-color-medium));
      opacity: var(--message-meta-opacity, 1);
    }
    ion-icon {
      flex-shrink: 0;
      width: 1em;
      height: 1em;
    }
    span {
      white-space: var(--forward-label-white-space, normal);
      overflow: var(--forward-label-overflow, visible);
      text-overflow: ellipsis;
    }
  `,
})
export class ForwardedLabel {
  readonly name = input<string>();
  protected readonly icon = arrowRedoOutline;
}
