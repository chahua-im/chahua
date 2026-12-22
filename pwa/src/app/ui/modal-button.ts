import { booleanAttribute, Component, input, output } from '@angular/core';
import { IonIcon } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { chevronBackOutline, closeOutline } from 'ionicons/icons';

@Component({
  selector: 'app-modal-button',
  imports: [IonIcon, TranslocoPipe],
  template: `
    <button
      type="button"
      class="panel-icon-button"
      [disabled]="disabled()"
      [title]="(back() ? 'common.back' : 'common.close') | transloco"
      (click)="pressed.emit()"
    >
      <ion-icon [icon]="back() ? backIcon : closeIcon" />
    </button>
  `,
  styles: `
    :host {
      display: inline-flex;
      flex: none;
    }
  `,
})
export class ModalButton {
  readonly back = input(false, { transform: booleanAttribute });
  readonly disabled = input(false);
  readonly pressed = output<void>();
  protected readonly backIcon = chevronBackOutline;
  protected readonly closeIcon = closeOutline;
}
