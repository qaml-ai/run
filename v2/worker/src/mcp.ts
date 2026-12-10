import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { readResponseTextBounded } from "./lib/exec-output.ts";
import { fetchMcpWithRedirects, type McpCredentialsDropped } from "./lib/mcp-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { openToolHeaders } from "./lib/tool-header-seal.ts";
import { authorizationAfter401, vaultOAuthRefOf } from "./compat/vault-oauth.ts";
import { mcpUrlKey } from "./compat/vaults.ts";
import { vaultWagRefOf, wagAuthorization } from "./credentials/wag-exchange.ts";
import { toolImageContent } from "./tool-images.ts";
import { z } from "zod";
import { lazy } from "./lib/lazy.ts";
import { mcpSignedAudience, signToolIdentity, type ToolCallIdentity } from "./tool-identity.ts";
import { SENSITIVE_MCP_META_KEY } from "./lib/sensitive-mcp.ts";
import { ApiError, type AgentConfig, type Env, type LlmToolSchema, type McpServerSpec } from "./types.ts";

type McpIdentity = {
  env: Env;
  agent: AgentConfig;
  call?: ToolCallIdentity;
  /** A redirect to another origin dropped the request's credentials (`lib/mcp-redirect.ts`). */
  onCredentialsDropped?: (event: McpCredentialsDropped) => void;
};

/** The MCP input requests camelRun answers; built on first use (lib/lazy.ts). */
const inputRequestSchema = lazy(() => {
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
    z.object({ method: z.literal("agent-runtime/approval") }),
  ]);
});
type McpInputRequest = z.infer<ReturnType<typeof inputRequestSchema>>;

export class McpInputRequired extends Error {
  readonly key: string;
  readonly input: McpInputRequest;
  readonly requestState?: string;

  constructor(
    key: string,
    input: McpInputRequest,
    requestState?: string,
  ) {
    super("MCP tool is waiting for input");
    this.key = key;
    this.input = input;
    this.requestState = requestState;
  }
}

export type McpInputResponse = { key: string; requestState?: string; response: { action: "accept" | "decline"; content?: unknown } };

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

