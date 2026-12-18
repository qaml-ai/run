import { expect, it } from "vitest";
import type { Message, Run, Session, SessionRun, SessionSchedule } from "@/lib/client/types";
import {
  countShows, filterSessions, groupConversation, isJobSession, lastActivity, lastRunFailed,
  matchesShow, parseShow, personName, searchSessions, sessionStatus, SHOWS, sortSessions,
} from "@/pages/sessions/model";

const base: Session = {
  id: "s1", key: "Ben Walsh", agent: "support", model: "example", repoId: null, branch: "main", createdAt: 1, updatedAt: 90,
};
const running: Session = { ...base, id: "s2", isRunning: true, lastRun: { id: "a", status: "running", at: 5 } };
const waiting: Session = {
  ...base, id: "s3", isRunning: true, waitingForAnswer: true, lastRun: { id: "b", status: "input_required", at: 4 },
};
const failed: Session = { ...base, id: "s4", agent: null, lastRun: { id: "c", status: "failed", at: 3 } };
const list = [base, running, waiting, failed];

it("prefers session state, then waiting over running, with failure independent of state", () => {
  expect(list.map(sessionStatus)).toEqual(["idle", "running", "waiting", "idle"]);
  expect(sessionStatus({ ...waiting, state: "idle" })).toBe("idle");
  expect(sessionStatus({ ...waiting, state: "active" })).toBe("running");
  expect(sessionStatus({ ...running, state: "waiting" })).toBe("waiting");
  expect(matchesShow({ ...running, state: "queued" }, "queued")).toBe(true);
  expect(list.map(lastRunFailed)).toEqual([false, false, false, true]);
  expect(matchesShow({ ...failed, state: "active" }, "failed")).toBe(true);
  expect(matchesShow(failed, "idle")).toBe(true);
  expect(countShows(list)).toEqual({ all: 4, running: 1, waiting: 1, failed: 1, "handed-off": 0, idle: 2, queued: 0 });
  expect(countShows([])).toEqual({ all: 0, running: 0, waiting: 0, failed: 0, "handed-off": 0, idle: 0, queued: 0 });
});

it("accepts each filter, the old waiting link and unknown values", () => {
  expect(SHOWS).toEqual(["all", "running", "waiting", "failed", "handed-off", "idle", "queued"]);
  expect(SHOWS.map(parseShow)).toEqual(SHOWS);
  expect(["needs-you", "active", null, undefined, "ALL"].map(parseShow)).toEqual(["waiting", "all", "all", "all", "all"]);
});

it("puts the longest waits and longest running sessions first on All, then the most recent activity", () => {
  expect(list.map(lastActivity)).toEqual([
    { at: 1, kind: "created" }, { at: 5, kind: "working" }, { at: 4, kind: "paused" }, { at: 3, kind: "ran" },
  ]);
  const longerWait = { ...waiting, id: "s5", lastRun: { ...waiting.lastRun!, at: 2 } };
  const longerRun = { ...running, id: "s6", lastRun: { ...running.lastRun!, at: 1 } };
  const recent = { ...failed, id: "s7", lastRun: { ...failed.lastRun!, at: 6 } };
  const sessions = [...list, longerWait, longerRun, recent];
  expect(sortSessions(sessions, "all")).toEqual([longerWait, waiting, longerRun, running, recent, failed, base]);
  expect(filterSessions(sessions, { show: "waiting" })).toEqual([longerWait, waiting]);
  expect(filterSessions(sessions, { show: "running" })).toEqual([longerRun, running]);
  expect(filterSessions(sessions, { show: "failed" })).toEqual([recent, failed]);
  expect(filterSessions(sessions, { show: "idle" })).toEqual([recent, failed, base]);
  expect(sessions).toEqual([base, running, waiting, failed, longerWait, longerRun, recent]);
});

it("searches trimmed key and id substrings and intersects all filters", () => {
  expect(searchSessions(list, "  ")).toBe(list);
  expect(searchSessions(list, "  S2 ")).toEqual([running]);
  expect(searchSessions(list, "N wAL")).toEqual(list);
  expect(filterSessions(list, { show: "all", agent: "support", search: "Ben", ids: new Set(["s4", "s2", "s1"]) }))
    .toEqual([running, base]);
  expect(filterSessions(list, { show: "failed", ids: new Set() })).toEqual([]);
});

