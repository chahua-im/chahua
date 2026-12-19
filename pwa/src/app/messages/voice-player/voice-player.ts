import { Component, ElementRef, effect, signal, untracked, viewChild } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { IonIcon, IonSpinner } from '@ionic/angular';
import { pause, play, refreshOutline } from 'ionicons/icons';
import WaveSurfer from 'wavesurfer.js';
import { AudioPlayer } from './voice-playback';

export function voiceTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
}

@Component({
  selector: 'app-voice-player',
  imports: [IonIcon, IonSpinner, TranslocoPipe],
  templateUrl: './voice-player.html',
  styleUrl: './voice-player.scss',
})
export class VoicePlayer extends AudioPlayer {
  private readonly wave = viewChild.required<ElementRef<HTMLElement>>('wave');
  private readonly trackElement = viewChild.required<ElementRef<HTMLElement>>('track');
  protected readonly icons = { play, pause, refreshOutline };
  protected readonly time = voiceTime;
  protected readonly waveform = signal(false);

  constructor() {
    super();
    effect((onCleanup) => {
      const track = this.track();
      if (!track) return;
      const audio = track.media();
      if (!audio) {
        untracked(() => track.prepare());
        return;
      }
      // A retained chat and its topic render separate waves over the same media.
      // Only the first renderer fetches and decodes the source.
      if (track.waveformFailed()) return;
      const peaks = untracked(track.waveform);
      if (peaks === 'loading') {
        track.waveform();
        return;
      }
      if (!peaks) track.waveform.set('loading');
      const player = WaveSurfer.create({
        container: this.wave().nativeElement,
        media: audio,
        height: 26,
        waveColor: getComputedStyle(this.wave().nativeElement).color,
        progressColor: getComputedStyle(this.trackElement().nativeElement).color,
        cursorWidth: 0,
        barWidth: 2,
        barGap: 2,
        barRadius: 2,
        barAlign: 'bottom',
        normalize: true,
        dragToSeek: true,
        ...(peaks ? { peaks, duration: untracked(track.duration) } : {}),
      });
      player.on('decode', () => {
        this.waveform.set(true);
        if (!peaks) track.waveform.set(player.exportPeaks({ maxLength: 512 }));
      });
      player.on('ready', (duration) => {
        // A paused element won't emit timeupdate for a newly mounted renderer.
        if (audio.currentTime > 0 && duration > 0) player.getRenderer().renderProgress(audio.currentTime / duration);
      });
      player.on('error', () => {
        this.waveform.set(false);
        if (!peaks) track.waveformFailed.set(true);
      });
      onCleanup(() => {
        player.destroy();
        this.waveform.set(false);
        if (!peaks && track.media() === audio && track.waveform() === 'loading') track.waveform.set(undefined);
      });
    });
  }
  speed() {
    this.playback.speed();
  }
}
