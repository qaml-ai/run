import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BalanceAlert, CreditChip, CreditRow, creditState, lasts, spendRate } from "../web/components/billing-banner";
import type { Billing } from "../web/lib/api";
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
    fireEvent.click(within(dialog).getByRole("button", { name: "$20" }));
    expect(within(dialog).getByText("$21.10")).toBeTruthy();
    fireEvent.click(submit);
    await waitFor(() => expect(checkouts()).toHaveLength(3));
    const changed = JSON.parse(checkouts()[2][1].body as string);
    expect(changed.amountUsd).toBe(20);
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

  it("warns once starter credit runs low, and says no monthly cap when there's none", () => {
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
    expect(screen.getByText("Your starter credit is running low")).toBeTruthy();
    expect(screen.getByText("· low")).toBeTruthy();
    expect(screen.getByText("No monthly cap")).toBeTruthy();
  });
});

const DAY = 86_400_000;
/** The model starter credit pays for when the API doesn't name one. */
const STARTER = "azure/gpt-6-luna";
/** A UTC day `back` days before `now`, as usage rows name it. */
const utcDay = (back: number, now = Date.now()) => new Date(now - back * DAY).toISOString().slice(0, 10);
const spend = (back: number, costUsd: number, now = Date.now()) =>
  ({ day: utcDay(back, now), model: "anthropic/claude-sonnet-4-5", runsCount: 3, inputTokens: 900, outputTokens: 90, vmMs: 0, costUsd });
/** A week of spend before today, $2 a day, plus today's (which the rate leaves out) and older spend. */
const week = (now = Date.now()) => [...[1, 2, 3, 4, 5, 6, 7].map(back => spend(back, 2, now)), spend(0, 9, now), spend(20, 50, now)];
const billingWith = (overrides: Partial<Billing>): Billing =>
  ({ balanceUsd: 40, monthlyCapUsd: 0, busyAgents: { busy: 0, limit: 25 }, usage: [], ...overrides });

function renderPage(data: Billing) {
  render(
    <BillingPage
      me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: data.balanceUsd, tier: "pro", busyAgents: { active: 0, limit: 25 } }}
      billing={{ data, error: undefined, loading: false, reload: async () => {} }}
    />,
  );
}

describe("how long credit lasts", () => {
  const now = Date.UTC(2026, 11, 2, 15);

  it("averages the last seven full UTC days, leaving today out", () => {
    expect(spendRate(week(now), now)).toEqual({ kind: "rate", days: 7, perDayUsd: 2 });
  });

  it("averages over fewer days when spending began less than a week ago, and waits three days before it says", () => {
    expect(spendRate([spend(4, 3, now), spend(1, 1, now)], now)).toEqual({ kind: "rate", days: 4, perDayUsd: 1 });
    expect(spendRate([spend(3, 3, now)], now)).toEqual({ kind: "rate", days: 3, perDayUsd: 1 });
    expect(spendRate([spend(2, 3, now), spend(0, 1, now)], now)).toEqual({ kind: "early" });
    expect(spendRate([spend(0, 1, now)], now)).toEqual({ kind: "early" });
  });

  it("says when nothing was spent: never, or not in the days the rate covers", () => {
    expect(spendRate([], now)).toEqual({ kind: "none" });
    expect(spendRate([spend(5, 0, now)], now)).toEqual({ kind: "none" });
    expect(spendRate([spend(20, 4, now), spend(0, 1, now)], now)).toEqual({ kind: "quiet", days: 7 });
  });

  it("rounds the time to words", () => {
    expect([0.4, 1, 1.4, 5.2, 13.4, 13.6, 37, 59, 60, 200, 400].map(lasts)).toEqual([
      "less than a day", "about a day", "about a day", "about 5 days", "about 13 days", "about 2 weeks", "about 5 weeks",
      "about 8 weeks", "about 2 months", "about 7 months", "over a year",
    ]);
  });

  it("counts credit as low under $2, or when it lasts less than a week at the recent spend", () => {
    expect(creditState(billingWith({ balanceUsd: 40, usage: week(now) }), now)).toBe("ok");
    // $2 a day: $13 lasts six and a half days.
    expect(creditState(billingWith({ balanceUsd: 13, usage: week(now) }), now)).toBe("low");
    expect(creditState(billingWith({ balanceUsd: 14, usage: week(now) }), now)).toBe("ok");
    // Under the floor it's low however slow the spend; with no rate yet, the floor alone decides.
    expect(creditState(billingWith({ balanceUsd: 1.5, usage: [spend(3, 0.03, now)] }), now)).toBe("low");
    expect(creditState(billingWith({ balanceUsd: 30, usage: [spend(1, 25, now)] }), now)).toBe("ok");
    expect(creditState(billingWith({ balanceUsd: 0, usage: week(now) }), now)).toBe("empty");
    // Starter credit: under 20 cents, or less than a week at the recent spend on its model.
    const slow = week(now).map(row => ({ ...row, model: STARTER, costUsd: 0.2 }));
    expect(creditState(billingWith({ balanceUsd: 0, starterCreditUsd: 0.8, usage: slow }), now)).toBe("low");
    expect(creditState(billingWith({ balanceUsd: 0, starterCreditUsd: 0.8 }), now)).toBe("ok");
  });

  it("counts only the spend that comes out of the credit shown: starter credit pays for its model first", () => {
    const onStarterModel = week(now).map(row => ({ ...row, model: STARTER, costUsd: 1 }));
    // $5 of your own and $3 of starter credit, spending $1 a day on the starter model: starter credit pays that.
    expect(creditState(billingWith({ balanceUsd: 5, starterCreditUsd: 3, usage: onStarterModel }), now)).toBe("ok");
    // Other models come out of your own credit: $2 a day, so $5 lasts under a week.
    expect(creditState(billingWith({ balanceUsd: 5, starterCreditUsd: 3, usage: [...onStarterModel, ...week(now)] }), now)).toBe("low");
    // On starter credit, other models' spend isn't paid from it.
    expect(creditState(billingWith({ balanceUsd: 0, starterCreditUsd: 3, usage: week(now) }), now)).toBe("ok");
    // With no starter credit left, every model's spend counts.
    expect(creditState(billingWith({ balanceUsd: 5, starterCreditUsd: 0, usage: onStarterModel }), now)).toBe("low");
  });
});

