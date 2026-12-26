import { rejectedTurns } from "./rejected-turns.ts";
import { approvalPrompt } from "../lib/approval.ts";
import { detectToolCallLoop, TOOL_LOOP_ERROR_CODE } from "./tool-loop-guard.ts";
import { APPLY_PATCH_DESCRIPTION, APPLY_PATCH_INSTRUCTIONS } from "./apply-patch-grammar.ts";
import { writeRepoCommit } from "./write-repo.ts";
import { Buffer } from "node:buffer";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, ImageContent, TextContent } from "@earendil-works/pi-ai";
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
  type EntryRecord,
  type Extension,
  type HookApi,
  type JsonObject,
  type Settings,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolHookCall,
  type ToolPark,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
  capOversizedToolResults,
  estimateRequestTokens,
  summarizeBounded,
  summaryMaxOutputTokens,
} from "./bounded-compaction.ts";
import {
  McpClient,
  McpError,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toLlmContent,
} from "@earendil-works/pi-mcp";
import { arr, bool, map, nullable, num, obj, oneOf, opt, str, unknown, type Static } from "@earendil-works/pi-schema";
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
import { mintAgentToken, openSecret, randomId, sealSecret, vaultKeys } from "../crypto.ts";
import {
  EGRESS_DEADLINES,
  mcpCallTimeoutMs,
  ResponseTooLargeError,
} from "../lib/egress.ts";
import { decideMcpTaskAugmentation } from "../lib/codemode-park-policy.ts";
import { apiError } from "../lib/error-codes.ts";
import { imageHeader } from "../lib/image-header.ts";
import { FILE_LIMITS } from "../lib/limits.ts";
import type { McpCredentialsDropped } from "../lib/mcp-redirect.ts";
import {
  createSafeMcpFetch,
  hasServerTasksCapability,
  mcpErrorMessage,
  parseMcpText,
  parseToolTaskSupport,
  probeMcpServerCapabilities,
  type DiscoveredMcpToolMeta,
} from "../lib/mcp-tasks.ts";
import { computeRepoDiff } from "../lib/repo-diff.ts";
import { assertSafeWebhookUrl } from "../lib/webhook-url.ts";
import { openToolHeaders } from "../lib/tool-header-seal.ts";
import { splitAuthorization, vaultOAuthRefOf, VaultOAuthProvider } from "../compat/vault-oauth.ts";
import { VaultWagProvider, vaultWagRefOf } from "../credentials/wag-exchange.ts";
import { mcpUrlKey } from "../compat/vaults.ts";
import { childEgressSecrets } from "../credentials/native.ts";
import {
  discoverMcpTools,
  invokeMcpTool,
  McpInputRequired,
  type DiscoveredMcpTool,
  type McpInputResponse,
} from "../mcp.ts";
import { SENSITIVE_MCP_META_KEY } from "../lib/sensitive-mcp.ts";
import {
  buildSkillsPromptBlock,
  getSkillStore,
  readSkillFile,
  searchSkills,
  type SkillRecord,
} from "../skills.ts";
import { awaitWithRenderDeadline, normalizeSvgRasterInput, recordSvgRenderUsage, renderSvg } from "../svg-render.ts";
import { logEvent, sleep } from "../lib/reliable.ts";
import { isMissingRpcMethod } from "../tenant-rpc.ts";
import type { TenantDO } from "../tenant-do.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import type { ToolApproval } from "../tool-identity.ts";
import { ApiError, extractApiError, type CostSource } from "../types.ts";
import { ChildRunSettled, DelegateSlotAvailable } from "./park-signals.ts";
import type {
  AgentConfig,
  Env,
  McpServerSpec,
  RpcStub,
} from "../types.ts";
import { compileGlob } from "../camelfs/objects.ts";
import { withCodingMutations, type CamelFsExecutionEnv, tmpScratch, type TmpScratchEntry, createCloudflareImageProcessor, isTempScratchPath, isVirtualSkillsPath, resolveCamelEnvPath, vmExecTimeoutS } from "./camelfs-env.ts";
import { persistPiImage } from "./image-storage.ts";
import { extractNestedResultText } from "./codemode-attachments.ts";
import { assertWorkspaceWritable, deniesWrite, hasWorkspacePolicy, isRestricted, type WorkspaceAccess } from "../lib/workspace-access.ts";
import { createProviderRequestHook, responseCost, wasReasoningRetried, type RetriedUsage, type PendingCost } from "./models.ts";
import { concreteModelId, retirementOf } from "../model-ids.ts";
import { assertDelegateAllowed, DELEGATE_TOOL_NAMES, delegateHandleId, rosterChildKey } from "../lib/delegate-roster.ts";
import { DEFAULT_HUMAN_INPUT_TTL_MS } from "../lib/codemode-park-policy.ts";
import { childPolicy, delegateSandbox, resolveDelegateMaxParallel, THINKING_LEVELS } from "../lib/agent-policy.ts";
import { assertEnvironmentNetwork } from "../lib/sandbox-env.ts";
import {
  assertCollectBranch, stopChildWorkspace, collectChildFiles, normalizeCollectOptions, pinChildHead, sanitizeCollectChildSlug, type CollectChildFilesParams,
} from "../lib/child-collect.ts";
import { provisionChildWorkspace } from "../lib/child-branch.ts";

function getTenantStub(env: Env, tenantId: string): RpcStub<TenantDO> {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}

function getAgentStub(env: Env, agentId: string): RpcStub<AgentDO> {
  return env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId)) as unknown as RpcStub<AgentDO>;
}

// During a deferred update a child can still be running the previous Worker.
export async function childWorkspace(env: Env, agentId: string) {
  const stub = getAgentStub(env, agentId);
  try {
    return await stub.childWorkspace();
  } catch (error) {
    if (!isMissingRpcMethod(error, "childWorkspace")) throw error;
    const { branch, repoId, lineage, activeRunId, lastRun } = await stub.getState();
    return { branch, repoId, lineage, activeRunId, lastRunId: lastRun?.id };
  }
}

// V2-L76. Only delegate cancellation owns the entire queue. Background handles can be reused.
export async function cancelChildRun(env: Env, tenantId: string, agentId: string, runId: string, scope: "run" | "agent" = "run") {
  // Pi can be waiting for a shell command to return. Interrupt that VM in parallel
  // with cancellation, only for a workspace in scope.
  const state = await childWorkspace(env, agentId).catch(error => {
    logEvent("child_workspace_unavailable", { agentId, runId, error });
  });
  const stop = async () => {
    if (!state?.repoId || (scope === "run" ? state.activeRunId !== runId : !state.activeRunId)) return;
    const lineage = state.lineage ?? (await getTenantStub(env, tenantId).getRepo(state.repoId)).lineage;
    await stopChildWorkspace(new CamelFsClient(env, tenantId), lineage, { agentId, branch: state.branch }, { cancel: true });
  };
  const stub = getAgentStub(env, agentId);
  const results = await Promise.allSettled([scope === "agent" ? stub.abortRuns() : stub.cancelRun(runId), stop()]);
  for (const result of results) {
    // A completed or failed child rejects cancellation, including a race with settlement.
    if (result.status === "rejected" && extractApiError(result.reason)?.code !== "run_changed") {
      logEvent("child_cancel_failed", { agentId, runId, error: result.reason });
    }
  }
}

// ---- Helpers ----

/** Normalize a tool's return value (string, JSON, or `{ content: [...] }`) to `ToolExecutionResult`, annotating images with `[image W×H]`. */
export function formatToolOutput(
  result: unknown,
  opts?: { structuredOutput?: boolean; isError?: boolean },
): ToolExecutionResult {
  if (
    result &&
    typeof result === "object" &&
    "content" in result &&
    Array.isArray((result as { content: unknown }).content)
  ) {
    const blocks: Array<TextContent | ImageContent> = [];
    const imageDims: string[] = [];
    for (const raw of (result as { content: unknown[] }).content) {
      if (!raw || typeof raw !== "object") continue;
      const b = raw as Record<string, unknown>;
      if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
        const hdr = imageHeader(Buffer.from(b.data, "base64"));
        if (hdr) imageDims.push(`[image ${hdr.width}×${hdr.height}]`);
        blocks.push({ type: "image", mimeType: b.mimeType, data: b.data });
      } else {
        blocks.push({
          type: "text",
          text: typeof b.text === "string" ? b.text : JSON.stringify(b),
        });
      }
    }
    if (imageDims.length > 0) {
      const dims = imageDims.join("\n");
      const firstTextIdx = blocks.findIndex((b) => b.type === "text");
      if (firstTextIdx >= 0) {
        const prev = blocks[firstTextIdx] as TextContent;
        blocks[firstTextIdx] = { type: "text", text: prev.text ? `${prev.text}\n${dims}` : dims };
      } else {
        blocks.unshift({ type: "text", text: dims });
      }
    }
    return { output: blocks, ...(opts?.isError ? { isError: true } : {}) };
  }
  const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
  return {
    output: [{ type: "text", text }],
    ...(opts?.structuredOutput ? { structuredOutput: toJsonValue(result) } : {}),
    ...(opts?.isError ? { isError: true } : {}),
  };
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

export function createCamelRunImageStorageExtension(tenantId: string, bucket?: R2Bucket): Extension {
  return defineExtension({
    name: "camelrun-image-storage",
    hooks: [hook(ToolTask, {
      async afterTool(call, result) {
        const content = result.output;
        if (!content?.some((block) => block.type === "image")) return;

        // Nested tool callers can use the actual image in their program. Pi only
        // appends model-issued tool results to the conversation transcript.
        const output: NonNullable<ToolExecutionResult["output"]> = [];
        let failed = false;
        for (const block of content) {
          if (block.type !== "image") {
            output.push(block);
            continue;
          }
          try {
            output.push(await persistPiImage(block, tenantId, call.parent ? undefined : bucket));
          } catch {
            failed = true;
            output.push({ type: "text", text: "[Image omitted: could not store tool image]" });
          }
        }
        // Pi catches hook exceptions and keeps the original result. Return a
        // tool error explicitly so a failed write cannot persist inline bytes.
        return { ...result, output, ...(failed ? { isError: true } : {}) };
      },
    })],
  });
}

// ---- 1. Coding Tools Extension (`read`, `write`, `edit`, `apply_patch`, `bash`) ----

interface ChildPreviewOptions {
  runningChild?: (at: string) => Promise<string | undefined>;
}

// V2-L74: diagnostics are separate from file bytes, including for scripts that splice the returned string.
// The commit on a live VM read identifies its base, not necessarily the contents of the file.
function previewResult(result: ToolExecutionResult, child: string | undefined, commit: string | undefined): ToolExecutionResult {
  if (!child || !commit) return result;
  return {
    ...result,
    diagnostics: [...(result.diagnostics ?? []), {
      severity: "warn", code: "child_preview",
      message: `Child ${child} is still running. Partial snapshot at head ${commit} may include uncommitted edits. Call wait_agent, then re-read before merging.`,
    }],
  };
}

export interface CamelRunCodingExtensionOptions extends ChildPreviewOptions {
  images?: ImagesBinding;
  /** Optional execution environment factory scoped to a commit/ref for `read({ path, at })`. */
  envAt?: (at: string, onReadCommit: (commit: string) => void) => ExecutionEnv;
}

