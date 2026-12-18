import { useSyncExternalStore } from "react";
import { GET_STARTED_FLOW } from "./onboarding-progress";
import { accountMap } from "./account-session";

const origins = ["website", "sentence", "code", "claude_code", "codex", "cursor", "claude", "chatgpt", "other"] as const;
export type Origin = typeof origins[number];
type Job = { session: string; run: string; first?: boolean; origin?: Origin };
type Progress = { chosen?: boolean; arrived?: Origin; helpers: string[]; demo?: boolean; pending: Job[]; success?: Job };
const progress = accountMap<string, Progress>();
let scope = "";
export const setSetupScope = (id: string) => { scope = id; };
export const setupScope = () => scope;
const key = () => `camelrun:setup-runs:${GET_STARTED_FLOW}:${scope}`;
const change = "camelrun:setup-runs";
const validId = (value: unknown) => typeof value === "string" && /^[\w-]+$/.test(value);
const validJob = (job: Job) => (job?.origin === undefined || origins.includes(job.origin)) && validId(job?.session) && validId(job?.run) && (job.first === true || job.first === undefined);

export function setupRuns(): Progress {
  const cached = progress.get(scope);
  if (cached) return cached;
  let result: Progress = { helpers: [], pending: [] };
  try {
    const row = JSON.parse(localStorage.getItem(key()) || "null");
    if (Array.isArray(row?.helpers) && row.helpers.every(validId) && Array.isArray(row.pending) && row.pending.every(validJob)) {
      result = {
        chosen: row.chosen === true, arrived: origins.includes(row.arrived) ? row.arrived : undefined,
        helpers: row.helpers, demo: row.demo === true, pending: row.pending,
        success: validJob(row.success) && row.success.first && !row.helpers.includes(row.success.session) ? row.success : undefined };
    }
  } catch { /* Storage unavailable. */ }
  progress.set(scope, result);
  return result;
}

export function saveProgress(next: Progress) {
  progress.set(scope, next);
  try { localStorage.setItem(key(), JSON.stringify(next)); } catch { /* In memory for this visit. */ }
  dispatchEvent(new Event(change));
}

function subscribe(update: () => void) {
  const reread = (event: StorageEvent) => {
    if (event.key === key()) {
      progress.delete(scope);
      update();
    }
  };
  addEventListener(change, update);
  addEventListener("storage", reread);
  return () => {
    removeEventListener(change, update);
    removeEventListener("storage", reread);
  };
}

export function choosePath() {
  const state = setupRuns();
  if (!state.chosen) saveProgress({ ...state, chosen: true });
}

export const useSetupRuns = () => useSyncExternalStore(subscribe, setupRuns);
export function useSetupNext() {
  const { pending, helpers, demo } = useSetupRuns();
  if (pending.some(job => job.first && !helpers.includes(job.session))) return "First job running";
  return demo ? "Next: build your own" : "Next: your first agent";
}
export const isHelper = (id: string) => setupRuns().helpers.includes(id);
