import { Component, DestroyRef, effect, inject, input, signal, untracked } from '@angular/core';
import { IonButton, IonIcon, IonSpinner } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { pause, play, refreshOutline } from 'ionicons/icons';
import { VoicePlayback, type ActiveVoice, type VoiceDock } from '../voice-player/voice-playback';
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
export class FileAudio implements ActiveVoice {
  readonly src = input.required<string>();
  readonly dock = input<VoiceDock>();
  protected readonly icons = { pause, play, refreshOutline };
  protected readonly time = voiceTime;
  readonly playing = signal(false);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly elapsed = signal(0);
  readonly duration = signal(0);
  private readonly playback = inject(VoicePlayback);
  private audio?: HTMLAudioElement;
  private listeners?: AbortController;

  constructor() {
    effect(() => {
      const src = this.src();
      untracked(() => {
        this.release();
        const held = this.playback.take(src, this.dock());
        if (!held) return;
        this.listen(held.audio);
        this.playing.set(held.playing);
        this.loading.set(held.loading);
        this.failed.set(held.failed);
        this.elapsed.set(held.elapsed);
        this.duration.set(held.duration);
        this.playback.activate(this);
      });
    });
    inject(DestroyRef).onDestroy(() => this.relinquish());
  }

  toggle() {
    if (this.playing() || this.loading()) {
      this.audio?.pause();
      this.loading.set(false);
      return;
    }
    const audio = this.failed() ? this.prepare() : (this.audio ?? this.prepare());
    this.playback.claim(audio);
    if (this.dock()) {
      audio.playbackRate = this.playback.rate();
      this.playback.activate(this);
    }
    this.loading.set(true);
    // Keep play() in the gesture that initiated it.
    void audio.play().catch((error: unknown) => {
      if (this.audio !== audio) return;
      this.loading.set(false);
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.failed.set(true);
    });
  }

  dismiss() {
    this.audio?.pause();
    this.playback.deactivate(this);
  }

  private prepare() {
    this.release();
    const audio = new Audio();
    this.listen(audio);
    audio.src = this.src();
    return audio;
  }

  private listen(audio: HTMLAudioElement) {
    this.audio = audio;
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
    audio.addEventListener(
      'ended',
      () => {
        stopped();
        this.playback.deactivate(this);
      },
      { signal },
    );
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
  }

  private release() {
    const audio = this.audio;
    if (!audio) return;
    this.listeners?.abort();
    this.audio = undefined;
    this.playback.deactivate(this);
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

  private relinquish() {
    const audio = this.audio;
    const dock = this.dock();
    if (!audio || !dock || !this.playback.isActive(this)) {
      this.release();
      return;
    }
    this.listeners?.abort();
    this.audio = undefined;
    this.playback.adopt({
      src: this.src(),
      dock,
      audio,
      duration: this.duration(),
      elapsed: this.elapsed(),
      playing: this.playing(),
      loading: this.loading(),
      failed: this.failed(),
    });
  }
}
