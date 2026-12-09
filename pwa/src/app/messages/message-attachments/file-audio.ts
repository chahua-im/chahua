import { Component, DestroyRef, effect, inject, input, signal, untracked } from '@angular/core';
import { IonButton, IonIcon, IonSpinner } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { pause, play, refreshOutline } from 'ionicons/icons';
import { VoicePlayback } from '../voice-player/voice-playback';
import { voiceTime } from '../voice-player/voice-player';

@Component({
  selector: 'app-file-audio',
  imports: [IonButton, IonIcon, IonSpinner, TranslocoPipe],
  host: { '(click)': '$event.stopPropagation()' },
  template: `
    <ion-button fill="clear" size="small" (click)="toggle()">
      @if (loading()) {
        <ion-spinner />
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
export class FileAudio {
  readonly src = input.required<string>();
  protected readonly icons = { pause, play, refreshOutline };
  protected readonly time = voiceTime;
  protected readonly playing = signal(false);
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  protected readonly elapsed = signal(0);
  protected readonly duration = signal(0);
  private readonly playback = inject(VoicePlayback);
  private audio?: HTMLAudioElement;
  private listeners?: AbortController;

  constructor() {
    effect(() => {
      this.src();
      untracked(() => this.release());
    });
    inject(DestroyRef).onDestroy(() => this.release());
  }

  protected toggle() {
    if (this.playing() || this.loading()) {
      this.audio?.pause();
      this.loading.set(false);
      return;
    }
    const audio = this.failed() ? this.prepare() : (this.audio ?? this.prepare());
    this.playback.claim(audio);
    this.loading.set(true);
    // Keep play() in the gesture that initiated it.
    void audio.play().catch((error: unknown) => {
      if (this.audio !== audio || (error instanceof DOMException && error.name === 'AbortError')) return;
      this.loading.set(false);
      this.failed.set(true);
    });
  }

  private prepare() {
    this.release();
    const audio = (this.audio = new Audio());
    const { signal } = (this.listeners = new AbortController());
    const stopped = () => {
      this.playing.set(false);
      this.loading.set(false);
    };
    audio.addEventListener(
      'playing',
      () => {
        this.playing.set(true);
        this.loading.set(false);
      },
      { signal },
    );
    audio.addEventListener('pause', stopped, { signal });
    audio.addEventListener('ended', stopped, { signal });
    audio.addEventListener('waiting', () => this.loading.set(!audio.paused), { signal });
    audio.addEventListener('timeupdate', () => this.elapsed.set(audio.currentTime), { signal });
    audio.addEventListener(
      'durationchange',
      () => {
        this.duration.set(Number.isFinite(audio.duration) ? audio.duration : 0);
      },
      { signal },
    );
    audio.addEventListener(
      'error',
      () => {
        stopped();
        this.failed.set(true);
      },
      { signal },
    );
    audio.src = this.src();
    return audio;
  }

  private release() {
    const audio = this.audio;
    if (!audio) return;
    this.listeners?.abort();
    this.audio = undefined;
    this.playback.releaseClaim(audio);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    this.playing.set(false);
    this.loading.set(false);
    this.failed.set(false);
    this.elapsed.set(0);
    this.duration.set(0);
  }
}
