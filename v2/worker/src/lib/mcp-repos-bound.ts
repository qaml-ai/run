/**
 * Compact, cursor-first JSON bounding for Hosted MCP tool replies (`hosted-mcp-repos.ts`): ensures replies stay
 * valid parseable JSON within `maxBytes` (~40 KB by default), keeping pagination/status fields before data arrays.
 */
import { ApiError } from "../types.ts";

export const MCP_REPOS_DEFAULT_MAX_BYTES = 40_000;
export const MCP_REPOS_MAX_READ_ALL_BYTES = 48 * 1024;

const MIN_KEPT_TEXT = 200;
const utf8 = new TextEncoder();
const jsonBytes = (value: unknown): number => utf8.encode(JSON.stringify(value)).byteLength;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

function clipUtf16Safe(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const end = maxChars > 0 && isHighSurrogate(value.charCodeAt(maxChars - 1)) ? maxChars - 1 : maxChars;
  return `${value.slice(0, end)}…`;
}

/** Parses a non-negative integer decimal cursor, throwing `400 invalid_cursor` on malformed values. */
export function parseOffsetCursor(cursor?: string): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  const trimmed = String(cursor).trim();
  const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  return parsed;
}

const DEFAULT_HEAD_KEYS = [
  "repoId", "agentId", "agentKey", "swarmId", "taskId", "activeRunId",
  "commit", "ref", "from", "to", "status", "identical",
  "total", "offset", "limit", "returned", "cursor", "nextCursor", "more",
  "truncated", "truncatedFields", "summary", "hint", "deleted", "ok",
] as const;

const DEFAULT_HEAD_KEY_SET = new Set<string>(DEFAULT_HEAD_KEYS);
const PROTECTED_SINGLE_ITEM_KEYS = new Set(["truncated", "id", "path", "runId", "agentId", "commit"]);

function largestJsonKey(obj: Record<string, unknown>, keys: readonly string[]): string {
  let best = keys[0]!;
  let bestBytes = jsonBytes(obj[best]);
  for (let i = 1; i < keys.length; i++) {
    const k = keys[i]!;
    const sz = jsonBytes(obj[k]);
    if (sz > bestBytes) {
      bestBytes = sz;
      best = k;
    }
  }
  return best;
}

export function boundJsonReply(
  reply: Record<string, unknown>,
  opts: { maxBytes?: number; restHint?: string; headKeys?: readonly string[] } = {},
): Record<string, unknown> {
  const maxBytes = opts.maxBytes ?? MCP_REPOS_DEFAULT_MAX_BYTES;
  const orderedHeadKeys = opts.headKeys?.length
    ? [...new Set([...DEFAULT_HEAD_KEYS, ...opts.headKeys])]
    : DEFAULT_HEAD_KEYS;
  const headKeySet = opts.headKeys?.length ? new Set<string>(orderedHeadKeys) : DEFAULT_HEAD_KEY_SET;

  const booleanTruncated = typeof reply.truncated === "boolean";
  const head: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (const key of orderedHeadKeys) {
    if (key === "truncated" && !booleanTruncated) continue;
    if (key === "truncatedFields") continue;
    if (reply[key] !== undefined) head[key] = reply[key];
  }
  for (const [key, value] of Object.entries(reply)) {
    if (value === undefined) continue;
    if (key === "truncated" || key === "truncatedFields") continue;
    if (!headKeySet.has(key)) body[key] = value;
  }

  const notes: Record<string, string> = {
    ...(!booleanTruncated && reply.truncated && typeof reply.truncated === "object"
      ? (reply.truncated as Record<string, string>)
      : {}),
    ...(reply.truncatedFields && typeof reply.truncatedFields === "object"
      ? (reply.truncatedFields as Record<string, string>)
      : {}),
  };

  const assemble = () => {
    const out: Record<string, unknown> = {};
    const hasNotes = Object.keys(notes).length > 0;
    for (const key of orderedHeadKeys) {
      if (key === "truncated") {
        if (booleanTruncated) {
          out.truncated = Boolean(head.truncated) || hasNotes;
        } else if (hasNotes) {
          out.truncated = notes;
        }
      } else if (key === "truncatedFields") {
        if (booleanTruncated && hasNotes) out.truncatedFields = notes;
      } else if (head[key] !== undefined) {
        out[key] = head[key];
      }
    }
    return Object.assign(out, body);
  };

  const original: Record<string, number> = {};
  const suffix = opts.restHint ? `; ${opts.restHint}` : "";

  let out = assemble();
  while (jsonBytes(out) > maxBytes) {
    const keys = Object.keys(body);
    if (keys.length === 0) break;
    const key = largestJsonKey(body, keys);
    const value = body[key];

    if (Array.isArray(value) && value.length > 1) {
      original[key] ??= value.length;
      const kept = value.slice(0, Math.floor(value.length / 2));
      body[key] = kept;
      if (typeof head.returned === "number") head.returned = kept.length;
      if (typeof head.offset === "number") head.nextCursor = String(head.offset + kept.length);
      notes[key] = `kept the first ${kept.length} of ${original[key]}${suffix}`;
      out = assemble();
      continue;
    }

    if (Array.isArray(value) && value.length === 1) {
      const first = value[0];
      if (first && typeof first === "object" && !Array.isArray(first)) {
        const obj = first as Record<string, unknown>;
        const candidateKeys = Object.keys(obj).filter((k) => !PROTECTED_SINGLE_ITEM_KEYS.has(k) && obj[k] !== undefined);
        const searchKeys = candidateKeys.length > 0
          ? candidateKeys
          : Object.keys(obj).filter((k) => k !== "truncated" && obj[k] !== undefined);
        if (searchKeys.length > 0) {
          const subKey = largestJsonKey(obj, searchKeys);
          const subVal = obj[subKey];
          if (typeof subVal === "string" && subVal.length >= MIN_KEPT_TEXT * 2) {
            body[key] = [{ ...obj, [subKey]: clipUtf16Safe(subVal, Math.floor(subVal.length / 2)), truncated: true }];
            notes[key] = `trimmed ${key}[0].${subKey}${suffix}`;
            out = assemble();
            continue;
          }
          if (Object.keys(obj).length > 1) {
            const copy = { ...obj, truncated: true } as Record<string, unknown>;
            delete copy[subKey];
            body[key] = [copy];
            notes[key] = `omitted ${key}[0].${subKey}${suffix}`;
            out = assemble();
            continue;
          }
        }
      } else if (typeof first === "string" && first.length >= MIN_KEPT_TEXT * 2) {
        body[key] = [clipUtf16Safe(first, Math.floor(first.length / 2))];
        notes[key] = `trimmed ${key}[0]${suffix}`;
        out = assemble();
        continue;
      }
      delete body[key];
      notes[key] = `left out (too large for one reply)${suffix}`;
      out = assemble();
      continue;
    }

    if (typeof value === "string" && value.length >= MIN_KEPT_TEXT * 2) {
      original[key] ??= value.length;
      body[key] = clipUtf16Safe(value, Math.floor(value.length / 2));
      notes[key] = `kept the first ${(body[key] as string).length - 1} of ${original[key]} characters${suffix}`;
      out = assemble();
      continue;
    }

    delete body[key];
    notes[key] = `left out (too large for one reply)${suffix}`;
    out = assemble();
  }

  return out;
}
