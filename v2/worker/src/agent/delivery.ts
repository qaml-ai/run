// AgentDO app webhooks, outbound deliveries and channel replies and progress.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { randomId } from "../crypto.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { getChannelStub } from "../channels/stub.ts";
import type { ChannelRunEvent } from "../channels/types.ts";
import type { CmaWebhookEvent } from "../compat/anthropic/webhook-events.ts";
import { ApiError, extractApiError, type AgentConfig, type QueueMessagePayload } from "../types.ts";
import { deliverChannelReplyMessage, deliverCmaWebhookMessage, deliverTaskNotifyMessage, deliverWebhookMessage, WebhookRetryableError } from "../webhooks.ts";
import { runNotifyEventId, runNotifyEventType, runNotifyPayload, taskNotifyMessage } from "../lib/task-notify.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { emitObsError } from "../observability/emit-error.ts";
import { retry } from "../lib/reliable.ts";
import { drainSqlOutbox, outboxBackoffMs } from "../lib/sql-outbox.ts";
import { materializeRunRecordOrNull } from "./runs.ts";
import { workflowWakeIdempotencyKey, type WorkflowWakeTurnMessage } from "../lib/workflow-notify.ts";

/** Non-required outbox deliveries (run-terminal webhooks, channel replies) are dropped after this many attempts (~25 min). */
export const APP_WEBHOOK_MAX_ATTEMPTS = 12;

// V2-L75. Allow the 10 s webhook deadline plus 5 s for alarm arming and
// target lookup. Only the first attempt uses this shorter recovery window.
const FIRST_WEBHOOK_CLAIM_MS = 15_000;

/** How often a channel turn's streaming text is pushed to its ChannelDO. */
const CHANNEL_PROGRESS_INTERVAL_MS = 900;

type AgentOutboxMessage =
  | QueueMessagePayload
  | { kind: "cma_webhook_emit"; tenantId: string; events: CmaWebhookEvent[] }
  | WorkflowWakeTurnMessage;

function isTerminalRunStatus(status: string | null): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function insertDelivery(sql: SqlStorage, id: string, message: unknown, nextAttemptAt: number, required = 0, ignore = false): boolean {
  return sql.exec(
    `INSERT${ignore ? " OR IGNORE" : ""} INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, ?)`,
    id, JSON.stringify(message), nextAttemptAt, required,
  ).rowsWritten > 0;
}

/** Fast-path outbox drain; the armed DO alarm is always the durable backstop. */
function drainDueAppWebhooksNow(t: Agent, claimedId?: string): Promise<void> {
  if (t.destroying || !t.sqlReady) return Promise.resolve();
  const generation = t.storageGeneration;
  const stopping = () => t.destroying || t.storageGeneration !== generation;
  return deliverDueAppWebhooks(t, Date.now(), stopping, claimedId)
    .then((processed) => {
      if (processed > 0 && !stopping()) return t.scheduleNextAlarm().catch(() => {});
    })
    .catch((error) => {
      console.warn("App webhook fast-path drain failed", error instanceof Error ? error.message : String(error));
    });
}

/**
 * Arms the periodic alarm BEFORE starting the optional fast-path drain. Async callers MUST await this
 * before returning so the durable alarm is set prior to any `waitUntil` work.
 */
export async function armDeliveryAlarmAndDrain(t: Agent): Promise<void> {
  if (t.destroying || !t.sqlReady) return;
  await t.scheduleNextAlarm();
  if (t.destroying || !t.sqlReady) return;
  t.ctx.waitUntil(drainDueAppWebhooksNow(t));
}

/**
 * Sync counterpart of `armDeliveryAlarmAndDrain` (safe inside `transactionSync`): starts `scheduleNextAlarm()`
 * (read-only up to its first await) so the alarm is armed after the transaction commits, and only then runs
 * the optional fast-path drain.
 */
export function kickDeliveryAlarmAndDrain(t: Agent, claimedId?: string): void {
  if (t.destroying || !t.sqlReady) return;
  const work = t.scheduleNextAlarm().then(() => drainDueAppWebhooksNow(t, claimedId));
  t.ctx.waitUntil(
    work.catch((error) => {
      console.warn("Delivery alarm/drain failed", error instanceof Error ? error.message : String(error));
    }),
  );
}

