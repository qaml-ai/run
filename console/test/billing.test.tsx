import "./use-old-console";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BalanceAlert, CreditChip, CreditRow, creditState, lasts, spendRate } from "../web/components/billing-banner";
import { useApi, type Billing, type MonthlyCapControl } from "../web/lib/api";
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

describe("the monthly cap", () => {
  const now = Date.UTC(2026, 11, 2, 15);
  const support = "support@camelai.com";
  const unavailable = "Billing settings aren't available on this account yet. Try again later today.";
  const capControl = (overrides: Partial<MonthlyCapControl> = {}): MonthlyCapControl =>
    ({ selfServe: true, minUsd: 1, maxUsd: 10_000, ...overrides });
  const capAccount = (overrides: Partial<Billing> = {}) => billingWith({
    monthlyCapUsd: 500, monthSpendUsd: 412.3, monthlyCapControl: capControl(), ...overrides,
  });
  const recentUsage = () => [1, 2, 3, 4, 5, 6, 7].map(back => spend(back, 9.6));
  const normalizedText = (node: Element | null) => node?.textContent?.replace(/\s+/g, " ").trim();
  const capRow = () => screen.getByText("Monthly cap", { selector: "dt" }).closest("div")!;
  const capValue = () => capRow().querySelector("dd")!;
  const spending = () => within(screen.getByRole("region", { name: "Spending" }));
  const credit = () => within(screen.getByRole("region", { name: "Credit" }));

  beforeEach(() => { vi.useFakeTimers({ now, toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  describe("the Spending row", () => {
    it("shows the cap and month-to-date spend in Spending", () => {
      renderPage(capAccount());
      expect(normalizedText(spending().getByText(/spent this month/))).toBe("$412.30 of $500.00 spent this month");
      expect(spending().getByRole("button", { name: "Change" }).getAttribute("data-variant")).toBe("outline");
      expect(credit().queryByText(/spent this month/)).toBeNull();
      fireEvent.click(spending().getByRole("button", { name: "About the monthly cap" }));
      expect(screen.getByText("When this month's spend reaches the cap, new runs can't start until the 1st (UTC). You can also change it with an API key that has billing access.")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Pricing docs (opens in a new tab)" })).toBeTruthy();
    });

    it("shows the spend and offers Set cap when there is no cap", () => {
      renderPage(capAccount({ monthlyCapUsd: 0 }));
      expect(normalizedText(spending().getByText(/No monthly cap/))).toBe("No monthly cap · $412.30 spent this month");
      expect(spending().getByRole("button", { name: "Set cap" })).toBeTruthy();
    });

    it("shows the reset date and makes Raise cap the primary action at the cap", () => {
      renderPage(capAccount({ monthlyCapUsd: 20, monthSpendUsd: 20 }));
      expect(normalizedText(spending().getByText(/spent this month/))).toBe("$20.00 of $20.00 spent this month");
      expect(spending().getByText("Reached").getAttribute("data-tone")).toBe("attention");
      expect(spending().getByText("New runs can't start until Jan 1 (UTC)")).toBeTruthy();
      expect(spending().getByRole("button", { name: "Raise cap" }).getAttribute("data-variant")).toBe("default");
    });

    it("shows the amount spent and the cap separately when spend exceeds the cap", () => {
      renderPage(capAccount({ monthlyCapUsd: 20, monthSpendUsd: 52.49 }));
      expect(normalizedText(spending().getByText(/spent this month/))).toBe("$52.49 spent this month · $20.00 cap");
    });

    it("leaves the cap read-only for a camelRun-managed account", () => {
      renderPage(capAccount({ monthlyCapControl: capControl({ selfServe: false }) }));
      expect(within(capValue()).queryByRole("button")).toBeNull();
      expect(normalizedText(capValue())).toContain(`Managed by camelRun. To change it, email ${support}.`);
      expect(within(capValue()).getByRole("link", { name: support }).getAttribute("href")).toBe(`mailto:${support}`);
      fireEvent.click(spending().getByRole("button", { name: "About the monthly cap" }));
      expect(screen.getByText("camelRun manages this account's billing, so camelRun support sets its cap.")).toBeTruthy();
    });

    it("keeps the Credit footer and omits Spending on older servers", () => {
      renderPage(billingWith({ monthlyCapUsd: 500, monthSpendUsd: 412.3 }));
      expect(screen.queryByRole("region", { name: "Spending" })).toBeNull();
      expect(normalizedText(credit().getByText("spent this month"))).toBe("$412.30 spent this month");
      expect(normalizedText(credit().getByText("Monthly cap"))).toBe("Monthly cap $500.00");
    });
  });

  describe("the Credit card", () => {
    it("shows the reached status below the runway and gives Add credit an outline", () => {
      renderPage(capAccount({ monthlyCapUsd: 20, monthSpendUsd: 52.49, usage: recentUsage() }));
      const status = credit().getByRole("status");
      expect(normalizedText(status)).toBe("Your monthly cap is reached, so new runs can't start until Jan 1 (UTC). Raise it under Spending.");
      expect(normalizedText(status.previousElementSibling)).toBe("Lasts about 4 days at your recent spend");
      expect(credit().getByRole("button", { name: "Add credit" }).getAttribute("data-variant")).toBe("outline");
    });

    it("keeps the runway and primary Add credit action while under the cap", () => {
      renderPage(capAccount({ usage: recentUsage() }));
      expect(credit().getByText("Lasts about 4 days at your recent spend")).toBeTruthy();
      expect(credit().queryByRole("status")).toBeNull();
      expect(credit().getByRole("button", { name: "Add credit" }).getAttribute("data-variant")).toBe("default");
    });
  });

  describe("the dialog", () => {
    const dialog = () => within(screen.getByRole("dialog", { name: "Monthly cap" }));
    const field = () => dialog().getByRole("textbox", { name: "Monthly cap" });
    const enter = (value: string) => fireEvent.change(field(), { target: { value } });
    const submit = (name: string) => fireEvent.click(dialog().getByRole("button", { name }));
    const open = (data: Billing, action = "Change") => {
      renderPage(data);
      fireEvent.click(spending().getByRole("button", { name: action }));
    };
    const checkConsequence = (variant: string, message: string, button: string) => {
      const alert = dialog().getByRole("alert");
      expect(alert.getAttribute("data-variant")).toBe(variant);
      expect(normalizedText(alert)).toBe(message);
      expect(dialog().getByRole("button", { name: button })).toBeTruthy();
      return alert;
    };

    it("previews raising and lowering the cap and names the action", () => {
      open(capAccount({ usage: recentUsage() }));
      expect(dialog().getByText("The most your agents can spend in a calendar month. When spend reaches it, new runs can't start until the 1st (UTC).")).toBeTruthy();
      expect(normalizedText(dialog().getByText(/^Spent this month/))).toBe("Spent this month: $412.30 · recent spend $9.60 a day");
      expect(dialog().getByRole("button", { name: "Save" })).toBeTruthy();
      expect(dialog().queryByRole("alert")).toBeNull();

      enter("1000");
      checkConsequence("default", "Your agents can spend up to $587.70 more this month. Your credit ($40.00) runs out first, in about 4 days.", "Raise to $1,000.00");
      enter("450");
      checkConsequence("warning", "Your agents can spend up to $37.70 more this month. At your recent spend, they reach it around Dec 6, and new runs then can't start until Jan 1 (UTC).", "Lower to $450.00");
      enter("420");
      checkConsequence("warning", "Your agents can spend up to $7.70 more this month. At your recent spend, they reach it around Dec 3, and new runs then can't start until Jan 1 (UTC).", "Lower to $420.00");
      enter("400");
      checkConsequence("destructive", "You've already spent $412.30 this month. Saving stops new runs now, until Jan 1 (UTC).", "Lower and stop new runs");
    });

    it("previews setting a first cap and warns at exactly the month's spend", () => {
      open(capAccount({ monthlyCapUsd: 0, monthSpendUsd: 20, usage: recentUsage() }), "Set cap");
      expect((field() as HTMLInputElement).value).toBe("");
      enter("50");
      checkConsequence("default", "Your agents can spend up to $30.00 more this month. At your recent spend, they reach it around Dec 5, and new runs then can't start until Jan 1 (UTC).", "Set to $50.00");
      enter("21");
      checkConsequence("default", "Your agents can spend up to $1.00 more this month. At your recent spend, they reach it around Dec 2, and new runs then can't start until Jan 1 (UTC).", "Set to $21.00");
      enter("20");
      checkConsequence("destructive", "You've already spent $20.00 this month. Saving stops new runs now, until Jan 1 (UTC).", "Set and stop new runs");
    });

    it("suggests a cap through month end and distinguishes raises below and above spend", () => {
      open(capAccount({ monthlyCapUsd: 20, monthSpendUsd: 52.49, usage: recentUsage() }), "Raise cap");
      const warning = checkConsequence("warning", "Your agents reached this cap, so new runs can't start until Jan 1 (UTC) unless you raise it above $52.49. At your recent spend, a cap of $335.00 lasts to the end of the month.", "Save");
      const spendLine = dialog().getByText(/^Spent this month/);
      expect(spendLine.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      enter("50");
      checkConsequence("warning", "This month's spend is already $52.49, so new runs stay stopped until Jan 1 (UTC). Enter more than $52.49 to let them start.", "Raise to $50.00");
      enter("100");
      checkConsequence("default", "Your agents can spend up to $47.51 more this month. At your recent spend, they reach it around Dec 7, and new runs then can't start until Jan 1 (UTC). Your credit ($40.00) runs out before that, in about 4 days.", "Raise to $100.00");
    });

    it("only projects the warning before the next UTC reset", () => {
      vi.setSystemTime(Date.UTC(2026, 11, 31, 12));
      open(capAccount({ usage: recentUsage() }));
      enter("420");
      checkConsequence("default", "Your agents can spend up to $7.70 more this month.", "Lower to $420.00");
    });

    it("validates the field, focuses it on Save, and links to support above $10,000", async () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      open(capAccount());
      const cases = [
        ["", "Enter a cap, like 50."],
        ["20.5", "Use whole dollars, like 50."],
        ["0", "Use whole dollars, like 50."],
        ["10,001", `The most you can set here is $10,000. For more, email ${support}.`],
      ];
      for (const [value, message] of cases) {
        enter(value);
        dialog().getByRole("button", { name: "Save" }).focus();
        submit("Save");
        expect(normalizedText(dialog().getByRole("alert"))).toBe(message);
        expect(field().getAttribute("aria-invalid")).toBe("true");
        await waitFor(() => expect(document.activeElement).toBe(field()));
      }
      expect(within(dialog().getByRole("alert")).getByRole("link", { name: support }).getAttribute("href")).toBe(`mailto:${support}`);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("explains that a support-set cap above $10,000 can be lowered", () => {
      open(capAccount({ monthlyCapUsd: 25_000 }));
      const help = dialog().getByText(/camelRun support set this cap/);
      expect(normalizedText(help)).toBe(`camelRun support set this cap. You can set it to $10,000 or less here; to go above $10,000 again, email ${support}.`);
      expect(within(help).getByRole("link", { name: support }).getAttribute("href")).toBe(`mailto:${support}`);
      enter("5000");
      const alert = checkConsequence("default", `Your agents can spend up to $4,587.70 more this month. Your credit ($40.00) runs out first. To go back above $10,000, email ${support}.`, "Lower to $5,000.00");
      expect(within(alert).getByRole("link", { name: support }).getAttribute("href")).toBe(`mailto:${support}`);
      enter("400");
      checkConsequence("destructive", `You've already spent $412.30 this month. Saving stops new runs now, until Jan 1 (UTC). To go back above $10,000, email ${support}.`, "Lower and stop new runs");
    });

    it("reloads Billing once on open and again after a confirmed whole-dollar PATCH", async () => {
      let data = capAccount();
      const calls: { path: string; method: string; body?: unknown }[] = [];
      vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ path, method, body });
        if (method === "PATCH") {
          const monthlyCapUsd = body.monthlyCapUsd;
          data = { ...data, monthlyCapUsd };
          return Response.json({ monthlyCapUsd, monthlyCapControl: data.monthlyCapControl });
        }
        if (calls.length === 2) data = { ...data, monthSpendUsd: 420.5 };
        return Response.json(data);
      }));
      function LiveBilling() {
        const billing = useApi<Billing>("/v2/billing");
        return <BillingPage
          me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: 40, tier: "pro", busyAgents: { active: 0, limit: 25 } }}
          billing={billing}
        />;
      }
      render(<LiveBilling />);
      fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      await waitFor(() => expect(normalizedText(dialog().getByText(/^Spent this month/))).toBe("Spent this month: $420.50"));
      expect(calls).toEqual([
        { path: "/console/v2/billing", method: "GET" },
        { path: "/console/v2/billing", method: "GET" },
      ]);
      enter("1,000.00");
      submit("Raise to $1,000.00");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(calls).toEqual([
        { path: "/console/v2/billing", method: "GET" },
        { path: "/console/v2/billing", method: "GET" },
        { path: "/console/v2/billing", method: "PATCH", body: { monthlyCapUsd: 1000, confirm: true } },
        { path: "/console/v2/billing", method: "GET" },
      ]);
      expect(normalizedText(capValue())).toContain("$420.50 of $1,000.00 spent this month");
    });

    it.each([
      [21, "Lower to $21.00", false],
      [20, "Lower and stop new runs", true],
      [19, "Lower and stop new runs", true],
    ] as const)("saves a $%i cap with $20 spent", async (monthlyCapUsd, button, confirm) => {
      const fetch = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ monthlyCapUsd, monthlyCapControl: capControl() }));
      vi.stubGlobal("fetch", fetch);
      open(capAccount({ monthSpendUsd: 20, usage: recentUsage() }));
      enter(String(monthlyCapUsd));
      submit(button);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ monthlyCapUsd, confirm });
    });

    it("keeps the edited cap through an account update, then retries the same save", async () => {
      vi.useRealTimers();
      vi.useFakeTimers({ now });
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({ error: { code: "billing_settings_unavailable", message: unavailable } }, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ monthlyCapUsd: 450, monthlyCapControl: capControl() }));
      vi.stubGlobal("fetch", fetch);
      open(capAccount());
      enter("450");
      submit("Lower to $450.00");
      await act(() => vi.advanceTimersByTimeAsync(4999));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect((field() as HTMLInputElement).value).toBe("450");
      expect(dialog().queryByText("The monthly cap wasn't changed")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("shows the API message in the error alert and leaves the dialog open", async () => {
      const fetch = vi.fn(async () => Response.json({
        error: { code: "billing_unavailable", message: unavailable },
      }, { status: 503 }));
      vi.stubGlobal("fetch", fetch);
      open(capAccount());
      enter("450");
      submit("Lower to $450.00");
      const title = await dialog().findByText("The monthly cap wasn't changed");
      const alert = title.closest("[role=alert]")!;
      expect(alert.getAttribute("data-variant")).toBe("destructive");
      expect(within(alert as HTMLElement).getByText(unavailable)).toBeTruthy();
      expect((field() as HTMLInputElement).value).toBe("450");
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("cancels without saving the edited value", () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      open(capAccount());
      enter("1000");
      submit("Cancel");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(normalizedText(capValue())).toContain("$412.30 of $500.00 spent this month");
      expect(fetch).not.toHaveBeenCalled();
    });

    it("closes on Save when the whole-dollar value is unchanged without sending a PATCH", () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      open(capAccount());
      enter("500.00");
      submit("Save");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(normalizedText(capValue())).toContain("$412.30 of $500.00 spent this month");
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});
