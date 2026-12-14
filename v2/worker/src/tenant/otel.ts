import { getAgentStub } from "../agent/shared.ts";
import { openSecretBound, sealSecretBound, vaultKeys } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import { maskedHeaders, parseOtelConfig, traceUrl } from "../lib/otel-config.ts";
import { fetchChecked, retry, withTimeout } from "../lib/reliable.ts";
import { DEFAULT_OUTBOX_CLAIM_MS } from "../lib/sql-outbox.ts";
import { encodeTestTrace } from "../otel-encoder.ts";
import type { RunReport } from "../pi/run-report-outbox.ts";
import { requireProfile } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { deliveryError, drainTraces, PartialRejection, queueTrace } from "./otel-outbox.ts";
import { scheduleJob } from "./runtime.ts";
import { TENANT_OTEL_JOB } from "./shared.ts";

export interface OtelExportView {
  agentId: string | null;
  configured: boolean;
  endpoint: string | null;
  headers: Record<string, string>;
  status: { pending: number; failed: number; dropped: number; lastError: string | null; lastSuccessAt: number | null };
  test?: { ok: boolean; error?: string };
}

type Destination = {
  endpoint: string; names: string; sealed_headers: string; revision: string;
  failed: number; dropped: number; last_error: string | null; last_success: number | null;
};

function destination(sql: SqlStorage, scope: string) {
  return sql.exec<Destination>("SELECT * FROM otel_config WHERE scope=?", scope).toArray()[0];
}

async function post(t: Tenant, tenantId: string, scope: string, revision: string, body: string) {
  const sql = t.ctx.storage.sql;
  const dest = destination(sql, scope);
  if (dest?.revision !== revision) throw new Error("destination changed");
  const encoded = await openSecretBound(dest.sealed_headers, vaultKeys(t.env), `otel:${tenantId}:${scope}`);
  const { endpoint, headers } = JSON.parse(encoded);
  // An edit or deletion during trace generation or decryption must never redirect old work.
  if (endpoint !== dest.endpoint || destination(sql, scope)?.revision !== revision) throw new Error("destination changed");
  const response = await fetchChecked(traceUrl(endpoint, t.env), {
    init: { method: "POST", redirect: "manual", headers: { ...headers, "content-type": "application/json" }, body },
    label: "OTLP export", timeoutMs: 5_000, maxBytes: 64 * 1024, errorBodyBytes: 0,
  });
  if (response.bytes.length && response.headers.get("content-type")?.includes("application/json")) {
    const result = response.json<{ partialSuccess?: { rejectedSpans?: string } }>();
    if (Number(result?.partialSuccess?.rejectedSpans) > 0) throw new PartialRejection();
  }
}

