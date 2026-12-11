// AgentDO event log and live broadcast, WebSocket tools and the fetch (WebSocket upgrade) handler.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import type { JsonValue } from "@earendil-works/chord/json";
import { randomId } from "../crypto.ts";
import { ClientToolResult, WebhookToolCallback } from "../pi/park-signals.ts";
import { boundedToolAnswer } from "../pi/custom-tool-parks.ts";
import { ApiError, toApiErrorResponse, type AgentEventRecord } from "../types.ts";
import { createVerifyScrubber, scrubRunVerificationWith, type VerifyScrubber } from "../lib/verify-scrub.ts";
import { cmaSessionIdOfKey, cmaSessionRunEvents } from "../compat/anthropic/webhook-events.ts";
import { drainParentNotifications, parentNotificationsExist, parkedWaitsExist } from "./delegation.ts";
import { enqueueAppWebhook, enqueueCmaWebhooksInTx, kickDeliveryAlarmAndDrain, noteChannelProgress, queueChannelRunEvent, queueRunTaskNotify } from "./delivery.ts";
import { ensureWatchingActiveRun, logRunLifecycle, runActor } from "./runs.ts";
import { deliverWorkflowWebhookCallback, deliverWorkflowWsToolResult, failWorkflowWsToolsOfSocket } from "./workflow-class-a.ts";
import { launchWorkflowWakeFromWait } from "./workflows.ts";

/** The hibernatable-socket tag of compatibility-API streams that take `notice` frames (`notifyCompatWatchers`). */
export const COMPAT_WATCH_TAG = "compat-watch";

export interface WsAttachment {
  tools: string[];
  /** Stable for the life of the connection; a parked tool call remembers the socket it went to. */
  id?: string;
}

/** Durable events kept per agent (the SSE replay window), trimmed every EVENTS_TRIM_EVERY inserts. */
export const EVENTS_RETAINED = 200;

export const EVENTS_TRIM_EVERY = 32;

export const RUN_LIFECYCLE_EVENTS = new Set([
  "run_queued", "run_started", "run_resumed", "input_required",
  "run_completed", "run_failed", "run_cancelled",
]);

export const PARENT_NOTIFY_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);

export const CHANNEL_NOTIFY_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);

export function nextEventSeq(t: Agent): number {
  const sql = t.ctx.storage.sql;
  if (!t.eventSeqLoaded) {
    t.ensureSql();
    const row = sql
      .exec<{ seq: number }>("SELECT coalesce(max(seq), 0) AS seq FROM events")
      .one();
    const reserved = sql.exec<{ v: string }>(
      "SELECT v FROM runtime_kv WHERE k = 'event_seq_reserved_until'",
    ).toArray()[0];
    t.lastEventSeq = Math.max(row.seq, Number(reserved?.v ?? 0));
    t.eventSeqLoaded = true;
  }
  if (t.lastEventSeq >= t.eventSeqReservedUntil) {
    // A recycled isolate must advance past even the ephemeral events sent before the reset.
    t.eventSeqReservedUntil = t.lastEventSeq + 128;
    sql.exec(
      "INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('event_seq_reserved_until', ?1)",
      String(t.eventSeqReservedUntil),
    );
  }
  t.lastEventSeq += 1;
  return t.lastEventSeq;
}

export function dispatchLiveEvent(t: Agent, record: AgentEventRecord): void {
  const wsPayload = JSON.stringify({
    type: "event",
    seq: record.seq,
    runId: record.runId,
    event: {
      type: record.type,
      data: record.data,
      createdAt: record.createdAt,
    },
  });

  const sockets = typeof t.ctx?.getWebSockets === "function" ? t.ctx.getWebSockets() : [];
  for (const ws of sockets) {
    try {
      ws.send(wsPayload);
    } catch {
      // Closed socket
    }
  }
}

