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

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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

export function repoEventsMutedAt(kv: KV, kind: "checkpoint" | "restored", now: number): boolean {
  if (typeof kv?.get === "function" && kv.get<string>(REPO_EVENTS_MODE_KEY) === "off") return true;
  const until = kvNum(kv, offKey(kind));
  return until !== null && until > now;
}

export function hasPendingRepoEvents(kv: KV): boolean {
  if (typeof kv?.get === "function" && kv.get<string>(REPO_EVENTS_MODE_KEY) === "off") return false;
  return list(kv, OUTBOX_PREFIX, 1).length > 0;
}

const blockedUntil = (kv: KV, now: number): number | null => {
  const until = kvNum(kv, BLOCKED_KEY);
  return until !== null && until > now ? until : null;
};

/** Counts and signals any still-pending events (when `meta`/`signal` provided), then clears repo-event storage. */
export function clearRepoEventsStorage(
  kv: KV,
  meta?: LineageMetaRef,
  signal?: (tenantId: string, detail: string) => void,
): void {
  if (meta && (typeof kv?.get !== "function" || kv.get<string>(REPO_EVENTS_MODE_KEY) !== "off")) {
    const pending = list(kv, OUTBOX_PREFIX).length;
    if (pending > 0) {
      logEvent("repo_event_delete_flush_dropped", { tenantId: meta.tenant_id, lineage: meta.lineage, pendingCount: pending }, { level: "error" });
      signal?.(meta.tenant_id, `repo event delete flush dropped ${pending} pending event${pending === 1 ? "" : "s"}`);
    }
  }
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
  let minAt: number | null = null;
  for (const [, v] of list<{ at?: number }>(kv, OUTBOX_PREFIX)) {
    const t = Number.isFinite(v?.at) ? v!.at! : 0;
    if (minAt === null || t < minAt) minAt = t;
  }
  if (minAt === null) return null;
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
  const seq = kvNum(kv, SEQ_KEY) ?? 1;
  kv.put(SEQ_KEY, seq + 1);
  const eventId = `evt_repo_${tag}_${lineage}_${seq}_${String(data.commit).slice(0, 12)}`;
  kv.put(`${READY_PREFIX}${String(seq).padStart(10, "0")}:${eventId}`, {
    o: openedAt,
    at,
    n: 0,
    e: { eventId, eventType, tenantId, lineage, createdAt, data: { lineage, tenantId, ...data, seq } as SealedRepoEvent["data"] },
  });
}

