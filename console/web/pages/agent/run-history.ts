import { previewText } from "@/lib/agent-previews";
import { api, type RunRecord, type StoredMessage } from "@/lib/api";
import { parseMarkdown } from "@/lib/markdown";

/** A file sent with a prompt, as the runs API takes it back. */
export type RunAttachment = NonNullable<StoredMessage["content"]["files"]>[number];

/** What the agent's recent history says about one run: the prompt it answered and the tool calls it made. */
export interface RunTranscript {
  /**
   * The user message(s) the run answered; a run that took in queued messages has several, joined by a blank line as
   * the agent joins them into one prompt.
   */
  prompt?: string;
  files: string[];
  /** The files sent with the prompt, whole, so the prompt can be sent again with them. */
  attachments: RunAttachment[];
  turns: RunTurn[];
}

export interface RunTurn {
  toolCalls: RunToolCall[];
  /** Last tool result in this round, for issues without a matching tool call ID. */
  endedAt?: number;
  reply?: string;
}

export interface RunToolCall {
  id: string;
  name: string;
  /** Pretty JSON, or the raw arguments string. */
  args?: string;
  result?: string;
  failed?: boolean;
  nestedCalls?: { id: string }[];
}

/** Group history messages by the run they belong to. Messages without a run id are skipped. */
export function transcriptsByRun(messages: StoredMessage[]): Map<string, RunTranscript> {
  const byRun = new Map<string, RunTranscript>();
  for (const message of messages) {
    if (!message.runId) continue;
    let entry = byRun.get(message.runId);
    if (!entry) {
      entry = { files: [], attachments: [], turns: [] };
      byRun.set(message.runId, entry);
    }
    const { text, files, toolCalls, toolCallId, isError } = message.content ?? {};
    let turn = entry.turns.at(-1);
    if (message.role === "user") {
      if (text?.trim()) entry.prompt = entry.prompt ? `${entry.prompt}\n\n${text}` : text;
      for (const file of files ?? []) {
        entry.files.push(file.path);
        entry.attachments.push(file);
      }
    } else if (message.role === "assistant") {
      // Like replay, count a parallel batch as one decision. Retries before a tool round
      // and tools-free schema corrections replace the answer at the same decision.
      if (!turn || turn.endedAt !== undefined) {
        turn = { toolCalls: [] };
        entry.turns.push(turn);
      }
      turn.reply = text?.trim() ? text : undefined;
      turn.toolCalls = (toolCalls ?? []).map(call => ({
        id: call.id, name: call.name, args: prettyArgs(call.argumentsJson, call.args), nestedCalls: call.nestedCalls,
      }));
    } else if (message.role === "tool" && toolCallId && turn) {
      const tool = turn.toolCalls.find(t => t.id === toolCallId);
      if (tool) {
        turn.endedAt = Math.max(turn.endedAt ?? 0, message.createdAt);
        tool.result = text ?? "";
        tool.failed = Boolean(isError);
      }
    }
  }
  return byRun;
}

/** Seek straight to a run that fell outside the recent window, including a partial first run. */
export async function readRunTranscript(agentId: string, id: string, after: number, signal: AbortSignal) {
  const messages: StoredMessage[] = [];
  while (!signal.aborted) {
    const page = await api<{ messages: StoredMessage[]; nextAfter: number }>(
      `/v2/agents/${encodeURIComponent(agentId)}/history?after=${after}&limit=200`, { signal });
    for (const message of page.messages) {
      if (message.runId === id) messages.push(message);
      else if (message.role === "user" && message.runId) return transcriptsByRun(messages).get(id);
    }
    if (page.messages.length < 200 || !(page.nextAfter > after)) break;
    after = page.nextAfter;
  }
  return transcriptsByRun(messages).get(id);
}

/** Return a zero-based index. Issue events keep the original call ID, even on recovered runs. */
export function focusTurn(turns: RunTurn[], query: URLSearchParams) {
  const turn = query.get("turn");
  if (turn && /^[1-9]\d*$/.test(turn) && Number(turn) <= turns.length) return Number(turn) - 1;
  const call = query.get("call");
  if (call) {
    const index = turns.findIndex(t => t.toolCalls.some(c => c.id === call || c.nestedCalls?.some(n => n.id === call)));
    if (index >= 0) return index;
  }
  const failedTool = query.get("failedTool");
  if (failedTool) {
    const index = turns.findIndex(t => t.toolCalls.some(c => c.failed && c.name === failedTool));
    if (index >= 0) return index;
  }
  const at = Number(query.get("issueAt"));
  if (at > 0) {
    const index = turns.findIndex(t => t.endedAt !== undefined && t.endedAt >= at);
    if (index >= 0) return index;
  }
  return turns.length - 1;
}

function prettyArgs(json: string | undefined, args: Record<string, unknown> | undefined): string | undefined {
  if (json) {
    try {
      return JSON.stringify(JSON.parse(json), null, 2);
    } catch {
      return json;
    }
  }
  return args && Object.keys(args).length ? JSON.stringify(args, null, 2) : undefined;
}

/**
 * One line of plain text for a prompt or reply: the first line of its first block of prose, as the Agents list writes a
 * preview (`previewText`: no heading, list or emphasis marks), without a trailing colon. A table or code block that
 * leads is skipped, so a reply that starts with a table shows the words after it, not its pipes; a reply that is only
 * a table or code reads as the Agents list reads it.
 */
export function firstLine(text: string | undefined): string {
  if (!text?.trim()) return "";
  const prose = parseMarkdown(text).find(block => block.type !== "table" && block.type !== "code" && block.type !== "hr");
  const opening = prose?.raw.split("\n").find(part => part.trim());
  const line = prose ? (opening && previewText(opening)) || previewText(prose.raw) : previewText(text);
  return line.replace(/[:：]\s*$/, "");
}

/** How long a run took, in ms; undefined while it runs. */
export const runDuration = (run: RunRecord) => (run.endedAt ? Math.max(0, run.endedAt - run.startedAt) : undefined);

/** Newest first. */
export const newestFirst = (runs: RunRecord[]) => [...runs].sort((a, b) => b.startedAt - a.startedAt);