export function broadcastEphemeralEvent(t: Agent, runId: string | null, type: string, data: Record<string, unknown>): AgentEventRecord {
  const now = Date.now();
  const seq = nextEventSeq(t);
  const record: AgentEventRecord = {
    seq,
    runId,
    type,
    data,
    createdAt: now,
  };
  t.ephemeralEvents.push(record);
  if (t.ephemeralEvents.length > 512) {
    t.ephemeralEvents.splice(0, t.ephemeralEvents.length - 512);
  }
  if (runId) {
    t.lastRunActivityAt.set(runId, now);
    if (t.lastRunActivityAt.size > 64) {
      const oldest = t.lastRunActivityAt.keys().next().value;
      if (oldest !== undefined) t.lastRunActivityAt.delete(oldest);
    }
    if (RUN_LIFECYCLE_EVENTS.has(type)) {
      const code = (data.error as { code?: unknown } | undefined)?.code ?? data.code;
      logRunLifecycle(t, runId, type, typeof code === "string" ? code : undefined);
    }
  }
  dispatchLiveEvent(t, record);
  if (runId) noteChannelProgress(t, runId, type, data);
  return record;
}

function parseVerifyEnvFromJson(verifyJson: string | null | undefined): Record<string, string> | undefined {
  if (!verifyJson) return undefined;
  try {
    const spec = JSON.parse(verifyJson) as { env?: unknown };
    if (!spec?.env || typeof spec.env !== "object" || Array.isArray(spec.env)) return undefined;
    const env: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(spec.env as Record<string, unknown>)) {
      if (typeof v === "string") {
        env[k] = v;
        count++;
      }
    }
    return count > 0 ? env : undefined;
  } catch {
    return undefined;
  }
}

function readVerifyScrubberForRun(t: Agent, runId: string): VerifyScrubber | null {
  try {
    const row = t.ctx.storage.sql
      .exec<{ verify_json: string | null }>(`SELECT verify_json FROM runs WHERE id = ?1 LIMIT 1`, runId)
      .toArray()[0];
    const env = parseVerifyEnvFromJson(row?.verify_json);
    if (!env) return null;
    const scrubber = createVerifyScrubber(env);
    return scrubber.isEmpty ? null : scrubber;
  } catch {
    return null;
  }
}

function scrubStoredVerificationEvents(t: Agent, records: AgentEventRecord[]): AgentEventRecord[] {
  const runIds = new Set<string>();
  for (const ev of records) {
    if (ev.type !== "run_verification") continue;
    const runId = ev.runId ?? (typeof ev.data.runId === "string" ? ev.data.runId : null);
    if (runId) runIds.add(runId);
  }
  if (runIds.size === 0) return records;

  const scrubbers = new Map<string, VerifyScrubber>();
  try {
    const rows = t.ctx.storage.sql
      .exec<{ id: string; verify_json: string | null }>(
        `SELECT id, verify_json FROM runs WHERE id IN (SELECT value FROM json_each(?1)) AND verify_json IS NOT NULL`,
        JSON.stringify([...runIds]),
      )
      .toArray();
    for (const row of rows) {
      const env = parseVerifyEnvFromJson(row.verify_json);
      if (!env) continue;
      const scrubber = createVerifyScrubber(env);
      if (!scrubber.isEmpty) scrubbers.set(row.id, scrubber);
    }
  } catch {
    return records;
  }
  if (scrubbers.size === 0) return records;

  let changed = false;
  const out = records.map((ev) => {
    if (ev.type !== "run_verification") return ev;
    const runId = ev.runId ?? (typeof ev.data.runId === "string" ? ev.data.runId : null);
    if (!runId) return ev;
    const scrubber = scrubbers.get(runId);
    if (!scrubber) return ev;
    const scrubbedData = scrubRunVerificationWith(ev.data, scrubber);
    if (scrubbedData === ev.data) return ev;
    changed = true;
    return { ...ev, data: scrubbedData };
  });
  return changed ? out : records;
}