function sealCoalescingEntry(kv: KV, key: string, raw: unknown, lineage: string, now: number): void {
  if (!validDraft(raw)) throw new Error("bad draft");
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
  const key = `${COALESCE_PREFIX}${ref}`;
  const raw = kv.get(key);
  const draft = validDraft(raw) ? raw : null;
  if (raw !== undefined && !draft) kv.delete(key);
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

async function runFlush(
  ctx: DurableObjectState,
  getMeta: () => LineageMetaRef | null,
  now: number,
  host: RepoEventsHost,
  flushAll: boolean,
): Promise<{ hadError: boolean }> {
  const beforeDelete = flushAll;
  const { kv } = ctx.storage;
  const tx = <R>(fn: () => R) => ctx.storage.transactionSync(fn);
  const drop = (meta: LineageMetaRef, key: string, event: string, fields: Record<string, unknown>, err: unknown, detail: string) => {
    kv.delete(key);
    logEvent(event, { tenantId: meta.tenant_id, lineage: meta.lineage, ...fields, error: errMsg(err) }, { level: "error" });
    host.signal(meta.tenant_id, detail);
  };
  const seal = (meta: LineageMetaRef, flushNow: number, dueOnly: boolean, reason: string) => {
    for (const [k, raw] of list<CoalescingEntry>(kv, COALESCE_PREFIX)) {
      if (dueOnly && Number.isFinite(raw?.at) && raw.at > flushNow) continue;
      try {
        sealCoalescingEntry(kv, k, raw, meta.lineage, flushNow);
      } catch (err) {
        drop(meta, k, "repo_event_corrupt_row_dropped", { reason, rowKey: k }, err, `repo event corrupt row ${k} (${reason})`);
      }
    }
  };

  let hadError = false;
  for (;;) {
    const meta = getMeta();
    if (!meta) {
      for (const [k] of list(kv, OUTBOX_PREFIX)) kv.delete(k);
      return { hadError: false };
    }
    const flushNow = Math.max(now, Date.now());
    if (flushAll) {
      tx(() => {
        seal(meta, flushNow, false, "del");
        for (const [k, raw] of list<ReadyEntry>(kv, READY_PREFIX)) {
          if (raw && typeof raw === "object") kv.put(k, { ...raw, at: flushNow });
        }
        kv.delete(BLOCKED_KEY);
      });
      flushAll = false;
    }
    if (blockedUntil(kv, flushNow) !== null) break;

    const batch: Array<{ key: string; entry: ReadyEntry }> = [];
    tx(() => {
      seal(meta, flushNow, true, "seal");
      const claimUntil = flushNow + 60_000;
      for (const [k, raw] of list<ReadyEntry>(kv, READY_PREFIX)) {
        try {
          const e = raw?.e;
          if (!raw || !Number.isFinite(raw.o) || !Number.isFinite(raw.at) || !Number.isFinite(raw.n) || !e?.eventId || !e.data || typeof e.data !== "object" || (e.eventType !== REPO_EVENT_CHECKPOINT && e.eventType !== REPO_EVENT_RESTORED)) {
            throw new Error("bad event");
          }
          if (raw.at > flushNow) continue;
          const nextEntry: ReadyEntry = { o: raw.o, at: claimUntil, n: raw.n + 1, e };
          kv.put(k, nextEntry);
          batch.push({ key: k, entry: { ...nextEntry, n: raw.n } });
          if (batch.length >= 20) break;
        } catch (err) {
          drop(meta, k, "repo_event_corrupt_row_dropped", { reason: "parse", rowKey: k }, err, `repo event corrupt row ${k} (parse)`);
        }
      }
    });
    if (!batch.length) break;

    try {
      const res = await withTimeout(
        () => host.deliver(meta.tenant_id, batch.map((b) => b.entry.e)),
        host.ms(REPO_TIMING_HANDOFF_TIMEOUT),
        "repo event handoff",
      );
      if (!getMeta()) return { hadError };
      tx(() => {
        for (const item of batch) kv.delete(item.key);
        kv.delete(BLOCKED_KEY);
        if (res?.subscribed) {
          const offUntil = Date.now() + host.ms(REPO_TIMING_NO_SUB_TTL);
          for (const [k, on] of [["checkpoint", res.subscribed.checkpoint], ["restored", res.subscribed.restored]] as const) {
            if (on) kv.delete(offKey(k));
            else kv.put(offKey(k), offUntil);
          }
        }
      });
    } catch (err) {
      if (!getMeta()) return { hadError: true };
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
              meta,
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
        if (deferred) {
          for (const [k, raw] of list<ReadyEntry>(kv, READY_PREFIX)) {
            if (raw && typeof raw === "object" && (!Number.isFinite(raw.at) || raw.at < retryAt)) {
              kv.put(k, { ...raw, at: retryAt });
            }
          }
          kv.put(BLOCKED_KEY, retryAt);
          logEvent("repo_event_handoff_deferred", { reason: "missing_rpc_method", tenantId: meta.tenant_id, lineage: meta.lineage, batchSize: batch.length, retryAt }, { level: "warn" });
        } else if (genericBlockAt > 0) {
          kv.put(BLOCKED_KEY, genericBlockAt);
        } else {
          kv.delete(BLOCKED_KEY);
        }
      });
      break;
    }
    if (batch.length < 20) break;
  }
  if (!beforeDelete) {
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
): Promise<{ hadError: boolean }> {
  if (!hasPendingRepoEvents(ctx.storage.kv)) return Promise.resolve({ hadError: false });
  if (!beforeDelete) return runFlush(ctx, getMeta, now, host, false);
  const meta = getMeta();
  if (!meta) return Promise.resolve({ hadError: false });
  return withTimeout(() => runFlush(ctx, getMeta, now, host, true), host.ms(REPO_TIMING_DELETE_FLUSH_TIMEOUT), "repo flush").catch((err) => {
    console.warn("camelfs: repo delete flush", meta.lineage, errMsg(err));
    return { hadError: true };
  });
}
