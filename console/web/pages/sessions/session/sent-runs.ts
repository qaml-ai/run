import { accountMap } from "@/lib/account-session";
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";

/**
 * The runs this browser's console started with a message (`sendMessage`), by session: the newest 200 run ids. A run
 * sent from here names no person, so this is how the conversation knows the message was yours.
 */
const LIMIT = 200;
export const SentRunScope = createContext<string | undefined>(undefined);
export function sentRunScope({ tenantId, accountId }: { tenantId: string; accountId?: string }) {
  return tenantId && accountId ? JSON.stringify([tenantId, accountId]) : undefined;
}
const keyOf = (scope: string, sessionId: string) => `camelrun.sent-runs.v2:${scope}:${sessionId}`;
const none: ReadonlySet<string> = new Set();

/** The old keys have no owner, so they can't be assigned to whoever signs in next. */
export function discardUnscopedSentRuns() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("camelrun.sent-runs:")) localStorage.removeItem(key);
    }
  } catch { /* Storage may be blocked. The old keys are never read. */ }
}

const listeners = new Set<() => void>();
/** Without storage (private windows, full quota) the record lasts this visit. */
const memory = accountMap<string, string>();
const cache = accountMap<string, { raw: string | null; ids: ReadonlySet<string> }>();

function rawIds(key: string): string | null {
  // A write that storage refused is newer than what storage holds.
  const kept = memory.get(key);
  if (kept !== undefined) return kept;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parse(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** The runs this browser sent in a session, as stored now. */
export function readSentRuns(scope: string | undefined, sessionId: string): ReadonlySet<string> {
  if (!scope) return none;
  const key = keyOf(scope, sessionId);
  const raw = rawIds(key);
  const hit = cache.get(key);
  if (hit && hit.raw === raw) return hit.ids;
  const ids = new Set(parse(raw));
  cache.set(key, { raw, ids });
  return ids;
}

/** Remember that this console sent the message that started `runId`. */
export function rememberSentRun(scope: string | undefined, sessionId: string, runId: string) {
  if (!scope) return;
  const key = keyOf(scope, sessionId);
  const ids = [runId, ...parse(rawIds(key)).filter(id => id !== runId)].slice(0, LIMIT);
  const raw = JSON.stringify(ids);
  try {
    localStorage.setItem(key, raw);
    memory.delete(key);
  } catch {
    // Kept in memory for this visit.
    memory.set(key, raw);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another tab of the console can send too.
  addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    removeEventListener("storage", listener);
  };
}

/** The runs this browser sent in the session, newest 200. Key it by the session's id, never by its name. */
export function useSentRuns(sessionId: string): ReadonlySet<string> {
  const scope = useContext(SentRunScope);
  const read = useCallback(() => readSentRuns(scope, sessionId), [scope, sessionId]);
  return useSyncExternalStore(subscribe, read, read);
}
