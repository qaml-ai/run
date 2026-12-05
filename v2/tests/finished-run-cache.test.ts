/**
 * AgentDO.getRun serves a finished run's record from memory while its row_version stands (agent/runs.ts). A polled
 * record must always equal a fresh materialization: after the run ends, after a usage rewrite by the settlement
 * outbox, after an outcome, by id and by idempotency key, and across more runs than the cache holds.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { RunStateRead } from "../worker/src/agent/runs.ts";

const ADMIN_SECRET = "test-admin-secret-run-state-since";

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

describe("finished run records served from memory", () => {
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
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-finished-run-cache-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-finished-run-cache-test",
      main: fileURLToPath(new URL("./fixtures/run-state-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", DURABLE_TASK_ENGINE: "cloudflare_workflows" },
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      ] },
      workflows: [{ name: "run-state-since-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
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
      body: JSON.stringify({ name: "run-state-since", initialCreditsUsd: 5 }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    key = ((await res.json()) as { apiKey: string }).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("a polled finished run always equals a full read, and a change after it ended shows at once", async () => {
    const agent = await api("PUT", "/v2/agents/poll", { model: "mock/echo" });
    const full = async () => ((await api("GET", `/__test/run-state/${agent.id}`)) as RunStateRead).runs;
    const runs: Array<{ id: string }> = [];
    for (let i = 0; i < 20; i++) {
      runs.push(await (async () => {
        const res = await fetch(`${base}/v2/agents/poll/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ prompt: `run ${i}`, wait: true, idempotencyKey: `poll-${i}` }),
        });
        assert.equal(res.status, 200, await res.clone().text());
        return res.json() as Promise<{ id: string }>;
      })());
    }
    // Poll each finished run twice (the second from memory), more runs than the cache holds.
    for (let round = 0; round < 2; round++) {
      const window = new Map((await full()).map((r) => [r.id, r]));
      for (const r of runs) assert.deepEqual(await api("GET", `/v2/agents/poll/runs/${r.id}`), window.get(r.id), `round ${round} ${r.id}`);
    }
    // A usage rewrite after the run ended (the settlement outbox) is served on the next poll.
    const target = runs[19]!.id;
    await api("GET", `/v2/agents/poll/runs/${target}`);
    assert.equal((await api("POST", `/__test/run-state/${agent.id}/settle`, { runId: target, costUsd: 0.25 })).ok, true);
    const polled = await api("GET", `/v2/agents/poll/runs/${target}`);
    assert.equal(polled.usage.costUsd, 0.25);
    assert.deepEqual(polled, (await full()).find((r) => r.id === target));
    // By idempotency key, the same record.
    const byKey = await api("GET", `/v2/agents/poll/runs/poll-19?by=idempotency-key`);
    assert.deepEqual(byKey, polled);
    // Unknown ids keep their errors.
    const missing = await fetch(`${base}/v2/agents/poll/runs/run_nope`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "run_not_found");
  });
});
