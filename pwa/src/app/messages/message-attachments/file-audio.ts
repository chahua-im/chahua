import { Component, linkedSignal } from '@angular/core';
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
      @let position = preview() ?? elapsed();
      <input
        #slider
        type="range"
        min="0"
        [max]="duration() || 1"
        step="any"
        [value]="position"
        [disabled]="!duration()"
        (pointerdown)="startDrag($event, slider.valueAsNumber)"
        (pointerup)="finishDrag()"
        (contextmenu)="$event.stopPropagation()"
        (input)="preview.set(slider.valueAsNumber)"
        (change)="commitSeek()"
        (pointercancel)="preview.set(undefined)"
        (blur)="preview.set(undefined)"
      />
      @if (duration()) {
        <span>{{ time(position) }} / {{ time(duration()) }}</span>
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
    input {
      flex: 1;
      min-width: 0;
      height: 32px;
      margin: 0;
      color: inherit;
      accent-color: currentColor;
      touch-action: pan-y;
    }
    input:enabled {
      cursor: pointer;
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
    :host(.compact) input {
      flex: none;
      width: 100%;
      height: 22px;
    }
    :host(.compact) span {
      font-size: var(--app-font-micro);
      line-height: var(--app-line-micro);
      white-space: normal;
      text-align: center;
    }
  `,
})
export class FileAudio extends AudioPlayer {
  protected readonly icons = { pause, play, refreshOutline };
  protected readonly time = voiceTime;
  protected readonly preview = linkedSignal({
    source: () => this.track()?.media(),
    computation: (): number | undefined => undefined,
  });

  private dragStart?: number;

  protected startDrag(event: PointerEvent, seconds: number) {
    event.stopPropagation();
    if (!event.isPrimary || event.button !== 0) return;
    this.dragStart = seconds;
    this.preview.set(seconds);
  }

  protected finishDrag() {
    // Native ranges can omit change when released at the starting value.
    // A changed value still commits through change, including keyboard seeks.
    if (this.preview() === this.dragStart) this.preview.set(undefined);
    this.dragStart = undefined;
  }

  protected commitSeek() {
    // A vertical scroll can cancel the drag before the browser sends change.
    const seconds = this.preview();
    if (seconds == null) return;
    this.preview.set(undefined);
    this.track()?.seek(seconds);
  }

  override toggle() {
    this.track()?.toggle({ useSharedRate: !!this.dock() });
  }
}