it("prefers names to emails, then the actor to the key, after stripping each channel", () => {
  expect(personName(" Éva Maria O’Brien ", base.key)).toBe("Éva");
  expect(personName("ana@ruizstudio.com", "Ana Ruiz")).toBe("Ana");
  expect(personName("channel:email:Ben@example.org", "channel:slack:Ana Ruiz")).toBe("Ana");
  expect(personName("channel:email:Ben@example.org", "ana@ruizstudio.com")).toBe("Ben@example.org");
  expect(personName("usr_8812", "channel:email:ben@example.org")).toBe("ben@example.org");
  expect(personName(undefined, "channel:slack:Ben Walsh")).toBe("Ben");
  expect(personName("", "ben@example.org")).toBe("ben@example.org");
  for (const value of ["usr_8812", "Ben", "Ben walsh", "Ben W2", "A B C D", "channel:chat:u_12", "a@"]) {
    expect(personName(value, "Ben Walsh")).toBe("Ben");
    expect(personName(value)).toBeUndefined();
  }
  expect(personName()).toBeUndefined();
});

const start = new Date(2026, 0, 2, 23, 58).getTime();
const later = new Date(2026, 0, 3, 0, 1).getTime();
const msg = (seq: number, runId: string | null, role: Message["role"], fields: Partial<Message> = {}): Message =>
  ({ seq, runId, role, at: start + seq, ...fields });
const run = { id: "r", startedAt: start, personId: "" } as Run;
const input = { id: "p", runId: "r", stepId: "call", kind: "approval", prompt: { tool: "write" }, expiresAt: later } as const;

it("pairs out-of-order results per run, keeps the first ask, last reply and unresolved tools", () => {
  const error = "x".repeat(121);
  const messages: Message[] = [
    msg(1, "r", "user", { text: "First" }),
    msg(2, "r", "assistant", { text: "Working", toolCalls: [
      { id: "a", name: "read" }, { id: "b", name: "ask_human", args: { question: "Which?" } },
      { id: "c", name: "write" }, { id: "d", name: "list" }, { id: "e", name: "ask_human", args: { question: "Next?" } },
    ] }),
    msg(3, null, "tool", { toolResult: { callId: "b", ok: true, text: "Here" } }),
    msg(4, "r", "tool", { toolResult: { callId: "a", ok: false, text: error + "\nsecret" } }),
    msg(5, "r", "tool", { toolResult: { callId: "c", ok: true, text: "Done" } }),
    msg(6, "r", "user", { text: "Second" }),
    msg(7, null, "assistant", { text: "Finished" }),
    msg(8, "s", "assistant", { toolCalls: [{ id: "a", name: "retry" }] }),
    msg(9, "s", "tool", { toolResult: { callId: "a", ok: false, text: "Invalid\r\nDetails" } }),
  ];
  expect(groupConversation(messages, new Map([["r", run]]))).toStrictEqual({
    liveOmitted: false, blocks: [
      { kind: "day", day: "2026-01-02" },
      { kind: "run", runId: "r", startedAt: start + 1, run, ask: { text: "First", at: start + 1 },
        reply: { text: "Finished", at: start + 7 }, steps: [
          { kind: "tool", id: "a", tool: "read", ok: false, error: error.slice(0, 120) },
          { kind: "asked", text: "Which?", answer: "Here", answeredAt: start + 3 },
          { kind: "tool", id: "c", tool: "write", ok: true },
          { kind: "tool", id: "d", tool: "list", ok: null },
          { kind: "asked", text: "Next?" },
        ] },
      { kind: "run", runId: "s", startedAt: start + 8,
        steps: [{ kind: "tool", id: "a", tool: "retry", ok: false, error: "Invalid" }] },
    ],
  });
});

it("groups only consecutive runs, attaches nulls before omitting live work, and avoids empty day markers", () => {
  const messages = [
    msg(1, null, "system"), msg(2, null, "user", { text: "Before" }),
    msg(3, "r", "user"), msg(4, "s", "assistant", { at: later }), msg(5, null, "assistant", { text: "Live", at: later + 1 }),
    msg(6, "r", "user", { at: later + 2 }),
  ];
  expect(groupConversation(messages, new Map(), "s")).toStrictEqual({
    liveOmitted: true, blocks: [
      { kind: "day", day: "2026-01-02" },
      { kind: "run", runId: null, startedAt: start + 2, ask: { text: "Before", at: start + 2 }, steps: [] },
      { kind: "run", runId: "r", startedAt: start + 3, steps: [] },
      { kind: "day", day: "2026-01-03" },
      { kind: "run", runId: "r", startedAt: later + 2, steps: [] },
    ],
  });
  expect(groupConversation(messages.slice(3, 5), new Map(), "s")).toEqual({ blocks: [], liveOmitted: true });
  expect(groupConversation([], new Map(), "s")).toEqual({ blocks: [], liveOmitted: false });
});

