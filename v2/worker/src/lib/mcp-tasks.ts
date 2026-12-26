/**
 * MCP Tasks extension (`io.modelcontextprotocol/tasks`, spec 2026-07-28) client protocol and unified
 * Streamable HTTP / stateless JSON-RPC transport helpers for camelRun v2.
 */
import * as z from "zod";
import { normalizeApprovalSummary } from "./approval.ts";
import type { JsonValue } from "@earendil-works/chord/json";
import { authorizationAfter401, askVaultOAuthToken, tenantOAuthStub, vaultOAuthRefOf } from "../compat/vault-oauth.ts";
import { mcpUrlKey } from "../compat/vaults.ts";
import { vaultWagRefOf, wagAuthorization } from "../credentials/wag-exchange.ts";
import { resolveEgressCredentials } from "../credentials/resolver.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { toolImageContent } from "../tool-images.ts";
import { mcpSignedAudience, signToolIdentity, type ToolCallIdentity } from "../tool-identity.ts";
import { ApiError, extractApiError, type AgentConfig, type Env, type McpServerSpec } from "../types.ts";
import {
  MCP_TASKS_EXTENSION_ID,
  type McpToolTaskSupport,
} from "./codemode-park-policy.ts";
import { boundResponseBody, EGRESS_DEADLINES, mcpCallTimeoutMs, withDeadline } from "./egress.ts";
import { credentialAllowsHost, unsubstitutableReason } from "./egress-secrets.ts";
import { assertUrlHostAllowed } from "./network-policy.ts";
import { apiError } from "./error-codes.ts";
import { readResponseTextBounded } from "./exec-output.ts";
import { lazy } from "./lazy.ts";
import { fetchMcpWithRedirects, type McpCredentialsDropped } from "./mcp-redirect.ts";
import { openToolHeaders } from "./tool-header-seal.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "./webhook-url.ts";

export const MCP_TASKS_PROTOCOL_VERSION = "2026-07-28";
export const MCP_CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

const SAFE_HEADER_VALUE_RE = /^[^\x00-\x1f\x7f]{1,512}$/;
const MAX_STATUS_MESSAGE_CHARS = 4_000;
const MAX_TASK_ERROR_DATA_BYTES = 16_384;
const mcpUtf8 = new TextEncoder();
const mcpDecoder = new TextDecoder();

async function readErrorBodyPreview(res: Response, maxBytes = 2_048): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const room = maxBytes - total;
      const slice = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength >= room) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    // Ignore stream tail errors when building error diagnostic preview.
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return mcpDecoder.decode(out);
}

export type McpIdentity = {
  env: Env;
  agent: AgentConfig;
  call?: ToolCallIdentity;
  fetch?: typeof globalThis.fetch;
  /** A redirect to another origin dropped the request's credentials (`lib/mcp-redirect.ts`). */
  onCredentialsDropped?: (event: McpCredentialsDropped) => void;
};

/** The MCP input requests camelRun answers; built on first use (lib/lazy.ts). */
export const inputRequestSchema = lazy(() => {
  const elicitationRequestSchema = z.object({
    method: z.literal("elicitation/create"),
    params: z.discriminatedUnion("mode", [
      z.object({
        mode: z.literal("form"),
        message: z.string(),
        requestedSchema: z.record(z.string(), z.unknown()),
      }),
      z.object({
        mode: z.literal("url"),
        message: z.string(),
        url: z.url({ protocol: /^https$/ }),
        elicitationId: z.string(),
      }),
    ]),
  });
  return z.discriminatedUnion("method", [
    elicitationRequestSchema,
    z.object({
      method: z.literal("agent-runtime/approval"),
      summary: z.string().transform((value, ctx) => {
        const line = normalizeApprovalSummary(value);
        if (line !== undefined) return line;
        ctx.addIssue({ code: "custom", message: "Invalid approval summary" });
        return z.NEVER;
      }).optional(),
    }),
  ]);
});

export type McpInputRequest = z.infer<ReturnType<typeof inputRequestSchema>>;

export class McpInputRequired extends Error {
  readonly key: string;
  readonly input: McpInputRequest;
  readonly requestState?: string;

  constructor(key: string, input: McpInputRequest, requestState?: string) {
    super("MCP tool is waiting for input");
    this.key = key;
    this.input = input;
    this.requestState = requestState;
  }
}

export type McpInputResponse = {
  key: string;
  requestState?: string;
  response: { action: "accept" | "decline"; content?: unknown };
};

export class McpHttpStatusError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, message: string, body = "") {
    super(message);
    this.name = "McpHttpStatusError";
    this.status = status;
    this.body = body;
  }
}

const MCP_OUTPUT_GUIDANCE = "Request fewer fields or smaller pages, or have the tool write the output to a file and return its path.";

// V2-L90: Older @camelai/run servers use the same JSON-RPC error for malformed and oversized results.
// Preserve the server's diagnostic. Other servers can have different limits.
export function mcpErrorMessage(code: number, message: string): string {
  if (code !== -32603) return message;
  const reason = message.replace(/^Error: /, "");
  if (reason !== "The MCP server must answer with a bounded CallToolResult" && reason !== "Tool must return a bounded JSON value") {
    return message;
  }
  const shape = reason.endsWith("CallToolResult") ? " A malformed CallToolResult can also cause this error." : "";
  return `${message}. The remote tool output may be too large. @camelai/run 0.23.x serveTools limits each JSON result to 1,048,576 UTF-8 bytes.${shape} ${MCP_OUTPUT_GUIDANCE}`;
}

