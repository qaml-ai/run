/**
 * Where `POST /v2/workflows` runs a workflow, and how its answers look. The engine runs `wf.agent`, `wf.bash`,
 * `wf.commit` and `wf.tool` on the agent hosting the workflow (its pi engine and VM), so a workflow needs a real,
 * configured agent; these are created on demand instead of asking the caller to manage one:
 *
 * - **`repo` given**: the repository's coding agent `coder-<owner>--<repo>` (lib/coding-task.ts), the same one Hosted
 *   MCP's `delegate_task` upserts. Its clone, the stored GitHub credential (`credential`, or the first of
 *   `github-<owner>-<repo>`, `github-<owner>`, `github` that exists; never a raw token), bash, branch isolation of
 *   `wf.run` children and policy inheritance all work as they do for coding tasks.
 * - **No `repo`**: the account's `workflow-host` agent, `builtins: []`: no bash, files or VM, so a workflow of `wf.run`
 *   / `wf.map` workers boots no sandbox. A workflow that needs bash names a `repo`, or runs on an agent of its own
 *   with `POST /v2/agents/:idOrKey/workflows`.
 *
 * A host agent is created on first use (that needs `agent:admin`) and never changed afterwards: not while another
 * workflow runs on it, and never an agent a person set up under the same key. A request that would need it changed is
 * `409 workflow_host_conflict`.
 */
import { getAgentStub } from "../agent/shared.ts";
import { assertMayUseStoredCredentials, firstStoredCredential } from "../credentials/github-use.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, extractApiError, type AgentEventRecord, type AgentUpsertInput, type AuthContext, type Env } from "../types.ts";
import type { WorkflowRecord } from "../workflows.ts";
import { compactRunEvents, EVENT_PAGE_SIZE, MAX_WAIT_SECONDS, type CompactEvent } from "../run-poll.ts";
import {
  CODER_PRESET,
  coderAgentInput,
  coderAgentKey,
  githubCredentialCandidates,
  parseRepoRef,
} from "./coding-task.ts";
import { githubCredentialHint, GITHUB_TOKEN_AS_KEY, looksLikeGitHubToken } from "./github-repos.ts";
import { CREDENTIAL_KEY_RE } from "./egress-secrets.ts";
import { hasScope } from "./scopes.ts";
import { hasInteractiveWait } from "./codemode-park-policy.ts";
import { workflowTaskId } from "./workflow-notify.ts";
import { resolveStarterPresetModel } from "../starter-credit.ts";
import { platformCreditReserve } from "../tenant/shared.ts";

/** The account's host agent for workflows without a repository. */
export const WORKFLOW_DEFAULT_HOST_KEY = "workflow-host";

type TenantStub = ReturnType<typeof getTenantStub>;

export interface WorkflowHostDeps {
  env: Env;
  tenantStub: TenantStub;
  publicOrigin: string;
  /** `PUT /v2/agents/:key` with the caller's credentials (the TenantDO checks the caller may create or change it). */
  upsertAgent: (key: string, input: AgentUpsertInput) => Promise<{ id: string }>;
}

/**
 * Whether the caller must name a budget: everyone but the account's own full-access key (and operators). A scoped key
 * (and, on the agent routes, an agent token) is often held by a local agent, whose mistakes should cost a bounded amount.
 */
export function workflowBudgetRequired(auth: AuthContext): boolean {
  if (auth.kind === "admin") return false;
  return !(auth.kind === "tenant" && (auth.scopes ?? []).includes("*"));
}

/** A caller's budget rules beyond the key's: Hosted MCP requires a budget of at most $50 from every caller. */
export interface WorkflowBudgetPolicy {
  requireBudget?: boolean;
  maxBudgetUsd?: number;
}

/**
 * `budgetUsd` as `POST /v2/workflows` takes it: a positive number, required unless {@link workflowBudgetRequired} says
 * not (or the caller's `policy` requires one), and at most `policy.maxBudgetUsd`.
 */
