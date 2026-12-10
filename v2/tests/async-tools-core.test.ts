import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CamelRun } from "../sdk/src/index.ts";
import { startTestWorker } from "./helpers/test-worker.ts";

/**
 * Async client tool calls, the core primitive (`asyncTools: { enabled: true }`, pi/async-tool-calls.ts and
 * agent/async-tools.ts): a client tool answers its round at once with a "running" result, and the client's result
 * (`POST /v2/agents/:id/inputs/:toolCallId`) reaches the model later as a message, in a queued run of its own. Mock
 * model; the fixture
 * (`async-tools-core-worker.ts`) reaches the AgentDO for state and fault injection.
 */

const ADMIN_SECRET = "test-admin-secret-async-tools-core";

async function eventually(check: () => boolean | Promise<boolean>, description: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(description);
}

interface Row {
  call_id: string;
  run_id: string;
  tool_name: string;
  status: string;
  closed_by: string | null;
  result_json: string | null;
  delivery_key: string | null;
}
interface RunRow {
  id: string;
  status: string;
  while_running: string;
  prompt: string;
  batched_into: string | null;
  idempotency_key: string | null;
  usage_json: string;
  text: string;
  actor: string | null;
  billing_model: string | null;
  billing_key_scope: string | null;
  spend_limit_usd: number | null;
  session_budget_usd: number | null;
  settlement_enqueued_at: number | null;
  error_json: string | null;
}
type Run = { id: string; status: string; text: string; toolCalls: Array<{ id: string; name: string; ok: boolean }>; inputs: Array<{ id: string; kind: string; toolCallId: string }> };
type Answer = { ok: true; run: { id: string; status: string } } | { ok: false; reason: string };

