/**
 * Shared type definitions and timing constants for camelFS repository webhooks
 * (`repo.checkpoint`, `repo.forked`, `repo.restored`).
 */

export const REPO_EVENT_CHECKPOINT = "repo.checkpoint" as const;
export const REPO_EVENT_FORKED = "repo.forked" as const;
export const REPO_EVENT_RESTORED = "repo.restored" as const;

export type RepoWebhookEventType =
  | typeof REPO_EVENT_CHECKPOINT
  | typeof REPO_EVENT_FORKED
  | typeof REPO_EVENT_RESTORED;

export type RepoEventSource = "api" | "mcp" | "agent" | "auto_checkpoint" | "channel";

/** Trailing coalescing window per `(lineage, ref)` for `repo.checkpoint` events. */
export const REPO_CHECKPOINT_COALESCE_MS = 5_000;
/** Maximum age from the first commit in an open window before a burst flushes anyway. */
export const REPO_CHECKPOINT_COALESCE_MAX_WAIT_MS = 10_000;
/** Source-side cooldown when TenantDO reports zero `repo.checkpoint` or `repo.restored` subscribers. */
export const REPO_EVENTS_NO_SUBSCRIBER_TTL_MS = 2 * 60_000;
/** Retry interval when TenantDO is on an older release lacking `emitRepoEvents` (deferred DO update). */
export const REPO_EVENT_MISSING_METHOD_RETRY_MS = 60_000;
/** Maximum age an unhanded event waits across missing-method retries before being dropped with a critical signal. */
export const REPO_EVENT_MISSING_METHOD_MAX_AGE_MS = 24 * 60 * 60_000;
/** Bound on a single `TenantDO.emitRepoEvents` handoff RPC so a hung call cannot pin flush/alarm handlers. */
export const REPO_EVENT_HANDOFF_TIMEOUT_MS = 30_000;
/** Bound on the best-effort final handoff attempted before deleting a lineage. */
export const REPO_EVENT_DELETE_FLUSH_TIMEOUT_MS = 2_000;
/** Floor delay before re-arming a LineageDO alarm after a failed flush or overdue row (prevents tight loops). */
export const REPO_EVENT_ALARM_MIN_RETRY_MS = 1_000;
/** Maximum RPC handoff attempts from `CamelfsLineageDO` to `TenantDO.emitRepoEvents`. */
export const REPO_EVENT_HANDOFF_MAX_ATTEMPTS = 12;

/** Numeric timing indices for `CamelfsLineageDO` test/runtime window lookups. */
export const REPO_TIMING_COALESCE = 0 as const;
export const REPO_TIMING_MAX_WAIT = 1 as const;
export const REPO_TIMING_NO_SUB_TTL = 2 as const;
export const REPO_TIMING_MISSING_RETRY = 3 as const;
export const REPO_TIMING_MISSING_MAX_AGE = 4 as const;
export const REPO_TIMING_HANDOFF_TIMEOUT = 5 as const;
export const REPO_TIMING_DELETE_FLUSH_TIMEOUT = 6 as const;

export interface EmitRepoEventsResult {
  accepted: number;
  enqueued: number;
  subscribed: {
    checkpoint: boolean;
    restored: boolean;
  };
}

export interface RepoFileChangeCounts {
  added: number;
  modified: number;
  deleted: number;
}

export interface RepoCheckpointEventData {
  repoId: string | null;
  lineage: string;
  tenantId: string;
  ref: string;
  commit: string;
  parentCommit: string | null;
  firstCommit?: string;
  commitCount: number;
  seq: number;
  source: RepoEventSource;
  actor?: string;
  /** File change counts; omitted when tracking was skipped because the mute TTL expired mid-commit. */
  changes?: RepoFileChangeCounts;
  coalesced: boolean;
  windowMs?: number;
}

export interface RepoForkedEventData {
  repoId: string;
  lineage: string;
  tenantId: string;
  ref: string;
  commit: string;
  sourceRepoId: string | null;
  sourceLineage: string;
  sourceRef?: string;
  atCommit: string;
  source: "api" | "agent";
  actor?: string;
}

export interface RepoRestoredEventData {
  repoId: string | null;
  lineage: string;
  tenantId: string;
  ref: string;
  commit: string;
  parentCommit: string;
  previousCommit: string;
  targetCommit: string;
  seq: number;
  source: "api" | "agent";
  actor?: string;
}

export interface RepoForkedFromInput {
  repoId?: string | null;
  lineage: string;
  sourceRef?: string;
  atCommit: string;
  source?: "api" | "agent";
  actor?: string;
}

export interface SealedRepoEvent {
  eventId: string;
  eventType: typeof REPO_EVENT_CHECKPOINT | typeof REPO_EVENT_RESTORED;
  tenantId: string;
  lineage: string;
  createdAt: number;
  data: Omit<RepoCheckpointEventData, "repoId"> | Omit<RepoRestoredEventData, "repoId">;
}
