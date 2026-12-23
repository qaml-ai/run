/**
 * Pure translations from LangGraph Agent Server / Deep Agents data to camelRun shapes. No I/O here, so the
 * importer's rules are easy to test and to read.
 *
 * - LangChain messages (`{type: "human" | "ai" | "tool" | "system", content, tool_calls, tool_call_id}`, or the
 *   `{role}` form) become camelRun `StoredMessage`s for `POST /v2/agents/:key/import-history`.
 * - Deep Agents virtual files (`state.files`: path -> `{content: string | string[], encoding?}`) become repo puts.
 * - `state.todos` becomes a `TODOS.md` checklist in the repo.
 * - Assistant config (`context`, else `config.configurable`) becomes a camelRun definition.
 * - Store namespaces become one JSON file per namespace in a store repo.
 * - Crons become agent schedules.
 */

import { FILES_WRITE_EXTRAS, importedApprovals } from "../../lib/approval.ts";
import type { AgentUpsertInput, BuiltinSuite, McpServerSpec, StoredMessage } from "../../types.ts";

export const LIMITS = {
  messagesPerThread: 5_000,
  historyBytesPerThread: 8 * 1024 * 1024,
  filesPerThread: 1_000,
  fileBytes: 4 * 1024 * 1024,
  filesBytesPerThread: 16 * 1024 * 1024,
  storeItems: 5_000,
  storeBytes: 16 * 1024 * 1024,
  instructionsChars: 200_000,
} as const;

/** A note for the report: something that was dropped, or that the customer must do by hand. */
export interface ReportNote {
  kind: "assistant" | "thread" | "message" | "file" | "todos" | "store" | "cron" | "tool" | "approval" | "skill" | "graph" | "state";
  id: string;
  reason: string;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

// ---- Messages ----

function blocksToText(content: unknown, onDropped: (type: string) => void): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (isObj(block)) {
      const type = typeof block.type === "string" ? block.type : "unknown";
      if ((type === "text" || type === "text_delta") && typeof block.text === "string") parts.push(block.text);
      // Tool calls also arrive as `tool_calls`; reasoning is not replayed to the model.
      else if (type === "tool_use" || type === "tool_call" || type === "thinking" || type === "reasoning" || type === "redacted_thinking") continue;
      else onDropped(type);
    }
  }
  return parts.join("\n");
}

function messageKind(m: Obj): "user" | "assistant" | "tool" | "system" | "other" {
  const t = String(m.type ?? m.role ?? "").toLowerCase();
  if (t === "human" || t === "user" || t === "humanmessage" || t === "humanmessagechunk") return "user";
  if (t === "ai" || t === "assistant" || t === "aimessage" || t === "aimessagechunk") return "assistant";
  if (t === "tool" || t === "toolmessage" || t === "function") return "tool";
  if (t === "system" || t === "systemmessage" || t === "developer") return "system";
  return "other";
}

function toolCallsOf(m: Obj): Array<{ id: string; name: string; args: Record<string, unknown> }> {
  const out: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  const raw = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  for (const call of raw) {
    if (!isObj(call)) continue;
    // LangChain: {id, name, args}; OpenAI-style: {id, function: {name, arguments}}.
    const fn = isObj(call.function) ? call.function : undefined;
    const name = str(call.name) ?? str(fn?.name);
    if (!name) continue;
    let args: unknown = call.args ?? fn?.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = { input: args };
      }
    }
    out.push({ id: str(call.id) ?? `lgcall_${out.length}_${name}`, name, args: isObj(args) ? args : { value: args } });
  }
  return out;
}

const estimateTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));

/**
 * Translate a thread's `values.messages` into camelRun history. Tool calls stay paired with their results: a call
 * with no result (a pending interrupt when the thread was read) gets an error result, and a result with no call is
 * dropped, since a provider rejects either.
 */
