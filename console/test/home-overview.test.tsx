import { createRequire } from "node:module";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/main";
import { refreshAgentIndex } from "@/lib/agent-index";
import { timeFilter } from "@/lib/client/analytics";
import { rangeWindow } from "@/lib/home-state";
import { navigate } from "@/lib/router";
import { readDaily } from "@/pages/home/overview/daily";
import { compareRates, monthlyPace, rangePhrases, replyTime, trend } from "@/pages/home/overview/words";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
// Open issues and the shell's Issues count have their own tests (issues-ui, issues-hooks); keep these reads to Overview's own.
vi.mock("@/components/obs/open-issues", () => ({ OpenIssuesSection: () => null }));
vi.mock("@/lib/client/issues", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/client/issues")>(), useIssueCount: () => ({ data: undefined }),
}));
// Handoff totals and slot history need v3. Keep the shell and session index on their v2 fixtures.
vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  const { api: { sql, getSlotHistory }, columns } = selectApi(true);
  return { columns, api: { ...selectApi(false).api, sql, getSlotHistory } };
});

const now = +new Date(2026, 11, 14, 15, 5);
const midnight = (day: number) => +new Date(2026, 11, day);
const monthSpendUsd = 7939 * (now - Date.UTC(2026, 11, 1)) / (31 * 86_400_000);
const monthSpend = "$" + Math.round(monthSpendUsd).toLocaleString("en-US");
const query = { since: midnight(8), until: now };
const followup = { timeout: 8_000 };
const metrics = ["Runs", "Spend", "Failed runs", "Goals reached"];

beforeEach(() => {
  localStorage.setItem("camelrun:setup:test", "skipped");
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(240);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(142);
  const match = window.matchMedia;
  vi.spyOn(window, "matchMedia").mockImplementation(query => ({ ...match(query), matches: query.includes("reduced-motion") }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
});

it("uses the picked weekday, local dates and displayed precision in comparisons", () => {
  const words = (range: "7d" | "30d" | "today", day?: string) =>
    rangePhrases({ range, day, window: rangeWindow(range, now, day) });
  expect(words("30d")).toEqual({ now: "in the last 30 days", then: "the previous 30 days", thenCard: "in the previous 30 days" });
  expect(words("today")).toEqual({ now: "today", then: "this time yesterday", thenCard: "by this time yesterday" });
  expect(words("7d", "2026-12-12")).toEqual({ now: "on Dec 12", then: "Sat Dec 5", thenCard: "on Sat Dec 5" });
  expect(words("7d", "2026-12-14")).toEqual({ now: "today", then: "this time last Monday", thenCard: "by this time last Monday" });
  expect([6200, 34000, 60000, 3600000].map(replyTime)).toEqual(["6.2\u00a0sec", "34\u00a0sec", "1\u00a0min", "1\u00a0hr"]);
  expect(trend(1001, 1000, "then", "from")).toBe(", about the same as then");
  expect(trend(96, 100, "then", "on")).toBe(", down 4% on then");
  expect(trend(1, 0, "then", "on")).toBe("");
  expect(trend(104, 100, "this time last Monday", "from")).toBe(", up 4% from this time last Monday");
  expect(compareRates(.0244, .0239, "then", 1)).toBe(", the same as then");
  expect(compareRates(.022, .0239, "then", 1)).toBe(", down from 2.4%");
});

it("starts pace on the third UTC day and follows the length of the billing month", () => {
  expect(monthlyPace(300, Date.UTC(2028, 1, 3) - 1)).toBeUndefined();
  expect(monthlyPace(300, Date.UTC(2028, 1, 3))).toBe(4350);
  expect(monthlyPace(monthSpendUsd, now)).toBe(7939);
});

const agents = Array.from({ length: 7 }, (_, i) => ({
  id: "session-" + i, key: "ticket-" + i, definition: i % 2 ? "billing-agent" : "support-agent",
  running: i < 4, needsInput: i >= 4, updatedAt: now + i,
  latestRun: { id: "run-" + i, status: i < 4 ? "running" : "input_required", at: now - (i === 5 ? 2 * 86_400_000 : (10 - i) * 1000) },
}));

const emptyTotals = { runs: 0, failed: 0, spend: 0, failed_people: 0, people: 0, cancelled: 0,
  handed: 0, known: 0, handed_people: 0, sessions: 0 };
function totals(sql: string) {
  const since = Date.parse(/r.ts >= '([^']+)'/.exec(sql)![1]);
  const until = Date.parse(/r.ts < '([^']+)'/.exec(sql)![1]);
  const previous = until < midnight(8);
  return { since, until, row: { ...emptyTotals, runs: previous ? 8480 : 9412, failed: previous ? 136 : 226,
    people: 1284, failed_people: 193, spend: previous ? 1100 : 1200 } };
}

const issues = {
  scope: { filters: {} }, coverage: {},
  issues: [28, 141, 13].map(failedRunCount => ({
    issueKey: failedRunCount === 141 ? "refund/timeout" : "other/" + failedRunCount,
    category: "timeout", layer: "tool", toolName: "create_refund", exampleRuns: [], failedRunCount,
  })),
};

const admission = (events: object[], nextCursor?: string) => ({ scope: { filters: {} }, events, nextCursor });
const index = (rows = agents) => ({
  agents: rows, counts: { total: rows.length, latestFailed: 0, needsInput: rows.filter(a => a.needsInput).length },
  failures24h: { agents: 0, runs: 0 },
});

type SqlRequest = { sql: string; limit: number };
const sqlRequest = (init: RequestInit): SqlRequest => JSON.parse(String(init.body));
const isDaily = ({ sql }: SqlRequest) => sql.includes("END AS idx");
const isGoalWindow = (request: SqlRequest) => !isDaily(request) && request.sql.includes("AS reached");

const sqlPage = (rows: object[]) => ({ rows, coverage: {}, scope: { tables: ["runs", "outcomes"] } });

function issueImpact(sql: string) {
  const daily = Object.fromEntries([...sql.matchAll(/AS (d\d+)\b/g)].map(([, day]) => [day, 1]));
  return { first_ts: new Date(midnight(8)).toISOString(), last_ts: new Date(now - 1).toISOString(), ...daily };
}

// The Issues list ranks the provider issue first. Overview needs the title matching the failed-run leader's key.
function issueRows(sql: string) {
  const common = { ...issueImpact(sql), errors: 141, runs: 141, failed_runs: 141, finished_runs: 0 };
  return [
    { ...common, issue_key: "model/provider", layer: "model", category: "provider_error", tool_name: "", people: 95 },
    { ...common, issue_key: "refund/timeout", layer: "tool", category: "timeout", tool_name: "create_refund", people: 61 },
  ];
}

function slotHistory(params: URLSearchParams, cause: "concurrency" | "rate_limit" | null = "concurrency") {
  const since = Number(params.get("since"));
  const untilExclusive = Number(params.get("until")) + 1;
  const size = Number(params.get("bucketMs"));
  const count = Math.ceil((untilExclusive - since) / size);
  const peaks = params.has("agent") ? [1, 2, 1] : [2, cause === "concurrency" ? 10 : 5, 3];
  const buckets = peaks.map((running, i) => {
    const start = since + (count - 3 + i) * size;
    const queued = !params.has("agent") && i === 1 && cause ? 1 : 0;
    const queuedByCause = { concurrency: cause === "concurrency" ? queued : 0, rate_limit: cause === "rate_limit" ? queued : 0 };
    return { start, end: Math.min(start + size, untilExclusive), peakAt: start, running, queued, limit: 10,
      queuedByCause, limitScope: "tenant", atLimitMs: 0, transitions: 1 };
  });
  return { buckets, coverage: { source: "slot_history", sampled: false, availableSince: buckets[0].start,
    untilExclusive, truncated: false }, nextCursor: null };
}

// Independent of the index. Two weeks each at the low and high ends of the usual range.
function dailyRows(length = 35) {
  return Array.from({ length }, (_, idx) => {
    const row = idx < 14 ? { runs: 1000, failed: 10, spend: 100.32, people: 500, reached: 50 } :
      idx < 28 ? { runs: 2000, failed: 40, spend: 199.76, people: 1000, reached: 150 } :
      { runs: 1344, failed: 32, spend: 171.43, people: 640, reached: 70 };
    return { idx: String(idx), ...row, failed_spend: "1.71" };
  });
}

