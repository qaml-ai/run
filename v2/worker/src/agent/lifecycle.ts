// AgentDO init, model and spend-limit updates, fork seeding and state.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import { assertBrowserNetwork, candidateConfig } from "./experiments.ts";
import { hasUndo, readUndo, saveUndo } from "./config-undo.ts";
import type { ConfigOverrides } from "../lib/config-overrides.ts";
import { extractAgentFeatureKeys } from "../tenant/shared.ts";
import { computeConfigHash } from "../lib/config-hash.ts";
import type { Agent } from "./context.ts";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { assertModelNotRetired, getProviderLookupCandidates } from "../model-ids.ts";
import { resolveStoredLanguage } from "../lib/language.ts";
import type { ForkEntryMeta } from "../pi/agent-engine.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, normalizeCompactOnIdleConfig, type AgentConfig, type CompactOnIdleConfig, type RunRecord, type StartRunHints, type StartRunInput } from "../types.ts";
import { useCloudflareCamelfsBackend } from "../camelfs.ts";
import { assertRootUsersSupported, hasWorkspacePolicy, normalizeWorkspaceAccess } from "../lib/workspace-access.ts";
import { assertEnvironmentNetwork } from "../lib/sandbox-env.ts";
import { normalizeDelegateConfig, normalizeHistoryConfig, normalizeHistoryStoreBindings, normalizeMemoryStoreBindings } from "../lib/agent-policy.ts";
import { normalizeEgressSecrets } from "../lib/egress-secrets.ts";
import { rebindPlaceholders } from "../credentials/bindings.ts";
import { GITHUB_TOKENS_WRITTEN_KV, NS_GITHUB_TOKEN, planAgentGitHubRepos, storeGitHubToken, withGitHubRepoBindings, type AgentGitHubRepoUpsert } from "../lib/github-repos.ts";
import { sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { DeadlineError, withTimeout } from "../lib/reliable.ts";
import { restoreVerifySpec } from "../lib/redact.ts";
import { syncAgentMemoryStoreRefs } from "../memory-stores.ts";
import { noteConfigEdit } from "./followup.ts";
import { assertNotDeleting } from "./deletion.ts";
import { materializeRunRecord, reportedActiveRunId } from "./runs.ts";
import { INDEX_MODEL_SYNC_FALLBACK_MS, INDEX_MODEL_SYNC_FN, INDEX_MODEL_SYNC_JOB, recordAgentBusyEvent } from "./shared.ts";
import { configForRpc, sealStoredHeaders } from "./storage.ts";
import { readDefaultMemoryStoreId } from "./workspace.ts";

export type InitAgentIncoming = Partial<Omit<AgentConfig, "compactOnIdle" | "toolIdentity" | "browser" | "search" | "builtinTools" | "network" | "webTools" | "webProviders" | "workspace" | "sandbox" | "delegateRoster" | "delegate" | "workflowRoster" | "instanceType" | "vmIdleTimeoutS" | "vmPrewarm" | "parentAgentId" | "egressSecrets" | "credentials" | "githubRepos" | "history" | "memoryStores" | "historyStores" | "verify">> & {
  /** The runs' default verify step (normalized by the Worker, lib/run-verify.ts); `null` clears it. */
  verify?: AgentConfig["verify"] | null;
  /** `{ enabled: false }` opts out of the history tools; `{ enabled: true }` or `null` is the default (on). */
  history?: { enabled?: boolean } | null;
  /** Attached core memory stores; `null` or `[]` clears them. */
  memoryStores?: AgentConfig["memoryStores"] | null;
  /** Attached core history stores; `null` or `[]` clears them. */
  historyStores?: AgentConfig["historyStores"] | null;
  /** The agent's bound credentials (`lib/egress-secrets.ts`); `null` removes them. */
  egressSecrets?: AgentConfig["egressSecrets"] | null;
  /**
   * `egressSecrets` come from another agent (a delegating parent): each keeps this agent's own placeholder for the
   * same variable and credential, or gets a new one, so no two agents share a placeholder.
   */
  egressSecretsRebind?: boolean;
  /** The agent's own native credential attachments as written (`credentials/native.ts`); `null` clears them. */
  credentials?: AgentConfig["credentials"] | null;
  /** GitHub repositories, validated by the Worker (lib/github-repos.ts), tokens included; `null` detaches them all. */
  githubRepos?: AgentGitHubRepoUpsert[] | null;
  /** `null` returns to the bare image. */
  sandbox?: AgentConfig["sandbox"] | null;
  /** `null` returns to the deployment's default instance type. */
  instanceType?: AgentConfig["instanceType"] | null;
  /** `null` returns to the deployment's default idle window. */
  vmIdleTimeoutS?: AgentConfig["vmIdleTimeoutS"] | null;
  /** `null` returns to the default prewarm mode (`"auto"`). */
  vmPrewarm?: AgentConfig["vmPrewarm"] | null;
  /** Set by `delegate` / `spawn_agent` for child agents (`null` clears). */
  parentAgentId?: string | null;
  /** `null` clears the roster. */
  delegateRoster?: AgentConfig["delegateRoster"] | null;
  /** `null` clears delegate settings back to defaults. */
  delegate?: AgentConfig["delegate"] | null;
  /** `null` clears the workflow roster. */
  workflowRoster?: AgentConfig["workflowRoster"] | null;
  builtinTools?: string[] | null;
  network?: AgentConfig["network"] | null;
  /** `null` clears the per-tool web options. */
  webProviders?: AgentConfig["webProviders"] | null;
  webTools?: AgentConfig["webTools"] | null;
  browser?: AgentConfig["browser"] | null;
  search?: AgentConfig["search"] | null;
  /** `null` makes the workspace writable again. */
  workspace?: AgentConfig["workspace"] | null;
  id: string;
  tenantId: string;
  key: string;
  initialModel?: string;
  /** Older objects store the concrete model supplied alongside this flag. */
  followsDefault?: boolean;
  defaultModel?: string;
  compactOnIdle?: Partial<CompactOnIdleConfig> | null;
  toolIdentity?: AgentConfig["toolIdentity"] | null;
};

/** Bounds of the token seal under `blockConcurrencyWhile` (the platform resets an object blocked for 30 s). */
const SEAL_TIMEOUT_MS = 15_000;
const SEAL_ROLLBACK_TIMEOUT_MS = 3_000;


/**
 * The upsert's new or rotated GitHub tokens, sealed into the TenantDO (parent: the agent) once the whole config is
 * valid and before the config that binds them is written. The seal runs under `blockConcurrencyWhile`, so no other
 * request to this agent (another upsert's seal or write, a deletion) interleaves with it. Backstops: a config written
 * meanwhile is a retryable `409 agent_busy` (checked before any token is written), a deletion begun meanwhile is
 * refused before and after, and a failure part way deletes the new token rows it wrote. The block holds every other
 * request to the agent, so it is bounded: `SEAL_TIMEOUT_MS` for the seal, `SEAL_ROLLBACK_TIMEOUT_MS` for the rollback.
 */
async function sealGitHubRepoTokens(t: Agent, merged: AgentConfig, existing: AgentConfig | null, plan: ReturnType<typeof planAgentGitHubRepos>): Promise<void> {
  if (plan.tokens.length === 0) return;
  const changed = () => (t.readConfigOrNull()?.updatedAt ?? null) !== (existing?.updatedAt ?? null);
  // A callback that throws would reset the object: failures come back as a value and are thrown outside.
  const failure = await t.ctx.blockConcurrencyWhile(async (): Promise<unknown> => {
    const tenant = getTenantStub(t.env, merged.tenantId);
    const known = new Set((existing?.githubRepos ?? []).map((r) => r.id));
    const written: string[] = [];
    try {
      assertNotDeleting(t);
      if (changed()) {
        recordAgentBusyEvent(t, "agent_config", "api", merged);
        throw new ApiError(409, "agent_busy", "The agent's config changed while this request was prepared; retry the request");
      }
      t.ctx.storage.sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, '1')", GITHUB_TOKENS_WRITTEN_KV);
      await withTimeout(async (signal) => {
        for (const { id, token, credential, readOnly, repoUrl } of plan.tokens) {
          // Past the deadline nothing more is written: no write happens outside the block.
          if (signal.aborted) return;
          // Recorded before the write, so the rollback also covers a write in flight at the deadline.
          if (!known.has(id)) written.push(id);
          await storeGitHubToken(t.env, tenant, merged.tenantId, merged.id, id, token, credential, readOnly ? { readOnly: true, repoUrl } : undefined);
        }
      }, SEAL_TIMEOUT_MS, "seal GitHub tokens").catch((err: unknown) => {
        // At most the one write in flight lands late: a new id is unreferenced (no config binds it) and goes with the
        // agent (GITHUB_TOKENS_WRITTEN_KV).
        if (err instanceof DeadlineError) {
          recordAgentBusyEvent(t, "agent_config", "api", merged);
          throw new ApiError(409, "agent_busy", "Sealing the GitHub tokens took too long; retry the request");
        }
        throw err;
      });
      assertNotDeleting(t);
      if (changed()) {
        recordAgentBusyEvent(t, "agent_config", "api", merged);
        throw new ApiError(409, "agent_busy", "The agent's config changed while its GitHub tokens were sealed; retry the request");
      }
      return null;
    } catch (err) {
      // One budget for the whole rollback (in parallel), so the block stays well under the platform's 30 s.
      if (written.length > 0) {
        await withTimeout(Promise.allSettled(written.map((id) => tenant.compatDelete(NS_GITHUB_TOKEN, id))), SEAL_ROLLBACK_TIMEOUT_MS, "unseal GitHub tokens").catch(() => undefined);
      }
      return err ?? new Error("sealing GitHub tokens failed");
    }
  });
  if (failure) throw failure;
}

