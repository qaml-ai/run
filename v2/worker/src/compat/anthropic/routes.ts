/**
 * Claude Managed Agents compatibility API, mounted at `/anthropic/v1/*`.
 *
 * Point the official SDK at camelRun and keep the rest of the code:
 *   new Anthropic({ baseURL: "https://run.camelai.com/anthropic", apiKey: process.env.CAMELAI_API_KEY })
 *
 * Mapping (details in v2/docs/compat/anthropic-managed-agents.md):
 *   agent (versioned)  → facade documents in TenantDO `compat_docs` ("cma.agent" + one "cma.agent_version" per version)
 *   environment        → facade document ("cma.env"); `limited` networking → the session agent's `network` policy
 *                        (sandbox egress, web_fetch, web_search); `packages` → the session agent's `sandbox`
 *                        environment (pip, npm, cargo, go install once as uid 1000; apt only for image packages)
 *   session            → camelRun keyed agent `cma_<session id>` + facade document ("cma.session")
 *   memory store       → a camelFS repo + facade documents (`memory.ts`), copied into a session's workspace at
 *                        `mnt/memory/<slug>` and synced back when each turn ends
 *   user.message       → run (queue mode); custom tools → client inputs (blocking by default);
 *   always_ask tools   → `approvalRequired` gate; events are rebuilt from camelRun history, runs and inputs.
 *
 * Security:
 * - Every route takes a camelRun tenant key (`x-api-key` or `Authorization: Bearer`) and checks its scope; agent
 *   tokens, OAuth tokens and the admin key are refused. Only the bearer travels on to `/v2`.
 * - Facade documents live in the caller's own TenantDO and sessions are keyed agents of the caller's tenant, so no
 *   id resolves across tenants.
 * - Bodies are size-bounded before they are parsed; MCP URLs go through the runtime's SSRF guard on write.
 * - Reads never return a credential: stored objects keep only the Managed Agents fields, and MCP URLs have
 *   credential-looking query values masked.
 *
 * Writes that start work go through the worker's own `/v2` routes (`internal`) so admission, billing, slots and
 * validation stay in one place. Reads use the Durable Object stubs directly.
 */
import { runStateReader } from "../run-state-reader.ts";
import { textUpdate, type TextUpdate } from "../message-preview.ts";
import type { RunStateRead } from "../../agent/runs.ts";
import { waitForAgentDeletion, type AgentDeletionStatus } from "../../agent-deletion.ts";
import { Buffer } from "node:buffer";
import { Hono, type Context } from "hono";
import { defaultOnError, nextKeepingRouteIndex } from "../../lib/hono-compat.ts";
import { routePath } from "hono/route";
import { getAgentStub, type WorkspaceSetupResult } from "../../agent/shared.ts";
import { requestTraceParent } from "../../lib/traceparent.ts";
import { releasePreacquiredSlot, startPreparedRun } from "../../agent-run-start.ts";
import { assertTenantScope, authenticateRequest, parseRequestCredentials } from "../../auth.ts";
import { randomId } from "../../crypto.ts";
import { recordCamelRunAnalytics } from "../../analytics.ts";
import type { upsertKeyedAgent } from "../../index.ts";
import { assertSafeWebhookUrl } from "../../lib/webhook-url.ts";
import { isSealedHeaderValue } from "../../lib/tool-header-seal.ts";
import { assertSandboxPolicyConfirmed, sandboxPolicyKeys } from "../../lib/sandbox-policy.ts";
import { deniedWritePath, type WorkspaceAccess } from "../../lib/workspace-access.ts";
import { parseDomainEntry } from "../../lib/web-tool-policy.ts";
import { CamelFsClient, useCloudflareCamelfsBackend } from "../../camelfs.ts";
import { hasKnownModelPrice, modelImageInput, warmOpenRouterPrice } from "../../pi/models.ts";
import { retirementOf, storedModelId } from "../../model-ids.ts";
import { getTenantStub, isMissingRpcMethod } from "../../tenant-rpc.ts";
import { ApiError, type AgentUpsertInput, type AuthContext, type Env, type McpServerSpec, type RunFile, type RunRecord } from "../../types.ts";
import {
  hostMatches,
  MAX_ALLOWED_HOSTS,
  normalizeHostPattern,
  normalizeNetworkPolicy,
  type NetworkPolicy,
} from "../../lib/network-policy.ts";
import { attachImages, checkImage, fetchImageUrl, MAX_IMAGE_BYTES, parseUserContent, type StoredImage } from "./content.ts";
import { registerCmaDreamRoutes } from "./dreams.ts";
import { deleteFile, isExpired, loadFile, MAX_FILE_BYTES, NS_FILE, parseExpiresIn, publishSessionOutputs, putFile, putMountedCopy, readFileBytes, readOutputBytes, validateFilename, type FileDoc } from "./files.ts";
import { CompatError, errorResponse, invalid, newRequestId, NOT_SUPPORTED_PREFIX, notFound, notSupported, toErrorResponse, typeForStatus } from "./errors.ts";
import { noteCompatError, noteCompatTenant, recordCompatRequest, ROUTE_NOT_FOUND_CODE } from "../request-analytics.ts";
import { anthropicApiOrigin, importFromAnthropic } from "./importer.ts";
import { importGaps } from "./import-report.ts";
import { MessageDeltas, SessionEventCursor, type SessionEventSource } from "./stream.ts";
import {
  advanceTail,
  agentMessageId,
  agentThinkingId,
  buildSessionEvents,
  callIdFromEventId,
  assertManagedModelNotRetired,
  camelConfigFor,
  camelModelFor,
  MAX_TOOL_RESULT_CHARS,
  newId,
  normalizeAsyncTools,
  normalizeMcpServers,
  normalizeMetadata,
  normalizeModel,
  normalizeSkills,
  normalizeTools,
  primaryThreadId,
  redactAgentForRead,
  restoreRedactedMcpUrls,
  sessionActiveSeconds,
  sessionAgentSnapshot,
  withActiveStoredModel,
  sumUsage,
  toolResultAnswer,
  TOOLSET_TYPE,
  type HistoryMessage,
  type ToolRevision,
  appendToolRevision,
  type HistoryTail,
  isFacadeNote,
  type Json,
  type LoggedEvent,
  modelRouteFor,
  type MessageIdScheme,
  type ModelRoute,
  type PendingInput,
} from "./mapping.ts";
import { sessionUpdatedEvent, type SessionUpdateFields } from "./session-updated.ts";
import { assertModelTakesSystemMessages, assertWithinSystemMessageLimit, parseSystemMessage, systemMessageText } from "./system-message.ts";
import {
  checkInitialOutcomes,
  DEFAULT_MAX_ITERATIONS,
  deleteOutcomes,
  fillDefineOutcomes,
  loadOutcomes,
  NS_OUTCOME,
  outcomeEvaluationsField,
  outcomePrompt,
  parseDefineOutcome,
  rubricText,
  saveOutcome,
  type OutcomeDoc,
} from "./outcomes.ts";
import { environmentWorkspace, metadataIdleTimeout, sessionWorkspace } from "./workspace.ts";
import { normalizeVmIdleTimeout } from "../../lib/vm-idle.ts";
import { deploymentVmSize } from "../../lib/vm-size.ts";
import { mountSkillRoutes, resolveSkillRefs, type SkillDeps } from "./skills.ts";
import { getSkillStore } from "../../skills.ts";
import {
  childThreadId,
  DELEGATE_BUILTIN_TOOLS,
  delegates,
  delegationBlocker,
  entryOfChild,
  handleOfThread,
  normalizeMultiagent,
  resolveMultiagent,
  rosterNote,
  rosterOf,
  sessionRoster,
  sessionWorkflowRoster,
  usesWorkflows,
  WORKFLOW_BUILTIN_TOOLS,
  workflowRosterNote,
  workflowRosterOf,
  workflowRunIdFor,
  type ChildRow,
  type SessionRosterEntry,
} from "./multiagent.ts";
import * as memory from "./memory.ts";
import * as github from "./github.ts";
import { emitCmaWebhooks, type CmaWebhookEvent } from "./webhook-events.ts";
import { registerCmaWebhookRoutes } from "./webhook-routes.ts";
import { getModel, listModels, organizationIdFor, ORGANIZATION_HEADER, WORKSPACE_HEADER, workspaceIdFor } from "./identity.ts";
import { archiveAgentDeployments, registerDeploymentRoutes } from "./deployments.ts";
import { bindingOf, prefixBinding, registerVaultRoutes, sessionVaultIds, vaultBindingChanged, vaultEnvChanged, withVaultCredentials, withVaultEnv, type SessionVaults } from "./vaults.ts";
import { MAX_EGRESS_SECRETS, type EgressSecretBinding } from "../../lib/egress-secrets.ts";
import { normalizeSandboxEnvironment, type SandboxEnvironment } from "../../lib/sandbox-env.ts";
import { ensureSandboxEnvironment } from "../../camelfs/environments.ts";
import { assertSetupFunding } from "../../setup-funding.ts";

export type InternalFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

/** Shared request handlers the facade calls directly instead of through an internal `/v2` request. */
export interface DirectHandlers {
  upsertKeyedAgent: typeof upsertKeyedAgent;
}

const NS_AGENT = "cma.agent";
const NS_AGENT_VERSION = "cma.agent_version";
const NS_ENV = "cma.env";
const NS_SESSION = "cma.session";
/**
 * One agent id per tenant whose Durable Object already exists. Creating the object of a new name costs about 0.5 s in
 * production (measured 2026-12-01: a native PUT of a new agent 0.67 s, of an existing one 0.18 s), so each session
 * creation takes the spare made after the previous one and leaves a new spare in `waitUntil`.
 */
const NS_SPARE = "cma.spare_agent";
const SPARE_ID = "next";
const MAX_LOGGED_EVENTS = 500;
/** Request bodies: objects and events; the importer takes only a key and a few options. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** `POST …/events`: room for base64 images (each at most 5 MB decoded). */
const MAX_EVENTS_BODY_BYTES = 16 * 1024 * 1024;
/** Anthropic's limit of files mounted into one session. */
const MAX_SESSION_RESOURCES = 500;
const UPLOADS_DIR = "/mnt/session/uploads";
/**
 * Appended to a session's instructions once it has file resources: where Managed Agents' mount paths are here. With
 * the session directory (`workspace.sessionDir`) `/mnt/session` is the workspace's `mnt/session/`, so both paths work.
 */
function mountNote(sessionDir: boolean): string {
  return sessionDir
    ? "Files mounted into this session are at /mnt/session/uploads/ (the same files are in your workspace at " +
        "/workspace/mnt/session/uploads/). They are copies of uploaded files."
    : "Files mounted into this session under /mnt/session/uploads/ are in your workspace at /workspace/mnt/session/uploads/ " +
        "(the same path below /workspace). They are read-only copies of uploaded files.";
}
const MAX_IMPORT_BODY_BYTES = 64 * 1024;
const MAX_EVENTS_PER_SEND = 50;

interface AgentDoc extends Json {
  agent: Json;
}

interface SessionResource extends Json {
  resource: Json;
  /** Where the file (or a memory store's directory, or a GitHub clone) is in the session agent's workspace repo. */
  repoPath: string;
  /** A `github_repository` resource: what its clone needs (no token, no placeholder; `github.ts`). */
  github?: github.GitHubMount;
}

interface SessionDoc extends Json {
  session: Json;
  camelKey: string;
  camelAgentId: string;
  logged: LoggedEvent[];
  /** 2: `agent.message` ids use the `prev` scheme (sessions created since previews); absent: `seq`. */
  ids?: number;
  resources?: SessionResource[];
  /**
   * `SESSION_POLICY` (2): the camelRun agent's MCP rules follow Managed Agents (an `always_ask` default covers every
   * tool but its `always_allow` exceptions; a disabled tool is not registered). Absent: created before, repaired on
   * the next event if its toolsets need it (`repairSessionPolicy`).
   */
  policy?: number;
  /** A multiagent session's roster: one camelRun definition per entry (`multiagent.ts`). */
  roster?: SessionRosterEntry[];
  /** A multiagent session's workflow roster (`multiagent.workflows`), one definition per entry. */
  workflowRoster?: SessionRosterEntry[];
  /** Archived child threads of a multiagent session: child handle (`sub_…`) → ISO timestamp (`archived_at`). */
  archivedThreads?: Record<string, string>;
  /**
   * An imported session whose environment was not in camelRun (not found at Anthropic): its networking and packages
   * are unknown, so it takes no new messages (`resolveImportedEnvironment`) until the environment is imported, when
   * its policy is applied and this is cleared. Absent: the session has its environment's policy.
   */
  environmentMissing?: true;
  /**
   * An imported session's environment was found in camelRun when it was imported (or at its first event since). Absent
   * on a session imported before `environmentMissing` existed: its first event checks once.
   */
  environmentChecked?: true;
  /** The session's vaults and what its MCP servers are bound to (no secret): `compat/anthropic/vaults.ts`. */
  vaults?: SessionVaults;
  /**
   * The tools earlier messages ran under, one per agent update that replaced them (`mapping.ts` `ToolRevision`).
   * Absent: the agent was never updated, or only before its first message.
   */
  toolRevisions?: ToolRevision[];
  /**
   * The text of each `system.message` sent to the session, oldest first (`system-message.ts`): the end of the session
   * agent's instructions. Absent: none was sent.
   */
  systemMessages?: string[];
}

const SESSION_POLICY = 2;

/** The fields `POST /v1/sessions/{id}` takes; anything else is refused, as Managed Agents refuses it. */
const SESSION_UPDATE_FIELDS = new Set(["agent", "async_tools", "budget", "metadata", "title", "vault_ids"]);
/** The session-local agent fields an update may replace; model, system and skills are fixed for the session. */
const SESSION_AGENT_FIELDS = new Set(["mcp_servers", "tools"]);

/** Managed Agents' error for a field its request schema does not have (`Failed to parse request body: …`). */
/**
 * A session's `initial_events` take `user.message` and `user.define_outcome` only, at most 50, as at Anthropic (no
 * turn exists yet to answer or interrupt, and `system.message` is refused there). Checked before the session exists.
 */
function checkInitialEventTypes(events: unknown): void {
  if (events === undefined || events === null) return;
  if (!Array.isArray(events)) throw invalid("initial_events must be an array");
  if (events.length > MAX_EVENTS_PER_SEND) throw invalid(`initial_events may hold at most ${MAX_EVENTS_PER_SEND} events`);
  events.forEach((ev, i) => {
    const type = ev && typeof ev === "object" ? (ev as Json).type : undefined;
    if (type !== "user.message" && type !== "user.define_outcome") {
      throw invalid(`initial_events.${i}: '${String(type).slice(0, 64)}' events are not accepted in initial_events (send user.message or user.define_outcome)`);
    }
  });
}

function rejectUnknownFields(body: Json, allowed: ReadonlySet<string>, where = ""): void {
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) throw invalid(`Failed to parse request body: unknown field "${where}${k}"`);
  }
}

/** The session owns the mode. The runtime schedules client tools independently of the model provider. */
function applyAsyncTools(tools: AgentUpsertInput["tools"], mode: unknown): void {
  for (const tool of tools ?? []) {
    if (!tool.client) continue;
    if ((mode as Json | undefined)?.type === "enabled") tool.background = true;
    else delete tool.background;
  }
}

/**
 * Replaces a session's `agent.tools` and/or `agent.mcp_servers` (full replacement of each array given), a
 * session-local override that does not touch the agent object. As in Managed Agents the session must be idle; the
 * new tools apply from the next turn. camelRun also refuses while a call waits on a custom tool result or a
 * confirmation (its paused turn would continue with the new tools).
 *
 * Policies are re-applied, never widened: the new MCP servers must be reachable under the session's networking (the
 * environment's `allowed_hosts` or `allow_mcp_servers`, and the session's own limited hosts), its network and
 * workspace policy are sent again unchanged and the agent must confirm them (`lib/sandbox-policy.ts`), and the
 * approval rules are recomputed from the new toolsets.
 */
async function updateSessionAgent(cma: Cma, doc: SessionDoc, raw: unknown): Promise<Json> {
  if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw))) throw invalid("agent: expected an object");
  const patch = (raw ?? {}) as Json;
  rejectUnknownFields(patch, SESSION_AGENT_FIELDS, "agent.");
  const current = doc.session.agent as Json;
  if (raw === undefined && !(current.tools as Json[] | undefined)?.some((t) => t.type === "custom")) return current;
  const state = await readSessionState(cma, doc);
  if (isActive(state)) {
    throw invalid("The session must be idle to update the agent: send a user.interrupt event and wait for session.status_idle");
  }
  if (state.pending.length > 0) {
    throw invalid(
      "The session is waiting for a custom tool result or a tool confirmation: answer it (or send user.interrupt) before updating the agent",
    );
  }
  if (doc.workflowRoster?.length) {
    const openWf = await getAgentStub(cma.env, doc.camelAgentId)
      .hasOpenWorkflows()
      .catch((err) => (isMissingRpcMethod(err, "hasOpenWorkflows") ? false : Promise.reject(err)));
    if (openWf) {
      throw new CompatError(
        400,
        "invalid_request_error",
        "Cannot update the session agent while a workflow run is open; stop or wait for open workflow runs first",
        { error_code: "workflow_run_open" },
      );
    }
  }
  const key = encodeURIComponent(doc.camelKey);
  if (raw === undefined) {
    // Keep changes made through /v2, including tools and policies absent from the Managed Agents snapshot.
    const native = await getAgentStub(cma.env, doc.camelAgentId).getState();
    if (native.tenantId !== cma.auth.tenantId || native.key !== doc.camelKey) throw notFound("Session", doc.session.id as string);
    applyAsyncTools(native.tools, doc.session.async_tools);
    await v2(cma, "PUT", `/v2/agents/${key}`, { tools: native.tools });
    return current;
  }
  // Read while the session is idle: every message so far ran under the current tools.
  const lastSeq = await historyLastSeq(cma, doc);
  const merged = buildAgent(cma.env, patch, current);
  const next = sessionAgentSnapshot({ ...current, mcp_servers: merged.mcp_servers, tools: merged.tools });
  // The coordinator's copies (`self`, inline agents) run its tools: they get the new ones, under the same rule.
  const copies = [...(doc.roster ?? []), ...(doc.workflowRoster ?? [])].filter((e) => e.kind !== "agent");
  if (copies.length > 0) {
    const blocker = delegationBlocker(next);
    if (blocker) {
      throw notSupported(`the session's {type: "self"} copies and inline agents would run ${blocker}; camelRun's delegated threads cannot hand custom tool calls or confirmations to the session's client yet`);
    }
  }
  type CamelState = { network?: NetworkPolicy; workspace?: WorkspaceAccess; mcpServers?: McpServerSpec[] };
  const before = await v2<CamelState>(cma, "GET", `/v2/agents/${key}`);
  if (before.network) {
    // A limited session: every MCP server must pass the environment's rule and stay on the session's own hosts.
    const envDoc = await cma.tenant.compatGet(NS_ENV, String(doc.session.environment_id ?? ""));
    const envNetwork = envDoc ? sessionNetwork(envDoc.environment as Json, next) : null;
    if (!envNetwork) {
      for (const s of (next.mcp_servers as Json[]) ?? []) {
        let host = "";
        try {
          host = new URL(String(s.url)).hostname;
        } catch {
          /* an unparsable URL is on no allowed host */
        }
        if (!hostMatches(host, before.network.allowedHosts)) {
          throw invalid(`MCP server '${String(s.name)}' (${host || "invalid URL"}) is not on the session's allowed hosts`);
        }
      }
    }
  }
  // A limited session's web tools stay within its allowed hosts (the copies run the same tools).
  if (before.network) assertWebDomainsWithinHosts(next, before.network.allowedHosts);
  const cfg = camelConfigFor(next, { model: { anthropicDirect: true } });
  applyAsyncTools(cfg.tools, doc.session.async_tools);
  if (doc.roster?.length) {
    // The coordinator keeps its delegate tools (`camelConfigFor` maps only the toolsets).
    cfg.builtins = [...new Set([...(cfg.builtins ?? []), "delegate" as const])];
    cfg.builtinTools = [...new Set([...(cfg.builtinTools ?? []), ...DELEGATE_BUILTIN_TOOLS])];
    // CMA session threads share the session branch so `/mnt/session/outputs/` publishing sees child writes.
    cfg.delegate = { ...(cfg.delegate ?? {}), defaultBranch: "shared" };
  }
  if (doc.workflowRoster?.length) {
    cfg.builtins = [...new Set([...(cfg.builtins ?? []), "workflows" as const])];
    cfg.builtinTools = [...new Set([...(cfg.builtinTools ?? []), ...WORKFLOW_BUILTIN_TOOLS])];
  }
  // A server kept with the same name and URL keeps what was added to it through /v2 (headers, runtime auth) and its
  // vault header. The values come from the agent's object (`getState` opens sealed headers for the caller), never from
  // the public read above, which masks each value as "***" (#1447).
  const kept = new Map((await keptMcpServers(cma, doc)).map((m) => [`${m.name}\n${m.url}`, m]));
  let mcpServers = (cfg.mcpServers ?? []).map((m) => {
    const prev = kept.get(`${m.name}\n${m.url}`);
    return prev ? { ...m, ...(prev.headers ? { headers: prev.headers } : {}), ...(prev.auth ? { auth: prev.auth } : {}), ...(prev.audience ? { audience: prev.audience } : {}) } : m;
  });
  // The session's vault credentials follow the new server list: a new server whose URL a credential names gets it.
  if (doc.vaults?.ids.length) {
    const applied = await withVaultCredentials(cma, doc.vaults.ids, mcpServers, bindingOf(doc.vaults.bound, null));
    mcpServers = applied.servers;
    doc.vaults = { ...doc.vaults, ids: doc.vaults.ids, bound: { ...rosterBindings(doc.vaults.bound), ...applied.bound } };
  }
  await v2(cma, "PUT", `/v2/agents/${key}`, {
    builtins: cfg.builtins,
    builtinTools: cfg.builtinTools,
    approvalRequired: cfg.approvalRequired,
    tools: cfg.tools,
    mcpServers,
    webTools: cfg.webTools ?? null,
    ...(before.network ? { network: before.network } : {}),
    ...(before.workspace ? { workspace: before.workspace } : {}),
    ...(cfg.delegate ? { delegate: cfg.delegate } : {}),
  });
  for (const e of copies) {
    const { queue: _queue, ...def } = camelConfigFor({ ...next, multiagent: null }, { model: { anthropicDirect: true } });
    // Keep the model and skill slugs the definition was made with (resolved when the session was created).
    const prevDef = await cma.tenant.getDefinition(e.slug);
    // The copies' new servers get the session's vault credentials too.
    if (doc.vaults?.ids.length && def.mcpServers?.length) def.mcpServers = await bindRosterDefinition(cma, doc, e.slug, def.mcpServers);
    await refreshRosterDefinition(cma, e.slug, {
      ...def,
      ...(prevDef?.config.model ? { model: prevDef.config.model } : {}),
      ...(prevDef?.config.skills ? { skills: prevDef.config.skills } : {}),
    });
  }
  const after = await v2<CamelState>(cma, "GET", `/v2/agents/${key}`);
  assertSandboxPolicyConfirmed(
    "The session's agent",
    sandboxPolicyKeys(before.network, before.workspace),
    sandboxPolicyKeys(after.network, after.workspace),
  );
  doc.policy = SESSION_POLICY;
  // Events already in the transcript keep the tools they ran under (`mapping.ts` `ToolRevision`).
  doc.toolRevisions = appendToolRevision(doc.toolRevisions, current, lastSeq);
  return next;
}

/** The seq of the newest message in the session agent's history (0 when it has none). */
async function historyLastSeq(cma: Cma, doc: SessionDoc): Promise<number> {
  const res = await getAgentStub(cma.env, doc.camelAgentId).getHistory({ before: Number.MAX_SAFE_INTEGER, limit: 1 });
  return (res.messages as HistoryMessage[]).reduce((max, m) => Math.max(max, m.seq), 0);
}

/**
 * The session agent's MCP servers with their stored header values, for a tools update to carry over. A value the
 * agent's object could not open (`tool_header_unsealable`, `tool_header_key_unknown`) comes back sealed: the update
 * is refused by name rather than writing it back or dropping it.
 */
async function keptMcpServers(cma: Cma, doc: SessionDoc): Promise<McpServerSpec[]> {
  const current = await getAgentStub(cma.env, doc.camelAgentId).getState();
  if (current.tenantId !== cma.auth.tenantId || current.key !== doc.camelKey) throw notFound("Session", doc.session.id as string);
  for (const m of current.mcpServers ?? []) {
    for (const [name, value] of Object.entries(m.headers ?? {})) {
      if (isSealedHeaderValue(value)) {
        throw new CompatError(
          500,
          typeForStatus(500),
          `MCP server '${m.name}' header '${name}' can't be decrypted, so the update can't keep it; nothing was changed. Set the header again through PUT /v2/agents/${doc.camelKey}`,
        );
      }
    }
  }
  return current.mcpServers ?? [];
}

