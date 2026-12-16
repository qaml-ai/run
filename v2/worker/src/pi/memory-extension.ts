/**
 * Agent-loop memory store tools (`memory_list`, `memory_read`, `memory_write`, `memory_delete`).
 *
 * Enabled automatically whenever an agent has `memoryStores` attached in its `AgentConfig` (`workflow-guards.ts`).
 * Calls the core memory store primitive (`v2/worker/src/memory-stores.ts`) directly, respecting each binding's
 * `read_only` / `read_write` access mode and recording writes with the agent's session actor.
 */
import { defineExtension, defineTool, section, type Extension, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  deleteMemory,
  deleteMemoryByPath,
  getMemory,
  getMemoryByPath,
  listMemoriesByPath,
  MemoryStoreError,
  upsertMemoryByPath,
  type CoreMemory,
  type CoreMemoryPrefix,
  type MemoryCtx,
  type MemoryMountMutation,
} from "../memory-stores.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { AgentMemoryStoreBinding, Env } from "../types.ts";

export interface CamelRunMemoryExtensionOptions {
  env: Env;
  getBindings(): AgentMemoryStoreBinding[];
  getContext(): { tenantId: string; agentId: string; sessionId?: string };
  promptLine(): boolean;
  /** Optional hook to keep mounted workspace directories synchronized with direct tool mutations. */
  onMemoryMutation?(mutation: MemoryMountMutation): Promise<void>;
}

function resolveBinding(bindings: readonly AgentMemoryStoreBinding[], requestedStoreId?: string): AgentMemoryStoreBinding {
  if (bindings.length === 0) {
    throw new Error("No memory stores are attached to this agent.");
  }
  const id = typeof requestedStoreId === "string" && requestedStoreId.trim() ? requestedStoreId.trim() : undefined;
  if (!id) {
    if (bindings.length === 1) return bindings[0]!;
    throw new Error(`Multiple memory stores are attached (${bindings.map((b) => b.storeId).join(", ")}); specify storeId.`);
  }
  const match = bindings.find((b) => b.storeId === id);
  if (!match) {
    throw new Error(`Memory store '${id}' is not attached to this agent. Attached: ${bindings.map((b) => b.storeId).join(", ")}.`);
  }
  return match;
}

function makeCtx(options: CamelRunMemoryExtensionOptions): { ctx: MemoryCtx; agentId: string; sessionId: string } {
  const { tenantId, agentId, sessionId } = options.getContext();
  return {
    agentId,
    sessionId: sessionId ?? agentId,
    ctx: { env: options.env, tenantId, tenant: getTenantStub(options.env, tenantId) },
  };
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
    if (err instanceof MemoryStoreError) throw new Error(err.message);
    throw err;
  }
}

