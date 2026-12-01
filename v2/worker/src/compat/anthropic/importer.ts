/**
 * Copies a customer's Claude Managed Agents objects into camelRun with the customer's own Anthropic API key: agents
 * (every version), environments, and sessions with their event history, so existing ids keep working and sessions
 * continue with context.
 *
 * Key hygiene (tests/anthropic-compat-security.test.ts checks each):
 * - The key is a local of this request. It is never written to SQLite, the facade documents, the report, a log line,
 *   analytics or an error message: every string that leaves this module passes `scrub`.
 * - It is sent only to `https://api.anthropic.com` (no base URL from the request; a test origin on 127.0.0.1 is
 *   honoured only outside production, as `assertSafeWebhookUrl` allows loopback), with redirects refused, so it can
 *   never be forwarded to another host.
 *
 * Nothing is written to Anthropic. Secrets cannot be exported: vault credentials are listed in `needs_reentry`.
 */
import type { StoredMessage } from "../../types.ts";
import { readResponseBytesBounded, withDeadline } from "../../lib/egress.ts";
import { fetchWithoutRedirects } from "../../lib/no-redirect.ts";
import { CompatError, invalid } from "./errors.ts";
import { normalizeMcpServers, normalizeSkills, normalizeTools, sessionAgentSnapshot, type Json } from "./mapping.ts";

const BETA = "managed-agents-2026-04-01";
export const ANTHROPIC_API_ORIGIN = "https://api.anthropic.com";
const MAX_PAGES = 200;
const PAGE_BYTES = 16 * 1024 * 1024;
const PAGE_MS = 30_000;
const KEY_RE = /^sk-ant-[A-Za-z0-9_-]{8,250}$/;

export interface ImportSink {
  putAgentVersions(agent: Json, versions: Json[]): Promise<void>;
  createEnvironment(environment: Json): Promise<void>;
  createSession(session: Json, messages: StoredMessage[]): Promise<void>;
  exists(kind: "agent" | "environment" | "session", id: string): Promise<boolean>;
}