describe("credit on Billing and in the sidebar", () => {
  // Fixed, so the spend built for "today" and the page's own clock agree even across UTC midnight.
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says how long the credit lasts at the recent spend, with the daily average in its tip", async () => {
    renderPage(billingWith({ balanceUsd: 70, usage: week() }));
    expect(screen.getByText("Lasts about 5 weeks at your recent spend")).toBeTruthy();
    expect(screen.queryByText("Running low")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "About how long credit lasts" }));
    expect((await screen.findByText(/a day on average over the last 7 full days/)).textContent)
      .toBe("Your agents spent $2.00 a day on average over the last 7 full days. Busier days use it faster.");
  });

  it("marks credit that lasts under a week as running low, even well over $2", () => {
    const data = billingWith({ balanceUsd: 9, usage: week() });
    render(<CreditRow billing={data} />);
    renderPage(data);
    expect(screen.getByText("Lasts about 5 days at your recent spend")).toBeTruthy();
    expect(screen.getByText("Running low")).toBeTruthy();
    expect(screen.getByText("· low")).toBeTruthy();
  });

  it("stays calm when there's too little to go by", () => {
    renderPage(billingWith({ usage: [spend(1, 1), spend(0, 1)] }));
    expect(screen.getByText("Too early to tell how long it lasts")).toBeTruthy();
    cleanup();
    renderPage(billingWith({ usage: [spend(20, 5)] }));
    expect(screen.getByText("Nothing spent in the 7 days before today")).toBeTruthy();
    cleanup();
    renderPage(billingWith({ usage: [] }));
    expect(screen.queryByText(/how long it lasts|at your recent spend|Nothing spent/)).toBeNull();
    cleanup();
    // At $0 the empty notice speaks; nothing says how long nothing lasts.
    renderPage(billingWith({ balanceUsd: 0, usage: week() }));
    expect(screen.queryByText(/at your recent spend/)).toBeNull();
  });

  it("says how long starter credit lasts when it runs low on the rate", () => {
    const usage = week().map(row => ({ ...row, model: STARTER, costUsd: 0.2 }));
    render(<BalanceAlert billing={billingWith({ balanceUsd: 0, starterCreditUsd: 0.8, starterCreditModel: "azure/gpt-6-luna", usage })} />);
    expect(screen.getByText("Your starter credit is running low")).toBeTruthy();
    expect(screen.getByText(/, about 4 days at your recent spend\. Add credit/)).toBeTruthy();
  });

  it("leaves out only the out-of-credit notice where Get started says it, never the starter-credit warning", () => {
    render(<BalanceAlert billing={billingWith({ balanceUsd: 0 })} hideEmpty />);
    expect(screen.queryByText("You're out of credit")).toBeNull();
    cleanup();
    render(<BalanceAlert billing={billingWith({ balanceUsd: 0 })} />);
    expect(screen.getByText("You're out of credit")).toBeTruthy();
    cleanup();
    render(<BalanceAlert billing={billingWith({ balanceUsd: 0, starterCreditUsd: 0.1 })} hideEmpty />);
    expect(screen.getByText("Your starter credit is running low")).toBeTruthy();
  });

  it("keeps the sidebar's credit row a link to Billing at $0, with its red pixel and no Add credit of its own", () => {
    const empty = billingWith({ balanceUsd: 0 });
    const { container } = render(<><CreditRow billing={empty} /><CreditChip billing={empty} /></>);
    expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add credit" })).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links.map(link => link.getAttribute("href"))).toEqual(["/console/settings/billing", "/console/settings/billing"]);
    expect(links[0].textContent).toBe("Credit$0.00");
    expect(container.querySelectorAll("span.bg-destructive")).toHaveLength(2);
  });

  it("offers $10, $20, $50 and $100 to add", () => {
    renderPage(billingWith({}));
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    const amounts = within(screen.getByRole("group", { name: "Amount" })).getAllByRole("button").map(button => button.textContent);
    expect(amounts).toEqual(["$10", "$20", "$50", "$100"]);
  });
});
