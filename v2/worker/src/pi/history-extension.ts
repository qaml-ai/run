/**
 * The unified history tools: `history_search`, `history_read` and `history_list` over this agent's full transcript
 * (`history-core.ts`) and any attached core history stores (`history-stores.ts`).
 *
 * Enabled for every agent unless opted out via `history: { enabled: false }` (or automatically enabled whenever
 * `historyStores` are attached; see `workflow-guards.ts`).
 */
import { defineExtension, defineTool, section, type Extension, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  HistoryStoreError,
  listHistoryStoreMembers,
  readHistoryStoreAgent,
  searchHistoryStore,
  type CrossSessionSearchHit,
  type HistoryCtx,
} from "../history-stores.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { AgentHistoryStoreBinding, Env } from "../types.ts";
import {
  HISTORY_PROMPT_LINE,
  HISTORY_TOOLS,
  historyList,
  historyRead,
  historySearch,
  historySearchStructured,
  HistoryToolError,
  isoDate,
  type HistoryCoverage,
  type HistoryDocReader,
  type HistorySearchHit,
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
  /** Optional cross-session history store context (supplied by AgentDO). */
  env?: Env;
  getHistoryStores?: () => AgentHistoryStoreBinding[];
  getContext?: () => { tenantId: string; agentId: string };
}

type Params = Record<string, { type: string; optional?: boolean; description: string }>;
type HistoryScope = "self" | "stores" | "all";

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
    // An invalid argument or missing store is the model's to fix: reported as tool error, never swallowed.
    if (err instanceof HistoryToolError || err instanceof HistoryStoreError) throw new Error(err.message);
    throw err;
  }
}

