import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import { prepareAgentRun } from "./api/agent-target.ts";
import { agentDreamingConfig, agentQueueConfig, resolveTenantDefaultModel, upsertHostedMcpAgent } from "./api/agent-upsert.ts";
import { readBoundedRequestTextWithSize, webJson } from "./api/support.ts";
import { DEFAULT_BILLING_LIMIT, MAX_BILLING_LIMIT, readBillingView } from "./billing-activity.ts";
import { requestsDefaultModel } from "./starter-credit.ts";
import { redactAgentConfigFields, redactDefinition, restoreDefinitionForWrite } from "./lib/redact.ts";
import { getAgentStub, type AgentDO } from "./agent-do.ts";
import { assertTenantScope, hasScope, parseRequestCredentials, type ParsedRequestCredentials } from "./auth.ts";
import { CamelFsClient } from "./camelfs.ts";
import { randomId, sha256Hex } from "./crypto.ts";
import { isDomainError, toApiError } from "./effect/errors.ts";
import { languageInput } from "./lib/language.ts";
import { listV2Models } from "./models.ts";
import {
  OAUTH_ACCESS_PREFIX,
  oauthIssuerFor,
  oauthProtectedResourceDocument,
  oauthResourceOriginFor,
  parseOAuthResourceTarget,
  resolveOAuthAccessToken,
} from "./oauth.ts";
import { DEFAULT_MODEL_ID } from "./pi/models.ts";
import { getSkillStore, normalizeSkillSelectors } from "./skills.ts";
import { startAgentDeletion } from "./agent-deletion.ts";
import { getTenantStub } from "./tenant-do.ts";
import { parsePaginationCursor } from "./tenant/pagination.ts";
import {
  ApiError,
  extractApiError,
  normalizeCompactOnIdleConfig,
  type AgentEventRecord,
  type AgentUpsertInput,
  type AuthContext,
  type BuiltinSuite,
  type Env,
  type PendingInputView,
  type RpcStub,
  type RunRecord,
  type StartRunHints,
  type StartRunInput,
  type StoredMessage,
} from "./types.ts";

export const MCP_SERVER_VERSION = "2.0.0";

export const AGENT_MCP_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
};

const MAX_BODY = 8 * 1024 * 1024;
const MAX_RPC_BODY = 4 * 1024 * 1024;
const MAX_RPC_BATCH = 100;
const SSE_KEEPALIVE_MS = 15_000;
const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const MAX_RESULT = 100_000;
const HEARTBEAT_MS = 20_000;
const TEXT_EVERY_MS = 1_000;
const FALLBACK_POLL_MS = 2_000;
const ELICIT_PREFIX = "input:";

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "input_required"]);
const TERMINAL_EVENT_TYPES = new Set([
  "run_completed",
  "run_failed",
  "run_cancelled",
  "input_required",
]);

const BUILTIN_SUITES = [
  "files",
  "images",
  "browser",
  "bash",
  "codemode",
  "delegate",
  "workflows",
  "web_search",
  "web_fetch",
  "human",
  "skills",
  "tool_search",
] as const satisfies readonly BuiltinSuite[];

const optional = Schema.optionalKey;
const text = Schema.String;
const nonEmptyText = Schema.NonEmptyString;
const textUpTo = (maximum: number) => text.check(Schema.isBetweenLength(1, maximum));
const positiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const positiveIntUpTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }));
const nonNegativeNumber = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const textArray = Schema.mutable(Schema.Array(text));
const builtinArray = Schema.mutable(Schema.Array(Schema.Literals(BUILTIN_SUITES)));
const object = Schema.Record(text, Schema.Unknown);
const headersSchema = Schema.Record(text, text);
const url = text.check(Schema.makeFilter((value) => URL.canParse(value), {
  expected: "a URL",
  toJsonSchema: () => ({ format: "uri" }),
}));

const customToolSchema = Schema.Struct({
  name: nonEmptyText,
  description: optional(text),
  parameters: optional(object),
  url: optional(url),
  headers: optional(headersSchema),
  requiresApproval: optional(Schema.Boolean),
  deferred: optional(Schema.Boolean),
  async: optional(Schema.Boolean),
  callbackTimeoutMs: optional(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 }))),
});

const mcpServerSchema = Schema.Struct({
  name: nonEmptyText,
  url,
  headers: optional(headersSchema),
  deferred: optional(Schema.Boolean),
  auth: optional(Schema.Struct({ type: Schema.Literal("runtime") })),
  audience: optional(text),
  allowTools: optional(textArray),
  denyTools: optional(textArray),
});

const queueConfigSchema = Schema.Struct({
  mode: optional(Schema.Literals(["each", "batch"])),
  windowMs: optional(Schema.Natural),
});

const dreamingConfigSchema = Schema.Struct({
  enabled: optional(Schema.Boolean),
  idleSeconds: optional(Schema.Natural),
});

const compactOnIdleConfigSchema = Schema.NullOr(Schema.Struct({
  enabled: optional(Schema.Boolean),
  idleSeconds: optional(positiveInt),
  minTokens: optional(Schema.Natural),
  keepRecentTokens: optional(Schema.Natural),
}));
const customTools = Schema.mutable(Schema.Array(customToolSchema));
const mcpServers = Schema.mutable(Schema.Array(mcpServerSchema));

function requiredText(value: string | undefined, message: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new ApiError(400, "invalid_request", message);
  return trimmed;
}

function pageWindow(limit?: number, cursor?: string) {
  let offset: number;
  try {
    offset = parsePaginationCursor(cursor);
  } catch (error) {
    throw isDomainError(error) ? toApiError(error) : error;
  }
  return {
    limit: Math.min(200, Math.max(1, Math.floor(limit ?? 50))),
    offset,
    cursor: offset > 0 ? String(offset) : undefined,
  };
}

// Deferred TenantDOs can ignore the options argument and return a bare array.
function legacyPage<T>(rows: T[], offset: number, limit: number) {
  const items = rows.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  return {
    items,
    ...(nextOffset < rows.length ? { nextCursor: String(nextOffset) } : {}),
    total: rows.length,
  };
}

function currentPage<T>(rows: T[], page: { nextCursor?: string; total?: number }, limit: number) {
  return {
    items: Array.isArray(rows) ? rows.slice(0, limit) : [],
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    ...(typeof page.total === "number" ? { total: page.total } : {}),
  };
}

/** Hosted MCP docs; `{{BASE_URL}}` is the deployment's public origin (`withBaseUrl`). */
const CAMELRUN_DOCS: Record<string, string> = {
  index: `# CamelRun v2 Documentation Index

Available topics (call read_docs with topic):
- overview: Architecture, endpoints, authentication, and core concepts
- mcp: Hosted Tenant MCP (/mcp, /v2/mcp) and Per-Agent MCP (/v2/agents/:idOrKey/mcp)
- agents: Durable keyed agents, definitions, forking, runs, history, inputs
- schedules: Cron, interval, and one-shot agent schedules
- camelfs: Versioned CamelFS repositories and file tools
- skills: Tenant-scoped reusable markdown skills
- auth: API keys, agent tokens, and RFC 9728 discovery metadata

Full docs: https://camelai.com/docs/camelrun/overview`,

  overview: `# CamelRun v2 Overview

Base URL: {{BASE_URL}}
- Tenant Hosted MCP: POST /mcp or POST /v2/mcp (Bearer cr_live_...)
- Per-Agent MCP: POST /v2/agents/:idOrKey/mcp (Bearer cr_live_... or agt_tok_...)
- REST API: /v2/agents, /v2/definitions, /v2/skills, /v2/repos, /v2/models, /v2/billing

Agents are durable and keyed: the same key always refers to the same agent and its conversation history until deleted.
Most tools accept either an agent's key or its ID (agt_...).`,

  mcp: `# CamelRun v2 Hosted MCP

## Endpoints
- Tenant MCP: POST {{BASE_URL}}/mcp (and /v2/mcp)
  Requires a tenant API key (Authorization: Bearer cr_live_...).
  Exposes account, billing, models, definitions, skills, agents, runs, inputs, schedules, and CamelFS tools.
- Per-Agent MCP: POST {{BASE_URL}}/v2/agents/:idOrKey/mcp
  Accepts a tenant key or the agent's scoped token (agt_tok_...).
  Exposes one tool: message({ text, requestId? }) with SSE progress notifications and MCP elicitation support.

## Streaming & Long Runs
- Include _meta.progressToken on tools/call to receive SSE progress notifications.
- Use send_message with wait: false to start a run asynchronously, then poll with get_run({ agent, runId }).`,

  agents: `# Agents & Definitions

- Definitions (upsert_definition, list_definitions, get_definition, delete_definition, definition_agents):
  Reusable templates (model, instructions, builtins, skills, tools, mcpServers, repoId, spendLimitUsd).
  Secret headers in mcpServers and custom tools are redacted on read.
- Agents (upsert_agent, configure_agent, list_agents, get_agent, fork_agent, delete_agent):
  Created/updated by durable key. Use configure_agent to patch model, instructions, spendLimitUsd, compactThresholdTokens, skills, repoId, or branch without losing history.
- Runs & Human Inputs (send_message, get_run, get_history, list_inputs, answer_input, abort_agent):
  If a run returns status "input_required", inspect pending inputs via list_inputs and resume with answer_input.`,

  schedules: `# Agent Schedules

Tools: list_schedules, add_schedule, delete_schedule.
Each schedule wakes an agent with a prompt using one of:
- cron (5-field cron expression, e.g. "0 9 * * 1-5"; UTC by default, or timeZone for local wall-clock time)
- intervalSeconds (repeat every N seconds)
- runAt (ISO-8601 timestamp or Unix ms for a one-shot run)

Optional id/name lets you upsert a named schedule; enabled: false pauses it without deleting.`,

  camelfs: `# CamelFS Versioned Repositories

Tools: list_repos, list_files, read_file, write_file, grep_files.
- list_repos supports limit (default 50, max 200), cursor, and prefix filtering.
- Every write_file creates an immutable commit on the target ref (default repo defaultRef) and supports optimistic concurrency via expectedCommit.`,

  skills: `# Tenant Skills

Tools: list_skills, get_skill, upsert_skill, delete_skill.
- Skills are tenant-scoped markdown bundles (slug like "team/deploy-guide", optional tags and reference files).
- Attach skills to agents or definitions via skills: ["team/*"] and include "skills" in builtins so agents can discover and read them on demand.`,

  auth: `# Authentication & Discovery

- Tenant API keys (cr_live_...) grant full tenant access on /mcp, /v2/mcp, /v2/agents/:idOrKey/mcp, and /v2/* REST endpoints.
- Agent tokens (agt_tok_...) are scoped to a single agent on /v2/agents/:idOrKey/mcp and agent run/read/input REST endpoints.
- RFC 9728 Protected Resource Metadata is served at:
  - /.well-known/oauth-protected-resource (resource: /mcp)
  - /.well-known/oauth-protected-resource/mcp (resource: /mcp)
  - /.well-known/oauth-protected-resource/v2/mcp (resource: /v2/mcp)
  - /.well-known/oauth-protected-resource/v2/agents/:idOrKey/mcp`,
};

interface McpExtra {
  requestId: string | number;
  signal: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendMessage(message: Record<string, unknown>): Promise<void>;
}

interface CallToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
  structuredContent?: Record<string, unknown>;
}

interface WaitingElicitation {
  agentId: string;
  requireTrusted: boolean;
  reply: (message: RpcReply, trustedResponder: boolean) => void;
}

const waitingElicitations = new Map<string, WaitingElicitation>();

