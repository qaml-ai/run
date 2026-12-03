import { SCAN_LOGIN_PATH } from "../../../shared/scan-login.ts";
import { handleAgentCore, isAgentCorePath } from "../compat/agentcore/routes.ts";
import { handleScanLogin, handleScanLoginAdmin, SCAN_LOGIN_ADMIN_PATH } from "../scan-login.ts";
import type { Env } from "../types.ts";

/** Routes that dispatch on the original URL and own their entire HTTP response. */
export function entryResponse(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  dispatch: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>,
): Promise<Response> | null {
  const { pathname } = new URL(request.url);
  if (pathname === SCAN_LOGIN_PATH) return handleScanLogin(request, env);
  if (pathname === SCAN_LOGIN_ADMIN_PATH) return handleScanLoginAdmin(request, env);
  // AWS Bedrock AgentCore compatibility; AGENTCORE_COMPAT_ENABLED=false turns every route into a 404.
  if (isAgentCorePath(pathname)) return handleAgentCore(request, env, ctx, dispatch);
  return null;
}
