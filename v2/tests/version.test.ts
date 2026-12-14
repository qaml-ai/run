import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { versionInfo } from "../worker/src/version.ts";

const SHA = "10dd76904aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("the split build keeps its commit across a secret change and a conflicting tag", async (t) => {
  const { buildSplit } = await import("../scripts/split-build.mjs");
  const outdir = mkdtempSync(join(tmpdir(), "version-"));
  const previous = process.env.CAMELRUN_COMMIT;
  t.after(() => {
    rmSync(outdir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.CAMELRUN_COMMIT;
    else process.env.CAMELRUN_COMMIT = previous;
  });
  const version = fileURLToPath(new URL("../worker/src/version.ts", import.meta.url));
  process.env.CAMELRUN_COMMIT = SHA;
  await buildSplit({ entryPoints: { version }, outdir });
  const bundled = await import(pathToFileURL(join(outdir, "version.js")).href);
  const tag = "b".repeat(40);
  assert.deepEqual(bundled.versionInfo({ id: "v-1", tag }), { ...versionInfo({ id: "v-1", tag }), commit: SHA });
  assert.deepEqual(bundled.versionInfo({ id: "v-2" }), { ...versionInfo({ id: "v-2" }), commit: SHA });
  assert.equal(bundled.versionInfo(undefined).commit, SHA);

  process.env.CAMELRUN_COMMIT = SHA.slice(0, 10);
  await assert.rejects(buildSplit({ entryPoints: { version }, outdir }), /CAMELRUN_COMMIT/);
});

test("without a stamp versionInfo reports the version id, upload time and the commit tag", () => {
  assert.deepEqual(versionInfo({ id: "v-1", tag: SHA, timestamp: "2026-12-05T00:00:00.000Z" }), {
    service: "camelrun-worker-v2",
    version_id: "v-1",
    commit: SHA,
    tag: SHA,
    uploaded_at: "2026-12-05T00:00:00.000Z",
  });
});

test("versionInfo does not call a tag that is not a full commit a commit", () => {
  assert.equal(versionInfo({ id: "v-1", tag: "manual-hotfix", timestamp: "t" }).commit, null);
  assert.equal(versionInfo({ id: "v-1", tag: SHA.slice(0, 10), timestamp: "t" }).commit, null);
  assert.equal(versionInfo({ id: "v-1", tag: "", timestamp: "t" }).tag, null);
});

test("versionInfo without the binding reports nulls rather than inventing a build", () => {
  assert.deepEqual(versionInfo(undefined), { service: "camelrun-worker-v2", version_id: null, commit: null, tag: null, uploaded_at: null });
});