// ---- Native Durable Object RPC Methods ----

export type Revision = { configHash: string; updatedAt: number };
type Change = { id: string; base: Revision; patch: ConfigOverrides; undo?: boolean };

function checkRevision(cfg: AgentConfig, base: Revision) {
  if (cfg.updatedAt !== base.updatedAt || computeConfigHash(cfg) !== base.configHash) {
    throw new ApiError(409, "conflict", "Agent changed since review");
  }
}

export function reviewExperiment(t: Agent, tenantId: string, key: string, id?: string) {
  const cfg = t.requireConfig();
  if (tenantId !== cfg.tenantId || key !== cfg.key) throw new ApiError(404, "agent_not_found", "Experiment target not found");
  const canUndo = !!id && hasUndo(t.ctx.storage.sql, id);
  return { configHash: computeConfigHash(cfg), updatedAt: cfg.updatedAt, canUndo };
}

export async function confirmExperiment(t: Agent, tenantId: string, key: string, patch: ConfigOverrides, promote: boolean, id: string, base: Revision) {
  t.ensureSql();
  assertNotDeleting(t);
  const cfg = t.requireConfig();
  if (tenantId !== cfg.tenantId || key !== cfg.key) throw new ApiError(404, "agent_not_found", "Experiment target not found");
  if (promote) {
    const saved = await initAgent(t, { id: cfg.id, key, tenantId, ...patch }, undefined, { id, base, patch });
    return extractAgentFeatureKeys(saved.config);
  }
  checkRevision(cfg, base);
  candidateConfig(cfg, patch);
  // Only agents enrolled at least once need a TenantDO lookup on submission.
  t.ctx.storage.sql.exec("INSERT OR IGNORE INTO runtime_kv(k, v) VALUES ('experiments', '1')");
  t.hasExperiments = true;
}

