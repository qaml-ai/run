// PiAgentEngine tools and extensions: execution env, skills, custom/web/codemode/MCP extensions, enabled tools.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import { captureTool } from "../agent/otel-tools.ts";
import { telemetryExtension } from "./telemetry.ts";
import { builtinAllowed } from "../lib/agent-policy.ts";
import { SLOT_RENEW_INTERVAL_MS } from "../lib/limits.ts";
import { runCodemodeDecision } from "../decisions.ts";
import { readReusedGitHubRepos } from "../lib/github-repos.ts";
import type { Engine } from "./engine-context.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import { createChannelToolExtension } from "../channels/agent-tool.ts";
import { createCamelRunSwarmExtension } from "../swarm/extension.ts";
import { requireProductionBinding } from "../lib/runtime-env.ts";
import { hook, ToolTask, defineExtension, defineTool, section, type Extension, type TaskId, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { runExtraction } from "../extractions.ts";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { arr, bool, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { createCodemodeAttachOutputExtension, createCodemodeAttachmentsExtension, sqlAttachmentStore, sqlNestedCallStore } from "./codemode-attachments.ts";
import { parsePiModelRef, storedModelId } from "../model-ids.ts";
import { assertWorkspaceWritable } from "../lib/workspace-access.ts";
import { assertScreenshotPathExtension } from "../browser.ts";
import { effectiveBuiltins, webAccess, type WebTool } from "./web/availability.ts";
import { restricted, type WebOptions } from "./web/registry.ts";
import { webDescription, webParameters } from "./web/codemode.ts";
import { webExtract, webScreenshot } from "./web/pages.ts";
import { CamelFsClient, normalizeRepoPath, defaultVmIdleTimeoutS } from "../camelfs.ts";
import { randomId } from "../crypto.ts";
import { getSkillStore, type SkillRecord } from "../skills.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { ApiError, type AgentConfig } from "../types.ts";
import { sendsInstructionsVerbatim, systemPromptExtension } from "./agent-change.ts";
import { createCamelFsExecutionEnv, createCloudflareImageProcessor, prewarmCamelFsVm, prewarmIdleTimeoutS, type CamelFsExecutionEnvOptions } from "./camelfs-env.ts";
import { createCamelRunCodemodeExtension } from "./codemode-extension.ts";
import { createCamelRunLengthGuardExtension } from "./length-guard.ts";
import { createDegenerateToolGuardExtension } from "./runaway-guard.ts";
import { outputHeadroomExtension } from "./output-headroom.ts";
import { createCamelRunOutputGraderExtension, normalizeOutputSchemaRetries } from "./output-grader.ts";
import { createCamelRunOutcomeGraderExtension, type OutcomeEvaluation } from "./outcome-grader.ts";
import { readRunOutcome, recordOutcomeEvaluation } from "./run-outcome.ts";
import { callWebhookTool, createCodemodeFsGlobals, executeWebFetch, executeWebhookTool } from "./tool-guards.ts";
import { allowsNoHost, urlHostAllowed } from "../lib/network-policy.ts";
import { sandboxBuildSpec, sandboxServices } from "../lib/sandbox-env.ts";
import type { VmPrewarmMode } from "../lib/vm-prewarm.ts";
import { domainRefusal, urlNotAllowed, webToolsNote } from "../lib/web-tool-policy.ts";
import { admitPaidTool, browserProviderFor, recordBrowserUsage, recordCommitState, recordFilesChanged, recordFreeWebTool, recordWebSearch, renewConcurrencySlotForCommand, renewConcurrencySlotIfDue, searchCredentials, toolKeyScope, toolTracker } from "./engine-billing.ts";
import { prepareHistoryIndex } from "./engine-history.ts";
import { firstOutputCallback, runSpendUsd, accrueTrackerAgentTime, getOrRehydrateActiveTracker, persistTrackerProgress, trackBillingWork } from "./engine-run-tracker.ts";
import { handleInputCancelled, handleInputRequired, raiseCmaThreadCreated } from "./engine-runs.ts";
import { readySandboxEnvironment } from "../camelfs/environments.ts";
import type { VmEnvironment } from "../camelfs/container-do.ts";
import { executeAsyncWebhookTool, executeClientTool, executeWebSocketTool, type ClientToolInputs, type ParkMarker } from "./custom-tool-parks.ts";
import { signToolCallbackToken, toolCallbackUrl } from "../tool-identity.ts";
import { applyCodemodeCallers, directCustomToolNames, filterEnabledToolEntries } from "./workflow-guards.ts";
import { resolveSearchPlan, webSearch } from "./web/search.ts";
import { fetchGlobals } from "./codemode-bytes.ts";
import { createFileWriter, writeRepoCommit } from "./write-repo.ts";
import { cancelChildRun, childWorkspace, createCamelRunBillingExtension, createCamelRunBrowserExtension, createCamelRunCodingExtension, createCamelRunDelegateExtension, createCamelRunHumanExtension, createCamelRunImageStorageExtension, createCamelRunMcpExtension, createCamelRunRepoExtension, createCamelRunSkillsExtension, buildBillingUsageEvent, structuredToolResult, HumanInputSignal } from "./extensions.ts";
import { compactionHistoryHint } from "./history-core.ts";
import { createCamelRunHistoryExtension } from "./history-extension.ts";
import { createCamelRunObservabilityExtension } from "../observability/call-capture.ts";
import { createCamelRunMemoryExtension } from "./memory-extension.ts";
import { docsFromEntries } from "./history-index.ts";
import { MEMORY_FILE_PROMPT_LINE } from "./dream-core.ts";
import { createProviderRequestExtension, refreshGenerationSpend, type BlockedImagesStore } from "./models.ts";
import { scrubProviderError } from "./provider-errors.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { RetryError, retry } from "../lib/reliable.ts";
import { resolveDelegateMaxParallel } from "../lib/agent-policy.ts";
import { DelegateSlotAvailable } from "./park-signals.ts";
import { BG } from "./engine-shared.ts";
import { vmBootSourceOf } from "./run-speed.ts";

/** How long a bash command waits for its environment's build (packages install once, then every VM boots ready). */
export const ENVIRONMENT_COMMAND_WAIT_MS = 10 * 60_000;

export function getBlockedImagesStore(t: Engine): BlockedImagesStore {
  const load = (): Set<string> => {
    if (t.blockedImagesCache) return t.blockedImagesCache;
    const set = new Set<string>();
    try {
      const row = t.host.ctx.storage.sql
        .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'blocked_image_ids' LIMIT 1`)
        .toArray()[0];
      if (row?.v) {
        const parsed = JSON.parse(row.v) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item) set.add(item);
          }
        }
      }
    } catch {
      // Ignore malformed/missing kv entry and start fresh.
    }
    t.blockedImagesCache = set;
    return set;
  };
  return {
    isBlocked: (imageId: string) => load().has(imageId),
    block: (imageIds: readonly string[]) => {
      const set = load();
      let added = false;
      for (const id of imageIds) {
        if (id && !set.has(id)) {
          set.add(id);
          added = true;
        }
      }
      if (!added) return;
      const list = [...set].slice(-200);
      t.blockedImagesCache = new Set(list);
      try {
        t.host.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('blocked_image_ids', ?1)`,
          JSON.stringify(list),
        );
      } catch {
        // Best-effort persistence; in-memory quarantine still prevents immediate loops.
      }
    },
  };
}

export async function getResolvedSkills(t: Engine): Promise<SkillRecord[]> {
  const cfg = t.host.getConfig();
  const selectors = cfg.skills ?? [];
  if (selectors.length === 0) return [];
  const key = `${cfg.tenantId}:${selectors.join(",")}`;
  const now = Date.now();
  if (t.resolvedSkillsCache && t.resolvedSkillsCache.key === key && t.resolvedSkillsCache.expiresAt > now) {
    return t.resolvedSkillsCache.skills;
  }
  const skills = await getSkillStore(t.host.env).resolveSkills(cfg.tenantId, selectors);
  t.resolvedSkillsCache = { key, skills, expiresAt: now + 30_000 };
  return skills;
}

export function updateRepoCommit(t: Engine, tenantId: string, repoId: string, commit: string): Promise<void> {
  if (commit && t.activeTracker && !t.activeTracker.settled) {
    t.activeTracker.lastRepoCommit = commit;
  }
  return getTenantStub(t.host.env, tenantId)
    .updateRepoCommit(repoId, commit)
    .then(() => undefined)
    .catch(() => undefined);
}

export function buildExecutionEnv(t: Engine, opts?: {
    standaloneByok?: boolean;
    standaloneModel?: string;
    onStandaloneSettlement?: (promise: Promise<void>) => void;
    onBillableMs?: (billableMs: number) => void;
    /** Deterministic execId for an idempotent single-command env (e.g. a run's verify step). */
    execId?: string;
    /** Capture VM billable time instead of writing it eagerly, for atomic commit with a verify result. */
    onCaptureVmBillableMs?: (billableMs: number, size: import("../lib/vm-size.ts").VmSize) => void;
  }) {
  return createCamelFsExecutionEnv(executionEnvOptions(t, opts));
}

function hasLiveVmSession(t: Engine) {
  try {
    return t.host.ctx.storage.sql.exec("SELECT 1 FROM vm_session WHERE lease_expires_at > ?1 LIMIT 1", Date.now()).toArray().length > 0;
  } catch { return false; }
}