export function createCamelRunMemoryExtension(options: CamelRunMemoryExtensionOptions): Extension {
  const listTool = defineTool({
    structuredOutputSchema: unknown(),
    name: "memory_list",
    description:
      "List memories stored in an attached memory store (paths, ids, revisions, sizes, updatedAt). Omit storeId when only one store is attached.",
    parameters: obj(
      {
        storeId: opt(str({ description: "Attached memory store id (optional if only one store is attached)" })),
        prefix: opt(str({ description: "Optional directory prefix to list under, e.g. '/prefs/'" })),
        limit: opt(num({ description: "Maximum number of entries to return (1-100, default 50)" })),
      },
      { open: true },
    ),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as { storeId?: string; prefix?: string; limit?: number };
      return runTool(async () => {
        const binding = resolveBinding(options.getBindings(), args.storeId);
        const { ctx } = makeCtx(options);
        let pathPrefix: string | undefined;
        if (typeof args.prefix === "string" && args.prefix.trim()) {
          const p = args.prefix.trim().startsWith("/") ? args.prefix.trim() : `/${args.prefix.trim()}`;
          pathPrefix = p.endsWith("/") ? p : `${p}/`;
        }
        const limit = typeof args.limit === "number" && Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 50;
        const out = await listMemoriesByPath(ctx, binding.storeId, { limit, pathPrefix, includeContent: false });
        return {
          storeId: binding.storeId,
          access: binding.access,
          memories: out.items
            .filter((i): i is CoreMemory => !(i as CoreMemoryPrefix).prefix)
            .map((m) => ({
              id: m.id,
              path: m.path,
              revision: m.revision,
              contentSizeBytes: m.contentSizeBytes,
              updatedAt: m.updatedAt,
            })),
          hasMore: out.nextPage !== null,
        };
      });
    },
  });

  const readTool = defineTool({
    structuredOutputSchema: unknown(),
    name: "memory_read",
    description:
      "Read a memory's full UTF-8 content and revision metadata from an attached memory store, by path or memoryId.",
    parameters: obj(
      {
        storeId: opt(str({ description: "Attached memory store id (optional if only one store is attached)" })),
        path: opt(str({ description: "Memory path, e.g. '/prefs/theme.md'" })),
        memoryId: opt(str({ description: "Memory id (alternative to path)" })),
      },
      { open: true },
    ),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as { storeId?: string; path?: string; memoryId?: string };
      return runTool(async () => {
        const binding = resolveBinding(options.getBindings(), args.storeId);
        const { ctx } = makeCtx(options);
        let mem: CoreMemory | null = null;
        if (typeof args.memoryId === "string" && args.memoryId.trim()) {
          mem = await getMemory(ctx, binding.storeId, args.memoryId.trim(), true);
        } else if (typeof args.path === "string" && args.path.trim()) {
          mem = await getMemoryByPath(ctx, binding.storeId, args.path.trim(), true);
        } else {
          throw new Error("Provide either 'path' or 'memoryId'.");
        }
        if (!mem) {
          return { found: false, storeId: binding.storeId, path: args.path ?? null };
        }
        return {
          found: true,
          id: mem.id,
          storeId: mem.storeId,
          path: mem.path,
          revision: mem.revision,
          contentSha256: mem.contentSha256,
          content: mem.content,
          updatedAt: mem.updatedAt,
        };
      });
    },
  });

  const writeTool = defineTool({
    structuredOutputSchema: unknown(),
    name: "memory_write",
    description:
      "Create or update a UTF-8 memory note at a path in a read_write attached memory store. Pass expectedRevision for optimistic concurrency.",
    parameters: obj(
      {
        storeId: opt(str({ description: "Attached memory store id (optional if only one store is attached)" })),
        path: str({ description: "Memory path, e.g. '/notes/project.md'" }),
        content: str({ description: "Full UTF-8 text content of the memory (at most 256 KiB)" }),
        expectedRevision: opt(num({ description: "Optional optimistic-concurrency revision check" })),
      },
      { open: true },
    ),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as { storeId?: string; path?: string; content?: string; expectedRevision?: number };
      return runTool(async () => {
        const binding = resolveBinding(options.getBindings(), args.storeId);
        if (binding.access === "read_only") {
          throw new Error(`Memory store '${binding.storeId}' is attached read_only and cannot be written.`);
        }
        const { ctx, sessionId } = makeCtx(options);
        const out = await upsertMemoryByPath(
          ctx,
          binding.storeId,
          {
            path: args.path,
            content: args.content,
            ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
          },
          { type: "session_actor", session_id: sessionId },
        );
        await options.onMemoryMutation?.({
          storeId: binding.storeId,
          op: "write",
          path: out.memory.path,
          content: typeof args.content === "string" ? args.content : "",
        });
        return {
          created: out.created,
          id: out.memory.id,
          storeId: out.memory.storeId,
          path: out.memory.path,
          revision: out.memory.revision,
          contentSha256: out.memory.contentSha256,
          updatedAt: out.memory.updatedAt,
        };
      });
    },
  });

  const deleteTool = defineTool({
    structuredOutputSchema: unknown(),
    name: "memory_delete",
    description: "Delete a memory from a read_write attached memory store, by path or memoryId.",
    parameters: obj(
      {
        storeId: opt(str({ description: "Attached memory store id (optional if only one store is attached)" })),
        path: opt(str({ description: "Memory path to delete" })),
        memoryId: opt(str({ description: "Memory id to delete (alternative to path)" })),
        expectedRevision: opt(num({ description: "Optional optimistic-concurrency revision check" })),
      },
      { open: true },
    ),
    async execute(raw: unknown) {
      const args = (raw ?? {}) as { storeId?: string; path?: string; memoryId?: string; expectedRevision?: number };
      return runTool(async () => {
        const binding = resolveBinding(options.getBindings(), args.storeId);
        if (binding.access === "read_only") {
          throw new Error(`Memory store '${binding.storeId}' is attached read_only and cannot be modified.`);
        }
        const { ctx, sessionId } = makeCtx(options);
        const actor = { type: "session_actor" as const, session_id: sessionId };
        const opts = args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {};
        if (typeof args.memoryId === "string" && args.memoryId.trim()) {
          const out = await deleteMemory(ctx, binding.storeId, args.memoryId.trim(), opts, actor);
          if (out.path) {
            await options.onMemoryMutation?.({ storeId: binding.storeId, op: "delete", path: out.path });
          }
          return { deleted: true, id: out.id, storeId: binding.storeId };
        }
        if (typeof args.path === "string" && args.path.trim()) {
          const out = await deleteMemoryByPath(ctx, binding.storeId, args.path.trim(), opts, actor);
          await options.onMemoryMutation?.({ storeId: binding.storeId, op: "delete", path: out.path });
          return { deleted: true, id: out.id, path: out.path, storeId: binding.storeId };
        }
        throw new Error("Provide either 'path' or 'memoryId'.");
      });
    },
  });

  return defineExtension({
    name: "camelrun-memory",
    namespace: { name: "memory", description: "Read and write persistent notes in attached memory stores" },
    tools: [
      listTool as ToolRegistration,
      readTool as ToolRegistration,
      writeTool as ToolRegistration,
      deleteTool as ToolRegistration,
    ],
    sections: [
      section(
        "memory_stores",
        async () => {
          if (!options.promptLine()) return undefined;
          const bindings = options.getBindings();
          if (bindings.length === 0) return undefined;
          const lines = bindings.map((b) => {
            const parts = [`- ${b.storeId} (${b.access})`];
            if (b.instructions) parts.push(`  Instructions: ${b.instructions}`);
            return parts.join("\n");
          });
          return [
            "Memory stores are attached to this agent. Use memory_list, memory_read, memory_write, and memory_delete to read and maintain persistent notes across sessions. Never store secrets in memory stores.",
            ...lines,
          ].join("\n");
        },
        { tag: false },
      ),
    ],
  });
}