const HOSTED_MCP_INSTRUCTIONS = `Manage durable agents, definitions, skills, schedules, CamelFS repositories, and account billing on CamelRun v2 ({{BASE_URL}}).

- An agent is durable and keyed: the same key refers to the same agent and its conversation history until deleted. Agent tools accept either the agent's key or its id (agt_...).
- Use upsert_agent to create or update an agent, configure_agent to patch specific settings, fork_agent to branch an agent's history/repo, and send_message to run a prompt (or pass wait: false and check progress with get_run).
- Omit model in upsert_agent or upsert_definition to use the account default (whoami shows defaultModel and any starterCreditUsd/starterCreditModel; starter credit covers azure/gpt-6-luna with no payment upfront).
- If a run pauses with status "input_required", inspect pending items with list_inputs and call answer_input with the inputId to resume the turn.
- Use list_schedules, add_schedule, and delete_schedule to manage cron, interval, or one-shot wake-ups.
- Use list_repos (paginated), list_files, read_file, write_file, and grep_files to inspect and edit versioned CamelFS repositories, and read_docs for concise API/MCP reference.`;

const withBaseUrl = (text: string, origin: string) => text.replaceAll("{{BASE_URL}}", origin);

function publicOriginFor(request: Request, env: Env): string {
  const configured = env.VOICE_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(request.url).origin;
}

export function mcpPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: { ...AGENT_MCP_CORS, "Access-Control-Max-Age": "86400" },
  });
}

export function mcpMethodNotAllowed(): Response {
  return webJson({
    jsonrpc: "2.0",
    error: { code: -32000, message: "This server is stateless: POST each message" },
    id: null,
  }, 405, { ...AGENT_MCP_CORS, Allow: "POST" });
}

function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization") ?? request.headers.get("Authorization");
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function mcpUnauthorized(
  request: Request,
  resourceOrigin: string,
  agentIdOrKey?: string,
): Response {
  const invalid = Boolean(request.headers.get("Authorization"));
  const reqPath = new URL(request.url).pathname;
  const origPath = request.headers.get("x-camelrun-original-path");
  const resourcePath = agentIdOrKey
    ? `/v2/agents/${encodeURIComponent(agentIdOrKey)}/mcp`
    : reqPath === "/mcp" || origPath === "/mcp"
      ? "/mcp"
      : "/v2/mcp";
  const metadata = `${resourceOrigin}/.well-known/oauth-protected-resource${resourcePath}`;
  return webJson(
    {
      error: invalid ? "invalid_token" : "unauthorized",
      error_description: invalid
        ? "The token is invalid, expired or revoked"
        : agentIdOrKey
          ? "Send Authorization: Bearer <aro_..., cr_live_..., or agt_tok_...>"
          : "Send Authorization: Bearer <aro_... OAuth token or cr_live_... API key>",
    },
    401,
    {
      ...AGENT_MCP_CORS,
      "WWW-Authenticate": `Bearer resource_metadata="${metadata}"` +
        (invalid ? ', error="invalid_token"' : "") + ', scope="agents"',
    },
  );
}

export function mcpProtectedResourceMetadata(
  request: Request,
  env: Env,
  resourcePath: string,
): Response {
  if (request.method === "OPTIONS") return mcpPreflight();
  const resourceOrigin = oauthResourceOriginFor(request, env);
  const issuer = oauthIssuerFor(request, env);
  return webJson(oauthProtectedResourceDocument(`${resourceOrigin}${resourcePath}`, issuer, ["agents"]), 200, {
    ...AGENT_MCP_CORS,
    "Cache-Control": "public, max-age=300",
  });
}

const rpcId = Schema.Union([text, Schema.Int]);
const jsonrpc = Schema.Literal("2.0");
const rpcMeta = Schema.StructWithRest(
  Schema.Struct({ progressToken: optional(rpcId) }),
  [object],
);
const rpcParams = Schema.StructWithRest(Schema.Struct({ _meta: optional(rpcMeta) }), [object]);
const rpcRequest = Schema.Struct({ jsonrpc, method: text, id: optional(rpcId), params: optional(rpcParams) });
const rpcResult = Schema.Struct({ jsonrpc, id: rpcId, result: object });
const rpcErrorReply = Schema.Struct({
  jsonrpc,
  id: optional(rpcId),
  error: Schema.StructWithRest(Schema.Struct({ code: Schema.Int, message: text }), [object]),
});
const rpcMessage = Schema.Union([rpcRequest, rpcResult, rpcErrorReply]);
const decodeRpcMessages = Schema.decodeUnknownResult(Schema.Array(rpcMessage), { onExcessProperty: "error" });
const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
const decodeInitialize = Schema.decodeUnknownResult(Schema.Struct({
  protocolVersion: text,
  capabilities: Schema.Struct({ elicitation: optional(Schema.Struct({ form: optional(object), url: optional(object) })) }),
  clientInfo: Schema.Struct({ name: text, version: text }),
}));
const decodeToolCall = Schema.decodeUnknownResult(Schema.Struct({
  name: text,
  arguments: optional(object),
  task: optional(Schema.Struct({ ttl: optional(Schema.Finite) })),
}));
const decodeObject = Schema.decodeUnknownResult(object);
type RpcRequest = typeof rpcRequest.Type;
type RpcMessage = typeof rpcMessage.Type;
type RpcReply = typeof rpcResult.Type | typeof rpcErrorReply.Type;
type RpcId = typeof rpcId.Type;

const rpcFailure = (id: RpcId | null, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

class McpBodyTooLarge extends Error {}

async function readMcpMessages(request: Request): Promise<
  | { ok: true; messages: readonly RpcMessage[] }
  | { ok: false; response: Response }
> {
  const fail = (status: number, code: number, message: string) => ({
    ok: false as const,
    response: webJson(rpcFailure(null, code, message), status, AGENT_MCP_CORS),
  });
  const read = await readBoundedRequestTextWithSize(request, MAX_BODY, {
    strict: true, overflowError: () => new McpBodyTooLarge(),
  }).catch((error) => {
    if (!(error instanceof McpBodyTooLarge)) throw error;
    return null;
  });
  if (!read) {
    return { ok: false, response: webJson({
      jsonrpc: "2.0", error: { code: -32600, message: `A message is at most ${MAX_BODY} bytes` }, id: null,
    }, 413, AGENT_MCP_CORS) };
  }

  const accept = request.headers.get("accept");
  if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
    return fail(406, -32000, "Not Acceptable: Client must accept both application/json and text/event-stream");
  }
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return fail(415, -32000, "Unsupported Media Type: Content-Type must be application/json");
  }
  if (read.bytes > MAX_RPC_BODY) {
    return fail(413, -32000, "Payload Too Large: Request body must not exceed " + MAX_RPC_BODY + " bytes");
  }

  const parsed = decodeJson(read.body);
  if (parsed._tag === "Failure") return fail(400, -32700, "Parse error: Invalid JSON");
  const batch = Array.isArray(parsed.success) ? parsed.success : [parsed.success];
  if (batch.length > MAX_RPC_BATCH) {
    return fail(400, -32600, "Invalid Request: Batch must not exceed " + MAX_RPC_BATCH + " messages");
  }
  const decoded = decodeRpcMessages(batch);
  if (decoded._tag === "Failure") return fail(400, -32700, "Parse error: Invalid JSON-RPC message");

  const messages = decoded.success;
  const initialize = messages.some((item) =>
    "method" in item && item.method === "initialize" && decodeInitialize(item.params)._tag === "Success",
  );
  if (initialize && messages.length > 1) {
    return fail(400, -32600, "Invalid Request: Only one initialization request is allowed");
  }
  const protocol = request.headers.get("mcp-protocol-version");
  if (!initialize && protocol !== null && !MCP_PROTOCOL_VERSIONS.includes(protocol)) {
    return fail(400, -32000, "Bad Request: Unsupported protocol version: " + protocol +
      " (supported versions: " + MCP_PROTOCOL_VERSIONS.join(", ") + ")");
  }
  return { ok: true, messages };
}

interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    openWorldHint: boolean;
    idempotentHint?: boolean;
  };
}

interface McpTool {
  describe(): McpToolDefinition & { inputSchema: JsonSchema.JsonSchema };
  call(args: unknown, extra: McpExtra): Promise<CallToolResult>;
}

interface HostedMcpServer {
  info: { name: string; title: string; version: string };
  instructions?: string;
  tools: ReadonlyMap<string, McpTool>;
}

type ToolFields = Record<string, Schema.ConstraintDecoder<unknown>>;

function mcpTool<S extends ToolFields>(
  definition: McpToolDefinition,
  fields: S,
  handler: (args: Schema.Struct.Type<S>, extra: McpExtra) => Promise<CallToolResult>,
): McpTool {
  const schema = Schema.Struct(fields);
  const decode = Schema.decodeUnknownResult(schema);
  return {
    describe() {
      const document = JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(schema));
      const inputSchema = {
        $schema: "http://json-schema.org/draft-07/schema#",
        ...(Object.keys(fields).length ? document.schema : { type: "object", properties: {} }),
        ...(Object.keys(document.definitions).length ? { definitions: document.definitions } : {}),
      };
      return { ...definition, inputSchema };
    },
    async call(raw, extra) {
      const args = decode(raw ?? {});
      if (args._tag === "Failure") {
        return toolTextResult("MCP error -32602: Input validation error: Invalid arguments for tool " + definition.name, true);
      }
      return handler(args.success, extra);
    },
  };
}

// The request-scoped Effect MCP layer does not support the legacy reverse requests used by per-agent elicitation.
const dispatchMcpRequest = Effect.fn("HostedMcp.dispatch")(function* (
  message: RpcRequest,
  server: HostedMcpServer,
  extra: McpExtra,
) {
  const id = extra.requestId;
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  switch (message.method) {
    case "initialize": {
      const initialize = decodeInitialize(message.params);
      if (initialize._tag === "Failure") return rpcFailure(id, -32602, "Invalid initialize request");
      const requested = initialize.success.protocolVersion;
      return result({
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: true } },
        serverInfo: server.info,
        ...(server.instructions ? { instructions: server.instructions } : {}),
      });
    }
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: Array.from(server.tools.values(), (tool) => tool.describe()) });
    case "tools/call": {
      const call = decodeToolCall(message.params);
      if (call._tag === "Failure") return rpcFailure(id, -32602, "Invalid tools/call request");
      if (call.success.task) return rpcFailure(id, -32603, "Server does not support task-augmented tools/call");
      const { name, arguments: args } = call.success;
      const tool = server.tools.get(name);
      if (!tool) return result(toolTextResult("MCP error -32602: Tool " + name + " not found", true));
      return result(yield* Effect.tryPromise({
        try: () => tool.call(args, extra),
        catch: errorText,
      }).pipe(Effect.catch((error) => Effect.succeed(toolTextResult(error, true)))));
    }
    default:
      return rpcFailure(id, -32601, "Method not found");
  }
});

