import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activitySql, assembleActivity, getActivity, listAgentVersions, midnightSplits, shortHash, versionWindow,
} from "@/lib/client/agents";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { SqlResult, SummaryEntry } from "@/lib/client/types";
import {
  agentPath, changeKey, compareRates, compareValues, configChanges, describeChange, errorWords,
  openConfigChange, parseChangeKey, useConfigChanges,
} from "@/lib/config-changes";
import { openDrawer } from "@/lib/drawers";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  const { api, columns } = selectApi(true);
  return { columns, api: { ...api, sql: vi.fn() } };
});
vi.mock("@/lib/drawers", () => ({ openDrawer: vi.fn() }));

// As in agent-cron.test.ts, keep Worker-only types out of the console typecheck.
const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
const { guardAndRewriteSql } = await import(guardPath);
const guard = (query: string) => guardAndRewriteSql(query, { tenantId: "tenant", schemaVersion: "v3", oauth: true, defaultLimit: 1000 });
const sql = vi.mocked(api.sql);

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
});

function page(rows: object[], dataStartAt: string | null = null): SqlResult<unknown> {
  return {
    rows, count: rows.length, countName: "rows", limit: 1000, columns: [], truncated: false, cut: false,
    scope: { tenantId: "tenant", tables: ["runs"], sql: "", limit: 1000, oauthTotalsOnly: false },
    coverage: {
      source: "iceberg", dataStartAt, freshnessLagMs: null, queueDepth: null, deliveryFailures: null, deliveryDrops: null,
      truncated: false, sampled: false, pipelineConfigured: null,
      costs: {
        pendingCount: null, unresolvedCount: null, estimatedCount: null, unpricedCount: null,
        estimatedNote: "", openrouterPricingUrl: "",
      },
    },
  };
}

it("uses the shortest distinguishing prefix and ignores the hash itself", () => {
  expect(shortHash("abcdef01", ["abcdef01", "abc0f001"])).toBe("abcd");
  expect(shortHash("abcdef01", ["abcd0011", "abcdee11"])).toBe("abcdef");
  expect(shortHash("abcdef01", ["abcdef00"])).toBe("abcdef01");
  expect(shortHash("abc", [])).toBe("abc");
});

it("bounds versions by local midnights across month boundaries and both DST changes", () => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  const spring = Date.parse("2026-03-10T07:00:00Z");
  expect(versionWindow({ firstAt: Date.UTC(2026, 1, 1), lastAt: spring })).toEqual({
    since: Date.parse("2026-03-04T08:00:00Z"), until: spring + 1, days: 7,
  });
  const fall = Date.parse("2026-11-02T09:00:00Z");
  expect(versionWindow({ firstAt: Date.parse("2026-10-31T23:00:00Z"), lastAt: fall })).toEqual({
    since: Date.parse("2026-10-31T07:00:00Z"), until: fall + 1, days: 3,
  });
  expect(versionWindow({ firstAt: fall, lastAt: fall }).days).toBe(1);
});

const first = "2026-12-11T23:59:59Z";
const second = "2026-12-12 01:02:03.456";
const last = "2026-12-13T02:03:04";
const versions = [
  { agent: "support", config_hash: "aaaa", first_at: first, last_at: last, runs: "3" },
  { agent: "support", config_hash: "bbbb", first_at: second, last_at: second, runs: 1 },
];

it("reads all versions once in slug and newest-first order, treating zone-less timestamps as UTC", async () => {
  vi.stubEnv("TZ", "Asia/Kolkata");
  sql.mockResolvedValueOnce(page([...versions, { ...versions[0], agent: "agent" }], "2026-12-01 00:00:00"));
  const result = await listAgentVersions({});
  const base = { agent: "support", hash: "aaaa", firstAt: Date.parse(first), lastAt: Date.UTC(2026, 11, 13, 2, 3, 4), runs: 3 };
  const at = Date.UTC(2026, 11, 12, 1, 2, 3, 456);
  expect(result).toEqual({
    versions: [{ ...base, agent: "agent" }, { agent: "support", hash: "bbbb", firstAt: at, lastAt: at, runs: 1 }, base],
    recordedSince: Date.UTC(2026, 11, 1), complete: true,
  });
  expect(sql).toHaveBeenCalledTimes(1);
  const [query, limit] = sql.mock.calls[0];
  expect(limit).toBe(1000);
  expect(query).toContain("WHERE agent <> '' AND config_hash <> ''");
  expect(query).not.toContain("agent =");
  expect(guard(query)).toMatchObject({ referencedTables: ["runs"], hasAggregate: true });
});

