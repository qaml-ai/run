import { createRequire } from "node:module";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { v2Api } from "@/lib/client/v2/adapter";
import type * as Wire from "@/lib/client/v2/wire";

const {
  getRun, listHistory, findRuns, listRunErrors,
  getAgent, listAgents, listSessions, getSession, useSessionIndex, listRuns, summarizeRuns, listIssues, sql, listSteps, isAnalyticsUnavailable,
  listAdmissionEvents, summarizeAdmission, getPerson, listPeople, getGoal, listGoals, listEvents,
  getExperiment, getExperimentResults, listExperiments, getMe, getLimits, getBudget, listModels,
} = v2Api;
import { getUsage } from "@/lib/client/v2/usage";

const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const reply = (data: unknown, status = 200) => fetcher.mockResolvedValueOnce(Response.json(data, { status }));
function last(path: string) {
  const [url, init] = fetcher.mock.calls.at(-1)!;
  const target = new URL(url, location.origin);
  expect(target.pathname).toBe("/console/v2/" + path);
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
it("rejects slot history and both values of the handoff filter before making a v2 request", async () => {
  await expect(v2Api.getSlotHistory({ ...window, bucketMs: 3600000 })).rejects.toMatchObject({
    status: 0, message: "Slot history needs the v3 API",
  });
  for (const handedOff of [true, false]) {
    const error = { status: 0, message: expect.stringContaining("needs the v3 API") };
    await expect(listRuns({ ...window, handedOff })).rejects.toMatchObject(error);
    await expect(summarizeRuns({ ...window, handedOff, groupBy: "model" })).rejects.toMatchObject(error);
  }
  expect(fetcher).not.toHaveBeenCalled();
});
const wireWindow = { since: String(since), until: String(until - 1) };
const identity = { agentId: "agt_1", agentKey: "ticket-1", userId: "visitor", definitionSlug: "support" };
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
  ...identity, ...usage, runId: "run_1", agentDeleted: false, status: "failed", actor: "web", errorCode: "timeout",
  goals: [{ goal: "purchase", source: "customer", at: since + 500 }], startedAt: since, endedAt: since + 1500,
  durationMs: 1500, model: "example", failedTools: ["lookup"], configHash: "abc", billingMode: "byok",
  providerError: null, error: { layer: "tool", category: "timeout", rawCode: "timeout", retryable: true },
  vmMs: 42, agentMs: 1000, firstTokenMs: 123, firstToolMs: 456, toolCallCount: 2, toolErrorCount: 1, filesChangedCount: 4,
  experimentId: "exp_1", experimentArm: "candidate", consoleUrl: "link",
} satisfies Wire.RunRow;
const runPage = {
  countName: "runs", count: 1, runs: [run], cut: false, truncated: false, coverage, nextCursor: null,
  scope: { ...timed, timeRange, filters: {} },
} satisfies Wire.Runs;
const session = {
  id: "agt_1", key: "ticket-1", definition: "support", model: "example", effectiveModel: "example", keyScope: null,
  repoId: null, branch: "main", running: false, createdAt: since, updatedAt: until, needsInput: false, failedRuns24h: 2,
  latestRun: { id: "run_1", status: "failed", at: since, error: { code: "timeout", providerError: "busy" } },
} satisfies Wire.AgentRow;
const failures24h = { agents: 1, runs: 2 };

it("reads definitions by slug and maps inherited agents and rosters", async () => {
  const agent = {
    slug: "support", createdAt: since, updatedAt: until,
    config: {
      model: "example", instructions: "Help", tools: [{ name: "lookup", deferred: true }], builtins: ["history", "tool_search"],
      definition: "base", runLimits: { maxIdenticalToolCalls: 3 },
      webTools: { search: { userLocation: { country: "US" }, allowedDomains: ["example.org"] } },
      delegateRoster: { definitions: ["triage"], inline: null }, workflowRoster: null,
      historyStores: ["tickets"], memoryStores: [{ storeId: "notes", access: "read_write" }],
      queue: { mode: "each" }, browser: { provider: "cloudflare", engine: "chromium" },
      compactOnIdle: { enabled: true }, delegate: { defaultBranch: "shared" }, admission: "queue",
      outputSchema: { type: "object" }, outputSchemaRetries: 1, whileRunning: "steer", maxSteps: 10,
    },
  } satisfies Wire.Definition;
  reply({ definitions: [agent] });
  const [listed] = await listAgents();
  expect(listed.config).toMatchObject({
    agent: "base", runLimits: { maxIdenticalToolSteps: 3 },
    webTools: { search: { location: { country: "US" }, allowedDomains: ["example.org"] } },
    delegateRoster: { agents: ["triage"], inline: null }, workflowRoster: null,
    memoryStores: agent.config.memoryStores, builtins: agent.config.builtins, outputSchemaRetries: 1,
  });
  expect(listed.config).not.toHaveProperty("definition");
  expect(last("definitions").query).toEqual({});
  reply(agent);
  expect(await getAgent("support")).toEqual(listed);
  last("definitions/support");
});

