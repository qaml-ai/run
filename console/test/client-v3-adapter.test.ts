import { createRequire } from "node:module";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentIndex } from "@/lib/agent-index";
import { getUsage } from "@/lib/client/v3/usage";
import { ymd } from "@/lib/local-day";
import { useSessionEvents } from "@/lib/client/sessions";
import { selectApi } from "@/lib/client/api";
import type {
  Admission, AdmissionSummary, Events, ExperimentDetail, ExperimentResults, Limits, Me, People, PersonDetail, SummaryQuery,
} from "@/lib/client/types";
import { ApiError } from "@/lib/api";
import { HEAD_LIMIT } from "@/lib/agent-index";
import { INDEX_LIMIT } from "@/lib/client/v3/session-index";
import { v3Api } from "@/lib/client/v3/adapter";
import type * as Wire from "@/lib/client/v3/wire";

const { api } = selectApi(true);
const {
  getIssue, setIssueState, getRun, listHistory, findRuns, listRunErrors,
  getAgent, listAgents, listSessions, getSession, useSessionIndex, listRuns, summarizeRuns, listIssues, sql, listSteps, isAnalyticsUnavailable,
  listAdmissionEvents, summarizeAdmission, getPerson, listPeople, getGoal, listGoals, listEvents,
  getExperiment, getExperimentResults, listExperiments, getMe, getLimits, getBudget, listModels,
} = api;

const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const reply = (data: unknown, status = 200) => fetcher.mockResolvedValueOnce(Response.json(data, { status }));
function last(path: string) {
  const [url, init] = fetcher.mock.calls.at(-1)!;
  const target = new URL(url, location.origin);
  expect(target.pathname).toBe("/console/v3/" + path);
  return { ...init, query: Object.fromEntries(target.searchParams) };
}
beforeEach(() => { vi.stubGlobal("fetch", fetcher); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetcher.mockReset();
});

const since = Date.UTC(2026, 11, 8);
const until = Date.UTC(2026, 11, 15);
const window = { since, until };
const wireWindow = { since: String(since), until: String(until - 1) };
const binding = { agentId: "agent_1", agentName: "Support", agent: "support" };
const identity = { ...binding, sessionId: "agt_1", sessionKey: "ticket-1", personId: "visitor", userId: "visitor" };
const timeRange = { since, untilExclusive: until };
const timed = { tenantId: "tenant", halfOpen: true, since: new Date(since).toISOString(), until: new Date(until).toISOString() } as const;
const indexedWindow = { since, until: until - 1 };
const usage = { inputTokens: 100, outputTokens: 15, cacheReadTokens: 10, cacheWriteTokens: 0, costUsd: 0.0812 };
const coverage = {
  source: "runs_index", dataStartAt: timed.since, freshnessLagMs: 24, queueDepth: 1, deliveryFailures: 2, deliveryDrops: 0,
  truncated: false, sampled: false, pipelineConfigured: { runs: true, calls: false, errors: true },
  costs: { pendingCount: 1, unresolvedCount: 0, estimatedCount: null, unpricedCount: null,
    estimatedNote: "BYOK costs are estimates.", openrouterPricingUrl: "https://openrouter.ai/models" },
} as const;
const run = {
  ...identity, ...usage, id: "run_1", runId: "run_1", title: "Help", handedOff: false, sessionDeleted: false, status: "failed", actor: "web", errorCode: "timeout",
  goals: [{ goal: "purchase", source: "customer", at: since + 500 }], startedAt: since, endedAt: since + 1500,
  durationMs: 1500, model: "example", failedTools: ["lookup"], configHash: "abc", billingMode: "byok",
  providerError: null, error: { layer: "tool", category: "timeout", rawCode: "timeout", retryable: true },
  vmMs: 42, activeMs: 1000, firstTokenMs: 123, firstToolMs: 456, toolCallCount: 2, toolErrorCount: 1, filesChangedCount: 4,
  experimentId: "exp_1", experimentArm: "candidate", consoleUrl: "link",
} satisfies Wire.RunRow;
const runPage = {
  countName: "runs", count: 1, runs: [run], cut: false, truncated: false, coverage, nextCursor: null,
  scope: { ...timed, timeRange, filters: {} },
} satisfies Wire.Runs;
const session = {
  ...binding, kind: "customer", state: "idle", agentRevision: 3, handoffTools: ["escalate"], handedOff: false,
  id: "agt_1", key: "ticket-1", model: "example", effectiveModel: "example", keyScope: null,
  repoId: null, branch: "main", isRunning: false, createdAt: since, updatedAt: until, waitingForAnswer: false, failedRuns24h: 2,
  lastRun: { id: "run_1", status: "failed", at: since, error: { code: "timeout", providerError: "busy" } },
} satisfies Wire.SessionRow;
const failures24h = { sessions: 1, runs: 2 };
const counts = { total: 2, waitingForAnswer: 1, lastRunFailed: 1 };
const sessionPage = {
  sessions: [session, { ...session, id: "agt_2", state: "waiting", waitingForAnswer: true,
    lastRun: { id: "r2", status: "input_required", at: since } }],
  total: 2, counts, failures24h, nextCursor: null, complete: true,
} satisfies Wire.SessionPage;
const meta = { scope: { filters: {} }, coverage: { source: "tenant", truncated: false, sampled: false }, nextCursor: null };

it.each([true, false])("passes handedOff=%s to both index reads and filters the SQL day series", async handedOff => {
  const filters = { handedOff };
  const scope = { ...runPage.scope, filters };
  reply({ ...runPage, scope });
  expect((await listRuns({ ...window, handedOff })).scope.filters).toEqual(filters);
  expect(last("runs").query).toEqual({ ...wireWindow, handedOff: String(handedOff) });
  reply({ ...dailySummary(window, 1), groupBy: "model", scope });
  expect((await summarizeRuns({ ...window, handedOff, groupBy: "model" })).scope.filters).toEqual(filters);
  expect(last("runs/summary").query).toEqual({ ...wireWindow, handedOff: String(handedOff), groupBy: "model" });
  reply({ ...dailySummary(window, 1), scope });
  fetcher.mockImplementationOnce(async (_, init) => {
    const { sql } = JSON.parse(String(init.body));
    return Response.json(dailySql(await executeDays(sql, [since, since + 1, since + 2])));
  });
  const result = await summarizeRuns({ ...window, handedOff, groupBy: "day" });
  expect(result.groups).toMatchObject([{ runs: 1, completed: Number(handedOff), failed: Number(!handedOff) }]);
  expect(last("analytics/sql").method).toBe("POST");
});

it.each([undefined, true, false])("daily status and error filters honor receipts with handedOff=%s", async handedOff => {
  // All three terminals failed with timeout. Their markers are standard, handoff and unknown.
  fetcher.mockImplementation(async (url, init) => {
    if (!url.endsWith("/analytics/sql")) return Response.json(dailySummary(window, 3));
    const { sql } = JSON.parse(String(init.body));
    return Response.json(dailySql(await executeDays(sql, [since, since + 1, since + 2])));
  });
  const query = { ...window, groupBy: "day", handedOff } as const;
  const completed = handedOff === false ? 0 : 1;
  const failed = handedOff === undefined ? 2 : handedOff ? 0 : 1;
  const filters: SummaryQuery["status"][] = [undefined, ["completed", "failed"], "completed", "failed"];
  for (const status of filters) {
    const result = await summarizeRuns({ ...query, status });
    const c = status === "failed" ? 0 : completed;
    const f = status === "completed" ? 0 : failed;
    expect(result.groups).toMatchObject(c + f ? [{ runs: c + f, completed: c, failed: f }] : []);
  }
  const errors = await summarizeRuns({ ...query, errorCode: "timeout" });
  expect(errors.groups).toMatchObject(failed ? [{ runs: failed, completed: 0, failed }] : []);
});

