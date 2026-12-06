import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { ApiError, type AgentConfig } from "../types.ts";

export const FILES_TOOL_NAMES = new Set([
  "read",
  "write",
  "edit",
  "list_files",
  "grep_files",
  "delete_file",
  "repo_checkpoint",
  "repo_restore",
  "repo_history",
  "repo_diff",
  "view_image",
]);

/**
 * Shared enabled-tool predicate used by both `buildAgentChange` (LLM runs) and
 * `executeRegisteredTool` (workflow tool steps), ensuring workflows cannot invoke
 * tools disabled by `cfg.builtins`, `cfg.tools`, or `cfg.mcpServers`.
 */
export function filterEnabledToolEntries<
  T extends { extension: { name: string }; tool: { name: string; deferred?: boolean } },
>(
  registeredTools: readonly T[],
  cfg: Pick<AgentConfig, "builtins" | "tools" | "skills" | "mcpServers" | "builtinTools"> & Partial<Pick<AgentConfig, "channel" | "history" | "memoryStores" | "historyStores">>,
  opts: { hasCodemodeSandbox: boolean },
): T[] {
  const builtins = new Set(cfg.builtins ?? []);
  const customNames = new Set((cfg.tools ?? []).map((t) => t.name));
  const hasSkills = builtins.has("skills") || (cfg.skills?.length ?? 0) > 0;
  const hasMcp = (cfg.mcpServers?.length ?? 0) > 0;

  // `builtinTools` narrows what the builtin suites add, so a tool left out is never registered.
  const onlyBuiltins = cfg.builtinTools ? new Set(cfg.builtinTools) : null;
  const builtin = (name: string) => !onlyBuiltins || onlyBuiltins.has(name);
  const baseEnabled = registeredTools.filter(
    ({ extension, tool: { name } }) =>
      customNames.has(name) ||
      (extension.name === "camelrun-mcp" && hasMcp) ||
      ((name === "read_skill" || name === "search_skills") && hasSkills) ||
      // Every agent of an adapter channel can post on its channel (worker/src/channels/agent-tool.ts).
      (extension.name === "camelrun-channel" && Boolean(cfg.channel)) ||
      // The history tools are every agent's, unless opted out (`builtins: ["history"]` is accepted and changes nothing).
      (extension.name === "camelrun-history" && cfg.history?.enabled !== false) ||
      // Attached memory stores give the agent memory_list/read/write/delete tools.
      (extension.name === "camelrun-memory" && (cfg.memoryStores?.length ?? 0) > 0) ||
      // Attached history stores give the agent cross-session history_store_search/read tools.
      (extension.name === "camelrun-history-stores" && (cfg.historyStores?.length ?? 0) > 0) ||
      (builtin(name) && enabledBySuite(extension.name, name, builtins, opts)),
  );
  const hasDeferredTools = baseEnabled.some(({ tool }) => tool.deferred === true);
  const enableToolSearch = builtins.has("tool_search") || hasDeferredTools;
  const toolSearchEntry = enableToolSearch
    ? registeredTools.find(({ tool: { name } }) => name === TOOL_SEARCH_TOOL_NAME)
    : undefined;
  return [...baseEnabled, ...(toolSearchEntry ? [toolSearchEntry] : [])];
}

/** True when a builtin suite in `builtins` adds the tool `name`. */
function enabledBySuite(
  extensionName: string,
  name: string,
  builtins: ReadonlySet<string>,
  opts: { hasCodemodeSandbox: boolean },
): boolean {
  return (
    (FILES_TOOL_NAMES.has(name) && builtins.has("files")) ||
    (name === "render_image" && builtins.has("images")) ||
    (name === "bash" && builtins.has("bash")) ||
    (name === "codemode" && builtins.has("codemode") && opts.hasCodemodeSandbox) ||
    (name === "ask_human" && builtins.has("human")) ||
    (extensionName === "camelrun-browser" && builtins.has("browser")) ||
    (extensionName === "camelrun-delegate" && builtins.has("delegate")) ||
    (name === "web_fetch" && builtins.has("web_fetch")) ||
    (name === "web_search" && builtins.has("web_search")) ||
    (name === "run_workflow" && builtins.has("workflows"))
  );
}

/**
 * Strictly namespace workflow checkpoint refs under `refs/checkpoints/`, rejecting
 * traversal (`..`, `.`) or non-checkpoint ref prefixes (`refs/heads/...`, `refs/tags/...`).
 */
export function normalizeCheckpointRef(message: string, now = Date.now()): string {
  const trimmed = message.trim();
  if (!trimmed) {
    return `refs/checkpoints/cp-${now}`;
  }
  const stripped = trimmed.startsWith("refs/checkpoints/")
    ? trimmed.slice("refs/checkpoints/".length)
    : trimmed;
  if (
    !stripped ||
    stripped === "refs" ||
    stripped.startsWith("refs/") ||
    stripped.startsWith("/") ||
    stripped.endsWith("/") ||
    stripped.includes("//") ||
    stripped.includes("\\") ||
    stripped.includes("..")
  ) {
    throw new ApiError(
      400,
      "invalid_checkpoint_ref",
      `Invalid checkpoint ref '${message}': checkpoint refs must stay under refs/checkpoints/`,
    );
  }
  const sanitized = stripped
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const segments = sanitized.split("/");
  if (
    !sanitized ||
    !/^[A-Za-z0-9._/-]+$/.test(sanitized) ||
    segments.some((seg) => !seg || seg === "." || seg === ".." || seg === "refs" || seg.startsWith("."))
  ) {
    throw new ApiError(
      400,
      "invalid_checkpoint_ref",
      `Invalid checkpoint ref '${message}': checkpoint refs must stay under refs/checkpoints/`,
    );
  }
  return `refs/checkpoints/${sanitized}`;
}
