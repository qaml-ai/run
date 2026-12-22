import { describe, expect, it } from "vitest";
import type { Message, PendingInput, SessionDetail, SessionRun, SessionSchedule } from "@/lib/client/types";
import { formatClock, formatDayLabel } from "@/lib/time-words";
import {
  argumentRows, argumentsJson, askOf, dayAndTime, deniedNote, expiryWords, liveSince, liveState, liveSteps, modelName,
  nextRunMeta, ordinal, personFullName, quoteBeforePause, scheduleWords, sessionPrompt, type Live,
} from "@/pages/sessions/session/live";
import { spendSoFar } from "@/pages/sessions/session/spend";

const now = Date.parse("2026-12-14T15:05:00Z");
const day = 86_400_000;
const approval: PendingInput = {
  id: "inp_1", runId: "run_1", kind: "approval", actor: "Clara Moss",
  prompt: { tool: "create_refund", args: { order_id: "51302", amount: "240.00" } },
  runStartedAt: now - 14 * 60_000, expiresAt: now + 14 * day,
};
const idle = { status: "idle", activeRunId: null, lastRun: null } as SessionDetail;
const running: SessionRun = {
  id: "run_2", sessionId: "agt_1", status: "running", startedAt: now - 6 * 60_000, inputs: [],
  idempotencyKey: null, text: "", output: null, batchedInto: null, toolSteps: [], filesChanged: [], error: null,
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 },
};
const queued: SessionRun = { ...running, status: "queued", queuedAt: now - 2 * 60_000 };

describe("liveState", () => {
  it("shows a waiting input ahead of a different run at work", () => {
    const session = { ...idle, status: "running" as const, activeRunId: running.id, lastRun: running };
    expect(liveState(session, [approval])).toEqual({ kind: "waiting", input: approval, more: 0, ask: "approval" });
  });

  it("drops a stale pause when the session already shows its run working again", () => {
    const resumed = { ...running, id: approval.runId };
    expect(liveState({ ...idle, lastRun: resumed }, [approval])).toEqual({
      kind: "running", runId: approval.runId, run: resumed,
    });
  });

  it("shows a queued run and times it from when it joined the queue", () => {
    const live = liveState({ ...idle, lastRun: queued }, []);
    expect(live).toEqual({ kind: "queued", run: queued });
    expect(liveSince(live)).toBe(queued.queuedAt);
  });

  it("uses the active run id even before the run record arrives", () => {
    expect(liveState({ ...idle, activeRunId: "run_2" }, [])).toEqual({ kind: "running", runId: "run_2" });
    expect(liveState(idle, [])).toEqual({ kind: "idle" });
  });

  it("counts working time from this run's latest resume", () => {
    const live = liveState({ ...idle, lastRun: running }, []);
    expect(liveSince(live, [
      { seq: 1, runId: running.id, type: "run_started", at: running.startedAt, data: {} },
      { seq: 2, runId: running.id, type: "input_resolved", at: now - 30_000, data: {} },
      { seq: 3, runId: "other", type: "run_resumed", at: now, data: {} },
    ])).toBe(now - 30_000);
  });
});

describe("liveSince", () => {
  const event = (seq: number, type: string, runId = running.id) => ({ seq, type, runId, at: running.startedAt + seq * 1_000, data: {} });
  const start = event(1, "run_started");
  const history = [start, event(2, "input_required"), event(3, "run_resumed"), event(4, "input_required")];
  const live: Live = {
    kind: "running", runId: running.id, run: {
      ...running, inputs: [{ ...approval, runId: running.id, stepId: "refund", status: "answered" }],
    },
  };

  it("waits for evidence of the latest resume even if another run resumed", () => {
    expect(liveSince(live)).toBeUndefined();
    expect(liveSince(live, [start])).toBeUndefined();
    expect(liveSince(live, [...history, event(5, "input_resolved", "other")])).toBeUndefined();
  });

  it("uses the latest resolution or resume after this run's last pause", () => {
    const resolved = event(5, "input_resolved");
    const resumed = event(6, "run_resumed");
    expect(liveSince(live, [...history, resolved])).toBe(resolved.at);
    expect(liveSince(live, [...history, resolved, resumed, event(7, "run_resumed", "other")])).toBe(resumed.at);
  });

  it("starts an uninterrupted run at its start event or record", () => {
    const fresh: Live = { kind: "running", runId: running.id, run: running };
    expect(liveSince(fresh)).toBe(running.startedAt);
    expect(liveSince(fresh, [start])).toBe(start.at);
  });
});

