import type { OpsMcpService } from "../ops-mcp/rpc.ts";
import { SCAN_LOGIN_HEADERS } from "../shared/scan-login.ts";
import { constantTimeEqual } from "../worker/src/crypto.ts";

export const SCAN_LOGIN_MCP_PATH = "/ops/scan-login/mcp";

export interface ScanLoginMcpEnv {
  SCAN_LOGIN_ADMIN_TOKEN?: string;
  ADMIN_SECRET?: string;
  CONSOLE_SESSION_SECRET?: string;
  /** Service binding to camelrun-v2-ops-mcp, which serves the MCP protocol for this route and `/ops/mcp`. */
  OPS_MCP?: OpsMcpService;
}

const headers = { ...SCAN_LOGIN_HEADERS, "X-Content-Type-Options": "nosniff" };

/**
 * The scan-login administration MCP. The ingress checks the bearer and request shape here; the MCP server itself
 * runs in camelrun-v2-ops-mcp (ops-mcp/scan-login-mcp.ts) so the ingress bundle carries no MCP SDK or zod.
 */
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
  if (!env.OPS_MCP) return Response.json({ error: "ops_mcp_unconfigured" }, { status: 503, headers });
  try {
    return await env.OPS_MCP.scanLoginMcp(request, { adminToken });
  } catch {
    // The binding failed (not deployed, or an exception in the MCP Worker). Its message may carry the bearer.
    return new Response(null, { status: 503, headers });
  }
}
