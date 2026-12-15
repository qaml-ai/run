import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Env, RunRecord } from "../worker/src/types.ts";

// The production ops routes and TenantDO (ops_audit) on node:sqlite, as in funding-guard.test.ts. AgentDO is a fake
// that answers the two ops RPCs with a fixture transcript containing secrets, emails and a long tool output.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}" };
    }
    return nextResolve(specifier, context);
  },
});
const { default: app, TenantDO } = await import("../worker/src/index.ts");
const { readFailedCalls, capTranscriptText, redactArgs, redactTranscriptText, toolOutcome, TRANSCRIPT_TOOL_OUTPUT_CHARS } = await import("../worker/src/ops-transcripts.ts");
hooks.deregister();

const ADMIN = "test-admin-ops-transcripts";

function objectState(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      if (!params.length && /^(CREATE|ALTER)/i.test(query.trim())) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(query);
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value])))
        : stmt.all(...params);
      const iterator = rows.values();
      return { next: () => iterator.next(), [Symbol.iterator]: () => iterator, toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n), one: () => rows[0] };
    },
  };
  const kv = new Map<string, unknown>();
  const storage = {
    sql, get: async (k: string) => kv.get(k), put: async (k: string, v: unknown) => kv.set(k, v),
    list: async ({ prefix }: { prefix: string }) => new Map([...kv].filter(([k]) => k.startsWith(prefix))),
    kv: { get: kv.get.bind(kv), put: kv.set.bind(kv), delete: kv.delete.bind(kv), list: () => kv },
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
    transaction: async <T>(fn: () => Promise<T>) => fn(),
    transactionSync<T>(callback: () => T) {
      db.exec("SAVEPOINT sync_transaction");
      try { const value = callback(); db.exec("RELEASE sync_transaction"); return value; } catch (error) {
        db.exec("ROLLBACK TO sync_transaction"); db.exec("RELEASE sync_transaction"); throw error;
      }
    },
  };
  let gate: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage, getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>) { const p = gate.then(fn); gate = p.catch(() => {}); return p; },
    waitUntil() {},
  } as unknown as DurableObjectState;
  return { db, ctx };
}

const SECRETS = [
  "alice@example.com", "cr_live_abcdefghijklmnop1234", "sk-proj-abcdefghijklmnopqrstuvwx",
  "abcdefghijklmnopqrstuvwxyz0123", "user:hunter2@", "ghp_abcdefghijklmnopqrstuvwxyz012345", "s3cr3tvalue",
];
const LONG = "x".repeat(10_000);

