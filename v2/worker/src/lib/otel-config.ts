import { apiError } from "./error-codes.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "./webhook-url.ts";

export function traceUrl(endpoint: unknown, env: WebhookUrlEnv) {
  const url = assertSafeWebhookUrl(endpoint, env);
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/v1/traces")) url.pathname = url.pathname.replace(/\/$/, "") + "/v1/traces";
  return url;
}

export function parseOtelConfig(input: unknown, env: WebhookUrlEnv) {
  const invalid = () => apiError("invalid_request", "Expected an OTLP endpoint and optional HTTP headers");
  if (!input || typeof input !== "object" || Object.keys(input).some(k => k !== "endpoint" && k !== "headers")) throw invalid();
  const { endpoint, headers = {} } = input as Record<string, unknown>;
  assertSafeWebhookUrl(endpoint, env);
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw invalid();
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (seen.has(name) || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) ||
        /^(host|connection|transfer-encoding|upgrade|content-(type|length|encoding)|trailer|__proto__)$/.test(name) ||
        typeof value !== "string" || /[^\t\x20-\x7e]/.test(value) || value === "***") throw invalid();
    seen.add(name);
  }
  // Leave room for the endpoint and status in the 40 KB hosted MCP response.
  if (JSON.stringify(headers).length > 128 * 1024 || JSON.stringify(maskedHeaders(Object.keys(headers))).length > 32 * 1024) throw invalid();
  return { endpoint: (endpoint as string).trim(), headers: headers as Record<string, string> };
}

export function maskedHeaders(names: string[]): Record<string, string> {
  return Object.fromEntries(names.map(name => [name, "***"]));
}
