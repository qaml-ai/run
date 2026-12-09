import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";
import type { SandboxEnvironment } from "../worker/src/lib/sandbox-env.ts";

/**
 * Transient apt/mirror network errors during sandbox environment builds (e.g. deb.debian.org connection reset on
 * InRelease in react-lead-form, DNS temporary failures, timeouts, 5xx, Hash Sum mismatch) are retried with bounded
 * backoff before marking the environment failed and starting the 10-minute failed-env backoff. Permanent errors
 * (package not found, 404/403, untrusted NO_PUBKEY, dpkg/dependency errors, tenant setup failures) fail fast with
 * zero retries.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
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

const { CamelfsContainerDO, DAEMON_PROTOCOL, environmentHolderName } = await import("../worker/src/camelfs/container-do.ts");
const { envBuildRetryDelayMs, isTransientEnvBuildError } = await import("../worker/src/camelfs/env-retry.ts");
const { sandboxEnvKey } = await import("../worker/src/lib/sandbox-env.ts");

type DaemonOutcome = {
  state: "ready" | "failed";
  code?: string;
  error?: string;
  logTail?: string;
  stage?: string;
  systemInstalled?: string[];
  durationMs?: number;
  aptRetries?: number;
};

async function makeEnvHolderDo(outcomes: DaemonOutcome[], spec: SandboxEnvironment) {
  const tenantId = "tnt_apt_retry";
  const envKey = await sandboxEnvKey(spec, null);
  const holderName = environmentHolderName(tenantId, envKey);
  const id = { name: holderName, toString: () => holderName, equals: (other: unknown) => other === id };
  const data = new Map<string, unknown>();
  const storage = {
    async get(key: string) { return data.get(key); },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === "string") data.set(key, value);
      else for (const [k, v] of Object.entries(key)) data.set(k, v);
    },
    async delete(key: string) { return data.delete(key); },
    async setAlarm() {},
    async deleteAlarm() {},
    async getAlarm() { return null; },
  };
  let starts = 0;
  let destroys = 0;
  let installCalls = 0;
  let currentOutcome: DaemonOutcome | undefined;
  const container: Record<string, unknown> = {
    running: false,
    images: { camelfs: "test-image:1" },
    start() {
      starts++;
      this.running = true;
    },
    monitor: () => new Promise<never>(() => {}),
    exec: async () => ({ exitCode: Promise.resolve(0) }),
    getTcpPort: () => ({
      fetch: async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const path = new URL(url).pathname;
        if (path === "/healthz") {
          return new Response("ok", { headers: { "X-Camelfs-Daemon-Protocol": String(DAEMON_PROTOCOL) } });
        }
        if (path === "/env/install") {
          currentOutcome = outcomes[Math.min(installCalls, outcomes.length - 1)];
          installCalls++;
          return new Response(JSON.stringify({ state: "running", envKey }), { status: 202 });
        }
        if (path === "/env/status") {
          return new Response(JSON.stringify({ envKey, durationMs: 5, ...currentOutcome }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    }),
    interceptOutboundHttp: async () => {},
    interceptAllOutboundHttp: async () => {},
    interceptOutboundHttps: async () => {},
    snapshotContainer: async (opts?: { name?: string }) => ({ id: `snap-${opts?.name ?? envKey}-${starts}`, size: 1024 }),
    async destroy() {
      destroys++;
      this.running = false;
    },
  };
  const ctx = {
    id,
    storage,
    container,
    exports: { CamelfsBlobGateway: () => ({}), CamelfsEgressGateway: () => ({}) },
    waitUntil() {},
  };
  const env = { CAMELFS_CONTAINER_DO: { idFromName: (name: string) => (name === holderName ? id : {}) } };
  const dobj = new CamelfsContainerDO(ctx as never, env as never);
  Object.assign(dobj as unknown as Record<string, number>, {
    readyTimeoutMs: 500,
    readyWaitSlackMs: 200,
    envStatusPollMs: 5,
    envTransientRetryBaseMs: 5,
  });
  return {
    dobj,
    tenantId,
    envKey,
    spec,
    starts: () => starts,
    destroys: () => destroys,
    installCalls: () => installCalls,
  };
}

const TRANSIENT_SCENARIOS: Array<{ name: string; failure: DaemonOutcome }> = [
  {
    name: "react-lead-form connection reset on InRelease",
    failure: {
      state: "failed",
      code: "environment_package_install_failed",
      error: "apt-get update from https://deb.debian.org failed: W: OpenPGP signature verification failed: https://deb.debian.org/debian trixie InRelease: Splitting up /var/lib/apt/lists/partial/deb.debian.org_debian_dists_trixie_InRelease into data and signature failed; E: The repository 'https://deb.debian.org/debian trixie InRelease' is not signed.",
      logTail: "Err:1 https://deb.debian.org/debian trixie InRelease\n  OpenSSL system call error: error:00000000:lib(0)::reason(0)  - openssl (104: Connection reset by peer) Error reading from server - read (104: Connection reset by peer) [IP: fd00::119:1 443]\n  Splitting up /var/lib/apt/lists/partial/deb.debian.org_debian_dists_trixie_InRelease into data and signature failed\n",
    },
  },
  {
    name: "Temporary failure resolving deb.debian.org",
    failure: {
      state: "failed",
      code: "environment_package_install_failed",
      error: "apt-get update from https://deb.debian.org failed: W: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  Temporary failure resolving 'deb.debian.org'",
    },
  },
  {
    name: "Connection timed out",
    failure: {
      state: "failed",
      code: "environment_package_install_failed",
      error: "apt-get update from https://deb.debian.org failed: Err:1 https://deb.debian.org/debian trixie InRelease Could not connect to deb.debian.org:443, connection timed out",
    },
  },
  {
    name: "503 Service Unavailable",
    failure: {
      state: "failed",
      code: "environment_package_install_failed",
      error: "apt-get install failed: E: Failed to fetch https://deb.debian.org/debian/pool/main/t/tmux/tmux_3.5a-3_amd64.deb  503  Service Unavailable",
    },
  },
  {
    name: "Hash Sum mismatch",
    failure: {
      state: "failed",
      code: "environment_package_install_failed",
      error: "apt-get install failed: E: Failed to fetch https://deb.debian.org/debian/pool/main/t/tmux/tmux_3.5a-3_amd64.deb  Hash Sum mismatch",
    },
  },
];

describe("CamelfsContainerDO environment build apt transient retries", () => {
  it("recovers to ready when a system build fails transiently once then succeeds (5/5 scenarios)", async () => {
    const spec: SandboxEnvironment = { packages: { system: ["tmux"] } };
    let readyCount = 0;
    const failures: string[] = [];
    for (const scenario of TRANSIENT_SCENARIOS) {
      const h = await makeEnvHolderDo(
        [
          scenario.failure,
          { state: "ready", systemInstalled: ["tmux=3.5a-3"] },
        ],
        spec,
      );
      const queued = await h.dobj.environmentEnsure({ tenantId: h.tenantId, envKey: h.envKey, spec, network: null });
      assert.equal(queued.state, "pending");
      await h.dobj.alarm();
      const status = await h.dobj.environmentStatus(h.tenantId, h.envKey);
      if (status?.state === "ready" && status.snapshotId && h.installCalls() === 2) {
        readyCount++;
      } else {
        failures.push(`${scenario.name}: state=${status?.state} installCalls=${h.installCalls()} err=${status?.error?.message}`);
      }
    }
    assert.equal(
      readyCount,
      TRANSIENT_SCENARIOS.length,
      `transient-once env-build success ${readyCount}/${TRANSIENT_SCENARIOS.length}:\n${failures.join("\n")}`,
    );
  });

  it("stops after bounded retries when a transient apt error persists", async () => {
    const spec: SandboxEnvironment = { packages: { system: ["tmux"] } };
    const h = await makeEnvHolderDo([TRANSIENT_SCENARIOS[0]!.failure], spec);
    await h.dobj.environmentEnsure({ tenantId: h.tenantId, envKey: h.envKey, spec, network: null });
    await h.dobj.alarm();
    const status = await h.dobj.environmentStatus(h.tenantId, h.envKey);
    assert.equal(status?.state, "failed");
    assert.equal(status?.error?.code, "environment_package_install_failed");
    assert.equal(h.installCalls(), 3, "should attempt 3 bounded times (1 initial + 2 retries)");
    assert.equal(h.destroys(), 3, "every failed build container is destroyed");
  });

  it("fails fast without retries on permanent errors", async () => {
    const permanentCases: Array<{ name: string; spec: SandboxEnvironment; failure: DaemonOutcome }> = [
      {
        name: "package not found",
        spec: { packages: { system: ["nosuchpkg"] } },
        failure: {
          state: "failed",
          code: "environment_package_not_found",
          error: "not in Debian trixie (https://deb.debian.org): Unable to locate package nosuchpkg",
        },
      },
      {
        name: "404 Not Found",
        spec: { packages: { system: ["tmux"] } },
        failure: {
          state: "failed",
          code: "environment_package_install_failed",
          error: "apt-get install failed: E: Failed to fetch https://deb.debian.org/debian/pool/main/t/tmux/tmux_9.9_amd64.deb  404  Not Found",
        },
      },
      {
        name: "untrusted repo NO_PUBKEY",
        spec: { packages: { system: ["tmux"] } },
        failure: {
          state: "failed",
          code: "environment_package_install_failed",
          error: "apt-get update from https://deb.debian.org failed: W: GPG error: NO_PUBKEY 0E98404D386FA1D9; E: The repository 'https://deb.debian.org/debian trixie InRelease' is not signed.",
        },
      },
      {
        name: "dpkg maintainer error",
        spec: { packages: { system: ["tmux"] } },
        failure: {
          state: "failed",
          code: "environment_package_install_failed",
          error: "apt-get install failed: E: Sub-process /usr/bin/dpkg returned an error code (1)",
        },
      },
      {
        name: "tenant setup failure",
        spec: { setup: [{ command: "exit 1" }] },
        failure: {
          state: "failed",
          code: "environment_build_failed",
          error: "setup command 1 exited with 1",
        },
      },
    ];
    for (const tc of permanentCases) {
      const h = await makeEnvHolderDo([tc.failure, { state: "ready", systemInstalled: ["tmux=3.5a-3"] }], tc.spec);
      await h.dobj.environmentEnsure({ tenantId: h.tenantId, envKey: h.envKey, spec: tc.spec, network: null });
      await h.dobj.alarm();
      const status = await h.dobj.environmentStatus(h.tenantId, h.envKey);
      assert.equal(status?.state, "failed", `${tc.name}: expected failed`);
      assert.equal(status?.error?.code, tc.failure.code, `${tc.name}: expected code ${tc.failure.code}`);
      assert.equal(h.installCalls(), 1, `${tc.name}: must fail fast with 1 attempt (0 retries), got ${h.installCalls()}`);
    }
  });

  it("recovers a two-stage build (system + setup, like react-lead-form) when the system stage hits a transient apt reset", async () => {
    const spec: SandboxEnvironment = {
      packages: { system: ["tmux"] },
      setup: [{ command: "echo ok" }],
    };
    const h = await makeEnvHolderDo(
      [
        TRANSIENT_SCENARIOS[0]!.failure,
        { state: "ready", stage: "system", systemInstalled: ["tmux=3.5a-3"] },
        { state: "ready" },
      ],
      spec,
    );
    await h.dobj.environmentEnsure({ tenantId: h.tenantId, envKey: h.envKey, spec, network: null });
    await h.dobj.alarm();
    const status = await h.dobj.environmentStatus(h.tenantId, h.envKey);
    assert.equal(status?.state, "ready", `expected ready, got ${JSON.stringify(status)}`);
    assert.ok(status?.snapshotId, "expected final snapshot");
    assert.equal(h.installCalls(), 3, "system fail + system retry + tenant stage");
    assert.equal(status?.buildPhases?.[0]?.stage, "system");
    assert.equal(status?.buildPhases?.[0]?.aptRetries, 1);
    assert.equal(status?.buildPhases?.[1]?.stage, "tenant");
  });

  it("computes bounded exponential backoff and classifies transient vs permanent errors", () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((n) => envBuildRetryDelayMs(n, 2_000, 16_000)),
      [2_000, 4_000, 8_000, 16_000, 16_000],
    );
    assert.equal(envBuildRetryDelayMs(1, 0), 0);
    assert.equal(isTransientEnvBuildError("environment_package_install_failed", "502 Bad Gateway"), true);
    assert.equal(isTransientEnvBuildError("environment_package_install_failed", "404 Not Found"), false);
    assert.equal(isTransientEnvBuildError("environment_package_not_found", "Connection reset by peer"), false);
  });
});