function enqueueOutlivingWebhook(
  t: Agent,
  event: Extract<QueueMessagePayload, { kind: "webhook" }>,
  required: boolean | "server_errors",
): void {
  const work = retry(
    async () => {
      if (t.env.EVENTS_QUEUE) {
        await t.env.EVENTS_QUEUE.send(event);
        return;
      }
      await getTenantStub(t.env, event.tenantId).enqueueWebhookDelivery(event, required);
    },
    { attempts: 3, baseMs: 100, maxMs: 1_000, retryOn: () => true, label: "outliving webhook persist" },
  ).catch((error) => {
    console.error({
      message: "Webhook event failed to persist at agent deletion",
      tenantId: event.tenantId,
      eventType: event.eventType,
      eventId: event.eventId,
      error: error instanceof Error ? error.message : String(error),
    });
    recordCriticalSignal(t.env.ANALYTICS, "outbound_delivery_dropped", {
      tenantId: event.tenantId,
      agentId: t.readConfigOrNull()?.id ?? "",
      detail: `webhook ${event.eventType} ${event.eventId}: durable persist failed at agent deletion`,
    });
    throw error;
  });
  t.outlivingWebhookWork.add(work);
  // Remove only on success; a rejection stays in the set so flushOutlivingWebhooks observes and propagates it.
  void work.then(() => {
    t.outlivingWebhookWork.delete(work);
  }, () => {});
  t.ctx.waitUntil(work.catch(() => {}));
}

/**
 * Awaits every outliving webhook handoff started while this agent is deleting. Re-throws any failure so
 * `deletionCloseSessions` / `deletionWipe` does not proceed to `deleteAll()` until every event is durable.
 */
export async function flushOutlivingWebhooks(t: Agent): Promise<void> {
  while (t.outlivingWebhookWork.size > 0) {
    const pending = [...t.outlivingWebhookWork];
    for (const item of pending) t.outlivingWebhookWork.delete(item);
    const settled = await Promise.allSettled(pending);
    const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected) throw rejected.reason;
  }
}

/**
 * Queues a webhook event on this agent's durable outbox. `required` deliveries (app turn
 * webhooks) retry on any non-2xx without a cap; others retry on 5xx/transport failures up to
 * APP_WEBHOOK_MAX_ATTEMPTS and are then dropped with an error log. `"server_errors"` deliveries retry 5xx, 429 and
 * transport failures without a cap but take any other 4xx as final (logged, not retried), so a receiver that refuses
 * an event cannot pile up its deliveries.
 *
 * `eventId`, when given, is the event's stable id (the envelope's `id` and `X-CamelRun-Delivery`): enqueueing the
 * same id again while it is still in the outbox adds nothing, and a receiver deduplicates a redelivery by it.
 */
export function enqueueAppWebhook(t: Agent, tenantId: string, eventType: string, payload: Record<string, unknown>, required: boolean | "server_errors" = true, _hasAppSubscription = false, eventId?: string, outlivesAgent = false): void {
  const event: Extract<QueueMessagePayload, { kind: "webhook" }> = {
    kind: "webhook", tenantId, eventType, eventId: eventId ?? randomId("evt", 16), createdAt: Date.now(), payload,
  };
  if (outlivesAgent && t.destroying) {
    // Raised by the agent's deletion (a browser session's time billed as it closes): the outbox is wiped with the
    // agent, so persist durably to EVENTS_QUEUE or TenantDO's webhook outbox before deletion proceeds.
    enqueueOutlivingWebhook(t, event, required);
    return;
  }
  if (t.destroying || !t.sqlReady) return;
  // Commit synchronously in the caller's transaction; enabled targets and opt-in subscriptions are filtered at drain time.
  // Only a fresh ID belongs exclusively to this send. A caller-supplied ID can be re-enqueued.
  // Reserve the first delivery in the insert so the alarm can recover it without a second write.
  const claimedId = eventId === undefined ? event.eventId : undefined;
  const inserted = insertDelivery(
    t.ctx.storage.sql,
    event.eventId,
    event,
    event.createdAt + (claimedId ? FIRST_WEBHOOK_CLAIM_MS : 0),
    required === "server_errors" ? 2 : required ? 1 : 0,
    true,
  );
  kickDeliveryAlarmAndDrain(t, inserted ? claimedId : undefined);
}

