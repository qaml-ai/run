import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

// GET /v2/admin/ops/customer-health against the real Worker, TenantDO and AgentDO (stored run rows) in workerd.
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm" | "data"; contents: string | Uint8Array<ArrayBuffer> }> = {};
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

test("customer health counts a real account's runs, failed tool calls and errors without content", { timeout: 120_000 }, async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-customer-health-"));
  const workerOut = join(tmpDir, "worker");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
    cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") }, stdio: "pipe",
  });
  const adminSecret = "customer-health-admin-secret";
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "camelrun-worker-v2",
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ADMIN_SECRET: { type: "text", value: adminSecret },
          VAULT_SECRET: { type: "text", value: "customer-health-vault-secret-32-bytes!" },
          DEFAULT_MODEL: { type: "text", value: "mock/default" },
          OPS_REPORT_SOURCE: { type: "text", value: "live" },
          TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
          AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
          VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
        },
      },
    }],
  });
  t.after(() => mf.dispose());
  const origin = "https://customer-health.test";
  const fetcher: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return mf.dispatchFetch(url, init as never) as unknown as Promise<Response>;
  };
  const admin = { "X-Admin-Key": adminSecret, "content-type": "application/json" };
  const createTenant = async (name: string, kind: string) => {
    const res = await fetcher(`${origin}/v2/admin/tenants`, { method: "POST", headers: admin, body: JSON.stringify({ name, kind, initialCreditsUsd: 5 }) });
    assert.equal(res.status, 201);
    return (await res.json()) as { tenantId: string; apiKey: string };
  };
  const customer = await createTenant("customer", "self_serve");
  const quiet = await createTenant("quiet", "self_serve");
  const operator = await createTenant("operator", "operator");
  const headers = { authorization: `Bearer ${customer.apiKey}`, "content-type": "application/json" };

  // No tools at all (history off too): the mock model then calls whatever a prompt names, a missing tool included.
  const agentRes = await fetcher(`${origin}/v2/agents/helper`, { method: "PUT", headers, body: JSON.stringify({ model: "mock/default", history: { enabled: false } }) });
  assert.equal(agentRes.status, 201);
  const agent = (await agentRes.json()) as { id: string };
  const runOnce = async (prompt: string) => {
    const res = await fetcher(`${origin}/v2/agents/${agent.id}/runs`, { method: "POST", headers, body: JSON.stringify({ prompt, wait: true }) });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as { id: string; status: string; toolCalls: Array<{ name: string; ok: boolean }> };
  };
  const good = await runOnce("Say hello to carol@example.com");
  assert.equal(good.status, "completed");
  // A call to a tool the agent does not have fails; the run then answers and completes.
  const toolFail = await runOnce("Secret plan [CALL:no_such_tool {\"x\":1}]");
  assert.equal(toolFail.status, "completed");
  assert.deepEqual(toolFail.toolCalls.map((c) => [c.name, c.ok]), [["no_such_tool", false]]);

  // An agent on a provider this deployment has no key for: its run fails with an error code.
  const keyless = await fetcher(`${origin}/v2/agents/keyless`, { method: "PUT", headers, body: JSON.stringify({ model: "openai/gpt-6-luna" }) });
  assert.equal(keyless.status, 201, await keyless.clone().text());
  const keylessId = ((await keyless.json()) as { id: string }).id;
  const failedRes = await fetcher(`${origin}/v2/agents/${keylessId}/runs`, { method: "POST", headers, body: JSON.stringify({ prompt: "hi", wait: true }) });
  const failed = (await failedRes.json()) as { status: string; error?: { code: string } };
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  const failedCode = failed.error!.code;

  const ops = (query: Record<string, string>) =>
    fetcher(`${origin}/v2/admin/ops/customer-health?${new URLSearchParams(query)}`, { headers: { "X-Admin-Key": adminSecret } });
  assert.equal((await fetcher(`${origin}/v2/admin/ops/customer-health`)).status, 401);
  assert.equal((await ops({ tenantId: "../x" })).status, 400);
  assert.equal((await ops({ tenantId: "tnt_missing" })).status, 404);
  assert.equal((await ops({ days: "91" })).status, 400);

  const one = await ops({ tenantId: customer.tenantId, days: "7" });
  assert.equal(one.status, 200);
  const raw = await one.text();
  assert.ok(!raw.includes("carol") && !raw.includes("Secret plan") && !raw.includes("hello"), "no prompts or answers");
  const report = JSON.parse(raw) as import("../../shared/ops-types.ts").AdminCustomerHealthReport;
  assert.equal(report.mode, "account");
  assert.deepEqual(report.sandbox_boot, { available: false, reason: "CF_ANALYTICS_API_TOKEN is not set" });
  const [h] = report.accounts;
  assert.equal(h!.account.tenant, customer.tenantId);
  assert.equal(h!.account.kind, "self_serve");
  assert.deepEqual(h!.runs, { total: 3, completed: 2, failed: 1, cancelled: 0, open: 0, completion_rate: 0.6667, failure_rate: 0.3333, cancelled_rate: 0 });
  assert.deepEqual(h!.failed_by_code, [{ code: failedCode, runs: 1 }]);
  assert.deepEqual(h!.tools, [{ name: "no_such_tool", calls: 1, failed: 1 }]);
  assert.equal(h!.tool_failures, 1);
  assert.deepEqual(h!.ended_after_tool_failure, { runs: 1, failed: 0 });
  assert.deepEqual(h!.first_runs.map((r) => r.status), ["completed", "completed", "failed"]);
  assert.equal(h!.active_days, 1);
  assert.deepEqual(h!.agents, { listed: 2, with_runs: 2, read: 2, ever_succeeded: 1, truncated: false }, "the keyless agent never succeeded");
  // Runs per model: the mock agent's two and the keyless agent's failed one.
  assert.equal(h!.models.reduce((n, m) => n + m.runs, 0), 3);
  const keylessModel = h!.models.find((m) => m.model.includes("gpt-6-luna"));
  assert.deepEqual(keylessModel && { runs: keylessModel.runs, failed: keylessModel.failed }, { runs: 1, failed: 1 }, JSON.stringify(h!.models));
  assert.equal(h!.models.filter((m) => m.failed > 0).length, 1);
  // The runs used the account's own API key (named "default"), not the console's session key.
  assert.equal(h!.first_api_run?.credential, "api_key");
  assert.equal(h!.activity, null, "a 7-day window");
  assert.ok(h!.first_run_at && h!.last_run_at);
  assert.deepEqual(h!.attention.reasons, ["first_runs_failed", "failed_runs", "tool_failures"]);

  const list = await ops({ days: "14" });
  assert.equal(list.status, 200);
  const listed = (await list.json()) as import("../../shared/ops-types.ts").AdminCustomerHealthReport;
  assert.equal(listed.mode, "new_customers");
  const ids = listed.accounts.map((a) => a.account.tenant);
  assert.deepEqual(ids, [customer.tenantId, quiet.tenantId], "sorted by attention; operator tenants left out");
  assert.ok(!ids.includes(operator.tenantId));
  assert.equal(listed.excluded?.operator, 1);
  assert.equal(listed.accounts[1]!.runs.total, 0);
});