export interface ImportReport {
  dry_run: boolean;
  agents: { imported: string[]; skipped: string[] };
  environments: { imported: string[]; skipped: string[] };
  sessions: { imported: Array<{ id: string; messages: number }>; skipped: string[]; failed: Array<{ id: string; error: string }> };
  needs_reentry: Array<{ kind: "vault" | "session_vaults" | "session_resources"; id: string; detail: string }>;
  warnings: string[];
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

type Get = (path: string) => Promise<{ body: Json; bytes: number }>;
/** One object by id: `null` when Anthropic answers 404. */
type GetOne = (path: string) => Promise<Json | null>;

/** Lists every page of a Managed Agents collection (`{ data, next_page }`, cursor in `page`). */
async function listAll(get: Get, path: string): Promise<Json[]> {
  const out: Json[] = [];
  let page: string | null = null;
  let total = 0;
  for (let i = 0; i < MAX_PAGES; i++) {
    const sep = path.includes("?") ? "&" : "?";
    const { body, bytes } = await get(page ? `${path}${sep}page=${encodeURIComponent(page)}` : path);
    total += bytes;
    if (total > MAX_COLLECTION_BYTES) {
      throw new CompatError(413, "request_too_large", `Anthropic ${path.split("?")[0]} is larger than ${MAX_COLLECTION_BYTES} bytes; import it in parts with session_ids`);
    }
    for (const item of Array.isArray(body.data) ? (body.data as Json[]) : []) {
      if (item && typeof item === "object") out.push(item);
    }
    page = typeof body.next_page === "string" && body.next_page ? body.next_page : null;
    if (!page) break;
  }
  return out;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** An imported agent with what camelRun cannot run dropped and named in `warnings`. */
function sanitizeAgent(agent: Json, warnings: string[], assertUrl?: (url: string) => void): Json {
  const id = String(agent.id);
  const servers: Json[] = [];
  for (const s of Array.isArray(agent.mcp_servers) ? (agent.mcp_servers as unknown[]) : []) {
    try {
      servers.push(...normalizeMcpServers([s], assertUrl));
    } catch (err) {
      warnings.push(`agent ${id}: MCP server dropped (${(err as Error).message})`);
    }
  }
  const names = new Set(servers.map((s) => s.name as string));
  const rawTools = (Array.isArray(agent.tools) ? (agent.tools as Json[]) : []).filter(
    (t) => t?.type !== "mcp_toolset" || names.has(String(t.mcp_server_name)),
  );
  let tools: Json[] = [];
  try {
    tools = normalizeTools(rawTools, names);
  } catch (err) {
    warnings.push(`agent ${id}: tools not imported (${(err as Error).message})`);
  }
  const skills: Json[] = [];
  for (const s of Array.isArray(agent.skills) ? (agent.skills as Json[]) : []) {
    if (s?.type === "anthropic") {
      warnings.push(`agent ${id}: Anthropic prebuilt skill '${String(s.skill_id)}' dropped; upload a camelRun skill instead`);
      continue;
    }
    try {
      skills.push(...normalizeSkills([s]));
    } catch (err) {
      warnings.push(`agent ${id}: skill dropped (${(err as Error).message})`);
    }
  }
  if (agent.multiagent) warnings.push(`agent ${id}: multiagent configuration dropped`);
  return {
    id: agent.id,
    archived_at: agent.archived_at ?? null,
    created_at: agent.created_at ?? new Date().toISOString(),
    description: typeof agent.description === "string" ? agent.description : null,
    execution_identity: { type: "service_account" },
    mcp_servers: servers,
    metadata: isStringRecord(agent.metadata) ? agent.metadata : {},
    model: agent.model && typeof agent.model === "object" ? agent.model : { id: String(agent.model ?? "") },
    multiagent: null,
    name: typeof agent.name === "string" ? agent.name : id,
    skills,
    system: typeof agent.system === "string" ? agent.system : null,
    tools,
    type: "agent",
    updated_at: agent.updated_at ?? new Date().toISOString(),
    version: typeof agent.version === "number" ? agent.version : 1,
  };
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
} {
  if (body.base_url !== undefined) {
    throw invalid(`base_url is not accepted: the importer only calls ${ANTHROPIC_API_ORIGIN}`);
  }
  const apiKey = body.anthropic_api_key;
  if (typeof apiKey !== "string" || !KEY_RE.test(apiKey)) {
    // The message never repeats what was sent.
    throw invalid("anthropic_api_key must be an Anthropic API key (sk-ant-…)");
  }
  for (const k of Object.keys(body)) {
    if (!["anthropic_api_key", "dry_run", "include_archived", "session_ids"].includes(k)) {
      throw invalid(`Unknown import option '${k.slice(0, 64)}'`);
    }
  }
  let onlySessions: Set<string> | null = null;
  if (body.session_ids !== undefined) {
    if (!Array.isArray(body.session_ids) || body.session_ids.length > 1000 || !body.session_ids.every((s) => typeof s === "string" && SAFE_ID.test(s))) {
      throw invalid("session_ids must be an array of at most 1000 session ids");
    }
    onlySessions = new Set(body.session_ids as string[]);
  }
  return { apiKey, dryRun: body.dry_run === true, includeArchived: body.include_archived === true, onlySessions };
}

export async function importFromAnthropic(
  body: Json,
  sink: ImportSink,
  opts: { origin?: string; fetchImpl?: Fetch; assertMcpUrl?: (url: string) => void } = {},
): Promise<ImportReport> {
  const { apiKey, dryRun, includeArchived, onlySessions } = parseImportRequest(body);
  const scrub = scrubber(apiKey);
  const origin = opts.origin ?? ANTHROPIC_API_ORIGIN;
  const fetchImpl: Fetch = opts.fetchImpl ?? ((input, init) => fetch(input, init));

  const request = async (path: string, allowMissing: boolean): Promise<{ body: Json; bytes: number } | null> => {
    let res: Response;
    try {
      res = await fetchWithoutRedirects(fetchImpl, `${origin}${path}`, {
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-beta": BETA },
        signal: withDeadline(PAGE_MS),
      });
    } catch (err) {
      const cause = (err as { cause?: unknown })?.cause;
      const why = cause instanceof Error ? cause.message : err instanceof Error ? err.message : "request failed";
      throw new CompatError(502, "api_error", scrub(`Anthropic ${path.split("?")[0]}: ${why}`).slice(0, 300));
    }
    let parsed: Json | null = null;
    let bytes = 0;
    try {
      const raw = await readResponseBytesBounded(res, PAGE_BYTES);
      bytes = raw.byteLength;
      parsed = JSON.parse(new TextDecoder().decode(raw)) as Json;
    } catch {
      parsed = null;
    }
    if (res.status === 404 && allowMissing) return null;
    if (!res.ok) {
      const raw = ((parsed?.error as Json | undefined)?.message as string | undefined) ?? `HTTP ${res.status}`;
      const msg = scrub(`Anthropic ${path.split("?")[0]}: ${String(raw)}`).slice(0, 300);
      if (res.status === 401 || res.status === 403) throw new CompatError(400, "invalid_request_error", msg);
      throw new CompatError(502, "api_error", msg);
    }
    if (!parsed || typeof parsed !== "object") {
      throw new CompatError(502, "api_error", `Anthropic ${path.split("?")[0]}: response was not JSON or larger than ${PAGE_BYTES} bytes`);
    }
    return { body: parsed, bytes };
  };
  const get: Get = async (path) => (await request(path, false))!;
  const getOne: GetOne = async (path) => (await request(path, true))?.body ?? null;

  const report: ImportReport = {
    dry_run: dryRun,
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

  // 1. Sessions first: with session_ids they decide which agents and environments come along.
  const sessions: Json[] = [];
  if (onlySessions) {
    for (const id of onlySessions) {
      const session = await getOne(`/v1/sessions/${encodeURIComponent(id)}`);
      if (!session || safeId(session.id) !== id) report.sessions.failed.push({ id, error: "not found at Anthropic" });
      else sessions.push(session);
    }
  } else {
    const seen = new Set<string>();
    for (const session of await listAll(get, `/v1/sessions?limit=100${archived}`)) {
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
      const agent = await getOne(`/v1/agents/${encodeURIComponent(id)}`);
      if (agent && safeId(agent.id) === id) agents.push(agent);
      else report.warnings.push(`agent ${id}: not found at Anthropic; its sessions keep their own copy of its config`);
    }
  } else {
    const seen = new Set<string>();
    for (const agent of await listAll(get, `/v1/agents?limit=100${archived}`)) {
      const id = safeId(agent.id);
      if (!id) {
        report.warnings.push("an agent with an invalid id was skipped");
        continue;
      }
      if (seen.has(id) || !live(agent)) continue;
      seen.add(id);
      agents.push(agent);
    }
  }
  for (const agent of agents) {
    const id = agent.id as string;
    if (await sink.exists("agent", id)) {
      report.agents.skipped.push(id);
      continue;
    }
    const versions = (await listAll(get, `/v1/agents/${encodeURIComponent(id)}/versions?limit=100`))
      .map((v) => sanitizeAgent({ ...v, id }, report.warnings, opts.assertMcpUrl))
      .sort((a, b) => (a.version as number) - (b.version as number));
    const latest = sanitizeAgent(agent, report.warnings, opts.assertMcpUrl);
    if (!dryRun) await sink.putAgentVersions(latest, versions.length > 0 ? versions : [latest]);
    report.agents.imported.push(id);
  }

  // 3. Environments: every environment, or with session_ids only those the sessions name.
  const environments: Json[] = [];
  if (onlySessions) {
    const wanted = new Set<string>();
    for (const session of sessions) {
      const id = safeId(session.environment_id);
      if (id) wanted.add(id);
    }
    for (const id of wanted) {
      const env = await getOne(`/v1/environments/${encodeURIComponent(id)}`);
      if (env && safeId(env.id) === id) environments.push(env);
      else report.warnings.push(`environment ${id}: not found at Anthropic`);
    }
  } else {
    const seen = new Set<string>();
    for (const env of await listAll(get, `/v1/environments?limit=100${archived}`)) {
      const id = safeId(env.id);
      if (!id || seen.has(id) || !live(env)) continue;
      seen.add(id);
      environments.push(env);
    }
  }
  for (const env of environments) {
    const id = env.id as string;
    if (await sink.exists("environment", id)) {
      report.environments.skipped.push(id);
      continue;
    }
    if ((env.config as Json | undefined)?.type === "self_hosted") {
      report.warnings.push(`environment ${id}: self_hosted config imported as a camelRun cloud environment`);
    }
    if (!dryRun) await sink.createEnvironment({ ...env, id });
    report.environments.imported.push(id);
  }

  // Vaults are account-wide: listed for a whole-account import. With session_ids, `session_vaults` names the ones used.
  if (!onlySessions) {
    try {
      for (const vault of await listAll(get, `/v1/vaults?limit=100`)) {
        const id = safeId(vault.id);
        if (!id) continue;
        const name = String(vault.display_name ?? vault.name ?? id).slice(0, 128);
        report.needs_reentry.push({ kind: "vault", id, detail: `vault '${name}': credentials are write-only at Anthropic` });
      }
    } catch (err) {
      report.warnings.push(`vaults could not be listed (${(err as Error).message})`);
    }
  }

  // 4. Sessions with their transcripts.
  for (const session of sessions) {
    const id = session.id as string;
    if (await sink.exists("session", id)) {
      report.sessions.skipped.push(id);
      continue;
    }
    try {
      const events = await listAll(get, `/v1/sessions/${encodeURIComponent(id)}/events?limit=1000&order=asc`);
      const messages = eventsToMessages(events);
      if (Array.isArray(session.vault_ids) && session.vault_ids.length > 0) {
        const vaults = (session.vault_ids as unknown[]).map(safeId).filter(Boolean).join(", ");
        report.needs_reentry.push({ kind: "session_vaults", id, detail: `uses vaults ${vaults}` });
      }
      if (Array.isArray(session.resources) && session.resources.length > 0) {
        report.needs_reentry.push({ kind: "session_resources", id, detail: `${session.resources.length} mounted resource(s) not copied; use camelRun repos` });
      }
      const agent = sanitizeAgent((session.agent as Json) ?? {}, report.warnings, opts.assertMcpUrl);
      const now = new Date().toISOString();
      const imported: Json = {
        id,
        agent: sessionAgentSnapshot(agent),
        archived_at: session.archived_at ?? null,
        budget: session.budget ?? null,
        created_at: session.created_at ?? now,
        environment_id: session.environment_id,
        metadata: { ...(isStringRecord(session.metadata) ? session.metadata : {}), "camelrun.imported_from": "anthropic" },
        title: typeof session.title === "string" ? session.title : null,
        updated_at: now,
        vault_ids: [],
      };
      if (!dryRun) await sink.createSession(imported, messages);
      report.sessions.imported.push({ id, messages: messages.length });
    } catch (err) {
      report.sessions.failed.push({ id, error: scrub(err instanceof Error ? err.message : "import failed").slice(0, 300) });
    }
  }
  // Belt and braces: nothing in the report may carry the key, whatever Anthropic echoed into a field.
  return JSON.parse(scrub(JSON.stringify(report))) as ImportReport;
}

