import { MessageType } from '../../../generated/models';
import { normalizeMimeType } from '../media-processing/file-type';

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
  if (type === 'text/plain') return MediaKind.Text;
  if (type === 'application/pdf') return MediaKind.Pdf;
  return MediaKind.File;
}

export function attachmentKind(type: MessageType, mime: string) {
  if (type === MessageType.file) return MediaKind.File;
  if (type === MessageType.audio) return MediaKind.Audio;
  const kind = mediaKind(mime);
  return isVisualMedia(kind) ? kind : MediaKind.File;
}
