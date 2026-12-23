/**
 * Pure mapping between OpenAI Agents API resources (the `openai` SDK's `beta.agents` types, beta `agents=v1`) and
 * camelRun v2 primitives. No I/O here: routes.ts reads and writes, this file shapes.
 *
 *   agent        → facade document (TenantDO `compat_docs`, namespace "oai.agent"), copied into a session at creation
 *   session      → camelRun keyed agent `oai_<session id>` + facade document (namespace "oai.session")
 *   turn         → camelRun run (the turn id is the run id)
 *   item         → built from the camelRun agent's history, ids `item_<turn>_<n>` (n = position in the turn)
 *   function tool→ camelRun custom tool with `client: true` (parks on a pending input until the tool result arrives)
 */
import { isDenylist, MAX_ALLOWED_HOSTS, MAX_BLOCKED_HOSTS, normalizeExactHost, normalizeHostPattern, type NetworkPolicy } from "../../lib/network-policy.ts";
import { installsPackages, normalizeSandboxEnvironment, normalizeSystemPackages, validEnvName, type SandboxEnvironment, type SandboxEnvStatus } from "../../lib/sandbox-env.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../../lib/webhook-url.ts";
import type { VmSize } from "../../lib/vm-size.ts";
import { canonicalDomain, domainEntryProblem, pickUserLocation, validTimeZone, type WebToolsPolicy } from "../../lib/web-tool-policy.ts";
import type { McpServerSpec, NestedToolCallRecord, RunRecord, RunUsage } from "../../types.ts";
import { expandCodemodeMessages } from "../codemode-history.ts";
import { invalid, unsupported } from "./errors.ts";
import { modelRetiredError, modelRetirement } from "../../model-ids.ts";

export type Json = Record<string, unknown>;

export const MAX_INSTRUCTIONS_CHARS = 256_000;
export const MAX_TOOLS = 128;
export const MAX_INPUT_CHARS = 1_000_000;
export const MAX_TOOL_OUTPUT_CHARS = 1_000_000;

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function nowSec(ms = Date.now()): number {
  return Math.floor(ms / 1000);
}

function isObj(v: unknown): v is Json {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// ---- Models ----

/**
 * OpenAI model names become camelRun's `openai/<model>` route; a name that already names a camelRun provider
 * (`openai/…`, `azure/…`, `openrouter/…`) passes through. Pricing stays camelRun's: a model with no known price
 * fails its turn with `model_price_unknown` rather than running unmetered.
 */
export function camelModel(model: string): string {
  const m = model.trim();
  if (m.includes("/")) return m;
  return `openai/${m}`;
}

export function requireModel(raw: unknown, param = "model"): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 200 || /\s/.test(raw.trim())) {
    throw invalid("`model` must be a model name such as 'gpt-5.5'.", param);
  }
  // A model its provider retired (`anthropic/claude-3-5-haiku-latest`) is refused with model_retired and the
  // replacement, on agent create and update, a session's inline agent and imports; never run as another model.
  const retirement = modelRetirement(camelModel(raw));
  if (retirement) throw modelRetiredError(retirement);
  return raw.trim();
}

// ---- Metadata ----

export function normalizeMetadata(raw: unknown, param = "metadata"): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw invalid("`metadata` must be an object of strings.", param);
  const entries = Object.entries(raw);
  if (entries.length > 16) throw invalid("`metadata` holds at most 16 keys.", param);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (k.length > 64) throw invalid("`metadata` keys are at most 64 characters.", param);
    if (typeof v !== "string" || v.length > 512) throw invalid("`metadata` values are strings of at most 512 characters.", param);
    out[k] = v;
  }
  return out;
}

// ---- Agent configuration ----

/** Credentials of the MCP servers of one config, by server label. Stored sealed, never returned. */
export type McpSecrets = Record<string, Record<string, string>>;

export interface AgentConfigShape extends Json {
  instructions: string | null;
  model: string;
  multi_agent: { enabled: boolean; max_concurrent_subagents: number | null };
  reasoning: { effort: string | null; summary: string | null };
  service_tier: string;
  text: { format: Json; verbosity: string };
  tools: Json[];
  compaction: { async: boolean };
  experimental: { time_awareness: boolean };
}

const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SUMMARIES = new Set(["concise", "detailed", "auto"]);
const TIERS = new Set(["auto", "default", "flex", "priority", "fast", "ultrafast"]);

export function defaultConfig(model: string): AgentConfigShape {
  return {
    instructions: null,
    model,
    multi_agent: { enabled: false, max_concurrent_subagents: null },
    reasoning: { effort: null, summary: null },
    service_tier: "auto",
    text: { format: { type: "text" }, verbosity: "medium" },
    tools: [],
    compaction: { async: false },
    experimental: { time_awareness: false },
  };
}

/**
 * Applies the config fields of an agent create/update or a session's inline `agent` onto `base`. Returns the public
 * config (MCP header values replaced by "[redacted]") and the MCP credentials to seal. Unsupported features are a 400.
 */
export function applyConfig(
  body: Json,
  base: AgentConfigShape,
  baseSecrets: McpSecrets,
  env: WebhookUrlEnv,
  prefix = "",
): { config: AgentConfigShape; secrets: McpSecrets } {
  const cfg: AgentConfigShape = structuredClone(base);
  let secrets: McpSecrets = { ...baseSecrets };
  const p = (name: string) => `${prefix}${name}`;
  if (body.model !== undefined) cfg.model = requireModel(body.model, p("model"));
  if (body.instructions !== undefined) {
    if (body.instructions !== null && (typeof body.instructions !== "string" || body.instructions.length > MAX_INSTRUCTIONS_CHARS)) {
      throw invalid(`\`instructions\` must be a string of at most ${MAX_INSTRUCTIONS_CHARS} characters.`, p("instructions"));
    }
    cfg.instructions = (body.instructions as string | null) ?? null;
  }
  if (body.reasoning !== undefined && body.reasoning !== null) {
    if (!isObj(body.reasoning)) throw invalid("`reasoning` must be an object.", p("reasoning"));
    const { effort, summary } = body.reasoning;
    if (effort !== undefined && effort !== null && (typeof effort !== "string" || !EFFORTS.has(effort))) {
      throw invalid("`reasoning.effort` is not a known effort.", p("reasoning.effort"));
    }
    if (summary !== undefined && summary !== null && (typeof summary !== "string" || !SUMMARIES.has(summary))) {
      throw invalid("`reasoning.summary` must be concise, detailed or auto.", p("reasoning.summary"));
    }
    cfg.reasoning = {
      effort: effort === undefined ? cfg.reasoning.effort : ((effort as string | null) ?? null),
      summary: summary === undefined ? cfg.reasoning.summary : ((summary as string | null) ?? null),
    };
  }
  if (body.service_tier !== undefined && body.service_tier !== null) {
    if (typeof body.service_tier !== "string" || !TIERS.has(body.service_tier)) throw invalid("Unknown `service_tier`.", p("service_tier"));
    cfg.service_tier = body.service_tier;
  }
  if (body.text !== undefined && body.text !== null) {
    if (!isObj(body.text)) throw invalid("`text` must be an object.", p("text"));
    const fmt = body.text.format;
    if (fmt !== undefined && fmt !== null) {
      if (!isObj(fmt) || (fmt.type !== "text" && fmt.type !== "json_schema")) {
        throw invalid("`text.format.type` must be text or json_schema.", p("text.format"));
      }
      if (fmt.type === "json_schema") {
        if (!isObj(fmt.schema) || JSON.stringify(fmt.schema).length > 64_000) {
          throw invalid("`text.format.schema` must be a JSON Schema object of at most 64 KB.", p("text.format.schema"));
        }
        cfg.text.format = { type: "json_schema", schema: fmt.schema };
      } else {
        cfg.text.format = { type: "text" };
      }
    }
    const verbosity = body.text.verbosity;
    if (verbosity !== undefined && verbosity !== null) {
      if (verbosity !== "low" && verbosity !== "medium" && verbosity !== "high") throw invalid("Unknown `text.verbosity`.", p("text.verbosity"));
      cfg.text.verbosity = verbosity;
    }
  }
  if (body.multi_agent !== undefined && body.multi_agent !== null) {
    if (!isObj(body.multi_agent) || typeof body.multi_agent.enabled !== "boolean") {
      throw invalid("`multi_agent.enabled` must be a boolean.", p("multi_agent"));
    }
    const max = body.multi_agent.max_concurrent_subagents;
    if (max !== undefined && max !== null && (!Number.isInteger(max) || (max as number) < 1 || (max as number) > 16)) {
      throw invalid("`multi_agent.max_concurrent_subagents` must be 1..16.", p("multi_agent.max_concurrent_subagents"));
    }
    cfg.multi_agent = { enabled: body.multi_agent.enabled, max_concurrent_subagents: (max as number | undefined) ?? null };
  }
  if (body.compaction !== undefined && body.compaction !== null) {
    if (!isObj(body.compaction)) throw invalid("`compaction` must be an object.", p("compaction"));
    cfg.compaction = { async: body.compaction.async === true };
  }
  if (body.experimental !== undefined && body.experimental !== null) {
    if (!isObj(body.experimental)) throw invalid("`experimental` must be an object.", p("experimental"));
    cfg.experimental = { time_awareness: body.experimental.time_awareness === true };
  }
  if (body.tools !== undefined) {
    const normalized = normalizeTools(body.tools ?? [], env, p("tools"));
    cfg.tools = normalized.tools;
    secrets = normalized.secrets;
  }
  return { config: cfg, secrets };
}

