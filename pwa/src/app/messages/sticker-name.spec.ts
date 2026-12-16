import cases from './sticker-name-cases.json';
import { stickerNameWidth } from './sticker-name';

describe('sticker names', () => {
  it('matches the shared backend character and width cases', () => {
    for (const [text, width] of Object.entries(cases)) expect(stickerNameWidth(text), text).toBe(width ?? undefined);
  });
});
