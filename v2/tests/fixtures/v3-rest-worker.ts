import { handleInputRequired } from "../../worker/src/pi/engine-runs.ts";
import type { Engine } from "../../worker/src/pi/engine-context.ts";
import type { Agent } from "../../worker/src/agent/context.ts";
import { extractApiError } from "../../worker/src/types.ts";
import { apiError } from "../../worker/src/lib/error-codes.ts";
import worker, { AgentDO as BaseAgent, TenantDO as BaseTenant } from "./obs-errors-calls-worker.ts";
export * from "./obs-errors-calls-worker.ts";

export class AgentDO extends BaseAgent {
  async deleteOnEnsure() { this.ctx.storage.kv.put("fixture:delete-on-ensure", true); }

  override async ensureAgentRepository() {
    const repo = await super.ensureAgentRepository();
    if (this.ctx.storage.kv.get("fixture:delete-on-ensure")) {
      const { id, tenantId } = (this as unknown as Agent).requireConfig();
      await this.beginDeletion({ v: 1, tenantId, agentId: id, instanceId: crypto.randomUUID(), requestedAt: Date.now(), keepRepo: true });
    }
    return repo;
  }

  async raceLegacyInit(tenantId: string, id: string, late: boolean) {
    const init = () => this.initAgent({ id, tenantId, key: id, model: "mock/default" });
    if (late) {
      await this.abandonV3Preparation();
      return init().then(() => "accepted", err => extractApiError(err)?.code);
    }
    const pending = init();
    const abandoned = await this.abandonV3Preparation();
    await pending;
    return abandoned;
  }

  override async initV3Session(...args: Parameters<BaseAgent["initV3Session"]>) {
    const result = await super.initV3Session(...args);
    if (args[1].key === "lost-init") throw apiError("do_update_pending", "Fixture lost init reply");
    return result;
  }

  async approvalBeforeReattach() {
    const engine = (this as unknown as Agent).ensurePiEngine() as unknown as Engine;
    // Deliver the pi callback in the wake window before tracker reattachment.
    await handleInputRequired({ ...engine, activeTracker: null } as Engine, {
      taskId: 1, conversationId: 1, inputId: "inp_wake", toolCallId: "wake", toolName: "refund",
      kind: "approval", prompt: { tool: "refund" }, expiresAt: Date.now() + 60_000,
    });
  }

  override async updateModelIfIdle(...args: Parameters<BaseAgent["updateModelIfIdle"]>) {
    if (args[1] === "mock/deleting") throw apiError("agent_deleting", "Fixture deleting session");
    if (args[1] === "mock/refuse-reset") throw apiError("model_unavailable", "Fixture refused model");
    return super.updateModelIfIdle(...args);
  }

  async emitSessionEvent() {
    (this as unknown as Agent).recordAndBroadcastEvent(null, "agent.updated", { agentId: "agt_fixture" });
  }

  async failGrade() {
    this.ctx.storage.sql.exec("UPDATE runs SET outcome_json=? WHERE status='input_required'",
      JSON.stringify({ id: "fixture", maxIterations: 1, evaluations: [{ iteration: 1, error: "fixture grader failed" }] }));
  }

  async evict() { this.ctx.abort("fixture restart"); }
}

export class TenantDO extends BaseTenant {
  private waiting = false;
  private readonly barrier = Promise.withResolvers<void>();

  override async listV3Sessions(opts: Parameters<BaseTenant["listV3Sessions"]>[0]) {
    if (opts.prefix === "old-model") {
      // This version returned counts but silently ignored modelDiffers.
      const page = await super.listV3Sessions({ prefix: opts.prefix });
      const { modelDiffers, ...legacy } = page;
      return legacy as typeof page;
    }
    if (opts.prefix !== "old-index") return super.listV3Sessions(opts);
    // A pre-parity object ignored prefix and returned a page without counts.
    const page = await super.listV3Sessions({});
    return { sessions: page.sessions, nextCursor: page.nextCursor } as typeof page;
  }

  override async compatGet(namespace: string, id: string) {
    if (id === "hist_delayed") {
      this.waiting = true;
      await this.barrier.promise;
    }
    return super.compatGet(namespace, id);
  }

