import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { AgentSummary, ApiToken, UsageDay } from "../web/lib/api";
import { resetSetupMemory } from "../web/lib/onboarding";
import { saveProgress, setupRuns } from "../web/lib/setup-runs";
import { samKey, teamFixture, teamMe } from "./team-fixtures";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
vi.mock("../web/components/auth-layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../web/pages/overview", () => ({ OverviewPage: () => <div>OVERVIEW_PAGE</div> }));
vi.mock("../web/pages/start", () => ({ GetStartedPage: () => <div>GET_STARTED_PAGE</div> }));
vi.mock("../web/pages/agents", () => ({ AgentsPage: () => <div>AGENTS_PAGE</div> }));
vi.mock("../web/pages/agent", () => ({ AgentPage: ({ id }: { id: string }) => <div>AGENT_PAGE {id}</div> }));
vi.mock("../web/pages/usage", () => ({ UsagePage: () => <div>USAGE_PAGE</div> }));
vi.mock("../web/pages/definitions", () => ({ DefinitionsPage: () => <div>DEFINITIONS_PAGE</div> }));
vi.mock("../web/pages/repos", () => ({
  ReposPage: () => <div>REPOS_PAGE</div>,
  RepoPage: ({ id }: { id: string }) => <div>REPO_PAGE {id}</div>,
}));
vi.mock("../web/pages/channels", () => ({ ChannelsPage: () => <div>CHANNELS_PAGE</div> }));
vi.mock("../web/pages/webhooks", () => ({ WebhooksPage: () => <div>WEBHOOKS_PAGE</div> }));
vi.mock("../web/pages/account", () => ({ AccountPage: () => <div>ACCOUNT_PAGE</div> }));
vi.mock("../web/pages/models", () => ({ ModelsPage: () => <div>MODELS_PAGE</div> }));
vi.mock("../web/pages/billing", () => ({ BillingPage: () => <div>BILLING_PAGE</div> }));
import { App } from "../web/main";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("console sign-in routing", () => {
  const next = "/oauth/authorize?client_id=claude&resource=https%3A%2F%2Frun.camelai.com%2Fops%2Fmcp";

  it("opens sign-up for a signed-out Product Hunt visitor and keeps the referral on provider links", async () => {
    history.replaceState(null, "", "/console/?ref=producthunt");
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/me") return json({}, 401);
      if (path === "/console/auth/methods") return json({ github: true, password: true, signup: true });
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Create your camelRun account" })).toBeTruthy();
    expect((await screen.findByRole("link", { name: "Continue with GitHub" })).getAttribute("href"))
      .toBe("/console/auth/github?ref=producthunt");
    await userEvent.setup().click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("heading", { name: "Sign in to camelRun" })).toBeTruthy();
    expect(location.search).toBe("?ref=producthunt");
  });

  it.each([
    ["/console/api-keys", "/console/api-keys"],
    ["/console/issues?preview=on&range=today", "/console/issues?preview=on&range=today"],
    ["/console/sign-in?preview=on&next=%2Fconsole%2Fissues", "/console/issues?preview=on"],
    ["/console/sign-in?preview=off&next=%2Fconsole%2Fusage%3Fdays%3D30%26preview%3Don%23a", "/console/usage?days=30&preview=off#a"],
    ["/console/sign-in?preview=on&next=" + encodeURIComponent(next), next],
    ["/console/sign-in?preview=on&next=%2Fconsole%2F..%2Fops", "/console/?preview=on"],
    ["/console/sign-in?preview=on&next=%2F%2Fevil.example", "/console/?preview=on"],
    ["/console/sign-in?preview=off", "/console/?preview=off"],
    ["/console/?start=code&preview=on", "/console/?start=code&preview=on"],
    ["/console/settings#models", "/console/models"],
  ])("keeps %s through provider sign-in", async (url, destination) => {
    history.replaceState(null, "", url);
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/me") return json({}, 401);
      if (path === "/console/auth/methods") return json({ github: true });
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<App />);

    expect((await screen.findByRole("link", { name: "Continue with GitHub" })).getAttribute("href"))
      .toBe(`/console/auth/github?next=${encodeURIComponent(destination)}`);
  });

  it.each([
    { name: "legacy", identity: {} },
    { name: "password", identity: { signIn: "password" } },
    { name: "Google", identity: { signIn: "google", email: "operator@camelai.com" } },
    { name: "GitHub", identity: { signIn: "github", email: "operator@qaml.ai" } },
    { name: "non-operator", identity: { signIn: "google", email: "user@example.com" } },
    { name: "signed out", identity: undefined },
  ])("preserves the OAuth return path on explicit sign-in for a $name session", async ({ identity }) => {
    history.replaceState(null, "", `/console/sign-in?next=${encodeURIComponent(next)}`);
    const fetchMock = vi.fn(async (path: string) => {
      if (path === "/console/v2/me") {
        return identity ? json({ tenantId: "tnt_1", tenant: "test", ...identity }) : json({}, 401);
      }
      if (path === "/console/auth/methods") return json({ google: true, github: true });
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    expect((await screen.findByRole("link", { name: /Continue with Google/ })).getAttribute("href"))
      .toBe(`/console/auth/google?next=${encodeURIComponent(next)}`);
    expect(screen.getByRole("link", { name: /Continue with GitHub/ }).getAttribute("href"))
      .toBe(`/console/auth/github?next=${encodeURIComponent(next)}`);
    expect(location.pathname).toBe("/console/sign-in");
    expect(location.search).toBe(`?next=${encodeURIComponent(next)}`);
    expect(fetchMock.mock.calls.some(([path]) => path === "/console/v2/agents")).toBe(false);
  });

  it("shows a suspended account's message instead of the sign-in page", async () => {
    history.replaceState(null, "", "/console/");
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/me") {
        return json({ error: { code: "tenant_suspended", message: "This account is suspended. Contact support." } }, 403);
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(<App />);

    expect((await screen.findByRole("alert")).textContent).toBe("This account is suspended. Contact support.");
    expect(screen.getByRole("button", { name: /Sign out/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Continue with/ })).toBeNull();
  });

  it("keeps the return path while the session loads and when loading fails", async () => {
    history.replaceState(null, "", `/console/sign-in?next=${encodeURIComponent(next)}`);
    let finishLoading!: (response: Response) => void;
    const loading = new Promise<Response>(resolve => { finishLoading = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/me") return loading;
      if (path === "/console/auth/methods") return json({ google: true });
      throw new Error(`Unexpected request: ${path}`);
    }));

    render(<App />);

    expect((await screen.findByRole("link", { name: /Continue with Google/ })).getAttribute("href"))
      .toBe(`/console/auth/google?next=${encodeURIComponent(next)}`);
    expect(location.search).toBe(`?next=${encodeURIComponent(next)}`);
    await act(async () => { finishLoading(json({}, 503)); });
    expect((await screen.findByRole("link", { name: /Continue with Google/ })).getAttribute("href"))
      .toBe(`/console/auth/google?next=${encodeURIComponent(next)}`);
  });

  it.each(["https://evil.example/", "//evil.example/", "/\\evil.example/"])(
    "does not navigate a signed-in browser to an unsafe next: %s",
    async unsafeNext => {
      history.replaceState(null, "", `/console/sign-in?next=${encodeURIComponent(unsafeNext)}`);
      vi.stubGlobal("fetch", vi.fn(async (path: string) => {
        if (path === "/console/v2/me") return json({ tenantId: "tnt_1", tenant: "test" });
        if (path === "/console/auth/methods") return json({ google: true });
        throw new Error(`Unexpected request: ${path}`);
      }));

      render(<App />);

      const login = await screen.findByRole("link", { name: /Continue with Google/ });
      expect(new URL(login.getAttribute("href")!, location.origin).pathname).toBe("/console/auth/google");
      expect(location.pathname).toBe("/console/sign-in");
    },
  );
});

