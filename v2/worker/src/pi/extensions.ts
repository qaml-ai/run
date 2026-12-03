import { Buffer } from "node:buffer";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  CompactionTask,
  defineExtension,
  defineSignal,
  defineTool,
  GenerationTask,
  hook,
  ProviderDoc,
  section,
  ToolTask,
  UsageDoc,
  wrapTool,
  type Agent,
  type ContextView,
  type ConversationId,
  type EntryId,
  type Extension,
  type HookApi,
  type JsonObject,
  type Settings,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolHookCall,
  type ToolPark,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import {
  capOversizedToolResults,
  estimateRequestTokens,
  fitsSingleSummaryRequest,
  summarizeBounded,
  summaryMaxOutputTokens,
} from "./bounded-compaction.ts";
import {
  McpClient,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toLlmContent,
} from "@earendil-works/pi-mcp";
import { arr, bool, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SVG_RENDER_LIMITS } from "../../../svg-renderer/limits.ts";
import type { AgentDO } from "../agent-do.ts";
import {
  assertScreenshotPathExtension,
  BROWSER_TOOL_SCHEMAS,
  executeBrowserTool,
  type BrowserProvider,
  type BrowserUsage,
} from "../browser.ts";
import { sessionFormCall, sessionToolRegistrations, withSessionForm, type BrowserSessionToolOptions } from "../browser-session/extension.ts";
import { CamelFsClient, normalizeRepoPath } from "../camelfs.ts";
import { mintAgentToken, openSecret, randomId, sealSecret, vaultSecret } from "../crypto.ts";
import {
  boundResponseBody,
  EGRESS_DEADLINES,
  ResponseTooLargeError,
  withDeadline,
} from "../lib/egress.ts";
import { imageHeader } from "../lib/image-header.ts";
import { FILE_LIMITS } from "../lib/limits.ts";
import { fetchMcpWithRedirects, type McpCredentialsDropped } from "../lib/mcp-redirect.ts";
import { computeRepoDiff } from "../lib/repo-diff.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../lib/webhook-url.ts";
import { openToolHeaders } from "../lib/tool-header-seal.ts";
import { splitAuthorization, vaultOAuthRefOf, VaultOAuthProvider } from "../compat/vault-oauth.ts";
import { mcpUrlKey } from "../compat/vaults.ts";
import {
  discoverMcpTools,
  invokeMcpTool,
  McpInputRequired,
  type DiscoveredMcpTool,
  type McpInputResponse,
} from "../mcp.ts";
import {
  buildSkillsPromptBlock,
  getSkillStore,
  readSkillFile,
  searchSkills,
  type SkillRecord,
} from "../skills.ts";
import { awaitWithRenderDeadline, normalizeSvgRasterInput, recordSvgRenderUsage, renderSvg } from "../svg-render.ts";
import type { TenantDO } from "../tenant-do.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { correctDefaultModelSnapshot } from "../tenant-rpc.ts";
import type { ToolApproval } from "../tool-identity.ts";
import { ApiError } from "../types.ts";
import { assertAgentPolicyStored, assertAgentPolicySupported } from "../lib/agent-policy.ts";
import { combineWebTools } from "../lib/web-tool-policy.ts";
import { assertEgressSecretsStored } from "../lib/egress-secrets.ts";
import { ChildRunSettled } from "./park-signals.ts";
import type {
  AgentConfig,
  AgentUpsertInput,
  BuiltinSuite,
  CompactOnIdleConfig,
  Env,
  McpServerSpec,
  RpcStub,
} from "../types.ts";
import { createCloudflareImageProcessor, isTempScratchPath, isVirtualSkillsPath, resolveCamelEnvPath } from "./camelfs-env.ts";
import { persistPiImageEffect } from "./image-storage.ts";
import { assertWorkspaceWritable, deniesWrite, hasWorkspacePolicy, isRestricted, type WorkspaceAccess } from "../lib/workspace-access.ts";
import { concreteModelId, responseCost, wasReasoningRetried } from "./models.ts";
import { assertDelegateAllowed, delegateHandleId, rosterChildKey } from "../lib/delegate-roster.ts";

function getTenantStub(env: Env, tenantId: string): RpcStub<TenantDO> {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}

function getAgentStub(env: Env, agentId: string): RpcStub<AgentDO> {
  return env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId)) as unknown as RpcStub<AgentDO>;
}

// ---- Helpers ----

function textOutput(value: unknown): ToolExecutionResult {
  if (typeof value === "string") {
    return { output: [{ type: "text", text: value }] };
  }
  if (
    value &&
    typeof value === "object" &&
    "content" in value &&
    Array.isArray((value as { content: unknown }).content)
  ) {
    const blocks = (value as { content: Array<Record<string, unknown>> }).content
      .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
      .map((b) => {
        if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
          return { type: "image" as const, data: b.data, mimeType: b.mimeType };
        }
        return { type: "text" as const, text: typeof b.text === "string" ? b.text : JSON.stringify(b) };
      });
    return { output: blocks };
  }
  return { output: [{ type: "text", text: JSON.stringify(value ?? null) }] };
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

const storeToolImages = Effect.fn("PiExtensions.storeToolImages")(function*(
  content: NonNullable<ToolExecutionResult["output"]>,
  tenantId: string,
  bucket?: R2Bucket,
) {
  const output: NonNullable<ToolExecutionResult["output"]> = [];
  let failed = false;
  for (const block of content) {
    if (block.type !== "image") {
      output.push(block);
      continue;
    }
    const stored = yield* Effect.exit(persistPiImageEffect(block, tenantId, bucket));
    if (stored._tag === "Success") output.push(stored.value);
    else {
      failed = true;
      output.push({ type: "text", text: "[Image omitted: could not store tool image]" });
    }
  }
  return { output, failed };
});

export function createCamelRunImageStorageExtension(tenantId: string, bucket?: R2Bucket): Extension {
  return defineExtension({
    name: "camelrun-image-storage",
    hooks: [hook(ToolTask, {
      async afterTool(call, result) {
        const content = result.output;
        if (!content?.some((block) => block.type === "image")) return;

        // Nested tool callers can use the actual image in their program. Pi only
        // appends model-issued tool results to the conversation transcript.
        const { output, failed } = await Effect.runPromise(storeToolImages(content, tenantId, call.parent ? undefined : bucket));
        // Pi catches hook exceptions and keeps the original result. Return a
        // tool error explicitly so a failed write cannot persist inline bytes.
        return { ...result, output, ...(failed ? { isError: true } : {}) };
      },
    })],
  });
}

// ---- 1. Coding Tools Extension (`read`, `write`, `edit`, `bash`) ----

export interface CamelRunCodingExtensionOptions {
  images?: ImagesBinding;
  /** Optional historical-commit file reader for `read({ path, at })`. */
  readAtCommit?: (path: string, at: string) => Promise<string>;
}

function formatBoundedLineRange(
  path: string,
  fullText: string,
  startLineArg: number | undefined,
  endLineArg: number | undefined,
  byteLimitArg: number | undefined,
): ToolExecutionResult {
  const rawLines =
    fullText.length === 0
      ? []
      : fullText.endsWith("\n")
        ? fullText.slice(0, -1).split("\n")
        : fullText.split("\n");
  const totalLines = rawLines.length;
  const startLine = startLineArg !== undefined ? Math.max(1, Math.floor(startLineArg)) : 1;
  const requestedEnd = endLineArg !== undefined ? Math.floor(endLineArg) : totalLines;
  if (endLineArg !== undefined && requestedEnd < startLine) {
    throw new Error(`read: end_line (${requestedEnd}) must be >= start_line (${startLine})`);
  }
  if (totalLines === 0 || startLine > totalLines) {
    return textOutput({
      path,
      content: "",
      totalLines,
      startLine: totalLines === 0 ? 0 : startLine,
      endLine: totalLines === 0 ? 0 : totalLines,
      truncated: false,
    });
  }
  const MAX_LINES = 500;
  const MAX_BYTES =
    typeof byteLimitArg === "number" && Number.isFinite(byteLimitArg) && byteLimitArg > 0
      ? Math.floor(byteLimitArg)
      : 32 * 1024;
  const clampedEnd = Math.min(totalLines, requestedEnd);
  const maxLineEnd = Math.min(clampedEnd, startLine + MAX_LINES - 1);
  const encoder = new TextEncoder();
  const formattedLines: string[] = [];
  let usedBytes = 0;
  let actualEndLine = startLine - 1;
  let byteTruncated = false;
  for (let lineNo = startLine; lineNo <= maxLineEnd; lineNo++) {
    const rawLine = rawLines[lineNo - 1]!;
    const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const numbered = `${lineNo}: ${cleanLine}`;
    const chunk = formattedLines.length === 0 ? numbered : `\n${numbered}`;
    const chunkBytes = encoder.encode(chunk).byteLength;
    if (usedBytes + chunkBytes > MAX_BYTES) {
      if (formattedLines.length === 0) {
        let slice = numbered;
        while (slice.length > 0 && encoder.encode(slice).byteLength > MAX_BYTES) {
          slice = slice.slice(0, Math.floor(slice.length * 0.8));
        }
        formattedLines.push(slice);
        actualEndLine = lineNo;
      }
      byteTruncated = true;
      break;
    }
    formattedLines.push(numbered);
    usedBytes += chunkBytes;
    actualEndLine = lineNo;
  }
  return textOutput({
    path,
    content: formattedLines.join("\n"),
    totalLines,
    startLine,
    endLine: actualEndLine,
    truncated: byteTruncated || actualEndLine < clampedEnd,
  });
}

export function createCamelRunCodingExtension(
  options?: CamelRunCodingExtensionOptions,
): Extension {
  const imageProcessor = createCloudflareImageProcessor(options?.images);
  const baseCoding = createCodingTools({ images: imageProcessor });
  const baseTools = [...(baseCoding.tools ?? [])] as ToolRegistration[];
  const readBase = baseTools.find((t) => t.name === "read");

  const readParams = obj(
    {
      path: str({ description: "Path to the file to read (relative or absolute)" }),
      offset: opt(num({ description: "Line number to start reading from (1-indexed)" })),
      limit: opt(num({ description: "Maximum number of lines to read (or byte budget with start_line/end_line)" })),
      start_line: opt(num({ description: "1-indexed inclusive start line number" })),
      end_line: opt(num({ description: "1-indexed inclusive end line number" })),
      at: opt(str({ description: "Optional git ref or commit hash to read from" })),
    },
    { open: true },
  );

  const executeCamelRead = async (
    base: ToolRegistration,
    args: {
      path: string;
      offset?: number;
      limit?: number;
      start_line?: number;
      end_line?: number;
      at?: string;
    },
    api: ToolExecutionApi,
    context: Context,
  ) => {
    if (args.start_line !== undefined || args.end_line !== undefined) {
      let fullText: string;
      if (args.at && options?.readAtCommit) {
        fullText = await options.readAtCommit(args.path, args.at);
      } else {
        if (!api.env) throw new Error("No execution environment available");
        const absRes = await api.env.absolutePath(args.path, context);
        if (!absRes.ok) throw absRes.error;
        const readRes = await api.env.readTextFile(absRes.value, context);
        if (!readRes.ok) throw readRes.error;
        fullText = readRes.value;
      }
      return formatBoundedLineRange(args.path, fullText, args.start_line, args.end_line, args.limit);
    }
    if (args.at && options?.readAtCommit) {
      const fullText = await options.readAtCommit(args.path, args.at);
      const allLines = fullText.split("\n");
      const totalFileLines = allLines.length;
      const startLine = args.offset !== undefined ? Math.max(1, Math.floor(args.offset)) : 1;
      if (startLine > totalFileLines) {
        return {
          output: [{ type: "text" as const, text: "" }],
          diagnostics: [
            {
              severity: "info" as const,
              code: "offset_beyond_eof",
              message: `Offset ${startLine} is beyond end of file (${totalFileLines} lines total).`,
            },
          ],
        };
      }
      const MAX_LINES = 2_000;
      const MAX_BYTES = 50 * 1024;
      const maxLines =
        typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
          ? Math.min(Math.floor(args.limit), MAX_LINES)
          : MAX_LINES;
      const encoder = new TextEncoder();
      const keptLines: string[] = [];
      let usedBytes = 0;
      let truncatedByBytes = false;
      const sliceEnd = Math.min(totalFileLines, startLine - 1 + maxLines);
      for (let i = startLine - 1; i < sliceEnd; i++) {
        const line = allLines[i]!;
        const lineBytes = encoder.encode(line).byteLength + (keptLines.length > 0 ? 1 : 0);
        if (usedBytes + lineBytes > MAX_BYTES) {
          truncatedByBytes = true;
          break;
        }
        keptLines.push(line);
        usedBytes += lineBytes;
      }
      const endLine = startLine + keptLines.length - 1;
      const hasMore = startLine - 1 + keptLines.length < totalFileLines;
      if (!truncatedByBytes && !hasMore) {
        return { output: [{ type: "text" as const, text: keptLines.join("\n") }] };
      }
      const nextOffset = Math.max(startLine, endLine + 1);
      const limitNote = truncatedByBytes ? " (50.0KB limit)" : "";
      return {
        output: [{ type: "text" as const, text: keptLines.join("\n") }],
        diagnostics: [
          {
            severity: "info" as const,
            code: "truncated",
            message: `Showing lines ${startLine}-${Math.max(startLine, endLine)} of ${totalFileLines}${limitNote}. Use offset=${nextOffset} to continue.`,
          },
        ],
      };
    }
    return base.execute(args as never, api as never, context);
  };

  // Use native `wrapTool` to extend `read` with `at` historical reads & `start_line`/`end_line`
  const wraps = [
    ...(baseCoding.wraps ?? []),
    ...(readBase
      ? [
          wrapTool(readBase, (tool) => ({
            ...tool,
            parameters: readParams,
            execute: (args, api, context) =>
              executeCamelRead(tool, args as never, api as never, context),
          })),
        ]
      : []),
  ] as Extension["wraps"];

  return defineExtension({
    name: baseCoding.name,
    namespace: {
      name: "coding",
      description: "Read, write, edit files and run bash commands in the workspace",
    },
    tools: baseTools,
    sections: baseCoding.sections as Extension["sections"],
    hooks: baseCoding.hooks,
    wraps,
    tasks: baseCoding.tasks,
  });
}

