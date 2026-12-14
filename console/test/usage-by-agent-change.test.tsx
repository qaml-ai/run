import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentUsage, UsageByAgentResponse, UsageDay } from "../web/lib/api";
import { formatDay } from "../web/lib/format";
import { resetSetupMemory } from "../web/lib/onboarding";
import { agentPriorSpend, callsChangeWords, summarizeUsage, utcDay } from "../web/lib/usage";
import { UsagePage } from "../web/pages/usage";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const TODAY = utcDay(NOW);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const zero = { cost: 0, responses: 0, input: 0, output: 0, vmMs: 0, agentMs: 0 };
const row = (back: number, overrides: Partial<UsageDay> = {}): UsageDay => ({
  day: utcDay(NOW, back), model: "openai/gpt-5", kind: "turn", cost: 0, platformCost: 0, responses: 0, input: 0, output: 0, ...overrides,
});
const agent = (key: string, cost: number, extra: Partial<AgentUsage> = {}): AgentUsage => ({
  ...zero, agentId: `agt_${key}`, agentKey: key, deleted: false, cost, responses: 10, input: 1000, output: 200,
  models: [{ ...zero, model: "openai/gpt-5", kind: "turn", cost, responses: 10, input: 1000, output: 200 }],
  ...extra,
});
const split = (overrides: Partial<UsageByAgentResponse> = {}): UsageByAgentResponse => ({
  days: [], agents: [], otherAgents: null, unattributed: { ...zero }, attributedSince: utcDay(NOW, 60), ...overrides,
});

/** An empty cell as it reads: a dash, and "None" for screen readers. */
const DASH = "–None";
/** A row's cells as they read. */
const cells = (tr: HTMLElement) => within(tr).getAllByRole("cell").map(cell => cell.textContent);
const figure = async (label: string) => within((await screen.findByText(label, { selector: "dt" })).parentElement!);