function normalizeTools(raw: unknown, env: WebhookUrlEnv, param: string): { tools: Json[]; secrets: McpSecrets } {
  if (!Array.isArray(raw)) throw invalid("`tools` must be an array.", param);
  if (raw.length > MAX_TOOLS) throw invalid(`At most ${MAX_TOOLS} tools.`, param);
  const tools: Json[] = [];
  const secrets: McpSecrets = {};
  const names = new Set<string>();
  const seenTypes = new Set<string>();
  raw.forEach((t, i) => {
    const at = `${param}[${i}]`;
    if (!isObj(t) || typeof t.type !== "string") throw invalid("Each tool needs a `type`.", at);
    switch (t.type) {
      case "function": {
        if (typeof t.name !== "string" || !NAME_RE.test(t.name)) throw invalid("Function names are 1-64 characters of [A-Za-z0-9_-].", `${at}.name`);
        if (names.has(t.name)) throw invalid(`Duplicate tool name '${t.name}'.`, `${at}.name`);
        names.add(t.name);
        if (t.description !== undefined && (typeof t.description !== "string" || t.description.length > 8192)) {
          throw invalid("`description` must be a string of at most 8192 characters.", `${at}.description`);
        }
        if (!isObj(t.parameters) || JSON.stringify(t.parameters).length > 64_000) {
          throw invalid("`parameters` must be a JSON Schema object of at most 64 KB.", `${at}.parameters`);
        }
        tools.push({
          type: "function",
          name: t.name,
          description: (t.description as string | undefined) ?? "",
          parameters: t.parameters,
          defer_loading: t.defer_loading === true,
          ...(t.async !== undefined ? { async: t.async === true } : {}),
        });
        return;
      }
      case "tool_search":
      case "programmatic_tool_calling": {
        if (seenTypes.has(t.type)) throw invalid(`Only one ${t.type} tool.`, at);
        seenTypes.add(t.type);
        tools.push(t.type === "tool_search" ? { type: "tool_search" } : { type: "programmatic_tool_calling", enabled: t.enabled !== false });
        return;
      }
      case "web_search": {
        if (seenTypes.has(t.type)) throw invalid("Only one web_search tool.", at);
        seenTypes.add(t.type);
        const allowedDomains = normalizeSearchDomains(t.allowed_domains, `${at}.allowed_domains`);
        const mode = t.mode ?? "live";
        if (mode !== "disabled" && mode !== "cached" && mode !== "live") throw invalid("Unknown web_search `mode`.", `${at}.mode`);
        if (t.location !== undefined && t.location !== null && !isObj(t.location)) throw invalid("`location` must be an object.", `${at}.location`);
        const loc = isObj(t.location) ? t.location : null;
        if (loc) {
          // Validated now that it is applied (`webToolsFor`): a two-letter country code and an IANA time zone.
          if (typeof loc.country === "string" && !/^[A-Za-z]{2}$/.test(loc.country)) {
            throw invalid("`location.country` is a two-letter ISO country code, such as `US`.", `${at}.location.country`);
          }
          if (typeof loc.timezone === "string" && !validTimeZone(loc.timezone)) {
            throw invalid("`location.timezone` is an IANA time zone, such as `America/Los_Angeles`.", `${at}.location.timezone`);
          }
        }
        tools.push({
          type: "web_search",
          allowed_domains: allowedDomains,
          context_size: t.context_size === "low" || t.context_size === "high" ? t.context_size : "medium",
          location: loc
            ? { city: str(loc.city), country: str(loc.country), region: str(loc.region), timezone: str(loc.timezone) }
            : null,
          mode,
        });
        return;
      }
      case "mcp": {
        const label = t.server_label;
        if (typeof label !== "string" || !NAME_RE.test(label)) throw invalid("`server_label` is 1-64 characters of [A-Za-z0-9_-].", `${at}.server_label`);
        if (names.has(`mcp:${label}`)) throw invalid(`Duplicate MCP server_label '${label}'.`, `${at}.server_label`);
        names.add(`mcp:${label}`);
        // A vault credential: checked against the session's vaults when a session uses this tool (`compat/openai/vaults.ts`).
        if (t.credential_id !== undefined && t.credential_id !== null && (typeof t.credential_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(t.credential_id))) {
          throw invalid("`credential_id` must be a vault credential id.", `${at}.credential_id`);
        }
        if (t.connection_origin === "environment") throw unsupported("MCP connection_origin 'environment'", `${at}.connection_origin`);
        const tr = t.transport;
        if (!isObj(tr)) throw invalid("`transport` is required.", `${at}.transport`);
        if (tr.type === "stdio") throw unsupported("stdio MCP servers (use an HTTP MCP server)", `${at}.transport`);
        if (tr.type !== "http") throw invalid("`transport.type` must be http.", `${at}.transport.type`);
        let url: URL;
        try {
          url = assertSafeWebhookUrl(tr.server_url, env);
        } catch (e) {
          throw invalid(`\`server_url\` is not allowed: ${e instanceof Error ? e.message : "invalid URL"}.`, `${at}.transport.server_url`);
        }
        const headers: Record<string, string> = {};
        if (tr.headers !== undefined && tr.headers !== null) {
          if (!isObj(tr.headers)) throw invalid("`headers` must be an object of strings.", `${at}.transport.headers`);
          const entries = Object.entries(tr.headers);
          if (entries.length > 32) throw invalid("At most 32 headers.", `${at}.transport.headers`);
          for (const [k, v] of entries) {
            if (!/^[A-Za-z0-9-]{1,128}$/.test(k) || typeof v !== "string" || v.length > 8192 || /[\r\n]/.test(v)) {
              throw invalid("Header names are tokens and values strings of at most 8192 characters.", `${at}.transport.headers`);
            }
            headers[k] = v;
          }
        }
        if (tr.authorization !== undefined && tr.authorization !== null) {
          if (typeof tr.authorization !== "string" || tr.authorization.length > 8192 || /[\r\n]/.test(tr.authorization)) {
            throw invalid("`authorization` must be a string.", `${at}.transport.authorization`);
          }
          headers.Authorization = /^bearer\s/i.test(tr.authorization) ? tr.authorization : `Bearer ${tr.authorization}`;
        }
        const allowed = t.allowed_tools;
        if (allowed !== undefined && allowed !== null && (!Array.isArray(allowed) || allowed.length > 256 || allowed.some((a) => typeof a !== "string" || a.length > 128))) {
          throw invalid("`allowed_tools` must be an array of tool names.", `${at}.allowed_tools`);
        }
        const meta = isObj(t.request_metadata) ? t.request_metadata : {};
        if (JSON.stringify(meta).length > 4096) throw invalid("`request_metadata` is at most 4 KB.", `${at}.request_metadata`);
        if (Object.keys(headers).length > 0) secrets[label] = headers;
        tools.push({
          type: "mcp",
          server_label: label,
          transport: { type: "http", server_url: url.toString(), headers: redactHeaders(headers) },
          allowed_tools: (allowed as string[] | null | undefined) ?? null,
          connection_origin: "service",
          credential_id: (t.credential_id as string | null | undefined) ?? null,
          request_metadata: meta,
          required: t.required === true,
        });
        return;
      }
      case "memory": {
        const storeId = t.store_id;
        if (typeof storeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) {
          throw invalid("`store_id` must be a memory store id.", `${at}.store_id`);
        }
        if (names.has(`memory:${storeId}`)) throw invalid(`Duplicate memory store '${storeId}'.`, `${at}.store_id`);
        names.add(`memory:${storeId}`);
        tools.push({ type: "memory", store_id: storeId });
        return;
      }
      case "history": {
        const storeId = t.store_id;
        if (typeof storeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) {
          throw invalid("`store_id` must be a history store id.", `${at}.store_id`);
        }
        if (names.has(`history:${storeId}`)) throw invalid(`Duplicate history store '${storeId}'.`, `${at}.store_id`);
        names.add(`history:${storeId}`);
        tools.push({ type: "history", store_id: storeId });
        return;
      }
      case "computer_use":
        throw unsupported("The computer_use tool", at);
      case "automations":
        throw unsupported("The automations tool (create automations through the API)", at);
      default:
        throw invalid(`Unknown tool type '${String(t.type)}'.`, `${at}.type`);
    }
  });
  return { tools, secrets };
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** At most this many `web_search.allowed_domains`, as the Responses API's web search filters take. */
export const MAX_SEARCH_DOMAINS = 100;

/**
 * `web_search.allowed_domains`, as OpenAI's web search reads them: a domain without the `http://` or `https://` prefix
 * (a prefix and one trailing `/` are accepted and removed), covering its subdomains. `null` or `[]`: unrestricted.
 * Paths, ports, wildcards and IP addresses are refused (`domainEntryProblem`). Returned as stored: lowercased, unique.
 */
function normalizeSearchDomains(raw: unknown, param: string): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw invalid("`allowed_domains` must be an array of domains.", param);
  if (raw.length === 0) return null;
  if (raw.length > MAX_SEARCH_DOMAINS) throw invalid(`\`allowed_domains\` holds at most ${MAX_SEARCH_DOMAINS} domains.`, param);
  const out: string[] = [];
  raw.forEach((d, i) => {
    const bare = typeof d === "string" ? d.trim().replace(/^https?:\/\//i, "") : d;
    const problem = domainEntryProblem(bare, false);
    if (problem) throw invalid(`\`allowed_domains[${i}]\`: ${problem}.`, param);
    const host = canonicalDomain(bare as string);
    if (!out.includes(host)) out.push(host);
  });
  return out;
}

/**
 * The camelRun `webTools` of an agent's `web_search` tool. Its `allowed_domains` limit the search results and the pages
 * the agent opens (camelRun's `web_fetch` is the tool's open_page), and `location` localizes the search.
 */
export function webToolsFor(t: Json): WebToolsPolicy | null {
  const domains = Array.isArray(t.allowed_domains) && t.allowed_domains.length > 0 ? [...(t.allowed_domains as string[])].sort() : null;
  const loc = isObj(t.location) ? t.location : null;
  const userLocation = loc
    ? pickUserLocation({ ...loc, ...(typeof loc.country === "string" ? { country: loc.country.toUpperCase() } : {}) })
    : undefined;
  if (!domains && !userLocation) return null;
  return {
    search: { ...(domains ? { allowedDomains: domains } : {}), ...(userLocation ? { userLocation } : {}) },
    ...(domains ? { fetch: { allowedDomains: domains } } : {}),
  };
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(headers).map((k) => [k, "[redacted]"]));
}

