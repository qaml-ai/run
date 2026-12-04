/**
 * The fetch every outbound MCP HTTP request makes: it follows redirects (a real server answers 307 for a trailing
 * slash or a moved endpoint), checking each hop again.
 *
 * - Every hop goes through the outbound SSRF guard (`assertSafeWebhookUrl`), so a redirect never reaches a private,
 *   loopback or metadata address.
 * - Under an agent network policy, a hop to another host than the configured server's must be on
 *   `network.allowedHosts`: a redirect cannot leave the agent's allowed hosts.
 * - At most `MAX_MCP_REDIRECTS` hops.
 * - Credentials stay on the configured server's origin. A hop to another origin carries only the MCP protocol headers
 *   (`Accept`, `Content-Type`, `MCP-Protocol-Version`, `Mcp-Session-Id`, `Last-Event-ID`): the `Authorization` header
 *   (a vault credential or camelRun's signed identity), cookies and every custom header are dropped, and the caller is
 *   told (`onCredentialsDropped`) so the run records a warning. A 401 or 403 from that origin fails with an error that
 *   says the credentials were not sent.
 * - A POST (or other non-GET request) follows only 307 and 308, which keep the method and body. 301, 302 and 303 would
 *   turn it into a body-less GET, so they fail with an error that names the new location instead.
 *
 * Webhook and custom-tool calls still refuse every redirect (`fetchWithoutRedirects`): they carry sealed headers too,
 * and their URL is the contract.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProviderError, toApiError } from "../effect/errors.ts";
import { urlHostPolicyError, type NetworkPolicy } from "./network-policy.ts";
import { discardRedirectBody, fetchManual, hasRedirectLocation, REDIRECT_STATUSES, RedirectFetchError, type Fetcher } from "./no-redirect.ts";
import { assertSafeWebhookUrlEffect, type WebhookUrlEnv } from "./webhook-url.ts";

export const MAX_MCP_REDIRECTS = 5;

/** The headers a hop to another origin keeps: the MCP Streamable HTTP protocol's own, none of them a credential. */
const CROSS_ORIGIN_HEADERS = new Set(["accept", "content-type", "mcp-protocol-version", "mcp-session-id", "last-event-id"]);

export interface McpCredentialsDropped {
  server: string;
  /** Origins only: a URL's path or query may hold a token. */
  fromOrigin: string;
  toOrigin: string;
  /** Header names dropped (never values). */
  headers: string[];
}

export interface McpRedirectOptions {
  server: { name: string; url: string };
  env: WebhookUrlEnv;
  network?: NetworkPolicy | null;
  maxRedirects?: number;
  onCredentialsDropped?: (event: McpCredentialsDropped) => void;
}

export class McpRedirectError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "McpRedirectError";
    this.code = code;
  }
}

/** Refuses a hop the SSRF guard or the agent's network policy refuses, naming the server and the hop. */
const validateHop = Effect.fn("McpRedirect.validateHop")(function*(raw: string, opts: McpRedirectOptions, serverHost: string, hop: number) {
  const url = yield* assertSafeWebhookUrlEffect(raw, opts.env).pipe(Effect.mapError((error) =>
    hop === 0 ? error : new McpRedirectError("mcp_redirect_refused",
      `MCP server '${opts.server.name}' redirected to a URL the outbound guard refuses: ${error.message}`)));
  if (hop > 0 && opts.network && url.hostname !== serverHost) {
    const error = urlHostPolicyError(url, opts.network);
    if (error) {
      return yield* Effect.fail(new McpRedirectError("mcp_redirect_refused",
        `MCP server '${opts.server.name}' redirected off its host: ${error.message}`));
    }
  }
  return url;
});

const isSafeRedirectMethod = Schema.is(Schema.Literals(["GET", "HEAD"]));
const isMethodPreservingRedirect = Schema.is(Schema.Literals([307, 308]));

function replayable(body: RequestInit["body"]): boolean {
  return body == null || typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof URLSearchParams;
}