function formatBoundedLineRange(
  path: string,
  fullText: string,
  startLineArg: number | undefined,
  endLineArg: number | undefined,
  byteLimitArg: number | undefined,
) {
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
    return {
      path,
      content: "",
      totalLines,
      startLine: totalLines === 0 ? 0 : startLine,
      endLine: totalLines === 0 ? 0 : totalLines,
      truncated: false,
    };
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
  return {
    path,
    content: formattedLines.join("\n"),
    totalLines,
    startLine,
    endLine: actualEndLine,
    truncated: byteTruncated || actualEndLine < clampedEnd,
  };
}

export function createCamelRunCodingExtension(
  options?: CamelRunCodingExtensionOptions,
): Extension {
  const imageProcessor = createCloudflareImageProcessor(options?.images);
  const baseCoding = createCodingTools({ images: imageProcessor });
  const baseTools = [...(baseCoding.tools ?? [])] as ToolRegistration[];
  const readBase = baseTools.find((t) => t.name === "read");

  // V2-L70: keep edit registered for replay. Responses hides it on the request copy only.
  baseTools.push(defineTool({
    name: "apply_patch",
    description: APPLY_PATCH_DESCRIPTION,
    parameters: obj({ patch: str({ description: APPLY_PATCH_INSTRUCTIONS }) }),
    async execute({ patch }, api, context) {
      const env = api.env as CamelFsExecutionEnv | undefined;
      if (!env?.applyPatch) throw new Error("apply_patch requires a camelFS workspace");
      return { output: [{ type: "text", text: await env.applyPatch(patch, context) }] };
    },
  }));

  const locked = (tool: ToolRegistration): ToolRegistration["execute"] => (args, api, context) => {
    if (!api.env) return tool.execute(args, api, context);
    // Mirror pi-durable/tools/path-utils before taking the shared lock.
    const path = (args as { path: string }).path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
    return withCodingMutations(api.env, [resolveCamelEnvPath(path, api.env.cwd)], () => tool.execute(args, api, context));
  };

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
    env: ExecutionEnv | undefined,
  ) => {
    const at = args.at?.trim();
    if (args.start_line !== undefined || args.end_line !== undefined) {
      if (!env) throw new Error("No execution environment available");
      const absRes = await env.absolutePath(args.path, context);
      if (!absRes.ok) throw absRes.error;
      const readerRes = await env.openBinaryReader(absRes.value, undefined, context);
      if (!readerRes.ok) throw readerRes.error;
      const reader = readerRes.value;
      let bytes: Uint8Array;
      try {
        const info = await reader.info(context);
        if (!info.ok) throw info.error;
        const read = await reader.read(0, info.value.size, context);
        if (!read.ok) throw read.error;
        bytes = read.value;
      } finally {
        await reader.close(context);
      }
      // JPEG frame headers can follow large EXIF segments. Inspect the full file before decoding text.
      const hdr = imageHeader(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      if (hdr !== undefined) {
        return base.execute({ path: args.path, ...(at ? { at } : {}) } as never,
          (env === api.env ? api : { ...api, env }) as never, context);
      }
      const fullText = new TextDecoder("utf-8").decode(bytes);
      const range = formatBoundedLineRange(args.path, fullText, args.start_line, args.end_line, args.limit);
      // Direct calls keep the range metadata. Pi's nested read contract expects the text itself.
      return { ...formatToolOutput(range), structuredOutput: range.content };
    }
    return base.execute(args as never, (env === api.env ? api : { ...api, env }) as never, context);
  };

  // Use native `wrapTool` to extend `read` with `at` historical reads & `start_line`/`end_line`
  const wraps = [
    ...(baseCoding.wraps ?? []),
    ...(readBase
      ? [
          wrapTool(readBase, (tool) => ({
            ...tool,
            parameters: readParams,
            async execute(args, api, context) {
              const at = (args as { at?: string }).at?.trim();
              let commit: string | undefined;
              const env = at && options?.envAt ? options.envAt(at, hash => { commit = hash; }) : api.env;
              const child = at ? options?.runningChild?.(at) : undefined;
              const result = await executeCamelRead(tool, args as never, api as never, context, env);
              return result.kind || !commit ? result : previewResult(result, await child, commit);
            },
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
    tools: baseTools.map((tool): ToolRegistration => tool.name === "bash" ? {
      ...tool,
      // V2-L48: Pi formats timeout errors from its input. Leave invalid values for Pi to reject.
      execute(args, api, context) {
        const bash = args as { command: string; timeout?: number };
        const { timeout } = bash;
        if (timeout !== undefined && !(timeout > 0 && timeout <= 2_147_483_647 / 1000)) {
          return tool.execute(args, api, context);
        }
        return tool.execute({ ...bash, timeout: vmExecTimeoutS(timeout) } as never, api, context);
      },
    } : tool.name === "write" ? {
      ...tool, execute: locked(tool), description: "Create or overwrite a file and create parent directories. Codemode also accepts Uint8Array or ArrayBuffer content.",
    } : tool.name === "edit" ? {
      ...tool, execute: locked(tool),
      prepareArguments(input) {
        // V2-L68: Keep Pi's legacy edit forms. An unexpected key could also be a typo, so never guess the replacement.
        const args = tool.prepareArguments ? tool.prepareArguments(input) : input;
        const edits = (args as { edits?: unknown } | null)?.edits;
        if (!Array.isArray(edits)) return args;
        const i = edits.findIndex(edit =>
          typeof edit?.oldText === "string" && !Object.hasOwn(edit, "newText") && Object.keys(edit).length === 2
        );
        if (i !== -1) {
          throw new Error(`Validation failed for tool "edit": edits.${i}.newText: missing. ` +
            "The replacement text may have been used as a key. Retry with {oldText, newText} and put the replacement in newText.");
        }
        return args;
      },
    } : tool),
    sections: baseCoding.sections as Extension["sections"],
    hooks: baseCoding.hooks,
    wraps,
    tasks: baseCoding.tasks,
  });
}

// ---- 2. CamelFS Repo Extension (`list_files`, `grep_files`, `delete_file`, checkpoints, `view_image`, `render_image`) ----

export interface CamelRunRepoExtensionOptions extends ChildPreviewOptions {
  tmpEntries?: Map<string, TmpScratchEntry>;
  hasLiveVmSession?: () => boolean;
  ensureLineage?: () => Promise<{ lineage: string; branch: string }>;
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

  // apply_patch checks every affected path in the execution env and surfaces the full refusal.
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
    description: "List files and directories in the repository or current /tmp scratch shared with bash.",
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
      const dir = resolveCamelEnvPath(args.path || "");
      if (isTempScratchPath(dir)) {
        const scratch = tmpScratch(options.tmpEntries ?? new Map(), options.ensureLineage ?? options.ensureRepo, options.hasLiveVmSession);
        const glob = args.glob?.trim();
        return formatToolOutput(await scratch.ls(getCfs(), dir, args.recursive ?? true, glob ? compileGlob(glob) : undefined));
      }
      const { lineage, branch } = await options.ensureRepo();
      const child = args.at ? options.runningChild?.(args.at.trim()) : undefined;
      const out = await getCfs().ls(lineage, {
        at: args.at || branch,
        path: args.path || "",
        recursive: args.recursive !== undefined ? args.recursive : true,
        glob: args.glob,
      });
      return previewResult(formatToolOutput(out), await child, out.commit);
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
      const child = args.at ? options.runningChild?.(args.at.trim()) : undefined;
      const out = await getCfs().grep(lineage, {
        at: args.at || branch,
        pattern: args.pattern,
        pathPrefix: args.pathPrefix,
        maxMatches: args.maxMatches ?? 100,
      });
      return previewResult(formatToolOutput(out), await child, out.commit);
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
      const repo = await options.ensureRepo();
      const path = normalizeRepoPath(args.path);
      assertWorkspaceWritable(options.getWorkspaceAccess?.(), { deletes: [path] });
      const out = await writeRepoCommit(
        { cfs: getCfs(), ...repo, ...options },
        { message: args.message ?? `delete ${path}`, deletes: [path] },
      );
      return formatToolOutput(out);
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
      return formatToolOutput(out);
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
      return formatToolOutput(out);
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
      return formatToolOutput(out);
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
      return formatToolOutput(out);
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

      await writeRepoCommit(
        { cfs, repoId, lineage, branch, ...options },
        { message: `render ${path}`, puts: [{ path, base64: image.data, mode: 0o644 }] },
      );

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
      return formatToolOutput(result);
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
      return formatToolOutput(result);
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
  approvalSummary?: (toolName: string) => string | undefined;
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
  const timeoutMs = options?.defaultTimeoutMs ?? DEFAULT_HUMAN_INPUT_TTL_MS;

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
        prompt: approvalPrompt(call.name, call.arguments, options.approvalSummary?.(call.name)),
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
  responseId?: string;
  reasoningTokens?: number;
  attempts?: BillingUsageEvent[];
  startedAt?: number;
  endedAt?: number;
  conversationId: number;
  taskId: number;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  costUsd: number;
  costSource?: CostSource;
  stopReason: string;
  kind?: "response" | "compaction";
  standaloneCompaction?: { isByok: boolean };
  /**
   * Settlement index within a task. The agent uses 0 and outcome grader attempts use 1 and 2.
   * Compaction counts its own responses from 0, including chunks and retries (#1440).
   */
  responseIndex?: number | string;
  /** The response was retried at reasoning "low" after a reasoning-off refusal (wasReasoningRetried). */
  reasoningRetried?: boolean;
  /** The part of the cost still owed to OpenRouter, in addition to any reported cost. */
  costPending?: PendingCost;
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

type HookRuntime = HookApi & {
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
  api: Pick<BillingUsageEvent, "conversationId" | "taskId">,
  kind: "response" | "compaction",
): BillingUsageEvent {
  // pi-ai reports `usage.input` as UNCACHED input tokens, while CamelRun v2's usage &
  // pricing schema defines `inputTokens` as TOTAL input tokens (inclusive of cache tokens).
  const uncachedInputTokens = message.usage?.input ?? 0;
  const outputTokens = message.usage?.output ?? 0;
  const cacheReadTokens = message.usage?.cacheRead ?? 0;
  const cacheWriteTokens = message.usage?.cacheWrite ?? 0;
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  // For ANY OpenRouter model (catalogued or not), OpenRouter's per-request reported cost (`totalFromProvider`)
  // wins. Missing cost goes to generation lookup. See responseCost().
  const cost = responseCost(`${message.provider}/${message.model}`, message);
  const costUsd = cost.costUsd;
  const attempts = (message.usage as RetriedUsage | undefined)?.attempts;

  return {
    responseId: message.responseId,
    ...(attempts ? { attempts: attempts.map(part => ({
      ...buildBillingUsageEvent({ ...message, ...part }, api, kind), endedAt: part.endedAt,
    })) } : {}),
    conversationId: api.conversationId,
    taskId: api.taskId,
    provider: message.provider,
    model: message.model,
    startedAt: message.timestamp,
    reasoningTokens: message.usage?.reasoning,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    ...(cost.costSource ? { costSource: cost.costSource } : {}),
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
  getRunOutputLimits?: () => { maxOutputTokens: number | null; outputTokens: number } | undefined;
  getMaxIdenticalToolCalls?: () => number | null | undefined;
  onRunLimitExceeded?: (event: {
    conversationId: number;
    taskId: number;
    code: "spend_limit_exceeded" | "output_limit_exceeded" | "tool_loop_detected";
    message: string;
  }) => void | Promise<void>;
  /** Active run's spend cap in USD. Omit or return `undefined` / `<= 0` for unlimited. */
  getSpendLimitUsd?: () => number | undefined;
  /** Optional external cumulative spend (e.g. VM ms + prior steps); if omitted, reads `UsageDoc` total. */
  getSpentUsd?: () => number | Promise<number>;
  /** Called when `beforeRequest` trips the spend limit. */
  onSpendLimitExceeded?: (event: SpendLimitExceededEvent) => void | Promise<void>;
  /**
   * Non-blocking abort trigger (e.g. `(taskId) => harness.abortTask(taskId)`).
   * Called fire-and-forget when spend limit is exceeded so `runtime.signal` aborts
   * cleanly and prevents `GenerationTask` from issuing another provider request.
   */
  abortTask?: (taskId: number) => Promise<unknown> | void;
  standaloneCompactionBilling?: (provider: string, modelId: string) => Promise<{ isByok: boolean } | undefined>;
  /** Direct and nested tool timing, even when no client is watching the run. */
  onTool?: (callId: string, name: string, ok?: boolean) => void;
  /** Called in `afterResponse` for every terminal provider response. */
  onUsageRecorded?: (event: BillingUsageEvent) => void | Promise<void>;
  /**
   * A compaction task's bounded summary failed, so the hook declined rather than hand the oversized history to pi's
   * one-request summarizer. The task still completes (declined): the caller reads this to tell it from a no-op.
   */
  onCompactionFailed?: (event: { conversationId: number; taskId: number; reason: "summary_failed" | "spend_limit_exceeded"; message: string }) => void;
  /**
   * Text appended to a compaction summary, from the entries it replaces (the history builtin's hint). When it returns
   * one, camelRun writes every summary itself (bounded summarizer), so the hint is never lost to pi's own summarizer.
   */
  compactionHint?: (entries: readonly EntryRecord[]) => string | undefined;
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

  const emitSpendLimitExceeded = async (
    api: Pick<HookApi, "conversationId" | "taskId">,
    spend: { spentUsd: number; spendLimitUsd: number },
  ) => {
    await options.onSpendLimitExceeded?.({
      conversationId: api.conversationId,
      taskId: api.taskId,
      spentUsd: spend.spentUsd,
      spendLimitUsd: spend.spendLimitUsd,
      code: "run_spend_limit_exceeded",
    });
  };

  const providerRequestHook = createProviderRequestHook();

  return defineExtension({
    name: "camelrun-billing",
    hooks: [
      hook(ToolTask, {
        beforeTool(call) { options.onTool?.(call.id, call.name); return undefined; },
        afterTool(call, result) { options.onTool?.(call.id, call.name, !result.isError); return undefined; },
      }),
      hook(GenerationTask, {
        async beforeRequest(request, api, context) {
          const check = await checkSpendExceeded(api, context);
          const output = check.exceeded ? undefined : options.getRunOutputLimits?.();
          const exhausted = output?.maxOutputTokens != null && output.outputTokens >= output.maxOutputTokens;
          const view = check.exceeded || exhausted ? undefined : await (api as HookRuntime).context?.(api.conversationId, context);
          const messages = view ? rejectedTurns(view, "generation").messages(request.messages) : request.messages;
          const loop = check.exceeded || exhausted ? null : detectToolCallLoop(messages, options.getMaxIdenticalToolCalls?.() ?? null);
          if (!check.exceeded && !exhausted && !loop) {
            // One giant tool output (a dump, a huge file read) must not make the request larger than the window:
            // cut it, head and tail kept, with a marker. Unchanged requests are sent as they are.
            const ref = (await api.snapshot(AgentDoc, api.conversationId, context))?.model;
            const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
            const capped = model ? capOversizedToolResults(messages, model.contextWindow) : undefined;
            return capped || messages !== request.messages ? { messages: capped ?? messages } : undefined;
          }

          if (check.exceeded) await emitSpendLimitExceeded(api, check);
          const error = check.exceeded ? new SpendLimitExceededError(check.spentUsd, check.spendLimitUsd)
            : new Error(loop?.message ?? `Run output limit reached (${output?.outputTokens} >= ${output?.maxOutputTokens} tokens)`);
          await options.onRunLimitExceeded?.({
            conversationId: api.conversationId, taskId: api.taskId,
            code: check.exceeded ? "spend_limit_exceeded" : loop ? TOOL_LOOP_ERROR_CODE : "output_limit_exceeded",
            message: error.message,
          });

          if (options.abortTask) {
            // `abortTask` commits the abort mark (which aborts `context.abortSignal`) and then
            // awaits this invocation's completion. Wait until `context.abortSignal` actually flips
            // to `aborted` (so `runtime.hooks.each` rethrows instead of swallowing the error) or
            // `abortTask` settles early, without deadlocking on `abortTask`'s join.
            const abortPromise = Promise.resolve(options.abortTask(api.taskId)).catch(() => {});
            await waitForAbortOrSettle(context.abortSignal, abortPromise, 10_000);
          }

          throw error;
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

          const rt = api as HookRuntime;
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
              billingEvent.costUsd > 0 ||
              billingEvent.costPending !== undefined;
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
                  for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
                    existing[k] += u[k];
                  }
                  if (u.cacheWrite1h !== undefined) existing.cacheWrite1h = (existing.cacheWrite1h ?? 0) + u.cacheWrite1h;
                  if (u.reasoning !== undefined) existing.reasoning = (existing.reasoning ?? 0) + u.reasoning;
                  for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
                    existing.cost[k] += u.cost[k];
                  }
                }
                return undefined;
              }, context);
            }
            await options.onUsageRecorded?.(billingEvent);
          };

          // The cut can fall inside a rejected turn. Consult the whole active
          // range for both summarizers and the hint that quotes user openings.
          const view = await rt.context?.(api.conversationId, context);
          const clean = view && rejectedTurns(view, "compaction");
          const source = clean?.messages(compaction.messages) ?? compaction.messages;
          if (source.length < compaction.messages.length && !source.some(m => m.role !== "system")) {
            return { kind: "decline" };
          }
          const hint = options.compactionHint?.(clean?.entries(compaction.entries) ?? compaction.entries) || "";
          // A hook that throws is reported and skipped by pi, which then runs its own summarizer over the whole
          // history: a failure declines instead, and says so to the caller (idle and manual compaction report it).
          const declineFailed = (err: unknown) => {
            options.onCompactionFailed?.({
              conversationId: api.conversationId,
              taskId: api.taskId,
              reason: err instanceof SpendLimitExceededError ? "spend_limit_exceeded" : "summary_failed",
              message: err instanceof Error ? err.message : String(err),
            });
            return { kind: "decline" as const };
          };
          const bounded = async () => {
            try {
              const { summary } = await summarizeBounded({
                models,
                model,
                messages: source,
                instructions: compaction.instructions,
                reasoning: thinkingLevel,
                sessionId,
                signal,
                now: () => api.now(),
                onResponse: recordCompactionUsage,
                // The hook checked before any response; after one, every request checks again.
                beforeRequest: async () => {
                  if (responses === 0) return;
                  const spend = await checkSpendExceeded(api, context);
                  if (!spend.exceeded) return;
                  await emitSpendLimitExceeded(api, spend);
                  throw new SpendLimitExceededError(spend.spentUsd, spend.spendLimitUsd);
                },
              });
              return { kind: "summary" as const, summary: summary + hint };
            } catch (err) {
              if (signal?.aborted) throw err;
              console.warn("Bounded compaction failed", {
                conversationId: api.conversationId,
                taskId: api.taskId,
                error: err instanceof Error ? err.message : String(err),
              });
              return declineFailed(err);
            }
          };

          // Overflow means the full live prefix already exceeded the model's context window: no prefix attempt.
          if (compaction.reason === "overflow" || !view?.messages.length) {
            return bounded();
          }

          const maxTokens = summaryMaxOutputTokens(model);
          // The live context as the generation sends it (giant tool results cut the same way, so the prefix matches).
          const live = clean?.messages(view.messages) ?? view.messages;
          const liveMessages = capOversizedToolResults(live, model.contextWindow) ?? live;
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
              content: [{ type: "text" as const, text: prompt }],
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
                onPayload: async (payload, payloadModel) => {
                  const res = await providerRequestHook(
                    { model: payloadModel, payload } as Parameters<typeof providerRequestHook>[0],
                    {} as Parameters<typeof providerRequestHook>[1],
                    {} as Parameters<typeof providerRequestHook>[2],
                  );
                  return res && "payload" in res ? res.payload : undefined;
                },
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

          return { kind: "summary", summary: summary + hint };
        },
      }),
    ],
  });
}