describe("console shell routing", () => {
  function mockSession({ setup, balanceUsd = 47.83, infraCreditUsd, teams = false, accountId, keys }: {
    setup: "new" | "done";
    balanceUsd?: number;
    infraCreditUsd?: number;
    teams?: boolean;
    accountId?: string;
    keys?: ApiToken[];
  }) {
    const done = setup === "done";
    localStorage.setItem(`camelrun.preview:${accountId ?? (teams ? teamMe().tenantId : "tnt_1")}`, "off");
    const tokens: ApiToken[] = keys ?? (done ? [
      { id: "key_1", name: "Backend", prefix: "cr_live_x", scopes: ["*"], createdAt: 1, lastUsedAt: null },
    ] : []);
    const agents: AgentSummary[] = done ? ["playground", "support-bot"].map((key, index) => ({
      id: `agt_${index + 1}`,
      key,
      model: "openai/gpt-5",
      repoId: null,
      branch: "main",
      definition: null,
      createdAt: 1,
      updatedAt: 1,
    })) : [];
    const days: UsageDay[] = done ? [
      { day: "2026-11-30", model: "openai/gpt-5", kind: "turn", cost: 0.01, platformCost: 0.01, responses: 2, input: 10, output: 5 },
    ] : [];
    const responses: Record<string, unknown> = {
      "/console/v2/me": {
        tenantId: "tnt_1",
        tenant: "northwind",
        name: "Maya Okafor",
        balanceUsd,
        tier: "scale",
        busyAgents: { active: 0, limit: 10 },
        email: "maya@example.com",
        signIn: "github",
        login: "mokafor",
        ...(teams ? teamMe() : {}),
        accountId,
      },
      "/console/v2/billing": {
        balanceUsd,
        monthlyCapUsd: 500,
        busyAgents: { busy: 0, limit: 10 },
        usage: [],
        recent: [],
        ...(infraCreditUsd ? { infraCreditUsd } : {}),
      },
      "/console/v2/tokens": { tokens },
      "/console/v2/agents": { agents },
      "/console/v2/usage?days=90": { days },
      ...(teams ? { "/console/v2/team": teamFixture() } : {}),
    };
    const fetch = vi.fn(async (path: string) => (
      Object.hasOwn(responses, path) ? json(responses[path]) : json({}, 404)
    ));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  function renderAt(path: string) {
    history.replaceState(null, "", path);
    render(<App />);
  }

  beforeEach(() => {
    localStorage.clear();
    resetSetupMemory();
  });

  it("opens Get started at home for a new account", async () => {
    mockSession({ setup: "new" });
    renderAt("/console/");

    expect(await screen.findByText("GET_STARTED_PAGE")).toBeTruthy();
    await waitFor(() => expect(document.title).toBe("Get started · camelRun"));
    const link = screen.getByRole("link", { name: /Get started.*Next: your first agent/ });
    expect(link.getAttribute("href")).toBe("/console/start");
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  it("opens Overview at home once setup is skipped, with no progress card", async () => {
    mockSession({ setup: "new" });
    localStorage.setItem("camelrun:setup:tnt_1", "skipped");
    renderAt("/console/");

    expect(await screen.findByText("OVERVIEW_PAGE")).toBeTruthy();
    await waitFor(() => expect(document.title).toBe("Overview · camelRun"));
    expect(screen.queryByRole("link", { name: /^Get started/ })).toBeNull();
    const link = screen.getByRole("link", { name: "Overview" });
    expect(link.getAttribute("href")).toBe("/console/");
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  it("closes the sidebar card on an attributed first job and stays closed without a key or index row", async () => {
    mockSession({ setup: "new", accountId: "fresh" });
    renderAt("/console/");
    await screen.findByText("GET_STARTED_PAGE");
    const card = await screen.findByRole("link", { name: /^Get started/ });
    act(() => saveProgress({ ...setupRuns(), chosen: true, arrived: "website",
      success: { session: "agt_1", run: "run_1", first: true, origin: "website" } }));
    await waitFor(() => expect(localStorage.getItem("camelrun:setup:tnt_1")).toBe("done"));
    await waitFor(() => expect(document.contains(card)).toBe(false));
    cleanup();
    resetSetupMemory();
    renderAt("/console/");
    expect(await screen.findByText("OVERVIEW_PAGE")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /^Get started/ })).toBeNull();
  });

  it("opens Overview at home for an established account, and remembers it", async () => {
    mockSession({ setup: "done" });
    renderAt("/console/");

    expect(await screen.findByText("OVERVIEW_PAGE")).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem("camelrun:setup:tnt_1")).toBe("done"));
  });

  it("Overview in the nav opens the real Overview during setup", async () => {
    mockSession({ setup: "new" });
    renderAt("/console/agents");

    expect(await screen.findByText("AGENTS_PAGE")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("/console/overview");
    expect(screen.getByRole("link", { name: "Agents" }).getAttribute("aria-current")).toBe("page");

    cleanup();
    renderAt("/console/overview");
    expect(await screen.findByText("OVERVIEW_PAGE")).toBeTruthy();
    expect(screen.queryByText("GET_STARTED_PAGE")).toBeNull();
  });

  it("keeps ?start=code at home on Get started", async () => {
    mockSession({ setup: "done" });
    renderAt("/console/?start=code");

    expect(await screen.findByText("GET_STARTED_PAGE")).toBeTruthy();
  });

  it("renders a not-found page for unknown paths", async () => {
    mockSession({ setup: "done" });
    renderAt("/console/nope");

    expect(await screen.findByText("Page not found")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to console" }).getAttribute("href")).toBe("/console/");
    await waitFor(() => expect(document.title).toBe("Page not found · camelRun"));
    expect(screen.queryByText("AGENTS_PAGE")).toBeNull();
  });

  it("redirects old URLs and keeps the query", async () => {
    mockSession({ setup: "done" });
    renderAt("/console/billing?checkout=success");

    expect(await screen.findByText("BILLING_PAGE")).toBeTruthy();
    expect(location.pathname).toBe("/console/settings/billing");
    expect(location.search).toBe("?checkout=success");
    await waitFor(() => expect(document.title).toBe("Billing · Settings · camelRun"));
    expect(screen.getByRole("link", { name: "Back to console" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Billing" }).getAttribute("aria-current")).toBe("page");

    cleanup();
    renderAt("/console/tokens");
    expect(await screen.findByRole("heading", { name: "API keys", level: 1 })).toBeTruthy();
    expect(location.pathname).toBe("/console/api-keys");

    cleanup();
    renderAt("/console/channels");
    expect(await screen.findByText("CHANNELS_PAGE")).toBeTruthy();
    expect(location.pathname).toBe("/console/integrations/channels");
  });

  it("opens old Models links in the main nav and switches to API keys from the mobile sheet", async () => {
    mockSession({ setup: "done" });
    const user = userEvent.setup();
    renderAt("/console/settings/models?from=guide#providers");

    expect(await screen.findByText("MODELS_PAGE")).toBeTruthy();
    expect(location.pathname + location.search + location.hash).toBe("/console/models?from=guide#providers");
    const main = within(screen.getByRole("navigation", { name: "Main" }));
    expect(main.getByRole("link", { name: "Models", current: "page" }).getAttribute("href")).toBe("/console/models");

    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Navigation" }));
    expect(sheet.getByRole("link", { name: "Models", current: "page" })).toBeTruthy();
    await user.click(sheet.getByRole("link", { name: "API keys" }));
    expect(await screen.findByRole("heading", { name: "API keys", level: 1 })).toBeTruthy();
    expect(location.pathname).toBe("/console/api-keys");
    expect(main.getByRole("link", { name: "API keys", current: "page" })).toBeTruthy();
  });

  it("labels keys made by the signed-in account using the account ID from /me", async () => {
    const own = { ...samKey, createdBy: { accountId: "acct_maya", name: "Maya Okafor" } };
    const other = { ...own, id: "key_other", name: "Integration", createdBy: { ...own.createdBy, accountId: "acct_other" } };
    mockSession({
      setup: "done",
      accountId: "acct_maya",
      keys: [own, other],
    });
    renderAt("/console/api-keys");

    const ownRow = within(await screen.findByRole("row", { name: /Build server/ }));
    const otherRow = within(screen.getByRole("row", { name: /Integration/ }));
    expect(ownRow.getAllByText("Made by you")).toHaveLength(2);
    expect(otherRow.getAllByText("Made by Maya Okafor")).toHaveLength(2);
  });

  it.todo("gets the signed-in account ID from the real /console/v2/me response for API key attribution");

  it("shows Made by you for a matching creator ID when the creator's name is missing", async () => {
    const own = { ...samKey, createdBy: { accountId: "acct_maya", name: null } };
    const other = { ...own, id: "key_other", name: "Integration", createdBy: { accountId: "acct_other", name: null } };
    mockSession({ setup: "done", accountId: "acct_maya", keys: [own, other] });
    renderAt("/console/api-keys");

    const ownRow = within(await screen.findByRole("row", { name: /Build server/ }));
    const otherRow = within(screen.getByRole("row", { name: /Integration/ }));
    expect(ownRow.getAllByText("Made by you")).toHaveLength(2);
    expect(otherRow.queryByText("Made by you")).toBeNull();
  });

  it("renders the agent page for each agent tab", async () => {
    mockSession({ setup: "done" });

    for (const tab of ["runs", "files", "schedules", "settings"]) {
      renderAt(`/console/agents/agt_1/${tab}`);
      expect(await screen.findByText("AGENT_PAGE agt_1")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Agents" }).getAttribute("aria-current")).toBe("page");
      await waitFor(() => expect(document.title).toBe("Agents · camelRun"));
      cleanup();
    }
  });

  it("shows one Integrations title above the Channels and Webhooks tabs", async () => {
    mockSession({ setup: "done" });
    renderAt("/console/integrations/webhooks");

    expect(await screen.findByText("WEBHOOKS_PAGE")).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 1 }).map(heading => heading.textContent)).toEqual(["Integrations"]);
    expect(screen.getByText("Connect your agents to Telegram, Slack, email, your own code and your servers.")).toBeTruthy();
    await waitFor(() => expect(document.title).toBe("Webhooks · Integrations · camelRun"));
    const tabs = within(screen.getByRole("navigation", { name: "Integrations" }));
    expect(tabs.getByRole("link", { name: "Channels" }).getAttribute("href")).toBe("/console/integrations/channels");
    expect(tabs.getByRole("link", { name: "Webhooks" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Integrations" }).getAttribute("aria-current")).toBe("page");
  });

  it("alerts when credit runs out, except on Billing", async () => {
    mockSession({ setup: "done", balanceUsd: 0 });
    renderAt("/console/agents");

    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText("You're out of credit")).toBeTruthy();
    expect(alert.getByText("Agents on included models can't run until you add more.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Use your own model key" }).getAttribute("href")).toBe("/console/models");
    expect(screen.getAllByRole("link", { name: "Add credit" }).map(link => link.getAttribute("href")))
      .toContain("/console/settings/billing?add=credit");

    cleanup();
    mockSession({ setup: "done", balanceUsd: 0, infraCreditUsd: 5 });
    renderAt("/console/agents");
    const infraAlert = within(await screen.findByRole("alert"));
    expect(infraAlert.getByText("Included models need credit")).toBeTruthy();
    expect(infraAlert.getByText("You also have $5.00 of free credit for agents that use your own model key.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add a model key" })).toBeTruthy();

    cleanup();
    mockSession({ setup: "done", balanceUsd: 0 });
    renderAt("/console/settings/billing");
    expect(await screen.findByText("BILLING_PAGE")).toBeTruthy();
    // Billing's own Credit panel is the one place to add credit: no page alert, and no button in the sidebar's credit row.
    const sidebar = within(screen.getByRole("complementary"));
    expect((await sidebar.findByRole("link", { name: /Credit/ })).getAttribute("href")).toBe("/console/settings/billing");
    expect(sidebar.queryByRole("link", { name: "Add credit" })).toBeNull();
    expect(screen.queryAllByRole("alert").some(element => element.textContent?.includes("can't run until you add more"))).toBe(false);
  });

  it("marks low credit in the sidebar only", async () => {
    mockSession({ setup: "done", balanceUsd: 1.4 });
    renderAt("/console/agents");

    const sidebar = within(await screen.findByRole("complementary"));
    expect(await sidebar.findByText("· low")).toBeTruthy();
    expect(screen.queryAllByRole("alert").some(element => /credit/i.test(element.textContent ?? ""))).toBe(false);
  });

  it("opens the account menu with Settings, the guide and Sign out", async () => {
    mockSession({ setup: "done" });
    const user = userEvent.setup();
    renderAt("/console/agents");

    await user.click(await screen.findByRole("button", { name: "Maya Okafor" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(menu.getByRole("menuitem", { name: "Get started guide" })).toBeTruthy();
    expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
    expect(menu.getByText("maya@example.com")).toBeTruthy();
    expect(menu.queryByRole("menuitem", { name: "Invite people" })).toBeNull();
  });

  it("shows page not found at the Team route when teams are off", async () => {
    const fetch = mockSession({ setup: "done" });
    renderAt("/console/settings/team");

    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeTruthy();
    const nav = within(screen.getByRole("navigation", { name: "Settings" }));
    expect(nav.queryByRole("link", { name: "Team" })).toBeNull();
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain("/console/v2/team");
  });

  it("opens Team settings from the joined notice", async () => {
    mockSession({ setup: "done", teams: true });
    const user = userEvent.setup();
    renderAt(`/console/?joined=${teamMe().tenantId}`);

    expect(await screen.findByText("You joined Northwind")).toBeTruthy();
    expect(screen.getByText("You can now use its agents and API keys. Anything you run is paid from the team's credit.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "See who's on it" }));
    expect(await screen.findByRole("region", { name: "People" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Team" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByText("You joined Northwind")).toBeNull();
  });
});
