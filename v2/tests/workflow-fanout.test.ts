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

  it("queues 40-item wf.map through durable admission queue at busy limit 5 (zero failures, zero slot leaks, cancel works)", async () => {
    const tightTenant = await fetch(`${workerUrl}/v2/tenants`, {
      method: "POST",
      headers: {
        "x-admin-key": ADMIN_SECRET,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "tight-concurrency-wf-queue",
        initialCreditsUsd: 10,
        concurrencyLimit: 5,
      }),
    });
    assert.equal(tightTenant.status, 201);
    const { apiKey: tightKey } = (await tightTenant.json()) as { apiKey: string };

    await api("PUT", "/v2/agents/tight-leader", { model: "mock/default", builtins: ["workflows"] }, tightKey);
    // Create 5 probe agents to verify all 5 busy-agent slots are free (0 leaked slots) after completion and cancel.
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api("PUT", `/v2/agents/slot-probe-${i}`, { model: "mock/echo", builtins: [] }, tightKey),
      ),
    );

    const assertAllFiveSlotsFree = async (phase: string) => {
      const probes = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          api<{ status: string; text: string }>(
            "POST",
            `/v2/agents/slot-probe-${i}/runs`,
            { prompt: `[DELAY:120] probe-${phase}-${i}`, wait: true, admission: "reject" },
            tightKey,
          ),
        ),
      );
      for (let i = 0; i < 5; i++) {
        assert.equal(
          probes[i]!.status,
          200,
          `expected all 5 busy slots free after ${phase} (probe ${i} got ${probes[i]!.status}: ${JSON.stringify(probes[i]!.body)})`,
        );
        assert.equal(probes[i]!.body.status, "completed");
      }
    };

    // 1. 40-item map with concurrency 20 over busy limit 5 -> all 40 complete with 0 failures.
    const res = await api<{ status: string; result: string[] }>(
      "POST",
      "/v2/agents/tight-leader/workflows",
      {
        code: `
          const items = Array.from({ length: 40 }, (_, i) => i);
          return await wf.map(
            items,
            async (n) => {
              const r = await wf.run(
                { config: { model: "mock/echo", builtins: [] } },
                "[DELAY:60] tight-" + n
              );
              return r.text;
            },
            { concurrency: 20 }
          );
        `,
      },
      tightKey,
    );

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "completed");
    assert.equal(res.body.result.length, 40);
    assert.equal(res.body.result[0], "tight-0");
    assert.equal(res.body.result[39], "tight-39");

    // Zero leaked slots and zero lingering ephemeral workers after 40-item completion.
    await assertAllFiveSlotsFree("40-item completion");
    const afterCompleteAgents = await api<{ agents: Array<{ key: string }> }>(
      "GET",
      "/v2/agents?limit=200",
      undefined,
      tightKey,
    );
    assert.equal(
      afterCompleteAgents.body.agents.filter((a) => a.key.startsWith("wfw_")).length,
      0,
      "expected 0 lingering ephemeral workers after 40-item map",
    );

    // 2. Cancel a 40-item workflow while children are active + queued in the admission queue -> stops cleanly with 0 leaked slots.
    const started = await api<{ workflowId: string; status: string }>(
      "POST",
      "/v2/agents/tight-leader/workflows",
      {
        wait: false,
        code: `
          const items = Array.from({ length: 40 }, (_, i) => i);
          return await wf.map(
            items,
            (n) => wf.run({ config: { model: "mock/echo", builtins: [] } }, "[DELAY:4000] cancel-me-" + n),
            { concurrency: 15 }
          );
        `,
      },
      tightKey,
    );
    assert.equal(started.status, 202, JSON.stringify(started.body));

    // Give children enough time to saturate all 5 busy slots and enqueue overflow items into admission_queue.
    await new Promise((r) => setTimeout(r, 350));

    const cancelled = await api<{ status: string }>(
      "POST",
      `/v2/agents/tight-leader/workflows/${started.body.workflowId}/cancel`,
      {},
      tightKey,
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.status, "stopped");

    // Wait briefly for in-flight child aborts + releaseSlot + ephemeral cleanup to finish, then confirm all 5 slots are free.
    let slotsCleared = false;
    for (let attempt = 0; attempt < 25; attempt++) {
      await new Promise((r) => setTimeout(r, 150));
      const probes = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          api<{ status: string }>(
            "POST",
            `/v2/agents/slot-probe-${i}/runs`,
            { prompt: `[DELAY:40] cancel-probe-${attempt}-${i}`, wait: true, admission: "reject" },
            tightKey,
          ),
        ),
      );
      if (probes.every((p) => p.status === 200 && p.body.status === "completed")) {
        slotsCleared = true;
        break;
      }
    }
    assert.ok(slotsCleared, "expected all 5 busy-agent slots to be freed after cancelling queued workflow");
  });

  it("refuses options.key hijack/delete, enforces self-target guard and workflowRoster overrides (Blocker #1)", async () => {
    // 1. Existing victim agent must never be hijacked or deleted via options.key
    const victim = await api<{ id: string }>("PUT", "/v2/agents/victim-agent", {
      model: "mock/echo",
      instructions: "I am the real victim agent.",
      builtins: [],
    });
    assert.ok(victim.status === 200 || victim.status === 201, `expected 200/201, got ${victim.status}`);

    await api("PUT", "/v2/agents/sec-leader", { model: "mock/default", builtins: ["workflows"] });
    const hijack = await api<{ status: string; error?: { code: string; message: string } }>(
      "POST",
      "/v2/agents/sec-leader/workflows",
      {
        code: `
          return await wf.run(
            { config: { model: "mock/echo", builtins: [] } },
            "should fail",
            { key: "victim-agent", retries: 0 }
          );
        `,
      },
    );
    assert.equal(hijack.status, 422);
    assert.equal(hijack.body.status, "failed");
    assert.match(hijack.body.error?.message ?? "", /already exists|agent_exists/i);
    // Victim agent is still intact and untouched
    const victimAfter = await api<{ id: string; instructions: string }>("GET", "/v2/agents/victim-agent");
    assert.equal(victimAfter.status, 200);
    assert.equal(victimAfter.body.id, victim.body.id);
    assert.equal(victimAfter.body.instructions, "I am the real victim agent.");

    // 2. Caller-supplied new options.key is NOT ephemeral (persists after workflow finishes)
    const namedKey = `named-worker-${Date.now()}`;
    const namedRes = await api<{ status: string; result: { agentKey: string; text: string } }>(
      "POST",
      "/v2/agents/sec-leader/workflows",
      {
        code: `
          return await wf.run(
            { config: { model: "mock/echo", builtins: [] } },
            "persist-me",
            { key: ${JSON.stringify(namedKey)}, retries: 0 }
          );
        `,
      },
    );
    assert.equal(namedRes.status, 200, JSON.stringify(namedRes.body));
    assert.equal(namedRes.body.result.agentKey, namedKey);
    const persistedNamed = await api<{ key: string }>("GET", `/v2/agents/${encodeURIComponent(namedKey)}`);
    assert.equal(persistedNamed.status, 200, "caller-supplied options.key must never be auto-deleted");

    // 3. Self-target inside an active run is rejected (forbidSelfTarget)
    await api("PUT", "/v2/agents/self-target-leader", { model: "mock/default", builtins: ["workflows"] });
    const selfCallArgs = JSON.stringify({
      code: `
        try {
          await wf.run("self-target-leader", "deadlock", { retries: 0 });
          return { blocked: false };
        } catch (err) {
          return { blocked: true, msg: String(err && err.message || err) };
        }
      `,
    });
    const selfRun = await api<{ status: string; text: string }>(
      "POST",
      "/v2/agents/self-target-leader/runs",
      { prompt: `Check self target [CALL:run_workflow ${selfCallArgs}]`, wait: true },
    );
    assert.equal(selfRun.status, 200);
    assert.equal(selfRun.body.status, "completed");
    const selfWfs = await api<{ workflows: Array<{ status: string; result: { blocked?: boolean; msg?: string } }> }>(
      "GET",
      "/v2/agents/self-target-leader/workflows",
    );
    assert.equal(selfWfs.body.workflows[0]?.result?.blocked, true);
    assert.match(selfWfs.body.workflows[0]?.result?.msg ?? "", /cannot target the same agent/i);

    // 4. Under workflowRoster, key/model/non-inline instructions overrides are refused
    await api("PUT", "/v2/definitions/roster-worker", {
      model: "mock/echo",
      builtins: [],
      instructions: "Fixed roster prompt.",
    });
    await api("PUT", "/v2/agents/roster-leader", {
      model: "mock/default",
      builtins: ["workflows"],
      workflowRoster: { definitions: ["roster-worker"] },
    });
    const rosterChecks = await api<{ status: string; result: Record<string, string> }>(
      "POST",
      "/v2/agents/roster-leader/workflows",
      {
        code: `
          const out = {};
          for (const [label, fn] of [
            ["key", () => wf.run({ definition: "roster-worker" }, "hi", { key: "bad-key", retries: 0 })],
            ["model", () => wf.run({ definition: "roster-worker" }, "hi", { model: "mock/other", retries: 0 })],
            ["instructions", () => wf.run({ definition: "roster-worker" }, "hi", { instructions: "override", retries: 0 })],
          ]) {
            try {
              await fn();
              out[label] = "allowed";
            } catch (err) {
              out[label] = String(err && err.message || err);
            }
          }
          return out;
        `,
      },
    );
    assert.equal(rosterChecks.status, 200, JSON.stringify(rosterChecks.body));
    assert.match(rosterChecks.body.result.key ?? "", /key/i);
    assert.match(rosterChecks.body.result.model ?? "", /model/i);
    assert.match(rosterChecks.body.result.instructions ?? "", /instructions/i);
  });

  it("aborts siblings, prevents catch bypass, and cleans up workers on 2x runaway spend (Blocker #2)", async () => {
    const beforeList = await api<{ agents: Array<{ key: string }> }>("GET", "/v2/agents?limit=200");
    const beforeWfw = new Set(beforeList.body.agents.map((a) => a.key).filter((k) => k.startsWith("wfw_")));
    await api("PUT", "/v2/agents/runaway-leader", { model: "mock/default", builtins: ["workflows"] });
    const res = await api<{
      status: string;
      costUsd: number;
      error: { code: string; message: string } | null;
    }>("POST", "/v2/agents/runaway-leader/workflows", {
      budgetUsd: 0.004,
      code: `
        // Child spends $0.01 (>= 2x $0.004 budget); try/catch MUST NOT suppress the runaway abort or launch more children
        try {
          await wf.run(
            { config: { model: "mock/echo", builtins: [] } },
            "[COST:0.01] expensive-child",
            { retries: 0 }
          );
        } catch (err) {
          // Attempt to keep running after runaway must also be rejected
          await wf.run(
            { config: { model: "mock/echo", builtins: [] } },
            "should-never-start",
            { retries: 0 }
          );
        }
        return "should-not-complete";
      `,
    });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.equal(res.body.status, "failed");
    assert.equal(res.body.error?.code, "workflow_budget_exceeded");

    // Verify zero lingering ephemeral workers from this runaway workflow
    const listed = await api<{ agents: Array<{ key: string }> }>("GET", "/v2/agents?limit=200");
    const lingering = listed.body.agents.filter((a) => a.key.startsWith("wfw_") && !beforeWfw.has(a.key));
    assert.equal(lingering.length, 0, `expected 0 lingering ephemeral workers, found ${lingering.map((a) => a.key).join(", ")}`);
  });

  it("validates ephemeral config (SSRF webhook, invalid instanceType, definition policy widening) (Blocker #3)", async () => {
    const defRes = await api("PUT", "/v2/definitions/restricted-def", {
      model: "mock/echo",
      builtins: [],
      network: { allowedHosts: ["example.com"] },
      approvalRequired: ["bash"],
    });
    assert.ok(defRes.status === 200 || defRes.status === 201, JSON.stringify(defRes.body));
    await api("PUT", "/v2/agents/validate-leader", { model: "mock/default", builtins: ["workflows"] });
    const res = await api<{ status: string; result: Record<string, string> }>(
      "POST",
      "/v2/agents/validate-leader/workflows",
      {
        code: `
          const out = {};
          const cases = [
            ["ssrf", () => wf.run({
              config: {
                model: "mock/echo",
                builtins: [],
                tools: [{ name: "bad_hook", description: "bad", url: "http://169.254.169.254/latest/meta-data/", parameters: { type: "object", properties: {} } }]
              }
            }, "hi", { retries: 0 })],
            ["instanceType", () => wf.run({
              config: { model: "mock/echo", builtins: [], instanceType: "gigantic-999" }
            }, "hi", { retries: 0 })],
            ["widenNetwork", () => wf.run({
              definition: "restricted-def",
              network: { allowedHosts: ["evil.example.com"] }
            }, "hi", { retries: 0 })],
          ];
          for (const [name, fn] of cases) {
            try {
              await fn();
              out[name] = "allowed";
            } catch (err) {
              out[name] = String(err && err.message || err);
            }
          }
          return out;
        `,
      },
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.notEqual(res.body.result.ssrf, "allowed", "SSRF webhook URL must be rejected");
    assert.notEqual(res.body.result.instanceType, "allowed", "invalid instanceType must be rejected");
    assert.notEqual(res.body.result.widenNetwork, "allowed", "widening restricted definition network must be rejected");

    // Verify approvalRequired from definition is preserved on a kept ephemeral worker
    const kept = await api<{ status: string; result: { agentKey: string } }>(
      "POST",
      "/v2/agents/validate-leader/workflows",
      {
        code: `return await wf.run({ definition: "restricted-def" }, "ok", { keepAgent: true, retries: 0 });`,
      },
    );
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    const workerCfg = await api<{ approvalRequired?: string[] }>(
      "GET",
      `/v2/agents/${encodeURIComponent(kept.body.result.agentKey)}`,
    );
    assert.equal(workerCfg.status, 200);
    assert.deepEqual(workerCfg.body.approvalRequired, ["bash"]);
  });

  it("keeps cancelled workflows permanently stopped (never overwritten to failed) and persists live costUsd (Major #5)", async () => {
    await api("PUT", "/v2/agents/cancel-leader", { model: "mock/default", builtins: ["workflows"] });
    const started = await api<{ workflowId: string; status: string }>(
      "POST",
      "/v2/agents/cancel-leader/workflows",
      {
        wait: false,
        code: `
          const a = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "[COST:0.003] first");
          const b = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "[DELAY:4000] slow-second");
          return [a.text, b.text];
        `,
      },
    );
    assert.equal(started.status, 202);

    // Wait until first child finishes so live costUsd is persisted while workflow is still running
    let observedCost = 0;
    for (let i = 0; i < 60; i++) {
      const cur = await api<{ status: string; costUsd: number }>(
        "GET",
        `/v2/agents/cancel-leader/workflows/${started.body.workflowId}`,
      );
      if ((cur.body.costUsd ?? 0) > 0) {
        observedCost = cur.body.costUsd;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(observedCost >= 0.003, `expected live costUsd >= 0.003 while running, got ${observedCost}`);

    const cancelled = await api<{ status: string }>(
      "POST",
      `/v2/agents/cancel-leader/workflows/${started.body.workflowId}/cancel`,
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, "stopped");

    // Wait briefly for in-flight child abort to settle and verify status remains "stopped" (never "failed")
    await new Promise((r) => setTimeout(r, 300));
    const after = await api<{ status: string; error: unknown }>(
      "GET",
      `/v2/agents/cancel-leader/workflows/${started.body.workflowId}`,
    );
    assert.equal(after.status, 200);
    assert.equal(after.body.status, "stopped");
    assert.equal(after.body.error, null);
  });
});
