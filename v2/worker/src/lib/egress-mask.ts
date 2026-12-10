/**
 * Response masking of the egress gateway (`camelfs/container-do.ts`, `lib/egress-secrets.ts`): when a request had a
 * credential substituted, the response is scanned for that secret before the sandbox gets it, and every echo becomes
 * the fixed marker `[camelrun_masked]` (never the placeholder, so a working gateway is told apart from a no-op one).
 *
 * - What is masked: the secret as it is, URL-encoded, JSON-escaped, base64 (standard and URL-safe, padded or not, and
 *   the part that depends on the secret alone at each of the three alignments it can have inside a longer base64
 *   text) and hex (lower- and uppercase), and the exact Basic credentials value the gateway put on the request (an
 *   echo of `Authorization` returns that base64). Forms shorter than `MIN_MASK_CHARS` are not masked (they would
 *   corrupt ordinary text); native credentials need 8 characters.
 * - Where: every response header (a redirect's `Location` included) and every body, whatever its type: a binary one
 *   (images, audio, video, fonts, archives, PDF, wasm, git's `application/x-git-*`) too, as an upstream can label an
 *   echo with any type. Binary bodies stream (never buffered, so no added latency) and are byte-identical unless they
 *   hold a masked form: a git pack that did (a repository storing the secret) then fails git's checksum rather than
 *   hand the secret over.
 * - A masked body changes length, so `Content-Length`, `ETag` and `Content-Encoding` are dropped (the fetch already
 *   decoded gzip and br, the encodings the gateway asks for); a body in another encoding cannot be scanned and is
 *   refused with a 502 rather than passed on unmasked.
 * - Streaming: only the tail of a chunk that is the start of a masked form is held back (usually nothing), so a
 *   server-sent event stream keeps flowing. `X-Camelrun-Egress-Masked: 1` is set when masking fired in the headers or
 *   in a body small enough to be scanned before the headers go (a known length up to 8 MiB; an unknown one, as chunked
 *   and compressed responses have, up to 256 KiB that arrives within 2 s); an event or NDJSON stream, or a longer
 *   body, masks the same way but cannot change headers already sent.
 *
 * - A WebSocket upgrade's frames cannot be scanned: an upgrade answering a substituted request is refused (502).
 *
 * Masking is defence in depth. The boundary is the credential's allowed hosts: a secret stored upstream and read back
 * later by a request with no substitution (a write, then a GET) is not masked.
 */

import { DeadlineError, withTimeout } from "./reliable.ts";

export const EGRESS_MASK_MARKER = "[camelrun_masked]";
export const EGRESS_MASKED_HEADER = "X-Camelrun-Egress-Masked";
/** Shorter forms are not masked. */
export const MIN_MASK_CHARS = 8;
/** A body with a known length up to this is masked before its headers go (so the masked header is exact). */
export const MASK_BUFFER_MAX = 8 * 1024 * 1024;
/** A body of unknown length (chunked, HTTP/2, compressed) is buffered up to this, for up to this long, then streams. */
export const UNKNOWN_LENGTH_BUFFER_MAX = 256 * 1024;
export const UNKNOWN_LENGTH_BUFFER_MS = 2000;
/** Bodies that are streams by nature: never buffered, so each event goes on as it comes. */
const STREAMING_TYPES = /^\s*(text\/event-stream|application\/(x-)?ndjson|application\/jsonl|application\/x-jsonlines)\b/i;

const encoder = new TextEncoder();
const MARKER_BYTES = encoder.encode(EGRESS_MASK_MARKER);

