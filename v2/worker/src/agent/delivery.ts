// AgentDO app webhooks, outbound deliveries and channel replies and progress.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { randomId } from "../crypto.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { getChannelStub } from "../channels/stub.ts";
import type { ChannelRunEvent } from "../channels/types.ts";
import { ApiError, extractApiError, type AgentConfig, type QueueMessagePayload } from "../types.ts";
import { deliverChannelReplyMessage, deliverCmaWebhookMessage, deliverWebhookMessage, OPT_IN_WEBHOOK_EVENTS, WebhookRetryableError, webhookSubscribes } from "../webhooks.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { appWebhookBackoffMs } from "../lib/retry-schedules.ts";
import { materializeRunRecordOrNull } from "./runs.ts";

/** Non-required outbox deliveries (run-terminal webhooks, channel replies) are dropped after this many attempts (~25 min). */
export const APP_WEBHOOK_MAX_ATTEMPTS = 12;

/** How often a channel turn's streaming text is pushed to its ChannelDO. */
export const CHANNEL_PROGRESS_INTERVAL_MS = 900;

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
export function enqueueAppWebhook(t: Agent, tenantId: string, eventType: string, payload: Record<string, unknown>, required: boolean | "server_errors" = true, hasAppSubscription = false, eventId?: string, outlivesAgent = false): void {
  const event: Extract<QueueMessagePayload, { kind: "webhook" }> = {
    kind: "webhook", tenantId, eventType, eventId: eventId ?? randomId("evt", 16), createdAt: Date.now(), payload,
  };
  if (outlivesAgent && t.destroying) {
    // Raised by the agent's deletion (a browser session's time billed as it closes): the outbox is wiped with the
    // agent, so the event goes to the events queue (retried there; a 4xx is final), or is delivered now without one.
    t.ctx.waitUntil(
      (t.env.EVENTS_QUEUE ? t.env.EVENTS_QUEUE.send(event) : deliverWebhookMessage(t.env, event, required === true)).catch((error) => {
        console.error({ message: "Webhook event dropped", tenantId, eventType, eventId: event.eventId, error: error instanceof Error ? error.message : String(error) });
        recordCriticalSignal(t.env.ANALYTICS, "outbound_delivery_dropped", { tenantId, agentId: t.readConfigOrNull()?.id ?? "", detail: `webhook ${eventType} ${event.eventId}: enqueue failed at agent deletion` });
      }),
    );
    return;
  }
  const insert = () => {
    t.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, ?)",
      event.eventId, JSON.stringify(event), event.createdAt, required === "server_errors" ? 2 : required ? 1 : 0,
    );
  };
  if (hasAppSubscription) {
    // An app turn webhook has a destination by construction: committed synchronously, at least once.
    insert();
    return;
  }
  // Tenant-webhook events: with no enabled webhook there is nothing to deliver, so skip the outbox
  // rows and alarm pushes entirely. With one, the row is committed (and the alarm armed) at least once.
  t.ctx.waitUntil(
    // The stub lookup runs inside the chain so a synchronous throw (missing binding) takes the
    // fail-open path below instead of escaping the event recorder.
    Promise.resolve()
      .then(() => getTenantStub(t.env, tenantId).listEnabledWebhookTargets())
      .then(async (hooks) => {
        if (hooks.length === 0 || t.destroying || !t.sqlReady) return;
        // An opt-in event type has no row unless an endpoint names it.
        if (OPT_IN_WEBHOOK_EVENTS.has(eventType) && !hooks.some((hook) => webhookSubscribes(hook.events, eventType))) return;
        insert();
        await t.scheduleNextAlarm();
      })
      .catch((error) => {
        // The destination lookup failed: fail open and enqueue, so delivery is never silently lost.
        console.warn("Webhook destination lookup failed; enqueueing", {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (t.destroying || !t.sqlReady) return;
        insert();
        return t.scheduleNextAlarm();
      }),
  );
}

/**
 * Durable hand-off for an outbound message produced on another path (a channel reply): the row
 * is committed before the caller returns, and the outbox delivers it with retries. Replaces a
 * `EVENTS_QUEUE.send(...).catch(() => {})` whose failure dropped the reply silently.
 */
export async function enqueueOutboundDelivery(t: Agent, message: QueueMessagePayload): Promise<{ id: string }> {
  t.ensureSql();
  const id = message.kind === "webhook" ? message.eventId : randomId("out", 16);
  t.ctx.storage.sql.exec(
    "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
    id, JSON.stringify(message), Date.now(),
  );
  t.ctx.waitUntil(t.scheduleNextAlarm());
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
  if (
    existing &&
    (existing.status === "completed" || existing.status === "failed" || existing.status === "cancelled")
  ) {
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
    if (deleted.rowsWritten === 0) continue;
    if (!replyText) continue;
    const template = JSON.parse(row.message_json) as Omit<
      Extract<QueueMessagePayload, { kind: "channel_reply" }>,
      "replyText"
    >;
    const msg: Extract<QueueMessagePayload, { kind: "channel_reply" }> = {
      ...template,
      replyText,
    };
    sql.exec(
      "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
      randomId("out", 16),
      JSON.stringify(msg),
      now,
    );
    enqueued++;
  }
  return enqueued;
}

export function flushPendingChannelReply(t: Agent, runId: string, replyText: string): void {
  const enqueued = flushPendingChannelReplyInTx(t, runId, replyText);
  if (enqueued > 0) {
    t.ctx.waitUntil(t.scheduleNextAlarm());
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
      const runIsTerminal =
        row.status === "completed" || row.status === "failed" || row.status === "cancelled";
      const replyText = runIsTerminal ? (row.text ?? "") : (row.primary_text ?? "");
      if (!replyText) continue;
      const template = JSON.parse(row.message_json) as Omit<
        Extract<QueueMessagePayload, { kind: "channel_reply" }>,
        "replyText"
      >;
      const msg: Extract<QueueMessagePayload, { kind: "channel_reply" }> = {
        ...template,
        replyText,
      };
      sql.exec(
        "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
        randomId("out", 16),
        JSON.stringify(msg),
        now,
      );
      enqueued++;
    }
  };
  if (typeof t.ctx.storage.transactionSync === "function") {
    t.ctx.storage.transactionSync(moveRows);
  } else {
    moveRows();
  }
  if (enqueued > 0 && scheduleAlarm) {
    t.ctx.waitUntil(t.scheduleNextAlarm());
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
  if (record.status === "completed" || record.status === "failed" || record.status === "cancelled") {
    queueChannelRunEvent(t, runId, `run_${record.status}`, { text: record.text, error: record.error });
  } else if (record.status === "input_required") {
    const input = record.inputs.find(entry => entry.status === "pending");
    if (input) {
      queueChannelRunEvent(t, runId, "input_required", { inputId: input.id, kind: input.kind, prompt: input.prompt as Record<string, unknown> });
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

export function channelWatchesFor(t: Agent, runId: string): Array<{ run_id: string; channel_id: string; tenant_id: string }> {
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

/** A watched run paused or ended: one durable `channel_event` per watcher. */
export function queueChannelRunEvent(t: Agent, runId: string, type: string, data: Record<string, unknown>): void {
  if (t.destroying) return;
  const watches = channelWatchesFor(t, runId);
  if (watches.length === 0) return;
  const cfg = t.readConfigOrNull();
  if (!cfg) return;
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
    t.ctx.storage.sql.exec(
      "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
      randomId("out", 16), JSON.stringify({ kind: "channel_event", tenantId: watch.tenant_id, event } satisfies QueueMessagePayload), now,
    );
    if (terminal) t.ctx.storage.sql.exec("DELETE FROM channel_run_watches WHERE run_id = ?1", watch.run_id);
  }
  if (terminal) t.channelProgress.delete(runId);
  t.ctx.waitUntil(t.scheduleNextAlarm());
}

/** Streaming text and tool status for watched runs: coalesced in memory, pushed at most about once a second. */
export function noteChannelProgress(t: Agent, runId: string, type: string, data: Record<string, unknown>): void {
  if (type !== "text_delta" && type !== "tool_call_start") return;
  if (!t.mayHaveChannelWatches) return;
  let state = t.channelProgress.get(runId);
  if (!state) {
    if (channelWatchesFor(t, runId).length === 0) return;
    state = { text: "", lastPush: 0, timer: false };
    t.channelProgress.set(runId, state);
  }
  if (type === "text_delta" && typeof data.delta === "string") state.text += data.delta;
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

export async function deliverDueAppWebhooks(t: Agent, now: number, stopping: () => boolean): Promise<void> {
  const deliveries = t.ctx.storage.sql
    .exec<{ id: string; message_json: string; attempts: number; required: number }>(
      "SELECT id, message_json, attempts, required FROM app_webhook_deliveries WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10",
      now,
    )
    .toArray();
  await Promise.all(
    deliveries.map(async ({ id, message_json, attempts, required }) => {
      try {
        const message = JSON.parse(message_json) as QueueMessagePayload;
        if (message.kind === "channel_reply") {
          await deliverChannelReplyMessage(t.env, message);
        } else if (message.kind === "channel_event") {
          await getChannelStub(t.env, message.event.channelId).onRunEvent(message.event);
        } else if (message.kind === "cma_webhook") {
          await deliverCmaWebhookMessage(t.env, message, attempts + 1);
        } else {
          await deliverWebhookMessage(t.env, message, required === 1, attempts + 1);
        }
        if (!stopping()) {
          t.ctx.storage.sql.exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
        }
      } catch (error) {
        if (stopping()) return;
        const delivery = { id, attempt: attempts + 1, code: extractApiError(error)?.code };
        // required: 1 retries any non-2xx without a cap; 2 (server_errors) retries 5xx/429/transport without a cap
        // (its other 4xx were final in deliverWebhookMessage); 0 retries 5xx/429/transport up to the cap.
        if (required === 0 && attempts + 1 >= APP_WEBHOOK_MAX_ATTEMPTS) {
          console.error({ message: "Outbound delivery dropped after retries", ...delivery });
          const cfg = t.readConfigOrNull();
          recordCriticalSignal(t.env.ANALYTICS, "outbound_delivery_dropped", { tenantId: cfg?.tenantId ?? "", agentId: cfg?.id ?? "", detail: `app delivery ${id} after ${delivery.attempt} attempts${delivery.code ? `: ${delivery.code}` : ""}` });
          t.ctx.storage.sql.exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
          return;
        }
        if (attempts === 2) {
          console.error({ message: "App turn webhook delivery delayed", ...delivery });
        } else {
          console.warn({ message: "App turn webhook delivery retry", ...delivery });
        }
        const backoffDelay = appWebhookBackoffMs(attempts);
        const retryAfterMs =
          error instanceof WebhookRetryableError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : undefined;
        const delay = retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay;
        t.ctx.storage.sql.exec(
          "UPDATE app_webhook_deliveries SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?",
          Date.now() + delay,
          id,
        );
      }
    }),
  );
}
