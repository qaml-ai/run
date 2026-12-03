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

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BadRequestError, ConfigError, fromApiError, toApiError, type DomainError } from "../effect/errors.ts";
import { openSecretBound, sealSecretBound, vaultSecret, type VaultEnv } from "../crypto.ts";
import { ApiError, type CustomToolSpec, type McpServerSpec } from "../types.ts";

export const SEALED_HEADER_PREFIX = "crsh1.";

export interface ToolHeaderSealEnv extends VaultEnv {
  TOOL_HEADER_SEALING?: string;
}

/**
 * The keys that seal and open headers, by key id: the one place a key comes from. Today `vs1` is VAULT_SECRET (a
 * Worker secret in production, an env var self-hosted). A new source (a Secrets Store binding, read with
 * `await env.X.get()`) is a new id here and becomes CURRENT_TOOL_HEADER_KEY_ID; values sealed under an older id still
 * open while its source stays listed. An id not listed here is `tool_header_key_unknown`, never another key.
 */
const TOOL_HEADER_KEY_SOURCES: Readonly<Record<string, (env: ToolHeaderSealEnv) => Promise<string>>> = {
  vs1: async (env) => vaultSecret(env),
};
export const CURRENT_TOOL_HEADER_KEY_ID = "vs1";

class HeaderCryptoError extends Schema.TaggedError<HeaderCryptoError>()("HeaderCryptoError", { cause: Schema.Unknown }) {}

type HeaderError = DomainError | HeaderCryptoError;

const headerError = (cause: unknown): HeaderError =>
  cause instanceof ApiError ? fromApiError(cause) : new HeaderCryptoError({ cause });

const run = <A>(effect: Effect.Effect<A, HeaderError>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.mapError((error) =>
    error._tag === "HeaderCryptoError" ? error.cause : toApiError(error))));

const getKey = Effect.fn("ToolHeaderSeal.getKey")(function*(env: ToolHeaderSealEnv, kid: string) {
  const source = Object.hasOwn(TOOL_HEADER_KEY_SOURCES, kid) ? TOOL_HEADER_KEY_SOURCES[kid] : undefined;
  if (!source) {
    return yield* new ConfigError({
      code: "tool_header_key_unknown",
      message: `A stored header was sealed with key "${kid}", which this deployment does not have`,
    });
  }
  return yield* Effect.tryPromise({ try: () => source(env), catch: headerError });
});

export function toolHeaderKey(env: ToolHeaderSealEnv, kid: string): Promise<string> {
  return run(getKey(env, kid));
}

function sealingMode(env: ToolHeaderSealEnv): "seal" | "read" | ConfigError {
  const raw = env.TOOL_HEADER_SEALING;
  if (raw === undefined || raw === "" || raw === "seal") return "seal";
  if (raw === "read") return "read";
  return new ConfigError({ code: "invalid_setting", message: 'TOOL_HEADER_SEALING must be "seal" or "read"' });
}

/** `seal` (default): new and old plain values are sealed when stored. `read`: values are stored as given; sealed ones still open. */
export function toolHeaderSealingMode(env: ToolHeaderSealEnv): "seal" | "read" {
  const mode = sealingMode(env);
  if (mode instanceof ConfigError) throw toApiError(mode);
  return mode;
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

const openValue = Effect.fn("ToolHeaderSeal.open")(function*(
  env: ToolHeaderSealEnv, tenantId: string, owner: HeaderOwner, header: string, value: string,
) {
  const parsed = parseSealed(value);
  if (!parsed) return yield* new ConfigError({ code: "tool_header_unsealable", message: `${label(owner, header)} is a malformed sealed value` });
  const key = yield* getKey(env, parsed.kid).pipe(Effect.mapError((error) =>
    error._tag === "ConfigError" && error.code === "tool_header_key_unknown"
      ? new ConfigError({
        code: error.code,
        message: `${label(owner, header)} was sealed with key "${parsed.kid}", which this deployment does not have`,
      })
      : error));
  return yield* Effect.tryPromise({
    try: () => openSecretBound(parsed.sealed, key, aad(parsed.kid, tenantId, header)),
    catch: () => new ConfigError({
      code: "tool_header_unsealable",
      message: `${label(owner, header)} can't be decrypted with key "${parsed.kid}" (was VAULT_SECRET changed?). Set the header again`,
    }),
  });
});

const openHeaders = Effect.fn("ToolHeaderSeal.openHeaders")(function*(
  env: ToolHeaderSealEnv, tenantId: string, owner: HeaderOwner, headers: Record<string, string> | undefined,
) {
  if (!headers) return headers;
  const entries = Object.entries(headers);
  if (!entries.some(([, v]) => isSealedHeaderValue(v))) return headers;
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    out[name] = isSealedHeaderValue(value) ? yield* openValue(env, tenantId, owner, name, value) : value;
  }
  return out;
});

/**
 * The headers as the outbound request sends them. Sealed values are opened; a plain value (a row from before sealing,
 * or a stateless run's own spec) is sent as stored. A value that can't be opened throws `tool_header_unsealable` or
 * `tool_header_key_unknown`, naming the server or tool and the header.
 */
export function openToolHeaders(
  env: ToolHeaderSealEnv,
  tenantId: string,
  owner: HeaderOwner,
  headers: Record<string, string> | undefined,
): Promise<Record<string, string> | undefined> {
  return run(openHeaders(env, tenantId, owner, headers));
}

