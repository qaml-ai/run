import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { pollWhileVisible, useApi, type AgentSummary, type ApiToken } from "@/lib/api";
import type { AgentIndexState } from "./agent-index";
import { isHelper, setSetupScope, setupScope, useSetupRuns } from "./setup-runs";
import { setOnboardingProgress, trackOnboarding } from "./onboarding-events";
import { GET_STARTED_FLOW, onboardingEventsEnabled } from "./onboarding-progress";

export type Start = "code";

export const startFrom = (search: string): Start | undefined => {
  const start = new URLSearchParams(search).get("start");
  return start === "code" ? start : undefined;
};

export const startNext = (pathname: string, search: string) => {
  const start = startFrom(search);
  return start && /^\/console\/(start)?$/.test(pathname) ? `/console/?start=${start}` : undefined;
};

/** The playground's agent key: one per account via PUT /v2/agents/playground. */
export const PLAYGROUND_KEY = "playground";
/** The agent the Get started code snippet creates. */
export const FIRST_AGENT_KEY = "my-first-agent";

/** The API has no run source field, so use activity since creation as a proxy for having a run. */
export const agentHasRun = (agent: AgentSummary) => !!agent.running || agent.updatedAt > agent.createdAt;

/** The agent credited for the code step. */
export function codeAgent(agents?: AgentSummary[]): AgentSummary | undefined {
  let latest: AgentSummary | undefined;
  for (const agent of agents ?? []) {
    if (agent.key === PLAYGROUND_KEY || isHelper(agent.id) || !agentHasRun(agent)) continue;
    if (agent.key === FIRST_AGENT_KEY) return agent;
    if (!latest || agent.updatedAt > latest.updatedAt) latest = agent;
  }
  return latest;
}

export const SETUP_ESTABLISHED_MS = 24 * 60 * 60 * 1000;

/** An account with an agent of its own older than a day goes straight to Overview. Usage covers only 90 days. */
export function established(agents?: AgentSummary[], now = Date.now()): boolean {
  return !!agents?.some(agent => !isHelper(agent.id) && agent.key !== PLAYGROUND_KEY && now - agent.createdAt > SETUP_ESTABLISHED_MS);
}

export function isSessionToken(token: ApiToken): boolean {
  return Boolean(token.current);
}

export function userTokens(tokens?: ApiToken[]): ApiToken[] {
  return (tokens ?? []).filter(token => !isSessionToken(token));
}

type Index = Pick<AgentIndexState, "agents" | "error"> & { reload(): Promise<void> };

/** The shell owns the session index. Only an attributed successful first job completes setup. */
export function useOnboarding(index: Index, poll = 0, enabled = true) {
  const progress = useSetupRuns();
  const tokens = useApi<{ tokens: ApiToken[] }>(enabled ? "/v2/tokens" : undefined);
  const tokenList = tokens.data?.tokens;
  const agentList = index.agents;
  const loaded = !!tokenList && !!agentList;
  const failed = !loaded && !!(tokens.error || index.error);
  const old = loaded && established(agentList);
  const complete = !!progress.success;
  const needsTokens = !tokenList || (!complete && !userTokens(tokenList).length);
  usePoll(() => {
    if (needsTokens) void tokens.reload();
    if (!agentList) void index.reload();
  }, poll, enabled && !!poll && (needsTokens || !agentList));

  // Snapshot before child view effects, including restored milestones and changes on other pages.
  const reached = complete ? 3 : progress.arrived ? 2 : progress.chosen ? 1 : 0;
  useLayoutEffect(() => {
    if (!enabled || !onboardingEventsEnabled()) return;
    setOnboardingProgress(reached);
    if (loaded && !old) reportProgress(reached, progress);
  }, [enabled, loaded, old, progress, reached, tokenList, agentList]);
  useEffect(() => {
    if (old) finishSetup();
  }, [old]);

  const reload = useCallback(async () => {
    await Promise.all([tokens.reload(), index.reload()]);
  }, [tokens.reload, index.reload]);
  return { pending: progress.pending.length, tokens, tokenList, agentList, loaded, failed, established: old, complete: loaded && complete, reload };
}

