import { tenantKeyAuth } from "./lib/scopes.ts";
import { assertCredentialsConfirmed, attachesCredential, credentialsUnconfirmed, definitionAgentBindings, normalizeCredentialAttachments } from "./credentials/native.ts";
import { isPreNativeBindingRejection, type EgressSecretBinding } from "./lib/egress-secrets.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getAgentStub } from "./agent/shared.ts";
import { ensureSandboxEnvironment } from "./camelfs/environments.ts";
import { sandboxBuildSpec } from "./lib/sandbox-env.ts";
import { followSwarmTask, registerSwarmTools, SWARM_MCP_INSTRUCTIONS } from "./hosted-mcp-swarm.ts";
import { registerAccountTools } from "./hosted-mcp-account.ts";
import { followWorkflowTask, registerWorkflowTools, WORKFLOW_MCP_INSTRUCTIONS, RUN_WORKFLOW_DOC } from "./hosted-mcp-workflows.ts";
import { EVALS_MCP_DOC, EVALS_MCP_INSTRUCTIONS, registerEvalTools } from "./hosted-mcp-evals.ts";
import { registerMemoryTools } from "./hosted-mcp-memory.ts";
import { registerReposSwarmsAgentTools } from "./hosted-mcp-repos.ts";
import { errorGuidance } from "./lib/mcp-errors.ts";
import { assertMcpCodingFieldsSupported, CODING_MCP_INSTRUCTIONS, codingAgentFieldsSchema, prepareMcpCodingFields, registerCodingTools, type McpCodingFields } from "./hosted-mcp-coding.ts";
import type { AgentDO } from "./agent-do.ts";
import { startAgentDeletion } from "./agent-deletion.ts";
import { startPreparedRun, type RunCredentials } from "./agent-run-start.ts";
import { assertTenantScope, hasScope, parseRequestCredentials } from "./auth.ts";
import { MAX_BILLING_LIMIT, readBillingView } from "./billing-activity.ts";
import { CamelFsClient } from "./camelfs.ts";
import { mcpCredentialOf, recordMcpAnswer, type McpCredential } from "./funnel-analytics.ts";
import { mintAgentToken, randomId, sealSecret, sha256Hex, vaultKeys } from "./crypto.ts";
import { resolveAgentPolicy } from "./lib/agent-policy.ts";
import { languageInput, resolveUpsertLanguage } from "./lib/language.ts";
import { redactAgentConfigFields, redactDefinition, restoreDefinitionForWrite } from "./lib/redact.ts";
import { boundFilesChanged } from "./lib/files-changed.ts";
import { DeadlineError, readStreamBounded, StreamTooLargeError, withTimeout } from "./lib/reliable.ts";
import { listV2ModelsPage, MODELS_PAGE_DEFAULT, MODELS_PAGE_MAX } from "./models.ts";
import {
  OAUTH_ACCESS_PREFIX,
  oauthIssuerFor,
  oauthProtectedResourceDocument,
  oauthResourceOriginFor,
  parseOAuthResourceTarget,
  resolveOAuthAccessToken,
} from "./oauth.ts";
import { DEFAULT_MODEL_ID } from "./model-ids.ts";
import {
  DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS, TASK_STATUS_DEFAULT_WAIT_SECONDS, eventCursorSchema, isRunInFlight, parseTaskId,
  MAX_RUN_REPLY_BYTES, boundRunReply, readRunEvents, resolveWaitMs, runTaskId, stillRunningFields, waitSecondsSchema,
} from "./run-poll.ts";
import { getSkillStore, normalizeSkillSelectors } from "./skills.ts";
import { requestsDefaultModel } from "./starter-credit.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import type { RepoRecord } from "./tenant/shared.ts";
import {
  ApiError,
  extractApiError,
  normalizeCompactOnIdleConfig,
  type AgentUpsertInput,
  type AuthContext,
  type BuiltinSuite,
  type Env,
  type PendingInputView,
  type RpcStub,
  type RunRecord,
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
const MAX_RESULT = 100_000;
const HEARTBEAT_MS = 20_000;
const TEXT_EVERY_MS = 1_000;
const FALLBACK_POLL_MS = 2_000;
/** Opening the agent event socket gives up after this (then the follow polls). */
const SOCKET_OPEN_MS = 5_000;
/** A capped wait's last run read, and its event read, may take this much past the deadline (45 + 2 + 2 < 60 s). */
const DEADLINE_READ_GRACE_MS = 2_000;
const ELICIT_PREFIX = "input:";
const TERMINAL_EVENT_TYPES = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);

const BUILTIN_SUITES = [
  "files", "images", "browser", "bash", "codemode", "delegate", "swarm", "workflows",
  "web_search", "web_fetch", "human", "skills", "tool_search", "history",
] as const satisfies readonly BuiltinSuite[];

const customToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  requiresApproval: z.boolean().optional(),
  deferred: z.boolean().optional(),
  async: z.boolean().optional(),
  callbackTimeoutMs: z.number().int().min(1_000).max(86_400_000).optional(),
});

const mcpServerSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  deferred: z.boolean().optional(),
  auth: z.object({ type: z.literal("runtime") }).optional(),
  audience: z.string().optional(),
  allowTools: z.array(z.string()).optional(),
  denyTools: z.array(z.string()).optional(),
});

const queueConfigSchema = z.object({
  mode: z.enum(["each", "batch"]).optional(),
  windowMs: z.number().int().min(0).optional(),
});

const dreamingConfigSchema = z.object({
  enabled: z.boolean().optional(),
  idleSeconds: z.number().int().min(0).optional(),
});

const compactOnIdleConfigSchema = z.object({
  enabled: z.boolean().optional(),
  idleSeconds: z.number().int().min(1).optional(),
  minTokens: z.number().int().min(0).optional(),
  keepRecentTokens: z.number().int().min(0).optional(),
}).nullable();

const agentConfigFieldsSchema = {
  model: z.string().optional().describe(
    "Optional model ID from list_models. Omit to use the account default model (covered by starter credit on new accounts).",
  ),
  instructions: z.string().optional().describe("System prompt / instructions"),
  language: z.string().nullable().optional()
    .describe("Primary reply language (BCP 47 tag such as 'es-ES', or null to clear)"),
  builtins: z.array(z.enum(BUILTIN_SUITES)).optional().describe("Enabled built-in tool suites"),
  skills: z.array(z.string()).optional().describe("Attached tenant skill slugs or globs (e.g. ['camel-bots/*'])"),
  tools: z.array(customToolSchema).optional().describe("Custom HTTP/webhook tools"),
  mcpServers: z.array(mcpServerSchema).optional().describe("External MCP servers to attach"),
  queue: queueConfigSchema.optional().describe("Queue mode configuration (each or batch)"),
  dreaming: dreamingConfigSchema.optional().describe("Idle dreaming consolidation settings"),
  history: z.object({ enabled: z.boolean().optional() }).nullable().optional()
    .describe("History tools (on for every agent): { enabled: false } opts out"),
  compactThresholdTokens: z.number().int().min(1).optional().describe("Context compaction threshold in tokens"),
  compactOnIdle: compactOnIdleConfigSchema.optional()
    .describe("Warm-cache idle alarm compaction settings (or null to disable)"),
  spendLimitUsd: z.number().min(0).optional().describe("Spend limit in USD"),
  idleTtlSeconds: z.number().int().min(0).optional()
    .describe("Accepted for compatibility; has no effect. Idle agents are never expired"),
  repoId: z.string().nullable().optional().describe("CamelFS repository ID to attach, or null to detach"),
  branch: z.string().optional().describe("CamelFS branch ref"),
  keyScope: z.string().nullable().optional().describe("Optional BYOK key scope"),
};

const agentParam = z.string().min(1).describe("Agent key or id (agt_...)");
const definitionIdParam = z.string().min(1).describe("Definition slug");
const repoIdParam = z.string().min(1).describe("CamelFS repository ID");

const paginationSchema = {
  limit: z.number().int().min(1).max(200).optional().describe("Maximum items to return (default 50, max 200)"),
  cursor: z.string().optional().describe("Pagination cursor from previous response"),
};

const definitionLookupSchema = {
  idOrSlug: definitionIdParam.optional().describe("Definition slug"),
  slug: definitionIdParam.optional().describe("Alias for idOrSlug"),
  definition: definitionIdParam.optional().describe("Alias for idOrSlug (v1 compatibility)"),
};

const repoRefSchema = {
  repoId: repoIdParam,
  at: z.string().optional().describe("Ref or commit (default repo defaultRef)"),
};

function pickDefined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

function parseMcpCursor(cursor?: string): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  const trimmed = String(cursor).trim();
  const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  return parsed;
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
- evals: User-defined eval sets, A/B eval runs, and comparisons
- auth: API keys, agent tokens, and RFC 9728 discovery metadata
- workflows: run_workflow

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
- On the tenant MCP no call waits on a run longer than 45 s (about 49 s at worst with its last reads). send_message,
  start_agent and answer_input wait up to waitSeconds (default 45, max 45); a run still
  going then returns { status: "running", taskId, cursor, nextPollSeconds, hint } as a normal result, not an error.
- Long-poll to follow a run: task_status({ taskId, cursor, waitSeconds }) or get_run({ agent, runId, cursor, waitSeconds })
  returns newEvents since cursor (type, seq, tool name or short text; at most 50 events / 20 KB) and the next cursor.
  Call again with that cursor until status is completed, failed, cancelled or input_required.
  A run reply is at most 40 KB with taskId, status and cursor first; filesChanged lists at most 50 paths (caches such
  as node_modules and the pnpm store left out, filesChangedCount counts all); a shortened field is named in truncated
  with where to read the rest.
- For long work: send_message({ ..., wait: false }), then poll task_status with the returned taskId and cursor.
- taskId format: run:<agentKey>:<runId>, swarm:<id> or workflow:<agentKey>:<id>. Progress notifications (_meta.progressToken) keep working while a call waits.

## Parallel work (fan_out) and task control
- fan_out({ prompt: "... {{item}} ...", items, budgetUsd?, concurrency?, preset?|definition?, model?, outputSchema?,
  notify?: { webhook }, requestId? }) runs one worker per item (at most 250; concurrency 10 and a $5 budget by
  default) and returns taskId swarm:<id>.
- Presets: camelrun/shell (default: bash and files in an empty sandbox plus web tools, for items that run commands; the
  VM boots only on a command), camelrun/research (web only, cheapest for lookups), camelrun/plain (no tools).
- task_status({ taskId: "swarm:...", cursor }) returns progress and newItems settled since cursor (each item once);
  task_result({ taskId, cursor?, limit? }) pages the table; task_item({ taskId, index }) reads one item (capped at 40 KB,
  with filesChanged capped at 50 non-cache paths).
- get_billing returns a compact summary by default; pass detail: true for daily usage rows and ledger entries, or limit/cursor for ledger entries.
- task_cancel({ taskId }) stops one run or swarm; cancel_all({ confirm: true }) stops every running swarm and run.
- delegate_task({ repo: "owner/name", task, mode?, budgetUsd? }): mode "pr" (default) opens a PR (stored token required); mode "patch" clones read-only (public repos need no token), commits locally, and serves changes via task_artifacts.
- notify: { webhook } on delegate_task and fan_out POSTs one signed task.* event when the task settles (signed with
  the account's notify secret, which a person reads from GET /v2/webhooks/notify-secret).`,

  agents: `# Agents & Definitions

- Definitions (upsert_definition, list_definitions, get_definition, delete_definition, definition_agents):
  Reusable templates (model, instructions, builtins, skills, tools, mcpServers, repoId, spendLimitUsd).
  Secret headers in mcpServers and custom tools are redacted on read.
- First agent: start_agent({ key, message }) creates the agent (account default model) and sends its first message in one call.
- Agents (upsert_agent, start_agent, configure_agent, list_agents, get_agent, fork_agent, delete_agent):
  Created/updated by durable key. Use configure_agent to patch model, instructions, spendLimitUsd, compactThresholdTokens, skills, repoId, or branch without losing history.
- Runs & Human Inputs (send_message, get_run, task_status, get_history, list_inputs, answer_input, abort_agent):
  Waits (send_message, start_agent, answer_input, get_run, task_status) are capped at 45 s; a run still going returns
  status "running" with taskId and cursor: poll task_status. A run reply is at most 40 KB with taskId, status and
  cursor first; filesChanged lists at most 50 paths (caches such as node_modules left out, filesChangedCount counts
  all), and anything shortened is named in truncated with where to read the rest.
  If a run returns status "input_required", inspect pending inputs via list_inputs and resume with answer_input.
  Parked background workflows waiting on ask_human, approval, or signed-MCP also appear in list_inputs (under
  workflowWaits[]), and resume via answer_input (using inputId or waitId, and actor if required).`,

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

  workflows: RUN_WORKFLOW_DOC,

  evals: EVALS_MCP_DOC,

  auth: `# Authentication & Discovery

- Tenant API keys (cr_live_...) grant full tenant access on /mcp, /v2/mcp, /v2/agents/:idOrKey/mcp, and /v2/* REST endpoints.
- Agent tokens (agt_tok_...) are scoped to a single agent on /v2/agents/:idOrKey/mcp and agent run/read/input REST endpoints.
- RFC 9728 Protected Resource Metadata is served at:
  - /.well-known/oauth-protected-resource (resource: /mcp)
  - /.well-known/oauth-protected-resource/mcp (resource: /mcp)
  - /.well-known/oauth-protected-resource/v2/mcp (resource: /v2/mcp)
  - /.well-known/oauth-protected-resource/v2/agents/:idOrKey/mcp`,
};

