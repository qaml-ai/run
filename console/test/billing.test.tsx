import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    renderBilling();
    fireEvent.click(screen.getByRole("button", { name: "Add credit" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("$0.55")).toBeTruthy();
    expect(within(dialog).getByText("$10.55")).toBeTruthy();
    const submit = within(dialog).getByRole("button", { name: "Continue to payment" }) as HTMLButtonElement;
    fireEvent.click(submit);
    expect(await within(dialog).findByText("Stripe is unavailable")).toBeTruthy();
    const [path, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const first = JSON.parse(init.body as string);
    expect(path).toBe("/console/v2/billing/checkout");
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toMatchObject({ "X-Agent-Runtime-Console": "1" });
    expect(first).toMatchObject({ amountUsd: 10, requestId: expect.any(String) });
    fireEvent.click(submit);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(JSON.parse((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual(first);
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "$25" }));
    expect(within(dialog).getByText("$26.38")).toBeTruthy();
    fireEvent.click(submit);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    const changed = JSON.parse((fetch.mock.calls[2] as unknown as [string, RequestInit])[1].body as string);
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
});
