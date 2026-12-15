import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { handleOpsMcpRequest } from "../ops-mcp/ops-mcp.ts";
import { admissionCursor, admissionParams, decodeAdmissionCursor, forwardAdmission, normalizeAdmissionEvent,
  type AdmissionInput, type AdmissionPage, type AdmissionSummary } from "../worker/src/admission-events.ts";
import { admissionToolSchemas } from "../worker/src/hosted-mcp-admission.ts";
import type { tools } from "../worker/src/pi/codemode.d.ts";
import { createMcpClient, MCP_ACCEPT } from "./helpers/mcp-client.ts";

test("admission validation, redaction, cursor and hosted tool types", () => {
  const pair = { id: 31, at: Date.now() };
  assert.deepEqual(decodeAdmissionCursor(admissionCursor(pair)), pair);
  for (const cursor of ["bad", "e30", admissionCursor({ ...pair, id: -1 })]) assert.throws(() => decodeAdmissionCursor(cursor));
  assert.doesNotThrow(() => forwardAdmission({} as never, "t", { kind: "agent_busy" }));
  assert.equal(normalizeAdmissionEvent({ kind: "agent_busy", detail: "unsafe@example.com" }).detail, undefined);
  const schemas = admissionToolSchemas();
  const query: Parameters<typeof tools.query_admission_events>[0] = schemas.query.parse({ kind: "queued,dequeued", limit: 100 });
  const summary: Parameters<typeof tools.summarize_admission_events>[0] = schemas.summary.parse({ groupBy: "agent", days: 1 });
  assert.deepEqual(admissionParams(query, false).kinds, ["queued","dequeued"]);
  assert.equal(admissionParams(summary, true).groupBy, "agent");
  assert.equal(schemas.summary.safeParse({ days: 91 }).success, false);
  assert.equal(schemas.query.safeParse({ origin: "user" }).success, false);
  assert.equal(schemas.query.safeParse({ tenantId: "other" }).success, false);
});

