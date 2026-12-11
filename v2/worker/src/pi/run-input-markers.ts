import type { Message } from "@earendil-works/pi-ai";

/**
 * Prefixes of synthetic user inputs camelRun appends to continue a run (length limit continuations, structured-output
 * finalization, schema corrections, outcome grader revisions). Kept in a leaf module so every grader and stream helper
 * can step over or recognize them without import cycles.
 */
export const LENGTH_CONTINUATION_MARKER = "[output limit]";
export const STRUCTURED_OUTPUT_MARKER = "[structured output]";
export const CORRECTION_MARKER = "[output grader]";
export const OUTCOME_MARKER = "[outcome grader]";

/** Leading text of a user message, stopping once `minChars` characters are collected (zero array allocations). */
export function userMessagePrefix(message: Message | undefined, minChars?: number): string | null {
  if (message?.role !== "user") return null;
  if (typeof message.content === "string") return message.content;
  let out = "";
  for (const part of message.content) {
    if (part.type !== "text") continue;
    out += part.text;
    if (minChars !== undefined && out.length >= minChars) return out;
  }
  return out;
}