export function recordAndBroadcastEvent(t: Agent, runId: string | null, type: string, data: Record<string, unknown>): AgentEventRecord {
  const now = Date.now();
  const seq = nextEventSeq(t);
  let eventData = data;
  if (type === "run_verification") {
    const verifyRunId = runId ?? (typeof data.runId === "string" ? data.runId : null);
    if (verifyRunId) {
      const scrubber = readVerifyScrubberForRun(t, verifyRunId);
      if (scrubber) eventData = scrubRunVerificationWith(data, scrubber);
    }
  }
  const dataJson = JSON.stringify(eventData);
  t.ctx.storage.sql.exec(
    `INSERT INTO events (seq, run_id, type, data_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`,
    seq,
    runId,
    type,
    dataJson,
    now,
  );
  if (runId) t.queueRunReport(runId, seq, type, now, eventData.error);
  // Trim the ring every EVENTS_TRIM_EVERY inserts, not on each: the subquery reads the newest
  // 200 rows, and the retention window only has to hold within a few dozen rows of 200.
  if (seq % EVENTS_TRIM_EVERY === 0) {
    t.ctx.storage.sql.exec(
      `DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ${EVENTS_RETAINED})`,
    );
  }
  const record: AgentEventRecord = {
    seq,
    runId,
    type,
    data: eventData,
    createdAt: now,
  };
  if (runId) {
    t.lastRunActivityAt.set(runId, now);
  }
  if (runId && RUN_LIFECYCLE_EVENTS.has(type)) {
    const code = (data.error as { code?: unknown } | undefined)?.code ?? data.code;
    logRunLifecycle(t, runId, type, typeof code === "string" ? code : undefined);
  }

  dispatchLiveEvent(t, record);
  if (runId && CHANNEL_NOTIFY_EVENTS.has(type)) queueChannelRunEvent(t, runId, type, data);
  if (runId && CHANNEL_NOTIFY_EVENTS.has(type)) queueRunTaskNotify(t, runId, type, data);

  if (runId && PARENT_NOTIFY_EVENTS.has(type) && parentNotificationsExist(t)) {
    // A parent may be parked on this run. The status row is written around this event, so look a tick later.
    t.ctx.waitUntil(Promise.resolve().then(() => drainParentNotifications(t)));
  }

  const actor = runId && ["run_started", "run_resumed", "run_completed", "run_failed", "run_cancelled", "input_required"].includes(type)
    ? runActor(t, runId)
    : undefined;
  if (actor) {
    const cfg = t.requireConfig();
    enqueueAppWebhook(t, cfg.tenantId, type === "input_required" ? "run.input_required" : `run.${type.slice(4)}`, {
      agentId: cfg.id,
      agentKey: cfg.key,
      runId,
      actor,
      context: cfg.toolIdentity?.context,
      ...(type === "run_completed" ? { text: data.text } : {}),
      ...(type === "run_failed" ? { error: data.error ?? { code: data.code, message: data.message } } : {}),
    }, true, true);
  } else if (
    type === "run_completed" ||
    type === "run_failed" ||
    type === "run_cancelled" ||
    type === "input_required" ||
    type === "dream_completed"
  ) {
    const cfg = t.readConfigOrNull();
    if (cfg) {
      const webhookType =
        type === "input_required"
          ? "run.input_required"
          : type.startsWith("run_")
            ? `run.${type.slice(4)}`
            : `agent.${type}`;
      // Durable outbox, not a swallowed Queue send: the run already ran and was billed.
      enqueueAppWebhook(t, cfg.tenantId, webhookType, { agentId: cfg.id, agentKey: cfg.key, runId, ...data }, false);
    }
  }
  if (runId) raiseCmaSessionWebhooks(t, runId, type, eventData);

  return record;
}

/**
 * A Managed Agents session's webhooks for one run event (`compat/anthropic/webhook-events.ts`): only for a facade
 * session's agent (`cma_sesn_…`), raised after this returns. `session.budget_reached` is raised once per budget value
 * (a later run refused at the same budget raises none; a changed budget arms it again), as at Anthropic.
 */
