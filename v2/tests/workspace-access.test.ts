import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accessFromKey,
  assertRootUsersAllowed,
  assertWorkspaceWritable,
  deniedWritePath,
  deniesRemove,
  deniesWrite,
  hasWorkspacePolicy,
  isRestricted,
  normalizeWorkspaceAccess,
  rootUsersEnabled,
  workspaceAccessKey,
} from "../worker/src/lib/workspace-access.ts";
import { assertSandboxPolicyConfirmed, sandboxPolicyKeys } from "../worker/src/lib/sandbox-policy.ts";
import { environmentWorkspace, sessionWorkspace } from "../worker/src/compat/anthropic/workspace.ts";
import { exactWorkspacePath } from "../worker/src/camelfs/objects.ts";

describe("read-only workspace policy (unit)", () => {
  it("normalizes like camelfsd's NormalizeAccess", () => {
    assert.deepEqual(normalizeWorkspaceAccess(undefined), {});
    assert.deepEqual(normalizeWorkspaceAccess(null), {});
    assert.deepEqual(normalizeWorkspaceAccess({ readOnly: true, readOnlyPaths: ["x"] }), { readOnly: true });
    assert.deepEqual(normalizeWorkspaceAccess({ readOnlyPaths: ["/workspace"] }), { readOnly: true });
    assert.deepEqual(
      normalizeWorkspaceAccess({ readOnlyPaths: ["/workspace/ref/", "ref/sub", "docs", "./ref", "refs"] }),
      { readOnlyPaths: ["docs", "ref", "refs"] },
    );
    assert.deepEqual(normalizeWorkspaceAccess({ readOnlyPaths: [] }), {});
    for (const bad of [{ readOnly: "yes" }, { readOnlyPaths: "ref" }, { readOnlyPaths: ["../etc"] }, { readOnlyPaths: [1] }, [], "ro",
      { readOnlyPaths: Array.from({ length: 17 }, (_, i) => `p${i}`) }]) {
      assert.throws(() => normalizeWorkspaceAccess(bad), (e: { status?: number }) => e.status === 400, JSON.stringify(bad));
    }
  });

  it("refuses writes inside read-only paths, and removing their ancestors, under any spelling", () => {
    const a = { readOnlyPaths: ["ref", "vendor/lib"] };
    for (const p of ["ref", "ref/a.txt", "/workspace/ref/a", " ref/a", "ref\\a", "./ref/a", "vendor/lib/x"]) {
      assert.equal(deniesWrite(a, p), true, p);
    }
    for (const p of ["refs/a", "scratch/x", "vendor/other", "vendor"]) assert.equal(deniesWrite(a, p), false, p);
    assert.equal(deniesRemove(a, "vendor"), true);
    assert.equal(deniesRemove(a, ""), true);
    assert.equal(deniesRemove(a, "vendor/other"), false);
    assert.equal(deniedWritePath(a, { puts: [{ path: "scratch/a" }], moves: [{ from: "x", to: "y" }] }), null);
    assert.equal(deniedWritePath(a, { moves: [{ from: "ref/a", to: "x" }] }), "ref/a");
    assert.equal(deniedWritePath(a, { deletes: ["vendor"] }), "vendor");
    assert.equal(deniedWritePath({ readOnly: true }, { puts: [{ path: "anything" }] }), "anything");
    assert.throws(() => assertWorkspaceWritable({ readOnly: true }, { wholeTree: true }), /workspace_read_only/);
    assert.throws(() => assertWorkspaceWritable(a, { wholeTree: true }), /workspace_read_only/);
    assert.doesNotThrow(() => assertWorkspaceWritable(undefined, { wholeTree: true }));
    assert.doesNotThrow(() => assertWorkspaceWritable(a, { puts: [{ path: "scratch/a" }] }));
  });

  it("keys a VM by its policy and round-trips the key", () => {
    assert.equal(workspaceAccessKey(undefined), "");
    assert.equal(workspaceAccessKey({}), "");
    assert.equal(workspaceAccessKey({ readOnly: true }), "ro");
    const p = { readOnlyPaths: ["a", "b/c"] };
    assert.deepEqual(accessFromKey(workspaceAccessKey(p)), p);
    assert.deepEqual(accessFromKey("ro"), { readOnly: true });
    assert.deepEqual(accessFromKey(""), {});
  });

  it("carries sessionDir in the policy and its key, apart from any restriction", () => {
    assert.deepEqual(normalizeWorkspaceAccess({ sessionDir: true }), { sessionDir: true });
    assert.deepEqual(normalizeWorkspaceAccess({ sessionDir: false }), {});
    assert.deepEqual(normalizeWorkspaceAccess({ readOnly: true, sessionDir: true }), { readOnly: true, sessionDir: true });
    assert.deepEqual(normalizeWorkspaceAccess({ readOnlyPaths: ["/workspace/ref"], sessionDir: true }), { readOnlyPaths: ["ref"], sessionDir: true });
    assert.throws(() => normalizeWorkspaceAccess({ sessionDir: "yes" }), (e: { status?: number }) => e.status === 400);
    assert.equal(isRestricted({ sessionDir: true }), false);
    assert.equal(hasWorkspacePolicy({ sessionDir: true }), true);
    assert.equal(hasWorkspacePolicy({}), false);
    assert.equal(deniesWrite({ sessionDir: true }, "mnt/session/outputs/a"), false);
    for (const a of [{ sessionDir: true }, { readOnly: true, sessionDir: true }, { readOnlyPaths: ["a", "b/c"], sessionDir: true }]) {
      assert.deepEqual(accessFromKey(workspaceAccessKey(a)), a);
    }
    assert.equal(workspaceAccessKey({ sessionDir: true }), "sd;");
    assert.notEqual(workspaceAccessKey({ sessionDir: true }), workspaceAccessKey({}));
    assert.notEqual(workspaceAccessKey({ readOnly: true, sessionDir: true }), workspaceAccessKey({ readOnly: true }));
  });

  it("carries rootUsers (opt-in uid range) in the policy and its key, apart from every other flag", () => {
    assert.deepEqual(normalizeWorkspaceAccess({ rootUsers: true }), { rootUsers: true });
    assert.deepEqual(normalizeWorkspaceAccess({ rootUsers: false }), {});
    assert.throws(() => normalizeWorkspaceAccess({ rootUsers: "yes" }), (e: { status?: number }) => e.status === 400);
    assert.equal(isRestricted({ rootUsers: true }), false);
    assert.equal(hasWorkspacePolicy({ rootUsers: true }), true);
    assert.equal(workspaceAccessKey({ rootUsers: true }), "ru;");
    for (const a of [{ rootUsers: true }, { readOnly: true, rootUsers: true }, { readOnlyPaths: ["a"], sessionDir: true, memoryDir: true, rootUsers: true }]) {
      assert.deepEqual(accessFromKey(workspaceAccessKey(a)), a);
      assert.notEqual(workspaceAccessKey(a), workspaceAccessKey({ ...a, rootUsers: undefined }));
    }
  });

  it("reads a key with an unknown flag prefix as read-only (fail closed across a rollback)", () => {
    assert.deepEqual(accessFromKey("zz;"), { readOnly: true });
    assert.deepEqual(accessFromKey("sd;zz;rop:a"), { readOnly: true });
    assert.deepEqual(accessFromKey("ru;ro"), { readOnly: true, rootUsers: true });
    assert.deepEqual(accessFromKey("ru;"), { rootUsers: true });
  });

  it("gates rootUsers behind CAMELFS_ROOT_USERS=on and a tenant allowlist (403 workspace_root_users_not_enabled)", () => {
    const denied = (e: { status?: number; code?: string }) => e.status === 403 && e.code === "workspace_root_users_not_enabled";
    const ru = { rootUsers: true };
    assert.throws(() => assertRootUsersAllowed({}, "tnt_a", ru), denied);
    assert.throws(() => assertRootUsersAllowed({ CAMELFS_ROOT_USERS: "on" }, "tnt_a", ru), denied);
    assert.throws(() => assertRootUsersAllowed({ CAMELFS_ROOT_USERS: "off", CAMELFS_ROOT_USERS_TENANTS: "tnt_a" }, "tnt_a", ru), denied);
    assert.throws(() => assertRootUsersAllowed({ CAMELFS_ROOT_USERS: "on", CAMELFS_ROOT_USERS_TENANTS: "tnt_b, tnt_c" }, "tnt_a", ru), denied);
    assert.throws(() => assertRootUsersAllowed({ CAMELFS_ROOT_USERS: "on", CAMELFS_ROOT_USERS_TENANTS: "*" }, "tnt_a", ru), denied);
    assert.throws(() => assertRootUsersAllowed({ CAMELFS_ROOT_USERS: "on", CAMELFS_ROOT_USERS_TENANTS: "tnt_a" }, "", ru), denied);
    assertRootUsersAllowed({ CAMELFS_ROOT_USERS: "on", CAMELFS_ROOT_USERS_TENANTS: "tnt_b, tnt_a" }, "tnt_a", ru);
    // Everything else is untouched by the gate.
    assertRootUsersAllowed({}, "tnt_a", { readOnly: true, sessionDir: true });
    assertRootUsersAllowed({}, "tnt_a", null);
    assert.equal(rootUsersEnabled({ CAMELFS_ROOT_USERS: "on", CAMELFS_ROOT_USERS_TENANTS: "tnt_a" }, "tnt_a"), true);
  });

  it("a daemon that does not echo rootUsers is refused with sandbox_policy_unconfirmed", () => {
    const want = { readOnly: true, rootUsers: true };
    const expected = sandboxPolicyKeys(null, want);
    // An older container image ignores rootUsers and echoes only readOnly.
    const old = { readOnly: true };
    assert.throws(
      () => assertSandboxPolicyConfirmed("the workspace container", expected, { networkKey: "", accessKey: workspaceAccessKey(normalizeWorkspaceAccess(old)) }),
      (e: { status?: number; code?: string }) => e.status === 503 && e.code === "sandbox_policy_unconfirmed",
    );
    assert.doesNotThrow(() =>
      assertSandboxPolicyConfirmed("the workspace container", expected, {
        networkKey: "",
        accessKey: workspaceAccessKey(normalizeWorkspaceAccess({ ...old, rootUsers: true })),
      }));
  });

  it("carries memoryDir in the policy and its key, apart from sessionDir and any restriction", () => {
    assert.deepEqual(normalizeWorkspaceAccess({ memoryDir: true }), { memoryDir: true });
    assert.deepEqual(normalizeWorkspaceAccess({ memoryDir: false }), {});
    assert.deepEqual(
      normalizeWorkspaceAccess({ readOnlyPaths: ["/workspace/mnt/memory/ref"], sessionDir: true, memoryDir: true }),
      { readOnlyPaths: ["mnt/memory/ref"], sessionDir: true, memoryDir: true },
    );
    assert.throws(() => normalizeWorkspaceAccess({ memoryDir: "yes" }), (e: { status?: number }) => e.status === 400);
    assert.equal(isRestricted({ memoryDir: true }), false);
    assert.equal(hasWorkspacePolicy({ memoryDir: true }), true);
    for (const a of [
      { memoryDir: true },
      { sessionDir: true, memoryDir: true },
      { readOnly: true, sessionDir: true, memoryDir: true },
      { readOnlyPaths: ["mnt/memory/ref"], sessionDir: true, memoryDir: true },
      { readOnlyPaths: ["mnt/memory/ref"], memoryDir: true },
    ]) {
      assert.deepEqual(accessFromKey(workspaceAccessKey(a)), a);
    }
    assert.equal(workspaceAccessKey({ sessionDir: true, memoryDir: true }), "sd;md;");
    // A VM booted without the link is never reused for a session that needs it, nor the other way round.
    assert.notEqual(workspaceAccessKey({ sessionDir: true, memoryDir: true }), workspaceAccessKey({ sessionDir: true }));
    assert.notEqual(
      workspaceAccessKey({ readOnlyPaths: ["mnt/memory/ref"], sessionDir: true, memoryDir: true }),
      workspaceAccessKey({ readOnlyPaths: ["mnt/memory/ref"], sessionDir: true }),
    );
  });

  it("a daemon that does not echo memoryDir (protocol 6) is refused with sandbox_policy_unconfirmed", () => {
    const want = { readOnlyPaths: ["mnt/memory/ref"], sessionDir: true, memoryDir: true };
    const expected = sandboxPolicyKeys(null, want);
    // What a protocol-6 daemon echoes for that mount: the restriction and sessionDir, no memoryDir.
    const old = { readOnlyPaths: ["mnt/memory/ref"], sessionDir: true, sessionLink: true };
    assert.throws(
      () => assertSandboxPolicyConfirmed("the workspace container", expected, { networkKey: "", accessKey: workspaceAccessKey(normalizeWorkspaceAccess(old)) }),
      (e: { status?: number; code?: string }) => e.status === 503 && e.code === "sandbox_policy_unconfirmed",
    );
    assert.doesNotThrow(() =>
      assertSandboxPolicyConfirmed("the workspace container", expected, {
        networkKey: "",
        accessKey: workspaceAccessKey(normalizeWorkspaceAccess({ ...old, memoryDir: true })),
      }));
  });
});