it.each(["truncated", "cut", "coverage"] as const)("reports incomplete versions for %s", async flag => {
  const result = page(versions);
  if (flag === "coverage") result.coverage.truncated = true;
  else result[flag] = true;
  sql.mockResolvedValueOnce(result);
  expect(await listAgentVersions({ agent: flag })).toMatchObject({ recordedSince: null, complete: false });
  expect(sql).toHaveBeenCalledTimes(1);
});

it("shares one in-flight read between charts, even when the first unmounts", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  const pending = Promise.withResolvers<SqlResult<unknown>>();
  sql.mockReturnValueOnce(pending.promise);
  const bounds = { since: Date.UTC(2026, 11, 11), until: Date.UTC(2026, 11, 14), agent: "support" };
  const firstChart = renderHook(() => useConfigChanges(bounds));
  const secondChart = renderHook(() => useConfigChanges({ ...bounds, until: bounds.until - 1 }));
  expect(secondChart.result.current).toMatchObject({ loading: true, data: undefined });
  firstChart.unmount();
  expect(sql).toHaveBeenCalledTimes(1);
  const [query, , signal] = sql.mock.calls[0];
  expect(query).toContain("AND agent = 'support'");
  expect(signal?.aborted).not.toBe(true);
  await act(async () => pending.resolve(page(versions)));
  expect(secondChart.result.current.data).toEqual([{
    at: Date.UTC(2026, 11, 12, 1, 2, 3, 456), day: "2026-12-11", agent: "support", fromHash: "aaaa", toHash: "bbbb",
  }]);
});

it("keeps successful reads for 60 seconds per agent", async () => {
  vi.useFakeTimers();
  sql.mockResolvedValue(page([]));
  await listAgentVersions({ agent: "one" });
  await listAgentVersions({ agent: "two" });
  vi.advanceTimersByTime(59_999);
  await listAgentVersions({ agent: "one" });
  expect(sql).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  await listAgentVersions({ agent: "one" });
  expect(sql).toHaveBeenCalledTimes(3);
});

it("keeps the unavailable error with empty markers and retries rejected reads", async () => {
  const error = new ApiError(503, "unavailable", "analytics_backend_unavailable");
  sql.mockRejectedValueOnce(error).mockResolvedValueOnce(page([]));
  const agent = "offline";
  const { result } = renderHook(() => useConfigChanges({ agent, since: 0, until: 1 }));
  await waitFor(() => expect(result.current).toEqual({ data: [], loading: false, error }));
  expect((await listAgentVersions({ agent })).complete).toBe(true);
  expect(sql).toHaveBeenCalledTimes(2);
});

it.each([
  { zone: "UTC", splits: [] },
  { zone: "America/Los_Angeles", splits: ["07:00", "08:00"] },
  { zone: "Asia/Kolkata", splits: ["18:30"] },
])("splits at every distinct local midnight in $zone and passes the SQL guard", ({ zone, splits }) => {
  vi.stubEnv("TZ", zone);
  const since = +new Date(2026, 0, 1), until = +new Date(2027, 0, 1);
  expect(midnightSplits(since, until)).toEqual(splits);
  const query = activitySql({ since, until, agent: "test.agent-1", session: "a'b" }, splits, 1000);
  expect(query).toContain("agent = 'test.agent-1' AND session_id = 'a''b'");
  expect(query).toContain(`ts >= '${new Date(since).toISOString()}' AND ts < '${new Date(until).toISOString()}'`);
  expect(query).toContain("SUBSTR(CAST(ts AS VARCHAR), 1, 10) AS utc_day");
  expect(query).toContain("SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed");
  if (!splits.length) expect(query).toContain("0 AS part");
  splits.forEach((time, i) => expect(query).toContain(`WHEN SUBSTR(CAST(ts AS VARCHAR), 12, 5) < '${time}' THEN ${i}`));
  expect(guard(query)).toMatchObject({ limit: 1000, referencedTables: ["runs"], hasAggregate: true });
});

