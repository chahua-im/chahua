import { Component, inject } from '@angular/core';
import {
  IonButtons,
  IonContent,
  IonHeader,
  IonItem,
  IonList,
  IonRadio,
  IonRadioGroup,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { ModalButton } from '../../ui/modal-button';
import { ChatOpenPosition } from '../chat-open-position';
import { Preferences } from '../preferences';

@Component({
  selector: 'app-chat-open-position-settings',
  templateUrl: './chat-open-position-settings.html',
  imports: [
    ContentScrollbars,
    IonButtons,
    IonContent,
    IonHeader,
    IonItem,
    IonList,
    IonRadio,
    IonRadioGroup,
    IonTitle,
    IonToolbar,
    ModalButton,
    TranslocoPipe,
  ],
  host: { class: 'ion-page' },
})
export class ChatOpenPositionSettings {
  protected readonly panels = inject(PanelNavigation);
  protected readonly preferences = inject(Preferences);
  protected readonly ChatOpenPosition = ChatOpenPosition;
}
