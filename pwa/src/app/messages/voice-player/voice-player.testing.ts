import { vi } from 'vitest';
import WaveSurfer from 'wavesurfer.js';

// WaveSurfer fetches the audio URL as soon as a waveform is mounted, even in jsdom.
export function stubWaveform() {
  vi.spyOn(WaveSurfer, 'create').mockReturnValue({
    on: () => {},
    destroy: () => {},
  } as unknown as WaveSurfer);
}
