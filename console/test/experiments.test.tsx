import "./use-v2-client";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ExperimentsPage } from "@/pages/experiments";
import { json } from "./agent-fixtures";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

const draft = { agentKey: "support", candidate: { instructions: "Be brief." }, candidatePercent: 25 };
const base = "/console/v2/experiments";
const item = base + "/exp_1";

function serve(state = "", updating = false) {
  const writes: unknown[] = [];
  const rate = { rate: 0.5, low: 0.095, high: 0.905 };
  const arm = { runs: 2, completed: 1, failed: 1, goalHits: 1, costUsd: 0.21, p50Ms: 550, p90Ms: 850,
    completionRate: rate, failureRate: rate, goalRate: rate };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const lifecycle = state === "running" ? "Live" : state === "promoted" ? "Applied" : state === "stopped" ? "Tested" : "Draft";
    const experiment = () => ({ id: "exp_1", agentId: "agt_1", createdAt: 1, state, ...draft, lifecycle,
      ...(!updating && { confirmation: "review-" + state, canUndo: state === "promoted" }) });
    if (init.method === "GET") {
      if (path === "/console/v2/agents/agt_1") return json({ id: "agt_1", key: "support", instructions: "Be helpful." });
      if (path === base) return json({ experiments: state ? [experiment()] : [] });
      if (path === item) return json(experiment());
      if (path === item + "/results") return json({ control: arm, candidate: arm, significance: "Not significant yet" });
      if (path === "/console/v2/evals/sets") return json({ sets: [{ slug: "orders", version: 7 }] });
    }
    if (init.method === "POST") {
      writes.push([path, init.body && JSON.parse(String(init.body))]);
      if (path === item + "/test") return json({ id: "evr_1" });
      const next = { [base]: "draft", [item + "/go-live"]: "running", [item + "/stop"]: "stopped",
        [item + "/apply"]: "promoted", [item + "/discard"]: "discarded", [item + "/undo"]: "stopped" };
      state = next[path]!;
      if (state) return json(experiment());
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  return writes;
}

const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));

async function confirm(name: string, scope: RegExp) {
  const dialog = within(await screen.findByRole("alertdialog"));
  expect(dialog.getByText(/session “support”\?/)).toBeTruthy();
  expect(dialog.getByText(scope)).toBeTruthy();
  expect(screen.getByText(/Be brief\./, { selector: "code" })).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name }));
}

it("saves without sending traffic, compares rates, stops and only applies or undoes on confirmation", async () => {
  const writes = serve();
  render(<ExperimentsPage />);
  await click("New experiment");
  fireEvent.change(await screen.findByLabelText("Session key"), { target: { value: draft.agentKey } });
  fireEvent.change(screen.getByLabelText("Share of runs that get the change (%)"), { target: { value: "25" } });
  fireEvent.change(screen.getByLabelText("The change (JSON)"), { target: { value: JSON.stringify(draft.candidate) } });
  await click("Save draft");
  await screen.findByText(/When it goes live, 25% of its runs get the change/);
  expect(screen.getByText("Draft")).toBeTruthy();
  await click("Go live");
  expect(writes).toEqual([[base, draft]]);
  await confirm("Go live", /25% of this session's new runs/);
  await screen.findByText("Live");
  expect(screen.getByText("Too early to call: the differences could still be chance.")).toBeTruthy();
  expect(screen.getAllByText("9.5%–90.5%")).toHaveLength(6);
  expect(screen.queryByText("Apply")).toBeNull();
  await click("Stop");
  expect(writes).toHaveLength(2);
  await confirm("Stop", /New runs go back/);
  await screen.findByText(/Stopped: every run uses its current setup/);
  await click("Apply");
  expect(writes).toEqual([[base, draft], [item + "/go-live", { confirm: "review-draft" }], [item + "/stop", undefined]]);
  await confirm("Apply", /Every future run on this session gets these changes/);
  await screen.findByText("Applied");
  expect(writes.at(-1)).toEqual([item + "/apply", { confirm: "review-stopped" }]);
  await click("Undo apply");
  expect(writes).toHaveLength(4);
  await confirm("Undo apply", /goes back to its previous settings/);
  await screen.findByText(/Stopped: every run uses its current setup/);
  expect(writes.at(-1)).toEqual([item + "/undo", { confirm: "review-promoted" }]);
});

it("keeps results visible while the agent cannot confirm undo availability", async () => {
  serve("promoted", true);
  render(<ExperimentsPage />);
  fireEvent.click(await screen.findByRole("link", { name: "Be brief." }));
  await screen.findByText(/camelRun is updating/);
  await screen.findByText("Too early to call: the differences could still be chance.");
  expect(screen.queryByRole("button", { name: "Undo apply" })).toBeNull();
  expect(screen.queryByText(/no matching previous configuration/)).toBeNull();
});

it("opens an existing draft and discards it without starting", async () => {
  const writes = serve("draft");
  render(<ExperimentsPage />);
  fireEvent.click(await screen.findByRole("link", { name: "Be brief." }));
  await click("Discard");
  expect(writes).toEqual([]);
  const dialog = within(await screen.findByRole("alertdialog", { name: "Discard this experiment?" }));
  fireEvent.click(dialog.getByRole("button", { name: "Discard" }));
  await screen.findByText("Discarded");
  expect(writes).toEqual([[item + "/discard", undefined]]);
});

it("tests a draft against a pinned version without starting or applying it", async () => {
  const writes = serve("draft");
  render(<ExperimentsPage />);
  fireEvent.click(await screen.findByRole("link", { name: "Be brief." }));
  await click("Test");
  const dialog = within(await screen.findByRole("dialog"));
  await userEvent.click(dialog.getByLabelText("Eval set"));
  await userEvent.click(await screen.findByRole("option", { name: "orders · v7" }));
  fireEvent.change(dialog.getByLabelText("Total budget (USD)"), { target: { value: "0.7" } });
  expect(writes).toEqual([]);
  fireEvent.click(dialog.getByRole("button", { name: "Test" }));
  await screen.findByRole("link", { name: "Be brief." });
  expect(location.search).toBe("?set=orders&run=evr_1");
  expect(writes).toEqual([[item + "/test", { evalSet: "orders", version: 7, budget: { maxSpendUsd: 0.7 } }]]);
});
