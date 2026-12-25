import { afterEach, describe, expect, it, vi } from "vitest";
import { accountKey, sessionChanged, watchAccount } from "@/lib/account-session";
import type { Me } from "@/lib/api";
import {
  claimSentence, cleanSite, guideKeyFor, jobLine, keyFor, parseSuggestions, readGetStarted,
  splitOpening, stepFrom, writeGetStarted,
} from "@/lib/get-started";
import { setSetupAccount } from "@/lib/onboarding";
import { recordHelper } from "@/lib/setup-jobs";
import { setupRuns } from "@/lib/setup-runs";
import { pageTitle, pagesRead, stepWords, writtenFiles, type WorkStep } from "@/lib/work-steps";

describe("Get started inputs", () => {
  it("normalizes web addresses without tracking, fragments or trailing slashes", () => {
    expect(cleanSite(" HTTP://www.Example.COM/A/B///?campaign=1#part ")).toBe("http://www.Example.COM/A/B");
    expect(cleanSite("https://www.example.org:8443/docs/?key=private#fragment")).toBe("www.example.org:8443/docs");
    expect(cleanSite("www.example.org:443/")).toBe("www.example.org:443");
    expect(cleanSite("http://www.example.org:80/")).toBe("http://www.example.org:80");
    expect(cleanSite("github.com/org/project")).toBe("github.com/org/project");
    for (const invalid of ["", "two words.example", "localhost", "ftp://example.org", "https://u:p@example.org"]) {
      expect(cleanSite(invalid)).toBeUndefined();
    }
  });

  it("keeps keys readable and bounded, including missing and non-Latin labels", () => {
    expect(keyFor(" **Café -- Reports!")).toBe("cafe-reports");
    expect(keyFor("初")).toBe("my-first-agent");
    expect(keyFor("z".repeat(39) + " x")).toBe("z".repeat(39));
    expect(guideKeyFor("news.company.org/about")).toBe("company-guide");
    expect(stepFrom("?step=claude-code")).toBe("claude-code");
    expect(stepFrom("?step=constructor")).toBeUndefined();
  });

  it("accepts exactly three complete structured suggestions and strips extra fields", () => {
    const suggestions = ["One", "Two", "Three"].map(name => ({
      name, line: "Title", firstRun: "A file", instructions: "Write reports", firstTask: "Report",
    }));
    expect(parseSuggestions("", { suggestions: suggestions.map(d => ({ ...d, extra: true })) })).toEqual(suggestions);
    expect(parseSuggestions(JSON.stringify({ suggestions }))).toEqual(suggestions);
    expect(parseSuggestions("", { suggestions: suggestions.slice(0, 2) })).toEqual([]);
    expect(parseSuggestions("", { suggestions: [null, ...suggestions.slice(1)] })).toEqual([]);
    expect(parseSuggestions("", { suggestions: suggestions.map(d => ({ ...d, firstRun: " " })) })).toEqual([]);
  });

  it("falls back to labelled multiline drafts and drops incomplete ones", () => {
    const raw = ["**NAME:** 1. Watch", "INSTRUCTIONS: (to the agent) You watch prices.", "Give sources.",
      "FIRST TASK: __Compare__ plans", "NAME: Empty", "LINE: Cannot run"].join("\r\n");
    expect(parseSuggestions(raw, { suggestions: [] })).toEqual([{
      name: "Watch", line: "Watches prices.", instructions: "You watch prices.\nGive sources.", firstTask: "Compare plans",
    }]);
    expect(jobLine("You're a researcher. Find prices.")).toBe("A researcher.");
    expect(jobLine("You study birds.")).toBe("Studies birds.");
  });

  it("keeps the demo opening and at most three visitor questions", () => {
    expect(splitOpening("Summary\n\n## Questions\n- **Plans?**\n2. Help?\n• More?\n- Other?")).toEqual({
      body: "Summary", questions: ["Plans?", "Help?", "More?"],
    });
    expect(splitOpening("Summary")).toEqual({ body: "Summary", questions: [] });
  });

  it("splits only at a Markdown or fully bold questions heading, never in the answer", () => {
    const body = "Visitor questions are answered here.\n**Questions** about pricing remain.\nQuestions\n- A finding";
    expect(splitOpening(body)).toEqual({ body, questions: [] });
    for (const heading of ["## Visitor questions", "**Visitor questions**", "__Questions:__"]) {
      expect(splitOpening(`${body}\n\n${heading}\n- How much?`)).toEqual({ body, questions: ["How much?"] });
    }
  });
});