// ---- 2. CamelFS Repo Extension (`list_files`, `grep_files`, `delete_file`, checkpoints, `view_image`, `render_image`) ----

export interface CamelRunRepoExtensionOptions {
  env: Env;
  tenantId: string;
  agentId: string;
  ensureRepo: () => Promise<{ repoId: string; lineage: string; branch: string }>;
  /** Read-only workspace policy: writing tools refuse read-only content with `workspace_read_only`. */
  getWorkspaceAccess?: () => WorkspaceAccess | undefined;
  onFilesChanged?: (files: string[]) => void;
  onRepoCommit?: (repoId: string, commit: string) => void | Promise<void>;
  client?: CamelFsClient;
  /** Optional override for the SVG render timeout (defaults to SVG_RENDER_LIMITS.renderTimeoutMs). */
  renderTimeoutMs?: number;
}

export function normalizeCheckpointRef(name?: string): string {
  const raw = name?.trim();
  if (!raw) return `refs/checkpoints/cp-${Date.now()}`;
  const stripped = raw.replace(/^refs\/checkpoints\//, "");
  if (
    !stripped ||
    stripped.length > 200 ||
    stripped.startsWith("refs/") ||
    stripped.startsWith("/") ||
    stripped.endsWith("/") ||
    stripped.endsWith(".lock") ||
    stripped.includes("..") ||
    stripped.includes("//") ||
    !/^[A-Za-z0-9._/-]+$/.test(stripped) ||
    stripped.split("/").some((seg) => !seg || seg.startsWith(".") || seg.endsWith("."))
  ) {
    throw new Error(`Invalid checkpoint name '${raw}': must be a safe name under refs/checkpoints/`);
  }
  return `refs/checkpoints/${stripped}`;
}

export function createCamelRunRepoExtension(options: CamelRunRepoExtensionOptions): Extension {
  const getCfs = () => options.client ?? new CamelFsClient(options.env, options.tenantId);

  // pi's write/edit tools report a failed write by its code only (`permission_denied`). Refuse a write into
  // read-only content before it runs, so the model reads why: the execution env refuses it too, and bash's mounts.
  const readOnlyWriteHook = hook(ToolTask, {
    async beforeTool(call) {
      if (call.name !== "write" && call.name !== "edit") return undefined;
      const access = options.getWorkspaceAccess?.();
      if (!isRestricted(access)) return undefined;
      const raw = (call.arguments as { path?: unknown } | undefined)?.path;
      if (typeof raw !== "string") return undefined;
      const canonical = resolveCamelEnvPath(raw);
      if (isTempScratchPath(canonical) || isVirtualSkillsPath(canonical) || !deniesWrite(access, canonical)) return undefined;
      return {
        block: access?.readOnly
          ? `workspace_read_only: the workspace is read-only, so '${call.name}' cannot change ${canonical}. Write to /tmp instead.`
          : `workspace_read_only: ${canonical} is in a read-only part of the workspace, so '${call.name}' cannot change it.`,
      };
    },
  });

  const listFilesTool = defineTool({
    name: "list_files",
    description: "List files and directories in the repository.",
    parameters: obj(
      {
        path: opt(str({ description: "Subdirectory path prefix" })),
        recursive: opt(bool({ description: "Whether to list recursively (default true)" })),
        glob: opt(str({ description: "Optional glob filter" })),
        at: opt(str({ description: "Optional commit or ref" })),
      },
      { open: true },
    ),
    async execute(args) {
      const { lineage, branch } = await options.ensureRepo();
      const out = await getCfs().ls(lineage, {
        at: args.at || branch,
        path: args.path || "",
        recursive: args.recursive !== undefined ? args.recursive : true,
        glob: args.glob,
      });
      return textOutput(out);
    },
  });

  const grepFilesTool = defineTool({
    name: "grep_files",
    description: "Search repository files with a regular expression.",
    parameters: obj(
      {
        pattern: str({ description: "Regular expression pattern" }),
        pathPrefix: opt(str({ description: "Optional path prefix" })),
        maxMatches: opt(num({ description: "Maximum number of matches (default 100)" })),
        at: opt(str({ description: "Optional commit or ref" })),
      },
      { open: true },
    ),
    async execute(args) {
      const { lineage, branch } = await options.ensureRepo();
      const out = await getCfs().grep(lineage, {
        at: args.at || branch,
        pattern: args.pattern,
        pathPrefix: args.pathPrefix,
        maxMatches: args.maxMatches ?? 100,
      });
      return textOutput(out);
    },
  });

  const deleteFileTool = defineTool({
    name: "delete_file",
    description: "Delete a file from the repository.",
    parameters: obj(
      {
        path: str({ description: "Repository file path to delete" }),
        message: opt(str({ description: "Optional commit message" })),
      },
      { open: true },
    ),
    async execute(args) {
      const { repoId, lineage, branch } = await options.ensureRepo();
      const path = normalizeRepoPath(args.path);
      assertWorkspaceWritable(options.getWorkspaceAccess?.(), { deletes: [path] });
      const out = await getCfs().write(lineage, {
        ref: branch,
        holder: options.agentId,
        author: `agent:${options.agentId}`,
        message: args.message ?? `delete ${path}`,
        deletes: [path],
      });
      options.onFilesChanged?.(out.changed);
      await options.onRepoCommit?.(repoId, out.commit);
      return textOutput(out);
    },
  });

  const checkpointTool = defineTool({
    name: "repo_checkpoint",
    description: "Create a named checkpoint ref pointing at the current branch head commit.",
    parameters: obj(
      {
        name: opt(str({ description: "Checkpoint name" })),
      },
      { open: true },
    ),
    async execute(args) {
      // A checkpoint is a ref, not a commit, but it is a write a read-only agent must not make.
      assertWorkspaceWritable(options.getWorkspaceAccess?.(), { wholeTree: true });
      const { lineage, branch } = await options.ensureRepo();
      const cfs = getCfs();
      const refsRes = await cfs.listRefs(lineage, branch);
      const head = refsRes.refs.find((r) => r.name === branch) ?? refsRes.refs[0];
      if (!head) throw new Error(`Branch '${branch}' not found`);
      const checkpointRef = normalizeCheckpointRef(args.name);
      const out = await cfs.updateRef(lineage, {
        ref: checkpointRef,
        commit: head.commit,
        holder: options.agentId,
      });
      return textOutput(out);
    },
  });

  const restoreTool = defineTool({
    name: "repo_restore",
    description: "Restore the repository branch to a target commit.",
    parameters: obj(
      {
        targetCommit: str({ description: "Target commit hash to restore" }),
        expectedCommit: opt(str({ description: "Optional CAS expected current HEAD commit" })),
        message: opt(str({ description: "Optional restore commit message" })),
      },
      { open: true },
    ),
    async execute(args) {
      assertWorkspaceWritable(options.getWorkspaceAccess?.(), { wholeTree: true });
      const { repoId, lineage, branch } = await options.ensureRepo();
      const out = await getCfs().restore(lineage, {
        ref: branch,
        targetCommit: args.targetCommit,
        ...(args.expectedCommit ? { expectedCommit: args.expectedCommit } : {}),
        holder: options.agentId,
        author: `agent:${options.agentId}`,
        message: args.message ?? "restore checkpoint",
      });
      await options.onRepoCommit?.(repoId, out.commit);
      return textOutput(out);
    },
  });

  const historyTool = defineTool({
    name: "repo_history",
    description: "List recent commits on the current repository branch.",
    parameters: obj(
      {
        limit: opt(num({ description: "Maximum number of commits to return (default 20)" })),
      },
      { open: true },
    ),
    async execute(args) {
      const { lineage, branch } = await options.ensureRepo();
      const out = await getCfs().history(lineage, {
        ref: branch,
        limit: args.limit ?? 20,
      });
      return textOutput(out);
    },
  });

  const diffTool = defineTool({
    name: "repo_diff",
    description:
      "Compute a unified diff between two commits or refs in the agent repository (defaults `to` to the current branch).",
    parameters: obj(
      {
        from: str({ description: "Base commit SHA or ref" }),
        to: opt(str({ description: "Target commit SHA or ref (default: current branch HEAD)" })),
        path: opt(str({ description: "Optional single file path filter" })),
        statOnly: opt(bool({ description: "Return file list and stats without patches" })),
        maxBytes: opt(num({ description: "Maximum total patch bytes (default 65536)" })),
        contextLines: opt(num({ description: "Unified diff context lines (default 3)" })),
      },
      { open: true },
    ),
    async execute(args) {
      const { lineage, branch } = await options.ensureRepo();
      const out = await computeRepoDiff(getCfs(), lineage, {
        from: args.from,
        to: args.to || branch,
        defaultRef: branch,
        path: args.path,
        statOnly: args.statOnly === true,
        maxBytes: args.maxBytes,
        contextLines: args.contextLines,
      });
      return textOutput(out);
    },
  });

  const viewImageTool = defineTool({
    name: "view_image",
    description: "Inspect a PNG, JPEG, GIF, or WebP in the repository as an image.",
    parameters: obj(
      {
        path: str({ description: "Relative file path in the repo" }),
        at: opt(str({ description: "Ref or commit of the file version to inspect" })),
      },
      { open: true },
    ),
    async execute(args) {
      const { lineage, branch } = await options.ensureRepo();
      const path = normalizeRepoPath(args.path);
      const maxBytes = Math.floor(FILE_LIMITS.requestImageBase64Bytes / 4) * 3;
      const file = await getCfs().read(lineage, {
        at: args.at || branch,
        path,
        limit: maxBytes + 1,
      });
      if (file.size > maxBytes) {
        throw new Error("Repository image exceeds the tool image byte budget");
      }
      const header = file.base64 ? imageHeader(Buffer.from(file.base64, "base64")) : null;
      if (!header || !file.base64) {
        throw new Error("Expected a PNG, JPEG, GIF, or WebP in the repository");
      }
      return {
        output: [
          {
            type: "text",
            text: `Repository image ${path} at commit ${file.commit}\n[image ${header.width}×${header.height}]`,
          },
          { type: "image", mimeType: header.mimeType, data: file.base64 },
        ],
      };
    },
  });

  const renderImageTool = defineTool({
    name: "render_image",
    description:
      "Render an SVG to PNG, save it in the repo, and view the result. Reference input images by name in SVG and map each name to its repo file.",
    parameters: obj(
      {
        svg: str({ description: "SVG markup to render" }),
        path: str({ description: "Repository path of the output PNG" }),
        files: opt(map(str(), { description: "Mapping of SVG image names to repo paths" })),
      },
      { open: true },
    ),
    async execute(args) {
      const path = normalizeRepoPath(args.path);
      if (!/\.png$/i.test(path)) throw new Error("Choose a .png output path");
      assertWorkspaceWritable(options.getWorkspaceAccess?.(), { puts: [{ path }] });
      const { repoId, lineage, branch } = await options.ensureRepo();
      const cfs = getCfs();
      const entries = Object.entries(args.files ?? {});
      if (entries.length > SVG_RENDER_LIMITS.imageCount) {
        throw new Error("Too many SVG input images");
      }
      const startedAt = Date.now();
      const timeoutMs = options.renderTimeoutMs ?? SVG_RENDER_LIMITS.renderTimeoutMs;
      const deadline = {
        deadlineAt: startedAt + timeoutMs,
        timeoutMs,
      };
      const recordUsage = (outcome?: { ok: false; code: string }) => {
        try {
          void recordSvgRenderUsage(getTenantStub(options.env, options.tenantId), Date.now() - startedAt, "tool:render_image", outcome);
        } catch {
          // Optional in minimal unit harnesses without TENANT_DO
        }
      };
      const files: Record<string, { data: string }> = Object.create(null);
      let remaining = SVG_RENDER_LIMITS.imageBase64Bytes;
      let image: Awaited<ReturnType<typeof renderSvg>>;
      try {
        for (const [name, filePath] of entries) {
          const limit = Math.min(Math.floor(remaining / 4) * 3, SVG_RENDER_LIMITS.imageBytes);
          const file = await awaitWithRenderDeadline(
            cfs.read(lineage, { at: branch, path: filePath, limit: limit + 1 }),
            deadline,
          );
          if (!file.base64 || file.size > limit) {
            throw new Error("SVG file exceeds the image byte budget or is empty");
          }
          let data = file.base64;
          const rawBytes = Buffer.from(data, "base64");
          const header = imageHeader(rawBytes);
          if (header && (header.mimeType === "image/webp" || header.mimeType === "image/gif")) {
            const converted = await normalizeSvgRasterInput(options.env, rawBytes, deadline);
            data = converted.bytes.toString("base64");
            if (data.length > remaining) {
              throw new Error("SVG file exceeds the image byte budget after PNG conversion");
            }
          }
          remaining -= data.length;
          files[name] = { data };
        }
        image = await renderSvg(options.env, args.svg, files, deadline);
      } catch (error) {
        recordUsage({ ok: false, code: error instanceof ApiError ? error.code : "internal_error" });
        throw error;
      }
      recordUsage();

      const out = await cfs.write(lineage, {
        ref: branch,
        holder: options.agentId,
        author: `agent:${options.agentId}`,
        message: `render ${path}`,
        puts: [{ path, base64: image.data, mode: 0o644 }],
      });
      options.onFilesChanged?.(out.changed);
      await options.onRepoCommit?.(repoId, out.commit);

      const fallbackNote = image.fallbackScripts && image.fallbackScripts.length > 0
        ? ` (fallbackScripts: ${image.fallbackScripts.join(", ")})`
        : "";
      return {
        output: [
          { type: "text", text: `Rendered ${image.width}×${image.height} PNG to ${path}${fallbackNote}` },
          { type: "image", mimeType: image.contentType, data: image.data },
        ],
      };
    },
  });

  return defineExtension({
    name: "camelrun-repo",
    namespace: {
      name: "repo",
      description: "CamelFS repository inspection, checkpoints, history, and SVG rendering",
    },
    tools: [
      listFilesTool as ToolRegistration,
      grepFilesTool as ToolRegistration,
      deleteFileTool as ToolRegistration,
      checkpointTool as ToolRegistration,
      restoreTool as ToolRegistration,
      historyTool as ToolRegistration,
      diffTool as ToolRegistration,
      viewImageTool as ToolRegistration,
      renderImageTool as ToolRegistration,
    ],
    hooks: [readOnlyWriteHook],
  });
}

// ---- 3. CamelRun Skills Extension (`read_skill`, `search_skills` + `<skills>` prompt section) ----

export interface CamelRunSkillsExtensionOptions {
  env: Pick<Env, "MEDIA_BUCKET">;
  tenantId: string;
  skillSelectors?: readonly string[];
  getResolvedSkills?: () => Promise<SkillRecord[]>;
}

export function createCamelRunSkillsExtension(options: CamelRunSkillsExtensionOptions): Extension {
  const resolveSkills = async (): Promise<SkillRecord[]> => {
    if (options.getResolvedSkills) {
      return options.getResolvedSkills();
    }
    const selectors = options.skillSelectors ?? [];
    if (selectors.length === 0) return [];
    return getSkillStore(options.env).resolveSkills(options.tenantId, [...selectors]);
  };

  const readSkillTool = defineTool({
    name: "read_skill",
    description:
      "Read an attached skill's SKILL.md instructions or one of its reference files with optional 1-indexed start_line/end_line slicing.",
    parameters: obj(
      {
        name: str({ description: "Skill slug (e.g. 'camel-bots/sql-storage') or unique short name" }),
        file: opt(str({ description: "Optional reference file path. Defaults to SKILL.md." })),
        start_line: opt(num({ description: "Optional 1-indexed starting line number." })),
        end_line: opt(num({ description: "Optional 1-indexed ending line number (inclusive)." })),
      },
      { open: true },
    ),
    async execute(args) {
      const skills = await resolveSkills();
      const result = readSkillFile(skills, {
        name: args.name,
        file: args.file,
        start_line: args.start_line,
        end_line: args.end_line,
      });
      return textOutput(result);
    },
  });

  const searchSkillsTool = defineTool({
    name: "search_skills",
    description:
      "Search across attached skills' SKILL.md and reference files for APIs, types, symbols, or rules without loading entire files.",
    parameters: obj(
      {
        query: str({ description: "Keyword, symbol name, or phrase to search for." }),
        skill: opt(str({ description: "Optional skill slug, short name, or glob selector." })),
        max_results: opt(num({ description: "Maximum number of ranked snippets (default 12, max 30)." })),
      },
      { open: true },
    ),
    async execute(args) {
      const skills = await resolveSkills();
      const result = searchSkills(skills, {
        query: args.query,
        skill: args.skill,
        max_results: args.max_results,
      });
      return textOutput(result);
    },
  });

  const skillsSection = section(
    "skills",
    async () => {
      const skills = await resolveSkills();
      const block = buildSkillsPromptBlock(skills);
      return block || undefined;
    },
    { tag: false },
  );

  return defineExtension({
    name: "camelrun-skills",
    namespace: {
      name: "skills",
      description: "Read and search attached domain skills stored in R2",
    },
    tools: [readSkillTool as ToolRegistration, searchSkillsTool as ToolRegistration],
    sections: [skillsSection],
  });
}

// ---- 4. CamelRun Human Input & Approval Gate Extension (`HumanInputSignal`, `ask_human`, `requiresApproval`) ----

export const HumanInputSignalSchema = obj(
  {
    approved: opt(bool()),
    answer: opt(unknown()),
    action: opt(str()),
    content: opt(unknown()),
    actor: opt(str()),
    message: opt(str()),
    at: num(),
  },
  { open: true },
);

export const HumanInputSignal = defineSignal({
  name: "camelrun.human_input",
  version: 1,
  schema: HumanInputSignalSchema,
});

export interface HumanInputRequiredEvent {
  inputId: string;
  taskId: number;
  conversationId: number;
  toolCallId: string;
  toolName: string;
  kind: "approval" | "question";
  prompt: Record<string, unknown>;
  expiresAt: number;
  mcpInput?: Record<string, unknown>;
}

export interface CamelRunHumanExtensionOptions {
  /** Returns true when a tool requires explicit human approval before executing. */
  requiresApproval?: (toolName: string, call: ToolHookCall) => boolean;
  /** Default timeout in ms before a parked human input/approval expires (default 14d, under 32-bit timer cap). */
  defaultTimeoutMs?: number;
  /** Called right before parking so AgentDO can persist the `inputs` row & broadcast `input_required`. */
  onInputRequired?: (event: HumanInputRequiredEvent) => void | Promise<void>;
  /** Called if a parked human input call is cancelled/aborted while parked. */
  onInputCancelled?: (inputId: string) => void | Promise<void>;
  /**
   * Called when a parked tool or gate wakes expired. pi owns expiry: the call returns its expired result and
   * the run continues; this lets AgentDO mark the `inputs` row expired and emit the events.
   */
  onInputExpired?: (inputId: string) => void | Promise<void>;
}

type AskHumanCheckpoint = {
  inputId: string;
  question: string;
};

export function createCamelRunHumanExtension(
  options?: CamelRunHumanExtensionOptions,
): Extension {
  const timeoutMs = options?.defaultTimeoutMs ?? 14 * 24 * 60 * 60 * 1000;

  const askHumanTool = defineTool<
    ReturnType<typeof askHumanSchema>,
    JsonValue,
    AskHumanCheckpoint
  >({
    name: "ask_human",
    description:
      "Pause the run and request clarification, input, or confirmation from a human.",
    parameters: askHumanSchema(),
    structuredOutputSchema: obj(
      {
        inputId: str(),
        answered: bool(),
        answer: opt(unknown()),
        approved: opt(bool()),
      },
      { open: true },
    ),
    async execute(args, api, context): Promise<ToolExecutionResult | ToolPark<AskHumanCheckpoint>> {
      if (!api.wake) {
        const inputId = await api.memo("ask_human.inputId", `inp_${randomId("h", 8)}`, context);
        // Memoized: a rerun of this fresh-call branch (crash before the park committed) keeps the first deadline.
        const expiresAt = await api.memo("ask_human.until", api.now() + timeoutMs, context);
        await options?.onInputRequired?.({
          inputId,
          taskId: api.taskId,
          conversationId: api.conversationId,
          toolCallId: api.callId,
          toolName: "ask_human",
          kind: "question",
          prompt: {
            question: args.question,
            ...(args.options ? { options: args.options } : {}),
            args,
          },
          expiresAt,
        });

        return {
          kind: "sleep",
          checkpoint: { inputId, question: args.question },
          signals: [HumanInputSignal.key(inputId)],
          until: expiresAt,
        };
      }

      const inputId = api.checkpoint?.inputId ?? (await api.memo("ask_human.inputId", context)) ?? "";
      const sig = inputId ? await api.readSignal(HumanInputSignal, inputId, context) : undefined;

      if (!sig || sig.kind === "expired" || api.wake.reason === "expired") {
        if (inputId) await options?.onInputExpired?.(inputId);
        return {
          isError: true,
          output: [{ type: "text", text: "Human input request expired before a response arrived." }],
          structuredOutput: { inputId, answered: false },
          diagnostics: [
            {
              severity: "error",
              code: "input_expired",
              message: "Human input request expired",
            },
          ],
        };
      }

      const val = sig.value;
      const answerVal = val.answer !== undefined ? val.answer : val.approved;
      // A decline may carry the responder's reason (`message`); the model reads it in place of a bare `false`.
      const reason = val.approved === false && typeof val.message === "string" ? val.message.trim() : "";
      const answerText = reason
        ? `The user declined to answer: ${reason}`
        : typeof answerVal === "string"
          ? answerVal
          : JSON.stringify(answerVal ?? { approved: val.approved });

      return {
        output: [{ type: "text", text: answerText }],
        structuredOutput: toJsonValue({
          inputId,
          answered: true,
          ...(val.answer !== undefined ? { answer: val.answer } : {}),
          ...(val.approved !== undefined ? { approved: val.approved } : {}),
          ...(reason ? { message: reason } : {}),
        }),
      };
    },
    async cancel(_args, api) {
      if (api.checkpoint?.inputId) {
        await options?.onInputCancelled?.(api.checkpoint.inputId);
      }
    },
  });

  const approvalHook = hook(ToolTask, {
    async beforeTool(call, api, context) {
      if (!options?.requiresApproval?.(call.name, call)) {
        return undefined;
      }

      const inputId = await api.memo(
        `approval.inputId:${call.id}`,
        `inp_${randomId("a", 8)}`,
        context,
      );
      const sig = await api.readSignal(HumanInputSignal, inputId, context);

      if (sig) {
        if (sig.kind === "expired") {
          await options.onInputExpired?.(inputId);
          return {
            block:
              `The user did not respond in a timely manner, so '${call.name}' was not approved and did not run. ` +
              "Continue without it, or ask again later.",
          };
        }
        const approved = sig.value.approved === true || sig.value.action === "accept";
        if (approved) {
          return undefined;
        }
        // The responder's reason (Managed Agents' `deny_message`) goes to the model with the denial.
        const reason = typeof sig.value.message === "string" && sig.value.message.trim() ? sig.value.message.trim() : "";
        return { block: reason ? `Tool '${call.name}' was denied by human: ${reason}` : `Tool '${call.name}' was denied by human` };
      }

      // pi re-runs every gate on each wake, registry change and open: memoize the deadline so it is fixed at the
      // first gate and matches the `inputs` row (INSERT OR IGNORE keeps the first expires_at).
      const expiresAt = await api.memo(`approval.until:${call.id}`, api.now() + timeoutMs, context);
      await options.onInputRequired?.({
        inputId,
        taskId: api.taskId,
        conversationId: api.conversationId,
        toolCallId: call.id,
        toolName: call.name,
        kind: "approval",
        prompt: {
          tool: call.name,
          args: call.arguments,
          message: `Approve execution of tool '${call.name}'?`,
        },
        expiresAt,
      });

      return {
        sleep: {
          signals: [HumanInputSignal.key(inputId)],
          until: expiresAt,
        },
      };
    },
  });

  return defineExtension({
    name: "camelrun-human",
    tools: [askHumanTool as unknown as ToolRegistration],
    hooks: [approvalHook],
  });
}

function askHumanSchema() {
  return obj(
    {
      question: str({ description: "Question or confirmation prompt to show the human" }),
      options: opt(arr(str(), { description: "Optional list of suggested choices" })),
    },
    { open: true },
  );
}

// ---- 5. CamelRun Billing & Spend-Limit Extension (`camelrun-billing`) ----

export class SpendLimitExceededError extends Error {
  readonly code = "run_spend_limit_exceeded";
  readonly spentUsd: number;
  readonly spendLimitUsd: number;

  constructor(spentUsd: number, spendLimitUsd: number) {
    super(
      `Run spend limit exceeded ($${spentUsd.toFixed(6)} >= $${spendLimitUsd.toFixed(6)})`,
    );
    this.name = "SpendLimitExceededError";
    this.spentUsd = spentUsd;
    this.spendLimitUsd = spendLimitUsd;
  }
}

export interface BillingUsageEvent {
  conversationId: number;
  taskId: number;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  costUsd: number;
  stopReason: string;
  kind?: "response" | "compaction";
  standaloneCompaction?: { isByok: boolean };
  /**
   * A compaction's provider responses in order, from 0: one compaction task can make several (a prefix attempt, then
   * bounded chunks and their retries), and each is settled under its own identity (#1440).
   */
  responseIndex?: number;
  /** The response was retried at reasoning "low" after a reasoning-off refusal (wasReasoningRetried). */
  reasoningRetried?: boolean;
  /** The cost is read from OpenRouter afterwards (responseCost `pending`); `costUsd` is 0 until then. */
  costPending?: { generationId: string | null };
  /** The model has no price (responseCost `unknown`): fine on BYOK, an owed-unknown charge on platform credits. */
  costUnknown?: true;
}

const PREFIX_PRESERVING_COMPACTION_PROMPT = `STOP. Do NOT call any tools. Do NOT continue the conversation or answer any pending questions.

Your ONLY task right now is to create a structured context checkpoint summary of the conversation above so that another turn can seamlessly continue the work. If the conversation starts with an earlier <summary>, preserve its still-relevant information and fold the newer messages into it.

Output ONLY the structured summary using this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, identifiers, and error messages. Do NOT call any tools.`;

export function buildPrefixPreservingCompactionPrompt(instructions?: string): string {
  const focus = instructions?.trim() ? `\n\nAdditional focus: ${instructions.trim()}` : "";
  return `${PREFIX_PRESERVING_COMPACTION_PROMPT}${focus}`;
}

type CompactionHookRuntime = HookApi & {
  readonly signal?: AbortSignal;
  readonly settings?: Settings;
  agent?: (context: Context) => Promise<Agent>;
  context?: (
    conversationId: ConversationId,
    context: Context,
    options?: { readonly at?: EntryId },
  ) => Promise<ContextView>;
  commit?: (
    change: (tx: Tx, current: unknown) => unknown | Promise<unknown>,
    context: Context,
  ) => Promise<void>;
};

export function buildBillingUsageEvent(
  message: AssistantMessage,
  api: Pick<HookApi, "conversationId" | "taskId">,
  kind: "response" | "compaction",
): BillingUsageEvent {
  // pi-ai reports `usage.input` as UNCACHED input tokens, while CamelRun v2's usage &
  // pricing schema defines `inputTokens` as TOTAL input tokens (inclusive of cache tokens).
  const uncachedInputTokens = message.usage?.input ?? 0;
  const outputTokens = message.usage?.output ?? 0;
  const cacheReadTokens = message.usage?.cacheRead ?? 0;
  const cacheWriteTokens = message.usage?.cacheWrite ?? 0;
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  // OpenRouter's own charged cost (pi-ai flags it `totalFromProvider`) is authoritative for uncatalogued and
  // 0-or-variable-priced OpenRouter models; otherwise tokens x price. See responseCostUsd.
  const cost = responseCost(`${message.provider}/${message.model}`, message);
  const costUsd = cost.costUsd;

  return {
    conversationId: api.conversationId,
    taskId: api.taskId,
    provider: message.provider,
    model: message.model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    stopReason: message.stopReason,
    kind,
    ...(wasReasoningRetried(message) ? { reasoningRetried: true } : {}),
    ...(cost.pending ? { costPending: cost.pending } : {}),
    ...(cost.unknown ? { costUnknown: true as const } : {}),
  };
}

export interface SpendLimitExceededEvent {
  conversationId: number;
  taskId: number;
  spentUsd: number;
  spendLimitUsd: number;
  code: "run_spend_limit_exceeded";
}

export interface CamelRunBillingExtensionOptions {
  /** Active run's spend cap in USD. Omit or return `undefined` / `<= 0` for unlimited. */
  getSpendLimitUsd?: () => number | undefined;
  /** Optional external cumulative spend (e.g. VM ms + prior steps); if omitted, reads `UsageDoc` total. */
  getSpentUsd?: () => number;
  /** Called when `beforeRequest` trips the spend limit. */
  onSpendLimitExceeded?: (event: SpendLimitExceededEvent) => void | Promise<void>;
  /**
   * Non-blocking abort trigger (e.g. `(taskId) => harness.abortTask(taskId)`).
   * Called fire-and-forget when spend limit is exceeded so `runtime.signal` aborts
   * cleanly and prevents `GenerationTask` from issuing another provider request.
   */
  abortTask?: (taskId: number) => Promise<unknown> | void;
  standaloneCompactionBilling?: (provider: string, modelId: string) => Promise<{ isByok: boolean } | undefined>;
  /** Called in `afterResponse` for every terminal provider response. */
  onUsageRecorded?: (event: BillingUsageEvent) => void | Promise<void>;
  /**
   * A compaction task's bounded summary failed, so the hook declined rather than hand the oversized history to pi's
   * one-request summarizer. The task still completes (declined): the caller reads this to tell it from a no-op.
   */
  onCompactionFailed?: (event: { conversationId: number; taskId: number; reason: "summary_failed" | "spend_limit_exceeded"; message: string }) => void;
}

async function computeTotalSpentUsd(
  options: CamelRunBillingExtensionOptions,
  api: HookApi,
  context: Context,
): Promise<number> {
  if (options.getSpentUsd) {
    return options.getSpentUsd();
  }
  const usage = await api.snapshot(UsageDoc, api.conversationId, context);
  let total = 0;
  for (const modelUsage of Object.values(usage?.models ?? {})) {
    total += modelUsage?.cost?.total ?? 0;
  }
  for (const toolUsage of Object.values(usage?.tools ?? {})) {
    total += toolUsage?.cost?.total ?? 0;
  }
  return total;
}

function waitForAbortOrSettle(
  signal: AbortSignal | undefined,
  abortPromise: Promise<unknown>,
  maxMs = 10_000,
): Promise<void> {
  if (!signal || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    signal.addEventListener("abort", done, { once: true });
    void abortPromise.finally(done);
  });
}