it("reads one slot series with an inclusive wire end and preserves coverage and nullable limits", async () => {
  const bucketMs = 3_600_000;
  const controller = new AbortController();
  for (const agent of [undefined, "support"]) {
    const groupBy = agent ? "agent" : "tenant";
    const filters = agent ? { agent } : {};
    const bucket = {
      start: since, end: since + bucketMs, peakAt: since + 600, running: 4, queued: 3,
      queuedByCause: { concurrency: 2, rate_limit: 1 }, limit: agent ? null : 4, limitScope: "tenant" as const,
      atLimitMs: agent ? 0 : 20000, transitions: 5,
    };
    const page = {
      scope: { tenantId: "tenant", groupBy, bucketMs, timeRange, filters },
      coverage: { source: "slot_history", sampled: false, availableSince: since, untilExclusive: since + bucketMs, truncated: true },
      nextCursor: null,
    } as const;
    reply({ ...page, buckets: [{ ...bucket, agentId: agent ? "agent_1" : null }] } satisfies Wire.SlotHistory);
    const result = await api.getSlotHistory({ ...window, bucketMs, agent }, controller.signal);
    expect(last("slots/history").query).toEqual({ ...wireWindow, bucketMs: String(bucketMs), groupBy, ...filters });
    expect(last("slots/history").signal).toBe(controller.signal);
    expect(result).toEqual({ ...page, buckets: [bucket] });
  }
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("rejects invalid bucket sizes and a 289th slot bucket without rounding", async () => {
  const q = { since, until: since + 2880, bucketMs: 10 };
  for (const bucketMs of [0, -1, 9.5, NaN, Infinity]) {
    await expect(api.getSlotHistory({ ...q, bucketMs })).rejects.toThrow(/positive integer/);
  }
  await expect(api.getSlotHistory({ ...q, until: q.until + 1 })).rejects.toThrow(/288 buckets/);
  expect(fetcher).not.toHaveBeenCalled();
  reply({ ...meta, buckets: [] });
  await api.getSlotHistory(q);
  expect(last("slots/history").query.bucketMs).toBe("10");
});

it("reads agents by slug and maps inherited agents and rosters", async () => {
  const agent = {
    id: "agent_1", name: "Support", slug: "support", createdAt: since, updatedAt: until,
    config: {
      handoffTools: ["escalate"], model: "example", instructions: "Help", tools: [{ name: "lookup", deferred: true }], builtins: ["history", "tool_search"],
      definition: "base", runLimits: { maxIdenticalToolCalls: 3 },
      webTools: { search: { userLocation: { country: "US" }, allowedDomains: ["example.org"] } },
      delegateRoster: { definitions: ["triage"], inline: null }, workflowRoster: null,
      historyStores: ["tickets"], memoryStores: [{ storeId: "notes", access: "read_write" }],
      queue: { mode: "each" }, browser: { provider: "cloudflare", engine: "chromium" },
      compactOnIdle: { enabled: true }, delegate: { defaultBranch: "shared" }, admission: "queue",
      outputSchema: { type: "object" }, outputSchemaRetries: 1, whileRunning: "steer", maxSteps: 10,
    },
  } satisfies Wire.AgentRow;
  reply({ ...meta, agents: [agent] });
  const [listed] = await listAgents();
  expect(listed).toMatchObject({ id: "agent_1", name: "Support" });
  expect(listed.config).toMatchObject({
    handoffTools: ["escalate"],
    agent: "base", runLimits: { maxIdenticalToolSteps: 3 },
    webTools: { search: { location: { country: "US" }, allowedDomains: ["example.org"] } },
    delegateRoster: { agents: ["triage"], inline: null }, workflowRoster: null,
    memoryStores: agent.config.memoryStores, builtins: agent.config.builtins, outputSchemaRetries: 1,
  });
  expect(listed.config).not.toHaveProperty("definition");
  expect(last("agents").query).toEqual({});
  reply({ ...meta, ...agent });
  expect(await getAgent("support")).toEqual(listed);
  last("agents/support");
});

it("translates session filters, failure details, history and the last run", async () => {
  const row = { ...session, state: "active", isRunning: true, handedOff: true } as const;
  reply({ ...sessionPage, sessions: [row], nextCursor: "1", total: 3, complete: false } satisfies Wire.SessionPage);
  const page = await listSessions({ agent: "support", channel: "inbox+sales", prefix: "ticket", modelDiffers: true, limit: 1 });
  expect(last("sessions").query).toEqual({
    agent: "support", channel: "inbox+sales", order: "recent", prefix: "ticket", modelDiffers: "true", limit: "1",
  });
  expect(page).toMatchObject({
    sessions: [{ agent: "support", key: "ticket-1", lastRun: session.lastRun, waitingForAnswer: false, isRunning: true,
      failedRuns24h: 2, state: "active", handedOff: true }],
    total: 3, nextCursor: "1", complete: false, failures24h,
  });
  for (const key of ["definition", "running", "needsInput", "latestRun", "agentId", "agentName", "agentRevision"]) {
    expect(page.sessions[0]).not.toHaveProperty(key);
  }
  reply({ ...sessionPage, sessions: [{ ...session, state: "deleting" }] });
  const next = await listSessions({ cursor: page.nextCursor, order: "id" });
  expect(last("sessions").query).toEqual({ cursor: "1", order: "id", limit: "200" });
  expect(next.complete).toBe(false);
  expect(next.nextCursor).toBeUndefined();
  expect(next.sessions[0].state).toBeUndefined();
  reply({ ...sessionPage, sessions: [{ ...session, state: "queued" }] });
  expect((await listSessions({ state: "queued" })).sessions[0].state).toBe("queued");
  expect(last("sessions").query.state).toBe("queued");
  const detail = {
    ...binding, kind: "customer", state: "waiting", handedOff: false, agentRevision: 3, handoffTools: [],
    id: session.id, key: session.key, model: "example", tenantId: "tenant", engine: "pi",
    keyScope: null, instructions: "Help", language: null, tools: [], mcpServers: [], createdAt: since, updatedAt: until,
    builtins: ["history"], approvalRequired: [], skills: [], queue: { mode: "each", windowMs: 0 },
    repoId: null, lineage: null, branch: "main", idleTtlSeconds: 90, spendLimitUsd: 2, configHash: "abc",
    history: { enabled: true }, historyIndex: { messages: 5, scannedThrough: 7, rowsWritten: 6 },
    defaultMemoryStoreId: "notes", dreaming: { enabled: false, idleSeconds: 60 }, channel: { id: "ch", kind: "web" },
    sandbox: { instanceType: "standard-2" }, sandboxStatus: { state: "pending" },
    delegateRoster: { definitions: ["triage"], inline: null }, runLimits: { maxIdenticalToolCalls: null },
    webTools: { search: { userLocation: { city: "Chicago" } } },
    status: "idle", activeRunId: null, messageCount: 5, lastRun: {
      ...binding, id: "run_1", sessionId: "agt_1", startedAt: since, status: "failed", configHash: "abc",
      idempotencyKey: null, text: "", output: null, batchedInto: null, filesChanged: [],
      inputs: [{ id: "q", runId: "run_1", toolCallId: "c", kind: "question", prompt: {}, status: "expired", expiresAt: until }],
      toolCalls: [{ id: "c", name: "lookup", ok: false }], runLimits: { maxIdenticalToolCalls: 4 },
      error: { code: "timeout", message: "Timed out", providerError: "busy" },
      usage: { ...usage, vmMs: 42, firstToolMs: 456, activeMs: 500, browserCalls: 2 },
    },
  } satisfies Wire.SessionView;
  reply(detail);
  const result = await getSession("ticket/1");
  expect(result).toMatchObject({
    runLimits: { maxIdenticalToolSteps: null }, webTools: { search: { location: { city: "Chicago" } } },
    agent: "support", state: "waiting", handedOff: false, configHash: "abc", historyIndex: detail.historyIndex, defaultMemoryStoreId: "notes",
    channel: detail.channel, sandboxStatus: detail.sandboxStatus, delegateRoster: { agents: ["triage"] },
    lastRun: {
      sessionId: "agt_1", usage: { ...usage, vmMs: 42, firstToolMs: 456, activeMs: 500, browserSteps: 2 },
      error: detail.lastRun.error, runLimits: { maxIdenticalToolSteps: 4 },
      inputs: [{ stepId: "c" }], toolSteps: detail.lastRun.toolCalls,
    },
  });
  expect(result.lastRun?.inputs[0]).not.toHaveProperty("toolCallId");
  expect(result.lastRun).not.toHaveProperty("agentId");
  expect(result.lastRun).not.toHaveProperty("toolCalls");
  expect(result.lastRun?.usage).not.toHaveProperty("agentMs");
  last("sessions/ticket%2F1");
  reply({ ...detail, agent: null, state: "deleting", lastRun: null });
  expect(await getSession("ticket/1")).toMatchObject({ agent: null, state: undefined, lastRun: null });
  const sandbox = { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 } };
  const vmMsByInstanceType = { "custom:8:24576:40000": 42 };
  reply({ ...detail, sandbox, lastRun: { ...detail.lastRun, usage: { ...detail.lastRun.usage, vmMsByInstanceType } } } satisfies Wire.SessionView);
  expect(await getSession("ticket/1")).toMatchObject({ sandbox, lastRun: { usage: { vmMsByInstanceType } } });
});

it("shares the shell index and its account counts across session subscribers", async () => {
  expect(api).toBe(v3Api);
  reply(sessionPage);
  const { result } = renderHook(() => ({
    first: useSessionIndex({ enabled: true }), second: useSessionIndex({ enabled: true }), legacy: useAgentIndex(),
  }));
  await waitFor(() => expect(result.current.second.data?.counts).toEqual(counts));
  expect(result.current.first.data).toMatchObject({
    sessions: [{ waitingForAnswer: true, state: "waiting" }, { agent: "support", state: "idle", handedOff: false }],
    failures24h, complete: true,
  });
  expect(result.current.legacy).toMatchObject({
    counts: { total: 2, needsInput: 1, latestFailed: 1 }, failures24h: { agents: 1, runs: 2 },
    agents: [{ needsInput: true }, { definition: "support", running: false, latestRun: session.lastRun }],
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toBe("/console/v3/sessions?limit=200&order=recent");
});

it("walks the shared index and normalizes cursors and session fields", async () => {
  const head = {
    ...sessionPage, sessions: Array.from({ length: 200 }, (_, i) => ({ ...session, id: "s" + i })),
    total: 201, nextCursor: "pg+/=", complete: false,
  };
  const tail = { ...sessionPage, total: 201, sessions: [{ ...session, updatedAt: since, handedOff: true }] };
  reply(head);
  reply(head);
  reply(tail);
  const { result } = renderHook(() => useSessionIndex({ enabled: true }));
  await waitFor(() => expect(result.current.data?.complete).toBe(true));
  expect(result.current.data?.sessions).toHaveLength(201);
  expect(result.current.data?.sessions.at(-1)).toMatchObject({ agent: "support", state: "idle", handedOff: true });
  const path = "/console/v3/sessions?limit=200&order=recent";
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([path, path, path + "&cursor=pg%2B%2F%3D"]);
});

it("maps run filters and scope, including false, and passes opaque cursors intact", async () => {
  const q = { ...window, session: "agt_1", agent: "support", personId: "visitor", goalHit: false, limit: 1, personFirstSeenUntil: until };
  const receipt = { tool: "escalate", callId: "x", at: until };
  const handed = { ...run, status: "completed", handedOff: true, handoff: receipt, errorCode: null, error: null } as const;
  reply({
    ...runPage, runs: [run, handed], count: 2, nextCursor: "pg+/=", truncated: true, cut: true, coverage: { ...coverage, truncated: true },
    scope: { ...timed, timeRange, filters: {
      session: "agt_1", agent: "support", personId: "visitor", personFirstSeenUntil: until - 1,
      userFirstSeenUntil: until - 1, userId: "visitor", goalHit: false, status: ["failed", "cancelled"],
    } },
  } satisfies Wire.Runs);
  const page = await listRuns({ ...q, status: ["failed", "cancelled"] });
  expect(last("runs").query).toEqual({
    ...wireWindow, session: "agt_1", agent: "support", personId: "visitor", goalHit: "false", status: "failed,cancelled",
    personFirstSeenUntil: String(until - 1), limit: "1",
  });
  expect(page.scope).toEqual({ ...timed, timeRange, filters: {
    session: "agt_1", agent: "support", personId: "visitor", personFirstSeenUntil: until, goalHit: false, status: ["failed", "cancelled"],
  } });
  expect(page).toMatchObject({ countName: "runs", cut: true, coverage: { pipelineConfigured: { runs: true, steps: false, errors: true } } });
  expect(page.runs[0]).toMatchObject({
    id: "run_1", agent: "support", personId: "visitor", sessionId: "agt_1", sessionKey: "ticket-1", sessionDeleted: false,
    ...usage, goals: run.goals, error: run.error, failedTools: ["lookup"], firstToolMs: 456, activeMs: 1000, toolStepCount: 2, filesChangedCount: 4,
    experimentArm: "candidate", consoleUrl: "link",
  });
  expect(page.runs[0]).toMatchObject({ title: "Help", handedOff: false });
  expect(page.runs[1]).toMatchObject({ title: "Help", handedOff: true, handoff: receipt });
  for (const key of ["agentId", "agentName", "userId", "runId", "agentMs", "toolCallCount"]) {
    expect(page.runs[0]).not.toHaveProperty(key);
  }
  reply({ ...runPage, runs: [{ ...run, agent: null, agentId: null, agentName: null, title: null }] });
  expect((await listRuns(window)).runs[0]).toMatchObject({ agent: "", title: null });
  reply({ ...runPage, runs: [], count: 0 });
  expect((await listRuns({ ...q, cursor: page.nextCursor! })).nextCursor).toBeNull();
  expect(last("runs").query.cursor).toBe("pg+/=");
});

it("supports non-calendar summary groupings and maps counts, windows and conversions", async () => {
  const entry = {
    ...usage, key: "all", runs: 4, completed: 3, failed: 1, cancelled: 0, active: 0, failureRate: .25,
    distinctPeople: 2, distinctUsers: 2, distinctActors: 3, goalHits: 1, toolCalls: 5, toolErrors: 1,
    durationMs: { p50: 1500, p90: 3000 }, firstTokenMs: { p50: null, p90: null },
    conversion: { goal: "resolved", eligibleUsers: 2, convertedUsers: 1, userConversionRate: .5, eligiblePeople: 2, convertedPeople: 1, personConversionRate: .5,
      eligibleRuns: 4, convertedRuns: 1, runConversionRate: .25, hitsBySource: { runtime: 1, customer: 0, model: 0, unknown: 0 } },
  } satisfies Wire.Entry;
  for (const groupBy of ["model", "session", "personId", "actor", "configHash", "errorCode"] as const) {
    const group = groupBy === "session" ? { ...entry, key: "agt_1", sessionKey: "ticket-1", sessionDeleted: true, consoleUrl: null }
      : groupBy === "personId" ? { ...entry, key: "p", firstSeen: since, lastSeen: null, aliasCount: 1 } : entry;
    reply({
      countName: "runs", groupBy, scope: { ...timed, timeRange, filters: { goal: "resolved" }, groupBy },
      window: indexedWindow, scannedWindow: { ...indexedWindow, since: since + 100 }, scannedRows: 20_000,
      counts: { matchedRuns: 4, failedRuns: 1, distinctPeople: 2, goalHits: 1, groupsReturned: 1, groupsTotal: 1 },
      groups: [group], totals: entry, coverage: { ...coverage, truncated: true }, cut: true, truncated: true,
    } satisfies Wire.Summary);
    const summary = await summarizeRuns({ ...window, groupBy, goal: "resolved" });
    expect(last("runs/summary").query).toEqual({ ...wireWindow, groupBy, goal: "resolved" });
    expect(summary).toMatchObject({
      groupBy, scope: { groupBy, timeRange }, window, scannedWindow: { since: since + 100, until }, scannedRows: 20_000,
      counts: { distinctPeople: 2, groupsReturned: 1, goalHits: 1 }, coverage: { truncated: true }, cut: true,
      totals: { distinctPeople: 2, toolSteps: 5, durationMs: entry.durationMs, conversion: {
        eligiblePeople: 2, convertedPeople: 1, personConversionRate: .5, runConversionRate: .25, hitsBySource: entry.conversion.hitsBySource,
      } },
    });
    expect(summary.totals).not.toHaveProperty("distinctUsers");
    expect(summary.totals.conversion).not.toHaveProperty("eligibleUsers");
    if (groupBy === "session") expect(summary.groups[0]).toMatchObject({ sessionKey: "ticket-1", sessionDeleted: true, consoleUrl: null });
    if (groupBy === "personId") expect(summary.groups[0]).toMatchObject({ firstSeen: since, lastSeen: null, aliasCount: 1 });
  }
});

function dailySummary(bounds: { since: number; until: number }, count: number, truncated = false) {
  const window = { since: bounds.since, until: bounds.until - 1 };
  return {
    window, scannedWindow: window, scope: { filters: { session: "agt_1" } }, groupBy: "day", count,
    groups: [{ key: "UTC", runs: 99, events: 99 }], coverage: { ...coverage, truncated }, truncated,
    counts: { matchedRuns: count, distinctPeople: 1 },
    totals: { key: "all", runs: count, distinctPeople: 1, toolCalls: count * 2, events: count, p90WaitMs: 42 },
  };
}

function dailySql(rows: unknown[], truncated = false) {
  return {
    rows, scope: { tables: ["runs", "admission_events"] }, cut: false, truncated: false,
    coverage: { ...coverage, source: "iceberg", truncated },
  };
}

// Exercise the actual v3 grammar, then execute the logical query against tenant-local fixtures.
async function executeDays(statement: string, times: number[]) {
  const guard = await vi.importActual<{
    guardAndRewriteSql: (sql: string, options: { tenantId: string; schemaVersion: "v3" }) => unknown;
  }>("../../v2/worker/src/observability/sql-guard.ts");
  guard.guardAndRewriteSql(statement, { tenantId: "tenant", schemaVersion: "v3" });
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE runs (ts TEXT, session_id TEXT, run_id TEXT, agent TEXT, status TEXT,
      actor TEXT, user_id TEXT, cost_usd REAL, tool_call_count INTEGER, input_tokens INTEGER,
      output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, handoff BOOLEAN, error_code TEXT);
      CREATE TABLE admission_events (ts TEXT, session_id TEXT, status TEXT, model TEXT, actor TEXT, duration_ms INTEGER);
      CREATE TABLE outcomes (session_id TEXT, run_id TEXT, goal_slug TEXT);
      CREATE TABLE calls (session_id TEXT, run_id TEXT, call_kind TEXT, tool_name TEXT, ok INTEGER);`);
    for (const [i, time] of times.entries()) {
      const ts = new Date(time).toISOString();
      db.prepare("INSERT INTO runs VALUES (?, 'agt_1', ?, 'support', 'failed', ?, 'u', .1, 2, 1, 2, 3, 4, ?, 'timeout')")
        .run(ts, String(i), "O'Brien", i < 2 ? i : null);
      db.prepare("INSERT INTO admission_events VALUES (?, 'agt_1', 'queue_expired', 'agent', ?, 40)").run(ts, "O'Brien");
      db.prepare("INSERT INTO calls VALUES ('agt_1', ?, 'tool', 'lookup', FALSE)").run(String(i));
      db.prepare("INSERT INTO outcomes VALUES ('agt_1', ?, 'resolved')").run(String(i));
    }
    return db.prepare(statement).all();
  } finally {
    db.close();
  }
}

it.each([
  [2, 8, "2026-03-08"], [10, 1, "2026-11-01"],
] as const)("executes both SQL series across DST and partial endpoints (%i/%i)", async (month, day, key) => {
  const local = (offset: number, hour = 0) => +new Date(2026, month, day + offset, hour);
  const bounds = { since: local(-1, 21), until: local(1, 7) };
  const times = [bounds.since - 1, bounds.since, local(0), local(0, 21), local(0, 23), local(1), bounds.until];
  const signal = new AbortController().signal;
  fetcher.mockImplementation(async (url, init) => {
    if (url.endsWith("/analytics/sql")) {
      const { sql } = JSON.parse(String(init.body));
      return Response.json(dailySql(await executeDays(sql, times)));
    }
    return Response.json(dailySummary(bounds, 5));
  });
  const query = { ...bounds, session: "agt_1", actor: "O'Brien", groupBy: "day", limit: 1 } as const;
  const runs = await summarizeRuns({ ...query, agent: "support", status: ["failed", "completed"],
    goal: "resolved", goalHit: true, tool: "lookup" }, signal);
  expect(runs).toMatchObject({
    groupBy: "day", scope: { groupBy: "day", filters: { session: "agt_1" } }, window: bounds,
    totals: { runs: 5, distinctPeople: 1 }, groups: [{ key, runs: 3, failed: 3, toolSteps: 6, goalHits: 3, toolErrors: 3 }],
    counts: { groupsTotal: 3, groupsReturned: 1 }, cut: true, coverage: { truncated: true },
  });
  expect(await summarizeAdmission({ ...query, kind: ["session_busy", "queue_expired"], origin: "session" }, signal)).toMatchObject({
    window: bounds, totals: { events: 5, p90WaitMs: 42 }, groups: [{ key, events: 3, expired: 3, avgWaitMs: 40, p90WaitMs: null }],
    cut: true, truncated: true, coverage: { truncated: true },
  });
  expect(fetcher).toHaveBeenCalledTimes(4);
  for (const [url, init] of fetcher.mock.calls) {
    expect(init.signal).toBe(signal);
    if (url.endsWith("/analytics/sql")) {
      const { sql, schemaVersion } = JSON.parse(String(init.body));
      expect(schemaVersion).toBe("v3");
      for (const t of [bounds.since, local(0), local(1), bounds.until]) expect(sql).toContain(new Date(t).toISOString());
      expect(sql).toContain("actor = 'O''Brien'");
      expect(sql).toContain("session_id = 'agt_1'");
    } else {
      const params = new URL(url, location.origin).searchParams;
      expect(Number(params.get("until"))).toBe(bounds.until - 1);
      expect(Number(params.get("since"))).toBe(bounds.since);
    }
  }
});

it.each([[30, 0], [90, 0], [90, -90]])("reads all %i local days at offset %i in one SQL request per series", async (days, offset) => {
  const start = 31 + offset - days;
  const bounds = { since: +new Date(2026, 11, start), until: +new Date(2026, 11, 31 + offset) };
  const times = Array.from({ length: days }, (_, i) => +new Date(2026, 11, start + i, 21));
  fetcher.mockImplementation(async (url, init) => {
    if (!url.endsWith("/analytics/sql")) return Response.json(dailySummary(bounds, days));
    return Response.json(dailySql(await executeDays(JSON.parse(String(init.body)).sql, times)));
  });
  const q = { ...bounds, groupBy: "day", limit: days } as const;
  const keys = times.map(ms => ymd(new Date(ms)));
  expect(await summarizeRuns(q)).toMatchObject({
    cut: false, groups: keys.map(key => ({ key, runs: 1, goalHits: 1, toolErrors: 1 })),
  });
  expect(await summarizeAdmission(q)).toMatchObject({ cut: false, groups: keys.map(key => ({ key, events: 1 })) });
  expect(fetcher.mock.calls.map(([url]) => url.split("?")[0])).toEqual([
    "/console/v3/runs/summary", "/console/v3/analytics/sql",
    "/console/v3/admission-events/summary", "/console/v3/analytics/sql",
  ]);
});

it.each(["runs", "admission_events"] as const)("keeps %s totals but reports the series unavailable on SQL 503", async table => {
  reply(dailySummary(window, 9));
  reply({ error: { code: "analytics_backend_unavailable", message: "Unavailable" } }, 503);
  const read = table === "runs" ? summarizeRuns : summarizeAdmission;
  expect(await read({ ...window, groupBy: "day" })).toMatchObject({
    totals: table === "runs" ? { runs: 9 } : { events: 9 }, groups: [], cut: true,
    coverage: { unavailableTables: [{ table, reason: "Unavailable" }] },
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("keeps all terminal days even when they exceed a capped start-time scan", async () => {
  const summary = dailySummary(window, 20_000, true);
  reply({ ...summary, cut: true, scannedWindow: { ...summary.window, since: since + 1000 } });
  reply(dailySql([{ day: "2026-12-08", runs: 2 }, { day: "2026-12-10", runs: 19_999 }]));
  const result = await summarizeRuns({ ...window, groupBy: "day" });
  expect(result).toMatchObject({
    // The index scan was capped, so the totals are partial. The series is whole and is never dropped for that.
    totals: { runs: 20_000 }, cut: true, truncated: true, coverage: { truncated: true },
    groups: [{ key: "2026-12-10", runs: 19_999 }, { key: "2026-12-08", runs: 2 }],
    counts: { groupsReturned: 2, groupsTotal: 2 },
  });
  expect(JSON.parse(String(last("analytics/sql").body)).sql).toContain(timed.since);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([0, 3, 7])("keeps both SQL series independent of an index total of %i", async total => {
  for (const read of [summarizeRuns, summarizeAdmission]) {
    reply(dailySummary(window, total));
    reply(dailySql([{ day: "2026-12-10", events: 2, runs: 2 }, { day: "2026-12-09", events: 2, runs: 2 }]));
    expect(await read({ ...window, groupBy: "day" })).toMatchObject({
      cut: false, truncated: false, coverage: { truncated: false }, groups: [{ key: "2026-12-09" }, { key: "2026-12-10" }],
    });
  }
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it.each(["cut", "truncated", "coverage"])("takes incomplete series flags from SQL %s", async flag => {
  for (const read of [summarizeRuns, summarizeAdmission]) {
    reply(dailySummary(window, 1));
    const page = dailySql([{ day: "2026-12-10", events: 1, runs: 1 }], flag === "coverage");
    reply({ ...page, cut: flag === "cut", truncated: flag === "truncated" });
    expect(await read({ ...window, groupBy: "day" })).toMatchObject({
      cut: true, coverage: { truncated: true }, groups: [{ key: "2026-12-10" }],
    });
  }
});

it("rejects unsupported filters and oversized SQL without widening and propagates non-503 errors", async () => {
  for (const extra of [{ personFirstSeenSince: since }, { actor: "x".repeat(8192) }]) {
    reply(dailySummary(window, 4));
    expect(await summarizeRuns({ ...window, groupBy: "day", ...extra }))
      .toMatchObject({ groups: [], cut: true, coverage: { unavailableTables: [{ table: "runs", status: "not_available_yet" }] } });
  }
  expect(fetcher).toHaveBeenCalledTimes(2);
  reply(dailySummary(window, 4));
  reply({ error: { message: "bad SQL" } }, 400);
  await expect(summarizeRuns({ ...window, groupBy: "day" })).rejects.toMatchObject({ status: 400 });
});

const initial = { state: "open", actor: "system", at: since, version: 1 } as const;
const issue = {
  id: "iss_1", ...initial, key: "tool:timeout:lookup", affectedPeople: 3, layer: "tool", category: "timeout", toolName: "lookup",
  count: 5, failedRunCount: 4, recoveredCount: 0, firstSeen: timed.since, lastSeen: timed.until, consoleUrl: "link",
  rawCodes: ["timeout"], sampleSummary: "Timed out", exampleRuns: [
    { runId: "r", stepId: "c", sessionId: "agt_1", consoleUrl: "link", ts: timed.since, recovered: false, runStatus: "failed" },
  ],
} satisfies Wire.IssueRow;

it("preserves issue identity, counts, coverage, example links and applied filters", async () => {
  const filters = { session: "agt_1", personId: "p", recovered: false, state: "open", agent: "agent_1" } as const;
  reply({
    countName: "issues", count: 1, totalErrors: 5, limit: 50, offset: 5, nextCursor: null, truncated: false, cut: false,
    coverage: { ...coverage, source: "iceberg" },
    scope: { ...timed, groupBy: ["key", "layer", "category", "tool"], filters }, issues: [issue],
  } satisfies Wire.Issues);
  const page = await listIssues({ ...window, ...filters, offset: 5 });
  expect(last("issues").query).toEqual({ ...filters, since: String(since), until: String(until), recovered: "false", offset: "5" });
  expect(page).toMatchObject({
    countName: "issues", totalErrors: 5, coverage: { source: "iceberg", pipelineConfigured: { steps: false } },
    scope: { filters, groupBy: ["key", "layer", "category", "tool"] }, issues: [issue],
  });
});

it("reads the latest issue state and its history by ID", async () => {
  const signal = new AbortController().signal;
  const resolved = { state: "resolved", actor: "member", at: since + 10, version: 2 } as const;
  const regressed = { state: "regressed", actor: "system", at: until, version: 3 } as const;
  const history = [initial, resolved, regressed];
  const detail = { ...issue, ...regressed, history };
  reply({ ...meta, ...detail });
  expect(await getIssue(issue.id, signal)).toEqual(detail);
  expect(last("issues/iss_1")).toMatchObject({ method: "GET", signal });
});

it("sends typed SQL through the cookie proxy, keeps its envelope and recognizes only the backend 503", async () => {
  const statement = "SELECT count(*) AS n FROM errors";
  const data = {
    countName: "rows", count: 1, limit: 1, truncated: false, cut: false,
    scope: { tenantId: "tenant", tables: ["errors"], limit: 1, sql: statement, oauthTotalsOnly: false },
    rows: [{ n: 9 }], columns: [{ name: "n", type: "BIGINT" }],
    coverage: { ...coverage, source: "iceberg", costs: { ...coverage.costs, estimatedCount: 7, unpricedCount: 0 },
      unavailableTables: [{ table: "events", status: "not_available_yet", reason: "Unavailable" }], note: "Incomplete" },
  } satisfies Wire.Sql<{ n: number }>;
  reply(data);
  expect(await sql<{ n: number }>(statement, 1)).toEqual({
    ...data, coverage: { ...data.coverage, pipelineConfigured: { runs: true, steps: false, errors: true } },
  });
  expect(last("analytics/sql")).toMatchObject({ method: "POST", body: JSON.stringify({ sql: statement, limit: 1, schemaVersion: "v3" }) });
  reply({ error: { code: "analytics_backend_unavailable", message: "Unavailable" } }, 503);
  const error = await sql(statement, 1).catch(e => e);
  expect(isAnalyticsUnavailable(error)).toBe(true);
  expect(isAnalyticsUnavailable(new ApiError(503, "unexpected", "other"))).toBe(false);
  expect(isAnalyticsUnavailable(new ApiError(400, "bad", "analytics_backend_unavailable"))).toBe(false);
});

it("keeps SQL columns in projection order even with no rows", async () => {
  const statement = "SELECT ts, model FROM runs WHERE 1 = 0";
  const columns = [{ name: "ts", type: "TIMESTAMP" }, { name: "model", type: "VARCHAR" }];
  reply({ ...dailySql([]), columns, scope: { ...timed, tables: ["runs"], sql: statement } });
  const result = await sql<{ ts: string; model: string }>(statement, 10);
  expect(result.rows).toEqual([]);
  expect(result.columns).toEqual(columns);
});

it("surfaces a rejected SQL query as an ApiError with the guard's message", async () => {
  const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
  const { guardAndRewriteSql } = await import(guardPath);
  const statement = "SELECT 1";
  const error = { status: 400, code: "sql_query_rejected", message: "Expected FROM at the end of the query." };
  expect(() => guardAndRewriteSql(statement, { tenantId: "tenant", schemaVersion: "v3" })).toThrow(expect.objectContaining(error));
  reply({ error: { code: error.code, message: error.message } }, error.status);
  const rejected = sql(statement, 10);
  await expect(rejected).rejects.toBeInstanceOf(ApiError);
  await expect(rejected).rejects.toMatchObject(error);
});

it("maps admission event and summary queries, scopes, wait statistics and coverage", async () => {
  const metadata = {
    countName: "admission_events", count: 1, cut: false,
    coverage: { source: "admission_events", sampled: false, truncated: false, costs: null, dataStartAt: null, freshnessLagMs: null },
  } as const;
  reply({
    ...metadata, scope: { ...timed, filters: { session: "agt_1", kind: ["queued", "queue_expired"] } }, nextCursor: null,
    events: [{ id: 9, at: since, tenantId: "tenant", origin: "api", kind: "queued", sessionId: "agt_1", personId: "p", entryKind: "session",
      queuePosition: 3, observedValue: 10, limitValue: 10, detail: "concurrency", retryAfterMs: 1500, consoleUrl: "link" }],
  } satisfies Admission);
  const page = await listAdmissionEvents({ ...window, session: "agt_1", kind: ["queued", "queue_expired"] });
  expect(page).toMatchObject({
    ...metadata, scope: { filters: { session: "agt_1", kind: ["queued", "queue_expired"] } },
    events: [{ personId: "p", sessionId: "agt_1", entryKind: "session", queuePosition: 3, retryAfterMs: 1500 }],
  });
  expect(last("admission-events").query).toEqual({ ...wireWindow, session: "agt_1", kind: "queued,queue_expired" });
  const busy = { session: "agt_1", origin: "session" } as const;
  reply({
    ...metadata, scope: { ...timed, filters: { ...busy, kind: ["session_busy"] } }, nextCursor: null,
    events: [{ id: 10, at: since, tenantId: "tenant", origin: "session", kind: "session_busy" }],
  } satisfies Admission);
  const filters = { session: "agt_1", origin: "session", kind: "session_busy" } as const;
  expect(await listAdmissionEvents({ ...window, ...filters })).toMatchObject({
    scope: { filters: { ...filters, kind: ["session_busy"] } }, events: [{ kind: "session_busy", origin: "session" }],
  });
  expect(last("admission-events").query).toEqual({ ...wireWindow, ...busy, kind: "session_busy" });
  const totals = { events: 4, refused: 0, queued: 2, expired: 0, avgWaitMs: 30, p90WaitMs: 45, maxWaitMs: 45 };
  reply({
    ...metadata, count: 4, groupBy: "session", window: indexedWindow, scope: { ...timed, groupBy: "session", filters: {} },
    totals, groups: [{ ...totals, key: "agt_1", consoleUrl: "link" }], truncated: false,
  } satisfies AdmissionSummary);
  expect(await summarizeAdmission({ ...window, groupBy: "session" })).toMatchObject({
    groupBy: "session", scope: { groupBy: "session" }, totals, window, groups: [{ key: "agt_1", consoleUrl: "link" }],
  });
  expect(last("admission-events/summary").query).toEqual({ ...wireWindow, groupBy: "session" });
  reply({
    ...metadata, groupBy: "kind", window: indexedWindow, scope: { ...timed, groupBy: "kind", filters: {} },
    totals, groups: [{ ...totals, key: "session_busy" }], truncated: false,
  } satisfies AdmissionSummary);
  expect((await summarizeAdmission({ ...window, groupBy: "kind" })).groups[0].key).toBe("session_busy");
});

it("translates people, goal scope and customer events", async () => {
  const person = { id: "u/a", aliases: ["visitor"], firstSeen: since, lastSeen: until - 1, consoleUrl: null };
  reply({
    people: [{ ...person, converted: true, firstConvertedAt: since + 100 }], nextCursor: null, count: 1, truncated: false,
    scope: { timeRange, filters: { firstSeenSince: since, firstSeenUntil: until - 1, goal: "purchase" } },
  } satisfies People);
  expect(await listPeople({ ...window, goal: "purchase", seen: "first" })).toMatchObject({
    people: [{ id: "u/a", converted: true, firstConvertedAt: since + 100 }], scope: { timeRange, filters: { firstSeenUntil: until } },
  });
  expect(last("people").query).toEqual({ firstSeenSince: String(since), firstSeenUntil: String(until - 1), goal: "purchase" });
  reply({ ...person, resolvedFromAlias: "visitor", runsCount: 3, failedRunsCount: 1, goalHitsCount: 2 } satisfies PersonDetail);
  expect(await getPerson("u/a")).toMatchObject({ id: "u/a", resolvedFromAlias: "visitor", runsCount: 3, failedRunsCount: 1, goalHitsCount: 2 });
  last("people/u%2Fa");
  reply({
    people: [], nextCursor: null, count: 0, truncated: false,
    scope: { timeRange, filters: { lastSeenSince: since, lastSeenUntil: until - 1 } },
  } satisfies People);
  expect((await listPeople(window)).scope.filters).toEqual({ lastSeenSince: since, lastSeenUntil: until });
  expect(last("people").query).toEqual({ lastSeenSince: String(since), lastSeenUntil: String(until - 1) });
  const goal = {
    slug: "purchase", session: "agt_1", enabled: false, name: "Purchase", description: "Paid", source: "customer",
    matcher: { kind: "customer_event", event: "paid", windowMs: 60000, propertyConditions: [{ path: "total", op: "exists" }] },
    createdAt: since, updatedAt: until,
  } satisfies Wire.GoalRow;
  reply({ goals: [goal] });
  expect(await listGoals({ session: "agt_1", enabled: false })).toMatchObject([{ session: "agt_1", source: "customer" }]);
  expect(last("goals").query).toEqual({ session: "agt_1", enabled: "false" });
  reply(goal);
  expect(await getGoal("purchase")).toMatchObject({ session: "agt_1", matcher: goal.matcher });
  last("goals/purchase");
  reply({ ...goal, matcher: { kind: "tool_call", tool: "checkout" } } satisfies Wire.GoalRow);
  expect((await getGoal("purchase")).matcher).toEqual({ kind: "tool_step", tool: "checkout" });
  reply({
    scope: { timeRange, filters: { personId: "p", session: "agt_1" } }, nextCursor: null, count: 1, truncated: false,
    events: [{ id: "evt_1", name: "paid", personId: "p", actor: "visitor", session: "agt_1", runId: null, timestamp: since,
      properties: { total: 9 }, dedupeId: null, createdAt: since }],
  } satisfies Events);
  const filters = { personId: "p", session: "agt_1" };
  expect(await listEvents({ ...window, ...filters })).toMatchObject({
    scope: { filters }, events: [{ ...filters, dedupeId: null, properties: { total: 9 } }],
  });
  expect(last("events").query).toEqual({ ...wireWindow, personId: "p", session: "agt_1" });
});

it("maps experiment sessions and keeps optional review fields and nullable result intervals", async () => {
  const exp = {
    id: "exp_1", sessionId: "agt_1", sessionKey: "ticket", state: "stopped", lifecycle: "Tested", candidatePercent: 50,
    createdAt: since, stoppedAt: until, evalRunId: "eval", evalSet: "support",
  } as const;
  reply({ experiments: [exp] } satisfies Wire.Experiments);
  expect(await listExperiments()).toMatchObject([{ sessionId: "agt_1", sessionKey: "ticket", evalRunId: "eval" }]);
  last("experiments");
  reply({ ...exp, candidate: { model: "test", builtinTools: null }, confirmation: "Apply", canUndo: false } satisfies ExperimentDetail);
  expect(await getExperiment("exp_1")).toMatchObject({ sessionKey: "ticket", candidate: { model: "test" }, canUndo: false, confirmation: "Apply" });
  last("experiments/exp_1");
  const empty = { rate: null, low: null, high: null };
  const control = { runs: 0, completed: 0, failed: 0, goalHits: 0, costUsd: 0, p50Ms: null, p90Ms: null,
    completionRate: empty, failureRate: empty, goalRate: empty };
  const results = {
    control, candidate: { runs: 5, completed: 5, failed: 0, goalHits: 0, costUsd: .54, p50Ms: 10, p90Ms: 15,
      completionRate: { rate: 1, low: .56, high: 1 }, failureRate: { rate: 0, low: 0, high: .44 }, goalRate: { rate: 0, low: 0, high: .44 } },
    significance: "Not significant yet",
  } satisfies ExperimentResults;
  reply(results);
  expect(await getExperimentResults("exp_1")).toEqual(results);
  last("experiments/exp_1/results");
});

const me = {
  tenantId: "example", tenant: "example", name: "Maya", tier: "trial", balanceUsd: 1,
  starterCreditUsd: 0, starterCreditModel: "starter", defaultModel: "default", accountDefaultModel: null,
  busySessions: { active: 4, limit: 10, queued: 2 }, anthropicOrganizationId: "org", anthropicWorkspaceId: "workspace",
  signIn: "google", accountId: "account", team: { id: "example", name: "Support", role: "admin" }, teamCount: 1,
} satisfies Me;

it("keeps the team, sign-in and model data alongside busy sessions", async () => {
  reply({ ...meta, ...me });
  expect(await getMe()).toEqual(me);
  last("me");
});

it.each([10, null])("reads occupancy and concurrency limit %s directly from limits", async limit => {
  const limits = { tier: "paid", rateLimitRpm: 120, concurrentSessions: { busy: 4, limit, queued: 2 } } satisfies Limits;
  reply({ ...meta, ...limits });
  const controller = new AbortController();
  expect(await getLimits(undefined, controller.signal)).toEqual(limits);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/console/v3/limits"]);
  expect(fetcher.mock.calls[0][1].signal).toBe(controller.signal);
});

it("reads UTC days or the session split in one GET and normalizes the deletion flag", async () => {
  const totals = { responses: 4, input: 10, output: 8, cost: 0.5 };
  const model = { ...totals, model: "m", kind: "turn" };
  const days = [{ ...model, day: "2026-12-14" }];
  const { signal } = new AbortController();
  reply({ ...meta, days });
  expect(await getUsage({ days: 90 }, signal)).toEqual({ days });
  expect(last("usage")).toMatchObject({ method: "GET", query: { days: "90" }, signal });
  const session = { ...totals, sessionId: "agt_1", sessionKey: null, models: [model] };
  const rest = { days, otherSessions: { ...totals, count: 3 }, unattributed: totals };
  reply({ ...meta, ...rest, sessions: [{ ...session, deleted: true }] });
  expect(await getUsage({ days: 30, by: "session" }, signal)).toEqual({
    ...rest, sessions: [{ ...session, sessionDeleted: true }],
  });
  expect(last("usage")).toMatchObject({ method: "GET", query: { days: "30", by: "session", limit: "1000" }, signal });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("reads the budget with minimum recent activity and sums models by UTC day", async () => {
  const autoTopUp = { enabled: true, thresholdUsd: 20, amountUsd: 50, card: null,
    locked: false, revision: 2, pending: null, capReached: false, offReason: null };
  const amounts = { monthSpendUsd: 42, balanceUsd: 28, starterCreditUsd: 5 };
  const counters = { runsCount: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, vmMs: 0, activeMs: 0 };
  reply({ ...amounts, monthlyCapUsd: 100, starterCreditModel: "a", autoTopUp, usage: [
    { ...counters, day: "2026-12-14", model: "a", costUsd: 2 },
    { ...counters, day: "2026-12-13", model: "a", costUsd: 3 },
    { ...counters, day: "2026-12-14", model: "b", costUsd: 1.25 },
  ] } satisfies Partial<Wire.Billing>);
  const controller = new AbortController();
  expect(await getBudget(undefined, controller.signal)).toEqual({
    ...amounts, monthlyCapUsd: 100, autoTopUp: { thresholdUsd: 20, amountUsd: 50 },
    days: [{ day: "2026-12-13", spendUsd: 3, creditSpendUsd: 0 }, { day: "2026-12-14", spendUsd: 3.25, creditSpendUsd: 1.25 }],
  });
  expect(last("billing")).toMatchObject({ query: { detail: "true", limit: "1" } });
  expect(last("billing").signal).toBe(controller.signal);
  reply({ ...amounts, starterCreditUsd: -1, monthlyCapUsd: 0, autoTopUp: { ...autoTopUp, enabled: false }, usage: [] });
  expect(await getBudget()).toEqual({ ...amounts, starterCreditUsd: 0, monthlyCapUsd: null, autoTopUp: null, days: [] });
});

it("maps calls to ordered steps inside the requested time window", async () => {
  const call = {
    schema_version: 1, record_id: "rec", tenant_id: "tenant", ts: timed.since, consoleUrl: "link", call_id: "c", run_id: "r",
    session_id: "agt_1", user_id: "visitor", agent: "support", actor: "web", config_hash: "abc",
    parent_call_id: "", retry_of: "", attempt: 1, call_kind: "tool", tool_name: "lookup", provider: "", model: "",
    started_at: timed.since, ended_at: new Date(since + 20).toISOString(), duration_ms: 20, ok: true,
    error_layer: "", error_category: "", error_retryable: false, error_raw_code: "", error_summary: "", stop_reason: "",
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: .01,
    cost_estimate_usd: .01, cost_status: "billed", billing_mode: "platform",
  } satisfies Wire.CallRow;
  reply({
    rows: [call], count: 1, countName: "rows", limit: 50, cut: false, truncated: false,
    coverage: { ...coverage, source: "iceberg", unavailableTables: [{ table: "calls", status: "not_available_yet", reason: "Later" }] },
    scope: { tenantId: "tenant", tables: ["calls"], limit: 50, sql: "SELECT * FROM calls", oauthTotalsOnly: false },
    columns: Object.keys(call).map(name => ({ name, type: "VARCHAR" })),
  } satisfies Wire.Sql<Wire.CallRow>);
  const query = { ...window, runId: "r", limit: 50 };
  const page = await listSteps(query);
  expect(page.columns.map(c => c.name).sort()).toEqual(Object.keys(page.steps[0]).sort());
  expect(page.scope).toEqual({ tenantId: "tenant", tables: ["steps"], limit: 50, query, oauthTotalsOnly: false });
  expect(page.coverage.unavailableTables?.[0].table).toBe("steps");
  expect(page.coverage.source).toBe("iceberg");
  expect(page.steps).toMatchObject([{
    schemaVersion: 1, recordId: "rec", tenantId: "tenant", ts: timed.since, consoleUrl: "link", id: "c", runId: "r",
    sessionId: "agt_1", personId: "visitor", agent: "support", kind: "tool", toolName: "lookup", costUsd: .01,
    durationMs: 20, ok: true, costStatus: "billed", startedAt: timed.since,
  }]);
  expect(JSON.parse(String(last("analytics/sql").body))).toEqual({
    sql: "SELECT * FROM calls WHERE ts >= '2026-12-08T00:00:00.000Z' AND ts < '2026-12-15T00:00:00.000Z' AND run_id = 'r' ORDER BY started_at, call_id",
    limit: 50, schemaVersion: "v3",
  });
});

it("fetches a single run with responses and maps session, steps and reconciled totals", async () => {
  const metrics = {
    inputTokens: 100, cachedInputTokens: 10, uncachedInputTokens: 90, cacheWriteTokens: 0,
    outputTokens: 15, reasoningTokens: 0, costUsd: .05,
  };
  const record = {
    ...binding, title: "Speak to a human", handedOff: true, handoff: { tool: "lookup", callId: "step", at: until },
    id: "run/1", sessionId: "agt_1", startedAt: since, endedAt: until, historyAfter: 0, status: "completed",
    idempotencyKey: null, text: "Done", output: null, batchedInto: null, filesChanged: [], error: null,
    inputs: [], toolCalls: [{ id: "step", name: "lookup", ok: true }], usage: { ...usage, vmMs: 0, activeMs: 100 },
    responses: [{ ...metrics, index: 0, kind: "response", provider: "a", model: "m", byok: false }],
    totals: { ...metrics, modelTokensCostUsd: .05, vmUsd: 0, activeTimeUsd: .0312, toolCostUsd: 0, costUsd: .0812, reconciles: true },
  } satisfies Wire.RunRecord;
  reply({ ...meta, ...record });
  const result = await getRun({ session: "ticket/1", run: "run/1" });
  expect(last("sessions/ticket%2F1/runs/run%2F1")).toMatchObject({ method: "GET", query: { include: "responses" } });
  expect(result).toMatchObject({
    title: record.title, handedOff: true, handoff: record.handoff, agent: "support",
    id: record.id, sessionId: "agt_1", historyAfter: 0, toolSteps: record.toolCalls, usage: { activeMs: 100 },
    responses: record.responses, totals: { activeTimeUsd: .0312, reconciles: true },
  });
  expect(result.totals).not.toHaveProperty("agentTimeUsd");
  expect(result).not.toHaveProperty("scope");
  expect(result).not.toHaveProperty("agentId");
  reply({ ...meta, ...record });
  expect(await getRun({ run: "run/1" })).toEqual(result);
  expect(last("runs/run%2F1")).toMatchObject({ method: "GET", query: {} });
});

it("uses the indexed fields for a deleted session and leaves missing detail empty", async () => {
  reply({ ...meta, ...run, indexedOnly: true, sessionDeleted: true, errorCode: "session_busy", providerError: "busy" });
  expect(await getRun({ run: run.id })).toMatchObject({
    indexedOnly: true, id: run.id, sessionId: run.sessionId, agent: "support", status: "failed", actor: "web",
    sessionDeleted: true, failedTools: ["lookup"],
    startedAt: since, endedAt: since + 1500, title: run.title, handedOff: false,
    text: "", inputs: [], output: null, filesChanged: [], toolSteps: [], filesChangedCount: 4,
    usage: { ...usage, vmMs: 42, activeMs: 1000, firstTokenMs: 123, firstToolMs: 456 },
    error: { code: "session_busy", providerError: "busy", category: "timeout" },
  });
  expect(last("runs/run_1")).toMatchObject({ method: "GET", query: {} });
  reply({
    indexedOnly: true, id: "old", sessionId: "agt_old", agent: null, title: null, status: "completed", startedAt: since,
    handedOff: true, handoff: { tool: "escalate", callId: "step", at: until },
  });
  expect(await getRun({ run: "old" })).toMatchObject({
    indexedOnly: true, agent: null, title: null, sessionDeleted: false, failedTools: [], error: null,
    handedOff: true, handoff: { tool: "escalate", callId: "step", at: until },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, vmMs: 0, activeMs: 0, costUsd: 0 },
  });
  reply({ error: { code: "run_not_found", message: "Run not found" } }, 404);
  const error = await getRun({ run: "missing" }).catch(e => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 404, code: "run_not_found" });
});

it("keeps the indexed error category without a top-level code and leaves an unclassified code alone", async () => {
  reply({ ...meta, ...run, indexedOnly: true, errorCode: null, failedTools: ["lookup", "refund"] });
  const classified = await getRun({ run: run.id });
  expect(classified.sessionDeleted).toBe(false);
  expect(classified.failedTools).toEqual(["lookup", "refund"]);
  expect(classified.error).toMatchObject({ code: run.error.rawCode, category: run.error.category });

  reply({ ...meta, ...run, indexedOnly: true, error: null, failedTools: [] });
  const unclassified = await getRun({ run: run.id });
  expect(unclassified.failedTools).toEqual([]);
  expect(unclassified.error?.code).toBe(run.errorCode);
  expect(unclassified.error?.category).toBeUndefined();
});

it("reads replay points and starts recorded trials on the same run", async () => {
  const query = { session: "ticket/1", run: "run+1%" };
  const signal = new AbortController().signal;
  const replayPoints = [{ turn: 2, atSeq: 15, after: "lookup" }];
  reply({ ...meta, id: query.run, replayPoints });
  expect(await api.listReplayPoints(query, signal)).toStrictEqual(replayPoints);
  expect(fetcher).toHaveBeenLastCalledWith("/console/v3/sessions/ticket%2F1/runs/run%2B1%25?include=replayPoints",
    expect.objectContaining({ method: "GET", signal, body: undefined }));
  reply({ ...meta, id: query.run });
  expect(await api.listReplayPoints(query)).toStrictEqual([]);

  const overrides = { model: "example", builtins: [] };
  reply({ id: "evr_1" }, 202);
  expect(await api.startReplay(query, { turn: 2, overrides, trials: 3, maxSpendUsd: 1.25 })).toStrictEqual({ id: "evr_1" });
  const start = last("sessions/ticket%2F1/runs/run%2B1%25/replay");
  expect(start.method).toBe("POST");
  expect(start.query).toEqual({});
  expect(JSON.parse(String(start.body))).toStrictEqual({
    turn: 2, overrides, tools: "recorded", trials: 3, budget: { maxSpendUsd: 1.25 },
  });
});

it("reads history in both directions and keeps only the permitted message fields", async () => {
  const base = { createdAt: since, runId: "r", tokensEst: 1 };
  const file = { path: "uploads/file.csv", commit: "abc", contentType: "text/csv" };
  reply({
    messages: [
      { ...base, seq: 1, role: "user", content: { text: "Question", files: [{ ...file, size: 20 }], meta: { private: true } } },
      { ...base, seq: 2, role: "assistant", content: { files: [], toolCalls: [
        { id: "1", name: "a", argumentsJson: '{"x":1}', args: { x: 2 } },
        { id: "2", name: "b", argumentsJson: "{bad", args: { y: 3 } },
        { id: "3", name: "c", args: { z: false } }, { id: "4", name: "d", args: {} },
      ] } },
      { ...base, seq: 3, role: "tool", content: { text: "OK", toolCallId: "1", toolName: "a", isError: false } },
    ], nextAfter: 3,
  } satisfies Wire.History);
  const result = await listHistory({ session: "a/b", after: 0, limit: 200 });
  expect(last("sessions/a%2Fb/history")).toMatchObject({ method: "GET", query: { after: "0", limit: "200" } });
  expect(result).toEqual({
    messages: [
      { seq: 1, runId: "r", role: "user", at: since, text: "Question", files: [file] },
      { seq: 2, runId: "r", role: "assistant", at: since, stepCalls: [
        { id: "1", name: "a", args: '{\n  "x": 1\n}' }, { id: "2", name: "b", args: "{bad" },
        { id: "3", name: "c", args: '{\n  "z": false\n}' }, { id: "4", name: "d" },
      ] },
      { seq: 3, runId: "r", role: "tool", at: since, text: "OK", stepId: "1", toolName: "a", isError: false },
    ], nextAfter: 3, nextBefore: null,
  });
  expect(result.messages[1]).not.toHaveProperty("files");
  expect(result.messages[2]).not.toHaveProperty("files");
  reply({ messages: [], nextBefore: 3, nextAfter: 4 });
  expect((await listHistory({ session: "s", before: "latest" })).nextBefore).toBe(3);
  expect(last("sessions/s/history").query).toEqual({ before: "latest" });
});

function sqlReply<Row>(rows: Wire.Sql<Row>["rows"], cut = false) {
  reply({
    countName: "rows", count: rows.length, limit: 1000, truncated: cut, cut, rows, columns: [],
    scope: { tenantId: "tenant", tables: ["runs"], limit: 1000, sql: "", oauthTotalsOnly: false },
    coverage: { ...coverage, source: "iceberg" },
  } satisfies Wire.Sql<Row>);
}

const runColumns = "run_id, session_id, agent, user_id, actor, status, ts, duration_ms, cost_usd, model, config_hash, error_code, error_summary";
const countColumns = "SELECT status, agent, COUNT(*) AS runs, MIN(ts) AS first_end, MAX(ts) AS last_end, " +
  "CASE WHEN COUNT(duration_ms) = COUNT(*) THEN MAX(duration_ms) END AS longest_ms";
const failedCalls = "SELECT run_id, tool_name, error_category, started_at FROM calls WHERE call_kind = 'tool' AND ok = FALSE AND run_id IN ";
const timeSql = "ts >= '2026-12-08T00:00:00.000Z' AND ts < '2026-12-15T00:00:00.000Z'";
const recorded = {
  run_id: "r'1", session_id: "a", agent: "support", user_id: "p", actor: "web", status: "failed",
  ts: timed.since, duration_ms: 200, cost_usd: .03, model: "m", config_hash: "hash", error_code: "timeout", error_summary: "Timed out",
} satisfies Wire.RecordedRunRow;

const endRange = { first_end: new Date(since + 200).toISOString(), last_end: new Date(until - 1).toISOString(), longest_ms: 200 };

it("windows both event sources and cross-filters status and agent counts", async () => {
  sqlReply([recorded]);
  sqlReply([
    { ...endRange, status: "completed", agent: "support", runs: 11 },
    { ...endRange, status: "failed", agent: "support", runs: 3 },
    { ...endRange, status: "cancelled", agent: "support", runs: 1 },
    { ...endRange, status: "failed", agent: "other", runs: 7 },
    { ...endRange, status: "completed", agent: "other", runs: 9 },
  ] satisfies Wire.RunCount[], true);
  sqlReply([{ run_id: recorded.run_id, tool_name: "create_refund", error_category: "timeout", started_at: timed.since }]);
  const controller = new AbortController();
  const result = await findRuns({
    ...window, ids: ["r'1", "r2"], issue: "tool:'timeout", calledTool: "get'order", agent: "support",
    session: "a", personId: "p", status: ["failed", "cancelled"], limit: 2, offset: 1,
  }, controller.signal);
  const common = " FROM runs WHERE run_id IN ('r''1', 'r2')" +
    " AND run_id IN (SELECT run_id FROM errors WHERE issue_key = 'tool:''timeout' AND " + timeSql + ")" +
    " AND run_id IN (SELECT run_id FROM calls WHERE call_kind = 'tool' AND tool_name = 'get''order' AND " + timeSql + ")" +
    " AND session_id = 'a' AND user_id = 'p'";
  for (const [path, init] of fetcher.mock.calls) {
    expect(path).toBe("/console/v3/analytics/sql");
    expect(init.method).toBe("POST");
    expect(init.signal).toBe(controller.signal);
  }
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { sql: "SELECT " + runColumns + common + " AND agent = 'support' AND status IN ('failed', 'cancelled')" +
      " ORDER BY ts DESC, run_id DESC LIMIT 2 OFFSET 1", limit: 2, schemaVersion: "v3" },
    { sql: countColumns + common + " GROUP BY 1, 2", limit: 1000, schemaVersion: "v3" },
    { sql: failedCalls + "('r''1') AND " + timeSql + " ORDER BY started_at", limit: 1000, schemaVersion: "v3" },
  ]);
  expect(result).toMatchObject({
    runs: [{ id: "r'1", sessionId: "a", agent: "support", personId: "p", actor: "web", status: "failed",
      startedAt: since - 200, endedAt: since, durationMs: 200, costUsd: .03, model: "m", configHash: "hash",
      errorCode: "timeout", errorSummary: "Timed out", failedTools: ["create_refund"], errorCategory: "timeout" }],
    total: 4, byStatus: { completed: 11, failed: 3, cancelled: 1 }, byAgent: { support: 4, other: 7 },
    truncated: true, coverage: { source: "iceberg", pipelineConfigured: { steps: false } },
  });
});

it("includes a run ending at 00:01 for a 23:59 error in both issue rows and counts", async () => {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE runs (run_id, session_id, agent, user_id, actor, status, ts, duration_ms, cost_usd, model, config_hash, error_code, error_summary);
      CREATE TABLE errors (run_id, issue_key, ts);
      CREATE TABLE calls (run_id, tool_name, error_category, started_at, call_kind, ok, ts);
      INSERT INTO runs (run_id, session_id, agent, status, ts) VALUES
        ('late', 's', 'a', 'failed', '2026-12-15T00:01:00.000Z'), ('outside', 's', 'a', 'failed', '2026-12-14T23:59:00.000Z');
      INSERT INTO errors VALUES ('late', 'timeout', '2026-12-14T23:59:00.000Z'), ('outside', 'timeout', '2026-12-07T23:59:00.000Z');`);
    fetcher.mockImplementation(async (_, init) => {
      const rows = db.prepare(JSON.parse(String(init.body)).sql).all();
      return Response.json({ rows, scope: { tables: [] }, coverage, cut: false, truncated: false });
    });
    const page = await findRuns({ ...window, issue: "timeout", limit: 25 });
    expect(page.runs.map(r => r.id)).toEqual(["late"]);
    expect(page.total).toBe(1);
    expect(page.byAgent).toEqual({ a: 1 });
  } finally {
    db.close();
  }
});