/** Whether a session created before `SESSION_POLICY` 2 runs looser MCP rules than its toolsets say. */
function mcpPolicyNeedsRepair(agent: Json): boolean {
  return ((agent.tools as Json[]) ?? []).some((t) => {
    if (t.type !== "mcp_toolset") return false;
    const def = (t.default_config ?? {}) as Json;
    const configs = (t.configs as Json[]) ?? [];
    const policyOf = (c: Json) => (c.permission_policy as Json | undefined)?.type;
    const askWithExceptions = policyOf(def) === "always_ask" && configs.some((c) => c.enabled && policyOf(c) === "always_allow");
    const disabledUnderEnabled = def.enabled !== false && configs.some((c) => c.enabled === false);
    return askWithExceptions || disabledUnderEnabled;
  });
}

/**
 * Before a session created under the old MCP mapping takes another event, give its camelRun agent the corrected
 * approval list and MCP deny lists. A security repair, not a caller's change: it is applied on the agent's object
 * directly, so a run-scoped key can still send events. MCP servers keep whatever else they carry (headers added
 * through /v2); approval entries added through /v2 are kept.
 */
async function repairSessionPolicy(cma: Cma, doc: SessionDoc): Promise<void> {
  if (doc.policy === SESSION_POLICY || !mcpPolicyNeedsRepair(doc.session.agent as Json)) return;
  const cfg = camelConfigFor(doc.session.agent as Json, { model: { anthropicDirect: true } });
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const current = await stub.getState();
  if (current.tenantId !== cma.auth.tenantId || current.key !== doc.camelKey) throw notFound("Session", doc.session.id as string);
  const deny = new Map((cfg.mcpServers ?? []).map((m) => [m.name, m.denyTools]));
  const mcpServers = (current.mcpServers ?? []).map((m) => {
    const d = deny.get(m.name);
    return d ? { ...m, denyTools: d } : m;
  });
  const approvalRequired = [...new Set([...(cfg.approvalRequired ?? []), ...(current.approvalRequired ?? []).filter((e) => !e.startsWith("!"))])];
  await stub.initAgent({ id: doc.camelAgentId, tenantId: cma.auth.tenantId, key: doc.camelKey, approvalRequired, mcpServers });
  console.log({ message: "anthropic compat session policy repaired", request_id: cma.requestId, session_id: doc.session.id });
  doc.policy = SESSION_POLICY;
  await saveSession(cma, doc);
}

/**
 * Before a session with vaults takes another event, re-resolve its vault credentials, as Anthropic re-resolves them
 * during a session: a rotated token, an archived or deleted credential, or a new credential for one of its MCP servers
 * takes effect at the next turn. Only when the binding changed is the agent's object updated (MCP headers only).
 */
async function syncSessionVaults(cma: Cma, doc: SessionDoc): Promise<void> {
  const vaults = doc.vaults;
  if (!vaults?.ids.length) return;
  let changed = false;
  const servers = (((doc.session.agent as Json).mcp_servers as Json[]) ?? []).map((m) => ({ name: String(m.name), url: String(m.url) }));
  const own = bindingOf(vaults.bound, null);
  if (await vaultBindingChanged(cma, { ids: vaults.ids, bound: own }, servers)) {
    const stub = getAgentStub(cma.env, doc.camelAgentId);
    const current = await stub.getState();
    if (current.tenantId !== cma.auth.tenantId || current.key !== doc.camelKey) throw notFound("Session", doc.session.id as string);
    const applied = await withVaultCredentials(cma, vaults.ids, current.mcpServers ?? [], own);
    await stub.initAgent({ id: doc.camelAgentId, tenantId: cma.auth.tenantId, key: doc.camelKey, mcpServers: applied.servers });
    doc.vaults = { ...doc.vaults!, ids: vaults.ids, bound: { ...rosterBindings(doc.vaults!.bound), ...applied.bound } };
    changed = true;
  }
  // `environment_variable` credentials: a new one gets a placeholder, an archived or deleted one leaves the sandbox. A
  // rotation needs nothing here: the egress gateway reads the secret on each request.
  if (await vaultEnvChanged(cma, doc.vaults!)) {
    const stub = getAgentStub(cma.env, doc.camelAgentId);
    const current = await stub.getState();
    if (current.tenantId !== cma.auth.tenantId || current.key !== doc.camelKey) throw notFound("Session", doc.session.id as string);
    const applied = await withVaultEnv(cma, vaults.ids, current.egressSecrets ?? []);
    // The GitHub repositories' bindings are not the vaults': kept as they are.
    const repos = (current.egressSecrets ?? []).filter((b) => b.kind === "github");
    const all = [...applied.egressSecrets, ...repos].sort((a, b) => a.name.localeCompare(b.name));
    const want = all.length ? all : null;
    await stub.initAgent({ id: doc.camelAgentId, tenantId: cma.auth.tenantId, key: doc.camelKey, egressSecrets: want });
    doc.vaults = { ...doc.vaults!, env: applied.env };
    changed = true;
  }
  // Roster definitions: a thread started from now on gets the current credentials (one already running keeps its own).
  // Delegated and workflow roster definitions alike (a `wag` credential binds to either).
  for (const e of allSessionRoster(doc)) {
    const def = await cma.tenant.getDefinition(e.slug);
    const defServers = def?.config.mcpServers ?? [];
    if (!def || defServers.length === 0) continue;
    if (!(await vaultBindingChanged(cma, { ids: vaults.ids, bound: bindingOf(doc.vaults!.bound, e.slug) }, defServers))) continue;
    await refreshRosterDefinition(cma, e.slug, { ...def.config, mcpServers: await bindRosterDefinition(cma, doc, e.slug, defServers) });
    changed = true;
  }
  if (changed) await saveSession(cma, doc);
}

/** Tool and vault updates re-save an existing roster entry. Resolve retired pins without changing the session snapshot. */
function refreshRosterDefinition(cma: Cma, slug: string, config: AgentUpsertInput) {
  const retired = retirementOf(config.model, cma.env);
  return cma.tenant.upsertDefinition(slug, retired ? { ...config, model: retired.replacement } : config);
}

/** A multiagent session's bindings of its roster definitions (the `<slug>/<server>` keys). */
function rosterBindings(bound: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(bound).filter(([k]) => k.includes("/")));
}

/** A roster definition's MCP servers with the session's vault credentials, recorded under its slug. */
async function bindRosterDefinition(cma: Cma, doc: SessionDoc, slug: string, servers: McpServerSpec[]): Promise<McpServerSpec[]> {
  const vaults = doc.vaults!;
  const applied = await withVaultCredentials(cma, vaults.ids, servers, bindingOf(vaults.bound, slug));
  const others = Object.fromEntries(Object.entries(vaults.bound).filter(([k]) => !k.startsWith(`${slug}/`)));
  doc.vaults = { ...vaults, ids: vaults.ids, bound: { ...others, ...prefixBinding(slug, applied.bound) } };
  return applied.servers;
}

function messageIdsOf(doc: SessionDoc): MessageIdScheme {
  return doc.ids === 2 ? "prev" : "seq";
}

interface Cma {
  env: Env;
  exec: ExecutionContext;
  auth: AuthContext;
  bearer: string;
  /** sha256 of the bearer and the tenant it names (`parseRequestCredentials`); not yet verified. */
  tokenHash: string;
  origin: string;
  tenant: ReturnType<typeof getTenantStub>;
  internal: InternalFetch;
  direct: DirectHandlers;
  requestId: string;
  /** The incoming request (the key of `requestIds` and `verifiedTenants`). */
  request: Request;
}

type C = Context<{ Bindings: Env }>;

/** Each request's id, set first by the app's middleware: the `request-id` header, error bodies and log lines. */
const requestIds = new WeakMap<Request, string>();
/**
 * The tenant of each request whose key was verified (`authenticate`, `authorize`): its response names the account's
 * organization and workspace, as Anthropic's do (`identity.ts`). Never set from an unverified key.
 */
const verifiedTenants = new WeakMap<Request, string>();

function bearerFrom(req: Request): string | null {
  const auth = req.headers.get("authorization");
  const m = auth ? /^Bearer\s+(.+)$/i.exec(auth) : null;
  if (m?.[1]) return m[1].trim();
  const key = req.headers.get("x-api-key");
  return key?.trim() || null;
}

/**
 * The caller's credential, checked for shape only. `route` then verifies it with `authenticateRequest`; the hot paths
 * (`fastRoute`) verify it in the same TenantDO call that reads what they need (`TenantDO.compatAuthorize`).
 */
async function cmaCredentials(c: C, internal: InternalFetch, direct: DirectHandlers): Promise<Cma> {
  const token = bearerFrom(c.req.raw);
  if (!token) throw new CompatError(401, "authentication_error", "Send a camelRun API key as x-api-key or Authorization: Bearer");
  if (token.startsWith("agt_tok_")) {
    throw new CompatError(403, "permission_error", "Use a tenant API key (cr_live_…); agent tokens cannot use the Managed Agents API");
  }
  if (!token.startsWith("cr_live_")) {
    // Never echo the credential: an Anthropic key sent here by mistake is not repeated back or logged.
    throw new CompatError(401, "authentication_error", "Invalid API key: use a camelRun API key (cr_live_…)");
  }
  // Only the bearer travels on: an X-Admin-Key or X-Tenant-Id sent to the facade is ignored.
  const authed = new Request(c.req.url, { headers: { authorization: `Bearer ${token}` } });
  // Its errors (an unparsable key) carry their status and never repeat the credential.
  const creds = await parseRequestCredentials(c.env, authed);
  if (creds.kind !== "tenant") throw new CompatError(403, "permission_error", "Use a tenant API key (cr_live_…)");
  return {
    env: c.env,
    exec: c.executionCtx as unknown as ExecutionContext,
    auth: { kind: "tenant", tenantId: creds.tenantId, scopes: [] },
    bearer: token,
    tokenHash: creds.tokenHash,
    origin: new URL(c.req.url).origin,
    tenant: getTenantStub(c.env, creds.tenantId),
    internal,
    direct,
    requestId: requestIds.get(c.req.raw) ?? newRequestId(),
    request: c.req.raw,
  };
}

/** `authenticateRequest`, as every non-hot route does: its errors (invalid key, suspended account) keep their status. */
async function authenticate(c: C, cma: Cma): Promise<void> {
  const auth = await authenticateRequest(c.env, new Request(c.req.url, { headers: { authorization: `Bearer ${cma.bearer}` } }));
  if (auth.kind !== "tenant") throw new CompatError(403, "permission_error", "Use a tenant API key (cr_live_…)");
  cma.auth = auth;
  cma.tenant = getTenantStub(c.env, auth.tenantId);
  verifiedTenants.set(c.req.raw, auth.tenantId);
}

function scopeError(scope: string | readonly string[]): CompatError {
  return new CompatError(403, "permission_error", `This API key lacks the ${Array.isArray(scope) ? scope.join(" or ") : scope} scope`);
}

type AuthorizeParams = Omit<Parameters<ReturnType<typeof getTenantStub>["compatAuthorize"]>[0], "tokenHash" | "scope">;
type Authorized = Awaited<ReturnType<ReturnType<typeof getTenantStub>["compatAuthorize"]>>;

/**
 * Verifies the key, checks `scope` and reads what `params` names in one TenantDO round trip. The errors are the ones
 * `route` gives (an invalid key or suspended account first, then the scope), before any other.
 */
async function authorize(cma: Cma, scope: string | readonly string[], params: AuthorizeParams = {}): Promise<Authorized> {
  const out = await cma.tenant.compatAuthorize({ tokenHash: cma.tokenHash, scope, ...params });
  if (out.auth.kind !== "tenant") throw new CompatError(403, "permission_error", "Use a tenant API key (cr_live_…)");
  cma.auth = out.auth;
  verifiedTenants.set(cma.request, out.auth.tenantId);
  if (out.scopeDenied) throw scopeError(scope);
  return out;
}

/** A deferred validation result: computed before the TenantDO call, thrown after the authentication errors. */
type Checked<T> = { ok: true; value: T } | { ok: false; error: unknown };
async function check<T>(fn: () => T | Promise<T>): Promise<Checked<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error };
  }
}
function unwrap<T>(r: Checked<T>): T {
  if (!r.ok) throw r.error;
  return r.value;
}

function skillDeps(cma: Cma): SkillDeps {
  return { tenant: cma.tenant, v2: (method, path, body) => v2(cma, method, path, body) };
}

/** What resolving an agent's `skills` reads: facade skills, and whether a camelRun skill of a given slug exists. */
function skillRefDeps(cma: Cma) {
  return {
    tenant: cma.tenant,
    camelSkillExists: async (slug: string) => {
      try {
        return (await getSkillStore(cma.env).getSkill(cma.auth.tenantId, slug)) !== null;
      } catch {
        return false; // not a valid slug, so no such skill
      }
    },
  };
}

/** Calls one of the worker's own `/v2` routes as the same tenant credential. */
async function v2<T = Json>(cma: Cma, method: string, path: string, body?: unknown): Promise<T> {
  const req = new Request(`${cma.origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${cma.bearer}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await cma.internal(req, cma.env, cma.exec);
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const err = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
    const code = err?.code ? `${err.code}: ` : "";
    throw new CompatError(res.status, typeForStatus(res.status), `${code}${err?.message ?? `camelRun returned ${res.status}`}`);
  }
  return parsed as T;
}

/** Elapsed ms per step for a `Server-Timing` response header (`load;dur=12, agent;dur=480`). */
class ServerTiming {
  private readonly steps: Array<[string, number]> = [];
  private last = Date.now();
  mark(name: string): void {
    const now = Date.now();
    this.steps.push([name, now - this.last]);
    this.last = now;
  }
  header(): string {
    return this.steps.map(([name, ms]) => `${name};dur=${ms}`).join(", ");
  }
  headers(): Record<string, string> {
    return { "Server-Timing": this.header() };
  }
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function pid(c: C, kind: string): string {
  const id = c.req.param("id") ?? "";
  if (!ID_RE.test(id)) throw notFound(kind, id);
  return id;
}

/** Reads a JSON object body, refusing more than `maxBytes` before parsing it. */
async function readJson(c: C, maxBytes = MAX_BODY_BYTES): Promise<Json> {
  const req = c.req.raw;
  const tooLarge = () => new CompatError(413, "request_too_large", `Request body exceeds ${maxBytes} bytes`);
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  let text = "";
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const ch of chunks) {
      buf.set(ch, off);
      off += ch.byteLength;
    }
    text = new TextDecoder().decode(buf);
  }
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Request body must be a JSON object");
  return body as Json;
}

function limitParam(c: C, def = 20, max = 1000): number {
  const raw = c.req.query("limit");
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw invalid(`limit must be 1..${max}`);
  return n;
}

function pageParam(c: C): string | undefined {
  const page = c.req.query("page");
  if (!page) return undefined;
  if (page.length > 300) throw invalid("Invalid page cursor");
  return page;
}

/**
 * A list's `created_at[...]` bounds (RFC 3339) → a test of an object's `created_at`. Only the bounds the endpoint takes
 * are read; one that is not a date is a 400 rather than ignored.
 */
function createdAtParam(c: C, bounds: ReadonlyArray<"gt" | "gte" | "lt" | "lte">): (createdAt: unknown) => boolean {
  const tests: Array<(t: number) => boolean> = [];
  for (const b of bounds) {
    const raw = c.req.query(`created_at[${b}]`);
    if (raw === undefined) continue;
    const at = Date.parse(raw);
    if (!raw || !Number.isFinite(at)) throw invalid(`created_at[${b}] must be an RFC 3339 time`);
    tests.push(b === "gt" ? (t) => t > at : b === "gte" ? (t) => t >= at : b === "lt" ? (t) => t < at : (t) => t <= at);
  }
  return (createdAt) => {
    if (tests.length === 0) return true;
    const t = Date.parse(String(createdAt ?? ""));
    return Number.isFinite(t) && tests.every((test) => test(t));
  };
}

function boolParam(c: C, name: string): boolean {
  const v = c.req.query(name);
  return v === "true" || v === "1";
}

/** Where this tenant's `claude-*` models go (`modelRouteFor`). */
async function modelRoute(cma: Cma, prefetched?: Pick<Authorized, "providers" | "providersFailed">): Promise<ModelRoute> {
  // A failed lookup is not "no key": it would route a BYOK tenant onto the platform's key.
  const failed = () => new ApiError(503, "provider_key_lookup_failed", "Could not read this account's provider keys; try again");
  if (prefetched?.providersFailed) throw failed();
  const providers = prefetched?.providers ?? await cma.tenant.listProviders().catch((error: unknown) => {
    console.error(JSON.stringify({ event: "provider_key_lookup_failed", source: "compat:anthropic", error: error instanceof Error ? error.message : String(error) }));
    throw failed();
  });
  return modelRouteFor({
    tenantHasKey: providers.some((p) => p.provider === "anthropic"),
    platformHasKey: Boolean(cma.env.ANTHROPIC_API_KEY),
    isPriced: hasKnownModelPrice,
  });
}

/**
 * The importer's model mapping: the ref a session on `modelId` runs as for this tenant (`camelModelFor`), refused when
 * a platform-billed run on it could not be priced, so the report says so instead of the first run failing.
 */
async function importModelMapper(cma: Cma): Promise<(modelId: string) => Promise<string>> {
  const providers = await cma.tenant.listProviders().catch(() => []);
  const route = await modelRoute(cma);
  return async (modelId) => {
    // Refused as model_retired (with the replacement) rather than imported to fail on its first run.
    assertManagedModelNotRetired(modelId);
    const ref = camelModelFor(modelId, route);
    const provider = ref.split("/")[0];
    if (providers.some((p) => p.provider === provider)) return ref;
    try {
      await warmOpenRouterPrice(ref);
    } catch (err) {
      throw new Error(`OpenRouter's prices could not be loaded to check '${ref}' (${(err as Error).message})`);
    }
    if (!hasKnownModelPrice(ref)) {
      throw new Error(`'${ref}' has no known price, so platform-billed runs on it fail with model_price_unknown`);
    }
    return ref;
  };
}

/** The runtime's SSRF guard for outbound URLs, applied to MCP server URLs when they are written. */
function mcpUrlGuard(env: Env): (url: string) => void {
  return (url) => {
    assertSafeWebhookUrl(url, env);
  };
}

// ---- Agents ----

const versionId = (agentId: string, version: number) => `${agentId}@${String(version).padStart(8, "0")}`;

async function loadAgent(cma: Cma, id: string): Promise<AgentDoc> {
  const doc = (await cma.tenant.compatGet(NS_AGENT, id)) as AgentDoc | null;
  if (!doc) throw notFound("Agent", id);
  return doc;
}

async function putAgent(cma: Cma, agent: Json): Promise<void> {
  const id = agent.id as string;
  await cma.tenant.compatPut(NS_AGENT_VERSION, versionId(id, agent.version as number), agent, id);
  await cma.tenant.compatPut(NS_AGENT, id, { agent });
}

/**
 * Structured output (a JSON format or schema the reply must follow) is not part of the Managed Agents agent or session
 * API, and camelRun does not apply one to a facade agent: a request that sets one is refused, never run without it.
 */
const STRUCTURED_OUTPUT_FIELDS = ["output_config", "output_format", "response_format", "outputs"] as const;

function rejectStructuredOutput(body: Json, where: string): void {
  for (const k of STRUCTURED_OUTPUT_FIELDS) {
    if (body[k] !== undefined && body[k] !== null) {
      throw notSupported(`${where}.${k} (structured output: ask for the format in the agent's system prompt or the user message)`);
    }
  }
}

function buildAgent(env: Env, body: Json, base: Json | null): Json {
  const merged: Json = { ...(base ?? {}) };
  rejectStructuredOutput(body, "agent");
  if (body.model !== null && typeof body.model === "object") rejectStructuredOutput(body.model as Json, "agent.model");
  // Validated and merged here; `withRoster` pins the roster's versions before the agent is saved.
  merged.multiagent = normalizeMultiagent(body.multiagent, (base?.multiagent as Json | null | undefined) ?? null);
  if (body.execution_identity !== undefined && body.execution_identity !== null) {
    const t = (body.execution_identity as Json).type;
    if (t !== "service_account") throw notSupported(`execution_identity type '${String(t)}'`);
  }
  if (!base || body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 256) throw invalid("name is required (1-256 characters)");
    merged.name = body.name;
  }
  if (!base || body.model !== undefined) merged.model = normalizeModel(body.model);
  for (const k of ["description", "system"] as const) {
    if (body[k] !== undefined || !base) {
      const v = body[k] ?? null;
      if (v !== null && typeof v !== "string") throw invalid(`${k}: expected a string`);
      if (typeof v === "string" && v.length > 200_000) throw invalid(`${k} is longer than 200000 characters`);
      merged[k] = v;
    }
  }
  if (body.mcp_servers !== undefined || !base) {
    merged.mcp_servers = normalizeMcpServers(restoreRedactedMcpUrls(body.mcp_servers, base?.mcp_servers), mcpUrlGuard(env));
  }
  if (body.tools !== undefined || body.mcp_servers !== undefined || !base) {
    const names = new Set(((merged.mcp_servers as Json[]) ?? []).map((s) => s.name as string));
    merged.tools = normalizeTools(body.tools === undefined ? (base?.tools ?? []) : body.tools, names);
  }
  if (body.skills !== undefined || !base) merged.skills = normalizeSkills(body.skills);
  merged.metadata = normalizeMetadata(body.metadata, (base?.metadata as Record<string, string>) ?? {});
  merged.execution_identity = { type: "service_account" };
  merged.type = "agent";
  return merged;
}