function trimStr(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function parseScope(raw: unknown, hasStoreId: boolean): HistoryScope {
  const s = trimStr(raw);
  if (!s) return hasStoreId ? "stores" : "self";
  if (s === "self" || s === "stores" || s === "all") return s;
  throw new HistoryToolError("`scope` must be 'self', 'stores', or 'all'");
}

function resolveTargetBindings(
  attached: readonly AgentHistoryStoreBinding[],
  requestedStoreId?: string,
): AgentHistoryStoreBinding[] {
  if (attached.length === 0) {
    throw new HistoryToolError("No history stores are attached to this agent.");
  }
  if (!requestedStoreId) return [...attached];
  const found = attached.find((b) => b.storeId === requestedStoreId);
  if (!found) {
    throw new HistoryToolError(
      `History store '${requestedStoreId}' is not attached to this agent. Attached: ${attached.map((b) => b.storeId).join(", ")}.`,
    );
  }
  return [found];
}

function makeStoreCtx(options: CamelRunHistoryExtensionOptions): { ctx: HistoryCtx; agentId: string } {
  if (!options.env || !options.getContext) {
    throw new HistoryToolError("History store access is not configured for this agent.");
  }
  const { tenantId, agentId } = options.getContext();
  return {
    agentId,
    ctx: { env: options.env, tenantId, tenant: getTenantStub(options.env, tenantId) },
  };
}

function formatCoverageNote(coverage: HistoryCoverage): string {
  return coverage.scannedThrough < coverage.newest
    ? `(Note: history index covers through position ${coverage.scannedThrough} of ${coverage.newest}; newer turns are still being indexed.)\n`
    : "";
}

function clampLimit(raw: unknown, def: number, min: number, max: number): number {
  if (raw === undefined || raw === null) return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new HistoryToolError("`limit` must be a number");
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function createCamelRunHistoryExtension(options: CamelRunHistoryExtensionOptions): Extension {
  const search = defineTool({
    name: "history_search",
    description:
      `${HISTORY_TOOLS.history_search.description} ` +
      "When history stores are attached, pass scope='stores' or storeId to search other agents/sessions in those stores " +
      "(excludes this agent by default to avoid echoing the current session), or scope='all' to search both this agent and attached stores together.",
    parameters: schemaOf({
      ...HISTORY_TOOLS.history_search.parameters,
      scope: {
        type: "string",
        optional: true,
        description:
          "Search scope: 'self' (this agent only; default when storeId is omitted), 'stores' (other agents/sessions in attached history stores, excluding this agent by default; default when storeId is given), or 'all' (both this agent and attached stores).",
      },
      storeId: {
        type: "string",
        optional: true,
        description: "Optional attached history store id (hist_...) to search. Implies scope 'stores' unless scope 'all' is also given.",
      },
    }),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as Record<string, unknown>;
      return run(async () => {
        const storeId = trimStr(args.storeId ?? args.store_id);
        const scope = parseScope(args.scope, Boolean(storeId));
        if (scope === "self") {
          const { sql, read, coverage } = await options.prepare();
          return historySearch(sql, args, read, coverage);
        }

        const query = typeof args.query === "string" ? args.query : "";
        const limit = clampLimit(args.limit, 10, 1, 30);
        const role = trimStr(args.role);
        const after = trimStr(args.after);
        const before = trimStr(args.before);

        const attached = options.getHistoryStores?.() ?? [];
        const targets = scope === "stores" || storeId ? resolveTargetBindings(attached, storeId) : attached;

        const storeHits: CrossSessionSearchHit[] = [];
        let searchedAgents = 0;
        if (targets.length > 0) {
          const { ctx, agentId } = makeStoreCtx(options);
          for (const b of targets) {
            const out = await searchHistoryStore(ctx, b.storeId, {
              query,
              limit,
              ...(role ? { role } : {}),
              ...(after ? { after } : {}),
              ...(before ? { before } : {}),
              // Exclude this agent from store fan-out: `stores` searches other sessions, and `all` reads self locally to avoid duplicates.
              excludeAgentId: agentId,
            });
            storeHits.push(...out.hits);
            searchedAgents += out.searchedAgents;
          }
        }

        if (scope === "stores") {
          storeHits.sort((a, b) => a.score - b.score || b.createdAt - a.createdAt);
          const top = storeHits.slice(0, limit);
          const names = targets.map((t) => t.storeId).join(", ");
          if (top.length === 0) {
            return `No messages match ${JSON.stringify(query)} across ${searchedAgents} agent${searchedAgents === 1 ? "" : "s"} in ${names}.`;
          }
          const lines = top.map(
            (h, i) =>
              `${i + 1}. store ${h.storeId} · agent ${h.agentId} · position ${h.position} · ${h.role} · ${isoDate(h.createdAt)} · run ${h.runId ?? "none"}\n   ${h.snippet}`,
          );
          return `${top.length} result${top.length === 1 ? "" : "s"} for ${JSON.stringify(query)} across ${searchedAgents} agent${searchedAgents === 1 ? "" : "s"} in ${names}, best first (use history_read with storeId, agentId and position for full turns):\n${lines.join("\n")}`;
        }

        // scope === "all": merge local self hits and cross-session store hits by BM25 score.
        const { sql, read, coverage } = await options.prepare();
        const selfRes = await historySearchStructured(sql, args, read, coverage);
        type CombinedHit =
          | ({ source: "self" } & HistorySearchHit)
          | ({ source: "store" } & CrossSessionSearchHit);
        const combined: CombinedHit[] = [
          ...selfRes.hits.map((h) => ({ source: "self" as const, ...h })),
          ...storeHits.map((h) => ({ source: "store" as const, ...h })),
        ];
        combined.sort((a, b) => a.score - b.score || b.createdAt - a.createdAt);
        const top = combined.slice(0, limit);
        const head = formatCoverageNote(coverage);
        if (top.length === 0) {
          return `${head}No messages match ${JSON.stringify(query)} in this agent or attached history stores.`;
        }
        const lines = top.map((h, i) =>
          h.source === "self"
            ? `${i + 1}. self · position ${h.position} · ${h.role} · ${isoDate(h.createdAt)} · run ${h.runId ?? "none"}\n   ${h.snippet}`
            : `${i + 1}. store ${h.storeId} · agent ${h.agentId} · position ${h.position} · ${h.role} · ${isoDate(h.createdAt)} · run ${h.runId ?? "none"}\n   ${h.snippet}`,
        );
        return `${head}${top.length} result${top.length === 1 ? "" : "s"} for ${JSON.stringify(query)} across self and ${searchedAgents} store agent${searchedAgents === 1 ? "" : "s"}, best first:\n${lines.join("\n")}`;
      });
    },
  });

  const read = defineTool({
    name: "history_read",
    description:
      `${HISTORY_TOOLS.history_read.description} ` +
      "Pass agentId (and optionally storeId) from a cross-session history_search or history_list result to read turns from another agent in an attached history store.",
    parameters: schemaOf({
      ...HISTORY_TOOLS.history_read.parameters,
      storeId: {
        type: "string",
        optional: true,
        description: "Attached history store id (hist_...) when reading another agent's transcript.",
      },
      agentId: {
        type: "string",
        optional: true,
        description: "Member agent id from history_search or history_list; omit to read this agent's own history.",
      },
    }),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as Record<string, unknown>;
      return run(async () => {
        const storeId = trimStr(args.storeId ?? args.store_id);
        const targetAgentId = trimStr(args.agentId ?? args.agent_id);
        const selfAgentId = options.getContext?.().agentId;
        if (!storeId && (!targetAgentId || targetAgentId === selfAgentId)) {
          const { sql, read: reader, coverage } = await options.prepare();
          return historyRead(sql, args, reader, coverage);
        }
        if (!targetAgentId) {
          throw new HistoryToolError("Give `agentId` when reading from an attached history store (find it with history_search or history_list).");
        }
        const targets = resolveTargetBindings(options.getHistoryStores?.() ?? [], storeId);
        const { ctx } = makeStoreCtx(options);
        const runId = trimStr(args.run_id ?? args.runId);
        const position = typeof args.position === "number" ? args.position : undefined;
        const before = typeof args.before === "number" ? args.before : undefined;
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        const maxCharsPerMessage =
          typeof args.max_chars_per_message === "number"
            ? args.max_chars_per_message
            : typeof args.maxCharsPerMessage === "number"
              ? args.maxCharsPerMessage
              : undefined;

        let lastErr: unknown = null;
        for (const b of targets) {
          try {
            const out = await readHistoryStoreAgent(ctx, b.storeId, targetAgentId, {
              ...(position !== undefined ? { position } : {}),
              ...(runId ? { runId } : {}),
              ...(before !== undefined ? { before } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(maxCharsPerMessage !== undefined ? { maxCharsPerMessage } : {}),
            });
            return `Store ${b.storeId} · agent ${out.agentId} (${out.agentKey}):\n${out.text}`;
          } catch (err) {
            if (err instanceof HistoryStoreError && err.kind === "not_found") {
              lastErr = err;
              continue;
            }
            throw err;
          }
        }
        throw lastErr ?? new HistoryToolError(`Agent '${targetAgentId}' was not found in attached history stores.`);
      });
    },
  });

  const list = defineTool({
    name: "history_list",
    description:
      `${HISTORY_TOOLS.history_list.description} ` +
      "Pass scope='stores' or storeId to list attached history stores and their member agents, or scope='all' to list both.",
    parameters: schemaOf({
      ...HISTORY_TOOLS.history_list.parameters,
      scope: {
        type: "string",
        optional: true,
        description:
          "List scope: 'self' (this agent's runs; default when storeId is omitted), 'stores' (attached history stores and member agents; default when storeId is given), or 'all' (both).",
      },
      storeId: {
        type: "string",
        optional: true,
        description: "Optional attached history store id (hist_...) to list members for. Implies scope 'stores' unless scope 'all' is also given.",
      },
    }),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as Record<string, unknown>;
      return run(async () => {
        const storeId = trimStr(args.storeId ?? args.store_id);
        const scope = parseScope(args.scope, Boolean(storeId));
        if (scope === "self") {
          const { sql, coverage } = await options.prepare();
          return historyList(sql, args, coverage);
        }

        const attached = options.getHistoryStores?.() ?? [];
        const targets = scope === "stores" || storeId ? resolveTargetBindings(attached, storeId) : attached;
        const limit = clampLimit(args.limit, 30, 1, 100);

        const formatStores = async (): Promise<string> => {
          if (targets.length === 0) return "No history stores are attached to this agent.";
          const { ctx } = makeStoreCtx(options);
          const lines: string[] = [`Attached history stores (${targets.length}):`];
          for (const b of targets) {
            const { members } = await listHistoryStoreMembers(ctx, b.storeId, { limit, order: "desc" });
            lines.push(`- store ${b.storeId} (${b.access}) · ${members.length} member${members.length === 1 ? "" : "s"}`);
            for (const m of members) {
              const attachedDate = isoDate(Date.parse(m.attachedAt));
              lines.push(`  - agent ${m.agentId} (${m.agentKey}) · attached ${attachedDate}`);
            }
          }
          return lines.join("\n");
        };

        if (scope === "stores") return formatStores();
        const { sql, coverage } = await options.prepare();
        return `${historyList(sql, args, coverage)}\n\n${await formatStores()}`;
      });
    },
  });

  return defineExtension({
    name: "camelrun-history",
    namespace: { name: "history", description: "Search and read conversation history across this agent and attached history stores" },
    tools: [search as ToolRegistration, read as ToolRegistration, list as ToolRegistration],
    sections: [
      section(
        "history",
        async () => {
          if (!options.promptLine()) return undefined;
          const stores = options.getHistoryStores?.() ?? [];
          if (stores.length === 0) return HISTORY_PROMPT_LINE;
          const listText = stores.map((s) => `${s.storeId} (${s.access})`).join(", ");
          return (
            `${HISTORY_PROMPT_LINE}\n` +
            `Attached history stores: ${listText}. Pass scope="stores" (excludes this agent by default) or scope="all" (or a storeId) to history_search, history_read, and history_list to recall turns from other sessions.`
          );
        },
        { tag: false },
      ),
    ],
  });
}
