import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { CAMELAI_HOSTS } from "./helpers/public-hosts.ts";
import { parseJsonc } from "../scripts/check-worker-config.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ADMIN_SECRET = "test-ops-mcp-worker-secret";

test("ops MCP runs in workerd with the ingress compatibility flags", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-ops-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = join(dir, "ingress.js");
  execFileSync(join(ROOT, "node_modules/.bin/esbuild"), [
    join(ROOT, "ingress/worker.ts"), "--bundle", "--format=esm", "--platform=browser",
    "--loader:.md=text", "--loader:.txt=text",
    "--conditions=workerd,worker,browser", "--target=es2024", "--minify", `--outfile=${bundle}`,
  ], { cwd: ROOT, stdio: "pipe" });

  const ingressConfig = parseJsonc(readFileSync(join(ROOT, "ingress/wrangler.jsonc"), "utf8")) as {
    compatibility_date: string;
    compatibility_flags?: string[];
  };
  // The locked local runtime supports dates only through 2026-11-10. Keep the
  // ingress flags (including no nodejs_compat) and disclose the date difference.
  const compatibilityDate = ingressConfig.compatibility_date < "2026-11-10"
    ? ingressConfig.compatibility_date : "2026-11-10";
  t.diagnostic(`workerd date: ${compatibilityDate}; ingress date: ${ingressConfig.compatibility_date}`);
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "ops-mcp-ingress-test",
          compatibilityDate,
          compatibilityFlags: ingressConfig.compatibility_flags ?? [],
          manifest: {
            mainModule: "ingress.js",
            modules: { "ingress.js": { type: "esm", contents: readFileSync(bundle, "utf8") } },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: ADMIN_SECRET },
            PUBLIC_HOSTNAMES: { type: "text", value: CAMELAI_HOSTS },
            V2: { type: "worker", worker: "ops-mcp-backend-stub" },
          },
        },
      },
      {
        config: {
          name: "ops-mcp-backend-stub",
          compatibilityDate,
          manifest: {
            mainModule: "stub.js",
            modules: {
              "stub.js": {
                type: "esm",
                contents: `export default {
                  fetch(request, env) {
                    const url = new URL(request.url);
                    return Response.json({
                      method: request.method,
                      path: url.pathname + url.search,
                      viewer: request.headers.get("x-ops-viewer"),
                      authorized: request.headers.get("x-admin-key") === env.ADMIN_SECRET,
                    });
                  }
                };`,
              },
            },
          },
          env: { ADMIN_SECRET: { type: "text", value: ADMIN_SECRET } },
        },
      },
    ],
  });
  t.after(() => mf.dispose());

  async function rpc(method: string, params: object = {}) {
    const response = await mf.dispatchFetch("https://run.camelai.com/ops/mcp", {
      method: "POST",
      headers: {
        "X-Admin-Key": ADMIN_SECRET,
        "X-Ops-Viewer": "workerd-operator",
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as {
      result: {
        serverInfo?: { name: string };
        tools?: Array<{ name: string }>;
        structuredContent?: object;
        isError?: boolean;
      };
    };
  }

  const initialized = await rpc("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "workerd-test", version: "1" },
  });
  assert.equal(initialized.result.serverInfo?.name, "camelrun-ops");
  const listed = await rpc("tools/list");
  assert.equal(listed.result.tools?.length, 23);
  assert.ok(listed.result.tools?.some((tool) => tool.name === "suspend_account"));
  // Both suspension actions forward the admin key and the operator identity as an explicit POST.
  for (const [name, path] of [["suspend_account", "/v2/admin/ops/account/suspend"], ["unsuspend_account", "/v2/admin/ops/account/unsuspend"]]) {
    const action = await rpc("tools/call", { name, arguments: { tenantId: "tnt_fixture", reason: "Reviewed" } });
    assert.equal(action.result.isError ?? false, false);
    assert.deepEqual(action.result.structuredContent, { method: "POST", path, viewer: "workerd-operator", authorized: true });
  }
  // The transcript tool reads an audited ops path, not the account's own report path.
  const transcript = await rpc("tools/call", { name: "transcript", arguments: { tenantId: "tnt_fixture", agentId: "agt_1", reason: "Checking a run", summary: true } });
  assert.equal(transcript.result.isError ?? false, false);
  assert.deepEqual(transcript.result.structuredContent, {
    method: "GET", path: "/v2/admin/ops/account/transcript?tenantId=tnt_fixture&agentId=agt_1&reason=Checking+a+run&summary=true", viewer: "workerd-operator", authorized: true,
  });
  const called = await rpc("tools/call", { name: "revenue", arguments: { days: 7 } });
  assert.equal(called.result.isError ?? false, false);
  assert.deepEqual(called.result.structuredContent, {
    method: "GET", path: "/v2/admin/ops/revenue?days=7", viewer: "workerd-operator", authorized: true,
  });
});
