/**
 * Hosted MCP tools for camelFS repo lifecycle/VCS (`repos_read`, `repos_write`), swarm list/delete
 * (`swarms_read`, `swarms_write`), and agent maintenance (`agent_maintenance_read`, `agent_maintenance_write`).
 * Thin adapters over shared core functions in `camelfs/repo-ops.ts`, `swarm/service.ts`, `agent-deletion.ts`,
 * `agent/import-history-input.ts`, and `AgentDO`, returning cursor-bounded JSON <= 40-48 KB.
 */
import { z } from "zod";
import { readAgentDeletionForTenant } from "./agent-deletion.ts";
import { normalizeImportHistoryInput } from "./agent/import-history-input.ts";
import { getAgentStub } from "./agent/shared.ts";
import { assertTenantScope } from "./auth.ts";
import type { CamelFsClient } from "./camelfs.ts";
import { hashObject } from "./camelfs/objects.ts";
import { lazy } from "./lib/lazy.ts";
import {
  diffRepo,
  forkRepo,
  getRepoHistory,
  getRepoWithRefs,
  leaseRepoRef,
  MCP_BLOB_UPLOAD_MAX_BYTES,
  readRepoFilesPage,
  restoreRepo,
  updateRepoRef,
  uploadRepoBlob,
  writeRepoBatch,
} from "./camelfs/repo-ops.ts";
import {
  boundJsonReply,
  MCP_REPOS_DEFAULT_MAX_BYTES,
  MCP_REPOS_MAX_READ_ALL_BYTES,
  parseOffsetCursor,
} from "./lib/mcp-repos-bound.ts";
import { publicRunRecord } from "./lib/redact.ts";
import { deleteSwarmFor, listSwarmsFor } from "./swarm/service.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;
type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
type RegisterFn = <S extends z.ZodRawShape>(
  name: string,
  title: string,
  description: string,
  inputSchema: z.ZodObject<S>,
  annotations: ToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>, extra: { signal: AbortSignal }) => Promise<unknown>,
  options: { scope: string | readonly string[]; disallowOAuth?: boolean; skipCap?: boolean },
) => void;

