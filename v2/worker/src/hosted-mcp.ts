import { requestTraceParent, withTraceparent } from "./lib/traceparent.ts";
import { approvalPerson, normalizeApprovalSummary } from "./lib/approval.ts";
import { parseOffsetCursor as parseMcpCursor } from "./lib/mcp-repos-bound.ts";
import { apiError } from "./lib/error-codes.ts";
import { OBSERVABILITY_MCP_DOC, OBSERVABILITY_MCP_INSTRUCTIONS, registerObservabilityTools } from "./hosted-mcp-observability.ts";
import { ADMISSION_MCP_DOC, ADMISSION_MCP_INSTRUCTIONS, registerAdmissionTools } from "./hosted-mcp-admission.ts";
import { tenantKeyAuth } from "./lib/scopes.ts";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ErrorCode, LATEST_PROTOCOL_VERSION, McpError, SUPPORTED_PROTOCOL_VERSIONS, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { pickDefined } from "./lib/pick-defined.ts";
import { getAgentStub } from "./agent/shared.ts";
import { readAgentView } from "./agent/view.ts";
import {
  agentUpsertFields,
  configureAgentFields,
  configureMcpAgent,
  definitionUpsertFields,
  listAgentsOrderField,
  listMcpAgentsPage,
  startAgentFields,
  upsertMcpAgent,
  upsertMcpDefinition,
} from "./hosted-mcp-agent-config.ts";
import { createV3McpServer } from "./v3-mcp.ts";
import { followSwarmTask, registerSwarmTools, SWARM_MCP_INSTRUCTIONS } from "./hosted-mcp-swarm.ts";
import { registerAccountTools } from "./hosted-mcp-account.ts";
import { registerIntegrationTools } from "./hosted-mcp-integrations.ts";
import { DECIDE_DOC } from "./decision-docs.ts";
import { saveAgentSchedule } from "./workflow-routes.ts";
import { workflowTaskId } from "./lib/workflow-notify.ts";
import { mcpWorkflowDeps, MCP_BUDGET_POLICY, followWorkflowTask, registerWorkflowTools, WORKFLOW_MCP_INSTRUCTIONS, RUN_WORKFLOW_DOC } from "./hosted-mcp-workflows.ts";
import { boundReplayPointsReply, fitPrefix, prettyBytes, EVALS_MCP_DOC, EVALS_MCP_INSTRUCTIONS, registerEvalTools } from "./hosted-mcp-evals.ts";
import { startReplay } from "./evals/routes.ts";
import { EVAL_MAX_TRIALS } from "./evals/types.ts";
import { registerMemoryTools } from "./hosted-mcp-memory.ts";
import { registerReposSwarmsAgentTools } from "./hosted-mcp-repos.ts";
import { normalizeRunLimitsConfig } from "./lib/run-limits.ts";
import { registerMediaTools, runLimitFields } from "./hosted-mcp-media.ts";
import { registerAdminTools } from "./hosted-mcp-admin.ts";
import { collectSensitiveStrings, isSensitiveMcpTool, scrubSecretsFromText, SENSITIVE_MCP_META_KEY } from "./lib/sensitive-mcp.ts";
import { errorGuidance } from "./lib/mcp-errors.ts";
import { CODING_MCP_INSTRUCTIONS, registerCodingTools } from "./hosted-mcp-coding.ts";
import type { AgentDO } from "./agent-do.ts";
import { startAgentDeletion } from "./agent-deletion.ts";
import { startPreparedRun, type RunCredentials } from "./agent-run-start.ts";
import { assertTenantScope, hasScope, parseRequestCredentials } from "./auth.ts";
import { MAX_BILLING_LIMIT, readBillingView } from "./billing-activity.ts";
import { CamelFsClient } from "./camelfs.ts";
import { mcpCredentialOf, recordMcpAnswer, type McpCredential } from "./funnel-analytics.ts";
import { sha256Hex } from "./crypto.ts";
import { redactDefinition } from "./lib/redact.ts";
import { boundFilesChanged } from "./lib/files-changed.ts";
import { hasInteractiveWait, isInteractiveWorkflowWait } from "./lib/codemode-park-policy.ts";
import { teamName } from "./team-service.ts";
import { DeadlineError, mapWithConcurrency, readStreamBounded, StreamTooLargeError, withTimeout } from "./lib/reliable.ts";
import { listV2ModelsPage, MODELS_PAGE_DEFAULT, MODELS_PAGE_MAX } from "./models.ts";
import { requestsDefaultModel } from "./starter-credit.ts";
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
import { getSkillStore } from "./skills.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { readMeView } from "./tenant/me-view.ts";
import type { RepoRecord } from "./tenant/shared.ts";
import { asUpdatingError } from "./lib/api-error-response.ts";
import {
  ApiError,
  extractApiError,
  type AuthContext,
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
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, traceparent",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version, Retry-After",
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

const agentParam = z.string().min(1).describe("Agent key or id (agt_...)");
const definitionIdParam = z.string().min(1).describe("Definition slug");
const repoIdParam = z.string().min(1).describe("CamelFS repository ID");

const paginationSchema = {
  limit: z.number().int().min(1).max(200).optional().describe("Page size (default 50)"),
  cursor: z.string().optional().describe("Previous nextCursor"),
};

const definitionLookupSchema = {
  idOrSlug: definitionIdParam.optional().describe("Definition slug"),
  slug: definitionIdParam.optional().describe("Alias for idOrSlug"),
  definition: definitionIdParam.optional().describe("Alias for idOrSlug"),
};

const repoRefSchema = {
  repoId: repoIdParam,
  at: z.string().optional().describe("Ref or commit (default repo defaultRef)"),
};

/** Hosted MCP docs; `{{BASE_URL}}` is the deployment's public origin (`withBaseUrl`). */
const CAMELRUN_DOCS = {
  admission: ADMISSION_MCP_DOC,
  index: `# CamelRun v2 Documentation Index

Available topics (call read_docs with topic, or read MCP resource camelrun://docs/<topic>):
- overview: Quickstart, starter credit ($1 for azure/gpt-6-luna), endpoints, and core concepts
- mcp: Hosted Tenant MCP (/mcp, /v2/mcp) and Per-Agent MCP (/v2/agents/:idOrKey/mcp)
- agents: Durable keyed agents, definitions, forking, runs, history, inputs, Clairic extraction in codemode
- schedules: Cron, interval, and one-shot agent schedules
- camelfs: Versioned CamelFS repositories and file tools
- skills: Tenant-scoped reusable markdown skills
- observability: Tenant runs, usage and latency
- admission: Limits and queue waits
- evals: User-defined eval sets, offline comparisons and live experiments
- auth: API keys, agent tokens, and RFC 9728 discovery metadata
- decisions: Classify inputs in codemode, workflows or utilities_run
- workflows: run_workflow, list_workflows

Full docs: https://run.camelai.com/llms.txt · https://run.camelai.com/SKILL.md · https://camelai.com/docs/camelrun/overview`,

  overview: `# CamelRun v2 Overview

Base URL: {{BASE_URL}}
- Tenant Hosted MCP: POST /mcp or POST /v2/mcp (Bearer cr_live_...)
- Per-Agent MCP: POST /v2/agents/:idOrKey/mcp (Bearer cr_live_... or agt_tok_...)
- REST API: /v2/agents, /v2/definitions, /v2/skills, /v2/repos, /v2/models, /v2/billing

New accounts include $1 free starter credit covering azure/gpt-6-luna on platform keys (other models need added balance or BYOK; on BYOK starter/infra credit covers agent time and VM for any model).
Agents are durable and keyed: the same key always refers to the same agent and its conversation history until deleted.
Most tools accept either an agent's key or its ID (agt_...).

## Quickstart & Starter Credit
- Check your account defaults and balances with \`whoami\` (\`defaultModel\`, \`starterCreditUsd\`, \`starterCreditModel\`, \`agentCount\`).
- New signups receive $1 in starter credit (plus $5 in infrastructure credit for BYOK runs). On platform keys, starter credit covers \`azure/gpt-6-luna\` (the default model) with no payment upfront; with your own provider key for any provider, starter credit covers agent time and VM for any model.
- Create and message your first agent in one call: \`start_agent({ key: "my-first-agent", message: "..." })\` (omit \`model\` to use the account default), or call \`upsert_agent({ key })\` followed by \`send_message({ agent: key, message })\`.`,

  mcp: `# CamelRun v2 Hosted MCP

## Endpoints
- Tenant MCP: POST {{BASE_URL}}/mcp (and /v2/mcp)
  Accepts a tenant API key or a tenant OAuth grant.
  Exposes account, billing, models, definitions, skills, agents, runs, inputs, schedules, and CamelFS tools.
  Use create_definition({ slug, instructions }) for a new text template. It never overwrites a definition.
  For Telegram, open the returned telegramSetupUrl, select that definition in the signed-in Channels console,
  and enter the BotFather token there only. The tool does not create a channel or send an external message.
- Per-Agent MCP: POST {{BASE_URL}}/v2/agents/:idOrKey/mcp
  Accepts a tenant key, an OAuth grant for this agent or tenant, or the agent's scoped token (agt_tok_...).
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
  as node_modules and the pnpm store left out, filesChangedCount counts all sandbox writes including .git); a shortened field is named in truncated
  with where to read the rest.
- To audit a run, add include: "responses" to either call. Pass nextResponseOffset as responseOffset for more.
- For long work: send_message({ ..., wait: false }), then poll task_status with the returned taskId and cursor.
- taskId format: run:<agentKey>:<runId>, swarm:<id> or workflow:<agentKey>:<id>. Progress notifications (_meta.progressToken) keep working while a call waits.

## Parallel work (fan_out) and task control
- fan_out({ prompt: "... {{item}} ...", items, repo?, branch?, collect?, collectTo?, budgetUsd?, concurrency?, preset?|definition?, model?, outputSchema?,
  notify?: { webhook }, requestId? }) runs one worker per item (at most 250; concurrency 10 and a $5 budget by
  default) and returns taskId swarm:<id>.
- Pass repo ("repo_*", GitHub "owner/name", or { id?, github?, ref?, credential? }; requires repo:read) to mount each
  worker's own shallow fork at /workspace (no .git or credentials; edits return as branch, diffStat and bounded diff).
  These forks reject collect. With a shared definition repoId and repo:write, collect copies paths/globs to the
  default branch under collectTo or collected/<child>. task_result and task_item report collected paths.
  Push local folders first with \`camelrun repo push\`.
- Presets: camelrun/shell (default: bash and files in its Linux sandbox plus web tools, for items that run commands; the
  VM boots only on a command), camelrun/research (web only, cheapest for lookups), camelrun/plain (no tools).
- task_status({ taskId: "swarm:...", cursor }) returns progress and newItems settled since cursor (each item once);
  task_result({ taskId, cursor?, limit? }) pages the table; task_item({ taskId, index, includeDiff?, diffMaxBytes? })
  reads one item and its bounded diff (capped at 40 KB, with filesChanged capped at 50 non-cache paths).
- get_billing requires a tenant key with billing:read. Pass detail: true for daily usage and ledger entries, or limit/cursor for ledger entries.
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
  Created/updated by durable key with full PUT /v2/agents/:key config parity and ifNoneMatch: '*'. Use configure_agent to patch config (or expectedModel/expectedSpendLimitUsd CAS) without losing history.
- Runs & Human Inputs (send_message, get_run, task_status, get_history, list_inputs, answer_input, abort_agent):
  Waits (send_message, start_agent, answer_input, get_run, task_status) are capped at 45 s; a run still going returns
  status "running" with taskId and cursor: poll task_status. A run reply is at most 40 KB with taskId, status and
  cursor first; filesChanged lists at most 50 paths (caches such as node_modules left out, filesChangedCount counts
  all sandbox writes including .git), and anything shortened is named in truncated with where to read the rest.
  If a run returns status "input_required", inspect pending inputs via list_inputs and resume with answer_input.
  Parked background workflows waiting on ask_human, approval, signed-MCP, or MCP task input_required waits also appear
  in list_inputs (under workflowWaits[]), and resume via answer_input (using inputId or waitId, and actor if required).

Codemode includes camelrun.decide and camelrun.extract by default. builtinTools replaces the list.
Include individual tools like read and bash too. Use null for defaults or builtins: ["codemode"] for helpers only.

## Classify inputs in agent codemode
${DECIDE_DOC}

## Extract values in agent codemode
Use Clairic to read typed values from text, images or PDFs. Use Clef/Jev decisions for classification or scoring.
In a codemode script, call \`const r = await camelrun.extract({state: "Invoice INV-2291", fields: {invoice: {type: "text"}}})\`
and read \`r.answers.invoice.value\`. Fields accept Clairic specs such as {type: "number", decimals: 2, unit: "USD"}.
Pass reference_date (YYYY-MM-DD) for relative dates. Supply images (PNG/JPEG/WebP) or documents (PDF) as arrays
of data URLs or {content_type, base64} objects. No remote URLs. State is optional with media.
The 65,536-token models cloudflare/clairic (default) and cloudflare/clairic-flash cost $0.24 and $0.10 per million
input tokens on platform credits. Output is free. usage.input_tokens already includes every pass. Check costUsd and
truncated. At most 32 images and rendered PDF pages combined, 4 MiB each file, 16 MiB request.`,

  schedules: `# Agent Schedules

Tools: list_schedules, add_schedule, delete_schedule.
Choose a prompt or workflow: { code or codeRef, input?, budgetUsd }. A workflow runs directly on the agent
with no prompt turn. codeRef snapshots a file in its repo when saved. Each tick has its own budget (up to $50).
Choose one time setting:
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

  decisions: `# Decisions
Agent codemode and workflows: ${DECIDE_DOC}
If builtinTools is set, include camelrun.decide to enable this helper and its wf.decide alias.
Hosted MCP: utilities_run({ action: "classify_decision", input: "refund", choices: ["billing", "support"] }).
REST: POST /v2/decisions with the same fields except action. Clef 2 costs $0.24 per million input tokens.
Use an explicit OpenRouter Jev model for your OpenRouter key. Starter-only accounts without a key scope use the starter model by default.`,

  workflows: `# Workflows
${RUN_WORKFLOW_DOC}

Use agent for synthesis from supplied data. Use run for independent workers. Each worker needs its own tools.
For example, pass this code to run_workflow with budgetUsd and validateOnly: true. Check plan.warnings, then omit validateOnly to run it.

const rows = await camelrun.map(["hono", "zod"], (pkg, i, itemWf) =>
  itemWf.run({ config: { builtins: ["web_fetch", "web_search"] } },
    "Fetch https://registry.npmjs.org/" + pkg + "/latest and report name, version and license."));
return rows.map(row => row.text);

Inside map, use itemWf for steps after an await. With repo, agent uses the repository's coding agent.`,

  observability: OBSERVABILITY_MCP_DOC,
  evals: EVALS_MCP_DOC,

  auth: `# Authentication & Discovery

- Tenant API keys (cr_live_...) grant full tenant access on /mcp, /v2/mcp, /v2/agents/:idOrKey/mcp, and /v2/* REST endpoints.
- Agent tokens (agt_tok_...) are scoped to a single agent on /v2/agents/:idOrKey/mcp and agent run/read/input REST endpoints.
- RFC 9728 Protected Resource Metadata is served at:
  - /.well-known/oauth-protected-resource (resource: /mcp)
  - /.well-known/oauth-protected-resource/mcp (resource: /mcp)
  - /.well-known/oauth-protected-resource/v2/mcp (resource: /v2/mcp)
  - /.well-known/oauth-protected-resource/v2/agents/:idOrKey/mcp`,
} as const satisfies Record<string, string>;

type CamelRunDocTopic = keyof typeof CAMELRUN_DOCS;

const CAMELRUN_DOC_META: Record<CamelRunDocTopic, { title: string; description: string }> = {
  admission: { title: "Limits", description: "Inspect refusals and queue waits." },
  index: { title: "CamelRun v2 Documentation Index", description: "Topic index for CamelRun v2 docs and MCP resources." },
  overview: { title: "CamelRun v2 Overview & Quickstart", description: "Architecture, quickstart, $1 azure/gpt-6-luna starter credit, endpoints, and core concepts." },
  mcp: { title: "CamelRun v2 Hosted MCP", description: "Tenant and per-agent Hosted MCP endpoints, streaming, fan_out, and task control." },
  agents: { title: "Agents & Definitions", description: "Keyed durable agents, reusable definitions, runs, and human inputs." },
  schedules: { title: "Agent Schedules", description: "Cron, interval, and one-shot agent schedules." },
  camelfs: { title: "CamelFS Versioned Repositories", description: "Versioned CamelFS repositories and file tools." },
  skills: { title: "Tenant Skills", description: "Tenant-scoped reusable markdown skills and attachment." },
  decisions: { title: "Decisions", description: "Classify inputs in codemode, workflows, hosted MCP and REST." },
  workflows: { title: "CamelRun Workflows", description: "Asynchronous durable cloud workflows (run_workflow)." },
  observability: { title: "Run observability", description: "Query runs, users, goal conversions and customer events." },
  evals: { title: "Evals and A/B Tests", description: "Versioned eval sets, offline comparisons and live experiments." },
  auth: { title: "Authentication & Discovery", description: "API keys, agent tokens, OAuth 2.1, and RFC 9728 metadata." },
};

const ALL_DOC_TOPICS = Object.keys(CAMELRUN_DOCS) as CamelRunDocTopic[];
const PER_AGENT_DOC_TOPICS: readonly CamelRunDocTopic[] = ["index", "overview", "mcp"];
const MCP_RESOURCE_NOT_FOUND = -32002;

// Public guides and reference pages share concise topics. Keep unknown paths unknown.
const DOC_ALIASES: Partial<Record<CamelRunDocTopic, string[]>> = {
  index: ["", "readme", "llms.txt", "llms-full.txt"],
  overview: [
    "quickstart", "concepts", "compatibility", "pricing", "production", "apply", "errors", "events", "limits", "sdk",
    "terraform", "end-user-auto-top-up", "end-user-credits", "migrate-from-bedrock-agentcore",
    "migrate-from-claude-managed-agents", "migrate-from-langgraph-deep-agents", "migrate-from-openai-agents",
  ],
  mcp: ["mcp-server", "cli", "swarms-from-mcp", "coding-agent-github"],
  agents: [
    "definitions", "tools", "browser", "channels", "custom-models", "codemode", "extraction", "dreaming", "human-input", "images",
    "multi-agent", "multi-user", "projects", "session-transcripts", "slack", "stateless-runs", "structured-output",
    "voice-calls", "voice", "webhooks",
  ],
  camelfs: ["repos", "files", "computers"],
  observability: ["otel", "users", "goals", "customer-events"],
  evals: ["experiments"],
  schedules: ["monitors", "triggers"],
  auth: ["vault", "github-apps", "models-and-keys", "proxied-credentials", "aws-role-credentials", "workload-authorization-grants"],
  workflows: ["camelrun-workflows/skill"],
  skills: ["skill"],
};

export function resolveCamelRunDocTopic(raw: string): CamelRunDocTopic | undefined {
  const slug = raw.trim().toLowerCase().replace(/^(?:\.\/|\/+)?(?:docs\/)?(?:guides\/|reference\/|skills\/)?/, "").replace(/\.md$/, "");
  return ALL_DOC_TOPICS.find((topic) => topic === slug || DOC_ALIASES[topic]?.includes(slug));
}

function renderCamelRunDoc(topic: CamelRunDocTopic, publicOrigin: string): string {
  return withBaseUrl(CAMELRUN_DOCS[topic], publicOrigin);
}

/** Registers CamelRun doc resources and the `camelrun://docs/{topic}` template from `CAMELRUN_DOCS` with no duplication. */
function registerMcpDocResources(
  server: McpServer,
  publicOrigin: string,
  topics: readonly CamelRunDocTopic[],
): void {
  const allowedTopics = new Set<CamelRunDocTopic>(topics);
  for (const topic of topics) {
    const meta = CAMELRUN_DOC_META[topic];
    server.registerResource(
      `docs-${topic}`,
      `camelrun://docs/${topic}`,
      { title: meta.title, description: meta.description, mimeType: "text/markdown" },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: renderCamelRunDoc(topic, publicOrigin) }],
      }),
    );
  }
  server.registerResource(
    "camelrun-docs",
    new ResourceTemplate("camelrun://docs/{topic}", {
      list: undefined,
      complete: {
        topic: (value) => topics.filter((t) => t.startsWith(value.trim().toLowerCase())),
      },
    }),
    { title: "CamelRun v2 Docs", description: "Read any CamelRun v2 documentation topic by name or alias.", mimeType: "text/markdown" },
    async (uri, variables) => {
      const rawTopic = typeof variables.topic === "string" ? variables.topic : String(variables.topic ?? "");
      const resolved = resolveCamelRunDocTopic(rawTopic);
      if (!resolved || !allowedTopics.has(resolved)) {
        throw new McpError(MCP_RESOURCE_NOT_FOUND, `Resource ${uri.href} not found`, { uri: uri.href });
      }
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: renderCamelRunDoc(resolved, publicOrigin) }],
      };
    },
  );
}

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

