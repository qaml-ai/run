import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const INPUT_TOKENS = 1_000;
const OUTPUT_TOKENS = 100;

function sseResponses(text: string): string {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  return (
    frame({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
    }) +
    frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text }) +
    frame({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] },
    }) +
    frame({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [],
        usage: { input_tokens: INPUT_TOKENS, output_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS },
      },
    })
  );
}

async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, what: string, ms = 12_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  do {
    last = await read();
    if (check(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`${what}: ${JSON.stringify(last)}`);
}

interface OutboxRow { model: string; refId: string; kind: string; attempts: number; nextAttemptAt: number; costUsd: number }
interface LedgerRow { refId: string; amountUsd: number }

test("AgentDO settlement outbox: charges are committed with the terminal state and retried until TenantDO acknowledges", { timeout: 90_000 }, async (t) => {
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    if (new URL(req.url ?? "/", "http://127.0.0.1").pathname === "/openai/v1/responses") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseResponses("settled answer"));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const mockUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-settlement-outbox-"));
  const config = join(dir, "wrangler.json");
  const adminKey = "fixture-settlement-admin";
  writeFileSync(config, JSON.stringify({
    name: "settlement-outbox-test",
    main: fileURLToPath(new URL("./fixtures/settlement-outbox-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
      ADMIN_SECRET: adminKey,
      VAULT_SECRET: "fixture-settlement-vault-32-bytes!!",
      DEFAULT_MODEL: "azure/gpt-6.2-sol",
      AZURE_OPENAI_SOL_ENDPOINT: mockUrl,
      AZURE_OPENAI_SOL_API_KEY: "fixture-azure-key",
    },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    workflows: [{ name: "settlement-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
  t.after(() => worker.dispose());
  const origin = "https://settlement.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const fixture = async <T>(path: string, init?: { method?: string; body?: string }): Promise<T> => {
    const res = await worker.fetch(`${origin}/_fixture/${path}`, { signal: AbortSignal.timeout(10_000), ...init });
    assert.ok(res.status < 300, `${path}: ${res.status} ${await res.clone().text()}`);
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  };

  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey, name: "settlement-owner", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
  t.after(() => camel.close());
  const agent = await camel.agents.upsert("settled-agent", { builtins: [] });
  assert.equal(agent.model, "camelrun/default");
  const tenant = owner.tenantId;
  const ledger = () => fixture<LedgerRow[]>(`tenant/${tenant}/ledger`);
  const outbox = () => fixture<OutboxRow[]>(`agent/${agent.id}/outbox`);
  const attempts = () => fixture<number>(`tenant/${tenant}/attempts`);

  await t.test("a TenantDO failure leaves the charge-owed row next to the completed run; the periodic job delivers it", async () => {
    await fixture(`tenant/${tenant}/fail?count=1`, { method: "POST" });
    const attemptsBefore = await attempts();
    const run = await agent.run("hello");
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(run.usage.inputTokens, INPUT_TOKENS);
    assert.ok(run.usage.costUsd > 0, "the priced model must produce a charge");
    assert.ok((run.usage.agentMs ?? 0) > 0, "agent time is metered on the run");
    const refId = `run:${run.id}`;

    // Terminal state and the owed charge are both durable; the first delivery failed and is scheduled again.
    const runs = await fixture<Array<{ id: string; status: string }>>(`agent/${agent.id}/runs`);
    assert.equal(runs.find((row) => row.id === run.id)?.status, "completed");
    const owed = (await outbox()).find((row) => row.refId === refId);
    assert.ok(owed, "charge-owed row must survive the failed delivery");
    assert.equal(owed.kind, "run");
    assert.equal(owed.model, "azure/gpt-6.2-sol");
    assert.equal(owed.costUsd, run.usage.costUsd);
    assert.equal(owed.attempts, 1);
    assert.ok(owed.nextAttemptAt > Date.now() - 1_000, "a retry must be scheduled");
    assert.equal((await attempts()) - attemptsBefore, 1, "exactly one RPC was made and it failed");
    assert.ok(!(await ledger()).some((row) => row.refId === refId), "nothing was charged yet");
    assert.equal((await camel.billing.get()).balanceUsd, 5);

    // The lifecycle alarm drains the row without any new request touching the agent.
    await eventually(outbox, (rows) => !rows.some((row) => row.refId === refId), "outbox row delivered by the periodic job");
    const charged = (await ledger()).filter((row) => row.refId === refId);
    assert.equal(charged.length, 1);
    assert.equal(Number((-charged[0]!.amountUsd).toFixed(8)), run.usage.costUsd);
    assert.equal((await attempts()) - attemptsBefore, 2);
    assert.equal(Number((5 - (await camel.billing.get()).balanceUsd).toFixed(8)), run.usage.costUsd);

    // A duplicate delivery of the same refId is acknowledged by TenantDO without a second ledger row.
    await fixture(`agent/${agent.id}/redeliver`, {
      method: "POST",
      body: JSON.stringify({ refId, tenantId: tenant, costUsd: run.usage.costUsd }),
    });
    assert.equal((await outbox()).length, 0, "the duplicate row was acknowledged and removed");
    assert.equal((await ledger()).filter((row) => row.refId === refId).length, 1, "no double charge");
    assert.equal(Number((5 - (await camel.billing.get()).balanceUsd).toFixed(8)), run.usage.costUsd);
  });

  await t.test("a run that ends on the failure path still settles", async () => {
    const before = (await camel.billing.get()).balanceUsd;
    const run = await agent.run("over budget", { spendLimitUsd: 0.0001, throwOnError: false });
    assert.equal(run.status, "failed");
    assert.equal(typeof run.error === "object" ? run.error?.code : run.error, "spend_limit_exceeded");
    assert.ok(run.usage.costUsd > 0);
    const refId = `run:${run.id}`;
    await eventually(outbox, (rows) => !rows.some((row) => row.refId === refId), "failed run settled");
    const charged = (await ledger()).filter((row) => row.refId === refId);
    assert.equal(charged.length, 1);
    assert.equal(Number((-charged[0]!.amountUsd).toFixed(8)), run.usage.costUsd);
    assert.equal(Number((before - (await camel.billing.get()).balanceUsd).toFixed(8)), run.usage.costUsd);
  });

  await t.test("the backoff caps at one hour, a stuck row keeps retrying, and the alarm is never earlier than the row", async () => {
    const schedule = await fixture<number[]>(`agent/${agent.id}/backoff`);
    assert.deepEqual(schedule.slice(0, 4), [1_000, 2_000, 4_000, 8_000]);
    assert.equal(schedule[11], 2_048_000);
    assert.equal(schedule[12], 3_600_000, "the twelfth failed attempt already waits the full hour");
    assert.ok(schedule.slice(12).every((ms) => ms === 3_600_000), "never more than an hour between attempts");
    assert.ok(Math.max(...schedule) === 3_600_000);

    // A row that has failed 11 times fails again (12th attempt: settlement_stuck) and is rescheduled an hour out.
    await fixture(`tenant/${tenant}/fail?count=1`, { method: "POST" });
    const refId = "run:fixture_stuck";
    const before = Date.now();
    await fixture(`agent/${agent.id}/seed-drain`, { method: "POST", body: JSON.stringify({ refId, tenantId: tenant, attempts: 11 }) });
    const row = (await outbox()).find((r) => r.refId === refId);
    assert.ok(row, "a stuck charge is never dropped");
    assert.equal(row.attempts, 12);
    assert.ok(row.nextAttemptAt >= before + 3_600_000 - 1_000 && row.nextAttemptAt <= Date.now() + 3_600_000, `hourly retry, got +${row.nextAttemptAt - before} ms`);
    assert.ok(!(await ledger()).some((r) => r.refId === refId));

    // Settlement rows alone never pull the periodic alarm earlier than the row's own retry time.
    const job = await fixture<number | null>(`agent/${agent.id}/periodic-job`);
    assert.ok(job !== null, "a periodic job is scheduled for the owed row");
    assert.ok(job >= row.nextAttemptAt, `periodic job at +${job - before} ms must not precede the row at +${row.nextAttemptAt - before} ms`);

    // When the hour is up (forced due here) the 13th attempt lands; the ledger has the charge exactly once.
    await fixture(`agent/${agent.id}/redeliver`, { method: "POST", body: JSON.stringify({ refId, tenantId: tenant, costUsd: 0.001 }) });
    assert.ok(!(await outbox()).some((r) => r.refId === refId));
    assert.equal((await ledger()).filter((r) => r.refId === refId).length, 1);
  });

  await t.test("a run made terminal outside the run loop (abort of a paused run) is still settled", async () => {
    const before = (await camel.billing.get()).balanceUsd;
    // A run parked in input_required with usage already spent, then cancelled by the application.
    await fixture(`agent/${agent.id}/seed-run`, { method: "POST", body: JSON.stringify({ id: "run_paused", status: "input_required", costUsd: 0.002, endedAt: null }) });
    const aborted = await worker.fetch(`${origin}/v2/agents/${agent.id}/abort`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner.apiKey}`, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(aborted.status, 200, await aborted.clone().text());
    const row = (await fixture<Array<{ id: string; status: string; settlementEnqueuedAt: number | null }>>(`agent/${agent.id}/runs`)).find((r) => r.id === "run_paused");
    assert.equal(row?.status, "cancelled");
    assert.ok(row?.settlementEnqueuedAt, "the cancelled run is stamped as accounted for");
    await eventually(ledger, (rows) => rows.some((r) => r.refId === "run:run_paused"), "cancelled paused run charged");
    assert.equal(Number((-(await ledger()).find((r) => r.refId === "run:run_paused")!.amountUsd).toFixed(8)), 0.002);
    assert.equal(Number((before - (await camel.billing.get()).balanceUsd).toFixed(8)), 0.002);
  });

  await t.test("terminal runs with no charge-owed row are reconciled: recent ones are billed once, old ones are declared done", async () => {
    const before = (await camel.billing.get()).balanceUsd;
    const now = Date.now();
    await fixture(`agent/${agent.id}/seed-run`, { method: "POST", body: JSON.stringify({ id: "run_recent_lost", status: "completed", costUsd: 0.003, endedAt: now - 3_600_000 }) });
    await fixture(`agent/${agent.id}/seed-run`, { method: "POST", body: JSON.stringify({ id: "run_failed_lost", status: "failed", costUsd: 0.004, endedAt: now - 60_000 }) });
    await fixture(`agent/${agent.id}/seed-run`, { method: "POST", body: JSON.stringify({ id: "run_old_lost", status: "completed", costUsd: 0.005, endedAt: now - 8 * 24 * 3_600_000 }) });
    await fixture(`agent/${agent.id}/seed-run`, { method: "POST", body: JSON.stringify({ id: "run_free", status: "completed", costUsd: 0, endedAt: now - 60_000 }) });
    // The deploy adds the stamp column: runs that ended before the window are declared reconciled; newer ones are
    // left for the periodic job. Previously settled runs lose their stamp here too and must NOT be charged again.
    await fixture(`agent/${agent.id}/migrate-stamp`, { method: "POST" });
    let runs = await fixture<Array<{ id: string; status: string; settlementEnqueuedAt: number | null }>>(`agent/${agent.id}/runs`);
    assert.ok(runs.find((r) => r.id === "run_old_lost")?.settlementEnqueuedAt, "a run older than the window is stamped by the migration");
    assert.equal(runs.find((r) => r.id === "run_recent_lost")?.settlementEnqueuedAt, null, "a recent run waits for the reconciler");

    const ledgerBefore = (await ledger()).length;
    await fixture(`agent/${agent.id}/periodic`, { method: "POST" });
    runs = await fixture(`agent/${agent.id}/runs`);
    assert.ok(runs.filter((r) => ["completed", "failed", "cancelled"].includes(r.status)).every((r) => r.settlementEnqueuedAt !== null), "every terminal run is stamped after one tick");
    await eventually(outbox, (rows) => rows.length === 0, "reconciled rows delivered");
    const rows = await ledger();
    assert.equal(Number((-rows.find((r) => r.refId === "run:run_recent_lost")!.amountUsd).toFixed(8)), 0.003);
    assert.equal(Number((-rows.find((r) => r.refId === "run:run_failed_lost")!.amountUsd).toFixed(8)), 0.004);
    assert.ok(!rows.some((r) => r.refId === "run:run_old_lost"), "a run outside the window is not re-sent");
    assert.ok(!rows.some((r) => r.refId === "run:run_free"), "a run with no usage owes nothing");
    assert.equal(rows.length, ledgerBefore + 2, "already-settled runs were re-sent and deduped by TenantDO: no new rows for them");
    assert.equal(Number((before - (await camel.billing.get()).balanceUsd).toFixed(8)), 0.007);
  });

  await t.test("repeated TenantDO failures back off and the row keeps the same refId until it lands", async () => {
    await fixture(`tenant/${tenant}/fail?count=2`, { method: "POST" });
    const run = await agent.run("retry twice");
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const refId = `run:${run.id}`;
    const first = (await outbox()).find((row) => row.refId === refId);
    assert.ok(first && first.attempts === 1);
    const second = await eventually(outbox, (rows) => (rows.find((row) => row.refId === refId)?.attempts ?? 0) >= 2, "second attempt scheduled");
    const row = second.find((r) => r.refId === refId)!;
    assert.ok(row.nextAttemptAt - Date.now() > 1_000, "backoff grows after the second failure");
    await eventually(outbox, (rows) => !rows.some((r) => r.refId === refId), "third attempt delivered", 20_000);
    assert.equal((await ledger()).filter((r) => r.refId === refId).length, 1);
  });

  await t.test("runPeriodicTasks isolates schedule startRun failures so due settlements still deliver and the alarm stays armed", async () => {
    const isoAgent = await camel.agents.upsert("periodic-iso-agent", { model: "azure/gpt-6.2-sol", builtins: [] });
    const before = (await camel.billing.get()).balanceUsd;
    const refId = "run:periodic_after_sched_fail";
    await fixture(`agent/${isoAgent.id}/seed-outbox`, {
      method: "POST",
      body: JSON.stringify({ refId, tenantId: tenant, costUsd: 0.006, nextAttemptAt: 0 }),
    });
    await fixture(`agent/${isoAgent.id}/seed-due-schedule`, {
      method: "POST",
      body: JSON.stringify({ id: "sch_boom", prompt: "explode", intervalSeconds: 300 }),
    });
    await fixture(`agent/${isoAgent.id}/fail-start-runs?count=1`, { method: "POST" });

    // Must not throw even though the scheduled startRun threw; settlement must land and periodic job stays armed.
    await fixture(`agent/${isoAgent.id}/periodic`, { method: "POST" });
    assert.equal((await fixture<OutboxRow[]>(`agent/${isoAgent.id}/outbox`)).length, 0, "due settlement was delivered despite schedule error");
    const rows = await ledger();
    assert.equal(rows.filter((r) => r.refId === refId).length, 1);
    assert.equal(Number((before - (await camel.billing.get()).balanceUsd).toFixed(8)), 0.006);
    const nextJob = await fixture<number | null>(`agent/${isoAgent.id}/periodic-job`);
    assert.ok(nextJob !== null && nextJob > Date.now(), "scheduleNextAlarm still armed the next periodic job");
  });

  const api = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await worker.fetch(`${origin}${path}`, {
      method,
      headers: { Authorization: `Bearer ${owner.apiKey}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  type Deletion = { status: string; agentId: string; deletionId: string; statusUrl: string; workflowState: string | null; error: { message: string } | null };
  const deletionOf = (agentId: string) => api<Deletion>("GET", `/v2/agents/${agentId}/deletion`);
  const waitDeleted = async (agentId: string, timeoutMs = 60_000) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const { body } = await deletionOf(agentId);
      if (body.status !== "deleting") return body;
      if (Date.now() > until) assert.fail(`deletion of ${agentId} did not finish: ${JSON.stringify(body)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  await t.test("DELETE answers 202 and the Workflow retries the settlement flush until TenantDO takes every charge", async () => {
    const delAgent = await camel.agents.upsert("destroy-settle-agent", { model: "azure/gpt-6.2-sol", builtins: [] });
    const before = (await camel.billing.get()).balanceUsd;
    // Seed a paused run with billable usage (aborted by the deletion) AND a future backed-off outbox row.
    await fixture(`agent/${delAgent.id}/seed-run`, {
      method: "POST",
      body: JSON.stringify({ id: "run_destroy_paused", status: "input_required", costUsd: 0.008, endedAt: null }),
    });
    await fixture(`agent/${delAgent.id}/seed-outbox`, {
      method: "POST",
      body: JSON.stringify({ refId: "run:destroy_backed_off", tenantId: tenant, costUsd: 0.009, nextAttemptAt: Date.now() + 3_600_000 }),
    });

    // TenantDO refuses settlements until told otherwise: the flush step fails and is retried, nothing is wiped.
    await fixture(`tenant/${tenant}/fail?count=1000000`, { method: "POST" });
    const accepted = await api<Deletion>("DELETE", `/v2/agents/${delAgent.id}`);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal(accepted.body.status, "deleting");
    assert.equal(accepted.body.deletionId, `delete-agent-${delAgent.id}`);
    assert.equal(accepted.body.statusUrl, `/v2/agents/${delAgent.id}/deletion`);

    // While it is deleting, new runs are refused explicitly.
    const refused = await api<{ error: { code: string } }>("POST", `/v2/agents/${delAgent.id}/runs`, { prompt: "hi", wait: false });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "agent_deleting");

    const attemptsBefore = await attempts();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.ok((await attempts()) - attemptsBefore >= 2, "the flush step is retried");
    assert.equal((await deletionOf(delAgent.id)).body.status, "deleting");
    assert.equal((await fixture<OutboxRow[]>(`agent/${delAgent.id}/outbox`)).length, 2, "unpaid settlements survive the failing flush");

    // A second DELETE joins the same instance (idempotent by instance id) instead of starting another.
    const again = await api<Deletion>("DELETE", `/v2/agents/${delAgent.id}`);
    assert.equal(again.status, 202, JSON.stringify(again.body));
    assert.equal(again.body.deletionId, accepted.body.deletionId);

    // TenantDO recovers: the next retry delivers both settlements (even the backed-off one) and the deletion finishes.
    await fixture(`tenant/${tenant}/fail?count=0`, { method: "POST" });
    const done = await waitDeleted(delAgent.id);
    assert.equal(done.status, "deleted", JSON.stringify(done));
    assert.equal(typeof (done as Deletion & { deletedAt: unknown }).deletedAt, "number");
    const rows = await ledger();
    assert.equal(rows.filter((r) => r.refId === "run:run_destroy_paused").length, 1);
    assert.equal(rows.filter((r) => r.refId === "run:destroy_backed_off").length, 1);
    assert.equal(Number((before - (await camel.billing.get()).balanceUsd).toFixed(8)), 0.017);
    assert.equal(await fixture<boolean>(`agent/${delAgent.id}/config-present`), false, "storage is wiped");
    await assert.rejects(camel.agents.get("destroy-settle-agent"), (err: unknown) => (err as { status?: number }).status === 404);

    // After the agent is gone, its status still answers by id, and a repeated DELETE is a 404 (no agent by that key).
    assert.equal((await deletionOf(delAgent.id)).body.status, "deleted");
    assert.equal((await api("DELETE", `/v2/agents/${delAgent.id}`)).status, 404);
  });

  await t.test("version skew: DELETE refuses an object on old code; the Workflow's steps refuse it until it updates", async () => {
    const skewAgent = await camel.agents.upsert("skew-agent", { model: "azure/gpt-6.2-sol", builtins: [] });
    await fixture(`agent/${skewAgent.id}/old-code?on=1`, { method: "POST" });
    const refused = await api<{ error: { code: string } }>("DELETE", `/v2/agents/${skewAgent.id}`);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "agent_update_pending");
    assert.equal(await fixture(`agent/${skewAgent.id}/deletion`), null, "a refused DELETE marks nothing");

    // A Workflow that reaches the old object anyway (started on new code) does nothing to it and keeps retrying.
    await fixture(`agent/${skewAgent.id}/start-deletion-directly`, { method: "POST", body: JSON.stringify({ tenantId: tenant }) });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const pending = (await deletionOf(skewAgent.id)).body;
    assert.equal(pending.status, "deleting", JSON.stringify(pending));
    assert.equal(await fixture<boolean>(`agent/${skewAgent.id}/config-present`), true, "nothing is wiped on old code");

    await fixture(`agent/${skewAgent.id}/old-code?on=0`, { method: "POST" });
    assert.equal((await waitDeleted(skewAgent.id)).status, "deleted");
    assert.equal(await fixture<boolean>(`agent/${skewAgent.id}/config-present`), false);
  });

  await t.test("the status of an agent that was never deleted, or another tenant's, is a 404", async () => {
    assert.equal((await deletionOf(agent.id)).status, 404);
    const other = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey, name: "settlement-other", initialCreditsUsd: 1 });
    const res = await worker.fetch(`${origin}/v2/agents/${agent.id}/deletion`, { headers: { Authorization: `Bearer ${other.apiKey}` } });
    assert.equal(res.status, 404);
  });

  await t.test("destroyAgent waits for in-flight triggerDream, rejects concurrent auxiliary work with 409, and flushes the dream charge before deleteAll", async () => {
    const dreamAgent = await camel.agents.upsert("destroy-dream-agent", { model: "azure/gpt-6.2-sol", builtins: [] });
    const before = (await camel.billing.get()).balanceUsd;
    const refId = `dream:${dreamAgent.id}:c_dream`;

    const result = await fixture<{
      deleted: boolean;
      deletedEarly: boolean;
      dreamRejectedStatus: number | null;
      dreamRejectedCode: string | null;
      compactRejectedStatus: number | null;
      compactRejectedCode: string | null;
    }>(`agent/${dreamAgent.id}/destroy-during-dream`, {
      method: "POST",
      body: JSON.stringify({ refId, tenantId: tenant, costUsd: 0.011 }),
    });

    assert.equal(result.deleted, true);
    assert.equal(result.deletedEarly, false, "destroyAgent must wait for in-flight triggerDream before flushing/deleting");
    assert.equal(result.dreamRejectedStatus, 409);
    assert.equal(result.dreamRejectedCode, "agent_deleting");
    assert.equal(result.compactRejectedStatus, 409);
    assert.equal(result.compactRejectedCode, "agent_deleting");

    const rows = await ledger();
    assert.equal(rows.filter((r) => r.refId === refId).length, 1, "dream settlement enqueued during destroy must be delivered to TenantDO");
    assert.equal(Number((before - (await camel.billing.get()).balanceUsd).toFixed(8)), 0.011);
  });
});
