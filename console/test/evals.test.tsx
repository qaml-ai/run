import "./use-old-console";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { routeFor } from "@/lib/nav";
import { EvalsPage, SuggestedEvals } from "@/pages/evals";
import { json } from "./agent-fixtures";

const api = "/console/v2/evals/suggestions";
const prompt = "Was the order refunded?";
const summary = {
  id: "sg_1", lifecycle: "Draft", direction: "prevent", sampleSize: 2, reason: "Lookup failed", exampleRunId: "run_1", revision: 2,
  summary: "Replay agt_1 / run_1 / turn 1 · lookup (failed), not_contains", defaultSlug: "suggested-agt_1",
};
const source = { agentId: "agt_1", runId: "run_1", turn: 1 };
const evidence = [
  { ...source, url: "/console/agents/agt_1/runs?run=run_1&turn=1", responses: 2, outputTokens: 127 },
  { agentId: "agt_2", runId: "run_2", turn: 3, url: "https://example.org/console/agents/agt_2/runs?run=run_2", responses: 4, outputTokens: 98 },
];
const coverage = { since: 1, until: 2, scanned: 5, analyzed: 4, issues: "unavailable", truncated: true };
const proposal = {
  id: "case_1", input: { prompt }, source,
  graders: [{ type: "tool_call", name: "lookup", status: "failed" }, { type: "not_contains", value: "Refunded" }],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

function serve(target: { agent?: string; definitionSlug?: string }, stale = false, examples = evidence) {
  let available = false;
  const writes: unknown[] = [];
  const list = api + "?" + new URLSearchParams(target);
  const item = api + "/" + summary.id;
  const draft = { ...summary, target, case: proposal, state: "draft", coverage, evidence: examples };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === "GET") {
      if (path === list) return json({ suggestions: available ? [{ ...summary, target }] : [] });
      if (path === item) return json(draft);
      if (path === "/console/v2/evals/sets") return json({ sets: [{ slug: "refunds", version: 5, caseCount: 3 }] });
      if (path === "/console/v2/agents/agt_1/runs/run_1?include=replayPoints") {
        return json({ replayPoints: [{ turn: 1, atSeq: 1, after: "User input" }, { turn: 2, atSeq: 3, after: "lookup" }] });
      }
    } else {
      const body = JSON.parse(String(init.body));
      writes.push([init.method, path, body]);
      if (path === api) {
        available = true;
        return json({ coverage, created: 1 });
      }
      if (path === item) return json({ ...draft, revision: 3, case: body.case });
      if (stale) return new Response(JSON.stringify({ error: "Stale version" }), { status: 409 });
      available = false;
      if (path === item + "/accept") return json({ accepted: { slug: body.slug ?? summary.defaultSlug, version: 6 } });
      if (path === item + "/dismiss") return json({ state: "dismissed" });
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  return writes;
}

it("shows the replay and grader and accepts from the inbox with only the displayed revision", async () => {
  const writes = serve({ agent: "agt_1" });
  render(<SuggestedEvals agent="agt_1" />);
  await screen.findByText("No drafts to review");
  fireEvent.click(screen.getByText("Suggest evals"));
  await screen.findByText(`Prevent · ${summary.summary}`);
  expect(screen.getByText("Draft")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Accept Lookup failed" }));
  await screen.findByText(`Added the case to ${summary.defaultSlug} v6.`);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  await screen.findByText(`Test ${summary.defaultSlug} v6`);
  expect(fetch).not.toHaveBeenCalledWith(api + "/sg_1", expect.anything());
  expect(fetch).not.toHaveBeenCalledWith("/console/v2/evals/sets", expect.anything());
  expect(writes.at(-1)).toEqual(["POST", api + "/sg_1/accept", { revision: 2 }]);
});

it("opens the turn and grader editor and keeps the default destination optional", async () => {
  const writes = serve({ agent: "agt_1" });
  render(<SuggestedEvals agent="agt_1" />);
  await screen.findByText("No drafts to review");
  fireEvent.click(screen.getByText("Suggest evals"));
  fireEvent.click(await screen.findByRole("button", { name: "Edit Lookup failed" }));
  await screen.findByText(summary.summary);
  await screen.findByLabelText("Start at");
  expect(JSON.parse((screen.getByLabelText("Graders (JSON)") as HTMLTextAreaElement).value).graders).toEqual(proposal.graders);
  fireEvent.click(screen.getByText("Accept case"));
  await screen.findByText(`Added the case to ${summary.defaultSlug} v6.`);
  expect(writes.at(-1)).toEqual(["POST", api + "/sg_1/accept", { revision: 2 }]);
});

it("only scans on request and accepts the saved edit at the reviewed draft and set versions", async () => {
  expect(routeFor("agents/agt_1/evals").tab).toBe("evals");
  const writes = serve({ agent: "agt_1" });
  render(<SuggestedEvals agent="agt_1" />);
  await screen.findByText("No drafts to review");
  expect(writes).toEqual([]);
  fireEvent.change(screen.getByLabelText(/^Agent goal/), { target: { value: "Check orders" } });
  fireEvent.click(screen.getByText("Suggest evals"));
  fireEvent.click(await screen.findByRole("button", { name: "Review Lookup failed" }));
  expect((await screen.findByRole("link", { name: /run_1/ })).getAttribute("href")).toBe(evidence[0].url);
  expect(screen.getByText(/127 output tokens/)).toBeTruthy();
  expect(screen.getByText(/^Analyzed 4 of 5 runs/).textContent).toContain("Partial sample · Issues unavailable");
  const input = { prompt: "Check my order" };
  const graders = [{ type: "contains", value: "unknown" }];
  fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: input.prompt } });
  fireEvent.change(screen.getByLabelText("Graders (JSON)"), { target: { value: JSON.stringify({ graders }) } });
  expect(screen.queryByText("Accept case")).toBeNull();
  expect(screen.queryByLabelText("Add to eval set")).toBeNull();
  fireEvent.click(screen.getByText("Save"));
  await screen.findByText("Draft saved.");
  await userEvent.click(await screen.findByLabelText("Add to eval set"));
  await userEvent.click(await screen.findByRole("option", { name: /refunds · v5/ }));
  fireEvent.click(screen.getByText("Accept case"));
  await screen.findByText("Added the case to refunds v6.");
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  await screen.findByText("Test refunds v6");
  expect(writes).toEqual([
    ["POST", api, { agent: "agt_1", goal: "Check orders" }],
    ["PUT", api + "/sg_1", { revision: 2, case: { ...proposal, input, graders } }],
    ["POST", api + "/sg_1/accept", { revision: 3, slug: "refunds", expectedVersion: 5 }],
  ]);
});