function base64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * The base64 forms of `bytes`: the whole encoding (padded and not), and for each alignment the bytes can have inside a
 * longer encoded text (preceded by 0, 1 or 2 bytes mod 3), the characters whose bits all come from `bytes` (the ones
 * at each end also carry a neighbour's bits). Each in the standard and the URL-safe alphabet.
 */
function base64Forms(bytes: Uint8Array): string[] {
  const out: string[] = [];
  const whole = base64(bytes);
  out.push(whole, whole.replace(/=+$/, ""));
  for (let shift = 0; shift < 3; shift++) {
    const shifted = new Uint8Array(shift + bytes.length);
    shifted.set(bytes, shift);
    out.push(base64(shifted).slice(Math.ceil((8 * shift) / 6), Math.floor((8 * (shift + bytes.length)) / 6)));
  }
  return [...out, ...out.map((f) => f.replace(/\+/g, "-").replace(/\//g, "_"))];
}

/**
 * The forms of `secret` a response may echo (deduplicated): as it is; URL-encoded (upper- and lowercase hex, and the
 * form encoding with `+` for a space); JSON-escaped (as JavaScript does it, and as Go does it, with `<`, `>`, `&`
 * as `\u003c`, `\u003e`, `\u0026`); base64 of its UTF-8 bytes (`base64Forms`); hex of them, lower- and uppercase.
 */
export function secretMaskForms(secret: string): string[] {
  // Too short to mask (`MIN_MASK_CHARS`): so are its forms, though its base64 or hex may be 8 characters.
  if (secret.length < MIN_MASK_CHARS) return [];
  const forms = new Set<string>([secret]);
  try {
    const encoded = encodeURIComponent(secret);
    forms.add(encoded);
    forms.add(encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    const form = new URLSearchParams({ v: secret }).toString().slice(2);
    forms.add(form);
    forms.add(form.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  } catch {
    // A lone surrogate cannot be URL-encoded; the raw form is still masked.
  }
  const json = JSON.stringify(secret).slice(1, -1);
  forms.add(json);
  forms.add(json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026"));
  const bytes = encoder.encode(secret);
  for (const f of base64Forms(bytes)) forms.add(f);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  forms.add(hex);
  forms.add(hex.toUpperCase());
  return [...forms];
}

/**
 * The forms of the Basic credentials value the gateway put on a request (`base64("user:secret")`; the secret itself is
 * masked by its own `secretMaskForms`): as it is, and URL-encoded (`+`, `/`, `=`; upper- and lowercase hex), as a
 * redirect or a form echoes it. Its JSON escape is the same text; its own base64 and hex would only add patterns.
 */
export function basicMaskForms(encoded: string): string[] {
  const url = encodeURIComponent(encoded);
  return [...new Set([encoded, url, url.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())])];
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
 *
 * Linear in the body: each pattern's next occurrence is kept until a match passes it (a body with many echoes is not
 * rescanned per echo), the held-tail scan looks only at bytes some pattern starts with, and a chunk with nothing to
 * mask goes on as it came (no copy).
 */
export class ByteMasker {
  private held = new Uint8Array(0);
  private readonly patterns: Uint8Array[];
  /** The patterns by their first byte. */
  private readonly byFirst: (Uint8Array[] | undefined)[] = new Array(256);
  private readonly maxLen: number;
  fired = false;

  constructor(patterns: readonly string[]) {
    this.patterns = maskPatterns(patterns).map((p) => encoder.encode(p)).sort((a, b) => b.length - a.length);
    this.maxLen = this.patterns.reduce((m, p) => Math.max(m, p.length), 0);
    for (const p of this.patterns) (this.byFirst[p[0]!] ??= []).push(p);
  }

  get empty(): boolean {
    return this.patterns.length === 0;
  }

  push(chunk: Uint8Array, last: boolean): Uint8Array {
    if (this.patterns.length === 0) return chunk;
    const buf = this.held.length ? concat([this.held, chunk]) : chunk;
    const out: Uint8Array[] = [];
    let cursor = 0;
    // Before the last chunk, a match is final only when no pattern could still start at or before it and run past
    // the end of what has arrived (that one may be longer, or leftmost, once the next chunk comes): the output is the
    // same as for the whole body at once, wherever the chunks split.
    const tailStart = Math.max(0, buf.length - (this.maxLen - 1));
    let pendingCache = -1;
    let pendingCacheFrom = Infinity;
    const pendingFrom = (from: number): number => {
      if (last) return buf.length;
      // The first pending start at or after `from` is a property of `buf` alone: a result found from an earlier
      // `from` holds for every `from` up to it.
      if (pendingCacheFrom <= from && from <= pendingCache) return pendingCache;
      let found = buf.length;
      for (let j = Math.max(from, tailStart); j < buf.length; j++) {
        const candidates = this.byFirst[buf[j]!];
        if (!candidates) continue;
        const n = buf.length - j;
        if (candidates.some((p) => p.length > n && startsWith(buf, j, p, n))) {
          found = j;
          break;
        }
      }
      pendingCacheFrom = from;
      pendingCache = found;
      return found;
    };
    // Each pattern's next occurrence at or after the cursor: -2 not searched yet, -1 none left in `buf`.
    const next = new Int32Array(this.patterns.length).fill(-2);
    for (;;) {
      let best = -1;
      let bestLen = 0;
      for (let i = 0; i < this.patterns.length; i++) {
        let at = next[i]!;
        if (at === -1) continue;
        if (at < cursor) next[i] = at = indexOfBytes(buf, this.patterns[i]!, cursor);
        // Patterns are longest first: an equal position keeps the longer one.
        if (at !== -1 && (best === -1 || at < best)) {
          best = at;
          bestLen = this.patterns[i]!.length;
        }
      }
      if (best === -1 || pendingFrom(cursor) <= best) break;
      out.push(buf.subarray(cursor, best), MARKER_BYTES);
      cursor = best + bestLen;
      this.fired = true;
    }
    // The longest tail that could still become a match is held for the next chunk.
    const keepFrom = pendingFrom(cursor);
    this.held = keepFrom < buf.length ? buf.slice(keepFrom) : new Uint8Array(0);
    if (out.length === 0) return keepFrom === buf.length ? buf : buf.subarray(0, keepFrom);
    out.push(buf.subarray(cursor, keepFrom));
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

/** True for a known binary type: its body is masked as it streams, never buffered first. */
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
 * A WebSocket upgrade is refused (502; its frames are not HTTP bodies and cannot be scanned) and its socket closed.
 */
export async function maskEgressResponse(res: Response, masks: Iterable<string>): Promise<Response> {
  const patterns = maskPatterns(masks);
  if (patterns.length === 0) return res;
  const ws = (res as Response & { webSocket?: { accept?: () => void; close?: (code?: number, reason?: string) => void } | null }).webSocket;
  if (ws) {
    try {
      ws.accept?.();
      ws.close?.(1011, "camelRun cannot scan WebSocket frames for a substituted credential");
    } catch {
      // Already closed: nothing to release.
    }
    return maskFailed("a WebSocket upgrade's frames");
  }
  let fired = false;
  const headers = new Headers();
  for (const [k, v] of res.headers) {
    const masked = maskString(v, patterns);
    if (masked !== v) fired = true;
    headers.append(k, masked);
  }
  const init = (h: Headers) => ({ status: res.status, statusText: res.statusText, headers: h });
  if (res.body === null) {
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
  const contentType = res.headers.get("content-type");
  const streaming = STREAMING_TYPES.test(contentType ?? "") || isBinaryContentType(contentType);
  const reader = res.body.getReader();
  const firstParts: Uint8Array[] = [];
  /** A read still in flight when buffering stopped: the stream below takes it first. */
  let inFlight: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  if (!streaming && (!Number.isFinite(length) || length <= MASK_BUFFER_MAX)) {
    // Masked whole when it fits, so the masked header is exact. A known length reads up to the cap (a decoded body can
    // be larger than its Content-Length); an unknown one (chunked, HTTP/2, compressed) up to UNKNOWN_LENGTH_BUFFER_MAX
    // and for at most UNKNOWN_LENGTH_BUFFER_MS, so a slow stream of another type still flows.
    const known = Number.isFinite(length);
    const cap = known ? MASK_BUFFER_MAX : UNKNOWN_LENGTH_BUFFER_MAX;
    const deadline = known ? null : Date.now() + UNKNOWN_LENGTH_BUFFER_MS;
    let size = 0;
    let done = false;
    while (size <= cap) {
      const read = reader.read();
      let r: ReadableStreamReadResult<Uint8Array> | "timeout";
      if (deadline === null) {
        r = await read;
      } else {
        const left = deadline - Date.now();
        r = left <= 0 ? "timeout" : await withTimeout(read, left, "egress mask: first body bytes").catch((err: unknown) => {
          if (err instanceof DeadlineError) return "timeout" as const;
          throw err;
        });
      }
      if (r === "timeout") {
        inFlight = read;
        read.catch(() => {}); // Its error reaches the stream's pull, not an unhandled rejection.
        break;
      }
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
        const r = await (inFlight ?? reader.read());
        inFlight = null;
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
