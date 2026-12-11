/**
 * Bounded valid-JSON reply helper for Hosted MCP media/voice/utility tools.
 * Places pagination and metadata fields first and trims large strings/arrays
 * under `MAX_MEDIA_REPLY_BYTES` (40 KB UTF-8) without ever truncating JSON mid-token.
 */

export const MAX_MEDIA_REPLY_BYTES = 40_000;

const HEAD_KEYS = [
  "action",
  "id",
  "mediaId",
  "status",
  "model",
  "provider",
  "host",
  "limit",
  "cursor",
  "nextCursor",
  "total",
  "count",
  "truncated",
  "costUsd",
  "usage",
  "ms",
  "url",
  "path",
  "expiresAt",
  "contentType",
  "width",
  "height",
  "sizeBytes",
  "ok",
  "deleted",
  "flagged",
  "error",
] as const;

const HEAD_KEY_SET = new Set<string>(HEAD_KEYS);
const encoder = new TextEncoder();

function jsonByteSize(value: unknown): number {
  return encoder.encode(JSON.stringify(value) ?? "null").byteLength;
}

function surrogateSafeHead(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (maxUnits >= text.length) return text;
  const code = text.charCodeAt(maxUnits - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? maxUnits - 1 : maxUnits;
  return text.slice(0, end);
}

function boundedErrorValue(err: unknown): unknown {
  if (typeof err === "string") {
    return err.length > 1000 ? `${surrogateSafeHead(err, 1000)}…` : err;
  }
  if (err && typeof err === "object" && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.length > 1000) {
      return { ...rec, message: `${surrogateSafeHead(rec.message, 1000)}…` };
    }
  }
  return err;
}

/**
 * Bounds a JSON response object to `maxBytes` UTF-8 bytes of valid JSON with
 * pagination/metadata keys placed before large arrays and text fields.
 */
export function boundMediaJsonReply<T extends Record<string, unknown>>(
  value: T,
  opts: { maxBytes?: number; restHint?: string } = {},
): Record<string, unknown> {
  const maxBytes = opts.maxBytes ?? MAX_MEDIA_REPLY_BYTES;
  const restHint = opts.restHint ?? "use a smaller limit or cursor";
  const head: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};

  for (const key of HEAD_KEYS) {
    if (value[key] !== undefined) head[key] = value[key];
  }
  if (head.error !== undefined) head.error = boundedErrorValue(head.error);
  for (const [key, entry] of Object.entries(value)) {
    if (!HEAD_KEY_SET.has(key) && entry !== undefined) body[key] = entry;
  }

  const notes: Record<string, string> =
    head.truncated && typeof head.truncated === "object" && !Array.isArray(head.truncated)
      ? { ...(head.truncated as Record<string, string>) }
      : {};

  const assemble = () => {
    const out: Record<string, unknown> = {};
    for (const key of HEAD_KEYS) {
      if (key === "truncated") {
        if (Object.keys(notes).length > 0) out.truncated = notes;
      } else if (head[key] !== undefined) {
        out[key] = head[key];
      }
    }
    return Object.assign(out, body);
  };

  const originalLengths: Record<string, number> = {};
  let out = assemble();
  while (jsonByteSize(out) > maxBytes) {
    const keys = Object.keys(body);
    if (keys.length === 0) break;
    let key = keys[0]!;
    let maxSize = jsonByteSize(body[key]);
    for (let i = 1; i < keys.length; i++) {
      const candidate = keys[i]!;
      const sz = jsonByteSize(body[candidate]);
      if (sz > maxSize) {
        maxSize = sz;
        key = candidate;
      }
    }
    const current = body[key];
    if (typeof current === "string" && current.length >= 200) {
      originalLengths[key] ??= current.length;
      const nextLen = Math.max(100, Math.floor(current.length / 2));
      const trimmed = `${surrogateSafeHead(current, nextLen)}…`;
      body[key] = trimmed;
      notes[key] = `kept first ${trimmed.length - 1} of ${originalLengths[key]} chars; ${restHint}`;
    } else if (Array.isArray(current) && current.length > 1) {
      originalLengths[key] ??= current.length;
      const kept = current.slice(0, Math.floor(current.length / 2));
      body[key] = kept;
      notes[key] = `kept first ${kept.length} of ${originalLengths[key]}; ${restHint}`;
    } else {
      delete body[key];
      notes[key] = `omitted (exceeded ${maxBytes}-byte reply cap); ${restHint}`;
    }
    out = assemble();
  }
  return out;
}
