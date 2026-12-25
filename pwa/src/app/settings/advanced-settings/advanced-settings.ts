import { ModalButton } from '../../ui/modal-button';
import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  IonButtons,
  IonContent,
  IonHeader,
  IonItem,
  IonLabel,
  IonList,
  IonNote,
  IonTitle,
  IonToggle,
  IonToolbar,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { PanelNavigation } from '../../navigation/panel-navigation';
import { DiagnosticsActions } from '../../pwa/diagnostics-actions';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { BlockedGroupMessages } from '../../chats/blocked-group-messages';
import { LoadError } from '../../ui/load-error/load-error';
import { ChatOpenPosition } from '../chat-open-position';
import { Preferences } from '../preferences';

@Component({
  selector: 'app-advanced-settings',
  templateUrl: './advanced-settings.html',
  styleUrl: '../_settings-value-row.scss',
  imports: [
    ModalButton,
    RouterLink,
    ContentScrollbars,
    DiagnosticsActions,
    LoadError,
    TranslocoPipe,
    IonButtons,
    IonContent,
    IonHeader,
    IonItem,
    IonLabel,
    IonList,
    IonNote,
    IonTitle,
    IonToggle,
    IonToolbar,
  ],
  host: { class: 'ion-page' },
})
export class AdvancedSettings {
  protected readonly ChatOpenPosition = ChatOpenPosition;
  protected readonly blocks = inject(BlockedGroupMessages);
  protected readonly panels = inject(PanelNavigation);
  protected readonly preferences = inject(Preferences);
}
