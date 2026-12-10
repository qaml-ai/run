// TenantDO durable repository webhook ingestion and fork emission.
import type { Tenant } from "./context.ts";
import {
  boundRepoEventActor,
  buildRepoForkedEventId,
  REPO_EVENT_CHECKPOINT,
  REPO_EVENT_FORKED,
  REPO_EVENT_RESTORED,
  type EmitRepoEventsResult,
  type RepoForkedEventData,
  type RepoForkedFromInput,
  type RepoWebhookEventType,
  type SealedRepoEvent,
} from "../camelfs/repo-events.ts";
import { webhookSubscribes } from "../webhooks.ts";
import type { QueueMessagePayload } from "../types.ts";
import { readProfileOrNull } from "./accounts.ts";
import { readWebhookEvents } from "./channels.ts";
import { kickTenantWebhookOutbox } from "./cma-webhooks.ts";
import { neverInitialized } from "./runtime.ts";

const REPO_EVENT_SEEN_TTL_MS = 24 * 60 * 60_000;

function runInTx<T>(t: Tenant, fn: () => T): T {
  return typeof t.ctx.storage.transactionSync === "function" ? t.ctx.storage.transactionSync(fn) : fn();
}

function listEnabledWebhookEventSets(sql: SqlStorage): Array<string[] | null> {
  return sql
    .exec<{ events_json: string }>("SELECT events_json FROM webhooks WHERE enabled = 1")
    .toArray()
    .map((row) => readWebhookEvents(row.events_json));
}

function hasSubscriber(eventSets: ReadonlyArray<string[] | null>, eventType: RepoWebhookEventType): boolean {
  return eventSets.some((events) => events !== null && webhookSubscribes(events, eventType));
}

function lookupRepoIdByLineage(sql: SqlStorage, lineage: string): string | null {
  const row = sql.exec<{ id: string }>("SELECT id FROM repos WHERE lineage = ?1 LIMIT 1", lineage).toArray()[0];
  return row?.id ?? null;
}

function insertRepoEventSeen(sql: SqlStorage, eventId: string, now: number): boolean {
  return sql.exec("INSERT OR IGNORE INTO repo_event_seen (event_id, seen_at) VALUES (?1, ?2)", eventId, now).rowsWritten > 0;
}