async function handleStatelessTransport(
  request: Request,
  server: HostedMcpServer,
  messages: readonly RpcMessage[],
  streamEveryToolCall: boolean,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const headers = { ...AGENT_MCP_CORS, ...extraHeaders };
  const calls = messages.flatMap((message) =>
    "method" in message && message.id !== undefined ? [{ message, id: message.id }] : [],
  );
  if (!calls.length) return new Response(null, { status: 202, headers });
  const stream = calls.some(({ message }) =>
    message.method === "tools/call" && (streamEveryToolCall || message.params?._meta?.progressToken !== undefined),
  );

  const dispatch = (signal: AbortSignal, send: (value: unknown) => void) =>
    calls.map(async ({ message, id }) => {
      const extra: McpExtra = {
        requestId: id,
        signal,
        _meta: message.params?._meta,
        async sendMessage(value) {
          if (!signal.aborted) send({ jsonrpc: "2.0", ...value });
        },
      };
      const reply = await Effect.runPromise(dispatchMcpRequest(message, server, extra))
        .catch(() => rpcFailure(id, -32603, "Internal error"));
      if (!signal.aborted) send(reply);
      return reply;
    });

  if (!stream) {
    const replies = await Promise.all(dispatch(request.signal, () => {}));
    return webJson(replies.length === 1 ? replies[0] : replies, 200, headers);
  }

  const abort = new AbortController();
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = () => {
        abort.abort(request.signal.reason);
        cleanup();
        controller.close();
      };
      const heartbeat = setInterval(() => controller.enqueue(encoder.encode(": keepalive\n\n")), SSE_KEEPALIVE_MS);
      cleanup = () => {
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", onAbort);
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) {
        onAbort();
        return;
      }
      void Promise.all(dispatch(abort.signal, (value) => {
        controller.enqueue(encoder.encode("event: message\ndata: " + JSON.stringify(value) + "\n\n"));
      })).then(
        () => {
          if (!abort.signal.aborted) controller.close();
        },
        (error) => {
          if (!abort.signal.aborted) controller.error(error);
        },
      ).finally(cleanup);
    },
    cancel() {
      abort.abort();
      cleanup();
    },
  });
  return new Response(body, {
    headers: {
      ...headers,
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function cappedResultText(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length <= MAX_RESULT) return text;
  return `${text.slice(0, MAX_RESULT)}\n\n[Cut at ${MAX_RESULT} characters of ${text.length}: ask for less, such as a smaller limit.]`;
}

function errorText(err: unknown): string {
  const apiErr = extractApiError(err);
  if (apiErr) return `${apiErr.status} (${apiErr.code}): ${apiErr.message}`;
  return err instanceof Error ? err.message : String(err);
}

function toolTextResult(
  value: string,
  isError = false,
  structuredContent?: Record<string, unknown>,
): CallToolResult {
  return {
    content: [{ type: "text", text: value }],
    ...(isError ? { isError: true } : {}),
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function createProgressReporter(extra: McpExtra) {
  const token = extra._meta?.progressToken;
  let count = 0;
  let lastSent = 0;
  let lastTextSent = 0;
  let said = "";

  const send = (message: string) => {
    if (token === undefined) return;
    lastSent = Date.now();
    void extra
      .sendMessage({
        method: "notifications/progress",
        params: { progressToken: token, progress: ++count, message },
      })
      .catch(() => {});
  };

  const heartbeat =
    token === undefined
      ? undefined
      : setInterval(() => {
          if (Date.now() - lastSent >= HEARTBEAT_MS) send("Working…");
        }, HEARTBEAT_MS);

  return {
    send,
    event(ev: { type: string; data: Record<string, unknown> }) {
      if (ev.type === "message_start" || ev.type === "run_started" || ev.type === "run_resumed") {
        said = "";
      } else if (ev.type === "text_delta" && typeof ev.data.delta === "string") {
        said = (said + ev.data.delta).slice(-200);
        if (Date.now() - lastTextSent >= TEXT_EVERY_MS) {
          lastTextSent = Date.now();
          send(said);
        }
      } else if (ev.type === "tool_call_start" && typeof ev.data.name === "string") {
        send(`Using ${ev.data.name}`);
      } else if (ev.type === "context_compacted") {
        send("Compacting history");
      }
    },
    stop() {
      if (heartbeat !== undefined) clearInterval(heartbeat);
    },
  };
}

type FollowItem =
  | { kind: "event"; runId: string | null; event: { type: string; data: Record<string, unknown> } }
  | { kind: "reply"; input: PendingInputView; message: RpcReply; trustedResponder: boolean }
  | { kind: "poll" }
  | { kind: "aborted" };

class AsyncInbox<T> {
  private readonly items: T[] = [];
  private wake?: () => void;

  push(item: T): void {
    this.items.push(item);
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  async next(): Promise<T> {
    while (this.items.length === 0) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    return this.items.shift()!;
  }
}

async function openAgentEventSocket(
  stub: RpcStub<AgentDO>,
  inbox: AsyncInbox<FollowItem>,
): Promise<WebSocket | null> {
  try {
    const res = await stub.fetch("https://agent.internal/ws", {
      headers: { Upgrade: "websocket" },
    });
    const socket = res.status === 101 ? res.webSocket : null;
    if (!socket) return null;
    socket.accept();
    socket.addEventListener("message", ({ data }) => {
      try {
        const frame = JSON.parse(String(data)) as {
          type?: string;
          runId?: string | null;
          event?: { type: string; data: Record<string, unknown> };
        };
        if (frame.type === "event" && frame.event) {
          inbox.push({
            kind: "event",
            runId: frame.runId ?? null,
            event: frame.event,
          });
        }
      } catch {
        // Ignore malformed frames
      }
    });
    socket.addEventListener("close", () => inbox.push({ kind: "poll" }));
    socket.addEventListener("error", () => inbox.push({ kind: "poll" }));
    return socket;
  } catch {
    return null;
  }
}

function closeAgentEventSocket(socket: WebSocket | null): void {
  try {
    socket?.close(1000, "done");
  } catch {
    // Ignore close errors
  }
}

function summarizeRun(
  agent: { id: string; key: string },
  run: RunRecord,
): Record<string, unknown> {
  const pendingInputs = (run.inputs ?? []).filter((i) => i.status === "pending");
  return {
    agentId: agent.id,
    agentKey: agent.key,
    runId: run.id,
    status: run.status,
    ...(run.text ? { text: run.text } : {}),
    ...(run.output !== undefined && run.output !== null ? { output: run.output } : {}),
    usage: run.usage,
    ...(run.toolCalls?.length ? { toolCalls: run.toolCalls } : {}),
    ...(run.filesChanged?.length ? { filesChanged: run.filesChanged } : {}),
    ...(pendingInputs.length ? { inputs: pendingInputs } : {}),
    ...(run.error ? { error: run.error } : {}),
  };
}

function flattenHistoryMessage(msg: {
  seq: number;
  runId: string | null;
  role: string;
  content: StoredMessage["content"] | Record<string, unknown>;
  createdAt: number;
}): Record<string, unknown> {
  const content = msg.content as StoredMessage["content"];
  const text = content.text;
  const truncatedText =
    text && msg.role === "tool" && text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text;
  return {
    seq: msg.seq,
    runId: msg.runId,
    role: msg.role,
    ...(content.toolName ? { tool: content.toolName } : {}),
    ...(truncatedText ? { text: truncatedText } : {}),
    ...(content.toolCalls?.length
      ? {
          toolCalls: content.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            args: tc.args,
          })),
        }
      : {}),
    ...(content.isError ? { isError: true } : {}),
    createdAt: msg.createdAt,
  };
}

async function resolveTenantAgent(tenant: ReturnType<typeof getTenantStub>, idOrKey: string) {
  const entry = await tenant.resolveAgent(idOrKey);
  if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${idOrKey}' not found`);
  return entry;
}

type McpRunCreds =
  | Exclude<ParsedRequestCredentials, { kind: "admin" }>
  | { kind: "oauth"; tenantId: string };

async function startPreparedAgentRun(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  creds: McpRunCreds,
  idOrKey: string,
  body: StartRunInput,
): Promise<RunRecord> {
  const preacquireRunId = body.whileRunning !== "steer" ? randomId("run", 8) : undefined;
  let agentId: string;
  let hints: StartRunHints;

  if (creds.kind === "oauth") {
    const tenant = getTenantStub(env, creds.tenantId);
    const entry = await resolveTenantAgent(tenant, idOrKey);
    agentId = entry.id;
    const { defaultModel, balanceUsd } = preacquireRunId
      ? await tenant.acquireSlot(preacquireRunId, agentId)
      : await tenant.getProfile().then((profile) => ({
          defaultModel: profile?.effectiveDefaultModel ?? profile?.defaultModel,
          balanceUsd: profile?.balanceUsd,
        }));
    hints = {
      runId: preacquireRunId,
      preacquiredSlot: Boolean(preacquireRunId),
      defaultModel,
      prefetchedBalanceUsd: balanceUsd,
    };
  } else {
    const prep = await prepareAgentRun(env, creds, idOrKey, "run", {
      ...(body.keyScope !== undefined ? { keyScopeOverride: body.keyScope?.trim() || null } : {}),
      includeProviderCredentials: true,
      preacquireRunId,
    });
    agentId = prep.agentId;
    hints = {
      runId: preacquireRunId,
      preacquiredSlot: prep.slotAcquired,
      defaultModel: prep.defaultModel,
      prefetchedProvider: prep.prefetchedProvider,
      prefetchedBalanceUsd: prep.balanceUsd,
      prefetchedBilling: prep.billing,
    };
  }

  const stub = getAgentStub(env, agentId);
  try {
    return await stub.startRun(body, hints);
  } catch (error) {
    if (hints.preacquiredSlot && preacquireRunId) {
      ctx.waitUntil(getTenantStub(env, creds.tenantId).releaseSlot(preacquireRunId).catch(() => {}));
    }
    throw error;
  }
}

async function followRunWithProgress(
  stub: RpcStub<AgentDO>,
  initialRun: RunRecord,
  extra: McpExtra,
  socket: WebSocket | null,
  inbox: AsyncInbox<FollowItem>,
): Promise<RunRecord | "aborted"> {
  const progress = createProgressReporter(extra);
  const onAbort = () => inbox.push({ kind: "aborted" });
  if (extra.signal.aborted) {
    progress.stop();
    return "aborted";
  }
  extra.signal.addEventListener("abort", onAbort, { once: true });

  const targetRunId = initialRun.batchedInto ?? initialRun.id;
  let current: RunRecord =
    targetRunId !== initialRun.id ? await stub.getRun(targetRunId) : initialRun;

  const pollTimer = setInterval(() => inbox.push({ kind: "poll" }), socket ? FALLBACK_POLL_MS : 250);
  try {
    for (;;) {
      if (TERMINAL_STATUSES.has(current.status)) {
        return current;
      }
      const item = await inbox.next();
      if (item.kind === "aborted") {
        return "aborted";
      }
      if (item.kind === "poll") {
        current = await stub.getRun(targetRunId);
        continue;
      }
      if (item.kind === "event" && item.runId === targetRunId) {
        if (TERMINAL_EVENT_TYPES.has(item.event.type)) {
          current = await stub.getRun(targetRunId);
        } else {
          progress.event(item.event);
        }
      }
    }
  } finally {
    clearInterval(pollTimer);
    extra.signal.removeEventListener("abort", onAbort);
    progress.stop();
  }
}

async function summarizeSettledRun(
  agent: { id: string; key: string },
  stub: RpcStub<AgentDO>,
  run: RunRecord,
  extra: McpExtra,
  socket: WebSocket | null,
  inbox: AsyncInbox<FollowItem>,
) {
  const settled = await followRunWithProgress(stub, run, extra, socket, inbox);
  if (settled !== "aborted") return summarizeRun(agent, settled);
  return {
    agentId: agent.id,
    agentKey: agent.key,
    runId: run.id,
    status: "cancelled_wait",
    note: "The MCP call was cancelled; the agent's run continues in the background.",
  };
}

function buildElicitationParams(
  input: PendingInputView,
  can: { form: boolean; url: boolean },
): Record<string, unknown> | undefined {
  const prompt = input.prompt ?? {};
  const mcpElicit = prompt.elicitation as
    | { mode?: string; message?: string; url?: string; requestedSchema?: Record<string, unknown> }
    | undefined;
  const emptySchema = { type: "object", properties: {} };

  if (mcpElicit?.mode === "url") {
    const message = String(prompt.question ?? mcpElicit.message ?? "Open this page to continue");
    if (can.url && typeof mcpElicit.url === "string") {
      return { mode: "url", message, url: mcpElicit.url, elicitationId: input.id };
    }
    if (can.form && typeof mcpElicit.url === "string") {
      return {
        message: `${message}\n\nOpen ${mcpElicit.url}, then accept once it is done.`,
        requestedSchema: emptySchema,
      };
    }
    return undefined;
  }

  if (!can.form) return undefined;

  if (mcpElicit?.mode === "form") {
    return {
      message: String(prompt.question ?? mcpElicit.message ?? "Input required"),
      requestedSchema: mcpElicit.requestedSchema ?? emptySchema,
    };
  }

  if (input.kind === "approval") {
    const message = String(
      prompt.message ?? `Approve execution of tool '${String(prompt.tool ?? "tool")}'?`,
    );
    return {
      message: `${message}\n\n${clip(JSON.stringify(prompt.args ?? {}), 2_000)}`,
      requestedSchema: emptySchema,
    };
  }

  const question = String(prompt.question ?? "Input requested");
  const options = Array.isArray(prompt.options)
    ? prompt.options.filter((o): o is string => typeof o === "string" && o.length > 0)
    : [];
  const answerField = options.length
    ? {
        type: "string",
        title: "Answer",
        description: `${question} (${options.join(", ")})`,
        enum: options,
      }
    : { type: "string", title: "Answer", description: question };

  return {
    message: question,
    requestedSchema: {
      type: "object",
      properties: { answer: answerField },
      required: ["answer"],
    },
  };
}

async function settleElicitationReply(
  stub: RpcStub<AgentDO>,
  input: PendingInputView,
  reply: RpcReply,
  trustedResponder: boolean,
): Promise<boolean> {
  if (!("result" in reply)) return false;
  const { action } = reply.result;
  if (action !== "accept" && action !== "decline") return false;
  const parsed = decodeObject(reply.result.content ?? {});
  if (parsed._tag === "Failure") return false;
  const content = parsed.success;
  const mcpElicit = input.prompt?.elicitation as { mode?: string } | undefined;

  let body: { approved: boolean; answer?: unknown; wait: boolean };
  if (action === "decline") {
    body = { approved: false, wait: false };
  } else if (input.kind === "approval") {
    body = { approved: true, wait: false };
  } else if (mcpElicit?.mode === "form") {
    body = { approved: true, answer: content, wait: false };
  } else {
    body = {
      approved: true,
      answer: "answer" in content ? content.answer : content,
      wait: false,
    };
  }

  try {
    await stub.respondToInput(input.id, body, trustedResponder);
  } catch (err) {
    if (extractApiError(err)?.status !== 409) throw err;
  }
  return true;
}

function formatInputRequiredResult(
  publicOrigin: string,
  agentId: string,
  run: RunRecord,
  requestId: string,
  inputs: PendingInputView[],
): CallToolResult {
  const lines = inputs.map((input) => {
    const prompt = input.prompt ?? {};
    const mcpElicit = prompt.elicitation as { mode?: string; url?: string } | undefined;
    if (input.kind === "approval") {
      const msg = String(
        prompt.message ?? `Approve execution of tool '${String(prompt.tool ?? "tool")}'?`,
      );
      return `- approval ${input.id}: ${msg} ${clip(JSON.stringify(prompt.args ?? {}), 1_000)}`;
    }
    if (mcpElicit?.mode === "url" && mcpElicit.url) {
      return `- url ${input.id}: ${String(prompt.question ?? "Action required")} Open ${mcpElicit.url}, then confirm.`;
    }
    const question = String(prompt.question ?? "Input requested");
    const options = Array.isArray(prompt.options) ? prompt.options.map(String) : [];
    return `- question ${input.id}: ${question}${options.length ? ` (${options.join(", ")})` : ""}`;
  });
  const agentUrl = `${publicOrigin}/v2/agents/${encodeURIComponent(agentId)}`;
  return toolTextResult(
    [
      "The agent is waiting for human input before continuing:",
      ...lines,
      `Answer with POST ${agentUrl}/inputs/<inputId> ({"approved": true|false, "answer": ...}) or the answer_input tool on /v2/mcp. Once answered, call message again with the same text and requestId "${requestId}" to get the resumed reply.`,
    ].join("\n"),
    false,
    {
      status: "input_required",
      runId: run.id,
      requestId,
      inputs,
    },
  );
}

// ============================================================================
// 1. Hosted Tenant MCP Server (`/v2/mcp` and `/mcp`)
// ============================================================================

type TenantMcpSession = {
  tenantId: string;
  keyId: string;
  scopes: string[];
} & ({ kind: "tenant"; tokenHash: string } | { kind: "oauth" });

const mcpForbidden = (description: string) => webJson({ error: "forbidden", error_description: description }, 403, AGENT_MCP_CORS);
const mcpApiError = (status: number, code: string, message: string) =>
  webJson({ error: { code, message } }, status, AGENT_MCP_CORS);

function parseMcpCredentials(env: Env, request: Request) {
  return parseRequestCredentials(env, request).catch((error) => {
    if (extractApiError(error)?.status === 401) return null;
    throw error;
  });
}

async function checkedOAuthProfile(tenant: ReturnType<typeof getTenantStub>) {
  const [profile] = await Promise.all([tenant.getProfile(), tenant.assertAccountAccess()]);
  return profile;
}

export async function serveHostedTenantMcp(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  if (request.method === "OPTIONS") return mcpPreflight();

  const publicOrigin = publicOriginFor(request, env);
  const resourceOrigin = oauthResourceOriginFor(request, env);
  const rawBearer = extractBearerToken(request);
  let session: TenantMcpSession;

  if (rawBearer?.startsWith(OAUTH_ACCESS_PREFIX)) {
    const oauth = await resolveOAuthAccessToken(env, rawBearer, ctx, { kind: "tenant", origin: publicOrigin });
    if (!oauth || !await checkedOAuthProfile(getTenantStub(env, oauth.tenantId))) {
      return mcpUnauthorized(request, resourceOrigin);
    }
    const { tenantId, grantId, scopes } = oauth;
    session = { kind: "oauth", tenantId, keyId: grantId, scopes };
  } else {
    const creds = await parseMcpCredentials(env, request);
    if (creds?.kind === "agent") {
      return mcpForbidden("Agent-scoped tokens cannot access the tenant MCP server; connect to /v2/agents/<agent>/mcp instead");
    }
    if (creds?.kind !== "tenant") return mcpUnauthorized(request, resourceOrigin);
    const verified = await getTenantStub(env, creds.tenantId).verifyApiKey(creds.tokenHash);
    if (!verified) return mcpUnauthorized(request, resourceOrigin);
    const { tenantId, keyId, scopes } = verified;
    session = { kind: "tenant", tenantId, keyId, scopes, tokenHash: creds.tokenHash };
  }

  if (!hasScope(session, ["mcp", "agents"])) {
    const credential = session.kind === "oauth" ? "OAuth token" : "API key";
    return mcpForbidden(`${credential} lacks required scope for tenant MCP access`);
  }
  if (request.method !== "POST") return mcpMethodNotAllowed();

  const read = await readMcpMessages(request);
  if (!read.ok) return read.response;
  return handleStatelessTransport(request, createTenantMcpServer(env, ctx, session, publicOrigin), read.messages, false, {});
}

function createTenantMcpServer(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  session: TenantMcpSession,
  publicOrigin: string,
): HostedMcpServer {
  const { tenantId } = session;
  const tenantStub = getTenantStub(env, tenantId);
  const cfs = new CamelFsClient(env, tenantId);

  const tools = new Map<string, McpTool>();

  const readAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const addAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const destructiveAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

  const resolveAgentOrThrow = async (idOrKey: string) => {
    const entry = await resolveTenantAgent(tenantStub, idOrKey);
    return { entry, stub: getAgentStub(env, entry.id) };
  };

  type Scope = string | readonly string[];
  type AccessOptions = { scope: Scope; disallowOAuth?: boolean; skipCap?: boolean };
  type Access = Scope | AccessOptions;
  const scopedTools = (annotations: Omit<McpToolDefinition["annotations"], "title">) =>
    <S extends ToolFields>(
      name: string,
      title: string,
      access: Access,
      description: string,
      fields: S,
      handler: (args: Schema.Struct.Type<S>, extra: McpExtra) => Promise<unknown>,
    ) => {
      const options: AccessOptions = typeof access === "object" && "scope" in access ? access : { scope: access };
      tools.set(name, mcpTool({ name, title, description, annotations: { title, ...annotations } }, fields, async (args, extra) => {
        // OAuth grants use consent scopes. API keys retain the tool-specific scope.
        const scope = session.kind === "oauth" ? ["agents", "mcp"] : options.scope;
        assertTenantScope(session, scope, options.disallowOAuth ? { disallowOAuth: true } : undefined);
        const result = await handler(args, extra);
        return toolTextResult(options.skipCap ? JSON.stringify(result) : cappedResultText(result));
      }));
    };
  const readTool = scopedTools(readAnn);
  const addTool = scopedTools(addAnn);
  const destructiveTool = scopedTools(destructiveAnn);
  const upsertTool = scopedTools({ ...destructiveAnn, idempotentHint: true });
  const externalTool = scopedTools({ ...addAnn, openWorldHint: true });
  const externalDestructiveTool = scopedTools({ ...destructiveAnn, openWorldHint: true });

  // ---- Account & Billing ----

  readTool("whoami", "Show account", ["tenant:read", "mcp", "agent:read"],
    "Show the authenticated CamelRun v2 account (tenant), balance, tier, default model, and active concurrency.",
    {},
    async () => {
      const me = await tenantStub.getMe();
      return {
        ...me,
        defaultModel: me.defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
        url: publicOrigin,
      };
    },
  );

  readTool("get_billing", "Get billing summary", { scope: "billing:read", disallowOAuth: true, skipCap: true },
    "Get the account's credit balance, monthly cap, active agent concurrency, recent daily usage, and a page of ledger entries. Pass nextCursor to read the next page.",
    {
      limit: optional(positiveIntUpTo(MAX_BILLING_LIMIT)).annotate({ description: "Ledger entries per page, 1-200 (default 50)" }),
      cursor: optional(nonEmptyText).annotate({ description: "nextCursor from the previous call, for the next page" }),
    },
    async ({ limit, cursor }) => readBillingView(env, tenantId, { limit: limit ?? DEFAULT_BILLING_LIMIT, cursor }),
  );

  readTool("list_models", "List models", { scope: ["models:read", "agent:read", "mcp"], skipCap: true },
    "List available LLM models with provider, reasoning support, max tokens, pricing, and availability for this account. Note: starter credit on new accounts covers only starterCreditModel from whoami; omit model in upsert_agent to use the account default.",
    {
      available: optional(Schema.Boolean).annotate({ description: "Only models available to this account (default true); false adds the rest, each with its unavailableReason" }),
      provider: optional(nonEmptyText).annotate({ description: "Filter by provider, e.g. openai, anthropic, openrouter" }),
      keyScope: optional(nonEmptyText).annotate({ description: "Optional BYOK key scope" }),
    },
    async ({ available, provider, keyScope }) =>
      listV2Models(env, tenantId, {
        provider: provider ?? null,
        availableOnly: available !== false,
        keyScope: keyScope ?? null,
      }),
  );

  readTool("read_docs", "Read CamelRun docs", ["mcp", "agent:read", "docs:read"],
    "Read concise CamelRun v2 API and Hosted MCP documentation. Omit topic for the documentation index.",
    {
      topic: optional(text).annotate({ description: "Topic name: overview, mcp, agents, schedules, camelfs, skills, auth (default: index)" }),
      path: optional(text).annotate({ description: "Alias for topic (v1 compatibility, e.g. 'llms.txt' or 'guides/definitions.md')" }),
    },
    async ({ topic, path }) => {
      const raw = (topic ?? path ?? "index").trim().toLowerCase();
      const cleaned = raw.replace(/^\/+/, "").replace(/^docs\//, "").replace(/\.md$/, "");
      const aliases: Record<string, string> = {
        "": "index",
        index: "index",
        "llms.txt": "index",
        overview: "overview",
        mcp: "mcp",
        "guides/mcp-server": "mcp",
        "reference/cli": "mcp",
        agents: "agents",
        definitions: "agents",
        "guides/definitions": "agents",
        "guides/tools": "agents",
        schedules: "schedules",
        camelfs: "camelfs",
        repos: "camelfs",
        skills: "skills",
        auth: "auth",
      };
      const resolved = aliases[cleaned];
      if (resolved && CAMELRUN_DOCS[resolved]) {
        return withBaseUrl(CAMELRUN_DOCS[resolved]!, publicOrigin);
      }
      return withBaseUrl(`Unknown doc topic '${raw}'.\n\n${CAMELRUN_DOCS.index}`, publicOrigin);
    },
  );

  // ---- Definitions ----

  const definitionIdParam = nonEmptyText.annotate({ description: "Definition slug" });

  readTool("list_definitions", "List definitions", "definitions:read",
    "List reusable agent definitions configured in this account (credentials redacted).",
    {},
    async () => {
      const defs = await tenantStub.listDefinitions();
      return { definitions: defs.map(redactDefinition) };
    },
  );

  readTool("get_definition", "Get definition", "definitions:read",
    "Get a reusable agent definition by slug (credentials redacted).",
    {
      idOrSlug: optional(definitionIdParam).annotate({ description: "Definition slug" }),
      slug: optional(definitionIdParam).annotate({ description: "Alias for idOrSlug" }),
      definition: optional(definitionIdParam).annotate({ description: "Alias for idOrSlug (v1 compatibility)" }),
    },
    async ({ idOrSlug, slug, definition }) => {
      const target = requiredText(idOrSlug ?? slug ?? definition, "Provide `idOrSlug` (definition slug)");
      const def = await tenantStub.getDefinition(target);
      if (!def) {
        throw new ApiError(404, "not_found", `Definition '${target}' not found`);
      }
      return redactDefinition(def);
    },
  );

  upsertTool("upsert_definition", "Upsert definition", "definitions:write",
    "Create or update a reusable agent definition by slug. Header values read back as \"***\"; sending \"***\" back keeps the saved value (same server or tool name and host).",
    {
      slug: textUpTo(80).annotate({ description: "Definition slug identifier" }),
      model: optional(text).annotate({ description: "Optional model ID from list_models. Omit so agents follow the account default model." }),
      instructions: optional(text).annotate({ description: "System prompt / instructions" }),
      language: optional(Schema.NullOr(text)).annotate({ description: "Primary reply language (BCP 47 tag such as 'es-ES', or null to clear)" }),
      builtins: optional(builtinArray).annotate({ description: "Enabled built-in tool suites" }),
      skills: optional(textArray).annotate({ description: "Attached tenant skill slugs or globs (e.g. ['camel-bots/*'])" }),
      tools: optional(customTools).annotate({ description: "Custom HTTP/webhook tools" }),
      mcpServers: optional(mcpServers).annotate({ description: "External MCP servers to attach" }),
      queue: optional(queueConfigSchema).annotate({ description: "Queue mode configuration (each or batch)" }),
      dreaming: optional(dreamingConfigSchema).annotate({ description: "Idle dreaming consolidation settings" }),
      compactThresholdTokens: optional(positiveInt).annotate({ description: "Context compaction threshold in tokens" }),
      compactOnIdle: optional(compactOnIdleConfigSchema).annotate({ description: "Warm-cache idle alarm compaction settings (or null to disable)" }),
      spendLimitUsd: optional(nonNegativeNumber).annotate({ description: "Maximum USD spend per agent" }),
      idleTtlSeconds: optional(Schema.Natural).annotate({ description: "Accepted for compatibility; has no effect. Idle agents are never expired" }),
      repoId: optional(Schema.NullOr(text)).annotate({ description: "Default CamelFS repo ID" }),
      branch: optional(text).annotate({ description: "Default CamelFS branch" }),
      keyScope: optional(Schema.NullOr(text)).annotate({ description: "Optional BYOK key scope" }),
    },
    async ({ slug, ...config }) => {
      const cleaned = Object.fromEntries(
        Object.entries(config).filter(([, v]) => v !== undefined),
      ) as AgentUpsertInput;
      if (cleaned.skills !== undefined) {
        cleaned.skills = normalizeSkillSelectors(cleaned.skills);
      }
      const target = slug.trim();
      const restored = await restoreDefinitionForWrite(tenantStub, target, cleaned);
      const saved = await tenantStub.upsertDefinition(target, restored);
      return redactDefinition(saved);
    },
  );

  destructiveTool("delete_definition", "Delete definition", "definitions:write",
    "Delete a reusable agent definition by slug. Existing agents keep running with their current config.",
    {
      idOrSlug: optional(definitionIdParam).annotate({ description: "Definition slug to delete" }),
      slug: optional(definitionIdParam).annotate({ description: "Alias for idOrSlug" }),
      definition: optional(definitionIdParam).annotate({ description: "Alias for idOrSlug (v1 compatibility)" }),
    },
    async ({ idOrSlug, slug, definition }) => {
      const target = requiredText(idOrSlug ?? slug ?? definition, "Provide `idOrSlug` (definition slug)");
      const deleted = await tenantStub.deleteDefinition(target);
      if (!deleted) {
        throw new ApiError(404, "not_found", `Definition '${target}' not found`);
      }
      return { deleted: true, slug: target };
    },
  );

  // ---- Skills ----

  const skillStore = getSkillStore(env);

  readTool("list_skills", "List tenant skills", "skills:read",
    "List reusable tenant-scoped markdown skills, optionally filtered by slug prefix or tag.",
    {
      prefix: optional(text).annotate({ description: "Optional slug prefix filter (e.g. 'team/')" }),
      tag: optional(text).annotate({ description: "Optional tag filter" }),
    },
    async ({ prefix, tag }) => ({
      skills: await skillStore.listSkills(tenantId, {
        prefix: prefix?.trim() || undefined,
        tag: tag?.trim() || undefined,
      }),
    }),
  );

  readTool("get_skill", "Get tenant skill", "skills:read",
    "Get a tenant skill by slug including its markdown body and reference files.",
    {
      slug: textUpTo(128).annotate({ description: "Skill slug (e.g. 'team/deploy-guide')" }),
    },
    async ({ slug }) => {
      const skill = await skillStore.getSkill(tenantId, slug.trim());
      if (!skill) {
        throw new ApiError(404, "skill_not_found", `Skill '${slug}' not found`);
      }
      return skill;
    },
  );

  upsertTool("upsert_skill", "Upsert tenant skill", "skills:write",
    "Create or update a tenant-scoped markdown skill by slug.",
    {
      slug: textUpTo(128).annotate({ description: "Skill slug (lowercase segments separated by '/', '-', '_')" }),
      markdown: nonEmptyText.annotate({ description: "Skill markdown content (optional YAML frontmatter)" }),
      name: optional(text).annotate({ description: "Optional display name" }),
      description: optional(text).annotate({ description: "Optional short description" }),
      tags: optional(textArray).annotate({ description: "Optional discovery tags" }),
      files: optional(headersSchema).annotate({ description: "Optional relative reference files map" }),
    },
    async ({ slug, markdown, name, description, tags, files }) =>
      skillStore.upsertSkill(tenantId, slug.trim(), {
        markdown,
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(files !== undefined ? { files } : {}),
      }),
  );

  destructiveTool("delete_skill", "Delete tenant skill", "skills:write",
    "Delete a tenant skill by slug.",
    {
      slug: textUpTo(128).annotate({ description: "Skill slug to delete" }),
    },
    async ({ slug }) => {
      const clean = slug.trim();
      const res = await skillStore.deleteSkill(tenantId, clean);
      return { ok: true, slug: clean, deleted: res.deleted };
    },
  );

  // ---- Agents & Messaging ----

  const agentParam = nonEmptyText.annotate({ description: "Agent key or id (agt_...)" });

  const listAgentsPaginated = async (opts: { limit?: number; cursor?: string; prefix?: string; definitionId?: string }) => {
    const { limit, offset, cursor } = pageWindow(opts.limit, opts.cursor);
    const prefix = opts.prefix?.trim() || undefined;
    const definitionId = opts.definitionId?.trim() || undefined;
    const raw = await tenantStub.listAgents({ limit, cursor, prefix, definitionId });
    const { items: agents, ...page } = Array.isArray(raw)
      ? legacyPage(raw.filter((item) =>
          (!definitionId || item.definition === definitionId) &&
          (!prefix || (item.key ?? "").startsWith(prefix) || (item.id ?? "").startsWith(prefix)),
        ), offset, limit)
      : currentPage(raw.agents, raw, limit);
    return { agents, ...page };
  };

  readTool("definition_agents", "List a definition's agents", "agent:read",
    "List agents associated with a given definition slug (paginated).",
    {
      definitionId: optional(definitionIdParam).annotate({ description: "Definition slug to filter agents by" }),
      definition: optional(definitionIdParam).annotate({ description: "Alias for definitionId (v1 compatibility)" }),
      limit: optional(positiveIntUpTo(200)).annotate({ description: "Maximum agents to return (default 50, max 200)" }),
      cursor: optional(text).annotate({ description: "Pagination cursor from previous response" }),
    },
    async ({ definitionId, definition, limit, cursor }) => {
      const target = requiredText(definitionId ?? definition, "Provide `definitionId` (definition slug)");
      const page = await listAgentsPaginated({ definitionId: target, limit, cursor });
      return { definitionId: target, ...page };
    },
  );

  readTool("list_agents", "List agents", "agent:read",
    "List durable keyed agents in this account with optional pagination and prefix/definition filtering.",
    {
      limit: optional(positiveIntUpTo(200)).annotate({ description: "Maximum agents to return (default 50, max 200)" }),
      cursor: optional(text).annotate({ description: "Pagination cursor from a previous list_agents call" }),
      prefix: optional(text).annotate({ description: "Filter agents whose key starts with this prefix, ignoring case, or whose id does" }),
      definitionId: optional(text).annotate({ description: "Filter agents by definition slug" }),
    },
    async ({ limit, cursor, prefix, definitionId }) =>
      listAgentsPaginated({ limit, cursor, prefix, definitionId }),
  );

  readTool("get_agent", "Get agent", "agent:read",
    "Get an agent's configuration, active run, last run, and pending inputs (credentials redacted).",
    { agent: agentParam },
    async ({ agent }) => {
      const { stub } = await resolveAgentOrThrow(agent);
      const { followsDefault, ...state } = await stub.getState();
      return redactAgentConfigFields({ ...state, model: followsDefault ? "camelrun/default" : state.model });
    },
  );

  upsertTool("upsert_agent", "Create or update agent", "agent:admin",
    "Create a durable keyed agent or update an existing agent with the same key (keeping its history).",
    {
      key: textUpTo(80).annotate({ description: "Durable key for the agent" }),
      definition: optional(text).annotate({ description: "Definition slug to inherit configuration from" }),
      model: optional(text).annotate({ description: "Optional model ID from list_models. Omit to use the account default model (covered by starter credit on new accounts)." }),
      instructions: optional(text).annotate({ description: "System prompt / instructions" }),
      language: optional(Schema.NullOr(text)).annotate({ description: "Primary reply language (BCP 47 tag such as 'es-ES', or null to clear)" }),
      builtins: optional(builtinArray).annotate({ description: "Enabled built-in tool suites" }),
      skills: optional(textArray).annotate({ description: "Attached tenant skill slugs or globs (e.g. ['camel-bots/*'])" }),
      tools: optional(customTools).annotate({ description: "Custom HTTP/webhook tools" }),
      mcpServers: optional(mcpServers).annotate({ description: "External MCP servers to attach" }),
      queue: optional(queueConfigSchema).annotate({ description: "Queue mode configuration (each or batch)" }),
      dreaming: optional(dreamingConfigSchema).annotate({ description: "Idle dreaming consolidation settings" }),
      compactThresholdTokens: optional(positiveInt).annotate({ description: "Context compaction threshold in tokens" }),
      compactOnIdle: optional(compactOnIdleConfigSchema).annotate({ description: "Warm-cache idle alarm compaction settings (or null to disable)" }),
      repoId: optional(Schema.NullOr(text)).annotate({ description: "CamelFS repository ID to attach" }),
      branch: optional(text).annotate({ description: "CamelFS branch ref" }),
      spendLimitUsd: optional(nonNegativeNumber).annotate({ description: "Spend limit in USD" }),
      idleTtlSeconds: optional(Schema.Natural).annotate({ description: "Accepted for compatibility; has no effect. Idle agents are never expired" }),
      keyScope: optional(Schema.NullOr(text)).annotate({ description: "Optional BYOK key scope" }),
    },
    async ({ key, ...rest }) => {
      const trimmedKey = requiredText(key, "Agent key cannot be empty");
      const { body } = await upsertHostedMcpAgent(env, ctx, session, trimmedKey, rest);
      return body;
    },
  );

  destructiveTool("configure_agent", "Configure agent", "agent:admin",
    "Patch an existing agent's configuration (model, instructions, spendLimitUsd, compactThresholdTokens, skills, builtins, repoId, branch, etc.) while keeping its history.",
    {
      agent: agentParam,
      model: optional(nonEmptyText).annotate({ description: "Model ID from list_models" }),
      instructions: optional(text).annotate({ description: "Replace system prompt / instructions" }),
      language: optional(Schema.NullOr(text)).annotate({ description: "Primary reply language (BCP 47 tag such as 'es-ES', or null to clear)" }),
      spendLimitUsd: optional(nonNegativeNumber).annotate({ description: "Spend limit in USD" }),
      compactThresholdTokens: optional(positiveInt).annotate({ description: "Context compaction threshold in tokens" }),
      compactOnIdle: optional(compactOnIdleConfigSchema).annotate({ description: "Warm-cache idle alarm compaction settings (or null to disable)" }),
      skills: optional(textArray).annotate({ description: "Attached tenant skill slugs or globs" }),
      builtins: optional(builtinArray).annotate({ description: "Enabled built-in tool suites" }),
      repoId: optional(Schema.NullOr(text)).annotate({ description: "CamelFS repository ID to attach, or null to detach" }),
      branch: optional(nonEmptyText).annotate({ description: "CamelFS branch ref" }),
      keyScope: optional(Schema.NullOr(text)).annotate({ description: "Optional BYOK key scope" }),
      idleTtlSeconds: optional(Schema.Natural).annotate({ description: "Accepted for compatibility; has no effect. Idle agents are never expired" }),
      tools: optional(customTools).annotate({ description: "Custom HTTP/webhook tools" }),
      mcpServers: optional(mcpServers).annotate({ description: "External MCP servers to attach" }),
      queue: optional(queueConfigSchema).annotate({ description: "Queue mode configuration" }),
      dreaming: optional(dreamingConfigSchema).annotate({ description: "Idle dreaming consolidation settings" }),
    },
    async ({ agent, model: requestedModel, repoId, branch, ...patch }) => {
      if (requestedModel === undefined && repoId === undefined && branch === undefined &&
          !Object.values(patch).some((value) => value !== undefined)) {
        throw new ApiError(400, "invalid_request", "Provide at least one configuration field to update");
      }
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const repo = repoId === undefined || repoId === null || repoId === ""
        ? undefined
        : await tenantStub.getRepo(repoId.trim());
      const nextBranch = branch?.trim() || repo?.defaultRef;
      const { language, skills, compactOnIdle, compactThresholdTokens, keyScope, queue, dreaming, ...fields } = patch;
      const normalizedSkills = skills !== undefined ? normalizeSkillSelectors(skills) : undefined;
      const followsDefault = requestedModel !== undefined && requestsDefaultModel(requestedModel);
      const model = followsDefault ? await resolveTenantDefaultModel(env, tenantStub) : requestedModel?.trim();
      const { config } = await stub.initAgent({
        id: entry.id,
        tenantId,
        key: entry.key,
        ...fields,
        ...(model !== undefined ? { model, followsDefault } : {}),
        ...(keyScope !== undefined ? { keyScope: keyScope?.trim() || null } : {}),
        ...(language !== undefined ? { language: languageInput(language) } : {}),
        ...(compactThresholdTokens !== undefined ? { compactThresholdTokens: Math.floor(compactThresholdTokens) } : {}),
        ...(compactOnIdle !== undefined ? { compactOnIdle: normalizeCompactOnIdleConfig(compactOnIdle) } : {}),
        ...(normalizedSkills !== undefined ? { skills: normalizedSkills } : {}),
        ...(queue !== undefined ? { queue: agentQueueConfig(queue) } : {}),
        ...(dreaming !== undefined ? { dreaming: agentDreamingConfig(dreaming) } : {}),
        ...(repoId !== undefined ? { repoId: repo?.repoId ?? null, lineage: repo?.lineage ?? null } : {}),
        ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
      });
      if (repoId !== undefined || nextBranch !== undefined) {
        await tenantStub.updateAgentRepo(entry.id, config.repoId, config.branch);
      }
      return redactAgentConfigFields(config);
    },
  );

  addTool("fork_agent", "Fork agent", "agent:admin",
    "Fork an existing agent into a new agent with a copy of its configuration, conversation history (optionally up to atSeq), and optionally its CamelFS repository.",
    {
      agent: agentParam,
      newKey: optional(textUpTo(80)).annotate({ description: "Durable key for the forked agent" }),
      key: optional(textUpTo(80)).annotate({ description: "Alias for newKey (v1 compatibility)" }),
      name: optional(textUpTo(80)).annotate({ description: "Optional fallback key name if newKey/key is omitted" }),
      atSeq: optional(Schema.Natural).annotate({ description: "Copy messages up to this sequence number (default latest)" }),
      forkRepo: optional(Schema.Boolean).annotate({ description: "Also fork the attached CamelFS repository (default true)" }),
    },
    async ({ agent, newKey, key, name, atSeq, forkRepo }) => {
      const { stub } = await resolveAgentOrThrow(agent);
      const targetKey = (newKey ?? key ?? name)?.trim() || undefined;
      const forked = await stub.forkAgent({
        ...(targetKey ? { key: targetKey } : {}),
        ...(atSeq !== undefined ? { atSeq } : {}),
        ...(forkRepo !== undefined ? { forkRepo } : {}),
      });
      const { agentToken: _redactedToken, ...safeFork } = forked;
      return safeFork;
    },
  );

  destructiveTool("delete_agent", "Delete agent", "agent:admin",
    "Permanently delete an agent, stopping any active run and purging its history. Confirm before deleting. The " +
      "deletion finishes in the background: the result's status is \"deleting\" until then, and statusUrl reports it.",
    { agent: agentParam },
    async ({ agent }) => {
      const { entry } = await resolveAgentOrThrow(agent);
      const deletion = await startAgentDeletion(env, { tenantId, agentId: entry.id });
      return { ...deletion, id: entry.id, key: entry.key };
    },
  );

  externalTool("send_message", "Send message to agent", "agent:run",
    "Send a prompt to an agent and wait for its turn to settle (streaming progress when requested). Returns reply text, structured output, usage, filesChanged, and pending inputs if status is input_required.",
    {
      agent: agentParam,
      message: nonEmptyText.annotate({ description: "Message / prompt to send to the agent" }),
      requestId: optional(textUpTo(120)).annotate({ description: "Optional idempotency key; retrying with the same requestId returns the same run" }),
      whileRunning: optional(Schema.Literals(["queue", "steer"])).annotate({ description: "Queue behind or steer an active run (default queue)" }),
      wait: optional(Schema.Boolean).annotate({ description: "Wait for the turn to settle (default true)" }),
      maxSteps: optional(positiveInt),
      spendLimitUsd: optional(nonNegativeNumber),
      outputSchema: optional(object),
    },
    async ({ agent, message, requestId, whileRunning, wait, maxSteps, spendLimitUsd, outputSchema }, extra) => {
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const shouldWait = wait !== false;

      const inbox = new AsyncInbox<FollowItem>();
      const socket = shouldWait ? await openAgentEventSocket(stub, inbox) : null;
      try {
        const run = await startPreparedAgentRun(env, ctx, session, entry.id, {
          prompt: message, idempotencyKey: requestId, whileRunning, wait: false,
          maxSteps, spendLimitUsd, outputSchema,
        });
        if (!shouldWait) {
          return summarizeRun(entry, run);
        }
        return await summarizeSettledRun(entry, stub, run, extra, socket, inbox);
      } finally {
        closeAgentEventSocket(socket);
      }
    },
  );

  readTool("get_run", "Get agent run", "agent:read",
    "Fetch a run's status, reply text, structured output, usage, pending inputs, or error. Useful after send_message with wait: false.",
    {
      agent: agentParam,
      runId: optional(nonEmptyText).annotate({ description: "Run ID (run_...)" }),
      requestId: optional(nonEmptyText).annotate({ description: "Idempotency key / requestId (alternative to runId)" }),
      byIdempotencyKey: optional(Schema.Boolean).annotate({ description: "Look up runId as an idempotency key (default false unless requestId is used)" }),
      wait: optional(Schema.Boolean).annotate({ description: "Wait for the run to settle if still running (default false)" }),
    },
    async ({ agent, runId, requestId, byIdempotencyKey, wait }, extra) => {
      const lookupId = requiredText(runId ?? requestId, "Provide `runId` or `requestId`");
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const useIdempotencyKey = Boolean(byIdempotencyKey || (!runId && requestId));
      const run = await stub.getRun(lookupId, useIdempotencyKey);
      if (!wait || TERMINAL_STATUSES.has(run.status)) {
        return summarizeRun(entry, run);
      }
      const inbox = new AsyncInbox<FollowItem>();
      const socket = await openAgentEventSocket(stub, inbox);
      try {
        return await summarizeSettledRun(entry, stub, run, extra, socket, inbox);
      } finally {
        closeAgentEventSocket(socket);
      }
    },
  );

  readTool("get_history", "Get agent history", "agent:read",
    "Read an agent's conversation messages (role, text, tool calls, tool results).",
    {
      agent: agentParam,
      limit: optional(positiveIntUpTo(500)).annotate({ description: "Maximum messages to return (default 50)" }),
      after: optional(Schema.Natural).annotate({ description: "Return messages after this sequence number" }),
    },
    async ({ agent, limit, after }) => {
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const page = await stub.getHistory({ after: after ?? 0, limit: limit ?? 50 });
      return {
        agentId: entry.id,
        agentKey: entry.key,
        nextAfter: page.nextAfter,
        ...(page.nextBefore !== undefined ? { nextBefore: page.nextBefore } : {}),
        ...(page.compaction ? { compaction: page.compaction } : {}),
        messages: page.messages.map(flattenHistoryMessage),
      };
    },
  );

  readTool("list_inputs", "List pending inputs", "agent:read",
    "List pending approvals and human questions waiting for an answer on an agent.",
    { agent: agentParam },
    async ({ agent }) => {
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const runs = await stub.getRunsWithPendingInputs();
      const inputs = runs.flatMap((r) =>
        (r.inputs ?? [])
          .filter((inp) => inp.status === "pending")
          .map((inp) => ({ ...inp, runId: r.id })),
      );
      return {
        agentId: entry.id,
        agentKey: entry.key,
        inputs,
        runs: runs.map((r) => summarizeRun(entry, r)),
      };
    },
  );

  externalDestructiveTool("answer_input", "Answer pending input", "agent:input",
    "Answer a pending approval or human question on an agent and resume its paused run. Supports both v2 (inputId, approved, answer) and v1/alias (id, value) parameters.",
    {
      agent: agentParam,
      inputId: optional(nonEmptyText).annotate({ description: "Pending input ID (inp_...)" }),
      id: optional(nonEmptyText).annotate({ description: "Alias for inputId" }),
      approved: optional(Schema.Boolean).annotate({ description: "Approve (true) or decline (false). Required for approval inputs; defaults to true for questions." }),
      answer: optional(Schema.Unknown).annotate({ description: "Answer value for question or form inputs" }),
      value: optional(Schema.Unknown).annotate({ description: "Alias for approved/answer (v1 compatibility: boolean approves/declines, 'decline' declines, else sets answer)" }),
      message: optional(text.check(Schema.isMaxLength(4000))).annotate({
        description: "Reason for a decline (with approved: false); the agent's model sees it with the denial",
      }),
      wait: optional(Schema.Boolean).annotate({ description: "Wait for the resumed run to settle (default true)" }),
    },
    async ({ agent, inputId, id, approved, answer, value, message, wait }) => {
      const resolvedInputId = requiredText(inputId ?? id, "Provide `inputId` (or `id`)");
      let resolvedApproved = approved;
      let resolvedAnswer = answer;
      if (resolvedApproved === undefined && resolvedAnswer === undefined && value !== undefined) {
        if (typeof value === "boolean") {
          resolvedApproved = value;
        } else if (value === "decline") {
          resolvedApproved = false;
        } else {
          resolvedAnswer = value;
        }
      }
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const run = await stub.respondToInput(
        resolvedInputId,
        { approved: resolvedApproved, answer: resolvedAnswer, wait: wait !== false, ...(message !== undefined ? { message } : {}) },
        true,
      );
      return summarizeRun(entry, run);
    },
  );

  destructiveTool("abort_agent", "Abort agent run", "agent:run",
    "Abort an agent's running turn (and optionally its queued runs). History is kept.",
    {
      agent: agentParam,
      keepQueued: optional(Schema.Boolean).annotate({ description: "Keep queued runs instead of cancelling them" }),
    },
    async ({ agent, keepQueued }) => {
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const res = await stub.abortRuns({ keepQueued });
      return { agentId: entry.id, agentKey: entry.key, ...res };
    },
  );

  // ---- Schedules ----

  readTool("list_schedules", "List agent schedules", "agent:read",
    "List cron, interval, and one-shot schedules configured on an agent.",
    { agent: agentParam },
    async ({ agent }) => {
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const res = await stub.listSchedules();
      return { agentId: entry.id, agentKey: entry.key, schedules: res.schedules };
    },
  );

  externalTool("add_schedule", "Add agent schedule", "agent:admin",
    "Create or upsert a scheduled wake-up on an agent using cron (5-field, UTC by default or in timeZone), intervalSeconds, or one-shot runAt.",
    {
      agent: agentParam,
      id: optional(textUpTo(80)).annotate({ description: "Optional schedule ID to upsert" }),
      name: optional(textUpTo(80)).annotate({ description: "Alias for id" }),
      prompt: optional(nonEmptyText).annotate({ description: "Prompt / message to send when the schedule fires" }),
      text: optional(nonEmptyText).annotate({ description: "Alias for prompt (v1 compatibility)" }),
      cron: optional(nonEmptyText).annotate({ description: "5-field cron expression, e.g. '0 9 * * 1-5' (UTC unless timeZone is set)" }),
      cronExpr: optional(nonEmptyText).annotate({ description: "Alias for cron" }),
      intervalSeconds: optional(positiveInt).annotate({ description: "Repeat interval in seconds" }),
      everySeconds: optional(positiveInt).annotate({ description: "Alias for intervalSeconds" }),
      runAt: optional(Schema.Union([text, Schema.Finite])).annotate({ description: "One-shot ISO-8601 timestamp or Unix ms" }),
      timeZone: optional(text).annotate({ description: "IANA timezone for cron, e.g. America/Chicago (default UTC)" }),
      timezone: optional(text).annotate({ description: "Alias for timeZone" }),
      enabled: optional(Schema.Boolean).annotate({ description: "Whether the schedule is enabled (default true)" }),
    },
    async ({
      agent,
      id,
      name,
      prompt,
      text,
      cron,
      cronExpr,
      intervalSeconds,
      everySeconds,
      runAt,
      timeZone,
      timezone,
      enabled,
    }) => {
      const effectivePrompt = requiredText(prompt ?? text, "`prompt` (or `text`) is required");
      const { entry, stub } = await resolveAgentOrThrow(agent);
      const schedule = await stub.createSchedule({
        ...(id ?? name ? { id: (id ?? name)!.trim() } : {}),
        ...((intervalSeconds ?? everySeconds) !== undefined
          ? { intervalSeconds: intervalSeconds ?? everySeconds }
          : {}),
        ...(cron ?? cronExpr ? { cron: (cron ?? cronExpr)!.trim() } : {}),
        ...(runAt !== undefined ? { runAt } : {}),
        ...((timeZone ?? timezone) !== undefined ? { timeZone: timeZone ?? timezone } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        prompt: effectivePrompt,
      });
      return { agentId: entry.id, agentKey: entry.key, ...schedule };
    },
  );

  destructiveTool("delete_schedule", "Delete agent schedule", "agent:admin",
    "Delete a schedule from an agent by scheduleId.",
    {
      agent: agentParam,
      scheduleId: nonEmptyText.annotate({ description: "Schedule ID (sch_... or custom id)" }),
    },
    async ({ agent, scheduleId }) => {
      const { entry, stub } = await resolveAgentOrThrow(agent);
      await stub.deleteSchedule(scheduleId.trim());
      return { agentId: entry.id, agentKey: entry.key, scheduleId: scheduleId.trim(), deleted: true };
    },
  );

  // ---- CamelFS Repositories ----

  const repoIdParam = nonEmptyText.annotate({ description: "CamelFS repository ID" });

  readTool("list_repos", "List repositories", "repo:read",
    "List the account's versioned CamelFS repositories with pagination and optional prefix filtering.",
    {
      limit: optional(positiveIntUpTo(200)).annotate({ description: "Maximum repositories to return (default 50, max 200)" }),
      cursor: optional(text).annotate({ description: "Pagination cursor from a previous list_repos call" }),
      prefix: optional(text).annotate({ description: "Filter repositories whose repoId or name starts with this prefix" }),
    },
    async ({ limit, cursor, prefix }) => {
      const page = pageWindow(limit, cursor);
      const cleanPrefix = prefix?.trim() || undefined;
      const raw = await tenantStub.listRepos({ limit: page.limit, cursor: page.cursor, prefix: cleanPrefix });
      const { items: repos, ...metadata } = Array.isArray(raw)
        ? legacyPage(raw.filter((repo) =>
            !cleanPrefix || repo.repoId.startsWith(cleanPrefix) || repo.name.startsWith(cleanPrefix),
          ), page.offset, page.limit)
        : currentPage(raw.repos, raw, page.limit);
      return { repos, ...metadata };
    },
  );

  readTool("list_files", "List repository files", "repo:read",
    "List files and directories in a CamelFS repository.",
    {
      repoId: repoIdParam,
      path: optional(text).annotate({ description: "Optional directory path prefix" }),
      at: optional(text).annotate({ description: "Ref or commit (default repo defaultRef)" }),
      recursive: optional(Schema.Boolean).annotate({ description: "List recursively (default true)" }),
      glob: optional(text).annotate({ description: "Optional glob filter" }),
    },
    async ({ repoId, path, at, recursive, glob }) => {
      const repo = await tenantStub.getRepo(repoId);
      return cfs.ls(repo.lineage, {
        at: at || repo.defaultRef,
        path: path || "",
        recursive: recursive !== false,
        glob,
      });
    },
  );

  readTool("read_file", "Read repository file", "repo:read",
    "Read a file from a CamelFS repository.",
    {
      repoId: repoIdParam,
      path: nonEmptyText.annotate({ description: "File path within the repository" }),
      at: optional(text).annotate({ description: "Ref or commit (default repo defaultRef)" }),
      offset: optional(Schema.Natural),
      limit: optional(positiveInt),
    },
    async ({ repoId, path, at, offset, limit }) => {
      const repo = await tenantStub.getRepo(repoId);
      return cfs.read(repo.lineage, {
        at: at || repo.defaultRef,
        path,
        offset,
        limit,
      });
    },
  );

  destructiveTool("write_file", "Write repository file", "repo:write",
    "Write or update a file in a CamelFS repository, creating a new commit.",
    {
      repoId: repoIdParam,
      path: nonEmptyText.annotate({ description: "File path within the repository" }),
      content: optional(text).annotate({ description: "UTF-8 text file content" }),
      base64: optional(text).annotate({ description: "Base64-encoded binary content (alternative to content)" }),
      ref: optional(text).annotate({ description: "Target branch ref (default repo defaultRef)" }),
      message: optional(text).annotate({ description: "Commit message" }),
      expectedCommit: optional(text).annotate({ description: "Optional optimistic concurrency commit hash" }),
    },
    async ({ repoId, path, content, base64, ref, message, expectedCommit }) => {
      if (content === undefined && base64 === undefined) {
        throw new ApiError(400, "invalid_request", "Provide either `content` or `base64`");
      }
      const repo = await tenantStub.getRepo(repoId);
      const out = await cfs.write(repo.lineage, {
        ref: ref || repo.defaultRef,
        expectedCommit,
        author: `tenant:${tenantId}`,
        message: message || `mcp write ${path}`,
        puts: [{ path, content, base64 }],
      });
      await tenantStub.updateRepoCommit(repo.repoId, out.commit);
      return out;
    },
  );

  readTool("grep_files", "Search repository files", "repo:read",
    "Search for a pattern across files in a CamelFS repository.",
    {
      repoId: repoIdParam,
      pattern: nonEmptyText.annotate({ description: "Search pattern" }),
      pathPrefix: optional(text).annotate({ description: "Optional path prefix to restrict search" }),
      at: optional(text).annotate({ description: "Ref or commit (default repo defaultRef)" }),
      maxMatches: optional(positiveIntUpTo(500)),
    },
    async ({ repoId, pattern, pathPrefix, at, maxMatches }) => {
      const repo = await tenantStub.getRepo(repoId);
      return cfs.grep(repo.lineage, {
        at: at || repo.defaultRef,
        pattern,
        pathPrefix,
        maxMatches,
      });
    },
  );

  return {
    info: { name: "camelrun", title: "CamelRun", version: MCP_SERVER_VERSION },
    instructions: withBaseUrl(HOSTED_MCP_INSTRUCTIONS, publicOrigin),
    tools,
  };
}

// ============================================================================
// 2. Per-Agent Hosted MCP Server (`/v2/agents/:idOrKey/mcp`)
// ============================================================================

export async function servePerAgentMcp(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  idOrKey: string,
): Promise<Response> {
  if (request.method === "OPTIONS") return mcpPreflight();

  const publicOrigin = publicOriginFor(request, env);
  const resourceOrigin = oauthResourceOriginFor(request, env);
  const rawBearer = extractBearerToken(request);
  let runCreds: McpRunCreds;
  let auth: AuthContext;
  let agentId: string;
  let trustedResponder: boolean;

  if (rawBearer?.startsWith(OAUTH_ACCESS_PREFIX)) {
    let resolvedFromAudience: Awaited<ReturnType<ReturnType<typeof getTenantStub>["resolveAgent"]>> | undefined;
    const oauth = await resolveOAuthAccessToken(env, rawBearer, ctx, {
      kind: "agent",
      origin: publicOrigin,
      matchesAgent: async (tenantId, agentRef) => {
        const resolved = await getTenantStub(env, tenantId).resolveAgent(idOrKey);
        resolvedFromAudience = resolved;
        if (!resolved) {
          // Do not leak whether a different agent exists (401 instead of 404).
          return agentRef === idOrKey;
        }
        return agentRef === resolved.id || agentRef === resolved.key;
      },
    });
    if (!oauth) {
      return mcpUnauthorized(request, resourceOrigin, idOrKey);
    }
    const tenantStub = getTenantStub(env, oauth.tenantId);
    if (!await checkedOAuthProfile(tenantStub)) return mcpUnauthorized(request, resourceOrigin, idOrKey);
    const oauthAuth: AuthContext = {
      kind: "oauth", tenantId: oauth.tenantId, keyId: oauth.grantId, scopes: oauth.scopes,
    };
    if (!hasScope(oauthAuth, "agent:run")) {
      return mcpForbidden("OAuth token lacks required scope for agent MCP access");
    }
    const resolved = resolvedFromAudience !== undefined ? resolvedFromAudience : await tenantStub.resolveAgent(idOrKey);
    if (!resolved) return mcpApiError(404, "agent_not_found", `Agent '${idOrKey}' not found`);
    runCreds = { kind: "oauth", tenantId: oauth.tenantId };
    auth = oauthAuth;
    agentId = resolved.id;
    trustedResponder = parseOAuthResourceTarget(oauth.resource, env).kind !== "agent";
  } else {
    const creds = await parseMcpCredentials(env, request);
    if (!creds || creds.kind === "admin") return mcpUnauthorized(request, resourceOrigin, idOrKey);

    let prep: Awaited<ReturnType<ReturnType<typeof getTenantStub>["authorizeAndPrepareRun"]>>;
    try {
      prep = await prepareAgentRun(env, creds, idOrKey, "run");
    } catch (err) {
      const apiErr = extractApiError(err);
      if (apiErr?.status === 401) {
        return mcpUnauthorized(request, resourceOrigin, idOrKey);
      }
      if (apiErr) return mcpApiError(apiErr.status, apiErr.code, apiErr.message);
      throw err;
    }

    runCreds = creds;
    auth = prep.auth;
    agentId = prep.agentId;
    trustedResponder = creds.kind === "tenant";
  }

  if (request.method !== "POST") return mcpMethodNotAllowed();

  const read = await readMcpMessages(request);
  if (!read.ok) return read.response;
  const { messages } = read;

  const stub = getAgentStub(env, agentId);

  // Handle client JSON-RPC responses to server-initiated elicitation requests (`id: "input:<inputId>"`).
  const elicitationReplies = messages.filter(
    (m): m is RpcReply & { id: string } =>
      !("method" in m) && typeof m.id === "string" && m.id.startsWith(ELICIT_PREFIX),
  );
  if (elicitationReplies.length > 0) {
    if (!hasScope(auth, "agent:input")) {
      return mcpApiError(403, "forbidden", "Missing required scope: agent:input");
    }
    for (const reply of elicitationReplies) {
      const pending = waitingElicitations.get(reply.id);
      if (pending?.agentId === agentId) {
        if (pending.requireTrusted && !trustedResponder) {
          return mcpApiError(403, "forbidden", "A tenant credential must respond to signed tool inputs");
        }
        pending.reply(reply, trustedResponder);
        continue;
      }
      const inputId = reply.id.slice(ELICIT_PREFIX.length);
      const runsWithInputs = await stub.getRunsWithPendingInputs().catch(() => [] as RunRecord[]);
      const matchingInput = runsWithInputs
        .flatMap((r) => r.inputs ?? [])
        .find((inp) => inp.id === inputId && inp.status === "pending");
      if (matchingInput) {
        // The waiting follow loop lives on another isolate (module-level map): settle through the
        // agent instead, and say so when that fails, since the client was already told 202.
        await settleElicitationReply(stub, matchingInput, reply, trustedResponder).catch((error) => {
          console.error({ message: "Elicitation reply could not be settled", agentId, inputId, error: error instanceof Error ? error.message : String(error) });
        });
      }
    }
    return new Response(null, { status: 202, headers: AGENT_MCP_CORS });
  }

  const initialize = messages.find((m): m is RpcRequest => "method" in m && m.method === "initialize");
  const params = decodeInitialize(initialize?.params);
  const elicitationCap = params._tag === "Success" ? params.success.capabilities.elicitation : undefined;
  const sessionId = initialize
    ? crypto.randomUUID().replaceAll("-", "") +
      "." +
      (elicitationCap && (elicitationCap.form || !elicitationCap.url) ? "f" : "") +
      (elicitationCap?.url ? "u" : "")
    : request.headers.get("mcp-session-id");
  const capFlags = sessionId?.split(".")[1] ?? "";
  const can = { form: capFlags.includes("f"), url: capFlags.includes("u") };

  const agentEntry = await getTenantStub(env, runCreds.tenantId)
    .resolveAgent(agentId)
    .catch(() => null);
  const agentName = agentEntry?.key || idOrKey;
  const title = agentName ? `Message ${agentName}` : "Message the agent";

  const messageTool = mcpTool(
    {
      name: "message",
      title,
      description: [
        `Send a message to the agent "${agentName}" and get its reply.`,
        "It keeps one conversation with everyone who messages it, so it remembers what was said before. A reply can take minutes.",
      ].join("\n\n"),
      annotations: {
        title,
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    {
      text: nonEmptyText.annotate({ description: "Your message" }),
      requestId: optional(text.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,80}$/))).annotate({
        description: "Sending again with the same requestId is the same message: it is not sent twice, and the call returns its reply",
      }),
    },
    async ({ text, requestId }, extra) => {
      const derivedId = sessionId
        ? `mcp_${(await sha256Hex(`${sessionId}:${String(extra.requestId)}`)).slice(0, 40)}`
        : `mcp_${crypto.randomUUID().replaceAll("-", "")}`;
      const effectiveRequestId = requestId ?? derivedId;

      return conversePerAgent({
        env,
        ctx,
        creds: runCreds,
        agentId,
        stub,
        publicOrigin,
        can,
        text,
        requestId: effectiveRequestId,
        extra,
      });
    },
  );
  const server: HostedMcpServer = {
    info: {
      name: "camelrun-agent",
      title: agentName ? `CamelRun agent (${agentName})` : "CamelRun agent",
      version: MCP_SERVER_VERSION,
    },
    tools: new Map([["message", messageTool]]),
  };

  return handleStatelessTransport(
    request,
    server,
    messages,
    true,
    initialize && sessionId ? { "Mcp-Session-Id": sessionId } : {},
  );
}

async function conversePerAgent(opts: {
  env: Env;
  ctx: Pick<ExecutionContext, "waitUntil">;
  creds: McpRunCreds;
  agentId: string;
  stub: RpcStub<AgentDO>;
  publicOrigin: string;
  can: { form: boolean; url: boolean };
  text: string;
  requestId: string;
  extra: McpExtra;
}): Promise<CallToolResult> {
  const {
    env,
    ctx,
    creds,
    agentId,
    stub,
    publicOrigin,
    can,
    text,
    requestId,
    extra,
  } = opts;

  const inbox = new AsyncInbox<FollowItem>();
  const progress = createProgressReporter(extra);
  const askedIds = new Set<string>();
  const onAbort = () => inbox.push({ kind: "aborted" });
  if (extra.signal.aborted) {
    progress.stop();
    return toolTextResult("The call was cancelled before the message was sent", true);
  }
  extra.signal.addEventListener("abort", onAbort, { once: true });

  const socket = await openAgentEventSocket(stub, inbox);
  const pollTimer = setInterval(() => inbox.push({ kind: "poll" }), socket ? FALLBACK_POLL_MS : 250);

  try {
    let run: RunRecord;
    try {
      run = await startPreparedAgentRun(env, ctx, creds, agentId, {
        prompt: text,
        idempotencyKey: requestId,
        wait: false,
      });
    } catch (err) {
      const apiErr = extractApiError(err);
      if (apiErr?.status === 429) {
        return toolTextResult(
          `The agent is busy: ${apiErr.message}. Try again shortly.`,
          true,
        );
      }
      throw err;
    }

    const targetRunId = run.batchedInto ?? run.id;
    let current: RunRecord = targetRunId !== run.id ? await stub.getRun(targetRunId) : run;

    for (;;) {
      if (current.status === "completed") {
        const replyText =
          current.text ||
          (current.output !== undefined && current.output !== null
            ? JSON.stringify(current.output)
            : "(The agent ended its turn without a reply.)");
        return toolTextResult(replyText, false, {
          status: "completed",
          runId: current.id,
          requestId,
          usage: current.usage,
          ...(current.output !== undefined && current.output !== null
            ? { output: current.output }
            : {}),
        });
      }

      if (current.status === "failed" || current.status === "cancelled") {
        const msg =
          current.error?.message ??
          (current.status === "cancelled" ? "The run was cancelled" : "The run failed");
        return toolTextResult(msg, true, {
          status: current.status,
          runId: current.id,
          requestId,
          ...(current.error ? { error: current.error } : {}),
        });
      }

      if (current.status === "input_required") {
        const pending = (current.inputs ?? []).filter((inp) => inp.status === "pending");
        if (pending.length === 0) {
          current = await stub.getRun(targetRunId);
          continue;
        }
        const nextUnasked = pending.find((inp) => !askedIds.has(inp.id));
        if (nextUnasked) {
          const params = buildElicitationParams(nextUnasked, can);
          if (!params) {
            return formatInputRequiredResult(publicOrigin, agentId, current, requestId, pending);
          }
          const elicitId = `${ELICIT_PREFIX}${nextUnasked.id}`;
          askedIds.add(nextUnasked.id);
          waitingElicitations.set(elicitId, {
            agentId,
            requireTrusted: Boolean(nextUnasked.prompt?.elicitation),
            reply: (message, replyTrusted) =>
              inbox.push({
                kind: "reply",
                input: nextUnasked,
                message,
                trustedResponder: replyTrusted,
              }),
          });
          const label = String(
            nextUnasked.prompt?.question ??
              nextUnasked.prompt?.message ??
              "Waiting for your input",
          );
          progress.send(`Asking you: ${label}`);
          await extra.sendMessage({ id: elicitId, method: "elicitation/create", params });
        }
      }

      const item = await inbox.next();
      if (item.kind === "aborted") {
        return toolTextResult("The call was cancelled; the agent's turn goes on", true);
      }
      if (item.kind === "poll") {
        current = await stub.getRun(targetRunId);
        continue;
      }
      if (item.kind === "reply") {
        const settled = await settleElicitationReply(
          stub,
          item.input,
          item.message,
          item.trustedResponder,
        );
        current = await stub.getRun(targetRunId);
        if (!settled) {
          const stillPending = (current.inputs ?? []).filter((inp) => inp.status === "pending");
          if (stillPending.length > 0) {
            return formatInputRequiredResult(
              publicOrigin,
              agentId,
              current,
              requestId,
              stillPending,
            );
          }
        }
        continue;
      }
      if (item.kind === "event" && item.runId === targetRunId) {
        if (
          TERMINAL_EVENT_TYPES.has(item.event.type) ||
          item.event.type === "input_resolved"
        ) {
          current = await stub.getRun(targetRunId);
        } else {
          progress.event(item.event);
        }
      }
    }
  } catch (err) {
    return toolTextResult(errorText(err), true);
  } finally {
    clearInterval(pollTimer);
    extra.signal.removeEventListener("abort", onAbort);
    progress.stop();
    for (const id of askedIds) {
      waitingElicitations.delete(`${ELICIT_PREFIX}${id}`);
    }
    closeAgentEventSocket(socket);
  }
}
