import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { advanceTail, buildSessionEvents, camelModelFor, modelRouteFor, sumUsage, type HistoryMessage } from "../worker/src/compat/anthropic/mapping.ts";
import type { RunRecord } from "../worker/src/types.ts";
import { eventsToMessages } from "../worker/src/compat/anthropic/importer.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { assertSameThreadReads } from "./helpers/thread-duration.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-compat";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

type StreamEvent = { type: string; id?: string; [k: string]: unknown };

/** Reads a live session stream until an idle event that satisfies `done`, with a deadline. */
async function readUntilIdle(
  stream: AsyncIterable<StreamEvent> & { controller: AbortController },
  done: (ev: StreamEvent) => boolean = () => true,
  timeoutMs = 20_000,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  const timer = setTimeout(() => stream.controller.abort(), timeoutMs);
  try {
    for await (const ev of stream) {
      events.push(ev);
      if (ev.type === "session.status_idle" && done(ev)) break;
    }
  } finally {
    clearTimeout(timer);
  }
  const last = events.at(-1);
  assert.ok(last?.type === "session.status_idle" && done(last), `stream ended without the expected idle: ${JSON.stringify(events.map((e) => e.type))}`);
  return events;
}

/**
 * Stream equals history: the persisted events a stream sent (previews and pings aside) are, in the same order and with
 * the same ids and types, a contiguous run of the event list; with `whole`, the whole list.
 */
function assertStreamIsHistory(streamed: StreamEvent[], listed: StreamEvent[], whole = false): void {
  const key = (e: StreamEvent) => `${e.type} ${String(e.id)}`;
  const sent = streamed.filter((e) => e.type !== "event_start" && e.type !== "event_delta" && e.type !== "ping").map(key);
  const all = listed.map(key);
  if (whole) return assert.deepEqual(sent, all, "the stream sent exactly the event list");
  const at = all.indexOf(sent[0]!);
  assert.ok(at >= 0, `the list has the stream's first event ${sent[0]}`);
  assert.deepEqual(all.slice(at, at + sent.length), sent, "the stream is a contiguous run of the event list, in its order");
}

const stopReason = (ev: StreamEvent) => (ev.stop_reason as { type: string; event_ids?: string[] }).type;

/** One text turn as Anthropic streams it. */
const TEXT_TURN = [
  "session.status_running", "session.thread_status_running", "user.message",
  "span.model_request_start", "agent.message", "span.model_request_end",
  "session.thread_status_idle", "session.usage", "session.status_idle",
];

// ---- A fake Anthropic API for the importer ----

const SRC_AGENT_V1 = {
  id: "agent_011SRCAGENT",
  type: "agent",
  name: "Migrated support agent",
  description: null,
  system: "You help with orders.",
  model: { id: "mock/echo" },
  tools: [
    { type: "custom", name: "lookup_order", description: "Look up an order", input_schema: { type: "object", properties: { id: { type: "string" } } } },
  ],
  mcp_servers: [],
  skills: [{ type: "anthropic", skill_id: "pptx", version: "latest" }],
  metadata: { team: "support" },
  multiagent: null,
  execution_identity: { type: "service_account" },
  version: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: null,
};
const SRC_AGENT_V2 = { ...SRC_AGENT_V1, system: "You help with orders. Be brief.", version: 2, updated_at: "2026-10-02T00:00:00.000Z" };
const SRC_ENV = {
  id: "env_011SRCENV",
  type: "environment",
  name: "prod",
  description: null,
  metadata: {},
  config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.example.com"], allow_mcp_servers: true, allow_package_managers: false }, packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: ["requests"], type: "packages" } },
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: null,
};
const SRC_SESSION = {
  id: "sesn_011SRCSESSION",
  type: "session",
  agent: { ...SRC_AGENT_V2, type: "agent" },
  environment_id: SRC_ENV.id,
  title: "Order 42",
  metadata: { customer: "c_1" },
  vault_ids: ["vlt_011PROD"],
  resources: [],
  status: "idle",
  created_at: "2026-10-03T00:00:00.000Z",
  updated_at: "2026-10-03T00:05:00.000Z",
  archived_at: null,
};
/** A file the source session's agent wrote to /mnt/session/outputs/: listed by the Files API, not in the transcript. */
const SRC_OUTPUT_FILE = { id: "file_011SRCOUTPUT", type: "file", filename: "summary.md", mime_type: "text/markdown", size_bytes: 120, downloadable: true };
/** Not referenced by SRC_SESSION: a session_ids import leaves these alone. */
const OTHER_AGENT = { ...SRC_AGENT_V1, id: "agent_011OTHER", name: "Unrelated agent", version: 1 };
const OTHER_ENV = { ...SRC_ENV, id: "env_011OTHER", name: "staging" };
const OTHER_SESSION = { ...SRC_SESSION, id: "sesn_011OTHER", agent: { ...OTHER_AGENT, type: "agent" }, environment_id: OTHER_ENV.id, vault_ids: [], title: "Other" };
/** Archived at Anthropic, and listed anyway: imported only with include_archived. */
const ARCHIVED_AGENT = { ...SRC_AGENT_V1, id: "agent_011ARCHIVED", name: "Old agent", archived_at: "2026-10-05T00:00:00.000Z" };
const SRC_EVENTS = [
  { id: "sevt_a1", type: "user.message", content: [{ type: "text", text: "Where is order 42?" }], processed_at: "2026-10-03T00:00:01.000Z" },
  { id: "sevt_a2", type: "session.status_running", processed_at: "2026-10-03T00:00:01.100Z" },
  { id: "sevt_a3", type: "agent.message", content: [{ type: "text", text: "Let me check." }], processed_at: "2026-10-03T00:00:02.000Z" },
  { id: "sevt_a4", type: "agent.custom_tool_use", name: "lookup_order", input: { id: "42" }, processed_at: "2026-10-03T00:00:02.100Z" },
  { id: "sevt_a5", type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: ["sevt_a4"] }, processed_at: "2026-10-03T00:00:02.200Z" },
  { id: "sevt_a6", type: "user.custom_tool_result", custom_tool_use_id: "sevt_a4", content: [{ type: "text", text: "shipped" }], processed_at: "2026-10-03T00:00:03.000Z" },
  { id: "sevt_a7", type: "agent.message", content: [{ type: "text", text: "Order 42 has shipped." }], processed_at: "2026-10-03T00:00:04.000Z" },
  { id: "sevt_a8", type: "session.status_idle", stop_reason: { type: "end_turn" }, processed_at: "2026-10-03T00:00:04.100Z" },
];

