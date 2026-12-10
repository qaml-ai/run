/**
 * Shared definitions, payload shapes, coalescing constants, and pure helpers for camelFS repository webhooks
 * (`repo.checkpoint`, `repo.forked`, `repo.restored`).
 *
 * Kept dependency-free so both `CamelfsLineageDO` (`camelrun-v2-prod-camelfs`) and `TenantDO` (`camelrun-v2-prod-tenant`)
 * can import it without enlarging either Worker script's cold-start closure.
 */

export const REPO_EVENT_CHECKPOINT = "repo.checkpoint" as const;
export const REPO_EVENT_FORKED = "repo.forked" as const;
export const REPO_EVENT_RESTORED = "repo.restored" as const;

export const REPO_WEBHOOK_EVENTS = [
  REPO_EVENT_CHECKPOINT,
  REPO_EVENT_FORKED,
  REPO_EVENT_RESTORED,
] as const;

export type RepoWebhookEventType = (typeof REPO_WEBHOOK_EVENTS)[number];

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
/** Bound on the best-effort final handoff attempted before deleting a lineage. */
export const REPO_EVENT_DELETE_FLUSH_TIMEOUT_MS = 2_000;
/** Floor delay before re-arming a LineageDO alarm after a failed flush or overdue row (prevents tight loops). */
export const REPO_EVENT_ALARM_MIN_RETRY_MS = 1_000;

/** Maximum RPC handoff attempts from `CamelfsLineageDO` to `TenantDO.emitRepoEvents`. */
export const REPO_EVENT_HANDOFF_MAX_ATTEMPTS = 12;
export const REPO_EVENT_HANDOFF_RETRY_BASE_MS = 1_000;
export const REPO_EVENT_HANDOFF_RETRY_MAX_MS = 300_000;

export const REPO_EVENT_ACTOR_MAX_CHARS = 128;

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
  changes: RepoFileChangeCounts;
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

/** Bounds an optional actor string, dropping blanks and the internal `"system"` default. */
export function boundRepoEventActor(author?: string | null): string | undefined {
  if (typeof author !== "string") return undefined;
  const trimmed = author.trim();
  if (!trimmed || trimmed === "system") return undefined;
  return trimmed.length > REPO_EVENT_ACTOR_MAX_CHARS
    ? trimmed.slice(0, REPO_EVENT_ACTOR_MAX_CHARS)
    : trimmed;
}

/** Infers the event source from an explicit tag, holder, or author prefix. */
export function inferRepoEventSource(
  explicit: RepoEventSource | undefined,
  holder: string,
  author: string,
): RepoEventSource {
  if (explicit) return explicit;
  if (holder) return "agent";
  if (author.startsWith("agent:")) return "agent";
  if (author.startsWith("channel:")) return "channel";
  if (author.startsWith("mcp")) return "mcp";
  return "api";
}

export function buildRepoCheckpointEventId(lineage: string, seq: number, commit: string): string {
  return `evt_repo_chk_${lineage}_${seq}_${commit.slice(0, 12)}`;
}

export function buildRepoRestoredEventId(lineage: string, seq: number, commit: string): string {
  return `evt_repo_restore_${lineage}_${seq}_${commit.slice(0, 12)}`;
}

export function buildRepoForkedEventId(repoId: string): string {
  return `evt_repo_fork_${repoId}`;
}

export function repoEventHandoffBackoffMs(attempt: number): number {
  const n = Math.max(0, Math.floor(attempt) - 1);
  return Math.min(REPO_EVENT_HANDOFF_RETRY_MAX_MS, REPO_EVENT_HANDOFF_RETRY_BASE_MS * 2 ** Math.min(n, 12));
}