it("lets reviewers save a later turn of the source run before accepting", async () => {
  const url = "/console/agents/agt_1/runs?run=run_1&issueAt=500&call=tc";
  const writes = serve({ agent: "agt_1" }, false, [{ ...evidence[0], url }, evidence[1]]);
  render(<SuggestedEvals agent="agt_1" />);
  await screen.findByText("No drafts to review");
  fireEvent.click(screen.getByText("Suggest evals"));
  fireEvent.click(await screen.findByText("Lookup failed"));
  expect((await screen.findByRole("link", { name: /run_1.*View failure/ })).getAttribute("href")).toBe(url);
  await userEvent.click(await screen.findByLabelText("Start at"));
  await userEvent.click(await screen.findByRole("option", { name: /Turn 2 · after lookup/ }));
  expect(screen.getByRole("link", { name: /run_1.*Replay from turn 2/ }).getAttribute("href")).toBe("/console/agents/agt_1/runs?run=run_1&turn=2");
  expect(screen.getByRole("link", { name: /run_2.*Turn 3/ }).getAttribute("href")).toBe(evidence[1].url + "&turn=3");
  expect(screen.getByText(/Only calls from turn 2 onward count/)).toBeTruthy();
  expect(screen.queryByText("Accept case")).toBeNull();
  expect(screen.queryByLabelText("Add to eval set")).toBeNull();
  fireEvent.click(screen.getByText("Save"));
  await screen.findByText("Draft saved.");
  expect(writes.at(-1)).toEqual(["PUT", api + "/sg_1", {
    revision: 2, case: { ...proposal, source: { ...source, turn: 2 } },
  }]);
  fireEvent.change(screen.getByLabelText("New set name"), { target: { value: "later" } });
  fireEvent.click(screen.getByText("Accept case"));
  await screen.findByText("Added the case to later v6.");
  expect(writes.at(-1)).toEqual(["POST", api + "/sg_1/accept", { revision: 3, slug: "later", expectedVersion: 0 }]);
});

