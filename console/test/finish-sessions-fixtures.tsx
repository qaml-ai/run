import { render } from "@testing-library/react";
import { vi } from "vitest";
import { api } from "@/lib/client/api";
import type { Run, RunsSummary, SessionDetail } from "@/lib/client/types";
import { SessionConversation } from "@/pages/sessions/session/conversation";

export const now = +new Date(2026, 11, 17, 12);
export const session: SessionDetail = {
  id: "s1", key: "Ben Walsh", agent: "support", status: "idle", activeRunId: null, lastRun: null,
  tenantId: "test", configHash: "config", engine: "pi", model: "example", keyScope: null,
  instructions: "", language: null, tools: [], mcpServers: [], builtins: [], approvalRequired: [], skills: [],
  queue: { mode: "each", windowMs: 0 }, repoId: null, branch: "main", spendLimitUsd: 10, idleTtlSeconds: 60,
  dreaming: { enabled: false, idleSeconds: 600 }, history: { enabled: true }, sandbox: { instanceType: "standard-1" },
  lineage: null, messageCount: 0, createdAt: +new Date(2026, 11, 8, 9), updatedAt: now,
};

export function run(id: string, startedAt: number, fields: Partial<Run> = {}): Run {
  return {
    id, startedAt, sessionId: session.id, sessionKey: session.key, sessionDeleted: false, agent: "support",
    actor: "", personId: "", goals: [], status: "completed", endedAt: null, durationMs: null, model: "example",
    configHash: "config", billingMode: "platform", errorCode: null, providerError: null, failedTools: [], vmMs: 0,
    activeMs: 0, firstTokenMs: null, firstToolMs: null, toolStepCount: 0, toolErrorCount: 0, filesChangedCount: 0,
    experimentId: null, experimentArm: null, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, ...fields,
  };
}

export function stubRuns(runs: Run[]) {
  vi.mocked(api.listRuns).mockResolvedValue({
    runs, count: runs.length, truncated: false, nextCursor: null,
    scope: { filters: { session: session.id }, timeRange: { since: session.createdAt, untilExclusive: now } },
  });
  vi.mocked(api.summarizeRuns).mockResolvedValue({
    totals: { runs: runs.length, costUsd: runs.reduce((total, r) => total + r.costUsd, 0), durationMs: { p50: null } },
    truncated: false, cut: false,
  } as RunsSummary);
}

export function renderConversation(runs: Run[]) {
  vi.stubGlobal("scrollTo", vi.fn());
  stubRuns(runs);
  vi.mocked(api.getSessionHistory).mockResolvedValue({
    messages: runs.toSorted((a, b) => a.startedAt - b.startedAt).map((r, i) => ({
      seq: i + 1, role: "user", at: r.startedAt, runId: r.id, text: `Question for ${r.id}`,
    })),
    earlier: null,
  });
  return render(
    <SessionConversation
      session={session} job={false} schedules={[]} refreshKey={0} waiting={false}
      records={{ data: [], loading: false }} sent={new Set()} onSent={vi.fn()}
    />,
  );
}