/** The options of the agent's camelFS execution env (`buildExecutionEnv`), also what a prewarm boots with. */
function executionEnvOptions(t: Engine, opts?: Parameters<typeof buildExecutionEnv>[1]): CamelFsExecutionEnvOptions {
  const cfg = t.host.getConfig();
  const sql = t.host.ctx.storage.sql;
  return {
    env: t.host.env,
    tenantId: cfg.tenantId,
    agentId: cfg.id,
    writeFile: t.writeFile ??= createFileWriter(),
    tmpEntries: t.tmpEntries,
    hasLiveVmSession: () => hasLiveVmSession(t),
    ensureRepo: () => t.host.ensureAgentRepository(),
    ...(t.host.ensureAgentLineage ? { ensureLineage: () => t.host.ensureAgentLineage!() } : {}),
    getNetwork: () => t.host.getConfig().network,
    getEgressSecrets: () => t.host.getConfig().egressSecrets,
    // Read per call: a config change takes effect at the next command (the VM is replaced, never reused).
    getWorkspaceAccess: () => t.host.getConfig().workspace,
    getBuiltinTools: () => t.host.getConfig().builtinTools,
    resolveEnvironment: () => t.resolveSandboxEnvironment(ENVIRONMENT_COMMAND_WAIT_MS),
    getInstanceType: () => t.host.getConfig().instanceType,
    getIdleTimeoutS: () => t.host.getConfig().vmIdleTimeoutS,
    getServices: () => sandboxServices(t.host.getConfig().sandbox),
    getResolvedSkills: () => getResolvedSkills(t),
    onFilesChanged: (files) => recordFilesChanged(t, files),
    onRepoCommit: (repoId, commit) => updateRepoCommit(t, cfg.tenantId, repoId, commit),
    onCommitState: (state) => recordCommitState(t, state),
    getVmSession: (branch, policyKey, lineage) => {
      const row = sql
        .exec<{ vm_id: string; lease_expires_at: number; lineage: string }>(
          `SELECT vm_id, lease_expires_at, lineage FROM vm_session WHERE branch = ?1 AND policy_key = ?2 LIMIT 1`,
          branch,
          policyKey,
        )
        .toArray()[0];
      if (!row) return null;
      if (row.lineage !== lineage) {
        sql.exec(`DELETE FROM vm_session WHERE branch = ?1 AND vm_id = ?2`, branch, row.vm_id);
        return null;
      }
      return { vmId: row.vm_id, leaseExpiresAt: row.lease_expires_at };
    },
    saveVmSession: (branch, vmId, leaseExpiresAt, policyKey, lineage) => {
      sql.exec(
        `INSERT INTO vm_session (branch, vm_id, lease_expires_at, policy_key, lineage)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(branch) DO UPDATE SET vm_id = excluded.vm_id, lease_expires_at = excluded.lease_expires_at, policy_key = excluded.policy_key, lineage = excluded.lineage`,
        branch,
        vmId,
        leaseExpiresAt,
        policyKey,
        lineage,
      );
      void t.host.scheduleNextAlarm().catch((error) => console.error("scheduleNextAlarm failed", error));
    },
    clearVmSession: (branch, vmId) => {
      sql.exec("DELETE FROM vm_session WHERE branch = ?1 AND vm_id = ?2", branch, vmId);
    },
    onVmBillableMs: (billableMs, size) => {
      if (Number.isFinite(billableMs) && billableMs > 0) {
        opts?.onBillableMs?.(billableMs);
      }
      if (opts?.onCaptureVmBillableMs) {
        opts.onCaptureVmBillableMs(billableMs, size);
        return;
      }
      const pending = t.recordVmBillableMs(billableMs, size, opts?.standaloneByok, opts?.standaloneModel);
      t.host.ctx.waitUntil(pending);
      opts?.onStandaloneSettlement?.(pending);
    },
    isRunAborted: () => t.activeTracker?.aborted === true,
    onVmExecStart: (timeoutS) => {
      // The agent uses bash: its prewarms pay off again (vmPrewarmAllowed).
      if ((t.host.ctx.storage.kv.get<number>(PREWARM_UNUSED_KEY) ?? 0) > 0) t.host.ctx.storage.kv.put(PREWARM_UNUSED_KEY, 0);
      markVmWarm(t, t.host.ctx.storage.kv.get<number>(VM_ACTIVE_IDLE_KEY) ?? defaultVmIdleTimeoutS(t.host.env));
      renewConcurrencySlotForCommand(t, timeoutS);
    },
    onVmWait: ({ environmentWaitMs, bootMs }) => {
      const tracker = getOrRehydrateActiveTracker(t);
      if (!tracker) return;
      if (environmentWaitMs > 0) tracker.usage.environmentWaitMs = (tracker.usage.environmentWaitMs ?? 0) + environmentWaitMs;
      if (bootMs > 0) tracker.usage.vmBootMs = (tracker.usage.vmBootMs ?? 0) + bootMs;
      persistTrackerProgress(t, tracker);
    },
    onVmCommit: (timing) => {
      const tracker = getOrRehydrateActiveTracker(t);
      if (!tracker) return;
      tracker.usage.vmCommitMs = (tracker.usage.vmCommitMs ?? 0) + (timing.totalMs ?? 0);
      const phases = { ...(tracker.usage.vmCommitPhasesMs ?? {}) };
      for (const [k, v] of Object.entries(timing)) {
        if (k !== "totalMs" && Number.isFinite(v)) phases[k] = (phases[k] ?? 0) + v;
      }
      tracker.usage.vmCommitPhasesMs = phases;
      persistTrackerProgress(t, tracker);
    },
    onVmReady: (bootSource) => {
      // The run's first command decides (RunUsage.vmBootSource); later commands of the run are warm by then.
      const tracker = getOrRehydrateActiveTracker(t);
      if (!tracker || tracker.usage.vmBootSource) return;
      tracker.usage.vmBootSource = bootSource;
      persistTrackerProgress(t, tracker);
    },
    awaitVmPrewarm: () => t.vmPrewarm ?? Promise.resolve(),
    takePrewarmBootSource: () => {
      const source = t.prewarmBootSource;
      t.prewarmBootSource = null;
      return source;
    },
    onVmActiveIdle: (s) => {
      if (t.host.ctx.storage.kv.get<number>(VM_ACTIVE_IDLE_KEY) !== s) t.host.ctx.storage.kv.put(VM_ACTIVE_IDLE_KEY, s);
    },
    ...(opts?.execId ? { execId: opts.execId } : {}),
  };
}

/** Prewarms in a row that no command used (AgentDO KV); reset by every command. */
const PREWARM_UNUSED_KEY = "camelfs:prewarm_unused";
/** An agent whose last this-many prewarms went unused gets none until it runs a command again. */
export const PREWARM_MAX_UNUSED = 2;
/**
 * Maximum concurrent busy agents on a tenant for which `"auto"` still speculatively prewarms on run start.
 * Up to 3 simultaneous interactive agents keep fast first-bash prewarm; larger concurrent fan-outs (swarms)
 * suppress speculative `"run"` prewarm and rely on streamed `"toolcall"` / lazy exec boot instead.
 */
export const PREWARM_MAX_CONCURRENT_AGENTS = 3;

export type PrewarmTrigger = "run" | "upsert" | "toolcall";

export interface PrewarmVmOptions {
  /** Busy agent count reported by `TenantDO.acquireSlot` when this run was admitted. */
  activeBusyAgents?: number;
}

/** `CAMELFS_PREWARM=off` turns workspace prewarms off; unset or `on` leaves them on. */
export function vmPrewarmEnabled(env: { CAMELFS_PREWARM?: string }): boolean {
  return (env.CAMELFS_PREWARM ?? "on").trim().toLowerCase() !== "off";
}

/** Whether the agent actually exposes the `bash` tool (not filtered out by `builtinTools`). */
export function bashToolEnabled(cfg: Pick<AgentConfig, "builtins" | "builtinTools">): boolean {
  if (!(cfg.builtins ?? []).includes("bash")) return false;
  if (!builtinAllowed(cfg, "bash")) return false;
  return true;
}

/** How long the agent's VM stays up after a command, as its lineage last answered (AgentDO KV). */
export const VM_ACTIVE_IDLE_KEY = "camelfs:vm_active_idle_s";
/** Until when the agent's VM is known to be up (AgentDO KV: it outlives the isolate between runs). */
const VM_WARM_UNTIL_KEY = "camelfs:vm_warm_until";

/**
 * The agent's VM is up for about `idleS` more seconds (a boot or a command just happened): no prewarm needed until then.
 * Written at most every 10 s (each command calls it).
 */
function markVmWarm(t: Engine, idleS: number): void {
  const until = Date.now() + Math.max(0, idleS - 5) * 1000;
  if (until <= vmWarmUntil(t) + 10_000) return;
  t.vmWarmUntil = until;
  t.host.ctx.storage.kv.put(VM_WARM_UNTIL_KEY, until);
}

function vmWarmUntil(t: Engine): number {
  if (!t.vmWarmUntil) t.vmWarmUntil = t.host.ctx.storage.kv.get<number>(VM_WARM_UNTIL_KEY) ?? 0;
  return t.vmWarmUntil;
}

/**
 * Whether a prewarm may start now for `trigger`:
 * - Requires the `bash` tool enabled (`builtins` and `builtinTools`), `CAMELFS_PREWARM !== "off"`, none in flight,
 *   and no VM already known to be up.
 * - `sandbox.prewarm === "never"`: never prewarms (`upsert`, `run`, or `toolcall`).
 * - `sandbox.prewarm === "always"`: prewarms on every trigger, bypassing child/burst/unused gating.
 * - `sandbox.prewarm === "auto"` (default):
 *   - `"toolcall"`: always allowed (the model is actively streaming a `bash` tool call — zero wasted VMs).
 *   - `"upsert"`: skipped (avoids booting VMs during bulk agent creation / before any run arrives).
 *   - `"run"`: skipped for delegated children (`parentAgentId`), skipped during concurrent tenant fan-outs
 *     (`activeBusyAgents > PREWARM_MAX_CONCURRENT_AGENTS`), and skipped once `PREWARM_MAX_UNUSED` speculative
 *     prewarms in a row went unused.
 */
export function vmPrewarmAllowed(
  t: Engine,
  cfg: AgentConfig,
  trigger: PrewarmTrigger = "run",
  opts?: PrewarmVmOptions,
): boolean {
  if (!bashToolEnabled(cfg)) return false;
  if (!vmPrewarmEnabled(t.host.env)) return false;
  const mode: VmPrewarmMode = cfg.vmPrewarm ?? "auto";
  if (mode === "never") return false;
  if (t.vmPrewarm || Date.now() < vmWarmUntil(t)) return false;
  if (mode === "always") return true;
  if (trigger === "toolcall") return true;
  if (trigger === "upsert") return false;
  if (cfg.parentAgentId) return false;
  if (typeof opts?.activeBusyAgents === "number" && opts.activeBusyAgents > PREWARM_MAX_CONCURRENT_AGENTS) {
    return false;
  }
  return (t.host.ctx.storage.kv.get<number>(PREWARM_UNUSED_KEY) ?? 0) < PREWARM_MAX_UNUSED;
}

/**
 * Boots the agent's workspace VM while something else runs (a run's first model call, a streamed `bash` tool call,
 * or an `"always"` agent's upsert), so its first bash command finds it running instead of waiting for a cold boot
 * (1-2 s, and 7-8 s on a host without the image). Gated by `vmPrewarmAllowed`. A prewarm waits for a pending
 * environment build (as a command would), never boots without VM credits, and its VM stops `PREWARM_IDLE_TIMEOUT_S`
 * after the boot unless a command runs on it. Fire-and-forget: a failure is logged and the command boots as before.
 *
 * MONEY: booting is not billed VM time (VM time is billed per command); an unused prewarm is the platform's cost, about
 * $0.0005 (standard-2: 30 s of memory and disk, plus the boot's CPU).
 */
