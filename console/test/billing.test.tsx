import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceAlert, CreditRow } from "../web/components/billing-banner";
import { BillingPage } from "../web/pages/billing";

function renderBilling() {
  const reload = vi.fn(async () => {});
  render(<BillingPage
    me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: 2, tier: "free", busyAgents: { active: 0, limit: 25 } }}
    billing={{ data: { balanceUsd: 2, monthlyCapUsd: 1000, busyAgents: { busy: 0, limit: 25 }, usage: [] }, error: undefined, loading: false, reload }}
  />);
  return { reload };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("credit checkout", () => {
  it("shows the fee, posts through the authenticated console API, and retains the retry id", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "Stripe is unavailable" } }), { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    // The page also reads this month's spend (/v2/usage); only the checkout calls matter here.
    const checkouts = () => (fetch.mock.calls as unknown as [string, RequestInit][]).filter(([path]) => path === "/console/v2/billing/checkout");
    renderBilling();
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("$0.55")).toBeTruthy();
    expect(within(dialog).getByText("$10.55")).toBeTruthy();
    const submit = within(dialog).getByRole("button", { name: "Continue to payment" }) as HTMLButtonElement;
    fireEvent.click(submit);
    expect(await within(dialog).findByText("Stripe is unavailable")).toBeTruthy();
    expect(checkouts()).toHaveLength(1);
    const [, init] = checkouts()[0];
    const first = JSON.parse(init.body as string);
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toMatchObject({ "X-Agent-Runtime-Console": "1" });
    expect(first).toMatchObject({ amountUsd: 10, requestId: expect.any(String) });
    fireEvent.click(submit);
    await waitFor(() => expect(checkouts()).toHaveLength(2));
    expect(JSON.parse(checkouts()[1][1].body as string)).toEqual(first);
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "$25" }));
    expect(within(dialog).getByText("$26.38")).toBeTruthy();
    fireEvent.click(submit);
    await waitFor(() => expect(checkouts()).toHaveLength(3));
    const changed = JSON.parse(checkouts()[2][1].body as string);
    expect(changed.amountUsd).toBe(25);
    expect(changed.requestId).not.toBe(first.requestId);
  });

  it("rejects amounts outside the purchase range or with fractional cents", () => {
    renderBilling();
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    const input = screen.getByLabelText("Amount (USD)");
    const submit = screen.getByRole("button", { name: "Continue to payment" }) as HTMLButtonElement;
    for (const value of ["", "4.99", "1000.01", "10.001"]) {
      fireEvent.change(input, { target: { value } });
      expect(submit.disabled).toBe(true);
    }
    expect(screen.getByText("From $5 to $1,000.")).toBeTruthy();
    fireEvent.change(input, { target: { value: "5" } });
    expect(submit.disabled).toBe(false);
    expect(screen.getByText("$5.28")).toBeTruthy();
  });

  it("refreshes after a checkout return without claiming credit was delivered", () => {
    window.history.replaceState(null, "", "/console/billing?checkout=success&session=cs_example");
    const { reload } = renderBilling();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toContain("Credit appears after Stripe confirms payment");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(window.location.search).toBe("");
  });

  it("leads with starter credit, displays server monthSpendUsd and own-key credit, and suppresses empty-balance alarms", () => {
    const starterBilling = {
      balanceUsd: 0,
      starterCreditUsd: 1,
      starterCreditModel: "azure/gpt-6-luna",
      infraCreditUsd: 5,
      monthlyCapUsd: 1000,
      monthSpendUsd: 4.25,
      busyAgents: { busy: 0, limit: 250 },
      usage: [{ day: new Date().toISOString().slice(0, 10), model: "azure/gpt-6-luna", runsCount: 1, inputTokens: 10, outputTokens: 5, vmMs: 0, costUsd: 0.01 }],
    };
    render(
      <>
        <BalanceAlert billing={starterBilling} />
        <CreditRow billing={starterBilling} />
        <BillingPage
          me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: 0, starterCreditUsd: 1, tier: "pro", busyAgents: { active: 0, limit: 250 } }}
          billing={{ data: starterBilling, error: undefined, loading: false, reload: async () => {} }}
        />
      </>,
    );
    expect(screen.queryByText(/out of credit/i)).toBeNull();
    expect(screen.queryByText(/Included models need credit/i)).toBeNull();
    // The sidebar row and the Credit panel both lead with the starter credit.
    expect(screen.getAllByText("Starter credit").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("$1.00").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("azure/gpt-6-luna")).toBeTruthy();
    expect(screen.getByText("+$5.00")).toBeTruthy();
    expect(screen.getByText((_, node) => node?.tagName === "SPAN" && node.textContent === "+$5.00 for agents using your own model key")).toBeTruthy();
    expect(screen.getByText("$4.25")).toBeTruthy();
  });

  it("warns once starter credit is nearly spent, and says no monthly cap when there's none", () => {
    const nearlySpent = {
      balanceUsd: 0,
      starterCreditUsd: 0.12,
      starterCreditModel: "azure/gpt-6-luna",
      monthlyCapUsd: 0,
      monthSpendUsd: 0.88,
      busyAgents: { busy: 0, limit: 250 },
      usage: [],
    };
    render(
      <>
        <BalanceAlert billing={nearlySpent} />
        <CreditRow billing={nearlySpent} />
        <BillingPage
          me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: 0, starterCreditUsd: 0.12, tier: "free", busyAgents: { active: 0, limit: 250 } }}
          billing={{ data: nearlySpent, error: undefined, loading: false, reload: async () => {} }}
        />
      </>,
    );
    expect(screen.getByText("Your starter credit is nearly spent")).toBeTruthy();
    expect(screen.getByText("· low")).toBeTruthy();
    expect(screen.getByText("No monthly cap")).toBeTruthy();
  });
});
