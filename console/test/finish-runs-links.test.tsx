import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawerHost } from "@/components/obs/drawer-host";
import { api } from "@/lib/client/api";
import type { IssueGroupsQuery, SessionRun } from "@/lib/client/types";
import { waitForDrawerFocus } from "./drawer-fixtures";

// Isolate the shell's shared issue list. Keep the v3 HTTP client for locating the run,
// its session and conversation, and the separate step and error reads on finished runs.
vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  const { api, columns } = selectApi(true);
  const listIssueGroups = vi.fn(async ({ buckets, since, until }: IssueGroupsQuery) => ({
    truncated: false, freshnessLagMs: 0,
    groups: [{
      key: "timeout", source: "errors", layer: "tool", category: "timeout", toolName: "find_order", summary: "",
      firstSeen: since, lastSeen: until - 1, people: 2, errors: buckets.length, runs: buckets.length,
      failedRuns: buckets.length, finishedRuns: 0, daily: buckets.map(() => 1),
    }],
  }));
  return { columns, api: { ...api, listIssueGroups } };
});

const now = +new Date(2026, 11, 14, 13);
const startedAt = now - 3_600_000;
const endedAt = startedAt + 4000;
const sessionId = "ticket_32";
const session = "/console/v3/sessions/" + sessionId;
const title = "Can someone check my order?";
const transcript = "Earlier text in the conversation";
const transfer = (id: string) => ({ id, name: "transfer", ok: true, args: { queue: "support" } });
const toolCalls = [{ id: "lookup", name: "find_order", ok: false }, transfer("first"), transfer("last")];
const lookup = {
  call_id: "lookup", call_kind: "tool", tool_name: "find_order", started_at: new Date(startedAt).toISOString(),
  ok: true, cost_usd: .01, duration_ms: 1500, cost_status: "billed",
};

type RunRecord = Omit<SessionRun, "inputs" | "toolSteps"> & {
  agentId: string; agentName: string; inputs: []; toolCalls: SessionRun["toolSteps"];
};

function record(id: string): RunRecord {
  return {
    id, sessionId, agent: "support", agentId: "agent_1", agentName: "Support", actor: "Alex",
    startedAt, endedAt, status: "completed", title, handedOff: false, historyAfter: 0,
    inputs: [], toolCalls: [], usage: { costUsd: .02, inputTokens: 20, outputTokens: 10, vmMs: 0 },
    text: "Let me check.", idempotencyKey: null, output: null, batchedInto: null, filesChanged: [], error: null,
  };
}

beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(now); });
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});
afterAll(waitForDrawerFocus);

type Options = {
  flatErrorOnce?: 404 | 503; analytics?: "down" | "empty" | "match"; indexedOnly?: boolean;
  steps?: unknown[]; stepsErrorOnce?: 500 | 503; issueKeys?: string[]; message?: string | null; onSession?: boolean;
};

