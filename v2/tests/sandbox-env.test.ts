import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertEnvironmentNetwork,
  assertSystemPackagesInImage,
  normalizeSandboxEnvironment,
  sandboxEnvKey,
} from "../worker/src/lib/sandbox-env.ts";
import { assertSandboxPolicyConfirmed, sandboxPolicyKey, sandboxPolicyKeys } from "../worker/src/lib/sandbox-policy.ts";
import { ApiError } from "../worker/src/types.ts";

/**
 * Sandbox environments: packages and setup commands install once as the sandbox user, and VMs boot from the snapshot.
 * Every hop echoes the environment it booted (`envKey`), so code from before environments can never run a VM on the
 * bare image for an agent that has one.
 */

const bad = (fn: () => unknown, re: RegExp) =>
  assert.throws(fn, (err: unknown) => err instanceof ApiError && err.status === 400 && re.test(err.message));

describe("normalizeSandboxEnvironment", () => {
  it("normalizes packages, setup, env and files, and drops what is empty", () => {
    assert.equal(normalizeSandboxEnvironment(null), null);
    assert.equal(normalizeSandboxEnvironment({ packages: { pip: [] }, setup: [] }), null);
    assert.deepEqual(
      normalizeSandboxEnvironment({
        packages: { pip: ["pandas==2.2.3", "pandas==2.2.3"], npm: ["typescript"], go: ["golang.org/x/tools/gopls@latest"] },
        setup: ["echo a", { command: "make", cwd: "/workspace" }, { command: "ls", cwd: "/opt" }],
        env: { MODE: "test" },
        files: [{ path: "/workspace/conf/a.txt", data: "aGk=" }],
      }),
      {
        packages: { pip: ["pandas==2.2.3"], npm: ["typescript"], go: ["golang.org/x/tools/gopls@latest"] },
        setup: [{ command: "echo a" }, { command: "make" }, { command: "ls", cwd: "/opt" }],
        env: { MODE: "test" },
        files: [{ path: "conf/a.txt", data: "aGk=" }],
      },
    );
  });
  it("refuses what camelRun cannot install, naming the field", () => {
    bad(() => normalizeSandboxEnvironment({ packages: { apt: ["libpq-dev"] } }), /packages\.apt.*no system packages/);
    bad(() => normalizeSandboxEnvironment({ packages: { gem: ["rails"] } }), /no Ruby/);
    bad(() => normalizeSandboxEnvironment({ packages: { brew: ["x"] } }), /not a package manager/);
    bad(() => normalizeSandboxEnvironment({ packages: { pip: ["--extra-index-url=https://evil"] } }), /not a package name/);
    bad(() => normalizeSandboxEnvironment({ packages: { npm: ["a b"] } }), /not a package name/);
    bad(() => normalizeSandboxEnvironment({ setup: [""] }), /setup\[0\]\.command/);
    bad(() => normalizeSandboxEnvironment({ setup: [{ command: "x", cwd: "relative" }] }), /absolute/);
    bad(() => normalizeSandboxEnvironment({ env: { PATH: "/x" } }), /env\.PATH/);
    bad(() => normalizeSandboxEnvironment({ env: { CAMELFS_DAEMON_TOKEN: "x" } }), /CAMELFS_/);
    bad(() => normalizeSandboxEnvironment({ files: [{ path: "../x", data: "" }] }), /inside \/workspace/);
    bad(() => normalizeSandboxEnvironment({ image: "custom" }), /not a sandbox field/);
  });
  it("accepts system packages only when the image already has every one", () => {
    assertSystemPackagesInImage(["git", "curl", "build-essential"], "packages.system");
    bad(() => assertSystemPackagesInImage(["git", "ffmpeg"], "packages.system"), /\(ffmpeg\).*default image already has: .*git/);
  });
  it("needs the package-manager hosts under a limited network, as Managed Agents needs allow_package_managers", () => {
    const env = normalizeSandboxEnvironment({ packages: { pip: ["requests"] } });
    assertEnvironmentNetwork(env, null);
    assertEnvironmentNetwork(env, { allowedHosts: [], packageManagers: true });
    bad(() => assertEnvironmentNetwork(env, { allowedHosts: ["example.com"] }), /packageManagers: true/);
    // Setup commands alone run under the agent's own network, whatever it allows.
    assertEnvironmentNetwork(normalizeSandboxEnvironment({ setup: ["true"] }), { allowedHosts: [] });
  });
});

describe("sandboxEnvKey", () => {
  it("is stable across key order and changes with the definition and the build's network", async () => {
    const a = await sandboxEnvKey({ packages: { pip: ["x"], npm: ["y"] }, env: { A: "1", B: "2" } }, null);
    const b = await sandboxEnvKey({ env: { B: "2", A: "1" }, packages: { npm: ["y"], pip: ["x"] } }, null);
    assert.equal(a, b);
    assert.match(a, /^env-[0-9a-f]{32}$/);
    assert.notEqual(a, await sandboxEnvKey({ packages: { pip: ["x"], npm: ["y"] }, env: { A: "1", B: "3" } }, null));
    assert.notEqual(a, await sandboxEnvKey({ packages: { pip: ["x"], npm: ["y"] }, env: { A: "1", B: "2" } }, { allowedHosts: [], packageManagers: true }));
  });
});

describe("the environment is part of the confirmed sandbox policy", () => {
  const unconfirmed = (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "sandbox_policy_unconfirmed";
  it("refuses a VM that echoes no environment, or another one", () => {
    const keys = sandboxPolicyKeys(null, null, "env-0123456789abcdef0123456789abcdef");
    assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "", envKey: "env-0123456789abcdef0123456789abcdef" });
    // Code from before environments echoes nothing: it would have booted the bare image.
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "" }), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, undefined), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "", envKey: "env-ffffffffffffffffffffffffffffffff" }), unconfirmed);
    // A VM that runs an environment where none was asked is refused too.
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), { envKey: "env-0123456789abcdef0123456789abcdef" }), unconfirmed);
    // A bare VM from before environments still confirms a bare expectation.
    assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), {});
  });
  it("keys a cached VM session by its environment", () => {
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null)), "");
    assert.notEqual(sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-a")), sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-b")));
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys({ allowedHosts: ["example.com"] }, null)), "limited:example.com|");
  });
});