export function raiseCmaSessionWebhooks(t: Agent, runId: string, type: string, data: Record<string, unknown>): void {
  if (t.destroying || !t.sqlReady) return;
  const cfg = t.readConfigOrNull();
  const sessionId = cmaSessionIdOfKey(cfg?.key);
  if (!cfg || !sessionId) return;
  let { events, budgetReached } = cmaSessionRunEvents(sessionId, type, data);
  if (!events.length) return;
  const sql = t.ctx.storage.sql;
  let budgetMark: string | null = null;
  if (budgetReached) {
    const budget = sql.exec<{ b: number | null }>("SELECT session_budget_usd AS b FROM runs WHERE id = ?1", runId).toArray()[0]?.b;
    const mark = budget == null ? "run" : String(budget);
    const prev = sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'cma_webhook_budget_reached'").toArray()[0]?.v;
    if (prev === mark) events = events.filter((e) => e.type !== "session.budget_reached");
    else budgetMark = mark;
  }
  if (!events.length) return;
  // Commit the outbox row and budget_reached dedupe marker atomically so the marker is never written unless
  // the event is durably queued.
  const write = (): boolean => {
    const queued = enqueueCmaWebhooksInTx(t, cfg.tenantId, events);
    if (queued && budgetMark !== null) {
      sql.exec(
        "INSERT INTO runtime_kv (k, v) VALUES ('cma_webhook_budget_reached', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        budgetMark,
      );
    }
    return queued;
  };
  const queued = typeof t.ctx.storage.transactionSync === "function"
    ? t.ctx.storage.transactionSync(write)
    : write();
  if (queued) kickDeliveryAlarmAndDrain(t);
}

