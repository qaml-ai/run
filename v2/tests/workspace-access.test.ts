import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accessFromKey,
  assertRootUsersSupported,
  assertWorkspaceWritable,
  deniedWritePath,
  deniesRemove,
  deniesWrite,
  hasWorkspacePolicy,
  isRestricted,
  normalizeWorkspaceAccess,
  workspaceAccessKey,
} from "../worker/src/lib/workspace-access.ts";
import { CamelFsClient } from "../worker/src/camelfs.ts";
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
    // Traversal spellings are canonicalized before matching; escaping the workspace root fails closed.
    assert.equal(deniesWrite(a, "scratch/../ref/a"), true);
    assert.equal(deniesWrite(a, "a/b/../../ref"), true);
    assert.equal(deniesWrite(a, "../ref/a"), true);
    assert.equal(deniesWrite(a, "ref/../scratch"), false);
    assert.equal(deniesRemove(a, "scratch/../vendor"), true);
    assert.equal(deniesRemove(a, "../vendor"), true);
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
    // Paths with newlines or `|` round-trip without colliding with other path lists or sandbox key separators.
    for (const readOnlyPaths of [["a\nb"], ["a|b"], ["a\nb", "c"], ["a", "b/c"]]) {
      const policy = { readOnlyPaths };
      const key = workspaceAccessKey(policy);
      assert.doesNotMatch(key, /[\n|]/, key);
      assert.deepEqual(accessFromKey(key), policy);
      assert.equal(deniesWrite(accessFromKey(key), readOnlyPaths[0]!), true);
    }
    assert.notEqual(workspaceAccessKey({ readOnlyPaths: ["a\nb"] }), workspaceAccessKey({ readOnlyPaths: ["a", "b"] }));
    assert.deepEqual(accessFromKey("rp;%5B%22a%22%5D"), { readOnlyPaths: ["a"] });
    assert.deepEqual(accessFromKey("rp;not-json"), { readOnly: true });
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

  it("accepts deprecated workspace.rootUsers for compatibility and ignores it (always-on on Cloudflare)", () => {
    assert.deepEqual(normalizeWorkspaceAccess({ rootUsers: true }), {});
    assert.deepEqual(normalizeWorkspaceAccess({ rootUsers: false }), {});
    assert.deepEqual(normalizeWorkspaceAccess({ readOnly: true, rootUsers: true }), { readOnly: true });
    assert.deepEqual(normalizeWorkspaceAccess({ readOnlyPaths: ["/workspace/ref"], sessionDir: true, memoryDir: true, rootUsers: true }), {
      readOnlyPaths: ["ref"],
      sessionDir: true,
      memoryDir: true,
    });
    assert.throws(() => normalizeWorkspaceAccess({ rootUsers: "yes" }), (e: { status?: number }) => e.status === 400);
    assert.equal(isRestricted({ rootUsers: true }), false);
    assert.equal(hasWorkspacePolicy({ rootUsers: true }), false);
    // Everything is root-mode on Cloudflare, so no `ru;` prefix is emitted.
    assert.equal(workspaceAccessKey({ rootUsers: true }), "");
    assert.equal(workspaceAccessKey({ readOnly: true, rootUsers: true }), "ro");
    assert.equal(workspaceAccessKey({ sessionDir: true, memoryDir: true, rootUsers: true }), "sd;md;");
  });

  it("reads legacy ru; keys and non-prefixed keys identically, and still fails closed on unknown prefixes", () => {
    assert.deepEqual(accessFromKey("ru;"), {});
    assert.deepEqual(accessFromKey("ru;ro"), { readOnly: true });
    assert.deepEqual(accessFromKey("ru;sd;md;rop:a"), { readOnlyPaths: ["a"], sessionDir: true, memoryDir: true });
    assert.deepEqual(accessFromKey(""), {});
    assert.deepEqual(accessFromKey("ro"), { readOnly: true });
    assert.deepEqual(accessFromKey("sd;ro"), { readOnly: true, sessionDir: true });
    // Unknown flag prefixes fail closed to read-only (including after a legacy ru; prefix).
    assert.deepEqual(accessFromKey("zz;"), { readOnly: true });
    assert.deepEqual(accessFromKey("ru;zz;"), { readOnly: true });
    assert.deepEqual(accessFromKey("sd;zz;rop:a"), { readOnly: true });
  });

  it("returns 501 workspace_root_users_unsupported only when rootUsers:true is explicitly requested on a non-Cloudflare backend", async () => {
    const unsupported = (e: { status?: number; code?: string }) => e.status === 501 && e.code === "workspace_root_users_unsupported";
    assert.throws(() => assertRootUsersSupported({ rootUsers: true }, false), unsupported);
    // Default agents (no rootUsers or rootUsers:false) keep working on non-Cloudflare backends.
    assert.doesNotThrow(() => assertRootUsersSupported(undefined, false));
    assert.doesNotThrow(() => assertRootUsersSupported(null, false));
    assert.doesNotThrow(() => assertRootUsersSupported({}, false));
    assert.doesNotThrow(() => assertRootUsersSupported({ rootUsers: false }, false));
    assert.doesNotThrow(() => assertRootUsersSupported({ readOnly: true }, false));
    // Cloudflare backends accept and ignore rootUsers:true without any gate.
    assert.doesNotThrow(() => assertRootUsersSupported({ rootUsers: true }, true));
    // CamelFsClient also keeps 501 workspace_root_users_unsupported on non-Cloudflare backends.
    const httpClient = new CamelFsClient({ CAMELFS_BACKEND: "http", CAMELFS_URL: "http://127.0.0.1:1", CAMELFS_SIGNING_KEY: "k", CAMELFS_DEV_TOKEN: "" }, "tnt_a");
    await assert.rejects(
      httpClient.ensureVm({ lineage: "lin_a", ref: "refs/heads/main", holder: "agt_a", access: { rootUsers: true } }),
      unsupported,
    );
    await assert.rejects(
      httpClient.setHolderAccess("lin_a", "agt_a", { rootUsers: true }),
      unsupported,
    );
    await assert.doesNotReject(httpClient.setHolderAccess("lin_a", "agt_a", undefined));
    await assert.doesNotReject(httpClient.setHolderAccess("lin_a", "agt_a", {}));
  });

  it("a Cloudflare container daemon that does not echo access.rootUsers:true fails closed with 503 sandbox_policy_unconfirmed", () => {
    const unconfirmed = (e: { status?: number; code?: string }) => e.status === 503 && e.code === "sandbox_policy_unconfirmed";
    // Writable mount: an older image echoing {} or omitting access fails closed when rootUsers is required.
    const expectedWritable = { ...sandboxPolicyKeys(null, {}), rootUsers: true };
    assert.throws(
      () => assertSandboxPolicyConfirmed("the workspace container", expectedWritable, { networkKey: "", accessKey: "" }),
      unconfirmed,
    );
    assert.throws(
      () => assertSandboxPolicyConfirmed("the workspace container", expectedWritable, { networkKey: "", accessKey: "", rootUsers: false }),
      unconfirmed,
    );
    assert.doesNotThrow(() =>
      assertSandboxPolicyConfirmed("the workspace container", expectedWritable, { networkKey: "", accessKey: "", rootUsers: true }));

    // Read-only mount: an older image echoing only readOnly without rootUsers:true fails closed too.
    const expectedRo = { ...sandboxPolicyKeys(null, { readOnly: true }), rootUsers: true };
    assert.throws(
      () => assertSandboxPolicyConfirmed("the workspace container", expectedRo, { networkKey: "", accessKey: "ro" }),
      unconfirmed,
    );
    assert.doesNotThrow(() =>
      assertSandboxPolicyConfirmed("the workspace container", expectedRo, { networkKey: "", accessKey: "ro", rootUsers: true }));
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
