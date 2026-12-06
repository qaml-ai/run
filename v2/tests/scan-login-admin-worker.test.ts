import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { CAMELAI_HOSTS } from "./helpers/public-hosts.ts";
import { parseJsonc } from "../scripts/check-worker-config.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const origin = "https://run.camelai.com";
const adminToken = "fixture-scan-admin-bearer";
const adminSecret = "fixture-general-admin-key";
const tenantId = `tnt_scan_${"e".repeat(32)}`;

function textBinding(value: string) {
  return { type: "text" as const, value };
}

function readBundleModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".js") || name.endsWith(".mjs")) {
      modules[name] = { type: "esm", contents: readFileSync(join(dir, name), "utf8") };
    } else if (name.endsWith(".wasm")) {
      modules[name] = { type: "wasm", contents: new Uint8Array(readFileSync(join(dir, name))) };
    }
  }
  return modules;
}

test("scan admin MCP reaches the runtime through the ingress service binding", { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-scan-admin-worker-"));
  let worker: Miniflare | undefined;
  t.after(async () => {
    try {
      await worker?.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const ingressBundle = join(dir, "ingress.js");
  const opsMcpBundle = join(dir, "ops-mcp.js");
  for (const [entry, outfile] of [["ingress/worker.ts", ingressBundle], ["ops-mcp/worker.ts", opsMcpBundle]]) {
    execFileSync(join(root, "node_modules/.bin/esbuild"), [
      join(root, entry!), "--bundle", "--format=esm", "--platform=browser", "--external:cloudflare:workers",
      "--conditions=workerd,worker,browser", "--target=es2024", "--minify", `--outfile=${outfile}`,
    ], { cwd: root, stdio: "pipe" });
  }
  const ingressConfig = parseJsonc(readFileSync(join(root, "ingress/wrangler.jsonc"), "utf8")) as {
    compatibility_date: string;
    compatibility_flags?: string[];
  };
  const opsMcpConfig = parseJsonc(readFileSync(join(root, "ops-mcp/wrangler.jsonc"), "utf8")) as {
    compatibility_date: string;
    compatibility_flags?: string[];
  };
  const ingressDate = ingressConfig.compatibility_date;

  const runtimeName = "scan-admin-runtime-test";
  const runtimeDate = "2026-11-05";
  const runtimeFlags = ["nodejs_compat", "enhanced_error_serialization"];
  const runtimeConfig = join(dir, "wrangler.json");
  const runtimeOut = join(dir, "runtime");
  writeFileSync(runtimeConfig, JSON.stringify({
    name: runtimeName,
    main: join(root, "worker/src/index.ts"),
    compatibility_date: runtimeDate,
    compatibility_flags: runtimeFlags,
  }));
  execFileSync(process.execPath, [
    join(root, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "-c", runtimeConfig, "--outdir", runtimeOut,
  ], { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "pipe" });

  const mf = worker = new Miniflare({
    workers: [
      { config: {
        name: "scan-admin-ingress-test",
        compatibilityDate: ingressDate,
        compatibilityFlags: ingressConfig.compatibility_flags ?? [],
        manifest: {
          mainModule: "ingress.js",
          modules: { "ingress.js": { type: "esm", contents: readFileSync(ingressBundle, "utf8") } },
        },
        env: {
          ADMIN_SECRET: textBinding(adminSecret),
          SCAN_LOGIN_ADMIN_TOKEN: textBinding(adminToken),
          PUBLIC_HOSTNAMES: textBinding(CAMELAI_HOSTS),
          V2: { type: "worker", worker: runtimeName },
          OPS_MCP: { type: "worker", worker: "scan-admin-ops-mcp-test" },
        },
      } },
      // camelrun-v2-ops-mcp serves the MCP protocol after the ingress checked the bearer.
      { config: {
        name: "scan-admin-ops-mcp-test",
        compatibilityDate: opsMcpConfig.compatibility_date,
        compatibilityFlags: opsMcpConfig.compatibility_flags ?? [],
        manifest: {
          mainModule: "ops-mcp.js",
          modules: { "ops-mcp.js": { type: "esm", contents: readFileSync(opsMcpBundle, "utf8") } },
        },
        env: { V2: { type: "worker", worker: runtimeName } },
      } },
      { config: {
        name: runtimeName,
        compatibilityDate: runtimeDate,
        compatibilityFlags: runtimeFlags,
        manifest: { mainModule: "index.js", modules: readBundleModules(runtimeOut) },
        exports: { TenantDO: { type: "durable-object", storage: "sqlite" } },
        env: {
          TENANT_DO: { type: "durable-object", worker: runtimeName, exportName: "TenantDO" },
          ADMIN_SECRET: textBinding(adminSecret),
          VAULT_SECRET: textBinding("fixture-scan-vault-key"),
          CONSOLE_SESSION_SECRET: textBinding("fixture-scan-session-key"),
          SCAN_LOGIN_ADMIN_TOKEN: textBinding(adminToken),
          SCAN_LOGIN_USER: textBinding(tenantId),
          PUBLIC_HOSTNAMES: textBinding(CAMELAI_HOSTS),
          SCAN_LOGIN_SECRET: textBinding("fixture-scan-hmac-key"),
          SCAN_LOGIN_IPS: textBinding("192.0.2.1"),
        },
      } },
    ],
    telemetry: { enabled: false },
  });

  function request(path: string, payload: object, bearer = adminToken) {
    return mf.dispatchFetch(new URL(path, origin).href, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  }

  function tool(name: string, args = {}) {
    return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  }

  const mcpPath = "/ops/scan-login/mcp";
  assert.equal((await request(mcpPath, tool("scan_account_create"), adminSecret)).status, 401);
  assert.equal((await request("/__scan/admin", { action: "account_create" })).status, 404);

  async function call<T>(name: string, args = {}): Promise<{ result: T; body: string }> {
    const response = await request(mcpPath, tool(name, args));
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.text();
    const reply = JSON.parse(body) as { result?: { isError?: boolean; structuredContent?: T } };
    assert.ok(reply.result && !reply.result.isError && reply.result.structuredContent, name);
    return { result: reply.result.structuredContent, body };
  }

  assert.deepEqual((await call("scan_account_list")).result, { accounts: [] });
  const { result: created } = await call<{ account: { id: string }; created: boolean }>("scan_account_create");
  assert.equal(created.created, true);
  assert.equal(created.account.id, tenantId);
  assert.deepEqual((await call("scan_account_list")).result, { accounts: [created.account] });

  const { result: minted, body } = await call<{ id: string; token: string; expiresAt: number }>("scan_login_mint");
  assert.match(minted.id, /^[a-f0-9]{32}$/);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(minted.token));
  assert.ok(minted.expiresAt > Date.now());
  assert.equal(body.split(minted.token).length - 1, 1);
  assert.deepEqual((await call("scan_login_revoke", { id: minted.id })).result, { revoked: true });
  assert.deepEqual((await call("scan_account_remove")).result, { removed: true });
  assert.deepEqual((await call("scan_account_list")).result, { accounts: [] });
});