export function findSocketForTool(t: Agent, toolName: string): WebSocket | null {
  const sockets = typeof t.ctx?.getWebSockets === "function" ? t.ctx.getWebSockets() : [];
  for (const ws of sockets) {
    try {
      const attachment = ws.deserializeAttachment() as WsAttachment | null;
      if (attachment?.tools?.includes(toolName)) {
        return ws;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function findSocketIdForTool(t: Agent, toolName: string): string | null {
  const ws = findSocketForTool(t, toolName);
  if (!ws) return null;
  try {
    return (ws.deserializeAttachment() as WsAttachment | null)?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Sends a tool call to the client socket that registered the tool. `onSocket` runs before the frame goes out, so
 * the park that waits for the answer is already on record when a fast client replies. Nothing waits in memory:
 * the answer arrives in `webSocketMessage` and is delivered to the parked tool call as a signal.
 */
export function dispatchWebSocketTool(t: Agent, name: string, args: Record<string, unknown>, callId: string, onSocket: (socketId: string) => void): void {
  const ws = findSocketForTool(t, name);
  if (!ws) {
    throw new Error(`No connected WebSocket registered tool '${name}'`);
  }
  const attachment = ws.deserializeAttachment() as WsAttachment | null;
  onSocket(attachment?.id ?? "");
  ws.send(JSON.stringify({ type: "tool_call", callId, name, args }));
}

/**
 * The callback door of an async webhook tool (`POST /v2/tool-callbacks/:callId`, authenticated by the call's bearer
 * token in the Worker). Delivers the posted result to the parked call as `WebhookToolCallback`. Accepts only a
 * callback for this agent's tenant and run that matches a call parked in `parked_waits`; pi answers `duplicate` to
 * a repeated callback, which makes retries idempotent.
 */
export async function deliverToolCallback(t: Agent, msg: {
    tenantId: string;
    runId: string;
    callId: string;
    ok: boolean;
    result?: JsonValue;
    error?: string;
  }): Promise<"delivered" | "duplicate" | "closed" | "not_found" | "rejected"> {
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg || t.destroying) return "not_found";
  if (msg.tenantId !== cfg.tenantId) return "rejected";
  const row = parkedWaitsExist(t)
    ? t.ctx.storage.sql
        .exec<{ task_id: number; run_id: string; until_at: number }>(
          `SELECT task_id, run_id, until_at FROM parked_waits WHERE kind = 'webhook_tool' AND call_id = ?1`,
          msg.callId,
        )
        .toArray()[0]
    : undefined;
  if (!row) {
    const wfOutcome = await deliverWorkflowWebhookCallback(t, msg, launchWorkflowWakeFromWait);
    return wfOutcome ?? "closed";
  }
  if (row.until_at < 0) return "duplicate"; // the call already took its result
  if (row.run_id !== msg.runId) return "rejected";
  const answer = boundedToolAnswer(msg.ok ? { result: msg.result } : { error: msg.error ?? "The tool reported a failure" }, Date.now());
  const result = await t.ensurePiEngine().deliverSignal(row.task_id, WebhookToolCallback, msg.callId, answer);
  return result === "invalid" ? "rejected" : result;
}

/** Fails (or answers) the parked tool calls that went to one socket or are named by `callId`. */
export async function deliverClientToolAnswers(t: Agent, rows: Array<{ task_id: number; call_id: string }>, answer: (callId: string) => { ok: boolean; result?: JsonValue; error?: string; at: number }): Promise<void> {
  for (const row of rows) {
    try {
      const result = await t.ensurePiEngine().deliverSignal(row.task_id, ClientToolResult, row.call_id, answer(row.call_id));
      if (result === "invalid") console.warn({ message: "Client tool result was invalid", callId: row.call_id });
    } catch (error) {
      console.warn({
        message: "Client tool result delivery failed",
        callId: row.call_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function failParkedToolCallsOfSocket(t: Agent, ws: WebSocket, reason: string): Promise<void> {
  let id: string | undefined;
  try {
    id = (ws.deserializeAttachment() as WsAttachment | null)?.id;
  } catch {
    // the attachment of a closed socket is not always readable
  }
  if (!id) return;
  if (parkedWaitsExist(t)) {
    const rows = t.ctx.storage.sql
      .exec<{ task_id: number; call_id: string; detail: string | null }>(
        `SELECT task_id, call_id, detail FROM parked_waits WHERE kind = 'ws_tool' AND call_id IS NOT NULL AND until_at > 0`,
      )
      .toArray()
      .filter((row) => {
        try {
          return (JSON.parse(row.detail ?? "{}") as { socket?: string }).socket === id;
        } catch {
          return false;
        }
      });
    await deliverClientToolAnswers(t, rows, () => ({ ok: false, error: reason, at: Date.now() }));
  }
  await failWorkflowWsToolsOfSocket(t, id, reason, launchWorkflowWakeFromWait);
}

export async function webSocketMessage(t: Agent, ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
  t.ensureSql();
  const raw =
    typeof message === "string" ? message : new TextDecoder().decode(new Uint8Array(message));
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    ws.send(JSON.stringify({ type: "error", message: "Invalid JSON WebSocket frame" }));
    return;
  }

  const msgType = parsed.type;
  if (msgType === "ping") {
    ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
    return;
  }

  if (msgType === "register_tools") {
    const tools = Array.isArray(parsed.tools)
      ? parsed.tools.filter((t): t is string => typeof t === "string")
      : [];
    let id: string | undefined;
    try {
      id = (ws.deserializeAttachment() as WsAttachment | null)?.id;
    } catch {
      // a new socket has no attachment yet
    }
    ws.serializeAttachment({ tools, id: id ?? randomId("ws", 6) } satisfies WsAttachment);
    ws.send(JSON.stringify({ type: "tools_registered", tools }));
    return;
  }

  if (msgType === "tool_result") {
    const callId = typeof parsed.callId === "string" ? parsed.callId : "";
    const row = parkedWaitsExist(t)
      ? t.ctx.storage.sql
          .exec<{ task_id: number; call_id: string; detail: string | null }>(
            `SELECT task_id, call_id, detail FROM parked_waits WHERE kind = 'ws_tool' AND call_id = ?1 AND until_at > 0`,
            callId,
          )
          .toArray()[0]
      : undefined;
    if (!row) {
      const answer = boundedToolAnswer(
        { result: parsed.result, error: parsed.error },
        Date.now(),
      );
      if (await deliverWorkflowWsToolResult(t, ws, callId, answer, launchWorkflowWakeFromWait)) {
        return;
      }
      // The call timed out or was cancelled (or never existed): there is nothing parked to answer.
      console.warn({ message: "WebSocket tool result without a parked call", callId });
      return;
    }
    // Only a socket that registered the tool (or the one the call went to) may answer it.
    let sender: WsAttachment | null = null;
    try {
      sender = ws.deserializeAttachment() as WsAttachment | null;
    } catch {
      sender = null;
    }
    const target = (() => {
      try {
        return JSON.parse(row.detail ?? "{}") as { socket?: string; tool?: string };
      } catch {
        return {};
      }
    })();
    const allowed =
      (target.socket && sender?.id === target.socket) || (target.tool && sender?.tools?.includes(target.tool));
    if (!allowed) {
      console.warn({ message: "WebSocket tool result from a socket that did not register the tool", callId });
      return;
    }
    const answer = boundedToolAnswer(
      { result: parsed.result, error: parsed.error },
      Date.now(),
    );
    await deliverClientToolAnswers(t, [row], () => answer);
    return;
  }
}

export async function webSocketClose(t: Agent, ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
  await failParkedToolCallsOfSocket(t, ws, `Tool WebSocket closed (${code}): ${reason || "disconnected"}`);
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}

export async function webSocketError(t: Agent, ws: WebSocket, error: unknown): Promise<void> {
  await failParkedToolCallsOfSocket(t, 
    ws,
    error instanceof Error ? error.message : "WebSocket error during tool call",
  );
}

export function fetchStoredEvents(t: Agent, afterSeq: number, runIdFilter: string | null): AgentEventRecord[] {
  t.ensureSql();
  const rows = runIdFilter
    ? t.ctx.storage.sql
        .exec<{
          seq: number;
          run_id: string | null;
          type: string;
          data_json: string;
          created_at: number;
        }>(
          `SELECT * FROM events WHERE seq > ?1 AND run_id = ?2 ORDER BY seq ASC LIMIT 500`,
          afterSeq,
          runIdFilter,
        )
        .toArray()
    : t.ctx.storage.sql
        .exec<{
          seq: number;
          run_id: string | null;
          type: string;
          data_json: string;
          created_at: number;
        }>(`SELECT * FROM events WHERE seq > ?1 ORDER BY seq ASC LIMIT 500`, afterSeq)
        .toArray();

  const durable: AgentEventRecord[] = rows.map((r) => ({
    seq: r.seq,
    runId: r.run_id,
    type: r.type,
    data: JSON.parse(r.data_json) as Record<string, unknown>,
    createdAt: r.created_at,
  }));

  const ephemeral = t.ephemeralEvents.filter(
    (ev) => ev.seq > afterSeq && (!runIdFilter || ev.runId === runIdFilter),
  );
  if (ephemeral.length === 0) return scrubStoredVerificationEvents(t, durable);
  const merged = [...durable, ...ephemeral].sort((a, b) => a.seq - b.seq);
  return scrubStoredVerificationEvents(t, merged.slice(0, 500));
}

/**
 * Tells the compatibility-API streams on this agent (sockets opened with `?notices=compat`) that the facade changed
 * something only it records (a Managed Agents `session.updated`), so they read the session again now. Sends
 * `{ "type": "notice", "notice": "compat_changed" }`; returns how many sockets got it.
 */
export async function notifyCompatWatchers(t: Agent): Promise<number> {
  let sent = 0;
  for (const ws of t.ctx.getWebSockets(COMPAT_WATCH_TAG)) {
    try {
      ws.send(JSON.stringify({ type: "notice", notice: "compat_changed" }));
      sent++;
    } catch {
      // Closed socket
    }
  }
  return sent;
}

export async function getEvents(t: Agent, opts?: {
    after?: number | "latest";
    runId?: string | null;
  }): Promise<{ events: AgentEventRecord[]; nextAfter: number }> {
  t.ensureSql();
  ensureWatchingActiveRun(t);
  if (opts?.after === "latest") {
    const row = opts.runId
      ? t.ctx.storage.sql
          .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events WHERE run_id = ?1", opts.runId)
          .one()
      : t.ctx.storage.sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events").one();
    let ephemeralMax = 0;
    for (let i = t.ephemeralEvents.length - 1; i >= 0; i--) {
      const ev = t.ephemeralEvents[i]!;
      if (!opts.runId || ev.runId === opts.runId) {
        ephemeralMax = ev.seq;
        break;
      }
    }
    return { events: [], nextAfter: Math.max(row.seq ?? 0, ephemeralMax) };
  }
  const after = Math.max(0, Number(opts?.after ?? 0));
  const events = fetchStoredEvents(t, after, opts?.runId ?? null);
  const nextAfter = events.length > 0 ? events[events.length - 1]!.seq : after;
  return { events, nextAfter };
}

/**
 * Durable workflow lifecycle events (`workflow_events` table), isolated from the 200-row `events` ring
 * buffer so chat/tool bursts never truncate workflow lifecycle history.
 */
export async function getWorkflowEvents(
  t: Agent,
  opts?: { after?: number; limit?: number },
): Promise<{
  events: Array<{ seq: number; workflowId: string | null; type: string; data: Record<string, unknown>; createdAt: number }>;
  nextAfter: number;
  hasMore: boolean;
}> {
  t.ensureSql();
  const after = Math.max(0, Number(opts?.after ?? 0));
  const limit = Math.max(1, Math.min(1000, Math.floor(opts?.limit ?? 500)));
  const rows = t.ctx.storage.sql
    .exec<{ seq: number; workflow_id: string | null; type: string; data_json: string; created_at: number }>(
      `SELECT seq, workflow_id, type, data_json, created_at
         FROM workflow_events
        WHERE seq > ?1
        ORDER BY seq ASC
        LIMIT ?2`,
      after,
      limit + 1,
    )
    .toArray();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const events = page.map((r) => ({
    seq: r.seq,
    workflowId: r.workflow_id,
    type: r.type,
    data: JSON.parse(r.data_json) as Record<string, unknown>,
    createdAt: r.created_at,
  }));
  const nextAfter = events.length > 0 ? events[events.length - 1]!.seq : after;
  return { events, nextAfter, hasMore };
}

// ---- Streaming & WebSocket Upgrade Endpoints ONLY ----

export async function fetch(t: Agent, request: Request): Promise<Response> {
  try {
    t.ensureSql();
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "GET" && path === "/ws") {
      const upgrade = request.headers.get("upgrade") ?? request.headers.get("Upgrade") ?? "";
      if (upgrade.toLowerCase() !== "websocket") {
        throw new ApiError(426, "upgrade_required", "Expected WebSocket Upgrade header");
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      // `?notices=compat`: a compatibility-API stream (Claude Managed Agents) that also wants `notice` frames when
      // the facade changes its session document (`notifyCompatWatchers`). Other sockets never get them.
      t.ctx.acceptWebSocket(server, url.searchParams.get("notices") === "compat" ? [COMPAT_WATCH_TAG] : []);
      server.serializeAttachment({
        tools: [],
      } satisfies WsAttachment);
      ensureWatchingActiveRun(t);
      return new Response(null, { status: 101, webSocket: client });
    }

    throw new ApiError(404, "not_found", `Unknown AgentDO stream route: ${method} ${path}`);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