/**
 * Persists Managed Agents webhook events synchronously onto this agent's durable outbox (safe inside
 * `transactionSync`). Assigns each unkeyed event a stable key so retries of `TenantDO.emitCmaWebhooks` produce
 * the same `whe_` event id and deduplicate cleanly. Caller must arm the alarm after the transaction commits.
 */
export function enqueueCmaWebhooksInTx(t: Agent, tenantId: string, events: CmaWebhookEvent[]): boolean {
  if (!events.length || t.destroying || !t.sqlReady) return false;
  const now = Date.now();
  const id = randomId("cma", 16);
  const keyed: CmaWebhookEvent[] = events.map((event, index) =>
    event.key ? event : { ...event, key: `${id}:${index}` },
  );
  const message: AgentOutboxMessage = { kind: "cma_webhook_emit", tenantId, events: keyed };
  insertDelivery(t.ctx.storage.sql, id, message, now, 0, true);
  return true;
}

export function enqueueCmaWebhooks(t: Agent, tenantId: string, events: CmaWebhookEvent[]): void {
  if (enqueueCmaWebhooksInTx(t, tenantId, events)) {
    kickDeliveryAlarmAndDrain(t);
  }
}

/**
 * Durable hand-off for an outbound message produced on another path (a channel reply): the row
 * is committed and the alarm armed before the caller returns, and the outbox delivers it with retries. Replaces a
 * `EVENTS_QUEUE.send(...).catch(() => {})` whose failure dropped the reply silently.
 */
export async function enqueueOutboundDelivery(t: Agent, message: QueueMessagePayload): Promise<{ id: string }> {
  t.ensureSql();
  const id = message.kind === "webhook" ? message.eventId : randomId("out", 16);
  insertDelivery(t.ctx.storage.sql, id, message, Date.now());
  await armDeliveryAlarmAndDrain(t);
  return { id };
}

/**
 * Durably registers an outbound channel reply for an async (`wait: false`) run so that
 * when the run settles, the reply text is placed on `app_webhook_deliveries` and delivered
 * with retries. If the run already settled before this RPC arrived, enqueues immediately.
 */
export async function registerChannelReplyOnRunComplete(t: Agent, runId: string, template: Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText">): Promise<{ queued: boolean }> {
  t.ensureSql();
  const existing = materializeRunRecordOrNull(t, runId);
  if (existing && isTerminalRunStatus(existing.status)) {
    if (!existing.text) return { queued: false };
    await t.enqueueOutboundDelivery({ ...template, replyText: existing.text });
    return { queued: true };
  }
  t.ctx.storage.sql.exec(
    `INSERT OR REPLACE INTO pending_channel_replies (run_id, message_json, created_at)
       VALUES (?1, ?2, ?3)`,
    runId,
    JSON.stringify(template),
    Date.now(),
  );
  return { queued: false };
}

function enqueueChannelReply(sql: SqlStorage, templateJson: string, replyText: string, now: number): void {
  const template = JSON.parse(templateJson) as Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText">;
  const msg: Extract<QueueMessagePayload, { kind: "channel_reply" }> = { ...template, replyText };
  insertDelivery(sql, randomId("out", 16), msg, now);
}

export function flushPendingChannelReplyInTx(t: Agent, runId: string, replyText: string): number {
  if (t.destroying || !t.sqlReady) return 0;
  const sql = t.ctx.storage.sql;
  const rows = sql
    .exec<{ run_id: string; message_json: string }>(
      `SELECT p.run_id, p.message_json
         FROM pending_channel_replies p
         LEFT JOIN runs r ON r.id = p.run_id
         WHERE p.run_id = ?1 OR r.batched_into = ?1`,
      runId,
    )
    .toArray();
  if (rows.length === 0) return 0;
  let enqueued = 0;
  const now = Date.now();
  for (const row of rows) {
    const deleted = sql.exec(`DELETE FROM pending_channel_replies WHERE run_id = ?1`, row.run_id);
    if (deleted.rowsWritten === 0 || !replyText) continue;
    enqueueChannelReply(sql, row.message_json, replyText, now);
    enqueued++;
  }
  return enqueued;
}

