import type { AgentIndexSource } from "../../agent-index";
import type { AgentList, AgentPage, AgentSummary } from "../../api";
import type { Session, SessionQuery, Sessions } from "../types";
import { API, withQuery } from "./paths";
import type { SessionPage, SessionRow } from "./wire";

// The shell's head and walked pages. agent-index.ts's HEAD_LIMIT must stay equal (a test checks it).
export const INDEX_LIMIT = 200;

export function sessionsPath({ agent, channel, prefix, state, modelDiffers, order = "recent", limit = INDEX_LIMIT, cursor }: SessionQuery = {}) {
  return withQuery(API.sessions, { limit, order, prefix, agent, channel, state, modelDiffers, cursor });
}

export function sessionState(state: AgentSummary["state"]): Session["state"] {
  return state === "active" || state === "waiting" || state === "queued" || state === "idle" ? state : undefined;
}

export function common(row: SessionRow | AgentSummary) {
  return {
    id: row.id, key: row.key, model: row.model, effectiveModel: row.effectiveModel, keyScope: row.keyScope,
    repoId: row.repoId, branch: row.branch, createdAt: row.createdAt, updatedAt: row.updatedAt,
    failedRuns24h: row.failedRuns24h, state: sessionState(row.state), handedOff: row.handedOff,
  };
}

export function sessionPage({ sessions, total, counts, failures24h, nextCursor }: SessionPage, cursor?: string): Sessions {
  return {
    sessions: sessions.map(row => ({
      ...common(row), agent: row.agent, isRunning: row.isRunning, waitingForAnswer: row.waitingForAnswer, lastRun: row.lastRun,
    })),
    total, counts, failures24h,
    nextCursor: nextCursor ?? undefined, complete: !nextCursor && !cursor,
  };
}

// The shell, search and legacy pages share one index. Preserve its existing row and count names.
function indexPage({ sessions, counts, failures24h, total, nextCursor }: SessionPage): AgentList & AgentPage {
  return {
    agents: sessions.map(row => ({
      ...common(row), definition: row.agent, running: row.isRunning, needsInput: row.waitingForAnswer, latestRun: row.lastRun,
    })),
    counts: counts && { total: counts.total, needsInput: counts.waitingForAnswer, latestFailed: counts.lastRunFailed },
    failures24h: failures24h && { runs: failures24h.runs, agents: failures24h.sessions },
    total, nextCursor: nextCursor ?? undefined,
  };
}

export const sessionIndexSource: AgentIndexSource = {
  headPath: sessionsPath(),
  pagePath: sessionsPath(),
  parse: data => indexPage(data as SessionPage),
};
