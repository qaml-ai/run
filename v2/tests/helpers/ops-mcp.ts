import { opsMcpService } from "../../ops-mcp/service.ts";

type V2Binding = { fetch(request: Request): Promise<Response> };

/**
 * An ingress env with `OPS_MCP` wired to the ops-mcp Worker's handlers in process, calling the same `V2` stub the
 * ingress uses. Production reaches them over a service binding (tests/ops-mcp-worker.test.ts runs that in workerd).
 */
export function withOpsMcp<E extends { V2: V2Binding }>(env: E): E & { OPS_MCP: ReturnType<typeof opsMcpService> } {
  return { ...env, OPS_MCP: opsMcpService({ V2: { fetch: (request) => env.V2.fetch(request) } }) };
}
