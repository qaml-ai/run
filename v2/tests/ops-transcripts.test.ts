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
const { capTranscriptText, redactArgs, redactTranscriptText, toolOutcome, TRANSCRIPT_TOOL_OUTPUT_CHARS } = await import("../worker/src/ops-transcripts.ts");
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
  return { get, auditRows, agentCalls, logs, tenants, env };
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
