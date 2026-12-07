import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, defineTool } from "../sdk/src/index.ts";

/**
 * Correctness fixes in the pi-durable integration: gate deadlines are memoized, pi owns human-input expiry,
 * and a recovery crash loop is cut off. The fixture (`pi-gate-fixes-worker.ts`) can move the clock pi reads.
 */

const ADMIN_SECRET = "test-admin-secret-pi-gate-fixes";
const HOUR = 3_600_000;

async function eventually(check: () => boolean | Promise<boolean>, description: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(description);
}

interface GateState {
  inputs: Array<{ id: string; status: string; expires_at: number }>;
  run: { status: string; error_json: string | null; usage_json: string; agent_seg_started_at: number | null } | null;
  resumedSeg: number | null;
  events: string[];
  kv: Array<{ k: string; v: string }>;
}

test("pi gate fixes", { timeout: 240_000 }, async (t) => {
  // A provider whose generation for a prompt containing LOOP never answers, as a model call that exhausts
  // the isolate's memory every time; any other prompt gets a plain answer.
  const provider = { loops: 0, release: false, held: [] as ServerResponse[] };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; messages: Array<{ content?: unknown }> };
    const text = JSON.stringify(body.messages.map((m) => m.content));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({
      id: "c", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } } : {}),
    })}\n\n`);
    if (text.includes("LOOP") && !provider.release) {
      provider.loops += 1;
      chunk({ role: "assistant", content: "" }, null);
      provider.held.push(res);
      return;
    }
    chunk({ role: "assistant", content: "fine" }, null);
    chunk({}, "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const providerUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const directory = mkdtempSync(join(tmpdir(), "camelrun-pi-gate-fixes-"));
  const config = join(directory, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "camelrun-pi-gate-fixes-test",
    main: fileURLToPath(new URL("./fixtures/pi-gate-fixes-worker.ts", import.meta.url)),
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
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(async () => {
    await worker.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  const baseUrl = (await worker.url).origin;
  t.after(() => { for (const res of provider.held) res.destroy(); server.closeAllConnections(); server.close(); });
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "gate-fixes", initialCreditsUsd: 10 });
  const camel = new CamelRun({ baseUrl, apiKey });
  await camel.providers.set("openrouter", { apiKey: "fixture-provider-key", baseUrl: `${providerUrl}/v1` });
  t.after(() => camel.close());

  const gate = async <T>(agentId: string, method: string, ...args: unknown[]): Promise<T> => {
    const res = await fetch(`${baseUrl}/test-gate/${agentId}/${method}`, { method: "POST", body: JSON.stringify({ args }) });
    const text = await res.text();
    assert.ok(res.ok, `${method}: ${text}`);
    return JSON.parse(text) as T;
  };
  const wakeAt = async (agentId: string) =>
    ((await (await fetch(`${baseUrl}/test-wake/${agentId}/pi-wake`)).json()) as { wake: { at?: number } }).wake.at;
  const control = async (agentId: string, action: string) => {
    const res = await fetch(`${baseUrl}/test-wake/${agentId}/${action}`, { method: "POST", body: "{}" });
    assert.ok(res.status === 204 || res.status === 200, `${action}: ${res.status}`);
  };

  await t.test("an approval gate's deadline is fixed at the first gate, across a reopen", async () => {
    const refund = defineTool({
      name: "issueRefund",
      description: "Issue refund",
      parameters: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
      requiresApproval: true,
      execute: async ({ amount }: { amount: number }) => ({ refunded: amount }),
    });
    const agent = await camel.agents.upsert("gate-deadline", { model: "mock/default", tools: [refund], builtins: ["human"] });
    const paused = await agent.run(`Refund [CALL:issueRefund {"amount":5}]`);
    assert.equal(paused.status, "input_required");
    const first = (await gate<GateState>(agent.id, "gateState", paused.id)).inputs[0]!;
    await eventually(async () => (await wakeAt(agent.id)) !== undefined, "pi never parked on the gate");
    assert.equal(await wakeAt(agent.id), first.expires_at, "pi sleeps until the inputs row's deadline");

    // Reopen an hour later: pi runs the gate again on open, and a gate that recomputed `until` would slide.
    await gate(agent.id, "advanceClock", HOUR);
    await control(agent.id, "crash");
    await control(agent.id, "fire");
    await control(agent.id, "touch");
    assert.equal(await wakeAt(agent.id), first.expires_at, "the deadline did not move on reopen");
    const after = (await gate<GateState>(agent.id, "gateState", paused.id)).inputs;
    assert.equal(after.length, 1);
    assert.equal(after[0]!.expires_at, first.expires_at);
    await gate(agent.id, "advanceClock", -HOUR);
  });

  await t.test("an expired approval resolves once, the run continues and the tool does not run", async () => {
    let ran = 0;
    const refund = defineTool({
      name: "issueRefund",
      description: "Issue refund",
      parameters: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
      requiresApproval: true,
      execute: async () => { ran += 1; return { ok: true }; },
    });
    const agent = await camel.agents.upsert("gate-expiry", { model: "mock/default", tools: [refund], builtins: ["human"] });
    const paused = await agent.run(`Refund [CALL:issueRefund {"amount":5}]`);
    assert.equal(paused.status, "input_required");
    const input = paused.inputs[0]!;
    // Agent time: input_required closed the segment, so the wait below is never billed.
    const waiting = (await gate<GateState>(agent.id, "gateState", paused.id)).run!;
    assert.equal(waiting.agent_seg_started_at, null, "no open agent-time segment while waiting for input");
    const agentMsAtPause = (JSON.parse(waiting.usage_json) as { agentMs?: number }).agentMs ?? 0;
    await delay(1_500);
    const expiredAt = Date.now() + 15 * 24 * HOUR;

    // The deadline passes in pi's clock. Both the pi:sleep job and camelRun's own periodic tick fire.
    await gate(agent.id, "advanceClock", 15 * 24 * HOUR);
    await control(agent.id, "fire");
    await eventually(async () => (await gate<GateState>(agent.id, "gateState", paused.id)).run?.status === "completed",
      "the run did not go on after the input expired");
    await control(agent.id, "fire");
    await gate(agent.id, "advanceClock", -15 * 24 * HOUR);

    const state = await gate<GateState>(agent.id, "gateState", paused.id);
    assert.equal(state.inputs.length, 1);
    assert.equal(state.inputs[0]!.status, "expired");
    assert.equal(state.run?.error_json, null, "an expired input does not fail the run");
    assert.equal(state.events.filter((e) => e === "input_resolved").length, 1, "resolved exactly once");
    assert.equal(state.events.filter((e) => e === "run_failed").length, 0);
    assert.equal(state.events.filter((e) => e === "run_resumed").length, 1);
    assert.equal(ran, 0, "an expired approval is never given");
    // MONEY: pi-owned expiry resumes the run through resumeRunAfterInput, which must reopen the agent-time segment
    // (the marker was set, at the shifted clock, no earlier than the moment the deadline was moved), and the terminal
    // path closed it again without billing the 1.5s the run sat waiting.
    assert.ok(state.resumedSeg !== null && state.resumedSeg >= expiredAt - 5_000, `segment not reopened at resume: ${state.resumedSeg}`);
    assert.equal(state.run?.agent_seg_started_at, null, "the terminal path closes the segment");
    const usage = JSON.parse(state.run!.usage_json) as { agentMs?: number };
    assert.ok((usage.agentMs ?? 0) >= agentMsAtPause, "agent time never goes backwards");
    assert.ok((usage.agentMs ?? 0) < agentMsAtPause + 1_000, `the pause was billed: ${usage.agentMs} vs ${agentMsAtPause} at pause`);
    const record = await agent.getRun(paused.id);
    assert.equal(record.status, "completed", JSON.stringify(record.error));
    assert.equal(record.inputs[0]?.status, "expired");
    await assert.rejects(() => agent.answerInput(input.id, { approved: true }), /already expired|resolved|409/i, "a late answer is refused");
  });

  const v2 = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  };
  type Run = { id: string; status: string; text: string; inputs: Array<{ id: string; kind: string; prompt: Record<string, unknown>; expiresAt: number }> };
  const clientTool = { name: "lookup", description: "Look up an order", parameters: { type: "object", properties: { id: { type: "string" } } }, client: true };

  await t.test("a client tool parks on an input whose deadline is fixed at the first park, across a reopen", async () => {
    const created = await v2<{ id: string }>("PUT", "/v2/agents/client-deadline", { model: "mock/default", builtins: [], tools: [clientTool] });
    assert.ok(created.status < 300, JSON.stringify(created.body));
    const agentId = created.body.id;
    const paused = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt: 'Check [CALL:lookup {"id":"42"}]', wait: true });
    assert.equal(paused.body.status, "input_required", JSON.stringify(paused.body));
    const input = paused.body.inputs[0]!;
    assert.equal(input.kind, "question");
    assert.deepEqual(input.prompt, { clientTool: true, tool: "lookup", args: { id: "42" } });
    const first = (await gate<GateState>(agentId, "gateState", paused.body.id)).inputs[0]!;
    await eventually(async () => (await wakeAt(agentId)) !== undefined, "pi never parked on the client tool");
    assert.equal(await wakeAt(agentId), first.expires_at, "pi sleeps until the inputs row's deadline");
    await gate(agentId, "advanceClock", HOUR);
    await control(agentId, "crash");
    await control(agentId, "fire");
    await control(agentId, "touch");
    assert.equal(await wakeAt(agentId), first.expires_at, "the deadline did not move on reopen");
    assert.equal((await gate<GateState>(agentId, "gateState", paused.body.id)).inputs.length, 1);
    await gate(agentId, "advanceClock", -HOUR);

    // An oversized answer is refused before it reaches pi (it would live in the parked task record).
    const big = await v2("POST", `/v2/agents/${agentId}/inputs/${input.id}`, { answer: { content: [{ type: "text", text: "x".repeat(1_100_000) }] }, wait: false });
    assert.equal(big.status, 413);
    const answered = await v2<Run>("POST", `/v2/agents/${agentId}/inputs/${input.id}`, {
      answer: { content: [{ type: "text", text: "order 42 shipped" }] },
      wait: true,
    });
    assert.equal(answered.body.status, "completed", JSON.stringify(answered.body));
    assert.match(answered.body.text, /order 42 shipped/);
  });

  await t.test("an expired client tool call continues the run with an error result", async () => {
    const created = await v2<{ id: string }>("PUT", "/v2/agents/client-expiry", { model: "mock/default", builtins: [], tools: [clientTool] });
    const agentId = created.body.id;
    const paused = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt: 'Check [CALL:lookup {"id":"7"}]', wait: true });
    assert.equal(paused.body.status, "input_required");
    await gate(agentId, "advanceClock", 15 * 24 * HOUR);
    await control(agentId, "fire");
    await eventually(async () => (await gate<GateState>(agentId, "gateState", paused.body.id)).run?.status === "completed",
      "the run did not go on after the client tool expired");
    await gate(agentId, "advanceClock", -15 * 24 * HOUR);
    const state = await gate<GateState>(agentId, "gateState", paused.body.id);
    assert.equal(state.inputs[0]!.status, "expired");
    assert.equal(state.events.filter((e) => e === "input_resolved").length, 1, "resolved exactly once");
    const run = await v2<Run>("GET", `/v2/agents/${agentId}/runs/${paused.body.id}`);
    assert.match(run.body.text, /expired before the client returned a result/);
  });

  await t.test("approvalRequired gates a builtin; a denial's message reaches the model", async () => {
    const bad = await v2("PUT", "/v2/agents/approval-bad", { model: "mock/default", approvalRequired: ["not a tool name!"] });
    assert.equal(bad.status, 400);
    const created = await v2<{ id: string }>("PUT", "/v2/agents/approval-list", {
      model: "mock/default",
      builtins: ["web_fetch", "web_search"],
      approvalRequired: ["web_*"],
    });
    const agentId = created.body.id;
    const state = await v2<{ approvalRequired: string[] }>("GET", `/v2/agents/${agentId}`);
    assert.deepEqual(state.body.approvalRequired, ["web_*"]);
    const paused = await v2<Run>("POST", `/v2/agents/${agentId}/runs`, { prompt: 'Fetch [CALL:web_fetch {"url":"https://example.com"}]', wait: true });
    assert.equal(paused.body.status, "input_required", JSON.stringify(paused.body));
    const input = paused.body.inputs[0]!;
    assert.equal(input.kind, "approval");
    assert.equal(input.prompt.tool, "web_fetch");
    const first = (await gate<GateState>(agentId, "gateState", paused.body.id)).inputs[0]!;
    await eventually(async () => (await wakeAt(agentId)) !== undefined, "pi never parked on the gate");
    assert.equal(await wakeAt(agentId), first.expires_at);
    // `message` is a decline's reason: with an approval it is refused, and the input stays pending.
    const approveWithReason = await v2<{ error?: { code?: string } }>("POST", `/v2/agents/${agentId}/inputs/${input.id}`, { approved: true, message: "fine", wait: false });
    assert.equal(approveWithReason.status, 400, JSON.stringify(approveWithReason.body));
    const tooLong = await v2("POST", `/v2/agents/${agentId}/inputs/${input.id}`, { approved: false, message: "x".repeat(4_001), wait: false });
    assert.equal(tooLong.status, 400);
    const notString = await v2("POST", `/v2/agents/${agentId}/inputs/${input.id}`, { approved: false, message: 42, wait: false });
    assert.equal(notString.status, 400);
    assert.equal((await gate<GateState>(agentId, "gateState", paused.body.id)).inputs[0]!.status, "pending");
    const denied = await v2<Run>("POST", `/v2/agents/${agentId}/inputs/${input.id}`, { approved: false, message: "not on a Friday", wait: true });
    assert.equal(denied.body.status, "completed", JSON.stringify(denied.body));
    assert.match(denied.body.text, /denied by human: not on a Friday/);
  });

  await t.test("the SDK's answerInput sends a decline's message to the model for approvals, questions and client tools", async () => {
    const sdkAgent = async (key: string, config: Record<string, unknown>) => {
      const created = await v2("PUT", `/v2/agents/${key}`, { model: "mock/default", ...config });
      assert.ok(created.status < 300, JSON.stringify(created.body));
      return camel.agents.get(key);
    };
    const gated = await sdkAgent("sdk-deny-approval", { builtins: ["web_fetch"], approvalRequired: ["web_fetch"] });
    const approval = await gated.run('Fetch [CALL:web_fetch {"url":"https://example.com"}]');
    assert.equal(approval.status, "input_required", JSON.stringify(approval));
    const deniedApproval = await gated.answerInput(approval.inputs[0]!.id, { approved: false, message: "needs a ticket first" });
    assert.equal(deniedApproval.status, "completed", JSON.stringify(deniedApproval));
    assert.match(deniedApproval.text ?? "", /Tool 'web_fetch' was denied by human: needs a ticket first/);

    const asker = await sdkAgent("sdk-deny-question", { builtins: ["human"] });
    const question = await asker.run('Choose [CALL:ask_human {"question":"A or B?"}]');
    assert.equal(question.status, "input_required", JSON.stringify(question));
    await assert.rejects(asker.answerInput(question.inputs[0]!.id, { answer: "A", message: "why not" }), /400|decline/i);
    const declinedQuestion = await asker.answerInput(question.inputs[0]!.id, { approved: false, message: "I don't choose for others" });
    assert.equal(declinedQuestion.status, "completed", JSON.stringify(declinedQuestion));
    assert.match(declinedQuestion.text ?? "", /The user declined to answer: I don't choose for others/);

    const client = await sdkAgent("sdk-deny-client", { builtins: [], tools: [clientTool] });
    const parked = await client.run('Check [CALL:lookup {"id":"9"}]');
    assert.equal(parked.status, "input_required", JSON.stringify(parked));
    const declinedClient = await client.answerInput(parked.inputs[0]!.id, { approved: false, message: "order lookups are offline" });
    assert.equal(declinedClient.status, "completed", JSON.stringify(declinedClient));
    assert.match(declinedClient.text ?? "", /Client tool 'lookup' was declined by the client: order lookups are offline/);
  });

  await t.test("the crash-loop breaker trips after 3 strikes, fails the run, and resets on success", async () => {
    const strikes = async (agentId: string, runId: string) => {
      const kv = (await gate<GateState>(agentId, "gateState", runId)).kv;
      const raw = kv.find((r) => r.k === "pi_crash_strikes")?.v;
      return { n: raw ? (JSON.parse(raw) as { n: number }).n : 0, sealed: kv.some((r) => r.k === "pi_crash_sealed") };
    };
    const agent = await camel.agents.upsert("crash-loop", { model: "openrouter/openai/gpt-4o-mini", builtins: [] });
    const queued = await agent.submit("LOOP forever");
    await eventually(() => provider.loops >= 1, "the first attempt never reached the provider");
    assert.deepEqual(await strikes(agent.id, queued.id), { n: 0, sealed: false }, "no strike before any crash");
    const crash = async (agentId = agent.id) => {
      try { await gate(agentId, "crashWithActiveRow"); } catch { /* the isolate died */ }
    };
    // Each death leaves pi:active armed; the alarm opens pi in a fresh isolate (a strike) and recovery
    // "runs out of memory" again.
    for (const n of [1, 2]) {
      await crash();
      await eventually(async () => (await strikes(agent.id, queued.id)).n === n, `strike ${n} was not recorded`, 8_000);
    }
    const loopsBefore = provider.loops;
    await crash();
    await eventually(async () => (await gate<GateState>(agent.id, "gateState", queued.id)).run?.status === "failed",
      "the third strike did not fail the run", 8_000);
    const state = await gate<GateState>(agent.id, "gateState", queued.id);
    assert.equal(JSON.parse(state.run!.error_json!).code, "recovery_crash_loop");
    // MONEY: the crash-loop terminal path closes the agent-time segment (the run ran until then, and stops billing).
    assert.equal(state.run!.agent_seg_started_at, null, "crash-loop failure closes the agent-time segment");
    const loopAgentMs = (JSON.parse(state.run!.usage_json) as { agentMs?: number }).agentMs ?? 0;
    assert.ok(loopAgentMs > 0, "the running time before the crash loop is billed");
    await delay(700);
    const later = (await gate<GateState>(agent.id, "gateState", queued.id)).run!;
    assert.equal((JSON.parse(later.usage_json) as { agentMs?: number }).agentMs, loopAgentMs, "a failed run accrues nothing more");
    assert.ok(state.events.includes("run_failed"));
    assert.equal((await strikes(agent.id, queued.id)).sealed, true);
    const jobs = (await (await fetch(`${baseUrl}/test-wake/${agent.id}/state`)).json()) as { jobs: Array<{ id: string }> };
    assert.deepEqual(jobs.jobs.filter((j) => j.id.startsWith("pi:")), [], "pi's wake jobs are gone");
    // Nothing wakes pi again: no further model call from a late alarm.
    await control(agent.id, "fire");
    await delay(500);
    assert.ok(provider.loops <= loopsBefore + 1, "no more model calls after the breaker tripped");

    // A new request lifts the seal (its turn queues behind pi's own copy of the stuck run, which only
    // pi's restart limit ends).
    await agent.submit("say fine");
    assert.equal((await strikes(agent.id, queued.id)).sealed, false, "a new request lifts the seal");

    // A successful completion clears the count: one strike, then the model answers and the run settles.
    const other = await camel.agents.upsert("crash-reset", { model: "openrouter/openai/gpt-4o-mini", builtins: [] });
    const second = await other.submit("LOOP once");
    await eventually(() => provider.loops >= 2, "the second agent's attempt never reached the provider");
    await crash(other.id);
    await eventually(async () => (await strikes(other.id, second.id)).n === 1, "the strike was not recorded");
    provider.release = true;
    for (const res of provider.held) res.destroy();
    await eventually(async () => (await gate<GateState>(other.id, "gateState", second.id)).run?.status === "completed",
      "the run did not complete once the model answered", 60_000);
    assert.deepEqual(await strikes(other.id, second.id), { n: 0, sealed: false }, "a settled run resets the count");
  });
});
