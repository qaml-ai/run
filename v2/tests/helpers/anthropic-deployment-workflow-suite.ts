/**
 * Claude Managed Agents scheduled deployments on the slot task (worker/src/compat/anthropic/deployment-workflow.ts), on
 * both durable-task engines (Miniflare's Workflows, and the durable_object engine with no Workflows bound), with the
 * official SDK. The clock is the test's: a slot fires when the test fires the deployment's TenantDO timer (the alarm's
 * own path, at the slot's due time), or calls the timer's handler for a given slot.
 *
 * Covered: a slot fires, creates one session with the initial events and records one run; a retried fire, an outage
 * and a lost response still make one run and one session; the monthly cap and a suspension refuse the run (a vendor
 * error, no session); an archived environment pauses the deployment; an archived agent archives it; a TenantDO on old
 * code is waited for; (durable_object) an eviction mid-flow re-runs no completed step.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { durableTaskConfig, type DurableTaskEngine } from "./durable-task-engines.ts";

const ADMIN = "fixture-deployment-admin";

type Run = { id: string; session_id: string | null; error: { type: string; message: string } | null; trigger_context: { type: string; scheduled_at?: string } };

export function deploymentWorkflowSuite(engine: DurableTaskEngine): void {
  test(`Managed Agents deployments: one durable task per scheduled slot (${engine})`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "camelrun-cma-deployment-wf-"));
    const config = join(dir, "wrangler.json");
    const tasks = durableTaskConfig(engine, [
      { name: `cma-deployment-test-${engine}-slot`, binding: "ANTHROPIC_DEPLOYMENT_WORKFLOW", class_name: "AnthropicDeploymentWorkflow" },
      { name: `cma-deployment-test-${engine}-agent-deletion`, binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
    ]);
    writeFileSync(config, JSON.stringify({
      name: `cma-deployment-workflow-test-${engine.replace(/_/g, "-")}`,
      main: fileURLToPath(new URL("../fixtures/anthropic-deployment-workflow-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET: ADMIN, VAULT_SECRET: "fixture-deployment-vault-32-bytes!!", DEFAULT_MODEL: "mock/default", CAMELFS_URL: "http://127.0.0.1:9", ...tasks.vars },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, ...tasks.durableObjects] },
      ...(tasks.workflows.length ? { workflows: tasks.workflows } : {}),
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", ...tasks.sqliteClasses] }],
    }));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
    t.after(() => worker.dispose());
    const origin = (await worker.url).origin;
    const call = async <T>(method: string, path: string, body?: unknown, key?: string): Promise<T> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { ...(key ? { "x-api-key": key } : { "x-admin-key": ADMIN }), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${text}`);
      return (text ? JSON.parse(text) : null) as T;
    };
    const created = await call<{ apiKey: string; tenantId: string }>("POST", "/v2/tenants", { name: "deployment-tenant", initialCreditsUsd: 5 });
    const tenant = created.tenantId;
    const client = new Anthropic({ baseURL: `${origin}/anthropic`, apiKey: created.apiKey, maxRetries: 0 });
    const environment = await client.beta.environments.create({ name: "scheduled" });
    const agent = await client.beta.agents.create({ name: "reporter", model: "mock/echo", system: "Answer briefly." });
    const until = async <T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 60_000): Promise<T> => {
      const end = Date.now() + ms;
      for (;;) {
        const v = await read();
        if (done(v)) return v;
        if (Date.now() > end) assert.fail(`timed out: ${JSON.stringify(v)}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    // A yearly schedule: the real alarm never reaches a slot during the test; the test fires each slot itself.
    const deploy = (extra: Record<string, unknown> = {}) => client.beta.deployments.create({
      name: "Nightly report",
      agent: agent.id,
      environment_id: environment.id,
      initial_events: [{ type: "user.message", content: [{ type: "text", text: "Write the report." }] }],
      schedule: { type: "cron", expression: "0 3 1 1 *", timezone: "America/New_York" },
      ...extra,
    } as never);
    const runsOf = (id: string) => call<Run[]>("GET", `/_fixture/runs?tenant=${tenant}&id=${id}`);
    const status = (id: string, dueAt: number) => call<{ state: string } | null>("GET", `/_fixture/status?tenant=${tenant}&id=${id}&dueAt=${dueAt}`);
    const settled = async (id: string, dueAt: number) => (await until(() => status(id, dueAt), (s) => s?.state === "complete" || s?.state === "errored"))!;
    const fire = async (id: string, dueAt: number) => {
      await call("POST", `/_fixture/fire?tenant=${tenant}&id=${id}&dueAt=${dueAt}`);
      await settled(id, dueAt);
    };
    /** A fire that starts nothing: the timer is done and no task exists for the slot. */
    const fireNothing = async (id: string, dueAt: number) => {
      const fired = await call<{ next: number | null; task: unknown }>("POST", `/_fixture/fire?tenant=${tenant}&id=${id}&dueAt=${dueAt}`);
      assert.deepEqual(fired, { next: null, task: null });
    };
    const sessionsOf = async (deploymentId: string) => (await client.beta.sessions.list({ deployment_id: deploymentId, include_archived: true } as never)).data.map((s) => s.id);
    let slot = Date.UTC(2031, 0, 1, 8, 0);
    const nextSlot = () => (slot += 3_600_000);

    await t.test("the timer fires the slot at its due time: one session with the initial events, one run, the next slot armed", async () => {
      const d = await deploy();
      const upcoming = d.schedule!.upcoming_runs_at!;
      assert.equal(upcoming.length, 5);
      const timer = await call<{ timer: number }>("GET", `/_fixture/timer?tenant=${tenant}&id=${d.id}`);
      assert.equal(timer.timer, Date.parse(upcoming[0]!), "the timer waits for the first upcoming run");
      const after = await call<{ timer: number }>("POST", `/_fixture/fire-timer?tenant=${tenant}&id=${d.id}`);
      assert.equal(after.timer, Date.parse(upcoming[1]!), "the next slot is armed");
      const dueAt = Date.parse(upcoming[0]!);
      assert.equal((await settled(d.id, dueAt)).state, "complete");
      const runs = (await client.beta.deploymentRuns.list({ deployment_id: d.id })).data;
      assert.equal(runs.length, 1, JSON.stringify(runs));
      const run = runs[0]!;
      assert.match(run.id, /^drun_/);
      assert.equal(run.error, null, JSON.stringify(run.error));
      assert.deepEqual(run.trigger_context, { type: "schedule", scheduled_at: new Date(dueAt).toISOString() });
      assert.deepEqual(run.agent, { type: "agent", id: agent.id, version: 1 });
      const session = await client.beta.sessions.retrieve(run.session_id!);
      assert.equal((session as unknown as { deployment_id: string }).deployment_id, d.id);
      assert.deepEqual(await sessionsOf(d.id), [session.id], "sessions list filters on deployment_id");
      const events: Array<{ type: string; content?: Array<{ text?: string }> }> = [];
      for await (const e of client.beta.sessions.events.list(session.id)) events.push(e as never);
      assert.equal(events.find((e) => e.type === "user.message")?.content?.[0]?.text, "Write the report.");
      const again = await client.beta.deployments.retrieve(d.id);
      assert.ok(again.schedule!.last_run_at, "last_run_at is set by a scheduled run");
      assert.deepEqual(await client.beta.deploymentRuns.retrieve(run.id), run);
      const hooks = await call<Array<{ type: string; id: string }>>("GET", `/_fixture/events?id=${run.id}`);
      assert.deepEqual(hooks.map((e) => e.type), ["deployment_run.started", "deployment_run.succeeded"]);
      assert.deepEqual(hooks.map((e) => e.id), [`${run.id}:deployment_run.started`, `${run.id}:deployment_run.succeeded`]);
    });

    await t.test("idempotent per slot: a fire twice, a 503 outage and a lost response make one run and one session", async () => {
      const d = await deploy();
      const dueAt = nextSlot();
      await call("POST", "/_fixture/fail-sessions?count=2");
      await call("POST", "/_fixture/lose-sessions?count=1");
      const before = await call<number>("GET", "/_fixture/session-attempts");
      await call("POST", `/_fixture/fire?tenant=${tenant}&id=${d.id}&dueAt=${dueAt}`);
      await call("POST", `/_fixture/fire?tenant=${tenant}&id=${d.id}&dueAt=${dueAt}`);
      assert.equal((await settled(d.id, dueAt)).state, "complete");
      await fire(d.id, dueAt);
      const runs = await runsOf(d.id);
      assert.equal(runs.length, 1, JSON.stringify(runs));
      assert.equal(runs[0]!.error, null, JSON.stringify(runs[0]));
      assert.equal((await call<number>("GET", "/_fixture/session-attempts")) - before, 4, "two 503s, one lost response, then the replay");
      assert.deepEqual(await sessionsOf(d.id), [runs[0]!.session_id], "the replay returned the session the lost response made");
    });

    await t.test("the monthly cap refuses the run: a vendor error, no session, and the schedule goes on", async () => {
      const d = await deploy();
      await call("POST", `/_fixture/cap?tenant=${tenant}&on=1`);
      try {
        const dueAt = nextSlot();
        await fire(d.id, dueAt);
        const [run] = await runsOf(d.id);
        assert.equal(run!.session_id, null);
        assert.equal(run!.error!.type, "session_creation_rejected_error", JSON.stringify(run));
        assert.match(run!.error!.message, /monthly_cap_exceeded/);
        assert.deepEqual(await sessionsOf(d.id), [], "the refused session was removed");
        const now = await client.beta.deployments.retrieve(d.id);
        assert.equal(now.status, "active");
        assert.equal(now.paused_reason, null);
      } finally {
        await call("POST", `/_fixture/cap?tenant=${tenant}&on=0`);
      }
    });

    await t.test("a suspended account refuses the run (organization_disabled_error) and pauses the deployment", async () => {
      const d = await deploy();
      const dueAt = nextSlot();
      await call("POST", `/_fixture/suspend?tenant=${tenant}&on=1`);
      try {
        await fire(d.id, dueAt);
      } finally {
        await call("POST", `/_fixture/suspend?tenant=${tenant}&on=0`);
      }
      const [run] = await runsOf(d.id);
      assert.equal(run!.session_id, null);
      assert.equal(run!.error!.type, "organization_disabled_error", JSON.stringify(run));
      const paused = await client.beta.deployments.retrieve(d.id);
      assert.equal(paused.status, "paused");
      assert.deepEqual(paused.paused_reason, { type: "error", error: { type: "organization_disabled_error" } });
      assert.equal((await call<{ timer: number | null }>("GET", `/_fixture/timer?tenant=${tenant}&id=${d.id}`)).timer, null);
      // A paused deployment's slot does nothing.
      await fireNothing(d.id, nextSlot());
      assert.equal((await runsOf(d.id)).length, 1);
      const resumed = await client.beta.deployments.unpause(d.id);
      assert.equal(resumed.status, "active");
      assert.ok((await call<{ timer: number | null }>("GET", `/_fixture/timer?tenant=${tenant}&id=${d.id}`)).timer);
    });

    await t.test("an archived environment pauses the deployment; an archived agent archives it without a run", async () => {
      const env2 = await client.beta.environments.create({ name: "doomed" });
      const d = await deploy({ environment_id: env2.id });
      await client.beta.environments.archive(env2.id);
      await fire(d.id, nextSlot());
      const [run] = await runsOf(d.id);
      assert.equal(run!.error!.type, "environment_archived_error");
      assert.deepEqual((await client.beta.deployments.retrieve(d.id)).paused_reason, { type: "error", error: { type: "environment_archived_error" } });

      const agent2 = await client.beta.agents.create({ name: "short-lived", model: "mock/echo" });
      const d2 = await deploy({ agent: agent2.id });
      await client.beta.agents.archive(agent2.id);
      const archived = await client.beta.deployments.retrieve(d2.id);
      assert.ok(archived.archived_at, "archiving the agent archived its deployment");
      assert.equal(archived.status, "active");
      assert.deepEqual(archived.schedule!.upcoming_runs_at, []);
      await fireNothing(d2.id, nextSlot());
      assert.equal((await runsOf(d2.id)).length, 0);
    });

    await t.test("version skew: a TenantDO on old code is refused retryably, then the slot runs once it updates", async () => {
      const d = await deploy();
      const dueAt = nextSlot();
      await call("POST", `/_fixture/old-tenant?tenant=${tenant}&on=1`);
      await call("POST", `/_fixture/start?tenant=${tenant}&id=${d.id}&dueAt=${dueAt}`);
      await new Promise((r) => setTimeout(r, 2_500));
      const waiting = await status(d.id, dueAt);
      assert.notEqual(waiting?.state, "complete");
      assert.notEqual(waiting?.state, "errored");
      await call("POST", `/_fixture/old-tenant?tenant=${tenant}&on=0`);
      assert.equal((await settled(d.id, dueAt)).state, "complete");
      const runs = await runsOf(d.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.error, null, JSON.stringify(runs[0]));
    });

    await t.test("each deployment_run webhook is raised once, though the run's steps are retried", async () => {
      const d = await deploy();
      const dueAt = nextSlot();
      await call("POST", "/_fixture/fail-sessions?count=2");
      // The durable_object engine also loses the object just before the run is recorded: that step runs twice.
      if (engine === "durable_object") await call("POST", `/_fixture/evict?tenant=${tenant}&id=${d.id}&dueAt=${dueAt}&step=record run`);
      await fire(d.id, dueAt);
      const [run] = await runsOf(d.id);
      assert.equal(run!.error, null, JSON.stringify(run));
      if (engine === "durable_object") {
        const seen = await call<{ attempts: Record<string, number[]> }>("GET", `/_fixture/attempts?tenant=${tenant}&id=${d.id}&dueAt=${dueAt}`);
        assert.equal(seen.attempts["record run"]?.length, 2, "the record step was retried");
      }
      const raised = await call<Array<{ type: string; id: string; key: string | null }>>("GET", `/_fixture/webhooks?id=${run!.id}`);
      assert.deepEqual(raised, [
        { type: "deployment_run.started", id: run!.id, key: `${run!.id}:deployment_run.started` },
        { type: "deployment_run.succeeded", id: run!.id, key: `${run!.id}:deployment_run.succeeded` },
      ]);
      // The deployment's own lifecycle events are webhooks too.
      const lifecycle = await call<Array<{ type: string }>>("GET", `/_fixture/webhooks?id=${d.id}`);
      assert.deepEqual(lifecycle.map((w) => w.type), ["deployment.created"]);
    });

    if (engine === "durable_object") {
      await t.test("an eviction mid-flow: the slot resumes, no completed step runs again, one session", async () => {
        const d = await deploy();
        const dueAt = nextSlot();
        await call("POST", `/_fixture/evict?tenant=${tenant}&id=${d.id}&dueAt=${dueAt}&step=send initial events`);
        await fire(d.id, dueAt);
        const runs = await runsOf(d.id);
        assert.equal(runs.length, 1, JSON.stringify(runs));
        assert.equal(runs[0]!.error, null, JSON.stringify(runs[0]));
        const seen = await call<{ attempts: Record<string, number[]>; evictions: number }>("GET", `/_fixture/attempts?tenant=${tenant}&id=${d.id}&dueAt=${dueAt}`);
        assert.equal(seen.evictions, 1);
        assert.equal(seen.attempts["plan"]?.length, 1);
        assert.equal(seen.attempts["create session"]?.length, 1);
        assert.equal(seen.attempts["send initial events"]?.length, 2);
        assert.deepEqual(await sessionsOf(d.id), [runs[0]!.session_id]);
      });
    }
  });
}