// Unique IDs keep a prior SQL match out of the next pasted link's known-run cache.
function open(run: RunRecord, options: Options = {}) {
  const { analytics, indexedOnly, steps = [], issueKeys = [], message = transcript, onSession } = options;
  let { flatErrorOnce, stepsErrorOnce } = options;
  const requests: string[] = [];
  const flat = "/console/v3/runs/" + run.id;
  const nested = session + "/runs/" + run.id;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url, location.origin);
    if (pathname === "/console/v3/analytics/sql") {
      const { sql } = JSON.parse(String(init.body));
      requests.push(sql);
      if (analytics === "down") return Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 });
      const table = sql.match(/FROM (\w+)/)[1];
      let rows: unknown[] = [];
      if (table === "runs" && analytics === "match") {
        rows = sql.includes("COUNT(*)") ? [{ status: "completed", agent: run.agent, runs: 1 }] : [{
          run_id: run.id, session_id: sessionId, agent: run.agent, actor: run.actor, status: run.status,
          ts: new Date(endedAt).toISOString(), duration_ms: endedAt - startedAt, cost_usd: .02,
        }];
      }
      if (table === "calls" && sql.startsWith("SELECT *")) {
        if (stepsErrorOnce) {
          const status = stepsErrorOnce;
          stepsErrorOnce = undefined;
          const code = status === 503 ? "analytics_backend_unavailable" : "internal_error";
          return Response.json({ error: { code } }, { status });
        }
        rows = steps;
      }
      if (table === "errors") rows = issueKeys.map(issue_key => ({ issue_key, ts: new Date(startedAt).toISOString() }));
      return Response.json({ scope: { tables: [table] }, coverage: {}, columns: [], rows });
    }
    requests.push(init.method + " " + pathname);
    if (pathname === "/console/v3/me") return Response.json({ name: "Maya" });
    if (pathname === flat && flatErrorOnce) {
      const status = flatErrorOnce;
      flatErrorOnce = undefined;
      const code = status === 404 ? "run_not_found" : "unavailable";
      return Response.json({ error: { code } }, { status });
    }
    if (pathname === flat && indexedOnly) return Response.json({
      id: run.id, sessionId, agent: run.agent, actor: run.actor, status: run.status, title: run.title,
      startedAt, endedAt, indexedOnly: true, sessionDeleted: true, ...run.usage,
    });
    if (pathname === flat || pathname === nested) return Response.json(run);
    if (pathname === session) return Response.json({ id: sessionId, agent: run.agent, state: "idle", lastRun: run });
    if (pathname === session + "/history") return Response.json({
      messages: message ? [
        { seq: 1, role: "user", runId: run.id, content: { text: message } },
        { seq: 2, role: "assistant", runId: run.id, content: { toolCalls: run.toolCalls } },
      ] : [], nextAfter: null,
    });
    throw new Error("Unexpected request " + url);
  });
  const path = onSession ? "/console/sessions/" + sessionId : "/console/issues";
  history.replaceState({ consoleIndex: 0 }, "", path + "?run=" + run.id);
  render(<DrawerHost />);
  return { requests, flat: "GET " + flat, nested: "GET " + nested };
}

it("opens a pasted live run by ID without SQL and prefers its title to the transcript", async () => {
  const { requests, flat, nested } = open({ ...record("live"), status: "running", endedAt: undefined });
  await screen.findByRole("dialog", { name: title });
  expect(screen.getByRole("heading", { name: title }).textContent).toBe(`“${title}”`);
  expect(requests).toContain(flat);
  expect(requests).toContain("GET " + session + "/history");
  expect(requests).not.toContain(nested);
  expect(requests.filter(r => r.startsWith("SELECT"))).toEqual([]);
});

