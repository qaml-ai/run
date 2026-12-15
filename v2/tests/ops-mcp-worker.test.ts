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

test("ops MCP runs in workerd behind the ingress over the OPS_MCP service binding", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-ops-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = join(dir, "ingress.js");
  const opsMcpBundle = join(dir, "ops-mcp.js");
  const metafile = join(dir, "ingress-meta.json");
  const esbuild = (entry: string, outfile: string, extra: string[] = []) => execFileSync(join(ROOT, "node_modules/.bin/esbuild"), [
    join(ROOT, entry), "--bundle", "--format=esm", "--platform=browser", "--external:cloudflare:workers",
    "--conditions=workerd,worker,browser", "--target=es2024", "--minify", `--outfile=${outfile}`, ...extra,
  ], { cwd: ROOT, stdio: "pipe" });
  esbuild("ingress/worker.ts", bundle, [`--metafile=${metafile}`]);
  esbuild("ops-mcp/worker.ts", opsMcpBundle);

  // The point of the split: the ingress bundle carries no MCP SDK, zod, ajv, MCP handlers or bundled documents.
  const inputs = Object.keys((JSON.parse(readFileSync(metafile, "utf8")) as { inputs: Record<string, unknown> }).inputs);
  const heavy = inputs.filter((path) =>
    /node_modules\/(zod|ajv|ajv-formats|@modelcontextprotocol)\//.test(path) || /(^|\/)ops-mcp\//.test(path) || /docs\/(SKILL\.md|llms\.txt|llms-full\.txt)$/.test(path));
  assert.deepEqual(heavy, [], "camelrun-v2-ingress must reach these only through OPS_MCP or ASSETS");

  const ingressConfig = parseJsonc(readFileSync(join(ROOT, "ingress/wrangler.jsonc"), "utf8")) as {
    compatibility_date: string;
    compatibility_flags?: string[];
  };
  const opsMcpConfig = parseJsonc(readFileSync(join(ROOT, "ops-mcp/wrangler.jsonc"), "utf8")) as {
    compatibility_date: string;
    compatibility_flags?: string[];
  };
  // Each Worker's own flags (neither has nodejs_compat); every config shares one date (config-docs test).
  const compatibilityDate = ingressConfig.compatibility_date;
  assert.equal(opsMcpConfig.compatibility_date, compatibilityDate);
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
            OPS_MCP: { type: "worker", worker: "ops-mcp-worker-test" },
          },
        },
      },
      {
        config: {
          // camelrun-v2-ops-mcp: no secrets; it only sees what the ingress passes over RPC.
          name: "ops-mcp-worker-test",
          compatibilityDate,
          compatibilityFlags: opsMcpConfig.compatibility_flags ?? [],
          manifest: {
            mainModule: "ops-mcp.js",
            modules: { "ops-mcp.js": { type: "esm", contents: readFileSync(opsMcpBundle, "utf8") } },
          },
          env: { V2: { type: "worker", worker: "ops-mcp-backend-stub" } },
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
                  async fetch(request, env) {
                    const url = new URL(request.url);
                    return Response.json({
                      method: request.method,
                      path: url.pathname + url.search,
                      viewer: request.headers.get("x-ops-viewer"),
                      authorized: request.headers.get("x-admin-key") === env.ADMIN_SECRET,
                      body: url.pathname === "/v2/admin/ops/sql-query" ? await request.json() : undefined,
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
  assert.equal(listed.result.tools?.length, 30);
  assert.ok(listed.result.tools?.some((tool) => tool.name === "suspend_account"));
  for (const [name, path] of [["runs_search", "runs-search"], ["failed_tool_calls", "failed-tool-calls"], ["issues_search", "issues-search"]]) {
    assert.ok(listed.result.tools?.some(tool => tool.name === name));
    const search = await rpc("tools/call", { name, arguments: { reason: "Check deploy & queue" } });
    assert.equal(search.result.isError ?? false, false);
    assert.deepEqual(search.result.structuredContent, {
      method: "GET", path: `/v2/admin/ops/${path}?reason=Check+deploy+%26+queue`, viewer: "workerd-operator", authorized: true,
    });
  }
  const runs = await rpc("tools/call", { name: "runs_search", arguments: {
    reason: "Check goal", userId: "customer/1", actor: "chat:42", goal: "paid", goalHit: true,
  } });
  assert.equal(runs.result.isError ?? false, false);
  assert.deepEqual(runs.result.structuredContent, {
    method: "GET", path: "/v2/admin/ops/runs-search?reason=Check+goal&userId=customer%2F1&actor=chat%3A42&goal=paid&goalHit=true",
    viewer: "workerd-operator", authorized: true,
  });
  assert.ok(listed.result.tools?.some(tool => tool.name === "sql_query"));
  const args = { reason: "Check spend", sql: "SELECT SUM(cost_usd) FROM runs", tenantId: "tnt_fixture", limit: 1 };
  const query = await rpc("tools/call", { name: "sql_query", arguments: args });
  assert.equal(query.result.isError ?? false, false);
  assert.deepEqual(query.result.structuredContent, {
    method: "POST", path: "/v2/admin/ops/sql-query", body: args, viewer: "workerd-operator", authorized: true,
  });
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
