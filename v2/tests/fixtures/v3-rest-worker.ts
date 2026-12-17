import worker, { TenantDO as BaseTenant } from "./obs-errors-calls-worker.ts";
export * from "./obs-errors-calls-worker.ts";

export class TenantDO extends BaseTenant {
  private waiting = false;
  private readonly barrier = Promise.withResolvers<void>();

  override async compatGet(namespace: string, id: string) {
    if (id === "hist_delayed") {
      this.waiting = true;
      await this.barrier.promise;
    }
    return super.compatGet(namespace, id);
  }

  async control(action: string) {
    if (action === "release") this.barrier.resolve();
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
    return Response.json(await tenant.control(action));
  },
};
