import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { isParkingCustomTool } from "../lib/codemode-park-policy.ts";
import { ApiError, type AgentConfig } from "../types.ts";

/**
 * Tools directly callable by the model (`callers: ["model", "tools"]`).
 * Note: `{ kind: "sleep" }` parking tools (`delegate`, `wait_agent`, and parking custom tools) stay directly callable;
 * `ask_human` is model-only (`MODEL_ONLY_PARKING_TOOL_NAMES`) until UI/chat clients handle codemode-nested
 * `ask_human` inputs (foreground codemode itself already parks via `codemode-extension.ts`); `spawn_agent` and
 * `send_message` remain codemode-only. Workflow lifecycle tools (`run_workflow`, `get_workflow`, `stop_workflow`) and
 * swarm leader tools (`map_agents`, `run_agents`, `get_swarm_result`) are opt-in via `builtins: ["workflows"]` /
 * `builtins: ["swarm"]` and directly model-callable so models can orchestrate fan-outs in one turn without
 * double-escaping scripts inside `codemode` (matching CMA dynamic workflows).
 */
export const DIRECT_MODEL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "codemode",
  "read",
  "write",
  "edit",
  "apply_patch",
  "bash",
  "web_search",
  "memory_read",
  "ask_human",
  "delegate",
  "wait_agent",
  "map_agents",
  "run_agents",
  "get_swarm_result",
  "run_workflow",
  "get_workflow",
  "stop_workflow",
]);

/**
 * Marks every tool outside `DIRECT_MODEL_TOOL_NAMES` (and optional `extraDirectToolNames`) as codemode-only
 * (`callers: ["tools"]`), while direct tools keep both `"model"` and `"tools"` so they remain callable either directly
 * or inside `codemode` scripts.
 */
/**
 * `ask_human` is model-only (`callers: ["model"]`), never callable from foreground codemode scripts. Foreground
 * `codemode` already parks at `$0` (`codemode-extension.ts`), but keeping `ask_human` model-only stays until UI/chat
 * clients handle codemode-nested `ask_human` inputs (`toolCallId` `<call>/c<n>`). `camelAI`'s own ask tool is already
 * model-only (`agent-runtime/exposure: direct`). `delegate`, `wait_agent` and parking custom tools keep their
 * nested-call flows (`codemode-first-tools.test.ts` and `codemode-park.test.ts`).
 */
export const MODEL_ONLY_PARKING_TOOL_NAMES: ReadonlySet<string> = new Set(["ask_human"]);

export function applyCodemodeCallers(ext: Extension, extraDirectToolNames?: ReadonlySet<string>): Extension {
  if (!ext.tools?.length) return ext;
  return {
    ...ext,
    tools: ext.tools.map((tool) => {
      if (
        tool.name === "codemode" ||
        tool.name === TOOL_SEARCH_TOOL_NAME ||
        (tool.callers?.length === 1 && tool.callers[0] === "model")
      ) {
        return tool;
      }
      const callers: readonly ("model" | "tools")[] = MODEL_ONLY_PARKING_TOOL_NAMES.has(tool.name)
        ? ["model"]
        : DIRECT_MODEL_TOOL_NAMES.has(tool.name) || extraDirectToolNames?.has(tool.name)
          ? ["model", "tools"]
          : ["tools"];
      return { ...tool, callers: [...callers] } as ToolRegistration;
    }),
  };
}

export function directCustomToolNames(cfg: Pick<AgentConfig, "tools">): Set<string> {
  const seen = new Set<string>();
  const direct = new Set<string>();
  for (const tool of cfg.tools ?? []) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    if (isParkingCustomTool(tool)) direct.add(tool.name);
  }
  return direct;
}