async function mcpRpcCall(
  server: McpServerSpec,
  method: string,
  params: Record<string, unknown>,
  identity: McpIdentity,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    // Opened here, for this request only (V2-L16).
    ...(await openToolHeaders(identity.env, identity.agent.tenantId, { kind: "mcp", name: server.name }, server.headers) ?? {}),
  });
  const safeUrl = assertSafeWebhookUrl(server.url, identity.env);
  // A vault `wag` server: the account's object returns an access token for this agent (credentials/wag-exchange.ts).
  // One vault credential per server: an `mcp_oauth` reference wins (as in pi/extensions.ts), never both retries.
  const wagRef = !server.auth && !vaultOAuthRefOf(server.vaultOAuth) ? vaultWagRefOf(server.vaultWag) : null;
  const wagUrlKey = wagRef ? mcpUrlKey(server.url) : null;
  if (wagRef && wagUrlKey) headers.set("Authorization", await wagAuthorization(identity.env, identity.agent, wagRef, wagUrlKey));
  if (server.auth) {
    if (server.auth.type !== "runtime") throw new ApiError(400, "invalid_tool_auth", "Unsupported MCP authentication");
    const audience = mcpSignedAudience(identity.env, server, safeUrl, identity.agent.tenantId);
    headers.set("Authorization", `Bearer ${await signToolIdentity(identity.env, identity.agent, audience, identity.call)}`);
  }

  // Redirects are followed with every hop checked; the Authorization and custom headers stay on the server's origin.
  // A 401 from another origin is an error there (lib/mcp-redirect.ts), so a 401 here is the configured server's own.
  const send = () => fetchMcpWithRedirects(fetch, safeUrl.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
    signal: withDeadline(
      method === "tools/call" ? EGRESS_DEADLINES.mcpCallMs : EGRESS_DEADLINES.mcpDiscoveryMs,
      signal,
    ),
  }, {
    env: identity.env,
    server,
    network: identity.agent.network,
    onCredentialsDropped: identity.onCredentialsDropped,
  });
  let res = await send();
  // A vault `mcp_oauth` server that rejects the token: ask for a refreshed one and retry once (compat/vault-oauth.ts).
  const oauthRef = !server.auth ? vaultOAuthRefOf(server.vaultOAuth) : null;
  const urlKey = oauthRef ? mcpUrlKey(server.url) : null;
  if (res.status === 401 && wagRef && wagUrlKey) {
    await res.body?.cancel().catch(() => {});
    headers.set("Authorization", await wagAuthorization(identity.env, identity.agent, wagRef, wagUrlKey, { stale: headers.get("Authorization") ?? undefined }));
    res = await send();
  }
  if (res.status === 401 && oauthRef && urlKey) {
    await res.body?.cancel().catch(() => {});
    headers.set("Authorization", await authorizationAfter401(identity.env, identity.agent.tenantId, oauthRef, urlKey, headers.get("Authorization") ?? undefined));
    res = await send();
  }

  if (!res.ok) {
    const errText = await readResponseTextBounded(res, EGRESS_DEADLINES.mcpResponseBytes);
    throw new Error(`MCP server '${server.name}' HTTP ${res.status}: ${errText}`);
  }

  const ct = res.headers.get("content-type") ?? "";
  let rpc: JsonRpcResponse | null = null;
  const raw = await readResponseTextBounded(res, EGRESS_DEADLINES.mcpResponseBytes);

  if (ct.includes("text/event-stream")) {
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const candidate = line.slice(5).trim();
        if (!candidate || candidate === "[DONE]") continue;
        try {
          const parsed = JSON.parse(candidate) as JsonRpcResponse;
          if (parsed.result || parsed.error) {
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

  if (!rpc) {
    throw new Error(`MCP server '${server.name}' returned empty JSON-RPC response`);
  }
  if (rpc.error) {
    throw new Error(`MCP error (${rpc.error.code ?? -1}): ${rpc.error.message ?? "unknown"}`);
  }
  return rpc.result ?? {};
}

export type McpToolExposure = "direct" | "both" | "codemode";

export interface DiscoveredMcpTool {
  qualifiedName: string;
  remoteName: string;
  server: McpServerSpec;
  schema: LlmToolSchema;
  exposure?: McpToolExposure;
}

export async function discoverMcpTools(
  env: Env,
  agent: AgentConfig,
  signal?: AbortSignal,
  opts?: { onCredentialsDropped?: (event: McpCredentialsDropped) => void },
): Promise<DiscoveredMcpTool[]> {
  const servers = agent.mcpServers;
  if (!servers || servers.length === 0) return [];
  const discovered: DiscoveredMcpTool[] = [];

  await Promise.all(
    servers.map(async (server) => {
      try {
        const result = await mcpRpcCall(server, "tools/list", {}, { env, agent, onCredentialsDropped: opts?.onCredentialsDropped }, signal);
        const tools = Array.isArray(result.tools) ? result.tools : [];
        for (const rawTool of tools) {
          if (!rawTool || typeof rawTool !== "object") continue;
          const t = rawTool as {
            name?: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
            _meta?: Record<string, unknown>;
          };
          if (!t.name || (server.allowTools && !server.allowTools.includes(t.name))) continue;
          if (server.denyTools?.includes(t.name)) continue;
          if (t._meta?.[SENSITIVE_MCP_META_KEY] === true) continue;
          const qualifiedName = `${server.name}__${t.name}`;
          const isRuntimeAuth = server.auth?.type === "runtime";
          const rawExposure = isRuntimeAuth ? t._meta?.["agent-runtime/exposure"] : undefined;
          const needsApproval = isRuntimeAuth && t._meta?.["agent-runtime/needsApproval"] === true;
          const exposure: McpToolExposure | undefined =
            rawExposure === "direct" || rawExposure === "both" || rawExposure === "codemode"
              ? rawExposure
              : needsApproval
                ? "direct"
                : undefined;
          discovered.push({
            qualifiedName,
            remoteName: t.name,
            server,
            ...(exposure ? { exposure } : {}),
            schema: {
              name: qualifiedName,
              description: t.description || `MCP tool ${t.name} from ${server.name}`,
              parameters: t.inputSchema ?? { type: "object", properties: {} },
            },
          });
        }
      } catch (error) {
        // A vault credential's named failure (`mcp_oauth_*`, a `wag` token's) is reported by its name, not swallowed.
        if (server.auth || (error instanceof ApiError && (error.code === "invalid_webhook_url" || error.code.startsWith("tool_header_") ||
          error.code.startsWith("mcp_oauth_") || error.code === "mcp_authentication_failed_error" || error.code === "mcp_connection_failed_error"))) {
          throw error;
        }
        // Non-fatal: unreachable MCP servers should not break the entire turn if unused
      }
    }),
  );

  return discovered;
}

export async function invokeMcpTool(
  tool: DiscoveredMcpTool,
  args: Record<string, unknown>,
  identity: McpIdentity,
  signal?: AbortSignal,
  input?: McpInputResponse,
): Promise<unknown> {
  const call = identity.call;
  const result = await mcpRpcCall(
    tool.server,
    "tools/call",
    {
      name: tool.remoteName,
      arguments: args,
      ...(call && tool.server.auth ? { _meta: {
        "agent-runtime/callId": crypto.randomUUID(),
        "agent-runtime/toolCallId": call.callId,
        "agent-runtime/idempotencyKey": JSON.stringify([identity.agent.id, call.runId, call.callId]),
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
      } } : {}),
      ...(input ? { inputResponses: { [input.key]: input.response }, requestState: input.requestState } : {}),
    },
    identity,
    signal,
  );
  if (result.resultType === "input_required") {
    const requests = Object.entries(z.record(z.string(), inputRequestSchema()).parse(result.inputRequests));
    const entry = requests[0];
    if (!tool.server.auth || requests.length !== 1 || !entry) {
      throw new Error(`MCP tool '${tool.remoteName}' returned an unsupported input request`);
    }
    const state = z.string().max(65_536).optional().parse(result.requestState);
    throw new McpInputRequired(entry[0], entry[1], state);
  }
  if (Array.isArray(result.content)) {
    const texts = (result.content as Array<{ type?: string; text?: string }>)
      .filter((c) => typeof c.text === "string")
      .map((c) => c.text!);
    if (result.isError) {
      throw new Error(texts.join("\n") || "MCP tool returned error");
    }
    if (toolImageContent(result)) return result;
    if (texts.length === 1) {
      try {
        return JSON.parse(texts[0]!);
      } catch {
        return texts[0]!;
      }
    }
    if (texts.length > 1) return texts.join("\n");
  }
  return result;
}