it("starts variants on the reviewed set version and separates diverged trials from grades and source errors", async () => {
  history.replaceState(null, "", "/console/evals?set=refunds");
  const set = { lifecycle: "Tested", slug: "refunds", version: 5, cases: [proposal, { ...proposal, id: "plain", source: undefined }] };
  const writes: unknown[] = [];
  const variants = [{ name: "base", config: {} }, { name: "new", config: { instructions: "Verify first" } }];
  const run = { lifecycle: "Draft", id: "evr_1", evalSet: set.slug, evalSetVersion: set.version, variants, status: "completed_with_errors",
    spend: { totalUsd: 0.04 }, createdAt: 100, summary: [
      { name: "base", passed: 2, failed: 0, diverged: 0, runErrors: 0, graderErrors: 0, skipped: 0 },
      { name: "new", passed: 0, failed: 0, diverged: 1, runErrors: 1, graderErrors: 0, skipped: 0 },
    ] };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/console/v2/evals/sets") return json({ sets: [set] });
    if (path === "/console/v2/evals/sets/refunds") return json(set);
    if (path === "/console/v2/evals/runs?evalSet=refunds") return json({ runs: [run] });
    if (path === "/console/v2/evals/runs" && init.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      return json(run);
    }
    if (path.startsWith("/console/v2/evals/runs/evr_1")) return json({ ...run, results: [
      { caseId: "case_1", variant: "new", trial: 1, source, status: "diverged", graders: [],
        replay: { calls: ["search"], divergence: { turn: 2, expected: ["lookup"], actual: ["search"] } } },
      { caseId: "bad_answer", variant: "new", trial: 1, source, status: "fail", graders: [], replay: { calls: ["lookup"], lastTurn: 3 } },
      { caseId: "forbidden", variant: "new", trial: 1, source, status: "fail", replay: { calls: ["read", "lookup"], lastTurn: 3 },
        graders: [{ id: "no_lookup", type: "tool_call", status: "fail", required: true, turn: 2 }] },
      { caseId: "missing", variant: "new", trial: 1, source, status: "run_error", graders: [], error: { message: "Source unavailable" } },
    ] });
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  render(<EvalsPage />);
  expect((await screen.findByRole("link", { name: "run_1" })).getAttribute("href")).toBe(evidence[0].url);
  expect(screen.getByText(/Replay from turn 1/)).toBeTruthy();
  expect(screen.getByText("Prompt only")).toBeTruthy();
  expect(screen.getByText("plain · Tested")).toBeTruthy();
  expect(writes).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  fireEvent.change(await screen.findByLabelText("Variants (JSON)"), { target: { value: JSON.stringify(variants) } });
  fireEvent.change(screen.getByLabelText("Total budget (USD)"), { target: { value: "0.5" } });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Test" }));
  await screen.findByText(/Turn 2 had no match.*lookup.*search/);
  expect(screen.getAllByRole("link", { name: "run_1" }).map(link => link.getAttribute("href"))).toEqual([
    "/console/agents/agt_1/runs?run=run_1&turn=2", "/console/agents/agt_1/runs?run=run_1&turn=3",
    "/console/agents/agt_1/runs?run=run_1&turn=2", evidence[0].url,
  ]);
  expect(screen.getByText(/0 passed · 0 failed · 1 diverged · 1 error/)).toBeTruthy();
  expect(screen.getByText("Source unavailable")).toBeTruthy();
  expect(writes).toEqual([{ evalSet: "refunds", version: 5, variants, trials: 1, budget: { maxSpendUsd: 0.5 } }]);
});

