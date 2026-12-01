/**
 * A read-only client for the customer's LangGraph Agent Server / LangSmith Deployment.
 *
 * The URL is customer-supplied, so every request goes through camelRun's outbound SSRF guard
 * (`assertSafeWebhookUrl`: https only, no credentials in the URL, no private, loopback, link-local or metadata
 * addresses or internal hostnames), never follows a redirect, has a deadline and a bounded response, and counts
 * against a per-import request budget. The API key lives only in this object for the length of one request: it
 * is sent as `x-api-key` and scrubbed from any error text.
 */

import { ApiError } from "../../types.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../../lib/webhook-url.ts";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export class AgentServerClient {
  readonly origin: string;
  private readonly basePath: string;
  private requests = 0;
  private readonly apiKey: string;
  private readonly env: WebhookUrlEnv;
  private readonly maxRequests: number;

  // No parameter properties: tests load this file under Node's strip-only TypeScript.
  constructor(rawUrl: unknown, apiKey: string, env: WebhookUrlEnv, maxRequests: number) {
    this.apiKey = apiKey;
    this.env = env;
    this.maxRequests = maxRequests;
    let base: URL;
    try {
      base = assertSafeWebhookUrl(rawUrl, env);
    } catch (error) {
      const message = error instanceof Error ? error.message.replace(/^Webhook URL/, "The Agent Server URL") : "invalid URL";
      throw new ApiError(400, "invalid_source_url", message);
    }
    if (base.search || base.hash) {
      throw new ApiError(400, "invalid_source_url", "The Agent Server URL must not have a query string or fragment");
    }
    this.origin = base.origin;
    this.basePath = base.pathname.replace(/\/+$/, "");
  }

  get requestCount(): number {
    return this.requests;
  }

  /** Scrub the key from text that may echo it (an error body, an exception message). */
  scrub(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("[redacted]") : text;
  }

  async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    if (this.requests >= this.maxRequests) {
      throw new ApiError(429, "import_budget_exhausted", `This import call reached its budget of ${this.maxRequests} source requests`);
    }
    this.requests++;
    const url = assertSafeWebhookUrl(`${this.origin}${this.basePath}${path}`, this.env).toString();
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        redirect: "manual",
        headers: {
          "x-api-key": this.apiKey,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ApiError(502, "source_unreachable", this.scrub(`${method} ${path} failed: ${message}`).slice(0, 300));
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new ApiError(502, "source_redirect_refused", `${method} ${path} answered with a redirect (${res.status}); redirects are not followed`);
    }
    const text = await readBounded(res);
    if (res.status === 401 || res.status === 403) {
      throw new ApiError(400, "source_unauthorized", `The Agent Server refused the API key (${res.status})`);
    }
    if (!res.ok) {
      throw new ApiError(502, "source_error", this.scrub(`${method} ${path} returned ${res.status}: ${text}`).slice(0, 300));
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(502, "source_error", `${method} ${path} did not return JSON`);
    }
  }
}

async function readBounded(res: Response): Promise<string> {
  if (!res.body) return "";
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_RESPONSE_BYTES) {
    await res.body.cancel();
    throw new ApiError(502, "source_response_too_large", `A source response exceeded ${MAX_RESPONSE_BYTES} bytes`);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ApiError(502, "source_response_too_large", `A source response exceeded ${MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}
