// LineageDO durable repo-event outbox (SyncKvStorage), checkpoint coalescing, and TenantDO RPC handoff helpers.
import { logEvent, withTimeout } from "../lib/reliable.ts";
import { outboxBackoffMs } from "../lib/sql-outbox.ts";
import { isMissingRpcMethod } from "../tenant-rpc.ts";
import {
  REPO_EVENT_ALARM_MIN_RETRY_MS,
  REPO_EVENT_CHECKPOINT,
  REPO_EVENT_HANDOFF_MAX_ATTEMPTS,
  REPO_EVENT_RESTORED,
  REPO_TIMING_DELETE_FLUSH_TIMEOUT,
  REPO_TIMING_HANDOFF_TIMEOUT,
  REPO_TIMING_MISSING_MAX_AGE,
  REPO_TIMING_MISSING_RETRY,
  REPO_TIMING_NO_SUB_TTL,
  type EmitRepoEventsResult,
  type RepoEventSource,
  type RepoFileChangeCounts,
  type SealedRepoEvent,
} from "./repo-events.ts";

export const REPO_EVENTS_MODE_KEY = "repo_events";
const SEQ_KEY = "repo_event_seq";
const NEXT_AT_KEY = "repo_event_next_at";
const BLOCKED_KEY = "repo_events_handoff_blocked_until";
const offKey = (k: "checkpoint" | "restored") => `repo_events_off_until:${k}`;
const COALESCE_PREFIX = "re:c:";
const READY_PREFIX = "re:r:";
const OUTBOX_PREFIX = "re:";

type KV = DurableObjectStorage["kv"];

export interface LineageMetaRef {
  lineage: string;
  tenant_id: string;
}

export interface RepoEventsHost {
  deliver(tenantId: string, events: SealedRepoEvent[]): Promise<EmitRepoEventsResult>;
  signal(tenantId: string, detail: string): void;
  ms(index: number): number;
  arm(at: number): Promise<void>;
}

interface CoalescingDraft {
  tenantId: string;
  ref: string;
  commit: string;
  parentCommit: string | null;
  firstCommit?: string;
  commitCount: number;
  source: RepoEventSource;
  actor?: string;
  changes?: RepoFileChangeCounts;
}

interface CoalescingEntry {
  o: number;
  at: number;
  c: number;
  d: CoalescingDraft;
}

interface ReadyEntry {
  o: number;
  at: number;
  n: number;
  e: SealedRepoEvent;
}

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const list = <T = unknown>(kv: KV, prefix: string, limit?: number): Array<[string, T]> => {
  if (typeof kv?.list !== "function") return [];
  const it = kv.list<T>({ prefix, ...(limit ? { limit } : {}) });
  if (!it) return [];
  const out: Array<[string, T]> = [];
  for (const e of it) {
    if (typeof e?.[0] === "string" && e[0].startsWith(prefix)) {
      out.push(e);
      if (limit && out.length >= limit) break;
    }
  }
  return out;
};

const kvNum = (kv: KV, k: string): number | null => {
  if (typeof kv?.get !== "function") return null;
  const v = kv.get<number>(k);
  return Number.isFinite(v) ? v! : null;
};

const boundActor = (s?: string | null): string | undefined => {
  const t = typeof s === "string" ? s.trim() : "";
  return t && t !== "system" ? t.slice(0, 128) : undefined;
};

const inferSource = (ex: RepoEventSource | undefined, h: string, a: string): RepoEventSource =>
  ex || (h || a.startsWith("agent:") ? "agent" : a.startsWith("channel:") ? "channel" : a.startsWith("mcp") ? "mcp" : "api");

const validChanges = (ch: unknown): ch is RepoFileChangeCounts | undefined =>
  ch === undefined || (typeof ch === "object" && ch !== null && Number.isFinite((ch as RepoFileChangeCounts).added) && Number.isFinite((ch as RepoFileChangeCounts).modified) && Number.isFinite((ch as RepoFileChangeCounts).deleted));

const validDraft = (e: unknown): e is CoalescingEntry => {
  const c = e as CoalescingEntry | null;
  const d = c?.d;
  return !!(c && Number.isFinite(c.o) && Number.isFinite(c.c) && d?.commit && Number.isFinite(d.commitCount) && validChanges(d.changes) && d.tenantId && d.ref);
};