export function prewarmVm(
  t: Engine,
  cfg: AgentConfig,
  trigger: PrewarmTrigger,
  opts?: PrewarmVmOptions,
): void {
  if (!vmPrewarmAllowed(t, cfg, trigger, opts)) return;
  const kv = t.host.ctx.storage.kv;
  const startedAt = Date.now();
  const work = (async () => {
    await t.assertVmComputeCredits(cfg);
    let environment: VmEnvironment | null;
    const envWaitAt = Date.now();
    try {
      // A pending build is waited for as long as a command would wait: the VM then boots from the snapshot the moment
      // it exists, while the session's first model call runs, instead of when its first command asks (on production
      // 2026-12-04 that boot took 5.5-8.5 s after a new environment's build). A command arriving meanwhile waits for
      // this prewarm and reuses its VM (awaitVmPrewarm), so nothing boots twice.
      environment = await t.resolveSandboxEnvironment(ENVIRONMENT_COMMAND_WAIT_MS);
    } catch (err) {
      // A failed build (or one still pending after the wait) is the command's to report.
      console.log(JSON.stringify({ event: "camelfs_vm_prewarm_skipped", agentId: cfg.id, trigger, reason: (err as { code?: string })?.code ?? "environment" }));
      return;
    }
    const envWaitMs = Date.now() - envWaitAt;
    // A new agent's repository is recorded while its VM boots on its lineage's empty workspace: the boot waits only
    // for the lineage, the first command's commit for the repository.
    provisionRepoEarly(t, cfg, trigger);
    const execOpts = executionEnvOptions(t);
    const done = await prewarmCamelFsVm(execOpts, environment);
    markVmWarm(t, prewarmIdleTimeoutS(t.host.env));
    if (!done.reused) t.prewarmBootSource = vmBootSourceOf({ reused: false }, environment);
    // Speculative prewarms count as unused until a command resets the counter (onVmExecStart); `"toolcall"` prewarms
    // only fire when a `bash` tool call is actively streaming.
    if (!done.reused && trigger !== "toolcall") {
      kv.put(PREWARM_UNUSED_KEY, (kv.get<number>(PREWARM_UNUSED_KEY) ?? 0) + 1);
    }
    console.log(JSON.stringify({ event: "camelfs_vm_prewarm", agentId: cfg.id, trigger, ...done, ...(envWaitMs >= 50 ? { envWaitMs } : {}), totalMs: Date.now() - startedAt }));
  })()
    .catch((err: unknown) => {
      console.warn(JSON.stringify({
        event: "camelfs_vm_prewarm_failed",
        agentId: cfg.id,
        trigger,
        error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
      }));
    })
    .finally(() => {
      if (t.vmPrewarm === work) t.vmPrewarm = null;
    });
  t.vmPrewarm = work;
  t.host.ctx.waitUntil(work);
}

/** The ready environment of this agent's `sandbox` (null: none, the bare image); see readySandboxEnvironment. */
export async function resolveSandboxEnvironment(t: Engine, waitMs: number): Promise<VmEnvironment | null> {
  const cfg = t.host.getConfig();
  // A sandbox of services alone builds nothing: its VMs boot the bare image and start the services.
  const build = sandboxBuildSpec(cfg.sandbox);
  if (!build) return null;
  return readySandboxEnvironment(t.host.env, cfg.tenantId, build, cfg.network, waitMs);
}

/**
 * A workspace agent's first run creates its repository (a new lineage: 0.4-1 s, most of it the platform creating the
 * Durable Object) while the model thinks, instead of when the first workspace tool call needs it. Nothing waits for
 * it here: every user of the repository still calls `ensureAgentRepository`, which joins this one in-flight creation
 * or, if it failed, tries again and reports that error to the tool call. A failure here is logged, never hidden.
 * At run start (`trigger` "run") a child or swarm worker (`parentAgentId`) skips it, as it skips the run prewarm
 * (`vmPrewarmAllowed`): a 250-item fan_out of `camelrun/shell` workers that only use the web would otherwise create
 * and delete 250 lineages. Such a worker's repository is created by its first streamed `bash` call (the "toolcall"
 * prewarm) or its first workspace tool call.
 */
export function provisionRepoEarly(t: Engine, cfg: AgentConfig, trigger: PrewarmTrigger): void {
  const builtins = cfg.builtins ?? [];
  if (!builtins.includes("bash") && !builtins.includes("files")) return;
  if (cfg.repoId) return;
  if (trigger === "run" && cfg.parentAgentId) return;
  t.host.ctx.waitUntil(t.host.ensureAgentRepository().then(
    () => {},
    (err: unknown) => {
      console.warn(JSON.stringify({
        event: "agent_repo_early_provision_failed",
        agentId: cfg.id,
        error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
      }));
    },
  ));
}

function childParentConfig(t: Engine) {
  const cfg = t.host.getConfig();
  return { ...cfg, keyScope: toolKeyScope(t, cfg) ?? cfg.keyScope };
}

async function currentWebAccess(t: Engine, cfg: AgentConfig) {
  // A deferred TenantDO can still be on the previous release. Keep unrelated tools running.
  const state = await getTenantStub(t.host.env, cfg.tenantId).webProviderState(toolKeyScope(t, cfg)).catch(error => {
    if (!isMissingRpcMethod(error, "webProviderState")) throw error;
    return { context: false, firecrawl: false, search: undefined, settings: { enabled: false } };
  });
  return webAccess(cfg, state, sendsInstructionsVerbatim(cfg));
}

export const RUN_WORKFLOW_PARAMETERS = obj(
  {
    code: str({ description: "JavaScript workflow body" }),
    input: opt(unknown({ description: "JSON available as input in the script (64 KiB)" })),
    idempotencyKey: opt(str({ description: "Optional idempotency scope key" })),
    wait: opt(bool({ description: "Wait for completion (default true) or false to run in the background" })),
    name: opt(str({ description: "Optional workflow name (<= 128 chars)" })),
    description: opt(str({ description: "Optional workflow description (<= 512 chars)" })),
    phases: opt(
      arr(
        obj({
          id: opt(str({ description: "Optional phase id" })),
          name: str({ description: "Phase name" }),
          description: opt(str({ description: "Optional phase description" })),
        }),
        { description: "Optional declared phases tracked by `wf.phase(nameOrId, fn)`" },
      ),
    ),
    budgetUsd: opt(num({ description: "Optional workflow spend cap in USD" })),
    timeoutSeconds: opt(num({ description: "Optional wall-clock timeout in seconds (up to 86400)" })),
    maxChildren: opt(num({ description: "Optional maximum child runs started by this workflow" })),
  },
  { open: true },
);

