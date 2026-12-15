// Read only committed Pi entries. Opening the source harness could wake live work.
import type { Message, SystemMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { EntryRecord, SubmissionRecord } from "@earendil-works/pi-durable";
import { apiError } from "../lib/error-codes.ts";
import { isSensitiveMcpTool } from "../lib/sensitive-mcp.ts";
import { CamelRunUserEntry, ZERO_USAGE } from "./migrate.ts";
import { isStructuredOutputTurn } from "./structured-output.ts";

export interface ReplayPoint {
  turn: number;
  atSeq: number;
  after: string;
}

export interface ReplayFixture {
  point: ReplayPoint;
  system?: SystemMessage;
  prefix: Message[];
  rounds: { call: ToolCall; result: ToolResultMessage }[][];
}

function unavailable(reason = "Incomplete or ambiguous recorded transcript"): never {
  throw apiError("conflict", reason);
}

// A fixture travels in a single SQLite row. Leave room for the trial configuration.
const MAX_BYTES = 1_500_000;
const encoder = new TextEncoder();
function checkSize(bytes: number) {
  if (bytes > MAX_BYTES) throw apiError("payload_too_large", "Recorded history is too large for replay");
}

function* entries(sql: SqlStorage, start: number, end: number, unanswered = false) {
  let bytes = 0;
  for (const { record } of sql.exec<{ record: string }>(
    "SELECT record FROM pi_entries WHERE conversation_id = 1 AND id BETWEEN ? AND ? ORDER BY id", start, end,
  )) {
    const entry = JSON.parse(record) as EntryRecord;
    // A failed submission has no answer id. Its tail never crosses another user input or reset.
    if (unanswered && entry.id !== start && (entry.kind === "pi.reset" ||
        (entry.model?.[0]?.role === "user" && entry.head === undefined))) break;
    bytes += encoder.encode(record).length;
    checkSize(bytes);
    yield entry;
  }
}

/** Preserve model-visible text and calls only. Drop provider handles, reasoning, tool usage and private details. */
function visible(message: Message): Message | undefined {
  const { role, content, timestamp } = message;
  if (role === "system") return message;
  if (role === "assistant") {
    if (["aborted", "deferred", "error"].includes(message.stopReason)) return;
    return {
      role, timestamp, api: message.api, model: message.model, provider: message.provider,
      usage: ZERO_USAGE, stopReason: message.stopReason,
      content: content.filter(b => b.type !== "thinking").map(b => {
        if (b.type === "text") return { type: b.type, text: b.text };
        if (b.argumentsError || isSensitiveMcpTool(b.name)) unavailable("Cannot replay sensitive or malformed tool calls");
        return { type: b.type, name: b.name, id: b.id, arguments: b.arguments, ...(b.namespace && { namespace: b.namespace }) };
      }),
    };
  }
  if (typeof content === "string") return message;
  const text = content.map(b => {
    if (b.type !== "text") unavailable("Replay requires text-only history");
    return { type: b.type, text: b.text };
  });
  if (role === "user") return { role, timestamp, content: text };
  if (message.nestedCalls?.calls.some(call => isSensitiveMcpTool(call.name))) unavailable("Cannot replay sensitive nested calls");
  return { role, timestamp, content: text, toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError };
}

// Pi commits parallel results in completion order but presents them in assistant call order.
class ToolRound {
  calls: ToolCall[] = [];
  results = new Map<string, ToolResultMessage>();

  accept(message: Message) {
    if (message.role === "system") return;
    if (message.role !== "toolResult") {
      if (this.calls.length) unavailable();
      if (message.role === "assistant") this.calls = message.content.filter(b => b.type === "toolCall");
      return;
    }
    if (!this.calls.length || this.results.has(message.toolCallId)) unavailable();
    this.results.set(message.toolCallId, message);
    if (this.results.size !== this.calls.length) return;
    const round = this.calls.map(call => {
      const result = this.results.get(call.id);
      if (!result || result.toolName !== call.name) unavailable();
      this.results.delete(call.id);
      return { call, result };
    });
    this.calls = [];
    return round;
  }
}

function scanRun(sql: SqlStorage, runId: string) {
  const run = sql.exec<{ status: string; batched_into: string | null }>(
    "SELECT status, batched_into FROM runs WHERE id = ?", runId,
  ).toArray()[0];
  if (!run) throw apiError("run_not_found", "Run not found");
  if (!["completed", "failed", "cancelled"].includes(run.status)) unavailable("Replay requires a settled run");
  if (run.batched_into || sql.exec("SELECT 1 FROM runs WHERE batched_into = ? LIMIT 1", runId).toArray().length) {
    unavailable("Cannot replay a batched or steered run");
  }
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'pi_submissions'").toArray().length) unavailable();
  // Replay can read before Pi opens the database and migrates JSON-encoded request IDs to plain text.
  const row = sql.exec<{ record: string }>(
    "SELECT record FROM pi_submissions WHERE conversation_id = 1 AND request_id IN (?, ?)", runId, JSON.stringify(runId),
  ).toArray()[0];
  if (!row) unavailable();
  const sub = JSON.parse(row.record) as SubmissionRecord;
  if (sub.type !== "input" || !sub.entry || (sub.status !== "done" && sub.status !== "unanswered") ||
      (sub.status === "done" && !sub.answer)) unavailable();

  const points: ReplayPoint[] = [];
  const cutoffs: number[] = [];
  const rounds: ReplayFixture["rounds"] = [];
  const pending = new ToolRound();
  let answered = false;
  // Schema retries follow a draft with a synthetic prompt and a tools-free answer.
  // Validate that tail, but keep the cut before the draft. Its errors belong to the old answer.
  let schemaRetry: "prompt" | "answer" | undefined;
  for (const e of entries(sql, sub.entry, Number.MAX_SAFE_INTEGER, sub.status === "unanswered")) {
    const raw = e.model?.[0];
    if (e.id === sub.entry) {
      if (!CamelRunUserEntry.is(e) || e.data?.runId !== runId || raw?.role !== "user") unavailable();
      points.push({ turn: 1, atSeq: e.id, after: "User input" });
    } else if (raw?.role === "user" && e.head === undefined) {
      if (schemaRetry !== "prompt" || e.kind !== "pi.user" || !isStructuredOutputTurn([raw])) unavailable();
      schemaRetry = "answer";
    }
    if (!points.length || (e.model?.length ?? 0) > 1) unavailable();
    const message = raw && visible(raw);
    if (raw?.role === "assistant") {
      // Pi writes its system prompt and tool deltas *after* the input, just before generation.
      // Retries replace this cutoff for the same turn, including the last failed attempt.
      if (schemaRetry === "prompt") unavailable();
      if (!schemaRetry) cutoffs[points.length - 1] = e.id - 1;
      answered = message !== undefined && e.id === sub.answer;
    }
    if (e.head !== undefined) continue;
    const round = message && pending.accept(message);
    if (schemaRetry && pending.calls.length) unavailable();
    if (message?.role === "assistant" && !answered && !pending.calls.length) {
      if (!sub.answer) unavailable();
      schemaRetry = "prompt";
    }
    if (round) {
      rounds.push(round);
      if (!answered) points.push({ turn: points.length + 1, atSeq: e.id, after: round.map(r => r.call.name).join(", ") });
    }
    if (answered && !pending.calls.length) break;
  }
  if (!points.length || pending.calls.length || (sub.answer && !answered)) unavailable();
  return { points, cutoffs, rounds };
}

export function replayPoints(sql: SqlStorage, runId: string): ReplayPoint[] {
  return scanRun(sql, runId).points;
}

export function replayFixture(sql: SqlStorage, runId: string, cut: { turn?: number; atSeq?: number }): ReplayFixture {
  const { points, rounds, cutoffs } = scanRun(sql, runId);
  const point = points.find(p => cut.turn === undefined ? p.atSeq === cut.atSeq : cut.atSeq === undefined && p.turn === cut.turn);
  if (!point) throw apiError("invalid_request", "Specify exactly one replay point by turn or atSeq");
  const end = cutoffs[point.turn - 1] ?? point.atSeq;

  // As in Pi's deriveContext, put the latest summary first and keep only its active tail.
  const marker = sql.exec<{ id: number; head: number }>(
    "SELECT id, head FROM pi_entries WHERE conversation_id = 1 AND id <= ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1", end,
  ).toArray()[0];
  const active: EntryRecord[] = [];
  const omitted = new Set<number>();
  for (const e of entries(sql, marker?.head ?? 0, end)) {
    for (const edit of e.edits ?? []) {
      if (edit.action !== "omit") unavailable("Replay cannot restore edited context");
      omitted.add(edit.target);
    }
    if (e.id === marker?.id) active.unshift(e);
    else if (e.head === undefined) active.push(e);
  }
  const prefix: Message[] = [];
  const system: SystemMessage[] = [];
  const pending = new ToolRound();
  if (omitted.has(point.atSeq) || !active.some(e => e.id === point.atSeq)) unavailable();
  for (const e of active) {
    if (omitted.has(e.id)) continue;
    for (const raw of e.model ?? []) {
      const message = visible(raw);
      if (!message) continue;
      if (message.role === "system") system.push(message);
      else if (message.role !== "toolResult") prefix.push(message);
      const round = pending.accept(message);
      if (round) prefix.push(...round.map(r => r.result));
    }
  }
  const last = prefix.at(-1)?.role;
  if (pending.calls.length || (last !== "toolResult" && last !== "user")) unavailable();
  return { point, system: getCurrentSystemMessage(system), prefix, rounds: rounds.slice(point.turn - 1) };
}
