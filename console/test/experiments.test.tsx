import "./use-old-console";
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
    const experiment = () => ({ id: "exp_1", createdAt: 1, state, ...draft, lifecycle,
      ...(!updating && { confirmation: "review-" + state, canUndo: state === "promoted" }) });
    if (init.method === "GET") {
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
  expect(dialog.getByText(/support\?/)).toBeTruthy();
  expect(dialog.getByText(scope)).toBeTruthy();
  expect(dialog.getByText(/Be brief\./)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name }));
}

it("saves without sending traffic, compares rates, stops and only applies or undoes on confirmation", async () => {
  const writes = serve();
  render(<ExperimentsPage />);
  await click("New experiment");
  fireEvent.change(await screen.findByLabelText("Agent key"), { target: { value: draft.agentKey } });
  fireEvent.change(screen.getByLabelText("Candidate traffic (%)"), { target: { value: "25" } });
  fireEvent.change(screen.getByLabelText("Candidate changes (JSON)"), { target: { value: JSON.stringify(draft.candidate) } });
  await click("Save");
  await screen.findByText(/75% control · 25% candidate/);
  expect(screen.getByText("Draft")).toBeTruthy();
  await click("Go live");
  expect(writes).toEqual([[base, draft]]);
  await confirm("Go live", /25% of actors/);
  await screen.findByText("Live");
  expect(screen.getByText("Not significant yet")).toBeTruthy();
  expect(screen.getAllByText("9.5%–90.5%")).toHaveLength(6);
  expect(screen.queryByText("Apply")).toBeNull();
  await click("Stop");
  await screen.findByText(/Tested · stopped/);
  await click("Apply");
  expect(writes).toEqual([[base, draft], [item + "/go-live", { confirm: "review-draft" }], [item + "/stop", undefined]]);
  await confirm("Apply", /all actors on future runs/);
  await screen.findByText("Applied");
  expect(writes.at(-1)).toEqual([item + "/apply", { confirm: "review-stopped" }]);
  await click("Undo");
  expect(writes).toHaveLength(4);
  await confirm("Undo", /Restore the previous settings/);
  await screen.findByText(/Tested · stopped/);
  expect(writes.at(-1)).toEqual([item + "/undo", { confirm: "review-promoted" }]);
});

it("keeps results visible while the agent cannot confirm undo availability", async () => {
  serve("promoted", true);
  render(<ExperimentsPage />);
  fireEvent.click(await screen.findByRole("link", { name: "support" }));
  await screen.findByText(/camelRun is updating/);
  await screen.findByText("Not significant yet");
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  expect(screen.queryByText(/no matching previous configuration/)).toBeNull();
});

it("opens an existing draft and discards it without starting", async () => {
  const writes = serve("draft");
  render(<ExperimentsPage />);
  fireEvent.click(await screen.findByRole("link", { name: "support" }));
  await click("Discard");
  expect(writes).toEqual([]);
  await click("Discard experiment");
  await screen.findByText(/Draft · discarded/);
  expect(writes).toEqual([[item + "/discard", undefined]]);
});

it("tests a draft against a pinned version without starting or applying it", async () => {
  const writes = serve("draft");
  render(<ExperimentsPage />);
  fireEvent.click(await screen.findByRole("link", { name: "support" }));
  await click("Test");
  const dialog = within(await screen.findByRole("dialog"));
  await userEvent.click(dialog.getByLabelText("Eval set"));
  await userEvent.click(await screen.findByRole("option", { name: "orders · v7" }));
  fireEvent.change(dialog.getByLabelText("Total budget (USD)"), { target: { value: "0.7" } });
  expect(writes).toEqual([]);
  fireEvent.click(dialog.getByRole("button", { name: "Test" }));
  await screen.findByRole("link", { name: "support" });
  expect(location.search).toBe("?set=orders&run=evr_1");
  expect(writes).toEqual([[item + "/test", { evalSet: "orders", version: 7, budget: { maxSpendUsd: 0.7 } }]]);
});
