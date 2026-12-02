import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BalanceAlert, CreditChip, CreditRow, creditState, lasts, refillsItself, spendRate } from "../web/components/billing-banner";
import type { AutoTopUp, Billing, MonthlyCapControl } from "../web/lib/api";
import { chargeNow, chargeUsd, feeUsd, remainingTopUps, suggestedSettings, wholeDollars } from "../web/lib/billing";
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
  sessionStorage.clear();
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
    expect(screen.getByText(/No monthly cap/)).toBeTruthy();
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

  it.each([[0, "$0.00"], [-75.4, "−$75.40"]] as const)("shows a balance of %s in the empty-credit notice", (balanceUsd, amount) => {
    renderPage(billingWith({ balanceUsd, monthSpendUsd: 0 }));
    expect(screen.getByRole("status").textContent).toBe(`Your credit is ${amount}. Agents on included models can't run until you add credit.`);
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

// ---------------------------------------------------------------- auto top-up and the self-serve monthly cap

const VISA = { brand: "visa", last4: "4242", expMonth: 8, expYear: 2027 };
const autoWith = (overrides: Partial<AutoTopUp> = {}): AutoTopUp => ({
  available: true, enabled: true, status: "on", thresholdUsd: 10, amountUsd: 50, chargeUsd: 52.75,
  remainingThisMonth: { topUps: 2, chargeUsd: 105.5 }, card: VISA, ...overrides,
});
const capWith = (overrides: Partial<MonthlyCapControl> = {}): MonthlyCapControl =>
  ({ selfServe: true, minUsd: 1, maxUsd: 10_000, lastChange: null, ...overrides });
/** The designer's example account: $8.40 of credit, $412.30 spent of a $500 cap, Visa •• 4242, below $10 add $50. */
const account = (overrides: Partial<Billing> = {}): Billing => ({
  balanceUsd: 8.4, monthlyCapUsd: 500, monthSpendUsd: 412.3, busyAgents: { busy: 0, limit: 25 }, usage: [],
  monthlyCapControl: capWith(), autoTopUp: autoWith(), ...overrides,
});
/** $9.60 a day over the last seven full days, the example's recent spend. */
const ninePixty = (now = Date.now()) => [1, 2, 3, 4, 5, 6, 7].map(back => spend(back, 9.6, now));

interface Call { path: string; method: string; body: any }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/** Answers the console's API calls with `answer` (default: `{}`), and keeps them. */
function stubApi(answer: (call: Call) => Response | undefined = () => undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const call = { path: String(path).replace(/^\/console/, ""), method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return answer(call) ?? json({});
  }));
  return calls;
}
const writes = (calls: Call[]) => calls.filter(call => call.method !== "GET");

/** Billing whose `reload` reads `server.data`, as the shell's useApi does. */
function renderLive(initial: Billing) {
  const server = { data: initial };
  let show: (data: Billing) => void = () => {};
  const reload = vi.fn(async () => { show(server.data); });
  function Live() {
    const [data, setData] = useState(initial);
    show = setData;
    return (
      <BillingPage
        me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: data.balanceUsd, tier: "pro", busyAgents: { active: 0, limit: 25 } }}
        billing={{ data, error: undefined, loading: false, reload }}
      />
    );
  }
  render(<Live />);
  return { server, reload };
}
const row = (label: string) => screen.getByText(label, { selector: "dt, dt *" }).closest("div")!;
const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, " ").trim();

/** Match whole sentences that include inline Money spans. */
const copy = (words: string) => (_: string, node: Element | null) =>
  text(node) === words && !Array.from(node?.children ?? []).some(child => text(child) === words);

describe("auto top-up arithmetic", () => {
  it("accepts whole-dollar fractions and strips only commas and spaces", () => {
    expect(wholeDollars(" 1, 250.00 ")).toBe(1250);
    expect(wholeDollars("50.00")).toBe(50);
    for (const value of ["20.5", "10.50", "1e3", "-5", "50x", ""]) expect(wholeDollars(value)).toBeUndefined();
  });

  it("charges the amount plus 5.5%, rounded to the cent", () => {
    expect([25, 50, 100].map(feeUsd)).toEqual([1.38, 2.75, 5.5]);
    expect([25, 50, 100].map(chargeUsd)).toEqual([26.38, 52.75, 105.5]);
  });

  it("rounds spend headroom up and remaining automatic credit down to whole top-ups", () => {
    expect(remainingTopUps(500, 412.3, 8.4, undefined, 50)).toBe(2);
    expect(remainingTopUps(500, 412.3, 95, 0, 50)).toBe(0);
    expect(remainingTopUps(500, 412.3, 8.4, 450, 50)).toBe(1);
    expect(remainingTopUps(500, 0, 0, 451, 50)).toBe(0);
    expect(remainingTopUps(500, 0, 0, 600, 50)).toBe(0);
    expect(remainingTopUps(20, 20, -50, 0, 5)).toBe(0);
    expect(remainingTopUps(20, 0, -50, undefined, 25)).toBe(0);
    expect(remainingTopUps(500, 449.9999999, 0, 0, 50)).toBe(1);
  });

  it("charges now only under the amount with room left, chaining top-ups until credit clears it or the room runs out", () => {
    const base = { creditUsd: 8.4, capUsd: 500, spendUsd: 412.3, amountUsd: 50 };
    expect(chargeNow({ ...base, belowUsd: 10 })).toEqual({ topUps: 1, eachUsd: 52.75, totalUsd: 52.75, creditAddedUsd: 50 });
    expect(chargeNow({ ...base, belowUsd: 100 })).toEqual({ topUps: 2, eachUsd: 52.75, totalUsd: 105.5, creditAddedUsd: 100 });
    // The cap's room ($79.30) stops a longer chain.
    expect(chargeNow({ ...base, belowUsd: 400 })?.topUps).toBe(2);
    expect(chargeNow({ ...base, belowUsd: 400, monthCreditUsd: 450 })?.topUps).toBe(1);
    expect(chargeNow({ ...base, belowUsd: 400, monthCreditUsd: 475 })).toBeUndefined();
    expect(chargeNow({ ...base, belowUsd: 8 })).toBeUndefined();
    expect(chargeNow({ ...base, belowUsd: 10, spendUsd: 495 })).toBeUndefined();
    expect(chargeNow({ ...base, belowUsd: 10, capUsd: 0 })).toBeUndefined();
  });

  it("suggests about a day of spend below (at least $10) and three days to add", () => {
    expect(suggestedSettings(undefined)).toEqual({ belowUsd: 10, amountUsd: 25 });
    expect(suggestedSettings(9.6)).toEqual({ belowUsd: 10, amountUsd: 50 });
    expect(suggestedSettings(42)).toEqual({ belowUsd: 45, amountUsd: 250 });
  });

  it("suggests an Add amount at least as large as the threshold from $0.01 to $2,000 a day", () => {
    for (let cents = 1; cents <= 200_000; cents++) {
      const { belowUsd, amountUsd } = suggestedSettings(cents / 100);
      if (amountUsd < belowUsd) throw new Error(`At ${cents} cents a day, Add ${amountUsd} is below ${belowUsd}`);
    }
  });
});

describe("credit that refills itself", () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("is never low while auto top-up is on or charging; capped, paused and off can be", () => {
    // $8.40 at $2 a day lasts about four days: low, unless it refills.
    for (const status of ["on", "charging"] as const) {
      const data = account({ usage: week(), autoTopUp: autoWith({ status }) });
      expect(refillsItself(data)).toBe(true);
      expect(creditState(data)).toBe("ok");
    }
    for (const status of ["capped", "paused", "off"] as const) {
      const data = account({ usage: week(), autoTopUp: autoWith({ status, pausedReason: status === "paused" ? "card_declined" : undefined }) });
      expect(refillsItself(data)).toBe(false);
      expect(creditState(data)).toBe("low");
    }
    // Not available (Stripe off) refills nothing, and $0 is empty whatever refills it.
    expect(refillsItself(account({ autoTopUp: autoWith({ available: false }) }))).toBe(false);
    expect(creditState(account({ balanceUsd: 0, autoTopUp: autoWith({ status: "charging" }) }))).toBe("empty");
  });

  it("says so after the runway line: on, or a link to why it's paused, and nothing while off", () => {
    renderPage(account({ balanceUsd: 70, usage: week(), autoTopUp: autoWith({ status: "on" }) }));
    const runway = screen.getByText("Lasts about 5 weeks at your recent spend").parentElement!;
    expect(within(runway).getByText("Auto top-up on")).toBeTruthy();
    expect(within(runway).getByText("·").parentElement).toBe(within(runway).getByText("Auto top-up on").parentElement);
    expect(screen.queryByText("Running low")).toBeNull();
    cleanup();
    renderPage(account({ usage: week(), autoTopUp: autoWith({ status: "paused", pausedReason: "card_declined" }) }));
    expect(screen.getByRole("link", { name: "Auto top-up paused" }).getAttribute("href")).toBe("#auto-top-up");
    expect(screen.getByText("Running low")).toBeTruthy();
    expect(document.getElementById("auto-top-up")).toBeTruthy();
    cleanup();
    renderPage(account({ usage: week(), autoTopUp: autoWith({ status: "off", enabled: false }) }));
    expect(screen.queryByText(/Auto top-up (on|paused)/)).toBeNull();
  });
});

