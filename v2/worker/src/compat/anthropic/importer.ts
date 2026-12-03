/**
 * Copies a customer's Claude Managed Agents objects into camelRun with the customer's own Anthropic API key: agents
 * (every version), environments, and sessions with their event history, so existing ids keep working and sessions
 * continue with context. With `copy_files` it also copies the files each session wrote to `/mnt/session/outputs/`
 * (the only container files Anthropic's API exposes) into the session's camelRun workspace.
 *
 * The report (`import-report.ts`) says, item by item, what is ready and what still needs moving, for a dry run and a
 * real run alike: nothing the importer leaves behind goes unreported.
 *
 * Key hygiene (tests/anthropic-compat-security.test.ts checks each):
 * - The key is a local of this request. It is never written to SQLite, the facade documents, the report, a log line,
 *   analytics or an error message: every string that leaves this module passes `scrub`.
 * - It is sent only to `https://api.anthropic.com` (no base URL from the request; a test origin on 127.0.0.1 is
 *   honoured only outside production, as `assertSafeWebhookUrl` allows loopback), with redirects refused, so it can
 *   never be forwarded to another host.
 *
 * Memory stores are copied with their current memories (`memory.ts` `importStore`); their calls send only the
 * `agent-memory-2026-07-22` beta, since Anthropic answers 400 to both betas on a memory store call.
 *
 * Nothing is written to Anthropic. Secrets cannot be exported: vault credentials are listed as needing re-entry.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "../../effect/egress.ts";
import type { StoredMessage } from "../../types.ts";
import { boundResponseBody } from "../../lib/egress.ts";
import { fetchWithoutRedirects } from "../../lib/no-redirect.ts";
import { CompatError, compatFailureCause, compatIO, compatSync, invalid, runCompat, toCompatFailure, type CompatFailure } from "./errors.ts";
import { DOCS, fileNextStep, ReportBuilder, type ImportReport, type ReportItem, type ToolDifference } from "./import-report.ts";
import { normalizeMcpServers, normalizeSkills, normalizeTools, sessionAgentSnapshot, normalizeWebToolOptions, TOOLSET_TYPE, WEB_TOOL_OPTIONS, type Json } from "./mapping.ts";
import { importMultiagent } from "./multiagent.ts";
import { outcomePrompt } from "./outcomes.ts";
import { assertWithinSystemMessageLimit, systemMessageText } from "./system-message.ts";
import { normalizeSandboxEnvironment } from "../../lib/sandbox-env.ts";

export type { ImportReport } from "./import-report.ts";

const BETA = "managed-agents-2026-04-01";
const MEMORY_BETA = "agent-memory-2026-07-22";
/** The most memory content one import copies, over all stores. */
export const MAX_COPY_MEMORY_BYTES = 32 * 1024 * 1024;
const MEMORY_MAX_BYTES = 102_400;
export const ANTHROPIC_API_ORIGIN = "https://api.anthropic.com";
const MAX_PAGES = 200;
const PAGE_BYTES = 16 * 1024 * 1024;
const PAGE_MS = 30_000;
const KEY_RE = /^sk-ant-[A-Za-z0-9_-]{8,250}$/;
const isKey = Schema.is(Schema.String.check(Schema.isPattern(KEY_RE)));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeBody = (bytes: Uint8Array | null): Json | null =>
  bytes ? Option.getOrNull(decodeJson(new TextDecoder().decode(bytes))) as Json | null : null;
/** copy_files limits: one file, every file of one import request, and files per session. */
export const MAX_COPY_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_COPY_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_COPY_FILES_PER_SESSION = 100;
const OUTPUTS_DIR = "/mnt/session/outputs/";

/** A session output downloaded from Anthropic, to write at `path` (relative to the workspace root, `/workspace`). */
export interface ImportFile {
  fileId: string;
  path: string;
  base64: string;
}

export interface ImportSink {
  putAgentVersions(agent: Json, versions: Json[]): Promise<void>;
  createEnvironment(environment: Json): Promise<void>;
  /** Creates the session; `files` go into its workspace. Returns one entry per file, with the error that kept it out. */
  /** `systemMessages`: the session's `system.message` events (`importedSystemMessages`), oldest first. */
  createSession(session: Json, messages: StoredMessage[], files: ImportFile[], systemMessages: ImportedSystemMessage[]): Promise<Array<{ path: string; error?: string }>>;
  /** Creates the memory store (its id kept) with `memories` at their paths. */
  putMemoryStore(store: Json, memories: Array<{ path: string; content: string; created_at?: unknown }>): Promise<void>;
  exists(kind: "agent" | "environment" | "session" | "memory_store", id: string): Promise<boolean>;
}

