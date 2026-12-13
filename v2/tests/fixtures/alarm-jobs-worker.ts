import { DurableObject } from "cloudflare:workers";
import app, { AgentDO as RuntimeAgentDO } from "../../worker/src/index.ts";
export { TenantDO, VoiceCallDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
import { AlarmJobs, takeLegacyAgentsJobs, type AlarmJob, type AlarmJobOutcome } from "../../worker/src/lib/alarm-jobs.ts";
import { PI_ACTIVE_JOB, PiHarnessHost } from "../../worker/src/pi/harness-host.ts";
import type { Env } from "../../worker/src/types.ts";

/**
 * A bare object over camelRun's alarm scheduler, driven over RPC. Its clock is real time plus an
 * offset the test moves, so due jobs can be run without waiting; `alarm()` runs due jobs for real.
 */
export class JobsDO extends DurableObject<Env> {
  private offset = 0;
  private readonly jobs: AlarmJobs;
  private readonly ran: Array<{ id: string; fn: string; at: number }> = [];
  private readonly reported: Array<{ kind: "drop" | "failing"; id: string; failures: number }> = [];
  private readonly behaviour = new Map<string, "throw" | "repush" | "keep" | "hang">();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.jobs = new AlarmJobs(ctx.storage, { now: () => Date.now() + this.offset, onError: () => {},
      onDrop: (job, failures) => { this.reported.push({ kind: "drop", id: job.id, failures }); },
      onRepeatedFailure: (job, failures) => { this.reported.push({ kind: "failing", id: job.id, failures }); },
      // Jobs named `counted:*` have their attempts counted before they run (AgentDO: dream, idle compaction).
      countAttemptsBeforeRun: (job) => job.id.startsWith("counted:"),
    });
    // A fresh isolate re-arms from the table, as AgentDO does on its first SQL use.
    ctx.blockConcurrencyWhile(() => this.jobs.start());
  }

  private dispatch = async (job: AlarmJob): Promise<AlarmJobOutcome> => {
    this.ran.push({ id: job.id, fn: job.fn, at: Date.now() + this.offset });
    const mode = this.behaviour.get(job.id);
    if (mode === "throw") throw new Error(`job ${job.id} failed`);
    if (mode === "repush") await this.jobs.push({ ...job, time: Date.now() + this.offset + 3_600_000 });
    if (mode === "keep") return "keep";
    if (mode === "hang") await new Promise(() => {}); // never returns, like a wait the platform ends after 15 min
  };

  override async alarm(): Promise<void> {
    this.jobs.noteAlarmFired();
    await this.jobs.runDue(this.dispatch);
  }

  async push(job: AlarmJob): Promise<boolean> {
    const changed = this.jobs.pushSync(job);
    await this.jobs.rearm();
    return changed;
  }
  async cancel(id: string): Promise<boolean> { return this.jobs.cancel(id); }
  setBehaviour(id: string, mode: "throw" | "repush" | "keep" | "hang"): void { this.behaviour.set(id, mode); }
  /**
   * Run due jobs and end the isolate while they run, as the platform ends an alarm invocation at its wall-time limit.
   * Behaviours live in memory, so a hanging job is named here and hangs in the new isolate too.
   */
  async runDueAndKill(hangingId: string): Promise<void> {
    this.behaviour.set(hangingId, "hang");
    void this.jobs.runDue(this.dispatch);
    await new Promise((resolve) => setTimeout(resolve, 50));
    this.ctx.abort("alarm invocation ended at its wall-time limit");
  }
  advance(ms: number): void { this.offset += ms; }
  async runDue(): Promise<string[]> { return this.jobs.runDue(this.dispatch); }
  ranJobs() { return this.ran; }
  reports() { return this.reported; }

  /** A pi open whose harness factory hangs: it must fail with a clear error, and the next call must retry. */
  async openProbe() {
    let calls = 0;
    const host = new PiHarnessHost({
      ctx: this.ctx,
      jobs: this.jobs,
      openTimeoutMs: 300,
      open: () => {
        calls += 1;
        return new Promise(() => {}); // never resolves
      },
    });
    const first = await host.pi().then(() => "opened", (error: Error) => error.message);
    const second = await host.pi().then(() => "opened", (error: Error) => error.message);
    return { first, second, calls };
  }
  async state() {
    return {
      alarm: await this.ctx.storage.getAlarm(),
      now: Date.now() + this.offset,
      rows: this.ctx.storage.sql
        .exec<{ id: string; fn: string; time: number; interval_ms: number | null; errors: number; retry: string | null }>(
          "SELECT id, fn, time, interval_ms, errors, retry FROM camelrun_alarm_jobs ORDER BY time, id",
        )
        .toArray(),
      dueAt: Object.fromEntries(this.jobs.list().map((job) => [job.id, this.jobs.dueAt(job.id)])),
    };
  }
  /** Lose the platform alarm, as if it never got set. */
  async dropAlarm(): Promise<void> { await this.ctx.storage.deleteAlarm(); }
  crash(): void { this.ctx.abort("test crash"); }

  seedLegacy(rows: Array<{ id: string; capability: string; fn: string; time: number; payload?: unknown }>): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS cf_agents_jobs (
      id TEXT PRIMARY KEY NOT NULL, capability TEXT NOT NULL, fn TEXT NOT NULL, time INTEGER NOT NULL,
      payload TEXT, retry_options TEXT, singleflight INTEGER NOT NULL DEFAULT 0, hung_timeout_seconds INTEGER,
      exclusive INTEGER NOT NULL DEFAULT 0, recovery_loop INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
      execution_started_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch())) WITHOUT ROWID`);
    for (const row of rows) {
      sql.exec(
        "INSERT INTO cf_agents_jobs (id, capability, fn, time, payload) VALUES (?, ?, ?, ?, ?)",
        row.id, row.capability, row.fn, row.time, row.payload === undefined ? null : JSON.stringify(row.payload),
      );
    }
  }
  takeLegacy() {
    const taken = takeLegacyAgentsJobs(this.ctx.storage.sql);
    const left = this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM cf_agents_jobs").one().n;
    return { taken: taken ?? null, left };
  }
}

/** AgentDO with handles on its scheduler for the wake tests. */
export class AgentDO extends RuntimeAgentDO {
  private alarms = 0;

  override async alarm(): Promise<void> {
    await super.alarm();
    this.alarms += 1;
  }

  private sqlUp(): void {
    (this as unknown as { ensureSql(): void }).ensureSql();
  }

  /** Read without the runtime's first-use work (no schema, no migration, no pi). */
  rawState(runId: string | null) {
    const sql = this.ctx.storage.sql;
    const has = (name: string) =>
      sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
    return {
      alarms: this.alarms,
      lastIdleCompactedSeq: has("runtime_kv")
        ? Number(sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'last_idle_compacted_seq'").toArray()[0]?.v ?? 0)
        : 0,
      jobs: has("camelrun_alarm_jobs")
        ? sql.exec<{ id: string; fn: string; time: number; interval_ms: number | null }>(
            "SELECT id, fn, time, interval_ms FROM camelrun_alarm_jobs ORDER BY id",
          ).toArray()
        : [],
      legacyTable: has("cf_agents_jobs"),
      legacyRows: has("cf_agents_jobs")
        ? sql.exec<{ id: string }>("SELECT id FROM cf_agents_jobs ORDER BY id").toArray().map((r) => r.id)
        : [],
      migrated: has("runtime_kv")
        ? sql.exec("SELECT 1 FROM runtime_kv WHERE k = 'alarm_jobs_from_cf_agents'").toArray().length > 0
        : false,
      run: runId === null
        ? null
        : sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = ?", runId).toArray()[0]?.status ?? null,
    };
  }

  async alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /**
   * pi's recovery tick as the alarm sees it, read in one call with the armed alarm. Once `pi:active` has
   * ticked, its next time lives in the scheduler's memory and its row keeps the first boundary, so the row
   * alone cannot say when the next tick is due.
   */
  async recoveryTick(): Promise<{ dueAt: number | null; alarm: number | null }> {
    const jobs = (this as unknown as { alarmJobs: AlarmJobs }).alarmJobs;
    return { dueAt: jobs.dueAt(PI_ACTIVE_JOB) ?? null, alarm: await this.ctx.storage.getAlarm() };
  }

  /** Leave a superseding message pending as if a previous queue drain were still in flight. */
  holdSupersede(): void {
    (this as unknown as { queueDrain: Promise<void> }).queueDrain = Promise.resolve();
    this.ctx.storage.sql.exec("UPDATE runs SET supersedes_inputs = 1 WHERE status = 'queued'");
  }

  seedParkedWaits(until: number): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO parked_waits (task_id, run_id, kind, until_at) VALUES (1, 'old', 'signal', 1), (2, 'next', 'signal', ?1)",
      until,
    );
  }

  /** Run the alarm handler now, as the platform would. */
  async fireAlarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }

  /**
   * Turn this object back into one the previous release left: its jobs in the agents package's
   * `cf_agents_jobs`, none in camelRun's table, no migration marker.
   */
  seedLegacyJobs(rows: Array<{ id: string; capability: string; fn: string; time: number; payload?: unknown }>): void {
    this.sqlUp();
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM camelrun_alarm_jobs");
    sql.exec("DELETE FROM runtime_kv WHERE k = 'alarm_jobs_from_cf_agents'");
    sql.exec(`CREATE TABLE IF NOT EXISTS cf_agents_jobs (
      id TEXT PRIMARY KEY NOT NULL, capability TEXT NOT NULL, fn TEXT NOT NULL, time INTEGER NOT NULL,
      payload TEXT, retry_options TEXT, singleflight INTEGER NOT NULL DEFAULT 0, hung_timeout_seconds INTEGER,
      exclusive INTEGER NOT NULL DEFAULT 0, recovery_loop INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
      execution_started_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch())) WITHOUT ROWID`);
    for (const row of rows) {
      sql.exec(
        "INSERT INTO cf_agents_jobs (id, capability, fn, time, payload) VALUES (?, ?, ?, ?, ?)",
        row.id, row.capability, row.fn, row.time, row.payload === undefined ? null : JSON.stringify(row.payload),
      );
    }
  }

  /** The scheduler's rows and the jobs this isolate is still running (a job that never returns stays in there). */
  jobsInFlight(): { running: string[]; rows: Array<{ id: string; errors: number }> } {
    const jobs = (this as unknown as { alarmJobs: { running: Set<string> } }).alarmJobs;
    return {
      running: [...jobs.running],
      rows: this.ctx.storage.sql.exec<{ id: string; errors: number }>("SELECT id, errors FROM camelrun_alarm_jobs ORDER BY id").toArray(),
    };
  }

  /** Push a job into the agent's scheduler as its own code would (without re-arming: `fire` runs it). */
  pushJob(job: AlarmJob): void {
    this.sqlUp();
    (this as unknown as { alarmJobs: AlarmJobs }).alarmJobs.pushSync(job);
  }

  /** What the run queue looks like in this isolate and in the tables (the supersede-wedge tests). */
  queueState() {
    this.sqlUp();
    const self = this as unknown as { activeRunId: string | null; queueDrain: Promise<void> | null; piEngine?: { activeTracker?: { runId: string } | null } };
    return {
      activeRunId: self.activeRunId,
      draining: self.queueDrain !== null,
      tracker: self.piEngine?.activeTracker?.runId ?? null,
      runs: this.ctx.storage.sql
        .exec<{ id: string; status: string; error: string | null }>(
          "SELECT id, status, json_extract(error_json, '$.code') AS error FROM runs ORDER BY started_at, rowid",
        )
        .toArray(),
    };
  }

  /**
   * Start an idle compaction and leave it running, as the alarm job did before it learned to skip a parked run
   * (#1707): its compaction task waits in pi behind the parked run.
   */
  startIdleCompaction(): void {
    this.sqlUp();
    const self = this as unknown as { readConfigOrNull(): import("../../worker/src/types.ts").AgentConfig | null; ensurePiEngine(): { runIdleCompaction(cfg: unknown, at: number): Promise<boolean> } };
    const cfg = self.readConfigOrNull();
    if (!cfg) throw new Error("no agent config");
    void self.ensurePiEngine().runIdleCompaction(cfg, Date.now() - 60_000).catch(() => {});
  }

  /** Make the queued runs look like rows from before `supersedes_inputs` (NULL), as wedged agents' rows are. */
  legacyQueued(): void {
    this.sqlUp();
    this.ctx.storage.sql.exec("UPDATE runs SET supersedes_inputs = NULL WHERE status = 'queued'");
  }

  /** The periodic backstop, run as if `aheadMs` had passed. Returns the run it failed. */
  async unstick(aheadMs: number): Promise<string | null> {
    this.sqlUp();
    const { unstickRunQueue } = await import("../../worker/src/agent/runs.ts");
    return unstickRunQueue(this as never, Date.now() + aheadMs);
  }

  /** Touch SQL as any request does (schema, migration, re-arm). */
  touch(): void {
    this.sqlUp();
  }

  /**
   * Make the pi recovery job due now and the alarm fire shortly, then kill the isolate: what a crash
   * looks like once the job's minute boundary has passed.
   */
  async crashWithRecoveryDue(): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE camelrun_alarm_jobs SET time = ? WHERE id = 'pi:active'", Date.now() - 1);
    await this.ctx.storage.setAlarm(Date.now() + 200);
    await this.ctx.storage.sync();
    this.ctx.abort("test crash mid-run");
  }

  crash(): void {
    this.ctx.abort("test crash");
  }

  /** Kill the isolate with only the platform alarm due soon (the recovery job not yet due). */
  async crashWithAlarmSoon(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 200);
    await this.ctx.storage.sync();
    this.ctx.abort("test crash mid-run");
  }

  async piWake() {
    const engine = (this as unknown as { ensurePiEngine(): { harness: { pi(): Promise<import("@earendil-works/pi-durable").Harness> } } }).ensurePiEngine();
    const pi = await engine.harness.pi();
    const inspection = await pi.inspect((await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT);
    return { wake: pi.wake(), tasks: inspection.tasks.map((t) => ({ id: t.record.id, kind: t.record.kind, state: t.state })) };
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const jobs = /^\/test-jobs\/([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (jobs) {
      const stub = (env as unknown as { JOBS_DO: DurableObjectNamespace<JobsDO> }).JOBS_DO.getByName(jobs[1]!);
      const { args = [] } = (request.method === "POST" ? await request.json() : {}) as { args?: unknown[] };
      try {
        const result = await (stub as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[jobs[2]!]!(...args);
        return Response.json(result ?? null);
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
      }
    }
    const match = /^\/test-wake\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) return app.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
    const body = request.method === "POST" ? await request.json() : undefined;
    const crashing = async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch {
        return new Response(null, { status: 204 });
      }
      return new Response("did not crash", { status: 500 });
    };
    switch (match[2]) {
      case "state":
        return Response.json(await stub.rawState(url.searchParams.get("runId")));
      case "pi-wake":
        return Response.json(await stub.piWake());
      case "alarm-at":
        return Response.json(await stub.alarmAt());
      case "recovery-tick":
        return Response.json(await stub.recoveryTick());
      case "fire":
        await stub.fireAlarm();
        return new Response(null, { status: 204 });
      case "hold-supersede":
        await stub.holdSupersede();
        return new Response(null, { status: 204 });
      case "seed-waits":
        await stub.seedParkedWaits(body as number);
        return new Response(null, { status: 204 });
      case "seed-legacy":
        await stub.seedLegacyJobs(body as Parameters<AgentDO["seedLegacyJobs"]>[0]);
        return new Response(null, { status: 204 });
      case "jobs-in-flight":
        return Response.json(await stub.jobsInFlight());
      case "push-job":
        await stub.pushJob(body as AlarmJob);
        return new Response(null, { status: 204 });
      case "queue-state":
        return Response.json(await stub.queueState());
      case "start-idle-compaction":
        await stub.startIdleCompaction();
        await new Promise((resolve) => setTimeout(resolve, 200));
        return new Response(null, { status: 204 });
      case "legacy-queued":
        await stub.legacyQueued();
        return new Response(null, { status: 204 });
      case "unstick":
        return Response.json(await stub.unstick(Number(url.searchParams.get("aheadMs") ?? "0")));
      case "touch":
        await stub.touch();
        return new Response(null, { status: 204 });
      case "crash":
        return crashing(() => stub.crash() as unknown as Promise<void>);
      case "crash-alarm-soon":
        return crashing(() => stub.crashWithAlarmSoon());
      case "crash-recovery-due":
        return crashing(() => stub.crashWithRecoveryDue());
      default:
        return new Response(null, { status: 404 });
    }
  },
};