export class McpJsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`MCP error (${code}): ${mcpErrorMessage(code, message)}`);
    this.name = "McpJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export class McpAuthExpiredError extends ApiError {
  constructor(message: string) {
    super(403, "mcp_auth_expired", message);
    this.name = "McpAuthExpiredError";
  }
}

export type McpTaskStatus = "working" | "input_required" | "completed" | "cancelled" | "failed";

export interface McpTaskPayload {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface DiscoveredMcpToolMeta {
  qualifiedName: string;
  callTimeoutMs?: number;
  remoteName: string;
  server: McpServerSpec;
  serverSupportsTasks: boolean;
  toolTaskSupport?: McpToolTaskSupport;
  protocolVersion: string;
  discoveryMode: "initialize" | "stateless";
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// The attachment pins a record id. Look up its current policy and value at send time, even on a warm tool.
async function mcpBearer({ env, agent }: McpIdentity, key: string, url: URL): Promise<string> {
  const binding = agent.egressSecrets?.find(b => b.facade === "v2" && b.key === key);
  if (!binding || unsubstitutableReason(url)) {
    throw new ApiError(400, "invalid_tool_auth", "MCP needs an attached credential and an HTTPS hostname on port 443");
  }
  if (agent.network) assertUrlHostAllowed(url, agent.network);
  const tenant = getTenantStub(env, agent.tenantId);
  const state = (await resolveEgressCredentials(env, tenant, agent.tenantId, [binding])).get(binding.placeholder);
  if (!state?.ok || !state.injection.header || !credentialAllowsHost(state.networking, url.hostname)) {
    throw apiError("mcp_authentication_failed_error", "Credential unavailable or header injection not allowed for this MCP host");
  }
  const value = await state.open();
  if (!/^[a-zA-Z0-9._~+/-]+=*$/.test(value)) throw new ApiError(400, "invalid_tool_auth", "Invalid MCP bearer token");
  return value;
}

/**
 * The fetch of an MCP transport: the SSRF guard and the agent's network policy on every redirect hop, at most
 * `MAX_MCP_REDIRECTS` hops, credentials only on the server's own origin (`lib/mcp-redirect.ts`), a deadline and a
 * bounded body.
 */
export function createSafeMcpFetch(
  env: WebhookUrlEnv,
  ms: number,
  base: typeof globalThis.fetch = globalThis.fetch,
  signal?: AbortSignal | null,
  maxBytes = EGRESS_DEADLINES.mcpResponseBytes,
  target?: { server: McpServerSpec; identity: McpIdentity },
): typeof globalThis.fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const server = target?.server ?? { name: "mcp", url: rawUrl };
    let token: string | undefined;
    if (target && server.auth?.type === "credential") {
      const url = assertSafeWebhookUrl(rawUrl, env);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (url.origin !== new URL(server.url).origin || headers.has("host") || headers.has("authorization")) {
        throw new ApiError(400, "invalid_tool_auth", "Conflicting MCP target or authorization");
      }
      token = await mcpBearer(target.identity, server.auth.credential, url);
      headers.set("Authorization", `Bearer ${token}`);
      init = { ...init, headers };
    }
    // Streamable HTTP supplies its own signal even when connect() cannot take the caller's.
    const caller = signal && init?.signal ? AbortSignal.any([signal, init.signal]) : init?.signal ?? signal;
    const res = await fetchMcpWithRedirects(
      base,
      input,
      { ...init, signal: withDeadline(ms, caller) },
      {
        env,
        server,
        network: target?.identity.agent.network,
        onCredentialsDropped: target?.identity.onCredentialsDropped,
        token,
      },
    );
    return boundResponseBody(res, maxBytes, token, limit =>
      `MCP response body exceeds camelRun's limit of ${limit.toLocaleString("en-US")} bytes. ${MCP_OUTPUT_GUIDANCE}`);
  };
}

function parseJsonRpcFromResponseBody(serverName: string, contentType: string, raw: string): JsonRpcResponse {
  let rpc: JsonRpcResponse | null = null;
  if (contentType.includes("text/event-stream")) {
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const candidate = line.slice(5).trim();
        if (!candidate || candidate === "[DONE]") continue;
        try {
          const parsed = JSON.parse(candidate) as JsonRpcResponse;
          if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
            rpc = parsed;
          }
        } catch {
          // ignore partial frames
        }
      }
    }
  } else {
    rpc = JSON.parse(raw) as JsonRpcResponse;
  }

  if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) {
    throw new Error(`MCP server '${serverName}' returned empty JSON-RPC response`);
  }
  const rpcErr = isRecord(rpc.error) ? rpc.error : undefined;
  if (rpc.error) {
    throw new McpJsonRpcError(
      typeof rpcErr?.code === "number" ? rpcErr.code : -1,
      typeof rpcErr?.message === "string" ? rpcErr.message : "unknown",
      rpcErr?.data,
    );
  }
  return rpc;
}