export async function otelExport(t: Tenant, action: "get" | "set" | "delete" | "test", agentId?: string, input?: unknown): Promise<OtelExportView> {
  const tenantId = requireProfile(t).id;
  const sql = t.ctx.storage.sql;
  const scope = agentId ?? "";
  function checkAgent() {
    if (agentId !== undefined && (!scope || !sql.exec("SELECT 1 FROM agents_index WHERE id=?", scope).toArray().length)) {
      throw apiError("agent_not_found", "Unknown agent id");
    }
  }
  checkAgent();
  let test: OtelExportView["test"];
  if (action === "set") {
    const config = parseOtelConfig(input, t.env);
    const sealed = await sealSecretBound(JSON.stringify(config), vaultKeys(t.env), `otel:${tenantId}:${scope}`);
    checkAgent();
    t.ctx.storage.transactionSync(() => {
      const cancelled = sql.exec("DELETE FROM otel_outbox WHERE scope=?", scope).rowsWritten;
      sql.exec(`INSERT INTO otel_config(scope,revision,configured_at,endpoint,names,sealed_headers) VALUES (?,?,?,?,?,?)
        ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision, configured_at=excluded.configured_at, endpoint=excluded.endpoint,
          names=excluded.names, sealed_headers=excluded.sealed_headers, last_success=NULL, last_error=NULL,
          dropped=dropped+?`, scope, crypto.randomUUID(), Date.now(), config.endpoint, JSON.stringify(Object.keys(config.headers)), sealed, cancelled);
    });
  } else if (action === "delete") {
    deleteDestination(sql, scope);
  } else if (action === "test") {
    const dest = destination(sql, scope);
    if (!dest) throw apiError("invalid_request", "Configure an OTLP endpoint first");
    try {
      await post(t, tenantId, scope, dest.revision, await encodeTestTrace(tenantId, agentId));
      test = { ok: true };
      sql.exec("UPDATE otel_config SET last_success=? WHERE scope=? AND revision=?", Date.now(), scope, dest.revision);
    } catch (error) {
      const reason = deliveryError(error);
      test = { ok: false, error: reason };
      sql.exec("UPDATE otel_config SET failed=failed+1, last_error=? WHERE scope=? AND revision=?", reason, scope, dest.revision);
    }
  }
  const row = destination(sql, scope);
  return {
    agentId: agentId ?? null, configured: !!row, endpoint: row?.endpoint ?? null,
    headers: maskedHeaders(row ? JSON.parse(row.names) : []),
    status: {
      pending: sql.exec<{ n: number }>("SELECT count(*) n FROM otel_outbox WHERE scope=?", scope).one().n,
      failed: row?.failed ?? 0, dropped: row?.dropped ?? 0,
      lastError: row?.last_error ?? null, lastSuccessAt: row?.last_success ?? null,
    },
    ...(test && { test }),
  };
}

export function deleteDestination(sql: SqlStorage, scope: string) {
  sql.exec("DELETE FROM otel_outbox WHERE scope=?", scope);
  sql.exec("DELETE FROM otel_config WHERE scope=?", scope);
}

export function enqueueTrace(t: Tenant, agentId: string, report: RunReport, now: number) {
  try {
    if (!queueTrace(t.ctx.storage.sql, agentId, report, now)) return;
    // Persist the wake with the report. Re-arm after the enclosing transaction, outside the run's RPC.
    if ((t.alarmJobs.dueAt(TENANT_OTEL_JOB) ?? Infinity) > now) {
      t.alarmJobs.pushSync({ id: TENANT_OTEL_JOB, fn: TENANT_OTEL_JOB, time: now, retry: "retry" });
    }
    t.ctx.waitUntil(retry(() => t.alarmJobs.rearm(), {
      attempts: 3, baseMs: 25, retryOn: () => true, label: "OTLP alarm rearm",
    }).catch(() => console.warn("OTLP rearm failed")));
  } catch {
    console.warn("OTLP enqueue failed");
  }
}

// The shared alarm dispatches jobs serially. Leave a recovery wake for a dead isolate, but never
// hold up admission, settlement or other jobs on the collector. One batch in flight per tenant.
export function startTraceDrain(t: Tenant): number | null {
  const tenantId = requireProfile(t).id;
  const sql = t.ctx.storage.sql;
  if (!sql.exec("SELECT 1 FROM otel_outbox LIMIT 1").toArray().length) return null;
  if (!t.otelDraining) {
    t.otelDraining = true;
    t.ctx.waitUntil(drainTraces(sql, async row => {
      const body = await withTimeout(() => getAgentStub(t.env, row.agent_id).otelTrace(tenantId, row.run_id), 5_000, "read trace");
      await post(t, tenantId, row.scope, row.revision, body);
    }).finally(() => { t.otelDraining = false; }).then(async due => {
      if (due !== null) await scheduleJob(t, TENANT_OTEL_JOB, due);
    }).catch(() => console.warn("OTLP drain failed")));
  }
  return Date.now() + DEFAULT_OUTBOX_CLAIM_MS;
}
