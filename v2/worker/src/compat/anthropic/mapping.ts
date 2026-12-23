/**
 * Pure translation between Claude Managed Agents wire objects (as typed by `@anthropic-ai/sdk`
 * `resources/beta/{agents,environments,sessions}`) and camelRun v2 agents, history and runs.
 * No I/O here: `routes.ts` reads camelRun state and passes it in.
 */
import { ApiError, type AgentUpsertInput, type BuiltinSuite, type CustomToolSpec, type McpServerSpec, type RunRecord } from "../../types.ts";
import { REDACTED, redactUrl } from "../../lib/redact.ts";
import { approvalListMatches, FILES_WRITE_EXTRAS, importedApprovals } from "../../lib/approval.ts";
export { REDACTED, redactUrl };
import { invalid, notSupported } from "./errors.ts";
import { canonicalDomain, domainEntryProblem, pickUserLocation, userLocationProblem } from "../../lib/web-tool-policy.ts";
import { modelRetiredError, modelRetirement } from "../../model-ids.ts";
import { placeSessionUpdates } from "./session-updated.ts";
import { expandCodemodeMessages, openCodemodeSeq } from "../codemode-history.ts";
import { assertDelegateAllowed, DELEGATE_TOOL_NAMES, delegateHandleId, type DelegateRoster } from "../../lib/delegate-roster.ts";
import { childThreadId, entryOfChild, workflowRunIdFor, type ChildRow, type SessionRosterEntry } from "./multiagent.ts";
import { attributeOutcomeRun, isOutcomeInput, outcomeEvents, outcomeInputIteration } from "./outcomes.ts";

export type Json = Record<string, unknown>;

// ---- Ids and time ----

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghijkmnopqrstuvwxyz";

/** Managed Agents style id: `<prefix>_01<22 base58-ish chars>`. */
export function newId(prefix: "agent" | "env" | "sesn" | "file" | "sesrsc" | "outc" | "vlt" | "vcrd"): string {
  const bytes = new Uint8Array(22);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `${prefix}_01${out}`;
}

export function iso(ms: number | null | undefined): string {
  return new Date(typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : Date.now()).toISOString();
}

/** Reversible, id-safe encoding of a camelRun tool call id inside an event id. */
export function encodeCallId(callId: string): string {
  return btoa(unescape(encodeURIComponent(callId))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCallId(encoded: string): string | null {
  try {
    const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    return decodeURIComponent(escape(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4))));
  } catch {
    return null;
  }
}

/** `sevt_t<call>` (tool use) / `sevt_r<call>` (tool result) → camelRun tool call id. */
export function callIdFromEventId(eventId: string): string | null {
  const m = /^sevt_[tr]([A-Za-z0-9_-]+)$/.exec(eventId);
  return m ? decodeCallId(m[1]!) : null;
}

// ---- Tools ----

export const TOOLSET_TYPE = "agent_toolset_20260401";
export const TOOLSET_TOOLS = ["bash", "edit", "read", "write", "glob", "grep", "web_fetch", "web_search"] as const;
type ToolsetTool = (typeof TOOLSET_TOOLS)[number];

/**
 * Managed Agents toolset tool → camelRun builtin suite, the tool name the camelRun model sees, and the other tools of
 * that suite it brings (`extras`). The agent gets exactly the tools of its enabled entries (`builtinTools`): every
 * other tool of the suite is not registered. camelRun's file tools with no Managed Agents counterpart go with the
 * closest one: the read-only ones (image view, repo history and diff) with `read`, the writing ones (delete,
 * checkpoint, restore) with `write`.
 */
const TOOLSET_MAP: Record<ToolsetTool, { suite: BuiltinSuite; camelName: string; extras?: readonly string[] }> = {
  bash: { suite: "bash", camelName: "bash" },
  read: { suite: "files", camelName: "read", extras: ["view_image", "repo_history", "repo_diff"] },
  write: { suite: "files", camelName: "write", extras: ["delete_file", "repo_checkpoint", "repo_restore"] },
  edit: { suite: "files", camelName: "edit" },
  glob: { suite: "files", camelName: "list_files" },
  grep: { suite: "files", camelName: "grep_files" },
  web_fetch: { suite: "web_fetch", camelName: "web_fetch" },
  web_search: { suite: "web_search", camelName: "web_search" },
};

/** The per-tool options of the web tools (platform.claude.com/docs/en/managed-agents/tools-web-restrictions). */
export const WEB_TOOL_OPTIONS: Partial<Record<ToolsetTool, readonly string[]>> = {
  web_search: ["allowed_domains", "blocked_domains", "user_location"],
  web_fetch: ["allowed_domains", "blocked_domains", "max_content_tokens"],
};
/** At most this many domains per list, as in Managed Agents. */
export const MAX_TOOL_DOMAINS = 64;

/**
 * Validates a web tool entry's options as Managed Agents does and returns them as stored (only the ones set). Each list
 * holds 1 to 64 domains, no duplicates, one list per entry; a domain is a plain host name (`web_search` entries may
 * carry a path), checked by `domainEntryProblem`. `user_location` is `{ type: "approximate", city?, region?, country?,
 * timezone? }`; `max_content_tokens` a positive integer.
 */
export function normalizeWebToolOptions(name: string, c: Json, at: string): Json {
  const out: Json = {};
  const present = (k: string) => c[k] !== undefined && c[k] !== null;
  if (present("allowed_domains") && present("blocked_domains")) {
    throw invalid(`${at}: ${name}: Only one of allowed_domains or blocked_domains may be set.`);
  }
  for (const k of ["allowed_domains", "blocked_domains"] as const) {
    if (!present(k)) continue;
    const v = c[k];
    if (!Array.isArray(v)) throw invalid(`${at}: ${name}.${k}: expected an array of domains or null`);
    if (v.length === 0) throw invalid(`${at}: ${name}.${k}: Empty list of domains is ambiguous. Provide at least one domain or null.`);
    if (v.length > MAX_TOOL_DOMAINS) throw invalid(`${at}: ${name}.${k}: at most ${MAX_TOOL_DOMAINS} domains`);
    const seen = new Set<string>();
    v.forEach((d, j) => {
      const problem = domainEntryProblem(d, name === "web_search");
      if (problem) throw invalid(`${at}: ${name}.${k}.${j}: ${problem}`);
      const key = canonicalDomain(d as string);
      if (seen.has(key)) throw invalid(`${at}: ${name}.${k}.${j}: duplicate domain '${d as string}'`);
      seen.add(key);
    });
    out[k] = [...v];
  }
  if (name === "web_search" && present("user_location")) {
    const loc = c.user_location;
    if (!isObj(loc) || loc.type !== "approximate") throw invalid(`${at}: web_search.user_location.type: only "approximate" is supported`);
    for (const k of Object.keys(loc)) {
      if (!["type", "city", "region", "country", "timezone"].includes(k)) throw invalid(`${at}: web_search.user_location.${k}: unknown field`);
    }
    const problem = userLocationProblem(loc);
    if (problem) throw invalid(`${at}: web_search.user_location.${problem}`);
    out.user_location = {
      type: "approximate",
      ...Object.fromEntries((["city", "region", "country", "timezone"] as const).filter((k) => loc[k] !== undefined).map((k) => [k, loc[k]])),
    };
  }
  if (name === "web_fetch" && present("max_content_tokens")) {
    const m = c.max_content_tokens;
    if (typeof m !== "number" || !Number.isInteger(m) || m < 1) throw invalid(`${at}: web_fetch.max_content_tokens: must be a positive integer`);
    out.max_content_tokens = m;
  }
  return out;
}

/** A stored web tool entry's options → camelRun's `webTools` side for that tool (undefined: none set). */
function webToolRules(c: Json): Json | undefined {
  const out: Json = {};
  if (Array.isArray(c.allowed_domains)) out.allowedDomains = [...new Set((c.allowed_domains as string[]).map(canonicalDomain))].sort();
  if (Array.isArray(c.blocked_domains)) out.blockedDomains = [...new Set((c.blocked_domains as string[]).map(canonicalDomain))].sort();
  if (isObj(c.user_location)) {
    const loc = pickUserLocation(c.user_location);
    if (loc) out.userLocation = loc;
  }
  if (typeof c.max_content_tokens === "number") out.maxContentTokens = c.max_content_tokens;
  return Object.keys(out).length ? out : undefined;
}
const CAMEL_TO_TOOLSET: Record<string, string> = Object.fromEntries(
  Object.entries(TOOLSET_MAP).map(([ma, { camelName }]) => [camelName, ma]),
);

type Policy = { type: "always_allow" | "always_ask" };

function policy(input: unknown, fallback: Policy): Policy {
  if (input === null || input === undefined) return fallback;
  const t = (input as { type?: unknown }).type;
  if (t === "always_allow" || t === "always_ask") return { type: t };
  if (t === "auto") {
    throw invalid("permission_policy 'auto' is not supported by camelRun (there is no server-side evaluator); use 'always_allow' or 'always_ask'");
  }
  throw invalid(`Unknown permission_policy type '${String(t)}'`);
}

function str(v: unknown, field: string, opts?: { optional?: boolean; nullable?: boolean }): string | null | undefined {
  if (v === undefined && opts?.optional) return undefined;
  if (v === null && opts?.nullable) return null;
  if (typeof v !== "string") throw invalid(`${field}: expected a string`);
  return v;
}