export function createCamelRunBillingExtension(
  options: CamelRunBillingExtensionOptions,
): Extension {
  const checkSpendExceeded = async (
    api: Parameters<NonNullable<import("@earendil-works/pi-durable").GenerationHooks["beforeRequest"]>>[1],
    context: Context,
  ): Promise<{ exceeded: boolean; spentUsd: number; spendLimitUsd: number }> => {
    const spendLimitUsd = options.getSpendLimitUsd?.();
    if (spendLimitUsd === undefined || !Number.isFinite(spendLimitUsd) || spendLimitUsd < 0) {
      return { exceeded: false, spentUsd: 0, spendLimitUsd: Number.POSITIVE_INFINITY };
    }
    const spentUsd = await computeTotalSpentUsd(options, api, context);
    return { exceeded: spentUsd >= spendLimitUsd, spentUsd, spendLimitUsd };
  };

  return defineExtension({
    name: "camelrun-billing",
    hooks: [
      hook(GenerationTask, {
        async beforeRequest(request, api, context) {
          const check = await checkSpendExceeded(api, context);
          if (!check.exceeded) {
            // One giant tool output (a dump, a huge file read) must not make the request larger than the window:
            // cut it, head and tail kept, with a marker. Unchanged requests are sent as they are.
            const ref = (await api.snapshot(AgentDoc, api.conversationId, context))?.model;
            const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
            const capped = model ? capOversizedToolResults(request.messages, model.contextWindow) : undefined;
            return capped ? { messages: capped } : undefined;
          }

          await options.onSpendLimitExceeded?.({
            conversationId: api.conversationId,
            taskId: api.taskId,
            spentUsd: check.spentUsd,
            spendLimitUsd: check.spendLimitUsd,
            code: "run_spend_limit_exceeded",
          });

          if (options.abortTask) {
            // `abortTask` commits the abort mark (which aborts `context.abortSignal`) and then
            // awaits this invocation's completion. Wait until `context.abortSignal` actually flips
            // to `aborted` (so `runtime.hooks.each` rethrows instead of swallowing the error) or
            // `abortTask` settles early, without deadlocking on `abortTask`'s join.
            const abortPromise = Promise.resolve(options.abortTask(api.taskId)).catch(() => {});
            await waitForAbortOrSettle(context.abortSignal, abortPromise, 10_000);
          }

          throw new SpendLimitExceededError(check.spentUsd, check.spendLimitUsd);
        },
        async afterResponse(message, api) {
          await options.onUsageRecorded?.(buildBillingUsageEvent(message, api, "response"));
        },
      }),
      hook(CompactionTask, {
        async beforeCompact(compaction, api, context) {
          const check = await checkSpendExceeded(api, context);
          if (check.exceeded) {
            return { kind: "decline" };
          }

          const rt = api as CompactionHookRuntime;
          const agentState = await api.snapshot(AgentDoc, api.conversationId, context);
          const ref = agentState?.model;
          const models = api.models;
          const model = ref ? models.getModel(ref.provider, ref.modelId) : undefined;
          if (!ref || !model) {
            return undefined;
          }
          const thinkingLevel = agentState?.thinkingLevel ?? "off";
          const signal = rt.signal ?? context.abortSignal;
          const standaloneCompaction = await options.standaloneCompactionBilling?.(ref.provider, ref.modelId);

          // Reuse the EXACT same provider sessionId as GenerationTask (OpenAI/Azure prompt_cache_key).
          let sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
          if (sessionId === undefined && typeof rt.commit === "function") {
            await rt.commit(async (tx) => {
              sessionId = (await tx.doc(ProviderDoc, api.conversationId)).sessionId;
              return undefined;
            }, context);
          }

          // Record a compaction response's usage ONCE into pi.usage and the CamelRun billing ledger. Each response has
          // its own index, so the settlements of several responses of one task are not deduplicated into one.
          let responses = 0;
          const recordCompactionUsage = async (message: AssistantMessage) => {
            const billingEvent = buildBillingUsageEvent(message, api, "compaction");
            billingEvent.standaloneCompaction = standaloneCompaction;
            billingEvent.responseIndex = responses++;
            const hasUsage =
              billingEvent.inputTokens > 0 ||
              billingEvent.outputTokens > 0 ||
              billingEvent.costUsd > 0;
            if (!hasUsage) return;
            if (typeof rt.commit === "function" && message.usage) {
              const u = message.usage;
              const usageKey = `${message.provider}/${message.model}`;
              await rt.commit(async (tx) => {
                const totals = (await tx.doc(UsageDoc, api.conversationId)).models;
                const existing = Object.hasOwn(totals, usageKey) ? totals[usageKey] : undefined;
                if (!existing) {
                  totals[usageKey] = JSON.parse(JSON.stringify(u));
                } else {
                  existing.input += u.input;
                  existing.output += u.output;
                  existing.cacheRead += u.cacheRead;
                  existing.cacheWrite += u.cacheWrite;
                  existing.totalTokens += u.totalTokens;
                  if (u.cacheWrite1h !== undefined) {
                    existing.cacheWrite1h = (existing.cacheWrite1h ?? 0) + u.cacheWrite1h;
                  }
                  if (u.reasoning !== undefined) {
                    existing.reasoning = (existing.reasoning ?? 0) + u.reasoning;
                  }
                  existing.cost.input += u.cost.input;
                  existing.cost.output += u.cost.output;
                  existing.cost.cacheRead += u.cost.cacheRead;
                  existing.cost.cacheWrite += u.cost.cacheWrite;
                  existing.cost.total += u.cost.total;
                }
                return undefined;
              }, context);
            }
            await options.onUsageRecorded?.(billingEvent);
          };

          // pi-durable's own summarizer sends everything before the cut in one request. When that request could be
          // larger than the window (a long or imported thread, huge messages or tool-call arguments), summarize in
          // bounded chunks instead, on the same model; otherwise leave it to pi (undefined).
          const fitsDefault = fitsSingleSummaryRequest(compaction.messages, model);
          // The run's spend limit before every summary request after the first check (a chunk, a retry, pi's own).
          const assertSpendLeft = async () => {
            const spend = await checkSpendExceeded(api, context);
            if (!spend.exceeded) return;
            await options.onSpendLimitExceeded?.({
              conversationId: api.conversationId,
              taskId: api.taskId,
              spentUsd: spend.spentUsd,
              spendLimitUsd: spend.spendLimitUsd,
              code: "run_spend_limit_exceeded",
            });
            throw new SpendLimitExceededError(spend.spentUsd, spend.spendLimitUsd);
          };
          // A hook that throws is reported and skipped by pi, which then runs its own summarizer over the whole
          // history: a failure declines instead, and says so to the caller (idle and manual compaction report it).
          const declineFailed = (err: unknown) => {
            const spend = err instanceof SpendLimitExceededError;
            options.onCompactionFailed?.({
              conversationId: api.conversationId,
              taskId: api.taskId,
              reason: spend ? "spend_limit_exceeded" : "summary_failed",
              message: err instanceof Error ? err.message : String(err),
            });
            return { kind: "decline" as const };
          };
          const bounded = async () => {
            if (fitsDefault) {
              // pi's single request fits: it summarizes, unless the responses so far used up the run's limit.
              if (responses === 0) return undefined;
              try {
                await assertSpendLeft();
              } catch (err) {
                return declineFailed(err);
              }
              return undefined;
            }
            try {
              const { summary } = await summarizeBounded({
                models,
                model,
                messages: compaction.messages,
                instructions: compaction.instructions,
                reasoning: thinkingLevel,
                sessionId,
                signal,
                now: () => api.now(),
                onResponse: recordCompactionUsage,
                // The hook checked before any response; after one, every request checks again.
                beforeRequest: async () => {
                  if (responses > 0) await assertSpendLeft();
                },
              });
              return { kind: "summary" as const, summary };
            } catch (err) {
              if (signal?.aborted) throw err;
              console.warn("Bounded compaction failed", {
                conversationId: api.conversationId,
                taskId: api.taskId,
                error: err instanceof Error ? err.message : String(err),
              });
              // Never pi's one-request summarizer here: its request is larger than the window (`fitsDefault`).
              return declineFailed(err);
            }
          };

          // Overflow means the full live prefix already exceeded the model's context window: no prefix attempt.
          if (compaction.reason === "overflow") {
            return bounded();
          }

          if (typeof rt.context !== "function") {
            return bounded();
          }

          const view = await rt.context(api.conversationId, context);
          if (!view.messages || view.messages.length === 0) {
            return bounded();
          }

          const maxTokens = summaryMaxOutputTokens(model);
          // The live context as the generation sends it (giant tool results cut the same way, so the prefix matches).
          const liveMessages = capOversizedToolResults(view.messages, model.contextWindow) ?? view.messages;
          const prompt = buildPrefixPreservingCompactionPrompt(compaction.instructions);
          // The prefix-preserving request is the whole live context plus the prompt: only when that fits the window
          // (the newest response's real usage plus estimates of what follows it).
          const prefixTokens = estimateRequestTokens(liveMessages) + Math.ceil(prompt.length / 3) + maxTokens;
          if (prefixTokens > Math.floor(model.contextWindow * 0.95)) {
            return bounded();
          }

          const messages = [
            ...liveMessages,
            {
              role: "user" as const,
              content: [
                {
                  type: "text" as const,
                  text: prompt,
                },
              ],
              timestamp: api.now(),
            },
          ];

          const { deferred: _deferred, ...forwarded } = rt.settings?.stream ?? {};

          let message: AssistantMessage;
          try {
            message = await models.completeSimple(
              model,
              { messages },
              {
                ...forwarded,
                maxTokens,
                ...(signal ? { signal } : {}),
                ...(context.telemetry ? { telemetry: context.telemetry } : {}),
                ...(sessionId !== undefined ? { sessionId } : {}),
                ...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
                ...(model.provider === "openrouter"
                  ? {
                      onPayload: (payload: unknown) => {
                        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
                          return undefined;
                        }
                        const rec = payload as Record<string, unknown>;
                        const existingProvider =
                          rec.provider &&
                          typeof rec.provider === "object" &&
                          !Array.isArray(rec.provider)
                            ? (rec.provider as Record<string, unknown>)
                            : {};
                        return {
                          ...rec,
                          provider: { ...existingProvider, data_collection: "deny" },
                        };
                      },
                    }
                  : {}),
              },
            );
          } catch (err) {
            if (signal?.aborted) throw err;
            console.warn(
              "Prefix-preserving compaction request threw; falling back to default CompactionTask",
              {
                conversationId: api.conversationId,
                taskId: api.taskId,
                error: err instanceof Error ? err.message : String(err),
              },
            );
            return bounded();
          }

          signal?.throwIfAborted();
          await recordCompactionUsage(message);

          if (
            message.stopReason !== "stop" ||
            message.content.some((block) => block.type === "toolCall")
          ) {
            return bounded();
          }

          const summary = message.content
            .filter(
              (block): block is TextContent =>
                block.type === "text" && typeof block.text === "string",
            )
            .map((block) => block.text)
            .join("\n")
            .trim();
          if (!summary) {
            return bounded();
          }

          return { kind: "summary", summary };
        },
      }),
    ],
  });
}