it("shows a stored rollout error on an eval as a neutral status", async () => {
  history.replaceState(null, "", "/console/evals?set=refunds&run=evr_old");
  const set = { slug: "refunds", version: 5 };
  vi.stubGlobal("fetch", async (path: string) => path.endsWith("/sets") ? json({ sets: [set] }) : json({
    id: "evr_old", evalSet: set.slug, evalSetVersion: set.version, status: "failed", summary: [], spend: { totalUsd: 0 },
    error: { code: "agent_update_pending", message: "Old agent" },
  }));
  render(<EvalsPage />);
  expect((await screen.findByText(/Updating, back in a minute/)).getAttribute("role")).toBe("status");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/evr_old.*failed/)).toBeTruthy();
});

it("keeps a paid start ready for manual retry during an update", async () => {
  history.replaceState(null, "", "/console/evals?set=refunds");
  const set = { slug: "refunds", version: 5, cases: [proposal] };
  const start = vi.fn(() => Response.json({ error: { code: "do_update_pending" } }, { status: 503 }));
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (init.method === "POST") return start();
    if (path.endsWith("/sets")) return json({ sets: [set] });
    return json(path.endsWith("/refunds") ? set : { runs: [] });
  });
  render(<EvalsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Test" }));
  fireEvent.change(await screen.findByLabelText("Total budget (USD)"), { target: { value: "0.5" } });
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Test" }));
  expect((await screen.findByText(/Updating, back in a minute/)).getAttribute("role")).toBe("status");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(start).toHaveBeenCalledTimes(1);
  expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Test" }).disabled).toBe(false);
});

it("confirms dismissal of a definition draft and refreshes the list", async () => {
  expect(routeFor("evals").page).toBe("evals");
  history.replaceState(null, "", "/console/evals?definitionSlug=help");
  const writes = serve({ definitionSlug: "help" });
  render(<EvalsPage />);
  await screen.findByText("No drafts to review");
  fireEvent.click(screen.getByText("Suggest evals"));
  fireEvent.click(await screen.findByText("Lookup failed"));
  fireEvent.click(await screen.findByText("Dismiss"));
  expect(writes).toHaveLength(1);
  fireEvent.click(await screen.findByText("Dismiss draft"));
  await screen.findByText("Draft dismissed.");
  await screen.findByText("No drafts to review");
  expect(writes).toEqual([
    ["POST", api, { definitionSlug: "help" }],
    ["POST", api + "/sg_1/dismiss", { revision: 2 }],
  ]);
});

it("sends version zero for a new set and leaves a conflicting draft open for review", async () => {
  const writes = serve({ agent: "agt_1" }, true);
  render(<SuggestedEvals agent="agt_1" />);
  await screen.findByText("No drafts to review");
  fireEvent.click(screen.getByText("Suggest evals"));
  fireEvent.click(await screen.findByText("Lookup failed"));
  fireEvent.change(await screen.findByLabelText("New set name"), { target: { value: "fresh" } });
  fireEvent.click(screen.getByText("Accept case"));
  await screen.findByText(/Stale version/);
  expect(screen.getByDisplayValue(prompt)).toBeTruthy();
  expect(writes.at(-1)).toEqual(["POST", api + "/sg_1/accept", { revision: 2, slug: "fresh", expectedVersion: 0 }]);
});

