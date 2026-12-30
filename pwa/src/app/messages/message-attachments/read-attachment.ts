export interface AttachmentProgress {
  received: number;
  total?: number;
  percent?: number;
}

export function attachmentProgress(received: number, total?: number): AttachmentProgress {
  if (!total || !Number.isSafeInteger(total) || received > total) return { received };
  return { received, total, percent: Math.floor((received / total) * 100) };
}

export function readAttachment(
  response: Response,
  size: number | undefined,
  progress: (value: AttachmentProgress) => void,
) {
  if (!response.body) return response.blob();
  const encoding = response.headers.get('Content-Encoding');
  const total =
    size || (encoding == null || encoding === 'identity' ? Number(response.headers.get('Content-Length')) : 0);

  let received = 0;
  progress(attachmentProgress(received, total));
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        progress(attachmentProgress(received, total));
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, { headers: response.headers }).blob();
}
