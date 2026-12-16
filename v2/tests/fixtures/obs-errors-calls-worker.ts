import { extractApiError } from "../../worker/src/types.ts";
import type { Env } from "../../worker/src/types.ts";
import { getAgentStub } from "../../worker/src/agent/shared.ts";
import { getTenantStub } from "../../worker/src/tenant-rpc.ts";
import { mintTenantApiKey, randomId } from "../../worker/src/crypto.ts";
import { drainAgentObsRecords } from "../../worker/src/observability/call-capture.ts";
import baseWorker, {
  AgentDO as RuntimeAgentDO,
  TenantDO as RuntimeTenantDO,
  VoiceCallDO,
  CamelfsLineageDO,
  CamelfsContainerDO,
  CamelfsBlobGateway,
  CamelfsEgressGateway,
  CamelfsObjectIndexDO,
  ChannelDO,
  AgentDeletionWorkflow,
  OpenAIAutomationWorkflow,
  AnthropicDeploymentWorkflow,
  AbuseStopWorkflow,
  AbuseUnsuspendWorkflow,
  SignupGuardDO,
  OpsRollupWorkflow,
  DurableTaskDO,
  AgentCoreDO,
  CodemodeSandbox,
  FakeClairic,
} from "./worker-with-codemode.ts";

export {
  VoiceCallDO,
  CamelfsLineageDO,
  CamelfsContainerDO,
  CamelfsBlobGateway,
  CamelfsEgressGateway,
  CamelfsObjectIndexDO,
  ChannelDO,
  AgentDeletionWorkflow,
  OpenAIAutomationWorkflow,
  AnthropicDeploymentWorkflow,
  AbuseStopWorkflow,
  AbuseUnsuspendWorkflow,
  SignupGuardDO,
  OpsRollupWorkflow,
  DurableTaskDO,
  AgentCoreDO,
  CodemodeSandbox,
  FakeClairic,
};

type TestEnv = Env & { OBS_INGEST_URL?: string };

function pipelineFor(url: string, stream: "runs" | "calls" | "errors") {
  return {
    async send(records: unknown[]) {
      const res = await fetch(`${url}/ingest/${stream}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(records),
      });
      if (!res.ok) throw new Error(`ingest_${stream}_failed_${res.status}`);
    },
  };
}

function withTestPipelines(env: TestEnv): Env {
  const url = env.OBS_INGEST_URL?.trim();
  if (!url) return env;
  return {
    ...env,
    ANALYTICS_PIPELINE: pipelineFor(url, "runs") as Env["ANALYTICS_PIPELINE"],
    ANALYTICS_CALLS_PIPELINE: pipelineFor(url, "calls") as Env["ANALYTICS_CALLS_PIPELINE"],
    ANALYTICS_ERRORS_PIPELINE: pipelineFor(url, "errors") as Env["ANALYTICS_ERRORS_PIPELINE"],
  };
}

export class TenantDO extends RuntimeTenantDO {
  constructor(ctx: DurableObjectState, env: TestEnv) {
    super(ctx, withTestPipelines(env));
  }

  async testRefuseRun(agentId: string, runId: string, model: string, actor?: string) {
    this.ctx.storage.sql.exec("UPDATE rate_buckets SET tokens = 0, updated_at = ? WHERE bucket_key = 'runs'", Date.now());
    return this.acquireOrEnqueueRun({ agentId, runId, model, actor, allowQueue: false });
  }
}

export class AgentDO extends RuntimeAgentDO {
  constructor(ctx: DurableObjectState, env: TestEnv) {
    super(ctx, withTestPipelines(env));
  }

  async testFlushAgentObs(tenantId: string): Promise<number | null> {
    return drainAgentObsRecords({ sql: this.ctx.storage.sql, env: withTestPipelines(this.env as TestEnv), tenantId });
  }
}

export default {
  async fetch(request: Request, env: TestEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const wrappedEnv = withTestPipelines(env);
    if (url.pathname === "/__obs-test/init" && request.method === "POST") {
      const tenantId = randomId("tnt", 8);
      const key = await mintTenantApiKey(tenantId);
      await getTenantStub(wrappedEnv, tenantId).initTenant({
        tenantId, name: "oec-tenant", initialCreditsUsd: 25, keyId: key.id, keyPrefix: key.prefix, keyHash: key.keyHash,
      });
      return Response.json({ tenantId, apiKey: key.token });
    }
    if (url.pathname === "/__obs-test/refuse" && request.method === "POST") {
      const { tenantId, agentId, runId, model, actor } = await request.json<{ tenantId: string; agentId: string; runId: string; model: string; actor?: string }>();
      const tenant = getTenantStub(wrappedEnv, tenantId) as unknown as TenantDO;
      try {
        return Response.json(await tenant.testRefuseRun(agentId, runId, model, actor));
      } catch (error) {
        const api = extractApiError(error);
        if (!api) throw error;
        return Response.json({ code: api.code }, { status: api.status });
      }
    }
    if (url.pathname === "/__obs-test/flush" && request.method === "POST") {
      const body = (await request.json()) as { tenantId: string; agentIds?: string[]; now?: number };
      for (const agentId of body.agentIds ?? []) {
        const aStub = getAgentStub(wrappedEnv, agentId) as unknown as {
          testFlushAgentObs(tenantId: string): Promise<number | null>;
        };
        await aStub.testFlushAgentObs(body.tenantId);
      }
      const tStub = getTenantStub(wrappedEnv, body.tenantId);
      // A concurrent alarm can own the current batch. Follow its next
      // deadline until the fixture has flushed everything due at this instant.
      const now = body.now ?? Date.now();
      let next = await tStub.flushObsOutbox({ now });
      while (next !== null && next <= now) next = await tStub.flushObsOutbox({ now });
      const coverage = await tStub.getObsCoverage(body.now !== undefined ? { now: body.now } : undefined);
      return Response.json({ next, coverage });
    }
    return baseWorker.fetch(request, wrappedEnv, ctx);
  },
  scheduled: baseWorker.scheduled,
};
