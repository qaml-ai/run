import { Buffer } from "node:buffer";
import { invalid, OpenAICompatError } from "./errors.ts";
import type { Json } from "./mapping.ts";

export function toEpochSec(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

export function rejectUnknown(body: Json, allowed: ReadonlySet<string>): void {
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) {
      throw new OpenAICompatError(400, "invalid_request_error", `Unknown parameter: '${k}'.`, "unknown_parameter", k);
    }
  }
}

export function encodeTokenCursor(id: string): string {
  return Buffer.from(JSON.stringify({ a: id }), "utf8").toString("base64url");
}

export function decodeTokenCursor(raw: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { a?: unknown };
    if (typeof parsed.a === "string" && parsed.a.length > 0 && parsed.a.length <= 128) return parsed.a;
  } catch {
    // fall through
  }
  return raw;
}

export function parseLimit(raw: string | undefined, def = 20): number {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw invalid("`limit` must be an integer between 1 and 100.", "limit");
  }
  return n;
}

export function parseOrder(raw: string | undefined): "asc" | "desc" {
  if (raw === undefined || raw === "") return "desc";
  if (raw !== "asc" && raw !== "desc") throw invalid("`order` must be 'asc' or 'desc'.", "order");
  return raw;
}