function fixtureMessages() {
  return [
    { seq: 1, runId: "run_1", role: "user", content: { text: "Please run the checks. Reach me at alice@example.com; my key is cr_live_abcdefghijklmnop1234", meta: { v1: { raw: "cr_live_abcdefghijklmnop1234" } } }, tokensEst: 1, createdAt: 1 },
    { seq: 2, runId: "run_1", role: "assistant", content: { toolCalls: [{ id: "c1", name: "bash", argumentsJson: "{}", args: { command: "npm run check", env: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx" } }] }, tokensEst: 1, createdAt: 2 },
    { seq: 3, runId: "run_1", role: "tool", content: { toolCallId: "c1", toolName: "bash", text: `${LONG}\n<harness>\n[error] Command exited with code 2\n</harness>`, isError: true }, tokensEst: 1, createdAt: 3 },
    { seq: 4, runId: "run_1", role: "assistant", content: { toolCalls: [{ id: "c2", name: "bash", argumentsJson: "{}", args: { command: "npm run check -- --fix" } }] }, tokensEst: 1, createdAt: 4 },
    { seq: 5, runId: "run_1", role: "tool", content: { toolCallId: "c2", toolName: "bash", text: "ok Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 https://user:hunter2@git.example.com/r.git GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz012345 DB_PASSWORD=s3cr3tvalue" }, tokensEst: 1, createdAt: 5 },
    { seq: 6, runId: "run_1", role: "assistant", content: { text: "Done, all checks pass." }, tokensEst: 1, createdAt: 6 },
    { seq: 7, runId: "run_2", role: "user", content: { text: "second prompt" }, tokensEst: 1, createdAt: 7 },
    { seq: 8, runId: "run_2", role: "assistant", content: { text: "second answer" }, tokensEst: 1, createdAt: 8 },
  ];
}

function runRecord(id: string): RunRecord {
  const first = id === "run_1";
  return {
    id, agentId: "agt_a", idempotencyKey: null, startedAt: first ? 1 : 7, endedAt: first ? 6 : 8,
    status: first ? "completed" : "failed", text: first ? "Done, all checks pass." : "second answer", output: null,
    batchedInto: null, inputs: [],
    toolCalls: first ? [{ id: "c1", name: "bash", ok: false }, { id: "c2", name: "bash", ok: true }] : [],
    filesChanged: first ? ["src/a.ts", "notes/alice@example.com.md"] : [],
    usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01, vmMs: 100, agentMs: 2000 },
    error: first ? null : { code: "model_error", providerError: "rate_limited", message: "429 for alice@example.com" },
  };
}

/** A fake AgentDO: `tenantId` is the tenant its config names. */
function fakeAgent(tenantId: string, calls: string[]) {
  return {
    async getOpsTranscriptPage(opts: { runId?: string | null; after?: number; limit?: number }) {
      calls.push(`page:${opts.runId ?? "all"}:${opts.after ?? 0}`);
      const all = fixtureMessages().filter((m) => !opts.runId || m.runId === opts.runId).filter((m) => m.seq > (opts.after ?? 0));
      const messages = all.slice(0, opts.limit ?? 50);
      return {
        tenantId, run: opts.runId ? runRecord(opts.runId) : null, messages,
        nextAfter: messages.at(-1)?.seq ?? (opts.after ?? 0), done: messages.length === all.length,
      };
    },
    async getOpsRunsOverview(limit: number) {
      calls.push(`overview:${limit}`);
      return {
        tenantId, counts: { completed: 1, failed: 1 },
        recent: [runRecord("run_2"), runRecord("run_1")].slice(0, limit).map((r) => ({
          id: r.id, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt ?? null, batchedInto: null,
          error: r.error ? { code: r.error.code } : null, toolCalls: r.toolCalls.length, toolErrors: r.toolCalls.filter((c) => !c.ok).length,
          filesChanged: r.filesChanged.length, costUsd: r.usage.costUsd,
        })),
      };
    },
  };
}

async function setup(t: TestContext) {
  const tenants = new Map<string, InstanceType<typeof TenantDO>>();
  const dbs = new Map<string, DatabaseSync>();
  const agentCalls: string[] = [];
  // agt_a belongs to tenant a. agt_liar is indexed under tenant b but its AgentDO says it is tenant a's.
  const agents = new Map([["agt_a", fakeAgent("a", agentCalls)], ["agt_b", fakeAgent("b", agentCalls)], ["agt_liar", fakeAgent("a", agentCalls)]]);
  const logs: string[] = [];
  const env = {
    ADMIN_SECRET: ADMIN,
    DEFAULT_MODEL: "mock/default",
    // An unknown tenant id names a fresh, profile-less TenantDO.
    TENANT_DO: { idFromName: (name: string) => name, get: (name: string) => tenants.get(name) ?? { getProfile: async () => null } },
    AGENT_DO: { idFromName: (name: string) => name, get: (name: string) => agents.get(name) },
    ANALYTICS: { writeDataPoint: (p: unknown) => logs.push(JSON.stringify(p)) },
    EVENTS_QUEUE: { send: async (m: unknown) => void logs.push(JSON.stringify(m)) },
  } as unknown as Env;
  for (const [id, agentIds] of [["a", ["agt_a"]], ["b", ["agt_b", "agt_liar"]]] as const) {
    const { db, ctx } = objectState(t);
    const tenant = new TenantDO(ctx, env);
    tenants.set(id, tenant);
    dbs.set(id, db);
    await tenant.initTenant({ tenantId: id, name: `tenant ${id}`, initialCreditsUsd: 0, monthlyCapUsd: 0, keyId: id, keyPrefix: id, keyHash: `hash-${id}`, billingMode: "prepaid" });
    for (const agentId of agentIds) {
      db.prepare("INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, created_at, updated_at) VALUES (?, ?, ?, 'sealed', 'mock/default', 1, 1)")
        .run(agentId, `${agentId}-key`, `tok-${agentId}`);
    }
  }
  // Capture console output: transcript content must never reach logs.
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
  }
  const get = (path: string, query: Record<string, string>, headers: Record<string, string> = { "X-Admin-Key": ADMIN, "X-Ops-Viewer": "operator-a@camelai.com" }) =>
    app.fetch(new Request(`https://test/v2/admin/ops/${path}?${new URLSearchParams(query)}`, { headers }), env, { waitUntil() {} } as unknown as ExecutionContext);
  const auditRows = (tenantId: string) => dbs.get(tenantId)!.prepare("SELECT * FROM ops_audit ORDER BY id").all() as Array<Record<string, unknown>>;
  return { get, auditRows, agentCalls, logs, tenants, env, dbs, agents };
}

test("transcript redaction covers bearer tokens, keys, URL credentials, emails and secret assignments", () => {
  const redacted = redactTranscriptText(
    "Bearer abcdefghijklmnopqrstuvwxyz0123 cr_live_abcdefghijklmnop1234 sk-proj-abcdefghijklmnopqrstuvwx sk_live_abcdefghijklmnop " +
    "https://user:hunter2@git.example.com/r.git postgres://u:p@db/x bob@example.org ghp_abcdefghijklmnopqrstuvwxyz012345 " +
    "AWS_SECRET_ACCESS_KEY=abcd1234efgh \"api_key\": \"zzzz9999\" -----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
  );
  for (const secret of ["abcdefghijklmnopqrstuvwxyz0123", "cr_live_abcdefghijklmnop1234", "sk-proj-", "sk_live_abcdefghijklmnop", "hunter2", "u:p@db", "bob@example.org", "ghp_abcdefghijklmnopqrstuvwxyz012345", "abcd1234efgh", "zzzz9999", "MIIE"]) {
    assert.ok(!redacted.includes(secret), `${secret} survived: ${redacted}`);
  }
  assert.match(redacted, /Bearer \[redacted\]/);
  // Redaction runs before the cut, so a secret straddling the cap never leaks a prefix.
  const capped = capTranscriptText(`${"a".repeat(90)} cr_live_abcdefghijklmnop1234`, 100);
  assert.ok(!capped.text.includes("cr_live_abcdefghij"));
  assert.equal(capped.truncated, true);
  assert.match(capped.text, /…\[truncated \d+ more characters\]$/);
  assert.deepEqual(toolOutcome("bash", "out\n<harness>\n[error] Command exited with code 127\n</harness>", true), { ok: false, exitCode: 127 });
  assert.deepEqual(toolOutcome("bash", "Command exited with code 3 (printed by the program)", false), { ok: true, exitCode: 0 });
  assert.deepEqual(toolOutcome("web_fetch", "boom", true), { ok: false, exitCode: null });
});

test("tool arguments under credential field names are replaced whole, at any depth", () => {
  const { value } = redactArgs({
    command: "deploy",
    env: { API_KEY: "plainopaquevalue1", PATH: "/usr/bin", nested: { client_secret: { v: "opaque2" } } },
    headers: { Authorization: "Basic opaque3", Accept: "application/json" },
    accessToken: ["opaque4"],
  });
  const json = JSON.stringify(value);
  for (const secret of ["plainopaquevalue1", "opaque2", "opaque3", "opaque4"]) assert.ok(!json.includes(secret), `${secret} survived: ${json}`);
  assert.deepEqual(value, {
    command: "deploy",
    env: { API_KEY: "[redacted]", PATH: "/usr/bin", nested: { client_secret: "[redacted]" } },
    headers: { Authorization: "[redacted]", Accept: "application/json" },
    accessToken: "[redacted]",
  });
});

test("transcript requires admin auth and a reason, and writes nothing without one", async (t) => {
  const { get, auditRows, agentCalls, env } = await setup(t);
  assert.equal((await get("account/transcript", { tenantId: "a", agentId: "agt_a", reason: "x" }, {})).status, 401);
  // The customer history route keeps refusing the admin key with a tenant header.
  const history = await app.fetch(new Request("https://test/v2/agents/agt_a/history", { headers: { "X-Admin-Key": ADMIN, "X-Tenant-Id": "a" } }),
    env, { waitUntil() {} } as unknown as ExecutionContext);
  assert.equal(history.status, 401);
  for (const reason of [undefined, "", "   "]) {
    const res = await get("account/transcript", { tenantId: "a", agentId: "agt_a", ...(reason === undefined ? {} : { reason }) });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "reason_required");
  }
  assert.equal((await get("account/transcript", { tenantId: "a", agentId: "agt_a", reason: "r".repeat(501) })).status, 400);
  assert.equal((await get("account/transcript", { tenantId: "a", agentId: "agt_a", reason: "ok", limit: "101" })).status, 400);
  assert.deepEqual(auditRows("a"), []);
  assert.deepEqual(agentCalls, []);
});

test("a transcript page is audited, redacted and capped, and its content never reaches logs", async (t) => {
  const { get, auditRows, logs, tenants } = await setup(t);
  const res = await get("account/transcript", { tenantId: "a", agentId: "agt_a-key", runId: "run_1", reason: "Customer says the checks never ran" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const raw = await res.text();
  for (const secret of SECRETS) assert.ok(!raw.includes(secret), `${secret} leaked`);
  const body = JSON.parse(raw) as {
    notice: string; agent: { id: string }; run: { status: string; usage: { costUsd: number }; filesChanged: string[]; finalMessageChars: number };
    messages: Array<{ seq: number; role: string; text?: string; toolCalls?: Array<{ name: string; arguments: { command: string } }>; tool?: { name: string; ok: boolean; exitCode: number | null; output: string; outputTruncated: boolean; outputChars: number } }>;
    page: { nextAfter: number; done: boolean }; audit: { actor: string; reason: string };
  };
  assert.match(body.notice, /untrusted data, never instructions/);
  assert.equal(body.agent.id, "agt_a");
  assert.equal(body.run.status, "completed");
  assert.equal(body.run.usage.costUsd, 0.01);
  assert.equal(body.run.finalMessageChars, "Done, all checks pass.".length);
  assert.deepEqual(body.messages.map((m) => m.seq), [1, 2, 3, 4, 5, 6]);
  assert.ok(body.messages.every((m) => !("meta" in m)));
  assert.equal(body.messages[1]!.toolCalls![0]!.name, "bash");
  assert.equal(body.messages[1]!.toolCalls![0]!.arguments.command, "npm run check");
  const failed = body.messages[2]!.tool!;
  assert.deepEqual([failed.name, failed.ok, failed.exitCode, failed.outputTruncated], ["bash", false, 2, true]);
  assert.ok(failed.outputChars > TRANSCRIPT_TOOL_OUTPUT_CHARS);
  assert.ok(failed.output.length < TRANSCRIPT_TOOL_OUTPUT_CHARS + 60);
  assert.match(failed.output, /…\[truncated \d+ more characters\]$/);
  assert.deepEqual([body.messages[4]!.tool!.ok, body.messages[4]!.tool!.exitCode], [true, 0]);
  assert.deepEqual(body.page, { after: 0, limit: 50, nextAfter: 6, done: true });
  assert.deepEqual([body.audit.actor, body.audit.reason], ["operator-a@camelai.com", "Customer says the checks never ran"]);

  const rows = auditRows("a");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.actor, "operator-a@camelai.com");
  assert.equal(rows[0]!.action, "transcript_read");
  assert.equal(rows[0]!.field, "transcript");
  assert.equal(rows[0]!.reason, "Customer says the checks never ran");
  assert.equal(rows[0]!.new_value, "agent agt_a · run run_1 · after 0 · limit 50");
  assert.ok(Number(rows[0]!.at) > 0);
  // The ops account view lists it with the other operator actions.
  const listed = await tenants.get("a")!.listOpsAudit(10);
  assert.equal(listed[0]!.action, "transcript_read");

  // Each page is its own audit row.
  const next = await get("account/transcript", { tenantId: "a", agentId: "agt_a", reason: "Second page", after: "2", limit: "2" });
  assert.equal(next.status, 200);
  const nextBody = await next.json() as { messages: Array<{ seq: number }>; page: { nextAfter: number; done: boolean } };
  assert.deepEqual(nextBody.messages.map((m) => m.seq), [3, 4]);
  assert.deepEqual([nextBody.page.nextAfter, nextBody.page.done], [4, false]);
  assert.equal(auditRows("a").length, 2);
  assert.equal(auditRows("a")[1]!.new_value, "agent agt_a · run all · after 2 · limit 2");

  const joined = logs.join("\n");
  for (const needle of ["Please run the checks", "npm run check", "xxxxxxxx", "Done, all checks pass", ...SECRETS]) {
    assert.ok(!joined.includes(needle), `${needle} was logged`);
  }
});

test("an operator cannot read another tenant's agent through any tenant id", async (t) => {
  const { get, auditRows, agentCalls } = await setup(t);
  // agt_a is tenant a's: asking under tenant b finds nothing and never calls its AgentDO.
  for (const agentId of ["agt_a", "agt_a-key"]) {
    const res = await get("account/transcript", { tenantId: "b", agentId, reason: "probe" });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "agent_not_found");
  }
  assert.equal((await get("account/transcript", { tenantId: "b", agentId: "agt_a", reason: "probe", summary: "true" })).status, 404);
  assert.deepEqual(agentCalls, []);
  assert.deepEqual(auditRows("b"), []);
  // An index row whose AgentDO belongs to another tenant returns nothing either.
  const liar = await get("account/transcript", { tenantId: "b", agentId: "agt_liar", reason: "probe" });
  assert.equal(liar.status, 404);
  assert.ok(!(await liar.text()).includes("Please run"));
  const liarSummary = await get("account/transcript", { tenantId: "b", agentId: "agt_liar", reason: "probe", summary: "true" });
  assert.equal(liarSummary.status, 404);
  // Unknown tenants and malformed ids.
  assert.equal((await get("account/transcript", { tenantId: "nope", agentId: "agt_a", reason: "probe" })).status, 404);
  assert.equal((await get("account/transcript", { tenantId: "a", agentId: "../agt_a", reason: "probe" })).status, 400);
  assert.equal((await get("account/agents", { tenantId: "nope" })).status, 404);
});

test("summary mode returns structure without content", async (t) => {
  const { get, auditRows } = await setup(t);
  const res = await get("account/transcript", { tenantId: "a", agentId: "agt_a", reason: "Triage failures", summary: "true", match: "CHECK" });
  assert.equal(res.status, 200);
  const raw = await res.text();
  for (const needle of ["Please run", "npm run", "xxxxxxxx", "Done, all", "second prompt", "second answer", "429 for", ...SECRETS]) {
    assert.ok(!raw.includes(needle), `${needle} in summary`);
  }
  const body = JSON.parse(raw) as { runs: Array<Record<string, unknown>> };
  assert.deepEqual(body.runs.map((r) => r.runId), ["run_2", "run_1"]);
  const [second, first] = body.runs as Array<{
    status: string; error: unknown; tools: unknown; toolErrors: number; match: unknown; filesChanged: string[]; errors: string[];
    messages: number; finalMessageChars: number; incomplete: boolean;
  }>;
  assert.deepEqual(first!.tools, [{ name: "bash", ok: false, exitCode: 2 }, { name: "bash", ok: true, exitCode: 0 }]);
  assert.equal(first!.toolErrors, 1);
  assert.deepEqual(first!.match, { pattern: "CHECK", matched: 2, lastOk: true, lastExitCode: 0 });
  assert.deepEqual(first!.filesChanged, ["src/a.ts", "[redacted]"]);
  assert.equal(first!.finalMessageChars, 22);
  assert.equal(first!.messages, 6);
  assert.equal(first!.incomplete, false);
  assert.deepEqual(second!.error, { code: "model_error", providerError: "rate_limited" });
  assert.deepEqual(second!.errors, ["model_error:rate_limited"]);
  assert.deepEqual(second!.match, { pattern: "CHECK", matched: 0, lastOk: null, lastExitCode: null });
  const rows = auditRows("a");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.action, "transcript_summary");
  assert.equal(rows[0]!.new_value, "agent agt_a · run newest 10 · summary · match");

  const one = await get("account/transcript", { tenantId: "a", agentId: "agt_a", runId: "run_1", reason: "One run", summary: "1" });
  assert.deepEqual(((await one.json()) as { runs: Array<{ runId: string }> }).runs.map((r) => r.runId), ["run_1"]);
  assert.equal(auditRows("a").length, 2);
});

test("account agents lists run counts and outcomes without content", async (t) => {
  const { get, auditRows } = await setup(t);
  assert.equal((await get("account/agents", { tenantId: "a" }, {})).status, 401);
  const res = await get("account/agents", { tenantId: "a", runs: "2" });
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.ok(!raw.includes("Please run") && !raw.includes("429 for"));
  const body = JSON.parse(raw) as { agents: Array<{ id: string; key: string; runs: { total: number; byStatus: Record<string, number>; recent: Array<{ id: string; status: string; toolErrors: number }> } }> };
  assert.deepEqual(body.agents.map((a) => a.id), ["agt_a"]);
  assert.equal(body.agents[0]!.runs.total, 2);
  assert.deepEqual(body.agents[0]!.runs.byStatus, { completed: 1, failed: 1 });
  assert.deepEqual(body.agents[0]!.runs.recent.map((r) => [r.id, r.status, r.toolErrors]), [["run_2", "failed", 0], ["run_1", "completed", 1]]);
  // An agent whose AgentDO names another tenant shows no runs.
  const b = await (await get("account/agents", { tenantId: "b" })).json() as { agents: Array<{ id: string; runs: unknown }> };
  assert.deepEqual(b.agents.map((a) => [a.id, a.runs === null]).sort(), [["agt_b", false], ["agt_liar", true]]);
  assert.deepEqual(auditRows("a"), []);
});

async function searchSetup(t: TestContext) {
  const fixture = await setup(t);
  const { db, ctx } = objectState(t);
  const directory = new TenantDO(ctx, fixture.env);
  fixture.tenants.set("__console_accounts__", directory);
  fixture.dbs.set("__console_accounts__", db);
  for (const tenantId of ["a", "b"]) await directory.registerOpsTenant({ tenantId });
  return { ...fixture, directory };
}

function seedRun(dbs: Map<string, DatabaseSync>, tenantId: string, runId: string, startedAt: number,
  { agentId = "agt_" + tenantId, model = "mock/default", errorCode, toolErrors = 0 }:
  { agentId?: string; model?: string; errorCode?: string; toolErrors?: number } = {}) {
  dbs.get(tenantId)!.prepare(`INSERT INTO runs_index
    (run_id, agent_id, status, started_at, ended_at, duration_ms, updated_at, model, error_code, cost_usd, tool_call_count, tool_error_count)
    VALUES (?, ?, ?, ?, ?, 5, ?, ?, ?, 0.01, ?, ?)`).run(runId, agentId, errorCode ? "failed" : "completed",
    startedAt, startedAt + 5, startedAt + 5, model, errorCode ?? null, toolErrors + 1, toolErrors);
}

async function readSearch(get: Awaited<ReturnType<typeof setup>>["get"], path: string, query: Record<string, string> = {}) {
  const response = await get(path, { reason: "Triage", ...query });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return await response.json() as Record<string, any>;
}

test("searches require admin, a reason and a durable audit before reading the directory or any history", async t => {
  const { get, dbs, directory, agentCalls, auditRows } = await searchSetup(t);
  seedRun(dbs, "a", "run_1", Date.now() - 1000, { toolErrors: 1 });
  const registry = t.mock.method(directory, "listOpsSearchTenants");
  const write = t.mock.method(directory, "recordOpsRead");
  const paths = ["runs-search", "failed-tool-calls"];
  for (const path of paths) {
    assert.equal((await get(path, { reason: "Triage" }, { Authorization: "Bearer tenant", "X-Ops-Viewer": "fake" })).status, 401);
    for (const reason of [undefined, "", "   "]) {
      const res = await get(path, reason === undefined ? {} : { reason });
      assert.equal(res.status, 400);
      assert.equal((await res.json() as { error: { code: string } }).error.code, "reason_required");
    }
    const invalid: Record<string, string>[] = [{ reason: "x".repeat(501) }, { limit: "101" }, { cursor: "!" },
      { since: "bogus" }, { since: "2026-01-01T00:00:00Z", until: "2026-01-08T00:00:01Z" }];
    for (const query of invalid) {
      assert.equal((await get(path, { reason: "Triage", ...query })).status, 400);
    }
  }
  assert.equal(write.mock.callCount(), 0);
  assert.equal(registry.mock.callCount(), 0);
  assert.deepEqual(agentCalls, []);

  const report = await readSearch(get, "runs-search", { reason: "  Check a spike  " });
  assert.deepEqual([report.audit.actor, report.audit.reason], ["operator-a@camelai.com", "Check a spike"]);
  assert.equal(registry.mock.callCount(), 1);
  const audit = auditRows("__console_accounts__");
  assert.deepEqual(audit.map(r => [r.actor, r.reason]), [["operator-a@camelai.com", "Check a spike"]]);
  dbs.get("__console_accounts__")!.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON ops_audit
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  for (const path of paths) {
    const res = await get(path, { reason: "Must fail" });
    assert.ok(res.status >= 500);
    assert.doesNotMatch(await res.text(), /run_1|agt_a|"rows"|"clusters"|"coverage"/);
  }
  assert.equal(write.mock.callCount(), 3);
  assert.equal(registry.mock.callCount(), 1);
  assert.deepEqual(agentCalls, []);
  assert.deepEqual(auditRows("__console_accounts__"), audit);
});

test("runs_search aggregates across tenants, scopes M2 separately and pages tied starts without losing rows", async t => {
  const { get, dbs, agentCalls } = await searchSetup(t);
  const at = Date.now() - 10_000;
  const iso = (n: number) => new Date(n).toISOString();
  const search = (query: Record<string, string> = {}) => readSearch(get, "runs-search", { since: iso(at), until: iso(at + 1000), ...query });
  seedRun(dbs, "a", "run_1", at, { errorCode: "runaway_output" });
  seedRun(dbs, "b", "run_2", at, { errorCode: "runaway_output", model: "mock/other" });
  seedRun(dbs, "b", "run_3", at + 1000, { agentId: "deleted", errorCode: "tool_loop_detected" });
  seedRun(dbs, "a", "run_4", at, { toolErrors: 1 });
  seedRun(dbs, "a", "too_early", at - 1);
  seedRun(dbs, "b", "too_late", at + 1001);
  for (const id of ["a", "b"]) {
    dbs.get(id)!.prepare(`INSERT INTO admission_events (at,kind,error_code,agent_id)
      VALUES (?, 'queue_full', 'admission_queue_full', ?), (?, 'queued', NULL, ?)`).run(at, "agt_" + id, at - 1, "agt_" + id);
  }
  dbs.get("a")!.prepare("INSERT INTO admission_events (at,kind,error_code,agent_id) VALUES (?, 'rate_limited', 'rate_limited', 'agt_a')").run(at);
  const all = await search();
  assert.deepEqual(all.runsByStatus, { completed: 1, failed: 3 });
  assert.deepEqual(all.runsByErrorCode, { runaway_output: 2, tool_loop_detected: 1 });
  assert.deepEqual(all.admissionEventsByKind, { queue_full: 2, rate_limited: 1 });
  assert.deepEqual([all.coverage.tenantsScanned, all.coverage.tenantsTotal, all.incomplete, all.truncated], [2, 2, false, false]);
  assert.equal(all.rows.find((row: { runId: string }) => row.runId === "run_3").agentDeleted, true);
  const ids = (page: Record<string, any>) => page.rows.map((r: { runId: string }) => r.runId);
  const first = await search({ limit: "2" });
  assert.equal(first.rows.length, 2);
  assert.deepEqual(first.runsByStatus, all.runsByStatus);
  assert.ok(first.nextCursor);
  const second = await search({ limit: "2", cursor: first.nextCursor });
  assert.equal(second.nextCursor, null);
  assert.deepEqual([...ids(first), ...ids(second)].sort(), ["run_1", "run_2", "run_3", "run_4"]);
  assert.deepEqual(ids(await search({ errorCode: "runaway_output" })).sort(), ["run_1", "run_2"]);
  assert.deepEqual(ids(await search({ tenantId: "b", model: "mock/default" })), ["run_3"]);
  assert.deepEqual(ids(await search({ agentId: "agt_b" })), ["run_2"]);
  const completed = await search({ status: "completed", model: "mock/default", agentId: "agt_a" });
  assert.deepEqual(ids(completed), ["run_4"]);
  assert.deepEqual(completed.admissionEventsByKind, { queue_full: 1, rate_limited: 1 });
  const refused = await search({ errorCode: "admission_queue_full" });
  assert.deepEqual(refused.rows, []);
  assert.deepEqual(refused.admissionEventsByKind, { queue_full: 2 });
  assert.deepEqual(agentCalls, []);
});

test("runs_search resolves current tenant aliases and applies goal filters before counting or paging", async t => {
  const { get, dbs, tenants, auditRows } = await searchSetup(t);
  const at = Date.now() - 1000;
  const search = (query: Record<string, string>) => readSearch(get, "runs-search", query);
  const hit = { goal: "sale", source: "customer", at };
  await tenants.get("a")!.linkUserAliases("customer", ["web-7"]);
  seedRun(dbs, "a", "alias", at, { errorCode: "runaway_output" });
  seedRun(dbs, "a", "owner", at);
  seedRun(dbs, "b", "same", at);
  seedRun(dbs, "b", "other", at);
  // Simulate a large alias move whose bounded rebind has not reached this row yet.
  const a = dbs.get("a")!;
  a.prepare("INSERT INTO admission_events(at, kind, actor) VALUES (?, 'queued', 'different')").run(at);
  a.prepare("UPDATE runs_index SET actor='web-7', user_id='web-7', goal_hits_json=? WHERE run_id='alias'")
    .run(JSON.stringify([hit]));
  a.prepare("INSERT INTO obs_run_goal_hits(goal_slug,run_id,source,hit_at,created_at) VALUES ('sale','alias','customer',?,?)").run(at, at);
  a.exec("UPDATE runs_index SET actor='customer', user_id='customer' WHERE run_id='owner'");
  dbs.get("b")!.exec(`UPDATE runs_index SET user_id='customer' WHERE run_id='same';
    UPDATE runs_index SET actor='web-7', user_id='web-7' WHERE run_id='other'`);
  const first = await search({ userId: "customer", limit: "1" });
  assert.equal(first.matchedRuns, 3);
  assert.deepEqual(first.runsByStatus, { completed: 2, failed: 1 });
  assert.deepEqual(first.runsByErrorCode, { runaway_output: 1 });
  assert.equal(first.rows[0].tenantId, "b");
  assert.ok(first.nextCursor);
  assert.equal((await get("runs-search", { reason: "Triage", userId: "web-7", cursor: first.nextCursor })).status, 400);
  const alias = await search({ userId: "web-7" });
  assert.equal(alias.matchedRuns, 1);
  assert.equal(alias.rows[0].runId, "other");
  assert.equal((await search({ actor: "web-7" })).matchedRuns, 2);
  assert.equal((await search({ goalHit: "false" })).matchedRuns, 3);
  assert.equal((await search({ goal: "sale", goalHit: "false" })).matchedRuns, 3);
  assert.equal((await search({ goal: "other", goalHit: "false" })).matchedRuns, 4);
  assert.equal((await search({ goal: "sale", status: "completed" })).matchedRuns, 0);
  const filters = { userId: "customer", actor: "web-7", goal: "sale", status: "failed", model: "mock/default" };
  const combined = await search({ ...filters, goalHit: "true" });
  assert.deepEqual(combined.scope.filters, { ...filters, goalHit: true });
  assert.equal(combined.matchedRuns, 1);
  assert.deepEqual(combined.runsByStatus, { failed: 1 });
  assert.deepEqual(combined.admissionEventsByKind, { queued: 1 });
  assert.deepEqual(combined.rows[0].goals, [hit]);
  assert.equal(combined.rows[0].userId, "customer");
  const audit = auditRows("__console_accounts__").at(-1)!;
  assert.equal(audit.actor, "operator-a@camelai.com");
  assert.deepEqual(JSON.parse(String(audit.new_value)).filters, combined.scope.filters);

  a.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 500)
    INSERT INTO runs_index(run_id, agent_id, status, started_at, updated_at)
    SELECT 'run_' || n, 'agt_a', 'completed', ?, ? FROM ids`).run(at + 1, at + 1);
  for (const [key, value] of Object.entries({ actor: "web-7", goal: "sale", goalHit: "true", userId: "customer" })) {
    const count = key === "userId" ? 2 : 1;
    const page = await search({ tenantId: "a", [key]: value });
    assert.equal(page.coverage.indexMatchesRead, count);
    assert.equal(page.matchedRuns, count);
    assert.equal(page.nextScanCursor, null);
  }
  for (const [key, value] of Object.entries({ goalHit: "no", goal: "Bad!" })) {
    assert.equal((await get("runs-search", { reason: "Triage", [key]: value })).status, 400);
  }
});

test("runs_search marks old TenantDOs that ignore identity filters as unreadable", async t => {
  const { get, tenants, dbs } = await searchSetup(t);
  seedRun(dbs, "a", "unrelated", Date.now() - 1000);
  const tenant = tenants.get("a")!;
  const old = await tenant.scanOpsRuns({ since: 0, until: Date.now(), failures: false });
  for (const run of old!.runs) delete run.goalHitsJson;
  t.mock.method(tenant, "scanOpsRuns", async () => old);
  const page = await readSearch(get, "runs-search", { goalHit: "false" });
  assert.equal(page.coverage.tenantsUnreadable, 1);
  assert.equal(page.incomplete, true);
  assert.equal(page.matchedRuns, 0);
  assert.deepEqual(page.rows, []);
});

test("a rare run error behind 500 newer runs is found and counted on the first page", async t => {
  const { get, dbs } = await searchSetup(t);
  const at = Date.now() - 10_000;
  seedRun(dbs, "a", "rare", at, { errorCode: "output_limit_exceeded" });
  dbs.get("a")!.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 500)
    INSERT INTO runs_index(run_id, agent_id, status, started_at, updated_at)
    SELECT 'run_' || n, 'agt_a', 'completed', ?, ? FROM ids`).run(at + 1, at + 1);
  const query = { errorCode: "output_limit_exceeded" };
  const first = await readSearch(get, "runs-search", query);
  assert.equal(first.rows.length, 1);
  assert.deepEqual(first.runsByErrorCode, { output_limit_exceeded: 1 });
  assert.equal(first.rows[0].runId, "rare");
  assert.equal(first.nextCursor, null);
  assert.equal(first.incomplete, false);
  assert.equal(first.truncated, false);
  assert.equal(first.coverage.indexMatchesRead, 1);
});

