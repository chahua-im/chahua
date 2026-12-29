export interface AttachmentProgress {
  received: number;
  total: number;
  percent: number;
}

// Report bytes at whole percentage changes only when the decoded length is known.
export function readAttachment(
  response: Response,
  size: number | undefined,
  progress: (value?: AttachmentProgress) => void,
) {
  const encoding = response.headers.get('Content-Encoding');
  const total =
    size || (encoding == null || encoding === 'identity' ? Number(response.headers.get('Content-Length')) : 0);
  if (!response.body || !Number.isSafeInteger(total) || total <= 0) return response.blob();

  let received = 0;
  let previous: number | undefined = 0;
  progress({ received, total, percent: 0 });
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        const value = received <= total ? Math.floor((received / total) * 100) : undefined;
        if (value !== previous) {
          previous = value;
          progress(value == null ? undefined : { received, total, percent: value });
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, { headers: response.headers }).blob();
}
