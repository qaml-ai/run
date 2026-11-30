import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { SCAN_LOGIN_HEADERS, SCAN_LOGIN_TOKEN } from "../shared/scan-login.ts";
import { constantTimeEqual } from "../worker/src/crypto.ts";

export const SCAN_LOGIN_MCP_PATH = "/ops/scan-login/mcp";

export interface ScanLoginMcpEnv {
  SCAN_LOGIN_ADMIN_TOKEN?: string;
  ADMIN_SECRET?: string;
  CONSOLE_SESSION_SECRET?: string;
  V2: { fetch(request: Request): Promise<Response> };
}

const headers = { ...SCAN_LOGIN_HEADERS, "X-Content-Type-Options": "nosniff" };

const empty = z.strictObject({});
const revoke = z.strictObject({ id: z.string().regex(/^[a-f0-9]{32}$/) });
const mintResult = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  token: z.string().regex(SCAN_LOGIN_TOKEN),
  expiresAt: z.number().int(),
});

const tools = [
  { name: "scan_account_list", action: "account_list", inputSchema: empty,
    description: "List dedicated scan accounts.", readOnly: true, destructive: false, idempotent: true },
  { name: "scan_account_create", action: "account_create", inputSchema: empty,
    description: "Provision the configured dedicated scan account.", readOnly: false, destructive: false, idempotent: true },
  { name: "scan_account_remove", action: "account_remove", inputSchema: empty,
    description: "Remove the configured dedicated scan account from scan login and revoke its console key.",
    readOnly: false, destructive: true, idempotent: true },
  { name: "scan_login_mint", action: "token_mint", inputSchema: empty,
    description: "Issue a single-use token for the configured scan account. The credential appears in structuredContent.",
    readOnly: false, destructive: false, idempotent: false },
  { name: "scan_login_revoke", action: "token_revoke", inputSchema: revoke,
    description: "Revoke an unused scan login token by its opaque ID from mint.",
    readOnly: false, destructive: true, idempotent: true },
] as const;

function toolError(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

function createScanLoginServer(env: ScanLoginMcpEnv, origin: string, adminToken: string) {
  const server = new McpServer({ name: "camelrun-scan-admin", title: "camelRun scan login administration", version: "2.0.0" });
  const endpoint = new URL("/__scan/admin", origin);
  for (const tool of tools) {
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        readOnlyHint: tool.readOnly, destructiveHint: tool.destructive,
        idempotentHint: tool.idempotent, openWorldHint: false,
      },
    }, async (args: { id?: string }) => {
      try {
        const upstream = await env.V2.fetch(new Request(endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ...args, action: tool.action }),
          // Neither Worker's compatibility settings enable redirect: "error".
          // Manual mode lets the non-OK check reject redirects without forwarding the bearer.
          redirect: "manual",
        }));
        if (!upstream.ok) {
          if (upstream.status === 404) return toolError("The configured scan account or scan login settings are missing.");
          if (upstream.status === 409) return toolError("The configured account does not meet the scan account requirements.");
          return toolError("Scan administration failed.");
        }
        const body = await upstream.json() as Record<string, unknown>;
        if (tool.action === "token_mint") {
          const parsed = mintResult.safeParse(body);
          if (!parsed.success) return toolError("Scan token mint failed.");
          return {
            content: [{ type: "text" as const, text: "Scan login token issued in structuredContent." }],
            structuredContent: parsed.data,
          };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(body) }], structuredContent: body };
      } catch {
        // A fetch or parse error can carry credentials. Return only a fixed message.
        return toolError("Scan administration failed.");
      }
    });
  }
  return server;
}

export async function handleScanLoginMcpRequest(request: Request, env: ScanLoginMcpEnv): Promise<Response> {
  const adminToken = env.SCAN_LOGIN_ADMIN_TOKEN;
  const url = new URL(request.url);
  if (!adminToken?.trim() || adminToken === env.ADMIN_SECRET || adminToken === env.CONSOLE_SESSION_SECRET || url.protocol !== "https:") {
    return new Response(null, { status: 404, headers });
  }
  const provided = /^Bearer ([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!provided || !constantTimeEqual(provided, adminToken)) {
    return new Response(null, { status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" } });
  }
  const requestOrigin = request.headers.get("Origin");
  if (requestOrigin !== null && requestOrigin !== url.origin) return new Response(null, { status: 403, headers });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } });

  const server = createScanLoginServer(env, url.origin, adminToken);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    const responseHeaders = new Headers(response.headers);
    for (const [key, value] of Object.entries(headers)) responseHeaders.set(key, value);
    return new Response(response.body ? await response.arrayBuffer() : null, { status: response.status, headers: responseHeaders });
  } catch {
    return new Response(null, { status: 503, headers });
  } finally {
    await server.close().catch(() => {});
  }
}
