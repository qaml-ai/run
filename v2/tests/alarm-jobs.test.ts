import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startTestWorker } from "./helpers/test-worker.ts";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * camelRun's alarm scheduler (`worker/src/lib/alarm-jobs.ts`) and pi's wake through it
 * (`worker/src/pi/harness-host.ts`), which replaced the agents package's Lifecycle and PiHarness.
 */

const ADMIN_SECRET = "test-admin-secret-alarm-jobs";
const MINUTE = 60_000;
/**
 * How far a test moves an object's clock ahead before pushing jobs it runs by hand. The object arms
 * a real platform alarm at a job's time, so a job due a second from real now could fire on its own
 * (on a slow runner) before the test's `runDue`, running it twice or out of order. Jobs a test
 * drives by hand are pushed an hour into real time, where no platform alarm reaches them.
 */
const LEAD = 60 * MINUTE;

interface JobRow { id: string; fn: string; time: number; interval_ms: number | null; errors: number; retry: string | null }
interface JobsState { alarm: number | null; now: number; rows: JobRow[]; dueAt: Record<string, number> }
interface WakeState {
  lastIdleCompactedSeq: number;
  alarms: number;
  jobs: Array<{ id: string; fn: string; time: number; interval_ms: number | null }>;
  legacyTable: boolean;
  legacyRows: string[];
  migrated: boolean;
  run: string | null;
}

async function eventually(check: () => boolean | Promise<boolean>, description: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(description);
}