export function translateMessages(
  threadId: string,
  messages: unknown,
  importedAt: number,
): { messages: StoredMessage[]; notes: ReportNote[] } {
  const notes: ReportNote[] = [];
  const out: StoredMessage[] = [];
  if (!Array.isArray(messages)) return { messages: out, notes };
  const runId = `lg_import_${threadId}`.slice(0, 120);
  const dropped = new Map<string, number>();
  const onDropped = (type: string) => dropped.set(type, (dropped.get(type) ?? 0) + 1);
  let openCalls: Array<{ id: string; name: string }> = [];
  const answered = new Set<string>();
  let bytes = 0;

  const push = (role: StoredMessage["role"], content: StoredMessage["content"]) => {
    const text = content.text ?? "";
    out.push({
      seq: out.length + 1,
      runId: role === "tool" ? null : runId,
      role,
      content,
      tokensEst: estimateTokens(text + JSON.stringify(content.toolCalls ?? [])),
      createdAt: importedAt + out.length,
    });
  };
  const closeOpenCalls = () => {
    for (const call of openCalls) {
      if (answered.has(call.id)) continue;
      push("tool", {
        toolCallId: call.id,
        toolName: call.name,
        text: "[not imported: this tool call had no result when the thread was exported]",
        isError: true,
      });
    }
    openCalls = [];
  };

  for (const raw of messages) {
    if (out.length >= LIMITS.messagesPerThread) {
      notes.push({ kind: "message", id: threadId, reason: `history truncated at ${LIMITS.messagesPerThread} messages` });
      break;
    }
    if (!isObj(raw)) continue;
    bytes += JSON.stringify(raw).length;
    if (bytes > LIMITS.historyBytesPerThread) {
      notes.push({ kind: "message", id: threadId, reason: `history truncated at ${LIMITS.historyBytesPerThread} bytes` });
      break;
    }
    const kind = messageKind(raw);
    const meta = str(raw.id) ? { langgraph: { id: raw.id as string } } : undefined;
    if (kind === "tool") {
      const callId = str(raw.tool_call_id);
      const call = callId ? openCalls.find((c) => c.id === callId) : undefined;
      if (!call || answered.has(call.id)) {
        notes.push({ kind: "message", id: threadId, reason: `tool result for unknown call '${callId ?? "?"}' dropped` });
        continue;
      }
      answered.add(call.id);
      push("tool", {
        toolCallId: call.id,
        toolName: str(raw.name) ?? call.name,
        text: blocksToText(raw.content, onDropped),
        isError: raw.status === "error",
        ...(meta ? { meta } : {}),
      });
      continue;
    }
    closeOpenCalls();
    if (kind === "user") {
      push("user", { text: blocksToText(raw.content, onDropped), ...(meta ? { meta } : {}) });
    } else if (kind === "assistant") {
      const calls = toolCallsOf(raw);
      const text = blocksToText(raw.content, onDropped);
      push("assistant", {
        ...(text ? { text } : {}),
        ...(calls.length
          ? { toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args, argumentsJson: JSON.stringify(c.args) })) }
          : {}),
        ...(meta ? { meta } : {}),
      });
      openCalls = calls.map((c) => ({ id: c.id, name: c.name }));
    } else if (kind === "system") {
      notes.push({ kind: "message", id: threadId, reason: "system message dropped (the definition's instructions replace it)" });
    } else {
      notes.push({ kind: "message", id: threadId, reason: `message of type '${String(raw.type ?? raw.role)}' dropped` });
    }
  }
  closeOpenCalls();
  for (const [type, count] of dropped) {
    notes.push({ kind: "message", id: threadId, reason: `${count} '${type}' content block(s) dropped (only text is imported)` });
  }
  return { messages: out, notes };
}

// ---- Files and todos ----

export interface RepoPut {
  path: string;
  content?: string;
  base64?: string;
}

/** `/notes/a.md` -> `notes/a.md`; null for paths that would escape the repo. */
export function repoPath(raw: string): string | null {
  const parts = raw.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.some((p) => p === ".." || p.includes("\0"))) return null;
  const path = parts.join("/");
  return path.length > 1024 ? null : path;
}

