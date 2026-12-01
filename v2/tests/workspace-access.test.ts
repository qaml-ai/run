import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accessFromKey,
  assertWorkspaceWritable,
  deniedWritePath,
  deniesRemove,
  deniesWrite,
  normalizeWorkspaceAccess,
  workspaceAccessKey,
} from "../worker/src/lib/workspace-access.ts";
import { environmentWorkspace, sessionWorkspace } from "../worker/src/compat/anthropic/workspace.ts";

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
    assert.equal(sessionWorkspace({ metadata: {} }), undefined);
    assert.equal(sessionWorkspace({ metadata: { "camelrun.workspace": "read_write" } }), undefined);
    assert.deepEqual(sessionWorkspace({ metadata: { "camelrun.workspace": "read_only" } }), { readOnly: true });
    assert.deepEqual(sessionWorkspace({ metadata: { "camelrun.read_only_paths": "ref" } }), { readOnlyPaths: ["ref"] });
  });
});
