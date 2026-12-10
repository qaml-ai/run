// AgentDO side of async client tool calls (pi/async-tool-calls.ts): answers, durable delivery and its sweep.
//
// Delivery is an outbox on the `async_tool_calls` rows:
// 1. `deliverLateResults` stamps a batch (one owner, at most ASYNC_BATCH_MAX_BYTES) with a key and arms the alarm
//    before it awaits anything, so an eviction from here on leaves a keyed batch that the sweep finds.
// 2. The batch becomes one input: a steer into the open turn of the same actor and key scope (pi request id derived
//    from the key, so a repeat is deduplicated by pi), or a queued run whose idempotency key is the key.
// 3. Rows become `delivered` only once pi has placed the input in the transcript (`settleAsyncDeliveries`): after a
//    run's submit, when a run settles, after an abort and on the maintenance tick. A steer pi withdrew (an abort, a
//    superseded question) releases its rows to the next run's prompt instead.
// No `ctx.waitUntil` is relied on for correctness: the alarm and the sweep are the durable path.
import type { Agent } from "./context.ts";
import { logEvent } from "../lib/reliable.ts";
import { randomId } from "../crypto.ts";
import { ApiError, emptyUsage, type RunRecord } from "../types.ts";
import {
  answerCall,
  asyncResultsData,
  claimForDelivery,
  DELIVERY_KEY_PREFIX,
  formatLateResults,
  insertEarlyAnswer,
  markDelivered,
  ownerOfKey,
  pendingDeliveryKeys,
  readCall,
  releaseKey,
  rowsForKey,
  RUN_KEY_PREFIX,
  touchKey,
  utf8Bytes,
  type AsyncOwner,
  type AsyncToolCallRow,
} from "../pi/async-tool-calls.ts";
import { MAX_PARKED_RESULT_BYTES } from "../pi/custom-tool-parks.ts";
import { formatCustomToolOutput } from "../pi/engine-extensions.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { findSocketForTool } from "./events.ts";
import { lifetimeRunSpendUsd, materializeRunRecord, materializeRunRecordOrNull, runActor, runOrigin } from "./runs.ts";

/**
 * How long a claimed, undelivered batch waits before the sweep looks at it again, and the least time between two
 * delivery attempts of one batch. The run watch already ticks the object every minute while a run is open
 * (RUN_WATCH_INTERVAL_MS), so a retry rides that tick and adds no alarm wake of its own; for a batch stuck on a
 * persistent error it bounds the cost at one DO wake and a few SQLite row reads per minute. Every attempt and every
 * look touches the batch, so the next one is never due sooner.
 */
export const ASYNC_DELIVERY_RETRY_MS = 60_000;

/** True when this object may hold async tool call rows: read once per isolate, set again by every new row. */
export function asyncCallsExist(t: Agent): boolean {
  if (!t.mayHaveAsyncToolCalls) return false;
  const found = t.ctx.storage.sql.exec(`SELECT 1 FROM async_tool_calls LIMIT 1`).toArray().length > 0;
  t.mayHaveAsyncToolCalls = found;
  return found;
}

export type AnswerBody = { approved?: boolean; answer?: unknown; wait?: boolean; message?: string; actor?: string } | null | undefined;
export type Responder = { trusted: boolean; onBehalfOf?: string };

/** What is stored for an answer, and compared for a repeated answer (CMA: one result per call). */
function storedAnswerJson(body: NonNullable<AnswerBody>): string {
  return JSON.stringify({
    answer: body.answer ?? null,
    ...(body.approved === false ? { approved: false } : {}),
    ...(body.approved === false && typeof body.message === "string" ? { message: body.message } : {}),
  });
}

/** The limits `respondToInput` puts on an answer, in bytes of UTF-8 (a SQLite value holds 2 MiB). */
function checkAnswer(body: NonNullable<AnswerBody>): string {
  if (body.message !== undefined && (typeof body.message !== "string" || body.message.length > 4_000)) {
    throw new ApiError(400, "invalid_request", "`message` must be a string of at most 4000 characters");
  }
  const json = storedAnswerJson(body);
  const bytes = utf8Bytes(json);
  if (bytes > MAX_PARKED_RESULT_BYTES) {
    throw new ApiError(413, "input_answer_too_large", `The answer is too large (${bytes} bytes; the limit is ${MAX_PARKED_RESULT_BYTES})`);
  }
  return json;
}

