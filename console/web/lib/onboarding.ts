import * as Schema from "effect/Schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { pollWhileVisible, useApi, type AgentSummary, type ApiToken, type UsageResponse } from "@/lib/api";

const StartSchema = Schema.Literal("code");
export type Start = typeof StartSchema.Type;
const isStart = Schema.is(StartSchema);

export const startFrom = (search: string): Start | undefined => {
  const start = new URLSearchParams(search).get("start");
  return isStart(start) ? start : undefined;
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
    if (agent.key === PLAYGROUND_KEY || !agentHasRun(agent)) continue;
    if (agent.key === FIRST_AGENT_KEY) return agent;
    if (!latest || agent.updatedAt > latest.updatedAt) latest = agent;
  }
  return latest;
}

export const SETUP_ESTABLISHED_MS = 24 * 60 * 60 * 1000;

/** An account with an agent of its own older than a day goes straight to Overview. Usage covers only 90 days. */
export function established(agents?: AgentSummary[], now = Date.now()): boolean {
  return !!agents?.some(agent => agent.key !== PLAYGROUND_KEY && now - agent.createdAt > SETUP_ESTABLISHED_MS);
}

export interface Step {
  id: string;
  label: string;
  done: boolean;
}

export function isSessionToken(token: ApiToken): boolean {
  return Boolean(token.current);
}

export function userTokens(tokens?: ApiToken[]): ApiToken[] {
  return (tokens ?? []).filter(token => !isSessionToken(token));
}

export function codeSteps({
  tokens,
  agents,
  usage,
}: {
  tokens?: ApiToken[];
  agents?: AgentSummary[];
  usage?: UsageResponse;
}): Step[] {
  const ran = (usage?.days ?? []).some(row => (!row.kind || row.kind === "turn") && row.responses > 0);
  // Labels are the sidebar card's "Next: …", short enough not to truncate there.
  return [
    { id: "try", label: "Talk to an agent", done: !!agents?.length && ran },
    { id: "key", label: "Create an API key", done: userTokens(tokens).length > 0 },
    { id: "code", label: "Call it from code", done: ran && !!agents?.some(agent => agent.key !== PLAYGROUND_KEY && agentHasRun(agent)) },
  ];
}

export const complete = (steps: Step[]) => steps.every(step => step.done);

/**
 * The Get started checklist, from the account's real state. `enabled: false` fetches nothing
 * (setup was skipped or finished, and Get started isn't open).
 */
export function useOnboarding(poll?: number, enabled = true) {
  const tokens = useApi<{ tokens: ApiToken[] }>(enabled ? "/v2/tokens" : undefined);
  const agents = useApi<{ agents: AgentSummary[] }>(enabled ? "/v2/agents" : undefined);
  const usage = useApi<UsageResponse>(enabled ? "/v2/usage?days=90" : undefined);
  const tokenList = tokens.data?.tokens;
  const agentList = agents.data?.agents;
  const code = codeSteps({ tokens: tokenList, agents: agentList, usage: usage.data });
  const [tryStep, keyStep, codeStep] = code;
  const needsRun = !tryStep.done || !codeStep.done;
  usePoll(() => {
    if (!keyStep.done) void tokens.reload();
    if (needsRun) {
      void agents.reload();
      void usage.reload();
    }
  }, poll ?? 0, enabled && !!poll && (!keyStep.done || needsRun));
  const loaded = !!tokenList && !!agentList && !!usage.data;
  const failed = !loaded && !!(tokens.error || agents.error || usage.error);
  const old = loaded && established(agentList);
  useEffect(() => {
    if (old) finishSetup();
  }, [old]);

  // The code step went from waiting to done while this console was open: that run is the "Your agent is live" moment.
  // Remembered for this browser session, so a reload keeps it and a later visit sees the plain finished steps.
  const codeDone = codeStep.done;
  const sawWaiting = useRef(false);
  const live = loaded && codeDone && (sawWaiting.current || setupLiveHere());
  useEffect(() => {
    if (!loaded) return;
    if (!codeDone) sawWaiting.current = true;
    else if (sawWaiting.current) markSetupLive();
  }, [loaded, codeDone]);

  const { reload: reloadTokens } = tokens, { reload: reloadAgents } = agents, { reload: reloadUsage } = usage;
  const reload = useCallback(
    async () => void (await Promise.all([reloadTokens(), reloadAgents(), reloadUsage()])),
    [reloadTokens, reloadAgents, reloadUsage],
  );
  return { tokens, agents, usage, tokenList, agentList, code, loaded, failed, established: old, complete: loaded && complete(code), live, reload };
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

/** Get started uses this to refresh its steps every 3s while step 3 waits for a run. */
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

const SetupStateSchema = Schema.Literals(["skipped", "done"]);
type SetupState = typeof SetupStateSchema.Type;
const isSetupState = Schema.is(SetupStateSchema);
const SETUP_EVENT = "camelrun:setup";
const memory = new Map<string, SetupState>();
let account = "";

/** The shell names the signed-in account, so a skip on a shared browser applies to that account only. */
export function setSetupAccount(id: string) {
  account = id;
}

const storageKey = () => `camelrun:setup:${account}`;

function readSetup(): SetupState | undefined {
  const remembered = memory.get(storageKey());
  if (remembered) return remembered;
  try {
    const stored = localStorage.getItem(storageKey());
    return isSetupState(stored) ? stored : undefined;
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

// ---- The code step finished in this browser session (sessionStorage: a reload keeps it, a new tab doesn't).

const liveHere = new Set<string>();
const liveKey = () => `camelrun:setup-live:${account}`;

/** Remembers, for this browser session, that the code step finished while the console was open. */
export function markSetupLive() {
  liveHere.add(liveKey());
  try {
    sessionStorage.setItem(liveKey(), "1");
  } catch {
    // Blocked storage keeps it for this page's life only.
  }
}

export function setupLiveHere(): boolean {
  if (liveHere.has(liveKey())) return true;
  try {
    return sessionStorage.getItem(liveKey()) === "1";
  } catch {
    return false;
  }
}

/** For tests: forget remembered choices kept in memory. */
export const resetSetupMemory = () => {
  memory.clear();
  liveHere.clear();
};
