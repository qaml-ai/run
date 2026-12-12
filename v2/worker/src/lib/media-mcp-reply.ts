/**
 * Bounded valid-JSON reply helper for Hosted MCP media/voice/utility tools.
 * Places pagination and metadata fields first and trims large strings/arrays
 * under `MAX_MEDIA_REPLY_BYTES` (40 KB UTF-8) without ever truncating JSON mid-token.
 */

import { headOf, jsonBytes, largestField, replyParts } from "./mcp-reply.ts";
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

function boundedErrorValue(err: unknown): unknown {
  if (typeof err === "string") {
    return err.length > 1000 ? `${headOf(err, 1000)}…` : err;
  }
  if (err && typeof err === "object" && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.length > 1000) {
      return { ...rec, message: `${headOf(rec.message, 1000)}…` };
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
  const { body, notes, original: originalLengths, assemble } = replyParts(value, HEAD_KEYS, {
    reserved: HEAD_KEY_SET,
    sanitizeError: boundedErrorValue,
    strictNotes: true,
  });
  let out = assemble();
  while (jsonBytes(out, "null") > maxBytes) {
    const key = largestField(body, Object.keys(body), "null");
    if (key === undefined) break;
    const current = body[key];
    if (typeof current === "string" && current.length >= 200) {
      originalLengths[key] ??= current.length;
      const nextLen = Math.max(100, Math.floor(current.length / 2));
      const trimmed = `${headOf(current, nextLen)}…`;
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