const utf8 = new TextEncoder();
const READ_ANN: ToolAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE_ANN: ToolAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const reposToolSchemas = lazy(() => ({
  reposRead: z.object({
    action: z.enum(["get", "history", "diff", "read_all", "list_tokens"]).describe("Operation"),
    repoId: z.string().min(1).describe("Repository ID"),
    ref: z.string().min(1).optional().describe("Branch ref for history"),
    at: z.string().min(1).optional().describe("Ref or commit for read_all"),
    from: z.string().min(1).optional().describe("Base ref/commit for diff"),
    to: z.string().min(1).optional().describe("Target ref/commit for diff (default defaultRef)"),
    path: z.string().optional().describe("Path filter for diff or read_all"),
    statOnly: z.boolean().optional().describe("Diff file stats without patches"),
    contextLines: z.number().int().min(0).max(20).optional().describe("Diff context lines (0-20)"),
    maxBytes: z.number().int().min(0).max(MCP_REPOS_MAX_READ_ALL_BYTES).optional().describe("Max bytes for diff or read_all"),
    includeRevoked: z.boolean().optional().describe("Include revoked tokens for list_tokens"),
    limit: z.number().int().min(1).max(100).optional().describe("Page size (1-100)"),
    cursor: z.string().optional().describe("Pagination cursor"),
  }),
  reposWrite: z.object({
    action: z.enum(["create", "delete", "fork", "refs", "lease", "restore", "write_batch", "upload_blob"]).describe("Operation"),
    repoId: z.string().min(1).optional().describe("Repository ID (required except for create)"),
    name: z.string().min(1).optional().describe("Repository name (create, fork)"),
    confirm: z.boolean().optional().describe("Required true for delete, restore, and refs delete"),
    sourceRef: z.string().min(1).optional().describe("Source ref for fork"),
    atCommit: z.string().min(1).optional().describe("Commit hash for fork"),
    shallow: z.boolean().optional().describe("Create a single-commit shallow fork"),
    ref: z.string().min(1).optional().describe("Target ref (refs/*)"),
    commit: z.string().min(1).optional().describe("Commit hash for refs update"),
    expectedCommit: z.string().min(1).optional().describe("CAS expected commit"),
    holder: z.string().min(1).optional().describe("Lease holder ID"),
    delete: z.boolean().optional().describe("Delete ref when action is refs"),
    ttlMs: z.number().int().positive().optional().describe("Lease TTL in ms"),
    release: z.boolean().optional().describe("Release lease"),
    targetCommit: z.string().min(1).optional().describe("Commit hash to restore"),
    author: z.string().min(1).optional().describe("Commit author for write_batch"),
    message: z.string().optional().describe("Commit message"),
    puts: z
      .array(
        z.object({
          path: z.string().min(1),
          content: z.string().optional(),
          base64: z.string().optional(),
          blob: z.string().optional(),
          mode: z.number().int().optional(),
        }),
      )
      .optional()
      .describe("Files to write for write_batch"),
    deletes: z.array(z.string().min(1)).optional().describe("Paths to delete for write_batch"),
    moves: z.array(z.object({ from: z.string().min(1), to: z.string().min(1) })).optional().describe("Paths to move for write_batch"),
    content: z.string().optional().describe("UTF-8 content for upload_blob"),
    base64: z.string().optional().describe("Base64 bytes for upload_blob"),
    hash: z.string().optional().describe("Optional expected sha256 object hash for upload_blob"),
  }),
  swarmsRead: z.object({
    action: z.enum(["list"]).optional().describe("Operation (default list)"),
    status: z.enum(["running", "completed", "failed", "cancelled"]).optional().describe("Filter by status"),
    limit: z.number().int().min(1).max(100).optional().describe("Swarms per page (1-100, default 25)"),
    cursor: z.string().optional().describe("Pagination cursor"),
  }),
  swarmsWrite: z.object({
    action: z.enum(["delete"]).describe("Operation"),
    swarmId: z.string().min(1).describe("Swarm ID (swm_... or swarm:swm_...)"),
    confirm: z.boolean().optional().describe("Must be true to delete the swarm"),
  }),
  agentMaintenanceRead: z.object({
    action: z.enum(["list_runs", "get_deletion"]).describe("Operation"),
    agent: z.string().min(1).describe("Agent key or id (agt_...)"),
    status: z.enum(["queued", "running", "input_required", "completed", "failed", "cancelled"]).optional().describe("Filter runs by status"),
    limit: z.number().int().min(1).max(64).optional().describe("Runs per page (1-64, default 25)"),
    cursor: z.string().optional().describe("Pagination cursor for list_runs"),
    detail: z.boolean().optional().describe("Return full run records instead of compact summaries (default false)"),
  }),
  agentMaintenanceWrite: z.object({
    action: z.enum(["ensure_repo", "compact", "reset_context", "import_history"]).describe("Operation"),
    agent: z.string().min(1).describe("Agent key or id (agt_...)"),
    confirm: z.boolean().optional().describe("Required true for reset_context and import_history"),
    summary: z.string().optional().describe("Custom summary for compact or reset_context"),
    keepLast: z.number().int().min(0).optional().describe("Recent entries to keep uncompacted"),
    messages: z.array(z.record(z.string(), z.unknown())).optional().describe("Stored messages for import_history"),
    append: z.boolean().optional().describe("Append to existing history instead of requiring empty history"),
    compaction: z
      .object({ id: z.string(), upToSeq: z.number(), summary: z.string(), createdAt: z.number() })
      .nullable()
      .optional()
      .describe("Compaction summary metadata for import_history"),
    appendFromAgentId: z.string().nullable().optional().describe("Source agent key or id to append history from"),
  }),
}));

export interface ReposSwarmsAgentToolDeps {
  env: Env;
  auth: AuthContext;
  tenantStub: TenantStub;
  cfs: CamelFsClient;
  register: RegisterFn;
}