const HOSTED_MCP_INSTRUCTIONS = `First time? If available, create a new agent with the account defaults using create_default_agent({ key }). Only send a prompt with run_agent({ agent: key, message }) when the person asks to run it. If create_default_agent is not available, use create_agent({ key }) if supported or create the agent in the signed-in console. For new accounts the $1 starter credit covers azure/gpt-6-luna on platform keys; use whoami to check the default model and credit. Use the returned run status or get_run to read the result. Neither create-only tool changes existing agents. On clients exposing start_agent, it creates or updates an agent and sends a prompt in one call; upsert_agent changes configuration and send_message sends a prompt to an existing agent.

Track spend and manage durable agents, definitions, skills, schedules, and CamelFS repositories on CamelRun v2 ({{BASE_URL}}).

- An agent is durable and keyed: the same key refers to the same agent and its conversation history until deleted. Agent tools accept either the agent's key or its id (agt_...).
- Use start_agent to create an agent and send its first message in one call, upsert_agent to create or update an agent, configure_agent to patch specific settings, fork_agent to branch an agent's history/repo, and send_message to run a prompt. No call here waits on a run longer than 45 s: a run still going returns status "running" with a taskId and cursor; keep polling task_status({ taskId, cursor }) until it settles (or pass wait: false and poll from the start).
- Omit model in upsert_agent or upsert_definition to use the account default (whoami shows defaultModel and any starterCreditUsd/starterCreditModel; the $1 starter credit only covers azure/gpt-6-luna on platform keys, other models need added balance or BYOK; with the account's own provider key for any provider, starter credit covers agent time and VM for any model).
- If a run pauses with status "input_required", inspect pending items with list_inputs and call answer_input with the inputId to resume the turn.
- Attach stored credential names with credentials: ["key"]. For remote MCP bearer auth set mcpServers[].auth to {type: "credential", credential: "key"}. Never paste a secret into chat.
- Use list_schedules, add_schedule, and delete_schedule to manage cron, interval, or one-shot wake-ups.
- Use list_repos (paginated), list_files, read_file, write_file, and grep_files to inspect and edit versioned CamelFS repositories, and read_docs for concise API/MCP reference.`;