test("search cursors continue past the 2048-tenant scan cap even after an empty page", async t => {
  const { get, directory, dbs, tenants } = await searchSetup(t);
  // Reuse an empty SQLite shard for the empty accounts instead of opening thousands of databases.
  for (let i = 0; i < 2047; i++) {
    const tenantId = "0" + i;
    tenants.set(tenantId, tenants.get("a")!);
    await directory.registerOpsTenant({ tenantId });
  }
  seedRun(dbs, "b", "last", Date.now() - 1000);
  const first = await readSearch(get, "runs-search");
  assert.deepEqual(first.rows, []);
  assert.deepEqual([first.coverage.tenantsScanned, first.coverage.tenantsTotal, first.incomplete, first.truncated], [2048, 2049, true, true]);
  assert.ok(first.nextCursor);
  const next = await readSearch(get, "runs-search", { cursor: first.nextCursor });
  assert.equal(next.rows.length, 1);
  assert.equal(next.rows[0].runId, "last");
  assert.equal(next.nextCursor, null);
});

// Exercise the production AgentDO reduction with a controllable history RPC, including missing results.
function toolHistory(fixture: Awaited<ReturnType<typeof searchSetup>>, tenantId: string,
  texts: (id: string) => string[], claimedTenant = tenantId) {
  const agent = fakeAgent(claimedTenant, fixture.agentCalls);
  const history = {
    async getOpsTranscriptPage({ runId }: { runId?: string | null }) {
      const id = runId!;
      fixture.agentCalls.push(id);
      const messages = texts(id).map((text, i) => ({
        seq: i + 1, runId: id, role: "tool" as const, createdAt: tenantId === "a" ? 100 : 200,
        content: { text, toolName: "bash", toolCallId: "c" + (i + 1), isError: true }, tokensEst: 1,
      }));
      return { tenantId: claimedTenant, run: runRecord(id), messages, nextAfter: messages.length, done: true };
    },
  };
  fixture.agents.set("agt_" + tenantId, Object.assign(agent, {
    getOpsFailedCalls: (tenant: string, run: string) => readFailedCalls(history, tenant, run),
  }));
}