function fileContent(value: unknown): { content?: string; base64?: string } | null {
  if (typeof value === "string") return { content: value };
  if (!isObj(value)) return null;
  const c = value.content;
  const text = Array.isArray(c) ? c.map(String).join("\n") : typeof c === "string" ? c : null;
  if (text === null) return null;
  return value.encoding === "base64" ? { base64: text } : { content: text };
}

/**
 * Deep Agents files become repo files. Files under a configured skills source (`/skills/<name>/SKILL.md`) are also
 * copied to `.agents/skills/<name>/...`. camelRun does not read repo-local skills: they are files there, and the
 * import notes say to upload them with `PUT /v2/skills/:slug` to use them as skills.
 */
export function translateFiles(
  threadId: string,
  files: unknown,
  skillSources: string[],
): { puts: RepoPut[]; notes: ReportNote[] } {
  const notes: ReportNote[] = [];
  const puts: RepoPut[] = [];
  if (!isObj(files)) return { puts, notes };
  let total = 0;
  const sources = skillSources.map((s) => repoPath(s)).filter((s): s is string => Boolean(s));
  for (const [rawPath, value] of Object.entries(files)) {
    const path = repoPath(rawPath);
    const body = fileContent(value);
    if (!path || !body) {
      notes.push({ kind: "file", id: `${threadId}:${rawPath.slice(0, 200)}`, reason: "unreadable file entry or unsafe path skipped" });
      continue;
    }
    const size = (body.content ?? body.base64 ?? "").length;
    if (size > LIMITS.fileBytes) {
      notes.push({ kind: "file", id: `${threadId}:${path}`, reason: `larger than ${LIMITS.fileBytes} bytes, skipped` });
      continue;
    }
    if (puts.length >= LIMITS.filesPerThread || total + size > LIMITS.filesBytesPerThread) {
      notes.push({ kind: "file", id: `${threadId}:${path}`, reason: "thread file limit reached, skipped" });
      continue;
    }
    total += size;
    puts.push({ path, ...body });
    for (const source of sources) {
      if (path.startsWith(`${source}/`) && path.slice(source.length + 1).includes("/")) {
        puts.push({ path: `.agents/skills/${path.slice(source.length + 1)}`, ...body });
      }
    }
  }
  return { puts, notes };
}

export function todosMarkdown(todos: unknown): string | null {
  if (!Array.isArray(todos) || todos.length === 0) return null;
  const lines = ["# Todos", "", "Imported from the Deep Agents `todos` state. Keep this list current as you work.", ""];
  for (const todo of todos) {
    if (!isObj(todo) || typeof todo.content !== "string") continue;
    const status = String(todo.status ?? "pending");
    const box = status === "completed" ? "[x]" : "[ ]";
    lines.push(`- ${box} ${todo.content.replace(/\s+/g, " ").trim()}${status === "in_progress" ? " (in progress)" : ""}`);
  }
  return lines.length > 4 ? `${lines.join("\n")}\n` : null;
}

// ---- Assistant config -> definitions ----

/** Tool names Deep Agents provides itself; camelRun's builtins cover them. */
const DEEP_AGENT_TOOLS = new Set(["write_todos", "ls", "read_file", "write_file", "edit_file", "glob", "grep", "delete", "execute", "task"]);

/**
 * `interrupt_on` on a Deep Agents builtin -> the camelRun tools that do its work, for `approvalRequired`. A write or
 * an edit also gates the other `files` tools that write (as the Claude Managed Agents facade does). `write_todos` has
 * no camelRun tool: todos are TODOS.md, written with `write` and `edit`.
 */