/** The actor rule of `respondToInput`: a run with an actor is answered by that actor (or its channel). */
function checkActor(t: Agent, runId: string, body: NonNullable<AnswerBody>, responder: Responder): void {
  const actor = runActor(t, runId);
  if (!actor) return;
  const channelTurn = () => runOrigin(t, runId)?.channel !== undefined;
  const allowed = responder.trusted && (
    body.actor === actor
    || (responder.onBehalfOf === actor && typeof body.actor === "string" && channelTurn())
    || (body.actor === undefined && responder.onBehalfOf === undefined && channelTurn())
  );
  if (!allowed) throw new ApiError(403, "input_actor_mismatch", "Only the run's actor can respond to its inputs");
}

function runRecordFor(t: Agent, runId: string): RunRecord {
  return materializeRunRecordOrNull(t, runId) ?? materializeRunRecord(t, t.activeRunId ?? runId);
}

/**
 * The client's result for an async call, checked before the pending inputs and whatever the agent's flag says now.
 * Null: the call has no row (the caller goes on to the inputs, as before).
 */
export async function respondToAsyncToolCall(t: Agent, toolCallId: string, body: AnswerBody, responder: Responder): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "not_waiting" | "refused" } | null> {
  if (!asyncCallsExist(t)) return null;
  const sql = t.ctx.storage.sql;
  const row = readCall(sql, toolCallId);
  if (!row) return null;
  if (!body) return { ok: false, reason: "refused" };
  checkActor(t, row.run_id, body, responder);
  const json = checkAnswer(body);
  const outcome = answerCall(sql, toolCallId, json);
  if (outcome === "conflict" || outcome === "missing") return { ok: false, reason: "not_waiting" };
  if (outcome === "closed") {
    // The server closed the call (an interrupt, its tool removed, a context reset): ignored, as in Managed Agents.
    logEvent("async_tool_result_ignored", { callId: toolCallId, closedBy: row.closed_by });
    return { ok: true, run: runRecordFor(t, row.run_id) };
  }
  if (outcome === "duplicate") return { ok: true, run: runRecordFor(t, row.run_id) };
  const started = await deliverLateResults(t);
  return { ok: true, run: started ?? runRecordFor(t, row.run_id) };
}

/**
 * A result for a call of the open run whose `execute` has not run yet (the client read the call from the transcript
 * first): stored as the call's early answer, which `execute` returns as its result. Only for an async client tool of
 * this agent, for a call with no result yet, and for a tool that needs approval only once it is approved (a result
 * never comes before its confirmation). Null: not such a call.
 */