it("sums UTC parts into local dates on both sides of spring-forward and fills missing days", () => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  const since = +new Date(2026, 2, 7, 15), until = +new Date(2026, 2, 11);
  const result = assembleActivity([
    { utc_day: "2026-03-08", part: 0, runs: 3, failed: 1 },
    { utc_day: "2026-03-08", part: 1, runs: 2, failed: 0 }, // 07:00 UTC is still March 7
    { utc_day: "2026-03-08", part: 2, runs: "1", failed: "1" },
    { utc_day: "2026-03-09", part: 0, runs: 4, failed: 0 },
    { utc_day: "2026-03-09", part: 1, runs: 6, failed: 2 }, // now 07:00 UTC is midnight
  ], midnightSplits(since, until), since, until);
  expect(result).toEqual({
    runs: 16, failed: 4, complete: true,
    days: [
      { date: "2026-03-07", runs: 5, failed: 1 }, { date: "2026-03-08", runs: 5, failed: 1 },
      { date: "2026-03-09", runs: 6, failed: 2 }, { date: "2026-03-10", runs: 0, failed: 0 },
    ],
  });
});

it("walks full activity pages by 1000, keeping both pages and their coverage", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  const bounds = { since: +new Date(2026, 0, 1), until: +new Date(2027, 0, 1) };
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    utc_day: new Date(Date.UTC(2026, 0, 2 + Math.floor(i / 3))).toISOString().slice(0, 10),
    part: i % 3, runs: 1, failed: 0,
  }));
  const full = page(rows, "2026-01-02T00:00:00");
  full.cut = full.truncated = full.coverage.truncated = true;
  sql.mockResolvedValueOnce(full).mockResolvedValueOnce(page([{ utc_day: "2026-12-31", part: 2, runs: 4, failed: 2 }]));
  const signal = new AbortController().signal;
  const result = await getActivity(bounds, signal);
  expect(sql).toHaveBeenCalledTimes(2);
  expect(sql).toHaveBeenNthCalledWith(1, expect.stringContaining("LIMIT 1000 OFFSET 0"), 1000, signal);
  expect(sql).toHaveBeenNthCalledWith(2, expect.stringContaining("LIMIT 1000 OFFSET 1000"), 1000, signal);
  expect(result).toMatchObject({ recordedSince: Date.UTC(2026, 0, 2), runs: 1004, failed: 2, complete: true });
  expect(result.days).toHaveLength(365);
  expect(result.days.at(-1)).toEqual({ date: "2026-12-31", runs: 4, failed: 2 });
});

it("reports partial activity on a short cut page or an unreadable bucket", async () => {
  const bounds = { since: Date.UTC(2026, 0, 1), until: Date.UTC(2026, 0, 2) };
  sql.mockResolvedValueOnce({ ...page([]), cut: true });
  expect(await getActivity(bounds)).toMatchObject({ recordedSince: null, complete: false });
  sql.mockResolvedValueOnce(page([{ utc_day: "invalid", part: 0, runs: 3, failed: 0 }]));
  expect((await getActivity(bounds)).complete).toBe(false);
});

it("orders changes across agents and keeps predecessors outside the half-open window", () => {
  vi.stubEnv("TZ", "UTC");
  const version = (agent: string, hash: string, at: number) => ({ agent, hash, firstAt: at, lastAt: at, runs: 1 });
  const input = [
    version("b", "03", 50), version("a", "ff", 40), version("a", "aa", 10),
    version("b", "01", 5), version("b", "02", 20), version("c", "00", 30),
  ];
  const changes = [
    { agent: "b", at: 20, day: "1970-01-01", fromHash: "01", toHash: "02" },
    { agent: "a", at: 40, day: "1970-01-01", fromHash: "aa", toHash: "ff" },
  ];
  expect(configChanges(input, { since: 20, until: 50 })).toEqual(changes);
  expect(configChanges(input, { since: 0, until: 50, agent: "a" })).toEqual([changes[1]]);
  expect(input[0].hash).toBe("03");
});

it("distinguishes noise from a change in either direction at 95% confidence", () => {
  const baseline = { runs: 1000, failed: 100 };
  const higher = { runs: 1000, failed: 128 };
  // One more failure takes the two-proportion z score from 1.90 to 1.97.
  expect(compareRates(baseline, { runs: 1000, failed: 127 })).toBe("same");
  expect(compareRates(baseline, higher)).toBe("up");
  expect(compareRates(higher, baseline)).toBe("down");
  expect(compareRates({ runs: 40, failed: 0 }, { runs: 80, failed: 0 })).toBe("same");
});

it("requires at least 30 runs on each side before comparing rates", () => {
  const few = { runs: 29, failed: 0 };
  const many = { runs: 30, failed: 15 };
  expect(compareRates(few, many)).toBeUndefined();
  expect(compareRates(many, few)).toBeUndefined();
  expect(compareRates({ runs: 30, failed: 0 }, many)).toBe("up");
});