export function buildCustomAndWebExtension(t: Engine, cfg: AgentConfig): Extension {
  const web: ToolRegistration[] = [];

  async function options(tool: WebTool, callId: string, signal?: AbortSignal): Promise<WebOptions> {
    const config = t.host.getConfig();
    const access = await currentWebAccess(t, config);
    if (!access.tools.includes(tool)) throw new Error(tool + " is disabled or lacks a scoped provider credential");
    const tracker = toolTracker(t);
    const scope = toolKeyScope(t, config);
    return {
      order: access.order, search: access.search, signal, network: config.network, webTools: config.webTools?.fetch,
      credential: (provider, rejected) => getTenantStub(t.host.env, config.tenantId).scrapeCredential(provider, scope, rejected),
      onAccepted: (provider, credits) => {
        if (tool === "web_search") recordWebSearch(t, { provider, billing: "tenant", priceUsd: 0, usage: { credits } }, callId, tracker);
        else recordFreeWebTool(t, tool, provider, callId, tracker, credits);
      },
    };
  }

  const textResult = (result: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(result) }] });
  web.push(defineTool({
    name: "web_extract",
    description: webDescription("web_extract"),
    parameters: webParameters.web_extract,
    execute: async (args, api, context) => textResult(await webExtract(args, await options("web_extract", api.callId, context.abortSignal))),
  }) as ToolRegistration);

  web.push(defineTool({
    name: "web_screenshot",
    description: webDescription("web_screenshot"),
    parameters: webParameters.web_screenshot,
    execute: async (args, api, context) => {
      const opts = await options("web_screenshot", api.callId, context.abortSignal);
      const path = args.path ? normalizeRepoPath(args.path) : undefined;
      if (path) {
        assertScreenshotPathExtension(path, "image/png");
        assertWorkspaceWritable(t.host.getConfig().workspace, { puts: [{ path }] });
      }
      const { image, ...metadata } = await webScreenshot(args, opts);
      if (path) {
        const repo = await t.host.ensureAgentRepository();
        await writeRepoCommit({
          cfs: new CamelFsClient(t.host.env, cfg.tenantId), ...repo, agentId: cfg.id,
          onFilesChanged: files => recordFilesChanged(t, files),
          onRepoCommit: (repoId, commit) => updateRepoCommit(t, cfg.tenantId, repoId, commit),
        }, { message: "Web screenshot " + path, puts: [{ path, base64: image.base64, mode: 0o644 }] });
      }
      return { output: [
        { type: "text", text: JSON.stringify({ ...metadata, path, width: image.width, height: image.height }) },
        { type: "image", mimeType: image.contentType, data: image.base64 },
      ] };
    },
  }) as ToolRegistration);

  web.push(
    defineTool({
      name: "web_fetch",
      description: [webDescription("web_fetch"), webToolsNote(cfg.webTools?.fetch)].filter(Boolean).join(" "),
      parameters: webParameters.web_fetch,
      execute: async (args, api, context) => {
        const opts = await options("web_fetch", api.callId, context.abortSignal);
        let accepted = false;
        const fetched = await executeWebFetch(args, { ...opts, onAccepted: (provider, credits) => {
          accepted = true;
          opts.onAccepted?.(provider, credits);
        } });
        if (!accepted) recordFreeWebTool(t, "web_fetch", "direct", api.callId, toolTracker(t));
        return textResult(fetched);
      },
    }) as ToolRegistration,
  );

  web.push(
    defineTool({
      name: "web_search",
      description: [webDescription("web_search"), webToolsNote(cfg.webTools?.search)].filter(Boolean).join(" "),
      parameters: webParameters.web_search,
      execute: async (args, api, context) => {
        const web = await options("web_search", api.callId, context.abortSignal);
        const network = t.host.getConfig().network;
        // Limited networking with no allowed host: no search can return a result, so none is run (or billed).
        if (network && allowsNoHost(network)) {
          return {
            output: [{ type: "text", text: JSON.stringify({ query: (args as { query?: unknown }).query, results: [], items: [], provider: null, sources: [], truncated: false, usage: {}, note: "network.allowedHosts is empty: web_search returns no results" }) }],
          };
        }
        // The tool's own lists (`webTools.search`): an allowlist with nothing in common fails every call, unbilled.
        const rules = t.host.getConfig().webTools?.search;
        if (rules?.allowedDomains?.length === 0) throw urlNotAllowed(domainRefusal(rules, "https://example.invalid/")!);
        const config = t.host.getConfig();
        // When a direct key alone enabled search, use that key instead of starting a platform charge.
        const search = config.search ?? (!config.builtins.includes("web_search") && web.search ? { provider: web.search } : undefined);
        const plan = resolveSearchPlan(t.host.env, search);
        const tracker = toolTracker(t);
        const outcome = await webSearch(t.host.env, args, plan, {
          signal: context.abortSignal,
          admitPlatform: price => admitPaidTool(t, price),
          credentials: searchCredentials(t, t.host.getConfig()),
          web: config.search?.provider ? undefined : web,
          restrict: {
            include: rules?.allowedDomains ?? (network?.allowedHosts.length ? network.allowedHosts.map(h => h.replace(/^\*\./, "")) : undefined),
            exclude: rules?.blockedDomains ?? network?.blockedHosts,
            keep: network || rules?.allowedDomains || rules?.blockedDomains
              ? url => (!network || urlHostAllowed(url, network)) && domainRefusal(rules, url) === null
              : undefined,
            location: rules?.userLocation,
          },
        });
        // Scraper usage is recorded on acceptance, even if the result is unusable.
        if (outcome.provider !== "context" && outcome.provider !== "firecrawl") recordWebSearch(t, outcome, api.callId, tracker);
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                query: outcome.query,
                provider: outcome.provider,
                ...(outcome.billing === "tenant" ? { key: "account" } : {}),
                ...(outcome.answeredBy ? { answeredBy: outcome.answeredBy } : {}),
                ...(outcome.fallbackFrom ? { fallbackFrom: outcome.fallbackFrom } : {}),
                ...(outcome.userLocation ? { userLocation: outcome.userLocation } : {}),
                results: outcome.results, items: outcome.results,
                sources: outcome.results.map(hit => hit.url), truncated: outcome.truncated ?? false, usage: outcome.usage ?? {},
              }),
            },
          ],
        };
      },
    }) as ToolRegistration,
  );

  const host = t.host;
  const getActiveRunId = () => getOrRehydrateActiveTracker(t)?.runId;
  const parkMarker: ParkMarker = {
    mark: (info) =>
      host.markParked?.(info.taskId, getActiveRunId() ?? "", info.kind, info.until, {
        callId: info.callId,
        ...(info.detail ? { detail: info.detail } : {}),
      }),
    clear: (taskId, answered) => host.clearParked?.(taskId, answered),
  };
  const clientInputs = (
    api: ToolExecutionApi<import("@earendil-works/chord/json").JsonValue, import("@earendil-works/chord/json").JsonValue>,
    context: import("@earendil-works/chord/context").Context,
  ): ClientToolInputs => ({
    onInputRequired: (ev) => handleInputRequired(t, ev),
    onInputExpired: (inputId) => t.handleInputExpired(inputId),
    readAnswer: (inputId) => api.readSignal(HumanInputSignal, inputId, context),
    signalKey: (inputId) => HumanInputSignal.key(inputId),
  });
  const cancelClientInput = (inputId: string) => handleInputCancelled(t, inputId);
  // V2-L86: Pi validates the entire extension before enabled-tool filtering.
  // Match the first declaration used by approval and workflow dispatch.
  const custom = new Map<string, ToolRegistration>();
  for (const spec of cfg.tools ?? []) {
    if (custom.has(spec.name)) continue;
    custom.set(spec.name,
      defineTool({
        structuredOutputSchema: unknown(),
        name: spec.name,
        description: spec.description || `Custom tool ${spec.name}`,
        parameters: (spec.parameters && typeof spec.parameters === "object"
          ? spec.parameters
          : { type: "object", properties: {} }) as Record<string, unknown>,
        ...(spec.deferred ? { deferred: true as const } : {}),
        async execute(args, api, context) {
          const curCfg = host.getConfig();
          const runId = getActiveRunId() ?? `run_${api.conversationId}`;
          const origin = host.runOrigin?.(runId);
          const payload = { callId: api.callId, agentId: curCfg.id, runId, name: spec.name, args: args ?? {}, ...(origin ? { origin } : {}) };
          const webhookCtx = { env: host.env, tenantId: curCfg.tenantId, agentId: curCfg.id, runId, signal: context.abortSignal };
          if (spec.url && spec.async) {
            return executeAsyncWebhookTool({
              name: spec.name,
              api,
              context,
              marker: parkMarker,
              spec,
              mintCallback: async (expiresAtMs) => ({
                url: toolCallbackUrl(host.env, api.callId),
                token: await signToolCallbackToken(host.env, curCfg, { runId, callId: api.callId }, expiresAtMs),
              }),
              post: (callback) => callWebhookTool(spec, { ...payload, callback: { ...callback, method: "POST" } }, webhookCtx),
              format: structuredToolResult,
            });
          }
          if (spec.url) {
            return structuredToolResult(await executeWebhookTool(spec, payload, webhookCtx));
          }
          if (host.hasWebSocketTool(spec.name)) {
            return executeWebSocketTool({
              name: spec.name,
              args: (args ?? {}) as Record<string, unknown>,
              api,
              context,
              marker: parkMarker,
              hasSocket: (n) => host.hasWebSocketTool(n),
              dispatch: (n, a, callId, onSocket) => host.dispatchWebSocketTool(n, a, callId, onSocket),
              format: structuredToolResult,
            });
          }
          if (spec.client) {
            return executeClientTool({
              // Nested pi calls (parent/key) must return the value to the calling program.
              background: spec.background && api.taskId !== 0 && !api.callId.includes("/"),
              name: spec.name,
              args: (args ?? {}) as Record<string, unknown>,
              api,
              context,
              inputs: clientInputs(api, context),
              newInputId: () => `inp_${randomId("c", 8)}`,
              format: structuredToolResult,
            });
          }
          throw new Error(
            `Tool '${spec.name}' has no webhook url and no connected WebSocket client registered it`,
          );
        },
        async cancel(_args, api) {
          // A client-executed call parked on its input: the input goes with it.
          const inputId = (api.checkpoint as { inputId?: unknown } | undefined)?.inputId;
          if (typeof inputId === "string" && inputId) cancelClientInput(inputId);
        },
      }) as unknown as ToolRegistration,
    );
  }

  const workflows: ToolRegistration[] = [
    defineTool({
      structuredOutputSchema: unknown(),
      name: "run_workflow",
      description:
        "Execute a deterministic replay-cached workflow script with `wf.run`, `wf.map`, `wf.phase`, `wf.parallel`, `wf.agent`, `wf.bash`, `wf.commit`, `wf.sleep`, `wf.tool`, `wf.step`. Set `wait: false` to run in the background and receive a follow-up turn when it finishes. wf.run workers (including in wf.map) inherit the host repo on refs/heads/sub/<slug> at its committed head by default. Use branch: 'none' to opt out, or collect paths/globs with optional collectTo to copy files back by blob hash and return collected paths.",
      parameters: RUN_WORKFLOW_PARAMETERS,
      async execute(args) {
        if (!host.runWorkflow) {
          throw new Error("Workflow execution is not configured on this agent");
        }
        const res = await host.runWorkflow({
          code: args.code,
          input: args.input,
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
          ...(args.wait !== undefined ? { wait: args.wait } : {}),
          ...(args.name ? { name: args.name } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.phases ? { phases: args.phases } : {}),
          ...(args.budgetUsd !== undefined ? { budgetUsd: args.budgetUsd } : {}),
          ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
          ...(args.maxChildren !== undefined ? { maxChildren: args.maxChildren } : {}),
        });
        return structuredToolResult(res);
      },
    }) as unknown as ToolRegistration,
    defineTool({
      structuredOutputSchema: unknown(),
      name: "get_workflow",
      description: "Read the current status, phases, cost, and result of a workflow started on this agent.",
      parameters: obj({
        workflowId: str({ description: "Workflow ID returned by `run_workflow`" }),
      }),
      async execute(args) {
        if (!host.getWorkflow) {
          throw new Error("Workflow inspection is not configured on this agent");
        }
        const res = await host.getWorkflow(args.workflowId);
        return structuredToolResult(res);
      },
    }) as unknown as ToolRegistration,
    defineTool({
      structuredOutputSchema: unknown(),
      name: "stop_workflow",
      description: "Stop a running or idle workflow started on this agent.",
      parameters: obj({
        workflowId: str({ description: "Workflow ID returned by `run_workflow`" }),
      }),
      async execute(args) {
        if (!host.cancelWorkflow) {
          throw new Error("Workflow cancellation is not configured on this agent");
        }
        const res = await host.cancelWorkflow(args.workflowId);
        return structuredToolResult(res);
      },
    }) as unknown as ToolRegistration,
  ];

  const unclaimed = (tool: ToolRegistration) => !custom.has(tool.name);
  return defineExtension({
    name: "camelrun-custom-and-web",
    tools: [...web.filter(unclaimed), ...custom.values(), ...workflows.filter(unclaimed)],
  });
}