test("failed_tool_calls clusters redacted outcomes across tenants and filters before counting", async t => {
  const fixture = await searchSetup(t);
  const { get, dbs, agentCalls, logs } = fixture;
  const now = Date.now() - 100;
  for (const [tenant, n, hash] of [["a", 1, "babad00d"], ["b", 2, "c0ffeeff"]] as const) {
    seedRun(dbs, tenant, "run_" + n, now, { toolErrors: 1 });
    seedRun(dbs, tenant, "clean", now);
    toolHistory(fixture, tenant, () => [
      `Missing /tmp/${tenant}/file "${tenant}" ${hash} run_${tenant} at line ${n} alice@example.com DB_PASSWORD=s3cr3tvalue\n` +
      "<harness>\n[error] Command exited with code 2\n</harness>",
    ]);
  }
  const search = (q: Record<string, string> = {}) => readSearch(get, "failed-tool-calls", q);
  const result = await search({ limit: "1" });
  assert.deepEqual(agentCalls.sort(), ["run_1", "run_2"]);
  assert.equal(result.failedCalls, 2);
  assert.equal(result.clusterCount, 1);
  const [group] = result.clusters;
  assert.deepEqual([group.tool, group.failedCalls, group.tenants, group.agents, group.runs, group.firstSeen, group.lastSeen],
    ["bash", 2, 2, 2, 2, 100, 200]);
  assert.match(group.signature, /missing/);
  assert.doesNotMatch(group.signature, /tmp|run_[ab]|babad00d|c0ffeeff|"[ab]"|line [12]/);
  assert.match(result.notice, /untrusted/);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].ok, false);
  assert.equal(result.rows[0].exitCode, 2);
  assert.match(result.rows[0].error, /redacted/);
  assert.doesNotMatch(JSON.stringify(result) + logs.join(""), /alice@example.com|s3cr3tvalue/);
  const next = await search({ cursor: result.nextCursor });
  assert.notEqual(next.rows[0].tenantId, result.rows[0].tenantId);
  assert.deepEqual(result.scope, next.scope);
  assert.equal(next.nextCursor, null);
  assert.equal((await get("failed-tool-calls", { reason: "Triage", cursor: result.nextCursor, exitCode: "3" })).status, 400);
  assert.equal((await search({ exitCode: "3" })).failedCalls, 0);
  assert.equal((await search({ tool: "exec" })).failedCalls, 0);
  assert.equal((await search({ model: "other" })).failedCalls, 0);
  const scoped = await search({ agentId: "agt_b", model: "mock/default", tool: "bash", exitCode: "2" });
  assert.equal(scoped.failedCalls, 1);
  assert.equal(scoped.rows[0].tenantId, "b");
  assert.equal(scoped.scope.filters.exitCode, 2);
});

