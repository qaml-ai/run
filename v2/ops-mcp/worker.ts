/**
 * camelrun-v2-ops-mcp: the operator MCP servers (`/ops/mcp` and `/ops/scan-login/mcp`), split out of the ingress so
 * the ingress does not load the MCP SDK, zod and ajv on every cold start. The ingress authorizes each request and
 * calls `opsMcp` or `scanLoginMcp` over its `OPS_MCP` service binding (contract: ./rpc.ts). No routes; plain HTTP
 * requests get 404.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import type { OpsMcpContext, OpsMcpService, ScanLoginMcpContext } from "./rpc.ts";
import { opsMcpService, type OpsMcpEnv } from "./service.ts";

export default class OpsMcp extends WorkerEntrypoint<OpsMcpEnv> implements OpsMcpService {
  fetch(): Response {
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  opsMcp(request: Request, context: OpsMcpContext): Promise<Response> {
    return opsMcpService(this.env).opsMcp(request, context);
  }

  scanLoginMcp(request: Request, context: ScanLoginMcpContext): Promise<Response> {
    return opsMcpService(this.env).scanLoginMcp(request, context);
  }
}
