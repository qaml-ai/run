// A session: a durable keyed v2 agent (`PUT /v2/agents/:key`). The same semantics as `camelrun_session` in
// terraform-provider-camelrun (internal/provider/resource_agent.go): a new key replaces it, an agent without a
// definition is exactly what its props say, create never adopts, and destroy waits for the asynchronous deletion.

import type { AgentConfig, AgentDeletion, AgentSummary, McpServerConfig, ToolDefinition } from "@camelai/run";
import { type Change, type Client, isNotFound, orNotFound } from "./api.ts";

/** The agent configuration, with the fields the API takes that the SDK's `AgentConfig` doesn't type yet. */
export interface SessionConfig
  extends Omit<AgentConfig, "tools" | "mcpServers" | "definition" | "repoId" | "branch"> {
  definition?: string;
  tools?: ToolDefinition[];
  mcpServers?: McpServerConfig[];
  network?: { allowedHosts: string[]; packageManagers?: boolean } | null;
  approvalRequired?: string[];
  thinkingLevel?: string;
  keyScope?: string | null;
  historyEnabled?: boolean;
}

export interface SessionInput extends SessionConfig {
  /** Unique in the account. Changing it replaces the session. */
  key: string;
  /** The repo the workspace lives in. Left out, camelRun provisions `<key>-repo` when it first needs one. */
  repoId?: string;
  branch?: string;
  /** On destroy, keep the repo camelRun provisioned for the session (default false). */
  keepRepoOnDestroy?: boolean;
}

export interface SessionState {
  id: string;
  key: string;
  repoId: string | null;
  branch: string | undefined;
  definition: string | null;
  /** The model it runs on now (`model` may be `camelrun/default`). */
  effectiveModel: string | undefined;
  /** `agt_tok_...`, returned by the upsert when the API key may receive it. Never returned by a read. */
  agentToken: string | undefined;
}

/**
 * What a field left out of a session without a definition is: the API's default, or null (cleared). Mirrors
 * `agentResets` in resource_agent.go, so removing a field from the props puts it back, the way Terraform does.
 * Fields not listed (thinkingLevel, compactThresholdTokens, toolIdentity, repoId, branch) keep their value.
 */
export const SESSION_RESETS: Readonly<Record<string, unknown>> = {
  definition: null,
  model: "camelrun/default",
  instructions: "",
  keyScope: null,
  language: null,
  builtins: [],
  approvalRequired: [],
  skills: [],
  tools: [],
  mcpServers: [],
  queue: { mode: "each", windowMs: 0 },
  spendLimitUsd: 10,
  idleTtlSeconds: 86400,
  dreaming: { enabled: false, idleSeconds: 3600 },
  historyEnabled: true,
  builtinTools: null,
  network: null,
  webTools: null,
  workspace: null,
  sandbox: null,
  delegateRoster: null,
  browser: null,
  search: null,
  compactOnIdle: null,
};

/** The upsert body. With a definition, a field left out takes the definition's value; without one, its reset. */
export function sessionBody(input: SessionInput): Record<string, unknown> {
  const { key: _key, keepRepoOnDestroy: _keep, repoId, branch, ...config } = input;
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) if (v !== undefined) body[k] = v;
  if (config.definition === undefined) {
    for (const [k, reset] of Object.entries(SESSION_RESETS)) if (!(k in body)) body[k] = reset;
  }
  if (repoId !== undefined) body.repoId = repoId;
  if (branch !== undefined) body.branch = branch;
  return body;
}

export function sessionChange(olds: SessionInput | undefined, news: SessionInput): Change {
  return olds !== undefined && olds.key !== news.key ? "replace" : "update";
}

function toState(summary: AgentSummary, prior: SessionState | undefined): SessionState {
  return {
    id: summary.id,
    key: summary.key,
    repoId: summary.repoId ?? null,
    branch: summary.branch,
    definition: summary.definition ?? null,
    // GET /v2/agents/:idOrKey has no effectiveModel; the upsert does.
    effectiveModel: summary.effectiveModel ?? (summary.model && summary.model !== "camelrun/default" ? summary.model : prior?.effectiveModel),
    agentToken: summary.agentToken ?? prior?.agentToken,
  };
}

async function getAgent(client: Client, idOrKey: string): Promise<AgentSummary | undefined> {
  const handle = await orNotFound(client.agents.get(idOrKey));
  return handle?.summary;
}

/**
 * Observe, ensure, sync. A session we hold no state for is created with `If-None-Match: *`, so an existing key is
 * `agent_exists` (adopt it with `alchemy deploy --adopt`), never silently taken over.
 */
export async function reconcileSession(client: Client, input: SessionInput, output: SessionState | undefined): Promise<SessionState> {
  const observed = output ? await getAgent(client, output.id) : undefined;
  const handle = await client.agents.upsert(input.key, sessionBody(input) as AgentConfig, {
    createOnly: output === undefined || observed === undefined,
  });
  return toState(handle.summary, output);
}

/**
 * The live session. With state, by its id; without (recovery or adoption), by key, and then it is not ours:
 * Alchemy refuses it unless the deploy runs with `--adopt` (Terraform's `import`).
 */
export async function readSession(
  client: Client,
  key: string,
  output: SessionState | undefined,
): Promise<{ state: SessionState; owned: boolean } | undefined> {
  const summary = await getAgent(client, output?.id ?? key);
  if (!summary) return undefined;
  return { state: toState(summary, output), owned: output !== undefined };
}

export interface WaitOptions {
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** 15 minutes, like the Terraform provider's agentDeletionTimeout. */
export const SESSION_DELETION_TIMEOUT_MS = 15 * 60_000;

/**
 * `DELETE /v2/agents/:id`, then polls `GET /v2/agents/:id/deletion` until it is `deleted`: runs are cancelled, usage
 * settled, VMs stopped and storage wiped before destroy returns.
 */
export async function deleteSession(client: Client, state: SessionState, keepRepo: boolean, opts: WaitOptions = {}): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? SESSION_DELETION_TIMEOUT_MS;
  let deletion: AgentDeletion;
  try {
    deletion = await client.agents.delete(state.id, { keepRepo });
  } catch (err) {
    if (isNotFound(err)) return;
    throw err;
  }
  const deadline = now() + timeoutMs;
  let wait = 500;
  while (deletion.status !== "deleted") {
    if (deletion.status === "failed") {
      throw new Error(`camelRun reports the deletion of session ${state.key} failed: ${deletion.error?.message ?? "no reason given"} (destroy again to retry it)`);
    }
    if (now() >= deadline) {
      throw new Error(
        `The deletion of session ${state.key} did not finish within ${Math.round(timeoutMs / 60_000)} minutes ` +
          `(last status ${deletion.status}); it continues in camelRun: check GET /v2/agents/${state.id}/deletion`,
      );
    }
    await sleep(wait);
    if (wait < 5_000) wait *= 2;
    try {
      deletion = await client.agents.deletion(state.id);
    } catch (err) {
      if (isNotFound(err)) return;
      throw err;
    }
  }
}
