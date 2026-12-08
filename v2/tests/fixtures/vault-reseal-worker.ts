// Local object discovery for the sweep E2E. Production uses the Cloudflare namespace listing.
import worker from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";
export * from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";

export default {
  ...worker,
  async fetch(req: Request, env: Env & { AGENTCORE_DO: DurableObjectNamespace }, ctx: ExecutionContext) {
    if (new URL(req.url).pathname !== "/_test/object-ids") return worker.fetch(req, env, ctx);
    const { tenant, agent, channel } = await req.json<{ tenant: string; agent: string; channel: string }>();
    return Response.json({
      TenantDO: env.TENANT_DO.idFromName(tenant).toString(),
      AgentDO: env.AGENT_DO.idFromName(agent).toString(),
      AgentCoreDO: env.AGENTCORE_DO.idFromName("tenant:" + tenant).toString(),
      ChannelDO: env.CHANNEL_DO!.idFromName(channel).toString(),
    });
  },
};