function insertWebhookOutboxRow(
  sql: SqlStorage,
  message: Extract<QueueMessagePayload, { kind: "webhook" }>,
  nextAttemptAt: number,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO tenant_webhook_deliveries (id, message_json, next_attempt_at, required, created_at)
       VALUES (?1, ?2, ?3, 0, ?3)`,
    message.eventId,
    JSON.stringify(message),
    nextAttemptAt,
  );
}

/**
 * Enqueues `repo.forked` into `tenant_webhook_deliveries` inside the caller's `transactionSync` block (with
 * `INSERT INTO repos`), when at least one enabled webhook subscribes to `repo.forked`.
 */
export function queueRepoForkedEventInTx(
  t: Tenant,
  input: {
    tenantId: string;
    repoId: string;
    lineage: string;
    defaultRef: string;
    commit: string;
    createdAt: number;
    forkedFrom: RepoForkedFromInput;
  },
): boolean {
  const sql = t.ctx.storage.sql;
  const eventSets = listEnabledWebhookEventSets(sql);
  if (!hasSubscriber(eventSets, REPO_EVENT_FORKED)) return false;

  const eventId = buildRepoForkedEventId(input.repoId);
  sql.exec("DELETE FROM repo_event_seen WHERE seen_at < ?1", input.createdAt - REPO_EVENT_SEEN_TTL_MS);
  if (!insertRepoEventSeen(sql, eventId, input.createdAt)) return false;

  const sourceRepoId = input.forkedFrom.repoId ?? lookupRepoIdByLineage(sql, input.forkedFrom.lineage);
  const actor = boundRepoEventActor(input.forkedFrom.actor);
  const payload: RepoForkedEventData = {
    repoId: input.repoId,
    lineage: input.lineage,
    tenantId: input.tenantId,
    ref: input.defaultRef,
    commit: input.commit,
    sourceRepoId,
    sourceLineage: input.forkedFrom.lineage,
    ...(input.forkedFrom.sourceRef ? { sourceRef: input.forkedFrom.sourceRef } : {}),
    atCommit: input.forkedFrom.atCommit,
    source: input.forkedFrom.source ?? "api",
    ...(actor ? { actor } : {}),
  };
  const message: Extract<QueueMessagePayload, { kind: "webhook" }> = {
    kind: "webhook",
    tenantId: input.tenantId,
    eventType: REPO_EVENT_FORKED,
    eventId,
    createdAt: input.createdAt,
    payload: payload as unknown as Record<string, unknown>,
  };
  insertWebhookOutboxRow(sql, message, input.createdAt);
  return true;
}

/**
 * Receives sealed `repo.checkpoint` and `repo.restored` events from `CamelfsLineageDO`, deduplicates by `eventId`,
 * attaches `repoId` when registered, and durably enqueues subscribed deliveries onto `tenant_webhook_deliveries`.
 * Also returns whether any enabled webhook currently subscribes to `repo.checkpoint` or `repo.restored` so
 * `CamelfsLineageDO` can gate source-side recording when zero endpoints subscribe.
 */
export async function emitRepoEvents(
  t: Tenant,
  events: SealedRepoEvent[],
): Promise<EmitRepoEventsResult> {
  const unsubscribed: EmitRepoEventsResult = {
    accepted: 0,
    enqueued: 0,
    subscribed: { checkpoint: false, restored: false },
  };
  if (neverInitialized(t)) {
    return unsubscribed;
  }
  const profile = readProfileOrNull(t);
  if (!profile) return unsubscribed;

  const list = Array.isArray(events) ? events : [];
  const now = Date.now();
  const sql = t.ctx.storage.sql;
  const { accepted, enqueued, subscribed } = runInTx(t, () => {
    const eventSets = listEnabledWebhookEventSets(sql);
    const hasCheckpoint = hasSubscriber(eventSets, REPO_EVENT_CHECKPOINT);
    const hasRestored = hasSubscriber(eventSets, REPO_EVENT_RESTORED);
    const subscribedTypes = new Set<RepoWebhookEventType>();
    if (hasCheckpoint) subscribedTypes.add(REPO_EVENT_CHECKPOINT);
    if (hasRestored) subscribedTypes.add(REPO_EVENT_RESTORED);

    const repoIdCache = new Map<string, string | null>();
    let prunedSeen = false;
    let acceptedCount = 0;
    let enqueuedCount = 0;

    for (const ev of list) {
      if (
        !ev ||
        typeof ev !== "object" ||
        ev.tenantId !== profile.id ||
        (ev.eventType !== REPO_EVENT_CHECKPOINT && ev.eventType !== REPO_EVENT_RESTORED) ||
        typeof ev.eventId !== "string" ||
        !ev.eventId ||
        typeof ev.lineage !== "string" ||
        !ev.lineage
      ) {
        continue;
      }
      acceptedCount++;
      if (!subscribedTypes.has(ev.eventType)) continue;
      if (!prunedSeen) {
        sql.exec("DELETE FROM repo_event_seen WHERE seen_at < ?1", now - REPO_EVENT_SEEN_TTL_MS);
        prunedSeen = true;
      }
      if (!insertRepoEventSeen(sql, ev.eventId, now)) continue;

      let repoId = repoIdCache.get(ev.lineage);
      if (repoId === undefined) {
        repoId = lookupRepoIdByLineage(sql, ev.lineage);
        repoIdCache.set(ev.lineage, repoId);
      }

      const message: Extract<QueueMessagePayload, { kind: "webhook" }> = {
        kind: "webhook",
        tenantId: profile.id,
        eventType: ev.eventType,
        eventId: ev.eventId,
        createdAt: typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt) ? ev.createdAt : now,
        payload: {
          ...ev.data,
          repoId,
          tenantId: profile.id,
        },
      };
      insertWebhookOutboxRow(sql, message, now);
      enqueuedCount++;
    }

    return {
      accepted: acceptedCount,
      enqueued: enqueuedCount,
      subscribed: { checkpoint: hasCheckpoint, restored: hasRestored },
    };
  });

  if (enqueued > 0) {
    await kickTenantWebhookOutbox(t, now);
  }
  return { accepted, enqueued, subscribed };
}
