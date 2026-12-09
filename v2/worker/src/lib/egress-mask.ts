/**
 * Response masking of the egress gateway (`camelfs/container-do.ts`, `lib/egress-secrets.ts`): when a request had a
 * credential substituted, the response is scanned for that secret before the sandbox gets it, and every echo becomes
 * the fixed marker `[camelrun_masked]` (never the placeholder, so a working gateway is told apart from a no-op one).
 *
 * - What is masked: the secret as it is, URL-encoded and JSON-escaped, and the exact Basic credentials value the
 *   gateway put on the request (an echo of `Authorization` returns that base64). Forms shorter than
 *   `MIN_MASK_CHARS` are not masked (they would corrupt ordinary text); native credentials need 8 characters.
 * - Where: every response header (a redirect's `Location` included) and the body, unless the body is a known binary
 *   type (images, audio, video, fonts, archives, PDF, wasm, git's `application/x-git-*`). `application/octet-stream`
 *   and an absent type are masked.
 * - A masked body changes length, so `Content-Length`, `ETag` and `Content-Encoding` are dropped (the fetch already
 *   decoded gzip and br, the encodings the gateway asks for); a body in another encoding cannot be scanned and is
 *   refused with a 502 rather than passed on unmasked.
 * - Streaming: only the tail of a chunk that is the start of a masked form is held back (usually nothing), so a
 *   server-sent event stream keeps flowing. `X-Camelrun-Egress-Masked: 1` is set when masking fired in the headers or
 *   in a body small enough to be scanned before the headers go (known length up to 8 MiB); a streamed body masks the
 *   same way but cannot change headers already sent.
 *
 * Masking is defence in depth. The boundary is the credential's allowed hosts: a secret stored upstream and read back
 * later by a request with no substitution (a write, then a GET) is not masked.
 */

export const EGRESS_MASK_MARKER = "[camelrun_masked]";
export const EGRESS_MASKED_HEADER = "X-Camelrun-Egress-Masked";
/** Shorter forms are not masked. */
export const MIN_MASK_CHARS = 8;
/** A body with a known length up to this is masked before its headers go (so the masked header is exact). */
export const MASK_BUFFER_MAX = 8 * 1024 * 1024;

const encoder = new TextEncoder();
const MARKER_BYTES = encoder.encode(EGRESS_MASK_MARKER);

/** The forms of `secret` a response may echo: as it is, URL-encoded and JSON-escaped (deduplicated). */
export function secretMaskForms(secret: string): string[] {
  const forms = new Set<string>([secret]);
  try {
    forms.add(encodeURIComponent(secret));
  } catch {
    // A lone surrogate cannot be URL-encoded; the raw form is still masked.
  }
  forms.add(JSON.stringify(secret).slice(1, -1));
  return [...forms];
}

/** The patterns to mask, longest first (a longer overlapping form wins), without short or repeated ones. */
export function maskPatterns(masks: Iterable<string>): string[] {
  return [...new Set([...masks].filter((m) => m.length >= MIN_MASK_CHARS))].sort((a, b) => b.length - a.length);
}

/** `value` with every pattern replaced (patterns longest first). */
export function maskString(value: string, patterns: readonly string[]): string {
  let out = value;
  for (const p of patterns) if (out.includes(p)) out = out.split(p).join(EGRESS_MASK_MARKER);
  return out;
}

