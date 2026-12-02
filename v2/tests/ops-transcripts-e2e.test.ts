import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";

// The ops transcript routes against the real Worker, TenantDO and AgentDO (pi history) in workerd, with mock models.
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

test("ops transcript reads one run of a real agent, audits it, redacts it and stays in its tenant", async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-ops-transcripts-"));
  const workerOut = join(tmpDir, "worker");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
    cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") }, stdio: "pipe",
  });
  const adminSecret = "ops-transcripts-admin-secret";
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "camelrun-worker-v2",
        compatibilityDate: "2026-03-24",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ADMIN_SECRET: { type: "text", value: adminSecret },
          VAULT_SECRET: { type: "text", value: "ops-transcripts-vault-secret-32-bytes!!" },
          DEFAULT_MODEL: { type: "text", value: "mock/default" },
          TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
          AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
          VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
        },
      },
    }],
  });
  t.after(() => mf.dispose());
  const origin = "https://ops-transcripts.test";
  const fetcher: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return mf.dispatchFetch(url, init as never) as unknown as Promise<Response>;
  };
  const ops = (path: string, query: Record<string, string>) =>
    fetcher(`${origin}/v2/admin/ops/${path}?${new URLSearchParams(query)}`, { headers: { "X-Admin-Key": adminSecret, "X-Ops-Viewer": "ops@camelai.com" } });

  const a = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: adminSecret, name: "tenant-a", initialCreditsUsd: 5 });
  const b = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: adminSecret, name: "tenant-b", initialCreditsUsd: 5 });
  const headersA = { authorization: `Bearer ${a.apiKey}`, "content-type": "application/json" };

  const agentRes = await fetcher(`${origin}/v2/agents/helper`, { method: "PUT", headers: headersA, body: JSON.stringify({ model: "mock/default" }) });
  assert.equal(agentRes.status, 201);
  const agent = (await agentRes.json()) as { id: string };
  const runIds: string[] = [];
  for (const prompt of ["First: mail carol@example.com the report", "Second: use key cr_live_abcdefghijklmnop1234"]) {
    const res = await fetcher(`${origin}/v2/agents/${agent.id}/runs`, { method: "POST", headers: headersA, body: JSON.stringify({ prompt, wait: true }) });
    assert.equal(res.status, 200);
    const run = (await res.json()) as { id: string; status: string };
    assert.equal(run.status, "completed");
    runIds.push(run.id);
  }

  // The admin key with a tenant header still cannot read customer history.
  const customerRoute = await fetcher(`${origin}/v2/agents/${agent.id}/history`, { headers: { "X-Admin-Key": adminSecret, "X-Tenant-Id": a.tenantId } });
  assert.equal(customerRoute.status, 401);

  const agents = await ops("account/agents", { tenantId: a.tenantId });
  assert.equal(agents.status, 200);
  const agentsBody = (await agents.json()) as { agents: Array<{ id: string; runs: { total: number; byStatus: Record<string, number>; recent: Array<{ id: string }> } }> };
  assert.equal(agentsBody.agents[0]!.id, agent.id);
  assert.equal(agentsBody.agents[0]!.runs.total, 2);
  assert.deepEqual(agentsBody.agents[0]!.runs.byStatus, { completed: 2 });
  assert.deepEqual(agentsBody.agents[0]!.runs.recent.map((r) => r.id), [...runIds].reverse());

  assert.equal((await ops("account/transcript", { tenantId: a.tenantId, agentId: agent.id })).status, 400);

  // Each run's page holds only that run's messages, and the run's status and usage.
  for (const [index, runId] of runIds.entries()) {
    const res = await ops("account/transcript", { tenantId: a.tenantId, agentId: agent.id, runId, reason: `Review run ${index + 1}` });
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.ok(!raw.includes("carol@example.com") && !raw.includes("cr_live_abcdefghijklmnop1234"), raw);
    const body = JSON.parse(raw) as { run: { id: string; status: string; usage: { inputTokens: number } }; messages: Array<{ runId: string; role: string; text?: string }>; page: { done: boolean } };
    assert.equal(body.run.id, runId);
    assert.equal(body.run.status, "completed");
    assert.deepEqual(body.messages.map((m) => m.role), ["user", "assistant"]);
    assert.ok(body.messages.every((m) => m.runId === runId));
    assert.match(body.messages[0]!.text ?? "", index === 0 ? /^First: mail \[redacted\]/ : /^Second: use key cr_l…\[hidden\]/);
    assert.equal(body.page.done, true);
  }

  const summary = await ops("account/transcript", { tenantId: a.tenantId, agentId: agent.id, reason: "Triage", summary: "true" });
  assert.equal(summary.status, 200);
  const summaryRaw = await summary.text();
  assert.ok(!summaryRaw.includes("First") && !summaryRaw.includes("mock/default]"));
  const summaryBody = JSON.parse(summaryRaw) as { runs: Array<{ runId: string; messages: number; finalMessageChars: number; incomplete: boolean }> };
  assert.deepEqual(summaryBody.runs.map((r) => r.runId), [...runIds].reverse());
  assert.ok(summaryBody.runs.every((r) => r.messages === 2 && r.finalMessageChars > 0 && !r.incomplete));

  // Every read is in the account's audit trail with the operator and reason.
  const detail = await ops("account", { tenant: a.tenantId });
  assert.equal(detail.status, 200);
  const audit = ((await detail.json()) as { audit?: Array<{ actor: string; action: string; reason: string | null; new_value: string | null }> }).audit ?? [];
  const reads = audit.filter((row) => row.action.startsWith("transcript_"));
  assert.deepEqual(reads.map((row) => [row.actor, row.action, row.reason]), [
    ["ops@camelai.com", "transcript_summary", "Triage"],
    ["ops@camelai.com", "transcript_read", "Review run 2"],
    ["ops@camelai.com", "transcript_read", "Review run 1"],
  ]);
  assert.equal(reads[2]!.new_value, `agent ${agent.id} · run ${runIds[0]} · after 0 · limit 50`);

  // Tenant B's operator view never reaches tenant A's agent or runs.
  const cross = await ops("account/transcript", { tenantId: b.tenantId, agentId: agent.id, runId: runIds[0]!, reason: "probe" });
  assert.equal(cross.status, 404);
  const crossKey = await ops("account/transcript", { tenantId: b.tenantId, agentId: "helper", reason: "probe" });
  assert.equal(crossKey.status, 404);
  const wrongRun = await ops("account/transcript", { tenantId: a.tenantId, agentId: agent.id, runId: "run_not_this_agents", reason: "probe" });
  assert.equal(wrongRun.status, 404);
});