it("keeps unmatched answered or denied approvals on the last part of a resumed run", () => {
  const inputs: SessionRun["inputs"] = [
    { ...input, status: "denied" }, { ...input, stepId: "another", status: "answered", prompt: {} },
    { ...input, stepId: "pending", status: "pending" }, { ...input, stepId: "q", kind: "question", status: "answered" },
  ];
  const messages = [
    msg(1, "r", "user"), msg(2, "s", "user"),
    msg(3, "r", "assistant", { toolCalls: [{ id: "call", name: "write" }] }),
    msg(4, "r", "assistant", { at: later, text: "Stopped" }),
  ];
  const { blocks } = groupConversation(messages, new Map([["r", { ...run, inputs }]]));
  expect(blocks[1]).toMatchObject({ steps: [] });
  expect(blocks[3]).toMatchObject({ steps: [{ kind: "decision", tool: "write", approved: false }] });
  expect(blocks[4]).toEqual({ kind: "day", day: "2026-01-03" });
  expect(blocks[5]).toMatchObject({ startedAt: later, steps: [{ kind: "decision", approved: true }] });
});

it("shows only the denial and its trimmed multiline note", () => {
  const messages = [
    msg(1, "r", "assistant", { toolCalls: [{ id: "call", name: "refund" }] }),
    msg(2, "r", "tool", { toolResult: {
      callId: "call", ok: false, text: "  Tool 'refund' was denied by human:  Already refunded.\nCheck the ledger.  ",
    } }),
  ];
  const { blocks } = groupConversation(messages, new Map());
  expect(blocks[1]).toStrictEqual({
    kind: "run", runId: "r", startedAt: start + 2,
    steps: [{ kind: "decision", tool: "refund", approved: false, at: start + 2, note: "Already refunded.\nCheck the ledger." }],
  });
});

it("omits the note on a bare denial", () => {
  const messages = [
    msg(1, "r", "assistant", { toolCalls: [{ id: "call", name: "refund" }] }),
    msg(2, "r", "tool", { toolResult: { callId: "call", ok: false, text: "Tool 'refund' was denied by human" } }),
  ];
  const { blocks } = groupConversation(messages, new Map());
  expect(blocks[1]).toStrictEqual({
    kind: "run", runId: "r", startedAt: start + 2, steps: [{ kind: "decision", tool: "refund", approved: false, at: start + 2 }],
  });
});

it("reads an MCP denial from message text and consumes the matching input", () => {
  const inputs: SessionRun["inputs"] = [{ ...input, status: "denied" }];
  const messages = [
    msg(1, "r", "assistant", { toolCalls: [{ id: "call", name: "billing.refund" }] }),
    msg(2, null, "tool", { toolResult: { callId: "call", ok: false }, text: "MCP tool 'refund' was denied by human: Duplicate" }),
    msg(3, "s", "user"), msg(4, "r", "assistant", { text: "Stopped" }),
  ];
  const { blocks } = groupConversation(messages, new Map([["r", { ...run, inputs }]]));
  expect(blocks[1]).toMatchObject({ steps: [
    { kind: "decision", tool: "billing.refund", approved: false, at: start + 2, note: "Duplicate" },
  ] });
  expect(blocks[3]).toMatchObject({ steps: [] });
});

it("puts approval before the tool on the result day", () => {
  const inputs: SessionRun["inputs"] = [{ ...input, status: "answered", prompt: {} }];
  const record = { ...run, inputs };
  const messages = [
    msg(1, "r", "user", { text: "Save" }),
    msg(2, "r", "assistant", { toolCalls: [{ id: "call", name: "write" }] }),
    msg(3, "r", "tool", { at: later, toolResult: { callId: "call", ok: true } }),
  ];
  expect(groupConversation(messages, new Map([["r", record]])).blocks).toStrictEqual([
    { kind: "day", day: "2026-01-02" },
    { kind: "run", runId: "r", startedAt: start + 1, run: record, ask: { text: "Save", at: start + 1 }, steps: [] },
    { kind: "day", day: "2026-01-03" },
    { kind: "run", runId: "r", startedAt: later, run: record, steps: [
      { kind: "decision", approved: true, tool: "write", at: later },
      { kind: "tool", id: "call", tool: "write", ok: true },
    ] },
  ]);
});

