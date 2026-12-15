import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

function serve(state = "") {
  const writes: unknown[] = [];
  const rate = { rate: 0.5, low: 0.095, high: 0.905 };
  const arm = { runs: 2, completed: 1, failed: 1, goalHits: 1, costUsd: 0.21, p50Ms: 550, p90Ms: 850,
    completionRate: rate, failureRate: rate, goalRate: rate };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const experiment = () => ({ id: "exp_1", createdAt: 1, state, ...draft });
    if (init.method === "GET") {
      if (path === base) return json({ experiments: state ? [experiment()] : [] });
      if (path === item) return json(experiment());
      if (path === item + "/results") return json({ control: arm, candidate: arm, significance: "Not significant yet" });
    }
    if (init.method === "POST") {
      writes.push([path, init.body && JSON.parse(String(init.body))]);
      const next = { [base]: "draft", [item + "/start"]: "running", [item + "/stop"]: "stopped",
        [item + "/promote"]: "promoted", [item + "/discard"]: "discarded" };
      state = next[path]!;
      if (state) return json(experiment());
    }
    throw new Error(`Unexpected ${init.method} ${path}`);
  }));
  return writes;
}

const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));

it("drafts without sending traffic, compares rates, stops and only promotes on confirmation", async () => {
  const writes = serve();
  render(<ExperimentsPage />);
  await click("New experiment");
  fireEvent.change(await screen.findByLabelText("Agent key"), { target: { value: draft.agentKey } });
  fireEvent.change(screen.getByLabelText("Candidate traffic (%)"), { target: { value: "25" } });
  fireEvent.change(screen.getByLabelText("Candidate changes (JSON)"), { target: { value: JSON.stringify(draft.candidate) } });
  await click("Save draft");
  await screen.findByText(/75% control · 25% candidate/);
  await click("Start");
  expect(writes).toEqual([[base, draft]]);
  await click("Start experiment");
  await screen.findByText("Running");
  expect(screen.getByText("Not significant yet")).toBeTruthy();
  expect(screen.getAllByText("9.5%–90.5%")).toHaveLength(6);
  expect(screen.queryByText("Promote")).toBeNull();
  await click("Stop");
  await click("Promote");
  expect(writes).toEqual([[base, draft], [item + "/start", undefined], [item + "/stop", undefined]]);
  await click("Apply to agent");
  await screen.findByText("promoted");
  expect(writes.at(-1)).toEqual([item + "/promote", undefined]);
});

it("opens an existing draft and discards it without starting", async () => {
  const writes = serve("draft");
  render(<ExperimentsPage />);
  fireEvent.click(await screen.findByRole("link", { name: "support" }));
  await click("Discard");
  expect(writes).toEqual([]);
  await click("Discard experiment");
  await screen.findByText("discarded");
  expect(writes).toEqual([[item + "/discard", undefined]]);
});
