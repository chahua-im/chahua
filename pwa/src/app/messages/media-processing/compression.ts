import { isAnimatedImageFile } from './animated-image';
import { isHeicLikeMedia } from './file-type';
import { mediaDimensions } from './media-dimensions';

interface Dimensions {
  width: number;
  height: number;
}

export interface MediaProcessingOptions {
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  onQueueWait?: (waiting: boolean) => void;
}

interface CompressedMedia {
  file: File;
  dimensions?: Dimensions;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

function appendFileExtension(fileName: string, extension: string) {
  return `${Array.from(fileName)
    .slice(0, 255 - extension.length)
    .join('')}${extension}`;
}

const MAX_MEDIA_DIMENSION = 1920;
const MAX_IMAGE_SHORT_SIDE = 1400;
const MAX_IMAGE_PIXELS = 8_000_000;
const MAX_IMAGE_LONG_SIDE = 16_000;
const VIDEO_COMPRESSION_RATIO = 0.5;
const VIDEO_METADATA_TIMEOUT_MS = 5_000;
const IMAGE_COMPRESSION_RATIO = 0.75;
const IMAGE_EXPORT_FORMATS = [
  { type: 'image/webp', quality: 0.6, extension: '.webp' },
  { type: 'image/jpeg', quality: 0.8, extension: '.jpg' },
] as const;
const TRANSPARENT_IMAGE_EXPORT_FORMATS = [
  IMAGE_EXPORT_FORMATS[0],
  { type: 'image/png', quality: undefined, extension: '.png' },
] as const;

function calculateTargetVideoDimensions(
  width: number,
  height: number,
  max = MAX_MEDIA_DIMENSION,
): { width?: number; height?: number } {
  if (width <= max && height <= max) {
    return {};
  }

  return width > height ? { width: max } : { height: max };
}

function matchesVideoAspectRatio(source: Dimensions, width: number, height: number) {
  if (Math.sign(width - height) !== Math.sign(source.width - source.height)) return false;
  // Scaling and rounding to even encoder dimensions can shift the short edge by up to two pixels.
  const scale = Math.max(width, height) / Math.max(source.width, source.height);
  return Math.abs(Math.min(width, height) - Math.min(source.width, source.height) * scale) <= 2;
}

export async function compressVideo(
  file: File,
  dimensions?: Dimensions,
  { signal, onProgress }: MediaProcessingOptions = {},
): Promise<CompressedMedia> {
  if (!dimensions) return { file };

  const targetDimensions = calculateTargetVideoDimensions(dimensions.width, dimensions.height);

  try {
    const {
      ALL_FORMATS,
      BlobSource,
      BufferTarget,
      Conversion,
      getFirstEncodableVideoCodec,
      Input,
      Mp4OutputFormat,
      Output,
      Quality,
    } = await import('mediabunny');

    throwIfAborted(signal);
    const codec = await getFirstEncodableVideoCodec(['hevc', 'av1', 'vp9', 'avc', 'vp8'], {
      ...targetDimensions,
      quality: new Quality('low'),
    });
    throwIfAborted(signal);
    if (!codec) return { file, dimensions };

    const target = new BufferTarget();
    const conversion = await Conversion.init({
      input: new Input({ source: new BlobSource(file), formats: ALL_FORMATS }),
      output: new Output({ format: new Mp4OutputFormat(), target }),
      tracks: 'primary',
      video: { codec, ...targetDimensions, quality: new Quality('low') },
      audio: { quality: new Quality('low') },
      showWarnings: false,
    });

    if (signal?.aborted) {
      await conversion.cancel();
      throwIfAborted(signal);
    }

    if (conversion.discardedTracks.length > 0) {
      console.warn('[upload:compression] Video compression skipped, conversion would drop tracks', {
        discarded: conversion.discardedTracks.map(({ track, reason }) => ({ type: track.type, reason })),
      });
      return { file, dimensions };
    }

    conversion.onProgress = onProgress;
    const abortHandler = () => {
      void conversion.cancel();
    };
    signal?.addEventListener('abort', abortHandler);

    try {
      throwIfAborted(signal);
      await conversion.execute();
    } finally {
      signal?.removeEventListener('abort', abortHandler);
    }

    throwIfAborted(signal);
    const buffer = target.buffer;
    if (!buffer || buffer.byteLength >= file.size * VIDEO_COMPRESSION_RATIO) {
      return { file, dimensions };
    }

    const output = new File([buffer], appendFileExtension(file.name, '.mp4'), { type: 'video/mp4' });
    // Verify the display dimensions after the browser applies the output file's rotation metadata.
    const timeout = AbortSignal.timeout(VIDEO_METADATA_TIMEOUT_MS);
    const { width, height } = await mediaDimensions(output, signal ? AbortSignal.any([signal, timeout]) : timeout);
    throwIfAborted(signal);
    if (!width || !height || !matchesVideoAspectRatio(dimensions, width, height)) return { file, dimensions };
    return { file: output, dimensions: { width, height } };
  } catch (error) {
    throwIfAborted(signal);
    console.warn('[upload:compression] Video compression skipped/failed', error);
    return { file, dimensions };
  }
}

function calculateTargetImageDimensions(width: number, height: number): Dimensions {
  const scale = Math.min(
    1,
    MAX_IMAGE_SHORT_SIDE / Math.min(width, height),
    Math.sqrt(MAX_IMAGE_PIXELS / (width * height)),
    MAX_IMAGE_LONG_SIDE / Math.max(width, height),
  );
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

function canvasHasTransparency(context: OffscreenCanvasRenderingContext2D, { width, height }: Dimensions): boolean {
  // Read every alpha value, keeping each readback near 1 MiB rather than copying the whole canvas.
  const rowsPerRead = Math.max(1, Math.floor((256 * 1024) / width));
  for (let y = 0; y < height; y += rowsPerRead) {
    const { data } = context.getImageData(0, y, width, Math.min(rowsPerRead, height - y));
    for (let index = 3; index < data.length; index += 4) {
      if (data[index] !== 255) return true;
    }
  }
  return false;
}

let heicToModulePromise: Promise<typeof import('heic-to/csp')> | undefined;
let heicConversionTail = Promise.resolve();

function loadHeicTo() {
  heicToModulePromise ??= import('heic-to/csp');
  return heicToModulePromise;
}

function runHeicConversion<T>(
  operation: () => Promise<T>,
  { signal, onQueueWait }: MediaProcessingOptions,
): Promise<T> {
  throwIfAborted(signal);
  onQueueWait?.(true);
  const guardedOperation = () => {
    throwIfAborted(signal);
    onQueueWait?.(false);
    return operation();
  };
  const result = heicConversionTail.then(guardedOperation);
  heicConversionTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function compressImageSource(
  file: File,
  source: File | ImageBitmap,
  sourceDimensions: Dimensions,
  { signal, onProgress }: MediaProcessingOptions = {},
): Promise<CompressedMedia> {
  const isFileSource = source instanceof File;
  if (isFileSource) throwIfAborted(signal);

  const outputDimensions = calculateTargetImageDimensions(sourceDimensions.width, sourceDimensions.height);
  const bitmap = isFileSource
    ? await createImageBitmap(source, {
        imageOrientation: 'from-image',
        resizeWidth: outputDimensions.width,
        resizeHeight: outputDimensions.height,
        resizeQuality: 'high',
      })
    : source;

  let canvas: OffscreenCanvas;
  let hasTransparency: boolean;
  try {
    throwIfAborted(signal);
    canvas = new OffscreenCanvas(outputDimensions.width, outputDimensions.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create image compression canvas');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, outputDimensions.width, outputDimensions.height);
    hasTransparency = canvasHasTransparency(context, outputDimensions);
  } finally {
    bitmap.close();
  }
  onProgress?.(0.5);

  for (const format of hasTransparency ? TRANSPARENT_IMAGE_EXPORT_FORMATS : IMAGE_EXPORT_FORMATS) {
    throwIfAborted(signal);
    try {
      const blob = await canvas.convertToBlob({ type: format.type, quality: format.quality });
      throwIfAborted(signal);
      if (blob.type !== format.type) continue;

      onProgress?.(1);
      if (!isFileSource || blob.size < file.size * IMAGE_COMPRESSION_RATIO) {
        return {
          file: new File([blob], appendFileExtension(file.name, format.extension), { type: blob.type }),
          dimensions: outputDimensions,
        };
      }
      break;
    } catch (error) {
      throwIfAborted(signal);
      console.debug('[upload:compression] Image format unavailable', { type: format.type, error });
    }
  }

  return { file, dimensions: sourceDimensions };
}

export async function compressImage(
  file: File,
  dimensions?: Dimensions,
  options: MediaProcessingOptions = {},
): Promise<CompressedMedia> {
  if (await isAnimatedImageFile(file)) {
    return { file, dimensions };
  }

  if (dimensions) {
    return compressImageSource(file, file, dimensions, options);
  }

  if (!isHeicLikeMedia({ fileName: file.name, mimeType: file.type })) {
    return { file };
  }

  return runHeicConversion(async () => {
    const { heicTo } = await loadHeicTo();
    throwIfAborted(options.signal);
    const bitmap = await heicTo({ blob: file, type: 'bitmap' });
    return compressImageSource(file, bitmap, { width: bitmap.width, height: bitmap.height }, options);
  }, options);
}
