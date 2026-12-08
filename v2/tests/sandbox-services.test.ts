import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CamelFsVmExecRequest, CamelFsVmExecResult, CamelFsVmInfo } from "../worker/src/camelfs.ts";
import {
  MAX_SERVICES,
  normalizeSandboxEnvironment,
  sandboxBuildSpec,
  sandboxEnvKey,
  sandboxServicesKey,
  type SandboxService,
} from "../worker/src/lib/sandbox-env.ts";
import { assertSandboxPolicyConfirmed, sandboxPolicyKey, sandboxPolicyKeys } from "../worker/src/lib/sandbox-policy.ts";
import { createCamelFsExecutionEnv, type CamelFsClientLike } from "../worker/src/pi/camelfs-env.ts";
import { ApiError, type Env } from "../worker/src/types.ts";

/**
 * Background services (`sandbox.services`): long-running processes every VM of the agent starts when it mounts and
 * the daemon supervises. They are not part of the environment's build (changing them never rebuilds a snapshot), and
 * every hop confirms them (`servicesKey`), so a daemon from before services never runs the VM without them.
 */

const bad = (fn: () => unknown, re: RegExp) =>
  assert.throws(fn, (err: unknown) => err instanceof ApiError && err.status === 400 && re.test(err.message));

const PG: SandboxService = {
  name: "postgres",
  command: "exec postgres -D /tmp/pg -k /tmp",
  ready: { command: "pg_isready -h /tmp", timeoutS: 60 },
};

