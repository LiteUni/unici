const textDecoder = new TextDecoder();

export type BoundedReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 413; error: string };

interface BodyReadable {
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

function parseContentLength(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) {
      return null;
    }
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export async function readBoundedBytes(
  source: BodyReadable,
  maxBytes: number,
  label = "request body",
): Promise<BoundedReadResult<Uint8Array<ArrayBuffer>>> {
  const declaredLength = parseContentLength(source.headers.get("content-length"));
  if (declaredLength !== null && declaredLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `${label} exceeds limit of ${maxBytes} bytes`,
    };
  }

  if (source.body === null) {
    const buffer = await source.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `${label} exceeds limit of ${maxBytes} bytes`,
      };
    }
    return { ok: true, value: new Uint8Array(buffer) };
  }

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return {
          ok: false,
          status: 413,
          error: `${label} exceeds limit of ${maxBytes} bytes`,
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: combined };
}

export async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
): Promise<BoundedReadResult<unknown>> {
  const bytesResult = await readBoundedBytes(request, maxBytes);
  if (!bytesResult.ok) {
    return bytesResult;
  }
  try {
    return { ok: true, value: JSON.parse(textDecoder.decode(bytesResult.value)) };
  } catch {
    return { ok: false, status: 400, error: "invalid JSON body" };
  }
}
