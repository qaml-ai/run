import { WorkerEntrypoint } from "cloudflare:workers";
import app from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export { TenantDO, AgentDO, VoiceCallDO } from "../../worker/src/index.ts";
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "PUT" && url.pathname.startsWith("/__test_r2/")) {
      if (!env.MEDIA_BUCKET) return new Response("no bucket", { status: 500 });
      const key = decodeURIComponent(url.pathname.slice("/__test_r2/".length));
      await env.MEDIA_BUCKET.put(key, await request.text());
      return new Response("ok", { status: 200 });
    }
    return app.fetch(request, env, ctx);
  },
};

const PNG_1X1_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0,
  0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 218,
  99, 252, 207, 192, 80, 15, 0, 4, 133, 1, 128, 132, 169, 140, 33, 0, 0, 0, 0,
  73, 69, 78, 68, 174, 66, 96, 130,
]);

/** Mock SVG_RENDERER service binding for Hosted MCP media tests. */
export class FakeSvgRenderer extends WorkerEntrypoint {
  async fetch(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { svg?: unknown } | null;
    if (!body || typeof body.svg !== "string" || !body.svg.includes("<svg")) {
      return Response.json({ error: "Invalid SVG" }, { status: 400 });
    }
    const headers: Record<string, string> = {
      "Content-Type": "image/png",
      "x-image-width": "1",
      "x-image-height": "1",
    };
    if (body.svg.includes("data-fallback")) {
      headers["x-fallback-scripts"] = "arabic";
    }
    return new Response(PNG_1X1_BYTES, { status: 200, headers });
  }
}