// ---- Environments ----

export type EnvironmentResource = Json & { type: "none" | "openai_hosted" };

/**
 * An `openai_hosted` environment's `network` → camelRun's network policy (`lib/network-policy.ts`), the one native
 * `/v2` agents and the Managed Agents facade enforce:
 *
 * - `enabled` (or no `network`): unrestricted, no policy.
 * - `disabled`: no hosts. The sandbox reaches nothing, and `web_search`/`web_fetch` return nothing.
 * - `restricted` with `allowed_domains`: those hosts only (an exact name, or `*.example.com` for its subdomains).
 *   `restricted` with no lists allows no host.
 *
 * - `restricted` with `blocked_domains`: every host but those exact names (OpenAI: a nonempty list needs
 *   `access: restricted`, cannot be combined with nonempty `allowed_domains`, and takes no wildcard; at most 100). The
 *   sandbox's HTTP and HTTPS go through the egress gateway, which refuses those hosts; `web_fetch` and `web_search`
 *   leave them out too. Shown back as `blocked_domains` only when set, so other environments keep their shape.
 *
 * OpenAI's environment has no package-manager switch, so package registries are not added.
 */
export function normalizeEnvironmentNetwork(raw: unknown, param: string): { access: "enabled" | "disabled" | "restricted"; allowed_domains: string[]; blocked_domains?: string[] } {
  if (raw === undefined || raw === null) return { access: "enabled", allowed_domains: [] };
  if (!isObj(raw)) throw invalid("`network` must be an object.", param);
  const access = raw.access ?? "enabled";
  if (access !== "enabled" && access !== "disabled" && access !== "restricted") {
    throw invalid("`network.access` must be enabled, disabled or restricted.", `${param}.access`);
  }
  const list = (v: unknown, field: string): unknown[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw invalid(`\`network.${field}\` must be an array of domains.`, `${param}.${field}`);
    return v;
  };
  const allowed = list(raw.allowed_domains, "allowed_domains");
  const blocked = list(raw.blocked_domains, "blocked_domains");
  if (blocked.length > 0) {
    if (access !== "restricted") throw invalid("`network.blocked_domains` needs `access: restricted`.", `${param}.blocked_domains`);
    if (allowed.length > 0) {
      throw invalid("`network.blocked_domains` cannot be combined with nonempty `network.allowed_domains`.", `${param}.blocked_domains`);
    }
    if (blocked.length > MAX_BLOCKED_HOSTS) {
      throw invalid(`\`network.blocked_domains\` holds at most ${MAX_BLOCKED_HOSTS} domains.`, `${param}.blocked_domains`);
    }
    const hosts: string[] = [];
    blocked.forEach((h, i) => {
      const host = normalizeExactHost(h);
      if (!host) {
        throw invalid(
          `\`network.blocked_domains[${i}]\`: '${String(h).slice(0, 100)}' is not a domain (use 'example.com'; no wildcard, scheme, port, path or IP address).`,
          `${param}.blocked_domains`,
        );
      }
      if (!hosts.includes(host)) hosts.push(host);
    });
    return { access, allowed_domains: [], blocked_domains: hosts };
  }
  if (access !== "restricted" && allowed.length > 0) {
    throw invalid("`network.allowed_domains` needs `access: restricted`.", `${param}.allowed_domains`);
  }
  if (allowed.length > MAX_ALLOWED_HOSTS) {
    throw invalid(`\`network.allowed_domains\` holds at most ${MAX_ALLOWED_HOSTS} domains.`, `${param}.allowed_domains`);
  }
  const hosts: string[] = [];
  allowed.forEach((h, i) => {
    const host = normalizeHostPattern(h);
    if (!host) {
      throw invalid(
        `\`network.allowed_domains[${i}]\`: '${String(h).slice(0, 100)}' is not a domain (use 'example.com' or '*.example.com'; no scheme, port, path or IP address).`,
        `${param}.allowed_domains`,
      );
    }
    if (!hosts.includes(host)) hosts.push(host);
  });
  return { access, allowed_domains: hosts };
}

/** The camelRun network policy of an environment (null: unrestricted). */
export function environmentNetworkPolicy(env: EnvironmentResource | { type: "none" }): NetworkPolicy | null {
  if (env.type !== "openai_hosted") return null;
  const net = (env.network ?? { access: "enabled" }) as Json;
  if (net.access === "enabled") return null;
  // A stored denylist: every host but its blocked ones.
  if (net.access === "restricted" && Array.isArray(net.blocked_domains) && net.blocked_domains.length > 0) {
    return { allowedHosts: [], blockedHosts: [...(net.blocked_domains as string[])].sort() };
  }
  // Anything but `enabled`, including a value this version does not know, allows no more than its list.
  return { allowedHosts: net.access === "restricted" && Array.isArray(net.allowed_domains) ? (net.allowed_domains as string[]) : [] };
}

/** At most this many inline environment files per session. */
export const MAX_ENVIRONMENT_FILES = 100;
const WORKSPACE = "/workspace/";

/**
 * An environment file to write: its repo path (below `/workspace`) and either its base64 data (`inline`) or the id of
 * the uploaded file whose bytes it copies (`file_id`, read from the Files API storage when the session is created).
 */
export type EnvironmentFilePut = { path: string; base64: string } | { path: string; fileId: string };

/**
 * `environment.files` of a session's inline `openai_hosted` environment: `{ type: "inline", path, data }` files,
 * written into the session's workspace (`/workspace` is the root of the session's camelRun repository) before its
 * first turn. Returns the files as the session shows them (`{ id, path, size_bytes, type }`, no data) and the writes.
 * A `{ type: "file_id", file_id, path }` file copies a file uploaded to `POST /files`; it is shown with its `file_id`,
 * and its `size_bytes` is 0 here until the routes read the file (`resolveEnvironmentFileIds`).
 */
export function parseEnvironmentFiles(raw: unknown, param: string): { files: Json[]; puts: EnvironmentFilePut[] } {
  if (raw === undefined || raw === null) return { files: [], puts: [] };
  if (!Array.isArray(raw)) throw invalid("`files` must be an array.", param);
  if (raw.length > MAX_ENVIRONMENT_FILES) throw invalid(`\`files\` holds at most ${MAX_ENVIRONMENT_FILES} files.`, param);
  const files: Json[] = [];
  const puts: EnvironmentFilePut[] = [];
  const seen = new Set<string>();
  raw.forEach((f, i) => {
    const one = parseEnvironmentFile(f, `${param}[${i}]`);
    if (seen.has(one.put.path)) throw invalid(`Two files have the path ${one.file.path}.`, `${param}[${i}].path`);
    seen.add(one.put.path);
    files.push(one.file);
    puts.push(one.put);
  });
  return { files, puts };
}

/**
 * One environment file (`{ type: "inline", path, data }` or `{ type: "file_id", path, file_id }`): as a session shows
 * it, and the write. `at` prefixes the parameter names of errors (`environment.files[0]`); `null` names the fields
 * themselves (`path`, `data`, `file_id`), as `POST /agents/environments/{id}/files` does.
 */
export function parseEnvironmentFile(f: unknown, at: string | null): { file: Json; put: EnvironmentFilePut } {
  const name = (field: string) => (at ? `${at}.${field}` : field);
  if (!isObj(f)) throw invalid("Each file is `{ type: 'inline', path, data }` or `{ type: 'file_id', path, file_id }`.", at);
  if (f.type !== "inline" && f.type !== "file_id") throw invalid("`type` must be inline or file_id.", name("type"));
  const path = f.path;
  if (typeof path !== "string" || !path.startsWith(WORKSPACE) || path.length > 1024) {
    throw invalid("`path` must be an absolute path inside /workspace, such as /workspace/data/input.csv.", name("path"));
  }
  const rel = path.slice(WORKSPACE.length);
  const parts = rel.split("/");
  if (!rel || parts.some((s) => s === "" || s === "." || s === ".." || /[\\\u0000-\u001f]/.test(s))) {
    throw invalid("`path` must name a file below /workspace, without '.', '..', empty segments, backslashes or control characters.", name("path"));
  }
  if (parts[0] === ".git" || rel.startsWith(UPLOAD_PATH_PREFIX)) throw invalid("`path` is reserved.", name("path"));
  if (f.type === "file_id") {
    if (f.data !== undefined) throw invalid("A file of type file_id takes `file_id`, not `data`.", name("data"));
    if (typeof f.file_id !== "string" || !/^file-[A-Za-z0-9_-]{1,128}$/.test(f.file_id)) {
      throw invalid("`file_id` must be the id of a file uploaded to the Files API (file-...).", name("file_id"));
    }
    return { file: { id: `file_${fileIdOf(rel)}`, file_id: f.file_id, path, size_bytes: 0, type: "file_id" }, put: { path: rel, fileId: f.file_id } };
  }
  if (f.file_id !== undefined) throw invalid("A file of type inline takes `data`, not `file_id`.", name("file_id"));
  const data = f.data;
  if (typeof data !== "string" || (data !== "" && !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) || data.length % 4 !== 0) {
    throw invalid("`data` must be standard base64.", name("data"));
  }
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { file: { id: `file_${fileIdOf(rel)}`, path, size_bytes: (data.length / 4) * 3 - pad, type: "inline" }, put: { path: rel, base64: data } };
}