/** Next alarm timestamp for `delegate_slots` maintenance (null when no slot rows exist). */
export function delegateSlotsDueAt(sql: SqlStorage, cfg: AgentConfig, now: number): number | null {
  if (sql.exec(`SELECT 1 FROM delegate_slots LIMIT 1`).toArray().length === 0) return null;
  if (sql.exec(`SELECT 1 FROM delegate_slots WHERE expires_at <= ?1 LIMIT 1`, now).toArray().length > 0) {
    return now;
  }
  const hasWaiting =
    sql.exec(`SELECT 1 FROM delegate_slots WHERE state = 'waiting' LIMIT 1`).toArray().length > 0;
  if (hasWaiting) {
    const active =
      sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delegate_slots WHERE state IN ('running', 'promoting')`)
        .one()?.n ?? 0;
    if (active < resolveDelegateMaxParallel(cfg)) return now;
  }
  const earliest = sql
    .exec<{ due: number | null }>(`SELECT MIN(expires_at) AS due FROM delegate_slots`)
    .one()?.due;
  return earliest !== null && earliest !== undefined ? Math.max(now + 1_000, earliest) : null;
}

/**
 * Promotes queued `delegate_slots` waiters whenever running capacity is below `delegate.maxParallel`.
 *
 * Uses a 3-state transition (`waiting` -> `promoting` -> `running`) so:
 * - Synchronous standalone workflow waiters (`task_id = 0`) are woken immediately and marked `running`.
 * - Durable pi-task waiters (`task_id > 0`) stay `promoting` until `deliverSignal` succeeds: if delivery throws
 *   (or the isolate evicts mid-delivery), the slot reverts to `waiting` and the alarm retries instead of wedging
 *   for 6 hours. If pi answers `closed` or `invalid`, the dead slot is deleted and the next waiter is promoted.
 */
export async function promoteWaitingDelegateSlots(t: Engine): Promise<void> {
  const sql = t.host.ctx.storage.sql;
  const maxParallel = resolveDelegateMaxParallel(t.host.readConfigOrNull() ?? undefined);
  let needAlarm = false;

  for (;;) {
    const toWake: Array<{ slotId: string; taskId: number }> = [];
    t.host.ctx.storage.transactionSync(() => {
      const now = Date.now();
      sql.exec(`DELETE FROM delegate_slots WHERE expires_at <= ?1`, now);
      let active =
        sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delegate_slots WHERE state IN ('running', 'promoting')`)
          .one()?.n ?? 0;
      while (active < maxParallel) {
        const next = sql
          .exec<{ slot_id: string; task_id: number }>(
            `SELECT slot_id, task_id FROM delegate_slots WHERE state = 'waiting' ORDER BY created_at ASC, rowid ASC LIMIT 1`,
          )
          .toArray()[0];
        if (!next) break;
        sql.exec(`UPDATE delegate_slots SET state = 'promoting' WHERE slot_id = ?1`, next.slot_id);
        toWake.push({ slotId: next.slot_id, taskId: next.task_id });
        active++;
      }
    });
    if (toWake.length === 0) break;

    const piWakes: Array<{ slotId: string; taskId: number }> = [];
    let freedAny = false;
    for (const wake of toWake) {
      if (wake.taskId === 0) {
        try {
          const res = await t.host.deliverWorkflowDelegateSlot?.(wake.slotId);
          if (res === "closed" || res === "not_found") {
            sql.exec(`DELETE FROM delegate_slots WHERE slot_id = ?1`, wake.slotId);
            freedAny = true;
          } else if (res === "delivered") {
            sql.exec(
              `UPDATE delegate_slots SET state = 'running' WHERE slot_id = ?1 AND state = 'promoting'`,
              wake.slotId,
            );
          } else {
            sql.exec(`DELETE FROM delegate_slots WHERE slot_id = ?1`, wake.slotId);
            freedAny = true;
          }
        } catch {
          sql.exec(
            `UPDATE delegate_slots SET state = 'waiting' WHERE slot_id = ?1 AND state = 'promoting'`,
            wake.slotId,
          );
          needAlarm = true;
        }
      } else {
        piWakes.push(wake);
      }
    }
    if (piWakes.length === 0) {
      if (!freedAny) break;
      continue;
    }
    for (const wake of piWakes) {
      try {
        const res = await t.deliverSignal(wake.taskId, DelegateSlotAvailable, wake.slotId, {
          slotId: wake.slotId,
          at: Date.now(),
        });
        if (res === "closed" || res === "invalid") {
          sql.exec(`DELETE FROM delegate_slots WHERE slot_id = ?1`, wake.slotId);
          freedAny = true;
        } else {
          sql.exec(
            `UPDATE delegate_slots SET state = 'running' WHERE slot_id = ?1 AND state = 'promoting'`,
            wake.slotId,
          );
        }
      } catch {
        // Revert to waiting so the next alarm tick retries promotion rather than wedging the slot for 6 hours.
        sql.exec(
          `UPDATE delegate_slots SET state = 'waiting' WHERE slot_id = ?1 AND state = 'promoting'`,
          wake.slotId,
        );
        needAlarm = true;
      }
    }
    if (!freedAny) break;
  }

  if (needAlarm) {
    await t.host.scheduleNextAlarm().catch(() => {});
  }
}

// Host globals cannot park for tool approval. Keep approval-required requests on the tool path.
function buildCodemodeFetch(t: Engine) {
  return fetchGlobals(async signal => {
    const cfg = t.host.getConfig();
    const access = await currentWebAccess(t, cfg);
    if (approvalListMatches(cfg.approvalRequired, "web_fetch") || !access.tools.includes("web_fetch")) {
      throw new Error("Use tools.web_fetch for this agent");
    }
    const webTools = cfg.webTools?.fetch;
    const scrapeTools = access.order.length && !restricted({ network: cfg.network, webTools })
      ? access.tools.filter(n => n !== "web_search") : undefined;
    return { signal, network: cfg.network, webTools, ...(scrapeTools?.length ? { scrapeTools } : {}) };
  }, id => recordFreeWebTool(t, "web_fetch", "direct", id, toolTracker(t)));
}

export function buildCodemodeFsGlobals(t: Engine): CodemodeGlobal[] {
  return createCodemodeFsGlobals({
    writeFile: t.writeFile ??= createFileWriter(),
    tmpEntries: t.tmpEntries,
    hasLiveVmSession: () => hasLiveVmSession(t),
    ...(t.host.ensureAgentLineage ? { ensureLineage: () => t.host.ensureAgentLineage!() } : {}),
    env: t.host.env,
    getConfig: () => t.host.getConfig(),
    ensureAgentRepository: () => t.host.ensureAgentRepository(),
    onFilesChanged: (files) => recordFilesChanged(t, files),
    onRepoCommit: (tenantId, repoId, commit) => updateRepoCommit(t, tenantId, repoId, commit),
  });
}

function buildCodemodeDecision(t: Engine): CodemodeGlobal {
  return {
    name: "camelrun.decide",
    async execute(request, _api, context) {
      const cfg = t.host.getConfig();
      const tracker = getOrRehydrateActiveTracker(t);
      if (!tracker) throw new Error("A decision requires an active run");
      if (tracker.spendLimitUsd !== null && runSpendUsd(tracker) >= 2 * tracker.spendLimitUsd) {
        throw new ApiError(402, "spend_limit_exceeded", "Run spend limit exceeded");
      }
      const result = await runCodemodeDecision(t.host.env, cfg.tenantId, request, tracker.billingKeyScope,
        tracker.actor, context.abortSignal, (_model, cost) => {
          // Already settled by decisions. Count toward the run limit without charging twice.
          tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + cost).toFixed(8));
          persistTrackerProgress(t, tracker);
        });
      return JSON.parse(JSON.stringify(result));
    },
  };
}

function buildCodemodeExtraction(t: Engine): CodemodeGlobal {
  return {
    name: "camelrun.extract",
    async execute(args, _api, context) {
      const tracker = getOrRehydrateActiveTracker(t);
      if (tracker && tracker.spendLimitUsd !== null && runSpendUsd(tracker) >= 2 * tracker.spendLimitUsd) {
        throw new ApiError(402, "spend_limit_exceeded", "Run spend limit exceeded");
      }
      const result = await runExtraction(t.host.env, t.host.getConfig().tenantId, args, {
        signal: context.abortSignal,
        actor: tracker?.actor,
        waitUntil: work => t.host.ctx.waitUntil(trackBillingWork(t, work)),
        onCost(usd) {
          // MONEY: already settled separately. Count against the run without charging it again.
          if (!tracker) return;
          tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + usd).toFixed(8));
          persistTrackerProgress(t, tracker);
        },
      });
      return JSON.parse(JSON.stringify(result));
    },
  };
}