  override async authorizeAndPrepareSession(...args: Parameters<BaseTenant["authorizeAndPrepareSession"]>) {
    const result = await super.authorizeAndPrepareSession(...args);
    if (args[0].key === "lost-prep" && !this.ctx.storage.kv.get("fixture:lost-prep")) {
      this.ctx.storage.kv.put("fixture:lost-prep", true);
      throw apiError("do_update_pending", "Fixture lost preparation reply");
    }
    return result;
  }

  override async completeV3Session(...args: Parameters<BaseTenant["completeV3Session"]>) {
    if (this.ctx.storage.kv.get("fixture:completion-outage")) throw apiError("do_update_pending", "Fixture outage");
    return super.completeV3Session(...args);
  }

  async evict() { this.ctx.abort("fixture restart"); }

  async control(action: string) {
    const { sql, kv } = this.ctx.storage;
    if (action === "legacy-models") {
      // Reproduce stored values that bypass current definition validation.
      for (const [slug, config] of Object.entries({
        numeric: { model: 42 }, nested: { model: { id: "mock/other" } },
        nullable: { model: null }, omitted: {}, disabled: { modelNeedsChoosing: false }, zero: { modelNeedsChoosing: 0 },
      })) {
        sql.exec("UPDATE definitions SET config_json=? WHERE slug=?", JSON.stringify(config), slug);
      }
    }
    if (action === "break-provider") {
      // This synthetic key id is absent from the fixture's vault. No provider request can run.
      sql.exec("UPDATE tenant_profile SET default_model='fixture/model'");
      sql.exec(`INSERT INTO provider_keys(provider,sealed_api_key,updated_at)
        VALUES ('fixture','v2.0000000000000000.iv.ciphertext',1)`);
    }
    if (action === "restore-provider") {
      sql.exec("DELETE FROM provider_keys WHERE provider='fixture'");
      sql.exec("UPDATE tenant_profile SET default_model=NULL");
    }
    // Reproduce a PUT prepared by an older TenantDO that ignored the pending flag.
    if (action === "legacy-put") sql.exec("UPDATE agents_index SET v3_pending=NULL WHERE agent_key='lost-prep'");
    if (action === "legacy-expire") sql.exec("UPDATE agents_index SET v3_pending=1, created_at=0 WHERE agent_key='lost-prep'");
    if (action === "expire") sql.exec("UPDATE agents_index SET created_at=0 WHERE v3_pending=1");
    if (action === "drop-completion") kv.put("fixture:completion-outage", true);
    if (action === "release") this.barrier.resolve();
    if (action === "lag") {
      sql.exec(`INSERT INTO runs_index(run_id,agent_id,status,started_at,last_seq,updated_at)
        SELECT 'run_lag',id,'running',1,1,1 FROM agents_index WHERE agent_key='lag'`);
    }
    if (action === "replay-handoff") {
      const { id } = sql.exec<{ id: string }>("SELECT id FROM agents_index WHERE agent_key='desk'").one();
      const at = Date.now();
      const report = { runId: "run_transfer", status: "failed" as const, errorCode: "model_error", seq: 2, at,
        endedAt: at, terminalHandoff: { tool: "transfer", callId: "call_1", at } };
      await this.reportRunStates(id, [report, report]);
      await this.reportRunStates(id, [{ ...report, seq: 1, status: "running", terminalHandoff: undefined }]);
    }
    if (action === "seed") {
      for (const code of ["browser_session_limit", "voice_session_limit", "workspace_session_dir_unsupported",
        "agent_not_found", "definition_not_found"]) {
        this.ctx.storage.sql.exec(`INSERT INTO runs_index(run_id,agent_id,status,started_at,last_seq,updated_at,error_code,definition_slug)
          VALUES (?, 'test', 'failed', ?, 1, ?, ?, ?)`, "run_" + code, Date.now(), Date.now(), code,
          code === "agent_not_found" ? "retired" : "");
      }
    }
    const saved = action === "headers" ? (await this.getV3Agent("legacy"))?.config : null;
    return {
      counts: sql.exec<{ sessions: number; agents: number; leases: number }>(
        `SELECT (SELECT COUNT(*) FROM agents_index) AS sessions,
                (SELECT COUNT(*) FROM definitions) AS agents,
                (SELECT COUNT(*) FROM active_leases) AS leases`).one(),
      claim: sql.exec<{ id: string; agentId: string; pending: number | null }>(
        "SELECT id,v3_agent_id AS agentId,v3_pending AS pending FROM agents_index WHERE agent_key IN ('interrupted','lost-init','lost-prep')",
      ).toArray()[0],
      waiting: this.waiting,
      restored: saved?.mcpServers?.[0]?.headers?.Authorization === "fixture" &&
        saved.tools?.[0]?.headers?.["X-Signature"] === "fixture",
    };
  }
}