describe("sandbox.services", () => {
  it("normalizes services and drops defaults", () => {
    assert.deepEqual(
      normalizeSandboxEnvironment({
        services: [
          { ...PG, cwd: "/workspace", restart: "always" },
          { name: "redis", command: "redis-server", cwd: "/tmp", env: { A: "1" }, ready: { port: 6379 }, restart: "on-failure" },
        ],
      }),
      { services: [PG, { name: "redis", command: "redis-server", cwd: "/tmp", env: { A: "1" }, ready: { port: 6379 }, restart: "on-failure" }] },
    );
    assert.equal(normalizeSandboxEnvironment({ services: [] }), null);
  });
  it("refuses what the daemon cannot run, naming the field", () => {
    bad(() => normalizeSandboxEnvironment({ services: {} }), /sandbox\.services/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "Bad", command: "x" }] }), /services\[0\]\.name/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x" }, { name: "a", command: "y" }] }), /already a service/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: " " }] }), /services\[0\]\.command/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", user: "postgres" }] }), /services\[0\]\.user` is not a service field/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", cwd: "tmp" }] }), /cwd/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", env: { PATH: "/x" } }] }), /env\.PATH/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", ready: {} }] }), /exactly one of command or port/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", ready: { port: 1, command: "true" } }] }), /exactly one/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", ready: { port: 70000 } }] }), /ready\.port/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", ready: { port: 1, timeoutS: 301 } }] }), /timeoutS/);
    bad(() => normalizeSandboxEnvironment({ services: [{ name: "a", command: "x", restart: "sometimes" }] }), /restart/);
    const many = Array.from({ length: MAX_SERVICES + 1 }, (_, i) => ({ name: `s${i}`, command: "x" }));
    bad(() => normalizeSandboxEnvironment({ services: many }), /at most 8 services/);
  });
  it("is not built: services never change the environment's key, and a sandbox of services alone builds nothing", async () => {
    const env = normalizeSandboxEnvironment({ packages: { system: ["postgresql"] } })!;
    const withServices = normalizeSandboxEnvironment({ packages: { system: ["postgresql"] }, services: [PG] })!;
    assert.equal(await sandboxEnvKey(withServices, null), await sandboxEnvKey(env, null));
    assert.deepEqual(sandboxBuildSpec(withServices), env);
    assert.equal(sandboxBuildSpec(normalizeSandboxEnvironment({ services: [PG] })), null);
  });
  it("keys services by their definition", () => {
    assert.equal(sandboxServicesKey([]), "");
    const k = sandboxServicesKey([PG]);
    assert.match(k, /^svc-[0-9a-f]{32}$/);
    assert.equal(sandboxServicesKey([{ ...PG, ready: { timeoutS: 60, command: "pg_isready -h /tmp" } }]), k, "key order does not matter");
    assert.notEqual(sandboxServicesKey([{ ...PG, command: "postgres" }]), k);
  });
});

describe("services are part of the confirmed sandbox policy", () => {
  const unconfirmed = (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "sandbox_policy_unconfirmed";
  const key = sandboxServicesKey([PG]);
  it("refuses a VM that echoes no services key, or another one", () => {
    const keys = sandboxPolicyKeys(null, null, null, null, null, key);
    assertSandboxPolicyConfirmed("x", keys, keys);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "" }), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { ...keys, servicesKey: "svc-other" }), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), { servicesKey: key }), unconfirmed);
  });
  it("keys a cached VM session by its services, and leaves the keys of VMs without them as they were", () => {
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null)), "");
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-1", "standard-2")), "||env-1|standard-2");
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null, null, null, null, key)), `||||${key}`);
  });
});

/** A camelfs client whose lineage DO echoes the services it booted with, or not (code from before services). */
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
  async ensureVm(req: { lineage: string; ref: string; holder: string; services?: SandboxService[]; servicesKey?: string }): Promise<CamelFsVmInfo> {
    this.boots.push(req);
    return {
      vmId: `vm_${this.boots.length}`,
      lineage: req.lineage,
      ref: req.ref,
      holder: req.holder,
      state: "running",
      headCommit: "c0",
      leaseExpiresAt: Date.now() + 600_000,
      networkKey: "",
      accessKey: "",
      ...(this.echo && req.servicesKey ? { servicesKey: req.servicesKey } : {}),
    };
  }
  async execVm(_vmId: string, _lineage: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult> {
    this.execs.push(req);
    return { execId: req.execId, exitCode: 0, stdout: "ran\n", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 1 } as CamelFsVmExecResult;
  }
}

function execEnvFor(client: FakeCamelFs, services: SandboxService[]) {
  const sessions = new Map<string, { vmId: string; leaseExpiresAt: number }>();
  return createCamelFsExecutionEnv({
    env: {} as Env,
    tenantId: "tnt_services",
    agentId: "agt_services",
    ensureRepo: async () => ({ repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" }),
    client,
    getServices: () => services,
    getVmSession: (branch, key) => sessions.get(`${branch}|${key}`) ?? null,
    saveVmSession: (branch, vmId, leaseExpiresAt, key) => sessions.set(`${branch}|${key}`, { vmId, leaseExpiresAt }),
    clearVmSession: (branch) => { for (const k of sessions.keys()) if (k.startsWith(`${branch}|`)) sessions.delete(k); },
  });
}

describe("bash boots its VM with the agent's services", () => {
  it("sends the services and their key on the boot and every command", async () => {
    const client = new FakeCamelFs(true);
    const env = execEnvFor(client, [PG]);
    for (const cmd of ["psql -h /tmp -c 'SELECT 1'", "echo again"]) {
      const res = await env.exec(cmd, undefined, BACKGROUND_CONTEXT);
      assert.equal(res.ok, true, res.ok ? "" : res.error.message);
    }
    assert.equal(client.boots.length, 1, "the second command reuses the VM");
    assert.deepEqual(client.boots[0]!.services, [PG]);
    assert.equal(client.boots[0]!.servicesKey, sandboxServicesKey([PG]));
    assert.deepEqual(client.execs.map((e) => e.servicesKey), [sandboxServicesKey([PG]), sandboxServicesKey([PG])]);
  });
  it("runs nothing on a VM that did not confirm its services", async () => {
    const client = new FakeCamelFs(false);
    const res = await execEnvFor(client, [PG]).exec("psql", undefined, BACKGROUND_CONTEXT);
    assert.equal(res.ok, false);
    assert.match(res.ok ? "" : res.error.message, /did not confirm the sandbox policy.*services/);
    assert.equal(client.execs.length, 0);
  });
  it("without services sends neither field", async () => {
    const client = new FakeCamelFs(false);
    const res = await execEnvFor(client, []).exec("echo hi", undefined, BACKGROUND_CONTEXT);
    assert.equal(res.ok, true);
    assert.equal("services" in client.boots[0]!, false);
    assert.equal(client.execs[0]!.servicesKey, undefined);
  });
});
