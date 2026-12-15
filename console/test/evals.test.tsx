import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { routeFor } from "@/lib/nav";
import { EvalsPage, SuggestedEvals } from "@/pages/evals";
import { json } from "./agent-fixtures";

const api = "/console/v2/evals/suggestions";
const prompt = "Was the order refunded?";
const summary = { id: "sg_1", direction: "prevent", sampleSize: 2, reason: "Lookup failed", exampleRunId: "run_1" };
const source = { agentId: "agt_1", runId: "run_1", turn: 1 };
const evidence = [{ ...source, url: "/console/agents/agt_1/runs?run=run_1", responses: 2, outputTokens: 127 }];
const coverage = { since: 1, until: 2, scanned: 5, analyzed: 4, issues: "unavailable", truncated: true };
const proposal = { id: "case_1", input: { prompt }, graders: [{ type: "not_contains", value: "Refunded" }], source };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

function serve(target: { agent?: string; definitionSlug?: string }, stale = false) {
  let available = false;
  const writes: unknown[] = [];
  const list = api + "?" + new URLSearchParams(target);
  const item = api + "/" + summary.id;
  const draft = { ...summary, target, case: proposal, revision: 2, state: "draft", coverage, evidence };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === "GET") {
      if (path === list) return json({ suggestions: available ? [{ ...summary, target }] : [] });
      if (path === item) return json(draft);
      if (path === "/console/v2/evals/sets") return json({ sets: [{ slug: "refunds", version: 5, caseCount: 3 }] });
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
      if (path === item + "/accept") return json({ accepted: { slug: body.slug, version: 6 } });
      if (path === item + "/dismiss") return json({ state: "dismissed" });
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  return writes;
}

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
  fireEvent.click(screen.getByText("Save draft"));
  await screen.findByText("Draft saved.");
  await userEvent.click(await screen.findByLabelText("Add to eval set"));
  await userEvent.click(await screen.findByRole("option", { name: /refunds · v5/ }));
  fireEvent.click(screen.getByText("Accept case"));
  await screen.findByText("Added the case to refunds v6.");
  expect(writes).toEqual([
    ["POST", api, { agent: "agt_1", goal: "Check orders" }],
    ["PUT", api + "/sg_1", { revision: 2, case: { ...proposal, input, graders } }],
    ["POST", api + "/sg_1/accept", { revision: 3, slug: "refunds", expectedVersion: 5 }],
  ]);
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
