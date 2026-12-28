import { MessageType } from '../../../generated/models';
import { normalizeMimeType } from '../media-processing/file-type';

const TEXT_MIME_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/json',
  'application/sql',
  'application/toml',
  'application/typescript',
  'application/xml',
  'application/yaml',
  'application/x-awk',
  'application/x-bash',
  'application/x-csh',
  'application/x-httpd-php',
  'application/x-javascript',
  'application/x-perl',
  'application/x-php',
  'application/x-python',
  'application/x-ruby',
  'application/x-sh',
  'application/x-shellscript',
  'application/x-tcl',
]);

export enum MediaKind {
  File,
  Audio,
  Image,
  Video,
  Text,
  Pdf,
}

export function isVisualMedia(kind: MediaKind) {
  return kind === MediaKind.Image || kind === MediaKind.Video;
}

export function mediaKind(mime?: string) {
  const type = normalizeMimeType(mime);
  if (type.startsWith('audio/')) return MediaKind.Audio;
  if (type.startsWith('image/')) return MediaKind.Image;
  if (type.startsWith('video/')) return MediaKind.Video;
  if (type === 'application/pdf') return MediaKind.Pdf;
  if (type.startsWith('text/') || TEXT_MIME_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml')) {
    return MediaKind.Text;
  }
  return MediaKind.File;
}

export function attachmentKind(type: MessageType, mime: string) {
  if (type === MessageType.file) return MediaKind.File;
  if (type === MessageType.audio) return MediaKind.Audio;
  const kind = mediaKind(mime);
  return isVisualMedia(kind) ? kind : MediaKind.File;
}
