// AgentDO memory mounts, workspace setup and the agent repository.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { CamelFsClient } from "../camelfs.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { ApiError } from "../types.ts";
import { deniesWrite, isRestricted, workspaceAccessKey } from "../lib/workspace-access.ts";
import {
  applyMountToolMutation,
  DEFAULT_MEMORY_FILE_PATH,
  ensureAgentDefaultMemoryStore,
  ensureFileMount,
  getMemoryByPath,
  reconcileMemoryMounts,
  WORKSPACE_MEMORY_FILE_PATH,
  type CoreMemoryStore,
  type MemoryMountMutation,
  type MemoryMountsState,
} from "../memory-stores.ts";
import type { WorkspaceSetupResult, WorkspaceSetupStep } from "./shared.ts";
import { randomId } from "../crypto.ts";
import { logEvent } from "../lib/reliable.ts";
import { assertNotDeleting } from "./deletion.ts";
import { trackAuxiliaryWork } from "./maintenance.ts";
import { gitArtifactCommand, type GitArtifactInput } from "../lib/run-artifacts.ts";
import { recordAndBroadcastEvent } from "./events.ts";
import { stageWorkflowLocalSqlWrite } from "./workflow-class-a.ts";
import { agentRepoMount, classifyCloneFailure, cloneStep, cloneStepId, GITHUB_REUSED_KV, githubUnreachable, readReusedGitHubRepos, REUSED_CLONE_MARKER, scrub } from "../lib/github-repos.ts";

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

export function readDefaultMemoryStoreId(t: Agent): string | null {
  const row = t.ctx.storage.sql
    .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'default_memory_store_id' LIMIT 1`)
    .toArray()[0];
  return row?.v || null;
}

/**
 * Lazily creates (or loads) this agent's implicit default memory store (`agent:<agentId>`), idempotently
 * imports any legacy `/workspace/MEMORY.md` into `/MEMORY.md` in that store, and mounts `/workspace/MEMORY.md`
 * as a single-file view of that store when the agent has a workspace repo (or `mountWorkspace` is requested).
 */
export async function ensureDefaultMemoryStore(
  t: Agent,
  opts?: { mountWorkspace?: boolean },
): Promise<{ store: CoreMemoryStore; created: boolean; importedMemoryMd: boolean; workspaceCommit: string | null }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  const memCtx = { env: t.env, tenantId: cfg.tenantId, tenant: getTenantStub(t.env, cfg.tenantId) };

  // Only provision a workspace repo when the caller needs the workspace view (or the agent already has one).
  let repo: { repoId: string; lineage: string; branch: string } | null = null;
  if (opts?.mountWorkspace || cfg.repoId) {
    repo = await t.ensureAgentRepository();
  }

  const ensured = await ensureAgentDefaultMemoryStore(memCtx, {
    agentId: cfg.id,
    agentKey: cfg.key,
    workspaceRepo: repo ? { lineage: repo.lineage, branch: repo.branch } : null,
    actor: { type: "session_actor", session_id: cfg.id },
  });

  if (!t.destroying) {
    t.ctx.storage.sql.exec(
      `INSERT INTO runtime_kv (k, v) VALUES ('default_memory_store_id', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      ensured.store.id,
    );
  }

  // Mark `memory_file_written` when `/MEMORY.md` exists in the default store so `MEMORY_FILE_PROMPT_LINE` fires.
  const hasMemoryFile =
    ensured.importedMemoryMd ||
    Boolean(await getMemoryByPath(memCtx, ensured.store.id, DEFAULT_MEMORY_FILE_PATH, false));
  if (hasMemoryFile && !t.destroying) {
    t.ctx.storage.sql.exec(`INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('memory_file_written', '1')`);
  }

  let workspaceCommit: string | null = null;
  let importedMemoryMd = ensured.importedMemoryMd;
  if (repo && !t.destroying) {
    const readOnly = deniesWrite(cfg.workspace, WORKSPACE_MEMORY_FILE_PATH);
    const mounted = await ensureFileMount(
      memCtx,
      { ...repo, holder: cfg.id },
      readMemoryMounts(t),
      {
        sessionId: cfg.id,
        storeId: ensured.store.id,
        workspacePath: WORKSPACE_MEMORY_FILE_PATH,
        storePath: WORKSPACE_MEMORY_FILE_PATH,
        readOnly,
        actor: { type: "session_actor", session_id: cfg.id },
      },
    );
    workspaceCommit = mounted.workspaceCommit;
    if (mounted.importedIntoStore) {
      importedMemoryMd = true;
      t.ctx.storage.sql.exec(`INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('memory_file_written', '1')`);
    }
    if (!t.destroying) await t.setMemoryMounts(mounted.state);
  }

  return { ...ensured, importedMemoryMd, workspaceCommit };
}