type Override = (path: string, params: URLSearchParams, init: RequestInit) => unknown;
const requestPath = (pathname: string) => pathname.replace(/^\/console\/v[23]\//, "");
function start(search = "", override?: Override) {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, searchParams: params } = new URL(url, location.origin);
    const path = requestPath(pathname);
    if (path === "analytics/sql") {
      const { sql } = sqlRequest(init);
      if (sql.includes("AS failed_people") || sql.includes("r.duration_ms AS value") || sql.startsWith("SELECT e.issue_key")) {
        const kind = sql.includes("AS failed_people") ? "totals" : sql.includes("AS value") ? "duration" : "leading";
        const { since, until, row } = totals(sql);
        const custom = await override?.(kind, new URLSearchParams({ since: String(since), until: String(until) }), init);
        if (custom instanceof Response) return custom;
        return Response.json(custom ?? sqlPage(kind === "totals" ? [row] : kind === "duration" ? [{ value: 6200, n: 1 }]
          : [{ issue_key: "refund/timeout", n: 141 }]));
      }
      if (sql.startsWith("SELECT issue_key, layer")) return Response.json(sqlPage(issueRows(sql)));
      if (sql.startsWith("SELECT MIN(a.ts) AS first_ts")) return Response.json(sqlPage([{ ...issueImpact(sql), runs: 7, people: 5 }]));
      if (sql.includes("FROM admission_events AS a") || sql.includes("FROM errors WHERE") || sql.includes("FROM calls WHERE")) {
        return Response.json(sqlPage([]));
      }
    }
    const custom = await override?.(path, params, init);
    if (custom instanceof Response) return custom;
    if (custom !== undefined) return Response.json(custom);
    switch (path) {
      case "slots/history": return Response.json(slotHistory(params));
      case "me": return Response.json({ tenant: "test", tenantId: "test", name: "Maya", busyAgents: { active: 4, limit: 10, queued: 0 } });
      case "me/v1-migration": return Response.json({ notice: null });
      case "billing": return Response.json({ balanceUsd: 12, monthSpendUsd, monthlyCapUsd: 8000 });
      case "definitions": return Response.json({ definitions: [{ slug: "support-agent", config: {} }] });
      case "agents": return Response.json(index());
      case "analytics/sql": {
        const request = sqlRequest(init);
        if (isDaily(request)) return Response.json(sqlPage(dailyRows(request.limit)));
        if (isGoalWindow(request)) {
          const current = request.sql.includes(`ts < '${new Date(now).toISOString()}'`);
          const totals = current ? { people: 1284, reached: 801 } : { people: 1000, reached: 660 };
          return Response.json(sqlPage([request.sql.includes("AS eligible") ? { ...totals, eligible: totals.people } : totals]));
        }
        throw new Error("Unexpected SQL " + request.sql);
      }
      case "goals": return Response.json({ goals: [{ enabled: true, agent: null, matcher: { kind: "run_status" } }] });
      case "issues": return Response.json(issues);
      case "admission-events": return Response.json(admission([
        { detail: "rate_limit", at: now }, { at: +new Date(2026, 11, 14, 10, 59), limitValue: 8 }, { at: midnight(13), limitValue: 8 },
      ]));
    }
    if (path.startsWith("agents/")) {
      const id = path.slice("agents/".length);
      return Response.json({ id, lastRun: { toolCalls: [], usage: {}, inputs: [
        { status: "pending", kind: id === "session-5" ? "question" : "approval" }, { status: "answered", kind: "question" },
      ] } });
    }
    throw new Error("Unexpected request " + path);
  });
  vi.stubGlobal("fetch", fetcher);
  const query = search.replace(/^&/, "");
  localStorage.setItem("camelrun.preview:test", "new-console");
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + (query ? "?" + query : ""));
  render(<App />);
  return (path: string) => fetcher.mock.calls.filter(([url]) => requestPath(url.split("?")[0]) === path)
    .map(([url, init]) => ({ params: new URL(url, location.origin).searchParams, init }));
}

function summaryReads(requests: ReturnType<typeof start>) {
  return requests("analytics/sql").map(({ init }) => sqlRequest(init).sql).filter(sql => sql.includes("AS failed_people"));
}

const dailySql = (requests: ReturnType<typeof start>) =>
  requests("analytics/sql").map(({ init }) => sqlRequest(init)).filter(isDaily);

const goalSql = (requests: ReturnType<typeof start>) =>
  requests("analytics/sql").map(({ init }) => sqlRequest(init)).filter(isGoalWindow);

const status = () => screen.getByText(/Typical reply/).closest("p")!;
const linkFor = (name: string) => screen.getByText(name, { selector: "a span" }).closest("a")!;
const cardElement = (title: string) => linkFor(title).parentElement!;
const card = (title: string) => within(cardElement(title));
const meter = () => cardElement("Running now").querySelector("[data-slot-meter]")!;

function expectEmptyChart(title: string, value: string, sub = "") {
  const metric = card(title).getByText(value);
  expect(metric.classList).toContain("text-placeholder");
  expect(metric.parentElement?.nextElementSibling?.textContent).toEqual(sub);
  const block = cardElement(title).lastElementChild!;
  expect(block.classList).toContain("h-[142px]");
  expect(block.childElementCount).toBe(0);
}

