import { Component } from '@angular/core';
import { IonButton, IonIcon, IonSpinner } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { pause, play, refreshOutline } from 'ionicons/icons';
import { AudioPlayer } from '../voice-player/voice-playback';
import { voiceTime } from '../voice-player/voice-player';

@Component({
  selector: 'app-file-audio',
  imports: [IonButton, IonIcon, IonSpinner, TranslocoPipe],
  host: { '(click)': '$event.stopPropagation()' },
  template: `
    <ion-button fill="clear" size="small" (click)="toggle()">
      @if (loading()) {
        <ion-spinner slot="icon-only" />
      } @else {
        <ion-icon slot="icon-only" [icon]="failed() ? icons.refreshOutline : playing() ? icons.pause : icons.play" />
      }
    </ion-button>
    @if (failed()) {
      <span>{{ 'messages.media.audioLoadFailed' | transloco }}</span>
    } @else {
      <progress [value]="elapsed()" [max]="duration() || 1"></progress>
      @if (duration()) {
        <span>{{ time(elapsed()) }} / {{ time(duration()) }}</span>
      }
    }
  `,
  styles: `
    :host {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: var(--app-font-caption);
    }
    ion-button {
      --color: currentColor;
      margin: 0;
      flex-shrink: 0;
    }
    ion-button > :is(ion-icon, ion-spinner) {
      width: 1.0625rem;
      height: 1.0625rem;
      flex: none;
    }
    progress {
      flex: 1;
      min-width: 0;
      height: 6px;
      accent-color: currentColor;
    }
    span {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    :host(.compact) {
      flex-direction: column;
      gap: 2px;
      width: 100%;
      padding-inline: 8px;
    }
    :host(.compact) progress {
      flex: none;
      width: 100%;
    }
    :host(.compact) span {
      white-space: normal;
      text-align: center;
    }
  `,
})
export class FileAudio extends AudioPlayer {
  protected readonly icons = { pause, play, refreshOutline };
  protected readonly time = voiceTime;

  override toggle() {
    this.track()?.toggle({ useSharedRate: !!this.dock() });
  }
}
