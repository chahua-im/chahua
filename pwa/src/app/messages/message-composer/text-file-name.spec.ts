import { vi } from 'vitest';
import { textFileName } from './text-file-name';

describe('textFileName', () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    [' \r\n\t\n  # 茶话客户端开发计划\r\n正文', '茶话客户端开发计划.txt'],
    ['**关于本次版本更新的说明**', '关于本次版本更新的说明.txt'],
    ['> __项目__    [文档](https://example.org/notes)\t`v2`', '项目 文档 v2.txt'],
    ['2026/12/23 会议纪要', '2026-12-23 会议纪要.txt'],
    ['A:B\\C|D<>?"*E', 'A-B-C-D-E.txt'],
    ['文'.repeat(23) + '👩🏾‍💻' + '尾', '文'.repeat(23) + '👩🏾‍💻.txt'],
    ['e\u0301'.repeat(25), 'e\u0301'.repeat(24) + '.txt'],
  ])('extracts a readable title from %s', (text, expected) => {
    expect(textFileName(text, '消息')).toBe(expected);
  });

  it('keeps an ordinary title even for an oversized single line', () => {
    expect(textFileName('茶'.repeat(65537), '消息')).toBe('茶'.repeat(24) + '.txt');
  });

  it.each([
    '\n```ts\ncode',
    '~~~js',
    'https://example.org/a?secret=123',
    '[](https://example.org)',
    '  ',
    '...??',
    'CON',
    '[title](https://example.org/' + 'x'.repeat(2048) + ')',
  ])('uses local time for %s', (text) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 3, 4, 5, 6));
    expect(textFileName(text, '消息')).toBe('消息-20260103-040506.txt');
  });
});
