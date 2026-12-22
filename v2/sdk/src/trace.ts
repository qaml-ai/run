import { CamelRunError, type OtelExportView } from "./types.ts";

/** Avoid transport errors on malformed input. The server validates the W3C IDs and version. */
export function traceHeaders(traceparent?: string): Record<string, string> {
  return traceparent?.length === 55 && /^[0-9a-f-]+$/.test(traceparent) ? { traceparent } : {};
}

// A proxy can echo a settings PUT in an error code, message or malformed JSON.
export function otelRequestError(error: unknown): CamelRunError {
  const api = error instanceof CamelRunError ? error : undefined;
  const status = api?.status;
  const known = ["invalid_request", "invalid_webhook_url", "agent_not_found", "forbidden", "unauthorized", "rate_limited", "auth_rate_limited"];
  const code = api && known.includes(api.code) ? api.code : status ? `http_${status}` : "otel_request_failed";
  return new CamelRunError(`OTLP settings request failed (${code})`, { code, status, retryAfterMs: api?.retryAfterMs });
}

// Only expose the delivery classifications from the OTLP outbox.
function deliveryError(error: string): string {
  return typeof error === "string" && /^(?:HTTP \d{3}|transport|timeout|aborted|too_large|status|collector rejected spans|queue full)$/.test(error)
    ? error : "export failed";
}

export function otelView({ agentId, configured, endpoint, headers, status, test }: OtelExportView): OtelExportView {
  const { pending, failed, dropped, lastError, lastSuccessAt } = status;
  return {
    agentId, configured, endpoint,
    headers: Object.fromEntries(Object.keys(headers).map(name => [name, "***"])),
    status: { pending, failed, dropped, lastError: lastError ? deliveryError(lastError) : null, lastSuccessAt },
    ...(test && { test: { ok: test.ok, ...(test.error && { error: deliveryError(test.error) }) } }),
  };
}
