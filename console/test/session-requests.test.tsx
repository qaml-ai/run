import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { Message, PendingInput, SessionDetail, SessionRun } from "@/lib/client/types";
import { SessionPage } from "@/pages/sessions/session";
import { rememberSentRun, SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";

vi.mock("@/lib/client/api", () => import("./finish-sessions-api"));

const now = +new Date(2026, 11, 14, 15, 5);
const day = 86_400_000;
const me = sentRunScope({ tenantId: "tenant_1", accountId: "me" })!;
const url = "https://mcp.linear.app/connect?state=s3cr3t-state&session=42";
const paused: SessionRun = {
  id: "run_1", sessionId: "agt_1", status: "input_required", startedAt: now - 60_000, idempotencyKey: null, text: "", output: null,
  batchedInto: null, inputs: [], toolSteps: [], filesChanged: [], error: null, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, vmMs: 0 },
};
const session: SessionDetail = {
  id: "agt_1", key: "launch-plan", agent: "ops-agent", status: "idle", activeRunId: null, lastRun: paused, tenantId: "tenant_1",
  configHash: "config", engine: "pi", model: "azure/gpt-6-luna", keyScope: null, instructions: "", language: null, tools: [],
  mcpServers: [{ name: "linear", url: "https://mcp.example.com" }], builtins: [], approvalRequired: [], skills: [],
  queue: { mode: "each", windowMs: 0 }, repoId: null, branch: "main", spendLimitUsd: 10, idleTtlSeconds: 60,
  dreaming: { enabled: false, idleSeconds: 600 }, history: { enabled: true }, sandbox: { instanceType: "standard-1" },
  lineage: null, messageCount: 1, createdAt: now - day, updatedAt: now - 60_000,
};
const asked: Message = { seq: 1, at: now - 60_000, role: "user", runId: "run_1", text: "File the launch bugs." };
const pending = (elicitation: Record<string, unknown>, actor?: string): PendingInput => ({
  id: "inp_1", runId: "run_1", kind: "question", ...(actor && { actor }), runStartedAt: now - 60_000, expiresAt: now + 14 * day,
  prompt: { tool: "linear__create_issue", question: elicitation.message, elicitation },
});
const formInput = (properties: Record<string, unknown>, required: string[] = [], actor?: string) =>
  pending({ mode: "form", message: "Where should these go?", requestedSchema: { type: "object", properties, required } }, actor);
