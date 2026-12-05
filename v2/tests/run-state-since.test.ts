/**
 * AgentDO.getRunState({ since }) returns only the runs changed since a version (compared in memory with what the
 * object saw last; nothing is written), and the facades' streams merge that into the window they hold
 * (compat/run-state-reader.ts). Every change must show: a new run, a run ending, an input
 * asked and answered, and a usage rewrite after the run ended (the settlement outbox), which the merged window must
 * reflect exactly as a full read does.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { runStateReader, type RunStateSource } from "../worker/src/compat/run-state-reader.ts";
import type { RunStateRead } from "../worker/src/agent/runs.ts";
import type { RunRecord } from "../worker/src/types.ts";

const ADMIN_SECRET = "test-admin-secret-run-state-since";
const run = (id: string, status = "completed", text = id) => ({ id, status, text }) as unknown as RunRecord;

test("the reader merges deltas into the window it holds", async () => {
  const calls: Array<string | undefined> = [];
  const answers: RunStateRead[] = [
    { cursor: 1, activeRunId: null, runs: [run("a"), run("b")], version: "g:5" },
    { cursor: 2, activeRunId: null, runs: [run("b", "completed", "b2"), run("c", "running")], version: "g:7", ids: ["a", "b", "c"] },
    { cursor: 3, activeRunId: null, runs: [run("c")], version: "g:8", ids: ["b", "c"] },
  ];
  const source: RunStateSource = { getRunState: async (opts) => { calls.push(opts?.since); return answers.shift()!; } };
  const read = runStateReader(source);
  assert.deepEqual((await read()).runs.map((r) => r.id), ["a", "b"]);
  const second = await read();
  assert.deepEqual(second.runs.map((r) => `${r.id}:${r.text}`), ["a:a", "b:b2", "c:c"]);
  const third = await read();
  assert.deepEqual(third.runs.map((r) => `${r.id}:${r.status}`), ["b:completed", "c:completed"], "a left the window");
  assert.deepEqual(calls, [undefined, "g:5", "g:7"]);
});

test("an AgentDO on older code (no version) is read in full every time", async () => {
  const calls: Array<string | undefined> = [];
  const source: RunStateSource = { getRunState: async (opts) => { calls.push(opts?.since); return { cursor: 0, activeRunId: null, runs: [run("a")] }; } };
  const read = runStateReader(source);
  await read();
  await read();
  assert.deepEqual(calls, [undefined, undefined]);
});

test("a delta naming a run the reader does not hold is read again in full", async () => {
  const calls: Array<string | undefined> = [];
  const answers: RunStateRead[] = [
    { cursor: 1, activeRunId: null, runs: [run("a")], version: "g:1" },
    { cursor: 1, activeRunId: null, runs: [], version: "g:2", ids: ["a", "x"] },
    { cursor: 1, activeRunId: null, runs: [run("a"), run("x")], version: "g:2" },
  ];
  const read = runStateReader({ getRunState: async (opts) => { calls.push(opts?.since); return answers.shift()!; } });
  await read();
  assert.deepEqual((await read()).runs.map((r) => r.id), ["a", "x"]);
  assert.deepEqual(calls, [undefined, "g:1", undefined]);
});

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

describe("getRunState({ since }) in workerd", () => {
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
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-run-state-since-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-run-state-since-test",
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

  it("returns exactly the changed runs, and the merged window equals a full read after every change", async () => {
    const agent = await api("PUT", "/v2/agents/since", { model: "mock/echo", builtins: ["human"] });
    const state = (since?: string) => api("GET", `/__test/run-state/${agent.id}${since === undefined ? "" : `?since=${encodeURIComponent(since)}`}`) as Promise<RunStateRead>;
    const read = runStateReader({ getRunState: async (opts) => state(opts?.since) });
    const check = async (label: string) => {
      const merged = await read();
      const fresh = await state();
      assert.deepEqual(merged.runs, fresh.runs, `${label}: the merged window equals a full read`);
      return fresh;
    };

    const foreign = await state("zzzzzzzz:0");
    assert.equal(foreign.ids, undefined, "a version from another object generation is answered in full");
    const empty = await state();
    assert.equal(typeof empty.version, "string");
    assert.deepEqual(empty.runs, []);
    await check("no runs");

    const first = await api("POST", "/v2/agents/since/runs", { prompt: "one", wait: true });
    const v1 = (await check("one run")).version!;
    const unchanged = await state(v1);
    assert.deepEqual(unchanged.runs, [], "nothing changed since");
    assert.deepEqual(unchanged.ids, [first.id]);

    const asked = await api("POST", "/v2/agents/since/runs", { prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true });
    assert.equal(asked.status, "input_required");
    const afterAsk = await state(v1);
    assert.deepEqual(afterAsk.runs.map((r) => r.id), [asked.id], "only the new run");
    await check("a question asked");

    const v2 = (await state()).version!;
    await api("POST", `/v2/agents/since/inputs/${asked.inputs[0].id}`, { answer: "A" });
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      if ((await api("GET", `/v2/agents/since/runs/${asked.id}`)).status === "completed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const afterAnswer = await state(v2);
    assert.ok(afterAnswer.runs.some((r) => r.id === asked.id), "answering changed the run");
    assert.ok(!afterAnswer.runs.some((r) => r.id === first.id), "the untouched run is not sent");
    await check("answered and completed");

    const v3 = (await state()).version!;
    assert.equal((await api("POST", `/__test/run-state/${agent.id}/settle`, { runId: first.id, costUsd: 0.125 })).ok, true);
    const afterSettle = await state(v3);
    assert.deepEqual(afterSettle.runs.map((r) => r.id), [first.id], "a usage rewrite after the run ended is a change");
    const settled = await check("settled after it ended");
    assert.equal(settled.runs.find((r) => r.id === first.id)!.usage.costUsd, 0.125);
  });
});
