/**
 * Structural sensitivity metadata and secret-scrubbing helpers for Hosted MCP
 * admin tools. Keeps entry-tenant/logging/analytics imports tree-shakeable.
 */
import { redactSecretPatterns } from "./secret-patterns.ts";

export { redactSecretPatterns };

export const SENSITIVE_MCP_META_KEY = "camelrun/sensitive";

export const SENSITIVE_MCP_REDACTED = "[REDACTED]";

export const SENSITIVE_MCP_TOOLS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "admin_keys_write",
  "credentials_read",
  "credentials_write",
  "admin_credentials_read",
  "admin_credentials_write",
  "admin_providers_write",
  "admin_team_write",
  "admin_billing_write",
  "admin_import",
  "set_otel_export",
]);

/**
 * Normalizes MCP tool names from hosted tool calls, camelRun tool names, or
 * nested/namespaced tool identifiers (e.g. `mcp__camelrun__admin_keys_write` or
 * `camelrun:admin_keys_write`) back to the base hosted tool name.
 */
export function baseMcpToolName(name: string): string {
  const trimmed = name.trim();
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf(":"));
  const afterSep = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  const dunderIdx = afterSep.lastIndexOf("__");
  return dunderIdx >= 0 ? afterSep.slice(dunderIdx + 2) : afterSep;
}

export function isSensitiveMcpTool(
  name: string | undefined,
  extraSensitiveTools?: ReadonlySet<string>,
): boolean {
  if (!name) return false;
  const base = baseMcpToolName(name);
  return SENSITIVE_MCP_TOOLS.has(base) || (extraSensitiveTools?.has(base) ?? false);
}

const SENSITIVE_ARG_KEY_RE =
  /^(token|agentToken|repoToken|sealedToken|apiKey|api_key|secret|secretKey|secretAccessKey|accessKeySecret|secret_value|password|authorization|authorizationToken|authorization_token|access_token|refresh_token|client_secret|sessionToken|session_token|signing_secret|notifySecret|notify_secret|anthropicApiKey|anthropic_api_key|openaiApiKey|openai_api_key|langsmithApiKey|langsmith_api_key|webhookSecret|webhook_secret|clientSecret|value|credentials|auth|headers|privateKey|private_key)$/i;

/**
 * Collects exact secret string values from a known-sensitive tool payload
 * (request args or response payload) so any nested occurrences in error text
 * or transcripts can be scrubbed even if their format has no fixed prefix.
 */
export function collectSensitiveStrings(
  value: unknown,
  out: Set<string> = new Set(),
  depth = 0,
  inSensitive = false,
): Set<string> {
  if (depth > 8 || value == null) return out;
  if (typeof value === "string") {
    if (inSensitive || depth === 0) {
      const trimmed = value.trim();
      if (trimmed.length >= 6) out.add(trimmed);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSensitiveStrings(item, out, depth + 1, inSensitive);
    return out;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const childSensitive = inSensitive || SENSITIVE_ARG_KEY_RE.test(k) || k === "inviteUrl";
      if (childSensitive || (v && typeof v === "object")) {
        collectSensitiveStrings(v, out, depth + 1, childSensitive);
      }
    }
  }
  return out;
}

/**
 * Replaces every collected secret string plus known token patterns in `text`.
 */
export function scrubSecretsFromText(text: string, secrets?: Iterable<string>): string {
  let result = text;
  if (secrets) {
    // Replace longer strings first to avoid leaving fragments of a superstring.
    const sorted = Array.from(new Set(secrets))
      .filter((s) => s.length >= 6)
      .sort((a, b) => b.length - a.length);
    for (const s of sorted) {
      if (result.includes(s)) {
        result = result.split(s).join(SENSITIVE_MCP_REDACTED);
      }
    }
  }
  return redactSecretPatterns(result);
}

/**
 * Redacts secret fields inside sensitive MCP tool arguments before persistence.
 */
export function redactSensitiveToolArgs(args: unknown, depth = 0): unknown {
  if (depth > 8 || args === null || args === undefined) return args;
  if (typeof args === "string") return redactSecretPatterns(args);
  if (typeof args !== "object") return args;
  if (Array.isArray(args)) {
    return args.map((item) => redactSensitiveToolArgs(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (SENSITIVE_ARG_KEY_RE.test(k)) {
      out[k] = SENSITIVE_MCP_REDACTED;
    } else {
      out[k] = redactSensitiveToolArgs(v, depth + 1);
    }
  }
  return out;
}

/**
 * Redacts secret-bearing JSON/text results of sensitive MCP tools before they
 * are saved in run history, nested-call journals, search indexes, or ops
 * transcripts. Keeps safe structural context (status, ids, action, error code).
 */
export function redactSensitiveToolResultText(text: string, isError = false): string {
  if (!text) return text;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (isError || obj.error) {
          return JSON.stringify({
            error: typeof obj.error === "string" ? obj.error : "tool_error",
            message: redactSecretPatterns(
              typeof obj.message === "string" ? obj.message : "Sensitive tool call failed",
            ),
            redacted: true,
          });
        }
        const safeSummary: Record<string, unknown> = { redacted: true };
        for (const safeKey of [
          "action",
          "ok",
          "id",
          "key",
          "provider",
          "scope",
          "repoId",
          "vaultId",
          "credentialId",
          "status",
          "role",
          "revoked",
          "deleted",
          "archived",
          "imported",
          "created",
          "updated",
        ]) {
          if (obj[safeKey] !== undefined && typeof obj[safeKey] !== "object") {
            safeSummary[safeKey] = obj[safeKey];
          }
        }
        return JSON.stringify(safeSummary);
      }
    } catch {
      // Fall through to pattern scrubbing for non-JSON / truncated payloads.
    }
  }
  if (isError) {
    return redactSecretPatterns(text);
  }
  return JSON.stringify({
    redacted: true,
    note: "Sensitive MCP tool result redacted from persisted logs/history",
  });
}
