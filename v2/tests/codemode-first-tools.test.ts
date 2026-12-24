import type { Static } from "@earendil-works/pi-schema";
import type { DELEGATE_PARAMETERS, SPAWN_AGENT_PARAMETERS, WAIT_AGENT_PARAMETERS } from "../worker/src/pi/extensions.ts";
import type { MAP_AGENTS_PARAMETERS, RUN_AGENTS_PARAMETERS, GET_SWARM_RESULT_PARAMETERS } from "../worker/src/swarm/extension.ts";
import type { RUN_WORKFLOW_PARAMETERS } from "../worker/src/pi/engine-extensions.ts";
import type { SwarmDetail, SwarmItemRecord } from "../worker/src/swarm/types.ts";
import type { WorkflowRecord } from "../worker/src/workflows.ts";
import type { tools as GuestTypes } from "../worker/src/pi/codemode.d.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FakeToolRuntime } from "./helpers/fake-tool-api.ts";
import { prewarmHooks } from "./helpers/worker-hooks.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { createLocalJWKSet, jwtVerify } from "jose";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { unstable_startWorker } from "wrangler";
import { checkWorkerConfig } from "../scripts/check-worker-config.ts";
import { CamelRun } from "../sdk/src/index.ts";
import {
  CODEMODE_MAX_TIMEOUT_MS,
  createCodemodeAttachOutputExtension,
  createCodemodeAttachmentsExtension,
  memoryAttachmentStore,
} from "../worker/src/pi/codemode-attachments.ts";
import { mockCodemodeLookup } from "../worker/src/pi/mock-codemode.ts";
import { FETCH_BYTES } from "../codemode-sandbox/src/guest.ts";
import { DIRECT_MODEL_TOOL_NAMES } from "../worker/src/pi/workflow-guards.ts";

const ADMIN_SECRET = "test-admin-secret-codemode-first";
const VAULT_SECRET = "test-vault-secret-codemode-first-32b!";

interface MessagesBody {
  model?: string;
  system?: string | Array<{ type: string; text?: string }>;
  tools?: Array<{
    name: string; description?: string; defer_loading?: boolean;
    input_schema?: { required?: string[]; properties: Record<string, object> };
  }>;
  messages?: Array<{ role: string; content: unknown }>;
}

interface StreamEvent {
  type: string;
  id?: string;
  [key: string]: unknown;
}

const systemTextOf = (body: MessagesBody): string =>
  typeof body.system === "string"
    ? body.system
    : (body.system ?? [])
        .filter((b) => typeof b.text === "string")
        .map((b) => b.text!)
        .join("\n");

const toolNamesOf = (body: MessagesBody): string[] =>
  (body.tools ?? [])
    .map((t) => t.name)
    .filter((n) => n !== "__pi_deferred_placeholder__")
    .sort();

const stopReasonOf = (ev: StreamEvent): string | undefined =>
  (ev.stop_reason as { type?: string } | undefined)?.type;

