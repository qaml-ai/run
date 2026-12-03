// Redaction for agent and definition config returned to callers. MCP server and webhook tool headers are write-only
// secrets: a read returns each header name with the value "***", and secret-named fields are masked the same way.
// URLs keep their shape but lose userinfo and credential-looking query values (`?api_key=…`).

import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { BadRequestError, NotFoundError, toApiError } from "../effect/errors.ts";
import type { TenantDO } from "../tenant-do.ts";
import type { AgentUpsertInput } from "../types.ts";

const SECRET_KEY_RE = /^(token|agentToken|sealedToken|apiKey|secret|password|authorization)$/i;
const parseUrl = Schema.decodeUnknownOption(Schema.URLFromString);
export const REDACTED = "***";

export function redactSecretObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecretObject);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "url" && typeof item === "string") {
      out[key] = redactUrl(item);
    } else if (key === "headers" && item && typeof item === "object" && !Array.isArray(item)) {
      out[key] = Object.fromEntries(Object.keys(item).map((name) => [name, REDACTED]));
    } else if (SECRET_KEY_RE.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactSecretObject(item);
    }
  }
  return out;
}

export function redactAgentConfigFields<T extends {
  agentToken?: unknown;
  sealedToken?: unknown;
  mcpServers?: unknown;
  tools?: unknown;
}>(obj: T): T {
  const copy = { ...obj };
  delete copy.agentToken;
  delete copy.sealedToken;
  if (Array.isArray(copy.mcpServers)) copy.mcpServers = copy.mcpServers.map((s) => redactSecretObject(s));
  if (Array.isArray(copy.tools)) copy.tools = copy.tools.map((t) => redactSecretObject(t));
  return copy;
}

export function redactDefinition<T extends { config: AgentUpsertInput }>(def: T): T {
  return { ...def, config: redactAgentConfigFields(def.config) };
}

/** Query parameters whose values are credentials in MCP URLs people paste (`?api_key=…`, `?token=…`). */
const SECRET_PARAM_RE = /(^|[_.-])(key|apikey|token|secret|password|passwd|pwd|auth|authorization|signature|sig|credential|credentials|code|session)s?$/i;

/** An MCP URL as reads return it: credential-looking query values and any userinfo masked. */
export function redactUrl(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  return maskUrl(raw, false);
}

// A previously saved placeholder cannot supply the credential for a new write.
function maskUrl(raw: string, requireSavedValues: boolean): string | undefined {
  const parsed = parseUrl(raw);
  if (parsed._tag === "None") return REDACTED;
  const u = parsed.value;
  let changed = false;
  if (u.username || u.password) {
    if (requireSavedValues && (u.username === REDACTED || u.password === REDACTED)) return undefined;
    u.username = REDACTED;
    u.password = "";
    changed = true;
  }
  for (const k of [...new Set(u.searchParams.keys())]) {
    if (SECRET_PARAM_RE.test(k)) {
      if (requireSavedValues && u.searchParams.getAll(k).includes(REDACTED)) return undefined;
      u.searchParams.set(k, REDACTED);
      changed = true;
    }
  }
  return changed ? u.toString().replace(/%2A%2A%2A/g, REDACTED) : raw;
}