const signIn = (actor?: string, message = `Connect Linear at ${url} to file issues.`) =>
  pending({ mode: "url", message, url, elicitationId: "e1" }, actor);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(now);
  vi.mocked(api.getSession).mockResolvedValue(session);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [asked], earlier: null });
  vi.mocked(api.listSessionSchedules).mockResolvedValue([]);
  vi.mocked(api.listSessionRuns).mockResolvedValue([]);
  vi.mocked(api.listRuns).mockResolvedValue({
    count: 0, runs: [], truncated: false, nextCursor: null, scope: { filters: {}, timeRange: { since: 0, untilExclusive: now } },
  });
  vi.mocked(api.listSessionEvents).mockResolvedValue([]);
  vi.mocked(api.followSession).mockImplementation(() => new Promise(() => {}));
  vi.mocked(api.answerInput).mockResolvedValue({ ...paused, status: "running" });
  vi.mocked(api.summarizeRuns).mockResolvedValue({ totals: { runs: 1, costUsd: 0, durationMs: { p50: null } }, truncated: false } as never);
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.stubGlobal("open", vi.fn());
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const field = (name: string | RegExp) => screen.getByRole<HTMLInputElement>("textbox", { name });
const type = (name: string | RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
const undo = () => within(screen.getByRole("region", { name: /^ops-agent/ })).getByRole("button", { name: "Undo" });

async function open(input: PendingInput, scope: string | undefined = me) {
  vi.mocked(api.listPendingInputs).mockResolvedValue([input]);
  const page = render(<SentRunScope value={scope}><SessionPage id="agt_1" /></SentRunScope>);
  await tick(0);
  // The form's own code loads when there's a form to fill in.
  await act(async () => { await import("@/pages/sessions/session/request-form"); });
  await tick(0);
  return page;
}

const sent = (body: unknown) => expect(vi.mocked(api.answerInput).mock.calls).toStrictEqual([["agt_1", "inp_1", body, { keepalive: false }]]);

describe("a form an MCP server asks for", () => {
  const everything = {
    title: { type: "string", title: "Issue title", description: "What the team will see", minLength: 3 },
    reporter: { type: "string", title: "Reporter", format: "email" },
    link: { type: "string", title: "Link", format: "uri" },
    due: { type: "string", title: "Due", format: "date" },
    call: { type: "string", title: "Review call", format: "date-time" },
    hours: { type: "number", title: "Hours" },
    points: { type: "integer", title: "Points", minimum: 1, maximum: 8, default: 3 },
    urgent: { type: "boolean", title: "Urgent" },
    team: { type: "string", title: "Team", oneOf: [{ const: "t1", title: "Web" }, { const: "t2", title: "Mobile" }] },
    labels: { type: "array", title: "Labels", items: { type: "string", enum: ["bug", "launch", "later"] } },
  };

  it("draws every kind of field and sends what was filled in, as the paused run's person", async () => {
    await open(formInput(everything, ["title", "team"], "Clara Moss"));
    expect(screen.getByRole("heading", { name: "ops-agent asked for some details" })).toBeTruthy();
    expect(screen.getByText(/^Asked by the/).textContent).toBe("Asked by the linear MCP server, for create_issue");
    expect(screen.getByText("“Where should these go?”")).toBeTruthy();
    expect(field(/^Issue title/).getAttribute("aria-required")).toBe("true");
    expect(field("Points (optional)").value).toBe("3");
    expect(screen.getByText("What the team will see. At least 3 characters.")).toBeTruthy();
    expect(screen.getByText(/Your answers go to/).textContent).toBe(
      "Your answers go to the linear MCP server as Clara's. If you decline, ops-agent carries on without them.",
    );

    type(/^Issue title/, "Checkout is slow");
    type(/^Reporter/, "ana@example.com");
    type(/^Link/, "https://example.com/bug");
    type(/^Due/, "2026-12-28");
    type("Review call: date", "2026-12-29");
    type("Review call: time", "3:30 PM");
    type(/^Hours/, "1.5");
    fireEvent.click(within(screen.getByRole("group", { name: "Urgent (optional)" })).getByRole("button", { name: "No" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Team" })).getByRole("button", { name: "Mobile" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "launch" }));
    expect(screen.getByText("Monday, Dec 28, 2026.")).toBeTruthy();
    fireEvent.click(button("Send"));
    expect(api.answerInput).not.toHaveBeenCalled();
    await tick(5_000);
    sent({
      approved: true, actor: "Clara Moss",
      answer: {
        title: "Checkout is slow", reporter: "ana@example.com", link: "https://example.com/bug", due: "2026-12-28",
        call: expect.stringMatching(/^2026-12-29T15:30:00(Z|[+-]\d\d:\d\d)$/), hours: 1.5, points: 3, urgent: false, team: "t2", labels: ["launch"],
      },
    });
    expect(screen.getByRole("status").textContent).toContain("Sent. ops-agent has your answers and is working again.");
  });

  it("puts each problem beside its field, goes to the first and sends nothing", async () => {
    await open(formInput(everything, ["title", "team"]));
    type(/^Reporter/, "ana");
    fireEvent.click(button("Send"));
    await tick(50);
    const title = field(/^Issue title/);
    expect(title.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(title.getAttribute("aria-describedby")!)!.textContent).toBe("Fill this in.");
    expect(screen.getByText("Enter a full email address, like ana@example.com.")).toBeTruthy();
    expect(screen.getByText("Choose one.")).toBeTruthy();
    expect(document.activeElement).toBe(title);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();

    type(/^Issue title/, "Checkout is slow");
    expect(screen.queryByText("Fill this in.")).toBeNull();
    type(/^Reporter/, "");
    fireEvent.click(button("Send"));
    await tick(50);
    expect(document.activeElement).toBe(button("Web"));
    fireEvent.click(button("Web"));
    fireEvent.submit(title.closest("form")!);
    await tick(5_000);
    sent({ approved: true, answer: { title: "Checkout is slow", points: 3, team: "t1" }, actor: undefined });
  });

  it("clears an optional choice and leaves it out", async () => {
    await open(formInput({ urgent: { type: "boolean", title: "Urgent", default: true } }));
    fireEvent.click(button("Clear"));
    expect(document.activeElement).toBe(button("Yes"));
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    fireEvent.click(button("Send"));
    await tick(5_000);
    sent({ approved: true, answer: {}, actor: undefined });
  });

  it("brings back everything typed after Undo and after a send that didn't arrive", async () => {
    await open(formInput(everything, ["title", "team"]));
    type(/^Issue title/, "Checkout is slow");
    type("Review call: date", "2026-12-29");
    type("Review call: time", "3:30 PM");
    fireEvent.click(button("Web"));
    fireEvent.click(screen.getByRole("checkbox", { name: "bug" }));
    const kept = () => {
      expect(field(/^Issue title/).value).toBe("Checkout is slow");
      expect(field("Review call: time").value).toBe("3:30 PM");
      expect(button("Web").getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("checkbox", { name: "bug" }).getAttribute("aria-checked")).toBe("true");
      expect(field(/^Issue title/).closest("[inert]")).toBeNull();
    };
    button("Send").focus();
    fireEvent.click(button("Send"));
    expect(field(/^Issue title/).closest("[inert]")).not.toBeNull();
    expect(document.activeElement).toBe(undo());
    await tick(2_000);
    fireEvent.click(undo());
    kept();
    expect(document.activeElement).toBe(button("Send"));
    await tick(10_000);
    expect(api.answerInput).not.toHaveBeenCalled();

    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(api.answerInput).mockRejectedValueOnce(new ApiError(500, "Server unavailable"));
    fireEvent.click(button("Send"));
    await tick(5_000);
    expect(screen.getByRole("alert").textContent).toBe("Your answers didn't reach ops-agent. Try again");
    kept();
    fireEvent.click(button("Try again"));
    await tick(0);
    const calls = vi.mocked(api.answerInput).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toStrictEqual(calls[0]);
  });

  it("declines without an answer", async () => {
    await open(formInput(everything, ["title"], "Clara Moss"));
    fireEvent.click(button("Decline"));
    await tick(5_000);
    sent({ approved: false, actor: "Clara Moss" });
    expect(screen.getByRole("status").textContent).toContain("Declined. ops-agent carries on without it.");
  });

  it("accepts a form with nothing to fill in", async () => {
    await open(formInput({}));
    fireEvent.click(button("Accept"));
    await tick(5_000);
    sent({ approved: true, answer: {}, actor: undefined });
  });

  it("leaves a form it can't draw to the app, with what it asked and a way to stop", async () => {
    await open(formInput({ title: { type: "string" }, address: { type: "object", properties: {} } }));
    expect(screen.getByText("“Where should these go?”")).toBeTruthy();
    expect(screen.getByText("Your app answers this one through the API, so it can't be answered here.")).toBeTruthy();
    expect(button("Stop run")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Send|Decline)$/ })).toBeNull();
  });
});

/** The page's address, or any part of it that would let someone open it. */
function expectNoPage() {
  const page = document.documentElement.outerHTML + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
  for (const part of [url, "mcp.linear.app/connect", "/connect?", "s3cr3t-state", "state="]) expect(page).not.toContain(part);
  expect(screen.queryByRole("button", { name: /Open|finished|Decline/i })).toBeNull();
  expect(screen.queryByRole("link", { name: /sign-in page|again/i })).toBeNull();
}

describe("your own sign-in", () => {
  beforeEach(() => rememberSentRun(me, "agt_1", "run_1"));

  it("shows the site, opens the page only when you do, then tells the agent you've finished", async () => {
    await open(signIn());
    expect(screen.getByRole("heading", { name: "ops-agent is waiting for you to sign in" })).toBeTruthy();
    expect(screen.getByText("mcp.linear.app")).toBeTruthy();
    expect(screen.getByText(url)).toBeTruthy();
    expect(screen.getByText("“Connect Linear at (link hidden) to file issues.”")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "I've finished" })).toBeNull();
    const link = screen.getByRole<HTMLAnchorElement>("link", { name: /^Open sign-in page/ });
    expect([link.href, link.target, link.rel]).toEqual([url, "_blank", "noopener noreferrer"]);
    expect(window.open).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.flat().join()).not.toContain("linear.app");

    fireEvent.click(link);
    await tick(0);
    expect(document.activeElement).toBe(button("I've finished"));
    expect(screen.getByRole<HTMLAnchorElement>("link", { name: /^Open the page again/ }).rel).toBe("noopener noreferrer");
    fireEvent.click(button("I've finished"));
    await tick(1_000);
    fireEvent.click(undo());
    expect(document.activeElement).toBe(button("I've finished"));
    fireEvent.click(button("I've finished"));
    await tick(5_000);
    sent({ approved: true, actor: undefined });
    expect(screen.getByRole("status").textContent).toContain("ops-agent knows you've finished and is working again.");
    expect(screen.getByRole("status").textContent).not.toContain("linear.app");
  });

  it("declines", async () => {
    await open(signIn());
    fireEvent.click(button("Decline"));
    await tick(5_000);
    sent({ approved: false, actor: undefined });
  });

  it("is still yours, and still opened, after a reload, but not for another member of the team", async () => {
    const page = await open(signIn());
    fireEvent.click(screen.getByRole("link", { name: /^Open sign-in page/ }));
    await tick(0);
    page.unmount();
    expect(JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage })).not.toContain("linear.app");

    vi.resetModules();
    const { SessionPage: Reloaded } = await import("@/pages/sessions/session");
    const { SentRunScope: Scope } = await import("@/pages/sessions/session/sent-runs");
    const reopened = render(<Scope value={me}><Reloaded id="agt_1" /></Scope>);
    await tick(0);
    expect(button("I've finished")).toBeTruthy();
    reopened.unmount();

    render(<Scope value={sentRunScope({ tenantId: "tenant_1", accountId: "teammate" })}><Reloaded id="agt_1" /></Scope>);
    await tick(0);
    expect(screen.getByRole("heading", { name: "ops-agent is waiting for someone to sign in" })).toBeTruthy();
    expectNoPage();
  });

  it.each(["http://linear.app/x", "https://me:pw@linear.app/x", "javascript:alert(1)", "not a page"])("never opens %s", async unsafe => {
    await open(pending({ mode: "url", message: "Sign in", url: unsafe }));
    expect(screen.queryByRole("link", { name: /sign-in page/ })).toBeNull();
    expect(document.body.innerHTML).not.toContain(unsafe);
    expect(button("Decline")).toBeTruthy();
  });

  it("warns about a name in another alphabet", async () => {
    await open(pending({ mode: "url", message: "Sign in", url: "https://lіnear.app/x" }));
    expect(screen.getByText(/^xn--/, { selector: "p.font-semibold" })).toBeTruthy();
    expect(screen.getByText(/letters from another alphabet/)).toBeTruthy();
  });
});

