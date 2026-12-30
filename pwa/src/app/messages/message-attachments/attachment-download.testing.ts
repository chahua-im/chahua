import { getPlatforms } from '@ionic/angular';
import { onTestFinished, vi } from 'vitest';

export function useInstalledIOS() {
  const platforms = getPlatforms();
  const previous = platforms.splice(0, platforms.length, 'ios', 'pwa');
  vi.stubGlobal('navigator', { userAgent: 'iPhone', share: vi.fn(), canShare: () => true });
  onTestFinished(() => {
    platforms.splice(0, platforms.length, ...previous);
    vi.unstubAllGlobals();
  });
}