export async function ensureExtensionsInstalled(t: Engine, cfg: AgentConfig): Promise<void> {
  const snap = t.registry.snapshot();

  if (!snap.extension("camelrun-provider-request")) {
    t.registry.install(
      createProviderRequestExtension({
        firstOutput: () => firstOutputCallback(t),
        getOutputSchema: () => getOrRehydrateActiveTracker(t)?.outputSchema ?? null,
      }),
    );
  }

  // Before the graders: `onYield` takes the first result, and an empty answer at the output limit is not one to grade.
  if (!snap.extension("camelrun-degenerate-tool-guard")) t.registry.install(createDegenerateToolGuardExtension());
  if (!snap.extension("camelrun-length-guard")) {
    t.registry.install(
      createCamelRunLengthGuardExtension({
        onContinue: (ev) => {
          const runId = getOrRehydrateActiveTracker(t)?.runId;
          if (runId) t.host.recordAndBroadcastEvent(runId, "output_limit_continued", { runId, ...ev });
        },
      }),
    );
  }

  if (!snap.extension("camelrun-output-grader")) {
    t.registry.install(
      createCamelRunOutputGraderExtension({
        getGradingConfig: () => {
          const tracker = getOrRehydrateActiveTracker(t);
          if (!tracker?.outputSchema) return null;
          return {
            schema: tracker.outputSchema,
            maxRetries: normalizeOutputSchemaRetries(tracker.outputSchemaRetries),
          };
        },
        onGraded: (ev) => {
          const runId = getOrRehydrateActiveTracker(t)?.runId;
          if (runId) t.host.recordAndBroadcastEvent(runId, "output_graded", { runId, ...ev });
        },
      }),
    );
  }

  if (!snap.extension("camelrun-outcome-grader")) {
    t.registry.install(
      createCamelRunOutcomeGraderExtension({
        getOutcome: () => {
          const tracker = getOrRehydrateActiveTracker(t);
          const outcome = tracker ? readRunOutcome(t.host.ctx.storage.sql, tracker.runId) : null;
          return tracker && outcome ? { runId: tracker.runId, spec: outcome } : null;
        },
        onEvaluation: (runId: string, evaluation: OutcomeEvaluation) => {
          recordOutcomeEvaluation(t.host.ctx.storage.sql, runId, evaluation);
          t.host.recordAndBroadcastEvent(runId, "outcome_evaluation", { runId, ...evaluation });
        },
        onResponse: (message, api, responseIndex) => trackBillingWork(t, t.handleBillingUsage({
          ...buildBillingUsageEvent(message, api, "response"), responseIndex,
        })),
      }),
    );
  }

  // Pi commits a tool round as the answer only if every call requests termination.
  // A nested call cannot terminate the outer program.
  if (cfg.handoffTools?.length && !snap.extension("camelrun-handoff")) {
    const names = new Set(cfg.handoffTools);
    t.registry.install(defineExtension({
      name: "camelrun-handoff",
      hooks: [hook(ToolTask, {
        afterTool(call, result) {
          if (!call.parent && names.has(call.name) && !result.isError && !result.diagnostics?.some(d => d.severity === "error")) {
            return { ...result, control: { ...result.control, terminate: true } };
          }
        },
      })],
    }));
  }

  if (!snap.extension("camelrun-billing")) {
    t.registry.install(
      createCamelRunBillingExtension({
        onTool(callId, name, ok) {
          try {
            const tracker = toolTracker(t);
            if (tracker?.otel) captureTool(t.host.ctx.storage.sql, tracker.runId, { callId, name, ok });
          } catch {
            console.warn({ event: "otel_tool_tracker_unavailable" });
          }
        },
        getSpendLimitUsd: () => {
          const limit = getOrRehydrateActiveTracker(t)?.spendLimitUsd;
          return limit === null || limit === undefined ? undefined : limit;
        },
        getSpentUsd: async () => {
          const tracker = getOrRehydrateActiveTracker(t);
          if (tracker?.generationSpend) await refreshGenerationSpend(t.host.env, t.host.getConfig().tenantId, tracker.generationSpend);
          if (tracker) accrueTrackerAgentTime(tracker);
          return tracker ? runSpendUsd(tracker) : 0;
        },
        getRunOutputLimits: () => {
          const tracker = getOrRehydrateActiveTracker(t);
          if (tracker) return { maxOutputTokens: tracker.runLimits.maxOutputTokens, outputTokens: tracker.usage.outputTokens };
        },
        getMaxIdenticalToolCalls: () => getOrRehydrateActiveTracker(t)?.runLimits.maxIdenticalToolCalls,
        onRunLimitExceeded: ({ code, message }) => {
          const tracker = getOrRehydrateActiveTracker(t);
          if (tracker) {
            tracker.limitError = { code, message };
            persistTrackerProgress(t, tracker);
          }
        },
        onSpendLimitExceeded: (ev) => {
          const tracker = getOrRehydrateActiveTracker(t);
          if (tracker) {
            tracker.spendLimitError = {
              code: "spend_limit_exceeded",
              message: `Run spend limit exceeded ($${ev.spentUsd.toFixed(6)} >= $${ev.spendLimitUsd.toFixed(6)})`,
            };
          }
        },
        abortTask: async (taskId) => {
          const pi = await t.harness.pi();
          await pi.abortTask(taskId as TaskId, BG).catch(() => {});
        },
        standaloneCompactionBilling: async (provider, modelId) => {
          if (getOrRehydrateActiveTracker(t)) return undefined;
          return { isByok: await t.currentModels!.usesTenantKey(provider, modelId) };
        },
        onUsageRecorded: (ev) => trackBillingWork(t, t.handleBillingUsage(ev)),
        // With the history builtin, a summary says the turns it replaced stay searchable, and names some of them.
        compactionHint: (entries) =>
          t.historyEnabled() ? compactionHistoryHint(docsFromEntries(entries, new Map(), null).docs) : undefined,
        onCompactionFailed: (ev) => {
          // Read by idle and manual compaction right after their task; a run's own compactions are never read.
          if (t.failedCompactions.size >= 32) t.failedCompactions.delete(t.failedCompactions.keys().next().value!);
          t.failedCompactions.set(ev.taskId, { reason: ev.reason, message: ev.message });
        },
      }),
    );
  }

  const mediaBucket = requireProductionBinding(t.host.env, "MEDIA_BUCKET", t.host.env.MEDIA_BUCKET)
    ? abuseMeteredBucket(t.host.env, cfg.tenantId, t.host.env.MEDIA_BUCKET!)
    : undefined;
  const imageProcessor = createCloudflareImageProcessor(t.host.env.IMAGES);
  const codemodeAttachmentStore = sqlAttachmentStore(t.host.ctx.storage.sql);

  // Install before camelrun-human so nested calls inside codemode are persisted before approval hooks can park them.
  // INVARIANT: never register wrapTool / wraps targeting "codemode" — pi-durable rejects outer parks on wrapped tools (invalid_park).
  if (!snap.extension("pi.codemode") && !snap.extension("codemode")) {
    const helpers = [buildCodemodeDecision(t), buildCodemodeExtraction(t)];
    t.registry.install(
      createCamelRunCodemodeExtension({
        env: t.host.env,
        shouldParkNestedCall: call => t.longMcpCalls.shouldPark(call),
        instanceName: () => `${t.host.getConfig().id}:root`,
        models: false,
        globals: () => {
          const current = t.host.getConfig();
          const files = current.builtins.includes("files") ? buildCodemodeFsGlobals(t) : [];
          const web = t.webToolsEnabled?.includes("web_fetch") && !approvalListMatches(current.approvalRequired, "web_fetch")
            ? buildCodemodeFetch(t) : [];
          return [...files, ...web, ...helpers.filter(helper => builtinAllowed(current, helper.name))];
        },
      }),
    );
  }
  if (!snap.extension("camelrun-codemode-attachments")) {
    t.registry.install(
      createCodemodeAttachmentsExtension({
        tenantId: cfg.tenantId,
        bucket: mediaBucket,
        store: codemodeAttachmentStore,
        nestedCalls: sqlNestedCallStore(t.host.ctx.storage.sql),
        imageProcessor,
        getImageLimits: () => {
          const cur = t.host.readConfigOrNull() ?? cfg;
          const ref = parsePiModelRef(cur.model, t.host.env);
          return imageLimits(t.currentModels?.getModel(ref.provider, ref.modelId));
        },
        attachOnTopLevel: false,
      }),
    );
  }

  if (!snap.extension("camelrun-human")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunHumanExtension({
          approvalSummary: name => t.host.readConfigOrNull()?.tools?.find(tool => tool.name === name)?.approvalSummary,
          requiresApproval: (toolName) => {
            const curCfg = t.host.readConfigOrNull();
            const custom = curCfg?.tools?.find((t) => t.name === toolName);
            // A client-executed tool is answered by the client, which is its own decision: it never asks twice.
            if (custom?.client && !custom.url) return Boolean(custom.requiresApproval);
            return Boolean(custom?.requiresApproval) || approvalListMatches(curCfg?.approvalRequired, toolName);
          },
          onInputRequired: (ev) => handleInputRequired(t, ev),
          onInputCancelled: (inputId) => handleInputCancelled(t, inputId),
          onInputExpired: (inputId) => t.handleInputExpired(inputId),
        }),
      ),
    );
  }

  // Check only explicit child refs. Start alongside the file operation, never park or poll for completion.
  const runningChild = async (at: string) => {
    const branch = at.startsWith("sub/") ? "refs/heads/" + at : at;
    if (!branch.startsWith("refs/heads/sub/")) return;
    const parent = t.host.getConfig();
    if (!parent.repoId || branch === parent.branch) return;
    const matches = t.host.ctx.storage.sql.exec<{ id: string; child_agent_id: string }>(
      `SELECT id, child_agent_id, MAX(rowid) FROM children WHERE branch = ? AND status != 'archived'
       GROUP BY child_agent_id ORDER BY MAX(rowid) DESC`, branch,
    ).toArray();
    for (const child of matches) {
      const state = await childWorkspace(t.host.env, child.child_agent_id).catch(() => undefined);
      if (state?.activeRunId && state.repoId === parent.repoId && state.branch === branch) return child.id;
    }
  };

  if (!snap.extension("coding")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunCodingExtension({
          images: t.host.env.IMAGES,
          runningChild,
          envAt: (at, onReadCommit) => createCamelFsExecutionEnv({ ...executionEnvOptions(t), at, onReadCommit }),
        }),
      ),
    );
  }

  if (!snap.extension("camelrun-repo")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunRepoExtension({
          runningChild,
          tmpEntries: t.tmpEntries,
          hasLiveVmSession: () => hasLiveVmSession(t),
          ...(t.host.ensureAgentLineage ? { ensureLineage: () => t.host.ensureAgentLineage!() } : {}),
          env: t.host.env,
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          ensureRepo: () => t.host.ensureAgentRepository(),
          getWorkspaceAccess: () => t.host.getConfig().workspace,
          onFilesChanged: (files) => recordFilesChanged(t, files),
          onRepoCommit: (repoId, commit) => updateRepoCommit(t, cfg.tenantId, repoId, commit),
        }),
      ),
    );
  }

  if (!snap.extension("camelrun-skills")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunSkillsExtension({
          env: t.host.env,
          tenantId: cfg.tenantId,
          getResolvedSkills: () => getResolvedSkills(t),
        }),
      ),
    );
  }

  if (cfg.builtins.includes("telemetry") && !snap.extension("camelrun-telemetry")) {
    t.registry.install(telemetryExtension(t.host.env, () => t.host.getConfig()));
  }

  if (!snap.extension("camelrun-history")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunHistoryExtension({
          promptLine: () => {
            const cfg = t.host.readConfigOrNull();
            return (t.historyEnabled() || (cfg?.historyStores?.length ?? 0) > 0) && Boolean(cfg) && !sendsInstructionsVerbatim(cfg!);
          },
          prepare: () => prepareHistoryIndex(t),
          env: t.host.env,
          getHistoryStores: () => t.host.readConfigOrNull()?.historyStores ?? [],
          getContext: () => {
            const cur = t.host.getConfig();
            return { tenantId: cur.tenantId, agentId: cur.id };
          },
        }),
      ),
    );
  }

  if (!snap.extension("camelrun-memory")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunMemoryExtension({
          env: t.host.env,
          getBindings: () => t.host.readConfigOrNull()?.memoryStores ?? [],
          getContext: () => {
            const cur = t.host.getConfig();
            return {
              tenantId: cur.tenantId,
              agentId: cur.id,
              ...(cur.key.startsWith("cma_") ? { sessionId: cur.key.slice("cma_".length) } : {}),
            };
          },
          promptLine: () => {
            const cur = t.host.readConfigOrNull();
            return Boolean(cur && (cur.memoryStores?.length ?? 0) > 0 && !sendsInstructionsVerbatim(cur));
          },
          ...(t.host.onMemoryToolMutation ? { onMemoryMutation: (m) => t.host.onMemoryToolMutation!(m) } : {}),
        }),
      ),
    );
  }

  if (!snap.extension("camelrun-memory-file")) {
    // After a dream wrote /workspace/MEMORY.md, one constant line says so (prompt-cache stable), when the agent has
    // a tool that can read it.
    t.registry.install(
      defineExtension({
        name: "camelrun-memory-file",
        sections: [
          section(
            "memory_file",
            async () => {
              const builtins = t.host.readConfigOrNull()?.builtins ?? [];
              const canRead = builtins.includes("files") || builtins.includes("bash") || builtins.includes("codemode");
              return canRead && t.memoryFileWritten() ? MEMORY_FILE_PROMPT_LINE : undefined;
            },
            { tag: false },
          ),
        ],
      }),
    );
  }

  if (!snap.extension("camelrun-browser")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunBrowserExtension({
          env: t.host.env,
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          ensureRepo: () => t.host.ensureAgentRepository(),
          getWorkspaceAccess: () => t.host.getConfig().workspace,
          onFilesChanged: (files) => recordFilesChanged(t, files),
          onRepoCommit: (repoId, commit) => updateRepoCommit(t, cfg.tenantId, repoId, commit),
          onBrowserUsage: (usage, callId, response) => recordBrowserUsage(t, usage, callId, response),
          getBrowserProvider: () => browserProviderFor(t, t.host.getConfig()),
          sessions: {
            getManager: () => t.browserSessions(),
            getRunId: () => toolTracker(t)?.runId ?? null,
          },
        }),
      ),
    );
  }

  if (!snap.extension("camelrun-channel")) {
    t.registry.install(
      applyCodemodeCallers(
        createChannelToolExtension({
          env: t.host.env,
          getConfig: () => t.host.getConfig(),
          getRunId: () => getOrRehydrateActiveTracker(t)?.runId ?? "",
          ensureRepo: () => t.host.ensureAgentRepository(),
        }),
      ),
    );
  }

  if (!snap.extension("camelrun-delegate")) {
    const sql = t.host.ctx.storage.sql;
    const releaseDelegateSlot = (slotId: string): void => {
      sql.exec(`DELETE FROM delegate_slots WHERE slot_id = ?1`, slotId);
      // Synchronous standalone (`task_id = 0`) promotions run before the first await; async pi-task wakes run under waitUntil.
      const work = promoteWaitingDelegateSlots(t).catch(() => undefined);
      t.host.ctx.waitUntil(work);
    };
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunDelegateExtension({
        env: t.host.env,
        getConfig: () => childParentConfig(t),
        getRunId: () => getOrRehydrateActiveTracker(t)?.runId ?? "",
        onPark: ({ taskId, kind, until }) => {
          // Standalone workflow tool calls (`taskId === 0`) are not pi tasks and must not write `parked_waits`.
          if (taskId <= 0) return;
          const runId = getOrRehydrateActiveTracker(t)?.runId;
          if (runId) t.host.markParked?.(taskId, runId, kind, until);
        },
        onUnpark: (taskId) => {
          if (taskId <= 0) return;
          t.host.clearParked?.(taskId);
        },
        acquireDelegateSlot: ({ slotId, taskId, maxParallel, expiresAt }) =>
          t.host.ctx.storage.transactionSync(() => {
            const now = Date.now();
            sql.exec(`DELETE FROM delegate_slots WHERE expires_at <= ?1`, now);
            const existing = sql
              .exec<{ state: string }>(`SELECT state FROM delegate_slots WHERE slot_id = ?1 LIMIT 1`, slotId)
              .toArray()[0];
            if (existing?.state === "running" || existing?.state === "promoting") {
              sql.exec(
                `UPDATE delegate_slots SET task_id = ?2, state = 'running', expires_at = ?3 WHERE slot_id = ?1`,
                slotId,
                taskId,
                expiresAt,
              );
              return true;
            }
            const active =
              sql
                .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delegate_slots WHERE state IN ('running', 'promoting')`)
                .one()?.n ?? 0;
            if (active < maxParallel) {
              sql.exec(
                `INSERT INTO delegate_slots (slot_id, task_id, state, created_at, expires_at)
                   VALUES (?1, ?2, 'running', ?3, ?4)
                   ON CONFLICT(slot_id) DO UPDATE SET task_id = excluded.task_id, state = 'running', expires_at = excluded.expires_at`,
                slotId,
                taskId,
                now,
                expiresAt,
              );
              return true;
            }
            sql.exec(
              `INSERT INTO delegate_slots (slot_id, task_id, state, created_at, expires_at)
                 VALUES (?1, ?2, 'waiting', ?3, ?4)
                 ON CONFLICT(slot_id) DO UPDATE SET task_id = excluded.task_id, expires_at = excluded.expires_at`,
              slotId,
              taskId,
              now,
              expiresAt,
            );
            return false;
          }),
        releaseDelegateSlot,
        // Real spend only (#1511): reservations an older version persisted in the tracker still load, but no longer
        // count against the budget a child is handed.
        getRunBudgetUsd: () => {
          const tracker = getOrRehydrateActiveTracker(t);
          if (!tracker) return undefined;
          const limit = tracker.spendLimitUsd;
          if (limit === null || !Number.isFinite(limit) || limit < 0) return undefined;
          return { limitUsd: limit, spentUsd: runSpendUsd(tracker) };
        },
        listRunningChildAgentIds: () => {
          const runId = getOrRehydrateActiveTracker(t)?.runId;
          if (!runId) return [];
          return sql
            .exec<{ child_agent_id: string }>(
              `SELECT DISTINCT child_agent_id FROM children WHERE parent_run_id = ?1 AND status = 'running'`,
              runId,
            )
            .toArray()
            .map((row) => row.child_agent_id);
        },
        recordDelegatedSpendUsd: (costUsd, childRunId, opts) => {
          if (!Number.isFinite(costUsd) || costUsd < 0) return;
          const tracker = getOrRehydrateActiveTracker(t);
          if (!tracker) return;
          const roundedCost = Number(costUsd.toFixed(8));
          let changed = false;
          if (childRunId) {
            const prev = tracker.delegatedRunCosts[childRunId] ?? 0;
            const delta = roundedCost > prev ? Number((roundedCost - prev).toFixed(8)) : 0;
            if (delta > 0) {
              tracker.delegatedRunCosts[childRunId] = roundedCost;
              tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + delta).toFixed(8));
              changed = true;
            }
            if (opts?.terminal) {
              if (childRunId in tracker.reservedDelegatedCosts) {
                delete tracker.reservedDelegatedCosts[childRunId];
                changed = true;
              }
            } else if (delta > 0 && childRunId in tracker.reservedDelegatedCosts) {
              const prevReserved = tracker.reservedDelegatedCosts[childRunId] ?? 0;
              const nextReserved = Number(Math.max(0, prevReserved - delta).toFixed(8));
              if (nextReserved > 0) {
                tracker.reservedDelegatedCosts[childRunId] = nextReserved;
              } else {
                delete tracker.reservedDelegatedCosts[childRunId];
              }
              changed = true;
            }
          } else if (roundedCost > 0) {
            tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + roundedCost).toFixed(8));
            changed = true;
          }
          if (changed) {
            persistTrackerProgress(t, tracker);
          }
        },
        // V2-L55. A handle's result changes on wait and send_message. Keep the launching run immutable.
        recordChildRun: (parentRunId, handleId, runId, agentId) => {
          if (!parentRunId) return;
          const link = sql.exec("INSERT OR IGNORE INTO child_runs (run_id, parent_run_id, handle_id) VALUES (?, ?, ?)", runId, parentRunId, handleId);
          // A launch RPC can return after abort took its snapshot.
          if (link.rowsWritten && (t.activeTracker?.runId === parentRunId ? t.activeTracker.aborted :
            sql.exec("SELECT 1 FROM runs WHERE id = ? AND status = 'cancelled'", parentRunId).toArray().length)) {
            t.host.ctx.waitUntil(cancelChildRun(t.host.env, t.host.getConfig().tenantId, agentId, runId));
          }
        },
        recordChildAgent: (entry) => {
          const isNew = sql.exec(`SELECT 1 FROM children WHERE id = ?1`, entry.id).toArray().length === 0;
          if (isNew) raiseCmaThreadCreated(t, entry.id);
          sql.exec(
            `INSERT INTO children (id, child_agent_id, child_agent_key, parent_run_id, status, result_json, branch)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
               ON CONFLICT(id) DO UPDATE SET status = excluded.status, result_json = excluded.result_json,
                 branch = coalesce(excluded.branch, children.branch)`,
            entry.id,
            entry.childAgentId,
            entry.childAgentKey,
            entry.parentRunId,
            entry.status,
            JSON.stringify(entry.result ?? null),
            entry.branch ?? null,
          );
        },
        getChildAgent: (idOrAgentId) => {
          const r = sql
            .exec<{
              id: string;
              child_agent_id: string;
              child_agent_key: string;
              branch: string | null;
              status: string;
              result_json: string | null;
            }>(
              `SELECT * FROM children WHERE id = ?1 OR child_agent_id = ?1 OR child_agent_key = ?1 ORDER BY rowid DESC LIMIT 1`,
              idOrAgentId,
            )
            .toArray()[0];
          return r
            ? {
                id: r.id,
                childAgentId: r.child_agent_id,
                childAgentKey: r.child_agent_key,
                branch: r.branch ?? undefined,
                status: r.status,
                result: r.result_json ? JSON.parse(r.result_json) : null,
              }
            : null;
        },
      }),
      ),
    );
  }

  if (!snap.extension("camelrun-swarm")) {
    t.registry.install(
      applyCodemodeCallers(
        createCamelRunSwarmExtension({
          env: t.host.env,
          getConfig: () => childParentConfig(t),
          getRunId: () => getOrRehydrateActiveTracker(t)?.runId ?? "",
          getRunBudgetUsd: () => {
            const tracker = getOrRehydrateActiveTracker(t);
            if (!tracker) return undefined;
            const limit = tracker.spendLimitUsd;
            if (limit === null || !Number.isFinite(limit) || limit < 0) return undefined;
            return { limitUsd: limit, spentUsd: runSpendUsd(tracker) };
          },
          recordSwarmSpendUsd: (costUsd, swarmId) => {
            if (!Number.isFinite(costUsd) || costUsd <= 0) return;
            const tracker = getOrRehydrateActiveTracker(t);
            if (!tracker) return;
            const key = `swarm:${swarmId}`;
            const roundedCost = Number(costUsd.toFixed(8));
            const prev = tracker.delegatedRunCosts[key] ?? 0;
            const delta = roundedCost > prev ? Number((roundedCost - prev).toFixed(8)) : 0;
            if (delta > 0) {
              tracker.delegatedRunCosts[key] = roundedCost;
              tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + delta).toFixed(8));
              persistTrackerProgress(t, tracker);
            }
          },
        }),
      ),
    );
  }

  if (!snap.extension("tool-search")) {
    t.registry.install(createToolSearchExtension());
  }

  // V2-L67. Deletion needs parked tools' cancel hooks, but no web provider lookup.
  const noWebGrant = (cfg.parentAgentId || sendsInstructionsVerbatim(cfg)) && !cfg.builtins.some(name => name.startsWith("web_"));
  t.webToolsEnabled = t.host.isDestroying() || noWebGrant || cfg.webProviders?.enabled === false || cfg.builtinTools?.every(name => !name.startsWith("web_"))
    ? [] : (await currentWebAccess(t, cfg)).tools;
  // The web tools' descriptions name their domain lists: a change to those reinstalls the extension too.
  const customFp = JSON.stringify([cfg.tools ?? [], cfg.webTools ?? null]);
  if (customFp !== t.installedCustomFingerprint || !snap.extension("camelrun-custom-and-web")) {
    t.registry.install(applyCodemodeCallers(buildCustomAndWebExtension(t, cfg), directCustomToolNames(cfg)));
    t.installedCustomFingerprint = customFp;
  }

  // Install placeholder MCP extension without eager network discovery (callers like camel-bots
  // upsert agents before activating signed MCP ACLs). Real MCP discovery happens lazily in
  // `ensureMcpExtensionReady()` right before `executeRun` or `respondToInput`, and again in
  // `restoreMcpToolsBeforeResume()` when an in-flight run reopens after eviction.
  if (!snap.extension("camelrun-mcp")) {
    t.registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
  }
  // Hooks run in install order: fit every tool result's images to the model's limits before
  // camelrun-image-storage moves them to R2, then attach pre-persisted nested codemode images after storage.
  if (!snap.extension("fit-images")) {
    t.registry.install(createFitImagesExtension(imageProcessor));
  }
  if (!snap.extension("camelrun-image-storage")) {
    t.registry.install(createCamelRunImageStorageExtension(cfg.tenantId, mediaBucket));
  }
  if (!snap.extension("camelrun-codemode-attach-output")) {
    t.registry.install(createCodemodeAttachOutputExtension({ store: codemodeAttachmentStore, mcpTools: t.mcpToolMeta }));
  }
  if (t.obsCapture && !snap.extension("camelrun-observability")) {
    t.registry.install(createCamelRunObservabilityExtension(t.obsCapture));
  }
  // The output limit and the answer headroom under it, for an adaptive-thinking Claude model at xhigh or max
  // (output-headroom.ts). Facade agents get it too: camelRun, not their system prompt, sets the request's max_tokens.
  if (!snap.extension("camelrun-output-headroom")) {
    t.registry.install(outputHeadroomExtension((ref) => t.currentModels?.getModel(ref.provider, ref.modelId)));
  }
  // Last, so a facade agent's verbatim system prompt keeps the place pi gives `instructions`: after every other section.
  if (!snap.extension("camelrun-system-prompt")) {
    t.registry.install(systemPromptExtension(() => t.host.readConfigOrNull(), () => readReusedGitHubRepos(t.host.ctx.storage.sql)));
  }
}

/** T5: an image the model did not get is a visible run event, not only text in the request. */
export function warnImagesOmitted(t: Engine, reasons: string[]): void {
  const runId = t.activeTracker?.runId;
  if (!runId) return;
  t.host.recordAndBroadcastEvent(runId, "run_warning", {
    runId,
    code: "image_omitted",
    message: `${reasons.length} image${reasons.length === 1 ? "" : "s"} left out of the model request: ${[...new Set(reasons)].join("; ")}`,
  });
}

export async function ensureMcpExtensionReady(t: Engine, cfg: AgentConfig, signal?: AbortSignal): Promise<void> {
  const deferByDefault = true;
  // A warm tool closes over its agent config. Drop it when a credential is detached or rebound.
  const servers = cfg.mcpServers ?? [];
  const bindings = servers.some(s => s.auth?.type === "credential") ? [cfg.egressSecrets, cfg.network] : undefined;
  const mcpFp = JSON.stringify({ servers, deferByDefault, bindings });
  if (mcpFp === t.installedMcpFingerprint) return;
  // Installed MCP tools hold the server, URL, headers and tool lists they were discovered with. When any of those
  // changed, drop them before discovering again: a server that was removed or changed is never called through its
  // earlier tools, and one whose discovery now fails simply has no tools this run (with the run_warning below).
  if (mcpFp !== t.mcpToolsFingerprint) {
    t.registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
    t.mcpToolMeta.clear();
    t.mcpToolsFingerprint = mcpFp;
    t.installedMcpFingerprint = "";
  }
  if ((cfg.mcpServers ?? []).length > 0) {
    let hadDiscoveryError = false;
    const unreachable: Array<{ name: string; error: string; code?: string }> = [];
    let discoveredMeta: import("../lib/mcp-tasks.ts").DiscoveredMcpToolMeta[] = [];
    const mcpExt = await createCamelRunMcpExtension({
      env: t.host.env,
      agent: cfg,
      onLongCall(taskId, timeoutMs) {
        const tracker = toolTracker(t);
        if (!tracker) return;
        const until = Date.now() + timeoutMs;
        renewConcurrencySlotIfDue(t, tracker, until + SLOT_RENEW_INTERVAL_MS);
        return t.longMcpCalls.start(taskId, tracker.runId, until);
      },
      getRunId: () => getOrRehydrateActiveTracker(t)?.runId ?? "",
      getActor: () => getOrRehydrateActiveTracker(t)?.actor,
      getOrigin: () => {
        const runId = getOrRehydrateActiveTracker(t)?.runId;
        return runId ? t.host.runOrigin?.(runId) : undefined;
      },
      onInputRequired: (ev) => handleInputRequired(t, ev),
      onInputExpired: (inputId) => t.handleInputExpired(inputId),
      // A redirect to another origin drops the server's credentials: visible, never silent.
      onCredentialsDropped: (event) => {
        const runId = getOrRehydrateActiveTracker(t)?.runId ?? null;
        t.host.recordAndBroadcastEvent(runId, "run_warning", {
          ...(runId ? { runId } : {}),
          code: "mcp_redirect_credentials_dropped",
          servers: [event.server],
          message:
            `MCP server '${event.server}' redirected from ${event.fromOrigin} to ${event.toOrigin}; ` +
            `its credentials (${event.headers.join(", ")}) were not sent there. Set the server's URL to the new endpoint.`,
        });
      },
      onDiscoveryError: (name, error) => {
        hadDiscoveryError = true;
        // A vault `wag` server whose token could not be had keeps its own name (credentials/wag-exchange.ts).
        const wagCode = wagErrorCodeOf(error);
        unreachable.push({ name, error: scrubProviderError(error instanceof Error ? error.message : String(error), 400), ...(wagCode ? { code: wagCode } : {}) });
      },
      onToolsDiscovered: (metas) => {
        discoveredMeta = metas;
      },
      deferByDefault,
    }, signal);
    signal?.throwIfAborted();
    // An unreachable MCP server is never silent. One the agent marks `deferred: false` (its tools are wanted up front)
    // fails the run at its start; a deferred one (the default: its tools load on demand) is a visible run_warning
    // naming it, and discovery is retried on the next run.
    if (unreachable.length > 0) {
      const servers = new Map((cfg.mcpServers ?? []).map((sv) => [sv.name, sv]));
      const required = unreachable.filter((u) => servers.get(u.name)?.deferred === false);
      const describe = (list: typeof unreachable) => list.map((u) => `'${u.name}' (${u.error})`).join(", ");
      if (required.length > 0) {
        throw new ApiError(502, "mcp_server_unavailable", `MCP server${required.length > 1 ? "s" : ""} unreachable: ${describe(required)}`);
      }
      // `wag` failures: one warning each, named `mcp_authentication_failed_error` or `mcp_connection_failed_error`.
      for (const u of unreachable) {
        if (!u.code) continue;
        t.host.recordAndBroadcastEvent(t.activeTracker?.runId ?? null, "run_warning", {
          ...(t.activeTracker?.runId ? { runId: t.activeTracker.runId } : {}),
          code: u.code,
          servers: [u.name],
          message: `MCP server '${u.name}': ${u.error}. Its tools are not available this run`,
        });
      }
      const others = unreachable.filter((u) => !u.code);
      if (others.length > 0) t.host.recordAndBroadcastEvent(t.activeTracker?.runId ?? null, "run_warning", {
        ...(t.activeTracker?.runId ? { runId: t.activeTracker.runId } : {}),
        code: "mcp_server_unavailable",
        servers: others.map((u) => u.name),
        message: `MCP server${others.length > 1 ? "s" : ""} unreachable, ${others.length > 1 ? "their" : "its"} tools are not available this run: ${describe(others)}`,
      });
    }
    // Another call with a newer server list started while this one was discovering: its tools win.
    if (t.mcpToolsFingerprint !== mcpFp) return;
    // A failed rediscovery of the same server list keeps the tools found before; any change dropped them above.
    const existingToolsCount =
      t.registry.snapshot().extension("camelrun-mcp")?.tools?.length ?? 0;
    if (!hadDiscoveryError || (mcpExt.tools?.length ?? 0) > 0 || existingToolsCount === 0) {
      t.registry.install(applyCodemodeCallers(mcpExt));
      t.mcpToolMeta.clear();
      for (const meta of discoveredMeta) {
        t.mcpToolMeta.set(meta.qualifiedName, meta);
      }
    }
    if (!hadDiscoveryError) {
      t.installedMcpFingerprint = mcpFp;
    }
  } else {
    t.registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
    t.mcpToolMeta.clear();
    t.installedMcpFingerprint = mcpFp;
  }
}

