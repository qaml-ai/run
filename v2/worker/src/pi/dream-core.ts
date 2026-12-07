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

/** Chunks (model requests) one dream pass folds at most (wall-clock bound per pass; remaining work resumes from watermark). */
export const DREAM_MAX_CHUNKS = 8;

/** Strips a fence the model may wrap the file in. */
export function cleanMemoryDoc(text: string): string {
  const t = text.trim();
  const fenced = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(t);
  return (fenced ? fenced[1]! : t).trim();
}

/** The system prompt line telling the agent its memory file exists (constant text: prompt-cache stable). */
export const MEMORY_FILE_PROMPT_LINE =
  "Long-term memory: /workspace/MEMORY.md holds notes consolidated from your earlier conversations. Read it when the user refers to past conversations or facts you do not see in context.";

/**
 * System prompt for unified memory-store dreaming. Supports both single-file `/MEMORY.md` consolidation
 * (plain Markdown response) and multi-file wiki/topic notes using explicit file markers.
 */
export function dreamStoreSystemPrompt(instructions?: string | null): string {
  const parts = [
    DREAM_SYSTEM_PROMPT,
    "You are consolidating into a persistent memory store where /MEMORY.md is the top-level preloaded summary/index file.",
    "When original session transcripts are provided alongside existing memory notes, verify existing notes against the transcripts and fix wrong, stale, or drifted facts.",
    "Output format:\n" +
      "- For single-file consolidation, reply with the complete updated /MEMORY.md as plain Markdown (no preamble).\n" +
      "- For multi-file organization (topic pages, wiki pages, linked index, gap-filling missing linked pages), emit one or more blocks:\n" +
      "  <!-- FILE: /MEMORY.md -->\n  ...content...\n  <!-- END FILE -->\n" +
      "  <!-- FILE: /topics/example.md -->\n  ...content...\n  <!-- END FILE -->\n" +
      "  <!-- DELETE: /stale/note.md -->\n" +
      "Keep /MEMORY.md concise and link to deeper topic pages when organizing multiple files.",
  ];
  if (instructions && instructions.trim()) {
    parts.push(`Additional consolidation instructions:\n${instructions.trim()}`);
  }
  return parts.join("\n\n");
}

export function dreamStoreUserPrompt(opts: {
  existingMemory: string;
  existingPaths?: readonly string[];
  chunk: readonly string[];
  part: number;
  parts: number;
  more: boolean;
}): string {
  const sections: string[] = [];
  if (opts.existingMemory.trim()) {
    sections.push(`Current /MEMORY.md:\n<memory>\n${opts.existingMemory.trim()}\n</memory>`);
  } else {
    sections.push("There is no /MEMORY.md yet.");
  }
  const otherPaths = (opts.existingPaths ?? []).filter((p) => p !== "/MEMORY.md");
  if (otherPaths.length > 0) {
    sections.push(`Other files currently in the memory store:\n${otherPaths.map((p) => `- ${p}`).join("\n")}`);
  }
  sections.push(
    `Inputs to consolidate, part ${opts.part} of ${opts.parts}${opts.more ? " in this pass (more follows in a later pass)" : ""}:\n<history>\n${opts.chunk.join("\n\n")}\n</history>`,
  );
  sections.push("Answer with the complete updated /MEMORY.md (or multi-file <!-- FILE: /path --> blocks).");
  return sections.join("\n\n");
}

export interface DreamBranchEdits {
  puts: Array<{ path: string; content: string }>;
  deletes: string[];
}

/**
 * Parses model output for a dream chunk: supports either structured multi-file markers
 * (`<!-- FILE: /path -->...<!-- END FILE -->` and `<!-- DELETE: /path -->`) or a plain Markdown document
 * updating `/MEMORY.md`.
 */
export function parseDreamBranchEdits(text: string): DreamBranchEdits {
  const fileRe = /<!--\s*FILE:\s*([^\n>]+?)\s*-->\s*\n?([\s\S]*?)<!--\s*END FILE\s*-->/g;
  const deleteRe = /<!--\s*DELETE:\s*([^\n>]+?)\s*-->/g;
  const puts: Array<{ path: string; content: string }> = [];
  const deletes: string[] = [];
  let matchedStructured = false;

  for (const m of text.matchAll(fileRe)) {
    matchedStructured = true;
    const rawPath = m[1]!.trim();
    const content = cleanMemoryDoc(m[2]!);
    if (rawPath && content) {
      puts.push({ path: rawPath.startsWith("/") ? rawPath : `/${rawPath}`, content: `${content}\n` });
    }
  }
  for (const m of text.matchAll(deleteRe)) {
    matchedStructured = true;
    const rawPath = m[1]!.trim();
    if (rawPath) deletes.push(rawPath.startsWith("/") ? rawPath : `/${rawPath}`);
  }

  if (matchedStructured) {
    return { puts, deletes };
  }

  const cleaned = cleanMemoryDoc(text);
  if (!cleaned) return { puts: [], deletes: [] };
  return { puts: [{ path: "/MEMORY.md", content: `${cleaned}\n` }], deletes: [] };
}

export function dreamConflictSystemPrompt(): string {
  return [
    "You are resolving a merge conflict on a memory store after a background consolidation pass.",
    "For each conflicting file you are given the common base version, the live main version (edits made while consolidation ran), and the dream branch version (consolidated notes).",
    "Combine both sides carefully: preserve new verified facts from live main AND consolidated insights from the dream branch, keeping the newest value when facts conflict and noting earlier values with dates when helpful.",
    "Reply with one <!-- FILE: /path --> ... <!-- END FILE --> block per conflicting path (or <!-- DELETE: /path --> if the merged result deletes the file). When there is only one conflicting path, you may also reply with plain Markdown.",
  ].join("\n\n");
}

export function dreamConflictUserPrompt(
  conflicts: ReadonlyArray<{ path: string; base: string | null; main: string | null; dream: string | null }>,
): string {
  return conflicts
    .map((c) => {
      const p = c.path.startsWith("/") ? c.path : `/${c.path}`;
      return [
        `### Conflict on ${p}`,
        `Base:\n<base>\n${c.base ?? "(file did not exist)"}\n</base>`,
        `Live main:\n<main>\n${c.main ?? "(deleted on main)"}\n</main>`,
        `Dream branch:\n<dream>\n${c.dream ?? "(deleted on dream branch)"}\n</dream>`,
      ].join("\n\n");
    })
    .join("\n\n---\n\n");
}

export function parseDreamConflictResolutions(
  text: string,
  expectedPaths: readonly string[],
): DreamBranchEdits {
  const parsed = parseDreamBranchEdits(text);
  const normalizedExpected = expectedPaths.map((p) => (p.startsWith("/") ? p : `/${p}`));
  // If only one file conflicted and the model returned plain Markdown (which parseDreamBranchEdits maps to /MEMORY.md),
  // redirect that single resolution to the actual conflicting path.
  if (
    normalizedExpected.length === 1 &&
    parsed.deletes.length === 0 &&
    parsed.puts.length === 1 &&
    parsed.puts[0]!.path === "/MEMORY.md" &&
    normalizedExpected[0] !== "/MEMORY.md" &&
    !/<!--\s*FILE:/i.test(text)
  ) {
    return { puts: [{ path: normalizedExpected[0]!, content: parsed.puts[0]!.content }], deletes: [] };
  }
  return parsed;
}
