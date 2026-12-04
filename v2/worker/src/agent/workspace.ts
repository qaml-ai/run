// AgentDO memory mounts, workspace setup and the agent repository.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { CamelFsClient } from "../camelfs.ts";
import { getTenantStub } from "../tenant-do.ts";
import { ApiError } from "../types.ts";
import { isRestricted, workspaceAccessKey } from "../lib/workspace-access.ts";
import { reconcileMemoryMounts, type MemoryMountsState } from "../compat/anthropic/memory.ts";
import type { WorkspaceSetupResult, WorkspaceSetupStep } from "./shared.ts";

/**
 * Memory stores mounted into this agent's workspace (a Managed Agents session's `memory_store` resources): set once
 * when the session is created, then kept by `syncMemoryMounts`.
 */
export async function setMemoryMounts(t: Agent, state: MemoryMountsState): Promise<void> {
  t.ensureSql();
  t.ctx.storage.sql.exec(
    `INSERT INTO runtime_kv (k, v) VALUES ('memory_mounts', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    JSON.stringify(state),
  );
}

export function readMemoryMounts(t: Agent): MemoryMountsState | null {
  const row = t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'memory_mounts' LIMIT 1`).toArray()[0];
  return row ? (JSON.parse(row.v) as MemoryMountsState) : null;
}

/**
 * Syncs the mounted memory stores with the workspace (`reconcileMemoryMounts`): at a turn's end (the alarm job after
 * a run settles) and before a turn starts (the facade, when the store moved). Before a turn it does nothing while a
 * run is active: that run's end syncs. One sync at a time.
 */
export async function syncMemoryMounts(t: Agent, reason: "turn_start" | "turn_end"): Promise<{ synced: boolean; saved: number; skipped: number }> {
  t.ensureSql();
  const run = async () => {
    const state = t.readMemoryMounts();
    if (!state) return { synced: false, saved: 0, skipped: 0 };
    if (reason === "turn_start" && t.activeRunId) return { synced: false, saved: 0, skipped: 0 };
    const cfg = t.requireConfig();
    const repo = await t.ensureAgentRepository();
    const out = await reconcileMemoryMounts(
      { env: t.env, tenantId: cfg.tenantId, tenant: getTenantStub(t.env, cfg.tenantId) },
      { ...repo, holder: cfg.id },
      state,
      { onlyIfStale: reason === "turn_start" },
    );
    if (!t.destroying) await t.setMemoryMounts(out.state);
    return { synced: true, saved: out.saved, skipped: out.skipped.length };
  };
  const next = t.memorySync.then(run, run);
  t.memorySync = next.catch(() => undefined);
  return next;
}

/**
 * Runs the workspace setup commands not done yet (a Managed Agents session's `github_repository` clones,
 * compat/anthropic/github.ts) in this agent's sandbox, in order, one call at a time: the same VM, policy, billing and
 * workspace commit as a bash call, whatever tools the agent has. A step that exits 0 is recorded as done (by its id)
 * and never runs again; a failed one runs again on the next call. Answers each step's outcome (`done`: it had already
 * succeeded). `version` 1 is this contract: callers check it, code from before it has no such method.
 */