it("reads unzoned warehouse run and error timestamps as UTC across local midnight", async () => {
  const ts = "2026-12-17 02:00:00";
  const at = Date.UTC(2026, 11, 17, 2);
  sqlReply([{ ...recorded, ts, duration_ms: 1500 }]);
  sqlReply([{ status: "failed", agent: "support", runs: 1 }]);
  sqlReply([]);
  const { runs } = await findRuns({ limit: 1 });
  expect(runs[0]).toMatchObject({ startedAt: at - 1500, endedAt: at });
  expect(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", dateStyle: "short", timeStyle: "short" })
    .format(runs[0].endedAt)).toMatch(/12\/16\/26, 8:00\sPM/);
  sqlReply([{ ts }, { ts: "2026-12-16T20:00:00-06:00" }]);
  expect((await listRunErrors({ runId: recorded.run_id })).map(error => error.at)).toEqual([at, at]);
});

it("locates runs without imposing a time window and preserves missing values", async () => {
  sqlReply([{ ...recorded, duration_ms: null, user_id: null, error_code: "", error_summary: "" }]);
  sqlReply([{ status: "failed", agent: "support", runs: 1 }]);
  sqlReply([]);
  const result = await findRuns({ ids: ["r'1"], limit: 1 });
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)).sql)).toEqual([
    "SELECT " + runColumns + " FROM runs WHERE run_id IN ('r''1') ORDER BY ts DESC, run_id DESC LIMIT 1 OFFSET 0",
    countColumns + " FROM runs WHERE run_id IN ('r''1') GROUP BY 1, 2",
    failedCalls + "('r''1') ORDER BY started_at",
  ]);
  expect(result).toMatchObject({
    runs: [{ startedAt: since, endedAt: since, durationMs: null, personId: "", errorCode: null, errorSummary: null,
      failedTools: [], errorCategory: null }],
    total: 1, byStatus: { completed: 0, failed: 1, cancelled: 0 }, byAgent: { support: 1 }, truncated: false,
  });
});