it("translates session filters, failure details, history and the last run", async () => {
  // Extra response properties must never opt the UI into lifecycle or handoff features.
  const unexpected = { ...session, state: "active", handedOff: true };
  reply({ agents: [unexpected], nextCursor: "1", total: 3, failures24h } satisfies Wire.AgentPage);
  const page = await listSessions({ agent: "support", channel: "inbox+sales", prefix: "ticket", limit: 1 });
  expect(last("agents").query).toEqual({ definitionId: "support", order: "recent", prefix: "ticket", limit: "1" });
  expect(page).toMatchObject({
    sessions: [{ agent: "support", key: "ticket-1", lastRun: session.latestRun, waitingForAnswer: false, isRunning: false, failedRuns24h: 2 }],
    total: 3, nextCursor: "1", complete: false, failures24h: { sessions: 1, runs: 2 },
  });
  for (const key of ["definition", "running", "needsInput", "latestRun", "state", "handedOff"]) {
    expect(page.sessions[0]).not.toHaveProperty(key);
  }
  const detail = {
    id: session.id, key: session.key, definition: "support", model: "example", tenantId: "tenant", engine: "pi",
    keyScope: null, instructions: "Help", language: null, tools: [], mcpServers: [], createdAt: since, updatedAt: until,
    builtins: ["history"], approvalRequired: [], skills: [], queue: { mode: "each", windowMs: 0 },
    repoId: null, lineage: null, branch: "main", idleTtlSeconds: 90, spendLimitUsd: 2, configHash: "abc",
    history: { enabled: true }, historyIndex: { messages: 5, scannedThrough: 7, rowsWritten: 6 },
    defaultMemoryStoreId: "notes", dreaming: { enabled: false, idleSeconds: 60 }, channel: { id: "ch", kind: "web" },
    sandbox: { instanceType: "standard-2" }, sandboxStatus: { state: "pending" },
    delegateRoster: { definitions: ["triage"], inline: null }, runLimits: { maxIdenticalToolCalls: null },
    webTools: { search: { userLocation: { city: "Chicago" } } },
    status: "idle", activeRunId: null, messageCount: 5, lastRun: {
      id: "run_1", agentId: "agt_1", startedAt: since, status: "failed", configHash: "abc",
      idempotencyKey: null, text: "", output: null, batchedInto: null, filesChanged: [],
      inputs: [{ id: "q", runId: "run_1", toolCallId: "c", kind: "question", prompt: {}, status: "expired", expiresAt: until }],
      toolCalls: [{ id: "c", name: "lookup", ok: false }], runLimits: { maxIdenticalToolCalls: 4 },
      error: { code: "timeout", message: "Timed out", providerError: "busy" },
      usage: { ...usage, vmMs: 42, firstToolMs: 456, agentMs: 500, browserCalls: 2 },
    },
  } satisfies Wire.AgentView;
  reply(detail);
  const result = await getSession("ticket/1");
  expect(result).toMatchObject({
    runLimits: { maxIdenticalToolSteps: null }, webTools: { search: { location: { city: "Chicago" } } },
    agent: "support", configHash: "abc", historyIndex: detail.historyIndex, defaultMemoryStoreId: "notes",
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
  last("agents/ticket%2F1");
  reply({ ...detail, definition: undefined, lastRun: null });
  expect(await getSession("ticket/1")).toMatchObject({ agent: null, lastRun: null });
  const sandbox = { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 } };
  const vmMsByInstanceType = { "custom:8:24576:40000": 42 };
  reply({ ...detail, sandbox, lastRun: { ...detail.lastRun, usage: { ...detail.lastRun.usage, vmMsByInstanceType } } } satisfies Wire.AgentView);
  expect(await getSession("ticket/1")).toMatchObject({ sandbox, lastRun: { usage: { vmMsByInstanceType } } });
});

it("shares the shell index and its account counts across session subscribers", async () => {
  const counts = { total: 2, needsInput: 1, latestFailed: 1 };
  reply({
    agents: [session, { ...session, id: "agt_2", needsInput: true, latestRun: { id: "r2", status: "input_required", at: since } }],
    counts, failures24h,
  } satisfies Wire.Agents);
  const { result } = renderHook(() => [useSessionIndex({ enabled: true }), useSessionIndex({ enabled: true })]);
  await waitFor(() => expect(result.current[1].data?.counts).toEqual({ total: 2, waitingForAnswer: 1, lastRunFailed: 1 }));
  expect(result.current[0].data?.sessions).toMatchObject([{ waitingForAnswer: true }, { agent: "support" }]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(last("agents").query).toEqual({});
});

it("keeps unknown session state absent on older list responses", async () => {
  const { needsInput, running, latestRun, failedRuns24h, ...older } = session;
  reply({ agents: [older] });
  const { result } = renderHook(() => useSessionIndex({ enabled: true }));
  await waitFor(() => expect(result.current.data?.complete).toBe(true));
  const data = result.current.data!;
  expect(data.counts).toBeUndefined();
  expect(data.total).toBe(1);
  expect(data.sessions[0].waitingForAnswer).toBeUndefined();
  expect(data.sessions[0].isRunning).toBeUndefined();
  expect(data.sessions[0].lastRun).toBeUndefined();
  expect(data.sessions[0]).not.toHaveProperty("state");
  expect(data.sessions[0]).not.toHaveProperty("handedOff");
});

it("maps run filters and scope, including false, and passes opaque cursors intact", async () => {
  const q = { ...window, session: "agt_1", agent: "support", personId: "visitor", goalHit: false, limit: 1, personFirstSeenUntil: until };
  const unexpected = { ...run, handedOff: true };
  reply({
    ...runPage, runs: [unexpected], nextCursor: "pg+/=", truncated: true, cut: true, coverage: { ...coverage, truncated: true },
    scope: { ...timed, timeRange, filters: {
      agent: "agt_1", definitionSlug: "support", userId: "visitor", userFirstSeenUntil: until - 1,
      goalHit: false, status: ["failed", "cancelled"],
    } },
  } satisfies Wire.Runs);
  const page = await listRuns({ ...q, status: ["failed", "cancelled"] });
  expect(last("runs").query).toEqual({
    ...wireWindow, agent: "agt_1", definitionSlug: "support", userId: "visitor", goalHit: "false", status: "failed,cancelled",
    userFirstSeenUntil: String(until - 1), limit: "1",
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
  for (const key of [...Object.keys(identity), "handedOff", "agentMs", "toolCallCount"]) {
    expect(page.runs[0]).not.toHaveProperty(key);
  }
  reply({ ...runPage, runs: [], count: 0 });
  expect((await listRuns({ ...q, cursor: page.nextCursor! })).nextCursor).toBeNull();
  expect(last("runs").query.cursor).toBe("pg+/=");
});

it("supports non-calendar summary groupings and maps counts, windows and conversions", async () => {
  const entry = {
    ...usage, key: "all", runs: 4, completed: 3, failed: 1, cancelled: 0, active: 0, failureRate: .25,
    distinctUsers: 2, distinctActors: 3, goalHits: 1, toolCalls: 5, toolErrors: 1,
    durationMs: { p50: 1500, p90: 3000 }, firstTokenMs: { p50: null, p90: null },
    conversion: { goal: "resolved", eligibleUsers: 2, convertedUsers: 1, userConversionRate: .5,
      eligibleRuns: 4, convertedRuns: 1, runConversionRate: .25, hitsBySource: { runtime: 1, customer: 0, model: 0, unknown: 0 } },
  } satisfies Wire.Entry;
  for (const groupBy of ["model", "session", "personId", "actor", "configHash", "errorCode"] as const) {
    const wire = groupBy === "session" ? "agent" : groupBy === "personId" ? "userId" : groupBy;
    const group = groupBy === "session" ? { ...entry, key: "agt_1", agentKey: "ticket-1", agentDeleted: true, consoleUrl: null }
      : groupBy === "personId" ? { ...entry, key: "p", firstSeen: since, lastSeen: null, aliasCount: 1 } : entry;
    reply({
      countName: "runs", groupBy: wire, scope: { ...timed, timeRange, filters: { goal: "resolved" }, groupBy: wire },
      window: indexedWindow, scannedWindow: { ...indexedWindow, since: since + 100 }, scannedRows: 20_000,
      counts: { matchedRuns: 4, failedRuns: 1, distinctUsers: 2, goalHits: 1, groupsReturned: 1, groupsTotal: 1 },
      groups: [group], totals: entry, coverage: { ...coverage, truncated: true }, cut: true, truncated: true,
    } satisfies Wire.Summary);
    const summary = await summarizeRuns({ ...window, groupBy, goal: "resolved" });
    expect(last("runs/summary").query).toEqual({ ...wireWindow, groupBy: wire, goal: "resolved" });
    expect(summary).toMatchObject({
      groupBy, scope: { groupBy, timeRange }, window, scannedWindow: { since: since + 100, until }, scannedRows: 20_000,
      counts: { distinctPeople: 2, groupsReturned: 1, goalHits: 1 }, coverage: { truncated: true }, cut: true,
      totals: { distinctPeople: 2, toolSteps: 5, durationMs: entry.durationMs, conversion: {
        eligiblePeople: 2, convertedPeople: 1, personConversionRate: .5, runConversionRate: .25, hitsBySource: entry.conversion.hitsBySource,
      } },
    });
    if (groupBy === "session") expect(summary.groups[0]).toMatchObject({ sessionKey: "ticket-1", sessionDeleted: true, consoleUrl: null });
    if (groupBy === "personId") expect(summary.groups[0]).toMatchObject({ firstSeen: since, lastSeen: null, aliasCount: 1 });
  }
});

function dailySummary(bounds: { since: number; until: number }, count: number, truncated = false) {
  const window = { since: bounds.since, until: bounds.until - 1 };
  return {
    window, scannedWindow: window, scope: { filters: { agent: "agt_1" } }, groupBy: "day", count,
    groups: [{ key: "UTC", runs: 99, events: 99 }], coverage: { ...coverage, truncated }, truncated,
    counts: { matchedRuns: count, distinctUsers: 1 },
    totals: { key: "all", runs: count, distinctUsers: 1, toolCalls: count * 2, events: count, p90WaitMs: 42 },
  };
}

function dailySql(rows: unknown[], truncated = false) {
  return {
    rows, scope: { tables: ["runs", "admission_events"] }, cut: false, truncated: false,
    coverage: { ...coverage, source: "iceberg", truncated },
  };
}

// Exercise the actual v2 grammar, then execute the logical query against tenant-local fixtures.
async function executeDays(statement: string, times: number[]) {
  const guard = await vi.importActual<{
    guardAndRewriteSql: (sql: string, options: { tenantId: string }) => unknown;
  }>("../../v2/worker/src/observability/sql-guard.ts");
  guard.guardAndRewriteSql(statement, { tenantId: "tenant" });
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE runs (ts TEXT, agent_id TEXT, run_id TEXT, definition_slug TEXT, status TEXT,
      actor TEXT, user_id TEXT, cost_usd REAL, tool_call_count INTEGER, input_tokens INTEGER,
      output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER);
      CREATE TABLE admission_events (ts TEXT, agent_id TEXT, status TEXT, model TEXT, actor TEXT, duration_ms INTEGER);
      CREATE TABLE outcomes (run_id TEXT, goal_slug TEXT);
      CREATE TABLE calls (run_id TEXT, call_kind TEXT, tool_name TEXT, ok INTEGER);`);
    for (const [i, time] of times.entries()) {
      const ts = new Date(time).toISOString();
      db.prepare("INSERT INTO runs VALUES (?, 'agt_1', ?, 'support', 'failed', ?, 'u', .1, 2, 1, 2, 3, 4)")
        .run(ts, String(i), "O'Brien");
      db.prepare("INSERT INTO admission_events VALUES (?, 'agt_1', 'queue_expired', 'agent', ?, 40)").run(ts, "O'Brien");
      db.prepare("INSERT INTO calls VALUES (?, 'tool', 'lookup', FALSE)").run(String(i));
      db.prepare("INSERT INTO outcomes VALUES (?, 'resolved')").run(String(i));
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
    counts: { groupsTotal: 3, groupsReturned: 1 }, cut: true, truncated: false, coverage: { truncated: true },
  });
  expect(await summarizeAdmission({ ...query, kind: ["session_busy", "queue_expired"], origin: "session" }, signal)).toMatchObject({
    window: bounds, totals: { events: 5, p90WaitMs: 42 }, groups: [{ key, events: 3, expired: 3, avgWaitMs: 40, p90WaitMs: null }],
    cut: true, truncated: true, coverage: { truncated: true },
  });
  expect(fetcher).toHaveBeenCalledTimes(4);
  for (const [url, init] of fetcher.mock.calls) {
    expect(init.signal).toBe(signal);
    if (url.endsWith("/analytics/sql")) {
      const { sql } = JSON.parse(String(init.body));
      for (const t of [bounds.since, local(0), local(1), bounds.until]) expect(sql).toContain(new Date(t).toISOString());
      expect(sql).toContain("actor = 'O''Brien'");
      expect(sql).toContain("agent_id = 'agt_1'");
    } else {
      const params = new URL(url, location.origin).searchParams;
      expect(Number(params.get("until"))).toBe(bounds.until - 1);
      expect(Number(params.get("since"))).toBe(bounds.since);
    }
  }
});

it("uses one summary and one SQL request each for 30 local days, with no UTC groups", async () => {
  const bounds = { since: +new Date(2026, 11, 1), until: +new Date(2026, 11, 31) };
  const times = [+new Date(2026, 11, 14, 21)];
  fetcher.mockImplementation(async (url, init) => {
    if (!url.endsWith("/analytics/sql")) return Response.json(dailySummary(bounds, 1));
    return Response.json(dailySql(await executeDays(JSON.parse(String(init.body)).sql, times)));
  });
  const q = { ...bounds, groupBy: "day" } as const;
  expect(await summarizeRuns(q)).toMatchObject({ cut: false, groups: [{ key: "2026-12-14", runs: 1 }] });
  expect(await summarizeAdmission(q)).toMatchObject({ cut: false, groups: [{ key: "2026-12-14", events: 1 }] });
  expect(fetcher.mock.calls.map(([url]) => url.split("?")[0])).toEqual([
    "/console/v2/runs/summary", "/console/v2/analytics/sql",
    "/console/v2/admission-events/summary", "/console/v2/analytics/sql",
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

it("never rebuilds a capped scan from its oldest timestamp or returns 20,001 runs against 20,000", async () => {
  const summary = dailySummary(window, 20_000, true);
  reply({ ...summary, scannedWindow: { ...summary.window, since: since + 1000 } });
  reply(dailySql([{ day: "2026-12-10", runs: 19_999 }, { day: "2026-12-08", runs: 2 }]));
  const result = await summarizeRuns({ ...window, groupBy: "day" });
  expect(result).toMatchObject({ totals: { runs: 20_000 }, cut: true, coverage: { truncated: true }, groups: [] });
  expect(result.counts.groupsReturned).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("withholds excess admission events even if coverage did not flag the mismatch", async () => {
  reply(dailySummary(window, 3));
  reply(dailySql([{ day: "2026-12-09", events: 2 }, { day: "2026-12-10", events: 2 }]));
  expect(await summarizeAdmission({ ...window, groupBy: "day" })).toMatchObject({
    totals: { events: 3 }, cut: true, coverage: { truncated: true }, groups: [],
  });
});

it.each(["summary", "sql", "lag"])("marks both series incomplete on %s coverage gaps", async source => {
  for (const read of [summarizeRuns, summarizeAdmission]) {
    const summary = dailySummary(window, source === "lag" ? 2 : 1);
    reply({ ...summary, coverage: { ...coverage, truncated: source === "summary" } });
    reply(dailySql([{ day: "2026-12-10", events: 1, runs: 1 }], source === "sql"));
    expect(await read({ ...window, groupBy: "day" })).toMatchObject({
      cut: true, coverage: { truncated: true }, groups: [{ key: "2026-12-10" }],
    });
  }
});

it("keeps zero totals empty, rejects unsupported filters without widening and propagates non-503 errors", async () => {
  reply(dailySummary(window, 0));
  expect(await summarizeAdmission({ ...window, groupBy: "day" })).toMatchObject({ cut: false, groups: [] });
  reply(dailySummary(window, 4));
  expect(await summarizeRuns({ ...window, groupBy: "day", personFirstSeenSince: since }))
    .toMatchObject({ groups: [], cut: true, coverage: { unavailableTables: [{ table: "runs" }] } });
  expect(fetcher).toHaveBeenCalledTimes(2);
  reply(dailySummary(window, 4));
  reply({ error: { message: "bad SQL" } }, 400);
  await expect(summarizeRuns({ ...window, groupBy: "day" })).rejects.toMatchObject({ status: 400 });
});

it("preserves issue counts, coverage, example links and recovery filters", async () => {
  reply({
    countName: "issues", count: 1, totalErrors: 5, limit: 50, offset: 5, truncated: false, cut: false,
    coverage: { ...coverage, source: "iceberg" },
    scope: { ...timed, groupBy: ["issueKey", "layer", "category", "tool"], filters: { agentId: "agt_1", userId: "p", recovered: "false" } },
    issues: [{ issueKey: "tool:timeout:lookup", affectedUsers: 3, layer: "tool", category: "timeout", toolName: "lookup",
      count: 5, failedRunCount: 4, recoveredCount: 0, firstSeen: timed.since, lastSeen: timed.until, consoleUrl: "link",
      rawCodes: ["timeout"], sampleSummary: "Timed out", exampleRuns: [
        { runId: "r", callId: "c", agentId: "agt_1", consoleUrl: "link", ts: timed.since, recovered: false, runStatus: "failed" },
      ] }],
  } satisfies Wire.Issues);
  const page = await listIssues({ ...window, session: "agt_1", personId: "p", recovered: false, offset: 5 });
  expect(last("issues").query).toEqual({ since: String(since), until: String(until), agentId: "agt_1", userId: "p", recovered: "false", offset: "5" });
  expect(page).toMatchObject({
    countName: "issues", totalErrors: 5, coverage: { source: "iceberg" },
    scope: { filters: { session: "agt_1", personId: "p", recovered: false }, groupBy: ["key", "layer", "category", "tool"] },
    issues: [{ key: "tool:timeout:lookup", affectedPeople: 3, sampleSummary: "Timed out", failedRunCount: 4,
      exampleRuns: [{ sessionId: "agt_1", stepId: "c", consoleUrl: "link" }] }],
  });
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
  expect(last("analytics/sql")).toMatchObject({ method: "POST", body: JSON.stringify({ sql: statement, limit: 1 }) });
  reply({ error: { code: "analytics_backend_unavailable", message: "Unavailable" } }, 503);
  const error = await sql(statement, 1).catch(e => e);
  expect(isAnalyticsUnavailable(error)).toBe(true);
  expect(isAnalyticsUnavailable(new ApiError(503, "unexpected", "other"))).toBe(false);
  expect(isAnalyticsUnavailable(new ApiError(400, "bad", "analytics_backend_unavailable"))).toBe(false);
});

it("maps admission event and summary queries, scopes, wait statistics and coverage", async () => {
  const metadata = {
    countName: "admission_events", count: 1, cut: false,
    coverage: { source: "admission_events", sampled: false, truncated: false, costs: null, dataStartAt: null, freshnessLagMs: null },
  } as const;
  reply({
    ...metadata, scope: { ...timed, filters: { agent: "agt_1", kind: ["queued", "queue_expired"] } }, nextCursor: null,
    events: [{ id: 9, at: since, tenantId: "tenant", origin: "api", kind: "queued", agentId: "agt_1", userId: "p", entryKind: "agent",
      queuePosition: 3, observedValue: 10, limitValue: 10, detail: "concurrency", retryAfterMs: 1500, consoleUrl: "link" }],
  } satisfies Wire.Admission);
  const page = await listAdmissionEvents({ ...window, session: "agt_1", kind: ["queued", "queue_expired"] });
  expect(page).toMatchObject({
    ...metadata, scope: { filters: { session: "agt_1", kind: ["queued", "queue_expired"] } },
    events: [{ personId: "p", sessionId: "agt_1", entryKind: "session", queuePosition: 3, retryAfterMs: 1500 }],
  });
  expect(last("admission-events").query).toEqual({ ...wireWindow, agent: "agt_1", kind: "queued,queue_expired" });
  const busy = { agent: "agt_1", origin: "agent" } as const;
  reply({
    ...metadata, scope: { ...timed, filters: { ...busy, kind: ["agent_busy"] } }, nextCursor: null,
    events: [{ id: 10, at: since, tenantId: "tenant", origin: "agent", kind: "agent_busy" }],
  } satisfies Wire.Admission);
  const filters = { session: "agt_1", origin: "session", kind: "session_busy" } as const;
  expect(await listAdmissionEvents({ ...window, ...filters })).toMatchObject({
    scope: { filters: { ...filters, kind: ["session_busy"] } }, events: [{ kind: "session_busy", origin: "session" }],
  });
  expect(last("admission-events").query).toEqual({ ...wireWindow, ...busy, kind: "agent_busy" });
  const totals = { events: 4, refused: 0, queued: 2, expired: 0, avgWaitMs: 30, p90WaitMs: 45, maxWaitMs: 45 };
  reply({
    ...metadata, count: 4, groupBy: "agent", window: indexedWindow, scope: { ...timed, groupBy: "agent", filters: {} },
    totals, groups: [{ ...totals, key: "agt_1", consoleUrl: "link" }], truncated: false,
  } satisfies Wire.AdmissionSummary);
  expect(await summarizeAdmission({ ...window, groupBy: "session" })).toMatchObject({
    groupBy: "session", scope: { groupBy: "session" }, totals, window, groups: [{ key: "agt_1", consoleUrl: "link" }],
  });
  expect(last("admission-events/summary").query).toEqual({ ...wireWindow, groupBy: "agent" });
  reply({
    ...metadata, groupBy: "kind", window: indexedWindow, scope: { ...timed, groupBy: "kind", filters: {} },
    totals, groups: [{ ...totals, key: "agent_busy" }], truncated: false,
  } satisfies Wire.AdmissionSummary);
  expect((await summarizeAdmission({ ...window, groupBy: "kind" })).groups[0].key).toBe("session_busy");
});

it("translates people, goal scope and customer events", async () => {
  const person = { userId: "u/a", aliases: ["visitor"], firstSeen: since, lastSeen: until - 1, consoleUrl: null };
  reply({
    users: [{ ...person, converted: true, firstConvertedAt: since + 100 }], nextCursor: null, count: 1, truncated: false,
    scope: { timeRange, filters: { firstSeenSince: since, firstSeenUntil: until - 1, goal: "purchase" } },
  } satisfies Wire.Users);
  expect(await listPeople({ ...window, goal: "purchase", seen: "first" })).toMatchObject({
    people: [{ id: "u/a", converted: true, firstConvertedAt: since + 100 }], scope: { timeRange, filters: { firstSeenUntil: until } },
  });
  expect(last("users").query).toEqual({ firstSeenSince: String(since), firstSeenUntil: String(until - 1), goal: "purchase" });
  reply({ ...person, resolvedFromAlias: "visitor", runsCount: 3, failedRunsCount: 1, goalHitsCount: 2 } satisfies Wire.UserDetail);
  expect(await getPerson("u/a")).toMatchObject({ id: "u/a", resolvedFromAlias: "visitor", runsCount: 3, failedRunsCount: 1, goalHitsCount: 2 });
  last("users/u%2Fa");
  const goal = {
    slug: "purchase", agent: "agt_1", enabled: false, name: "Purchase", description: "Paid", source: "customer",
    matcher: { kind: "customer_event", event: "paid", windowMs: 60000, propertyConditions: [{ path: "total", op: "exists" }] },
    createdAt: since, updatedAt: until,
  } satisfies Wire.GoalRow;
  reply({ goals: [goal] });
  expect(await listGoals({ session: "agt_1", enabled: false })).toMatchObject([{ session: "agt_1", source: "customer" }]);
  expect(last("goals").query).toEqual({ agent: "agt_1", enabled: "false" });
  reply(goal);
  expect(await getGoal("purchase")).toMatchObject({ session: "agt_1", matcher: goal.matcher });
  last("goals/purchase");
  reply({ ...goal, matcher: { kind: "tool_call", tool: "checkout" } } satisfies Wire.GoalRow);
  expect((await getGoal("purchase")).matcher).toEqual({ kind: "tool_step", tool: "checkout" });
  reply({
    scope: { timeRange, filters: { userId: "p", agent: "agt_1" } }, nextCursor: null, count: 1, truncated: false,
    events: [{ id: "evt_1", name: "paid", userId: "p", actor: "visitor", agent: "agt_1", runId: null, timestamp: since,
      properties: { total: 9 }, dedupeId: null, createdAt: since }],
  } satisfies Wire.Events);
  const filters = { personId: "p", session: "agt_1" };
  expect(await listEvents({ ...window, ...filters })).toMatchObject({
    scope: { filters }, events: [{ ...filters, dedupeId: null, properties: { total: 9 } }],
  });
  expect(last("events").query).toEqual({ ...wireWindow, userId: "p", agent: "agt_1" });
});

it("maps experiment sessions and keeps optional review fields and nullable result intervals", async () => {
  const exp = {
    id: "exp_1", agentId: "agt_1", agentKey: "ticket", state: "stopped", lifecycle: "Tested", candidatePercent: 50,
    createdAt: since, stoppedAt: until, evalRunId: "eval", evalSet: "support",
  } as const;
  reply({ experiments: [exp] } satisfies Wire.Experiments);
  expect(await listExperiments()).toMatchObject([{ sessionId: "agt_1", sessionKey: "ticket", evalRunId: "eval" }]);
  last("experiments");
  reply({ ...exp, candidate: { model: "test", builtinTools: null }, confirmation: "Apply", canUndo: false } satisfies Wire.Experiment);
  expect(await getExperiment("exp_1")).toMatchObject({ sessionKey: "ticket", candidate: { model: "test" }, canUndo: false, confirmation: "Apply" });
  last("experiments/exp_1");
  const empty = { rate: null, low: null, high: null };
  const control = { runs: 0, completed: 0, failed: 0, goalHits: 0, costUsd: 0, p50Ms: null, p90Ms: null,
    completionRate: empty, failureRate: empty, goalRate: empty };
  const results = {
    control, candidate: { runs: 5, completed: 5, failed: 0, goalHits: 0, costUsd: .54, p50Ms: 10, p90Ms: 15,
      completionRate: { rate: 1, low: .56, high: 1 }, failureRate: { rate: 0, low: 0, high: .44 }, goalRate: { rate: 0, low: 0, high: .44 } },
    significance: "Not significant yet",
  } satisfies Wire.ExperimentResults;
  reply(results);
  expect(await getExperimentResults("exp_1")).toEqual(results);
  last("experiments/exp_1/results");
});

const me = {
  tenantId: "example", tenant: "example", name: "Maya", tier: "trial", balanceUsd: 1,
  starterCreditUsd: 0, starterCreditModel: "starter", defaultModel: "default", accountDefaultModel: null,
  busyAgents: { active: 4, limit: 10, queued: 2 }, anthropicOrganizationId: "org", anthropicWorkspaceId: "workspace",
  signIn: "google", accountId: "account", team: { id: "example", name: "Support", role: "admin" }, teamCount: 1,
} satisfies Wire.Me;

it("keeps the team, sign-in and model data alongside busy sessions", async () => {
  reply(me);
  const { busyAgents, ...account } = me;
  expect(await getMe()).toEqual({ ...account, busySessions: busyAgents });
  last("me");
});

it.each([10, null])("combines occupancy with compact billing for concurrency limit %s", async limit => {
  reply({ ...me, busyAgents: { ...me.busyAgents, limit: limit ?? 0 } });
  reply({
    tier: "paid", rateLimitRpm: 120, busyAgents: { busy: 3, limit, queued: 1 }, balanceUsd: 1,
    monthlyCapUsd: 100, monthSpendUsd: 42, monthlyCapControl: { selfServe: true, minUsd: 1, maxUsd: 500 },
    starterCreditUsd: 0, starterCreditModel: "starter", defaultModel: "default",
  } satisfies Wire.Billing);
  const controller = new AbortController();
  expect(await getLimits(undefined, controller.signal)).toEqual({
    tier: "paid", rateLimitRpm: 120, concurrentSessions: { busy: 4, limit, queued: 2 },
  });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/console/v2/me", "/console/v2/billing?detail=false"]);
  expect(fetcher.mock.calls[0][1].signal).toBe(controller.signal);
  expect(fetcher.mock.calls[1][1].signal).toBe(controller.signal);
});

it("maps usage by agent to sessions including nested model and remainder totals", async () => {
  const totals = { responses: 3, input: 10, output: 2, cost: 0.05 };
  const model = { ...totals, model: "m", kind: "turn" };
  const days = [{ ...model, day: "2026-12-14" }];
  const { signal } = new AbortController();
  reply({ days });
  expect(await getUsage({ days: 7 }, signal)).toEqual({ days });
  expect(last("usage")).toMatchObject({ method: "GET", query: { days: "7" }, signal });
  reply({
    days, agents: [{ ...totals, agentId: "agt_1", agentKey: "test", deleted: false, models: [{ ...model, agentMs: 12 }] }],
    otherAgents: { ...totals, count: 5, agentMs: 6 }, unattributed: totals,
  });
  expect(await getUsage({ days: 90, by: "session" }, signal)).toEqual({
    days, sessions: [{ ...totals, sessionId: "agt_1", sessionKey: "test", sessionDeleted: false, models: [{ ...model, activeMs: 12 }] }],
    otherSessions: { ...totals, count: 5, activeMs: 6 }, unattributed: totals,
  });
  expect(last("usage")).toMatchObject({ method: "GET", query: { days: "90", by: "agent", limit: "1000" }, signal });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("reads the budget with minimum recent activity and sums models by UTC day", async () => {
  const autoTopUp = { enabled: true, thresholdUsd: 20, amountUsd: 50, card: null,
    locked: false, revision: 2, pending: null, capReached: false, offReason: null };
  const amounts = { monthSpendUsd: 42, balanceUsd: 28, starterCreditUsd: 5 };
  const counters = { runsCount: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, vmMs: 0, agentMs: 0 };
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
    agent_id: "agt_1", user_id: "visitor", definition_slug: "support", actor: "web", config_hash: "abc",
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
    limit: 50,
  });
});

it("fetches a single run with responses and maps session, steps and reconciled totals", async () => {
  const metrics = {
    inputTokens: 100, cachedInputTokens: 10, uncachedInputTokens: 90, cacheWriteTokens: 0,
    outputTokens: 15, reasoningTokens: 0, costUsd: .05,
  };
  const record = {
    id: "run/1", agentId: "agt_1", startedAt: since, endedAt: until, historyAfter: 0, status: "completed",
    idempotencyKey: null, text: "Done", output: null, batchedInto: null, filesChanged: [], error: null,
    inputs: [], toolCalls: [{ id: "step", name: "lookup", ok: true }], usage: { ...usage, vmMs: 0, agentMs: 100 },
    responses: [{ ...metrics, index: 0, kind: "response", provider: "a", model: "m", byok: false }],
    totals: { ...metrics, modelTokensCostUsd: .05, vmUsd: 0, agentTimeUsd: .0312, toolCostUsd: 0, costUsd: .0812, reconciles: true },
  } satisfies Wire.RunRecord;
  reply(record);
  const result = await getRun({ session: "ticket/1", run: "run/1" });
  expect(last("agents/ticket%2F1/runs/run%2F1")).toMatchObject({ method: "GET", query: { include: "responses" } });
  expect(result).toMatchObject({
    id: record.id, sessionId: "agt_1", historyAfter: 0, toolSteps: record.toolCalls, usage: { activeMs: 100 },
    responses: record.responses, totals: { activeTimeUsd: .0312, reconciles: true },
  });
  expect(result.totals).not.toHaveProperty("agentTimeUsd");
});

it("reads replay points and starts recorded trials on the same run", async () => {
  const query = { session: "ticket/1", run: "run+1%" };
  const signal = new AbortController().signal;
  const replayPoints = [{ turn: 2, atSeq: 15, after: "lookup" }];
  reply({ id: query.run, replayPoints });
  expect(await v2Api.listReplayPoints(query, signal)).toStrictEqual(replayPoints);
  expect(fetcher).toHaveBeenLastCalledWith("/console/v2/agents/ticket%2F1/runs/run%2B1%25?include=replayPoints",
    expect.objectContaining({ method: "GET", signal, body: undefined }));
  reply({ id: query.run });
  expect(await v2Api.listReplayPoints(query)).toStrictEqual([]);

  const overrides = { model: "example", builtins: [] };
  reply({ id: "evr_1" }, 202);
  expect(await v2Api.startReplay(query, { turn: 2, overrides, trials: 3, maxSpendUsd: 1.25 })).toStrictEqual({ id: "evr_1" });
  const start = last("agents/ticket%2F1/runs/run%2B1%25/replay");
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
  expect(last("agents/a%2Fb/history")).toMatchObject({ method: "GET", query: { after: "0", limit: "200" } });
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
  expect(last("agents/s/history").query).toEqual({ before: "latest" });
});

function sqlReply<Row>(rows: Wire.Sql<Row>["rows"], cut = false) {
  reply({
    countName: "rows", count: rows.length, limit: 1000, truncated: cut, cut, rows, columns: [],
    scope: { tenantId: "tenant", tables: ["runs"], limit: 1000, sql: "", oauthTotalsOnly: false },
    coverage: { ...coverage, source: "iceberg" },
  } satisfies Wire.Sql<Row>);
}

const runColumns = "run_id, agent_id, definition_slug, user_id, actor, status, ts, duration_ms, cost_usd, model, config_hash, error_code, error_summary";
const failedCalls = "SELECT run_id, tool_name, error_category, started_at FROM calls WHERE call_kind = 'tool' AND ok = FALSE AND run_id IN ";
const timeSql = "ts >= '2026-12-08T00:00:00.000Z' AND ts < '2026-12-15T00:00:00.000Z'";
const recorded = {
  run_id: "r'1", agent_id: "a", definition_slug: "support", user_id: "p", actor: "web", status: "failed",
  ts: timed.since, duration_ms: 200, cost_usd: .03, model: "m", config_hash: "hash", error_code: "timeout", error_summary: "Timed out",
} satisfies Wire.RecordedRunRow;

it("scopes issue events and calls to the window and cross-filters status and agent counts", async () => {
  sqlReply([recorded]);
  sqlReply([
    { status: "completed", definition_slug: "support", runs: 11 },
    { status: "failed", definition_slug: "support", runs: 3 },
    { status: "cancelled", definition_slug: "support", runs: 1 },
    { status: "failed", definition_slug: "other", runs: 7 },
    { status: "completed", definition_slug: "other", runs: 9 },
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
    " AND agent_id = 'a' AND user_id = 'p'";
  for (const [path, init] of fetcher.mock.calls) {
    expect(path).toBe("/console/v2/analytics/sql");
    expect(init.method).toBe("POST");
    expect(init.signal).toBe(controller.signal);
  }
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { sql: "SELECT " + runColumns + common + " AND definition_slug = 'support' AND status IN ('failed', 'cancelled')" +
      " ORDER BY ts DESC, run_id DESC LIMIT 2 OFFSET 1", limit: 2 },
    { sql: "SELECT status, definition_slug, COUNT(*) AS runs" + common + " GROUP BY 1, 2", limit: 1000 },
    { sql: failedCalls + "('r''1') AND " + timeSql + " ORDER BY started_at", limit: 1000 },
  ]);
  expect(result).toMatchObject({
    runs: [{ id: "r'1", sessionId: "a", agent: "support", personId: "p", actor: "web", status: "failed",
      startedAt: since - 200, endedAt: since, durationMs: 200, costUsd: .03, model: "m", configHash: "hash",
      errorCode: "timeout", errorSummary: "Timed out", failedTools: ["create_refund"], errorCategory: "timeout" }],
    total: 4, byStatus: { completed: 11, failed: 3, cancelled: 1 }, byAgent: { support: 4, other: 7 },
    truncated: true, coverage: { source: "iceberg", pipelineConfigured: { steps: false } },
  });
});

it("locates runs without imposing a time window and preserves missing values", async () => {
  sqlReply([{ ...recorded, duration_ms: null, user_id: null, error_code: "", error_summary: "" }]);
  sqlReply([{ status: "failed", definition_slug: "support", runs: 1 }]);
  sqlReply([]);
  const result = await findRuns({ ids: ["r'1"], limit: 1 });
  expect(result.handedOff).toBeUndefined();
  expect(result.runs[0].handedOff).toBeUndefined();
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)).sql)).toEqual([
    "SELECT " + runColumns + " FROM runs WHERE run_id IN ('r''1') ORDER BY ts DESC, run_id DESC LIMIT 1 OFFSET 0",
    "SELECT status, definition_slug, COUNT(*) AS runs FROM runs WHERE run_id IN ('r''1') GROUP BY 1, 2",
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
  sqlReply([{ status: "failed", definition_slug: "support", runs: 1 }, { status: "completed", definition_slug: "support", runs: 1 }]);
  sqlReply([
    { run_id: "r2", tool_name: "lookup", error_category: "" },
    { run_id: "r'1", tool_name: "refund", error_category: "timeout" },
    { run_id: "r'1", tool_name: "alert", error_category: "tool_denied" },
    { run_id: "r2", tool_name: "refund", error_category: "timeout" },
    { run_id: "r'1", tool_name: "refund", error_category: "tool_execution" },
  ].map((call, i) => ({ ...call, started_at: new Date(since + i).toISOString() })));
  const { runs } = await findRuns({ limit: 2 });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(last("analytics/sql").body)).sql).toBe(failedCalls + "('r''1', 'r2') ORDER BY started_at");
  expect(runs).toMatchObject([
    { id: "r'1", failedTools: ["refund", "alert"], errorCategory: "timeout" },
    { id: "r2", status: "completed", failedTools: ["lookup", "refund"], errorCategory: null },
  ]);
});

it("skips the failed calls query on an empty page even when the total is positive", async () => {
  sqlReply([]);
  sqlReply([{ status: "failed", definition_slug: "support", runs: 1 }]);
  expect(await findRuns({ limit: 1, offset: 1 })).toMatchObject({ runs: [], total: 1 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("keeps one page-scoped calls query when the run IDs would exceed the SQL length limit", async () => {
  const page = Array.from({ length: 350 }, (_, i) => ({ ...recorded, run_id: "run_" + i.toString(16).padStart(16, "0") }));
  sqlReply(page);
  sqlReply([{ status: "failed", definition_slug: "support", runs: 400 }]);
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
  sqlReply([{ status: "failed", definition_slug: "support", runs: 1 }]);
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
  expect(JSON.parse(String(last("analytics/sql").body))).toEqual({ sql: statement + " AND " + timeSql + " ORDER BY ts", limit: 1000 });
  const unavailable = { error: { code: "analytics_backend_unavailable", message: "Unavailable" } };
  reply(unavailable, 503);
  expect(isAnalyticsUnavailable(await listRunErrors({ runId: "r'1" }).catch(e => e))).toBe(true);
  expect(JSON.parse(String(last("analytics/sql").body)).sql).toBe(statement + " ORDER BY ts");
  sqlReply([]);
  reply(unavailable, 503);
  expect(isAnalyticsUnavailable(await findRuns({ limit: 1 }).catch(e => e))).toBe(true);
});

it("lists models by text, keeping only the product fields", async () => {
  reply([
    { id: "anthropic/claude-sonnet-4-5", provider: "anthropic", aliases: ["sonnet"], available: true },
    { id: "openai/gpt-5-mini", provider: "openai", aliases: [], available: true },
  ] satisfies Wire.Model[]);
  expect(await listModels({ q: " son " })).toEqual([
    { id: "anthropic/claude-sonnet-4-5", provider: "anthropic", aliases: ["sonnet"] },
    { id: "openai/gpt-5-mini", provider: "openai" },
  ]);
  expect(last("models").query).toEqual({ q: "son" });
  reply([]);
  await listModels();
  expect(last("models").query).toEqual({});
});

const {
  getSessionHistory, listSessionRuns, listPendingInputs, answerInput, cancelRun, sendMessage,
  followSession, listSessionEvents, listSessionSchedules,
} = v2Api;
const sessionKey = "case/50%2F";
const sessionPath = "agents/case%2F50%252F";
const paused = {
  id: "r", agentId: session.id, actor: "channel:email:me@example.org", startedAt: since, status: "input_required",
  idempotencyKey: null, text: "", output: null, batchedInto: null, filesChanged: [], error: null,
  usage: { ...usage, vmMs: 0, agentMs: 50 }, toolCalls: [{ id: "c", name: "read", ok: true }],
  inputs: [
    { id: "old", runId: "r", toolCallId: "a", kind: "approval", prompt: {}, status: "answered", expiresAt: until },
    { id: "q", runId: "r", toolCallId: "b", kind: "question", prompt: { question: "When?" }, status: "pending", expiresAt: until },
  ],
} satisfies Wire.RunRecord;
const mappedRun = {
  id: "r", sessionId: session.id, usage: { activeMs: 50 }, toolSteps: paused.toolCalls, inputs: [{ stepId: "a" }, { stepId: "b" }],
};

it("maps history in sequence order and uses the supplied older cursor even with gaps", async () => {
  const signal = new AbortController().signal;
  const base = { runId: "r", createdAt: since };
  reply({ nextBefore: 12, messages: [
    { ...base, seq: 20, role: "tool", content: { toolCallId: "a", text: "No", toolName: "read", isError: true } },
    { ...base, seq: 12, role: "user", content: { text: "Check", files: [{ path: "/file", size: 2 }], meta: { actor: "ignored" } } },
    { ...base, seq: 14, role: "assistant", content: { toolCalls: [
      { id: "a", name: "read", args: { path: "/file" }, argumentsJson: "{}" },
      { id: "b", name: "ask_human", argumentsJson: '{"question":"When?"}' },
      { id: "c", name: "other", argumentsJson: "{" }, { id: "d", name: "more", argumentsJson: "[]" },
    ] } },
    { ...base, seq: 21, role: "tool", content: { toolCallId: "c" } },
  ] });
  expect(await getSessionHistory({ id: sessionKey }, signal)).toStrictEqual({ earlier: 12, messages: [
    { seq: 12, runId: "r", role: "user", at: since, text: "Check", files: [{ path: "/file" }] },
    { seq: 14, runId: "r", role: "assistant", at: since, toolCalls: [
      { id: "a", name: "read", args: { path: "/file" } }, { id: "b", name: "ask_human", args: { question: "When?" } },
      { id: "c", name: "other" }, { id: "d", name: "more" },
    ] },
    { seq: 20, runId: "r", role: "tool", at: since, text: "No", toolResult: { callId: "a", text: "No", tool: "read", ok: false } },
    { seq: 21, runId: "r", role: "tool", at: since, toolResult: { callId: "c", ok: true } },
  ] });
  expect(last(sessionPath + "/history")).toMatchObject({ method: "GET", signal, query: { before: "latest", limit: "100" } });
  reply({ nextBefore: null, messages: [{ seq: 5, runId: null, role: "system", createdAt: since, content: { meta: { text: "ignored" } } }] });
  expect(await getSessionHistory({ id: sessionKey, before: 12, limit: 1 })).toStrictEqual({
    earlier: null, messages: [{ seq: 5, runId: null, role: "system", at: since }],
  });
  expect(last(sessionPath + "/history").query).toEqual({ before: "12", limit: "1" });
});

it("returns the history summary and omits a null compaction", async () => {
  const compaction = { id: "cmp_9", upToSeq: 8, summary: "Checked the order." };
  const history = { messages: [], nextAfter: 9, nextBefore: null };
  reply({ ...history, compaction } satisfies Wire.History);
  expect(await getSessionHistory({ id: sessionKey })).toStrictEqual({ messages: [], earlier: null, compaction });
  reply({ ...history, compaction: null } satisfies Wire.History);
  expect(await getSessionHistory({ id: sessionKey })).toStrictEqual({ messages: [], earlier: null });
});

it("returns newest session runs and only pending inputs, ordered by oldest paused run", async () => {
  const signal = new AbortController().signal;
  const other = {
    ...paused, actor: undefined, id: "r2", startedAt: until,
    inputs: [{ ...paused.inputs[1], id: "p", runId: "r2", kind: "approval", prompt: { tool: "read" } }],
  } satisfies Wire.RunRecord;
  reply({ cursor: 11, runs: [paused, other] });
  const runs = await listSessionRuns(sessionKey, signal);
  expect(runs).toMatchObject([{ id: "r2" }, mappedRun]);
  expect(runs[0]).not.toHaveProperty("actor");
  expect(runs[0]).not.toHaveProperty("totals");
  expect(runs[0].usage).not.toHaveProperty("browserSteps");
  expect(last(sessionPath + "/runs")).toMatchObject({ method: "GET", signal, query: {} });
  reply({ runs: [other, paused], workflowWaits: [{ id: "wait" }] });
  expect(await listPendingInputs(sessionKey, signal)).toStrictEqual([
    { id: "q", runId: "r", kind: "question", prompt: { question: "When?" }, actor: paused.actor, runStartedAt: since, expiresAt: until },
    { id: "p", runId: "r2", kind: "approval", prompt: { tool: "read" }, runStartedAt: until, expiresAt: until },
  ]);
  expect(last(sessionPath + "/inputs")).toMatchObject({ method: "GET", signal, query: {} });
});

it("answers as the paused actor, keeps only declines' messages and supports unload", async () => {
  reply(paused);
  expect(await answerInput(sessionKey, "q/a%", {
    approved: true, answer: "Now", message: "omit", actor: paused.actor,
  }, { keepalive: true })).toMatchObject(mappedRun);
  const posted = last(sessionPath + "/inputs/q%2Fa%25");
  expect(posted).toMatchObject({
    method: "POST", credentials: "same-origin", keepalive: true,
    headers: { "Content-Type": "application/json", "X-Agent-Runtime-Console": "1" },
  });
  expect(JSON.parse(String(posted.body))).toEqual({ approved: true, answer: "Now", actor: paused.actor, wait: false });
  reply(paused);
  await answerInput(sessionKey, "q", { approved: false, message: "Later" });
  const decline = last(sessionPath + "/inputs/q");
  expect(decline.keepalive).toBeFalsy();
  expect(JSON.parse(String(decline.body))).toEqual({ approved: false, message: "Later", wait: false });
});

it.each(["queue", "steer"] as const)("sends whileRunning=%s with attachments when requested", async whileRunning => {
  const files = [{ path: "uploads/1-a.csv", commit: "c1", contentType: "text/csv" }];
  reply(paused);
  await sendMessage(sessionKey, "Update", files, { whileRunning });
  expect(JSON.parse(String(last(sessionPath + "/runs").body))).toStrictEqual({ prompt: "Update", wait: false, files, whileRunning });
});

it("starts an asynchronous run and cancels an encoded run with a bodyless POST", async () => {
  reply({ ...paused, status: "queued" }, 202);
  expect(await sendMessage(sessionKey, "Hi")).toMatchObject({ ...mappedRun, status: "queued" });
  const start = last(sessionPath + "/runs");
  expect(start).toMatchObject({ method: "POST", headers: { "X-Agent-Runtime-Console": "1" } });
  expect(JSON.parse(String(start.body))).toEqual({ prompt: "Hi", wait: false });
  reply({ ...paused, status: "cancelled" });
  expect(await cancelRun(sessionKey, "r/1%")).toMatchObject({ ...mappedRun, status: "cancelled" });
  expect(last(sessionPath + "/runs/r%2F1%25/cancel")).toMatchObject({
    method: "POST", body: undefined, headers: { "X-Agent-Runtime-Console": "1" },
  });
});

const event = { seq: 12, runId: "r/a%", type: "input_required", createdAt: until, data: { text: "Hi!" } };
const mappedEvent = { seq: 12, runId: event.runId, type: event.type, at: until, data: event.data };
it("reads a single run's events as JSON", async () => {
  const signal = new AbortController().signal;
  reply({ events: [event], nextAfter: event.seq } satisfies Wire.AgentEvents);
  expect(await listSessionEvents({ id: sessionKey, runId: event.runId }, signal)).toStrictEqual([mappedEvent]);
  expect(last(sessionPath + "/events")).toMatchObject({ method: "GET", signal, query: { after: "0", runId: event.runId } });
});

it("finds a pause after a full page of live deltas", async () => {
  const deltas = Array.from({ length: 500 }, (_, i) => ({ ...event, type: "text_delta", seq: 10 + i }));
  reply({ events: deltas, nextAfter: 509 });
  reply({ events: [{ ...event, seq: 510 }], nextAfter: 510 });
  const events = await listSessionEvents({ id: sessionKey, runId: event.runId });
  expect(last(sessionPath + "/events").query).toEqual({ after: "509", runId: event.runId });
  expect(events).toHaveLength(501);
  expect(events.at(-1)).toEqual({ ...mappedEvent, seq: 510 });
});

it("follows from the latest cursor, skipping heartbeats and parsing split SSE frames", async () => {
  const signal = new AbortController().signal;
  const onEvent = vi.fn();
  reply({ nextAfter: 11, events: [] });
  const bytes = new TextEncoder().encode(
    ': connected\r\n\r\ndata: invalid\n\nid: 12\r\nevent: input_required\r\ndata: ' +
    JSON.stringify(event).replace(',"data"', ',\r\ndata: "data"') + '\r\n\r\n: heartbeat\n\n' +
    'data: ' + JSON.stringify({ ...event, seq: 13, runId: null, data: { text: "😊" } }) + '\n\n',
  );
  fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  })));
  await followSession(sessionKey, onEvent, signal);
  expect(fetcher.mock.calls[0]).toEqual(["/console/v2/" + sessionPath + "/events?after=latest", expect.objectContaining({ method: "GET", signal })]);
  expect(last(sessionPath + "/events")).toMatchObject({
    method: "GET", signal, headers: { Accept: "text/event-stream" }, credentials: "same-origin", query: { after: "11", follow: "1" },
  });
  expect(onEvent.mock.calls).toStrictEqual([[mappedEvent], [{ ...mappedEvent, seq: 13, runId: null, data: { text: "😊" } }]]);
});

it("rejects stream HTTP errors and cancels an open reader on abort", async () => {
  const controller = new AbortController();
  reply({ nextAfter: 0, events: [] });
  reply({ error: { code: "denied", message: "Denied" } }, 403);
  await expect(followSession(sessionKey, vi.fn(), controller.signal)).rejects.toMatchObject({ status: 403, code: "denied" });
  const cancel = vi.fn();
  reply({ nextAfter: 0, events: [] });
  fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n")); }, cancel,
  })));
  await followSession(sessionKey, () => controller.abort(), controller.signal);
  expect(cancel).toHaveBeenCalledOnce();
});

it("maps schedules, preserving nullable timing and missing time zones", async () => {
  const signal = new AbortController().signal;
  const base = { prompt: "Check", nextDueAt: until, enabled: true };
  reply({ schedules: [
    { ...base, id: "a", cronExpr: "0 1 * * *", intervalSeconds: null, timeZone: "America/Chicago" },
    { ...base, id: "b", cronExpr: null, intervalSeconds: 60, workflow: {} },
  ] });
  expect(await listSessionSchedules(sessionKey, signal)).toStrictEqual([
    { ...base, id: "a", cron: "0 1 * * *", intervalSeconds: null, timeZone: "America/Chicago" },
    { ...base, id: "b", cron: null, intervalSeconds: 60 },
  ]);
  expect(last(sessionPath + "/schedules")).toMatchObject({ method: "GET", signal, query: {} });
});