it("opens a finished run while analytics is down without asking SQL for its session", async () => {
  const { requests, flat, nested } = open({ ...record("outage"), title: null }, { analytics: "down" });
  await screen.findByRole("dialog", { name: transcript });
  await screen.findByText(/Step times and costs aren't available/);
  expect(requests).toContain(flat);
  expect(requests).not.toContain(nested);
  expect(requests.some(r => r.includes("FROM runs"))).toBe(false);
  expect(screen.getByRole("link", { name: "Open session" }).getAttribute("href")).toBe("/console/sessions/ticket_32#outage");
});

it("falls back after a flat 404, then reads the session returned by SQL", async () => {
  const { requests, flat, nested } = open(record("fallback"), { flatErrorOnce: 404, analytics: "match" });
  await screen.findByRole("dialog", { name: title });
  const lookup = requests.findIndex(r => r.includes("FROM runs WHERE run_id IN ('fallback')"));
  expect(requests.indexOf(flat)).toBeGreaterThanOrEqual(0);
  expect(lookup).toBeGreaterThan(requests.indexOf(flat));
  expect(requests.indexOf(nested)).toBeGreaterThan(lookup);
});

it("retries both failed reads and opens the pasted link when only the flat read recovers", async () => {
  const { requests, flat, nested } = open(record("retry"), { flatErrorOnce: 503, analytics: "down" });
  await screen.findByRole("dialog", { name: "Couldn't load this run" });
  expect(requests).toContain(flat);
  expect(requests.some(r => r.includes("FROM runs"))).toBe(true);
  const before = requests.length;
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("dialog", { name: title });
  const retry = requests.slice(before);
  expect(retry).toContain(flat);
  expect(retry.some(r => r.includes("FROM runs"))).toBe(true);
  expect(requests).not.toContain(nested);
});

it.each(["empty", "down"] as const)("reports a missing run and retries both lookups after a 404 with analytics %s", async analytics => {
  const id = "missing_" + analytics;
  const { requests, flat, nested } = open(record(id), { flatErrorOnce: 404, analytics });
  await screen.findByRole("dialog", { name: "Run not found" });
  expect(screen.getByText(id, { selector: "code" }).closest("p")?.textContent)
    .toBe(`No run has the ID ${id}. Check the link: a run that just started can take a moment to show up.`);
  expect(requests.some(r => r.includes("FROM runs"))).toBe(true);
  const before = requests.length;
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("dialog", { name: title });
  expect(requests.slice(before)).toContain(flat);
  expect(requests.slice(before).some(r => r.includes("FROM runs"))).toBe(true);
  expect(requests).not.toContain(nested);
});

it.each([
  { day: 15, age: 1, issueKeys: ["timeout", "timeout", "unknown"], days: 7 },
  { day: 16, age: 9, issueKeys: ["timeout"], days: 30 },
  { day: 17, age: 9, issueKeys: [], days: 7 },
])("uses $days days for a run $age days ago with issue keys $issueKeys", async ({ day, age, issueKeys, days }) => {
  // Each day has a fresh issue cache, so an unnecessary read is visible. A run without issues reads none.
  vi.mocked(Date.now).mockReturnValue(+new Date(2026, 11, day, 13));
  const start = +new Date(2026, 11, day - age, 12);
  open({ ...record("issues_" + day), startedAt: start, endedAt: start + 4000 }, { issueKeys });
  await screen.findByRole("dialog", { name: title });
  if (issueKeys.length) {
    const name = `Part of: 2 people hit find_order timeouts ${days} runs in the last ${days} days`;
    await screen.findByRole("button", { name });
    expect(screen.getAllByRole("button", { name: /^Part of/ })).toHaveLength(new Set(issueKeys).size);
    if (issueKeys.includes("unknown")) expect(screen.getByRole("button", { name: "Part of an issue" })).toBeTruthy();
  } else {
    expect(screen.queryByRole("button", { name: /^Part of/ })).toBeNull();
  }
  const ranges = vi.mocked(api.listIssueGroups).mock.calls.map(([query]) => query.buckets.length);
  expect(ranges).toEqual(issueKeys.length ? [days] : []);
});

it("looks a run up by its ID over a session page and names a run with no message by its person", async () => {
  // Quick find can open another session's run over this one, so the session in the URL isn't taken as the run's.
  const { requests, flat, nested } = open({ ...record("known"), title: null }, { message: null, onSession: true });
  await screen.findByRole("dialog", { name: "Run for Alex" });
  expect(requests).toContain(flat);
  expect(requests).not.toContain(nested);
  expect(requests.some(r => r.includes("FROM runs"))).toBe(false);
});

it("shows a schedule's unquoted prompt in the heading and the first step without a person's name", async () => {
  const prompt = "Prepare the weekly sales report.";
  open({ ...record("schedule"), actor: "", title: prompt }, { message: prompt });
  expect((await screen.findByRole("heading", { name: prompt })).textContent).toBe(prompt);
  const steps = within(screen.getByRole("region", { name: "Steps" }));
  await steps.findByText(prompt);
  expect(steps.getAllByRole("listitem")[0].textContent).toBe("Prompt" + prompt);
});

it("cuts the heading at a whole word, drops the trailing comma and keeps the full message in Steps", async () => {
  const prefix = "Please resend the order confirmation and a copy of the original receipt for my records";
  const message = prefix + ", including the tax breakdown.";
  open({ ...record("long_title"), title: message }, { message });
  const heading = await screen.findByRole("heading", { name: prefix + "…" });
  expect(heading.textContent).toBe(`“${prefix}…”`);
  await within(screen.getByRole("region", { name: "Steps" })).findByText(`“${message}”`);
});

it("names a failed tool from analytics when the pasted run has no tool steps", async () => {
  open(record("failed_tool"), { steps: [{ ...lookup, ok: false, error_category: "timeout" }] });
  await screen.findByText("Took");
  const status = screen.getByRole("heading", { name: title }).previousElementSibling!;
  expect(status.textContent).toBe("Completed·find_order failed along the way");
  expect(status.querySelector("code")?.textContent).toBe("find_order");
});

it.each([["first", 0], ["unknown", 1]] as const)("marks and opens only the handoff step for call ID %s", async (callId, index) => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  open({
    ...record("handoff_" + callId), toolCalls, handedOff: true, handoff: { tool: "transfer", callId, at: endedAt },
  });
  const drawer = within(await screen.findByRole("dialog", { name: title }));
  const mark = drawer.getByText("Handed off").querySelector('[aria-hidden="true"]')!;
  expect(mark.className).toContain("linear-gradient");
  expect(mark.className).toContain("50%");
  expect(mark.className).toContain("_1px_");
  const status = drawer.getByRole("heading", { name: title }).previousElementSibling!;
  expect(status.textContent).toBe("Handed off·find_order failed before the handoff");
  expect(status.querySelector("code")?.textContent).toBe("find_order");
  const steps = within(drawer.getByRole("region", { name: "Steps" }));
  const note = steps.getByRole("heading", { name: "Steps" }).nextElementSibling!;
  expect(note.textContent).toBe("Ended by handing off to your team with transfer");
  expect(note.querySelector("code")?.textContent).toBe("transfer");
  const transfers = await steps.findAllByRole("button", { name: /^Tool transfer/ });
  expect(transfers).toHaveLength(2);
  const marked = steps.getAllByRole("listitem").filter(row => row.querySelector('[class*="linear-gradient"]'));
  expect(marked).toEqual([transfers[index].closest("li")]);
  expect(steps.getByRole("button", { name: /^Tool transfer/, expanded: true })).toBe(transfers[index]);
  await user.click(drawer.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("say why it handed off, whether it should have, and what it cost."));
});

