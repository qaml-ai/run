/**
 * The durable_object engine of durable tasks (worker/src/lib/durable-task-do.ts) in workerd, with no Workflows bound
 * (DURABLE_TASK_ENGINE=durable_object): step retries and their backoff, NonRetryableError, retries running out, sleep,
 * idempotent starts, restart, status, and an eviction mid-flow that must not re-run completed steps. Then agent
 * deletion on it, end to end through the API (fixture: tests/fixtures/durable-task-engine-worker.ts).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN = "fixture-durable-task-admin";

type Status = { id: string; state: string; error: { name: string; message: string } | null; output: unknown } | null;
type Step = { step: string; count: number; status: string; attempts: number; inFlight: boolean; error: { name: string; message: string } | null };
type Describe = { instance: { state: string; generation: number }; steps: Step[] } | null;

test("durable tasks on the durable_object engine", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-durable-task-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "durable-task-engine-test",
    main: fileURLToPath(new URL("./fixtures/durable-task-engine-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "fixture-durable-task-vault-32-bytes!!",
      DEFAULT_MODEL: "mock/default",
      CAMELFS_URL: "http://127.0.0.1:9",
      DURABLE_TASK_ENGINE: "durable_object",
    },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "DurableTaskDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://durable-task.test";

  const fixture = async <T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> => {
    const res = await worker.fetch(`${origin}/_fixture/${path}`, {
      method: init?.method ?? (init?.body !== undefined ? "POST" : "GET"),
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body), headers: { "content-type": "application/json" } } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    assert.ok(res.status < 300, `${path}: ${res.status} ${text}`);
    return JSON.parse(text) as T;
  };
  const until = async <T>(read: () => Promise<T>, done: (v: T) => boolean, what: string, ms = 30_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await read();
      if (done(v)) return v;
      if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const status = (id: string, task = "probe") => fixture<Status>(`status?task=${task}&id=${id}`);
  const steps = async (id: string, task = "probe") => Object.fromEntries(((await fixture<Describe>(`describe?task=${task}&id=${id}`))?.steps ?? []).map((s) => [s.step, s]));
  const attempts = (id: string, task = "probe") => fixture<Record<string, number[]>>(`attempts?task=${task}&id=${id}`);

  await t.test("a run: retries with exponential backoff, NonRetryableError, retries running out, a sleep, the output", async () => {
    const id = "probe-run-1";
    await fixture(`fail?key=probe/${id}/flaky&count=2`);
    const started = await fixture<{ created: boolean }>(`start?id=${id}&sleepMs=1500`);
    assert.equal(started.created, true);
    const sleeping = await until(() => status(id), (s) => s?.state === "waiting" || s?.state === "complete", "reaches the sleep");
    assert.equal(sleeping?.state, "waiting", "a sleeping instance is waiting");
    const done = await until(() => status(id), (s) => s?.state === "complete" || s?.state === "errored", "completes");
    assert.equal(done?.state, "complete", JSON.stringify(done));
    assert.equal(done?.error, null);
    const out = done!.output as {
      flaky: string; nonRetryable: { name: string; message: string }; exhausted: { name: string; message: string }; afterSleep: number;
    };
    assert.equal(out.flaky, "recovered");
    assert.deepEqual(out.nonRetryable, { name: "NonRetryableError", message: "vm_recovery_required: the checkpoint keeps failing" });
    assert.deepEqual(out.exhausted, { name: "Error", message: "still down" });

    const a = await attempts(id);
    assert.equal(a["first"]?.length, 1);
    // Two failures, then success: 3 attempts, 300 ms then 600 ms apart (exponential: delay * 2^(n-1)).
    assert.equal(a["flaky"]?.length, 3);
    const [f1, f2, f3] = a["flaky"]!;
    assert.ok(f2! - f1! >= 300, `first retry after >= 300 ms (${f2! - f1!})`);
    assert.ok(f3! - f2! >= 600, `second retry after >= 600 ms (${f3! - f2!})`);
    assert.equal(a["non-retryable"]?.length, 1, "a NonRetryableError is not retried");
    // limit 2: the first attempt and two retries, 100 ms then 200 ms apart (linear: delay * n).
    assert.equal(a["exhausted"]?.length, 3);
    const [e1, e2, e3] = a["exhausted"]!;
    assert.ok(e2! - e1! >= 100 && e3! - e2! >= 200, `linear backoff (${e2! - e1!}, ${e3! - e2!})`);
    assert.equal(a["after sleep"]?.length, 1);
    const firstAttempt = a["first"]![0]!;
    assert.ok(out.afterSleep - firstAttempt >= 1500, "the sleep lasted");

    const s = await steps(id);
    assert.equal(s["flaky"]?.status, "complete");
    assert.equal(s["flaky"]?.attempts, 3);
    assert.equal(s["non-retryable"]?.status, "failed");
    assert.equal(s["exhausted"]?.status, "failed");
    assert.equal(s["exhausted"]?.error?.message, "still down");
  });

  await t.test("a second start of the same id joins the first (created: false) and runs nothing again", async () => {
    const id = "probe-run-1";
    const before = await attempts(id);
    const again = await fixture<{ created: boolean }>(`start?id=${id}&sleepMs=1500`);
    assert.equal(again.created, false);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(await attempts(id), before);
    assert.equal((await status(id))?.state, "complete");
    assert.equal(await fixture<Status>("status?task=probe&id=never-started"), null, "no instance: null");
  });

  await t.test("a status while a step waits to retry reports that step's last error", async () => {
    const id = "probe-retrying";
    await fixture(`fail?key=probe/${id}/flaky&count=1`);
    await fixture(`start?id=${id}&sleepMs=10`);
    const retrying = await until(() => status(id), (s) => s?.error !== null || s?.state === "complete", "a retry is pending");
    assert.equal(retrying?.state, "running");
    assert.match(String(retrying?.error?.message), /flaky: synthetic outage/);
    const done = await until(() => status(id), (s) => s?.state === "complete", "completes");
    assert.equal(done?.error, null, "the error clears once the step succeeds");
  });

  await t.test("an eviction mid-flow: the object restarts, completed steps return their stored results, the interrupted one is retried", async () => {
    const id = "probe-evicted";
    await fixture(`fail?key=probe/${id}/flaky&count=1`);
    // The object is aborted as the `exhausted` step's first attempt begins: `first`, `flaky` (after one retry) and
    // `non-retryable` (failed for good) are stored by then.
    await fixture(`evict?task=probe&id=${id}&step=exhausted`);
    await fixture(`start?id=${id}&sleepMs=10`);
    const done = await until(() => status(id), (s) => s?.state === "complete" || s?.state === "errored", "completes after the eviction");
    assert.equal(done?.state, "complete", JSON.stringify(done));
    const a = await attempts(id);
    assert.equal(a["first"]?.length, 1, "a completed step is not re-run after the eviction");
    assert.equal(a["flaky"]?.length, 2, "nor is a step that completed after a retry");
    assert.equal(a["non-retryable"]?.length, 1, "nor one that failed for good");
    // The interrupted attempt counts as a failed one: it and the step's 2 retries, whose callbacks ran.
    assert.equal(a["exhausted"]?.length, 3, JSON.stringify(a["exhausted"]));
    const e = await fixture<{ evictions: number; callbacks: Record<string, number> }>(`evictions?task=probe&id=${id}`);
    assert.equal(e.evictions, 1, "the object was aborted mid-flow");
    assert.equal(e.callbacks["exhausted"], 2, "the aborted attempt never reached its callback");
    const s = await steps(id);
    assert.equal(s["exhausted"]?.status, "failed");
    assert.equal(s["first"]?.attempts, 1);
  });

  await t.test("an uncaught NonRetryableError ends the instance errored; restart runs it again from the top", async () => {
    const id = "probe-fails";
    await fixture(`fail-run?id=${id}&on=1`);
    await fixture(`start?id=${id}&sleepMs=10`);
    const errored = await until(() => status(id), (s) => s?.state === "errored" || s?.state === "complete", "errors");
    assert.equal(errored?.state, "errored");
    assert.deepEqual(errored?.error, { name: "NonRetryableError", message: "the probe gives up" });
    assert.equal((await attempts(id))["first"]?.length, 1);

    await fixture(`fail-run?id=${id}&on=0`);
    await fixture(`restart?task=probe&id=${id}`, { method: "POST" });
    const done = await until(() => status(id), (s) => s?.state === "complete", "completes after restart");
    assert.equal(done?.error, null);
    assert.equal((await attempts(id))["first"]?.length, 2, "restart discards step results and runs the steps again");
  });

  await t.test("params a flow does not understand: NonRetryableError, errored at once", async () => {
    const id = "probe-bad-params";
    await fixture(`start?id=${id}`, { body: { v: 2 } });
    const errored = await until(() => status(id), (s) => s?.state === "errored", "errors");
    assert.equal(errored?.error?.name, "NonRetryableError");
    assert.match(String(errored?.error?.message), /params v2 are not understood/);
    assert.deepEqual(await attempts(id), {}, "no step ran");
  });

  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN, name: "durable-task-owner", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
  t.after(() => camel.close());
  type Deletion = { status: string; deletionId: string; statusUrl: string; workflowState: string | null; error: { message: string } | null; deletedAt?: number | null };
  const api = async <T>(method: string, path: string): Promise<{ status: number; body: T }> => {
    const res = await worker.fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${owner.apiKey}` }, signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: (await res.json()) as T };
  };

  await t.test("agent deletion: DELETE answers 202, a step is retried, an eviction mid-flow re-runs nothing completed, then it is deleted", async () => {
    const agent = await camel.agents.upsert("deleted-on-do-engine", { builtins: [] });
    const run = await agent.run("hello before deletion");
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const instance = `delete-agent-${agent.id}`;
    await fixture(`fail?key=agent/${agent.id}/deletionListVms&count=2`);
    await fixture(`evict?task=agent_deletion&id=${instance}&step=wipe storage`);

    const accepted = await api<Deletion>("DELETE", `/v2/agents/${agent.id}`);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal(accepted.body.status, "deleting");
    assert.equal(accepted.body.deletionId, instance);
    const again = await api<Deletion>("DELETE", `/v2/agents/${agent.id}`);
    assert.ok(again.status === 202 || again.status === 200, JSON.stringify(again.body));
    assert.equal(again.body.deletionId, instance, "a repeated DELETE joins the running deletion");

    const done = await until(
      async () => (await api<Deletion>("GET", accepted.body.statusUrl)).body,
      (d) => d.status !== "deleting",
      "the deletion finishes",
      60_000,
    );
    assert.equal(done.status, "deleted", JSON.stringify(done));
    assert.equal(typeof done.deletedAt, "number");

    const a = await attempts(instance, "agent_deletion");
    assert.equal(a["close sessions"]?.length, 1);
    assert.equal(a["flush settlements"]?.length, 1);
    assert.equal(a["list vms"]?.length, 3, "two injected failures, then the listing");
    assert.equal(a["wipe storage"]?.length, 2, "the evicted attempt, then its retry");
    assert.equal((await fixture<{ evictions: number }>(`evictions?task=agent_deletion&id=${instance}`)).evictions, 1);
    assert.equal(a["remove tenant index entry"]?.length, 1);
    assert.equal(a["record outcome"]?.length, 1);
    const task = await status(instance, "agent_deletion");
    assert.equal(task?.state, "complete");
    assert.equal((await camel.agents.list()).some((x) => x.id === agent.id), false, "the agent is gone from the list");
  });

  await t.test("agent deletion params this code does not understand: the instance errors (NonRetryableError)", async () => {
    const id = "delete-agent-agt_unknownparams";
    const started = await fixture<{ created: boolean }>(`start?task=agent_deletion&id=${id}`, { body: { v: 9 } });
    assert.equal(started.created, true);
    const errored = await until(() => status(id, "agent_deletion"), (s) => s?.state === "errored", "errors");
    assert.equal(errored?.error?.name, "NonRetryableError");
    assert.deepEqual(await attempts(id, "agent_deletion"), {});
  });

  await t.test("/v2/health/deep reports durable_object as every task's engine", async () => {
    const res = await worker.fetch(`${origin}/v2/health/deep`, { headers: { "x-admin-key": ADMIN } });
    const report = (await res.json()) as { durableTasks: Record<string, string>; bindings: Record<string, boolean> };
    assert.equal(report.durableTasks.agent_deletion, "durable_object");
    assert.deepEqual(Object.entries(report.durableTasks).filter(([, engine]) => engine !== "durable_object"), []);
    assert.equal(report.bindings.DURABLE_TASK_DO, true);
  });
});