export interface ImportOptions {
  origin?: string;
  fetchImpl?: Fetch;
  assertMcpUrl?: (url: string) => void;
  /**
   * The camelRun model ref a Managed Agents model id runs on for this tenant. Throws (with the reason) when it
   * cannot run: the report then lists the model as needing action instead of substituting another.
   */
  mapModel: (modelId: string) => Promise<string>;
  /** Whether camelRun enforces an environment's `networking: limited` for its sessions. */
  networkingEnforced: boolean;
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The Anthropic origin the importer calls. Production always gets `https://api.anthropic.com`. The operator setting
 * `COMPAT_ANTHROPIC_API_ORIGIN` (never the request) may point a local test at `http://127.0.0.1:<port>`, and only where
 * `assertSafeWebhookUrl` allows loopback: neither `CAMELFS_BACKEND=cloudflare` nor `STRIPE_MODE=live`.
 */
export function anthropicApiOrigin(env: { COMPAT_ANTHROPIC_API_ORIGIN?: string; CAMELFS_BACKEND?: string; STRIPE_MODE?: string }): string {
  const configured = env.COMPAT_ANTHROPIC_API_ORIGIN?.trim().replace(/\/+$/, "");
  const testOnly = env.CAMELFS_BACKEND !== "cloudflare" && env.STRIPE_MODE !== "live";
  if (configured && testOnly && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(configured)) return configured;
  return ANTHROPIC_API_ORIGIN;
}

/** Masks the customer's key (and anything shaped like an Anthropic key) in a string that may leave this module. */
export function scrubber(apiKey: string): (text: string) => string {
  return (text) => text.split(apiKey).join("sk-ant-***").replace(/sk-ant-[A-Za-z0-9_-]{4,}/g, "sk-ant-***");
}

/** The most one collection (an account's sessions, or one session's events) may total, so an import fits in memory. */
const MAX_COLLECTION_BYTES = 32 * 1024 * 1024;

type CollectionPage = { body: Json; bytes: number };
type Get = (path: string) => Effect.Effect<CollectionPage, CompatError>;
/** One object by id: `null` when Anthropic answers 404. */
type GetOne = (path: string) => Effect.Effect<Json | null, CompatError>;

/** Lists every page of a Managed Agents collection (`{ data, next_page }`, cursor in `page`). */
const listAll = Effect.fn("AnthropicImport.listAll")(function*(get: Get, path: string): Effect.fn.Return<Json[], CompatError> {
  const out: Json[] = [];
  let page: string | null = null;
  let total = 0;
  for (let i = 0; i < MAX_PAGES; i++) {
    const sep = path.includes("?") ? "&" : "?";
    const { body, bytes }: CollectionPage = yield* get(page ? `${path}${sep}page=${encodeURIComponent(page)}` : path);
    total += bytes;
    if (total > MAX_COLLECTION_BYTES) {
      return yield* new CompatError(413, "request_too_large", `Anthropic ${path.split("?")[0]} is larger than ${MAX_COLLECTION_BYTES} bytes; import it in parts with session_ids`);
    }
    for (const item of Array.isArray(body.data) ? (body.data as Json[]) : []) {
      if (item && typeof item === "object") out.push(item);
    }
    page = typeof body.next_page === "string" && body.next_page ? body.next_page : null;
    if (!page) break;
  }
  return out;
});

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

type Drop = { kind: ToolDifference["kind"]; detail: string };

/** An imported agent with what camelRun cannot run dropped and named in `drops`. */
function sanitizeAgent(agent: Json, assertUrl?: (url: string) => void): { agent: Json; drops: Drop[] } {
  const id = String(agent.id);
  const drops: Drop[] = [];
  const servers: Json[] = [];
  for (const s of Array.isArray(agent.mcp_servers) ? (agent.mcp_servers as unknown[]) : []) {
    try {
      servers.push(...normalizeMcpServers([s], assertUrl));
    } catch (err) {
      drops.push({ kind: "mcp_server", detail: `MCP server dropped (${(err as Error).message})` });
    }
  }
  const names = new Set(servers.map((s) => s.name as string));
  const rawTools = (Array.isArray(agent.tools) ? (agent.tools as Json[]) : []).filter(
    (t) => t?.type !== "mcp_toolset" || names.has(String(t.mcp_server_name)),
  );
  let tools: Json[] = [];
  try {
    tools = normalizeTools(failSafeTools(rawTools, drops), names);
  } catch (err) {
    drops.push({ kind: "toolset", detail: `tools not imported (${(err as Error).message})` });
  }
  const skills: Json[] = [];
  for (const s of Array.isArray(agent.skills) ? (agent.skills as Json[]) : []) {
    if (s?.type === "anthropic") {
      drops.push({ kind: "skill", detail: `Anthropic prebuilt skill '${String(s.skill_id)}' dropped; upload a camelRun skill instead` });
      continue;
    }
    try {
      skills.push(...normalizeSkills([s]));
    } catch (err) {
      drops.push({ kind: "skill", detail: `skill dropped (${(err as Error).message})` });
    }
  }
  let multiagent: Json | null = null;
  if (agent.multiagent) {
    try {
      const imported = importMultiagent(agent.multiagent);
      multiagent = imported.block;
      for (const d of imported.dropped) drops.push({ kind: "multiagent", detail: d });
    } catch (err) {
      drops.push({ kind: "multiagent", detail: `multiagent configuration dropped (${(err as Error).message})` });
    }
  }
  return {
    drops,
    agent: {
      id: agent.id,
      archived_at: agent.archived_at ?? null,
      created_at: agent.created_at ?? new Date().toISOString(),
      description: typeof agent.description === "string" ? agent.description : null,
      execution_identity: { type: "service_account" },
      mcp_servers: servers,
      metadata: isStringRecord(agent.metadata) ? agent.metadata : {},
      model: agent.model && typeof agent.model === "object" ? agent.model : { id: String(agent.model ?? "") },
      multiagent,
      name: typeof agent.name === "string" ? agent.name : id,
      skills,
      system: typeof agent.system === "string" ? agent.system : null,
      tools,
      type: "agent",
      updated_at: agent.updated_at ?? new Date().toISOString(),
      version: typeof agent.version === "number" ? agent.version : 1,
    },
  };
}

/**
 * Settings camelRun refuses on a new agent, made safe on an imported one instead of dropping its whole toolset: a web
 * tool whose options do not validate (domain lists, user_location, max_content_tokens) is imported disabled without
 * them, and `permission_policy: auto` becomes `always_ask`. Each change is reported.
 */
function failSafeTools(raw: Json[], drops: Drop[]): Json[] {
  const safePolicy = (cfg: Json | undefined, where: string): Json | undefined => {
    if (!cfg || (cfg.permission_policy as Json | undefined)?.type !== "auto") return cfg;
    drops.push({ kind: "permission", detail: `${where}: permission_policy auto imported as always_ask (camelRun has no server-side evaluator)` });
    return { ...cfg, permission_policy: { type: "always_ask" } };
  };
  return raw.map((t) => {
    if (!t || typeof t !== "object") return t;
    if (t.type === TOOLSET_TYPE) {
      const configs = (Array.isArray(t.configs) ? (t.configs as Json[]) : []).map((c) => {
        if (!c || typeof c !== "object") return c;
        const name = String(c.name);
        let out: Json = safePolicy(c, name)!;
        const options = WEB_TOOL_OPTIONS[name as keyof typeof WEB_TOOL_OPTIONS] ?? [];
        if (options.length > 0) {
          try {
            normalizeWebToolOptions(name, out, name);
          } catch (err) {
            // A list or location that does not validate is not applied loosely: the tool comes in disabled without it.
            const set = options.filter((k) => out[k] !== undefined && out[k] !== null);
            out = Object.fromEntries(Object.entries(out).filter(([k]) => !set.includes(k)));
            if (out.enabled !== false) {
              drops.push({ kind: "toolset", detail: `${name} imported disabled: its ${set.join(", ")} did not validate (${err instanceof Error ? err.message : String(err)})` });
            }
            out.enabled = false;
          }
        }
        return out;
      });
      return { ...t, default_config: safePolicy(t.default_config as Json | undefined, "agent toolset default"), configs };
    }
    if (t.type === "mcp_toolset") {
      const server = String(t.mcp_server_name);
      const configs = (Array.isArray(t.configs) ? (t.configs as Json[]) : []).map((c) => safePolicy(c, `MCP server ${server} tool ${String(c?.name)}`));
      return { ...t, default_config: safePolicy(t.default_config as Json | undefined, `MCP server ${server} default`), configs };
    }
    return t;
  });
}

/**
 * How an imported (sanitized) agent's tools behave in camelRun compared with Managed Agents: what is honoured as
 * configured, what changes, what is not applied, and what was dropped.
 */
export function toolDifferences(subject: string, agent: Json, drops: Drop[]): ToolDifference[] {
  const out: ToolDifference[] = drops.map((d) => ({ subject, kind: d.kind, status: "dropped", detail: d.detail, docs: DOCS.tools }));
  const policyOf = (c: Json) => ((c.permission_policy as Json | undefined)?.type as string | undefined) ?? "always_allow";
  for (const t of (agent.tools as Json[]) ?? []) {
    if (t.type === TOOLSET_TYPE) {
      const configs = (t.configs as Json[]) ?? [];
      const enabled = configs.filter((c) => c.enabled).map((c) => c.name as string);
      out.push({
        subject,
        kind: "toolset",
        status: "honoured",
        detail:
          enabled.length > 0
            ? `agent toolset: ${enabled.join(", ")} enabled${enabled.some((n) => n === "glob" || n === "grep") ? " (glob runs as list_files, grep as grep_files)" : ""}`
            : "agent toolset: every tool disabled",
      });
      const asked = configs.filter((c) => c.enabled && policyOf(c) === "always_ask").map((c) => c.name as string);
      if (asked.length > 0) {
        const writes = asked.includes("write") || asked.includes("edit");
        out.push({
          subject,
          kind: "permission",
          status: "honoured",
          detail: `always_ask honoured for ${asked.join(", ")}${writes ? "; camelRun also asks before delete_file, repo_checkpoint and repo_restore" : ""}`,
        });
      }
    } else if (t.type === "mcp_toolset") {
      const server = String(t.mcp_server_name);
      const def = (t.default_config as Json | undefined) ?? {};
      const configs = (t.configs as Json[]) ?? [];
      // MCP toolsets default to always_ask; a configs entry overrides it for that one tool, and every other tool
      // (including ones the server adds later) keeps the default. camelRun applies the same rule.
      const defPolicy = ((def.permission_policy as Json | undefined)?.type as string | undefined) ?? "always_ask";
      const mcpPolicyOf = (c: Json) => ((c.permission_policy as Json | undefined)?.type as string | undefined) ?? defPolicy;
      const exceptions = configs.filter((c) => mcpPolicyOf(c) !== defPolicy).map((c) => c.name as string);
      const detail =
        defPolicy === "always_ask"
          ? exceptions.length === 0
            ? `MCP server ${server}: always_ask on every tool`
            : `MCP server ${server}: always_ask on every tool except ${exceptions.join(", ")} (always_allow), including tools the server adds later`
          : exceptions.length === 0
            ? `MCP server ${server}: always_allow on every tool`
            : `MCP server ${server}: always_ask for ${exceptions.join(", ")}; its other tools run without asking, as at Anthropic`;
      out.push({ subject, kind: "permission", status: "honoured", detail });
    } else if (t.type === "custom") {
      out.push({ subject, kind: "custom_tool", status: "honoured", detail: `custom tool ${String(t.name)} runs in your code, as at Anthropic` });
    }
  }
  for (const s of (agent.mcp_servers as Json[]) ?? []) {
    out.push({
      subject,
      kind: "mcp_server",
      status: "changed",
      detail: `MCP server ${String(s.name)}: URL copied; any credential it used at Anthropic (from a vault) is not`,
      next_step: `If it needs a token: PUT /v2/agents/cma_<session id> with mcpServers [{ "name": "${String(s.name)}", "url": "…", "headers": { … } }]`,
      docs: DOCS.secrets,
    });
  }
  for (const s of (agent.skills as Json[]) ?? []) {
    out.push({
      subject,
      kind: "skill",
      status: "needs_action",
      detail: `custom skill ${String(s.skill_id)} is referenced by id; its content is not copied from Anthropic, so sessions of this agent are refused until the reference is replaced`,
      next_step: "Upload the skill's files with POST /anthropic/v1/skills (client.skills.create), then update the agent's skills to the new skill id",
      docs: DOCS.skills,
    });
  }
  return out;
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v) && Object.values(v as Json).every((x) => typeof x === "string");
}

