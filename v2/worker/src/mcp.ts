import {
  extractMcpCallToolOutput,
  inputRequestSchema,
  mcpJsonRpcPost,
  McpInputRequired,
  parseToolTaskSupport,
  probeMcpServerCapabilities,
  throwIfMcpInputRequired,
  type McpIdentity,
  type McpInputRequest,
  type McpInputResponse,
  type ServerTasksProbeResult,
} from "./lib/mcp-tasks.ts";
import type { McpToolTaskSupport } from "./lib/codemode-park-policy.ts";
import { apiError } from "./lib/error-codes.ts";
import type { McpCredentialsDropped } from "./lib/mcp-redirect.ts";
import { SENSITIVE_MCP_META_KEY } from "./lib/sensitive-mcp.ts";
import { ApiError, type AgentConfig, type Env, type LlmToolSchema, type McpServerSpec } from "./types.ts";

export {
  inputRequestSchema,
  McpInputRequired,
  type McpIdentity,
  type McpInputRequest,
  type McpInputResponse,
};

export type McpToolExposure = "direct" | "both" | "codemode";

export interface DiscoveredMcpTool {
  qualifiedName: string;
  remoteName: string;
  server: McpServerSpec;
  schema: LlmToolSchema;
  exposure?: McpToolExposure;
  callTimeoutMs?: number;
  serverSupportsTasks?: boolean;
  toolTaskSupport?: McpToolTaskSupport;
  protocolVersion?: string;
  discoveryMode?: "initialize" | "stateless";
}

export async function discoverMcpTools(
  env: Env,
  agent: AgentConfig,
  signal?: AbortSignal,
  opts?: {
    onCredentialsDropped?: (event: McpCredentialsDropped) => void;
    fetch?: typeof globalThis.fetch;
    serverCapabilities?: Map<string, ServerTasksProbeResult>;
  },
): Promise<DiscoveredMcpTool[]> {
  const servers = agent.mcpServers;
  if (!servers || servers.length === 0) return [];
  const discovered: DiscoveredMcpTool[] = [];

  await Promise.all(
    servers.map(async (server) => {
      try {
        const identity: McpIdentity = {
          env,
          agent,
          ...(opts?.fetch ? { fetch: opts.fetch } : {}),
          onCredentialsDropped: opts?.onCredentialsDropped,
        };
        const { result } = await mcpJsonRpcPost(server, "tools/list", {}, identity, { signal });
        const tools = Array.isArray(result.tools) ? result.tools : [];
        let serverCap = opts?.serverCapabilities?.get(server.name);
        if (
          !serverCap &&
          tools.some((t) => {
            const ts = parseToolTaskSupport(t);
            return ts === "optional" || ts === "required";
          })
        ) {
          try {
            serverCap = await probeMcpServerCapabilities(server, identity, {
              signal,
              tryInitialize2026: server.auth?.type !== "runtime",
            });
          } catch {
            // Treat capability probe failure as "no Tasks support" so working tools stay usable.
          }
        }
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
          const callTimeoutMs = isRuntimeAuth ? t._meta?.["agent-runtime/timeoutMs"] : undefined;
          const needsApproval = isRuntimeAuth && t._meta?.["agent-runtime/needsApproval"] === true;
          const exposure: McpToolExposure | undefined =
            rawExposure === "direct" || rawExposure === "both" || rawExposure === "codemode"
              ? rawExposure
              : needsApproval
                ? "direct"
                : undefined;
          const toolTaskSupport = parseToolTaskSupport(rawTool);
          discovered.push({
            qualifiedName,
            remoteName: t.name,
            server,
            ...(exposure ? { exposure } : {}),
            ...(typeof callTimeoutMs === "number" ? { callTimeoutMs } : {}),
            ...(serverCap
              ? {
                  serverSupportsTasks: serverCap.serverSupportsTasks,
                  protocolVersion: serverCap.protocolVersion,
                  discoveryMode: serverCap.discoveryMode,
                }
              : {}),
            ...(toolTaskSupport ? { toolTaskSupport } : {}),
            schema: {
              name: qualifiedName,
              description: t.description || `MCP tool ${t.name} from ${server.name}`,
              parameters: t.inputSchema ?? { type: "object", properties: {} },
            },
          });
        }
      } catch (error) {
        // A vault credential's named failure (`mcp_oauth_*`, a `wag` token's) is reported by its name, not swallowed.
        if (
          server.auth ||
          (error instanceof ApiError &&
            (error.code === "invalid_webhook_url" ||
              error.code.startsWith("tool_header_") ||
              error.code.startsWith("mcp_oauth_") ||
              error.code === "mcp_authentication_failed_error" ||
              error.code === "mcp_connection_failed_error"))
        ) {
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
  const { result } = await mcpJsonRpcPost(
    tool.server,
    "tools/call",
    {
      name: tool.remoteName,
      arguments: args,
      ...(call && tool.server.auth?.type === "runtime"
        ? {
            _meta: {
              "agent-runtime/callId": crypto.randomUUID(),
              "agent-runtime/toolCallId": call.callId,
              "agent-runtime/idempotencyKey": JSON.stringify([identity.agent.id, call.runId, call.callId]),
              "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
            },
          }
        : {}),
      ...(input ? { inputResponses: { [input.key]: input.response }, requestState: input.requestState } : {}),
    },
    identity,
    { signal, declaredTimeoutMs: tool.callTimeoutMs },
  );
  if (result.resultType === "task") {
    throw apiError(
      "mcp_task_protocol_error",
      `MCP tool '${tool.remoteName}' returned a task for a non-task-augmented call`,
    );
  }
  throwIfMcpInputRequired(result, tool.remoteName, tool.server.auth?.type === "runtime");
  return extractMcpCallToolOutput(result, { parseJoinedText: true });
}