describe("Get started storage", () => {
  afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

  it("isolates tenant, team and person and drops in-memory state when the cookie changes", () => {
    const me: Me = { tenantId: "tenant", tenant: "tenant", name: "Person", accountId: "person", balanceUsd: 0,
      tier: "trial", busyAgents: { active: 0, limit: 1 }, team: { id: "team", name: "Team", role: "member" } };
    const select = (identity: Me) => setSetupAccount(identity.tenantId, accountKey(identity));
    const invalidate = vi.fn();
    const stop = watchAccount(me, async () => me, invalidate);
    try {
      select(me);
      writeGetStarted(() => ({ step: "demo" }));
      recordHelper("agt_guide", true);
      for (const other of [{ ...me, tenantId: "else" }, { ...me, team: undefined }, { ...me, accountId: "other" }]) {
        select(other);
        expect(readGetStarted()).toEqual({});
        expect(setupRuns().helpers).toEqual([]);
      }
      select(me);
      expect(readGetStarted().step).toBe("demo");
      expect(setupRuns().helpers).toEqual(["agt_guide"]);
      localStorage.clear();
      sessionChanged();
      expect(invalidate).toHaveBeenCalledOnce();
      expect(readGetStarted()).toEqual({});
      expect(setupRuns().helpers).toEqual([]);
    } finally {
      stop();
    }
  });

  it("rejects unsafe restored targets and never persists pasted credentials", () => {
    const invalid = [
      { step: "bogus" }, { code: { session: "../other", run: "run" } },
      { handoff: { tool: "claude", known: [null], open: 1 } },
      { starter: { agentId: "agt_writer", runId: "run", sentence: { runId: "r", text: "a", started: "true" } } },
      { attempts: { site: { input: "example.org", requestId: "id", slug: "bad/path" } } },
    ];
    invalid.forEach((value, i) => {
      const scope = "bad" + i;
      setSetupAccount(scope);
      localStorage.setItem("camelrun:get-started:" + scope, JSON.stringify(value));
      expect(readGetStarted()).toEqual({});
    });
    setSetupAccount("credentials");
    writeGetStarted(() => ({ step: "first" }));
    for (const prefix of ["cr_live_", "agt_tok_"]) {
      writeGetStarted(() => ({ step: "website", starter: { agentId: "a", runId: "r", sentence: { runId: "r", text: prefix } } }));
      expect(localStorage.getItem("camelrun:get-started:credentials")).toBe(JSON.stringify({ step: "first" }));
    }
  });

  it("merges an unrelated write with another tab's claim even if no storage event arrived", () => {
    setSetupAccount("stale");
    const starter = { agentId: "writer", runId: "r", sentence: { runId: "r", text: "Report" } };
    writeGetStarted(() => ({ step: "website", starter }));
    expect(readGetStarted().starter?.sentence?.started).toBeUndefined();
    const claimed = { ...starter, sentence: { ...starter.sentence, started: true, claim: "other" } };
    localStorage.setItem("camelrun:get-started:stale", JSON.stringify({ step: "website", starter: claimed }));
    writeGetStarted(state => ({ ...state, step: "demo" }));
    expect(readGetStarted()).toMatchObject({ step: "demo", starter: claimed });
  });

  it("never authorizes an automatic purchase on a claim that could not be persisted", async () => {
    setSetupAccount("quota");
    writeGetStarted(() => ({ starter: { agentId: "writer", runId: "r", sentence: { runId: "r", text: "Report" } } }));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Quota exceeded"); });
    expect(await claimSentence("r")).toBeUndefined();
    expect(readGetStarted().starter?.sentence?.started).toBe(true);
  });

  it("preserves old retry IDs while removing signed URLs from their saved forms on the next write", () => {
    setSetupAccount("previous");
    const attempt = { requestId: "retry", input: "read", form: { value: "https://example.org/?signed=value#private" } };
    localStorage.setItem("camelrun:get-started:previous", JSON.stringify({ attempts: { demo: attempt } }));
    writeGetStarted(current => ({ ...current, step: "demo" }));
    expect(readGetStarted().attempts?.demo).toEqual([{ ...attempt, form: { value: "example.org" } }]);
    expect(JSON.stringify(localStorage)).not.toMatch(/signed=value|private/);
  });
});

