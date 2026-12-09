import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A bash agent whose sandbox environment is still building prewarms its VM as soon as the build ends, instead of
 * skipping the prewarm, and its first command reuses that VM (production 2026-12-04: booting from a just-built
 * environment's snapshot took 5.5-8.5 s, paid by the first command after the model's first call).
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

const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { sandboxPolicyKeys } = await import("../worker/src/lib/sandbox-policy.ts");
const { vmSizeKey } = await import("../worker/src/lib/vm-size.ts");
const { createCamelFsExecutionEnv, prewarmCamelFsVm } = await import("../worker/src/pi/camelfs-env.ts");
const { prewarmVm, ENVIRONMENT_COMMAND_WAIT_MS } = await import("../worker/src/pi/engine-extensions.ts");

const ENV = { envKey: "env-0123456789abcdef0123456789abcdef", snapshotId: "snap-1" };

/** A lineage that boots a VM per ensureVm and echoes the policy it applied (the environment's key included). */
class FakeCamelFs {
  boots: Array<{ environment?: { envKey: string } }> = [];
  execVmIds: string[] = [];
  async read(): Promise<never> { throw new Error("unused"); }
  async write(): Promise<never> { throw new Error("unused"); }
  async ls(): Promise<never> { throw new Error("unused"); }
  async ensureVm(req: { lineage: string; ref: string; holder: string; environment?: { envKey: string } }) {
    this.boots.push(req);
    return {
      vmId: `vm_${this.boots.length}`, lineage: req.lineage, ref: req.ref, holder: req.holder, state: "running", headCommit: "c0",
      leaseExpiresAt: Date.now() + 600_000, reused: false,
      ...sandboxPolicyKeys(null, null, req.environment?.envKey, vmSizeKey(null), []),
    };
  }
  async execVm(vmId: string, _lineage: string, req: { execId: string }) {
    this.execVmIds.push(vmId);
    return { execId: req.execId, exitCode: 0, stdout: "ran\n", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 1 };
  }
  assertCanLimitNetwork(): void {}
}

describe("prewarm with an environment still building", () => {
  it("boots once, when the build ends, and the first command reuses that VM", async () => {
    const client = new FakeCamelFs();
    let finishBuild!: () => void;
    const built = new Promise<typeof ENV>((resolve) => { finishBuild = () => resolve(ENV); });
    const sessions = new Map<string, { vmId: string; leaseExpiresAt: number }>();
    let prewarm: Promise<unknown> = Promise.resolve();
    const opts = {
      env: {} as never,
      tenantId: "tnt_pw",
      agentId: "agt_pw",
      client: client as never,
      ensureRepo: async () => ({ repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" }),
      resolveEnvironment: () => built,
      getVmSession: (branch: string, key: string) => sessions.get(`${branch}|${key}`) ?? null,
      saveVmSession: (branch: string, vmId: string, leaseExpiresAt: number, key: string) => { sessions.set(`${branch}|${key}`, { vmId, leaseExpiresAt }); },
      clearVmSession: () => {},
      awaitVmPrewarm: () => prewarm.then(() => {}),
    };
    // What prewarmVm does: wait for the build, then boot.
    prewarm = (async () => prewarmCamelFsVm(opts as never, await opts.resolveEnvironment()))();
    // The session's first command arrives while the build is still running.
    const command = createCamelFsExecutionEnv(opts as never).exec("units -t '1 mile' km", undefined, BACKGROUND_CONTEXT);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(client.boots.length, 0, "nothing boots before the snapshot exists");
    finishBuild();
    const res = await command;
    assert.equal(res.ok, true, res.ok ? "" : String(res.error?.message));
    assert.equal(client.boots.length, 1, "one boot: the prewarm's");
    assert.equal(client.boots[0]!.environment?.envKey, ENV.envKey, "the VM boots from the environment");
    assert.deepEqual(client.execVmIds, ["vm_1"], "the command ran on the prewarmed VM");
  });

  it("prewarmVm waits for a pending build as long as a command would, instead of skipping", async () => {
    const waits: number[] = [];
    const kv = new Map<string, unknown>();
    let pending: Promise<unknown> | null = null;
    const t = {
      vmPrewarm: null as Promise<void> | null,
      vmWarmUntil: 0,
      host: {
        env: {},
        ctx: { storage: { kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => kv.set(k, v) } }, waitUntil: (p: Promise<unknown>) => { pending = p; } },
      },
      assertVmComputeCredits: async () => {},
      resolveSandboxEnvironment: async (waitMs: number) => {
        waits.push(waitMs);
        throw Object.assign(new Error("failed"), { code: "environment_failed" });
      },
    };
    prewarmVm(t as never, { id: "agt_x", builtins: ["bash"] } as never, "run");
    await pending;
    assert.deepEqual(waits, [ENVIRONMENT_COMMAND_WAIT_MS]);
    pending = null;
    prewarmVm(t as never, { id: "agt_x", builtins: ["bash"], vmPrewarm: "always" } as never, "upsert");
    await pending;
    assert.deepEqual(waits, [ENVIRONMENT_COMMAND_WAIT_MS, ENVIRONMENT_COMMAND_WAIT_MS]);
  });
});