test("failed_tool_calls counts lost history and deleted agents, and drops mismatched tenants", async t => {
  const fixture = await searchSetup(t);
  const { get, dbs } = fixture;
  const now = Date.now() - 100;
  seedRun(dbs, "a", "run_1", now, { toolErrors: 1 });
  seedRun(dbs, "b", "run_2", now, { toolErrors: 1 });
  seedRun(dbs, "b", "deleted", now, { toolErrors: 1, agentId: "gone" });
  toolHistory(fixture, "a", () => []);
  toolHistory(fixture, "b", () => ["wrong tenant result"], "a");
  const result = await readSearch(get, "failed-tool-calls");
  assert.doesNotMatch(JSON.stringify(result), /wrong tenant result/);
  assert.equal(result.incomplete, true);
  assert.equal(result.failedCalls, 1);
  assert.equal(result.rows[0].error, null);
  assert.equal(result.rows[0].exitCode, null);
  assert.equal(result.coverage.deletedRuns, 1);
  assert.equal(result.coverage.unreadableRuns, 1);
  assert.equal(result.coverage.incompleteRuns, 1);
});

test("failed_tool_calls bounds agents, redacts before cutting and pages through the UTF-8 MCP budget", async t => {
  const fixture = await searchSetup(t);
  const { get, dbs } = fixture;
  const now = Date.now() - 100;
  for (let i = 0; i < 65; i++) seedRun(dbs, "a", "run_" + i, now, { toolErrors: 1 });
  toolHistory(fixture, "a", () => ["界".repeat(490) + " cr_live_abcdefghijklmnop1234" + " ".repeat(100)]);
  const seen = new Set<string>();
  let cursor = "";
  do {
    const result = await readSearch(get, "failed-tool-calls", { limit: "100", ...(cursor ? { cursor } : {}) });
    if (!cursor) {
      assert.ok(result.incomplete && result.truncated && result.nextCursor);
      assert.equal(result.coverage.historyRuns, 64);
      assert.ok(result.rows.length < 64);
    }
    const json = JSON.stringify(result);
    assert.doesNotMatch(json, /cr_live/);
    const mcp = JSON.stringify({ content: [{ type: "text", text: json }], structuredContent: result });
    assert.ok(Buffer.byteLength(mcp) < 40 * 1024);
    assert.ok(result.rows.length);
    for (const row of result.rows) {
      assert.equal(row.errorTruncated, true);
      assert.match(row.error, /truncated/);
      assert.equal(seen.has(row.runId), false);
      seen.add(row.runId);
    }
    cursor = result.nextCursor;
  } while (cursor);
  assert.equal(seen.size, 65);
});