export interface McpJsonRpcPostOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  declaredTimeoutMs?: number;
  sessionId?: string;
  protocolVersion?: string;
  extraHeaders?: Record<string, string>;
  /** True for JSON-RPC notifications (no `id` field, 202/204 empty acknowledgement allowed). */
  notification?: boolean;
  /** Proactively check/refresh `vaultOAuth` access token before sending (for long-lived task polling). */
  refreshProactiveOAuth?: boolean;
  /** Map terminal auth failures (401/403 after retry, oauth reauth required, wag refused) to `McpAuthExpiredError`. */
  mapAuthFailureToExpired?: boolean;
}

/**
 * Send one JSON-RPC request/notification over HTTP to an MCP server using `createSafeMcpFetch`,
 * fresh `openToolHeaders`, SSRF/redirect guards, bounded response reading, SSE parsing, and
 * 401 OAuth/WAG refresh retry.
 */
export async function mcpJsonRpcPost(
  server: McpServerSpec,
  method: string,
  params: Record<string, unknown> | undefined,
  identity: McpIdentity,
  opts: McpJsonRpcPostOptions = {},
): Promise<{ result: Record<string, unknown>; sessionId?: string }> {
  const opened = await openToolHeaders(
    identity.env,
    identity.agent.tenantId,
    { kind: "mcp", name: server.name },
    server.headers,
  );
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(opened ?? {}),
  });
  if (opts.protocolVersion && SAFE_HEADER_VALUE_RE.test(opts.protocolVersion)) {
    headers.set("MCP-Protocol-Version", opts.protocolVersion);
  }
  if (opts.sessionId && SAFE_HEADER_VALUE_RE.test(opts.sessionId)) {
    headers.set("Mcp-Session-Id", opts.sessionId);
  }
  if (opts.extraHeaders) {
    for (const [k, v] of Object.entries(opts.extraHeaders)) {
      if (SAFE_HEADER_VALUE_RE.test(v)) headers.set(k, v);
    }
  }

  const safeUrl = assertSafeWebhookUrl(server.url, identity.env);
  const oauthRef = !server.auth ? vaultOAuthRefOf(server.vaultOAuth) : null;
  const wagRef = !server.auth && !oauthRef ? vaultWagRefOf(server.vaultWag) : null;
  const urlKey = oauthRef || wagRef ? mcpUrlKey(server.url) : null;

  if (wagRef && urlKey) {
    try {
      headers.set("Authorization", await wagAuthorization(identity.env, identity.agent, wagRef, urlKey));
    } catch (err) {
      if (opts.mapAuthFailureToExpired && extractApiError(err)?.code === "mcp_authentication_failed_error") {
        throw new McpAuthExpiredError(err instanceof Error ? err.message : "MCP vault WAG authentication failed");
      }
      throw err;
    }
  }
  if (oauthRef && urlKey && opts.refreshProactiveOAuth) {
    const tokenRes = await askVaultOAuthToken(tenantOAuthStub(identity.env, identity.agent.tenantId), {
      facade: oauthRef.facade,
      credentialId: oauthRef.credentialId,
      tenantId: identity.agent.tenantId,
      urlKey,
      reason: "expiring",
    });
    if (!tokenRes.ok) {
      if (tokenRes.code === "mcp_oauth_reauth_required" && opts.mapAuthFailureToExpired) {
        throw new McpAuthExpiredError(tokenRes.message);
      }
      throw new ApiError(
        tokenRes.code === "mcp_oauth_reauth_required" ? 401 : 502,
        tokenRes.code,
        tokenRes.message,
      );
    }
    headers.set("Authorization", tokenRes.authorization);
  }
  if (server.auth && server.auth.type !== "credential") {
    if (server.auth.type !== "runtime") {
      throw new ApiError(400, "invalid_tool_auth", "Unsupported MCP authentication");
    }
    const audience = mcpSignedAudience(identity.env, server, safeUrl, identity.agent.tenantId);
    headers.set("Authorization", `Bearer ${await signToolIdentity(identity.env, identity.agent, audience, identity.call, server.auth.tokenFormat)}`);
  }

  const timeoutMs =
    opts.timeoutMs ?? (method === "tools/call"
      ? mcpCallTimeoutMs(params?.arguments, opts.declaredTimeoutMs)
      : EGRESS_DEADLINES.mcpDiscoveryMs);
  const safeFetch = createSafeMcpFetch(
    identity.env,
    timeoutMs,
    identity.fetch,
    opts.signal,
    EGRESS_DEADLINES.mcpResponseBytes,
    { server, identity },
  );
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    ...(opts.notification ? {} : { id: 1 }),
    method,
    ...(params !== undefined ? { params } : {}),
  });
  const send = () =>
    safeFetch(safeUrl.toString(), {
      method: "POST",
      headers,
      body: payload,
    });

  let res = await send();
  if (res.status === 401 && wagRef && urlKey) {
    await res.body?.cancel().catch(() => {});
    try {
      headers.set(
        "Authorization",
        await wagAuthorization(identity.env, identity.agent, wagRef, urlKey, {
          stale: headers.get("Authorization") ?? undefined,
        }),
      );
    } catch (err) {
      if (opts.mapAuthFailureToExpired && extractApiError(err)?.code === "mcp_authentication_failed_error") {
        throw new McpAuthExpiredError(err instanceof Error ? err.message : "MCP vault WAG authentication failed");
      }
      throw err;
    }
    res = await send();
  }
  if (res.status === 401 && oauthRef && urlKey) {
    await res.body?.cancel().catch(() => {});
    try {
      headers.set(
        "Authorization",
        await authorizationAfter401(
          identity.env,
          identity.agent.tenantId,
          oauthRef,
          urlKey,
          headers.get("Authorization") ?? undefined,
        ),
      );
    } catch (err) {
      if (opts.mapAuthFailureToExpired && extractApiError(err)?.code === "mcp_oauth_reauth_required") {
        throw new McpAuthExpiredError(err instanceof Error ? err.message : "MCP OAuth re-authorization required");
      }
      throw err;
    }
    res = await send();
  }

  if (opts.mapAuthFailureToExpired && (res.status === 401 || res.status === 403)) {
    const errText = await readErrorBodyPreview(res, 2_048).catch(() => "");
    throw new McpAuthExpiredError(
      `MCP server '${server.name}' rejected authorization (HTTP ${res.status})${errText ? `: ${errText.slice(0, 300)}` : ""}`,
    );
  }

  const rawSessionId = res.headers.get("mcp-session-id");
  const sessionId =
    rawSessionId && SAFE_HEADER_VALUE_RE.test(rawSessionId)
      ? rawSessionId
      : opts.sessionId;

  if (opts.notification && (res.status === 202 || res.status === 204)) {
    await res.body?.cancel().catch(() => {});
    return { result: {}, ...(sessionId ? { sessionId } : {}) };
  }

  if (!res.ok) {
    const errText = await readErrorBodyPreview(res, 2_048);
    throw new McpHttpStatusError(res.status, `MCP server '${server.name}' HTTP ${res.status}: ${errText}`, errText);
  }

  const ct = res.headers.get("content-type") ?? "";
  const raw = await readResponseTextBounded(res, EGRESS_DEADLINES.mcpResponseBytes);
  const rpc = parseJsonRpcFromResponseBody(server.name, ct, raw);
  return { result: rpc.result ?? {}, ...(sessionId ? { sessionId } : {}) };
}

