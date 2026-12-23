import { formatDate } from '@angular/common';
import { markdownEngine } from '../../markdown/engine';

const MAX_TITLE_SOURCE = 2048;
const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const encoder = new TextEncoder();

function firstLineTitle(text: string): string {
  // A truncated link or Markdown span can expose its destination in the filename.
  const first = text
    .trimStart()
    .slice(0, MAX_TITLE_SOURCE + 1)
    .split(/[\r\n]/, 1)[0];
  const truncated = first.length > MAX_TITLE_SOURCE;
  const line = first.slice(0, MAX_TITLE_SOURCE).trimEnd();
  if (!line || /^(?:`{3,}|~{3,})/.test(line)) return '';

  // Chat Markdown treats heading and quote markers as literal text.
  const source = line.replace(/^(?:>\s*)+/, '').replace(/^(?:#{1,6}|\*)\s+/, '');
  if (truncated && (source.includes('[') || /^<?(?:https?:\/\/|www\.)/i.test(source))) return '';
  const inline = markdownEngine.parse(source, {}).find((token) => token.type === 'inline');
  const title = (inline?.children ?? [])
    .map((token) => token.content)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^<?(?:https?:\/\/|www\.)\S+>?$/i.test(title)) return '';

  const safe = title
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/^\.+/, '')
    .trim();
  let name = '';
  let count = 0;
  let bytes = 4; // .txt
  for (const { segment } of characters.segment(safe)) {
    bytes += encoder.encode(segment).length;
    if (bytes > 255) break;
    name += segment;
    if (++count === 24) break;
  }
  name = name.replace(/[. ]+$/, '');
  if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name)) return '';
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return '';
  return name;
}

export function textFileName(text: string, fallback: string): string {
  const title = firstLineTitle(text);
  return (title || fallback + '-' + formatDate(new Date(), 'yyyyMMdd-HHmmss', 'en-US')) + '.txt';
}
