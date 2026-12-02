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
import { MAX_ALLOWED_HOSTS, normalizeHostPattern, type NetworkPolicy } from "../../lib/network-policy.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../../lib/webhook-url.ts";
import type { McpServerSpec, RunRecord, RunUsage } from "../../types.ts";
import { invalid, unsupported } from "./errors.ts";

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
    if (max !== undefined && (!Number.isInteger(max) || (max as number) < 1 || (max as number) > 16)) {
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
        if (Array.isArray(t.allowed_domains) && t.allowed_domains.length > 0) {
          throw unsupported("web_search.allowed_domains (camelRun's web search cannot be limited to domains)", `${at}.allowed_domains`);
        }
        const mode = t.mode ?? "live";
        if (mode !== "disabled" && mode !== "cached" && mode !== "live") throw invalid("Unknown web_search `mode`.", `${at}.mode`);
        const loc = isObj(t.location) ? t.location : null;
        tools.push({
          type: "web_search",
          allowed_domains: null,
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
        if (t.credential_id !== undefined && t.credential_id !== null) {
          throw unsupported("MCP credential_id (vaults); pass the credential as transport.authorization or headers", `${at}.credential_id`);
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
          credential_id: null,
          request_metadata: meta,
          required: t.required === true,
        });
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
 * OpenAI's environment has no package-manager switch, so package registries are not added. `blocked_domains` (a
 * denylist) cannot be expressed as an allowlist and stays a 400.
 */
export function normalizeEnvironmentNetwork(raw: unknown, param: string): { access: "enabled" | "disabled" | "restricted"; allowed_domains: string[] } {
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
    throw unsupported(
      "`network.blocked_domains` (camelRun's network policy is an allowlist: use `access: restricted` with `allowed_domains`)",
      `${param}.blocked_domains`,
    );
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
  // Anything but `enabled`, including a value this version does not know, allows no more than its list.
  return { allowedHosts: net.access === "restricted" && Array.isArray(net.allowed_domains) ? (net.allowed_domains as string[]) : [] };
}

/** Validates an `openai_hosted` environment's parameters (session `environment` or `POST /agents/environments`). */
export function normalizeHostedEnvironment(raw: Json, id: string, param: string): EnvironmentResource {
  for (const field of ["files", "plugins", "skills", "setup_commands", "packages", "env", "capability_directories"] as const) {
    const v = raw[field];
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && !(isObj(v) && Object.keys(v).length === 0)) {
      throw unsupported(`environment.${field}`, `${param}.${field}`);
    }
  }
  if (raw.environment_template_id !== undefined) throw unsupported("Environment templates", `${param}.environment_template_id`);
  if (isObj(raw.desktop) && raw.desktop.enabled === true) throw unsupported("environment.desktop", `${param}.desktop`);
  const network = normalizeEnvironmentNetwork(raw.network, `${param}.network`);
  if (raw.container_size !== undefined && raw.container_size !== "small" && raw.container_size !== "medium" && raw.container_size !== "large") {
    throw invalid("Unknown `container_size`.", `${param}.container_size`);
  }
  return {
    id,
    type: "openai_hosted",
    capability_directories: [],
    files: [],
    network,
    packages: { npm: [], python: [], system: [] },
    plugins: [],
    skills: [],
    container_size: (raw.container_size as string | undefined) ?? null,
  };
}

export function environmentInfo(env: EnvironmentResource): Json {
  return { id: env.id, object: "agent.environment", files: [], plugins: [], skills: [], status: "ready", type: "openai_hosted" };
}

// ---- camelRun agent upsert ----

export interface CamelAgentBody extends Json {
  model: string;
  instructions: string;
  tools: Json[];
  mcpServers: McpServerSpec[];
  builtins: string[];
  network?: NetworkPolicy;
}

const THINKING: Record<string, string> = { none: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };

export function camelAgentBody(cfg: AgentConfigShape, secrets: McpSecrets, environment: EnvironmentResource): CamelAgentBody {
  const builtins = new Set<string>();
  if (environment.type === "openai_hosted") {
    builtins.add("files");
    builtins.add("bash");
  }
  const tools: Json[] = [];
  const mcpServers: McpServerSpec[] = [];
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
    } else if (t.type === "web_search" && t.mode !== "disabled") {
      builtins.add("web_search");
      builtins.add("web_fetch");
    } else if (t.type === "tool_search") {
      builtins.add("tool_search");
    } else if (t.type === "programmatic_tool_calling" && t.enabled !== false) {
      builtins.add("codemode");
    }
  }
  if (cfg.multi_agent.enabled) builtins.add("delegate");
  const effort = cfg.reasoning.effort;
  const network = environmentNetworkPolicy(environment);
  return {
    model: camelModel(cfg.model),
    instructions: cfg.instructions ?? "",
    tools,
    mcpServers,
    builtins: [...builtins],
    ...(effort ? { thinkingLevel: THINKING[effort] ?? "medium" } : {}),
    ...(network ? { network } : {}),
  };
}

// ---- Input ----

