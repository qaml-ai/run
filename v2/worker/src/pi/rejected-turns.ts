import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ContextView, EntryRecord } from "@earendil-works/pi-durable";
import { classifyProviderError } from "./provider-errors.ts";
import { NO_ERROR_DETAILS } from "./responses-failure.ts";

function rejected(message: AssistantMessage): boolean {
  if (message.stopReason !== "error") return false;
  if (message.rawStopReason === "content_filter" || message.rawStopReason === "incomplete.content_filter" ||
      message.rawStopReason === "refusal" || classifyProviderError(message.errorMessage) === "content_filter") return true;
  // V2-L102. The Pi fallback identifies response.failed. The optional diagnostic
  // suffix (including output count) is neither a stable key nor a policy verdict.
  return message.provider === "azure" && message.errorMessage?.startsWith(NO_ERROR_DETAILS) === true;
}

/**
 * V2-L101. Pi excludes failed assistants from messages, but keeps them in the
 * active entries. Match against that evidence before capping or copying tool
 * results. Pi 1.10 shares the frozen message objects with its ordered requests.
 */
export function rejectedTurns(view: ContextView, purpose: "generation" | "compaction") {
  const omitted = new Set<Message>();
  const entries = new Set<EntryRecord>();
  // A generation may be retrying its current input. Only inspect prior turns.
  // Compaction can run after a failed turn, before another user has arrived.
  let turn: "keep" | "inspect" | "omit" = purpose === "generation" ? "keep" : "inspect";
  for (let i = view.entries.length - 1; i >= 0; i--) {
    const entry = view.entries[i]!;
    const message = entry.model?.[0];
    if (!message || entry.head !== undefined || message.role === "system") continue;
    if (message.role === "assistant" && turn === "inspect") {
      // Only the last attempt decides. Keep successful retries and skip earlier
      // transient errors when walking back from a rejection to its input.
      turn = rejected(message) ? "omit" : "keep";
    }
    if (turn === "omit") {
      entries.add(entry);
      for (const part of view.contributions[i]!) omitted.add(part);
    }
    if (message.role === "user") turn = "inspect";
  }
  return {
    messages(messages: readonly Message[]) {
      if (!omitted.size) return messages;
      // Pi orders results after their assistant and fills in missing ones.
      // Follow that pairing even when a steer intervenes in the raw entries.
      let skipResults = false;
      return messages.filter(message => {
        if (message.role === "toolResult") return !skipResults;
        const skip = omitted.has(message);
        if (message.role === "assistant") skipResults = skip;
        return !skip;
      });
    },
    entries: (input: readonly EntryRecord[]) => entries.size ? input.filter(e => !entries.has(e)) : input,
  };
}
