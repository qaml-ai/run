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
// for a run (lazy, no mass wake-up).

import { keyForId, openBoundWithKeyId, sealSecretBound, sealingSecret, vaultKeyId, vaultKeys, type ResealResult, type VaultEnv } from "../crypto.ts";
import { ApiError, type CustomToolSpec, type McpServerSpec } from "../types.ts";

export const SEALED_HEADER_PREFIX = "crsh1.";

export type ToolHeaderSealEnv = VaultEnv;

export async function CURRENT_TOOL_HEADER_KEY_ID(env: ToolHeaderSealEnv): Promise<string> {
  const keys = vaultKeys(env);
  return keys.seal === "current" ? "vs1" : vaultKeyId(sealingSecret(keys));
}

export async function toolHeaderKey(env: ToolHeaderSealEnv, kid: string): Promise<string> {
  const keys = vaultKeys(env);
  if (kid === "vs1") return keys.current;
  const key = await keyForId(keys, kid);
  if (key) return key;
  const label = /^(?:vs[0-9]{1,4}|[0-9a-f]{16})$/.test(kid) ? `"${kid}"` : "with an unrecognized id";
  throw new ApiError(500, "tool_header_key_unknown", `A stored header was sealed with key ${label}, which this deployment does not have`);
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

async function openHeader(env: ToolHeaderSealEnv, tenantId: string, owner: HeaderOwner, header: string, value: string) {
  const parsed = parseSealed(value);
  if (!parsed || !parsed.sealed.startsWith("b1.")) throw new ApiError(500, "tool_header_unsealable", `${label(owner, header)} is a malformed sealed value`);
  try {
    const keys = parsed.kid === "vs1" ? vaultKeys(env) : await toolHeaderKey(env, parsed.kid);
    return await openBoundWithKeyId(parsed.sealed, keys, aad(parsed.kid, tenantId, header));
  } catch (error) {
    if (error instanceof ApiError && error.code === "tool_header_key_unknown") {
      throw new ApiError(500, "tool_header_key_unknown", `${label(owner, header)}: ${error.message}`);
    }
    if (error instanceof ApiError) throw error;
    throw new ApiError(500, "tool_header_unsealable", `${label(owner, header)} cannot be decrypted with the configured vault keys. Set the header again`);
  }
}

async function openValue(env: ToolHeaderSealEnv, tenantId: string, owner: HeaderOwner, header: string, value: string): Promise<string> {
  return (await openHeader(env, tenantId, owner, header, value)).plaintext;
}

async function sealPlainHeader(env: ToolHeaderSealEnv, tenantId: string, header: string, value: string): Promise<string> {
  const kid = await CURRENT_TOOL_HEADER_KEY_ID(env);
  const inner = await sealSecretBound(value, sealingSecret(vaultKeys(env)), aad(kid, tenantId, header));
  return `${SEALED_HEADER_PREFIX}${kid}.${inner}`;
}

export async function resealToolHeader(env: ToolHeaderSealEnv, tenantId: string, header: string, value: string): Promise<ResealResult> {
  const { plaintext, keyId } = await openHeader(env, tenantId, { kind: "tool", name: "stored config" }, header, value);
  const changed = keyId !== await vaultKeyId(sealingSecret(vaultKeys(env)));
  return { value: changed ? await sealPlainHeader(env, tenantId, header, plaintext) : value, keyId, changed };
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
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    out[name] = isSealedHeaderValue(value) ? await openValue(env, tenantId, owner, name, value) : value;
  }
  return out;
}

async function sealValue(env: ToolHeaderSealEnv, tenantId: string, owner: HeaderOwner, header: string, value: string): Promise<string> {
  if (isSealedHeaderValue(value)) {
    // A sealed value given back (a config read and written again): kept when it opens for this header and tenant.
    try {
      await openValue(env, tenantId, owner, header, value);
    } catch (error) {
      if (error instanceof ApiError && error.code === "tool_header_key_unknown") throw error;
      throw new ApiError(400, "invalid_request", `${label(owner, header)}: a value starting with "${SEALED_HEADER_PREFIX}" is reserved for sealed values`);
    }
    return value;
  }
  return sealPlainHeader(env, tenantId, header, value);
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

export async function configNeedsHeaderRotation(env: ToolHeaderSealEnv, tenantId: string, cfg: WithHeaders): Promise<boolean> {
  const sealing = await vaultKeyId(sealingSecret(vaultKeys(env)));
  for (const item of [...(cfg.mcpServers ?? []), ...(cfg.tools ?? [])]) {
    for (const [header, value] of Object.entries(item.headers ?? {})) {
      if (!isSealedHeaderValue(value)) return true;
      if ((await openHeader(env, tenantId, { kind: "tool", name: item.name }, header, value)).keyId !== sealing) return true;
    }
  }
  return false;
}

/** The config with every header value sealed. Inputs are not changed. */
export async function sealConfigHeaders<T extends WithHeaders>(env: ToolHeaderSealEnv, tenantId: string, cfg: T): Promise<T> {
  return mapHeaders(cfg, async (owner, headers) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      out[name] = typeof value === "string" ? await sealValue(env, tenantId, owner, name, value) : value;
    }
    return out;
  });
}

/**
 * The config with every header value opened, for an RPC result another object or the Worker reads. A value that
 * can't be opened stays sealed: reads (redacted) still work, and the run or write that needs it fails by name.
 */
export async function openConfigHeaders<T extends WithHeaders>(env: ToolHeaderSealEnv, tenantId: string, cfg: T): Promise<T> {
  return mapHeaders(cfg, async (owner, headers) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (!isSealedHeaderValue(value)) {
        out[name] = value;
        continue;
      }
      try {
        out[name] = await openValue(env, tenantId, owner, name, value);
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

/** True when a stored row still has plain header values to seal lazily. */
export function needsHeaderSealing(_env: ToolHeaderSealEnv, cfg: WithHeaders): boolean {
  return headerSealState(cfg).split(",").includes("plain");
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
