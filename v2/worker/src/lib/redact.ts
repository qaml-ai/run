// Redaction for agent and definition config returned to callers. MCP server and webhook tool headers are write-only
// secrets: a read returns each header name with the value "***", and secret-named fields are masked the same way.
// URLs keep their shape but lose userinfo and credential-looking query values (`?api_key=…`).

const SECRET_KEY_RE = /^(token|agentToken|sealedToken|apiKey|secret|password|authorization)$/i;

function redactHeaderRecord(headers: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.keys(headers).map((k) => [k, "***"]));
}

export function redactSecretObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecretObject);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "url" && typeof item === "string") {
      out[key] = redactUrl(item);
    } else if (key === "headers" && item && typeof item === "object" && !Array.isArray(item)) {
      out[key] = redactHeaderRecord(item as Record<string, unknown>);
    } else if (SECRET_KEY_RE.test(key)) {
      out[key] = "***";
    } else {
      out[key] = redactSecretObject(item);
    }
  }
  return out;
}

export function redactAgentConfigFields<T extends Record<string, unknown>>(obj: T): T {
  const copy: Record<string, unknown> = { ...obj };
  delete copy.agentToken;
  delete copy.sealedToken;
  if (Array.isArray(copy.mcpServers)) copy.mcpServers = copy.mcpServers.map((s) => redactSecretObject(s));
  if (Array.isArray(copy.tools)) copy.tools = copy.tools.map((t) => redactSecretObject(t));
  return copy as T;
}

export function redactDefinition<T extends { config: Record<string, unknown> }>(def: T): T {
  return { ...def, config: redactAgentConfigFields(def.config) };
}

/** Query parameters whose values are credentials in MCP URLs people paste (`?api_key=…`, `?token=…`). */
const SECRET_PARAM_RE = /(^|[_.-])(key|apikey|token|secret|password|passwd|pwd|auth|authorization|signature|sig|credential|credentials|code|session)s?$/i;
export const REDACTED = "***";

/** An MCP URL as reads return it: credential-looking query values and any userinfo masked. */
export function redactUrl(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return REDACTED;
  }
  let changed = false;
  if (u.username || u.password) {
    u.username = REDACTED;
    u.password = "";
    changed = true;
  }
  for (const k of [...new Set(u.searchParams.keys())]) {
    if (SECRET_PARAM_RE.test(k) || /^(apikey|api_key|access_token|key|token)$/i.test(k)) {
      u.searchParams.set(k, REDACTED);
      changed = true;
    }
  }
  return changed ? u.toString().replace(/%2A%2A%2A/g, REDACTED) : raw;
}