describe("Claude Managed Agents compatibility API (/anthropic/v1) with the official Anthropic SDK", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fakeAnthropic: Server;
  let fakeAnthropicUrl: string;
  const fakeRequests: Array<{ path: string; apiKey: string | undefined; beta: string | undefined }> = [];
  /** Messages API calls a tenant's own Anthropic key (base URL `<fake>/byok`) made. */
  const messagesCalls: Array<{ apiKey: string | undefined; body: Record<string, unknown> }> = [];
  let client: Anthropic;
  let tenantKey: string;

  before(async () => {
    fakeAnthropic = createServer((req: IncomingMessage, res) => {
      const url = new URL(req.url ?? "/", "http://fake");
      if (url.pathname === "/byok/v1/messages") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c as Buffer));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          messagesCalls.push({ apiKey: req.headers["x-api-key"] as string | undefined, body });
          const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: String(body.model ?? ""), stop_reason: null, usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 3000, cache_creation_input_tokens: 400 } } }) +
              ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
              ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "direct to anthropic" } }) +
              ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
              ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }) +
              ev("message_stop", { type: "message_stop" }),
          );
        });
        return;
      }
      fakeRequests.push({ path: url.pathname, apiKey: req.headers["x-api-key"] as string | undefined, beta: req.headers["anthropic-beta"] as string | undefined });
      const send = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers["x-api-key"] !== "sk-ant-test-key") return send({ type: "error", error: { type: "authentication_error", message: "bad key" } }, 401);
      const page = (data: unknown[]) => send({ data, next_page: null });
      switch (url.pathname) {
        case "/v1/agents": return page([SRC_AGENT_V2, OTHER_AGENT, ARCHIVED_AGENT]);
        case `/v1/agents/${SRC_AGENT_V1.id}`: return send(SRC_AGENT_V2);
        case `/v1/agents/${SRC_AGENT_V1.id}/versions`: return page([SRC_AGENT_V2, SRC_AGENT_V1]);
        case `/v1/agents/${OTHER_AGENT.id}/versions`: return page([OTHER_AGENT]);
        case `/v1/agents/${ARCHIVED_AGENT.id}/versions`: return page([ARCHIVED_AGENT]);
        case "/v1/environments": return page([SRC_ENV, OTHER_ENV]);
        case `/v1/environments/${SRC_ENV.id}`: return send(SRC_ENV);
        case "/v1/vaults": return page([{ id: "vlt_011PROD", display_name: "prod secrets" }]);
        case "/v1/sessions": return page([SRC_SESSION, OTHER_SESSION]);
        case `/v1/sessions/${SRC_SESSION.id}`: return send(SRC_SESSION);
        case `/v1/sessions/${SRC_SESSION.id}/events`: return page(SRC_EVENTS);
        case `/v1/sessions/${OTHER_SESSION.id}/events`: return page([]);
        // The source session wrote one file to its outputs; the other session has none.
        case "/v1/files": return page(url.searchParams.get("scope_id") === SRC_SESSION.id ? [SRC_OUTPUT_FILE] : []);
        default: return send({ type: "error", error: { type: "not_found_error", message: url.pathname } }, 404);
      }
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    const addr = fakeAnthropic.address();
    assert.ok(addr && typeof addr === "object");
    fakeAnthropicUrl = `http://127.0.0.1:${addr.port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-compat-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-compat-test",
        main: fileURLToPath(new URL("../tests/fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "http://127.0.0.1:9",
          DEFAULT_MODEL: "mock/default",
          COMPAT_ANTHROPIC_API_ORIGIN: fakeAnthropicUrl,
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        workflows: [{ name: "cma-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-compat", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    // The only change a Managed Agents customer makes: baseURL and apiKey.
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("maps model ids and rebuilds well-formed transcripts", () => {
    // No Anthropic key anywhere: refused, never quietly sent through OpenRouter.
    assert.throws(() => camelModelFor("claude-opus-5-5", false), (e: unknown) => (e as { code?: string }).code === "anthropic_key_required");
    assert.equal(camelModelFor("openrouter/anthropic/claude-opus-5.5", false), "openrouter/anthropic/claude-opus-5.5", "explicit opt-in");
    assert.equal(camelModelFor("claude-opus-5-5", true), "anthropic/claude-opus-5-5");
    assert.equal(camelModelFor("azure/gpt-6.1-terra", false), "azure/gpt-6.1-terra");
    // Direct to Anthropic with the tenant's key (BYOK, no price needed) or the platform's key (the ref must be priced).
    const priced = new Set(["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-4-5"]);
    const isPriced = (ref: string) => priced.has(ref);
    const tenant = modelRouteFor({ tenantHasKey: true, platformHasKey: false, isPriced });
    const platform = modelRouteFor({ tenantHasKey: false, platformHasKey: true, isPriced });
    const neither = modelRouteFor({ tenantHasKey: false, platformHasKey: false, isPriced });
    assert.equal(camelModelFor("claude-unlisted-9", tenant), "anthropic/claude-unlisted-9");
    assert.equal(camelModelFor("claude-haiku-5-5", platform), "anthropic/claude-haiku-5-5");
    // On the platform's key the exact id must be priced: no undated or OpenRouter substitute.
    assert.throws(() => camelModelFor("claude-sonnet-4-5-20990101", platform), (e: unknown) => (e as { code?: string }).code === "model_price_unknown");
    assert.throws(() => camelModelFor("claude-unlisted-9", platform), (e: unknown) => (e as { code?: string }).code === "model_price_unknown");
    assert.throws(() => camelModelFor("claude-haiku-5-5", neither), (e: unknown) => (e as { code?: string }).code === "anthropic_key_required");
    const messages = eventsToMessages([
      ...SRC_EVENTS,
      { id: "sevt_b1", type: "user.message", content: [{ type: "text", text: "and order 43?" }], processed_at: "2026-10-03T00:01:00.000Z" },
      { id: "sevt_b2", type: "agent.custom_tool_use", name: "lookup_order", input: { id: "43" }, processed_at: "2026-10-03T00:01:01.000Z" },
    ]);
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "tool", "assistant", "user"]);
    assert.equal(messages[1]!.content.toolCalls?.[0]?.name, "lookup_order");
    assert.equal(messages[2]!.content.toolCallId, "sevt_a4");
  });

  it("reports usage in Anthropic's terms: uncached input_tokens, cache tokens apart, active_seconds from agent time", () => {
    const run = (usage: Partial<RunRecord["usage"]>, extra: Partial<RunRecord> = {}): RunRecord =>
      ({ id: "run_x", startedAt: 1_000, endedAt: 61_000, status: "completed", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0, ...usage }, ...extra }) as RunRecord;
    const usage = sumUsage([
      // camelRun's inputTokens include cache reads and writes (34,404 with 34,384 read, as the production test saw).
      run({ inputTokens: 34_404, cacheReadTokens: 34_384, outputTokens: 135, agentMs: 2_500, costUsd: 0.0123 }),
      run({ inputTokens: 33_756, cacheReadTokens: 27_990, cacheWriteTokens: 5_746, outputTokens: 10, agentMs: 1_250, webSearches: 2 }, { toolCalls: [{ id: "c1", name: "web_fetch", ok: true }] }),
      // A run from before agent time was metered has none: its wall-clock span is not agent time.
      run({ inputTokens: 5, outputTokens: 1 }, { startedAt: 0, endedAt: 4_000 }),
    ]);
    assert.equal(sumUsage([run({ agentMs: 2_500 }), run({ agentMs: 1_250 })]).active_seconds, 3.75);
    assert.deepEqual(usage, {
      active_seconds: null,
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 5_746 },
      cache_read_input_tokens: 62_374,
      input_tokens: 20 + 20 + 5,
      list_cost: { amount: "1", currency: "USD" },
      output_tokens: 146,
      server_tool_use: { web_fetch_requests: 1, web_search_requests: 2 },
    });
  });

  it("opens a model span while the model works, and closes it with an error when the run ends first", () => {
    const agent = { name: "a", model: { id: "mock/echo" }, tools: [], mcp_servers: [] };
    const run = (status: RunRecord["status"]): RunRecord =>
      ({ id: "run_1", startedAt: 1_000, endedAt: status === "running" ? undefined : 2_000, status, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 }, error: status === "failed" ? { code: "provider_error", message: "boom" } : null }) as unknown as RunRecord;
    const user: HistoryMessage = { seq: 7, runId: "run_1", role: "user", content: { text: "hi" }, createdAt: 1_100 };
    const working = buildSessionEvents({ history: [user], runs: [run("running")], pending: [], logged: [], agent, sessionId: "sesn_01X" });
    assert.deepEqual(working.map((e) => [e.type, e.id]), [
      ["session.status_running", "sevt_sr_run_1"],
      ["session.thread_status_running", "sevt_hr_run_1"],
      ["user.message", "sevt_u_run_1"],
      ["span.model_request_start", "sevt_ps7"],
    ]);
    // The answer, read later (the stream's next batch after `tail`), reuses the start id: no duplicate.
    const answer: HistoryMessage = { seq: 8, runId: "run_1", role: "assistant", content: { text: "hello", usage: { input: 3, output: 2, cacheRead: 10, cacheWrite: 0 }, stopReason: "stop" }, createdAt: 1_200 };
    const later = buildSessionEvents({ history: [answer], runs: [run("completed")], pending: [], logged: [], agent, sessionId: "sesn_01X", sinceMs: 0, tail: advanceTail(null, [user]) });
    assert.deepEqual(later.slice(0, 3).map((e) => e.id), ["sevt_ps7", "sevt_m8", "sevt_pe8"]);
    assert.deepEqual(later[2]!.model_usage, { cache_creation_input_tokens: 0, cache_read_input_tokens: 10, input_tokens: 3, output_tokens: 2 });
    const failed = buildSessionEvents({ history: [user], runs: [run("failed")], pending: [], logged: [], agent, sessionId: "sesn_01X" });
    assert.deepEqual(failed.map((e) => e.type), [
      "session.status_running", "session.thread_status_running", "user.message",
      "span.model_request_start", "span.model_request_end", "session.error",
      "session.thread_status_idle", "session.usage", "session.status_idle",
    ]);
    assert.equal(failed[4]!.is_error, true);
    assert.equal(failed[4]!.model_request_start_id, "sevt_ps7");
  });

  it("rejects requests without a camelRun key in Anthropic's error shape", async () => {
    const anon = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: "sk-ant-not-a-camelrun-key", maxRetries: 0 });
    await assert.rejects(anon.beta.agents.list(), (err: unknown) => err instanceof Anthropic.AuthenticationError);
    await assert.rejects(client.beta.agents.retrieve("agent_missing"), (err: unknown) => {
      assert.ok(err instanceof Anthropic.NotFoundError);
      assert.equal((err.error as { type?: string; error?: { type?: string } }).error?.type, "not_found_error");
      return true;
    });
  });

  let envId: string;
  let agentId: string;

  it("creates, versions, lists and archives agents and environments", async () => {
    const env = await client.beta.environments.create({ name: "default", config: { type: "cloud", networking: { type: "unrestricted" } } });
    assert.equal(env.type, "environment");
    assert.deepEqual(env.config, { networking: { type: "unrestricted" }, packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [], type: "packages" }, type: "cloud" });
    envId = env.id;

    const agent = await client.beta.agents.create({
      name: "Order helper",
      model: "mock/echo",
      system: "You are terse.",
      tools: [
        { type: "agent_toolset_20260401", default_config: { enabled: false }, configs: [{ name: "web_fetch", enabled: true, permission_policy: { type: "always_ask" } }] },
        { type: "custom", name: "lookup_order", description: "Look up an order", input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
      ],
      metadata: { owner: "tests" },
    });
    assert.match(agent.id, /^agent_01/);
    assert.equal(agent.version, 1);
    const toolset = agent.tools[0] as Anthropic.Beta.Agents.BetaManagedAgentsAgentToolset20260401;
    // configs as sent (resolved), not expanded to all eight tools: Anthropic's Terraform provider reads back the list it sent.
    assert.deepEqual(toolset.configs, [{ enabled: true, name: "web_fetch", permission_policy: { type: "always_ask" }, type: "web_fetch" }]);
    assert.deepEqual(toolset.default_config, { enabled: false, permission_policy: { type: "always_allow" } });
    agentId = agent.id;

    const updated = await client.beta.agents.update(agent.id, { version: 1, system: "You are very terse." });
    assert.equal(updated.version, 2);
    const unchanged = await client.beta.agents.update(agent.id, { system: "You are very terse." });
    assert.equal(unchanged.version, 2);
    await assert.rejects(client.beta.agents.update(agent.id, { version: 1, name: "stale" }), (err: unknown) => err instanceof Anthropic.APIError && err.status === 409);
    assert.equal((await client.beta.agents.retrieve(agent.id, { version: 1 })).system, "You are terse.");
    const versions: number[] = [];
    for await (const v of client.beta.agents.versions.list(agent.id)) versions.push(v.version);
    assert.deepEqual(versions, [2, 1]);

    const scratch = await client.beta.agents.create({ name: "scratch", model: "mock/echo" });
    assert.ok((await client.beta.agents.archive(scratch.id)).archived_at);
    const listed: string[] = [];
    for await (const a of client.beta.agents.list()) listed.push(a.id);
    assert.ok(listed.includes(agent.id) && !listed.includes(scratch.id));

    await assert.rejects(
      client.beta.agents.create({ name: "x", model: "mock/echo", skills: [{ type: "anthropic", skill_id: "pptx" }] }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /Not supported/.test(err.message),
    );
  });

  it("runs a session: stream, custom tool round trip, tool confirmation, and a matching event list", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId, title: "first", metadata: { ticket: "T-1" } });
    assert.match(session.id, /^sesn_01/);
    assert.equal(session.status, "idle");
    assert.equal(session.agent.version, 2);
    assert.equal(session.agent.system, "You are very terse.");

    // Turn 1: plain message.
    let stream = await client.beta.sessions.events.stream(session.id);
    const sent = await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello there" }] }] });
    assert.equal(sent.data?.[0]?.type, "user.message");
    const turn1 = await readUntilIdle(stream as never);
    // Anthropic's order: running before the user.message echo, a span around the model request, usage before idle.
    assert.deepEqual(turn1.map((e) => e.type), TEXT_TURN);
    const byType = (events: StreamEvent[], type: string) => events.find((e) => e.type === type)!;
    assert.equal(byType(turn1, "user.message").id, sent.data?.[0]?.id, "stream and send agree on the user.message id");
    assert.deepEqual((byType(turn1, "agent.message") as unknown as { content: unknown }).content, [{ text: "hello there", type: "text" }]);
    assert.equal(stopReason(turn1.at(-1)!), "end_turn");
    const threadRunning = byType(turn1, "session.thread_status_running") as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsSessionThreadStatusRunningEvent;
    assert.equal(threadRunning.agent_name, "Order helper");
    assert.equal(threadRunning.session_thread_id, `sthr_${session.id.slice("sesn_".length)}`);
    const threadIdle = byType(turn1, "session.thread_status_idle") as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsSessionThreadStatusIdleEvent;
    assert.equal(threadIdle.stop_reason.type, "end_turn");
    const spanStart = byType(turn1, "span.model_request_start");
    const spanEnd = byType(turn1, "span.model_request_end") as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsSpanModelRequestEndEvent;
    assert.equal(spanEnd.model_request_start_id, spanStart.id);
    assert.equal(spanEnd.is_error, false);
    assert.deepEqual(Object.keys(spanEnd.model_usage).sort(), ["cache_creation_input_tokens", "cache_read_input_tokens", "input_tokens", "output_tokens"]);
    assert.ok(spanEnd.model_usage.output_tokens > 0);
    const usage1 = byType(turn1, "session.usage") as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsSessionUsageEvent;
    assert.ok((usage1.usage.output_tokens ?? 0) >= spanEnd.model_usage.output_tokens);
    assert.equal(typeof usage1.usage.active_seconds, "number");

    // Turn 2: the model calls the client-executed custom tool; the session idles with requires_action.
    stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: 'check [CALL:lookup_order {"id":"42"}]' }] }],
    });
    const turn2a = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "requires_action");
    const toolUse = turn2a.find((e) => e.type === "agent.custom_tool_use") as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsAgentCustomToolUseEvent;
    assert.ok(toolUse, JSON.stringify(turn2a));
    // As at Anthropic: the span closes before the tool use, and the pause is thread idle, usage, session idle.
    assert.deepEqual(turn2a.map((e) => e.type).slice(-6), [
      "span.model_request_start", "span.model_request_end", "agent.custom_tool_use",
      "session.thread_status_idle", "session.usage", "session.status_idle",
    ]);
    assert.equal(toolUse.name, "lookup_order");
    assert.deepEqual(toolUse.input, { id: "42" });
    assert.deepEqual((turn2a.at(-1)!.stop_reason as { event_ids: string[] }).event_ids, [toolUse.id]);
    assert.equal((await client.beta.sessions.retrieve(session.id)).status, "idle");

    stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: toolUse.id, content: [{ type: "text", text: "order 42 shipped" }] }],
    });
    const turn2b = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "end_turn");
    const types2b = turn2b.map((e) => e.type);
    assert.deepEqual(types2b, [
      "user.custom_tool_result", "session.status_running", "session.thread_status_running",
      "span.model_request_start", "agent.message", "span.model_request_end",
      "session.thread_status_idle", "session.usage", "session.status_idle",
    ]);
    const reply = turn2b.find((e) => e.type === "agent.message") as unknown as { content: Array<{ text: string }> };
    assert.match(reply.content[0]!.text, /order 42 shipped/);

    // Turn 3: an always_ask toolset tool pauses for user.tool_confirmation; deny it with a message the model sees.
    stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: 'fetch [CALL:web_fetch {"url":"https://example.com"}]' }] }],
    });
    const turn3a = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "requires_action");
    const fetchUse = turn3a.find((e) => e.type === "agent.tool_use") as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsAgentToolUseEvent;
    assert.ok(fetchUse, JSON.stringify(turn3a));
    assert.equal(fetchUse.name, "web_fetch");
    assert.equal(fetchUse.evaluated_permission, "ask");
    stream = await client.beta.sessions.events.stream(session.id);
    const confirm = await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.tool_confirmation", tool_use_id: fetchUse.id, result: "deny", deny_message: "not now" }],
    });
    assert.equal(confirm.data?.[0]?.type, "user.tool_confirmation");
    const turn3b = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "end_turn");
    const denied = turn3b.find((e) => e.type === "agent.tool_result") as unknown as { is_error?: boolean; tool_use_id: string };
    assert.ok(denied, JSON.stringify(turn3b.map((e) => e.type)));
    assert.equal(denied.tool_use_id, fetchUse.id);
    assert.equal(denied.is_error, true);
    const afterDeny = turn3b.find((e) => e.type === "agent.message") as unknown as { content: Array<{ text: string }> };
    assert.match(afterDeny.content[0]!.text, /not now/, "deny_message reaches the model");

    // The persisted list carries the same ids, in order, and filters by type.
    const all: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id, { limit: 5 })) all.push(ev as StreamEvent);
    const ids = all.map((e) => e.id);
    for (const ev of [...turn1, ...turn2a, ...turn2b, ...turn3a, ...turn3b]) assert.ok(ids.includes(ev.id), `listed events include ${ev.type} ${ev.id}`);
    assert.equal(new Set(ids).size, ids.length, "no duplicate ids");
    // Every turn was streamed from before its send to its stop: together they are the whole list, in its order.
    assertStreamIsHistory([...turn1, ...turn2a, ...turn2b, ...turn3a, ...turn3b], all, true);
    assert.deepEqual(all.slice(0, TEXT_TURN.length).map((e) => e.type), TEXT_TURN, "the list has the stream's sequence");
    assert.deepEqual(all.slice(0, TEXT_TURN.length).map((e) => e.id), turn1.map((e) => e.id), "and the same ids");
    assert.equal(all.at(-1)!.type, "session.status_idle");
    assert.ok(all.some((e) => e.type === "user.tool_confirmation" && e.result === "deny"));
    const onlyMessages: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id, { types: ["agent.message"] })) onlyMessages.push(ev as StreamEvent);
    assert.ok(onlyMessages.length >= 3 && onlyMessages.every((e) => e.type === "agent.message"));

    const final = await client.beta.sessions.retrieve(session.id);
    assert.equal(final.status, "idle");
    assert.equal(final.title, "first");
    assert.deepEqual(final.metadata, { ticket: "T-1" });
    assert.ok((final.usage.output_tokens ?? 0) > 0);

    // Behind the facade it is an ordinary camelRun agent.
    const camel = await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    assert.equal(camel.status, 200);
    const camelState = (await camel.json()) as { model: string; approvalRequired: string[]; tools: Array<{ name: string; client?: boolean }> };
    assert.equal(camelState.model, "mock/echo");
    assert.deepEqual(camelState.approvalRequired, ["web_fetch"]);
    assert.deepEqual(camelState.tools.map((t) => [t.name, t.client]), [["lookup_order", true]]);

    const sessions: string[] = [];
    for await (const s of client.beta.sessions.list({ agent_id: agentId })) sessions.push(s.id);
    assert.deepEqual(sessions, [session.id]);
    assert.equal((await client.beta.sessions.archive(session.id)).archived_at !== null, true);
    assert.deepEqual(await client.beta.sessions.delete(session.id), { id: session.id, type: "session_deleted" });
    assert.equal((await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).status, 404);
  });

  it("streams two tool calls in one turn exactly as the event list has them, on one stream and on a stream per stage", async () => {
    // The "Node.js migration review" shape: the model calls a client tool, then after its result calls it again.
    const prompt = 'review [CALL:lookup_order {"id":"node-upgrade-entry"}] [CALL:lookup_order {"id":"release-rwg-schedule-rev6"}]';
    const result = (id: string, text: string) => ({ type: "user.custom_tool_result" as const, custom_tool_use_id: id, content: [{ type: "text" as const, text }] });
    const waitTool = async (stream: unknown, n = 1) => {
      const events = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "requires_action");
      const uses = events.filter((e) => e.type === "agent.custom_tool_use");
      assert.equal(uses.length, n, `the stream sent the tool use its stop names: ${JSON.stringify(events.map((e) => e.type))}`);
      assert.deepEqual((events.at(-1)!.stop_reason as { event_ids: string[] }).event_ids, [uses.at(-1)!.id]);
      return { events, use: uses.at(-1)! };
    };
    const list = async (id: string) => {
      const out: StreamEvent[] = [];
      for await (const ev of client.beta.sessions.events.list(id)) out.push(ev as StreamEvent);
      return out;
    };

    // One stream, kept open across both stops (the SDK's loop when it answers tools inline).
    const one = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(one.id);
    const iter = (stream as unknown as AsyncIterable<StreamEvent>)[Symbol.asyncIterator]();
    const timer = setTimeout(() => stream.controller.abort(), 30_000);
    const until = async (stop: string) => {
      const out: StreamEvent[] = [];
      for (;;) {
        const { value, done } = await iter.next();
        assert.ok(!done, `stream ended before ${stop}: ${JSON.stringify(out.map((e) => e.type))}`);
        out.push(value);
        if (value.type === "session.status_idle" && stopReason(value) === stop) return out;
      }
    };
    const toolStage = async () => {
      const events = await until("requires_action");
      const use = events.filter((e) => e.type === "agent.custom_tool_use").at(-1);
      assert.ok(use, `the stream sent the tool use its stop names: ${JSON.stringify(events.map((e) => e.type))}`);
      assert.deepEqual((events.at(-1)!.stop_reason as { event_ids: string[] }).event_ids, [use.id]);
      return { events, use };
    };
    await client.beta.sessions.events.send(one.id, { events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] });
    const first = await toolStage();
    await client.beta.sessions.events.send(one.id, { events: [result(first.use.id!, "entry")] });
    const second = await toolStage();
    await client.beta.sessions.events.send(one.id, { events: [result(second.use.id!, "schedule")] });
    const end = await until("end_turn");
    clearTimeout(timer);
    stream.controller.abort();
    assertStreamIsHistory([...first.events, ...second.events, ...end], await list(one.id), true);

    // A new stream per stage, opened before each send (the benchmark client).
    const per = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    let s = await client.beta.sessions.events.stream(per.id);
    await client.beta.sessions.events.send(per.id, { events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] });
    const a = await waitTool(s);
    s = await client.beta.sessions.events.stream(per.id);
    await client.beta.sessions.events.send(per.id, { events: [result(a.use.id!, "entry")] });
    const b = await waitTool(s);
    s = await client.beta.sessions.events.stream(per.id);
    await client.beta.sessions.events.send(per.id, { events: [result(b.use.id!, "schedule")] });
    const c = await readUntilIdle(s as never, (ev) => stopReason(ev) === "end_turn");
    assert.deepEqual(b.events.map((e) => e.type), [
      "user.custom_tool_result", "session.status_running", "session.thread_status_running",
      "span.model_request_start", "span.model_request_end", "agent.custom_tool_use",
      "session.thread_status_idle", "session.usage", "session.status_idle",
    ]);
    assertStreamIsHistory([...a.events, ...b.events, ...c], await list(per.id), true);
  });

  it("interrupts a running turn", async () => {
    const session = await client.beta.sessions.create({ agent: { type: "agent", id: agentId, version: 1 }, environment_id: envId });
    assert.equal(session.agent.version, 1);
    const stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: 'wait [CALL:lookup_order {"id":"7"}]' }] }],
    });
    const waiting = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "requires_action");
    assert.ok(waiting.some((e) => e.type === "agent.custom_tool_use"));
    const sent = await client.beta.sessions.events.send(session.id, { events: [{ type: "user.interrupt" }] });
    assert.equal(sent.data?.[0]?.type, "user.interrupt");
    const listed: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id)) listed.push(ev as StreamEvent);
    assert.ok(listed.some((e) => e.type === "user.interrupt"));
    assertStreamIsHistory(waiting, listed);
    assert.equal((await client.beta.sessions.retrieve(session.id)).status, "idle");
    await assert.rejects(
      client.beta.sessions.events.send(session.id, { events: [{ type: "user.custom_tool_result", custom_tool_use_id: (waiting.find((e) => e.type === "agent.custom_tool_use")!).id!, content: [] }] }),
      (err: unknown) => err instanceof Anthropic.BadRequestError,
    );
  });

  it("replaces a session's tools and MCP servers session-locally, idle only, and refuses unknown update fields", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const update = (body: unknown) =>
      fetch(`${workerUrl}/anthropic/v1/sessions/${session.id}`, {
        method: "POST",
        headers: { "x-api-key": tenantKey, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const camelState = async () =>
      (await (await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as {
        tools: Array<{ name: string }>;
        approvalRequired: string[];
        builtins: string[];
        mcpServers: Array<{ name: string }>;
      };

    // As at Anthropic: an unknown field (top level or in agent) is a 400, and nothing changes.
    for (const [body, field] of [[{ audit_unknown_field: true }, "audit_unknown_field"], [{ agent: { system: "x" } }, "agent.system"]] as const) {
      const res = await update(body);
      assert.equal(res.status, 400, field);
      const err = (await res.json()) as { type: string; error: { type: string; message: string } };
      assert.equal(err.type, "error");
      assert.equal(err.error.type, "invalid_request_error");
      assert.equal(err.error.message, `Failed to parse request body: unknown field "${field}"`);
    }

    // Replacing the tool list: the response, a later read and the camelRun agent all have only the new tool.
    const fixture = { type: "custom", name: "lookup_fixture", description: "Look up a fixture.", input_schema: { type: "object", properties: {}, additionalProperties: false } };
    const replaced = await update({ agent: { tools: [fixture] } });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    const body = (await replaced.json()) as { agent: { tools: Array<{ name?: string; type: string }>; version: number } };
    assert.deepEqual(body.agent.tools.map((t) => [t.type, t.name]), [["custom", "lookup_fixture"]]);
    assert.deepEqual((await client.beta.sessions.retrieve(session.id)).agent.tools.map((t) => (t as { name?: string }).name), ["lookup_fixture"]);
    let camel = await camelState();
    assert.deepEqual(camel.tools.map((t) => t.name), ["lookup_fixture"]);
    assert.deepEqual(camel.builtins, [], "the agent toolset is gone with the full replacement");
    assert.deepEqual(camel.approvalRequired, []);
    // Session-local: the agent object is unchanged.
    assert.ok((await client.beta.agents.retrieve(agentId)).tools.some((t) => (t as { name?: string }).name === "lookup_order"));

    // The next turn uses the new tool list.
    let stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "go [CALL:lookup_fixture {}]" }] }] });
    const waiting = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "requires_action");
    const use = waiting.find((e) => e.type === "agent.custom_tool_use") as unknown as { id: string; name: string };
    assert.equal(use.name, "lookup_fixture");
    // A call is waiting on the client: camelRun refuses the update rather than continue the paused turn with new tools.
    const busy = await update({ agent: { tools: [] } });
    assert.equal(busy.status, 400);
    assert.match(((await busy.json()) as { error: { message: string } }).error.message, /waiting for a custom tool result/);
    stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.custom_tool_result", custom_tool_use_id: use.id, content: [{ type: "text", text: "F-1" }] }] });
    await readUntilIdle(stream as never, (ev) => stopReason(ev) === "end_turn");

    // MCP servers and their toolset, with the always_ask default re-derived for the session.
    const withMcp = await update({
      agent: {
        mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example.net/sse" }],
        tools: [fixture, { type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "search", permission_policy: { type: "always_allow" } }] }],
      },
    });
    assert.equal(withMcp.status, 200, await withMcp.clone().text());
    camel = await camelState();
    assert.deepEqual(camel.mcpServers.map((m) => m.name), ["docs"]);
    assert.deepEqual(camel.approvalRequired, ["docs__*", "!docs__search"]);
    // A toolset naming a server the update does not have is refused, as on agent create.
    const orphan = await update({ agent: { mcp_servers: [] } });
    assert.equal(orphan.status, 400);
  });

  it("keeps past events exactly as they were when an update removes the tool they used (#1447)", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    let stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: 'check [CALL:lookup_order {"id":"7"}]' }] }],
    });
    const waiting = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "requires_action");
    const use = waiting.find((e) => e.type === "agent.custom_tool_use")!;
    stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: use.id as string, content: [{ type: "text", text: "order 7 shipped" }] }],
    });
    await readUntilIdle(stream as never, (ev) => stopReason(ev) === "end_turn");
    const list = async () => {
      const out: StreamEvent[] = [];
      for await (const ev of client.beta.sessions.events.list(session.id)) out.push(ev as StreamEvent);
      return out;
    };
    const ofCall = (events: StreamEvent[]) =>
      events.filter((e) => e.id === use.id || (e as { custom_tool_use_id?: unknown }).custom_tool_use_id === use.id || (e as { tool_use_id?: unknown }).tool_use_id === use.id);
    const before = await list();
    assert.deepEqual(ofCall(before).map((e) => e.type), ["agent.custom_tool_use", "user.custom_tool_result"]);

    // Removing the custom tool (twice: the second update has no new message behind it) changes no earlier event.
    await client.beta.sessions.update(session.id, { agent: { tools: [] } } as never);
    await client.beta.sessions.update(session.id, { agent: { tools: [{ type: "agent_toolset_20260401" }] } } as never);
    const after = await list();
    assert.deepEqual(after.filter((e) => e.type !== "session.updated"), before);
    assert.deepEqual(ofCall(after), ofCall(before));

    // A later turn, under the new tools, leaves the earlier call as it was.
    stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "plain turn" }] }] });
    await readUntilIdle(stream as never, (ev) => stopReason(ev) === "end_turn");
    assert.deepEqual(ofCall(await list()), ofCall(before));
  });

  it("emits session.updated with only the changed fields, live and in the event list, between the turns around it", async () => {
    const budget = { type: "limit", max_list_cost: { amount: "500", currency: "USD" } } as const;
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId, title: "before", metadata: { keep: "1", drop: "2" }, budget } as never);
    const send = (text: string) => client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });

    // Turn 1, then one connection open across the updates and turn 2.
    let stream = await client.beta.sessions.events.stream(session.id);
    await send("turn one");
    const turn1 = await readUntilIdle(stream as never);
    stream = await client.beta.sessions.events.stream(session.id);
    const live = stream as unknown as AsyncIterable<StreamEvent> & { controller: AbortController };
    const iter = live[Symbol.asyncIterator]();
    const streamed: StreamEvent[] = [];
    /** The next event the stream sends that `done` accepts, within `ms` (an idle session's stream polls every 30 s). */
    const nextEvent = async (done: (ev: StreamEvent) => boolean, ms = 10_000): Promise<StreamEvent> => {
      const timer = setTimeout(() => live.controller.abort(), ms);
      try {
        for (;;) {
          const r = await iter.next();
          assert.ok(!r.done, `stream ended while waiting: ${JSON.stringify(streamed.map((e) => e.type))}`);
          streamed.push(r.value);
          if (done(r.value)) return r.value;
        }
      } finally {
        clearTimeout(timer);
      }
    };
    const isUpdate = (ev: StreamEvent) => ev.type === "session.updated";

    // Title changed and metadata patched: both fields, the metadata as the full bag after the patch.
    const s1 = await client.beta.sessions.update(session.id, { title: "after", metadata: { drop: null, add: "3" } });
    const e1 = await nextEvent(isUpdate);
    assert.match(String(e1.id), /^sevt_g01[0-9A-Za-z]{22}$/);
    assert.deepEqual(e1, { id: e1.id, processed_at: s1.updated_at, type: "session.updated", title: "after", metadata: { keep: "1", add: "3" } });

    // An update that changes nothing emits nothing (the next event the stream sends is the following update's).
    await client.beta.sessions.update(session.id, { title: "after", metadata: { add: "3" } });
    // Budget removed: `budget: null`, nothing else.
    const s2 = await client.beta.sessions.update(session.id, { budget: null });
    const e2 = await nextEvent(isUpdate);
    assert.deepEqual(e2, { id: e2.id, processed_at: s2.updated_at, type: "session.updated", budget: null });

    // Metadata cleared to empty: an event, without `metadata` (Managed Agents leaves a bag cleared to empty out).
    const s3 = await client.beta.sessions.update(session.id, { metadata: { keep: null, add: null } });
    const e3 = await nextEvent(isUpdate);
    assert.deepEqual(e3, { id: e3.id, processed_at: s3.updated_at, type: "session.updated" });

    // Tools replaced: the full session agent after the update, as a session read shows it, not a diff.
    const fixture = { type: "custom", name: "lookup_fixture", description: "Look up a fixture.", input_schema: { type: "object", properties: {} } };
    const s4 = await client.beta.sessions.update(session.id, { agent: { tools: [fixture] } } as never);
    const e4 = await nextEvent(isUpdate);
    assert.deepEqual(e4, { id: e4.id, processed_at: s4.updated_at, type: "session.updated", agent: s4.agent });
    assert.deepEqual((e4.agent as { tools: Array<{ name: string }> }).tools.map((t) => t.name), ["lookup_fixture"]);
    assert.equal(new Set([e1.id, e2.id, e3.id, e4.id]).size, 4);

    // Turn 2 on the same connection: the updates came before it.
    await send("turn two");
    await nextEvent((ev) => ev.type === "session.status_idle", 20_000);
    live.controller.abort();
    const updates = [e1, e2, e3, e4].map((e) => e.id);
    assert.deepEqual(streamed.map((e) => e.type), [...Array(4).fill("session.updated"), ...TEXT_TURN]);

    // The event list: turn 1, the four updates in order with the same ids and bodies, turn 2.
    const listed: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id)) listed.push(ev as StreamEvent);
    assert.deepEqual(listed.map((e) => e.type), [...TEXT_TURN, ...Array(4).fill("session.updated"), ...TEXT_TURN]);
    assert.deepEqual(listed.slice(0, TEXT_TURN.length).map((e) => e.id), turn1.map((e) => e.id));
    assert.deepEqual(listed.filter(isUpdate), [e1, e2, e3, e4]);
    assertStreamIsHistory(streamed, listed);
    const onlyUpdates: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id, { types: ["session.updated"] })) onlyUpdates.push(ev as StreamEvent);
    assert.deepEqual(onlyUpdates.map((e) => e.id), updates);
  });

  it("spends a session budget once: every earlier turn counts, and a turn queued behind another sees what it spent (#1439)", async () => {
    type Run = { id: string; status: string; prompt?: string; error?: { code?: string; message?: string } | null; usage: { costUsd: number } };
    const budget = (cents: number) => ({ type: "limit", max_list_cost: { amount: String(cents), currency: "USD" } }) as const;
    const open = async (cents: number) =>
      (await client.beta.sessions.create({ agent: agentId, environment_id: envId, budget: budget(cents) } as never)) as unknown as { id: string; camelrun_agent_key: string };
    const native = async (key: string, path = "", init?: RequestInit) => {
      const res = await fetch(`${workerUrl}/v2/agents/${key}/runs${path}`, {
        ...init,
        headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      });
      assert.equal(res.status, 200, await res.clone().text());
      return res.json();
    };
    /** The session agent's runs (the newest 64 finished ones and any open), oldest first, once none is open. */
    const settled = async (key: string, count: number): Promise<Run[]> => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const { runs } = (await native(key)) as { runs: Run[] };
        if (runs.length >= Math.min(count, 64) && runs.every((r) => !["queued", "running", "input_required"].includes(r.status))) return runs;
        assert.ok(Date.now() < deadline, `runs did not settle: ${JSON.stringify(runs.map((r) => r.status))}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const message = (text: string) => ({ type: "user.message" as const, content: [{ type: "text" as const, text }] });
    /** A turn refused for the budget: failed before any model call, so nothing spent. */
    const refused = (run: Run | undefined) => {
      assert.equal(run?.status, "failed", JSON.stringify(run));
      assert.equal(run?.error?.code, "spend_limit_exceeded", JSON.stringify(run));
      assert.match(run?.error?.message ?? "", /\(\$0\.000000 >= \$0\.000000\)/, "stopped before the first model call");
      assert.equal(run?.usage.costUsd, 0);
    };
    // A run's cost is the mock's [COST] plus a little agent time, so each turn spends at least what it names.

    // 65 finished turns against $1: one at $0.50, then 64 at 1/128 dollar. The 64 newest alone sum to $0.50.
    const long = await open(100);
    await client.beta.sessions.events.send(long.id, { events: [message("[COST:0.5] first")] });
    await settled(long.camelrun_agent_key, 1);
    for (let i = 0; i < 64; i++) {
      const run = (await native(long.camelrun_agent_key, "", { method: "POST", body: JSON.stringify({ prompt: `[COST:0.0078125] turn ${i}`, wait: true }) })) as Run;
      assert.equal(run.status, "completed", JSON.stringify(run));
    }
    await client.beta.sessions.events.send(long.id, { events: [message("[COST:0.5] one too many")] });
    const longRuns = await settled(long.camelrun_agent_key, 66);
    refused(longRuns.at(-1));
    assert.ok((longRuns.at(-2)?.usage.costUsd ?? 0) >= 0.0078125, "the turns before it were billed");

    // Two turns queued against the last $0.25: the first spends it while the second waits, so the second gets nothing.
    const queued = await open(25);
    await client.beta.sessions.events.send(queued.id, { events: [message("[COST:0.25] [DELAY:1500] first"), message("[COST:0.25] second")] });
    const queuedRuns = await settled(queued.camelrun_agent_key, 2);
    // The first turn's model call finishes and is billed, a few micros of agent time past the budget at most.
    assert.ok(queuedRuns[0]!.usage.costUsd >= 0.25, JSON.stringify(queuedRuns[0]));
    refused(queuedRuns[1]);

    // An outcome queued behind a turn that spends the rest: the same.
    const outcome = await open(25);
    await client.beta.sessions.events.send(outcome.id, { events: [message("[COST:0.25] [DELAY:1500] first")] });
    await client.beta.sessions.events.send(outcome.id, {
      events: [{ type: "user.define_outcome", description: "[COST:0.25] Write a haiku", rubric: { type: "text", content: "Three lines." }, max_iterations: 1 } as never],
    });
    const outcomeRuns = await settled(outcome.camelrun_agent_key, 2);
    assert.ok(outcomeRuns[0]!.usage.costUsd >= 0.25, JSON.stringify(outcomeRuns[0]));
    refused(outcomeRuns[1]);
  });

  it("streams agent.message previews (event_start, event_delta) only when asked, and leaves the buffered message and history unchanged", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    // Two connections on the same session: one opts in, one does not.
    const withDeltas = await client.beta.sessions.events.stream(session.id, { event_deltas: ["agent.message"] });
    const plain = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "count to five, slowly" }] }] });
    const [a, b] = await Promise.all([readUntilIdle(withDeltas as never), readUntilIdle(plain as never)]);

    const message = a.find((e) => e.type === "agent.message") as StreamEvent & { content: Array<{ text: string }> };
    assert.ok(message, JSON.stringify(a.map((e) => e.type)));
    const starts = a.filter((e) => e.type === "event_start") as Array<StreamEvent & { event: { id: string; type: string } }>;
    const deltas = a.filter((e) => e.type === "event_delta") as Array<StreamEvent & { event_id: string; delta: { type: string; index: number; content: { type: string; text: string } } }>;
    assert.equal(starts.length, 1, "one event_start per previewed message");
    assert.deepEqual(starts[0]!.event, { id: message.id, type: "agent.message" });
    assert.ok(deltas.length >= 1, "at least one delta");
    for (const d of deltas) {
      assert.equal(d.event_id, message.id);
      assert.equal(d.delta.type, "content_delta");
      assert.equal(d.delta.index, 0);
      assert.equal(d.delta.content.type, "text");
      assert.equal("id" in d || "processed_at" in d, false, "previews carry no id or processed_at of their own");
    }
    const order = a.map((e) => e.type);
    assert.ok(order.indexOf("span.model_request_start") < order.indexOf("event_start"));
    assert.ok(order.indexOf("event_start") < order.indexOf("event_delta"));
    assert.ok(order.lastIndexOf("event_delta") < order.indexOf("agent.message"), "the buffered message is the last thing sent for its id");
    assert.ok(message.content[0]!.text.startsWith(deltas.map((d) => d.delta.content.text).join("")), "the deltas are a prefix of the message");

    // Without the opt-in: Anthropic's plain sequence, and the identical buffered message.
    assert.deepEqual(b.map((e) => e.type), TEXT_TURN);
    assert.deepEqual(b.find((e) => e.type === "agent.message"), message);
    // Previews are never stored; the listed message is the streamed one.
    const listed: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(session.id)) listed.push(ev as StreamEvent);
    assert.ok(!listed.some((e) => e.type === "event_start" || e.type === "event_delta"));
    assert.deepEqual(listed.map((e) => e.id), b.map((e) => e.id));
    assertStreamIsHistory(a, listed, true);
    assertStreamIsHistory(b, listed, true);
    assert.deepEqual(listed.find((e) => e.type === "agent.message"), message);

    // The thread stream takes the same parameter; only agent.message and agent.thinking are accepted.
    await assert.rejects(
      client.beta.sessions.events.stream(session.id, { event_deltas: ["agent.tool_use" as never] }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /event_deltas/.test(err.message),
    );
    const thinkingOnly = await client.beta.sessions.events.stream(session.id, { event_deltas: ["agent.thinking"] });
    thinkingOnly.controller.abort();
  });

  it("sends a request-id on every response, success and error, and names the camelRun agent and run", async () => {
    const listed = await client.beta.agents.list().withResponse();
    assert.match(listed.request_id ?? "", /^req_cr_[0-9a-f]{24}$/);
    const created = await client.beta.environments.create({ name: "rid" }).withResponse();
    assert.match(created.request_id ?? "", /^req_cr_/);
    assert.notEqual(created.request_id, listed.request_id);
    // An error's header and body name the same id.
    const res = await fetch(`${workerUrl}/anthropic/v1/agents/agent_missing`, { headers: { "x-api-key": tenantKey } });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { request_id: string };
    assert.equal(res.headers.get("request-id"), body.request_id);
    await assert.rejects(client.beta.agents.retrieve("agent_missing"), (err: unknown) => {
      assert.ok(err instanceof Anthropic.NotFoundError);
      assert.match(err.requestID ?? "", /^req_cr_/);
      return true;
    });

    // Tracing: the session names its camelRun agent; a send names the run it started.
    const session = (await client.beta.sessions.create({ agent: agentId, environment_id: envId })) as Anthropic.Beta.Sessions.BetaManagedAgentsSession & {
      camelrun_agent_id: string;
      camelrun_agent_key: string;
    };
    assert.match(session.camelrun_agent_id, /^agt_/);
    assert.equal(session.camelrun_agent_key, `cma_${session.id}`);
    const stream = await client.beta.sessions.events.stream(session.id);
    const sent = await client.beta.sessions.events
      .send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "trace me" }] }] })
      .withResponse();
    assert.match(sent.request_id ?? "", /^req_cr_/);
    assert.equal(sent.response.headers.get("x-camelrun-agent-id"), session.camelrun_agent_id);
    const runId = sent.response.headers.get("x-camelrun-run-id");
    assert.match(runId ?? "", /^run_/);
    assert.equal(sent.data.data?.[0]?.id, `sevt_u_${runId}`);
    await readUntilIdle(stream as never);
    const run = await fetch(`${workerUrl}/v2/agents/${session.camelrun_agent_key}/runs/${runId}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    assert.equal(run.status, 200);
  });

  it("lists the session's primary thread and serves its events and stream", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "thread" }] }] });
    await readUntilIdle(stream as never);
    const threads: Anthropic.Beta.Sessions.BetaManagedAgentsSessionThread[] = [];
    const beforeList = Date.now();
    for await (const t of client.beta.sessions.threads.list(session.id)) threads.push(t);
    assert.equal(threads.length, 1);
    const thread = threads[0]!;
    assert.equal(thread.id, `sthr_${session.id.slice("sesn_".length)}`);
    assert.equal(thread.type, "session_thread");
    assert.equal(thread.parent_thread_id, null);
    assert.equal(thread.session_id, session.id);
    assert.equal(thread.status, "idle");
    assert.equal((thread.agent as { name?: string }).name, "Order helper");
    // duration_seconds is read-time dependent (now - created_at): equal otherwise, each duration bounded by the clock.
    assertSameThreadReads([thread, await client.beta.sessions.threads.retrieve(thread.id, { session_id: session.id })], beforeList, Date.now());
    const none: unknown[] = [];
    for await (const t of client.beta.sessions.threads.list(session.id, { statuses: ["running"] })) none.push(t);
    assert.equal(none.length, 0);
    const sessionEvents: string[] = [];
    for await (const e of client.beta.sessions.events.list(session.id)) sessionEvents.push(e.id);
    const threadEvents: string[] = [];
    for await (const e of client.beta.sessions.threads.events.list(thread.id, { session_id: session.id })) threadEvents.push((e as { id: string }).id);
    assert.deepEqual(threadEvents, sessionEvents);
    const threadStream = await client.beta.sessions.threads.events.stream(thread.id, { session_id: session.id, event_deltas: ["agent.message"] });
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "again" }] }] });
    const turn = await readUntilIdle(threadStream as never);
    assert.ok(turn.some((e) => e.type === "event_delta"));
    const threadListed: StreamEvent[] = [];
    for await (const e of client.beta.sessions.threads.events.list(thread.id, { session_id: session.id })) threadListed.push(e as StreamEvent);
    assertStreamIsHistory(turn, threadListed);
    await assert.rejects(client.beta.sessions.threads.retrieve("sthr_other", { session_id: session.id }), (err: unknown) => err instanceof Anthropic.NotFoundError);
    await assert.rejects(client.beta.sessions.threads.archive(thread.id, { session_id: session.id }), (err: unknown) => err instanceof Anthropic.BadRequestError);
  });

  it("answers a 400 when the session's model takes no images", async () => {
    const textOnly = await client.beta.agents.create({ name: "Text only", model: "openai/o3-mini" });
    const session = await client.beta.sessions.create({ agent: textOnly.id, environment_id: envId });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await assert.rejects(
      client.beta.sessions.events.send(session.id, {
        events: [{ type: "user.message", content: [{ type: "text", text: "what colour?" }, { type: "image", source: { type: "base64", media_type: "image/png", data: png } }] }],
      }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /does not accept image input/.test(err.message),
    );
    await assert.rejects(
      client.beta.sessions.events.send(session.id, {
        events: [{ type: "user.message", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "x" } } as never] }],
      }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /'document' content blocks/.test(err.message),
    );
  });

  // Side-by-side finding 2026-12-01: with file tools off by default and only `read` on, Anthropic's agent had no write
  // tool while camelRun's (whole `files` suite) called `write` and created the file.
  it("gives the agent only the toolset tools that are enabled: a read-only agent has no write tool", async () => {
    const env = await client.beta.environments.create({ name: "tools-open", config: { type: "cloud", networking: { type: "unrestricted" } } });
    const camelState = async (sessionId: string) =>
      (await (await fetch(`${workerUrl}/v2/agents/cma_${sessionId}`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as {
        builtins: string[];
        builtinTools?: string[];
        network?: unknown;
      };
    const toolUses = async (sessionId: string, text: string) => {
      const stream = await client.beta.sessions.events.stream(sessionId);
      await client.beta.sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
      const turn = await readUntilIdle(stream as never, (ev) => stopReason(ev) === "end_turn");
      return turn.filter((e) => e.type === "agent.tool_use").map((e) => e.name as string);
    };

    const readOnly = await client.beta.agents.create({
      name: "read only",
      model: "mock/echo",
      tools: [{ type: "agent_toolset_20260401", default_config: { enabled: false }, configs: [{ name: "read", enabled: true }] }],
    });
    const ro = await client.beta.sessions.create({ agent: readOnly.id, environment_id: env.id });
    const roState = await camelState(ro.id);
    assert.deepEqual(roState.builtins, ["files"]);
    assert.deepEqual([...(roState.builtinTools ?? [])].sort(), ["read", "repo_diff", "repo_history", "view_image"]);
    assert.equal(roState.network, undefined, "unrestricted networking keeps today's behaviour");
    // The mock model calls a tool only when it is in the tool list the model was given.
    assert.deepEqual(await toolUses(ro.id, '[CALL:write {"path":"probe.txt","content":"x"}]'), [], "write does not exist for the model");
    assert.deepEqual(await toolUses(ro.id, '[CALL:edit {"path":"probe.txt","oldText":"a","newText":"b"}]'), []);
    assert.deepEqual(await toolUses(ro.id, '[CALL:delete_file {"path":"probe.txt"}]'), [], "nor does camelRun's delete_file");
    assert.deepEqual(await toolUses(ro.id, '[CALL:bash {"command":"echo hi > probe.txt"}]'), []);
    assert.deepEqual(await toolUses(ro.id, '[CALL:read {"path":"probe.txt"}]'), ["read"], "the enabled tool is there");

    // The same probe with write enabled does call it, so the empty lists above are the tool list, not the probe.
    const writer = await client.beta.agents.create({
      name: "read and write",
      model: "mock/echo",
      tools: [{ type: "agent_toolset_20260401", default_config: { enabled: false }, configs: [{ name: "read", enabled: true }, { name: "write", enabled: true }] }],
    });
    const rw = await client.beta.sessions.create({ agent: writer.id, environment_id: env.id });
    assert.deepEqual([...((await camelState(rw.id)).builtinTools ?? [])].sort(), [
      "delete_file", "read", "repo_checkpoint", "repo_diff", "repo_history", "repo_restore", "view_image", "write",
    ]);
    assert.deepEqual(await toolUses(rw.id, '[CALL:write {"path":"probe.txt","content":"x"}]'), ["write"]);

    // A per-tool `enabled: false` under an enabled default removes just that tool.
    const noBash = await client.beta.agents.create({
      name: "no bash",
      model: "mock/echo",
      tools: [{ type: "agent_toolset_20260401", configs: [{ name: "bash", enabled: false }, { name: "web_search", enabled: false }] }],
    });
    const nb = await client.beta.sessions.create({ agent: noBash.id, environment_id: env.id });
    const nbState = await camelState(nb.id);
    assert.deepEqual([...nbState.builtins].sort(), ["files", "web_fetch"]);
    assert.ok(!nbState.builtinTools!.includes("bash") && !nbState.builtinTools!.includes("web_search"));
    assert.ok(["read", "write", "edit", "list_files", "grep_files", "web_fetch"].every((t) => nbState.builtinTools!.includes(t)));
    assert.deepEqual(await toolUses(nb.id, '[CALL:bash {"command":"id"}]'), []);

    // Options camelRun cannot honour are refused, never accepted and ignored (the web tools' options: web-tool-options.test.ts).
    for (const configs of [
      [{ name: "bash", permission_policy: { type: "auto" } }],
    ]) {
      await assert.rejects(
        client.beta.agents.create({ name: "x", model: "mock/echo", tools: [{ type: "agent_toolset_20260401", configs } as never] }),
        (err: unknown) => err instanceof Anthropic.BadRequestError && /not supported/.test(err.message),
        JSON.stringify(configs),
      );
    }
  });

  // Side-by-side finding 2026-12-01: with `networking: limited` and no allowed hosts, `curl example.com` failed on
  // Anthropic and returned 200 on camelRun (the environment carried only a warning header).
  it("enforces limited networking: the session agent gets the environment's network policy", async () => {
    const created = await fetch(`${workerUrl}/anthropic/v1/environments`, {
      method: "POST",
      headers: { "x-api-key": tenantKey, "content-type": "application/json" },
      body: JSON.stringify({ name: "locked", config: { type: "cloud", networking: { type: "limited", allowed_hosts: [], allow_package_managers: true } } }),
    });
    assert.equal(created.status, 200);
    assert.equal(created.headers.get("x-camelrun-warning"), null, "no warning header: it is enforced");
    const locked = (await created.json()) as { id: string; config: unknown };
    assert.deepEqual(locked.config, {
      networking: { allow_mcp_servers: false, allow_package_managers: true, allowed_hosts: [], type: "limited" },
      packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [], type: "packages" },
      type: "cloud",
    });
    const narrow = await client.beta.environments.create({
      name: "narrow",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["API.Example.com", "*.docs.example.com"] } },
    });

    const agent = await client.beta.agents.create({ name: "net", model: "mock/echo", tools: [{ type: "agent_toolset_20260401" }] });
    const s1 = await client.beta.sessions.create({ agent: agent.id, environment_id: locked.id });
    const state1 = (await (await fetch(`${workerUrl}/v2/agents/cma_${s1.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as { network?: unknown };
    assert.deepEqual(state1.network, { allowedHosts: [], packageManagers: true });
    const s2 = await client.beta.sessions.create({ agent: agent.id, environment_id: narrow.id });
    const state2 = (await (await fetch(`${workerUrl}/v2/agents/cma_${s2.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as { network?: unknown };
    assert.deepEqual(state2.network, { allowedHosts: ["*.docs.example.com", "api.example.com"] });

    const turn = async (sessionId: string, text: string) => {
      const stream = await client.beta.sessions.events.stream(sessionId);
      await client.beta.sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
      return readUntilIdle(stream as never, (ev) => stopReason(ev) === "end_turn");
    };
    const resultText = (events: StreamEvent[]) => {
      const r = events.find((e) => e.type === "agent.tool_result") as { is_error?: boolean; content?: Array<{ text?: string }> } | undefined;
      assert.ok(r, JSON.stringify(events.map((e) => e.type)));
      return { isError: r.is_error === true, text: (r.content ?? []).map((c) => c.text ?? "").join("") };
    };
    // web_fetch counts as sandbox network on Anthropic: a host outside allowed_hosts is refused before any request.
    const fetched = resultText(await turn(s2.id, '[CALL:web_fetch {"url":"https://example.com/"}]'));
    assert.equal(fetched.isError, true);
    assert.match(fetched.text, /example\.com is not in this agent's allowed hosts/);
    // bash: this test worker's camelfs backend has no egress control, so a limited VM is refused, never booted open.
    const bash = resultText(await turn(s1.id, '[CALL:bash {"command":"curl -s https://example.com"}]'));
    assert.equal(bash.isError, true);
    assert.match(bash.text, /cannot limit a VM's network/);

    // Settings camelRun cannot honour are refused with invalid_request_error.
    const bad = async (config: unknown) => {
      const res = await fetch(`${workerUrl}/anthropic/v1/environments`, {
        method: "POST",
        headers: { "x-api-key": tenantKey, "content-type": "application/json" },
        body: JSON.stringify({ name: "bad", config }),
      });
      const body = (await res.json()) as { type: string; error: { type: string; message: string } };
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(body.error.type, "invalid_request_error");
      return body.error.message;
    };
    // apt takes Debian package names (optionally =version) and nothing else, gem needs Ruby (not in the image), and
    // limited networking needs allow_package_managers, as at Anthropic.
    assert.match(await bad({ type: "cloud", packages: { apt: ["git", "libpq-dev:amd64"] } }), /config\.packages\.system.*libpq-dev:amd64.*not a Debian package/);
    assert.match(await bad({ type: "cloud", packages: { apt: ["https://evil.example/x.deb"] } }), /not a Debian package/);
    assert.match(
      await bad({ type: "cloud", networking: { type: "limited", allowed_hosts: [] }, packages: { apt: ["units"] } }),
      /allow_package_managers: true/,
    );
    assert.match(await bad({ type: "cloud", packages: { gem: ["rails"] } }), /no Ruby/);
    assert.match(await bad({ type: "cloud", packages: { pip: ["--index-url=https://evil.example"] } }), /not a package name/);
    assert.match(
      await bad({ type: "cloud", networking: { type: "limited", allowed_hosts: ["example.com"] }, packages: { pip: ["requests"] } }),
      /allow_package_managers: true/,
    );
    const withPackages = await client.beta.environments.create({
      name: "pkgs",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: [], allow_package_managers: true }, packages: { pip: ["requests"], npm: ["typescript"], apt: ["git", "units=2.24-1"] } },
    });
    assert.deepEqual((withPackages.config as { packages?: unknown }).packages, { apt: ["git", "units=2.24-1"], cargo: [], gem: [], go: [], npm: ["typescript"], pip: ["requests"], type: "packages" });
    // The environment is returned in Anthropic's shape only: nothing of camelRun's build in it.
    assert.doesNotMatch(JSON.stringify(await client.beta.environments.retrieve(withPackages.id)), /snapshot|debian|pins/i);
    // This test worker's camelfs backend has no container snapshots: a session on it is refused, never run without them.
    await assert.rejects(
      client.beta.sessions.create({ agent: agent.id, environment_id: withPackages.id }),
      (err: unknown) => err instanceof Anthropic.APIError && err.status === 501 && /snapshots/.test(err.message),
    );
    assert.match(await bad({ type: "cloud", networking: { type: "limited", allowed_hosts: ["https://example.com"] } }), /not a host name/);
    assert.match(await bad({ type: "cloud", networking: { type: "limited", allowed_hosts: ["93.184.216.34"] } }), /not a host name/);
    assert.match(await bad({ type: "cloud", networking: { type: "limited", allowed_hosts: ["example.com:8443"] } }), /not a host name/);
    const upd = await fetch(`${workerUrl}/anthropic/v1/environments/${narrow.id}`, {
      method: "POST",
      headers: { "x-api-key": tenantKey, "content-type": "application/json" },
      body: JSON.stringify({ config: { type: "cloud", packages: { apt: ["libpq-dev:amd64"] } } }),
    });
    assert.equal(upd.status, 400);

    // As on Anthropic, an MCP server must be on an allowed host unless allow_mcp_servers is set.
    const withMcp = await client.beta.agents.create({
      name: "mcp",
      model: "mock/echo",
      mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example.net/sse" }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }],
    });
    await assert.rejects(
      client.beta.sessions.create({ agent: withMcp.id, environment_id: narrow.id }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /mcp\.example\.net/.test(err.message) && /allow_mcp_servers/.test(err.message),
    );
    const mcpOk = await client.beta.environments.create({
      name: "mcp ok",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: [], allow_mcp_servers: true } },
    });
    assert.ok((await client.beta.sessions.create({ agent: withMcp.id, environment_id: mcpOk.id })).id);

    // A session update re-checks MCP hosts against the session's networking and keeps its network policy.
    const plainAgent = await client.beta.agents.create({ name: "net plain", model: "mock/echo" });
    const limitedSession = await client.beta.sessions.create({ agent: plainAgent.id, environment_id: narrow.id });
    const netOf = async () =>
      ((await (await fetch(`${workerUrl}/v2/agents/cma_${limitedSession.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as { network?: unknown }).network;
    const netBefore = await netOf();
    assert.ok(netBefore, "the limited session has a network policy");
    const sneak = await fetch(`${workerUrl}/anthropic/v1/sessions/${limitedSession.id}`, {
      method: "POST",
      headers: { "x-api-key": tenantKey, "content-type": "application/json" },
      body: JSON.stringify({
        agent: { mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example.net/sse" }], tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }] },
      }),
    });
    assert.equal(sneak.status, 400);
    assert.match(await sneak.text(), /allow_mcp_servers/);
    const toolsOnly = await fetch(`${workerUrl}/anthropic/v1/sessions/${limitedSession.id}`, {
      method: "POST",
      headers: { "x-api-key": tenantKey, "content-type": "application/json" },
      body: JSON.stringify({ agent: { tools: [{ type: "agent_toolset_20260401" }] } }),
    });
    assert.equal(toolsOnly.status, 200, await toolsOnly.clone().text());
    assert.deepEqual(await netOf(), netBefore, "the update re-sends and confirms the same network policy");

    // A mixed MCP policy reaches the camelRun agent whole: the always_ask default covers every unlisted tool (and
    // tools the server reports later), only the always_allow tool is exempt, and a disabled tool is never registered.
    const mixed = await client.beta.agents.create({
      name: "mcp mixed",
      model: "mock/echo",
      mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example.net/sse" }],
      tools: [
        {
          type: "mcp_toolset",
          mcp_server_name: "docs",
          configs: [
            { name: "search", permission_policy: { type: "always_allow" } },
            { name: "purge", enabled: false },
          ],
        },
      ],
    });
    const mixedSession = await client.beta.sessions.create({ agent: mixed.id, environment_id: mcpOk.id });
    const mixedCamel = await fetch(`${workerUrl}/v2/agents/cma_${mixedSession.id}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    assert.equal(mixedCamel.status, 200, await mixedCamel.clone().text());
    const mixedState = (await mixedCamel.json()) as { approvalRequired: string[]; mcpServers: Array<{ name: string; denyTools?: string[] }> };
    assert.deepEqual(mixedState.approvalRequired, ["docs__*", "!docs__search"]);
    assert.deepEqual(mixedState.mcpServers.map((m) => [m.name, m.denyTools]), [["docs", ["purge"]]]);

    // On /v2 a browser cannot be kept to the allowed hosts (pages load subresources from anywhere): refused, not partial.
    const browserLimited = await fetch(`${workerUrl}/v2/agents/net-browser`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/echo", builtins: ["bash", "browser"], network: { allowedHosts: ["example.com"] } }),
    });
    assert.equal(browserLimited.status, 400, await browserLimited.clone().text());
    assert.match(await browserLimited.text(), /cannot limit the `browser` builtin/);
    const bashLimited = await fetch(`${workerUrl}/v2/agents/net-bash`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/echo", builtins: ["bash", "web_fetch"], network: { allowedHosts: ["example.com"], packageManagers: true } }),
    });
    assert.equal(bashLimited.status, 201, await bashLimited.clone().text());
    const badHost = await fetch(`${workerUrl}/v2/agents/net-bad`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/echo", network: { allowedHosts: ["10.0.0.1"] } }),
    });
    assert.equal(badHost.status, 400);
  });

  it("imports exactly what its dry run reports, and with session_ids only those sessions and what they use", async () => {
    const importAs = async (key: string, body: Record<string, unknown>) => {
      const res = await fetch(`${workerUrl}/anthropic/v1/_camelrun/import`, {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({ anthropic_api_key: "sk-ant-test-key", ...body }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as Record<string, unknown> & { dry_run: boolean };
    };
    // The summary's first line says whether it was a dry run; everything else must match.
    const withoutFlag = ({ dry_run: _, summary: _s, ...rest }: Record<string, unknown>) => rest;
    type Item = { kind: string; id: string; status: string; reason: string; session_id?: string; path?: string; next_step?: string };
    const outputItem = (r: Record<string, unknown>) => (r.items as Item[]).find((i) => i.kind === "file" && i.id === SRC_OUTPUT_FILE.id);

    // session_ids: the session, its agent (all versions) and its environment. Not the other agent, environment,
    // session or the archived agent, and no account-wide vault listing.
    const scoped = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "import-scoped", initialCreditsUsd: 1 });
    const dry = await importAs(scoped.apiKey, { dry_run: true, session_ids: [SRC_SESSION.id, "sesn_011GONE"] });
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.agents, { imported: [SRC_AGENT_V1.id], skipped: [] });
    assert.deepEqual(dry.environments, { imported: [SRC_ENV.id], skipped: [] });
    assert.deepEqual(dry.sessions, { imported: [{ id: SRC_SESSION.id, messages: 4 }], skipped: [], failed: [{ id: "sesn_011GONE", error: "not found at Anthropic" }] });
    assert.deepEqual((dry.needs_reentry as Array<{ kind: string }>).map((r) => r.kind), ["session_vaults"]);
    // The workspace file the transcript does not carry is named, with what to do, and the session is not ready.
    const output = outputItem(dry);
    assert.equal(output?.status, "needs_action");
    assert.equal(output?.session_id, SRC_SESSION.id);
    assert.equal(output?.path, "/mnt/session/outputs/summary.md");
    assert.match(output?.next_step ?? "", /POST \/v2\/repos\/<repoId>\/write/);
    assert.match(outputItem(dry)!.reason, /copy_files was not set/);
    const readiness = dry.sessions_ready as Array<{ id: string; ready_to_use: boolean; blockers: string[] }>;
    assert.equal(readiness.find((s) => s.id === SRC_SESSION.id)?.ready_to_use, false);
    assert.ok((dry.warnings as string[]).some((w) => w.includes("/mnt/session/outputs/summary.md")), "the file is a warning too");
    assert.match(dry.summary as string, /Needs action/);
    const scopedClient = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: scoped.apiKey, maxRetries: 0 });
    await assert.rejects(scopedClient.beta.agents.retrieve(SRC_AGENT_V1.id), (err: unknown) => err instanceof Anthropic.NotFoundError, "a dry run writes nothing");
    const real = await importAs(scoped.apiKey, { session_ids: [SRC_SESSION.id, "sesn_011GONE"] });
    assert.equal(real.dry_run, false);
    assert.deepEqual(withoutFlag(real), withoutFlag(dry), "the real run did what the dry run said");
    assert.equal(outputItem(real)?.status, "needs_action", "the real run reports the file it did not copy");
    const versions: number[] = [];
    for await (const v of scopedClient.beta.agents.versions.list(SRC_AGENT_V1.id)) versions.push(v.version);
    assert.deepEqual(versions, [2, 1]);
    await assert.rejects(scopedClient.beta.agents.retrieve(OTHER_AGENT.id), (err: unknown) => err instanceof Anthropic.NotFoundError);
    await assert.rejects(scopedClient.beta.environments.retrieve(OTHER_ENV.id), (err: unknown) => err instanceof Anthropic.NotFoundError);

    // A whole-account import: the archived agent Anthropic listed is left out of both runs alike.
    const whole = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "import-whole", initialCreditsUsd: 1 });
    const wholeDry = await importAs(whole.apiKey, { dry_run: true });
    assert.deepEqual((wholeDry.agents as { imported: string[] }).imported, [SRC_AGENT_V1.id, OTHER_AGENT.id]);
    const wholeReal = await importAs(whole.apiKey, {});
    assert.deepEqual(withoutFlag(wholeReal), withoutFlag(wholeDry));
    // With include_archived it comes along.
    const archived = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "import-archived", initialCreditsUsd: 1 });
    const withArchived = await importAs(archived.apiKey, { dry_run: true, include_archived: true });
    assert.deepEqual((withArchived.agents as { imported: string[] }).imported, [SRC_AGENT_V1.id, OTHER_AGENT.id, ARCHIVED_AGENT.id]);
  });

  it("imports agents, environments and sessions from Anthropic and continues the session", async () => {
    const res = await fetch(`${workerUrl}/anthropic/v1/_camelrun/import`, {
      method: "POST",
      headers: { "x-api-key": tenantKey, "content-type": "application/json" },
      body: JSON.stringify({ anthropic_api_key: "sk-ant-test-key" }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const report = (await res.json()) as {
      agents: { imported: string[] };
      environments: { imported: string[] };
      sessions: { imported: Array<{ id: string; messages: number }>; failed: unknown[] };
      needs_reentry: Array<{ kind: string; id: string }>;
      warnings: string[];
    };
    assert.deepEqual(report.agents.imported, [SRC_AGENT_V1.id, OTHER_AGENT.id]);
    assert.deepEqual(report.environments.imported, [SRC_ENV.id, OTHER_ENV.id]);
    assert.deepEqual(report.sessions.failed, []);
    assert.deepEqual(report.sessions.imported, [{ id: SRC_SESSION.id, messages: 4 }, { id: OTHER_SESSION.id, messages: 0 }]);
    assert.ok(report.needs_reentry.some((r) => r.kind === "vault" && r.id === "vlt_011PROD"));
    assert.ok(report.needs_reentry.some((r) => r.kind === "session_vaults" && r.id === SRC_SESSION.id));
    assert.ok(report.warnings.some((w) => w.includes("pptx")));
    // Memory store calls send only the memory beta: Anthropic answers 400 to both on them.
    assert.ok(fakeRequests.every((r) => r.apiKey === "sk-ant-test-key" &&
      r.beta === (r.path.startsWith("/v1/memory_stores") ? "agent-memory-2026-07-22" : "managed-agents-2026-04-01")));
    assert.ok(fakeRequests.some((r) => r.path === "/v1/memory_stores"), "the importer lists memory stores (copying them: anthropic-compat-memory)");

    // Same ids as at Anthropic: existing code keeps its agent, environment and session ids.
    const agent = await client.beta.agents.retrieve(SRC_AGENT_V1.id);
    assert.equal(agent.version, 2);
    assert.deepEqual(agent.skills, []);
    assert.equal((await client.beta.agents.retrieve(SRC_AGENT_V1.id, { version: 1 })).system, SRC_AGENT_V1.system);
    assert.deepEqual((await client.beta.environments.retrieve(SRC_ENV.id)).config, SRC_ENV.config);
    // The imported session runs under its environment's limited networking, and the recorded packages are reported
    // and refuse new sessions (limited networking without allow_package_managers cannot install them).
    const importedState = (await (await fetch(`${workerUrl}/v2/agents/cma_${SRC_SESSION.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as { network?: unknown };
    assert.deepEqual(importedState.network, { allowedHosts: ["api.example.com"] });
    assert.ok(report.warnings.some((w) => w.includes(SRC_ENV.id) && /pip \(requests\)/.test(w) && /refused/.test(w)), JSON.stringify(report.warnings));
    await assert.rejects(
      client.beta.sessions.create({ agent: SRC_AGENT_V1.id, environment_id: SRC_ENV.id }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /allow_package_managers/.test(err.message),
    );
    const session = await client.beta.sessions.retrieve(SRC_SESSION.id);
    assert.equal(session.title, "Order 42");
    assert.deepEqual(session.vault_ids, []);

    const history: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(SRC_SESSION.id)) history.push(ev as StreamEvent);
    assert.deepEqual(
      history.map((e) => e.type),
      // Imported turns have no camelRun run: no status running/idle of their own, spans or usage.
      [
        "user.message", "agent.message", "agent.custom_tool_use", "session.thread_status_idle", "session.status_idle",
        "user.custom_tool_result", "session.status_running", "session.thread_status_running", "agent.message",
      ],
    );

    const stream = await client.beta.sessions.events.stream(SRC_SESSION.id);
    await client.beta.sessions.events.send(SRC_SESSION.id, { events: [{ type: "user.message", content: [{ type: "text", text: "thanks" }] }] });
    const turn = await readUntilIdle(stream as never);
    assert.deepEqual(turn.map((e) => e.type), TEXT_TURN);
    const afterTurn: StreamEvent[] = [];
    for await (const ev of client.beta.sessions.events.list(SRC_SESSION.id)) afterTurn.push(ev as StreamEvent);
    assertStreamIsHistory(turn, afterTurn);
    assert.deepEqual(afterTurn.slice(-turn.length).map((e) => e.id), turn.map((e) => e.id), "the streamed turn ends the list");

    // Importing again skips what already exists.
    const again = await fetch(`${workerUrl}/anthropic/v1/_camelrun/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({ anthropic_api_key: "sk-ant-test-key" }),
    });
    const againReport = (await again.json()) as { agents: { skipped: string[] }; sessions: { skipped: string[] } };
    assert.deepEqual(againReport.agents.skipped, [SRC_AGENT_V1.id, OTHER_AGENT.id]);
    assert.deepEqual(againReport.sessions.skipped, [SRC_SESSION.id, OTHER_SESSION.id]);

    const badBase = await fetch(`${workerUrl}/anthropic/v1/_camelrun/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({ anthropic_api_key: "sk-ant-test-key", base_url: "https://evil.example" }),
    });
    // The key only ever goes to the configured Anthropic origin: a base URL in the request is refused.
    assert.equal(badBase.status, 400);
    assert.match(((await badBase.json()) as { error: { message: string } }).error.message, /base_url is not accepted/);
  });

  it("sends claude-* models straight to Anthropic, prompt-cached, when the tenant has a key, else through OpenRouter", async () => {
    // The catalog prices the direct ids, so a platform-billed run on them never fails with model_price_unknown.
    const models = (await (await fetch(`${workerUrl}/v2/models?provider=anthropic&include=unavailable`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as Array<{ id: string; cost: { input: number; output: number; cacheRead?: number } }>;
    const haiku = models.find((m) => m.id === "anthropic/claude-haiku-5-5");
    assert.ok(haiku && haiku.cost.input > 0 && haiku.cost.output > 0 && (haiku.cost.cacheRead ?? 0) > 0, JSON.stringify(haiku));

    // This worker has no platform ANTHROPIC_API_KEY: a tenant without a key is refused, unless the agent names
    // OpenRouter itself.
    const env = await client.beta.environments.create({ name: "claude-routing", config: { type: "cloud", networking: { type: "unrestricted" } } });
    await assert.rejects(
      async () => {
        const keyless = await client.beta.agents.create({ name: "keyless", model: "claude-haiku-5-5" });
        await client.beta.sessions.create({ agent: keyless.id, environment_id: env.id });
      },
      (e: unknown) => /anthropic_key_required/.test(String((e as Error).message)),
    );
    const viaOpenRouter = await client.beta.agents.create({ name: "or", model: "openrouter/anthropic/claude-haiku-5.5" });
    const orSession = await client.beta.sessions.create({ agent: viaOpenRouter.id, environment_id: env.id });
    const orAgent = (await (await fetch(`${workerUrl}/v2/agents/cma_${orSession.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).json()) as { model: string };
    assert.equal(orAgent.model, "openrouter/anthropic/claude-haiku-5.5");

    // A tenant with its own Anthropic key: anthropic/<id>, with cache_control on the request.
    const own = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-compat-byok", initialCreditsUsd: 5 });
    const put = await fetch(`${workerUrl}/v2/providers/anthropic`, {
      method: "PUT",
      headers: { authorization: `Bearer ${own.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "sk-ant-tenant-own-key", baseUrl: `${fakeAnthropicUrl}/byok` }),
    });
    assert.equal(put.status, 200, await put.clone().text());
    const ownClient = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: own.apiKey, maxRetries: 0 });
    const ownEnv = await ownClient.beta.environments.create({ name: "direct", config: { type: "cloud", networking: { type: "unrestricted" } } });
    const direct = await ownClient.beta.agents.create({ name: "direct", model: "claude-haiku-5-5", system: "Be brief." });
    const session = await ownClient.beta.sessions.create({ agent: direct.id, environment_id: ownEnv.id });
    const camel = (await (await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${own.apiKey}` } })).json()) as { model: string };
    assert.equal(camel.model, "anthropic/claude-haiku-5-5");

    const stream = await ownClient.beta.sessions.events.stream(session.id);
    await ownClient.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] });
    const turn = await readUntilIdle(stream as never);
    const reply = turn.find((e) => e.type === "agent.message") as unknown as { content: Array<{ text: string }> } | undefined;
    assert.equal(reply?.content[0]?.text, "direct to anthropic", JSON.stringify(turn));
    assert.equal(stopReason(turn.at(-1)!), "end_turn");
    const call = messagesCalls.at(-1);
    assert.ok(call, "the tenant's key reached the Messages API");
    assert.equal(call.apiKey, "sk-ant-tenant-own-key");
    assert.equal(call.body.model, "claude-haiku-5-5");
    assert.match(JSON.stringify(call.body), /"cache_control":\{"type":"ephemeral"/, "prompt caching is on for the direct path");
    // The model gets the agent's system prompt as written (no <instructions> tag, as Anthropic sends it) and the user's text, and
    // nothing else of the facade's: a session without resources has no mount paths to explain.
    const system = (call.body.system as Array<{ type: string; text: string }>).map((b) => b.text);
    assert.equal(system.length, 1);
    assert.ok(system[0]!.startsWith("<codemode>\n"), system[0]);
    assert.ok(system[0]!.includes("## history"), system[0]);
    assert.ok(system[0]!.endsWith("</codemode>\n\nBe brief."), system[0]);
    // An agent with no effort runs as on Managed Agents: adaptive thinking at the model's default effort (Haiku 5.5:
    // medium), set by the mid-conversation effort marker after the user's text.
    assert.deepEqual((call.body.messages as Array<{ role: string; content: Array<{ text: string }> }>).map((m) => [m.role, m.content.map((c) => c.text)]), [["user", ["hi"]], ["system", []]]);
    assert.deepEqual((call.body.messages as Array<{ output_config?: unknown }>)[1]!.output_config, { effort: "medium" });
    assert.equal((call.body.thinking as { type?: string } | undefined)?.type, "adaptive");

    // Session usage: Anthropic's input_tokens is the uncached input; cache reads and writes are reported apart.
    const after = await ownClient.beta.sessions.retrieve(session.id);
    assert.equal(after.usage.input_tokens, 12);
    assert.equal(after.usage.cache_read_input_tokens, 3000);
    assert.equal(after.usage.cache_creation?.ephemeral_5m_input_tokens, 400);
    assert.equal(after.usage.output_tokens, 7);
    assert.ok((after.usage.active_seconds ?? 0) > 0 && (after.usage.active_seconds ?? 0) < 30, String(after.usage.active_seconds));
  });
});