// ---- 6. CamelRun MCP Extension (`@earendil-works/pi-mcp` + signed-runtime elicitation via ToolPark) ----

export interface CamelRunMcpExtensionOptions {
  env: Env;
  agent: AgentConfig;
  getRunId?: () => string;
  getActor?: () => string | undefined;
  /** A channel turn's origin, signed into the tool identity token as `origin`. */
  getOrigin?: () => Record<string, unknown> | undefined;
  defaultInputTimeoutMs?: number;
  onInputRequired?: (event: HumanInputRequiredEvent) => void | Promise<void>;
  /** Called when a parked MCP input wakes expired (pi owns expiry; the call returns an `input_expired` error). */
  onInputExpired?: (inputId: string) => void | Promise<void>;
  /**
   * Called when an MCP request was redirected to another origin and its credentials (`Authorization`, vault and custom
   * headers) were dropped from that hop. Once per run, server and origin; the run records a warning.
   */
  onCredentialsDropped?: (event: McpCredentialsDropped) => void;
  /** Called if MCP tool discovery fails for any server (so callers do not cache an empty toolset). */
  onDiscoveryError?: (serverName: string, error: unknown) => void;
  fetch?: typeof globalThis.fetch;
  /** Default `deferred` flag for MCP tools (when `tool_search` builtin is enabled). */
  deferByDefault?: boolean;
}