it("groups interleaved failures by run, keeping the first category and distinct tools in call order", async () => {
  sqlReply([recorded, { ...recorded, run_id: "r2", status: "completed" }]);
  sqlReply([{ status: "failed", agent: "support", runs: 1 }, { ...endRange, status: "completed", agent: "support", runs: 1 }]);
  reply({ ...runPage, runs: [], count: 0 });
  sqlReply([
    { run_id: "r2", tool_name: "lookup", error_category: "" },
    { run_id: "r'1", tool_name: "refund", error_category: "timeout" },
    { run_id: "r'1", tool_name: "alert", error_category: "tool_denied" },
    { run_id: "r2", tool_name: "refund", error_category: "timeout" },
    { run_id: "r'1", tool_name: "refund", error_category: "tool_execution" },
  ].map((call, i) => ({ ...call, started_at: new Date(since + i).toISOString() })));
  const { runs } = await findRuns({ limit: 2 });
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(JSON.parse(String(last("analytics/sql").body)).sql).toBe(failedCalls + "('r''1', 'r2') ORDER BY started_at");
  expect(runs).toMatchObject([
    { id: "r'1", failedTools: ["refund", "alert"], errorCategory: "timeout" },
    { id: "r2", status: "completed", failedTools: ["lookup", "refund"], errorCategory: null },
  ]);
});

