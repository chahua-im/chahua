import cases from './sticker-name-cases.json';
import { stickerName, stickerNameWidth } from './sticker-name';

describe('sticker names', () => {
  it('matches the shared backend character and width cases', () => {
    for (const [text, width] of Object.entries(cases)) expect(stickerNameWidth(text), text).toBe(width ?? undefined);
  });
  it('prefers exact tags, then language, simplified Chinese, English and a stable fallback', () => {
    const names = { en: 'Hello', 'en-GB': 'Hi', 'zh-CN': '你好' };
    expect(stickerName(names, 'en-GB')).toBe('Hi');
    expect(stickerName(names, 'en-US')).toBe('Hello');
    expect(stickerName(names, 'zh-TW')).toBe('你好');
    expect(stickerName({ ja: '茶', en: 'Tea' }, 'fr')).toBe('Tea');
    expect(stickerName({ ja: '茶', de: 'Tee' }, 'fr')).toBe('Tee');
    expect(stickerName(undefined, 'en')).toBeUndefined();
  });
});