// ---- 6. CamelRun MCP Extension (`@earendil-works/pi-mcp` + signed-runtime elicitation via ToolPark) ----

// V2-L63, V2-L81: Pi gives scripts only text unless the tool declares a result schema.
// Keep the blocks for the model and image capture. Only the value goes to the script.
export function structuredToolResult(value: unknown, isError = false): ToolExecutionResult {
  // invokeMcpTool already decodes text. Only parse remaining content blocks.
  const result = formatToolOutput(value, { structuredOutput: !isError, isError });
  if (isError || result.structuredOutput !== undefined) return result;
  return { ...result, structuredOutput: parseMcpText(extractNestedResultText(result)) };
}

export { createSafeMcpFetch };

export interface CamelRunMcpExtensionOptions {
  env: Env;
  agent: AgentConfig;
  /** Register a bounded foreground wait until the call settles. */
  onLongCall?: (taskId: TaskId, timeoutMs: number) => (() => void) | undefined;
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
  /** Called with per-tool capability metadata (used by background workflows for pre-send MCP Tasks negotiation). */
  onToolsDiscovered?: (meta: DiscoveredMcpToolMeta[]) => void;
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

function toDiscoveredToolMeta(d: DiscoveredMcpTool): DiscoveredMcpToolMeta {
  return {
    qualifiedName: d.qualifiedName,
    callTimeoutMs: d.callTimeoutMs,
    remoteName: d.remoteName,
    server: d.server,
    serverSupportsTasks: d.serverSupportsTasks === true,
    ...(d.toolTaskSupport ? { toolTaskSupport: d.toolTaskSupport } : {}),
    protocolVersion: d.protocolVersion ?? "2025-11-25",
    discoveryMode: d.discoveryMode ?? "stateless",
  };
}

async function discoverStandardMcpTools(
  server: McpServerSpec,
  options: CamelRunMcpExtensionOptions,
  signal?: AbortSignal,
): Promise<{ tools: ToolRegistration[]; meta: DiscoveredMcpToolMeta[] }> {
  const safeUrl = assertSafeWebhookUrl(server.url, options.env).toString();
  const fetchImpl = options.fetch;
  const identity = {
    env: options.env,
    agent: options.agent,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    onCredentialsDropped: options.onCredentialsDropped,
  };
  const redirects = { server, identity };
  const client = new McpClient({ name: "camelrun-v2", version: "2.0.0" });
  // Sealed header values (V2-L16) are opened for each transport only; one that can't be opened fails the turn by name.
  const opened = await openToolHeaders(options.env, options.agent.tenantId, { kind: "mcp", name: server.name }, server.headers);
  // A vault `mcp_oauth` server: its token comes from a provider that refreshes it after a 401 (compat/vault-oauth.ts),
  // shared by discovery and every call of this toolset, so a refreshed token is used by the requests after it.
  const oauthRef = server.auth ? null : vaultOAuthRefOf(server.vaultOAuth);
  const oauthUrlKey = oauthRef ? mcpUrlKey(server.url) : null;
  // A vault `wag` server: a provider that asks the account's object for this agent's token (credentials/wag-exchange.ts).
  const wagRef = server.auth || oauthRef ? null : vaultWagRefOf(server.vaultWag);
  const wagUrlKey = wagRef ? mcpUrlKey(server.url) : null;
  const authProvider = oauthRef && oauthUrlKey
    ? new VaultOAuthProvider(options.env, options.agent.tenantId, oauthRef, oauthUrlKey, splitAuthorization(opened).authorization)
    : wagRef && wagUrlKey
      ? new VaultWagProvider(options.env, options.agent, wagRef, wagUrlKey)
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
    let serverSupportsTasks = hasServerTasksCapability(client.serverCapabilities);
    let protocolVersion = client.protocolVersion ?? "2025-11-25";
    let discoveryMode: "initialize" | "stateless" = "initialize";
    if (
      !serverSupportsTasks &&
      listed.some((t) => {
        const ts = parseToolTaskSupport(t);
        return ts === "optional" || ts === "required";
      })
    ) {
      try {
        const probed = await probeMcpServerCapabilities(server, identity, { signal, tryInitialize2026: true });
        if (probed.serverSupportsTasks) {
          serverSupportsTasks = true;
          protocolVersion = probed.protocolVersion;
          discoveryMode = probed.discoveryMode;
        }
      } catch {
        // Treat capability probe failure as "no Tasks support" so working tools stay usable.
      }
    }

    const tools: ToolRegistration[] = [];
    const meta: DiscoveredMcpToolMeta[] = [];

    for (const remoteTool of listed) {
      if (server.allowTools && !server.allowTools.includes(remoteTool.name)) continue;
      if (server.denyTools?.includes(remoteTool.name)) continue;
      if ((remoteTool as { _meta?: Record<string, unknown> })._meta?.[SENSITIVE_MCP_META_KEY] === true) continue;
      const qualifiedName = `${server.name}__${remoteTool.name}`;
      const parameters = normalizeMcpInputSchema(remoteTool.inputSchema) as unknown as JsonObject;
      const remoteName = remoteTool.name;
      const toolTaskSupport = parseToolTaskSupport(remoteTool);
      meta.push({
        qualifiedName,
        remoteName,
        server,
        serverSupportsTasks,
        ...(toolTaskSupport ? { toolTaskSupport } : {}),
        protocolVersion,
        discoveryMode,
      });

      const deferred = server.deferred ?? options.deferByDefault ?? false;
      tools.push(
        defineTool({
          name: qualifiedName,
          description: remoteTool.description || `MCP tool ${remoteName} from ${server.name}`,
          parameters,
          structuredOutputSchema: unknown(),
          ...(deferred ? { deferred: true as const } : {}),
          async execute(args, api, context) {
            const decision = decideMcpTaskAugmentation({
              serverSupportsTasks,
              toolTaskSupport,
              callerCanPark: false,
            });
            if (decision.mode === "reject_unsupported") {
              throw apiError(decision.code, decision.message);
            }
            const callUrl = assertSafeWebhookUrl(server.url, options.env).toString();
            const timeoutMs = mcpCallTimeoutMs(args);
            const callClient = new McpClient({
              name: "camelrun-v2",
              version: "2.0.0",
              connectTimeoutMs: EGRESS_DEADLINES.mcpCallMs,
              requestTimeoutMs: timeoutMs,
            });
            const safeFetch = (ms: number) =>
              createSafeMcpFetch(options.env, ms, fetchImpl, context.abortSignal, undefined, redirects);
            let transportFetch = safeFetch(EGRESS_DEADLINES.mcpCallMs);
            const callTransport = new StreamableHttpTransport({
              url: callUrl,
              headers: transportHeaders(await openToolHeaders(options.env, options.agent.tenantId, { kind: "mcp", name: server.name }, server.headers)),
              ...(authProvider ? { authProvider } : {}),
              openGetStream: false,
              fetch: (input, init) => transportFetch(input, init),
            });
            let finish: (() => void) | undefined;
            try {
              await callClient.connect(callTransport);
              if (timeoutMs > EGRESS_DEADLINES.mcpCallMs) {
                transportFetch = safeFetch(timeoutMs);
                finish = options.onLongCall?.(api.taskId, timeoutMs);
              }
              const result = await callClient.callTool(
                remoteName,
                (args ?? {}) as Record<string, unknown>,
                { signal: context.abortSignal },
              );
              if ((result as unknown as Record<string, unknown>).resultType === "task") {
                throw apiError(
                  "mcp_task_protocol_error",
                  `MCP tool '${remoteName}' returned a task for a non-task-augmented call`,
                );
              }
              return structuredToolResult({ content: toLlmContent(result) }, Boolean(result.isError));
            } catch (error) {
              if (error instanceof McpError) error.message = mcpErrorMessage(error.code, error.message);
              throw error;
            } finally {
              finish?.();
              await callClient.close().catch(() => {});
            }
          },
        }) as unknown as ToolRegistration,
      );
    }

    return { tools, meta };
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
      return { tools: [], meta: [] };
    }
    // Fallback to stateless JSON-RPC discovery/invocation for lightweight HTTP MCP servers (or 2026-07-28 servers).
    try {
      const discovered = await discoverMcpTools(
        options.env,
        { ...options.agent, mcpServers: [server] },
        signal,
        {
          onCredentialsDropped: options.onCredentialsDropped,
          ...(fetchImpl ? { fetch: fetchImpl } : {}),
        },
      );
      if (discovered.length === 0) {
        // Note: `discoverMcpTools` swallows errors for non-auth servers and returns `[]`.
        // Verify reachability or report discovery failure when streamable transport already failed.
        options.onDiscoveryError?.(server.name, streamableErr);
        return { tools: [], meta: [] };
      }
      return {
        tools: discovered.map((d) => buildStatelessMcpTool(d, options)),
        meta: discovered.map(toDiscoveredToolMeta),
      };
    } catch (fallbackErr) {
      options.onDiscoveryError?.(server.name, fallbackErr);
      return { tools: [], meta: [] };
    }
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * An error named by a vault OAuth refresh (`mcp_oauth_reauth_required`, `mcp_oauth_refresh_failed`) or a vault `wag`
 * token (`mcp_authentication_failed_error`, `mcp_connection_failed_error`), or one caused by it.
 */
function isVaultOAuthError(err: unknown): boolean {
  for (let e = err, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (e instanceof ApiError && (e.code.startsWith("mcp_oauth_") || e.code === "mcp_authentication_failed_error" || e.code === "mcp_connection_failed_error")) return true;
    if (e instanceof Error && /^mcp_(?:authentication|connection)_failed_error: vault credential/.test(e.message)) return true;
    if (e instanceof Error && /^mcp_oauth_(?:reauth_required|refresh_failed):/.test(e.message)) return true;
  }
  return false;
}

function buildStatelessMcpTool(
  discovered: DiscoveredMcpTool,
  options: CamelRunMcpExtensionOptions,
): ToolRegistration {
  const timeoutMs = options.defaultInputTimeoutMs ?? DEFAULT_HUMAN_INPUT_TTL_MS;
  // Signed runtime MCP servers can mark interactive human-prompt tools `_meta["agent-runtime/exposure"] = "direct"`:
  // keep them directly callable by the model (outside codemode and non-deferred so tool_search stays off).
  const isDirectOnly = discovered.server.auth?.type === "runtime" && discovered.exposure === "direct";
  const deferred = isDirectOnly
    ? (discovered.server.deferred ?? false)
    : (discovered.server.deferred ?? options.deferByDefault ?? false);

  return defineTool<Record<string, unknown>, JsonValue, SignedMcpCheckpoint>({
    name: discovered.qualifiedName,
    description: discovered.schema.description,
    parameters: discovered.schema.parameters,
    structuredOutputSchema: unknown(),
    ...(isDirectOnly ? { callers: ["model"] as const } : {}),
    ...(deferred ? { deferred: true as const } : {}),
    async execute(
      args,
      api: ToolExecutionApi<JsonValue, SignedMcpCheckpoint>,
      context: Context,
    ): Promise<ToolExecutionResult | ToolPark<SignedMcpCheckpoint>> {
      const decision = decideMcpTaskAugmentation({
        serverSupportsTasks: discovered.serverSupportsTasks === true,
        toolTaskSupport: discovered.toolTaskSupport,
        callerCanPark: false,
      });
      if (decision.mode === "reject_unsupported") {
        throw apiError(decision.code, decision.message);
      }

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
            output: [{ type: "text", text: `MCP input request for '${discovered.qualifiedName}' expired.` }],
            diagnostics: [{ severity: "error", code: "input_expired", message: "MCP human input expired" }],
          };
        }

        const val = sig.value;
        if (api.checkpoint.mode === "approval") {
          if (val.approved !== true && val.action !== "accept") {
            return {
              isError: true,
              output: [{ type: "text", text: `MCP tool '${discovered.qualifiedName}' denied.` }],
              diagnostics: [{ severity: "error", code: "denied", message: "Approval denied by human" }],
            };
          }
          approval = {
            input: api.checkpoint.inputId,
            by: { id: val.actor ?? actor ?? options.agent.id },
            at: val.at,
          };
        } else {
          const requestState = api.checkpoint.sealedState
            ? await openSecret(api.checkpoint.sealedState, vaultKeys(options.env))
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

      const deadline = mcpCallTimeoutMs(args, discovered.callTimeoutMs);
      const finish = deadline > EGRESS_DEADLINES.mcpCallMs ? options.onLongCall?.(api.taskId, deadline) : undefined;
      try {
        const res = await invokeMcpTool(
          discovered,
          (args ?? {}) as Record<string, unknown>,
          {
            env: options.env,
            agent: options.agent,
            call: { runId, callId: api.callId, actor, approval, origin: options.getOrigin?.() },
            ...(options.fetch ? { fetch: options.fetch } : {}),
            onCredentialsDropped: options.onCredentialsDropped,
          },
          context.abortSignal,
          mcpInput,
        );
        return structuredToolResult(res);
      } catch (error) {
        if (!(error instanceof McpInputRequired)) throw error;

        // Memoized per park round (keyed by the checkpoint we woke from) so a replayed execute() keeps the same
        // inputId and deadline instead of minting a second input row.
        const round = api.checkpoint?.inputId ?? "first";
        const inputId = await api.memo(`mcp.inputId:${round}`, `inp_${randomId("mcp", 8)}`, context);
        const expiresAt = await api.memo(`mcp.until:${round}`, api.now() + timeoutMs, context);
        const elicitation = error.input.method === "elicitation/create" ? error.input.params : undefined;
        const isApproval = !elicitation;
        if (isApproval && approval) {
          throw new Error(`MCP tool '${discovered.qualifiedName}' requested approval again`);
        }
        const sealedState =
          !isApproval && error.requestState !== undefined
            ? await sealSecret(error.requestState, vaultKeys(options.env))
            : undefined;
        const mode: SignedMcpCheckpoint["mode"] = elicitation ? elicitation.mode : "approval";
        await options.onInputRequired?.({
          inputId,
          taskId: api.taskId,
          conversationId: api.conversationId,
          toolCallId: api.callId,
          toolName: discovered.qualifiedName,
          kind: isApproval ? "approval" : "question",
          prompt: isApproval
            ? {
                ...approvalPrompt(discovered.qualifiedName, args),
                ...("summary" in error.input && error.input.summary && { summary: error.input.summary }),
              }
            : { tool: discovered.qualifiedName, question: elicitation.message, elicitation },
          expiresAt,
          mcpInput: { mode, ...(!isApproval ? { key: error.key } : {}), url: discovered.server.url },
        });
        return {
          kind: "sleep",
          checkpoint: {
            inputId,
            mode,
            ...(!isApproval ? { key: error.key } : {}),
            ...(sealedState !== undefined ? { sealedState } : {}),
          },
          signals: [HumanInputSignal.key(inputId)],
          until: expiresAt,
        };
      } finally {
        finish?.();
      }
    },
  }) as unknown as ToolRegistration;
}

