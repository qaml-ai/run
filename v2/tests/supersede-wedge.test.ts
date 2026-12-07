import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * Production, Dec 2026: a run parked on `ask_human` is superseded by a new message (`run_cancelled`, `superseded`),
 * the new message and the ones after it are accepted, and no run of the agent ever ends again, across deploys.
 * Each case parks a run the way camelAI and camel-bots send one (an actor and a spend limit), supersedes it with
 * `wait: false` submits, and requires every new run to finish.
 */

const ADMIN_SECRET = "test-admin-secret-supersede-wedge";

interface QueueState {
  activeRunId: string | null;
  draining: boolean;
  tracker: string | null;
  runs: Array<{ id: string; status: string; error: string | null }>;
}

test("a superseded parked run never wedges the runs after it", { timeout: 300_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-supersede-wedge-"));
  const config = join(directory, "wrangler.json");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(config, JSON.stringify({
    name: "camelrun-supersede-wedge-test",
    main: fileURLToPath(new URL("./fixtures/alarm-jobs-worker.ts", import.meta.url)),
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
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "Supersede wedge", initialCreditsUsd: 10 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());

  const control = async (agentId: string, action: string) => {
    const res = await fetch(`${baseUrl}/test-wake/${agentId}/${action}`, { method: "POST", body: "{}" });
    assert.equal(res.status, 204, `${action}: ${await res.text()}`);
  };
  const queueState = async (agentId: string): Promise<QueueState> =>
    (await (await fetch(`${baseUrl}/test-wake/${agentId}/queue-state`)).json()) as QueueState;

  const OPTS = { actor: "user_1", spendLimitUsd: 5 };

  async function park(name: string, compact = false, codemode = false) {
    const agent = await camel.agents.upsert(name, {
      model: "mock/default",
      builtins: codemode ? ["codemode", "human"] : ["human"],
      ...(compact ? { compactOnIdle: { enabled: true, idleSeconds: 1, minTokens: 0 } } : {}),
    });
    // History before the question, so an idle compaction has something to summarize.
    assert.equal((await agent.run("Earlier message", OPTS)).status, "completed");
    const ask = codemode
      ? `Ask first [CALL:codemode ${JSON.stringify({ code: 'return await tools.ask_human({ question: "Proceed?" });' })}]`
      : `Ask first [CALL:ask_human {"question":"Proceed?"}]`;
    const paused = await agent.run(ask, OPTS);
    assert.equal(paused.status, "input_required");
    return { agent, paused };
  }

  async function supersedeAndFollow(agent: Awaited<ReturnType<typeof park>>["agent"], between?: () => Promise<void>) {
    const first = await agent.submit("New message instead", OPTS);
    await between?.();
    const second = await agent.submit("A second message", OPTS);
    const third = await agent.submit("A third message", OPTS);
    return [first.id, second.id, third.id];
  }

  async function allEnd(agent: Awaited<ReturnType<typeof park>>["agent"], pausedId: string, ids: string[], ms = 30_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const runs = await Promise.all(ids.map((id) => agent.getRun(id)));
      if (runs.every((r) => r.status === "completed")) break;
      if (Date.now() > deadline) {
        const pi = await (await fetch(`${baseUrl}/test-wake/${agent.id}/pi-wake`)).json();
        assert.fail(`runs after the supersede never ended: ${JSON.stringify(await queueState(agent.id))} pi: ${JSON.stringify(pi)}`);
      }
      await delay(100);
    }
    const paused = await agent.getRun(pausedId);
    assert.equal(paused.status, "cancelled");
    assert.equal((paused.error as { code?: string } | undefined)?.code, "superseded");
  }

  await t.test("in one isolate", async () => {
    const { agent, paused } = await park("plain");
    await allEnd(agent, paused.id, await supersedeAndFollow(agent));
  });

  await t.test("after an eviction while the run is parked", async () => {
    const { agent, paused } = await park("evicted-parked");
    await control(agent.id, "crash");
    await allEnd(agent, paused.id, await supersedeAndFollow(agent));
  });

  await t.test("with an eviction right after the supersede", async () => {
    const { agent, paused } = await park("evicted-after");
    await allEnd(agent, paused.id, await supersedeAndFollow(agent, () => control(agent.id, "crash")));
  });

  await t.test("with an idle compaction waiting behind the parked run", async () => {
    const { agent, paused } = await park("compacting", true);
    await control(agent.id, "start-idle-compaction");
    await allEnd(agent, paused.id, await supersedeAndFollow(agent));
  });

  await t.test("with an idle compaction behind the parked run and an eviction", async () => {
    const { agent, paused } = await park("compacting-evicted", true);
    await control(agent.id, "start-idle-compaction");
    await control(agent.id, "crash");
    await allEnd(agent, paused.id, await supersedeAndFollow(agent));
  });

  await t.test("with an idle compaction behind the parked run and an eviction after the supersede", async () => {
    const { agent, paused } = await park("compacting-evicted-after", true);
    await control(agent.id, "start-idle-compaction");
    await allEnd(agent, paused.id, await supersedeAndFollow(agent, () => control(agent.id, "crash")));
  });

  await t.test("after idle compactions killed with their isolates on several alarms", async () => {
    const { agent, paused } = await park("compactions-killed", true);
    for (let i = 0; i < 3; i++) {
      await control(agent.id, "start-idle-compaction");
      await control(agent.id, "crash");
    }
    await allEnd(agent, paused.id, await supersedeAndFollow(agent));
  });

  await t.test("asked from inside codemode", async () => {
    const { agent, paused } = await park("codemode", false, true);
    await allEnd(agent, paused.id, await supersedeAndFollow(agent));
  });

  await t.test("asked from inside codemode, after an eviction while parked", async () => {
    const { agent, paused } = await park("codemode-evicted", false, true);
    await control(agent.id, "crash");
    await allEnd(agent, paused.id, await supersedeAndFollow(agent));
  });

  await t.test("asked from inside codemode, with an eviction right after the supersede", async () => {
    const { agent, paused } = await park("codemode-evicted-after", false, true);
    await allEnd(agent, paused.id, await supersedeAndFollow(agent, () => control(agent.id, "crash")));
  });

  await t.test("the superseding run asks again while the next message waits behind it", async () => {
    const { agent, paused } = await park("asks-again");
    const first = await agent.submit(`New message [DELAY:1500] [CALL:ask_human {"question":"Which one?"}]`, OPTS);
    // The second message arrives while the first one's run is still on its model call, before it asks.
    await delay(300);
    const second = await agent.submit("A second message", OPTS);
    const deadline = Date.now() + 30_000;
    for (;;) {
      const [a, b] = await Promise.all([agent.getRun(first.id), agent.getRun(second.id)]);
      if (a.status !== "queued" && a.status !== "running" && b.status === "completed") break;
      if (Date.now() > deadline) assert.fail(`never settled: ${JSON.stringify(await queueState(agent.id))}`);
      await delay(100);
    }
    assert.equal((await agent.getRun(paused.id)).status, "cancelled");
  });

  /** A message queued behind a question, from before the fix: same actor, queued after the asking run started. */
  async function wedgedLegacy(name: string) {
    const { agent, paused } = await park(name);
    // `supersedeInputs: false` queues it behind the question as the old code left it; the row then loses its flag.
    const queued = await agent.submit("A message the old code left waiting", { ...OPTS, supersedeInputs: false });
    assert.equal((await agent.getRun(queued.id)).status, "queued");
    await control(agent.id, "legacy-queued");
    await control(agent.id, "crash");
    return { agent, paused, queued };
  }

  async function ends(agent: Awaited<ReturnType<typeof park>>["agent"], runId: string, status = "completed") {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const run = await agent.getRun(runId);
      if (run.status === status) return run;
      if (Date.now() > deadline) assert.fail(`${runId} is ${run.status}: ${JSON.stringify(await queueState(agent.id))}`);
      await delay(100);
    }
  }

  await t.test("an agent wedged before the fix heals on its next request", async () => {
    const { agent, paused, queued } = await wedgedLegacy("legacy-request");
    await ends(agent, queued.id); // reading the run is a request: the object starts, drains, and supersedes
    assert.equal(((await agent.getRun(paused.id)).error as { code?: string } | undefined)?.code, "superseded");
  });

  await t.test("an agent wedged before the fix heals on its next alarm", async () => {
    const { agent, paused, queued } = await wedgedLegacy("legacy-alarm");
    await control(agent.id, "fire");
    const state = await queueState(agent.id);
    assert.ok(state.runs.find((r) => r.id === queued.id)?.status !== "queued", JSON.stringify(state));
    await ends(agent, queued.id);
    assert.equal(((await agent.getRun(paused.id)).error as { code?: string } | undefined)?.code, "superseded");
  });

  await t.test("a queued message from another actor still waits for the question", async () => {
    const { agent, paused } = await park("other-actor");
    const other = await agent.submit("From someone else", { actor: "user_2", spendLimitUsd: 5 });
    await control(agent.id, "fire");
    await delay(500);
    assert.equal((await agent.getRun(other.id)).status, "queued");
    assert.equal((await agent.getRun(paused.id)).status, "input_required");
  });

  await t.test("a run that stops making progress is failed so the queue moves", async () => {
    const agent = await camel.agents.upsert("stalled", { model: "mock/default", builtins: [] });
    const slow = await agent.submit("Slow [DELAY:8000]", OPTS);
    await delay(500);
    const next = await agent.submit("Next message", OPTS);
    assert.equal((await agent.getRun(next.id)).status, "queued");
    const res = await fetch(`${baseUrl}/test-wake/${agent.id}/unstick?aheadMs=${2 * 60 * 60_000}`);
    assert.equal(await res.json(), slow.id);
    const failed = await agent.getRun(slow.id);
    assert.equal(failed.status, "failed");
    assert.equal((failed.error as { code?: string } | undefined)?.code, "run_stalled");
    await ends(agent, next.id);
  });

  await t.test("a healthy run is left alone", async () => {
    const agent = await camel.agents.upsert("healthy", { model: "mock/default", builtins: [] });
    const slow = await agent.submit("Slow [DELAY:3000]", OPTS);
    await delay(500);
    const next = await agent.submit("Next message", OPTS);
    const res = await fetch(`${baseUrl}/test-wake/${agent.id}/unstick?aheadMs=0`);
    assert.equal(await res.json(), null);
    await ends(agent, slow.id);
    await ends(agent, next.id);
  });
});
