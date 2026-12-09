/**
 * E2E tests for camelRun v2's core workflow fan-out engine (`wf.run`, `wf.map`, `wf.phase`,
 * bounded `wf.parallel`, background `run_workflow`, automatic child retries, budget pause/resume,
 * `workflowRoster`, and busy-agent limit backpressure).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-workflow-fanout";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("Workflow fan-out engine (wf.run, wf.map, wf.phase, background workflows)", () => {
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let workerUrl = "";
  let tempDir = "";
  let tenantKey = "";

  const api = async <T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    key = tenantKey,
  ): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${workerUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-workflow-fanout-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-workflow-fanout-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "",
          DEFAULT_MODEL: "mock/default",
        },
        r2_buckets: [
          { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
          { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
        ],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        workflows: [
          {
            name: "wf-fanout-agent-deletion",
            binding: "AGENT_DELETION_WORKFLOW",
            class_name: "AgentDeletionWorkflow",
          },
        ],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );

    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }

    const tenant = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "wf-fanout-tenant",
      initialCreditsUsd: 25,
    });
    tenantKey = tenant.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("fans out 100 items in parallel with wf.map(concurrency: 25), cleans up ephemeral workers, and replays idempotently", async () => {
    await api("PUT", "/v2/definitions/classifier", {
      model: "mock/echo",
      instructions: "Classify the input.",
      builtins: [],
    });
    await api("PUT", "/v2/agents/orchestrator", {
      model: "mock/default",
      builtins: ["workflows"],
    });

    const schema = {
      type: "object",
      required: ["label"],
      properties: { label: { type: "string" } },
    };

    // Prove real parallel overlap: 8 items * 1000ms delay = >=8000ms sum of durations, much less wall time at concurrency 8.
    const tOverlap0 = Date.now();
    const overlap = await api<{
      status: string;
      result: Array<{ text: string; startedAt: number; endedAt: number; durationMs: number }>;
    }>(
      "POST",
      "/v2/agents/orchestrator/workflows",
      {
        code: `
          const items = Array.from({ length: 8 }, (_, i) => i);
          return await wf.map(
            items,
            async (n) => {
              const s = Date.now();
              const r = await wf.run({ definition: "classifier" }, "[DELAY:1000] ov-" + n);
              const e = Date.now();
              return { text: r.text, startedAt: s, endedAt: e, durationMs: e - s };
            },
            { concurrency: 8 }
          );
        `,
      },
    );
    const overlapWallMs = Date.now() - tOverlap0;
    assert.equal(overlap.status, 200);
    assert.equal(overlap.body.result.length, 8);
    const sumDurationMs = overlap.body.result.reduce((acc, r) => acc + r.durationMs, 0);
    // Compute max simultaneous overlap across intervals to prove genuine concurrency > 1.
    const points: Array<[number, number]> = [];
    for (const r of overlap.body.result) {
      points.push([r.startedAt, 1], [r.endedAt, -1]);
    }
    points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0;
    let maxConcurrent = 0;
    for (const [, delta] of points) {
      cur += delta;
      if (cur > maxConcurrent) maxConcurrent = cur;
    }
    assert.ok(maxConcurrent >= 4, `expected >= 4 overlapping child runs, measured maxConcurrent=${maxConcurrent}`);
    assert.ok(
      overlapWallMs < sumDurationMs * 0.6,
      `expected parallel wall time (${overlapWallMs}ms) well below sum of item durations (${sumDurationMs}ms)`,
    );

    const code = `
      const items = Array.from({ length: 100 }, (_, i) => i);
      const out = await wf.map(
        items,
        async (n) => {
          const r = await wf.run(
            { definition: "classifier" },
            "[COST:0.001][JSON:{\\"label\\":\\"item-" + n + "\\"}] classify " + n,
            { outputSchema: ${JSON.stringify(schema)} }
          );
          return r.output.label;
        },
        { concurrency: 25 }
      );
      return out;
    `;

    const res = await api<{
      workflowId: string;
      status: string;
      result: string[];
      stepsExecuted: number;
      cachedSteps: number;
      costUsd: number;
    }>("POST", "/v2/agents/orchestrator/workflows", {
      name: "Classify 100",
      code,
      idempotencyKey: "fanout-100-v1",
      wait: true,
    });

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "completed");
    assert.equal(res.body.result.length, 100);
    assert.equal(res.body.result[0], "item-0");
    assert.equal(res.body.result[99], "item-99");
    assert.equal(res.body.stepsExecuted, 100);
    assert.equal(res.body.cachedSteps, 0);
    assert.ok(res.body.costUsd >= 0.099 && res.body.costUsd <= 0.11, `expected ~$0.10 cost, got ${res.body.costUsd}`);

    // Ephemeral workers were cleaned up after caching.
    const listed = await api<{ agents: Array<{ key: string }> }>("GET", "/v2/agents?limit=200");
    const lingering = listed.body.agents.filter((a) => a.key?.startsWith("wfw_"));
    assert.equal(lingering.length, 0, `expected 0 lingering ephemeral workers, found ${lingering.length}`);

    // Rerunning with the same idempotencyKey replays all 100 steps from cache without starting new child runs.
    const replay = await api<{
      status: string;
      result: string[];
      stepsExecuted: number;
      cachedSteps: number;
    }>("POST", "/v2/agents/orchestrator/workflows", {
      code,
      idempotencyKey: "fanout-100-v1",
      wait: true,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.status, "completed");
    assert.equal(replay.body.stepsExecuted, 0);
    assert.equal(replay.body.cachedSteps, 100);
    assert.deepEqual(replay.body.result, res.body.result);
  });

  it("supports keepAgent: true, minimal default worker builtins (no parent bloat), declared phases + wf.phase events, and auto-closes phases on failure", async () => {
    await api("PUT", "/v2/agents/phase-leader", {
      model: "mock/default",
      instructions: "Leader instructions that children must not inherit.",
      builtins: ["workflows", "files", "bash"],
    });

    // 1. Successful phased workflow + keepAgent: true + inline config omits builtins (must default to [], not inherit leader's)
    const okRes = await api<{ workflowId: string; status: string; result: { agentKey: string; text: string } }>(
      "POST",
      "/v2/agents/phase-leader/workflows",
      {
        name: "Two-phase pipeline",
        description: "Test phases and keepAgent",
        phases: [
          { id: "wrph_gather", name: "gather", description: "Gather input" },
          { id: "wrph_summarize", name: "summarize", description: "Summarize" },
        ],
        code: `
          const a = await wf.phase("gather", () =>
            wf.run({ config: { model: "mock/echo" } }, "kept worker", { keepAgent: true })
          );
          const b = await wf.phase("summarize", () => ({ agentKey: a.agentKey, text: a.text }));
          return b;
        `,
      },
    );
    assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
    assert.equal(okRes.body.status, "completed");
    assert.ok(okRes.body.result.agentKey);
    // Kept agent still exists and did NOT inherit leader's builtins or instructions
    const kept = await api<{ builtins: string[]; instructions: string }>(
      "GET",
      `/v2/agents/${encodeURIComponent(okRes.body.result.agentKey)}`,
    );
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body.builtins, [], "ephemeral inline worker must default to minimal builtins: []");
    assert.equal(kept.body.instructions, "", "ephemeral inline worker must not inherit leader instructions");

    // 2. Failing workflow inside an open phase must still emit workflow_phase_ended before workflow_status_ended.
    const failRes = await api<{ workflowId: string; status: string; error: { code: string } }>(
      "POST",
      "/v2/agents/phase-leader/workflows",
      {
        name: "Failing phase",
        phases: [{ id: "wrph_boom", name: "boom" }],
        code: `
          return await wf.phase("boom", async () => {
            throw new Error("kaboom inside phase");
          });
        `,
      },
    );
    assert.equal(failRes.status, 422);
    assert.equal(failRes.body.status, "failed");

    const evs = await api<{ events: Array<{ type: string; data: Record<string, unknown> }> }>(
      "GET",
      "/v2/agents/phase-leader/events?limit=200",
    );
    const boomEvents = evs.body.events.filter((e) => e.data.workflowId === failRes.body.workflowId);
    const boomTypes = boomEvents.map((e) => e.type);
    const idxStart = boomTypes.indexOf("workflow_phase_started");
    const idxEnd = boomTypes.indexOf("workflow_phase_ended");
    const idxEnded = boomTypes.indexOf("workflow_status_ended");
    assert.ok(idxStart >= 0 && idxEnd > idxStart && idxEnded > idxEnd, `expected phase closed before end: ${JSON.stringify(boomTypes)}`);
  });

  it("retries a failed child once automatically and throws a catchable error if all retries fail", async () => {
    await api("PUT", "/v2/agents/retry-leader", { model: "mock/default", builtins: ["workflows"] });

    const res = await api<{ workflowId: string; status: string; result: { caught: boolean; msg: string; sibling: string } }>(
      "POST",
      "/v2/agents/retry-leader/workflows",
      {
        code: `
          const [bad, good] = await wf.parallel([
            async () => {
              try {
                await wf.run({ config: { model: "mock/default", builtins: [] } }, "[FAIL:transient upstream]");
                return { caught: false, msg: "" };
              } catch (err) {
                return { caught: true, msg: String(err && err.message || err) };
              }
            },
            async () => {
              const r = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "sibling ok");
              return r.text;
            },
          ]);
          return { caught: bad.caught, msg: bad.msg, sibling: good };
        `,
      },
    );

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "completed");
    assert.equal(res.body.result.caught, true);
    assert.match(res.body.result.msg, /transient upstream/);
    assert.match(res.body.result.sibling, /sibling ok/);

    // Verify 2 attempts (attempt 0 + automatic retry attempt 1) were emitted for the failing child.
    const evs = await api<{ events: Array<{ type: string; data: Record<string, unknown> }> }>(
      "GET",
      "/v2/agents/retry-leader/events?limit=200",
    );
    const childStarts = evs.body.events.filter(
      (e) => e.type === "workflow_child_started" && e.data.workflowId === res.body.workflowId,
    );
    const failedChildAttempts = childStarts.filter((e) => e.data.attempt === 1);
    assert.equal(failedChildAttempts.length, 1, `expected 1 automatic retry attempt, got ${JSON.stringify(childStarts)}`);
  });

  it("enforces workflowRoster and supports background run_workflow (wait: false) + stop + wake turn", async () => {
    await api("PUT", "/v2/definitions/allowed-worker", { model: "mock/echo", builtins: [] });
    await api("PUT", "/v2/definitions/forbidden-worker", { model: "mock/echo", builtins: [] });
    await api("PUT", "/v2/agents/rostered-leader", {
      model: "mock/default",
      builtins: ["workflows"],
      workflowRoster: { definitions: ["allowed-worker"], inline: null },
    });

    // Disallowed definition is rejected with workflow_target_forbidden
    const denied = await api<{ status: string; error: { code: string; message: string } }>(
      "POST",
      "/v2/agents/rostered-leader/workflows",
      {
        code: `return await wf.run({ definition: "forbidden-worker" }, "nope");`,
      },
    );
    assert.equal(denied.status, 422);
    assert.match(denied.body.error.message, /workflowRoster/);

    // Background run_workflow called from inside a turn returns immediately and wakes the leader on completion.
    const runCall = JSON.stringify({
      wait: false,
      name: "BG job",
      code: `return await wf.run({ definition: "allowed-worker" }, "[DELAY:150] bg-answer");`,
    });
    const turn = await api<{ id: string; status: string; text: string }>(
      "POST",
      "/v2/agents/rostered-leader/runs",
      {
        prompt: `Start bg [CALL:run_workflow ${runCall}]`,
        wait: true,
      },
    );
    assert.equal(turn.status, 200, JSON.stringify(turn.body));
    assert.equal(turn.body.status, "completed");

    // Wait for background workflow + wake turn to finish
    let woke = false;
    for (let i = 0; i < 60; i++) {
      const hist = await api<{ messages: Array<{ role: string; content: unknown }> }>(
        "GET",
        "/v2/agents/rostered-leader/history?limit=50",
      );
      const texts = hist.body.messages.map((m) => JSON.stringify(m.content));
      if (texts.some((t) => t.includes("BG job") && t.includes("bg-answer"))) {
        woke = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(woke, "expected leader agent to receive a completion wake turn for the background workflow");

    // Start a slow background workflow and cancel it mid-flight via POST .../cancel
    const slow = await api<{ workflowId: string; status: string }>(
      "POST",
      "/v2/agents/rostered-leader/workflows",
      {
        wait: false,
        name: "Cancellable",
        code: `
          await wf.run({ definition: "allowed-worker" }, "[DELAY:3000] slow");
          return "should not finish";
        `,
      },
    );
    assert.equal(slow.status, 202);
    assert.equal(slow.body.status, "running");

    const cancelled = await api<{ workflowId: string; status: string }>(
      "POST",
      `/v2/agents/rostered-leader/workflows/${slow.body.workflowId}/cancel`,
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, "stopped");

    const list = await api<{ workflows: Array<{ workflowId: string; status: string }> }>(
      "GET",
      "/v2/agents/rostered-leader/workflows",
    );
    assert.equal(list.status, 200);
    assert.ok(list.body.workflows.some((w) => w.workflowId === slow.body.workflowId && w.status === "stopped"));
  });

  it("pauses a background workflow (idle) at budgetUsd and resumes it when budget is raised", async () => {
    await api("PUT", "/v2/agents/budget-leader", { model: "mock/default", builtins: ["workflows"] });

    const started = await api<{ workflowId: string; status: string }>(
      "POST",
      "/v2/agents/budget-leader/workflows",
      {
        wait: false,
        name: "Budgeted pipeline",
        budgetUsd: 0.005,
        pauseOnBudget: true,
        code: `
          const a = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "[COST:0.006] step1");
          const b = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "[COST:0.002] step2");
          return [a.text, b.text];
        `,
      },
    );
    assert.equal(started.status, 202);

    // Wait until workflow pauses in `idle` state after step1 exceeds $0.005
    let idleSeen = false;
    for (let i = 0; i < 60; i++) {
      const state = await api<{ status: string; costUsd: number }>(
        "GET",
        `/v2/agents/budget-leader/workflows/${started.body.workflowId}`,
      );
      if (state.body.status === "idle") {
        idleSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(idleSeen, "expected workflow to transition to status=idle when budgetUsd is reached");

    // Raise budget via resume endpoint and confirm step2 completes
    const resumed = await api<{ status: string }>(
      "POST",
      `/v2/agents/budget-leader/workflows/${started.body.workflowId}/resume`,
      { budgetUsd: 0.05 },
    );
    assert.equal(resumed.status, 200);

    let done: { status: string; result: string[]; costUsd: number } | null = null;
    for (let i = 0; i < 60; i++) {
      const state = await api<{ status: string; result: string[]; costUsd: number }>(
        "GET",
        `/v2/agents/budget-leader/workflows/${started.body.workflowId}`,
      );
      if (state.body.status === "completed") {
        done = state.body;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(done, "expected paused workflow to resume and complete after budget raise");
    assert.equal(done!.result.length, 2);
  });

  it("queues through busy-agent concurrency limit (limit=5 with 30 items -> zero failures)", async () => {
    const tightTenant = await fetch(`${workerUrl}/v2/tenants`, {
      method: "POST",
      headers: {
        "x-admin-key": ADMIN_SECRET,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "tight-concurrency-wf",
        initialCreditsUsd: 10,
        concurrencyLimit: 5,
      }),
    });
    assert.equal(tightTenant.status, 201);
    const { apiKey: tightKey } = (await tightTenant.json()) as { apiKey: string };

    await api("PUT", "/v2/agents/tight-leader", { model: "mock/default", builtins: ["workflows"] }, tightKey);
    const res = await api<{ status: string; result: string[] }>(
      "POST",
      "/v2/agents/tight-leader/workflows",
      {
        code: `
          const items = Array.from({ length: 30 }, (_, i) => i);
          return await wf.map(
            items,
            async (n) => {
              const r = await wf.run(
                { config: { model: "mock/echo", builtins: [] } },
                "[DELAY:80] tight-" + n
              );
              return r.text;
            },
            { concurrency: 15 }
          );
        `,
      },
      tightKey,
    );

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "completed");
    assert.equal(res.body.result.length, 30);
    assert.equal(res.body.result[0], "tight-0");
    assert.equal(res.body.result[29], "tight-29");
  });
});