export function isObj(v: unknown): v is Json {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Every tool of a stored `agent_toolset_20260401`, resolved: its `configs` entry where it has one, else
 * `default_config`. What the agent runs with. (Toolsets stored before configs were kept as sent already list all
 * eight.)
 */
export function effectiveToolsetConfigs(toolset: Json): Json[] {
  const def = (toolset.default_config ?? {}) as Json;
  const enabled = def.enabled === undefined || def.enabled === null ? true : Boolean(def.enabled);
  const policyDefault = (def.permission_policy as Json | undefined) ?? { type: "always_allow" };
  const byName = new Map(((toolset.configs as Json[]) ?? []).map((c) => [c.name as string, c]));
  return TOOLSET_TOOLS.map((name) => byName.get(name) ?? { enabled, name, permission_policy: policyDefault, type: name });
}

/**
 * Fills defaults so stored tools have the response shape (`configs` and `default_config` always present). An
 * `agent_toolset_20260401`'s `configs` are the entries sent, in their order, each resolved (`enabled` and
 * `permission_policy` from `default_config` where left out), as Managed Agents answers them: Anthropic's Terraform
 * provider compares the list it sent with the one it reads back. The effective set of all eight tools is
 * `effectiveToolsetConfigs`.
 */
export function normalizeTools(raw: unknown, mcpServerNames: Set<string>): Json[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid("tools: expected an array");
  const out: Json[] = [];
  const customNames = new Set<string>();
  for (const [i, t] of raw.entries()) {
    if (!isObj(t)) throw invalid(`tools[${i}]: expected an object`);
    if (t.type === TOOLSET_TYPE) {
      const def = isObj(t.default_config) ? t.default_config : {};
      const defaultConfig = {
        enabled: def.enabled === undefined || def.enabled === null ? true : Boolean(def.enabled),
        permission_policy: policy(def.permission_policy, { type: "always_allow" }),
      };
      const overrides = new Map<string, Json>();
      for (const c of Array.isArray(t.configs) ? t.configs : []) {
        if (!isObj(c) || !TOOLSET_TOOLS.includes(c.name as ToolsetTool)) {
          throw invalid(`tools[${i}].configs: unknown tool '${String((c as Json)?.name)}'`);
        }
        if (overrides.has(c.name as string)) throw invalid(`tools[${i}].configs: '${String(c.name)}' is configured twice`);
        overrides.set(c.name as string, c);
      }
      const configs = [...overrides.keys()].map((name) => {
        const c = overrides.get(name)!;
        const cfg: Json = {
          enabled: c.enabled === undefined || c.enabled === null ? defaultConfig.enabled : Boolean(c.enabled),
          name,
          permission_policy: policy(c.permission_policy, defaultConfig.permission_policy),
          type: name,
        };
        if (WEB_TOOL_OPTIONS[name as ToolsetTool]) Object.assign(cfg, normalizeWebToolOptions(name, c, `tools[${i}].configs`));
        return cfg;
      });
      out.push({ configs, default_config: defaultConfig, type: TOOLSET_TYPE });
    } else if (t.type === "mcp_toolset") {
      const server = str(t.mcp_server_name, `tools[${i}].mcp_server_name`)!;
      if (!mcpServerNames.has(server)) {
        throw invalid(`tools[${i}]: mcp_server_name '${server}' is not in mcp_servers`);
      }
      const def = isObj(t.default_config) ? t.default_config : {};
      const defaultConfig = {
        enabled: def.enabled === undefined || def.enabled === null ? true : Boolean(def.enabled),
        permission_policy: policy(def.permission_policy, { type: "always_ask" }),
      };
      const configs = (Array.isArray(t.configs) ? t.configs : []).map((c, j) => {
        if (!isObj(c)) throw invalid(`tools[${i}].configs[${j}]: expected an object`);
        return {
          enabled: c.enabled === undefined || c.enabled === null ? defaultConfig.enabled : Boolean(c.enabled),
          name: str(c.name, `tools[${i}].configs[${j}].name`)!,
          permission_policy: policy(c.permission_policy, defaultConfig.permission_policy),
        };
      });
      out.push({ configs, default_config: defaultConfig, mcp_server_name: server, type: "mcp_toolset" });
    } else if (t.type === "custom") {
      const name = str(t.name, `tools[${i}].name`)!;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
        throw invalid(`tools[${i}].name must match ^[A-Za-z0-9_-]{1,64}$`);
      }
      if (customNames.has(name)) throw invalid(`Duplicate custom tool '${name}'`);
      customNames.add(name);
      if (!isObj(t.input_schema) || t.input_schema.type !== "object") {
        throw invalid(`tools[${i}].input_schema must be an object schema`);
      }
      out.push({ description: str(t.description, `tools[${i}].description`)!, input_schema: t.input_schema, name, type: "custom" });
    } else {
      throw invalid(`tools[${i}]: unknown tool type '${String(t.type)}'`);
    }
  }
  return out;
}

/**
 * Managed Agents MCP servers carry only `name`, `type: "url"` and `url` (credentials live in vaults, which this API
 * does not take), so anything else a request sends is dropped before it is stored. `assertUrl` is the SSRF guard the
 * runtime applies again when it connects (`assertSafeWebhookUrl`): https, no credentials, no private or internal hosts.
 */
export function normalizeMcpServers(raw: unknown, assertUrl?: (url: string) => void): Json[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid("mcp_servers: expected an array");
  if (raw.length > 20) throw invalid("mcp_servers: at most 20 servers");
  const seen = new Set<string>();
  return raw.map((s, i) => {
    if (!isObj(s) || s.type !== "url") throw invalid(`mcp_servers[${i}]: only type 'url' is supported`);
    const name = str(s.name, `mcp_servers[${i}].name`)!;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || name.includes("__")) {
      throw invalid(`mcp_servers[${i}].name must match ^[A-Za-z0-9_-]{1,64}$ without '__'`);
    }
    if (seen.has(name)) throw invalid(`Duplicate MCP server '${name}'`);
    seen.add(name);
    const url = str(s.url, `mcp_servers[${i}].url`)!.trim();
    if (url.length > 2048) throw invalid(`mcp_servers[${i}].url is longer than 2048 characters`);
    if (assertUrl) {
      try {
        assertUrl(url);
      } catch (err) {
        throw invalid(`mcp_servers[${i}].url: ${err instanceof Error ? err.message : "not allowed"}`);
      }
    } else if (!/^https:\/\//i.test(url)) {
      throw invalid(`mcp_servers[${i}].url must be https`);
    }
    return { name, type: "url", url };
  });
}

// ---- Redaction (every read) ----

/** An agent (or a session's agent snapshot) as a read returns it. Writes never store more than these fields. */
export function redactAgentForRead(agent: Json): Json {
  const servers = Array.isArray(agent.mcp_servers) ? (agent.mcp_servers as Json[]) : [];
  return {
    ...agent,
    mcp_servers: servers.map((s) => ({ name: s.name, type: "url", url: redactUrl(s.url) })),
  };
}

/**
 * A client that reads an agent and sends its `mcp_servers` back gets the masked URL: keep the stored URL for a
 * server of the same name whose incoming URL is exactly the masked form of it.
 */
export function restoreRedactedMcpUrls(incoming: unknown, stored: unknown): unknown {
  if (!Array.isArray(incoming) || !Array.isArray(stored)) return incoming;
  const byName = new Map((stored as Json[]).map((s) => [s.name, s.url]));
  return incoming.map((s) => {
    if (!isObj(s) || typeof s.url !== "string" || !s.url.includes(REDACTED)) return s;
    const prev = byName.get(s.name);
    return typeof prev === "string" && redactUrl(prev) === s.url ? { ...s, url: prev } : s;
  });
}

export function normalizeSkills(raw: unknown): Json[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid("skills: expected an array");
  return raw.map((s, i) => {
    if (!isObj(s)) throw invalid(`skills[${i}]: expected an object`);
    if (s.type === "anthropic") {
      throw notSupported(`Anthropic prebuilt skills ('${String(s.skill_id)}'); upload it as a camelRun skill and reference it as type 'custom'`);
    }
    if (s.type !== "custom") throw invalid(`skills[${i}]: unknown type '${String(s.type)}'`);
    return { skill_id: str(s.skill_id, `skills[${i}].skill_id`)!, type: "custom", version: typeof s.version === "string" ? s.version : "latest" };
  });
}

/**
 * Refuses a Managed Agents model id whose model its provider retired (`400 model_retired`, naming the replacement):
 * `claude-*` is checked as `anthropic/<id>`, an id with `/` as itself. Never mapped to the replacement.
 */
export function assertManagedModelNotRetired(modelId: string): void {
  const retirement = modelRetirement(modelId.includes("/") ? modelId : `anthropic/${modelId}`);
  if (retirement) throw modelRetiredError(retirement);
}

