/**
 * Dreaming's consolidation of `/workspace/MEMORY.md`, without runtime imports: `agent-engine.ts` runs it over pi's
 * entry pages, and `scripts/memory-eval.mjs` runs the same prompts and chunking to evaluate it.
 *
 * A dream folds the history it has not seen yet into MEMORY.md, a chunk at a time, oldest first: each request gets
 * the current file and one chunk of verbatim messages and answers the whole updated file. Before, a dream read only
 * the newest 100 messages and the last compaction summary, so what compaction removed never reached MEMORY.md.
 */

export const DREAM_SYSTEM_PROMPT = `You maintain an AI agent's long-term memory file, /workspace/MEMORY.md. The agent reads it in later conversations, after older turns have left its context.

You get the current file and the next part of the conversation history, oldest first, each message with its date. Fold that part into the file and answer with the complete updated file, Markdown only, no preamble.

Keep what will matter later:
- facts about the user and their world: names, people, pets, places, jobs, possessions, numbers, amounts, dates of events
- preferences, habits, opinions, plans and commitments, with when they were stated
- what the agent did or recommended that the user may ask about again
- decisions, lessons and project or repository knowledge

Rules:
- Be specific: exact names, numbers and dates (write absolute dates, e.g. 2023-05-20), not vague summaries.
- When a fact changes, keep the newest value and note the earlier one with its date ("lives in Lisbon since 2023-05; before: Porto").
- Keep everything still true from the current file unless the new history contradicts it.
- Organize by topic with short bullet points. Skip small talk and generic content the user can find anywhere.`;

/** One message as the dream reads it. */
export interface DreamItem {
  seq: number;
  role: "user" | "assistant" | "tool";
  createdAt: number;
  text: string;
  toolName?: string;
}

/** Longest stretch of one message kept for the dream (tool results shorter: they are mostly re-readable data). */
export const DREAM_ITEM_CHARS = { user: 8_000, assistant: 6_000, tool: 2_000 } as const;

export function dreamItemLine(item: DreamItem): string {
  const max = DREAM_ITEM_CHARS[item.role];
  const body = item.text.length > max ? `${item.text.slice(0, max)} [… ${item.text.length - max} more characters]` : item.text;
  const date = item.createdAt > 0 ? new Date(item.createdAt).toISOString().slice(0, 16).replace("T", " ") : "unknown date";
  const who = item.role === "tool" ? `tool ${item.toolName ?? ""}`.trim() : item.role;
  return `[${date}] ${who}: ${body}`;
}

/** Splits lines into chunks of at most `budgetChars` (a single longer line goes alone). */
export function dreamChunks(lines: readonly string[], budgetChars: number): string[][] {
  const chunks: string[][] = [];
  let cur: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (cur.length > 0 && used + line.length + 2 > budgetChars) {
      chunks.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(line);
    used += line.length + 2;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/** Characters of history per request: what the model's window holds after the file, the prompt and the answer. */
export function dreamChunkBudgetChars(model: { contextWindow: number; maxTokens: number }, memoryChars: number): number {
  const answerTokens = Math.min(model.maxTokens, 16_000);
  const inputTokens = Math.max(8_000, model.contextWindow - answerTokens - 4_000);
  // 3 characters per token, at most 360K characters of history per request (about 120K tokens).
  return Math.max(16_000, Math.min(360_000, inputTokens * 3 - memoryChars * 2));
}

export function dreamUserPrompt(existingMemory: string, chunk: readonly string[], part: number, parts: number, more: boolean): string {
  return [
    existingMemory.trim() ? `Current /workspace/MEMORY.md:\n<memory>\n${existingMemory.trim()}\n</memory>` : "There is no MEMORY.md yet.",
    `Conversation history, part ${part} of ${parts}${more ? " in this pass (more follows in a later pass)" : ""}:\n<history>\n${chunk.join("\n\n")}\n</history>`,
    "Answer with the complete updated MEMORY.md.",
  ].join("\n\n");
}

/** Strips a fence the model may wrap the file in. */
export function cleanMemoryDoc(text: string): string {
  const t = text.trim();
  const fenced = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(t);
  return (fenced ? fenced[1]! : t).trim();
}

/** Maximum number of chunked model calls per dream pass. */
export const DREAM_MAX_CHUNKS = 8;

/** System prompt for a dream job consolidating inputs into a core memory store. */
export function dreamMemoryStoreSystemPrompt(instructions?: string | null): string {
  const base = `You consolidate notes and past conversation transcripts into a clean, organized long-term memory document for a memory store.

You receive the current consolidated memory document (if any) and the next chunk of source material (existing memories and/or conversation turns). Merge, deduplicate, resolve contradictions (keeping the newest fact and noting earlier values with dates), and answer with the complete updated Markdown document — no preamble.

Keep what will matter later:
- specific facts, names, numbers, amounts, and absolute dates
- user preferences, decisions, commitments, and lessons learned
- project or repository knowledge

Skip small talk, redundant drafts, and secrets.`;
  const extra = typeof instructions === "string" && instructions.trim() ? `\n\nAdditional instructions:\n${instructions.trim()}` : "";
  return `${base}${extra}`;
}

export function dreamMemoryStoreUserPrompt(
  existingMemory: string,
  chunk: readonly string[],
  part: number,
  parts: number,
  more: boolean,
): string {
  return [
    existingMemory.trim()
      ? `Current consolidated memory:\n<memory>\n${existingMemory.trim()}\n</memory>`
      : "There is no consolidated memory yet.",
    `Source material, part ${part} of ${parts}${more ? " (truncated at pass limit)" : ""}:\n<sources>\n${chunk.join("\n\n")}\n</sources>`,
    "Answer with the complete updated consolidated Markdown memory document.",
  ].join("\n\n");
}

/** The system prompt line telling the agent its memory file exists (constant text: prompt-cache stable). */
export const MEMORY_FILE_PROMPT_LINE =
  "Long-term memory: /workspace/MEMORY.md holds notes consolidated from your earlier conversations. Read it when the user refers to past conversations or facts you do not see in context.";
