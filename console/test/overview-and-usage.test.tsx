import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeSteps, homeIsGetStarted } from "../web/lib/onboarding";
import { summarizeUsage, utcDay } from "../web/lib/usage";
import { OverviewPage, summarize } from "../web/pages/overview";
import { UsagePage } from "../web/pages/usage";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  history.replaceState(null, "", "/console/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("overview & usage v2", () => {
  it("routes home to Get started when there are no agents", () => {
    expect(homeIsGetStarted("", 0)).toBe(true);
    expect(homeIsGetStarted("?start=code", 2)).toBe(true);
    expect(homeIsGetStarted("", 1)).toBe(false);
  });

  it("summarizes 30-day spend and prior-period comparison", () => {
    const res = summarize(
      {
        days: [
          { day: utcDay(NOW, 0), model: "azure/gpt-6.2-sol", kind: "turn", cost: 4, platformCost: 4, responses: 12, input: 1000, output: 500 },
          { day: utcDay(NOW, 0), model: "image:resvg", kind: "image", cost: 0, platformCost: 0, responses: 25, input: 0, output: 0 },
          { day: utcDay(NOW, 31), model: "azure/gpt-6.2-sol", kind: "turn", cost: 2, platformCost: 2, responses: 5, input: 500, output: 200 },
        ],
      },
      NOW,
    );
    expect(res.spend).toBe(4);
    expect(res.prior).toBe(2);
    expect(res.responsesToday).toBe(12);
    expect(res.totals.responses).toBe(12);
  });

  it("excludes image renders from aggregate totals.responses while preserving image rows, counts, costs, and tokens", () => {
    const summary = summarizeUsage(
      {
        days: [
          { day: utcDay(NOW, 0), model: "azure/gpt-6.2-sol", kind: "turn", cost: 4, platformCost: 4, responses: 1, input: 1000, output: 500 },
          { day: utcDay(NOW, 0), model: "image:resvg", kind: "image", cost: 0.25, platformCost: 0.25, responses: 25, input: 10, output: 20 },
          { day: utcDay(NOW, 1), model: "legacy-model", kind: "", cost: 1, platformCost: 1, responses: 2, input: 100, output: 50 },
        ],
      },
      30,
      NOW,
    );
    expect(summary.responsesToday).toBe(1);
    expect(summary.totals.responses).toBe(3);
    expect(summary.totals.cost).toBe(5.25);
    expect(summary.totals.input).toBe(1110);
    expect(summary.totals.output).toBe(570);

    const imageModel = summary.models.find(m => m.model === "image · image:resvg");
    expect(imageModel).toEqual({
      model: "image · image:resvg",
      responses: 25,
      input: 10,
      output: 20,
      cost: 0.25,
    });
    const imageRow = summary.rows.find(r => r.kind === "image");
    expect(imageRow?.responses).toBe(25);
    expect(imageRow?.cost).toBe(0.25);
  });

  it("excludes image:resvg rows from onboarding ran-an-agent steps", () => {
    const agents = [
      { id: "agt_1", key: "research-bot", model: "azure/gpt-6.2-sol", repoId: null, branch: "refs/heads/main", definition: null, running: false, createdAt: NOW - 10000, updatedAt: NOW - 1000 },
    ];
    const imageOnly = codeSteps({
      agents,
      tokens: [],
      usage: {
        days: [
          { day: utcDay(NOW, 0), model: "image:resvg", kind: "image", cost: 0, platformCost: 0, responses: 10, input: 0, output: 0 },
        ],
      },
    });
    expect(imageOnly.find(step => step.id === "try")?.done).toBe(false);
    expect(imageOnly.find(step => step.id === "code")?.done).toBe(false);

    const withTurn = codeSteps({
      agents,
      tokens: [],
      usage: {
        days: [
          { day: utcDay(NOW, 0), model: "image:resvg", kind: "image", cost: 0, platformCost: 0, responses: 10, input: 0, output: 0 },
          { day: utcDay(NOW, 0), model: "azure/gpt-6.2-sol", kind: "turn", cost: 0.01, platformCost: 0.01, responses: 1, input: 10, output: 5 },
        ],
      },
    });
    expect(withTurn.find(step => step.id === "try")?.done).toBe(true);
    expect(withTurn.find(step => step.id === "code")?.done).toBe(true);
  });

  it("renders Overview from /console/v2/usage and /console/v2/agents", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path.startsWith("/console/v2/usage")) {
          return json({
            days: [
              { day: utcDay(NOW, 0), model: "azure/gpt-6.2-sol", kind: "turn", cost: 12.5, platformCost: 12.5, responses: 42, input: 10000, output: 2000 },
            ],
          });
        }
        if (path === "/console/v2/agents") {
          return json({
            agents: [
              { id: "agt_1", key: "research-bot", model: "azure/gpt-6.2-sol", repoId: "repo_1", branch: "refs/heads/main", definition: null, running: true, createdAt: NOW - 10000, updatedAt: NOW - 1000 },
              { id: "agt_2", key: "helper", model: "openai/gpt-5", repoId: null, branch: "refs/heads/main", definition: null, running: false, createdAt: NOW - 20000, updatedAt: NOW - 5000 },
            ],
          });
        }
        return json({});
      }),
    );

    render(<OverviewPage billing={{ balanceUsd: 42.5, monthlyCapUsd: 1000, busyAgents: { busy: 1, limit: 25 }, usage: [] }} />);
    expect((await screen.findAllByText("$12.50")).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("research-bot")).length).toBeGreaterThan(0);
    expect(screen.getByText("of 2 agents · 25 busy at most")).toBeTruthy();
  });

  it("renders Usage page from /console/v2/usage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          days: [
            { day: utcDay(NOW, 0), model: "openai/gpt-5", kind: "turn", cost: 3.25, platformCost: 3.25, responses: 7, input: 4200, output: 800 },
            { day: utcDay(NOW, 0), model: "image:resvg", kind: "image", cost: 0, platformCost: 0, responses: 25, input: 0, output: 0 },
          ],
        }),
      ),
    );
    render(<UsagePage />);
    expect((await screen.findAllByText("openai/gpt-5")).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("image · image:resvg")).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("$3.25")).length).toBeGreaterThan(0);
    expect(screen.queryByText("32")).toBeNull();
    expect(screen.getAllByText("7").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("25")).toBeTruthy();
  });
});
