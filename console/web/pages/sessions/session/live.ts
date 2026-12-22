import { useEffect, useState } from "react";
import { elicitation, questionOf } from "@/lib/elicitation";
import type { McpServer, Message, PendingInput, SessionDetail, SessionEvent, SessionRun, SessionSchedule } from "@/lib/client/types";
import { formatClock, formatDayLabel, formatElapsed } from "@/lib/time-words";
import { describeCron, describeInterval, zoneLabel } from "@/pages/agent/schedule-text";

export { personFullName } from "../model";

/**
 * What a paused run asks for: a yes or no to a tool, an answer in words, a form's fields, a page to open and finish
 * (a sign-in), or something only the caller's own app can answer.
 */
export type Ask = "approval" | "question" | "form" | "sign-in" | "app";

export function askOf(input: PendingInput): Ask {
  if (input.prompt.clientTool === true) return "app";
  const asked = elicitation(input.prompt);
  if (!asked) return input.kind;
  if (input.kind !== "question") return "app";
  return asked.mode === "form" ? "form" : asked.mode === "url" ? "sign-in" : "app";
}

/** What the live panel shows: at most one live thing, the oldest paused input first. */
export type Live =
  | { kind: "idle" }
  | { kind: "waiting"; input: PendingInput; more: number; ask: Ask }
  | { kind: "running"; runId: string; run?: SessionRun }
  | { kind: "queued"; run: SessionRun };

/** The run the live panel shows, so the Conversation leaves it out. */
export const liveRunId = (live: Live) =>
  live.kind === "waiting" ? live.input.runId : live.kind === "running" ? live.runId : live.kind === "queued" ? live.run.id : undefined;

/**
 * The live state from the session and its pending inputs. The two reads land separately: an input whose run the
 * session already shows past its pause was answered, so it no longer counts.
 */
export function liveState(session: SessionDetail, inputs: readonly PendingInput[]): Live {
  const last = session.lastRun;
  const open = inputs.filter(input => !(last?.id === input.runId && last.status !== "input_required"));
  if (open.length) {
    const [input] = open;
    return { kind: "waiting", input, more: open.length - 1, ask: askOf(input) };
  }
  if (last?.status === "queued") return { kind: "queued", run: last };
  const runId = session.activeRunId ?? (last?.status === "running" ? last.id : undefined);
  if (session.status === "running" || runId) {
    if (!runId) return { kind: "idle" };
    return { kind: "running", runId, ...(last?.id === runId && { run: last }) };
  }
  return { kind: "idle" };
}

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

export const approvalTool = (input: PendingInput) => text(input.prompt.tool) || undefined;
/** The short line the API may carry on an approval ("$240.00 refund on order #51302"): what is being approved, in words. */
export const approvalSummary = (input: PendingInput) => text(input.prompt.summary) || undefined;
/** The question's words. A sign-in's come without its links: the panel shows the page itself, and only to its person. */
export const questionText = (input: PendingInput) => questionOf(input.prompt);

/** The MCP server behind a request and the tool it was running, from the tool's full name ("linear__create_issue"). */
export function askedBy(input: PendingInput, servers: readonly McpServer[]): { server?: string; tool?: string } {
  const tool = approvalTool(input);
  if (!tool) return {};
  const known = servers.map(({ name }) => name).filter(name => tool.startsWith(`${name}__`)).sort((a, b) => b.length - a.length)[0];
  const server = known ?? /^(.+?)__/.exec(tool)?.[1];
  return server ? { server, tool: tool.slice(server.length + 2) } : { tool };
}
export function suggestedAnswers(input: PendingInput): string[] {
  const options = input.prompt.options;
  return Array.isArray(options) ? options.filter((o): o is string => typeof o === "string" && !!o.trim()).map(o => o.trim()) : [];
}

/**
 * The tool's arguments as JSON, or nothing when there are none. A few plain values read best on one line
 * (`{ "order_id": "51302", "amount": "240.00" }`); anything nested or long is pretty-printed.
 */