export async function undoApply(t: Agent, tenantId: string, id: string) {
  t.ensureSql();
  const cfg = t.requireConfig();
  const patch = readUndo(t.ctx.storage.sql, id, cfg.updatedAt);
  const base = { updatedAt: cfg.updatedAt, configHash: computeConfigHash(cfg) };
  const { config } = await initAgent(t, { id: cfg.id, tenantId, key: cfg.key, ...patch }, undefined, { id, base, patch, undo: true });
  return { updatedAt: config.updatedAt, features: extractAgentFeatureKeys(config) };
}

export async function initAgent(
  t: Agent, incoming: InitAgentIncoming, initialRun?: { input: StartRunInput; hints?: StartRunHints },
  change?: Change, onConfigured?: (config: AgentConfig) => Promise<void>,
): Promise<{ config: AgentConfig; created: boolean; previousHistoryStores?: AgentConfig["historyStores"]; run?: RunRecord }> {
  assertNotDeleting(t);
  t.ensureSql();
  // Headers are sealed before the config is read, so nothing awaits between the read and the write below.
  await sealStoredHeaders(t);
  incoming = await sealConfigHeaders(t.env, incoming.tenantId, incoming);
  const existing = t.readConfigOrNull();
  // Reversible patches cannot contain githubRepos. No await from this comparison to writeConfig.
  if (change) {
    if (!existing || existing.id !== incoming.id || existing.tenantId !== incoming.tenantId || t.destroying || incoming.githubRepos !== undefined) {
      throw new ApiError(409, "conflict", "Agent changed since review");
    }
    checkRevision(existing, change.base);
  }
  // GitHub repos are planned now (no await); their tokens are sealed once the whole config is valid, below.
  const repoPlan = incoming.githubRepos !== undefined ? planAgentGitHubRepos(incoming.githubRepos, existing?.githubRepos, existing?.egressSecrets) : null;
  const requestedModel = incoming.model ?? (existing ? undefined : incoming.initialModel);
  // Every create and model change lands here (the API, Hosted MCP, channels, delegated children, the facades): a
  // model its provider retired is refused before anything is written, never replaced.
  if (requestedModel !== "camelrun/default") assertModelNotRetired(requestedModel, t.env);
  const now = Date.now();
  const resolvedCompactOnIdle =
    incoming.compactOnIdle !== undefined
      ? normalizeCompactOnIdleConfig(incoming.compactOnIdle)
      : existing?.compactOnIdle;
  const previousHistoryStores = existing?.historyStores?.length
    ? normalizeHistoryStoreBindings(existing.historyStores)
    : [];
  const merged: AgentConfig = {
    id: incoming.id,
    tenantId: incoming.tenantId,
    key: incoming.key,
    engine: "pi",
    model: incoming.followsDefault && requestedModel !== undefined
      ? "camelrun/default"
      : requestedModel ?? existing?.model ?? "camelrun/default",
    ...(incoming.thinkingLevel !== undefined
      ? { thinkingLevel: incoming.thinkingLevel }
      : existing?.thinkingLevel !== undefined
        ? { thinkingLevel: existing.thinkingLevel }
        : {}),
    keyScope:
      incoming.keyScope !== undefined
        ? (incoming.keyScope?.trim() || null)
        : (existing?.keyScope ?? null),
    instructions: incoming.instructions ?? existing?.instructions ?? "",
    language: resolveStoredLanguage(incoming.language, existing?.language),
    definition:
      incoming.definition !== undefined
        ? incoming.definition
        : (existing?.definition ?? null),
    handoffTools: incoming.handoffTools ?? existing?.handoffTools,
    tools: incoming.tools ?? existing?.tools ?? [],
    mcpServers: incoming.mcpServers ?? existing?.mcpServers ?? [],
    toolIdentity: incoming.toolIdentity !== undefined
      ? incoming.toolIdentity ?? undefined
      : existing?.toolIdentity,
    builtins: incoming.builtins ?? existing?.builtins ?? [],
    ...((incoming.approvalRequired ?? existing?.approvalRequired)?.length
      ? { approvalRequired: [...(incoming.approvalRequired ?? existing?.approvalRequired ?? [])] }
      : {}),
    ...((incoming.builtinTools !== undefined ? incoming.builtinTools : existing?.builtinTools)
      ? { builtinTools: [...(incoming.builtinTools !== undefined ? incoming.builtinTools : existing?.builtinTools)!] }
      : {}),
    ...((incoming.network !== undefined ? incoming.network : existing?.network)
      ? { network: (incoming.network !== undefined ? incoming.network : existing?.network)! }
      : {}),
    ...((incoming.runLimits !== undefined ? incoming.runLimits : existing?.runLimits)
      ? { runLimits: incoming.runLimits ?? existing?.runLimits } : {}),
    ...((incoming.webProviders !== undefined ? incoming.webProviders : existing?.webProviders)
      ? { webProviders: incoming.webProviders ?? existing?.webProviders } : {}),
    ...((incoming.webTools !== undefined ? incoming.webTools : existing?.webTools)
      ? { webTools: (incoming.webTools !== undefined ? incoming.webTools : existing?.webTools)! }
      : {}),
    skills: incoming.skills !== undefined ? incoming.skills : (existing?.skills ?? []),
    ...((() => {
      const stores =
        incoming.memoryStores !== undefined
          ? normalizeMemoryStoreBindings(incoming.memoryStores)
          : existing?.memoryStores;
      return stores && stores.length > 0 ? { memoryStores: stores } : {};
    })()),
    ...((() => {
      const histStores =
        incoming.historyStores !== undefined
          ? normalizeHistoryStoreBindings(incoming.historyStores)
          : previousHistoryStores;
      return histStores.length > 0 ? { historyStores: histStores } : {};
    })()),
    queue: {
      mode: incoming.queue?.mode ?? existing?.queue.mode ?? "each",
      windowMs: incoming.queue?.windowMs ?? existing?.queue.windowMs ?? 0,
    },
    repoId:
      incoming.repoId !== undefined ? incoming.repoId : (existing?.repoId ?? null),
    lineage:
      incoming.lineage !== undefined ? incoming.lineage : (existing?.lineage ?? null),
    branch: incoming.branch ?? existing?.branch ?? "refs/heads/main",
    ...((incoming.channel !== undefined ? incoming.channel : existing?.channel) ? { channel: (incoming.channel ?? existing?.channel)! } : {}),
    spendLimitUsd: incoming.spendLimitUsd ?? existing?.spendLimitUsd ?? 10,
    idleTtlSeconds: incoming.idleTtlSeconds ?? existing?.idleTtlSeconds ?? 86400,
    ...(incoming.compactThresholdTokens !== undefined
      ? typeof incoming.compactThresholdTokens === "number" &&
        Number.isFinite(incoming.compactThresholdTokens) &&
        incoming.compactThresholdTokens > 0
        ? { compactThresholdTokens: Math.floor(incoming.compactThresholdTokens) }
        : {}
      : existing?.compactThresholdTokens !== undefined
        ? { compactThresholdTokens: existing.compactThresholdTokens }
        : {}),
    ...(resolvedCompactOnIdle ? { compactOnIdle: resolvedCompactOnIdle } : {}),
    dreaming: (() => {
      const instructions =
        incoming.dreaming?.instructions !== undefined
          ? incoming.dreaming.instructions
          : existing?.dreaming.instructions;
      const budgetUsd =
        incoming.dreaming?.budgetUsd !== undefined
          ? incoming.dreaming.budgetUsd
          : existing?.dreaming.budgetUsd;
      return {
        enabled: incoming.dreaming?.enabled ?? existing?.dreaming.enabled ?? false,
        idleSeconds: incoming.dreaming?.idleSeconds ?? existing?.dreaming.idleSeconds ?? 3600,
        ...(typeof instructions === "string" && instructions.trim() ? { instructions } : {}),
        ...(typeof budgetUsd === "number" && Number.isFinite(budgetUsd) && budgetUsd > 0 ? { budgetUsd } : {}),
      };
    })(),
    // The history tools are on unless opted out: only `{ enabled: false }` is stored.
    ...((() => {
      const h = incoming.history !== undefined ? normalizeHistoryConfig(incoming.history) : existing?.history;
      return h && h.enabled === false ? { history: { enabled: false } } : {};
    })()),
    ...((incoming.browser !== undefined ? incoming.browser : existing?.browser)
      ? { browser: (incoming.browser !== undefined ? incoming.browser : existing?.browser)! }
      : {}),
    ...((incoming.search !== undefined ? incoming.search : existing?.search)
      ? { search: (incoming.search !== undefined ? incoming.search : existing?.search)! }
      : {}),
    ...(() => {
      const workspace = incoming.workspace !== undefined
        ? normalizeWorkspaceAccess(incoming.workspace)
        : existing?.workspace;
      if (incoming.workspace !== undefined) {
        assertRootUsersSupported(incoming.workspace, useCloudflareCamelfsBackend(t.env));
      }
      return hasWorkspacePolicy(workspace) ? { workspace } : {};
    })(),
    ...(() => {
      const verify = incoming.verify !== undefined
        ? restoreVerifySpec(incoming.verify, [existing?.verify])
        : existing?.verify;
      return verify ? { verify } : {};
    })(),
    ...(() => {
      // Normalized by the Worker (normalizeSandboxEnvironment); stored as given.
      const sandbox = incoming.sandbox !== undefined ? incoming.sandbox : existing?.sandbox;
      return sandbox ? { sandbox } : {};
    })(),
    ...(() => {
      const roster = incoming.delegateRoster !== undefined ? incoming.delegateRoster : existing?.delegateRoster;
      return roster ? { delegateRoster: roster } : {};
    })(),
    ...(() => {
      const delegate =
        incoming.delegate !== undefined ? normalizeDelegateConfig(incoming.delegate) : existing?.delegate;
      return delegate ? { delegate } : {};
    })(),
    ...(() => {
      const wfRoster = incoming.workflowRoster !== undefined ? incoming.workflowRoster : existing?.workflowRoster;
      return wfRoster ? { workflowRoster: wfRoster } : {};
    })(),
    ...(() => {
      // Normalized by the Worker (lib/vm-size.ts normalizeInstanceType: the default is null); stored as given. A
      // change applies at the agent's next command: a VM at the old size is synced and replaced, not resized.
      const instanceType = incoming.instanceType !== undefined ? incoming.instanceType : existing?.instanceType;
      return instanceType ? { instanceType } : {};
    })(),
    ...(() => {
      // Normalized by the Worker (lib/vm-idle.ts normalizeVmIdleTimeout: the default is null); stored as given. A change
      // applies to the agent's next VM boot or reuse; a running VM's window only grows.
      const vmIdleTimeoutS = incoming.vmIdleTimeoutS !== undefined ? incoming.vmIdleTimeoutS : existing?.vmIdleTimeoutS;
      return vmIdleTimeoutS ? { vmIdleTimeoutS } : {};
    })(),
    ...(() => {
      // Normalized by the Worker (lib/vm-prewarm.ts normalizeVmPrewarm: the default is null -> "auto"); stored as given.
      const vmPrewarm = incoming.vmPrewarm !== undefined ? incoming.vmPrewarm : existing?.vmPrewarm;
      return vmPrewarm ? { vmPrewarm } : {};
    })(),
    ...(() => {
      const parentAgentId = incoming.parentAgentId !== undefined ? incoming.parentAgentId : existing?.parentAgentId;
      return parentAgentId ? { parentAgentId } : {};
    })(),
    ...(() => {
      let secrets = incoming.egressSecrets !== undefined ? normalizeEgressSecrets(incoming.egressSecrets) : existing?.egressSecrets;
      if (secrets && incoming.egressSecrets !== undefined && incoming.egressSecretsRebind) secrets = rebindPlaceholders(secrets, existing?.egressSecrets);
      // The repos' bindings follow `githubRepos`, whatever the facades or native credentials set.
      const repoIds = (existing?.githubRepos ?? []).map((r) => r.id);
      if (repoPlan || repoIds.length) {
        const kept = repoPlan ? repoPlan.bindings : (existing?.egressSecrets ?? []).filter((b) => b.kind === "github" && repoIds.includes(b.credentialId));
        // A github binding the agent does not own (inherited from a delegating parent) gives up `ghEnv` to the agent's
        // own repos: one ghEnv binding per agent, and an inherited one must not refuse every later upsert.
        const ownGh = kept.some((b) => b.ghEnv);
        const others = ownGh ? secrets?.map((b) => (b.kind === "github" && b.ghEnv && !repoIds.includes(b.credentialId) ? (({ ghEnv: _gh, ...plain }) => plain)(b) : b)) : secrets;
        // Validated as merged: at most MAX_EGRESS_SECRETS, unique names and placeholders.
        secrets = normalizeEgressSecrets(withGitHubRepoBindings(others, repoIds, kept)) ?? undefined;
      }
      return secrets?.length ? { egressSecrets: secrets } : {};
    })(),
    ...(() => {
      const credentials = incoming.credentials !== undefined ? incoming.credentials : existing?.credentials;
      return credentials?.length ? { credentials } : {};
    })(),
    ...(() => {
      const repos = repoPlan ? repoPlan.repos : existing?.githubRepos;
      return repos?.length ? { githubRepos: repos } : {};
    })(),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  // Ordinary upserts interpret undefined as "keep". Undo can explicitly restore an absent field.
  if (change?.undo) {
    for (const [name, value] of Object.entries(change.patch)) {
      if (value === undefined) delete merged[name as keyof ConfigOverrides];
    }
  }
  // An environment that installs packages under a limited network needs the package-manager hosts (as Claude
  // Managed Agents requires allow_package_managers): the build runs under the agent's network policy.
  assertEnvironmentNetwork(merged.sandbox, merged.network);
  assertBrowserNetwork(merged);
  // A credential's git helper is set for the whole shell (GIT_CONFIG_*, lib/egress-secrets.ts gitHelperShellEnv), which
  // git ranks above a clone's own `.git/config`: on github.com it would answer every fetch and push in place of the
  // repos' tokens. Refused rather than one silently winning (the clone itself resets it: lib/github-repos.ts).
  const gitOnGitHub = merged.githubRepos?.length ? merged.egressSecrets?.find((b) => b.git?.hosts.includes("github.com")) : undefined;
  if (gitOnGitHub) {
    throw new ApiError(400, "credential_git_hosts", `Credential variable '${gitOnGitHub.name}' has a git helper for github.com, which would override the githubRepos tokens: attach the repos with their own tokens, or drop github.com from the credential's git hosts (or detach githubRepos)`);
  }
  if (repoPlan) {
    await sealGitHubRepoTokens(t, merged, existing, repoPlan);
    // A deletion of the still unconfigured agent between the seal and this write deleted its tokens (and the flag):
    // refused, never a config that binds deleted tokens. Nothing awaits from here to the write.
    if (repoPlan.tokens.length > 0 && t.ctx.storage.sql.exec("SELECT 1 FROM runtime_kv WHERE k = ?1 LIMIT 1", GITHUB_TOKENS_WRITTEN_KV).toArray().length === 0) {
      recordAgentBusyEvent(t, "agent_config", initialRun?.hints?.origin, merged);
      throw new ApiError(409, "agent_busy", "The agent was being deleted while its GitHub tokens were sealed; retry the request");
    }
  }
  const needsIndexSync = Boolean(existing && (incoming.model !== undefined || incoming.keyScope !== undefined));
  let written: AgentConfig;
  if (needsIndexSync || change) {
    // Commit config and the durable retry job together so an eviction or transient TenantDO failure cannot leave
    // TenantDO.agents_index permanently stale behind AgentDO.config.
    try {
      written = t.ctx.storage.transactionSync(() => {
        t.writeConfig(merged);
        const saved = t.requireConfig();
        if (change && !change.undo) saveUndo(t.ctx.storage.sql, change.id, saved.updatedAt, existing!, change.patch);
        if (needsIndexSync) t.alarmJobs.pushSync({
          id: INDEX_MODEL_SYNC_JOB,
          fn: INDEX_MODEL_SYNC_FN,
          time: Date.now() + INDEX_MODEL_SYNC_FALLBACK_MS,
          payload: { revision: saved.updatedAt },
          retry: "retry",
        });
        return saved;
      });
    } catch (error) {
      t.cachedConfig = existing;
      t.alarmJobs.forget();
      throw error;
    }
  } else {
    t.writeConfig(merged);
    written = t.requireConfig();
  }
  if (existing) {
    if (
      (written.lineage ?? null) !== (existing.lineage ?? null) ||
      (written.repoId ?? null) !== (existing.repoId ?? null)
    ) {
      // The agent points at a different repository or lineage: drop cached VM sessions from the old lineage, and
      // the setup steps done there (its `githubRepos` are cloned into the new workspace at the next run).
      t.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k IN ('workspace_setup_done', 'github_reused')`);
      if (written.lineage) {
        t.ctx.storage.sql.exec(`DELETE FROM vm_session WHERE lineage != ?1`, written.lineage);
      } else {
        t.ctx.storage.sql.exec(`DELETE FROM vm_session`);
      }
    }
    noteConfigEdit(t, existing, written);
  }
  if (needsIndexSync) await t.alarmJobs.rearm();
  // Detached repos' tokens go once the config no longer binds them (one that fails here goes with the agent).
  if (repoPlan?.removed.length) {
    const tenant = getTenantStub(t.env, written.tenantId);
    for (const id of repoPlan.removed) {
      await tenant.compatDelete(NS_GITHUB_TOKEN, id).catch((err: unknown) => {
        console.warn("github token delete failed", written.id, err instanceof Error ? err.message : String(err));
      });
    }
  }
  // Keep tenant-side attachment refs in sync so agent deletion never deletes a default memory store shared by another agent.
  const prevStoreIds = (existing?.memoryStores ?? []).map((b) => b.storeId);
  const nextStoreIds = (written.memoryStores ?? []).map((b) => b.storeId);
  if (prevStoreIds.length !== nextStoreIds.length || prevStoreIds.some((id, idx) => id !== nextStoreIds[idx])) {
    await syncAgentMemoryStoreRefs(
      { env: t.env, tenantId: written.tenantId, tenant: getTenantStub(t.env, written.tenantId) },
      written.id,
      prevStoreIds,
      nextStoreIds,
    );
  }
  // A changed read-only policy is recorded in the agent's lineage now, not only before its next write.
  if (incoming.workspace !== undefined && written.repoId) await t.ensureAgentRepository();
  if (!existing && t.env.ANALYTICS) {
    const resolved = t.ensurePiEngine().resolveDefaultConfig(written, initialRun?.hints?.defaultModel ?? incoming.defaultModel);
    t.ctx.waitUntil(resolved.then(({ model }) => recordCamelRunAnalytics(t.env, {
      event: "agent_created",
      configHash: computeConfigHash(written),
      tenantId: written.tenantId,
      agentId: written.id,
      model,
      definitionSlug: written.definition ?? "",
    })).catch(() => {}));
  }
  if (onConfigured) await onConfigured(written);
  // An upsert usually comes just before the agent's run: its workspace VM boots now (gated; the run's own start does it
  // when the upsert carries the run).
  if (!initialRun) t.ensurePiEngine().prewarmVm(written, "upsert");

  if (initialRun) {
    const syncWork = needsIndexSync
      ? syncIndexedModelAndClearJob(t, written).catch((error) => {
          console.error("Agent model index update failed; alarm will retry", { agentId: written.id, error });
        })
      : undefined;
    let run: RunRecord;
    if (syncWork) {
      const [runResult] = await Promise.allSettled([
        t.enqueueOrRunPi(initialRun.input, initialRun.hints),
        syncWork,
      ]);
      if (runResult.status === "rejected") throw runResult.reason;
      run = runResult.value;
    } else {
      run = await t.enqueueOrRunPi(initialRun.input, initialRun.hints);
    }
    return { config: await configForRpc(t, written), created: !existing, previousHistoryStores, run };
  }

  if (needsIndexSync) {
    await syncIndexedModelAndClearJob(t, written);
  }
  if (existing) {
    await t.scheduleNextAlarm();
  }
  return { config: await configForRpc(t, written), created: !existing, previousHistoryStores };
}

async function syncIndexedModelAndClearJob(t: Agent, config: AgentConfig): Promise<void> {
  await syncIndexedModel(t, config);
  if (t.destroying || !t.sqlReady) return;
  const currentConfig = t.readConfigOrNull();
  if (
    currentConfig &&
    currentConfig.updatedAt > config.updatedAt &&
    (currentConfig.model !== config.model || (currentConfig.keyScope ?? null) !== (config.keyScope ?? null))
  ) {
    return;
  }
  const currentJob = t.alarmJobs.get(INDEX_MODEL_SYNC_JOB);
  if (!currentJob) return;
  const jobRevision = (currentJob.payload as { revision?: unknown } | undefined)?.revision;
  if (typeof jobRevision === "number" && jobRevision > config.updatedAt) return;
  await t.alarmJobs.cancel(INDEX_MODEL_SYNC_JOB);
}

export async function syncIndexedModel(t: Agent, config: AgentConfig): Promise<void> {
  await getTenantStub(t.env, config.tenantId).updateAgentModel(
    config.id,
    config.model,
    config.updatedAt,
    config.keyScope ?? null,
  );
}

export async function updateModelIfIdle(t: Agent, concreteModel: string, expectedModel: string, keyScope?: string | null, followsDefault?: boolean): Promise<{ model: string; keyScope?: string | null; changed: boolean }> {
  assertNotDeleting(t);
  t.ensureSql();
  assertModelNotRetired(concreteModel, t.env);
  let cfg = t.requireConfig();
  const model = followsDefault ? "camelrun/default" : concreteModel;
  const nextScope = keyScope !== undefined ? (keyScope?.trim() || null) : (cfg.keyScope ?? null);
  if (followsDefault && nextScope) {
    const lookup = getProviderLookupCandidates(t.env, concreteModel, nextScope);
    if (!lookup.isMock) {
      const providers = await getTenantStub(t.env, cfg.tenantId).listProviders(nextScope);
      // Another update or run may have arrived during the lookup. Check against the live config below.
      cfg = t.requireConfig();
      if (keyScope === undefined && cfg.keyScope !== nextScope) {
        throw new ApiError(409, "model_changed", "The agent model key set changed");
      }
      if (!providers.some(({ provider }) => lookup.candidates.includes(provider))) {
        // An older index row can miss this agent's key scope. Heal it from the live config before refusing, so the
        // list and the account's counts stop offering a switch that this check refuses.
        await syncIndexedModel(t, cfg).catch(() => {});
        throw new ApiError(409, "model_unavailable",
          `Model key set '${nextScope}' has no ${lookup.explicitProvider ?? lookup.candidates[0]} key, so this agent can't follow the account default (${concreteModel}).`,
          { unavailableReason: "no_tenant_key" });
      }
    }
  }
  if (cfg.model === model && (cfg.keyScope ?? null) === nextScope) {
    await syncIndexedModel(t, cfg);
    return { model, ...(nextScope ? { keyScope: nextScope } : {}), changed: false };
  }
  if (cfg.model !== expectedModel) {
    throw new ApiError(409, "model_changed", "The agent model changed");
  }
  const pending =
    t.ctx.storage.sql
      .exec("SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') LIMIT 1")
      .toArray().length > 0;
  if (t.activeRunId || pending) {
    recordAgentBusyEvent(t, "agent_config");
    throw new ApiError(409, "agent_busy", "The agent has work in progress");
  }
  const updated: AgentConfig = { ...cfg, model, keyScope: nextScope, updatedAt: Date.now() };
  t.writeConfig(updated);
  t.piEngine?.invalidateModel();
  await syncIndexedModel(t, updated);
  return { model, ...(nextScope ? { keyScope: nextScope } : {}), changed: true };
}

