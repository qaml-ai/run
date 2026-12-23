/**
 * E2E tests for the native `/v2/swarms` batch/map API and the `builtins: ["swarm"]` leader tools
 * (`map_agents`, `run_agents`, `get_swarm_result`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-swarm-core";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

describe("Native /v2/swarms API and builtins: ['swarm'] leader tools", () => {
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
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-swarm-core-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-swarm-core-test",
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
            name: "swarm-core-agent-deletion",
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

    // Port 0: workerd binds a kernel-assigned port atomically and worker.url reports it. A port picked by a probe and
    // released before wrangler binds it can be handed to another listener first (miniflare's own loopback server binds
    // port 0 in this process): the test then talked to that server, got its plain-text "403 Forbidden", and every
    // swarm test was cancelled by the failed before hook.
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: 0 }, logLevel: "none" },
    });
    workerUrl = (await worker.url).origin;
    const deadline = Date.now() + 15_000;
    let health = "no response";
    let healthy = false;
    while (!healthy && Date.now() < deadline) {
      try {
        const res = await fetch(`${workerUrl}/healthz`);
        healthy = res.ok;
        if (healthy) break;
        health = `${res.status} ${(await res.text()).slice(0, 200)}`;
      } catch (err) {
        health = String(err);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!healthy) throw new Error(`worker at ${workerUrl} never became healthy (last: ${health})`);

    const tenant = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "swarm-core-tenant",
      initialCreditsUsd: 25,
    });
    tenantKey = tenant.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("runs a 100-item async /v2/swarms batch with pagination, item lookup, cost attribution, and idempotency", async () => {
    await api("PUT", "/v2/definitions/scorer", {
      model: "mock/echo",
      instructions: "Score the item.",
      builtins: [],
    });

    const inputs = Array.from({ length: 100 }, (_, i) => `[COST:0.001][DELAY:60] doc-${i}`);
    const created = await api<{ id: string; status: string; progress: { total: number } }>(
      "POST",
      "/v2/swarms",
      {
        target: { definition: "scorer" },
        items: inputs,
        concurrency: 25,
        idempotencyKey: "batch-100-v1",
        wait: false,
      },
    );
    assert.equal(created.status, 202, JSON.stringify(created.body));
    assert.equal(created.body.progress.total, 100);

    // Same idempotencyKey returns the exact same swarm id
    const dup = await api<{ id: string }>("POST", "/v2/swarms", {
      target: { definition: "scorer" },
      items: inputs,
      concurrency: 25,
      idempotencyKey: "batch-100-v1",
      wait: false,
    });
    assert.equal(dup.body.id, created.body.id);

    // Poll to completion
    type SwarmPage = {
      id: string;
      status: string;
      progress: { total: number; completed: number; failed: number };
      costUsd: number;
      items: Array<{ index: number; status: string; text: string }>;
      nextCursor: string | null;
    };
    let finished: SwarmPage | null = null;
    for (let i = 0; i < 120; i++) {
      const page = await api<SwarmPage>(
        "GET",
        `/v2/swarms/${created.body.id}?limit=40`,
      );
      if (page.body.status === "completed") {
        finished = page.body;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(finished, "expected 100-item swarm to complete");
    assert.equal(finished!.progress.completed, 100);
    assert.equal(finished!.progress.failed, 0);
    assert.ok(finished!.costUsd >= 0.099 && finished!.costUsd <= 0.11, `expected ~$0.10 total cost, got ${finished!.costUsd}`);
    assert.equal(finished!.items.length, 40);
    assert.ok(finished!.nextCursor);

    // Walk remaining pages
    const allItems: SwarmPage["items"] = [...finished!.items];
    let cursor: string | null = finished!.nextCursor;
    while (cursor) {
      const next: { status: number; body: { items: SwarmPage["items"]; nextCursor: string | null } } = await api(
        "GET",
        `/v2/swarms/${created.body.id}?limit=40&cursor=${encodeURIComponent(cursor)}`,
      );
      allItems.push(...next.body.items);
      cursor = next.body.nextCursor;
    }
    assert.equal(allItems.length, 100);
    assert.equal(allItems[0]!.text, "doc-0");
    assert.equal(allItems[99]!.text, "doc-99");

    // Single item endpoint
    const single = await api<{ index: number; status: string; text: string }>(
      "GET",
      `/v2/swarms/${created.body.id}/items/42`,
    );
    assert.equal(single.status, 200);
    assert.equal(single.body.index, 42);
    assert.equal(single.body.text, "doc-42");

    // List swarms
    const listed = await api<{ swarms: Array<{ id: string; status: string }> }>("GET", "/v2/swarms");
    assert.equal(listed.status, 200);
    assert.ok(listed.body.swarms.some((s) => s.id === created.body.id && s.status === "completed"));
  });

  it("cancels an in-flight swarm and enforces total swarm spendLimitUsd", async () => {
    const slow = await api<{ id: string }>("POST", "/v2/swarms", {
      target: { config: { model: "mock/echo", builtins: [] } },
      inputs: Array.from({ length: 12 }, (_, i) => `[DELAY:1500] slow-${i}`),
      concurrency: 2,
      wait: false,
    });
    assert.equal(slow.status, 202);
    const cancelled = await api<{ id: string; status: string }>("POST", `/v2/swarms/${slow.body.id}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, "cancelled");

    // Budget cap: 10 items * $0.005 with spendLimitUsd = $0.015 at concurrency 1 -> completes 3 items, skips remaining 7
    const budgeted = await api<{
      id: string;
      status: string;
      budgetExceeded: boolean;
      progress: { completed: number; skipped: number; failed: number; total: number };
      costUsd: number;
    }>("POST", "/v2/swarms", {
      target: { config: { model: "mock/echo", builtins: [] } },
      items: Array.from({ length: 10 }, (_, i) => `[COST:0.005] budgeted-${i}`),
      concurrency: 1,
      spendLimitUsd: 0.015,
      wait: true,
    });
    assert.equal(budgeted.status, 200, JSON.stringify(budgeted.body));
    assert.equal(budgeted.body.budgetExceeded, true);
    assert.equal(budgeted.body.progress.completed, 3);
    assert.equal(budgeted.body.progress.failed, 0);
    assert.equal(budgeted.body.progress.skipped, 7);
  });

  it("exposes builtins: ['swarm'] leader tools (map_agents, get_swarm_result, run_agents) with compact responses", async () => {
    await api("PUT", "/v2/definitions/long-worker", {
      model: "mock/echo",
      builtins: [],
    });
    await api("PUT", "/v2/agents/swarm-leader", {
      model: "mock/default",
      builtins: ["swarm"],
    });

    const bigPadding = "x".repeat(600);
    const mapArgs = JSON.stringify({
      target: { definition: "long-worker" },
      items: Array.from({ length: 30 }, (_, i) => `item-${i} ${bigPadding}`),
      concurrency: 15,
    });

    const run1 = await api<{
      id: string;
      status: string;
      text: string;
      toolCalls: Array<{ name: string; result?: string }>;
    }>("POST", "/v2/agents/swarm-leader/runs", {
      prompt: `Fan out [CALL:map_agents ${mapArgs}]`,
      wait: true,
    });
    assert.equal(run1.status, 200, JSON.stringify(run1.body));
    assert.equal(run1.body.status, "completed");
    assert.ok(run1.body.text.includes("item-0"));
    // Verify the tool response stays compact (<= 24,000 chars)
    const hist = await api<{ messages: Array<{ role: string; content: unknown }> }>(
      "GET",
      "/v2/agents/swarm-leader/history?limit=20",
    );
    const toolMsgs = hist.body.messages.filter((m) => m.role === "toolResult" || m.role === "tool");
    assert.ok(toolMsgs.length >= 1);
    const toolText = JSON.stringify(toolMsgs[toolMsgs.length - 1]!.content);
    assert.ok(toolText.length <= 25_000, `expected compact tool output <= 24k chars, got ${toolText.length}`);

    // Extract swarmId from the compact output and fetch a full item with get_swarm_result
    const match = /swm_[a-f0-9]+/.exec(toolText);
    assert.ok(match, `expected swarm id in tool output: ${toolText.slice(0, 500)}`);
    const swarmId = match![0];

    const run2 = await api<{ status: string; text: string }>("POST", "/v2/agents/swarm-leader/runs", {
      prompt: `Inspect [CALL:get_swarm_result {"swarmId":"${swarmId}","index":5}]`,
      wait: true,
    });
    assert.equal(run2.status, 200);
    assert.ok(run2.body.text.includes("item-5"));

    // Heterogeneous tasks with run_agents
    const runAgentsArgs = JSON.stringify({
      tasks: [
        { target: { definition: "long-worker" }, prompt: "task-alpha" },
        { target: { definition: "long-worker" }, prompt: "task-beta" },
      ],
      concurrency: 2,
    });
    const run3 = await api<{ status: string; text: string }>("POST", "/v2/agents/swarm-leader/runs", {
      prompt: `Run hetero [CALL:run_agents ${runAgentsArgs}]`,
      wait: true,
    });
    assert.equal(run3.status, 200);
    assert.ok(run3.body.text.includes("task-alpha"));
    assert.ok(run3.body.text.includes("task-beta"));
  });

  it("queues 40-item /v2/swarms through durable admission queue at busy limit 5 (zero failures, zero slot leaks, cancel works)", async () => {
    const tightTenant = await fetch(`${workerUrl}/v2/tenants`, {
      method: "POST",
      headers: {
        "x-admin-key": ADMIN_SECRET,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "tight-concurrency-swarm-queue",
        initialCreditsUsd: 10,
        concurrencyLimit: 5,
      }),
    });
    assert.equal(tightTenant.status, 201);
    const { apiKey: tightKey } = (await tightTenant.json()) as { apiKey: string };

    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api("PUT", `/v2/agents/swarm-probe-${i}`, { model: "mock/echo", builtins: [] }, tightKey),
      ),
    );

    const res = await api<{
      status: string;
      progress: { total: number; completed: number; failed: number };
    }>(
      "POST",
      "/v2/swarms",
      {
        target: { config: { model: "mock/echo", builtins: [] } },
        items: Array.from({ length: 40 }, (_, i) => `[DELAY:60] batch-tight-${i}`),
        concurrency: 20,
        wait: true,
      },
      tightKey,
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "completed");
    assert.equal(res.body.progress.completed, 40);
    assert.equal(res.body.progress.failed, 0);

    // Verify all 5 busy-agent slots are free (zero leaked slots).
    const probesAfterDone = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api<{ status: string }>(
          "POST",
          `/v2/agents/swarm-probe-${i}/runs`,
          { prompt: `[DELAY:100] done-probe-${i}`, wait: true, admission: "reject" },
          tightKey,
        ),
      ),
    );
    for (let i = 0; i < 5; i++) {
      assert.equal(probesAfterDone[i]!.status, 200, JSON.stringify(probesAfterDone[i]!.body));
      assert.equal(probesAfterDone[i]!.body.status, "completed");
    }

    // Cancel an async 40-item swarm while children are active + queued in the admission queue -> 0 leaked slots.
    const started = await api<{ id: string; status: string }>(
      "POST",
      "/v2/swarms",
      {
        target: { config: { model: "mock/echo", builtins: [] } },
        items: Array.from({ length: 40 }, (_, i) => `[DELAY:4000] swarm-cancel-${i}`),
        concurrency: 15,
        wait: false,
      },
      tightKey,
    );
    assert.equal(started.status, 202, JSON.stringify(started.body));

    await new Promise((r) => setTimeout(r, 350));

    const cancelled = await api<{ status: string }>(
      "POST",
      `/v2/swarms/${started.body.id}/cancel`,
      {},
      tightKey,
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.status, "cancelled");

    let slotsCleared = false;
    for (let attempt = 0; attempt < 25; attempt++) {
      await new Promise((r) => setTimeout(r, 150));
      const probes = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          api<{ status: string }>(
            "POST",
            `/v2/agents/swarm-probe-${i}/runs`,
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
    assert.ok(slotsCleared, "expected all 5 busy-agent slots to be freed after cancelling queued swarm");
  });

  it("redacts tool/MCP headers on GET /v2/swarms/:id, enforces upfront validation/funding with zero phantom rows, cleans up failed workers, rejects leader self-target, and supports DELETE (review2 #1751)", async () => {
    // 1. Secret header sealing & redaction (Blocker #1)
    const secretSwarm = await api<{
      id: string;
      status: string;
      target?: { config?: { tools?: Array<{ headers?: Record<string, string> }>; mcpServers?: Array<{ headers?: Record<string, string> }> } };
    }>("POST", "/v2/swarms", {
      target: {
        config: {
          model: "mock/echo",
          builtins: [],
          tools: [
            {
              name: "ext_hook",
              description: "External hook",
              url: "https://example.com/hook",
              headers: { Authorization: "Bearer super-secret-tool-token" },
              parameters: { type: "object", properties: {} },
            },
          ],
          mcpServers: [
            {
              name: "ext_mcp",
              url: "https://example.com/mcp",
              headers: { "X-Api-Key": "super-secret-mcp-key" },
            },
          ],
        },
      },
      items: ["redact-check"],
      wait: true,
    });
    assert.equal(secretSwarm.status, 200, JSON.stringify(secretSwarm.body));
    const fetched = await api<Record<string, unknown>>("GET", `/v2/swarms/${secretSwarm.body.id}`);
    assert.equal(fetched.status, 200);
    const fetchedJson = JSON.stringify(fetched.body);
    assert.ok(!fetchedJson.includes("super-secret-tool-token"), "tool auth header must be redacted on GET /v2/swarms/:id");
    assert.ok(!fetchedJson.includes("super-secret-mcp-key"), "MCP auth header must be redacted on GET /v2/swarms/:id");
    assert.equal(
      (fetched.body as { target?: { config?: { tools?: Array<{ headers?: Record<string, string> }> } } }).target?.config?.tools?.[0]?.headers?.Authorization,
      "***",
    );

    // 2. Ephemeral worker cleanup on item failure (Blocker #2)
    const beforeAgents = await api<{ agents: Array<{ key: string }> }>("GET", "/v2/agents?limit=200");
    const beforeSwm = new Set(beforeAgents.body.agents.map((a) => a.key).filter((k) => k.startsWith("swm_")));
    const failSwarm = await api<{ id: string; status: string; progress: { failed: number } }>(
      "POST",
      "/v2/swarms",
      {
        target: { config: { model: "mock/echo", builtins: [] } },
        items: ["[FAIL:deliberate-worker-crash]"],
        wait: true,
      },
    );
    assert.equal(failSwarm.status, 200, JSON.stringify(failSwarm.body));
    assert.equal(failSwarm.body.progress.failed, 1);
    const afterAgents = await api<{ agents: Array<{ key: string }> }>("GET", "/v2/agents?limit=200");
    const leaked = afterAgents.body.agents.filter((a) => a.key.startsWith("swm_") && !beforeSwm.has(a.key));
    assert.equal(leaked.length, 0, `expected 0 leaked ephemeral workers after item failure, got ${leaked.map((a) => a.key).join(", ")}`);

    // 3. Upfront validation & wait:true > 250 cap leave ZERO phantom rows in swarms_index (Blocker #3)
    const beforeList = await api<{ swarms: Array<{ id: string }> }>("GET", "/v2/swarms?limit=100");
    const beforeCount = beforeList.body.swarms.length;

    for (const request of [
      { target: { config: { model: "openai/gpt-5-nano" } }, items: ["x"] },
      { items: [{ prompt: "x", target: { definition: "scorer", model: "openai/gpt-5-nano" } }] },
    ]) {
      const retired = await api<{ error: { code: string; replacement: string } }>("POST", "/v2/swarms", request);
      assert.equal(retired.status, 400);
      assert.equal(retired.body.error.code, "model_retired");
      assert.equal(retired.body.error.replacement, "openai/gpt-6-luna");
    }

    const badProviders = await api("POST", "/v2/swarms", {
      target: { config: { model: "mock/echo", webProviders: { order: ["unknown"] } } },
      items: ["x"],
    });
    assert.equal(badProviders.status, 400);

    const badConcurrency = await api<{ error?: { code: string } }>("POST", "/v2/swarms", {
      target: { config: { model: "mock/echo", builtins: [] } },
      items: ["x"],
      concurrency: 999,
      idempotencyKey: "bad-conc-should-not-stick",
    });
    assert.equal(badConcurrency.status, 400);

    const badSsrf = await api<{ error?: { code: string } }>("POST", "/v2/swarms", {
      target: {
        config: {
          model: "mock/echo",
          builtins: [],
          tools: [{ name: "bad", description: "bad", url: "http://169.254.169.254/latest", parameters: { type: "object", properties: {} } }],
        },
      },
      items: ["x"],
    });
    assert.equal(badSsrf.status, 400);

    const tooLargeSync = await api<{ error?: { code: string } }>("POST", "/v2/swarms", {
      target: { config: { model: "mock/echo", builtins: [] } },
      items: Array.from({ length: 251 }, (_, i) => `item-${i}`),
      wait: true,
    });
    assert.equal(tooLargeSync.status, 400);

    const afterBadList = await api<{ swarms: Array<{ id: string }> }>("GET", "/v2/swarms?limit=100");
    assert.equal(afterBadList.body.swarms.length, beforeCount, "invalid POST /v2/swarms must leave zero phantom rows in swarms_index");

    // 4. Upfront funding guard on unfunded tenant returns 402 with zero swarm rows (Blocker #3)
    const brokeTenantRes = await fetch(`${workerUrl}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
      body: JSON.stringify({ name: "broke-swarm-tenant", initialCreditsUsd: 0 }),
    });
    assert.equal(brokeTenantRes.status, 201);
    const { apiKey: brokeKey } = (await brokeTenantRes.json()) as { apiKey: string };
    const unfunded = await api<{ error?: { code: string } }>(
      "POST",
      "/v2/swarms",
      {
        target: { config: { model: "openai/gpt-6-luna", builtins: [] } },
        items: ["should-fail-402"],
      },
      brokeKey,
    );
    assert.equal(unfunded.status, 402, JSON.stringify(unfunded.body));
    const brokeSwarms = await api<{ swarms: unknown[] }>("GET", "/v2/swarms", undefined, brokeKey);
    assert.equal(brokeSwarms.body.swarms.length, 0, "unfunded 402 must not create any swarm index row");

    // 5. Leader map_agents targeting itself is rejected cleanly without deadlocking (Major #4)
    await api("PUT", "/v2/agents/self-swarm-leader", {
      model: "mock/default",
      builtins: ["swarm"],
    });
    const selfCall = JSON.stringify({
      target: "self-swarm-leader",
      items: ["deadlock-attempt"],
    });
    const selfRun = await api<{ status: string; text: string }>(
      "POST",
      "/v2/agents/self-swarm-leader/runs",
      { prompt: `Try self [CALL:map_agents ${selfCall}]`, wait: true },
    );
    assert.equal(selfRun.status, 200);
    assert.equal(selfRun.body.status, "completed");
    assert.match(selfRun.body.text, /workflow_reentrant_agent|cannot target the same agent|failed/i);

    // 6. DELETE /v2/swarms/:swarmId wipes Swarm DO storage and removes from swarms_index (Major #5)
    const delRes = await api<{ deleted: boolean; id: string }>("DELETE", `/v2/swarms/${secretSwarm.body.id}`);
    assert.equal(delRes.status, 200, JSON.stringify(delRes.body));
    assert.equal(delRes.body.deleted, true);
    const afterDel = await api("GET", `/v2/swarms/${secretSwarm.body.id}`);
    assert.equal(afterDel.status, 404);
  });

  it("resolves swarm leader tools cleanly in codemode at N=100 with all structured outputs inline in 1 turn (no throw, no fallback fetches)", async () => {
    const workerSchema = {
      type: "object",
      properties: {
        id: { type: "string" },
        buggy: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["id", "buggy", "reason"],
      additionalProperties: false,
    };

    await api("PUT", "/v2/definitions/cm-reviewer", {
      model: "mock/default",
      builtins: [],
      spendLimitUsd: 0.05,
    });
    await api("PUT", "/v2/agents/cm-swarm-leader", {
      model: "mock/default",
      builtins: ["swarm", "codemode", "files"],
      spendLimitUsd: 2.0,
    });

    // 100 structured items matching P2 N=100 (~150-byte JSON each = ~15 KB of outputs).
    const items = Array.from({ length: 100 }, (_, i) => {
      const id = `fn_${String(i).padStart(3, "0")}`;
      const buggy = i % 3 === 0;
      const ans = JSON.stringify({
        id,
        buggy,
        reason: buggy
          ? `Off-by-one bug in loop boundary for ${id}: upper bound skips final element in sequence.`
          : `Implementation of ${id} matches docstring specification with correct bounds and return value.`,
      });
      return `[JSON:${ans}] Review ${id}`;
    });

    // 1. Single codemode call: tools.map_agents resolves directly to an object (never throws) with all 100 .output values inline.
    const script = [
      `const items = ${JSON.stringify(items)};`,
      `const res = await tools.map_agents({`,
      `  target: { definition: "cm-reviewer" },`,
      `  items,`,
      `  concurrency: 50,`,
      `  outputSchema: ${JSON.stringify(workerSchema)},`,
      `});`,
      `if (typeof res !== "object" || res === null) throw new Error("expected object, got " + typeof res);`,
      `const missing = res.results.filter((r) => !r.output || typeof r.output.buggy !== "boolean").length;`,
      `const buggyCount = res.results.filter((r) => r.output && r.output.buggy === true).length;`,
      `const cleanCount = res.results.filter((r) => r.output && r.output.buggy === false).length;`,
      `return JSON.stringify({`,
      `  swarmId: res.swarmId,`,
      `  total: res.results.length,`,
      `  missing,`,
      `  buggyCount,`,
      `  cleanCount,`,
      `  compacted: Boolean(res.compacted),`,
      `  omitted: res.omittedResults ?? 0,`,
      `});`,
    ].join("\n");

    const escapedCallArgs = JSON.stringify({ code: script }).replaceAll("[JSON:", "\\u005bJSON:");
    const cmRun = await api<{
      id: string;
      status: string;
      text: string;
      toolCalls: Array<{ id: string; name: string; ok: boolean }>;
    }>("POST", "/v2/agents/cm-swarm-leader/runs", {
      prompt: `Run swarm in codemode [CALL:codemode ${escapedCallArgs}]`,
      wait: true,
    });
    assert.equal(cmRun.status, 200, JSON.stringify(cmRun.body));
    assert.equal(cmRun.body.status, "completed");
    assert.equal(cmRun.body.toolCalls.length, 1, `expected 1 codemode turn, got ${JSON.stringify(cmRun.body.toolCalls)}`);
    assert.equal(cmRun.body.toolCalls[0]!.name, "codemode");
    assert.equal(
      cmRun.body.toolCalls[0]!.ok,
      true,
      `codemode tools.map_agents must succeed without throwing; text=${cmRun.body.text.slice(0, 600)}`,
    );

    const hist = await api<{
      messages: Array<{
        role: string;
        content: { text?: string; isError?: boolean; nestedCalls?: Array<{ name: string; isError?: boolean }> };
      }>;
    }>("GET", "/v2/agents/cm-swarm-leader/history?limit=20");
    const toolMsg = hist.body.messages.findLast((m) => m.role === "tool" || m.role === "toolResult");
    assert.ok(toolMsg, "expected codemode tool result in history");
    assert.notEqual(toolMsg!.content.isError, true, `codemode result failed: ${toolMsg!.content.text?.slice(0, 600)}`);
    const nested = toolMsg!.content.nestedCalls ?? [];
    assert.equal(nested.filter((n) => n.name === "map_agents").length, 1);
    assert.equal(nested.filter((n) => n.name === "get_swarm_result").length, 0, "no fallback get_swarm_result calls should be needed");

    const outMatch = /\{"swarmId":"swm_[a-f0-9]+".*\}/.exec(toolMsg!.content.text ?? "");
    assert.ok(outMatch, `expected JSON summary in codemode output: ${(toolMsg!.content.text ?? "").slice(0, 600)}`);
    const summary = JSON.parse(outMatch![0]) as {
      swarmId: string;
      total: number;
      missing: number;
      buggyCount: number;
      cleanCount: number;
      compacted: boolean;
      omitted: number;
    };
    assert.equal(summary.total, 100);
    assert.equal(summary.missing, 0, "all 100 items must include structured .output directly in map_agents");
    assert.equal(summary.buggyCount, 34);
    assert.equal(summary.cleanCount, 66);
    assert.equal(summary.compacted, false);
    assert.equal(summary.omitted, 0);

    // 2. tools.get_swarm_result (single item + paginated with numeric cursor & limit=100) and tools.run_agents resolve cleanly in codemode.
    const followScript = [
      `const one = await tools.get_swarm_result({ swarmId: ${JSON.stringify(summary.swarmId)}, index: 7 });`,
      `const page = await tools.get_swarm_result({ swarmId: ${JSON.stringify(summary.swarmId)}, cursor: 0, limit: 100 });`,
      `const hetero = await tools.run_agents({ tasks: [{ target: { definition: "cm-reviewer" }, prompt: "hi-a" }, { target: { definition: "cm-reviewer" }, prompt: "hi-b" }], concurrency: 2 });`,
      `return JSON.stringify({ oneIdx: one.index, oneId: one.output && one.output.id, pageCount: page.items.length, nextCursor: page.nextCursor, heteroCount: hetero.results.length });`,
    ].join("\n");
    const followRun = await api<{
      status: string;
      text: string;
      toolCalls: Array<{ name: string; ok: boolean }>;
    }>("POST", "/v2/agents/cm-swarm-leader/runs", {
      prompt: `Verify get_swarm_result and run_agents [CALL:codemode ${JSON.stringify({ code: followScript })}]`,
      wait: true,
    });
    assert.equal(followRun.status, 200, JSON.stringify(followRun.body));
    assert.equal(followRun.body.toolCalls[0]?.ok, true, `follow-up codemode failed: ${followRun.body.text.slice(0, 600)}`);
    const followHist = await api<{
      messages: Array<{ role: string; content: { text?: string; isError?: boolean } }>;
    }>("GET", "/v2/agents/cm-swarm-leader/history?limit=10");
    const followTool = followHist.body.messages.findLast((m) => m.role === "tool" || m.role === "toolResult");
    const followJson = JSON.parse(/\{"oneIdx":.*\}/.exec(followTool!.content.text ?? "")?.[0] ?? "{}") as {
      oneIdx: number;
      oneId: string;
      pageCount: number;
      nextCursor: string | null;
      heteroCount: number;
    };
    assert.equal(followJson.oneIdx, 7);
    assert.equal(followJson.oneId, "fn_007");
    assert.equal(followJson.pageCount, 100);
    assert.equal(followJson.nextCursor, null);
    assert.equal(followJson.heteroCount, 2);

    // 3. Direct map_agents at N=100 structured outputs stays <= 24,000 chars AND preserves all 100 .output objects.
    await api("PUT", "/v2/agents/direct-swarm-leader-100", {
      model: "mock/default",
      builtins: ["swarm"],
      spendLimitUsd: 2.0,
    });
    const directArgs = JSON.stringify({
      target: { definition: "cm-reviewer" },
      items,
      concurrency: 50,
      outputSchema: workerSchema,
    }).replaceAll("[JSON:", "\\u005bJSON:");
    const directRun = await api<{ status: string }>("POST", "/v2/agents/direct-swarm-leader-100/runs", {
      prompt: `Direct fan-out [CALL:map_agents ${directArgs}]`,
      wait: true,
    });
    assert.equal(directRun.status, 200);
    assert.equal(directRun.body.status, "completed");
    const directHist = await api<{
      messages: Array<{ role: string; content: { text?: string } }>;
    }>("GET", "/v2/agents/direct-swarm-leader-100/history?limit=10");
    const directTool = directHist.body.messages.findLast((m) => m.role === "tool" || m.role === "toolResult");
    const directText = directTool?.content.text ?? "";
    assert.ok(directText.length <= 24_000, `direct map_agents text must stay <= 24,000 chars, got ${directText.length}`);
    const directParsed = JSON.parse(directText) as { results: Array<{ output?: { id?: string } }>; compacted?: boolean };
    assert.equal(directParsed.results.length, 100);
    assert.equal(
      directParsed.results.filter((r) => Boolean(r.output?.id)).length,
      100,
      "direct map_agents at N=100 must keep all 100 structured .output objects by stripping ephemeral metadata first",
    );
  });
});