it("gives a local time for today and tomorrow, then just the expiry day", () => {
  const today = new Date(now).setHours(23, 55);
  const tomorrow = new Date(now).setHours(24, 5);
  expect(expiryWords(today, now)).toBe(`today at ${formatClock(today)}`);
  expect(expiryWords(tomorrow, now)).toBe(`tomorrow at ${formatClock(tomorrow)}`);
  expect(expiryWords(approval.expiresAt, now)).toBe(formatDayLabel(approval.expiresAt, now));
});

it("gives queue positions their ordinal suffix, including the teens", () => {
  expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal)).toEqual([
    "1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "101st", "111th",
  ]);
});

it("names a person by actor or session key, stripping channel prefixes and hiding opaque ids", () => {
  expect(personFullName(" Clara Moss ", "Ben Walsh")).toBe("Clara Moss");
  expect(personFullName(undefined, "Ben Walsh")).toBe("Ben Walsh");
  expect(personFullName("ana@ruizstudio.com", "channel:chat:Ana Ruiz")).toBe("Ana Ruiz");
  expect(personFullName("usr_8812", "Ben Walsh")).toBe("Ben Walsh");
  expect(personFullName("channel:email:ben@example.com")).toBe("ben@example.com");
  expect(personFullName("usr_8812", "usr_8812")).toBeUndefined();
});

it("describes the first enabled schedule, whether cron or interval", () => {
  const daily: SessionSchedule = {
    id: "sch", cron: "0 2 * * *", intervalSeconds: null, timeZone: "UTC",
    enabled: true, nextDueAt: now + day, prompt: "Review returns",
  };
  const disabled = { ...daily, enabled: false };
  const interval = { ...daily, id: "sch_2", cron: null, intervalSeconds: 900 };
  expect(scheduleWords([daily, interval])).toBe("Every day at 2:00 AM UTC");
  expect(scheduleWords([disabled, interval])).toBe("Every 15 minutes");
  expect(scheduleWords([disabled])).toBeUndefined();
});

describe("a job's next run", () => {
  const localNow = +new Date(2026, 11, 14, 1);
  const disabled: SessionSchedule = {
    id: "off", cron: "0 2 * * *", intervalSeconds: null, enabled: false, nextDueAt: localNow, prompt: "Review",
  };
  it.each([
    [14, "today at 2:00 AM"], [15, "tomorrow at 2:00 AM"], [18, "Dec 18 at 2:00 AM"],
  ] as const)("says next run on Dec %i in local time", (date, words) => {
    const nextDueAt = +new Date(2026, 11, date, 2);
    const schedule = { ...disabled, id: "daily", enabled: true, nextDueAt };
    expect(dayAndTime(nextDueAt, localNow)).toBe(words);
    expect(nextRunMeta([disabled, schedule], localNow)).toBe(`next run ${words}`);
  });

  it("omits next run without an enabled schedule", () => {
    expect(nextRunMeta([], localNow)).toBeUndefined();
    expect(nextRunMeta([disabled], localNow)).toBeUndefined();
  });
});

it("shows the model without its provider and leaves out camelRun aliases", () => {
  expect(modelName("azure/gpt-6-luna")).toBe("gpt-6-luna");
  expect(modelName("camelrun/default")).toBeUndefined();
});

it("spaces simple arguments, indents nested JSON and omits empty or missing arguments", () => {
  expect(argumentsJson(approval)).toBe('{ "order_id": "51302", "amount": "240.00" }');
  const nested = { order: { id: "51302" } };
  expect(argumentsJson({ ...approval, prompt: { args: nested } })).toBe(JSON.stringify(nested, null, 2));
  expect(argumentsJson({ ...approval, prompt: { args: {} } })).toBeUndefined();
  expect(argumentsJson({ ...approval, prompt: {} })).toBeUndefined();
});

