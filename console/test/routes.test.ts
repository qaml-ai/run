import { expect, it } from "vitest";
import { AGENT_TABS, documentTitle, redirectFor, routeFor } from "@/lib/nav";

it("keeps Home active and titles each tab", () => {
  for (const path of ["", "overview", "usage", "spend", "issues", "outcomes"]) {
    expect(routeFor(path)).toMatchObject({ page: "home", homeTab: path || "overview", nav: "" });
    const prefix = path && path !== "overview" ? path[0].toUpperCase() + path.slice(1) + " · " : "";
    expect(documentTitle(path, false)).toBe(prefix + "Home · camelRun");
  }
  expect(documentTitle("", true, undefined)).toBe("Get started · camelRun");
  expect(routeFor("issues/x").page).toBe("not-found");
});

it("keeps Home active on the SQL page without redirecting", () => {
  expect(routeFor("sql")).toMatchObject({ page: "sql", title: "Query with SQL", nav: "" });
  expect(redirectFor("sql", "", "")).toBeUndefined();
  expect(documentTitle("sql", false, undefined)).toBe("Query with SQL · camelRun");
});

it("splits Agents and Sessions and preserves legacy tab links", () => {
  expect(routeFor("agents")).toMatchObject({ page: "agents-next", nav: "agents" });
  expect(routeFor("agents/support")).toMatchObject({ page: "agent-next", id: "support", nav: "agents" });
  expect(documentTitle("agents/support", false, "support")).toBe("support · Agents · camelRun");
  expect(routeFor("sessions")).toMatchObject({ page: "sessions", nav: "sessions" });
  expect(documentTitle("sessions", false)).toBe("Sessions · camelRun");
  for (const tab of [undefined, ...AGENT_TABS]) {
    const suffix = "agt_42" + (tab ? "/" + tab : "");
    const path = "sessions/" + suffix;
    expect(routeFor(path)).toMatchObject({ page: "session", id: "agt_42", tab, nav: "sessions" });
    expect(documentTitle(path, false, "Support")).toBe("Support · Sessions · camelRun");
    expect(redirectFor("agents/" + suffix, "?run=x", "#a")).toBe(path + "?run=x#a");
    expect(redirectFor(path, "?run=x", "#a")).toBeUndefined();
  }
  expect(routeFor("sessions/agt_42/no").page).toBe("not-found");
  expect(redirectFor("agents/support", "", "")).toBeUndefined();
});

it("recognizes the Conversation tab only on a session", () => {
  expect(routeFor("sessions/agt_42/conversation")).toMatchObject({ page: "session", id: "agt_42", tab: "conversation" });
  expect(routeFor("agents/agt_42/conversation").page).toBe("not-found");
  expect(redirectFor("agents/agt_42/conversation", "", "")).toBeUndefined();
});

it.each(["?set=set_1&run=run_1", "?definitionSlug=returns"])("keeps the Evals link %s in place", search => {
  expect(redirectFor("evals", search)).toBeUndefined();
  expect(routeFor("evals")).toMatchObject({ page: "evals", nav: "agents" });
});

it.each([
  ["agents/my-key/runs", "?run=a", "agents/my-key?run=a#keep"],
  ["agents/a%2fb%252B/settings", "?x=a%20b&run=1", "agents/a%2fb%252B?x=a%20b&run=1#keep"],
  ["agents/agt_support/files", "?definition=1", "agents/agt_support?definition=1#keep"],
  ["agents/agt_a/nope", "", undefined],
  ["agents/a/runs/extra", "", undefined],
  ["agents", "?show=needs-you", "agents?show=waiting#keep"],
  ["agents", "?show=needs-you&new=1", ""],
  ["agents", "?show=failed", ""],
  ["agents", "?new=1", ""],
  ["usage", "?tab=day", ""],
  ["definitions", "?edit=agt_support", "agents"],
  ["usage", "?days=90", ""],
  ["usage", "?range=30d&days=90", undefined],
  ["agents/agt_support", "?definition=1", undefined],
  ["agents/agt_a%2Bb/runs", "?run=x", "sessions/agt_a%2Bb/runs?run=x#keep"],
] as const)("only redirects unambiguous legacy %s%s links to a current page", (path, search, target) => {
  expect(redirectFor(path, search, "#keep")).toBe(target);
});

it.each(["sessions", "sessions/a", "sessions/a/runs", "spend", "issues", "outcomes"])("leaves %s in place", path => {
  expect(redirectFor(path, "?a=1", "#x")).toBeUndefined();
});

it("decodes identifiers exactly once and tolerates a malformed escape", () => {
  expect(routeFor("sessions/a%252Bb").id).toBe("a%2Bb");
  expect(routeFor("agents/a%2Bb").id).toBe("a+b");
  expect(routeFor("sessions/a%2").id).toBe("a%2");
});