/**
 * Discovers MCP tools across both generic Streamable HTTP MCP servers (via `@earendil-works/pi-mcp`)
 * and CamelRun signed-runtime MCP servers (`auth: { type: "runtime" }`, bridged onto `ToolPark` + `HumanInputSignal`).
 */
export async function createCamelRunMcpExtension(
  options: CamelRunMcpExtensionOptions,
  signal?: AbortSignal,
): Promise<Extension> {
  options = { ...options, onCredentialsDropped: credentialsDroppedOnce(options) };
  const servers = options.agent.mcpServers ?? [];
  const genericServers = servers.filter((s) => s.auth?.type !== "runtime");
  const signedServers = servers.filter((s) => s.auth?.type === "runtime");

  const [genericResults, signedDiscovered] = await Promise.all([
    Promise.all(
      genericServers.map((server) => discoverStandardMcpTools(server, options, signal)),
    ),
    signedServers.length > 0
      ? discoverMcpTools(options.env, { ...options.agent, mcpServers: signedServers }, signal, {
          onCredentialsDropped: options.onCredentialsDropped,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        })
      : Promise.resolve([]),
  ]);

  const tools: ToolRegistration[] = [
    ...genericResults.flatMap((r) => r.tools),
    ...signedDiscovered.map((d) => buildStatelessMcpTool(d, options)),
  ];
  options.onToolsDiscovered?.([
    ...genericResults.flatMap((r) => r.meta),
    ...signedDiscovered.map(toDiscoveredToolMeta),
  ]);

  return defineExtension({
    name: "camelrun-mcp",
    namespace: {
      name: "mcp",
      description: "Remote Model Context Protocol (MCP) tools",
    },
    tools,
  });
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
          if (viaSession) return formatToolOutput(viaSession);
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
              const repo = await options.ensureRepo();
              await writeRepoCommit(
                { cfs: new CamelFsClient(options.env, options.tenantId), ...repo, ...options },
                { message: `browser screenshot ${url.slice(0, 80)} -> ${path}`, puts: [{ path, base64, mode: 0o644 }] },
              );
              return path;
            },
          },
        );
        return formatToolOutput(result);
      },
    }) as unknown as ToolRegistration,
  );

  if (sessions) tools.push(...sessionToolRegistrations(sessions, formatToolOutput));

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
  /**
   * The parent run's spend limit and its real spend so far (its own usage plus settled child spend), or `undefined`
   * when the run is unbounded. No budget is held for children in flight, so parallel children never starve each other
   * (#1511).
   */
  getRunBudgetUsd?: () => { limitUsd: number; spentUsd: number } | undefined;
  /** Child agents of the current parent run whose runs are still in flight (the runaway backstop aborts them). */
  listRunningChildAgentIds?: () => string[];
  /** Accounts child run spend (delta-aware) against the parent run's spend limit tracker. */
  recordDelegatedSpendUsd?: (
    costUsd: number,
    childRunId?: string,
    opts?: { terminal?: boolean },
  ) => void;
  recordChildRun?: (parentRunId: string, handleId: string, runId: string, agentId: string) => void;
  recordChildAgent?: (entry: {
    id: string;
    childAgentId: string;
    childAgentKey: string;
    branch?: string;
    parentRunId: string;
    status: string;
    result: unknown;
  }) => void;
  getChildAgent?: (idOrAgentId: string) => {
    id: string;
    childAgentId: string;
    childAgentKey: string;
    branch?: string;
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
  onDelegate?: (args: DelegateArgs & { synchronous: boolean }) => Promise<unknown>;
  /**
   * Acquires or queues a `delegate.maxParallel` concurrency slot in durable storage.
   * Returns `true` when the call may start its child immediately, or `false` when the call must park on
   * `DelegateSlotAvailable.key(slotId)` until an earlier child settles.
   */
  acquireDelegateSlot?: (req: {
    slotId: string;
    taskId: number;
    maxParallel: number;
    expiresAt: number;
  }) => boolean;
  /** Releases a running or waiting `delegate.maxParallel` slot and wakes the next queued waiter if capacity opened. */
  releaseDelegateSlot?: (slotId: string) => void;
}

