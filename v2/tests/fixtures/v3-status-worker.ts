import { DurableObject } from "cloudflare:workers";
import app, { TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import { mintTenantApiKey, randomId } from "../../worker/src/crypto.ts";
import type { Env } from "../../worker/src/types.ts";

// No getSessionStatus method. Exercise workerd's missing-method exception and reuse of the old stub.
export class LegacyAgent extends DurableObject<Env> {
  async getDeletion() { return { state: "deleting" }; }
}

export class TenantDO extends BaseTenantDO {
  async seed() {
    const sql = this.ctx.storage.sql;
    const ids = ["admitted", "queued", "human", "stale", "timer", "approval", "settled", "deleting",
      ...Array.from({ length: 192 }, (_, i) => "idle-" + i)];
    sql.exec(`INSERT INTO agents_index(id,agent_key,token_hash,sealed_token,model,created_at,updated_at,v3_system,last_run_status)
      SELECT value,value,value,'','mock/default',1,1,0,CASE WHEN value='stale' THEN 'running' ELSE 'completed' END
      FROM json_each(?)`, JSON.stringify(ids));
    sql.exec("INSERT INTO active_leases(run_id,agent_id,acquired_at,expires_at) VALUES ('a','admitted',1,?)", Date.now() + 60_000);
    sql.exec("INSERT INTO admission_queue(run_id,agent_id,enqueued_at,expires_at) VALUES ('q','queued',1,?)", Date.now() + 60_000);
    // The newest report settled while an older input remained open.
    sql.exec("INSERT INTO runs_index(run_id,agent_id,status,started_at,last_seq,updated_at) VALUES ('h','human','input_required',1,1,1)");
    await this.markWorkflowAgent("timer"); // Pre-v3 caller.
    await this.markWorkflowAgent("approval", "old");
    await this.markWorkflowAgent("approval", "new");
    await this.workflowsIdle("approval", "old"); // Cannot clear the new workflow.
    await this.markWorkflowAgent("settled", "closed");
    await this.workflowsIdle("settled", "closed");
    await this.disableAgentChannels("deleting");
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const tenantId = randomId("tnt", 8);
    const key = await mintTenantApiKey(tenantId);
    const tenant = env.TENANT_DO.getByName(tenantId) as unknown as TenantDO;
    await tenant.initTenant({ tenantId, name: "status", keyId: key.id, keyHash: key.keyHash, keyPrefix: key.prefix });
    await tenant.seed();
    const probes: string[] = [];
    const AGENT_DO = {
      idFromName: (id: string) => id,
      get: (id: string) => {
        probes.push(id);
        if (id === "deleting") return env.AGENT_DO.getByName(id);
        return {
          async getSessionStatus() { throw new Error('RPC receiver does not implement the method "getSessionStatus"'); },
          async getDeletion() { return null; },
          async getRunState() {
            const status = id === "human" ? "input_required" : id === "admitted" ? "running" : id === "queued" ? "queued" : "completed";
            return { runs: [{ status }] };
          },
          async listWorkflows({ status, readOnly }: { status: string; readOnly: boolean }) {
            if (!readOnly) throw new Error("Status reads must not resume workflows");
            return { workflows: status === "parked" && ["timer", "approval"].includes(id) ? [{ workflowId: id }] : [] };
          },
          async getWorkflowWaits() { return [{ workflowId: id, kind: id }]; },
        };
      },
    };
    const response = await app.fetch(new Request(request, { headers: { authorization: "Bearer " + key.token } }),
      { ...env, AGENT_DO } as unknown as Env, ctx);
    return Response.json({ probes: probes.sort(), data: await response.json() }, { status: response.status });
  },
};