it("reports a typical value moving by at least a tenth and skips missing or zero baselines", () => {
  expect(compareValues(100, 109)).toBe("same");
  expect(compareValues(100, 91)).toBe("same");
  expect(compareValues(100, 110)).toBe("up");
  expect(compareValues(100, 90)).toBe("down");
  expect(compareValues(0, 10)).toBeUndefined();
  expect(compareValues(null, 10)).toBeUndefined();
  expect(compareValues(10, undefined)).toBeUndefined();
});

it.each([
  ["tool_timeout", "Tool timed out", "tool timeouts"],
  ["tool_error", "Tool error", "tool errors"],
  ["model_error", "Model error", "model errors"],
  ["", "No error code", "failures without a code"],
  ["rate_limit-exceeded", "Rate limit exceeded", "rate limit exceeded"],
])("errorWords gives a row label and sentence wording for %j", (code, label, plural) => {
  expect(errorWords(code)).toEqual({ label, plural });
});

it("agentPath encodes the slug once and marks only slugs starting with agt_ as definitions", () => {
  expect(agentPath("support-agent")).toBe("agents/support-agent");
  expect(agentPath("my agt_1/50%")).toBe("agents/my%20agt_1%2F50%25");
  expect(agentPath("agt_support/a?b")).toBe("agents/agt_support%2Fa%3Fb?definition=1");
});

describe("describeChange", () => {
  function side(runs: number, failed: number, p50 = 4000, spend = 1) {
    const totals: SummaryEntry = {
      key: "all", runs, failed, completed: runs - failed, failureRate: runs ? failed / runs : 0, cancelled: 0, active: 0,
      costUsd: runs * spend, durationMs: { p50, p90: null }, firstTokenMs: { p50: null, p90: null },
      distinctPeople: 1, distinctActors: 1, goalHits: 0, toolSteps: 0, toolErrors: 0,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    };
    return { totals, errors: [] };
  }
  const before = side(7000, 133);
  const after = side(5000, 170, 4300, 0.94);
  const rise = { code: "tool_timeout", tool: "create_refund", before: 16 / 7, after: 25 };

  it("names a matching driver and compares spend per run even when volumes differ", () => {
    expect(describeChange({ before, after, driver: rise })).toEqual({
      moved: "up", rate: "the failure rate went up from 1.9% to 3.4%",
      driver: "Most of the rise is tool timeouts in create_refund (2.3 → 25 a day).",
      steady: "reply time and spend a run are about the same",
    });
  });

  it("describes a drop without a named tool and omits drivers moving against the rate", () => {
    const drop = { code: "model_error", before: 12, after: 1 };
    expect(describeChange({ before: after, after: before, driver: drop })).toMatchObject({
      moved: "down", rate: "the failure rate went down from 3.4% to 1.9%",
      driver: "Most of the drop is model errors (12 → 1 a day).",
    });
    expect(describeChange({ before, after, driver: drop })?.driver).toBeUndefined();
    expect(describeChange({ before: after, after: before, driver: rise })?.driver).toBeUndefined();
  });

  it("leaves out the driver for noise and mentions only measures that held steady", () => {
    expect(describeChange({ before: side(1000, 26), after: side(1000, 25, 4400), driver: rise })).toEqual({
      moved: "same", rate: "no clear change in the failure rate (2.6% → 2.5%)",
      driver: undefined, steady: "spend a run is about the same",
    });
    expect(describeChange({ before, after: side(5000, 170, 4100, 2) })?.steady).toBe("reply time is about the same");
  });

  it("reports both sample sizes for too few runs and skips a missing or empty comparison", () => {
    expect(describeChange({ before, after: side(29, 6, 3000, 2), driver: rise })).toEqual({
      moved: undefined, rate: "too few runs to compare yet (7,000 before, 29 after)",
      driver: undefined, steady: undefined,
    });
    expect(describeChange({ after })).toBeUndefined();
    expect(describeChange({ before, after: side(0, 0) })).toBeUndefined();
  });
});

it("round-trips change drawer keys and rejects missing or invalid parts", () => {
  const target = { agent: "Help_v2.us-east", toHash: "a03ef" };
  const key = changeKey(target);
  expect(key).toBe("Help_v2.us-east:a03ef");
  expect(parseChangeKey(key)).toEqual({ agent: target.agent, hash: target.toHash });
  for (const invalid of ["agent", ":abcd", "agent:", "agent:xyz", "bad/slug:0123"]) {
    expect(parseChangeKey(invalid)).toBeUndefined();
  }
  openConfigChange(target);
  expect(openDrawer).toHaveBeenCalledWith("change", key);
});