/** Resolve saved versions for new sessions and deployment checks. Validate explicit overrides separately. */
export function withActiveStoredModel(agent: Json): Json {
  const model = agent.model as Json | undefined;
  if (typeof model?.id !== "string") return agent;
  const direct = !model.id.includes("/");
  const retired = modelRetirement(direct ? `anthropic/${model.id}` : model.id);
  if (!retired) return agent;
  const id = direct ? retired.replacement.slice("anthropic/".length) : retired.replacement;
  return { ...agent, model: { ...model, id } };
}

export function normalizeModel(raw: unknown): Json {
  if (typeof raw === "string" && raw.trim()) {
    assertManagedModelNotRetired(raw.trim());
    return { id: raw.trim() };
  }
  if (isObj(raw) && typeof raw.id === "string" && raw.id.trim()) {
    assertManagedModelNotRetired(raw.id.trim());
    const out: Json = { id: raw.id.trim() };
    if (raw.speed === "standard" || raw.speed === "fast") out.speed = raw.speed;
    if (typeof raw.effort === "string") out.effort = { type: raw.effort };
    else if (isObj(raw.effort) && typeof raw.effort.type === "string") out.effort = { type: raw.effort.type };
    if (typeof raw.inference_geo === "string") out.inference_geo = raw.inference_geo;
    return out;
  }
  throw invalid("model: expected a model id or { id }");
}

export function normalizeAsyncTools(raw: unknown): { type: "enabled" | "disabled" } {
  if (raw === undefined) return { type: "disabled" };
  if (!isObj(raw) || (raw.type !== "enabled" && raw.type !== "disabled") || Object.keys(raw).length !== 1) {
    throw invalid('async_tools must be { type: "enabled" } or { type: "disabled" }');
  }
  return { type: raw.type };
}

export function normalizeMetadata(raw: unknown, base: Record<string, string> = {}): Record<string, string> {
  if (raw === undefined) return { ...base };
  if (raw === null) return {};
  if (!isObj(raw)) throw invalid("metadata: expected an object");
  const out = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    if (v === null) delete out[k];
    else if (typeof v === "string") out[k] = v;
    else throw invalid(`metadata.${k}: values must be strings`);
  }
  if (Object.keys(out).length > 16) throw invalid("metadata: at most 16 keys");
  return out;
}

/**
 * How a session's `claude-*` model is served. `anthropicDirect` is true when the tenant has its own Anthropic key or
 * the platform has `ANTHROPIC_API_KEY`. `isPriced` (platform-billed only) says whether camelRun can price a model ref;
 * with it, a direct id camelRun cannot price falls back to its undated form, then to OpenRouter.
 */
export interface ModelRoute {
  anthropicDirect: boolean;
  isPriced?: (ref: string) => boolean;
}

/**
 * Straight to Anthropic when the tenant has its own Anthropic key (BYOK, billed by Anthropic) or the platform has
 * `ANTHROPIC_API_KEY` (billed at the catalog price, so the exact id must be priced). With neither there is no route:
 * `claude-*` is refused with `anthropic_key_required` (OpenRouter is used only when the agent names
 * `openrouter/anthropic/...` itself).
 */
export function modelRouteFor(input: { tenantHasKey: boolean; platformHasKey: boolean; isPriced: (ref: string) => boolean }): ModelRoute {
  if (input.tenantHasKey) return { anthropicDirect: true };
  if (input.platformHasKey) return { anthropicDirect: true, isPriced: input.isPriced };
  return { anthropicDirect: false };
}

/**
 * Managed Agents model id → camelRun model ref. Ids containing `/` are camelRun-native and pass through
 * (`mock/echo`, `azure/gpt-6.1-terra`, `openrouter/anthropic/...`), which is how a migrated agent opts into another
 * provider. `claude-*` is `anthropic/<the same id>`, dated or not, never another id or provider: on the platform's key
 * the exact id must be in the catalog (pi-ai lists the dated ids it prices), else `model_price_unknown`.
 */
export function camelModelFor(modelId: string, route: boolean | ModelRoute): string {
  if (modelId.includes("/")) return modelId;
  const r: ModelRoute = typeof route === "boolean" ? { anthropicDirect: route } : route;
  if (!r.anthropicDirect) {
    throw new ApiError(
      400,
      "anthropic_key_required",
      `Model '${modelId}' needs an Anthropic key: add one (PUT /v2/providers/anthropic), or name ` +
        `'openrouter/anthropic/...' to run it through OpenRouter`,
    );
  }
  const ref = `anthropic/${modelId}`;
  if (r.isPriced && !r.isPriced(ref)) {
    throw new ApiError(
      400,
      "model_price_unknown",
      `Model '${ref}' has no known price, so it cannot be billed to platform credits. Add your own Anthropic key to use it.`,
    );
  }
  return ref;
}

/** A Managed Agents effort level → the camelRun thinking level that sends that same effort to the Messages API. */
const EFFORT_TO_THINKING: Record<string, AgentUpsertInput["thinkingLevel"]> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * What an agent with no `effort` runs at on Managed Agents: thinking on (Managed Agents runs extended thinking by
 * default) at the model's default effort, `high` except where Anthropic's default is lower. camelRun with no level
 * would send thinking disabled to every model that accepts it (Claude Haiku 5.5, Claude Opus 5, Claude Sonnet 5, the
 * 4.x models), so a Claude model always gets its level set. A model named through another provider
 * (`openrouter/anthropic/...`) keeps camelRun's default for that provider.
 */
const ANTHROPIC_DEFAULT_EFFORT: Record<string, string> = {
  "claude-opus-5-5": "medium",
  "claude-haiku-5-5": "medium",
};
const anthropicDefaultEffort = (id: string): string | undefined =>
  id.includes("/") || !id.startsWith("claude-") ? undefined : (ANTHROPIC_DEFAULT_EFFORT[id] ?? "high");

/**
 * A stored Managed Agents agent (or session agent snapshot) → camelRun keyed-agent upsert body.
 * `opts.skills`: the camelRun skill slugs of the agent's `skills` (`resolveSkillRefs` in skills.ts, which reads the
 * tenant's Skills API objects); without it each `skill_id` is taken as a camelRun slug.
 */
export function camelConfigFor(agent: Json, opts: { model: ModelRoute; skills?: string[] }): AgentUpsertInput {
  const builtins = new Set<BuiltinSuite>();
  const builtinTools = new Set<string>();
  const approvalRequired: string[] = [];
  const webTools: Record<string, Json> = {};
  const tools: CustomToolSpec[] = [];
  const mcpServers: McpServerSpec[] = [];
  const toolsets = (agent.tools as Json[]) ?? [];
  const mcpToolsets = new Map<string, Json>();
  for (const t of toolsets) {
    if (t.type === TOOLSET_TYPE) {
      for (const c of effectiveToolsetConfigs(t)) {
        if (!c.enabled) continue;
        const m = TOOLSET_MAP[c.name as ToolsetTool];
        // Stored entries were validated when written; checked again so nothing malformed reaches the agent's object.
        if (WEB_TOOL_OPTIONS[c.name as ToolsetTool]) {
          normalizeWebToolOptions(c.name as string, c, "tools");
          const rules = webToolRules(c);
          if (rules) webTools[c.name === "web_search" ? "search" : "fetch"] = rules;
        }
        if ((c.permission_policy as { type?: string }).type === "auto") {
          throw invalid("permission_policy 'auto' is not supported by camelRun; use 'always_allow' or 'always_ask'");
        }
        builtins.add(m.suite);
        builtinTools.add(m.camelName);
        for (const extra of m.extras ?? []) builtinTools.add(extra);
        if ((c.permission_policy as Policy).type === "always_ask") {
          approvalRequired.push(m.camelName);
          // camelRun's files suite also writes through these; an asked write or edit asks for them too.
          if (c.name === "write" || c.name === "edit") approvalRequired.push(...FILES_WRITE_EXTRAS);
        }
      }
    } else if (t.type === "mcp_toolset") {
      mcpToolsets.set(t.mcp_server_name as string, t);
    } else if (t.type === "custom") {
      tools.push({
        name: t.name as string,
        description: t.description as string,
        parameters: t.input_schema as Record<string, unknown>,
        client: true,
      });
    }
  }
  // A patch can both edit and create files. Never give an edit-only agent the ability to create or delete.
  if (builtinTools.has("edit") && builtinTools.has("write")) builtinTools.add("apply_patch");
  const mcpServerNames = ((agent.mcp_servers as Json[]) ?? []).map((s) => s.name as string);
  for (const s of (agent.mcp_servers as Json[]) ?? []) {
    const server = s.name as string;
    const toolset = mcpToolsets.get(server);
    // An MCP server with no mcp_toolset is declared but exposes no tools, as in Managed Agents.
    if (!toolset) continue;
    const def = toolset.default_config as { enabled: boolean; permission_policy: Policy };
    const configs = (toolset.configs as Array<{ enabled: boolean; name: string; permission_policy: Policy }>) ?? [];
    // An agent stored before 'auto' was refused: refuse it here too rather than run it as always_allow.
    if ([def, ...configs].some((c) => (c.permission_policy as { type?: string }).type === "auto")) {
      throw invalid(`mcp_toolset '${server}': permission_policy 'auto' is not supported by camelRun; use 'always_allow' or 'always_ask'`);
    }
    const spec: McpServerSpec = { name: server, url: s.url as string };
    // A configs entry overrides default_config for that tool; every other tool the server reports (now or later) gets
    // default_config. Disabled tools are never registered, so their policy does not matter.
    if (!def.enabled) spec.allowTools = configs.filter((c) => c.enabled).map((c) => c.name);
    else {
      const denied = configs.filter((c) => !c.enabled).map((c) => c.name);
      if (denied.length) spec.denyTools = denied;
    }
    mcpServers.push(spec);
    const qualified = (tool: string) => {
      const name = `${server}__${tool}`;
      if (!/^[A-Za-z0-9_.:-]{1,127}$/.test(name)) {
        throw invalid(
          `mcp_toolset '${server}': tool '${tool}' has its own permission_policy, but camelRun can only apply one to ` +
            "tool names of letters, digits, '_', '.', ':' and '-' (127 characters with the server name)",
        );
      }
      return name;
    };
    const enabled = configs.filter((c) => c.enabled);
    if (def.permission_policy.type === "always_ask") {
      // Ask for every tool of the server, listed or not (deferred tools and tools the server adds later included)...
      approvalRequired.push(`${server}__*`);
      // ...except the ones explicitly set to always_allow. An exemption that another server's prefix also covers
      // (server 'a' tool 'b__c' and server 'a__b' tool 'c' are both 'a__b__c') is not emitted: it keeps asking.
      for (const c of enabled) {
        if (c.permission_policy.type !== "always_allow") continue;
        const name = qualified(c.name);
        const shadowed = mcpServerNames.some((o) => o !== server && name.startsWith(`${o}__`));
        if (!shadowed) approvalRequired.push(`!${name}`);
      }
    } else {
      // Only the tools explicitly set to always_ask wait; every other tool runs, as under Managed Agents.
      for (const c of enabled) if (c.permission_policy.type === "always_ask") approvalRequired.push(qualified(c.name));
    }
  }
  const model = agent.model as Json;
  const effort = (model.effort as { type?: string } | undefined)?.type;
  const out: AgentUpsertInput = {
    model: camelModelFor(model.id as string, opts.model),
    instructions: (agent.system as string | null) ?? "",
    builtins: [...builtins],
    // Only the enabled tools exist for the model; a disabled one is not registered (not merely refused).
    builtinTools: [...builtinTools],
    approvalRequired: importedApprovals(approvalRequired),
    tools,
    mcpServers,
    skills: opts.skills ?? ((agent.skills as Json[]) ?? []).map((s) => s.skill_id as string),
    queue: { mode: "each", windowMs: 0 },
    // Always sent (null clears lists an earlier tools update set): the session's lists are exactly its toolset's.
    webTools: Object.keys(webTools).length ? (webTools as AgentUpsertInput["webTools"]) : null,
  };
  const level = effort ?? anthropicDefaultEffort(String(model.id));
  if (level !== undefined) {
    const thinking = EFFORT_TO_THINKING[level];
    if (!thinking) throw invalid(`model.effort: unknown level '${level}' (expected low, medium, high, xhigh or max)`);
    out.thinkingLevel = thinking;
  }
  return out;
}