describe("Managed Agents facade → read-only workspace (unit)", () => {
  it("reads the environment's metadata", () => {
    assert.deepEqual(environmentWorkspace({ "camelrun.workspace": "read_only" }), { readOnly: true });
    assert.deepEqual(environmentWorkspace({ "camelrun.read_only_paths": "ref, vendor/lib" }), { readOnlyPaths: ["ref", "vendor/lib"] });
    assert.deepEqual(environmentWorkspace({}), {});
    assert.throws(() => environmentWorkspace({ "camelrun.workspace": "ro" }), /read_only/);
    assert.throws(() => environmentWorkspace({ "camelrun.read_only_paths": "../x" }), /read_only_paths/);
  });
  it("enforces read-only only when the environment asks: tool flags are tool selection, never a sandbox mode", () => {
    assert.equal(sessionWorkspace({ metadata: {} }, false), undefined);
    assert.equal(sessionWorkspace({ metadata: { "camelrun.workspace": "read_write" } }, false), undefined);
    assert.deepEqual(sessionWorkspace({ metadata: { "camelrun.workspace": "read_only" } }, false), { readOnly: true });
    assert.deepEqual(sessionWorkspace({ metadata: { "camelrun.read_only_paths": "ref" } }, false), { readOnlyPaths: ["ref"] });
  });
  it("gives every session /mnt/session when the camelfs backend can link it", () => {
    assert.deepEqual(sessionWorkspace({ metadata: {} }, true), { sessionDir: true });
    assert.deepEqual(sessionWorkspace(null, true), { sessionDir: true });
    assert.deepEqual(sessionWorkspace({ metadata: { "camelrun.workspace": "read_only" } }, true), { readOnly: true, sessionDir: true });
    assert.deepEqual(sessionWorkspace({ metadata: { "camelrun.read_only_paths": "ref" } }, true), { readOnlyPaths: ["ref"], sessionDir: true });
  });
});

describe("workspace paths from the sandbox (unit)", () => {
  it("keeps a name the repo stores exactly and refuses one it would store under another path", () => {
    for (const ok of ["a.txt", "ref/a.txt", "workspace/x", "a b/c d.txt", "ref /a.txt", "dir/.hidden"]) {
      assert.equal(exactWorkspacePath(ok), ok);
    }
    for (const bad of [" ref/a.txt", "ref/a.txt ", "ref\\a.txt", "/ref/a.txt", "ref//a.txt", "ref/./a.txt", "ref/a.txt/", "/workspace/ref/a.txt", "..", "a/../b", ""]) {
      assert.throws(() => exactWorkspacePath(bad), /workspace_path_unrepresentable|cannot be stored/, JSON.stringify(bad));
    }
  });
});
