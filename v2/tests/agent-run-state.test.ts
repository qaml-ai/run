/**
 * `GET /v2/agents/:key/runs` (AgentDO.getRunState, which the OpenAI Agents stream and the Managed Agents session
 * views also read) reads every listed run and its inputs in one query each. Each listed record must equal what the
 * single-run path (`GET /v2/agents/:key/runs/:id`) materializes, inputs and their order included, with recent runs
 * oldest first and open runs last.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN_SECRET = "test-admin-secret-run-state";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(typeof addr === "object" && addr ? addr.port : 0)));
    });
  });
}

describe("agent run state lists runs as the single-run path materializes them", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let base: string;
  let key: string;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path} → ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-run-state-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-run-state-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", DURABLE_TASK_ENGINE: "cloudflare_workflows" },
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      ] },
      workflows: [{ name: "run-state-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] }],
    }));
    const port = await freePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" } });
    base = `http://127.0.0.1:${port}`;
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const res = await fetch(`${base}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
      body: JSON.stringify({ name: "run-state", initialCreditsUsd: 5 }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    key = ((await res.json()) as { apiKey: string }).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("matches GET /runs/:id for every run, inputs included, in order", async () => {
    await api("PUT", "/v2/agents/state", { model: "mock/echo", builtins: ["human"] });
    assert.deepEqual((await api("GET", "/v2/agents/state/runs")).runs, [], "a new agent has no runs");

    // A completed run, a run that asked a question and was answered, and one left waiting for its answer.
    const done = await api("POST", "/v2/agents/state/runs", { prompt: "first", wait: true });
    assert.equal(done.status, "completed");
    const asked = await api("POST", "/v2/agents/state/runs", { prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true });
    assert.equal(asked.status, "input_required", JSON.stringify(asked));
    assert.equal(asked.inputs.length, 1);
    await api("POST", `/v2/agents/state/inputs/${asked.inputs[0].id}`, { answer: "A" });
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      if ((await api("GET", `/v2/agents/state/runs/${asked.id}`)).status === "completed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const waiting = await api("POST", "/v2/agents/state/runs", { prompt: 'Hold [CALL:ask_human {"question":"Proceed?"}]', wait: true });
    assert.equal(waiting.status, "input_required");

    const state = await api("GET", "/v2/agents/state/runs");
    assert.deepEqual(state.runs.map((r: { id: string }) => r.id), [done.id, asked.id, waiting.id], "recent runs oldest first, then the open run");
    assert.equal(state.activeRunId, null);
    assert.ok(state.cursor > 0);
    for (const run of state.runs as Array<{ id: string; inputs: unknown[] }>) {
      assert.deepEqual(run, await api("GET", `/v2/agents/state/runs/${run.id}`), `run ${run.id} as listed equals the single-run view`);
    }
    const listedAsked = state.runs.find((r: { id: string }) => r.id === asked.id);
    assert.equal(listedAsked.inputs.length, 1);
    assert.equal(listedAsked.inputs[0].status, "answered");
    assert.equal(state.runs.find((r: { id: string }) => r.id === waiting.id).inputs[0].status, "pending");
    assert.deepEqual(state.runs.find((r: { id: string }) => r.id === done.id).inputs, []);
  });
});
