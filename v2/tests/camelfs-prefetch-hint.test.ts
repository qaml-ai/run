import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PREFETCH_HINT_MAX_CHARS,
  PREFETCH_HINT_MAX_PATHS,
  mergePrefetchHint,
  normalizeFirstTouch,
  parseStoredHint,
} from "../worker/src/camelfs/prefetch-hint.ts";

/** The lineage's last-boot prefetch hint: what it accepts from a daemon, and how a newer boot's list merges. */
describe("camelfs prefetch hint", () => {
  it("keeps workspace-relative paths, each once, in order", () => {
    assert.deepEqual(
      normalizeFirstTouch(["b/y.py", "a/x.py", "b/y.py", "/etc/passwd", "../up", "a/../b", "a//b", "./a", "", 7, null, "a\0b", "c"]),
      ["b/y.py", "a/x.py", "c"],
    );
    assert.deepEqual(normalizeFirstTouch(undefined), []);
    assert.deepEqual(normalizeFirstTouch({ 0: "a" }), []);
    assert.deepEqual(normalizeFirstTouch(["x".repeat(4097), "ok"]), ["ok"]);
  });

  it("is bounded in paths and characters", () => {
    const many = Array.from({ length: PREFETCH_HINT_MAX_PATHS + 50 }, (_, i) => `d/f${i}`);
    const kept = normalizeFirstTouch(many);
    assert.equal(kept.length, PREFETCH_HINT_MAX_PATHS);
    assert.equal(kept[0], "d/f0");
    const long = Array.from({ length: 200 }, (_, i) => `${"p".repeat(4000)}/${i}`);
    const chars = normalizeFirstTouch(long).reduce((n, p) => n + p.length, 0);
    assert.ok(chars <= PREFETCH_HINT_MAX_CHARS && chars > PREFETCH_HINT_MAX_CHARS - 4100, String(chars));
  });

  it("puts the newest boot first and keeps the earlier boots' other paths after it", () => {
    assert.deepEqual(mergePrefetchHint(["ls-target"], ["numpy/a.py", "pandas/b.py", "ls-target"]), ["ls-target", "numpy/a.py", "pandas/b.py"]);
    // A boot reports its whole list after every command: merging the grown list again changes nothing else.
    const stored = ["old/1", "old/2"];
    const once = mergePrefetchHint(["n/1"], stored);
    assert.deepEqual(mergePrefetchHint(["n/1", "n/2"], once), mergePrefetchHint(["n/1", "n/2"], stored));
  });

  it("reads a stored hint, and treats a damaged one as none", () => {
    assert.deepEqual(parseStoredHint(JSON.stringify(["a", "b"])), ["a", "b"]);
    assert.deepEqual(parseStoredHint("{not json"), []);
    assert.deepEqual(parseStoredHint(null), []);
  });
});