function pickDefined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

function decodeBase64Strict(raw: string): Uint8Array {
  const clean = raw.replace(/\s+/g, "");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new ApiError(400, "invalid_request", "Invalid base64 payload");
  }
  try {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    throw new ApiError(400, "invalid_request", "Invalid base64 payload");
  }
}

export function registerReposSwarmsAgentTools(d: ReposSwarmsAgentToolDeps): void {
  const schemas = reposToolSchemas();

  // ---- CamelFS Repositories ----

  d.register(
    "repos_read",
    "Inspect camelFS repository",
    "Read camelFS repository state: get (metadata + refs), history (commit log), diff (ref/commit diff), read_all (paged files <=48KB), or list_tokens (token metadata; API key with repo:write only).",
    schemas.reposRead,
    READ_ANN,
    async (args) => {
      const repoId = args.repoId.trim();
      if (args.action === "list_tokens") {
        assertTenantScope(d.auth, "repo:write", { disallowOAuth: true });
        if (d.auth.kind !== "tenant") {
          throw new ApiError(403, "forbidden", "Only tenant API keys can list repository tokens");
        }
        const tokens = await d.tenantStub.listRepoTokens(repoId, { includeRevoked: Boolean(args.includeRevoked) });
        const offset = parseOffsetCursor(args.cursor);
        const pageLimit = Math.min(100, Math.max(1, args.limit ?? 50));
        const page = tokens.slice(offset, offset + pageLimit);
        const nextOffset = offset + page.length;
        return boundJsonReply(
          {
            repoId,
            total: tokens.length,
            offset,
            limit: pageLimit,
            returned: page.length,
            ...(nextOffset < tokens.length ? { nextCursor: String(nextOffset) } : {}),
            tokens: page,
          },
          { restHint: "Use cursor to page tokens" },
        );
      }

      const repo = await d.tenantStub.getRepo(repoId);
      switch (args.action) {
        case "get":
          return boundJsonReply(
            (await getRepoWithRefs(d.cfs, repo, d.auth)) as unknown as Record<string, unknown>,
            { restHint: "GET /v2/repos/<repoId>" },
          );
        case "history": {
          const offset = parseOffsetCursor(args.cursor);
          const pageLimit = Math.min(100, Math.max(1, args.limit ?? 20));
          const { commits } = await getRepoHistory(d.cfs, repo, {
            ref: args.ref,
            limit: Math.min(1000, offset + pageLimit + 1),
          });
          const slice = commits.slice(offset, offset + pageLimit);
          const hasMore = commits.length > offset + pageLimit;
          return boundJsonReply(
            {
              repoId: repo.repoId,
              ref: args.ref || repo.defaultRef,
              offset,
              limit: pageLimit,
              returned: slice.length,
              ...(hasMore ? { nextCursor: String(offset + slice.length) } : {}),
              commits: slice,
            },
            { restHint: "Use smaller limit or cursor" },
          );
        }
        case "diff": {
          const maxBytes = args.maxBytes !== undefined ? Math.min(MCP_REPOS_MAX_READ_ALL_BYTES, args.maxBytes) : 28_000;
          const res = await diffRepo(d.cfs, repo, {
            from: args.from,
            to: args.to,
            path: args.path,
            statOnly: args.statOnly,
            maxBytes,
            contextLines: args.contextLines,
          });
          return boundJsonReply(
            { repoId: repo.repoId, ...res },
            {
              maxBytes: Math.min(MCP_REPOS_MAX_READ_ALL_BYTES, Math.max(MCP_REPOS_DEFAULT_MAX_BYTES, maxBytes + 12_000)),
              restHint: "Use statOnly: true, path filter, or GET /v2/repos/<repoId>/diff",
            },
          );
        }
        case "read_all": {
          const page = await readRepoFilesPage(d.cfs, repo, {
            at: args.at,
            path: args.path,
            cursor: args.cursor,
            limit: args.limit,
            maxBytes: args.maxBytes,
          });
          return boundJsonReply(
            { repoId: repo.repoId, ...page },
            {
              maxBytes: Math.min(MCP_REPOS_MAX_READ_ALL_BYTES, Math.max(MCP_REPOS_DEFAULT_MAX_BYTES, args.maxBytes ?? MCP_REPOS_DEFAULT_MAX_BYTES)),
              restHint: "Use read_file with offset/limit or smaller maxBytes",
            },
          );
        }
      }
    },
    { scope: "repo:read", skipCap: true },
  );

  d.register(
    "repos_write",
    "Mutate camelFS repository",
    "Mutate camelFS repositories: create, delete (confirm: true), fork, refs (delete requires confirm: true), lease, restore (confirm: true), write_batch (puts/deletes/moves/blob refs), upload_blob (<=1MiB inline; larger via REST PUT /v2/repos/:repoId/blobs/:hash).",
    schemas.reposWrite,
    DESTRUCTIVE_ANN,
    async (args) => {
      if (args.action === "create") {
        return boundJsonReply((await d.tenantStub.createRepo({ name: args.name?.trim() || undefined })) as unknown as Record<string, unknown>);
      }
      const repoId = args.repoId?.trim();
      if (!repoId) throw new ApiError(400, "invalid_request", "`repoId` is required");

      if (args.action === "delete") {
        if (args.confirm !== true) {
          throw new ApiError(400, "confirmation_required", "Deleting a repository is permanent; pass confirm: true to proceed");
        }
        await d.tenantStub.deleteRepo(repoId);
        return { deleted: true, repoId };
      }

      const repo = await d.tenantStub.getRepo(repoId);
      switch (args.action) {
        case "fork":
          return boundJsonReply(
            (await forkRepo(d.auth, d.tenantStub, d.cfs, repo, {
              name: args.name,
              sourceRef: args.sourceRef,
              atCommit: args.atCommit,
              shallow: args.shallow,
            })) as unknown as Record<string, unknown>,
          );
        case "refs": {
          if (args.delete === true && args.confirm !== true) {
            throw new ApiError(400, "confirmation_required", "Deleting a ref is destructive; pass confirm: true to proceed");
          }
          const out = await updateRepoRef(d.auth, d.tenantStub, d.cfs, repo, {
            ref: args.ref,
            commit: args.commit,
            expectedCommit: args.expectedCommit,
            holder: args.holder,
            delete: args.delete,
          });
          return { repoId: repo.repoId, ...out };
        }
        case "lease": {
          const out = await leaseRepoRef(d.auth, d.cfs, repo, {
            ref: args.ref,
            holder: args.holder,
            ttlMs: args.ttlMs,
            release: args.release,
          });
          return { repoId: repo.repoId, ...out };
        }
        case "restore": {
          if (args.confirm !== true) {
            throw new ApiError(400, "confirmation_required", "Restoring a branch moves its tip; pass confirm: true to proceed");
          }
          const out = await restoreRepo(d.auth, d.tenantStub, d.cfs, repo, {
            ref: args.ref,
            targetCommit: args.targetCommit,
            expectedCommit: args.expectedCommit,
            holder: args.holder,
            message: args.message,
            eventSource: "mcp",
          });
          return { repoId: repo.repoId, ...out };
        }
        case "write_batch": {
          if (!args.puts?.length && !args.deletes?.length && !args.moves?.length) {
            throw new ApiError(400, "invalid_request", "Provide at least one entry in puts, deletes, or moves");
          }
          const out = await writeRepoBatch(d.auth, d.tenantStub, d.cfs, repo, {
            ref: args.ref,
            expectedCommit: args.expectedCommit,
            holder: args.holder,
            author: args.author,
            message: args.message || "mcp write_batch",
            puts: args.puts,
            deletes: args.deletes,
            moves: args.moves,
            eventSource: "mcp",
          });
          return boundJsonReply({ repoId: repo.repoId, ...out }, { restHint: "Use GET /v2/repos/<repoId>/history" });
        }
        case "upload_blob": {
          if ((args.base64 !== undefined) === (args.content !== undefined)) {
            throw new ApiError(400, "invalid_request", "Provide either `content` or `base64` (not both)");
          }
          const bytes = args.content !== undefined
            ? utf8.encode(args.content)
            : decodeBase64Strict(args.base64!);
          if (bytes.byteLength > MCP_BLOB_UPLOAD_MAX_BYTES) {
            throw new ApiError(
              413,
              "file_too_large",
              `MCP upload_blob accepts at most ${MCP_BLOB_UPLOAD_MAX_BYTES} bytes; use PUT /v2/repos/${repo.repoId}/blobs/:hash for larger files`,
            );
          }
          const hash = args.hash?.trim() || (await hashObject("blob", bytes));
          const out = await uploadRepoBlob(d.env, d.auth, d.tenantStub, d.cfs, repo, {
            hash,
            size: bytes.byteLength,
            body: bytes,
          });
          return { repoId: repo.repoId, ...out };
        }
      }
    },
    { scope: "repo:write", skipCap: true },
  );

  // ---- Swarms List & Delete ----

  d.register(
    "swarms_read",
    "List swarms",
    "List parallel worker swarms on this account, optionally filtered by status, with pagination.",
    schemas.swarmsRead,
    READ_ANN,
    async (args) => {
      const offset = parseOffsetCursor(args.cursor);
      const pageLimit = Math.min(100, Math.max(1, args.limit ?? 25));
      const all = await listSwarmsFor(d.env, d.auth.tenantId, {
        limit: Math.min(100, offset + pageLimit + 1),
        status: args.status ?? null,
      });
      const slice = all.slice(offset, offset + pageLimit);
      const hasMore = all.length > offset + pageLimit;
      return boundJsonReply(
        {
          ...(!hasMore && all.length < 100 ? { total: all.length } : {}),
          offset,
          limit: pageLimit,
          returned: slice.length,
          ...(hasMore ? { nextCursor: String(offset + slice.length) } : {}),
          swarms: slice.map((s) => ({ taskId: `swarm:${s.id}`, ...s })),
        },
        { restHint: "Use smaller limit or cursor" },
      );
    },
    { scope: "agent:read", skipCap: true },
  );

  d.register(
    "swarms_write",
    "Delete swarm",
    "Permanently cancel and delete a swarm and its stored item rows. Requires confirm: true.",
    schemas.swarmsWrite,
    DESTRUCTIVE_ANN,
    async ({ swarmId, confirm }) => {
      if (confirm !== true) {
        throw new ApiError(400, "confirmation_required", "Deleting a swarm cancels any active items and drops its results; pass confirm: true to proceed");
      }
      const cleanId = swarmId.trim().replace(/^swarm:/, "");
      if (!cleanId) throw new ApiError(400, "invalid_request", "`swarmId` is required");
      const res = await deleteSwarmFor(d.env, d.auth.tenantId, cleanId);
      return boundJsonReply({ ...res, taskId: `swarm:${res.id}` });
    },
    { scope: "agent:run", skipCap: true },
  );

  // ---- Agent Maintenance ----

  d.register(
    "agent_maintenance_read",
    "Inspect agent maintenance state",
    "Read agent run history window (list_runs) or deletion status (get_deletion; works by agt_* ID after deletion finishes).",
    schemas.agentMaintenanceRead,
    READ_ANN,
    async (args) => {
      if (args.action === "get_deletion") {
        const deletion = await readAgentDeletionForTenant(d.env, d.auth.tenantId, args.agent);
        return boundJsonReply(deletion as unknown as Record<string, unknown>);
      }

      const entry = await d.tenantStub.resolveAgent(args.agent.trim());
      if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${args.agent}' not found`);
      const stub = getAgentStub(d.env, entry.id);
      const state = await stub.getRunState();
      const offset = parseOffsetCursor(args.cursor);
      const pageLimit = Math.min(64, Math.max(1, args.limit ?? 25));

      const normalized = [...state.runs].reverse().map((r) => publicRunRecord(r));
      const filtered = args.status ? normalized.filter((r) => r.status === args.status) : normalized;
      const slice = filtered.slice(offset, offset + pageLimit);
      const nextOffset = offset + slice.length;
      const runs = args.detail
        ? slice
        : slice.map((r) =>
            pickDefined({
              id: r.id,
              taskId: `run:${entry.key}:${r.id}`,
              status: r.status,
              startedAt: r.startedAt,
              endedAt: r.endedAt,
              queuedAt: r.queuedAt,
              queuePosition: r.queuePosition,
              actor: r.actor,
              idempotencyKey: r.idempotencyKey,
              usage: r.usage,
              textPreview: r.text ? (r.text.length > 240 ? `${r.text.slice(0, 239)}…` : r.text) : undefined,
              error: r.error ?? undefined,
              pendingInputsCount: (r.inputs ?? []).filter((i) => i.status === "pending").length,
              toolCallsCount: r.toolCalls?.length ?? 0,
              filesChangedSource: "sandbox_writes",
              filesChangedCount: (r as { filesChangedCount?: number }).filesChangedCount ?? r.filesChanged?.length ?? 0,
            }),
          );

      return boundJsonReply(
        {
          agentId: entry.id,
          agentKey: entry.key,
          activeRunId: state.activeRunId,
          cursor: state.cursor,
          total: filtered.length,
          offset,
          limit: pageLimit,
          returned: runs.length,
          ...(nextOffset < filtered.length ? { nextCursor: String(nextOffset) } : {}),
          runs,
        },
        { restHint: "Use smaller limit, cursor, or detail: false" },
      );
    },
    { scope: "agent:read", skipCap: true },
  );

  d.register(
    "agent_maintenance_write",
    "Maintain agent workspace and context",
    "Agent maintenance: ensure_repo (provision/sync repo, agent:admin), compact (compact history, agent:run), reset_context (clear active context, agent:run, confirm: true), import_history (import messages, agent:admin, confirm: true).",
    schemas.agentMaintenanceWrite,
    DESTRUCTIVE_ANN,
    async (args) => {
      if (d.auth.kind !== "oauth") {
        const needed = args.action === "ensure_repo" || args.action === "import_history" ? "agent:admin" : "agent:run";
        assertTenantScope(d.auth, needed);
      }
      if (args.action === "reset_context" && args.confirm !== true) {
        throw new ApiError(400, "confirmation_required", "Resetting context replaces active conversation messages with a reset summary; pass confirm: true to proceed");
      }
      if (args.action === "import_history" && args.confirm !== true) {
        throw new ApiError(400, "confirmation_required", "Importing history writes synthetic/external messages into the agent's transcript; pass confirm: true to proceed");
      }

      const entry = await d.tenantStub.resolveAgent(args.agent.trim());
      if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${args.agent}' not found`);
      const stub = getAgentStub(d.env, entry.id);

      switch (args.action) {
        case "ensure_repo":
          return boundJsonReply({ agentId: entry.id, agentKey: entry.key, ...(await stub.ensureAgentRepository()) });
        case "compact":
          return boundJsonReply({
            agentId: entry.id,
            agentKey: entry.key,
            ...(await stub.compactHistory(pickDefined({ summary: args.summary, keepLast: args.keepLast }))),
          });
        case "reset_context":
          return boundJsonReply({
            agentId: entry.id,
            agentKey: entry.key,
            ...(await stub.resetContext(pickDefined({ summary: args.summary, keepLast: args.keepLast }))),
          });
        case "import_history": {
          const normalized = normalizeImportHistoryInput({
            messages: args.messages,
            append: args.append,
            compaction: args.compaction,
            appendFromAgentId: args.appendFromAgentId,
          });
          return boundJsonReply({
            agentId: entry.id,
            agentKey: entry.key,
            ...(await stub.importHistory(normalized)),
          });
        }
      }
    },
    { scope: ["agent:run", "agent:admin"], skipCap: true },
  );
}
