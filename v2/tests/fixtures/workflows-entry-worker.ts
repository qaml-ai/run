// `tests/workflows-entry.test.ts` and `tests/hosted-mcp-workflows.test.ts`: the workflow-resume fixture (DO eviction,
// alarm wake, SQL peek) plus the camelFS lineage object a coder host agent's `githubRepos` binds, and
// `POST /test-oauth-code`, which stores an OAuth authorization code record (as consent would) so a test can exchange
// it at /oauth/token for a connected app's grant.
import base from "./workflow-resume-worker.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "./workflow-resume-worker.ts";
export { CamelfsLineageDO } from "../../worker/src/index.ts";

export default {
  ...base,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname === "/test-oauth-code" && request.method === "POST") {
      const record = (await request.json()) as { codeHash: string };
      await env.MEDIA_BUCKET!.put(`oauth/codes/${record.codeHash}.json`, JSON.stringify(record), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
      return new Response(null, { status: 204 });
    }
    return base.fetch(request, env, ctx);
  },
};
