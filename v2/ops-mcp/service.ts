import { handleOpsMcpRequest } from "./ops-mcp.ts";
import type { OpsMcpService } from "./rpc.ts";
import { handleScanLoginMcpRequest } from "./scan-login-mcp.ts";

export interface OpsMcpEnv {
  /** Service binding to the API Worker. */
  V2: { fetch(request: Request): Promise<Response> };
}

/** The two MCP endpoints over an env. The Worker entrypoint wraps this; tests call it in process. */
export function opsMcpService(env: OpsMcpEnv): OpsMcpService {
  return {
    opsMcp: (request, context) => handleOpsMcpRequest(request, env, context),
    scanLoginMcp: (request, context) => handleScanLoginMcpRequest(request, env, context),
  };
}
