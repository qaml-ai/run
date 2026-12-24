import base, { AgentDO as BaseAgentDO } from "./alarm-jobs-worker.ts";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AlarmJobs } from "../../worker/src/lib/alarm-jobs.ts";
import { PiHarnessHost } from "../../worker/src/pi/harness-host.ts";
import type { Env } from "../../worker/src/types.ts";
export * from "./alarm-jobs-worker.ts";

// A clock the tests can move: pi reads `Date.now` through `api.now()`, and the alarm scheduler captures it at
// construction, so patching it before any object is built moves both.
let clockOffset = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockOffset;

// What the agent-time segment marker was the moment each run_resumed event was recorded (after the reopen's UPDATE).
const resumedSegs = new Map<string, number | null>();
const proto = BaseAgentDO.prototype as unknown as {
  recordAndBroadcastEvent: (this: { ctx: DurableObjectState }, runId: string, type: string, ...rest: unknown[]) => unknown;
};
const originalRecord = proto.recordAndBroadcastEvent;
proto.recordAndBroadcastEvent = function (runId, type, ...rest) {
  if (type === "run_resumed") {
    const row = this.ctx.storage.sql
      .exec<{ s: number | null }>("SELECT agent_seg_started_at AS s FROM runs WHERE id = ?", runId)
      .toArray()[0];
    resumedSegs.set(runId, row?.s ?? null);
  }
  return originalRecord.call(this, runId, type, ...rest);
};

export class AgentDO extends BaseAgentDO {
  advanceClock(ms: number): void { clockOffset += ms; }

  private piHost() {
    return (this as unknown as { ensurePiEngine(): { harness: PiHarnessHost } }).ensurePiEngine().harness;
  }

  async loseSubmitReceipt() {
    const storage = await this.piHost().storage();
    const commit = storage.commit.bind(storage);
    storage.commit = async (batches, receive, context) => {
      if (batches.some(batch => batch.some(w => w.type === "submission" && w.value.status === "placed"))) {
        await commit(batches, () => {}, context);
        throw new Error("lost receipt token=hide-me");
      }
      return commit(batches, receive, context);
    };
  }

  async queueFollowUp(failed: boolean, promptPending = false) {
    const id = failed ? "run_stale_followup" : "run_live_followup";
    const prompt = failed ? "obsolete follow-up" : "valid follow-up";
    await this.piHost().submit(prompt, { operationId: id });
    this.ctx.storage.sql.exec(
      "INSERT INTO runs (id, status, prompt, started_at, ended_at, prompt_pending) VALUES (?, ?, ?, ?, ?, ?)",
      id, failed ? "failed" : "running", prompt, Date.now(), failed ? Date.now() : null, Number(promptPending),
    );
  }

  async failPredecessor(runId: string) {
    this.ctx.storage.sql.exec("UPDATE runs SET status = 'failed', ended_at = ? WHERE id = ?", Date.now(), runId);
    await this.ctx.storage.sync();
  }

  async recoverFollowUp() {
    const pi = await this.piHost().pi();
    await pi.waitForIdle(BG);
    return this.ctx.storage.sql.exec("SELECT status FROM pi_submissions WHERE request_id = 'run_live_followup'").one().status;
  }

  /** Trigger a real Session failure inside the last await of doOpen. */
  async failDuringOpen(timeout = false) {
    const jobs = new AlarmJobs(this.ctx.storage);
    let opens = 0;
    let failRead: (() => Promise<unknown>) | undefined;
    const host = new PiHarnessHost({
      ctx: this.ctx, jobs,
      openTimeoutMs: timeout ? 500 : undefined,
      beforeResume: async (pi) => {
        if (timeout && opens === 1) await pi.closed;
      },
      open: async (storage) => {
        // Only doOpen's final rearm should trigger this failure, never an early onWake.
        const pi = await Harness.open(storage, { models: createModels(), registry: createRegistry(), onWake() {} }, BG);
        if (++opens === 1 && !timeout) {
          storage.conversation = async () => { throw new Error("read failed during rearm"); };
          failRead = () => pi.conversation(ROOT_CONVERSATION_ID, BG);
        }
        return pi;
      },
    });
    jobs.rearm = async () => {
      const fail = failRead;
      failRead = undefined;
      await fail?.().catch(() => {});
    };
    const outcome = await host.pi().then(() => "opened", (err: Error) => timeout ? err.message : err.name);
    const cached = host.isOpen();
    await host.root();
    const reopened = host.isOpen();
    await host.dispose();
    return { outcome, cached, reopened, opens };
  }

  /** Reject the same execution checkpoint on each attempt. The previous task state is durable. */
  failToolCheckpoint() {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
      if (query.includes("INSERT INTO pi_tasks") && bindings.some(value =>
        typeof value === "string" && value.replaceAll("\\", "").includes('"phase":"execute"'))) {
        throw new Error("SQLITE_TOOBIG test checkpoint token=hide-me Bearer hide-this-too");
      }
      return exec<T>(query, ...bindings);
    };
  }

  async sealForRestart() {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('pi_crash_sealed', '1')");
    await this.ctx.storage.sync();
  }

  liveInputs() {
    return this.ctx.storage.sql.exec("SELECT request_id, status FROM pi_submissions WHERE status IN ('placed','queued') ORDER BY id").toArray();
  }

  /**
   * Kill the isolate as an out-of-memory recovery would: pi:active due and armed (as when pi works), the
   * alarm shortly after, and no clean shutdown.
   */
  async crashWithActiveRow(): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO camelrun_alarm_jobs (id, fn, time, payload, interval_ms, errors) VALUES ('pi:active', 'pi_wake', ?, NULL, 60000, 0)
       ON CONFLICT(id) DO UPDATE SET time = excluded.time`,
      Date.now() - 1,
    );
    await this.ctx.storage.setAlarm(Date.now() + 200);
    await this.ctx.storage.sync();
    this.ctx.abort("test: recovery ran out of memory");
  }

  /** camelRun's own rows, never pi's tables. */
  gateState(runId: string) {
    const sql = this.ctx.storage.sql;
    return {
      inputs: sql.exec<{ id: string; status: string; expires_at: number }>(
        "SELECT id, status, expires_at FROM inputs WHERE run_id = ? ORDER BY rowid", runId,
      ).toArray(),
      run: sql.exec<{ status: string; error_json: string | null; usage_json: string; agent_seg_started_at: number | null }>(
        "SELECT status, error_json, usage_json, agent_seg_started_at FROM runs WHERE id = ?", runId,
      ).toArray()[0] ?? null,
      resumedSeg: resumedSegs.get(runId) ?? null,
      events: sql.exec<{ type: string }>(
        "SELECT type FROM events WHERE run_id = ? ORDER BY seq", runId,
      ).toArray().map((r) => r.type),
      kv: sql.exec<{ k: string; v: string }>("SELECT k, v FROM runtime_kv WHERE k LIKE 'pi_%'").toArray(),
    };
  }
}

export default {
  ...base,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/test-gate\/([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) return base.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
    const { args = [] } = (request.method === "POST" ? await request.json() : {}) as { args?: unknown[] };
    const result = await (stub as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[match[2]!]!(...args);
    return Response.json(result ?? null);
  },
};
