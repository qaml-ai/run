import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { createMcpClient, parseSseJsonMessages } from "./helpers/mcp-client.ts";

interface WorkerHandle {
  url: Promise<URL>;
  fetch: typeof fetch;
  dispose: () => Promise<void>;
}

async function startQueueWorker(
  t: { after: (fn: () => void | Promise<void>) => void },
  opts?: { persistDir?: string; autoDispose?: boolean },
): Promise<{ worker: WorkerHandle; configPath: string; origin: string; admin: string }> {
  const dir = mkdtempSync(join(tmpdir(), "admission-queue-test-"));
  const configPath = join(dir, "wrangler.json");
  const admin = "fixture-queue-admin";
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "admission-queue-test",
      main: fileURLToPath(new URL("./fixtures/admission-queue-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: admin,
        BUILDER_CUTOVER_CREDIT_TENANT_ID: "tnt_queue_text_1",
        VAULT_SECRET: "fixture-queue-vault-32-bytes-minimum!",
        DEFAULT_MODEL: "mock/default",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = (await unstable_startWorker({
    config: configPath,
    dev: {
      persist: opts?.persistDir ?? false,
      logLevel: "none",
    },
  })) as unknown as WorkerHandle;
  if (opts?.autoDispose !== false) {
    t.after(() => worker.dispose());
  }
  return { worker, configPath, origin: "https://queue.test", admin };
}

function makeHelpers(worker: WorkerHandle, origin: string) {
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const api = async (apiKey: string, path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => {
    const res = await fetcher(`${origin}${path}`, {
      method: init?.method ?? (init?.body !== undefined ? "POST" : "GET"),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...init?.headers,
        ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const fixture = async (tenantId: string, action: string, body: Record<string, unknown> = {}) => {
    const res = await fetcher(`${origin}/_queue_fixture/${tenantId}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const agentFixture = async (agentId: string, action: string, body: Record<string, unknown> = {}) => {
    const res = await fetcher(`${origin}/_agent_fixture/${agentId}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  return { fetcher, api, fixture, agentFixture };
}

async function pollUntilTerminal(
  api: ReturnType<typeof makeHelpers>["api"],
  apiKey: string,
  path: string,
  timeoutMs = 30_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await api(apiKey, path);
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.json)}`);
    if (res.json.status === "completed" || res.json.status === "failed" || res.json.status === "cancelled") {
      return res.json;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test("v3 session state follows a run waiting for a concurrency slot across REST and MCP", async t => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);
  const { apiKey, tenantId } = await CamelRun.createTenant({
    baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-state", initialCreditsUsd: 10,
  });
  assert.equal((await fixture(tenantId, "limit", { limit: 1 })).status, 200);
  const blocker = { runId: "hold", agentId: "agt-blocker", ttlMs: 60_000 };
  assert.equal((await fixture(tenantId, "acquire", blocker)).status, 200);
  const path = "/v3/sessions/chat";
  const session = await api(apiKey, "/v3/sessions", { body: { key: "chat", model: "mock/default" } });
  assert.equal(session.json.state, "idle");
  const run = await api(apiKey, path + "/runs", { body: { prompt: "hello", wait: false } });
  assert.equal(run.status, 202);
  assert.equal((await api(apiKey, path)).json.state, "queued");
  assert.equal((await api(apiKey, "/v3/sessions")).json.sessions[0].state, "queued");
  assert.equal((await api(apiKey, "/v3/sessions?state=queued")).json.sessions[0].id, session.json.id);
  for (const state of ["idle", "active", "waiting"]) {
    assert.deepEqual((await api(apiKey, "/v3/sessions?state=" + state)).json.sessions, []);
  }
  const mcp = createMcpClient({
    defaultBearer: apiKey, send: init => fetcher(origin + "/v3/mcp", { ...init, method: "POST" }),
  });
  assert.equal((await mcp.call("list_sessions", { state: "queued" })).json.sessions[0].state, "queued");
  assert.equal((await mcp.call("get_session", { session: "chat" })).json.state, "queued");
  assert.equal((await fixture(tenantId, "release", { runId: blocker.runId })).status, 200);
  await pollUntilTerminal(api, apiKey, path + "/runs/" + run.json.id);
  assert.equal((await api(apiKey, path)).json.state, "idle");
  assert.deepEqual((await api(apiKey, "/v3/sessions?state=queued")).json.sessions, []);
});

test("admission queue: 21 queued runs with limit=3 never fail, respect concurrency cap, preserve FIFO order, and explicit reject still gets 429", { timeout: 120_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-fifo", initialCreditsUsd: 10 });

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 3 })).status, 200);

  // Create 21 worker agents and a separate agent for explicit rejection.
  await Promise.all(
    Array.from({ length: 22 }, (_, i) =>
      api(owner.apiKey, `/v2/agents/w-${i}`, { method: "PUT", body: { model: "mock/default" } }).then((res) => {
        assert.equal(res.status, 201, `upsert w-${i}: ${JSON.stringify(res.json)}`);
      }),
    ),
  );

  // Hold all 3 slots while submitting and inspecting, so the queue's contents are a fact, not a race against the drain:
  // with free slots, 250 ms runs on a slow runner drained the whole queue before the mid-point checks (CI: queued 0).
  const blockers = ["blocker-0", "blocker-1", "blocker-2"];
  for (const runId of blockers) {
    assert.equal((await fixture(owner.tenantId, "acquire", { runId, agentId: `agt-${runId}`, ttlMs: 60_000 })).status, 200);
  }

  // Start 20 explicit queue runs sequentially (so submission order 0..19 is deterministic) with wait:false and [DELAY:250].
  const submitted: Array<{ idx: number; runId: string; status: number; body: Record<string, any> }> = [];
  for (let i = 0; i < 20; i++) {
    const res = await api(owner.apiKey, `/v2/agents/w-${i}/runs`, {
      body: { prompt: `[DELAY:250] task-${i}`, wait: false, admission: "queue" },
    });
    assert.equal(res.status, 202, `run ${i}: ${JSON.stringify(res.json)}`);
    submitted.push({ idx: i, runId: res.json.id, status: res.status, body: res.json });
  }

  // Every slot is held, so all 20 were accepted as queued (202), in submission order.
  for (const item of submitted) {
    assert.equal(item.body.status, "queued");
    assert.equal(typeof item.body.queuedAt, "number");
    assert.equal(item.body.queuePosition, item.idx + 1);
  }

  const byDefault = await api(owner.apiKey, "/v2/agents/w-20/runs", {
    body: { prompt: "[DELAY:250] task-20", wait: false },
  });
  assert.equal(byDefault.status, 202);
  assert.equal(byDefault.json.status, "queued");
  assert.equal(byDefault.json.queuePosition, 21);
  submitted.push({ idx: 20, runId: byDefault.json.id, status: byDefault.status, body: byDefault.json });

  const rejected = await api(owner.apiKey, "/v2/agents/w-21/runs", {
    body: { prompt: "no queue", wait: false, admission: "reject" },
  });
  assert.equal(rejected.status, 429, JSON.stringify(rejected.json));
  assert.equal(rejected.json.error?.code, "concurrency_limit_exceeded");

  // Visibility: GET /v2/me, GET /v2/billing, and GET run on the tail run show queued status & counts.
  const meMid = await api(owner.apiKey, "/v2/me");
  assert.equal(meMid.status, 200);
  assert.deepEqual(meMid.json.busyAgents, { active: 3, limit: 3, queued: 21 });

  const billingMid = await api(owner.apiKey, "/v2/billing");
  assert.equal(billingMid.status, 200);
  assert.equal(billingMid.json.busyAgents.busy, 3);
  assert.equal(billingMid.json.busyAgents.queued, 21);

  const tail = submitted[submitted.length - 1]!;
  const tailView = await api(owner.apiKey, `/v2/agents/w-${tail.idx}/runs/${tail.runId}`);
  assert.equal(tailView.status, 200);
  assert.equal(tailView.json.status, "queued");
  assert.equal(typeof tailView.json.queuedAt, "number");
  assert.equal(tailView.json.queuePosition, 21);

  // Sample active concurrency while draining to confirm busy never exceeds 3.
  let maxObservedActive = meMid.json.busyAgents.active;
  let stopSampling = false;
  const sampler = (async () => {
    while (!stopSampling) {
      const m = await api(owner.apiKey, "/v2/me");
      if (m.status === 200) {
        maxObservedActive = Math.max(maxObservedActive, m.json.busyAgents.active);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  })();

  // Free the slots: the queue drains through them, three at a time.
  for (const runId of blockers) assert.equal((await fixture(owner.tenantId, "release", { runId })).status, 200);

  // Wait for all 21 runs to complete.
  const settled = await Promise.all(
    submitted.map((s) => pollUntilTerminal(api, owner.apiKey, `/v2/agents/w-${s.idx}/runs/${s.runId}`, 30_000)),
  );
  stopSampling = true;
  await sampler;

  assert.ok(maxObservedActive <= 3, `max observed active ${maxObservedActive} exceeded limit 3`);
  for (let i = 0; i < settled.length; i++) {
    assert.equal(settled[i]!.status, "completed", `run ${i} failed: ${JSON.stringify(settled[i])}`);
    assert.match(settled[i]!.text, new RegExp(`task-${i}`));
  }

  // FIFO check: average completion time of an early wave of queued runs (indices 3..8) must precede the last wave (14..19).
  const avgEnded = (slice: Array<Record<string, any>>) =>
    slice.reduce((sum, r) => sum + Number(r.endedAt ?? 0), 0) / slice.length;
  const earlyQueuedAvg = avgEnded(settled.slice(3, 9));
  const lateQueuedAvg = avgEnded(settled.slice(14, 20));
  assert.ok(
    earlyQueuedAvg < lateQueuedAvg,
    `FIFO violated: early queued avg endedAt (${earlyQueuedAvg}) >= late queued avg endedAt (${lateQueuedAvg})`,
  );

  // Queue and busy counts return to 0.
  const meEnd = await api(owner.apiKey, "/v2/me");
  assert.equal(meEnd.json.busyAgents.active, 0);
  assert.equal(meEnd.json.busyAgents.queued, 0);

  // With a slot free, admission: "queue" is admitted at once (200; 202 would mean it waited in the queue).
  const immediate = await api(owner.apiKey, "/v2/agents/w-20/runs", { body: { prompt: "free slot", wait: false, admission: "queue" } });
  assert.equal(immediate.status, 200, JSON.stringify(immediate.json));
});

test("admission queue: cancel queued agent run, abort queued run, and idempotencyKey dedup while queued", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-cancel", initialCreditsUsd: 10 });

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  // Hold the single slot manually so queued runs stay parked while we test cancel & idempotency.
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "blocker-1", agentId: "agt-blocker", ttlMs: 60_000 })).status, 200);

  for (const key of ["q1", "q2", "q3"]) {
    assert.equal((await api(owner.apiKey, `/v2/agents/${key}`, { method: "PUT", body: { model: "mock/default" } })).status, 201);
  }

  const r1 = await api(owner.apiKey, "/v2/agents/q1/runs", { body: { prompt: "first", wait: false, admission: "queue", idempotencyKey: "idem-q1" } });
  const r2 = await api(owner.apiKey, "/v2/agents/q2/runs", { body: { prompt: "second", wait: false, admission: "queue" } });
  const r3 = await api(owner.apiKey, "/v2/agents/q3/runs", { body: { prompt: "third", wait: false, admission: "queue" } });
  assert.equal(r1.status, 202);
  assert.equal(r2.status, 202);
  assert.equal(r3.status, 202);
  assert.equal(r1.json.queuePosition, 1);
  assert.equal(r2.json.queuePosition, 2);
  assert.equal(r3.json.queuePosition, 3);

  // Idempotency retry while queued returns the SAME run id with 202 and does not enqueue a duplicate!
  const r1Dup = await api(owner.apiKey, "/v2/agents/q1/runs", { body: { prompt: "first", wait: false, admission: "queue", idempotencyKey: "idem-q1" } });
  assert.equal(r1Dup.status, 202);
  assert.equal(r1Dup.json.id, r1.json.id);
  assert.equal((await api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 3);

  // Only the synthetic holder has a lease. All three runs have startedAt but are still waiting.
  const slots = async (since: number, until?: number) => {
    const path = `/v3/slots/history?since=${since}` + (until === undefined ? "" : `&until=${until}`);
    const res = await api(owner.apiKey, path);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.buckets.length, 1);
    return res.json.buckets[0];
  };
  const full = await slots(r3.json.queuedAt);
  assert.equal(full.running, 1);
  assert.equal(full.limit, 1);
  assert.equal(full.queued, 3);
  assert.deepEqual(full.queuedByCause, { concurrency: 3, rate_limit: 0 });
  assert.equal(full.atLimitMs, full.end - full.start);

  // Cancel q2 directly via POST /v2/agents/:key/runs/:runId/cancel.
  const cancelRes = await api(owner.apiKey, `/v2/agents/q2/runs/${r2.json.id}/cancel`, { method: "POST" });
  assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.json));
  assert.equal(cancelRes.json.status, "cancelled");

  // Queue depth drops to 2 and q3 moves up to position 2!
  assert.equal((await api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 2);
  // Mark this instant on the tenant clock for replay once the queue and holder are gone.
  const afterCancel = (await slots(r3.json.queuedAt)).end - 1;
  const r3View = await api(owner.apiKey, `/v2/agents/q3/runs/${r3.json.id}`);
  assert.equal(r3View.json.status, "queued");
  assert.equal(r3View.json.queuePosition, 2);

  // Abort q1 via POST /v2/agents/:key/abort.
  const abortRes = await api(owner.apiKey, "/v2/agents/q1/abort", { method: "POST", body: {} });
  assert.equal(abortRes.status, 200);
  assert.ok(abortRes.json.cancelledRunIds.includes(r1.json.id));

  // Wait briefly for abort's eager releaseSlot, then release blocker -> only q3 should run and complete!
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 1);

  assert.equal((await fixture(owner.tenantId, "release", { runId: "blocker-1" })).status, 200);
  const q3Done = await pollUntilTerminal(api, owner.apiKey, `/v2/agents/q3/runs/${r3.json.id}`);
  assert.equal(q3Done.status, "completed");
  assert.match(q3Done.text, /third/);
  const replay = await slots(afterCancel, afterCancel);
  assert.equal(replay.running, 1);
  assert.equal(replay.queued, 2);
  assert.deepEqual(replay.queuedByCause, { concurrency: 2, rate_limit: 0 });
  assert.equal(replay.atLimitMs, 1);
  assert.deepEqual(await slots(full.start, full.end - 1), full);
  // Only q1's abort and q3's dequeue change these counts. The blocker
  // hands its slot straight to q3, with no gap or overlap between leases.
  const handoff = await slots(afterCancel, q3Done.endedAt - 1);
  assert.equal(handoff.transitions, 2);
  assert.equal(handoff.atLimitMs, handoff.end - handoff.start);

  // Cancelled runs stayed cancelled.
  assert.equal((await api(owner.apiKey, `/v2/agents/q1/runs/${r1.json.id}`)).json.status, "cancelled");
  assert.equal((await api(owner.apiKey, `/v2/agents/q2/runs/${r2.json.id}`)).json.status, "cancelled");
});

test("admission queue: bounded depth (429 admission_queue_full) and bounded age (admission_queue_timeout)", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-bounds", initialCreditsUsd: 10 });

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  // Depth first, with an age limit no runner is slow enough to reach: depth counts only unexpired entries, so with the
  // 400 ms limit of the age check below, b1 could expire before b3 arrived and b3 was queued (CI: 202, position 2).
  assert.equal((await fixture(owner.tenantId, "queueLimits", { maxDepth: 2, maxAgeMs: 60_000 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-1", agentId: "agt-hold", ttlMs: 60_000 })).status, 200);

  for (const key of ["b1", "b2", "b3"]) {
    assert.equal((await api(owner.apiKey, `/v2/agents/${key}`, { method: "PUT", body: { model: "mock/default" } })).status, 201);
  }

  const r1 = await api(owner.apiKey, "/v2/agents/b1/runs", { body: { prompt: "one", wait: false, admission: "queue" } });
  const r2 = await api(owner.apiKey, "/v2/agents/b2/runs", { body: { prompt: "two", wait: false, admission: "queue" } });
  assert.equal(r1.status, 202);
  assert.equal(r2.status, 202);

  // 3rd queued run exceeds maxDepth=2 -> 429 admission_queue_full!
  const r3 = await api(owner.apiKey, "/v2/agents/b3/runs", { body: { prompt: "three", wait: false, admission: "queue" } });
  assert.equal(r3.status, 429, `expected 429 admission_queue_full, got ${r3.status}: ${JSON.stringify(r3.json)}`);
  assert.equal(r3.json.error?.code, "admission_queue_full");

  // Then age: empty the queue, shorten the limit, and queue two fresh runs (an entry's expiry is fixed when it is queued).
  for (const [key, r] of [["b1", r1], ["b2", r2]] as const) {
    const cancelled = await api(owner.apiKey, `/v2/agents/${key}/runs/${r.json.id}/cancel`, { method: "POST" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  }
  assert.equal((await api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 0);
  assert.equal((await fixture(owner.tenantId, "queueLimits", { maxDepth: 2, maxAgeMs: 400 })).status, 200);
  const a1 = await api(owner.apiKey, "/v2/agents/b1/runs", { body: { prompt: "one again", wait: false, admission: "queue" } });
  const a2 = await api(owner.apiKey, "/v2/agents/b2/runs", { body: { prompt: "two again", wait: false, admission: "queue" } });
  assert.equal(a1.status, 202, JSON.stringify(a1.json));
  assert.equal(a2.status, 202, JSON.stringify(a2.json));

  // Wait past maxAgeMs=400ms and fire the TenantDO alarm -> both expire with admission_queue_timeout!
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await fixture(owner.tenantId, "alarm")).status, 200);

  const b1Done = await pollUntilTerminal(api, owner.apiKey, `/v2/agents/b1/runs/${a1.json.id}`);
  const b2Done = await pollUntilTerminal(api, owner.apiKey, `/v2/agents/b2/runs/${a2.json.id}`);
  assert.equal(b1Done.status, "failed");
  assert.equal(b1Done.error?.code, "admission_queue_timeout");
  assert.equal(b2Done.status, "failed");
  assert.equal(b2Done.error?.code, "admission_queue_timeout");
  assert.equal((await api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 0);
});

test("admission queue: stateless runs (POST /v2/runs) queue by default and validate admission", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-stateless", initialCreditsUsd: 10 });

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-s", agentId: "agt-hold-s", ttlMs: 60_000 })).status, 200);

  const rej = await api(owner.apiKey, "/v2/runs", { body: { input: "no queue", admission: "reject", model: "mock/default" } });
  assert.equal(rej.status, 429);
  assert.equal(rej.json.error?.code, "concurrency_limit_exceeded");

  const bad = await api(owner.apiKey, "/v2/runs", { body: { input: "stateless-q", model: "mock/default", admission: "bogus" } });
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
  assert.equal(bad.json.error?.code, "invalid_request");

  const pending = api(owner.apiKey, "/v2/runs", { body: { input: "stateless-ok", model: "mock/default" } });
  await waitForQueued(api, owner.apiKey);
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-s" })).status, 200);
  const ok = await pending;
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.status, "completed");
  assert.match(ok.json.text, /stateless-ok/);
});

test("admission queue: funding guard rejects unfunded enqueue and fails queued work if credit runs out while queued", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);

  // 1. Unfunded tenant ($0) cannot enqueue a paid model run.
  const broke = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-broke", initialCreditsUsd: 0 });
  assert.equal((await fixture(broke.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(broke.tenantId, "acquire", { runId: "hold-b", agentId: "agt-hb", ttlMs: 60_000 })).status, 200);
  assert.equal((await api(broke.apiKey, "/v2/agents/paid-broke", { method: "PUT", body: { model: "azure/gpt-6.1-terra" } })).status, 201);

  const brokeRun = await api(broke.apiKey, "/v2/agents/paid-broke/runs", {
    body: { prompt: "hi", admission: "queue" },
  });
  assert.equal(brokeRun.status, 402, `expected 402 insufficient_credits, got ${brokeRun.status}: ${JSON.stringify(brokeRun.json)}`);
  assert.equal(brokeRun.json.error?.code, "insufficient_credits");
  assert.equal((await api(broke.apiKey, "/v2/me")).json.busyAgents.queued, 0);

  // 2. Funded tenant queues a paid model run, then credit runs out while queued -> drain fails it with insufficient_credits!
  const funded = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-funded", initialCreditsUsd: 1 });
  assert.equal((await fixture(funded.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(funded.tenantId, "acquire", { runId: "hold-f", agentId: "agt-hf", ttlMs: 60_000 })).status, 200);
  assert.equal((await api(funded.apiKey, "/v2/agents/paid-funded", { method: "PUT", body: { model: "azure/gpt-6.1-terra" } })).status, 201);

  const queuedPaid = await api(funded.apiKey, "/v2/agents/paid-funded/runs", {
    body: { prompt: "hi", wait: false, admission: "queue" },
  });
  assert.equal(queuedPaid.status, 202, JSON.stringify(queuedPaid.json));
  assert.equal(queuedPaid.json.status, "queued");

  // Drain the tenant's balance to $0 while the run sits in the queue.
  assert.equal((await fixture(funded.tenantId, "settle", { costUsd: 1, refId: "drain-balance-1" })).status, 200);
  assert.equal((await api(funded.apiKey, "/v2/me")).json.balanceUsd, 0);

  // Release the held slot -> TenantDO drains the queue, sees $0 balance, fails the queued run with insufficient_credits!
  assert.equal((await fixture(funded.tenantId, "release", { runId: "hold-f" })).status, 200);
  const paidDone = await pollUntilTerminal(api, funded.apiKey, `/v2/agents/paid-funded/runs/${queuedPaid.json.id}`);
  assert.equal(paidDone.status, "failed");
  assert.equal(paidDone.error?.code, "insufficient_credits");
  assert.equal((await api(funded.apiKey, "/v2/me")).json.busyAgents.queued, 0);
});

test("admission queue: parallel delegate children over concurrency limit queue and all complete", { timeout: 90_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-delegate", initialCreditsUsd: 10 });

  // Concurrency limit 3: parent takes 1 slot, leaving 2 slots for 6 parallel children -> 4 children must queue!
  assert.equal((await fixture(owner.tenantId, "limit", { limit: 3 })).status, 200);
  assert.equal((await api(owner.apiKey, "/v2/agents/leader", { method: "PUT", body: { model: "mock/default", builtins: ["delegate"] } })).status, 201);

  const escapeArgs = (value: Record<string, unknown>) =>
    JSON.stringify(value).replaceAll("[", "\\u005b").replaceAll("]", "\\u005d");
  const calls = Array.from({ length: 6 }, (_, i) =>
    `[PARALLEL_CALL:delegate(${escapeArgs({ prompt: `[DELAY:150] child-${i}`, key: `del-child-${i}` })})]`).join(" ");

  const res = await api(owner.apiKey, "/v2/agents/leader/runs", {
    body: { prompt: `${calls} Done.`, wait: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.status, "completed", JSON.stringify(res.json));
  const delegateCalls = (res.json.toolCalls ?? []).filter((c: { name: string }) => c.name === "delegate");
  assert.equal(delegateCalls.length, 6);
  for (const c of delegateCalls) {
    assert.equal(c.ok, true, `delegate call failed: ${JSON.stringify(c)}`);
  }
});

test("admission queue: survives a full TenantDO / workerd restart with SQLite persistence", { timeout: 90_000 }, async (t) => {
  const persistDir = mkdtempSync(join(tmpdir(), "admission-queue-persist-"));
  t.after(() => rmSync(persistDir, { recursive: true, force: true }));

  // Boot instance 1 with persisted DO SQLite.
  const first = await startQueueWorker(t, { persistDir, autoDispose: false });
  const h1 = makeHelpers(first.worker, first.origin);
  const owner = await CamelRun.createTenant({ baseUrl: first.origin, fetch: h1.fetcher, adminKey: first.admin, name: "queue-restart", initialCreditsUsd: 10 });

  assert.equal((await h1.fixture(owner.tenantId, "limit", { limit: 2 })).status, 200);
  assert.equal((await h1.fixture(owner.tenantId, "acquire", { runId: "hold-r1", agentId: "agt-hr1", ttlMs: 60_000 })).status, 200);
  assert.equal((await h1.fixture(owner.tenantId, "acquire", { runId: "hold-r2", agentId: "agt-hr2", ttlMs: 60_000 })).status, 200);

  const runIds: Array<{ key: string; runId: string }> = [];
  for (let i = 0; i < 5; i++) {
    const key = `restart-w-${i}`;
    assert.equal((await h1.api(owner.apiKey, `/v2/agents/${key}`, { method: "PUT", body: { model: "mock/default" } })).status, 201);
    const res = await h1.api(owner.apiKey, `/v2/agents/${key}/runs`, {
      body: { prompt: `after-restart-${i}`, wait: false, admission: "queue" },
    });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.queuePosition, i + 1);
    runIds.push({ key, runId: res.json.id });
  }
  assert.equal((await h1.api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 5);

  // Completely dispose workerd (kills TenantDO and all AgentDO isolates in memory).
  await first.worker.dispose();

  // Boot fresh instance 2 against the SAME persisted SQLite storage.
  const second = await startQueueWorker(t, { persistDir });
  const h2 = makeHelpers(second.worker, second.origin);

  // All 5 queued runs survived in TenantDO SQLite!
  const meAfter = await h2.api(owner.apiKey, "/v2/me");
  assert.equal(meAfter.status, 200);
  assert.equal(meAfter.json.busyAgents.active, 2);
  assert.equal(meAfter.json.busyAgents.queued, 5);

  // Release the 2 held slots on the fresh TenantDO -> all 5 queued runs drain and complete!
  assert.equal((await h2.fixture(owner.tenantId, "release", { runId: "hold-r1" })).status, 200);
  assert.equal((await h2.fixture(owner.tenantId, "release", { runId: "hold-r2" })).status, 200);

  const results = await Promise.all(
    runIds.map(({ key, runId }) => pollUntilTerminal(h2.api, owner.apiKey, `/v2/agents/${key}/runs/${runId}`, 30_000)),
  );
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i]!.status, "completed", `run ${i}: ${JSON.stringify(results[i])}`);
    assert.match(results[i]!.text, new RegExp(`after-restart-${i}`));
  }
  assert.equal((await h2.api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 0);
});

test("admission queue: spendLimitUsd enforces on queued runs, PUT with prompt queues (202), SDK polls 202 to completion, and raising concurrencyLimit drains immediately", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-spend-sdk", initialCreditsUsd: 10 });
  const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
  t.after(() => camel.close());

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-sp", agentId: "agt-hsp", ttlMs: 60_000 })).status, 200);

  // 1. PUT /v2/agents/:key with prompt + admission: "queue" returns 202 with run queued.
  const putRes = await api(owner.apiKey, "/v2/agents/put-queued", {
    method: "PUT",
    body: {
      model: "mock/default",
      builtins: ["files"],
      prompt: `[COST:0.08] [CALL:read({"path":"/a"})] [CALL:read({"path":"/b"})] [CALL:read({"path":"/c"})] go`,
      admission: "queue",
      wait: false,
    },
  });
  assert.equal(putRes.status, 202, JSON.stringify(putRes.json));
  assert.equal(putRes.json.run?.status, "queued");
  assert.equal(putRes.json.run?.queuePosition, 1);

  // 2. Queued run with tight spendLimitUsd stops when its spend crosses the limit after dequeueing.
  assert.equal((await api(owner.apiKey, "/v2/agents/spend-q", { method: "PUT", body: { model: "mock/default", builtins: ["files"] } })).status, 201);
  const spendQueued = await api(owner.apiKey, "/v2/agents/spend-q/runs", {
    body: {
      prompt: `[COST:0.08] [CALL:read({"path":"/a"})] [CALL:read({"path":"/b"})] [CALL:read({"path":"/c"})] go`,
      spendLimitUsd: 0.1,
      wait: false,
      admission: "queue",
    },
  });
  assert.equal(spendQueued.status, 202, JSON.stringify(spendQueued.json));
  assert.equal(spendQueued.json.queuePosition, 2);

  // 3. SDK agent.run(..., { admission: "queue" }) transparently polls through 202 queued -> completed!
  const sdkAgent = await camel.agents.upsert("sdk-q", { model: "mock/default" });
  const sdkRunPromise = sdkAgent.run("sdk-queued-reply", { admission: "queue" });

  // Wait briefly for SDK run to enter queue at position 3, then raise concurrencyLimit to 4 -> drains immediately without releasing hold-sp!
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((await api(owner.apiKey, "/v2/me")).json.busyAgents.queued >= 3) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal((await api(owner.apiKey, "/v2/me")).json.busyAgents.queued, 3);

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 4 })).status, 200);

  const [putDone, spendDone, sdkDone] = await Promise.all([
    pollUntilTerminal(api, owner.apiKey, `/v2/agents/put-queued/runs/${putRes.json.run.id}`),
    pollUntilTerminal(api, owner.apiKey, `/v2/agents/spend-q/runs/${spendQueued.json.id}`),
    sdkRunPromise,
  ]);
  assert.equal(putDone.status, "completed");
  assert.equal(spendDone.status, "failed", JSON.stringify(spendDone));
  assert.equal(spendDone.error?.code, "spend_limit_exceeded");
  assert.equal(sdkDone.status, "completed");
  assert.match(sdkDone.text, /sdk-queued-reply/);

  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-sp" })).status, 200);
});

test("admission queue: deferred DO rollout isMissingRpcMethod fallbacks on delegate, agent run, and /cancel", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture, agentFixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-rpc-fallback", initialCreditsUsd: 10 });

  const parent = await api(owner.apiKey, "/v2/agents/rpc-leader", { method: "PUT", body: { model: "mock/default", builtins: ["delegate"] } });
  assert.equal(parent.status, 201);
  const solo = await api(owner.apiKey, "/v2/agents/rpc-solo", { method: "PUT", body: { model: "mock/default" } });
  assert.equal(solo.status, 201);

  // Simulate an older TenantDO still on prior code during 24h deferred rollout (missing acquireOrEnqueueRun).
  assert.equal((await fixture(owner.tenantId, "failAcquire", { mode: "missing_rpc" })).status, 200);

  // 1. Production delegate calls fall back cleanly to legacy admitAbuseRun + acquireSlot!
  const escapeArgs = (value: Record<string, unknown>) =>
    JSON.stringify(value).replaceAll("[", "\\u005b").replaceAll("]", "\\u005d");
  const delRes = await api(owner.apiKey, "/v2/agents/rpc-leader/runs", {
    body: { prompt: `[CALL:delegate(${escapeArgs({ prompt: "fallback-child-ok", key: "rpc-child" })})] Done.`, wait: true },
  });
  assert.equal(delRes.status, 200, JSON.stringify(delRes.json));
  assert.equal(delRes.json.status, "completed", JSON.stringify(delRes.json));
  assert.equal(delRes.json.toolCalls?.[0]?.ok, true);

  // 2. Direct agent run with admission: "queue" (even without preacquired slot) falls back cleanly too.
  const soloRes = await api(owner.apiKey, "/v2/agents/rpc-solo/runs", {
    body: { prompt: "fallback-solo-ok", admission: "queue", wait: true },
  });
  assert.equal(soloRes.status, 200, JSON.stringify(soloRes.json));
  assert.equal(soloRes.json.status, "completed");
  assert.match(soloRes.json.text, /fallback-solo-ok/);

  // 3. /cancel against an older AgentDO missing cancelRun returns 503 updating.
  assert.equal((await agentFixture(solo.json.id, "setMissingCancel", { missingCancel: true })).status, 200);
  const cancelRes = await api(owner.apiKey, `/v2/agents/rpc-solo/runs/${soloRes.json.id}/cancel`, { method: "POST" });
  assert.equal(cancelRes.status, 503, JSON.stringify(cancelRes.json));
  assert.equal(cancelRes.json.error?.legacyCode, "do_update_pending");
  assert.equal(cancelRes.json.error?.code, "updating");
  assert.equal(cancelRes.json.error?.retryAfterSeconds, 5);
});

test("admission queue: send_message(wait: true) waits for child reply and idempotencyKey wait: true blocks until settlement", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture, agentFixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-wait-semantics", initialCreditsUsd: 10 });

  // 1. send_message(wait: true) must NOT return { status: "queued", text: "" }!
  assert.equal((await fixture(owner.tenantId, "limit", { limit: 3 })).status, 200);
  assert.equal((await api(owner.apiKey, "/v2/agents/msg-leader", { method: "PUT", body: { model: "mock/default", builtins: ["delegate"] } })).status, 201);
  const escapeArgs = (value: Record<string, unknown>) =>
    JSON.stringify(value).replaceAll("[", "\\u005b").replaceAll("]", "\\u005d");

  const spawnAndMsg = await api(owner.apiKey, "/v2/agents/msg-leader/runs", {
    body: {
      prompt: [
        `[CALL:spawn_agent(${escapeArgs({ key: "msg-child", prompt: "init-child" })})]`,
        `[CALL:send_message(${escapeArgs({ childId: "msg-child", prompt: "[DELAY:120] child-direct-reply", wait: true })})]`,
        "Finished.",
      ].join(" "),
      wait: true,
    },
  });
  assert.equal(spawnAndMsg.status, 200, JSON.stringify(spawnAndMsg.json));
  assert.equal(spawnAndMsg.json.status, "completed", JSON.stringify(spawnAndMsg.json));
  // Verify the send_message tool result in the leader's history actually received the child's reply text, not queued/empty!
  const hist = await api(owner.apiKey, "/v2/agents/msg-leader/history");
  assert.equal(hist.status, 200);
  const rawHist = JSON.stringify(hist.json);
  assert.match(rawHist, /child-direct-reply/, `send_message(wait: true) did not receive child reply in history: ${rawHist}`);

  // 2. IdempotencyKey retry with wait: true (and no admission: "queue", matching wf.agent resume on AgentDO.startRun)
  // blocks until the queued run completes instead of returning early with status: "queued".
  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-idem", agentId: "agt-hi", ttlMs: 60_000 })).status, 200);
  const idemAgent = await api(owner.apiKey, "/v2/agents/idem-wait", { method: "PUT", body: { model: "mock/default" } });
  assert.equal(idemAgent.status, 201);

  const first = await api(owner.apiKey, "/v2/agents/idem-wait/runs", {
    body: { prompt: "settled-after-wait", wait: false, admission: "queue", idempotencyKey: "wf-resume-key" },
  });
  assert.equal(first.status, 202);
  assert.equal(first.json.status, "queued");

  let secondSettled = false;
  const secondPromise = agentFixture(idemAgent.json.id, "startRun", {
    input: { prompt: "settled-after-wait", wait: true, idempotencyKey: "wf-resume-key" },
  }).then((res) => {
    secondSettled = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(secondSettled, false, "idempotent wait:true retry must block while run is in waiting_slot");

  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-idem" })).status, 200);
  const second = await secondPromise;
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.id, first.json.id);
  assert.equal(second.json.status, "completed");
  assert.match(second.json.text, /settled-after-wait/);
});

test("admission queue: zero lease leaks on cancel-vs-enqueue tombstone, concurrent cancel, dispatching idempotency, and batch restart", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture, agentFixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-leaks", initialCreditsUsd: 10 });

  // 1. Tombstone check (Blocker 3a): releaseSlot(runId) BEFORE acquireOrEnqueueRun(runId) returns cancelled and inserts 0 leases.
  assert.equal((await fixture(owner.tenantId, "release", { runId: "tomb-run-1" })).status, 200);
  const tombRes = await fixture(owner.tenantId, "acquireOrEnqueue", { runId: "tomb-run-1", agentId: "agt-tomb" });
  assert.equal(tombRes.status, 200);
  assert.equal(tombRes.json.status, "cancelled");
  const afterTomb = await fixture(owner.tenantId, "inspectQueue");
  assert.equal(afterTomb.json.activeLeases.length, 0);
  assert.equal(afterTomb.json.queueRows.length, 0);

  // 2. Concurrent cancel while acquireOrEnqueueRun is in flight releases any admitted slot cleanly (Blocker 3a).
  const raceAgent = await api(owner.apiKey, "/v2/agents/race-cancel", { method: "PUT", body: { model: "mock/default" } });
  assert.equal(raceAgent.status, 201);
  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-race", agentId: "agt-hrace", ttlMs: 60_000 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "delayAcquire", { delayMs: 250 })).status, 200);

  const enqueuePromise = api(owner.apiKey, "/v2/agents/race-cancel/runs", {
    body: { prompt: "will-be-cancelled-mid-enqueue", admission: "queue", wait: false },
  });
  // Poll briefly until the enqueuing row is inserted in AgentDO, then cancel it while acquireOrEnqueueRun is delayed.
  let raceRunId = "";
  for (let i = 0; i < 30; i++) {
    const st = await api(owner.apiKey, "/v2/agents/race-cancel/runs");
    if (st.json?.runs?.[0]?.id) {
      raceRunId = st.json.runs[0].id;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(raceRunId, "expected enqueuing run row to appear in AgentDO");
  const cancelMid = await api(owner.apiKey, `/v2/agents/race-cancel/runs/${raceRunId}/cancel`, { method: "POST" });
  assert.equal(cancelMid.status, 200);
  assert.equal(cancelMid.json.status, "cancelled");
  await enqueuePromise;
  assert.equal((await fixture(owner.tenantId, "delayAcquire", { delayMs: 0 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-race" })).status, 200);
  await new Promise((r) => setTimeout(r, 100));
  const afterRace = await fixture(owner.tenantId, "inspectQueue");
  assert.equal(afterRace.json.activeLeases.length, 0, `leaked active_leases after cancel race: ${JSON.stringify(afterRace.json)}`);
  assert.equal(afterRace.json.queueRows.length, 0, `leaked queueRows after cancel race: ${JSON.stringify(afterRace.json)}`);

  // 3. Idempotent acquireOrEnqueueRun hitting a 'dispatching' row deletes the stale row (Minor 9).
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-disp", agentId: "agt-hdisp", ttlMs: 60_000 })).status, 200);
  const enqDisp = await fixture(owner.tenantId, "acquireOrEnqueue", { runId: "disp-run-1", agentId: "agt-disp" });
  assert.equal(enqDisp.json.status, "queued");
  assert.equal((await fixture(owner.tenantId, "markDispatching", { runId: "disp-run-1" })).status, 200);
  const idemDisp = await fixture(owner.tenantId, "acquireOrEnqueue", { runId: "disp-run-1", agentId: "agt-disp" });
  assert.equal(idemDisp.json.status, "admitted");
  const afterDisp = await fixture(owner.tenantId, "inspectQueue");
  assert.equal(afterDisp.json.queueRows.length, 0, `stale dispatching row not deleted: ${JSON.stringify(afterDisp.json)}`);
  assert.equal((await fixture(owner.tenantId, "release", { runId: "disp-run-1" })).status, 200);
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-disp" })).status, 200);

  // 4. Batch-mode restart leak (Blocker 3b): wiping preRunHints before drainRunQueue batches followers still releases follower leases!
  const batchAgent = await api(owner.apiKey, "/v2/agents/batch-restart", {
    method: "PUT",
    body: { model: "mock/default", queue: { mode: "batch", windowMs: 300 } },
  });
  assert.equal(batchAgent.status, 201);
  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-batch", agentId: "agt-hbatch", ttlMs: 60_000 })).status, 200);

  const b1 = await api(owner.apiKey, "/v2/agents/batch-restart/runs", { body: { prompt: "batch-one", wait: false, admission: "queue" } });
  const b2 = await api(owner.apiKey, "/v2/agents/batch-restart/runs", { body: { prompt: "batch-two", wait: false, admission: "queue" } });
  assert.equal(b1.status, 202);
  assert.equal(b2.status, 202);

  // Release holder -> both b1 and b2 are admitted onto batch-restart (both acquire leases in active_leases).
  // Immediately clear AgentDO's in-memory preRunHints during the 300ms batch window (simulating an AgentDO restart).
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-batch" })).status, 200);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await agentFixture(batchAgent.json.id, "clearPreRunHints")).status, 200);

  const [b1Done, b2Done] = await Promise.all([
    pollUntilTerminal(api, owner.apiKey, `/v2/agents/batch-restart/runs/${b1.json.id}`),
    pollUntilTerminal(api, owner.apiKey, `/v2/agents/batch-restart/runs/${b2.json.id}`),
  ]);
  assert.equal(b1Done.status, "completed");
  assert.equal(b2Done.status, "completed");
  assert.equal(b2Done.batchedInto, b1Done.id);
  await new Promise((r) => setTimeout(r, 100));
  const afterBatch = await fixture(owner.tenantId, "inspectQueue");
  assert.equal(afterBatch.json.activeLeases.length, 0, `leaked batched follower lease: ${JSON.stringify(afterBatch.json)}`);
});

test("admission queue: waiting_slot does not supersede input_required, enqueuing recovery backs off and expires, delayed BYOK re-checks credits, and run_files cleans up on 429", { timeout: 60_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture, agentFixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-hardening", initialCreditsUsd: 1 });

  // 1. Major 7: a waiting_slot run must NOT supersede a live input_required run until admitted.
  const inpAgent = await api(owner.apiKey, "/v2/agents/inp-guard", {
    method: "PUT",
    body: { model: "mock/default", builtins: ["human"] },
  });
  assert.equal(inpAgent.status, 201, JSON.stringify(inpAgent.json));
  const parkedRun = await api(owner.apiKey, "/v2/agents/inp-guard/runs", {
    body: { prompt: `Hold [CALL:ask_human {"question":"Proceed?"}]`, wait: true },
  });
  assert.equal(parkedRun.status, 200);
  assert.equal(parkedRun.json.status, "input_required", JSON.stringify(parkedRun.json));

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-inp", agentId: "agt-hinp", ttlMs: 60_000 })).status, 200);

  const waitingRun = await api(owner.apiKey, "/v2/agents/inp-guard/runs", {
    body: { prompt: "should-wait-before-superseding", wait: false, admission: "queue", supersedeInputs: true },
  });
  assert.equal(waitingRun.status, 202);
  assert.equal(waitingRun.json.status, "queued");

  // Run periodic tasks while waitingRun is still waiting_slot -> parkedRun MUST remain input_required!
  assert.equal((await agentFixture(inpAgent.json.id, "runPeriodic")).status, 200);
  const stillParked = await api(owner.apiKey, `/v2/agents/inp-guard/runs/${parkedRun.json.id}`);
  assert.equal(stillParked.json.status, "input_required", `waiting_slot prematurely superseded input_required: ${JSON.stringify(stillParked.json)}`);

  // Release holder -> waitingRun is admitted, supersedes parkedRun, and completes!
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-inp" })).status, 200);
  const waitingDone = await pollUntilTerminal(api, owner.apiKey, `/v2/agents/inp-guard/runs/${waitingRun.json.id}`);
  assert.equal(waitingDone.status, "completed");
  assert.match(waitingDone.text, /should-wait-before-superseding/);

  // 2. Major 6: recoverEnqueuingRuns respects 5s grace window, backs off on 5xx, and expires aged-out rows.
  const recAgent = await api(owner.apiKey, "/v2/agents/rec-backoff", { method: "PUT", body: { model: "mock/default" } });
  assert.equal(recAgent.status, 201);
  const now = Date.now();
  // Fresh row (<5s old) -> scheduled >= startedAt + 5_000, not immediately recovered.
  await agentFixture(recAgent.json.id, "insertEnqueuingRun", { runId: "enq-fresh", startedAt: now });
  const freshState = await agentFixture(recAgent.json.id, "enqueuingState", { runId: "enq-fresh" });
  assert.ok(freshState.json.nextDueAt >= now + 4_500, `expected >= 5s grace window, got ${freshState.json.nextDueAt - now}ms`);

  // Stale row (>5s old) with TenantDO 5xx -> exponential backoff (attempt 1 -> >= 4.5s retry delay).
  await fixture(owner.tenantId, "failAcquire", { mode: "server_error" });
  await agentFixture(recAgent.json.id, "insertEnqueuingRun", { runId: "enq-5xx", startedAt: now - 10_000 });
  await agentFixture(recAgent.json.id, "runPeriodic");
  const retryState = await agentFixture(recAgent.json.id, "enqueuingState", { runId: "enq-5xx" });
  assert.equal(retryState.json.retry?.attempts, 1, JSON.stringify(retryState.json));
  assert.ok(retryState.json.retry.nextRetryAt >= Date.now() + 3_000, `expected >=5s backoff, got ${JSON.stringify(retryState.json)}`);

  // Aged-out row (>1h old) -> fails immediately with admission_queue_timeout!
  await agentFixture(recAgent.json.id, "insertEnqueuingRun", { runId: "enq-old", startedAt: now - 3_700_000 });
  await agentFixture(recAgent.json.id, "runPeriodic");
  const oldRun = await api(owner.apiKey, "/v2/agents/rec-backoff/runs/enq-old");
  assert.equal(oldRun.json.status, "failed");
  assert.equal(oldRun.json.error?.code, "admission_queue_timeout");
  await fixture(owner.tenantId, "failAcquire", { mode: null });

  // 3. Minor 10: enqueue failure (429 admission_queue_full) inside AgentDO cleans up run_files as well as runs.
  const filesAgent = await api(owner.apiKey, "/v2/agents/files-cleanup", {
    method: "PUT",
    body: { model: "mock/default" },
  });
  assert.equal(filesAgent.status, 201);
  assert.equal((await agentFixture(filesAgent.json.id, "setLineage", { lineage: "lin-cleanup-1" })).status, 200);
  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-f10", agentId: "agt-hf10", ttlMs: 60_000 })).status, 200);
  // Let authorizeAndPrepareRun pass fast-path (queue has room), then fail acquireOrEnqueueRun with 429 admission_queue_full
  // so AgentDO inserts runs + run_files and executes its rollback transaction!
  assert.equal((await fixture(owner.tenantId, "failAcquire", { mode: "queue_full" })).status, 200);

  const fullWithFile = await api(owner.apiKey, "/v2/agents/files-cleanup/runs", {
    body: {
      prompt: "has-attachment",
      wait: false,
      admission: "queue",
      files: [{ path: "doc.txt", commit: "a".repeat(64), contentType: "text/plain" }],
    },
  });
  assert.equal(fullWithFile.status, 429, JSON.stringify(fullWithFile.json));
  assert.equal(fullWithFile.json.error?.code, "admission_queue_full");
  const counts = await agentFixture(filesAgent.json.id, "countRunFiles");
  assert.equal(counts.json.runFiles, 0, `orphaned run_files row: ${JSON.stringify(counts.json)}`);
  assert.equal(counts.json.runs, 0, `orphaned runs row: ${JSON.stringify(counts.json)}`);

  assert.equal((await fixture(owner.tenantId, "failAcquire", { mode: null })).status, 200);
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-f10" })).status, 200);

  // 4. Major 8: delayed BYOK run admitted with a batch window strips stale prefetchedBalanceUsd and re-checks live credits!
  const setKey = await api(owner.apiKey, "/v2/providers/openai", {
    method: "PUT",
    body: { apiKey: "sk-test-byok-dummy-key-1234567890" },
  });
  assert.equal(setKey.status, 200, JSON.stringify(setKey.json));
  const byokAgent = await api(owner.apiKey, "/v2/agents/byok-delayed", {
    method: "PUT",
    body: { model: "openai/gpt-5.4", queue: { mode: "batch", windowMs: 350 } },
  });
  assert.equal(byokAgent.status, 201, JSON.stringify(byokAgent.json));

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-byok", agentId: "agt-hbyok", ttlMs: 60_000 })).status, 200);
  const byokQueued = await api(owner.apiKey, "/v2/agents/byok-delayed/runs", {
    body: { prompt: "delayed-byok-turn", wait: false, admission: "queue" },
  });
  assert.equal(byokQueued.status, 202, JSON.stringify(byokQueued.json));

  // Release holder so TenantDO admits byokQueued with balanceUsd=1, then immediately drain balance to $0 during the 350ms batch window!
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-byok" })).status, 200);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await fixture(owner.tenantId, "settle", { costUsd: 1, refId: "drain-byok-m8" })).status, 200);

  const byokDone = await pollUntilTerminal(api, owner.apiKey, `/v2/agents/byok-delayed/runs/${byokQueued.json.id}`);
  assert.equal(byokDone.status, "failed", JSON.stringify(byokDone));
  assert.equal(byokDone.error?.code, "insufficient_credits", `expected fresh balance re-check to fail insufficient_credits, got ${JSON.stringify(byokDone)}`);
});

test("admission queue: /cancel and queued 202 redact verify.env secrets, and wf.agent queued behind tenant limit survives AgentDO restart and resumes", { timeout: 90_000 }, async (t) => {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { fetcher, api, fixture, agentFixture } = makeHelpers(worker, origin);
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-redact-wf", initialCreditsUsd: 10 });

  assert.equal((await fixture(owner.tenantId, "limit", { limit: 1 })).status, 200);
  assert.equal((await fixture(owner.tenantId, "acquire", { runId: "hold-rwf", agentId: "agt-hrwf", ttlMs: 60_000 })).status, 200);

  // 1. Blocker 4b: queued 202 response and POST /v2/agents/:key/runs/:runId/cancel must redact verify.env secrets!
  const secretAgent = await api(owner.apiKey, "/v2/agents/redact-cancel", { method: "PUT", body: { model: "mock/default" } });
  assert.equal(secretAgent.status, 201);
  const secretVal = "super-secret-verify-token-999";
  const queuedWithVerify = await api(owner.apiKey, "/v2/agents/redact-cancel/runs", {
    body: {
      prompt: "has-verify-secret",
      wait: false,
      admission: "queue",
      verify: { command: "echo ok", env: { API_TOKEN: secretVal } },
    },
  });
  assert.equal(queuedWithVerify.status, 202, JSON.stringify(queuedWithVerify.json));
  assert.equal(queuedWithVerify.json.verify?.env?.API_TOKEN, "***");
  assert.ok(!JSON.stringify(queuedWithVerify.json).includes(secretVal), "202 response leaked verify.env secret");

  const cancelledWithVerify = await api(owner.apiKey, `/v2/agents/redact-cancel/runs/${queuedWithVerify.json.id}/cancel`, { method: "POST" });
  assert.equal(cancelledWithVerify.status, 200, JSON.stringify(cancelledWithVerify.json));
  assert.equal(cancelledWithVerify.json.status, "cancelled");
  assert.equal(cancelledWithVerify.json.verify?.env?.API_TOKEN, "***");
  assert.ok(!JSON.stringify(cancelledWithVerify.json).includes(secretVal), "/cancel response leaked verify.env secret");

  // 2. Durable workflow wf.agent step queued behind tenant concurrency limit -> AgentDO restarts -> workflow resumes and gets real result!
  const wfAgent = await api(owner.apiKey, "/v2/agents/wf-queued-resume", { method: "PUT", body: { model: "mock/default" } });
  assert.equal(wfAgent.status, 201);

  const wfStart = await api(owner.apiKey, "/v2/agents/wf-queued-resume/workflows", {
    body: {
      code: `const r = await wf.agent("wf-queued-real-answer"); return { runId: r.id, status: r.status, text: r.text };`,
      idempotencyKey: "wf-queued-restart-1",
      wait: false,
    },
  });
  assert.equal(wfStart.status, 202, JSON.stringify(wfStart.json));
  const workflowId = wfStart.json.workflowId as string;
  assert.ok(workflowId);

  // Wait until wf.agent's run has entered TenantDO's admission queue (status: "queued", busyAgents.queued === 1).
  let queuedRunId = "";
  const qDeadline = Date.now() + 15_000;
  while (Date.now() < qDeadline) {
    const me = await api(owner.apiKey, "/v2/me");
    const runs = await api(owner.apiKey, "/v2/agents/wf-queued-resume/runs");
    if (me.json?.busyAgents?.queued === 1 && runs.json?.runs?.[0]?.status === "queued") {
      queuedRunId = runs.json.runs[0].id;
      break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(queuedRunId, "expected wf.agent step run to queue behind tenant concurrency limit");

  // Restart AgentDO (genuine ctx.abort isolate eviction) while the wf.agent run is still queued!
  await agentFixture(wfAgent.json.id, "evict").catch(() => {});
  await new Promise((r) => setTimeout(r, 100));

  // Reading the workflow on the fresh isolate triggers automatic resume (#1744).
  // The resumed workflow re-calls wf.agent with the same deterministic idempotencyKey and MUST wait for settlement (not return queued/empty!).
  const wfMid = await api(owner.apiKey, `/v2/agents/wf-queued-resume/workflows/${workflowId}`);
  assert.equal(wfMid.status, 200, JSON.stringify(wfMid.json));
  assert.equal(wfMid.json.status, "running", `resumed workflow must stay running while run is queued, got: ${JSON.stringify(wfMid.json)}`);
  assert.ok((wfMid.json.resumeCount ?? 0) >= 1, `expected resumeCount >= 1, got ${JSON.stringify(wfMid.json)}`);

  // Give the resumed workflow a moment to reattach to the queued run, then verify it has NOT completed prematurely.
  await new Promise((r) => setTimeout(r, 250));
  const wfStillWaiting = await api(owner.apiKey, `/v2/agents/wf-queued-resume/workflows/${workflowId}`);
  assert.equal(wfStillWaiting.json.status, "running", `resumed workflow returned early before slot freed: ${JSON.stringify(wfStillWaiting.json)}`);

  // Release the held tenant slot -> queued run drains, executes, and the resumed workflow completes with the real answer!
  assert.equal((await fixture(owner.tenantId, "release", { runId: "hold-rwf" })).status, 200);

  let wfDone: Record<string, any> | null = null;
  const doneDeadline = Date.now() + 25_000;
  while (Date.now() < doneDeadline) {
    const res = await api(owner.apiKey, `/v2/agents/wf-queued-resume/workflows/${workflowId}`);
    assert.equal(res.status, 200);
    if (res.json.status === "completed" || res.json.status === "failed") {
      wfDone = res.json;
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(wfDone, "timed out waiting for resumed workflow to complete");
  assert.equal(wfDone.status, "completed", JSON.stringify(wfDone));
  assert.ok((wfDone.resumeCount ?? 0) >= 1, JSON.stringify(wfDone));
  assert.equal(wfDone.result?.runId, queuedRunId);
  assert.equal(wfDone.result?.status, "completed");
  assert.match(String(wfDone.result?.text ?? ""), /wf-queued-real-answer/);

  // Confirm only 1 run was ever created on wf-queued-resume (idempotent reattach, zero duplicate starts).
  const finalRuns = await api(owner.apiKey, "/v2/agents/wf-queued-resume/runs");
  assert.equal(finalRuns.json.runs.length, 1, `expected 1 run, got ${JSON.stringify(finalRuns.json.runs)}`);
});

async function eventually(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

async function waitForQueued(api: ReturnType<typeof makeHelpers>["api"], apiKey: string) {
  await eventually(async () => {
    const me = await api(apiKey, "/v2/me");
    assert.equal(me.status, 200);
    return me.json.busyAgents.queued === 1;
  }, "one queued run");
}

async function rateFixture(t: Parameters<typeof startQueueWorker>[0], keys: string[], builder = false) {
  const { worker, origin, admin } = await startQueueWorker(t);
  const { api, fetcher, fixture, agentFixture } = makeHelpers(worker, origin);
  async function seedTextTenant() {
    const seed = await fetcher(`${origin}/_queue_text_tenant`, { method: "POST" });
    assert.equal(seed.status, 200);
    return await seed.json() as { tenantId: string; apiKey: string };
  }
  const { tenantId, apiKey } = builder
    ? await seedTextTenant()
    : await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-rate", initialCreditsUsd: 10 });
  for (const key of keys) {
    const created = await api(apiKey, `/v2/agents/${key}`, { method: "PUT", body: { model: "mock/default" } });
    assert.equal(created.status, 201);
  }
  const control = async (action: string, body?: Record<string, unknown>) => {
    const res = await fixture(tenantId, action, body);
    assert.equal(res.status, 200, action);
    return res.json;
  };
  const exhaust = async (rateLimitRpm: number, delayMs = 0) => {
    await control("rateLimit", { rateLimitRpm });
    // Leave room to observe the queue on slow runners. Only the real refill alarm can admit these runs.
    await control("setRateTokens", { rateTokens: 0, ...(delayMs ? { rateUpdatedAt: Date.now() + delayMs } : {}) });
  };
  const empty = async () => {
    await eventually(async () => {
      const { queueRows, activeLeases } = await control("inspectQueue");
      return queueRows.length === 0 && activeLeases.length === 0;
    }, "no admission rows or active leases");
  };
  const submit = (key: string) => api(apiKey, `/v2/agents/${key}/runs`, { body: { prompt: key, wait: false } });
  return { api, apiKey, control, exhaust, empty, submit, fetcher, origin, worker, tenantId, fixture, agentFixture };
}

test("admission queue: an immediate start reports running before settlement", async t => {
  const { api, apiKey, submit } = await rateFixture(t, ["immediate", "keyed"]);
  // No key lets the Worker preacquire a slot. A key routes admission through AgentDO.
  const started = await submit("immediate");
  assert.equal(started.status, 200);
  assert.equal(started.json.status, "running");
  assert.equal(started.json.queuedAt, undefined);
  assert.equal(started.json.queuePosition, undefined);
  const run = await pollUntilTerminal(api, apiKey, `/v2/agents/immediate/runs/${started.json.id}`);
  assert.equal(run.status, "completed");

  const keyed = await api(apiKey, "/v2/agents/keyed/runs", {
    body: { prompt: "keyed", idempotencyKey: "keyed", wait: false },
  });
  assert.equal(keyed.status, 200);
  assert.equal(keyed.json.status, "running");
  assert.equal(keyed.json.queuePosition, undefined);
  assert.equal((await pollUntilTerminal(api, apiKey, `/v2/agents/keyed/runs/${keyed.json.id}`)).status, "completed");

  const created = await api(apiKey, "/v2/agents/immediate-put", {
    method: "PUT", body: { model: "mock/default", prompt: "first turn", wait: false },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.run.status, "running");
  assert.equal(created.json.run.queuePosition, undefined);
  assert.equal((await pollUntilTerminal(api, apiKey, `/v2/agents/immediate-put/runs/${created.json.run.id}`)).status, "completed");
});

test("admission queue: real token refills start default agent runs once each in FIFO order", { timeout: 60_000 }, async t => {
  const keys = ["rate-first", "rate-second", "rate-third"];
  const { api, apiKey, control, exhaust, submit, empty } = await rateFixture(t, [...keys, "rate-reject"]);
  await exhaust(120, 1500);
  const rejected = await api(apiKey, "/v2/agents/rate-reject/runs", {
    body: { prompt: "reject", admission: "reject", wait: false },
  });
  assert.equal(rejected.status, 429);
  assert.equal(rejected.json.error.code, "rate_limited");

  const queued: { key: string; id: string }[] = [];
  for (const key of keys) {
    const res = await submit(key);
    assert.equal(res.status, 202);
    assert.equal(res.json.status, "queued");
    assert.equal(typeof res.json.queuedAt, "number");
    assert.equal(res.json.queuePosition, queued.length + 1);
    queued.push({ key, id: res.json.id });
  }
  const { queueRows } = await control("inspectQueue");
  assert.equal(queueRows.length, 3);
  for (const row of queueRows) {
    assert.equal(row.kind, "agent");
    assert.equal(row.state, "queued");
    assert.equal(row.reason, "rate_limit");
  }
  assert.equal((await api(apiKey, "/v2/me")).json.busyAgents.queued, 3);

  const runs = await Promise.all(queued.map(({ key, id }) =>
    pollUntilTerminal(api, apiKey, `/v2/agents/${key}/runs/${id}`)));
  let previousEnd = 0;
  for (const [i, { key, id }] of queued.entries()) {
    const run = runs[i]!;
    assert.equal(run.status, "completed");
    assert.ok(run.endedAt > previousEnd, `out-of-order completion for ${key}`);
    previousEnd = run.endedAt;
    const events = await api(apiKey, `/v2/agents/${key}/events`);
    assert.equal(events.status, 200);
    const lifecycle = events.json.events.filter((e: { type: string }) => ["run_started", "run_completed"].includes(e.type));
    assert.deepEqual(lifecycle.map((e: { type: string }) => e.type), ["run_started", "run_completed"]);
    for (const event of lifecycle) assert.equal(event.runId, id);
    assert.equal(lifecycle[0].data.queueReason, "rate_limit");
    assert.equal(typeof lifecycle[0].data.queueWaitMs, "number");
    const history = await api(apiKey, `/v2/agents/${key}/history`);
    assert.equal(history.status, 200);
    assert.deepEqual(history.json.messages.map((m: { role: string }) => m.role), ["user", "assistant"]);
  }
  await empty();
});

test("admission queue: sync, raw SSE and SDK streams follow rate-limited runs through refill", { timeout: 60_000 }, async t => {
  const { api, apiKey, exhaust, submit, fetcher, origin } = await rateFixture(t, ["sync-rl", "stream-rl"]);
  await exhaust(120, 750);
  let settled = false;
  const sync = api(apiKey, "/v2/agents/sync-rl/runs", { body: { prompt: "sync-rate-ok", wait: true } })
    .finally(() => { settled = true; });
  await waitForQueued(api, apiKey);
  assert.equal(settled, false);
  const result = await sync;
  assert.equal(result.status, 200);
  assert.equal(result.json.status, "completed");
  assert.match(result.json.text, /sync-rate-ok/);

  await exhaust(120, 750);
  const queued = await submit("stream-rl");
  assert.equal(queued.status, 202);
  assert.equal(queued.json.status, "queued");
  const sse = await fetcher(`${origin}/v2/agents/stream-rl/events?runId=${queued.json.id}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "text/event-stream" },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type")!, /^text\/event-stream/);
  const frames = parseSseJsonMessages(await sse.text());
  const start = frames.findIndex(e => e.type === "run_started");
  const delta = frames.findIndex(e => e.type === "text_delta");
  const end = frames.findIndex(e => e.type === "run_completed");
  assert.ok(start >= 0 && start < delta && delta < end);
  assert.equal(frames[start]!.data.queueReason, "rate_limit");
  for (const i of [start, delta, end]) assert.equal(frames[i]!.runId, queued.json.id);

  const camel = new CamelRun({ baseUrl: origin, apiKey, fetch: fetcher });
  t.after(() => camel.close());
  const agent = await camel.agents.upsert("sdk-rl", { model: "mock/default" });
  await exhaust(120, 750);
  const stream = agent.stream("sdk-stream-rl");
  const types: string[] = [];
  for await (const event of stream) {
    types.push(event.type);
    if (event.type === "run_started") {
      assert.equal((event.data as { queueReason: string }).queueReason, "rate_limit");
    }
  }
  assert.deepEqual(types.filter(type => ["run_started", "run_completed"].includes(type)), ["run_started", "run_completed"]);
  assert.equal((await stream.result).status, "completed");
});

test("admission queue: rate-limited agent and stateless runs share the depth bound", { timeout: 60_000 }, async t => {
  const { api, apiKey, control, exhaust, submit } = await rateFixture(t, ["full-a", "full-b", "full-c"]);
  await control("queueLimits", { maxDepth: 2 });
  await exhaust(10, 10_000);
  for (const key of ["full-a", "full-b"]) {
    const res = await submit(key);
    assert.equal(res.status, 202);
    assert.equal(res.json.status, "queued");
  }
  for (const refused of [await submit("full-c"), await api(apiKey, "/v2/runs", { body: { input: "overflow" } })]) {
    assert.equal(refused.status, 429);
    assert.equal(refused.json.error.code, "admission_queue_full");
  }
  assert.equal((await api(apiKey, "/v2/me")).json.busyAgents.queued, 2);
});

test("admission queue: rate-limit expiry fails async and sync runs and returns 408 for stateless runs", { timeout: 60_000 }, async t => {
  const { api, apiKey, control, exhaust, submit, empty } = await rateFixture(t, ["expire-async", "expire-sync"]);
  await control("queueLimits", { maxAgeMs: 350 });
  await exhaust(10, 10_000);
  const queued = await submit("expire-async");
  assert.equal(queued.status, 202);
  const expired = await pollUntilTerminal(api, apiKey, `/v2/agents/expire-async/runs/${queued.json.id}`);
  assert.equal(expired.status, "failed");
  assert.equal(expired.error.code, "admission_queue_timeout");
  assert.match(expired.error.message, /rate-limit capacity/);

  const sync = await api(apiKey, "/v2/agents/expire-sync/runs", { body: { prompt: "expire-sync", wait: true } });
  assert.equal(sync.status, 200);
  assert.equal(sync.json.status, "failed");
  assert.equal(sync.json.error.code, "admission_queue_timeout");
  const stateless = await api(apiKey, "/v2/runs", { body: { input: "expire-stateless" } });
  assert.equal(stateless.status, 408);
  assert.equal(stateless.json.error.code, "admission_queue_timeout");
  await empty();
  const history = await api(apiKey, "/v3/slots/history?bucketMs=86400000");
  assert.equal(history.status, 200);
  const [peak] = history.json.buckets;
  assert.equal(peak.running, 0);
  assert.equal(peak.queued, 1);
  assert.deepEqual(peak.queuedByCause, { concurrency: 0, rate_limit: 1 });
});

test("admission queue: stateless runs release leases after refill and leave the queue on client abort", { timeout: 60_000 }, async t => {
  const { api, apiKey, control, exhaust, empty } = await rateFixture(t, []);
  await exhaust(120, 750);
  const pending = api(apiKey, "/v2/runs", { body: { input: "stateless-refill" } });
  await waitForQueued(api, apiKey);
  const { queueRows } = await control("inspectQueue");
  assert.equal(queueRows.length, 1);
  assert.equal(queueRows[0].kind, "stateless");
  assert.equal(queueRows[0].reason, "rate_limit");
  const done = await pending;
  assert.equal(done.status, 200);
  assert.equal(done.json.status, "completed");
  assert.match(done.json.text, /stateless-refill/);
  await empty();

  await exhaust(10, 10_000);
  // Wrangler's dev proxy does not propagate a pre-response HTTP disconnect to incoming request.signal,
  // so wire an AbortController into Request.signal via the fixture header to test client abort cleanup.
  const abortId = crypto.randomUUID();
  const pendingAbort = api(apiKey, "/v2/runs", {
    headers: { "x-fixture-abort-id": abortId },
    body: { input: "stateless-abort" },
  });
  await waitForQueued(api, apiKey);
  const { queueRows: abortedRows } = await control("inspectQueue");
  assert.equal(abortedRows.length, 1);
  assert.equal(abortedRows[0]!.kind, "stateless");
  assert.equal(abortedRows[0]!.reason, "rate_limit");
  const aborted = await api(apiKey, `/_queue_fixture_abort/${encodeURIComponent(abortId)}`, { method: "POST" });
  assert.equal(aborted.status, 200);
  assert.equal(aborted.json.aborted, true);
  const abortedRes = await pendingAbort;
  assert.notEqual(abortedRes.status, 200);
  await empty();
});

test("admission queue: Builder text waits for rate capacity within its deadline and cleans up on timeout", { timeout: 60_000 }, async t => {
  const { api, apiKey, exhaust, empty } = await rateFixture(t, [], true);
  const text = (timeoutMs: number) => api(apiKey, "/v2/runs/text", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: { input: "text-refill", model: "mock/default", timeoutMs },
  });
  await exhaust(120, 750);
  const pending = text(5000);
  await waitForQueued(api, apiKey);
  const done = await pending;
  assert.equal(done.status, 200);
  assert.equal(done.json.status, "completed");
  assert.match(done.json.text, /text-refill/);
  await empty();

  await exhaust(10, 10_000);
  const timed = await text(250);
  assert.equal(timed.status, 408);
  assert.equal(timed.json.error.code, "deadline_exceeded");
  await empty();
});

test("admission queue: raising RPM drains both queued runs before the original refill", { timeout: 30_000 }, async t => {
  const keys = ["raise-a", "raise-b"];
  const { api, apiKey, control, exhaust, submit, empty } = await rateFixture(t, keys);
  await exhaust(10, 10_000);
  const paths = [];
  for (const key of keys) {
    const res = await submit(key);
    assert.equal(res.status, 202);
    assert.equal(res.json.status, "queued");
    paths.push(`/v2/agents/${key}/runs/${res.json.id}`);
  }
  await control("rateLimit", { rateLimitRpm: 600 });
  const runs = await Promise.all(paths.map(path => pollUntilTerminal(api, apiKey, path, 5000)));
  assert.deepEqual(runs.map(run => run.status), ["completed", "completed"]);
  await empty();
});

test("admission queue: Managed Agents and OpenAI sessions accept rate-limited turns and reply after refill", { timeout: 60_000 }, async t => {
  const { api, apiKey, exhaust, empty } = await rateFixture(t, []);
  const request = async (path: string, body?: unknown) => {
    const res = await api(apiKey, path, { body });
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.json)}`);
    return res.json;
  };
  const environment = await request("/anthropic/v1/environments", { name: "queue", config: { type: "cloud" } });
  const agent = await request("/anthropic/v1/agents", { name: "queue-cma", model: "mock/default" });
  const session = await request("/anthropic/v1/sessions", { agent: agent.id, environment_id: environment.id });
  const eventsPath = `/anthropic/v1/sessions/${session.id}/events`;
  await exhaust(120, 750);
  await request(eventsPath, { events: [{ type: "user.message", content: [{ type: "text", text: "cma-refill" }] }] });
  await waitForQueued(api, apiKey);
  await eventually(async () => {
    const { data } = await request(eventsPath);
    assert.ok(!data.some((e: { type: string }) => e.type === "session.error"));
    const reply = data.find((e: { type: string }) => e.type === "agent.message");
    if (!reply || data.at(-1)?.type !== "session.status_idle") return false;
    assert.match(reply.content[0].text, /cma-refill/);
    return true;
  }, "Managed Agents reply and idle event");
  await empty();

  const openai = await request("/openai/v1/agents", { name: "queue-openai", model: "mock/default" });
  await exhaust(120, 750);
  const created = await request("/openai/v1/agents/sessions", {
    agent_id: openai.id, environment: { type: "none" }, input: "openai-refill",
  });
  await waitForQueued(api, apiKey);
  const path = `/openai/v1/agents/sessions/${created.id}`;
  await eventually(async () => (await request(path)).status === "idle", "OpenAI session to become idle");
  const last = (await request(`${path}/items?order=asc`)).data.at(-1);
  assert.equal(last.role, "assistant");
  assert.match(last.content[0].text, /openai-refill/);
  await empty();
});

test("admission queue: Hosted MCP reports queue position and follows rate-limited messages through refill", { timeout: 60_000 }, async t => {
  const agent = "queue-mcp";
  const { api, apiKey, exhaust, fetcher, origin } = await rateFixture(t, [agent]);
  const mcp = createMcpClient({
    defaultBearer: apiKey,
    assertOkStatus: true,
    send: init => fetcher(`${origin}/mcp`, { ...init, method: "POST", signal: AbortSignal.timeout(15_000) }),
  });
  const init = await mcp.rpc("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "queue-test", version: "1" },
  });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  const immediate = await mcp.call("send_message", { agent, message: "mcp-immediate", wait: false });
  assert.equal(immediate.isError, false, immediate.text);
  assert.equal(immediate.json.status, "running");
  assert.equal(immediate.json.queuePosition, undefined);
  const done = await mcp.call("get_run", { agent, runId: immediate.json.runId, waitSeconds: 5 });
  assert.equal(done.json.status, "completed");

  await exhaust(120, 750);
  const sent = await mcp.call("send_message", { agent, message: "mcp-queued", wait: false });
  assert.equal(sent.isError, false, sent.text);
  assert.equal(sent.json.status, "queued");
  assert.equal(typeof sent.json.runId, "string");
  assert.equal(typeof sent.json.queuedAt, "number");
  assert.equal(sent.json.queuePosition, 1);
  const run = await mcp.call("get_run", { agent, runId: sent.json.runId, waitSeconds: 5 });
  assert.equal(run.isError, false, run.text);
  assert.equal(run.json.runId, sent.json.runId);
  assert.equal(run.json.status, "completed");
  assert.match(run.json.text, /mcp-queued/);

  await exhaust(120, 750);
  const pending = mcp.call("send_message", { agent, message: "mcp-wait", waitSeconds: 5 });
  await waitForQueued(api, apiKey);
  const waited = await pending;
  assert.equal(waited.isError, false, waited.text);
  assert.equal(waited.json.status, "completed");
  assert.match(waited.json.text, /mcp-wait/);
});

test("admission queue: completed and queued replays bypass admission, invalid stateless input precedes depth checks", async t => {
  const { api, apiKey, control } = await rateFixture(t, ["idem-replay-agent"]);
  const path = "/v2/agents/idem-replay-agent/runs";
  await control("rateLimit", { rateLimitRpm: 120 });
  const completed = { prompt: "k", idempotencyKey: "k-complete" };
  const first = await api(apiKey, path, { body: completed });
  assert.equal(first.status, 200);
  assert.equal(first.json.status, "completed");
  await control("setRateTokens", { rateTokens: 1, rateUpdatedAt: Date.now() + 60_000 });
  const replay = await api(apiKey, path, { body: completed });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, first.json.id);
  assert.equal((await control("inspectRateTokens")).tokens, 1);

  await control("queueLimits", { maxDepth: 1, maxAgeMs: 60_000 });
  await control("setRateTokens", { rateTokens: 0, rateUpdatedAt: Date.now() + 10_000 });
  const post = { prompt: "q1", wait: false, idempotencyKey: "k-queued-post" };
  const queued = await api(apiKey, path, { body: post });
  assert.equal(queued.status, 202);
  assert.equal(queued.json.status, "queued");
  assert.equal((await control("inspectRateTokens")).queueRows, 1);
  const postReplay = await api(apiKey, path, { body: post });
  assert.equal(postReplay.status, 202);
  assert.equal(postReplay.json.id, queued.json.id);
  assert.equal(postReplay.json.status, "queued");
  assert.equal(postReplay.json.queuePosition, 1);

  await control("queueLimits", { maxDepth: 2 });
  const put = () => api(apiKey, "/v2/agents/idem-put-agent", {
    method: "PUT", body: { model: "mock/default", prompt: "q-put", wait: false, idempotencyKey: "k-queued-put" },
  });
  const created = await put();
  assert.equal(created.status, 202);
  assert.equal(created.json.run.status, "queued");
  assert.equal(created.json.run.queuePosition, 2);
  const before = await control("inspectQueue");
  assert.deepEqual(before.queueRows.map((r: { run_id: string }) => r.run_id), [queued.json.id, created.json.run.id]);
  const putReplay = await put();
  assert.ok([200, 202].includes(putReplay.status), JSON.stringify(putReplay.json));
  assert.equal(putReplay.json.run.id, created.json.run.id);

  for (const [body, status, code] of [
    [{ input: 123 }, 400, "invalid_request"],
    [{ input: "ok", images: "not-an-array" }, 400, "invalid_request"],
    [{ input: "ok", spendLimitUsd: 0 }, 402, "spend_limit_exceeded"],
    [{ input: "ok", spendLimitUsd: -1 }, 400, "invalid_request"],
  ] as const) {
    const res = await api(apiKey, "/v2/runs", { body });
    assert.equal(res.status, status, JSON.stringify(res.json));
    assert.equal(res.json.error.code, code);
    assert.equal((await control("inspectRateTokens")).tokens, 0);
    assert.deepEqual(await control("inspectQueue"), before);
  }
});

test("admission queue: enqueue rollback rejects the original caller and its duplicate waiter", { timeout: 15_000 }, async t => {
  const { api, apiKey, control } = await rateFixture(t, ["dup-rollback"]);
  const path = "/v2/agents/dup-rollback/runs";
  await control("delayAcquire", { delayMs: 250 });
  await control("failAcquire", { mode: "queue_full" });
  const send = () => api(apiKey, path, { body: { prompt: "first", idempotencyKey: "dup-fail-key", wait: true } });
  const first = send();
  await new Promise(resolve => setTimeout(resolve, 50));
  await eventually(async () => {
    const mid = await api(apiKey, path);
    assert.equal(mid.status, 200);
    return mid.json.runs.length === 1 && mid.json.runs[0].status === "queued";
  }, "the first caller to persist its pending run");
  for (const res of await Promise.all([first, send()])) {
    assert.equal(res.status, 429, JSON.stringify(res.json));
    assert.equal(res.json.error.code, "admission_queue_full");
  }
  assert.equal((await control("acquireStats")).acquireCalls, 1, "both callers shared one enqueue attempt");
  assert.deepEqual((await api(apiKey, path)).json.runs, []);
});

test("admission queue: provider authentication failure refunds the token and lease on POST, PUT and direct acquire", async t => {
  const { api, apiKey, control, fixture, tenantId } = await rateFixture(t, []);
  await control("rateLimit", { rateLimitRpm: 120 });
  const model = "anthropic/claude-sonnet-5-5";
  assert.equal((await api(apiKey, "/v2/providers/anthropic", {
    method: "PUT", body: { apiKey: "sk-ant-nb3" },
  })).status, 200);
  assert.equal((await control("corruptProviderKey", { provider: "anthropic" })).changes, 1);
  const agent = await api(apiKey, "/v2/agents/nb3-agent", { method: "PUT", body: { model } });
  assert.equal(agent.status, 201);
  for (const attempt of [
    () => api(apiKey, "/v2/agents/nb3-agent/runs", { body: { prompt: "x" } }),
    () => api(apiKey, "/v2/agents/nb3-agent-put", { method: "PUT", body: { model, prompt: "x" } }),
    () => fixture(tenantId, "acquireOrEnqueue", {
      runId: "nb3-direct", agentId: agent.json.id, model, includeProviderCredentials: true,
    }),
  ]) {
    await control("setRateTokens", { rateTokens: 5, rateUpdatedAt: Date.now() + 60_000 });
    const before = await control("inspectRateTokens");
    assert.equal(before.tokens, 5);
    const started = Date.now();
    const res = await attempt();
    assert.equal(res.status, 500, JSON.stringify(res.json));
    const after = await control("inspectRateTokens");
    assert.equal(after.activeLeases, 0);
    assert.equal(after.queueRows, 0);
    // A refund writes updated_at = now, so fractional refill resumes after the debit.
    assert.ok(after.tokens >= before.tokens && after.tokens <= before.tokens + (Date.now() - started + 1) * 120 / 60_000,
      `expected one refund, got ${after.tokens} tokens`);
  }
});

test("admission queue: POST and prompted PUT explicitly queue and wait on a deferred legacy AgentDO", async t => {
  const { api, apiKey, control, agentFixture, exhaust, empty } = await rateFixture(t, []);
  for (const method of ["POST", "PUT"]) {
    const path = "/v2/agents/legacy-" + method.toLowerCase();
    const agent = await api(apiKey, path, { method: "PUT", body: { model: "mock/default" } });
    assert.equal(agent.status, 201);
    assert.equal((await agentFixture(agent.json.id, "legacyDefaultRejectMode", { enabled: true })).status, 200);
    await exhaust(120, 800);
    const prompt = "legacy-" + method.toLowerCase() + "-ok";
    const request = method === "POST"
      ? api(apiKey, path + "/runs", { body: { prompt, wait: true } })
      : api(apiKey, path, { method, body: { model: "mock/default", prompt, wait: true } });
    await waitForQueued(api, apiKey);
    assert.equal((await control("inspectQueue")).queueRows[0].agent_id, agent.json.id);
    const res = await request;
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const run = method === "POST" ? res.json : res.json.run;
    assert.equal(run.status, "completed");
    assert.match(run.text, new RegExp(prompt));
    await empty();
  }
});

test("admission queue: failed timeout delivery survives TenantDO eviction and emits one failure", { timeout: 60_000 }, async t => {
  const persistDir = mkdtempSync(join(tmpdir(), "queue-failure-retry-"));
  t.after(() => rmSync(persistDir, { recursive: true, force: true }));
  const { worker, origin, admin } = await startQueueWorker(t, { persistDir });
  const { fetcher, api, fixture, agentFixture } = makeHelpers(worker, origin);
  const { apiKey, tenantId } = await CamelRun.createTenant({
    baseUrl: origin, fetch: fetcher, adminKey: admin, name: "queue-retry", initialCreditsUsd: 10,
  });
  const control = async (action: string, body?: Record<string, unknown>) => {
    const res = await fixture(tenantId, action, body);
    assert.equal(res.status, 200, action);
    return res.json;
  };
  await control("limit", { limit: 1 });
  await control("acquire", { runId: "hold-retry", agentId: "dummy", ttlMs: 60_000 });
  await control("queueLimits", { maxAgeMs: 120 });
  const path = "/v2/agents/fail-retry-agt";
  const agent = await api(apiKey, path, { method: "PUT", body: { model: "mock/default" } });
  assert.equal(agent.status, 201);
  // Arm before enqueue because workerd can deliver the expiry alarm on its own.
  assert.equal((await agentFixture(agent.json.id, "failNextFailQueuedRun", { count: 1 })).json.failQueuedCalls, 0);
  const queued = await api(apiKey, path + "/runs", { body: { prompt: "will-expire", wait: false, admission: "queue" } });
  assert.equal(queued.status, 202);
  assert.equal(queued.json.status, "queued");
  const runId = queued.json.id;
  const runPath = path + "/runs/" + runId;
  await new Promise(resolve => setTimeout(resolve, 180));
  await control("alarm");
  const { queueRows } = await control("inspectQueue");
  assert.equal(queueRows.length, 1);
  assert.equal(queueRows[0].run_id, runId);
  assert.equal(queueRows[0].state, "failing");
  assert.equal(queueRows[0].fail_code, "admission_queue_timeout");
  assert.equal((await agentFixture(agent.json.id, "failQueuedStats")).json.failQueuedCalls, 1);
  assert.equal((await api(apiKey, runPath)).json.status, "queued");

  // abort tears down the RPC too. Prove a new instance loaded the same SQLite row.
  assert.ok((await control("failNextAlarmRearm", { count: 0 })).setAlarmCalls > 0);
  await fixture(tenantId, "evict").catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal((await control("failNextAlarmRearm", { count: 0 })).setAlarmCalls, 0);
  assert.deepEqual((await control("inspectQueue")).queueRows, queueRows);
  await control("ageQueueRow", { runId, lastDispatchAt: Date.now() - 10_000 });
  await control("alarm");
  const failed = await pollUntilTerminal(api, apiKey, runPath);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "admission_queue_timeout");
  assert.deepEqual((await control("inspectQueue")).queueRows, []);
  assert.ok((await agentFixture(agent.json.id, "failQueuedStats")).json.failQueuedCalls >= 2);
  const events = await api(apiKey, path + "/events");
  assert.equal(events.status, 200);
  const failures = events.json.events.filter((e: { type: string }) => e.type === "run_failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].runId, runId);
  await control("release", { runId: "hold-retry" });
});

test("admission queue: lost stateless acquire reply releases the committed lease", async t => {
  const { api, apiKey, control, empty } = await rateFixture(t, []);
  await control("rateLimit", { rateLimitRpm: 120 });
  await control("failNextAcquireStatelessAfterCommit");
  const result = await api(apiKey, "/v2/runs", { body: { input: "ambig", model: "mock/default" } });
  assert.equal(result.status, 500, JSON.stringify(result.json));
  assert.equal((await control("acquireStats")).lostAcquireStatus, "admitted");
  await empty();
});

test("admission queue: an abandoned stateless waiter leaves the only token for its follower", async t => {
  const { api, apiKey, control, exhaust, empty } = await rateFixture(t, ["after-abandoned"]);
  await exhaust(60, 60_000);
  await control("setStatelessWaiterTtl", { ttlMs: 150 });
  const abandoned = await control("acquireOrEnqueue", {
    runId: "srun_abandoned", agentId: "srun_abandoned", kind: "stateless", model: "mock/default",
  });
  assert.equal(abandoned.status, "queued");
  const path = "/v2/agents/after-abandoned/runs";
  const next = await api(apiKey, path, { body: { prompt: "healthy-next", wait: false } });
  assert.equal(next.status, 202);
  assert.equal(next.json.queuePosition, 2);
  await new Promise(resolve => setTimeout(resolve, 200));
  await control("setRateTokens", { rateTokens: 1, rateUpdatedAt: Date.now() + 60_000 });
  await control("alarm");
  const state = await control("inspectQueue");
  assert.deepEqual(state.queueRows, []);
  assert.ok(state.activeLeases.every((row: { run_id: string }) => row.run_id === next.json.id));
  const done = await pollUntilTerminal(api, apiKey, path + "/" + next.json.id);
  assert.equal(done.status, "completed");
  assert.match(done.text, /healthy-next/);
  await empty();
});

test("admission queue: a dropped stateless wake is replayed and the dispatch is acknowledged exactly once", async t => {
  const { api, apiKey, control, exhaust, empty } = await rateFixture(t, []);
  const immediate = await api(apiKey, "/v2/runs", { body: { input: "stateless-immediate", model: "mock/default" } });
  assert.equal(immediate.status, 200);
  assert.equal(immediate.json.status, "completed");
  await empty();
  assert.deepEqual(await control("statelessStats"), { admittedWaitReplies: 0, confirmationCalls: 0, confirmedClaims: 0 });

  await exhaust(120, 700);
  await control("dropNextStatelessWaitReply");
  const pending = api(apiKey, "/v2/runs", { body: { input: "stateless-recover", model: "mock/default" } });
  await waitForQueued(api, apiKey);
  const done = await pending;
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(done.json.status, "completed");
  assert.match(done.json.text, /stateless-recover/);
  await empty();
  assert.deepEqual(await control("statelessStats"), { admittedWaitReplies: 2, confirmationCalls: 1, confirmedClaims: 1 });
});

test("admission queue: send_message rejects an inline wait on the parent's only slot but queues async work", { timeout: 20_000 }, async t => {
  const { api, apiKey, control, empty } = await rateFixture(t, []);
  await control("limit", { limit: 2 });
  const path = "/v2/agents/deadlock-leader";
  assert.equal((await api(apiKey, path, {
    method: "PUT", body: { model: "mock/default", builtins: ["delegate"] },
  })).status, 201);
  const turn = async (prompt: string) => {
    const res = await api(apiKey, path + "/runs", { body: { prompt, wait: true } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.status, "completed");
    return res.json;
  };
  const lastTool = async () => {
    const history = await api(apiKey, path + "/history");
    assert.equal(history.status, 200);
    const tool = history.json.messages.findLast((m: { role: string }) => m.role === "tool" || m.role === "toolResult");
    assert.ok(tool);
    return tool.content.text;
  };
  const spawned = await turn('[CALL:spawn_agent({"key":"wait-child","prompt":"init-child"})]');
  assert.equal(spawned.toolCalls[0].ok, true);
  const childRuns = "/v2/agents/wait-child/runs";
  await empty();
  const initial = await api(apiKey, childRuns);
  assert.equal(initial.status, 200);
  assert.equal(initial.json.runs.length, 1);
  assert.equal(initial.json.runs[0].status, "completed");

  await control("limit", { limit: 1 });
  const sync = await turn('[DELAY:100] [CALL:send_message({"childId":"wait-child","prompt":"should-fail-fast","wait":true})]');
  assert.ok(["send_message", "codemode"].includes(sync.toolCalls[0].name), sync.toolCalls[0].name);
  assert.equal(sync.toolCalls[0].ok, false);
  assert.match(await lastTool(), /concurrency_limit_exceeded|Busy agent concurrency limit reached \(1\/1\)/);
  assert.equal((await api(apiKey, childRuns)).json.runs.length, 1);
  await empty();

  const asyncTurn = await turn('[CALL:send_message({"childId":"wait-child","prompt":"async-queued-ok","wait":false})]');
  assert.ok(["send_message", "codemode"].includes(asyncTurn.toolCalls[0].name), asyncTurn.toolCalls[0].name);
  assert.equal(asyncTurn.toolCalls[0].ok, true);
  const rawReply = await lastTool();
  const marker = "\nOutput:\n";
  const outputAt = rawReply.indexOf(marker);
  const reply = JSON.parse(outputAt === -1 ? rawReply : rawReply.slice(outputAt + marker.length));
  assert.equal(reply.status, "queued");
  assert.equal(reply.queuePosition, 1);
  const child = await pollUntilTerminal(api, apiKey, childRuns + "/" + reply.id);
  assert.equal(child.status, "completed");
  assert.match(child.text, /async-queued-ok/);
  await empty();
});

async function runStartedAt(api: ReturnType<typeof makeHelpers>["api"], apiKey: string, key: string, id: string) {
  const events = await api(apiKey, `/v2/agents/${key}/events`);
  assert.equal(events.status, 200);
  const starts = events.json.events.filter((e: { type: string; runId: string }) => e.type === "run_started" && e.runId === id);
  assert.equal(starts.length, 1, key);
  assert.equal(typeof starts[0].createdAt, "number");
  return starts[0].createdAt as number;
}

test("admission queue: a head blocked on concurrency gets the next token before a lease holder", async t => {
  const { api, apiKey, control, submit, empty } = await rateFixture(t, ["nb1-a", "nb1-b", "nb1-c"]);
  await control("limit", { limit: 2 });
  await control("rateLimit", { rateLimitRpm: 10 });
  for (const key of ["nb1-a", "nb1-b"]) {
    const agent = await api(apiKey, "/v2/agents/" + key);
    assert.equal(agent.status, 200);
    await control("acquire", { runId: key, agentId: agent.json.id, ttlMs: 60_000 });
  }
  const head = await submit("nb1-c");
  assert.equal(head.status, 202);
  assert.equal(head.json.queuePosition, 1);
  assert.equal((await control("inspectQueue")).queueRows[0].reason, "concurrency");
  await control("setRateTokens", { rateTokens: 0, rateUpdatedAt: Date.now() + 60_000 });
  await control("release", { runId: "nb1-b" });
  const follower = await submit("nb1-a");
  assert.equal(follower.status, 202);
  assert.equal(follower.json.queuePosition, 2);
  const state = await control("inspectQueue");
  assert.equal(state.activeLeases.length, 1);
  assert.equal(state.activeLeases[0].run_id, "nb1-a");
  assert.deepEqual(state.queueRows.map((r: { run_id: string; reason: string }) => [r.run_id, r.reason]),
    [[head.json.id, "concurrency"], [follower.json.id, "rate_limit"]]);

  // With a token actually available, the reject path must also respect the eligible head.
  await control("setRateTokens", { rateTokens: 1, rateUpdatedAt: Date.now() + 60_000 });
  // An idempotency key moves this check from Worker preacquisition to AgentDO's acquireOrEnqueueRun.
  for (const idempotencyKey of [undefined, "nb1-direct"]) {
    const bypass = await api(apiKey, "/v2/agents/nb1-a/runs", {
      body: { prompt: "bypass", admission: "reject", wait: false, idempotencyKey },
    });
    assert.equal(bypass.status, 429);
    assert.equal(bypass.json.error.code, "rate_limited");
    assert.equal((await control("inspectRateTokens")).tokens, 1);
  }
  await control("alarm");
  const first = await pollUntilTerminal(api, apiKey, "/v2/agents/nb1-c/runs/" + head.json.id);
  assert.equal(first.status, "completed");
  const tail = "/v2/agents/nb1-a/runs/" + follower.json.id;
  assert.equal((await api(apiKey, tail)).json.status, "queued");
  await control("setRateTokens", { rateTokens: 1, rateUpdatedAt: Date.now() + 60_000 });
  await control("alarm");
  assert.equal((await pollUntilTerminal(api, apiKey, tail)).status, "completed");
  const headStart = await runStartedAt(api, apiKey, "nb1-c", head.json.id);
  const followerStart = await runStartedAt(api, apiKey, "nb1-a", follower.json.id);
  assert.ok(headStart < followerStart);
  await control("release", { runId: "nb1-a" });
  await empty();
});

test("admission queue: transient setAlarm failure retries before accepting and drains on refill", async t => {
  const { api, apiKey, control, exhaust, empty } = await rateFixture(t, ["nb4-retry"]);
  await exhaust(120, 600);
  const before = await control("failNextAlarmRearm", { count: 1 });
  const path = "/v2/agents/nb4-retry/runs";
  const queued = await api(apiKey, path, { body: { prompt: "nb4-ok", wait: false } });
  assert.equal(queued.status, 202, JSON.stringify(queued.json));
  assert.equal(queued.json.status, "queued");
  const after = await control("failNextAlarmRearm", { count: 0 });
  assert.equal(after.setAlarmCalls - before.setAlarmCalls, 2);
  // No manual drain or polling during the refill.
  await new Promise(resolve => setTimeout(resolve, 2_000));
  const done = await api(apiKey, path + "/" + queued.json.id);
  assert.equal(done.status, 200);
  assert.equal(done.json.status, "completed");
  assert.match(done.json.text, /nb4-ok/);
  await empty();
});

test("admission queue: exhausted alarm retries roll back only the new tenant and agent rows", async t => {
  const { api, apiKey, control, exhaust, submit } = await rateFixture(t, ["existing-q", "nb4-fail"]);
  await exhaust(10, 60_000);
  const existing = await submit("existing-q");
  assert.equal(existing.status, 202);
  const before = await control("inspectQueue");
  assert.equal(before.queueRows.length, 1);
  assert.equal(before.queueRows[0].run_id, existing.json.id);
  assert.equal(before.queueRows[0].state, "queued");
  // An earlier expiry forces a new alarm write even with the head's refill alarm already armed.
  await control("queueLimits", { maxAgeMs: 2_000 });
  const armed = await control("failNextAlarmRearm", { count: 4 });
  const failed = await submit("nb4-fail");
  assert.equal(failed.status, 503, JSON.stringify(failed.json));
  assert.equal(failed.json.error.code, "admission_alarm_unavailable");
  const after = await control("failNextAlarmRearm", { count: 0 });
  assert.equal(after.setAlarmCalls - armed.setAlarmCalls, 3);
  assert.deepEqual(await control("inspectQueue"), before);
  const runs = await api(apiKey, "/v2/agents/nb4-fail/runs");
  assert.equal(runs.status, 200);
  assert.deepEqual(runs.json.runs, []);
});

test("admission queue: a slow FIFO head starts before a fast follower", async t => {
  const { api, apiKey, exhaust, submit, empty } = await rateFixture(t, ["slow-head", "fast-follower"]);
  await exhaust(300, 800);
  const head = await api(apiKey, "/v2/agents/slow-head/runs", { body: { prompt: "[DELAY:250] slow-head", wait: false } });
  const tail = await submit("fast-follower");
  assert.equal(head.status, 202);
  assert.equal(tail.status, 202);
  assert.equal(head.json.queuePosition, 1);
  assert.equal(tail.json.queuePosition, 2);
  const [first, second] = await Promise.all([
    pollUntilTerminal(api, apiKey, "/v2/agents/slow-head/runs/" + head.json.id),
    pollUntilTerminal(api, apiKey, "/v2/agents/fast-follower/runs/" + tail.json.id),
  ]);
  assert.equal(first.status, "completed");
  assert.equal(second.status, "completed");
  const headStart = await runStartedAt(api, apiKey, "slow-head", first.id);
  const followerStart = await runStartedAt(api, apiKey, "fast-follower", second.id);
  assert.ok(headStart < followerStart);
  await empty();
});