export function updateSpendLimitIfIdle(t: Agent, scope: { tenantId: string; agentId: string }, spendLimitUsd: number, expectedSpendLimitUsd: number) {
  if (
    ![spendLimitUsd, expectedSpendLimitUsd].every(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
    )
  ) {
    throw new ApiError(
      400,
      "invalid_spend_limit",
      "Spend limits must be finite non-negative numbers",
    );
  }
  const tables = t.ctx.storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('config', 'runs')",
    )
    .toArray();
  if (tables.length !== 2) {
    throw new ApiError(404, "agent_not_initialized", "Agent is not initialized");
  }
  const cfg = t.requireConfig();
  if (!scope?.tenantId || !scope.agentId || cfg.tenantId !== scope.tenantId || cfg.id !== scope.agentId) {
    throw new ApiError(404, "agent_not_found", "Agent not found");
  }
  if (!Number.isFinite(cfg.spendLimitUsd) || cfg.spendLimitUsd < 0) {
    throw new ApiError(503, "agent_config_invalid", "Agent spend limit is unavailable");
  }
  if (cfg.spendLimitUsd === spendLimitUsd) return { spendLimitUsd, changed: false };
  if (cfg.spendLimitUsd !== expectedSpendLimitUsd) {
    throw new ApiError(409, "spend_limit_changed", "The agent spend limit changed");
  }
  const pending =
    t.ctx.storage.sql
      .exec("SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') LIMIT 1")
      .toArray().length > 0;
  if (t.destroying || t.activeRunId || t.queueDrain || t.inputResumeWork || pending) {
    recordAgentBusyEvent(t, "agent_config");
    throw new ApiError(409, "agent_busy", "The agent has work in progress");
  }
  t.writeConfig({ ...cfg, spendLimitUsd });
  t.resumeIdleWorkflows(spendLimitUsd);
  return { spendLimitUsd, changed: true };
}


