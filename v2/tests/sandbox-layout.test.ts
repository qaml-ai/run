import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { layoutPathProblem, normalizeSandboxLayout } from "../worker/src/lib/sandbox-layout.ts";
import { normalizeSandboxEnvironment, sandboxEnvKey } from "../worker/src/lib/sandbox-env.ts";

/** `sandbox.layout` validation (kept equal to camelfsd layout.go validateLayout) and its place in the environment. */

const bad = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: Error & { status?: number }) => e.status === 400 && re.test(e.message));

describe("normalizeSandboxLayout", () => {
  it("accepts top-level and nested directories with each source, and a workdir inside one", () => {
    assert.deepEqual(
      normalizeSandboxLayout({ paths: { "/logs": "tmp", "/app": { source: "workspace" }, "/opt/venv": { source: "env" }, "/data": { source: "workspace", path: "/workspace/proj/data" } }, workdir: "/app/src" }),
      { paths: { "/app": { source: "workspace" }, "/data": { source: "workspace", path: "proj/data" }, "/logs": { source: "tmp" }, "/opt/venv": { source: "env" } }, workdir: "/app/src" },
    );
    // The default workspace path is dropped when named.
    assert.deepEqual(normalizeSandboxLayout({ paths: { "/app": { source: "workspace", path: "app" } } }), { paths: { "/app": { source: "workspace" } } });
    assert.equal(normalizeSandboxLayout(null), null);
  });
  it("refuses system and sandbox trees, paths above them, nesting and odd names", () => {
    for (const p of ["/", "/camelfs", "/camelfs/vm1", "/etc", "/usr/local/app", "/proc/x", "/workspace/app", "/mnt", "/mnt/session", "/opt", "/opt/camelrun/env/x", "/tmp/x", "/var/log/app", "/home/node", "/root"]) {
      assert.ok(layoutPathProblem(p), p);
    }
    for (const p of ["app", "/app/", "/app/../etc", "/a//b", "/a/b/c/d/e", "/my app", "/$x"]) assert.ok(layoutPathProblem(p), p);
    for (const p of ["/app", "/logs", "/opt/venv", "/srv/www", "/mnt/data", "/data"]) assert.equal(layoutPathProblem(p), null, p);
    bad(() => normalizeSandboxLayout({ paths: { "/app": "tmp", "/app/data": "workspace" } }), /nest/);
    bad(() => normalizeSandboxLayout({ paths: {} }), /1 to 16/);
    bad(() => normalizeSandboxLayout({ paths: { "/app": "docker" } }), /source/);
    bad(() => normalizeSandboxLayout({ paths: { "/app": { source: "env", path: "x" } } }), /only a workspace source/);
    bad(() => normalizeSandboxLayout({ paths: { "/app": { source: "workspace", path: "../x" } } }), /inside \/workspace/);
    bad(() => normalizeSandboxLayout({ paths: { "/app": { source: "workspace", path: "x/.git" } } }), /inside \/workspace/);
    bad(() => normalizeSandboxLayout({ paths: { "/app": "tmp" }, workdir: "/srv" }), /workdir/);
    bad(() => normalizeSandboxLayout({ paths: { "/app": "tmp" }, extra: 1 }), /not a layout field/);
    bad(() => normalizeSandboxLayout({ paths: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`/d${i}`, "tmp"])) }), /1 to 16/);
  });
  it("is part of the environment and of its key", async () => {
    const env = normalizeSandboxEnvironment({ layout: { paths: { "/app": "workspace" } } });
    assert.deepEqual(env, { layout: { paths: { "/app": { source: "workspace" } } } });
    const other = normalizeSandboxEnvironment({ layout: { paths: { "/app": "tmp" } } });
    assert.notEqual(await sandboxEnvKey(env!, null), await sandboxEnvKey(other!, null));
    // An environment without a layout keeps its key (no rebuild of existing environments).
    const plain = normalizeSandboxEnvironment({ packages: { pip: ["requests"] } })!;
    assert.equal(await sandboxEnvKey(plain, null), await sandboxEnvKey({ packages: { pip: ["requests"] } }, null));
    bad(() => normalizeSandboxEnvironment({ layout: { paths: { "/etc": "tmp" } } }), /sandbox\.layout\.paths.*\/etc/);
  });
});
