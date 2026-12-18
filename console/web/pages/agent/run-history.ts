import { previewText } from "@/lib/agent-previews";
import type { RunRecord, StoredMessage } from "@/lib/api";
import { parseMarkdown } from "@/lib/markdown";

export interface RunTranscript {
  /**
   * The user message(s) the run answered; a run that took in queued messages has several, joined by a blank line as
   * the agent joins them into one prompt.
   */
  prompt?: string;
  reply?: string;
}

/** Group history messages by the run they belong to. Messages without a run id are skipped. */
export function transcriptsByRun(messages: StoredMessage[]): Map<string, RunTranscript> {
  const byRun = new Map<string, RunTranscript>();
  for (const message of messages) {
    if (!message.runId) continue;
    let entry = byRun.get(message.runId);
    if (!entry) {
      entry = {};
      byRun.set(message.runId, entry);
    }
    const text = message.content?.text;
    if (message.role === "user" && text?.trim()) {
      entry.prompt = entry.prompt ? entry.prompt + "\n\n" + text : text;
    } else if (message.role === "assistant") {
      entry.reply = text?.trim() ? text : undefined;
    }
  }
  return byRun;
}

/** The first line of prose, skipping leading tables and code blocks when there is prose. */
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