/** Build `_meta` with `io.modelcontextprotocol/clientCapabilities.extensions["io.modelcontextprotocol/tasks"]`. */
export function clientTasksCapabilitiesMeta(extraMeta?: Record<string, unknown>): Record<string, unknown> {
  const existingCaps = isRecord(extraMeta?.[MCP_CLIENT_CAPABILITIES_META_KEY])
    ? (extraMeta[MCP_CLIENT_CAPABILITIES_META_KEY] as Record<string, unknown>)
    : {};
  const existingExt = isRecord(existingCaps.extensions)
    ? (existingCaps.extensions as Record<string, unknown>)
    : {};
  return {
    ...(extraMeta ?? {}),
    [MCP_CLIENT_CAPABILITIES_META_KEY]: {
      ...existingCaps,
      extensions: {
        ...existingExt,
        [MCP_TASKS_EXTENSION_ID]: {},
      },
    },
  };
}

export function hasServerTasksCapability(capabilities: unknown): boolean {
  if (!isRecord(capabilities)) return false;
  const extensions = capabilities.extensions;
  if (!isRecord(extensions)) return false;
  return isRecord(extensions[MCP_TASKS_EXTENSION_ID]);
}

export function parseToolTaskSupport(rawTool: unknown): McpToolTaskSupport | undefined {
  if (!isRecord(rawTool)) return undefined;
  const execution = rawTool.execution;
  if (!isRecord(execution)) return undefined;
  const s = execution.taskSupport;
  return s === "forbidden" || s === "optional" || s === "required" ? s : undefined;
}

function isFatalDiscoveryError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return (
      err.code === "invalid_webhook_url" ||
      err.code === "invalid_tool_auth" ||
      err.code.startsWith("tool_header_") ||
      err.code.startsWith("mcp_oauth_") ||
      err.code === "mcp_authentication_failed_error" ||
      err.code === "mcp_connection_failed_error" ||
      err.code === "mcp_redirect_credentials_dropped"
    );
  }
  return false;
}

/** Best-effort Streamable HTTP `DELETE` session teardown; never throws. */
export async function closeMcpSessionBestEffort(
  server: McpServerSpec,
  sessionId: string | undefined,
  protocolVersion: string | undefined,
  identity: McpIdentity,
): Promise<void> {
  if (!sessionId || !SAFE_HEADER_VALUE_RE.test(sessionId)) return;
  try {
    const safeUrl = assertSafeWebhookUrl(server.url, identity.env);
    const opened = await openToolHeaders(
      identity.env,
      identity.agent.tenantId,
      { kind: "mcp", name: server.name },
      server.headers,
    );
    const headers = new Headers(opened ?? {});
    headers.set("Mcp-Session-Id", sessionId);
    if (protocolVersion && SAFE_HEADER_VALUE_RE.test(protocolVersion)) {
      headers.set("MCP-Protocol-Version", protocolVersion);
    }
    const safeFetch = createSafeMcpFetch(
      identity.env,
      2_000,
      identity.fetch,
      undefined,
      8_192,
      { server, identity },
    );
    const res = await safeFetch(safeUrl.toString(), { method: "DELETE", headers });
    await res.body?.cancel().catch(() => {});
  } catch {
    // Best-effort cleanup; ignore errors.
  }
}