type SignedMcpCheckpoint = {
  inputId: string;
  mode: "approval" | "form" | "url";
  key?: string;
  sealedState?: string;
};

function formatMcpCallResult(res: unknown): ToolExecutionResult {
  if (res && typeof res === "object" && Array.isArray((res as { content?: unknown }).content)) {
    const blocks = (res as { content: Array<Record<string, unknown>> }).content;
    const hasImages = blocks.some(
      (b) => b && b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string",
    );
    if (hasImages) {
      const output: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
      const textParts: string[] = [];
      const imageDims: string[] = [];
      for (const b of blocks) {
        if (b.type === "text" && typeof b.text === "string" && b.text) {
          textParts.push(b.text);
        } else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
          const hdr = imageHeader(Buffer.from(b.data, "base64"));
          if (hdr) imageDims.push(`[image ${hdr.width}×${hdr.height}]`);
        }
      }
      const headerText = [...textParts, ...imageDims].join("\n").trim();
      if (headerText) output.push({ type: "text", text: headerText });
      for (const b of blocks) {
        if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
          output.push({ type: "image", mimeType: b.mimeType, data: b.data });
        }
      }
      return { output };
    }
  }
  return textOutput(res);
}

class McpExtensionRequestError extends Schema.TaggedError<McpExtensionRequestError>()("McpExtensionRequestError", {
  cause: Schema.Defect(),
}) {}

const mcpRequest = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new McpExtensionRequestError({ cause }) });

interface McpFetchRedirectPolicy {
  server: { name: string; url: string };
  network?: AgentConfig["network"];
  onCredentialsDropped?: (event: McpCredentialsDropped) => void;
}

const fetchMcp = Effect.fn("PiMcp.fetch")(function*(
  env: WebhookUrlEnv,
  base: typeof globalThis.fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  ms: number,
  signal: AbortSignal | null | undefined,
  maxBytes: number,
  redirects?: McpFetchRedirectPolicy,
) {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const res = yield* mcpRequest(() => fetchMcpWithRedirects(
    base,
    input,
    { ...init, signal: withDeadline(ms, init?.signal ?? signal) },
    {
      env,
      server: redirects?.server ?? { name: "mcp", url: rawUrl },
      network: redirects?.network ?? null,
      onCredentialsDropped: redirects?.onCredentialsDropped,
    },
  ));
  return boundResponseBody(res, maxBytes);
});

/**
 * The fetch of an MCP transport: the SSRF guard and the agent's network policy on every redirect hop, at most
 * `MAX_MCP_REDIRECTS` hops, credentials only on the server's own origin (`lib/mcp-redirect.ts`), a deadline and a
 * bounded body.
 */
export function createSafeMcpFetch(
  env: WebhookUrlEnv,
  ms: number,
  base: typeof globalThis.fetch = globalThis.fetch,
  signal?: AbortSignal | null,
  maxBytes = EGRESS_DEADLINES.mcpResponseBytes,
  redirects?: McpFetchRedirectPolicy,
): typeof globalThis.fetch {
  return (input, init) => Effect.runPromise(fetchMcp(env, base, input, init, ms, signal, maxBytes, redirects).pipe(
    Effect.mapError(error => error.cause),
  ));
}

/** One `onCredentialsDropped` call per run, server and target origin. */
function credentialsDroppedOnce(options: CamelRunMcpExtensionOptions): ((event: McpCredentialsDropped) => void) | undefined {
  const report = options.onCredentialsDropped;
  const seen = new Set<string>();
  return (event) => {
    const key = `${options.getRunId?.() ?? ""} ${event.server} ${event.toOrigin}`;
    if (seen.has(key)) return;
    seen.add(key);
    console.warn("MCP redirect to another origin: credentials dropped", event);
    report?.(event);
  };
}

async function discoverStandardMcpTools(
  server: McpServerSpec,
  options: CamelRunMcpExtensionOptions,
  signal?: AbortSignal,
): Promise<ToolRegistration[]> {
  const safeUrl = assertSafeWebhookUrl(server.url, options.env).toString();
  const fetchImpl = options.fetch;
  const redirects = { server, network: options.agent.network, onCredentialsDropped: options.onCredentialsDropped };
  const client = new McpClient({ name: "camelrun-v2", version: "2.0.0" });
  // Sealed header values (V2-L16) are opened for each transport only; one that can't be opened fails the turn by name.
  const opened = await openToolHeaders(options.env, options.agent.tenantId, { kind: "mcp", name: server.name }, server.headers);
  // A vault `mcp_oauth` server: its token comes from a provider that refreshes it after a 401 (compat/vault-oauth.ts),
  // shared by discovery and every call of this toolset, so a refreshed token is used by the requests after it.
  const oauthRef = vaultOAuthRefOf(server.vaultOAuth);
  const oauthUrlKey = oauthRef ? mcpUrlKey(server.url) : null;
  const authProvider = oauthRef && oauthUrlKey
    ? new VaultOAuthProvider(options.env, options.agent.tenantId, oauthRef, oauthUrlKey, splitAuthorization(opened).authorization)
    : undefined;
  const transportHeaders = (h: Record<string, string> | undefined) => (authProvider ? splitAuthorization(h).rest : h);
  const headers = transportHeaders(opened);
  // connect() takes no signal; the deadline, SSRF check, redirect checks and size cap ride on the transport's fetch.
  const transport = new StreamableHttpTransport({
    url: safeUrl,
    headers,
    ...(authProvider ? { authProvider } : {}),
    openGetStream: false,
    fetch: createSafeMcpFetch(options.env, EGRESS_DEADLINES.mcpDiscoveryMs, fetchImpl, signal, undefined, redirects),
  });

  try {
    await client.connect(transport);
    const listed = await client.listTools({ signal });
    const tools: ToolRegistration[] = [];

    for (const remoteTool of listed) {
      if (server.allowTools && !server.allowTools.includes(remoteTool.name)) continue;
      if (server.denyTools?.includes(remoteTool.name)) continue;
      const qualifiedName = `${server.name}__${remoteTool.name}`;
      const parameters = normalizeMcpInputSchema(remoteTool.inputSchema) as unknown as JsonObject;
      const remoteName = remoteTool.name;

      const deferred = server.deferred ?? options.deferByDefault ?? false;
      tools.push(
        defineTool({
          name: qualifiedName,
          description: remoteTool.description || `MCP tool ${remoteName} from ${server.name}`,
          parameters,
          ...(deferred ? { deferred: true as const } : {}),
          async execute(args, _api, context) {
            const callUrl = assertSafeWebhookUrl(server.url, options.env).toString();
            const callClient = new McpClient({ name: "camelrun-v2", version: "2.0.0" });
            const callTransport = new StreamableHttpTransport({
              url: callUrl,
              headers: transportHeaders(await openToolHeaders(options.env, options.agent.tenantId, { kind: "mcp", name: server.name }, server.headers)),
              ...(authProvider ? { authProvider } : {}),
              openGetStream: false,
              fetch: createSafeMcpFetch(
                options.env,
                EGRESS_DEADLINES.mcpCallMs,
                fetchImpl,
                context.abortSignal,
                undefined,
                redirects,
              ),
            });
            try {
              await callClient.connect(callTransport);
              const result = await callClient.callTool(
                remoteName,
                (args ?? {}) as Record<string, unknown>,
                { signal: context.abortSignal },
              );
              const llmContent = toLlmContent(result);
              const imageDims: string[] = [];
              for (const block of llmContent) {
                if (block.type === "image" && typeof block.data === "string") {
                  const hdr = imageHeader(Buffer.from(block.data, "base64"));
                  if (hdr) imageDims.push(`[image ${hdr.width}×${hdr.height}]`);
                }
              }
              if (imageDims.length > 0) {
                const firstTextIdx = llmContent.findIndex((b) => b.type === "text");
                if (firstTextIdx >= 0) {
                  const prev = llmContent[firstTextIdx] as { type: "text"; text: string };
                  llmContent[firstTextIdx] = {
                    type: "text",
                    text: `${prev.text}\n${imageDims.join("\n")}`,
                  };
                } else {
                  llmContent.unshift({ type: "text", text: imageDims.join("\n") });
                }
              }
              return {
                output: llmContent,
                ...(result.isError ? { isError: true } : {}),
              };
            } finally {
              await callClient.close().catch(() => {});
            }
          },
        }) as unknown as ToolRegistration,
      );
    }

    return tools;
  } catch (streamableErr) {
    if (
      (streamableErr instanceof ApiError && streamableErr.code === "invalid_webhook_url") ||
      streamableErr instanceof ResponseTooLargeError
    ) {
      throw streamableErr;
    }
    // A vault OAuth refresh that failed is reported by its name; the stateless fallback would only resend the token
    // the server just rejected.
    if (isVaultOAuthError(streamableErr)) {
      options.onDiscoveryError?.(server.name, streamableErr);
      return [];
    }
    // Fallback to stateless JSON-RPC discovery/invocation for lightweight HTTP MCP servers
    try {
      const discovered = await discoverMcpTools(
        options.env,
        { ...options.agent, mcpServers: [server] },
        signal,
        { onCredentialsDropped: options.onCredentialsDropped },
      );
      if (discovered.length === 0) {
        // Note: `discoverMcpTools` swallows errors for non-auth servers and returns `[]`.
        // Verify reachability or report discovery failure when streamable transport already failed.
        options.onDiscoveryError?.(server.name, streamableErr);
      }
      const deferred = server.deferred ?? options.deferByDefault ?? false;
      return discovered.map((d) =>
        defineTool({
          name: d.qualifiedName,
          description: d.schema.description,
          parameters: d.schema.parameters as unknown as JsonObject,
          ...(deferred ? { deferred: true as const } : {}),
          async execute(args, api, context) {
            const runId = options.getRunId?.() ?? `run_${api.conversationId}`;
            const actor = options.getActor?.();
            const res = await invokeMcpTool(
              d,
              (args ?? {}) as Record<string, unknown>,
              {
                env: options.env,
                agent: options.agent,
                call: { runId, callId: api.callId, actor, origin: options.getOrigin?.() },
                onCredentialsDropped: options.onCredentialsDropped,
              },
              context.abortSignal,
            );
            return formatMcpCallResult(res);
          },
        }) as unknown as ToolRegistration,
      );
    } catch (fallbackErr) {
      options.onDiscoveryError?.(server.name, fallbackErr);
      return [];
    }
  } finally {
    await client.close().catch(() => {});
  }
}

/** An error named by a vault OAuth refresh (`mcp_oauth_reauth_required`, `mcp_oauth_refresh_failed`), or one caused by it. */
function isVaultOAuthError(err: unknown): boolean {
  for (let e = err, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (e instanceof ApiError && e.code.startsWith("mcp_oauth_")) return true;
    if (e instanceof Error && /^mcp_oauth_(?:reauth_required|refresh_failed):/.test(e.message)) return true;
  }
  return false;
}

