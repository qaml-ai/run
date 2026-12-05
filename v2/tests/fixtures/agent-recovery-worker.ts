import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { ApiError, toApiErrorResponse, type Env, type RunFile } from "../../worker/src/types.ts";
export { VoiceCallDO } from "../../worker/src/index.ts";

/**
 * Agent recovery after an eviction (#1444). The TenantDO can act like one from before `createRepo({ forAgent })`,
 * refuse a slot once, and hold a lease release or a child agent's index write; the AgentDO can hold a run's start,
 * record what each run starts with, and reset its isolate (`ctx.abort`).
 */

type Hold = { calls: number; release?: () => void };

export class TenantDO extends RuntimeTenantDO {
  private legacyCreateRepo = false;
  private refuseAcquireFor: string | null = null;
  private readonly holds = new Map<string, Hold>();
  private readonly acquires: string[] = [];

  private async held(key: string): Promise<void> {
    const hold = this.holds.get(key);
    if (!hold) return;
    hold.calls += 1;
    await new Promise<void>((resolve) => { hold.release = resolve; });
    // The held call never takes effect: only a retry from the restarted object does.
    throw new Error(`fixture held ${key}`);
  }

  override async createRepo(body?: Parameters<RuntimeTenantDO["createRepo"]>[0]) {
    if (!this.legacyCreateRepo) return super.createRepo(body);
    // A TenantDO from before forAgent ignores it and returns the plain repo record.
    const { forAgent: _ignored, ...rest } = body ?? {};
    const { agentIndexed: _none, ...repo } = await super.createRepo({
      ...rest,
      existingLineage: rest.existingLineage ?? `lin_fixture_${crypto.randomUUID()}`,
      commit: rest.commit ?? "0".repeat(40),
    });
    return repo;
  }

  override async acquireSlot(...args: Parameters<RuntimeTenantDO["acquireSlot"]>) {
    this.acquires.push(args[0]);
    if (this.refuseAcquireFor === args[1]) {
      this.refuseAcquireFor = null;
      throw new ApiError(429, "concurrency_limit_exceeded", "Busy agent concurrency limit reached (fixture)");
    }
    return super.acquireSlot(...args);
  }

  override async releaseSlot(...args: Parameters<RuntimeTenantDO["releaseSlot"]>) {
    await this.held(`release:${args[0]}`);
    return super.releaseSlot(...args);
  }

  override async upsertAgentIndex(...args: Parameters<RuntimeTenantDO["upsertAgentIndex"]>) {
    await this.held(`index:${args[0].key}`);
    return super.upsertAgentIndex(...args);
  }

  async fixture(action: string, body: Record<string, unknown>): Promise<unknown> {
    switch (action) {
      case "legacy-create-repo":
        this.legacyCreateRepo = Boolean(body.on);
        return null;
      case "refuse-acquire-once":
        this.refuseAcquireFor = String(body.agentId);
        return null;
      case "hold":
        this.holds.set(String(body.key), { calls: 0 });
        return null;
      case "unhold": {
        const hold = this.holds.get(String(body.key));
        this.holds.delete(String(body.key));
        hold?.release?.();
        return null;
      }
      case "hold-calls":
        return this.holds.get(String(body.key))?.calls ?? 0;
      case "acquires":
        return this.acquires;
      case "limit":
        return this.updateTenantLimits({ concurrencyLimit: Number(body.limit) });
      case "agent":
        return this.resolveAgent(String(body.key));
      default:
        throw new Error(`unknown tenant fixture action ${action}`);
    }
  }
}

type ExecuteRun = (params: { runId: string; prompt: string; files: Array<{ lineage: string; file: RunFile }> } & Record<string, unknown>) => Promise<unknown>;

export class AgentDO extends RuntimeAgentDO {
  private readonly started: Array<{ runId: string; prompt: string; files: string[] }> = [];

  private engine(): { executeRun: ExecuteRun } {
    return (this as unknown as { ensurePiEngine(): { executeRun: ExecuteRun } }).ensurePiEngine();
  }

  private sql(): SqlStorage {
    (this as unknown as { ensureSql(): void }).ensureSql();
    return this.ctx.storage.sql;
  }

  /** The agent's own lineage, without camelFS (the fixture has none): one id per agent, as the real one keeps. */
  private reservedLineage: string | null = null;
  protected createReservedLineage(): Promise<{ lineage: string; defaultRef: string; commit: string }> {
    this.reservedLineage ??= `lin_fixture_${crypto.randomUUID()}`;
    return Promise.resolve({ lineage: this.reservedLineage, defaultRef: "refs/heads/main", commit: "0".repeat(40) });
  }

  /** Records each run start; `hold` keeps it from reaching pi (the isolate is reset there). Files never reach camelFS. */
  private recordStarts(hold: boolean): void {
    const engine = this.engine();
    const execute = engine.executeRun.bind(engine);
    engine.executeRun = async (params) => {
      this.started.push({ runId: params.runId, prompt: params.prompt, files: params.files.map(({ file }) => file.path) });
      if (hold) await new Promise<never>(() => {});
      return execute({ ...params, files: [] });
    };
  }

  async fixture(action: string, body: Record<string, unknown>): Promise<unknown> {
    switch (action) {
      case "hold-starts":
        this.sql();
        this.recordStarts(true);
        return null;
      case "record-starts": {
        // One synchronous step after the restart, before the queue drain (it waits out the batch window) reads them.
        const sql = this.sql();
        this.recordStarts(false);
        for (const [runId, path] of Object.entries(body.files as Record<string, string>)) {
          sql.exec(
            "INSERT INTO run_files (run_id, files_json) VALUES (?1, ?2)",
            runId,
            JSON.stringify({ lineage: "lin_fixture", files: [{ path, commit: "0".repeat(40), contentType: "text/plain" }] }),
          );
        }
        return null;
      }
      case "starts":
        return this.started;
      case "runs":
        return this.sql()
          .exec("SELECT id, status, batched_into, spend_limit_usd, pi_progress_json FROM runs ORDER BY started_at, rowid")
          .toArray();
      case "jobs":
        return this.sql().exec("SELECT id, fn FROM camelrun_alarm_jobs").toArray();
      case "provision-repo":
        return (this as unknown as { ensureAgentRepository(): Promise<unknown> }).ensureAgentRepository();
      case "config": {
        const row = this.sql().exec<{ config_json: string }>("SELECT config_json FROM config WHERE id = 1").toArray()[0];
        const cfg = row ? JSON.parse(row.config_json) as { repoId: string | null; lineage: string | null } : null;
        return cfg && { repoId: cfg.repoId, lineage: cfg.lineage };
      }
      case "wake":
        // The alarm handler, run now: a platform alarm set here could be re-armed later by the new isolate's
        // alarm-jobs start (it arms at the earliest job, such as pi's 30 s tick).
        this.sql();
        this.ctx.waitUntil(this.alarm());
        return null;
      case "reset":
        this.ctx.abort("fixture isolate reset");
        return null;
      default:
        throw new Error(`unknown agent fixture action ${action}`);
    }
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_recovery\/(tenant|agent)\/([^/]+)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    try {
      const stub = match[1] === "tenant"
        ? env.TENANT_DO.get(env.TENANT_DO.idFromName(match[2]!)) as unknown as TenantDO
        : env.AGENT_DO.getByName(match[2]!) as unknown as AgentDO;
      return Response.json(await stub.fixture(match[3]!, body) ?? null);
    } catch (error) {
      if (match[3] === "reset") return Response.json(null);
      return toApiErrorResponse(error);
    }
  },
};
