import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoTopUpAlert, AutoTopUpSection } from "../web/components/auto-top-up";
import { balanceNoticeShows, creditState } from "../web/components/billing-banner";
import type { AutoTopUp, Billing } from "../web/lib/api";
import { BillingPage } from "../web/pages/billing";

const TOP_UP = "/console/v2/billing/auto-top-up";
const BILLING = "/console/settings/billing";
const VISA = { brand: "visa", last4: "4242" };

const stateWith = (overrides: Partial<AutoTopUp> = {}): AutoTopUp => ({
  enabled: false, thresholdUsd: 5, amountUsd: 20, card: VISA,
  offReason: null, locked: false, pending: null, capReached: false, revision: 7, ...overrides,
});
const billingWith = (overrides: Partial<Billing> = {}): Billing => ({
  balanceUsd: 47.83, monthlyCapUsd: 250, monthSpendUsd: 0,
  busyAgents: { busy: 0, limit: 25 }, usage: [], ...overrides,
});

function renderSection(state = stateWith(), data: Partial<Billing> = {}) {
  const reload = vi.fn();
  const view = render(<AutoTopUpSection state={state} billing={billingWith({ autoTopUp: state, ...data })} reload={reload} />);
  return { ...view, reload };
}

function stubFetch(response: unknown = {}) {
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => Response.json(response));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function expectRequest(fetch: ReturnType<typeof stubFetch>, path: string, method: string, body?: object) {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [[target, init]] = fetch.mock.calls;
  expect(target).toBe(path);
  expect(init.method).toBe(method);
  expect(init.body === undefined ? undefined : JSON.parse(init.body as string)).toEqual(body);
}

const getSwitch = () => screen.getByRole<HTMLButtonElement>("switch", { name: "Auto top-up" });

