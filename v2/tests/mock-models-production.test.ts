/**
 * X4 in a production-like runtime (CAMELFS_BACKEND=cloudflare, no ALLOW_MOCK_MODELS): mock/* models run only for an
 * operator-made account (created by an operator through the admin API, like the production smoke probe); a
 * self-serve account gets 400 mock_model_disabled. The check is per tenant, not a runtime switch.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ADMIN = "mock-production-admin-secret";

function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      modules[entry] = { type: "wasm", contents: new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

let mf: Miniflare | undefined;
let dir: string | undefined;
test.after(async () => {
  await mf?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("production runtime: mock/default runs for an operator-made account only", async () => {
  dir = mkdtempSync(join(tmpdir(), "camelrun-mock-production-"));
  const out = join(dir, "worker");
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", out], {
    cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") }, stdio: "pipe",
  });
  mf = new Miniflare({
    resourcePersistencePath: join(dir, "do"),
    workers: [{
      config: {
        name: "camelrun-worker-v2",
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadDirModules(out) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ADMIN_SECRET: { type: "text", value: ADMIN },
          VAULT_SECRET: { type: "text", value: "mock-production-vault-secret-32b!!" },
          CAMELFS_BACKEND: { type: "text", value: "cloudflare" },
          TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
          AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
          VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
        },
      },
    }],
  } as never);
  const origin = (await mf.ready).origin;
  const tenant = async (name: string, kind?: string) => {
    const res = await fetch(`${origin}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ name, initialCreditsUsd: 5, ...(kind ? { kind } : {}) }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()) as { tenantId: string; apiKey: string };
  };
  const run = (apiKey: string) =>
    fetch(`${origin}/v2/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default", input: "smoke" }),
    });

  // Made through the admin API with no kind: operator_made, like the production smoke tenant.
  const smoke = await tenant("Isolated v2 production smoke (advanced)");
  const ok = await run(smoke.apiKey);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.match(((await ok.json()) as { text: string }).text, /\[mock\/default\]/);

  // A self-serve account on the same runtime is refused.
  const customer = await tenant("customer", "self_serve");
  const refused = await run(customer.apiKey);
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "mock_model_disabled");

  // And the operator-made one still works afterwards: per tenant, not a runtime switch.
  assert.equal((await run(smoke.apiKey)).status, 200);
});
