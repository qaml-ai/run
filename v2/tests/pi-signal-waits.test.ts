import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * Delegation parks the parent: the `delegate` tool call sleeps on the child's run signal, the parent's Durable Object
 * can be evicted while the child works, and the child's durable outbox wakes it with the answer.
 */
const ADMIN_SECRET = "test-admin-secret-signal-waits";

interface Peek {
  parked: Array<{ task_id: number; run_id: string; kind: string }>;
  notifications: Array<{ run_id: string; parent_task_id: number; parent_agent_id: string; attempts: number }>;
  runs: Array<{ id: string; status: string; agent_seg_started_at: number | null }>;
  jobs: string[];
  jobTimes: Record<string, number>;
  alarm: number | null;
}

function sendChunk(res: ServerResponse, model: string, delta: object, finishReason: string | null) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${JSON.stringify({
    id: "chatcmpl-test", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason ? { usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } } : {}),
  })}\n\n`);
  if (finishReason) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

async function eventually<T>(check: () => T | Promise<T>, description: string, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  do {
    const value = await check();
    if (value) return value as NonNullable<T>;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(description);
}

test("a delegating parent parks, its DO can be evicted, and the child's answer wakes it", { timeout: 120_000 }, async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-signal-waits-"));
  const config = join(directory, "wrangler.json");
  const gates = new Map<string, { requests: number; released: boolean; pending: Array<() => void> }>();
  const gate = (tag: string) => {
    let g = gates.get(tag);
    if (!g) gates.set(tag, (g = { requests: 0, released: false, pending: [] }));
    return g;
  };
  const parentSaw = new Map<string, string>();
  const parentRequests = new Map<string, number>();
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const messages = body.messages as Array<{ role: string; content?: unknown }>;
    const lastUser = messages.findLast((m) => m.role === "user");
    const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
    const parent = /PARENT (\w+)/.exec(userText);
    const child = /CHILD (\w+)/.exec(userText);
    if (parent) {
      const tag = parent[1]!;
      parentRequests.set(tag, (parentRequests.get(tag) ?? 0) + 1);
      const tool = messages.slice(messages.lastIndexOf(lastUser!) + 1).findLast((m) => m.role === "tool");
      if (!tool && tag === "observe") {
        sendChunk(res, body.model, { role: "assistant", tool_calls: [{
          index: 0, id: "call_observe", type: "function",
          function: { name: "wait_agent", arguments: JSON.stringify({ childId: "kid-prior" }) },
        }] }, "tool_calls");
        return;
      }
      if (!tool && (tag === "prior" || tag === "follow")) {
        const code = tag === "prior"
          ? `await tools.spawn_agent({ key: "kid-prior", prompt: "CHILD prior" });
             await tools.spawn_agent({ key: "kid-reuse", prompt: "CHILD reuse" });`
          : `await tools.spawn_agent({ key: "kid-second", prompt: "CHILD second" });
             await tools.send_message({ childId: "kid-reuse", prompt: "CHILD follow", wait: true });`;
        sendChunk(res, body.model, { role: "assistant", tool_calls: [{
          index: 0, id: `call_${tag}`, type: "function", function: { name: "codemode", arguments: JSON.stringify({ code }) },
        }] }, "tool_calls");
        return;
      }
      const spawn = ["direct", "codemode", "busy"].includes(tag);
      if (!tool) {
        const args = JSON.stringify({ prompt: `CHILD ${tag}`, key: `kid-${tag}` });
        sendChunk(res, body.model, { role: "assistant", tool_calls: [{
          index: 0, id: `call_${tag}`, type: "function",
          function: spawn
            ? { name: "codemode", arguments: JSON.stringify({ code: `return JSON.parse(await tools.spawn_agent(${args})).id;` }) }
            : { name: "delegate", arguments: args },
        }] }, "tool_calls");
        return;
      }
      const seen = typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
      parentSaw.set(tag, seen);
      if (spawn && parentRequests.get(tag) === 2) {
        if (tag === "busy") {
          sendChunk(res, body.model, { role: "assistant", content: "working" }, null);
          return;
        }
        const args = JSON.stringify({ childId: seen.match(/sub_[\w-]+/)?.[0] });
        const fn = tag === "direct"
          ? { name: "wait_agent", arguments: args }
          : { name: "codemode", arguments: JSON.stringify({ code: `return await tools.wait_agent(${args});` }) };
        sendChunk(res, body.model, { role: "assistant", tool_calls: [
          { index: 0, id: `wait_${tag}`, type: "function", function: fn },
        ] }, "tool_calls");
        return;
      }
      sendChunk(res, body.model, { role: "assistant", content: "" }, null);
      sendChunk(res, body.model, { content: `parent saw ${seen.includes(`child-answer-${tag}`) ? `child-answer-${tag}` : "nothing"}` }, "stop");
      return;
    }
    if (child) {
      const tag = child[1]!;
      const g = gate(tag);
      g.requests++;
      sendChunk(res, body.model, { role: "assistant", content: "" }, null);
      const answer = () => {
        sendChunk(res, body.model, { content: `child-answer-${tag}` }, "stop");
      };
      if (g.released) answer();
      else g.pending.push(answer);
      return;
    }
    sendChunk(res, body.model, { role: "assistant", content: "ok" }, "stop");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const providerUrl = `http://127.0.0.1:${address.port}`;
  const release = (tag: string) => {
    const g = gate(tag);
    g.released = true;
    for (const answer of g.pending.splice(0)) answer();
  };
  t.after(() => {
    provider.closeAllConnections();
    provider.close();
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(config, JSON.stringify({
    name: "camelrun-signal-waits-test",
    main: fileURLToPath(new URL("./fixtures/pi-signal-waits-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "mock/default" },
    ...agentBindings({ codemode: true, singleMigration: true }),
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { apiKey, tenantId } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "Signal waits", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  await camel.providers.set("openrouter", { apiKey: "fixture-provider-key", baseUrl: `${providerUrl}/v1` });

  const fx = async <T = unknown>(agentId: string, action: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(`${baseUrl}/test-sw/${agentId}/${action}`, { ...init, signal: AbortSignal.timeout(10_000) });
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    assert.equal(response.status, 200, `${action}: ${response.status} ${text}`);
    return JSON.parse(text) as T;
  };
  const peek = (agentId: string) => fx<Peek>(agentId, "peek");
  const parentAgent = await camel.agents.upsert("signal-parent", { model: "openrouter/openai/gpt-4o-mini", builtins: ["delegate"] });
  const childOf = async (tag: string) => {
    const found = (await camel.agents.list()).find((a) => a.key === `kid-${tag}`);
    return found?.id;
  };

  await t.test("the parent parks while the child runs, survives eviction, and completes with the child's answer", async () => {
    const queued = await parentAgent.submit("PARENT alpha");
    await eventually(() => gate("alpha").requests === 1, "the child never received its model request");
    const childId = (await eventually(() => childOf("alpha"), "child agent was not created"))!;

    // Parked: a row marks the tool call, pi holds no active alarm, and the run watch is not ticking.
    const parked = await eventually(async () => {
      const p = await peek(parentAgent.id);
      return p.parked.length === 1 ? p : undefined;
    }, "the parent's delegate call did not park");
    assert.equal(parked.parked[0]!.kind, "delegate");
    assert.equal(parked.parked[0]!.run_id, queued.id);
    assert.ok(!parked.jobs.includes("pi:active"), `pi still holds an active alarm: ${parked.jobs}`);
    // The run watch (a minute tick) is off: the one periodic job left is the park's deadline plus a grace.
    const periodic = parked.jobTimes["camelrun:periodic"];
    assert.ok(periodic === undefined || periodic > Date.now() + 60 * 60_000, `the run watch still ticks: ${JSON.stringify(parked.jobTimes)}`);
    // The sleep's deadline is the only thing that can wake the parent besides the child.
    assert.ok(parked.jobs.includes("pi:sleep"), `no wake armed for the park's deadline: ${parked.jobs}`);
    assert.equal(parentRequests.get("alpha"), 1);
    const childPeek = await peek(childId);
    assert.equal(childPeek.notifications.length, 1);
    assert.equal(childPeek.notifications[0]!.parent_agent_id, parentAgent.id);
    assert.equal(childPeek.notifications[0]!.parent_task_id, parked.parked[0]!.task_id);

    // Evict the parent while the child is still working.
    await fx(parentAgent.id, "reset");
    assert.equal((await peek(parentAgent.id)).parked.length, 1, "the park survives eviction");
    assert.equal(parentRequests.get("alpha"), 1, "the parent did not resume by itself");

    // MONEY: a parked run stays `running` but costs nothing, so its agent-time segment is closed for the whole wait
    // (and stays closed across the eviction): the 2.5s below must not be billed.
    assert.equal((await peek(parentAgent.id)).runs.find((r) => r.id === queued.id)?.agent_seg_started_at, null, "no open segment while parked");
    await delay(2_500);

    release("alpha");
    await eventually(async () => (await parentAgent.getRun(queued.id)).status === "completed", "the parent did not complete after the child answered");
    const record = await parentAgent.getRun(queued.id);
    assert.ok((record.usage.agentMs ?? 0) > 0, "the parent's running time before and after the park is billed");
    assert.ok((record.usage.agentMs ?? 0) < 2_000, `the parked wait was billed: agentMs ${record.usage.agentMs}`);
    assert.equal((await peek(parentAgent.id)).runs.find((r) => r.id === queued.id)?.agent_seg_started_at, null, "closed at the terminal");
    assert.equal(record.text, "parent saw child-answer-alpha");
    assert.equal(parentRequests.get("alpha"), 2);
    assert.match(parentSaw.get("alpha")!, /child-answer-alpha/);
    const after = await peek(parentAgent.id);
    assert.equal(after.parked.length, 0);
    await eventually(async () => (await peek(childId)).notifications.length === 0, "the child's outbox row was not acknowledged");
  });

  await t.test("the child's DO evicted mid-run still delivers (the outbox row survives)", async () => {
    const queued = await parentAgent.submit("PARENT beta");
    await eventually(() => gate("beta").requests === 1, "the child never received its model request");
    const childId = (await eventually(() => childOf("beta"), "child agent was not created"))!;
    await eventually(async () => (await peek(parentAgent.id)).parked.length === 1, "the parent did not park");
    await fx(childId, "reset");
    await fx(parentAgent.id, "reset");
    release("beta");
    await fx(childId, "wake");
    await eventually(async () => (await parentAgent.getRun(queued.id)).status === "completed", "the parent did not complete", 30_000);
    assert.equal((await parentAgent.getRun(queued.id)).text, "parent saw child-answer-beta");
  });

  await t.test("aborting a parked parent cancels the child run", async () => {
    const queued = await parentAgent.submit("PARENT gamma");
    await eventually(() => gate("gamma").requests === 1, "the child never received its model request");
    const childId = (await eventually(() => childOf("gamma"), "child agent was not created"))!;
    await eventually(async () => (await peek(parentAgent.id)).parked.length === 1, "the parent did not park");
    await parentAgent.abort();
    await eventually(async () => {
      const child = await peek(childId);
      return child.runs.length > 0 && child.runs.every((r) => r.status === "cancelled");
    }, "the child's run was not cancelled by the parent's abort");
    assert.equal((await parentAgent.getRun(queued.id)).status, "cancelled");
    await eventually(async () => (await peek(parentAgent.id)).parked.length === 0, "the parked row stayed after the abort");
    release("gamma");
  });

  for (const tag of ["direct", "codemode", "busy"]) {
    await t.test(`aborting a parent cancels spawn_agent (${tag})`, async (sub) => {
      const parent = await camel.agents.upsert(`parent-${tag}`, {
        model: "openrouter/openai/gpt-4o-mini", builtins: ["delegate", "codemode"],
      });
      sub.after(() => release(tag));
      const run = await parent.submit(`PARENT ${tag}`);
      await eventually(() => gate(tag).requests && parentSaw.has(tag), "spawn did not start");
      const childId = await eventually(() => childOf(tag), "missing child");
      if (tag !== "busy") {
        await eventually(async () => (await peek(parent.id)).parked.some(r => r.kind === "wait_agent"), "wait_agent did not park");
      }
      assert.equal((await peek(childId)).runs[0]?.status, "running");
      await parent.abort();
      assert.equal((await parent.getRun(run.id)).status, "cancelled");
      await eventually(async () => (await peek(childId)).runs[0]?.status === "cancelled", "spawned child was not cancelled", 3000);
    });
  }

  await t.test("cancelling twice stops both new launches and preserves an earlier run's child", async sub => {
    const parent = await camel.agents.upsert("parent-reuse", {
      model: "openrouter/openai/gpt-4o-mini", builtins: ["delegate", "codemode"],
    });
    sub.after(() => ["prior", "second", "follow"].forEach(release));
    release("reuse");
    const first = await parent.submit("PARENT prior");
    await eventually(async () => (await parent.getRun(first.id)).status === "completed", "first parent did not finish");
    const prior = await eventually(() => childOf("prior"), "missing prior child");
    const reused = await eventually(() => childOf("reuse"), "missing reused child");
    await eventually(async () => (await peek(reused)).runs[0]?.status === "completed", "first child did not finish");
    const next = await parent.submit("PARENT follow");
    await eventually(() => gate("follow").requests && gate("second").requests, "follow-up did not run");
    const second = await eventually(() => childOf("second"), "missing second child");
    for (let i = 0; i < 2; i++) assert.equal((await parent.cancelRun(next.id)).status, "cancelled");
    assert.deepEqual((await peek(reused)).runs.map(r => r.status), ["completed", "cancelled"]);
    assert.equal((await peek(second)).runs[0]?.status, "cancelled");
    assert.equal((await peek(prior)).runs[0]?.status, "running");

    // A later run can wait on the same handle without becoming its owner.
    const observer = await parent.submit("PARENT observe");
    await eventually(async () => (await peek(parent.id)).parked.some(r => r.kind === "wait_agent"), "observer did not park");
    await parent.abort();
    await parent.abort();
    assert.equal((await parent.getRun(observer.id)).status, "cancelled");
    assert.equal((await peek(prior)).runs[0]?.status, "running");
  });

  await t.test("the parent only accepts a delivery from its own tenant's child; the child only a parent of its tenant", async () => {
    const queued = await parentAgent.submit("PARENT delta");
    await eventually(() => gate("delta").requests === 1, "the child never received its model request");
    const childId = (await eventually(() => childOf("delta"), "child agent was not created"))!;
    const parked = await eventually(async () => {
      const p = await peek(parentAgent.id);
      return p.parked.length === 1 ? p : undefined;
    }, "the parent did not park");
    const taskId = parked.parked[0]!.task_id;
    const deliver = (msg: Record<string, unknown>) =>
      fx<string>(parentAgent.id, "deliver", { method: "POST", body: JSON.stringify(msg) });
    const base = { tenantId, parentTaskId: taskId, runId: parked.parked[0]!.run_id, childAgentId: childId, status: "completed" };
    assert.equal(await deliver({ ...base, tenantId: "tnt_other_tenant" }), "rejected", "another tenant's child");
    const stranger = await camel.agents.upsert("stranger", { model: "openrouter/openai/gpt-4o-mini", builtins: [] });
    assert.equal(await deliver({ ...base, childAgentId: stranger.id }), "rejected", "an agent this parent never delegated to");
    assert.equal(await deliver({ ...base, parentTaskId: -1 }), "rejected");
    // Nothing leaked into the parked call: it is still parked.
    assert.equal((await peek(parentAgent.id)).parked.length, 1);

    // The child refuses a parent that names another tenant.
    const refused = await fetch(`${baseUrl}/test-sw/${childId}/start-delegated`, {
      method: "POST",
      body: JSON.stringify({ body: { prompt: "hi" }, parent: { agentId: parentAgent.id, taskId: 1, tenantId: "tnt_other_tenant" } }),
    });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /own tenant/);

    release("delta");
    await eventually(async () => (await parentAgent.getRun(queued.id)).status === "completed", "the parent did not complete");
    // A repeated delivery is idempotent: the task has ended, so pi answers closed.
    assert.equal(await deliver(base), "closed");
  });
});
