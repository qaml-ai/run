import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpBody, HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "./effect/egress.ts";
import { EGRESS_DEADLINES, ResponseTooLargeError } from "./lib/egress.ts";
import { fetchMcpWithRedirects, type McpCredentialsDropped } from "./lib/mcp-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { openToolHeaders } from "./lib/tool-header-seal.ts";
import { authorizationAfter401, vaultOAuthRefOf } from "./compat/vault-oauth.ts";
import { mcpUrlKey } from "./compat/vaults.ts";
import { toolImageContent } from "./tool-images.ts";
import { signToolIdentity, type ToolCallIdentity } from "./tool-identity.ts";
import { ApiError, type AgentConfig, type Env, type LlmToolSchema, type McpServerSpec } from "./types.ts";

type McpIdentity = {
  env: Env;
  agent: AgentConfig;
  call?: ToolCallIdentity;
  /** A redirect to another origin dropped the request's credentials (`lib/mcp-redirect.ts`). */
  onCredentialsDropped?: (event: McpCredentialsDropped) => void;
};

const unknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const httpsUrl = Schema.String.check(Schema.makeFilter((url: string) => URL.canParse(url) && new URL(url).protocol === "https:"));
const elicitationRequestSchema = Schema.Struct({
  method: Schema.Literal("elicitation/create"),
  params: Schema.Union([
    Schema.Struct({
      mode: Schema.Literal("form"),
      message: Schema.String,
      requestedSchema: unknownRecord,
    }),
    Schema.Struct({
      mode: Schema.Literal("url"),
      message: Schema.String,
      url: httpsUrl,
      elicitationId: Schema.String,
    }),
  ]),
});
const inputRequestSchema = Schema.Union([
  elicitationRequestSchema,
  Schema.Struct({ method: Schema.Literal("agent-runtime/approval") }),
]);
const decodeInputRequests = Schema.decodeUnknownEffect(Schema.Record(Schema.String, inputRequestSchema));
const decodeRequestState = Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.String.check(Schema.isMaxLength(65_536))));

export class McpInputRequired extends Error {
  readonly key: string;
  readonly input: typeof inputRequestSchema.Type;
  readonly requestState?: string;

  constructor(
    key: string,
    input: typeof inputRequestSchema.Type,
    requestState?: string,
  ) {
    super("MCP tool is waiting for input");
    this.key = key;
    this.input = input;
    this.requestState = requestState;
  }
}

export type McpInputResponse = { key: string; requestState?: string; response: { action: "accept" | "decline"; content?: unknown } };

const rpcResponseSchema = Schema.fromJsonString(Schema.NullOr(Schema.Struct({
  result: Schema.optionalKey(Schema.NullOr(unknownRecord)),
  error: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    message: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }))),
})));
const decodeRpcResponse = Schema.decodeUnknownEffect(rpcResponseSchema);
const decodeRpcFrame = Schema.decodeUnknownOption(rpcResponseSchema);
const decodeRemoteTool = Schema.decodeUnknownOption(Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  inputSchema: Schema.optionalKey(Schema.NullOr(unknownRecord)),
}));
const decodeToolText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decoder = new TextDecoder();

const mcpRpcCall = Effect.fn("Mcp.rpcCall")(function*(
  server: McpServerSpec,
  method: string,
  params: Record<string, unknown>,
  identity: McpIdentity,
): Effect.fn.Return<Record<string, unknown>, unknown, EgressHttpClient> {
  const egress = yield* EgressHttpClient;
  // Opened here, for this request only (V2-L16).
  const opened = yield* Effect.tryPromise({
    try: () => openToolHeaders(identity.env, identity.agent.tenantId, { kind: "mcp", name: server.name }, server.headers),
    catch: (cause) => cause,
  });
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...opened,
  });
  const safeUrl = yield* Effect.try({
    try: () => assertSafeWebhookUrl(server.url, identity.env),
    catch: (cause) => cause,
  });
  if (server.auth) {
    if (server.auth.type !== "runtime") {
      return yield* Effect.fail(new ApiError(400, "invalid_tool_auth", "Unsupported MCP authentication"));
    }
    const audience = server.audience ?? `${safeUrl.origin}${safeUrl.pathname}`;
    const token = yield* Effect.tryPromise({
      try: () => signToolIdentity(identity.env, identity.agent, audience, identity.call),
      catch: (cause) => cause,
    });
    headers.set("Authorization", `Bearer ${token}`);
  }

  const deadline = method === "tools/call" ? EGRESS_DEADLINES.mcpCallMs : EGRESS_DEADLINES.mcpDiscoveryMs;
  const maxResponseBytes = EGRESS_DEADLINES.mcpResponseBytes;
  const oauthRef = !server.auth ? vaultOAuthRefOf(server.vaultOAuth) : null;
  const urlKey = oauthRef ? mcpUrlKey(server.url) : null;
  const body = HttpBody.raw(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  const send = (refreshable: boolean) => {
    let transportFailure: { cause: unknown } | undefined;
    // Redirects are followed with every hop checked; the Authorization and custom headers stay on the server's origin.
    // A 401 from another origin is an error there (lib/mcp-redirect.ts), so a 401 here is the configured server's own.
    const fetchMcp: typeof fetch = async (input, init) => {
      const response = await fetchMcpWithRedirects(fetch, input, init ?? {}, {
        env: identity.env,
        server,
        network: identity.agent.network,
        onCredentialsDropped: identity.onCredentialsDropped,
      }).catch((cause: unknown) => {
        transportFailure = { cause };
        throw cause;
      });
      if (refreshable && response.status === 401) {
        await response.body?.cancel().catch(() => {});
        return new Response(null, { status: 401, headers: response.headers });
      }
      return response;
    };
    const request = HttpClientRequest.post(safeUrl.toString(), { body }).pipe(HttpClientRequest.setHeaders(headers));
    return egress.fetchWithPolicy(request, {
      attemptTimeoutMs: deadline,
      totalTimeoutMs: deadline,
      maxResponseBytes,
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetchMcp),
      Effect.withTracerEnabled(false),
      Effect.mapError((error) => {
        if (error._tag === "PayloadTooLargeError") return new ResponseTooLargeError(maxResponseBytes);
        return error._tag === "ProviderError" && transportFailure ? transportFailure.cause : error;
      }),
    );
  };

  let { response, bytes } = yield* send(Boolean(oauthRef && urlKey));
  // A vault `mcp_oauth` server that rejects the token: ask for a refreshed one and retry once (compat/vault-oauth.ts).
  if (response.status === 401 && oauthRef && urlKey) {
    const authorization = yield* Effect.tryPromise({
      try: () => authorizationAfter401(identity.env, identity.agent.tenantId, oauthRef, urlKey, headers.get("Authorization") ?? undefined),
      catch: (cause) => cause,
    });
    headers.set("Authorization", authorization);
    ({ response, bytes } = yield* send(false));
  }

  const raw = decoder.decode(bytes);
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(new Error(`MCP server '${server.name}' HTTP ${response.status}: ${raw}`));
  }

  let rpc: typeof rpcResponseSchema.Type = null;
  if (response.headers["content-type"]?.includes("text/event-stream")) {
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const candidate = line.slice(5).trim();
        if (!candidate || candidate === "[DONE]") continue;
        const parsed = Option.getOrUndefined(decodeRpcFrame(candidate));
        if (parsed === undefined) {
          // ignore partial frames
          continue;
        }
        if (parsed?.result || parsed?.error) rpc = parsed;
      }
    }
  } else {
    rpc = yield* decodeRpcResponse(raw);
  }

  if (!rpc) {
    return yield* Effect.fail(new Error(`MCP server '${server.name}' returned empty JSON-RPC response`));
  }
  if (rpc.error) {
    return yield* Effect.fail(new Error(`MCP error (${rpc.error.code ?? -1}): ${rpc.error.message ?? "unknown"}`));
  }
  return rpc.result ?? {};
});

