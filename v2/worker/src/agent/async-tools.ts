// AgentDO side of async client tool calls (pi/async-tool-calls.ts): answers, durable delivery and its sweep.
//
// Delivery is an outbox on the `async_tool_calls` rows. `deliverLateResults` stamps the answered rows no delivery holds
// with a key, then starts (or steers) a run whose idempotency key is that key. The rows become `delivered` only once
// pi holds the input that carries them: `executeRun` marks them after its submit, the steer path after its steer. An
// eviction or error anywhere in between leaves them keyed and undelivered, and the maintenance sweep settles the key:
// pi has the input (mark delivered), no run was made (start it again with the same key, so at most one run exists),
// or the run ended without submitting (release the rows for the next run's prompt). No `ctx.waitUntil` is relied on.
import type { Agent } from "./context.ts";
import { randomId } from "../crypto.ts";
import { logEvent } from "../lib/reliable.ts";
import { ApiError, type RunRecord } from "../types.ts";
import {
  answerCall,
  claimForDelivery,
  DELIVERY_KEY_PREFIX,
  formatLateResults,
  insertEarlyAnswer,
  markDelivered,
  pendingDeliveryKeys,
  readCall,
  releaseKey,
  rowsForKey,
  RUN_KEY_PREFIX,
} from "../pi/async-tool-calls.ts";
import { formatCustomToolOutput } from "../pi/engine-extensions.ts";
import { lifetimeRunSpendUsd, materializeRunRecord, materializeRunRecordOrNull } from "./runs.ts";

/**
 * How long a claimed, undelivered batch waits before the sweep looks at it again. The run watch already ticks the
 * object every minute while a run is open (RUN_WATCH_INTERVAL_MS), so a retry rides that tick and adds no alarm wake
 * of its own; for a batch stuck on a persistent error it bounds the cost at one DO wake and a few SQLite row reads
 * per minute.
 */
export const ASYNC_DELIVERY_RETRY_MS = 60_000;

type Body = { approved?: boolean; answer?: unknown; wait?: boolean; message?: string } | null;

/** What is stored for an answer, and compared for a repeated answer (CMA: one result per call). */
function storedAnswerJson(body: NonNullable<Body>): string {
  return JSON.stringify({
    answer: body.answer ?? null,
    ...(body.approved === false ? { approved: false } : {}),
    ...(body.approved === false && typeof body.message === "string" ? { message: body.message } : {}),
  });
}

function runRecordFor(t: Agent, runId: string): RunRecord {
  return materializeRunRecordOrNull(t, runId) ?? materializeRunRecord(t, t.activeRunId ?? runId);
}

/**
 * `respondToToolCall` for an async call, checked before the pending inputs and whatever the agent's flag says now.
 * Null: the call is not an async call (the caller goes on to the inputs, as before).
 */
export async function respondToAsyncToolCall(
  t: Agent,
  toolCallId: string,
  expect: "client_result" | "approval",
  body: Body,
): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "not_waiting" | "refused" } | null> {
  const sql = t.ctx.storage.sql;
  // A confirmation is always an input (an async client tool may need approval before it runs).
  if (expect !== "client_result") return null;
  const row = readCall(sql, toolCallId);
  if (!row) return null;
  if (!body) return { ok: false, reason: "refused" };
  const outcome = answerCall(sql, toolCallId, storedAnswerJson(body));
  if (outcome === "conflict" || outcome === "missing") return { ok: false, reason: "not_waiting" };
  if (outcome === "closed") {
    // The server closed the call (an interrupt, its tool removed): the result is ignored, as in Managed Agents.
    logEvent("async_tool_result_ignored", { callId: toolCallId, closedBy: row.closed_by });
    return { ok: true, run: runRecordFor(t, row.run_id) };
  }
  if (outcome === "duplicate") return { ok: true, run: runRecordFor(t, row.run_id) };
  const started = await deliverLateResults(t);
  return { ok: true, run: started ?? runRecordFor(t, row.run_id) };
}

/**
 * An answer to a call of the open run whose `execute` has not run yet (the client read the call from the transcript
 * first): stored as the call's early answer, which `execute` returns as its result. Null: not such a call.
 */
export async function respondEarlyToAsyncToolCall(t: Agent, toolCallId: string, body: Body): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "refused" | "not_waiting" } | null> {
  const cfg = t.readConfigOrNull();
  if (!cfg?.asyncTools?.enabled) return null;
  const found = await t.ensurePiEngine().findOpenRunToolCall(toolCallId);
  if (!found) return null;
  const spec = (cfg.tools ?? []).find((tool) => tool.name === found.toolName);
  if (!spec?.client || spec.url) return null;
  if (!body) return { ok: false, reason: "refused" };
  const json = storedAnswerJson(body);
  if (!insertEarlyAnswer(t.ctx.storage.sql, { callId: toolCallId, runId: found.runId, toolName: found.toolName }, json)) {
    // The row appeared meanwhile (execute ran): answer it as an ordinary async call.
    return respondToAsyncToolCall(t, toolCallId, "client_result", body);
  }
  return { ok: true, run: runRecordFor(t, found.runId) };
}

/** The Managed Agents session budget the agent's runs carry (`startSessionRun`), if any. */
function sessionBudgetUsd(t: Agent): number | null {
  const row = t.ctx.storage.sql
    .exec<{ b: number }>(`SELECT session_budget_usd AS b FROM runs WHERE session_budget_usd IS NOT NULL ORDER BY started_at DESC LIMIT 1`)
    .toArray()[0];
  return row && Number.isFinite(row.b) ? row.b : null;
}