describe("a sign-in that isn't yours", () => {
  it.each<[string, string | undefined, string, RegExp]>([
    ["a customer in Slack", "channel:slack:Clara Moss", "Clara Moss", /In Slack, they get it in a private message/],
    ["someone in Slack with only an id", "channel:slack:U123", "someone", /In Slack, they get it in a private message/],
    ["someone by email", "channel:email:clara@example.com", "clara@example.com", /Email can't show it to them either/],
    ["an app's own user", "Clara Moss", "Clara Moss", /Your app needs to show it to them/],
    ["a run nobody can place", undefined, "someone", /If that's you, open this session in the browser you sent it from/],
  ])("never shows the page for %s", async (_, actor, name, where) => {
    await open(signIn(actor));
    expect(screen.getByRole("heading", { name: `ops-agent is waiting for ${name} to sign in` })).toBeTruthy();
    expect(screen.getByText(where)).toBeTruthy();
    expect(button("Stop run")).toBeTruthy();
    expectNoPage();
  });

  it("says a schedule has no one to sign in", async () => {
    vi.mocked(api.listSessionSchedules).mockResolvedValue([
      { id: "sch_1", enabled: true, cron: "0 2 * * *", timeZone: "UTC", intervalSeconds: null, prompt: "Nightly", nextDueAt: now + day },
    ] as never);
    await open(signIn());
    expect(screen.getByRole("heading", { name: "ops-agent is waiting for someone to sign in" })).toBeTruthy();
    expect(screen.getByText(/If the schedule started this run, no one is here to sign in/)).toBeTruthy();
    expectNoPage();
  });

  it("stays strict when the run is in this browser's list but acts for another person", async () => {
    rememberSentRun(me, "agt_1", "run_1");
    await open(signIn("Clara Moss"));
    expectNoPage();
  });

  it("stays strict when there's no member to tie the run to", async () => {
    rememberSentRun(me, "agt_1", "run_1");
    await open(signIn(), "");
    expectNoPage();
  });
});
