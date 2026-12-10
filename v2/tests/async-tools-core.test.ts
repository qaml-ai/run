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
 * Async client tool calls, the core primitive (`AgentConfig.asyncTools.enabled`, pi/async-tool-calls.ts and
 * agent/async-tools.ts): a client tool answers its round at once with a "running" result, and the client's result
 * reaches the model later as a message. Mock model; the fixture (`async-tools-core-worker.ts`) reaches the AgentDO.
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
}
type Run = { id: string; status: string; text: string; toolCalls: Array<{ id: string; name: string; ok: boolean }>; inputs: Array<{ id: string; kind: string }> };
type Answer = { ok: true; run: { id: string; status: string } } | { ok: false; reason: string };

test("async client tools: core primitive", { timeout: 300_000 }, async (t) => {
  // A webhook tool the test holds open: a slow sibling of an async call in the same round.
  const held: ServerResponse[] = [];
  const hook = createServer((req, res) => {
    req.resume();
    req.on("end", () => held.push(res));
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  const hookUrl = `http://127.0.0.1:${(hook.address() as { port: number }).port}`;
  const releaseHook = (body: unknown) => {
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
    vars: {
      ADMIN_SECRET,
      VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!",
      DEFAULT_MODEL: "mock/default",
      CAMELFS_URL: "http://127.0.0.1:9",
    },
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
  const answer = (agentId: string, callId: string, text: string, isError = false) =>
    call<Answer>(agentId, "respondToToolCall", callId, "client_result", {
      answer: isError ? { is_error: true, content: [{ type: "text", text }] } : { content: [{ type: "text", text }] },
      wait: false,
    });
  const runOnce = async (agentId: string, prompt: string, extra: Record<string, unknown> = {}) => {
    const res = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt, wait: true, ...extra });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    return res.body;
  };
  const waitRun = async (agentId: string, runId: string, status = "completed") => {
    let last: Run | undefined;
    await eventually(async () => {
      last = (await v2<Run>("GET", `/v2/agents/${agentId}/runs/${runId}`)).body;
      return last.status === status;
    }, `run ${runId} never reached ${status}`);
    return last!;
  };

  const lookup = { name: "lookup", description: "Look up an order", parameters: { type: "object", properties: { id: { type: "string" } } }, client: true };
  const asyncAgent = async (key: string, tools: unknown[] = [lookup]) => {
    const created = await v2<{ id: string }>("PUT", `/v2/agents/${key}`, { model: "mock/default", builtins: [], tools });
    assert.ok(created.status < 300, JSON.stringify(created.body));
    assert.deepEqual(await call(created.body.id, "testSetAsync", { enabled: true }), { enabled: true });
    return created.body.id;
  };
  /** A run that makes one async lookup call and ends its turn; the call is open. */
  const openCall = async (agentId: string, id = "1") => {
    const run = await runOnce(agentId, `Look up [CALL:lookup {"id":"${id}"}]`);
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.match(run.text, /Started: tool 'lookup'/, "the call answered at once that it is running");
    const callId = run.toolCalls.find((c) => c.name === "lookup")!.id;
    const row = (await rows(agentId)).find((r) => r.call_id === callId)!;
    assert.equal(row.status, "open");
    return { run, callId };
  };

  await t.test("asyncTools is strict, and off by default", async () => {
    const created = await v2<{ id: string }>("PUT", "/v2/agents/async-config", { model: "mock/default", builtins: [], tools: [lookup] });
    const agentId = created.body.id;
    await assert.rejects(() => call(agentId, "testSetAsync", { enabled: true, mode: "x" }), /Unknown field in `asyncTools`: 'mode'/);
    await assert.rejects(() => call(agentId, "testSetAsync", { enabled: "yes" }), /asyncTools.enabled` must be a boolean/);
    assert.equal(await call(agentId, "testSetAsync", { enabled: false }), null, "off is not stored");
    assert.deepEqual(await call(agentId, "testSetAsync", { enabled: true }), { enabled: true });
    assert.equal(await call(agentId, "testSetAsync", null), null);
  });

  await t.test("1: the call returns running and the run completes; the result starts a new run that reads it", async () => {
    const agentId = await asyncAgent("async-basic");
    const { run, callId } = await openCall(agentId);
    const res = await answer(agentId, callId, "order 1 shipped");
    assert.equal(res.ok, true, JSON.stringify(res));
    const next = (res as { run: { id: string } }).run.id;
    assert.notEqual(next, run.id, "a new run");
    const done = await waitRun(agentId, next);
    assert.match(done.text, /Result of tool call .* \(lookup\):\s+order 1 shipped/, "the mock model echoes the delivered result");
    const row = (await rows(agentId)).find((r) => r.call_id === callId)!;
    assert.equal(row.status, "delivered");
    assert.equal(row.closed_by, "client");

    // 5 (duplicates): the same body again is ok and does nothing; a different body is refused.
    const runsBefore = (await runRows(agentId)).length;
    const again = await answer(agentId, callId, "order 1 shipped");
    assert.equal(again.ok, true);
    const other = await answer(agentId, callId, "order 1 lost");
    assert.deepEqual(other, { ok: false, reason: "not_waiting" });
    assert.equal((await runRows(agentId)).length, runsBefore, "no run for a repeated answer");
    // An unknown call is still "not waiting".
    assert.deepEqual(await answer(agentId, "mcall_nope", "x"), { ok: false, reason: "not_waiting" });
  });

  await t.test("2: a result that arrives mid-run (a slow sibling tool) is steered into the same run", async () => {
    const slow = { name: "slow", description: "Slow webhook", url: `${hookUrl}/slow`, parameters: { type: "object", properties: {} } };
    const agentId = await asyncAgent("async-steer", [lookup, slow]);
    const started = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, {
      prompt: 'Both [PARALLEL_CALL:lookup {"id":"2"}] [PARALLEL_CALL:slow {}]',
      wait: false,
    });
    const runId = started.body.id;
    await eventually(async () => (await rows(agentId)).length === 1 && held.length === 1, "the async call and the slow sibling never started");
    const callId = (await rows(agentId))[0]!.call_id;
    const res = await answer(agentId, callId, "order 2 shipped");
    assert.equal(res.ok, true, JSON.stringify(res));
    releaseHook({ ok: true });
    const done = await waitRun(agentId, runId);
    assert.match(done.text, /order 2 shipped/, "the same run read the result after its tool round");
    const all = await runRows(agentId);
    const steer = all.find((r) => r.idempotency_key?.startsWith("async:"))!;
    assert.equal(steer.while_running, "steer");
    assert.equal(steer.batched_into, runId, "the delivery joined the open run");
    assert.equal(all.filter((r) => r.while_running !== "steer").length, 1, "no second run");
    assert.equal((await rows(agentId))[0]!.status, "delivered");
  });

  await t.test("3: a result submitted while the model gives its final answer: exactly one follow-on run, tracked and billed", async () => {
    const agentId = await asyncAgent("async-final");
    const { callId } = await openCall(agentId);
    // The next run's only model call is held for 2 s: the result arrives while the model is giving its answer.
    const second = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt: "Think it over [DELAY:2000]", wait: false });
    await eventually(async () => (await v2<Run>("GET", `/v2/agents/${agentId}/runs/${second.body.id}`)).body.status === "running", "the run never started");
    await delay(300);
    const res = await answer(agentId, callId, "order 3 shipped");
    assert.equal(res.ok, true, JSON.stringify(res));
    await waitRun(agentId, second.body.id);
    let followOn: RunRow | undefined;
    await eventually(async () => {
      followOn = (await runRows(agentId)).find((r) => r.idempotency_key?.startsWith("async:"));
      return followOn?.status === "completed";
    }, "the delivery never completed");
    const all = await runRows(agentId);
    assert.equal(all.filter((r) => r.idempotency_key?.startsWith("async:")).length, 1, "exactly one delivery run");
    assert.equal(all.filter((r) => r.while_running !== "steer").length, 2, "no other run");
    const secondRow = all.find((r) => r.id === second.body.id)!;
    // The steer reached pi while the answer was being given (held 2 s by the mock): pi placed it at the final boundary
    // and started the next run from it, which the steer's own row tracked.
    assert.equal(followOn!.batched_into, null, "the follow-on run was adopted");
    assert.doesNotMatch(secondRow.text, /order 3 shipped/, "the steered run had already answered");
    assert.match(followOn!.text, /order 3 shipped/, "the follow-on run's answer is on its row");
    // The mock reports no tokens, only a cost: a run that tracked no model call has none.
    const usage = JSON.parse(followOn!.usage_json) as { costUsd: number; firstTokenMs?: number };
    assert.ok(usage.costUsd > 0, `the follow-on run's model call is billed to its row: ${followOn!.usage_json}`);
    assert.ok(usage.firstTokenMs !== undefined, "the follow-on run was tracked while it ran");
    assert.equal((await rows(agentId)).find((r) => r.call_id === callId)!.status, "delivered");
  });

  await t.test("4: an answer posted before execute runs is the call's result, with no running step", async () => {
    const gated = { ...lookup, requiresApproval: true };
    const agentId = await asyncAgent("async-early", [gated]);
    const paused = await runOnce(agentId, 'Look up [CALL:lookup {"id":"4"}]');
    assert.equal(paused.status, "input_required", JSON.stringify(paused));
    assert.equal(paused.inputs[0]!.kind, "approval");
    const callId = (await v2<{ inputs: Array<{ toolCallId: string }> }>("GET", `/v2/agents/${agentId}/runs/${paused.id}`)).body.inputs[0]!.toolCallId;
    const early = await answer(agentId, callId, "order 4 shipped");
    assert.equal(early.ok, true, JSON.stringify(early));
    assert.equal((await rows(agentId))[0]!.delivery_key, "early");
    const approved = await call<Answer>(agentId, "respondToToolCall", callId, "approval", { approved: true, wait: false });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const done = await waitRun(agentId, paused.id);
    assert.match(done.text, /order 4 shipped/);
    assert.doesNotMatch(done.text, /Started: tool/, "no placeholder");
    assert.equal((await rows(agentId))[0]!.status, "delivered");
    assert.equal((await runRows(agentId)).length, 1, "no delivery run");
  });

  await t.test("5: an answer after an interrupt is ok and has no effect", async () => {
    const agentId = await asyncAgent("async-interrupted");
    const { callId } = await openCall(agentId);
    const aborted = await v2("POST", `/v2/agents/${agentId}/abort`, {});
    assert.ok(aborted.status < 300);
    const row = (await rows(agentId))[0]!;
    assert.equal(row.closed_by, "interrupt");
    const runsBefore = (await runRows(agentId)).length;
    const late = await answer(agentId, callId, "order 5 shipped");
    assert.equal(late.ok, true, JSON.stringify(late));
    assert.equal((await rows(agentId))[0]!.result_json, row.result_json, "the stopped result stands");
    assert.equal((await runRows(agentId)).length, runsBefore, "no run");
  });

  await t.test("6: a delivery cut off after its claim is delivered exactly once by the maintenance sweep", async () => {
    const agentId = await asyncAgent("async-crash");
    const { callId } = await openCall(agentId);
    await call(agentId, "testFailNextDelivery");
    const before = Date.now();
    const res = await answer(agentId, callId, "order 6 shipped");
    assert.equal(res.ok, true, "the answer is stored even though the delivery failed");
    const row = (await rows(agentId))[0]!;
    assert.equal(row.status, "answered");
    assert.match(row.delivery_key ?? "", /^async:/, "the batch stays claimed");
    assert.equal((await runRows(agentId)).filter((r) => r.idempotency_key === row.delivery_key).length, 0);
    const periodicAt = await call<number | null>(agentId, "testPeriodicAt");
    assert.ok(periodicAt !== null && periodicAt <= before + 60_000 + 5_000, `the sweep is armed: ${periodicAt}`);
    await call(agentId, "testSweep", 0);
    assert.equal((await runRows(agentId)).filter((r) => r.idempotency_key === row.delivery_key).length, 0, "not before its retry time");
    await call(agentId, "testSweep", 61_000);
    await call(agentId, "testSweep", 61_000);
    const delivered = (await runRows(agentId)).filter((r) => r.idempotency_key === row.delivery_key);
    assert.equal(delivered.length, 1, "one run under the same key");
    const done = await waitRun(agentId, delivered[0]!.id);
    assert.match(done.text, /order 6 shipped/);
    await eventually(async () => (await rows(agentId))[0]!.status === "delivered", "never marked delivered");
    await call(agentId, "testSweep", 61_000);
    assert.equal((await runRows(agentId)).filter((r) => r.idempotency_key === row.delivery_key).length, 1, "still one");
  });

  await t.test("7: a new message does not supersede or cancel an open async call", async () => {
    const agentId = await asyncAgent("async-message");
    const { callId } = await openCall(agentId);
    const msg = await runOnce(agentId, "Anything new?");
    assert.equal(msg.status, "completed");
    assert.equal((await rows(agentId))[0]!.status, "open", "still open after a message");
    const res = await answer(agentId, callId, "order 7 shipped");
    const done = await waitRun(agentId, (res as { run: { id: string } }).run.id);
    assert.match(done.text, /order 7 shipped/);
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
    assert.equal((await rows(agentId))[0]!.status, "delivered");
  });

  await t.test("9: a delivery after the session budget is spent starts no run; the next run's prompt carries it", async () => {
    const agentId = await asyncAgent("async-budget");
    // A Managed Agents-style session run with a $0.50 budget whose model calls cost $0.60 each.
    const spent = await call<Run>(agentId, "startSessionRun", { prompt: 'Look up [COST:0.6] [CALL:lookup {"id":"9"}]', wait: true }, undefined, 0.5);
    assert.ok(["completed", "failed", "cancelled"].includes(spent.status), JSON.stringify(spent));
    const callId = (await rows(agentId))[0]!.call_id;
    const runsBefore = (await runRows(agentId)).length;
    const res = await answer(agentId, callId, "order 9 shipped");
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal((await runRows(agentId)).length, runsBefore, "no run is started");
    const row = (await rows(agentId))[0]!;
    assert.equal(row.status, "answered");
    assert.equal(row.delivery_key, null);
    const next = await runOnce(agentId, "Continue");
    const prompt = (await runRows(agentId)).find((r) => r.id === next.id)!.prompt;
    assert.ok(prompt.startsWith(`Result of tool call ${callId} (lookup):\n`), prompt);
    assert.match(prompt, /order 9 shipped\n\nContinue$/);
    assert.equal((await rows(agentId))[0]!.status, "delivered");
  });

  await t.test("removing the tool closes its open calls", async () => {
    const agentId = await asyncAgent("async-removed");
    await openCall(agentId);
    const updated = await v2("PUT", "/v2/agents/async-removed", { model: "mock/default", builtins: [], tools: [] });
    assert.ok(updated.status < 300, JSON.stringify(updated.body));
    const row = (await rows(agentId))[0]!;
    assert.equal(row.status, "answered");
    assert.equal(row.closed_by, "tool_removed");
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