/**
 * One page of a fork's history. The source AgentDO streams its entries here oldest first
 * (`first` creates the conversation, `last` finishes the seed); a one-page fork is both.
 */
export async function seedFork(t: Agent, payload: {
    config: AgentConfig;
    followsDefault?: boolean;
    piEntries: EntryRecord[];
    entryMeta?: ForkEntryMeta[];
    page?: { first: boolean; last: boolean };
  }): Promise<{ seeded: true }> {
  assertNotDeleting(t);
  t.ensureSql();
  const sealed: AgentConfig = { ...(await sealConfigHeaders(t.env, payload.config.tenantId, payload.config)), engine: "pi" };
  // A fork is another agent: its bound credentials get their own placeholders (the source's stay the source's).
  const cfg: AgentConfig = sealed.egressSecrets?.length ? { ...sealed, egressSecrets: rebindPlaceholders(sealed.egressSecrets, t.readConfigOrNull()?.egressSecrets) } : sealed;
  const page = payload.page ?? { first: true, last: true };
  if (page.first) {
    // Marked before anything is copied; cleared only once the last page and the id map committed.
    t.ctx.storage.sql.exec(
      `INSERT INTO runtime_kv (k, v) VALUES ('fork_seeding', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    );
    t.writeConfig(payload.followsDefault ? { ...cfg, model: "camelrun/default" } : cfg);
  }
  await t.ensurePiEngine().seedForkEntries(cfg, payload.piEntries, payload.entryMeta, page);
  if (page.last) t.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k = 'fork_seeding'`);
  return { seeded: true };
}

export async function getState(t: Agent, defaultModel?: string): Promise<
    AgentConfig & {
      followsDefault?: true;
      status: "running" | "idle";
      activeRunId: string | null;
      messageCount: number;
      lastRun: RunRecord | null;
      /** With the `history` builtin: what its index holds, and the SQLite rows written to build it. */
      historyIndex?: { messages: number; scannedThrough: number; rowsWritten: number };
    }
  > {
  t.ensureSql();
  t.requireConfig();
  await sealStoredHeaders(t);
  const stored = t.requireConfig();
  // Header values opened for the caller (it redacts them for API responses, or writes them back).
  const opened = await configForRpc(t, stored);
  const cfg = { ...stored, tools: opened.tools, mcpServers: opened.mcpServers };
  const activeRunId = reportedActiveRunId(t);
  const latestRunRow = t.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM runs ORDER BY started_at DESC LIMIT 1`)
    .toArray()[0];
  const messageCount = (await t.ensurePiEngine().getMessageCount()) ?? 0;
  const historyIndex = cfg.history?.enabled !== false ? t.ensurePiEngine().historyIndexStats() : undefined;
  const defaultMemoryStoreId = readDefaultMemoryStoreId(t);
  return {
    configHash: computeConfigHash(stored),
    ...(historyIndex ? { historyIndex } : {}),
    ...(defaultMemoryStoreId ? { defaultMemoryStoreId } : {}),
    id: cfg.id,
    key: cfg.key,
    tenantId: cfg.tenantId,
    engine: "pi",
    // Older Workers use model for image capability checks. New configuration views use the follow flag.
    model: cfg.model === "camelrun/default" ? (await t.ensurePiEngine().resolveDefaultConfig(cfg, defaultModel)).model : cfg.model,
    ...(cfg.model === "camelrun/default" && { followsDefault: true }),
    ...(cfg.thinkingLevel !== undefined ? { thinkingLevel: cfg.thinkingLevel } : {}),
    keyScope: cfg.keyScope ?? null,
    instructions: cfg.instructions,
    language: cfg.language ?? null,
    definition: cfg.definition,
    tools: cfg.tools,
    mcpServers: cfg.mcpServers,
    toolIdentity: cfg.toolIdentity,
    builtins: cfg.builtins,
    approvalRequired: cfg.approvalRequired ?? [],
    ...(cfg.builtinTools ? { builtinTools: cfg.builtinTools } : {}),
    ...(cfg.network ? { network: cfg.network } : {}),
    ...(cfg.runLimits ? { runLimits: cfg.runLimits } : {}),
    ...(cfg.webProviders ? { webProviders: cfg.webProviders } : {}),
    ...(cfg.webTools ? { webTools: cfg.webTools } : {}),
    // Bound credentials: names, placeholders and record ids only (never a secret). For the Worker and operators: every
    // API read strips them (lib/redact.ts).
    ...(cfg.egressSecrets?.length ? { egressSecrets: cfg.egressSecrets } : {}),
    ...(cfg.credentials?.length ? { credentials: cfg.credentials } : {}),
    // GitHub repositories: never a token.
    ...(cfg.githubRepos?.length ? { githubRepos: cfg.githubRepos } : {}),
    skills: cfg.skills ?? [],
    queue: cfg.queue,
    repoId: cfg.repoId,
    lineage: cfg.lineage,
    branch: cfg.branch,
    spendLimitUsd: cfg.spendLimitUsd,
    idleTtlSeconds: cfg.idleTtlSeconds,
    ...(cfg.compactThresholdTokens !== undefined
      ? { compactThresholdTokens: cfg.compactThresholdTokens }
      : {}),
    ...(cfg.compactOnIdle !== undefined ? { compactOnIdle: cfg.compactOnIdle } : {}),
    dreaming: cfg.dreaming,
    history: { enabled: cfg.history?.enabled !== false },
    ...(cfg.memoryStores?.length ? { memoryStores: cfg.memoryStores } : {}),
    ...(cfg.historyStores?.length ? { historyStores: cfg.historyStores } : {}),
    ...(cfg.browser ? { browser: cfg.browser } : {}),
    ...(cfg.search ? { search: cfg.search } : {}),
    ...(hasWorkspacePolicy(cfg.workspace) ? { workspace: cfg.workspace } : {}),
    ...(cfg.sandbox ? { sandbox: cfg.sandbox } : {}),
    ...(cfg.verify ? { verify: cfg.verify } : {}),
    // Absent: the deployment's default (the Worker reports the effective one as `sandbox.instanceType`).
    ...(cfg.instanceType ? { instanceType: cfg.instanceType } : {}),
    ...(cfg.vmIdleTimeoutS ? { vmIdleTimeoutS: cfg.vmIdleTimeoutS } : {}),
    ...(cfg.vmPrewarm ? { vmPrewarm: cfg.vmPrewarm } : {}),
    ...(cfg.delegateRoster ? { delegateRoster: cfg.delegateRoster } : {}),
    ...(cfg.delegate ? { delegate: cfg.delegate } : {}),
    // The channel it answers on (a channel's own agent, or an existing agent a channel answers as, #1388).
    ...(cfg.channel ? { channel: cfg.channel } : {}),
    status: activeRunId ? "running" : "idle",
    activeRunId,
    messageCount,
    lastRun: latestRunRow ? materializeRunRecord(t, latestRunRow.id) : null,
    createdAt: cfg.createdAt,
    updatedAt: cfg.updatedAt,
  };
}

/**
 * Makes this object exist before it is configured: the first request to a new name pays for creating the object
 * (about 0.5 s in production), so a Managed Agents session creates its agent's object ahead of time (a spare id) or
 * in parallel with its TenantDO reads. `persist` writes the empty schema, so the object exists for later (a spare,
 * made only after an authenticated session creation); without it nothing is written. A spare holds no config and
 * no alarm.
 */
export async function warm(t: Agent, persist = false): Promise<{ configured: boolean }> {
  if (!persist) return { configured: t.sqlReady && t.readConfigOrNull() !== null };
  t.ensureSql();
  return { configured: t.readConfigOrNull() !== null };
}
