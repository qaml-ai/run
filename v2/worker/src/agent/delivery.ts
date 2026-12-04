import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { getChannelStub } from "../channels/stub.ts";
import type { ChannelRunEvent } from "../channels/types.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { randomId } from "../crypto.ts";
import { ServiceUnavailableError } from "../effect/errors.ts";
import { sendOutbox } from "../effect/outbox.ts";
import { deliverDueSettlements, flushAllSettlements, hasUnreconciledRuns, reconcileUnsettledRuns } from "../pi/settlement-outbox.ts";
import { ApiError, type AgentConfig, type Env, type QueueMessagePayload, type RunRecord, extractApiError } from "../types.ts";
import { isTerminalRunStatus } from "./runs.ts";
import { deliverChannelReplyMessage, deliverWebhookMessage, WebhookRetryableError } from "../webhooks.ts";

/** How often a channel turn's streaming text is pushed to its ChannelDO. */
const CHANNEL_PROGRESS_INTERVAL_MS = 900;

export type ChannelReplyTemplate = Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText">;

type PendingChannelReply = { run_id: string; message_json: string };

const reconcilableReplies = `FROM pending_channel_replies p
  LEFT JOIN runs r ON r.id = p.run_id
  LEFT JOIN runs pr ON pr.id = r.batched_into
  WHERE r.id IS NULL
     OR r.status IN ('completed', 'failed', 'cancelled')
     OR pr.status IN ('completed', 'failed', 'cancelled')`;

export function insertOutboundDelivery(
  sql: SqlStorage, message: QueueMessagePayload, now: number, id: string,
): void {
  sql.exec(
    "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
    id, JSON.stringify(message), now,
  );
}

interface ChannelRunHost {
  env: Env;
  sql(): SqlStorage;
  isDeleting(): boolean;
  sqlReady(): boolean;
  ensureSql(): void;
  readConfigOrNull(): AgentConfig | null;
  requireConfig(): AgentConfig;
  materializeRunRecordOrNull(runId: string): RunRecord | null;
  enqueueOutboundDelivery(message: QueueMessagePayload): Promise<{ id: string }>;
  scheduleNextAlarm(): Promise<void>;
  waitUntil(promise: Promise<unknown>): void;
  reconcileTransaction(operation: () => void): void;
}

export class AgentChannelRuns {
  private mayHaveChannelWatches = true;
  private channelProgress = new Map<string, { text: string; status?: string; lastPush: number; timer: boolean }>();

  private readonly host: ChannelRunHost;

  constructor(host: ChannelRunHost) {
    this.host = host;
  }

  addWatch(
    runId: string, watcher: { channelId: string; tenantId: string }, tenantId: string, now: number, stream?: boolean,
  ): void {
    if (watcher.tenantId !== tenantId) {
      throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
    }
    this.mayHaveChannelWatches = true;
    const sql = this.host.sql();
    if (stream === undefined) {
      sql.exec(
        `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(run_id) DO NOTHING`,
        runId, watcher.channelId, watcher.tenantId, now,
      );
    } else {
      sql.exec(
        `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at, stream) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(run_id) DO NOTHING`,
        runId, watcher.channelId, watcher.tenantId, now, stream ? 1 : 0,
      );
    }
  }

  async registerChannelReplyOnRunComplete(
    runId: string,
    template: ChannelReplyTemplate,
  ): Promise<{ queued: boolean }> {
    this.host.ensureSql();
    const existing = this.host.materializeRunRecordOrNull(runId);
    if (existing && isTerminalRunStatus(existing.status)) {
      if (!existing.text) return { queued: false };
      await this.host.enqueueOutboundDelivery({ ...template, replyText: existing.text });
      return { queued: true };
    }
    this.host.sql().exec(
      `INSERT OR REPLACE INTO pending_channel_replies (run_id, message_json, created_at)
       VALUES (?1, ?2, ?3)`,
      runId,
      JSON.stringify(template),
      Date.now(),
    );
    return { queued: false };
  }