/** Answers by=agent reads by range (`days`), and every plain usage read with `days`. */
function stub(byAgent: Record<number, UsageByAgentResponse | (() => Response | Promise<Response>)>, days: UsageDay[] = [row(0, { cost: 1, platformCost: 1, responses: 1 })]) {
  const fetch = vi.fn(async (path: string) => {
    if (path.startsWith("/console/v2/admission-events/summary?")) return json({ totals: { events: 0 }, groups: [] });
    const url = new URL(path, "http://console.test");
    if (url.searchParams.get("by") === "agent") {
      const body = byAgent[Number(url.searchParams.get("days"))];
      if (!body) throw new Error(`Unexpected fetch: ${path}`);
      return typeof body === "function" ? body() : json(body);
    }
    return json({ days });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const agentReads = (fetch: ReturnType<typeof stub>) =>
  fetch.mock.calls.map(([path]) => String(path)).filter(path => path.includes("by=agent"));

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  history.replaceState(null, "", "/console/");
  resetSetupMemory();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("agentPriorSpend", () => {
  it("works out each agent's spend in the days before from a read of twice the range", () => {
    const current = split({
      agents: [agent("support", 30), agent("billing", 10), agent("fresh", 5), agent("ranked", 4)],
      unattributed: { ...zero, cost: 2 },
    });
    const doubled = split({
      // ranked is past the limit over twice the range, so it isn't listed: no figure, rather than a guess.
      agents: [agent("support", 50), agent("billing", 10.1), agent("fresh", 5), agent("old", 100)],
      otherAgents: { ...zero, count: 3, cost: 6 },
      unattributed: { ...zero, cost: 5 },
    });
    const prior = agentPriorSpend(current, doubled, 7, TODAY)!;
    expect([...prior.agents]).toEqual([["agt_support", 20], ["agt_billing", 0.1], ["agt_fresh", 0]]);
    expect(prior.unattributed).toBe(3);
  });

  it("gives no figure where the two reads disagree (spend landed between them)", () => {
    const prior = agentPriorSpend(
      split({ agents: [agent("support", 30)], unattributed: { ...zero, cost: 2 } }),
      split({ agents: [agent("support", 29.5)], unattributed: { ...zero, cost: 1 } }),
      7, TODAY,
    )!;
    expect(prior.agents.has("agt_support")).toBe(false);
    expect(prior.unattributed).toBeUndefined();
  });

  it("compares nothing for one day, a split that began on the first day before or later, or without both reads", () => {
    const current = split({ agents: [agent("support", 30)] });
    const doubled = split({ agents: [agent("support", 40)] });
    expect(agentPriorSpend(current, doubled, 7, TODAY)).toBeDefined();
    expect(agentPriorSpend(current, doubled, 1, TODAY)).toBeUndefined();
    expect(agentPriorSpend(current, undefined, 7, TODAY)).toBeUndefined();
    expect(agentPriorSpend({ ...current, attributedSince: null }, doubled, 7, TODAY)).toBeUndefined();
    // The 7 days before start 13 days back: a split from that day leaves its earlier spend with no agent.
    expect(agentPriorSpend({ ...current, attributedSince: utcDay(NOW, 13) }, doubled, 7, TODAY)).toBeUndefined();
    expect(agentPriorSpend({ ...current, attributedSince: utcDay(NOW, 14) }, doubled, 7, TODAY)).toBeDefined();
    // A read from an account whose data runs older code has no split.
    const { unattributed: _, ...unsplit } = doubled;
    expect(agentPriorSpend(current, unsplit as UsageByAgentResponse, 7, TODAY)).toBeUndefined();
  });
});

describe("model calls against the days before", () => {
  it("counts model calls in the days before as the range counts them", () => {
    const summary = summarizeUsage({
      days: [
        row(0, { responses: 12 }),
        row(8, { responses: 4 }),
        row(9, { model: "image:resvg", kind: "image", responses: 25 }),
        row(10, { model: "firecracker", kind: "vm", cost: 1 }),
        row(20, { responses: 100 }),
      ],
    }, 7, NOW);
    expect(summary.totals.calls).toBe(12);
    expect(summary.priorCalls).toBe(4);
  });

  it("says how calls moved in the words spend uses", () => {
    expect(callsChangeWords(12, 10, 7)).toBe("↑ 20% vs prior 7 days");
    expect(callsChangeWords(8, 10, 30)).toBe("↓ 20% vs prior 30 days");
    expect(callsChangeWords(10, 10, 7)).toBe("Same as the prior 7 days");
    expect(callsChangeWords(5, 0, 7)).toBe("No model calls in the prior 7 days");
    expect(callsChangeWords(5, 3, 1)).toBe("Since 00:00 UTC");
  });

  it("shows Usage's model calls against the days before, not today's count, which Overview has", async () => {
    history.replaceState(null, "", "/console/usage?days=7&tab=model");
    stub({}, [row(0, { cost: 2, platformCost: 2, responses: 30 }), row(3, { responses: 15 }), row(9, { cost: 1, platformCost: 1, responses: 30 })]);
    render(<UsagePage />);

    const calls = await figure("Model calls");
    expect(await calls.findByText("45")).toBeTruthy();
    expect(calls.getByText("↑ 50% vs prior 7 days")).toBeTruthy();
    expect(calls.queryByText(/today/)).toBeNull();
  });

  it("keeps Since 00:00 UTC for the Today range", async () => {
    history.replaceState(null, "", "/console/usage?days=1&tab=model");
    stub({}, [row(0, { cost: 2, platformCost: 2, responses: 30 })]);
    render(<UsagePage />);
    expect((await figure("Model calls")).getByText("Since 00:00 UTC")).toBeTruthy();
  });
});

describe("Usage by agent: change", () => {
  const current = split({
    days: [row(0, { cost: 55, platformCost: 55, responses: 40 })],
    agents: [agent("support", 30), agent("billing", 10), agent("fresh", 5), agent("ranked", 4)],
    unattributed: { ...zero, cost: 6, responses: 3 },
  });
  const doubled = split({
    agents: [agent("support", 45), agent("billing", 30), agent("fresh", 5), agent("old", 90)],
    otherAgents: { ...zero, count: 2, cost: 3 },
    unattributed: { ...zero, cost: 9, responses: 5 },
  });

  it("says how each agent's spend moved, from one more read for the whole tab", async () => {
    history.replaceState(null, "", "/console/usage?days=7");
    const fetch = stub({ 7: current, 14: doubled });
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    expect(await panel.findByRole("columnheader", { name: "Change" })).toBeTruthy();
    expect(agentReads(fetch)).toEqual(["/console/v2/usage?days=7&by=agent&limit=100", "/console/v2/usage?days=14&by=agent&limit=100"]);

    const rows = panel.getAllByRole("row");
    const change = (name: string) => cells(rows.find(tr => tr.textContent?.startsWith(name))!)[4];
    expect(change("support")).toBe("↑ 100%");
    expect(change("billing")).toBe("↓ 50%");
    expect(change("fresh")).toBe("New");
    // Past the limit over twice the range: a dash, never a guess.
    expect(change("ranked")).toBe(DASH);
    expect(change("Not tied to an agent")).toBe("↑ 100%");

    // Phones hide the calls, share and change columns: the calls and share go under the name, the change under the spend.
    const support = cells(rows.find(tr => tr.textContent?.startsWith("support"))!);
    expect(support[0]).toBe("supportopenai/gpt-510 calls · 55% of spend");
    expect(support.at(-1)).toBe("$30.00↑ 100%");
    expect(screen.getByText("Not tied to an agent: one-off runs, decisions, images and transcriptions.")).toBeTruthy();
  });

  it("shows no Change column, never a jump, when the split began too recently to compare with the days before", async () => {
    history.replaceState(null, "", "/console/usage");
    const since = utcDay(NOW, 40);
    // Naively, support went from $1 to $30: the $1 is only the few days after the split began.
    stub({
      30: { ...current, attributedSince: since },
      60: { ...doubled, agents: [agent("support", 31), agent("billing", 10), agent("fresh", 5)], attributedSince: since },
    });
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    await panel.findByRole("link", { name: "support" });
    // A column of dashes says nothing the note doesn't.
    expect(panel.queryByRole("columnheader", { name: "Change" })).toBeNull();
    expect(panel.queryByText(/↑|↓|New/)).toBeNull();
    // Phones leave the dash out from under each spend; the note says why.
    expect(cells(panel.getAllByRole("row").find(tr => tr.textContent?.startsWith("support"))!).at(-1)).toBe("$30.00");
    expect(screen.getByText(
      `Spend is split by agent from ${formatDay(since)}, too recently to compare with the 30 days before. Not tied to an agent: one-off runs, decisions, images and transcriptions.`,
    )).toBeTruthy();
  });

  it("has no Change column for today, which isn't over, and reads By agent once", async () => {
    history.replaceState(null, "", "/console/usage?days=1");
    const fetch = stub({ 1: current });
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    expect(await panel.findByRole("link", { name: "support" })).toBeTruthy();
    expect(panel.queryByRole("columnheader", { name: "Change" })).toBeNull();
    expect(agentReads(fetch)).toEqual(["/console/v2/usage?days=1&by=agent&limit=100"]);
    expect(cells(panel.getAllByRole("row")[1]).at(-1)).toBe("$30.00");
  });

  it("still lists the agents when the read of twice the range fails, without a Change column", async () => {
    history.replaceState(null, "", "/console/usage?days=7");
    stub({ 7: current, 14: () => json({ error: { code: "internal", message: "Something broke" } }, 500) });
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    expect(await panel.findByRole("link", { name: "support" })).toBeTruthy();
    expect(panel.queryByRole("columnheader", { name: "Change" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a range's change beside its own figures while a new range loads", async () => {
    history.replaceState(null, "", "/console/usage?days=7");
    let land!: (response: Response) => void;
    const later = new Promise<Response>(resolve => { land = resolve; });
    stub({
      7: current,
      14: doubled,
      // The new range's own read is slow; twice the range answers at once, with figures that would mix badly.
      30: () => later,
      60: { ...doubled, agents: [agent("support", 500)] },
    });
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    const supportChange = () => cells(panel.getAllByRole("row").find(tr => tr.textContent?.startsWith("support"))!)[4];
    expect(await panel.findAllByText("↑ 100%", { selector: "td" })).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    await act(async () => {});
    expect(supportChange()).toBe("↑ 100%");

    // $50 now, of $500 over both: $450 in the 30 days before.
    await act(async () => land(json({ ...current, agents: [agent("support", 50)] })));
    expect(supportChange()).toBe("↓ 89%");
  });
});
