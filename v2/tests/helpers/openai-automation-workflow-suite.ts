/**
 * OpenAI Agents `new_session` automations on the occurrence task (worker/src/compat/openai/automation-workflow.ts), on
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

  await t.test("version skew: a TenantDO on old code is refused retryably, then the occurrence runs once it updates", async () => {
    const runAt = Math.ceil(Date.now() / 1000) + 7200;
    const auto = await automation(runAt);
    const dueAt = runAt * 1000;
    await call("POST", `/_fixture/old-tenant?tenant=${tenant}&on=1`);
    await call("POST", `/_fixture/start?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`);
    await new Promise((r) => setTimeout(r, 2_500));
    const waiting = await call<{ state: string }>("GET", `/_fixture/status?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`);
    assert.notEqual(waiting.state, "complete");
    assert.notEqual(waiting.state, "errored");
    await call("POST", `/_fixture/old-tenant?tenant=${tenant}&on=0`);
    await until(() => call<{ state: string }>("GET", `/_fixture/status?tenant=${tenant}&id=${auto.id}&dueAt=${dueAt}`), (s) => s.state === "complete");
    const list = await invocations(auto.id);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.status, "completed", JSON.stringify(list[0]));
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
