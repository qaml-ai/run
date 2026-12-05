/**
 * The paths the AgentCore compat layer owns, apart from its routes (`routes.ts`): the Worker's entry checks a request
 * against them and loads the routes module only for one of these, so a cold isolate does not parse the AgentCore
 * layer (v2/docs/COLD_BOOT.md).
 */
export const DATA_PREFIX = "/agentcore";
export const CONTROL_PREFIX = "/agentcore/control";

/** True for every path the AgentCore compat layer owns. */
export function isAgentCorePath(pathname: string): boolean {
  return pathname === DATA_PREFIX || pathname.startsWith(`${DATA_PREFIX}/`) || pathname === "/v2/agentcore" ||
    pathname.startsWith("/v2/agentcore/") || pathname === "/v2/import/agentcore";
}