it("shows an input-only denial at the call time without a tool step", () => {
  const inputs: SessionRun["inputs"] = [{ ...input, status: "denied" }];
  const messages = [
    msg(1, "r", "user", { text: "Refund" }),
    msg(2, "r", "assistant", { at: later, toolCalls: [{ id: "call", name: "refund" }] }),
  ];
  const { blocks } = groupConversation(messages, new Map([["r", { ...run, inputs }]]));
  expect(blocks[1]).toMatchObject({ steps: [] });
  expect(blocks[2]).toEqual({ kind: "day", day: "2026-01-03" });
  expect(blocks[3]).toMatchObject({ startedAt: later, steps: [{ kind: "decision", approved: false, tool: "refund" }] });
});

it("splits a next-day reply after the ask and tool steps", () => {
  const messages = [
    msg(1, "r", "user", { text: "Check" }),
    msg(2, "r", "assistant", { at: later, text: "Checking", toolCalls: [{ id: "a", name: "read" }] }),
    msg(3, "r", "tool", { at: later + 1, toolResult: { callId: "a", ok: true } }),
    msg(4, "r", "assistant", { at: later + 2, text: "Done" }),
  ];
  expect(groupConversation(messages, new Map([["r", run]])).blocks).toStrictEqual([
    { kind: "day", day: "2026-01-02" },
    { kind: "run", runId: "r", startedAt: start + 1, run, ask: { text: "Check", at: start + 1 },
      steps: [{ kind: "tool", id: "a", tool: "read", ok: true }] },
    { kind: "day", day: "2026-01-03" },
    { kind: "run", runId: "r", startedAt: later + 2, run, steps: [], reply: { text: "Done", at: later + 2 } },
  ]);
});

it("starts a new day with a standalone answer and keeps the reply with it", () => {
  const messages = [
    msg(1, "r", "assistant", { toolCalls: [{ id: "q", name: "ask_human", args: { question: "Which?" } }] }),
    msg(2, "r", "tool", { at: later, toolResult: { callId: "q", ok: true, text: "This one" } }),
    msg(3, "r", "assistant", { at: later + 1, text: "Done" }),
  ];
  expect(groupConversation(messages, new Map()).blocks).toStrictEqual([
    { kind: "day", day: "2026-01-02" },
    { kind: "run", runId: "r", startedAt: start + 1, steps: [{ kind: "asked", text: "Which?" }] },
    { kind: "day", day: "2026-01-03" },
    { kind: "run", runId: "r", startedAt: later, steps: [{ kind: "answer", text: "This one", at: later }],
      reply: { text: "Done", at: later + 1 } },
  ]);
});

it("keeps a same-day answer on the question", () => {
  const messages = [
    msg(1, "r", "assistant", { toolCalls: [{ id: "q", name: "ask_human", args: { question: "Which?" } }] }),
    msg(2, "r", "tool", { toolResult: { callId: "q", ok: true }, text: "This one" }),
  ];
  expect(groupConversation(messages, new Map()).blocks).toStrictEqual([
    { kind: "day", day: "2026-01-02" },
    { kind: "run", runId: "r", startedAt: start + 1, steps: [{ kind: "asked", text: "Which?", answer: "This one", answeredAt: start + 2 }] },
  ]);
});

it("groups two decisions on the same later day in one part", () => {
  const messages = [
    msg(1, "r", "user", { text: "Save and send" }),
    msg(2, "r", "assistant", { toolCalls: [{ id: "a", name: "write" }, { id: "b", name: "send" }] }),
    msg(3, "r", "tool", { at: later, toolResult: { callId: "a", ok: false, text: "Tool 'write' was denied by human" } }),
    msg(4, "r", "tool", { at: later + 1, toolResult: { callId: "b", ok: false, text: "Tool 'send' was denied by human" } }),
  ];
  expect(groupConversation(messages, new Map()).blocks).toStrictEqual([
    { kind: "day", day: "2026-01-02" },
    { kind: "run", runId: "r", startedAt: start + 1, ask: { text: "Save and send", at: start + 1 }, steps: [] },
    { kind: "day", day: "2026-01-03" },
    { kind: "run", runId: "r", startedAt: later, steps: [
      { kind: "decision", tool: "write", approved: false, at: later },
      { kind: "decision", tool: "send", approved: false, at: later + 1 },
    ] },
  ]);
});

it("requires an enabled schedule and no identified person for a job", () => {
  const schedule: SessionSchedule = { id: "a", cron: null, intervalSeconds: 60, enabled: true, nextDueAt: later, prompt: "Go" };
  expect(isJobSession([], [])).toBe(false);
  expect(isJobSession([{ ...schedule, enabled: false }], [run])).toBe(false);
  expect(isJobSession([schedule], [])).toBe(true);
  expect(isJobSession([schedule], [run, { ...run, personId: "p" }])).toBe(false);
});
