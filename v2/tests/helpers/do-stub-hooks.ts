/**
 * For a module resolve hook (`registerHooks` from node:module): replaces the Durable Object stub modules that
 * worker/src imports with `overrides` (ES module source), so code under test talks to a fake TenantDO or AgentDO.
 *
 * worker/src imports `getTenantStub` from tenant-rpc.ts, `getAgentStub` from agent/shared.ts, and the tenant
 * helpers (`assertByokInfraFunds`, `platformCreditReserve`, ...) from tenant/shared.ts, not from tenant-do.ts or
 * agent-do.ts (tests/bundle-import-guards.test.ts). Each of those slim modules is served as `overrides` followed by
 * `export *` of the real module, so its other exports stay real and the names in `overrides` win. tenant-do.ts and
 * agent-do.ts themselves are replaced whole.
 */
const MODULES = {
  tenant: ["/worker/src/tenant-rpc.ts", "/worker/src/tenant/shared.ts", "/worker/src/tenant-do.ts"],
  agent: ["/worker/src/agent/shared.ts", "/worker/src/agent-do.ts"],
} as const;

export function doStubUrl(
  kind: keyof typeof MODULES,
  specifier: string,
  parentURL: string | undefined,
  overrides: string,
): string | undefined {
  if (!parentURL?.includes("/worker/src/") || !specifier.startsWith(".")) return undefined;
  const resolved = new URL(specifier, parentURL);
  if (!MODULES[kind].some((path) => resolved.pathname.endsWith(path))) return undefined;
  const real = resolved.pathname.endsWith("-do.ts") ? "" : `\nexport * from ${JSON.stringify(resolved.href)};`;
  return `data:text/javascript,${encodeURIComponent(overrides + real)}`;
}