/** The `BetaManagedAgentsSessionAgent` snapshot embedded in a session. */
export function sessionAgentSnapshot(agent: Json): Json {
  return {
    id: agent.id,
    description: agent.description ?? null,
    execution_identity: agent.execution_identity ?? { type: "service_account" },
    mcp_servers: agent.mcp_servers ?? [],
    model: agent.model,
    multiagent: agent.multiagent ?? null,
    name: agent.name,
    skills: agent.skills ?? [],
    system: agent.system ?? null,
    tools: agent.tools ?? [],
    type: "agent",
    version: agent.version,
  };
}

// ---- Events ----

export interface HistoryMessage {
  seq: number;
  runId: string | null;
  role: "system" | "user" | "assistant" | "tool";
  content: Record<string, unknown>;
  createdAt: number;
}

export interface PendingInput {
  id: string;
  runId: string;
  toolCallId: string;
  kind: "approval" | "question";
  prompt: Record<string, unknown>;
}

/** Events the facade itself records because camelRun history has no trace of them. */
export interface LoggedEvent {
  id: string;
  type:
    | "user.interrupt"
    | "user.tool_confirmation"
    | "session.updated"
    | "system.message"
    | "session.status_terminated"
    | "session.thread_status_terminated"
    | "session.error";
  /** `session.error` logged by the facade (a GitHub repository that did not clone, `github.ts`): its error object. */
  error?: Json;
  processed_at: string;
  /** `session.thread_status_terminated`: the archived child thread's agent name and id. */
  agent_name?: string;
  session_thread_id?: string;
  /** `system.message`: its text items (`system-message.ts`). */
  content?: Json[];
  tool_use_id?: string;
  result?: "allow" | "deny";
  deny_message?: string | null;
  /** `session.updated`: only the fields the update changed (`session-updated.ts`). */
  async_tools?: Json;
  title?: string | null;
  metadata?: Record<string, string>;
  budget?: Json | null;
  agent?: Json;
}

interface ToolClassifier {
  customTools: Set<string>;
  mcpServers: Set<string>;
  askTools: (camelName: string) => boolean;
}

export function toolClassifier(agent: Json): ToolClassifier {
  return classifierOf(toolRevisionOf(agent, 0));
}

/**
 * The tools a session's agent had until a session update replaced them (`POST /v1/sessions/{id}` with `agent`): the
 * history messages up to `untilSeq` ran under them. Events are rendered from the revision their message ran under, so
 * an update never changes the type, shape or permission of an event already in the transcript (#1447). Only what
 * rendering needs is kept: custom tool names, MCP server names and the approval rules.
 */
export interface ToolRevision {
  untilSeq: number;
  customTools: string[];
  mcpServers: string[];
  approvals: string[];
}

/** The rendering-relevant tools of `agent`, for messages up to `untilSeq`. */
export function toolRevisionOf(agent: Json, untilSeq: number): ToolRevision {
  // Only the tools matter here: the model is mapped (and checked) where the agent is configured.
  const cfg = camelConfigFor(agent, { model: { anthropicDirect: true } });
  return {
    untilSeq,
    customTools: (cfg.tools ?? []).map((t) => t.name),
    mcpServers: ((agent.mcp_servers as Json[]) ?? []).map((s) => s.name as string),
    approvals: [...(cfg.approvalRequired ?? [])],
  };
}

function classifierOf(r: ToolRevision): ToolClassifier {
  return { customTools: new Set(r.customTools), mcpServers: new Set(r.mcpServers), askTools: (name) => approvalListMatches(r.approvals, name) };
}

/**
 * A session's revisions after an update that replaced `previous` (the agent before it) when the history ended at
 * `lastSeq`. Messages after the previous revision and up to `lastSeq` ran under `previous`. An update before any new
 * message adds nothing (no message ran under the replaced tools).
 */
export function appendToolRevision(revisions: ToolRevision[] | undefined, previous: Json, lastSeq: number): ToolRevision[] {
  const list = revisions ?? [];
  const since = list.length > 0 ? list[list.length - 1]!.untilSeq : 0;
  if (lastSeq <= since) return list;
  return [...list, toolRevisionOf(previous, lastSeq)];
}

/** The classifier for a message: the first revision that covers its seq, else the agent's current tools. */
export function revisionClassifier(agent: Json, revisions: ToolRevision[] | undefined): (seq: number) => ToolClassifier {
  const current = toolClassifier(agent);
  const list = (revisions ?? []).map((r) => ({ untilSeq: r.untilSeq, cls: classifierOf(r) }));
  return (seq) => list.find((r) => seq <= r.untilSeq)?.cls ?? current;
}

function textBlocks(text: unknown): Json[] {
  return typeof text === "string" && text.length > 0 ? [{ text, type: "text" }] : [];
}

/**
 * Where a history read left off: the newest message, and the tool calls of the latest assistant turn still without a
 * result. A model request is in flight when a running run's newest message is its user message, or a tool result
 * that answered the last open call.
 */
export interface HistoryTail {
  seq: number;
  createdAt: number;
  role: HistoryMessage["role"];
  runId: string | null;
  openCalls: string[];
  hasOpenCodemode?: boolean;
  openCodemodeSeq?: number;
  openCodemodePreTail?: Omit<HistoryTail, "hasOpenCodemode" | "openCodemodeSeq" | "openCodemodePreTail"> | null;
}

function advanceExpandedTail(tail: HistoryTail | null, messages: readonly HistoryMessage[]): HistoryTail | null {
  let t = tail
    ? { seq: tail.seq, createdAt: tail.createdAt, role: tail.role, runId: tail.runId, openCalls: tail.openCalls }
    : null;
  for (const m of messages) {
    if (m.role === "system" || isFacadeNote(m)) continue;
    let openCalls = t?.openCalls ?? [];
    if (m.role === "user") openCalls = [];
    else if (m.role === "assistant") {
      openCalls = ((m.content.toolCalls as Array<{ id: string }> | undefined) ?? []).map((c) => c.id);
    } else {
      const answered = String(m.content.toolCallId ?? "");
      openCalls = openCalls.filter((id) => id !== answered);
      // An inline codemode result borrows the assistant entry's seq. Show the
      // result now, but only the outer tool entry can anchor the next span.
      if (t?.role === "assistant" && t.seq === m.seq) {
        t = { ...t, openCalls };
        continue;
      }
    }
    t = { seq: m.seq, createdAt: m.createdAt, role: m.role, runId: m.runId, openCalls };
  }
  return t;
}