describe("argumentRows", () => {
  const rows = (args: unknown) => argumentRows({ ...approval, prompt: { args } });
  const flat = { order: "005", message: "", count: 2, fee: 0.5, notify: false, credit: true, note: null, currency: "USD" };
  it("preserves argument order and string values and formats the other plain values as JSON", () => {
    expect(rows(flat)).toEqual([
      ["order", "005"], ["message", '""'], ["count", "2"], ["fee", "0.5"],
      ["notify", "false"], ["credit", "true"], ["note", "null"], ["currency", "USD"],
    ]);
    expect(rows({ text: "x".repeat(240) })).toEqual([["text", "x".repeat(240)]]);
  });

  it("leaves larger and non-plain arguments to the JSON view", () => {
    for (const args of [
      undefined, {}, [1], { ...flat, ninth: 9 }, { order: { id: "005" } }, { ids: [1] },
      { text: "a\nb" }, { text: "a\rb" }, { text: "x".repeat(241) },
    ]) expect(rows(args)).toBeUndefined();
  });
});

it("distinguishes denials with and without a note from unrelated tool errors", () => {
  expect(deniedNote("Tool 'create_refund' was denied by human: Already refunded.")).toEqual({ note: "Already refunded." });
  expect(deniedNote("  MCP tool 'refund' was denied by human:  Duplicate.\nCheck again.  ")).toEqual({ note: "Duplicate.\nCheck again." });
  expect(deniedNote("Tool 'create_refund' was denied by human")).toStrictEqual({});
  expect(deniedNote("Tool 'create_refund' was denied by policy")).toBeUndefined();
  expect(deniedNote(undefined)).toBeUndefined();
});

describe("spendSoFar", () => {
  const record = (id: string, costUsd: number) => ({ id, usage: { costUsd, inputTokens: 1, outputTokens: 1, vmMs: 0 } });
  const index = new Map([["indexed", { costUsd: 0.25 }]]);
  it("adds missing records to the index total, counting the live run once at its highest cost", () => {
    const records = [record("ended", 0.10), record("live", 0.20)];
    expect(spendSoFar(1, index, [...records, record("live", 0.35)])).toBeCloseTo(1.45);
    expect(spendSoFar(1, index, [...records, record("live", 0.15)])).toBeCloseTo(1.30);
  });

  it("adds only the increase for a run that is in both reads", () => {
    expect(spendSoFar(1, index, [record("indexed", 0.10)])).toBe(1);
    expect(spendSoFar(1, index, [record("indexed", 0.40)])).toBeCloseTo(1.15);
  });

  it("keeps the indexed total when an overlapping run has no usable cost", () => {
    const incomplete = new Map([["done", { costUsd: NaN }]]);
    expect(spendSoFar(10, incomplete, [record("live", 1), record("done", 10)])).toBe(10);
  });
});

const message = (seq: number, role: Message["role"], fields: Partial<Message>): Message =>
  ({ seq, role, at: now + seq, runId: "run_1", ...fields });
const ask = message(1, "user", { text: "Can I get my $240 back?" });

it("quotes the person's last words, falling back to another run only for a person", () => {
  const reply = message(2, "assistant", { text: "I'll check the policy." });
  const other = message(4, "user", { text: "A different order", runId: "run_2" });
  const messages = [ask, reply, message(3, "user", { text: " " }), other];
  expect(quoteBeforePause(messages, "run_1", false)).toEqual(ask);
  expect(quoteBeforePause(messages, "run_1", true)).toEqual(reply);
  expect(quoteBeforePause(messages, "run_3", false)).toEqual(other);
  expect(quoteBeforePause(messages, "run_3", true)).toBeUndefined();
});

it("quotes the job's last words ahead of a later schedule message unless the agent said nothing", () => {
  const first = message(2, "assistant", { text: "Checking." });
  const last = message(3, "assistant", { text: "I found two orders." });
  const schedule = message(4, "user", { text: "Review returns" });
  const tail = [schedule, message(5, "assistant", { text: " " }), message(6, "assistant", { runId: "other", text: "Done" })];
  expect(quoteBeforePause([ask, first, last, ...tail], "run_1", true)).toEqual(last);
  expect(quoteBeforePause([ask, ...tail], "run_1", true)).toEqual(schedule);
  expect(quoteBeforePause([ask, first, last, ...tail], "run_1", false)).toEqual(schedule);
});