const sealValue = Effect.fn("ToolHeaderSeal.seal")(function*(
  env: ToolHeaderSealEnv, tenantId: string, owner: HeaderOwner, header: string, value: string,
) {
  if (isSealedHeaderValue(value)) {
    // A sealed value given back (a config read and written again): kept when it opens for this header and tenant.
    yield* openValue(env, tenantId, owner, header, value).pipe(Effect.mapError((error) =>
      error._tag === "ConfigError" && error.code === "tool_header_key_unknown"
        ? error
        : new BadRequestError({
          code: "invalid_request",
          message: `${label(owner, header)}: a value starting with "${SEALED_HEADER_PREFIX}" is reserved for sealed values`,
        })));
    return value;
  }
  const mode = sealingMode(env);
  if (mode instanceof ConfigError) return yield* mode;
  if (mode === "read") return value;
  const kid = CURRENT_TOOL_HEADER_KEY_ID;
  const key = yield* getKey(env, kid);
  const sealed = yield* Effect.tryPromise({ try: () => sealSecretBound(value, key, aad(kid, tenantId, header)), catch: headerError });
  return `${SEALED_HEADER_PREFIX}${kid}.${sealed}`;
});

type WithHeaders = { mcpServers?: McpServerSpec[] | null; tools?: CustomToolSpec[] | null };

const mapHeaders = Effect.fn("ToolHeaderSeal.mapHeaders")(function*<T extends WithHeaders>(
  cfg: T,
  fn: (owner: HeaderOwner, headers: Record<string, string>) => Effect.Effect<Record<string, string>, HeaderError>,
) {
  const servers = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : null;
  const tools = Array.isArray(cfg.tools) ? cfg.tools : null;
  const hasHeaders = (items: Array<{ headers?: unknown }> | null) =>
    items?.some((item) => item && typeof item.headers === "object" && item.headers !== null && Object.keys(item.headers).length > 0);
  if (!hasHeaders(servers) && !hasHeaders(tools)) return cfg;
  const each = <S extends { name: string; headers?: Record<string, string> }>(items: S[], kind: HeaderOwner["kind"]) =>
    Effect.forEach(items, (item) =>
      item && item.headers && typeof item.headers === "object" && Object.keys(item.headers).length > 0
        ? fn({ kind, name: String(item.name) }, item.headers).pipe(Effect.map((headers) => ({ ...item, headers })))
        : Effect.succeed(item), { concurrency: "unbounded" });
  return {
    ...cfg,
    ...(servers ? { mcpServers: yield* each(servers, "mcp") } : {}),
    ...(tools ? { tools: yield* each(tools, "tool") } : {}),
  };
});

const sealConfig = <T extends WithHeaders>(env: ToolHeaderSealEnv, tenantId: string, cfg: T) =>
  mapHeaders(cfg, (owner, headers) => Effect.gen(function*() {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      out[name] = typeof value === "string" ? yield* sealValue(env, tenantId, owner, name, value) : value;
    }
    return out;
  }));

/** The config with every header value sealed (or, with TOOL_HEADER_SEALING=read, as given). Inputs are not changed. */
export function sealConfigHeaders<T extends WithHeaders>(env: ToolHeaderSealEnv, tenantId: string, cfg: T): Promise<T> {
  return run(sealConfig(env, tenantId, cfg));
}

/**
 * The config with every header value opened, for an RPC result another object or the Worker reads. A value that
 * can't be opened stays sealed: reads (redacted) still work, and the run or write that needs it fails by name.
 */
export function openConfigHeaders<T extends WithHeaders>(env: ToolHeaderSealEnv, tenantId: string, cfg: T): Promise<T> {
  return run(mapHeaders(cfg, (owner, headers) => Effect.gen(function*() {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      out[name] = !isSealedHeaderValue(value) ? value : yield* openValue(env, tenantId, owner, name, value).pipe(
        Effect.catchIf((error) => error._tag !== "HeaderCryptoError" && error.code.startsWith("tool_header_"), () => Effect.succeed(value)),
      );
    }
    return out;
  })));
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

const decodeConfigJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function parseConfigJson(json: string): WithHeaders | null {
  const parsed = Option.getOrUndefined(decodeConfigJson(json));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as WithHeaders : null;
}

const sealJson = Effect.fn("ToolHeaderSeal.sealConfigJson")(function*(env: ToolHeaderSealEnv, tenantId: string, json: string) {
  const cfg = parseConfigJson(json);
  if (!cfg) return json;
  const sealed = yield* sealConfig(env, tenantId, cfg);
  return sealed === cfg ? json : JSON.stringify(sealed);
});

/** A channel's stored agent config (JSON text) with its header values sealed; text that isn't a config is kept. */
export function sealConfigJson(env: ToolHeaderSealEnv, tenantId: string, json: string): Promise<string> {
  return run(sealJson(env, tenantId, json));
}

export function configJsonNeedsSealing(env: ToolHeaderSealEnv, json: string): boolean {
  const cfg = parseConfigJson(json);
  return cfg !== null && needsHeaderSealing(env, cfg);
}

export function configJsonSealState(json: string): string {
  const cfg = parseConfigJson(json);
  return cfg ? headerSealState(cfg) : "";
}
