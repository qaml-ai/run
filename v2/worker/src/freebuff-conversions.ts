/**
 * Freebuff signup conversions (v2/shared/freebuff.ts has the tag, the country gate and the click id rules).
 *
 * The console's sign-up keeps a new account's Freebuff click id on its `ops_tenants` row in the `__console_accounts__`
 * TenantDO (`freebuff_click_id`, `freebuff_click_id_captured_at`), never overwriting one already there. The same write
 * queues one `signup_completed` conversion in `freebuff_conversions`, an outbox drained by the object's alarm job
 * `FREEBUFF_CONVERSION_JOB` (tenant/shared.ts): the request body is built once and resent byte for byte, so `eventId` and `occurredAt`
 * never change between attempts. 200 is done; 429, 5xx, timeouts and network errors retry with backoff for up to 24
 * hours; any other 4xx stops. Signup never waits for it: the row is written after the account is committed and the
 * POST runs in the alarm.
 *
 * Freebuff counts `signup_completed` once a verified account exists. A Google or GitHub sign-up has a provider-verified
 * address and is queued at creation. A password sign-up's row waits (`awaiting_verification`, with its account id)
 * until its address is verified: tenant/account-email.ts then builds the body once, with `occurredAt` the verification
 * time, and wakes the job.
 *
 * Without the `FREEBUFF_INGEST_KEY` secret nothing is queued (one log line per sign-up), so setting the key later
 * reports new sign-ups only; nothing is backfilled.
 */

import { FREEBUFF_CONVERSIONS_URL, freebuffClickId } from "../../shared/freebuff.ts";
import { FetchError, fetchChecked, logEvent } from "./lib/reliable.ts";

export const FREEBUFF_TIMEOUT_MS = 5_000;
export const FREEBUFF_RETRY_WINDOW_MS = 24 * 60 * 60_000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;
/** Without the key at send time (it was removed after the row was queued): look again this much later. */
const NO_KEY_RETRY_MS = 60 * 60_000;
const BATCH = 10;

type Env = { FREEBUFF_INGEST_KEY?: string };
type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type OutboxRow = {
  tenant_id: string;
  body: string;
  attempts: number;
  created_at: number;
};

function ingestKey(env: Env): string | null {
  const key = typeof env.FREEBUFF_INGEST_KEY === "string" ? env.FREEBUFF_INGEST_KEY.trim() : "";
  return key || null;
}

export function ensureFreebuffTables(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS freebuff_conversions (
    tenant_id TEXT PRIMARY KEY,
    account_id TEXT,
    click_id TEXT NOT NULL,
    body TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_error TEXT
  )`);
  const columns = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(ops_tenants)`).toArray().map((c) => c.name));
  if (!columns.has("freebuff_click_id")) sql.exec(`ALTER TABLE ops_tenants ADD COLUMN freebuff_click_id TEXT`);
  if (!columns.has("freebuff_click_id_captured_at")) sql.exec(`ALTER TABLE ops_tenants ADD COLUMN freebuff_click_id_captured_at INTEGER`);
}

/** The postback body, built once per account. `occurredAt` is the account's creation time. */
export function freebuffConversionBody(clickId: string, tenantId: string, createdAt: number): string {
  return JSON.stringify({
    clickId,
    eventType: "signup_completed",
    eventId: `signup_completed:${tenantId}`,
    occurredAt: new Date(createdAt).toISOString(),
  });
}

/** What a response status means for a conversion: done, try again later, or stop. */
export function freebuffStatusOutcome(status: number): "sent" | "retry" | "rejected" {
  if (status >= 200 && status < 300) return "sent";
  if (status === 429 || status >= 500) return "retry";
  return "rejected";
}

/** When attempt `attempts` (1-based) is retried: 30 s doubling to at most an hour. Null past the 24-hour window. */
export function freebuffRetryAt(attempts: number, createdAt: number, now: number): number | null {
  const at = now + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, Math.min(attempts - 1, 20)));
  return at - createdAt > FREEBUFF_RETRY_WINDOW_MS ? null : at;
}

/**
 * Keeps a new account's click id on its `ops_tenants` row (which must exist) unless the row already has one, and queues
 * its conversion when the ingest key is set. Returns when the alarm job should run, or null when nothing was queued.
 */
export function recordFreebuffClick(sql: SqlStorage, env: Env, input: {
  tenantId: string;
  clickId: unknown;
  createdAt: number;
  now?: number;
  /** A password sign-up: the account whose email verification queues the conversion. */
  awaitVerificationOf?: string;
}): number | null {
  const clickId = freebuffClickId(input.clickId);
  if (!clickId) return null;
  ensureFreebuffTables(sql);
  const now = input.now ?? Date.now();
  const stored = sql.exec(
    `UPDATE ops_tenants SET freebuff_click_id = ?1, freebuff_click_id_captured_at = ?2
       WHERE tenant_id = ?3 AND freebuff_click_id IS NULL`,
    clickId, now, input.tenantId,
  ).rowsWritten > 0;
  if (!stored) return null;
  logEvent("freebuff_click_captured", { message: "freebuff: captured click id", length: clickId.length });
  if (!ingestKey(env)) {
    logEvent("freebuff_conversion_skipped", { message: "freebuff: FREEBUFF_INGEST_KEY not set; skipping conversion" });
    return null;
  }
  if (input.awaitVerificationOf) {
    sql.exec(
      `INSERT INTO freebuff_conversions (tenant_id, account_id, click_id, body, status, attempts, next_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, NULL, 'awaiting_verification', 0, NULL, ?4, ?4) ON CONFLICT(tenant_id) DO NOTHING`,
      input.tenantId, input.awaitVerificationOf, clickId, now,
    );
    return null;
  }
  sql.exec(
    `INSERT INTO freebuff_conversions (tenant_id, click_id, body, status, attempts, next_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'pending', 0, ?4, ?4, ?4) ON CONFLICT(tenant_id) DO NOTHING`,
    input.tenantId, clickId, freebuffConversionBody(clickId, input.tenantId, input.createdAt), now,
  );
  return now;
}

