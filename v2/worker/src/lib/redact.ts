// Redaction for agent, definition and run config returned to callers. MCP server headers, webhook tool headers and
// verify.env values are write-only secrets: a read returns each key with the value "***", and secret-named fields are
// masked the same way. URLs keep their shape but lose userinfo and credential-looking query values (`?api_key=…`).

import type { TenantDO } from "../tenant-do.ts";
import { ApiError, type AgentUpsertInput } from "../types.ts";
import { scrubRunVerification, scrubVerifyOutput, type ScrubbableVerification } from "./verify-scrub.ts";
import { boundRunFilesChanged } from "./files-changed.ts";

const SECRET_KEY_RE =
  /^(?:token|agentToken|repoToken|sealedToken|password|authorization(?:_?token)?|api_?key|(?:anthropic|openai|langsmith)_?api_?key|(?:access|refresh|session)_?token|(?:client|notify|signing|webhook|private)_?(?:secret|key)|secret(?:_?(?:key|value|access_?key))?|accessKeySecret)$/i;
export const REDACTED = "***";

function redactHeaderRecord(headers: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.keys(headers).map((k) => [k, REDACTED]));
}

export function redactSecretObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecretObject);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "url" && typeof item === "string") {
      out[key] = redactUrl(item);
    } else if (key === "headers" && item != null) {
      out[key] = typeof item === "object" && !Array.isArray(item) ? redactHeaderRecord(item as Record<string, unknown>) : REDACTED;
    } else if (SECRET_KEY_RE.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactSecretObject(item);
    }
  }
  return out;
}

export interface RedactVerifyOptions {
  /**
   * When true (run records), scrub known `verify.env` values from `verify.command` before masking `verify.env`.
   * Kept false for agent and definition configs so read-modify-write and run-level `command`/`cwd` matching stay lossless.
   */
  scrubCommand?: boolean;
}

function stringEnvRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

export function redactVerifySpec<T>(verify: T, opts: RedactVerifyOptions = {}): T {
  if (!verify || typeof verify !== "object" || Array.isArray(verify)) return verify;
  const spec = verify as Record<string, unknown>;
  if (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env)) return verify;
  const env = spec.env as Record<string, unknown>;
  const nextCommand =
    opts.scrubCommand && typeof spec.command === "string"
      ? scrubVerifyOutput(spec.command, stringEnvRecord(env))
      : spec.command;
  return {
    ...spec,
    ...(typeof nextCommand === "string" ? { command: nextCommand } : {}),
    env: redactHeaderRecord(env),
  } as T;
}

export function redactRunRecord<T extends { verify?: unknown; verification?: unknown }>(run: T): T {
  if (!run || typeof run !== "object") return run;
  if (run.verify === undefined && run.verification === undefined) return run;
  const rawEnv =
    run.verify && typeof run.verify === "object" && !Array.isArray(run.verify)
      ? stringEnvRecord((run.verify as Record<string, unknown>).env)
      : undefined;
  const verify = run.verify !== undefined ? redactVerifySpec(run.verify, { scrubCommand: true }) : run.verify;
  const verification =
    rawEnv && run.verification && typeof run.verification === "object" && !Array.isArray(run.verification)
      ? scrubRunVerification(run.verification as ScrubbableVerification, rawEnv)
      : run.verification;
  if (verify === run.verify && verification === run.verification) return run;
  return {
    ...run,
    ...(run.verify !== undefined ? { verify } : {}),
    ...(run.verification !== undefined ? { verification } : {}),
  };
}

/**
 * A run record as the REST API returns it: secrets redacted (redactRunRecord) and `filesChanged` bounded, with its
 * count fields (lib/files-changed.ts). The stored record keeps every path.
 */
export function publicRunRecord<T extends { verify?: unknown; verification?: unknown; filesChanged?: readonly string[] | null }>(run: T): T {
  return boundRunFilesChanged(redactRunRecord(run));
}

export function redactAgentConfigFields<T extends {
  agentToken?: unknown;
  sealedToken?: unknown;
  mcpServers?: unknown;
  tools?: unknown;
  verify?: unknown;
  lastRun?: unknown;
  egressSecrets?: unknown;
  githubRepos?: unknown;
}>(obj: T): T {
  const copy = { ...obj };
  // A token is never read back (stored configs do not hold one; this is the backstop).
  if (Array.isArray(copy.githubRepos)) {
    copy.githubRepos = copy.githubRepos.map((r) => (r && typeof r === "object" ? (({ token: _t, ...rest }) => rest)(r as Record<string, unknown>) : r));
  }
  delete copy.agentToken;
  delete copy.sealedToken;
  // Bound credentials' placeholders are the sandbox's alone: never in an API read (the attachments, keys and
  // variable names only, stay as `credentials`).
  delete copy.egressSecrets;
  if (Array.isArray(copy.mcpServers)) copy.mcpServers = copy.mcpServers.map((s) => redactSecretObject(s));
  if (Array.isArray(copy.tools)) copy.tools = copy.tools.map((t) => redactSecretObject(t));
  if (copy.verify !== undefined) copy.verify = redactVerifySpec(copy.verify);
  if (copy.lastRun && typeof copy.lastRun === "object") copy.lastRun = publicRunRecord(copy.lastRun as { verify?: unknown; verification?: unknown; filesChanged?: string[] });
  return copy;
}

export function redactDefinition<T extends { config: AgentUpsertInput }>(def: T): T {
  const view = redactV3Agent(def);
  delete view.config.handoffTools;
  return view;
}

