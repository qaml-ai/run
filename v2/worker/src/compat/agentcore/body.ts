/**
 * Read a request or response body into memory with a byte cap enforced while streaming: a declared Content-Length
 * over the cap is refused before reading, and an undeclared (chunked) body is cancelled as soon as it passes the cap,
 * so at most `max` bytes plus one chunk are ever held. Sizes are bytes, not UTF-16 code units.
 */
export class BodyTooLargeError extends Error {
  readonly max: number;
  constructor(max: number) {
    super(`Body over ${max} bytes`);
    this.max = max;
  }
}

export async function readBytesLimited(source: { body: ReadableStream<Uint8Array> | null; headers: Headers }, max: number): Promise<Uint8Array> {
  const declared = source.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
    await source.body?.cancel().catch(() => {});
    throw new BodyTooLargeError(max);
  }
  if (!source.body) return new Uint8Array();
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError(max);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

export async function readTextLimited(source: { body: ReadableStream<Uint8Array> | null; headers: Headers }, max: number): Promise<string> {
  return new TextDecoder().decode(await readBytesLimited(source, max));
}

const enc = new TextEncoder();
/** UTF-8 byte length of a string. */
export function utf8Bytes(s: string): number {
  return enc.encode(s).byteLength;
}

/** UTF-8 byte length of a value's JSON serialization. */
export function jsonBytes(v: unknown): number {
  return utf8Bytes(JSON.stringify(v) ?? "");
}