function agentChanged(a: Json, b: Json): boolean {
  const keys = ["name", "model", "description", "system", "mcp_servers", "tools", "skills", "metadata", "multiagent"];
  return keys.some((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

/** `resolveMultiagent` against this tenant's agents: pins roster versions and checks every member. */
async function withRoster(cma: Cma, agent: Json): Promise<Json> {
  const multiagent = await resolveMultiagent((agent.multiagent as Json | null) ?? null, agent, async (id, version) => {
    const doc = (await cma.tenant.compatGet(NS_AGENT, id)) as AgentDoc | null;
    if (!doc) return null;
    if (version === undefined || version === doc.agent.version) return doc.agent;
    return (await cma.tenant.compatGet(NS_AGENT_VERSION, versionId(id, version))) as Json | null;
  });
  return { ...agent, multiagent };
}

// ---- Environments ----

function normalizeEnvConfig(raw: unknown): Json {
  if (raw === undefined || raw === null) {
    return { networking: { type: "unrestricted" }, packages: emptyPackages(), type: "cloud" };
  }
  const cfg = raw as Json;
  if (cfg.type === "self_hosted") throw notSupported("self_hosted environments (camelRun runs tools in its own containers)");
  if (cfg.type !== "cloud") throw invalid("config.type must be 'cloud'");
  const networking = normalizeNetworking(cfg.networking);
  const packages = recordedPackages(cfg.packages);
  // Validated as camelRun builds them (apt from Debian's signed archive; pip, npm, cargo, go; gem needs Ruby, which
  // the image lacks).
  environmentSandbox({ packages, networking });
  return { networking, packages, type: "cloud" };
}

/**
 * The camelRun sandbox environment of an environment's `packages` (null: none). Its packages install once (apt as
 * root in a build container that reaches only the Debian mirror, the others as the sandbox user), and every session's
 * VM boots from the snapshot. Under `limited` networking packages need `allow_package_managers`, as at Anthropic.
 */
function environmentSandbox(cfg: Json): SandboxEnvironment | null {
  const packages = recordedPackages(cfg.packages);
  const sandbox = normalizeSandboxEnvironment({
    packages: { system: packages.apt, pip: packages.pip, npm: packages.npm, cargo: packages.cargo, go: packages.go, gem: packages.gem },
  }, "config");
  const net = (cfg.networking ?? {}) as Json;
  if (sandbox && net.type === "limited" && !net.allow_package_managers) {
    throw invalid("config.packages under limited networking needs networking.allow_package_managers: true (the install reaches only the package-manager hosts)");
  }
  return sandbox;
}

/**
 * The camelRun policy (networking, workspace access, packages) of a session on `environment`, for new and imported
 * sessions alike. An imported session whose environment is unknown gets no network (limited, no hosts) rather than
 * unrestricted egress, and the bare image, and takes no new messages until the environment is imported
 * (`resolveImportedEnvironment`). An imported environment's packages camelRun cannot install are reported on
 * the environment (needs_action, refusing new sessions); the imported transcript is still copied without them.
 */
function sessionPolicy(
  cmaEnv: Env,
  environment: Json | null,
  agent: Json,
  opts?: { imported?: boolean },
): { network: NetworkPolicy | null; workspace: WorkspaceAccess | undefined; sandbox: SandboxEnvironment | null } {
  const workspace = sessionWorkspace(environment, useCloudflareCamelfsBackend(cmaEnv));
  if (!environment) return { network: NO_NETWORK, workspace, sandbox: null };
  const network = sessionNetwork(environment, agent, opts);
  let sandbox: SandboxEnvironment | null = null;
  try {
    sandbox = environmentSandbox((environment.config ?? {}) as Json);
  } catch (err) {
    if (!opts?.imported) throw err;
  }
  return { network, workspace, sandbox };
}

const PACKAGE_MANAGERS = ["apt", "cargo", "gem", "go", "npm", "pip"] as const;
/** No egress at all: an imported session whose environment is unknown. */
const NO_NETWORK: NetworkPolicy = { allowedHosts: [] };

/** `networking` as stored. `limited` is enforced for every session on the environment (`sessionNetwork`). */
function normalizeNetworking(raw: unknown): Json {
  const net = (raw ?? { type: "unrestricted" }) as Json;
  if (net.type === "unrestricted") return { type: "unrestricted" };
  if (net.type !== "limited") throw invalid("config.networking.type must be 'unrestricted' or 'limited'");
  const list = net.allowed_hosts ?? [];
  if (!Array.isArray(list) || list.length > MAX_ALLOWED_HOSTS) {
    throw invalid(`config.networking.allowed_hosts: at most ${MAX_ALLOWED_HOSTS} host names`);
  }
  const hosts: string[] = [];
  for (const h of list) {
    const host = normalizeHostPattern(h);
    if (!host) {
      throw invalid(
        `config.networking.allowed_hosts: '${String(h).slice(0, 100)}' is not a host name ` +
          "(use 'example.com' or '*.example.com'; no scheme, port, path or IP address)",
      );
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return {
    allow_mcp_servers: Boolean(net.allow_mcp_servers),
    allow_package_managers: Boolean(net.allow_package_managers),
    allowed_hosts: hosts,
    type: "limited",
  };
}

function recordedPackages(raw: unknown): ReturnType<typeof emptyPackages> {
  const pk = (raw ?? {}) as Json;
  const packages = emptyPackages();
  for (const k of PACKAGE_MANAGERS) {
    if (Array.isArray(pk[k])) packages[k] = (pk[k] as unknown[]).filter((p): p is string => typeof p === "string").slice(0, 500);
  }
  return packages;
}

/**
 * The camelRun network policy a session on `environment` runs under (null: unrestricted). Re-validates the stored
 * config, so an environment stored before a setting was refused (or imported with it) refuses new sessions too.
 * With `allow_mcp_servers: false`, every MCP server must be on an allowed host, as Managed Agents requires.
 */
function sessionNetwork(environment: Json, agent: Json, opts?: { imported?: boolean }): NetworkPolicy | null {
  const cfg = (environment.config ?? {}) as Json;
  const networking = opts?.imported ? normalizeNetworking(cfg.networking) : (normalizeEnvConfig(cfg).networking as Json);
  if (networking.type !== "limited") return null;
  const allowedHosts = networking.allowed_hosts as string[];
  const network = networkOfNetworking(networking);
  if (!networking.allow_mcp_servers) {
    for (const server of (agent.mcp_servers as Json[]) ?? []) {
      let host = "";
      try {
        host = new URL(String(server.url)).hostname;
      } catch {
        /* an unparsable URL is not on any allowed host */
      }
      if (!hostMatches(host, allowedHosts)) {
        throw invalid(
          `MCP server '${String(server.name)}' (${host || "invalid URL"}) is not in the environment's networking.allowed_hosts; ` +
            "add its host or set allow_mcp_servers: true",
        );
      }
    }
  }
  if (!opts?.imported) assertWebDomainsWithinHosts(agent, allowedHosts);
  return network;
}

/**
 * The camelRun network policy of a stored `networking` (null: unrestricted). The agent only checks against it
 * (`sessionNetwork`), so it is the same for every session on the environment.
 */
function networkOfNetworking(networking: Json): NetworkPolicy | null {
  if (networking.type !== "limited") return null;
  return normalizeNetworkPolicy({ allowedHosts: networking.allowed_hosts as string[], packageManagers: Boolean(networking.allow_package_managers) });
}

/**
 * What every session on `environment` builds its sandbox from: the packages' environment and the network it is built
 * under (null: no packages). Sessions key their build by these two (`sandboxEnvKey`), so a build started from them at
 * environment create is the one the first session finds, often ready.
 */
export function environmentBuildPlan(environment: Json): { sandbox: SandboxEnvironment; network: NetworkPolicy | null } | null {
  const cfg = normalizeEnvConfig((environment.config ?? null) as Json | null);
  const sandbox = environmentSandbox(cfg);
  return sandbox ? { sandbox, network: networkOfNetworking(cfg.networking as Json) } : null;
}

/**
 * Starts the build of an environment's packages when it is created or its config changes, as Managed Agents does,
 * instead of at its first session: the first session then waits only for what is left of it. In the background: the
 * response does not wait, and a deployment without environment builds (501 environment_unsupported) says so at its
 * first session, as before.
 */
function prebuildEnvironment(cma: Cma, environment: Json): void {
  let plan: ReturnType<typeof environmentBuildPlan>;
  try {
    plan = environmentBuildPlan(environment);
  } catch {
    // Not buildable as stored (an imported config camelRun refuses): its sessions report why.
    return;
  }
  if (!plan) return;
  cma.exec.waitUntil(
    ensureSandboxEnvironment(cma.env, cma.auth.tenantId, plan.sandbox, plan.network, { retry: true }).then(
      (status) => console.log(JSON.stringify({ event: "cma_environment_prebuild", environmentId: environment.id, envKey: status.envKey, state: status.state })),
      (err) => {
        if (err instanceof ApiError && err.code === "environment_unsupported") return;
        console.warn(JSON.stringify({ event: "cma_environment_prebuild_failed", environmentId: environment.id, error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) }));
      },
    ),
  );
}

/**
 * Under `limited` networking the environment's `allowed_hosts` also limits web_search and web_fetch, so an enabled web
 * tool's `allowed_domains` entry must be within them, as Managed Agents checks on session create and update: an entry's
 * host must match an `allowed_hosts` entry (exact, or `*.` for subdomains). `docs.example.com` is within
 * `["docs.example.com"]` or `["*.example.com"]`, not `["example.com"]`.
 */
function assertWebDomainsWithinHosts(agent: Json, allowedHosts: string[]): void {
  for (const t of (agent.tools as Json[]) ?? []) {
    if (t.type !== TOOLSET_TYPE) continue;
    for (const c of (t.configs as Json[]) ?? []) {
      if (!c.enabled || (c.name !== "web_search" && c.name !== "web_fetch") || !Array.isArray(c.allowed_domains)) continue;
      for (const d of c.allowed_domains as string[]) {
        const host = parseDomainEntry(d).host;
        if (!hostMatches(host, allowedHosts)) {
          throw invalid(
            `${String(c.name)}.allowed_domains: '${d}' is not within the environment's networking.allowed_hosts; ` +
              "add the host to allowed_hosts or remove the entry from allowed_domains",
          );
        }
      }
    }
  }
}

function emptyPackages(): Json & Record<"apt" | "cargo" | "gem" | "go" | "npm" | "pip", string[]> {
  return { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [], type: "packages" };
}

/**
 * Imported environments keep their recorded config even when it names features we do not run: `packages` stay
 * recorded (new sessions on the environment are then refused until they are removed). Never wider than at
 * Anthropic: networking that does not parse is stored as `limited` with no hosts.
 */
function normalizeEnvConfigLenient(raw: unknown): Json {
  const cfg = (raw && typeof raw === "object" ? raw : {}) as Json;
  let networking: Json;
  try {
    networking = normalizeNetworking(cfg.networking);
  } catch {
    networking = { allow_mcp_servers: false, allow_package_managers: false, allowed_hosts: [], type: "limited" };
  }
  return { networking, packages: recordedPackages(cfg.packages), type: "cloud" };
}

async function loadEnv(cma: Cma, id: string): Promise<Json> {
  const doc = await cma.tenant.compatGet(NS_ENV, id);
  if (!doc) throw notFound("Environment", id);
  return doc.environment as Json;
}

function envResponse(c: C, environment: Json): Response {
  return c.json(environment, 200);
}

// ---- Sessions ----

/** The session id an `Idempotency-Key` names, in this tenant (`sesn_01` and 22 characters, as `newId`). */
async function idempotentSessionId(tenantId: string, key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`cma-session:${tenantId}:${key}`)));
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghijkmnopqrstuvwxyz";
  return `sesn_01${[...digest.slice(0, 22)].map((b) => alphabet[b % alphabet.length]).join("")}`;
}

async function loadSession(cma: Cma, id: string): Promise<SessionDoc> {
  return sessionDoc(await cma.tenant.compatGet(NS_SESSION, id), id);
}

function sessionDoc(raw: unknown, id: string): SessionDoc {
  const doc = raw as SessionDoc | null;
  // A session document only ever names the keyed agent of its own id in this tenant.
  if (!doc || doc.camelKey !== `cma_${id}` || typeof doc.camelAgentId !== "string") throw notFound("Session", id);
  return doc;
}

/** A session route's id and document in the same round trip as the key check, with `route`'s error order. */
async function authorizeSession(
  c: C,
  cma: Cma,
  scope: string | readonly string[],
  run?: Omit<NonNullable<AuthorizeParams["run"]>, "requireDoc" | "idOrKey" | "defaultModel">,
): Promise<{ doc: SessionDoc; authorized: Authorized }> {
  const id = await check(() => pid(c, "Session"));
  const authorized = await authorize(cma, scope, id.ok
    ? {
        docs: [{ namespace: NS_SESSION, id: id.value }],
        ...(run ? { run: { ...run, requireDoc: 0, idOrKey: `cma_${id.value}`, defaultModel: storedModelId(undefined, cma.env) } } : {}),
      }
    : {});
  try {
    return { doc: sessionDoc(authorized.docs[0], unwrap(id)), authorized };
  } catch (err) {
    await releasePreparedSlot(cma, authorized, run?.preacquireRunId, "authorize_session_failed");
    throw err;
  }
}

/** A slot `compatAuthorize` took for a run that will not start. */
async function releasePreparedSlot(cma: Cma, authorized: Authorized, runId: string | undefined, reason: string): Promise<void> {
  if (authorized.run?.slotAcquired && runId) {
    await releasePreacquiredSlot(cma.tenant, runId, { tenantId: cma.auth.tenantId, reason });
  }
}

async function saveSession(cma: Cma, doc: SessionDoc): Promise<void> {
  await cma.tenant.compatPut(NS_SESSION, doc.session.id as string, doc, (doc.session.agent as Json).id as string);
}

interface SessionState {
  runs: RunRecord[];
  pending: PendingInput[];
  activeRunId: string | null;
}

async function readSessionState(cma: Cma, doc: SessionDoc, readRuns?: () => Promise<RunStateRead>): Promise<SessionState> {
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const [runState, pendingRuns] = await Promise.all([readRuns ? readRuns() : stub.getRunState(), stub.getRunsWithPendingInputs()]);
  const pending: PendingInput[] = [];
  for (const run of pendingRuns) {
    for (const inp of run.inputs ?? []) {
      if (inp.status === "pending") {
        pending.push({ id: inp.id, runId: inp.runId, toolCallId: inp.toolCallId, kind: inp.kind, prompt: inp.prompt });
      }
    }
  }
  return { runs: runState.runs, pending, activeRunId: runState.activeRunId };
}

const HISTORY_PAGE = 500;
/** A listing reads at most this many history pages (100k messages); past it the oldest are left out. */
const MAX_HISTORY_PAGES = 200;

async function readHistory(cma: Cma, doc: SessionDoc, after = 0): Promise<{ messages: HistoryMessage[]; maxSeq: number }> {
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const messages: HistoryMessage[] = [];
  let cursor = after;
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const res = await stub.getHistory({ after: cursor, limit: HISTORY_PAGE, usage: true });
    for (const m of res.messages) messages.push(m as HistoryMessage);
    if (res.messages.length < HISTORY_PAGE || res.nextAfter <= cursor) break;
    cursor = res.nextAfter;
  }
  const maxSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : after;
  return { messages, maxSeq };
}

/** Where the history ends now: enough of its newest messages to know the open tool calls of the last turn. */
async function historyTail(cma: Cma, doc: SessionDoc): Promise<HistoryTail | null> {
  const res = await getAgentStub(cma.env, doc.camelAgentId).getHistory({ before: Number.MAX_SAFE_INTEGER, limit: 50 });
  return advanceTail(null, res.messages as HistoryMessage[]);
}

function isActive(state: SessionState): boolean {
  return Boolean(state.activeRunId) || state.runs.some((r) => r.status === "running" || r.status === "queued");
}

/** Managed Agents refuses to archive or delete a `running` session. */
function runningRefusal(what: "archived" | "deleted"): string {
  return `A running session cannot be ${what}: send a user.interrupt event by itself and wait for the session to become idle`;
}

/** The session's outcome documents, read only when its runs have outcomes. */
async function sessionOutcomes(cma: Cma, doc: SessionDoc, runs: RunRecord[]): Promise<Map<string, OutcomeDoc>> {
  return runs.some((r) => r.outcome) ? loadOutcomes(cma.tenant, doc.session.id as string) : new Map();
}

async function renderSessionFull(cma: Cma, doc: SessionDoc, state: SessionState): Promise<Json> {
  return renderSession(doc, state, await sessionOutcomes(cma, doc, state.runs));
}

function renderSession(doc: SessionDoc, state: SessionState, outcomes: Map<string, OutcomeDoc> = new Map()): Json {
  const s = doc.session;
  const created = Date.parse(s.created_at as string);
  const active = sessionActiveSeconds(state.runs);
  return {
    id: s.id,
    agent: redactAgentForRead(s.agent as Json),
    archived_at: s.archived_at ?? null,
    async_tools: s.async_tools ?? { type: "disabled" },
    budget: s.budget ?? null,
    created_at: s.created_at,
    environment_id: s.environment_id,
    metadata: s.metadata ?? {},
    outcome_evaluations: outcomeEvaluationsField(state.runs, outcomes),
    resources: (doc.resources ?? []).map((r) => r.resource),
    stats: { active_seconds: active, duration_seconds: Math.round((Date.now() - created) / 1000) },
    // A run waiting on a custom tool result or a confirmation reads `input_required`: the session is idle. An archived
    // session has ended: `terminated`, as at Anthropic.
    status: s.archived_at ? "terminated" : isActive(state) ? "running" : "idle",
    title: s.title ?? null,
    type: "session",
    updated_at: s.updated_at,
    usage: sumUsage(state.runs),
    vault_ids: s.vault_ids ?? [],
    deployment_id: s.deployment_id ?? null,
    // camelRun extension fields: the native agent behind the session (open it with /v2/agents/<key>).
    camelrun_agent_id: doc.camelAgentId,
    camelrun_agent_key: doc.camelKey,
    ...(doc.environmentMissing ? { camelrun_needs_action: { type: "environment_missing", message: environmentMissingMessage(doc) } } : {}),
  };
}

/** Why an imported session without its environment takes no new messages, and what to do. */
function environmentMissingMessage(doc: SessionDoc): string {
  const id = doc.session.id as string;
  const envId = typeof doc.session.environment_id === "string" && doc.session.environment_id ? doc.session.environment_id : null;
  return (
    `Session ${id} was imported from Claude Managed Agents without its environment ${envId ?? "(none)"}, which is not in camelRun, ` +
    "so the network access and packages it runs with are unknown and it takes no new messages. " +
    (envId
      ? `If ${envId} exists at Anthropic, import it: POST /v1/_camelrun/import with session_ids: ["${id}"]. Otherwise start a new session on an environment in camelRun.`
      : "Start a new session on an environment in camelRun.")
  );
}

/**
 * Before an imported session without its environment takes an event: once the environment is in camelRun (a later
 * import brought it), apply its policy to the session's agent, as a new session on it gets, and clear the mark;
 * otherwise refuse with what to do. Applied on the agent's object directly, so a run-scoped key can still send events.
 */
async function resolveImportedEnvironment(cma: Cma, doc: SessionDoc): Promise<void> {
  const imported = (doc.session.metadata as Json | undefined)?.["camelrun.imported_from"] === "anthropic";
  // A session imported before the mark existed is checked once: it may have been given no network for a missing
  // environment, and must not keep running that way unannounced.
  const legacy = imported && !doc.environmentMissing && !doc.environmentChecked;
  if (!doc.environmentMissing && !legacy) return;
  const envId = String(doc.session.environment_id ?? "");
  const envDoc = envId ? await cma.tenant.compatGet(NS_ENV, envId) : null;
  if (legacy && envDoc) {
    doc.environmentChecked = true;
    await saveSession(cma, doc);
    return;
  }
  if (!envDoc) {
    if (legacy) {
      doc.environmentMissing = true;
      await saveSession(cma, doc);
    }
    throw invalid(environmentMissingMessage(doc));
  }
  const { network, workspace, sandbox } = sessionPolicy(cma.env, envDoc.environment as Json, doc.session.agent as Json, { imported: true });
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const current = await stub.getState();
  if (current.tenantId !== cma.auth.tenantId || current.key !== doc.camelKey) throw notFound("Session", doc.session.id as string);
  const { config } = await stub.initAgent({
    id: doc.camelAgentId,
    tenantId: cma.auth.tenantId,
    key: doc.camelKey,
    network,
    workspace: workspace ?? null,
    sandbox,
  });
  assertSandboxPolicyConfirmed("The session's agent", sandboxPolicyKeys(network, workspace), sandboxPolicyKeys(config.network, config.workspace));
  console.log({ message: "anthropic compat imported session got its environment", request_id: cma.requestId, session_id: doc.session.id, environment_id: envId });
  delete doc.environmentMissing;
  doc.environmentChecked = true;
  await saveSession(cma, doc);
}

function resolveAgentVersion(cma: Cma, doc: AgentDoc, version: unknown, prefetched?: Json | null): Promise<Json> | Json {
  if (version === undefined || version === null || version === doc.agent.version) return doc.agent;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw invalid("version must be a positive integer");
  const read = prefetched !== undefined ? Promise.resolve(prefetched) : cma.tenant.compatGet(NS_AGENT_VERSION, versionId(doc.agent.id as string, version));
  return read.then((v) => {
    if (!v) throw new CompatError(404, "not_found_error", `Agent '${String(doc.agent.id)}' has no version ${version}`);
    return v;
  });
}

function budgetToUsd(budget: unknown): number | undefined {
  if (budget === undefined || budget === null) return undefined;
  const amt = (budget as { max_list_cost?: { amount?: unknown; currency?: unknown } }).max_list_cost;
  if (!amt || amt.currency !== "USD" || typeof amt.amount !== "string" || !/^\d{1,12}$/.test(amt.amount)) {
    throw invalid('budget.max_list_cost must be { amount: "<cents>", currency: "USD" }');
  }
  return Number(amt.amount) / 100;
}

/**
 * Leaves an agent id whose Durable Object exists as the tenant's spare (`NS_SPARE`): `warmed` (the fresh object this
 * request started creating and did not use) when given, else a new one. A spare overwritten by a concurrent refill is
 * an empty object with no config.
 */
async function refillSpare(cma: Cma, warmedId: string | null, warmedCall: Promise<unknown> | null): Promise<void> {
  try {
    if (warmedId && warmedCall) await warmedCall;
    const agentId = warmedId ?? randomId("agt", 8);
    await getAgentStub(cma.env, agentId).warm(true);
    await cma.tenant.compatPut(NS_SPARE, SPARE_ID, { agentId });
  } catch (err) {
    console.warn(JSON.stringify({ event: "cma_spare_agent_failed", error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) }));
  }
}

/**
 * A `user.message`'s images → run attachments (`content.ts`). Every image is read and checked before anything is
 * stored; inline ones (base64, URL) are then kept as session-scoped Files API files.
 */
async function prepareImages(cma: Cma, doc: SessionDoc, images: ReturnType<typeof parseUserContent>["images"]): Promise<RunFile[]> {
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const model = storedModelId((await stub.getState()).model, cma.env);
  const providers = await cma.tenant.listProviders().catch(() => []);
  const declared = Object.fromEntries(providers.map((p) => [p.provider, p.models]));
  const accepts = modelImageInput(model, cma.env, declared);
  if (accepts === null) {
    throw invalid(`This session's model (${model}) is not in the catalog, so whether it takes images is unknown; declare it in your provider's \`models\` with its \`input\``);
  }
  if (!accepts) {
    throw invalid(`This session's model (${model}) does not accept image input; send text, or use a model that takes images`);
  }
  const resolved: Array<StoredImage & { inline: boolean }> = [];
  for (const [i, img] of images.entries()) {
    const where = `image ${i}`;
    if (img.type === "file") {
      const { file, bytes } = await readFileBytes(cma.env, cma.tenant, cma.auth.tenantId, img.fileId);
      resolved.push({ fileId: file.id as string, bytes, mimeType: checkImage(bytes, null, where), inline: false });
      continue;
    }
    let bytes: Uint8Array;
    if (img.type === "base64") {
      if ((img.data.length * 3) / 4 > MAX_IMAGE_BYTES + 2) throw invalid(`${where}: image exceeds ${MAX_IMAGE_BYTES} bytes`);
      bytes = new Uint8Array(Buffer.from(img.data, "base64"));
    } else {
      bytes = await fetchImageUrl(img.url, cma.env);
    }
    resolved.push({ fileId: "", bytes, mimeType: checkImage(bytes, img.type === "base64" ? img.mediaType : null, where), inline: true });
  }
  const sessionId = doc.session.id as string;
  for (const [i, img] of resolved.entries()) {
    if (!img.inline) continue;
    const file = await putFile(cma.env, cma.tenant, cma.auth.tenantId, {
      bytes: img.bytes,
      filename: `image-${i}.${img.mimeType.slice("image/".length)}`,
      mimeType: img.mimeType,
      scopeSessionId: sessionId,
    });
    img.fileId = file.id as string;
  }
  const repo = await stub.ensureAgentRepository();
  return attachImages(new CamelFsClient(cma.env, cma.auth.tenantId), repo, resolved, sessionId);
}

/** What the first event of a send needs prepared in the request's first TenantDO call (`compatAuthorize`). */
function firstEventPrep(events: unknown): { prep: Omit<NonNullable<AuthorizeParams["run"]>, "requireDoc" | "idOrKey" | "defaultModel">; kind: PreparedKind } | undefined {
  const first = Array.isArray(events) && events.length > 0 && events.length <= MAX_EVENTS_PER_SEND ? (events[0] as Json | null) : null;
  const type = first && typeof first === "object" ? first.type : undefined;
  // The internal routes each event used to call, and their scope checks: POST runs (agent:run) for a message;
  // GET inputs (agent:read), then POST inputs/:id (agent:input) for a tool result or confirmation.
  if (type === "user.message" || type === "user.define_outcome") {
    return { kind: "run", prep: { operations: ["run"], includeProviderCredentials: true, allowQueue: true, preacquireRunId: randomId("run", 8) } };
  }
  if (type === "user.custom_tool_result" || type === "user.tool_confirmation") return { kind: "input", prep: { operations: ["read", "input"] } };
  return undefined;
}

type PreparedKind = "run" | "input";
interface PreparedEvent {
  kind: PreparedKind;
  run: NonNullable<Authorized["run"]>;
  preacquireRunId?: string;
}

/** `authorizeAndPrepareRun` for a session's keyed agent, as the internal `/v2` routes call it. */
async function prepareEvent(cma: Cma, doc: SessionDoc, kind: PreparedKind): Promise<PreparedEvent> {
  const operations: Array<"read" | "run" | "input"> = kind === "run" ? ["run"] : ["read", "input"];
  const preacquireRunId = kind === "run" ? randomId("run", 8) : undefined;
  let run: PreparedEvent["run"] | undefined;
  for (let i = 0; i < operations.length; i++) {
    const last = i === operations.length - 1;
    run = await cma.tenant.authorizeAndPrepareRun({
      origin: "compat",
      credKind: "tenant",
      tokenHash: cma.tokenHash,
      idOrKey: doc.camelKey,
      defaultModel: storedModelId(undefined, cma.env),
      operation: operations[i],
      includeProviderCredentials: last && kind === "run",
      ...(last && preacquireRunId ? { preacquireRunId, allowQueue: true } : {}),
    });
  }
  return { kind, run: run!, ...(preacquireRunId ? { preacquireRunId } : {}) };
}

async function sendEvents(cma: Cma, doc: SessionDoc, events: unknown, runIds: string[] = [], prepared?: PreparedEvent, timing?: ServerTiming): Promise<Json[]> {
  let unused = prepared;
  try {
    return await sendEventsPrepared(cma, doc, events, runIds, () => {
      const p = unused;
      unused = undefined;
      return p;
    }, timing);
  } finally {
    // The first event was refused before it used its prepared run (a bad prompt, for one): free its slot.
    if (unused?.run.slotAcquired && unused.preacquireRunId) {
      await releasePreacquiredSlot(cma.tenant, unused.preacquireRunId, {
        tenantId: cma.auth.tenantId,
        reason: "send_events_unused_slot",
      });
    }
  }
}

/**
 * A send's `system.message` events, checked as Managed Agents checks them and applied before any other event of the
 * request (a tool result in the same request resumes the turn at once, and the message must reach that turn): each one
 * is appended to the session agent's instructions, logged at its time and saved. Returns each one's logged event by
 * its index in `events`.
 */
