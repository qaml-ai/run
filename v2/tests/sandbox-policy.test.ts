import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CamelFsVmExecRequest, CamelFsVmExecResult, CamelFsVmInfo } from "../worker/src/camelfs.ts";
import { assertSandboxPolicyConfirmed, sandboxPolicyKey, sandboxPolicyKeys } from "../worker/src/lib/sandbox-policy.ts";
import { createCamelFsExecutionEnv, type CamelFsClientLike } from "../worker/src/pi/camelfs-env.ts";
import { ApiError, type Env } from "../worker/src/types.ts";

/**
 * A sandbox policy is confirmed by every hop that applies it, so code from before a policy existed (a Durable Object
 * still on old code during a deferred rollout, an older daemon image) can never run a limited or read-only VM open.
 */

const LIMITED = { allowedHosts: ["example.com"] };
const READ_ONLY = { readOnly: true };

describe("assertSandboxPolicyConfirmed", () => {
  const unconfirmed = (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "sandbox_policy_unconfirmed";
  it("accepts a missing echo only for an unrestricted, writable VM (what code from before policies applies)", () => {
    assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), undefined);
    assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), {});
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(LIMITED, null), undefined), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(LIMITED, null), {}), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, READ_ONLY), { networkKey: "" }), unconfirmed);
  });
  it("needs the same keys echoed back, and refuses a restriction where none was asked", () => {
    const keys = sandboxPolicyKeys(LIMITED, READ_ONLY);
    assertSandboxPolicyConfirmed("x", keys, keys);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { ...keys, networkKey: "limited:other.example" }), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { ...keys, accessKey: "" }), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), { networkKey: keys.networkKey, accessKey: "" }), unconfirmed);
  });
  it("keys a cached VM session by both policies", () => {
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null)), "");
    const a = sandboxPolicyKey(sandboxPolicyKeys(LIMITED, null));
    const b = sandboxPolicyKey(sandboxPolicyKeys(null, READ_ONLY));
    const c = sandboxPolicyKey(sandboxPolicyKeys(LIMITED, READ_ONLY));
    assert.equal(new Set(["", a, b, c]).size, 4);
  });
  it("does not collide when a component contains the legacy `|` delimiter", () => {
    // A workspace access key containing `|` must not be mistaken for extra trailing policy fields.
    const workspaceWithPipe = sandboxPolicyKey({ networkKey: "", accessKey: "rop:a|b" });
    const workspaceAndEnv = sandboxPolicyKey({ networkKey: "", accessKey: "rop:a", envKey: "b" });
    assert.notEqual(workspaceWithPipe, workspaceAndEnv);
    const allFields = sandboxPolicyKey({
      networkKey: "net|x", accessKey: "acc|y", envKey: "env|z", sizeKey: "size|w", servicesKey: "svc|v",
    });
    assert.equal(new Set([workspaceWithPipe, workspaceAndEnv, allFields]).size, 3);
    assert.ok(workspaceWithPipe.startsWith("\0"));
  });
});

/** A camelfs client whose lineage DO echoes the applied keys, or not (code from before policies). */
class FakeCamelFs implements CamelFsClientLike {
  boots: Array<Record<string, unknown>> = [];
  execs: CamelFsVmExecRequest[] = [];
  private readonly echo: boolean;
  constructor(echo: boolean) {
    this.echo = echo;
  }
  async read(): Promise<never> { throw new Error("unused"); }
  async write(): Promise<never> { throw new Error("unused"); }
  async ls(): Promise<never> { throw new Error("unused"); }
  async ensureVm(req: { lineage: string; ref: string; holder: string; network?: { allowedHosts: string[] }; access?: { readOnly?: boolean } }): Promise<CamelFsVmInfo> {
    this.boots.push(req);
    const keys = sandboxPolicyKeys(req.network ?? null, req.access ?? null);
    return {
      vmId: `vm_${this.boots.length}`,
      lineage: req.lineage,
      ref: req.ref,
      holder: req.holder,
      state: "running",
      headCommit: "c0",
      leaseExpiresAt: Date.now() + 600_000,
      ...(this.echo ? keys : {}),
    };
  }
  async execVm(_vmId: string, _lineage: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult> {
    this.execs.push(req);
    return { execId: req.execId, exitCode: 0, stdout: "ran\n", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 1 } as CamelFsVmExecResult;
  }
  assertCanLimitNetwork(): void {}
}

function execEnvFor(client: FakeCamelFs, policy: { network?: typeof LIMITED; workspace?: typeof READ_ONLY }, sessions = new Map<string, { vmId: string; leaseExpiresAt: number }>()) {
  return createCamelFsExecutionEnv({
    env: {} as Env,
    tenantId: "tnt_policy",
    agentId: "agt_policy",
    ensureRepo: async () => ({ repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" }),
    client,
    getNetwork: () => policy.network,
    getWorkspaceAccess: () => policy.workspace,
    getVmSession: (branch, key) => sessions.get(`${branch}|${key}`) ?? null,
    saveVmSession: (branch, vmId, leaseExpiresAt, key) => sessions.set(`${branch}|${key}`, { vmId, leaseExpiresAt }),
    clearVmSession: (branch) => { for (const k of sessions.keys()) if (k.startsWith(`${branch}|`)) sessions.delete(k); },
  });
}

describe("bash refuses a VM whose policy the lineage did not confirm", () => {
  for (const [label, policy] of [["limited network", { network: LIMITED }], ["read-only workspace", { workspace: READ_ONLY }]] as const) {
    it(`${label}: an unconfirmed boot runs nothing`, async () => {
      const client = new FakeCamelFs(false);
      const res = await execEnvFor(client, policy).exec("curl https://www.google.com", undefined, BACKGROUND_CONTEXT);
      assert.equal(res.ok, false);
      assert.match(res.ok ? "" : res.error.message, /did not confirm the sandbox policy/);
      assert.equal(client.execs.length, 0, "the command never ran");
    });
    it(`${label}: a confirmed boot runs, and its cache entry is only for that policy`, async () => {
      const client = new FakeCamelFs(true);
      const sessions = new Map<string, { vmId: string; leaseExpiresAt: number }>();
      // A cache entry from before policies (unrestricted, writable) for the same branch is not reused.
      sessions.set("refs/heads/main|", { vmId: "vm_open", leaseExpiresAt: Date.now() + 600_000 });
      const res = await execEnvFor(client, policy, sessions).exec("echo hi", undefined, BACKGROUND_CONTEXT);
      assert.equal(res.ok, true, res.ok ? "" : res.error.message);
      assert.equal(client.boots.length, 1, "booted its own VM instead of the open one");
      assert.notEqual(client.execs[0]!.networkKey === "" && client.execs[0]!.accessKey === "", true);
    });
  }
  it("unrestricted and writable: a boot without an echo (old code) is fine, and the open cache entry is reused", async () => {
    const client = new FakeCamelFs(false);
    const sessions = new Map<string, { vmId: string; leaseExpiresAt: number }>();
    sessions.set("refs/heads/main|", { vmId: "vm_open", leaseExpiresAt: Date.now() + 600_000 });
    const res = await execEnvFor(client, {}, sessions).exec("echo hi", undefined, BACKGROUND_CONTEXT);
    assert.equal(res.ok, true);
    assert.equal(client.boots.length, 0);
  });
});
