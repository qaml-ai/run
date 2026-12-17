import { accountMap } from "@/lib/account-session";
import { useCallback, useSyncExternalStore } from "react";

/**
 * The runs this browser's console started with a message (`sendMessage`), by session: the newest 200 run ids. A run
 * sent from here names no person, so this is how the conversation knows the message was yours.
 */
const LIMIT = 200;
const keyOf = (sessionId: string) => `camelrun.sent-runs:${sessionId}`;

const listeners = new Set<() => void>();
/** Without storage (private windows, full quota) the record lasts this visit. */
const memory = accountMap<string, string>();
const cache = accountMap<string, { raw: string | null; ids: ReadonlySet<string> }>();

function rawIds(sessionId: string): string | null {
  // A write that storage refused is newer than what storage holds.
  const kept = memory.get(sessionId);
  if (kept !== undefined) return kept;
  try {
    return localStorage.getItem(keyOf(sessionId));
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
export function readSentRuns(sessionId: string): ReadonlySet<string> {
  const raw = rawIds(sessionId);
  const hit = cache.get(sessionId);
  if (hit && hit.raw === raw) return hit.ids;
  const ids = new Set(parse(raw));
  cache.set(sessionId, { raw, ids });
  return ids;
}

/** Remember that this console sent the message that started `runId`. */
export function rememberSentRun(sessionId: string, runId: string) {
  const ids = [runId, ...parse(rawIds(sessionId)).filter(id => id !== runId)].slice(0, LIMIT);
  const raw = JSON.stringify(ids);
  try {
    localStorage.setItem(keyOf(sessionId), raw);
    memory.delete(sessionId);
  } catch {
    // Kept in memory for this visit.
    memory.set(sessionId, raw);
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
  const read = useCallback(() => readSentRuns(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, read, read);
}