async function applySystemMessages(cma: Cma, doc: SessionDoc, events: unknown[], timing?: ServerTiming): Promise<Map<number, LoggedEvent>> {
  const out = new Map<number, LoggedEvent>();
  const indexes = events.flatMap((e, i) => ((e as Json | null)?.type === "system.message" ? [i] : []));
  if (indexes.length === 0) return out;
  const parsed = indexes.map((i) => ({ i, content: parseSystemMessage(events[i] as Json) }));
  const agent = withActiveStoredModel(doc.session.agent as Json);
  assertModelTakesSystemMessages(String((agent.model as Json | undefined)?.id ?? ""));
  // While a call waits on the caller, each must come after a tool result or confirmation in the same request, as at
  // Anthropic (that answer resumes the turn the message goes with).
  const answeredBefore = (i: number) => events.slice(0, i).some((e) => {
    const t = (e as Json | null)?.type;
    return t === "user.custom_tool_result" || t === "user.tool_confirmation";
  });
  if (!parsed.every(({ i }) => answeredBefore(i)) && (await readSessionState(cma, doc)).pending.length > 0) {
    throw invalid("The session is waiting for a custom tool result or a tool confirmation: send the system.message after the tool result or confirmation in the same request");
  }
  const texts = parsed.map(({ content }) => systemMessageText(content));
  assertWithinSystemMessageLimit(doc.systemMessages ?? [], texts);
  const before = doc.systemMessages;
  doc.systemMessages = [...(before ?? []), ...texts];
  try {
    await refreshSessionInstructions(cma, doc);
  } catch (err) {
    doc.systemMessages = before;
    throw err;
  }
  timing?.mark("system");
  for (const { i, content } of parsed) {
    const logged: LoggedEvent = { id: newId("sesn").replace(/^sesn_/, "sevt_y"), content, processed_at: new Date().toISOString(), type: "system.message" };
    doc.logged.push(logged);
    out.set(i, logged);
  }
  doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
  doc.session.updated_at = new Date().toISOString();
  await saveSession(cma, doc);
  return out;
}

async function sendEventsPrepared(cma: Cma, doc: SessionDoc, events: unknown, runIds: string[], takePrepared: () => PreparedEvent | undefined, timing?: ServerTiming): Promise<Json[]> {
  if (!Array.isArray(events) || events.length === 0) throw invalid("events must be a non-empty array");
  if (events.length > MAX_EVENTS_PER_SEND) throw invalid(`At most ${MAX_EVENTS_PER_SEND} events per request`);
  await resolveImportedEnvironment(cma, doc);
  await repairSessionPolicy(cma, doc);
  await syncSessionVaults(cma, doc);
  const out: Json[] = [];
  const key = encodeURIComponent(doc.camelKey);
  let logChanged = false;
  // System messages first: one that trails a tool result must reach the turn that result resumes.
  const systemLogged = await applySystemMessages(cma, doc, events as unknown[], timing);
  /** A `system.message` was logged: open streams read the session now (as for `session.updated`). */
  const notify = systemLogged.size > 0;
  for (const [index, raw] of events.entries()) {
    const ev = (raw && typeof raw === "object" ? raw : {}) as Json;
    const now = new Date().toISOString();
    /** The first event's run, prepared with the key check; a later event prepares its own. */
    const prepFor = async (kind: PreparedKind): Promise<PreparedEvent> => {
      const p = index === 0 ? takePrepared() : undefined;
      if (p && p.kind === kind) return p;
      if (p?.run.slotAcquired && p.preacquireRunId) {
        cma.exec.waitUntil(
          releasePreacquiredSlot(cma.tenant, p.preacquireRunId, {
            tenantId: cma.auth.tenantId,
            reason: "send_events_kind_mismatch",
          }),
        );
      }
      const fresh = await prepareEvent(cma, doc, kind);
      timing?.mark("prepare");
      return fresh;
    };
    switch (ev.type) {
      case "user.message": {
        const { prompt, images } = parseUserContent(ev.content);
        const files = images.length > 0 ? await prepareImages(cma, doc, images) : [];
        // A session budget is cumulative; camelRun limits each run, so each run gets what is left: the agent sums
        // the cost of its runs and starts the run in the same call.
        const budgetUsd = budgetToUsd(doc.session.budget);
        const body = { prompt, whileRunning: "queue" as const, admission: "queue" as const, wait: false, ...(files.length > 0 ? { files } : {}) };
        // Memory stores: the mount takes what others wrote to the store since the last turn (memory.ts).
        if ((doc.resources ?? []).some((r) => r.resource.type === "memory_store")) {
          await getAgentStub(cma.env, doc.camelAgentId).syncMemoryMounts("turn_start");
          timing?.mark("memory");
        }
        // GitHub repositories: cloned before the agent runs (a failure is a session.error; the turn goes on).
        if ((doc.resources ?? []).some((r) => r.github)) {
          await prepareRepositories(cma, doc);
          timing?.mark("repos");
        }
        const p = await prepFor("run");
        const run = await startPreparedRun(cma.env, cma.exec, cma.auth.tenantId, p.run, p.preacquireRunId, (stub, hints) =>
          budgetUsd !== undefined ? stub.startSessionRun(body, { ...hints, origin: "compat" }, budgetUsd) : stub.startRun(body, { ...hints, origin: "compat" }));
        timing?.mark("run");
        // Support traces an SDK request to the camelRun agent and run with this line.
        console.log({
          message: "anthropic compat run",
          request_id: cma.requestId,
          session_id: doc.session.id,
          agent_id: doc.camelAgentId,
          run_id: run.id,
          images: files.length,
        });
        runIds.push(run.id);
        out.push({ id: `sevt_u_${run.id}`, content: ev.content, processed_at: now, type: "user.message" });
        break;
      }
      case "user.interrupt": {
        const tid = ev.session_thread_id;
        if (tid !== undefined && tid !== null && tid !== primaryThreadId(doc.session.id as string)) {
          // One child thread: its runs stop; the coordinator's delegate call gets the cancelled run as its report.
          const child = await threadOf(cma, doc, typeof tid === "string" ? tid : String(tid));
          await getAgentStub(cma.env, child!.row.childAgentId).abortRuns();
        } else {
          // No thread, or the primary: every thread (camelRun aborts a parent's delegated children with it).
          await v2(cma, "POST", `/v2/agents/${key}/abort`, {});
        }
        const logged: LoggedEvent = { id: newId("sesn").replace(/^sesn_/, "sevt_i"), processed_at: now, type: "user.interrupt" };
        doc.logged.push(logged);
        logChanged = true;
        out.push({ ...logged });
        break;
      }
      case "user.custom_tool_result":
      case "user.tool_confirmation": {
        const ref = ev.type === "user.custom_tool_result" ? ev.custom_tool_use_id : ev.tool_use_id;
        const callId = typeof ref === "string" ? callIdFromEventId(ref) : null;
        if (!callId) throw invalid(`Unknown tool use event '${String(ref).slice(0, 128)}'`);
        const p = await prepFor("input");
        const stub = getAgentStub(cma.env, p.run.agentId);
        const what = ev.type === "user.custom_tool_result" ? "result" : "confirmation";
        // One agent call finds the pending input and answers it; the checks and their order are the ones the
        // facade made around separate GET inputs and POST inputs/:id calls.
        const answerOrRefusal = async (expect: "client_result" | "approval", body: Checked<{ approved?: boolean; answer?: unknown; wait: false; message?: string }>) => {
          const res = await stub.respondToToolCall(callId, expect, body.ok ? body.value : null, budgetToUsd(doc.session.budget) ?? null, requestTraceParent());
          timing?.mark("input");
          if (res.ok) return res.run;
          if (res.reason === "not_waiting") throw invalid(`Tool use '${String(ref)}' is not waiting for a ${what}`);
          if (res.reason === "not_client") throw invalid(`'${String(ref)}' is not a custom tool use`);
          if (res.reason === "refused") throw (body as { error: unknown }).error;
          throw invalid(`'${String(ref)}' does not need confirmation`);
        };
        if (ev.type === "user.custom_tool_result") {
          const body = await check(() => {
            const answer = toolResultAnswer(ev.content, ev.is_error);
            if (JSON.stringify(answer).length > MAX_TOOL_RESULT_CHARS) {
              throw new CompatError(413, "request_too_large", `A custom tool result may be at most ${MAX_TOOL_RESULT_CHARS} bytes`);
            }
            return { answer, wait: false as const };
          });
          await answerOrRefusal("client_result", body);
          out.push({
            id: `sevt_r${(ref as string).slice("sevt_t".length)}`,
            content: Array.isArray(ev.content) ? ev.content : [],
            custom_tool_use_id: ref,
            is_error: ev.is_error === true,
            processed_at: now,
            type: "user.custom_tool_result",
          });
        } else {
          const denyMessage = typeof ev.deny_message === "string" && ev.deny_message ? ev.deny_message : undefined;
          const body = await check(() => {
            if (ev.result !== "allow" && ev.result !== "deny") throw invalid("result must be 'allow' or 'deny'");
            if (ev.deny_message !== undefined && ev.deny_message !== null) {
              if (ev.result !== "deny") throw invalid("deny_message is only allowed when result is 'deny'");
              if (typeof ev.deny_message !== "string" || ev.deny_message.length > 4000) throw invalid("deny_message must be a string of at most 4000 characters");
            }
            return { approved: ev.result === "allow", wait: false as const, ...(denyMessage ? { message: denyMessage } : {}) };
          });
          const logged: LoggedEvent = {
            id: `sevt_c${(ref as string).slice("sevt_t".length)}`,
            processed_at: now,
            result: ev.result as "allow" | "deny",
            tool_use_id: ref as string,
            type: "user.tool_confirmation",
            ...(denyMessage ? { deny_message: denyMessage } : {}),
          };
          // The confirmation is in the session document before the tool call is answered: the run resumes at once,
          // and a stream that reads the tool result must find the confirmation that precedes it (`stream.ts`, rule
          // 3). A confirmation the agent does not take is removed again. One already logged for the call is not
          // written twice (the agent refuses the second answer).
          const prelog = body.ok && !doc.logged.some((e) => e.id === logged.id);
          if (prelog) {
            doc.logged.push(logged);
            doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
            await saveSession(cma, doc);
          }
          try {
            await answerOrRefusal("approval", body);
          } catch (err) {
            if (prelog) {
              doc.logged = doc.logged.filter((e) => e !== logged);
              await saveSession(cma, doc);
            }
            throw err;
          }
          if (!prelog) doc.logged.push(logged);
          logChanged = true;
          out.push({ ...logged });
        }
        break;
      }
      case "user.define_outcome": {
        const def = parseDefineOutcome(ev);
        // One outcome at a time, as at Anthropic; and none while a call waits on the caller.
        const state = await readSessionState(cma, doc);
        const open = state.runs.find((r) => r.outcome && (r.status === "queued" || r.status === "running" || r.status === "input_required"));
        if (open) {
          throw invalid(`Outcome '${open.outcome!.id}' is still in progress: send the next user.define_outcome after its terminal span.outcome_evaluation_end, or send user.interrupt`);
        }
        if (state.pending.length > 0) {
          throw invalid("The session is waiting for a custom tool result or a tool confirmation: answer it (or send user.interrupt) before defining an outcome");
        }
        const rubric = await rubricText(cma.env, cma.tenant, cma.auth.tenantId, def.rubric);
        const outcomeId = newId("outc");
        const budgetUsd = budgetToUsd(doc.session.budget);
        const body = {
          prompt: outcomePrompt(def.description, rubric),
          whileRunning: "queue" as const,
          admission: "queue" as const,
          wait: false,
          outcome: { id: outcomeId, description: def.description, rubric, maxIterations: def.maxIterations ?? DEFAULT_MAX_ITERATIONS },
        };
        // The document first: a stream that reads the run's echo finds its description and rubric.
        await saveOutcome(cma.tenant, {
          outcome_id: outcomeId,
          session_id: doc.session.id as string,
          description: def.description,
          rubric: def.rubric,
          max_iterations: def.maxIterations,
          processed_at: now,
        });
        const p = await prepFor("run");
        let run: RunRecord;
        try {
          run = await startPreparedRun(cma.env, cma.exec, cma.auth.tenantId, p.run, p.preacquireRunId, (stub, hints) =>
            budgetUsd !== undefined ? stub.startSessionRun(body, { ...hints, origin: "compat" }, budgetUsd) : stub.startRun(body, { ...hints, origin: "compat" }));
        } catch (err) {
          await cma.tenant.compatDelete(NS_OUTCOME, outcomeId).catch(() => false);
          throw err;
        }
        timing?.mark("run");
        console.log({ message: "anthropic compat outcome", request_id: cma.requestId, session_id: doc.session.id, agent_id: doc.camelAgentId, run_id: run.id, outcome_id: outcomeId });
        runIds.push(run.id);
        out.push({
          id: `sevt_u_${run.id}`,
          description: def.description,
          max_iterations: def.maxIterations,
          outcome_id: outcomeId,
          processed_at: now,
          rubric: def.rubric,
          type: "user.define_outcome",
        });
        break;
      }
      case "system.message": {
        // Applied before the request's other events (`applySystemMessages`): here it only takes its place in the echo.
        out.push({ ...systemLogged.get(index)! });
        break;
      }
      case "user.tool_result":
        throw notSupported("user.tool_result (self-hosted tool execution)");
      default:
        throw invalid(`Unknown event type '${String(ev.type).slice(0, 64)}'`);
    }
  }
  if (logChanged) {
    doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
    doc.session.updated_at = new Date().toISOString();
    await saveSession(cma, doc);
  }
  if (notify) cma.exec.waitUntil(getAgentStub(cma.env, doc.camelAgentId).notifyCompatWatchers().catch(() => 0));
  return out;
}

function filterEvents(c: C, events: Json[]): Json[] {
  const url = new URL(c.req.url);
  const types = [...url.searchParams.getAll("types"), ...url.searchParams.getAll("types[]")].flatMap((t) => t.split(","));
  let out = types.length > 0 ? events.filter((e) => types.includes(e.type as string)) : events;
  const bounds: Array<[string, (t: number, b: number) => boolean]> = [
    ["created_at[gt]", (t, b) => t > b],
    ["created_at[gte]", (t, b) => t >= b],
    ["created_at[lt]", (t, b) => t < b],
    ["created_at[lte]", (t, b) => t <= b],
  ];
  for (const [name, cmp] of bounds) {
    const v = url.searchParams.get(name);
    if (v) {
      const b = Date.parse(v);
      if (Number.isFinite(b)) out = out.filter((e) => cmp(Date.parse(e.processed_at as string), b));
    }
  }
  return c.req.query("order") === "desc" ? [...out].reverse() : out;
}

function offsetPage<T>(items: T[], page: string | undefined, limit: number): { data: T[]; next_page: string | null } {
  const offset = page && /^o\d{1,7}$/.test(page) ? Number(page.slice(1)) : 0;
  const data = items.slice(offset, offset + limit);
  return { data, next_page: offset + limit < items.length ? `o${offset + limit}` : null };
}

async function allSessionEvents(cma: Cma, doc: SessionDoc): Promise<Json[]> {
  // Runs first, then history: a run that reads as finished already has its messages persisted.
  const state = await readSessionState(cma, doc);
  const { messages } = await readHistory(cma, doc);
  const events = buildSessionEvents({
    history: messages,
    runs: state.runs,
    pending: state.pending,
    logged: doc.logged,
    agent: doc.session.agent as Json,
    toolRevisions: doc.toolRevisions,
    sessionId: doc.session.id as string,
    messageIds: messageIdsOf(doc),
    ...(await rosterView(cma, doc)),
  });
  return fillDefineOutcomes(events, await sessionOutcomes(cma, doc, state.runs));
}

// ---- Session resources and threads ----

interface ResourceInput {
  fileId: string;
  mountPath: string | null;
}

/**
 * A session-create resource: a file, or a memory store or a GitHub repository (both attached at creation only, as in
 * Managed Agents).
 */
function parseCreateResource(raw: unknown): ResourceInput | memory.MemoryAttachInput | github.GitHubResourceInput {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Json;
  if (r.type === "github_repository") return github.parseGitHubResource(r);
  return r.type === "memory_store" ? memory.parseMemoryResource(r) : parseResourceInput(r);
}

function parseResourceInput(raw: unknown): ResourceInput {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Json;
  if (r.type === "github_repository") throw invalid("github_repository resources can only be attached when the session is created");
  if (r.type === "memory_store") throw invalid("Memory stores can only be attached when the session is created");
  if (r.type !== "file") throw invalid("resource type must be 'file', 'github_repository' or 'memory_store'");
  if (typeof r.file_id !== "string" || r.file_id.length < 1 || r.file_id.length > 128) throw invalid("file_id is required");
  let mountPath: string | null = null;
  if (r.mount_path !== undefined && r.mount_path !== null) {
    if (typeof r.mount_path !== "string" || r.mount_path.length < 1 || r.mount_path.length > 4096) {
      throw invalid("mount_path must be a string of 1-4096 characters");
    }
    const parts = r.mount_path.split("/").filter(Boolean);
    if (parts.length === 0 || parts.some((p) => p === "." || p === ".." || /[\\\u0000-\u001f]/.test(p))) {
      throw invalid("mount_path must be a file path without '.', '..', backslashes or control characters");
    }
    mountPath = r.mount_path;
  }
  return { fileId: r.file_id, mountPath };
}

/** Where a mounted file goes in the session agent's workspace repo. */
function resourceRepoPath(input: ResourceInput): string {
  const rel = input.mountPath ? input.mountPath.split("/").filter(Boolean).join("/") : input.fileId;
  return `${UPLOADS_DIR.slice(1)}/${rel}`;
}

/**
 * A file mount is written as the session agent, so its read-only workspace refuses it like any write of the agent
 * (the lineage checks every one): refused here first, with the path, before a session or a write is made.
 */
function assertResourcesWritable(workspace: WorkspaceAccess | undefined, inputs: ResourceInput[]): void {
  const denied = deniedWritePath(workspace, { puts: inputs.map((r) => ({ path: resourceRepoPath(r) })) });
  if (denied !== null) {
    throw new CompatError(403, "permission_error", `workspace_read_only: this session's environment makes '/${denied}' read-only, so a file cannot be mounted there`);
  }
}

/** A clone is written as the session agent (its bash): a read-only workspace refuses it before the session is made. */
function assertRepositoriesWritable(workspace: WorkspaceAccess | undefined, inputs: github.GitHubResourceInput[]): void {
  const denied = deniedWritePath(workspace, { puts: inputs.map((g) => ({ path: `${github.githubRepoPath(g.mountPath)}/.git/HEAD` })) });
  if (denied !== null) {
    throw new CompatError(403, "permission_error", `workspace_read_only: this session's environment makes '/${denied}' read-only, so a repository cannot be cloned there`);
  }
}

/**
 * Mounts a file into the session: Managed Agents puts it at `/mnt/session/uploads/<mount_path>` (default
 * `/mnt/session/uploads/<file_id>`); camelRun writes it to the same path below `/workspace`, on the session agent's
 * workspace branch (as the agent itself, so a running workspace gets it live). The first file adds `mountNote` to
 * the agent's instructions, so the model knows where Managed Agents paths are.
 *
 * As at Anthropic, the resource is the session's copy of the file (a new session-scoped file id, listed with the
 * session's files, `putMountedCopy`), and its `mount_path` is where the file is in the sandbox,
 * `/mnt/session/uploads/...`, not the path the client sent.
 */
