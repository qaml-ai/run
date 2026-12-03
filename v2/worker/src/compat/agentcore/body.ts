import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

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

type WebBody = { body: ReadableStream<Uint8Array> | null; headers: Headers };

export const readBytesLimitedEffect = Effect.fn("AgentCore.readBytesLimited")(function*(source: WebBody, max: number) {
  const body = source.body;
  const cancel = () => Effect.promise(async () => { await body?.cancel().catch(() => {}); });
  const declared = source.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
    yield* cancel();
    return yield* Effect.fail(new BodyTooLargeError(max));
  }
  if (!body) return new Uint8Array();
  const { chunks, size } = yield* Stream.fromReadableStream({
    evaluate: () => body,
    onError: (cause) => cause,
    releaseLockOnEnd: true,
  }).pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Uint8Array[], size: 0 }),
      (state, chunk: Uint8Array) => {
        state.size += chunk.byteLength;
        if (state.size > max) return Effect.fail(new BodyTooLargeError(max));
        state.chunks.push(chunk);
        return Effect.succeed(state);
      },
    ),
    Effect.onError(cancel),
  );
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
});

export function readBytesLimited(source: WebBody, max: number): Promise<Uint8Array> {
  return Effect.runPromise(readBytesLimitedEffect(source, max));
}

export const readTextLimitedEffect = Effect.fn("AgentCore.readTextLimited")(
  (source: WebBody, max: number) => Effect.map(readBytesLimitedEffect(source, max), (bytes) => new TextDecoder().decode(bytes)),
);

export function readTextLimited(source: WebBody, max: number): Promise<string> {
  return Effect.runPromise(readTextLimitedEffect(source, max));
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
