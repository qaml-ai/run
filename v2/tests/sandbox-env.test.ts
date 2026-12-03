import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertEnvironmentNetwork,
  confirmedHolder,
  DEBIAN_SNAPSHOT,
  normalizeSandboxEnvironment,
  validDebianPackage,
  sandboxEnvKey,
} from "../worker/src/lib/sandbox-env.ts";
import { assertSandboxPolicyConfirmed, requiredSandboxPolicyVersion, SANDBOX_POLICY_VERSION, sandboxPolicyKey, sandboxPolicyKeys } from "../worker/src/lib/sandbox-policy.ts";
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
    bad(() => normalizeSandboxEnvironment({ packages: { apt: ["libpq-dev"] } }), /packages\.apt.*packages\.system/);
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
  it("takes Debian system packages, pinned to a recorded snapshot, and drops the ones the image has", () => {
    assert.deepEqual(normalizeSandboxEnvironment({ packages: { system: ["units", "git", "graphviz=2.42.4-3", "units"] } }), {
      packages: { system: ["units", "graphviz=2.42.4-3"] },
      debianSnapshot: DEBIAN_SNAPSHOT,
    });
    // The timestamp recorded with an environment is kept, so its rebuilds install the same versions.
    assert.equal(normalizeSandboxEnvironment({ packages: { system: ["units"] }, debianSnapshot: "20260301T000000Z" })?.debianSnapshot, "20260301T000000Z");
    // Only image packages: nothing to install, no environment (and no snapshot).
    assert.equal(normalizeSandboxEnvironment({ packages: { system: ["git", "curl"] }, debianSnapshot: "20260301T000000Z" }), null);
    // A pinned version of an image package installs (it may differ from the image's).
    assert.deepEqual(normalizeSandboxEnvironment({ packages: { system: ["git=1:2.47.2-0.2"] } })?.packages, { system: ["git=1:2.47.2-0.2"] });
    for (const p of ["Units", "units:amd64", "units/trixie", "units*", "-units", "units=", "units=latest", "https://evil/x.deb", "./x.deb", "u"]) {
      assert.equal(validDebianPackage(p), false, p);
      bad(() => normalizeSandboxEnvironment({ packages: { system: [p] } }), /packages\.system.*not a Debian package/);
    }
    for (const ts of ["latest", "2026-12-01", "20200101T000000Z", "20261301T000000Z", "29990101T000000Z"]) {
      bad(() => normalizeSandboxEnvironment({ packages: { system: ["units"] }, debianSnapshot: ts }), /debianSnapshot/);
    }
    bad(() => normalizeSandboxEnvironment({ packages: { system: Array.from({ length: 501 }, (_, i) => `p${i}x`) } }), /at most 500/);
  });
  it("needs no package-manager hosts for system packages: their build reaches only the Debian mirror", () => {
    assertEnvironmentNetwork(normalizeSandboxEnvironment({ packages: { system: ["units"] } }), { allowedHosts: [] });
  });
  it("stores system packages only in an agent object that confirms them (policy 6)", () => {
    assert.equal(SANDBOX_POLICY_VERSION, 6);
    assert.equal(requiredSandboxPolicyVersion(null, normalizeSandboxEnvironment({ packages: { system: ["units"] } })), 6);
    assert.equal(requiredSandboxPolicyVersion(null, normalizeSandboxEnvironment({ packages: { pip: ["x"] } })), 2);
  });
  it("refuses a builder on code from before system packages", () => {
    const spec = normalizeSandboxEnvironment({ packages: { system: ["units"] } })!;
    const status = { envKey: "env-0123456789abcdef0123456789abcdef", state: "ready" as const, updatedAt: 1 };
    assert.throws(() => confirmedHolder(spec, status), (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "sandbox_policy_unconfirmed");
    assert.equal(confirmedHolder(spec, { ...status, envProtocol: 2 }).state, "ready");
    // An environment without system packages does not need it.
    assert.equal(confirmedHolder({ packages: { pip: ["x"] } }, status).state, "ready");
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

describe("the OpenAI facade's system packages", async () => {
  const { environmentInfo, environmentSandbox, normalizeHostedEnvironment } = await import("../worker/src/compat/openai/mapping.ts");
  it("records the Debian snapshot with the environment, never returns it, and reports a named build failure", () => {
    const env = normalizeHostedEnvironment({ type: "openai_hosted", packages: { system: ["units", "git"] } }, "env_test", "environment");
    assert.equal(env.debian_snapshot, DEBIAN_SNAPSHOT);
    assert.deepEqual(environmentSandbox(env), { packages: { system: ["units"] }, debianSnapshot: DEBIAN_SNAPSHOT });
    // A stored environment keeps its own timestamp.
    assert.equal(environmentSandbox({ ...env, debian_snapshot: "20260301T000000Z" })?.debianSnapshot, "20260301T000000Z");
    const failed = environmentInfo(env, {
      envKey: "env-0123456789abcdef0123456789abcdef",
      state: "failed",
      updatedAt: 1,
      error: { code: "environment_package_not_found", message: "not in Debian trixie (snapshot 20261201T000000Z): Unable to locate package nosuch" },
    });
    assert.equal(failed.status, "failed");
    assert.deepEqual((failed.last_error as { code: string }).code, "environment_package_not_found");
    assert.doesNotMatch(JSON.stringify(failed), /debian_snapshot/);
    // Only image packages: nothing to build, ready at once, no snapshot recorded.
    const imageOnly = normalizeHostedEnvironment({ type: "openai_hosted", packages: { system: ["git"] } }, "env_t2", "environment");
    assert.equal(imageOnly.debian_snapshot, undefined);
    assert.equal(environmentInfo(imageOnly).status, "ready");
  });
});