const DEEP_AGENT_APPROVALS: Record<string, string[]> = {
  ls: ["list_files"],
  glob: ["list_files"],
  grep: ["grep_files"],
  read_file: ["read"],
  write_file: ["write", ...FILES_WRITE_EXTRAS],
  edit_file: ["edit", ...FILES_WRITE_EXTRAS],
  delete: ["delete_file"],
  execute: ["bash"],
  task: ["delegate", "spawn_agent"],
};
/** What `approvalRequired` accepts (worker/src/index.ts normalizeApprovalRequired). */
const APPROVAL_NAME = /^[A-Za-z0-9_.:-]{1,127}\*?$/;

export function slugPart(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "x";
}

/** `anthropic:claude-sonnet-5-5` (init_chat_model) -> `anthropic/claude-sonnet-5-5`. */
export function translateModel(raw: unknown, modelMap: Record<string, string>): string | undefined {
  const name = str(raw) ?? (isObj(raw) ? str(raw.model) ?? str(raw.model_name) ?? str(raw.name) : undefined);
  if (!name) return undefined;
  if (modelMap[name]) return modelMap[name];
  const colon = name.indexOf(":");
  return colon > 0 && !name.includes("/") ? `${name.slice(0, colon)}/${name.slice(colon + 1)}` : name;
}

function translateMcpServers(raw: unknown, id: string, notes: ReportNote[]): McpServerSpec[] {
  const entries: Array<[string, unknown]> = Array.isArray(raw)
    ? raw.map((v, i) => [isObj(v) ? String(v.name ?? `mcp${i}`) : `mcp${i}`, v])
    : isObj(raw) ? Object.entries(raw) : [];
  const out: McpServerSpec[] = [];
  for (const [name, value] of entries) {
    const url = isObj(value) ? str(value.url) : undefined;
    if (!url || !/^https:\/\//i.test(url)) {
      notes.push({ kind: "tool", id: `${id}:mcp:${name}`, reason: "MCP server without an https URL (stdio servers cannot run on camelRun); add it as a remote MCP server" });
      continue;
    }
    const headers = isObj(value) && isObj(value.headers)
      ? Object.fromEntries(Object.entries(value.headers).filter(([, v]) => typeof v === "string")) as Record<string, string>
      : undefined;
    out.push({ name: slugPart(name), url, ...(headers && Object.keys(headers).length ? { headers } : {}) });
  }
  return out;
}

export interface DefinitionPlan {
  slug: string;
  config: AgentUpsertInput;
  /** Subagent definitions, keyed by slug. */
  subagents: Array<{ slug: string; name: string; config: AgentUpsertInput }>;
  /** Repo paths holding SKILL.md folders. */
  skillSources: string[];
  notes: ReportNote[];
  /** The assistant names no model and no defaultModel was given: it is not imported (langgraph_model_missing). */
  modelMissing?: boolean;
}

const ALLOWED_EXTRA_BUILTINS = new Set<BuiltinSuite>(["bash", "web_search", "web_fetch", "browser", "codemode", "images", "human"]);