/** whoami's `next_step` while the account has no agents. */
const FIRST_AGENT_NEXT_STEP =
  "No agents yet. Use create_default_agent({ key: \"my-first-agent\" }) if available, or create an agent in the console. To run a prompt separately, use run_agent.";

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

export function mcpUnauthorized(request: Request, resourceOrigin: string, agentIdOrKey?: string, v3 = false): Response {
  const invalid = Boolean(request.headers.get("Authorization"));
  const reqPath = new URL(request.url).pathname;
  const origPath = request.headers.get("x-camelrun-original-path");
  const resourcePath = agentIdOrKey
    ? `/v2/agents/${encodeURIComponent(agentIdOrKey)}/mcp`
    : v3 ? "/v3/mcp" : reqPath === "/mcp" || origPath === "/mcp" ? "/mcp" : "/v2/mcp";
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
    oauthProtectedResourceDocument(`${resourceOrigin}${resourcePath}`, oauthIssuerFor(request, env), resourcePath === "/v2/mcp" || resourcePath === "/v3/mcp"),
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
  teamIds?: string[];
  chatgptProfileId?: string;
  publicOrigin: string;
  auth: AuthContext;
  rawBearer: string | null;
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
  v3 = false,
): Promise<{ ok: false; response: Response } | ({ ok: true } & AuthenticatedMcpRequest)> {
  if (request.method === "OPTIONS") return { ok: false, response: mcpPreflight() };

  const publicOrigin = publicOriginFor(request, env);
  const resourceOrigin = oauthResourceOriginFor(request, env);
  const authHeader = request.headers.get("authorization");
  const rawBearer = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || null;
  const fail = (response: Response) => ({ ok: false as const, response });
  const unauthorized = () => fail(mcpUnauthorized(request, resourceOrigin, agentIdOrKey, v3));
  const forbidden = (error_description: string) =>
    fail(mcpJsonResponse({ error: "forbidden", error_description }, 403));

  let teamIds: string[] | undefined;
  let chatgptProfileId: string | undefined;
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
      // REST rechecks the grant and cannot select a team in a multi-team grant.
      if (v3 && oauth.teamIds) return forbidden("Connect one team at a time to /v3/mcp");
      teamIds = oauth.teamIds;
      if (agentIdOrKey === undefined && oauth.clientKind === "chatgpt" && !teamIds) chatgptProfileId = oauth.chatgptProfileId;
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
        if (v3) return forbidden("Session tokens cannot access the tenant MCP server");
        return forbidden("Agent-scoped tokens cannot access the tenant MCP server; connect to /v2/agents/<agent>/mcp instead");
      }
      if (creds.kind !== "tenant" && (agentIdOrKey === undefined || creds.kind !== "agent")) {
        return unauthorized();
      }
      if (agentIdOrKey !== undefined) {
        const prep = await getTenantStub(env, creds.tenantId).authorizeAndPrepareRun({
          origin: "mcp",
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
        if (!hasScope(auth, ["mcp", "agents", "admin"])) return forbidden("API key lacks required scope for tenant MCP access");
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
    const update = asUpdatingError(err);
    if (update) return fail(mcpJsonResponse({ error: update }, 503, { "Retry-After": String(update.retryAfterSeconds) }));
    const apiErr = extractApiError(err);
    if (apiErr?.status === 401) return unauthorized();
    if (apiErr && agentIdOrKey !== undefined) {
      return fail(mcpJsonResponse({ error: { code: apiErr.code, message: apiErr.message } }, apiErr.status));
    }
    throw err;
  }

  const messages = parseJsonRpcMessages(body);
  if (teamIds) {
    // The server, storage clients and run credentials are request-scoped.
    // Resolve a single target before constructing any of them.
    const calls = messages.filter(m => m?.method === "tools/call" && m.params?.name !== "list_connected_teams");
    if (calls.length) {
      const id = calls[0]!.params?.arguments?.teamId;
      if (typeof id !== "string" || !teamIds.includes(id) || calls.some(m => m.params?.arguments?.teamId !== id)) {
        return fail(mcpJsonResponse({ jsonrpc: "2.0", id: calls[0]!.id ?? null,
          error: { code: -32602, message: "Pass one connected teamId per request. Use list_connected_teams to see your choices." } }, 200));
      }
      auth = { ...auth, tenantId: id };
      runCreds = { ...runCreds, tenantId: id };
    }
  }
  return {
    ok: true, publicOrigin, auth, rawBearer, teamIds, chatgptProfileId, runCreds: { ...runCreds, origin: "mcp" }, agentId, trustedResponder, body, messages, credential, clientKind,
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

const MCP_PROTOCOL_VERSION_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isWellFormedMcpProtocolVersion(value: string): boolean {
  if (!MCP_PROTOCOL_VERSION_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

const isNotificationOrResponseOnly = (messages: Array<Record<string, any>>) =>
  messages.length > 0 && messages.every((m) => m && typeof m === "object" && (m.id === undefined || m.method === undefined));

const ACCEPTED_MCP_MEDIA_RANGES = {
  json: ["*/*", "application/*", "application/json"],
  sse: ["*/*", "text/*", "text/event-stream"],
} as const;

const ACCEPT_Q_VALUE_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

function parseAcceptQuality(params: string[]): number {
  for (const rawParam of params) {
    const eq = rawParam.indexOf("=");
    if (eq === -1) continue;
    if (rawParam.slice(0, eq).trim().toLowerCase() !== "q") continue;
    const rawValue = rawParam.slice(eq + 1).trim();
    if (!ACCEPT_Q_VALUE_RE.test(rawValue)) return 0;
    const q = Number(rawValue);
    return Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0;
  }
  return 1;
}

function acceptsMcpMediaType(acceptHeader: string | null, kind: "json" | "sse"): boolean {
  if (acceptHeader === null || !acceptHeader.trim()) return true;
  const ranges: readonly string[] = ACCEPTED_MCP_MEDIA_RANGES[kind];
  let bestSpecificity = -1;
  let bestQ = 0;
  for (const entry of acceptHeader.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [rawRange, ...params] = trimmed.split(";");
    const mediaRange = rawRange!.trim().toLowerCase();
    const specificity = ranges.indexOf(mediaRange);
    if (specificity === -1) continue;
    const q = parseAcceptQuality(params);
    if (specificity > bestSpecificity) {
      bestSpecificity = specificity;
      bestQ = q;
    } else if (specificity === bestSpecificity && q > bestQ) {
      bestQ = q;
    }
  }
  return bestSpecificity >= 0 && bestQ > 0;
}

function normalizeStatelessMcpHeaders(
  requestHeaders: Headers,
  opts: { stream: boolean; notificationOnly: boolean },
): Headers {
  const headers = new Headers(requestHeaders);
  headers.delete("content-length");
  const rawVersion = headers.get("mcp-protocol-version");
  if (rawVersion !== null) {
    const trimmed = rawVersion.trim();
    if (!(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(trimmed) && isWellFormedMcpProtocolVersion(trimmed)) {
      headers.set("mcp-protocol-version", LATEST_PROTOCOL_VERSION);
    }
  }
  if (opts.notificationOnly || acceptsMcpMediaType(headers.get("accept"), opts.stream ? "sse" : "json")) {
    headers.set("accept", "application/json, text/event-stream");
  } else {
    // Clear an unacceptable Accept header so the SDK transport's substring check still rejects with 406
    // (e.g. `application/json-seq, text/event-stream` or `application/json;q=0, text/event-stream`).
    headers.delete("accept");
  }
  return headers;
}

async function handleStatelessTransport(
  request: Request,
  server: McpServer,
  body: string,
  stream: boolean,
  notificationOnly: boolean,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const headers = normalizeStatelessMcpHeaders(request.headers, { stream, notificationOnly });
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

// tools/call can already be streaming. Give text-only clients the same retry details as structured clients.
function updatingToolResult(err: unknown): CallToolResult | undefined {
  const error = asUpdatingError(err);
  if (error) return toolTextResult(JSON.stringify({ error }), true, { error });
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
      else if (ev.type === "text_reset" && typeof ev.data.text === "string") {
        // Replace even a just-sent preview, then let the first regenerated delta through immediately.
        said = ev.data.text.slice(-200);
        send(said || "Working…");
        lastTextSent = 0;
      } else if (ev.type === "text_delta" && typeof ev.data.delta === "string") {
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
  shape: { extend?: (run: RunRecord) => Record<string, unknown>; wrap?: (reply: Record<string, unknown>) => unknown; responseOffset?: number } = {},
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
  // Refresh if the run settled during the event read. After following a run or a batch, load its response page
  // from the final run record so we don't aggregate usage on every poll.
  if ((isRunInFlight(current.status) && events.newEvents?.some((e) => TERMINAL_EVENT_TYPES.has(e.type))) ||
      (shape.responseOffset !== undefined && current !== run)) {
    current = await withTimeout(() => stub.getRun(current.id, false, shape.responseOffset), DEADLINE_READ_GRACE_MS, "poll run: getRun").catch((err: unknown) => {
      if (err instanceof DeadlineError) return current;
      throw err;
    });
  }
  // Bounded in one place (run-poll.ts boundRunReply): task id, status and cursor first, the reply at most 40 KB.
  return boundRunReply({
    ...summarizeRun(agent, current),
    taskId: runTaskId(agent.key, current.id),
    ...pickDefined(events),
    ...(isRunInFlight(current.status) ? stillRunningFields(agent.key, current.id, waitMs, current.status) : {}),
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
    queuedAt: run.queuedAt,
    queuePosition: run.status === "queued" ? run.queuePosition : undefined,
    historyAfter: run.historyAfter,
    text: run.text || undefined,
    output: run.output ?? undefined,
    usage: run.usage,
    responses: run.responses,
    totals: run.totals,
    nextResponseOffset: run.nextResponseOffset,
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
    toolCallId: content.toolCallId,
    stopReason: content.stopReason,
    text: (text && msg.role === "tool" && text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text) || undefined,
    toolCalls: content.toolCalls?.length
      ? content.toolCalls.map(tc => ({
          id: tc.id, name: tc.name, args: tc.args, nestedCalls: tc.nestedCalls?.map(({ id }) => ({ id })),
        }))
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
    const message = approvalMessage(prompt);
    return { message: `${message}\n\n${clip(JSON.stringify(prompt.args ?? {}), 2_000)}`, requestedSchema: emptySchema };
  }

  const question = String(prompt.question ?? "Input requested");
  const options = Array.isArray(prompt.options) ? prompt.options.filter((o): o is string => typeof o === "string" && o.length > 0) : [];
  const answerField = options.length
    ? { type: "string", title: "Answer", description: `${question} (${options.join(", ")})`, enum: options }
    : { type: "string", title: "Answer", description: question };
  return { message: question, requestedSchema: { type: "object", properties: { answer: answerField }, required: ["answer"] } };
}

function approvalMessage(prompt: Record<string, unknown>): string {
  const message = String(prompt.message ?? `Approve execution of tool '${String(prompt.tool ?? "tool")}'?`);
  const summary = normalizeApprovalSummary(prompt.summary);
  const text = summary ? `${message} ${summary}` : message;
  const raw = prompt.person as { id?: unknown; name?: unknown } | undefined;
  const person = typeof raw?.id === "string" && approvalPerson(raw.id, raw.name);
  if (!person) return text;
  const { id, name } = person;
  return text + " Requested by " + (name && name !== id ? name + " (" + id + ")" : id);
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
    await stub.respondToInput(input.id, body, trustedResponder, undefined, requestTraceParent());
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
      return `- approval ${input.id}: ${approvalMessage(prompt)} ${clip(JSON.stringify(prompt.args ?? {}), 1_000)}`;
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
  dispatch?: (request: Request) => Promise<Response>,
  v3 = false,
): Promise<Response> {
  const authed = await authenticateMcpRequest(request, env, ctx, undefined, v3);
  if (!authed.ok) {
    recordMcpRefusal(env, ctx, request, "tenant", authed.response);
    return authed.response;
  }
  const shouldStream = authed.messages.some((m) => m?.method === "tools/call" && m?.params?._meta?.progressToken !== undefined);
  const sensitiveTools = new Set<string>();
  const server = v3
    ? createV3McpServer(authed, dispatch, sensitiveTools, cappedResultText, extra => {
        const { auth, publicOrigin, runCreds } = authed;
        const tenantStub = getTenantStub(env, auth.tenantId);
        const deps = { env, auth, publicOrigin, runCreds, tenantStub };
        return { deps: mcpWorkflowDeps({ ...deps, upsertAgent: args => upsertMcpAgent(deps, args) }, extra), policy: MCP_BUDGET_POLICY };
      })
    : createTenantMcpServer(env, ctx, authed, dispatch, sensitiveTools);
  const hasSensitiveCall = authed.messages.some(
    (m) => m?.method === "tools/call" && typeof m?.params?.name === "string" && isSensitiveMcpTool(m.params.name, sensitiveTools),
  );
  const response = await handleStatelessTransport(
    request,
    server,
    authed.body,
    shouldStream,
    isNotificationOrResponseOnly(authed.messages),
    hasSensitiveCall ? { "Cache-Control": "no-store" } : {},
  );
  recordMcpAnswer(env, ctx, request, response, {
    tenantId: authed.auth.tenantId, surface: "tenant", credential: authed.credential, clientKind: authed.clientKind,
    messages: authed.messages, sensitiveTools,
  });
  return response;
}

export function createTenantMcpServer(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  session: Pick<AuthenticatedMcpRequest, "publicOrigin" | "auth" | "runCreds" | "teamIds" | "chatgptProfileId"> & { rawBearer?: string | null },
  dispatch?: (request: Request) => Promise<Response>,
  sensitiveTools: Set<string> = new Set(),
): McpServer {
  const { publicOrigin, auth, runCreds, teamIds } = session;
  const tenantId = auth.tenantId;
  const tenantStub = getTenantStub(env, tenantId);
  const cfs = new CamelFsClient(env, tenantId);
  const skillStore = getSkillStore(env);
  const agentConfigDeps = { env, auth, runCreds, tenantStub, publicOrigin };

  const server = new McpServer(
    { name: "camelrun", title: "CamelRun", version: MCP_SERVER_VERSION },
    {
      capabilities: { resources: {}, prompts: {}, logging: {} },
      instructions: withBaseUrl(`${teamIds ? "Call list_connected_teams first. Pass the chosen teamId to each tool. Ask which team if unclear.\n" : ""}${HOSTED_MCP_INSTRUCTIONS}\n${CODING_MCP_INSTRUCTIONS}\n${SWARM_MCP_INSTRUCTIONS}\n${WORKFLOW_MCP_INSTRUCTIONS}\n${EVALS_MCP_INSTRUCTIONS}\n${OBSERVABILITY_MCP_INSTRUCTIONS}\n${ADMISSION_MCP_INSTRUCTIONS}`, publicOrigin),
    },
  );
  registerMcpDocResources(server, publicOrigin, ALL_DOC_TOPICS);

  const canReadSkills = auth.kind === "oauth" ? hasScope(auth, ["agents", "mcp"]) : hasScope(auth, "skills:read");
  // MCP resource reads have no tool arguments to select a team.
  if (!teamIds && canReadSkills && typeof env.MEDIA_BUCKET?.list === "function") {
    const listTenantSkillResources = async () => {
      try {
        const skills = await skillStore.listSkills(tenantId);
        return skills.map((s) => ({
          uri: `camelrun://skills/${s.slug}`,
          name: `skill-${s.slug}`,
          title: s.name || s.slug,
          description: s.description || `Tenant skill ${s.slug}`,
          mimeType: "text/markdown",
        }));
      } catch {
        return [];
      }
    };
    server.registerResource(
      "tenant-skills",
      new ResourceTemplate("camelrun://skills/{+slug}", {
        list: async () => ({ resources: await listTenantSkillResources() }),
        complete: {
          slug: async (value) => {
            try {
              const prefix = value.trim().toLowerCase();
              const skills = await skillStore.listSkills(tenantId);
              return skills.map((s) => s.slug).filter((s) => s.startsWith(prefix));
            } catch {
              return [];
            }
          },
        },
      }),
      { title: "Tenant Skills", description: "Tenant-scoped reusable markdown skills.", mimeType: "text/markdown" },
      async (uri, variables) => {
        try {
          assertTenantScope(auth, auth.kind === "oauth" ? ["agents", "mcp"] : "skills:read");
          const rawSlug = typeof variables.slug === "string" ? variables.slug : String(variables.slug ?? "");
          let slug: string;
          try {
            slug = decodeURIComponent(rawSlug).trim();
          } catch {
            throw new McpError(ErrorCode.InvalidParams, `Invalid skill URI '${uri.href}'`);
          }
          const skill = await skillStore.getSkill(tenantId, slug);
          if (!skill) {
            throw new McpError(MCP_RESOURCE_NOT_FOUND, `Resource ${uri.href} not found`, { uri: uri.href });
          }
          return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: skill.markdown }] };
        } catch (err) {
          if (err instanceof McpError) throw err;
          const apiErr = extractApiError(err);
          if (apiErr && apiErr.status < 500) {
            throw new McpError(
              apiErr.status === 404 ? MCP_RESOURCE_NOT_FOUND : ErrorCode.InvalidParams,
              apiErr.message,
            );
          }
          throw new McpError(ErrorCode.InternalError, "Unable to read skill resource");
        }
      },
    );
  }

  const readAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const addAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const destructiveAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
  type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
  type AgentCtx = { entry: NonNullable<Awaited<ReturnType<typeof tenantStub.resolveAgent>>>; stub: RpcStub<AgentDO> };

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

  const responsePage = {
    include: z.literal("responses").optional().describe("Return response tokens and run totals. Per-response and run costs require a tenant key."),
    responseOffset: z.number().int().nonnegative().optional().describe("Pass nextResponseOffset for the next page of responses."),
  };

  /** get_run and task_status: one run, optionally long-polled and resumed from an event cursor. */
  async function pollRun(
    { entry, stub }: AgentCtx,
    lookup: { id: string; byIdempotencyKey: boolean },
    waitMs: number, cursor: number | undefined, extra: McpExtra, responseOffset?: number,
  ) {
    const run = await stub.getRun(lookup.id, lookup.byIdempotencyKey, responseOffset);
    return followAndSummarizeRun(stub, entry, run, waitMs, extra, cursor, { responseOffset });
  }

  function register<S extends z.ZodRawShape>(
    name: string, title: string, description: string, inputSchema: S, annotations: ToolAnn,
    handler: (args: z.infer<z.ZodObject<S>>, extra: McpExtra) => Promise<unknown>,
    options: { scope: string | readonly string[]; disallowOAuth?: boolean; skipCap?: boolean; sensitive?: boolean; strictInput?: boolean },
  ) {
    if (options.sensitive) sensitiveTools.add(name);
    // Tool modules supply either a raw shape or an already strict/refined object.
    const schema: z.ZodObject | z.ZodRawShape = options.strictInput ? z.strictObject(inputSchema) : inputSchema;
    const routing = teamIds && { teamId: z.enum(teamIds).describe("Team ID from list_connected_teams") };
    const routedSchema = !routing ? schema : schema instanceof z.ZodObject
      ? schema.safeExtend(routing) : { ...schema, ...routing };
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: routedSchema,
        annotations: { title, ...annotations },
        ...(options.sensitive ? { _meta: { [SENSITIVE_MCP_META_KEY]: true } } : {}),
      },
      (async (args: z.infer<z.ZodObject<S>>, extra: McpExtra) => {
        try {
          // Credential tools also enforce their explicit scope per action.
          // non-billing Hosted MCP tools accept those scopes for OAuth sessions while tenant
          // API keys retain strict per-tool scope checks and disallowOAuth blocks get_billing.
          assertTenantScope(auth, auth.kind === "oauth" ? ["agents", "mcp"] : options.scope, options.disallowOAuth ? { disallowOAuth: true } : undefined);
          if (teamIds) {
            const routed = args as Record<string, unknown>;
            if (routed.teamId !== tenantId) throw new Error("Choose a connected teamId");
            delete routed.teamId;
          }
          const result = await handler(args, extra);
          return toolTextResult(options.skipCap ? JSON.stringify(result) : cappedResultText(result));
        } catch (err) {
          const update = updatingToolResult(err);
          if (update) return update;
          const rawErr = errorText(err);
          const safeErr = options.sensitive ? scrubSecretsFromText(rawErr, collectSensitiveStrings(args)) : rawErr;
          return toolTextResult(safeErr, true);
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

  // ChatGPT chooses a connection's credentials; no model-supplied org argument changes the scope.
  const chatgptProfileId = session.chatgptProfileId;
  if (chatgptProfileId) {
    server.registerTool("get_profile", {
      title: "Show connected camelRun account",
      description: "Identify the camelRun organization connected to this ChatGPT account link.",
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({ id: z.string().min(1), nickname: z.string().optional() }),
      annotations: readAnn,
      _meta: { "openai/profile": true, securitySchemes: [{ type: "oauth2", scopes: [] }] },
    }, async () => {
      const nickname = (await tenantStub.getProfile())?.name;
      const profile = { id: chatgptProfileId, ...(nickname ? { nickname } : {}) };
      return toolTextResult(JSON.stringify(profile), false, profile);
    });
  }

  if (teamIds) {
    server.registerTool("list_connected_teams", {
      title: "List connected teams", description: "List only the teams approved for this MCP connection.",
      inputSchema: {}, annotations: readAnn,
    }, async () => {
      const teams = await mapWithConcurrency(teamIds, 6, async teamId => ({ teamId, name: await teamName(env, teamId) }));
      return toolTextResult(JSON.stringify({ teams }));
    });
  }

  register("whoami", "Show account",
    "Show account, Anthropic IDs, team role (if Teams enabled), balance, defaultModel, and agentCount.",
    {}, readAnn, async () => {
      const [me, page] = await Promise.all([readMeView(env, auth), tenantStub.listAgents({ limit: 1 })]);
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
      detail: z.boolean().optional().describe("Add daily usage (30 days) and ledger to summary"),
      limit: z.number().int().min(1).max(MAX_BILLING_LIMIT).optional().describe("Ledger page size. Daily usage requires detail"),
      cursor: z.string().min(1).optional().describe("Previous nextCursor"),
    }, readAnn, ({ detail, limit, cursor }) => readBillingView(env, tenantId, { detail: detail === true, limit, cursor }),
    { scope: "billing:read", disallowOAuth: true, skipCap: true });

  registerAdminTools({ env, ctx, auth, tenantStub, publicOrigin, rawBearer: session.rawBearer ?? null, dispatch, register: register as never });

  register("list_models", "List models",
    `List LLM models available to this account, ${MODELS_PAGE_DEFAULT} per page by default, with the account's defaultModel and the total that match. Each model is compact (id, optional aliases such as camelrun/deepseek-flash, provider, modelId, reasoning, contextWindow, cost in USD per million input/output tokens, available); OpenRouter models (\`openrouter/*\`) return cost: null with pricingNote ("At cost via OpenRouter") and pricingUrl ("https://openrouter.ai/models"). Pass detail: true for maxTokens, input types, cache and tiered prices. The same model can be listed under several providers (e.g. azure/, openai/, openrouter/openai/): filter with provider or query. You rarely need this: omit model in upsert_agent or fan_out to use the account default (fan_out with a definition uses the definition's model; delegate_task defaults to its preset's model (or azure/gpt-6-luna on starter-credit-only accounts)). Note: on platform keys, new accounts' $1 starter credit covers only starterCreditModel from whoami (azure/gpt-6-luna); other models need added balance or BYOK (on your own provider key, starter credit covers agent time and VM for any model).`,
    {
      available: z.boolean().optional()
        .describe("Default true. False includes unavailable models with unavailableReason"),
      provider: z.string().min(1).optional().describe("Provider filter"),
      query: z.string().min(1).optional().describe("ID or alias substring (case-insensitive)"),
      reasoning: z.boolean().optional().describe("Filter by reasoning support"),
      limit: z.number().int().min(1).max(MODELS_PAGE_MAX).optional().describe(`Models per page, 1-${MODELS_PAGE_MAX} (default ${MODELS_PAGE_DEFAULT})`),
      cursor: z.string().min(1).optional().describe("Previous nextCursor"),
      detail: z.boolean().optional().describe("Full models (default compact)"),
      keyScope: z.string().min(1).optional().describe("BYOK key scope"),
    }, readAnn, ({ available, keyScope, ...page }) =>
      listV2ModelsPage(env, tenantId, { ...page, availableOnly: available !== false, keyScope: keyScope ?? null }),
    { scope: ["models:read", "agent:read", "mcp"], skipCap: true });

  register("read_docs", "Read CamelRun docs",
    "Read concise CamelRun v2 API and Hosted MCP documentation. Omit topic for the documentation index.",
    {
      topic: z.string().optional().describe("Topic name: overview, quickstart, mcp, agents, codemode, decisions, workflows, schedules, camelfs, skills, evals, observability, auth (default: index)"),
      path: z.string().optional().describe("Alias for topic (v1 compatibility, e.g. 'llms.txt' or 'guides/definitions.md')"),
    }, readAnn, async ({ topic, path }) => {
      const raw = (topic ?? path ?? "index").trim().toLowerCase();
      const resolved = resolveCamelRunDocTopic(raw);
      return resolved
        ? renderCamelRunDoc(resolved, publicOrigin)
        : withBaseUrl(`Unknown doc topic '${raw}'.\n\n${CAMELRUN_DOCS.index}`, publicOrigin);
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

  // Keep this small, additive operation independent of the full config writer.
  // The tenant's createDefinition checks and inserts atomically.
  register("create_definition", "Create a text agent definition",
    "Save one new reusable text definition with a unique slug. An existing definition is never changed. Does not create or run an agent or connect a channel.",
    {
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/).describe("Unique lowercase slug, 1–80 letters, digits or hyphens; starts with a letter or digit"),
      instructions: z.string().trim().min(1).max(8000).describe("Text instructions only. Do not include passwords, API keys, or Telegram bot tokens"),
    }, addAnn, async ({ slug, instructions }) => {
      if (/\b\d{5,16}:[A-Za-z0-9_-]{20,100}(?![A-Za-z0-9_-])/.test(instructions)) {
        throw new ApiError(400, "invalid_request", "Do not put Telegram bot tokens in instructions. Enter the token in the signed-in Channels console.");
      }
      const saved = await tenantStub.createDefinition(slug, { instructions, builtins: [] });
      return {
        slug: saved.slug,
        telegramSetupUrl: `${publicOrigin}/console/integrations/channels`,
      };
    }, { scope: "definitions:write", strictInput: true });

  register("upsert_definition", "Upsert definition",
    "Create or overwrite a definition. Existing settings may be replaced. Prefer create_definition for new templates.",
    definitionUpsertFields,
    { ...destructiveAnn, idempotentHint: true }, (args) => upsertMcpDefinition(env, auth, args), { scope: "definitions:write" });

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
      prefix: z.string().optional().describe("Slug prefix filter (e.g. 'team/')"),
      tag: z.string().optional(),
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
      name: z.string().optional(),
      description: z.string().optional(),
      tags: z.array(z.string()).optional().describe("Discovery tags"),
      files: z.record(z.string(), z.string()).optional().describe("Relative reference files map"),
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
    "List agents associated with a given definition slug (paginated, bounded).",
    {
      definitionId: definitionIdParam.optional().describe("Definition slug to filter agents by"),
      definition: definitionIdParam.optional().describe("Alias for definitionId"),
      ...paginationSchema,
      order: listAgentsOrderField,
    }, readAnn, async ({ definitionId, definition, limit, cursor, order }) => {
      const target = (definitionId ?? definition)?.trim();
      if (!target) throw new ApiError(400, "invalid_request", "Provide `definitionId` (definition slug)");
      return listMcpAgentsPage(tenantStub, { definitionId: target, limit, cursor, order, includeDefinitionId: true }, parseMcpCursor);
    }, { scope: "agent:read", skipCap: true });

  register("list_agents", "List agents",
    "List durable keyed agents in this account with optional pagination, sort order, and prefix/definition filtering (bounded).",
    {
      ...paginationSchema,
      order: listAgentsOrderField,
      prefix: z.string().optional().describe("Key or ID prefix (case-insensitive)"),
      definitionId: z.string().optional().describe("Filter agents by definition slug"),
    }, readAnn, (args) => listMcpAgentsPage(tenantStub, args, parseMcpCursor), { scope: "agent:read", skipCap: true });

  registerAgent("get_agent", "Get agent",
    "Get an agent's configuration, sandbox defaults/status, active/last run, and pending inputs (credentials redacted).",
    {}, readAnn, async (_args, { entry, stub }) => readAgentView(env, stub, {
      defaultModel: requestsDefaultModel(entry.model)
        ? (await tenantStub.getMe()).defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID
        : undefined,
    }), "agent:read");

  const upsertAgent = (args: { key: string; ifNoneMatch?: string } & Record<string, unknown>) =>
    upsertMcpAgent(agentConfigDeps, args);

  register("create_default_agent", "Create agent with account defaults",
    "Create one new durable agent with a unique key and the account defaults. Never changes an existing agent. Does not send a message, start a run, or connect any service.",
    { key: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).describe("Unique agent key (1–80 letters, digits, underscores, or hyphens)") },
    addAnn, async ({ key }) => {
      const created = await upsertAgent({ key, ifNoneMatch: "*" });
      return { id: created.id, key: created.key };
    }, { scope: "agent:admin", strictInput: true });

  // The existing create_agent tool must not overwrite an existing agent.
  // Use the same atomic create-only check as the v2 API (never read-then-write).
  register("create_agent", "Create agent",
    "Create one new durable agent with a unique key. Does not send a message or change an existing agent. To change configuration use configure_agent; to send a prompt use run_agent.",
    {
      key: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).describe("Unique agent key (1–80 letters, digits, underscores, or hyphens)"),
      definition: z.string().min(1).optional().describe("Definition slug to copy settings from"),
      model: z.string().min(1).optional().describe("Model ID from list_models (omit for the account default)"),
      name: z.string().optional().describe("Legacy name. Identity uses key"),
      systemPrompt: z.string().optional().describe("Instructions for an agent without a definition"),
      systemPromptAppend: z.string().optional().describe("Extra instructions for an agent without a definition"),
      builtins: z.array(z.string()).optional().describe("Built-in tools for an agent without a definition. telemetry grants read-only account-wide runs, issues and admission events."),
      builtinTools: agentUpsertFields.builtinTools,
      browser: agentUpsertFields.browser,
      webProviders: agentUpsertFields.webProviders,
    }, addAnn, async ({ key, definition, model, systemPrompt, systemPromptAppend, builtins, builtinTools, browser, webProviders }) => {
      if (definition && (systemPrompt !== undefined || systemPromptAppend !== undefined || builtins !== undefined || builtinTools !== undefined)) {
        throw new ApiError(400, "invalid_request", "Use the definition's instructions and built-ins, or omit definition to supply your own.");
      }
      const instructions = [systemPrompt, systemPromptAppend].filter((part) => part !== undefined).join("\n\n");
      return upsertAgent({ key, ifNoneMatch: "*", ...pickDefined({
        definition, model, builtins, builtinTools, browser, webProviders,
        instructions: systemPrompt !== undefined || systemPromptAppend !== undefined ? instructions : undefined,
      }) });
    }, { scope: "agent:admin" });

  register("upsert_agent", "Create or update agent",
    "Create an agent or replace selected settings on an existing agent with the same key. Its settings can be overwritten; history is retained. Does not send a message.",
    agentUpsertFields, { ...destructiveAnn, idempotentHint: true }, upsertAgent, { scope: "agent:admin" });

  register("start_agent", "Start an agent",
    `Create or update a keyed agent (omit model for account default, azure/gpt-6-luna unless overridden; $1 starter credit covers only azure/gpt-6-luna) and send its first prompt. Waits at most waitSeconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}); running returns taskId/cursor for task_status.`,
    startAgentFields, { ...destructiveAnn, openWorldHint: true }, async ({ key, message, actor, wait, waitSeconds, traceparent, ...config }, extra) => {
      // Creating needs agent:admin (checked by register) and the first message agent:run; OAuth sessions hold both.
      if (auth.kind !== "oauth") assertTenantScope(auth, "agent:run");
      if (actor !== undefined && runCreds.kind !== "tenant") throw apiError("forbidden", "A tenant credential is required to set the run actor");
      const agent = await upsertAgent({ key, ...config });
      const run = await withTraceparent(traceparent, () => startPreparedRun(env, ctx, runCreds, agent.id, { prompt: message, wait: false, ...(actor !== undefined ? { actor } : {}) }));
      const waitMs = resolveWaitMs({ wait, waitSeconds }, DEFAULT_WAIT_SECONDS);
      const wrap = (r: Record<string, unknown>) => ({ agent, run: r });
      return wrap(await followAndSummarizeRun(getAgentStub(env, agent.id), { id: agent.id, key: agent.key }, run, waitMs, extra, undefined, { wrap }));
    }, { scope: "agent:admin" });

  registerAgent("configure_agent", "Configure agent",
    "Patch an agent's config (or expectedModel/expectedSpendLimitUsd CAS) while keeping history.",
    configureAgentFields, { ...destructiveAnn, idempotentHint: true }, (patch, agentCtx) =>
      configureMcpAgent(agentConfigDeps, agentCtx, patch),
    "agent:admin");

  registerAgent("fork_agent", "Fork agent",
    "Fork an existing agent into a new agent with a copy of its configuration, conversation history (optionally up to atSeq), and optionally its CamelFS repository.",
    {
      newKey: z.string().min(1).max(80).optional().describe("Durable key for the forked agent"),
      key: z.string().min(1).max(80).optional().describe("Alias for newKey"),
      name: z.string().min(1).max(80).optional().describe("Fallback for newKey/key"),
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
      keepRepo: z.boolean().optional().describe("Keep provisioned repo (default false)"),
    }, destructiveAnn, async ({ keepRepo }, { entry }) => ({
      ...(await startAgentDeletion(env, { tenantId, agentId: entry.id, keepRepo })),
      id: entry.id, key: entry.key,
    }), "agent:admin");

  const runWaitField = z.number().min(0).max(300).optional()
    .describe(`Seconds to wait (server caps at ${MAX_WAIT_SECONDS}); zero returns without waiting`);
  const legacyWaitSeconds = (wait: number | undefined) =>
    wait === undefined ? undefined : Math.min(MAX_WAIT_SECONDS, wait);

  registerAgent("run_agent", "Send one prompt to an existing agent",
    "Send one user prompt to an existing agent and return its reply or run ID. This does not create, configure, or schedule an agent. The run uses account credits and the agent can use its configured tools, subject to its existing approvals. If the result is still running, use get_run to read it.",
    {
      message: z.string().min(1),
      traceparent: startAgentFields.traceparent,
      requestId: z.string().min(1).max(120).optional().describe("Reuse to retry the same run"),
      wait: runWaitField,
      steer: z.boolean().optional().describe("If true, deliver the prompt to the active run; otherwise queue it"),
      from: z.string().optional().describe("Legacy. Sender is authenticated account"),
      allowDisconnected: z.boolean().optional().describe("Legacy. Cannot bypass tool availability"),
    }, { ...addAnn, openWorldHint: true }, async ({ message, requestId, wait, steer, allowDisconnected, traceparent }, { entry, stub }, extra) => {
      if (allowDisconnected) throw new ApiError(400, "invalid_request", "V2 does not support allowDisconnected; reconnect the agent's tools instead.");
      const run = await withTraceparent(traceparent, () => startPreparedRun(env, ctx, runCreds, entry.id, {
        prompt: message, idempotencyKey: requestId, whileRunning: steer ? "steer" : "queue", wait: false,
      }));
      return followAndSummarizeRun(stub, entry, run,
        resolveWaitMs({ waitSeconds: legacyWaitSeconds(wait) }, DEFAULT_WAIT_SECONDS), extra);
    }, "agent:run");

  registerAgent("send_message", "Send message to agent",
    `Send one user prompt to an existing agent. Does not create, configure, or schedule an agent. A run uses account credits and can use the agent's configured tools, subject to its existing approvals. Returns reply text, structured output, usage, filesChanged, and pending inputs if status is input_required. Waits at most waitSeconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}); a turn still going then returns status running with taskId and cursor (not an error): keep polling task_status or get_run with that cursor until it settles. For long work pass wait: false and poll.`,
    {
      actor: startAgentFields.actor,
      message: z.string().min(1),
      traceparent: startAgentFields.traceparent,
      requestId: z.string().min(1).max(120).optional()
        .describe("Reuse to retry the same run"),
      whileRunning: z.enum(["queue", "steer"]).optional()
        .describe("Queue behind or steer an active run (default queue)"),
      wait: z.boolean().optional().describe(`Wait for the turn to settle (default true, at most ${MAX_WAIT_SECONDS} s)`),
      waitSeconds: waitSecondsSchema.optional(),
      maxSteps: z.number().int().min(1).optional(),
      ...runLimitFields,
      outputSchema: z.record(z.string(), z.unknown()).optional(),
    }, { ...addAnn, openWorldHint: true },
    async ({ message, actor, requestId, whileRunning, wait, waitSeconds, runLimits, traceparent, ...options }, { entry, stub }, extra) => {
      if (actor !== undefined && runCreds.kind !== "tenant") throw apiError("forbidden", "A tenant credential is required to set the run actor");
      const run = await withTraceparent(traceparent, () => startPreparedRun(env, ctx, runCreds, entry.id, {
        prompt: message, ...(actor !== undefined ? { actor } : {}), idempotencyKey: requestId, whileRunning, wait: false, ...options,
        runLimits: normalizeRunLimitsConfig(runLimits, { allowZeroCost: true }),
      }));
      return followAndSummarizeRun(stub, entry, run, resolveWaitMs({ wait, waitSeconds }, DEFAULT_WAIT_SECONDS), extra);
    }, "agent:run");

  registerAgent("get_run", "Get agent run",
    `Fetch a run's status, reply text, structured output, usage, pending inputs, or error. Add include: "responses" for model usage and cost reconciliation. To follow a run in progress (after send_message with wait: false, or a status running result), long-poll: pass waitSeconds (max ${MAX_WAIT_SECONDS}) and the cursor from the last result; each call returns newEvents since the cursor (type, seq, tool name or short text) and the next cursor, and returns status running at the deadline. Repeat until status is completed, failed, cancelled or input_required. The reply is at most 40 KB (taskId, status and cursor first; filesChanged at most 50 paths, caches left out; a shortened field is named in truncated).`,
    {
      runId: z.string().min(1).optional().describe("Run ID (run_...)"),
      requestId: z.string().min(1).optional().describe("Idempotency key / requestId (alternative to runId)"),
      byIdempotencyKey: z.boolean().optional()
        .describe("Look up runId as an idempotency key (default false unless requestId is used)"),
      wait: z.union([z.boolean(), z.number().min(0).max(300)]).optional().describe(`Wait for the run to settle, or pass legacy seconds capped at ${MAX_WAIT_SECONDS}`),
      waitSeconds: waitSecondsSchema.optional(),
      cursor: eventCursorSchema.optional(),
      responseOffset: responsePage.responseOffset,
      childOffset: z.number().int().nonnegative().optional().describe("Pass nextChildOffset for more children."),
      include: z.enum(["responses", "replayPoints", "children"]).optional().describe("children lists delegate runs and treeCostUsd. responses adds usage and costs. replayPoints lists decision boundaries for replay_run on a settled run."),
      replayOffset: z.number().int().nonnegative().optional().describe("Pass nextReplayOffset for more replay points."),
    }, readAnn, async ({ runId, requestId, byIdempotencyKey, wait, waitSeconds, cursor, include, responseOffset = 0, replayOffset, childOffset = 0 }, agentCtx, extra) => {
      const lookupId = (runId ?? requestId)?.trim();
      if (!lookupId) throw new ApiError(400, "invalid_request", "Provide `runId` or `requestId`");
      const byKey = Boolean(byIdempotencyKey || (!runId && requestId));
      if (include === "children") {
        const run = await agentCtx.stub.getRun(lookupId, byKey);
        const { children, treeCostUsd } = await agentCtx.stub.getRunChildren(run.id, run.usage.costUsd);
        const page = (n: number) => ({
          runId: run.id, costUsd: run.usage.costUsd, treeCostUsd, children: children.slice(childOffset, childOffset + n),
          nextChildOffset: childOffset + n < children.length ? childOffset + n : null,
        });
        return page(fitPrefix(children.slice(childOffset), 1, n => prettyBytes(page(n)) <= MAX_RUN_REPLY_BYTES));
      }
      if (include === "replayPoints") {
        const id = byKey ? (await agentCtx.stub.getRun(lookupId, true)).id : lookupId;
        return boundReplayPointsReply(id, await agentCtx.stub.replayPoints(id), replayOffset);
      }
      return pollRun(agentCtx, { id: lookupId, byIdempotencyKey: byKey },
        resolveWaitMs({ wait: typeof wait === "boolean" ? wait : undefined, waitSeconds: waitSeconds ?? (typeof wait === "number" ? legacyWaitSeconds(wait) : undefined) }, 0), cursor, extra, include ? responseOffset : undefined);
    }, "agent:read");

  registerAgent("replay_run", "Replay agent run",
    "Continue a settled run in isolated trials using the recorded prompt and tools with the current model. Choose turn or atSeq from get_run with include replayPoints. New model calls consume budget. Only recorded tool results are used. Unmatched calls diverge. Read or cancel by id with eval_run_get or eval_run_cancel.",
    {
      runId: z.string().min(1),
      turn: z.number().int().positive().optional(),
      atSeq: z.number().int().positive().optional(),
      overrides: z.record(z.string(), z.unknown()).optional().describe("Replace instructions, model, thinkingLevel, skills, builtins, builtinTools or custom tools. Tool changes rebuild from current settings. Arrays replace in full."),
      tools: z.literal("recorded").optional(),
      trials: z.number().int().min(1).max(EVAL_MAX_TRIALS).optional(),
      budget: z.object({ maxSpendUsd: z.number().positive() }),
    }, { ...addAnn, openWorldHint: true },
    async ({ runId, ...body }, { entry }) => startReplay(env, auth, entry.id, runId, pickDefined(body)),
    "agent:run");

  register("task_status", "Task status",
    `Status of a task by its taskId: run:<agentKey>:<runId> (send_message, start_agent, get_run, delegate_task), swarm:<id> (fan_out) or workflow:<agentKey>:<id> (run_workflow). Long-polls up to waitSeconds (default ${TASK_STATUS_DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}). A run returns status, the reply when settled, newEvents since cursor and the next cursor. For runs, add include: "responses" for model usage and cost reconciliation. filesChangedCount counts distinct sandbox paths written, including .git. Use task_artifacts filesCount for the Git diff. A swarm returns state, progress { done, total, completed, failed, costUsd }, newItems (index, status, short summary, cost) settled since cursor and the next cursor. Status running is normal: call again with the returned cursor until the task is completed, failed, cancelled, input_required, stopped or idle. A reply is at most 40 KB, taskId, status and cursor first; a shortened field is named in truncated.`,
    {
      taskId: z.string().min(1).max(300).describe("Task handle: run:<agentKey>:<runId>, swarm:<id> or workflow:<agentKey>:<id>"),
      waitSeconds: waitSecondsSchema.optional(),
      cursor: eventCursorSchema.optional(),
      ...responsePage,
    }, readAnn, async ({ taskId, waitSeconds, cursor, include, responseOffset = 0 }, extra) => {
      const handle = parseTaskId(taskId);
      switch (handle.kind) {
        case "run":
          return withAgent(handle.agentKey, (agentCtx) => pollRun(agentCtx, { id: handle.runId, byIdempotencyKey: false },
            resolveWaitMs({ waitSeconds }, TASK_STATUS_DEFAULT_WAIT_SECONDS), cursor, extra, include ? responseOffset : undefined));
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
  registerAgent("list_workflows", "List agent workflows",
    "Newest workflows first, including scheduled runs. Pass nextCursor as cursor for older results. Use task_status with a taskId for details.",
    {
      status: z.enum(["running", "parked", "idle", "completed", "stopped", "failed"]).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).optional(),
    }, readAnn, async ({ status, limit = 50, cursor }, { entry, stub }) => {
      const { workflows, nextCursor } = await stub.listWorkflows({ status, limit, cursor, readOnly: true });
      const rows = workflows.map(({ workflowId, name, status, startedAt, endedAt, costUsd, result, error }) =>
        boundRunReply({
          taskId: workflowTaskId(entry.key ?? entry.id, workflowId), workflowId, name, status, startedAt, endedAt, costUsd, result, error,
        }, MAX_RUN_REPLY_BYTES, row => ({ workflows: [row], nextCursor: workflowId }), { result: "call task_status" }));
      const page = (n: number) => ({
        workflows: rows.slice(0, n),
        nextCursor: n < rows.length ? workflows[n - 1]?.workflowId : nextCursor,
      });
      return page(fitPrefix(rows, 1, n => prettyBytes(page(n)) <= MAX_RUN_REPLY_BYTES));
    }, "agent:read");

  registerWorkflowTools({ env, auth, tenantStub, publicOrigin, register: register as never, upsertAgent });

  // ---- Account & metadata (hosted-mcp-account.ts) ----
  registerAccountTools({ env, auth, tenantStub, publicOrigin, register: register as never });

  // ---- Swarms and task control (hosted-mcp-swarm.ts) ----
  registerSwarmTools({
    env, auth, tenantStub, publicOrigin, register: register as never,
    pollRunTask: (handle, waitMs, cursor, extra) =>
      withAgent(handle.agentKey, (agentCtx) => pollRun(agentCtx, { id: handle.runId, byIdempotencyKey: false }, waitMs, cursor, extra as McpExtra)),
  });
  registerMediaTools({ env, ctx, auth, publicOrigin, register: register as never });

  registerAdmissionTools(env, auth.tenantId, register as never, publicOrigin);

  // ---- Evals and A/B tests (hosted-mcp-evals.ts) ----
  registerObservabilityTools({ env, auth, publicOrigin, register: register as never });
  registerEvalTools({ env, auth, register: register as never });

  // ---- CamelFS repos, swarm list/delete, and agent maintenance (hosted-mcp-repos.ts) ----
  registerReposSwarmsAgentTools({ env, auth, tenantStub, cfs, register: register as never });

  // ---- Channels and webhooks (hosted-mcp-integrations.ts) ----
  registerIntegrationTools({ env, auth, tenantStub, publicOrigin, register: register as never });

  registerAgent("get_history", "Get agent history",
    "Read an agent's conversation messages (role, text, tool calls, tool results).",
    {
      limit: z.number().int().min(1).max(500).optional().describe("Maximum messages to return (default 50)"),
      after: z.number().int().min(0).optional().describe("Return messages after this sequence number. Pass historyAfter from get_run to start at a run."),
      before: z.union([z.literal("latest"), z.number().int().min(1)]).optional()
        .describe("Before sequence or 'latest'. Excludes after"),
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
    "List pending approvals, human questions, and `input_required` MCP task waits waiting for an answer on an agent (both paused runs and parked background workflows via workflowWaits[]).",
    {}, readAnn, async (_args, { entry, stub }) => {
      const [runs, rawWorkflowWaits] = await Promise.all([
        stub.getRunsWithPendingInputs(),
        stub.getWorkflowWaits({ status: "waiting", interactiveOnly: true }).catch((err) => {
          if (isMissingRpcMethod(err, "getWorkflowWaits")) return [];
          throw err;
        }),
      ]);
      const workflowWaits = rawWorkflowWaits.filter(isInteractiveWorkflowWait);
      const inputs = runs.flatMap((r) => (r.inputs ?? []).filter((inp) => inp.status === "pending").map((inp) => ({ ...inp, runId: r.id })));
      return { agentId: entry.id, agentKey: entry.key, inputs, workflowWaits, runs: runs.map((r) => summarizeRun(entry, r)) };
    }, "agent:read");

  registerAgent("answer_input", "Answer pending input",
    `Answer a pending approval, human question, or parked background workflow wait (including MCP task \`input_required\` waits) on an agent and resume its paused run or workflow. Supports both v2 (inputId/waitId, approved, answer, actor, message) and v1/alias (id, value) parameters. Waits for the resumed run/workflow at most waitSeconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}); a run still going returns status running with taskId and cursor.`,
    {
      inputId: z.string().min(1).optional().describe("Pending input or workflow wait ID (inp_...)"),
      traceparent: startAgentFields.traceparent,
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
    async ({ inputId, waitId, id, approved, answer, value, message, actor, wait, waitSeconds, traceparent }, { entry, stub }, extra) => {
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
        const run = await withTraceparent(traceparent, () =>
          stub.respondToInput(resolvedInputId, answerPayload, trustedResponder, undefined, requestTraceParent()));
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
        if (followMs > 0 && (workflow.status === "running" || (workflow.status === "parked" && !hasInteractiveWait(workflow.waiting)))) {
          workflow = await stub.waitWorkflow(waitRes.workflowId, Math.min(followMs, MAX_WAIT_SECONDS * 1000)).catch(() => workflow);
        }
        return {
          agentId: entry.id,
          agentKey: entry.key,
          ...waitRes,
          workflow,
          ...(workflow.status === "parked" && hasInteractiveWait(workflow.waiting)
            ? { hint: "The workflow parked on another wait; call list_inputs and answer_input with the next waitId." }
            : workflow.status === "parked"
              ? { hint: "The workflow is waiting on a timer, webhook callback, connected tool call, or MCP task." }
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
    "Schedule a prompt or a workflow on an agent using cron (5-field, UTC by default or in timeZone), intervalSeconds, or one-shot runAt.",
    {
      id: z.string().min(1).max(80).optional().describe("Schedule ID to upsert"),
      name: z.string().min(1).max(80).optional().describe("Alias for id"),
      prompt: z.string().min(1).optional().describe("Prompt / message to send when the schedule fires"),
      text: z.string().min(1).optional().describe("Alias for prompt"),
      workflow: z.strictObject({
        code: z.string().min(1).optional().describe("Workflow script, as in run_workflow"),
        codeRef: z.string().min(1).optional().describe("File in the agent's repo, copied when saved"),
        input: z.unknown().optional().describe("JSON available as input on each tick (64 KiB)"),
        budgetUsd: z.number().positive().max(MCP_BUDGET_POLICY.maxBudgetUsd),
      }).optional().describe("Instead of prompt, run code or codeRef directly on each tick"),
      cron: z.string().min(1).optional().describe("5-field cron expression, e.g. '0 9 * * 1-5' (UTC unless timeZone is set)"),
      cronExpr: z.string().min(1).optional().describe("Alias for cron"),
      intervalSeconds: z.number().int().min(1).optional(),
      everySeconds: z.number().int().min(1).optional().describe("Alias for intervalSeconds"),
      runAt: z.union([z.string(), z.number()]).optional().describe("One-shot ISO-8601 timestamp or Unix ms"),
      at: z.string().min(1).optional().describe("Legacy one-shot ISO-8601 timestamp with explicit timezone offset"),
      timeZone: z.string().optional().describe("IANA timezone for cron, e.g. America/Chicago (default UTC)"),
      timezone: z.string().optional().describe("Alias for timeZone"),
      enabled: z.boolean().optional().describe("Whether the schedule is enabled (default true)"),
    }, { ...addAnn, openWorldHint: true },
    async ({ id, name, prompt, text, workflow, cron, cronExpr, intervalSeconds, everySeconds, runAt, at, timeZone, timezone, enabled }, { entry, stub }) => {
      if (at !== undefined) {
        if ([runAt, cron, cronExpr, intervalSeconds, everySeconds].some((value) => value !== undefined)) {
          throw new ApiError(400, "invalid_request", "`at` is one-time only and cannot be combined with other schedule timing");
        }
        const ms = Date.parse(at);
        if (!/T[^T]+(?:Z|[+-]\d{2}:\d{2})$/i.test(at) || !Number.isFinite(ms) || ms <= Date.now()) {
          throw new ApiError(400, "invalid_request", "`at` must be a future ISO timestamp with an explicit timezone offset");
        }
        runAt = ms;
      }
      return {
        agentId: entry.id,
        agentKey: entry.key,
        ...(await saveAgentSchedule(stub, auth, {
          id: id ?? name,
          prompt: prompt ?? text,
          workflow,
          intervalSeconds: intervalSeconds ?? everySeconds,
          cron: cron ?? cronExpr,
          runAt,
          timeZone: timeZone ?? timezone,
          enabled,
        }, MCP_BUDGET_POLICY)),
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
    { ...paginationSchema, prefix: z.string().optional().describe("Repo ID or name prefix") },
    readAnn, ({ limit, cursor, prefix }) =>
      paginateTenantList(limit, cursor, "repos", (pageLimit, offsetCursor) =>
        tenantStub.listRepos({ limit: pageLimit, cursor: offsetCursor, prefix: prefix?.trim() || undefined }),
      ),
    { scope: "repo:read" });

  register("list_files", "List repository files", "List files and directories in a CamelFS repository.",
    {
      ...repoRefSchema,
      path: z.string().optional().describe("Directory path prefix"),
      recursive: z.boolean().optional().describe("List recursively (default true)"),
      glob: z.string().optional(),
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
      message: z.string().optional(),
      expectedCommit: z.string().optional().describe("Optimistic concurrency commit hash"),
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
      pattern: z.string().min(1),
      pathPrefix: z.string().optional().describe("Path prefix to restrict search"),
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

  const server = new McpServer(
    {
      name: "camelrun-agent",
      title: agentName ? `CamelRun agent (${agentName})` : "CamelRun agent",
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: { resources: {}, prompts: {}, logging: {} },
    },
  );
  registerMcpDocResources(server, publicOrigin, PER_AGENT_DOC_TOPICS);

  server.registerTool(
    "message",
    {
      title: agentName ? `Message ${agentName}` : "Message the agent",
      description: [
        `Send a message to the agent "${agentName}" and get its reply.`,
        "It keeps one conversation with everyone who messages it, so it remembers what was said before. A reply can take minutes.",
      ].join("\n\n"),
      inputSchema: {
        text: z.string().min(1),
        traceparent: startAgentFields.traceparent,
        requestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional()
          .describe("Reuse for the same reply without resending"),
      },
      annotations: {
        title: agentName ? `Message ${agentName}` : "Message the agent",
        readOnlyHint: false, destructiveHint: false, openWorldHint: true,
      },
    },
    (async ({ text, requestId, traceparent }: { text: string; requestId?: string; traceparent?: string }, extra: McpExtra): Promise<CallToolResult> => {
      if (extra.signal.aborted) return toolTextResult("The call was cancelled before the message was sent", true);
      const effectiveRequestId = requestId ?? (sessionId
        ? `mcp_${(await sha256Hex(`${sessionId}:${String(extra.requestId)}`)).slice(0, 40)}`
        : `mcp_${crypto.randomUUID().replaceAll("-", "")}`);
      const askedIds: string[] = [];
      let started = false;
      try {
        const run = await withTraceparent(traceparent, () => startPreparedRun(env, ctx, runCreds, agentId, { prompt: text, idempotencyKey: effectiveRequestId, wait: false }));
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
        const { error } = settled;
        const msg = error?.message ?? (settled.status === "cancelled" ? "The run was cancelled" : "The run failed");
        return toolTextResult(
          msg,
          true,
          pickDefined({ status: settled.status, runId: settled.id, requestId: effectiveRequestId, error: error ?? undefined }),
        );
      } catch (err) {
        const apiErr = extractApiError(err);
        if (!started && apiErr?.status === 429) return toolTextResult(`The agent is busy: ${apiErr.message}. Try again shortly.`, true);
        return updatingToolResult(err) ?? toolTextResult(errorText(err), true);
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
    isNotificationOrResponseOnly(messages),
    initialize && sessionId ? { "Mcp-Session-Id": sessionId } : {},
  );
  recordMcpAnswer(env, ctx, request, response, {
    tenantId: auth.tenantId, surface: "agent", credential: authed.credential, clientKind: authed.clientKind, messages,
  });
  return response;
}
