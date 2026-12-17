import { expect, it } from "vitest";
import { AGENT_TABS, documentTitle, previewOffPath, redirectFor, routeFor } from "@/lib/nav";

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

it("splits Agents and Sessions and preserves all five session tabs", () => {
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

it.each([
  ["agents/my-key/runs", "?run=a", "sessions/my-key/runs?run=a"],
  ["agents", "?show=needs-you&new=1", "sessions?show=waiting&new=1"],
  ["agents", "?show=failed", "sessions?show=failed"],
  ["definitions", "?foo=bar", "agents?foo=bar"],
  ["definitions", "?edit=support-agent&foo=bar", "agents/support-agent?foo=bar"],
  ["usage", "?days=1", "usage?range=today"],
  ["usage", "?days=30", "usage?range=30d"],
  ["usage", "?days=7&tab=day", "usage?tab=day"],
  ["usage", "?days=29", "usage"],
  ["usage", "?days=31", "usage?range=30d"],
  ["usage", "?days=90&tab=model", "usage?tab=model&range=30d"],
  ["usage", "?days=invalid", "usage"],
])("moves old %s%s links into the preview", (path, search, target) => {
  expect(redirectFor(path, search, "#keep", on)).toBe(target + "#keep");
});

it.each([
  ["agents", "", "definitions"],
  ["agents/support-agent", "?issue=one", "definitions"],
  ["agents/a%2Bb", "?keep=y&edit=other", "definitions?keep=y"],
  ["sessions", "?show=waiting", "agents?show=waiting"],
  ["sessions/agt_1", "?goal=x", "agents/agt_1"],
  ["sessions/agt_1/files", "?run=one&path=home", "agents/agt_1/files?path=home"],
  ["overview", "?range=today&agent=a&day=2026-12-14&person=p", "overview"],
  ["", "?run=1&issue=2&person=3&goal=4&runs=5&keep=6", "?keep=6"],
  ["usage", "?range=today&agent=a", "usage?days=1"],
  ["usage", "?range=30d&day=2026-12-14", "usage?days=30"],
  ["usage", "?range=7d&days=90", "usage?days=7"],
  ["usage", "?tab=day", "usage?tab=day&days=7"],
  ["sessions/agt_1/runs", "?run=run_1&issue=x", "agents/agt_1/runs?run=run_1"],
  ["evals", "?set=a&run=evr_1", "evals?set=a&run=evr_1"],
  ["experiments", "?agent=a&day=1&goal=b", "experiments?agent=a&day=1&goal=b"],
  ["spend", "?range=30d&agent=b", "usage?days=30"],
  ["issues", "?range=today&issue=1", "usage?days=1"],
  ["outcomes", "?goal=2", "usage?days=7"],
  ["settings/billing", "?add=credit", "settings/billing?add=credit"],
])("leaves preview %s%s at its equivalent", (path, search, target) => {
  expect(previewOffPath(path, search)).toBe(target);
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
