/**
 * Agent-loop cross-session history store tools (`history_store_search`, `history_store_read`).
 *
 * Enabled automatically whenever an agent has `historyStores` attached in its `AgentConfig` (`workflow-guards.ts`).
 * Searches and reads transcripts across all agents/sessions attached to the store(s) via each AgentDO's FTS5 index.
 */
import { defineExtension, defineTool, section, type Extension, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  HistoryStoreError,
  readHistoryStoreAgent,
  searchHistoryStore,
  type CrossSessionSearchHit,
  type HistoryCtx,
} from "../history-stores.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";
import { HistoryToolError } from "./history-core.ts";

export interface CamelRunHistoryStoreExtensionOptions {
  env: Env;
  getStoreIds(): string[];
  getContext(): { tenantId: string; agentId: string };
  promptLine(): boolean;
}

function makeCtx(options: CamelRunHistoryStoreExtensionOptions): { ctx: HistoryCtx; agentId: string } {
  const { tenantId, agentId } = options.getContext();
  return {
    agentId,
    ctx: { env: options.env, tenantId, tenant: getTenantStub(options.env, tenantId) },
  };
}

function resolveTargetStoreIds(attached: readonly string[], requested?: string): string[] {
  if (attached.length === 0) throw new Error("No history stores are attached to this agent.");
  const id = typeof requested === "string" && requested.trim() ? requested.trim() : undefined;
  if (!id) return [...attached];
  if (!attached.includes(id)) {
    throw new Error(`History store '${id}' is not attached to this agent. Attached: ${attached.join(", ")}.`);
  }
  return [id];
}

function jsonResult(value: unknown): ToolExecutionResult {
  return {
    output: [{ type: "text", text: JSON.stringify(value) }],
    structuredOutput: JSON.parse(JSON.stringify(value)),
  };
}

async function runTool<T>(fn: () => Promise<T>): Promise<ToolExecutionResult> {
  try {
    return jsonResult(await fn());
  } catch (err) {
    if (err instanceof HistoryStoreError || err instanceof HistoryToolError) throw new Error(err.message);
    throw err;
  }
}

export function createCamelRunHistoryStoreExtension(options: CamelRunHistoryStoreExtensionOptions): Extension {
  const searchTool = defineTool({
    name: "history_store_search",
    description:
      "Full-text search across other sessions/agents in this agent's attached history store(s). Returns ranked snippets with storeId, agentId, position, role, and timestamp; follow up with history_store_read for full context.",
    parameters: obj(
      {
        query: str({ description: "Words or \"quoted phrases\" to search across past sessions" }),
        storeId: opt(str({ description: "Optional specific attached history store id (defaults to searching all attached stores)" })),
        limit: opt(num({ description: "Maximum number of hits to return (1-30, default 10)" })),
        role: opt(str({ description: "Filter by role: user, assistant, tool, or compaction" })),
        after: opt(str({ description: "Only messages at or after this ISO 8601 date" })),
        before: opt(str({ description: "Only messages before this ISO 8601 date" })),
      },
      { open: true },
    ),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as {
        query?: string;
        storeId?: string;
        limit?: number;
        role?: string;
        after?: string;
        before?: string;
      };
      return runTool(async () => {
        const storeIds = resolveTargetStoreIds(options.getStoreIds(), args.storeId);
        const { ctx, agentId } = makeCtx(options);
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(30, Math.floor(args.limit))) : 10;
        const hits: CrossSessionSearchHit[] = [];
        let searchedAgents = 0;
        let skippedAgents = 0;
        for (const sid of storeIds) {
          const out = await searchHistoryStore(ctx, sid, {
            query: args.query ?? "",
            limit,
            role: args.role,
            after: args.after,
            before: args.before,
            excludeAgentId: agentId,
          });
          hits.push(...out.hits);
          searchedAgents += out.searchedAgents;
          skippedAgents += out.skippedAgents;
        }
        hits.sort((a, b) => a.score - b.score || b.createdAt - a.createdAt);
        return {
          query: args.query ?? "",
          searchedAgents,
          skippedAgents,
          hits: hits.slice(0, limit),
        };
      });
    },
  });

  const readTool = defineTool({
    name: "history_store_read",
    description:
      "Read verbatim turns from a specific agent/session returned by history_store_search, around a position or runId.",
    parameters: obj(
      {
        agentId: str({ description: "The agentId returned in a history_store_search hit" }),
        storeId: opt(str({ description: "Attached history store id (optional when only one store is attached)" })),
        position: opt(num({ description: "Message position from history_store_search" })),
        runId: opt(str({ description: "Run id to read from its start" })),
        before: opt(num({ description: "Number of turns before position to include (default 3)" })),
        limit: opt(num({ description: "Maximum messages to return (default 12)" })),
      },
      { open: true },
    ),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as {
        agentId?: string;
        storeId?: string;
        position?: number;
        runId?: string;
        before?: number;
        limit?: number;
      };
      return runTool(async () => {
        const storeIds = resolveTargetStoreIds(options.getStoreIds(), args.storeId);
        const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
        if (!agentId) throw new Error("`agentId` is required.");
        const { ctx } = makeCtx(options);
        let lastErr: unknown = null;
        for (const sid of storeIds) {
          try {
            return await readHistoryStoreAgent(ctx, sid, agentId, {
              position: args.position,
              runId: args.runId,
              before: args.before,
              limit: args.limit,
            });
          } catch (err) {
            if (err instanceof HistoryStoreError && err.kind === "not_found") {
              lastErr = err;
              continue;
            }
            throw err;
          }
        }
        throw lastErr ?? new Error(`Agent '${agentId}' was not found in attached history stores.`);
      });
    },
  });

  return defineExtension({
    name: "camelrun-history-stores",
    namespace: { name: "history_stores", description: "Search and read transcripts across attached history stores" },
    tools: [searchTool as ToolRegistration, readTool as ToolRegistration],
    sections: [
      section(
        "history_stores",
        async () => {
          if (!options.promptLine()) return undefined;
          const ids = options.getStoreIds();
          if (ids.length === 0) return undefined;
          return `Cross-session history stores attached (${ids.join(", ")}). Use history_store_search and history_store_read to recall facts and decisions from earlier sessions in those stores.`;
        },
        { tag: false },
      ),
    ],
  });
}
