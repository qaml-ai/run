/**
 * Observability and input parity of the compatibility APIs (Dec 2 parity audit), with the official SDKs against a
 * Worker with camelFS on Cloudflare (lineage Durable Object and R2, no containers) and the media bucket:
 *
 * - OpenAI: a delegated task shows as a subagent (list, retrieve, its items and turns), the parent's items show the
 *   delegation (`create_subagent_call`, `agent_message`), and the turn has an OTLP trace with the subagent's span.
 * - OpenAI: `input_image` (the audit's request: `input_text` + a data URL `input_image` with `detail: "auto"`) reaches
 *   the model as an attachment and comes back in the items; bad images fail before a session exists.
 * - OpenAI: inline `environment.files` are written into the session's workspace before its first turn.
 * - Claude: a request that thinks streams `event_start` for `agent.thinking`, then the buffered `agent.thinking`,
 *   before its `agent.message`, as Anthropic orders them; the event list has the same `agent.thinking`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { unstable_startWorker } from "wrangler";
import { buildSessionEvents, type HistoryMessage as CmaHistoryMessage } from "../worker/src/compat/anthropic/mapping.ts";
import { ItemBuilder, parseEnvironmentFiles, parseInput } from "../worker/src/compat/openai/mapping.ts";
import type { RunRecord } from "../worker/src/types.ts";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-compat-observe";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
/** The audit's synthetic 32x32 blue PNG. */
const BLUE_B64 = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPg0vhEU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAArpkD3TPLPgAAAAAElFTkSuQmCC";
const BLUE = Buffer.from(BLUE_B64, "base64");
const BLUE_URL = `data:image/png;base64,${BLUE_B64}`;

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