describe("Billing's auto top-up and monthly cap section", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] });
    stubApi();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("keeps today's monthly cap line on an older server, with no section and no card offer", () => {
    renderPage(billingWith({ monthlyCapUsd: 500, monthSpendUsd: 412.3 }));
    expect(text(row("Monthly cap"))).toContain("$412.30 of $500.00 spent this month");
    expect(screen.getByText("$412.30")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "About the monthly cap" }));
    expect(text(screen.getByText(/To change it, email/))).toBe("Once this month's spend reaches the cap, new runs stop until next month. To change it, email support@camelai.com.");
    expect(screen.queryByRole("heading", { name: /monthly cap/i })).toBeNull();
    expect(screen.queryByText("Auto top-up")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    expect(screen.queryByText("Save this card for auto top-up")).toBeNull();
  });

  it("shows the monthly cap alone while auto top-up isn't available, and no card offer", () => {
    renderPage(account({ autoTopUp: autoWith({ available: false }) }));
    expect(row("Monthly cap").closest("dl")?.firstElementChild).toBe(row("Monthly cap"));
    expect(screen.queryByRole("heading", { name: "Monthly cap" })).toBeNull();
    expect(screen.queryByText("Auto top-up")).toBeNull();
    expect(screen.queryByText("Card")).toBeNull();
    expect(text(row("Monthly cap"))).toContain("$412.30 of $500.00 spent this month");
    expect(screen.getByText(copy("What your account can run. Change the monthly cap here; to raise another limit, email support@camelai.com."))).toBeTruthy();
    expect(within(row("Monthly cap")).getByRole("button", { name: "Change" })).toBeTruthy();
    // The credit panel's old cap line is gone: the row says it.
    expect(screen.getAllByText(/spent this month/)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    expect(screen.queryByText("Save this card for auto top-up")).toBeNull();
  });

  it("leaves the cap read-only when camelRun manages billing", () => {
    renderPage(account({ monthlyCapControl: capWith({ selfServe: false }), autoTopUp: autoWith({ available: false }) }));
    expect(row("Monthly cap").closest("dl")?.firstElementChild).toBe(row("Monthly cap"));
    expect(screen.queryByRole("heading", { name: "Monthly cap" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    expect(text(row("Monthly cap"))).toContain("Managed by camelRun. To change it, email support@camelai.com.");
    fireEvent.click(screen.getByRole("button", { name: "About the monthly cap" }));
    expect(screen.getByText("This account is billed inside camelRun. To change the cap, ask the camelRun team.")).toBeTruthy();
  });

  it("reads auto top-up on with what's left this month, the card, and who changed the cap", () => {
    renderPage(account({ monthlyCapControl: capWith({ lastChange: { at: Date.now() - 3 * DAY, by: "console" } }) }));
    expect(screen.getByRole("heading", { name: "Auto top-up and monthly cap" })).toBeTruthy();
    expect(text(row("Auto top-up"))).toContain("Below $10.00, add $50.00Up to 2 more top-ups this month");
    expect(text(row("Card"))).toContain("Visa •• 4242, expires 08/27");
    expect(text(row("Monthly cap"))).toContain("Changed by you 3d ago");
    cleanup();
    renderPage(account({
      autoTopUp: autoWith({ remainingThisMonth: { topUps: 0, chargeUsd: 0 } }),
      monthlyCapControl: capWith({ lastChange: { at: Date.now() - 2 * 3_600_000, by: "api_key", keyPrefix: "cr_live_tnt_1.7c1e9a20b4d3_91fe..." } }),
    }));
    expect(text(row("Auto top-up"))).toContain("No more top-ups this month");
    expect(text(row("Monthly cap"))).toContain("Changed by an API key (…91fe) 2h ago");
    cleanup();
    renderPage(account({ monthlyCapControl: capWith({ lastChange: { at: Date.now() - 20 * DAY, by: "support" } }) }));
    expect(text(row("Monthly cap"))).toContain("Changed by camelRun support Nov 12");
  });

  it("words charging, both kinds of capped, a reached cap and no cap", () => {
    renderPage(account({ autoTopUp: autoWith({ status: "charging", charging: { amountUsd: 50, chargeUsd: 52.75, since: Date.now() } }) }));
    expect(text(row("Auto top-up"))).toContain("Charging $52.75 to add $50.00…");
    expect(row("Auto top-up").querySelector(".animate-spin")).toBeNull();
    cleanup();
    renderPage(account({ balanceUsd: 95, autoTopUp: autoWith({ status: "capped" }) }));
    expect(text(row("Auto top-up"))).toContain("Resumes Jan 1: your credit already reaches the monthly cap");
    expect(screen.getByText("Auto top-up resumes Jan 1").querySelector(".bg-destructive")).toBeNull();
    cleanup();
    renderPage(account({ monthSpendUsd: 512.4, autoTopUp: autoWith({ status: "capped" }) }));
    expect(text(row("Auto top-up"))).toContain("Resumes Jan 1: the monthly cap is reached");
    expect(within(row("Monthly cap")).getByText("Reached").getAttribute("data-tone")).toBe("attention");
    expect(text(row("Monthly cap"))).toContain("New runs can't start until Jan 1");
    cleanup();
    renderPage(account({ monthlyCapUsd: 0, autoTopUp: autoWith({ enabled: false, status: "off" }) }));
    expect(text(row("Monthly cap"))).toContain("No monthly cap");
    expect(screen.getByRole("button", { name: "Set cap" })).toBeTruthy();
  });

  it("shows the cap block and history together and makes raising it the primary action", () => {
    renderPage(account({
      balanceUsd: 1, usage: ninePixty(), monthlyCapUsd: 20, monthSpendUsd: 20,
      monthlyCapControl: capWith({ lastChange: { by: "api_key", keyPrefix: "cr_live_a1b2", at: Date.now() - 2 * DAY } }),
      autoTopUp: autoWith({ status: "capped" }),
    }));
    const credit = within(screen.getByRole("region", { name: "Credit" }));
    const link = credit.getByRole("link", { name: "Monthly cap reached · New runs can't start until Jan 1 (UTC)" });
    expect(link.getAttribute("href")).toBe("#auto-top-up");
    expect(link.querySelector(".bg-destructive")).toBeTruthy();
    expect(credit.queryByText(/Running low|Lasts|Auto top-up resumes/)).toBeNull();
    expect(text(row("Monthly cap"))).toContain("New runs can't start until Jan 1 · Changed by an API key (…a1b2) 2d ago");
    const add = credit.getByRole("button", { name: "Add credit" });
    expect(add.dataset.variant).toBe("outline");
    fireEvent.click(add);
    const warning = screen.getByRole("alert");
    expect(text(warning)).toBe("Your monthly cap is reached, so new credit won't start runs until you raise the cap or Jan 1 (UTC).");
    expect(warning.dataset.variant).toBe("warning");
    expect(warning.compareDocumentPosition(screen.getByRole("group", { name: "Amount" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const raise = screen.getByRole("button", { name: "Raise cap" });
    expect(raise.dataset.variant).toBe("default");
    fireEvent.click(raise);
    expect(screen.getByText("Your agents reached this cap. New runs can't start until Jan 1 (UTC).").closest("[role=alert]")?.getAttribute("data-variant")).toBe("warning");
  });

  it("explains both controls in their tips and keeps phone actions below their value", () => {
    renderPage(account());
    expect(screen.getByText("Charge your card when credit runs low, and set the most your agents can spend in a month.")).toBeTruthy();
    for (const label of ["Auto top-up", "Monthly cap"]) {
      expect(row(label).querySelector("dd")?.className).toContain("max-sm:[&>div]:basis-full");
    }
    fireEvent.click(screen.getByRole("button", { name: "About auto top-up" }));
    const tip = screen.getByRole("dialog");
    expect(within(tip).getByText("When your credit falls below your chosen level, auto top-up adds credit and charges your card for it, plus a 5.5% fee. In a calendar month it adds at most your monthly cap in credit, and it stops for the month once your spend plus your credit reaches the cap. If a charge fails, auto top-up pauses and this page says why.")).toBeTruthy();
    expect(text(tip)).not.toMatch(/webhook/i);
    fireEvent.click(screen.getByRole("button", { name: "About the monthly cap" }));
    expect(screen.getByText("When this month's spend reaches the cap, new runs can't start until the 1st (UTC). The cap also bounds auto top-up: it adds credit only while your spend plus your credit is under the cap.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Pricing docs/ })).toBeTruthy();
  });

  it("says why it's off, and a dispute forgets the card so turning on goes through Stripe", () => {
    const off = (offReason: AutoTopUp["offReason"], card: AutoTopUp["card"] = VISA) =>
      account({ autoTopUp: autoWith({ enabled: false, status: "off", offReason, offAt: Date.UTC(2026, 10, 28, 16), card }) });
    renderPage(off("refund"));
    expect(text(row("Auto top-up"))).toContain("OffTurned off after an auto top-up charge was refunded · Nov 28");
    cleanup();
    renderPage(off("api_key"));
    expect(text(row("Auto top-up"))).toContain("Turned off with an API key · Nov 28");
    cleanup();
    renderPage(off("dispute", null));
    expect(text(row("Auto top-up"))).toContain("Turned off after a card dispute; the card was removed · Nov 28");
    expect(screen.queryByText("Card", { selector: "dt" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(screen.getByRole("button", { name: "Save card, then charge $52.75" })).toBeTruthy();
  });

  it("shows activity by kind: automatic charges are Auto top-up, checkouts are Credit added, other changes keep their notes", () => {
    renderPage(account({
      recent: [
        { id: "1", refId: "stripe:pi_a", amountUsd: 50, kind: "topup", note: "Auto top-up", createdAt: Date.now() - 1 * DAY },
        { id: "2", refId: "stripe:pi_b", amountUsd: 100, kind: "topup", note: "Credit top-up (Stripe)", createdAt: Date.now() - 2 * DAY },
        { id: "3", refId: "pi_c", amountUsd: 20, kind: "purchase", note: "Credit purchase", createdAt: Date.now() - 3 * DAY },
        { id: "4", refId: "re_d", amountUsd: -50, kind: "refund", note: "Refund: auto top-up", createdAt: Date.now() - 4 * DAY },
        { id: "5", refId: "g", amountUsd: 25, kind: "grant", note: "Startup program credit", createdAt: Date.now() - 5 * DAY },
        { id: "6", refId: "a", amountUsd: -1, kind: "adjustment", note: "Fixed a double charge", createdAt: Date.now() - 6 * DAY },
        { id: "7", refId: "stripe:pi_e", amountUsd: 50, kind: "topup", note: "auto top-up", createdAt: Date.now() - 7 * DAY },
      ],
    }));
    const activity = screen.getByRole("heading", { name: "Activity" }).closest("section")!;
    const names = [...activity.querySelectorAll("tbody tr")].map(tr => tr.querySelector("td")!.firstElementChild!.textContent);
    expect(names).toEqual(["Auto top-up", "Credit added", "Credit added", "Refund: auto top-up", "Startup program credit", "Fixed a double charge", "Credit added"]);
    expect(activity.textContent).not.toMatch(/charged to/);
  });
});

describe("auto top-up paused", () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const paused = (pausedReason: AutoTopUp["pausedReason"], overrides: Partial<Billing> = {}, auto: Partial<AutoTopUp> = {}) =>
    account({ autoTopUp: autoWith({ status: "paused", pausedReason, pausedAt: Date.now() - 2 * 60_000, ...auto }), ...overrides });
  const alertText = () => text(screen.getByText("Auto top-up is paused").closest("[data-slot=alert]"));

  it("says why above the rows, marks the row, and offers the fix", () => {
    stubApi();
    const cases: [AutoTopUp["pausedReason"], string, string[], Partial<AutoTopUp>?][] = [
      ["card_declined", "Visa •• 4242 was declined. Try again charges $52.75 now, or replace the card below.", ["Try again"]],
      ["insufficient_funds", "Visa •• 4242 was declined for insufficient funds. Try again charges $52.75 now, or replace the card below.", ["Try again"]],
      ["authentication_required", "Your bank wants you to approve charges on Visa •• 4242. Pay once on Stripe to confirm the card; auto top-up then turns back on once that payment's credit arrives.", ["Confirm card"]],
      ["card_expired", "Visa •• 4242 has expired (11/26). Save a new card to turn auto top-up back on.", ["Replace card"], { card: { ...VISA, expMonth: 11, expYear: 2026 } }],
      ["card_missing", "There's no card saved. Save one to turn auto top-up back on.", ["Add card"], { card: null }],
      ["needs_review", "Your $52.75 auto top-up charge of Dec 2 didn't confirm, and camelRun support is checking it. If it went through, its $50.00 of credit is added; if not, nothing was taken. Nothing more is charged until then; adding credit yourself is a separate charge.", []],
    ];
    for (const [reason, sentence, actions, auto] of cases) {
      renderPage(paused(reason, {}, auto));
      expect(alertText()).toContain(sentence);
      const alert = screen.getByText("Auto top-up is paused").closest("[data-slot=alert]")!;
      expect(within(alert as HTMLElement).queryAllByRole("button").map(button => button.textContent)).toEqual(actions);
      expect(text(row("Auto top-up").querySelector("dd > span"))).toBe("Below $10.00, add $50.00Paused");
      expect(row("Auto top-up").querySelector("[data-tone]")).toBeNull();
      for (const button of alert.querySelectorAll("button")) {
        expect(button.dataset.variant).toBe("outline");
        expect(button.dataset.size).toBe("sm");
      }
      if (reason === "card_expired") {
        expect(text(row("Card"))).toContain("Visa •• 4242, expired 11/26");
        expect(within(row("Card")).queryByRole("button", { name: "Replace" })).toBeNull();
        expect(within(row("Card")).getByRole("button", { name: "More actions" })).toBeTruthy();
      }
      if (reason === "card_missing") expect(within(row("Card")).queryByRole("button")).toBeNull();
      if (reason !== "card_missing" && reason !== "needs_review") expect(alertText()).toContain("Last tried 2m ago");
      if (reason === "card_missing") expect(text(row("Card"))).toContain("No card saved");
      cleanup();
    }
  });

  it("previews only the remaining automatic credit for both retrying and replacing the card", () => {
    renderPage(paused("card_declined", {}, { thresholdUsd: 150, monthCreditUsd: 450 }));
    expect(alertText()).toContain("Try again charges $52.75 now, or replace the card below.");
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(screen.getByRole("button", { name: "Save card, then charge $52.75" })).toBeTruthy();
  });

  it("is red when credit is gone, and names a chained charge", () => {
    stubApi();
    renderPage(paused("card_declined", { balanceUsd: 0 }, { thresholdUsd: 100 }));
    expect(screen.getByText("Auto top-up is paused").closest("[data-slot=alert]")!.getAttribute("data-variant")).toBe("destructive");
    expect(alertText()).toContain("Try again charges $105.50 now (2 top-ups of $52.75, adding $100.00 of credit), or replace the card below.");
  });

  it("resumes without a charge when credit is over the amount, and always confirms what it said", async () => {
    const calls = stubApi(call => (call.method === "PATCH" ? json({}) : undefined));
    const { reload } = renderLive(paused("card_declined", { balanceUsd: 47.83 }));
    expect(alertText()).toContain("Visa •• 4242 was declined. Resume to try again when credit falls below $10.00, or replace the card below.");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(writes(calls)).toEqual([{ path: "/v2/billing", method: "PATCH", body: { autoTopUp: { enabled: true }, confirm: true } }]);
  });

  it("says what went wrong when Try again doesn't take", async () => {
    stubApi(call => (call.method === "PATCH" ? json({ error: { code: "card_required", message: "Save a card first." } }, 409) : undefined));
    renderLive(paused("card_declined"));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Auto top-up is still paused")).toBeTruthy();
  });

  it("reports the successful charge after Try again, once and dismissibly", async () => {
    stubApi();
    const { server, reload } = renderLive(paused("card_declined"));
    server.data = account({ autoTopUp: autoWith({ status: "charging" }) });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(copy("Charging $52.75 to add $50.00…"));
    server.data = account({ autoTopUp: autoWith({ lastCharge: { status: "succeeded", at: Date.now(), amountUsd: 50, chargeUsd: 52.75 } }) });
    await act(reload);
    const status = screen.getByRole("status");
    expect(text(status)).toContain("Auto top-up added $50.00. Visa •• 4242 was charged $52.75.");
    fireEvent.click(within(status).getByRole("button", { name: "Dismiss" }));
    await act(reload);
    expect(screen.queryByRole("status")).toBeNull();
    cleanup();
    renderPage(server.data);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("turns off at once, without asking", async () => {
    const calls = stubApi(call => (call.method === "PATCH" ? json({}) : undefined));
    renderLive(account());
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(writes(calls)).toEqual([{ path: "/v2/billing", method: "PATCH", body: { autoTopUp: { enabled: false } } }]));
  });
});

describe("the auto top-up dialog", () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const off = (overrides: Partial<Billing> = {}, auto: Partial<AutoTopUp> = {}) =>
    account({ autoTopUp: autoWith({ enabled: false, status: "off", thresholdUsd: null, amountUsd: null, chargeUsd: null, remainingThisMonth: { topUps: 0, chargeUsd: 0 }, ...auto }), ...overrides });
  const dialog = () => screen.getByRole("dialog");
  const set = (label: string, value: string) => fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });

  it("suggests amounts from the recent spend and says how long each lasts, the fee, the month's most, and the card", () => {
    stubApi();
    renderPage(off({ balanceUsd: 47.83, usage: ninePixty() }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(within(dialog()).getByText("Turn on auto top-up")).toBeTruthy();
    expect(within(dialog()).queryByText(/first amount/)).toBeNull();
    expect((within(dialog()).getByLabelText("When credit falls below") as HTMLInputElement).value).toBe("10");
    expect((within(dialog()).getByLabelText("Add") as HTMLInputElement).value).toBe("50");
    expect(within(dialog()).getByText("About a day at your recent spend.")).toBeTruthy();
    expect(within(dialog()).getByText("About 5 days at your recent spend.")).toBeTruthy();
    expect(text(within(dialog()).getByText("Each charge").closest("dl"))).toBe("Credit$50.00Processing fee (5.5%)$2.75Each charge$52.75");
    // $500 − $412.30 − $47.83 leaves $39.87: one more top-up.
    expect(within(dialog()).getByText(copy("Your $500.00 monthly cap allows 1 more top-up this month: $50.00 of credit, $52.75 charged with fees."))).toBeTruthy();
    expect(text(within(dialog()).getByText(/^Card:/))).toBe("Card: Visa •• 4242, expires 08/27");
    expect(within(dialog()).queryByRole("link", { name: /webhook/i })).toBeNull();
    set("When credit falls below", "2");
    expect(within(dialog()).getByText("About 5 hours at your recent spend, little time to fix a declined card.")).toBeTruthy();
    // No rate yet: the ranges, and $10 / $25.
    cleanup();
    renderPage(off({ balanceUsd: 47.83 }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect((within(dialog()).getByLabelText("Add") as HTMLInputElement).value).toBe("25");
    expect(within(dialog()).getByText("From $1 to $1,000.")).toBeTruthy();
    expect(within(dialog()).getByText("From $5 to $1,000.")).toBeTruthy();
  });

  it("turns on with a saved card, without confirm when nothing is charged now", async () => {
    const calls = stubApi(call => (call.method === "PATCH" ? json({}) : undefined));
    renderLive(off({ balanceUsd: 47.83 }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    set("When credit falls below", "10");
    set("Add", "50");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes(calls)).toEqual([{ path: "/v2/billing", method: "PATCH", body: { autoTopUp: { enabled: true, thresholdUsd: 10, amountUsd: 50 } } }]);
  });

  it("names the charge now on the button and confirms it, one top-up or a chain", async () => {
    const calls = stubApi(call => (call.method === "PATCH" ? json({}) : undefined));
    renderLive(off());
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    set("When credit falls below", "10");
    set("Add", "50");
    expect(within(dialog()).getByText(copy("Your credit ($8.40) is below $10.00, so turning this on charges $52.75 to Visa •• 4242 now, adding $50.00 of credit."))).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Turn on and charge $52.75" })).toBeTruthy();
    cleanup();
    renderLive(off({ balanceUsd: -75.4 }, { thresholdUsd: 10, amountUsd: 50 }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(within(dialog()).getByText(copy("Your credit (−$75.40) is below $10.00, so turning this on charges $105.50 to Visa •• 4242 now: 2 top-ups of $52.75, adding $100.00 of credit."))).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Turn on and charge $105.50" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0].body).toEqual({ autoTopUp: { enabled: true, thresholdUsd: 10, amountUsd: 50 }, confirm: true });
  });

  it("saving an edit says when it charges now", () => {
    stubApi();
    renderPage(account({ balanceUsd: 12 }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(within(dialog()).getByText("Auto top-up")).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Save" })).toBeTruthy();
    set("When credit falls below", "15");
    expect(within(dialog()).getByText(copy("Your credit ($12.00) is below $15.00, so saving charges $52.75 to Visa •• 4242 now, adding $50.00 of credit."))).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Save and charge $52.75" })).toBeTruthy();
  });

  it("with no card, saves one on Stripe first and says it's charged once saved", async () => {
    const calls = stubApi(call => (call.path === "/v2/billing/card" ? json({ url: "#stripe" }) : undefined));
    renderPage(off({}, { card: null }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    set("When credit falls below", "10");
    set("Add", "50");
    expect(within(dialog()).getByText(copy("You'll save a card on Stripe's page. Once it's saved, auto top-up turns on and charges it $52.75, because your credit ($8.40) is under $10.00."))).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Save card, then charge $52.75" }));
    await waitFor(() => expect(window.location.hash).toBe("#stripe"));
    expect(writes(calls)).toEqual([{ path: "/v2/billing/card", method: "POST", body: { autoTopUp: { thresholdUsd: 10, amountUsd: 50 }, confirm: true } }]);
    expect(JSON.parse(sessionStorage.getItem("camelrun:billing:stripe-exit")!)).toEqual({ status: "off", card: null, balanceUsd: 8.4, setupWithSettings: true });
  });

  it("edits the amounts in place while paused with no card, and charges nothing", async () => {
    const calls = stubApi(call => (call.method === "PATCH" ? json({}) : undefined));
    renderLive(account({ autoTopUp: autoWith({ status: "paused", pausedReason: "card_missing", card: null }) }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(within(dialog()).getByText("No card saved.")).toBeTruthy();
    set("When credit falls below", "20");
    expect(within(dialog()).queryByText(/^Your credit/)).toBeNull();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes(calls)).toEqual([{ path: "/v2/billing", method: "PATCH", body: { autoTopUp: { thresholdUsd: 20, amountUsd: 50 } } }]));
  });

  it("checks the amounts on submit and says what's wrong under each", () => {
    const calls = stubApi();
    renderPage(off());
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    set("When credit falls below", "0");
    set("Add", "2");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Turn on" }));
    expect(within(dialog()).getByText("Enter whole dollars from $1 to $1,000.")).toBeTruthy();
    expect(within(dialog()).getByText("Enter whole dollars from $5 to $1,000.")).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it("blocks an Add above the lowered cap and accepts the exact cap", async () => {
    const calls = stubApi();
    const { server } = renderLive(account({ monthSpendUsd: 5, balanceUsd: 40 }));
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    set("Monthly cap", "20");
    server.data = { ...server.data, monthlyCapUsd: 20 };
    fireEvent.click(within(dialog()).getByRole("button", { name: "Lower to $20.00" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    set("Add", "25");
    const add = within(dialog()).getByRole("textbox", { name: "Add" });
    const words = "Auto top-up can't add more than your monthly cap ($20.00) in a month. Lower the amount or raise the cap.";
    expect(add.getAttribute("aria-invalid")).toBe("true");
    expect(text(document.getElementById(add.getAttribute("aria-describedby")!))).toBe(words);
    expect(within(dialog()).getByText(copy(words)).querySelector(".font-mono")?.textContent).toBe("$20.00");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(document.activeElement).toBe(add));
    expect(writes(calls).map(call => call.body)).toEqual([{ monthlyCapUsd: 20, confirm: true }]);
    set("Add", "20");
    expect(add.hasAttribute("aria-invalid")).toBe(false);
    fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes(calls)[1]?.body).toEqual({ autoTopUp: { thresholdUsd: 10, amountUsd: 20 } }));
  });

  it("explains an Add below the threshold while typing and marks it invalid on submit, after range and cap errors", async () => {
    const calls = stubApi();
    renderPage(account({ monthlyCapUsd: 50 }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    set("When credit falls below", "60");
    const add = within(dialog()).getByLabelText("Add");
    const help = () => text(document.getElementById(add.getAttribute("aria-describedby")!));
    const rule = "Add at least $60, so one top-up brings your credit back to $60 or more, even from $0.";
    expect(add.hasAttribute("aria-invalid")).toBe(false);
    expect(help()).toBe(rule);
    await waitFor(() => expect(within(dialog()).queryByText("Each charge")).toBeNull());
    fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
    expect(add.getAttribute("aria-invalid")).toBe("true");
    expect(help()).toBe(rule);
    await waitFor(() => expect(document.activeElement).toBe(add));
    set("When credit falls below", "1000");
    expect(help()).toBe("Add at least $1,000, so one top-up brings your credit back to $1,000 or more, even from $0.");
    set("Add", "55");
    expect(help()).toBe("Auto top-up can't add more than your monthly cap ($50.00) in a month. Lower the amount or raise the cap.");
    for (const value of ["2", "1001"]) {
      set("Add", value);
      expect(help()).toBe("Enter whole dollars from $5 to $1,000.");
    }
    set("Add", "5.5");
    expect(help()).toBe("Use whole dollars, like 50.");
    expect(writes(calls)).toHaveLength(0);
  });

  it("explains an amount_above_monthly_cap conflict with the refreshed cap in the dialog error", async () => {
    const calls = stubApi(() => json({ error: { code: "amount_above_monthly_cap", message: "Amount exceeds cap." } }, 409));
    const { server } = renderLive(account({ balanceUsd: 40 }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    set("Add", "25");
    server.data = { ...server.data, monthlyCapUsd: 20 };
    fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
    const alert = (await within(dialog()).findByText("Changes weren't saved")).closest("[role=alert]")!;
    expect(text(alert)).toContain("Auto top-up can't add more than your monthly cap ($20.00) in a month. Lower the amount or raise the cap.");
    expect(alert.querySelector(".font-mono")?.textContent).toBe("$20.00");
    expect(writes(calls)).toHaveLength(1);
  });

  it("uses this month's automatic credit for the row, bound and charge preview", () => {
    renderPage(account({ balanceUsd: -75.4, autoTopUp: autoWith({ monthCreditUsd: 450 }) }));
    expect(text(row("Auto top-up"))).toContain("Up to 1 more top-up this month");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(text(dialog())).toContain("1 more top-up this month: $50.00 of credit, $52.75 charged with fees.");
    expect(within(dialog()).getByRole("button", { name: "Save and charge $52.75" })).toBeTruthy();
    cleanup();
    renderPage(account({ autoTopUp: autoWith({ status: "capped", monthCreditUsd: 475 }) }));
    expect(text(row("Auto top-up"))).toContain("No more top-ups this month");
  });

  it("preserves decimals in both fields and submits integral amounts", async () => {
    const calls = stubApi();
    renderPage(off({ balanceUsd: 80 }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    set("When credit falls below", "20.5");
    set("Add", "10.50");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Turn on" }));
    expect(within(dialog()).getAllByText("Use whole dollars, like 50.")).toHaveLength(2);
    expect((within(dialog()).getByLabelText("Add") as HTMLInputElement).value).toBe("10.50");
    expect(writes(calls)).toHaveLength(0);
    set("When credit falls below", " 10.00");
    set("Add", "50.00");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(writes(calls)[0]?.body).toEqual({ autoTopUp: { enabled: true, thresholdUsd: 10, amountUsd: 50 } }));
  });

  it("orders the charge, breakdown, bound and card, and hides the bound above three", () => {
    stubApi();
    renderPage(account());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const bound = within(dialog()).getByText(copy("Your $500.00 monthly cap allows up to 2 more top-ups this month: $100.00 of credit, $105.50 charged with fees."));
    const order = [within(dialog()).getByLabelText("Add"), within(dialog()).getByRole("alert"), dialog().querySelector("dl")!, bound, within(dialog()).getByText(/^Card:/)];
    for (const [i, item] of order.slice(1).entries()) expect(order[i].compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    renderPage(account({ monthSpendUsd: 0, balanceUsd: 10 }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(text(dialog())).not.toContain("monthly cap allows");
    cleanup();
    renderPage(account({ monthSpendUsd: 499, balanceUsd: 10 }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(text(dialog())).toContain("Your $500.00 monthly cap allows no more top-ups this month. They start again Jan 1.");
  });

  it("shows the API's charge when credit moved since the page loaded, and the next click confirms it", async () => {
    let first = true;
    const calls = stubApi(call => {
      if (call.method !== "PATCH") return undefined;
      if (first) {
        first = false;
        return json({
          error: { code: "confirmation_required", message: "Send confirm: true to apply it." },
          effect: { chargesNow: { topUps: 2, chargeUsd: 52.76 }, chargesNowUsd: 52.76, message: "Two top-ups are needed." },
        }, 409);
      }
      return json({});
    });
    const { server } = renderLive(off({ balanceUsd: 47.83 }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    set("When credit falls below", "10");
    set("Add", "25");
    server.data = { ...server.data, balanceUsd: -25.4 };
    fireEvent.click(within(dialog()).getByRole("button", { name: "Turn on" }));
    const confirm = await within(dialog()).findByRole("button", { name: "Turn on and charge $52.76" });
    expect(within(dialog()).getByText(copy("Your credit (−$25.40) is below $10.00, so turning this on charges $52.76 to Visa •• 4242 now: 2 top-ups of $26.38, adding $50.00 of credit."))).toBeTruthy();
    fireEvent.click(confirm);
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1].body).toMatchObject({ confirm: true });
  });

  it("asks for a monthly cap first when there's none", () => {
    stubApi();
    renderPage(off({ monthlyCapUsd: 0 }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(within(dialog()).getByText("Set a monthly cap first")).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Set monthly cap" }));
    expect(within(dialog()).getByText("Monthly cap", { selector: "h2" })).toBeTruthy();
  });
});

describe("the monthly cap dialog", () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const dialog = () => screen.getByRole("dialog");
  const open = (data: Billing) => {
    renderPage(data);
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
  };
  const type = (value: string) => fireEvent.change(within(dialog()).getByLabelText("Monthly cap"), { target: { value } });
  const block = () => text(dialog().querySelector("[data-slot=collapsible-content] [data-slot=alert]"));
  const primary = () => dialog().querySelector<HTMLButtonElement>("button[type=submit]")!;

  it("says what each new cap does, and the button names it", () => {
    stubApi();
    open(account({ usage: ninePixty(), autoTopUp: autoWith({ enabled: false, status: "off" }) }));
    expect(text(within(dialog()).getByText(/^Spent this month/))).toBe("Spent this month: $412.30 · recent spend $9.60 a day");
    expect(primary().disabled).toBe(false);
    expect(primary().textContent).toBe("Save");
    type("1000");
    expect(block()).toBe("Your agents can spend up to $587.70 more this month.");
    expect(primary().textContent).toBe("Raise to $1,000.00");
    type("450");
    expect(block()).toBe("At your recent spend you'll reach it around Dec 6. New runs then can't start until Jan 1 (UTC).");
    expect(primary().textContent).toBe("Lower to $450.00");
    type("420");
    expect(block()).toBe("At your recent spend, agents reach this cap in about 19 hours. New runs then can't start until Jan 1 (UTC).");
    expect(primary().textContent).toBe("Lower to $420.00");
    type("400");
    expect(block()).toBe("You've spent $412.30 this month, so new runs can't start until Jan 1 (UTC).");
    expect(primary().textContent).toBe("Lower and stop new runs");
    expect(primary().getAttribute("data-variant")).toBe("default");
  });

  it("adds what auto top-up can charge while it's on", () => {
    stubApi();
    open(account({ usage: ninePixty() }));
    type("1000");
    expect(block()).toBe("Your agents can spend up to $587.70 more this month, and auto top-up can add up to 12 more top-ups ($600.00 of credit, $633.00 with fees).");
    type("450");
    expect(block()).toBe("At your recent spend you'll reach it around Dec 6. New runs then can't start until Jan 1 (UTC). Auto top-up can add up to 1 more top-up ($50.00 of credit, $52.75 with fees).");
    type("400");
    expect(block()).toBe("You've spent $412.30 this month, so new runs can't start until Jan 1 (UTC). Auto top-up stops too.");
  });

  it("keeps purchased automatic credit against both a raised and a lowered cap", () => {
    open(account({ monthSpendUsd: 0, autoTopUp: autoWith({ monthCreditUsd: 425 }) }));
    type("550");
    expect(block()).toContain("auto top-up can add up to 2 more top-ups ($100.00 of credit, $105.50 with fees).");
    type("450");
    expect(block()).toContain("Auto top-up can add no more top-ups this month.");
  });

  it("counts the credit from a charging top-up once in both dialogs", () => {
    stubApi();
    const data = account({
      monthlyCapUsd: 100, monthSpendUsd: 80, balanceUsd: 1,
      autoTopUp: autoWith({
        status: "charging", amountUsd: 10, chargeUsd: 10.55, monthCreditUsd: 10,
        charging: { amountUsd: 10, chargeUsd: 10.55, since: Date.now(), sentToStripe: true },
        // An older server can still report two top-ups based on the posted balance.
        remainingThisMonth: { topUps: 2, chargeUsd: 21.1 },
      }),
    });
    renderPage(data);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(text(dialog())).toContain("Your $100.00 monthly cap allows 1 more top-up this month: $10.00 of credit, $10.55 charged with fees.");
    expect(within(dialog()).getByRole("button", { name: /^Save$/ })).toBeTruthy();
    cleanup();

    open({ ...data, monthlyCapUsd: 99 });
    type("100");
    expect(block()).toBe("Your agents can spend up to $20.00 more this month, and auto top-up can add up to 1 more top-up ($10.00 of credit, $10.55 with fees).");
  });

  it.each([true, false, undefined])("describes the open charge when lowering the cap with sentToStripe=%s", sentToStripe => {
    const charging = { amountUsd: 25, chargeUsd: 26.38, since: Date.now(), ...(sentToStripe === undefined ? {} : { sentToStripe }) };
    open(account({ usage: ninePixty(), autoTopUp: autoWith({ status: "charging", charging }) }));
    const charge = "$26.38 charge to add $25.00 is already under way and can't be stopped.";
    const stops = sentToStripe ? ` Auto top-up stops too, but a ${charge}` : " Auto top-up stops too.";
    const topUps = sentToStripe ? ` A ${charge} After it, auto top-up can ` : " Auto top-up can ";
    const noTopUps = sentToStripe ? ` A ${charge} After it, auto top-up won't charge again this month.` : " Auto top-up can add no more top-ups this month.";
    function check(value: string, variant: string, words: string) {
      type(value);
      expect(within(dialog()).getByRole("alert").getAttribute("data-variant")).toBe(variant);
      expect(block()).toBe(words);
    }
    check("400", "destructive", `You've spent $412.30 this month, so new runs can't start until Jan 1 (UTC).${stops}`);
    check("450", "warning", `At your recent spend you'll reach it around Dec 6. New runs then can't start until Jan 1 (UTC).${topUps}add up to 1 more top-up ($50.00 of credit, $52.75 with fees).`);
    check("420", "warning", `At your recent spend, agents reach this cap in about 19 hours. New runs then can't start until Jan 1 (UTC).${noTopUps}`);
    check("1000", "default", "Your agents can spend up to $587.70 more this month, and auto top-up can add up to 12 more top-ups ($600.00 of credit, $633.00 with fees).");
    vi.setSystemTime(Date.UTC(2026, 11, 31, 12));
    check("480", "default", `Your agents can spend up to $67.70 more this month.${topUps}add up to 1 more top-up ($50.00 of credit, $52.75 with fees).`);
    check("420", "default", `Your agents can spend up to $7.70 more this month.${noTopUps}`);
  });

  it("stops at $10,000 and points to support, and checks the value on submit", () => {
    const calls = stubApi();
    open(account());
    type("20000");
    expect(text(within(dialog()).getByRole("alert"))).toBe("Above $10,000, email support@camelai.com.");
    expect(primary().disabled).toBe(false);
    type("");
    fireEvent.click(primary());
    expect(within(dialog()).getByText("Use whole dollars, like 50.")).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it("focuses the cap on an unchanged, fractional or excessive submission and sends 50.00 as 50", async () => {
    const calls = stubApi();
    open(account());
    const field = within(dialog()).getByLabelText("Monthly cap") as HTMLInputElement;
    expect(field.parentElement?.textContent).toContain("$");
    for (const [value, message] of [["500.00", "Enter a new cap."], ["20.5", "Use whole dollars, like 50."], ["10.50", "Use whole dollars, like 50."], ["10,001", "Above $10,000, email support@camelai.com."]]) {
      type(value);
      primary().focus();
      fireEvent.click(primary());
      expect(text(dialog().querySelector("#monthly-cap-help"))).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(field));
    }
    expect(writes(calls)).toHaveLength(0);
    type("50.00");
    fireEvent.click(primary());
    await waitFor(() => expect(writes(calls)[0]?.body).toEqual({ monthlyCapUsd: 50, confirm: true }));
  });

  it("projects only a cap reached before the UTC reset and names exhausted top-ups", () => {
    stubApi();
    open(account({ balanceUsd: 100, usage: ninePixty() }));
    type("440");
    expect(block()).toBe("At your recent spend you'll reach it around Dec 5. New runs then can't start until Jan 1 (UTC). Auto top-up won't charge again this month.");
    vi.setSystemTime(Date.UTC(2026, 11, 31, 12));
    type("450");
    expect(block()).toBe("Your agents can spend up to $37.70 more this month. Auto top-up can add no more top-ups this month.");
  });

  it("lets support's cap above $10,000 be lowered here", () => {
    stubApi();
    open(account({ monthlyCapUsd: 25_000 }));
    expect(text(within(dialog()).getByText(/camelRun support set this cap/))).toBe("camelRun support set this cap. You can lower it here; to go above $10,000 again, email support@camelai.com.");
    expect(primary().disabled).toBe(false);
    type("5000");
    expect(primary().textContent).toBe("Lower to $5,000.00");
  });

  it("confirms the change it showed, and says when it wasn't changed", async () => {
    let fail = true;
    const calls = stubApi(call => {
      if (call.method !== "PATCH") return undefined;
      if (fail) { fail = false; return json({ error: { code: "error", message: "Billing settings aren't available on this account yet. Try again later today." } }, 503); }
      return json({});
    });
    renderLive(account());
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    type("1000");
    fireEvent.click(primary());
    expect(await within(dialog()).findByText("The monthly cap wasn't changed")).toBeTruthy();
    fireEvent.click(primary());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes(calls).map(call => call.body)).toEqual([{ monthlyCapUsd: 1000, confirm: true }, { monthlyCapUsd: 1000, confirm: true }]);
  });
});

describe("the card", () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("replaces on Stripe, saying a paused auto top-up turns back on and what it charges then", async () => {
    const calls = stubApi(call => (call.path === "/v2/billing/card" ? json({ url: "#stripe-setup" }) : undefined));
    renderPage(account({ autoTopUp: autoWith({ status: "paused", pausedReason: "card_expired" }) }));
    fireEvent.click(screen.getByRole("button", { name: "Replace card" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(copy("You'll save a card on Stripe's page. Once it's saved, auto top-up turns back on and charges it $52.75, because your credit ($8.40) is under $10.00."))).toBeTruthy();
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save card, then charge $52.75" }));
    await waitFor(() => expect(window.location.hash).toBe("#stripe-setup"));
    expect(writes(calls)).toEqual([{ path: "/v2/billing/card", method: "POST", body: { confirm: true } }]);
  });

  it("adds a card when none is saved, with no charge warning while auto top-up is on", () => {
    stubApi();
    renderPage(account({ balanceUsd: 40, autoTopUp: autoWith({ status: "paused", pausedReason: "card_missing", card: null }) }));
    fireEvent.click(screen.getByRole("button", { name: "Add card" }));
    expect(within(screen.getByRole("dialog")).getByText("Add card")).toBeTruthy();
    expect(within(screen.getByRole("dialog")).getByText("You'll save a card on Stripe's page. Nothing is charged there.")).toBeTruthy();
    cleanup();
    renderPage(account({ balanceUsd: 40 }));
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(screen.queryByText(/turns back on/)).toBeNull();
  });

  it("removes after asking, and says auto top-up turns off", async () => {
    const calls = stubApi(call => (call.method === "DELETE" ? json({}) : undefined));
    const { reload } = renderLive(account());
    fireEvent.click(within(row("Card")).getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove card…" }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Remove Visa •• 4242?")).toBeTruthy();
    expect(within(dialog).getByText("Auto top-up turns off too, and you'll add credit yourself.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove card" }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(writes(calls)).toEqual([{ path: "/v2/billing/card", method: "DELETE", body: undefined }]);
    cleanup();
    renderPage(account({ autoTopUp: autoWith({ enabled: false, status: "off" }) }));
    fireEvent.click(within(row("Card")).getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove card…" }));
    expect(screen.getByText("It's no longer saved. You can save a card again any time.")).toBeTruthy();
  });

  it("names a chain before saving the replacement card and the runway before removal", async () => {
    renderPage(account({ autoTopUp: autoWith({ status: "paused", pausedReason: "card_declined", thresholdUsd: 100 }) }));
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(within(screen.getByRole("dialog")).getByText(copy("You'll save a card on Stripe's page. Once it's saved, auto top-up turns back on and charges it $105.50 (2 top-ups of $52.75, adding $100.00 of credit), because your credit ($8.40) is under $100.00."))).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save card, then charge $105.50" })).toBeTruthy();
    cleanup();
    renderPage(account({ balanceUsd: 47.83, usage: ninePixty() }));
    fireEvent.click(within(row("Card")).getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove card…" }));
    expect(text(screen.getByRole("alertdialog"))).toContain("Auto top-up turns off too, and you'll add credit yourself. Your $47.83 lasts about 5 days at your recent spend.");
  });

  it("confirms a card the bank wants approved with one payment of the top-up amount", async () => {
    const calls = stubApi(call => (call.path === "/v2/billing/checkout" ? json({ url: "#stripe-pay" }) : undefined));
    renderPage(account({ autoTopUp: autoWith({ status: "paused", pausedReason: "authentication_required" }) }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm card" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Confirm your card")).toBeTruthy();
    expect(text(within(dialog).getByText("Total").closest("dl"))).toBe("Credit$50.00Processing fee (5.5%)$2.75Total$52.75");
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue to payment" }));
    await waitFor(() => expect(window.location.hash).toBe("#stripe-pay"));
    expect(writes(calls)[0].body).toMatchObject({ amountUsd: 50, saveCard: true, requestId: expect.any(String) });
  });

  it("offers to save the card in Add credit only when auto top-up is available and no card is saved", async () => {
    const calls = stubApi(call => (call.path === "/v2/billing/checkout" ? json({ url: "#stripe-checkout" }) : undefined));
    renderPage(account({ autoTopUp: autoWith({ enabled: false, status: "off", card: null }) }));
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    expect(screen.getByText("Next, you'll choose when auto top-up adds credit.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /Save this card for auto top-up/ }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0].body).toMatchObject({ amountUsd: 10, saveCard: true });
    expect(JSON.parse(sessionStorage.getItem("camelrun:billing:stripe-exit")!).balanceUsd).toBe(8.4);
    cleanup();
    renderPage(account());
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    expect(screen.queryByText("Save this card for auto top-up")).toBeNull();
  });
});

describe("a payment followed by an automatic top-up", () => {
  const message = (credit: string) => `With this payment's ${credit} of credit, your credit will be $5.00, under $100.00, so auto top-up then charges $1,055.00 to your card, adding $1,000.00 of credit.`;
  function checkout(credit: string) {
    return stubApi(call => {
      if (call.path !== "/v2/billing/checkout") return undefined;
      if (!call.body.saveCard || call.body.confirm) return json({ url: "#stripe-payment" });
      const words = `${message(credit)} Send confirm: true to apply it.`;
      return json({
        error: { code: "confirmation_required", message: words },
        effect: { chargesNow: { topUps: 1, chargeUsd: 1055 }, message: words },
      }, 409);
    });
  }

  function open(action: "Add credit" | "Confirm card") {
    const addCredit = action === "Add credit";
    renderPage(account({
      balanceUsd: addCredit ? 0 : -995, monthlyCapUsd: 1000,
      autoTopUp: autoWith({ status: "paused", pausedReason: addCredit ? "card_missing" : "authentication_required",
        thresholdUsd: 100, amountUsd: 1000, card: addCredit ? null : VISA }),
    }));
    fireEvent.click(screen.getByRole("button", { name: action }));
    const dialog = within(screen.getByRole("dialog"));
    if (addCredit) {
      fireEvent.change(dialog.getByLabelText("Amount (USD)"), { target: { value: "5" } });
      fireEvent.click(dialog.getByRole("checkbox", { name: /Save this card/ }));
    }
    return dialog;
  }

  it.each(["Add credit", "Confirm card"] as const)("%s shows the warning, then confirms the same payment and leaves for Stripe", async action => {
    const credit = action === "Add credit" ? "$5.00" : "$1,000.00";
    const calls = checkout(credit);
    const dialog = open(action);
    fireEvent.click(dialog.getByRole("button", { name: "Continue to payment" }));
    const confirm = await dialog.findByRole("button", { name: "Pay, then charge $1,055.00" });
    const warning = dialog.getByRole("alert");
    expect(warning.getAttribute("data-variant")).toBe("warning");
    expect(warning.textContent).toBe(message(credit));
    expect(dialog.queryByText(/Send confirm/)).toBeNull();
    expect(window.location.hash).toBe("");
    const first = writes(calls)[0].body;
    expect(first).toEqual({ amountUsd: action === "Add credit" ? 5 : 1000, requestId: expect.any(String), saveCard: true });
    fireEvent.click(confirm);
    await waitFor(() => expect(window.location.hash).toBe("#stripe-payment"));
    expect(writes(calls).map(call => call.body)).toEqual([first, { ...first, confirm: true }]);
  });

  it.each(["amount", "save card"])("editing %s clears the Add credit warning and starts a new payment", async field => {
    const calls = checkout("$5.00");
    const dialog = open("Add credit");
    fireEvent.click(dialog.getByRole("button", { name: "Continue to payment" }));
    await dialog.findByRole("button", { name: "Pay, then charge $1,055.00" });
    if (field === "amount") fireEvent.change(dialog.getByLabelText("Amount (USD)"), { target: { value: "20" } });
    else fireEvent.click(dialog.getByRole("checkbox", { name: /Save this card/ }));
    await waitFor(() => expect(dialog.queryByRole("alert")).toBeNull());
    fireEvent.click(dialog.getByRole("button", { name: "Continue to payment" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    const [first, second] = writes(calls);
    expect(second.body.requestId).not.toBe(first.body.requestId);
    expect(second.body).toEqual({
      amountUsd: field === "amount" ? 20 : 5, requestId: expect.any(String), ...(field === "amount" && { saveCard: true }),
    });
  });
});

describe("links into Billing", () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] }); stubApi(); });
  afterEach(() => { vi.useRealTimers(); });

  it("open the cap, card and confirm dialogs, then drop their param", async () => {
    window.history.replaceState(null, "", "/console/settings/billing?cap=change");
    renderPage(account());
    expect(await screen.findByText("The most your agents can spend in a calendar month. When spend reaches it, new runs can't start until the 1st (UTC).")).toBeTruthy();
    expect(window.location.search).toBe("");
    cleanup();
    window.history.replaceState(null, "", "/console/settings/billing?card=replace");
    renderPage(account());
    expect(await screen.findByText("Replace card", { selector: "h2" })).toBeTruthy();
    cleanup();
    window.history.replaceState(null, "", "/console/settings/billing?card=confirm");
    renderPage(account({ autoTopUp: autoWith({ status: "paused", pausedReason: "authentication_required" }) }));
    expect(await screen.findByText("Confirm your card")).toBeTruthy();
    cleanup();
    // Only a card the bank wants approved is confirmed this way.
    window.history.replaceState(null, "", "/console/settings/billing?card=confirm");
    renderPage(account());
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("back from Stripe", () => {
  afterEach(() => { vi.useRealTimers(); });
  const at =(search: string) => window.history.replaceState(null, "", `/console/settings/billing?${search}`);

  it("pulls a saved card once, reads billing again, and says auto top-up is on", async () => {
    const calls = stubApi(call => (call.path === "/v2/billing/card/sync" ? json({}) : undefined));
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "off", card: null }));
    at("card=saved&session=cs_test_1");
    const off = account({ autoTopUp: autoWith({ enabled: false, status: "off", card: null }) });
    const { server, reload } = renderLive(off);
    expect(screen.getByText("Saving your card")).toBeTruthy();
    server.data = account({ autoTopUp: autoWith({ status: "charging", charging: { amountUsd: 50, chargeUsd: 52.75, since: Date.now() } }) });
    expect(await screen.findByText("Auto top-up is on")).toBeTruthy();
    expect(screen.getByText(copy("When credit falls below $10.00, Visa •• 4242 is charged $52.75 to add $50.00. Charging now."))).toBeTruthy();
    expect(calls.filter(call => call.path === "/v2/billing/card/sync")).toEqual([{ path: "/v2/billing/card/sync", method: "POST", body: { session: "cs_test_1" } }]);
    expect(reload).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(window.location.search).toBe("");
  });

  it("says a card is saved, back on after a pause, or with Turn on when auto top-up is off", async () => {
    stubApi(call => (call.path === "/v2/billing/card/sync" ? json({}) : undefined));
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "paused", card: "visa:4242:11:2026" }));
    at("card=saved&session=cs_test_2");
    renderLive(account());
    expect(await screen.findByText("Visa •• 4242 is your card now, and auto top-up is back on.")).toBeTruthy();
    cleanup();
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "off", card: null }));
    at("card=saved&session=cs_test_3");
    renderLive(account({ autoTopUp: autoWith({ enabled: false, status: "off" }) }));
    expect(await screen.findByText("Visa •• 4242 is your card now.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on auto top-up" }));
    expect(screen.getByText("Turn on auto top-up", { selector: "h2" })).toBeTruthy();
  });

  it("waits for a card Stripe hasn't confirmed, then says it isn't showing yet", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15) });
    stubApi(call => (call.path === "/v2/billing/card/sync" ? json({ error: { code: "card_session_incomplete", message: "Stripe hasn't finished saving this card yet." } }, 409) : undefined));
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "off", card: null, setupWithSettings: true }));
    at("card=saved&session=cs_test_4");
    const { reload } = renderLive(account({ autoTopUp: autoWith({ enabled: false, status: "off", card: null }) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByText("Saving your card")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_500); });
    expect(screen.getByText("Your card isn't showing yet")).toBeTruthy();
    expect(text(screen.getByRole("status"))).toContain("Your auto top-up settings are saved; it turns on when the card shows.");
    // Once after the pull, then every 2 seconds while it waited.
    expect(reload.mock.calls.length).toBeGreaterThanOrEqual(9);
    const calls = reload.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(reload.mock.calls.length).toBe(calls);
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  });

  it("opens the prefilled dialog once when a checkout card arrives after sync", async () => {
    stubApi(() => json({ error: { code: "card_session_incomplete", message: "Pending" } }, 409));
    at("checkout=success&card=saved&session=cs_late");
    const off = autoWith({ enabled: false, status: "off", card: null, thresholdUsd: null, amountUsd: null });
    const { reload, server } = renderLive(account({ autoTopUp: off }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(screen.queryByRole("dialog")).toBeNull();
    server.data = account({ autoTopUp: { ...off, card: VISA } });
    await act(reload);
    const dialog = screen.getByRole("dialog");
    expect((within(dialog).getByLabelText("Add") as HTMLInputElement).value).toBe("25");
    expect((within(dialog).getByLabelText("When credit falls below") as HTMLInputElement).value).toBe("10");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    server.data = { ...server.data, balanceUsd: 33.4 };
    await act(reload);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops pending payment copy and Refresh only after the balance increases", async () => {
    for (const params of ["checkout=success", "checkout=success&card=saved&session=cs_paid"]) {
      stubApi();
      sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "on", balanceUsd: 8.4, card: null }));
      at(params);
      const { server, reload } = renderLive(account());
      expect(screen.getByText("Credit added")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
      server.data = account({ balanceUsd: 33.4 });
      await act(reload);
      expect(text(screen.getByRole("status"))).not.toContain("after Stripe confirms payment");
      expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
      cleanup();
    }
  });

  it("stops waiting after a dispute and distinguishes a confirmed card from a resumed top-up", async () => {
    stubApi(() => json({ error: { code: "card_disputed", message: "Disputed" } }, 409));
    at("card=saved&session=cs_mock_disputed");
    renderLive(account());
    expect(await screen.findByText("Card not saved")).toBeTruthy();
    expect(text(screen.getByRole("status"))).toContain("This card has a payment dispute, so auto top-up can't use it. Save a different card, or email support@camelai.com.");
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    cleanup();
    stubApi();
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "paused", balanceUsd: 8.4 }));
    at("checkout=success&card=saved&session=cs_confirm");
    renderLive(account({ autoTopUp: autoWith({ status: "paused", pausedReason: "authentication_required" }) }));
    expect(await screen.findByText("Your card is confirmed. Auto top-up turns back on once this payment's credit arrives.")).toBeTruthy();
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ])("stops waiting for a superseded card setup (paid checkout=%s, has card=%s)", async (checkout, hasCard) => {
    vi.useFakeTimers();
    stubApi(() => json({ error: { code: "card_setup_superseded", message: "A newer card setup replaced this one, so its card wasn't saved." } }, 409));
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "off", card: null, balanceUsd: 8.4, setupWithSettings: true }));
    at(`${checkout ? "checkout=success&" : ""}card=saved&session=cs_mock_superseded`);
    const { server, reload } = renderLive(account({ autoTopUp: autoWith({ enabled: false, status: "off", card: hasCard ? VISA : null }) }));
    expect(text(screen.getByRole("status"))).not.toContain("Your auto top-up settings are saved");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    const notice = screen.getByRole("status");
    const title = checkout ? "Payment received, card not saved" : "Card not saved";
    const message = checkout ? "Another card setup was started after this one, so this card wasn't saved for auto top-up."
      : "Another card setup was started after this one, so this card wasn't saved. Nothing was charged.";
    expect(within(notice).getByText(title)).toBeTruthy();
    expect(text(notice.querySelector("[data-slot=alert-description]"))).toBe(checkout ? `${message} Your payment's credit appears once Stripe confirms it.` : message);
    expect(notice.querySelector(".lucide-info")).toBeTruthy();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Your card isn't showing yet")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    if (checkout) {
      server.data = { ...server.data, balanceUsd: 33.4 };
      await act(async () => { fireEvent.click(within(notice).getByRole("button", { name: "Refresh" })); });
      expect(text(notice.querySelector("[data-slot=alert-description]"))).toBe(`${message} Your payment's credit has been added.`);
    }
    expect(within(notice).queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(within(notice).getAllByRole("button").map(button => button.textContent)).toEqual(hasCard ? ["Dismiss"] : ["Turn on auto top-up", "Dismiss"]);
    if (!hasCard) {
      fireEvent.click(within(notice).getByRole("button", { name: "Turn on auto top-up" }));
      const dialog = screen.getByRole("dialog", { name: "Turn on auto top-up" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    }
    fireEvent.click(within(notice).getByRole("button", { name: "Dismiss" }));
    expect(window.location.search).toBe("");
  });

  it("says nothing was charged when the card wasn't saved", () => {
    stubApi();
    at("card=cancelled");
    renderPage(account({ autoTopUp: autoWith({ enabled: false, status: "off", card: null }) }));
    expect(screen.getByText("Card not saved")).toBeTruthy();
    expect(screen.getByText("Nothing was charged. Auto top-up is still off.")).toBeTruthy();
    cleanup();
    at("card=cancelled");
    renderPage(account({ autoTopUp: autoWith({ status: "paused", pausedReason: "card_declined" }) }));
    expect(screen.getByText("Nothing was charged. Auto top-up is still paused.")).toBeTruthy();
    cleanup();
    at("card=cancelled");
    renderPage(account());
    expect(screen.getByText("Nothing was charged. Your card is unchanged.")).toBeTruthy();
  });

  it("after a payment that saved the card, says the credit comes and the card is saved or confirmed", async () => {
    stubApi(call => (call.path === "/v2/billing/card/sync" ? json({}) : undefined));
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "off", card: null }));
    at("checkout=success&card=saved&session=cs_test_5");
    renderLive(account({ autoTopUp: autoWith({ enabled: false, status: "off" }) }));
    const setup = await screen.findByRole("dialog");
    expect((within(setup).getByLabelText("Add") as HTMLInputElement).value).toBe("50");
    fireEvent.click(within(setup).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Your card is saved. Choose when auto top-up adds credit.")).toBeTruthy();
    expect(screen.getByText("Credit added")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    cleanup();
    sessionStorage.setItem("camelrun:billing:stripe-exit", JSON.stringify({ status: "paused", card: "visa:4242:8:2027" }));
    at("checkout=success&card=saved&session=cs_test_6");
    renderLive(account());
    expect(await screen.findByText("Credit appears after Stripe confirms payment. Your card is confirmed and auto top-up is back on.")).toBeTruthy();
  });
});

describe("the shell's notices about auto top-up and the cap", () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15), toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const paused = (pausedReason: AutoTopUp["pausedReason"], overrides: Partial<Billing> = {}) =>
    account({ autoTopUp: autoWith({ status: "paused", pausedReason }), ...overrides });
  const banner = () => screen.getByRole("alert");
  const links = () => within(banner()).queryAllByRole("link").map(link => [link.textContent, link.getAttribute("href")]);

  it("warns while auto top-up is paused under its amount, with the fix first", () => {
    const cases: [AutoTopUp["pausedReason"], string, [string, string][]][] = [
      ["card_declined", "Your card was declined, and your credit is down to $8.40. Agents on included models stop when it runs out.",
        [["Open Billing", "/console/settings/billing#auto-top-up"], ["Add credit", "/console/settings/billing?add=credit"]]],
      ["insufficient_funds", "Your card was declined for insufficient funds, and your credit is down to $8.40. Agents on included models stop when it runs out.",
        [["Open Billing", "/console/settings/billing#auto-top-up"], ["Add credit", "/console/settings/billing?add=credit"]]],
      ["authentication_required", "Your bank wants you to approve your card, and your credit is down to $8.40. Agents on included models stop when it runs out.",
        [["Confirm card", "/console/settings/billing?card=confirm"], ["Add credit", "/console/settings/billing?add=credit"]]],
      ["card_expired", "Your card has expired, and your credit is down to $8.40. Agents on included models stop when it runs out.",
        [["Replace card", "/console/settings/billing?card=replace"], ["Add credit", "/console/settings/billing?add=credit"]]],
      ["card_missing", "There's no card saved, and your credit is down to $8.40. Agents on included models stop when it runs out.",
        [["Add card", "/console/settings/billing?card=replace"], ["Add credit", "/console/settings/billing?add=credit"]]],
      ["needs_review", "camelRun support is checking your last auto top-up charge. Nothing more is charged until then.",
        [["Open Billing", "/console/settings/billing#auto-top-up"]]],
    ];
    for (const [reason, description, actions] of cases) {
      render(<BalanceAlert billing={paused(reason)} />);
      expect(within(banner()).getByText("Auto top-up is paused")).toBeTruthy();
      expect(within(banner()).getByText(copy(description))).toBeTruthy();
      expect(banner().getAttribute("data-variant")).toBe("warning");
      expect(links()).toEqual(actions);
      cleanup();
    }
    render(<BalanceAlert billing={paused("card_declined", { balanceUsd: 40 })} />);
    expect(within(banner()).getByText("Your card was declined. Auto top-up won't add credit until you fix it.")).toBeTruthy();
  });

  it("keeps every pause actionable at or above the threshold, and review actionable at zero", () => {
    for (const reason of ["card_declined", "insufficient_funds", "authentication_required", "card_expired", "card_missing", "needs_review", "no_cap"] as const) {
      render(<BalanceAlert billing={paused(reason, { balanceUsd: 50 })} />);
      expect(banner().dataset.variant).toBe("warning");
      expect(within(banner()).getByText("Auto top-up is paused")).toBeTruthy();
      expect(links().length).toBeGreaterThan(0);
      cleanup();
    }
    render(<BalanceAlert billing={paused("needs_review", { balanceUsd: 0 })} />);
    expect(banner().dataset.variant).toBe("destructive");
    expect(links()).toEqual([["Open Billing", "/console/settings/billing#auto-top-up"]]);
  });

  it("at $0, is the out-of-credit notice with the pause and its fix", () => {
    render(<BalanceAlert billing={paused("card_declined", { balanceUsd: 0 })} />);
    expect(within(banner()).getByText("You're out of credit")).toBeTruthy();
    expect(text(banner().querySelector("[data-slot=alert-description]"))).toBe("Auto top-up is paused: your card was declined. Agents on included models can't run until you fix it or add credit.");
    expect(banner().getAttribute("data-variant")).toBe("destructive");
    expect(links()[0]).toEqual(["Open Billing", "/console/settings/billing#auto-top-up"]);
    cleanup();
    render(<BalanceAlert billing={paused("card_declined", { balanceUsd: 0 })} hideEmpty />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("while a charge is landing at $0, says credit is on its way and asks for nothing", () => {
    render(<BalanceAlert billing={account({ balanceUsd: 0, autoTopUp: autoWith({ status: "charging", charging: { amountUsd: 50, chargeUsd: 52.75, since: Date.now() } }) })} />);
    expect(within(banner()).getByText("Adding credit")).toBeTruthy();
    expect(text(banner().querySelector("[data-slot=alert-description]"))).toBe("Auto top-up is charging Visa •• 4242 $52.75 to add $50.00 of credit. New runs on included models can't start until it lands. You don't need to add credit.");
    expect(links()).toEqual([]);
    expect(banner().querySelector(".animate-spin")).toBeNull();
    cleanup();
    // Charging with credit left says nothing outside Billing.
    render(<BalanceAlert billing={account({ autoTopUp: autoWith({ status: "charging" }) })} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when the monthly cap is reached, with the way to change it; including at zero credit", () => {
    render(<BalanceAlert billing={account({ balanceUsd: 40, monthSpendUsd: 503, autoTopUp: autoWith({ enabled: false, status: "off" }) })} />);
    expect(within(banner()).getByText("Monthly cap reached")).toBeTruthy();
    expect(within(banner()).getByText(copy("Your $500.00 monthly cap is reached. New runs on included models can't start until Jan 1 (UTC). To keep going now, raise it."))).toBeTruthy();
    expect(links()).toEqual([["Raise monthly cap", "/console/settings/billing?cap=change"]]);
    cleanup();
    render(<BalanceAlert billing={account({ balanceUsd: 0, monthSpendUsd: 503, autoTopUp: autoWith({ enabled: false, status: "off" }) })} />);
    expect(within(banner()).getByText("Monthly cap reached")).toBeTruthy();
    cleanup();
    // Billing managed by camelRun, or an older server: no self-serve cap to change, so no notice.
    render(<BalanceAlert billing={account({ balanceUsd: 40, monthSpendUsd: 503, monthlyCapControl: capWith({ selfServe: false }) })} />);
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    render(<BalanceAlert billing={billingWith({ balanceUsd: 40, monthlyCapUsd: 500, monthSpendUsd: 503 })} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([0, 1])("keeps both credit links quiet at a reached cap with $%s left", balanceUsd => {
    const data = account({ balanceUsd, monthlyCapUsd: 20, monthSpendUsd: 20, autoTopUp: autoWith({ status: "capped" }) });
    const { container, rerender } = render(<><CreditRow billing={data} /><CreditChip billing={data} /><BalanceAlert billing={data} /></>);
    expect(screen.getByText("Monthly cap reached")).toBeTruthy();
    expect(container.querySelectorAll("span.bg-destructive")).toHaveLength(0);
    expect(text(container)).not.toContain("· low");
    expect(screen.queryByRole("link", { name: /low/i })).toBeNull();
    const belowCap = { ...data, monthSpendUsd: 19.99 };
    rerender(<><CreditRow billing={belowCap} /><CreditChip billing={belowCap} /></>);
    expect(container.querySelectorAll("span.bg-destructive")).toHaveLength(2);
  });

  it("warns for each system off reason only below its stored threshold", () => {
    const reasons = {
      dispute: "It was turned off after a card dispute, and the card was removed",
      refund: "It was turned off after an auto top-up charge was refunded",
      support: "camelRun support turned it off",
      api_key: "It was turned off with an API key",
    } as const;
    for (const offReason of Object.keys(reasons) as (keyof typeof reasons)[]) {
      const auto = autoWith({ enabled: false, status: "off", offReason });
      render(<BalanceAlert billing={account({ autoTopUp: auto })} />);
      expect(banner().dataset.variant).toBe("warning");
      expect(text(banner())).toContain(`${reasons[offReason]}. Your credit is down to $8.40.`);
      expect(links()).toEqual([["Open Billing", "/console/settings/billing#auto-top-up"]]);
      cleanup();
      render(<BalanceAlert billing={account({ autoTopUp: auto, balanceUsd: 10 })} />);
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
    }
  });

  it("keeps both charging messages current at 60 seconds and clears the sidebar pixels", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 15) });
    const data = account({ balanceUsd: 0, autoTopUp: autoWith({ status: "charging", charging: { amountUsd: 50, chargeUsd: 52.75, since: Date.now() - 59_000 } }) });
    render(<><BalanceAlert billing={data} /><CreditRow billing={data} /><CreditChip billing={data} /></>);
    renderLive(data);
    expect(text(screen.getByRole("status"))).toBe("Auto top-up is charging Visa •• 4242 $52.75 to add $50.00 of credit. New runs on included models can't start until it lands.");
    expect(screen.getByRole("button", { name: "Add credit" }).dataset.variant).toBe("outline");
    for (const link of screen.getAllByRole("link").filter(el => el.getAttribute("href") === "/console/settings/billing")) {
      expect(link.querySelector(".bg-destructive")).toBeNull();
    }
    expect(screen.queryByText(/taking longer than usual/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getAllByText(/This is taking longer than usual; if it fails, Billing says why\./)).toHaveLength(2);
  });

  it("says nothing about auto top-up when it isn't available", () => {
    render(<BalanceAlert billing={paused("card_declined", { autoTopUp: autoWith({ available: false, status: "paused", pausedReason: "card_declined" }) })} />);
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    render(<BalanceAlert billing={account({ balanceUsd: 0, autoTopUp: autoWith({ available: false, status: "charging" }) })} />);
    expect(within(banner()).getByText("You're out of credit")).toBeTruthy();
    expect(within(banner()).getByText("Agents on included models can't run until you add more.")).toBeTruthy();
  });
});