function buildSignedRuntimeMcpTool(
  discovered: DiscoveredMcpTool,
  options: CamelRunMcpExtensionOptions,
): ToolRegistration {
  const timeoutMs = options.defaultInputTimeoutMs ?? 14 * 24 * 60 * 60 * 1000;
  const deferred = discovered.server.deferred ?? options.deferByDefault ?? false;

  return defineTool<Record<string, unknown>, JsonValue, SignedMcpCheckpoint>({
    name: discovered.qualifiedName,
    description: discovered.schema.description,
    parameters: discovered.schema.parameters,
    ...(deferred ? { deferred: true as const } : {}),
    async execute(
      args,
      api: ToolExecutionApi<JsonValue, SignedMcpCheckpoint>,
      context: Context,
    ): Promise<ToolExecutionResult | ToolPark<SignedMcpCheckpoint>> {
      const runId = options.getRunId?.() ?? `run_${api.conversationId}`;
      const actor = options.getActor?.();

      let approval: ToolApproval | undefined;
      let mcpInput: McpInputResponse | undefined;

      if (api.wake && api.checkpoint) {
        const sig = await api.readSignal(HumanInputSignal, api.checkpoint.inputId, context);
        if (!sig || sig.kind === "expired" || api.wake.reason === "expired") {
          await options.onInputExpired?.(api.checkpoint.inputId);
          return {
            isError: true,
            output: [
              {
                type: "text",
                text: `MCP input request for '${discovered.qualifiedName}' expired.`,
              },
            ],
            diagnostics: [
              {
                severity: "error",
                code: "input_expired",
                message: "MCP human input expired",
              },
            ],
          };
        }

        const val = sig.value;
        if (api.checkpoint.mode === "approval") {
          if (val.approved !== true && val.action !== "accept") {
            return {
              isError: true,
              output: [{ type: "text", text: `MCP tool '${discovered.qualifiedName}' denied.` }],
              diagnostics: [
                { severity: "error", code: "denied", message: "Approval denied by human" },
              ],
            };
          }
          approval = {
            input: api.checkpoint.inputId,
            by: { id: val.actor ?? actor ?? options.agent.id },
            at: val.at,
          };
        } else {
          const requestState = api.checkpoint.sealedState
            ? await openSecret(api.checkpoint.sealedState, vaultSecret(options.env))
            : undefined;
          const action: "accept" | "decline" =
            val.action === "decline" || val.approved === false ? "decline" : "accept";
          mcpInput = {
            key: api.checkpoint.key!,
            ...(requestState !== undefined ? { requestState } : {}),
            response: {
              action,
              ...(val.content !== undefined
                ? { content: val.content }
                : val.answer !== undefined
                  ? { content: val.answer }
                  : {}),
            },
          };
        }
      }

      try {
        const res = await invokeMcpTool(
          discovered,
          (args ?? {}) as Record<string, unknown>,
          {
            env: options.env,
            agent: options.agent,
            call: { runId, callId: api.callId, actor, approval, origin: options.getOrigin?.() },
            onCredentialsDropped: options.onCredentialsDropped,
          },
          context.abortSignal,
          mcpInput,
        );
        return formatMcpCallResult(res);
      } catch (error) {
        if (!(error instanceof McpInputRequired)) throw error;

        // Memoized per park round (keyed by the checkpoint we woke from) so a replayed execute() keeps the same
        // inputId and deadline instead of minting a second input row.
        const round = api.checkpoint?.inputId ?? "first";
        const inputId = await api.memo(`mcp.inputId:${round}`, `inp_${randomId("mcp", 8)}`, context);
        const expiresAt = await api.memo(`mcp.until:${round}`, api.now() + timeoutMs, context);

        if (error.input.method === "agent-runtime/approval") {
          if (approval) {
            throw new Error(`MCP tool '${discovered.qualifiedName}' requested approval again`);
          }
          await options.onInputRequired?.({
            inputId,
            taskId: api.taskId,
            conversationId: api.conversationId,
            toolCallId: api.callId,
            toolName: discovered.qualifiedName,
            kind: "approval",
            prompt: {
              tool: discovered.qualifiedName,
              args,
              message: `Approve execution of tool '${discovered.qualifiedName}'?`,
            },
            expiresAt,
            mcpInput: { mode: "approval", url: discovered.server.url },
          });
          return {
            kind: "sleep",
            checkpoint: { inputId, mode: "approval" },
            signals: [HumanInputSignal.key(inputId)],
            until: expiresAt,
          };
        }

        const sealedState =
          error.requestState === undefined
            ? undefined
            : await sealSecret(error.requestState, vaultSecret(options.env));
        const elicitation = error.input.params;
        await options.onInputRequired?.({
          inputId,
          taskId: api.taskId,
          conversationId: api.conversationId,
          toolCallId: api.callId,
          toolName: discovered.qualifiedName,
          kind: "question",
          prompt: {
            tool: discovered.qualifiedName,
            question: elicitation.message,
            elicitation,
          },
          expiresAt,
          mcpInput: {
            mode: elicitation.mode,
            key: error.key,
            url: discovered.server.url,
          },
        });
        return {
          kind: "sleep",
          checkpoint: {
            inputId,
            mode: elicitation.mode,
            key: error.key,
            ...(sealedState !== undefined ? { sealedState } : {}),
          },
          signals: [HumanInputSignal.key(inputId)],
          until: expiresAt,
        };
      }
    },
  }) as unknown as ToolRegistration;
}

const discoverMcpExtension = Effect.fn("PiMcp.discoverExtension")(function*(
  options: CamelRunMcpExtensionOptions,
  signal?: AbortSignal,
) {
  const discoveredOptions = { ...options, onCredentialsDropped: credentialsDroppedOnce(options) };
  const servers = options.agent.mcpServers ?? [];
  const genericServers = servers.filter((s) => s.auth?.type !== "runtime");
  const signedServers = servers.filter((s) => s.auth?.type === "runtime");

  const [genericToolLists, signedDiscovered] = yield* Effect.all([
    Effect.forEach(genericServers, server => mcpRequest(() => discoverStandardMcpTools(server, discoveredOptions, signal)), {
      concurrency: "unbounded",
    }),
    signedServers.length > 0
      ? mcpRequest(() => discoverMcpTools(options.env, { ...options.agent, mcpServers: signedServers }, signal, {
          onCredentialsDropped: discoveredOptions.onCredentialsDropped,
        }))
      : Effect.succeed([]),
  ], { concurrency: "unbounded" });

  const tools: ToolRegistration[] = [
    ...genericToolLists.flat(),
    ...signedDiscovered.map((d) => buildSignedRuntimeMcpTool(d, discoveredOptions)),
  ];

  return defineExtension({
    name: "camelrun-mcp",
    namespace: {
      name: "mcp",
      description: "Remote Model Context Protocol (MCP) tools",
    },
    tools,
  });
});

/**
 * Discovers MCP tools across both generic Streamable HTTP MCP servers (via `@earendil-works/pi-mcp`)
 * and CamelRun signed-runtime MCP servers (`auth: { type: "runtime" }`, bridged onto `ToolPark` + `HumanInputSignal`).
 */
export function createCamelRunMcpExtension(
  options: CamelRunMcpExtensionOptions,
  signal?: AbortSignal,
): Promise<Extension> {
  return Effect.runPromise(discoverMcpExtension(options, signal).pipe(Effect.mapError(error => error.cause)));
}

// ---- 7. CamelRun Browser Extension (wraps `browser.ts` 10 discrete `browser_*` tools) ----

export interface CamelRunBrowserExtensionOptions {
  env: Env;
  tenantId: string;
  agentId: string;
  ensureRepo: () => Promise<{ repoId: string; lineage: string; branch: string }>;
  /** Read-only workspace policy: screenshots are refused into read-only content. */
  getWorkspaceAccess?: () => WorkspaceAccess | undefined;
  onFilesChanged?: (files: string[]) => void;
  onRepoCommit?: (repoId: string, commit: string) => void | Promise<void>;
  /**
   * MONEY: each Browser Run response of a tool call (its engine and reported browser time), for billing. `response`
   * numbers the call's responses from 0 (a browser tool makes one), so each has a stable id.
   */
  onBrowserUsage?: (usage: BrowserUsage, callId: string, response: number) => void;
  /** The agent's browser provider (its `browser` setting), resolved per call; default Cloudflare Browser Run. */
  getBrowserProvider?: () => Promise<BrowserProvider>;
  /** Interactive sessions (`browser_open` and the rest, `browser-session/`); without it only the stateless tools exist. */
  sessions?: BrowserSessionToolOptions;
}

export function createCamelRunBrowserExtension(
  options: CamelRunBrowserExtensionOptions,
): Extension {
  const sessions = options.sessions;
  const tools: ToolRegistration[] = BROWSER_TOOL_SCHEMAS.map((raw) => (sessions ? withSessionForm(raw) : raw)).map((schema) =>
    defineTool({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      async execute(args, api, context) {
        if (sessions) {
          const viaSession = await sessionFormCall(schema.name, (args ?? {}) as Record<string, unknown>, sessions, api.callId);
          if (viaSession) return textOutput(viaSession);
        }
        const provider = options.getBrowserProvider ? await options.getBrowserProvider() : undefined;
        let response = 0;
        const result = await executeBrowserTool(
          options.env,
          schema.name as Parameters<typeof executeBrowserTool>[1],
          (args ?? {}) as Record<string, unknown>,
          {
            signal: context.abortSignal,
            ...(provider ? { provider } : {}),
            onUsage: (usage) => options.onBrowserUsage?.(usage, api.callId, response++),
            saveScreenshot: async ({ path: rawPath, contentType, base64, url }) => {
              const path = normalizeRepoPath(rawPath);
              assertScreenshotPathExtension(path, contentType);
              assertWorkspaceWritable(options.getWorkspaceAccess?.(), { puts: [{ path }] });
              const { repoId, lineage, branch } = await options.ensureRepo();
              const cfs = new CamelFsClient(options.env, options.tenantId);
              const out = await cfs.write(lineage, {
                ref: branch,
                holder: options.agentId,
                author: `agent:${options.agentId}`,
                message: `browser screenshot ${url.slice(0, 80)} -> ${path}`,
                puts: [{ path, base64, mode: 0o644 }],
              });
              options.onFilesChanged?.(out.changed);
              await options.onRepoCommit?.(repoId, out.commit);
              return path;
            },
          },
        );
        return textOutput(result);
      },
    }) as unknown as ToolRegistration,
  );

  if (sessions) tools.push(...sessionToolRegistrations(sessions, textOutput));

  return defineExtension({
    name: "camelrun-browser",
    namespace: {
      name: "browser",
      description: sessions
        ? "Interactive browser sessions (open, snapshot with element refs, click, type, navigate, wait, screenshot, tabs, logins kept in profiles) and one-shot page markdown, screenshots and extraction (Cloudflare Browser Run, or the account's own CDP browser)"
        : "Browser navigation, extraction, markdown, and screenshots (Cloudflare Browser Run, or the account's own CDP browser)",
    },
    tools,
  });
}

// ---- 8. CamelRun Delegate Extension (`delegate`, `spawn_agent`, `send_message`, `wait_agent`) ----

export interface CamelRunDelegateExtensionOptions {
  env: Env;
  /** Live config getter (preferred so config updates after extension install are reflected). */
  getConfig?: () => AgentConfig;
  /** Static fallback config if `getConfig` is not supplied. */
  config?: AgentConfig;
  getRunId?: () => string;
  /** Returns the parent run's remaining USD spend budget, or `undefined` when unbounded. */
  /** The run's budget left after its spend and reservations, not counting the reservation `exceptReservation`. */
  getRemainingBudgetUsd?: (exceptReservation?: string) => number | undefined;
  /** Reserves USD budget for an in-flight or unsettled delegated child run. */
  reserveDelegatedBudgetUsd?: (amountUsd: number, reservationKey: string) => void;
  /** Releases a previously reserved delegated child budget entry. */
  releaseDelegatedBudgetUsd?: (reservationKey: string) => void;
  /** Accounts child run spend (delta-aware) against the parent run's spend limit tracker. */
  recordDelegatedSpendUsd?: (
    costUsd: number,
    childRunId?: string,
    opts?: { terminal?: boolean },
  ) => void;
  recordChildAgent?: (entry: {
    id: string;
    childAgentId: string;
    childAgentKey: string;
    parentRunId: string;
    status: string;
    result: unknown;
  }) => void;
  getChildAgent?: (idOrAgentId: string) => {
    id: string;
    childAgentId: string;
    childAgentKey: string;
    status: string;
    result: unknown;
  } | null;
  /** A tool call parks on a signal until `until`: lets the host's run watch leave the parked run alone. */
  onPark?: (info: { taskId: number; kind: string; until: number }) => void;
  /** The parked call woke, finished or was cancelled. */
  onUnpark?: (taskId: number) => void;
  /** How long `delegate` waits for the child before it gives up and aborts it (default 6 h). */
  delegateTimeoutMs?: number;
  /** How long `wait_agent` waits for the child's run (default 30 s, as its former polling loop did). */
  waitAgentTimeoutMs?: number;
  /** Optional custom handler for tests or specialized delegation routing. */
  onDelegate?: (args: {
    synchronous: boolean;
    prompt: string;
    definition?: string;
    key?: string;
    model?: string;
    instructions?: string;
    forkRepo?: boolean;
  }) => Promise<unknown>;
}