async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const last = await read();
    if (done(last)) return last;
    if (Date.now() > until) throw new Error(`timed out; last value: ${JSON.stringify(last).slice(0, 2000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function all<T>(page: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of page) out.push(x);
  return out;
}

type Item = { type: string; [k: string]: unknown };
type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string; attributes: Array<{ key: string; value: Record<string, unknown> }> };
const attrOf = (s: Span, key: string) => {
  const v = s.attributes.find((a) => a.key === key)?.value;
  return v ? (Object.values(v)[0] as unknown) : undefined;
};

describe("pure mapping", () => {
  it("parses the audit's input_image request and refuses what camelRun cannot attach", () => {
    const parsed = parseInput(
      [{ role: "user", content: [{ type: "input_text", text: "Name only the dominant color." }, { type: "input_image", image_url: BLUE_URL, detail: "auto" }] }],
      "input",
    );
    assert.deepEqual(parsed, { prompt: "Name only the dominant color.", images: [{ type: "base64", mediaType: "image/png", data: BLUE_B64 }] });
    assert.deepEqual(parseInput([{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }], "input").images, [
      { type: "url", url: "https://example.com/a.png" },
    ]);
    const param = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return [(err as { code?: string }).code, (err as { param?: string }).param];
      }
      return null;
    };
    // `file_id` names a Files API upload (`file-…`); anything else is a 400 naming it (openai-files-compat.test.ts).
    assert.deepEqual(param(() => parseInput([{ role: "user", content: [{ type: "input_image", file_id: "file_1" }] }], "input")), ["invalid_request_error", "input[0].content[0].file_id"]);
    assert.deepEqual(param(() => parseInput([{ role: "user", content: [{ type: "input_image", image_url: "data:image/tiff;base64,AAAA" }] }], "input")), ["invalid_request_error", "input[0].content[0].image_url"]);
    assert.deepEqual(param(() => parseInput([{ role: "user", content: [{ type: "input_image", image_url: "ftp://x/a.png" }] }], "input")), ["invalid_request_error", "input[0].content[0].image_url"]);
  });

  it("validates inline environment files", () => {
    const ok = parseEnvironmentFiles([{ type: "inline", path: "/workspace/data/in.csv", data: Buffer.from("a,b\n").toString("base64") }], "environment.files");
    assert.equal(ok.files.length, 1);
    assert.match(String(ok.files[0]!.id), /^file_[0-9a-f]{24}$/);
    assert.deepEqual({ ...ok.files[0], id: "x" }, { id: "x", path: "/workspace/data/in.csv", size_bytes: 4, type: "inline" });
    assert.deepEqual(ok.puts, [{ path: "data/in.csv", base64: "YSxiCg==" }]);
    for (const [file, param] of [
      [{ type: "inline", path: "/etc/passwd", data: "" }, "environment.files[0].path"],
      [{ type: "inline", path: "/workspace/../etc/passwd", data: "" }, "environment.files[0].path"],
      [{ type: "inline", path: "/workspace/", data: "" }, "environment.files[0].path"],
      [{ type: "inline", path: "/workspace/.git/config", data: "" }, "environment.files[0].path"],
      [{ type: "inline", path: "/workspace/a", data: "not base64" }, "environment.files[0].data"],
      [{ type: "file_id", path: "/workspace/a", file_id: "file_1" }, "environment.files[0].file_id"],
    ] as const) {
      assert.throws(() => parseEnvironmentFiles([file], "environment.files"), (err: unknown) => (err as { param?: string }).param === param, JSON.stringify(file));
    }
    assert.throws(() => parseEnvironmentFiles([{ type: "inline", path: "/workspace/a", data: "" }, { type: "inline", path: "/workspace/a", data: "" }], "environment.files"), /Two files/);
  });

  it("builds delegation items from the delegate builtin's calls and results", () => {
    const run = "run_aaaa";
    const builder = new ItemBuilder(new Set(), new Set(), { rootAgentId: "agent_root", delegation: true });
    const h = (seq: number, role: string, content: Record<string, unknown>) => builder.add({ seq, runId: run, role, content, createdAt: seq * 1000 });
    h(1, "user", { text: "Spawn two." });
    h(2, "assistant", { text: "", toolCalls: [{ id: "c1", name: "spawn_agent", args: { prompt: "uppercase red" } }, { id: "c2", name: "delegate", args: { prompt: "uppercase blue", model: "mock/fast" } }] });
    h(3, "tool", { toolCallId: "c1", toolName: "spawn_agent", text: JSON.stringify({ id: "sub_red", childAgentId: "agt_r", childKey: "k__sub_r", runId: "run_r", status: "running" }) });
    h(4, "tool", { toolCallId: "c2", toolName: "delegate", text: JSON.stringify({ id: "sub_blue", childAgentId: "agt_b", runId: "run_b", status: "completed", text: "BLUE" }) });
    h(5, "assistant", { text: "", toolCalls: [{ id: "c3", name: "wait_agent", args: { childId: "agt_r" } }] });
    h(6, "tool", { toolCallId: "c3", toolName: "wait_agent", text: JSON.stringify({ id: "run_r", status: "completed", text: "RED" }) });
    h(7, "assistant", { text: "red -> RED, blue -> BLUE" });
    const items = builder.items.map((b) => b.item as Item);
    assert.deepEqual(items.map((i) => i.type), [
      "message",
      "create_subagent_call",
      "create_subagent_call",
      "agent_message",
      "agent_message",
      "agent_message",
      "wait_for_subagents_call",
      "agent_message",
      "message",
    ]);
    assert.deepEqual(items[1], {
      id: items[1]!.id, type: "create_subagent_call", agent_id: "agent_root", content: [{ type: "output_text", text: "uppercase red" }],
      model: null, reasoning_effort: null, status: "completed", turn_id: run,
    });
    assert.equal(items[2]!.model, "mock/fast");
    assert.deepEqual([items[3]!.sender_agent_id, items[3]!.recipient_agent_id], ["agent_root", "sub_red"]);
    assert.deepEqual([items[5]!.sender_agent_id, items[5]!.recipient_agent_id, items[5]!.content], ["sub_blue", "agent_root", [{ type: "output_text", text: "BLUE" }]]);
    // wait_agent named the child by its agent id: the item names it by its subagent id.
    assert.deepEqual(items[6]!.recipient_agent_ids, ["sub_red"]);
    assert.deepEqual([items[7]!.sender_agent_id, items[7]!.content], ["sub_red", [{ type: "output_text", text: "RED" }]]);
    // Without multi_agent the same calls stay camelRun builtin calls.
    const plain = new ItemBuilder(new Set(), new Set());
    plain.add({ seq: 1, runId: run, role: "assistant", content: { text: "", toolCalls: [{ id: "c1", name: "delegate", args: { prompt: "x" } }] }, createdAt: 1 });
    assert.equal(plain.items[0]!.item.type, "mcp_call");
  });

  it("orders agent.thinking after the request's span start and before its agent.message", () => {
    const run = { id: "run_t", startedAt: 1_000, endedAt: 3_000, status: "completed", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, vmMs: 0 }, error: null, batchedInto: null } as unknown as RunRecord;
    const history: CmaHistoryMessage[] = [
      { seq: 1, runId: run.id, role: "user", content: { text: "think" }, createdAt: 1_000 },
      { seq: 2, runId: run.id, role: "assistant", content: { text: "42", thinking: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, createdAt: 2_000 },
    ];
    const events = buildSessionEvents({ history, runs: [run], pending: [], logged: [], agent: { name: "a", model: { id: "mock/echo" }, tools: [], mcp_servers: [] }, sessionId: "sesn_t", messageIds: "prev" });
    assert.deepEqual(events.map((e) => [e.type, e.id]).filter(([t]) => String(t).startsWith("span") || String(t).startsWith("agent")), [
      ["span.model_request_start", "sevt_ps1"],
      ["agent.thinking", "sevt_kp1"],
      ["agent.message", "sevt_mp1"],
      ["span.model_request_end", "sevt_pe2"],
    ]);
    assert.deepEqual(Object.keys(events.find((e) => e.type === "agent.thinking")!).sort(), ["id", "processed_at", "type"]);
  });
});

describe("compatibility observability and inputs against the Worker", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let imageServer: Server;
  let imageUrl: string;
  let tenantKey: string;
  let openai: OpenAI;
  let otherOpenai: OpenAI;
  let claude: Anthropic;

  const v2 = async (path: string) => {
    const res = await fetch(`${workerUrl}${path}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const idle = (id: string) => waitFor(() => openai.beta.agents.sessions.retrieve(id), (s) => s.status === "idle");

  before(async () => {
    imageServer = createServer((req, res) => {
      if (req.url === "/blue.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(BLUE);
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("not an image");
      }
    });
    await new Promise<void>((resolve) => imageServer.listen(0, "127.0.0.1", resolve));
    const addr = imageServer.address();
    assert.ok(addr && typeof addr === "object");
    imageUrl = `http://127.0.0.1:${addr.port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-compat-observe-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-compat-observe-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
        r2_buckets: [
          { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
          { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
        ],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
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
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "compat-observe", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    const second = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "compat-observe-b", initialCreditsUsd: 1 });
    openai = new OpenAI({ baseURL: `${workerUrl}/openai/v1`, apiKey: tenantKey, maxRetries: 0 });
    otherOpenai = new OpenAI({ baseURL: `${workerUrl}/openai/v1`, apiKey: second.apiKey, maxRetries: 0 });
    claude = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => imageServer?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("OpenAI: a delegated task is a subagent with its own items and turns, and the turn has a trace", async () => {
    const agents = openai.beta.agents;
    const created = await agents.sessions.create({
      environment: { type: "none" },
      agent: { model: "mock/default", instructions: "Delegate.", tools: [], multi_agent: { enabled: true, max_concurrent_subagents: 2 } } as never,
      input: 'Delegate [CALL:delegate {"prompt":"uppercase red"}]',
    });
    const done = await idle(created.id);
    const root = done.agent.id;

    // The parent's items show the delegation.
    const items = (await all(agents.sessions.items.list(created.id, { order: "asc" }))) as unknown as Item[];
    assert.deepEqual(items.map((i) => i.type), ["message", "create_subagent_call", "agent_message", "agent_message", "message"], JSON.stringify(items));
    const create = items[1]!;
    assert.equal(create.agent_id, root);
    assert.deepEqual(create.content, [{ type: "output_text", text: "uppercase red" }]);
    assert.equal(create.status, "completed");

    // The subagent.
    const subs = await all(agents.sessions.subagents.list(created.id));
    assert.equal(subs.length, 1);
    const sub = subs[0]!;
    assert.equal(sub.object, "agent.session.subagent");
    assert.equal(sub.status, "active");
    assert.equal(sub.closed_at, null);
    assert.equal(sub.session_id, created.id);
    assert.equal(sub.parent_agent_id, root);
    assert.deepEqual(sub.instructions, [{ type: "output_text", text: "uppercase red" }]);
    assert.equal(typeof sub.opened_at, "number");
    assert.deepEqual([items[2]!.sender_agent_id, items[2]!.recipient_agent_id], [root, sub.id]);
    assert.deepEqual([items[3]!.sender_agent_id, items[3]!.recipient_agent_id], [sub.id, root]);
    assert.match(String((items[3]!.content as Array<{ text: string }>)[0]!.text), /uppercase red/);
    assert.deepEqual(await agents.sessions.subagents.retrieve(sub.id, { session_id: created.id }), sub);

    const childItems = (await all(agents.sessions.subagents.items.list(sub.id, { session_id: created.id, order: "asc" }))) as unknown as Item[];
    assert.deepEqual(childItems.map((i) => [i.type, i.role]), [["message", "user"], ["message", "assistant"]]);
    assert.deepEqual(childItems[0]!.content, [{ type: "input_text", text: "uppercase red" }]);
    const childTurns = await all(agents.sessions.subagents.turns.list(sub.id, { session_id: created.id }));
    assert.equal(childTurns.length, 1);
    assert.equal(childTurns[0]!.subagent_id, sub.id);
    assert.equal(childTurns[0]!.status, "completed");
    const childTurn = await agents.sessions.subagents.turns.retrieve(childTurns[0]!.id, { session_id: created.id, subagent_id: sub.id });
    assert.equal(childTurn.id, childTurns[0]!.id);
    const perTurn = await all(agents.sessions.subagents.turns.items.list(childTurns[0]!.id, { session_id: created.id, subagent_id: sub.id }));
    assert.equal(perTurn.length, 2);
    // The root turn is not a subagent's.
    const rootTurns = await all(agents.sessions.turns.list(created.id));
    assert.deepEqual(rootTurns.map((t) => t.subagent_id), [null]);

    // The trace: root agent span, a generation per response, the delegate tool span, the subagent's span under it.
    const traces = await all(agents.sessions.traces.list(created.id));
    assert.equal(traces.length, 1);
    const trace = traces[0]!;
    assert.equal(trace.object, "agent.session.trace");
    assert.equal(trace.id, rootTurns[0]!.id);
    assert.equal(trace.session_id, created.id);
    const spans = ((trace.otlp as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> }).resourceSpans[0]!.scopeSpans[0]!.spans);
    assert.equal(new Set(spans.map((s) => s.traceId)).size, 1);
    assert.match(spans[0]!.traceId, /^[0-9a-f]{32}$/);
    const rootSpan = spans.find((s) => s.name === "agent" && attrOf(s, "openai.agents.agent_type") === "root")!;
    assert.ok(rootSpan && !rootSpan.parentSpanId);
    assert.equal(spans.filter((s) => s.name === "generation").length, 2);
    const tool = spans.find((s) => s.name === "tool")!;
    assert.equal(attrOf(tool, "gen_ai.tool.name"), "delegate");
    assert.equal(tool.parentSpanId, rootSpan.spanId);
    const child = spans.find((s) => attrOf(s, "openai.agents.agent_type") === "subagent")!;
    assert.equal(child.parentSpanId, tool.spanId);
    assert.equal(attrOf(child, "gen_ai.agent.id"), sub.id);

    // Not another tenant's, and unknown ids are 404s.
    await assert.rejects(otherOpenai.beta.agents.sessions.subagents.list(created.id).then((p) => p.data), (e: unknown) => e instanceof OpenAI.NotFoundError);
    await assert.rejects(agents.sessions.subagents.retrieve("sub_nope", { session_id: created.id }), (e: unknown) => e instanceof OpenAI.NotFoundError);
    // A session that never delegated: empty lists, and a trace for its turn.
    const plain = await agents.sessions.create({ environment: { type: "none" }, agent: { model: "mock/default" } as never, input: "hello" });
    await idle(plain.id);
    assert.deepEqual(await all(agents.sessions.subagents.list(plain.id)), []);
    assert.equal((await all(agents.sessions.traces.list(plain.id))).length, 1);
  });

  it("OpenAI: the stream announces a subagent and streams its own turn; sessions.stream still ends on the root turn", async () => {
    const agents = openai.beta.agents;
    const session = await agents.sessions.create({
      environment: { type: "none" },
      agent: { model: "mock/default", instructions: "Delegate.", tools: [], multi_agent: { enabled: true, max_concurrent_subagents: 2 } } as never,
    });
    const controller = new AbortController();
    const events = await agents.sessions.events.stream(session.id, {}, { signal: controller.signal });
    const seen: Array<Record<string, any>> = [];
    const rootEnded = () => seen.some((e) => e.type === "agent.session.turn.completed" && e.turn.subagent_id === null);
    const reading = (async () => {
      try {
        for await (const ev of events) {
          seen.push(ev as unknown as Record<string, any>);
          if (ev.type === "agent.session.idle" && rootEnded()) break;
        }
      } catch {
        // aborted
      }
    })();
    await new Promise((r) => setTimeout(r, 300));
    await agents.sessions.events.create(session.id, {
      events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: 'Delegate [CALL:delegate {"prompt":"uppercase red"}]' }] }] }],
    });
    await Promise.race([reading, new Promise((r) => setTimeout(r, 30_000))]);
    controller.abort();
    assert.ok(rootEnded(), seen.map((e) => e.type).join(","));

    const subs = await all(agents.sessions.subagents.list(session.id));
    assert.equal(subs.length, 1);
    const sub = subs[0]!;
    // agent.session.subagent.created carries the subagent as the API shows it.
    const created = seen.filter((e) => e.type === "agent.session.subagent.created");
    assert.equal(created.length, 1);
    assert.deepEqual(Object.keys(created[0]!).sort(), ["event_id", "subagent", "type"]);
    assert.deepEqual(created[0]!.subagent, sub);

    // The subagent's own turn: created, in progress, its items, completed; every turn object names it.
    const [childTurn] = await all(agents.sessions.subagents.turns.list(sub.id, { session_id: session.id }));
    const childEvents = seen.filter((e) => e.turn_id === childTurn!.id);
    const lifecycle = childEvents.filter((e) => /^agent\.session\.turn\.(created|in_progress|completed)$/.test(e.type));
    assert.deepEqual(lifecycle.map((e) => e.type), ["agent.session.turn.created", "agent.session.turn.in_progress", "agent.session.turn.completed"]);
    for (const e of lifecycle) {
      assert.equal(e.turn.subagent_id, sub.id);
      assert.equal(e.session_id, session.id);
    }
    assert.deepEqual(lifecycle.at(-1)!.turn, childTurn);
    // Its items, as the subagent items endpoint lists them: an input item arrives in item.added (turn.item.done carries
    // output items only), an output item in item.done.
    const childItems = await all(agents.sessions.subagents.items.list(sub.id, { session_id: session.id, order: "asc" }));
    assert.deepEqual(
      childEvents
        .filter((e) => (e.type === "agent.session.turn.item.added" && e.item.role === "user") || e.type === "agent.session.turn.item.done")
        .map((e) => e.item),
      childItems,
    );

    // In order: the session agent's create call, the subagent, its turn, then the answer back and the root turn's end.
    const at = (pred: (e: Record<string, any>) => boolean) => seen.findIndex(pred);
    const createCall = at((e) => e.type === "agent.session.turn.item.added" && e.item.type === "create_subagent_call");
    const subCreated = at((e) => e.type === "agent.session.subagent.created");
    const childStart = at((e) => e.type === "agent.session.turn.created" && e.turn_id === childTurn!.id);
    const childEnd = at((e) => e.type === "agent.session.turn.completed" && e.turn_id === childTurn!.id);
    const answer = at((e) => e.type === "agent.session.turn.item.added" && e.item.type === "agent_message" && e.item.sender_agent_id === sub.id);
    const rootEnd = at((e) => e.type === "agent.session.turn.completed" && e.turn.subagent_id === null);
    assert.ok(createCall >= 0 && createCall < subCreated && subCreated < childStart && childStart < childEnd && childEnd < answer && answer < rootEnd, JSON.stringify({ createCall, subCreated, childStart, childEnd, answer, rootEnd }));

    // The SDK's sessions.stream ends on the root turn, not on the subagent's, and its result is the root's answer.
    const result = await agents.sessions.stream(session.id, { input: 'Again [CALL:delegate {"prompt":"uppercase blue"}]' }).finalResult();
    assert.equal(result.turn.subagent_id, null);
    assert.equal(result.turn.status, "completed");
    assert.ok(result.messages.length > 0 && result.messages.every((m) => m.turn_id === result.turn_id), JSON.stringify(result.messages));
    const rootTurns = await all(agents.sessions.turns.list(session.id));
    assert.ok(rootTurns.some((t) => t.id === result.turn_id));
  });

  it("OpenAI: input_image (the audit's request) reaches the model and comes back in the items", async () => {
    const agents = openai.beta.agents;
    const body = {
      environment: { type: "none" },
      metadata: { audit: "image" },
      agent: { model: "mock/echo", instructions: "Reply as instructed.", tools: [], reasoning: { effort: "low" } },
      input: [{ role: "user", content: [{ type: "input_text", text: "Name only the dominant color." }, { type: "input_image", image_url: BLUE_URL, detail: "auto" }] }],
    };
    const created = (await agents.sessions.create(body as never)) as unknown as { id: string };
    await idle(created.id);
    const items = (await all(agents.sessions.items.list(created.id, { order: "asc" }))) as unknown as Item[];
    assert.deepEqual(items[0]!.content, [{ type: "input_text", text: "Name only the dominant color." }, { type: "input_image", image_url: BLUE_URL }]);
    const history = await v2(`/v2/agents/oai_${created.id}/history`);
    const user = (history.body.messages as Array<{ role: string; content: { files?: Array<{ path: string; contentType: string }> } }>).find((m) => m.role === "user")!;
    assert.deepEqual(user.content.files?.map((f) => f.contentType), ["image/png"]);
    assert.match(user.content.files![0]!.path, /^\.oai-uploads\/img_[A-Za-z0-9]+\.png$/);

    // A later message with an image URL, fetched by camelRun.
    await agents.sessions.events.create(created.id, {
      events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "And this one?" }, { type: "input_image", image_url: `${imageUrl}/blue.png` }] }] }],
    } as never);
    await waitFor(() => all(agents.sessions.items.list(created.id, { order: "asc" })), (xs) => xs.length >= 4 && (xs.at(-1) as unknown as Item).role === "assistant");
    const later = (await all(agents.sessions.items.list(created.id, { order: "asc" }))) as unknown as Item[];
    assert.deepEqual(later[2]!.content, [{ type: "input_text", text: "And this one?" }, { type: "input_image", image_url: BLUE_URL }]);

    // With stream: true the first turn still runs to its answer.
    const streamed = await agents.sessions.create({ ...body, stream: true } as never);
    const result = await (streamed as unknown as { finalResult(): Promise<{ output_text: string }> }).finalResult();
    assert.match(result.output_text, /dominant color/);

    // Refused before a session exists.
    const before = (await all(agents.sessions.list())).length;
    const refused = async (part: Record<string, unknown>, pattern: RegExp) =>
      assert.rejects(
        agents.sessions.create({ ...body, input: [{ role: "user", content: [{ type: "input_text", text: "x" }, part] }] } as never),
        (e: unknown) => e instanceof OpenAI.BadRequestError && pattern.test(e.message),
      );
    await refused({ type: "input_image", image_url: `data:image/jpeg;base64,${BLUE_B64}` }, /not image\/jpeg/);
    await refused({ type: "input_image", image_url: `${imageUrl}/text` }, /not a PNG/);
    await refused({ type: "input_image", image_url: "http://169.254.169.254/latest/meta-data" }, /refused/);
    await refused({ type: "input_image", file_id: "file_123" }, /file_id/);
    assert.equal((await all(agents.sessions.list())).length, before, "no session was left behind");
  });

  it("OpenAI: inline environment files are in the session's workspace before its first turn", async () => {
    const agents = openai.beta.agents;
    const files = [
      { type: "inline", path: "/workspace/fixture.txt", data: Buffer.from("synthetic policy receipt\n").toString("base64") },
      { type: "inline", path: "/workspace/data/orders.csv", data: Buffer.from("id,total\n42,9.50\n").toString("base64") },
    ];
    const created = await agents.sessions.create({
      agent: { model: "mock/default" } as never,
      environment: { type: "openai_hosted", files } as never,
      input: "Read the fixture.",
    });
    const shown = (created.environment as { files?: Array<Record<string, unknown>> }).files!;
    assert.deepEqual(shown.map((f) => [f.path, f.size_bytes, f.type]), [["/workspace/fixture.txt", 25, "inline"], ["/workspace/data/orders.csv", 17, "inline"]]);
    assert.ok(shown.every((f) => typeof f.id === "string" && !("data" in f)), "the data is not echoed");
    const agent = await v2(`/v2/agents/oai_${created.id}`);
    const repoId = agent.body.repoId as string;
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=fixture.txt`)).body.content, "synthetic policy receipt\n");
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent("data/orders.csv")}`)).body.content, "id,total\n42,9.50\n");
    await idle(created.id);
    assert.deepEqual(((await agents.sessions.retrieve(created.id)).environment as { files: unknown[] }).files, shown);

    // Explicit 400s for what camelRun does not do.
    const bad = async (environment: unknown, param: string) =>
      assert.rejects(agents.sessions.create({ agent: { model: "mock/default" } as never, environment: environment as never }), (e: unknown) => {
        assert.ok(e instanceof OpenAI.BadRequestError, String(e));
        assert.equal((e.error as { param?: string }).param, param);
        return true;
      });
    await bad({ type: "openai_hosted", files: [{ type: "file_id", file_id: "file_1", path: "/workspace/a" }] }, "environment.files[0].file_id");
    await bad({ type: "openai_hosted", files: [{ type: "inline", path: "/tmp/a", data: "" }] }, "environment.files[0].path");
    const env = await agents.environments.create({ environment: { type: "openai_hosted" } } as never);
    await bad({ type: "openai_hosted", environment_id: env.id, files }, "environment.files");
    await assert.rejects(
      agents.environments.create({ environment: { type: "openai_hosted", files } } as never),
      (e: unknown) => e instanceof OpenAI.BadRequestError && (e.error as { code?: string }).code === "unsupported_parameter",
    );
  });

  it("Claude: a request that thinks streams event_start for agent.thinking, then agent.thinking, before its answer", async () => {
    const environment = await claude.beta.environments.create({ name: "thinking" });
    const agent = await claude.beta.agents.create({ name: "Thinker", model: "mock/echo" });
    const session = await claude.beta.sessions.create({ agent: agent.id, environment_id: environment.id });
    const stream = await claude.beta.sessions.events.stream(session.id, { event_deltas: ["agent.message", "agent.thinking"] });
    const seen: Array<{ type: string; id?: string; at: number; event?: { type: string; id: string }; event_id?: string }> = [];
    const reading = (async () => {
      for await (const ev of stream as AsyncIterable<{ type: string; id?: string; event?: { type: string; id: string }; event_id?: string }>) {
        seen.push({ ...ev, at: Date.now() });
        if (ev.type === "session.status_idle" && seen.some((e) => e.type === "agent.message")) break;
      }
    })();
    await new Promise((r) => setTimeout(r, 500));
    await claude.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "[THINK:2500] What is 6 x 7?" }] }] });
    await Promise.race([reading, new Promise((_, reject) => setTimeout(() => reject(new Error(JSON.stringify(seen.map((e) => e.type)))), 30_000))]);
    stream.controller.abort();

    const key = (e: (typeof seen)[number]) => (e.type === "event_start" ? `event_start.${e.event!.type}` : e.type);
    const types = seen.map(key);
    const at = (t: string) => types.indexOf(t);
    for (const t of ["span.model_request_start", "event_start.agent.thinking", "agent.thinking", "agent.message", "span.model_request_end"]) assert.ok(at(t) >= 0, `${t} in ${types.join(",")}`);
    assert.ok(at("span.model_request_start") < at("event_start.agent.thinking"), types.join(","));
    assert.ok(at("event_start.agent.thinking") < at("agent.thinking"), types.join(","));
    assert.ok(at("agent.thinking") < at("agent.message"), types.join(","));
    if (at("event_start.agent.message") >= 0) assert.ok(at("agent.thinking") < at("event_start.agent.message"), types.join(","));
    assert.ok(at("agent.message") < at("span.model_request_end"), types.join(","));
    const start = seen[at("event_start.agent.thinking")]!;
    const thinking = seen[at("agent.thinking")]!;
    assert.equal(start.event!.id, thinking.id);
    assert.ok(!seen.some((e) => e.type === "event_delta" && e.event_id === thinking.id), "no deltas for agent.thinking");
    // The marker went out while the model was thinking, not with the answer.
    assert.ok(thinking.at - start.at > 800, `event_start ${start.at}, agent.thinking ${thinking.at}`);

    // The event list has the same agent.thinking, in the same place, with no thinking content.
    const listed = await all(claude.beta.sessions.events.list(session.id));
    const listedTypes = listed.map((e) => (e as { type: string }).type);
    const th = listed.find((e) => (e as { type: string }).type === "agent.thinking") as unknown as Record<string, unknown>;
    assert.equal(th.id, thinking.id);
    assert.deepEqual(Object.keys(th).sort(), ["id", "processed_at", "type"]);
    assert.ok(listedTypes.indexOf("span.model_request_start") < listedTypes.indexOf("agent.thinking"));
    assert.ok(listedTypes.indexOf("agent.thinking") < listedTypes.indexOf("agent.message"));

    // A request that does not think has no agent.thinking.
    const quiet = await claude.beta.sessions.create({ agent: agent.id, environment_id: environment.id });
    await claude.beta.sessions.events.send(quiet.id, { events: [{ type: "user.message", content: [{ type: "text", text: "Hi" }] }] });
    const quietEvents = await waitFor(() => all(claude.beta.sessions.events.list(quiet.id)), (xs) => xs.some((e) => (e as { type: string }).type === "session.status_idle"));
    assert.ok(!quietEvents.some((e) => (e as { type: string }).type === "agent.thinking"));
  });
});