  private movePendingReplies<Row extends PendingChannelReply>(
    rows: Row[],
    replyTextFor: (row: Row) => string,
    now: number,
  ): number {
    const sql = this.host.sql();
    let enqueued = 0;
    for (const row of rows) {
      const deleted = sql.exec(`DELETE FROM pending_channel_replies WHERE run_id = ?1`, row.run_id);
      if (deleted.rowsWritten === 0) continue;
      const replyText = replyTextFor(row);
      if (!replyText) continue;
      const template = JSON.parse(row.message_json) as ChannelReplyTemplate;
      insertOutboundDelivery(sql, { ...template, replyText }, now, randomId("out", 16));
      enqueued++;
    }
    return enqueued;
  }

  flushPendingChannelReplyInTx(runId: string, replyText: string): number {
    if (this.host.isDeleting() || !this.host.sqlReady()) return 0;
    const sql = this.host.sql();
    const rows = sql
      .exec<PendingChannelReply>(
        `SELECT p.run_id, p.message_json
         FROM pending_channel_replies p
         LEFT JOIN runs r ON r.id = p.run_id
         WHERE p.run_id = ?1 OR r.batched_into = ?1`,
        runId,
      )
      .toArray();
    return this.movePendingReplies(rows, () => replyText, Date.now());
  }

  flushPendingChannelReply(runId: string, replyText: string): void {
    const enqueued = this.flushPendingChannelReplyInTx(runId, replyText);
    if (enqueued > 0) {
      this.host.waitUntil(this.host.scheduleNextAlarm());
    }
  }

  hasReconcilablePendingChannelReplies(): boolean {
    if (this.host.isDeleting() || !this.host.sqlReady()) return false;
    return this.host.sql().exec(`SELECT 1 ${reconcilableReplies} LIMIT 1`).toArray().length > 0;
  }

  /**
   * Moves any `pending_channel_replies` whose run (or `batched_into` primary run) is already
   * terminal into `app_webhook_deliveries`, so a DO crash between terminal run commit and
   * `onRunSettled` can never strand a completed channel reply.
   */
  reconcilePendingChannelReplies(scheduleAlarm = true, now = Date.now()): number {
    if (this.host.isDeleting() || !this.host.sqlReady()) return 0;
    const sql = this.host.sql();
    const rows = sql
      .exec<PendingChannelReply & {
        status: string | null;
        text: string | null;
        primary_status: string | null;
        primary_text: string | null;
      }>(
        `SELECT p.run_id, p.message_json, r.status, r.text,
                pr.status AS primary_status, pr.text AS primary_text
         ${reconcilableReplies}`,
      )
      .toArray();
    if (rows.length === 0) return 0;

    let enqueued = 0;
    this.host.reconcileTransaction(() => {
      enqueued = this.movePendingReplies(rows, (row) =>
        (isTerminalRunStatus(row.status) ? row.text : row.primary_text) ?? "", now);
    });
    if (enqueued > 0 && scheduleAlarm) {
      this.host.waitUntil(this.host.scheduleNextAlarm());
    }
    return enqueued;
  }

  async watchRunForChannel(runId: string, watcher: { channelId: string; tenantId: string }): Promise<{ status: string }> {
    this.host.ensureSql();
    this.addWatch(runId, watcher, this.host.requireConfig().tenantId, Date.now());
    const record = this.host.materializeRunRecordOrNull(runId);
    if (!record) return { status: "unknown" };
    if (isTerminalRunStatus(record.status)) {
      this.queueChannelRunEvent(runId, `run_${record.status}`, { text: record.text, error: record.error });
    } else if (record.status === "input_required") {
      const input = record.inputs.find(entry => entry.status === "pending");
      if (input) {
        this.queueChannelRunEvent(runId, "input_required", { inputId: input.id, kind: input.kind, prompt: input.prompt as Record<string, unknown> });
      }
    }
    return { status: record.status };
  }

