import type { Message, Run, Session, SessionRun, SessionSchedule } from "@/lib/client/types";

export type SessionStatus = "running" | "waiting" | "queued" | "idle";

/**
 * The session's own state, as v3 gives it: active (a run working), waiting for an answer, queued (a run that hasn't
 * started yet) or idle. Only without it (v2, or a session being deleted) is it read from the run flags.
 */
export function sessionStatus(s: Session): SessionStatus {
  if (s.state) return s.state === "active" ? "running" : s.state;
  if (s.waitingForAnswer) return "waiting";
  return s.isRunning ? "running" : "idle";
}

export const lastRunFailed = (s: Session) => s.lastRun?.status === "failed";

/**
 * The session's latest run passed the conversation to your team, and nothing has run since. v3 says so per session
 * (`handedOff` follows its latest indexed run); a run that ended since, before the index has it, doesn't count.
 */
export const lastRunHandedOff = (s: Session) =>
  s.handedOff === true && s.lastRun?.status === "completed" && sessionStatus(s) === "idle";

/** Whether the API says which sessions were handed off (v3 does, v2 doesn't): without it there's no such tab. */
export const knowsHandoffs = (sessions: readonly Session[]) => sessions.some(s => s.handedOff !== undefined);

/** Whether the API gives each session its state (v3 does): only then can a queued session be told from a running one. */
export const knowsStates = (sessions: readonly Session[]) => sessions.some(s => s.state !== undefined);

/** The tabs, in order. Handed off, Idle and Queued sit under More. */
export const SHOWS = ["all", "running", "waiting", "failed", "handed-off", "idle", "queued"] as const;
export type Show = typeof SHOWS[number];

export function parseShow(value: unknown): Show {
  if (value === "needs-you") return "waiting";
  return SHOWS.find(show => show === value) ?? "all";
}

export function matchesShow(s: Session, show: Show): boolean {
  if (show === "failed") return lastRunFailed(s);
  if (show === "handed-off") return lastRunHandedOff(s);
  return show === "all" || sessionStatus(s) === show;
}

export function countShows(sessions: Session[]): Record<Show, number> {
  const counts = { all: sessions.length, running: 0, waiting: 0, failed: 0, "handed-off": 0, idle: 0, queued: 0 };
  for (const session of sessions) {
    counts[sessionStatus(session)]++;
    if (lastRunFailed(session)) counts.failed++;
    if (lastRunHandedOff(session)) counts["handed-off"]++;
  }
  return counts;
}

// The last transition can be a resume, so working time starts there too.
export function lastActivity(s: Session): { at: number; kind: "working" | "paused" | "queued" | "ran" | "created" } {
  if (!s.lastRun) return { at: s.createdAt, kind: "created" };
  const { at } = s.lastRun;
  switch (sessionStatus(s)) {
    case "running": return { at, kind: "working" };
    case "waiting": return { at, kind: "paused" };
    case "queued": return { at, kind: "queued" };
    case "idle": return { at, kind: "ran" };
  }
}

/** Waiting: the longest wait first. Running: the longest at work first. Everything else: the most recent first. */
export function sortSessions(list: Session[], show: Show): Session[] {
  const priority = { waiting: 0, running: 1, queued: 2, idle: 3 };
  return [...list].sort((a, b) => {
    const byTime = lastActivity(a).at - lastActivity(b).at;
    if (show !== "all") return show === "waiting" || show === "running" ? byTime : -byTime;
    const status = sessionStatus(a);
    return priority[status] - priority[sessionStatus(b)] || (status === "idle" || status === "queued" ? -byTime : byTime);
  });
}

export function searchSessions(list: Session[], text: string): Session[] {
  const query = text.trim().toLowerCase();
  if (!query) return list;
  return list.filter(s => s.key.toLowerCase().includes(query) || s.id.toLowerCase().includes(query));
}

export function filterSessions(list: Session[], { show, agent, search = "", ids }: {
  show: Show; agent?: string; search?: string; ids?: Set<string>;
}): Session[] {
  const matches = list.filter(s => matchesShow(s, show) && (!agent || s.agent === agent) && (!ids || ids.has(s.id)));
  return sortSessions(searchSessions(matches, search), show);
}