export interface ServerTasksProbeResult {
  serverSupportsTasks: boolean;
  protocolVersion: string;
  discoveryMode: "initialize" | "stateless";
}

/**
 * Probe a server's `io.modelcontextprotocol/tasks` extension support via `server/discover` and/or
 * `initialize` with `protocolVersion: "2026-07-28"`. Swallows non-auth protocol/method misses.
 */
export async function probeMcpServerCapabilities(
  server: McpServerSpec,
  identity: McpIdentity,
  opts?: { signal?: AbortSignal; tryInitialize2026?: boolean; tryServerDiscover?: boolean },
): Promise<ServerTasksProbeResult> {
  const tryInit = opts?.tryInitialize2026 !== false;
  const tryDiscover = opts?.tryServerDiscover !== false;

  if (tryDiscover) {
    try {
      const { result } = await mcpJsonRpcPost(server, "server/discover", {}, identity, {
        signal: opts?.signal,
        timeoutMs: EGRESS_DEADLINES.mcpDiscoveryMs,
      });
      if (hasServerTasksCapability(result.capabilities)) {
        return {
          serverSupportsTasks: true,
          protocolVersion:
            typeof result.protocolVersion === "string" && SAFE_HEADER_VALUE_RE.test(result.protocolVersion)
              ? result.protocolVersion
              : MCP_TASKS_PROTOCOL_VERSION,
          discoveryMode: "stateless",
        };
      }
      if (!tryInit) {
        return {
          serverSupportsTasks: false,
          protocolVersion:
            typeof result.protocolVersion === "string" && SAFE_HEADER_VALUE_RE.test(result.protocolVersion)
              ? result.protocolVersion
              : MCP_TASKS_PROTOCOL_VERSION,
          discoveryMode: "stateless",
        };
      }
    } catch (err) {
      if (isFatalDiscoveryError(err)) throw err;
    }
  }

  if (tryInit && server.auth?.type !== "runtime") {
    try {
      const { result, sessionId } = await mcpJsonRpcPost(
        server,
        "initialize",
        {
          protocolVersion: MCP_TASKS_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "camelrun-v2", version: "2.0.0" },
        },
        identity,
        {
          signal: opts?.signal,
          timeoutMs: EGRESS_DEADLINES.mcpDiscoveryMs,
        },
      );
      const protocolVersion =
        typeof result.protocolVersion === "string" && SAFE_HEADER_VALUE_RE.test(result.protocolVersion)
          ? result.protocolVersion
          : MCP_TASKS_PROTOCOL_VERSION;
      void closeMcpSessionBestEffort(server, sessionId, protocolVersion, identity);
      return {
        serverSupportsTasks: hasServerTasksCapability(result.capabilities),
        protocolVersion,
        discoveryMode: "initialize",
      };
    } catch (err) {
      if (isFatalDiscoveryError(err)) throw err;
    }
  }

  return {
    serverSupportsTasks: false,
    protocolVersion: "2025-11-25",
    discoveryMode: "stateless",
  };
}

const VALID_TASK_STATUSES = new Set<McpTaskStatus>([
  "working",
  "input_required",
  "completed",
  "cancelled",
  "failed",
]);

function truncateMsg(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  return raw.length > MAX_STATUS_MESSAGE_CHARS
    ? `${raw.slice(0, MAX_STATUS_MESSAGE_CHARS - 1)}…`
    : raw;
}