function expectNoTurnOnControl() {
  expect(screen.queryByRole("switch", { name: "Auto top-up" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Turn on again" })).toBeNull();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("Billing auto top-up status", () => {
  it("shows the section only when billing includes autoTopUp", () => {
    const data = billingWith();
    const me = {
      tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: data.balanceUsd,
      tier: "pro", busyAgents: { active: 0, limit: 25 },
    };
    const billing = { data, loading: false, error: undefined, reload: vi.fn(async () => {}) };
    const { rerender } = render(<BillingPage me={me} billing={billing} />);
    expect(screen.queryByRole("region", { name: "Auto top-up" })).toBeNull();
    rerender(<BillingPage me={me} billing={{ ...billing, data: { ...data, autoTopUp: stateWith() } }} />);
    expect(screen.getByRole("region", { name: "Auto top-up" })).toBeTruthy();
  });

  it("shows On with a checked switch", () => {
    renderSection(stateWith({ enabled: true }));
    expect(screen.getByText("On")).toBeTruthy();
    expect(getSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("shows when on and waiting at the monthly cap", () => {
    renderSection(stateWith({ enabled: true, capReached: true }), { monthSpendUsd: 250 });
    expect(screen.getByText("Not charging: monthly cap reached")).toBeTruthy();
    expect(getSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("shows Off with an available switch for a card that has never been turned on", () => {
    renderSection();
    expect(screen.getByText("Off")).toBeTruthy();
    expect(getSwitch().getAttribute("aria-checked")).toBe("false");
    expect(getSwitch().disabled).toBe(false);
  });

  it("disables the switch when no card is saved", () => {
    renderSection(stateWith({ card: null }));
    expect(screen.getByText("Off. Add a card to turn it on.")).toBeTruthy();
    expect(getSwitch().disabled).toBe(true);
  });

  it.each([
    ["declined", "Off: your card was declined. Try again, or replace the card."],
    ["charge_failed", "Off: the charge didn't go through."],
  ] as const)("offers to turn on again after %s", (offReason, status) => {
    renderSection(stateWith({ offReason }));
    expect(screen.getByText(status)).toBeTruthy();
    const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Turn on again" });
    expect(retry.disabled).toBe(false);
  });

  it.each([
    ["authentication_required", "Off: your bank wants to approve each charge itself, so this card can't be charged automatically. Replace the card to turn it back on."],
    ["expired_card", "Off: your card has expired. Replace it to turn it back on."],
  ] as const)("asks for a replacement card after %s", (offReason, status) => {
    renderSection(stateWith({ offReason }));
    expect(screen.getByText(status)).toBeTruthy();
    expectNoTurnOnControl();
  });

  it("leaves out the turn-on control while a charge is unconfirmed", () => {
    renderSection(stateWith({ offReason: "unconfirmed", pending: "unconfirmed" }));
    expect(screen.getByText("Off: we're checking with Stripe whether the last charge went through. If it did, its credit is added automatically.")).toBeTruthy();
    expectNoTurnOnControl();
  });

  it("links to support in place of a turn-on control after a dispute locks the account", () => {
    renderSection(stateWith({ offReason: "disputed", locked: true }));
    const support = screen.getByRole("link", { name: "support@camelai.com" });
    expect(support.getAttribute("href")).toBe("mailto:support@camelai.com");
    expect(support.parentElement?.textContent).toBe("Off: a charge was disputed. To turn it back on, email support@camelai.com.");
    expectNoTurnOnControl();
  });

  it("leaves out the turn-on control when there is no monthly cap", () => {
    renderSection(stateWith(), { monthlyCapUsd: 0 });
    const support = screen.getByRole("link", { name: "support@camelai.com" });
    expect(support.parentElement?.textContent).toBe("Off: it needs a monthly cap. To set one, email support@camelai.com.");
    expectNoTurnOnControl();
  });

  it("says a suspension turned it off and offers to turn it on again", () => {
    renderSection(stateWith({ offReason: "suspended" }));
    expect(screen.getByText("Off: the account was suspended.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on again" })).toBeTruthy();
  });

  it("points to the monthly cap above when the account sets its own cap", () => {
    renderSection(stateWith(), { monthlyCapUsd: 0, monthlyCapControl: { selfServe: true, minUsd: 1, maxUsd: 10_000 } });
    expect(screen.getByText("Off: it needs a monthly cap. Set one under Spending above.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "support@camelai.com" })).toBeNull();
    expectNoTurnOnControl();
  });
});

describe("turning auto top-up on and off", () => {
  it.each([
    { balanceUsd: 47.83, monthSpendUsd: 0 },
    { balanceUsd: 7.5, monthSpendUsd: 0 },
    { balanceUsd: 1.4, monthSpendUsd: 250 },
  ])("turns on immediately with balance=$balanceUsd and monthSpend=$monthSpendUsd", async (billing) => {
    const fetch = stubFetch();
    const { reload } = renderSection(stateWith({ thresholdUsd: 7.5, amountUsd: 25.25 }), billing);
    fireEvent.click(getSwitch());
    expectRequest(fetch, TOP_UP, "PATCH", { enabled: true, revision: 7 });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("turns on again with the revision on screen after a decline", async () => {
    const fetch = stubFetch();
    const { reload } = renderSection(stateWith({ offReason: "declined", thresholdUsd: 8, amountUsd: 30 }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on again" }));
    expectRequest(fetch, TOP_UP, "PATCH", { enabled: true, revision: 7 });
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("confirms the credit plus the processing fee before turning on below the threshold", async () => {
    const fetch = stubFetch();
    const { reload } = renderSection(stateWith({ thresholdUsd: 7.5 }), { balanceUsd: 1.4 });
    fireEvent.click(getSwitch());
    const dialog = within(screen.getByRole("alertdialog", { name: "Turn on and charge $21.10 now?" }));
    expect(dialog.getByText("$7.50")).toBeTruthy();
    expect(dialog.getByText("$20.00")).toBeTruthy();
    expect(dialog.getByText("$1.10")).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Turn on and charge $21.10" }));
    expectRequest(fetch, TOP_UP, "PATCH", { enabled: true, revision: 7 });
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("turns off immediately", async () => {
    const fetch = stubFetch();
    const { reload } = renderSection(stateWith({ enabled: true }));
    fireEvent.click(getSwitch());
    expectRequest(fetch, TOP_UP, "PATCH", { enabled: false });
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });
});

describe("changing auto top-up amounts", () => {
  const thresholdLabel = "When credit falls below (USD)";
  const amountLabel = "Add (USD)";

  function openChange() {
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    return within(screen.getByRole("dialog", { name: "Change top-up" }));
  }

  it("shows the charge including the processing fee in the Top-up row", () => {
    renderSection(stateWith({ amountUsd: 20 }));
    const row = screen.getByText("Top-up", { selector: "dt" }).parentElement;
    expect(row?.textContent?.replace(/\s+/g, " ")).toContain("Charges $21.10 each time, with the processing fee");
  });

  it.each([
    { threshold: "0.99", amount: "20", invalid: thresholdLabel, error: "Enter an amount from $1 to $1,000." },
    { threshold: "5", amount: "4.99", invalid: amountLabel, error: "Enter an amount from $5 to $1,000." },
    { threshold: "5", amount: "1000.01", invalid: amountLabel, error: "Enter an amount from $5 to $1,000." },
    { threshold: "10", amount: "9.99", invalid: amountLabel, error: "Add at least as much as the amount above." },
  ])("rejects a threshold of $threshold and amount of $amount on Save", ({ threshold, amount, invalid, error }) => {
    const fetch = stubFetch();
    renderSection();
    const dialog = openChange();
    fireEvent.change(dialog.getByLabelText(thresholdLabel), { target: { value: threshold } });
    fireEvent.change(dialog.getByLabelText(amountLabel), { target: { value: amount } });
    expect(dialog.queryByRole("alert")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    const field = dialog.getByLabelText(invalid);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(within(field.parentElement!).getByRole("alert").textContent).toBe(error);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("saves both updated amounts", async () => {
    const fetch = stubFetch();
    const { reload } = renderSection();
    const dialog = openChange();
    fireEvent.change(dialog.getByLabelText(thresholdLabel), { target: { value: "7.50" } });
    fireEvent.change(dialog.getByLabelText(amountLabel), { target: { value: "25.25" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expectRequest(fetch, TOP_UP, "PATCH", { thresholdUsd: 7.5, amountUsd: 25.25 });
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("says when the next charge comes if the new threshold is above the current credit and auto top-up is on", async () => {
    const fetch = stubFetch();
    const { reload } = renderSection(stateWith({ enabled: true }), { balanceUsd: 7 });
    const dialog = openChange();
    expect(dialog.queryByText(/the next time your agents use credit/)).toBeNull();
    fireEvent.change(dialog.getByLabelText(thresholdLabel), { target: { value: "8" } });
    expect(dialog.getByText(/the next time your agents use credit/)).toBeTruthy();
    const save = dialog.getByRole("button", { name: "Save" });
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(save);
    expectRequest(fetch, TOP_UP, "PATCH", { thresholdUsd: 8, amountUsd: 20 });
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });
});

describe("auto top-up card", () => {
  it.each([
    { label: "Add card", card: null },
    { label: "Replace", card: VISA },
  ])("posts card setup and follows its URL from $label", async ({ label, card }) => {
    const url = "https://checkout.stripe.com/c/pay/cs_test_1";
    const fetch = stubFetch({ url });
    const assign = vi.fn();
    // jsdom's Location.assign is read-only. Vitest exposes window.location on the test global.
    vi.stubGlobal("location", Object.assign(new URL(window.location.href), { assign }));
    const { reload } = renderSection(stateWith({ card }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(url));
    expectRequest(fetch, `${TOP_UP}/card`, "POST", {});
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("deletes the card only after confirmation", async () => {
    const fetch = stubFetch();
    const { reload } = renderSection();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = within(screen.getByRole("alertdialog", { name: "Remove this card?" }));
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Remove card" }));
    expectRequest(fetch, `${TOP_UP}/card`, "DELETE");
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("completes a saved card once, including when the same return URL is mounted again", async () => {
    const fetch = stubFetch(stateWith());
    const returnUrl = `${BILLING}?card=saved&session_id=cs_test_1&x=1#details`;
    window.history.replaceState(null, "", returnUrl);
    const { reload, unmount } = renderSection(stateWith({ card: null }));
    expect(await screen.findByText("Card saved")).toBeTruthy();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(window.location.search + window.location.hash).toBe("?x=1#details");

    unmount();
    window.history.replaceState(null, "", returnUrl);
    renderSection();
    expectRequest(fetch, `${TOP_UP}/card/complete`, "POST", { sessionId: "cs_test_1" });
    expect(window.location.search + window.location.hash).toBe("?x=1#details");
  });

  it("clears a cancelled card return without sending a request", () => {
    const fetch = stubFetch();
    window.history.replaceState(null, "", `${BILLING}?card=cancelled`);
    const { reload } = renderSection();
    expect(window.location.search).toBe("");
    expect(screen.queryByText("Card saved")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("AutoTopUpAlert", () => {
  it.each([
    ["declined", "Your card was declined. Credit won't be added automatically until it's back on."],
    ["authentication_required", "Your bank wants to approve each charge itself, so this card can't be charged automatically. Replace the card in Billing."],
    ["expired_card", "Your card has expired. Credit won't be added automatically until it's back on."],
    ["charge_failed", "The charge didn't go through. Credit won't be added automatically until it's back on."],
  ] as const)("offers Open Billing and Keep it off after %s", (offReason, text) => {
    render(<AutoTopUpAlert billing={billingWith({ autoTopUp: stateWith({ offReason }) })} onChanged={vi.fn()} />);
    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("Auto top-up is off")).toBeTruthy();
    expect(within(alert).getByText(text)).toBeTruthy();
    expect(within(alert).getByRole("link", { name: "Open Billing" }).getAttribute("href")).toBe(BILLING);
    expect(within(alert).getByRole("button", { name: "Keep it off" })).toBeTruthy();
  });

  it.each([
    {
      state: stateWith({ offReason: "unconfirmed", pending: "unconfirmed" }),
      detail: "We're checking with Stripe whether the last charge went through. If it did, its credit is added automatically.",
    },
    {
      state: stateWith({ offReason: "disputed", locked: true }),
      detail: "A charge was disputed. To turn it back on, email support@camelai.com.",
    },
  ])("offers only Dismiss for $state.offReason and keeps auto top-up off", async ({ state, detail }) => {
    const fetch = stubFetch(stateWith({ offReason: "turned_off" }));
    const onChanged = vi.fn();
    render(<AutoTopUpAlert billing={billingWith({ autoTopUp: state })} onChanged={onChanged} />);
    const alert = screen.getByRole("alert");
    const notice = within(alert);
    expect(notice.getByText("Auto top-up is off")).toBeTruthy();
    expect(alert.textContent).toContain(detail);
    expect(notice.queryByRole("link", { name: "Open Billing" })).toBeNull();
    const dismiss = notice.getByRole("button", { name: "Dismiss" });
    expect(notice.getAllByRole("button")).toEqual([dismiss]);
    fireEvent.click(dismiss);
    expectRequest(fetch, TOP_UP, "PATCH", { enabled: false });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it.each(["turned_off", "card_removed", "cap_removed", "refunded", "suspended"] as const)("hides the alert for %s", (offReason) => {
    render(<AutoTopUpAlert billing={billingWith({ autoTopUp: stateWith({ offReason }) })} onChanged={vi.fn()} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    { label: "when on", autoTopUp: stateWith({ enabled: true, offReason: "declined" }), hide: false },
    { label: "when hidden", autoTopUp: stateWith({ offReason: "declined" }), hide: true },
    { label: "without autoTopUp", autoTopUp: undefined, hide: false },
  ])("hides the alert $label", ({ autoTopUp, hide }) => {
    render(<AutoTopUpAlert billing={billingWith({ autoTopUp })} hide={hide} onChanged={vi.fn()} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("turns off on purpose and calls onChanged from Keep it off", async () => {
    const fetch = stubFetch(stateWith({ offReason: "turned_off" }));
    const onChanged = vi.fn();
    render(<AutoTopUpAlert billing={billingWith({ autoTopUp: stateWith({ offReason: "declined" }) })} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep it off" }));
    expectRequest(fetch, TOP_UP, "PATCH", { enabled: false });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });
});

describe("creditState with auto top-up", () => {
  it.each([
    { enabled: true, capReached: false, expected: "ok" },
    { enabled: false, capReached: false, expected: "low" },
    { enabled: true, capReached: true, expected: "low" },
  ])("classifies one dollar of credit as $expected with enabled=$enabled and capReached=$capReached", ({ enabled, capReached, expected }) => {
    const data = billingWith({
      balanceUsd: 1, monthSpendUsd: capReached ? 250 : 0, autoTopUp: stateWith({ enabled, capReached }),
    });
    expect(creditState(data)).toBe(expected);
  });
});

describe("balanceNoticeShows", () => {
  it.each([
    { balanceUsd: 0, expected: true },
    { balanceUsd: 10, expected: false },
  ])("returns $expected at $balanceUsd USD with no starter credit", ({ balanceUsd, expected }) => {
    expect(balanceNoticeShows(billingWith({ balanceUsd, starterCreditUsd: 0 }))).toBe(expected);
  });
});
