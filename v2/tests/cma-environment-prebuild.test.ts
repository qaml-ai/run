import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A Managed Agents environment with packages starts its build when it is created, under the key its sessions build
 * under: the first session then finds it built or building instead of starting it (agent sandbox benchmark,
 * 2026-12-04: the build started at sessions.create, after environments.create had returned).
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
          export const env = {};
        `)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { environmentBuildPlan } = await import("../worker/src/compat/anthropic/routes.ts");
const { normalizeSandboxEnvironment, sandboxEnvKey } = await import("../worker/src/lib/sandbox-env.ts");
const { normalizeNetworkPolicy } = await import("../worker/src/lib/network-policy.ts");

describe("Managed Agents environments: the build starts at create, under its sessions' key", () => {
  it("plans the same sandbox and network a session on the environment builds under", async () => {
    const environment = {
      id: "env_x",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.example.com"], allow_package_managers: true }, packages: { apt: ["units"], pip: ["requests"] } },
    };
    const plan = environmentBuildPlan(environment);
    assert.ok(plan);
    const sessionSandbox = normalizeSandboxEnvironment({ packages: { system: ["units"], pip: ["requests"], npm: [], cargo: [], go: [], gem: [] } }, "config");
    const sessionNetwork = normalizeNetworkPolicy({ allowedHosts: ["api.example.com"], packageManagers: true });
    assert.equal(await sandboxEnvKey(plan.sandbox, plan.network), await sandboxEnvKey(sessionSandbox!, sessionNetwork));
  });

  it("plans nothing for an environment without packages, and builds unrestricted ones without a network policy", () => {
    assert.equal(environmentBuildPlan({ config: { type: "cloud", networking: { type: "unrestricted" } } }), null);
    assert.equal(environmentBuildPlan({ config: null }), null);
    const open = environmentBuildPlan({ config: { type: "cloud", networking: { type: "unrestricted" }, packages: { npm: ["typescript"] } } });
    assert.equal(open?.network, null);
  });
});
