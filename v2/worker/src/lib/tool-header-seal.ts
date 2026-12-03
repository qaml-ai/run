// MCP server and webhook tool headers sealed at rest (V2-L16). Each header value a Durable Object stores is sealed on
// its own with AES-GCM (`sealSecretBound`), bound to its tenant and header name, and tagged with the id of the key that
// sealed it: `crsh1.<key id>.b1.<iv>.<ciphertext>`. Header names stay readable for redaction and display.
//
// Where the values are plain and where sealed:
// - A Durable Object seals headers when it stores a config (AgentDO config, TenantDO definitions and channels) and
//   keeps them sealed in memory. The AgentDO opens them only for the outbound MCP or webhook request.
// - RPC results that carry a config (getState, getDefinition, a fork's config) are opened again first, so a sealed
//   value never reaches another object, which could still be on code from before sealing (deferred updates, 24 h).
// - API responses redact every header value to "***" (`lib/redact.ts`), as before.
//
// Rows from before sealing hold plain values: reads accept both forms, and a row is sealed on its next write or read
// for a run (lazy, no mass wake-up). TOOL_HEADER_SEALING=read stores plain values (deploy 1 of 2: every object first
// runs code that can open sealed values, so a rollback never leaves values old code can't read).
//
// Keys: `vs1` is VAULT_SECRET; `ss1` is the Secrets Store secret bound as STORE_TOOL_HEADER_KEY. TOOL_HEADER_KEY_ID
// picks the key that seals new values (default vs1); a value opens with the key id it carries, so vs1 values keep
// opening after the switch to ss1, and a rollback to vs1 still opens ss1 values while the binding stays. A key id's
// material never changes: a new key is a new id (ss2 and its own binding), never an update of a store value in place.

import { readStoreBinding, SecretSourceError, type SecretsStoreBinding } from "../../../shared/secret-sources.ts";
import { openSecretBound, sealSecretBound, vaultSecret, type VaultEnv } from "../crypto.ts";
import { ApiError, type CustomToolSpec, type McpServerSpec } from "../types.ts";

export const SEALED_HEADER_PREFIX = "crsh1.";

export interface ToolHeaderSealEnv extends VaultEnv {
  TOOL_HEADER_SEALING?: string;
  /** The key id new values are sealed with: vs1 (default) or ss1. */
  TOOL_HEADER_KEY_ID?: string;
  /** Key ss1: a Secrets Store secret (`secrets_store_secrets`). */
  STORE_TOOL_HEADER_KEY?: SecretsStoreBinding;
}

/** Key ss1's binding. */
export const TOOL_HEADER_STORE_BINDING = "STORE_TOOL_HEADER_KEY";

/**
 * The keys that seal and open headers, by key id: the one place a key comes from. `vs1` is VAULT_SECRET (a Worker
 * secret in production, an env var self-hosted); `ss1` is the Secrets Store binding STORE_TOOL_HEADER_KEY, read with
 * `await env.STORE_TOOL_HEADER_KEY.get()` on each use. Values sealed under any listed id open while its source is
 * there. An id not listed here is `tool_header_key_unknown`, never another key.
 */
const TOOL_HEADER_KEY_SOURCES: Readonly<Record<string, { source: string; read: (env: ToolHeaderSealEnv) => Promise<string> }>> = {
  vs1: { source: "VAULT_SECRET", read: async (env) => vaultSecret(env) },
  ss1: {
    source: `the Secrets Store secret bound as ${TOOL_HEADER_STORE_BINDING}`,
    read: (env) => readStoreBinding(env, TOOL_HEADER_STORE_BINDING, 'Tool header key "ss1"'),
  },
};
/** The key id when TOOL_HEADER_KEY_ID is unset. */
export const DEFAULT_TOOL_HEADER_KEY_ID = "vs1";

/** The key id that seals new values: TOOL_HEADER_KEY_ID, vs1 when unset. Another value is `invalid_setting`. */
export function currentToolHeaderKeyId(env: ToolHeaderSealEnv): string {
  const raw = env.TOOL_HEADER_KEY_ID?.trim();
  if (!raw) return DEFAULT_TOOL_HEADER_KEY_ID;
  if (!Object.hasOwn(TOOL_HEADER_KEY_SOURCES, raw)) {
    throw new ApiError(500, "invalid_setting", `TOOL_HEADER_KEY_ID must be one of ${Object.keys(TOOL_HEADER_KEY_SOURCES).join(", ")} (it is "${raw}")`);
  }
  return raw;
}

export async function toolHeaderKey(env: ToolHeaderSealEnv, kid: string): Promise<string> {
  const source = Object.hasOwn(TOOL_HEADER_KEY_SOURCES, kid) ? TOOL_HEADER_KEY_SOURCES[kid] : undefined;
  if (!source) {
    throw new ApiError(500, "tool_header_key_unknown", `A stored header was sealed with key "${kid}", which this deployment does not have`);
  }
  try {
    return await source.read(env);
  } catch (error) {
    if (error instanceof SecretSourceError) throw new ApiError(503, "tool_header_key_unavailable", `${error.message} (${error.code})`);
    throw error;
  }
}