it("plans from a pasted change and copies only the returned breakdown", async () => {
  const user = userEvent.setup();
  const change = { id: "chg_1", target: { agent: "desk" }, patch: { instructions: "Private" } };
  const plan = { id: change.id, target: change.target, chunks: [{
    id: "instructions", paths: ["/instructions"], scope: "Update instructions.", dependsOn: [],
    modelClass: "fast-small", deliverable: "patch plus eval run ID",
    acceptance: { evalSet: "support", version: 2, caseIds: ["refund"], check: "No regression on protected cases." },
  }] };
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === "GET") return json({ suggestions: [] });
    writes.push([path, JSON.parse(String(init.body))]);
    return json(plan);
  }));
  render(<EvalsPage />);
  await user.click(screen.getByText("Plan parallel work"));
  fireEvent.change(screen.getByLabelText("Proposed change (JSON)"), { target: { value: JSON.stringify({ ...change, evidence: "omit" }) } });
  await user.type(screen.getByLabelText("Eval set"), "support");
  await user.type(screen.getByLabelText("Version"), "2");
  await user.type(screen.getByLabelText("Case IDs"), "refund");
  await user.click(screen.getByText("Create breakdown"));
  await screen.findByText("/instructions");
  expect(writes).toEqual([["/console/v2/evals/work-breakdown", { ...change, evalSet: "support", version: 2, caseIds: ["refund"] }]]);
  await user.click(screen.getByText("Copy as JSON"));
  expect(JSON.parse(await navigator.clipboard.readText())).toEqual(plan);
  await user.clear(screen.getByLabelText("Version"));
  expect(screen.queryByText("/instructions")).toBeNull();
});

const changes = "/console/v2/improvements";
const item = changes + "/chg_1";
const suggestion = {
  id: "chg_1", kind: "instructions", state: "draft", lifecycle: "Draft", revision: 1, configHash: "hash",
  reason: "Order lookup failed", risk: "Extra questions", benefit: "Fewer unsupported claims",
  patch: { instructions: "Verify the order first." },
  evidence: [{ ...evidence[0], suggestionId: "sg_1", accepted: { slug: "refunds", version: 5, caseId: "sg_1" } }],
};
const result = {
  status: "completed", evalSet: "refunds", version: 5, canApply: true,
  ranking: [{
    name: "chg_1", verdict: "inconclusive", passed: 2, planned: 2, diverged: 0, errored: 0, skipped: 0,
    lift: 0.5, protectedRegressions: [], costUsd: 0.02, latencyMs: 40,
  }],
  experimentDraft: { evalRunId: "evr_1", control: {}, candidate: suggestion.patch },
};

