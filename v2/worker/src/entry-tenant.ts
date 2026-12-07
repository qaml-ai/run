// Entry of the tenant Worker script, camelrun-v2-prod-tenant (worker/wrangler.production-tenant.jsonc;
// docs/operations/tenant-do-split-runbook.md): TenantDO and SignupGuardDO, plus TenantDO's facade timer handlers
// (OpenAI automations and Managed Agents deployments). A cold isolate of this script loads ~330 KiB instead of the API
// Worker's ~4.5 MB (cutting cold TenantDO re-wake p50 from ~280 ms to ~100 ms). Nothing here may import agent-do.ts,
// pi/models.ts, pi-ai or zod: tests/do-script-split.test.ts keeps it small. The API Worker (src/index.ts) still exports
// both classes: their tombstones there, and a rollback by reverse transfer, need them.
import { registerCompatTimer } from "./lib/compat-timers.ts";
import { fireOpenAIAutomation } from "./compat/openai/automation-timer.ts";
import { fireAnthropicDeployment } from "./compat/anthropic/deployment-timer.ts";

export { TenantDO } from "./tenant-do.ts";
export { SignupGuardDO } from "./signup-guard-do.ts";

registerCompatTimer("oai.automation", (env, _exec, tenantId, id, dueAt) => fireOpenAIAutomation(env, tenantId, id, dueAt));
registerCompatTimer("cma.deployment", (env, _exec, tenantId, id, dueAt) => fireAnthropicDeployment(env, tenantId, id, dueAt));

/** Only Durable Object RPC reaches this script; it has no routes and no workers.dev URL. */
export default {
  fetch(_request: Request): Response {
    return new Response(null, { status: 404 });
  },
};
