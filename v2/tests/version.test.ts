import assert from "node:assert/strict";
import { test } from "node:test";
import { versionInfo } from "../worker/src/version.ts";

const SHA = "10dd76904aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("versionInfo reports the version id, upload time and the commit tag", () => {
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