export async function runWorkspaceSetup(t: Agent, steps: WorkspaceSetupStep[]): Promise<{ version: 1; results: WorkspaceSetupResult[] }> {
  t.ensureSql();
  if (t.destroying) throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  if (!Array.isArray(steps) || steps.length > 64) throw new ApiError(400, "invalid_request", "steps must be an array of at most 64 steps");
  for (const st of steps) {
    if (!st || typeof st.id !== "string" || !/^[A-Za-z0-9_:-]{1,128}$/.test(st.id) || typeof st.command !== "string" || st.command.length > 16_384) {
      throw new ApiError(400, "invalid_request", "each step needs an id and a command");
    }
  }
  const run = async (): Promise<{ version: 1; results: WorkspaceSetupResult[] }> => {
    const results: WorkspaceSetupResult[] = [];
    for (const st of steps) {
      if (t.readSetupDone().has(st.id)) {
        results.push({ id: st.id, ok: true, done: true, exitCode: 0, stdout: "", stderr: "" });
        continue;
      }
      const timeoutS = Math.max(1, Math.min(Number(st.timeoutS) || 600, 1170));
      try {
        const out = await t.trackAuxiliaryWork(() => t.ensurePiEngine().executeSetupCommand(st.command, timeoutS));
        const ok = out.exitCode === 0;
        if (ok && !t.destroying) {
          const done = t.readSetupDone();
          done.add(st.id);
          t.ctx.storage.sql.exec(
            `INSERT INTO runtime_kv (k, v) VALUES ('workspace_setup_done', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
            JSON.stringify([...done]),
          );
        }
        results.push({ id: st.id, ok, done: false, exitCode: out.exitCode, stdout: out.stdout.slice(-4000), stderr: out.stderr.slice(-4000) });
      } catch (err) {
        // The command did not run to an exit (no VM, no credits, a policy refusal): reported, never treated as done.
        results.push({ id: st.id, ok: false, done: false, exitCode: null, stdout: "", stderr: "", error: err instanceof Error ? err.message.slice(0, 1000) : String(err).slice(0, 1000) });
      }
    }
    return { version: 1, results };
  };
  const next = t.setupChain.then(run, run);
  t.setupChain = next.catch(() => undefined);
  return next;
}

export function readSetupDone(t: Agent): Set<string> {
  const row = t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'workspace_setup_done' LIMIT 1`).toArray()[0];
  return new Set(row ? (JSON.parse(row.v) as string[]) : []);
}

/**
 * The agent's repository, after recording its read-only workspace policy in that lineage (syncWorkspaceAccess):
 * every write path an agent has goes through here first, so the lineage refuses read-only content VM or no VM.
 */
export async function ensureAgentRepository(t: Agent): Promise<{
    repoId: string;
    lineage: string;
    branch: string;
  }> {
  const repo = await t.resolveAgentRepository();
  await t.syncWorkspaceAccess(repo.lineage);
  return repo;
}

/**
 * Records `workspace` (agent config) as this agent's holder policy in `lineage`, once per change of either. A
 * failure throws: a write must not proceed when the lineage may not know the agent is read-only.
 */
export async function syncWorkspaceAccess(t: Agent, lineage: string): Promise<void> {
  const cfg = t.requireConfig();
  const sql = t.ctx.storage.sql;
  const want = `${lineage}\n${workspaceAccessKey(cfg.workspace)}`;
  const have = sql
    .exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'workspace_access_synced'")
    .toArray()[0]?.v;
  if (have === want) return;
  // A writable agent that never recorded a policy has nothing to clear.
  if (have === undefined && !isRestricted(cfg.workspace)) return;
  await new CamelFsClient(t.env, cfg.tenantId).setHolderAccess(lineage, cfg.id, cfg.workspace);
  sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('workspace_access_synced', ?1)", want);
}

export async function resolveAgentRepository(t: Agent): Promise<{
    repoId: string;
    lineage: string;
    branch: string;
  }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  const tenantStub = getTenantStub(t.env, cfg.tenantId);

  if (cfg.repoId && cfg.lineage) {
    return { repoId: cfg.repoId, lineage: cfg.lineage, branch: cfg.branch };
  }

  if (cfg.repoId && !cfg.lineage) {
    const repo = await tenantStub.getRepo(cfg.repoId);
    cfg.lineage = repo.lineage;
    if (!cfg.branch) cfg.branch = repo.defaultRef;
    t.writeConfig({ ...t.requireConfig(), lineage: cfg.lineage, branch: cfg.branch });
    return { repoId: cfg.repoId, lineage: repo.lineage, branch: cfg.branch };
  }

  async function provision(stub: typeof tenantStub) {
    const startedAt = Date.now();
    // One call creates the repo and points the agent's index row at it.
    const created: { repoId: string; lineage: string; defaultRef: string; agentIndexed?: boolean } =
      await stub.createRepo({ name: `${cfg.key}-repo`, forAgent: { agentId: cfg.id, ...(cfg.branch ? { branch: cfg.branch } : {}) } });
    const branch = cfg.branch || created.defaultRef;
    // A TenantDO from before forAgent (Durable Object updates are deferred up to a day) creates the repo but leaves
    // the agent's index row without it; a later keyed upsert would then detach the workspace (#1444). Without the
    // acknowledgement, point the row at the repo before the repo counts as provisioned. updateAgentRepo is idempotent.
    if (created.agentIndexed !== true) await stub.updateAgentRepo(cfg.id, created.repoId, branch);
    console.log(JSON.stringify({ event: "agent_repo_provisioned", agentId: cfg.id, createRepoMs: Date.now() - startedAt }));
    return { repoId: created.repoId, lineage: created.lineage, branch };
  }
  t.repoProvisioning ??= provision(tenantStub);
  try {
    const repo = await t.repoProvisioning;
    t.writeConfig({ ...t.requireConfig(), ...repo });
    return repo;
  } finally {
    t.repoProvisioning = undefined;
  }
}