const TOOLSET_TO_CAMEL: Record<string, string> = { glob: "list_files", grep: "grep_files" };

function text(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => {
      const block = b as Json;
      if (block?.type === "text" && typeof block.text === "string") return block.text;
      if (block?.type) return `[${String(block.type)} block not imported]`;
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Managed Agents events to camelRun stored messages. Tool uses join the assistant turn they follow; tool uses still
 * waiting for a result or confirmation at export time are dropped, so the imported transcript always ends on a
 * well-formed turn.
 */
export function eventsToMessages(events: Json[]): StoredMessage[] {
  type Draft = { role: StoredMessage["role"]; content: StoredMessage["content"]; createdAt: number };
  const drafts: Draft[] = [];
  let assistant: Draft | null = null;
  const callNames = new Map<string, string>();
  const answered = new Set<string>();
  for (const ev of events) {
    if (ev.type === "user.custom_tool_result" && typeof ev.custom_tool_use_id === "string") answered.add(ev.custom_tool_use_id);
    if (ev.type === "agent.tool_result" && typeof ev.tool_use_id === "string") answered.add(ev.tool_use_id);
    if (ev.type === "agent.mcp_tool_result" && typeof ev.mcp_tool_use_id === "string") answered.add(ev.mcp_tool_use_id);
  }
  const at = (ev: Json) => Date.parse((ev.processed_at as string) ?? "") || Date.now();
  for (const ev of events) {
    switch (ev.type) {
      case "user.message":
        assistant = null;
        drafts.push({ role: "user", content: { text: text(ev.content) }, createdAt: at(ev) });
        break;
      case "user.define_outcome": {
        // The outcome's task, as the agent got it; the grader's evaluations are not imported (import-report NOT_MOVED).
        assistant = null;
        const rubric = ev.rubric as Json | undefined;
        const rubricText = rubric?.type === "text" && typeof rubric.content === "string" ? rubric.content : `[rubric file ${String(rubric?.file_id)} not imported]`;
        drafts.push({ role: "user", content: { text: outcomePrompt(String(ev.description ?? ""), rubricText) }, createdAt: at(ev) });
        break;
      }
      case "agent.message": {
        const t = text(ev.content);
        if (!t) break;
        if (assistant && !assistant.content.toolCalls?.length) {
          assistant.content.text = `${assistant.content.text ?? ""}${t}`;
        } else {
          assistant = { role: "assistant", content: { text: t }, createdAt: at(ev) };
          drafts.push(assistant);
        }
        break;
      }
      case "agent.tool_use":
      case "agent.mcp_tool_use":
      case "agent.custom_tool_use": {
        const id = ev.id as string;
        if (!answered.has(id)) break;
        const base = ev.type === "agent.mcp_tool_use" ? `${String(ev.mcp_server_name)}__${String(ev.name)}` : String(ev.name);
        const name = ev.type === "agent.tool_use" ? (TOOLSET_TO_CAMEL[base] ?? base) : base;
        callNames.set(id, name);
        const args = ev.input && typeof ev.input === "object" ? (ev.input as Json) : {};
        if (!assistant) {
          assistant = { role: "assistant", content: {}, createdAt: at(ev) };
          drafts.push(assistant);
        }
        (assistant.content.toolCalls ??= []).push({ id, name, args, argumentsJson: JSON.stringify(args) });
        break;
      }
      case "agent.tool_result":
      case "agent.mcp_tool_result":
      case "user.custom_tool_result": {
        const callId = (ev.tool_use_id ?? ev.mcp_tool_use_id ?? ev.custom_tool_use_id) as string;
        const name = callNames.get(callId);
        if (!name) break;
        drafts.push({
          role: "tool",
          content: { toolCallId: callId, toolName: name, text: text(ev.content), ...(ev.is_error ? { isError: true } : {}) },
          createdAt: at(ev),
        });
        // A following agent.message is a new assistant turn.
        assistant = null;
        break;
      }
      default:
        // Status, span, usage, thinking and outcome events carry no transcript content.
        break;
    }
  }
  return drafts.map((d, i) => ({
    seq: i + 1,
    runId: null,
    role: d.role,
    content: d.content,
    tokensEst: Math.ceil(JSON.stringify(d.content).length / 4),
    createdAt: d.createdAt,
  }));
}

/** Reads the request's options. Throws before any request leaves when something is off. */
export function parseImportRequest(body: Json): {
  apiKey: string;
  dryRun: boolean;
  includeArchived: boolean;
  onlySessions: Set<string> | null;
  copyFiles: boolean;
} {
  if (body.base_url !== undefined) {
    throw invalid(`base_url is not accepted: the importer only calls ${ANTHROPIC_API_ORIGIN}`);
  }
  const apiKey = body.anthropic_api_key;
  if (!isKey(apiKey)) {
    // The message never repeats what was sent.
    throw invalid("anthropic_api_key must be an Anthropic API key (sk-ant-…)");
  }
  for (const k of Object.keys(body)) {
    if (!["anthropic_api_key", "dry_run", "include_archived", "session_ids", "copy_files"].includes(k)) {
      throw invalid(`Unknown import option '${k.slice(0, 64)}'`);
    }
  }
  if (body.copy_files !== undefined && typeof body.copy_files !== "boolean") throw invalid("copy_files must be true or false");
  let onlySessions: Set<string> | null = null;
  if (body.session_ids !== undefined) {
    if (!Array.isArray(body.session_ids) || body.session_ids.length > 1000 || !body.session_ids.every((s) => typeof s === "string" && SAFE_ID.test(s))) {
      throw invalid("session_ids must be an array of at most 1000 session ids");
    }
    onlySessions = new Set(body.session_ids as string[]);
  }
  return {
    apiKey,
    dryRun: body.dry_run === true,
    includeArchived: body.include_archived === true,
    onlySessions,
    copyFiles: body.copy_files === true,
  };
}

/** Paths the transcript shows the agent writing with the toolset's write or edit tool. */
export function writtenPaths(events: Json[]): string[] {
  const out = new Set<string>();
  for (const ev of events) {
    if (ev.type !== "agent.tool_use" || (ev.name !== "write" && ev.name !== "edit")) continue;
    const input = (ev.input ?? {}) as Json;
    const p = input.file_path ?? input.path;
    if (typeof p === "string" && p.length > 0 && p.length <= 1024) out.add(p);
  }
  return [...out];
}

/** What copying the transcript leaves out: tool uses still waiting at export time, and blocks that are not text. */
export interface ImportedSystemMessage {
  id: string;
  processed_at: string;
  content: Array<{ type: "text"; text: string }>;
}

/**
 * A session's `system.message` events, for its session document and the end of its agent's instructions
 * (`system-message.ts`). More than camelRun keeps for a session fails that session's import, naming why.
 */
export function importedSystemMessages(events: Json[]): ImportedSystemMessage[] {
  const out: ImportedSystemMessage[] = [];
  for (const ev of events) {
    if (ev.type !== "system.message" || !Array.isArray(ev.content)) continue;
    const content = (ev.content as Json[])
      .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text)
      .map((b) => ({ type: "text" as const, text: b.text as string }));
    if (content.length === 0) continue;
    const id = typeof ev.id === "string" && /^sevt_[A-Za-z0-9_]{1,64}$/.test(ev.id) ? ev.id : `sevt_y${out.length}`;
    out.push({ id, processed_at: typeof ev.processed_at === "string" ? ev.processed_at : new Date().toISOString(), content });
  }
  assertWithinSystemMessageLimit([], out.map((m) => systemMessageText(m.content)));
  return out;
}

function transcriptChanges(events: Json[]): string[] {
  const answered = new Set<string>();
  for (const ev of events) {
    const id = ev.custom_tool_use_id ?? ev.tool_use_id ?? ev.mcp_tool_use_id;
    if (typeof id === "string") answered.add(id);
  }
  let pending = 0;
  let blocks = 0;
  for (const ev of events) {
    if ((ev.type === "agent.tool_use" || ev.type === "agent.mcp_tool_use" || ev.type === "agent.custom_tool_use") && !answered.has(ev.id as string)) pending++;
    if (Array.isArray(ev.content)) for (const b of ev.content as Json[]) if (b?.type && b.type !== "text") blocks++;
  }
  const out: string[] = [];
  if (pending > 0) out.push(`${pending} tool use(s) still waiting for a result at export time were left out, so the transcript ends on a complete turn`);
  if (blocks > 0) out.push(`${blocks} non-text content block(s) (images, documents) were replaced by a '[… block not imported]' note`);
  const system = events.filter((ev) => ev.type === "system.message").length;
  if (system > 0) out.push(`${system} system.message event(s) were added to the end of the session's system prompt (camelRun keeps system messages there)`);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** A file name safe as one path segment of the workspace. */
function safeFileName(name: string, fallback: string): string {
  const cleaned = name.replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 200);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

const modelOf = (agent: Json): string => {
  const m = agent.model;
  if (typeof m === "string") return m;
  return typeof (m as Json | undefined)?.id === "string" ? ((m as Json).id as string) : "";
};

// Retain the file read error for the import report after egress normalizes it.
function observeFileRead(response: Response, onError: (cause: unknown) => void): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (cause) {
        onError(cause);
        controller.error(cause);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, headers: response.headers });
}

