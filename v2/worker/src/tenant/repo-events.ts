// TenantDO durable repository webhook ingestion and fork emission.
import type { EmitRepoEventsResult, RepoForkedFromInput, SealedRepoEvent } from "../camelfs/repo-events.ts";
import { webhookSubscribes } from "../webhooks.ts";
import { readProfileOrNull } from "./accounts.ts";
import { readWebhookEvents } from "./channels.ts";
import { insertTenantWebhookDeliverySync, kickTenantWebhookOutbox, runTenantTx } from "./cma-webhooks.ts";
import type { Tenant } from "./context.ts";
import { neverInitialized } from "./runtime.ts";

const qHooks = (sql: SqlStorage) =>
  sql.exec<{ events_json: string }>("SELECT events_json FROM webhooks WHERE enabled=1").toArray();

const hasSub = (rows: Array<{ events_json: string }>, ev: string) =>
  rows.some((r) => {
    const es = readWebhookEvents(r.events_json);
    return es !== null && webhookSubscribes(es, ev);
  });

const repoIdOf = (sql: SqlStorage, lineage: string): string | null =>
  sql.exec<{ id: string }>("SELECT id FROM repos WHERE lineage=? LIMIT 1", lineage).toArray()[0]?.id ?? null;

function deliverUnseen(
  sql: SqlStorage,
  eventId: string,
  tenantId: string,
  eventType: string,
  createdAt: number,
  now: number,
  prune: boolean,
  buildPayload: () => Record<string, unknown>,
): boolean {
  if (prune) sql.exec("DELETE FROM repo_event_seen WHERE seen_at<?", now - 86_400_000);
  if (sql.exec("INSERT OR IGNORE INTO repo_event_seen VALUES(?,?)", eventId, now).rowsWritten <= 0) return false;
  insertTenantWebhookDeliverySync(sql, eventId, { kind: "webhook", tenantId, eventType, eventId, createdAt, payload: buildPayload() }, now);
  return true;
}

/**
 * Enqueues `repo.forked` into `tenant_webhook_deliveries` inside the caller's `transactionSync` block (with
 * `INSERT INTO repos`) when at least one enabled webhook subscribes to `repo.forked`.
 */
export function queueRepoForkedEventInTx(
  sql: SqlStorage,
  tenantId: string,
  repoId: string,
  lineage: string,
  ref: string,
  commit: string,
  createdAt: number,
  f: RepoForkedFromInput,
): boolean {
  if (!hasSub(qHooks(sql), "repo.forked")) return false;
  const a = f.actor?.trim();
  return deliverUnseen(sql, `evt_repo_fork_${repoId}`, tenantId, "repo.forked", createdAt, createdAt, true, () => ({
    repoId,
    lineage,
    tenantId,
    ref,
    commit,
    sourceRepoId: f.repoId ?? repoIdOf(sql, f.lineage),
    sourceLineage: f.lineage,
    ...(f.sourceRef ? { sourceRef: f.sourceRef } : {}),
    atCommit: f.atCommit,
    source: f.source ?? "api",
    ...(a && a !== "system" ? { actor: a.slice(0, 128) } : {}),
  }));
}

/**
 * Deduplicates `repo.checkpoint` and `repo.restored` events in `repo_event_seen`, attaches `repoId` when
 * registered, and inserts subscribed deliveries onto `tenant_webhook_deliveries`.
 */
export async function emitRepoEvents(t: Tenant, events: SealedRepoEvent[]): Promise<EmitRepoEventsResult> {
  const profile = neverInitialized(t) ? null : readProfileOrNull(t);
  if (!profile) return { accepted: 0, enqueued: 0, subscribed: { checkpoint: false, restored: false } };
  const tenantId = profile.id;
  const now = Date.now();
  const sql = t.ctx.storage.sql;
  const res = runTenantTx(t, (): EmitRepoEventsResult => {
    const rows = qHooks(sql);
    const chk = hasSub(rows, "repo.checkpoint");
    const rst = hasSub(rows, "repo.restored");
    let lastLin: string | null = null;
    let lastRepo: string | null = null;
    let pruned = false;
    let accepted = 0;
    let enqueued = 0;

    for (const ev of events ?? []) {
      if (ev?.tenantId !== tenantId || !ev.eventId || !ev.lineage || (ev.eventType !== "repo.checkpoint" && ev.eventType !== "repo.restored")) continue;
      accepted++;
      if (!(ev.eventType === "repo.checkpoint" ? chk : rst)) continue;
      const ok = deliverUnseen(
        sql,
        ev.eventId,
        tenantId,
        ev.eventType,
        Number.isFinite(ev.createdAt) ? ev.createdAt : now,
        now,
        !pruned,
        () => {
          if (ev.lineage !== lastLin) {
            lastLin = ev.lineage;
            lastRepo = repoIdOf(sql, lastLin);
          }
          return { ...ev.data, repoId: lastRepo, tenantId };
        },
      );
      pruned = true;
      if (ok) enqueued++;
    }
    return { accepted, enqueued, subscribed: { checkpoint: chk, restored: rst } };
  });
  if (res.enqueued > 0) await kickTenantWebhookOutbox(t, now);
  return res;
}