describe("liveSteps", () => {
  const who = { person: "Clara Moss", model: "gpt-6-luna", job: false };
  const messages = [
    message(0, "user", { runId: "other", text: "Earlier order" }),
    ask,
    message(2, "assistant", { toolCalls: [{ id: "a", name: "lookup_order" }, { id: "b", name: "check_policy" }] }),
    message(3, "tool", { toolResult: { callId: "b", ok: false, text: "Timed out\nDetails" } }),
    message(4, "tool", { toolResult: { callId: "a", ok: true } }),
  ];

  it("pairs results by call id, shows failures and returns to the model when tools finish", () => {
    const live = liveSteps(messages, "run_1", who);
    expect(live.steps).toMatchObject([
      { kind: "Person", name: "Clara Moss", text: "Can I get my $240 back?", quoted: true },
      { kind: "Tool", name: "lookup_order", text: "ok" },
      { kind: "Tool", name: "check_policy", text: "Timed out", failed: true },
    ]);
    expect(live.now).toMatchObject({ kind: "Model", name: "gpt-6-luna", text: "Working now" });
  });

  it("puts a tool awaiting its result in Working now, outside the finished steps", () => {
    const call = message(5, "assistant", { toolCalls: [{ id: "c", name: "create_refund" }] });
    const live = liveSteps([...messages, call], "run_1", who);
    expect(live.steps).toHaveLength(3);
    expect(live.now).toMatchObject({ kind: "Tool", name: "create_refund", text: "Working now" });
  });

  it("keeps an unfinished tool working when a later call in the same turn finishes first", () => {
    const parallel = [
      ask,
      message(2, "assistant", { toolCalls: [{ id: "a", name: "lookup_order" }, { id: "b", name: "check_policy" }] }),
      message(3, "tool", { toolResult: { callId: "b", ok: true } }),
    ];
    const live = liveSteps(parallel, "run_1", who);
    expect(live.steps.map(step => step.name)).toEqual(["Clara Moss", "check_policy"]);
    expect(live.now).toMatchObject({ kind: "Tool", name: "lookup_order", text: "Working now" });
  });
});

describe("Copy as prompt", () => {
  const session = { agent: "returns-agent", name: "Clara Moss", id: "agt_1" };
  const lead = "Use the camelRun MCP server to look at my returns-agent session “Clara Moss” (agt_1).";
  const waiting = (input: PendingInput): Live => ({ kind: "waiting", input, more: 0, ask: askOf(input) });

  it("asks about recent runs for an idle session", () => {
    expect(sessionPrompt({ ...session, live: { kind: "idle" } })).toBe(
      `${lead} Show me its recent runs, anything that failed, and why.`,
    );
  });

  it("leaves out the agent name when there is none", () => {
    expect(sessionPrompt({ ...session, agent: null, live: { kind: "idle" } })).toBe(
      "Use the camelRun MCP server to look at my session “Clara Moss” (agt_1). Show me its recent runs, anything that failed, and why.",
    );
  });

  it("asks whether the proposed tool fits policy", () => {
    expect(sessionPrompt({ ...session, live: waiting(approval) })).toBe(
      `${lead} Its run is paused, waiting for an approval to run create_refund. Show me the conversation so far and whether this fits our policy.`,
    );
  });

  it("quotes the question when asking for help answering", () => {
    const input: PendingInput = { ...approval, kind: "question", prompt: { question: "Which order?" } };
    expect(sessionPrompt({ ...session, live: waiting(input) })).toBe(
      `${lead} Its run is paused on a question: “Which order?” Show me the conversation so far and what the right answer is.`,
    );
  });

  it("asks for help with a form, and names no page for a sign-in", () => {
    const url = "https://linear.app/connect?state=s3cr3t";
    const ask = (question: string, elicitation: unknown): PendingInput => ({ ...approval, kind: "question", prompt: { question, elicitation } });
    expect(sessionPrompt({ ...session, live: waiting(ask("Where to?", { mode: "form", requestedSchema: {} })) })).toBe(
      `${lead} Its run is paused on a form: “Where to?” Show me the conversation so far and what I should fill in.`,
    );
    expect(sessionPrompt({ ...session, live: waiting(ask(`Connect at ${url}`, { mode: "url", url })) })).toBe(
      `${lead} Its run is paused until someone signs in: “Connect at (link hidden)” Show me the conversation so far and who it's waiting for.`,
    );
  });

  it("includes how long a run has been working", () => {
    expect(sessionPrompt({ ...session, live: { kind: "running", runId: running.id }, elapsed: "6 min" })).toBe(
      `${lead} Its run has been working for 6 min. Show me every step so far.`,
    );
  });

  it("asks about slot limits for a queued run", () => {
    expect(sessionPrompt({ ...session, live: { kind: "queued", run: queued }, elapsed: "2 min" })).toBe(
      `${lead} Its run has been queued for 2 min because every slot is in use. How often does this happen, and should I raise my limit?`,
    );
  });
});