export function redactV3Agent<T extends { config: AgentUpsertInput }>(def: T): T {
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
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return REDACTED;
  }
  let changed = false;
  if (u.username || u.password) {
    if (requireSavedValues && (u.username === REDACTED || u.password === REDACTED)) return undefined;
    u.username = REDACTED;
    u.password = "";
    changed = true;
  }
  for (const k of [...new Set(u.searchParams.keys())]) {
    if (SECRET_PARAM_RE.test(k) || /^(apikey|api_key|access_token|key|token)$/i.test(k)) {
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
  if (typeof url !== "string") return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export interface RestoreVerifyOptions {
  /**
   * When true (run-level `verify` on `POST /v2/agents/:idOrKey/runs`), a saved default value is kept only when
   * `command` and `cwd` match the saved default, so a run cannot redirect a hidden variable to another command or cwd.
   */
  requireSameCommandAndCwd?: boolean;
}

export function verifyHasRedactedValue(verify: unknown): boolean {
  if (!verify || typeof verify !== "object" || Array.isArray(verify)) return false;
  const env = (verify as Record<string, unknown>).env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return false;
  return Object.values(env as Record<string, unknown>).some((value) => value === REDACTED);
}

function restoreVerifyIntoErrors<T>(
  incoming: T,
  sources: ReadonlyArray<unknown>,
  errors: string[],
  opts: RestoreVerifyOptions = {},
): T {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return incoming;
  const spec = incoming as Record<string, unknown>;
  if (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env)) return incoming;
  const entries = Object.entries(spec.env as Record<string, unknown>);
  if (!entries.some(([, value]) => value === REDACTED)) return incoming;

  const restoredEnv: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (value !== REDACTED) {
      restoredEnv[key] = value;
      continue;
    }
    let matched = false;
    let scopeChanged = false;
    for (const rawSource of sources) {
      if (!rawSource || typeof rawSource !== "object" || Array.isArray(rawSource)) continue;
      const src = rawSource as Record<string, unknown>;
      if (!src.env || typeof src.env !== "object" || Array.isArray(src.env)) continue;
      if (!Object.hasOwn(src.env, key)) continue;
      const saved = (src.env as Record<string, unknown>)[key];
      if (typeof saved !== "string" || saved === REDACTED) continue;
      if (opts.requireSameCommandAndCwd && (src.command !== spec.command || (src.cwd ?? undefined) !== (spec.cwd ?? undefined))) {
        scopeChanged = true;
        continue;
      }
      restoredEnv[key] = saved;
      matched = true;
      break;
    }
    if (!matched) {
      restoredEnv[key] = value;
      if (scopeChanged) {
        errors.push(`Verify env "${key}": command or cwd differs from the agent default, so its saved value can't be kept. Enter the value again.`);
      } else {
        errors.push(`Verify env "${key}" is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again.`);
      }
    }
  }
  return { ...spec, env: restoredEnv } as T;
}

/**
 * Restore `"***"` placeholders in `verify.env` from `sources` in priority order; throws `400 redacted_value_unmatched`
 * if any placeholder has no saved non-placeholder value to keep.
 */
export function restoreVerifySpec<T>(
  incoming: T,
  sources: ReadonlyArray<unknown>,
  opts: RestoreVerifyOptions = {},
): T {
  const errors: string[] = [];
  const restored = restoreVerifyIntoErrors(incoming, sources, errors, opts);
  if (errors.length) {
    const suffix = errors.length > 1 ? ` (${errors.length - 1} more like it)` : "";
    throw new ApiError(400, "redacted_value_unmatched", errors[0] + suffix);
  }
  return restored;
}

/**
 * Restore only placeholders present in the submitted items, using sources in priority order. A saved value is kept
 * only for an item of the same name whose URL keeps the saved URL's origin, so a write can't send a hidden secret to
 * another host; a name used twice in the config or in a source matches nothing. Also restores `verify.env` keys.
 */
export function restoreRedactedSecrets(
  incoming: AgentUpsertInput,
  sources: ReadonlyArray<AgentUpsertInput | null | undefined>,
  options?: { onlyMaskedFields?: boolean },
): AgentUpsertInput {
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
      // Session patches can contain literal "***" in tool descriptions and JSON Schema defaults.
      // Only interpret placeholders in fields that redactSecretObject masks on read.
      if (options?.onlyMaskedFields && !isMaskedUrl && !isHeader && key !== "headers" &&
        !(typeof key === "string" && SECRET_KEY_RE.test(key))) return value;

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
  if (incoming.verify !== undefined) {
    result.verify = restoreVerifyIntoErrors(incoming.verify, sources.map(source => source?.verify), errors);
  }
  if (errors.length) {
    const suffix = errors.length > 1 ? ` (${errors.length - 1} more like it)` : "";
    throw new ApiError(400, "redacted_value_unmatched", errors[0] + suffix);
  }
  return result;
}

export async function restoreDefinitionForWrite(
  tenant: Pick<TenantDO, "getDefinition">,
  slug: string,
  incoming: AgentUpsertInput,
  secretsFrom?: string,
): Promise<AgentUpsertInput> {
  if (!JSON.stringify([incoming.mcpServers, incoming.tools, incoming.verify]).includes(REDACTED)) return incoming;
  // Separate RPCs work with older TenantDOs. A concurrent write can restore a prior saved value, never a placeholder.
  const [current, source] = await Promise.all([
    tenant.getDefinition(slug),
    secretsFrom === undefined ? null : tenant.getDefinition(secretsFrom),
  ]);
  if (secretsFrom !== undefined && !source) {
    throw new ApiError(404, "definition_not_found", `Definition '${secretsFrom}' (secretsFrom) not found`);
  }
  return restoreRedactedSecrets(incoming, [current?.config, source?.config]);
}