/**
 * `?start=code` always opens Get started. Home shows Overview for closed, failed, established,
 * or complete setup, and Get started for incomplete setup. Undefined while setup is loading.
 */
export function homePage(
  search: string,
  setup: { closed: boolean; loaded: boolean; complete: boolean; failed?: boolean; established?: boolean },
): "start" | "overview" | undefined {
  if (startFrom(search)) return "start";
  if (setup.closed || setup.failed || setup.established) return "overview";
  if (!setup.loaded) return undefined;
  return setup.complete ? "overview" : "start";
}

/** Refresh only missing setup inputs while the console is visible. */
export function usePoll(callback: () => unknown, ms: number, enabled: boolean) {
  const latest = useRef(callback);
  useEffect(() => {
    latest.current = callback;
  }, [callback]);

  useEffect(() => {
    if (!enabled) return;
    return pollWhileVisible(() => latest.current(), ms);
  }, [enabled, ms]);
}

// ---- Skipping or finishing setup, remembered per account in this browser (no API for it yet).

type SetupState = "skipped" | "done";
const SETUP_EVENT = "camelrun:setup";
const memory = new Map<string, SetupState>();
const reported = new Map<string, Set<string>>();
let account = "";

/** The shell names the signed-in account, so a skip on a shared browser applies to that account only. */
export function setSetupAccount(id: string, scope = id) {
  setSetupScope(scope);
  account = id;
}

const storageKey = () => `camelrun:setup:${account}`;

/** First observation on this page load, including when no steps are done yet, distinguishes load from live. */
function reportProgress(reached: number, progress: ReturnType<typeof useSetupRuns>) {
  const key = `camelrun:setup-reported:${GET_STARTED_FLOW}:${setupScope()}`;
  const observation = reported.has(key) ? "live" : "load";
  const seen = reported.get(key) ?? new Set<string>();
  reported.set(key, seen);
  if (!reached) return;
  try {
    for (const id of localStorage.getItem(key)?.split(",") ?? []) seen.add(id);
  } catch { /* Keep the in-memory reports. */ }
  const previous = seen.size;
  const milestones = ["path_chosen", "agent_arrived", "first_job"];
  const origins = [observation, progress.arrived, progress.success?.origin];
  for (const [i, step] of milestones.slice(0, reached).entries()) {
    if (!seen.has(step) && trackOnboarding({ type: "step_done", step, option: origins[i] ?? observation })) seen.add(step);
  }
  if (seen.size === previous) return;
  try {
    localStorage.setItem(key, [...seen].join(","));
  } catch { /* Keep the in-memory reports. */ }
}

function readSetup(): SetupState | undefined {
  const remembered = memory.get(storageKey());
  if (remembered) return remembered;
  try {
    const stored = localStorage.getItem(storageKey());
    return stored === "skipped" || stored === "done" ? stored : undefined;
  } catch {
    return undefined;
  }
}

function writeSetup(state: SetupState) {
  memory.set(storageKey(), state);
  try {
    localStorage.setItem(storageKey(), state);
  } catch {
    // Private windows and blocked storage keep the choice for this page's life only.
  }
  dispatchEvent(new Event(SETUP_EVENT));
}

/** "Skip setup" on Get started: home becomes Overview and the sidebar's progress card goes away. */
export const skipSetup = () => writeSetup("skipped");
export const setupSkipped = () => readSetup() === "skipped";
/** The shell calls this once every step is done, so the card never comes back (say, after a key is revoked). */
export const finishSetup = () => {
  if (!readSetup()) writeSetup("done");
};
/** Skipped or finished: Get started is only reachable on purpose (/console/start). */
export const setupClosed = () => !!readSetup();

export function useSetupClosed() {
  const [closed, setClosed] = useState(setupClosed);
  useEffect(() => {
    const update = () => setClosed(setupClosed());
    update();
    addEventListener(SETUP_EVENT, update);
    addEventListener("storage", update);
    return () => {
      removeEventListener(SETUP_EVENT, update);
      removeEventListener("storage", update);
    };
  }, []);
  return closed;
}

/** For tests: forget remembered choices kept in memory. */
export const resetSetupMemory = () => {
  memory.clear();
  reported.clear();
};
