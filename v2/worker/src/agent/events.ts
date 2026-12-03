import type { AgentEventRecord } from "../types.ts";

/** Durable events kept per agent (the SSE replay window), trimmed every EVENTS_TRIM_EVERY inserts. */
const EVENTS_RETAINED = 200;
const EVENTS_TRIM_EVERY = 32;
const RUN_LIFECYCLE_EVENTS = new Set([
  "run_queued", "run_started", "run_resumed", "input_required",
  "run_completed", "run_failed", "run_cancelled",
]);

export interface EventPageOptions {
  after?: number | "latest";
  runId?: string | null;
}

interface EventHost {
  sql(): SqlStorage;
  dispatch(record: AgentEventRecord): void;
  queueRunReport(runId: string, seq: number, type: string, at: number, error: unknown): void;
  onDurableEvent(record: AgentEventRecord): void;
  noteChannelProgress(runId: string, type: string, data: Record<string, unknown>): void;
  logRunLifecycle(runId: string, type: string, code?: string): void;
}

export class AgentEvents {
  private lastEventSeq = 0;
  private eventSeqReservedUntil = 0;
  private eventSeqLoaded = false;
  private ephemeralEvents: AgentEventRecord[] = [];
  private readonly lastRunActivityAt = new Map<string, number>();

  private readonly host: EventHost;

  constructor(host: EventHost) {
    this.host = host;
  }

  lastActivityAt(runId: string): number {
    return this.lastRunActivityAt.get(runId) ?? 0;
  }

  reset(): void {
    this.lastEventSeq = 0;
    this.eventSeqReservedUntil = 0;
    this.eventSeqLoaded = false;
    this.ephemeralEvents = [];
    this.lastRunActivityAt.clear();
  }

  cursor(): number {
    const sqlCursor = this.host.sql().exec<{ seq: number }>("SELECT coalesce(max(seq), 0) AS seq FROM events").one().seq;
    const ephemeralCursor = this.ephemeralEvents.length > 0 ? this.ephemeralEvents[this.ephemeralEvents.length - 1]!.seq : 0;
    return Math.max(sqlCursor, ephemeralCursor);
  }

  private nextEventSeq(): number {
    const sql = this.host.sql();
    if (!this.eventSeqLoaded) {
        const row = sql
        .exec<{ seq: number }>("SELECT coalesce(max(seq), 0) AS seq FROM events")
        .one();
      const reserved = sql.exec<{ v: string }>(
        "SELECT v FROM runtime_kv WHERE k = 'event_seq_reserved_until'",
      ).toArray()[0];
      this.lastEventSeq = Math.max(row.seq, Number(reserved?.v ?? 0));
      this.eventSeqLoaded = true;
    }
    if (this.lastEventSeq >= this.eventSeqReservedUntil) {
      // A recycled isolate must advance past even the ephemeral events sent before the reset.
      this.eventSeqReservedUntil = this.lastEventSeq + 128;
      sql.exec(
        "INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('event_seq_reserved_until', ?1)",
        String(this.eventSeqReservedUntil),
      );
    }
    this.lastEventSeq += 1;
    return this.lastEventSeq;
  }

  broadcastEphemeralEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord {
    const now = Date.now();
    const seq = this.nextEventSeq();
    const record: AgentEventRecord = {
      seq,
      runId,
      type,
      data,
      createdAt: now,
    };
    this.ephemeralEvents.push(record);
    if (this.ephemeralEvents.length > 512) {
      this.ephemeralEvents.splice(0, this.ephemeralEvents.length - 512);
    }
    if (runId) {
      this.lastRunActivityAt.set(runId, now);
      if (this.lastRunActivityAt.size > 64) {
        const oldest = this.lastRunActivityAt.keys().next().value;
        if (oldest !== undefined) this.lastRunActivityAt.delete(oldest);
      }
      if (RUN_LIFECYCLE_EVENTS.has(type)) {
        const code = (data.error as { code?: unknown } | undefined)?.code ?? data.code;
        this.host.logRunLifecycle(runId, type, typeof code === "string" ? code : undefined);
      }
    }
    this.host.dispatch(record);
    if (runId) this.host.noteChannelProgress(runId, type, data);
    return record;
  }

  recordAndBroadcastEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord {
    const now = Date.now();
    const seq = this.nextEventSeq();
    const dataJson = JSON.stringify(data);
    this.host.sql().exec(
      `INSERT INTO events (seq, run_id, type, data_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`,
      seq,
      runId,
      type,
      dataJson,
      now,
    );
    if (runId) this.host.queueRunReport(runId, seq, type, now, data.error);
    // Trim the ring every EVENTS_TRIM_EVERY inserts, not on each: the subquery reads the newest
    // 200 rows, and the retention window only has to hold within a few dozen rows of 200.
    if (seq % EVENTS_TRIM_EVERY === 0) {
      this.host.sql().exec(
        `DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ${EVENTS_RETAINED})`,
      );
    }
    const record: AgentEventRecord = {
      seq,
      runId,
      type,
      data,
      createdAt: now,
    };
    if (runId) {
      this.lastRunActivityAt.set(runId, now);
    }
    if (runId && RUN_LIFECYCLE_EVENTS.has(type)) {
      const code = (data.error as { code?: unknown } | undefined)?.code ?? data.code;
      this.host.logRunLifecycle(runId, type, typeof code === "string" ? code : undefined);
    }

    this.host.dispatch(record);
    this.host.onDurableEvent(record);
    return record;
  }

  getEvents(opts?: EventPageOptions): { events: AgentEventRecord[]; nextAfter: number } {
    if (opts?.after === "latest") {
      const row = opts.runId
        ? this.host.sql()
            .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events WHERE run_id = ?1", opts.runId)
            .one()
        : this.host.sql().exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events").one();
      let ephemeralMax = 0;
      for (let i = this.ephemeralEvents.length - 1; i >= 0; i--) {
        const ev = this.ephemeralEvents[i]!;
        if (!opts.runId || ev.runId === opts.runId) {
          ephemeralMax = ev.seq;
          break;
        }
      }
      return { events: [], nextAfter: Math.max(row.seq ?? 0, ephemeralMax) };
    }
    const after = Math.max(0, Number(opts?.after ?? 0));
    const events = this.fetchStoredEvents(after, opts?.runId ?? null);
    const nextAfter = events.length > 0 ? events[events.length - 1]!.seq : after;
    return { events, nextAfter };
  }

  private fetchStoredEvents(afterSeq: number, runIdFilter: string | null): AgentEventRecord[] {
    const rows = runIdFilter
      ? this.host.sql()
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
      : this.host.sql()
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

    const ephemeral = this.ephemeralEvents.filter(
      (ev) => ev.seq > afterSeq && (!runIdFilter || ev.runId === runIdFilter),
    );
    if (ephemeral.length === 0) return durable;
    const merged = [...durable, ...ephemeral].sort((a, b) => a.seq - b.seq);
    return merged.slice(0, 500);
  }
}