async function upsertChildAgent(
  env: Env,
  tenantId: string,
  key: string,
  opts: {
    existingId?: string | null;
    model: string;
    keyScope?: string | null;
    instructions: string;
    language?: string | null;
    builtins: BuiltinSuite[];
    builtinTools?: string[];
    network?: AgentConfig["network"];
    webTools?: AgentConfig["webTools"];
    workspace?: AgentConfig["workspace"];
    instanceType?: AgentConfig["instanceType"];
    /** The parent's vault environment variables: a session's credentials apply to every thread, as at Anthropic. */
    egressSecrets?: AgentConfig["egressSecrets"];
    skills?: string[];
    compactThresholdTokens?: number;
    compactOnIdle?: Partial<CompactOnIdleConfig> | null;
    tools?: AgentUpsertInput["tools"];
    mcpServers?: AgentUpsertInput["mcpServers"];
    browser?: AgentConfig["browser"];
    search?: AgentConfig["search"];
    definitionSlug?: string | null;
    spendLimitUsd?: number;
    repoId: string | null;
    lineage: string | null;
    branch: string;
  },
): Promise<{ id: string; key: string }> {
  const tenantStub = getTenantStub(env, tenantId);
  const existingId = opts.existingId !== undefined ? opts.existingId : (await tenantStub.resolveAgent(key))?.id ?? null;
  const id = existingId ?? randomId("agt", 8);
  const followsDefault = requestsDefaultModel(opts.model);
  const model = followsDefault ? concreteModelId((await tenantStub.getMe()).defaultModel, env) : opts.model;
  const indexedModel = followsDefault ? "camelrun/default" : model;
  // A child never has more egress or write access than its parent: its object confirms the parent's network and
  // workspace policy before anything is written and after init, as on a direct create (lib/agent-policy.ts), so a
  // child on older code is refused (503 sandbox_policy_unconfirmed) and never started.
  const policy = {
    network: opts.network ?? null,
    // Its own web tool lists bound by its parent's (combineWebTools); null clears a stale one.
    webTools: opts.webTools ?? null,
    workspace: hasWorkspacePolicy(opts.workspace) ? opts.workspace! : null,
    // Its VMs start at the parent's instance type (null clears a stale one), confirmed as the policy above.
    instanceType: opts.instanceType ?? null,
  };
  const stub = getAgentStub(env, id);
  await assertAgentPolicySupported(stub, policy);

  if (!existingId) {
    const { token, tokenHash } = await mintAgentToken(tenantId, id);
    const sealedToken = await sealSecret(token, vaultSecret(env));
    await tenantStub.upsertAgentIndex({
      id,
      key,
      tokenHash,
      sealedToken,
      model: indexedModel,
      keyScope: opts.keyScope,
      repoId: opts.repoId,
      branch: opts.branch,
      definitionSlug: opts.definitionSlug ?? null,
    });
  }

  const result = await stub.initAgent({
    id,
    tenantId,
    key,
    model,
    followsDefault,
    defaultModel: followsDefault ? model : undefined,
    ...(opts.keyScope !== undefined ? { keyScope: opts.keyScope } : {}),
    instructions: opts.instructions,
    ...(opts.language !== undefined ? { language: opts.language } : {}),
    definition: opts.definitionSlug ?? undefined,
    builtins: opts.builtins,
    ...(opts.builtinTools ? { builtinTools: opts.builtinTools } : {}),
    // The parent's network policy (null clears a stale one), and its workspace policy: on the parent's repo a
    // writable child could change what the parent may not.
    ...policy,
    egressSecrets: opts.egressSecrets ?? null,
    skills: opts.skills,
    compactThresholdTokens: opts.compactThresholdTokens,
    compactOnIdle: opts.compactOnIdle,
    tools: opts.tools,
    mcpServers: opts.mcpServers,
    ...(opts.browser ? { browser: opts.browser } : {}),
    ...(opts.search ? { search: opts.search } : {}),
    ...(opts.spendLimitUsd !== undefined ? { spendLimitUsd: opts.spendLimitUsd } : {}),
    repoId: opts.repoId,
    lineage: opts.lineage,
    branch: opts.branch,
  });
  assertAgentPolicyStored(policy, result.config);
  assertEgressSecretsStored(opts.egressSecrets ?? null, result.config.egressSecrets);
  if (!existingId && followsDefault) await correctDefaultModelSnapshot(tenantStub, result.config);

  return { id, key };
}

const DELEGATE_WAIT_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** A child cannot delegate further, so none of the delegate tools are listed for it. */
const DELEGATE_TOOLS = new Set<string>(["delegate", "spawn_agent", "send_message", "wait_agent"]);
const WAIT_AGENT_TIMEOUT_MS = 30_000;

type RunRecordLike = { id?: string; status?: string; usage?: { costUsd?: number }; text?: string; output?: unknown; filesChanged?: unknown };

/** What a parent stops waiting at: the run ended, or needs input (what `wait_agent` always returned on). */
function isSettledChildStatus(status: unknown): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "input_required";
}

function waitAgentSchema() {
  return obj(
    {
      childId: str({ description: "Child handle ID or child agent ID" }),
      runId: opt(str({ description: "Optional specific run ID to wait for" })),
    },
    { open: true },
  );
}