/** Per call: each key id is read once however many headers a config has. */
type KeyReader = (kid: string) => Promise<string>;
function keyReader(env: ToolHeaderSealEnv): KeyReader {
  const keys = new Map<string, Promise<string>>();
  return (kid) => {
    let key = keys.get(kid);
    if (!key) {
      key = toolHeaderKey(env, kid);
      keys.set(kid, key);
    }
    return key;
  };
}

/** `seal` (default): new and old plain values are sealed when stored. `read`: values are stored as given; sealed ones still open. */
export function toolHeaderSealingMode(env: ToolHeaderSealEnv): "seal" | "read" {
  const raw = env.TOOL_HEADER_SEALING;
  if (raw === undefined || raw === "" || raw === "seal") return "seal";
  if (raw === "read") return "read";
  throw new ApiError(500, "invalid_setting", 'TOOL_HEADER_SEALING must be "seal" or "read"');
}

export function isSealedHeaderValue(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(SEALED_HEADER_PREFIX);
}

function parseSealed(value: string): { kid: string; sealed: string } | null {
  const rest = value.slice(SEALED_HEADER_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0) return null;
  return { kid: rest.slice(0, dot), sealed: rest.slice(dot + 1) };
}

function aad(kid: string, tenantId: string, headerName: string): string {
  return `camelrun-tool-header:${kid}:${tenantId}:${headerName.toLowerCase()}`;
}

/** Where a header is, for errors: `MCP server "crm" header "Authorization"`. Never the value. */
export type HeaderOwner = { kind: "mcp" | "tool"; name: string };

function label(owner: HeaderOwner, header: string): string {
  return `${owner.kind === "mcp" ? "MCP server" : "Webhook tool"} "${owner.name}" header "${header}"`;
}

async function openValue(keys: KeyReader, tenantId: string, owner: HeaderOwner, header: string, value: string): Promise<string> {
  const parsed = parseSealed(value);
  if (!parsed) throw new ApiError(500, "tool_header_unsealable", `${label(owner, header)} is a malformed sealed value`);
  let key: string;
  try {
    key = await keys(parsed.kid);
  } catch (error) {
    if (error instanceof ApiError && error.code === "tool_header_key_unknown") {
      throw new ApiError(500, "tool_header_key_unknown", `${label(owner, header)} was sealed with key "${parsed.kid}", which this deployment does not have`);
    }
    if (error instanceof ApiError && error.code === "tool_header_key_unavailable") {
      throw new ApiError(503, "tool_header_key_unavailable", `${label(owner, header)} was sealed with key "${parsed.kid}", which can't be read now: ${error.message}`);
    }
    throw error;
  }
  try {
    return await openSecretBound(parsed.sealed, key, aad(parsed.kid, tenantId, header));
  } catch {
    const source = TOOL_HEADER_KEY_SOURCES[parsed.kid]!.source;
    throw new ApiError(500, "tool_header_unsealable", `${label(owner, header)} can't be decrypted with key "${parsed.kid}" (was ${source} changed?). Set the header again`);
  }
}

/**
 * The headers as the outbound request sends them. Sealed values are opened; a plain value (a row from before sealing,
 * or a stateless run's own spec) is sent as stored. A value that can't be opened throws `tool_header_unsealable` or
 * `tool_header_key_unknown`, naming the server or tool and the header.
 */
export async function openToolHeaders(
  env: ToolHeaderSealEnv,
  tenantId: string,
  owner: HeaderOwner,
  headers: Record<string, string> | undefined,
): Promise<Record<string, string> | undefined> {
  if (!headers) return headers;
  const entries = Object.entries(headers);
  if (!entries.some(([, v]) => isSealedHeaderValue(v))) return headers;
  const keys = keyReader(env);
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    out[name] = isSealedHeaderValue(value) ? await openValue(keys, tenantId, owner, name, value) : value;
  }
  return out;
}

async function sealValue(env: ToolHeaderSealEnv, keys: KeyReader, tenantId: string, owner: HeaderOwner, header: string, value: string): Promise<string> {
  if (isSealedHeaderValue(value)) {
    // A sealed value given back (a config read and written again): kept when it opens for this header and tenant.
    try {
      await openValue(keys, tenantId, owner, header, value);
    } catch (error) {
      if (error instanceof ApiError && (error.code === "tool_header_key_unknown" || error.code === "tool_header_key_unavailable")) throw error;
      throw new ApiError(400, "invalid_request", `${label(owner, header)}: a value starting with "${SEALED_HEADER_PREFIX}" is reserved for sealed values`);
    }
    return value;
  }
  if (toolHeaderSealingMode(env) === "read") return value;
  const kid = currentToolHeaderKeyId(env);
  return `${SEALED_HEADER_PREFIX}${kid}.${await sealSecretBound(value, await keys(kid), aad(kid, tenantId, header))}`;
}