/**
 * Syncs the mounted memory stores with the workspace (`reconcileMemoryMounts`): at a turn's end (the alarm job after
 * a run settles) and before a turn starts (the facade, when the store moved). Before a turn it does nothing while another
 * run is active: that run's end syncs. The drain passes the id of the turn it just claimed. One sync at a time.
 */
export async function syncMemoryMounts(t: Agent, reason: "turn_start" | "turn_end", startingRunId?: string): Promise<{ synced: boolean; saved: number; skipped: number }> {
  t.ensureSql();
  const run = async () => {
    const state = readMemoryMounts(t);
    if (!state) return { synced: false, saved: 0, skipped: 0 };
    if (reason === "turn_start" && t.activeRunId && t.activeRunId !== startingRunId) return { synced: false, saved: 0, skipped: 0 };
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
 * Reflects a direct `memory_write` / `memory_delete` tool mutation into any matching workspace mount, serialized
 * with `syncMemoryMounts` so in-turn file reads stay current and turn-end sync cannot clobber the tool write.
 */
export async function applyMemoryMountMutation(t: Agent, mutation: MemoryMountMutation): Promise<void> {
  t.ensureSql();
  const run = async () => {
    const state = readMemoryMounts(t);
    if (
      mutation.op === "write" &&
      mutation.path.replace(/^\/+/, "") === WORKSPACE_MEMORY_FILE_PATH &&
      mutation.storeId === readDefaultMemoryStoreId(t) &&
      !t.destroying
    ) {
      const writeMarker = (sql: SqlStorage) => {
        sql.exec(`INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('memory_file_written', '1')`);
      };
      if (!stageWorkflowLocalSqlWrite(writeMarker)) {
        writeMarker(t.ctx.storage.sql);
      }
    }
    if (!state) return;
    if (!state.mounts.some((m) => m.storeId === mutation.storeId && !m.gone && !m.readOnly)) return;
    const cfg = t.requireConfig();
    const repo = await t.ensureAgentRepository();
    const nextState = await applyMountToolMutation(
      { env: t.env, tenantId: cfg.tenantId, tenant: getTenantStub(t.env, cfg.tenantId) },
      { ...repo, holder: cfg.id },
      state,
      mutation,
    );
    if (!t.destroying) await t.setMemoryMounts(nextState);
  };
  const next = t.memorySync.then(run, run);
  t.memorySync = next.catch(() => undefined);
  await next;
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
      if (readSetupDone(t).has(st.id)) {
        results.push({ id: st.id, ok: true, done: true, exitCode: 0, stdout: "", stderr: "" });
        continue;
      }
      const timeoutS = Math.max(1, Math.min(Number(st.timeoutS) || 600, 1170));
      try {
        const out = await trackAuxiliaryWork(t, () => t.ensurePiEngine().executeSetupCommand(st.command, timeoutS));
        const ok = out.exitCode === 0;
        if (ok && !t.destroying) {
          const done = readSetupDone(t);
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

/**
 * A run's diff or patch (lib/run-artifacts.ts `gitArtifactCommand`): one read-only git command in the agent's sandbox,
 * as the platform's (the same VM, policy and billing as a setup step; not part of the conversation, never cached).
 * The working copy is any path under /workspace (the command validates it), or the one it finds there. `version` 1 is
 * this contract (code from before it has no method).
 */
export async function workspaceGitArtifact(t: Agent, input: GitArtifactInput): Promise<{ version: 1; exitCode: number | null; stdout: string; stderr: string }> {
  t.ensureSql();
  if (t.destroying) throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  t.requireConfig();
  const command = gitArtifactCommand(input);
  const out = await trackAuxiliaryWork(t, () => t.ensurePiEngine().executeSetupCommand(command, 120));
  return { version: 1, exitCode: out.exitCode, stdout: out.stdout, stderr: out.stderr.slice(-2000) };
}

/**
 * Before a native agent's turn: its `githubRepos` not cloned yet are cloned now (a failed one is tried again), and the
 * turn waits. A failure is a `run_warning` (`github_clone_failed`, with Managed Agents' repository error type) and the
 * turn goes on without that repository; a network policy that cannot reach github.com is `github_unreachable`.
 */
export async function prepareGitHubRepos(t: Agent, runId: string): Promise<boolean> {
  const cfg = t.requireConfig();
  const repos = cfg.githubRepos ?? [];
  if (repos.length === 0) return false;
  const unreachable = githubUnreachable(cfg.network, true);
  // Warned only while something is left to clone.
  if (unreachable && repos.some((r) => !readSetupDone(t).has(cloneStepId(r.id)))) {
    recordAndBroadcastEvent(t, runId, "run_warning", { runId, code: "github_unreachable", message: unreachable });
    return false;
  }
  if (unreachable) return false;
  // One repository at a time: a run cancelled meanwhile clones nothing more.
  const results: WorkspaceSetupResult[] = [];
  for (const r of repos) {
    const row = t.ctx.storage.sql.exec<{ status: string }>(`SELECT status FROM runs WHERE id = ?1`, runId).toArray()[0];
    if (row && row.status !== "running") break;
    results.push(...(await runWorkspaceSetup(t, [cloneStep(r.id, agentRepoMount(r))])).results);
  }
  // A reused clone with a requested checkout the script did not apply: the note says so from now on.
  const reused = readReusedGitHubRepos(t.ctx.storage.sql);
  let reusedChanged = false;
  for (const res of results) {
    const repo = repos.find((x) => cloneStepId(x.id) === res.id);
    if (res.ok && !res.done && repo?.checkout && new RegExp(`(?:^|\\n)${REUSED_CLONE_MARKER} `).test(res.stdout) && !reused.has(repo.id)) {
      reused.add(repo.id);
      reusedChanged = true;
    }
  }
  if (reusedChanged && !t.destroying) {
    t.ctx.storage.sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)", GITHUB_REUSED_KV, JSON.stringify([...reused]));
  }
  for (const res of results) {
    if (res.ok) continue;
    const r = repos.find((x) => cloneStepId(x.id) === res.id)!;
    const detail = scrub((res.error ?? res.stderr).trim()).split("\n").filter(Boolean).slice(-6).join("\n").slice(-1000);
    recordAndBroadcastEvent(t, runId, "run_warning", {
      runId,
      code: "github_clone_failed",
      errorType: classifyCloneFailure(res.exitCode, res.stderr),
      url: r.url,
      mountPath: r.mountPath,
      message: `Cloning ${r.url} into ${r.mountPath} failed${detail ? `: ${detail}` : ""}`,
    });
  }
  return reusedChanged;
}


export function readSetupDone(t: Agent): Set<string> {
  const row = t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'workspace_setup_done' LIMIT 1`).toArray()[0];
  return new Set(row ? (JSON.parse(row.v) as string[]) : []);
}

/** Commit an already validated v3 upload on this session's branch, under its workspace policy. */
export async function commitSessionUpload(t: Agent, puts: { path: string; content?: string; base64?: string }[]): Promise<string> {
  assertNotDeleting(t);
  const { tenantId, id } = t.requireConfig();
  const { repoId, branch } = await t.ensureAgentRepository();
  const tenant = getTenantStub(t.env, tenantId);
  const repo = await tenant.getRepo(repoId);
  const { writeRepoBatch } = await import("../camelfs/repo-ops.ts");
  const { assertRepoWriteSize } = await import("../camelfs/write-size.ts");
  // No await between admission and dispatch. Deletion drains auxiliary work before wiping the
  // session or releasing its repository, including when the caller requests keepRepo.
  assertNotDeleting(t);
  const { commit } = await trackAuxiliaryWork(t, () => writeRepoBatch(
    { kind: "agent", agentId: id, tenantId, scopes: [] }, tenant, new CamelFsClient(t.env, tenantId), repo,
    { ref: branch, holder: id, message: "Session attachment upload", puts }, assertRepoWriteSize,
  ));
  return commit;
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
    // Not once the agent is being deleted (deletionWipe waits for one already in flight, then deletes what it made).
    const refuseIfDeleting = () => {
      if (t.destroying) throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    };
    refuseIfDeleting();
    // The agent creates its lineage itself, under the id it keeps (createReservedLineage), so a prewarm can boot on
    // it while the TenantDO records the repo (ensureAgentLineage). The TenantDO only records it.
    const own = await t.createReservedLineage();
    refuseIfDeleting();
    // One call creates the repo and points the agent's index row at it.
    const created = await stub.createRepo({
      name: `${cfg.key}-repo`,
      existingLineage: own.lineage,
      defaultRef: own.defaultRef,
      commit: own.commit,
      forAgent: { agentId: cfg.id, ...(cfg.branch ? { branch: cfg.branch } : {}) },
    });
    const branch = cfg.branch || created.defaultRef;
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

/** runtime_kv: the lineage id this agent chose for its repository before the repository existed (ensureAgentLineage). */
const RESERVED_LINEAGE_KEY = "workspace_lineage_reserved";

export function readReservedLineage(t: Agent): string | null {
  return t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = ?1 LIMIT 1`, RESERVED_LINEAGE_KEY).toArray()[0]?.v ?? null;
}

/**
 * Creates the lineage the agent's repository will use, under an id the agent picks and keeps (so a retry, a restart
 * or the repository's own provisioning all land on the same one), straight in the lineage, without the TenantDO.
 * Idempotent: the lineage answers an existing one as it is. One creation at a time per object.
 */
export function createReservedLineage(t: Agent): Promise<{ lineage: string; defaultRef: string; commit: string }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  let lineage = readReservedLineage(t);
  if (!lineage) {
    lineage = randomId("lin");
    t.ctx.storage.sql.exec(`INSERT OR IGNORE INTO runtime_kv (k, v) VALUES (?1, ?2)`, RESERVED_LINEAGE_KEY, lineage);
    lineage = readReservedLineage(t)!;
  }
  const id = lineage;
  return t.lineageCreation.run(id, async () => {
    const startedAt = Date.now();
    const created = await new CamelFsClient(t.env, cfg.tenantId).createLineage(id);
    logEvent("agent_lineage_created", { agentId: cfg.id, createLineageMs: Date.now() - startedAt });
    return { lineage: created.lineage, defaultRef: created.defaultRef || "refs/heads/main", commit: created.commit };
  });
}

/**
 * The lineage and branch the agent's workspace VM boots on, without waiting for its repository record: a prewarm
 * mounts the new lineage's empty workspace while the TenantDO records the repository (`ensureAgentRepository`), and
 * only what commits (a command's exec, a file write) waits for that. An agent with a repository uses it. The workspace
 * policy is recorded in the lineage first, as `ensureAgentRepository` does.
 */
export async function ensureAgentLineage(t: Agent): Promise<{ lineage: string; branch: string }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  if (cfg.repoId) {
    const repo = await t.ensureAgentRepository();
    return { lineage: repo.lineage, branch: repo.branch };
  }
  const own = await t.createReservedLineage();
  await t.syncWorkspaceAccess(own.lineage);
  return { lineage: own.lineage, branch: cfg.branch || own.defaultRef };
}