async function addFileResource(cma: Cma, doc: SessionDoc, input: ResourceInput): Promise<Json> {
  const { file, bytes } = await readFileBytes(cma.env, cma.tenant, cma.auth.tenantId, input.fileId);
  const repoPath = resourceRepoPath(input);
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const repo = await stub.ensureAgentRepository();
  const out = await new CamelFsClient(cma.env, cma.auth.tenantId).write(repo.lineage, {
    ref: repo.branch,
    holder: doc.camelAgentId,
    author: "anthropic-compat",
    message: `session resource ${String(file.id)} → ${repoPath}`,
    puts: [{ path: repoPath, base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") }],
  });
  await cma.tenant.updateRepoCommit(repo.repoId, out.commit).catch(() => {});
  const resources = doc.resources ?? [];
  if (!resources.some((r) => r.resource.type === "file")) {
    await v2(cma, "PUT", `/v2/agents/${encodeURIComponent(doc.camelKey)}`, { instructions: sessionInstructions(doc, mountNote(useCloudflareCamelfsBackend(cma.env)), useCloudflareCamelfsBackend(cma.env)) });
  }
  const copy = await putMountedCopy(cma.tenant, doc.session.id as string, file, { lineage: repo.lineage, commit: out.commit, path: repoPath });
  const now = new Date().toISOString();
  const resource: Json = {
    id: newId("sesrsc"),
    created_at: now,
    file_id: copy.id,
    mount_path: `/${repoPath}`,
    type: "file",
    updated_at: now,
  };
  // Mounting the same path again replaces the earlier resource, as the file at that path is replaced.
  doc.resources = [...resources.filter((r) => r.repoPath !== repoPath), { resource, repoPath }];
  doc.session.updated_at = now;
  await saveSession(cma, doc);
  return resource;
}

/**
 * The session agent's instructions: the agent's system prompt, a multiagent session's roster note, then where
 * Managed Agents paths are here: `filesNote` (`mountNote`) once the session has files, the memory stores' note when it
 * has stores, the GitHub repositories' note when it has repositories; last, the session's `system.message` texts in
 * the order they were sent.
 */
function sessionInstructions(doc: SessionDoc, filesNote: string | null, linked: boolean): string {
  const system = ((doc.session.agent as Json).system as string | null) ?? "";
  const roster = doc.roster?.length ? rosterNote(doc.roster) : "";
  const wfRoster = doc.workflowRoster?.length ? workflowRosterNote(doc.workflowRoster) : "";
  const stores = (doc.resources ?? []).filter((r) => r.resource.type === "memory_store").map((r) => r.resource);
  const repos = (doc.resources ?? []).flatMap((r) => (r.github ? [r.github] : []));
  return [system, roster, wfRoster, filesNote ?? "", stores.length > 0 ? memory.memoryNote(stores, linked) : "", repos.length > 0 ? github.githubNote(repos) : "", ...(doc.systemMessages ?? [])]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Writes the session agent's instructions again from the session document (`sessionInstructions`), with the notes
 * its workspace calls for: the files note once the session has file resources, and the memory note's paths as the
 * agent's workspace has them.
 */
async function refreshSessionInstructions(cma: Cma, doc: SessionDoc): Promise<void> {
  const key = encodeURIComponent(doc.camelKey);
  const state = await v2<{ workspace?: WorkspaceAccess | null }>(cma, "GET", `/v2/agents/${key}`);
  const hasFiles = (doc.resources ?? []).some((r) => r.resource.type === "file");
  const filesNote = hasFiles ? mountNote(useCloudflareCamelfsBackend(cma.env)) : null;
  await v2(cma, "PUT", `/v2/agents/${key}`, { instructions: sessionInstructions(doc, filesNote, state.workspace?.memoryDir === true) });
}

/**
 * A new session's memory stores: each store's memories are copied into the session agent's workspace and the agent
 * object is given the sync state. The agent must hold the sandbox policy the session was created with (read_only
 * stores are read-only paths), or the session is deleted and refused.
 */
async function mountMemoryStores(
  cma: Cma,
  doc: SessionDoc,
  mounts: memory.PreparedMount[],
  network: NetworkPolicy | null,
  workspace: WorkspaceAccess | undefined,
): Promise<void> {
  try {
    const after = await v2<{ network?: NetworkPolicy | null; workspace?: WorkspaceAccess | null }>(cma, "GET", `/v2/agents/${encodeURIComponent(doc.camelKey)}`);
    assertSandboxPolicyConfirmed("The session's agent", sandboxPolicyKeys(network, workspace), sandboxPolicyKeys(after.network, after.workspace));
    const stub = getAgentStub(cma.env, doc.camelAgentId);
    const repo = await stub.ensureAgentRepository();
    const state = await memory.mountMemoryStores(memCtx(cma), { ...repo, holder: doc.camelAgentId }, doc.session.id as string, mounts);
    await stub.setMemoryMounts(state);
  } catch (err) {
    await v2(cma, "DELETE", `/v2/agents/${encodeURIComponent(doc.camelKey)}`).catch(() => {});
    await cma.tenant.compatDelete(NS_SESSION, doc.session.id as string).catch(() => false);
    throw err;
  }
}

/**
 * Before a turn: the session's GitHub repositories are cloned (`github.ts`), in the session agent's sandbox. A clone
 * not done yet runs now (one that failed before runs again) and the turn waits for it; each failure is logged as a
 * `session.error` with its repository error type and `retry_status: retrying`, and the turn goes on without that
 * repository, as at Anthropic. A session whose network cannot reach github.com logs that once and does not try.
 */
async function prepareRepositories(cma: Cma, doc: SessionDoc): Promise<void> {
  const repos = (doc.resources ?? []).filter((r) => r.github);
  if (repos.length === 0) return;
  let logged = false;
  const log = (error: Json) => {
    doc.logged.push({ id: newId("sesn").replace(/^sesn_/, "sevt_g"), error, processed_at: new Date().toISOString(), type: "session.error" });
    logged = true;
  };
  for (const r of repos) {
    if (r.github!.unreachable && !r.github!.unreachableLogged) {
      log(github.unreachableErrorObject(r.github!));
      r.github!.unreachableLogged = true;
    }
  }
  const cloneable = repos.filter((r) => !r.github!.unreachable);
  if (cloneable.length > 0) {
    const steps = cloneable.map((r) => github.cloneStep(r.resource.id as string, r.github!));
    const out = await runRepositorySetup(cma, doc, steps);
    for (const res of out.results) {
      if (res.ok) continue;
      const r = cloneable.find((c) => github.cloneStepId(c.resource.id as string) === res.id)!;
      log(github.cloneErrorObject(r.github!, res));
      console.log({ message: "anthropic compat github clone failed", request_id: cma.requestId, session_id: doc.session.id, resource_id: r.resource.id, exit_code: res.exitCode });
    }
  }
  if (!logged) return;
  doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
  await saveSession(cma, doc);
  cma.exec.waitUntil(getAgentStub(cma.env, doc.camelAgentId).notifyCompatWatchers().catch(() => 0));
}

/**
 * The session agent's `runWorkspaceSetup` (AgentDO). Its object runs code from before it during a rollout (deferred
 * updates, up to 24 h): then the turn is refused with a 503 and nothing is sent, never run without its repositories.
 */
async function runRepositorySetup(cma: Cma, doc: SessionDoc, steps: Array<{ id: string; command: string; timeoutS: number }>): Promise<{ results: WorkspaceSetupResult[] }> {
  let out: { version?: number; results: WorkspaceSetupResult[] } | null = null;
  try {
    out = await getAgentStub(cma.env, doc.camelAgentId).runWorkspaceSetup(steps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/runWorkspaceSetup|not a function|does not exist|no such method/i.test(msg)) throw err;
  }
  if (!out || out.version !== 1 || !Array.isArray(out.results)) {
    throw new CompatError(503, "overloaded_error", "The session's agent runs code from before GitHub repository resources (a rollout is in progress); nothing was sent. Retry shortly.");
  }
  return out;
}

function memCtx(cma: Cma): memory.MemCtx {
  return { env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant };
}

function apiActor(cma: Cma): memory.Actor {
  return { type: "api_actor", api_key_id: cma.auth.keyId ?? "unknown" };
}

async function readFileMeta(cma: Cma, fileId: string): Promise<Json> {
  const file = await loadFile(cma.tenant, fileId);
  if (isExpired(file)) throw new CompatError(404, "not_found_error", `File \`${fileId}\` has expired.`);
  return file;
}

function findResource(doc: SessionDoc, rid: string | undefined): SessionResource {
  const found = (doc.resources ?? []).find((r) => r.resource.id === rid);
  if (!found) throw notFound("Session resource", rid ?? "");
  return found;
}

/** A child thread of a multiagent session: its `children` row, roster entry, and the view its events are built in. */
interface ChildThread {
  row: ChildRow;
  entry: SessionRosterEntry;
  /** The thread's agent snapshot (an inline agent's `system` is what the coordinator gave it). */
  agent: Json;
  view: { threadId: string; parentThreadId: string; parentAgentName: string };
}

function allSessionRoster(doc: SessionDoc): SessionRosterEntry[] {
  return [...(doc.roster ?? []), ...(doc.workflowRoster ?? [])];
}

/** The session agent's children made from its subagent or workflow roster. */
async function childRows(cma: Cma, doc: SessionDoc): Promise<ChildRow[]> {
  const combined = allSessionRoster(doc);
  if (combined.length === 0) return [];
  const rows = (await getAgentStub(cma.env, doc.camelAgentId).listChildAgents(1000)) as ChildRow[];
  return rows.filter((r) => entryOfChild(combined, r) !== null);
}

async function readAllWorkflowEvents(
  cma: Cma,
  agentId: string,
): Promise<Array<{ seq: number; type: string; data: Record<string, unknown>; createdAt: number }>> {
  const stub = getAgentStub(cma.env, agentId);
  const all: Array<{ seq: number; type: string; data: Record<string, unknown>; createdAt: number }> = [];
  let after = 0;
  for (let page = 0; page < 10; page++) {
    try {
      const res = await stub.getWorkflowEvents({ after, limit: 500 });
      for (const ev of res.events) {
        all.push({ seq: ev.seq, type: ev.type, data: ev.data, createdAt: ev.createdAt });
      }
      if (!res.hasMore || res.events.length === 0) break;
      after = res.nextAfter;
    } catch (err) {
      if (isMissingRpcMethod(err, "getWorkflowEvents")) {
        const legacy = await stub.getEvents({ after: 0 }).catch(() => ({ events: [] }));
        return legacy.events
          .filter((ev) => ev.type.startsWith("workflow_"))
          .map((ev) => ({ seq: ev.seq, type: ev.type, data: ev.data, createdAt: ev.createdAt }));
      }
      break;
    }
  }
  return all;
}

/** What `buildSessionEvents` needs to show a multiagent session's delegation and workflow runs. */
async function rosterView(
  cma: Cma,
  doc: SessionDoc,
): Promise<{
  roster?: SessionRosterEntry[];
  children?: ChildRow[];
  workflowEvents?: Array<{ seq: number; type: string; data: Record<string, unknown>; createdAt: number }>;
}> {
  const combined = allSessionRoster(doc);
  if (combined.length === 0) return {};
  const [children, workflowEvents] = await Promise.all([
    childRows(cma, doc),
    doc.workflowRoster?.length ? readAllWorkflowEvents(cma, doc.camelAgentId) : Promise.resolve([]),
  ]);
  return {
    roster: combined,
    children,
    ...(workflowEvents.length > 0 ? { workflowEvents } : {}),
  };
}

async function childThread(cma: Cma, doc: SessionDoc, row: ChildRow): Promise<ChildThread> {
  const entry = entryOfChild(allSessionRoster(doc), row)!;
  let agent = entry.agent;
  if (entry.kind === "inline") {
    const state = await getAgentStub(cma.env, row.childAgentId).getState();
    agent = { ...entry.agent, system: state.instructions ?? null };
  }
  const coordinator = doc.session.agent as Json;
  return {
    row,
    entry,
    agent,
    view: { threadId: childThreadId(row.id), parentThreadId: primaryThreadId(doc.session.id as string), parentAgentName: String(coordinator.name) },
  };
}

/** The thread `tid` names: the primary thread (null) or one of the session's child threads. */
async function threadOf(cma: Cma, doc: SessionDoc, tid: string | undefined): Promise<ChildThread | null> {
  if (tid === primaryThreadId(doc.session.id as string)) return null;
  const handle = tid ? handleOfThread(tid) : null;
  const row = handle ? (await childRows(cma, doc)).find((r) => r.id === handle) : undefined;
  if (!row) throw notFound("Session thread", tid ?? "");
  return childThread(cma, doc, row);
}

/** Logged events scoped to a single child thread (e.g. `session.thread_status_terminated`). */
function childLogged(doc: SessionDoc, threadId: string): LoggedEvent[] {
  return doc.logged.filter((e) => e.type === "session.thread_status_terminated" && e.session_thread_id === threadId);
}

/** A child thread (`BetaManagedAgentsSessionThread`), from its camelRun agent's runs. */
async function renderChildThread(cma: Cma, doc: SessionDoc, child: ChildThread): Promise<Json> {
  const pseudo: SessionDoc = { ...doc, camelAgentId: child.row.childAgentId, camelKey: child.row.childAgentKey, logged: [] };
  const [state, info] = await Promise.all([readSessionState(cma, pseudo), getAgentStub(cma.env, child.row.childAgentId).getState()]);
  const created = info.createdAt ?? Date.parse(doc.session.created_at as string);
  const archivedAt = doc.archivedThreads?.[child.row.id] ?? null;
  const archivedMs = archivedAt ? Date.parse(archivedAt) : null;
  const endMs = archivedMs ?? Date.now();
  const updatedMs = Math.max(info.updatedAt ?? created, archivedMs ?? 0);
  return {
    id: child.view.threadId,
    agent: child.agent,
    archived_at: archivedAt,
    created_at: new Date(created).toISOString(),
    parent_thread_id: child.view.parentThreadId,
    session_id: doc.session.id,
    stats: { active_seconds: sessionActiveSeconds(state.runs), duration_seconds: Math.max(0, Math.round((endMs - created) / 1000)), startup_seconds: 0 },
    status: archivedAt ? "terminated" : isActive(state) ? "running" : "idle",
    type: "session_thread",
    updated_at: new Date(updatedMs).toISOString(),
    usage: sumUsage(state.runs),
    workflow_run_id: child.row.workflowRunId ? workflowRunIdFor(child.row.workflowRunId) : null,
  };
}

/** A child thread's events: its camelRun agent's history, in the thread's view. */
async function childThreadEvents(cma: Cma, doc: SessionDoc, child: ChildThread): Promise<Json[]> {
  const pseudo: SessionDoc = { ...doc, camelAgentId: child.row.childAgentId, camelKey: child.row.childAgentKey, logged: [] };
  const state = await readSessionState(cma, pseudo);
  const { messages } = await readHistory(cma, pseudo);
  return buildSessionEvents({
    history: messages,
    runs: state.runs,
    pending: state.pending,
    logged: childLogged(doc, child.view.threadId),
    agent: child.agent,
    sessionId: doc.session.id as string,
    messageIds: "prev",
    childView: child.view,
  });
}

/** The session's `multiagent` with each rostered agent's snapshot (`BetaManagedAgentsSessionThreadAgent`). */
function sessionMultiagent(block: Json, subEntries: SessionRosterEntry[], wfEntries: SessionRosterEntry[]): Json {
  const toListed = (entries: SessionRosterEntry[]) =>
    entries.filter((e) => e.kind !== "inline").map((e) => (e.kind === "self" ? { type: "self" } : e.agent));
  if (block.type === "coordinator") return { agents: toListed(subEntries), type: "coordinator" };
  return {
    ...block,
    ...(subEntries.length > 0 && (block.subagents as Json | undefined)?.type === "enabled"
      ? { subagents: { ...(block.subagents as Json), predefined_agents: toListed(subEntries) } }
      : {}),
    ...(wfEntries.length > 0 && (block.workflows as Json | undefined)?.type === "enabled"
      ? { workflows: { ...(block.workflows as Json), predefined_agents: toListed(wfEntries) } }
      : {}),
  };
}

/** Removes a session's roster definitions (on delete, or when its creation failed). */
async function deleteRosterDefinitions(cma: Cma, roster: SessionRosterEntry[] | undefined): Promise<void> {
  for (const e of roster ?? []) await cma.tenant.deleteDefinition(e.slug).catch(() => false);
}

/** The primary thread (`BetaManagedAgentsSessionThread`): the session's agent, status, stats and usage. */
function renderThread(doc: SessionDoc, state: SessionState): Json {
  const s = renderSession(doc, state);
  return {
    id: primaryThreadId(doc.session.id as string),
    agent: s.agent,
    archived_at: s.archived_at,
    created_at: s.created_at,
    parent_thread_id: null,
    session_id: s.id,
    stats: { ...(s.stats as Json), startup_seconds: 0 },
    status: s.status,
    type: "session_thread",
    updated_at: s.updated_at,
    usage: s.usage,
    workflow_run_id: null,
  };
}

/** A Files API list page: `next_page`, plus the cursor fields the managed-agents beta still returns. */
function filePage(data: Json[], next: string | null): Json {
  return {
    data,
    first_id: (data[0]?.id as string | undefined) ?? null,
    has_more: next !== null,
    last_id: (data.at(-1)?.id as string | undefined) ?? null,
    next_page: next,
  };
}

// ---- Live stream ----

const encoder = new TextEncoder();
/** Ping cadence (SSE comment-level keepalive the SDK ignores). */
const STREAM_PING_MS = 15_000;
/** Safety re-read while the session is idle and the agent's event socket is up: only a missed frame needs it. */
const STREAM_IDLE_POLL_MS = 30_000;
/** Re-read while a run is active, or while the event socket is down (also the reconnect cadence). */
const STREAM_ACTIVE_POLL_MS = 5_000;
/** A second read this long after a wake, for writes that land just after the event that woke us. */
const STREAM_SETTLE_MS = 600;
/** Reads never come closer together than this, however many frames arrive. */
const STREAM_MIN_GAP_MS = 250;
/** Triggers read at once, without the minimum gap: the end of a turn, or a stop for a tool result or confirmation. */
const STREAM_URGENT_TRIGGERS = new Set([
  "run_completed", "run_failed", "run_cancelled", "input_required",
  "workflow_status_idle", "workflow_status_ended", "workflow_error",
]);
/** Agent events that can change what the session's event list shows. Deltas are not among them. */
const LIVE_TRIGGERS = new Set([
  "run_queued", "run_started", "run_resumed", "run_completed", "run_failed", "run_cancelled",
  "input_required", "input_resolved", "tool_call_start", "tool_call_end", "context_compacted", "output_graded",
  "outcome_evaluation",
  "workflow_created", "workflow_status_running", "workflow_status_idle",
  "workflow_phase_started", "workflow_phase_ended", "workflow_child_started", "workflow_child_ended",
  "workflow_error", "workflow_status_ended",
]);
/** `event_deltas[]` values Anthropic accepts, and how many. */
const DELTA_TYPES = new Set(["agent.message", "agent.thinking"]);
const MAX_DELTA_VALUES = 100;

/** `event_deltas[]` (or `event_deltas`, repeated or comma-separated) → which previews are on. */
function deltaParams(c: C): { messages: boolean; thinking: boolean } {
  const url = new URL(c.req.url);
  const values = [...url.searchParams.getAll("event_deltas[]"), ...url.searchParams.getAll("event_deltas")]
    .flatMap((v) => v.split(","))
    .filter((v) => v !== "");
  if (values.length > MAX_DELTA_VALUES) throw invalid(`event_deltas: at most ${MAX_DELTA_VALUES} values`);
  const bad = values.find((v) => !DELTA_TYPES.has(v));
  if (bad !== undefined) throw invalid(`event_deltas: '${bad.slice(0, 64)}' is not one of agent.message, agent.thinking`);
  return { messages: values.includes("agent.message"), thinking: values.includes("agent.thinking") };
}

/** One previewed `agent.message` on this connection: the run it belongs to and the id it was announced as. */
interface Preview {
  runId: string;
  /** null: this generation is not previewed (it started before the connection could see all of it). */
  eventId: string | null;
  /** The request's `span.model_request_start` (`sevt_ps<seq>` of the message it answers). */
  spanId?: string;
  /** Text waits for event_start, which waits for the span start. */
  deltas: MessageDeltas;
  /** A tool, input or run event came after it: the next text is a new message. */
  closed?: boolean;
}

/** One `agent.thinking` this connection previews: Anthropic sends only its `event_start`, then the buffered event. */
interface ThinkingPreview {
  /** `agentThinkingId`: `sevt_kp<seq>` of the message the request answers. */
  eventId: string;
  /** That request's `span.model_request_start`: `event_start` waits for it. */
  spanId: string;
  started: boolean;
}

/**
 * Live `GET /v1/sessions/:id/events/stream`: new events only, as SSE (`event: <type>`).
 *
 * The stream subscribes to the agent's own event WebSocket (the same hibernatable socket `/v2/agents/:id/events`
 * bridges) and rebuilds the session's events only when a frame says something changed: a run, tool or input event.
 * Each rebuild (`SessionEventCursor` in `stream.ts`) reads the session document and the run list with the pending
 * inputs in parallel, then the history written since the last rebuild (a cursor): runs before history, so a stop is
 * never sent ahead of the tool use or message it follows. Rebuilds are coalesced to at most one per 250 ms plus one
 * settle read 600 ms after a wake; a run's end or a stop for input is read at once.
 * A safety re-read covers a frame lost in transit: every 30 s while the session is idle, every 5 s while a run is
 * active or the socket is down.
 *
 * With `event_deltas[]=agent.message` the socket's `text_delta` and `text_reset` frames also become previews: an `event_start`
 * naming the `agent.message` that will follow, then `event_delta` for new text. Previews are never stored and the buffered
 * `agent.message` is unchanged; see `openPreview` for when a model request is previewed and under which id.
 *
 * With `event_deltas[]=agent.thinking` a model request that thinks gets Anthropic's thinking progress marker: an
 * `event_start` naming its `agent.thinking` (no deltas follow), then the buffered `agent.thinking`, both before the
 * answer's own `event_start`. The marker comes from the agent's `thinking_start` frame (the first thinking block of a
 * generation's live partial); a request whose frame was missed but that started after the socket was up gets its
 * `event_start` just before the buffered event, so the order is the same.
 */
async function streamSession(
  c: C,
  cma: Cma,
  doc: SessionDoc,
  opts: { previews: boolean; thinking?: boolean; child?: ChildThread },
  timing?: ServerTiming,
): Promise<Response> {
  const sessionId = doc.session.id as string;
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const messageIds = messageIdsOf(doc);
  const sinceMs = Date.now();

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let ended = false;
  let wake: (() => void) | null = null;
  let dirty = false;
  /** A frame said the run ended or needs input: read without waiting out the minimum gap. */
  let urgent = false;
  let settleAt = 0;
  const signal = c.req.raw.signal;
  let socket: WebSocket | null = null;
  let lastConnectAttempt = 0;
  /** History seq at or before which a model request started before this socket was up: not previewed. */
  let previewFloor = Number.MAX_SAFE_INTEGER;
  let preview: Preview | null = null;
  let thinking: ThinkingPreview | null = null;
  const anyPreviews = opts.previews || opts.thinking === true;
  /** Preview work runs in frame order, one at a time. */
  let previewChain: Promise<void> = Promise.resolve();
  /** Event ids this connection sent, or that existed when it opened (the cursor's). */
  const seen = new Set<string>();

  const write = (chunk: string) => writer.write(encoder.encode(chunk)).catch(() => {});
  const frame = (type: string, data: Json) => write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

  /**
   * Which `agent.message` the first text of a generation belongs to, read from the newest history:
   * - the newest message is this run's prompt or last tool result: the model is writing the answer to it. In the
   *   `prev` id scheme the answer's id is known already (`sevt_mp<seq>`); in the `seq` scheme it is not, and the
   *   generation is not previewed.
   * - the newest message is this run's answer (the text arrived as it was persisted): its id is known in both
   *   schemes, unless the stream already sent it.
   * A request is previewed only when the message it answers is newer than `previewFloor`: then the socket was up
   * before the model started (Anthropic: a connection opened mid-request gets no deltas for it).
   */
  const openPreview = async (runId: string): Promise<Preview> => {
    const res = await stub.getHistory({ before: Number.MAX_SAFE_INTEGER, limit: 50 });
    const msgs = (res.messages as HistoryMessage[]).filter((m) => m.role !== "system" && !isFacadeNote(m));
    const last = msgs.at(-1);
    const prev = msgs.at(-2) ?? null;
    const deltas = new MessageDeltas();
    if (last && last.runId === runId && (last.role === "user" || last.role === "tool") && messageIds === "prev" && last.seq > previewFloor) {
      return { runId, eventId: agentMessageId("prev", { seq: 0 }, last), spanId: `sevt_ps${last.seq}`, deltas };
    }
    if (last && last.runId === runId && last.role === "assistant" && prev && prev.seq > previewFloor) {
      const id = agentMessageId(messageIds, last, prev);
      return { runId, eventId: seen.has(id) ? null : id, spanId: `sevt_ps${prev.seq}`, deltas };
    }
    return { runId, eventId: null, deltas };
  };
  const sendDelta = (id: string, text: string) =>
    frame("event_delta", { delta: { content: { text, type: "text" }, index: 0, type: "content_delta" }, event_id: id, type: "event_delta" });
  /** The thinking marker's `event_start`: once its span start is out, at most once per id. */
  const startThinking = (t: ThinkingPreview) => {
    if (t.started || seen.has(t.eventId)) return;
    t.started = true;
    void frame("event_start", { event: { id: t.eventId, type: "agent.thinking" }, type: "event_start" });
  };
  /**
   * The answer of a request that was thinking starts streaming: the thinking ended, so its buffered `agent.thinking`
   * goes out now (Anthropic sends it before the answer's `event_start`). The rebuild that reads it skips it as seen.
   */
  const endThinking = (spanId: string | undefined) => {
    const t = thinking;
    if (!t || !t.started || t.spanId !== spanId || seen.has(t.eventId)) return;
    seen.add(t.eventId);
    void frame("agent.thinking", { id: t.eventId, processed_at: new Date().toISOString(), type: "agent.thinking" });
  };
  const onThinking = async (runId: string) => {
    if (ended) return;
    const res = await stub.getHistory({ before: Number.MAX_SAFE_INTEGER, limit: 50 });
    const msgs = (res.messages as HistoryMessage[]).filter((m) => m.role !== "system" && !isFacadeNote(m));
    const last = msgs.at(-1);
    // The request answers the run's prompt or last tool result; one that started before the socket was up is not
    // previewed (its earlier frames are gone), and one whose answer is already in history goes with the rebuild.
    if (!last || last.runId !== runId || (last.role !== "user" && last.role !== "tool") || last.seq <= previewFloor) return;
    const eventId = agentThinkingId({ seq: 0 }, last);
    if (thinking?.eventId === eventId || seen.has(eventId)) return;
    thinking = { eventId, spanId: `sevt_ps${last.seq}`, started: false };
    if (seen.has(thinking.spanId)) startThinking(thinking);
    else {
      // The span start comes with a rebuild: ask for one now.
      dirty = true;
      wake?.();
    }
  };
  /** `event_start` and the text held for it. Called once the span start is out, or just before the message. */
  const startPreview = (p: Preview) => {
    const id = p.eventId;
    if (p.deltas.started || !id || seen.has(id)) return;
    endThinking(p.spanId);
    void frame("event_start", { event: { id, type: "agent.message" }, type: "event_start" });
    p.deltas.start((text) => void sendDelta(id, text));
  };
  const onText = async (runId: string, update: TextUpdate) => {
    if (ended) return;
    if (!preview || preview.runId !== runId || preview.closed) {
      if (!update.text) return;
      preview = await openPreview(runId);
    }
    const p = preview;
    // The buffered event is the last thing this connection sends for its id.
    const id = p.eventId;
    if (!id || seen.has(id)) return;
    p.deltas.push(update, (text) => void sendDelta(id, text));
    if (!p.deltas.started && p.spanId && seen.has(p.spanId)) startPreview(p);
  };
  const enqueuePreview = (fn: () => Promise<void> | void) => {
    previewChain = previewChain.then(fn).catch(() => {});
  };

  const connect = async (resetFloor: boolean) => {
    lastConnectAttempt = Date.now();
    try {
      // `notices=compat`: also wake on `notice` frames, sent when the facade logs an event of its own (`session.updated`).
      const up = await stub.fetch("https://agent.internal/ws?notices=compat", { headers: { Upgrade: "websocket" } });
      const ws = up.status === 101 ? up.webSocket : null;
      if (!ws) return;
      ws.addEventListener("message", ({ data }) => {
        try {
          const f = JSON.parse(String(data)) as { type?: string; runId?: string | null; event?: { type?: string; data?: Json } };
          if (f.type === "notice") {
            // The session document changed: read it now.
            dirty = true;
            urgent = true;
            wake?.();
            return;
          }
          if (f.type !== "event") return;
          const type = f.event?.type ?? "";
          const update = textUpdate(f.event);
          if (update) {
            const runId = f.runId;
            if (opts.previews && runId) enqueuePreview(() => onText(runId, update));
            return;
          }
          if (type === "thinking_start") {
            const runId = f.runId;
            if (opts.thinking && runId) enqueuePreview(() => onThinking(runId));
            return;
          }
          if (LIVE_TRIGGERS.has(type)) {
            // A tool, input or run event ends the generation that was writing: the next text is a new message.
            // It stays open for the rebuild that sends its span start and message.
            if (opts.previews) enqueuePreview(() => {
              if (preview) preview.closed = true;
            });
            dirty = true;
            // A run that ended or stopped for input is what the client waits on: read it now, not after the gap.
            if (STREAM_URGENT_TRIGGERS.has(type)) urgent = true;
            wake?.();
          }
        } catch {
          // ignore malformed frames
        }
      });
      ws.addEventListener("close", () => {
        if (socket === ws) {
          socket = null;
          previewFloor = Number.MAX_SAFE_INTEGER;
        }
      });
      ws.accept();
      socket = ws;
      if (resetFloor && anyPreviews) {
        // Deltas sent while the socket was down are gone: only requests answering newer messages are previewed.
        const t = await historyTail(cma, doc);
        previewFloor = t?.seq ?? 0;
        // A preview that was open lost its deltas with the socket: drop it (its message still arrives whole).
        enqueuePreview(() => {
          preview = null;
          thinking = null;
        });
      }
    } catch {
      socket = null;
    }
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    wake?.();
    try {
      socket?.close(1000, "stream closed");
    } catch {
      // already closed
    }
    void writer.close().catch(() => {});
  };
  signal.addEventListener("abort", finish);
  void writer.closed.catch(finish);
  // The socket opens alongside the baseline reads. Nothing between the two is missed: the first pass of the loop
  // rebuilds once the socket is up (anything that changed while it was coming up), and with previews the socket sets
  // its own floor from a tail read after it is up (`connect(true)`), so only requests that start after it are previewed.
  // What already happened is not replayed: the cursor seeds every event derivable now without new history (including
  // a model request already in flight). It reads runs before history, as the event list does (see `stream.ts`).
  const source: SessionEventSource = {
    readDoc: async () => {
      const fresh = (await cma.tenant.compatGet(NS_SESSION, sessionId)) as SessionDoc | null;
      if (!fresh) return null;
      if (opts.child) return { logged: childLogged(fresh, opts.child.view.threadId), agent: opts.child.agent, childView: opts.child.view };
      return { logged: fresh.logged, asyncTools: (fresh.session.async_tools as Json | undefined)?.type === "enabled", agent: fresh.session.agent as Json, toolRevisions: fresh.toolRevisions, ...(await rosterView(cma, fresh)) };
    },
    // Re-read on every lifecycle event: only the changed runs cross the RPC.
    readState: (() => { const readRuns = runStateReader(getAgentStub(cma.env, doc.camelAgentId)); return () => readSessionState(cma, doc, readRuns); })(),
    readHistory: (after) => readHistory(cma, doc, after),
    readTail: () => historyTail(cma, doc),
  };
  const [, opened] = await Promise.all([
    connect(anyPreviews),
    SessionEventCursor.open(source, {
      sessionId,
      messageIds,
      sinceMs,
      doc: opts.child
        ? { logged: childLogged(doc, opts.child.view.threadId), agent: opts.child.agent, childView: opts.child.view }
        : { logged: doc.logged, agent: doc.session.agent as Json, toolRevisions: doc.toolRevisions, ...(await rosterView(cma, doc)) },
      seen,
    }),
  ]);
  const events = opened.cursor;
  dirty = true;
  timing?.mark("open");
  let active = isActive(opened.state);

  const refresh = async (): Promise<boolean> => {
    const read = await events.read();
    if (!read.deleted && read.events.some((e) => e.type === "user.define_outcome")) {
      read.events = fillDefineOutcomes(read.events, await loadOutcomes(cma.tenant, sessionId));
    }
    if (read.deleted) {
      const ev = { id: `sevt_d_${sessionId}`, processed_at: new Date().toISOString(), type: "session.deleted" };
      await frame("session.deleted", ev);
      return false;
    }
    active = isActive(read.state);
    for (const ev of read.events) {
      const id = ev.id as string;
      const p = preview;
      if (ev.type === "agent.thinking" && opts.thinking && !seen.has(id)) {
        // Its `event_start` first: announced live, or now for a request that started after the socket was up.
        const t = thinking?.eventId === id ? thinking : null;
        const answered = Number(/^sevt_kp?(\d+)$/.exec(id)?.[1] ?? 0);
        if (t) startThinking(t);
        else if (socket && answered > previewFloor) startThinking({ eventId: id, spanId: "", started: false });
      }
      if (p && id === p.eventId) startPreview(p);
      seen.add(id);
      await frame(String(ev.type), ev);
      if (thinking && id === thinking.spanId) startThinking(thinking);
      if (p && id === p.spanId) startPreview(p);
    }
    // A stop waits for the events it names: read again at once, from the same history cursor.
    if (read.held) {
      dirty = true;
      urgent = true;
    }
    return true;
  };

  const loop = async () => {
    await write(": connected\n\n");
    let lastPing = Date.now();
    let lastRead = 0;
    while (!ended) {
      const now = Date.now();
      const pollMs = active || !socket ? STREAM_ACTIVE_POLL_MS : STREAM_IDLE_POLL_MS;
      let due = lastRead + pollMs;
      if (settleAt) due = Math.min(due, settleAt);
      if (dirty) due = Math.min(due, urgent ? now : lastRead + STREAM_MIN_GAP_MS);
      const waitMs = Math.max(0, Math.min(due, lastPing + STREAM_PING_MS) - now);
      if (waitMs > 0) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, waitMs);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = null;
      }
      if (ended) break;
      const t = Date.now();
      if (t - lastPing >= STREAM_PING_MS) {
        lastPing = t;
        await write(`event: ping\ndata: {"type":"ping"}\n\n`);
      }
      const wasDirty = dirty;
      const readDue = t >= lastRead + pollMs || (settleAt && t >= settleAt) || (dirty && (urgent || t >= lastRead + STREAM_MIN_GAP_MS));
      if (!readDue) continue;
      dirty = false;
      urgent = false;
      settleAt = wasDirty ? t + STREAM_SETTLE_MS : 0;
      lastRead = t;
      // Deltas already received go out before the rebuild that may carry their buffered message.
      await previewChain;
      if (!(await refresh())) break;
      if (!socket && t - lastConnectAttempt >= STREAM_ACTIVE_POLL_MS) await connect(true);
    }
    finish();
  };
  loop().catch((err) => {
    if (ended) return;
    void toErrorResponse(err)
      .json()
      .then((body) => write(`event: error\ndata: ${JSON.stringify(body)}\n\n`))
      .catch(() => {})
      .finally(finish);
  });
  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...(timing ? timing.headers() : {}),
    },
  });
}