function savedValueAt(value: unknown, path: (string | number)[]): unknown {
  for (const key of path) {
    if (!value || typeof value !== "object" || Array.isArray(value) !== (typeof key === "number") || !Object.hasOwn(value, key)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function urlOrigin(url: unknown): string | null {
  const parsed = parseUrl(url);
  return parsed._tag === "Some" ? parsed.value.origin : null;
}

/**
 * Restore only placeholders present in the submitted items, using sources in priority order. A saved value is kept
 * only for an item of the same name whose URL keeps the saved URL's origin, so a write can't send a hidden secret to
 * another host; a name used twice in the config or in a source matches nothing.
 */
export function restoreRedactedSecrets(
  incoming: AgentUpsertInput,
  sources: ReadonlyArray<AgentUpsertInput | null | undefined>,
): AgentUpsertInput {
  return Effect.runSync(restoreRedactedSecretsEffect(incoming, sources).pipe(
    Effect.map((config) => Redacted.value(config)), Effect.mapError(toApiError),
  ));
}

/** Keep the result redacted in Effect logs until the write unwraps it. */
export const restoreRedactedSecretsEffect = Effect.fn("Definition.restoreRedactedSecrets")(function*(
  incoming: AgentUpsertInput,
  sources: ReadonlyArray<AgentUpsertInput | null | undefined>,
) {
  const errors: string[] = [];
  const named = (items: unknown, name: string) =>
    Array.isArray(items) ? items.filter(candidate => candidate?.name === name) : [];
  function restoreItem<T extends { name: string; url?: string }>(item: T, field: "mcpServers" | "tools"): T {
    let ambiguous = named(incoming[field], item?.name).length > 1;
    let movedHost = false;
    const matches = sources.map(source => {
      const same = named(source?.[field], item?.name);
      if (same.length > 1) ambiguous = true;
      if (ambiguous || same.length !== 1) return undefined;
      if (urlOrigin(same[0].url) !== urlOrigin(item.url)) {
        movedHost = true;
        return undefined;
      }
      return same[0];
    });

    function walk(value: unknown, path: (string | number)[]): unknown {
      if (Array.isArray(value)) return value.map((entry, i) => walk(entry, [...path, i]));
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, walk(entry, [...path, key])]));
      }
      const key = path.at(-1);
      const isHeader = path.at(-2) === "headers" && typeof key === "string";
      const isMaskedUrl = !isHeader && key === "url" && typeof value === "string" && value.includes(REDACTED);
      if (!isMaskedUrl && value !== REDACTED) return value;

      for (const match of matches) {
        const saved = savedValueAt(match, path);
        if (saved === undefined || saved === REDACTED) continue;
        if (!isMaskedUrl || (typeof saved === "string" && maskUrl(saved, true) === value)) return saved;
      }
      const label = `${field === "mcpServers" ? "MCP server" : "Tool"} "${item.name}"`;
      if (ambiguous) {
        errors.push(`${label}: more than one has this name, so its saved values can't be matched. Give each its own name, or enter the values again.`);
      } else if (movedHost && !matches.some(Boolean)) {
        errors.push(`${label}: its URL now points to another host, so its saved values can't be kept. Enter them again.`);
      } else if (isMaskedUrl) {
        errors.push(`${label}: its URL has "***" in it, which stands for a saved value, but it doesn't match the saved URL. Enter the URL again.`);
      } else {
        const location = isHeader ? `header "${key}"` : `"${path.join(".")}"`;
        errors.push(`${label}: ${location} is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again.`);
      }
      return value;
    }
    return walk(item, []) as T;
  }

  const result = { ...incoming };
  if (Array.isArray(incoming.mcpServers)) result.mcpServers = incoming.mcpServers.map(item => restoreItem(item, "mcpServers"));
  if (Array.isArray(incoming.tools)) result.tools = incoming.tools.map(item => restoreItem(item, "tools"));
  if (errors.length) {
    const suffix = errors.length > 1 ? ` (${errors.length - 1} more like it)` : "";
    return yield* new BadRequestError({ code: "redacted_value_unmatched", message: errors[0] + suffix });
  }
  return Redacted.make(result);
});

export const restoreDefinitionForWriteEffect = Effect.fn("Definition.restoreForWrite")(function*(
  tenant: Pick<TenantDO, "getDefinition">,
  slug: string,
  incoming: AgentUpsertInput,
  secretsFrom?: string,
) {
  if (!JSON.stringify([incoming.mcpServers, incoming.tools]).includes(REDACTED)) return Redacted.make(incoming);
  // Separate RPCs work with older TenantDOs. A concurrent write can restore a prior saved value, never a placeholder.
  const [current, source] = yield* Effect.promise(() => Promise.all([
    tenant.getDefinition(slug),
    secretsFrom === undefined ? null : tenant.getDefinition(secretsFrom),
  ]));
  if (secretsFrom !== undefined && !source) {
    return yield* new NotFoundError({
      code: "definition_not_found", message: `Definition '${secretsFrom}' (secretsFrom) not found`,
    });
  }
  return yield* restoreRedactedSecretsEffect(incoming, [current?.config, source?.config]);
});

export function restoreDefinitionForWrite(
  tenant: Pick<TenantDO, "getDefinition">,
  slug: string,
  incoming: AgentUpsertInput,
  secretsFrom?: string,
): Promise<AgentUpsertInput> {
  return Effect.runPromise(restoreDefinitionForWriteEffect(tenant, slug, incoming, secretsFrom).pipe(
    Effect.map((config) => Redacted.value(config)), Effect.mapError(toApiError),
  ));
}