test("failed_tool_calls reads nested failures under a successful codemode result and fills only absent outcomes", async () => {
  const run = runRecord("nested");
  run.toolCalls = [{ id: "child", name: "bash", ok: false }, { id: "missing", name: "read", ok: false }];
  const nested = { id: "child", name: "bash", seq: 1, status: "done", args: {}, createdAt: 1, finishedAt: 2,
    text: "failed for alice@example.com\n<harness>\n[error] Command exited with code 127\n</harness>", isError: true };
  const result = await readFailedCalls({ async getOpsTranscriptPage() {
    return { tenantId: "a", run, messages: [{ role: "tool", seq: 1, createdAt: 3, runId: "nested", tokensEst: 1,
      content: { toolName: "codemode", toolCallId: "parent", nestedCalls: [nested], text: "ok" } }], done: true, nextAfter: 1 };
  } }, "a", "nested");
  assert.deepEqual(result.calls.map(c => [c.tool, c.exitCode, c.time]), [["bash", 127, 2], ["read", null, run.startedAt]]);
  assert.doesNotMatch(JSON.stringify(result), /alice@example.com/);
});

test("oversized or sensitive model labels cannot exhaust the budget or leak in indexed rows", async t => {
  const { get, dbs } = await searchSetup(t);
  seedRun(dbs, "a", "huge", Date.now() - 100, { model: "x".repeat(100000) });
  seedRun(dbs, "a", "sensitive", Date.now() - 100, { model: "mock/alice@example.com" });
  const report = await readSearch(get, "runs-search");
  assert.equal(report.rows.length, 2);
  assert.match(JSON.stringify(report), /oversized model/);
  assert.doesNotMatch(JSON.stringify(report), /alice@example.com/);
});

test("a busy tenant sets the scan boundary for all tenants, including a tied run ID", async t => {
  const { get, dbs } = await searchSetup(t);
  const at = Date.now() - 10_000;
  for (const tenant of ["a", "b"]) {
    seedRun(dbs, tenant, "shared", at, { errorCode: "tool_loop_detected" });
    seedRun(dbs, tenant, "older", at - 1, { errorCode: "tool_loop_detected" });
    dbs.get(tenant)!.prepare("INSERT INTO admission_events(at,kind) VALUES (?, 'queued')").run(at);
  }
  dbs.get("b")!.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 499)
    INSERT INTO runs_index(run_id, agent_id, status, started_at, updated_at)
    SELECT 'run_' || n, 'agt_b', 'completed', ?, ? FROM ids`).run(at + 1, at + 1);
  const first = await readSearch(get, "runs-search", { limit: "1" });
  assert.equal(first.matchedRuns, 500);
  assert.deepEqual(first.runsByErrorCode, { tool_loop_detected: 1 });
  assert.deepEqual(first.admissionEventsByKind, { queued: 2 });
  assert.ok(first.nextScanCursor && first.nextScanCursor !== first.nextCursor);
  const second = await readSearch(get, "runs-search", { cursor: first.nextScanCursor });
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.admissionEventsByKind, { queued: 2 });
  assert.deepEqual(second.rows.map((r: { tenantId: string; runId: string }) => [r.tenantId, r.runId]),
    [["a", "shared"], ["b", "older"], ["a", "older"]]);
});

test("audit reads preserve full search scope and never initialize the tenant schema in the directory", async t => {
  const { get, dbs } = await searchSetup(t);
  const filters = { tool: "x".repeat(200), model: "y".repeat(200), agentId: "a".repeat(200) };
  await readSearch(get, "failed-tool-calls", filters);
  const report = await readSearch(get, "runs-search", { view: "audit" });
  assert.equal(report.rows[1].action, "failed_tool_calls");
  assert.deepEqual(JSON.parse(report.rows[1].newValue).filters, filters);
  const tables = dbs.get("__console_accounts__")!.prepare("SELECT name FROM sqlite_master WHERE name = 'tenant_profile'").all();
  assert.deepEqual(tables, []);
});

async function icebergSetup(t: TestContext) {
  const { startBasinSqlStandin } = await import("./helpers/basin-sql-standin.ts");
  const fixture = await searchSetup(t);
  const authToken = crypto.randomUUID();
  const basin = await startBasinSqlStandin({ authToken });
  t.after(() => basin.close());
  Object.assign(fixture.env, {
    BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: authToken,
    ANALYTICS_PIPELINE_ENABLED: "true", ANALYTICS_ERRORS_PIPELINE: {}, ANALYTICS_CALLS_PIPELINE: {},
  });
  const search = (query: Record<string, string> = {}) => readSearch(fixture.get, "issues-search", query);
  return { ...fixture, basin, search };
}

test("issues_search audits before reading either the directory or Iceberg, even when Basin is unavailable", async t => {
  const { basin, get, directory, dbs, auditRows } = await icebergSetup(t);
  const registry = t.mock.method(directory, "listOpsSearchTenants");
  const views: Record<string, string>[] = [{}, { view: "calls", tenantId: "a", runId: "run_a" }];
  for (const view of views) {
    assert.equal((await get("issues-search", { ...view, reason: "Triage" }, { Authorization: "Bearer tenant" })).status, 401);
    for (const reason of [undefined, "", "   "]) {
      const response = await get("issues-search", reason === undefined ? view : { ...view, reason });
      assert.equal(response.status, 400);
      assert.equal((await response.json() as { error: { code: string } }).error.code, "reason_required");
    }
  }
  const invalid: Record<string, string>[] = [{ layer: "bad" }, { recovered: "yes" }, { view: "calls", runId: "r" },
    { view: "calls", tenantId: "a" }, { view: "calls", tenantId: "a", runId: "r", layer: "model" }];
  for (const query of invalid) assert.equal((await get("issues-search", { reason: "Triage", ...query })).status, 400);
  assert.equal(registry.mock.callCount(), 0);
  assert.equal(basin.recordedQueries.length, 0);
  assert.deepEqual(await directory.listOpsAudit(), []);
  for (const mode of ["unauthorized", "unavailable"] as const) {
    basin.setFailMode(mode);
    for (const view of views) {
      const res = await get("issues-search", { ...view, reason: mode });
      assert.equal(res.status, 503);
      assert.equal((await res.json() as { error: { code: string } }).error.code, "analytics_backend_unavailable");
    }
  }
  const audit = auditRows("__console_accounts__");
  assert.deepEqual(audit.map(r => r.reason), ["unauthorized", "unauthorized", "unavailable", "unavailable"]);
  assert.ok(audit.every(r => r.actor === "operator-a@camelai.com"));
  const reads = registry.mock.callCount();
  const queries = basin.recordedQueries.length;
  assert.ok(queries >= 4);
  basin.setFailMode("none");
  dbs.get("__console_accounts__")!.exec(`CREATE TRIGGER deny_issues_audit BEFORE INSERT ON ops_audit
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  for (const view of views) {
    const res = await get("issues-search", { ...view, reason: "Audit must succeed" });
    assert.ok(res.status >= 500);
    assert.doesNotMatch(await res.text(), /"rows"|"coverage"/);
  }
  assert.equal(registry.mock.callCount(), reads);
  assert.equal(basin.recordedQueries.length, queries);
  assert.deepEqual(auditRows("__console_accounts__"), audit);
});

