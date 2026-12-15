/**
 * OpenAI Agents automations on the occurrence task (worker/src/compat/openai/automation-workflow.ts), on
 * both durable-task engines (Miniflare's Workflows, and the durable_object engine with no Workflows bound): exactly
 * once per occurrence by instance id, session creation retried through an outage, a TenantDO on old code refused
 * until it updates, and (durable_object) an eviction mid-flow that re-runs no completed step.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { durableTaskConfig, type DurableTaskEngine } from "./durable-task-engines.ts";

const ADMIN = "fixture-automation-admin";

export function automationWorkflowSuite(engine: DurableTaskEngine): void {
  test(`OpenAI automations: one durable task per occurrence (${engine})`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-automation-wf-"));
  const config = join(dir, "wrangler.json");
  const tasks = durableTaskConfig(engine, [
    { name: "automation-test-openai-automation", binding: "OPENAI_AUTOMATION_WORKFLOW", class_name: "OpenAIAutomationWorkflow" },
    { name: "automation-test-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
  ]);
  writeFileSync(config, JSON.stringify({
    name: `automation-workflow-test-${engine}`,
    main: fileURLToPath(new URL("../fixtures/openai-automation-workflow-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: ADMIN, VAULT_SECRET: "fixture-automation-vault-32-bytes!!", DEFAULT_MODEL: "mock/default", CAMELFS_URL: "http://127.0.0.1:9", ...tasks.vars },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, ...tasks.durableObjects] },
    ...(tasks.workflows.length ? { workflows: tasks.workflows } : {}),
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", ...tasks.sqliteClasses] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://automation.test";

  const call = async <T>(method: string, path: string, body?: unknown, key?: string): Promise<T> => {
    const res = await worker.fetch(`${origin}${path}`, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : { "x-admin-key": ADMIN }), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : null) as T;
  };
  const created = await call<{ apiKey: string; tenantId: string }>("POST", "/v2/tenants", { name: "automation-tenant", initialCreditsUsd: 5 });
  const key = created.apiKey;
  const tenant = created.tenantId;
  const agent = await call<{ id: string }>("POST", "/openai/v1/agents", { model: "mock/default", name: "scheduled", instructions: "Answer briefly." }, key);
  const automation = async (runAt: number) => call<{ id: string }>("POST", "/openai/v1/agents/automations", {
    name: "report", type: "once", run_at: runAt,
    target: { type: "new_session", agent_id: agent.id, environment: { type: "none" }, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Report, please." }] }] },
  }, key);
  type Inv = { id: string; status: string; session_id: string | null; error: unknown };
  const invocations = async (id: string) => (await call<{ data: Inv[] }>("GET", `/openai/v1/agents/automations/${id}/invocations`, undefined, key)).data;
  const until = async <T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 30_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await read();
      if (done(v)) return v;
      if (Date.now() > end) assert.fail(`timed out: ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  await t.test("a fire twice for one occurrence runs once; session creation is retried through a 503 outage", async () => {
    const runAt = Math.ceil(Date.now() / 1000) + 3600; // far enough that the real timer stays out of the way
    const auto = await automation(runAt);
    const dueAt = runAt * 1000;
    await call("POST", "/_fixture/fail-sessions?count=2");
    const before = await call<number>("GET", "/_fixture/session-attempts");
    const first = await call<{ next: number | null }>("POST", `/_fixture/fire?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`);
    const second = await call<{ next: number | null }>("POST", `/_fixture/fire?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`);
    assert.equal(first.next, null, "a one-time automation's timer is done once its occurrence started");
    assert.equal(second.next, null);
    const list = await until(() => invocations(auto.id), (l) => l.length > 0 && l.every((i) => i.status !== "queued"));
    assert.equal(list.length, 1, JSON.stringify(list));
    assert.equal(list[0]!.status, "completed", JSON.stringify(list[0]));
    assert.match(String(list[0]!.session_id), /^sess_/);
    assert.equal((await call<number>("GET", "/_fixture/session-attempts")) - before, 3, "two 503s retried, then one session");
    const status = await call<{ state: string }>("GET", `/_fixture/status?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`);
    assert.equal(status.state, "complete");
    assert.equal((await call<{ status: string }>("GET", `/openai/v1/agents/automations/${auto.id}`, undefined, key)).status, "completed");
  });

  await t.test("#1445: a lost task-start acknowledgement and a lost session response: one occurrence, one session, one run", async () => {
    type Sess = { id: string };
    const sessions = async () => (await call<{ data: Sess[] }>("GET", "/openai/v1/agents/sessions?limit=100", undefined, key)).data.map((x) => x.id);
    const sessionsBefore = new Set(await sessions());
    await call("POST", "/_fixture/lose-starts?count=1");
    await call("POST", "/_fixture/lose-sessions?count=1");
    // TenantDO's own alarm fires the occurrence; the handler starts its Workflow, but the acknowledgement is lost.
    const runAt = Math.ceil(Date.now() / 1000) + 2;
    const auto = await automation(runAt);
    const dueAt = runAt * 1000;
    await until(() => call<number>("GET", "/_fixture/lose-starts-left"), (n) => n === 0, 20_000);
    const first = await call<{ timer: number | null }>("GET", `/_fixture/timer?tenant=${tenant}&id=${auto.id}`);
    assert.equal(first.timer, dueAt, "a fire to be retried keeps the occurrence's due time");
    const second = await call<{ timer: number | null }>("POST", `/_fixture/fire-timer?tenant=${tenant}&id=${auto.id}`);
    assert.equal(second.timer, null, "the retried fire found the occurrence's task and finished the one-time timer");
    await until(() => call<{ state: string }>("GET", `/_fixture/status?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`), (s) => s.state === "complete");
    const list = await invocations(auto.id);
    assert.equal(list.length, 1, JSON.stringify(list));
    assert.equal(list[0]!.status, "completed", JSON.stringify(list[0]));
    const created = (await sessions()).filter((id) => !sessionsBefore.has(id));
    assert.deepEqual(created, [list[0]!.session_id], "the retried creation returned the session the lost response made");
    const turns = await call<{ data: unknown[] }>("GET", `/openai/v1/agents/sessions/${created[0]}/turns`, undefined, key);
    assert.equal(turns.data.length, 1, "one run");
    assert.equal((await call<{ status: string }>("GET", `/openai/v1/agents/automations/${auto.id}`, undefined, key)).status, "completed");
  });

  await t.test("#1445: a one-time automation with 170 KiB of input runs once; a permanent record failure is a visible failure", async () => {
    const big = "x".repeat(170 * 1024);
    const make = (runAt: number) => call<{ id: string }>("POST", "/openai/v1/agents/automations", {
      name: "big", type: "once", run_at: runAt,
      target: { type: "new_session", agent_id: agent.id, environment: { type: "none" }, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: big }] }] },
    }, key);
    const runAt = Math.ceil(Date.now() / 1000) + 18_000;
    const auto = await make(runAt);
    await call("POST", `/_fixture/fire?tenant=${tenant}&id=${auto.id}&dueAt=${runAt * 1000}`);
    const list = await until(() => invocations(auto.id), (l) => l.length > 0 && l.every((i) => i.status !== "queued"));
    assert.equal(list.length, 1, JSON.stringify(list.map((i) => ({ ...i, source: undefined }))));
    assert.equal(list[0]!.status, "completed", JSON.stringify({ ...list[0], source: undefined }));
    assert.equal((await call<{ status: string }>("GET", `/openai/v1/agents/automations/${auto.id}`, undefined, key)).status, "completed");

    const runAt2 = runAt + 60;
    const auto2 = await make(runAt2);
    await call("POST", `/_fixture/fail-invocation-records?tenant=${tenant}&on=1`);
    try {
      await call("POST", `/_fixture/fire?tenant=${tenant}&id=${auto2.id}&dueAt=${runAt2 * 1000}`);
      const failed = await until(() => invocations(auto2.id), (l) => l.length > 0, 60_000);
      assert.equal(failed.length, 1);
      assert.equal(failed[0]!.status, "failed");
      assert.equal((failed[0]!.error as { code: string }).code, "invocation_record_failed");
      assert.equal(failed[0]!.session_id, null, "nothing was delivered");
      await until(() => call<{ status: string }>("GET", `/openai/v1/agents/automations/${auto2.id}`, undefined, key), (a) => a.status === "completed");
    } finally {
      await call("POST", `/_fixture/fail-invocation-records?tenant=${tenant}&on=0`);
    }
  });

  await t.test("#1445: an existing_session occurrence keeps to the session's spend limit as it is when it fires", async () => {
    const session = await call<{ id: string }>("POST", "/openai/v1/agents/sessions", { agent_id: agent.id, environment: { type: "none" } }, key);
    const make = (runAt: number) => call<{ id: string }>("POST", "/openai/v1/agents/automations", {
      name: "nudge", type: "once", run_at: runAt, target: { type: "existing_session", session_id: session.id, instructions: "Status?" },
    }, key);
    const fire = async (id: string, runAt: number) => {
      await call("POST", `/_fixture/fire?tenant=${tenant}&id=${id}&dueAt=${runAt * 1000}`);
      return (await until(() => invocations(id), (l) => l.length > 0 && l.every((i) => i.status !== "queued")))[0]!;
    };
    const runStarts = () => call<Array<{ idempotencyKey: string | null; spendLimitUsd: number | null }>>("GET", "/_fixture/run-starts");

    // Scheduled with no cap; the cap is lowered to what the session already spent before the occurrence.
    const runAt = Math.ceil(Date.now() / 1000) + 21_600;
    const exhausted = await make(runAt);
    await call("POST", `/_fixture/spend?tenant=${tenant}&id=${session.id}&usd=0.4`);
    await call("POST", `/openai/v1/agents/sessions/${session.id}`, { spend_control: { limit: 0.4 } }, key);
    const before = (await runStarts()).length;
    const refused = await fire(exhausted.id, runAt);
    assert.equal(refused.status, "failed", JSON.stringify({ ...refused, source: undefined }));
    assert.equal((refused.error as { code: string }).code, "session_budget_exceeded");
    assert.equal(refused.session_id, session.id);
    assert.equal((await runStarts()).length, before, "an exhausted session starts no run");

    // A partly spent session: the run gets the rest of the cap.
    await call("POST", `/openai/v1/agents/sessions/${session.id}`, { spend_control: { limit: 1 } }, key);
    const runAt2 = runAt + 60;
    const partial = await make(runAt2);
    const admitted = await fire(partial.id, runAt2);
    assert.equal(admitted.status, "completed", JSON.stringify({ ...admitted, source: undefined }));
    const started = (await runStarts()).filter((r) => r.idempotencyKey === admitted.id);
    assert.equal(started.length, 1, JSON.stringify(started));
    assert.ok(Math.abs(started[0]!.spendLimitUsd! - 0.6) < 1e-9, `remaining budget, got ${started[0]!.spendLimitUsd}`);
    assert.equal((await call<{ status: string }>("GET", `/openai/v1/agents/automations/${partial.id}`, undefined, key)).status, "completed");
  });

  await t.test("an idle session expires for open streams, new requests and scheduled turns", async () => {
    const sessions = "/openai/v1/agents/sessions";
    const expires = { anchor: "last_active_at", minutes: 2 };
    const create = { agent_id: agent.id, environment: { type: "none" }, expires_after: expires };
    const { id } = await call<{ id: string }>("POST", sessions, create, key);
    const path = `${sessions}/${id}`;
    const runAt = Math.ceil(Date.now() / 1000) + 3600;
    const auto = await call<{ id: string }>("POST", "/openai/v1/agents/automations", {
      name: "reminder", type: "once", run_at: runAt, target: { type: "existing_session", session_id: id, instructions: "Status?" },
    }, key);
    await call("POST", `/_fixture/age-session?tenant=${tenant}&id=${id}`);
    const request = (route: string, body?: unknown) => worker.fetch(`${origin}${route}`, {
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    // Already idle for 65 seconds. Shorten the timeout while the stream is open.
    const events = await request(`${path}/events`);
    assert.equal(events.status, 200);
    await call("POST", path, { expires_after: { ...expires, minutes: 1 } }, key);
    const data = await events.text();
    assert.match(data, /event: agent\.session\.expired/);
    assert.match(data, /data: \[DONE\]\s*$/);
    const final = JSON.parse(data.split("data: ")[1]!.split("\n")[0]!);
    assert.equal(final.session.id, id);
    assert.equal(final.session.expires_after.minutes, 1);
    assert.equal(final.session.status, "idle");
    assert.equal((await request(path)).status, 404);
    await call("POST", `/v2/agents/oai_${id}/runs`, { prompt: "native activity", wait: true }, key);
    assert.equal((await request(path)).status, 404, "a native run cannot reopen an expired session");
    assert.equal((await request(path, { expires_after: null })).status, 404);
    assert.equal((await request(`${path}/events`, { events: [{ type: "agent.session.input.message", input: "hi" }] })).status, 404);
    const page = await call<{ data: { id: string }[] }>("GET", sessions, undefined, key);
    assert.ok(!page.data.some((s) => s.id === id));
    await call("POST", `/_fixture/fire?tenant=${tenant}&id=${auto.id}&dueAt=${runAt * 1000}`);
    const [inv] = await until(() => invocations(auto.id), (l) => l.length > 0 && l[0]!.status !== "queued");
    assert.equal(inv!.status, "failed");
    assert.equal((inv!.error as { code: string }).code, "session_not_found");

    // A recent turn is activity even if the facade document has an older timestamp.
    const active = await call<{ id: string }>("POST", sessions, { ...create, input: "hi", expires_after: { ...expires, minutes: 1 } }, key);
    await call("POST", `/_fixture/age-session?tenant=${tenant}&id=${active.id}`);
    const current = await until(() => call<{ status: string; last_active_at: number }>("GET", `${sessions}/${active.id}`, undefined, key), (s) => s.status === "idle");
    assert.ok(current.last_active_at > Date.now() / 1000 - 60);
  });

  if (engine === "durable_object") {
    await t.test("an eviction mid-flow: the occurrence resumes, the recorded invocation is not recorded again, one session", async () => {
      const runAt = Math.ceil(Date.now() / 1000) + 10_800;
      const auto = await automation(runAt);
      const dueAt = runAt * 1000;
      await call("POST", `/_fixture/evict?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}&step=create session and start run`);
      const before = await call<number>("GET", "/_fixture/session-attempts");
      await call("POST", `/_fixture/fire?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`);
      await until(() => call<{ state: string }>("GET", `/_fixture/status?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`), (s) => s.state === "complete");
      const list = await invocations(auto.id);
      assert.equal(list.length, 1, JSON.stringify(list));
      assert.equal(list[0]!.status, "completed", JSON.stringify(list[0]));
      const seen = await call<{ attempts: Record<string, number[]>; evictions: number }>("GET", `/_fixture/attempts?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`);
      assert.equal(seen.evictions, 1, "the object was aborted mid-flow");
      assert.equal(seen.attempts["record invocation"]?.length, 1, "a completed step is not re-run after the eviction");
      assert.equal(seen.attempts["create session and start run"]?.length, 2, "the interrupted attempt, then its retry");
      assert.equal(seen.attempts["record outcome"]?.length, 1);
      assert.equal((await call<number>("GET", "/_fixture/session-attempts")) - before, 1, "the aborted attempt created no session");
    });
  }
});
}
