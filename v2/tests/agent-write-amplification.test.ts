import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, verifyWebhook, type WebhookDelivery, type WebhookTestResult } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-write-amp";
const TOOL_NAME = "write_amp_tool";
/** Chunks a real provider sends for a ~150-token answer. */
const STREAM_CHUNKS = 120;
const CHUNK_TEXT = "word ";

interface Counters {
  statements: number;
  rowsWritten: number;
  byTable: Record<string, number>;
}

function sendChunk(res: ServerResponse, model: string, delta: object, finishReason: string | null) {
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(finishReason ? { usage: { prompt_tokens: 50, completion_tokens: 150, total_tokens: 200 } } : {}),
    })}\n\n`,
  );
  if (finishReason) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

test("AgentDO rows written per run stay bounded (no per-chunk run-row rewrites, no per-event trims)", { timeout: 90_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-write-amp-"));
  const config = join(directory, "wrangler.json");
  let toolCalls = 0;
  let streamChunks = STREAM_CHUNKS;
  const hookRequests: Array<{ path: string; method?: string; headers: IncomingHttpHeaders; body: string }> = [];
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(raw);
    if (req.url?.startsWith("/hook")) {
      hookRequests.push({ path: req.url, method: req.method, headers: req.headers, body: raw });
      res.writeHead(req.url === "/hook-fail" ? 500 : 200);
      res.end(req.url === "/hook-fail" ? "failed" : "ok");
      return;
    }
    if (req.url === "/tool") {
      toolCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const messages = body.messages as Array<{ role: string }>;
    const last = messages.at(-1)!;
    if (last.role === "user") {
      sendChunk(res, body.model, { role: "assistant", tool_calls: [{
        index: 0, id: "call_1", type: "function",
        function: { name: "codemode", arguments: JSON.stringify({ code: `return await tools.${TOOL_NAME}({ n: 1 });` }) },
      }] }, "tool_calls");
      return;
    }
    sendChunk(res, body.model, { role: "assistant", content: "" }, null);
    for (let i = 0; i < streamChunks; i++) {
      sendChunk(res, body.model, { content: CHUNK_TEXT }, null);
      await new Promise((r) => setTimeout(r, 15));
    }
    sendChunk(res, body.model, {}, "stop");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const providerUrl = `http://127.0.0.1:${address.port}`;
  t.after(() => {
    provider.closeAllConnections();
    provider.close();
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(config, JSON.stringify({
    name: "camelrun-write-amp-test",
    main: fileURLToPath(new URL("./fixtures/agent-write-amplification-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "openrouter/openai/gpt-4o-mini" },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
      { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
    ],
  }));
  // An OS-assigned port and no inspector: with wrangler's defaults (8787, 9229) concurrent test files contend for the
  // same ports, and under load unstable_startWorker never resolves (then dispose hangs too, and the file never exits).
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { tenantId, apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "Write amp", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  await camel.providers.set("openrouter", { apiKey: "fixture-provider-key", baseUrl: `${providerUrl}/v1` });

  const agent = await camel.agents.upsert("write-amp", {
    builtins: [],
    tools: [{
      name: TOOL_NAME,
      description: "A tool",
      parameters: { type: "object", properties: { n: { type: "number" } } },
      url: `${providerUrl}/tool`,
    }],
  });
  const fixture = async <T>(action: string, params = ""): Promise<T> => {
    const res = await fetch(`${baseUrl}/test-writes/${agent.id}/${action}${params}`);
    assert.ok(res.ok, `${action}: ${res.status}`);
    return res.status === 204 ? (undefined as T) : (res.json() as Promise<T>);
  };

  // Warm turn: schema creation, pi root conversation, extensions.
  const warm = await agent.run("warm up");
  assert.equal(warm.status, "completed");
  await fixture("reset");

  const expectedText = CHUNK_TEXT.repeat(STREAM_CHUNKS).trimEnd();
  const run = await agent.run("measure me");
  assert.equal(run.status, "completed");
  assert.equal(run.text.trim(), expectedText);
  assert.equal(toolCalls, 2);
  // Let the end-of-run alarm work (settlement, webhook outbox) land before counting.
  await new Promise((r) => setTimeout(r, 1_500));

  const counters = await fixture<Counters>("counters");
  const tableSnapshot = await fixture<{ databaseSize: number; tables: Record<string, { rows: number; bytes: number }> }>("tables");
  console.log("rows written for one run with a tool call and %d streamed chunks: %j", STREAM_CHUNKS, counters);
  console.log("table sizes after two runs: %j", tableSnapshot);
  const runRow = await fixture<{ status: string; text: string }>("run", `?runId=${run.id}`);
  assert.equal(runRow.status, "completed");
  assert.equal(runRow.text.trim(), expectedText);

  // Our own tables: the run row is written per step (start, each committed entry or live frame,
  // usage, end), never per streamed chunk; events hold run_started + run_completed, trimmed every
  // 32 inserts rather than on each; the periodic job row is not rewritten when its time is unchanged.
  assert.ok((counters.byTable.runs ?? 0) <= 16, `runs row writes: ${counters.byTable.runs}`);
  const reportWrites = counters.byTable.run_reports ?? 0;
  assert.ok(reportWrites > 0 && reportWrites <= 4, `run report rows written: ${reportWrites}`);
  assert.ok((counters.byTable.events ?? 0) <= 6, `events rows: ${counters.byTable.events}`);
  assert.ok((counters.byTable.camelrun_alarm_jobs ?? 0) <= 12, `job row writes: ${counters.byTable.camelrun_alarm_jobs}`);
  // Whole run including pi-durable's own tables (pi_tasks alone is ~84 of these: one status change
  // per step across five indexes). A regression that writes per chunk would add ~100 here.
  // Durable outbox: rows are written synchronously before target lookup and drained cleanly without sending
  // when no webhook is configured.
  assert.ok((counters.byTable.app_webhook_deliveries ?? 0) <= 6, `outbox row writes without a destination: ${JSON.stringify(counters.byTable)}`);
  assert.equal(tableSnapshot.tables.app_webhook_deliveries?.rows ?? 0, 0, `outbox rows must drain cleanly: ${JSON.stringify(tableSnapshot.tables.app_webhook_deliveries)}`);
  assert.equal(hookRequests.length, 0, "no webhook HTTP request should be sent without a destination");

  // With a destination the event is still delivered (at least once).
  await camel.webhooks.create({ url: `${providerUrl}/hook`, events: ["*"] });
  const hooked = await agent.run("with a webhook");
  assert.equal(hooked.status, "completed");
  const hookDeadline = Date.now() + 10_000;
  const hookEvents = () => hookRequests.map(req => String(req.headers["x-camelrun-event"]));
  let [endpoint] = await camel.webhooks.list();
  while ((!endpoint?.lastDelivery || !hookEvents().some((e) => e.startsWith("run."))) && Date.now() < hookDeadline) {
    await new Promise((r) => setTimeout(r, 200));
    [endpoint] = await camel.webhooks.list();
  }
  assert.ok(hookEvents().some((e) => e.startsWith("run.")), `webhook deliveries: ${JSON.stringify(hookEvents())}`);
  assert.equal(endpoint?.lastDelivery?.ok, true);
  assert.ok(hookEvents().includes(endpoint.lastDelivery.eventType));
  assert.equal(endpoint.lastDelivery.status, 200);
  assert.equal(endpoint.lastDelivery.attempt, 1);
  assert.equal(endpoint.lastDelivery.error, null);
  assert.equal(endpoint.lastSuccessAt, endpoint.lastDelivery.at);
  assert.equal(endpoint.consecutiveFailures, 0);

  // Regression: the periodic job's own re-arm sees its running row (past time) and used to skip the
  // push, after which the row was deleted and nothing stayed scheduled. With a pending deadline
  // (a schedule due in an hour) a FUTURE periodic job must exist once the run's alarm work is done.
  const dueAt = Date.now() + 3_600_000;
  await fixture("seed-schedule", `?dueAt=${dueAt}`);
  await new Promise((r) => setTimeout(r, 4_000)); // the expired lease fires the periodic job on its own
  const jobs = await fixture<Array<{ id: string; time: number }>>("periodic-jobs");
  assert.equal(jobs.length, 1, `periodic job rows: ${JSON.stringify(jobs)}`);
  assert.ok(jobs[0]!.time > Date.now(), `periodic job must be armed in the future: ${JSON.stringify(jobs)}`);
  assert.ok(jobs[0]!.time <= dueAt + 1_000, `periodic job must fire by the pending deadline: ${JSON.stringify(jobs)}`);

  // Executing sync webhook `write_amp_tool` via codemode adds ~80 internal pi-durable rows (nested ToolTask,
  // codemode documents, and codemode_nested_calls; observed 296) while CamelRun's own per-table caps stay flat and a
  // per-chunk regression (+120 rows -> >415) still fails loudly.
  assert.ok(counters.rowsWritten <= 330, `rows written per run: ${counters.rowsWritten}`);

  const record = async (...results: unknown[]) => {
    const res = await worker.fetch(`https://test/test-webhook-deliveries/${tenantId}`, {
      method: "POST", body: JSON.stringify(results),
    });
    assert.equal(res.status, 204);
  };

  await t.test("latest webhook status counts failures, resets on success and ignores stale results", async () => {
    const eventType = "fixture.delivery";
    const { id } = await camel.webhooks.create({ url: `${providerUrl}/hook`, events: [eventType] });
    const check = async (delivery: WebhookDelivery | null, failures: number, lastSuccessAt: number | null) => {
      const hook = (await camel.webhooks.list()).find(h => h.id === id);
      assert.deepEqual(hook?.lastDelivery, delivery);
      assert.equal(hook.consecutiveFailures, failures);
      assert.equal(hook.lastSuccessAt, lastSuccessAt);
    };
    const first: WebhookDelivery = {
      at: 100, eventId: "evt_retry", eventType, ok: false, status: 429, error: "http_429", attempt: 1, durationMs: 5,
    };
    const second = { ...first, attempt: 2, at: 200 };
    const success = { ...second, attempt: 3, at: 300, ok: true, status: 200, error: null };
    await check(null, 0, null);
    await record({ webhookId: id, ...first, ignored: "extra field" });
    await check(first, 1, null);
    await record({ webhookId: id, ...second });
    await check(second, 2, null);
    await record({ webhookId: id, ...success });
    await check(success, 0, success.at);
    await record({ webhookId: id, ...first });
    await check(success, 0, success.at);
    const later = { ...first, eventId: "evt_later", at: 400 };
    await record(null, { webhookId: id, ...later }, { webhookId: id, ...later, at: 500, error: "free text" });
    await check(later, 1, success.at);
  });

  await t.test("pauses, resumes, edits and sends signed test events to one webhook", async () => {
    streamChunks = 1; // The write measurement is complete. These runs only need a completion event.
    const path = "/hook-edit";
    const url = providerUrl + path;
    const events = ["run.completed"];
    const { id, secret, createdAt } = await camel.webhooks.create({ url, events });
    assert.ok(secret);
    const route = `https://test/v2/webhooks/${id}`;
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    for (const [method, endpoint, body, status, code] of [
      ["PATCH", "https://test/v2/webhooks/missing", { enabled: false }, 404, "not_found"],
      ["PATCH", route, {}, 400, "invalid_request"],
      ["PATCH", route, { secret: "x" }, 400, "invalid_request"],
      ["PATCH", route, { url: "https://localhost/x" }, 400, "invalid_webhook_url"],
      ["POST", "https://test/v2/webhooks", { url, events: "run.completed" }, 400, "invalid_request"],
    ] as const) {
      const res = await worker.fetch(endpoint, { method, headers, body: JSON.stringify(body) });
      assert.equal(res.status, status);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, code);
    }

    const listed = async () => {
      const hook = (await camel.webhooks.list()).find(h => h.id === id);
      assert.ok(hook);
      return hook;
    };
    const requestsTo = (path: string) => hookRequests.filter(req => req.path === path);
    const sendTest = async (path: string) => {
      const before = requestsTo(path).length;
      const { delivery } = await camel.webhooks.test(id);
      const requests = requestsTo(path).slice(before);
      assert.equal(requests.length, 1);
      const [req] = requests;
      assert.equal(req.method, "POST");
      assert.equal(req.headers["x-camelrun-event"], "webhook.test");
      assert.equal(req.headers["x-camelrun-delivery"], delivery.eventId);
      const event = await verifyWebhook({
        payload: req.body, signature: String(req.headers["x-camelrun-signature"]), secret,
      });
      assert.equal(event.id, delivery.eventId);
      assert.equal(event.type, "webhook.test");
      assert.deepEqual(event.data, { webhookId: id });
      assert.deepEqual([delivery.ok, delivery.status, delivery.error, delivery.attempt, delivery.eventType],
        [true, 200, null, 1, "webhook.test"]);
      assert.deepEqual((await listed()).lastDelivery, delivery);
      return delivery;
    };

    const first = await sendTest(path);
    const paused = await camel.webhooks.update(id, { enabled: false });
    assert.deepEqual(Object.keys(paused).sort(),
      ["consecutiveFailures", "createdAt", "enabled", "events", "id", "lastDelivery", "lastSuccessAt", "url"]);
    assert.deepEqual(paused, {
      id, url, events, enabled: false, createdAt, lastDelivery: first, lastSuccessAt: first.at, consecutiveFailures: 0,
    });
    const waitForCompletion = async (path: string, runId: string) => {
      const received = () => requestsTo(path).some(req =>
        req.headers["x-camelrun-event"] === "run.completed" && JSON.parse(req.body).data.runId === runId);
      const deadline = Date.now() + 10_000;
      while (!received() && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      assert.ok(received(), `missing run.completed for ${runId} on ${path}`);
    };
    const whilePaused = await agent.run("with the webhook paused");
    assert.equal(whilePaused.status, "completed");
    // The earlier wildcard hook witnesses this run's outbox delivery while ours is paused.
    await waitForCompletion("/hook", whilePaused.id);
    // Both hooks are sent from one Promise.all: give a wrongly delivered request time to land.
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual(await listed(), paused);
    assert.equal(requestsTo(path).length, 1);
    const testedWhilePaused = await sendTest(path);
    assert.notEqual(testedWhilePaused.eventId, first.eventId);

    assert.equal((await camel.webhooks.update(id, { enabled: true })).enabled, true);
    const resumed = await agent.run("with the webhook resumed");
    assert.equal(resumed.status, "completed");
    await waitForCompletion(path, resumed.id);

    // Give every status field a value that has to change when the URL changes.
    const failure = { ...testedWhilePaused, at: Date.now(), ok: false, status: 500, error: "http_500" as const };
    await record({ webhookId: id, url, ...failure });
    assert.equal((await listed()).consecutiveFailures, 1);
    const newUrl = providerUrl + "/hook-new";
    const moved = await camel.webhooks.update(id, { url: newUrl });
    assert.equal(moved.url, newUrl);
    assert.equal(moved.lastDelivery, null);
    assert.equal(moved.lastSuccessAt, null);
    assert.equal(moved.consecutiveFailures, 0);
    const delivered = await sendTest("/hook-new");

    const later = { ...failure, at: delivered.at + 1, eventId: "evt_later_failure" };
    await record({ webhookId: id, url, ...later }, { webhookId: id, url: null, ...later });
    assert.deepEqual((await listed()).lastDelivery, delivered);
    await record({ webhookId: id, url: newUrl, ...later });
    const failed = await listed();
    assert.deepEqual(failed.lastDelivery, later);
    assert.equal(failed.lastSuccessAt, delivered.at);
    assert.equal(failed.consecutiveFailures, 1);
    const allEvents = await camel.webhooks.update(id, { events: [] });
    assert.deepEqual(allEvents, { ...failed, events: ["*"] });
    assert.deepEqual(await camel.webhooks.update(id, { enabled: false }), { ...allEvents, enabled: false });
    const legacy = { ...delivered, at: later.at + 1, eventId: "evt_legacy" };
    await record({ webhookId: id, ...legacy });
    assert.deepEqual((await listed()).lastDelivery, legacy);

    const failing = await camel.webhooks.update(id, { url: providerUrl + "/hook-fail" });
    assert.equal(failing.consecutiveFailures, 0);
    const response = await worker.fetch(`${route}/test`, { method: "POST", headers });
    assert.equal(response.status, 200);
    const { delivery } = await response.json() as WebhookTestResult;
    assert.deepEqual([delivery.ok, delivery.status, delivery.error, delivery.attempt], [false, 500, "http_500", 1]);
    assert.equal(requestsTo("/hook-fail").length, 1);
    const afterFailure = await listed();
    assert.deepEqual(afterFailure.lastDelivery, delivery);
    assert.equal(afterFailure.consecutiveFailures, 1);
  });
});
