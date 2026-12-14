// Types and helpers the AgentDO modules share (and agent-do.ts re-exports).
import { ApiError, type Env, type RpcStub } from "../types.ts";
import type { AgentDO } from "../agent-do.ts";
import { forwardAdmission, type AdmissionOrigin } from "../admission-events.ts";
import type { Agent } from "./context.ts";

export function recordAgentBusyEvent(t: Pick<Agent, "ctx" | "env"> & Partial<Pick<Agent, "readConfigOrNull" | "activeRunId">>,
  detail: string, origin: AdmissionOrigin = "api", config?: { tenantId: string; id: string }) {
  try {
    const cfg = config ?? t.readConfigOrNull?.();
    if (cfg) forwardAdmission(t, cfg.tenantId, { kind: "agent_busy", errorCode: "agent_busy", detail,
      origin, agentId: cfg.id, runId: t.activeRunId ?? undefined });
  } catch { /* Config can be unavailable during deletion. */ }
}

export function readAdmissionOrigin(sql: SqlStorage, runId: string | null): AdmissionOrigin {
  if (runId) {
    try {
      return sql.exec<{ admission_origin: AdmissionOrigin }>("SELECT admission_origin FROM runs WHERE id = ?", runId)
        .toArray()[0]?.admission_origin ?? "api";
    } catch { /* Older schema. */ }
  }
  return "api";
}

/** runtime_kv `import_source:<sourceAgentId>`: how far `importHistory` got appending that source agent's history. */
export interface SourceImportProgress {
  state: "pending" | "done";
  /** The last source seq appended; null before the first chunk. */
  lastSeq: number | null;
  /** The source's compaction summary is in. */
  compacted: boolean;
  /** This agent's message count after the last recorded chunk; null before the append started. */
  count: number | null;
}

export function getAgentStub(env: Env, agentId: string): RpcStub<AgentDO> {
  if (!agentId) {
    throw new ApiError(400, "missing_agent", "Missing agent identifier");
  }
  return env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId)) as unknown as RpcStub<AgentDO>;
}

export const PARK_WATCH_GRACE_MS = 2 * 60_000;

/** Only later deadlines still suppress the run watch. Older rows must not keep waking the alarm. */
export function parkWatchCutoff(now: number): number {
  return now - PARK_WATCH_GRACE_MS;
}

export const RUN_WATCH_INTERVAL_MS = 60_000;

export const RUN_STALL_AFTER_MS = 5 * RUN_WATCH_INTERVAL_MS;

/** One workspace setup command (`AgentDO.runWorkspaceSetup`): a stable id, the shell command and its time limit. */
export interface WorkspaceSetupStep {
  id: string;
  command: string;
  timeoutS?: number;
}

/** A setup step's outcome: its exit (null when it never ran to one, with `error`), and its output's last 4000 characters. */
export interface WorkspaceSetupResult {
  id: string;
  ok: boolean;
  done: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** The alarm job that writes a Managed Agents session's turn to its memory stores (`syncMemoryMounts`). */
export const MEMORY_SYNC_JOB = "camelrun_memory_sync";

/** The alarm job that retries syncing `AgentDO.config` model/keyScope to `TenantDO.agents_index`. */
export const INDEX_MODEL_SYNC_JOB = "camelrun:index_model_sync";
export const INDEX_MODEL_SYNC_FN = "camelrun_index_model_sync";
/** Delay before the fallback alarm retries an in-flight or failed eager model index sync. */
export const INDEX_MODEL_SYNC_FALLBACK_MS = 5_000;

export const isParentWaitSettled = (status: string): boolean =>
  status === "completed" || status === "failed" || status === "cancelled" || status === "input_required";

/** One run in `getOpsHealthStats`: when, how it ended and its error code. No content. */
export interface OpsHealthRun {
  id: string;
  startedAt: number;
  status: string;
  errorCode: string | null;
  /** The run's last tool call failed. */
  lastToolFailed: boolean;
}