const DOC_ALIASES: Record<string, string> = {
  "": "index", index: "index", "llms.txt": "index", overview: "overview",
  mcp: "mcp", "guides/mcp-server": "mcp", "reference/cli": "mcp",
  agents: "agents", definitions: "agents", "guides/definitions": "agents", "guides/tools": "agents",
  schedules: "schedules", workflows: "workflows", camelfs: "camelfs", repos: "camelfs", skills: "skills", evals: "evals", auth: "auth",
};

interface McpExtra {
  requestId: string | number;
  signal: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification(notification: Record<string, unknown>): Promise<void>;
}

interface WaitingElicitation {
  agentId: string;
  requireTrusted: boolean;
  reply: (message: Record<string, unknown>, trustedResponder: boolean) => void;
}

const waitingElicitations = new Map<string, WaitingElicitation>();

const HOSTED_MCP_INSTRUCTIONS = `First time? Create an agent and talk to it: start_agent({ key, message }) does both in one call (the account default model, paid by the new account's starter credit). Or call upsert_agent({ key }) and then send_message({ agent: key, message }). whoami shows agentCount and, while it is 0, a next_step.

Manage durable agents, definitions, skills, schedules, CamelFS repositories, and account billing on CamelRun v2 ({{BASE_URL}}).

- An agent is durable and keyed: the same key refers to the same agent and its conversation history until deleted. Agent tools accept either the agent's key or its id (agt_...).
- Use start_agent to create an agent and send its first message in one call, upsert_agent to create or update an agent, configure_agent to patch specific settings, fork_agent to branch an agent's history/repo, and send_message to run a prompt. No call here waits on a run longer than 45 s: a run still going returns status "running" with a taskId and cursor; keep polling task_status({ taskId, cursor }) until it settles (or pass wait: false and poll from the start).
- Omit model in upsert_agent or upsert_definition to use the account default (whoami shows defaultModel and any starterCreditUsd/starterCreditModel; starter credit covers azure/gpt-6-luna on platform keys with no payment upfront; with the account's own provider key for any provider, starter credit covers agent time and VM for any model).
- If a run pauses with status "input_required", inspect pending items with list_inputs and call answer_input with the inputId to resume the turn.
- Use list_schedules, add_schedule, and delete_schedule to manage cron, interval, or one-shot wake-ups.
- Use list_repos (paginated), list_files, read_file, write_file, and grep_files to inspect and edit versioned CamelFS repositories, and read_docs for concise API/MCP reference.`;

/** whoami's `next_step` while the account has no agents. */
const FIRST_AGENT_NEXT_STEP =
  "No agents yet. Call start_agent({ key: \"my-first-agent\", message: \"...\" }) to create one and send its first message (the default model, covered by the starter credit), or upsert_agent({ key }) and then send_message({ agent: key, message }).";

const withBaseUrl = (text: string, origin: string) => text.replaceAll("{{BASE_URL}}", origin);
const publicOriginFor = (request: Request, env: Env): string =>
  env.VOICE_PUBLIC_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin;
const mcpJsonResponse = (body: unknown, status: number, extraHeaders?: Record<string, string>) =>
  Response.json(body, { status, headers: { ...AGENT_MCP_CORS, ...extraHeaders } });

export function mcpPreflight(): Response {
  return new Response(null, { status: 204, headers: { ...AGENT_MCP_CORS, "Access-Control-Max-Age": "86400" } });
}

export function mcpMethodNotAllowed(): Response {
  return mcpJsonResponse(
    { jsonrpc: "2.0", error: { code: -32000, message: "This server is stateless: POST each message" }, id: null },
    405,
    { Allow: "POST" },
  );
}

export function mcpUnauthorized(request: Request, resourceOrigin: string, agentIdOrKey?: string): Response {
  const invalid = Boolean(request.headers.get("Authorization"));
  const reqPath = new URL(request.url).pathname;
  const origPath = request.headers.get("x-camelrun-original-path");
  const resourcePath = agentIdOrKey
    ? `/v2/agents/${encodeURIComponent(agentIdOrKey)}/mcp`
    : reqPath === "/mcp" || origPath === "/mcp" ? "/mcp" : "/v2/mcp";
  const metadata = `${resourceOrigin}/.well-known/oauth-protected-resource${resourcePath}`;
  return mcpJsonResponse(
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
      "WWW-Authenticate":
        `Bearer resource_metadata="${metadata}"${invalid ? ', error="invalid_token"' : ""}, scope="agents"`,
    },
  );
}

export function mcpProtectedResourceMetadata(request: Request, env: Env, resourcePath: string): Response {
  if (request.method === "OPTIONS") return mcpPreflight();
  const resourceOrigin = oauthResourceOriginFor(request, env);
  return mcpJsonResponse(
    oauthProtectedResourceDocument(`${resourceOrigin}${resourcePath}`, oauthIssuerFor(request, env), ["agents"]),
    200,
    { "Cache-Control": "public, max-age=300" },
  );
}

function parseJsonRpcMessages(body: string): Array<Record<string, any>> {
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

interface AuthenticatedMcpRequest {
  publicOrigin: string;
  auth: AuthContext;
  runCreds: RunCredentials;
  agentId: string;
  trustedResponder: boolean;
  body: string;
  messages: Array<Record<string, any>>;
  /** For the `mcp_request` point: the credential kind and, for OAuth, the client kind. */
  credential: McpCredential;
  clientKind: string;
}

async function authenticateMcpRequest(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  agentIdOrKey?: string,
): Promise<{ ok: false; response: Response } | ({ ok: true } & AuthenticatedMcpRequest)> {
  if (request.method === "OPTIONS") return { ok: false, response: mcpPreflight() };

  const publicOrigin = publicOriginFor(request, env);
  const resourceOrigin = oauthResourceOriginFor(request, env);
  const authHeader = request.headers.get("authorization") ?? request.headers.get("Authorization");
  const rawBearer = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || null;
  const fail = (response: Response) => ({ ok: false as const, response });
  const unauthorized = () => fail(mcpUnauthorized(request, resourceOrigin, agentIdOrKey));
  const forbidden = (error_description: string) =>
    fail(mcpJsonResponse({ error: "forbidden", error_description }, 403));

  let auth: AuthContext;
  let runCreds: RunCredentials;
  let agentId = "";
  let trustedResponder = false;
  let body: string;
  let credential: McpCredential;
  let clientKind = "";

  try {
    if (rawBearer?.startsWith(OAUTH_ACCESS_PREFIX)) {
      let resolvedFromAudience: Awaited<ReturnType<ReturnType<typeof getTenantStub>["resolveAgent"]>> | undefined;
      const oauth = await resolveOAuthAccessToken(
        env,
        rawBearer,
        ctx,
        agentIdOrKey !== undefined
          ? {
              kind: "agent",
              origin: publicOrigin,
              matchesAgent: async (tenantId, agentRef) => {
                const resolved = await getTenantStub(env, tenantId).resolveAgent(agentIdOrKey);
                resolvedFromAudience = resolved;
                // Do not leak whether a different agent exists (401 instead of 404).
                return resolved ? agentRef === resolved.id || agentRef === resolved.key : agentRef === agentIdOrKey;
              },
            }
          : { kind: "tenant", origin: publicOrigin },
      );
      if (!oauth) return unauthorized();
      const tenantStub = getTenantStub(env, oauth.tenantId);
      auth = { kind: "oauth", tenantId: oauth.tenantId, keyId: oauth.grantId, scopes: oauth.scopes, ...(oauth.accountId ? { accountId: oauth.accountId } : {}) };
      if (!hasScope(auth, agentIdOrKey !== undefined ? "agent:run" : ["mcp", "agents"])) {
        return forbidden(
          `OAuth token lacks required scope for ${agentIdOrKey !== undefined ? "agent" : "tenant"} MCP access`,
        );
      }
      if (agentIdOrKey !== undefined) {
        const resolved =
          resolvedFromAudience !== undefined ? resolvedFromAudience : await tenantStub.resolveAgent(agentIdOrKey);
        if (!resolved) {
          return fail(mcpJsonResponse({ error: { code: "agent_not_found", message: `Agent '${agentIdOrKey}' not found` } }, 404));
        }
        agentId = resolved.id;
        trustedResponder = parseOAuthResourceTarget(oauth.resource, env).kind !== "agent";
      }
      runCreds = { kind: "oauth", tenantId: oauth.tenantId, grantId: oauth.grantId };
      credential = "oauth";
      clientKind = oauth.clientKind;
    } else {
      const creds = await parseRequestCredentials(env, request);
      if (creds.kind === "repo") {
        credential = "bearer";
        const verified = await getTenantStub(env, creds.tenantId).verifyRepoToken(creds.tokenHash);
        if (!verified) return unauthorized();
        return forbidden("Repository-scoped tokens cannot access Hosted MCP");
      }
      credential = creds.kind === "agent" ? "agent_token" : "api_key";
      if (creds.kind === "agent" && agentIdOrKey === undefined) {
        return forbidden("Agent-scoped tokens cannot access the tenant MCP server; connect to /v2/agents/<agent>/mcp instead");
      }
      if (creds.kind !== "tenant" && (agentIdOrKey === undefined || creds.kind !== "agent")) {
        return unauthorized();
      }
      if (agentIdOrKey !== undefined) {
        const prep = await getTenantStub(env, creds.tenantId).authorizeAndPrepareRun({
          credKind: creds.kind,
          tokenHash: creds.tokenHash,
          agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
          idOrKey: agentIdOrKey,
          defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
          operation: "run",
          includeProviderCredentials: false,
        });
        auth = prep.auth;
        agentId = prep.agentId;
        trustedResponder = creds.kind === "tenant";
        runCreds = {
          kind: creds.kind,
          tenantId: creds.tenantId,
          tokenHash: creds.tokenHash,
          agentId: creds.kind === "agent" ? creds.agentId : undefined,
        };
      } else {
        const verified = await getTenantStub(env, creds.tenantId).verifyApiKey(creds.tokenHash);
        if (!verified) return unauthorized();
        auth = tenantKeyAuth(verified);
        if (!hasScope(auth, ["mcp", "agents"])) return forbidden("API key lacks required scope for tenant MCP access");
        trustedResponder = true;
        runCreds = { kind: "tenant", tenantId: verified.tenantId, tokenHash: creds.tokenHash };
      }
    }

    if (request.method !== "POST") return fail(mcpMethodNotAllowed());
    body = new TextDecoder().decode(
      await readStreamBounded(request.body, request.headers.get("content-length"), MAX_BODY),
    );
  } catch (err) {
    if (err instanceof StreamTooLargeError) {
      return fail(
        mcpJsonResponse({ jsonrpc: "2.0", error: { code: -32600, message: `A message is at most ${MAX_BODY} bytes` }, id: null }, 413),
      );
    }
    const apiErr = extractApiError(err);
    if (apiErr?.status === 401) return unauthorized();
    if (apiErr && agentIdOrKey !== undefined) {
      return fail(mcpJsonResponse({ error: { code: apiErr.code, message: apiErr.message } }, apiErr.status));
    }
    throw err;
  }

  return {
    ok: true, publicOrigin, auth, runCreds, agentId, trustedResponder, body, messages: parseJsonRpcMessages(body), credential, clientKind,
  };
}

/** The `mcp_request` point of a request that failed authentication (or was not a POST): no tenant, no method. */
function recordMcpRefusal(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  request: Request,
  surface: "tenant" | "agent",
  response: Response,
): void {
  if (request.method === "OPTIONS") return;
  recordMcpAnswer(env, ctx, request, response, {
    tenantId: "", surface, credential: mcpCredentialOf(request, OAUTH_ACCESS_PREFIX), messages: [],
  });
}

async function handleStatelessTransport(
  request: Request,
  server: McpServer,
  body: string,
  stream: boolean,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !stream });
  await server.connect(transport);
  let streaming = false;
  try {
    const response = await transport.handleRequest(new Request(request.url, { method: "POST", headers, body }));
    const answer = new Headers(response.headers);
    for (const [k, v] of Object.entries({ ...AGENT_MCP_CORS, ...extraHeaders })) answer.set(k, v);
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      return new Response(response.body && (await response.arrayBuffer()), { status: response.status, headers: answer });
    }
    const reader = response.body.getReader();
    const close = () => void server.close().catch(() => {});
    streaming = true;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value, done } = await reader.read();
          if (done) {
            controller.close();
            close();
          } else {
            controller.enqueue(value);
          }
        },
        cancel() {
          void reader.cancel().catch(() => {});
          close();
        },
      }),
      { status: response.status, headers: answer },
    );
  } finally {
    if (!streaming) await server.close();
  }
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