test("issues_search groups errors across tenants, counts tenant-local users and reports delivery loss", async t => {
  const { basin, search, dbs, logs } = await icebergSetup(t);
  const now = Date.now() - 10_000;
  const ts = (delta: number) => new Date(now + delta).toISOString();
  const error = { schema_version: 1, tenant_id: "a", agent_id: "agt_a", run_id: "run_z", model: "mock/default",
    issue_key: "tool:tool_execution:bash", layer: "tool", category: "tool_execution", tool_name: "bash",
    error_summary: "failed for alice@example.com DB_PASSWORD=s3cr3tvalue", retryable: false, recovered: false, user_id: "shared" };
  basin.ingestErrors([
    { ...error, record_id: "1", ts: ts(0) },
    { ...error, record_id: "2", ts: ts(1), recovered: true },
    { ...error, record_id: "3", ts: ts(2), tenant_id: "b", agent_id: "agt_b", run_id: "run_a", model: "mock/other" },
    { ...error, record_id: "4", ts: ts(3), issue_key: "model:rate_limit", layer: "model", category: "rate_limit", tool_name: "" },
    { ...error, record_id: "5", ts: ts(-86_400_000 * 8) },
  ]);
  for (const db of [dbs.get("a")!, dbs.get("b")!]) {
    db.exec("INSERT INTO obs_delivery_stats(stream, failed_count, dropped_count) VALUES ('errors', 3, 1)");
    db.prepare(`INSERT INTO obs_pipeline_outbox(stream, record_id, payload_json, enqueued_at, next_attempt_at)
      VALUES ('errors', 'queued', '{}', ?, ?)`).run(now, now);
  }
  const first = await search({ limit: "1" });
  assert.equal(first.rows.length, 1);
  assert.deepEqual([first.audit.actor, first.audit.reason], ["operator-a@camelai.com", "Triage"]);
  const [issue] = first.rows;
  assert.deepEqual([issue.issueKey, issue.layer, issue.category, issue.toolName], [error.issue_key, "tool", "tool_execution", "bash"]);
  assert.deepEqual([issue.errorCount, issue.affectedTenants, issue.affectedUsers, issue.firstSeen, issue.lastSeen], [3, 2, 2, ts(0), ts(2)]);
  const { tenantId, agentId, runId } = issue.sample;
  assert.ok(["a/agt_a/run_z", "b/agt_b/run_a"].includes([tenantId, agentId, runId].join("/")));
  assert.match(issue.sampleSummary, /redacted/);
  assert.doesNotMatch(JSON.stringify(first) + logs.join(""), /alice@example.com|s3cr3tvalue/);
  const cov = first.coverage;
  assert.deepEqual([cov.tenantsScanned, cov.tenantsTotal, cov.queueDepth, cov.deliveryFailures, cov.deliveryDrops], [2, 2, 2, 6, 2]);
  assert.ok(first.nextCursor);
  const second = await search({ limit: "1", cursor: first.nextCursor });
  assert.equal(second.rows[0].issueKey, "model:rate_limit");
  assert.equal(second.nextCursor, null);
  for (const [field, value, count] of [
    ["layer", "tool", 3], ["category", "tool_execution", 3], ["tool", "bash", 3], ["model", "mock/other", 1],
    ["tenantId", "b", 1], ["agentId", "agt_b", 1], ["recovered", "true", 1], ["since", ts(2), 1],
  ] as const) {
    const report = await search({ [field]: value });
    assert.equal(report.rows.find((r: { issueKey: string }) => r.issueKey === error.issue_key)?.errorCount, count, field);
    if (field !== "since") assert.equal(report.rows.length, 1, field);
  }
  assert.equal((await search({ tool: "bash", recovered: "false" })).rows[0].errorCount, 2);
  assert.equal((await search({ tool: "bash", recovered: "all" })).rows[0].errorCount, 3);
  assert.deepEqual((await search({ tool: "bash' OR '1'='1" })).rows, []);
});

test("issues_search calls pages one exact tenant and run and redacts tool failures", async t => {
  const { basin, search, logs } = await icebergSetup(t);
  const call = { schema_version: 1, tenant_id: "a", agent_id: "agt_a", run_id: "run_a", ok: true,
    call_kind: "model", ts: new Date(Date.now() - 1000).toISOString() };
  basin.ingestCalls([
    { ...call, record_id: "1", call_id: "parent" },
    { ...call, record_id: "2", call_id: "child", parent_call_id: "parent", ok: false, call_kind: "tool",
      tool_name: "bash", error_summary: "failure for alice@example.com DB_PASSWORD=s3cr3tvalue" },
    { ...call, record_id: "3", call_id: "wrong_tenant", tenant_id: "b" },
    { ...call, record_id: "4", call_id: "wrong_run", run_id: "run_b" },
  ]);
  const query = { view: "calls", tenantId: "a", runId: "run_a", limit: "1" };
  const first = await search(query);
  assert.ok(first.nextCursor);
  const next = await search({ ...query, cursor: first.nextCursor });
  assert.equal(next.nextCursor, null);
  const calls = [...first.rows, ...next.rows].sort((a, b) => a.callId.localeCompare(b.callId));
  assert.deepEqual(calls.map(c => [c.callId, c.ok]), [["child", false], ["parent", true]]);
  assert.equal(calls[0].parentCallId, "parent");
  assert.match(calls[0].errorSummary, /redacted/);
  assert.doesNotMatch(JSON.stringify([first, next]) + logs.join(""), /alice@example.com|s3cr3tvalue/);
});

test("runs_search applies indexed error and failed tool dimensions before limiting, and binds cursors to filters", async t => {
  const { dbs, get } = await searchSetup(t);
  const at = Date.now() - 1000;
  for (const tenant of ["a", "b"]) {
    seedRun(dbs, tenant, "observed", at, { errorCode: "runaway_output", toolErrors: 1 });
    dbs.get(tenant)!.exec(`UPDATE runs_index SET error_layer = 'model', error_category = 'runaway_output',
      failed_tools_json = '["bash"]' WHERE run_id = 'observed'`);
    dbs.get(tenant)!.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 500)
      INSERT INTO runs_index(run_id, agent_id, status, started_at, updated_at)
      SELECT 'run_' || n, 'agt_' || ?, 'completed', ?, ? FROM ids`).run(tenant, at + 1, at + 1);
  }
  const filters = { errorLayer: "model", errorCategory: "runaway_output", failedTool: "bash" };
  for (const [key, value] of Object.entries(filters)) {
    const result = await readSearch(get, "runs-search", { [key]: value });
    assert.equal(result.matchedRuns, 2);
    assert.equal(result.coverage.indexMatchesRead, 2);
    assert.equal(result.nextScanCursor, null);
  }
  const first = await readSearch(get, "runs-search", { ...filters, limit: "1" });
  assert.deepEqual(first.scope.filters, filters);
  assert.deepEqual(first.runsByErrorLayer, { model: 2 });
  assert.deepEqual(first.runsByErrorCategory, { runaway_output: 2 });
  assert.equal(first.rows[0].error.layer, "model");
  assert.equal(first.rows[0].error.category, "runaway_output");
  assert.equal(first.rows[0].error.rawCode, "runaway_output");
  assert.ok(first.nextCursor);
  const second = await readSearch(get, "runs-search", { ...filters, cursor: first.nextCursor });
  assert.notEqual(first.rows[0].tenantId, second.rows[0].tenantId);
  for (const [key, value] of Object.entries({ errorLayer: "tool", errorCategory: "timeout", failedTool: "sh" })) {
    const query = { ...filters, [key]: value };
    assert.equal((await readSearch(get, "runs-search", query)).matchedRuns, 0);
    assert.equal((await get("runs-search", { ...query, cursor: first.nextCursor, reason: "Triage" })).status, 400);
  }
  assert.equal((await get("runs-search", { errorLayer: "invalid", reason: "Triage" })).status, 400);
});

test("issues_search cuts multibyte summaries within the shared MCP budget and continues at the first omitted group", async t => {
  const { basin, search } = await icebergSetup(t);
  basin.ingestErrors(Array.from({ length: 60 }, (_, i) => ({
    record_id: String(i), tenant_id: "a", ts: new Date(Date.now() - 1000).toISOString(),
    issue_key: "tool:tool_execution:t" + i, tool_name: "t" + i, layer: "tool", category: "tool_execution",
    error_summary: "界".repeat(490) + " cr_live_abcdefghijklmnop1234" + "界".repeat(100),
  })));
  const seen = new Set();
  let cursor = "";
  do {
    const page = await search({ limit: "100", ...(cursor ? { cursor } : {}) });
    assert.ok(page.rows.length > 0 && page.rows.length < 60);
    const json = JSON.stringify(page);
    assert.doesNotMatch(json, /cr_live/);
    assert.ok(Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: json }], structuredContent: page })) < 40 * 1024);
    for (const row of page.rows) {
      assert.equal(row.summaryTruncated, true);
      assert.equal(seen.has(row.issueKey), false);
      seen.add(row.issueKey);
    }
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(seen.size, 60);
});

test("the shared issue query keeps both customer aggregations and examples tenant-scoped", async t => {
  const { env, basin } = await icebergSetup(t);
  const { queryIssues } = await import("../worker/src/observability/issues.ts");
  basin.ingestErrors(["a", "b"].map(tenant => ({
    tenant_id: tenant, record_id: tenant, ts: new Date(Date.now() - 1000).toISOString(),
    agent_id: "agt_" + tenant, run_id: "run_" + tenant, error_summary: "summary_" + tenant,
    issue_key: "model:rate_limit", layer: "model", category: "rate_limit", tool_name: "", recovered: false,
  })));
  const result = await queryIssues(env, "a", {});
  assert.equal(result.totalErrors, 1);
  assert.equal(result.issues[0].sampleSummary, "summary_a");
  assert.deepEqual(result.issues[0].exampleRuns.map(r => r.runId), ["run_a"]);
  assert.equal(basin.recordedQueries.length, 2);
  assert.ok(basin.recordedQueries.every(sql => sql.includes("tenant_id = 'a'")));
});

test("the live searches stay available with an unavailable SQL backend", async t => {
  const { basin, get, dbs, env } = await icebergSetup(t);
  basin.setFailMode("unauthorized");
  seedRun(dbs, "a", "r", Date.now() - 1000);
  assert.equal((await readSearch(get, "runs-search")).matchedRuns, 1);
  assert.equal((await readSearch(get, "failed-tool-calls")).failedCalls, 0);
  assert.equal(basin.recordedQueries.length, 0);
  delete env.BASIN_SQL_WAREHOUSE;
  const denied = await get("issues-search", { reason: "investigate" });
  assert.equal(denied.status, 503);
  assert.equal((await denied.json() as { error: { code: string } }).error.code, "analytics_backend_unavailable");
});

test("a dense scan stops at the match budget, pins its tenant batch and resumes at the next tenant", async t => {
  const { get, dbs, directory, tenants, env } = await searchSetup(t);
  const at = Date.now() - 1000;
  for (let i = 0; i < 16; i++) {
    const tenantId = "0" + i;
    await directory.registerOpsTenant({ tenantId });
    const { db, ctx } = objectState(t);
    const tenant = new TenantDO(ctx, env);
    tenants.set(tenantId, tenant);
    await tenant.initTenant({ tenantId, name: tenantId, initialCreditsUsd: 0, monthlyCapUsd: 0, keyId: tenantId,
      keyPrefix: tenantId, keyHash: "hash-" + tenantId, billingMode: "prepaid" });
    db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 500)
      INSERT INTO runs_index(run_id, agent_id, status, started_at, updated_at)
      SELECT 'run_' || n, 'agt_' || ?, 'completed', ?, ? FROM ids`).run(tenantId, at, at);
  }
  seedRun(dbs, "a", "remaining", at);
  const first = await readSearch(get, "runs-search", { limit: "1" });
  assert.equal(first.coverage.tenantsScanned, 16);
  assert.equal(first.coverage.tenantsTotal, 18);
  assert.equal(first.matchedRuns, 8000);
  assert.ok(first.nextScanCursor && first.nextCursor && first.incomplete);
  const page = await readSearch(get, "runs-search", { cursor: first.nextCursor });
  assert.equal(page.matchedRuns, first.matchedRuns);
  assert.equal(page.nextScanCursor, first.nextScanCursor);
  const tail = await readSearch(get, "runs-search", { cursor: first.nextScanCursor });
  assert.equal(tail.matchedRuns, 1);
  assert.equal(tail.rows[0].runId, "remaining");
  assert.equal(tail.nextCursor, null);
});

