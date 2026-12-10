// TenantDO durable repository webhook ingestion and fork emission.
// Lazy leaf importing only `./webhook-delivery-sql.ts` (zero runtime imports) so TenantDO stays under its split budget.
import type { EmitRepoEventsResult, RepoForkedFromInput, SealedRepoEvent } from "../camelfs/repo-events.ts";
import type { Tenant } from "./context.ts";
import { insertTenantWebhookDelivery, minTenantWebhookDueAt } from "./webhook-delivery-sql.ts";

const seenReady = new WeakSet<SqlStorage>();

function ensureSeen(sql: SqlStorage): void {
  if (seenReady.has(sql)) return;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS repo_event_seen(event_id TEXT PRIMARY KEY,seen_at INTEGER NOT NULL);" +
    "CREATE INDEX IF NOT EXISTS idx_repo_event_seen_at ON repo_event_seen(seen_at);",
  );
  seenReady.add(sql);
}

const normEv = (s: string) => s.replace(/^agent\./, "").replaceAll(".", "_");

function optInSubscribed(eventsJson: string, eventType: string): boolean {
  let val: unknown;
  try {
    val = JSON.parse(eventsJson);
  } catch {
    return false;
  }
  const items =
    typeof val === "string" && val.trim().length > 0
      ? [val]
      : Array.isArray(val)
        ? val.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : null;
  if (!items || !items.length) return false;
  const target = normEv(eventType);
  return items.some((s) => s === eventType || normEv(s) === target);
}

const runTx = <R>(t: Tenant, fn: () => R): R =>
  t.ctx.storage.transactionSync ? t.ctx.storage.transactionSync(fn) : fn();

const qHooks = (sql: SqlStorage) =>
  sql.exec<{ events_json: string }>("SELECT events_json FROM webhooks WHERE enabled=1").toArray();

const hasSub = (rows: Array<{ events_json: string }>, ev: string) =>
  rows.some((r) => optInSubscribed(r.events_json, ev));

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
  insertTenantWebhookDelivery(
    sql,
    eventId,
    { kind: "webhook", tenantId, eventType, eventId, createdAt, payload: buildPayload() },
    now,
    0,
  );
  return true;
}

function queueRepoForkedEventInTx(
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
 * Commits a newly forked repository row alongside its `repo.forked` delivery inside one TenantDO transaction
 * and kicks the outbound webhook alarm when subscribed.
 */
export async function commitForkRepo(
  t: Tenant,
  tenantId: string,
  repoId: string,
  lineage: string,
  ref: string,
  commit: string,
  createdAt: number,
  f: RepoForkedFromInput,
  writeRepo: () => void,
  kick: (t: Tenant, now: number) => Promise<void>,
): Promise<void> {
  const sql = t.ctx.storage.sql;
  ensureSeen(sql);
  const enqueued = runTx(t, () => {
    writeRepo();
    return queueRepoForkedEventInTx(sql, tenantId, repoId, lineage, ref, commit, createdAt, f);
  });
  if (enqueued) await kick(t, createdAt);
}

/**
 * Deduplicates `repo.checkpoint` and `repo.restored` events in `repo_event_seen`, attaches `repoId` when
 * registered, inserts subscribed deliveries onto `tenant_webhook_deliveries`, and kicks the outbox alarm.
 */
export async function emitRepoEvents(
  t: Tenant,
  events: SealedRepoEvent[],
  neverInit: (t: Tenant) => boolean,
  readProfile: (t: Tenant) => { id: string } | null,
  kick: (t: Tenant, now: number) => Promise<void>,
): Promise<EmitRepoEventsResult> {
  const profile = neverInit(t) ? null : readProfile(t);
  if (!profile) return { accepted: 0, enqueued: 0, subscribed: { checkpoint: false, restored: false } };
  const tenantId = profile.id;
  const now = Date.now();
  const sql = t.ctx.storage.sql;
  ensureSeen(sql);
  const { res, due } = runTx(t, () => {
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
    const res: EmitRepoEventsResult = { accepted, enqueued, subscribed: { checkpoint: chk, restored: rst } };
    // Re-check outbox when accepted > 0 so a deduped retry re-arms after a prior kick failure.
    return { res, due: enqueued > 0 ? now : accepted > 0 ? minTenantWebhookDueAt(sql) : null };
  });
  if (res.enqueued > 0 || (due !== null && due <= now)) await kick(t, now);
  return res;
}