function cappedResultText(value: unknown, skipCap = false): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (skipCap || text.length <= MAX_RESULT) return text;
  return `${text.slice(0, MAX_RESULT)}\n\n[Cut at ${MAX_RESULT} characters of ${text.length}: ask for less, such as a smaller limit.]`;
}

function errorText(err: unknown): string {
  const apiErr = extractApiError(err);
  if (apiErr) return `${apiErr.status} (${apiErr.code}): ${apiErr.message}${errorGuidance(apiErr)}`;
  return err instanceof Error ? err.message : String(err);
}


const toolTextResult = (value: string, isError = false, structuredContent?: Record<string, unknown>): CallToolResult =>
  pickDefined({
    content: [{ type: "text" as const, text: value }],
    isError: isError || undefined,
    structuredContent,
  }) as CallToolResult;

function createProgressReporter(extra: McpExtra) {
  const token = extra._meta?.progressToken;
  let count = 0;
  let lastSent = 0;
  let lastTextSent = 0;
  let said = "";
  const send = (message: string) => {
    if (token === undefined) return;
    lastSent = Date.now();
    void extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress: ++count, message },
    }).catch(() => {});
  };
  const heartbeat = token === undefined ? undefined : setInterval(() => {
    if (Date.now() - lastSent >= HEARTBEAT_MS) send("Working…");
  }, HEARTBEAT_MS);
  return {
    send,
    event(ev: { type: string; data: Record<string, unknown> }) {
      if (ev.type === "message_start" || ev.type === "run_started" || ev.type === "run_resumed") said = "";
      else if (ev.type === "text_delta" && typeof ev.data.delta === "string") {
        said = (said + ev.data.delta).slice(-200);
        if (Date.now() - lastTextSent >= TEXT_EVERY_MS) {
          lastTextSent = Date.now();
          send(said);
        }
      } else if (ev.type === "tool_call_start" && typeof ev.data.name === "string") send(`Using ${ev.data.name}`);
      else if (ev.type === "context_compacted") send("Compacting history");
    },
    stop() { if (heartbeat !== undefined) clearInterval(heartbeat); },
  };
}

type FollowItem =
  | { kind: "event"; runId: string | null; event: { type: string; data: Record<string, unknown> } }
  | { kind: "reply"; input: PendingInputView; message: Record<string, unknown>; trustedResponder: boolean }
  | { kind: "poll" }
  | { kind: "deadline" }
  | { kind: "aborted" };

class AsyncInbox<T> {
  private readonly items: T[] = [];
  private wake?: () => void;