const validReady = (raw: unknown): raw is ReadyEntry => {
  const r = raw as ReadyEntry | null;
  const e = r?.e;
  return !!(r && Number.isFinite(r.o) && Number.isFinite(r.at) && Number.isFinite(r.n) && e?.eventId && e.tenantId && e.lineage && e.data && typeof e.data === "object" && (e.eventType === REPO_EVENT_CHECKPOINT || e.eventType === REPO_EVENT_RESTORED));
};

export function repoEventsMutedAt(kv: KV, kind: "checkpoint" | "restored", now: number): boolean {
  if (typeof kv?.get === "function" && kv.get<string>(REPO_EVENTS_MODE_KEY) === "off") return true;
  const until = kvNum(kv, offKey(kind));
  return until !== null && until > now;
}

export function hasPendingRepoEvents(kv: KV): boolean {
  if (typeof kv?.get === "function" && kv.get<string>(REPO_EVENTS_MODE_KEY) === "off") return false;
  return kvNum(kv, NEXT_AT_KEY) !== null || list(kv, OUTBOX_PREFIX, 1).length > 0;
}

const blockedUntil = (kv: KV, now: number): number | null => {
  const until = kvNum(kv, BLOCKED_KEY);
  return until !== null && until > now ? until : null;
};

export function clearRepoEventsStorage(kv: KV): void {
  for (const p of [OUTBOX_PREFIX, "repo_event"]) for (const [k] of list(kv, p)) kv.delete(k);
}

/** Creates an uncommitted-file change tracker gated by `on && !repoEventsMutedAt(kv, "checkpoint", now)`. */
export function changeTracker(kv: KV, now: number, treeMap: Map<string, unknown>, on: boolean) {
  const had = on && !repoEventsMutedAt(kv, "checkpoint", now) ? new Map<string, boolean>() : null;
  return {
    tracked: had !== null,
    mark(path: string) {
      if (had && !had.has(path)) had.set(path, treeMap.has(path));
    },
    done(changed: Iterable<string>): RepoFileChangeCounts | undefined {
      if (!had) return undefined;
      const c: RepoFileChangeCounts = { added: 0, modified: 0, deleted: 0 };
      for (const p of changed) {
        const b = had.get(p) ?? false;
        const a = treeMap.has(p);
        if (!b && a) c.added++;
        else if (b && !a) c.deleted++;
        else if (b && a) c.modified++;
      }
      return c;
    },
  };
}

export function nextRepoEventAlarmTarget(kv: KV, failed = false): number | null {
  if ((typeof kv?.get === "function" && kv.get<string>(REPO_EVENTS_MODE_KEY) === "off") || typeof kv?.list !== "function") return null;
  let minAt = kvNum(kv, NEXT_AT_KEY);
  if (minAt === null) {
    for (const [, v] of list<{ at?: number }>(kv, OUTBOX_PREFIX)) {
      const t = Number.isFinite(v?.at) ? v!.at! : 0;
      if (minAt === null || t < minAt) minAt = t;
    }
    if (minAt === null) return null;
    if (typeof kv.put === "function") kv.put(NEXT_AT_KEY, minAt);
  }
  const now = Date.now();
  const blk = blockedUntil(kv, now);
  const target = blk !== null && minAt < blk ? blk : minAt;
  return failed || target <= now ? Math.max(target, now + REPO_EVENT_ALARM_MIN_RETRY_MS) : target;
}

function putReady(
  kv: KV,
  tag: string,
  eventType: typeof REPO_EVENT_CHECKPOINT | typeof REPO_EVENT_RESTORED,
  lineage: string,
  tenantId: string,
  createdAt: number,
  openedAt: number,
  at: number,
  data: Record<string, unknown>,
): void {
  const cur = kvNum(kv, NEXT_AT_KEY);
  const hadAny = cur !== null || list(kv, OUTBOX_PREFIX, 1).length > 0;
  const seq = kvNum(kv, SEQ_KEY) ?? 1;
  kv.put(SEQ_KEY, seq + 1);
  const eventId = `evt_repo_${tag}_${lineage}_${seq}_${String(data.commit).slice(0, 12)}`;
  kv.put(`${READY_PREFIX}${String(seq).padStart(10, "0")}:${eventId}`, {
    o: openedAt,
    at,
    n: 0,
    e: { eventId, eventType, tenantId, lineage, createdAt, data: { lineage, tenantId, ...data, seq } as SealedRepoEvent["data"] },
  });
  if (cur !== null ? at < cur : !hadAny) kv.put(NEXT_AT_KEY, at);
}