/**
 * Deliver the answered async results no delivery holds yet, in one input: a steer into the active run, or a new run.
 * Returns the run it started or steered, or null (nothing to deliver, or the delivery was refused and the results
 * wait for the next run's prompt). Errors other than a refusal leave the batch keyed for the sweep.
 */
export async function deliverLateResults(t: Agent, retryKey?: string): Promise<RunRecord | null> {
  if (t.destroying) return null;
  const sql = t.ctx.storage.sql;
  const key = retryKey ?? `${DELIVERY_KEY_PREFIX}${randomId("d", 12)}`;
  const rows = retryKey ? rowsForKey(sql, key) : claimForDelivery(sql, key);
  if (!rows || rows.length === 0) return null;
  const prompt = formatLateResults(rows, formatCustomToolOutput);

  // A session budget that is spent starts nothing: the results stay answered and go into the next run's prompt.
  const budget = sessionBudgetUsd(t);
  const engine = t.ensurePiEngine();
  const parked = engine.hasActiveRunningTurn() ? null : engine.pausedInputRun();
  const active = engine.hasActiveRunningTurn() || parked !== null;
  const activeActor = parked ? parked.actor : engine.getActiveActor();
  const activeKeyScope = parked ? parked.keyScope : engine.getActiveKeyScope();
  if (budget !== null && !active && budget - lifetimeRunSpendUsd(t) <= 0) {
    releaseKey(sql, key);
    logEvent("async_tool_delivery_blocked", { reason: "session_budget", calls: rows.length });
    return null;
  }
  const body = {
    prompt,
    whileRunning: "steer" as const,
    supersedeInputs: false,
    wait: false,
    admission: "queue" as const,
    idempotencyKey: key,
    // A steer joins the open run only with its actor and key scope.
    ...(active && activeActor !== undefined ? { actor: activeActor } : {}),
    ...(active ? { keyScope: activeKeyScope } : {}),
  };
  try {
    const rec = budget !== null && !active
      ? await t.startSessionRun({ ...body, whileRunning: "queue" }, undefined, budget)
      : await t.startRun(body);
    return rec;
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) {
      // Refused for good (funds, a deleted agent, a bad state): no run; the next run's prompt carries the results.
      releaseKey(sql, key);
      logEvent("async_tool_delivery_refused", { code: err.code, calls: rows.length }, { level: "warn" });
      return null;
    }
    logEvent("async_tool_delivery_failed", { error: err instanceof Error ? err.message : String(err), calls: rows.length }, { level: "warn" });
    await t.scheduleNextAlarm().catch(() => {});
    return null;
  }
}

/** When the sweep is next due (null: nothing is waiting on it). */
export function nextAsyncDeliveryDueAt(t: Agent): number | null {
  const keys = pendingDeliveryKeys(t.ctx.storage.sql);
  if (keys.length === 0) return null;
  return Math.min(...keys.map((k) => k.updatedAt)) + ASYNC_DELIVERY_RETRY_MS;
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** The maintenance tick's part: settle every claimed, undelivered batch that has waited `ASYNC_DELIVERY_RETRY_MS`. */
export async function sweepAsyncDeliveries(t: Agent, now = Date.now()): Promise<void> {
  const sql = t.ctx.storage.sql;
  for (const { key, updatedAt } of pendingDeliveryKeys(sql)) {
    if (t.destroying) return;
    if (now - updatedAt < ASYNC_DELIVERY_RETRY_MS) continue;
    const run = key.startsWith(RUN_KEY_PREFIX)
      ? sql.exec<{ id: string; status: string; while_running: string; batched_into: string | null }>(
          `SELECT id, status, while_running, batched_into FROM runs WHERE id = ?1`, key.slice(RUN_KEY_PREFIX.length),
        ).toArray()[0]
      : sql.exec<{ id: string; status: string; while_running: string; batched_into: string | null }>(
          `SELECT id, status, while_running, batched_into FROM runs WHERE idempotency_key = ?1`, key,
        ).toArray()[0];
    try {
      if (!run) {
        // No run was made for the batch: a delivery starts one now under the same key (a run's own prompt rows
        // whose run was removed go back to waiting instead).
        if (key.startsWith(DELIVERY_KEY_PREFIX)) await deliverLateResults(t, key);
        else releaseKey(sql, key);
        continue;
      }
      const engine = t.ensurePiEngine();
      const placed =
        (await engine.hasPiSubmission(run.id)) ||
        (run.batched_into !== null && run.while_running !== "steer" && (await engine.hasPiSubmission(run.batched_into)));
      if (placed) {
        markDelivered(sql, [key]);
      } else if (TERMINAL.has(run.status)) {
        // The run ended without pi taking its input (it failed before its submit, or a steer was cut off): the
        // results wait for the next run's prompt. No new run here, so a run that keeps failing does not loop.
        releaseKey(sql, key);
        logEvent("async_tool_delivery_released", { runId: run.id, status: run.status }, { level: "warn" });
      } else {
        // Its run is still queued or running and will submit: look again later.
        sql.exec(`UPDATE async_tool_calls SET updated_at = ?2 WHERE delivery_key = ?1 AND status = 'answered'`, key, now);
      }
    } catch (err) {
      logEvent("async_tool_sweep_failed", { error: err instanceof Error ? err.message : String(err) }, { level: "warn" });
      sql.exec(`UPDATE async_tool_calls SET updated_at = ?2 WHERE delivery_key = ?1 AND status = 'answered'`, key, now);
    }
  }
}