  push(item: T): void {
    this.items.push(item);
    this.wake?.();
    this.wake = undefined;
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

async function openAgentEventSocket(stub: RpcStub<AgentDO>, inbox: AsyncInbox<FollowItem>): Promise<WebSocket | null> {
  try {
    const res = await stub.fetch("https://agent.internal/ws", { headers: { Upgrade: "websocket" } });
    const socket = res.status === 101 ? res.webSocket : null;
    if (!socket) return null;
    socket.accept();
    socket.addEventListener("message", ({ data }) => {
      try {
        const frame = JSON.parse(String(data)) as {
          type?: string; runId?: string | null; event?: { type: string; data: Record<string, unknown> };
        };
        if (frame.type === "event" && frame.event) inbox.push({ kind: "event", runId: frame.runId ?? null, event: frame.event });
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

type FollowOutcome =
  | { kind: "settled"; run: RunRecord }
  | { kind: "aborted"; run: RunRecord }
  /** `deadlineMs` passed with the run still going: a normal "still running" answer, not an error. */
  | { kind: "deadline"; run: RunRecord }
  | { kind: "input_required"; run: RunRecord; inputs: PendingInputView[] };

const isSettledStatus = (status: RunRecord["status"], handlesInput: boolean) =>
  status === "completed" || status === "failed" || status === "cancelled" || (!handlesInput && status === "input_required");

export async function followAgentRun(
  stub: RpcStub<AgentDO>,
  initialRun: RunRecord,
  extra: McpExtra,
  opts?: {
    /** Stop following after this many ms (see run-poll.ts MAX_WAIT_SECONDS); the run itself goes on. */
    deadlineMs?: number;
    onInputRequired?: (
      input: PendingInputView,
      helpers: {
        sendProgress: (message: string) => void;
        pushReply: (message: Record<string, unknown>, trustedResponder: boolean) => void;
      },
    ) => Promise<boolean>;
  },
): Promise<FollowOutcome> {
  // With a deadline, every step answers by it: the deadline is fixed before any I/O, each run read is bounded by the
  // time left, and the loop checks the deadline and abort before any queued item (polls and events queue up behind a
  // slow read; they must not delay the answer).
  const deadlineAt = opts?.deadlineMs !== undefined ? Date.now() + Math.max(0, opts.deadlineMs) : undefined;
  const remaining = () => (deadlineAt === undefined ? Infinity : deadlineAt - Date.now());
  const targetRunId = initialRun.batchedInto ?? initialRun.id;
  let current = initialRun;
  /** Reads the run; with a deadline, gives up after the time left (+ `graceMs`) and keeps the last known record. */
  const readRun = async (graceMs = 0): Promise<RunRecord> => {
    const left = remaining();
    if (left === Infinity) return stub.getRun(targetRunId);
    try {
      // A thunk, not the call's result: an RPC promise is itself callable, and withTimeout would call it with a signal.
      return await withTimeout(() => stub.getRun(targetRunId), Math.max(1, left + graceMs), "follow run: getRun");
    } catch (err) {
      if (err instanceof DeadlineError) return current;
      throw err;
    }
  };
  if (targetRunId !== initialRun.id) current = await readRun();
  const handlesInput = Boolean(opts?.onInputRequired);
  if (isSettledStatus(current.status, handlesInput)) return { kind: "settled", run: current };
  if (extra.signal.aborted) return { kind: "aborted", run: current };

  const atDeadline = async (): Promise<FollowOutcome> => {
    current = await readRun(DEADLINE_READ_GRACE_MS);
    return isSettledStatus(current.status, handlesInput) ? { kind: "settled", run: current } : { kind: "deadline", run: current };
  };
  const inbox = new AsyncInbox<FollowItem>();
  const progress = createProgressReporter(extra);
  const onAbort = () => inbox.push({ kind: "aborted" });
  extra.signal.addEventListener("abort", onAbort, { once: true });
  let deadlineHit = false;
  const deadlineTimer = deadlineAt !== undefined
    ? setTimeout(() => {
      deadlineHit = true;
      inbox.push({ kind: "deadline" });
    }, Math.max(0, remaining()))
    : undefined;
  let socket: WebSocket | null = null;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const askedIds = new Set<string>();
  try {
    socket = await openAgentEventSocketWithin(stub, inbox, Math.max(1, Math.min(SOCKET_OPEN_MS, remaining())));
    // Coalesced: at most one poll waits in the inbox, however slow a read is.
    let pollQueued = false;
    pollTimer = setInterval(() => {
      if (pollQueued) return;
      pollQueued = true;
      inbox.push({ kind: "poll" });
    }, socket ? FALLBACK_POLL_MS : 250);
    if (socket && current.status !== "input_required" && !deadlineHit) current = await readRun();
    for (;;) {
      if (isSettledStatus(current.status, handlesInput)) return { kind: "settled", run: current };
      if (extra.signal.aborted) return { kind: "aborted", run: current };
      if (deadlineHit || remaining() <= 0) return await atDeadline();
      if (current.status === "input_required" && opts?.onInputRequired) {
        const pending = (current.inputs ?? []).filter((inp) => inp.status === "pending");
        if (pending.length === 0) {
          current = await readRun();
          continue;
        }
        const nextUnasked = pending.find((inp) => !askedIds.has(inp.id));
        if (nextUnasked) {
          askedIds.add(nextUnasked.id);
          const elicited = await opts.onInputRequired(nextUnasked, {
            sendProgress: progress.send,
            pushReply: (message, trustedResponder) => inbox.push({ kind: "reply", input: nextUnasked, message, trustedResponder }),
          });
          if (!elicited) return { kind: "input_required", run: current, inputs: pending };
        }
      }

      const item = await inbox.next();
      // Abort and the deadline win over whatever else is queued.
      if (item.kind === "aborted" || extra.signal.aborted) return { kind: "aborted", run: current };
      if (item.kind === "deadline" || deadlineHit || remaining() <= 0) return await atDeadline();
      if (item.kind === "poll") {
        pollQueued = false;
        current = await readRun();
      } else if (item.kind === "reply") {
        const settled = await settleElicitationReply(stub, item.input, item.message, item.trustedResponder);
        current = await readRun();
        if (!settled) {
          const stillPending = (current.inputs ?? []).filter((inp) => inp.status === "pending");
          if (stillPending.length > 0) return { kind: "input_required", run: current, inputs: stillPending };
        }
      } else if (item.kind === "event" && item.runId === targetRunId) {
        if (TERMINAL_EVENT_TYPES.has(item.event.type) || item.event.type === "input_resolved") {
          current = await readRun();
        } else {
          progress.event(item.event);
        }
      }
    }
  } finally {
    if (pollTimer !== undefined) clearInterval(pollTimer);
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    extra.signal.removeEventListener("abort", onAbort);
    progress.stop();
    closeQuietly(socket);
  }
}

function closeQuietly(socket: WebSocket | null): void {
  try {
    socket?.close(1000, "done");
  } catch {
    // Ignore close errors
  }
}

/** One event poll, bounded so a capped wait still answers on time; on timeout the cursor stays where it was. */
async function readRunEventsWithin(stub: RpcStub<AgentDO>, runId: string, cursor: number | undefined): ReturnType<typeof readRunEvents> {
  try {
    return await withTimeout(readRunEvents(stub, runId, cursor), DEADLINE_READ_GRACE_MS, "poll run: getEvents");
  } catch (err) {
    if (!(err instanceof DeadlineError)) throw err;
    return cursor === undefined ? {} : { cursor, newEvents: [], moreEvents: true };
  }
}

/**
 * Waits up to `waitMs` (already capped by run-poll.ts resolveWaitMs) for the run, then summarizes it with its task
 * handle and event cursor. Given `cursor`, also returns the run's compact events newer than it. A run still going
 * at the deadline (or when not waiting) gets where-to-poll-next fields; that is a normal result, never an error.
 * `shape.extend` adds a tool's own fields from the settled run, and `shape.wrap` nests the reply in the tool's result;
 * both happen inside the one 40 KB bound (run-poll.ts boundRunReply), so what the tool returns fits it.
 */
export async function followAndSummarizeRun(
  stub: RpcStub<AgentDO>, agent: { id: string; key: string }, run: RunRecord, waitMs: number, extra: McpExtra,
  cursor?: number,
  shape: { extend?: (run: RunRecord) => Record<string, unknown>; wrap?: (reply: Record<string, unknown>) => unknown } = {},
): Promise<Record<string, unknown>> {
  let current = run;
  if (waitMs > 0) {
    const outcome = await followAgentRun(stub, run, extra, { deadlineMs: waitMs });
    if (outcome.kind === "aborted") {
      return {
        agentId: agent.id, agentKey: agent.key, runId: run.id, status: "cancelled_wait",
        note: "The MCP call was cancelled; the agent's run continues in the background.",
      };
    }
    current = outcome.run;
  } else if (run.batchedInto) {
    // A steered message folded into another run: its events and result are that run's.
    current = await stub.getRun(run.batchedInto);
  }
  const events = await readRunEventsWithin(stub, current.id, cursor);
  if (isRunInFlight(current.status) && events.newEvents?.some((e) => TERMINAL_EVENT_TYPES.has(e.type))) {
    // Settled between the run read and the event read: report the settled run, not "running".
    current = await withTimeout(() => stub.getRun(current.id), DEADLINE_READ_GRACE_MS, "poll run: getRun").catch((err: unknown) => {
      if (err instanceof DeadlineError) return current;
      throw err;
    });
  }
  // Bounded in one place (run-poll.ts boundRunReply): task id, status and cursor first, the reply at most 40 KB.
  return boundRunReply({
    ...summarizeRun(agent, current),
    taskId: runTaskId(agent.key, current.id),
    ...pickDefined(events),
    ...(isRunInFlight(current.status) ? stillRunningFields(agent.key, current.id, waitMs) : {}),
    ...shape.extend?.(current),
  }, MAX_RUN_REPLY_BYTES, shape.wrap);
}

/** Opens the agent event socket within `ms`, else follows by polling (a socket that opens late is closed). */
async function openAgentEventSocketWithin(stub: RpcStub<AgentDO>, inbox: AsyncInbox<FollowItem>, ms: number): Promise<WebSocket | null> {
  const opening = openAgentEventSocket(stub, inbox);
  try {
    return await withTimeout(opening, ms, "follow run: open event socket");
  } catch (err) {
    if (!(err instanceof DeadlineError)) throw err;
    void opening.then(closeQuietly, () => {});
    return null;
  }
}

function summarizeRun(agent: { id: string; key: string }, run: RunRecord): Record<string, unknown> {
  const pendingInputs = (run.inputs ?? []).filter((i) => i.status === "pending");
  return pickDefined({
    agentId: agent.id,
    agentKey: agent.key,
    runId: run.id,
    status: run.status,
    text: run.text || undefined,
    output: run.output ?? undefined,
    usage: run.usage,
    toolCalls: run.toolCalls?.length ? run.toolCalls : undefined,
    ...(run.filesChanged?.length ? boundFilesChanged(run.filesChanged) : {}),
    inputs: pendingInputs.length ? pendingInputs : undefined,
    error: run.error ?? undefined,
  });
}

function flattenHistoryMessage(msg: {
  seq: number; runId: string | null; role: string;
  content: StoredMessage["content"] | Record<string, unknown>; createdAt: number;
}): Record<string, unknown> {
  const content = msg.content as StoredMessage["content"];
  const text = content.text;
  return pickDefined({
    seq: msg.seq,
    runId: msg.runId,
    role: msg.role,
    tool: content.toolName || undefined,
    text: (text && msg.role === "tool" && text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text) || undefined,
    toolCalls: content.toolCalls?.length
      ? content.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, args: tc.args }))
      : undefined,
    isError: content.isError || undefined,
    createdAt: msg.createdAt,
  });
}

function buildElicitationParams(input: PendingInputView, can: { form: boolean; url: boolean }): Record<string, unknown> | undefined {
  const prompt = input.prompt ?? {};
  const mcpElicit = prompt.elicitation as
    | { mode?: string; message?: string; url?: string; requestedSchema?: Record<string, unknown> }
    | undefined;
  const emptySchema = { type: "object", properties: {} };

  if (mcpElicit?.mode === "url") {
    const message = String(prompt.question ?? mcpElicit.message ?? "Open this page to continue");
    if (can.url && typeof mcpElicit.url === "string") return { mode: "url", message, url: mcpElicit.url, elicitationId: input.id };
    if (can.form && typeof mcpElicit.url === "string") {
      return { message: `${message}\n\nOpen ${mcpElicit.url}, then accept once it is done.`, requestedSchema: emptySchema };
    }
    return undefined;
  }
  if (!can.form) return undefined;
  if (mcpElicit?.mode === "form") {
    return { message: String(prompt.question ?? mcpElicit.message ?? "Input required"), requestedSchema: mcpElicit.requestedSchema ?? emptySchema };
  }
  if (input.kind === "approval") {
    const message = String(prompt.message ?? `Approve execution of tool '${String(prompt.tool ?? "tool")}'?`);
    return { message: `${message}\n\n${clip(JSON.stringify(prompt.args ?? {}), 2_000)}`, requestedSchema: emptySchema };
  }

  const question = String(prompt.question ?? "Input requested");
  const options = Array.isArray(prompt.options) ? prompt.options.filter((o): o is string => typeof o === "string" && o.length > 0) : [];
  const answerField = options.length
    ? { type: "string", title: "Answer", description: `${question} (${options.join(", ")})`, enum: options }
    : { type: "string", title: "Answer", description: question };
  return { message: question, requestedSchema: { type: "object", properties: { answer: answerField }, required: ["answer"] } };
}

async function settleElicitationReply(
  stub: RpcStub<AgentDO>,
  input: PendingInputView,
  reply: Record<string, any>,
  trustedResponder: boolean,
): Promise<boolean> {
  const action = reply?.result?.action;
  if (reply?.error || (action !== "accept" && action !== "decline")) return false;
  const content = (reply.result?.content ?? {}) as Record<string, unknown>;
  const mcpElicit = input.prompt?.elicitation as { mode?: string } | undefined;
  const body =
    action === "decline"
      ? { approved: false, wait: false }
      : input.kind === "approval"
        ? { approved: true, wait: false }
        : mcpElicit?.mode === "form"
          ? { approved: true, answer: content, wait: false }
          : { approved: true, answer: "answer" in content ? content.answer : content, wait: false };
  try {
    await stub.respondToInput(input.id, body, trustedResponder);
  } catch (err) {
    if (extractApiError(err)?.status !== 409) throw err;
  }
  return true;
}

function formatInputRequiredResult(
  publicOrigin: string, agentId: string, run: RunRecord, requestId: string, inputs: PendingInputView[],
): CallToolResult {
  const lines = inputs.map((input) => {
    const prompt = input.prompt ?? {};
    const mcpElicit = prompt.elicitation as { mode?: string; url?: string } | undefined;
    if (input.kind === "approval") {
      return `- approval ${input.id}: ${String(prompt.message ?? `Approve execution of tool '${String(prompt.tool ?? "tool")}'?`)} ${clip(JSON.stringify(prompt.args ?? {}), 1_000)}`;
    }
    if (mcpElicit?.mode === "url" && mcpElicit.url) {
      return `- url ${input.id}: ${String(prompt.question ?? "Action required")} Open ${mcpElicit.url}, then confirm.`;
    }
    const options = Array.isArray(prompt.options) ? prompt.options.map(String) : [];
    return `- question ${input.id}: ${String(prompt.question ?? "Input requested")}${options.length ? ` (${options.join(", ")})` : ""}`;
  });
  const agentUrl = `${publicOrigin}/v2/agents/${encodeURIComponent(agentId)}`;
  return toolTextResult(
    [
      "The agent is waiting for human input before continuing:",
      ...lines,
      `Answer with POST ${agentUrl}/inputs/<inputId> ({"approved": true|false, "answer": ...}) or the ` +
        `answer_input tool on /v2/mcp. Once answered, call message again with the same text and ` +
        `requestId "${requestId}" to get the resumed reply.`,
    ].join("\n"),
    false,
    { status: "input_required", runId: run.id, requestId, inputs },
  );
}

// ============================================================================
// 1. Hosted Tenant MCP Server (`/v2/mcp` and `/mcp`)
// ============================================================================

export async function serveHostedTenantMcp(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const authed = await authenticateMcpRequest(request, env, ctx);
  if (!authed.ok) {
    recordMcpRefusal(env, ctx, request, "tenant", authed.response);
    return authed.response;
  }
  const shouldStream = authed.messages.some((m) => m?.method === "tools/call" && m?.params?._meta?.progressToken !== undefined);
  const response = await handleStatelessTransport(request, createTenantMcpServer(env, ctx, authed), authed.body, shouldStream, {});
  recordMcpAnswer(env, ctx, request, response, {
    tenantId: authed.auth.tenantId, surface: "tenant", credential: authed.credential, clientKind: authed.clientKind,
    messages: authed.messages,
  });
  return response;
}

function buildAgentInitFields(
  input: AgentUpsertInput,
  fallback: AgentUpsertInput | null | undefined,
  opts: { created: boolean; inputLanguage: unknown },
) {
  const pick = <K extends keyof AgentUpsertInput>(k: K): AgentUpsertInput[K] => (input[k] !== undefined ? input[k] : fallback?.[k]);
  const queue = pick("queue");
  const dreaming = pick("dreaming");
  const compactThresholdTokens = pick("compactThresholdTokens");
  const compactOnIdle = pick("compactOnIdle");
  const skills = pick("skills");
  return pickDefined({
    keyScope: input.keyScope !== undefined ? input.keyScope?.trim() || null : fallback?.keyScope,
    instructions: pick("instructions"),
    language: resolveUpsertLanguage({ inputLanguage: opts.inputLanguage, definitionLanguage: fallback?.language, created: opts.created }),
    tools: pick("tools"),
    mcpServers: pick("mcpServers"),
    builtins: pick("builtins"),
    skills: skills !== undefined ? normalizeSkillSelectors(skills) : undefined,
    queue: queue ? { mode: queue.mode ?? "each", windowMs: queue.windowMs ?? 0 } : undefined,
    dreaming: dreaming ? { enabled: dreaming.enabled ?? false, idleSeconds: dreaming.idleSeconds ?? 3600 } : undefined,
    spendLimitUsd: pick("spendLimitUsd"),
    idleTtlSeconds: pick("idleTtlSeconds"),
    compactThresholdTokens: compactThresholdTokens !== undefined ? Math.floor(compactThresholdTokens) : undefined,
    compactOnIdle: compactOnIdle !== undefined ? normalizeCompactOnIdleConfig(compactOnIdle) : undefined,
    history: pick("history"),
  });
}

export function createTenantMcpServer(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  session: Pick<AuthenticatedMcpRequest, "publicOrigin" | "auth" | "runCreds">,
): McpServer {
  const { publicOrigin, auth, runCreds } = session;
  const tenantId = auth.tenantId;
  const tenantStub = getTenantStub(env, tenantId);
  const cfs = new CamelFsClient(env, tenantId);
  const skillStore = getSkillStore(env);

  const server = new McpServer(
    { name: "camelrun", title: "CamelRun", version: MCP_SERVER_VERSION },
    { instructions: withBaseUrl(`${HOSTED_MCP_INSTRUCTIONS}\n${CODING_MCP_INSTRUCTIONS}\n${SWARM_MCP_INSTRUCTIONS}\n${WORKFLOW_MCP_INSTRUCTIONS}\n${EVALS_MCP_INSTRUCTIONS}`, publicOrigin) },
  );

  const readAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const addAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const destructiveAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
  type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
  type AgentCtx = { entry: NonNullable<Awaited<ReturnType<typeof tenantStub.resolveAgent>>>; stub: RpcStub<AgentDO> };

  const resolveModelChoice = async (rawModel?: string) => {
    const followsDefault = requestsDefaultModel(rawModel);
    const model = followsDefault ? (await tenantStub.getMe()).defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID : rawModel!.trim();
    return { followsDefault, model };
  };

  const resolveDefinitionSlug = ({ idOrSlug, slug, definition }: { idOrSlug?: string; slug?: string; definition?: string }) => {
    const target = (idOrSlug ?? slug ?? definition)?.trim();
    if (!target) throw new ApiError(400, "invalid_request", "Provide `idOrSlug` (definition slug)");
    return target;
  };

  async function withAgent<T>(idOrKey: string, fn: (agentCtx: AgentCtx) => Promise<T>): Promise<T> {
    const entry = await tenantStub.resolveAgent(idOrKey);
    if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${idOrKey}' not found`);
    return fn({ entry, stub: getAgentStub(env, entry.id) });
  }

  const withRepo = async <T>(repoId: string, fn: (repo: RepoRecord) => Promise<T>): Promise<T> => fn(await tenantStub.getRepo(repoId));

  async function paginateTenantList<K extends string>(
    limit: number | undefined,
    cursor: string | undefined,
    itemKey: K,
    fetchPage: (
      pageLimit: number,
      offsetCursor: string | undefined,
    ) => Promise<{ nextCursor?: string; total?: number } & Record<K, unknown[]>>,
  ) {
    const pageLimit = Math.min(200, Math.max(1, Math.floor(limit ?? 50)));
    const offset = parseMcpCursor(cursor);
    const page = await fetchPage(pageLimit, offset > 0 ? String(offset) : undefined);
    const rawItems = page[itemKey];
    return pickDefined({
      [itemKey]: Array.isArray(rawItems) ? rawItems.slice(0, pageLimit) : [],
      nextCursor: typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined,
      total: typeof page.total === "number" ? page.total : undefined,
    });
  }

  const listAgentsPaginated = (opts: {
    limit?: number;
    cursor?: string;
    prefix?: string;
    definitionId?: string;
  }) =>
    paginateTenantList(opts.limit, opts.cursor, "agents", (limit, cursor) =>
      tenantStub.listAgents({
        limit,
        cursor,
        prefix: opts.prefix?.trim() || undefined,
        definitionId: opts.definitionId?.trim() || undefined,
      }),
    );

  /** get_run and task_status: one run, optionally long-polled and resumed from an event cursor. */
  async function pollRun(
    { entry, stub }: AgentCtx,
    lookup: { id: string; byIdempotencyKey: boolean },
    waitMs: number, cursor: number | undefined, extra: McpExtra,
  ) {
    const run = await stub.getRun(lookup.id, lookup.byIdempotencyKey);
    return followAndSummarizeRun(stub, entry, run, waitMs, extra, cursor);
  }

  function register<S extends z.ZodRawShape>(
    name: string, title: string, description: string, inputSchema: S, annotations: ToolAnn,
    handler: (args: z.infer<z.ZodObject<S>>, extra: McpExtra) => Promise<unknown>,
    options: { scope: string | readonly string[]; disallowOAuth?: boolean; skipCap?: boolean },
  ) {
    server.registerTool(
      name,
      { title, description, inputSchema, annotations: { title, ...annotations } },
      (async (args: z.infer<z.ZodObject<S>>, extra: McpExtra) => {
        try {
          // OAuth grants only issue "agents" or "mcp" (consent: manage agents and MCP tools);
          // non-billing Hosted MCP tools accept those scopes for OAuth sessions while tenant
          // API keys retain strict per-tool scope checks and disallowOAuth blocks get_billing.
          assertTenantScope(auth, auth.kind === "oauth" ? ["agents", "mcp"] : options.scope, options.disallowOAuth ? { disallowOAuth: true } : undefined);
          const result = await handler(args, extra);
          return toolTextResult(options.skipCap ? JSON.stringify(result) : cappedResultText(result));
        } catch (err) {
          return toolTextResult(errorText(err), true);
        }
      }) as any,
    );
  }

  function registerAgent<S extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    inputSchema: S,
    annotations: ToolAnn,
    handler: (args: z.infer<z.ZodObject<S>>, agentCtx: AgentCtx, extra: McpExtra) => Promise<unknown>,
    scope: string | readonly string[],
  ) {
    register(
      name,
      title,
      description,
      { agent: agentParam, ...inputSchema },
      annotations,
      ((args: { agent: string } & Record<string, unknown>, extra: McpExtra) => {
        const { agent, ...rest } = args;
        return withAgent(agent, (agentCtx) => handler(rest as z.infer<z.ZodObject<S>>, agentCtx, extra));
      }) as (args: unknown, extra: McpExtra) => Promise<unknown>,
      { scope },
    );
  }

  // ---- Account & Billing ----

  register("whoami", "Show account",
    "Show the authenticated CamelRun v2 account (tenant), balance, tier, default model, active concurrency, and how many agents it has (with a next_step while it has none).",
    {}, readAnn, async () => {
      const [me, page] = await Promise.all([tenantStub.getMe(), tenantStub.listAgents({ limit: 1 })]);
      const agentCount = page.total;
      return {
        ...me,
        defaultModel: me.defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
        url: publicOrigin,
        agentCount,
        ...(agentCount === 0 ? { next_step: FIRST_AGENT_NEXT_STEP } : {}),
      };
    }, { scope: ["tenant:read", "mcp", "agent:read"] });

  // OAuth grants consent to "manage agents and MCP tools", not billing: an OAuth session does not list get_billing
  // (it could only answer 403). whoami still shows its balance and starter credit; the console shows the ledger.
  if (auth.kind !== "oauth") register("get_billing", "Get billing summary",
    "Get a compact billing summary (credit balance, starter/infra credit, monthly cap, month spend, tier, rate limit, default model, active agent concurrency). Pass detail: true for 30-day daily usage rows and ledger entries, or limit/cursor to page ledger entries.",
    {
      detail: z.boolean().optional().describe("Include 30-day daily usage rows and ledger entries (default false: compact summary only)"),
      limit: z.number().int().min(1).max(MAX_BILLING_LIMIT).optional().describe("Ledger entries per page, 1-200 (omits daily usage unless detail: true)"),
      cursor: z.string().min(1).optional().describe("nextCursor from the previous call, for the next page"),
    }, readAnn, ({ detail, limit, cursor }) => readBillingView(env, tenantId, { detail: detail === true, limit, cursor }),
    { scope: "billing:read", disallowOAuth: true, skipCap: true });

  register("list_models", "List models",
    `List LLM models available to this account, ${MODELS_PAGE_DEFAULT} per page by default, with the account's defaultModel and the total that match. Each model is compact (id, provider, modelId, reasoning, contextWindow, cost in USD per million input/output tokens, available); pass detail: true for maxTokens, input types, cache and tiered prices. The same model can be listed under several providers (e.g. azure/, openai/, openrouter/openai/): filter with provider or query. You rarely need this: omit model in upsert_agent or fan_out to use the account default (fan_out with a definition uses the definition's model; delegate_task defaults to its preset's model). Note: on platform keys, starter credit on new accounts covers only starterCreditModel from whoami (with the account's own provider key it covers agent time and VM for any model).`,
    {
      available: z.boolean().optional()
        .describe("Only models available to this account (default true); false adds the rest, each with its unavailableReason"),
      provider: z.string().min(1).optional().describe("Filter by provider, e.g. azure, openai, gemini, openrouter"),
      query: z.string().min(1).optional().describe("Case-insensitive text the model id must contain, e.g. 'luna' or 'gpt-6'"),
      reasoning: z.boolean().optional().describe("Only models with (true) or without (false) reasoning support"),
      limit: z.number().int().min(1).max(MODELS_PAGE_MAX).optional().describe(`Models per page, 1-${MODELS_PAGE_MAX} (default ${MODELS_PAGE_DEFAULT})`),
      cursor: z.string().min(1).optional().describe("nextCursor from the previous call, for the next page"),
      detail: z.boolean().optional().describe("Full model objects instead of the compact view (default false)"),
      keyScope: z.string().min(1).optional().describe("Optional BYOK key scope"),
    }, readAnn, ({ available, keyScope, ...page }) =>
      listV2ModelsPage(env, tenantId, { ...page, availableOnly: available !== false, keyScope: keyScope ?? null }),
    { scope: ["models:read", "agent:read", "mcp"], skipCap: true });

  register("read_docs", "Read CamelRun docs",
    "Read concise CamelRun v2 API and Hosted MCP documentation. Omit topic for the documentation index.",
    {
      topic: z.string().optional().describe("Topic name: overview, mcp, agents, workflows, schedules, camelfs, skills, evals, auth (default: index)"),
      path: z.string().optional().describe("Alias for topic (v1 compatibility, e.g. 'llms.txt' or 'guides/definitions.md')"),
    }, readAnn, async ({ topic, path }) => {
      const raw = (topic ?? path ?? "index").trim().toLowerCase();
      const resolved = DOC_ALIASES[raw.replace(/^\/+/, "").replace(/^docs\//, "").replace(/\.md$/, "")];
      return withBaseUrl(
        resolved && CAMELRUN_DOCS[resolved] ? CAMELRUN_DOCS[resolved]! : `Unknown doc topic '${raw}'.\n\n${CAMELRUN_DOCS.index}`,
        publicOrigin,
      );
    }, { scope: ["mcp", "agent:read", "docs:read"] });

  // ---- Definitions ----

  register("list_definitions", "List definitions",
    "List reusable agent definitions configured in this account (credentials redacted).",
    {}, readAnn, async () => ({ definitions: (await tenantStub.listDefinitions()).map(redactDefinition) }),
    { scope: "definitions:read" });

  register("get_definition", "Get definition",
    "Get a reusable agent definition by slug (credentials redacted).",
    definitionLookupSchema, readAnn, async (args) => {
      const target = resolveDefinitionSlug(args);
      const def = await tenantStub.getDefinition(target);
      if (!def) throw new ApiError(404, "not_found", `Definition '${target}' not found`);
      return redactDefinition(def);
    }, { scope: "definitions:read" });

  register("upsert_definition", "Upsert definition",
    'Create or update a reusable agent definition by slug. Header values read back as "***"; sending "***" back keeps the saved value (same server or tool name and host).',
    { slug: z.string().min(1).max(80).describe("Definition slug identifier"), ...agentConfigFieldsSchema },
    { ...addAnn, idempotentHint: true }, async ({ slug, ...config }) => {
      const cleaned = pickDefined(config) as AgentUpsertInput;
      if (cleaned.skills !== undefined) cleaned.skills = normalizeSkillSelectors(cleaned.skills);
      const target = slug.trim();
      return redactDefinition(await tenantStub.upsertDefinition(target, await restoreDefinitionForWrite(tenantStub, target, cleaned)));
    }, { scope: "definitions:write" });

  register("delete_definition", "Delete definition",
    "Delete a reusable agent definition by slug. Existing agents keep running with their current config.",
    definitionLookupSchema, destructiveAnn, async (args) => {
      const target = resolveDefinitionSlug(args);
      if (!(await tenantStub.deleteDefinition(target))) throw new ApiError(404, "not_found", `Definition '${target}' not found`);
      return { deleted: true, slug: target };
    }, { scope: "definitions:write" });

  // ---- Skills ----

  register("list_skills", "List tenant skills",
    "List reusable tenant-scoped markdown skills, optionally filtered by slug prefix or tag.",
    {
      prefix: z.string().optional().describe("Optional slug prefix filter (e.g. 'team/')"),
      tag: z.string().optional().describe("Optional tag filter"),
    }, readAnn, async ({ prefix, tag }) => ({
      skills: await skillStore.listSkills(tenantId, { prefix: prefix?.trim() || undefined, tag: tag?.trim() || undefined }),
    }), { scope: "skills:read" });

  register("get_skill", "Get tenant skill",
    "Get a tenant skill by slug including its markdown body and reference files.",
    { slug: z.string().min(1).max(128).describe("Skill slug (e.g. 'team/deploy-guide')") },
    readAnn, async ({ slug }) => {
      const skill = await skillStore.getSkill(tenantId, slug.trim());
      if (!skill) throw new ApiError(404, "skill_not_found", `Skill '${slug}' not found`);
      return skill;
    }, { scope: "skills:read" });

  register("upsert_skill", "Upsert tenant skill",
    "Create or update a tenant-scoped markdown skill by slug.",
    {
      slug: z.string().min(1).max(128).describe("Skill slug (lowercase segments separated by '/', '-', '_')"),
      markdown: z.string().min(1).describe("Skill markdown content (optional YAML frontmatter)"),
      name: z.string().optional().describe("Optional display name"),
      description: z.string().optional().describe("Optional short description"),
      tags: z.array(z.string()).optional().describe("Optional discovery tags"),
      files: z.record(z.string(), z.string()).optional().describe("Optional relative reference files map"),
    }, { ...addAnn, idempotentHint: true }, ({ slug, markdown, name, description, tags, files }) =>
      skillStore.upsertSkill(tenantId, slug.trim(), { markdown, ...pickDefined({ name, description, tags, files }) }),
    { scope: "skills:write" });

  register("delete_skill", "Delete tenant skill", "Delete a tenant skill by slug.",
    { slug: z.string().min(1).max(128).describe("Skill slug to delete") },
    destructiveAnn, async ({ slug }) => {
      const clean = slug.trim();
      return { ok: true, slug: clean, deleted: (await skillStore.deleteSkill(tenantId, clean)).deleted };
    }, { scope: "skills:write" });

  // ---- Agents & Messaging ----

  register("definition_agents", "List a definition's agents",
    "List agents associated with a given definition slug (paginated).",
    {
      definitionId: definitionIdParam.optional().describe("Definition slug to filter agents by"),
      definition: definitionIdParam.optional().describe("Alias for definitionId (v1 compatibility)"),
      ...paginationSchema,
    }, readAnn, async ({ definitionId, definition, limit, cursor }) => {
      const target = (definitionId ?? definition)?.trim();
      if (!target) throw new ApiError(400, "invalid_request", "Provide `definitionId` (definition slug)");
      return { definitionId: target, ...(await listAgentsPaginated({ definitionId: target, limit, cursor })) };
    }, { scope: "agent:read" });

  register("list_agents", "List agents",
    "List durable keyed agents in this account with optional pagination and prefix/definition filtering.",
    {
      ...paginationSchema,
      prefix: z.string().optional().describe("Filter agents whose key starts with this prefix, ignoring case, or whose id does"),
      definitionId: z.string().optional().describe("Filter agents by definition slug"),
    }, readAnn, listAgentsPaginated, { scope: "agent:read" });

  registerAgent("get_agent", "Get agent",
    "Get an agent's configuration, active run, last run, and pending inputs (credentials redacted).",
    {}, readAnn, async (_args, { stub }) => {
      const { followsDefault, ...state } = await stub.getState();
      return redactAgentConfigFields({ ...state, model: followsDefault ? "camelrun/default" : state.model });
    }, "agent:read");

  const prepareOAuthAgentUpsert = async (
    trimmedKey: string,
    input: AgentUpsertInput,
    candidateAgentId: string,
    mintedTokenHash: string,
    candidateSealedToken: string,
  ) => {
    let defCfg: AgentUpsertInput | null = null;
    if (input.definition) {
      const def = await tenantStub.getDefinition(input.definition);
      if (!def) throw new ApiError(404, "definition_not_found", `Definition '${input.definition}' not found`);
      defCfg = def.config;
      // A connected app never wields the account's native credentials (as it cannot manage them).
      if (attachesCredential(normalizeCredentialAttachments(defCfg.credentials, "definition.credentials"))) {
        throw new ApiError(403, "forbidden", `Definition '${input.definition}' attaches credentials: OAuth sessions cannot create agents from it (use an API key)`);
      }
    }
    const existing = await tenantStub.resolveAgent(trimmedKey);
    const agentId = existing?.id ?? candidateAgentId;
    const { followsDefault, model } = await resolveModelChoice(input.model ?? defCfg?.model ?? existing?.model);
    const repoId = input.repoId !== undefined ? input.repoId : (defCfg?.repoId ?? existing?.repoId ?? null);
    const branch = input.branch ?? defCfg?.branch ?? existing?.branch ?? "refs/heads/main";
    const lineage = repoId ? (await tenantStub.getRepo(repoId)).lineage : null;
    await tenantStub.upsertAgentIndex({
      id: agentId,
      key: trimmedKey,
      tokenHash: existing?.tokenHash ?? mintedTokenHash,
      sealedToken: existing?.sealedToken ?? candidateSealedToken,
      model: followsDefault ? "camelrun/default" : model,
      keyScope: input.keyScope !== undefined ? input.keyScope : defCfg?.keyScope,
      repoId,
      branch,
      definitionSlug: input.definition ?? existing?.definition ?? null,
    });
    return {
      agentId,
      tenantId,
      model,
      followsDefault,
      defaultModel: followsDefault ? model : undefined,
      repoId,
      lineage,
      branch,
      created: !existing,
      definitionConfig: defCfg,
    };
  };

  register("upsert_agent", "Create or update agent",
    "Create a durable keyed agent or update an existing agent with the same key (keeping its history).",
    {
      key: z.string().min(1).max(80).describe("Durable key for the agent"),
      definition: z.string().optional().describe("Definition slug to inherit configuration from"),
      ...agentConfigFieldsSchema,
      ...codingAgentFieldsSchema,
    }, { ...addAnn, idempotentHint: true }, async (args) => upsertAgent(args), { scope: "agent:admin" });

  register("start_agent", "Start an agent",
    `The quickest first step: create (or reuse) the agent with this key and send it a first message, in one call. Omit model for the account default (covered by a new account's starter credit). Returns the agent and its run: the reply text when it settles. Waits at most waitSeconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}); a run still going then returns status running with taskId and cursor: poll with task_status or get_run until it settles.`,
    {
      key: z.string().min(1).max(80).describe("Durable key for the agent, e.g. 'my-first-agent'"),
      message: z.string().min(1).describe("The first message / prompt for the agent"),
      instructions: z.string().optional().describe("Optional system prompt / instructions"),
      model: agentConfigFieldsSchema.model,
      wait: z.boolean().optional().describe(`Wait for the reply (default true, at most ${MAX_WAIT_SECONDS} s)`),
      waitSeconds: waitSecondsSchema.optional(),
      ...codingAgentFieldsSchema,
    }, { ...addAnn, openWorldHint: true }, async ({ key, message, instructions, model, wait, waitSeconds, githubRepos, sandbox, network }, extra) => {
      // Creating needs agent:admin (checked by register) and the first message agent:run; OAuth sessions hold both.
      if (auth.kind !== "oauth") assertTenantScope(auth, "agent:run");
      const agent = await upsertAgent({ key, ...pickDefined({ instructions, model, githubRepos, sandbox, network }) });
      const run = await startPreparedRun(env, ctx, runCreds, agent.id, { prompt: message, wait: false });
      const waitMs = resolveWaitMs({ wait, waitSeconds }, DEFAULT_WAIT_SECONDS);
      const wrap = (r: Record<string, unknown>) => ({ agent, run: r });
      return wrap(await followAndSummarizeRun(getAgentStub(env, agent.id), { id: agent.id, key: agent.key }, run, waitMs, extra, undefined, { wrap }));
    }, { scope: "agent:admin" });

  async function upsertAgent({ key, ...rest }: { key: string } & Record<string, unknown>) {
    const trimmedKey = key.trim();
    if (!trimmedKey) throw new ApiError(400, "invalid_request", "Agent key cannot be empty");
    const input = pickDefined(rest) as AgentUpsertInput;
    if (input.skills !== undefined) input.skills = normalizeSkillSelectors(input.skills);
    const normalizedInputLanguage = input.language !== undefined ? languageInput(input.language) : undefined;
    if (normalizedInputLanguage !== undefined) input.language = normalizedInputLanguage;
    // Coding fields (hosted-mcp-coding.ts): validated and their credentials resolved before anything is claimed.
    const coding: McpCodingFields = await prepareMcpCodingFields(env, tenantStub, auth, publicOrigin, input);

    const candidateAgentId = randomId("agt", 8);
    const minted = await mintAgentToken(tenantId, candidateAgentId);
    const candidateSealedToken = await sealSecret(minted.token, vaultKeys(env));

    const prep = runCreds.kind === "oauth"
      ? await prepareOAuthAgentUpsert(trimmedKey, input, candidateAgentId, minted.tokenHash, candidateSealedToken)
      : await tenantStub.authorizeAndPrepareAgent({
          credKind: "tenant",
          tokenHash: runCreds.tokenHash,
          key: trimmedKey,
          input,
          defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
          candidateAgentId,
          candidateTokenHash: minted.tokenHash,
          candidateSealedToken,
        });

    const defCfg = prep.definitionConfig;
    const agentStub = getAgentStub(env, prep.agentId);
    // A TenantDO on code from before the githubRepos credential check did not check the caller's credential scope.
    if (coding.credentialRefs && runCreds.kind !== "oauth" && !("githubCredentialScopeChecked" in prep && prep.githubCredentialScopeChecked === true)) {
      throw credentialsUnconfirmed("The account's object");
    }
    await assertMcpCodingFieldsSupported(agentStub, coding);
    const policy = resolveAgentPolicy(env, defCfg, input);
    // A definition's native credentials, resolved as `PUT /v2/agents/:key` does (credentials/native.ts); also when
    // `network` or `sandbox` changes, so the agent's own and its definition's credentials are checked against them
    // again (hosts reachable, no variable sandbox.env also sets).
    let bindings: EgressSecretBinding[] | undefined;
    if (defCfg || input.network !== undefined || input.sandbox !== undefined) {
      const state = prep.created ? null : await agentStub.getState().catch((err: unknown) => {
        if (extractApiError(err)?.code === "agent_not_initialized") return null;
        throw err;
      });
      let definitionCredentials = defCfg?.credentials;
      if (!defCfg && state?.definition) definitionCredentials = (await tenantStub.getDefinition(state.definition))?.config.credentials;
      bindings = await definitionAgentBindings({ env, tenantId: prep.tenantId, tenant: tenantStub }, definitionCredentials, state, policy);
    }
    let initResult: Awaited<ReturnType<typeof agentStub.initAgent>>;
    try {
      initResult = await agentStub.initAgent({
      id: prep.agentId, tenantId: prep.tenantId, key: trimmedKey,
      initialModel: prep.model, followsDefault: prep.followsDefault,
      repoId: prep.repoId, lineage: prep.lineage, branch: prep.branch,
      ...pickDefined({
        model: input.model !== undefined || defCfg?.model !== undefined ? prep.model : undefined,
        defaultModel: prep.defaultModel,
        definition: input.definition,
      }),
      // The definition's policy fields, as `PUT /v2/agents/:key` resolves them (lib/agent-policy.ts).
      ...policy,
      ...buildAgentInitFields(input, defCfg, { created: prep.created, inputLanguage: normalizedInputLanguage }),
      ...(bindings !== undefined ? { egressSecrets: bindings.length ? bindings : null } : {}),
      ...(coding.githubRepos !== undefined ? { githubRepos: coding.githubRepos } : {}),
      });
    } catch (err) {
      if (bindings !== undefined && isPreNativeBindingRejection(err)) throw credentialsUnconfirmed();
      throw err;
    }
    if (bindings !== undefined) assertCredentialsConfirmed(initResult.config, bindings, undefined);
    // A sandbox environment that builds starts (or retries) its build now, as `PUT /v2/agents/:key` does.
    const buildSpec = sandboxBuildSpec(initResult.config.sandbox);
    if (buildSpec) await ensureSandboxEnvironment(env, initResult.config.tenantId, buildSpec, initResult.config.network, { retry: input.sandbox !== undefined });

    return {
      id: prep.agentId, key: trimmedKey, repoId: prep.repoId, branch: prep.branch,
      model: initResult.config.model, language: initResult.config.language ?? null, created: prep.created,
    };
  }

  registerAgent("configure_agent", "Configure agent",
    "Patch an existing agent's configuration (model, instructions, spendLimitUsd, compactThresholdTokens, skills, builtins, repoId, branch, etc.) while keeping its history.",
    {
      ...agentConfigFieldsSchema,
      model: z.string().min(1).optional().describe("Model ID from list_models"),
      branch: z.string().min(1).optional().describe("CamelFS branch ref"),
    }, { ...addAnn, idempotentHint: true }, async (patch, { entry, stub }) => {
      if (Object.values(patch).every((v) => v === undefined)) {
        throw new ApiError(400, "invalid_request", "Provide at least one configuration field to update");
      }
      let nextRepoId: string | null | undefined;
      let nextLineage: string | null | undefined;
      let nextBranch = patch.branch?.trim() || undefined;
      if (patch.repoId !== undefined) {
        if (patch.repoId === null || patch.repoId === "") {
          nextRepoId = null;
          nextLineage = null;
        } else {
          const repo = await tenantStub.getRepo(patch.repoId.trim());
          nextRepoId = repo.repoId;
          nextLineage = repo.lineage;
          if (!nextBranch) nextBranch = repo.defaultRef;
        }
      }
      const modelPatch = patch.model !== undefined ? await resolveModelChoice(patch.model) : undefined;
      const initResult = await stub.initAgent({
        id: entry.id, tenantId, key: entry.key,
        ...pickDefined({
          model: modelPatch?.model,
          followsDefault: modelPatch?.followsDefault,
          repoId: nextRepoId,
          lineage: nextRepoId !== undefined ? (nextLineage ?? null) : undefined,
          branch: nextBranch,
        }),
        ...buildAgentInitFields(patch, undefined, { created: false, inputLanguage: patch.language }),
      });
      if (nextRepoId !== undefined || nextBranch !== undefined) {
        await tenantStub.updateAgentRepo(entry.id, initResult.config.repoId, initResult.config.branch);
      }
      return redactAgentConfigFields(initResult.config as unknown as Record<string, unknown>);
    }, "agent:admin");

  registerAgent("fork_agent", "Fork agent",
    "Fork an existing agent into a new agent with a copy of its configuration, conversation history (optionally up to atSeq), and optionally its CamelFS repository.",
    {
      newKey: z.string().min(1).max(80).optional().describe("Durable key for the forked agent"),
      key: z.string().min(1).max(80).optional().describe("Alias for newKey (v1 compatibility)"),
      name: z.string().min(1).max(80).optional().describe("Optional fallback key name if newKey/key is omitted"),
      atSeq: z.number().int().min(0).optional().describe("Copy messages up to this sequence number (default latest)"),
      forkRepo: z.boolean().optional().describe("Also fork the attached CamelFS repository (default true)"),
    }, addAnn, async ({ newKey, key, name, atSeq, forkRepo }, { stub }) => {
      const { agentToken: _redactedToken, ...safeFork } = await stub.forkAgent(
        pickDefined({ key: (newKey ?? key ?? name)?.trim() || undefined, atSeq, forkRepo }),
      );
      return safeFork;
    }, "agent:admin");

  registerAgent("delete_agent", "Delete agent",
    'Permanently delete an agent, stopping any active run and purging its history. Confirm before deleting. The deletion finishes in the background: the result\'s status is "deleting" until then, and statusUrl reports it.',
    {
      keepRepo: z.boolean().optional().describe("Keep the repository provisioned for this agent instead of deleting it (default false)"),
    }, destructiveAnn, async ({ keepRepo }, { entry }) => ({
      ...(await startAgentDeletion(env, { tenantId, agentId: entry.id, keepRepo })),
      id: entry.id, key: entry.key,
    }), "agent:admin");

  registerAgent("send_message", "Send message to agent",
    `Send a prompt to an agent and wait for its turn to settle (streaming progress when requested). Returns reply text, structured output, usage, filesChanged, and pending inputs if status is input_required. Waits at most waitSeconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}); a turn still going then returns status running with taskId and cursor (not an error): keep polling task_status or get_run with that cursor until it settles. For long work pass wait: false and poll.`,
    {
      message: z.string().min(1).describe("Message / prompt to send to the agent"),
      requestId: z.string().min(1).max(120).optional()
        .describe("Optional idempotency key; retrying with the same requestId returns the same run"),
      whileRunning: z.enum(["queue", "steer"]).optional()
        .describe("Queue behind or steer an active run (default queue)"),
      wait: z.boolean().optional().describe(`Wait for the turn to settle (default true, at most ${MAX_WAIT_SECONDS} s)`),
      waitSeconds: waitSecondsSchema.optional(),
      maxSteps: z.number().int().min(1).optional(),
      spendLimitUsd: z.number().min(0).optional(),
      outputSchema: z.record(z.string(), z.unknown()).optional(),
    }, { ...addAnn, openWorldHint: true },
    async ({ message, requestId, whileRunning, wait, waitSeconds, maxSteps, spendLimitUsd, outputSchema }, { entry, stub }, extra) => {
      const run = await startPreparedRun(env, ctx, runCreds, entry.id, {
        prompt: message, idempotencyKey: requestId, whileRunning, wait: false, maxSteps, spendLimitUsd, outputSchema,
      });
      return followAndSummarizeRun(stub, entry, run, resolveWaitMs({ wait, waitSeconds }, DEFAULT_WAIT_SECONDS), extra);
    }, "agent:run");

  registerAgent("get_run", "Get agent run",
    `Fetch a run's status, reply text, structured output, usage, pending inputs, or error. To follow a run in progress (after send_message with wait: false, or a status running result), long-poll: pass waitSeconds (max ${MAX_WAIT_SECONDS}) and the cursor from the last result; each call returns newEvents since the cursor (type, seq, tool name or short text) and the next cursor, and returns status running at the deadline. Repeat until status is completed, failed, cancelled or input_required. The reply is at most 40 KB (taskId, status and cursor first; filesChanged at most 50 paths, caches left out; a shortened field is named in truncated).`,
    {
      runId: z.string().min(1).optional().describe("Run ID (run_...)"),
      requestId: z.string().min(1).optional().describe("Idempotency key / requestId (alternative to runId)"),
      byIdempotencyKey: z.boolean().optional()
        .describe("Look up runId as an idempotency key (default false unless requestId is used)"),
      wait: z.boolean().optional().describe(`Wait for the run to settle if still running (default false; true waits up to ${DEFAULT_WAIT_SECONDS} s)`),
      waitSeconds: waitSecondsSchema.optional(),
      cursor: eventCursorSchema.optional(),
    }, readAnn, async ({ runId, requestId, byIdempotencyKey, wait, waitSeconds, cursor }, agentCtx, extra) => {
      const lookupId = (runId ?? requestId)?.trim();
      if (!lookupId) throw new ApiError(400, "invalid_request", "Provide `runId` or `requestId`");
      return pollRun(agentCtx, { id: lookupId, byIdempotencyKey: Boolean(byIdempotencyKey || (!runId && requestId)) },
        resolveWaitMs({ wait, waitSeconds }, 0), cursor, extra);
    }, "agent:read");

  register("task_status", "Task status",
    `Status of a task by its taskId: run:<agentKey>:<runId> (send_message, start_agent, get_run, delegate_task), swarm:<id> (fan_out) or workflow:<agentKey>:<id> (run_workflow). Long-polls up to waitSeconds (default ${TASK_STATUS_DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}). A run returns status, the reply when settled, newEvents since cursor and the next cursor. A swarm returns state, progress { done, total, completed, failed, costUsd }, newItems (index, status, short summary, cost) settled since cursor and the next cursor. Status running is normal: call again with the returned cursor until the task is completed, failed, cancelled, input_required, stopped or idle. A reply is at most 40 KB, taskId, status and cursor first; a shortened field is named in truncated.`,
    {
      taskId: z.string().min(1).max(300).describe("Task handle: run:<agentKey>:<runId>, swarm:<id> or workflow:<agentKey>:<id>"),
      waitSeconds: waitSecondsSchema.optional(),
      cursor: eventCursorSchema.optional(),
    }, readAnn, async ({ taskId, waitSeconds, cursor }, extra) => {
      const handle = parseTaskId(taskId);
      switch (handle.kind) {
        case "run":
          return withAgent(handle.agentKey, (agentCtx) => pollRun(agentCtx, { id: handle.runId, byIdempotencyKey: false },
            resolveWaitMs({ waitSeconds }, TASK_STATUS_DEFAULT_WAIT_SECONDS), cursor, extra));
        case "swarm":
          return followSwarmTask(env, tenantId, handle.swarmId,
            resolveWaitMs({ waitSeconds }, TASK_STATUS_DEFAULT_WAIT_SECONDS), cursor, extra);
        case "workflow":
          return followWorkflowTask(env, tenantStub, handle, resolveWaitMs({ waitSeconds }, TASK_STATUS_DEFAULT_WAIT_SECONDS), cursor, extra);
      }
    }, { scope: "agent:read" });

  // ---- Coding handoff (hosted-mcp-coding.ts) ----
  registerCodingTools({ env, ctx, auth, runCreds, tenantStub, publicOrigin, register: register as never, upsertAgent, followRun: followAndSummarizeRun as never });

  // ---- Workflows (hosted-mcp-workflows.ts) ----
  registerWorkflowTools({ env, auth, tenantStub, publicOrigin, register: register as never, upsertAgent });

  // ---- Account & metadata (hosted-mcp-account.ts) ----
  registerAccountTools({ env, auth, tenantStub, publicOrigin, register: register as never });

  // ---- Swarms and task control (hosted-mcp-swarm.ts) ----
  registerSwarmTools({
    env, auth, tenantStub, register: register as never,
    pollRunTask: (handle, waitMs, cursor, extra) =>
      withAgent(handle.agentKey, (agentCtx) => pollRun(agentCtx, { id: handle.runId, byIdempotencyKey: false }, waitMs, cursor, extra as McpExtra)),
  });

  // ---- Evals and A/B tests (hosted-mcp-evals.ts) ----
  registerEvalTools({ env, auth, register: register as never });

  // ---- CamelFS repos, swarm list/delete, and agent maintenance (hosted-mcp-repos.ts) ----
  registerReposSwarmsAgentTools({ env, auth, tenantStub, cfs, register: register as never });

  registerAgent("get_history", "Get agent history",
    "Read an agent's conversation messages (role, text, tool calls, tool results).",
    {
      limit: z.number().int().min(1).max(500).optional().describe("Maximum messages to return (default 50)"),
      after: z.number().int().min(0).optional().describe("Return messages after this sequence number"),
      before: z.union([z.literal("latest"), z.number().int().min(1)]).optional()
        .describe("Return messages before this sequence number, or 'latest' for the most recent page (cannot be combined with after)"),
    }, readAnn, async ({ limit, after, before }, { entry, stub }) => {
      if (before !== undefined && after !== undefined) {
        throw new ApiError(400, "invalid_request", "Use either after or before, where before is a positive sequence or latest");
      }
      const resolvedBefore = before === "latest" ? Number.MAX_SAFE_INTEGER : before;
      const page = await stub.getHistory({
        after: after ?? 0,
        limit: limit ?? 50,
        ...(resolvedBefore !== undefined ? { before: resolvedBefore } : {}),
      });
      return pickDefined({
        agentId: entry.id, agentKey: entry.key, nextAfter: page.nextAfter, nextBefore: page.nextBefore,
        compaction: page.compaction || undefined, messages: page.messages.map(flattenHistoryMessage),
      });
    }, "agent:read");

  registerAgent("list_inputs", "List pending inputs",
    "List pending approvals and human questions waiting for an answer on an agent (both paused runs and parked background workflows via workflowWaits[]).",
    {}, readAnn, async (_args, { entry, stub }) => {
      const [runs, workflowWaits] = await Promise.all([
        stub.getRunsWithPendingInputs(),
        stub.getWorkflowWaits({ status: "waiting" }).catch((err) => {
          if (isMissingRpcMethod(err, "getWorkflowWaits")) return [];
          throw err;
        }),
      ]);
      const inputs = runs.flatMap((r) => (r.inputs ?? []).filter((inp) => inp.status === "pending").map((inp) => ({ ...inp, runId: r.id })));
      return { agentId: entry.id, agentKey: entry.key, inputs, workflowWaits, runs: runs.map((r) => summarizeRun(entry, r)) };
    }, "agent:read");

  registerAgent("answer_input", "Answer pending input",
    `Answer a pending approval, human question, or parked background workflow wait on an agent and resume its paused run or workflow. Supports both v2 (inputId/waitId, approved, answer, actor, message) and v1/alias (id, value) parameters. Waits for the resumed run/workflow at most waitSeconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}); a run still going returns status running with taskId and cursor.`,
    {
      inputId: z.string().min(1).optional().describe("Pending input or workflow wait ID (inp_...)"),
      waitId: z.string().min(1).optional().describe("Alias for inputId (parked workflow wait ID)"),
      id: z.string().min(1).optional().describe("Alias for inputId"),
      approved: z.boolean().optional()
        .describe("Approve (true) or decline (false). Required for approval inputs; defaults to true for questions."),
      answer: z.unknown().optional().describe("Answer value for question or form inputs"),
      value: z.unknown().optional()
        .describe("Alias for approved/answer (v1 compatibility: boolean approves/declines, 'decline' declines, else sets answer)"),
      message: z.string().max(4000).optional()
        .describe("Reason for a decline (with approved: false); the agent's model sees it with the denial"),
      actor: z.string().min(1).max(200).optional()
        .describe("Responder actor identity (tenant API key only), required when the run or workflow wait was started with an actor"),
      wait: z.boolean().optional().describe(`Wait for the resumed run or workflow to settle (default true, at most ${MAX_WAIT_SECONDS} s)`),
      waitSeconds: waitSecondsSchema.optional(),
    }, { ...destructiveAnn, openWorldHint: true },
    async ({ inputId, waitId, id, approved, answer, value, message, actor, wait, waitSeconds }, { entry, stub }, extra) => {
      if (actor !== undefined && auth.kind !== "tenant") {
        throw new ApiError(403, "forbidden", "A tenant credential is required to set the input actor");
      }
      const resolvedInputId = (inputId ?? waitId ?? id)?.trim();
      if (!resolvedInputId) throw new ApiError(400, "invalid_request", "Provide `inputId` (or `waitId` / `id`)");
      let resolvedApproved = approved;
      let resolvedAnswer = answer;
      if (resolvedApproved === undefined && resolvedAnswer === undefined && value !== undefined) {
        if (typeof value === "boolean") resolvedApproved = value;
        else if (value === "decline") resolvedApproved = false;
        else resolvedAnswer = value;
      }
      const followMs = resolveWaitMs({ wait, waitSeconds }, DEFAULT_WAIT_SECONDS);
      const answerPayload = pickDefined({ approved: resolvedApproved, answer: resolvedAnswer, wait: false, message, actor });
      const trustedResponder = actor !== undefined ? auth.kind === "tenant" : true;
      // Answer without waiting in the agent, then follow the resumed run or workflow here under the same 45 s cap as send_message.
      try {
        const run = await stub.respondToInput(resolvedInputId, answerPayload, trustedResponder);
        return followAndSummarizeRun(stub, entry, run, followMs, extra);
      } catch (err) {
        if (extractApiError(err)?.code !== "input_not_found") throw err;
        let waitRes: Awaited<ReturnType<typeof stub.respondToWorkflowWait>>;
        try {
          waitRes = await stub.respondToWorkflowWait(resolvedInputId, answerPayload, trustedResponder);
        } catch (waitErr) {
          if (isMissingRpcMethod(waitErr, "respondToWorkflowWait")) {
            throw err;
          }
          if (extractApiError(waitErr)?.code === "workflow_wait_not_found") throw err;
          throw waitErr;
        }
        let workflow = waitRes.workflow;
        if (followMs > 0 && workflow.status === "running") {
          workflow = await stub.waitWorkflow(waitRes.workflowId, Math.min(followMs, MAX_WAIT_SECONDS * 1000)).catch(() => workflow);
        }
        return {
          agentId: entry.id,
          agentKey: entry.key,
          ...waitRes,
          workflow,
          ...(workflow.status === "parked"
            ? { hint: "The workflow parked on another wait; call list_inputs and answer_input with the next waitId." }
            : {}),
        };
      }
    }, "agent:input");

  registerAgent("abort_agent", "Abort agent run",
    "Abort an agent's running turn (and optionally its queued runs). History is kept.",
    {
      keepQueued: z.boolean().optional().describe("Keep queued runs instead of cancelling them"),
      supersedeInputs: z.boolean().optional().describe("Also supersede pending human inputs waiting on this agent"),
    },
    destructiveAnn, async ({ keepQueued, supersedeInputs }, { entry, stub }) => ({
      agentId: entry.id, agentKey: entry.key, ...(await stub.abortRuns(pickDefined({ keepQueued, supersedeInputs }))),
    }), "agent:run");

  // ---- Schedules ----

  registerAgent("list_schedules", "List agent schedules",
    "List cron, interval, and one-shot schedules configured on an agent.",
    {}, readAnn, async (_args, { entry, stub }) => ({
      agentId: entry.id, agentKey: entry.key, schedules: (await stub.listSchedules()).schedules,
    }), "agent:read");

  registerAgent("add_schedule", "Add agent schedule",
    "Create or upsert a scheduled wake-up on an agent using cron (5-field, UTC by default or in timeZone), intervalSeconds, or one-shot runAt.",
    {
      id: z.string().min(1).max(80).optional().describe("Optional schedule ID to upsert"),
      name: z.string().min(1).max(80).optional().describe("Alias for id"),
      prompt: z.string().min(1).optional().describe("Prompt / message to send when the schedule fires"),
      text: z.string().min(1).optional().describe("Alias for prompt (v1 compatibility)"),
      cron: z.string().min(1).optional().describe("5-field cron expression, e.g. '0 9 * * 1-5' (UTC unless timeZone is set)"),
      cronExpr: z.string().min(1).optional().describe("Alias for cron"),
      intervalSeconds: z.number().int().min(1).optional().describe("Repeat interval in seconds"),
      everySeconds: z.number().int().min(1).optional().describe("Alias for intervalSeconds"),
      runAt: z.union([z.string(), z.number()]).optional().describe("One-shot ISO-8601 timestamp or Unix ms"),
      timeZone: z.string().optional().describe("IANA timezone for cron, e.g. America/Chicago (default UTC)"),
      timezone: z.string().optional().describe("Alias for timeZone"),
      enabled: z.boolean().optional().describe("Whether the schedule is enabled (default true)"),
    }, { ...addAnn, openWorldHint: true },
    async ({ id, name, prompt, text, cron, cronExpr, intervalSeconds, everySeconds, runAt, timeZone, timezone, enabled }, { entry, stub }) => {
      const effectivePrompt = (prompt ?? text)?.trim();
      if (!effectivePrompt) throw new ApiError(400, "invalid_request", "`prompt` (or `text`) is required");
      return {
        agentId: entry.id,
        agentKey: entry.key,
        ...(await stub.createSchedule({
          prompt: effectivePrompt,
          ...pickDefined({
            id: (id ?? name)?.trim(),
            intervalSeconds: intervalSeconds ?? everySeconds,
            cron: (cron ?? cronExpr)?.trim(),
            runAt,
            timeZone: timeZone ?? timezone,
            enabled,
          }),
        })),
      };
    }, "agent:admin");

  registerAgent("delete_schedule", "Delete agent schedule",
    "Delete a schedule from an agent by scheduleId.",
    { scheduleId: z.string().min(1).describe("Schedule ID (sch_... or custom id)") },
    destructiveAnn, async ({ scheduleId }, { entry, stub }) => {
      const cleanId = scheduleId.trim();
      await stub.deleteSchedule(cleanId);
      return { agentId: entry.id, agentKey: entry.key, scheduleId: cleanId, deleted: true };
    }, "agent:admin");

  // ---- CamelFS Repositories ----

  register("list_repos", "List repositories",
    "List the account's versioned CamelFS repositories with pagination and optional prefix filtering.",
    { ...paginationSchema, prefix: z.string().optional().describe("Filter repositories whose repoId or name starts with this prefix") },
    readAnn, ({ limit, cursor, prefix }) =>
      paginateTenantList(limit, cursor, "repos", (pageLimit, offsetCursor) =>
        tenantStub.listRepos({ limit: pageLimit, cursor: offsetCursor, prefix: prefix?.trim() || undefined }),
      ),
    { scope: "repo:read" });

  register("list_files", "List repository files", "List files and directories in a CamelFS repository.",
    {
      ...repoRefSchema,
      path: z.string().optional().describe("Optional directory path prefix"),
      recursive: z.boolean().optional().describe("List recursively (default true)"),
      glob: z.string().optional().describe("Optional glob filter"),
    }, readAnn, ({ repoId, path, at, recursive, glob }) =>
      withRepo(repoId, (repo) => cfs.ls(repo.lineage, { at: at || repo.defaultRef, path: path || "", recursive: recursive !== false, glob })),
    { scope: "repo:read" });

  register("read_file", "Read repository file", "Read a file from a CamelFS repository.",
    { ...repoRefSchema, path: z.string().min(1).describe("File path within the repository"), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).optional() },
    readAnn, ({ repoId, path, at, offset, limit }) =>
      withRepo(repoId, (repo) => cfs.read(repo.lineage, { at: at || repo.defaultRef, path, offset, limit })),
    { scope: "repo:read" });

  register("write_file", "Write repository file", "Write or update a file in a CamelFS repository, creating a new commit.",
    {
      repoId: repoIdParam,
      path: z.string().min(1).describe("File path within the repository"),
      content: z.string().optional().describe("UTF-8 text file content"),
      base64: z.string().optional().describe("Base64-encoded binary content (alternative to content)"),
      ref: z.string().optional().describe("Target branch ref (default repo defaultRef)"),
      message: z.string().optional().describe("Commit message"),
      expectedCommit: z.string().optional().describe("Optional optimistic concurrency commit hash"),
    }, addAnn, ({ repoId, path, content, base64, ref, message, expectedCommit }) => {
      if (content === undefined && base64 === undefined) throw new ApiError(400, "invalid_request", "Provide either `content` or `base64`");
      return withRepo(repoId, async (repo) => {
        const out = await cfs.write(repo.lineage, {
          ref: ref || repo.defaultRef, expectedCommit, author: `tenant:${tenantId}`, message: message || `mcp write ${path}`, puts: [{ path, content, base64 }], eventSource: "mcp",
        });
        await tenantStub.updateRepoCommit(repo.repoId, out.commit);
        return out;
      });
    }, { scope: "repo:write" });

  register("grep_files", "Search repository files", "Search for a pattern across files in a CamelFS repository.",
    {
      ...repoRefSchema,
      pattern: z.string().min(1).describe("Search pattern"),
      pathPrefix: z.string().optional().describe("Optional path prefix to restrict search"),
      maxMatches: z.number().int().min(1).max(500).optional(),
    }, readAnn, ({ repoId, pattern, pathPrefix, at, maxMatches }) =>
      withRepo(repoId, (repo) => cfs.grep(repo.lineage, { at: at || repo.defaultRef, pattern, pathPrefix, maxMatches })),
    { scope: "repo:read" });

  // ---- Memory stores, history stores, and dreams (hosted-mcp-memory.ts) ----
  registerMemoryTools({ env, auth, tenantStub, register: register as never });

  return server;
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
  const authed = await authenticateMcpRequest(request, env, ctx, idOrKey);
  if (!authed.ok) {
    recordMcpRefusal(env, ctx, request, "agent", authed.response);
    return authed.response;
  }
  const { publicOrigin, auth, runCreds, agentId, trustedResponder, body, messages } = authed;
  const stub = getAgentStub(env, agentId);

  // Handle client JSON-RPC responses to server-initiated elicitation requests (`id: "input:<inputId>"`).
  const elicitationReplies = messages.filter(
    (m) => typeof m?.id === "string" && m.id.startsWith(ELICIT_PREFIX) && m.method === undefined,
  );
  if (elicitationReplies.length > 0) {
    if (!hasScope(auth, "agent:input")) {
      return mcpJsonResponse({ error: { code: "forbidden", message: "Missing required scope: agent:input" } }, 403);
    }
    for (const reply of elicitationReplies) {
      const pending = waitingElicitations.get(reply.id);
      if (pending?.agentId === agentId) {
        if (pending.requireTrusted && !trustedResponder) {
          return mcpJsonResponse({ error: { code: "forbidden", message: "A tenant credential must respond to signed tool inputs" } }, 403);
        }
        pending.reply(reply, trustedResponder);
        continue;
      }
      const inputId = (reply.id as string).slice(ELICIT_PREFIX.length);
      const runsWithInputs = await stub.getRunsWithPendingInputs().catch(() => [] as RunRecord[]);
      const matchingInput = runsWithInputs.flatMap((r) => r.inputs ?? []).find((inp) => inp.id === inputId && inp.status === "pending");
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

  const initialize = messages.find((m) => m?.method === "initialize");
  const elicitationCap = initialize?.params?.capabilities?.elicitation as { form?: unknown; url?: unknown } | undefined;
  const sessionId = initialize
    ? `${crypto.randomUUID().replaceAll("-", "")}.${elicitationCap && (elicitationCap.form || !elicitationCap.url) ? "f" : ""}${elicitationCap?.url ? "u" : ""}`
    : request.headers.get("mcp-session-id");
  const capFlags = sessionId?.split(".")[1] ?? "";
  const can = { form: capFlags.includes("f"), url: capFlags.includes("u") };

  const agentEntry = await getTenantStub(env, runCreds.tenantId).resolveAgent(agentId).catch(() => null);
  const agentName = agentEntry?.key || idOrKey;

  const server = new McpServer({
    name: "camelrun-agent",
    title: agentName ? `CamelRun agent (${agentName})` : "CamelRun agent",
    version: MCP_SERVER_VERSION,
  });

  server.registerTool(
    "message",
    {
      title: agentName ? `Message ${agentName}` : "Message the agent",
      description: [
        `Send a message to the agent "${agentName}" and get its reply.`,
        "It keeps one conversation with everyone who messages it, so it remembers what was said before. A reply can take minutes.",
      ].join("\n\n"),
      inputSchema: {
        text: z.string().min(1).describe("Your message"),
        requestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional()
          .describe("Sending again with the same requestId is the same message: it is not sent twice, and the call returns its reply"),
      },
      annotations: {
        title: agentName ? `Message ${agentName}` : "Message the agent",
        readOnlyHint: false, destructiveHint: false, openWorldHint: true,
      },
    },
    (async ({ text, requestId }: { text: string; requestId?: string }, extra: McpExtra): Promise<CallToolResult> => {
      if (extra.signal.aborted) return toolTextResult("The call was cancelled before the message was sent", true);
      const effectiveRequestId = requestId ?? (sessionId
        ? `mcp_${(await sha256Hex(`${sessionId}:${String(extra.requestId)}`)).slice(0, 40)}`
        : `mcp_${crypto.randomUUID().replaceAll("-", "")}`);
      const askedIds: string[] = [];
      let started = false;
      try {
        const run = await startPreparedRun(env, ctx, runCreds, agentId, { prompt: text, idempotencyKey: effectiveRequestId, wait: false });
        started = true;
        const outcome = await followAgentRun(stub, run, extra, {
          onInputRequired: async (input, { sendProgress, pushReply }) => {
            const params = buildElicitationParams(input, can);
            if (!params) return false;
            const elicitId = `${ELICIT_PREFIX}${input.id}`;
            askedIds.push(elicitId);
            waitingElicitations.set(elicitId, { agentId, requireTrusted: Boolean(input.prompt?.elicitation), reply: pushReply });
            sendProgress(`Asking you: ${String(input.prompt?.question ?? input.prompt?.message ?? "Waiting for your input")}`);
            await server.server.transport!.send(
              { jsonrpc: "2.0", id: elicitId, method: "elicitation/create", params } as any,
              { relatedRequestId: extra.requestId },
            );
            return true;
          },
        });
        if (outcome.kind === "aborted") return toolTextResult("The call was cancelled; the agent's turn goes on", true);
        if (outcome.kind === "input_required") {
          return formatInputRequiredResult(publicOrigin, agentId, outcome.run, effectiveRequestId, outcome.inputs);
        }
        const settled = outcome.run;
        if (settled.status === "completed") {
          const replyText = settled.text ||
            (settled.output !== undefined && settled.output !== null ? JSON.stringify(settled.output) : "(The agent ended its turn without a reply.)");
          return toolTextResult(
            replyText,
            false,
            pickDefined({ status: "completed", runId: settled.id, requestId: effectiveRequestId, usage: settled.usage, output: settled.output ?? undefined }),
          );
        }
        const msg = settled.error?.message ?? (settled.status === "cancelled" ? "The run was cancelled" : "The run failed");
        return toolTextResult(
          msg,
          true,
          pickDefined({ status: settled.status, runId: settled.id, requestId: effectiveRequestId, error: settled.error ?? undefined }),
        );
      } catch (err) {
        const apiErr = extractApiError(err);
        if (!started && apiErr?.status === 429) return toolTextResult(`The agent is busy: ${apiErr.message}. Try again shortly.`, true);
        return toolTextResult(errorText(err), true);
      } finally {
        for (const id of askedIds) waitingElicitations.delete(id);
      }
    }) as any,
  );

  const response = await handleStatelessTransport(
    request,
    server,
    body,
    messages.some((m) => m?.method === "tools/call"),
    initialize && sessionId ? { "Mcp-Session-Id": sessionId } : {},
  );
  recordMcpAnswer(env, ctx, request, response, {
    tenantId: auth.tenantId, surface: "agent", credential: authed.credential, clientKind: authed.clientKind, messages,
  });
  return response;
}