export function flushPendingChannelReply(t: Agent, runId: string, replyText: string): void {
  const enqueued = flushPendingChannelReplyInTx(t, runId, replyText);
  if (enqueued > 0) {
    kickDeliveryAlarmAndDrain(t);
  }
}

export function hasReconcilablePendingChannelReplies(t: Agent): boolean {
  if (t.destroying || !t.sqlReady) return false;
  return (
    t.ctx.storage.sql
      .exec(
        `SELECT 1
           FROM pending_channel_replies p
           LEFT JOIN runs r ON r.id = p.run_id
           LEFT JOIN runs pr ON pr.id = r.batched_into
           WHERE r.id IS NULL
              OR r.status IN ('completed', 'failed', 'cancelled')
              OR pr.status IN ('completed', 'failed', 'cancelled')
           LIMIT 1`,
      )
      .toArray().length > 0
  );
}

/**
 * Moves any `pending_channel_replies` whose run (or `batched_into` primary run) is already
 * terminal into `app_webhook_deliveries`, so a DO crash between terminal run commit and
 * `onRunSettled` can never strand a completed channel reply.
 */
export function reconcilePendingChannelReplies(t: Agent, scheduleAlarm = true, now = Date.now()): number {
  if (t.destroying || !t.sqlReady) return 0;
  const sql = t.ctx.storage.sql;
  const rows = sql
    .exec<{
      run_id: string;
      message_json: string;
      status: string | null;
      text: string | null;
      primary_status: string | null;
      primary_text: string | null;
    }>(
      `SELECT p.run_id, p.message_json, r.status, r.text,
                pr.status AS primary_status, pr.text AS primary_text
         FROM pending_channel_replies p
         LEFT JOIN runs r ON r.id = p.run_id
         LEFT JOIN runs pr ON pr.id = r.batched_into
         WHERE r.id IS NULL
            OR r.status IN ('completed', 'failed', 'cancelled')
            OR pr.status IN ('completed', 'failed', 'cancelled')`,
    )
    .toArray();
  if (rows.length === 0) return 0;

  let enqueued = 0;
  const moveRows = (): void => {
    for (const row of rows) {
      const deleted = sql.exec(`DELETE FROM pending_channel_replies WHERE run_id = ?1`, row.run_id);
      if (deleted.rowsWritten === 0) continue;
      const replyText = isTerminalRunStatus(row.status) ? (row.text ?? "") : (row.primary_text ?? "");
      if (!replyText) continue;
      enqueueChannelReply(sql, row.message_json, replyText, now);
      enqueued++;
    }
  };
  if (typeof t.ctx.storage.transactionSync === "function") {
    t.ctx.storage.transactionSync(moveRows);
  } else {
    moveRows();
  }
  if (enqueued > 0 && scheduleAlarm) {
    kickDeliveryAlarmAndDrain(t);
  }
  return enqueued;
}

/**
 * #1388: a channel answers as this existing agent. Only the agent's `channel` binding changes (it gives the agent
 * `send_channel_message`); its instructions, tools, model, memory and files stay as they are. An agent answers on
 * one channel at most: one already bound to another channel is refused. `channel: null` removes the binding, only
 * while it still names `expectChannelId`, so a channel let go never unbinds the agent from the one that took it.
 */
export async function bindChannel(t: Agent, input: {
    tenantId: string;
    channel: { id: string; kind: string } | null;
    expectChannelId?: string;
  }): Promise<{ channel: { id: string; kind: string } | null }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  if (input.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only use its own tenant's agents");
  if (input.channel) {
    if (cfg.channel && cfg.channel.id !== input.channel.id) {
      throw new ApiError(409, "agent_on_another_channel", `This agent already answers on channel ${cfg.channel.id}`);
    }
    if (cfg.channel?.id === input.channel.id && cfg.channel.kind === input.channel.kind) return { channel: cfg.channel };
    t.writeConfig({ ...cfg, channel: { id: input.channel.id, kind: input.channel.kind } });
    return { channel: input.channel };
  }
  if (!cfg.channel || cfg.channel.id !== input.expectChannelId) return { channel: cfg.channel ?? null };
  const { channel: _dropped, ...rest } = cfg;
  t.writeConfig(rest as AgentConfig);
  return { channel: null };
}

