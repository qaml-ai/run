import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { V1MigrationBanner } from "../web/components/v1-migration";
import type { Me } from "../web/lib/api";
import { AccountPage } from "../web/pages/account";
import { BillingPage } from "../web/pages/billing";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

const me: Me = {
  tenantId: "tnt_1234567890abcdef",
  tenant: "tnt_1234567890abcdef",
  name: "Acme",
  email: "dev@example.com",
  signIn: "github",
  balanceUsd: 25,
  tier: "pro",
  busyAgents: { active: 0, limit: 25 },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("opens Add credit from the URL and removes only the add parameter", async () => {
  window.history.replaceState(null, "", "/console/settings/billing?add=credit&x=1");
  render(
    <BillingPage
      me={me}
      billing={{
        data: { balanceUsd: 25, monthlyCapUsd: 1000, busyAgents: { busy: 0, limit: 25 }, usage: [] },
        error: undefined,
        loading: false,
        reload: async () => {},
      }}
    />,
  );

  expect(await screen.findByRole("dialog", { name: "Add credit" })).toBeTruthy();
  expect(window.location.search).toBe("?x=1");
});

it("shows the Account ID and GitHub sign-in on the Account page", () => {
  const { container } = render(<AccountPage me={me} />);

  expect(screen.getByText("Account ID")).toBeTruthy();
  expect(screen.getByText(me.tenantId)).toBeTruthy();
  expect(screen.getByText("via GitHub")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy Account ID" })).toBeTruthy();
  expect(container.textContent).not.toMatch(/\b(?:Tenant|Balance)\b/i);
});

it("names Account's sections for what's in them, with the previous-account link last", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ concurrentSessions: { limit: 25, active: 0, queued: 0 } })));
  render(<AccountPage me={me} />);

  // No section repeats the page's name.
  expect(screen.getAllByRole("heading", { level: 2 }).map(heading => heading.textContent)).toEqual([
    "Profile", "For your code", "Sign-in",
  ]);
  const code = within(screen.getByRole("region", { name: "For your code" }));
  expect(code.getByText("API endpoint")).toBeTruthy();
  expect(code.getByText("Account ID")).toBeTruthy();
  // Profile links the session limit to Billing.
  const profile = within(screen.getByRole("region", { name: "Profile" }));
  expect(profile.getAllByRole("term").map(term => term.textContent)).toEqual(["Name", "Email", "Sessions at the same time"]);
  expect(await profile.findByText("25")).toBeTruthy();
  expect(profile.getByRole("link", { name: "Raise your limit" }).getAttribute("href")).toBe("/console/settings/billing?from=limit");
  // Sign out, then the previous account, in one card: their buttons share the right edge.
  const signIn = within(screen.getByRole("region", { name: "Sign-in" }));
  expect(signIn.getAllByRole("term").map(term => term.textContent)).toEqual(["This browser", "Previous account"]);
  expect(signIn.getAllByRole("button").map(button => button.textContent)).toEqual(["Sign out", "Link it"]);
});

it("shows the migration notice and dismisses it through the console API", async () => {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/console/v2/me/v1-migration" && init?.method === "GET") {
      return json({
        notice: {
          entries: [{
            v1Tenant: "previous_account",
            creditUsd: 12.5,
            agents: 7,
            definitions: 3,
            schedules: 2,
            modelsToChoose: [],
            secretsToReenter: [],
            providerKeys: ["anthropic"],
          }],
        },
      });
    }
    if (path === "/console/v2/me/v1-migration/dismiss" && init?.method === "POST") return json({});
    throw new Error(`Unexpected request: ${init?.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  render(<V1MigrationBanner />);

  const notice = within(await screen.findByRole("status"));
  expect(notice.getByText("Your previous camelRun account moved here")).toBeTruthy();
  expect(notice.getByText(/7 agents, 3 definitions, 2 schedules and \$12\.50/)).toBeTruthy();
  expect(notice.getByRole("link", { name: "Create new API keys" }).getAttribute("href")).toBe("/console/api-keys");
  expect(notice.getByRole("link", { name: "Models" }).getAttribute("href")).toBe("/console/models");

  fireEvent.click(notice.getByRole("button", { name: "Dismiss" }));

  expect(screen.queryByRole("status")).toBeNull();
  expect(fetch).toHaveBeenCalledWith("/console/v2/me/v1-migration/dismiss", expect.objectContaining({ method: "POST" }));
});

it("renders nothing when the migration notice is null", async () => {
  const fetch = vi.fn(async () => json({ notice: null }));
  vi.stubGlobal("fetch", fetch);
  const { container } = render(<V1MigrationBanner />);

  await act(async () => {});

  expect(fetch).toHaveBeenCalledWith("/console/v2/me/v1-migration", expect.objectContaining({ method: "GET" }));
  expect(container.innerHTML).toBe("");
});