const gone = "Its conversation is gone, usually because its session was deleted.";
const retainedSteps = gone + " Steps, times and costs come from analytics.";

it("explains what remains without a Steps section when analytics has no steps for an indexed run", async () => {
  const { requests } = open(record("deleted"), { indexedOnly: true });
  await screen.findByRole("dialog", { name: title });
  await screen.findByText(gone + " Analytics has no steps for it either.");
  const copy = screen.getByRole("button", { name: "Copy as prompt" });
  expect(copy.nextElementSibling?.textContent).toBe("Its conversation is gone");
  expect(screen.queryByRole("heading", { name: "Steps" })).toBeNull();
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.queryByText("Took")).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Open session" })).toBeNull();
  expect(requests.filter(r => r.includes("/sessions/"))).toEqual([]);
});

it.each([
  [503, "Its steps come from analytics, which isn't available right now."],
  [500, "Its steps couldn't load."],
] as const)("retries indexed steps after a %i without requesting the deleted session", async (status, note) => {
  const { requests } = open(record("steps_" + status), { indexedOnly: true, stepsErrorOnce: status, steps: [lookup] });
  await screen.findByText(gone + " " + note);
  expect(screen.queryByRole("heading", { name: "Steps" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText(retainedSteps);
  expect(within(screen.getByRole("region", { name: "Steps" })).getByText("find_order")).toBeTruthy();
  expect(requests.filter(r => r.includes("/sessions/"))).toEqual([]);
});

it("shows retained analytics steps for an indexed run and falls back to its agent and time", async () => {
  const { requests } = open({ ...record("retained"), actor: "", title: null }, {
    indexedOnly: true, steps: [lookup],
  });
  await screen.findByRole("dialog", { name: "Run on support, Today, 12:00 PM" });
  await screen.findByText(retainedSteps);
  expect(screen.getByText("Its conversation is gone")).toBeTruthy();
  expect(screen.getByText("find_order")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Open session" })).toBeNull();
  expect(requests.filter(r => r.includes("/sessions/"))).toEqual([]);
});
