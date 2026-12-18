import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BalanceAlert } from "../web/components/billing-banner";
import type { Billing } from "../web/lib/api";
import type { Role } from "../web/lib/team";
import { BillingPage } from "../web/pages/billing";
import { teamFixture, teamMe } from "./team-fixtures";

const billing: Billing = {
  balanceUsd: 20,
  monthlyCapUsd: 100,
  monthSpendUsd: 10,
  monthlyCapControl: { selfServe: true, minUsd: 5, maxUsd: 1000 },
  busyAgents: { busy: 0, limit: 25 },
  usage: [],
  autoTopUp: {
    enabled: true,
    thresholdUsd: 5,
    amountUsd: 20,
    card: { brand: "visa", last4: "4242" },
    offReason: null,
    locked: false,
    pending: null,
    capReached: false,
    revision: 1,
  },
};

function renderBilling(role: Role, data = billing) {
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/console/v2/team" && init.method === "GET") return Response.json(teamFixture(role));
    throw new Error(`Unexpected request: ${init.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  render(<BillingPage me={teamMe(role)} billing={{ data, loading: false, error: undefined, reload: vi.fn(async () => {}) }} />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("shows billing to members with the admins to ask and without payment controls", async () => {
  window.history.replaceState(null, "", "/console/settings/billing?add=credit");
  renderBilling("member");
  expect(screen.getByText("Admins manage billing")).toBeTruthy();
  expect(await screen.findByText(/ask Maya Okafor or Jo Park\./)).toBeTruthy();
  const limits = within(screen.getByRole("region", { name: "Limits" }));
  expect(limits.getByText("Sessions at the same time")).toBeTruthy();
  expect(limits.getByText("25")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add credit" })).toBeNull();
  expect(screen.queryByRole("dialog", { name: "Add credit" })).toBeNull();

  const spending = within(screen.getByRole("region", { name: "Spending" }));
  expect(spending.queryByRole("button", { name: /^(Change|Raise cap|Set cap)$/ })).toBeNull();
});

it.each([
  { enabled: true, status: "On: adds $20.00 when credit falls below $5.00" },
  { enabled: false, status: "Off" },
])("shows only the auto top-up status row to members with auto top-up enabled=$enabled", ({ enabled, status }) => {
  renderBilling("member", { ...billing, autoTopUp: { ...billing.autoTopUp!, enabled } });

  const topUp = within(screen.getByRole("region", { name: "Auto top-up" }));
  expect(topUp.getByText("When credit runs low, the team's saved card can add more. Admins set it up.")).toBeTruthy();
  expect(topUp.getAllByRole("term").map(term => term.textContent)).toEqual(["Status"]);
  expect(topUp.getByRole("definition").textContent).toBe(status);
  expect(topUp.queryByText(/4242|processing fee/)).toBeNull();
  expect(topUp.queryByRole("switch", { name: "Auto top-up" })).toBeNull();
  expect(topUp.queryByRole("button")).toBeNull();
});

it("keeps billing controls available to admins", () => {
  renderBilling("admin");
  expect(screen.queryByText("Admins manage billing")).toBeNull();
  expect(screen.getByRole("button", { name: "Add credit" })).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Spending" })).getByRole("button", { name: "Change" })).toBeTruthy();
  const topUp = within(screen.getByRole("region", { name: "Auto top-up" }));
  expect(topUp.getByRole("switch", { name: "Auto top-up", checked: true })).toBeTruthy();
  expect(topUp.getByRole("button", { name: "Change" })).toBeTruthy();
  expect(topUp.getByRole("button", { name: "Replace" })).toBeTruthy();
});

it.each([
  { balance: { balanceUsd: 0 }, title: "You're out of credit" },
  { balance: { balanceUsd: 0, starterCreditUsd: 0.1 }, title: "Your starter credit is running low" },
])("shows the member balance notice without an Add credit action for $title", ({ balance, title }) => {
  render(<BalanceAlert billing={{ ...billing, ...balance }} canAddCredit={false} />);
  const alert = within(screen.getByRole("alert"));
  expect(alert.getByText(title)).toBeTruthy();
  expect(alert.queryByRole("link", { name: "Add credit" })).toBeNull();
  expect(alert.queryByRole("button", { name: "Add credit" })).toBeNull();
});