export function argumentsJson(input: PendingInput): string | undefined {
  const args = input.prompt.args;
  if (args === undefined || args === null) return;
  if (typeof args === "object" && !Array.isArray(args) && !Object.keys(args).length) return;
  try {
    if (typeof args === "object" && !Array.isArray(args) && Object.values(args).every(v => v === null || typeof v !== "object")) {
      const line = `{ ${Object.entries(args).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(", ")} }`;
      if (line.length <= 96) return line;
    }
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

/** A value short and plain enough to read in a list: no nesting, no line breaks, not a paragraph. */
const plainValue = (value: unknown) => value === null || typeof value === "number" || typeof value === "boolean"
  || (typeof value === "string" && value.length <= 240 && !/[\r\n]/.test(value));

/**
 * Arguments that read best as a list of names and values: a flat object of up to 8 plain values. Strings show as
 * they are (an empty one as `""`); numbers, booleans and null as JSON. Anything else stays JSON.
 */
export function argumentRows(input: PendingInput): [string, string][] | undefined {
  const args = input.prompt.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const entries = Object.entries(args);
  if (!entries.length || entries.length > 8 || !entries.every(([, value]) => plainValue(value))) return;
  return entries.map(([key, value]) => [key, typeof value === "string" && value ? value : JSON.stringify(value)]);
}

/** The agent's name as a sentence's subject. */
export const agentSubject = (agent: string | null) => agent ?? "The agent";
/** The agent's name inside a sentence. */
export const agentObject = (agent: string | null) => agent ?? "the agent";

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** "today at 4:05 PM", "tomorrow at 9:00 AM", or the day: "Dec 28". */
export function expiryWords(expiresAt: number, now = Date.now()): string {
  const at = new Date(expiresAt);
  const today = new Date(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(today.getDate() + 1);
  if (sameDay(at, today)) return `today at ${formatClock(at)}`;
  if (sameDay(at, tomorrow)) return `tomorrow at ${formatClock(at)}`;
  return formatDayLabel(at, now);
}

/** "today at 2:00 AM", "tomorrow at 2:00 AM", else "Dec 18 at 2:00 AM". */
export function dayAndTime(at: number, now = Date.now()): string {
  const when = expiryWords(at, now);
  return when.includes(" at ") ? when : `${when} at ${formatClock(at)}`;
}

/** A job's next run for the page's meta line, from its first enabled schedule: "next run tomorrow at 2:00 AM". */
export function nextRunMeta(schedules: readonly SessionSchedule[], now = Date.now()): string | undefined {
  const next = schedules.find(s => s.enabled)?.nextDueAt;
  return next ? `next run ${dayAndTime(next, now)}` : undefined;
}

export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}

const CHANNELS: Record<string, string> = { slack: "Slack", telegram: "Telegram", email: "Email", http: "Web chat", web: "Web chat" };
export const channelWord = (kind: string) => CHANNELS[kind.toLowerCase()] ?? kind.charAt(0).toUpperCase() + kind.slice(1);

/** The first enabled schedule in words: "Every day at 2:00 AM UTC". */
export function scheduleWords(schedules: readonly SessionSchedule[]): string | undefined {
  const schedule = schedules.find(s => s.enabled);
  if (!schedule) return;
  if (schedule.cron) return describeCron(schedule.cron, zoneLabel(schedule.timeZone)) ?? schedule.cron;
  if (schedule.intervalSeconds) return describeInterval(schedule.intervalSeconds);
}

/** A model id without its provider, and nothing for an alias that names no model. */
export function modelName(model: string): string | undefined {
  const name = model.split("/").pop() ?? model;
  return model.startsWith("camelrun/") || !name ? undefined : name;
}

/**
 * The message the live panel quotes: what the person last said before the pause. For a job, the agent's own last
 * words before it, and only when it said nothing, what the schedule asked.
 */
export function quoteBeforePause(messages: readonly Message[], runId: string, job: boolean): Message | undefined {
  const said = (role: Message["role"]) => (m: Message) => m.role === role && !!m.text?.trim();
  const inRun = messages.filter(m => m.runId === runId);
  if (job) return inRun.findLast(said("assistant")) ?? inRun.findLast(said("user"));
  return inRun.findLast(said("user")) ?? messages.findLast(said("user"));
}

export type LiveStep = {
  /** "You": a message sent from this browser's console. */
  kind: "Person" | "You" | "Tool" | "Model" | "Schedule";
  name?: string;
  /** Tool names and model ids are identifiers. */
  mono?: boolean;
  text: string;
  /** The person's own words, in quotes. */
  quoted?: boolean;
  failed?: boolean;
};

const firstLine = (value: string, max = 140) => {
  const line = value.trim().split(/\r?\n/, 1)[0];
  return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line;
};

/**
 * A denied approval's tool result, as the Worker writes it: "Tool 'x' was denied by human: <note>" (the note only when
 * one was written). Anything else is not a denial.
 */
export function deniedNote(text: string | undefined): { note?: string } | undefined {
  const match = /^(?:MCP )?[Tt]ool '[^']*' was denied by human(?::\s*([\s\S]*))?$/.exec(text?.trim() ?? "");
  if (!match) return;
  const note = match[1]?.trim();
  return note ? { note } : {};
}

/**
 * The live run's steps so far, from its history, and what it's doing now: the tool it's waiting on, or the model.
 * The live record has no step durations, so there are none here.
 */
export function liveSteps(messages: readonly Message[], runId: string, { person, model, job, mine, decisions }: {
  person?: string; model?: string; job: boolean;
  /** The run was started from this browser's console: its message is yours. */
  mine?: boolean;
  decisions?: SessionRun["inputs"];
}): { steps: LiveStep[]; now: LiveStep } {
  const inRun = messages.filter(m => m.runId === runId);
  const results = new Map(inRun.flatMap(m => m.toolResult ? [[m.toolResult.callId, { ...m.toolResult, text: m.toolResult.text ?? m.text }] as const] : []));
  const decided = new Map((decisions ?? []).map(input => [input.stepId, input.status] as const));
  const steps: LiveStep[] = [];
  let pendingTool: string | undefined;
  for (const message of inRun) {
    if (message.role === "user" && message.text?.trim()) {
      steps.push(mine ? { kind: "You", text: firstLine(message.text), quoted: true }
        : job ? { kind: "Schedule", text: firstLine(message.text), quoted: true }
        : { kind: "Person", name: person, text: firstLine(message.text), quoted: true });
    }
    if (message.role !== "assistant") continue;
    if (message.text?.trim()) steps.push({ kind: "Model", name: model, mono: true, text: firstLine(message.text) });
    for (const call of message.toolCalls ?? []) {
      const result = results.get(call.id);
      if (call.name === "ask_human") {
        const question = typeof call.args?.question === "string" ? call.args.question : "";
        const answer = result?.text?.trim();
        steps.push({ kind: "Tool", name: call.name, mono: true, text: answer ? `Answered “${firstLine(answer, 80)}”` : `Asked “${firstLine(question, 100)}”` });
        continue;
      }
      const denial = result && !result.ok ? deniedNote(result.text) : undefined;
      if (denial) {
        steps.push({ kind: "Tool", name: call.name, mono: true, text: denial.note ? `Denied “${firstLine(denial.note, 100)}”` : "Denied" });
      } else if (result) {
        const error = result.ok ? undefined : result.text?.trim() ? firstLine(result.text, 120) : "failed";
        steps.push({ kind: "Tool", name: call.name, mono: true, text: error ?? "ok", ...(error && { failed: true }) });
      } else {
        const status = decided.get(call.id);
        if (status === "denied") steps.push({ kind: "Tool", name: call.name, mono: true, text: "Denied" });
        else pendingTool = call.name;
      }
    }
  }
  const now: LiveStep = pendingTool
    ? { kind: "Tool", name: pendingTool, mono: true, text: "Working now" }
    : { kind: "Model", name: model, mono: true, text: "Working now" };
  return { steps, now };
}

/** The prompt "Copy as prompt" copies: what's live, and what to ask about it. */
export function sessionPrompt({ agent, name, id, live, elapsed }: {
  agent: string | null; name: string; id: string; live: Live; elapsed?: string;
}): string {
  const lead = `Use the camelRun MCP server to look at my ${agent ? agent + " " : ""}session “${name}” (${id}).`;
  if (live.kind === "waiting") {
    const tool = approvalTool(live.input);
    const question = questionText(live.input);
    if (live.input.kind === "approval" && tool) {
      return `${lead} Its run is paused, waiting for an approval to run ${tool}. Show me the conversation so far and whether this fits our policy.`;
    }
    if (live.ask === "sign-in") {
      return `${lead} Its run is paused until someone signs in${question ? `: “${question}”` : "."} Show me the conversation so far and who it's waiting for.`;
    }
    if (live.ask === "form") {
      return `${lead} Its run is paused on a form${question ? `: “${question}”` : "."} Show me the conversation so far and what I should fill in.`;
    }
    if (live.input.kind === "question" && question) {
      return `${lead} Its run is paused on a question: “${question}” Show me the conversation so far and what the right answer is.`;
    }
  }
  if (live.kind === "running" && elapsed) return `${lead} Its run has been working for ${elapsed}. Show me every step so far.`;
  if (live.kind === "queued" && elapsed) {
    return `${lead} Its run has been queued for ${elapsed} because every slot is in use. How often does this happen, and should I raise my limit?`;
  }
  return `${lead} Show me its recent runs, anything that failed, and why.`;
}

/**
 * Since when the live run has been working (since it last resumed, when it did) or queued. A run that paused counts
 * from its resume, so until its events show that resume (they're read, or read again after an answer) it's unknown.
 */
export function liveSince(live: Live, events?: readonly SessionEvent[]): number | undefined {
  if (live.kind === "running") {
    const ofRun = events?.filter(e => e.runId === live.runId) ?? [];
    const resumed = ofRun.findLastIndex(e => RESUMED.has(e.type));
    if (live.run?.inputs.some(input => input.status !== "pending")) {
      const paused = ofRun.findLastIndex(e => e.type === "input_required");
      return resumed >= 0 && resumed > paused ? ofRun[resumed].at : undefined;
    }
    const started = ofRun.findLast(e => e.type === "run_started")?.at;
    return Math.max(resumed >= 0 ? ofRun[resumed].at : 0, started ?? 0, live.run?.startedAt ?? 0) || undefined;
  }
  if (live.kind === "queued") return live.run.queuedAt ?? live.run.startedAt;
}
const RESUMED = new Set(["run_resumed", "input_resolved", "input_expired"]);

export const elapsedSince = (since: number | undefined, now: number) => since === undefined ? undefined : formatElapsed(Math.max(0, now - since));

/** The time, refreshed every `ms` while `active`. */
export function useNow(ms: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(timer);
  }, [ms, active]);
  return now;
}