type ChildInitInput = Omit<
  Parameters<ReturnType<typeof getAgentStub>["initAgent"]>[0],
  "id" | "followsDefault" | "defaultModel"
> & {
  model: string;
  repoId: string | null;
  branch: string;
};

async function upsertChildAgent(
  env: Env,
  tenantStub: ReturnType<typeof getTenantStub>,
  existingId: string | null,
  init: ChildInitInput,
): Promise<{ id: string; key: string }> {
  const { tenantId, key } = init;
  const id = existingId ?? randomId("agt", 8);
  const followsDefault = requestsDefaultModel(init.model);
  const model = followsDefault ? concreteModelId((await tenantStub.getMe()).defaultModel, env) : init.model;

  if (!existingId) {
    const { token, tokenHash } = await mintAgentToken(tenantId, id);
    const sealedToken = await sealSecret(token, vaultKeys(env));
    await tenantStub.upsertAgentIndex({
      system: true,
      id,
      key,
      tokenHash,
      sealedToken,
      model: followsDefault ? "camelrun/default" : model,
      keyScope: init.keyScope,
      repoId: init.repoId,
      branch: init.branch,
      definitionSlug: init.definition ?? null,
    });
  }

  await getAgentStub(env, id).initAgent({
    ...init,
    id,
    model,
    followsDefault,
    defaultModel: followsDefault ? model : undefined,
  });

  return { id, key };
}

const DELEGATE_WAIT_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** A child cannot delegate further, so none of the delegate tools are listed for it. */
const DELEGATE_TOOLS = new Set<string>(DELEGATE_TOOL_NAMES);
const WAIT_AGENT_TIMEOUT_MS = 30_000;

type RunRecordLike = {
  startedAt?: number;
  queuedAt?: number;
  commitPending?: boolean;
  id?: string;
  status?: string;
  usage?: { costUsd?: number };
  text?: string;
  output?: unknown;
  filesChanged?: unknown;
  batchedInto?: unknown;
  error?: { code?: string; message?: string } | null;
};

/**
 * A child run's result as the parent's tool result. A child that failed or was cancelled is a tool error carrying
 * the child's error code and message, so the parent model and the run's tool calls see it (never `ok` with a
 * failed child inside).
 */
export function childRunToolResult(rec: RunRecordLike, payload: unknown, childKey: string): ToolExecutionResult {
  const result = formatToolOutput(payload);
  if (rec.status !== "failed" && rec.status !== "cancelled") return result;
  const code = rec.error?.code ?? (rec.status === "cancelled" ? "child_run_cancelled" : "child_run_failed");
  const message = `Child agent '${childKey}' run ${rec.id ?? ""} ${rec.status}: ${code}: ${rec.error?.message ?? "no error message"}`;
  return {
    ...result,
    isError: true,
    output: [{ type: "text", text: message }, ...(result.output ?? [])],
    diagnostics: [{ severity: "error", code, message }],
  };
}

/** What a parent stops waiting at: the run ended, or needs input (what `wait_agent` always returned on). */
function isSettledChildStatus(status: unknown): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "input_required";
}

const collectFields = {
  collect: opt(arr(str(), { description: "Child paths or globs to copy back within the same repository" })),
  collectTo: opt(str({ description: "Override the destination directory only when collecting files" })),
};

const spawnFields = {
  prompt: str({ description: "Task prompt for the child agent" }),
  definition: opt(str({ description: "Optional named agent definition slug" })),
  key: opt(str({ description: "Optional child agent key" })),
  model: opt(str({ description: "Omit to use the definition or parent model" })),
  thinkingLevel: opt(oneOf(THINKING_LEVELS)),
  sandbox: opt(nullable(map(unknown()), { description: "Override inherited sandbox fields (packages, instanceType, etc.). Null resets all." })),
  instructions: opt(str({ description: "Optional system instructions override" })),
  forkRepo: opt(bool({ description: "Set true only for a separate repository. Cannot collect files from a fork." })),
  branch: opt(
    str({
      description: "Override branch policy with 'new', 'shared', 'none' (no repo), or 'refs/heads/sub/<name>'",
    }),
  ),
};

export const SPAWN_AGENT_PARAMETERS = obj(spawnFields, { open: true });
type DelegateArgs = Static<typeof SPAWN_AGENT_PARAMETERS>;
export const DELEGATE_PARAMETERS = obj({ ...spawnFields, ...collectFields }, { open: true });
export const WAIT_AGENT_PARAMETERS = obj({
  childId: str({ description: "Child handle ID or child agent ID" }),
  runId: opt(str({ description: "Optional specific run ID to wait for" })),
  ...collectFields,
}, { open: true });

/** V2-L56. Pi runs this for direct and nested calls before validating the schema and recording intent. */
function prepareDelegateArgs(input: unknown) {
  const args = { ...input as Record<string, unknown> };
  for (const [field, value] of Object.entries(args)) {
    if (field !== "prompt" && typeof value === "string" && !value.trim()) delete args[field];
  }
  if (Array.isArray(args.collect) && !args.collect.length) delete args.collect;
  // Root only has meaning with patterns. Keep other destinations so a missing list still reports an error.
  if (args.collect === undefined && typeof args.collectTo === "string" && args.collectTo.trim() === ".") delete args.collectTo;
  return args as Static<typeof DELEGATE_PARAMETERS>;
}