/**
 * A ChannelDO watches a run it started: input_required and the run's end reach it through the durable outbox
 * (`channel_event`), and its streaming text at most about once a second (best effort). A run that already
 * settled or paused is delivered at once.
 */
export async function watchRunForChannel(t: Agent, runId: string, watcher: { channelId: string; tenantId: string }): Promise<{ status: string }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  if (watcher.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
  t.mayHaveChannelWatches = true;
  t.ctx.storage.sql.exec(
    `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(run_id) DO NOTHING`,
    runId, watcher.channelId, watcher.tenantId, Date.now(),
  );
  const record = materializeRunRecordOrNull(t, runId);
  if (!record) return { status: "unknown" };
  if (isTerminalRunStatus(record.status)) {
    if (queueChannelRunEvent(t, runId, `run_${record.status}`, { text: record.text, error: record.error }, false)) {
      await armDeliveryAlarmAndDrain(t);
    }
  } else if (record.status === "input_required") {
    const input = record.inputs.find(entry => entry.status === "pending");
    if (input && queueChannelRunEvent(t, runId, "input_required", { inputId: input.id, kind: input.kind, prompt: input.prompt as Record<string, unknown> }, false)) {
      await armDeliveryAlarmAndDrain(t);
    }
  }
  return { status: record.status };
}

/** A run a streaming channel watches needs its text as it is written, like a connected event subscriber. */
export function activeRunStreamsToChannel(t: Agent): boolean {
  if (!t.mayHaveChannelWatches || !t.activeRunId || !t.sqlReady) return false;
  return t.ctx.storage.sql
    .exec("SELECT 1 FROM channel_run_watches WHERE run_id = ?1 AND stream = 1 LIMIT 1", t.activeRunId)
    .toArray().length > 0;
}

function channelWatchesFor(t: Agent, runId: string): Array<{ run_id: string; channel_id: string; tenant_id: string }> {
  if (!t.mayHaveChannelWatches || !t.sqlReady) return [];
  const rows = t.ctx.storage.sql
    .exec<{ run_id: string; channel_id: string; tenant_id: string }>(
      `SELECT w.run_id, w.channel_id, w.tenant_id FROM channel_run_watches w
         LEFT JOIN runs r ON r.id = w.run_id
         WHERE w.run_id = ?1 OR r.batched_into = ?1`,
      runId,
    ).toArray();
  if (rows.length === 0) {
    t.mayHaveChannelWatches = t.ctx.storage.sql.exec("SELECT 1 FROM channel_run_watches LIMIT 1").toArray().length > 0;
  }
  return rows;
}

/** A run's own completion notification target (`notify: { webhook }`), written with the run in its insert transaction. */
export function registerRunTaskNotify(t: Agent, runId: string, url: string, now: number): void {
  t.ctx.storage.sql.exec(
    "INSERT INTO run_task_notifies (run_id, url, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(run_id) DO NOTHING",
    runId, url, now,
  );
}

/**
 * A run with `notify` paused for input or ended: one `task_notify` message on the outbox, in the event's own write
 * (lib/task-notify.ts). The event id is the run's and the status's, so a repeated event adds nothing; a terminal event
 * removes the target. Called for every lifecycle event, so it reads one indexed row only for those.
 */
export function queueRunTaskNotify(t: Agent, runId: string, type: string, data: Record<string, unknown>): boolean {
  if (t.destroying || !t.sqlReady) return false;
  const eventType = runNotifyEventType(type);
  if (!eventType) return false;
  const sql = t.ctx.storage.sql;
  // The run itself, and runs batched into it (their result is this run's).
  const rows = sql.exec<{ run_id: string; url: string }>(
    `SELECT n.run_id, n.url FROM run_task_notifies n LEFT JOIN runs r ON r.id = n.run_id
       WHERE n.run_id = ?1 OR r.batched_into = ?1`,
    runId,
  ).toArray();
  if (!rows.length) return false;
  const cfg = t.readConfigOrNull();
  if (!cfg) return false;
  for (const row of rows) {
    const payload = runNotifyPayload({ agentId: cfg.id, agentKey: cfg.key, runId: row.run_id, eventType, data });
    const message = taskNotifyMessage(cfg.tenantId, row.url, eventType, runNotifyEventId(row.run_id, eventType, data), payload);
    insertDelivery(sql, message.eventId, message, message.createdAt, 0, true);
    if (eventType !== "task.input_required") sql.exec("DELETE FROM run_task_notifies WHERE run_id = ?1", row.run_id);
  }
  kickDeliveryAlarmAndDrain(t);
  return true;
}