test("async client tools: core primitive", { timeout: 420_000 }, async (t) => {
  // A webhook tool the test holds open: a slow sibling of an async call, or a turn that stays open.
  const held: ServerResponse[] = [];
  const hook = createServer((req, res) => {
    req.resume();
    req.on("end", () => held.push(res));
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  const hookUrl = `http://127.0.0.1:${(hook.address() as { port: number }).port}`;
  const releaseHook = (body: unknown = { ok: true }) => {
    for (const res of held.splice(0)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    }
  };
  t.after(() => { for (const res of held) res.destroy(); hook.closeAllConnections(); hook.close(); });

  const directory = mkdtempSync(join(tmpdir(), "camelrun-async-tools-core-"));
  const config = join(directory, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "camelrun-async-tools-core-test",
    main: fileURLToPath(new URL("./fixtures/async-tools-core-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "mock/default", CAMELFS_URL: "http://127.0.0.1:9" },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "JOBS_DO", class_name: "JobsDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "JobsDO"] },
      { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
    ],
  }));
  const worker = await startTestWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(async () => {
    await worker.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  const baseUrl = (await worker.url).origin;
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "async-tools-core", initialCreditsUsd: 10 });

  const v2 = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  };
  const call = async <T>(agentId: string, method: string, ...args: unknown[]): Promise<T> => {
    const res = await fetch(`${baseUrl}/test-async/${agentId}/${method}`, { method: "POST", body: JSON.stringify({ args }) });
    const json = (await res.json()) as { result?: T; error?: { message: string } };
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result as T;
  };
  const rows = (agentId: string) => call<Row[]>(agentId, "testAsyncRows");
  const runRows = (agentId: string) => call<RunRow[]>(agentId, "testRuns");
  const content = (text: string) => ({ content: [{ type: "text", text }] });
  /** The /v2 way to post a result: the tool call id in place of an input id. */
  const post = (agentId: string, callId: string, text: string, extra: Record<string, unknown> = {}) =>
    v2<Run & { error?: { code: string } }>("POST", `/v2/agents/${agentId}/inputs/${callId}`, { answer: content(text), wait: false, ...extra });
  const answer = async (agentId: string, callId: string, text: string, extra: Record<string, unknown> = {}) => {
    const res = await post(agentId, callId, text, extra);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  /** The Managed Agents facade's call (`respondToToolCall`), which reports refusals as reasons. */
  const respond = (agentId: string, callId: string, text: string) =>
    call<Answer>(agentId, "respondToToolCall", callId, "client_result", { answer: content(text), wait: false });
  const runOnce = async (agentId: string, prompt: string, extra: Record<string, unknown> = {}) => {
    const res = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt, wait: true, ...extra });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    return res.body;
  };
  const getRun = async (agentId: string, runId: string) => (await v2<Run>("GET", `/v2/agents/${agentId}/runs/${runId}`)).body;
  const waitRun = async (agentId: string, runId: string, status = "completed") => {
    let last: Run | undefined;
    await eventually(async () => (last = await getRun(agentId, runId)).status === status, `run ${runId} never reached ${status}`);
    return last!;
  };
  const deliveryRuns = async (agentId: string) => (await runRows(agentId)).filter((r) => r.idempotency_key?.startsWith("async:"));

  const lookup = { name: "lookup", description: "Look up an order", parameters: { type: "object", properties: { id: { type: "string" } } }, client: true };
  const slow = { name: "slow", description: "Slow webhook", url: `${hookUrl}/slow`, parameters: { type: "object", properties: {} } };
  const asyncAgent = async (key: string, extra: Record<string, unknown> = {}) => {
    const created = await v2<{ id: string; asyncTools?: unknown }>("PUT", `/v2/agents/${key}`, {
      model: "mock/default", builtins: [], tools: [lookup], asyncTools: { enabled: true }, ...extra,
    });
    assert.ok(created.status < 300, JSON.stringify(created.body));
    assert.deepEqual(created.body.asyncTools, { enabled: true });
    return created.body.id;
  };
  /** A run that makes one async lookup call and ends its turn; the call is open. */
  const openCall = async (agentId: string, id = "1", extra: Record<string, unknown> = {}) => {
    const run = await runOnce(agentId, `Look up [CALL:lookup {"id":"${id}"}]`, extra);
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.match(run.text, /Started: tool 'lookup'/, "the call answered at once that it is running");
    const callId = run.toolCalls.find((c) => c.name === "lookup")!.id;
    assert.equal((await rows(agentId)).find((r) => r.call_id === callId)!.status, "open");
    return { run, callId };
  };
  /** A turn held open on the slow webhook, by `extra.actor` / `extra.keyScope` if given. */
  const holdTurn = async (agentId: string, extra: Record<string, unknown> = {}) => {
    const before = held.length;
    const res = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt: "Wait [CALL:slow {}]", wait: false, ...extra });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    await eventually(() => held.length > before, "the slow tool never started");
    return res.body.id;
  };
  const waitEnded = async (agentId: string, runId: string) => {
    let last: Run | undefined;
    await eventually(async () => ["completed", "failed", "cancelled"].includes((last = await getRun(agentId, runId)).status), `run ${runId} never ended`);
    return last!;
  };

  await t.test("asyncTools on PUT /v2/agents is strict, off by default, stored only when on", async () => {
    const bad = await v2("PUT", "/v2/agents/async-config", { model: "mock/default", tools: [lookup], asyncTools: { enabled: true, mode: "x" } });
    assert.equal(bad.status, 400);
    assert.match(JSON.stringify(bad.body), /Unknown field in `asyncTools`: 'mode'/);
    assert.equal((await v2("PUT", "/v2/agents/async-config", { model: "mock/default", asyncTools: { enabled: "yes" } })).status, 400);
    assert.equal((await v2("PUT", "/v2/agents/async-config", { model: "mock/default", asyncTools: true })).status, 400);
    const plain = await v2<{ id: string; asyncTools?: unknown }>("PUT", "/v2/agents/async-config", { model: "mock/default", builtins: [], tools: [lookup] });
    assert.equal(plain.body.asyncTools, undefined, "off by default");
    const off = await v2<{ asyncTools?: unknown }>("PUT", "/v2/agents/async-config", { model: "mock/default", asyncTools: { enabled: false } });
    assert.equal(off.body.asyncTools, undefined, "off is not stored");
    const on = await v2<{ asyncTools?: unknown }>("PUT", "/v2/agents/async-config", { model: "mock/default", asyncTools: { enabled: true } });
    assert.deepEqual(on.body.asyncTools, { enabled: true });
    const kept = await v2<{ asyncTools?: unknown }>("PUT", "/v2/agents/async-config", { model: "mock/default", instructions: "x" });
    assert.deepEqual(kept.body.asyncTools, { enabled: true }, "an upsert without the field keeps it");
    assert.equal((await v2<{ asyncTools?: unknown }>("PUT", "/v2/agents/async-config", { model: "mock/default", asyncTools: null })).body.asyncTools, undefined);
  });

  await t.test("1: the call returns running and the run completes; the result starts a new run that reads it", async () => {
    const agentId = await asyncAgent("async-basic");
    const { run, callId } = await openCall(agentId);
    const res = await answer(agentId, callId, "order 1 shipped");
    assert.notEqual(res.id, run.id, "a new run");
    const done = await waitRun(agentId, res.id);
    assert.match(done.text, /Result of tool call .* \(lookup\):\s+order 1 shipped/, "the mock model echoes the delivered result");
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
    const entries = await call<Array<{ runId?: string; asyncResults?: unknown }>>(agentId, "testUserEntries");
    assert.deepEqual(entries.find((e) => e.runId === res.id)?.asyncResults, [{ callId, toolName: "lookup", isError: false }],
      "the input names the calls it carries");

    // 5 (duplicates): the same result again is ok and does nothing; a different one is refused (409 on /v2,
    // `not_waiting` on the facade); an unknown call is not found.
    const runsBefore = (await runRows(agentId)).length;
    assert.equal((await post(agentId, callId, "order 1 shipped")).status, 200);
    assert.equal((await post(agentId, callId, "order 1 lost")).status, 409);
    assert.deepEqual(await respond(agentId, callId, "order 1 lost"), { ok: false, reason: "not_waiting" });
    assert.equal((await runRows(agentId)).length, runsBefore, "no run for a repeated answer");
    assert.equal((await post(agentId, "mcall_nope", "x")).status, 404);
    assert.deepEqual(await respond(agentId, "mcall_nope", "x"), { ok: false, reason: "not_waiting" });
  });

  await t.test("2: a result that arrives mid-run (a slow sibling tool) is read by a run queued right behind that turn", async () => {
    const agentId = await asyncAgent("async-midrun", { tools: [lookup, slow] });
    const started = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt: 'Both [PARALLEL_CALL:lookup {"id":"2"}] [PARALLEL_CALL:slow {}]', wait: false });
    const runId = started.body.id;
    await eventually(async () => (await rows(agentId)).length === 1 && held.length === 1, "the async call and the slow sibling never started");
    const res = await answer(agentId, (await rows(agentId))[0]!.call_id, "order 2 shipped");
    const delivery = (await deliveryRuns(agentId))[0]!;
    assert.equal(delivery.id, res.id);
    assert.equal(delivery.while_running, "queue", "never steered into the open turn");
    assert.equal(delivery.status, "queued", "waits for the turn");
    assert.equal((await rows(agentId))[0]!.status, "answered", "not delivered before pi placed it");
    releaseHook();
    const turn = await waitRun(agentId, runId);
    assert.doesNotMatch(turn.text, /order 2 shipped/);
    assert.match((await waitRun(agentId, delivery.id)).text, /order 2 shipped/, "the next run reads it");
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
  });

  await t.test("3: a result during the final answer: one queued run, tracked and billed, and no run of pi's own", async () => {
    const agentId = await asyncAgent("async-final");
    const { callId } = await openCall(agentId, "3", { keyScope: "scope-a" });
    // A session run with a budget and the same key scope, whose only model call is held 2 s: the result arrives while
    // the model is giving its answer. A steer then would make pi start a run camelRun does not track.
    const second = await call<Run>(agentId, "startSessionRun", { prompt: "Think it over [DELAY:2000]", wait: false, keyScope: "scope-a" }, undefined, 5);
    await eventually(async () => (await getRun(agentId, second.id)).status === "running", "the run never started");
    await delay(300);
    const res = await answer(agentId, callId, "order 3 shipped");
    await waitRun(agentId, second.id);
    const done = await waitRun(agentId, res.id);
    assert.match(done.text, /order 3 shipped/);
    const all = await runRows(agentId);
    assert.equal(all.length, 3, "the call's run, the steered-at run and the delivery run: nothing else");
    const delivery = all.find((r) => r.id === res.id)!;
    assert.equal(delivery.while_running, "queue");
    assert.doesNotMatch(all.find((r) => r.id === second.id)!.text, /order 3 shipped/);
    assert.ok((JSON.parse(delivery.usage_json) as { costUsd: number }).costUsd > 0, `the delivery run's model call is billed: ${delivery.usage_json}`);
    assert.equal(delivery.billing_key_scope, "scope-a", "the caller's key scope");
    assert.equal(delivery.session_budget_usd, 5, "under the session budget");
    assert.ok(delivery.settlement_enqueued_at !== null, "its charge is owed");
    // pi ran exactly the three runs' inputs: nothing it started on its own.
    const entries = await call<Array<{ runId?: string }>>(agentId, "testUserEntries");
    assert.deepEqual(entries.map((e) => e.runId), all.map((r) => r.id));
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
  });

  await t.test("4: approval before result; an early answer is the call's result; finished calls take none", async () => {
    const gated = { ...lookup, requiresApproval: true };
    const agentId = await asyncAgent("async-early", { tools: [gated] });
    const paused = await runOnce(agentId, 'Look up [CALL:lookup {"id":"4"}]');
    assert.equal(paused.status, "input_required", JSON.stringify(paused));
    const callId = paused.inputs[0]!.toolCallId;
    // A result before the confirmation is refused, and stores nothing.
    assert.deepEqual(await respond(agentId, callId, "too soon"), { ok: false, reason: "not_client" });
    assert.equal((await post(agentId, callId, "too soon")).status, 404);
    assert.deepEqual(await rows(agentId), []);
    // An early answer that won the race with execute (stored as respondEarlyToAsyncToolCall stores it).
    await call(agentId, "testInsertEarly", callId, paused.id, "lookup", "order 4 shipped");
    const approved = await call<Answer>(agentId, "respondToToolCall", callId, "approval", { approved: true, wait: false });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const done = await waitRun(agentId, paused.id);
    assert.match(done.text, /order 4 shipped/);
    assert.doesNotMatch(done.text, /Started: tool/, "no placeholder");
    assert.equal((await rows(agentId))[0]!.status, "delivered");
    assert.equal((await runRows(agentId)).length, 1, "no delivery run");

    // A denied call has a result: a later client result is refused and never reaches a later prompt.
    const denied = await runOnce(agentId, 'Look up [CALL:lookup {"id":"44"}]');
    const deniedCall = denied.inputs[0]!.toolCallId;
    await call<Answer>(agentId, "respondToToolCall", deniedCall, "approval", { approved: false, wait: false });
    await waitRun(agentId, denied.id);
    assert.deepEqual(await respond(agentId, deniedCall, "zombie"), { ok: false, reason: "not_waiting" });
    assert.equal((await post(agentId, deniedCall, "zombie")).status, 404);
    await v2("POST", `/v2/agents/${agentId}/abort`, {});
    const next = await runOnce(agentId, "Anything?");
    assert.doesNotMatch((await runRows(agentId)).find((r) => r.id === next.id)!.prompt, /zombie|Result of tool call/);
  });

  await t.test("5: a result after an interrupt is ok and has no effect", async () => {
    const agentId = await asyncAgent("async-interrupted");
    const { callId } = await openCall(agentId);
    assert.ok((await v2("POST", `/v2/agents/${agentId}/abort`, {})).status < 300);
    const row = (await rows(agentId))[0]!;
    assert.equal(row.closed_by, "interrupt");
    const runsBefore = (await runRows(agentId)).length;
    await answer(agentId, callId, "order 5 shipped");
    assert.equal((await rows(agentId))[0]!.result_json, row.result_json, "the stopped result stands");
    assert.equal((await runRows(agentId)).length, runsBefore, "no run");
  });

  await t.test("6: a delivery cut off after its claim (alarm armed first) is delivered exactly once by the sweep", async () => {
    const agentId = await asyncAgent("async-crash");
    const { callId } = await openCall(agentId);
    await call(agentId, "testFailDelivery", "once");
    const before = Date.now();
    await answer(agentId, callId, "order 6 shipped");
    const armed = await call<number | null>(agentId, "testPeriodicAtDelivery");
    assert.ok(armed !== null && armed <= before + 65_000, `the sweep was armed before startRun was awaited: ${armed}`);
    const row = (await rows(agentId))[0]!;
    assert.equal(row.status, "answered");
    assert.match(row.delivery_key ?? "", /^async:/, "the batch stays claimed");
    await call(agentId, "testSweep", 0);
    assert.equal((await deliveryRuns(agentId)).length, 0, "not before its retry time");
    await call(agentId, "testSweep", 61_000);
    await call(agentId, "testSweep", 61_000);
    const delivered = await deliveryRuns(agentId);
    assert.equal(delivered.length, 1, "one run under the same key");
    assert.equal(delivered[0]!.idempotency_key, row.delivery_key);
    assert.match((await waitRun(agentId, delivered[0]!.id)).text, /order 6 shipped/);
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
    await call(agentId, "testSweep", 61_000);
    assert.equal((await deliveryRuns(agentId)).length, 1, "still one");
  });

  await t.test("6b: a delivery that keeps failing (5xx) is retried once a minute, never in a tight loop", async () => {
    const agentId = await asyncAgent("async-5xx");
    const { callId } = await openCall(agentId);
    await call(agentId, "testFailDelivery", "always");
    await answer(agentId, callId, "order 66 shipped");
    for (let i = 1; i <= 3; i++) {
      await call(agentId, "testSweep", 61_000 * i);
      const at = await call<number | null>(agentId, "testPeriodicAt");
      assert.ok(at !== null && at >= Date.now() + 55_000, `retry ${i}: next wake ${at === null ? "none" : at - Date.now()} ms from now`);
    }
    assert.equal((await deliveryRuns(agentId)).length, 0);
    await call(agentId, "testFailDelivery", "off");
    await call(agentId, "testSweep", 61_000 * 5);
    const delivered = await deliveryRuns(agentId);
    assert.equal(delivered.length, 1);
    assert.match((await waitRun(agentId, delivered[0]!.id)).text, /order 66 shipped/);
  });

  await t.test("7: a new message does not supersede or cancel an open async call", async () => {
    const agentId = await asyncAgent("async-message");
    const { callId } = await openCall(agentId);
    assert.equal((await runOnce(agentId, "Anything new?")).status, "completed");
    assert.equal((await rows(agentId))[0]!.status, "open", "still open after a message");
    const res = await answer(agentId, callId, "order 7 shipped");
    assert.match((await waitRun(agentId, res.id)).text, /order 7 shipped/);
  });

  await t.test("8: an interrupt closes open calls; the next run's prompt starts with their stopped results", async () => {
    const agentId = await asyncAgent("async-interrupt-next");
    const { callId } = await openCall(agentId);
    await v2("POST", `/v2/agents/${agentId}/abort`, {});
    const row = (await rows(agentId))[0]!;
    assert.equal(row.status, "answered");
    assert.equal(row.closed_by, "interrupt");
    assert.equal(row.delivery_key, null, "no run is started for it");
    const next = await runOnce(agentId, "What happened?");
    const prompt = (await runRows(agentId)).find((r) => r.id === next.id)!.prompt;
    assert.ok(prompt.startsWith(`Result of tool call ${callId} (lookup): it failed.\nThis tool call was stopped before it finished. Its outcome is unknown.`), prompt);
    assert.ok(prompt.endsWith("\n\nWhat happened?"), "the user's text after the results");
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
  });

  await t.test("8b: an abort cancels a queued delivery run; its results go into the next run's prompt", async () => {
    const agentId = await asyncAgent("async-abort-queued", { tools: [lookup, slow] });
    const { callId } = await openCall(agentId);
    await holdTurn(agentId);
    const res = await answer(agentId, callId, "order 8 shipped");
    assert.equal((await deliveryRuns(agentId))[0]!.status, "queued");
    await v2("POST", `/v2/agents/${agentId}/abort`, {});
    releaseHook();
    await eventually(async () => (await rows(agentId))[0]!.delivery_key === null, "the cancelled delivery was not released");
    assert.equal((await getRun(agentId, res.id)).status, "cancelled");
    assert.equal((await rows(agentId))[0]!.status, "answered");
    const next = await runOnce(agentId, "Go on");
    assert.match((await runRows(agentId)).find((r) => r.id === next.id)!.prompt, /^Result of tool call [^\n]+\(lookup\):\norder 8 shipped\n\nGo on$/);
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
  });

  await t.test("8c: a new message superseding a parked question does not strand a queued delivery", async () => {
    const refund = { name: "refund", description: "Refund", parameters: { type: "object", properties: {} }, client: true, requiresApproval: true };
    const agentId = await asyncAgent("async-supersede", { tools: [lookup, refund] });
    const { callId } = await openCall(agentId);
    const parked = await runOnce(agentId, "Refund [CALL:refund {}]");
    assert.equal(parked.status, "input_required");
    const res = await answer(agentId, callId, "order 8c shipped");
    assert.equal((await getRun(agentId, res.id)).status, "queued", "waits behind the open question");
    const msg = await runOnce(agentId, "Never mind, new topic");
    assert.equal(msg.status, "completed");
    assert.equal((await getRun(agentId, parked.id)).status, "cancelled", "the question was superseded");
    assert.match((await waitRun(agentId, res.id)).text, /order 8c shipped/, "the delivery still ran");
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
  });

  await t.test("9: a delivery after the session budget is spent starts no run; the next run's prompt carries it", async () => {
    const agentId = await asyncAgent("async-budget");
    // A Managed Agents-style session run with a $0.50 budget whose model calls cost $0.60 each.
    const spent = await call<Run>(agentId, "startSessionRun", { prompt: 'Look up [COST:0.6] [CALL:lookup {"id":"9"}]', wait: true }, undefined, 0.5);
    assert.ok(["completed", "failed", "cancelled"].includes(spent.status), JSON.stringify(spent));
    const callId = (await rows(agentId))[0]!.call_id;
    const runsBefore = (await runRows(agentId)).length;
    await answer(agentId, callId, "order 9 shipped");
    assert.equal((await runRows(agentId)).length, runsBefore, "no run is started");
    const row = (await rows(agentId))[0]!;
    assert.equal(row.status, "answered");
    assert.equal(row.delivery_key, null);
    const next = await runOnce(agentId, "Continue");
    const prompt = (await runRows(agentId)).find((r) => r.id === next.id)!.prompt;
    assert.ok(prompt.startsWith(`Result of tool call ${callId} (lookup):\n`), prompt);
    assert.match(prompt, /order 9 shipped\n\nContinue$/);
  });

  await t.test("actor and key scope: only the run's actor answers; a result never joins another actor's turn", async () => {
    const agentId = await asyncAgent("async-actors", { tools: [lookup, slow] });
    const { callId } = await openCall(agentId, "a", { actor: "alice", keyScope: "scope-a" });
    assert.equal((await post(agentId, callId, "x", { actor: "bob" })).status, 403);
    assert.equal((await post(agentId, callId, "x")).status, 403, "no actor is not alice");
    const bobTurn = await holdTurn(agentId, { actor: "bob" });
    const res = await answer(agentId, callId, "alice's order", { actor: "alice" });
    const delivery = (await deliveryRuns(agentId))[0]!;
    assert.equal(delivery.id, res.id);
    assert.equal(delivery.while_running, "queue", "not steered into bob's turn");
    assert.equal(delivery.batched_into, null);
    assert.equal(delivery.actor, "alice");
    releaseHook();
    const bob = await waitRun(agentId, bobTurn);
    assert.doesNotMatch(bob.text, /alice's order/);
    await waitRun(agentId, delivery.id);
    assert.equal((await runRows(agentId)).find((r) => r.id === delivery.id)!.billing_key_scope, "scope-a", "the caller's key scope");
  });

  await t.test("size caps: one result at most 1 MB, a decline reason 4000 chars, a batch at most 1 MB", async () => {
    const agentId = await asyncAgent("async-sizes");
    const { callId } = await openCall(agentId);
    assert.equal((await post(agentId, callId, "x".repeat(1_000_001))).status, 413);
    // Multi-byte text: 400,000 characters but 1.2 MB of UTF-8.
    assert.equal((await post(agentId, callId, "€".repeat(400_000))).status, 413);
    assert.equal((await v2("POST", `/v2/agents/${agentId}/inputs/${callId}`, { approved: false, message: "m".repeat(4_001) })).status, 400);
    assert.equal((await v2("POST", `/v2/agents/${agentId}/inputs/${callId}`, { approved: "false", answer: content("x") })).status, 400, "approved must be a boolean");
    assert.equal((await v2("POST", `/v2/agents/${agentId}/inputs/${callId}`, { answer: content("x"), message: "why" })).status, 400, "a message only with a decline");
    assert.equal((await rows(agentId))[0]!.status, "open", "nothing stored");

    // Two 600 KB results, released together (a spent budget): the next run takes one, the one after the other.
    const budgeted = await asyncAgent("async-batch");
    await call<Run>(budgeted, "startSessionRun", { prompt: 'Two [COST:0.6] [PARALLEL_CALL:lookup {"id":"1"}] [PARALLEL_CALL:lookup {"id":"2"}]', wait: true }, undefined, 0.5);
    const calls = await rows(budgeted);
    assert.equal(calls.length, 2);
    for (const [i, c] of calls.entries()) await answer(budgeted, c.call_id, `${i}`.repeat(600_000));
    assert.ok((await rows(budgeted)).every((r) => r.status === "answered" && r.delivery_key === null));
    const first = await runOnce(budgeted, "One");
    const firstPrompt = (await runRows(budgeted)).find((r) => r.id === first.id)!.prompt;
    assert.ok(firstPrompt.length < 700_000 && firstPrompt.endsWith("One"), `one result per batch: ${firstPrompt.length}`);
    assert.equal((await rows(budgeted)).filter((r) => r.delivery_key === null && r.status === "answered").length, 1, "the other waits");
    const second = await runOnce(budgeted, "Two");
    const secondPrompt = (await runRows(budgeted)).find((r) => r.id === second.id)!.prompt;
    assert.ok(secondPrompt.length > 600_000 && secondPrompt.endsWith("Two"));
  });

  await t.test("verify: an agent with a default verify step gets a result that arrives while a turn finishes", async () => {
    const agentId = await asyncAgent("async-verify", { tools: [lookup, slow], verify: { command: "true" } });
    const { callId } = await openCall(agentId);
    const turn = await holdTurn(agentId);
    const res = await answer(agentId, callId, "order v shipped");
    assert.equal((await deliveryRuns(agentId))[0]?.id, res.id, "the delivery was not refused");
    releaseHook();
    await waitEnded(agentId, turn);
    assert.match((await waitEnded(agentId, res.id)).text, /order v shipped/);
  });

  await t.test("batches: two large results are delivered in two bounded runs, in answer order", async () => {
    const agentId = await asyncAgent("async-two-batches");
    const run = await runOnce(agentId, 'Two [PARALLEL_CALL:lookup {"id":"1"}] [PARALLEL_CALL:lookup {"id":"2"}]');
    const calls = run.toolCalls.filter((c) => c.name === "lookup").map((c) => c.id);
    assert.equal(calls.length, 2);
    await call(agentId, "testFailDelivery", "always");
    await answer(agentId, calls[0]!, "A".repeat(600_000));
    await answer(agentId, calls[1]!, "B".repeat(600_000));
    await call(agentId, "testReleaseAll");
    await call(agentId, "testFailDelivery", "off");
    await call(agentId, "testDeliver");
    const delivered = await deliveryRuns(agentId);
    assert.equal(delivered.length, 2, "one run per batch");
    assert.ok(delivered[0]!.prompt.includes("AAAA") && !delivered[0]!.prompt.includes("BBBB"), "the older result first, alone");
    assert.ok(delivered[1]!.prompt.includes("BBBB") && !delivered[1]!.prompt.includes("AAAA"));
    for (const d of delivered) assert.ok(d.prompt.length < 700_000, `bounded: ${d.prompt.length}`);
    for (const d of delivered) await waitRun(agentId, d.id);
  });

  await t.test("batch queue mode: a delivery run is never batched with a user's run", async () => {
    const agentId = await asyncAgent("async-batch-mode", { tools: [lookup, slow], queue: { mode: "batch", windowMs: 300 } });
    const { callId } = await openCall(agentId);
    const turn = await holdTurn(agentId, { actor: "bob" });
    const user = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt: "User text", wait: false, admission: "queue" });
    assert.ok(user.status < 300, JSON.stringify(user.body));
    await answer(agentId, callId, "order b shipped");
    const delivery = (await deliveryRuns(agentId))[0]!;
    assert.equal(delivery.while_running, "queue");
    releaseHook();
    await waitEnded(agentId, turn);
    await waitEnded(agentId, delivery.id);
    await waitEnded(agentId, user.body.id);
    const all = await runRows(agentId);
    assert.equal(all.find((r) => r.id === delivery.id)!.batched_into, null);
    assert.notEqual(all.find((r) => r.id === user.body.id)!.batched_into, delivery.id);
    assert.match(all.find((r) => r.id === delivery.id)!.text, /order b shipped/);
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
  });

  await t.test("turning the flag off does not strand a claimed batch", async () => {
    const agentId = await asyncAgent("async-flag-off");
    const { callId } = await openCall(agentId);
    await call(agentId, "testFailDelivery", "once");
    await answer(agentId, callId, "order f shipped");
    assert.match((await rows(agentId))[0]!.delivery_key ?? "", /^async:/);
    const off = await v2<{ asyncTools?: unknown }>("PUT", "/v2/agents/async-flag-off", { model: "mock/default", asyncTools: { enabled: false } });
    assert.equal(off.body.asyncTools, undefined);
    assert.ok((await call<number | null>(agentId, "testPeriodicAt")) !== null, "the sweep stays armed");
    await call(agentId, "testSweep", 61_000);
    const delivered = await deliveryRuns(agentId);
    assert.equal(delivered.length, 1);
    assert.match((await waitRun(agentId, delivered[0]!.id)).text, /order f shipped/);
  });

  await t.test("removing the tool, or a context reset, closes open calls", async () => {
    const agentId = await asyncAgent("async-removed");
    await openCall(agentId);
    const updated = await v2("PUT", "/v2/agents/async-removed", { model: "mock/default", builtins: [], tools: [{ ...lookup, url: `${hookUrl}/now-a-webhook` }] });
    assert.ok(updated.status < 300, JSON.stringify(updated.body));
    const row = (await rows(agentId))[0]!;
    assert.equal(row.status, "answered");
    assert.equal(row.closed_by, "tool_removed", "a client tool given a url is no longer the client's");

    const reset = await asyncAgent("async-reset");
    const { callId } = await openCall(reset);
    const res = await v2("POST", `/v2/agents/${reset}/reset-context`, { summary: "fresh start" });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    assert.equal((await rows(reset))[0]!.status, "delivered", "closed with the context");
    await answer(reset, callId, "late");
    const next = await runOnce(reset, "Hello");
    assert.doesNotMatch((await runRows(reset)).find((r) => r.id === next.id)!.prompt, /Result of tool call/);
  });

  await t.test("owners: closed calls start no run, an answer gets its own run, a refused scope strands no other", async () => {
    const agentId = await asyncAgent("async-owners", { tools: [lookup] });
    const alice = { actor: "alice", keyScope: "scope-a" };
    const bob = { actor: "bob", keyScope: "scope-b" };
    // Alice: two calls in one run; one result her scope refuses (released, unclaimed), then an interrupt closes the
    // other. Neither starts a run.
    const aliceRun = await runOnce(agentId, 'Two [PARALLEL_CALL:lookup {"id":"a1"}] [PARALLEL_CALL:lookup {"id":"a2"}]', alice);
    const [closed, refused] = aliceRun.toolCalls.filter((c) => c.name === "lookup").map((c) => c.id) as [string, string];
    await call(agentId, "testRefuseScope", "scope-a");
    const refusedRes = await answer(agentId, refused, "alice order", { actor: "alice" });
    assert.equal(refusedRes.id, aliceRun.id, "no delivery run: the answer gets the call's own run");
    await v2("POST", `/v2/agents/${agentId}/abort`, {});
    assert.equal((await rows(agentId)).find((r) => r.call_id === closed)!.closed_by, "interrupt");
    assert.equal((await deliveryRuns(agentId)).length, 0);
    // Bob answers his own call: his run, with his actor, and nothing of alice's.
    const { callId: bobCall } = await openCall(agentId, "b1", bob);
    const bobRes = await answer(agentId, bobCall, "bob order", { actor: "bob" });
    const delivered = await deliveryRuns(agentId);
    assert.equal(delivered.length, 1, "one delivery run, bob's");
    assert.equal(bobRes.id, delivered[0]!.id, "bob gets the run carrying his call");
    assert.equal(delivered[0]!.actor, "bob");
    assert.equal(delivered[0]!.billing_key_scope, "scope-b");
    assert.doesNotMatch(delivered[0]!.prompt, /alice order|stopped before it finished/);
    assert.match((await waitRun(agentId, bobRes.id)).text, /bob order/);
    const byId = new Map((await rows(agentId)).map((r) => [r.call_id, r]));
    assert.equal(byId.get(closed)!.delivery_key, null, "the interrupted call waits for alice's next run");
    assert.equal(byId.get(refused)!.delivery_key, null, "the refused result waits for alice's next run");
    // Alice's next run carries both, ahead of her text.
    await call(agentId, "testRefuseScope", null);
    const next = await runOnce(agentId, "Hi", alice);
    const prompt = (await runRows(agentId)).find((r) => r.id === next.id)!.prompt;
    assert.ok(prompt.includes(`Result of tool call ${refused} (lookup):\nalice order`), prompt);
    assert.ok(prompt.includes(`Result of tool call ${closed} (lookup): it failed.\nThis tool call was stopped before it finished.`), prompt);
    assert.ok(prompt.startsWith("Result of tool call ") && prompt.endsWith("\n\nHi"), "both results come before the user's text");
  });

  await t.test("a queued delivery run that is cancelled, or fails on its budget before its submit, releases its results at once", async () => {
    const agentId = await asyncAgent("async-cancel-queued", { tools: [lookup, slow] });
    const { callId } = await openCall(agentId);
    const turn = await holdTurn(agentId);
    const res = await answer(agentId, callId, "order c shipped");
    assert.equal((await getRun(agentId, res.id)).status, "queued");
    const cancelled = await v2<Run>("POST", `/v2/agents/${agentId}/runs/${res.id}/cancel`, {});
    assert.equal(cancelled.body.status, "cancelled", JSON.stringify(cancelled.body));
    assert.equal((await rows(agentId))[0]!.delivery_key, null, "released in the cancel itself");
    releaseHook();
    await waitRun(agentId, turn);
    const next = await runOnce(agentId, "Next");
    assert.match((await runRows(agentId)).find((r) => r.id === next.id)!.prompt, /order c shipped\n\nNext$/);

    // A session run with a $0.50 budget spends $0.60 while a delivery waits behind it: the delivery fails on the
    // budget before it reaches pi, and its result is released for the next run at once.
    const budgeted = await asyncAgent("async-budget-queued", { tools: [lookup, slow] });
    const { callId: c2 } = await openCall(budgeted);
    const before = held.length;
    const session = await call<Run>(budgeted, "startSessionRun", { prompt: "Wait [DELAY:1500] [COST:0.6] [CALL:slow {}]", wait: false }, undefined, 0.5);
    await eventually(async () => (await getRun(budgeted, session.id)).status === "running", "the session run never started");
    const res2 = await answer(budgeted, c2, "order d shipped");
    assert.equal((await getRun(budgeted, res2.id)).status, "queued", "queued behind the session run, under its budget");
    await eventually(() => held.length > before, "the slow tool never started");
    releaseHook();
    await waitEnded(budgeted, session.id);
    const failed = await waitEnded(budgeted, res2.id);
    assert.equal(failed.status, "failed", JSON.stringify(failed));
    assert.equal((failed as Run & { error?: { code: string } }).error?.code, "spend_limit_exceeded");
    assert.equal((await rows(budgeted))[0]!.delivery_key, null, "released when the run failed");
    assert.equal((await rows(budgeted))[0]!.status, "answered");
  });

  await t.test("10: with the flag off a client tool parks on an input, as before, and writes no async row", async () => {
    const created = await v2<{ id: string }>("PUT", "/v2/agents/async-off", { model: "mock/default", builtins: [], tools: [lookup] });
    const agentId = created.body.id;
    const paused = await runOnce(agentId, 'Look up [CALL:lookup {"id":"10"}]');
    assert.equal(paused.status, "input_required");
    assert.equal(paused.inputs[0]!.kind, "question");
    assert.deepEqual(await rows(agentId), []);
  });
});