/** The tail after `messages` (ascending), starting from `tail`. */
export function advanceTail(tail: HistoryTail | null, messages: HistoryMessage[]): HistoryTail | null {
  const openSeq = openCodemodeSeq(messages);
  const full = advanceExpandedTail(tail, expandCodemodeMessages(messages));
  if (!full || openSeq === null) return full;
  const settledBefore = messages.filter((m) => m.seq < openSeq);
  const preTail = settledBefore.length > 0 ? advanceExpandedTail(tail, expandCodemodeMessages(settledBefore)) : tail;
  return {
    ...full,
    hasOpenCodemode: true,
    openCodemodeSeq: openSeq,
    openCodemodePreTail: preTail
      ? { seq: preTail.seq, createdAt: preTail.createdAt, role: preTail.role, runId: preTail.runId, openCalls: preTail.openCalls }
      : null,
  };
}

/**
 * A note the facade added to the transcript for the model (where session resources are mounted). It is context, not
 * an event: the event list and the stream leave it out.
 */
export function isFacadeNote(m: HistoryMessage): boolean {
  return m.role === "user" && (m.content.meta as Json | undefined)?.cma === "note";
}

/**
 * How a session names its `agent.message` events. `seq` (sessions created before previews): `sevt_m<seq>`, the
 * assistant message's own history seq, known only once the message is persisted. `prev`: `sevt_mp<seq>` of the
 * message the model request answers (the same key as `span.model_request_start`), so a live stream can name the
 * message in `event_start` while the model is still writing it. A session keeps its scheme for life.
 */
export type MessageIdScheme = "seq" | "prev";

export function agentMessageId(scheme: MessageIdScheme, msg: Pick<HistoryMessage, "seq">, prev: Pick<HistoryTail, "seq"> | null): string {
  return scheme === "prev" && prev ? `sevt_mp${prev.seq}` : `sevt_m${msg.seq}`;
}

/**
 * The id of a model request's `agent.thinking`: `sevt_kp<seq>` of the message the request answers (the key of its
 * `span.model_request_start`), so a live stream can announce it in `event_start` while the model thinks; `sevt_k<seq>`
 * of the answer itself when nothing came before it in the session. The same in both message id schemes.
 */
export function agentThinkingId(msg: Pick<HistoryMessage, "seq">, prev: Pick<HistoryTail, "seq"> | null): string {
  return prev ? `sevt_kp${prev.seq}` : `sevt_k${msg.seq}`;
}

/** The repo path prefix of images a `user.message` carried (`content.ts` writes them; the event list shows them). */
export const UPLOAD_PATH_PREFIX = ".cma-uploads/";

/**
 * A history user message → `user.message` content. Images the facade attached (stored as Files API files under
 * `UPLOAD_PATH_PREFIX`) come back as `{ type: "image", source: { type: "file", file_id } }`, and the line the
 * runtime added for each to the prompt text is taken out again.
 */
function userContent(content: Json): Json[] {
  const files = Array.isArray(content.files) ? (content.files as Array<{ path?: unknown }>) : [];
  const uploads = files
    .map((f) => (typeof f.path === "string" && f.path.startsWith(UPLOAD_PATH_PREFIX) ? f.path : null))
    .filter((p): p is string => p !== null);
  let text = typeof content.text === "string" ? content.text : "";
  if (uploads.length === 0) return textBlocks(text);
  const lines = text.split("\n").filter((line) => !uploads.some((p) => line.startsWith(`Workspace attachment ${JSON.stringify(p)} `)));
  text = lines.join("\n");
  const images = uploads.map((p) => ({
    source: { file_id: p.slice(UPLOAD_PATH_PREFIX.length).replace(/\.[a-z]+$/, ""), type: "file" },
    type: "image",
  }));
  return [...textBlocks(text), ...images];
}

/** The primary thread's id: Managed Agents sessions have one thread unless they are multi-agent. */
export function primaryThreadId(sessionId: string): string {
  return `sthr_${sessionId.replace(/^sesn_/, "")}`;
}