/** A stable id for an inline file (its path in the session), 24 hex characters. */
function fileIdOf(rel: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  let c = 0x2545f491;
  for (let i = 0; i < rel.length; i++) {
    const ch = rel.charCodeAt(i);
    a = Math.imul(a ^ ch, 0x01000193) >>> 0;
    b = Math.imul(b ^ ch, 0x5bd1e995) >>> 0;
    c = Math.imul(c ^ ch, 0x27d4eb2f) >>> 0;
  }
  return [a, b, c].map((n) => n.toString(16).padStart(8, "0")).join("");
}

/**
 * Validates an `openai_hosted` environment's parameters (session `environment` or `POST /agents/environments`).
 * `files` (inline) are accepted only where `allowFiles` says so: a session's inline environment.
 */
export function normalizeHostedEnvironment(raw: Json, id: string, param: string, opts: { allowFiles?: boolean } = {}): EnvironmentResource {
  const inline = opts.allowFiles ? parseEnvironmentFiles(raw.files, `${param}.files`).files : [];
  for (const field of ["files", "plugins", "skills", "capability_directories"] as const) {
    if (field === "files" && opts.allowFiles) continue;
    const v = raw[field];
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && !(isObj(v) && Object.keys(v).length === 0)) {
      throw unsupported(`environment.${field}`, `${param}.${field}`);
    }
  }
  if (raw.environment_template_id !== undefined) throw unsupported("Environment templates", `${param}.environment_template_id`);
  if (isObj(raw.desktop) && raw.desktop.enabled === true) throw unsupported("environment.desktop", `${param}.desktop`);
  const network = normalizeEnvironmentNetwork(raw.network, `${param}.network`);
  if (raw.container_size !== undefined && raw.container_size !== null && raw.container_size !== "small" && raw.container_size !== "medium" && raw.container_size !== "large") {
    throw invalid("Unknown `container_size`.", `${param}.container_size`);
  }
  const packages = normalizeHostedPackages(raw.packages, `${param}.packages`);
  const setup_commands = normalizeSetupCommands(raw.setup_commands, `${param}.setup_commands`);
  const env = normalizeHostedEnv(raw.env, `${param}.env`);
  const resource: EnvironmentResource = {
    id,
    type: "openai_hosted",
    capability_directories: [],
    files: inline,
    network,
    packages,
    plugins: [],
    skills: [],
    container_size: (raw.container_size as string | undefined) ?? null,
    ...(setup_commands.length ? { setup_commands } : {}),
    ...(Object.keys(env).length ? { env } : {}),
  };
  // Validated as camelRun builds it: refused here, not at the first command.
  const sandbox = environmentSandbox(resource);
  const policy = environmentNetworkPolicy(resource);
  // System packages are not refused: their build reaches only the Debian mirror, whatever the network.
  // A denylist (`blocked_domains`) reaches the registries unless it blocks them.
  if (sandbox && policy && !isDenylist(policy) && installsPackages(sandbox)) {
    throw invalid(
      "Packages under `network.access: restricted` cannot be installed: camelRun's install reaches only the environment's allowed domains. Add the registries to `allowed_domains` or use `access: enabled`.",
      `${param}.packages`,
    );
  }
  return resource;
}

function strList(raw: unknown, param: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((p) => typeof p !== "string")) throw invalid("Expected an array of strings.", param);
  return raw as string[];
}

function normalizeHostedPackages(raw: unknown, param: string): Json {
  if (raw !== undefined && raw !== null && !isObj(raw)) throw invalid("`packages` must be an object.", param);
  const pk = (raw ?? {}) as Json;
  for (const k of Object.keys(pk)) if (!["npm", "python", "system"].includes(k)) throw invalid(`Unknown package list \`${k}\`.`, `${param}.${k}`);
  const system = strList(pk.system, `${param}.system`);
  try {
    normalizeSystemPackages(system, "packages.system");
  } catch (err) {
    throw invalid((err as Error).message, `${param}.system`);
  }
  return { npm: strList(pk.npm, `${param}.npm`), python: strList(pk.python, `${param}.python`), system };
}

function normalizeSetupCommands(raw: unknown, param: string): Json[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid("`setup_commands` must be an array.", param);
  return raw.map((c, i) => {
    if (!isObj(c) || typeof c.command !== "string") throw invalid("Each setup command is `{ command, cwd? }`.", `${param}[${i}]`);
    if (c.cwd !== undefined && c.cwd !== null && typeof c.cwd !== "string") throw invalid("`cwd` must be a string.", `${param}[${i}].cwd`);
    return { command: c.command, ...(typeof c.cwd === "string" ? { cwd: c.cwd } : {}) };
  });
}

/** OpenAI's own variable names (`OPENAI_*`) and camelRun's (`CAMELFS_*`, PATH and the environment's layout) are refused. */
function normalizeHostedEnv(raw: unknown, param: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw invalid("`env` must be an object of strings.", param);
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("OPENAI_") || !validEnvName(k)) throw invalid(`\`env.${k.slice(0, 100)}\` is a reserved or invalid variable name.`, `${param}.${k.slice(0, 100)}`);
    if (typeof v !== "string") throw invalid("Environment values are strings.", `${param}.${k}`);
  }
  return raw as Record<string, string>;
}

/** The camelRun sandbox environment of an `openai_hosted` environment (null: none; validated by normalizeSandboxEnvironment). */
export function environmentSandbox(env: EnvironmentResource | { type: "none" }): SandboxEnvironment | null {
  if (env.type !== "openai_hosted") return null;
  const pk = (env.packages ?? {}) as Json;
  try {
    return normalizeSandboxEnvironment({
      packages: {
        system: (pk.system as string[] | undefined) ?? [],
        pip: (pk.python as string[] | undefined) ?? [],
        npm: (pk.npm as string[] | undefined) ?? [],
      },
      setup: (env.setup_commands as Json[] | undefined) ?? [],
      env: (env.env as Record<string, string> | undefined) ?? {},
    }, "environment");
  } catch (err) {
    throw invalid((err as Error).message, "environment");
  }
}

export function environmentInfo(env: EnvironmentResource, status?: SandboxEnvStatus | null): Json {
  const state = !environmentSandbox(env) ? "ready" : status?.state === "ready" ? "ready" : status?.state === "failed" ? "failed" : "pending";
  return {
    id: env.id,
    object: "agent.environment",
    files: Array.isArray(env.files) ? env.files : [],
    plugins: [],
    skills: [],
    status: state,
    ...(state === "failed" && status?.error ? { last_error: { code: status.error.code, message: status.error.message, ...(status.error.logTail ? { log_tail: status.error.logTail } : {}) } } : {}),
    type: "openai_hosted",
  };
}

// ---- camelRun agent upsert ----

export interface CamelAgentBody extends Json {
  model: string;
  instructions: string;
  tools: Json[];
  mcpServers: McpServerSpec[];
  builtins: string[];
  network?: NetworkPolicy;
  webTools?: WebToolsPolicy | null;
  sandbox?: SandboxEnvironment & { instanceType?: VmSize };
  memoryStores?: Array<{ storeId: string; access: "read_write" }>;
  historyStores?: Array<{ storeId: string; access: "read_write" }>;
}

export function memoryStoreIdsFromTools(tools: readonly Json[]): string[] {
  const out: string[] = [];
  for (const t of tools) {
    if (t.type === "memory" && typeof t.store_id === "string" && t.store_id) out.push(t.store_id);
  }
  return out;
}

export function historyStoreIdsFromTools(tools: readonly Json[]): string[] {
  const out: string[] = [];
  for (const t of tools) {
    if (t.type === "history" && typeof t.store_id === "string" && t.store_id) out.push(t.store_id);
  }
  return out;
}

/**
 * OpenAI's hosted-container tiers as camelRun instance types (lib/vm-size.ts): the smallest supported named size with at
 * least the tier's vCPU. small (OpenAI: 1 vCPU, 1 GB) runs on standard-2 (1 vCPU, 6 GiB); medium (2 vCPU, 4 GB) on
 * standard-3 (2 vCPU, 8 GiB); large (4 vCPU, 16 GB) on standard-4 (4 vCPU, 12 GiB), 4 GiB short of OpenAI's. Keep the existing
 * price for large. Custom sizes require an explicit sandbox.instanceType on the native API.
 */
export const OPENAI_CONTAINER_INSTANCE_TYPES: Record<"small" | "medium" | "large", VmSize> = {
  small: "standard-2",
  medium: "standard-3",
  large: "standard-4",
};

export function containerSizeInstanceType(size: unknown): VmSize | null {
  return size === "small" || size === "medium" || size === "large" ? OPENAI_CONTAINER_INSTANCE_TYPES[size] : null;
}

