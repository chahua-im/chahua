import { mediaKind, MediaKind } from './media-kind';

describe('mediaKind', () => {
  it.each([
    'text/plain',
    'text/markdown',
    'text/csv',
    'text/html',
    'text/x-python',
    'text/x-c++src',
    'text/x-c',
    'text/x-sh',
    'Application/JSON; charset=utf-8',
    'application/ld+json',
    'application/xml',
    'application/atom+xml',
    'application/javascript',
    'application/yaml',
    'application/toml',
    'application/sql',
    'application/x-python',
    'application/x-sh; charset=UTF-8',
    'application/x-shellscript',
    'application/x-bash',
    'application/x-httpd-php',
    'application/x-ruby',
    'application/typescript',
  ])('previews %s as literal text', (mime) => {
    expect(mediaKind(mime)).toBe(MediaKind.Text);
  });

  it.each([
    ['image/svg+xml', MediaKind.Image],
    ['application/pdf', MediaKind.Pdf],
    ['application/octet-stream', MediaKind.File],
    ['application/json-seq', MediaKind.File],
    ['application/x-python-code', MediaKind.File],
    ['application/x-executable', MediaKind.File],
    ['video/mp2t', MediaKind.Video],
  ] as const)('preserves the preview type for %s', (mime, expected) => {
    expect(mediaKind(mime)).toBe(expected);
  });
});