test("admission events in workerd", { timeout: 90000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "admission-events-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const admin = "admission-fixture";
  const name = "admission-events-test";
  const classes = ["TenantDO", "AgentDO", "SignupGuardDO"];
  writeFileSync(config, JSON.stringify({
    name, main: fileURLToPath(new URL("./fixtures/admission-events-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: admin, VAULT_SECRET: "admission-test-vault-32-bytes-minimum", DEFAULT_MODEL: "mock/default",
      SIGNUP_MODE: "oauth_only", AUTH_RATE_LIMIT_ENABLED: "false", AUTO_SUSPEND_MODE: "enforce", NEW_TENANT_RUNS_PER_DAY: "2", NEW_TENANT_R2_BYTES: "1024" },
    services: [{ binding: "BROWSER", service: name, entrypoint: "FakeBrowser" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" }, { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: classes, new_classes: ["CodemodeSandbox"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
  t.after(() => worker.dispose());
  const base = "https://admission.test";
  const send = worker.fetch.bind(worker) as unknown as typeof fetch;
  const request = async (path: string, key?: string, body?: unknown, status = 200, method = body ? "POST" : "GET") => {
    const response = await send(base + path, { method, headers: { "content-type": "application/json",
      ...(key ? { authorization: "Bearer " + key } : { "X-Admin-Key": admin, "X-Ops-Viewer": "fixture@example.com" }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json() as any;
    assert.equal(response.status, status, path + " " + (data.error?.code ?? data.code ?? response.status));
    return data;
  };
  const create = (name: string): Promise<{ apiKey: string; tenantId: string }> => request("/v2/admin/console/oauth-login", undefined,
    { provider: "github", emailVerified: true, externalId: "admission-" + name, email: name + "@example.com", name });
  const { apiKey, tenantId } = await create("primary");
  const other = await create("secondary");
  const fixture = "/_fixture/" + tenantId + "/";
  const path = "/v2/admission-events";
  const list = (query = ""): Promise<AdmissionPage> => request(path + query, apiKey);
  const summary = (query = ""): Promise<AdmissionSummary> => request(path + "/summary" + query, apiKey);
  const agent = await request("/v2/agents/limits", apiKey, { model: "mock/default", builtins: ["browser"],
    browser: { provider: "cloudflare", engine: "chromium" } }, 201, "PUT");
  const agentId = agent.id ?? agent.agent?.id;
  assert.ok(agentId);

  await t.test("real browser, busy history import and rolled-back quota refusals", async () => {
    await request(fixture + "browser");
    const run = await request("/v2/agents/limits/runs", apiKey, { prompt: "[CALL:browser_open({})]", actor: "browser-user", wait: true });
    assert.match(run.text, /browser_session_limit/);
    await request("/v2/agents/limits/runs", apiKey, { prompt: "[DELAY:2500] busy", wait: false });
    await request("/v2/agents/limits/import-history", apiKey, { messages: [{ role: "user", content: "hello" }] }, 409);
    await request("/v2/runs", apiKey, { model: "mock/echo", input: "over" }, 429);
    const events = (await list()).events;
    assert.equal(events.find(e => e.kind === "agent_busy")?.detail, "history_import");
    assert.equal(events.find(e => e.kind === "browser_limit")?.observedValue, 1);
    assert.equal(events.find(e => e.kind === "browser_limit")?.actor, "browser-user");
    assert.equal(events.find(e => e.kind === "agent_busy")?.actor, undefined);
    const quota = events.find(e => e.kind === "quota_refused");
    assert.equal(quota?.errorCode, "new_tenant_run_quota");
    assert.equal(quota.limitValue, 2);
    assert.equal(quota.observedValue, 2);
    assert.equal(quota.actor, undefined);
    await request("/v2/agents/limits/runs", apiKey, { prompt: "over", actor: "over-quota" }, 429);
    const filtered = await list("?actor=over-quota");
    assert.equal(filtered.events[0]?.kind, "quota_refused");
    assert.equal(filtered.scope.filters.actor, "over-quota");
    assert.deepEqual(await request(fixture + "storage"), { n: 0 });
    const storage = (await list("?errorCode=new_tenant_storage_quota")).events;
    assert.equal(storage.length, 1);
    assert.equal(storage[0]!.observedValue, 1025);
  });

  const seed: AdmissionInput[] = [
    { kind: "queued", entryKind: "agent", queuePosition: 2, retryAfterMs: 15, detail: "concurrency" },
    { kind: "dequeued", waitMs: 30 }, { kind: "queue_expired", waitMs: 100, errorCode: "admission_queue_timeout" },
    { kind: "queue_full", errorCode: "admission_queue_full" }, { kind: "rate_limited", errorCode: "rate_limited" },
    { kind: "concurrency_refused", errorCode: "concurrency_limit_exceeded", limitValue: 3, observedValue: 3 },
  ];
  await request(fixture + "record", undefined, seed.map(e => ({ ...e, origin: "mcp", agentId, runId: "fixture" })));
  await t.test("tenant-scoped RPC, WAE, key resolution, stable cursor, validation and summaries", async () => {
    const first = await list("?origin=mcp&limit=2");
    const next = await list("?origin=mcp&cursor=" + first.nextCursor);
    assert.equal(new Set([...first.events, ...next.events].map(e => e.id)).size, 6);
    assert.equal(next.nextCursor, null);
    assert.equal(first.countName, "admission_events");
    assert.equal(first.count, 2);
    assert.equal(first.coverage.truncated, true);
    assert.equal(next.coverage.truncated, false);
    assert.equal(first.scope.tenantId, tenantId);
    assert.equal(first.scope.filters.origin, "mcp");
    assert.equal(first.coverage.costs, null);
    assert.ok(first.coverage.dataStartAt);
    assert.ok(first.coverage.freshnessLagMs != null && first.coverage.freshnessLagMs >= 0);
    assert.match(first.events[0].consoleUrl!, /\/runs\?run=fixture$/);
    assert.equal((await request(path, other.apiKey)).coverage.dataStartAt, null);
    assert.equal((await list("?agent=limits&kind=queued,dequeued")).events.length, 2);
    assert.equal((await list("?agent=" + agentId + "&errorCode=admission_queue_full")).events.length, 1);
    assert.equal((await list("?since=0&until=2000-01-01")).events.length, 0);
    assert.equal((await request(path, other.apiKey)).events.length, 0);
    assert.equal((await request(path + "/summary", other.apiKey)).totals.events, 0);
    for (const suffix of ["?limit=201","?origin=bogus","?kind=bad","?cursor=bad","?tenantId=other","?since=bad","/summary?days=0","/summary?groupBy=hour"])
      await request(path + suffix, apiKey, undefined, 400);
    const result = await summary("?origin=mcp&limit=2");
    assert.deepEqual(result.totals, { events: 6, refused: 3, queued: 1, expired: 1, avgWaitMs: 65, p90WaitMs: 100, maxWaitMs: 100 });
    assert.ok(result.truncated);
    assert.equal(result.coverage.truncated, true);
    assert.equal(result.scope.until, new Date(result.window.until + 1).toISOString());
    assert.equal(result.scope.groupBy, "kind");
    assert.equal(result.count, result.totals.events);
    assert.equal(result.coverage.dataStartAt, first.coverage.dataStartAt);
    assert.equal((await summary("?origin=mcp&groupBy=agent")).groups[0]?.key, agentId);
    assert.match((await summary("?groupBy=day")).groups[0]!.key, /^\d{4}-\d\d-\d\d$/);
    const points = await request(fixture + "points") as { blobs: string[]; doubles: number[] }[];
    const point = points.find(p => p.blobs[4] === "concurrency_refused")!;
    assert.deepEqual(point.blobs.slice(0,6), ["admission_event", tenantId, agentId, "fixture", "concurrency_refused","mcp"]);
    assert.deepEqual(point.doubles.slice(11,13), [3,3]);
  });

  await t.test("read scope, hosted MCP and isolation", async () => {
    const mint = async (scopes: string[]) => (await request("/v2/tokens", apiKey, { name: scopes.join("-"), scopes }, 201)).token;
    const reader = await mint(["mcp","agent:read"]);
    const denied = await mint(["mcp"]);
    const agentToken = String(agent.agentToken ?? "");
    assert.ok(agentToken);
    await request(path, denied, undefined, 403);
    await request(path, agentToken, undefined, 403);
    await request(path + "/summary", agentToken, undefined, 403);
    await request(path, reader);
    const mcp = createMcpClient({ defaultBearer: reader, send: init => send(base + "/v2/mcp", { ...init, method: "POST" }) });
    const page = await mcp.call("query_admission_events", { kind: "queued" });
    assert.equal(page.json.events[0].queuePosition, 2);
    assert.equal(page.json.coverage.sampled, false);
    assert.equal(page.json.scope.tenantId, tenantId);
    const grouped = (await mcp.call("summarize_admission_events", { groupBy: "agent", origin: "mcp" })).json;
    assert.equal(grouped.coverage.dataStartAt, page.json.coverage.dataStartAt);
    assert.ok(grouped.groups[0].consoleUrl.endsWith(agentId));
    assert.equal((await mcp.call("summarize_admission_events", { origin: "mcp" })).json.totals.events, 6);
    assert.equal((await mcp.call("query_admission_events", {}, other.apiKey)).json.events.length, 0);
    assert.ok((await mcp.call("query_admission_events", {}, denied)).isError);
  });

  await t.test("admin live registry, WAE SQL and read-only ops MCP", async () => {
    const opsPath = "/v2/admin/ops/admission-events";
    await request(opsPath, apiKey, undefined, 401);
    assert.equal((await request(opsPath)).available, false);
    assert.equal((await request(opsPath + "?tenantId=" + tenantId + "&kind=queued")).rows[0].events, 1);
    const call = async (source: string) => {
      const response = await handleOpsMcpRequest(new Request(base + "/ops/mcp", { method: "POST",
        headers: { "content-type": "application/json", accept: MCP_ACCEPT },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "admission_events", arguments: { source, kind: "dequeued" } } }) }),
        { V2: { fetch: async req => {
          const url = new URL(req.url);
          assert.equal(url.pathname, opsPath);
          return send(base + (source === "live" ? opsPath : fixture + "wae") + url.search, { headers: req.headers });
        } } }, { adminKey: admin, viewer: "fixture@example.com", canMutate: false });
      return (await response.json() as any).result.structuredContent;
    };
    const live = await call("live");
    assert.equal(live.rows[0].tenantId, tenantId);
    assert.equal(live.rows[0].tenantKind, "self_serve");
    const wae = await call("wae");
    assert.match(wae.sql, /SUM\(_sample_interval\)/);
    assert.match(wae.sql, /quantileExactWeighted\(0.9\)\(double1, _sample_interval\)/);
    assert.match(wae.sql, /INTERVAL '7' DAY/);
    assert.match(wae.sql, /blob5 IN \('dequeued'\)/);
    assert.equal(wae.rows[0].events, 7);
  });

  await t.test("recordQueueAdmissionEventSync maps the queue log fields", async () => {
    await request(fixture + "adapter");
    const [expired, dequeued, queued] = (await list("?agent=unit")).events;
    assert.equal(expired?.errorCode, "admission_queue_timeout");
    assert.equal(dequeued?.waitMs, 250);
    assert.equal(queued?.entryKind, "stateless");
    assert.equal(queued.detail, "rate_limit");
    assert.equal(queued.retryAfterMs, 200);
    assert.equal(queued.queuePosition, 3);
    assert.equal((await list("?kind=queue_expired")).events.filter(e => e.runId === "adapter").length, 1);
  });

  await t.test("MCP reply cap preserves cursor continuity", async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ kind: "queued", origin: "workflow", agentId,
      entryKind: "stateless", detail: "rate_limit", queuePosition: i + 1, retryAfterMs: 1000, runId: "large-" + i }));
    await request(fixture + "record", undefined, many);
    const mcp = createMcpClient({ defaultBearer: apiKey, send: init => send(base + "/v2/mcp", { ...init, method: "POST" }) });
    const page = await mcp.call("query_admission_events", { origin: "workflow", limit: 200 });
    assert.ok(Buffer.byteLength(page.text) <= 40000);
    assert.ok(page.json.nextCursor);
    assert.equal(page.json.count, page.json.events.length);
    assert.ok(page.json.cut && page.json.coverage.truncated);
    const next = await list("?origin=workflow&limit=200&cursor=" + page.json.nextCursor);
    assert.equal(page.json.events.length + next.events.length, 200);
  });

  await t.test("bounded cleanup and missing-table recording failure", async () => {
    assert.deepEqual(await request("/_fixture/" + other.tenantId + "/prune"), { capped: { first: 49, n: 50000 }, expired: { remaining: 0 } });
  });

  await t.test("wired queue, refusal, expiry, origin and negative inline/replay/failure cases", async () => {
    const q = await create("queueflow");
    const qfix = "/_fixture/" + q.tenantId + "/";
    await request(qfix + "fund");
    const qList = (qs = ""): Promise<AdmissionPage> => request(path + qs, q.apiKey);
    const pollRun = async (agentKey: string, runId: string) => {
      for (let i = 0; i < 60; i++) {
        const rec = await request("/v2/agents/" + agentKey + "/runs/" + runId, q.apiKey);
        if (rec.status === "completed" || rec.status === "failed" || rec.status === "cancelled") return rec;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error("Run timed out: " + runId);
    };

    const withBlocker = async <T>(fixturePath: string, key: string, agentKey: string, agentId: string, check: () => Promise<T>) => {
      await request(fixturePath + "hold-slot", undefined, { agentId });
      try {
        const blocker = await request("/v2/agents/" + agentKey + "/runs", key, { prompt: "hold slot", wait: false }, 200);
        assert.equal(await request(fixturePath + "slot-held"), blocker.id);
        return { blocker, result: await check() };
      } finally {
        await request(fixturePath + "resume-slot");
      }
    };

    const a1 = await request("/v2/agents/alpha", q.apiKey, { model: "mock/default" }, 201, "PUT");
    const a2 = await request("/v2/agents/beta", q.apiKey, { model: "mock/default" }, 201, "PUT");
    const a3 = await request("/v2/agents/gamma", q.apiKey, { model: "mock/default" }, 201, "PUT");

    // 1. Negative: inline admissions emit no queued/dequeued events.
    const inlineRun = await request("/v2/agents/alpha/runs", q.apiKey, { prompt: "fast inline", wait: true });
    assert.equal(inlineRun.status, "completed");
    const inlineStateless = await request("/v2/runs", q.apiKey, { model: "mock/echo", input: "inline stateless" });
    assert.equal(inlineStateless.status, "completed");
    assert.equal((await qList("?kind=queued,dequeued")).events.length, 0);

    // 2. Concurrency queue: reject -> concurrency_refused, queue -> queued, overflow -> queue_full, drain -> dequeued.
    await request(qfix + "set-limits", undefined, { concurrencyLimit: 1, rateLimitRpm: 600, maxDepth: 1 });
    const { blocker, result: queuedBeta } = await withBlocker(qfix, q.apiKey, "alpha", a1.id, async () => {
      const rejectedConc = await request("/v2/agents/beta/runs", q.apiKey, { prompt: "reject me", actor: "reject-user", admission: "reject", wait: true }, 429);
      assert.equal(rejectedConc.error.code, "concurrency_limit_exceeded");
      const concEvs = (await qList("?kind=concurrency_refused")).events;
      assert.equal(concEvs.length, 1);
      assert.equal(concEvs[0]!.agentId, a2.id);
      assert.equal(concEvs[0]!.actor, "reject-user");
      assert.equal(concEvs[0]!.userId, "reject-user");
      assert.equal(concEvs[0]!.detail, "at_capacity");
      assert.equal(concEvs[0]!.limitValue, 1);
      assert.equal(concEvs[0]!.observedValue, 1);
      assert.equal((await qList("?kind=queued")).events.length, 0);

      const queuedBeta = await request("/v2/agents/beta/runs", q.apiKey, { prompt: "queue me", actor: "chat-7", wait: false }, 202);
      const replayQueued = await request(qfix + "replay-queue", undefined, { runId: queuedBeta.id, agentId: a2.id });
      assert.equal(replayQueued.status, "queued");
      const overflowGamma = await request("/v2/agents/gamma/runs", q.apiKey, { prompt: "full queue", actor: "overflow", wait: false }, 429);
      assert.equal(overflowGamma.error.code, "admission_queue_full");
      const overflowGammaDirect = await request("/v2/agents/gamma/runs", q.apiKey, { prompt: "direct full queue", actor: "direct", idempotencyKey: "direct-qfull", wait: false }, 429);
      assert.equal(overflowGammaDirect.error.code, "admission_queue_full");
      return queuedBeta;
    });
    assert.equal((await pollRun("alpha", blocker.id)).status, "completed");
    assert.equal((await pollRun("beta", queuedBeta.id)).status, "completed");

    const queuedBetaEvs = (await qList("?kind=queued&agent=beta")).events;
    assert.equal(queuedBetaEvs.length, 1);
    assert.equal(queuedBetaEvs[0]!.runId, queuedBeta.id);
    assert.equal(queuedBetaEvs[0]!.detail, "concurrency");
    assert.equal(queuedBetaEvs[0]!.queuePosition, 1);
    assert.equal(queuedBetaEvs[0]!.entryKind, "agent");

    const dequeuedBetaEvs = (await qList("?kind=dequeued")).events;
    assert.equal(dequeuedBetaEvs.length, 1);
    assert.equal(dequeuedBetaEvs[0]!.runId, queuedBeta.id);
    assert.equal(dequeuedBetaEvs[0]!.detail, "concurrency");
    assert.equal(dequeuedBetaEvs[0]!.entryKind, "agent");
    assert.ok((dequeuedBetaEvs[0]!.waitMs ?? -1) > 0);
    assert.equal(dequeuedBetaEvs.some(e => e.runId === blocker.id), false);

    const fullEvs = (await qList("?kind=queue_full")).events;
    assert.equal(fullEvs.length, 2);
    assert.deepEqual(fullEvs.map(e => e.actor).sort(), ["direct", "overflow"]);
    assert.ok(fullEvs.every(e => e.agentId === a3.id && e.errorCode === "admission_queue_full" && e.limitValue === 1 && e.observedValue === 1));
    assert.equal((await qList("?kind=queued&agent=gamma")).events.length, 0);

    const byActor = (await qList("?actor=chat-7")).events;
    assert.deepEqual(byActor.map(e => [e.kind, e.actor, e.userId]),
      [["dequeued", "chat-7", "chat-7"], ["queued", "chat-7", "chat-7"]]);
    await request("/v2/users/customer/aliases", q.apiKey, { aliases: ["chat-7"] });
    assert.deepEqual((await qList("?actor=chat-7")).events.map(e => e.userId), ["customer", "customer"]);
    assert.equal((await qList("?actor=customer")).events.length, 0);

    // 3. Rate limit refusal + MCP stateless queue + confirm replay does not double-emit.
    await request(qfix + "set-limits", undefined, { concurrencyLimit: 5, rateLimitRpm: 120, maxDepth: 10 });
    await request(qfix + "drain-runs-bucket", undefined, { tokens: 0.1 });
    const rlReject = await request("/v2/agents/beta/runs", q.apiKey, { prompt: "rl reject", actor: "limited", admission: "reject", wait: true }, 429);
    assert.equal(rlReject.error.code, "rate_limited");
    assert.deepEqual(await request(qfix + "check-api-limit", undefined, {}), { status: 429, code: "rate_limited" });

    const rlEvs = (await qList("?kind=rate_limited")).events;
    assert.equal(rlEvs.length, 2);
    const apiRl = rlEvs.find(e => e.detail === "api")!;
    assert.equal(apiRl.origin, "mcp");
    assert.equal(apiRl.actor, undefined);
    assert.ok((apiRl.retryAfterMs ?? 0) > 0);
    const runsRl = rlEvs.find(e => e.detail === "runs")!;
    assert.equal(runsRl.errorCode, "rate_limited");
    assert.equal(runsRl.actor, "limited");
    assert.ok((runsRl.retryAfterMs ?? 0) > 0);

    await request(qfix + "drain-runs-bucket", undefined, { tokens: 0.1 });
    const qMcp = createMcpClient({ defaultBearer: q.apiKey, send: init => send(base + "/v2/mcp", { ...init, method: "POST" }) });
    const mcpStateless = await qMcp.call("utilities_run", { action: "run_stateless", model: "mock/echo", input: "queued mcp" });
    assert.equal(mcpStateless.isError, false);

    const mcpQueued = (await qList("?origin=mcp&kind=queued")).events;
    assert.equal(mcpQueued.length, 1);
    assert.equal(mcpQueued[0]!.entryKind, "stateless");
    assert.equal(mcpQueued[0]!.detail, "rate_limit");
    assert.equal(mcpQueued[0]!.queuePosition, 1);
    assert.ok((mcpQueued[0]!.retryAfterMs ?? 0) > 0);

    const mcpDequeued = (await qList("?origin=mcp&kind=dequeued")).events;
    assert.equal(mcpDequeued.length, 1);
    assert.equal(mcpDequeued[0]!.runId, mcpQueued[0]!.runId);
    assert.equal(mcpDequeued[0]!.detail, "rate_limit");
    assert.equal(mcpDequeued[0]!.entryKind, "stateless");
    assert.ok((mcpDequeued[0]!.waitMs ?? -1) > 0);

    assert.deepEqual(await request(qfix + "confirm-stateless", undefined, { runId: mcpQueued[0]!.runId }), { confirmed: false });
    assert.equal((await qList("?origin=mcp&kind=dequeued")).events.length, 1);

    // 4. Queue expiry (`queue_expired`) with real timeout.
    await request(qfix + "set-limits", undefined, { concurrencyLimit: 1, rateLimitRpm: 600, maxAgeMs: 150 });
    const { blocker: holder, result: expiring } = await withBlocker(qfix, q.apiKey, "alpha", a1.id, async () => {
      const expiring = await request("/v2/agents/beta/runs", q.apiKey, { prompt: "expire me", actor: "expiring", wait: false }, 202);
      const failed = await pollRun("beta", expiring.id);
      assert.equal(failed.status, "failed");
      assert.equal(failed.error.code, "admission_queue_timeout");
      return expiring;
    });
    assert.equal((await pollRun("alpha", holder.id)).status, "completed");

    const expiredEvs = (await qList("?kind=queue_expired")).events.filter(e => e.runId === expiring.id);
    assert.equal(expiredEvs.length, 1);
    assert.equal(expiredEvs[0]!.actor, "expiring");
    assert.equal(expiredEvs[0]!.errorCode, "admission_queue_timeout");
    assert.equal(expiredEvs[0]!.detail, "concurrency");
    assert.ok((expiredEvs[0]!.waitMs ?? 0) >= 100);
    assert.equal((await qList("?kind=dequeued")).events.some(e => e.runId === expiring.id), false);

    // 5. Hosted MCP query & summary cover the newly wired kinds.
    for (const k of ["queued", "dequeued", "queue_expired", "queue_full", "rate_limited", "concurrency_refused"]) {
      assert.ok((await qMcp.call("query_admission_events", { kind: k })).json.events.length >= 1, "expected MCP events for " + k);
    }
    const linked = (await qMcp.call("query_admission_events", { actor: "chat-7" })).json as AdmissionPage;
    assert.deepEqual(linked.events.map(e => [e.kind, e.actor, e.userId]),
      [["dequeued", "chat-7", "customer"], ["queued", "chat-7", "customer"]]);
    assert.equal((await qMcp.call("summarize_admission_events", { actor: "chat-7" })).json.totals.events, 2);
    await request("/v2/users/customer", q.apiKey, undefined, 200, "DELETE");
    assert.equal((await qList("?actor=chat-7")).events.length, 0);
    const afterPurge = (await qList()).events.filter(e => e.runId === queuedBeta.id);
    assert.equal(afterPurge.length, 2);
    assert.ok(afterPurge.every(e => e.actor === undefined && e.userId === undefined));
    const qMcpSum = (await qMcp.call("summarize_admission_events", { groupBy: "kind" })).json as AdmissionSummary;
    assert.deepEqual(
      { events: qMcpSum.totals.events, queued: qMcpSum.totals.queued, refused: qMcpSum.totals.refused, expired: qMcpSum.totals.expired },
      { events: 11, queued: 3, refused: 5, expired: 1 },
    );

    // 6. Negative: missing admission_events table / recording failure never breaks inline, queued or refusal paths.
    const broken = await create("brokenrec");
    const bfix = "/_fixture/" + broken.tenantId + "/";
    await request(bfix + "fund");
    await request(bfix + "drop-table");
    const b1 = await request("/v2/agents/b1", broken.apiKey, { model: "mock/default" }, 201, "PUT");
    await request("/v2/agents/b2", broken.apiKey, { model: "mock/default" }, 201, "PUT");
    assert.equal((await request("/v2/agents/b1/runs", broken.apiKey, { prompt: "inline", wait: true })).status, "completed");
    await request(bfix + "set-limits", undefined, { concurrencyLimit: 1, rateLimitRpm: 600 });
    const { blocker: bHold, result: bQueue } = await withBlocker(bfix, broken.apiKey, "b1", b1.id, async () => {
      await request("/v2/agents/b2/runs", broken.apiKey, { prompt: "reject still 429", admission: "reject", wait: true }, 429);
      const bQueue = await request("/v2/agents/b2/runs", broken.apiKey, { prompt: "queue still works", wait: false }, 202);
      return bQueue;
    });
    for (const [k, r] of [["b1", bHold], ["b2", bQueue]] as const) {
      let done = false;
      for (let i = 0; i < 60 && !done; i++) {
        const st = await request("/v2/agents/" + k + "/runs/" + r.id, broken.apiKey);
        if (st.status === "completed") done = true;
        else await new Promise(res => setTimeout(res, 50));
      }
      assert.ok(done);
    }
  });
});