/**
 * V2-L108. Harness open installs an empty `camelrun-mcp` placeholder. Pi then resumes an in-flight
 * run from `beforeResume`, which used to skip discovery, so every later call on that connection
 * failed as missing for the rest of the run. Rediscover before resume, with a short retry. If the
 * servers stay unreachable, fail the open so recovery retries instead of continuing with no tools.
 */
export async function restoreMcpToolsBeforeResume(t: Engine): Promise<void> {
  if (t.host.isDestroying()) return;
  const cfg = t.host.readConfigOrNull();
  if (!cfg?.mcpServers?.length) return;
  const active = t.host.ctx.storage.sql.exec(
    "SELECT 1 AS ok FROM runs WHERE status IN ('running', 'input_required') LIMIT 1",
  ).toArray();
  if (active.length === 0) return;
  try {
    await retry(async () => {
      await ensureMcpExtensionReady(t, cfg);
      const tools = t.registry.snapshot().extension("camelrun-mcp")?.tools?.length ?? 0;
      if (t.installedMcpFingerprint === "" && tools === 0) {
        throw new ApiError(502, "mcp_server_unavailable", "MCP tools could not be restored after recovery");
      }
    }, {
      attempts: 3,
      baseMs: 200,
      maxMs: 1_000,
      jitter: false,
      retryOn: () => true,
      label: "restore MCP tools",
    });
  } catch (error) {
    if (error instanceof RetryError) throw error.cause instanceof Error ? error.cause : error;
    throw error;
  }
}