const fetchMcpWithRedirectsEffect = Effect.fn("McpRedirect.fetch")(function*(
  fetcher: Fetcher,
  input: string | URL | Request,
  init: RequestInit,
  opts: McpRedirectOptions,
) {
  const maxRedirects = opts.maxRedirects ?? MAX_MCP_REDIRECTS;
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  let current = yield* validateHop(rawUrl, opts, "", 0);
  // The configured server's origin holds the credentials; its host is the one a network policy need not list.
  const configured = opts.server.url === rawUrl ? current : yield* assertSafeWebhookUrlEffect(opts.server.url, opts.env);
  const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  const body = init.body;
  let sendHeaders = headers;
  let dropped: string[] = [];

  for (let hop = 0; ; hop++) {
    const response = yield* fetchManual(fetcher, current.toString(), { ...init, method, headers: sendHeaders, body });
    if ((response.type as string) === "opaqueredirect") {
      yield* discardRedirectBody(response);
      return yield* Effect.fail(new McpRedirectError("mcp_redirect_refused", `MCP server '${opts.server.name}' sent a redirect without a readable Location`));
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      if (dropped.length > 0 && (response.status === 401 || response.status === 403)) {
        yield* discardRedirectBody(response);
        return yield* new ProviderError({
          code: "mcp_redirect_credentials_dropped",
          message: `MCP server '${opts.server.name}' redirected to another origin (${current.origin}), which answered HTTP ${response.status}: ` +
            `its credentials (${dropped.join(", ")}) are sent only to ${configured.origin}. Set the server's URL to the new endpoint.`,
        });
      }
      return response;
    }
    const location = response.headers.get("location");
    yield* discardRedirectBody(response);
    if (!hasRedirectLocation(location)) {
      return yield* Effect.fail(new McpRedirectError("mcp_redirect_refused", `MCP server '${opts.server.name}' sent HTTP ${response.status} without a Location header`));
    }
    if (hop >= maxRedirects) {
      return yield* Effect.fail(new McpRedirectError("mcp_redirect_limit", `MCP server '${opts.server.name}' redirected more than ${maxRedirects} times`));
    }
    const next = yield* Effect.try({
      try: () => new URL(location, current),
      catch: () => new McpRedirectError("mcp_redirect_refused", `MCP server '${opts.server.name}' sent an invalid redirect Location`),
    });
    if (!isSafeRedirectMethod(method) && !isMethodPreservingRedirect(response.status)) {
      return yield* Effect.fail(new McpRedirectError(
        "mcp_redirect_refused",
        `MCP server '${opts.server.name}' answered ${method} with HTTP ${response.status} to ${next.origin}${next.pathname}; ` +
          "only 307 and 308 keep the request body. Set the server's URL to the new endpoint.",
      ));
    }
    if (!replayable(body)) {
      return yield* Effect.fail(new McpRedirectError("mcp_redirect_refused", `MCP server '${opts.server.name}' redirected a streamed request body, which cannot be sent again`));
    }
    current = yield* validateHop(next.toString(), opts, configured.hostname, hop + 1);
    if (current.origin === configured.origin) {
      sendHeaders = headers;
      dropped = [];
    } else {
      const kept = new Headers();
      const names: string[] = [];
      headers.forEach((value, name) => {
        if (CROSS_ORIGIN_HEADERS.has(name.toLowerCase())) kept.set(name, value);
        else names.push(name.toLowerCase());
      });
      sendHeaders = kept;
      dropped = names;
      if (names.length > 0) {
        opts.onCredentialsDropped?.({
          server: opts.server.name,
          fromOrigin: configured.origin,
          toOrigin: current.origin,
          headers: names,
        });
      }
    }
  }
});

export function fetchMcpWithRedirects(
  fetcher: Fetcher,
  input: string | URL | Request,
  init: RequestInit,
  opts: McpRedirectOptions,
): Promise<Response> {
  return Effect.runPromise(fetchMcpWithRedirectsEffect(fetcher, input, init, opts).pipe(
    Effect.mapError((error) => error instanceof RedirectFetchError ? error.cause
      : error instanceof McpRedirectError ? error : toApiError(error)),
  ));
}