// `max` passes through: OpenAI's GPT-6 Luna and Sol model pages list `reasoning.effort` none, low, medium, high, xhigh
// and max, and pi-ai's catalog sends `max` for them on azure, openai and openai-codex (`thinkingLevelMap.max: "max"`).
// A model without `max` is clamped by pi-ai to its nearest supported level (`clampThinkingLevel`), as on the native API.
const THINKING: Record<string, string> = { none: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

export function camelAgentBody(cfg: AgentConfigShape, secrets: McpSecrets, environment: EnvironmentResource): CamelAgentBody {
  const builtins = new Set<string>();
  if (environment.type === "openai_hosted") {
    builtins.add("files");
    builtins.add("bash");
  }
  const tools: Json[] = [];
  const mcpServers: McpServerSpec[] = [];
  const memoryStores: Array<{ storeId: string; access: "read_write" }> = [];
  const historyStores: Array<{ storeId: string; access: "read_write" }> = [];
  let webTools: WebToolsPolicy | null = null;
  for (const t of cfg.tools) {
    if (t.type === "function") {
      tools.push({
        name: t.name,
        description: t.description || `Function ${String(t.name)}`,
        parameters: t.parameters,
        client: true,
        ...(t.defer_loading === true ? { deferred: true } : {}),
      });
    } else if (t.type === "mcp") {
      const tr = t.transport as Json;
      const headers = secrets[t.server_label as string];
      mcpServers.push({
        name: t.server_label as string,
        url: tr.server_url as string,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
        ...(Array.isArray(t.allowed_tools) ? { allowTools: t.allowed_tools as string[] } : {}),
      });
    } else if (t.type === "memory" && typeof t.store_id === "string" && /^memstore_[A-Za-z0-9]{1,64}$/.test(t.store_id)) {
      memoryStores.push({ storeId: t.store_id, access: "read_write" });
    } else if (t.type === "history" && typeof t.store_id === "string" && /^hist_[A-Za-z0-9]{1,64}$/.test(t.store_id)) {
      historyStores.push({ storeId: t.store_id, access: "read_write" });
    } else if (t.type === "web_search" && t.mode !== "disabled") {
      builtins.add("web_search");
      builtins.add("web_fetch");
      webTools = webToolsFor(t);
    } else if (t.type === "tool_search") {
      builtins.add("tool_search");
    } else if (t.type === "programmatic_tool_calling" && t.enabled !== false) {
      builtins.add("codemode");
    }
  }
  if (cfg.multi_agent.enabled) builtins.add("delegate");
  // OpenAI session subagents share the session branch so `/workspace/outputs/` artifact publishing sees child writes.
  const delegate = cfg.multi_agent.enabled
    ? {
        defaultBranch: "shared" as const,
        ...(typeof cfg.multi_agent.max_concurrent_subagents === "number"
          ? { maxParallel: cfg.multi_agent.max_concurrent_subagents }
          : {}),
      }
    : undefined;
  const effort = cfg.reasoning.effort;
  const network = environmentNetworkPolicy(environment);
  const sandbox = environmentSandbox(environment);
  // The tier's instance type (routes.ts `withContainerSize`); none: camelRun's default (standard-2).
  const instanceType = environment.type === "openai_hosted" ? containerSizeInstanceType(environment.container_size) : null;
  return {
    ...(sandbox || instanceType ? { sandbox: { ...sandbox, ...(instanceType ? { instanceType } : {}) } } : {}),
    model: camelModel(cfg.model),
    instructions: cfg.instructions ?? "",
    tools,
    mcpServers,
    builtins: [...builtins],
    ...(delegate ? { delegate } : {}),
    ...(effort ? { thinkingLevel: THINKING[effort] ?? "medium" } : {}),
    ...(network ? { network } : {}),
    ...(memoryStores.length > 0 ? { memoryStores } : {}),
    ...(historyStores.length > 0 ? { historyStores } : {}),
    // Always sent: null clears lists an earlier agent update set.
    webTools,
  };
}

// ---- Input ----

/**
 * An `input_image` of a message: inline (a `data:` URL), an https URL the facade fetches, or a file uploaded to the
 * Files API (`file_id`, as the Responses API's `input_image` takes it).
 */
export type InputImage =
  | { type: "base64"; mediaType: string; data: string }
  | { type: "url"; url: string }
  | { type: "file"; fileId: string; param: string };

/** At most this many images per input (camelRun's per-run attachment limit). */
export const MAX_INPUT_IMAGES = 20;

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

/** One `input_image` part → where its bytes come from: `image_url` (a data: or https URL) or `file_id`, not both. */
function inputImage(c: Json, param: string): InputImage {
  const hasFile = c.file_id !== undefined && c.file_id !== null;
  const hasUrl = c.image_url !== undefined && c.image_url !== null;
  if (hasFile && hasUrl) throw invalid("Pass `image_url` or `file_id`, not both.", `${param}.file_id`);
  if (c.detail !== undefined && c.detail !== null && !["auto", "low", "high", "original"].includes(String(c.detail))) {
    throw invalid("`detail` must be auto, low, high or original.", `${param}.detail`);
  }
  if (hasFile) {
    if (typeof c.file_id !== "string" || !/^file-[A-Za-z0-9_-]{1,128}$/.test(c.file_id)) {
      throw invalid("`file_id` must be the id of a file uploaded to the Files API (file-...).", `${param}.file_id`);
    }
    return { type: "file", fileId: c.file_id, param: `${param}.file_id` };
  }
  const url = c.image_url;
  if (typeof url !== "string" || !url) throw invalid("`image_url` (a data: URL with base64 PNG, JPEG, GIF or WebP, or an https URL) or `file_id` is required.", `${param}.image_url`);
  if (url.startsWith("data:")) {
    const m = DATA_URL_RE.exec(url);
    if (!m) throw invalid("`image_url` data URLs are `data:image/<png|jpeg|gif|webp>;base64,<data>`.", `${param}.image_url`);
    return { type: "base64", mediaType: m[1]!, data: m[2]! };
  }
  if (!/^https?:\/\//i.test(url)) throw invalid("`image_url` must be a data: URL or an https URL.", `${param}.image_url`);
  return { type: "url", url };
}

/**
 * `input` (a string, or user messages of `input_text` and `input_image` parts) → the turn's prompt text and its images.
 * `detail` is accepted and not used: camelRun fits each image to the model's limits itself.
 */
export function parseInput(raw: unknown, param: string): { prompt: string; images: InputImage[] } {
  if (typeof raw === "string") {
    if (!raw.trim()) throw invalid("`input` must not be empty.", param);
    if (raw.length > MAX_INPUT_CHARS) throw invalid(`\`input\` is at most ${MAX_INPUT_CHARS} characters.`, param);
    return { prompt: raw, images: [] };
  }
  if (!Array.isArray(raw) || raw.length === 0) throw invalid("`input` must be a string or a non-empty array of messages.", param);
  const parts: string[] = [];
  const images: InputImage[] = [];
  raw.forEach((m, i) => {
    if (!isObj(m) || (m.type !== undefined && m.type !== "message") || m.role !== "user" || !Array.isArray(m.content)) {
      throw invalid("Each input is `{ role: 'user', content: [...] }`.", `${param}[${i}]`);
    }
    m.content.forEach((c, j) => {
      const at = `${param}[${i}].content[${j}]`;
      if (!isObj(c)) throw invalid("Invalid content part.", at);
      if (c.type === "input_image") {
        images.push(inputImage(c, at));
        return;
      }
      if (c.type !== "input_text" || typeof c.text !== "string") throw invalid("Content parts are `input_text` or `input_image`.", at);
      parts.push(c.text);
    });
  });
  const text = parts.join("\n\n");
  if (!text.trim() && images.length === 0) throw invalid("`input` must not be empty.", param);
  if (text.length > MAX_INPUT_CHARS) throw invalid(`\`input\` is at most ${MAX_INPUT_CHARS} characters.`, param);
  if (images.length > MAX_INPUT_IMAGES) throw invalid(`An input carries at most ${MAX_INPUT_IMAGES} images.`, param);
  return { prompt: text, images };
}

/**
 * A function result (`agent.session.input.tool_result`): either the answer camelRun gives the model as it is (`answer`:
 * text, or `{ is_error, error }`), or text and `input_image`s (`AgentFunctionCallOutputParam` is a string or an array
 * of `input_text` and `input_image` parts) whose bytes the routes read and check before answering.
 */
export type ToolOutput = { answer: unknown } | { text: string; images: InputImage[] };

export function parseToolOutput(ev: Json, param = "events[].output"): ToolOutput {
  if (ev.success === false) {
    const err = typeof ev.error === "string" && ev.error ? ev.error : "The function failed.";
    return { answer: { is_error: true, error: err.slice(0, 16_000) } };
  }
  const out = ev.output;
  if (out === undefined || out === null) return { answer: "" };
  if (typeof out === "string") {
    if (out.length > MAX_TOOL_OUTPUT_CHARS) throw invalid(`A tool output is at most ${MAX_TOOL_OUTPUT_CHARS} characters.`, param);
    return { answer: out };
  }
  if (!Array.isArray(out)) throw invalid("`output` must be a string or an array of input_text and input_image parts.", param);
  const parts: string[] = [];
  const images: InputImage[] = [];
  out.forEach((c, i) => {
    if (!isObj(c)) throw invalid("Invalid output part.", `${param}[${i}]`);
    if (c.type === "input_text" && typeof c.text === "string") parts.push(c.text);
    else if (c.type === "input_image") images.push(inputImage(c, `${param}[${i}]`));
    else throw invalid("Output parts are input_text or input_image.", `${param}[${i}]`);
  });
  const text = parts.join("\n");
  if (text.length > MAX_TOOL_OUTPUT_CHARS) throw invalid(`A tool output is at most ${MAX_TOOL_OUTPUT_CHARS} characters.`, param);
  if (images.length > MAX_INPUT_IMAGES) throw invalid(`A tool output carries at most ${MAX_INPUT_IMAGES} images.`, param);
  return images.length > 0 ? { text, images } : { answer: text };
}

/** The repo path (on `UPLOAD_REF`) of the n-th image a function call's output carried. */
export function toolOutputImagePath(callId: string, index: number, contentType: string): string {
  const safe = callId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "call";
  return `${UPLOAD_PATH_PREFIX}tool-output/${safe}/${index}.${IMAGE_EXT[contentType] ?? "img"}`;
}

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

// ---- Usage, turns, required actions ----

export function tokenUsage(u: Partial<RunUsage> | null | undefined): Json {
  const input = u?.inputTokens ?? 0;
  const output = u?.outputTokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: u?.cacheReadTokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + output,
  };
}

export function sumUsage(runs: RunRecord[]): Json | null {
  if (runs.length === 0) return null;
  const total: RunUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, vmMs: 0 };
  for (const r of runs) {
    total.inputTokens += r.usage?.inputTokens ?? 0;
    total.outputTokens += r.usage?.outputTokens ?? 0;
    total.cacheReadTokens! += r.usage?.cacheReadTokens ?? 0;
  }
  return tokenUsage(total);
}