function sendChunk(res: ServerResponse, model: string, delta: object, finishReason: string | null) {
  res.write(`data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason ? { usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } } : {}),
  })}\n\n`);
  if (finishReason) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

test("alarm jobs and pi wake", { timeout: 240_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-alarm-jobs-"));
  const config = join(directory, "wrangler.json");
  // A provider whose generation for a prompt containing HOLD hangs on the first attempt: the test
  // kills the isolate while it hangs and the recovered run's second attempt answers.
  const provider = { holds: 0, held: [] as ServerResponse[] };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; messages: Array<{ role: string; content?: unknown }> };
    const text = JSON.stringify(body.messages.at(-1)?.content ?? "");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (text.includes("HOLD") && provider.holds++ === 0) {
      sendChunk(res, body.model, { role: "assistant", content: "" }, null);
      provider.held.push(res);
      return;
    }
    sendChunk(res, body.model, { role: "assistant", content: "recovered answer" }, null);
    sendChunk(res, body.model, {}, "stop");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const providerUrl = `http://127.0.0.1:${address.port}`;
  t.after(() => {
    for (const res of provider.held) res.destroy();
    server.closeAllConnections();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(config, JSON.stringify({
    name: "camelrun-alarm-jobs-test",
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
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "JobsDO"] }],
  }));
  const worker = await startTestWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;

  const jobs = (name: string) => async <T>(method: string, ...args: unknown[]): Promise<T> => {
    const res = await fetch(`${baseUrl}/test-jobs/${name}/${method}`, { method: "POST", body: JSON.stringify({ args }) });
    const value = await res.json();
    assert.ok(res.ok, `${method}: ${JSON.stringify(value)}`);
    return value as T;
  };

  await t.test("arms the earliest job, across pushes and cancels", async () => {
    const call = jobs("arming");
    const now = Date.now();
    assert.equal(await call("push", { id: "a", fn: "f", time: now + 3 * MINUTE }), true);
    assert.equal(await call("push", { id: "b", fn: "f", time: now + MINUTE }), true);
    assert.equal(await call("push", { id: "c", fn: "f", time: now + 5 * MINUTE }), true);
    let state = await call<JobsState>("state");
    assert.equal(state.alarm, now + MINUTE);
    assert.deepEqual(state.rows.map((r) => r.id), ["b", "a", "c"]);
    // The same job again writes nothing.
    assert.equal(await call("push", { id: "b", fn: "f", time: now + MINUTE }), false);
    // Moving a job moves the alarm.
    await call("push", { id: "c", fn: "f", time: now + 30_000 });
    assert.equal((await call<JobsState>("state")).alarm, now + 30_000);
    assert.equal(await call("cancel", "c"), true);
    assert.equal(await call("cancel", "c"), false);
    assert.equal((await call<JobsState>("state")).alarm, now + MINUTE);
    await call("cancel", "b");
    assert.equal((await call<JobsState>("state")).alarm, now + 3 * MINUTE);
    await call("cancel", "a");
    state = await call<JobsState>("state");
    assert.equal(state.alarm, null);
    assert.deepEqual(state.rows, []);
  });

  await t.test("runs due jobs in order: one-shot, interval, re-pushed, failing", async () => {
    const call = jobs("running");
    await call("advance", LEAD);
    const now = Date.now() + LEAD;
    await call("push", { id: "late", fn: "f", time: now + 2 * MINUTE });
    await call("push", { id: "early", fn: "f", time: now + 1_000 });
    await call("push", { id: "tick", fn: "g", time: now + 2_000, intervalMs: MINUTE });
    await call("push", { id: "again", fn: "f", time: now + 3_000 });
    await call("push", { id: "broken", fn: "f", time: now + 4_000 });
    await call("push", { id: "future", fn: "f", time: now + 10 * MINUTE });
    await call("setBehaviour", "again", "repush");
    await call("setBehaviour", "broken", "throw");
    await call("advance", 5_000);
    assert.deepEqual(await call("runDue"), ["early", "tick", "again", "broken"]);
    const state = await call<JobsState>("state");
    const byId = Object.fromEntries(state.rows.map((r) => [r.id, r]));
    assert.equal(byId.early, undefined, "a one-shot job is deleted after it ran");
    assert.equal(byId.tick?.time, now + 2_000, "an interval job's row is not rewritten per tick");
    assert.equal(state.dueAt.tick, (Math.floor(state.now / MINUTE) + 1) * MINUTE, "next tick at the next minute boundary");
    assert.ok(byId.again && byId.again.time > now + 3_000, "a job pushed again while it ran keeps its new time");
    assert.equal(byId.broken?.errors, 1);
    assert.ok(byId.broken!.time >= state.now + 29_000, "a failed job backs off");
    assert.equal(state.alarm, Math.min(...Object.values(state.dueAt)), "re-armed at the earliest");
    // Nothing is due again until the clock moves.
    assert.deepEqual(await call("runDue"), []);
  });

  await t.test("a failing job follows its explicit policy: best-effort is dropped after 5, retry stays and is reported", async () => {
    const call = jobs("policy");
    await call("advance", LEAD);
    const now = Date.now() + LEAD;
    await call("push", { id: "dream", fn: "f", time: now + 1_000, retry: "best-effort" });
    await call("push", { id: "periodic", fn: "f", time: now + 1_000, retry: "retry" });
    await call("setBehaviour", "dream", "throw");
    await call("setBehaviour", "periodic", "throw");
    for (let failures = 1; failures <= 6; failures++) {
      await call("advance", 11 * MINUTE); // past any backoff
      await call("runDue");
      const state = await call<JobsState>("state");
      const byId = Object.fromEntries(state.rows.map((r) => [r.id, r]));
      if (failures < 5) assert.equal(byId.dream?.errors, failures, `dream is kept after failure ${failures}`);
      else assert.equal(byId.dream, undefined, "dream is dropped on its 5th consecutive failure");
      assert.equal(byId.periodic?.errors, failures, "a retry job is kept");
      assert.equal(byId.periodic?.retry, "retry");
    }
    const state = await call<JobsState>("state");
    const periodic = state.rows.find((r) => r.id === "periodic")!;
    assert.ok(periodic.time - state.now <= 10 * MINUTE, "the backoff is capped at 10 minutes");
    const reports = await call<Array<{ kind: string; id: string; failures: number }>>("reports");
    assert.deepEqual(reports, [
      { kind: "drop", id: "dream", failures: 5 },
      { kind: "failing", id: "periodic", failures: 5 },
    ]);
  });

  await t.test("a counted best-effort job whose attempts never return backs off and is dropped after 5", async () => {
    // Production, Nov 30-Dec 7: an idle-compaction job waited on a compaction queued behind a run parked on a question.
    // The platform ended each alarm after 15 minutes, the failure was never recorded, and the job ran again on every
    // alarm, keeping the object awake around the clock.
    const name = "counted-hang";
    const call = jobs(name);
    const raw = (method: string, ...args: unknown[]) =>
      fetch(`${baseUrl}/test-jobs/${name}/${method}`, { method: "POST", body: JSON.stringify({ args }) });
    await call("advance", LEAD);
    await call("push", { id: "counted:compact", fn: "f", time: Date.now() + LEAD + 1_000, retry: "best-effort" });
    let previous = 0;
    for (let attempt = 1; attempt <= 5; attempt++) {
      // A killed isolate forgets its clock offset: move each new one past the last attempt and its backoff.
      await call("advance", attempt * 4 * LEAD);
      const res = await raw("runDueAndKill", "counted:compact");
      assert.equal(res.ok, false, "the isolate was ended under the attempt");
      const state = await call<JobsState>("state");
      const row = state.rows.find((r) => r.id === "counted:compact");
      assert.equal(row?.errors, attempt, `attempt ${attempt} is counted although it never returned`);
      assert.ok(row!.time > previous, "each attempt moves the job out (backoff)");
      previous = row!.time;
    }
    await call("advance", 6 * 4 * LEAD);
    assert.deepEqual(await call("runDue"), [], "the 6th wake does not run it again");
    const state = await call<JobsState>("state");
    assert.equal(state.rows.find((r) => r.id === "counted:compact"), undefined, "dropped");
    assert.deepEqual(await call("reports"), [{ kind: "drop", id: "counted:compact", failures: 5 }]);
  });

  await t.test("a counted job that returns costs one write more and ends as before; a thrown error counts once", async () => {
    const call = jobs("counted-ok");
    await call("advance", LEAD);
    const now = Date.now() + LEAD;
    await call("push", { id: "counted:done", fn: "f", time: now + 1_000, retry: "best-effort" });
    await call("push", { id: "counted:kept", fn: "f", time: now + 2_000, retry: "best-effort" });
    await call("push", { id: "counted:broken", fn: "f", time: now + 3_000, retry: "best-effort" });
    await call("push", { id: "counted-but-retry", fn: "f", time: now + 4_000, retry: "retry" });
    await call("setBehaviour", "counted:kept", "keep");
    await call("setBehaviour", "counted:broken", "throw");
    await call("advance", 5_000);
    assert.deepEqual(await call("runDue"), ["counted:done", "counted:kept", "counted:broken", "counted-but-retry"]);
    const state = await call<JobsState>("state");
    const byId = Object.fromEntries(state.rows.map((r) => [r.id, r]));
    assert.equal(byId["counted:done"], undefined, "a finished one-shot job is deleted");
    assert.equal(byId["counted:kept"]?.time, now + 2_000, "`keep` keeps the job as it was");
    assert.equal(byId["counted:kept"]?.errors, 0);
    assert.equal(byId["counted:broken"]?.errors, 1, "a thrown error is one failure, not two");
    assert.ok(byId["counted:broken"]!.time >= state.now + 29_000, "and backs off");
    assert.equal(byId["counted-but-retry"], undefined, "a retry job is never counted ahead");
  });

  await t.test("an open that hangs fails with a clear error, and the next call retries", async () => {
    const result = await jobs("open-timeout")<{ first: string; second: string; calls: number }>("openProbe");
    assert.match(result.first, /did not open within 300 ms/);
    assert.match(result.second, /did not open within 300 ms/);
    assert.equal(result.calls, 2, "the cached handle was cleared, so the second call opened again");
  });

  await t.test("a fresh isolate re-arms from the table after a crash", async () => {
    const call = jobs("restart");
    const now = Date.now();
    await call("push", { id: "soon", fn: "f", time: now + 45_000 });
    await call("push", { id: "later", fn: "f", time: now + 4 * MINUTE });
    await call("dropAlarm");
    assert.equal((await call<JobsState>("state")).alarm, null);
    const crashed = await fetch(`${baseUrl}/test-jobs/restart/crash`, { method: "POST", body: "{}" });
    assert.equal(crashed.status, 500);
    // The next event builds a fresh instance, whose start re-arms.
    assert.equal((await call<JobsState>("state")).alarm, now + 45_000);
    // An interval row whose time passed (the isolate died mid-run) is due at once.
    await call("push", { id: "pi-like", fn: "g", time: now - 10_000, intervalMs: MINUTE });
    await call("dropAlarm");
    await fetch(`${baseUrl}/test-jobs/restart/crash`, { method: "POST", body: "{}" });
    await eventually(async () => (await call<Array<{ id: string }>>("ranJobs")).some((r) => r.id === "pi-like"),
      "the fresh isolate did not run the overdue interval job");
    const state = await call<JobsState>("state");
    assert.equal(state.rows.find((r) => r.id === "pi-like")?.time, now - 10_000, "kept, not rewritten");
    assert.equal(state.alarm, Math.min(now + 45_000, state.dueAt["pi-like"]!));
  });

  await t.test("the platform alarm runs due jobs", async () => {
    const call = jobs("platform");
    await call("push", { id: "now", fn: "f", time: Date.now() + 300 });
    await eventually(async () => (await call<Array<{ id: string }>>("ranJobs")).some((r) => r.id === "now"), "the alarm did not run the job");
    await eventually(async () => (await call<JobsState>("state")).rows.length === 0, "the one-shot job was not deleted");
    assert.equal((await call<JobsState>("state")).alarm, null);
  });

  await t.test("takes the agents package's pending jobs once and keeps its table", async () => {
    const call = jobs("legacy");
    const now = Date.now();
    await call("seedLegacy", [
      { id: "camelrun:periodic", capability: "host", fn: "camelrun_periodic", time: now + 5_000 },
      { id: "camelrun:idle-compact", capability: "host", fn: "camelrun_idle_compact", time: now + 9_000, payload: { latestAt: 1, latestSeq: 2 } },
      { id: "pi-wake", capability: "pi-harness", fn: "wake", time: now + 30_000 },
      { id: "pi-wake:1", capability: "pi-harness", fn: "wake", time: now + 10_000 },
      { id: "other", capability: "some-capability", fn: "x", time: now },
    ]);
    const first = await call<{ taken: { host: unknown[]; piWakeAt?: number }; left: number }>("takeLegacy");
    assert.deepEqual(first.taken.host, [
      { id: "camelrun:idle-compact", fn: "camelrun_idle_compact", time: now + 9_000, payload: { latestAt: 1, latestSeq: 2 } },
      { id: "camelrun:periodic", fn: "camelrun_periodic", time: now + 5_000 },
    ]);
    assert.equal(first.taken.piWakeAt, now + 10_000);
    assert.equal(first.left, 0);
    const second = await call<{ taken: { host: unknown[]; piWakeAt?: number }; left: number }>("takeLegacy");
    assert.deepEqual(second.taken, { host: [] });
  });

  // ---- AgentDO ----

  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "Alarm jobs", initialCreditsUsd: 10 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  await camel.providers.set("openrouter", { apiKey: "fixture-provider-key", baseUrl: `${providerUrl}/v1` });
  const wake = (agentId: string) => ({
    state: async (runId?: string) => {
      const res = await fetch(`${baseUrl}/test-wake/${agentId}/state${runId ? `?runId=${runId}` : ""}`);
      assert.equal(res.status, 200);
      return res.json() as Promise<WakeState>;
    },
    alarmAt: async () => (await (await fetch(`${baseUrl}/test-wake/${agentId}/alarm-at`)).json()) as number | null,
    recoveryTick: async () =>
      (await (await fetch(`${baseUrl}/test-wake/${agentId}/recovery-tick`)).json()) as { dueAt: number | null; alarm: number | null },
    control: async (action: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}/test-wake/${agentId}/${action}`, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(res.status, 204, await res.text());
    },
  });
  const piJobs = (state: WakeState) => state.jobs.filter((j) => j.id.startsWith("pi:")).map((j) => j.id);

  await t.test("a pi wake while a task is parked on ask_human, then the answer resumes it", async () => {
    const agent = await camel.agents.upsert("parked", { model: "mock/default", builtins: ["human"] });
    const w = wake(agent.id);
    const paused = await agent.run(`Ask first [CALL:ask_human {"question":"Proceed?"}]`);
    assert.equal(paused.status, "input_required");
    // Parked on a signal (with ask_human's expiry as its deadline), pi needs no process now: no
    // recovery alarm is kept, only a sleep job at the deadline.
    const piWake = async () => (await (await fetch(`${baseUrl}/test-wake/${agent.id}/pi-wake`)).json()) as { wake: { active: boolean; at?: number } };
    await eventually(async () => !piJobs(await w.state()).includes("pi:active"), "pi:active outlived the park");
    const parked = await piWake();
    assert.equal(parked.wake.active, false);
    assert.ok(parked.wake.at !== undefined && parked.wake.at > Date.now() + MINUTE);
    const sleep = (await w.state()).jobs.find((j) => j.id === "pi:sleep");
    assert.equal(sleep?.time, parked.wake.at, "pi:sleep follows pi's earliest deadline");
    // A pi wake alarm fires anyway (a recovery tick, a carried-over legacy wake): it opens pi, resumes,
    // finds the task still parked, drops the job, and the run stays paused.
    await w.control("seed-legacy", [{ id: "pi-wake", capability: "pi-harness", fn: "wake", time: Date.now() - 1 }]);
    await w.control("crash");
    const before = (await w.state()).alarms;
    await w.control("touch"); // carries the wake over as pi:active, due now; its alarm fires at once
    await eventually(async () => (await w.state()).alarms > before, "the carried wake's alarm did not fire");
    let state = await w.state(paused.id);
    assert.deepEqual(piJobs(state), ["pi:sleep"], "the wake re-read pi: parked, so only the sleep job");
    assert.equal(state.run, "input_required");
    // The same after the isolate restarts while parked.
    await w.control("crash");
    await w.control("fire");
    state = await w.state(paused.id);
    assert.equal(state.run, "input_required");
    assert.deepEqual(piJobs(state), ["pi:sleep"]);
    // The answer is a signal: the recovery alarm is armed before pi gets it, and the run completes.
    const input = paused.inputs[0]!;
    const done = await agent.answerInput(input.id, { answer: "yes" });
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    await eventually(async () => piJobs(await w.state()).length === 0, "pi:active left after the run");
    const rows = (await w.state()).jobs;
    if (rows.length === 0) assert.equal(await w.alarmAt(), null, "no job, no alarm");
  });

  await t.test("idle compaction does not wait on a run parked on a question", async () => {
    // Production, Nov 30-Dec 7: the compaction task queued behind the parked run, so the job waited in the alarm until
    // the platform ended it after 15 minutes, and ran again on every alarm while the question stayed open.
    const agent = await camel.agents.upsert("parked-compact", {
      model: "mock/default",
      builtins: ["human"],
      compactOnIdle: { enabled: true, idleSeconds: 1, minTokens: 0, keepRecentTokens: 1 },
    });
    const w = wake(agent.id);
    const paused = await agent.run(`Ask first [CALL:ask_human {"question":"Proceed?"}]`);
    assert.equal(paused.status, "input_required");
    await delay(1_100); // the last message is now old enough for idle compaction
    for (const restart of [false, true]) {
      if (restart) await w.control("crash");
      for (let tick = 0; tick < 2; tick++) {
        // Simulate a periodic row left by the previous release, even after eviction.
        await w.control("push-job", { id: "camelrun:periodic", fn: "camelrun_periodic", time: Date.now() - 1 });
        await w.control("fire");
        const parked = await w.state(paused.id);
        assert.equal(parked.run, "input_required");
        assert.equal(parked.lastIdleCompactedSeq, 0);
        assert.ok(!parked.jobs.some((j) => j.id === "camelrun:idle-compact"));
        const periodic = parked.jobs.find((j) => j.id === "camelrun:periodic");
        assert.ok(!periodic || periodic.time > Date.now() + 1_000, JSON.stringify(parked.jobs));
      }
    }
    await w.control("crash"); // a later isolate: nothing in memory says a run is active
    await w.control("push-job", {
      id: "camelrun:idle-compact",
      fn: "camelrun_idle_compact",
      time: Date.now() - 1,
      payload: { latestAt: Date.now() - 60_000, latestSeq: 1 },
      retry: "best-effort",
    });
    // The pushed job is due now; the agent's alarm (or this fire) runs it. Before the fix it never returned: it stayed in
    // the scheduler's running set, and in production the platform ended the alarm 15 minutes later, again and again.
    await w.control("fire");
    const inFlight = async () =>
      (await (await fetch(`${baseUrl}/test-wake/${agent.id}/jobs-in-flight`)).json()) as { running: string[]; rows: Array<{ id: string }> };
    await eventually(async () => {
      const jobs = await inFlight();
      return !jobs.running.includes("camelrun:idle-compact") && !jobs.rows.some((r) => r.id === "camelrun:idle-compact");
    }, "the idle-compaction job still runs (or waits) while the run is parked");
    const state = await w.state(paused.id);
    assert.equal(state.run, "input_required", "the parked run is untouched");
    const done = await agent.answerInput(paused.inputs[0]!.id, { answer: "yes" });
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    // No manual tick: settlement must re-arm maintenance on its own.
    await eventually(async () => (await w.state()).lastIdleCompactedSeq > 0, "idle compaction did not resume");
    const compacted = (await agent.events()).find((event) => event.type === "context_compacted");
    const data = compacted?.data as { reason: string; compactedCount: number } | undefined;
    assert.ok(data, "expected a context_compacted event");
    assert.equal(data.reason, "idle");
    assert.ok(data.compactedCount > 0);
  });

  await t.test("a direct periodic wake backs off a supersede that cannot drain", async () => {
    const agent = await camel.agents.upsert("held-supersede", { model: "mock/default", builtins: ["human"] });
    const w = wake(agent.id);
    const paused = await agent.run(`Ask first [CALL:ask_human {"question":"Proceed?"}]`);
    assert.equal(paused.status, "input_required");
    await agent.submit("next", { supersedeInputs: false });
    await w.control("hold-supersede");
    await w.control("push-job", { id: "camelrun:periodic", fn: "camelrun_periodic", time: Date.now() - 1 });
    const before = Date.now();
    await w.control("fire");
    const periodic = (await w.state()).jobs.find((j) => j.id === "camelrun:periodic");
    assert.ok(periodic && periodic.time >= before + MINUTE && periodic.time <= Date.now() + MINUTE);
  });

  await t.test("an invalid dreaming interval leaves a valid schedule armed", async () => {
    const agent = await camel.agents.upsert("invalid-dream-interval", {
      model: "mock/default",
      // REST accepts malformed intervals even though the SDK types them as numbers.
      dreaming: { enabled: true, idleSeconds: "invalid" as unknown as number },
    });
    assert.equal((await agent.run("undreamed message")).status, "completed");
    const w = wake(agent.id);
    const schedule = await agent.schedules.create({ prompt: "heartbeat", intervalSeconds: 600 });
    await eventually(async () => (await w.alarmAt()) === schedule.nextDueAt, "schedule alarm was not armed");
    assert.equal((await w.state()).jobs.find((j) => j.id === "camelrun:periodic")?.time, schedule.nextDueAt);
  });

  await t.test("a stale park deadline yields to the next wait and a zero idle interval skips dreaming", async () => {
    const agent = await camel.agents.upsert("park-deadlines", {
      model: "mock/default",
      dreaming: { enabled: true, idleSeconds: 0 },
    });
    assert.equal((await agent.run("hello")).status, "completed");
    const w = wake(agent.id);
    const until = Date.now() + 10 * MINUTE;
    await w.control("seed-waits", until);
    await w.control("crash");
    for (let tick = 0; tick < 2; tick++) {
      await w.control("push-job", { id: "camelrun:periodic", fn: "camelrun_periodic", time: Date.now() - 1 });
      await w.control("fire");
      const { jobs } = await w.state();
      assert.equal(jobs.find((j) => j.id === "camelrun:periodic")?.time, until + 2 * MINUTE);
      assert.ok(!jobs.some((j) => j.id === "camelrun:dream"));
    }
  });

  await t.test("carries the previous release's jobs over on first start", async () => {
    const agent = await camel.agents.upsert("legacy-agent", { model: "mock/default", builtins: [] });
    const done = await agent.run("hello");
    assert.equal(done.status, "completed");
    const w = wake(agent.id);
    const periodicAt = Date.now() + 10 * MINUTE;
    await w.control("seed-legacy", [
      { id: "camelrun:periodic", capability: "host", fn: "camelrun_periodic", time: periodicAt },
      { id: "camelrun:dream", capability: "host", fn: "camelrun_dream", time: periodicAt + 1_000 },
      { id: "other", capability: "some-capability", fn: "x", time: periodicAt },
    ]);
    await w.control("crash");
    let state = await w.state();
    assert.equal(state.migrated, false);
    assert.deepEqual(state.legacyRows, ["camelrun:dream", "camelrun:periodic", "other"]);
    await w.control("touch"); // first SQL use of the new isolate
    state = await w.state();
    assert.equal(state.migrated, true);
    assert.equal(state.legacyTable, true, "cf_agents_jobs stays for a rollback");
    assert.deepEqual(state.legacyRows, []);
    assert.deepEqual(state.jobs.map((j) => [j.id, j.fn, j.time]), [
      ["camelrun:dream", "camelrun_dream", periodicAt + 1_000],
      ["camelrun:periodic", "camelrun_periodic", periodicAt],
    ]);
    await eventually(async () => (await w.alarmAt()) === periodicAt, "not armed at the carried periodic job");

    // A pending pi wake (the previous release's heartbeat or sleep) is due at once: the job opens pi,
    // which finds nothing to do, and drops itself.
    await w.control("seed-legacy", [{ id: "pi-wake", capability: "pi-harness", fn: "wake", time: Date.now() + 30_000 }]);
    await w.control("crash");
    const before = (await w.state()).alarms;
    await w.control("touch");
    await eventually(async () => (await w.state()).alarms > before, "the carried pi wake did not fire");
    await eventually(async () => piJobs(await w.state()).length === 0, "the carried pi wake did not drop itself");
  });

  for (const variant of ["crash-recovery-due", "crash-alarm-soon"] as const) await t.test(`a run survives an isolate restart mid-run (${variant})`, async () => {
    provider.holds = 0;
    const agent = await camel.agents.upsert(`restart-${variant}`, { model: "openrouter/openai/gpt-4o-mini", builtins: [] });
    const w = wake(agent.id);
    const queued = await agent.submit("HOLD this turn");
    await eventually(() => provider.holds === 1, "provider did not receive the first attempt");
    let state = await w.state(queued.id);
    assert.equal(state.run, "running");
    const active = state.jobs.find((j) => j.id === "pi:active");
    assert.ok(active, "pi:active is armed while the run is active");
    assert.equal(active.interval_ms, MINUTE / 2);
    assert.equal(active.time % (MINUTE / 2), 0, "on a 30 s boundary, which divides the run-watch minute");
    // The alarm fires no later than the next recovery tick. Compare it with the tick's due time as the
    // scheduler sees it, not the row: if the first 30 s boundary passes before this check, the tick runs and
    // its next time is kept in memory while the row keeps the boundary that passed. While an alarm handler
    // runs, the alarm sits at its deadman, so wait for it to settle.
    await eventually(async () => {
      const { dueAt, alarm } = await w.recoveryTick();
      return dueAt !== null && alarm !== null && alarm <= dueAt;
    }, "the alarm is armed for the recovery tick");
    // Kill the isolate with the recovery tick due; nothing but the alarm touches the object after.
    await w.control(variant);
    try {
      await eventually(async () => (await w.state(queued.id)).run === "completed", "the alarm did not recover the run", 20_000);
    } catch (error) {
      console.log("DEBUG", JSON.stringify(await w.state(queued.id)), await w.alarmAt(), provider.holds, Date.now(),
        JSON.stringify(await (await fetch(`${baseUrl}/test-wake/${agent.id}/pi-wake`)).json()));
      throw error;
    }
    assert.equal(provider.holds, 2, "the generation ran again after recovery");
    state = await w.state(queued.id);
    assert.ok(state.alarms >= 1);
    const record = await agent.getRun(queued.id);
    assert.equal(record.status, "completed", JSON.stringify(record.error));
    assert.equal(record.text, "recovered answer");
    await eventually(async () => piJobs(await w.state()).length === 0, "pi:active left after the recovered run");
  });
});
