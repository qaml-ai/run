/**
 * The history tools: `history_search`, `history_read` and `history_list` over the agent's whole transcript
 * (`history-core.ts`), on for every agent unless `history: { enabled: false }` (`workflow-guards.ts`).
 */
import { defineExtension, defineTool, section, type Extension, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  HISTORY_PROMPT_LINE,
  HISTORY_TOOLS,
  historyList,
  historyRead,
  historySearch,
  HistoryToolError,
  type HistoryCoverage,
  type HistoryDocReader,
  type HistorySql,
} from "./history-core.ts";

export interface CamelRunHistoryExtensionOptions {
  /**
   * Whether the system prompt gets the history line: not when the agent opted out, nor for a facade agent, whose
   * system prompt goes out as its user wrote it (`sendsInstructionsVerbatim`); the tools' own descriptions remain.
   */
  promptLine(): boolean;
  /** Ensures the tables and indexes what is new (lazy backfill included); returns the index's coverage. */
  prepare(): Promise<{ sql: HistorySql; read: HistoryDocReader; coverage: HistoryCoverage }>;
}

type Params = Record<string, { type: string; optional?: boolean; description: string }>;

function schemaOf(params: Params): ReturnType<typeof obj> {
  const fields: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(params)) {
    const base = p.type === "number" ? num({ description: p.description }) : str({ description: p.description });
    fields[name] = p.optional ? opt(base as never) : base;
  }
  return obj(fields as never, { open: true });
}

function text(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: value }] };
}

async function run(fn: () => Promise<string> | string): Promise<ToolExecutionResult> {
  try {
    return text(await fn());
  } catch (err) {
    // An invalid argument is the model's to fix: said as the error result, never swallowed into an empty answer.
    if (err instanceof HistoryToolError) throw new Error(err.message);
    throw err;
  }
}

export function createCamelRunHistoryExtension(options: CamelRunHistoryExtensionOptions): Extension {
  const search = defineTool({
    name: "history_search",
    description: HISTORY_TOOLS.history_search.description,
    parameters: schemaOf(HISTORY_TOOLS.history_search.parameters),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as Record<string, unknown>;
      return run(async () => {
        const { sql, read, coverage } = await options.prepare();
        return historySearch(sql, args, read, coverage);
      });
    },
  });
  const read = defineTool({
    name: "history_read",
    description: HISTORY_TOOLS.history_read.description,
    parameters: schemaOf(HISTORY_TOOLS.history_read.parameters),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as Record<string, unknown>;
      return run(async () => {
        const { sql, read: reader, coverage } = await options.prepare();
        return historyRead(sql, args, reader, coverage);
      });
    },
  });
  const list = defineTool({
    name: "history_list",
    description: HISTORY_TOOLS.history_list.description,
    parameters: schemaOf(HISTORY_TOOLS.history_list.parameters),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as Record<string, unknown>;
      return run(async () => {
        const { sql, coverage } = await options.prepare();
        return historyList(sql, args, coverage);
      });
    },
  });
  return defineExtension({
    name: "camelrun-history",
    namespace: { name: "history", description: "Search and read this agent's full conversation history" },
    tools: [search as ToolRegistration, read as ToolRegistration, list as ToolRegistration],
    sections: [section("history", async () => (options.promptLine() ? HISTORY_PROMPT_LINE : undefined), { tag: false })],
  });
}
