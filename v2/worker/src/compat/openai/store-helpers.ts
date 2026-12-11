import { Buffer } from "node:buffer";
import { invalid, OpenAICompatError } from "./errors.ts";
import { normalizeMetadata, type Json } from "./mapping.ts";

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

const STORE_FIELDS = new Set(["name", "metadata"]);

export function storeMetadata(body: Json) {
  rejectUnknown(body, STORE_FIELDS);
  return body.metadata === undefined || body.metadata === null ? body.metadata : normalizeMetadata(body.metadata, "metadata");
}

export function storePatch(body: Json) {
  const metadata = storeMetadata(body);
  return { name: body.name, metadata, replaceMetadata: true, allowClearName: true, maxNameLength: 256 };
}

export function tokenPageQuery(req: { query(name: string): string | undefined }) {
  const limit = parseLimit(req.query("limit"));
  const order = parseOrder(req.query("order"));
  const rawPage = req.query("page");
  return { limit, order, afterId: rawPage ? decodeTokenCursor(rawPage) : undefined };
}

export function tokenPage(rows: readonly { id: string }[], next: unknown, data: Json[]) {
  const lastId = rows.at(-1)?.id;
  const hasMore = Boolean(next) && Boolean(lastId);
  return {
    object: "list",
    data,
    next_page: hasMore && lastId ? encodeTokenCursor(lastId) : null,
    has_more: hasMore,
  };
}

export function storeView(object: "agents.memory_store" | "agents.history_store") {
  return (s: { id: string; createdAt: string; name?: string | null; metadata: object }): Json => ({
    id: s.id,
    object,
    created_at: toEpochSec(s.createdAt),
    name: s.name || null,
    metadata: Object.keys(s.metadata).length > 0 ? s.metadata : null,
  });
}