function sealCoalescingEntry(kv: KV, key: string, raw: unknown, lineage: string, now: number): void {
  if (!validDraft(raw)) throw new Error("bad draft");
  const cur = kvNum(kv, NEXT_AT_KEY);
  const oldAt = Number.isFinite(raw.at) ? raw.at : 0;
  const { o, c, d } = raw;
  const coalesced = d.commitCount > 1;
  const data: CoalescingDraft & { coalesced: boolean; windowMs?: number } = {
    ...d,
    coalesced,
    ...(coalesced ? { windowMs: Math.max(0, c - o) } : {}),
  };
  if (!coalesced) delete data.firstCommit;
  kv.delete(key);
  putReady(kv, "chk", REPO_EVENT_CHECKPOINT, lineage, d.tenantId, c, o, now, data as unknown as Record<string, unknown>);
  if (cur !== null && oldAt <= cur && now > oldAt) kv.delete(NEXT_AT_KEY);
}

/** Records a durable checkpoint in the trailing coalescing outbox and returns the alarm timestamp, if any. */
export function recordCheckpointEvent(
  kv: KV,
  tenantId: string,
  ref: string,
  commit: string,
  parentCommit: string | null,
  explicit: RepoEventSource | undefined,
  holder: string,
  author: string,
  changes: RepoFileChangeCounts | undefined,
  now: number,
  coalesceMs: number,
  maxWaitMs: number,
  tracked = changes !== undefined,
): number | null {
  if (repoEventsMutedAt(kv, "checkpoint", now)) return null;
  const cur = kvNum(kv, NEXT_AT_KEY);
  const key = `${COALESCE_PREFIX}${ref}`;
  const raw = kv.get(key);
  const draft = validDraft(raw) ? raw : null;
  const hadAnyBefore = !draft && raw === undefined ? cur !== null || list(kv, OUTBOX_PREFIX, 1).length > 0 : true;
  if (raw !== undefined && !draft) {
    kv.delete(key);
    kv.delete(NEXT_AT_KEY);
  }
  const prev = draft?.d ?? null;
  const actor = boundActor(author) ?? prev?.actor;
  const o = draft ? draft.o : now;
  const dueAt = prev ? Math.min(o + Math.max(coalesceMs, maxWaitMs), now + coalesceMs) : now + coalesceMs;
  const incoming = tracked ? changes : undefined;
  const mergedChanges = prev
    ? prev.changes && incoming
      ? { added: prev.changes.added + incoming.added, modified: prev.changes.modified + incoming.modified, deleted: prev.changes.deleted + incoming.deleted }
      : undefined
    : incoming;
  kv.put(key, {
    o,
    at: dueAt,
    c: now,
    d: {
      tenantId,
      ref,
      commit,
      parentCommit: prev ? prev.parentCommit : parentCommit,
      firstCommit: prev ? prev.firstCommit : commit,
      commitCount: prev ? prev.commitCount + 1 : 1,
      source: inferSource(explicit, holder, author),
      ...(actor ? { actor } : {}),
      ...(mergedChanges ? { changes: mergedChanges } : {}),
    },
  } satisfies CoalescingEntry);
  if (!draft) {
    if (raw === undefined && (cur !== null ? dueAt < cur : !hadAnyBefore)) kv.put(NEXT_AT_KEY, dueAt);
  } else {
    const oldAt = Number.isFinite(draft.at) ? draft.at : 0;
    if (cur !== null && dueAt < cur) kv.put(NEXT_AT_KEY, dueAt);
    else if (cur === null || (oldAt <= cur && dueAt > oldAt)) {
      if (list(kv, OUTBOX_PREFIX, 2).length <= 1) kv.put(NEXT_AT_KEY, dueAt);
      else kv.delete(NEXT_AT_KEY);
    }
  }
  const blk = blockedUntil(kv, now);
  return blk !== null ? Math.max(dueAt, blk) : dueAt;
}