// ---- App ----

/** `waitUntil` of the request's execution context, when it has one (Hono throws on `executionCtx` without). */
function waitUntilOf(c: C): ((p: Promise<unknown>) => void) | undefined {
  try {
    const exec = c.executionCtx;
    return (p) => exec.waitUntil(p);
  } catch {
    return undefined;
  }
}

/**
 * What a thrown error answered, for the request's `compat_request` point: a not-supported answer with what was not
 * supported, a camelRun error by its code (`monthly_cap_exceeded`), any other by its Anthropic error type.
 */
function noteError(c: C, err: unknown): void {
  if (err instanceof CompatError) {
    if (err.message.startsWith(NOT_SUPPORTED_PREFIX)) noteCompatError(c.req.raw, null, err.message.slice(NOT_SUPPORTED_PREFIX.length));
    else noteCompatError(c.req.raw, err.type);
    return;
  }
  const code = (err as { code?: unknown } | null)?.code;
  noteCompatError(c.req.raw, typeof code === "string" ? code : null);
}

/** Managed Agents answers 400 when a memory store call names both betas; so does the facade (it requires neither). */
async function memoryBetaGuard(c: C, next: () => Promise<void>): Promise<Response | void> {
  if (memory.bothBetas(c.req.header("anthropic-beta"))) {
    return errorResponse(
      400,
      "invalid_request_error",
      `Send ${memory.MEMORY_BETA} or ${memory.MANAGED_AGENTS_BETA} in anthropic-beta on memory store requests, not both`,
      requestIds.get(c.req.raw),
    );
  }
  await next();
}

async function executeRotateSessionGitHubToken(
  cma: Cma,
  sessionId: string,
  resourceId: string,
  authorizationToken: unknown,
): Promise<Json> {
  if (!ID_RE.test(sessionId)) throw notFound("Session", sessionId);
  const doc = await loadSession(cma, sessionId);
  const found = findResource(doc, resourceId);
  if (found.resource.type !== "github_repository" || !found.github) {
    throw invalid(`Only github_repository resources support authorization_token rotation; this is a ${String(found.resource.type)} resource`);
  }
  if (authorizationToken === undefined || authorizationToken === null) throw invalid("authorization_token: field required");
  const token = github.parseToken(authorizationToken);
  if (doc.session.archived_at) throw invalid("Archived sessions cannot be updated");
  await github.storeGitHubToken(cma.env, cma.tenant, cma.auth.tenantId, doc.session.id as string, found.resource.id as string, token);
  const now = new Date().toISOString();
  found.github.hasToken = true;
  found.resource.updated_at = now;
  doc.session.updated_at = now;
  await saveSession(cma, doc);
  return found.resource;
}

async function executeAnthropicImport(cma: Cma, body: Json): Promise<Json> {
  const assertMcpUrl = mcpUrlGuard(cma.env);
  const report = await importFromAnthropic(body, {
    putAgentVersions: async (agent, versions) => {
      for (const v of versions) {
        await cma.tenant.compatPut(NS_AGENT_VERSION, versionId(agent.id as string, v.version as number), v, agent.id as string);
      }
      await cma.tenant.compatPut(NS_AGENT_VERSION, versionId(agent.id as string, agent.version as number), agent, agent.id as string);
      await cma.tenant.compatPut(NS_AGENT, agent.id as string, { agent });
    },
    createEnvironment: async (environment) => {
      await cma.tenant.compatPut(NS_ENV, environment.id as string, {
        environment: {
          id: environment.id,
          archived_at: environment.archived_at ?? null,
          config: normalizeEnvConfigLenient(environment.config),
          created_at: environment.created_at ?? new Date().toISOString(),
          description: typeof environment.description === "string" ? environment.description : null,
          metadata: normalizeMetadata(environment.metadata ?? {}),
          name: typeof environment.name === "string" ? environment.name : String(environment.id),
          scope: environment.scope === "account" ? "account" : "organization",
          type: "environment",
          updated_at: environment.updated_at ?? new Date().toISOString(),
        },
      });
    },
    createSession: async (session, messages, files, systemMessages) => {
      const camelKey = `cma_${session.id as string}`;
      // An imported session runs under its environment's policy, as a new session on it does (sessionPolicy). Without
      // it (not found at Anthropic) the session is marked and takes no new messages until it is imported.
      const envDoc = await cma.tenant.compatGet(NS_ENV, String(session.environment_id ?? ""));
      const { network, workspace, sandbox } = sessionPolicy(cma.env, (envDoc?.environment as Json | undefined) ?? null, session.agent as Json, { imported: true });
      const config: AgentUpsertInput = {
        ...camelConfigFor(session.agent as Json, { model: await modelRoute(cma) }),
        ...(network ? { network } : {}),
        ...(workspace ? { workspace } : {}),
        ...(sandbox ? { sandbox } : {}),
      };
      applyAsyncTools(config.tools, session.async_tools);
      // Its system messages go on at the end of the instructions, as for a session's own (`system-message.ts`).
      const systemTexts = systemMessages.map((m) => systemMessageText(m.content));
      if (systemTexts.length > 0) config.instructions = [config.instructions, ...systemTexts].filter(Boolean).join("\n\n");
      // copy_files: the session's outputs go into a workspace repo made for it, given to its agent below.
      const written: Array<{ path: string; error?: string }> = [];
      if (files.length > 0) {
        let repoId: string | null = null;
        try {
          repoId = (await v2<{ repoId: string }>(cma, "POST", "/v2/repos", { name: `${camelKey}-repo` })).repoId;
        } catch (err) {
          const why = `creating the session's workspace failed: ${(err as Error).message}`;
          for (const f of files) written.push({ path: f.path, error: why });
        }
        if (repoId) {
          config.repoId = repoId;
          for (const f of files) {
            try {
              await v2(cma, "POST", `/v2/repos/${encodeURIComponent(repoId)}/write`, {
                author: "camelrun-import",
                message: `Import ${f.fileId} from Claude Managed Agents`,
                puts: [{ path: f.path, base64: f.base64 }],
              });
              written.push({ path: f.path });
            } catch (err) {
              written.push({ path: f.path, error: (err as Error).message });
            }
          }
        }
      }
      const created = await v2<{ id: string }>(cma, "PUT", `/v2/agents/${encodeURIComponent(camelKey)}`, config);
      if (messages.length > 0) {
        await v2(cma, "POST", `/v2/agents/${encodeURIComponent(camelKey)}/import-history`, { messages });
      }
      await saveSession(cma, {
        session, camelKey, camelAgentId: created.id, ids: 2, policy: SESSION_POLICY,
        logged: systemMessages.slice(-MAX_LOGGED_EVENTS).map((m) => ({ ...m, type: "system.message" as const })),
        ...(systemTexts.length > 0 ? { systemMessages: systemTexts } : {}),
        ...(envDoc ? { environmentChecked: true as const } : { environmentMissing: true as const }),
      });
      return written;
    },
    putMemoryStore: (store, memories) => memory.importStore(memCtx(cma), store, memories, apiActor(cma)),
    exists: async (kind, id) =>
      Boolean(await cma.tenant.compatGet(
        kind === "agent" ? NS_AGENT : kind === "environment" ? NS_ENV : kind === "memory_store" ? memory.NS_MEMSTORE : NS_SESSION,
        id,
      )),
  }, {
    origin: anthropicApiOrigin(cma.env),
    assertMcpUrl,
    mapModel: await importModelMapper(cma),
    // `networking: limited` is enforced for every session on the environment (sessionNetwork).
    networkingEnforced: true,
  });
  // A dry run is a migration being weighed: what it found not ready is the demand signal for the facade.
  if (report.dry_run) {
    for (const gap of importGaps(report)) {
      recordCamelRunAnalytics(cma.env, {
        event: "compat_import_gap", tenantId: cma.auth.tenantId, agentId: "anthropic",
        model: gap.kind, status: gap.status, itemCount: gap.count,
      });
    }
  }
  return report as unknown as Json;
}

export interface DirectCmaParams {
  env: Env;
  exec: ExecutionContext;
  auth: AuthContext;
  bearer: string;
  origin: string;
  internal: InternalFetch;
}

function makeDirectCma(p: DirectCmaParams): Cma {
  return {
    env: p.env,
    exec: p.exec,
    auth: p.auth,
    bearer: p.bearer,
    tokenHash: "",
    origin: p.origin,
    tenant: getTenantStub(p.env, p.auth.tenantId),
    internal: p.internal,
    direct: { upsertKeyedAgent: async () => { throw new Error("upsertKeyedAgent unavailable"); } },
    requestId: newRequestId(),
    request: new Request(`${p.origin}/anthropic/v1/mcp`),
  };
}

export async function runAnthropicCompatImport(p: DirectCmaParams, body: Json): Promise<Json> {
  return executeAnthropicImport(makeDirectCma(p), body);
}

export async function rotateCmaSessionGitHubToken(
  p: DirectCmaParams,
  sessionId: string,
  resourceId: string,
  authorizationToken: unknown,
): Promise<Json> {
  return executeRotateSessionGitHubToken(makeDirectCma(p), sessionId, resourceId, authorizationToken);
}

