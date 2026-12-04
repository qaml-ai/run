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
import { FetchError, fetchChecked } from "../../lib/reliable.ts";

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
    // The status before the body, one deadline for both, the body capped, an error body read small and briefly.
    let text: string;
    try {
      const res = await fetchChecked(url, {
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES,
        label: `${method} ${path}`,
        init: {
          method,
          redirect: "manual",
          headers: {
            "x-api-key": this.apiKey,
            accept: "application/json",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      });
      text = res.text();
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      if (error.kind === "status") {
        const status = error.status!;
        if (status >= 300 && status < 400) {
          throw new ApiError(502, "source_redirect_refused", `${method} ${path} answered with a redirect (${status}); redirects are not followed`);
        }
        if (status === 401 || status === 403) {
          throw new ApiError(400, "source_unauthorized", `The Agent Server refused the API key (${status})`);
        }
        throw new ApiError(502, "source_error", this.scrub(`${method} ${path} returned ${status}: ${error.body ?? ""}`).slice(0, 300));
      }
      if (error.kind === "too_large") {
        throw new ApiError(502, "source_response_too_large", `A source response exceeded ${MAX_RESPONSE_BYTES} bytes`);
      }
      // A transport failure or the deadline (connecting or reading the body): the original error is the cause.
      const cause = error.cause ?? error;
      const message = error.kind === "timeout" ? `no response within ${REQUEST_TIMEOUT_MS} ms` : cause instanceof Error ? cause.message : String(cause);
      const unreachable = new ApiError(502, "source_unreachable", this.scrub(`${method} ${path} failed: ${message}`).slice(0, 300));
      unreachable.cause = cause;
      throw unreachable;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(502, "source_error", `${method} ${path} did not return JSON`);
    }
  }
}