/** When the next queued conversion is due, or null when none is. */
export function nextFreebuffConversionAt(sql: SqlStorage): number | null {
  ensureFreebuffTables(sql);
  const row = sql.exec<{ at: number | null }>(`SELECT MIN(next_at) AS at FROM freebuff_conversions WHERE status = 'pending'`).toArray()[0];
  return row?.at == null ? null : Number(row.at);
}

function errorCode(error: FetchError): string {
  try {
    const parsed = JSON.parse(error.body ?? "") as { error?: unknown; code?: unknown };
    const code = typeof parsed.error === "string" ? parsed.error
      : parsed.error && typeof parsed.error === "object" && typeof (parsed.error as { code?: unknown }).code === "string"
        ? (parsed.error as { code: string }).code
        : typeof parsed.code === "string" ? parsed.code : "";
    if (code) return code.slice(0, 64);
  } catch {
    // Not JSON: the status says enough.
  }
  return `http_${error.status ?? 0}`;
}

/** Sends due conversions. Returns when the job should run next, or null when nothing is left. */
export async function runFreebuffConversions(sql: SqlStorage, env: Env, opts: { fetch?: Fetch; now?: () => number } = {}): Promise<number | null> {
  ensureFreebuffTables(sql);
  const now = opts.now ?? Date.now;
  const rows = sql.exec<OutboxRow>(
    `SELECT tenant_id, body, attempts, created_at FROM freebuff_conversions
       WHERE status = 'pending' AND next_at <= ?1 ORDER BY next_at LIMIT ${BATCH}`,
    now(),
  ).toArray();
  for (const row of rows) {
    const attempts = Number(row.attempts) + 1;
    const createdAt = Number(row.created_at);
    const finish = (status: "sent" | "rejected" | "failed", lastError: string | null) =>
      sql.exec(`UPDATE freebuff_conversions SET status = ?1, attempts = ?2, next_at = NULL, updated_at = ?3, last_error = ?4 WHERE tenant_id = ?5`,
        status, attempts, now(), lastError, row.tenant_id);
    const later = (at: number, lastError: string) =>
      sql.exec(`UPDATE freebuff_conversions SET attempts = ?1, next_at = ?2, updated_at = ?3, last_error = ?4 WHERE tenant_id = ?5`,
        attempts, at, now(), lastError, row.tenant_id);
    const key = ingestKey(env);
    if (!key) {
      logEvent("freebuff_conversion_skipped", { message: "freebuff: FREEBUFF_INGEST_KEY not set; skipping conversion", tenantId: row.tenant_id });
      const at = now() + NO_KEY_RETRY_MS;
      if (at - createdAt > FREEBUFF_RETRY_WINDOW_MS) finish("failed", "ingest_key_unset");
      else sql.exec(`UPDATE freebuff_conversions SET next_at = ?1, updated_at = ?2, last_error = 'ingest_key_unset' WHERE tenant_id = ?3`, at, now(), row.tenant_id);
      continue;
    }
    try {
      await fetchChecked(FREEBUFF_CONVERSIONS_URL, {
        label: "freebuff conversion",
        timeoutMs: FREEBUFF_TIMEOUT_MS,
        maxBytes: 4096,
        errorBodyBytes: 1024,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        init: { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: row.body },
      });
      finish("sent", null);
      logEvent("freebuff_conversion_sent", { tenantId: row.tenant_id, attempts });
    } catch (error) {
      const status = error instanceof FetchError && error.kind === "status" ? error.status ?? 0 : null;
      const code = error instanceof FetchError ? (status !== null ? errorCode(error) : error.kind) : "error";
      if (status !== null && freebuffStatusOutcome(status) === "rejected") {
        finish("rejected", code);
        const loud = status === 401 || status === 403;
        logEvent("freebuff_conversion_rejected", { tenantId: row.tenant_id, status, code, attempts },
          { level: loud ? "error" : "warn" });
        continue;
      }
      const at = freebuffRetryAt(attempts, createdAt, now());
      if (at === null) {
        finish("failed", code);
        logEvent("freebuff_conversion_failed", { tenantId: row.tenant_id, status, code, attempts }, { level: "error" });
      } else {
        later(at, code);
        logEvent("freebuff_conversion_retry", { tenantId: row.tenant_id, status, code, attempts, nextAt: at }, { level: "warn" });
      }
    }
  }
  return nextFreebuffConversionAt(sql);
}