/** Validate `CreateTaskResult` (`requireTaskResultType: true`) or `GetTaskResult` (`false`) per spec 2026-07-28. */
export function parseMcpTaskResult(
  raw: unknown,
  opts: { requireTaskResultType: boolean; expectedTaskId?: string },
): McpTaskPayload {
  if (!isRecord(raw)) {
    throw apiError("mcp_task_protocol_error", "MCP server returned a non-object task payload");
  }
  if (opts.requireTaskResultType) {
    if (raw.resultType !== "task") {
      throw apiError("mcp_task_protocol_error", `Expected CreateTaskResult resultType='task'`);
    }
  } else {
    if (raw.resultType === "task") {
      throw apiError("mcp_task_protocol_error", "GetTaskResult must not use resultType='task'");
    }
    if (raw.resultType !== undefined && raw.resultType !== "complete") {
      throw apiError(
        "mcp_task_protocol_error",
        `Unexpected GetTaskResult resultType '${String(raw.resultType)}'`,
      );
    }
  }

  const taskId = raw.taskId;
  if (typeof taskId !== "string" || !SAFE_HEADER_VALUE_RE.test(taskId)) {
    throw apiError("mcp_task_protocol_error", "MCP task response has missing or invalid taskId");
  }
  if (opts.expectedTaskId && taskId !== opts.expectedTaskId) {
    throw apiError(
      "mcp_task_protocol_error",
      `MCP task response taskId '${taskId}' did not match expected '${opts.expectedTaskId}'`,
    );
  }

  const status = raw.status;
  if (typeof status !== "string" || !VALID_TASK_STATUSES.has(status as McpTaskStatus)) {
    throw apiError("mcp_task_protocol_error", `MCP task response has invalid status '${String(status)}'`);
  }

  let ttlMs: number | null = null;
  if (raw.ttlMs !== undefined && raw.ttlMs !== null) {
    if (typeof raw.ttlMs !== "number" || !Number.isFinite(raw.ttlMs) || raw.ttlMs < 0) {
      throw apiError("mcp_task_protocol_error", "MCP task response has invalid ttlMs");
    }
    ttlMs = raw.ttlMs;
  }

  let pollIntervalMs: number | undefined;
  if (raw.pollIntervalMs !== undefined) {
    if (typeof raw.pollIntervalMs !== "number" || !Number.isFinite(raw.pollIntervalMs) || raw.pollIntervalMs < 0) {
      throw apiError("mcp_task_protocol_error", "MCP task response has invalid pollIntervalMs");
    }
    pollIntervalMs = raw.pollIntervalMs;
  }

  const taskStatus = status as McpTaskStatus;
  const requirePayload = !opts.requireTaskResultType;
  if (taskStatus === "completed" && !isRecord(raw.result) && (requirePayload || raw.result !== undefined)) {
    throw apiError("mcp_task_protocol_error", "Completed MCP task is missing result object");
  }
  if (taskStatus === "failed" && !isRecord(raw.error) && (requirePayload || raw.error !== undefined)) {
    throw apiError("mcp_task_protocol_error", "Failed MCP task is missing error object");
  }
  if (
    taskStatus === "input_required" &&
    !isRecord(raw.inputRequests) &&
    (requirePayload || raw.inputRequests !== undefined)
  ) {
    throw apiError("mcp_task_protocol_error", "input_required MCP task is missing inputRequests object");
  }

  return {
    taskId,
    status: taskStatus,
    ...(truncateMsg(raw.statusMessage) ? { statusMessage: truncateMsg(raw.statusMessage) } : {}),
    ...(typeof raw.createdAt === "string" ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.lastUpdatedAt === "string" ? { lastUpdatedAt: raw.lastUpdatedAt } : {}),
    ttlMs,
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    ...(taskStatus === "input_required" && isRecord(raw.inputRequests) ? { inputRequests: raw.inputRequests } : {}),
    ...(taskStatus === "completed" && isRecord(raw.result) ? { result: raw.result } : {}),
    ...(taskStatus === "failed" && isRecord(raw.error)
      ? {
          error: {
            ...(typeof raw.error.code === "number" ? { code: raw.error.code } : {}),
            ...(truncateMsg(raw.error.message) ? { message: truncateMsg(raw.error.message) } : {}),
            ...(raw.error.data !== undefined ? { data: boundTaskErrorData(raw.error.data) } : {}),
          },
        }
      : {}),
  };
}

function boundTaskErrorData(data: unknown): unknown {
  try {
    const bytes = mcpUtf8.encode(JSON.stringify(data)).byteLength;
    if (bytes <= MAX_TASK_ERROR_DATA_BYTES) return data;
    return { truncated: true, bytes };
  } catch {
    return { truncated: true };
  }
}

/** Validate `inputRequests` on an `input_required` task against camelRun's supported elicitation/approval schemas. */
export function validateMcpTaskInputRequests(
  rawInputRequests: unknown,
): { ok: true; entries: Array<{ key: string; input: McpInputRequest }> } | { ok: false; reason: string } {
  if (!isRecord(rawInputRequests)) {
    return { ok: false, reason: "MCP task inputRequests must be an object" };
  }
  const rawEntries = Object.entries(rawInputRequests);
  if (rawEntries.length === 0) {
    return { ok: false, reason: "MCP task entered input_required with empty inputRequests" };
  }
  const parsedEntries: Array<{ key: string; input: McpInputRequest }> = [];
  const schema = inputRequestSchema();
  for (const [key, value] of rawEntries) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const method = isRecord(value) && typeof value.method === "string" ? value.method : "unknown";
      return {
        ok: false,
        reason: `MCP task requested unsupported input method '${method}' for key '${key}'`,
      };
    }
    parsedEntries.push({ key, input: parsed.data });
  }
  return { ok: true, entries: parsedEntries };
}

/** Build a structured `ApiError` carrying extra properties for catchable workflow `step_cache` / sandbox rejections. */
export function makeMcpStructuredError(
  code: Parameters<typeof apiError>[0],
  message: string,
  properties: Record<string, unknown>,
): ApiError {
  const err = apiError(code, message);
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(properties)) {
    if (k === "name" || k === "message" || k === "stack" || k === "code" || k === "status" || k === "properties") {
      continue;
    }
    extras[k] = v;
  }
  Object.assign(err, extras);
  Object.defineProperty(err, "properties", { value: properties, enumerable: false, configurable: true });
  return err;
}