type WithHeaders = { mcpServers?: McpServerSpec[] | null; tools?: CustomToolSpec[] | null };

async function mapHeaders<T extends WithHeaders>(
  cfg: T,
  fn: (owner: HeaderOwner, headers: Record<string, string>) => Promise<Record<string, string>>,
): Promise<T> {
  const servers = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : null;
  const tools = Array.isArray(cfg.tools) ? cfg.tools : null;
  const hasHeaders = (items: Array<{ headers?: unknown }> | null) =>
    items?.some((i) => i && typeof i.headers === "object" && i.headers !== null && Object.keys(i.headers).length > 0);
  if (!hasHeaders(servers) && !hasHeaders(tools)) return cfg;
  const each = async <S extends { name: string; headers?: Record<string, string> }>(items: S[], kind: HeaderOwner["kind"]) =>
    Promise.all(items.map(async (item) =>
      item && item.headers && typeof item.headers === "object" && Object.keys(item.headers).length > 0
        ? { ...item, headers: await fn({ kind, name: String(item.name) }, item.headers) }
        : item));
  return {
    ...cfg,
    ...(servers ? { mcpServers: await each(servers, "mcp") } : {}),
    ...(tools ? { tools: await each(tools, "tool") } : {}),
  };
}

/** The config with every header value sealed (or, with TOOL_HEADER_SEALING=read, as given). Inputs are not changed. */
export async function sealConfigHeaders<T extends WithHeaders>(env: ToolHeaderSealEnv, tenantId: string, cfg: T): Promise<T> {
  const keys = keyReader(env);
  return mapHeaders(cfg, async (owner, headers) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      out[name] = typeof value === "string" ? await sealValue(env, keys, tenantId, owner, name, value) : value;
    }
    return out;
  });
}

/**
 * The config with every header value opened, for an RPC result another object or the Worker reads. A value that
 * can't be opened stays sealed: reads (redacted) still work, and the run or write that needs it fails by name.
 */
export async function openConfigHeaders<T extends WithHeaders>(env: ToolHeaderSealEnv, tenantId: string, cfg: T): Promise<T> {
  const keys = keyReader(env);
  return mapHeaders(cfg, async (owner, headers) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (!isSealedHeaderValue(value)) {
        out[name] = value;
        continue;
      }
      try {
        out[name] = await openValue(keys, tenantId, owner, name, value);
      } catch (error) {
        if (!(error instanceof ApiError) || !error.code.startsWith("tool_header_")) throw error;
        out[name] = value;
      }
    }
    return out;
  });
}

/**
 * What a stored row holds, for its `headers_sealed_by` column: "" no header values; the key ids that sealed them,
 * comma-separated and sorted; with "plain" listed when any value is still plain (a row the lazy migration must seal).
 */
export function headerSealState(cfg: WithHeaders): string {
  const ids = new Set<string>();
  for (const item of [...(Array.isArray(cfg.mcpServers) ? cfg.mcpServers : []), ...(Array.isArray(cfg.tools) ? cfg.tools : [])]) {
    if (!item?.headers || typeof item.headers !== "object") continue;
    for (const value of Object.values(item.headers)) {
      if (isSealedHeaderValue(value)) ids.add(parseSealed(value)?.kid ?? "malformed");
      else ids.add("plain");
    }
  }
  return [...ids].sort().join(",");
}

/** True when a stored row still has plain header values the current mode would seal. */
export function needsHeaderSealing(env: ToolHeaderSealEnv, cfg: WithHeaders): boolean {
  return toolHeaderSealingMode(env) === "seal" && headerSealState(cfg).split(",").includes("plain");
}

function parseConfigJson(json: string): WithHeaders | null {
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as WithHeaders : null;
  } catch {
    return null;
  }
}

/** A channel's stored agent config (JSON text) with its header values sealed; text that isn't a config is kept. */
export async function sealConfigJson(env: ToolHeaderSealEnv, tenantId: string, json: string): Promise<string> {
  const cfg = parseConfigJson(json);
  if (!cfg) return json;
  const sealed = await sealConfigHeaders(env, tenantId, cfg);
  return sealed === cfg ? json : JSON.stringify(sealed);
}

export function configJsonNeedsSealing(env: ToolHeaderSealEnv, json: string): boolean {
  const cfg = parseConfigJson(json);
  return cfg !== null && needsHeaderSealing(env, cfg);
}

export function configJsonSealState(json: string): string {
  const cfg = parseConfigJson(json);
  return cfg ? headerSealState(cfg) : "";
}