export function createCamelRunDelegateExtension(
  options: CamelRunDelegateExtensionOptions,
): Extension {
  const delegateParams = obj(
    {
      prompt: str({ description: "Task prompt for the child agent" }),
      definition: opt(str({ description: "Optional named agent definition slug" })),
      key: opt(str({ description: "Optional child agent key" })),
      model: opt(str({ description: "Optional model override" })),
      instructions: opt(str({ description: "Optional system instructions override" })),
      forkRepo: opt(bool({ description: "Whether to fork the parent repository" })),
    },
    { open: true },
  );

  const resolveChildSpendLimit = (baseLimit?: number, exceptReservation?: string): number | undefined => {
    const remaining = options.getRemainingBudgetUsd?.(exceptReservation);
    const finiteBase =
      typeof baseLimit === "number" && Number.isFinite(baseLimit) && baseLimit >= 0
        ? baseLimit
        : undefined;
    const finiteRemaining =
      typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0
        ? Math.max(0, remaining)
        : undefined;
    if (finiteBase !== undefined && finiteRemaining !== undefined) {
      return Math.min(finiteBase, finiteRemaining);
    }
    return finiteRemaining ?? finiteBase;
  };

  const isTerminalChildStatus = (status: unknown): boolean =>
    status === "completed" || status === "failed" || status === "cancelled";

  const recordChildSpend = (
    rec: { id?: string; status?: string; usage?: { costUsd?: number } } | null | undefined,
    terminal?: boolean,
  ): void => {
    const isTerminal = terminal ?? isTerminalChildStatus(rec?.status);
    const rawCost = rec?.usage?.costUsd;
    const costUsd = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
    if (costUsd > 0) {
      options.recordDelegatedSpendUsd?.(costUsd, rec?.id, { terminal: isTerminal });
    } else if (isTerminal && rec?.id) {
      // Release any reserved budget for a child run that settled with $0 spend.
      options.recordDelegatedSpendUsd?.(0, rec.id, { terminal: true });
      options.releaseDelegatedBudgetUsd?.(rec.id);
    }
  };

  const reserveUnsettledChildBudget = (
    rec: { id?: string; status?: string; usage?: { costUsd?: number } } | null | undefined,
    childSpendLimit: number | undefined,
  ): void => {
    if (childSpendLimit === undefined || !rec?.id || isTerminalChildStatus(rec.status)) return;
    const rawCost = rec.usage?.costUsd;
    const alreadySpent =
      typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
    const remainingReservation = Math.max(0, Number((childSpendLimit - alreadySpent).toFixed(8)));
    if (remainingReservation > 0) {
      options.reserveDelegatedBudgetUsd?.(remainingReservation, rec.id);
    }
  };

  type DelegateArgs = {
    prompt: string;
    definition?: string;
    key?: string;
    model?: string;
    instructions?: string;
    forkRepo?: boolean;
  };

  /** What a parked `delegate` call decides before it touches anything outside, memoized so a rerun finds the same child. */
  type DelegatePlan = {
    handleId: string;
    childKey: string;
    idempotencyKey: string;
    deadline: number;
  };
  type DelegateStarted = {
    runId: string;
    childAgentId: string;
    childKey: string;
    handleId: string;
  };

  const parkTimeouts = {
    delegate: options.delegateTimeoutMs ?? DELEGATE_WAIT_TIMEOUT_MS,
    waitAgent: options.waitAgentTimeoutMs ?? WAIT_AGENT_TIMEOUT_MS,
  };

  /**
   * Create (or find) the child agent and start its run. `park` is set for `delegate`: the run starts through
   * `startDelegatedRun`, which makes the child tell the parent task when the run settles.
   */
  /**
   * Under a roster (`AgentConfig.delegateRoster`) the call must name a listed definition, and the child's handle and key
   * come from the run and tool call (`lib/delegate-roster.ts`). Null without a roster.
   */
  const rosterIds = (args: DelegateArgs, callId: string): { handleId: string; childKey: string } | null => {
    const config = options.getConfig?.() ?? options.config;
    const roster = config?.delegateRoster;
    if (!roster) return null;
    const def = assertDelegateAllowed(roster, args);
    const handleId = delegateHandleId(options.getRunId?.() ?? "", callId);
    return { handleId, childKey: rosterChildKey(def, handleId) };
  };

  const startChild = async (
    args: DelegateArgs,
    park?: { plan: DelegatePlan; taskId: number },
    ids?: { handleId: string; childKey: string } | null,
  ) => {
    const { env } = options;
    const config = options.getConfig?.() ?? options.config;
    if (!config) {
      throw new Error("Agent configuration is not available for delegation");
    }
    // Checked again here: a roster set after the plan was memoized still applies.
    if (config.delegateRoster) assertDelegateAllowed(config.delegateRoster, args);
    const tenantStub = getTenantStub(env, config.tenantId);
    const defSlug = args.definition?.trim() || undefined;
    const defEntry = defSlug ? await tenantStub.getDefinition(defSlug) : null;
    if (config.delegateRoster && !defEntry) throw new Error(`Agent definition '${defSlug}' no longer exists`);
    const defCfg = defEntry?.config;
    const childKey = park?.plan.childKey ?? ids?.childKey ?? (args.key?.trim() || `${config.key}__sub_${randomId("c", 4)}`);
    const existingTarget = await tenantStub.resolveAgent(childKey);
    if (existingTarget) {
      const knownChild =
        options.getChildAgent?.(existingTarget.id) ?? options.getChildAgent?.(childKey) ?? null;
      if (existingTarget.id === config.id || !knownChild || knownChild.childAgentId !== existingTarget.id) {
        throw new Error(
          `Cannot delegate to key '${childKey}': an unrelated agent with this key already exists`,
        );
      }
    }
    const model = args.model ?? defCfg?.model ?? config.model;
    const instructions = args.instructions ?? defCfg?.instructions ?? config.instructions;
    const childBuiltins = (defCfg?.builtins ?? config.builtins).filter((b) => b !== "delegate");

    let childRepoId = config.repoId;
    let childLineage = config.lineage;
    let childBranch = config.branch;

    if (args.forkRepo && config.lineage) {
      const cfs = new CamelFsClient(env, config.tenantId);
      const forked = await cfs.forkLineage(config.lineage, { sourceRef: config.branch });
      const repoRec = await tenantStub.createRepo({
        name: `${childKey}-fork`,
        existingLineage: forked.lineage,
        defaultRef: forked.ref,
        commit: forked.commit,
      });
      childRepoId = repoRec.repoId;
      childLineage = repoRec.lineage;
      childBranch = repoRec.defaultRef;
    }

    // A parked delegate's reservation is keyed to its memoized plan (#1444): a rerun after a restart replaces its own
    // reservation instead of counting it against the budget it hands the child (which left the child $0).
    const reservationKey = park ? `res_${park.plan.idempotencyKey}` : randomId("res", 6);
    const childSpendLimit = resolveChildSpendLimit(defCfg?.spendLimitUsd ?? config.spendLimitUsd, park ? reservationKey : undefined);
    let pendingReservationKey =
      childSpendLimit !== undefined && childSpendLimit > 0 ? reservationKey : null;
    if (pendingReservationKey && childSpendLimit !== undefined) {
      options.reserveDelegatedBudgetUsd?.(childSpendLimit, pendingReservationKey);
    }

    try {
      const childAgent = await upsertChildAgent(env, config.tenantId, childKey, {
        existingId: existingTarget?.id ?? null,
        model,
        keyScope: defCfg?.keyScope !== undefined ? defCfg.keyScope : (config.keyScope ?? null),
        instructions,
        language: defCfg?.language !== undefined ? defCfg.language : config.language,
        builtins: childBuiltins,
        // A definition's own tool list applies with its suites; without suites the child takes the parent's.
        ...(defCfg?.builtins
          ? defCfg.builtinTools ? { builtinTools: defCfg.builtinTools.filter((t) => !DELEGATE_TOOLS.has(t)) } : {}
          : config.builtinTools ? { builtinTools: config.builtinTools.filter((t) => !DELEGATE_TOOLS.has(t)) } : {}),
        ...((config.network ?? defCfg?.network) ? { network: (config.network ?? defCfg?.network)! } : {}),
        // The child's web_search and web_fetch lists are its definition's, bound by the parent's: allowlists intersect,
        // blocklists add up (as in Claude Managed Agents multiagent sessions).
        ...(() => {
          const webTools = combineWebTools(config.webTools, defCfg?.webTools ?? undefined);
          return webTools ? { webTools } : {};
        })(),
        ...(hasWorkspacePolicy(config.workspace) ? { workspace: config.workspace } : hasWorkspacePolicy(defCfg?.workspace ?? undefined) ? { workspace: defCfg!.workspace! } : {}),
        ...(config.instanceType ? { instanceType: config.instanceType } : {}),
        ...(config.egressSecrets?.length ? { egressSecrets: config.egressSecrets } : {}),
        skills: defCfg?.skills ?? config.skills,
        compactThresholdTokens: defCfg?.compactThresholdTokens ?? config.compactThresholdTokens,
        compactOnIdle:
          defCfg?.compactOnIdle !== undefined ? defCfg.compactOnIdle : config.compactOnIdle,
        tools: defCfg?.tools,
        mcpServers: defCfg?.mcpServers,
        // The child searches and browses where its definition says, else where its parent does.
        browser: (defCfg?.browser ?? undefined) || config.browser,
        search: (defCfg?.search ?? undefined) || config.search,
        definitionSlug: defEntry?.slug ?? null,
        spendLimitUsd: childSpendLimit,
        repoId: childRepoId,
        lineage: childLineage,
        branch: childBranch,
      });

      const handleId = park?.plan.handleId ?? ids?.handleId ?? randomId("sub", 6);
      const parentRunId = options.getRunId?.() ?? "";
      if (park) {
        // Recorded before the run starts: the child's notification is only accepted for an agent in this table,
        // and a rerun after a crash finds the child it already made.
        options.recordChildAgent?.({
          id: handleId,
          childAgentId: childAgent.id,
          childAgentKey: childKey,
          parentRunId,
          status: "running",
          result: null,
        });
      }

      const childStub = getAgentStub(env, childAgent.id);
      const startBody = {
        prompt: args.prompt,
        wait: false,
        ...(park ? { idempotencyKey: park.plan.idempotencyKey } : {}),
        ...(childSpendLimit !== undefined ? { spendLimitUsd: childSpendLimit } : {}),
      };
      const runRecord = park
        ? await childStub.startDelegatedRun(startBody, {
            agentId: config.id,
            taskId: park.taskId,
            tenantId: config.tenantId,
          })
        : await childStub.startRun(startBody);
      if (pendingReservationKey) {
        options.releaseDelegatedBudgetUsd?.(pendingReservationKey);
        pendingReservationKey = null;
      }
      const isTerminal = isTerminalChildStatus(runRecord.status);
      recordChildSpend(runRecord, isTerminal);
      if (!isTerminal) {
        reserveUnsettledChildBudget(runRecord, childSpendLimit);
      }
      return { handleId, childAgentId: childAgent.id, childKey, runRecord, parentRunId };
    } finally {
      if (pendingReservationKey) {
        options.releaseDelegatedBudgetUsd?.(pendingReservationKey);
      }
    }
  };

  const runDelegation = async (synchronous: boolean, args: DelegateArgs, callId = "") => {
    if (options.onDelegate) {
      return options.onDelegate({ synchronous, ...args });
    }
    const started = await startChild(args, undefined, rosterIds(args, callId || randomId("call", 6)));
    options.recordChildAgent?.({
      id: started.handleId,
      childAgentId: started.childAgentId,
      childAgentKey: started.childKey,
      parentRunId: started.parentRunId,
      status: started.runRecord.status === "completed" ? "completed" : "running",
      result: started.runRecord,
    });
    return {
      id: started.handleId,
      childAgentId: started.childAgentId,
      childKey: started.childKey,
      runId: started.runRecord.id,
      status: started.runRecord.status,
    };
  };

  /** A run record fetched from the child on wake: the signal carries only the status. */
  const fetchChildRun = async (childAgentId: string, runId: string) =>
    getAgentStub(options.env, childAgentId).getRun(runId);

  const parkRow = (api: ToolExecutionApi<JsonValue, JsonValue>, kind: string, until: number) => {
    options.onPark?.({ taskId: api.taskId, kind, until });
  };
  const unparkRow = (api: { taskId: number }) => {
    options.onUnpark?.(api.taskId);
  };

  const finishDelegate = async (
    api: ToolExecutionApi<JsonValue, JsonValue>,
    started: DelegateStarted,
    rec: RunRecordLike,
  ): Promise<ToolExecutionResult> => {
    unparkRow(api);
    recordChildSpend(rec, isTerminalChildStatus(rec.status));
    options.recordChildAgent?.({
      id: started.handleId,
      childAgentId: started.childAgentId,
      childAgentKey: started.childKey,
      parentRunId: options.getRunId?.() ?? "",
      status: rec.status === "completed" ? "completed" : "failed",
      result: rec,
    });
    return textOutput({
      id: started.handleId,
      childAgentId: started.childAgentId,
      childKey: started.childKey,
      runId: rec.id,
      status: rec.status,
      text: rec.text,
      output: rec.output,
      filesChanged: rec.filesChanged,
    });
  };

  const abortChild = async (childAgentId: string): Promise<void> => {
    await getAgentStub(options.env, childAgentId)
      .abortRuns()
      .catch(() => undefined);
  };

  const delegateTool = defineTool<typeof delegateParams, JsonValue, DelegateStarted>({
    name: "delegate",
    description:
      "Synchronously delegate a task to a child agent (optionally from a named definition or on a forked repo) and return its result.",
    parameters: delegateParams,
    // A rerun finds the same child and run through the memoized plan and the run's idempotency key.
    replay: "safe",
    async execute(args, api, context): Promise<ToolExecutionResult | ToolPark<DelegateStarted>> {
      if (options.onDelegate) {
        return textOutput(await runDelegation(true, args));
      }
      const config = options.getConfig?.() ?? options.config;
      if (!config) {
        throw new Error("Agent configuration is not available for delegation");
      }
      let started = await api.memo<DelegateStarted>("delegate.started", context);
      let deadline = 0;
      if (!started) {
        const ids = rosterIds(args, api.callId);
        const plan = await api.memo<DelegatePlan>(
          "delegate.plan",
          {
            handleId: ids?.handleId ?? randomId("sub", 6),
            childKey: ids?.childKey ?? (args.key?.trim() || `${config.key}__sub_${randomId("c", 4)}`),
            idempotencyKey: `delegate:${randomId("idem", 8)}`,
            deadline: api.now() + parkTimeouts.delegate,
          },
          context,
        );
        deadline = plan.deadline;
        const first = await startChild(args, { plan, taskId: api.taskId });
        started = await api.memo<DelegateStarted>(
          "delegate.started",
          {
            runId: first.runRecord.id,
            childAgentId: first.childAgentId,
            childKey: first.childKey,
            handleId: first.handleId,
          },
          context,
        );
        // A child that settled before the park (it failed to start, or was instant): no wait.
        if (isSettledChildStatus(first.runRecord.status)) {
          return finishDelegate(api, started, first.runRecord);
        }
      } else {
        deadline = (await api.memo<DelegatePlan>("delegate.plan", context))?.deadline ?? api.now();
      }
      // A signal that arrived before this call parked is kept, so this also answers a child that finished first.
      const state = await api.readSignal(ChildRunSettled, started.runId, context);
      if (state?.kind === "value") {
        return finishDelegate(api, started, await fetchChildRun(started.childAgentId, started.runId));
      }
      if (state?.kind === "expired" || api.wake) {
        // Woke without a value: the deadline, or a lost delivery. The child's own record settles which.
        const rec = await fetchChildRun(started.childAgentId, started.runId);
        if (isSettledChildStatus(rec.status)) return finishDelegate(api, started, rec);
        unparkRow(api);
        await abortChild(started.childAgentId);
        options.recordChildAgent?.({
          id: started.handleId,
          childAgentId: started.childAgentId,
          childAgentKey: started.childKey,
          parentRunId: options.getRunId?.() ?? "",
          status: "failed",
          result: rec,
        });
        return {
          isError: true,
          output: [{ type: "text", text: `Timed out waiting for child agent '${started.childKey}'` }],
          diagnostics: [{ severity: "error", code: "delegate_timeout", message: "Timed out waiting for the child agent" }],
        };
      }
      parkRow(api, "delegate", deadline);
      return {
        kind: "sleep",
        checkpoint: started,
        signals: [ChildRunSettled.key(started.runId)],
        until: deadline,
      };
    },
    async cancel(_args, api, context) {
      unparkRow(api);
      const started = api.checkpoint ?? (await api.memo<DelegateStarted>("delegate.started", context));
      if (!started) return;
      await abortChild(started.childAgentId);
    },
  });

  const spawnAgentTool = defineTool({
    name: "spawn_agent",
    description:
      "Start an asynchronous child agent run (optionally from a named definition) and return its handle.",
    parameters: delegateParams,
    async execute(args, api) {
      return textOutput(await runDelegation(false, args, api.callId));
    },
  });

  const sendMessageTool = defineTool({
    name: "send_message",
    description: "Send a follow-up prompt or mid-turn steer message to a child agent.",
    parameters: obj(
      {
        childId: str({ description: "Child handle ID or child agent ID" }),
        prompt: str({ description: "Message prompt to send" }),
        whileRunning: opt(str({ description: "'queue' or 'steer'" })),
        wait: opt(bool({ description: "Wait for completion" })),
      },
      { open: true },
    ),
    async execute(args) {
      const child = options.getChildAgent?.(args.childId);
      if (!child) {
        throw new Error(
          `Unknown child agent '${args.childId}': only child agents created by this agent can be messaged`,
        );
      }
      const config = options.getConfig?.() ?? options.config;
      const childSpendLimit = resolveChildSpendLimit(config?.spendLimitUsd);
      const whileRunning = args.whileRunning === "steer" ? "steer" : "queue";
      if (whileRunning === "steer" && childSpendLimit !== undefined) {
        if (childSpendLimit <= 0) {
          throw new ApiError(
            400,
            "spend_limit_exceeded",
            "Parent run spend limit exceeded; cannot steer child agent",
          );
        }
        throw new ApiError(
          400,
          "invalid_spend_limit",
          "A run with a spend limit must use whileRunning: queue",
        );
      }
      let pendingReservationKey =
        whileRunning !== "steer" && childSpendLimit !== undefined && childSpendLimit > 0
          ? randomId("res", 6)
          : null;
      if (pendingReservationKey && childSpendLimit !== undefined) {
        options.reserveDelegatedBudgetUsd?.(childSpendLimit, pendingReservationKey);
      }
      try {
        const out = await getAgentStub(options.env, child.childAgentId).startRun({
          prompt: args.prompt,
          whileRunning,
          wait: Boolean(args.wait ?? false),
          ...(childSpendLimit !== undefined && whileRunning !== "steer"
            ? { spendLimitUsd: childSpendLimit }
            : {}),
        });
        if (pendingReservationKey) {
          options.releaseDelegatedBudgetUsd?.(pendingReservationKey);
          pendingReservationKey = null;
        }
        const isTerminal = isTerminalChildStatus(out.status);
        recordChildSpend(out, isTerminal);
        if (!isTerminal && !out.batchedInto) {
          reserveUnsettledChildBudget(out, childSpendLimit);
        }
        if (!out.batchedInto) {
          options.recordChildAgent?.({
            id: child.id,
            childAgentId: child.childAgentId,
            childAgentKey: child.childAgentKey,
            parentRunId: options.getRunId?.() ?? "",
            status:
              out.status === "completed"
                ? "completed"
                : out.status === "failed" || out.status === "cancelled"
                  ? "failed"
                  : "running",
            result: out,
          });
        }
        return textOutput(out);
      } finally {
        if (pendingReservationKey) {
          options.releaseDelegatedBudgetUsd?.(pendingReservationKey);
        }
      }
    },
  });

  type WaitCheckpoint = { runId: string; childAgentId: string };

  const waitAgentTool = defineTool<
    ReturnType<typeof waitAgentSchema>,
    JsonValue,
    WaitCheckpoint
  >({
    name: "wait_agent",
    description: "Wait for an asynchronous child agent run to finish and return its output.",
    parameters: waitAgentSchema(),
    replay: "safe",
    async execute(args, api, context): Promise<ToolExecutionResult | ToolPark<WaitCheckpoint>> {
      const child = options.getChildAgent?.(args.childId);
      if (!child) {
        throw new Error(
          `Unknown child agent '${args.childId}': only child agents created by this agent can be awaited`,
        );
      }
      const config = options.getConfig?.() ?? options.config;
      const agentId = child.childAgentId;
      const stub = getAgentStub(options.env, agentId);
      const finish = (rec: RunRecordLike): ToolExecutionResult => {
        unparkRow(api);
        recordChildSpend(rec, isTerminalChildStatus(rec.status));
        options.recordChildAgent?.({
          id: child.id,
          childAgentId: child.childAgentId,
          childAgentKey: child.childAgentKey,
          parentRunId: options.getRunId?.() ?? "",
          status:
            rec.status === "completed"
              ? "completed"
              : rec.status === "input_required"
                ? "running"
                : "failed",
          result: rec,
        });
        return textOutput(rec);
      };

      // The run to wait for is fixed on the first call; a wake or rerun reads the same one.
      let runId = await api.memo<string>("wait.runId", context);
      if (!runId) {
        const prevRun = child.result as { id?: string } | undefined;
        runId = args.runId ?? prevRun?.id;
        if (!runId) {
          runId = (await stub.getState()).lastRun?.id;
        }
        if (!runId) {
          unparkRow(api);
          throw new Error(`Timed out waiting for child agent '${args.childId}'`);
        }
        runId = await api.memo<string>("wait.runId", runId, context);
      }
      const deadline = await api.memo<number>("wait.deadline", api.now() + parkTimeouts.waitAgent, context);

      const state = await api.readSignal(ChildRunSettled, runId, context);
      if (state?.kind === "value") {
        return finish(await stub.getRun(runId));
      }
      if (state?.kind === "expired" || api.wake) {
        const rec = await stub.getRun(runId);
        if (isSettledChildStatus(rec.status)) return finish(rec);
        unparkRow(api);
        throw new Error(`Timed out waiting for child agent '${args.childId}'`);
      }
      if (!config) throw new Error("Agent configuration is not available");
      const current = await stub.getRun(runId);
      if (isSettledChildStatus(current.status)) return finish(current);
      // Register for the run, then park on its signal. The child answers with the current record, so a run that
      // settled meanwhile returns at once, and one that settles later signals this task: nothing polls.
      const rec = await stub.watchChildRun(runId, {
        agentId: config.id,
        taskId: api.taskId,
        tenantId: config.tenantId,
      });
      if (isSettledChildStatus(rec.status)) return finish(rec);
      parkRow(api, "wait_agent", deadline);
      return {
        kind: "sleep",
        checkpoint: { runId, childAgentId: agentId },
        signals: [ChildRunSettled.key(runId)],
        until: deadline,
      };
    },
  });

  return defineExtension({
    name: "camelrun-delegate",
    namespace: {
      name: "delegate",
      description: "Delegate tasks synchronously or asynchronously to child agents",
    },
    tools: [
      delegateTool as ToolRegistration,
      spawnAgentTool as ToolRegistration,
      sendMessageTool as ToolRegistration,
      waitAgentTool as ToolRegistration,
    ],
  });
}