describe("work steps", () => {
  const fetchStep: WorkStep = { id: "1", tool: "web_fetch", status: "done", args: { url: "https://www.example.org/" } };
  it("reads page titles from web tool results and headings", () => {
    expect(pageTitle('{"pages":[{"title":"Pricing — Example"}]}')).toBe("Pricing");
    expect(pageTitle('{"title":"News | Example"}')).toBe("News");
    expect(pageTitle(JSON.stringify({ body: "# How-to - Example" }))).toBe("How-to");
    expect(pageTitle("text\n# About")).toBe("About");
    expect(pageTitle("bad data")).toBeUndefined();
  });
  it("distinguishes own pages, external links, searches, failures and unfinished work", () => {
    expect(stepWords(fetchStep, "example.org")).toEqual({ text: "Read your home page", target: "example.org" });
    expect(stepWords({ ...fetchStep, args: { url: "https://www.example.org:8443/" } }, "www.example.org:8443/docs").text)
      .toBe("Read your home page");
    expect(stepWords({ ...fetchStep, args: { url: "https://example.org/help/" }, result: "# Help" }, "example.org")).toEqual({
      text: "Read “Help”", target: "/help",
    });
    expect(stepWords({ ...fetchStep, status: "running" }, "other.org")).toEqual({ text: "Opening a page…", target: "example.org" });
    expect(stepWords({ ...fetchStep, status: "error" })).toEqual({ text: "web_fetch" });
    const search = { ...fetchStep, tool: "web_search", args: { query: "plans" } };
    expect(stepWords(search)).toEqual({ text: "Searched the web", target: "“plans”" });
    expect(pagesRead([fetchStep, { ...fetchStep, status: "running" }, { ...fetchStep, status: "error" }, search])).toBe(1);
  });
  it("keeps file order and the latest successful or pending content", () => {
    const write = (path: string, content: string, status: WorkStep["status"] = "done"): WorkStep =>
      ({ id: content, tool: "write", args: { path, content }, status });
    expect(writtenFiles([write("a", "old"), write("b", "new", "running"), write("a", "edit"), write("a", "bad", "error"),
      write("", "empty"), fetchStep])).toEqual([
      { path: "a", text: "edit", status: "done" }, { path: "b", text: "new", status: "running" },
    ]);
  });
});

it("pairs only the target run's messages and tool calls, with the recorded status and cost", async () => {
  const { present } = await import("@/pages/start/live");
  const result = present({
    id: "target", sessionId: "agent", idempotencyKey: null, batchedInto: null, startedAt: 1, endedAt: 5,
    text: "", output: null, inputs: [], toolSteps: [], filesChanged: [], status: "failed",
    error: { code: "model_error", message: "Stopped" }, usage: { costUsd: 0.01, inputTokens: 2, outputTokens: 3, vmMs: 50 },
  }, [
    { seq: 1, at: 1, runId: "target", role: "user", text: "First" },
    { seq: 2, at: 2, runId: "target", role: "assistant", toolCalls: [{ id: "one", name: "web_fetch" }] },
    { seq: 3, at: 3, runId: "target", role: "tool", toolResult: { callId: "one", ok: true, text: "# Help" } },
    { seq: 4, at: 4, runId: "target", role: "assistant", text: "Partial" },
    { seq: 5, at: 5, runId: "other", role: "user", text: "Later" },
    { seq: 6, at: 6, runId: "other", role: "assistant", text: "Wrong reply" },
  ], [
    { seq: 1, at: 2, runId: "target", type: "tool_call_start", data: { callId: "one", name: "web_fetch", args: { url: "https://example.org" } } },
    { seq: 2, at: 3, runId: "target", type: "tool_call_start", data: { callId: "two", name: "write" } },
    { seq: 3, at: 4, runId: "other", type: "tool_call_end", data: { callId: "two", ok: true } },
  ]);
  expect(result).toMatchObject({ status: "failed", prompt: "First", text: "Partial", costUsd: 0.01, steps: [
    { id: "one", status: "done", result: "# Help", args: { url: "https://example.org" } },
    { id: "two", status: "error" },
  ] });
});