export const FILES_TOOL_NAMES = new Set([
  "read",
  "write",
  "edit",
  "apply_patch",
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
  T extends { extension: { name: string }; tool: { name: string; deferred?: boolean; callers?: readonly ("model" | "tools")[] } },
>(
  registeredTools: readonly T[],
  cfg: Pick<AgentConfig, "builtins" | "tools" | "skills" | "mcpServers" | "builtinTools"> & Partial<Pick<AgentConfig, "channel" | "history" | "memoryStores" | "historyStores">>,
  model?: { applyPatch: boolean },
): T[] {
  const builtins = new Set(cfg.builtins ?? []);
  const customNames = new Set((cfg.tools ?? []).map((t) => t.name));
  const hasSkills = builtins.has("skills") || (cfg.skills?.length ?? 0) > 0;
  const hasMcp = (cfg.mcpServers?.length ?? 0) > 0;

  // Workflows use the literal allowlist. On Responses, patch is also an interface to edit.
  // The execution env checks each operation against the original list before applying it.
  const onlyBuiltins = cfg.builtinTools ? new Set(cfg.builtinTools) : null;
  const builtin = (name: string) => !onlyBuiltins || onlyBuiltins.has(name);
  const baseEnabled = registeredTools.filter(
    ({ extension, tool: { name } }) => {
      if (name === "codemode" || name === TOOL_SEARCH_TOOL_NAME) return false;
      // Pi composes by name, but workflow steps take the first enabled entry.
      if (customNames.has(name) && extension.name !== "camelrun-mcp") {
        return extension.name === "camelrun-custom-and-web";
      }
      if (extension.name === "camelrun-telemetry") return builtins.has("telemetry") && builtin(name);
      if (name === "apply_patch" && extension.name === "coding-tools") {
        return builtins.has("files") &&
          (model ? model.applyPatch && (builtin(name) || builtin("edit")) : builtin(name));
      }
      return ((extension.name === "camelrun-mcp" && hasMcp) ||
        ((name === "read_skill" || name === "search_skills") && hasSkills) ||
        // Every agent of an adapter channel can post on its channel (worker/src/channels/agent-tool.ts).
        (extension.name === "camelrun-channel" && Boolean(cfg.channel)) ||
        // The history tools are every agent's unless opted out, and always enabled when historyStores are attached.
        (extension.name === "camelrun-history" && (cfg.history?.enabled !== false || (cfg.historyStores?.length ?? 0) > 0)) ||
        // Attached memory stores give the agent memory_list/read/write/delete tools.
        (extension.name === "camelrun-memory" && (cfg.memoryStores?.length ?? 0) > 0) ||
        (builtin(name) && enabledBySuite(extension.name, name, builtins)));
    },
  );
  const hasCallableTools = baseEnabled.some(({ tool }) => !tool.callers || tool.callers.includes("tools"));
  const codemodeEntry =
    builtins.has("codemode") || hasCallableTools
      ? registeredTools.find(({ tool: { name } }) => name === "codemode")
      : undefined;
  const directCustomNames = directCustomToolNames(cfg);
  const isModelCallable = (tool: { name: string; callers?: readonly ("model" | "tools")[] }) =>
    tool.callers ? tool.callers.includes("model") : DIRECT_MODEL_TOOL_NAMES.has(tool.name) || directCustomNames.has(tool.name);
  const hasDeferredTools = baseEnabled.some(({ tool }) => tool.deferred === true && isModelCallable(tool));
  const enableToolSearch = builtins.has("tool_search") || hasDeferredTools;
  const toolSearchEntry = enableToolSearch
    ? registeredTools.find(({ tool: { name } }) => name === TOOL_SEARCH_TOOL_NAME)
    : undefined;
  return [...baseEnabled, ...(codemodeEntry ? [codemodeEntry] : []), ...(toolSearchEntry ? [toolSearchEntry] : [])];
}

/** True when a builtin suite in `builtins` adds the tool `name`. */
function enabledBySuite(
  extensionName: string,
  name: string,
  builtins: ReadonlySet<string>,
): boolean {
  return (
    (FILES_TOOL_NAMES.has(name) && builtins.has("files")) ||
    (name === "render_image" && builtins.has("images")) ||
    (name === "bash" && builtins.has("bash")) ||
    (name === "ask_human" && builtins.has("human")) ||
    (extensionName === "camelrun-browser" && builtins.has("browser")) ||
    (extensionName === "camelrun-delegate" && builtins.has("delegate")) ||
    (extensionName === "camelrun-swarm" && builtins.has("swarm")) ||
    (name === "web_extract" && builtins.has(name)) ||
    (name === "web_screenshot" && builtins.has(name)) ||
    (name === "web_fetch" && builtins.has("web_fetch")) ||
    (name === "web_search" && builtins.has("web_search")) ||
    ((name === "run_workflow" || name === "get_workflow" || name === "stop_workflow") && builtins.has("workflows"))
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