function indexOfBytes(buf: Uint8Array, pat: Uint8Array, from: number): number {
  const first = pat[0]!;
  const last = buf.length - pat.length;
  for (let i = buf.indexOf(first, from); i !== -1 && i <= last; i = buf.indexOf(first, i + 1)) {
    let ok = true;
    for (let j = 1; j < pat.length; j++) {
      if (buf[i + j] !== pat[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * Replaces patterns in a byte stream. A chunk's bytes are final except a tail that is a proper prefix of some
 * pattern: only that is held for the next chunk.
 */
export class ByteMasker {
  private held = new Uint8Array(0);
  private readonly patterns: Uint8Array[];
  private readonly maxLen: number;
  fired = false;

  constructor(patterns: readonly string[]) {
    this.patterns = maskPatterns(patterns).map((p) => encoder.encode(p)).sort((a, b) => b.length - a.length);
    this.maxLen = this.patterns.reduce((m, p) => Math.max(m, p.length), 0);
  }

  get empty(): boolean {
    return this.patterns.length === 0;
  }

  push(chunk: Uint8Array, last: boolean): Uint8Array {
    if (this.patterns.length === 0) return chunk;
    const buf = this.held.length ? concat([this.held, chunk]) : chunk;
    const out: Uint8Array[] = [];
    let cursor = 0;
    for (;;) {
      let best = -1;
      let bestLen = 0;
      for (const p of this.patterns) {
        const at = indexOfBytes(buf, p, cursor);
        // Patterns are longest first: an equal position keeps the longer one.
        if (at !== -1 && (best === -1 || at < best)) {
          best = at;
          bestLen = p.length;
        }
      }
      if (best === -1) break;
      out.push(buf.subarray(cursor, best), MARKER_BYTES);
      cursor = best + bestLen;
      this.fired = true;
    }
    let keepFrom = buf.length;
    if (!last) {
      // The longest tail that could still become a match.
      for (let j = Math.max(cursor, buf.length - (this.maxLen - 1)); j < buf.length; j++) {
        const n = buf.length - j;
        if (this.patterns.some((p) => p.length > n && startsWith(buf, j, p, n))) {
          keepFrom = j;
          break;
        }
      }
    }
    out.push(buf.subarray(cursor, keepFrom));
    this.held = buf.slice(keepFrom);
    return concat(out);
  }
}

function startsWith(buf: Uint8Array, at: number, p: Uint8Array, n: number): boolean {
  for (let k = 0; k < n; k++) if (buf[at + k] !== p[k]) return false;
  return true;
}

/** Exported for tests: masks `chunks` as a stream would. */
export function maskChunks(chunks: Uint8Array[], patterns: readonly string[]): { bytes: Uint8Array; fired: boolean } {
  const m = new ByteMasker(patterns);
  const parts = chunks.map((c, i) => m.push(c, i === chunks.length - 1));
  if (chunks.length === 0) parts.push(m.push(new Uint8Array(0), true));
  return { bytes: concat(parts), fired: m.fired };
}

const BINARY_TYPES = [
  /^image\//, /^audio\//, /^video\//, /^font\//,
  /^application\/x-git-/,
  /^application\/(zip|gzip|x-gzip|x-tar|x-bzip2|x-xz|zstd|x-7z-compressed|x-rar-compressed|pdf|wasm|vnd\.oci\.image\.layer[^;]*|vnd\.docker\.image\.rootfs[^;]*)\s*(;|$)/,
];

/** True when a body of this content type is passed through unmasked (a known binary type). */
export function isBinaryContentType(contentType: string | null): boolean {
  const ct = (contentType ?? "").trim().toLowerCase();
  if (!ct) return false;
  return BINARY_TYPES.some((re) => re.test(ct));
}

/** Encodings the fetch decodes (and so the only ones the gateway asks for on a substituted request). */
export const DECODED_ENCODINGS = new Set(["", "identity", "gzip", "x-gzip", "br"]);
export const SUBSTITUTED_ACCEPT_ENCODING = "gzip, br";

function maskFailed(why: string): Response {
  return new Response(`camelRun could not scan this response for the substituted credential (${why}), so it was not passed on.\n`, {
    status: 502,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Camelrun-Egress": "mask_failed" },
  });
}

/**
 * `res` with every echo of `masks` replaced by the marker (see the module comment). `masks` empty: `res` as it is.
 * A WebSocket upgrade is returned as it is (its frames are not HTTP bodies).
 */
export async function maskEgressResponse(res: Response, masks: Iterable<string>): Promise<Response> {
  const patterns = maskPatterns(masks);
  if (patterns.length === 0) return res;
  if ((res as Response & { webSocket?: unknown }).webSocket) return res;
  let fired = false;
  const headers = new Headers();
  for (const [k, v] of res.headers) {
    const masked = maskString(v, patterns);
    if (masked !== v) fired = true;
    headers.append(k, masked);
  }
  const init = (h: Headers) => ({ status: res.status, statusText: res.statusText, headers: h });
  if (res.body === null || isBinaryContentType(res.headers.get("content-type"))) {
    if (fired) headers.set(EGRESS_MASKED_HEADER, "1");
    return new Response(res.body, init(headers));
  }
  const encoding = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (!DECODED_ENCODINGS.has(encoding)) {
    await res.body.cancel().catch(() => {});
    return maskFailed(`Content-Encoding ${encoding.slice(0, 40)}`);
  }
  headers.delete("content-length");
  headers.delete("etag");
  headers.delete("content-encoding");
  const masker = new ByteMasker(patterns);
  const length = Number(res.headers.get("content-length") ?? NaN);
  const streaming = /^text\/event-stream/i.test(res.headers.get("content-type") ?? "");
  const reader = res.body.getReader();
  const firstParts: Uint8Array[] = [];
  let done = false;
  if (!streaming && Number.isFinite(length) && length <= MASK_BUFFER_MAX) {
    // Read up to the cap (a decoded body can be larger than its Content-Length): masked whole when it fits.
    let size = 0;
    while (size <= MASK_BUFFER_MAX) {
      const r = await reader.read();
      if (r.done) {
        done = true;
        break;
      }
      firstParts.push(r.value);
      size += r.value.byteLength;
    }
    if (done) {
      const bytes = masker.push(concat(firstParts), true);
      if (fired || masker.fired) headers.set(EGRESS_MASKED_HEADER, "1");
      return new Response(bytes, init(headers));
    }
  }
  if (fired) headers.set(EGRESS_MASKED_HEADER, "1");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (firstParts.length) {
        const out = masker.push(concat(firstParts), false);
        if (out.length) controller.enqueue(out);
      }
    },
    async pull(controller) {
      try {
        const r = await reader.read();
        if (r.done) {
          const out = masker.push(new Uint8Array(0), true);
          if (out.length) controller.enqueue(out);
          controller.close();
          return;
        }
        const out = masker.push(r.value, false);
        if (out.length) controller.enqueue(out);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, init(headers));
}
