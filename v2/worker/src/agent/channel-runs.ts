import { getChannelStub } from "../channels/stub.ts";
import type { ChannelRunEvent } from "../channels/types.ts";
import { randomId } from "../crypto.ts";
import { ApiError, type AgentConfig, type Env, type QueueMessagePayload, type RunRecord } from "../types.ts";

/** How often a channel turn's streaming text is pushed to its ChannelDO. */
const CHANNEL_PROGRESS_INTERVAL_MS = 900;

export type ChannelReplyTemplate = Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText">;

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

  noteNewWatch(): void {
    this.mayHaveChannelWatches = true;
  }

  async registerChannelReplyOnRunComplete(
    runId: string,
    template: ChannelReplyTemplate,
  ): Promise<{ queued: boolean }> {
    this.host.ensureSql();
    const existing = this.host.materializeRunRecordOrNull(runId);
    if (
      existing &&
      (existing.status === "completed" || existing.status === "failed" || existing.status === "cancelled")
    ) {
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

  flushPendingChannelReplyInTx(runId: string, replyText: string): number {
    if (this.host.isDeleting() || !this.host.sqlReady()) return 0;
    const sql = this.host.sql();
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

  flushPendingChannelReply(runId: string, replyText: string): void {
    const enqueued = this.flushPendingChannelReplyInTx(runId, replyText);
    if (enqueued > 0) {
      this.host.waitUntil(this.host.scheduleNextAlarm());
    }
  }

  hasReconcilablePendingChannelReplies(): boolean {
    if (this.host.isDeleting() || !this.host.sqlReady()) return false;
    return (
      this.host.sql()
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
  reconcilePendingChannelReplies(scheduleAlarm = true, now = Date.now()): number {
    if (this.host.isDeleting() || !this.host.sqlReady()) return 0;
    const sql = this.host.sql();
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
    this.host.reconcileTransaction(moveRows);
    if (enqueued > 0 && scheduleAlarm) {
      this.host.waitUntil(this.host.scheduleNextAlarm());
    }
    return enqueued;
  }

  async watchRunForChannel(runId: string, watcher: { channelId: string; tenantId: string }): Promise<{ status: string }> {
    this.host.ensureSql();
    const cfg = this.host.requireConfig();
    if (watcher.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
    this.mayHaveChannelWatches = true;
    this.host.sql().exec(
      `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(run_id) DO NOTHING`,
      runId, watcher.channelId, watcher.tenantId, Date.now(),
    );
    const record = this.host.materializeRunRecordOrNull(runId);
    if (!record) return { status: "unknown" };
    if (record.status === "completed" || record.status === "failed" || record.status === "cancelled") {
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
      this.host.sql().exec(
        "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
        randomId("out", 16), JSON.stringify({ kind: "channel_event", tenantId: watch.tenant_id, event } satisfies QueueMessagePayload), now,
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