export function normalizeWorkflowEntryBudget(raw: unknown, auth: AuthContext, policy: WorkflowBudgetPolicy = {}): number | undefined {
  if (raw === undefined || raw === null) {
    if (policy.requireBudget || workflowBudgetRequired(auth)) {
      throw new ApiError(400, "budget_required",
        "`budgetUsd` is required (> 0) for scoped API keys: the most this workflow may spend, in USD. It pauses there and stops at 2x.");
    }
    return undefined;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new ApiError(400, "invalid_request", "`budgetUsd` must be a number greater than 0 (USD)");
  }
  if (policy.maxBudgetUsd !== undefined && raw > policy.maxBudgetUsd) {
    throw new ApiError(400, "invalid_request",
      `\`budgetUsd\` is at most ${policy.maxBudgetUsd} here`);
  }
  return raw;
}

export interface ResolvedWorkflowHost {
  agentKey: string;
  /** Empty on a dry run whose host does not exist yet. */
  agentId: string;
  /** True when this request created the host agent (or, on a dry run, would). */
  created: boolean;
  /** The host agent's key scope when resolved from an existing host. */
  keyScope?: string | null;
  /** The stored credential key the repository's host uses. */
  credential?: string;
}

/**
 * The managed default host's instructions; with `builtins: []` they mark an agent camelRun created as `workflow-host`
 * (an agent a person created under that key is never changed or used as a host).
 */
export const WORKFLOW_HOST_INSTRUCTIONS =
  "You host camelRun workflows started with POST /v2/workflows. Answer wf.agent steps as asked; you have no tools.";

async function hostState(env: Env, agentId: string) {
  return getAgentStub(env, agentId).getState().catch((err: unknown) => {
    if (extractApiError(err)?.code === "agent_not_initialized") return null;
    throw err;
  });
}

const sameModel = (state: { model?: string; followsDefault?: true }, model: string | undefined): boolean =>
  model === undefined || state.model === model || (model === "camelrun/default" && state.followsDefault === true);

/**
 * Creating a host agent needs `agent:admin`, or an OAuth grant (Hosted MCP authorizes a connected app's `agents` or
 * `mcp` grant for every agent tool, `upsert_agent` and `delegate_task` included).
 */
function assertMayCreateHost(auth: AuthContext, key: string): void {
  const oauthAgents = auth.kind === "oauth" && (auth.scopes ?? []).some((s) => s === "agents" || s === "mcp");
  if (!oauthAgents && !hasScope(auth, "agent:admin")) {
    throw new ApiError(403, "forbidden",
      `Starting the first workflow here creates the host agent ${key}, which needs the agent:admin scope. Start one workflow with a key that has it (later ones need only agent:run), or create ${key} yourself and use POST /v2/agents/${key}/workflows.`);
  }
}

const hostConflict = (key: string, why: string) =>
  new ApiError(409, "workflow_host_conflict",
    `Agent ${key} exists with ${why}; camelRun does not change an existing agent to host a workflow. Run the workflow on it with POST /v2/agents/${key}/workflows, change it yourself with PUT /v2/agents/${key}, or leave the option out.`);

/**
 * Resolves the agent a workflow runs on (see the module comment), and creates it when it does not exist. An existing
 * host is never reconfigured: not mid-workflow, and not an agent a person set up under the same key. A request that
 * needs it changed (another model or credential, or an agent not configured as camelRun's host) is
 * `409 workflow_host_conflict`. `dryRun` (validate) runs every check and creates nothing.
 */