export async function respondEarlyToAsyncToolCall(t: Agent, toolCallId: string, body: AnswerBody, responder: Responder): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "refused" | "not_waiting" } | null> {
  const cfg = t.readConfigOrNull();
  if (!cfg?.asyncTools?.enabled) return null;
  const found = await t.ensurePiEngine().findOpenRunToolCall(toolCallId);
  if (!found) return null;
  const spec = (cfg.tools ?? []).find((tool) => tool.name === found.toolName);
  if (!spec?.client || spec.url || findSocketForTool(t, spec.name) !== null) return null;
  if (spec.requiresApproval) {
    const approval = t.ctx.storage.sql
      .exec<{ status: string }>(`SELECT status FROM inputs WHERE tool_call_id = ?1 AND kind = 'approval' ORDER BY rowid DESC LIMIT 1`, toolCallId)
      .toArray()[0];
    if (approval?.status !== "answered") return null;
  }
  if (!body) return { ok: false, reason: "refused" };
  checkActor(t, found.runId, body, responder);
  const json = checkAnswer(body);
  t.mayHaveAsyncToolCalls = true;
  if (!insertEarlyAnswer(t.ctx.storage.sql, { callId: toolCallId, runId: found.runId, toolName: found.toolName }, json)) {
    // The row appeared meanwhile (execute ran): answer it as an ordinary async call.
    return respondToAsyncToolCall(t, toolCallId, body, responder);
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

/** The pi request id (and `runs` id) of a batch's steer: derived from its key, so a repeat is the same submission. */
export function steerRunIdFor(key: string): string {
  return `run_s${key.slice(DELIVERY_KEY_PREFIX.length)}`;
}

/** The open turn a batch of this owner may join: running, or parked on an input. Null: none (start a run). */
function steerTarget(t: Agent, owner: AsyncOwner): string | null {
  const engine = t.ensurePiEngine();
  if (engine.hasActiveRunningTurn()) {
    const actor = engine.getActiveActor() ?? null;
    return t.activeRunId && actor === owner.actor && engine.getActiveKeyScope() === owner.keyScope ? t.activeRunId : null;
  }
  const parked = engine.pausedInputRun();
  return parked && (parked.actor ?? null) === owner.actor && parked.keyScope === owner.keyScope ? parked.runId : null;
}

async function steerBatch(t: Agent, key: string, rows: AsyncToolCallRow[], owner: AsyncOwner, prompt: string, targetRunId: string): Promise<RunRecord> {
  const cfg = t.requireConfig();
  const steerRunId = steerRunIdFor(key);
  await getTenantStub(t.env, cfg.tenantId).admitAbuseRun(steerRunId);
  await t.ensurePiEngine().steerActiveRun(prompt, steerRunId, owner.actor ?? undefined, asyncResultsData(rows, formatCustomToolOutput));
  // The row is written once pi holds the steer: a row without a submission would look like a steer pi withdrew.
  const now = Date.now();
  t.ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO runs (id, idempotency_key, status, while_running, prompt, batched_into, text, usage_json, max_steps, started_at, ended_at, spend_limit_usd, actor, billing_key_scope)
       VALUES (?1, ?2, 'completed', 'steer', ?3, ?4, '', ?5, 0, ?6, ?6, NULL, ?7, ?8)`,
    steerRunId, key, prompt, targetRunId, JSON.stringify(emptyUsage()), now, owner.actor, owner.keyScope,
  );
  return materializeRunRecord(t, steerRunId);
}

/**
 * Deliver the answered async results no delivery holds yet, one batch (one owner) at a time: a steer into that
 * owner's open turn, or a new run. With `retryKey`, deliver that claimed batch again under the same key. Returns the
 * first run it started or steered, or null. A refusal releases the batch for the next run's prompt; any other error
 * leaves it claimed for the sweep.
 */
export async function deliverLateResults(t: Agent, retryKey?: string): Promise<RunRecord | null> {
  let first: RunRecord | null = null;
  for (;;) {
    if (t.destroying) return first;
    const sql = t.ctx.storage.sql;
    const key = retryKey ?? `${DELIVERY_KEY_PREFIX}${randomId("d", 12)}`;
    let rows: AsyncToolCallRow[];
    let owner: AsyncOwner;
    if (retryKey) {
      rows = rowsForKey(sql, key);
      owner = ownerOfKey(sql, key);
      touchKey(sql, key);
    } else {
      const claimed = claimForDelivery(sql, key);
      if (!claimed) return first;
      ({ rows, owner } = claimed);
    }
    if (rows.length === 0) return first;
    // The batch is claimed: arm the sweep before awaiting anything, so an eviction cannot strand it.
    await t.scheduleNextAlarm().catch(() => {});
    const rec = await deliverBatch(t, key, rows, owner);
    first ??= rec;
    if (retryKey || !rec) return first;
  }
}

async function deliverBatch(t: Agent, key: string, rows: AsyncToolCallRow[], owner: AsyncOwner): Promise<RunRecord | null> {
  const sql = t.ctx.storage.sql;
  const prompt = formatLateResults(rows, formatCustomToolOutput);
  try {
    const target = steerTarget(t, owner);
    if (target) return await steerBatch(t, key, rows, owner, prompt, target);
    // A run of its own, queued behind any open turn. A Managed Agents session budget that is spent starts nothing:
    // the results stay answered and go into the next run's prompt.
    const budget = sessionBudgetUsd(t);
    if (budget !== null && budget - lifetimeRunSpendUsd(t) <= 0) {
      releaseKey(sql, key);
      logEvent("async_tool_delivery_blocked", { reason: "session_budget", calls: rows.length });
      return null;
    }
    const body = {
      prompt,
      whileRunning: "queue" as const,
      supersedeInputs: false,
      wait: false,
      admission: "queue" as const,
      idempotencyKey: key,
      keyScope: owner.keyScope,
      ...(owner.actor ? { actor: owner.actor } : {}),
    };
    return budget !== null ? await t.startSessionRun(body, undefined, budget) : await t.startRun(body);
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) {
      // Refused for good (funds, abuse limits, a deleted agent): no run; the next run's prompt carries the results.
      releaseKey(sql, key);
      logEvent("async_tool_delivery_refused", { code: err.code, calls: rows.length }, { level: "warn" });
      return null;
    }
    touchKey(sql, key);
    logEvent("async_tool_delivery_failed", { error: err instanceof Error ? err.message : String(err), calls: rows.length }, { level: "warn" });
    await t.scheduleNextAlarm().catch(() => {});
    return null;
  }
}

/** When the sweep is next due (null: nothing is waiting on it). */
export function nextAsyncDeliveryDueAt(t: Agent): number | null {
  if (!asyncCallsExist(t)) return null;
  const keys = pendingDeliveryKeys(t.ctx.storage.sql);
  if (keys.length === 0) return null;
  return Math.min(...keys.map((k) => k.updatedAt)) + ASYNC_DELIVERY_RETRY_MS;
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
type KeyRun = { id: string; status: string; while_running: string; batched_into: string | null };

/**
 * Settle claimed, undelivered batches against pi: placed in the transcript → delivered; withdrawn by pi (an abort)
 * or its run ended without a submission → released to the next run's prompt; still queued → looked at again later.
 * With `sweep` (the maintenance tick), only batches untouched for ASYNC_DELIVERY_RETRY_MS, and a batch no run was
 * made for is delivered again under its key. Without it (a run settled, an abort), every batch, and nothing is
 * started.
 */
export async function settleAsyncDeliveries(t: Agent, opts: { sweep: boolean; now?: number }): Promise<void> {
  if (!asyncCallsExist(t)) return;
  const now = opts.now ?? Date.now();
  const sql = t.ctx.storage.sql;
  for (const { key, updatedAt } of pendingDeliveryKeys(sql)) {
    if (t.destroying) return;
    if (opts.sweep && now - updatedAt < ASYNC_DELIVERY_RETRY_MS) continue;
    try {
      const run = key.startsWith(RUN_KEY_PREFIX)
        ? sql.exec<KeyRun>(`SELECT id, status, while_running, batched_into FROM runs WHERE id = ?1`, key.slice(RUN_KEY_PREFIX.length)).toArray()[0]
        : sql.exec<KeyRun>(`SELECT id, status, while_running, batched_into FROM runs WHERE idempotency_key = ?1`, key).toArray()[0];
      // The pi submission that carries the batch: a steer's own id, a run's id, or the run a follower was batched into.
      const submissionId = run
        ? run.while_running === "steer" ? run.id : (run.batched_into ?? run.id)
        : key.startsWith(DELIVERY_KEY_PREFIX) ? steerRunIdFor(key) : null;
      const sub = submissionId ? await t.ensurePiEngine().piSubmission(submissionId) : null;
      if (sub?.placed) {
        markDelivered(sql, [key]);
      } else if (sub?.withdrawn || (!sub && run && TERMINAL.has(run.status))) {
        // pi withdrew it (an abort, a superseded question) or its run ended before submitting: the results wait for
        // the next run's prompt. No new run here, so a run that keeps failing does not loop.
        releaseKey(sql, key);
        logEvent("async_tool_delivery_released", { runId: run?.id ?? submissionId, status: run?.status ?? "withdrawn" }, { level: "warn" });
      } else if (!sub && !run && opts.sweep && key.startsWith(DELIVERY_KEY_PREFIX)) {
        // No run and no steer was made for the batch (cut off after its claim): deliver it again, same key.
        await deliverLateResults(t, key);
      } else if (!sub && !run) {
        if (!key.startsWith(DELIVERY_KEY_PREFIX)) releaseKey(sql, key); // its run's insert was rolled back
      } else if (opts.sweep) {
        touchKey(sql, key, now); // queued in pi or in the run queue: look again later
      }
    } catch (err) {
      logEvent("async_tool_sweep_failed", { error: err instanceof Error ? err.message : String(err) }, { level: "warn" });
      touchKey(sql, key, now);
    }
  }
}