/** Seals any open coalescing checkpoint for `ref`, records `repo.restored` when subscribed, and returns alarm target. */
export function recordRestoredEvent(
  kv: KV,
  meta: LineageMetaRef,
  ref: string,
  commit: string,
  previousCommit: string,
  targetCommit: string,
  explicit: RepoEventSource | undefined,
  holder: string,
  author: string,
  now: number,
): number | null {
  if (kv.get<string>(REPO_EVENTS_MODE_KEY) === "off") return null;
  const rMuted = repoEventsMutedAt(kv, "restored", now);
  if (rMuted && repoEventsMutedAt(kv, "checkpoint", now)) return null;

  let sealed = false;
  const key = `${COALESCE_PREFIX}${ref}`;
  const openRaw = kv.get(key);
  if (openRaw !== undefined) {
    try {
      sealCoalescingEntry(kv, key, openRaw, meta.lineage, now);
      sealed = true;
    } catch {
      kv.delete(key);
      kv.delete(NEXT_AT_KEY);
    }
  }
  const blk = blockedUntil(kv, now);
  if (rMuted) return sealed ? (blk ?? now) : null;
  const actor = boundActor(author);
  putReady(kv, "restore", REPO_EVENT_RESTORED, meta.lineage, meta.tenant_id, now, now, blk ?? now, {
    ref,
    commit,
    parentCommit: previousCommit,
    previousCommit,
    targetCommit,
    source: inferSource(explicit, holder, author) === "agent" ? "agent" : "api",
    ...(actor ? { actor } : {}),
  });
  return blk ?? now;
}

/** Seals any remaining drafts and retains undelivered `re:r:` rows across `deleteLineage` (never drops silently). */
export function retainOrClearRepoEventsOnDelete(
  kv: KV,
  meta: LineageMetaRef,
  now: number,
  signal: (tenantId: string, detail: string) => void,
): number {
  if (kv.get<string>(REPO_EVENTS_MODE_KEY) === "off") {
    clearRepoEventsStorage(kv);
    return 0;
  }
  for (const [k, raw] of list<CoalescingEntry>(kv, COALESCE_PREFIX)) {
    try {
      sealCoalescingEntry(kv, k, raw, meta.lineage, now);
    } catch (err) {
      kv.delete(k);
      logEvent("repo_event_corrupt_row_dropped", { tenantId: meta.tenant_id, lineage: meta.lineage, reason: "del", rowKey: k, error: errMsg(err) }, { level: "error" });
      signal(meta.tenant_id, `repo event corrupt row ${k} (del)`);
    }
  }
  const readyRows = list<ReadyEntry>(kv, READY_PREFIX);
  if (!readyRows.length) {
    clearRepoEventsStorage(kv);
    return 0;
  }
  kv.delete(REPO_EVENTS_MODE_KEY);
  kv.delete(offKey("checkpoint"));
  kv.delete(offKey("restored"));
  kv.delete(NEXT_AT_KEY);

  // If the delete-flush timed out mid-RPC before its catch tx ran, pull any 60 s claim down to normal backoff.
  if (blockedUntil(kv, now) === null) {
    let abortBlockAt = 0;
    for (const [k, raw] of readyRows) {
      if (!validReady(raw)) {
        kv.delete(k);
        logEvent("repo_event_corrupt_row_dropped", { tenantId: meta.tenant_id, lineage: meta.lineage, reason: "del", rowKey: k, error: "bad event" }, { level: "error" });
        signal(meta.tenant_id, `repo event corrupt row ${k} (del)`);
      } else if (raw.n >= REPO_EVENT_HANDOFF_MAX_ATTEMPTS) {
        kv.delete(k);
        const ev = raw.e;
        logEvent("repo_event_handoff_dropped", { tenantId: ev.tenantId, lineage: ev.lineage, attempts: raw.n, eventId: ev.eventId, eventType: ev.eventType, error: "delete flush exceeded max attempts" }, { level: "error" });
        signal(ev.tenantId, `repo event ${ev.eventType} ${ev.eventId} after ${raw.n} attempts`);
      } else if (raw.at > now + 5_000) {
        const retryAt = now + outboxBackoffMs(Math.max(0, raw.n - 1), 300_000);
        kv.put(k, { ...raw, at: retryAt });
        abortBlockAt = Math.max(abortBlockAt, retryAt);
      }
    }
    if (abortBlockAt > 0) kv.put(BLOCKED_KEY, abortBlockAt);
  }

  const remaining = list(kv, READY_PREFIX).length;
  if (!remaining) {
    clearRepoEventsStorage(kv);
    return 0;
  }
  logEvent("repo_event_delete_flush_deferred", { tenantId: meta.tenant_id, lineage: meta.lineage, pendingCount: remaining }, { level: "warn" });
  return remaining;
}

