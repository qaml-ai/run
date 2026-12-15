/**
 * Claude Managed Agents deployments with the official SDK (`client.beta.deployments`, `client.beta.deploymentRuns`):
 * the object's shape, create and update rules, list filters, pause, unpause, archive, manual runs, the run filters,
 * sessions listed by `deployment_id`, and camelRun's delete. Scheduled slots: anthropic-deployment-workflow*.test.ts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { computeNextScheduleDue } from "../worker/src/schedules.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-deployments";
const VAULT_SECRET = "test-vault-secret-32-bytes-deployments!";

describe("Managed Agents deployments (SDK)", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let origin: string;
  let client: Anthropic;
  let tenantKey: string;
  let agentId: string;
  let envId: string;

  const raw = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}/anthropic${path}`, {
      method,
      headers: { "x-api-key": tenantKey, "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const refusal = async (p: Promise<unknown>): Promise<{ status: number; type: string; message: string }> => {
    try {
      await p;
    } catch (err) {
      const e = err as { status: number; error: { error: { type: string; message: string } } };
      return { status: e.status, type: e.error.error.type, message: e.error.error.message };
    }
    assert.fail("expected the request to be refused");
  };
  const base = () => ({
    name: "Weekly compliance scan",
    agent: agentId,
    environment_id: envId,
    initial_events: [{ type: "user.message" as const, content: [{ type: "text" as const, text: "Run the weekly compliance scan." }] }],
  });

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-deployments-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-anthropic-deployments-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
      workflows: [
        { name: "cma-deployments-sdk-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
        { name: "cma-deployments-sdk-slot", binding: "ANTHROPIC_DEPLOYMENT_WORKFLOW", class_name: "AnthropicDeploymentWorkflow" },
      ],
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    }));
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, logLevel: "none" } });
    origin = (await worker.url).origin;
    const res = await fetch(`${origin}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
      body: JSON.stringify({ name: "anthropic-deployments", initialCreditsUsd: 5 }),
    });
    tenantKey = ((await res.json()) as { apiKey: string }).apiKey;
    client = new Anthropic({ baseURL: `${origin}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    envId = (await client.beta.environments.create({ name: "deployments" })).id;
    agentId = (await client.beta.agents.create({ name: "scanner", model: "mock/echo", system: "Scan." })).id;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("create returns the vendor's deployment object, with the next five fire times", async () => {
    const before = Date.now();
    const d = await client.beta.deployments.create({
      ...base(),
      description: "Fridays at 8 PM New York time.",
      metadata: { team: "risk" },
      schedule: { type: "cron", expression: "0 20 * * 5", timezone: "America/New_York" },
      budget: { type: "limit", max_list_cost: { amount: "2000", currency: "USD" } },
    });
    assert.match(d.id, /^depl_01[A-Za-z0-9]{22}$/);
    assert.deepEqual(Object.keys(d).sort(), [
      "agent", "archived_at", "async_tools", "budget", "created_at", "description", "environment_id", "id", "initial_events", "metadata", "name",
      "paused_reason", "resources", "schedule", "status", "type", "updated_at", "vault_ids",
    ]);
    assert.equal(d.type, "deployment");
    assert.deepEqual(d.agent, { type: "agent", id: agentId, version: 1 });
    assert.equal(d.status, "active");
    assert.equal(d.paused_reason, null);
    assert.equal(d.archived_at, null);
    assert.deepEqual(Reflect.get(d, "async_tools"), { type: "disabled" });
    assert.deepEqual(d.resources, []);
    assert.deepEqual(d.vault_ids, []);
    assert.deepEqual(d.metadata, { team: "risk" });
    assert.deepEqual(d.budget, { type: "limit", max_list_cost: { amount: "2000", currency: "USD" } });
    assert.deepEqual(d.initial_events, base().initial_events);
    assert.equal(d.schedule!.last_run_at, null);
    let t = before;
    const expected: string[] = [];
    for (let i = 0; i < 5; i++) expected.push(new Date((t = computeNextScheduleDue(null, "0 20 * * 5", t, "America/New_York"))).toISOString());
    assert.deepEqual(d.schedule!.upcoming_runs_at, expected);
    assert.ok(expected.every((s) => new Date(s).getUTCDay() === 6 || new Date(s).getUTCDay() === 5), "Friday evening in New York");
    assert.deepEqual(await client.beta.deployments.retrieve(d.id), d);

    // A GitHub repository resource: kept for the runs, its write-only token never returned.
    const withRepo = await client.beta.deployments.create({
      ...base(),
      resources: [{ type: "github_repository", url: "https://github.com/octo/demo", authorization_token: "ghp_deploymenttesttoken000000000000000000", checkout: { type: "branch", name: "main" } }],
    } as never);
    assert.deepEqual(withRepo.resources, [{ type: "github_repository", url: "https://github.com/octo/demo", checkout: { type: "branch", name: "main" } }]);
    assert.ok(!JSON.stringify(await client.beta.deployments.retrieve(withRepo.id)).includes("ghp_"), "the token is never read back");
    const badRepo = await raw("POST", "/v1/deployments", { ...base(), resources: [{ type: "github_repository", url: "https://gitlab.com/x/y" }] });
    assert.equal(badRepo.status, 400);

    // Without a schedule or budget: manual-only, and no budget field.
    const manual = await client.beta.deployments.create(base());
    assert.equal(manual.schedule, null);
    assert.equal("budget" in manual, false);
  });

  it("async_tools applies to future deployment runs and survives pause, unpause and archive", async () => {
    const enabled = { type: "enabled" };
    const disabled = { type: "disabled" };
    const d = (await raw("POST", "/v1/deployments", { ...base(), async_tools: enabled })).body;
    assert.deepEqual(d.async_tools, enabled);
    const path = `/v1/deployments/${d.id}`;
    assert.deepEqual((await raw("POST", path, { name: "renamed" })).body.async_tools, enabled);
    assert.deepEqual((await raw("GET", "/v1/deployments")).body.data.find((x: { id: string }) => x.id === d.id).async_tools, enabled);
    for (const action of ["pause", "unpause"]) assert.deepEqual((await raw("POST", `${path}/${action}`)).body.async_tools, enabled);
    const first = await client.beta.deployments.run(d.id);
    assert.deepEqual((await raw("POST", path, { async_tools: disabled })).body.async_tools, disabled);
    const second = await client.beta.deployments.run(d.id);
    assert.deepEqual((await raw("GET", `/v1/sessions/${first.session_id}`)).body.async_tools, enabled);
    assert.deepEqual((await raw("GET", `/v1/sessions/${second.session_id}`)).body.async_tools, disabled);
    assert.deepEqual((await raw("POST", `${path}/archive`)).body.async_tools, disabled);
  });

  it("async_tools validates the whole patch and follows the session's custom tools", async () => {
    const enabled = { type: "enabled" };
    const disabled = { type: "disabled" };
    const spec = { agent: agentId, environment_id: envId };
    const s = (await raw("POST", "/v1/sessions", spec)).body;
    assert.deepEqual(s.async_tools, disabled);
    const path = `/v1/sessions/${s.id}`;
    const d = await client.beta.deployments.create(base());
    for (const async_tools of [null, "enabled", [], {}, { type: "auto" }, { type: "enabled", extra: true }]) {
      for (const [url, body] of [
        ["/v1/sessions", spec], ["/v1/deployments", base()], [path, { title: "bad" }], [`/v1/deployments/${d.id}`, { name: "bad" }],
      ] as const) {
        const r = await raw("POST", url, { ...body, async_tools });
        assert.equal(r.status, 400, url);
        assert.match(r.body.error.message, /async_tools/);
      }
    }
    assert.equal((await client.beta.sessions.retrieve(s.id)).title, null);
    assert.equal((await client.beta.deployments.retrieve(d.id)).name, base().name);
    const tool = { type: "custom", name: "scan", description: "Scan", input_schema: { type: "object" } };
    const nativeTools = async () => {
      const res = await fetch(`${origin}/v2/agents/${s.camelrun_agent_key}`, { headers: { authorization: `Bearer ${tenantKey}` } });
      return ((await res.json()) as { tools: Array<{ name: string; client: boolean; background?: boolean }> }).tools;
    };
    assert.deepEqual((await raw("POST", path, { agent: { tools: [tool] }, async_tools: enabled })).body.async_tools, enabled);
    assert.equal((await nativeTools())[0]!.background, true);
    assert.deepEqual((await raw("POST", path, { async_tools: disabled })).body.async_tools, disabled);
    const [kept] = await nativeTools();
    assert.equal(kept!.name, tool.name);
    assert.equal(kept!.client, true);
    assert.equal(kept!.background, undefined);
    assert.deepEqual((await raw("POST", path, { async_tools: enabled })).body.async_tools, enabled);
    assert.deepEqual((await raw("POST", path, { agent: { tools: [{ ...tool, name: "scan2" }] } })).body.async_tools, enabled);
    assert.equal((await nativeTools())[0]!.background, true);
    assert.deepEqual((await raw("GET", "/v1/sessions")).body.data.find((x: { id: string }) => x.id === s.id).async_tools, enabled);
    assert.deepEqual((await raw("POST", `${path}/archive`)).body.async_tools, enabled);
  });

  it("refuses what the vendor refuses", async () => {
    const cases: Array<[Record<string, unknown>, number, RegExp]> = [
      [{ ...base(), cadence: "weekly" }, 400, /unknown field "cadence"/],
      [{ ...base(), schedule: { type: "cron", expression: "@daily", timezone: "UTC" } }, 400, /^schedule\.expression/],
      [{ ...base(), schedule: { type: "cron", expression: "0 9 * * 1-5", timezone: "Mars/Olympus" } }, 400, /IANA timezone/],
      [{ ...base(), schedule: { type: "cron", expression: "0 9 * * 1-5" } }, 400, /schedule\.timezone is required/],
      [{ ...base(), initial_events: [] }, 400, /at least 1 event/],
      [{ ...base(), initial_events: [{ type: "system.message", content: [{ type: "text", text: "x" }] }] }, 400, /system\.message must immediately follow a user\.message/],
      [{ ...base(), initial_events: [{ type: "user.interrupt" }] }, 400, /not accepted in initial_events/],
      [{ ...base(), environment_id: "env_missing" }, 404, /Environment 'env_missing' not found/],
      [{ ...base(), agent: "agent_missing" }, 404, /Agent 'agent_missing' not found/],
      [{ ...base(), agent: { type: "agent", id: "x", version: 0 } }, 404, /Agent 'x' not found/],
      [{ ...base(), budget: { type: "limit", max_list_cost: { amount: "12.50", currency: "USD" } } }, 400, /budget/],
      [{ ...base(), name: "" }, 400, /name is required/],
    ];
    for (const [body, status, message] of cases) {
      const r = await raw("POST", "/v1/deployments", body);
      assert.equal(r.status, status, JSON.stringify({ body, r }));
      assert.match(r.body.error.message, message);
    }
    const archivedAgent = await client.beta.agents.create({ name: "gone", model: "mock/echo" });
    await client.beta.agents.archive(archivedAgent.id);
    const r = await refusal(client.beta.deployments.create({ ...base(), agent: archivedAgent.id }));
    assert.equal(r.status, 400);
    assert.match(r.message, /is archived/);
    const both = await refusal(client.beta.deployments.list({ status: "active", include_archived: true }));
    assert.equal(both.status, 400);
    assert.match(both.message, /cannot be combined/);
  });

  it("update: omit preserves, null clears, metadata patches, a bare agent id re-pins the latest version", async () => {
    const d = await client.beta.deployments.create({
      ...base(), metadata: { a: "1", b: "2" }, schedule: { type: "cron", expression: "0 9 * * 1-5", timezone: "UTC" },
      budget: { type: "limit", max_list_cost: { amount: "50", currency: "USD" } },
    });
    const v2 = await client.beta.agents.update(agentId, { version: 1, system: "Scan carefully." });
    assert.equal((await client.beta.deployments.retrieve(d.id)).agent.version, 1, "a deployment keeps its agent version");
    const u = await client.beta.deployments.update(d.id, { name: "Daily scan", metadata: { a: null, c: "3" } as never, budget: null, agent: agentId });
    assert.equal(u.name, "Daily scan");
    assert.deepEqual(u.metadata, { b: "2", c: "3" });
    assert.equal("budget" in u, false);
    assert.deepEqual(u.agent, { type: "agent", id: agentId, version: v2.version });
    assert.equal(u.schedule!.expression, "0 9 * * 1-5", "schedule omitted: preserved");
    assert.ok(Date.parse(u.updated_at) >= Date.parse(d.updated_at));
    const manual = await client.beta.deployments.update(d.id, { schedule: null, description: "" });
    assert.equal(manual.schedule, null);
    assert.equal(manual.description, null);
    const bad = await refusal(client.beta.deployments.update(d.id, { environment_id: "env_nope" }));
    assert.equal(bad.status, 404);
  });

  it("pause, unpause and archive; archived deployments cannot be modified or run", async () => {
    const d = await client.beta.deployments.create({ ...base(), schedule: { type: "cron", expression: "*/15 * * * *", timezone: "UTC" } });
    const paused = await client.beta.deployments.pause(d.id);
    assert.equal(paused.status, "paused");
    assert.deepEqual(paused.paused_reason, { type: "manual" });
    assert.equal(paused.schedule!.upcoming_runs_at!.length, 5, "a paused deployment shows what it would run");
    const listedPaused = (await client.beta.deployments.list({ status: "paused" })).data.map((x) => x.id);
    assert.ok(listedPaused.includes(d.id));
    assert.ok(!(await client.beta.deployments.list({ status: "active" })).data.some((x) => x.id === d.id));
    const resumed = await client.beta.deployments.unpause(d.id);
    assert.equal(resumed.status, "active");
    assert.equal(resumed.paused_reason, null);
    const archived = await client.beta.deployments.archive(d.id);
    assert.ok(archived.archived_at);
    assert.equal(archived.status, "active", "archived deployments report active with archived_at set");
    assert.deepEqual(archived.schedule!.upcoming_runs_at, []);
    for (const call of [() => client.beta.deployments.update(d.id, { name: "x" }), () => client.beta.deployments.pause(d.id), () => client.beta.deployments.run(d.id)]) {
      const r = await refusal(call());
      assert.equal(r.status, 400);
      assert.match(r.message, /Archived deployments cannot be/);
    }
    assert.ok(!(await client.beta.deployments.list()).data.some((x) => x.id === d.id), "archived are left out by default");
    assert.ok((await client.beta.deployments.list({ include_archived: true })).data.some((x) => x.id === d.id));
  });

  it("list filters: agent_id, created_at bounds, pages", async () => {
    const other = await client.beta.agents.create({ name: "other", model: "mock/echo" });
    const d1 = await client.beta.deployments.create({ ...base(), agent: other.id });
    await new Promise((r) => setTimeout(r, 20));
    const d2 = await client.beta.deployments.create({ ...base(), agent: other.id });
    assert.deepEqual((await client.beta.deployments.list({ agent_id: other.id })).data.map((x) => x.id), [d2.id, d1.id]);
    assert.deepEqual((await client.beta.deployments.list({ agent_id: other.id, "created_at[gte]": d2.created_at })).data.map((x) => x.id), [d2.id]);
    assert.deepEqual((await client.beta.deployments.list({ agent_id: other.id, "created_at[lte]": d1.created_at })).data.map((x) => x.id), [d1.id]);
    const p1 = await raw("GET", `/v1/deployments?agent_id=${other.id}&limit=1`);
    assert.deepEqual(p1.body.data.map((x: { id: string }) => x.id), [d2.id]);
    const p2 = await raw("GET", `/v1/deployments?agent_id=${other.id}&limit=1&page=${encodeURIComponent(p1.body.next_page)}`);
    assert.deepEqual(p2.body.data.map((x: { id: string }) => x.id), [d1.id]);
    const seen: string[] = [];
    for await (const x of client.beta.deployments.list({ agent_id: other.id, limit: 1 })) seen.push(x.id);
    assert.deepEqual(seen, [d2.id, d1.id], "the SDK pages through next_page");
  });

  it("a manual run creates a session now (also while paused), and deployment_runs filters", async () => {
    const d = await client.beta.deployments.create({ ...base(), schedule: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" } });
    await client.beta.deployments.pause(d.id);
    const run = await client.beta.deployments.run(d.id);
    assert.equal(run.type, "deployment_run");
    assert.match(run.id, /^drun_/);
    assert.equal(run.deployment_id, d.id);
    assert.deepEqual(run.trigger_context, { type: "manual" });
    assert.equal(run.error, null);
    assert.match(String(run.session_id), /^sesn_/);
    assert.deepEqual(Object.keys(run).sort(), ["agent", "created_at", "deployment_id", "error", "id", "session_id", "trigger_context", "type"]);
    const session = await client.beta.sessions.retrieve(run.session_id!);
    assert.equal((session as unknown as { deployment_id: string }).deployment_id, d.id);
    assert.deepEqual((await client.beta.sessions.list({ deployment_id: d.id } as never)).data.map((s) => s.id), [session.id]);
    assert.equal((await client.beta.deployments.retrieve(d.id)).schedule!.last_run_at, null, "manual runs do not set last_run_at");

    // A run that cannot start: a vendor error, no session, and (manual) no pause.
    const env2 = await client.beta.environments.create({ name: "to-archive" });
    const d2 = await client.beta.deployments.create({ ...base(), environment_id: env2.id });
    await client.beta.environments.archive(env2.id);
    const failed = await client.beta.deployments.run(d2.id);
    assert.equal(failed.session_id, null);
    assert.deepEqual(failed.error, { type: "environment_archived_error", message: `environment \`${env2.id}\` is archived` });
    assert.equal((await client.beta.deployments.retrieve(d2.id)).status, "active");

    const ids = async (q: Record<string, unknown>) => (await client.beta.deploymentRuns.list(q as never)).data.map((r) => r.id);
    assert.deepEqual(await ids({ deployment_id: d.id }), [run.id]);
    assert.deepEqual(await ids({ deployment_id: d2.id, has_error: true }), [failed.id]);
    assert.deepEqual(await ids({ deployment_id: d2.id, has_error: false }), []);
    assert.deepEqual(await ids({ deployment_id: d.id, trigger_type: "schedule" }), []);
    assert.deepEqual(await ids({ deployment_id: d.id, trigger_type: "manual" }), [run.id]);
    assert.deepEqual(await ids({ deployment_id: "depl_01doesnotexist" }), [], "an unknown deployment_id is an empty 200");
    const all = await ids({});
    assert.ok(all.includes(run.id) && all.includes(failed.id));
    assert.deepEqual(await ids({ "created_at[gt]": run.created_at, deployment_id: d.id }), []);
    assert.deepEqual(await ids({ "created_at[gte]": run.created_at, deployment_id: d.id }), [run.id]);
    assert.deepEqual(await client.beta.deploymentRuns.retrieve(run.id), run);
    assert.equal((await refusal(client.beta.deploymentRuns.retrieve("drun_01nope"))).status, 404);
    assert.equal((await raw("GET", "/v1/deployment_runs?page=not-a-cursor")).status, 400);
    assert.equal((await raw("GET", "/v1/deployment_runs?trigger_type=webhook")).status, 400);
  });

  it("delete (camelRun): the deployment, its runs and its key go", async () => {
    const d = await client.beta.deployments.create(base());
    const run = await client.beta.deployments.run(d.id);
    const del = await raw("DELETE", `/v1/deployments/${d.id}`);
    assert.equal(del.status, 200);
    assert.deepEqual(del.body, { id: d.id, type: "deployment_deleted" });
    assert.equal((await refusal(client.beta.deployments.retrieve(d.id))).status, 404);
    assert.equal((await refusal(client.beta.deploymentRuns.retrieve(run.id))).status, 404);
    const keys = await fetch(`${origin}/v2/keys`, { headers: { authorization: `Bearer ${tenantKey}` } });
    if (keys.ok) {
      const names = JSON.stringify(await keys.json());
      assert.ok(!names.includes(`anthropic-deployment:${d.id}`), "its key was deleted");
    }
  });
});