export function createAnthropicCompatApp(internal: InternalFetch, direct: DirectHandlers): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(defaultOnError);
  // Every response carries a `request-id` (the SDK's `request_id`), success or error, and is logged with it. An error
  // response already has the id its body names; the rest get a fresh one.
  app.use("*", async (c, next) => {
    const started = Date.now();
    const ownId = newRequestId();
    requestIds.set(c.req.raw, ownId);
    await nextKeepingRouteIndex(c, next);
    const set: Record<string, string> = {};
    let requestId = c.res.headers.get("request-id");
    if (!requestId) set["request-id"] = requestId = ownId;
    const tenantId = verifiedTenants.get(c.req.raw);
    if (tenantId) {
      set[ORGANIZATION_HEADER] = await organizationIdFor(tenantId);
      set[WORKSPACE_HEADER] = workspaceIdFor(tenantId);
    }
    if (Object.keys(set).length) {
      try {
        for (const [k, v] of Object.entries(set)) c.res.headers.set(k, v);
      } catch {
        // Immutable headers (a response passed through from fetch): copy it.
        const headers = new Headers(c.res.headers);
        for (const [k, v] of Object.entries(set)) headers.set(k, v);
        c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers });
      }
    }
    const ms = Date.now() - started;
    console.log({
      message: "anthropic compat request",
      request_id: requestId,
      method: c.req.method,
      path: c.req.path.slice(0, 200),
      status: c.res.status,
      ms,
    });
    if (tenantId) noteCompatTenant(c.req.raw, tenantId);
    recordCompatRequest(c.env, waitUntilOf(c), {
      vendor: "anthropic",
      request: c.req.raw,
      method: c.req.method,
      routePath: routePath(c),
      path: c.req.path,
      status: c.res.status,
      durationMs: ms,
      fallbackErrorCode: typeForStatus,
    });
  });
  type Handler = (c: C, cma: Cma) => Promise<Response>;
  const route = (scope: string | readonly string[], handler: Handler) => async (c: C) => {
    try {
      const cma = await cmaCredentials(c, internal, direct);
      await authenticate(c, cma);
      try {
        assertTenantScope(cma.auth, scope);
      } catch {
        throw scopeError(scope);
      }
      return await handler(c, cma);
    } catch (err) {
      noteError(c, err);
      return toErrorResponse(err, requestIds.get(c.req.raw));
    }
  };
  /** A hot path: the handler verifies the key itself, in its first TenantDO call (`authorize`). */
  const fastRoute = (handler: Handler) => async (c: C) => {
    try {
      return await handler(c, await cmaCredentials(c, internal, direct));
    } catch (err) {
      noteError(c, err);
      return toErrorResponse(err, requestIds.get(c.req.raw));
    }
  };
  const READ = "agent:read";
  const RUN = ["agent:run"];
  const WRITE = "agent:admin";
  const IMPORT = "*";
  const unsupported = (what: string) => (c: C) => {
    noteCompatError(c.req.raw, null, what);
    return toErrorResponse(notSupported(what), requestIds.get(c.req.raw));
  };
  /** Managed Agents webhooks for what a route did (`webhook-events.ts`), durably queued before returning. */
  const hook = (cma: Cma, type: CmaWebhookEvent["type"], id: string) => emitCmaWebhooks(cma.env, cma.auth.tenantId, [{ type, id }]);

  // Agents
  app.post("/v1/agents", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    const now = new Date().toISOString();
    const id = newId("agent");
    const built = await withRoster(cma, { ...buildAgent(cma.env, body, null), id });
    const agent = { ...built, id, version: 1, created_at: now, updated_at: now, archived_at: null };
    await resolveSkillRefs(skillRefDeps(cma), (agent as Json).skills);
    await putAgent(cma, agent);
    await hook(cma, "agent.created", id);
    return c.json(redactAgentForRead(agent));
  }));
  app.get("/v1/agents", route(READ, async (c, cma) => {
    const limit = limitParam(c, 20, 100);
    const includeArchived = boolParam(c, "include_archived");
    const created = createdAtParam(c, ["gte", "lte"]);
    const data: Json[] = [];
    let after = pageParam(c);
    // Archived agents and the created_at bounds are filtered after the page read, so keep reading until the page is full.
    for (let i = 0; i < 20 && data.length < limit; i++) {
      const page = await cma.tenant.compatList(NS_AGENT, { limit: limit - data.length, after, order: "desc" });
      for (const d of page.docs) {
        const agent = d.agent as Json;
        if ((includeArchived || !agent.archived_at) && created(agent.created_at)) data.push(redactAgentForRead(agent));
      }
      after = page.next ?? undefined;
      if (!page.next) break;
    }
    return c.json({ data, next_page: data.length >= limit ? (after ?? null) : null });
  }));
  app.get("/v1/agents/:id", route(READ, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    const v = c.req.query("version");
    return c.json(redactAgentForRead(await resolveAgentVersion(cma, doc, v === undefined ? undefined : Number(v))));
  }));
  app.post("/v1/agents/:id", route(WRITE, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    const body = await readJson(c);
    if (doc.agent.archived_at) throw invalid("Archived agents cannot be updated");
    if (body.version !== undefined && body.version !== doc.agent.version) {
      throw new CompatError(409, "invalid_request_error", `Agent is at version ${String(doc.agent.version)}, not ${String(body.version)}`);
    }
    const next = await withRoster(cma, buildAgent(cma.env, body, doc.agent));
    if (body.skills !== undefined) await resolveSkillRefs(skillRefDeps(cma), next.skills);
    if (!agentChanged(next, doc.agent)) return c.json(redactAgentForRead(doc.agent));
    const now = new Date().toISOString();
    const agent = { ...next, id: doc.agent.id, version: (doc.agent.version as number) + 1, created_at: doc.agent.created_at, updated_at: now, archived_at: null };
    await putAgent(cma, agent);
    await hook(cma, "agent.updated", agent.id as string);
    return c.json(redactAgentForRead(agent));
  }));
  app.post("/v1/agents/:id/archive", route(WRITE, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    if (!doc.agent.archived_at) {
      doc.agent = { ...doc.agent, archived_at: new Date().toISOString() };
      await cma.tenant.compatPut(NS_AGENT, doc.agent.id as string, doc);
      await hook(cma, "agent.archived", doc.agent.id as string);
    }
    // As at Anthropic, archiving an agent archives its deployments.
    await archiveAgentDeployments(cma.env, cma.auth.tenantId, cma.tenant, doc.agent.id as string);
    return c.json(redactAgentForRead(doc.agent));
  }));
  app.get("/v1/agents/:id/versions", route(READ, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    const page = await cma.tenant.compatList(NS_AGENT_VERSION, {
      parent: doc.agent.id as string,
      limit: limitParam(c, 20, 100),
      after: pageParam(c),
      order: "desc",
    });
    return c.json({ data: page.docs.map((v) => redactAgentForRead(v)), next_page: page.next });
  }));

  // Environments
  app.post("/v1/environments", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 256) throw invalid("name is required (1-256 characters)");
    if (body.description !== undefined && body.description !== null && typeof body.description !== "string") throw invalid("description: expected a string");
    const now = new Date().toISOString();
    const environment = {
      id: newId("env"),
      archived_at: null,
      config: normalizeEnvConfig(body.config),
      created_at: now,
      description: (body.description as string | null | undefined) ?? null,
      metadata: normalizeMetadata(body.metadata),
      name: body.name,
      scope: body.scope === "account" ? "account" : "organization",
      type: "environment",
      updated_at: now,
    };
    environmentWorkspace(environment.metadata); // validates camelrun.workspace / camelrun.read_only_paths
    metadataIdleTimeout(environment.metadata, "environment"); // validates camelrun.idle_timeout_seconds
    await cma.tenant.compatPut(NS_ENV, environment.id, { environment });
    await hook(cma, "environment.created", environment.id);
    prebuildEnvironment(cma, environment);
    return envResponse(c, environment);
  }));
  app.get("/v1/environments", route(READ, async (c, cma) => {
    // Managed Agents takes up to 1,000 environments a page (agents and sessions: 100).
    const limit = limitParam(c, 20, 1000);
    const includeArchived = boolParam(c, "include_archived");
    const page = await cma.tenant.compatList(NS_ENV, { limit, after: pageParam(c), order: "desc" });
    const data = page.docs.map((d) => d.environment as Json).filter((e) => includeArchived || !e.archived_at);
    return c.json({ data, next_page: page.next });
  }));
  app.get("/v1/environments/:id", route(READ, async (c, cma) => envResponse(c, await loadEnv(cma, pid(c, "Environment")))));
  app.post("/v1/environments/:id", route(WRITE, async (c, cma) => {
    const env = await loadEnv(cma, pid(c, "Environment"));
    const body = await readJson(c);
    if (env.archived_at) throw invalid("Archived environments cannot be updated");
    const next: Json = { ...env, updated_at: new Date().toISOString() };
    if (typeof body.name === "string" && body.name.trim() && body.name.length <= 256) next.name = body.name;
    if (body.description !== undefined) next.description = typeof body.description === "string" ? body.description : null;
    if (body.config !== undefined && body.config !== null) next.config = normalizeEnvConfig(body.config);
    if (body.metadata !== undefined) next.metadata = normalizeMetadata(body.metadata, env.metadata as Record<string, string>);
    environmentWorkspace(next.metadata);
    metadataIdleTimeout(next.metadata, "environment");
    await cma.tenant.compatPut(NS_ENV, env.id as string, { environment: next });
    // Only an update that changed a field is an `environment.updated`, as at Anthropic.
    if (JSON.stringify({ ...next, updated_at: null }) !== JSON.stringify({ ...env, updated_at: null })) await hook(cma, "environment.updated", env.id as string);
    if (JSON.stringify(next.config) !== JSON.stringify(env.config)) prebuildEnvironment(cma, next);
    return envResponse(c, next);
  }));
  app.delete("/v1/environments/:id", route(WRITE, async (c, cma) => {
    const id = pid(c, "Environment");
    if (!(await cma.tenant.compatDelete(NS_ENV, id))) throw notFound("Environment", id);
    await hook(cma, "environment.deleted", id);
    return c.json({ id, type: "environment_deleted" });
  }));
  app.post("/v1/environments/:id/archive", route(WRITE, async (c, cma) => {
    const env = await loadEnv(cma, pid(c, "Environment"));
    const next = env.archived_at ? env : { ...env, archived_at: new Date().toISOString() };
    await cma.tenant.compatPut(NS_ENV, env.id as string, { environment: next });
    if (!env.archived_at) await hook(cma, "environment.archived", env.id as string);
    return envResponse(c, next);
  }));
  app.all("/v1/environments/:id/work/*", unsupported("self-hosted environment work queues"));
  app.all("/v1/environments/:id/work", unsupported("self-hosted environment work queues"));

  // Sessions
  app.post("/v1/sessions", fastRoute(async (c, cma) => {
    const timing = new ServerTiming();
    // Everything that needs no Durable Object is checked first; its errors are thrown after the key check's.
    const input = await check(async () => {
      const body = await readJson(c);
      const ref = body.agent;
      let agentId: string;
      let version: unknown;
      let overrides: Json | null = null;
      if (typeof ref === "string") agentId = ref;
      else if (ref && typeof ref === "object" && typeof (ref as Json).id === "string") {
        const r = ref as Json;
        agentId = r.id as string;
        version = r.version;
        if (r.type === "agent_with_overrides") overrides = r;
        else if (r.type !== "agent") throw invalid("agent.type must be 'agent' or 'agent_with_overrides'");
      } else throw invalid("agent is required");
      if (!ID_RE.test(agentId)) throw notFound("Agent", agentId);
      rejectStructuredOutput(body, "session");
      if (overrides) rejectStructuredOutput(overrides, "agent");
      if (overrides && overrides.model !== null && typeof overrides.model === "object") rejectStructuredOutput(overrides.model as Json, "agent.model");
      if (typeof body.environment_id !== "string" || !ID_RE.test(body.environment_id)) throw invalid("environment_id is required");
      if (body.resources !== undefined && body.resources !== null && !Array.isArray(body.resources)) throw invalid("resources must be an array");
      const resources = (Array.isArray(body.resources) ? body.resources : []) as unknown[];
      if (resources.length > MAX_SESSION_RESOURCES) throw invalid(`At most ${MAX_SESSION_RESOURCES} resources per session`);
      const parsed = resources.map((r) => parseCreateResource(r));
      const resourceInputs = parsed.filter((r): r is ResourceInput => "fileId" in r);
      const memoryInputs = parsed.filter((r): r is memory.MemoryAttachInput => "storeId" in r);
      const githubInputs = parsed.filter((r): r is github.GitHubResourceInput => "repo" in r);
      if (githubInputs.length > github.MAX_GITHUB_REPOSITORIES) throw invalid(`At most ${github.MAX_GITHUB_REPOSITORIES} github_repository resources per session`);
      github.assertDistinctMounts(githubInputs.map((g) => g.mountPath));
      checkInitialEventTypes(body.initial_events);
      checkInitialOutcomes(body.initial_events);
      if (body.vault_ids !== undefined && body.vault_ids !== null && (!Array.isArray(body.vault_ids) || body.vault_ids.some((v) => typeof v !== "string"))) {
        throw invalid("vault_ids must be an array of vault ids");
      }
      if (body.deployment_id !== undefined && body.deployment_id !== null) throw notSupported("deployments");
      if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.length > 1000)) {
        throw invalid("title must be a string of at most 1000 characters");
      }
      return { body, agentId, version, overrides, resourceInputs, memoryInputs, githubInputs, environmentId: body.environment_id, asyncTools: normalizeAsyncTools(body.async_tools) };
    });
    const wanted = input.ok && typeof input.value.version === "number" && Number.isInteger(input.value.version) && input.value.version >= 1
      ? input.value.version
      : null;
    // The new agent's Durable Object: a spare made after an earlier session, else a fresh id whose object starts
    // being created now, alongside the TenantDO call (the warm call writes nothing).
    const freshAgentId = randomId("agt", 8);
    const freshWarm = input.ok ? getAgentStub(cma.env, freshAgentId).warm(false).catch(() => null) : null;
    // One TenantDO call: the key and its scope, the agent, the environment, the asked version, the provider list
    // (where claude-* models go) and the spare agent id.
    const authorized = await authorize(cma, WRITE, input.ok
      ? {
          docs: [
            { namespace: NS_AGENT, id: input.value.agentId },
            { namespace: NS_ENV, id: input.value.environmentId },
            ...(wanted !== null ? [{ namespace: NS_AGENT_VERSION, id: versionId(input.value.agentId, wanted) }] : []),
          ],
          providers: true,
          claim: { namespace: NS_SPARE, id: SPARE_ID },
        }
      : {});
    timing.mark("authorize");
    const spare = typeof authorized.claimed?.agentId === "string" && /^agt_[A-Za-z0-9_-]{1,64}$/.test(authorized.claimed.agentId)
      ? authorized.claimed.agentId
      : null;
    // Whatever happens next, leave a spare for the next session: the fresh object when the spare was used.
    cma.exec.waitUntil(refillSpare(cma, spare ? freshAgentId : null, freshWarm));
    const { body, agentId, version, overrides, resourceInputs, memoryInputs, githubInputs, asyncTools } = unwrap(input);
    // `Idempotency-Key`: the key names the session, so a retried create (a deployment run's, `deployments.ts`) returns
    // the session the first attempt made instead of making a second one.
    const idem = c.req.header("idempotency-key") || undefined;
    const idemId = idem ? await idempotentSessionId(cma.auth.tenantId, idem) : null;
    if (idemId) {
      const existing = (await cma.tenant.compatGet(NS_SESSION, idemId)) as SessionDoc | null;
      if (existing) return c.json(await renderSessionFull(cma, existing, await readSessionState(cma, existing)), 200, timing.headers());
    }
    const agentDoc = authorized.docs[0] as AgentDoc | null;
    if (!agentDoc) throw notFound("Agent", agentId);
    if (agentDoc.agent.archived_at) throw invalid(`Agent '${agentId}' is archived`);
    // Every file and memory store exists (in this tenant) before anything is created.
    for (const r of resourceInputs) await readFileMeta(cma, r.fileId);
    const mounts = await memory.prepareMemoryMounts(memCtx(cma), memoryInputs);
    const envDoc = authorized.docs[1] as { environment: Json } | null;
    if (!envDoc) throw notFound("Environment", body.environment_id as string);
    const env = envDoc.environment;
    if (env.archived_at) throw invalid(`Environment '${String(env.id)}' is archived`);
    let agent = await resolveAgentVersion(cma, agentDoc, version, wanted !== null ? (authorized.docs[2] ?? null) : undefined);
    agent = withActiveStoredModel(agent);
    if (overrides) {
      const patch: Json = {};
      for (const k of ["mcp_servers", "model", "skills", "system", "tools"]) if (overrides[k] !== undefined) patch[k] = overrides[k];
      agent = { ...buildAgent(cma.env, patch, agent), id: agent.id, version: agent.version };
    }
    // The rosters (subagents + workflows): each rostered agent's pinned version, checked again (overrides can change tools).
    const rostered: Json[] = [];
    const hasSubagents = delegates(agent.multiagent as Json | null);
    const hasWorkflows = usesWorkflows(agent.multiagent as Json | null);
    if (hasSubagents || hasWorkflows) {
      const seenVersion = new Set<string>();
      const allEntries = [
        ...rosterOf(agent.multiagent as Json).entries,
        ...workflowRosterOf(agent.multiagent as Json).entries,
      ];
      for (const e of allEntries) {
        if (e.type !== "agent") continue;
        const vid = versionId(e.id as string, e.version as number);
        if (seenVersion.has(vid)) continue;
        seenVersion.add(vid);
        const v = (await cma.tenant.compatGet(NS_AGENT_VERSION, vid)) as Json | null;
        if (!v) throw invalid(`multiagent: agent '${String(e.id)}' version ${String(e.version)} not found`);
        rostered.push(withActiveStoredModel(v));
      }
      await withRoster(cma, agent);
    }
    const snapshot = sessionAgentSnapshot(agent);
    // Session overrides are explicit model choices and still have to pass validation.
    assertManagedModelNotRetired(String((snapshot.model as Json | undefined)?.id ?? ""));
    budgetToUsd(body.budget); // validates
    const id = idemId ?? newId("sesn");
    const camelKey = `cma_${id}`;
    // The environment's networking and workspace policy are read once, here: the session keeps them, as its agent
    // config is kept.
    const policy = sessionPolicy(cma.env, env, snapshot);
    const network = policy.network;
    // A read_only memory store's directory is a read-only path of the workspace, enforced by the sandbox and the
    // lineage (holder policy).
    const workspace = memory.memoryWorkspace(policy.workspace, mounts);
    assertResourcesWritable(workspace, resourceInputs);
    assertRepositoriesWritable(workspace, githubInputs);
    const sandbox = policy.sandbox;
    // The sandbox's idle window: the session's own metadata, else its environment's (`workspace.ts`).
    const idleTimeoutSeconds = metadataIdleTimeout(body.metadata, "session") ?? metadataIdleTimeout(env?.metadata, "environment");
    if (idleTimeoutSeconds !== undefined) {
      // Checked before anything exists, at the size the session's sandbox runs at (the deployment's default).
      try {
        normalizeVmIdleTimeout(idleTimeoutSeconds, deploymentVmSize(cma.env), "metadata.camelrun.idle_timeout_seconds");
      } catch (err) {
        throw invalid(err instanceof Error ? err.message : String(err));
      }
    }
    // Every thread's web tools are bound by the environment's allowed hosts, the rostered agents' included.
    if (network) for (const r of rostered) assertWebDomainsWithinHosts(r, network.allowedHosts);
    // Each skill reference becomes a camelRun skill slug now: a pinned version's own slug, `latest` the newest one.
    const skillSlugs = await resolveSkillRefs(skillRefDeps(cma), snapshot.skills);
    const route = await modelRoute(cma, authorized);
    // Vaults: each must be an active vault of this tenant; their credentials become the MCP servers' headers, on the
    // session agent and on each roster definition (vault credentials apply to every thread, as at Anthropic).
    const vaultIds = await sessionVaultIds(cma, body.vault_ids);
    const rosterBound: Record<string, string> = {};
    const memoryStores = mounts.map((m) => ({
      storeId: m.storeId,
      access: m.readOnly ? ("read_only" as const) : ("read_write" as const),
      ...(m.resource.instructions ? { instructions: String(m.resource.instructions) } : {}),
    }));
    const config: AgentUpsertInput = {
      ...camelConfigFor(snapshot, { model: route, skills: skillSlugs }),
      ...(network ? { network } : {}),
      ...(workspace ? { workspace } : {}),
      ...(sandbox || idleTimeoutSeconds ? { sandbox: { ...sandbox, ...(idleTimeoutSeconds ? { idleTimeoutSeconds } : {}) } } : {}),
      ...(memoryStores.length > 0 ? { memoryStores } : {}),
    };
    applyAsyncTools(config.tools, asyncTools);
    // A model this account cannot pay for (no cash, not the starter credit's model, no key of its own) is refused now,
    // with the run's own 402, before the session, its agent or anything else exists.
    await assertSetupFunding(cma.env, cma.auth.tenantId, String(config.model ?? ""), { surface: "cma_session_create", keyScope: config.keyScope ?? null });
    let roster: SessionRosterEntry[] | undefined;
    let workflowRoster: SessionRosterEntry[] | undefined;
    const provisionRosterEntries = async (entries: SessionRosterEntry[]) => {
      for (const e of entries) {
        const source = e.kind === "agent" ? rostered.find((r) => r.id === e.agent.id && r.version === e.agent.version)! : snapshot;
        const skills = e.kind === "agent" ? await resolveSkillRefs(skillRefDeps(cma), source.skills) : skillSlugs;
        const { queue: _queue, ...def } = camelConfigFor({ ...source, multiagent: null }, { model: route, skills });
        if (vaultIds.length > 0 && def.mcpServers?.length) {
          const applied = await withVaultCredentials(cma, vaultIds, def.mcpServers);
          def.mcpServers = applied.servers;
          Object.assign(rosterBound, prefixBinding(e.slug, applied.bound));
        }
        await cma.tenant.upsertDefinition(e.slug, def);
      }
    };
    if (hasSubagents || hasWorkflows) {
      if (sandbox) {
        throw notSupported(
          "multiagent sessions in an environment with packages: camelRun's delegated threads boot without the environment's packages yet",
        );
      }
      if (hasSubagents) {
        const planned = sessionRoster(camelKey, snapshot, rostered);
        roster = planned.entries;
        await provisionRosterEntries(planned.entries);
        config.builtins = [...new Set([...(config.builtins ?? []), "delegate" as const])];
        config.builtinTools = [...new Set([...(config.builtinTools ?? []), ...DELEGATE_BUILTIN_TOOLS])];
        config.delegateRoster = planned.roster;
        // CMA session threads share the session branch so `/mnt/session/outputs/` publishing sees child writes.
        config.delegate = { ...(config.delegate ?? {}), defaultBranch: "shared" };
        config.instructions = [config.instructions, rosterNote(planned.entries)].filter(Boolean).join("\n\n");
      }
      if (hasWorkflows) {
        const plannedWf = sessionWorkflowRoster(camelKey, snapshot, rostered);
        workflowRoster = plannedWf.entries;
        await provisionRosterEntries(plannedWf.entries);
        config.builtins = [...new Set([...(config.builtins ?? []), "workflows" as const])];
        config.builtinTools = [...new Set([...(config.builtinTools ?? []), ...WORKFLOW_BUILTIN_TOOLS])];
        config.workflowRoster = plannedWf.roster;
        config.instructions = [config.instructions, workflowRosterNote(plannedWf.entries)].filter(Boolean).join("\n\n");
      }
      snapshot.multiagent = sessionMultiagent(snapshot.multiagent as Json, roster ?? [], workflowRoster ?? []);
    }
    let vaults: SessionVaults | undefined;
    let egressSecrets: EgressSecretBinding[] | undefined;
    if (vaultIds.length > 0) {
      const applied = await withVaultCredentials(cma, vaultIds, config.mcpServers ?? []);
      config.mcpServers = applied.servers;
      // `environment_variable` credentials: placeholders in the sandbox, substituted by the egress gateway.
      const envApplied = await withVaultEnv(cma, vaultIds);
      if (envApplied.egressSecrets.length) egressSecrets = envApplied.egressSecrets;
      vaults = { ids: vaultIds, bound: { ...applied.bound, ...rosterBound }, ...(egressSecrets ? { env: envApplied.env } : {}) };
      timing.mark("vaults");
    }
    const now = new Date().toISOString();
    // GitHub repositories: one sandbox variable each, whose placeholder the egress gateway replaces with the
    // resource's sealed token on requests to github.com (github.ts).
    const repoResources: SessionResource[] = [];
    if (githubInputs.length > 0) {
      const bindings: EgressSecretBinding[] = [];
      const unreachable = github.githubUnreachable(network);
      // The first repository with a token also fills GH_TOKEN and GITHUB_TOKEN (gh, curl), unless a vault credential has the name.
      const ghEnvIndex = githubInputs.findIndex((g) => g.token !== null);
      // A vault credential named GH_TOKEN keeps that variable: the note then does not claim gh uses the repository's.
      const vaultGhToken = (egressSecrets ?? []).some((b) => b.name === "GH_TOKEN");
      for (const [i, g] of githubInputs.entries()) {
        const rid = newId("sesrsc");
        const binding = github.githubBinding(rid, i === ghEnvIndex);
        bindings.push(binding);
        repoResources.push({
          resource: github.githubResourceObject(rid, g, now),
          repoPath: github.githubRepoPath(g.mountPath),
          github: { url: g.url, mountPath: g.mountPath, checkout: g.checkout, envName: binding.name, hasToken: g.token !== null, ...(i === ghEnvIndex && !vaultGhToken ? { ghEnv: true } : {}), ...(unreachable ? { unreachable } : {}) },
        });
      }
      egressSecrets = [...(egressSecrets ?? []), ...bindings];
      if (egressSecrets.length > MAX_EGRESS_SECRETS) {
        throw invalid(`A session holds at most ${MAX_EGRESS_SECRETS} sandbox credentials: its vaults' environment_variable credentials and one per github_repository resource (these are ${egressSecrets.length})`);
      }
      // Sealed before the session exists; removed with it if it is not created.
      for (const [i, g] of githubInputs.entries()) {
        await github.storeGitHubToken(cma.env, cma.tenant, cma.auth.tenantId, id, repoResources[i]!.resource.id as string, g.token);
      }
      timing.mark("github");
    }
    const doc: SessionDoc = {
      session: {
        id,
        agent: snapshot,
        archived_at: null,
        async_tools: asyncTools,
        budget: body.budget ?? null,
        created_at: now,
        environment_id: env.id,
        metadata: normalizeMetadata(body.metadata),
        title: (body.title as string | null | undefined) ?? null,
        updated_at: now,
        vault_ids: vaultIds,
      },
      camelKey,
      camelAgentId: "",
      logged: [],
      ids: 2,
      resources: [...mounts.map((m) => ({ resource: m.resource, repoPath: m.prefix })), ...repoResources],
      policy: SESSION_POLICY,
      ...(roster ? { roster } : {}),
      ...(workflowRoster ? { workflowRoster } : {}),
      ...(vaults ? { vaults } : {}),
    };
    if (mounts.length > 0 || repoResources.length > 0) config.instructions = sessionInstructions(doc, null, workspace?.memoryDir === true);
    // `PUT /v2/agents/:key` without its HTTP pass: the same validation and authorization, with the session document
    // written in the transaction that indexes the agent, then the agent's own object configured.
    const camelAgentId = spare ?? freshAgentId;
    let created: { id: string };
    try {
      created = (await cma.direct.upsertKeyedAgent(
        cma.env,
        cma.exec,
        { kind: "tenant", tenantId: cma.auth.tenantId, tokenHash: cma.tokenHash },
        camelKey,
        config as AgentUpsertInput,
        {
          candidateAgentId: camelAgentId,
          compatPut: { namespace: NS_SESSION, id, parent: (snapshot.id as string) ?? null, doc, agentIdField: "camelAgentId" },
          mark: (step) => timing.mark(step),
          ...(egressSecrets ? { egressSecrets } : {}),
        },
      )).body;
    } catch (err) {
      // The agent's object refused its config after the document was written: the session does not exist.
      await cma.tenant.compatDelete(NS_SESSION, id).catch(() => false);
      if (repoResources.length > 0) await cma.tenant.compatDeleteByParent(github.NS_GITHUB_TOKEN, id).catch(() => 0);
      await deleteRosterDefinitions(cma, roster);
      await deleteRosterDefinitions(cma, workflowRoster);
      throw err;
    }
    doc.camelAgentId = created.id;
    if (mounts.length > 0) {
      await mountMemoryStores(cma, doc, mounts, network, workspace);
      timing.mark("memory");
    }
    for (const r of resourceInputs) await addFileResource(cma, doc, r);
    if (resourceInputs.length > 0) timing.mark("resources");
    // The clones start now, in the background (the sandbox starts as the session is created); the first turn waits
    // for them and logs any failure (prepareRepositories).
    const cloneable = repoResources.filter((r) => !r.github!.unreachable);
    if (cloneable.length > 0) {
      const steps = cloneable.map((r) => github.cloneStep(r.resource.id as string, r.github!));
      cma.exec.waitUntil(getAgentStub(cma.env, doc.camelAgentId).runWorkspaceSetup(steps).catch(() => null));
    }
    const hasInitialEvents = Array.isArray(body.initial_events) && body.initial_events.length > 0;
    if (hasInitialEvents) {
      await sendEvents(cma, doc, body.initial_events as Json[]);
      timing.mark("events");
    }
    // The agent was created by this request; without initial events it has no runs and no inputs to read back.
    const state: SessionState = hasInitialEvents ? await readSessionState(cma, doc) : { runs: [], pending: [], activeRunId: null };
    if (hasInitialEvents) timing.mark("state");
    return c.json(await renderSessionFull(cma, doc, state), 200, timing.headers());
  }));
  app.get("/v1/sessions", route(READ, async (c, cma) => {
    const limit = limitParam(c, 20, 100);
    const includeArchived = boolParam(c, "include_archived");
    const agentId = c.req.query("agent_id");
    const order = c.req.query("order") === "asc" ? "asc" : "desc";
    const created = createdAtParam(c, ["gt", "gte", "lt", "lte"]);
    // `agent_version` applies only with `agent_id`, as at Anthropic.
    const rawVersion = agentId ? c.req.query("agent_version") : undefined;
    const agentVersion = rawVersion === undefined ? undefined : Number(rawVersion);
    if (agentVersion !== undefined && (!Number.isInteger(agentVersion) || agentVersion < 1)) throw invalid("agent_version must be a positive integer");
    const memoryStoreId = c.req.query("memory_store_id");
    const deploymentId = c.req.query("deployment_id");
    const keep = (d: SessionDoc) =>
      (includeArchived || !d.session.archived_at) &&
      (!deploymentId || d.session.deployment_id === deploymentId) &&
      created(d.session.created_at) &&
      (agentVersion === undefined || (d.session.agent as Json | undefined)?.version === agentVersion) &&
      (!memoryStoreId || (d.resources ?? []).some((r) => r.resource.type === "memory_store" && r.resource.memory_store_id === memoryStoreId));
    // The filters above are applied after the page read, so keep reading until the page is full.
    const docs: SessionDoc[] = [];
    let after = pageParam(c);
    let more = false;
    for (let i = 0; i < 20 && docs.length < limit; i++) {
      const page = await cma.tenant.compatList(NS_SESSION, { limit: limit - docs.length, after, order, ...(agentId ? { parent: agentId } : {}) });
      for (const d of page.docs as SessionDoc[]) if (keep(d)) docs.push(d);
      after = page.next ?? undefined;
      more = Boolean(page.next);
      if (!page.next) break;
    }
    const sessions = await Promise.all(docs.map(async (d) => renderSessionFull(cma, d, await readSessionState(cma, d))));
    const url = new URL(c.req.url);
    const statuses = [...url.searchParams.getAll("statuses"), ...url.searchParams.getAll("statuses[]")].flatMap((s) => s.split(","));
    const data = statuses.length > 0 ? sessions.filter((s) => statuses.includes(s.status as string)) : sessions;
    return c.json({ data, next_page: more ? (after ?? null) : null, prev_page: null });
  }));
  app.get("/v1/sessions/:id", fastRoute(async (c, cma) => {
    const timing = new ServerTiming();
    const { doc } = await authorizeSession(c, cma, READ);
    timing.mark("authorize");
    const state = await readSessionState(cma, doc);
    timing.mark("state");
    return c.json(await renderSessionFull(cma, doc, state), 200, timing.headers());
  }));
  app.post("/v1/sessions/:id", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const body = await readJson(c);
    rejectUnknownFields(body, SESSION_UPDATE_FIELDS);
    const fieldsOf = (s: Json): SessionUpdateFields => structuredClone({
      title: s.title ?? null, metadata: s.metadata ?? {}, budget: s.budget ?? null, agent: s.agent, async_tools: s.async_tools ?? { type: "disabled" },
    });
    const before = fieldsOf(doc.session);
    // Create-only at Anthropic too (the SDK: "Not yet supported; requests setting this field are rejected").
    if (Array.isArray(body.vault_ids) && body.vault_ids.length > 0) throw notSupported("vault_ids on a session update (set them when the session is created)");
    // The whole patch is validated before anything is written: the agent update changes the native agent, so a field
    // refused after it would leave the native agent changed under a 400 (#1447).
    if ((body.agent !== undefined || body.async_tools !== undefined) && doc.session.archived_at) throw invalid("Archived sessions cannot be updated");
    const mode = body.async_tools === undefined ? undefined : normalizeAsyncTools(body.async_tools);
    if (mode) doc.session.async_tools = mode;
    if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.length > 1000)) {
      throw invalid("title must be a string of at most 1000 characters");
    }
    const metadata = body.metadata !== undefined ? normalizeMetadata(body.metadata, doc.session.metadata as Record<string, string>) : undefined;
    if (body.budget !== undefined) {
      if (body.budget !== null && !doc.session.budget) throw invalid("A budget cannot be added to a session created without one");
      budgetToUsd(body.budget); // validates; applied to each later run
    }
    if (body.agent !== undefined || (mode && mode.type !== (before.async_tools as Json).type)) {
      doc.session.agent = await updateSessionAgent(cma, doc, body.agent);
    }
    if (body.title !== undefined) doc.session.title = body.title ?? null;
    if (metadata !== undefined) doc.session.metadata = metadata;
    if (body.budget !== undefined) {
      doc.session.budget = body.budget;
      const nextBudgetUsd = budgetToUsd(body.budget) ?? null;
      cma.exec.waitUntil(getAgentStub(cma.env, doc.camelAgentId).resumeIdleWorkflows(nextBudgetUsd).catch(() => ({ resumed: 0 })));
    }
    doc.session.updated_at = new Date().toISOString();
    // Managed Agents logs a `session.updated` event when the update changed at least one field.
    const updated = sessionUpdatedEvent(newId("sesn").replace(/^sesn_/, "sevt_g"), doc.session.updated_at as string, before, fieldsOf(doc.session));
    if (updated) {
      // The agent as a session read shows it: MCP URLs masked.
      if (updated.agent) updated.agent = redactAgentForRead(updated.agent);
      doc.logged.push(updated);
      doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
    }
    await saveSession(cma, doc);
    // Open streams on the session read it now rather than at their next idle poll. Best effort: a stream that misses
    // the notice (an agent object still on older code during a deploy) sends the event at that poll.
    if (updated) cma.exec.waitUntil(getAgentStub(cma.env, doc.camelAgentId).notifyCompatWatchers().catch(() => 0));
    if (updated) await hook(cma, "session.updated", doc.session.id as string);
    return c.json(await renderSessionFull(cma, doc, await readSessionState(cma, doc)));
  }));
  app.delete("/v1/sessions/:id", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    // As at Anthropic, a running session is interrupted first.
    if (isActive(await readSessionState(cma, doc))) throw invalid(runningRefusal("deleted"));
    // Anthropic deletes a session synchronously. camelRun's agent deletion finishes in a Workflow: wait briefly for
    // it; the session is gone either way (its agent refuses new runs), and a failed deletion is an error.
    const accepted = await v2<AgentDeletionStatus>(cma, "DELETE", `/v2/agents/${encodeURIComponent(doc.camelKey)}`).catch((err: unknown) => {
      if ((err as CompatError).status !== 404) throw err;
      return null;
    });
    if (accepted) {
      const done = await waitForAgentDeletion(accepted, (url) => v2<AgentDeletionStatus>(cma, "GET", url));
      if (done.status === "failed") {
        throw new CompatError(503, typeForStatus(503), `The session's teardown failed (${done.error?.message ?? "unknown"}); retry the delete.`);
      }
    }
    await deleteOutcomes(cma.tenant, doc.session.id as string);
    await cma.tenant.compatDeleteByParent(github.NS_GITHUB_TOKEN, doc.session.id as string);
    await cma.tenant.compatDelete(NS_SESSION, doc.session.id as string);
    await deleteRosterDefinitions(cma, doc.roster);
    await deleteRosterDefinitions(cma, doc.workflowRoster);
    await hook(cma, "session.deleted", doc.session.id as string);
    return c.json({ id: doc.session.id, type: "session_deleted" });
  }));
  app.post("/v1/sessions/:id/archive", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const state = await readSessionState(cma, doc);
    if (!doc.session.archived_at) {
      // As at Anthropic, a running session is interrupted first; archiving ends the session (`terminated`).
      if (isActive(state)) throw invalid(runningRefusal("archived"));
      doc.session.archived_at = new Date().toISOString();
      doc.session.updated_at = doc.session.archived_at;
      doc.logged.push({ id: newId("sesn").replace(/^sesn_/, "sevt_x"), processed_at: doc.session.archived_at as string, type: "session.status_terminated" });
      doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
      await saveSession(cma, doc);
      // An archived session runs no more: stop open workflow runs and delete GitHub tokens.
      await getAgentStub(cma.env, doc.camelAgentId).stopAllWorkflows().catch(() => 0);
      if ((doc.resources ?? []).some((r) => r.github)) await cma.tenant.compatDeleteByParent(github.NS_GITHUB_TOKEN, doc.session.id as string);
      cma.exec.waitUntil(getAgentStub(cma.env, doc.camelAgentId).notifyCompatWatchers().catch(() => 0));
      await hook(cma, "session.status_terminated", doc.session.id as string);
    }
    return c.json(await renderSessionFull(cma, doc, state));
  }));

  // Session events
  app.post("/v1/sessions/:id/events", fastRoute(async (c, cma) => {
    const timing = new ServerTiming();
    const body = await check(() => readJson(c, MAX_EVENTS_BODY_BYTES));
    // The first event's run is prepared in the key check's TenantDO call: the same authorizeAndPrepareRun calls the
    // internal /v2 routes made (scope, agent, slot, provider credentials), with no second authentication.
    const first = body.ok ? firstEventPrep(body.value.events) : undefined;
    const { doc, authorized } = await authorizeSession(c, cma, RUN, first?.prep);
    timing.mark("authorize");
    const prepared: PreparedEvent | undefined = first && authorized.run
      ? { kind: first.kind, run: authorized.run, ...(first.prep.preacquireRunId ? { preacquireRunId: first.prep.preacquireRunId } : {}) }
      : undefined;
    if (doc.session.archived_at || !body.ok) {
      await releasePreparedSlot(
        cma,
        authorized,
        prepared?.preacquireRunId,
        doc.session.archived_at ? "session_archived" : "invalid_events_body",
      );
      if (doc.session.archived_at) throw invalid("Archived sessions do not accept events");
    }
    // sendEvents frees the prepared slot if the first event never starts its run.
    const runIds: string[] = [];
    const data = await sendEvents(cma, doc, unwrap(body).events, runIds, prepared, timing);
    return c.json({ data }, 200, {
      ...timing.headers(),
      "x-camelrun-agent-id": doc.camelAgentId,
      ...(runIds.length > 0 ? { "x-camelrun-run-id": runIds.join(",") } : {}),
    });
  }));
  app.get("/v1/sessions/:id/events", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const events = filterEvents(c, await allSessionEvents(cma, doc));
    return c.json(offsetPage(events, pageParam(c), limitParam(c, 100, 1000)));
  }));
  app.get("/v1/sessions/:id/events/stream", fastRoute(async (c, cma) => {
    const timing = new ServerTiming();
    const previews = await check(() => deltaParams(c));
    const { doc } = await authorizeSession(c, cma, READ);
    timing.mark("authorize");
    return streamSession(c, cma, doc, { previews: unwrap(previews).messages, thinking: unwrap(previews).thinking }, timing);
  }));
  // Session resources: files (`addFileResource`); memory stores are attached when the session is created.
  app.post("/v1/sessions/:id/resources", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    if (doc.session.archived_at) throw invalid("Archived sessions do not accept resources");
    const input = parseResourceInput(await readJson(c));
    if ((doc.resources ?? []).length >= MAX_SESSION_RESOURCES) throw invalid(`At most ${MAX_SESSION_RESOURCES} resources per session`);
    return c.json(await addFileResource(cma, doc, input));
  }));
  app.get("/v1/sessions/:id/resources", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const all = (doc.resources ?? []).map((r) => r.resource);
    const limit = c.req.query("limit") === undefined ? all.length || 1 : limitParam(c, 1000, 1000);
    return c.json(offsetPage(all, pageParam(c), limit));
  }));
  app.get("/v1/sessions/:id/resources/:rid", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    return c.json(findResource(doc, c.req.param("rid")).resource);
  }));
  // Token rotation (`authorization_token`, github_repository only): re-sealed now; the gateway reads it on every
  // request, so the next git request uses it, in the same sandbox.
  app.post("/v1/sessions/:id/resources/:rid", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    rejectUnknownFields(body, new Set(["authorization_token"]));
    return c.json(await executeRotateSessionGitHubToken(cma, pid(c, "Session"), c.req.param("rid") ?? "", body.authorization_token));
  }));
  app.delete("/v1/sessions/:id/resources/:rid", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const found = findResource(doc, c.req.param("rid"));
    if (found.github) {
      // The token is deleted at once (a git request with its placeholder is refused from now on); the clone stays in
      // the workspace, and is not cloned again.
      await cma.tenant.compatDelete(github.NS_GITHUB_TOKEN, found.resource.id as string);
      doc.resources = (doc.resources ?? []).filter((r) => r !== found);
      doc.session.updated_at = new Date().toISOString();
      await saveSession(cma, doc);
      // The agent's note no longer names the repository (nor GH_TOKEN, if it was the ghEnv one).
      await refreshSessionInstructions(cma, doc);
      return c.json({ id: found.resource.id, type: "session_resource_deleted" });
    }
    const repo = await getAgentStub(cma.env, doc.camelAgentId).ensureAgentRepository();
    const cfs = new CamelFsClient(cma.env, cma.auth.tenantId);
    try {
      const out = await cfs.write(repo.lineage, {
        ref: repo.branch,
        holder: doc.camelAgentId,
        author: "anthropic-compat",
        message: `remove session resource ${found.resource.id as string}`,
        deletes: [found.repoPath],
      });
      await cma.tenant.updateRepoCommit(repo.repoId, out.commit).catch(() => {});
    } catch (err) {
      // The agent may have removed the file itself; anything else is an error.
      if ((err as { status?: number }).status !== 404) throw err;
    }
    doc.resources = (doc.resources ?? []).filter((r) => r !== found);
    doc.session.updated_at = new Date().toISOString();
    await saveSession(cma, doc);
    return c.json({ id: found.resource.id, type: "session_resource_deleted" });
  }));

  // Session threads: the primary thread, and in a multiagent session one child thread per agent the coordinator started.
  app.get("/v1/sessions/:id/threads", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const threads = [renderThread(doc, await readSessionState(cma, doc))];
    for (const row of await childRows(cma, doc)) threads.push(await renderChildThread(cma, doc, await childThread(cma, doc, row)));
    const url = new URL(c.req.url);
    const statuses = [...url.searchParams.getAll("statuses"), ...url.searchParams.getAll("statuses[]")].flatMap((s) => s.split(","));
    const data = statuses.length > 0 ? threads.filter((t) => statuses.includes(t.status as string)) : threads;
    return c.json(offsetPage(data, pageParam(c), limitParam(c, 20, 100)));
  }));
  app.get("/v1/sessions/:id/threads/:tid", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const child = await threadOf(cma, doc, c.req.param("tid"));
    return c.json(child ? await renderChildThread(cma, doc, child) : renderThread(doc, await readSessionState(cma, doc)));
  }));
  app.post("/v1/sessions/:id/threads/:tid/archive", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const child = await threadOf(cma, doc, c.req.param("tid"));
    if (!child) throw invalid("The primary thread cannot be archived; archive the session instead");
    if (!doc.archivedThreads?.[child.row.id]) {
      const pseudo: SessionDoc = { ...doc, camelAgentId: child.row.childAgentId, camelKey: child.row.childAgentKey, logged: [] };
      const childState = await readSessionState(cma, pseudo);
      if (isActive(childState)) {
        throw invalid("Running session threads cannot be archived; send a user.interrupt event for the thread first");
      }
      if (child.row.workflowRunId && doc.workflowRoster?.length) {
        const openWf = await getAgentStub(cma.env, doc.camelAgentId)
          .hasOpenWorkflows()
          .catch((err) => (isMissingRpcMethod(err, "hasOpenWorkflows") ? false : Promise.reject(err)));
        if (openWf) {
          throw new CompatError(
            400,
            "invalid_request_error",
            "Cannot archive a workflow thread while a workflow run is open",
            { error_code: "workflow_run_open" },
          );
        }
      }
      const now = new Date().toISOString();
      doc.archivedThreads = { ...(doc.archivedThreads ?? {}), [child.row.id]: now };
      doc.logged.push({
        id: newId("sesn").replace(/^sesn_/, "sevt_xt"),
        agent_name: String(child.agent.name),
        processed_at: now,
        session_thread_id: child.view.threadId,
        type: "session.thread_status_terminated",
      });
      doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
      await saveSession(cma, doc);
      await getAgentStub(cma.env, doc.camelAgentId).archiveChildAgent(child.row.id).catch((err) => {
        if (!isMissingRpcMethod(err, "archiveChildAgent")) throw err;
      });
      cma.exec.waitUntil(getAgentStub(cma.env, doc.camelAgentId).notifyCompatWatchers().catch(() => 0));
      cma.exec.waitUntil(getAgentStub(cma.env, child.row.childAgentId).notifyCompatWatchers().catch(() => 0));
      await emitCmaWebhooks(cma.env, cma.auth.tenantId, [
        { type: "session.thread_terminated", id: doc.session.id as string, extra: { session_thread_id: child.view.threadId } },
      ]);
    }
    return c.json(await renderChildThread(cma, doc, child));
  }));
  app.get("/v1/sessions/:id/threads/:tid/events", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const child = await threadOf(cma, doc, c.req.param("tid"));
    const events = filterEvents(c, child ? await childThreadEvents(cma, doc, child) : await allSessionEvents(cma, doc));
    return c.json(offsetPage(events, pageParam(c), limitParam(c, 100, 1000)));
  }));
  app.get("/v1/sessions/:id/threads/:tid/stream", fastRoute(async (c, cma) => {
    const timing = new ServerTiming();
    const previews = await check(() => deltaParams(c));
    const { doc } = await authorizeSession(c, cma, READ);
    timing.mark("authorize");
    const child = await threadOf(cma, doc, c.req.param("tid"));
    const opts = { previews: unwrap(previews).messages, thinking: unwrap(previews).thinking };
    if (!child) return streamSession(c, cma, doc, opts, timing);
    const pseudo: SessionDoc = { ...doc, camelAgentId: child.row.childAgentId, camelKey: child.row.childAgentKey, logged: [], ids: 2 };
    return streamSession(c, cma, pseudo, { ...opts, child }, timing);
  }));

  // camelRun extension: copy agents, environments and sessions from Anthropic into this tenant.
  app.post("/v1/_camelrun/import", route(IMPORT, async (c, cma) =>
    c.json(await executeAnthropicImport(cma, await readJson(c, MAX_IMPORT_BODY_BYTES))),
  ));

  registerVaultRoutes(app, { route, READ, WRITE, readJson: (c) => readJson(c), limitParam, pageParam, boolParam });
  registerCmaWebhookRoutes(app, { route, ADMIN: IMPORT, readJson: (c) => readJson(c) });
  // Memory stores (`memory.ts`): camelFS repos with Managed Agents' store, memory and version objects.
  app.use("/v1/memory_stores", memoryBetaGuard);
  app.use("/v1/memory_stores/*", memoryBetaGuard);
  const storeParam = (c: C) => c.req.param("id") ?? "";
  const intParam = (c: C, name: string): number | undefined => {
    const raw = c.req.query(name);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n)) throw invalid(`${name} must be an integer`);
    return n;
  };
  app.post("/v1/memory_stores", route(WRITE, async (c, cma) => {
    const store = await memory.createStore(memCtx(cma), await readJson(c));
    await hook(cma, "memory_store.created", store.id as string);
    return c.json(store);
  }));
  app.get("/v1/memory_stores", route(READ, async (c, cma) => c.json(await memory.listStores(memCtx(cma), {
    limit: limitParam(c, 20, 100),
    page: pageParam(c),
    includeArchived: boolParam(c, "include_archived"),
    createdGte: c.req.query("created_at[gte]"),
    createdLte: c.req.query("created_at[lte]"),
  }))));
  app.get("/v1/memory_stores/:id", route(READ, async (c, cma) => c.json(await memory.getStore(memCtx(cma), storeParam(c)))));
  app.post("/v1/memory_stores/:id", route(WRITE, async (c, cma) => c.json(await memory.updateStore(memCtx(cma), storeParam(c), await readJson(c)))));
  app.delete("/v1/memory_stores/:id", route(WRITE, async (c, cma) => {
    const id = storeParam(c);
    const out = await memory.deleteStore(memCtx(cma), id);
    await hook(cma, "memory_store.deleted", id);
    return c.json(out);
  }));
  app.post("/v1/memory_stores/:id/archive", route(WRITE, async (c, cma) => {
    const id = storeParam(c);
    const before = await memory.getStore(memCtx(cma), id);
    const store = await memory.archiveStore(memCtx(cma), id);
    if (!before.archived_at) await hook(cma, "memory_store.archived", id);
    return c.json(store);
  }));
  app.post("/v1/memory_stores/:id/memories", route(WRITE, async (c, cma) =>
    c.json(await memory.createMemory(memCtx(cma), storeParam(c), await readJson(c), memory.viewParam(c.req.query("view"), "basic"), apiActor(cma)))));
  app.get("/v1/memory_stores/:id/memories", route(READ, async (c, cma) => {
    const view = memory.viewParam(c.req.query("view"), "basic");
    return c.json(await memory.listMemories(memCtx(cma), storeParam(c), {
      limit: intParam(c, "limit"),
      page: pageParam(c),
      pathPrefix: c.req.query("path_prefix"),
      depth: c.req.query("depth"),
      view,
    }));
  }));
  app.get("/v1/memory_stores/:id/memories/:mid", route(READ, async (c, cma) =>
    c.json(await memory.getMemory(memCtx(cma), storeParam(c), c.req.param("mid") ?? "", memory.viewParam(c.req.query("view"), "full")))));
  const updateMemory = route(WRITE, async (c, cma) =>
    c.json(await memory.updateMemory(memCtx(cma), storeParam(c), c.req.param("mid") ?? "", await readJson(c), memory.viewParam(c.req.query("view"), "basic"), apiActor(cma))));
  // The SDK sends POST; the Managed Agents skill's endpoint table writes PATCH. Both update.
  app.post("/v1/memory_stores/:id/memories/:mid", updateMemory);
  app.patch("/v1/memory_stores/:id/memories/:mid", updateMemory);
  app.delete("/v1/memory_stores/:id/memories/:mid", route(WRITE, async (c, cma) =>
    c.json(await memory.deleteMemory(memCtx(cma), storeParam(c), c.req.param("mid") ?? "", c.req.query("expected_content_sha256"), apiActor(cma)))));
  app.get("/v1/memory_stores/:id/memory_versions", route(READ, async (c, cma) => {
    const view = memory.viewParam(c.req.query("view"), "basic");
    return c.json(await memory.listVersions(memCtx(cma), storeParam(c), {
      limit: intParam(c, "limit"),
      page: pageParam(c),
      view,
      memoryId: c.req.query("memory_id"),
      operation: c.req.query("operation"),
      sessionId: c.req.query("session_id"),
      apiKeyId: c.req.query("api_key_id"),
      serviceAccountId: c.req.query("service_account_id"),
      createdGte: c.req.query("created_at[gte]"),
      createdLte: c.req.query("created_at[lte]"),
    }));
  }));
  app.get("/v1/memory_stores/:id/memory_versions/:vid", route(READ, async (c, cma) =>
    c.json(await memory.getVersion(memCtx(cma), storeParam(c), c.req.param("vid") ?? "", memory.viewParam(c.req.query("view"), "full")))));
  app.post("/v1/memory_stores/:id/memory_versions/:vid/redact", route(WRITE, async (c, cma) =>
    c.json(await memory.redactVersion(memCtx(cma), storeParam(c), c.req.param("vid") ?? ""))));

  // Files API (`files.ts`)
  app.post("/v1/files", route(WRITE, async (c, cma) => {
    const declared = Number(c.req.header("content-length"));
    if (Number.isFinite(declared) && declared > MAX_FILE_BYTES + 64 * 1024) {
      throw new CompatError(413, "request_too_large", `File exceeds ${MAX_FILE_BYTES} bytes`);
    }
    let form: FormData;
    try {
      form = await c.req.raw.formData();
    } catch {
      throw invalid("Send the file as multipart/form-data with a 'file' field");
    }
    const part = form.get("file");
    if (!part || typeof part === "string") throw invalid("file: a file part is required");
    const blob = part as File;
    if (blob.size > MAX_FILE_BYTES) throw new CompatError(413, "request_too_large", `File exceeds ${MAX_FILE_BYTES} bytes`);
    const filename = validateFilename(blob.name || "upload");
    const expiresInS = parseExpiresIn(form.get("expires_in_seconds"));
    const file = await putFile(cma.env, cma.tenant, cma.auth.tenantId, {
      bytes: new Uint8Array(await blob.arrayBuffer()),
      filename,
      mimeType: blob.type || "application/octet-stream",
      expiresInS,
    });
    return c.json(file);
  }));
  app.get("/v1/files", route(READ, async (c, cma) => {
    const url = new URL(c.req.url);
    if (url.searchParams.has("before_id") || url.searchParams.has("after_id")) {
      throw invalid("before_id and after_id are not supported; page with `page` and `next_page`");
    }
    const ids = [...url.searchParams.getAll("ids[]"), ...url.searchParams.getAll("ids")].flatMap((v) => v.split(",")).filter(Boolean);
    if (ids.length > 0) {
      if (ids.length > 100) throw invalid("ids: at most 100");
      if (url.searchParams.has("page") || url.searchParams.has("limit")) throw invalid("ids cannot be combined with page or limit");
      const data: Json[] = [];
      for (const id of ids) {
        const doc = /^file_[A-Za-z0-9_-]{1,128}$/.test(id) ? ((await cma.tenant.compatGet(NS_FILE, id)) as FileDoc | null) : null;
        if (doc) data.push(doc.file);
      }
      return c.json(filePage(data, null));
    }
    const scopeId = c.req.query("scope_id");
    if (scopeId && !pageParam(c)) {
      // A session's listing first publishes what its agent wrote to /mnt/session/outputs/ (`files.ts`). Later pages
      // read the same documents.
      const raw = /^sesn_[A-Za-z0-9_-]{1,128}$/.test(scopeId) ? await cma.tenant.compatGet(NS_SESSION, scopeId) : null;
      const doc = raw ? sessionDoc(raw, scopeId) : null;
      if (doc?.camelAgentId) {
        const repo = await getAgentStub(cma.env, doc.camelAgentId).ensureAgentRepository();
        await publishSessionOutputs(cma.env, cma.tenant, cma.auth.tenantId, scopeId, repo);
      }
    }
    const page = await cma.tenant.compatList(NS_FILE, {
      limit: limitParam(c, 20, 1000),
      after: pageParam(c),
      order: "desc",
      ...(scopeId ? { parent: scopeId } : {}),
    });
    return c.json(filePage(page.docs.map((d) => (d as FileDoc).file), page.next));
  }));
  app.get("/v1/files/:id", route(READ, async (c, cma) => c.json(await loadFile(cma.tenant, c.req.param("id") ?? ""))));
  app.get("/v1/files/:id/content", route(READ, async (c, cma) => {
    const file = await loadFile(cma.tenant, c.req.param("id") ?? "");
    const doc = (await cma.tenant.compatGet(NS_FILE, String(file.id))) as FileDoc | null;
    if (!doc?.output || file.downloadable !== true) {
      throw invalid(`File \`${String(file.id)}\` is not downloadable: only files the agent creates can be downloaded, as at Anthropic`);
    }
    const bytes = await readOutputBytes(cma.env, cma.auth.tenantId, doc);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": String(file.mime_type ?? "application/octet-stream"),
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": `attachment; filename="${String(file.filename).replace(/["\\]/g, "_")}"`,
      },
    });
  }));
  app.delete("/v1/files/:id", route(WRITE, async (c, cma) => {
    const id = c.req.param("id") ?? "";
    await deleteFile(cma.env, cma.tenant, cma.auth.tenantId, id);
    return c.json({ id, type: "file_deleted" });
  }));
  // Skills: writes take a full-access key, as /v2/skills does (each version is a camelRun tenant skill).
  mountSkillRoutes(app, { route, read: READ, write: "*", deps: skillDeps });
  // Scheduled deployments and their runs (`deployments.ts`).
  registerDeploymentRoutes(app, {
    route, READ, WRITE, readJson: (c) => readJson(c), limitParam, pageParam, boolParam, createdAtParam,
    checkResources: async (cma, raw) => {
      const parsed = raw.map((r) => parseCreateResource(r));
      for (const r of parsed) if ("fileId" in r) await readFileMeta(cma as Cma, r.fileId);
      await memory.prepareMemoryMounts(memCtx(cma as Cma), parsed.filter((r): r is memory.MemoryAttachInput => "storeId" in r));
    },
  });
  // Dreams (`dreams.ts`): thin Managed Agents view over core dream jobs.
  registerCmaDreamRoutes(app, {
    route, READ, WRITE, readJson: (c) => readJson(c), limitParam, pageParam, boolParam,
    mapModel: async (cma, modelId) => {
      assertManagedModelNotRetired(modelId);
      return camelModelFor(modelId, await modelRoute(cma as Cma));
    },
    resolveSessionAgentId: async (cma, sessionId) => {
      if (!/^sesn_[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
      const raw = await (cma as Cma).tenant.compatGet(NS_SESSION, sessionId);
      return raw ? sessionDoc(raw, sessionId).camelAgentId : null;
    },
  });
  // Identity (`identity.ts`): the models list is the request Anthropic's Terraform provider reads the organization and
  // workspace headers from, and `organizations/me` the organization itself.
  app.get("/v1/models", route(READ, async (c) => c.json(listModels({
    limit: c.req.query("limit"), after_id: c.req.query("after_id"), before_id: c.req.query("before_id"),
  }))));
  app.get("/v1/models/:id", route(READ, async (c) => c.json(getModel(c.req.param("id") ?? ""))));
  app.get("/v1/organizations/me", route(READ, async (c, cma) => {
    const me = await cma.tenant.getMe();
    return c.json({ id: await organizationIdFor(cma.auth.tenantId), name: me.name, type: "organization" });
  }));
  // The rest of the Admin API, and tunnels, have no camelRun counterpart: refused by name, never a 404 a client could
  // read as "deleted" (Terraform drops a resource from state on one).
  app.all("/v1/organizations/*", route(READ, async (c) => {
    throw notSupported(
      `the Admin API (${c.req.method} ${c.req.path.replace(/^\/anthropic/, "").slice(0, 120)}). A camelRun account is one ` +
        "organization with one workspace; manage its API keys in the camelRun console or with /v2/tokens",
    );
  }));
  const tunnels = route(READ, async () => {
    throw notSupported("tunnels (/v1/tunnels): camelRun sandboxes reach private hosts through vault credentials and environment networking, not tunnels");
  });
  app.all("/v1/tunnels", tunnels);
  app.all("/v1/tunnels/*", tunnels);
  app.all("*", (c) => {
    noteCompatError(c.req.raw, ROUTE_NOT_FOUND_CODE);
    return errorResponse(404, "not_found_error", `Route not found: ${c.req.method} ${c.req.path.slice(0, 200)}`, requestIds.get(c.req.raw));
  });
  return app;
}

/** Registered Anthropic Managed Agents compat routes (used by mcp-parity tests). */
export function registeredAnthropicRoutes(): Array<{ method: string; path: string }> {
  const noop = (() => Promise.reject(new Error("unused"))) as unknown;
  const seen = new Set<string>();
  const out: Array<{ method: string; path: string }> = [];
  for (const r of createAnthropicCompatApp(noop as InternalFetch, { upsertKeyedAgent: noop } as DirectHandlers).routes) {
    if (r.handler === memoryBetaGuard) continue;
    const path = `/anthropic${r.path}`;
    const key = `${r.method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: r.method, path });
  }
  return out;
}