async function runFlush(
  ctx: DurableObjectState,
  getMeta: () => LineageMetaRef | null,
  now: number,
  host: RepoEventsHost,
  flushAll: boolean,
  signal?: AbortSignal,
): Promise<{ hadError: boolean }> {
  const { kv } = ctx.storage;
  const tx = <R>(fn: () => R) => ctx.storage.transactionSync(fn);
  const drop = (tenantId: string, lineage: string, key: string, event: string, fields: Record<string, unknown>, err: unknown, detail: string) => {
    kv.delete(key);
    kv.delete(NEXT_AT_KEY);
    logEvent(event, { tenantId, lineage, ...fields, error: errMsg(err) }, { level: "error" });
    host.signal(tenantId, detail);
  };
  const seal = (meta: LineageMetaRef, flushNow: number, dueOnly: boolean, reason: string) => {
    for (const [k, raw] of list<CoalescingEntry>(kv, COALESCE_PREFIX)) {
      if (dueOnly && Number.isFinite(raw?.at) && raw.at > flushNow) continue;
      try {
        sealCoalescingEntry(kv, k, raw, meta.lineage, flushNow);
      } catch (err) {
        drop(meta.tenant_id, meta.lineage, k, "repo_event_corrupt_row_dropped", { reason, rowKey: k }, err, `repo event corrupt row ${k} (${reason})`);
      }
    }
  };

  let hadError = false;
  for (;;) {
    if (signal?.aborted) return { hadError: true };
    const meta = getMeta();
    const startedLineage = meta?.lineage ?? null;
    const flushNow = Math.max(now, Date.now());
    if (flushAll) {
      tx(() => {
        if (meta) seal(meta, flushNow, false, "del");
        for (const [k, raw] of list<ReadyEntry>(kv, READY_PREFIX)) {
          if (raw && typeof raw === "object") kv.put(k, { ...raw, at: flushNow });
        }
        kv.delete(BLOCKED_KEY);
        kv.delete(NEXT_AT_KEY);
      });
      flushAll = false;
    }
    if (blockedUntil(kv, flushNow) !== null) break;

    const batch: Array<{ key: string; entry: ReadyEntry }> = [];
    let batchTenantId: string | null = null;
    let skippedOtherTenant = false;
    tx(() => {
      if (meta) seal(meta, flushNow, true, "seal");
      else for (const [k] of list(kv, COALESCE_PREFIX)) drop("", "", k, "repo_event_corrupt_row_dropped", { reason: "orphaned", rowKey: k }, "no lineage_meta", `repo event corrupt row ${k} (orphaned)`);
      const claimUntil = flushNow + 60_000;
      for (const [k, raw] of list<ReadyEntry>(kv, READY_PREFIX)) {
        try {
          if (!validReady(raw)) throw new Error("bad event");
          if (raw.at > flushNow) continue;
          const e = raw.e;
          if (batchTenantId === null) batchTenantId = e.tenantId;
          else if (e.tenantId !== batchTenantId) {
            skippedOtherTenant = true;
            continue;
          }
          const nextEntry: ReadyEntry = { o: raw.o, at: claimUntil, n: raw.n + 1, e };
          kv.put(k, nextEntry);
          kv.delete(NEXT_AT_KEY);
          batch.push({ key: k, entry: { ...nextEntry, n: raw.n } });
          if (batch.length >= 20) break;
        } catch (err) {
          const ev = (raw as ReadyEntry | null)?.e;
          drop(ev?.tenantId ?? meta?.tenant_id ?? "", ev?.lineage ?? meta?.lineage ?? "", k, "repo_event_corrupt_row_dropped", { reason: "parse", rowKey: k }, err, `repo event corrupt row ${k} (parse)`);
        }
      }
      if (!batch.length && list(kv, OUTBOX_PREFIX, 1).length === 0) {
        if (!meta) clearRepoEventsStorage(kv);
        else kv.delete(NEXT_AT_KEY);
      }
    });
    if (!batch.length || !batchTenantId) break;

    try {
      const res = await withTimeout(
        () => host.deliver(batchTenantId!, batch.map((b) => b.entry.e)),
        host.ms(REPO_TIMING_HANDOFF_TIMEOUT),
        "repo event handoff",
        signal ? { signal } : {},
      );
      if (signal?.aborted || (startedLineage !== null && getMeta()?.lineage !== startedLineage)) return { hadError: true };
      tx(() => {
        for (const item of batch) kv.delete(item.key);
        kv.delete(BLOCKED_KEY);
        kv.delete(NEXT_AT_KEY);
        if (startedLineage !== null && getMeta()?.lineage === startedLineage && res?.subscribed) {
          const offUntil = Date.now() + host.ms(REPO_TIMING_NO_SUB_TTL);
          for (const [k, on] of [["checkpoint", res.subscribed.checkpoint], ["restored", res.subscribed.restored]] as const) {
            if (on) kv.delete(offKey(k));
            else kv.put(offKey(k), offUntil);
          }
        }
        if (!getMeta() && list(kv, OUTBOX_PREFIX, 1).length === 0) clearRepoEventsStorage(kv);
      });
    } catch (err) {
      if (signal?.aborted || (startedLineage !== null && getMeta()?.lineage !== startedLineage)) return { hadError: true };
      hadError = true;
      const errNow = Date.now();
      const missing = isMissingRpcMethod(err, "emitRepoEvents");
      const maxAgeMs = host.ms(REPO_TIMING_MISSING_MAX_AGE);
      const retryAt = errNow + host.ms(REPO_TIMING_MISSING_RETRY);
      tx(() => {
        let deferred = false;
        let genericBlockAt = 0;
        for (const { key, entry } of batch) {
          const ageMs = errNow - entry.o;
          const attempts = entry.n + 1;
          const ev = entry.e;
          if (missing ? ageMs >= maxAgeMs : attempts >= REPO_EVENT_HANDOFF_MAX_ATTEMPTS) {
            drop(
              ev.tenantId,
              ev.lineage,
              key,
              "repo_event_handoff_dropped",
              { ...(missing ? { reason: "missing_rpc_method_expired", ageMs } : { attempts }), eventId: ev.eventId, eventType: ev.eventType },
              err,
              `repo event ${ev.eventType} ${ev.eventId} ${missing ? `dropped after ${Math.round(ageMs / 1000)}s (TenantDO missing emitRepoEvents)` : `after ${attempts} attempts`}`,
            );
          } else if (missing) {
            deferred = true;
            kv.put(key, { ...entry, at: retryAt });
          } else {
            const itemRetryAt = errNow + outboxBackoffMs(attempts - 1, 300_000);
            if (itemRetryAt > genericBlockAt) genericBlockAt = itemRetryAt;
            kv.put(key, { ...entry, at: itemRetryAt, n: attempts });
          }
        }
        kv.delete(NEXT_AT_KEY);
        if (deferred) {
          for (const [k, raw] of list<ReadyEntry>(kv, READY_PREFIX)) {
            if (raw && typeof raw === "object" && (!Number.isFinite(raw.at) || raw.at < retryAt)) kv.put(k, { ...raw, at: retryAt });
          }
          kv.put(BLOCKED_KEY, retryAt);
          logEvent("repo_event_handoff_deferred", { reason: "missing_rpc_method", tenantId: batchTenantId, lineage: startedLineage ?? batch[0]!.entry.e.lineage, batchSize: batch.length, retryAt }, { level: "warn" });
        } else if (genericBlockAt > 0) {
          kv.put(BLOCKED_KEY, genericBlockAt);
        } else {
          kv.delete(BLOCKED_KEY);
        }
        if (!getMeta() && list(kv, OUTBOX_PREFIX, 1).length === 0) clearRepoEventsStorage(kv);
      });
      break;
    }
    if (batch.length < 20 && !skippedOtherTenant) break;
  }
  if (!signal?.aborted) {
    const nextAt = nextRepoEventAlarmTarget(kv, hadError);
    if (nextAt !== null) await host.arm(nextAt);
  }
  return { hadError };
}

/** Seals due coalescing entries, claims ready batches, hands off to `TenantDO.emitRepoEvents`, and schedules retries. */
export function flushRepoEventsOutbox(
  ctx: DurableObjectState,
  getMeta: () => LineageMetaRef | null,
  now: number,
  host: RepoEventsHost,
  beforeDelete = false,
  signal?: AbortSignal,
): Promise<{ hadError: boolean }> {
  if (!hasPendingRepoEvents(ctx.storage.kv)) return Promise.resolve({ hadError: false });
  if (!beforeDelete || signal) return runFlush(ctx, getMeta, now, host, beforeDelete, signal);
  const meta = getMeta();
  if (!meta) return Promise.resolve({ hadError: false });
  return withTimeout((s) => runFlush(ctx, getMeta, now, host, true, s), host.ms(REPO_TIMING_DELETE_FLUSH_TIMEOUT), "repo flush").catch((err) => {
    console.warn("camelfs: repo delete flush", meta.lineage, errMsg(err));
    return { hadError: true };
  });
}