/** A watched run paused or ended: one durable `channel_event` per watcher. */
export function queueChannelRunEvent(t: Agent, runId: string, type: string, data: Record<string, unknown>, scheduleAlarm = true): boolean {
  if (t.destroying) return false;
  const watches = channelWatchesFor(t, runId);
  if (watches.length === 0) return false;
  const cfg = t.readConfigOrNull();
  if (!cfg) return false;
  const terminal = type !== "input_required";
  const now = Date.now();
  for (const watch of watches) {
    const event: ChannelRunEvent = {
      channelId: watch.channel_id,
      tenantId: watch.tenant_id,
      agentId: cfg.id,
      runId: watch.run_id,
      type: type === "input_required" ? "input_required" : (type.slice(4) as "completed" | "failed" | "cancelled"),
      ...(typeof data.text === "string" ? { text: data.text } : {}),
      ...(data.error ? { error: data.error as { code?: string; message?: string } } : {}),
      ...(type === "input_required" ? {
        input: {
          id: String(data.inputId ?? (data.input as { id?: string } | undefined)?.id ?? ""),
          kind: (data.kind === "approval" ? "approval" : "question") as "approval" | "question",
          prompt: (data.prompt ?? {}) as Record<string, unknown>,
        },
      } : {}),
    };
    insertDelivery(t.ctx.storage.sql, randomId("out", 16), { kind: "channel_event", tenantId: watch.tenant_id, event } satisfies QueueMessagePayload, now);
    if (terminal) t.ctx.storage.sql.exec("DELETE FROM channel_run_watches WHERE run_id = ?1", watch.run_id);
  }
  if (terminal) t.channelProgress.delete(runId);
  if (scheduleAlarm) kickDeliveryAlarmAndDrain(t);
  return true;
}

/** Streaming text and tool status for watched runs: coalesced in memory, pushed at most about once a second. */
export function noteChannelProgress(t: Agent, runId: string, type: string, data: Record<string, unknown>): void {
  if (type !== "text_delta" && type !== "text_reset" && type !== "tool_call_start") return;
  if (!t.mayHaveChannelWatches) return;
  let state = t.channelProgress.get(runId);
  if (!state) {
    if (channelWatchesFor(t, runId).length === 0) return;
    state = { text: "", lastPush: 0, timer: false };
    t.channelProgress.set(runId, state);
  }
  if (type === "text_delta" && typeof data.delta === "string") state.text += data.delta;
  if (type === "text_reset" && typeof data.text === "string") state.text = data.text;
  if (type === "tool_call_start" && typeof data.name === "string") state.status = `is using ${data.name}…`;
  if (state.timer) return;
  const wait = Math.max(0, state.lastPush + CHANNEL_PROGRESS_INTERVAL_MS - Date.now());
  state.timer = true;
  const push = async () => {
    const current = t.channelProgress.get(runId);
    if (!current) return;
    current.timer = false;
    current.lastPush = Date.now();
    const status = current.status;
    current.status = undefined;
    for (const watch of channelWatchesFor(t, runId)) {
      await getChannelStub(t.env, watch.channel_id)
        .onRunProgress({ runId: watch.run_id, text: current.text, ...(status && !current.text ? { status } : {}) })
        .catch(() => {});
    }
  };
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(() => { void push().finally(resolve); }, wait)));
}