export function translateAssistant(
  assistant: Obj,
  options: { prefix: string; modelMap: Record<string, string>; defaultModel?: string; extraBuiltins: BuiltinSuite[] },
): DefinitionPlan {
  const id = String(assistant.assistant_id ?? "");
  const notes: ReportNote[] = [];
  const configurable = isObj(assistant.config) && isObj(assistant.config.configurable) ? assistant.config.configurable : {};
  const src: Obj = { ...configurable, ...(isObj(assistant.context) ? assistant.context : {}) };
  const slug = `${options.prefix}${slugPart(id)}`;

  // An assistant without a model gets only an explicit defaultModel, never the runtime's default.
  const model = translateModel(src.model, options.modelMap) ?? options.defaultModel;
  const prompt = str(src.system_prompt) ?? str(src.systemPrompt) ?? str(src.instructions) ?? str(src.prompt) ?? "";
  const sections: string[] = [];
  if (prompt) sections.push(prompt);
  sections.push(
    "You were migrated from a LangGraph Deep Agent. Your files live in the workspace repository. " +
      "Track multi-step plans in TODOS.md (a markdown checklist) instead of a write_todos tool.",
  );

  // Memory files (AGENTS.md) are copied with the thread's files; point the model at them.
  const memory = (Array.isArray(src.memory) ? src.memory : str(src.memory) ? [src.memory] : [])
    .map((m) => (typeof m === "string" ? repoPath(m) : null))
    .filter((m): m is string => Boolean(m));
  if (memory.length) {
    sections.push(`Read your memory file(s) ${memory.map((m) => `\`${m}\``).join(", ")} before you start, and update them with what you learn.`);
  }

  // Skills: a path is a Deep Agents skills source in the backend; anything else is a camelRun skill selector.
  const skillSources: string[] = [];
  const skillSelectors: string[] = [];
  for (const s of Array.isArray(src.skills) ? src.skills : []) {
    if (typeof s !== "string" || !s.trim()) continue;
    if (s.startsWith("/") || s.startsWith("./")) {
      const p = repoPath(s);
      if (p) skillSources.push(p);
    } else {
      skillSelectors.push(s.trim());
    }
  }
  if (skillSources.length) {
    notes.push({ kind: "skill", id, reason: `skills under ${skillSources.join(", ")} are copied to .agents/skills/ in each imported thread's repo as plain files; camelRun does not load repo-local skills, so upload each with PUT /v2/skills/:slug to use it as a skill` });
  }

  // Custom tools are Python code: they must come back as webhook, MCP or SDK tools.
  const tools = Array.isArray(src.tools) ? src.tools : [];
  for (const t of tools) {
    const name = typeof t === "string" ? t : isObj(t) ? str(t.name) : undefined;
    if (name && !DEEP_AGENT_TOOLS.has(name)) {
      notes.push({ kind: "tool", id: `${id}:${name}`, reason: "custom tool code is not imported; rewrite it as a webhook tool, MCP tool or SDK tool and add it to the agent" });
    }
  }

  // interrupt_on -> approvalRequired: the run stops `input_required` before the tool runs, as Deep Agents' HITL does.
  const interruptOn = isObj(src.interrupt_on) ? src.interrupt_on : isObj(src.interruptOn) ? src.interruptOn : {};
  const approvalRequired = new Set<string>();
  for (const [tool, setting] of Object.entries(interruptOn)) {
    if (setting === false || setting === null || setting === undefined) continue;
    if (tool === "write_todos") {
      notes.push({ kind: "approval", id: `${id}:${tool}`, reason: "interrupt_on 'write_todos' is not mapped: todos are TODOS.md, written with the write and edit tools; add those to approvalRequired to gate every file write" });
      continue;
    }
    const names = DEEP_AGENT_APPROVALS[tool] ?? [tool];
    if (!names.every((n) => APPROVAL_NAME.test(n))) {
      notes.push({ kind: "approval", id: `${id}:${tool}`, reason: `interrupt_on '${tool}' is not mapped: approvalRequired takes tool names of [A-Za-z0-9_.:-]` });
      continue;
    }
    for (const n of names) approvalRequired.add(n);
    const decisions = isObj(setting) && Array.isArray(setting.allowed_decisions) ? setting.allowed_decisions : null;
    if (!decisions || decisions.some((d) => d === "edit" || d === "respond")) {
      notes.push({ kind: "approval", id: `${id}:${tool}`, reason: `interrupt_on '${tool}' is approvalRequired [${names.join(", ")}]: decisions are approve or decline (edit and respond are not supported)` });
    }
  }

  const mcpServers = translateMcpServers(src.mcp_servers ?? src.mcpServers, id, notes);

  const subagents: DefinitionPlan["subagents"] = [];
  for (const sub of Array.isArray(src.subagents) ? src.subagents : []) {
    if (!isObj(sub) || !str(sub.name)) continue;
    const name = String(sub.name);
    const subSlug = `${slug}--${slugPart(name)}`;
    const subModel = translateModel(sub.model, options.modelMap) ?? model;
    subagents.push({
      slug: subSlug,
      name,
      config: {
        ...(subModel ? { model: subModel } : {}),
        instructions: (str(sub.system_prompt) ?? str(sub.prompt) ?? "").slice(0, LIMITS.instructionsChars),
        builtins: ["files"],
      },
    });
    for (const t of Array.isArray(sub.tools) ? sub.tools : []) {
      const toolName = typeof t === "string" ? t : isObj(t) ? str(t.name) : undefined;
      if (toolName && !DEEP_AGENT_TOOLS.has(toolName)) {
        notes.push({ kind: "tool", id: `${id}:${name}:${toolName}`, reason: "subagent custom tool is not imported; rewrite it and add it to the subagent definition" });
      }
    }
  }
  sections.push(
    "To hand off a self-contained task, call `delegate` with a prompt" +
      (subagents.length
        ? `. Named subagents (pass as \`definition\`):\n${subagents
            .map((s) => {
              const sub = (Array.isArray(src.subagents) ? src.subagents : []).find((x) => isObj(x) && x.name === s.name) as Obj | undefined;
              return `- \`${s.slug}\`: ${str(sub?.description) ?? s.name}`;
            })
            .join("\n")}`
        : "."),
  );

  const builtins = new Set<BuiltinSuite>(["files", "delegate"]);
  if (skillSelectors.length || skillSources.length) builtins.add("skills");
  for (const b of options.extraBuiltins) if (ALLOWED_EXTRA_BUILTINS.has(b)) builtins.add(b);

  const config: AgentUpsertInput = {
    ...(model ? { model } : {}),
    instructions: sections.join("\n\n").slice(0, LIMITS.instructionsChars),
    builtins: [...builtins],
    ...(mcpServers.length ? { mcpServers } : {}),
    ...(skillSelectors.length ? { skills: skillSelectors } : {}),
    ...(approvalRequired.size ? { approvalRequired: importedApprovals(approvalRequired).slice(0, 256) } : {}),
  };
  const subInterrupts = (Array.isArray(src.subagents) ? src.subagents : []).some((x) => isObj(x) && isObj(x.interrupt_on ?? x.interruptOn));
  if (subagents.length && (approvalRequired.size || subInterrupts)) {
    notes.push({ kind: "approval", id, reason: "approvals are set on the main definition only: delegated subagent runs do not stop for approval" });
  }
  return { slug, config, subagents, skillSources, notes, ...(model ? {} : { modelMissing: true }) };
}

/** True when a graph's state schema can be imported (it has `messages`). Unknown schemas are tried. */
export function stateSchemaVerdict(schemas: unknown): { importable: boolean; extraKeys: string[] } {
  const state = isObj(schemas) && isObj(schemas.state_schema) ? schemas.state_schema : null;
  const props = state && isObj(state.properties) ? Object.keys(state.properties) : null;
  if (!props) return { importable: true, extraKeys: [] };
  const known = new Set(["messages", "todos", "files", "structured_response", "jump_to", "remaining_steps"]);
  return { importable: props.includes("messages"), extraKeys: props.filter((k) => !known.has(k)) };
}

// ---- Store ----

export function storeFilePath(namespace: string[]): string {
  const labels = namespace.map((l) => encodeURIComponent(l).replace(/%20/g, "+") || "_");
  return `store/${labels.join("/")}.json`;
}

// ---- Crons ----

/** The prompt of a cron's run: the text of the human messages in `payload.input`. */
export function cronPrompt(payload: unknown): string | null {
  const input = isObj(payload) ? payload.input : undefined;
  if (typeof input === "string") return input.trim() || null;
  const messages = isObj(input) && Array.isArray(input.messages) ? input.messages : [];
  const texts = messages
    .filter((m): m is Obj => isObj(m) && messageKind(m) === "user")
    .map((m) => blocksToText(m.content, () => {}))
    .filter(Boolean);
  return texts.join("\n\n").trim() || null;
}
