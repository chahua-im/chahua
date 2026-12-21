import { firstValueFrom, from, fromEvent, takeUntil } from 'rxjs';

export async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await firstValueFrom(from(work).pipe(takeUntil(fromEvent(signal, 'abort'))));
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}

export async function mediaDimensions(file: File, signal?: AbortSignal): Promise<{ width?: number; height?: number }> {
  signal?.throwIfAborted();
  if (!/^(image|video)\//.test(file.type)) return {};
  const url = URL.createObjectURL(file);
  let image: HTMLImageElement | undefined;
  let video: HTMLVideoElement | undefined;
  try {
    if (file.type.startsWith('image/')) {
      image = new Image();
      image.src = url;
      await (signal ? abortable(image.decode(), signal) : image.decode());
      return { width: image.naturalWidth, height: image.naturalHeight };
    }
    const element = document.createElement('video');
    video = element;
    const metadata = new Promise<{ width?: number; height?: number }>((resolve, reject) => {
      element.preload = 'metadata';
      element.onloadedmetadata = () => {
        resolve({ width: element.videoWidth, height: element.videoHeight });
      };
      element.onerror = () => reject(new Error('无法读取视频'));
      element.src = url;
    });
    return await (signal ? abortable(metadata, signal) : metadata);
  } finally {
    if (image) image.removeAttribute('src');
    if (video) {
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
    }
    URL.revokeObjectURL(url);
  }
}