export function createCamelRunDelegateExtension(
  options: CamelRunDelegateExtensionOptions,
): Extension {
  const getConfig = () => options.getConfig?.() ?? options.config;
  const requireConfig = (message = "Agent configuration is not available for delegation") => {
    const config = getConfig();
    if (!config) throw new Error(message);
    return config;
  };
  const resolveChildKey = (configKey: string, requested?: string) =>
    requested?.trim() || `${configKey}__sub_${randomId("c", 4)}`;

  /** The parent's limit and real spend, when it has a finite limit. */
  const runBudget = (): { limitUsd: number; spentUsd: number } | undefined => {
    const budget = options.getRunBudgetUsd?.();
    if (!budget || !Number.isFinite(budget.limitUsd) || budget.limitUsd < 0) return undefined;
    const spentUsd = Number.isFinite(budget.spentUsd) && budget.spentUsd > 0 ? budget.spentUsd : 0;
    return { limitUsd: budget.limitUsd, spentUsd };
  };

  /**
   * A child's spend limit (#1511): its own (or its definition's) limit, capped at what the parent has left of its limit
   * after real spend. Nothing is held back for children in flight, so parallel children each get the parent's real
   * remaining and together may overshoot the parent's limit. That is accepted: the parent stops on real spend as it
   * arrives, and `RUNAWAY_SPEND_FACTOR` is the hard backstop. A parent with nothing left refuses to start a child,
   * naming its limit and spend, instead of starting one with a $0 limit.
   */
  const resolveChildSpendLimit = (baseLimit?: number): number | undefined => {
    const budget = runBudget();
    const remaining = budget ? Math.max(0, Number((budget.limitUsd - budget.spentUsd).toFixed(8))) : undefined;
    if (budget && remaining === 0) {
      throw new ApiError(
        402,
        "spend_limit_exceeded",
        `Parent run spend limit reached ($${budget.spentUsd.toFixed(6)} spent of its $${budget.limitUsd.toFixed(6)} limit); cannot start a child agent run`,
      );
    }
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

  /**
   * The runaway backstop (#1511): once the parent's real spend (its own and settled child spend) reaches this multiple
   * of its limit, every child still in flight is aborted. Below it, concurrent children may overshoot the parent's
   * limit: a run and its delegates succeeding is preferred to failing them over budget not yet spent.
   */
  const RUNAWAY_SPEND_FACTOR = 2;

  const abortRunawayChildren = (): void => {
    const budget = runBudget();
    if (!budget || budget.spentUsd < budget.limitUsd * RUNAWAY_SPEND_FACTOR) return;
    for (const childAgentId of options.listRunningChildAgentIds?.() ?? []) {
      void getAgentStub(options.env, childAgentId).abortRuns().catch(() => undefined);
    }
  };

  const recordChildSpend = (
    rec: { id?: string; status?: string; usage?: { costUsd?: number } } | null | undefined,
    terminal?: boolean,
  ): void => {
    const isTerminal = terminal ?? isTerminalChildStatus(rec?.status);
    const rawCost = rec?.usage?.costUsd;
    const costUsd = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
    if (costUsd > 0) {
      options.recordDelegatedSpendUsd?.(costUsd, rec?.id, { terminal: isTerminal });
      abortRunawayChildren();
    } else if (isTerminal && rec?.id) {
      // Settles the run, and drops a reservation an older version may have persisted for it.
      options.recordDelegatedSpendUsd?.(0, rec.id, { terminal: true });
    }
  };

  type ChildHandleRef = { id: string; childAgentId: string; childAgentKey: string; branch?: string };

  const recordChildResult = (
    child: ChildHandleRef,
    result: RunRecordLike | null,
    status?: "completed" | "running" | "failed",
    spend = false,
  ): void => {
    if (spend && result) {
      recordChildSpend(result, isTerminalChildStatus(result.status));
    }
    const resolvedStatus =
      status ??
      (result?.status === "completed"
        ? "completed"
        : result?.status === "failed" || result?.status === "cancelled"
          ? "failed"
          : "running");
    options.recordChildAgent?.({
      id: child.id,
      childAgentId: child.childAgentId,
      childAgentKey: child.childAgentKey,
      branch: child.branch,
      parentRunId: options.getRunId?.() ?? "",
      status: resolvedStatus,
      result,
    });
  };

  const requireChild = (childId: string, verb: "messaged" | "awaited") => {
    const child = options.getChildAgent?.(childId);
    if (!child) {
      throw new Error(
        `Unknown child agent '${childId}': only child agents created by this agent can be ${verb}`,
      );
    }
    return child;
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
    branch: string;
    repoId?: string | null;
  };
  type DelegateSlotWaitCheckpoint = {
    waitingSlot: true;
    slotId: string;
  };
  type DelegateCheckpoint = DelegateStarted | DelegateSlotWaitCheckpoint;

  const parkTimeouts = {
    delegate: options.delegateTimeoutMs ?? DELEGATE_WAIT_TIMEOUT_MS,
    waitAgent: options.waitAgentTimeoutMs ?? WAIT_AGENT_TIMEOUT_MS,
  };

  /**
   * Under a roster (`AgentConfig.delegateRoster`) the call must name a listed definition, and the child's handle and key
   * come from the run and tool call (`lib/delegate-roster.ts`). Null without a roster.
   */
  const rosterIds = (args: DelegateArgs, callId: string): { handleId: string; childKey: string } | null => {
    const roster = getConfig()?.delegateRoster;
    if (!roster) return null;
    const def = assertDelegateAllowed(roster, args);
    const handleId = delegateHandleId(options.getRunId?.() ?? "", callId);
    return { handleId, childKey: rosterChildKey(def, handleId) };
  };

  /**
   * Deterministic child handle, key, and run idempotency key for workflow `wf.tool(...)` steps
   * (`callId` = `wftool_<hash>`). Lets a resumed workflow reattach to a child run started before a restart
   * instead of creating a second child agent or second run.
   */
  const workflowStepDelegateIds = (
    parentKey: string,
    args: DelegateArgs,
    callId: string | undefined,
  ): { handleId: string; childKey: string; idempotencyKey: string; autoKey: boolean } | null => {
    if (typeof callId !== "string" || !callId.startsWith("wftool_")) return null;
    const roster = rosterIds(args, callId);
    if (roster) {
      return {
        handleId: roster.handleId,
        childKey: roster.childKey,
        idempotencyKey: `wf:${callId}`,
        autoKey: false,
      };
    }
    const suffix = callId.slice("wftool_".length, "wftool_".length + 16);
    const explicit = args.key?.trim();
    return {
      handleId: `sub_${suffix}`,
      childKey: explicit || `${parentKey}__sub_${suffix}`,
      idempotencyKey: `wf:${callId}`,
      autoKey: !explicit,
    };
  };

  /**
   * Create (or find) the child agent and start its run. `park` is set for `delegate`: the run starts through
   * `startDelegatedRun`, which makes the child tell the parent task when the run settles.
   */
  const startChild = async (
    args: DelegateArgs,
    park?: { plan: DelegatePlan; taskId: number },
    ids?: { handleId: string; childKey: string; idempotencyKey?: string; autoKey?: boolean } | null,
  ) => {
    const { env } = options;
    const config = requireConfig();
    const parentRunId = options.getRunId?.() ?? "";
    // Checked again here: a roster set after the plan was memoized still applies.
    if (config.delegateRoster) assertDelegateAllowed(config.delegateRoster, args);
    const tenantStub = getTenantStub(env, config.tenantId);
    const defSlug = args.definition?.trim() || undefined;
    const defEntry = defSlug ? await tenantStub.getDefinition(defSlug) : null;
    if (config.delegateRoster && !defEntry) throw new Error(`Agent definition '${defSlug}' no longer exists`);
    const defCfg = defEntry?.config;
    const childKey = park?.plan.childKey ?? ids?.childKey ?? resolveChildKey(config.key, args.key);
    const existingTarget = await tenantStub.resolveAgent(childKey);
    if (existingTarget) {
      const knownChild =
        options.getChildAgent?.(existingTarget.id) ?? options.getChildAgent?.(childKey) ?? null;
      const isOwnedAutoWorkflowChild = ids?.autoKey === true && childKey.startsWith(`${config.key}__sub_`);
      if (
        existingTarget.id === config.id ||
        (!knownChild && !isOwnedAutoWorkflowChild) ||
        (knownChild && knownChild.childAgentId !== existingTarget.id)
      ) {
        throw new Error(
          `Cannot delegate to key '${childKey}': an unrelated agent with this key already exists`,
        );
      }
      if (!park && ids?.idempotencyKey) {
        const handleId = ids.handleId;
        try {
          const existingRun = await getAgentStub(env, existingTarget.id).getRun(ids.idempotencyKey, true);
          options.recordChildRun?.(parentRunId, handleId, existingRun.id, existingTarget.id);
          recordChildSpend(existingRun, isTerminalChildStatus(existingRun.status));
          return {
            handleId,
            childAgentId: existingTarget.id,
            childKey,
            runRecord: existingRun,
            branch: existingTarget.branch || config.branch,
            repoId: existingTarget.repoId ?? config.repoId,
          };
        } catch (err) {
          if (extractApiError(err)?.code !== "run_not_found") throw err;
        }
      }
    }

    const thinkingLevel = args.thinkingLevel ?? defCfg?.thinkingLevel ?? config.thinkingLevel ?? null;
    if (thinkingLevel !== null && !THINKING_LEVELS.includes(thinkingLevel)) {
      throw apiError("invalid_request", "Invalid thinkingLevel");
    }
    const vm = delegateSandbox(env, config, defCfg?.sandbox, args.sandbox);
    const network = config.network ?? defCfg?.network ?? null;
    assertEnvironmentNetwork(vm.sandbox, network);
    const handleId = park?.plan.handleId ?? ids?.handleId ?? randomId("sub", 6);
    // CMA/OpenAI facade sessions keep `defaultBranch: "shared"` so child writes land on the session branch for
    // output/artifact publishing. `delegateRoster` also implies `"shared"` for warm CMA sessions created before
    // `delegate.defaultBranch` was stored.
    const parentDefaultBranch = config.delegate?.defaultBranch ?? (config.delegateRoster ? "shared" : undefined);
    const {
      repoId: childRepoId,
      lineage: childLineage,
      branch: childBranch,
    } = await provisionChildWorkspace({
      env,
      tenantId: config.tenantId,
      tenantStub,
      parent: {
        agentId: config.id,
        repoId: config.repoId,
        lineage: config.lineage,
        branch: config.branch,
        workspace: config.workspace,
        defaultBranch: parentDefaultBranch,
      },
      childKey,
      handleId,
      existingChild: existingTarget,
      forkRepo: args.forkRepo,
      branch: args.branch,
    });

    // Real spend only (#1511): a rerun after a restart (#1444) and a parallel sibling both see the parent's real
    // remaining, never one another's unspent budget.
    const childSpendLimit = resolveChildSpendLimit(defCfg?.spendLimitUsd ?? config.spendLimitUsd);
    const policy = childPolicy(config, defCfg);
    const builtinTools = policy.builtinTools?.filter(t => !DELEGATE_TOOLS.has(t));
    const workspace = hasWorkspacePolicy(config.workspace)
      ? config.workspace!
      : hasWorkspacePolicy(defCfg?.workspace ?? undefined)
        ? defCfg!.workspace!
        : null;
    const language = defCfg?.language !== undefined ? defCfg.language : config.language;
    const browser = (defCfg?.browser ?? undefined) || config.browser;
    const search = (defCfg?.search ?? undefined) || config.search;

    const childAgent = await upsertChildAgent(env, tenantStub, existingTarget?.id ?? null, {
      tenantId: config.tenantId,
      key: childKey,
      model: args.model ?? retirementOf(defCfg?.model ?? config.model)?.replacement ?? defCfg?.model ?? config.model,
      thinkingLevel,
      keyScope: policy.keyScope,
      instructions: args.instructions ?? defCfg?.instructions ?? config.instructions,
      ...(language !== undefined ? { language } : {}),
      ...(defEntry?.slug ? { definition: defEntry.slug } : {}),
      builtins: (defCfg?.builtins ?? config.builtins).filter((b) => b !== "delegate"),
      // A child keeps its parent's (or its definition's) opt-out of the history tools.
      ...((defCfg?.history ?? config.history)?.enabled === false ? { history: { enabled: false as const } } : {}),
      ...(builtinTools ? { builtinTools } : {}),
      network,
      webTools: policy.webTools,
      webProviders: policy.webProviders,
      workspace,
      ...vm,
      parentAgentId: config.id,
      // Inline children inherit the parent's credentials, definition children use their definition's (plus the
      // session's vault bindings); either way with their own placeholders (credentials/native.ts).
      egressSecrets: await childEgressSecrets(
        { env, tenantId: config.tenantId, tenant: tenantStub },
        config.egressSecrets,
        // A child named for a definition that is gone is not an inline child: none of the parent's native credentials.
        defSlug ? (defCfg ?? {}) : null,
        network,
        vm.sandbox?.env,
        (config.githubRepos ?? []).map((r) => r.id),
        // Session GitHub bindings go to a definition child only from a CMA session (its roster).
        Boolean(config.delegateRoster),
      ),
      egressSecretsRebind: true,
      skills: defCfg?.skills ?? config.skills,
      compactThresholdTokens: defCfg?.compactThresholdTokens ?? config.compactThresholdTokens,
      compactOnIdle:
        defCfg?.compactOnIdle !== undefined ? defCfg.compactOnIdle : config.compactOnIdle,
      tools: defCfg?.tools,
      mcpServers: defCfg?.mcpServers,
      ...(browser ? { browser } : {}),
      ...(search ? { search } : {}),
      ...(childSpendLimit !== undefined ? { spendLimitUsd: childSpendLimit } : {}),
      repoId: childRepoId,
      ...(childLineage !== undefined ? { lineage: childLineage } : {}),
      branch: childBranch,
    });

    if (park || ids?.idempotencyKey) {
      // Recorded before the run starts: the child's notification is only accepted for an agent in this table,
      // and a rerun after a crash finds the child it already made.
      recordChildResult(
        { id: handleId, childAgentId: childAgent.id, childAgentKey: childKey, branch: childBranch },
        null,
        "running",
      );
    }

    const childStub = getAgentStub(env, childAgent.id);
    const stepIdempotencyKey = park ? park.plan.idempotencyKey : ids?.idempotencyKey;
    const startBody = {
      admission: "queue" as const,
      ...(policy.keyScope ? { keyScope: policy.keyScope } : {}),
      prompt: args.prompt,
      wait: false,
      ...(stepIdempotencyKey ? { idempotencyKey: stepIdempotencyKey } : {}),
      ...(childSpendLimit !== undefined ? { spendLimitUsd: childSpendLimit } : {}),
    };
    const runRecord = park
      ? await childStub.startDelegatedRun(startBody, {
          agentId: config.id,
          taskId: park.taskId,
          tenantId: config.tenantId,
        })
      : await childStub.startRun(startBody);
    options.recordChildRun?.(parentRunId, handleId, runRecord.id, childAgent.id);
    recordChildSpend(runRecord, isTerminalChildStatus(runRecord.status));
    return { handleId, childAgentId: childAgent.id, childKey, runRecord, branch: childBranch, repoId: childRepoId };
  };

  const buildChildBranchNote = (
    childBranch: string,
    childRepoId: string | null | undefined,
    options: { filesChanged?: unknown; spawn?: boolean; headCommit?: string },
  ): string | undefined => {
    const cfg = getConfig();
    if (!cfg || !childRepoId || childRepoId !== cfg.repoId || childBranch === cfg.branch) return undefined;
    if (options.spawn) {
      return `Child branch '${childBranch}' is a live preview. Keep working in parallel. Call wait_agent until completed, then re-read or merge. No automatic merge.`;
    }
    const { headCommit, filesChanged } = options;
    const hasFilesTools = (cfg.builtins ?? []).includes("files");
    if (hasFilesTools && headCommit) {
      return `Child branch '${childBranch}' has not been merged. Re-read with read/list_files/grep_files({ at: headCommit }) or use repo_diff before merging.`;
    }
    if (hasFilesTools) {
      return `Child changes live on branch '${childBranch}' (not merged into '${cfg.branch}'). Read them with read/list_files/grep_files({ at: '${childBranch}' }) or diff with repo_diff({ from: '${cfg.branch}', to: '${childBranch}' }).`;
    }
    const changed = Array.isArray(filesChanged) && filesChanged.length > 0 ? filesChanged.join(", ") : null;
    const revision = headCommit ?? childBranch;
    return (
      `Child changes live on branch '${childBranch}' of repo '${childRepoId}' (not merged into '${cfg.branch}').` +
      (changed ? ` Files changed: ${changed}.` : "") +
      ` Enable the 'files' builtin to inspect them with read/list_files({ at: '${revision}' }), or read via GET /v2/repos/${childRepoId}/files?at=${encodeURIComponent(revision)}&path=<file>.`
    );
  };

  const runDelegation = async (synchronous: boolean, args: DelegateArgs, callId = "") => {
    if (options.onDelegate) {
      return options.onDelegate({ synchronous, ...args });
    }
    const wfIds = workflowStepDelegateIds(requireConfig().key, args, callId);
    const started = await startChild(args, undefined, wfIds ?? rosterIds(args, callId || randomId("call", 6)));
    recordChildResult(
      { id: started.handleId, childAgentId: started.childAgentId, childAgentKey: started.childKey, branch: started.branch },
      started.runRecord,
    );
    const branchNote = buildChildBranchNote(started.branch, started.repoId, { spawn: true });
    return {
      id: started.handleId,
      childAgentId: started.childAgentId,
      childKey: started.childKey,
      runId: started.runRecord.id,
      status: started.runRecord.status,
      branch: started.branch,
      ...(started.repoId ? { repoId: started.repoId } : {}),
      ...(branchNote ? { branchNote } : {}),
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

  const waitForChildSignal = async <C extends JsonValue>(params: {
    api: ToolExecutionApi<JsonValue, JsonValue>;
    context: Context;
    childAgentId: string;
    runId: string;
    deadline: number;
    kind: string;
    checkpoint: C;
    /** When false, `api.wake` belonged to an earlier park (e.g. `DelegateSlotAvailable`) and is not a child timeout. */
    checkWake?: boolean;
    beforePark?: () => Promise<RunRecordLike | null>;
    onSettled: (rec: RunRecordLike) => ToolExecutionResult | Promise<ToolExecutionResult>;
    onTimeout: (rec: RunRecordLike) => ToolExecutionResult | Promise<ToolExecutionResult>;
    /** Called if fetching the child run throws so callers can release concurrency slots without leaking for 6 h. */
    onError?: () => void;
  }): Promise<ToolExecutionResult | ToolPark<C>> => {
    const {
      api,
      context,
      childAgentId,
      runId,
      deadline,
      kind,
      checkpoint,
      checkWake = true,
      beforePark,
      onSettled,
      onTimeout,
      onError,
    } = params;
    const readChildOrRelease = async (): Promise<RunRecordLike> => {
      try {
        return await fetchChildRun(childAgentId, runId);
      } catch (err) {
        onError?.();
        throw err;
      }
    };
    const state = await api.readSignal(ChildRunSettled, runId, context);
    if (state?.kind === "value") {
      return onSettled(await readChildOrRelease());
    }
    if (state?.kind === "expired" || (checkWake && api.wake)) {
      const rec = await readChildOrRelease();
      if (isSettledChildStatus(rec.status)) return onSettled(rec);
      unparkRow(api);
      return onTimeout(rec);
    }
    const immediate = await beforePark?.();
    if (immediate) return onSettled(immediate);
    parkRow(api, kind, deadline);
    return {
      kind: "sleep",
      checkpoint,
      signals: [ChildRunSettled.key(runId)],
      until: deadline,
    };
  };

  type CollectRequest = ReturnType<typeof normalizeCollectOptions>;
  const validateCollection = (args: { collect?: string[]; collectTo?: string }) => {
    const request = normalizeCollectOptions(args.collect, args.collectTo);
    if (request.collect?.length && !requireConfig().repoId) {
      throw apiError("collect_no_host_repo", "Cannot collect files: parent agent has no repository");
    }
    return request;
  };
  const collectForParent = async (
    request: CollectRequest,
    child: CollectChildFilesParams["child"],
    defaultSubdir: string,
  ) => {
    const cfg = requireConfig();
    return collectChildFiles({
      env: options.env, tenantId: cfg.tenantId,
      host: { agentId: cfg.id, repoId: cfg.repoId, lineage: cfg.lineage, branch: cfg.branch, workspace: cfg.workspace },
      child, patterns: request.collect ?? [], collectTo: request.collectTo, defaultSubdir,
    });
  };

  const finishDelegate = async (
    api: ToolExecutionApi<JsonValue, JsonValue>,
    started: DelegateStarted,
    rec: RunRecordLike,
    request: CollectRequest & { key?: string },
  ): Promise<ToolExecutionResult> => {
    unparkRow(api);
    options.releaseDelegateSlot?.(started.handleId);
    recordChildResult(
      { id: started.handleId, childAgentId: started.childAgentId, childAgentKey: started.childKey, branch: started.branch },
      rec,
      rec.status === "completed" ? "completed" : "failed",
      true,
    );
    const collected = rec.status === "completed" && request.collect?.length
      ? (await collectForParent(request, {
          agentId: started.childAgentId, repoId: started.repoId ?? null, lineage: null,
          branch: started.branch, commitPending: rec.commitPending,
        }, sanitizeCollectChildSlug(request.key?.trim() || started.handleId, started.handleId))).collected
      : request.collect ? [] : undefined;
    const branchNote = collected?.length
      ? `Collected files are available on the parent branch. The child branch '${started.branch}' remains available.`
      : buildChildBranchNote(started.branch, started.repoId, { filesChanged: rec.filesChanged });
    return childRunToolResult(rec, {
      id: started.handleId,
      childAgentId: started.childAgentId,
      childKey: started.childKey,
      runId: rec.id,
      status: rec.status,
      branch: started.branch,
      ...(started.repoId ? { repoId: started.repoId } : {}),
      ...(branchNote ? { branchNote } : {}),
      text: rec.text,
      output: rec.output,
      filesChanged: rec.filesChanged,
      ...(collected !== undefined ? { collected } : {}),
      ...(rec.error ? { error: rec.error } : {}),
    }, started.childKey);
  };

  const abortChild = (child: DelegateStarted) =>
    cancelChildRun(options.env, requireConfig().tenantId, child.childAgentId, child.runId, "agent");

  const delegateTool = defineTool<typeof DELEGATE_PARAMETERS, JsonValue, DelegateCheckpoint>({
    name: "delegate",
    description:
      "Run a child and wait. Pass prompt and omit unused options. Children normally use refs/heads/sub/<slug>. Use collect for files, or read({ path, at: branch }) or repo_diff.",
    parameters: DELEGATE_PARAMETERS,
    prepareArguments: prepareDelegateArgs,
    // A rerun finds the same child and run through the memoized plan and the run's idempotency key.
    replay: "safe",
    async execute(args, api, context): Promise<ToolExecutionResult | ToolPark<DelegateCheckpoint>> {
      const request = { ...validateCollection(args), key: args.key };
      assertCollectBranch(args.branch?.trim(), Boolean(args.forkRepo), request.collect);
      if (options.onDelegate) {
        return formatToolOutput(await runDelegation(true, args));
      }
      const config = requireConfig();
      let started = await api.memo<DelegateStarted>("delegate.started", context);
      const wasAlreadyStarted = Boolean(started);
      let deadline = 0;
      if (!started) {
        const wfIds = workflowStepDelegateIds(config.key, args, api?.callId);
        const ids = rosterIds(args, api?.callId ?? "");
        const plan = await api.memo<DelegatePlan>(
          "delegate.plan",
          {
            handleId: wfIds?.handleId ?? ids?.handleId ?? randomId("sub", 6),
            childKey: wfIds?.childKey ?? ids?.childKey ?? resolveChildKey(config.key, args.key),
            idempotencyKey: wfIds?.idempotencyKey ?? `delegate:${randomId("idem", 8)}`,
            deadline: api.now() + parkTimeouts.delegate,
          },
          context,
        );
        deadline = plan.deadline;
        if (options.acquireDelegateSlot) {
          const slotSig = await api.readSignal(DelegateSlotAvailable, plan.handleId, context);
          if (slotSig?.kind === "expired" || (api.wake && !slotSig)) {
            options.releaseDelegateSlot?.(plan.handleId);
            unparkRow(api);
            return {
              isError: true,
              output: [{ type: "text", text: `Timed out waiting for delegate concurrency slot for '${plan.childKey}'` }],
              diagnostics: [
                {
                  severity: "error",
                  code: "delegate_timeout",
                  message: "Timed out waiting for a delegate concurrency slot",
                },
              ],
            };
          }
          const acquired = options.acquireDelegateSlot({
            slotId: plan.handleId,
            taskId: api.taskId,
            maxParallel: resolveDelegateMaxParallel(config),
            expiresAt: plan.deadline,
          });
          if (!acquired) {
            parkRow(api, "delegate_slot", plan.deadline);
            return {
              kind: "sleep",
              checkpoint: { waitingSlot: true, slotId: plan.handleId },
              signals: [DelegateSlotAvailable.key(plan.handleId)],
              until: plan.deadline,
            };
          }
        }
        let first: Awaited<ReturnType<typeof startChild>>;
        try {
          first = await startChild(args, { plan, taskId: api.taskId }, wfIds);
        } catch (err) {
          options.releaseDelegateSlot?.(plan.handleId);
          throw err;
        }
        started = await api.memo<DelegateStarted>(
          "delegate.started",
          {
            runId: first.runRecord.id,
            childAgentId: first.childAgentId,
            childKey: first.childKey,
            handleId: first.handleId,
            branch: first.branch,
            ...(first.repoId ? { repoId: first.repoId } : {}),
          },
          context,
        );
        // A child that settled before the park (it failed to start, or was instant): no wait.
        if (isSettledChildStatus(first.runRecord.status)) {
          return finishDelegate(api, started, first.runRecord, request);
        }
      } else {
        deadline = (await api.memo<DelegatePlan>("delegate.plan", context))?.deadline ?? api.now();
      }
      const current = started;
      return waitForChildSignal({
        api,
        context,
        childAgentId: current.childAgentId,
        runId: current.runId,
        deadline,
        kind: "delegate",
        checkpoint: current,
        checkWake: wasAlreadyStarted,
        onSettled: (rec) => finishDelegate(api, current, rec, request),
        onError: () => {
          unparkRow(api);
          options.releaseDelegateSlot?.(current.handleId);
        },
        onTimeout: async (rec) => {
          options.releaseDelegateSlot?.(current.handleId);
          await abortChild(current);
          recordChildResult(
            { id: current.handleId, childAgentId: current.childAgentId, childAgentKey: current.childKey },
            rec,
            "failed",
          );
          return {
            isError: true,
            output: [{ type: "text", text: `Timed out waiting for child agent '${current.childKey}'` }],
            diagnostics: [{ severity: "error", code: "delegate_timeout", message: "Timed out waiting for the child agent" }],
          };
        },
      });
    },
    async cancel(_args, api, context) {
      unparkRow(api);
      const cp = api.checkpoint;
      const started =
        (cp && typeof cp === "object" && "childAgentId" in cp ? (cp as DelegateStarted) : undefined) ??
        (await api.memo<DelegateStarted>("delegate.started", context));
      const plan = await api.memo<DelegatePlan>("delegate.plan", context);
      const slotId =
        started?.handleId ??
        plan?.handleId ??
        (cp && typeof cp === "object" && "slotId" in cp && typeof cp.slotId === "string" ? cp.slotId : undefined);
      if (slotId) options.releaseDelegateSlot?.(slotId);
      if (!started) return;
      await abortChild(started);
    },
  });

  const spawnAgentTool = defineTool({
    name: "spawn_agent",
    description:
      "Start an async child and return its handle and branch. Omit unused options. Keep working in parallel. Wait for wait_agent to return completed before reading or merging its branch. Pass collect/collectTo to wait_agent or delegate.",
    parameters: SPAWN_AGENT_PARAMETERS,
    prepareArguments: prepareDelegateArgs,
    async execute(args, api) {
      const rawArgs = args as { collect?: unknown; collectTo?: unknown };
      if (rawArgs.collect !== undefined || rawArgs.collectTo !== undefined) {
        throw apiError("invalid_request", "`collect` / `collectTo` is not supported on `spawn_agent`: pass them to `delegate` or `wait_agent`");
      }
      return formatToolOutput(await runDelegation(false, args, api?.callId));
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
    async execute(args, api) {
      const child = requireChild(args.childId, "messaged");
      const parentRunId = options.getRunId?.() ?? "";
      if (child.status === "archived") {
        throw new Error(`Child agent '${args.childId}' is archived and cannot receive messages`);
      }
      const parent = getConfig();
      const childSpendLimit = resolveChildSpendLimit(parent?.spendLimitUsd);
      const whileRunning = args.whileRunning === "steer" ? "steer" : "queue";
      if (whileRunning === "steer" && childSpendLimit !== undefined) {
        throw new ApiError(
          400,
          "invalid_spend_limit",
          "A run with a spend limit must use whileRunning: queue",
        );
      }
      const stub = getAgentStub(options.env, child.childAgentId);
      let out = await stub.startRun({
        prompt: args.prompt,
        ...(parent?.keyScope ? { keyScope: parent.keyScope } : {}),
        whileRunning,
        // An inline wait holds the parent's slot and could otherwise wait on itself.
        admission: args.wait ? "reject" : "queue",
        // Record the launch before blocking. A steer joins another run and never owns it.
        wait: Boolean(args.wait && whileRunning === "steer"),
        ...(typeof api?.callId === "string" && api.callId.startsWith("wftool_")
          ? { idempotencyKey: `wf:${api.callId}` }
          : {}),
        ...(childSpendLimit !== undefined && whileRunning !== "steer"
          ? { spendLimitUsd: childSpendLimit }
          : {}),
      }, args.wait ? { waitOnlyForSteer: true } : undefined);
      if (!out.batchedInto) options.recordChildRun?.(parentRunId, child.id, out.id, child.childAgentId);
      if (args.wait && !isSettledChildStatus(out.status)) {
        try {
          out = await stub.waitForChildRun(out.id);
        } catch (error) {
          if (!isMissingRpcMethod(error, "waitForChildRun")) throw error;
          // Deferred rollout: older children only expose getRun.
          do {
            await sleep(500);
            out = await stub.getRun(out.id);
          } while (!isSettledChildStatus(out.status));
        }
      }
      recordChildSpend(out, isTerminalChildStatus(out.status));
      if (!out.batchedInto) recordChildResult(child, out);
      return formatToolOutput(out);
    },
  });

  type WaitCheckpoint = { runId: string; childAgentId: string };

  const waitAgentTool = defineTool<
    typeof WAIT_AGENT_PARAMETERS,
    JsonValue,
    WaitCheckpoint
  >({
    name: "wait_agent",
    description: "Wait up to 30s. On timedOut, keep working in parallel or wait again. Once completed, re-read at headCommit before merging. Optional collect copies matches to the parent.",
    parameters: WAIT_AGENT_PARAMETERS,
    replay: "safe",
    async execute(args, api, context): Promise<ToolExecutionResult | ToolPark<WaitCheckpoint>> {
      const request = validateCollection(args);
      const child = requireChild(args.childId, "awaited");
      const agentId = child.childAgentId;
      const stub = getAgentStub(options.env, agentId);
      const prevRun = child.result as { id?: string } | null;
      const finish = async (rec: RunRecordLike): Promise<ToolExecutionResult> => {
        unparkRow(api);
        // An explicit wait for an older run must not replace the current handle (or lose its spend).
        if (prevRun?.id && prevRun.id !== rec.id) recordChildSpend(rec);
        else recordChildResult(child, rec, undefined, true);

        const handle = { childId: child.id, runId: rec.id };
        const collection = request.collect ? { collected: [] as string[] } : undefined;
        if (rec.status !== "completed") {
          return childRunToolResult(rec, { ...handle, branch: child.branch, ...rec, ...collection }, child.childAgentKey);
        }

        const { repoId, lineage, branch, activeRunId, lastRunId } = await childWorkspace(options.env, agentId);
        // A delayed wait can address a previous run. Never stop a newer run's workspace.
        const newerRun = [activeRunId, lastRunId].some(id => id && id !== rec.id);
        const commitPending = rec.commitPending && !newerRun;
        const source = { agentId, repoId, lineage, branch, commitPending };
        let headCommit: string | undefined;
        if (collection && request.collect?.length) {
          const result = await collectForParent(request, source, sanitizeCollectChildSlug(child.childAgentKey || child.id, child.id));
          collection.collected = result.collected;
          headCommit = result.childCommit;
        } else if (repoId) {
          const tenantId = requireConfig().tenantId;
          const resolved = lineage ?? (await getTenantStub(options.env, tenantId).getRepo(repoId)).lineage;
          headCommit = await pinChildHead(new CamelFsClient(options.env, tenantId), resolved, source);
        }
        const branchNote = newerRun && repoId
          ? "A later run may have changed this branch. headCommit is the current head. Wait for the latest run before merging."
          : buildChildBranchNote(branch, repoId, { headCommit, filesChanged: rec.filesChanged });
        return formatToolOutput({ ...handle, branch, repoId: repoId ?? undefined, headCommit, branchNote, ...rec, ...collection });
      };

      // The run to wait for is fixed on the first call; a wake or rerun reads the same one.
      let runId = await api.memo<string>("wait.runId", context);
      if (!runId) {
        runId = args.runId ?? prevRun?.id ?? (await childWorkspace(options.env, agentId)).lastRunId;
        if (!runId) {
          unparkRow(api);
          throw new Error(`Timed out waiting for child agent '${args.childId}'`);
        }
        runId = await api.memo<string>("wait.runId", runId, context);
      }
      const deadline = await api.memo<number>("wait.deadline", api.now() + parkTimeouts.waitAgent, context);
      const resolvedRunId = runId;

      return waitForChildSignal({
        api,
        context,
        childAgentId: agentId,
        runId: resolvedRunId,
        deadline,
        kind: "wait_agent",
        checkpoint: { runId: resolvedRunId, childAgentId: agentId },
        beforePark: async () => {
          const config = requireConfig("Agent configuration is not available");
          const current = await fetchChildRun(agentId, resolvedRunId);
          if (isSettledChildStatus(current.status)) return current;
          // Register for the run, then park on its signal. The child answers with the current record, so a run that
          // settled meanwhile returns at once, and one that settles later signals this task: nothing polls.
          const rec = await stub.watchChildRun(resolvedRunId, {
            agentId: config.id,
            taskId: api.taskId,
            tenantId: config.tenantId,
          });
          return isSettledChildStatus(rec.status) ? rec : null;
        },
        onSettled: finish,
        onTimeout: async (rec) => {
          // Handles created before the branch column was added can still be in flight.
          const branch = child.branch ?? await childWorkspace(options.env, agentId).then(s => s.branch).catch(() => undefined);
          // V2-L74: identical successes also trip the guard. Include progress even when a script ignores the JSON.
          const elapsedMs = api.now() - (rec.queuedAt ?? rec.startedAt ?? 0);
          return {
            ...formatToolOutput({
              status: rec.status, timedOut: true, childId: child.id, runId: resolvedRunId, branch, elapsedMs,
            }),
            diagnostics: [{
              severity: "info", code: "child_wait",
              message: `Child ${child.id} still ${rec.status} after ${elapsedMs} ms. Continue parallel work or call wait_agent again.`,
            }],
          };
        },
      });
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