interface ModelUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Rebuilds the Managed Agents event log of one session from camelRun history, runs and pending inputs.
 * Ids are derived from camelRun identifiers so a listing and a live stream agree on every id.
 * `sinceMs` limits run-closure events for runs with no messages in `history` (used by the stream window).
 * `tail` is where an earlier read of the same history stopped (the stream's cursor), so the first new message knows
 * what came before it.
 *
 * Per turn, in Anthropic's order: `session.status_running`, `session.thread_status_running`, `user.message`, then for
 * each model request `span.model_request_start`, `agent.thinking` (when it thought), `agent.message`,
 * `span.model_request_end` and its tool uses and
 * results, and at the end `session.thread_status_idle`, `session.usage` and `session.status_idle`.
 */
export function buildSessionEvents(input: {
  history: HistoryMessage[];
  runs: RunRecord[];
  pending: PendingInput[];
  logged: LoggedEvent[];
  agent: Json;
  /** The tools earlier messages ran under, oldest first (`ToolRevision`); the rest ran under `agent`'s. */
  toolRevisions?: ToolRevision[];
  sessionId?: string;
  sinceMs?: number;
  tail?: HistoryTail | null;
  /** How `agent.message` ids are formed (`MessageIdScheme`); `seq` when left out. */
  messageIds?: MessageIdScheme;
  /**
   * A multiagent session's roster (`multiagent.ts`): its delegate tool calls become thread events (created, messages
   * sent and received, child status) instead of tool uses. `children` are the session agent's `children` rows.
   */
  roster?: SessionRosterEntry[];
  children?: ChildRow[];
  /** Native `workflow_*` events from `AgentDO.getEvents()`, mapped to CMA `workflow_run.*` events. */
  workflowEvents?: Array<{ seq: number; type: string; data: Record<string, unknown>; createdAt: number }>;
  /**
   * The view of a child thread: its own id, and the coordinator's thread and name. The coordinator's tasks are
   * `agent.thread_message_received` instead of `user.message`, and only thread-level status events are sent.
   */
  childView?: { threadId: string; parentThreadId: string; parentAgentName: string };
}): Json[] {
  const messageIds = input.messageIds ?? "seq";
  const view = input.childView ?? null;
  const roster = input.roster && input.roster.length > 0 ? input.roster : null;
  const delegateRoster: DelegateRoster | null = roster
    ? { definitions: roster.filter((e) => e.kind !== "inline").map((e) => e.slug), inline: roster.find((e) => e.kind === "inline")?.slug ?? null }
    : null;
  const children = input.children ?? [];
  /** A child by handle, child agent id or key. */
  const childBy = (ref: unknown): ChildRow | null =>
    typeof ref === "string" ? (children.find((c) => c.id === ref || c.childAgentId === ref || c.childAgentKey === ref) ?? null) : null;
  const nameOf = (child: ChildRow | null, fallback: string): string =>
    (child && roster ? entryOfChild(roster, child)?.name : undefined) ?? fallback;
  const clsAt = revisionClassifier(input.agent, input.toolRevisions);
  const runsById = new Map(input.runs.map((r) => [r.id, r]));
  const confirmations = new Map(
    input.logged.filter((e) => e.type === "user.tool_confirmation" && e.tool_use_id).map((e) => [e.tool_use_id!, e]),
  );
  const interrupts = input.logged.filter((e) => e.type === "user.interrupt");
  const usedInterrupts = new Set<string>();
  const events: Json[] = [];
  const toolKinds = new Map<string, "custom" | "mcp" | "builtin" | "delegate">();
  let currentRun: string | null = null;
  const seenRuns = new Set<string>();
  const userMessageRuns = new Set<string>();
  // Lists reconstruct outstanding calls in order. A live cursor can start after the call's history.
  const background = new Set<string>();
  if (input.sinceMs !== undefined) {
    for (const p of input.pending) if (p.prompt.background === true) background.add(p.toolCallId);
  }
  /** Outcome evaluation events already placed (`outcomes.ts`). */
  const emittedOutcome = new Set<string>();
  let tail: HistoryTail | null = input.tail ?? null;
  const thread = {
    agent_name: typeof input.agent.name === "string" ? input.agent.name : "agent",
    session_thread_id: view?.threadId ?? primaryThreadId(input.sessionId ?? "sesn_primary"),
  };
  // Cumulative usage at the end of a run: every run that started no later than it (camelRun's recent-run window).
  const usageAt = (runId: string | null): Json => {
    const run = runId ? runsById.get(runId) : undefined;
    const upTo = run ? input.runs.filter((r) => !r.batchedInto && r.startedAt <= run.startedAt) : input.runs;
    return sumUsage(upTo);
  };

  /** Running pair: `session.status_running` then `session.thread_status_running`. */
  const running = (key: string, at: string) => {
    if (!view) events.push({ id: `sevt_s${key}`, processed_at: at, type: "session.status_running" });
    events.push({ id: `sevt_h${key}`, processed_at: at, ...thread, type: "session.thread_status_running" });
  };
  /** Idle triple: thread idle, `session.usage`, session idle, with one stop reason. */
  const idle = (key: string, at: string, stopReason: Json, runId: string | null) => {
    events.push({ id: `sevt_h${key}`, processed_at: at, ...thread, stop_details: null, stop_reason: stopReason, type: "session.thread_status_idle" });
    if (view) return;
    if (runId) events.push({ id: `sevt_u${key}`, processed_at: at, type: "session.usage", usage: usageAt(runId) });
    events.push({ id: `sevt_s${key}`, processed_at: at, stop_details: null, stop_reason: stopReason, type: "session.status_idle" });
  };
  /** A model request was made after the tail message: it is in flight, or the run ended before it answered. */
  const awaitingModel = (t: HistoryTail | null, runId: string) =>
    Boolean(t && t.runId === runId && (t.role === "user" || (t.role === "tool" && t.openCalls.length === 0)));
  const spanStart = (prev: HistoryTail) => ({ id: `sevt_ps${prev.seq}`, processed_at: iso(prev.createdAt), type: "span.model_request_start" });

  const closeRun = (runId: string) => {
    const run = runsById.get(runId);
    // Runs older than camelRun's recent-run window are finished by construction.
    const status = run?.status ?? "completed";
    const endedAt = run?.endedAt ?? run?.startedAt;
    if (status === "running" || status === "queued") return;
    for (const intr of interrupts) {
      if (usedInterrupts.has(intr.id) || !run) continue;
      const t = Date.parse(intr.processed_at);
      if (t >= (run.startedAt ?? 0) - 1000 && t <= (run.endedAt ?? Date.now()) + 1000) {
        usedInterrupts.add(intr.id);
        background.clear();
        events.push({ ...intr });
      }
    }
    // The outcome's evaluations not placed yet (the last one, or `interrupted`), before the turn's idle.
    if (run) events.push(...outcomeEvents(run, emittedOutcome));
    if (status === "input_required") {
      // A call already confirmed is not waiting: the facade logs a confirmation just before the agent takes it.
      const waiting = input.pending.filter((p) => p.runId === runId && !confirmations.has(`sevt_t${encodeCallId(p.toolCallId)}`));
      if (waiting.length > 0) {
        idle(
          `a${encodeCallId(waiting[0]!.toolCallId)}`,
          iso(endedAt),
          { event_ids: waiting.map((p) => `sevt_t${encodeCallId(p.toolCallId)}`), type: "requires_action" },
          runId,
        );
      }
      return;
    }
    // A run that failed or was interrupted while the model was working closes that request with an error.
    if ((status === "failed" || status === "cancelled") && awaitingModel(tail, runId)) {
      const start = spanStart(tail!);
      events.push(start);
      events.push({
        id: `sevt_pf${tail!.seq}`,
        is_error: true,
        model_request_start_id: start.id,
        // The failed request's usage is not known: omitted, never reported as zeros.
        processed_at: iso(endedAt),
        type: "span.model_request_end",
      });
    }
    const code = run?.error?.code ?? "unknown";
    const overBudget = status === "failed" && code.includes("spend_limit");
    if (status === "failed") {
      events.push({
        id: `sevt_se_${runId}`,
        error: {
          message: run?.error?.message ?? "The run failed",
          retry_status: { type: "terminal" },
          type: overBudget || code === "insufficient_credits"
            ? "billing_error"
            : ["max_output_tokens", "output_limit_exceeded", "runaway_output", "model_stream_stalled", "tool_loop_detected"].includes(code)
              ? "model_request_failed_error"
              : "unknown_error",
        },
        processed_at: iso(endedAt),
        type: "session.error",
        // camelRun extension: the native run that failed (GET /v2/agents/<key>/runs/<id>).
        camelrun_run_id: runId,
      });
    }
    if (status === "completed" && background.size) {
      idle(`i_${runId}`, iso(endedAt), { type: "requires_action", event_ids: [...background].map((id) => `sevt_t${encodeCallId(id)}`) }, runId);
      return;
    }
    idle(`i_${runId}`, iso(endedAt), { type: overBudget ? "budget_reached" : status === "failed" ? "retries_exhausted" : "end_turn" }, runId);
  };

  // In the stream (`sinceMs`), a run met mid-way (its user message came before the window) was announced already.
  const enterRun = (runId: string | null, at: number, viaUserMessage: boolean) => {
    if (runId === currentRun) return;
    if (currentRun) closeRun(currentRun);
    currentRun = runId;
    if (runId && !seenRuns.has(runId)) {
      seenRuns.add(runId);
      if (viaUserMessage || input.sinceMs === undefined) running(`r_${runId}`, iso(runsById.get(runId)?.startedAt ?? at));
    }
  };

  /** A child thread's status event, as cross-posted to the primary stream. */
  const childStatus = (key: string, tid: string, name: string, at: string, idleStop?: Json) => {
    events.push(idleStop
      ? { id: `sevt_xi${key}`, agent_name: name, processed_at: at, session_thread_id: tid, stop_details: null, stop_reason: idleStop, type: "session.thread_status_idle" }
      : { id: `sevt_xr${key}`, agent_name: name, processed_at: at, session_thread_id: tid, type: "session.thread_status_running" });
  };
  /**
   * `delegate` / `spawn_agent`: a new thread, the task sent to it, and its running status. `send_message`: the follow-up
   * and the child running again. A call the roster refuses starts nothing (the coordinator gets the tool's error).
   */
  const delegationCall = (callId: string, name: string, args: Json, runId: string, at: string) => {
    const key = encodeCallId(callId);
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    if (name === "delegate" || name === "spawn_agent") {
      let slug: string;
      try {
        slug = assertDelegateAllowed(delegateRoster!, args as { definition?: string });
      } catch {
        return;
      }
      const handle = delegateHandleId(runId, callId);
      const tid = childThreadId(handle);
      const agentName = roster!.find((e) => e.slug === slug)?.name ?? slug;
      events.push({ id: `sevt_xc${key}`, agent_name: agentName, processed_at: at, session_thread_id: tid, type: "session.thread_created", workflow_run_id: null });
      events.push({ id: `sevt_xs${key}`, content: textBlocks(prompt), processed_at: at, to_agent_name: agentName, to_session_thread_id: tid, type: "agent.thread_message_sent" });
      childStatus(key, tid, agentName, at);
    } else if (name === "send_message") {
      const child = childBy(args.childId);
      if (!child) return;
      const tid = childThreadId(child.id);
      const agentName = nameOf(child, child.childAgentKey);
      events.push({ id: `sevt_xs${key}`, content: textBlocks(prompt), processed_at: at, to_agent_name: agentName, to_session_thread_id: tid, type: "agent.thread_message_sent" });
      childStatus(key, tid, agentName, at);
    }
  };
  /** A child's report (from `delegate`, `wait_agent`, or `send_message` with `wait`): the message received, then idle. */
  const delegationResult = (callId: string, name: string, text: unknown, at: string) => {
    if (name === "spawn_agent") return;
    let res: Json | null = null;
    try {
      const parsed = JSON.parse(String(text ?? ""));
      res = isObj(parsed) ? parsed : null;
    } catch {
      res = null;
    }
    if (!res) return;
    const status = res.status;
    if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
    // `delegate` returns the handle; `wait_agent` and `send_message` return the child's run record.
    const child = childBy(name === "delegate" ? res.id : res.agentId) ?? childBy(res.childAgentId);
    const handle = name === "delegate" && typeof res.id === "string" ? res.id : child?.id;
    if (!handle) return;
    const tid = childThreadId(handle);
    const agentName = nameOf(child, child?.childAgentKey ?? "agent");
    const key = encodeCallId(callId);
    const reply = typeof res.text === "string" ? res.text : "";
    if (status === "completed" && reply) {
      events.push({ id: `sevt_xm${key}`, content: textBlocks(reply), from_agent_name: agentName, from_session_thread_id: tid, processed_at: at, type: "agent.thread_message_received" });
    }
    childStatus(key, tid, agentName, at, { type: status === "completed" ? "end_turn" : "retries_exhausted" });
  };

  const hasOutcomes = input.runs.some((r) => r.outcome);
  for (const raw of expandCodemodeMessages(input.history)) {
    const msg = hasOutcomes ? attributeOutcomeRun(raw, input.runs) : raw;
    const at = msg.createdAt;
    if (msg.role === "system" || isFacadeNote(msg)) continue;
    const prev = tail;
    tail = advanceExpandedTail(tail, [msg]);
    if (msg.role === "user" && msg.runId && isOutcomeInput(msg.content.text)) {
      // The outcome grader's feedback to the agent: not the caller's message. The evaluation it follows goes here.
      enterRun(msg.runId, at, false);
      const run = runsById.get(msg.runId);
      const upTo = outcomeInputIteration(String(msg.content.text));
      if (run && upTo !== null) events.push(...outcomeEvents(run, emittedOutcome, upTo));
      continue;
    }
    if (msg.role === "user") {
      const firstOfRun = msg.runId !== null && !userMessageRuns.has(msg.runId);
      if (msg.runId) userMessageRuns.add(msg.runId);
      if (currentRun && currentRun !== msg.runId) {
        // The previous run closes on what came before this message.
        const t = tail;
        tail = prev;
        closeRun(currentRun);
        tail = t;
        currentRun = null;
      }
      // Only the runtime assigns these run ids. A normal user prompt cannot forge a client result.
      if (firstOfRun && msg.runId?.startsWith("run_tool_")) {
        const { call_id: callId, result } = JSON.parse(String(msg.content.text));
        background.delete(callId);
        const key = encodeCallId(callId);
        events.push({
          id: `sevt_r${key}`, type: "user.custom_tool_result", custom_tool_use_id: `sevt_t${key}`,
          content: Array.isArray(result?.content) ? result.content.map((block: Json) =>
            block?.type === "image" ? { type: "image", source: { type: "base64", data: block.data, media_type: block.mimeType } } : block,
          ) : textBlocks(result?.error ?? result),
          is_error: result?.is_error === true, processed_at: iso(at),
        });
        enterRun(msg.runId, at, true);
        continue;
      }
      // Anthropic: the session is running before the user.message echo.
      enterRun(msg.runId, at, true);
      const id = firstOfRun ? `sevt_u_${msg.runId}` : `sevt_u${msg.seq}`;
      if (view) {
        // A child's prompts are the coordinator's tasks and follow-ups.
        events.push({
          id,
          content: userContent(msg.content),
          from_agent_name: view.parentAgentName,
          from_session_thread_id: view.parentThreadId,
          processed_at: iso(at),
          type: "agent.thread_message_received",
        });
        continue;
      }
      const outcome = firstOfRun && msg.runId ? runsById.get(msg.runId)?.outcome : undefined;
      if (outcome) {
        // An outcome's run starts with the `user.define_outcome` echo; its description and rubric are filled in from
        // the outcome document (`fillDefineOutcomes`).
        events.push({ id, outcome_id: outcome.id, processed_at: iso(at), type: "user.define_outcome" });
        continue;
      }
      events.push({ id, content: userContent(msg.content), processed_at: iso(at), type: "user.message" });
      continue;
    }
    enterRun(msg.runId, at, false);
    if (msg.role === "assistant") {
      const text = msg.content.text;
      // One model request per assistant message; imported transcripts (no run) have none to report.
      const span = msg.runId !== null;
      const start = span ? (prev ? spanStart(prev) : { id: `sevt_pm${msg.seq}`, processed_at: iso(at), type: "span.model_request_start" }) : null;
      if (start) events.push(start);
      // Anthropic: a request that thought sends one `agent.thinking` (a progress signal, no thinking content) before its
      // `agent.message`. camelRun keeps the thinking blocks private; `content.thinking` counts them.
      if (start && typeof msg.content.thinking === "number" && msg.content.thinking > 0) {
        events.push({ id: agentThinkingId(msg, prev), processed_at: iso(at), type: "agent.thinking" });
      }
      if (typeof text === "string" && text) {
        events.push({ id: agentMessageId(messageIds, msg, prev), content: textBlocks(text), processed_at: iso(at), type: "agent.message" });
      }
      if (start) {
        const u = (msg.content.usage as ModelUsage | undefined) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        const stop = msg.content.stopReason;
        events.push({
          id: `sevt_pe${msg.seq}`,
          is_error: stop === "error" || stop === "aborted",
          model_request_start_id: start.id,
          // pi-ai's `input` is already the uncached input, as Anthropic's `input_tokens` is.
          model_usage: { cache_creation_input_tokens: u.cacheWrite, cache_read_input_tokens: u.cacheRead, input_tokens: u.input, output_tokens: u.output },
          processed_at: iso(Math.max(at, prev?.createdAt ?? 0)),
          type: "span.model_request_end",
        });
      }
      const cls = clsAt(msg.seq);
      for (const call of (msg.content.toolCalls as Array<{ id: string; name: string; args?: Json }> | undefined) ?? []) {
        const id = `sevt_t${encodeCallId(call.id)}`;
        const input = isObj(call.args) ? call.args : {};
        if (delegateRoster && (DELEGATE_TOOL_NAMES as readonly string[]).includes(call.name)) {
          // The coordinator's delegation is not a tool use in Managed Agents: it is the thread events.
          toolKinds.set(call.id, "delegate");
          delegationCall(call.id, call.name, input, msg.runId ?? "", iso(at));
          continue;
        }
        const sep = call.name.indexOf("__");
        if (cls.customTools.has(call.name)) {
          toolKinds.set(call.id, "custom");
          events.push({ id, input, name: call.name, processed_at: iso(at), type: "agent.custom_tool_use" });
          continue;
        }
        const ask = cls.askTools(call.name);
        const permission = ask ? { evaluated_permission: "ask", evaluation: { type: "always_ask" } } : { evaluated_permission: "allow", evaluation: { type: "always_allow" } };
        if (sep > 0 && cls.mcpServers.has(call.name.slice(0, sep))) {
          toolKinds.set(call.id, "mcp");
          events.push({
            id,
            input,
            mcp_server_name: call.name.slice(0, sep),
            name: call.name.slice(sep + 2),
            processed_at: iso(at),
            type: "agent.mcp_tool_use",
            ...permission,
          });
        } else {
          toolKinds.set(call.id, "builtin");
          events.push({ id, input, name: CAMEL_TO_TOOLSET[call.name] ?? call.name, processed_at: iso(at), type: "agent.tool_use", ...permission });
        }
      }
      continue;
    }
    // role === "tool"
    const cls = clsAt(msg.seq);
    const callId = String(msg.content.toolCallId ?? "");
    const toolName = String(msg.content.toolName ?? "");
    const sepAt = toolName.indexOf("__");
    const kind =
      toolKinds.get(callId) ??
      (cls.customTools.has(toolName)
        ? "custom"
        : sepAt > 0 && cls.mcpServers.has(toolName.slice(0, sepAt))
          ? "mcp"
          : "builtin");
    const content = textBlocks(msg.content.text);
    const isError = msg.content.isError === true;
    if (kind === "delegate" || (delegateRoster && (DELEGATE_TOOL_NAMES as readonly string[]).includes(toolName))) {
      if (!isError) delegationResult(callId, toolName, msg.content.text, iso(at));
      continue;
    }
    if (kind === "custom") {
      if (msg.content.backgroundClientTool === true) {
        background.add(callId);
        continue;
      }
      idle(`a${encodeCallId(callId)}`, iso(at), { event_ids: [`sevt_t${encodeCallId(callId)}`], type: "requires_action" }, msg.runId);
      events.push({
        id: `sevt_r${encodeCallId(callId)}`,
        content,
        custom_tool_use_id: `sevt_t${encodeCallId(callId)}`,
        is_error: isError,
        processed_at: iso(at),
        type: "user.custom_tool_result",
      });
      running(`c${encodeCallId(callId)}`, iso(at));
    } else {
      const toolUseId = `sevt_t${encodeCallId(callId)}`;
      const confirmation = confirmations.get(toolUseId);
      if (cls.askTools(toolName) && confirmation) {
        idle(`a${encodeCallId(callId)}`, iso(at), { event_ids: [toolUseId], type: "requires_action" }, msg.runId);
        events.push({ ...confirmation });
        running(`c${encodeCallId(callId)}`, confirmation.processed_at);
      }
      if (kind === "mcp") {
        events.push({ id: `sevt_r${encodeCallId(callId)}`, content, is_error: isError, mcp_tool_use_id: toolUseId, processed_at: iso(at), type: "agent.mcp_tool_result" });
      } else {
        events.push({ id: `sevt_r${encodeCallId(callId)}`, content, is_error: isError, processed_at: iso(at), tool_use_id: toolUseId, type: "agent.tool_result" });
      }
    }
  }
  // A running run whose newest message is its prompt or the last tool result is waiting on the model.
  // A running outcome's evaluations so far (the grader may be working now), once the answer it grades is in history:
  // the grader runs before the answer is read back, and its events follow the answer.
  for (const run of input.runs) {
    if (run.status !== "running" || !run.outcome) continue;
    if (tail?.runId === run.id && tail.role === "assistant" && tail.openCalls.length === 0) events.push(...outcomeEvents(run, emittedOutcome));
  }
  const tailRun = tail?.runId ? runsById.get(tail.runId) : undefined;
  if (tailRun?.status === "running" && !input.pending.some((p) => p.runId === tailRun.id && !p.prompt.background) && awaitingModel(tail, tailRun.id)) {
    events.push(spanStart(tail!));
  }
  if (currentRun) closeRun(currentRun);

  // Runs that produced no messages in this window (failed before the model answered, or finished
  // right after the window began) still close the turn.
  for (const run of input.runs) {
    if (seenRuns.has(run.id) || run.batchedInto) continue;
    // A run that paused on a custom tool or a confirmation after its last message was read (the stream's cursor
    // is past the tool use) still idles with requires_action.
    if (run.status === "input_required") {
      if (input.pending.some((p) => p.runId === run.id)) {
        seenRuns.add(run.id);
        closeRun(run.id);
      }
      continue;
    }
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") continue;
    if (input.sinceMs !== undefined ? (run.endedAt ?? run.startedAt) < input.sinceMs : run.status !== "failed") continue;
    seenRuns.add(run.id);
    running(`r_${run.id}`, iso(run.startedAt));
    closeRun(run.id);
  }
  for (const intr of interrupts) if (!usedInterrupts.has(intr.id)) events.push({ ...intr });
  // Confirmations whose tool use is outside this history window (the stream's window) still appear once.
  const emitted = new Set(events.map((e) => e.id as string));
  const late: Json[] = [];
  for (const conf of confirmations.values()) {
    if (emitted.has(conf.id)) continue;
    late.push({ ...conf });
    const call = conf.tool_use_id?.startsWith("sevt_t") ? conf.tool_use_id.slice("sevt_t".length) : null;
    if (call) {
      late.push({ id: `sevt_sc${call}`, processed_at: conf.processed_at, type: "session.status_running" });
      late.push({ id: `sevt_hc${call}`, processed_at: conf.processed_at, ...thread, type: "session.thread_status_running" });
    }
  }
  const mapWorkflowErrorType = (code: unknown): string => {
    const c = typeof code === "string" ? code : "";
    if (c === "workflow_timeout") return "timeout_error";
    if (c === "workflow_child_limit_exceeded") return "thread_limit_error";
    if (c === "workflow_limit_exceeded") return "max_workflow_runs_error";
    if (c === "workflow_failed" || c === "workflow_target_forbidden" || c === "workflow_budget_exceeded") return "program_error";
    return "unknown_error";
  };
  const translatedWorkflowEvents: LoggedEvent[] = [];
  if (!view && input.workflowEvents?.length) {
    const phaseStartEventIds = new Map<string, string>();
    for (const ev of input.workflowEvents) {
      if (input.sinceMs !== undefined && ev.createdAt < input.sinceMs) continue;
      const d = ev.data ?? {};
      const rawWfId = typeof d.workflowId === "string" ? d.workflowId : null;
      const wrunId = rawWfId ? workflowRunIdFor(rawWfId) : null;
      const id = `sevt_wf_${ev.seq}`;
      const processed_at = iso(ev.createdAt);
      if (ev.type === "workflow_created" && wrunId) {
        const wfName =
          typeof d.name === "string" && d.name.trim()
            ? d.name.trim()
            : `workflow_${wrunId.replace(/^wrun_/, "").slice(0, 8)}`;
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "workflow_run.created",
          workflow_run_id: wrunId,
          name: wfName,
          description: (d.description as string | null) ?? null,
          phases: Array.isArray(d.phases) ? d.phases : [],
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_status_running" && wrunId) {
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "workflow_run.status_running",
          workflow_run_id: wrunId,
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_status_idle" && wrunId) {
        // Per CMA spec (workflow-runs.md): `workflow_run.status_idle` carries no `stop_reason`.
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "workflow_run.status_idle",
          workflow_run_id: wrunId,
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_phase_started" && wrunId) {
        if (typeof d.startedEventId === "string") phaseStartEventIds.set(d.startedEventId, id);
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "workflow_run.phase_started",
          workflow_run_id: wrunId,
          workflow_run_phase_id: String(d.phaseId ?? ""),
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_phase_ended" && wrunId) {
        const startedId = typeof d.startedEventId === "string" ? (phaseStartEventIds.get(d.startedEventId) ?? d.startedEventId) : null;
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "workflow_run.phase_ended",
          workflow_run_id: wrunId,
          workflow_run_phase_id: String(d.phaseId ?? ""),
          phase_started_id: startedId,
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_child_started" && wrunId && d.retained === true && typeof d.childHandleId === "string") {
        const defSlug = typeof d.definition === "string" ? d.definition : null;
        const matchedName = defSlug && roster ? roster.find((e) => e.slug === defSlug)?.name : undefined;
        const agentName = matchedName ?? (typeof d.agentName === "string" ? d.agentName : "worker");
        const tid = childThreadId(d.childHandleId);
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "session.thread_created",
          session_thread_id: tid,
          agent_name: agentName,
          workflow_run_id: wrunId,
        } as unknown as LoggedEvent);
        translatedWorkflowEvents.push({
          id: `${id}_r`,
          processed_at,
          type: "session.thread_status_running",
          session_thread_id: tid,
          agent_name: agentName,
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_child_ended" && wrunId && d.retained === true && typeof d.childHandleId === "string") {
        const tid = childThreadId(d.childHandleId);
        const matchedChild = children.find((c) => c.id === d.childHandleId);
        const agentName = nameOf(matchedChild ?? null, "worker");
        const failed = d.status !== "completed";
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "session.thread_status_idle",
          session_thread_id: tid,
          agent_name: agentName,
          stop_details: null,
          stop_reason: { type: failed ? "retries_exhausted" : "end_turn" },
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_error") {
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "workflow_run.error",
          workflow_run_id: wrunId,
          error: {
            type: mapWorkflowErrorType(d.code),
            message: typeof d.message === "string" ? d.message : "Workflow error",
          },
        } as unknown as LoggedEvent);
      } else if (ev.type === "workflow_status_ended" && wrunId) {
        const rt = d.resultType === "completed" || d.resultType === "stopped" ? d.resultType : "error";
        const errObj = d.error && typeof d.error === "object" ? (d.error as Record<string, unknown>) : null;
        translatedWorkflowEvents.push({
          id,
          processed_at,
          type: "workflow_run.status_ended",
          workflow_run_id: wrunId,
          result:
            rt === "error"
              ? {
                  type: "error",
                  error: {
                    type: mapWorkflowErrorType(errObj?.code),
                    message: typeof errObj?.message === "string" ? errObj.message : "Workflow failed",
                  },
                }
              : { type: rt },
        } as unknown as LoggedEvent);
      }
    }
  }
  // Session updates and workflow run events go among the turns by their time.
  const placed = placeSessionUpdates(
    events,
    [
      ...input.logged.filter(
        (e) =>
          e.type === "session.updated" ||
          e.type === "system.message" ||
          e.type === "session.status_terminated" ||
          e.type === "session.thread_status_terminated" ||
          e.type === "session.error",
      ),
      ...translatedWorkflowEvents,
    ],
  );
  // In the stream a confirmation is older than the history read with it (the tool result it allowed or denied).
  return input.sinceMs !== undefined ? [...late, ...placed] : [...placed, ...late];
}