/** The text of `input` (a string or user messages of `input_text` parts). Images are not supported yet. */
export function promptFromInput(raw: unknown, param: string): string {
  if (typeof raw === "string") {
    if (!raw.trim()) throw invalid("`input` must not be empty.", param);
    if (raw.length > MAX_INPUT_CHARS) throw invalid(`\`input\` is at most ${MAX_INPUT_CHARS} characters.`, param);
    return raw;
  }
  if (!Array.isArray(raw) || raw.length === 0) throw invalid("`input` must be a string or a non-empty array of messages.", param);
  const parts: string[] = [];
  raw.forEach((m, i) => {
    if (!isObj(m) || (m.type !== undefined && m.type !== "message") || m.role !== "user" || !Array.isArray(m.content)) {
      throw invalid("Each input is `{ role: 'user', content: [...] }`.", `${param}[${i}]`);
    }
    m.content.forEach((c, j) => {
      if (!isObj(c)) throw invalid("Invalid content part.", `${param}[${i}].content[${j}]`);
      if (c.type === "input_image") throw unsupported("input_image content", `${param}[${i}].content[${j}]`);
      if (c.type !== "input_text" || typeof c.text !== "string") throw invalid("Content parts are `input_text`.", `${param}[${i}].content[${j}]`);
      parts.push(c.text);
    });
  });
  const text = parts.join("\n\n");
  if (!text.trim()) throw invalid("`input` must not be empty.", param);
  if (text.length > MAX_INPUT_CHARS) throw invalid(`\`input\` is at most ${MAX_INPUT_CHARS} characters.`, param);
  return text;
}

/** A function result as the tool result camelRun gives the model. */
export function toolResultAnswer(ev: Json): unknown {
  if (ev.success === false) {
    const err = typeof ev.error === "string" && ev.error ? ev.error : "The function failed.";
    return { is_error: true, error: err.slice(0, 16_000) };
  }
  const out = ev.output;
  if (out === undefined || out === null) return "";
  if (typeof out === "string") {
    if (out.length > MAX_TOOL_OUTPUT_CHARS) throw invalid(`A tool output is at most ${MAX_TOOL_OUTPUT_CHARS} characters.`, "events[].output");
    return out;
  }
  if (!Array.isArray(out)) throw invalid("`output` must be a string or an array of input_text parts.", "events[].output");
  const parts: string[] = [];
  for (const c of out) {
    if (!isObj(c)) throw invalid("Invalid output part.", "events[].output");
    if (c.type === "input_text" && typeof c.text === "string") parts.push(c.text);
    else if (c.type === "input_image") throw unsupported("input_image tool output", "events[].output");
    else throw invalid("Output parts are input_text.", "events[].output");
  }
  const text = parts.join("\n");
  if (text.length > MAX_TOOL_OUTPUT_CHARS) throw invalid(`A tool output is at most ${MAX_TOOL_OUTPUT_CHARS} characters.`, "events[].output");
  return text;
}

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
  context_length_exceeded: "context_length_exceeded",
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

export function turnFromRun(run: RunRecord, sessionId: string, agentId: string): Json {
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
    subagent_id: null,
    usage: tokenUsage(run.usage),
  };
}

/** A turn known only from history (imported, or older than the runs camelRun keeps a record of): completed. */
export function turnFromHistory(turnId: string, sessionId: string, agentId: string, createdMs: number, endedMs: number): Json {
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
    subagent_id: null,
    usage: null,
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
    toolCalls?: Array<{ id: string; name: string; argumentsJson?: string; args?: Record<string, unknown> }>;
    toolCallId?: string;
    toolName?: string;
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

/**
 * Builds session items from camelRun history, one message at a time, so the event stream can use it incrementally.
 * Item ids are `item_<turn>_<n>`: the n-th item of its turn, the same whether built live or later from history.
 */
export class ItemBuilder {
  readonly items: BuiltItem[] = [];
  private readonly perTurn = new Map<string, number>();
  private readonly calls = new Map<string, BuiltItem>();
  private lastTurn: string | null = null;

  private readonly functionNames: Set<string>;
  private readonly mcpLabels: Set<string>;

  /** A run folded into another (a steer or a batched message) → the turn it belongs to. */
  private readonly turnOf: (runId: string) => string;

  constructor(functionNames: Set<string>, mcpLabels: Set<string>, turnOf: (runId: string) => string = (id) => id) {
    this.functionNames = functionNames;
    this.mcpLabels = mcpLabels;
    this.turnOf = turnOf;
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
      if (typeof c.text === "string" && c.text) {
        push({ type: "message", role: "user", content: [{ type: "input_text", text: c.text }], phase: null, status: "completed" });
      }
    } else if (m.role === "assistant") {
      const calls = c.toolCalls ?? [];
      if (typeof c.text === "string" && c.text.trim()) {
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
        const built = push(this.callItem(call.id, call.name, args));
        this.calls.set(call.id, built);
      }
    } else if (m.role === "tool" && c.toolCallId) {
      const call = this.calls.get(c.toolCallId);
      const text = typeof c.text === "string" ? c.text : "";
      const failed = c.isError === true;
      if (call?.item.type === "function_call") {
        call.item.status = "completed";
        updated.push(call);
        push({
          type: "function_call_output",
          call_id: c.toolCallId,
          output: failed ? null : text,
          error: failed ? text : null,
          status: failed ? "failed" : "completed",
        });
      } else if (call) {
        const item = call.item;
        if (item.type === "command_execution") {
          item.output = text;
          item.exit_code = failed ? 1 : 0;
        } else if (item.type === "web_search_call") {
          // no output field on web_search_call
        } else {
          item.output = failed ? null : text;
          item.error = failed ? text : null;
        }
        // A web search that fails (no provider configured, or every provider down) reads `failed`, as in OpenAI's API.
        item.status = failed ? "failed" : "completed";
        updated.push(call);
      }
    }
    return { added, updated };
  }

  private callItem(callId: string, name: string, args: unknown): Json {
    if (this.functionNames.has(name)) {
      return { type: "function_call", call_id: callId, name, arguments: args ?? {}, status: "in_progress" };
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
