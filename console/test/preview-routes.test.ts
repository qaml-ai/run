import { expect, it } from "vitest";
import { AGENT_TABS, documentTitle, redirectFor, routeFor } from "@/lib/nav";

const on = { preview: true };
const off = { preview: false };

it("keeps existing routes, redirects and titles with preview off, including shorthand links", () => {
  const paths = [
    "", "overview", "agents", "agents/agt_1", ...AGENT_TABS.map(tab => "agents/agt_1/" + tab),
    "start", "usage", "evals", "experiments", "definitions", "models", "api-keys", "repos", "repos/r",
    "repos/r/files", "repos/r/history", "integrations", "integrations/channels", "integrations/webhooks",
    "integrations/credentials", "settings", "settings/account", "settings/billing", "settings/team", "settings/models",
    "settings/api-keys", "settings/keys", "settings/tokens", "tokens", "billing", "account", "team", "telemetry",
    "channels", "webhooks", "quickstart", "inbox", "workspaces", "computers", "signup", "volumes", "volumes/r",
    "sign-in", "invite/xyz", "unknown", "usage/x", "agents/a/nope", "agents/a/files/x",
  ];
  for (const path of paths) {
    expect(routeFor(path, off), path).toEqual(routeFor(path));
    expect(documentTitle(path, false, "A", off), path).toBe(documentTitle(path, false, "A"));
    for (const search of ["", "?days=1", "?edit=abc", "?show=needs-you", "?section=models"]) {
      expect(redirectFor(path, search, "#models", off), path).toBe(redirectFor(path, search, "#models"));
    }
    if (!["", "overview", "usage", "agents", "definitions"].includes(path) && !path.startsWith("agents/")) {
      expect(routeFor(path, on), path).toEqual(routeFor(path));
      expect(redirectFor(path, "?tab=models", "#x", on), path).toBe(redirectFor(path, "?tab=models", "#x"));
    }
  }
  expect(redirectFor("agents", "?show=needs-you", "#x", off)).toBe("agents?show=waiting#x");
  expect(redirectFor("usage", "?days=1", "", off)).toBeUndefined();
  expect(redirectFor("definitions", "?edit=abc", "", off)).toBeUndefined();
});

it("keeps Home active and titles each tab", () => {
  for (const path of ["", "overview", "usage", "spend", "issues", "outcomes"]) {
    expect(routeFor(path, on)).toMatchObject({ page: "home", homeTab: path || "overview", nav: "" });
    const prefix = path && path !== "overview" ? path[0].toUpperCase() + path.slice(1) + " · " : "";
    expect(documentTitle(path, false, undefined, on)).toBe(prefix + "Home · camelRun");
  }
  expect(documentTitle("", true, undefined, on)).toBe("Get started · camelRun");
  expect(routeFor("issues/x", on).page).toBe("not-found");
});

it("keeps Home active on the SQL page without redirecting", () => {
  expect(routeFor("sql", on)).toMatchObject({ page: "sql", title: "Query with SQL", nav: "" });
  expect(redirectFor("sql", "", "", on)).toBeUndefined();
  expect(documentTitle("sql", false, undefined, on)).toBe("Query with SQL · camelRun");
});

it("splits Agents and Sessions and preserves legacy tab links", () => {
  expect(routeFor("agents", on)).toMatchObject({ page: "agents-next", nav: "agents" });
  expect(routeFor("agents/support", on)).toMatchObject({ page: "agent-next", id: "support", nav: "agents" });
  expect(documentTitle("agents/support", false, "support", on)).toBe("support · Agents · camelRun");
  expect(routeFor("sessions", on)).toMatchObject({ page: "sessions", nav: "sessions" });
  expect(documentTitle("sessions", false, undefined, on)).toBe("Sessions · camelRun");
  for (const tab of [undefined, ...AGENT_TABS]) {
    const suffix = "agt_42" + (tab ? "/" + tab : "");
    const path = "sessions/" + suffix;
    expect(routeFor(path, on)).toMatchObject({ page: "session", id: "agt_42", tab, nav: "sessions" });
    expect(documentTitle(path, false, "Support", on)).toBe("Support · Sessions · camelRun");
    expect(redirectFor("agents/" + suffix, "?run=x", "#a", on)).toBe(path + "?run=x#a");
    expect(redirectFor(path, "?run=x", "#a", off)).toBeUndefined();
  }
  expect(routeFor("sessions/agt_42/no", on).page).toBe("not-found");
  expect(redirectFor("agents/support", "", "", on)).toBeUndefined();
});

it("recognizes the Conversation tab only on a session", () => {
  expect(routeFor("sessions/agt_42/conversation", on)).toMatchObject({ page: "session", id: "agt_42", tab: "conversation" });
  expect(routeFor("agents/agt_42/conversation", on).page).toBe("not-found");
  expect(redirectFor("agents/agt_42/conversation", "", "", on)).toBeUndefined();
});

it.each([
  ["agents/my-key/runs", "?run=a", ""],
  ["agents", "?show=needs-you&new=1", ""],
  ["agents", "?show=failed", ""],
  ["agents", "?new=1", ""],
  ["usage", "?tab=day", ""],
  ["definitions", "?edit=agt_support", "agents"],
  ["usage", "?days=90", ""],
  ["usage", "?range=30d&days=90", undefined],
  ["agents/agt_support", "?definition=1", undefined],
  ["agents/agt_a%2Bb/runs", "?run=x", "sessions/agt_a%2Bb/runs?run=x#keep"],
] as const)("only redirects unambiguous legacy %s%s links to an equivalent preview page", (path, search, target) => {
  expect(redirectFor(path, search, "#keep", on)).toBe(target);
});

it.each(["sessions", "sessions/a", "sessions/a/runs", "spend", "issues", "outcomes"])("leaves %s not found with preview off", path => {
  expect(routeFor(path, off).page).toBe("not-found");
  expect(redirectFor(path, "?a=1", "#x")).toBeUndefined();
  expect(redirectFor(path, "?a=1", "#x", on)).toBeUndefined();
});

it("decodes preview identifiers exactly once and tolerates a malformed escape", () => {
  expect(routeFor("sessions/a%252Bb", on).id).toBe("a%2Bb");
  expect(routeFor("agents/a%2Bb", on).id).toBe("a+b");
  expect(routeFor("sessions/a%2", on).id).toBe("a%2");
});