/** Prefer a name to an email, with the actor breaking ties. */
export function personFullName(actor?: string, key?: string): string | undefined {
  let email: string | undefined;
  for (const source of [actor, key]) {
    const value = source?.trim().replace(/^channel:[^:]+:/, "").trim();
    if (!value) continue;
    const words = value.split(/\s+/);
    if ((words.length === 2 || words.length === 3) && words.every(word => /^\p{Lu}[\p{L}\p{M}'’-]*$/u.test(word))) {
      return value;
    }
    if (/^[^\s@:]+@[^\s@:]+\.[^\s@:.]+$/.test(value)) email ??= value;
  }
  return email;
}

export function personName(actor?: string, key?: string): string | undefined {
  return personFullName(actor, key)?.split(/\s+/, 1)[0];
}

/** `at`: when the decision reached the run (its tool result), when the history holds it. */
type Decision = { kind: "decision"; tool?: string; approved: boolean; note?: string; at?: number };

export type ConversationStep =
  | { kind: "tool"; id: string; tool: string; ok: boolean | null; error?: string }
  /** `answeredAt`: when the answer reached the run (the ask_human tool result). */
  | { kind: "asked"; text: string; answer?: string; answeredAt?: number }
  | { kind: "answer"; text: string; at: number }
  | Decision;

type RunBlock = {
  kind: "run"; runId: string | null; startedAt: number;
  ask?: { text: string; at: number }; steps: ConversationStep[]; reply?: { text: string; at: number };
  run?: Run;
};
export type Block = { kind: "day"; day: string } | RunBlock;

function localDay(at: number) {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return [String(date.getFullYear()).padStart(4, "0"), month, day].join("-");
}

// Index rows have no inputs. A caller with session run records can attach them by run id.
type ConversationRun = Run & { inputs?: SessionRun["inputs"] };

function decisionsFor(inputs: SessionRun["inputs"]) {
  const decisions = new Map<string, Decision>();
  for (const input of inputs) {
    if (input.kind !== "approval" || (input.status !== "answered" && input.status !== "denied")) continue;
    const tool = input.prompt.tool;
    decisions.set(input.stepId, {
      kind: "decision", approved: input.status === "answered", ...(typeof tool === "string" && { tool }),
    });
  }
  return decisions;
}

const denialText = /^(?:MCP )?[Tt]ool '([^']*)' was denied by human(?::\s*([\s\S]*))?$/;

function runParts(messages: Message[], run?: Run, decisions?: Map<string, Decision>): RunBlock[] {
  const first = messages[0];
  const parts: RunBlock[] = [];
  // Only answers, decisions and the final reply can move the conversation to a new day.
  function partAt(at: number, canSplit = false): RunBlock {
    const current = parts.at(-1);
    if (current && (!canSplit || localDay(at) <= localDay(current.startedAt))) return current;
    const part: RunBlock = { kind: "run", runId: first.runId, startedAt: at, steps: [], ...(run && { run }) };
    parts.push(part);
    return part;
  }

  const ask = messages.find(m => m.role === "user");
  if (ask?.text !== undefined) partAt(ask.at).ask = { text: ask.text, at: ask.at };
  const results = new Map<string, NonNullable<Message["toolResult"]> & { at: number }>();
  for (const { toolResult, text, at } of messages) {
    if (toolResult) results.set(toolResult.callId, { ...toolResult, text: toolResult.text ?? text, at });
  }
  let reply: RunBlock["reply"];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (message.text?.trim()) reply = { text: message.text, at: message.at };
    for (const { id, name, args } of message.toolCalls ?? []) {
      const result = results.get(id);
      if (name === "ask_human") {
        const text = typeof args?.question === "string" ? args.question : "";
        const part = partAt(message.at);
        const asked: ConversationStep = { kind: "asked", text };
        part.steps.push(asked);
        if (result?.text !== undefined) {
          const answerPart = partAt(result.at, true);
          if (answerPart === part) Object.assign(asked, { answer: result.text, answeredAt: result.at });
          else answerPart.steps.push({ kind: "answer", text: result.text, at: result.at });
        }
        continue;
      }

      const decision = decisions?.get(id);
      const denial = result?.ok === false ? result.text?.trim().match(denialText) : undefined;
      if (decision || denial) {
        if (decision) decisions?.delete(id);
        const approved = !denial && decision?.approved === true;
        const note = denial?.[2]?.trim();
        partAt(result?.at ?? message.at, true).steps.push({
          kind: "decision", tool: name, approved, ...(note && { note }), ...(result && { at: result.at }),
        });
        if (!approved) continue;
      }
      const error = result?.ok === false ? result.text?.split(/[\r\n]/, 1)[0].slice(0, 120) : undefined;
      partAt(message.at).steps.push({ kind: "tool", id, tool: name, ok: result?.ok ?? null, ...(error && { error }) });
    }
  }
  if (reply) partAt(reply.at, true).reply = reply;
  if (!parts.length) partAt(first.at);
  return parts;
}

export function groupConversation(messages: Message[], runs: Map<string, ConversationRun>, liveRunId?: string): {
  blocks: Block[]; liveOmitted: boolean;
} {
  const blocks: Block[] = [];
  // A run can resume after another run. Consume each decision only once across its blocks.
  const approvals = new Map<Run, { remaining: Map<string, Decision>; last: RunBlock }>();
  let liveOmitted = false;
  let day: string | undefined;
  for (let start = 0; start < messages.length;) {
    const { runId } = messages[start];
    let end = start + 1;
    while (end < messages.length && (messages[end].runId === null || messages[end].runId === runId)) end++;
    if (runId === liveRunId) {
      liveOmitted = true;
    } else {
      const run = runId === null ? undefined : runs.get(runId);
      const remaining = run?.inputs && (approvals.get(run)?.remaining ?? decisionsFor(run.inputs));
      const parts = runParts(messages.slice(start, end), run, remaining);
      if (run && remaining) approvals.set(run, { remaining, last: parts[parts.length - 1] });
      for (const part of parts) {
        const date = localDay(part.startedAt);
        if (date !== day) {
          day = date;
          blocks.push({ kind: "day", day });
        }
        blocks.push(part);
      }
    }
    start = end;
  }
  // A page can start after the call that requested approval.
  for (const { remaining, last } of approvals.values()) last.steps.push(...remaining.values());
  return { blocks, liveOmitted };
}

export function isJobSession(schedules: SessionSchedule[], runs: Run[]): boolean {
  return schedules.some(s => s.enabled) && !runs.some(run => run.personId?.trim());
}