export async function resolveWorkflowHost(
  deps: WorkflowHostDeps,
  auth: AuthContext,
  input: { repo?: string; credential?: string; model?: string },
  opts: { dryRun?: boolean } = {},
): Promise<ResolvedWorkflowHost> {
  if (input.credential !== undefined && !input.repo) {
    throw new ApiError(400, "invalid_request", "`credential` names the stored GitHub token of `repo`; give `repo` too");
  }
  if (!input.repo) {
    const key = WORKFLOW_DEFAULT_HOST_KEY;
    const existing = await deps.tenantStub.resolveAgent(key);
    const state = existing ? await hostState(deps.env, existing.id) : null;
    if (state) {
      const managed = state.instructions === WORKFLOW_HOST_INSTRUCTIONS && (state.builtins ?? []).length === 0;
      if (!managed) throw hostConflict(key, "its own configuration (not camelRun's workflow host)");
      if (!sameModel(state, input.model)) throw hostConflict(key, `model ${state.model}`);
      return { agentKey: key, agentId: existing!.id, created: false, keyScope: state.keyScope ?? null };
    }
    assertMayCreateHost(auth, key);
    if (opts.dryRun) return { agentKey: key, agentId: "", created: true };
    const agent = await deps.upsertAgent(key, {
      builtins: [],
      instructions: WORKFLOW_HOST_INSTRUCTIONS,
      ...(input.model !== undefined ? { model: input.model } : {}),
    } as AgentUpsertInput);
    return { agentKey: key, agentId: agent.id, created: true };
  }

  const repo = parseRepoRef(input.repo);
  if (input.credential !== undefined && (looksLikeGitHubToken(input.credential) || !CREDENTIAL_KEY_RE.test(input.credential))) {
    // Not echoed: a pasted secret that is not a GitHub token must not come back in the error either.
    throw new ApiError(400, "invalid_request", `\`credential\` must be the key of a stored credential (letters, digits, '_' and '-', at most 128). ${GITHUB_TOKEN_AS_KEY}`);
  }
  // Before any credential is looked up: a caller who may not use them learns nothing about which exist.
  await assertMayUseStoredCredentials(deps.tenantStub, auth);
  const key = await coderAgentKey(repo);
  const existing = await deps.tenantStub.resolveAgent(key);
  const state = existing ? await hostState(deps.env, existing.id) : null;
  if (state) {
    const repos = state.githubRepos ?? [];
    const managed = state.instructions === CODER_PRESET.instructions &&
      JSON.stringify([...(state.builtins ?? [])].sort()) === JSON.stringify([...CODER_PRESET.builtins].sort()) &&
      repos.length === 1 && repos[0]!.url === repo.url;
    if (!managed) throw hostConflict(key, "its own configuration (not the repository's coder agent)");
    const current = repos[0]!.credential;
    if (input.credential !== undefined && current !== input.credential) throw hostConflict(key, `credential ${current ?? "(none)"}`);
    if (!sameModel(state, input.model)) throw hostConflict(key, `model ${state.model}`);
    return { agentKey: key, agentId: existing!.id, created: false, keyScope: state.keyScope ?? null, ...(current ? { credential: current } : {}) };
  }
  const candidates = input.credential ? [input.credential] : githubCredentialCandidates(repo);
  const credential = await firstStoredCredential(deps.env, auth.tenantId, deps.tenantStub, candidates);
  if (!credential) {
    throw new ApiError(404, "github_credential_not_found",
      `No stored credential holds a GitHub token for ${repo.url} (looked for ${candidates.join(", ")}). ${githubCredentialHint(candidates[0]!, repo.url).replaceAll("{{BASE_URL}}", deps.publicOrigin)}. Then start the workflow again.`);
  }
  assertMayCreateHost(auth, key);
  if (opts.dryRun) return { agentKey: key, agentId: "", created: true, credential };
  const effectiveModel = await resolveStarterPresetModel({
    explicitModel: input.model,
    configuredFirstParty: Boolean(platformCreditReserve(deps.env, auth.tenantId)),
    getProfile: typeof deps.tenantStub.getProfile === "function" ? () => deps.tenantStub.getProfile() : undefined,
  });
  const want = coderAgentInput({ preset: CODER_PRESET, repo, credential, ...(effectiveModel ? { model: effectiveModel } : {}) });
  const agent = await deps.upsertAgent(key, want as unknown as AgentUpsertInput);
  return { agentKey: key, agentId: agent.id, created: true, credential };
}

export type WorkflowCompactEvent = CompactEvent & { model?: string };

