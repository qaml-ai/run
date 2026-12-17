import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { budgetDays } from "@/lib/client/budget-days";
import { CapCard } from "@/pages/home/spend/cap-card";
import { capView } from "@/pages/home/spend/data";
import type { CapView } from "@/pages/home/usage/model";

afterEach(cleanup);

const now = Date.UTC(2026, 11, 17, 12);
const budget = { monthlyCapUsd: null, monthSpendUsd: 0, balanceUsd: 2000, starterCreditUsd: 0, autoTopUp: null };
const show = (data: CapView) => render(
  <CapCard now={now} cap={{ data, loading: false, unavailable: false, reload() {} }} />,
);

it("bounds a 140-million-day prepaid forecast without constructing a date that far away", () => {
  const data = capView({ ...budget, days: [{ day: "2026-12-10", spendUsd: .0001 }] }, now);
  expect(data.creditDays).toBeCloseTo(140_000_000);
  show(data);
  expect(screen.getByText("Lasts over a year")).toBeTruthy();
});

it("includes the starter model in cap spend but excludes it from prepaid usage", () => {
  const amounts = { ...budget, starterCreditUsd: 5, starterCreditModel: "starter", balanceUsd: 10 };
  const day = { day: "2026-12-10", inputTokens: 0, outputTokens: 0, vmMs: 0, runsCount: 1 };
  const days = budgetDays({ ...amounts, usage: [
    { ...day, model: "starter", costUsd: 63 }, { ...day, model: "other", costUsd: 7 },
  ] });
  const data = capView({ ...amounts, days }, now);
  expect(data.pace?.perDayUsd).toBe(10);
  show(data);
  expect(screen.getByText("Lasts about 10 days")).toBeTruthy();
});

it("keeps the balance visible without a forecast for invalid ledger dates", () => {
  const data = capView({ ...budget, days: [{ day: "invalid", spendUsd: 10, creditSpendUsd: 10 }] }, now);
  expect(data.pace).toBeNull();
  show({ ...data, monthEndsAt: NaN });
  expect(screen.getByText("Prepaid credit")).toBeTruthy();
  expect(screen.queryByText(/^Lasts/)).toBeNull();
});