function recoverImportStep(
  work: Effect.Effect<void, CompatFailure>,
  onError: (error: unknown) => void,
): Effect.Effect<void, CompatFailure> {
  return Effect.catchCause(work, (cause) => Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause)
    : Effect.sync(() => onError(compatFailureCause(Cause.squash(cause)))));
}

export const importFromAnthropicEffect = Effect.fn("AnthropicImport.run")(function*(body: Json, sink: ImportSink, opts: ImportOptions) {
  const { apiKey, dryRun, includeArchived, onlySessions, copyFiles } = yield* compatSync(() => parseImportRequest(body));
  const scrub = scrubber(apiKey);
  const origin = opts.origin ?? ANTHROPIC_API_ORIGIN;
  const fetchImpl: Fetch = opts.fetchImpl ?? (yield* FetchHttpClient.Fetch);
  const egress = yield* EgressHttpClient;
  const headers = { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-beta": BETA };
  const errText = (err: unknown) => scrub(err instanceof Error ? err.message : String(err)).slice(0, 300);

  const memoryHeaders = { ...headers, "anthropic-beta": MEMORY_BETA };
  const send = Effect.fn("AnthropicImport.send")(function*(path: string, h = headers, maxFileBytes?: number) {
    const observed: { status?: number; fetchError?: unknown; bodyError?: unknown } = {};
    const guardedFetch: typeof fetch = async (input, init) => {
      let response: Response;
      try {
        response = await fetchWithoutRedirects(fetchImpl, input instanceof URL ? input.toString() : input, init);
      } catch (err) {
        observed.fetchError = err;
        throw err;
      }
      observed.status = response.status;
      if (maxFileBytes === undefined) return response;
      if (!response.ok) return boundResponseBody(response, 64 * 1024);
      return observeFileRead(response, (err) => { observed.bodyError = err; });
    };
    const result = yield* egress.fetchWithPolicy(HttpClientRequest.get(`${origin}${path}`, { headers: h }), {
      attemptTimeoutMs: PAGE_MS,
      totalTimeoutMs: PAGE_MS,
      maxResponseBytes: maxFileBytes ?? PAGE_BYTES,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, guardedFetch), Effect.withTracerEnabled(false), Effect.result);
    if (observed.status === undefined) {
      const err = "fetchError" in observed ? observed.fetchError : Result.isFailure(result) ? result.failure : undefined;
      const cause = (err as { cause?: unknown })?.cause;
      const why = cause instanceof Error ? cause.message : err instanceof Error ? err.message : "request failed";
      return yield* new CompatError(502, "api_error", scrub(`Anthropic ${path.split("?")[0]}: ${why}`).slice(0, 300));
    }
    return {
      status: observed.status,
      bytes: Result.isSuccess(result) ? result.success.bytes : null,
      bodyError: Result.isFailure(result) && !("bodyError" in observed) ? result.failure : observed.bodyError,
    };
  });
  const request = Effect.fn("AnthropicImport.request")(function*(path: string, allowMissing: boolean, h = headers) {
    const res = yield* send(path, h);
    const parsed = decodeBody(res.bytes);
    if (res.status === 404 && allowMissing) return null;
    if (res.status < 200 || res.status >= 300) {
      const raw = ((parsed?.error as Json | undefined)?.message as string | undefined) ?? `HTTP ${res.status}`;
      const msg = scrub(`Anthropic ${path.split("?")[0]}: ${String(raw)}`).slice(0, 300);
      if (res.status === 401 || res.status === 403) return yield* invalid(msg);
      return yield* new CompatError(502, "api_error", msg);
    }
    if (!res.bytes || !parsed || typeof parsed !== "object") {
      return yield* new CompatError(502, "api_error", `Anthropic ${path.split("?")[0]}: response was not JSON or larger than ${PAGE_BYTES} bytes`);
    }
    return { body: parsed, bytes: res.bytes.byteLength };
  });
  const get: Get = (path) => request(path, false).pipe(Effect.map((result) => result!));
  const getOne: GetOne = (path) => request(path, true).pipe(Effect.map((result) => result?.body ?? null));
  const memGet: Get = (path) => request(path, false, memoryHeaders).pipe(Effect.map((result) => result!));
  const memGetOne: GetOne = (path) => request(path, true, memoryHeaders).pipe(Effect.map((result) => result?.body ?? null));
  /** One file's content, at most `max` bytes. */
  const download = Effect.fn("AnthropicImport.download")(function*(fileId: string, max: number) {
    const path = `/v1/files/${encodeURIComponent(fileId)}/content`;
    const res = yield* send(path, headers, max);
    if (res.status < 200 || res.status >= 300) {
      const parsed = decodeBody(res.bytes);
      const detail = (parsed?.error as Json | undefined)?.message ?? `HTTP ${res.status}`;
      return yield* new CompatError(502, "api_error", scrub(`Anthropic ${path}: ${String(detail)}`).slice(0, 300));
    }
    if (!res.bytes) return yield* toCompatFailure(res.bodyError);
    return res.bytes;
  });

  const rb = new ReportBuilder();
  const legacy: Pick<ImportReport, "agents" | "environments" | "sessions" | "needs_reentry" | "warnings"> = {
    agents: { imported: [], skipped: [] },
    environments: { imported: [], skipped: [] },
    sessions: { imported: [], skipped: [], failed: [] },
    needs_reentry: [],
    warnings: [],
  };
  const archived = includeArchived ? "&include_archived=true" : "";
  const safeId = (v: unknown): string | null => (typeof v === "string" && SAFE_ID.test(v) ? v : null);
  // Archived objects are imported only with include_archived, whatever Anthropic's listing returned, so a dry run and
  // a real run decide the same way. An agent or environment a selected session references is imported either way.
  const live = (o: Json) => includeArchived || !o.archived_at;

  /** What a model id runs as here; never another model in its place. */
  const noteModel = Effect.fn("AnthropicImport.noteModel")(function*(modelId: string, usedBy: string) {
    if (rb.hasModel(modelId)) return rb.model(modelId, null, usedBy);
    if (!modelId) {
      return rb.model(modelId, { camelrun_model: null, status: "needs_action", reason: "the agent has no model id", next_step: "Set the agent's model", docs: DOCS.models }, usedBy);
    }
    const mapped = yield* compatIO(() => opts.mapModel(modelId)).pipe(Effect.result);
    if (Result.isFailure(mapped)) {
      const err = compatFailureCause(mapped.failure);
      const replacement = (err as { code?: unknown; replacement?: unknown }).code === "model_retired"
        ? (err as { replacement?: unknown }).replacement
        : undefined;
      return rb.model(modelId, {
        camelrun_model: null,
        status: "needs_action",
        reason: `cannot run in camelRun as configured: ${errText(err)}`,
        next_step: typeof replacement === "string"
          ? `Change the agent's model to ${replacement} (camelRun does not switch it for you)`
          : "Add your Anthropic key with PUT /v2/providers/anthropic, or change the agent's model to a camelRun model id (for example openrouter/anthropic/…)",
        docs: DOCS.models,
      }, usedBy);
    }
    const ref = mapped.success;
    if (ref === modelId) {
      return rb.model(modelId, { camelrun_model: ref, status: "imported", reason: "a camelRun model id, used as named" }, usedBy);
    }
    if (ref === `anthropic/${modelId}`) {
      return rb.model(modelId, { camelrun_model: ref, status: "imported", reason: "the same model, sent straight to Anthropic" }, usedBy);
    }
    if (ref.startsWith("openrouter/")) {
      return rb.model(modelId, {
        camelrun_model: ref,
        status: "imported_with_changes",
        reason: `runs as ${ref}: this account has no Anthropic key, so the Claude model is served through OpenRouter and billed from camelRun credit`,
        next_step: "Add your Anthropic key with PUT /v2/providers/anthropic to send it straight to Anthropic",
        docs: DOCS.models,
      }, usedBy);
    }
    return rb.model(modelId, { camelrun_model: ref, status: "imported_with_changes", reason: `runs as ${ref}, not ${modelId}`, docs: DOCS.models }, usedBy);
  });

  // 1. Sessions first: with session_ids they decide which agents and environments come along.
  const sessions: Json[] = [];
  if (onlySessions) {
    for (const id of onlySessions) {
      const session = yield* getOne(`/v1/sessions/${encodeURIComponent(id)}`);
      if (!session || safeId(session.id) !== id) {
        legacy.sessions.failed.push({ id, error: "not found at Anthropic" });
        rb.item({ kind: "session", id, status: "needs_action", reason: "not found at Anthropic", next_step: "Check the session id (and that the Anthropic key belongs to its workspace)" });
      } else sessions.push(session);
    }
  } else {
    const seen = new Set<string>();
    for (const session of yield* listAll(get, `/v1/sessions?limit=100${archived}`)) {
      const id = safeId(session.id);
      if (!id || seen.has(id) || !live(session)) continue;
      seen.add(id);
      sessions.push(session);
    }
  }

  // 2. Agents: every agent, or with session_ids only those the sessions run (latest version, then all versions).
  const agents: Json[] = [];
  if (onlySessions) {
    const wanted = new Set<string>();
    for (const session of sessions) {
      const id = safeId((session.agent as Json | undefined)?.id);
      if (id) wanted.add(id);
    }
    for (const id of wanted) {
      const agent = yield* getOne(`/v1/agents/${encodeURIComponent(id)}`);
      if (agent && safeId(agent.id) === id) agents.push(agent);
      else {
        legacy.warnings.push(`agent ${id}: not found at Anthropic; its sessions keep their own copy of its config`);
        rb.item({ kind: "agent", id, status: "skipped", reason: "not found at Anthropic; its sessions keep their own copy of its config" });
      }
    }
  } else {
    const seen = new Set<string>();
    for (const agent of yield* listAll(get, `/v1/agents?limit=100${archived}`)) {
      const id = safeId(agent.id);
      if (!id) {
        legacy.warnings.push("an agent with an invalid id was skipped");
        rb.item({ kind: "agent", id: String(agent.id ?? "").slice(0, 128), status: "skipped", reason: "its id is not a valid Managed Agents id" });
        continue;
      }
      if (seen.has(id) || !live(agent)) continue;
      seen.add(id);
      agents.push(agent);
    }
  }
  for (const agent of agents) {
    const id = agent.id as string;
    if (yield* compatIO(() => sink.exists("agent", id))) {
      legacy.agents.skipped.push(id);
      rb.item({ kind: "agent", id, status: "skipped", reason: "already in camelRun (imported earlier); left as it is" });
      continue;
    }
    const versions = (yield* listAll(get, `/v1/agents/${encodeURIComponent(id)}/versions?limit=100`))
      .map((v) => sanitizeAgent({ ...v, id }, opts.assertMcpUrl))
      .sort((a, b) => (a.agent.version as number) - (b.agent.version as number));
    const latest = sanitizeAgent(agent, opts.assertMcpUrl);
    const all = versions.length > 0 ? versions : [latest];
    if (!dryRun) yield* compatIO(() => sink.putAgentVersions(latest.agent, all.map((v) => v.agent)));
    legacy.agents.imported.push(id);
    rb.item({
      kind: "agent",
      id,
      status: "imported",
      reason: `${all.length} version(s), latest ${String(latest.agent.version)}; sessions created from it run in camelRun`,
      changes: latest.drops.map((d) => d.detail),
    });
    for (const v of all) {
      const subject = `${id}@${String(v.agent.version)}`;
      rb.toolsFor(subject, () => toolDifferences(subject, v.agent, v.drops));
      yield* noteModel(modelOf(v.agent), subject);
      rb.item({ kind: "agent_version", id: subject, agent_id: id, status: "imported", reason: `version ${String(v.agent.version)}`, changes: v.drops.map((d) => d.detail) });
    }
  }

  // 3. Environments: every environment, or with session_ids only those the sessions name.
  const environments: Json[] = [];
  /** Environment ids already asked for one by one: each is fetched (or found missing) once per import. */
  const lookedUp = new Set<string>();
  /** One environment by id, or null (with a warning and a report item) when Anthropic does not have it. */
  const fetchEnvironment = Effect.fn("AnthropicImport.fetchEnvironment")(function*(id: string) {
    lookedUp.add(id);
    const env = yield* getOne(`/v1/environments/${encodeURIComponent(id)}`);
    if (env && safeId(env.id) === id) return env;
    legacy.warnings.push(`environment ${id}: not found at Anthropic`);
    rb.item({
      kind: "environment",
      id,
      status: "skipped",
      reason: "not found at Anthropic; sessions that name it are imported without it and take no new messages until it is imported",
    });
    return null;
  });
  if (onlySessions) {
    const wanted = new Set<string>();
    for (const session of sessions) {
      const id = safeId(session.environment_id);
      if (id) wanted.add(id);
    }
    for (const id of wanted) {
      const env = yield* fetchEnvironment(id);
      if (env) environments.push(env);
    }
  } else {
    const seen = new Set<string>();
    for (const env of yield* listAll(get, `/v1/environments?limit=100${archived}`)) {
      const id = safeId(env.id);
      if (!id || seen.has(id) || !live(env)) continue;
      seen.add(id);
      environments.push(env);
    }
  }
  const importEnvironment = Effect.fn("AnthropicImport.importEnvironment")(function*(env: Json) {
    const id = env.id as string;
    if (yield* compatIO(() => sink.exists("environment", id))) {
      legacy.environments.skipped.push(id);
      rb.item({ kind: "environment", id, status: "skipped", reason: "already in camelRun (imported earlier); left as it is" });
      return;
    }
    const config = (env.config ?? {}) as Json;
    const changes: string[] = [];
    if (config.type === "self_hosted") changes.push("self_hosted config imported as a camelRun cloud environment: tools run in camelRun's containers");
    const net = config.networking as Json | undefined;
    if (net?.type === "limited") {
      const hosts = Array.isArray(net.allowed_hosts) ? net.allowed_hosts.length : 0;
      rb.toolsFor(id, () => [
        opts.networkingEnforced
          ? { subject: id, kind: "networking", status: "enforced", detail: `networking limited to ${hosts} allowed host(s), enforced for the environment's sessions`, docs: DOCS.networking }
          : {
              subject: id,
              kind: "networking",
              status: "not_enforced",
              detail: "networking.limited is recorded but not enforced: camelRun containers have unrestricted egress",
              next_step: "Do not rely on it for isolation; keep secrets the agent must not send out of its reach",
              docs: DOCS.networking,
            },
      ]);
      if (!opts.networkingEnforced) changes.push("networking.limited recorded, not enforced");
    } else if (net && net.type !== "unrestricted") {
      changes.push(`networking type '${String(net.type).slice(0, 32)}' is not one camelRun knows; check the imported environment's networking`);
    }
    const packages = (config.packages ?? {}) as Json;
    const named = ["apt", "cargo", "gem", "go", "npm", "pip"].filter((k) => Array.isArray(packages[k]) && (packages[k] as unknown[]).length > 0);
    if (!dryRun) yield* compatIO(() => sink.createEnvironment({ ...env, id }));
    legacy.environments.imported.push(id);
    if (named.length > 0) {
      const list = named.map((k) => `${k} (${(packages[k] as unknown[]).slice(0, 10).map(String).join(", ")})`).join("; ");
      // The packages camelRun can install (apt from Debian's signed archive; pip, npm, cargo, go) install once, when
      // its first session starts. The rest (gem, names that are not packages) refuse new sessions until they change.
      let refusal: string | null = null;
      try {
        const str = (k: string) => (Array.isArray(packages[k]) ? (packages[k] as unknown[]).filter((p): p is string => typeof p === "string") : []);
        normalizeSandboxEnvironment({ packages: { system: str("apt"), pip: str("pip"), npm: str("npm"), cargo: str("cargo"), go: str("go"), gem: str("gem") } }, "config");
        if (net?.type === "limited" && !net.allow_package_managers) {
          throw new Error("packages under limited networking need networking.allow_package_managers: true");
        }
      } catch (err) {
        refusal = (err as Error).message;
      }
      if (refusal) {
        rb.item({
          kind: "environment",
          id,
          status: "needs_action",
          reason: `imported, but camelRun cannot install its packages (${list}): ${refusal.slice(0, 500)}; new sessions on it are refused until they change`,
          changes,
          next_step: "Change the environment's packages (POST /v1/environments/:id): apt (Debian trixie), pip, npm, cargo and go install; gem does not (no Ruby)",
          docs: DOCS.packages,
        });
      } else {
        changes.push(`packages (${list}) install once, when the first session starts`);
        rb.item({ kind: "environment", id, status: "imported", reason: "imported", changes });
      }
    } else {
      rb.item({ kind: "environment", id, status: "imported", reason: "imported", changes });
    }
  });
  for (const env of environments) yield* importEnvironment(env);

  // Vaults are account-wide: listed for a whole-account import. With session_ids, each session's vault_ids are named.
  if (!onlySessions) {
    yield* recoverImportStep(Effect.gen(function*() {
      for (const vault of yield* listAll(get, `/v1/vaults?limit=100`)) {
        const id = safeId(vault.id);
        if (!id) continue;
        const name = String(vault.display_name ?? vault.name ?? id).slice(0, 128);
        legacy.needs_reentry.push({ kind: "vault", id, detail: `vault '${name}': credentials are write-only at Anthropic` });
        rb.item({
          kind: "vault",
          id,
          status: "needs_action",
          reason: `vault '${name}': its credentials are write-only at Anthropic, so none were copied`,
          next_step:
            "Create the vault in camelRun (POST /v1/vaults) and re-enter each static_bearer, mcp_oauth and environment_variable " +
            "credential (POST /v1/vaults/:id/credentials; an environment_variable with the same secret_name, networking and " +
            "injection_location). Model keys go in PUT /v2/providers/:provider",
          docs: DOCS.secrets,
        });
      }
    }), (err) => {
      legacy.warnings.push(`vaults could not be listed (${(err as Error).message})`);
      rb.item({
        kind: "vault",
        id: "vaults",
        status: "needs_action",
        reason: `vaults could not be listed (${errText(err)}); any secret they hold must be re-entered`,
        next_step: "List your vaults in the Anthropic console and re-enter each secret in camelRun",
        docs: DOCS.secrets,
      });
    });
  }

  // Memory stores: every store (with session_ids, the stores those sessions attach), each with its current memories.
  const copiedStores = new Set<string>();
  {
    const stores: Json[] = [];
    yield* recoverImportStep(Effect.gen(function*() {
      if (onlySessions) {
        const wanted = new Set<string>();
        for (const session of sessions) {
          for (const r of Array.isArray(session.resources) ? (session.resources as Json[]) : []) {
            const sid = r && typeof r === "object" && r.type === "memory_store" ? safeId(r.memory_store_id) : null;
            if (sid) wanted.add(sid);
          }
        }
        for (const id of wanted) {
          const store = yield* memGetOne(`/v1/memory_stores/${encodeURIComponent(id)}`);
          if (store && safeId(store.id) === id) stores.push(store);
          else rb.item({ kind: "memory_store", id, status: "skipped", reason: "not found at Anthropic; sessions that attached it are imported without it" });
        }
      } else {
        const seen = new Set<string>();
        for (const store of yield* listAll(memGet, `/v1/memory_stores?limit=100${archived}`)) {
          const id = safeId(store.id);
          if (!id || seen.has(id) || !live(store)) continue;
          seen.add(id);
          stores.push(store);
        }
      }
    }), (err) => {
      legacy.warnings.push(`memory stores could not be listed (${errText(err)})`);
      rb.item({
        kind: "memory_store",
        id: "memory_stores",
        status: "needs_action",
        reason: `memory stores could not be listed (${errText(err)}); none were copied`,
        next_step: "Fix the cause and import again, or copy memories with POST /v1/memory_stores/:id/memories",
        docs: DOCS.memory,
      });
    });
    let budget = MAX_COPY_MEMORY_BYTES;
    for (const store of stores) {
      const id = store.id as string;
      if (yield* compatIO(() => sink.exists("memory_store", id))) {
        copiedStores.add(id);
        rb.item({ kind: "memory_store", id, status: "skipped", reason: "already in camelRun (imported earlier); left as it is" });
        continue;
      }
      yield* recoverImportStep(Effect.gen(function*() {
        const listed = yield* listAll(memGet, `/v1/memory_stores/${encodeURIComponent(id)}/memories?view=full&limit=20`);
        const copy: Array<{ path: string; content: string; created_at?: unknown }> = [];
        const left: string[] = [];
        for (const m of listed) {
          if (m.type !== "memory" || typeof m.path !== "string") continue;
          const path = m.path.slice(0, 1100);
          if (typeof m.content !== "string") {
            left.push(`${path}: no content in Anthropic's listing`);
            continue;
          }
          const bytes = new TextEncoder().encode(m.content).byteLength;
          if (bytes > MEMORY_MAX_BYTES) {
            left.push(`${path}: over ${MEMORY_MAX_BYTES} bytes`);
            continue;
          }
          if (bytes > budget) {
            left.push(`${path}: over the ${MAX_COPY_MEMORY_BYTES / 1024 / 1024} MiB of memories one import copies`);
            continue;
          }
          budget -= bytes;
          copy.push({ path, content: m.content, created_at: m.created_at });
        }
        if (!dryRun) yield* compatIO(() => sink.putMemoryStore({ ...store, id }, copy));
        copiedStores.add(id);
        rb.item({
          kind: "memory_store",
          id,
          status: left.length > 0 ? "imported_with_changes" : "imported",
          reason: `${copy.length} memory(ies) copied as they are now; their version history is not copied`,
          changes: left.map((l) => `not copied: ${l}`),
          ...(left.length > 0 ? { next_step: `Copy the memories left out with POST /v1/memory_stores/${id}/memories`, docs: DOCS.memory } : {}),
        });
      }), (err) => {
        legacy.warnings.push(`memory store ${id}: ${errText(err)}`);
        rb.item({
          kind: "memory_store",
          id,
          status: "needs_action",
          reason: `not copied: ${errText(err)}`,
          next_step: `Fix the cause and import again, or recreate it with POST /v1/memory_stores and copy its memories`,
          docs: DOCS.memory,
        });
      });
    }
  }

  // 4. Sessions with their transcripts, references and files.
  const knownEnvs = new Set([...legacy.environments.imported, ...legacy.environments.skipped]);
  const copyBudget = { bytes: 0 };

  /** The session's references Anthropic holds and camelRun does not: vaults and mounted resources. */
  const sessionRefs = (session: Json, id: string): ReportItem[] => {
    const out: ReportItem[] = [];
    for (const v of Array.isArray(session.vault_ids) ? (session.vault_ids as unknown[]) : []) {
      const vid = safeId(v);
      if (!vid) continue;
      out.push({
        kind: "vault_reference",
        id: vid,
        session_id: id,
        status: "needs_action",
        reason: `the session used vault ${vid}; vault secrets cannot be exported, so the imported session has no vaults and the MCP credentials it supplied are missing`,
        next_step: `Recreate the vault in camelRun (POST /v1/vaults) and start a new session with its vault_ids (vault_ids is create-only), or PUT /v2/agents/cma_${id} with mcpServers[].headers holding the credentials`,
        docs: DOCS.secrets,
      });
    }
    for (const r of Array.isArray(session.resources) ? (session.resources as Json[]) : []) {
      if (!r || typeof r !== "object") continue;
      const rid = safeId(r.id) ?? safeId(r.file_id) ?? safeId(r.memory_store_id) ?? "resource";
      if (r.type === "file") {
        const fileId = safeId(r.file_id) ?? rid;
        // Anthropic returns where the file is in the sandbox (`/mnt/session/uploads/...`).
        const mount = typeof r.mount_path === "string" ? r.mount_path.slice(0, 512) : `/${fileId}`;
        const path = mount.startsWith("/mnt/session/uploads/") ? mount : `/mnt/session/uploads${mount.startsWith("/") ? "" : "/"}${mount}`;
        out.push({
          kind: "file",
          id: fileId,
          session_id: id,
          source: "mounted_resource",
          path,
          status: "needs_action",
          reason: `mounted from Files API upload ${fileId}; Anthropic does not let uploaded files be downloaded, so it was not copied`,
          next_step: `${fileNextStep(id, path)}, from your own copy of the file`,
          docs: DOCS.files,
        });
      } else if (r.type === "github_repository") {
        const url = typeof r.url === "string" ? r.url.slice(0, 300) : "a GitHub repository";
        out.push({
          kind: "repository_reference",
          id: rid,
          session_id: id,
          status: "needs_action",
          reason: `${url} was mounted in the session; camelRun does not clone it`,
          next_step: `Create a camelRun repo (POST /v2/repos), write the files the agent needs, and PUT /v2/agents/cma_${id} with its repoId`,
          docs: DOCS.files,
        });
      } else if (r.type === "memory_store") {
        const store = safeId(r.memory_store_id) ?? rid;
        out.push({
          kind: "memory_store_reference",
          id: store,
          session_id: id,
          status: "needs_action",
          reason: copiedStores.has(store)
            ? `memory store ${store} was attached; the store is copied, but an imported session does not mount it (memory stores attach when a session is created)`
            : `memory store ${store} was attached; the store was not copied (see its memory_store item)`,
          next_step: `Create a new session with resources: [{ "type": "memory_store", "memory_store_id": "${store}" }]`,
          docs: DOCS.memory,
        });
      } else {
        out.push({
          kind: "file",
          id: rid,
          session_id: id,
          source: "mounted_resource",
          status: "needs_action",
          reason: `a session resource of type '${String(r.type).slice(0, 32)}' was not copied`,
          next_step: `Recreate it in the camelRun workspace of cma_${id}`,
          docs: DOCS.files,
        });
      }
    }
    return out;
  };

  /**
   * The session's container files Anthropic lets us see: what its Files API lists for the session (outputs the agent
   * wrote to /mnt/session/outputs/, copied when `copy_files` allows), and paths its transcript shows the agent writing.
   */
  const sessionFiles = Effect.fn("AnthropicImport.sessionFiles")(function*(session: Json, id: string, events: Json[] | null, existed: boolean) {
    const items: ReportItem[] = [];
    const toCopy: Array<{ item: ReportItem; fileId: string; path: string }> = [];
    let listed: Json[] = [];
    yield* recoverImportStep(Effect.gen(function*() {
      listed = yield* listAll(get, `/v1/files?scope_id=${encodeURIComponent(id)}&limit=1000`);
    }), (err) => {
      items.push({
        kind: "file",
        id: `${id}:outputs`,
        session_id: id,
        source: "session_outputs",
        path: OUTPUTS_DIR,
        status: "needs_action",
        reason: `the session's files could not be listed (${errText(err)}); check its container by hand`,
        next_step: fileNextStep(id, `${OUTPUTS_DIR}<file>`),
        docs: DOCS.workspaceFiles,
      });
    });
    // The session's copies of its mounted files: a resource's `file_id` is the copy's id (listed, not downloadable).
    const mounted = new Set<string>();
    const mountedIds = new Set<string>();
    for (const r of Array.isArray(session.resources) ? (session.resources as Json[]) : []) {
      if (r?.type !== "file") continue;
      if (typeof r.file_id === "string") mountedIds.add(r.file_id);
      const base = (typeof r.mount_path === "string" ? r.mount_path : String(r.file_id ?? "")).split("/").pop();
      if (base) mounted.add(base);
    }
    const seenPaths = new Set<string>();
    const names = new Set<string>();
    let count = 0;
    for (const f of listed) {
      const fileId = safeId(f.id);
      if (!fileId) continue;
      const filename = typeof f.filename === "string" && f.filename ? f.filename.slice(0, 255) : fileId;
      // The session's copy of a mounted upload: reported with the session's resources.
      if (f.downloadable !== true && (mountedIds.has(fileId) || mounted.has(filename))) continue;
      const path = `${OUTPUTS_DIR}${filename}`;
      seenPaths.add(path);
      const size = typeof f.size_bytes === "number" && f.size_bytes >= 0 ? f.size_bytes : null;
      const item: ReportItem = { kind: "file", id: fileId, session_id: id, source: "session_outputs", path, status: "needs_action", reason: "", ...(size !== null ? { size_bytes: size } : {}) };
      const byHand = fileNextStep(id, path);
      const again = `${byHand}; or delete the imported session (DELETE /anthropic/v1/sessions/${id}) and import it again with copy_files: true`;
      if (f.downloadable !== true) {
        Object.assign(item, { reason: "Anthropic marks it not downloadable (uploaded files cannot be downloaded), so it was not copied", next_step: `${byHand}, from your own copy`, docs: DOCS.files });
      } else if (!copyFiles) {
        Object.assign(item, { reason: "listed in the session's files and not copied: copy_files was not set", next_step: again, docs: DOCS.workspaceFiles });
      } else if (existed) {
        Object.assign(item, { reason: "not copied: the session was imported earlier, and an import never writes into an existing session's workspace", next_step: again, docs: DOCS.workspaceFiles });
      } else if (size === null) {
        Object.assign(item, { reason: "not copied: Anthropic did not report its size", next_step: byHand, docs: DOCS.workspaceFiles });
      } else if (size > MAX_COPY_FILE_BYTES) {
        Object.assign(item, { reason: `not copied: ${size} bytes is over copy_files' limit of ${MAX_COPY_FILE_BYTES} bytes per file`, next_step: byHand, docs: DOCS.workspaceFiles });
      } else if (count >= MAX_COPY_FILES_PER_SESSION) {
        Object.assign(item, { reason: `not copied: over copy_files' limit of ${MAX_COPY_FILES_PER_SESSION} files per session`, next_step: byHand, docs: DOCS.workspaceFiles });
      } else if (copyBudget.bytes + size > MAX_COPY_TOTAL_BYTES) {
        Object.assign(item, {
          reason: `not copied: over copy_files' limit of ${MAX_COPY_TOTAL_BYTES} bytes per import request`,
          next_step: `Import this session on its own (session_ids: ["${id}"], copy_files: true) after deleting it, or ${byHand.charAt(0).toLowerCase()}${byHand.slice(1)}`,
          docs: DOCS.workspaceFiles,
        });
      } else {
        let name = safeFileName(filename, fileId);
        if (names.has(name)) name = `${fileId}-${name}`;
        names.add(name);
        const rel = `outputs/${name}`;
        Object.assign(item, { status: "imported", camelrun_path: `/workspace/${rel}`, reason: `copied from ${path} to /workspace/${rel}` });
        copyBudget.bytes += size;
        count++;
        toCopy.push({ item, fileId, path: rel });
      }
      items.push(item);
    }
    for (const p of writtenPaths(events ?? [])) {
      if (seenPaths.has(p)) continue;
      items.push({
        kind: "file",
        id: p,
        session_id: id,
        source: "transcript",
        path: p,
        status: "needs_action",
        reason: p.startsWith(OUTPUTS_DIR)
          ? "the transcript shows the agent writing it, but the session's file list does not have it, so it was not copied"
          : "the transcript shows the agent writing it in the Anthropic container; Anthropic's API cannot read files outside /mnt/session/outputs/, so it was not copied",
        next_step: p.startsWith(OUTPUTS_DIR)
          ? fileNextStep(id, p)
          : `Ask the Anthropic agent to copy ${p} to ${OUTPUTS_DIR}, then either delete the imported session ` +
            `(DELETE /anthropic/v1/sessions/${id}) and import it again with copy_files: true, or ${fileNextStep(id, `${OUTPUTS_DIR}${p.split("/").pop()}`).replace(/^D/, "d")}`,
        docs: DOCS.workspaceFiles,
      });
    }
    return { items, toCopy };
  });

  for (const session of sessions) {
    const id = session.id as string;
    const snapshot = sanitizeAgent((session.agent as Json) ?? {}, opts.assertMcpUrl);
    const subject = `${String(snapshot.agent.id)}@${String(snapshot.agent.version)}`;
    rb.toolsFor(subject, () => toolDifferences(subject, snapshot.agent, snapshot.drops));
    yield* noteModel(modelOf(snapshot.agent), id);
    const envId = safeId(session.environment_id);
    // A session's environment comes first, also one a whole-account import did not list (archived at Anthropic): its
    // networking and packages are what the session runs under.
    const alreadyImported = yield* compatIO(() => sink.exists("session", id));
    if (envId && !knownEnvs.has(envId) && !lookedUp.has(envId) && !alreadyImported) {
      const env = yield* fetchEnvironment(envId);
      if (env) {
        yield* importEnvironment(env);
        knownEnvs.add(envId);
      }
    }
    rb.useSession(id, subject, modelOf(snapshot.agent), envId);
    const refs = sessionRefs(session, id);

    if (alreadyImported) {
      legacy.sessions.skipped.push(id);
      rb.item({ kind: "session", id, agent_id: String(snapshot.agent.id), environment_id: envId ?? undefined, status: "skipped", reason: "already in camelRun (imported earlier); its transcript and workspace were left as they are" });
      for (const r of refs) rb.item(r);
      for (const f of (yield* sessionFiles(session, id, null, true)).items) rb.item(f);
      continue;
    }
    yield* recoverImportStep(Effect.gen(function*() {
      const events = yield* listAll(get, `/v1/sessions/${encodeURIComponent(id)}/events?limit=1000&order=asc`);
      const messages = eventsToMessages(events);
      const systemMessages = importedSystemMessages(events);
      if (Array.isArray(session.vault_ids) && session.vault_ids.length > 0) {
        const vaults = (session.vault_ids as unknown[]).map(safeId).filter(Boolean).join(", ");
        legacy.needs_reentry.push({ kind: "session_vaults", id, detail: `uses vaults ${vaults}` });
      }
      if (Array.isArray(session.resources) && session.resources.length > 0) {
        legacy.needs_reentry.push({ kind: "session_resources", id, detail: `${session.resources.length} mounted resource(s) not copied; use camelRun repos` });
      }
      const changes = transcriptChanges(events);
      if (refs.some((r) => r.kind === "vault_reference")) changes.push("vault_ids cleared: vault secrets cannot be exported, so its vaults are not in camelRun");
      const files = yield* sessionFiles(session, id, events, false);
      const downloads: ImportFile[] = [];
      if (!dryRun) {
        for (const c of files.toCopy) {
          yield* recoverImportStep(Effect.gen(function*() {
            downloads.push({ fileId: c.fileId, path: c.path, base64: toBase64(yield* download(c.fileId, MAX_COPY_FILE_BYTES)) });
          }), (err) => {
            Object.assign(c.item, { status: "needs_action", camelrun_path: undefined, reason: `download from Anthropic failed (${errText(err)})`, next_step: fileNextStep(id, c.item.path!), docs: DOCS.workspaceFiles });
          });
        }
      }
      // Without its environment camelRun does not know the session's networking or packages: it takes no new messages
      // (the event is refused, naming why) until the environment is in camelRun, rather than run with no network.
      const noEnvironment = !envId || !knownEnvs.has(envId);
      const now = new Date().toISOString();
      const imported: Json = {
        id,
        agent: sessionAgentSnapshot(snapshot.agent),
        archived_at: session.archived_at ?? null,
        budget: session.budget ?? null,
        created_at: session.created_at ?? now,
        environment_id: session.environment_id,
        metadata: { ...(isStringRecord(session.metadata) ? session.metadata : {}), "camelrun.imported_from": "anthropic" },
        title: typeof session.title === "string" ? session.title : null,
        updated_at: now,
        vault_ids: [],
      };
      if (!dryRun) {
        const written = yield* compatIO(() => sink.createSession(imported, messages, downloads, systemMessages));
        for (const c of files.toCopy) {
          if (c.item.status !== "imported") continue;
          const result = written.find((w) => w.path === c.path);
          if (!result || result.error) {
            Object.assign(c.item, {
              status: "needs_action",
              camelrun_path: undefined,
              reason: `writing it to the camelRun workspace failed (${scrub(result?.error ?? "not written").slice(0, 300)})`,
              next_step: fileNextStep(id, c.item.path!),
              docs: DOCS.workspaceFiles,
            });
          }
        }
      }
      legacy.sessions.imported.push({ id, messages: messages.length });
      rb.item({
        kind: "session",
        id,
        agent_id: String(snapshot.agent.id),
        environment_id: envId ?? undefined,
        ...(noEnvironment
          ? {
              status: "needs_action" as const,
              reason:
                `transcript copied (${messages.length} message(s)), but its environment ${envId ?? "(none)"} is not in camelRun ` +
                "(not found at Anthropic), so its networking and packages are unknown: the session takes no new messages until the environment is imported",
              next_step: envId
                ? `If ${envId} exists at Anthropic (unarchive or restore it), import again with session_ids: ["${id}"]; otherwise start a new session on an environment in camelRun`
                : "Start a new session on an environment in camelRun",
            }
          : {
              status: "imported" as const,
              reason: `transcript copied (${messages.length} message(s)); the session continues with its context on its next message`,
            }),
        changes,
      });
      for (const r of refs) rb.item(r);
      for (const f of files.items) {
        if (f.camelrun_path === undefined) delete f.camelrun_path;
        rb.item(f);
      }
    }), (err) => {
      const error = errText(err || "import failed");
      legacy.sessions.failed.push({ id, error });
      rb.item({ kind: "session", id, status: "needs_action", reason: `import failed: ${error}`, next_step: `Fix the cause and import it again with session_ids: ["${id}"]` });
      for (const r of refs) rb.item(r);
    });
  }

  const report = rb.finish({ dry_run: dryRun, ...legacy });
  // Belt and braces: nothing in the report may carry the key, whatever Anthropic echoed into a field.
  return JSON.parse(scrub(JSON.stringify(report))) as ImportReport;
});

export function importFromAnthropic(body: Json, sink: ImportSink, opts: ImportOptions): Promise<ImportReport> {
  return runCompat(importFromAnthropicEffect(body, sink, opts).pipe(Effect.provide(EgressHttpClient.layer)));
}