/** Parse and throw signed-runtime `resultType: "input_required"` exchanges shared by sync and task-augmented calls. */
export function throwIfMcpInputRequired(
  result: Record<string, unknown>,
  toolName: string,
  isRuntimeAuth: boolean,
): void {
  if (result.resultType !== "input_required") return;
  const requests = Object.entries(z.record(z.string(), inputRequestSchema()).parse(result.inputRequests));
  const entry = requests[0];
  if (!isRuntimeAuth || requests.length !== 1 || !entry) {
    throw new Error(`MCP tool '${toolName}' returned an unsupported input request`);
  }
  const state = z.string().max(65_536).optional().parse(result.requestState);
  throw new McpInputRequired(entry[0], entry[1], state);
}

export function parseMcpText(text: string): JsonValue {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Shared `CallToolResult` extractor used by both standard `invokeMcpTool` and completed MCP Tasks.
 * - Sync path (`!opts?.structuredTaskError`): keeps original text/image-first extraction order.
 * - Task path (`opts.structuredTaskError`): throws `mcp_tool_error` on `isError`, preserves images,
 *   then prefers `structuredContent` before falling back to text `content`.
 */
export function extractMcpCallToolOutput(
  result: Record<string, unknown>,
  opts?: {
    parseJoinedText?: boolean;
    structuredTaskError?: { toolName: string; taskId: string; statusMessage?: string };
  },
): unknown {
  const isTaskPath = Boolean(opts?.structuredTaskError);
  const texts = Array.isArray(result.content)
    ? (result.content as Array<{ type?: string; text?: string }>)
        .filter((c) => typeof c.text === "string")
        .map((c) => c.text!)
    : [];

  if (result.isError) {
    const msg = texts.join("\n") || "MCP tool returned error";
    if (opts?.structuredTaskError) {
      throw makeMcpStructuredError("mcp_tool_error", msg, {
        error: "mcp_tool_error",
        code: "mcp_tool_error",
        tool: opts.structuredTaskError.toolName,
        taskId: opts.structuredTaskError.taskId,
        ...(opts.structuredTaskError.statusMessage
          ? { statusMessage: opts.structuredTaskError.statusMessage }
          : {}),
        isError: true,
      });
    }
    throw new Error(msg);
  }

  if (Array.isArray(result.content)) {
    if (toolImageContent(result)) return result;
    if (isTaskPath && result.structuredContent !== undefined) return result.structuredContent;
    if (texts.length === 1) return parseMcpText(texts[0]!);
    if (texts.length > 1) {
      const text = texts.join("\n");
      return opts?.parseJoinedText ? parseMcpText(text) : text;
    }
  }

  if (isTaskPath && result.structuredContent !== undefined) return result.structuredContent;
  return result;
}

export type TaskAugmentedCallOutcome =
  | { kind: "result"; value: unknown }
  | { kind: "task"; task: McpTaskPayload; sessionId?: string; protocolVersion: string };

/**
 * Invoke a pre-negotiated task-augmented `tools/call` attaching `io.modelcontextprotocol/tasks`
 * capability in `params._meta`. Handles both standard `CallToolResult` and `CreateTaskResult`.
 */
export async function invokeMcpToolTaskAugmented(
  meta: DiscoveredMcpToolMeta,
  args: Record<string, unknown>,
  identity: McpIdentity,
  signal?: AbortSignal,
  input?: McpInputResponse,
): Promise<TaskAugmentedCallOutcome> {
  let sessionId: string | undefined;
  let protocolVersion = meta.protocolVersion || MCP_TASKS_PROTOCOL_VERSION;

  if (meta.discoveryMode === "initialize" && meta.server.auth?.type !== "runtime") {
    const initRes = await mcpJsonRpcPost(
      meta.server,
      "initialize",
      {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "camelrun-v2", version: "2.0.0" },
      },
      identity,
      { signal, timeoutMs: EGRESS_DEADLINES.mcpDiscoveryMs },
    );
    sessionId = initRes.sessionId;
    if (typeof initRes.result.protocolVersion === "string" && SAFE_HEADER_VALUE_RE.test(initRes.result.protocolVersion)) {
      protocolVersion = initRes.result.protocolVersion;
    }
    if (!hasServerTasksCapability(initRes.result.capabilities)) {
      void closeMcpSessionBestEffort(meta.server, sessionId, protocolVersion, identity);
      throw apiError(
        "mcp_task_protocol_error",
        `MCP server '${meta.server.name}' no longer advertises '${MCP_TASKS_EXTENSION_ID}' capability`,
      );
    }
    await mcpJsonRpcPost(meta.server, "notifications/initialized", undefined, identity, {
      signal,
      timeoutMs: EGRESS_DEADLINES.mcpDiscoveryMs,
      sessionId,
      protocolVersion,
      notification: true,
    });
  }

  const call = identity.call;
  const runtimeMeta: Record<string, unknown> | undefined =
    call && meta.server.auth?.type === "runtime"
      ? {
          "agent-runtime/callId": crypto.randomUUID(),
          "agent-runtime/toolCallId": call.callId,
          "agent-runtime/idempotencyKey": JSON.stringify([identity.agent.id, call.runId, call.callId]),
          [MCP_CLIENT_CAPABILITIES_META_KEY]: {
            elicitation: { form: {}, url: {} },
            extensions: { [MCP_TASKS_EXTENSION_ID]: {} },
          },
        }
      : clientTasksCapabilitiesMeta();

  let callRes: { result: Record<string, unknown>; sessionId?: string };
  try {
    callRes = await mcpJsonRpcPost(
      meta.server,
      "tools/call",
      {
        name: meta.remoteName,
        arguments: args,
        _meta: runtimeMeta,
        ...(input ? { inputResponses: { [input.key]: input.response }, requestState: input.requestState } : {}),
      },
      identity,
      {
        signal,
        declaredTimeoutMs: meta.callTimeoutMs,
        sessionId,
        protocolVersion,
        extraHeaders: { "Mcp-Method": "tools/call" },
        mapAuthFailureToExpired: true,
      },
    );
  } catch (err) {
    void closeMcpSessionBestEffort(meta.server, sessionId, protocolVersion, identity);
    if (err instanceof McpJsonRpcError && err.code === -32021) {
      throw apiError("mcp_task_protocol_error", err.message);
    }
    throw err;
  }

  const effectiveSessionId = callRes.sessionId ?? sessionId;
  const result = callRes.result;

  if (result.resultType === "input_required") {
    void closeMcpSessionBestEffort(meta.server, effectiveSessionId, protocolVersion, identity);
    throwIfMcpInputRequired(result, meta.remoteName, meta.server.auth?.type === "runtime");
  }

  if (result.resultType === "task") {
    try {
      const task = parseMcpTaskResult(result, { requireTaskResultType: true });
      if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
        void closeMcpSessionBestEffort(meta.server, effectiveSessionId, protocolVersion, identity);
      }
      return {
        kind: "task",
        task,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        protocolVersion,
      };
    } catch (err) {
      void closeMcpSessionBestEffort(meta.server, effectiveSessionId, protocolVersion, identity);
      throw err;
    }
  }

  void closeMcpSessionBestEffort(meta.server, effectiveSessionId, protocolVersion, identity);
  return {
    kind: "result",
    value: extractMcpCallToolOutput(result),
  };
}