const TURN_STATUS: Record<string, string> = {
  queued: "queued",
  running: "in_progress",
  input_required: "waiting",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

export function isTerminalTurn(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

const ERROR_CODES: Record<string, string> = {
  insufficient_credits: "credit_balance_exhausted",
  run_spend_limit_exceeded: "session_budget_exceeded",
  spend_limit_exceeded: "session_budget_exceeded",
  monthly_cap_exceeded: "organization_spend_limit_exceeded",
  model_price_unknown: "invalid_request",
  rate_limited: "rate_limit_exceeded",
  admission_queue_timeout: "rate_limit_exceeded",
  context_length_exceeded: "context_length_exceeded",
  // The model kept stopping at its output token limit with no answer (length-guard.ts); OpenAI's own name for that stop.
  max_output_tokens: "max_output_tokens",
  output_limit_exceeded: "max_output_tokens",
  runaway_output: "max_output_tokens",
  model_stream_stalled: "server_error",
  tool_loop_detected: "server_error",
  cancelled: "internal_error",
};

/** A `model_error` run's provider subtype (RunErrorShape.providerError) as the OpenAI error code. */
const PROVIDER_ERROR_CODES: Record<string, string> = {
  rate_limited: "rate_limit_exceeded",
  context_length: "context_length_exceeded",
  content_filter: "content_filter",
  model_not_found: "model_not_found",
  reasoning_required: "invalid_request",
  auth: "invalid_api_key",
};

export function turnFromRun(run: RunRecord, sessionId: string, agentId: string, subagentId: string | null = null): Json {
  const status = TURN_STATUS[run.status] ?? "in_progress";
  return {
    id: run.id,
    object: "agent.session.turn",
    agent_id: agentId,
    session_id: sessionId,
    status,
    created_at: nowSec(run.startedAt),
    started_at: run.status === "queued" ? null : nowSec(run.startedAt),
    completed_at: isTerminalTurn(status) && run.endedAt ? nowSec(run.endedAt) : null,
    error:
      run.status === "failed" && run.error
        ? {
            code:
              ERROR_CODES[run.error.code] ??
              (run.error.providerError ? PROVIDER_ERROR_CODES[run.error.providerError] : undefined) ??
              "server_error",
            message: run.error.message,
          }
        : null,
    subagent_id: subagentId,
    usage: tokenUsage(run.usage),
  };
}

/** A turn known only from history (imported, or older than the runs camelRun keeps a record of): completed. */
export function turnFromHistory(
  turnId: string,
  sessionId: string,
  agentId: string,
  createdMs: number,
  endedMs: number,
  subagentId: string | null = null,
): Json {
  return {
    id: turnId,
    object: "agent.session.turn",
    agent_id: agentId,
    session_id: sessionId,
    status: "completed",
    created_at: nowSec(createdMs),
    started_at: nowSec(createdMs),
    completed_at: nowSec(endedMs),
    error: null,
    subagent_id: subagentId,
    usage: null,
  };
}

// ---- Subagents and traces ----

/** A row of the session agent's `children` table (`AgentDO.listChildAgents`): one child it delegated to. */
export interface ChildAgentRow {
  id: string;
  childAgentId: string;
  childAgentKey: string;
  parentRunId: string | null;
  status: string;
  result: unknown;
}

/**
 * A delegated child agent as an `agent.session.subagent`. Its id is the delegate tool's handle (`sub_…`, what the
 * model names it by). camelRun keeps a child for the session's life, so it stays `active` (`closed_at: null`), as
 * OpenAI's subagents do between turns. `instructions` is its first task; `opened_at` the time that task was written.
 */
export function renderSubagent(row: ChildAgentRow, sessionId: string, parentAgentId: string, first: { text: string; at: number }): Json {
  return {
    id: row.id,
    object: "agent.session.subagent",
    closed_at: null,
    instructions: first.text ? outputText(first.text) : null,
    name: row.childAgentKey || null,
    opened_at: nowSec(first.at),
    parent_agent_id: parentAgentId,
    session_id: sessionId,
    status: "active",
  };
}

/** A delegated child's run as the trace shows it: its handle, and the run record (null when it is gone). */
export interface TraceChild {
  callId: string;
  subagentId: string;
  run: RunRecord | null;
}

type OtlpValue = { stringValue: string } | { intValue: string } | { boolValue: boolean };

function attr(key: string, value: string | number | boolean | null | undefined): { key: string; value: OtlpValue } | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (typeof value === "number") return { key, value: { intValue: String(Math.round(value)) } };
  return { key, value: { stringValue: value } };
}

/** 64 bits of FNV-1a over `s` and a salt, as 16 hex characters: trace and span ids derived from camelRun ids. */
function hex64(s: string, salt: number): string {
  let h1 = (0x811c9dc5 ^ salt) >>> 0;
  let h2 = (0x9747b28c ^ salt) >>> 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

const nanos = (ms: number) => `${Math.max(0, Math.round(ms))}000000`;

/**
 * One root turn's trace as OTLP JSON (an `ExportTraceServiceRequest`), built from what camelRun records: the run (the
 * agent span), each model response in its history (a generation span, from the message before it to the response),
 * each tool call (a tool span, from the call to its result) and, under a delegate call, the child's run (a subagent
 * agent span). Attributes follow OpenTelemetry's GenAI conventions (`gen_ai.*`) plus `openai.agents.agent_type`
 * (`root` or `subagent`). Only turns that ended are traced, as OpenAI publishes a trace once its turn ends.
 */
export function buildTrace(input: {
  run: RunRecord;
  history: HistoryMessage[];
  sessionId: string;
  agentId: string;
  model: string;
  children: TraceChild[];
  functionNames: Set<string>;
  mcpLabels: Set<string>;
}): Json {
  const { run } = input;
  const traceId = hex64(run.id, 1) + hex64(run.id, 2);
  const rootSpanId = hex64(`${run.id}:agent`, 3);
  const end = run.endedAt ?? run.startedAt;
  const status = (failed: boolean, message?: string) =>
    failed ? { code: 2, ...(message ? { message: message.slice(0, 1000) } : {}) } : { code: 1 };
  const span = (spanId: string, parent: string | null, name: string, startMs: number, endMs: number, attrs: Array<ReturnType<typeof attr>>, st: Json) => ({
    traceId,
    spanId,
    ...(parent ? { parentSpanId: parent } : {}),
    name,
    kind: 1,
    startTimeUnixNano: nanos(startMs),
    endTimeUnixNano: nanos(Math.max(startMs, endMs)),
    attributes: attrs.filter((a): a is NonNullable<typeof a> => a !== null),
    status: st,
  });
  const usageAttrs = (u: Partial<RunUsage> | null | undefined) => [
    attr("gen_ai.usage.input_tokens", u?.inputTokens ?? null),
    attr("gen_ai.usage.output_tokens", u?.outputTokens ?? null),
  ];
  const spans: Json[] = [
    span(rootSpanId, null, "agent", run.startedAt, end, [
      attr("gen_ai.operation.name", "invoke_agent"),
      attr("gen_ai.agent.id", input.agentId),
      attr("gen_ai.conversation.id", input.sessionId),
      attr("gen_ai.request.model", input.model),
      attr("openai.agents.agent_type", "root"),
      attr("openai.agents.turn_id", run.id),
      ...usageAttrs(run.usage),
    ], status(run.status !== "completed", run.error?.message ?? (run.status === "cancelled" ? "cancelled" : undefined))),
  ];
  const children = new Map(input.children.map((c) => [c.callId, c]));
  const toolSpans = new Map<string, { id: string; start: number; name: string }>();
  let prevAt = run.startedAt;
  for (const m of expandCodemodeMessages(input.history)) {
    if (m.runId !== run.id) continue;
    const c = m.content ?? {};
    if (m.role === "assistant") {
      const u = (c as unknown as { usage?: { input?: number; output?: number } }).usage;
      spans.push(span(hex64(`${run.id}:gen:${m.seq}`, 4), rootSpanId, "generation", prevAt, m.createdAt, [
        attr("gen_ai.operation.name", "chat"),
        attr("gen_ai.request.model", input.model),
        attr("gen_ai.usage.input_tokens", u?.input ?? null),
        attr("gen_ai.usage.output_tokens", u?.output ?? null),
      ], status((c as unknown as { stopReason?: unknown }).stopReason === "error")));
      for (const call of c.toolCalls ?? []) {
        toolSpans.set(call.id, { id: hex64(`${run.id}:tool:${call.id}`, 5), start: m.createdAt, name: call.name });
      }
    } else if (m.role === "tool" && c.toolCallId) {
      const t = toolSpans.get(c.toolCallId);
      if (t) {
        toolSpans.delete(c.toolCallId);
        const sep = t.name.indexOf("__");
        const kind = input.functionNames.has(t.name) ? "function" : sep > 0 && input.mcpLabels.has(t.name.slice(0, sep)) ? "mcp" : "builtin";
        spans.push(span(t.id, rootSpanId, "tool", t.start, m.createdAt, [
          attr("gen_ai.operation.name", "execute_tool"),
          attr("gen_ai.tool.name", kind === "mcp" ? t.name.slice(sep + 2) : t.name),
          attr("gen_ai.tool.call.id", c.toolCallId),
          attr("gen_ai.tool.type", kind),
          ...(kind === "mcp" ? [attr("mcp.server.label", t.name.slice(0, sep))] : []),
        ], status(c.isError === true)));
        const child = children.get(c.toolCallId);
        if (child?.run) {
          const r = child.run;
          spans.push(span(hex64(`${run.id}:sub:${child.subagentId}:${r.id}`, 6), t.id, "agent", r.startedAt, r.endedAt ?? m.createdAt, [
            attr("gen_ai.operation.name", "invoke_agent"),
            attr("gen_ai.agent.id", child.subagentId),
            attr("openai.agents.agent_type", "subagent"),
            attr("openai.agents.turn_id", r.id),
            ...usageAttrs(r.usage),
          ], status(r.status !== "completed", r.error?.message)));
        }
      }
    }
    prevAt = m.createdAt;
  }
  // A call the run ended without answering (cancelled, failed): its span ends with the run.
  for (const [callId, t] of toolSpans) {
    spans.push(span(t.id, rootSpanId, "tool", t.start, end, [attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", t.name), attr("gen_ai.tool.call.id", callId)], status(true, "no result")));
  }
  return {
    id: run.id,
    object: "agent.session.trace",
    created_at: nowSec(run.startedAt),
    session_id: input.sessionId,
    otlp: {
      resourceSpans: [
        {
          resource: { attributes: [attr("service.name", "camelrun"), attr("gen_ai.system", "camelrun")] },
          scopeSpans: [{ scope: { name: "camelrun.openai-agents-compat" }, spans }],
        },
      ],
    },
  };
}

export interface PendingInput {
  id: string;
  runId: string;
  toolCallId: string;
  kind: string;
  prompt: Json;
}

export function requiredActions(pending: PendingInput[]): Json[] {
  const out: Json[] = [];
  for (const p of pending) {
    if (p.prompt.clientTool === true && typeof p.prompt.tool === "string") {
      out.push({ type: "function_call", call_id: p.toolCallId, name: p.prompt.tool, arguments: p.prompt.args ?? {}, turn_id: p.runId });
    }
  }
  return out;
}

// ---- Items ----

export interface HistoryMessage {
  seq: number;
  runId: string | null;
  role: string;
  content: {
    text?: string;
    /** Run attachments (`StoredRunFile`): the images a user message carried. */
    files?: Array<{ path?: string; commit?: string; contentType?: string }>;
    /** Set by the routes: the `image_url` of each uploaded image (`UPLOAD_PATH_PREFIX`), read back from the workspace. */
    imageUrls?: Record<string, string>;
    /** A tool result's images (their types only; the bytes are not in history). */
    toolImages?: Array<{ contentType?: string }>;
    /** Set by the routes: the `image_url` of each image a function output carried (`toolOutputImagePath`). */
    toolImageUrls?: string[];
    toolCalls?: Array<{ id: string; name: string; argumentsJson?: string; args?: Record<string, unknown>; nestedCalls?: NestedToolCallRecord[] }>;
    toolCallId?: string;
    toolName?: string;
    nestedCalls?: NestedToolCallRecord[];
    isError?: boolean;
    meta?: Json;
  };
  createdAt: number;
}

export interface BuiltItem {
  item: Json;
  turnId: string;
  outputIndex: number;
  createdAt: number;
}

/** The repo path prefix of the images an `input_image` carried (routes.ts writes them on `UPLOAD_REF`). */
export const UPLOAD_PATH_PREFIX = ".oai-uploads/";
/** The session lineage ref that holds `input_image` uploads (the workspace branch is untouched). */
export const UPLOAD_REF = "refs/oai/uploads";

/** The camelRun delegate builtin's tools (`createCamelRunDelegateExtension`) and the OpenAI item each one becomes. */
const DELEGATE_TOOLS: Record<string, string> = {
  delegate: "create_subagent_call",
  spawn_agent: "create_subagent_call",
  send_message: "send_subagent_input_call",
  wait_agent: "wait_for_subagents_call",
};

/** A delegate tool's JSON result (`textOutput` of the run record or child handle). */
function delegateResult(text: string): Json | null {
  try {
    const v = JSON.parse(text) as unknown;
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

function outputText(text: string): Json[] {
  return [{ type: "output_text", text }];
}

export interface ItemBuilderOptions {
  /** The id items name the session's root agent by (`agent_id`, `sender_agent_id`): the facade agent id. */
  rootAgentId?: string;
  /**
   * The session runs with `multi_agent.enabled` (the `delegate` builtin): its delegate tool calls become
   * `create_subagent_call`, `send_subagent_input_call`, `wait_for_subagents_call` and `agent_message` items.
   */
  delegation?: boolean;
  /** A run folded into another (a steer or a batched message) → the turn it belongs to (default: itself). */
  turnOf?: (runId: string) => string;
}

/**
 * Builds session items from camelRun history, one message at a time, so the event stream can use it incrementally.
 * Item ids are `item_<turn>_<n>`: the n-th item of its turn, the same whether built live or later from history.
 */
export class ItemBuilder {
  readonly items: BuiltItem[] = [];
  private readonly perTurn = new Map<string, number>();
  private readonly calls = new Map<string, BuiltItem>();
  /** Delegate calls by call id: their tool name and arguments, for the items their results add. */
  private readonly delegateCalls = new Map<string, { name: string; args: Json }>();
  /** Child agent ids and keys → the subagent (handle) id the API shows. */
  private readonly subagentIds = new Map<string, string>();
  private readonly seenUserSeqs = new Set<number>();
  private readonly seenAssistantTextSeqs = new Set<number>();
  private readonly completedCalls = new Set<string>();
  private readonly expandedCodemodeIds = new Set<string>();
  private readonly pendingCodemodeCalls = new Map<string, { id: string; name: string; args: unknown }>();
  private lastTurn: string | null = null;

  private readonly functionNames: Set<string>;
  private readonly mcpLabels: Set<string>;
  private readonly rootAgentId: string;
  private readonly delegation: boolean;

  /** A run folded into another (a steer or a batched message) → the turn it belongs to. */
  private readonly turnOf: (runId: string) => string;

  constructor(functionNames: Set<string>, mcpLabels: Set<string>, opts: ItemBuilderOptions = {}) {
    this.functionNames = functionNames;
    this.mcpLabels = mcpLabels;
    this.rootAgentId = opts.rootAgentId ?? "root";
    this.delegation = opts.delegation === true;
    this.turnOf = opts.turnOf ?? ((id) => id);
  }

  private subagentId(ref: unknown): string {
    const s = typeof ref === "string" ? ref : "";
    return this.subagentIds.get(s) ?? s;
  }

  /** The id the next item of `turnId` will get (the event stream names a message before it is committed). */
  nextId(turnId: string): { id: string; index: number } {
    const n = this.perTurn.get(turnId) ?? 0;
    return { id: `item_${turnKey(turnId)}_${n}`, index: n };
  }

  private next(turnId: string): { id: string; index: number } {
    const at = this.nextId(turnId);
    this.perTurn.set(turnId, at.index + 1);
    return at;
  }

  /** Adds one history message; returns the items it added and the call items it completed. */
  add(m: HistoryMessage): { added: BuiltItem[]; updated: BuiltItem[] } {
    const added: BuiltItem[] = [];
    const updated: BuiltItem[] = [];
    const runTurn = m.runId ? this.turnOf(m.runId) : null;
    const turnId = runTurn ?? this.lastTurn ?? `seq${m.seq}`;
    if (runTurn) this.lastTurn = runTurn;
    const push = (item: Json) => {
      const at = this.next(turnId);
      const built: BuiltItem = { item: { id: at.id, ...item, turn_id: turnId }, turnId, outputIndex: at.index, createdAt: m.createdAt };
      this.items.push(built);
      added.push(built);
      return built;
    };
    const c = m.content ?? {};
    if (m.role === "user") {
      if (!this.seenUserSeqs.has(m.seq)) {
        this.seenUserSeqs.add(m.seq);
        const content = userContent(c);
        if (content.length > 0) push({ type: "message", role: "user", content, phase: null, status: "completed" });
      }
    } else if (m.role === "assistant") {
      const calls = c.toolCalls ?? [];
      if (typeof c.text === "string" && c.text.trim() && !this.seenAssistantTextSeqs.has(m.seq)) {
        this.seenAssistantTextSeqs.add(m.seq);
        push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: c.text }],
          phase: calls.length > 0 ? "commentary" : "final_answer",
          status: "completed",
        });
      }
      for (const call of calls) {
        const args = call.args ?? safeJson(call.argumentsJson);
        if (call.name === "codemode") {
          const nested = Array.isArray(call.nestedCalls) ? call.nestedCalls : [];
          if (nested.length > 0) {
            this.pendingCodemodeCalls.delete(call.id);
            this.expandedCodemodeIds.add(call.id);
            for (const nc of nested) {
              this.emitCall(nc.id, nc.name, nc.args ?? {}, push);
              if (nc.status === "done") {
                this.completeCall(nc.id, nc.text ?? "", nc.isError === true, nc.toolImageUrls, push, updated);
              }
            }
          } else if (!this.calls.has(call.id) && !this.expandedCodemodeIds.has(call.id) && !this.pendingCodemodeCalls.has(call.id)) {
            this.pendingCodemodeCalls.set(call.id, { id: call.id, name: call.name, args });
          }
          continue;
        }
        this.emitCall(call.id, call.name, args, push);
      }
    } else if (m.role === "tool" && c.toolCallId) {
      if (this.expandedCodemodeIds.has(c.toolCallId)) {
        for (const nc of c.nestedCalls ?? []) {
          this.emitCall(nc.id, nc.name, nc.args ?? {}, push);
          if (nc.status === "done") {
            this.completeCall(nc.id, nc.text ?? "", nc.isError === true, nc.toolImageUrls, push, updated);
          }
        }
        return { added, updated };
      }
      if (
        c.toolName === "codemode" &&
        Array.isArray(c.nestedCalls) &&
        c.nestedCalls.length > 0 &&
        !this.calls.has(c.toolCallId)
      ) {
        this.pendingCodemodeCalls.delete(c.toolCallId);
        this.expandedCodemodeIds.add(c.toolCallId);
        for (const nc of c.nestedCalls) {
          this.emitCall(nc.id, nc.name, nc.args ?? {}, push);
          if (nc.status === "done") {
            this.completeCall(nc.id, nc.text ?? "", nc.isError === true, nc.toolImageUrls, push, updated);
          }
        }
        return { added, updated };
      }
      const pending = this.pendingCodemodeCalls.get(c.toolCallId);
      if (pending) {
        this.pendingCodemodeCalls.delete(c.toolCallId);
        this.emitCall(pending.id, pending.name, pending.args, push);
      }
      const text = typeof c.text === "string" ? c.text : "";
      const failed = c.isError === true;
      this.completeCall(c.toolCallId, text, failed, c.toolImageUrls, push, updated);
    }
    return { added, updated };
  }

  private emitCall(callId: string, name: string, args: unknown, push: (item: Json) => BuiltItem): void {
    if (this.calls.has(callId)) return;
    const built = push(this.callItem(callId, name, args));
    this.calls.set(callId, built);
    if (this.isDelegate(name)) this.delegateCalls.set(callId, { name, args: isObj(args) ? args : {} });
  }

  private completeCall(
    callId: string,
    text: string,
    failed: boolean,
    toolImageUrls: string[] | undefined,
    push: (item: Json) => BuiltItem,
    updated: BuiltItem[],
  ): void {
    if (this.completedCalls.has(callId)) return;
    const call = this.calls.get(callId);
    if (!call) return;
    this.completedCalls.add(callId);
    const delegated = this.delegateCalls.get(callId);
    if (delegated) {
      call.item.status = failed ? "failed" : "completed";
      updated.push(call);
      if (!failed) for (const item of this.delegateMessages(delegated.name, delegated.args, text)) push(item);
      return;
    }
    if (call.item.type === "function_call") {
      call.item.status = "completed";
      updated.push(call);
      push({
        type: "function_call_output",
        call_id: callId,
        output: failed ? null : functionOutput(text, toolImageUrls),
        error: failed ? text : null,
        status: failed ? "failed" : "completed",
      });
      return;
    }
    const item = call.item;
    if (item.type === "command_execution") {
      item.output = text;
      item.exit_code = failed ? 1 : 0;
    } else if (item.type !== "web_search_call") {
      item.output = failed ? null : text;
      item.error = failed ? text : null;
    }
    // A web search that fails (no provider configured, or every provider down) reads `failed`, as in OpenAI's API.
    item.status = failed ? "failed" : "completed";
    updated.push(call);
  }

  private isDelegate(name: string): boolean {
    return this.delegation && !this.functionNames.has(name) && DELEGATE_TOOLS[name] !== undefined;
  }

  /** The `agent_message` items a delegate tool's result stands for: the task sent, and the answer that came back. */
  private delegateMessages(name: string, args: Json, text: string): Json[] {
    const res = delegateResult(text);
    if (!res) return [];
    const root = this.rootAgentId;
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const answer = typeof res.text === "string" ? res.text : "";
    const msg = (sender: string, recipient: string, body: string): Json => ({
      type: "agent_message",
      content: outputText(body),
      recipient_agent_id: recipient,
      sender_agent_id: sender,
    });
    if (name === "delegate" || name === "spawn_agent") {
      const sub = typeof res.id === "string" ? res.id : "";
      if (!sub) return [];
      for (const k of [res.childAgentId, res.childKey]) if (typeof k === "string" && k) this.subagentIds.set(k, sub);
      const out = [msg(root, sub, prompt)];
      // `delegate` waits for the child: its result carries the answer. `spawn_agent` returns at once (`wait_agent` reads it).
      if (name === "delegate" && answer) out.push(msg(sub, root, answer));
      return out;
    }
    const sub = this.subagentId(args.childId);
    if (name === "send_message") return [msg(root, sub, prompt)];
    return answer ? [msg(sub, root, answer)] : [];
  }

  private callItem(callId: string, name: string, args: unknown): Json {
    if (this.functionNames.has(name)) {
      return { type: "function_call", call_id: callId, name, arguments: args ?? {}, status: "in_progress" };
    }
    if (this.isDelegate(name)) {
      const a = isObj(args) ? args : {};
      const root = this.rootAgentId;
      const prompt = typeof a.prompt === "string" ? a.prompt : "";
      if (name === "delegate" || name === "spawn_agent") {
        return {
          type: "create_subagent_call",
          agent_id: root,
          content: outputText(prompt),
          model: typeof a.model === "string" ? a.model : null,
          reasoning_effort: null,
          status: "in_progress",
        };
      }
      if (name === "send_message") {
        return { type: "send_subagent_input_call", content: outputText(prompt), recipient_agent_id: this.subagentId(a.childId), sender_agent_id: root, status: "in_progress" };
      }
      return { type: "wait_for_subagents_call", recipient_agent_ids: [this.subagentId(a.childId)], sender_agent_id: root, status: "in_progress" };
    }
    if (name === "bash") {
      const command = isObj(args) && typeof args.command === "string" ? args.command : JSON.stringify(args ?? {});
      return { type: "command_execution", command, cwd: null, duration_ms: null, exit_code: null, output: null, status: "in_progress" };
    }
    if (name === "web_search") {
      const query = isObj(args) && typeof args.query === "string" ? args.query : null;
      return { type: "web_search_call", action: { type: "search", query, queries: query ? [query] : null }, status: "in_progress" };
    }
    const sep = name.indexOf("__");
    if (sep > 0 && this.mcpLabels.has(name.slice(0, sep))) {
      return { type: "mcp_call", server_label: name.slice(0, sep), name: name.slice(sep + 2), arguments: args ?? {}, output: null, error: null, status: "in_progress" };
    }
    // A camelRun builtin (files, codemode, delegate, ...): shown as a call on the "camelrun" server.
    return { type: "mcp_call", server_label: "camelrun", name, arguments: args ?? {}, output: null, error: null, status: "in_progress" };
  }
}

/**
 * A function output with images → `input_text` and `input_image` parts, as the client sent them (text first). The
 * runtime added a line per image to the result text (`[image <w>×<h>]`, what a model that cannot see it reads); it
 * is taken out again. Without images the output is the text, as before.
 */
function functionOutput(text: string, imageUrls: string[] | undefined): string | Json[] {
  if (!imageUrls || imageUrls.length === 0) return text;
  const clean = text
    .split("\n")
    .filter((line) => !/^\[image \d+×\d+\]$/.test(line))
    .join("\n");
  return [...(clean ? [{ type: "input_text", text: clean }] : []), ...imageUrls.map((url) => ({ type: "input_image", image_url: url }))];
}

/**
 * A history user message → `input_text` and `input_image` parts. The line the runtime added to the prompt for each
 * uploaded image ("Workspace attachment ...") is taken out again, and the image comes back as its `image_url`.
 */
function userContent(c: HistoryMessage["content"]): Json[] {
  let text = typeof c.text === "string" ? c.text : "";
  const urls = c.imageUrls ?? {};
  const uploads = (c.files ?? [])
    .map((f) => (typeof f.path === "string" && f.path.startsWith(UPLOAD_PATH_PREFIX) && urls[f.path] ? f.path : null))
    .filter((p): p is string => p !== null);
  if (uploads.length > 0) {
    text = text
      .split("\n")
      .filter((line) => !uploads.some((p) => line.startsWith(`Workspace attachment ${JSON.stringify(p)} `)))
      .join("\n")
      .trim();
  }
  const out: Json[] = text ? [{ type: "input_text", text }] : [];
  for (const p of uploads) out.push({ type: "input_image", image_url: urls[p] });
  return out;
}

export function turnKey(turnId: string): string {
  return turnId.replace(/^run_/, "").replace(/[^A-Za-z0-9]/g, "");
}

function safeJson(s: string | undefined): unknown {
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export function toolNameSets(tools: Json[]): { functionNames: Set<string>; mcpLabels: Set<string> } {
  const functionNames = new Set<string>();
  const mcpLabels = new Set<string>();
  for (const t of tools) {
    if (t.type === "function" && typeof t.name === "string") functionNames.add(t.name);
    if (t.type === "mcp" && typeof t.server_label === "string") mcpLabels.add(t.server_label);
  }
  return { functionNames, mcpLabels };
}

/** Pages an in-memory list the way OpenAI cursor pages do (`after` is an object id). */
export function pageOf<T extends { id?: unknown }>(all: T[], opts: { after?: string | null; limit: number; order: "asc" | "desc" }) {
  const ordered = opts.order === "desc" ? [...all].reverse() : all;
  let start = 0;
  if (opts.after) {
    const i = ordered.findIndex((x) => x.id === opts.after);
    start = i < 0 ? ordered.length : i + 1;
  }
  const data = ordered.slice(start, start + opts.limit);
  return {
    object: "list",
    data,
    first_id: (data[0]?.id as string | undefined) ?? null,
    last_id: (data[data.length - 1]?.id as string | undefined) ?? null,
    has_more: start + opts.limit < ordered.length,
  };
}

/**
 * Runs folded into another run's turn: a steer (`whileRunning: "steer"`) or a batched message records the run it
 * joined in `batchedInto`. OpenAI has one turn there, so those runs are not turns and their items belong to the turn
 * they joined. `known` carries joins older than camelRun's recent-run window.
 */
export function turnAliases(runs: ReadonlyArray<{ id: string; batchedInto?: string | null }>, known: Record<string, string> = {}): Map<string, string> {
  const out = new Map(Object.entries(known));
  for (const r of runs) if (r.batchedInto) out.set(r.id, r.batchedInto);
  return out;
}