it("requires explicit generation, testing and confirmed apply of the reviewed revision and eval run", async () => {
  const writes: unknown[] = [];
  const target = { agent: "agt_1" };
  let draft = { ...suggestion, target };
  const other = { ...draft, id: "chg_2", kind: "model", reason: "Repeated failure" };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === "GET") {
      if (path === api + "?agent=agt_1") return json({ suggestions: [] });
      if (path === changes + "?agent=agt_1") return json({ improvements: writes.length ? [draft, other] : [] });
      if (path === item) return json(writes.length < 3 ? draft : { ...draft, lifecycle: "Tested", confirmation: "review-3", revision: 3, evalRunId: "evr_1", result });
      if (path === api + "/sg_1") return json({ summary: summary.summary, case: proposal });
      if (path === "/console/v2/evals/sets") return json({ sets: [{ slug: "refunds", version: 5, caseCount: 2 }] });
    } else {
      const body = JSON.parse(String(init.body));
      writes.push([init.method, path, body]);
      if (path === changes + "/generate") return json({ coverage, created: 2 });
      if (path === item + "/save") {
        draft = { ...draft, patch: body.patch, revision: 2 };
        return json(draft);
      }
      if (path === item + "/test") return json({ ...draft, revision: 3, evalRunId: "evr_1", result: { ...result, status: "queued", canApply: false, ranking: [] } });
      if (path === item + "/apply") return new Response(JSON.stringify({ error: "Configuration changed" }), { status: 409 });
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  history.replaceState(null, "", "/console/agents/agt_1/evals");
  render(<SuggestedEvals {...target} />);
  fireEvent.click(await screen.findByText("Improve"));
  await screen.findByText("No changes to review");
  expect(writes).toEqual([]);
  fireEvent.click(screen.getByText("Suggest changes"));
  fireEvent.click(await screen.findByText("Order lookup failed"));
  expect((await screen.findByRole("link", { name: "Run run_1" })).getAttribute("href")).toBe(evidence[0].url);
  expect(screen.getByText(/Accepted in refunds v5/)).toBeTruthy();
  fireEvent.click(screen.getByText(/Suggested eval · sg_1/));
  await screen.findByText(summary.summary);
  await screen.findByText(/Was the order refunded/);
  expect(screen.queryByText("Apply")).toBeNull();
  const patch = { instructions: "Explain a failed order lookup." };
  fireEvent.change(screen.getByLabelText("Proposed patch (JSON)"), { target: { value: JSON.stringify(patch) } });
  expect(screen.queryByText("Test")).toBeNull();
  fireEvent.click(screen.getByText("Save"));
  await userEvent.click(await screen.findByLabelText("Test against the unchanged configuration"));
  await userEvent.click(await screen.findByRole("option", { name: /refunds · v5/ }));
  fireEvent.click(screen.getByText("Compare other changes"));
  await userEvent.click(await screen.findByRole("checkbox", { name: /Repeated failure/ }));
  fireEvent.change(screen.getByLabelText("Total budget (USD)"), { target: { value: "2" } });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    fireEvent.click(screen.getByText("Test"));
    await screen.findByText("refunds v5 · queued");
    expect(screen.queryByText("Apply")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(3000));
  } finally {
    vi.useRealTimers();
  }
  await screen.findByText("This change · inconclusive");
  expect(screen.getByText("Live A/B draft")).toBeTruthy();
  fireEvent.click(screen.getByText("Live A/B draft"));
  fireEvent.click(await screen.findByText("New experiment"));
  const candidate = await screen.findByLabelText("Candidate changes (JSON)") as HTMLTextAreaElement;
  expect(JSON.parse(candidate.value)).toEqual(patch);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByText("Apply"));
  expect(writes).toHaveLength(3);
  const dialog = within(await screen.findByRole("alertdialog"));
  expect(dialog.getByText(/Apply for agent agt_1/)).toBeTruthy();
  expect(dialog.getByText(/all users of this agent/)).toBeTruthy();
  expect(dialog.getByText(/Explain a failed order lookup/)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Apply" }));
  await screen.findByText(/Configuration changed/);
  expect(writes).toEqual([
    ["POST", changes + "/generate", target],
    ["POST", item + "/save", { revision: 1, patch }],
    ["POST", item + "/test", { revision: 2, evalSet: "refunds", version: 5, trials: 1, budget: { maxSpendUsd: 2 }, others: [{ id: "chg_2", revision: 1 }] }],
    ["POST", item + "/apply", { revision: 3, evalRunId: "evr_1", confirm: "review-3" }],
  ]);
});

it("shows protected regressions and dismisses a definition change without offering apply", async () => {
  const writes: unknown[] = [];
  const draft = {
    ...suggestion, target: { definitionSlug: "shop" }, evalRunId: "evr_1", confirmation: "protected-test",
    result: { ...result, canApply: false, ranking: [{ ...result.ranking[0], verdict: "regressed", protectedRegressions: ["good-order"] }] },
  };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === changes + "?definitionSlug=shop") return json({ improvements: writes.length ? [] : [draft] });
    if (path === item) return json(draft);
    if (path === "/console/v2/evals/sets") return json({ sets: [] });
    if (path === item + "/dismiss") {
      writes.push([init.method, path, JSON.parse(String(init.body))]);
      return json({ ...draft, state: "dismissed" });
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  history.replaceState(null, "", "/console/evals?definitionSlug=shop&view=improve");
  render(<EvalsPage />);
  fireEvent.click(await screen.findByText("Order lookup failed"));
  await screen.findByText("Protected cases regressed · good-order");
  expect(screen.queryByText("Apply")).toBeNull();
  fireEvent.click(screen.getByText("Dismiss"));
  expect(writes).toEqual([]);
  fireEvent.click(await screen.findByText("Dismiss change"));
  await screen.findByText("Change dismissed.");
  expect(writes).toEqual([["POST", item + "/dismiss", { revision: 1 }]]);
});

