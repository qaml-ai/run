import app, { AgentDO as RuntimeAgentDO, TenantDO, VoiceCallDO, ChannelDO } from "../../worker/src/index.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";

export { TenantDO, VoiceCallDO, ChannelDO };
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";

/** AgentDO that can drop its isolate (`ctx.abort`) so a run recovers with an empty MCP registry. */
export class AgentDO extends RuntimeAgentDO {
  async fixture(action: string): Promise<unknown> {
    switch (action) {
      case "wake":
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
    const match = /^\/_recovery\/agent\/([^/]+)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    try {
      const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
      return Response.json(await stub.fixture(match[2]!) ?? null);
    } catch (error) {
      if (match[2] === "reset") return Response.json(null);
      return toApiErrorResponse(error);
    }
  },
};