  /** A run a streaming channel watches needs its text as it is written, like a connected event subscriber. */
  activeRunStreamsToChannel(runId: string | null): boolean {
    if (!this.mayHaveChannelWatches || !runId || !this.host.sqlReady()) return false;
    return this.host.sql()
      .exec("SELECT 1 FROM channel_run_watches WHERE run_id = ?1 AND stream = 1 LIMIT 1", runId)
      .toArray().length > 0;
  }

  private channelWatchesFor(runId: string): Array<{ run_id: string; channel_id: string; tenant_id: string }> {
    if (!this.mayHaveChannelWatches || !this.host.sqlReady()) return [];
    const rows = this.host.sql()
      .exec<{ run_id: string; channel_id: string; tenant_id: string }>(
        `SELECT w.run_id, w.channel_id, w.tenant_id FROM channel_run_watches w
         LEFT JOIN runs r ON r.id = w.run_id
         WHERE w.run_id = ?1 OR r.batched_into = ?1`,
        runId,
      ).toArray();
    if (rows.length === 0) {
      this.mayHaveChannelWatches = this.host.sql().exec("SELECT 1 FROM channel_run_watches LIMIT 1").toArray().length > 0;
    }
    return rows;
  }

  /** A watched run paused or ended: one durable `channel_event` per watcher. */
  queueChannelRunEvent(runId: string, type: string, data: Record<string, unknown>): void {
    if (this.host.isDeleting()) return;
    const watches = this.channelWatchesFor(runId);
    if (watches.length === 0) return;
    const cfg = this.host.readConfigOrNull();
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
      insertOutboundDelivery(
        this.host.sql(), { kind: "channel_event", tenantId: watch.tenant_id, event }, now, randomId("out", 16),
      );
      if (terminal) this.host.sql().exec("DELETE FROM channel_run_watches WHERE run_id = ?1", watch.run_id);
    }
    if (terminal) this.channelProgress.delete(runId);
    this.host.waitUntil(this.host.scheduleNextAlarm());
  }

  /** Streaming text and tool status for watched runs: coalesced in memory, pushed at most about once a second. */
  noteChannelProgress(runId: string, type: string, data: Record<string, unknown>): void {
    if (type !== "text_delta" && type !== "tool_call_start") return;
    if (!this.mayHaveChannelWatches) return;
    let state = this.channelProgress.get(runId);
    if (!state) {
      if (this.channelWatchesFor(runId).length === 0) return;
      state = { text: "", lastPush: 0, timer: false };
      this.channelProgress.set(runId, state);
    }
    if (type === "text_delta" && typeof data.delta === "string") state.text += data.delta;
    if (type === "tool_call_start" && typeof data.name === "string") state.status = `is using ${data.name}…`;
    if (state.timer) return;
    const wait = Math.max(0, state.lastPush + CHANNEL_PROGRESS_INTERVAL_MS - Date.now());
    state.timer = true;
    const push = async () => {
      const current = this.channelProgress.get(runId);
      if (!current) return;
      current.timer = false;
      current.lastPush = Date.now();
      const status = current.status;
      current.status = undefined;
      for (const watch of this.channelWatchesFor(runId)) {
        await getChannelStub(this.host.env, watch.channel_id)
          .onRunProgress({ runId: watch.run_id, text: current.text, ...(status && !current.text ? { status } : {}) })
          .catch(() => {});
      }
    };
    this.host.waitUntil(new Promise<void>(resolve => setTimeout(() => { void push().finally(resolve); }, wait)));
  }
}

/** Non-required outbox deliveries (run-terminal webhooks, channel replies) are dropped after this many attempts (~25 min). */
const APP_WEBHOOK_MAX_ATTEMPTS = 12;