/** A run's running time in ms: camelRun's agent time (`agentMs`), else its wall-clock span for runs that predate it. */
/** A run's agent time, or null when it has none recorded (wall clock is not agent time, so it is not used instead). */
export function runActiveMs(r: RunRecord): number | null {
  if (typeof r.usage?.agentMs === "number" && Number.isFinite(r.usage.agentMs)) return Math.max(0, r.usage.agentMs);
  return null;
}

/** Sum of the runs' agent time, or null when any run has none recorded. */
export function sessionActiveSeconds(runs: RunRecord[]): number | null {
  let ms = 0;
  for (const r of runs) {
    const active = runActiveMs(r);
    if (active === null) return null;
    ms += active;
  }
  return Math.round(ms) / 1000;
}

/**
 * Session usage in Anthropic's terms. camelRun's `inputTokens` counts all input, cache reads and writes included;
 * Anthropic's `input_tokens` is the uncached input only, so the cache tokens are taken out. `active_seconds` is
 * camelRun's agent time (`agentMs`: time in `running`, not queued, waiting for a tool result or confirmation, or
 * parked), the time agent time is billed on. `server_tool_use` counts web searches a provider answered and web_fetch
 * calls.
 */
export function sumUsage(runs: RunRecord[]): Json {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let searches = 0;
  let fetches = 0;
  for (const r of runs) {
    const read = r.usage?.cacheReadTokens ?? 0;
    const write = r.usage?.cacheWriteTokens ?? 0;
    input += Math.max(0, (r.usage?.inputTokens ?? 0) - read - write);
    output += r.usage?.outputTokens ?? 0;
    cacheRead += read;
    cacheWrite += write;
    cost += r.usage?.costUsd ?? 0;
    searches += r.usage?.webSearches ?? 0;
    fetches += (r.toolCalls ?? []).filter((t) => t.name === "web_fetch").length;
  }
  return {
    active_seconds: sessionActiveSeconds(runs),
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: cacheWrite },
    cache_read_input_tokens: cacheRead,
    input_tokens: input,
    list_cost: { amount: String(Math.round(cost * 100)), currency: "USD" },
    output_tokens: output,
    server_tool_use: { web_fetch_requests: fetches, web_search_requests: searches },
  };
}

/** The largest result content a client may send (it lives in the parked task's record). */
export const MAX_TOOL_RESULT_CHARS = 1_000_000;

/**
 * Tool result content blocks to the answer stored on camelRun's pending input. Text stays text; a base64 image
 * becomes an image the model sees (camelRun's `{ type: "image", data, mimeType }`); other blocks reach the model as
 * JSON text.
 */
export function toolResultAnswer(content: unknown, isError: unknown): { content: Json[]; is_error: boolean } {
  const blocks = Array.isArray(content) ? content.filter(isObj) : [];
  const out: Json[] = blocks.map((b) => {
    if (b.type === "text" && typeof b.text === "string") return { type: "text", text: b.text };
    const src = isObj(b.source) ? b.source : null;
    if (b.type === "image" && src?.type === "base64" && typeof src.data === "string" && typeof src.media_type === "string") {
      return { type: "image", data: src.data, mimeType: src.media_type };
    }
    return { type: "text", text: JSON.stringify(b) };
  });
  return { content: out, is_error: isError === true };
}
