import { WorkerEntrypoint } from "cloudflare:workers";
import app from "../../worker/src/index.ts";

export { TenantDO, AgentDO, VoiceCallDO } from "../../worker/src/index.ts";
export default app;

/** A stand-in for Workers AI (bound to this Worker as AI): `websearch` answers as Cloudflare Web Search does. */
export class FakeAi extends WorkerEntrypoint {
  async websearch(req: { gatewayId: string; query: string; provider?: string; limit?: number; byokAlias?: string }): Promise<Response> {
    if (req.query.includes("cf-down")) {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 2001, message: `upstream failed for '${req.query}'` }] }), { status: 502 });
    }
    return Response.json({
      items: [
        {
          title: `Cloudflare ${req.provider} result`,
          url: "https://example.com/cf",
          description: `via ${req.provider} on gateway ${req.gatewayId}, limit ${req.limit}${req.byokAlias ? `, byok ${req.byokAlias}` : ""}`,
          lastModifiedDate: "2026-11-30T04:39:48",
        },
      ],
      metadata: { query: req.query, requestId: "req_1", latencyMs: 5 },
    });
  }
}