it("skips the failed calls query on an empty page even when the total is positive", async () => {
  sqlReply([]);
  sqlReply([{ status: "failed", agent: "support", runs: 1 }]);
  expect(await findRuns({ limit: 1, offset: 1 })).toMatchObject({ runs: [], total: 1 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("keeps one page-scoped calls query when the run IDs would exceed the SQL length limit", async () => {
  const page = Array.from({ length: 350 }, (_, i) => ({ ...recorded, run_id: "run_" + i.toString(16).padStart(16, "0") }));
  sqlReply(page);
  sqlReply([{ status: "failed", agent: "support", runs: 400 }]);
  sqlReply([{ run_id: page[349].run_id, tool_name: "refund", error_category: "timeout", started_at: timed.since }]);
  const { runs } = await findRuns({ ...window, issue: "timeout", status: ["failed"], limit: 350, offset: 25 });
  expect(fetcher).toHaveBeenCalledTimes(3);
  const pageIds = "SELECT run_id FROM runs WHERE run_id IN (SELECT run_id FROM errors WHERE issue_key = 'timeout' AND " + timeSql + ")" +
    " AND status IN ('failed') ORDER BY ts DESC, run_id DESC LIMIT 350 OFFSET 25";
  expect(JSON.parse(String(last("analytics/sql").body)).sql).toBe(failedCalls + "(" + pageIds + ") AND " + timeSql + " ORDER BY started_at");
  expect(runs.at(-1)).toMatchObject({ failedTools: ["refund"], errorCategory: "timeout" });
});

it("fails the whole page when analytics becomes unavailable reading failed calls", async () => {
  sqlReply([recorded]);
  sqlReply([{ status: "failed", agent: "support", runs: 1 }]);
  reply({ error: { code: "analytics_backend_unavailable", message: "Unavailable" } }, 503);
  await expect(findRuns({ limit: 1 })).rejects.toMatchObject({ status: 503, code: "analytics_backend_unavailable" });
});

it("reads step errors in time order with optional bounds and surfaces analytics outages", async () => {
  sqlReply([{
    issue_key: "tool:timeout", layer: "tool", category: "timeout", tool_name: "lookup", error_summary: "Timed out",
    recovered: true, call_id: "c", ts: timed.since,
  } satisfies Wire.ErrorRow]);
  const statement = "SELECT issue_key, layer, category, tool_name, error_summary, recovered, call_id, ts FROM errors WHERE run_id = 'r''1'";
  expect(await listRunErrors({ runId: "r'1", ...window })).toEqual([{
    issueKey: "tool:timeout", layer: "tool", category: "timeout", toolName: "lookup", summary: "Timed out",
    recovered: true, stepId: "c", at: since,
  }]);
  expect(JSON.parse(String(last("analytics/sql").body))).toEqual({ sql: statement + " AND " + timeSql + " ORDER BY ts", limit: 1000, schemaVersion: "v3" });
  const unavailable = { error: { code: "analytics_backend_unavailable", message: "Unavailable" } };
  reply(unavailable, 503);
  expect(isAnalyticsUnavailable(await listRunErrors({ runId: "r'1" }).catch(e => e))).toBe(true);
  expect(JSON.parse(String(last("analytics/sql").body)).sql).toBe(statement + " ORDER BY ts");
  sqlReply([]);
  reply(unavailable, 503);
  expect(isAnalyticsUnavailable(await findRuns({ limit: 1 }).catch(e => e))).toBe(true);
});

it("lists models across v3 pages, keeping only the product fields", async () => {
  reply({ models: [
    { id: "anthropic/claude-sonnet-4-5", provider: "anthropic", aliases: ["sonnet"], available: true },
  ] satisfies Wire.Model[], nextCursor: "1" });
  reply({ models: [
    { id: "openai/gpt-5-mini", provider: "openai", aliases: [], available: true },
  ] satisfies Wire.Model[], nextCursor: null });
  expect(await listModels({ q: " son " })).toEqual([
    { id: "anthropic/claude-sonnet-4-5", provider: "anthropic", aliases: ["sonnet"] },
    { id: "openai/gpt-5-mini", provider: "openai" },
  ]);
  const [url] = fetcher.mock.calls.at(-1)!;
  const target = new URL(url, location.origin);
  expect(target.pathname).toBe("/console/v3/models");
  expect(Object.fromEntries(target.searchParams)).toEqual({ q: "son", limit: "100", detail: "false", cursor: "1" });
});

it("loads scoped catalog offsets concurrently in order, keeps first occurrences and follows growth", async () => {
  const rows = Array.from({ length: 701 }, (_, i) => ({ id: "lab/" + i, available: false, input: ["text"] }));
  const delayed = Promise.withResolvers<Response>();
  reply({ models: rows.slice(0, 100), total: 601, nextCursor: "100" });
  fetcher.mockReturnValueOnce(delayed.promise);
  for (let offset = 200; offset <= 600; offset += 100) {
    const models = rows.slice(offset - 1, offset + 99);
    if (offset === 200) models[0] = { ...models[0], available: true };
    reply({ models, nextCursor: String(offset + 100) });
  }
  reply({ models: rows.slice(699), nextCursor: null });
  const { signal } = new AbortController();
  const pending = api.modelCatalog({ keyScope: "research", include: "unavailable" }, signal);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(6));
  delayed.resolve(Response.json({ models: rows.slice(100, 200), nextCursor: "200" }));
  expect(await pending).toEqual(rows);
  expect(fetcher.mock.calls.map(([url, init]) => {
    expect(init.signal).toBe(signal);
    const params = new URL(url, location.origin).searchParams;
    const cursor = params.get("cursor");
    params.delete("cursor");
    expect(Object.fromEntries(params)).toEqual({ keyScope: "research", include: "unavailable", limit: "100" });
    return cursor;
  })).toEqual([null, "100", "200", "300", "400", "500", "600", "700"]);
});

it("skips remaining batches when the catalog shrinks", async () => {
  reply({ models: [{ id: "first" }], total: 1002, nextCursor: "100" });
  for (let i = 0; i < 5; i++) reply({ models: [], nextCursor: null });
  expect(await api.modelCatalog({})).toEqual([{ id: "first" }]);
  expect(fetcher).toHaveBeenCalledTimes(6);
});

it.each(["1", "0", "1e2", "0x10"])("stops on a repeated, backward or invalid model cursor %s without a total", async nextCursor => {
  reply({ models: [{ id: "a" }], nextCursor: "1" });
  reply({ models: [{ id: "b" }], nextCursor });
  expect(await api.modelCatalog({})).toEqual([{ id: "a" }, { id: "b" }]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("keeps the v3 session list page size equal to the shell index's head size", () => {
  expect(INDEX_LIMIT).toBe(HEAD_LIMIT);
});

it("previews a session model reset in one POST", async () => {
  reply({ wouldSwitch: 2 });
  const body = { modelDiffers: true, agent: "support", dryRun: true } as const;
  expect(await api.resetSessionModels(body)).toEqual({ wouldSwitch: 2 });
  const request = last("sessions/reset-models");
  expect(request.method).toBe("POST");
  expect(JSON.parse(String(request.body))).toEqual(body);
});

it("deletes an agent with a DELETE on its encoded slug", async () => {
  reply({ deleted: true });
  await v3Api.deleteAgent("support/triage");
  const request = last("agents/support%2Ftriage");
  expect(request.method).toBe("DELETE");
});

it("changes an issue's state with a PATCH and returns the updated issue", async () => {
  const updated = { id: "iss_1", state: "resolved", actor: "key_1", at: since, version: 2, key: "tool:timeout:lookup" };
  reply(updated);
  expect(await setIssueState("iss_1", "resolved")).toEqual(updated);
  const request = last("issues/iss_1");
  expect(request.method).toBe("PATCH");
  expect(JSON.parse(String(request.body))).toEqual({ state: "resolved" });
});

const {
  getSessionHistory, listSessionRuns, listPendingInputs, answerInput, cancelRun, sendMessage,
  followSession, listSessionEvents, listSessionSchedules,
} = v3Api;
const sessionKey = "case+50%25";
const sessionPath = "sessions/case%2B50%2525";

function sessionMeta(resource: string, filters: Record<string, string> = {}, nextCursor: string | null = null) {
  return {
    scope: { resource: "/v3/sessions/:session/" + resource, filters: { session: sessionKey, ...filters } },
    coverage: { source: "session", sampled: false, truncated: nextCursor !== null }, nextCursor,
  } satisfies Wire.ReadMetadata;
}

function expectSessionGet(resource: string, signal: AbortSignal, query: Record<string, string> = {}) {
  const request = last(sessionPath + "/" + resource);
  expect(request.method).toBe("GET");
  expect(request.signal).toBe(signal);
  expect(request.query).toStrictEqual(query);
}

const runFields = {
  id: "r", actor: "channel:email:Me+Help@example.org", startedAt: since, status: "input_required" as const,
  idempotencyKey: null, text: "", output: null, batchedInto: null, filesChanged: [], error: null,
};
const calls = {
  toolCalls: [{ id: "c", name: "read", ok: true }],
  inputs: [
    { id: "old", runId: "r", toolCallId: "a", kind: "approval", prompt: {}, status: "answered", expiresAt: until },
    { id: "q", runId: "r", toolCallId: "b", kind: "question", prompt: { question: "When?" }, status: "pending", expiresAt: until },
  ],
} satisfies Pick<Wire.RunRecord, "toolCalls" | "inputs">;
const sessionRun = {
  ...runFields, ...calls, ...binding, sessionId: session.id, handedOff: false,
  runLimits: { maxIdenticalToolCalls: 3 }, usage: { ...usage, vmMs: 0, activeMs: 50, browserCalls: 2 },
} satisfies Wire.RunRecord;
const paused = { ...sessionRun, runId: "r", title: "Check" } satisfies Wire.RunState["runs"][number];
const mappedRun = {
  ...runFields, sessionId: session.id, agent: binding.agent, handedOff: false, runLimits: { maxIdenticalToolSteps: 3 },
  usage: { ...usage, vmMs: 0, activeMs: 50, browserSteps: 2 }, toolSteps: calls.toolCalls,
  inputs: [
    { id: "old", runId: "r", stepId: "a", kind: "approval", prompt: {}, status: "answered", expiresAt: until },
    { id: "q", runId: "r", stepId: "b", kind: "question", prompt: { question: "When?" }, status: "pending", expiresAt: until },
  ],
};

it("maps history in sequence order and uses the supplied older cursor even with gaps", async () => {
  const signal = new AbortController().signal;
  const base = { runId: "r", createdAt: since, tokensEst: 5 };
  reply({ ...sessionMeta("history", { before: "latest", limit: "100" }, "12"), nextBefore: 12, nextAfter: 21, messages: [
    { ...base, seq: 20, role: "tool", content: { toolCallId: "a", text: "No", toolName: "read", isError: true } },
    { ...base, seq: 12, role: "user", content: {
      text: "Check", files: [{ path: "/file", commit: "abc", contentType: "text/plain", size: 2 }], meta: { actor: "ignored" },
    } },
    { ...base, seq: 14, role: "assistant", content: { toolCalls: [
      { id: "a", name: "read", args: { path: "/file" }, argumentsJson: "{}" },
      { id: "b", name: "ask_human", argumentsJson: '{"question":"When?"}' },
      { id: "c", name: "other", argumentsJson: "{" }, { id: "d", name: "more", argumentsJson: "[]" },
    ] } },
    { ...base, seq: 21, role: "tool", content: { toolCallId: "c" } },
  ] } satisfies Wire.History & Wire.ReadMetadata);
  expect(await getSessionHistory({ id: sessionKey }, signal)).toStrictEqual({ earlier: 12, messages: [
    { seq: 12, runId: "r", role: "user", at: since, text: "Check", files: [{ path: "/file" }] },
    { seq: 14, runId: "r", role: "assistant", at: since, toolCalls: [
      { id: "a", name: "read", args: { path: "/file" } }, { id: "b", name: "ask_human", args: { question: "When?" } },
      { id: "c", name: "other" }, { id: "d", name: "more" },
    ] },
    { seq: 20, runId: "r", role: "tool", at: since, text: "No", toolResult: { callId: "a", text: "No", tool: "read", ok: false } },
    { seq: 21, runId: "r", role: "tool", at: since, toolResult: { callId: "c", ok: true } },
  ] });
  expectSessionGet("history", signal, { before: "latest", limit: "100" });
  reply({ ...sessionMeta("history", { before: "12", limit: "1" }), nextBefore: null, nextAfter: 5, messages: [
    { ...base, seq: 5, runId: null, role: "system", content: { meta: { text: "ignored" } } },
  ] });
  expect(await getSessionHistory({ id: sessionKey, before: 12, limit: 1 })).toStrictEqual({
    earlier: null, messages: [{ seq: 5, runId: null, role: "system", at: since }],
  });
  expect(last(sessionPath + "/history").query).toEqual({ before: "12", limit: "1" });
});

it("returns the history summary and omits a null compaction", async () => {
  const compaction = { id: "cmp_9", upToSeq: 8, summary: "Checked the order." };
  const history = { ...sessionMeta("history"), messages: [], nextAfter: 9, nextBefore: null };
  reply({ ...history, compaction } satisfies Wire.History & Wire.ReadMetadata);
  expect(await getSessionHistory({ id: sessionKey })).toStrictEqual({ messages: [], earlier: null, compaction });
  reply({ ...history, compaction: null } satisfies Wire.History & Wire.ReadMetadata);
  expect(await getSessionHistory({ id: sessionKey })).toStrictEqual({ messages: [], earlier: null });
});

it("returns newest session runs and only pending inputs, ordered by oldest paused run", async () => {
  const signal = new AbortController().signal;
  const other = {
    ...paused, actor: undefined, id: "r2", runId: "r2", startedAt: until, title: null, runLimits: null, totals: null,
    usage: { ...usage, vmMs: 0 },
    inputs: [{ ...paused.inputs[1], id: "p", runId: "r2", kind: "approval", prompt: { tool: "read" } }],
  } satisfies Wire.RunState["runs"][number];
  reply({ ...sessionMeta("runs"), cursor: 11, runs: [paused, other] });
  const runs = await listSessionRuns(sessionKey, signal);
  expect(runs).toStrictEqual([
    {
      id: "r2", sessionId: session.id, startedAt: until, status: "input_required", title: null, handedOff: false,
      agent: binding.agent, idempotencyKey: null, text: "", output: null, batchedInto: null, filesChanged: [], error: null,
      usage: { ...usage, vmMs: 0 }, toolSteps: calls.toolCalls, runLimits: null, totals: null,
      inputs: [{ id: "p", runId: "r2", kind: "approval", prompt: { tool: "read" }, stepId: "b", status: "pending", expiresAt: until }],
    },
    { ...mappedRun, title: "Check" },
  ]);
  expectSessionGet("runs", signal);
  reply({ ...sessionMeta("inputs"), runs: [other, { ...paused, title: null }], workflowWaits: [{ id: "wait" }] });
  expect(await listPendingInputs(sessionKey, signal)).toStrictEqual([
    { id: "q", runId: "r", kind: "question", prompt: { question: "When?" }, actor: paused.actor, runStartedAt: since, expiresAt: until },
    { id: "p", runId: "r2", kind: "approval", prompt: { tool: "read" }, runStartedAt: until, expiresAt: until },
  ]);
  expectSessionGet("inputs", signal);
});

it("keeps a session run's handoff receipt without adding absent limits or totals", async () => {
  const handoff = { tool: "escalate", callId: "c", at: until };
  const toolCalls = [{ id: "c", name: "escalate", ok: true }];
  const completed = { ...paused, status: "completed", endedAt: until, inputs: [], toolCalls, handedOff: true, handoff, runLimits: undefined };
  reply({ ...sessionMeta("runs"), runs: [completed] });
  const { runLimits, ...withoutLimits } = mappedRun;
  expect(await listSessionRuns(sessionKey)).toStrictEqual([{
    ...withoutLimits, status: "completed", endedAt: until, inputs: [], toolSteps: toolCalls,
    title: "Check", handedOff: true, handoff,
  }]);
});

it("answers with the paused actor verbatim and supports unload", async () => {
  const input = { ...calls.inputs[1], id: "q+a%", status: "answered" as const };
  reply({ ...sessionRun, status: "running", inputs: [input] } satisfies Wire.RunRecord);
  expect(await answerInput(sessionKey, input.id, {
    approved: true, answer: "Now", message: "omit", actor: paused.actor,
  }, { keepalive: true })).toStrictEqual({
    ...mappedRun, status: "running", inputs: [{ ...mappedRun.inputs[1], id: input.id, status: "answered" }],
  });
  const posted = last(sessionPath + "/inputs/q%2Ba%25");
  expect(posted).toMatchObject({
    method: "POST", credentials: "same-origin", keepalive: true,
    headers: { "Content-Type": "application/json", "X-Agent-Runtime-Console": "1" },
  });
  expect(JSON.parse(String(posted.body))).toStrictEqual({ approved: true, answer: "Now", actor: paused.actor, wait: false });
});

it.each([true, false])("sends a message only for denied approvals (approved=%s)", async approved => {
  const status = approved ? "answered" : "denied";
  reply({
    ...sessionRun, status: "running", inputs: [{ ...calls.inputs[0], status }], runLimits: null, totals: null,
  } satisfies Wire.RunRecord);
  expect(await answerInput(sessionKey, "old", { approved, message: "Later", actor: paused.actor })).toStrictEqual({
    ...mappedRun, status: "running", inputs: [{ ...mappedRun.inputs[0], status }], runLimits: null, totals: null,
  });
  const posted = last(sessionPath + "/inputs/old");
  expect(posted.method).toBe("POST");
  expect(posted.keepalive).toBeFalsy();
  expect(JSON.parse(String(posted.body))).toStrictEqual({
    approved, actor: paused.actor, wait: false, ...(!approved && { message: "Later" }),
  });
});

it("sends a message without waiting and returns the queued run", async () => {
  const queued = {
    id: "new", sessionId: session.id, handedOff: false, startedAt: since, status: "queued" as const, queuedAt: since, queuePosition: 2,
    idempotencyKey: null, text: "", output: null, batchedInto: null, filesChanged: [], error: null, inputs: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 },
  };
  reply({ ...queued, ...binding, toolCalls: [] } satisfies Wire.RunRecord, 202);
  expect(await sendMessage(sessionKey, "Hi")).toStrictEqual({ ...queued, agent: binding.agent, toolSteps: [] });
  const start = last(sessionPath + "/messages");
  expect(start).toMatchObject({
    method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Agent-Runtime-Console": "1" },
  });
  expect(JSON.parse(String(start.body))).toStrictEqual({ prompt: "Hi", wait: false });
});

it.each(["queue", "steer"] as const)("sends whileRunning=%s when requested", async whileRunning => {
  reply(sessionRun);
  await sendMessage(sessionKey, "Update", undefined, { whileRunning });
  expect(JSON.parse(String(last(sessionPath + "/messages").body))).toStrictEqual({ prompt: "Update", wait: false, whileRunning });
});

it("sends attached files with a message to the same v3 route", async () => {
  const files = [{ path: "uploads/1-a.csv", commit: "c1", contentType: "text/csv" }];
  reply({ ...sessionRun, ...binding, toolCalls: [], inputs: [], usage: { ...sessionRun.usage, browserCalls: 0 } } satisfies Wire.RunRecord);
  await sendMessage(sessionKey, "See this", files);
  const start = last(sessionPath + "/messages");
  expect(JSON.parse(String(start.body))).toStrictEqual({ prompt: "See this", wait: false, files });
});

it("cancels by session and run with a bodyless POST", async () => {
  const totals = {
    inputTokens: 100, cachedInputTokens: 10, uncachedInputTokens: 90, cacheWriteTokens: 0, outputTokens: 15,
    reasoningTokens: 0, modelTokensCostUsd: .05, vmUsd: 0, toolCostUsd: 0, costUsd: .0812, reconciles: true, activeTimeUsd: .0312,
  };
  reply({
    ...sessionRun, id: "r+1%", status: "cancelled", inputs: [], usage: { ...sessionRun.usage, browserCalls: 0 }, totals,
  } satisfies Wire.RunRecord);
  expect(await cancelRun(sessionKey, "r+1%")).toStrictEqual({
    ...mappedRun, id: "r+1%", status: "cancelled", inputs: [], usage: { ...mappedRun.usage, browserSteps: 0 }, totals,
  });
  const cancel = last(sessionPath + "/runs/r%2B1%25/cancel");
  expect(cancel).toMatchObject({ method: "POST", credentials: "same-origin", body: undefined });
  expect(cancel.headers).toStrictEqual({ "X-Agent-Runtime-Console": "1" });
});

it("preserves v3 write errors without retrying through a different route", async () => {
  reply({ error: { code: "input_actor_mismatch", message: "Mismatch" } }, 403);
  await expect(answerInput(sessionKey, "q", { approved: true })).rejects.toMatchObject({ status: 403, code: "input_actor_mismatch" });
  expect(JSON.parse(String(last(sessionPath + "/inputs/q").body))).toStrictEqual({ approved: true, wait: false });
  reply({ error: { code: "session_busy", message: "Busy" } }, 409);
  await expect(sendMessage(sessionKey, "Hi")).rejects.toMatchObject({ status: 409, code: "session_busy" });
  reply({ error: { code: "run_changed", message: "Ended" } }, 409);
  await expect(cancelRun(sessionKey, "r")).rejects.toMatchObject({ status: 409, code: "run_changed" });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

const event = { seq: 12, runId: "r/a%", type: "input_required", createdAt: until, data: { text: "Hi!" } };
const mappedEvent = { seq: 12, runId: event.runId, type: event.type, at: until, data: event.data };
it("reads a single run's events as JSON", async () => {
  const signal = new AbortController().signal;
  reply({
    ...sessionMeta("events", { after: "0", runId: event.runId }), events: [event], nextAfter: event.seq,
  } satisfies Wire.SessionEvents & Wire.ReadMetadata);
  expect(await listSessionEvents({ id: sessionKey, runId: event.runId }, signal)).toStrictEqual([mappedEvent]);
  expectSessionGet("events", signal, { after: "0", runId: event.runId });
});

it.each(["509", null])("uses nextAfter to find a pause after 500 deltas with nextCursor %s", async nextCursor => {
  const signal = new AbortController().signal;
  const deltas = Array.from({ length: 500 }, (_, i) => ({ ...event, type: "text_delta", seq: 10 + i }));
  reply({ ...sessionMeta("events", { after: "0", runId: event.runId }, nextCursor), events: deltas, nextAfter: 509 });
  reply({ ...sessionMeta("events", { after: "509", runId: event.runId }), events: [{ ...event, seq: 510 }], nextAfter: 510 });
  const events = await listSessionEvents({ id: sessionKey, runId: event.runId }, signal);
  expectSessionGet("events", signal, { after: "509", runId: event.runId });
  expect(events).toHaveLength(501);
  expect(events.at(-1)).toEqual({ ...mappedEvent, seq: 510 });
});

it("refreshes a 5,000-event run in one read without losing earlier events or rewalking the run", async () => {
  for (let start = 0; start < 5000; start += 500) {
    reply({ events: Array.from({ length: 500 }, (_, i) => ({ ...event, seq: start + i + 1 })), nextAfter: start + 500 });
  }
  reply({ events: [], nextAfter: 5000 });
  const { result } = renderHook(() => useSessionEvents(sessionKey, event.runId));
  await waitFor(() => expect(result.current.data).toHaveLength(5000));
  expect(fetcher).toHaveBeenCalledTimes(11);
  reply({ events: [{ ...event, seq: 5003 }], nextAfter: 5003 });
  await act(() => result.current.reload());
  expect(fetcher).toHaveBeenCalledTimes(12);
  expect(last("sessions/" + encodeURIComponent(sessionKey) + "/events").query.after).toBe("5000");
  expect(result.current.data).toHaveLength(5001);
  reply({ events: [], nextAfter: 5003 });
  await act(() => result.current.reload());
  expect(last("sessions/" + encodeURIComponent(sessionKey) + "/events").query.after).toBe("5003");
});

const eventsPath = "/console/v3/" + sessionPath + "/events";
function replyCursor(nextAfter: number) {
  reply({
    ...sessionMeta("events", { after: "latest" }), events: [], nextAfter,
  } satisfies Wire.SessionEvents & Wire.ReadMetadata);
}

it("follows from the latest JSON cursor, skipping heartbeats and parsing split v3 SSE frames", async () => {
  const signal = new AbortController().signal;
  const onEvent = vi.fn();
  replyCursor(11);
  const update = { seq: 13, runId: null, type: "session.updated", data: { sessionId: session.id, text: "😊" } };
  const bytes = new TextEncoder().encode(
    ': connected\r\n\r\ndata: invalid\n\nid: 12\r\nevent: input_required\r\ndata: ' +
    JSON.stringify(event).replace(',"data"', ',\r\ndata: "data"') + '\r\n\r\n: heartbeat\n\n' +
    'id: 13\nevent: session.updated\ndata: ' + JSON.stringify({ ...update, createdAt: until + 1 }) + '\n\n',
  );
  fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } }));
  await followSession(sessionKey, onEvent, signal);
  const get = { method: "GET", signal, credentials: "same-origin" };
  expect(fetcher.mock.calls).toEqual([
    [eventsPath + "?after=latest", expect.objectContaining({ ...get, headers: {} })],
    [eventsPath + "?after=11&follow=1", expect.objectContaining({ ...get, headers: { Accept: "text/event-stream" } })],
  ]);
  expect(onEvent.mock.calls).toStrictEqual([[mappedEvent], [{ ...update, at: until + 1 }]]);
});

it("never opens SSE if aborted during the cursor lookup", async () => {
  const controller = new AbortController();
  fetcher.mockImplementationOnce(async () => {
    controller.abort();
    return Response.json({ nextAfter: 0, events: [] });
  });
  await expect(followSession(sessionKey, vi.fn(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("rejects stream HTTP errors and cancels an open reader on abort", async () => {
  const controller = new AbortController();
  replyCursor(0);
  reply({ error: { code: "denied", message: "Denied" } }, 403);
  await expect(followSession(sessionKey, vi.fn(), controller.signal)).rejects.toMatchObject({ status: 403, code: "denied" });
  expect(last(sessionPath + "/events").query).toStrictEqual({ after: "0", follow: "1" });
  const cancel = vi.fn();
  const onEvent = vi.fn(() => controller.abort());
  replyCursor(0);
  fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode(("data: " + JSON.stringify(event) + "\n\n").repeat(2))); }, cancel,
  })));
  await followSession(sessionKey, onEvent, controller.signal);
  expect(onEvent).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it("maps schedules, preserving nullable timing and missing time zones", async () => {
  const signal = new AbortController().signal;
  const base = { prompt: "Check", nextDueAt: until, enabled: true };
  reply({ ...sessionMeta("schedules"), schedules: [
    { ...base, id: "a", cronExpr: "0 1 * * *", intervalSeconds: null, timeZone: "America/Chicago" },
    { ...base, id: "b", cronExpr: null, intervalSeconds: 60, workflow: {} },
  ] } satisfies Wire.Schedules & Wire.ReadMetadata);
  expect(await listSessionSchedules(sessionKey, signal)).toStrictEqual([
    { ...base, id: "a", cron: "0 1 * * *", intervalSeconds: null, timeZone: "America/Chicago" },
    { ...base, id: "b", cron: null, intervalSeconds: 60 },
  ]);
  expectSessionGet("schedules", signal);
});

const ended = { ...recorded, status: "completed", ts: endRange.first_end } as const;
const handoffPage = (ids: string[], nextCursor: string | null = null) => ({
  ...runPage, count: ids.length, nextCursor, truncated: !!nextCursor, cut: !!nextCursor,
  runs: ids.map(id => ({ ...run, id, runId: id, handedOff: true, status: "completed" })),
});
const completedGroup = { ...endRange, agent: "support", status: "completed", runs: 3 } satisfies Wire.RunCount;

it.each([
  { filter: { calledTool: "lookup" }, insert: "calls (run_id, ts, call_kind, tool_name, ok) VALUES (?, ?, 'tool', 'lookup', TRUE)", start: since - 10 },
  { filter: { issue: "tool:timeout" }, insert: "errors VALUES (?, ?, 'tool:timeout')", start: since - 10 },
  { filter: { issue: "admission:queued" }, insert: "admission_events VALUES (?, ?, 'queued')", start: until + 10 },
])("finds a run ending after the window by its in-window event for $filter", async ({ filter, insert, start }) => {
  const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
  const { guardAndRewriteSql } = await import(guardPath);
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const iso = (at: number) => new Date(at).toISOString();
  try {
    db.exec(`CREATE TABLE runs (run_id TEXT, session_id TEXT, agent TEXT, user_id TEXT, actor TEXT, status TEXT,
      ts TEXT, duration_ms INTEGER, cost_usd REAL, model TEXT, config_hash TEXT, error_code TEXT, error_summary TEXT);
      CREATE TABLE calls (run_id TEXT, ts TEXT, call_kind TEXT, tool_name TEXT, ok INTEGER, error_category TEXT, started_at TEXT);
      CREATE TABLE errors (run_id TEXT, ts TEXT, issue_key TEXT);
      CREATE TABLE admission_events (run_id TEXT, ts TEXT, status TEXT);`);
    const addRun = db.prepare("INSERT INTO runs (run_id, agent, status, ts, duration_ms) VALUES (?, 'support', 'completed', ?, ?)");
    const addEvent = db.prepare("INSERT INTO " + insert);
    addRun.run("match", iso(until + 100), until + 100 - start);
    addEvent.run("match", iso(since));
    addRun.run("before", iso(since + 100), 200);
    addEvent.run("before", iso(since - 1));
    addRun.run("after", iso(until + 100), 200);
    addEvent.run("after", iso(until));

    fetcher.mockImplementation(async (url, init) => {
      if (url.startsWith("/console/v3/runs?")) {
        const q = new URL(url, location.origin).searchParams;
        const found = start >= Number(q.get("since")) && start <= Number(q.get("until"));
        return Response.json(handoffPage(found ? ["match"] : []));
      }
      const { sql } = JSON.parse(String(init.body));
      guardAndRewriteSql(sql, { tenantId: "tenant", schemaVersion: "v3" });
      return Response.json(dailySql(db.prepare(sql).all()));
    });
    const query = { ...window, ...filter, limit: 1 };
    const totals = { total: 1, byStatus: { completed: 1, failed: 0, cancelled: 0 }, byAgent: { support: 1 }, handedOff: 1 };
    expect(await findRuns(query)).toMatchObject({
      ...totals, runs: [{ id: "match", startedAt: start, endedAt: until + 100, handedOff: true }],
    });
    expect(await findRuns({ ...query, offset: 1 })).toMatchObject({ ...totals, runs: [] });
    expect(await findRuns({ ...window, limit: 1 })).toMatchObject({ total: 1, runs: [{ id: "before" }] });
  } finally {
    db.close();
  }
});

it("walks the filtered handoff index and counts the SQL intersection across pages", async () => {
  const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
  const { guardAndRewriteSql } = await import(guardPath);
  const queries: string[] = [];
  const index: Record<string, string>[] = [];
  fetcher.mockImplementation(async (url, init) => {
    if (url.startsWith("/console/v3/runs?")) {
      const q = Object.fromEntries(new URL(url, location.origin).searchParams);
      index.push(q);
      return Response.json(q.cursor ? handoffPage(["r'1", "other issue"]) : handoffPage(["off-page"], "more+/="));
    }
    const { sql } = JSON.parse(String(init.body));
    queries.push(sql);
    const rows = sql.startsWith("SELECT status") ? [completedGroup] : sql.startsWith("SELECT COUNT") ? [{ matches: 2 }]
      : sql.startsWith("SELECT run_id, tool_name") ? [] : [ended, { ...ended, run_id: "r2" }];
    return Response.json(dailySql(rows));
  });
  const controller = new AbortController();
  const selected = { session: "a", agent: "support", personId: "p" };
  const page = await findRuns({ ...window, ...selected, limit: 2, offset: 1, status: ["completed"],
    issue: "tool:'timeout", calledTool: "get'order", ids: ["r'1", "r2", "off-page"] }, controller.signal);
  const params = { ...wireWindow, ...selected, handedOff: "true", limit: "200" };
  expect(index).toEqual([params, { ...params, cursor: "more+/=" }]);
  expect(fetcher.mock.calls.every(([, init]) => init.signal === controller.signal)).toBe(true);
  expect(page).toMatchObject({ total: 3, handedOff: 2, runs: [{ handedOff: true }, { handedOff: false }] });
  const count = queries.find(sql => sql.startsWith("SELECT COUNT"))!;
  const selection = queries[0].split(" FROM runs WHERE ")[1].split(" ORDER BY ")[0];
  expect(count).toBe("SELECT COUNT(*) AS matches FROM runs WHERE run_id IN ('r''1', 'off-page') AND " + selection);
  for (const sql of queries) guardAndRewriteSql(sql, { tenantId: "tenant", schemaVersion: "v3" });
});

it("checks earlier starts for runs that ended just inside the window", async () => {
  sqlReply([{ ...ended, ts: timed.since }]);
  sqlReply([{ ...completedGroup, first_end: timed.since, runs: 1 }]);
  reply(handoffPage([]));
  sqlReply([]);
  reply(handoffPage(["r'1"]));
  const page = await findRuns({ ...window, limit: 1 });
  expect(page).toMatchObject({ handedOff: 1, runs: [{ handedOff: true }] });
  expect(last("runs").query).toEqual({ since: String(since - 200), until: String(since - 1), handedOff: "true", limit: "200" });
});

it("bounds an ID lookup by the matching group's ends and includes missing durations safely", async () => {
  sqlReply([{ ...ended, duration_ms: null }]);
  sqlReply([{ ...completedGroup, longest_ms: null, runs: 1 }]);
  reply(handoffPage(["r'1"]));
  sqlReply([]);
  const result = await findRuns({ ids: ["r'1"], limit: 1 });
  expect(result).toMatchObject({ handedOff: 1, runs: [{ handedOff: true }] });
  expect(Object.fromEntries(new URL(fetcher.mock.calls[2][0], location.origin).searchParams))
    .toEqual({ since: "0", until: String(until - 1), handedOff: "true", limit: "200" });
});

it.each(["empty", "failed", "capped", "incomplete"])("keeps recorded rows when the handoff read is %s", async kind => {
  sqlReply([ended]);
  sqlReply([completedGroup]);
  let start = 0;
  fetcher.mockImplementation(async url => {
    if (url.endsWith("/analytics/sql")) return Response.json(dailySql([]));
    if (kind === "failed") return Response.json({ error: { message: "Offline" } }, { status: 503 });
    if (kind === "empty") return Response.json(handoffPage([]));
    if (kind === "incomplete") return Response.json({ ...handoffPage(["r'1"]), truncated: true });
    const ids = Array.from({ length: 200 }, () => start++ === 0 ? "r'1" : "run_" + start);
    return Response.json(handoffPage(ids, String(start)));
  });
  const result = await findRuns({ ...window, limit: 1 });
  expect(start).toBe(kind === "capped" ? 2000 : 0);
  expect(result.total).toBe(3);
  expect(result.handedOff).toBe(kind === "empty" ? 0 : undefined);
  expect(result.runs[0].handedOff).toBe(kind === "empty" ? false : undefined);
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith("/analytics/sql"))).toHaveLength(3);
});

it("splits large quoted handoff ID lists at the SQL guard limit without losing the total", async () => {
  sqlReply([]);
  sqlReply([{ ...completedGroup, runs: 400 }]);
  const ids = Array.from({ length: 400 }, (_, i) => "run_" + String(i).padStart(24, "0"));
  reply(handoffPage(ids.slice(0, 200), "next"));
  reply(handoffPage(ids.slice(200)));
  const statements: string[] = [];
  fetcher.mockImplementation(async (_, init) => {
    const { sql } = JSON.parse(String(init.body));
    statements.push(sql);
    return Response.json(dailySql([{ matches: sql.match(/'run_\d+'/g).length }]));
  });
  const page = await findRuns({ ...window, limit: 10, offset: 400 });
  expect(page.handedOff).toBe(400);
  expect(statements).toHaveLength(2);
  for (const statement of statements) expect(statement.length).toBeLessThanOrEqual(8192);
});
