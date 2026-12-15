import app, {
  AgentDO as RuntimeAgentDO,
  CamelfsLineageDO as RuntimeCamelfsLineageDO,
  TenantDO as RuntimeTenantDO,
  VoiceCallDO as RuntimeVoiceCallDO,
} from "../../worker/src/index.ts";
import { stepDreamJob } from "../../worker/src/agent/dreams.ts";
import { CamelFsClient } from "../../worker/src/camelfs.ts";
import { loadStoreDoc } from "../../worker/src/memory-stores.ts";
import { getTenantStub } from "../../worker/src/tenant-rpc.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";

export class CamelfsLineageDO extends RuntimeCamelfsLineageDO {}
export class VoiceCallDO extends RuntimeVoiceCallDO {}

export class TenantDO extends RuntimeTenantDO {
  ledgerRows(): Array<{ refId: string; amountUsd: number; kind: string }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; amount_usd: number; kind: string }>(
        "SELECT ref_id, amount_usd, kind FROM credit_ledger ORDER BY rowid",
      )
      .toArray()
      .map((row) => ({ refId: row.ref_id, amountUsd: row.amount_usd, kind: row.kind }));
  }
}

export class AgentDO extends RuntimeAgentDO {
  readRuntimeKv(): Record<string, string> {
    (this as unknown as { ensureSql(): void }).ensureSql();
    const rows = this.ctx.storage.sql.exec<{ k: string; v: string }>("SELECT k, v FROM runtime_kv").toArray();
    return Object.fromEntries(rows.map((r) => [r.k, r.v]));
  }

  setRuntimeKv(k: string, v: string | null): void {
    (this as unknown as { ensureSql(): void }).ensureSql();
    if (v === null) {
      this.ctx.storage.sql.exec("DELETE FROM runtime_kv WHERE k = ?1", k);
    } else {
      this.ctx.storage.sql.exec(
        "INSERT INTO runtime_kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        k,
        v,
      );
    }
  }

  async pauseDreamAlarm(jobId: string): Promise<void> {
    const alarmJobs = (this as unknown as { alarmJobs: { cancel(id: string): Promise<void> } }).alarmJobs;
    await alarmJobs.cancel(`dream_step:${jobId}`);
  }

  async stepDreamOnce(jobId: string): Promise<{ done: boolean }> {
    const agentObj = this as unknown as Parameters<typeof stepDreamJob>[0];
    return stepDreamJob(agentObj, jobId);
  }

  /**
   * Simulates a crash right after `settleDreamCallDurably` committed `status = 'billed'` and `response_text`
   * but before `cfs.write` wrote to the dream branch (so `commit_hash` is NULL and `next_chunk` stayed on `chunkIndex`).
   */
  async simulateMidChunkCrash(jobId: string, chunkIndex: number): Promise<void> {
    (this as unknown as { ensureSql(): void }).ensureSql();
    const row = this.ctx.storage.sql
      .exec<{ tenant_id: string; spec_json: string; branch_ref: string; base_commit: string }>(
        `SELECT tenant_id, spec_json, branch_ref, base_commit FROM dream_jobs WHERE id = ?1`,
        jobId,
      )
      .toArray()[0];
    if (row?.branch_ref && row.base_commit) {
      const spec = JSON.parse(row.spec_json) as { targetStoreId: string };
      const tenant = getTenantStub(this.env, row.tenant_id);
      const doc = await loadStoreDoc({ env: this.env, tenantId: row.tenant_id, tenant }, spec.targetStoreId);
      await new CamelFsClient(this.env, row.tenant_id).updateRef(doc.lineage, {
        ref: row.branch_ref,
        commit: row.base_commit,
      });
    }
    this.ctx.storage.sql.exec(
      `UPDATE dream_chunks SET status = 'billed', commit_hash = NULL WHERE job_id = ?1 AND chunk_index = ?2`,
      jobId,
      chunkIndex,
    );
    this.ctx.storage.sql.exec(
      `UPDATE dream_jobs SET next_chunk = ?1, phase = 'chunk', dream_head = base_commit WHERE id = ?2`,
      chunkIndex,
      jobId,
    );
  }

  async triggerIdlePeriodicCheck(): Promise<void> {
    await (this as unknown as { runPeriodicTasks(): Promise<void> }).runPeriodicTasks();
  }

  listDreamJobs(): Array<Record<string, SqlStorageValue>> {
    (this as unknown as { ensureSql(): void }).ensureSql();
    if (this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dream_jobs'").toArray().length === 0) {
      return [];
    }
    return this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM dream_jobs ORDER BY created_at ASC").toArray();
  }
}

interface FixtureEnv extends Omit<Env, "TENANT_DO" | "AGENT_DO" | "CAMELFS_LINEAGE_DO" | "VOICE_CALL_DO"> {
  TENANT_DO: DurableObjectNamespace<TenantDO>;
  AGENT_DO: DurableObjectNamespace<AgentDO>;
  CAMELFS_LINEAGE_DO: DurableObjectNamespace<CamelfsLineageDO>;
  VOICE_CALL_DO: DurableObjectNamespace<VoiceCallDO>;
}

export default {
  async fetch(request: Request, env: FixtureEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_fixture/")) {
      try {
        const parts = url.pathname.slice("/_fixture/".length).split("/");
        if (parts[0] === "tenant" && parts[1]) {
          const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(parts[1]));
          if (parts[2] === "ledger") return Response.json(await stub.ledgerRows());
        }
        if (parts[0] === "agent" && parts[1]) {
          const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(decodeURIComponent(parts[1])));
          const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
          if (parts[2] === "kv") {
            if (request.method === "POST") {
              await stub.setRuntimeKv(String(body.k), body.v === null ? null : String(body.v));
              return new Response(null, { status: 204 });
            }
            return Response.json(await stub.readRuntimeKv());
          }
          if (parts[2] === "dream-jobs") {
            return Response.json(await stub.listDreamJobs());
          }
          if (parts[2] === "run-periodic") {
            await stub.triggerIdlePeriodicCheck();
            return new Response(null, { status: 204 });
          }
          if (parts[2] === "dream" && parts[3]) {
            const jobId = parts[3];
            if (parts[4] === "inspect") return Response.json(await stub.inspectLocalDreamJob(jobId));
            if (parts[4] === "pause") {
              await stub.pauseDreamAlarm(jobId);
              return new Response(null, { status: 204 });
            }
            if (parts[4] === "step") return Response.json(await stub.stepDreamOnce(jobId));
            if (parts[4] === "simulate-billed-crash") {
              await stub.simulateMidChunkCrash(jobId, Number(body.chunkIndex ?? 0));
              return new Response(null, { status: 204 });
            }
          }
        }
        return new Response("Not found", { status: 404 });
      } catch (err) {
        return toApiErrorResponse(err);
      }
    }
    return app.fetch(request, env as unknown as Env, ctx);
  },
};