/** One page of a workflow's events in run-poll's compact form (at most 50 events / 20 KB), and the next cursor. */
export function workflowEventsPage(
  page: { events: Array<{ seq: number; type: string; data: Record<string, unknown>; createdAt: number }> },
  cursor: number,
): { cursor: number; newEvents: WorkflowCompactEvent[]; moreEvents?: true } {
  const modelBySeq = new Map<number, string>();
  const events: AgentEventRecord[] = page.events.map((e) => {
    if (typeof e.data.model === "string" && e.data.model) modelBySeq.set(e.seq, e.data.model);
    const text = workflowEventText(e.type, e.data);
    return {
      seq: e.seq,
      runId: null,
      type: e.type,
      createdAt: e.createdAt,
      data: text !== undefined ? { ...e.data, text } : e.data,
    };
  });
  const out = compactRunEvents(events, cursor, { pageFull: page.events.length >= EVENT_PAGE_SIZE });
  const newEvents: WorkflowCompactEvent[] = out.newEvents.map((ev) => {
    const model = modelBySeq.get(ev.seq);
    return model ? { ...ev, model } : ev;
  });
  return { cursor: out.cursor, newEvents, ...(out.moreEvents ? { moreEvents: true as const } : {}) };
}

/** A short text for a workflow event (compactRunEvents shows `text`, errors and messages). */
function workflowEventText(type: string, data: Record<string, unknown>): string | undefined {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  switch (type) {
    case "workflow_phase_started":
    case "workflow_phase_ended":
      return str(data.name);
    case "workflow_child_started":
      return [str(data.agentName) ?? str(data.definition) ?? str(data.childAgentKey), str(data.model), data.attempt ? `attempt ${String(data.attempt)}` : undefined].filter(Boolean).join(" ") || undefined;
    case "workflow_child_ended":
    case "workflow_agent_ended":
      return `${str(data.childAgentKey) ?? str(data.agentKey) ?? (type === "workflow_agent_ended" ? "agent" : "child")}${str(data.model) ? ` (${str(data.model)})` : ""}: ${str(data.status) ?? "ended"}${typeof data.costUsd === "number" ? ` ($${data.costUsd.toFixed(4)})` : ""}`;
    case "workflow_agent_started":
      return [str(data.agentKey) ?? "agent", str(data.model)].filter(Boolean).join(" ");
    case "workflow_status_idle":
      return `paused at budget${typeof data.budgetUsd === "number" ? ` $${data.budgetUsd}` : ""}`;
    case "workflow_status_parked":
      return "waiting for input";
    case "workflow_status_ended":
      return str(data.status);
    default:
      return undefined;
  }
}

/** What `/v2/workflows` answers: the record, its handle and host, the event page, and where to poll while it runs. */
export function workflowEntryView(
  agentKey: string,
  record: WorkflowRecord,
  page: { cursor: number; newEvents?: WorkflowCompactEvent[]; moreEvents?: true } | undefined,
  waitedMs: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const taskId = workflowTaskId(agentKey, record.workflowId);
  return {
    taskId,
    agentKey,
    ...record,
    ...(page ?? {}),
    ...extra,
    ...(record.status === "running" || (record.status === "parked" && !hasInteractiveWait(record.waiting))
      ? {
          nextPollSeconds: waitedMs > 0 ? 0 : 5,
          hint: `Still running. GET /v2/workflows/${encodeURIComponent(taskId)}?cursor=<cursor>&waitSeconds=${MAX_WAIT_SECONDS} returns new events and waits up to ${MAX_WAIT_SECONDS} s.`,
        }
      : record.status === "idle"
        ? { hint: `Paused at its budget. POST /v2/agents/${encodeURIComponent(agentKey)}/workflows/${encodeURIComponent(record.workflowId)}/resume with a higher budgetUsd continues it.` }
        : record.status === "parked"
          ? {
              hint: `Waiting for input. POST /v2/agents/${encodeURIComponent(agentKey)}/inputs/<waitId> answers the pending wait and resumes it.`,
            }
          : {}),
  };
}