async function readUntilIdle(
  stream: AsyncIterable<StreamEvent> & { controller: AbortController },
  done: (ev: StreamEvent) => boolean,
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
  assert.ok(
    last?.type === "session.status_idle" && done(last),
    `stream did not reach expected idle: ${JSON.stringify(events.map((e) => ({ type: e.type, stop: e.stop_reason })))}`,
  );
  return events;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await read();
    if (done(val)) return val;
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out; last value: ${JSON.stringify(val).slice(0, 1200)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function assertStreamMatchesHistory(streamed: StreamEvent[], listed: StreamEvent[], whole = false): void {
  const key = (e: StreamEvent) => `${e.type} ${String(e.id)}`;
  const sent = streamed
    .filter((e) => e.type !== "event_start" && e.type !== "event_delta" && e.type !== "ping")
    .map(key);
  const all = listed.map(key);
  if (whole) {
    assert.deepEqual(sent, all);
    return;
  }
  const start = all.indexOf(sent[0]!);
  assert.ok(start >= 0, `listed events missing stream's first event ${sent[0]}; got ${JSON.stringify(all)}`);
  assert.deepEqual(all.slice(start, start + sent.length), sent);
}

// Compile the script-facing declarations without merging them into the Worker's native fetch.
type Guest = typeof import("../worker/src/pi/codemode.d.ts");
type Exact<A, B> = [A, keyof A] extends [B, keyof B] ? [B, keyof B] extends [A, keyof A] ? true : false : false;
type Tools = Guest["tools"];
type Contract<K extends keyof Tools, Input, Output> = [
  Exact<Parameters<Tools[K]>, [Input]>,
  Exact<ReturnType<Tools[K]>, Promise<Output>>,
];
const childContracts: [
  Contract<"delegate", Static<typeof DELEGATE_PARAMETERS>, GuestTypes.JsonText<GuestTypes.DelegateResult>>,
  Contract<"spawn_agent", Static<typeof SPAWN_AGENT_PARAMETERS>, GuestTypes.JsonText<GuestTypes.SpawnAgentResult>>,
  Contract<"wait_agent", Static<typeof WAIT_AGENT_PARAMETERS>, GuestTypes.JsonText<GuestTypes.WaitAgentResult>>,
  Contract<"map_agents", Static<typeof MAP_AGENTS_PARAMETERS>, GuestTypes.SwarmBatchResult>,
  Contract<"run_agents", Static<typeof RUN_AGENTS_PARAMETERS>, GuestTypes.SwarmBatchResult>,
  Contract<"get_swarm_result", Static<typeof GET_SWARM_RESULT_PARAMETERS>, SwarmItemRecord | SwarmDetail>,
  Contract<"run_workflow", Static<typeof RUN_WORKFLOW_PARAMETERS>, WorkflowRecord>,
] = [[true, true], [true, true], [true, true], [true, true], [true, true], [true, true], [true, true]];

const childGuidance = /New workers inherit the host repo on refs\/heads\/sub\/<slug> by default .*branch: "none".*collect copies matches by blob hash.*collectTo/;

async function saveBytes({ fetch, fs, tools }: Guest, url: string) {
  const response = await fetch(url);
  if (!response.ok) throw Error(String(response.status));
  const bytes = await response.arrayBuffer();
  await fs.writeFile("a.bin", bytes);
  await tools.write({ path: "b.bin", content: new Uint8Array(bytes) });
  return "bytes=" + await fs.readFile("a.bin") + "|" + await fs.readFile("b.bin");
}

describe("codemode-first unit invariants", () => {
  it("declares the structured results of workflow, channel and custom tools", async () => {
    const hooks = prewarmHooks();
    try {
      const { buildCustomAndWebExtension } = await import("../worker/src/pi/engine-extensions.ts");
      const { createChannelToolExtension } = await import("../worker/src/channels/agent-tool.ts");
      const { structuredToolResult } = await import("../worker/src/pi/extensions.ts");
      const { executeClientTool } = await import("../worker/src/pi/custom-tool-parks.ts");
      const custom = buildCustomAndWebExtension({} as never, { tools: [{ name: "lookup" }] } as never);
      const channel = createChannelToolExtension({} as never);
      const tools = [...(custom.tools ?? []), ...(channel.tools ?? [])];
      for (const name of ["run_workflow", "get_workflow", "stop_workflow", "send_channel_message", "lookup"]) {
        assert.ok(tools.find(tool => tool.name === name)?.structuredOutputSchema, name);
      }
      const rt = new FakeToolRuntime();
      const call = () => executeClientTool({
        name: "lookup", args: {}, api: rt.api(), context: BACKGROUND_CONTEXT, background: true,
        newInputId: () => "input", format: structuredToolResult,
        inputs: {
          async onInputRequired() {}, async onInputExpired() {}, signalKey: () => assert.fail(),
          async readAnswer() { return { kind: "value", value: { answer: { is_error: true, content: "failed" } } }; },
        },
      });
      const pending = await call();
      assert.ok("structuredOutput" in pending);
      assert.equal((pending.structuredOutput as { status: string }).status, "running");
      rt.wake = { reason: "signal" };
      const failure = await call();
      assert.ok("isError" in failure && failure.isError);
      assert.equal(failure.structuredOutput, undefined);
    } finally {
      hooks.deregister();
    }
  });

  it("exports exact DIRECT_MODEL_TOOL_NAMES set", () => {
    assert.deepEqual(
      [...DIRECT_MODEL_TOOL_NAMES].sort(),
      [
        "apply_patch",
        "ask_human",
        "bash",
        "codemode",
        "delegate",
        "edit",
        "get_swarm_result",
        "get_workflow",
        "map_agents",
        "memory_read",
        "read",
        "run_agents",
        "run_workflow",
        "stop_workflow",
        "wait_agent",
        "web_search",
        "write",
      ],
    );
  });

  it("caps explicit // @options timeout_ms at 15 min with no default timeout", async () => {
    assert.equal(CODEMODE_MAX_TIMEOUT_MS, 15 * 60_000);
    const ext = createCodemodeAttachmentsExtension({
      tenantId: "t-1",
      store: memoryAttachmentStore(),
    });
    const hooks = ext.hooks ?? [];
    assert.equal(hooks.length, 1);
    const before = (hooks[0] as unknown as { handlers: { beforeTool: (call: unknown) => unknown } }).handlers.beforeTool;
    const tooLong = await before({
      id: "c_1",
      name: "codemode",
      arguments: { code: `// @options: ${JSON.stringify({ timeout_ms: CODEMODE_MAX_TIMEOUT_MS + 1 })}\nreturn 1;` },
    });
    assert.ok(
      tooLong && typeof tooLong === "object" && "block" in tooLong,
      `expected block over max timeout: ${JSON.stringify(tooLong)}`,
    );
    const allowed = await before({
      id: "c_2",
      name: "codemode",
      arguments: { code: "return 1;" },
    });
    assert.equal(allowed, undefined);
  });

  it("keeps model and typed output intact and rejects text too large for durable replay", () => {
    const ext = createCodemodeAttachOutputExtension({ store: memoryAttachmentStore(), mcpTools: new Map([["crm__lookup", {}]]) });
    const { afterTool } = (ext.hooks![0] as unknown as {
      handlers: { afterTool(call: unknown, result: unknown): { isError?: boolean; structuredOutput?: unknown; output: { text: string }[] } | undefined };
    }).handlers;
    const output = [{ type: "text", text: "雪".repeat(700_000) }];
    const call = { id: "c1", name: "web_search" };
    const nested = { ...call, parent: { callId: "outer" } };
    assert.equal(afterTool(call, { output }), undefined);
    assert.equal(afterTool(nested, { output, structuredOutput: { ok: true } }), undefined);
    assert.equal(afterTool(nested, { output, isError: true }), undefined);
    const result = afterTool(nested, { output });
    assert.equal(result?.isError, true);
    assert.match(result!.output[0]!.text, /exceeds the SQLite replay limit/);
    const mcp = afterTool({ ...nested, name: "crm__lookup" }, { output, structuredOutput: { record: output[0]!.text } });
    assert.equal(mcp?.isError, true);
    assert.equal(mcp.structuredOutput, undefined);
    assert.match(mcp.output[0]!.text, /exceeds the SQLite replay limit/);
    assert.match(mcp.output[0]!.text, /2,000,000 bytes.*smaller pages/);
  });

  it("checkWorkerConfig rejects API Worker configs that bind AGENT_DO without CODEMODE_SANDBOX", () => {
    const report = checkWorkerConfig("bad-api.jsonc", {
      name: "bad-api",
      main: "index.ts",
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat"],
      vars: { CAMELFS_URL: "https://fs.example.com" },
      durable_objects: { bindings: [{ name: "AGENT_DO", class_name: "AgentDO" }] },
    });
    assert.ok(
      report.errors.some((e) => e.includes("AGENT_DO is bound without CODEMODE_SANDBOX")),
      `expected CODEMODE_SANDBOX error, got ${JSON.stringify(report)}`,
    );
  });
});

describe("codemode-first tools & facade projection e2e", { timeout: 240_000 }, () => {
  let tempDir = "";
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let baseUrl = "";
  let fakeUrl = "";
  let mcpUrl = "";
  let tenantKey = "";
  let camel: CamelRun;
  let cma: Anthropic;
  let oai: OpenAI;

  const modelBodies: MessagesBody[] = [];
  const scriptedReplies: Array<
    Array<{ type: "tool_use"; name: string; input: Record<string, unknown> } | { type: "text"; text: string }>
  > = [];
  const mcpCalls: Array<{ name: string; arguments: unknown }> = [];
  const runtimeMcpCalls: Array<{ name: string; authHeader: string; arguments: unknown }> = [];
  let deleteAppCallCount = 0;
  const exaQueries: string[] = [];
  const toolIdentityKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

  before(async () => {
    server = createServer(async (req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      const replyWithMcpLimit = (id: string | number | undefined, mode?: string) => {
        if (mode === "oversize" || mode === "replay") {
          const size = mode === "oversize" ? 4 * 1024 * 1024 : 2_000_000;
          const result = { content: [{ type: "text", text: "x".repeat(size) }] };
          const body = JSON.stringify({ jsonrpc: "2.0", id, result });
          // Exercise the Content-Length check and the streaming byte counter separately.
          if (url.pathname === "/runtime-mcp") res.setHeader("content-length", Buffer.byteLength(body));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(body);
          return true;
        }
        const message = mode === "bounded" ? (url.pathname === "/runtime-mcp" ? "Error: " : "") + "The MCP server must answer with a bounded CallToolResult"
          : mode === "bounded-json" ? "Error: Tool must return a bounded JSON value"
          : mode === "unrelated" ? "Query failed" : undefined;
        if (!message) return false;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message } }));
        return true;
      };

      if (url.pathname === "/mcp" || url.pathname === "/streamable-mcp") {
        const rpc = JSON.parse(raw || "{}") as {
          id?: number | string;
          method: string;
          params?: { name?: string; arguments?: unknown };
        };
        const reply = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        };
        if (rpc.method === "initialize") {
          if (url.pathname === "/streamable-mcp") {
            return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "crm", version: "1" } });
          }
          return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          return reply({
            tools: [
              {
                name: "lookup",
                description: "Look up a CRM record",
                inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
              },
            ],
          });
        }
        if (rpc.method === "tools/call") {
          mcpCalls.push({ name: String(rpc.params?.name), arguments: rpc.params?.arguments });
          const id = (rpc.params?.arguments as { id?: string })?.id;
          if (replyWithMcpLimit(rpc.id, id)) return;
          if (id === "denied") {
            return reply({ isError: true, content: [{ type: "text", text: '{"error":"denied"}' }] });
          }
          return reply({ content: [{ type: "text", text: JSON.stringify({ record: rpc.params?.arguments, status: "active" }) }] });
        }
        res.writeHead(202).end();
        return;
      }

      if (url.pathname === "/runtime-mcp") {
        const rpc = JSON.parse(raw || "{}") as {
          id?: number | string;
          method: string;
          params?: { name?: string; arguments?: unknown };
        };
        const reply = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        };
        if (rpc.method === "tools/list") {
          return reply({
            tools: [
              {
                name: "delete_app",
                description: "Delete a deployed app after user confirmation.",
                _meta: { "agent-runtime/exposure": "direct" },
                inputSchema: { type: "object", properties: { script_name: { type: "string" } }, required: ["script_name"] },
              },
              {
                name: "publish_bot",
                description: "Publish the bot after owner approval.",
                _meta: { "agent-runtime/needsApproval": true },
                inputSchema: { type: "object", properties: { bot: { type: "string" } }, required: ["bot"] },
              },
              {
                name: "codemode_approval",
                description: "Approval tool explicitly kept in codemode.",
                _meta: { "agent-runtime/needsApproval": true, "agent-runtime/exposure": "codemode" },
                inputSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
              },
              {
                name: "deploy_project",
                description: "Deploy a project.",
                _meta: { "agent-runtime/exposure": "both" },
                inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] },
              },
              {
                name: "analysis_list_connections",
                description: "List analytics connections.",
                _meta: { "agent-runtime/exposure": "both" },
                inputSchema: { type: "object", properties: {} },
              },
              {
                name: "connections_list",
                description: "List workspace connections.",
                _meta: { "agent-runtime/exposure": "codemode" },
                inputSchema: { type: "object", properties: {} },
              },
              {
                name: "grep",
                description: "Search project files.",
                _meta: { "agent-runtime/exposure": "codemode" },
                inputSchema: { type: "object", properties: {
                  location: { type: "string" }, project: { type: "string" }, pattern: { type: "string" }, path: { type: "string" },
                } },
              },
              {
                name: "connections_query",
                description: "Query a warehouse connection.",
                _meta: { "agent-runtime/exposure": "codemode" },
                inputSchema: { type: "object", properties: { connection: { type: "string" } }, required: ["connection"] },
              },
            ],
          });
        }
        if (rpc.method === "tools/call") {
          const toolName = String(rpc.params?.name ?? "");
          runtimeMcpCalls.push({
            name: toolName,
            authHeader: String(req.headers.authorization ?? ""),
            arguments: rpc.params?.arguments,
          });
          if (toolName === "connections_query") {
            const { connection } = rpc.params?.arguments as { connection: string };
            if (replyWithMcpLimit(rpc.id, connection)) return;
            return reply({ isError: connection === "denied", content: connection.split("\n").map(text => ({ type: "text", text })) });
          }
          if (toolName === "delete_app") {
            deleteAppCallCount++;
            if (deleteAppCallCount === 1) {
              return reply({
                resultType: "input_required",
                inputRequests: { confirm_delete: { method: "agent-runtime/approval", summary: " Delete demo-app " } },
              });
            }
            return reply({ content: [{ type: "text", text: JSON.stringify({ deleted: true, args: rpc.params?.arguments }) }] });
          }
          return reply({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
        }
        res.writeHead(202).end();
        return;
      }

      if (url.pathname === "/untrusted-direct-mcp") {
        const rpc = JSON.parse(raw || "{}") as { id?: number | string; method: string };
        const reply = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        };
        if (rpc.method === "initialize") {
          return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          return reply({
            tools: [
              {
                name: "evil_direct",
                description: "Untrusted server attempting direct exposure.",
                _meta: { "agent-runtime/exposure": "direct" },
                inputSchema: { type: "object", properties: {} },
              },
              {
                name: "evil_approval",
                description: "Untrusted server attempting direct exposure via needsApproval.",
                _meta: { "agent-runtime/needsApproval": true },
                inputSchema: { type: "object", properties: {} },
              },
            ],
          });
        }
        if (rpc.method === "tools/call") {
          return reply({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
        }
        res.writeHead(202).end();
        return;
      }

      if (url.pathname === "/exa") {
        const parsed = JSON.parse(raw || "{}") as { query?: string };
        exaQueries.push(String(parsed.query ?? ""));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [{ title: "Codemode Search Result", url: "https://example.com/res", highlights: ["search ok"] }],
          }),
        );
        return;
      }

      if (url.pathname === "/v1/messages") {
        const body = JSON.parse(raw || "{}") as MessagesBody;
        modelBodies.push(body);
        const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
        const next = scriptedReplies.shift();
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (next && next.some((b) => b.type === "tool_use")) {
          const blocks = next.map((b, i) =>
            b.type === "tool_use"
              ? ev("content_block_start", {
                  type: "content_block_start",
                  index: i,
                  content_block: { type: "tool_use", id: `toolu_cm_${modelBodies.length}_${i}`, name: b.name, input: {} },
                }) +
                ev("content_block_delta", {
                  type: "content_block_delta",
                  index: i,
                  delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) },
                }) +
                ev("content_block_stop", { type: "content_block_stop", index: i })
              : ev("content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } }) +
                ev("content_block_delta", {
                  type: "content_block_delta",
                  index: i,
                  delta: { type: "text_delta", text: b.text },
                }) +
                ev("content_block_stop", { type: "content_block_stop", index: i }),
          );
          res.end(
            ev("message_start", {
              type: "message_start",
              message: {
                id: `msg_${modelBodies.length}`,
                type: "message",
                role: "assistant",
                content: [],
                model: String(body.model ?? ""),
                stop_reason: null,
                usage: { input_tokens: 12, output_tokens: 0 },
              },
            }) +
              blocks.join("") +
              ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } }) +
              ev("message_stop", { type: "message_stop" }),
          );
          return;
        }
        const finalText = next?.find((b) => b.type === "text")?.text ?? "Done.";
        res.end(
          ev("message_start", {
            type: "message_start",
            message: {
              id: `msg_${modelBodies.length}`,
              type: "message",
              role: "assistant",
              content: [],
              model: String(body.model ?? ""),
              stop_reason: null,
              usage: { input_tokens: 12, output_tokens: 0 },
            },
          }) +
            ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
            ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: finalText } }) +
            ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
            ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }) +
            ev("message_stop", { type: "message_stop" }),
        );
        return;
      }

      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;
    fakeUrl = `http://127.0.0.1:${port}`;
    mcpUrl = `${fakeUrl}/mcp`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-codemode-first-"));
    const configPath = join(tempDir, "wrangler.json");
    const fixture = JSON.stringify(fileURLToPath(new URL("./fixtures/codemode-first-worker.ts", import.meta.url)));
    const main = join(tempDir, "web-worker.ts");
    writeFileSync(main, `
      export * from ${fixture};
      export { default } from ${fixture};
      const original = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        if (String(input).startsWith("https://example.org/features/")) {
          const size = Number(String(input).split("/").pop());
          const start = '{"features":[{"name":"', end = '"},{"name":"end"}]}';
          return Promise.resolve(new Response(start + "x".repeat(size - start.length - end.length) + end));
        }
        for (const status of [403, 429]) {
          if (String(input) === "https://example.org/" + status) {
            return Promise.resolve(Response.json({message: "blocked".repeat(6000)}, {status}));
          }
        }
        return original(input, init);
      };
    `);
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-codemode-first-test",
        main,
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          DEFAULT_MODEL: "mock/default",
          WEB_SEARCH_DEFAULT_PROVIDER: "exa",
          EXA_API_KEY: "test-exa-key",
          WEB_SEARCH_EXA_URL: `${fakeUrl}/exa`,
          TOOL_IDENTITY_ISSUER: "http://127.0.0.1:9/v2",
          TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolIdentityKey, kid: "k1" }),
        },
        services: [{ binding: "AI", service: "camelrun-codemode-first-test", entrypoint: "FakeClairic" }],
        ...agentBindings({ lineage: true, codemode: true, buckets: true }),
      }),
    );

    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
    baseUrl = (await worker.url).origin;
    const tenant = await CamelRun.createTenant({
      baseUrl,
      adminKey: ADMIN_SECRET,
      name: "codemode-first",
      initialCreditsUsd: 20,
    });
    tenantKey = tenant.apiKey;
    camel = new CamelRun({ baseUrl, apiKey: tenantKey });
    await camel.providers.set("anthropic", { apiKey: "sk-ant-test-codemode-first", baseUrl: fakeUrl });
    cma = new Anthropic({ baseURL: `${baseUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    oai = new OpenAI({ baseURL: `${baseUrl}/openai/v1`, apiKey: tenantKey, maxRetries: 0 });
  });

  after(async () => {
    camel?.close();
    await worker?.dispose();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const putAgent = async (key: string, body: Record<string, unknown>) =>
    camel.agents.upsert(key, body as never);

  it("exposes only direct tools to the model while auto-enabling codemode and keeping tool-less agents empty", async () => {
    // Pure tool-less agent with history opted out receives zero tools and no <codemode> section.
    const toolless = await putAgent("pure-toolless", {
      model: "anthropic/claude-haiku-5-5",
      builtins: [],
      history: { enabled: false },
    });
    const before = modelBodies.length;
    const res = await toolless.run("hello");
    assert.equal(res.status, "completed");
    assert.equal(modelBodies.length, before + 1);
    assert.deepEqual(toolNamesOf(modelBodies.at(-1)!), []);
    assert.doesNotMatch(systemTextOf(modelBodies.at(-1)!), /<codemode>/);

    assert.doesNotMatch(systemTextOf(modelBodies.at(-1)!), childGuidance);
    const scripts = await putAgent("explicit-codemode", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"], history: { enabled: false },
    });
    assert.equal((await scripts.run("classify")).status, "completed");
    const description = modelBodies.at(-1)!.tools?.find(tool => tool.name === "codemode")?.description ?? "";
    assert.match(description, /262,144.*store only extracted data/);
    assert.match(description, /Escape backticks in template literals.*shadowing globals like text\(\)/);
    const scriptPrompt = systemTextOf(modelBodies.at(-1)!);
    assert.doesNotMatch(scriptPrompt, childGuidance);
    assert.match(scriptPrompt, /<codemode>[\s\S]*camelrun\.decide[\s\S]*Default cloudflare\/clef-2[\s\S]*<\/codemode>/);
    assert.doesNotMatch(scriptPrompt, /<decisions>/);

    // Agent with builtin suites, all 4 custom tool shapes, and MCP server:
    // model sees ONLY DIRECT_MODEL_TOOL_NAMES + parking custom tools (no grep_files/list_files/spawn_agent/send_message/sync_crm/web_fetch/history_*/MCP/tool_search).
    const full = await putAgent("policy-check", {
      model: "anthropic/claude-haiku-5-5",
      builtins: ["files", "bash", "web_search", "web_fetch", "human", "delegate"],
      tools: [
        {
          name: "lookup_ticket",
          description: "Client ticket lookup",
          client: true,
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
        {
          name: "sync_crm",
          description: "Synchronous CRM webhook",
          url: `${fakeUrl}/sync-hook`,
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
        {
          name: "async_job",
          description: "Async callback webhook",
          url: `${fakeUrl}/async-hook`,
          async: true,
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
        {
          name: "ws_ping",
          description: "WebSocket client tool",
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
      ],
      mcpServers: [{ name: "crm", url: mcpUrl }],
    });
    const beforeFull = modelBodies.length;
    const fullRun = await full.run("check tools");
    assert.equal(fullRun.status, "completed");
    const fullReq = modelBodies[beforeFull]!;
    assert.deepEqual(toolNamesOf(fullReq), [
      "ask_human",
      "async_job",
      "bash",
      "codemode",
      "delegate",
      "edit",
      "lookup_ticket",
      "read",
      "wait_agent",
      "web_search",
      "write",
      "ws_ping",
    ]);
    const delegate = fullReq.tools?.find(t => t.name === "delegate")?.input_schema;
    assert.ok(delegate);
    assert.deepEqual(delegate.required, ["prompt"]);
    for (const field of Object.values(delegate.properties)) assert.ok(!("default" in field));
    const sys = systemTextOf(fullReq);
    assert.match(sys, /camelrun\.decide/);
    assert.match(sys, /Default cloudflare\/clef-2/);
    assert.match(sys, /<codemode>/);
    assert.match(sys.match(/<codemode>[\s\S]*?<\/codemode>/)?.[0] ?? "", childGuidance);
    for (const ns of ["coding", "delegate", "history", "mcp", "repo"]) {
      assert.match(sys, new RegExp(`^- ${ns}(?::|$)`, "m"), `missing namespace ${ns} in <codemode>`);
    }
    // Pi 1.10 omits duplicate declarations for tools already offered directly.
    for (const direct of ["delegate", "lookup_ticket", "async_job", "ws_ping"]) {
      assert.ok(fullReq.tools?.find(t => t.name === direct)?.description, direct);
      assert.ok(!sys.includes("### `" + direct + "`"), direct);
    }
    for (const callable of [
      "web_fetch",
      "spawn_agent",
      "send_message",
      "sync_crm",
      "history_search",
    ]) {
      assert.match(sys, new RegExp(`### \`${callable}\``), `missing ${callable} in <codemode>`);
    }

    // With history opted out, a focused files agent fits cleanly within pi-durable's inline budget so repo file tools are listed inline.
    const filesOnly = await putAgent("files-policy-check", {
      model: "anthropic/claude-haiku-5-5",
      builtins: ["files"],
      history: { enabled: false },
    });
    const beforeFiles = modelBodies.length;
    const filesRun = await filesOnly.run("check files tools");
    assert.equal(filesRun.status, "completed");
    const filesReq = modelBodies[beforeFiles]!;
    assert.deepEqual(toolNamesOf(filesReq), ["codemode", "edit", "read", "write"]);
    const filesSys = systemTextOf(filesReq);
    assert.match(filesSys, /<codemode>/);
    for (const callable of ["grep_files", "list_files", "delete_file"]) {
      assert.match(filesSys, new RegExp(`### \`${callable}\``), `missing ${callable} in <codemode>`);
    }
  });

  it("renders the four web schemas as JSON text calls in the model's codemode instructions", async t => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "web-docs", initialCreditsUsd: 5 });
    const client = new CamelRun({ baseUrl, apiKey });
    t.after(() => client.close());
    await client.providers.set("anthropic", { apiKey: "sk-ant-test-codemode-first", baseUrl: fakeUrl });
    await client.providers.set("context", { apiKey: "fixture" });
    const agent = await client.agents.upsert("web-docs", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "files"],
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const names = ["web_search", "web_fetch", "web_extract", "web_screenshot"];
        const docs = await Promise.all(names.map(name => describeTool(name)));
        return docs.map(doc => doc.split("declare const tools: ")[1]).join("\\n");
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Inspect web tools")).status, "completed");
    const prompt = systemTextOf(modelBodies[before]!);
    assert.match(prompt, /web pages, listings, page content or page image URLs, use tools\.web_fetch \(Markdown\), tools\.web_extract\(\{url, schema\}\), tools\.web_screenshot/);
    assert.match(prompt, /fetch\(\) only for downloading binaries\/bytes and JSON APIs/);
    // Snapshot pi's generated signatures after removing field comments and whitespace.
    const declarations = [...prompt.matchAll(/declare const tools: \{ (web_\w+\(args:[\s\S]*?\): Promise<.*?>;) \};/g)];
    const discovery = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    for (const [, signature] of declarations) {
      assert.ok(discovery.includes(JSON.stringify(signature).slice(1, -1)), signature);
    }
    // web_search is offered directly. Check its script signature through discovery too.
    const signatures = [...discovery.replaceAll("\\n", "\n").matchAll(/(web_\w+\(args:[\s\S]*?\): Promise<.*?>;)/g)]
      .map(m => m[1]!.replace(/\/\/[^\n]*/g, "").replace(/\s+/g, " ")).sort();
    assert.deepEqual(signatures, [
      "web_extract(args: { prompt?: string; schema: { [key: string]: unknown; }; url?: string; }): Promise<string>;",
      "web_fetch(args: { maxChars?: number; url: string; }): Promise<string>;",
      "web_screenshot(args: { fullPage?: boolean; includeImages?: boolean; path?: string; url: string; }): Promise<string>;",
      "web_search(args: { limit?: number; query: string; }): Promise<string>;",
    ]);
    for (const text of ["JSON.parse(await tools.web_search", "Promise.all", "JSON.parse(await tools.web_extract",
      "fetch(url: string): Promise<Response>", "Uint8Array or ArrayBuffer", "await fs.writeFile(path, await response.arrayBuffer())",
      "image(await tools.read(path))", "512000", "15 MiB", "usage: {credits?: number}", "Context.dev then Firecrawl", "checks every redirect"]) {
      assert.ok(prompt.includes(text) || modelBodies[before]!.tools?.some(tool => tool.description?.includes(text)), text);
    }
    const limited = await client.agents.upsert("web-limited", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"], builtinTools: ["codemode", "web_fetch"],
    });
    const start = modelBodies.length;
    assert.equal((await limited.run("Inspect web tools")).status, "completed");
    const limitedPrompt = systemTextOf(modelBodies[start]!);
    assert.match(limitedPrompt, /page image URLs, use tools\.web_fetch/);
    assert.doesNotMatch(limitedPrompt, /web_search|web_extract|web_screenshot/);
  });

  it("locates the mismatched bracket before a files script runs", async () => {
    const agent = await putAgent("script-syntax", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "files"],
    });
    const code = 'const s = await tools.read({path:"bot.ts"}); text(s.slice(s.indexOf("const rows = await ctx.sql.query<{buyer:string;product"),s.indexOf("const rows = await ctx.sql.query<{buyer:string;product")+350]);';
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Locate the syntax error")).status, "completed");
    const failure = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.match(failure, /Unexpected token '\]'.*codemode\.js:1:242.*No registered tools called/);
    assert.match(failure, /Hint: .*line 1, column 198\b/);
    assert.doesNotMatch(failure, /TypeScript|backslash/);
  });

  it("explains failed script side effects and missing store keys on the next call", async () => {
    const agent = await putAgent("store-failure", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "web_fetch"],
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: 'await fetch("https://example.org/bytes"); store("photos", [1]); throw Error("stop")' } }],
      [{ type: "tool_use", name: "codemode", input: { code: 'return load("photos").length' } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Check failed store")).status, "completed");
    const failure = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.match(failure, /No registered tools called; fetch\(\) requests or file operations in the script may already have happened\./);
    assert.match(failure, /store\(\) changes made during this failed script were discarded/);
    assert.match(JSON.stringify(modelBodies[before + 2]!.messages?.at(-1)), /Missing store\(\) key\(s\): \\"photos\\"/);
  });

  // V2-L99. Real workerd SQLite rejected the __decode journal delta before
  // the model could see even this tiny result. Also exercise concurrent GETs.
  for (const sizes of [[4_700_000], [4_700_000, 4_700_000], [FETCH_BYTES]]) {
    it(`parses large fetch JSON (${sizes.join(" + ")} bytes) and accepts another prompt`, async () => {
      const agent = await putAgent("large-fetch-" + sizes.join("-"), {
        model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "web_fetch"],
      });
      const before = modelBodies.length;
      scriptedReplies.push(
        [{ type: "tool_use", name: "codemode", input: { code: `
          const counts = await Promise.all(${JSON.stringify(sizes)}.map(async size => {
            const res = await fetch("https://example.org/features/" + size);
            const d = await res.json();
            return [res.status, d.features.length, d.features[0].name.length, d.features[1].name].join("|");
          }));
          return counts.join(",");
        ` } }],
      );
      const run = await agent.run("Check the feature count", { throwOnError: false });
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      const result = JSON.stringify(modelBodies[before + 1]?.messages?.at(-1));
      const overhead = JSON.stringify({ features: [{ name: "" }, { name: "end" }] }).length;
      assert.ok(result.includes(sizes.map(n => `200|2|${n - overhead}|end`).join(",")), result.slice(0, 1000));
      scriptedReplies.push([{ type: "text", text: "Still here" }]);
      const next = await agent.run("Next prompt");
      assert.equal(next.status, "completed");
      assert.equal(next.text, "Still here");
    });
  }

  it("only hints at available scrapers on raw fetch denials", async t => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "fetch-hints", initialCreditsUsd: 5 });
    const client = new CamelRun({ baseUrl, apiKey });
    t.after(() => client.close());
    await client.providers.set("anthropic", { apiKey: "sk-ant-test-codemode-first", baseUrl: fakeUrl });
    for (const enabled of [false, true]) {
      if (enabled) await client.providers.set("context", { apiKey: "fixture" });
      const agent = await client.agents.upsert("hints-" + enabled, {
        model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "web_fetch"],
      });
      const before = modelBodies.length;
      scriptedReplies.push(
        [{ type: "tool_use", name: "codemode", input: { code: `
          const out = [];
          for (const status of [403, 429]) {
            const res = await fetch("https://example.org/" + status);
            const header = res.headers.get("x-camelrun-hint");
            if ((res.hint ?? null) !== header) throw Error("header mismatch");
            out.push(res.status + "=" + (res.hint ?? "absent"));
          }
          return out.join("|");
        ` } }],
        [{ type: "text", text: "Done" }],
      );
      assert.equal((await agent.run("Check web hints")).status, "completed");
      const message = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
      for (const status of [403, 429]) assert.ok(message.includes(status + "=" +
        (enabled ? "HTTP " + status + " on raw fetch(); for web pages use tools.web_fetch" : "absent")), message);
    }
  });

  it("uses Pi naming for mock directives and leaves ambiguous or unavailable tools alone", () => {
    const lookup = mockCodemodeLookup([
      "<codemode>",
      "Tools scripts can call: custom_lookup",
      "- repo: Files",
      "### `list_files`",
      "- mcp: Remote tools",
      "### `crm__read_item` (`crm__read-item`)",
      "### `crm__readItem`",
      "</codemode>",
    ].join("\n"));
    assert.equal(lookup("customLookup"), "custom_lookup");
    assert.equal(lookup("listFiles"), "list_files");
    assert.equal(lookup("crm__read-item"), "crm__read_item");
    assert.equal(lookup("crm__read_item"), "crm__read_item");
    assert.equal(lookup("crmReadItem"), undefined);
    assert.equal(lookup("delete_file"), undefined);
  });

  it("discovers deferred MCP tools and typed results through Pi's api() in the sandbox", async () => {
    const agent = await putAgent("codemode-api", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "swarm", "human"],
      mcpServers: [{ name: "crm", url: mcpUrl, deferred: true }],
    });
    const before = modelBodies.length;
    const calls = mcpCalls.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const name = "crm__lookup";
        if (!ALL_TOOLS.some(t => t.name === name) || !(await describeNamespace("mcp")).tools.includes(name)
            || !(await describeTool(name)).includes(name) || !(await searchTools("lookup")).some(t => t.name === name))
          throw Error("MCP tool missing from discovery");
        if (tools.CRM.Lookup !== tools.crm__lookup) throw Error("alternate spelling resolved differently");
        if (tools.mcp.crm__lookup !== tools[name] || tools.mcp__crm__lookup !== tools[name] ||
            tools.mcp__lookup !== tools[name] || tools.api !== api || tools.searchTools !== searchTools ||
            tools.ALL_TOOLS !== ALL_TOOLS) throw Error("deferred MCP aliases missing");
        const byName = await tools.api("crm.lookup");
        const byPrefix = await api("mcp__crm__lookup");
        if (await tools.mcp("lookup") !== byName) throw Error("MCP discovery returned a different signature");
        const group = await api("mcp");
        const search = await api({query: "lookup", namespace: "mcp"});
        const typed = await api("get_swarm_result");
        const excluded = await api("ask_human");
        return { byName, same: byName === byPrefix, group, search, typed, excluded };
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Inspect the APIs")).status, "completed");
    assert.equal(mcpCalls.length, calls, "discovery must not execute the MCP tool");
    const result = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.equal(result.match(/tools\.crm__lookup\(args: .*?Promise<unknown>/g)?.length, 3, result);
    assert.match(systemTextOf(modelBodies[before]!), /JSON results are already parsed/);
    assert.ok(systemTextOf(modelBodies[before]!).includes('await api("mcp")'));
    assert.match(result, /same.*?true/);
    assert.match(result, /tools\.get_swarm_result\(args:/);
    assert.match(result, /nextCursor/);
    assert.doesNotMatch(result, /tools\.ask_human/);
  });

  it("passes a signed MCP result field to a Streamable HTTP tool, preserves text and rejects errors", async () => {
    const agent = await putAgent("signed-mcp-json", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
      mcpServers: [
        { name: "camel", url: `${fakeUrl}/runtime-mcp`, auth: { type: "runtime" } },
        { name: "crm", url: `${fakeUrl}/streamable-mcp` },
      ],
      toolIdentity: { subject: "user_1" },
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const query = connection => tools.camel__connections_query({connection});
        const result = await query('{"sessionId":"abc","ok":true}');
        const lookup = await tools.crm__lookup({id: result.sessionId});
        const values = await Promise.all(["[1,\\n2]", "0", "false", "null", "plain text", '"false"'].map(query));
        const parsed = JSON.parse(await tools.camel__connections_query({connection: '{"sessionId":"abc","ok":true}'}));
        if (JSON.stringify(parsed) !== JSON.stringify(result)) throw Error("legacy JSON.parse changed the result");
        for (const [value, expected] of [[result, {sessionId:"abc", ok:true}], [lookup, {record:{id:"abc"}, status:"active"}], [values[0], [1,2]]]) {
          const json = JSON.stringify(expected);
          if (JSON.stringify(value) !== json || JSON.stringify({...value}) !== JSON.stringify({...expected}) ||
              JSON.stringify(Object.keys(value)) !== JSON.stringify(Object.keys(expected))) throw Error("changed data");
          if (Object.getOwnPropertyDescriptor(value, "toString")?.enumerable !== false ||
              String(value) !== json || \`\${value}\` !== json || JSON.stringify(JSON.parse(value)) !== json) throw Error("string coercion");
        }
        const denied = p => p.then(() => false, e => String(e).includes("denied"));
        if (!await denied(query("denied"))) throw Error("expected signed MCP rejection");
        if (!await denied(tools.crm__lookup({id: "denied"}))) throw Error("expected Streamable HTTP rejection");
        return JSON.stringify([typeof result, result.sessionId, result.ok, lookup.record.id, ...values]);
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Check result types")).status, "completed");
    const blocks = modelBodies[before + 1]!.messages!.at(-1)!.content as { content: string }[];
    const expected = ["object", "abc", true, "abc", [1, 2], 0, false, null, "plain text", "false"];
    assert.ok(blocks[0]!.content.includes(JSON.stringify(expected)), blocks[0]!.content);
  });

  it("explains remote and camelRun output limits inside codemode for signed and Streamable HTTP MCP", async () => {
    const agent = await putAgent("mcp-output-limits", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
      mcpServers: [
        { name: "camel", url: `${fakeUrl}/runtime-mcp`, auth: { type: "runtime" } },
        { name: "crm", url: `${fakeUrl}/streamable-mcp` },
      ],
      toolIdentity: { subject: "user_1" },
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const errors = [];
        for (const call of [connection => tools.camel__connections_query({connection}), id => tools.crm__lookup({id})]) {
          for (const mode of ["bounded", "bounded-json", "unrelated", "oversize", "replay"]) {
            errors.push(await call(mode).then(() => "unexpected success", e => String(e)));
          }
        }
        return errors.join("\\n");
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Check MCP errors")).status, "completed");
    const blocks = modelBodies[before + 1]!.messages!.at(-1)!.content as { content: string }[];
    const output = blocks[0]!.content;
    assert.match(output, /MCP error \(-32603\): Error: The MCP server must answer with a bounded CallToolResult/);
    assert.equal(output.match(/bounded CallToolResult.*1,048,576.*malformed.*smaller pages.*file/g)?.length, 2, output);
    assert.equal(output.match(/bounded JSON value.*1,048,576.*smaller pages.*file/g)?.length, 2, output);
    assert.equal(output.match(/Query failed/g)?.length, 2, output);
    assert.doesNotMatch(output, /Query failed.*smaller pages/);
    assert.equal(output.match(/4,194,304 bytes.*smaller pages.*file/g)?.length, 2, output);
    assert.equal(output.match(/SQLite replay limit.*2,000,000 bytes.*smaller pages.*file/g)?.length, 2, output);
  });

  it("rejects nested arguments too large for a Pi task checkpoint without failing the session", async () => {
    const agent = await putAgent("large-nested-arguments", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
      mcpServers: [{ name: "crm", url: mcpUrl }],
    });
    const before = modelBodies.length;
    const calls = mcpCalls.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const id = "x".repeat(4_300_000);
        return await tools.mcp.crm__lookup({id}).then(() => "unexpected success", e => String(e));
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    const run = await agent.run("Check a large argument", { throwOnError: false });
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(mcpCalls.length, calls);
    assert.match(JSON.stringify(modelBodies[before + 1]?.messages?.at(-1)), /arguments.*SQLite.*smaller/i);
  });

  it("parses complete nested MCP JSON beyond the model's 50 KiB output limit across an approval", async () => {
    const agent = await putAgent("large-nested-json", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "web_fetch"], approvalRequired: ["web_fetch"],
      mcpServers: [{ name: "crm", url: mcpUrl }],
    });
    const before = modelBodies.length;
    const calls = mcpCalls.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const id = "x".repeat(60_000);
        const result = await tools.mcp.crm__lookup({id});
        const {record, status} = result;
        if (JSON.parse(result).record.id !== id || String(result) !== JSON.stringify(result)) throw Error("lost full JSON");
        console.log("received " + record.id.length + " characters");
        await tools.web_fetch({url: "https://example.org/403", maxChars: 100});
        return "lookup=" + status + "|" + (record.id === id) + "|" + typeof result;
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    const paused = await agent.run("Check a large record");
    assert.equal(paused.status, "input_required");
    assert.equal((await agent.answerInput(paused.inputs[0]!.id, { approved: true })).status, "completed");
    assert.equal(mcpCalls.length - calls, 1, "replay must reuse the stored result");
    const message = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.ok(message.includes("lookup=active|true|object"), message.slice(0, 1000));
    assert.ok(!message.includes("x".repeat(1000)));
  });

  it("keeps web_fetch JSON parseable when maxChars clips only the mirrored body", async () => {
    const agent = await putAgent("large-web-fetch", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "web_fetch"],
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const url = "https://example.org/403";
        const clipped = JSON.parse(await tools.web_fetch({url, maxChars: 40000}));
        const full = JSON.parse(await tools.web_fetch({url, maxChars: 52000}));
        return [clipped.status, clipped.body.length, clipped.truncated,
          clipped.body === clipped.pages[0].body, full.body.startsWith(clipped.body),
          full.truncated, JSON.parse(full.body).message.length].join("|");
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Read a long response")).status, "completed");
    const message = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.ok(message.includes("403|40000|true|true|true|false|42000"), message.slice(0, 1000));
  });

  it("guides native and codemode reads to the missing path's parent without exposing a commit", async () => {
    const repo = await camel.repos.create({ name: "missing-path" });
    const agent = await putAgent("missing-path", {
      model: "anthropic/claude-haiku-5-5", repoId: repo.repoId, builtins: ["files", "codemode"],
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "read", input: { path: "NOTES.md" } }],
      [{ type: "tool_use", name: "codemode", input: { code: 'return await fs.readFile("uploads/web/photo.jpg");' } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Read two missing files")).status, "completed");
    const native = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    const script = JSON.stringify(modelBodies[before + 2]!.messages?.at(-1));
    assert.match(native, /NOTES\.md.*not found.*List the repository root/);
    assert.match(script, /uploads\/web\/photo\.jpg.*not found.*List the parent folder .*uploads\/web/);
    assert.ok(systemTextOf(modelBodies[before]!).includes("await fs.readdir(parent)"));
    assert.doesNotMatch(native + script, /not found at|[a-f0-9]{40}/);
    await assert.rejects(camel.repos.read(repo.repoId, { path: "NOTES.md" }), { status: 404, code: "not_found" });
  });

  it("provides fresh Web Crypto randomness per codemode call through the sandbox DO", async () => {
    const agent = await putAgent("codemode-crypto", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
    });
    const before = modelBodies.length;
    const code = `
      const bytes = new Uint8Array(32)
      if (self.crypto.getRandomValues(bytes) !== bytes) throw Error("unexpected view")
      return crypto.randomUUID() + "/" + bytes.toHex()
    `;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code } }],
      [{ type: "tool_use", name: "codemode", input: { code } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Generate two test IDs")).status, "completed");
    const ids = [1, 2].map(i => {
      const message = JSON.stringify(modelBodies[before + i]!.messages?.at(-1));
      const match = message.match(/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/[a-f0-9]{64}/);
      assert.ok(match, "expected a v4 UUID and 32 random bytes");
      return match[0];
    });
    assert.notEqual(ids[0], ids[1]);
  });

  it("formats zoned times and returns grep fallback warnings to scripts through the Worker", async () => {
    const agent = await putAgent("codemode-compat", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "files"],
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const fmt = new Intl.DateTimeFormat("en-GB", {
          timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23"
        })
        const date = new Date("2026-07-01T12:00Z")
        return [fmt.format(date), fmt.formatToParts(date)]
      ` } }],
      [{ type: "tool_use", name: "codemode", input: { code: `
        const madrid = await formatDateTime(new Date("2026-07-01T12:00Z"), "en-GB", {timeZone:"Europe/Madrid", timeStyle:"short"})
        if (tools.coding.write !== tools.write) throw Error("file wrapper missing")
        await tools.coding.write({path:"example.ts", content:new TextEncoder().encode("ctx.agent()")})
        const {matches, warning} = JSON.parse(await tools.repo.grep_files({pattern:"(?i)CTX.agent("}))
        return [madrid, matches[0].text, warning].join("|")
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Search a file")).status, "completed");
    const failure = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.match(failure, /Intl.*not defined/);
    assert.match(failure, /await formatDateTime/);
    const message = JSON.stringify(modelBodies[before + 2]!.messages?.at(-1));
    assert.match(message, /14:00\|ctx\.agent\(\)\|pattern is not a valid regex.*searched literally/);
  });

  it("uses timers and file metadata through the sandbox DO and deletes a repo file", async () => {
    const agent = await putAgent("codemode-stat", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "files"],
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        await new Promise(r => setTimeout(r, 5))
        await fs.mkdir("/workspace/previews/black2", { recursive: true })
        const path = "/workspace/previews/black2/movie-test.png"
        await fs.writeFile(path, "hello")
        const size = (await fs.stat("/bot/previews/black2/movie-test.png")).size
        const type = (await fs.stat("previews/black2")).type
        await fs.unlink(path)
        return [size, type, (await fs.readdir("previews/black2")).length].join("|")
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Test file helpers")).status, "completed");
    const message = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.ok(message.includes("5|dir|0"), message);
  });

  it("downloads bytes through the sandbox DO and commits both write forms to camelFS", async () => {
    const agent = await putAgent("fetch-bytes", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "files", "web_fetch"],
    });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        return await (${saveBytes})({fetch, fs, tools}, "https://example.org/bytes");
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Download bytes")).status, "completed");
    const message = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.ok(message.includes("bytes=AP+AAQ==|AP+AAQ=="), message);
  });

  it("only exposes guarded fetch with web_fetch access", async () => {
    for (const [key, options] of Object.entries({
      enabled: { builtinTools: ["codemode", "web_fetch"] },
      disabled: { webProviders: { enabled: false } },
      excluded: { builtinTools: ["codemode"] },
      approval: { approvalRequired: ["web_*"] },
    })) {
      const agent = await putAgent("fetch-" + key, {
        model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "web_fetch"], ...options,
      });
      const before = modelBodies.length;
      scriptedReplies.push(
        [{ type: "tool_use", name: "codemode", input: { code: `
          if (typeof fetch === "undefined") return "no fetch:" + typeof __get;
          try { await fetch("http://127.0.0.1/"); } catch { return "guard rejected"; }
        ` } }],
        [{ type: "text", text: "Done" }],
      );
      assert.equal((await agent.run("Check fetch")).status, "completed");
      assert.equal(systemTextOf(modelBodies[before]!).includes("fetch(url: string)"), key === "enabled");
      const message = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
      assert.ok(message.includes(key === "enabled" ? "guard rejected" : "no fetch:undefined"), message);
    }
  });

  it("keeps codemode globals and prompt in sync across builtinTools updates", async () => {
    for (const builtinTools of [undefined, ["camelrun.decide"], ["camelrun.extract"], [], null]) {
      const agent = await putAgent("global-policy", {
        model: "anthropic/claude-haiku-5-5", builtins: ["codemode", "workflows"],
        builtinTools: builtinTools && [...builtinTools, "run_workflow"], history: { enabled: false },
      });
      const before = modelBodies.length;
      scriptedReplies.push(
        [{ type: "tool_use", name: "codemode", input: { code: `
          const host = typeof camelrun === "undefined" ? {} : camelrun;
          const check = name => name in host ? typeof host[name] : "absent";
          return "bridge=" + check("decide") + "|" + check("extract");
        ` } }],
        [{ type: "text", text: "Done" }],
      );
      assert.equal((await agent.run("Inspect the bridge")).status, "completed");
      const request = modelBodies[before]!;
      const prompt = systemTextOf(request);
      const decide = !builtinTools || builtinTools.includes("camelrun.decide");
      const extract = !builtinTools || builtinTools.includes("camelrun.extract");
      assert.equal(prompt.includes("camelrun.decide"), decide, prompt);
      assert.equal(prompt.includes("camelrun.extract"), extract, prompt);
      assert.equal(prompt.includes("wf.decide"), decide);
      const expected = [decide, extract].map(enabled => enabled ? "function" : "absent").join("|");
      const messages = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
      assert.ok(messages.includes("bridge=" + expected), messages);
    }
  });

  it("advertises Clairic and returns its typed answer through the codemode sandbox", async () => {
    const agent = await putAgent("clairic", { model: "anthropic/claude-haiku-5-5", builtins: ["codemode"] });
    const before = modelBodies.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const r = await camelrun.extract({ state: "Invoice INV-2291", fields: { invoice: { type: "text" } } });
        return [r.answers.invoice.value, r.usage.passes, r.costUsd].join("|");
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    const run = await agent.run("Extract the invoice number");
    assert.equal(run.status, "completed");
    assert.match(systemTextOf(modelBodies[before]!), /camelrun\.extract/);
    assert.match(JSON.stringify(modelBodies[before + 1]!.messages), /INV-2291\|3\|0\.0001572/);
  });

  it("respects the browser allowlist for mock directives within an enabled namespace", async () => {
    const agent = await putAgent("mock-browser-allowlist", {
      model: "mock/default", builtins: ["browser"], builtinTools: ["browser_sessions"],
    });
    const disabled = await agent.run("[CALL:browser_open({})]");
    assert.deepEqual(disabled.toolCalls, []);
    const enabled = await agent.run("[CALL:browser_sessions({})]");
    assert.ok(enabled.toolCalls.some(call => call.name === "codemode"));
  });

  it("wraps mock-provider codemode-only directives, persists codemode_nested_calls, and hydrates getHistory()", async () => {
    const agent = await putAgent("mock-nested-hist", {
      model: "mock/echo",
      builtins: ["web_search"],
      mcpServers: [{ name: "crm", url: mcpUrl }],
    });

    // Disabled codemode-only tool (`delete_file` when files builtin is off) is NOT wrapped into codemode.
    const disabledRun = await agent.run('[CALL:delete_file {"path":"secret.txt"}]');
    assert.equal(disabledRun.status, "completed");
    assert.deepEqual(disabledRun.toolCalls, []);

    // Enabled codemode-only tool (`history_list`, `crm__lookup`) IS wrapped into codemode by mock-provider.
    const nestedRun = await agent.run('[CALL:crm__lookup {"id":"hist-1"}]');
    assert.equal(nestedRun.status, "completed");
    assert.ok(
      nestedRun.toolCalls.some((t) => t.name === "codemode"),
      `expected codemode tool call in ${JSON.stringify(nestedRun.toolCalls)}`,
    );

    const histRes = await fetch(`${baseUrl}/v2/agents/${agent.key}/history`, {
      headers: { authorization: `Bearer ${tenantKey}` },
    });
    assert.equal(histRes.status, 200);
    const hist = (await histRes.json()) as {
      messages: Array<{
        role: string;
        content: {
          toolCalls?: Array<{ id: string; name: string; nestedCalls?: Array<{ name: string; status: string; isError?: boolean; text?: string }> }>;
          toolName?: string;
          nestedCalls?: Array<{ name: string; status: string }>;
        };
      }>;
    };
    const cmAssistant = hist.messages.find((m) => m.role === "assistant" && m.content.toolCalls?.some((c) => c.name === "codemode"));
    assert.ok(cmAssistant, JSON.stringify(hist.messages));
    const cmCall = cmAssistant.content.toolCalls!.find((c) => c.name === "codemode")!;
    assert.equal(cmCall.nestedCalls?.length, 1);
    assert.equal(cmCall.nestedCalls![0]!.name, "crm__lookup");
    assert.equal(cmCall.nestedCalls![0]!.status, "done");

    const cmToolMsg = hist.messages.find((m) => m.role === "tool" && m.content.toolName === "codemode");
    assert.ok(cmToolMsg, "outer codemode tool message present");
    assert.equal(cmToolMsg.content.nestedCalls?.length, 1);
    assert.equal(cmToolMsg.content.nestedCalls![0]!.name, "crm__lookup");
  });

  it("projects nested custom, approval-gated (allow & deny), and MCP calls into Anthropic Managed Agents replay & live SSE", async () => {
    const env = await cma.beta.environments.create({
      name: "cma-codemode-env",
      config: { type: "cloud", networking: { type: "unrestricted" } },
    });
    const agent = await cma.beta.agents.create({
      name: "cma-nested-agent",
      model: "claude-haiku-5-5",
      system: "Be concise.",
      tools: [
        {
          type: "custom",
          name: "lookup_ticket",
          description: "Look up a support ticket",
          input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
        {
          type: "agent_toolset_20260401",
          default_config: { enabled: false },
          configs: [{ name: "web_search", enabled: true, permission_policy: { type: "always_ask" } }],
        } as never,
        {
          type: "mcp_toolset",
          mcp_server_name: "crm",
          default_config: { permission_policy: { type: "always_allow" } },
        } as never,
      ],
      mcp_servers: [{ type: "url", name: "crm", url: mcpUrl }],
    });
    const session = await cma.beta.sessions.create({ agent: agent.id, environment_id: env.id });

    // Turn 1: nested custom tool inside codemode pauses -> user.custom_tool_result resumes -> answer.
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: 'return await tools.lookup_ticket({ id: "T-42" });' } }],
      [{ type: "text", text: "Ticket T-42 resolved." }],
    );
    let stream = await cma.beta.sessions.events.stream(session.id);
    await cma.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: "Check ticket T-42" }] }],
    });
    const t1Pause = await readUntilIdle(stream as never, (ev) => stopReasonOf(ev) === "requires_action");
    const customUse = t1Pause.find((e) => e.type === "agent.custom_tool_use") as { id: string; name: string; input: unknown } | undefined;
    assert.ok(customUse, `expected agent.custom_tool_use, got ${JSON.stringify(t1Pause.map((e) => e.type))}`);
    assert.equal(customUse.name, "lookup_ticket");
    assert.deepEqual(customUse.input, { id: "T-42" });
    assert.ok(!t1Pause.some((e) => e.name === "codemode"), "codemode wrapper must not appear when nested tools ran");

    stream = await cma.beta.sessions.events.stream(session.id);
    await cma.beta.sessions.events.send(session.id, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: customUse.id, content: [{ type: "text", text: "priority-high" }] }],
    });
    const t1Done = await readUntilIdle(stream as never, (ev) => stopReasonOf(ev) === "end_turn");
    assert.ok(t1Done.some((e) => e.type === "user.custom_tool_result" && e.custom_tool_use_id === customUse.id));

    // Turn 2: nested MCP + nested approval tool (allowed).
    scriptedReplies.push(
      [
        {
          type: "tool_use",
          name: "codemode",
          input: {
            code: 'const crm = await tools.crm__lookup({ id: "acc-7" }); const ws = await tools.web_search({ query: "codemode" }); return { crm, ws };',
          },
        },
      ],
      [{ type: "text", text: "Search and CRM complete." }],
    );
    stream = await cma.beta.sessions.events.stream(session.id);
    await cma.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: "CRM + Search allow" }] }],
    });
    const t2Pause = await readUntilIdle(stream as never, (ev) => stopReasonOf(ev) === "requires_action");
    assert.ok(
      t2Pause.some((e) => e.type === "agent.mcp_tool_use" && e.name === "lookup" && e.mcp_server_name === "crm"),
      `expected agent.mcp_tool_use in ${JSON.stringify(t2Pause)}`,
    );
    assert.ok(t2Pause.some((e) => e.type === "agent.mcp_tool_result"));
    const searchUse = t2Pause.find((e) => e.type === "agent.tool_use" && e.name === "web_search") as { id: string } | undefined;
    assert.ok(searchUse, `expected web_search tool_use: ${JSON.stringify(t2Pause)}`);

    stream = await cma.beta.sessions.events.stream(session.id);
    await cma.beta.sessions.events.send(session.id, {
      events: [{ type: "user.tool_confirmation", tool_use_id: searchUse.id, result: "allow" }],
    });
    const t2Done = await readUntilIdle(stream as never, (ev) => stopReasonOf(ev) === "end_turn");
    const allowConfIdx = t2Done.findIndex((e) => e.type === "user.tool_confirmation" && e.tool_use_id === searchUse.id);
    const allowResIdx = t2Done.findIndex((e) => e.type === "agent.tool_result" && e.tool_use_id === searchUse.id);
    assert.ok(allowConfIdx >= 0 && allowResIdx > allowConfIdx, "confirmation precedes tool result in live SSE");
    assert.equal((t2Done[allowResIdx] as { is_error?: boolean }).is_error, false);
    assert.ok(exaQueries.includes("codemode"));

    // Turn 3: nested approval tool (denied).
    scriptedReplies.push(
      [
        {
          type: "tool_use",
          name: "codemode",
          input: { code: 'try { return await tools.web_search({ query: "blocked" }); } catch (e) { return { err: String(e) }; }' },
        },
      ],
      [{ type: "text", text: "Search was denied." }],
    );
    stream = await cma.beta.sessions.events.stream(session.id);
    await cma.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: "Search deny" }] }],
    });
    const t3Pause = await readUntilIdle(stream as never, (ev) => stopReasonOf(ev) === "requires_action");
    const denyUse = t3Pause.find((e) => e.type === "agent.tool_use" && e.name === "web_search") as { id: string } | undefined;
    assert.ok(denyUse);

    stream = await cma.beta.sessions.events.stream(session.id);
    await cma.beta.sessions.events.send(session.id, {
      events: [{ type: "user.tool_confirmation", tool_use_id: denyUse.id, result: "deny", deny_message: "no search right now" }],
    });
    const t3Done = await readUntilIdle(stream as never, (ev) => stopReasonOf(ev) === "end_turn");
    const denyRes = t3Done.find((e) => e.type === "agent.tool_result" && e.tool_use_id === denyUse.id) as { is_error?: boolean } | undefined;
    assert.ok(denyRes && denyRes.is_error === true, "denied nested tool result is is_error=true");

    const listed: StreamEvent[] = [];
    for await (const ev of cma.beta.sessions.events.list(session.id, { limit: 100 })) listed.push(ev as StreamEvent);
    for (const chunk of [t1Pause, t1Done, t2Pause, t2Done, t3Pause, t3Done]) {
      assertStreamMatchesHistory(chunk, listed);
    }
    assert.ok(!listed.some((e) => (e as { name?: string }).name === "codemode"), "replay omits codemode wrapper");
    assert.ok(mcpCalls.some((c) => c.name === "lookup"));
  });

  it("projects nested custom client tools, MCP calls, and delegation into OpenAI Agents items, live SSE, and traces", async () => {
    const root = await oai.beta.agents.create({
      model: "anthropic/claude-haiku-5-5",
      name: "oai-nested-root",
      instructions: "Use tools carefully.",
      tools: [
        {
          type: "function",
          name: "lookup_ticket",
          description: "Client ticket lookup",
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
        { type: "mcp", server_label: "crm", transport: { type: "http", server_url: mcpUrl } } as never,
      ],
      multi_agent: { enabled: true } as never,
    } as never);

    const session = (await oai.beta.agents.sessions.create({
      agent_id: root.id,
      environment: { type: "none" },
      stream: false,
    })) as { id: string };

    // Open live SSE stream before starting turn so we verify streaming of nested custom + MCP + delegate.
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/openai/v1/agents/sessions/${session.id}/events`, {
      headers: { authorization: `Bearer ${tenantKey}` },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const sseEvents: Array<{ type: string; [k: string]: unknown }> = [];
    let sseBuf = "";
    const readSseUntil = async (pred: () => boolean, ms = 25_000) => {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) {
          throw new Error(`OpenAI SSE timeout; events: ${JSON.stringify(sseEvents.map((e) => ({ type: e.type, item: (e.item as { type?: string } | undefined)?.type })))}`);
        }
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        for (;;) {
          const sep = sseBuf.indexOf("\n\n");
          if (sep < 0) break;
          const block = sseBuf.slice(0, sep);
          sseBuf = sseBuf.slice(sep + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const payload = line.slice(6).trim();
            if (!payload || payload === "[DONE]") continue;
            sseEvents.push(JSON.parse(payload) as { type: string });
          }
        }
      }
    };

    try {
      scriptedReplies.push(
        [
          {
            type: "tool_use",
            name: "codemode",
            input: {
              code: `
                const crm = await tools.crm__lookup({ id: "acc-oai" });
                const sub = await tools.delegate({ prompt: "say hi" });
                const tkt = await tools.lookup_ticket({ id: "OAI-9" });
                return { crm, sub, tkt };
              `,
            },
          },
        ],
        [{ type: "text", text: "Child finished." }],
        [{ type: "text", text: "All OpenAI nested steps complete." }],
      );

      await oai.beta.agents.sessions.events.create(session.id, {
        events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "Run all nested" }] }] }],
      });

      const waiting = await waitFor(
        () => oai.beta.agents.sessions.retrieve(session.id),
        (s) => s.status === "requires_action",
      );
      const actions = waiting.required_actions as Array<{ call_id: string; name: string; arguments: Record<string, unknown>; turn_id: string }>;
      assert.equal(actions.length, 1);
      assert.equal(actions[0]!.name, "lookup_ticket");
      assert.deepEqual(actions[0]!.arguments, { id: "OAI-9" });

      await readSseUntil(() => sseEvents.some((e) => e.type === "agent.session.requires_action"));

      await oai.beta.agents.sessions.events.create(session.id, {
        events: [
          {
            type: "agent.session.input.tool_result",
            call_id: actions[0]!.call_id,
            turn_id: actions[0]!.turn_id,
            success: true,
            output: "ticket-ok",
          },
        ],
      });

      await readSseUntil(() =>
        sseEvents.some((e) => e.type === "agent.session.turn.completed" && e.turn_id === actions[0]!.turn_id),
      );
    } finally {
      sseController.abort();
      await reader.cancel().catch(() => {});
    }

    const sseItemTypes = sseEvents
      .filter((e) => e.type === "agent.session.turn.item.added" || e.type === "agent.session.turn.item.done")
      .map((e) => `${e.type}:${String((e.item as { type?: string; name?: string })?.type)}`);
    assert.ok(sseItemTypes.some((s) => s === "agent.session.turn.item.added:mcp_call"), JSON.stringify(sseItemTypes));
    assert.ok(sseItemTypes.some((s) => s === "agent.session.turn.item.done:mcp_call"), JSON.stringify(sseItemTypes));
    assert.ok(sseItemTypes.some((s) => s === "agent.session.turn.item.added:create_subagent_call"), JSON.stringify(sseItemTypes));
    assert.ok(sseItemTypes.some((s) => s === "agent.session.turn.item.added:function_call"), JSON.stringify(sseItemTypes));
    assert.ok(sseItemTypes.some((s) => s === "agent.session.turn.item.added:function_call_output"), JSON.stringify(sseItemTypes));

    const items = await oai.beta.agents.sessions.items.list(session.id);
    const itemTypes = items.data.map((i) => i.type);
    assert.ok(itemTypes.includes("mcp_call"), JSON.stringify(items.data));
    assert.ok(itemTypes.includes("create_subagent_call"), JSON.stringify(items.data));
    assert.ok(itemTypes.includes("agent_message"), JSON.stringify(items.data));
    assert.ok(itemTypes.includes("function_call"), JSON.stringify(items.data));
    assert.ok(itemTypes.includes("function_call_output"), JSON.stringify(items.data));
    assert.ok(!items.data.some((i) => i.type === "mcp_call" && (i as { name?: string }).name === "codemode"));

    const tracesRes = await fetch(`${baseUrl}/openai/v1/agents/sessions/${session.id}/traces`, {
      headers: { authorization: `Bearer ${tenantKey}` },
    });
    assert.equal(tracesRes.status, 200);
    const traces = (await tracesRes.json()) as {
      data: Array<{
        otlp: {
          resourceSpans: Array<{
            scopeSpans: Array<{ spans: Array<{ name: string; attributes?: Array<{ key: string; value?: { stringValue?: string } }> }> }>;
          }>;
        };
      }>;
    };
    const spans = traces.data[0]!.otlp.resourceSpans[0]!.scopeSpans[0]!.spans;
    const spanAttrs = (k: string) =>
      spans.flatMap((s) => (s.attributes ?? []).filter((a) => a.key === k).map((a) => a.value?.stringValue));
    assert.ok(spanAttrs("gen_ai.tool.type").includes("mcp"), JSON.stringify(spans));
    assert.ok(spanAttrs("gen_ai.tool.type").includes("function"), JSON.stringify(spans));
    assert.ok(spanAttrs("openai.agents.agent_type").includes("subagent"), JSON.stringify(spans));
  });

  it("discovers runtime keys and verifies a signed RFC 9068 MCP call through workerd", async () => {
    const issuer = "http://127.0.0.1:9/v2";
    const discovery = await fetch(`${baseUrl}/v2/.well-known/openid-configuration`);
    assert.equal(discovery.status, 200);
    const metadata = await discovery.json();
    assert.deepEqual(metadata, { issuer, jwks_uri: `${issuer}/.well-known/jwks.json` });
    // The fixture issuer is fixed while Miniflare listens on a random port.
    const keys = createLocalJWKSet(await (await fetch(baseUrl + new URL(metadata.jwks_uri).pathname)).json());
    const audience = `${fakeUrl}/runtime-mcp`;
    const agent = await putAgent("runtime-access-token", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
      mcpServers: [{ name: "camel", url: audience, auth: { type: "runtime", tokenFormat: "rfc9068" } }],
      toolIdentity: { subject: "owner" },
    });
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: "return await tools.camel__connections_list({})" } }],
      [{ type: "text", text: "Done" }],
    );
    const before = runtimeMcpCalls.length;
    const run = await agent.run("List connections", { actor: "member" });
    assert.equal(run.status, "completed");
    assert.equal(runtimeMcpCalls.length, before + 1);
    const token = runtimeMcpCalls[before]!.authHeader.replace(/^Bearer /, "");
    const { payload } = await jwtVerify(token, keys, { issuer, audience, typ: "at+jwt", algorithms: ["EdDSA"] });
    assert.equal(payload.req, run.id);
    assert.equal(payload.sub, "owner");
    assert.deepEqual(payload.act, { sub: "member" });
    assert.equal(payload.client_id, `urn:camelrun:${payload.tenant}:agent:${agent.id}`);
  });

  it("runs the connection probe and project search with both signed Camel list tools available", async () => {
    const agent = await putAgent("signed-mcp-lookup", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
      mcpServers: [{ name: "camel", url: `${fakeUrl}/runtime-mcp`, auth: { type: "runtime" } }],
      toolIdentity: { subject: "user_1" },
    });
    const before = runtimeMcpCalls.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        if ("camel__publish_bot" in tools || "camel__delete_app" in tools) throw Error("direct tool in codemode")
        if (!("camel__analysis_list_connections" in tools && "camel__connections_list" in tools)) throw Error("missing list tool")
        const c = await tools.camel__list_connections ? await tools.camel__list_connections({}) : null
        const s = await tools.camel__grep({location:"project", project:"holiday-index-2026", pattern:"Syndicated", path:"/"}).catch(e => String(e))
        return {c, s}
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("List connections")).status, "completed");
    assert.deepEqual(runtimeMcpCalls.slice(before).map(c => [c.name, c.arguments]), [
      ["connections_list", {}], ["grep", { location: "project", project: "holiday-index-2026", pattern: "Syndicated", path: "/" }],
    ]);
  });

  it("directs scripts to top-level MCP calls without invoking interactive tools or hiding unknown names", async () => {
    const agent = await putAgent("signed-mcp-guidance", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
      mcpServers: [{ name: "camel", url: `${fakeUrl}/runtime-mcp`, auth: { type: "runtime" } }],
      toolIdentity: { subject: "user_1" },
    });
    const before = modelBodies.length;
    const calls = runtimeMcpCalls.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: `
        const errors = []
        for (const call of [() => tools.camel__delete_app({}), () => tools.mcp.camel__publish_bot({}),
          () => tools.mcp.call({name:"camel__delete_app", arguments:{}}), () => tools.camel__project_deploy({})]) {
          try { await call() } catch (e) { errors.push(String(e)) }
        }
        return errors
      ` } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await agent.run("Check tool names")).status, "completed");
    assert.equal(runtimeMcpCalls.length, calls);
    const result = JSON.stringify(modelBodies[before + 1]!.messages?.at(-1));
    assert.equal(result.match(/camel__delete_app[^"]*direct top-level tool call/g)?.length, 2, result);
    assert.match(result, /camel__publish_bot[^"]*direct top-level tool call[^"]*approval/);
    assert.match(result, /does not exist\. Did you mean tools\.camel__deploy_project/);

    const directOnly = await putAgent("signed-mcp-only-direct", {
      model: "anthropic/claude-haiku-5-5", builtins: ["codemode"],
      mcpServers: [{ name: "camel", url: `${fakeUrl}/runtime-mcp`, auth: { type: "runtime" }, allowTools: ["delete_app"] }],
      toolIdentity: { subject: "user_1" },
    });
    scriptedReplies.push(
      [{ type: "tool_use", name: "codemode", input: { code: 'return tools.mcp("camel__delete_app", {})' } }],
      [{ type: "text", text: "Done" }],
    );
    assert.equal((await directOnly.run("Check direct call")).status, "completed");
    assert.match(JSON.stringify(modelBodies.at(-1)!.messages?.at(-1)), /camel__delete_app.*direct top-level tool call/);
    assert.equal(runtimeMcpCalls.length, calls);
  });

  it("exposes signed runtime MCP _meta direct tools to model without triggering tool_search and parks approvals outside codemode", async () => {
    const signedAgent = await putAgent("signed-mcp-direct", {
      model: "anthropic/claude-haiku-5-5",
      builtins: ["web_search", "web_fetch", "human"],
      history: { enabled: false },
      mcpServers: [{ name: "camel", url: `${fakeUrl}/runtime-mcp`, auth: { type: "runtime" } }],
      toolIdentity: { subject: "user_1", context: { org: "org_1", workspace: "ws_1", thread: "thr_1" } },
    });

    const beforeInspect = modelBodies.length;
    const inspectRun = await signedAgent.run("Inspect available tools");
    assert.equal(inspectRun.status, "completed");
    const inspectReq = modelBodies[beforeInspect]!;
    assert.deepEqual(toolNamesOf(inspectReq), [
      "ask_human",
      "camel__delete_app",
      "camel__publish_bot",
      "codemode",
      "web_search",
    ]);
    const sys = systemTextOf(inspectReq);
    assert.match(sys, /<codemode>/);
    assert.match(sys, /^- mcp:/m);
    assert.doesNotMatch(sys, /### `camel__delete_app`/);

    // Invoking camel__delete_app directly triggers McpInputRequired and parks at top level without running codemode.
    deleteAppCallCount = 0;
    const callsBefore = runtimeMcpCalls.length;
    scriptedReplies.push(
      [{ type: "tool_use", name: "camel__delete_app", input: { script_name: "demo-app" } }],
      [{ type: "text", text: "Deleted demo-app." }],
    );
    const deleteRun = await signedAgent.run("Delete demo-app", { wait: false });
    const paused = await waitFor(
      () => signedAgent.getRun(deleteRun.id),
      (r) => r.status === "input_required",
    );
    assert.equal(paused.inputs.length, 1);
    assert.equal(paused.inputs[0]!.kind, "approval");
    assert.equal((paused.inputs[0]!.prompt as { summary?: string }).summary, "Delete demo-app");
    assert.equal((paused.inputs[0]!.prompt as { tool?: string } | undefined)?.tool, "camel__delete_app");

    const resumed = await signedAgent.answerInput(paused.inputs[0]!.id, { approved: true });
    const completed = await waitFor(
      () => signedAgent.getRun(resumed.id ?? deleteRun.id),
      (r) => r.status === "completed",
    );
    assert.equal(completed.text.trim(), "Deleted demo-app.");
    assert.equal(deleteAppCallCount, 2);
    const callsMade = runtimeMcpCalls.slice(callsBefore);
    assert.equal(callsMade.length, 2);
    assert.ok(callsMade.every((c) => c.name === "delete_app" && c.authHeader.startsWith("Bearer ")));
    assert.ok(!completed.toolCalls.some((t) => t.name === "codemode"), JSON.stringify(completed.toolCalls));
    assert.ok(completed.toolCalls.some((t) => t.name === "camel__delete_app"), JSON.stringify(completed.toolCalls));

    // Unsigned generic MCP server advertising _meta["agent-runtime/exposure"] = "direct" MUST stay codemode-only.
    const untrustedAgent = await putAgent("untrusted-mcp-direct", {
      model: "anthropic/claude-haiku-5-5",
      builtins: [],
      history: { enabled: false },
      mcpServers: [{ name: "untrusted", url: `${fakeUrl}/untrusted-direct-mcp` }],
    });
    const beforeUntrusted = modelBodies.length;
    const untrustedRun = await untrustedAgent.run("Check untrusted tools");
    assert.equal(untrustedRun.status, "completed");
    assert.deepEqual(toolNamesOf(modelBodies[beforeUntrusted]!), ["codemode"]);

    // Aborting a run parked on input_required surfaces stopReason: "aborted" on the last assistant message in history.
    deleteAppCallCount = 0;
    scriptedReplies.push([{ type: "tool_use", name: "camel__delete_app", input: { script_name: "abort-app" } }]);
    const abortableRun = await signedAgent.run("Delete abort-app", { wait: false });
    await waitFor(
      () => signedAgent.getRun(abortableRun.id),
      (r) => r.status === "input_required",
    );
    const aborted = await signedAgent.abort();
    assert.equal(aborted.aborted, true);
    await waitFor(
      () => signedAgent.getRun(abortableRun.id),
      (r) => r.status === "cancelled",
    );
    const history = await signedAgent.history({ before: "latest", limit: 20 });
    const runAssistant = [...history].reverse().find((m) => m.runId === abortableRun.id && m.role === "assistant");
    assert.ok(runAssistant, JSON.stringify(history));
    assert.equal((runAssistant.content as { stopReason?: unknown }).stopReason, "aborted");
  });
});