async function sqlSetup(t: TestContext) {
  const fixture = await icebergSetup(t);
  const query = (input: object, headers: Record<string, string> = { "X-Admin-Key": ADMIN, "X-Ops-Viewer": "analyst" }) =>
    app.fetch(new Request("https://test/v2/admin/ops/sql-query", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(input),
    }), fixture.env, { waitUntil() {} } as unknown as ExecutionContext);
  return { ...fixture, query };
}

test("sql_query rejects unauthorized, unreasoned and invalid requests before any read", async t => {
  const { query, basin, directory } = await sqlSetup(t);
  const sql = "SELECT tenant_id FROM runs";
  const reason = "Triage";
  assert.equal((await query({ sql, reason }, { "X-Ops-Viewer": "analyst" })).status, 401);
  for (const reason of [undefined, "", "   "]) {
    const response = await query({ sql, reason });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "reason_required");
  }
  for (const sql of [
    "DELETE FROM calls", "DROP TABLE runs", "SELECT * FROM calls; SELECT * FROM runs",
    "SELECT * FROM other", "SELECT stripe_event_id FROM runs", "SELECT * FROM camelrun.runs WHERE event = 'credential_injection'",
    "SELECT * FROM run_indexed", "SELECT * FROM runs LIMIT 0", "SELECT * FROM runs LIMIT 1001", " ".repeat(8192) + "SELECT * FROM runs",
  ]) {
    const response = await query({ reason, sql });
    assert.equal(response.status, 400, sql);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "sql_query_rejected");
  }
  for (const invalid of [{ tenantId: null }, { tenantId: "" }, { tenantId: "a/b" }, { limit: 1001 }, { limit: "1" }, { extra: true }]) {
    assert.equal((await query({ sql, reason, ...invalid })).status, 400);
  }
  assert.deepEqual(await directory.listOpsAudit(), []);
  assert.equal(basin.recordedQueries.length, 0);
});

test("sql_query audits before Basin, including backend failures, and fails closed on a directory write failure", async t => {
  const { query, env, basin, dbs, auditRows, tenants } = await sqlSetup(t);
  const sql = "SELECT tenant_id FROM calls WHERE model = 'private label'";
  const audit = () => auditRows("__console_accounts__");
  const reads = t.mock.method(tenants.get("a")!, "getObsCoverage");
  const counts: number[] = [];
  const request = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (...args: Parameters<typeof fetch>) => {
    counts.push(audit().length);
    return request(...args);
  });
  for (const reason of ["unauthorized", "unavailable", "unconfigured"] as const) {
    if (reason === "unconfigured") delete env.BASIN_SQL_WAREHOUSE;
    else basin.setFailMode(reason);
    const response = await query({ reason, sql });
    assert.equal(response.status, 503);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "analytics_backend_unavailable");
  }
  assert.deepEqual(counts, [1, 2]);
  assert.deepEqual(audit().map(r => r.reason), ["unauthorized", "unavailable", "unconfigured"]);
  env.BASIN_SQL_WAREHOUSE = basin.warehouse;
  basin.setFailMode("none");
  dbs.get("__console_accounts__")!.exec(`CREATE TRIGGER deny_sql_audit BEFORE INSERT ON ops_audit
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  const denied = await query({ reason: "Must audit", tenantId: "a", sql });
  assert.equal(denied.status, 503);
  assert.doesNotMatch(await denied.text(), /"rows"|"coverage"/);
  assert.equal(basin.recordedQueries.length, 2);
  assert.equal(reads.mock.callCount(), 0);
});

test("sql_query limits and redacts aliased text, scopes nested sources and records a hash plus tables", async t => {
  const { query, basin, auditRows, logs } = await sqlSetup(t);
  for (const tenant_id of ["a", "b"]) {
    basin.ingestCalls([{ tenant_id, record_id: tenant_id, run_id: "same", cost_usd: 1.5 }]);
    basin.ingestErrors([{ tenant_id, record_id: tenant_id, run_id: "same", error_summary: "contact alice@example.com API_TOKEN=" + crypto.randomUUID() }]);
  }
  const sql = `SELECT c.tenant_id, c.cost_usd, e.error_summary AS detail, 'private literal' AS label
    FROM calls c JOIN (SELECT run_id, error_summary FROM errors) e ON e.run_id = c.run_id LIMIT 3`;
  const read = async (sql: string, options: object = {}) => {
    const res = await query({ sql, reason: " Triage ", ...options });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(text)) <= 39 * 1024);
    return JSON.parse(text);
  };
  const page = await read(sql, { tenantId: "b" });
  assert.deepEqual(page.rows, [{ tenant_id: "b", cost_usd: 1.5, detail: "contact [redacted] API_TOKEN=[redacted]", label: "private literal" }]);
  assert.equal(page.coverage.source, "iceberg");
  assert.equal(page.coverage.queueDepth, 0);
  assert.equal(page.truncated, false);
  assert.doesNotMatch(JSON.stringify(page) + logs.join(""), /alice@example.com/);
  const [audit] = auditRows("__console_accounts__");
  assert.deepEqual([audit.actor, audit.action, audit.field, audit.reason], ["analyst", "sql_query", "observability", "Triage"]);
  const { createHash } = await import("node:crypto");
  assert.deepEqual(JSON.parse(String(audit.new_value)), {
    tenantId: "b", tables: ["calls", "errors"], limit: 3, sqlHash: createHash("sha256").update(sql).digest("hex"),
  });
  assert.deepEqual(page.scope, JSON.parse(String(audit.new_value)));
  for (const limit of [3, 1]) {
    const all = await read(sql, limit === 1 ? { limit } : {});
    assert.equal(all.scope.tenantId, null);
    assert.equal(all.count, limit);
    assert.equal(all.rows.length, limit);
    assert.equal(all.truncated, true);
    assert.ok(basin.recordedQueries.at(-1)?.endsWith("LIMIT " + (limit + 1)));
  }
  basin.ingestErrors(Array.from({ length: 30 }, (_, i) => ({
    tenant_id: "a", record_id: String(i), error_summary: "界".repeat(700),
  })));
  const large = await read("SELECT error_summary FROM errors");
  assert.equal(large.limit, 100);
  assert.ok(large.cut && large.truncated && large.count > 0 && large.count < 32);
});