async function runMcp<A>(effect: Effect.Effect<A, unknown, EgressHttpClient>, signal?: AbortSignal): Promise<A> {
  const exit = await Effect.runPromiseExit(effect.pipe(Effect.provide(EgressHttpClient.layer)), { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (signal?.aborted && Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;
  throw Cause.squash(exit.cause);
}

export interface DiscoveredMcpTool {
  qualifiedName: string;
  remoteName: string;
  server: McpServerSpec;
  schema: LlmToolSchema;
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
        const result = await runMcp(
          mcpRpcCall(server, "tools/list", {}, { env, agent, onCredentialsDropped: opts?.onCredentialsDropped }), signal,
        );
        const tools = Array.isArray(result.tools) ? result.tools : [];
        for (const rawTool of tools) {
          const t = Option.getOrUndefined(decodeRemoteTool(rawTool));
          if (!t?.name || (server.allowTools && !server.allowTools.includes(t.name))) continue;
          if (server.denyTools?.includes(t.name)) continue;
          const qualifiedName = `${server.name}__${t.name}`;
          discovered.push({
            qualifiedName,
            remoteName: t.name,
            server,
            schema: {
              name: qualifiedName,
              description: t.description || `MCP tool ${t.name} from ${server.name}`,
              parameters: t.inputSchema ?? { type: "object", properties: {} },
            },
          });
        }
      } catch (error) {
        if (server.auth || (error instanceof ApiError && (error.code === "invalid_webhook_url" || error.code.startsWith("tool_header_")))) {
          throw error;
        }
        // Non-fatal: unreachable MCP servers should not break the entire turn if unused
      }
    }),
  );

  return discovered;
}

const invokeMcpToolEffect = Effect.fn("Mcp.invokeTool")(function*(
  tool: DiscoveredMcpTool,
  args: Record<string, unknown>,
  identity: McpIdentity,
  input?: McpInputResponse,
): Effect.fn.Return<unknown, unknown, EgressHttpClient> {
  const call = identity.call;
  const result = yield* mcpRpcCall(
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
  );
  if (result.resultType === "input_required") {
    const requests = Object.entries(yield* decodeInputRequests(result.inputRequests));
    const entry = requests[0];
    if (!tool.server.auth || requests.length !== 1 || !entry) {
      return yield* Effect.fail(new Error(`MCP tool '${tool.remoteName}' returned an unsupported input request`));
    }
    const state = yield* decodeRequestState(result.requestState);
    return yield* Effect.fail(new McpInputRequired(entry[0], entry[1], state));
  }
  if (Array.isArray(result.content)) {
    const texts = result.content.flatMap((item: unknown) =>
      item && typeof item === "object" && "text" in item && typeof item.text === "string" ? [item.text] : []);
    if (result.isError) {
      return yield* Effect.fail(new Error(texts.join("\n") || "MCP tool returned error"));
    }
    if (toolImageContent(result)) return result;
    if (texts.length === 1) return Option.getOrElse(decodeToolText(texts[0]!), () => texts[0]!);
    if (texts.length > 1) return texts.join("\n");
  }
  return result;
});

export function invokeMcpTool(
  tool: DiscoveredMcpTool,
  args: Record<string, unknown>,
  identity: McpIdentity,
  signal?: AbortSignal,
  input?: McpInputResponse,
): Promise<unknown> {
  return runMcp(invokeMcpToolEffect(tool, args, identity, input), signal);
}