export default {
  async fetch(...args: Parameters<typeof worker.fetch>) {
    const [request, env] = args;
    if (new URL(request.url).pathname !== "/__v3-test") return worker.fetch(...args);
    const { tenantId, action } = await request.json<{ tenantId: string; action: string }>();
    const tenant = env.TENANT_DO.getByName(tenantId) as unknown as TenantDO;
    if (action === "add-member" || action === "remove-member") {
      const add = action === "add-member";
      return Response.json(await tenant.applyMember({ accountId: "acct_member", role: add ? "member" : "removed", rev: add ? 1 : 2 }));
    }
    if (action === "legacy-race") {
      const race = (late: boolean) => {
        const id = crypto.randomUUID();
        return (env.AGENT_DO.getByName(id) as unknown as AgentDO).raceLegacyInit(tenantId, id, late);
      };
      return Response.json({ during: await race(false), late: await race(true) });
    }
    if (action.startsWith("tool-secrets:")) {
      const agent = env.AGENT_DO.getByName(action.split(":")[1]!) as unknown as AgentDO;
      const { tools } = await agent.getState();
      const hook = tools[1];
      return Response.json({ restored: tools.length === 2 && tools[0]?.name === "next" &&
        hook?.name === "notify" && hook.description === "Updated" &&
        hook.headers?.["X-Signature"] === "fixture" && hook.url === "https://help.example/notify?api_key=fixture" });
    }
    if (action.startsWith("session-header:")) {
      const agent = env.AGENT_DO.getByName(action.split(":")[1]!) as unknown as AgentDO;
      const state = await agent.getState();
      return Response.json({ restored: state.mcpServers[0]?.headers?.Authorization === "fixture" });
    }
    if (action.startsWith("wake-approval:")) {
      const id = action.split(":")[1]!;
      await (env.AGENT_DO.getByName(id) as unknown as AgentDO).evict().catch(() => {});
      await (env.AGENT_DO.getByName(id) as unknown as AgentDO).approvalBeforeReattach();
      return Response.json({});
    }
    if (action === "suspend") {
      await tenant.suspendAbuse("upload regression test", "fixture");
      return Response.json({});
    }
    if (action.startsWith("delete-on-ensure:")) {
      await (env.AGENT_DO.getByName(action.split(":")[1]!) as unknown as AgentDO).deleteOnEnsure();
      return Response.json({});
    }
    if (action.startsWith("deleting:")) {
      // Persist the real marker without scheduling the workflow that would remove the session.
      const [, agentId, keep] = action.split(":");
      const agent = env.AGENT_DO.getByName(agentId!) as unknown as AgentDO;
      return Response.json(await agent.beginDeletion({
        v: 1, tenantId, agentId: agentId!, instanceId: crypto.randomUUID(), requestedAt: Date.now(), keepRepo: keep === "true",
      }));
    }
    if (action.startsWith("event:")) {
      const agent = env.AGENT_DO.getByName(action.slice(6)) as unknown as AgentDO;
      await agent.emitSessionEvent();
      return Response.json({});
    }
    if (action.startsWith("grader-error:")) {
      const agent = env.AGENT_DO.getByName(action.split(":")[1]!) as unknown as AgentDO;
      await agent.failGrade();
      return Response.json({});
    }
    const result = await tenant.control(action);
    if (action !== "restart" || !result.claim) return Response.json(result);
    const agent = env.AGENT_DO.getByName(result.claim.id) as unknown as AgentDO;
    const runs = (await agent.getRunState()).runs.map(({ id, status }) => ({ id, status }));
    // ctx.abort rejects the current RPC. The next request reads both objects from durable storage.
    await agent.evict().catch(() => {});
    await tenant.evict().catch(() => {});
    return Response.json({ ...result, runs });
  },
};