it.each([[2, 8], [10, 1]])("buckets runs across the local DST boundary (%i/%i) with one guarded query", async (month, day) => {
  const local = (offset: number) => +new Date(2026, month, day + offset);
  const since = local(-1);
  const until = local(2) - 200;
  const guard = await vi.importActual<{
    guardAndRewriteSql: (sql: string, options: { tenantId: string; schemaVersion: string }) => unknown;
  }>("../../v2/worker/src/observability/sql-guard.ts");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE runs(ts TEXT, run_id TEXT, session_id TEXT, agent TEXT, status TEXT, cost_usd REAL, user_id TEXT, handoff BOOLEAN);
      CREATE TABLE outcomes(run_id TEXT);
      INSERT INTO outcomes VALUES ('hit'), ('hit');`);
    const insert = db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, FALSE)");
    const iso = (ms: number) => new Date(ms).toISOString();
    insert.run(iso(local(0)), "hit", "s'1", "a'b", "completed", 3, "person-1");
    insert.run(iso(local(1) - 1), "failed", "s2", "a'b", "failed", 0.25, "person-1");
    insert.run(iso(local(1)), "other", "s3", "a'b", "completed", 1, "person-2");
    insert.run(iso(local(1)), "excluded", "s2", "other", "completed", 1, "person-3");
    insert.run(iso(until), "too-late", "s2", "a'b", "failed", 1, "person-4");
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const { sql } = sqlRequest(init);
      guard.guardAndRewriteSql(sql, { tenantId: "tenant", schemaVersion: "v3" });
      return Response.json(sqlPage(db.prepare(sql).all()));
    });
    vi.stubGlobal("fetch", fetcher);
    const { days, usual } = await readDaily({ since, until, length: 3, agent: "a'b", sessions: ["s'1", "s2"] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const { sql, limit } = sqlRequest(fetcher.mock.calls[0][1]);
    expect(limit).toBe(31);
    expect(sql).toContain(timeFilter({ since: local(-29), until }));
    for (let i = 0; i < limit; i++) expect(sql).toContain(`WHEN ts < '${iso(local(i - 28))}' THEN ${i}`);
    expect(days).toMatchObject([
      { runs: 0, failed: 0, spend: 0, failedSpend: 0, reachedPeople: 0, eligiblePeople: 0, rate: null },
      { runs: 2, failed: 1, spend: 3.25, failedSpend: 0.25, reachedPeople: 1, eligiblePeople: 1, rate: 1 },
      { runs: 1, failed: 0, spend: 1, failedSpend: 0, reachedPeople: 0, eligiblePeople: 0, rate: null },
    ]);
    expect(usual.runs).toEqual({ low: 0, high: 0 });
    expect(usual.rate).toBeUndefined();
  } finally {
    db.close();
  }
});

it.each([
  ["2026-08-13T21:05:12.345Z", Date.UTC(2026, 7, 13, 21, 5, 12, 345)],
  [null, undefined],
] as const)("readDaily returns the recording start in milliseconds for dataStartAt=%s", async (dataStartAt, expected) => {
  vi.stubGlobal("fetch", async () => Response.json({ ...sqlPage([]), coverage: { dataStartAt } }));
  const daily = await readDaily({ since: midnight(8), until: now, length: 7 });
  expect(daily.dataStart).toBe(expected);
});

it.each(["503", "cut", "truncated", "coverage", "invalid", "too long"])(
  "keeps headlines and marks all daily charts unavailable for %s results", async reason => {
    const requests = start("", (path, _, init) => {
      // Leave room for the two window queries, but not the daily buckets.
      if (reason === "too long" && path === "goals") return { goals: [{ enabled: true, agent: "s".repeat(6800), matcher: {} }] };
      if (path !== "analytics/sql" || !isDaily(sqlRequest(init))) return;
      if (reason === "503") return Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 });
      if (reason === "invalid") return sqlPage([{ idx: 28, runs: "unreadable" }]);
      const partial = sqlPage([dailyRows()[28]]);
      if (reason === "coverage") return { ...partial, coverage: { truncated: true } };
      return { ...partial, [reason]: true };
    });
    await screen.findByText("Goals reached", {}, followup);
    const values = ["9,412", "$1,200.00", "226", "62%"];
    for (const [i, title] of metrics.entries()) {
      const message = await card(title).findByText(title + " by day can't load right now.", {}, followup);
      expect(message.parentElement?.classList).toContain("h-[142px]");
      expect(card(title).getByText(values[i])).toBeTruthy();
      expect(card(title).queryByLabelText(title)).toBeNull();
    }
    expect(screen.queryByText("Try again")).toBeNull();
    expect(dailySql(requests)).toHaveLength(reason === "too long" ? 0 : 1);
    expect(goalSql(requests)).toHaveLength(2);
  }, 15_000,
);

it("renders the 7-day status, cards and live figures and opens the leading issue", async () => {
  const requests = start();
  const issue = await screen.findByRole("button", { name: "61 people hit create_refund timeouts" }, followup);
  await card("Goals reached").findByText("down from 66% in the previous 7 days", {}, followup);
  await screen.findByRole("link", { name: monthSpend }, followup);
  expect(status().textContent).toContain("9,412 runs for 1,284 people in the last 7 days, up 11% on the previous 7 days. " +
    "2.4% failed, up from 1.6%. 141 of the 226 failed runs were one issue: 61 people hit create_refund timeouts. Typical reply 6.2\u00a0sec.");
  expect(status().textContent).toContain(`Spend this month is ${monthSpend}, on pace for $7,939, close to your monthly cap of $8,000.`);
  expect(issue.querySelector("code")?.classList).toContain("text-[14px]");
  expect(issue.querySelector("code")?.textContent).toBe("create_refund");
  expect([...status().querySelectorAll("a")].map(a => a.pathname)).toEqual(
    ["usage", "issues", "usage", "outcomes", "spend", "settings/billing"].map(tab => "/console/" + tab),
  );
  expect(card("Runs").getByText("9,412").textContent).toContain("· 1,284 people");
  expect(card("Runs").getByText("up from 8,480 in the previous 7 days")).toBeTruthy();
  expect(card("Failed runs").getByText("226").textContent).toContain("· 193 people");
  expect(card("Failed runs").getByText("up from 136 in the previous 7 days")).toBeTruthy();
  expect(status().textContent).toContain("62% of people reached a goal, down from 66%.");
  expect(card("Goals reached").getByText("62%").textContent).toBe("62%· 801 people");
  expect(card("Spend").getByText("$1,200.00")).toBeTruthy();
  const failedSpendKey = await card("Spend").findByText("Spend on failed runs", {}, followup);
  expect(failedSpendKey.querySelector<HTMLElement>("[aria-hidden=true]")?.style.background).toBe("var(--destructive)");
  expect(screen.getByText("up from $1,100.00 in the previous 7 days")).toBeTruthy();
  for (const title of metrics) {
    await screen.findByLabelText(title, {}, followup);
  }
  for (const title of ["Runs", "Failed runs", "Goals reached"]) {
    expect(cardElement(title).classList).toContain("@container");
    expect([...card(title).getByText(/^· /).classList]).toEqual(expect.arrayContaining(["whitespace-nowrap", "hidden", "@[200px]:inline"]));
    expect(card(title).getByText(/from .* in the previous 7 days/).classList).toContain("text-pretty");
  }
  expect(await screen.findByText("4 now", {}, followup)).toBeTruthy();
  expect(document.querySelectorAll('[data-slot="chart"]')).toHaveLength(5);
  expect(requests("runs/summary")).toHaveLength(0);
  expect(summaryReads(requests)).toHaveLength(2);
  expect(summaryReads(requests)[0]).toContain("r.ts >= '" + new Date(query.since).toISOString() + "'");
  expect(dailySql(requests)).toHaveLength(1);
  expect(dailySql(requests)[0].limit).toBe(35);
  expect(dailySql(requests)[0].sql).toContain(timeFilter({ since: midnight(8 - 28), until: now }));
  expect(dailySql(requests)[0].sql).not.toContain("AS eligible");
  expect(goalSql(requests).map(request => request.sql)).toEqual([
    expect.stringContaining(timeFilter({ since: midnight(8), until: now })),
    // The previous 7 days end at the same local time a week earlier.
    expect.stringContaining(timeFilter({ since: midnight(1), until: +new Date(2026, 11, 7, 15, 5) })),
  ]);
  const running = card("Running now");
  const waiting = card("Waiting for an answer");
  await running.findByText("6 slots free · No queue", {}, followup);
  expect(within(running.getByText("4")).getByText("of 10").classList).toContain("whitespace-nowrap");
  expect(linkFor("Running now").getAttribute("href")).toBe("/console/sessions?show=running");
  expect(linkFor("Waiting for an answer").getAttribute("href")).toBe("/console/sessions?show=waiting");
  const figures = cardElement("Running now").parentElement!;
  expect(within(figures).getByText("Live").tabIndex).toBe(0);
  for (const title of ["Running now", "Waiting for an answer"]) {
    expect(cardElement(title).parentElement).toBe(figures);
    expect(linkFor(title).textContent).toBe(title + "›");
    expect(screen.getByText(title).tabIndex).toBe(-1);
  }
  expect(meter().children).toHaveLength(10);
  await waiting.findByText("2 approvals · 1 question · oldest 2 days", {}, followup);
  expect(waiting.getByText("3")).toBeTruthy();
  const note = await screen.findByText("Some runs had to wait in the last 7 days because all 8 slots were busy (your limit then), most recently today at 10:59 AM.", {}, followup);
  const row = note.parentElement!;
  expect(row.previousElementSibling?.classList).toContain("lg:grid-cols-[minmax(0,1fr)_minmax(280px,320px)]");
  expect(row.previousElementSibling?.contains(figures)).toBe(true);
  expect(row.previousElementSibling?.contains(screen.getByText("Slots in use"))).toBe(true);
  expect(within(row).getByRole("link", { name: "Raise your limit" }).getAttribute("href")).toBe("/console/settings/billing?from=limit");
  expect(within(row).getByRole("link", { name: "Need more? Contact us" }).getAttribute("href")).toBe("mailto:support@camelai.com");
  fireEvent.click(issue);
  expect(new URLSearchParams(location.search).get("issue")).toBe("refund/timeout");
  expect(await screen.findByRole("dialog", { name: "61 people hit create_refund timeouts" }, followup)).toBeTruthy();
}, 20_000);

// The previous 90 days start on June 18.
async function start90Days(dataStartAt: string | null, pending?: Promise<void>) {
  const { prevSince, prevUntil } = rangeWindow("90d", now);
  const requests = start("range=90d", async (path, _, init) => {
    if (path === "totals") {
      const { since, until, row } = totals(sqlRequest(init).sql);
      const previous = since === prevSince && until === prevUntil;
      return sqlPage([{ ...row, known: row.runs, handed: previous ? 480 : 610 }]);
    }
    if (path !== "analytics/sql") return;
    const request = sqlRequest(init);
    if (isGoalWindow(request) && request.sql.includes(timeFilter({ since: prevSince, until: prevUntil }))) {
      return sqlPage([{ people: 1000, reached: 500 }]);
    }
    if (isDaily(request)) {
      await pending;
      return { ...sqlPage(dailyRows(request.limit)), coverage: { dataStartAt } };
    }
  });
  await screen.findByText("62% of people reached a goal", {}, followup);
  const handoff = screen.getByRole("button", { name: /Handed off/ }).parentElement!;
  await within(handoff).findByText("610", {}, followup);
  expect(dailySql(requests).length).toBeGreaterThan(0);
  return handoff;
}

function expectNoComparison(handoff: HTMLElement) {
  for (const element of [...metrics.map(cardElement), handoff, status()]) {
    expect(element.textContent).not.toMatch(/up from|down from|vs\b|previous 90 days/i);
  }
  expect(status().textContent).toContain("9,412 runs for 1,284 people in the last 90 days. 2.4% failed.");
  expect(status().textContent).toContain("62% of people reached a goal.");
}

it.each([
  [new Date(2026, 5, 19), "Jun 19"],
  [new Date(2026, 9, 5, 23, 30), "Oct 5"],
] as const)("omits 90-day comparisons when recording began on %s", async (start, label) => {
  const handoff = await start90Days(start.toISOString());
  for (const title of ["Runs", "Spend", "Failed runs"]) {
    await card(title).findByText("No data before " + label, {}, followup);
  }
  expectNoComparison(handoff);
});

it.each([
  new Date(2026, 5, 17).toISOString(),
  new Date(2026, 5, 18, 23, 59, 59, 999).toISOString(),
  null,
])("shows 90-day comparisons for dataStartAt=%s", async dataStartAt => {
  const handoff = await start90Days(dataStartAt);
  const changes = ["up from 8,480", "up from $1,100.00", "up from 136", "up from 50%"];
  for (const [i, title] of metrics.entries()) {
    await card(title).findByText(changes[i] + " in the previous 90 days", {}, followup);
  }
  expect(status().textContent).toContain("up 11% on the previous 90 days. 2.4% failed, up from 1.6%.");
  expect(status().textContent).toContain("62% of people reached a goal, up from 50%.");
  expect(within(handoff).getByText("up from 480 in the previous 90 days")).toBeTruthy();
  expect(screen.queryByText(/No data before/)).toBeNull();
});

it("waits for daily coverage before making any 90-day comparison", async () => {
  const daily = Promise.withResolvers<void>();
  const handoff = await start90Days(null, daily.promise);
  expectNoComparison(handoff);
  expect(screen.queryByText(/No data before/)).toBeNull();
  await act(async () => daily.resolve());
  await card("Runs").findByText("up from 8,480 in the previous 90 days", {}, followup);
  expect(within(handoff).getByText("up from 480 in the previous 90 days")).toBeTruthy();
});

it("keeps all 30 daily bars and the spend stack above the index scan limit", async () => {
  const requests = start("&range=30d", (path, _, init) => {
    if (path === "totals") return sqlPage([{ ...totals(sqlRequest(init).sql).row, runs: 39999, people: 2300 }]);
  });
  await screen.findByText("39,999 runs for 2,300 people", {}, followup);
  for (const [title, count] of [["Runs", 30], ["Spend", 60]] as const) {
    const chart = await screen.findByLabelText(title, {}, followup);
    await waitFor(() => expect(bars(chart)).toHaveLength(count), followup);
    expect(bars(chart).every(bar => Number(bar.getAttribute("height")) > 0)).toBe(true);
  }
  expect(dailySql(requests)).toHaveLength(1);
  expect(dailySql(requests)[0].sql).toContain(timeFilter({ since: midnight(14 - 29 - 28), until: now }));
  expect(requests("runs/summary")).toHaveLength(0);
});

it("filters the two live figures, omits account issues and spend pace, and ignores rate-limit queues", async () => {
  const requests = start("&agent=support-agent", path => {
    if (path === "admission-events") return admission([{ detail: "rate_limit", limitValue: 99 }]);
  });
  await screen.findByText("2 approvals · oldest 6 sec", {}, followup);
  expect(status().textContent).toContain("support-agent spent $1,200.00 in the last 7 days.");
  expect(status().textContent).not.toContain("failed runs were one issue");
  expect(requests("analytics/sql").some(({ init }) => sqlRequest(init).sql.includes("JOIN errors e"))).toBe(false);
  expect(card("Running now").getByText("2").textContent).toBe("2");
  expect(card("Running now").getByText("support-agent · all agents: 4 of 10")).toBeTruthy();
  expect(await screen.findByText("2 now", {}, followup)).toBeTruthy();
  expect(screen.getByText("Other agents")).toBeTruthy();
  expect(meter().querySelectorAll(".bg-chart-1")).toHaveLength(2);
  expect(meter().querySelectorAll(".bg-chart-4")).toHaveLength(2);
  expect(card("Waiting for an answer").getByText("2")).toBeTruthy();
  expect(screen.queryByText("Raise your limit")).toBeNull();
});

it("switches from a picked day to Today with independent comparison bounds and chart context", async () => {
  const requests = start("&day=2026-12-12", (path, params) => {
    if (path === "me") return { tenant: "test", tenantId: "test", busyAgents: { active: 10, limit: 10, queued: 2 } };
    if (path === "leading") return sqlPage([{ issue_key: "refund/timeout", n: 22 }]);
    if (path === "admission-events") return admission([{ at: +new Date(2026, 11, 12, 10, 59), limitValue: 8 }]);
    if (path !== "totals") return;
    if (Number(params.get("since")) === midnight(12)) return sqlPage([{ ...emptyTotals, runs: 9412, failed: 27, spend: 1200 }]);
    if (Number(params.get("since")) === midnight(13)) return sqlPage([{ ...emptyTotals, runs: 6200 }]);
  });
  await screen.findByText(/Typical reply/, {}, followup);
  await card("Runs").findByText("up from 8,480 on Sat Dec 5", {}, followup);
  expect(status().textContent).toContain("on Dec 12, up 11% from Sat Dec 5.");
  expect(status().textContent).toContain("Spend was $1,200.00 on Dec 12.");
  await within(status()).findByText("create_refund", { selector: "code" }, followup);
  expect(status().textContent).toContain("22 of the 27 failed runs hit create_refund timeouts.");
  expect(status().textContent).not.toContain("61 people hit");
  await card("Spend").findByText("Spend on failed runs", {}, followup);
  await screen.findByText("Some runs had to wait on Dec 12 because all 8 slots were busy (your limit then), most recently at 10:59 AM.", {}, followup);
  expect(screen.queryByText(/Runs are waiting for a free slot now/)).toBeNull();
  expect(linkFor("Runs").getAttribute("href")).toBe("/console/usage?day=2026-12-12");
  const windows = () => summaryReads(requests).map(totals).map(({ since, until }) => [since, until]);
  expect(windows()).toEqual([[midnight(12), midnight(13)], [midnight(5), midnight(6)]]);
  expect(dailySql(requests)).toHaveLength(1);
  expect(dailySql(requests)[0].limit).toBe(35);
  act(() => navigate("overview?range=today"));
  await card("Runs").findByText("up from 6,200 by this time yesterday", {}, followup);
  await card("Goals reached").findByText("down from 66% by this time yesterday", {}, followup);
  await screen.findByText("Runs are waiting for a free slot now: all 10 slots are busy.", {}, followup);
  expect(screen.queryByText(/Some runs had to wait/)).toBeNull();
  expect(status().textContent).toContain("today, up 52% from this time yesterday.");
  expect(windows()).toContainEqual([midnight(13), +new Date(2026, 11, 13, 15, 5)]);
  expect(windows()).toContainEqual([midnight(14), now]);
  expect(summaryReads(requests)).toHaveLength(4);
  expect(goalSql(requests).map(request => request.sql)).toEqual(windows().map(([since, until]) =>
    expect.stringContaining(timeFilter({ since, until }))));
  for (const title of metrics) expect(card(title).getByText("Today so far")).toBeTruthy();
  act(() => navigate("overview?day=2026-12-14"));
  await card("Runs").findByText("up from 8,480 by this time last Monday", {}, followup);
  for (const title of metrics) expect(card(title).getByText("Today so far")).toBeTruthy();
});

it("shows the no-runs message, leaves zero comparisons blank and replaces the goal figures when there are no goals", async () => {
  const requests = start("", (path, params) => {
    if (path === "analytics/sql") return sqlPage([]);
    if (path === "goals") return { goals: [] };
    if (path === "totals") return sqlPage([emptyTotals]);
  });
  expect((await screen.findByText("No runs in the last 7 days. Runs show up here as soon as they start.", {}, followup)).tagName).toBe("P");
  await waitFor(() => expect(dailySql(requests)).toHaveLength(1), followup);
  expectEmptyChart("Runs", "0");
  expectEmptyChart("Spend", "$0.00");
  expectEmptyChart("Failed runs", "0");
  expect(card("Spend").queryByText("Spend on failed runs")).toBeNull();
  expect(card("Goals reached").getByText("No goals yet.")).toBeTruthy();
  expect(card("Goals reached").getByText("A goal marks a run that did what you wanted, like an order tracked.")).toBeTruthy();
  expect(cardElement("Goals reached").querySelector('[data-slot="chart"]')).toBeNull();
  expect(goalSql(requests)).toHaveLength(0);
  expect(dailySql(requests)[0].sql).not.toContain("outcomes");
  expect(requests("runs/summary").some(({ params }) => params.has("goalHit"))).toBe(false);
});

it("keeps a known zero goal rate and shows daily failed spend with one aggregate per period", async () => {
  start("", (path, params, init) => {
    if (path === "analytics/sql") return sqlPage(isDaily(sqlRequest(init))
      ? dailyRows().map(row => ({ ...row, reached: 0 })) : [{ people: 1284, reached: 0 }]);
  });
  await screen.findByText("0% of people reached a goal", {}, followup);
  await card("Spend").findByText("Spend on failed runs", {}, followup);
  expectEmptyChart("Goals reached", "0%", "same share as in the previous 7 days");
  expect(card("Goals reached").getByText("· 0 people")).toBeTruthy();
  expect(card("Spend").getByText("$1,200.00")).toBeTruthy();
});

it("replaces the cards with Get started when the account has neither sessions nor runs", async () => {
  start("", (path, params) => {
    if (path === "agents") return index([]);
    if (path === "totals") return sqlPage([emptyTotals]);
  });
  const message = await screen.findByText(/^No runs yet\./, {}, followup);
  expect(message.textContent).toBe("No runs yet.");
  const note = screen.getByText("Runs, spend and failures show up here once your agents start working.");
  const link = within(note.parentElement!).getByRole("link", { name: "Open Get started" });
  expect(link.getAttribute("href")).toBe("/console/start");
  for (const title of metrics) expect(screen.queryByText(title, { selector: "a span" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Sessions" })).toBeTruthy();
});

it("uses one read per period for ten goals, with no per-session summaries", async () => {
  const requests = start("", (path, _, init) => {
    if (path === "goals") return {
      goals: ["s", "ticket", ...Array.from({ length: 8 }, (_, i) => "s" + i)].map(agent => ({ agent, enabled: true, matcher: {} })),
    };
    if (path === "analytics/sql" && isDaily(sqlRequest(init))) return sqlPage(dailyRows().map(row => ({ ...row, eligible: row.people })));
  });
  await screen.findByLabelText("Goals reached", {}, followup);
  expect(goalSql(requests)).toHaveLength(2);
  expect(dailySql(requests)).toHaveLength(1);
  expect(requests("runs/summary").some(({ params }) => params.has("goalHit") || params.get("groupBy") === "agent")).toBe(false);
  expect(requests("runs/summary").some(({ params }) => params.has("agent"))).toBe(false);
});

it("deduplicates scoped sessions and counts eligible people in one query per window", async () => {
  const requests = start("", (path, _, init) => {
    if (path === "goals") return { goals: ["a", "a", "b"].map(agent => ({ enabled: true, agent, matcher: {} })) };
    if (path !== "analytics/sql") return;
    const request = sqlRequest(init);
    if (isDaily(request)) return sqlPage(dailyRows().map(row => ({
      ...row, eligible: row.idx === "31" ? "0" : "500", reached: row.idx === "31" ? 0 : row.reached,
    })));
    if (request.sql.includes(timeFilter(query))) return sqlPage([{ people: 1284, eligible: 1000, reached: 620 }]);
    return sqlPage([{ people: 900, eligible: 0, reached: 0 }]);
  });
  const chart = await screen.findByLabelText("Goals reached", {}, followup);
  expect(card("Goals reached").getByText("62%").textContent).toBe("62%· 620 people");
  expect(status().textContent).toContain("62% of the people your goals apply to reached a goal.");
  expect(card("Goals reached").getByText("up from 0 in the previous 7 days")).toBeTruthy();
  expect(dailySql(requests)).toHaveLength(1);
  expect(goalSql(requests)).toHaveLength(2);
  for (const { sql } of [...dailySql(requests), ...goalSql(requests)]) {
    expect(sql).toContain("COUNT(DISTINCT CASE WHEN session_id IN ('a', 'b') THEN NULLIF(user_id, '') END) AS eligible");
  }
  await waitFor(() => expect(chart.querySelectorAll(".recharts-line-dots rect")).toHaveLength(6), followup);
  expect(chart.querySelector(".recharts-line-curve")?.getAttribute("d")?.match(/M/g)).toHaveLength(2);
  fireEvent.focus(chart);
  await expectDailyTooltip(chart, "Dec 8 · 14% · 70 of 500 people", "usually 10%–30%");
  expect(summaryReads(requests).some(sql => sql.includes("r.agent ="))).toBe(false);
});

it("keeps the goal count without inventing a rate beyond ten scopes", async () => {
  const requests = start("", path => {
    if (path === "goals") return { goals: Array.from({ length: 11 }, (_, i) => ({ enabled: true, agent: "s" + i, matcher: {} })) };
  });
  await screen.findByText("Goals reached", {}, followup);
  await card("Goals reached").findByText("up from 660 in the previous 7 days", {}, followup);
  expect(status().textContent).toContain("801 people reached a goal.");
  expect(card("Goals reached").getByText("801").textContent).not.toContain("%");
  await card("Goals reached").findByText("Goals reached by day can't load right now.", {}, followup);
  expect(dailySql(requests)[0].sql).not.toContain("AS eligible");
  expect(goalSql(requests)).toHaveLength(2);
  for (const { sql } of goalSql(requests)) expect(sql).not.toContain("AS eligible");
  expect(summaryReads(requests).some(sql => sql.includes("r.agent ="))).toBe(false);
});

it("omits the goal sentence and explains when no people were recorded", async () => {
  start("", (path, _, init) => {
    if (path === "analytics/sql" && isGoalWindow(sqlRequest(init))) return sqlPage([{ people: 0, reached: 0 }]);
  });
  await screen.findByText("No people recorded on these runs", {}, followup);
  expect(card("Goals reached").getByText("0")).toBeTruthy();
  expect(status().querySelector('a[href="/console/outcomes"]')).toBeNull();
});

it.each([
  { people: 500, reached: 100, previous: 120, percent: "20%", comparison: "up from 12%", change: "up from 12% in the previous 7 days" },
  { people: 1000, reached: 118, previous: 121, percent: "12%", comparison: "the same as the previous 7 days", change: "same share as in the previous 7 days" },
])("compares displayed shares when fewer people reach a goal ($comparison)", async ({ people, reached, previous, percent, comparison, change }) => {
  start("", (path, _, init) => {
    if (path !== "analytics/sql") return;
    const request = sqlRequest(init);
    if (isGoalWindow(request)) return sqlPage([request.sql.includes(timeFilter(query))
      ? { people, reached } : { people: 1000, reached: previous }]);
  });
  await screen.findByText(change, {}, followup);
  expect(card("Goals reached").getByText(percent, { selector: "div" }).textContent).toBe(percent + "· " + reached + " people");
  expect(status().textContent).toContain(percent + " of people reached a goal, " + comparison + ".");
});

const bars = (chart: Element) => [...chart.querySelectorAll(".recharts-bar-rectangle path")];
const opacities = (chart: Element) => bars(chart).map(bar => bar.getAttribute("opacity"));

const dots = (chart: Element) => [...chart.querySelectorAll(".recharts-line-dots rect")];
const usualBand = (chart: Element) => chart.querySelector('[fill-opacity="0.065"]');

function expectDailyTooltip(chart: Element, first: string, usual?: string) {
  const wrapper = chart.closest(".recharts-wrapper")!;
  return waitFor(() => {
    const lines = wrapper.querySelectorAll("[data-tooltip-above] > div > div");
    expect(Array.from(lines, line => line.textContent)).toEqual(usual ? [first, usual] : [first]);
    expect(Array.from(lines[0].querySelectorAll("span.whitespace-nowrap"), part => part.textContent)).toEqual(first.split(" · "));
    if (usual) expect(lines[1].classList).toContain("text-muted-foreground");
  }, followup);
}

it("keeps the 30-day chart context, highlights the picked day and includes each usual band", async () => {
  const requests = start("&range=30d&agent=support-agent&day=2026-12-12");
  for (const title of metrics) {
    const chart = await screen.findByLabelText(title, {}, followup);
    await waitFor(() => expect(usualBand(chart)).toBeTruthy(), followup);
    expect(chart.closest<HTMLElement>('[data-slot="chart"]')?.style.height).toBe("142px");
    expect(Array.from(chart.querySelectorAll(".recharts-xAxis-tick-labels text"), el => el.textContent)).toEqual(["Nov 15", "Today"]);
    if (title === "Goals reached") {
      expect(dots(chart).map(dot => dot.getAttribute("width"))).toEqual(["12", "8"]);
      expect(dots(chart)[0].getAttribute("fill")).toBe("var(--card)");
      expect(dots(chart)[1].getAttribute("fill")).toBe("var(--foreground)");
      continue;
    }
    await waitFor(() => expect(bars(chart)).toHaveLength(title === "Spend" ? 60 : 30), followup);
    expect(chart.querySelector(".recharts-cartesian-grid, .recharts-line-curve")).toBeNull();
    expect(opacities(chart)).toEqual(bars(chart).map((_, i) => i % 30 === 27 ? "1" : "0.35"));
    expect(bars(chart)[28].getAttribute("cursor")).toBe("pointer");
  }
  expect(dailySql(requests)).toHaveLength(1);
  expect(dailySql(requests)[0].limit).toBe(58);
  expect(dailySql(requests)[0].sql).toContain("agent = 'support-agent'");
  const goal = screen.getByLabelText("Goals reached");
  fireEvent.mouseMove(goal.closest(".recharts-wrapper")!, { clientX: 234, clientY: 75 });
  await expectDailyTooltip(goal, "Today · 11% · 70 of 640 people");
  const active = [...goal.querySelectorAll(".recharts-active-dot rect")];
  expect(active.map(rect => ["width", "height", "fill"].map(key => rect.getAttribute(key)))).toEqual([
    ["12", "12", "var(--card)"], ["8", "8", "var(--foreground)"],
  ]);
  fireEvent.click(active[1]);
  expect(location.pathname + location.search).toBe("/console/outcomes?range=30d&agent=support-agent&day=2026-12-14");
}, 20_000);

it("shows usual ranges in all four tooltips, draws the goal rate on two ticks and opens Outcomes from a point", async () => {
  start("&agent=support-agent");
  const tips = {
    "Runs": ["1,344 runs", "usually 1,000–2,000"],
    "Spend": ["$171.43 · $1.71 failed", "usually $100–$200"],
    "Failed runs": ["32 failed", "usually 10–40"],
    "Goals reached": ["11% · 70 of 640 people", "usually 10%–15%"],
  };
  for (const [title, [tip, usual]] of Object.entries(tips)) {
    const chart = await screen.findByLabelText(title, {}, followup);
    expect(usualBand(chart)).toBeNull();
    fireEvent.focus(chart);
    await expectDailyTooltip(chart, "Dec 8 · " + tip, usual);
    fireEvent.blur(chart);
  }
  const goal = screen.getByLabelText("Goals reached");
  expect(goal.querySelector(".recharts-line-curve")?.getAttribute("stroke")).toBe("var(--foreground)");
  expect(Array.from(goal.querySelectorAll(".recharts-yAxis-tick-labels text"), el => el.textContent)).toEqual(["10%", "20%"]);
  expect(goal.querySelectorAll('.recharts-cartesian-grid line[stroke-dasharray="4 3"]')).toHaveLength(2);
  expect(dots(goal)).toHaveLength(7);
  fireEvent.click(dots(goal)[5]);
  expect(location.pathname + location.search).toBe("/console/outcomes?agent=support-agent&day=2026-12-13");
}, 20_000);

it("keeps Today full, mutes the six context days and excludes usual ranges from partial-day tooltips", async () => {
  const requests = start("&range=today");
  await screen.findByText("Some runs had to wait today because all 8 slots were busy (your limit then), most recently at 10:59 AM.", {}, followup);
  const tips = {
    "Runs": "1,344 runs",
    "Spend": "$171.43 · $1.71 failed",
    "Failed runs": "32 failed",
    "Goals reached": "11% · 70 of 640 people",
  };
  for (const [title, tip] of Object.entries(tips)) {
    const chart = await screen.findByLabelText(title, {}, followup);
    const wrapper = chart.closest(".recharts-wrapper")!;
    const tooltip = wrapper.querySelector<HTMLElement>(".recharts-tooltip-wrapper")!;
    vi.spyOn(tooltip, "offsetWidth", "get").mockReturnValue(120);
    vi.spyOn(tooltip, "offsetHeight", "get").mockReturnValue(26);
    const goals = title === "Goals reached";
    const highlighted = (index: number) => bars(chart).map((_, i) => i % 7 === index ? "1" : "0.35");
    if (goals) {
      await waitFor(() => expect(dots(chart)).toHaveLength(8), followup);
      expect(dots(chart).map(dot => dot.getAttribute("fill"))).toEqual([...Array(6).fill("var(--chart-4)"), "var(--card)", "var(--foreground)"]);
    } else {
      await waitFor(() => expect(bars(chart)).toHaveLength(title === "Spend" ? 14 : 7), followup);
      expect(opacities(chart)).toEqual(highlighted(6));
      expect(bars(chart).some(bar => bar.getAttribute("cursor") === "pointer")).toBe(false);
      expect(bars(chart).every(bar => Number(bar.getAttribute("y")) >= 30)).toBe(true);
      fireEvent.mouseMove(wrapper, { clientX: 15, clientY: 88 });
      await waitFor(() => expect(opacities(chart)).toEqual(highlighted(0)), followup);
    }
    fireEvent.mouseMove(wrapper, { clientX: 225, clientY: 88 });
    await expectDailyTooltip(chart, "Today · " + tip);
    expect(tooltip.style.transform).toMatch(/, 26px\)$/);
    fireEvent.mouseLeave(wrapper);
    if (!goals) await waitFor(() => expect(opacities(chart)).toEqual(highlighted(6)), followup);
    fireEvent.click(goals ? dots(chart)[7] : bars(chart)[6]);
    expect(location.pathname + location.search).toBe("/console/?range=today");
  }
  expect(summaryReads(requests)).toHaveLength(2);
  expect(dailySql(requests)).toHaveLength(1);
  expect(dailySql(requests)[0].sql).toContain(timeFilter({ since: midnight(8 - 28), until: now }));
}, 20_000);

it("omits usual ranges for short history, formats fractional ticks and picks a Spend day with the current filters", async () => {
  start("&agent=support-agent", (path, _, init) => {
    if (path === "analytics/sql" && isDaily(sqlRequest(init))) return {
      ...sqlPage(dailyRows().map(row => ({ ...row, reached: 1 }))),
      coverage: { dataStartAt: new Date(midnight(8 - 13)).toISOString() },
    };
  });
  const goal = await screen.findByLabelText("Goals reached", {}, followup);
  fireEvent.focus(goal);
  await expectDailyTooltip(goal, "Dec 8 · 0% · 1 of 640 people");
  expect(Array.from(goal.querySelectorAll(".recharts-yAxis-tick-labels text"), el => el.textContent)).toEqual(["0.5%", "1%"]);
  const spend = await screen.findByLabelText("Spend", {}, followup);
  fireEvent.focus(spend);
  await expectDailyTooltip(spend, "Dec 8 · $171.43 · $1.71 failed");
  fireEvent.click(bars(spend)[5]);
  expect(location.pathname + location.search).toBe("/console/spend?agent=support-agent&day=2026-12-13");
});

it("shows the newest last run when no slots are in use and nothing is queued", async () => {
  start("", path => {
    if (path === "me") return { tenant: "test", tenantId: "test", busyAgents: { active: 0, limit: 10, queued: 0 } };
    if (path === "agents") return index([30, 8, 15].map((minutes, i) => ({
      ...agents[i], running: false, latestRun: { ...agents[i].latestRun, status: "completed", at: now - minutes * 60_000 },
    })));
  });
  await screen.findByText("Last run 8 min ago", {}, followup);
  expect(card("Running now").getByText("0")).toBeTruthy();
});

it.each([null, "rate_limit"] as const)("hides the past queue footer when history has no slot queue (cause %s)", async cause => {
  const requests = start("", (path, params) => {
    if (path === "slots/history") return slotHistory(params, cause);
  });
  await screen.findByText("4 now", {}, followup);
  expect(requests("admission-events")).toHaveLength(1);
  expect(screen.queryByText(/Some runs had to wait/)).toBeNull();
  expect(screen.queryByText("Raise your limit")).toBeNull();
});

it("keeps a live team queue visible under an agent filter even without a historical queue", async () => {
  start("&agent=support-agent", (path, params) => {
    if (path === "me") return { tenant: "test", tenantId: "test", busyAgents: { active: 10, limit: 10, queued: 2 } };
    if (path === "slots/history") return slotHistory(params, null);
    if (path === "admission-events") return admission([]);
  });
  await screen.findByText("2 now", {}, followup);
  expect(screen.getByText("Runs are waiting for a free slot now: all 10 slots are busy.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Raise your limit" }).getAttribute("href")).toBe("/console/settings/billing?from=limit");
});

it.each(["before pointer down", "between pointer down and up"])("opens the queue issue when the chart takes focus %s", async when => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1032);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(252);
  start();
  const nowLabel = await screen.findByText("4 now", {}, followup);
  const chart = nowLabel.closest('[role="application"]')!;
  const queued = () => chart.querySelector<SVGPathElement>('.recharts-bar-rectangle path[fill="var(--color-queued)"]')!;
  const centre = (axis: string, size: string) => Number(queued().getAttribute(axis)) + Number(queued().getAttribute(size)) / 2;
  const point = { clientX: centre("x", "width"), clientY: centre("y", "height"), pointerType: "mouse" };
  if (when === "before pointer down") fireEvent.focus(chart);
  fireEvent.pointerOver(queued(), point);
  fireEvent.mouseMove(chart.closest(".recharts-wrapper")!, point);
  await screen.findByText("Opens the queue issue", {}, followup);
  // Keep the original event target. Finding the bar again after focus would mask a lost click.
  const bar = queued();
  fireEvent.pointerDown(bar, point);
  expect(bar.isConnected).toBe(true);
  if (when === "between pointer down and up") fireEvent.focus(chart);
  expect.soft(bar.isConnected, "The pressed bar must survive focus").toBe(true);
  fireEvent.pointerUp(bar, point);
  fireEvent.click(bar, point);
  await expect.poll(() => new URLSearchParams(location.search).get("issue")).toBe("admission:queued");
  await screen.findByRole("dialog", { name: "5 people waited for a free slot" }, followup);
});

it("pairs the oldest summary with that approval's requester", async () => {
  start("", path => path === "agents/session-5" ? { id: "session-5", lastRun: { toolCalls: [], usage: {}, inputs: [
    { status: "pending", kind: "approval", prompt: { person: { id: "other" } } },
    { status: "pending", kind: "approval", prompt: { summary: "Refund order", person: { id: "42", name: "Ada" } } },
  ] } } : undefined);
  await screen.findByRole("link", { name: /Oldest: Refund order, 2 days/ }, followup);
  expect(cardElement("Waiting for an answer").textContent).toContain("Requested by Ada (42)");
});

it("freezes through overlapping hover and focus without polling unchanged waiting sessions", async () => {
  let rows = agents;
  const requests = start("", path => path === "agents" ? index(rows) : undefined);
  const sub = await screen.findByText("2 approvals · 1 question · oldest 2 days", {}, followup);
  const waiting = linkFor("Waiting for an answer");
  const running = linkFor("Running now");
  fireEvent.pointerOver(waiting);
  act(() => running.focus());
  rows = [...agents].reverse();
  await act(() => refreshAgentIndex());
  expect(requests("agents/session-4")).toHaveLength(1);
  rows = agents.filter(row => row.id !== "session-6");
  await act(() => refreshAgentIndex());
  expect(requests("agents/session-4")).toHaveLength(2);
  expect(requests("agents/session-6")).toHaveLength(1);
  expect(sub.textContent).toBe("2 approvals · 1 question · oldest 2 days");
  fireEvent.pointerOut(waiting);
  act(() => waiting.focus());
  expect(sub.textContent).toBe("2 approvals · 1 question · oldest 2 days");
  act(() => waiting.blur());
  expect(sub.textContent).toBe("1 approval · 1 question · oldest 2 days");
});

it("leaves the split blank if a session has no pending input and falls back to the current limit for mixed events", async () => {
  const requests = start("", (path, params) => {
    if (path === "agents/session-6") return { id: "session-6", lastRun: null };
    if (path === "admission-events") return params.get("cursor") === "more"
      ? admission([{ at: +new Date(2026, 11, 13, 9, 12), limitValue: 4 }, { at: midnight(12), limitValue: 6 }], "stop") : admission([{ detail: "rate_limit" }], "more");
  });
  await screen.findByText("Some runs had to wait in the last 7 days because all 10 slots were busy, most recently yesterday at 9:12 AM.", {}, followup);
  expect(requests("admission-events")).toHaveLength(2);
  expect(requests("admission-events")[1].params.get("limit")).toBe("200");
  expect(card("Waiting for an answer").getByText("3")).toBeTruthy();
  expect(cardElement("Waiting for an answer").textContent).not.toMatch(/approval|question/);
});

it("names provider errors and uses the queue fallback without a slot limit", async () => {
  start("&range=30d", path => {
    if (path === "me") return { tenant: "test", tenantId: "test", busyAgents: { active: 0, limit: 0, queued: 0 } };
    if (path === "admission-events") return admission([{ at: +new Date(2026, 11, 12, 10, 59) }]);
    if (path === "leading") return sqlPage([{ issue_key: "model/provider", n: 141 }]);
  });
  await screen.findByRole("button", { name: "95 people hit model provider errors" }, followup);
  expect(status().textContent).toContain("141 of the 226 failed runs were one issue: 95 people hit model provider errors.");
  await screen.findByText("Some runs had to wait in the last 30 days because every slot was busy, most recently Dec 12 at 10:59 AM.", {}, followup);
  expect(card("Running now").getByText("0").classList).toContain("text-placeholder");
});

it("uses spend to date before the third UTC day of the billing month", async () => {
  vi.mocked(Date.now).mockReturnValue(Date.UTC(2026, 11, 3) - 1);
  start("", (path, params) => {
    if (path === "billing" && params.has("detail")) return { monthSpendUsd: 200, monthlyCapUsd: 8000 };
  });
  await screen.findByRole("link", { name: "$200" }, followup);
  expect(status().textContent).toContain("Spend this month is $200 of your monthly cap of $8,000.");
});

it("shows spend to date and pace below 90% of the cap, with separate spend and billing links", async () => {
  start("", (path, params) => {
    if (path === "billing" && params.has("detail")) return { monthSpendUsd, monthlyCapUsd: 10000 };
  });
  const cap = await screen.findByRole("link", { name: "monthly cap" }, followup);
  expect(cap.getAttribute("href")).toBe("/console/settings/billing");
  expect(within(status()).getByRole("link", { name: monthSpend }).getAttribute("href")).toBe("/console/spend");
  expect(status().textContent).toContain(`Spend this month is ${monthSpend}, on pace for $7,939 of your monthly cap of $10,000.`);
});

it.each([7200, 8000])("includes the close-to-cap threshold at a pace of %i", async pace => {
  start("", (path, params) => {
    if (path === "billing" && params.has("detail")) return { monthSpendUsd: monthSpendUsd * pace / 7939, monthlyCapUsd: 8000 };
  });
  const cap = await screen.findByRole("link", { name: "monthly cap" }, followup);
  expect(cap.closest("p")!.textContent).toContain(`on pace for $${pace.toLocaleString("en-US")}, close to your monthly cap of $8,000.`);
});

it("stops after five pages of rate limits, hides minor issues and uses plain spend without a monthly cap", async () => {
  const requests = start("", (path, params) => {
    if (path === "admission-events") return admission([{ detail: "rate_limit" }], "next");
    if (path === "leading") return sqlPage([{ issue_key: "other/28", n: 28 }]);
    if (path === "billing" && params.has("detail")) return { monthlyCapUsd: 0 };
  });
  await screen.findByRole("link", { name: "$1,200.00" }, followup);
  await waitFor(() => expect(requests("admission-events")).toHaveLength(5), followup);
  expect(screen.queryByText("Raise your limit")).toBeNull();
  expect(status().textContent).not.toContain("failed runs were one issue");
  expect(status().textContent).toContain("Spend was $1,200.00 in the last 7 days.");
});

it("retries a failed current read and leaves the issue clause out on a warehouse error", async () => {
  let fail = true;
  start("", (path, params) => {
    if (path === "leading") return new Response(null, { status: 503 });
    if (path === "totals" && Number(params.get("since")) === query.since && fail) return new Response(null, { status: 500 });
  });
  const retry = await screen.findByRole("button", { name: "Try again" }, followup);
  expect(retry.closest("p")!.textContent).toBe("Couldn't load this summary. Try again");
  for (const title of metrics) {
    expect(card(title).queryByText("Couldn't load.")).toBeNull();
    expect(card(title).getByText("–")).toBeTruthy();
    expect(card(title).getByText("Last 7 days")).toBeTruthy();
    expect(cardElement(title).querySelector('[class~="h-[142px]"]')).toBeNull();
  }
  fail = false;
  fireEvent.click(retry);
  await screen.findByText(/Typical reply/, {}, followup);
  expect(status().textContent).not.toContain("failed runs were one issue");
});

it.each(["goals", "goal window"])("shows only a Goals error when the %s read fails", async read => {
  start("", (path, _, init) => {
    if (read === "goals" ? path === "goals" : path === "analytics/sql" && isGoalWindow(sqlRequest(init))) {
      return new Response(null, { status: 500 });
    }
  });
  await waitFor(() => expect(card("Goals reached").getByText("Couldn't load.")).toBeTruthy(), followup);
  expectEmptyChart("Goals reached", "–", "Couldn't load.");
  await screen.findByLabelText("Runs", {}, followup);
  expect(status().querySelector('a[href="/console/outcomes"]')).toBeNull();
});

it("withholds a partial aggregate without asking the start-time index", async () => {
  const requests = start("", path => {
    if (path === "totals") return { ...sqlPage([emptyTotals]), truncated: true };
  });
  await screen.findByText(/Couldn't load this summary/, {}, followup);
  expect(requests("runs/summary")).toHaveLength(0);
});

it("handles one person, no failures, no comparison and a forecast over the monthly cap", async () => {
  start("", (path, params) => {
    if (path === "billing" && params.has("detail")) return { monthSpendUsd, monthlyCapUsd: 7000 };
    if (path === "analytics/sql") return sqlPage([{ idx: 34, runs: 1, failed: 0, spend: 1200, failed_spend: 0, people: 1, reached: 0 }]);
    if (path === "goals") return { goals: [] };
    if (path === "duration") return sqlPage([]);
    if (path === "totals") return sqlPage([Number(params.get("until")) < midnight(8)
      ? emptyTotals : { ...emptyTotals, runs: 1, people: 1, spend: 1200 }]);
  });
  const link = await screen.findByText("1 run for 1 person", {}, followup);
  await screen.findByRole("link", { name: monthSpend }, followup);
  expect(link.closest("p")!.textContent).toBe(`1 run for 1 person in the last 7 days. None failed. Spend this month is ${monthSpend}, on pace for $7,939, over your monthly cap of $7,000.`);
  expect(card("Failed runs").queryByText(/person|people/)).toBeNull();
  await screen.findByLabelText("Spend", {}, followup);
  expect(card("Spend").queryByText("Spend on failed runs")).toBeNull();
});

it("caps waiting details at the oldest twelve and leaves the split unknown", async () => {
  const waiting = Array.from({ length: 13 }, (_, i) => ({
    ...agents[4], id: "waiting-" + i, updatedAt: now + i, latestRun: { ...agents[4].latestRun, at: midnight(10) + i },
  }));
  const requests = start("", path => {
    if (path === "agents") return index(waiting);
    if (path.startsWith("agents/waiting-")) return { id: path.slice(7), lastRun: {
      usage: {}, toolCalls: [], inputs: [{ kind: "approval", status: "pending" }],
    } };
  });
  await screen.findByText("6 slots free · No queue", {}, followup);
  expect(card("Waiting for an answer").getByText("13")).toBeTruthy();
  expect(cardElement("Waiting for an answer").textContent).not.toContain("approval");
  expect(waiting.map(row => requests("agents/" + row.id).length)).toEqual([...Array(12).fill(1), 0]);
});

it("shows the large-capacity meter and empty waiting copy, then holds neither value on an index error", async () => {
  let fail = false;
  start("", path => {
    if (path === "me") return { tenant: "test", tenantId: "test", name: "Maya", busyAgents: { active: 15, limit: 60, queued: 2 } };
    if (path === "agents") return fail ? new Response(null, { status: 500 }) : index([]);
  });
  const queued = await screen.findByText("2 queued", { selector: "a" }, followup);
  expect(queued.getAttribute("href")).toBe("/console/sessions?show=queued");
  expect(cardElement("Running now").contains(queued)).toBe(true);
  expect(queued.parentElement?.textContent).toBe("45 slots free · 2 queued");
  expect(queued.classList).toContain("text-foreground");
  expect(meter().querySelector<HTMLElement>(".bg-chart-1")?.style.width).toBe("25%");
  expect(card("Waiting for an answer").getByText("None right now")).toBeTruthy();
  expect(screen.queryByText(/Runs are waiting for a free slot now/)).toBeNull();
  fail = true;
  await act(() => refreshAgentIndex());
  for (const name of ["Running now", "Waiting for an answer"]) {
    expect(card(name).getByText("–")).toBeTruthy();
    expect(card(name).getByText("Couldn't load.")).toBeTruthy();
  }
});

it("opens Sessions and returns through Home with just the agent and range retained", async () => {
  start("&agent=support-agent&range=30d&day=2026-12-12");
  fireEvent.click(await screen.findByText("Running now", {}, followup));
  expect(location.pathname + location.search).toBe("/console/sessions?show=running");
  const home = screen.getByRole("link", { name: "Home" });
  expect(home.getAttribute("href")).toBe("/console/?range=30d&agent=support-agent");
  fireEvent.click(home);
  await screen.findByRole("heading", { name: "Sessions" }, followup);
  expect(linkFor("Runs").getAttribute("href")).toBe("/console/usage?range=30d&agent=support-agent");
  fireEvent.click(screen.getByRole("button", { name: /^Showing support-agent\s*, clear$/ }));
  await screen.findByText(/Typical reply/, {}, followup);
  expect(status().textContent).toContain("in the last 30 days");
  expect(status().textContent).not.toContain("support-agent spent");
  expect(home.getAttribute("href")).toBe("/console/?range=30d");
});

it("keeps the Home prompt and Connect dialog usable when Overview reads fail", async () => {
  start("", path => {
    if (path === "definitions" || path === "totals") return new Response(null, { status: 500 });
    if (path === "analytics/sql" || path === "issues") return new Response(null, { status: 503 });
  });
  await screen.findByText("Couldn't load this summary.", {}, followup);
  for (const title of metrics) expect(card(title).queryByText("Couldn't load.")).toBeNull();
  expect(screen.getByRole("button", { name: "Copy as prompt" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  const dialog = await screen.findByRole("dialog", { name: "Add camelRun to your coding tool" }, followup);
  expect(dialog.textContent).toContain("over the last 7 days (Dec 8–14, 2026), all agents. Summarize what my agents did");
});

it("makes the oldest waiting request a link that names the person, the ask and the wait", async () => {
  start("", path => {
    if (path.startsWith("agents/session-")) {
      return {
        id: path.slice("agents/".length),
        lastRun: { actor: "Clara Moss", toolCalls: [], usage: {}, inputs: [
          { status: "pending", kind: "approval", prompt: { summary: "$240.00 refund on order #51302" } },
        ] },
      };
    }
  });
  const link = await screen.findByRole("link", { name: /^Oldest: Clara Moss, \$240\.00 refund on order #51302, 2 days$/ }, followup);
  expect(link.getAttribute("href")).toMatch(/^\/console\/sessions\/session-\d+$/);
});