export async function deliverDueAppWebhooks(t: Agent, now: number, stopping: () => boolean, claimedId?: string): Promise<number> {
  const sql = t.ctx.storage.sql;
  type Delivery = { id: string; message_json: string; attempts: number; required: number };
  // Read back only after commit and alarm arming. A rolled back or expired claim belongs to no fast path.
  const deliveries = claimedId
    ? sql.exec<Delivery>(
        "SELECT id, message_json, attempts, required FROM app_webhook_deliveries WHERE id = ? AND attempts = 0 AND next_attempt_at > ?",
        claimedId, now,
      ).toArray()
    : sql.exec<Delivery>(
        "SELECT id, message_json, attempts, required FROM app_webhook_deliveries WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10",
        now,
      ).toArray();
  if (deliveries.length === 0) return 0;
  await drainSqlOutbox({
    sql,
    table: "app_webhook_deliveries",
    keyWhere: "id = ?",
    keyParams: (row) => [row.id],
    claimedOnInsert: !!claimedId,
    rows: deliveries,
    now,
    stopping,
    deliver: async ({ message_json, required }, attempt) => {
      const message = JSON.parse(message_json) as AgentOutboxMessage;
      if (message.kind === "channel_reply") {
        await deliverChannelReplyMessage(t.env, message);
      } else if (message.kind === "channel_event") {
        await getChannelStub(t.env, message.event.channelId).onRunEvent(message.event);
      } else if (message.kind === "cma_webhook_emit") {
        try {
          await getTenantStub(t.env, message.tenantId).emitCmaWebhooks(message.events);
        } catch (error) {
          if (isMissingRpcMethod(error, "emitCmaWebhooks")) return;
          throw error;
        }
      } else if (message.kind === "cma_webhook") {
        await deliverCmaWebhookMessage(t.env, message, attempt);
      } else if (message.kind === "task_notify") {
        await deliverTaskNotifyMessage(t.env, message, attempt);
      } else if (message.kind === "workflow_wake_turn") {
        // A background workflow's follow-up turn on this agent (lib/workflow-notify.ts). The idempotency key makes a
        // redelivery (a crash after the run started, before this row was deleted) return the run it started.
        await t.enqueueOrRunPi({
          prompt: message.prompt,
          wait: false,
          whileRunning: "queue",
          idempotencyKey: message.idempotencyKey ?? workflowWakeIdempotencyKey(message.workflowId),
        });
      } else {
        await deliverWebhookMessage(t.env, message, required === 1, attempt);
      }
    },
    onFailure: ({ id, attempts, required, message_json }, attempt, error) => {
      const delivery = { id, attempt, code: extractApiError(error)?.code };
      if (delivery.code === "do_update_pending" && JSON.parse(message_json).kind === "webhook") {
        return { deferUntil: Date.now() + 256_000 };
      }
      // required: 1 retries any non-2xx without a cap; 2 (server_errors) retries 5xx/429/transport without a cap
      // (its other 4xx were final in deliverWebhookMessage); 0 retries 5xx/429/transport up to the cap.
      if (required === 0 && attempt >= APP_WEBHOOK_MAX_ATTEMPTS) {
        console.error({ message: "Outbound delivery dropped after retries", ...delivery });
        const cfg = t.readConfigOrNull();
        // A Swarm DO has no agent config: the message names its tenant.
        const messageTenant = (() => {
          try {
            return (JSON.parse(message_json) as { tenantId?: unknown }).tenantId;
          } catch {
            return undefined;
          }
        })();
        recordCriticalSignal(t.env.ANALYTICS, "outbound_delivery_dropped", {
          tenantId: cfg?.tenantId ?? (typeof messageTenant === "string" ? messageTenant : ""),
          agentId: cfg?.id ?? "",
          detail: `app delivery ${id} after ${delivery.attempt} attempts${delivery.code ? `: ${delivery.code}` : ""}`,
        });
        const deliveryTenantId = cfg?.tenantId ?? (typeof messageTenant === "string" ? messageTenant : "");
        if (deliveryTenantId) {
          emitObsError(t.env, {
            source: "delivery",
            sourceId: `app_delivery:${id}`,
            tenantId: deliveryTenantId,
            agentId: cfg?.id ?? "",
            code: delivery.code ?? "outbound_delivery_dropped",
            message: `app delivery ${id} dropped after ${delivery.attempt} attempts`,
            errorLayer: "delivery",
          }, (p) => t.ctx.waitUntil(p));
        }
        return "drop";
      }
      if (attempts === 2) {
        console.error({ message: "App turn webhook delivery delayed", ...delivery });
      } else {
        console.warn({ message: "App turn webhook delivery retry", ...delivery });
      }
      const backoffDelay = outboxBackoffMs(attempts, 256_000);
      const retryAfterMs =
        error instanceof WebhookRetryableError && error.retryAfterMs !== undefined
          ? error.retryAfterMs
          : undefined;
      return Date.now() + (retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay);
    },
  });
  return deliveries.length;
}
