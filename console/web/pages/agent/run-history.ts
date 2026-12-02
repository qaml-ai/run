import { previewText } from "@/lib/agent-previews";
import type { RunRecord, StoredMessage } from "@/lib/api";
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
  toolCalls: RunToolCall[];
  /** The run's last assistant text, for runs whose record has none yet. */
  reply?: string;
}

export interface RunToolCall {
  id: string;
  name: string;
  /** Pretty JSON, or the raw arguments string. */
  args?: string;
  result?: string;
  failed?: boolean;
}

/** Group history messages by the run they belong to. Messages without a run id are skipped. */
export function transcriptsByRun(messages: StoredMessage[]): Map<string, RunTranscript> {
  const byRun = new Map<string, RunTranscript>();
  const calls = new Map<string, RunToolCall>();
  for (const message of messages) {
    if (!message.runId) continue;
    let entry = byRun.get(message.runId);
    if (!entry) {
      entry = { files: [], attachments: [], toolCalls: [] };
      byRun.set(message.runId, entry);
    }
    const { text, files, toolCalls, toolCallId, isError } = message.content ?? {};
    if (message.role === "user") {
      if (text?.trim()) entry.prompt = entry.prompt ? `${entry.prompt}\n\n${text}` : text;
      for (const file of files ?? []) {
        entry.files.push(file.path);
        entry.attachments.push(file);
      }
    } else if (message.role === "assistant") {
      for (const call of toolCalls ?? []) {
        const tool: RunToolCall = { id: call.id, name: call.name, args: prettyArgs(call.argumentsJson, call.args) };
        calls.set(call.id, tool);
        entry.toolCalls.push(tool);
      }
      if (text?.trim()) entry.reply = text;
    } else if (message.role === "tool" && toolCallId) {
      const tool = calls.get(toolCallId);
      if (tool) {
        tool.result = text ?? "";
        tool.failed = Boolean(isError);
      }
    }
  }
  return byRun;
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
