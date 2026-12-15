import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import type { PiAgentEngine } from "../../worker/src/pi/agent-engine.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";

export class TenantDO extends RuntimeTenantDO {
  ledgerRows(): Array<{ refId: string; amountUsd: number; kind: string }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; amount_usd: number; kind: string }>(
        "SELECT ref_id, amount_usd, kind FROM credit_ledger ORDER BY rowid",
      )
      .toArray()
      .map((row) => ({ refId: row.ref_id, amountUsd: row.amount_usd, kind: row.kind }));
  }

  usageRows(): Array<{ model: string; vmMs: number; costUsd: number }> {
    return this.ctx.storage.sql
      .exec<{ model: string; vm_ms: number; cost_usd: number }>(
        "SELECT model, vm_ms, cost_usd FROM usage_daily ORDER BY rowid",
      )
      .toArray()
      .map((row) => ({ model: row.model, vmMs: Number(row.vm_ms), costUsd: Number(row.cost_usd) }));
  }
}

export class AgentDO extends RuntimeAgentDO {
  private getPiEngine(): PiAgentEngine {
    (this as unknown as { ensureSql(): void }).ensureSql();
    return (this as unknown as { ensurePiEngine(): PiAgentEngine }).ensurePiEngine();
  }

  async invokeRegisteredTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    return this.getPiEngine().executeRegisteredTool(toolName, args);
  }

  async invokeBashStep(command: string, opts?: Record<string, unknown>): Promise<unknown> {
    return this.getPiEngine().executeBashStep(command, opts);
  }

  async invokeCommitStep(message: string): Promise<unknown> {
    return this.getPiEngine().executeCommitStep(message);
  }

  async invokeRecordStandaloneVmMs(billableMs: number, standaloneByok?: boolean): Promise<{ settled: true }> {
    const engine = this.getPiEngine() as unknown as {
      recordVmBillableMs(ms: number, size: string, byok?: boolean): Promise<void> | void;
    };
    // At the default instance type (standard-2, $0.00003584 per second).
    const pending = engine.recordVmBillableMs(billableMs, "standard-2", standaloneByok);
    if (pending) await pending;
    return { settled: true };
  }

  async invokeIdleCompaction(): Promise<{ compacted: boolean }> {
    const engine = this.getPiEngine();
    const cfg = (this as unknown as { readConfigOrNull(): Parameters<PiAgentEngine["runIdleCompaction"]>[0] | null }).readConfigOrNull();
    if (!cfg) throw new Error("Agent not configured");
    const compacted = await engine.runIdleCompaction(cfg, Date.now() - 60_000);
    return { compacted };
  }

  async seedUserMessage(text: string): Promise<void> {
    await this.getPiEngine().appendPassiveNote(text);
  }
}

interface FixtureEnv extends Omit<Env, "TENANT_DO" | "AGENT_DO"> {
  TENANT_DO: DurableObjectNamespace<TenantDO>;
  AGENT_DO: DurableObjectNamespace<AgentDO>;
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
          if (parts[2] === "usage") return Response.json(await stub.usageRows());
          if (parts[2] === "infra") return Response.json(await stub.getInfraCredit());
        }
        if (parts[0] === "agent" && parts[1]) {
          const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(parts[1]));
          const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
          if (parts[2] === "queued-run") {
            // The admission snapshot predates the charge that exhausted this tenant's balance.
            return Response.json(await stub.startRun({ prompt: "queued before balance ran out", wait: true }, {
              prefetchedBilling: { balanceUsd: 1, starterCreditUsd: 0, monthlyCapUsd: 0, monthSpendUsd: 0 },
            }));
          }
          if (parts[2] === "tool") {
            return Response.json({
              result: await stub.invokeRegisteredTool(
                String(body.toolName ?? ""),
                (body.args as Record<string, unknown>) ?? {},
              ),
            });
          }
          if (parts[2] === "bash") {
            return Response.json(
              await stub.invokeBashStep(
                String(body.command ?? ""),
                body.opts as Record<string, unknown> | undefined,
              ),
            );
          }
          if (parts[2] === "commit") {
            return Response.json(await stub.invokeCommitStep(String(body.message ?? "")));
          }
          if (parts[2] === "standalone-vm") {
            return Response.json(
              await stub.invokeRecordStandaloneVmMs(
                Number(body.billableMs ?? 0),
                typeof body.byok === "boolean" ? body.byok : undefined,
              ),
            );
          }
          if (parts[2] === "idle-compact") {
            return Response.json(await stub.invokeIdleCompaction());
          }
          if (parts[2] === "seed-message") {
            await stub.seedUserMessage(String(body.text ?? "hello"));
            return new Response(null, { status: 204 });
          }
        }
        return Response.json({ error: "unknown_fixture" }, { status: 404 });
      } catch (err) {
        return toApiErrorResponse(err);
      }
    }
    return app.fetch(request, env as unknown as Env, ctx);
  },
};