function makeAgentOutbox(env: Env, sql: () => SqlStorage, readConfig: () => AgentConfig | null) {
  type Billing = Parameters<typeof reconcileUnsettledRuns>[1];

  const reconcileAndDeliver = Effect.fn("AgentOutbox.reconcileAndDeliver")(function*(
    billing: Billing, now: number, stopping: () => boolean,
  ) {
    yield* Effect.promise(() => reconcileUnsettledRuns(sql(), billing, now));
    yield* Effect.promise(() => deliverDueSettlements(env, sql(), now, stopping));
  });

  const flushSettlements = Effect.fn("AgentOutbox.flushSettlements")(function*(billing: Billing | null) {
    if (billing) {
      while (hasUnreconciledRuns(sql())) {
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.promise(() => reconcileUnsettledRuns(sql(), billing, now));
      }
    }
    const now = yield* Clock.currentTimeMillis;
    const { remaining } = yield* Effect.promise(() => flushAllSettlements(env, sql(), now));
    if (remaining > 0) {
      return yield* new ServiceUnavailableError({
        code: "settlement_pending",
        message: `${remaining} usage charge(s) of this agent could not be delivered yet; the deletion retries until they are`,
      });
    }
  });

  const deliverAppWebhooks = Effect.fn("AgentOutbox.deliverAppWebhooks")(function*(now: number, stopping: () => boolean) {
    const deliveries = sql()
      .exec<{ id: string; message_json: string; attempts: number; required: number }>(
        "SELECT id, message_json, attempts, required FROM app_webhook_deliveries WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10",
        now,
      )
      .toArray();
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const deliver = Effect.fn("AgentOutbox.deliverAppWebhook")(function*({ id, message_json, attempts, required }: typeof deliveries[number]) {
      const result = yield* Effect.result(sendOutbox(async () => {
        const message = JSON.parse(message_json) as QueueMessagePayload;
        if (message.kind === "channel_reply") {
          await deliverChannelReplyMessage(env, message);
        } else if (message.kind === "channel_event") {
          await getChannelStub(env, message.event.channelId).onRunEvent(message.event);
        } else {
          await deliverWebhookMessage(env, message, required === 1, attempts + 1);
        }
        if (!stopping()) {
          sql().exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
        }
      }));
      if (result._tag === "Failure") {
        const error = result.failure;
        if (stopping()) return;
        const delivery = { id, attempt: attempts + 1, code: extractApiError(error)?.code };
        // required: 1 retries any non-2xx without a cap; 2 (server_errors) retries 5xx/429/transport without a cap
        // (its other 4xx were final in deliverWebhookMessage); 0 retries 5xx/429/transport up to the cap.
        if (required === 0 && attempts + 1 >= APP_WEBHOOK_MAX_ATTEMPTS) {
          console.error({ message: "Outbound delivery dropped after retries", ...delivery });
          const cfg = readConfig();
          recordCriticalSignal(env.ANALYTICS, "outbound_delivery_dropped", { tenantId: cfg?.tenantId ?? "", agentId: cfg?.id ?? "", detail: `app delivery ${id} after ${delivery.attempt} attempts${delivery.code ? `: ${delivery.code}` : ""}` });
          sql().exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
          return;
        }
        if (attempts === 2) {
          console.error({ message: "App turn webhook delivery delayed", ...delivery });
        } else {
          console.warn({ message: "App turn webhook delivery retry", ...delivery });
        }
        const backoffDelay = 1_000 * 2 ** Math.min(attempts, 8);
        const retryAfterMs =
          error instanceof WebhookRetryableError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : undefined;
        const delay = retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay;
        sql().exec(
          "UPDATE app_webhook_deliveries SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?",
          (yield* Clock.currentTimeMillis) + delay,
          id,
        );
      }
    });
    yield* Effect.promise(() => Promise.all(deliveries.map((row) => run(deliver(row)))));
  });

  return { reconcileAndDeliver, flushSettlements, deliverAppWebhooks };
}

export class AgentOutbox extends Context.Service<AgentOutbox, ReturnType<typeof makeAgentOutbox>>()("camelrun/AgentOutbox") {
  static layer(...args: Parameters<typeof makeAgentOutbox>): Layer.Layer<AgentOutbox> {
    return Layer.succeed(AgentOutbox, makeAgentOutbox(...args));
  }
}
