import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import WaveSurfer from 'wavesurfer.js';
import { encodeId, type SnowflakeID } from '../../api/snowflake-id';
import { FileAudio } from '../message-attachments/file-audio';
import { VoicePlayback, type VoiceDock } from './voice-playback';
import { VoicePlayer } from './voice-player';
const destroy = vi.fn(),
  load = vi.fn(() => Promise.resolve()),
  renderProgress = vi.fn(),
  exportPeaks = vi.fn(() => [[0.5, 0.8, 0.3]]),
  handlers = new Map<string, (duration?: number) => void>();
const dock: VoiceDock = {
  messageId: encodeId('9007199254741003'),
  chatId: encodeId('9007199254740993'),
  label: '张三',
  createdAt: '2026-10-16T10:00:00Z',
};
let create: ReturnType<typeof vi.spyOn>;
describe('VoicePlayer', () => {
  let audios: HTMLAudioElement[];
  let playback: VoicePlayback;
  beforeEach(() => {
    audios = [];
    handlers.clear();
    create = vi.spyOn(WaveSurfer, 'create').mockReturnValue({
      on: (event: string, fn: (duration?: number) => void) => handlers.set(event, fn),
      getRenderer: () => ({ renderProgress }),
      load,
      exportPeaks,
      destroy,
    } as unknown as WaveSurfer);
    create.mockClear();
    load.mockClear();
    renderProgress.mockClear();
    exportPeaks.mockClear();
    destroy.mockClear();
    vi.stubGlobal(
      'Audio',
      class {
        constructor(src?: string) {
          const audio = document.createElement('audio');
          if (src) audio.src = src;
          audio.load = vi.fn();
          audio.play = vi.fn(async () => {
            audio.dispatchEvent(new Event('playing'));
          });
          audio.pause = vi.fn(() => audio.dispatchEvent(new Event('pause')));
          audios.push(audio);
          return audio;
        }
      },
    );
    playback = TestBed.inject(VoicePlayback);
    playback.active.set(undefined);
    playback.rate.set(1);
  });
  afterEach(() => vi.unstubAllGlobals());
  function open(src = '/voice.ogg', dock?: VoiceDock) {
    const fixture = TestBed.createComponent(VoicePlayer);
    fixture.componentRef.setInput('src', src);
    if (dock) fixture.componentRef.setInput('dock', dock);
    fixture.detectChanges();
    return fixture;
  }
  it('loads the waveform on mount and starts playback from the first click', () => {
    const fixture = open();
    expect(audios).toHaveLength(1);
    expect(audios[0].preload).toBe('metadata');
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ media: audios[0] }));
    expect(audios[0].getAttribute('src')).toBe('/voice.ogg');
    // WaveSurfer loads an external media element's src automatically.
    expect(load).not.toHaveBeenCalled();
    fixture.nativeElement.querySelector('.play').click();
    expect(audios[0].play).toHaveBeenCalledOnce();
    expect(fixture.componentInstance.playing()).toBe(true);
    fixture.destroy();
    expect(audios[0].pause).toHaveBeenCalled();
    expect(destroy).toHaveBeenCalled();
  });
  it('pauses the previous voice and retains playback if only waveform decoding fails', () => {
    const first = open('/one.ogg'),
      second = open('/two.ogg');
    first.componentInstance.toggle();
    second.componentInstance.toggle();
    expect(audios[0].pause).toHaveBeenCalled();
    handlers.get('error')!();
    expect(second.componentInstance.playing()).toBe(true);
    expect(second.componentInstance.failed()).toBe(false);
  });
  it('pauses playback and buffering while retaining the player for a covered conversation', () => {
    const fixture = open();
    fixture.componentInstance.toggle();
    audios[0].dispatchEvent(new Event('waiting'));
    expect(fixture.componentInstance.loading()).toBe(true);
    playback.pause();
    expect(fixture.componentInstance.playing()).toBe(false);
    expect(fixture.componentInstance.loading()).toBe(false);
    expect(destroy).not.toHaveBeenCalled();
  });
  it('offers original-file access and recreates a failed player on retry', () => {
    const fixture = open();
    fixture.componentInstance.toggle();
    audios[0].dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('a').getAttribute('href')).toBe('/voice.ogg');
    fixture.componentInstance.toggle();
    expect(audios).toHaveLength(2);
    expect(audios[1].play).toHaveBeenCalledOnce();
    fixture.detectChanges();
    expect(create).toHaveBeenCalledTimes(2);
  });
  it('docks a message voice on play, keeps it through pause and releases it on end or dismissal', () => {
    const fixture = open('/voice.ogg', dock);
    expect(playback.active()).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.trailing')).toBeNull();
    fixture.componentInstance.toggle();
    expect(playback.active()?.dock()).toBe(dock);
    fixture.componentInstance.toggle();
    expect(playback.active()?.dock()).toBe(dock);
    audios[0].dispatchEvent(new Event('ended'));
    expect(playback.active()).toBeUndefined();
    fixture.componentInstance.dismiss();
    expect(audios[0].pause).toHaveBeenCalled();
    expect(playback.active()).toBeUndefined();
  });
  it('pauses and releases a docked voice that never played when its player is destroyed', () => {
    const fixture = open('/voice.ogg', dock);
    fixture.destroy();
    expect(audios[0].pause).toHaveBeenCalled();
    expect(playback.active()).toBeUndefined();
  });
  it('keeps the inline speed control for players that cannot dock', () => {
    const fixture = open('/preview.ogg');
    expect(fixture.nativeElement.querySelector('.trailing')).not.toBeNull();
    playback.speed();
    fixture.componentInstance.toggle();
    expect(audios[0].playbackRate).toBe(1.5);
    expect(playback.active()).toBeUndefined();
    fixture.destroy();
    expect(audios[0].pause).toHaveBeenCalled();
  });
  it('keeps standalone file previews at normal speed even when the dock changes speed', () => {
    const voice = open('/voice.ogg', dock);
    voice.componentInstance.toggle();
    playback.speed();
    const file = TestBed.createComponent(FileAudio);
    file.componentRef.setInput('src', '/preview.mp3');
    file.detectChanges();
    file.componentInstance.toggle();
    expect(audios[1].playbackRate).toBe(1);
    playback.speed();
    expect(audios[1].playbackRate).toBe(1);
    playback.active()!.toggle();
    expect(audios[0].playbackRate).toBe(2);
  });
  it('draws the paused position on a newly mounted topic wave without seeking or resuming', () => {
    const parent = open('/same.ogg', dock);
    handlers.get('decode')!();
    parent.componentInstance.toggle();
    audios[0].currentTime = 5;
    playback.pause();
    const seek = vi.spyOn(audios[0], 'currentTime', 'set');
    const topic = open('/same.ogg', dock);
    handlers.get('ready')!(10);
    expect(renderProgress).toHaveBeenCalledExactlyOnceWith(0.5);
    expect(seek).not.toHaveBeenCalled();
    expect(audios[0].play).toHaveBeenCalledOnce();
    expect(topic.componentInstance.playing()).toBe(false);
  });

  it('retries a failed waveform once on a new mount and shares the result with existing views', () => {
    const parent = open('/same.ogg', dock);
    const copy = open('/same.ogg', dock);
    parent.componentInstance.toggle();
    handlers.get('error')!();
    parent.detectChanges();
    copy.detectChanges();
    expect(create).toHaveBeenCalledOnce();
    expect(parent.componentInstance.playing()).toBe(true);
    const topic = open('/same.ogg', dock);
    parent.detectChanges();
    copy.detectChanges();
    expect(create).toHaveBeenCalledTimes(2);
    handlers.get('decode')!();
    parent.detectChanges();
    copy.detectChanges();
    topic.detectChanges();
    expect(create).toHaveBeenCalledTimes(4);
    expect(vi.mocked(WaveSurfer.create).mock.calls.filter(([options]) => !options.peaks)).toHaveLength(2);
    expect(audios).toHaveLength(1);
    expect(audios[0].pause).not.toHaveBeenCalled();
    expect(topic.componentInstance.playing()).toBe(true);
  });
  it.each([false, true])('shares the dock and audio between a retained chat and its topic (file: %s)', (file) => {
    const identity = file ? { ...dock, attachmentId: encodeId('81') } : dock;
    const render = () => {
      if (!file) return open('/same.ogg', identity);
      const fixture = TestBed.createComponent(FileAudio);
      fixture.componentRef.setInput('src', '/same.ogg');
      fixture.componentRef.setInput('dock', identity);
      fixture.detectChanges();
      return fixture;
    };
    const parent = render();
    parent.componentInstance.toggle();
    audios[0].currentTime = 15;
    audios[0].dispatchEvent(new Event('timeupdate'));
    playback.pause();
    const topic = render();
    playback.active()!.toggle();
    expect(topic.componentInstance.elapsed()).toBe(15);
    expect(topic.componentInstance.playing()).toBe(true);
    topic.componentInstance.toggle();
    expect(parent.componentInstance.playing()).toBe(false);
    topic.componentInstance.toggle();
    expect(audios).toHaveLength(1);
    if (!file) {
      expect(create).toHaveBeenCalledOnce();
      handlers.get('decode')!();
      topic.detectChanges();
      expect(create).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ peaks: [[0.5, 0.8, 0.3]], media: audios[0] }));
    }
    topic.destroy();
    expect(parent.componentInstance.playing()).toBe(true);
    expect(parent.componentInstance.elapsed()).toBe(15);
    audios[0].dispatchEvent(new Event('ended'));
    expect(playback.active()).toBeUndefined();
    parent.destroy();
  });

  it('shares a retry from the topic and ignores events from the failed element', () => {
    const parent = open('/same.ogg', dock);
    const topic = open('/same.ogg', dock);
    parent.componentInstance.toggle();
    audios[0].dispatchEvent(new Event('error'));
    expect(topic.componentInstance.failed()).toBe(true);
    topic.componentInstance.toggle();
    topic.detectChanges();
    parent.detectChanges();
    expect(audios).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(2);
    audios[0].dispatchEvent(new Event('ended'));
    expect(parent.componentInstance.playing()).toBe(true);
    expect(playback.active()?.media()).toBe(audios[1]);
    playback.active()!.dismiss();
    parent.destroy();
    topic.destroy();
  });

  it('lets the topic finish loading a waveform when the original view leaves before decode', () => {
    const parent = open('/same.ogg', dock);
    const topic = open('/same.ogg', dock);
    expect(create).toHaveBeenCalledOnce();
    parent.destroy();
    topic.detectChanges();
    expect(create).toHaveBeenCalledTimes(2);
    expect(audios).toHaveLength(1);
    handlers.get('decode')!();
    expect(topic.componentInstance['waveform']()).toBe(true);
    topic.destroy();
    expect(audios[0].getAttribute('src')).toBeNull();
  });

  it('keeps distinct audio files on one message independent and shares each with its topic', () => {
    const render = (id: string) => {
      const fixture = TestBed.createComponent(FileAudio);
      fixture.componentRef.setInput('src', '/same.mp3');
      fixture.componentRef.setInput('dock', { ...dock, attachmentId: encodeId(id) });
      fixture.detectChanges();
      return fixture;
    };
    const first = render('81');
    const second = render('82');
    const copy = render('81');
    expect(audios).toHaveLength(0);
    copy.componentInstance.toggle();
    expect(first.componentInstance.playing()).toBe(true);
    expect(second.componentInstance.playing()).toBe(false);
    second.componentInstance.toggle();
    expect(audios).toHaveLength(2);
    expect(first.componentInstance.playing()).toBe(false);
    expect(copy.componentInstance.playing()).toBe(false);
    first.destroy();
    expect(audios[0].getAttribute('src')).toBe('/same.mp3');
    copy.destroy();
    expect(audios[0].getAttribute('src')).toBeNull();
    second.destroy();
    playback.active()!.dismiss();
    expect(audios[1].getAttribute('src')).toBeNull();
  });

  it('keeps a docked voice playing after its player is destroyed and hands it back on return', () => {
    const fixture = open('/voice.ogg', dock);
    fixture.componentInstance.toggle();
    handlers.get('decode')!();
    fixture.componentInstance.speed();
    fixture.destroy();
    // The dock keeps the track alive after the last player unmounts.
    expect(audios[0].pause).not.toHaveBeenCalled();
    const orphan = playback.active()!;
    expect(orphan).not.toBe(fixture.componentInstance);
    expect(orphan.dock()).toBe(dock);
    expect(orphan.playing()).toBe(true);
    expect(playback.rate()).toBe(1.5);
    orphan.toggle();
    expect(audios[0].pause).toHaveBeenCalled();
    expect(playback.active()).toBe(orphan);
    playback.speed();
    expect(playback.rate()).toBe(2);
    // Remounting reuses the same audio, including the pause from the dock.
    const returned = open('/voice.ogg', dock);
    expect(audios).toHaveLength(1);
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ peaks: [[0.5, 0.8, 0.3]], media: audios[0] }));
    expect(audios[0].pause).toHaveBeenCalledOnce();
    expect(playback.active()).toBe(orphan);
    expect(returned.componentInstance.playing()).toBe(false);
    returned.componentInstance.toggle();
    expect(orphan.playing()).toBe(true);
    expect(audios[0].play).toHaveBeenCalledTimes(2);
    expect(playback.rate()).toBe(2);
    audios[0].dispatchEvent(new Event('ended'));
    expect(playback.active()).toBeUndefined();
  });
  it('releases an adopted voice when a different one starts or the bar closes it', () => {
    const fixture = open('/voice.ogg', dock);
    fixture.componentInstance.toggle();
    fixture.destroy();
    const orphan = playback.active()!;
    const other = open('/other.ogg');
    other.componentInstance.toggle();
    expect(audios[0].pause).toHaveBeenCalled();
    expect(playback.active()).toBeUndefined();
    orphan.dismiss();
    expect(audios[0].pause).toHaveBeenCalled();
  });

  it('drops a cancelled seek and resets the preview when switching files without loading a waveform', () => {
    const file = TestBed.createComponent(FileAudio);
    file.componentRef.setInput('src', '/first.mp3');
    file.detectChanges();
    file.componentInstance.toggle();
    const audio = audios[0];
    vi.spyOn(audio, 'duration', 'get').mockReturnValue(120);
    audio.dispatchEvent(new Event('durationchange'));
    file.detectChanges();
    const slider = file.nativeElement.querySelector('input') as HTMLInputElement;
    slider.valueAsNumber = 60;
    slider.dispatchEvent(new Event('input'));
    audio.currentTime = 4;
    audio.dispatchEvent(new Event('timeupdate'));
    file.detectChanges();
    expect(slider.valueAsNumber).toBe(60);
    slider.dispatchEvent(new Event('pointercancel'));
    slider.dispatchEvent(new Event('change'));
    file.detectChanges();
    expect(audio.currentTime).toBe(4);
    expect(slider.valueAsNumber).toBe(4);

    slider.valueAsNumber = 90;
    slider.dispatchEvent(new Event('input'));
    file.componentRef.setInput('src', '/second.mp3');
    file.detectChanges();
    expect(slider.valueAsNumber).toBe(0);
    expect(slider.disabled).toBe(true);
    expect(audios).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([false, true])('pauses the playing file when resuming a paused voice (remounted: %s)', (remounted) => {
    const voice = open('/voice.ogg', dock);
    voice.componentInstance.toggle();
    // The message can disappear before the browser dispatches its queued pause event.
    vi.mocked(audios[0].pause).mockImplementationOnce(() => {});
    const file = TestBed.createComponent(FileAudio);
    file.componentRef.setInput('src', '/file.mp3');
    file.detectChanges();
    file.nativeElement.querySelector('ion-button').click();
    const [voiceAudio, fileAudio] = audios;
    expect(voiceAudio.pause).toHaveBeenCalledOnce();
    voice.destroy();

    const player = remounted ? open('/voice.ogg', dock).componentInstance : playback.active()!;
    expect(player.playing()).toBe(false);
    expect(fileAudio.pause).not.toHaveBeenCalled();
    player.toggle();

    expect(fileAudio.pause).toHaveBeenCalledOnce();
    expect(voiceAudio.play).toHaveBeenCalledTimes(2);
    expect(player.playing()).toBe(true);
  });
});