it("saves a reviewed set as a draft without testing and confirms deletion", async () => {
  history.replaceState(null, "", "/console/evals?set=orders");
  let set = { lifecycle: "Tested", slug: "orders", version: 4, cases: [proposal] };
  let deleted = false;
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/console/v2/evals/sets") return json({ sets: deleted ? [] : [set] });
    if (path === "/console/v2/evals/runs?evalSet=orders") return json({ runs: [] });
    if (path !== "/console/v2/evals/sets/orders") throw new Error(`Unexpected ${init.method} ${path}`);
    if (init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push([init.method, body]);
      set = { ...set, cases: body.cases, version: 5, lifecycle: "Draft" };
    } else if (init.method === "DELETE") {
      writes.push([init.method]);
      deleted = true;
      return json({ deleted });
    }
    return json(set);
  }));
  render(<EvalsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const cases = [{ ...proposal, input: { prompt: "Where is my order?" } }];
  fireEvent.change(await screen.findByLabelText("Set and cases (JSON)"), { target: { value: JSON.stringify({ cases }) } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Draft");
  expect(writes).toEqual([["PUT", { cases, expectedVersion: 4 }]]);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  const dialog = within(await screen.findByRole("alertdialog"));
  expect(dialog.getByText("Delete orders?")).toBeTruthy();
  expect(writes).toHaveLength(1);
  fireEvent.click(dialog.getByRole("button", { name: "Delete set" }));
  await screen.findByText("No eval sets");
  expect(writes.at(-1)).toEqual(["DELETE"]);
});

it("offers Undo immediately after applying a definition and confirms the reviewed revision", async () => {
  history.replaceState(null, "", "/console/evals?definitionSlug=shop&view=improve");
  const tested = { ...suggestion, lifecycle: "Tested", target: { definitionSlug: "shop" },
    confirmation: "review-3", revision: 3, evalRunId: "evr_1", result };
  const applied = { ...tested, state: "applied", lifecycle: "Applied",
    confirmation: "review-4", revision: 4, canUndo: true, result: { ...result, canApply: false } };
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === changes + "?definitionSlug=shop") return json({ improvements: [tested] });
    if (path === "/console/v2/evals/sets") return json({ sets: [] });
    if (path === item) return json(tested);
    if (path === item + "/apply" || path === item + "/undo") {
      writes.push([init.method, path, JSON.parse(String(init.body))]);
      return json(path === item + "/apply" ? applied : { ...tested, lifecycle: "Draft" });
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  render(<EvalsPage />);
  fireEvent.click(await screen.findByText("Order lookup failed"));
  fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
  const review = within(await screen.findByRole("alertdialog"));
  expect(review.getByText(/Apply for definition shop/)).toBeTruthy();
  expect(review.getByText(/Existing agents keep their settings/)).toBeTruthy();
  expect(writes).toEqual([]);
  fireEvent.click(review.getByRole("button", { name: "Apply" }));
  await screen.findByText("Applied · definition shop");
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  const dialog = within(await screen.findByRole("alertdialog"));
  expect(dialog.getByText(/Undo for definition shop/)).toBeTruthy();
  expect(dialog.getByText(/Existing agents keep their settings/)).toBeTruthy();
  expect(writes).toEqual([["POST", item + "/apply", { revision: 3, evalRunId: "evr_1", confirm: "review-3" }]]);
  fireEvent.click(dialog.getByRole("button", { name: "Undo" }));
  await screen.findByText("Restored the previous settings for definition shop.");
  expect(writes.at(-1)).toEqual(["POST", item + "/undo", { revision: 4, evalRunId: "evr_1", confirm: "review-4" }]);
});