export interface McpTaskTransportState {
  taskId: string;
  protocolVersion: string;
  sessionId?: string;
}

function assertAckResultType(result: Record<string, unknown>, method: string): void {
  if (result.resultType === "task") {
    throw apiError("mcp_task_protocol_error", `${method} must not return resultType='task'`);
  }
  if (result.resultType !== undefined && result.resultType !== "complete") {
    throw apiError("mcp_task_protocol_error", `${method} returned unexpected resultType '${String(result.resultType)}'`);
  }
}

export async function getMcpTask(
  server: McpServerSpec,
  taskState: McpTaskTransportState,
  identity: McpIdentity,
  signal?: AbortSignal,
): Promise<{ task: McpTaskPayload; sessionId?: string }> {
  const { result, sessionId } = await mcpJsonRpcPost(
    server,
    "tasks/get",
    {
      taskId: taskState.taskId,
      _meta: clientTasksCapabilitiesMeta(),
    },
    identity,
    {
      signal,
      timeoutMs: EGRESS_DEADLINES.mcpDiscoveryMs,
      sessionId: taskState.sessionId,
      protocolVersion: taskState.protocolVersion,
      extraHeaders: {
        "Mcp-Name": taskState.taskId,
        "Mcp-Method": "tasks/get",
      },
      refreshProactiveOAuth: true,
      mapAuthFailureToExpired: true,
    },
  );
  const task = parseMcpTaskResult(result, {
    requireTaskResultType: false,
    expectedTaskId: taskState.taskId,
  });
  return { task, ...(sessionId ? { sessionId } : {}) };
}

export async function updateMcpTask(
  server: McpServerSpec,
  taskState: McpTaskTransportState,
  inputResponses: Record<string, { action: "accept" | "decline"; content?: unknown }>,
  identity: McpIdentity,
  signal?: AbortSignal,
): Promise<void> {
  const { result } = await mcpJsonRpcPost(
    server,
    "tasks/update",
    {
      taskId: taskState.taskId,
      inputResponses,
      _meta: clientTasksCapabilitiesMeta(),
    },
    identity,
    {
      signal,
      timeoutMs: EGRESS_DEADLINES.mcpDiscoveryMs,
      sessionId: taskState.sessionId,
      protocolVersion: taskState.protocolVersion,
      extraHeaders: {
        "Mcp-Name": taskState.taskId,
        "Mcp-Method": "tasks/update",
      },
      refreshProactiveOAuth: true,
      mapAuthFailureToExpired: true,
    },
  );
  assertAckResultType(result, "tasks/update");
}

export async function cancelMcpTask(
  server: McpServerSpec,
  taskState: McpTaskTransportState,
  identity: McpIdentity,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const { result } = await mcpJsonRpcPost(
      server,
      "tasks/cancel",
      {
        taskId: taskState.taskId,
        _meta: clientTasksCapabilitiesMeta(),
      },
      identity,
      {
        signal,
        timeoutMs: 5_000,
        sessionId: taskState.sessionId,
        protocolVersion: taskState.protocolVersion,
        extraHeaders: {
          "Mcp-Name": taskState.taskId,
          "Mcp-Method": "tasks/cancel",
        },
        refreshProactiveOAuth: true,
      },
    );
    assertAckResultType(result, "tasks/cancel");
  } finally {
    await closeMcpSessionBestEffort(server, taskState.sessionId, taskState.protocolVersion, identity);
  }
}