export function resolveEnabledTools(t: Engine, cfg: AgentConfig, model?: { applyPatch: boolean }) {
  return filterEnabledToolEntries(t.registry.snapshot().tools(), { ...cfg, builtins: effectiveBuiltins(cfg.builtins, t.webToolsEnabled ?? []) }, model);
}

export async function resolveDefaultConfig(t: Engine, cfg: AgentConfig, defaultModel?: string): Promise<AgentConfig> {
  let requested = cfg.model;
  if (requestsDefaultModel(requested)) {
    const hint = typeof defaultModel === "string" ? defaultModel.trim() : "";
    requested = hint || (await getTenantStub(t.host.env, cfg.tenantId).getMe()).defaultModel;
  }
  const model = storedModelId(requested, t.host.env);
  return model === cfg.model ? cfg : { ...cfg, model };
}

/** The name of a vault `wag` token failure (credentials/wag-exchange.ts) in an error or its causes, if it is one. */
function wagErrorCodeOf(err: unknown): "mcp_authentication_failed_error" | "mcp_connection_failed_error" | null {
  for (let e = err, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    const m = e instanceof ApiError ? e.code : e instanceof Error ? /^(mcp_(?:authentication|connection)_failed_error): vault credential/.exec(e.message)?.[1] : undefined;
    if (m === "mcp_authentication_failed_error" || m === "mcp_connection_failed_error") return m;
  }
  return null;
}
