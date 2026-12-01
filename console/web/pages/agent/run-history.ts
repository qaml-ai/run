import type { RunRecord, StoredMessage } from "@/lib/api";

/** What the agent's recent history says about one run: the prompt it answered and the tool calls it made. */
export interface RunTranscript {
  /** The user message(s) the run answered; a run that took in queued messages has several. */
  prompt?: string;
  files: string[];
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
      entry = { files: [], toolCalls: [] };
      byRun.set(message.runId, entry);
    }
    const { text, files, toolCalls, toolCallId, isError } = message.content ?? {};
    if (message.role === "user") {
      if (text?.trim()) entry.prompt = entry.prompt ? `${entry.prompt}\n\n${text}` : text;
      for (const file of files ?? []) entry.files.push(file.path);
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

/** The first non-empty line of some text, without markdown heading or list marks or a trailing colon. */
export function firstLine(text: string | undefined): string {
  const line = (text ?? "").split("\n").map(part => part.trim()).find(Boolean) ?? "";
  return line.replace(/^(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, "").replace(/[*_`]/g, "").replace(/[:：]\s*$/, "");
}

/** How long a run took, in ms; undefined while it runs. */
export const runDuration = (run: RunRecord) => (run.endedAt ? Math.max(0, run.endedAt - run.startedAt) : undefined);

/** Newest first. */
export const newestFirst = (runs: RunRecord[]) => [...runs].sort((a, b) => b.startedAt - a.startedAt);
