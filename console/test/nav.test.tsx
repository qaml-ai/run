import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SidebarContent } from "../web/components/app-sidebar";
import { MainNav, SettingsNav } from "../web/components/console-nav";
import { BUILD_NAV, SETTINGS_ITEM, SETTINGS_NAV, WATCH_NAV, documentTitle, inviteToken, redirectFor, routeFor, type Route } from "../web/lib/nav";
import { codeSteps } from "../web/lib/onboarding";

afterEach(() => cleanup());

describe("v2 console navigation", () => {
  it("lists the main nav in two fixed groups", () => {
    expect(WATCH_NAV.map(item => item.label)).toEqual(["Overview", "Agents", "Usage"]);
    expect(BUILD_NAV.map(item => item.label)).toEqual(["Definitions", "Repositories", "Integrations"]);
    expect(SETTINGS_NAV.map(item => item.label)).toEqual(["API keys", "Models", "Billing", "Team", "Account"]);
    expect(SETTINGS_ITEM.label).toBe("Settings");

    expect(WATCH_NAV.map(item => item.to)).toEqual(["", "agents", "usage"]);
    expect(BUILD_NAV.map(item => item.to)).toEqual(["definitions", "repos", "integrations/channels"]);
    expect(SETTINGS_NAV.map(item => item.to)).toEqual(["settings/api-keys", "settings/models", "settings/billing", "settings/team", "settings/account"]);
    expect(SETTINGS_ITEM.to).toBe("settings/api-keys");
  });

  it("routes every place, and unknown paths to not found", () => {
    const notFound = { page: "not-found", area: "console" } as const;
    const routes: Record<string, Omit<Route, "title">> = {
      "": { page: "overview", area: "console", nav: "" },
      overview: { page: "overview", area: "console", nav: "" },
      start: { page: "start", area: "console", nav: undefined },
      agents: { page: "agents", area: "console", nav: "agents" },
      "agents/agt_1": { page: "agent", area: "console", nav: "agents", id: "agt_1", tab: undefined },
      "agents/agt_1/runs": { page: "agent", area: "console", nav: "agents", id: "agt_1", tab: "runs" },
      "agents/agt_1/files": { page: "agent", area: "console", nav: "agents", id: "agt_1", tab: "files" },
      "agents/agt_1/schedules": { page: "agent", area: "console", nav: "agents", id: "agt_1", tab: "schedules" },
      "agents/agt_1/settings": { page: "agent", area: "console", nav: "agents", id: "agt_1", tab: "settings" },
      "agents/agt_1/nope": notFound,
      "agents/agt_1/runs/x": notFound,
      usage: { page: "usage", area: "console", nav: "usage" },
      definitions: { page: "definitions", area: "console", nav: "definitions" },
      repos: { page: "repos", area: "console", nav: "repos" },
      "repos/repo_1": { page: "repo", area: "console", nav: "repos", id: "repo_1" },
      "repos/repo_1/history": { page: "repo", area: "console", nav: "repos", id: "repo_1", tab: "history" },
      "repos/repo_1/nope": notFound,
      "integrations/channels": { page: "channels", area: "console", nav: "integrations/channels", tabs: "integrations" },
      "integrations/webhooks": { page: "webhooks", area: "console", nav: "integrations/channels", tabs: "integrations" },
      "integrations/nope": notFound,
      "settings/account": { page: "account", area: "settings", nav: "settings/account" },
      "settings/api-keys": { page: "api-keys", area: "settings", nav: "settings/api-keys" },
      "settings/models": { page: "models", area: "settings", nav: "settings/models" },
      "settings/billing": { page: "billing", area: "settings", nav: "settings/billing" },
      "settings/team": { page: "team", area: "settings", nav: "settings/team" },
      "settings/nope": notFound,
      "settings/constructor": notFound,
      nope: notFound,
      "definitions/x": notFound,
      "usage/x": notFound,
    };

    for (const [path, expected] of Object.entries(routes)) {
      const { page, area, nav, id, tab, tabs } = routeFor(path);
      expect({ page, area, nav, id, tab, tabs }, `/console/${path}`).toEqual(expected);
    }
  });

  it("redirects old URLs to their new homes, keeping the query", () => {
    const redirects = [
      ["tokens", "", "settings/api-keys"],
      ["models", "", "settings/models"],
      ["billing", "", "settings/billing"],
      ["billing", "?checkout=success&session=cs_1", "settings/billing?checkout=success&session=cs_1"],
      ["team", "?invite=1", "settings/team?invite=1"],
      ["account", "", "settings/account"],
      ["settings", "", "settings/api-keys"],
      ["settings", "?source=menu", "settings/api-keys?source=menu"],
      ["telemetry", "", "settings/account"],
      ["channels", "", "integrations/channels"],
      ["webhooks", "?x=1", "integrations/webhooks?x=1"],
      ["integrations", "", "integrations/channels"],
      ["quickstart", "?start=code", "start?start=code"],
      ["signup", "", ""],
      ["volumes", "", "repos"],
      ["volumes/repo_123", "", "repos/repo_123"],
      ["inbox", "", "agents"],
      ["agents", "?show=needs-you", "agents?show=waiting"],
      ["agents", "?show=needs-you&new=1", "agents?show=waiting&new=1"],
      ["workspaces", "", ""],
      ["computers", "", ""],
    ];
    for (const [path, search, destination] of redirects) {
      expect(redirectFor(path, search), `/console/${path}${search}`).toBe(destination);
    }

    const currentPaths = [
      "", "overview", "agents", "agents/agt_1/runs", "settings/billing", "settings/team",
      "integrations/channels", "start", "nope", "constructor", "toString",
    ];
    for (const path of currentPaths) {
      expect(redirectFor(path, ""), `/console/${path}`).toBeUndefined();
    }
    expect(redirectFor("agents", "?show=waiting")).toBeUndefined();
    expect(redirectFor("agents/agt_1", "?show=needs-you")).toBeUndefined();
  });

  it("extracts and decodes a token from a single invite path segment", () => {
    expect(inviteToken("invite/token_123")).toBe("token_123");
    expect(inviteToken("invite/a%2Fb%2Bc")).toBe("a/b+c");
    for (const path of ["", "invite", "invite/", "invite/token/extra", "settings/team"]) {
      expect(inviteToken(path), path).toBeUndefined();
    }
  });

  it("handles malformed percent encoding in an invite path without throwing", () => {
    expect(inviteToken("invite/%")).toBe("%");
    expect(inviteToken("invite/abc%E2%8")).toBe("abc%E2%8");
  });

  it("titles browser tabs by place", () => {
    expect(documentTitle("agents")).toBe("Agents · camelRun");
    expect(documentTitle("repos")).toBe("Repositories · camelRun");
    expect(documentTitle("", true)).toBe("Get started · camelRun");
    expect(documentTitle("")).toBe("Overview · camelRun");
    expect(documentTitle("settings/api-keys")).toBe("API keys · Settings · camelRun");
    expect(documentTitle("settings/billing")).toBe("Billing · Settings · camelRun");
    expect(documentTitle("integrations/webhooks")).toBe("Webhooks · Integrations · camelRun");
    expect(documentTitle("agents/agt_1/runs")).toBe("Agents · camelRun");
    // Once the page has its name, a tab other than the first leads.
    expect(documentTitle("agents/agt_1/runs", false, "support-triage")).toBe("Runs · support-triage · Agents · camelRun");
    expect(documentTitle("agents/agt_1", false, "support-triage")).toBe("support-triage · Agents · camelRun");
    expect(documentTitle("repos/repo_1/history", false, "docs")).toBe("History · docs · Repositories · camelRun");
    expect(documentTitle("nope")).toBe("Page not found · camelRun");
  });

  it("renders sidebar links with /console/ base URLs", () => {
    const link = (name: string) => screen.getByRole("link", { name: accessibleName => accessibleName === name });

    const main = render(<MainNav current="agents" overviewTo="" />);
    expect(link("Overview").getAttribute("href")).toBe("/console/");
    expect(link("Agents").getAttribute("href")).toBe("/console/agents");
    expect(link("Agents").getAttribute("aria-current")).toBe("page");
    expect(link("Usage").getAttribute("href")).toBe("/console/usage");
    expect(link("Usage").hasAttribute("aria-current")).toBe(false);
    expect(link("Definitions").getAttribute("href")).toBe("/console/definitions");
    expect(link("Repositories").getAttribute("href")).toBe("/console/repos");
    expect(link("Integrations").getAttribute("href")).toBe("/console/integrations/channels");
    main.unmount();

    const overview = render(<MainNav current="" overviewTo="overview" />);
    expect(link("Overview").getAttribute("href")).toBe("/console/overview");
    expect(link("Overview").getAttribute("aria-current")).toBe("page");
    overview.unmount();

    render(<SettingsNav current="settings/api-keys" teams />);
    expect(link("Back to console").getAttribute("href")).toBe("/console/");
    expect(link("Account").getAttribute("href")).toBe("/console/settings/account");
    expect(link("API keys").getAttribute("href")).toBe("/console/settings/api-keys");
    expect(link("API keys").getAttribute("aria-current")).toBe("page");
    expect(link("Models").getAttribute("href")).toBe("/console/settings/models");
    expect(link("Billing").getAttribute("href")).toBe("/console/settings/billing");
    expect(link("Team").getAttribute("href")).toBe("/console/settings/team");
  });

  it("keeps the other Settings links when teams are off", () => {
    render(<SettingsNav current="settings/api-keys" teams={false} />);
    const nav = within(screen.getByRole("navigation", { name: "Settings" }));
    expect(nav.getAllByRole("link").map(link => link.textContent)).toEqual(["API keys", "Models", "Billing", "Account"]);
  });

  it("shows Get started's progress card with the next step's short label, and hides it once every step is done", () => {
    const me = { tenantId: "tnt_1", tenant: "northwind", name: "Maya Okafor", balanceUsd: 5, tier: "free", busyAgents: { active: 0, limit: 2 } };
    const steps = (done: string[]) => codeSteps({}).map(step => ({ ...step, done: done.includes(step.id) }));
    const props = { route: routeFor("agents"), me, overviewTo: "overview", starting: false };

    const open = render(<SidebarContent {...props} setup={steps(["try", "key"])} />);
    const card = screen.getByRole("link", { name: /^Get started/ });
    expect(card.getAttribute("href")).toBe("/console/start");
    expect(card.textContent).toContain("2/3");
    expect(card.textContent).toContain("Next: Call it from code");
    open.unmount();

    render(<SidebarContent {...props} setup={steps(["try", "key", "code"])} />);
    expect(screen.queryByText(/^Next:/)).toBeNull();
  });
});
