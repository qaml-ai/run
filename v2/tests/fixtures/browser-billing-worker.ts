import { WorkerEntrypoint } from "cloudflare:workers";
import app from "../../worker/src/index.ts";

export { TenantDO, AgentDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
export default app;

/**
 * A stand-in for the Browser Run binding (bound to this Worker as BROWSER through a self service binding). The page
 * URL decides what it reports: `ms=<n>` sets `X-Browser-Ms-Used`; without it the header is left out.
 */
export class FakeBrowser extends WorkerEntrypoint {
  async quickAction(action: string, payload: { url: string; browser?: string }): Promise<Response> {
    const ms = new URL(payload.url).searchParams.get("ms");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (ms !== null) headers["x-browser-ms-used"] = ms;
    if (action !== "markdown") return new Response(JSON.stringify({ success: false, errors: [{ message: `no ${action}` }] }), { status: 400, headers });
    const engine = payload.browser === "kitesurf" ? "kitesurf" : "chromium";
    return new Response(JSON.stringify({ success: true, result: `# Rendered by ${engine}`, meta: { status: 200, title: "Fake" } }), { headers });
  }
}
