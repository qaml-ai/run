import * as Schema from "effect/Schema";
import { SCAN_LOGIN_HEADERS, SCAN_LOGIN_TOKEN } from "../shared/scan-login.ts";
import { constantTimeEqual } from "../worker/src/crypto.ts";
import { handleMcpPost, mcpTool, toolError } from "./ops-mcp.ts";

export const SCAN_LOGIN_MCP_PATH = "/ops/scan-login/mcp";

export interface ScanLoginMcpEnv {
  SCAN_LOGIN_ADMIN_TOKEN?: string;
  ADMIN_SECRET?: string;
  CONSOLE_SESSION_SECRET?: string;
  V2: { fetch(request: Request): Promise<Response> };
}

const headers = { ...SCAN_LOGIN_HEADERS, "X-Content-Type-Options": "nosniff" };

const empty = Schema.Record(Schema.String, Schema.Never);
const tokenId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
const revoke = Schema.Struct({ id: tokenId });
const decodeMintResult = Schema.decodeUnknownResult(Schema.Struct({
  id: tokenId,
  token: Schema.String.check(Schema.isPattern(SCAN_LOGIN_TOKEN)),
  expiresAt: Schema.Int,
}));
const scanMcp = { serverInfo: { name: "camelrun-scan-admin", title: "camelRun scan login administration", version: "2.0.0" } };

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

function createScanLoginTools(env: ScanLoginMcpEnv, origin: string, adminToken: string) {
  const endpoint = new URL("/__scan/admin", origin);
  return tools.map((tool) => mcpTool<Record<string, unknown>>(tool.name, tool.description, tool.inputSchema, {
    readOnlyHint: tool.readOnly, destructiveHint: tool.destructive,
    idempotentHint: tool.idempotent, openWorldHint: false,
  }, async (args) => {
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
        const parsed = decodeMintResult(body);
        if (parsed._tag === "Failure") return toolError("Scan token mint failed.");
        return {
          content: [{ type: "text" as const, text: "Scan login token issued in structuredContent." }],
          structuredContent: parsed.success,
        };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(body) }], structuredContent: body };
    } catch {
      // A fetch or parse error can carry credentials. Return only a fixed message.
      return toolError("Scan administration failed.");
    }
  }));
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

  try {
    return await handleMcpPost(request, scanMcp, createScanLoginTools(env, url.origin, adminToken), headers);
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
