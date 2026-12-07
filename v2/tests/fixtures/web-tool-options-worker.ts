import { WorkerEntrypoint } from "cloudflare:workers";
import app from "../../worker/src/index.ts";

export { TenantDO, AgentDO, VoiceCallDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
export default app;

/** Workers AI stand-in: Cloudflare Web Search answering results on several hosts, to see which ones a tool's lists keep. */
export class FakeAi extends WorkerEntrypoint {
  async websearch(req: { gatewayId: string; query: string; provider?: string; limit?: number }): Promise<Response> {
    const hosts = [
      "https://docs.example.com/guide",
      "https://example.com/blog/post",
      "https://example.com/blogroll",
      "https://ads.example.com/banner",
      "https://other.org/page",
      "https://example.com.evil.net/phish",
    ];
    return Response.json({
      items: hosts.map((url, i) => ({ title: `Result ${i} limit ${req.limit}`, url, description: `about ${url}` })),
      metadata: { query: req.query, requestId: "req_1", latencyMs: 5 },
    });
  }
}
