/**
 * Ported from OpenAI Codex, copyright 2025 OpenAI, Apache-2.0.
 * https://github.com/openai/codex/tree/709e721fb1c718dc7c5d126693015fa08b3497b7/codex-rs/apply-patch
 * scenarios.json packs every tests/fixtures/scenarios/{name}/{input,patch.txt,expected} as UTF-8
 * strings without newline conversion. Directories are implicit in camelFS. The tests compare file
 * contents and print_summary output. Codex's unified diff and host filesystem deltas aren't tool output.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { planPatch, seekSequence } from "../worker/src/pi/apply-patch.ts";

type Files = Record<string, string>;
const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
const summary = (paths: string) => `Success. Updated the following files:\n${paths}\n`;
const identity = (path: string) => path;

async function apply(files: Files, patch: string, resolve = identity) {
  const plan = await planPatch(patch, resolve, async path => files[path]);
  for (const [path, contents] of plan.changes) {
    if (contents === null) delete files[path];
    else files[path] = contents;
  }
  return plan.summary;
}

// tests/suite/scenarios.rs and tests/suite/tool.rs. Diagnostics are from the tool's
// verify_apply_patch_args (invocation.rs) before the standalone CLI formats stderr.
const scenarios: { name: string; input: Files; patch: string; expected: Files }[] =
  JSON.parse(readFileSync(new URL("./fixtures/apply-patch-codex/scenarios.json", import.meta.url), "utf8"));
const missing = "No such file or directory (os error 2)";
const errors: Record<string, string> = {
  "005": "No files were modified.",
  "006": "Failed to find expected lines in modify.txt:\nmissing",
  "007": `Failed to read missing.txt: ${missing}`,
  "008": "invalid hunk at line 2, Update file hunk for path 'foo.txt' is empty",
  "009": `Failed to read file to update missing.txt: ${missing}`,
  "011": "Cannot add file: duplicate.txt already exists. Use *** Update File instead.",
  "012": `Failed to read dir: ${missing}`, // The file map has dir/foo.txt but no file at dir.
  "013": "invalid hunk at line 2, '*** Frobnicate File: foo' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'",
  "015": `Failed to read file to update missing.txt: ${missing}`,
};
const summaries: Record<string, string> = {
  "001": "A bar.md",
  "002": "A nested/new.txt\nM modify.txt\nD delete.txt",
  "003": "M multi.txt",
  "004": "M renamed/dir/name.txt",
  "010": "M renamed/dir/name.txt",
  "014": "M no_newline.txt",
  "016": "M input.txt",
  "017": "M foo.txt",
  "018": "M file.txt",
  "019": "M foo.txt",
  "020_delete_file_success": "D obsolete.txt",
  "020_whitespace_padded_patch_marker_lines": "M file.txt",
  "021": "M lines.txt",
  "022": "M tail.txt",
  "023": "M lines.txt",
  "024": "M lines.txt",
};

assert.equal(scenarios.length, 25); // Two upstream scenarios have the number 020.
for (const { name, input, patch, expected } of scenarios) {
  test(`Codex scenario ${name}`, async () => {
    const id = name.slice(0, 3);
    const files = { ...input };
    if (errors[id]) {
      await assert.rejects(apply(files, patch), { message: errors[id] });
    } else {
      assert.equal(await apply(files, patch), summary(summaries[name] ?? summaries[id]));
    }
    if (id === "011") {
      // Codex overwrites on Add. camelRun requires an explicit deletion first.
      assert.deepEqual(expected, { "duplicate.txt": "new content\n" });
      assert.deepEqual(files, input);
      const replace = patch.replace("*** Add File:", "*** Delete File: duplicate.txt\n*** Add File:");
      assert.equal(await apply(files, replace), summary("A duplicate.txt\nD duplicate.txt"));
      assert.deepEqual(files, expected);
    } else if (id === "015") {
      // 015 captures a partial write by the CLI. A failed camelFS patch has no commit.
      assert.deepEqual(expected, { "created.txt": "hello\n" });
      assert.deepEqual(files, input);
    } else {
      assert.deepEqual(files, expected);
    }
  });
}

// src/seek_sequence.rs
test("Codex seek_sequence matches exact, rstrip and trim and rejects patterns longer than the input", () => {
  assert.equal(seekSequence(["foo", "bar", "baz"], ["bar", "baz"], 0, false), 1);
  assert.equal(seekSequence(["foo   ", "bar\t\t"], ["foo", "bar"], 0, false), 0);
  assert.equal(seekSequence(["    foo   ", "   bar\t"], ["foo", "bar"], 0, false), 0);
  assert.equal(seekSequence(["just one line"], ["too", "many", "lines"], 0, false), undefined);
  assert.equal(seekSequence(["foo"], [], 1, true), 1);
  assert.equal(seekSequence(["x", "x", "x"], ["x"], 1, false), 1);
  assert.equal(seekSequence(["x", "x", "x"], ["x"], 1, true), 2);
  assert.equal(seekSequence(["x", "y"], ["x"], 0, true), undefined);
  assert.equal(seekSequence(["one"], ["one"], 1, true), undefined);
});

// src/file_update_tests.rs, src/lib.rs and tests/suite/tool.rs. Each row asserts the
// final content and the single summary line even when several chunks were applied.
const updates: [string, string, string, string][] = [
  ["update.txt", "foo\nbar\n", " foo\n-bar\n+baz", "foo\nbaz\n"],
  ["multi.txt", "foo\nbar\nbaz\nqux\n", " foo\n-bar\n+BAR\n@@\n baz\n-qux\n+QUX", "foo\nBAR\nbaz\nQUX\n"],
  ["first.txt", "foo\nbar\nbaz\n", "-foo\n+FOO\n bar\n", "FOO\nbar\nbaz\n"],
  ["last.txt", "foo\nbar\nbaz\n", " foo\n bar\n-baz\n+BAZ\n", "foo\nbar\nBAZ\n"],
  ["insert.txt", "foo\nbar\nbaz\n", "+quux\n*** End of File\n", "foo\nbar\nbaz\nquux\n"],
  ["interleaved.txt", "a\nb\nc\nd\ne\nf\n", " a\n-b\n+B\n@@\n d\n-e\n+E\n@@\n f\n+g\n*** End of File", "a\nB\nc\nd\nE\nf\ng\n"],
  ["interleaved-context.txt", "a\nb\nc\nd\ne\nf\n", " a\n-b\n+B\n@@\n c\n d\n-e\n+E\n@@\n f\n+g\n*** End of File", "a\nB\nc\nd\nE\nf\ng\n"],
  ["panic.txt", "line1\nline2\nline3\n", "+after-context\n+second-line\n@@\n line1\n-line2\n-line3\n+line2-replacement", "line1\nline2-replacement\nafter-context\nsecond-line\n"],
  ["unicode.py", "import asyncio  # local import – avoids top‑level dep\n", "-import asyncio  # local import - avoids top-level dep\n+import asyncio  # HELLO", "import asyncio  # HELLO\n"],
  ["crlf.txt", "one\r\ntwo\r\nthree\r\n", "-one\n+uno\n@@\n two\n+\n+between\n three", "uno\r\ntwo\r\n\r\nbetween\r\nthree\r\n"],
  ["trailing_blank.txt", "a\r\n\r\n", "+new", "a\r\n\r\nnew\r\n"],
  ["cr.txt", "one\rtwo\rthree\r", "-one\n+uno\n@@\n two\n+\n+between\n three", "uno\rtwo\r\rbetween\rthree\r"],
  ["repeated.txt", "a\nb\n", "-a\n-b\n+b\n+b\n+a", "b\nb\na\n"],
  ["repeated_context.txt", "same\r\nsame\n", "-same\n same", "same\n"],
  ["mixed.txt", "one\r\ntwo\rthree\nfour\r\n", " one\n two\n-three\n+THREE\n four", "one\r\ntwo\rTHREE\r\nfour\r\n"],
  ["no_trailing_newline.txt", "one\r\ntwo", "-one\n+ONE", "ONE\r\ntwo\r\n"],
  ["no_newline.txt", "no newline at end", "-no newline at end\n+first line\n+second line", "first line\nsecond line\n"],
];
for (const [path, before, body, after] of updates) {
  test(`Codex update ${path}`, async () => {
    const files = { [path]: before };
    const patch = wrap(`*** Update File: ${path}\n@@\n${body}`);
    assert.equal(await apply(files, patch), summary(`M ${path}`));
    assert.deepEqual(files, { [path]: after });
  });
}

test("Codex rejects overlapping end-of-file chunks", async () => {
  const files = { "overlapping.txt": "one\n" };
  const patch = wrap("*** Update File: overlapping.txt\n@@\n-one\n+first\n@@\n-one\n+second\n*** End of File");
  await assert.rejects(apply(files, patch), { message: "Failed to find expected lines in overlapping.txt:\none" });
  assert.equal(files["overlapping.txt"], "one\n");
});

test("Codex keeps relative and absolute paths in the grouped summary", async () => {
  const files = {
    "relative-delete.txt": "delete relative\n", "absolute-delete.txt": "delete absolute\n",
    "relative-update.txt": "relative old\n", "absolute-update.txt": "absolute old\n",
  };
  const patch = wrap(`*** Add File: relative-add.txt
+relative add
*** Add File: /workspace/absolute-add.txt
+absolute add
*** Delete File: relative-delete.txt
*** Delete File: /workspace/absolute-delete.txt
*** Update File: relative-update.txt
@@
-relative old
+relative new
*** Update File: /workspace/absolute-update.txt
@@
-absolute old
+absolute new`);
  assert.equal(await apply(files, patch, path => path.replace(/^\/workspace\//, "")),
    summary("A relative-add.txt\nA /workspace/absolute-add.txt\nM relative-update.txt\nM /workspace/absolute-update.txt\nD relative-delete.txt\nD /workspace/absolute-delete.txt"));
  assert.deepEqual(files, {
    "relative-add.txt": "relative add\n", "absolute-add.txt": "absolute add\n",
    "relative-update.txt": "relative new\n", "absolute-update.txt": "absolute new\n",
  });
});

test("Codex add, delete, move and CLI add then update", async () => {
  const files: Files = { "del.txt": "x", "src.txt": "line\n" };
  assert.equal(await apply(files, wrap("*** Add File: add.txt\n+ab\n+cd")), summary("A add.txt"));
  assert.equal(await apply(files, wrap("*** Delete File: del.txt")), summary("D del.txt"));
  assert.equal(await apply(files, wrap("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-line\n+line2")), summary("M dst.txt"));
  assert.deepEqual({ ...files }, { "add.txt": "ab\ncd\n", "dst.txt": "line2\n" });
  for (const name of ["cli_test.txt", "cli_test_stdin.txt"]) {
    assert.equal(await apply(files, wrap(`*** Add File: ${name}\n+hello`)), summary(`A ${name}`));
    assert.equal(files[name], "hello\n");
    assert.equal(await apply(files, wrap(`*** Update File: ${name}\n@@\n-hello\n+world`)), summary(`M ${name}`));
    assert.equal(files[name], "world\n");
  }
});

// Unlike src/invocation.rs, camelRun stages repeated operations at the resolved path.
test("relative and absolute names see the same staged file", async () => {
  const files = { "/workspace/source.txt": "session directory content\n" };
  const resolve = (path: string) => path.startsWith("/") ? path : `/workspace/${path}`;
  const body = "*** Update File: source.txt\n@@\n-session directory content\n+updated session directory content";
  assert.equal(await apply(files, wrap(body), resolve), summary("M source.txt"));
  assert.equal(files["/workspace/source.txt"], "updated session directory content\n");
  assert.equal(await apply(files, wrap("*** Delete File: source.txt\n*** Add File: source.txt\n+new"), resolve),
    summary("A source.txt\nD source.txt"));
  assert.deepEqual(files, { "/workspace/source.txt": "new\n" });
  const edit = "*** Update File: source.txt\n@@\n-new\n+updated";
  await assert.rejects(apply(files, wrap(`${edit}\n*** Add File: /workspace/source.txt\n+bad`), resolve), {
    message: "Cannot add file: /workspace/source.txt already exists. Use *** Update File instead.",
  });
  assert.deepEqual(files, { "/workspace/source.txt": "new\n" });
  assert.equal(await apply(files, wrap(`${edit}\n*** Delete File: /workspace/source.txt`), resolve),
    summary("M source.txt\nD /workspace/source.txt"));
  assert.deepEqual(files, {});
});

test("Codex resolves both sides of a move in the effective directory", async () => {
  const files = { "nested/alt/old.txt": "before\n" };
  await apply(files, wrap("*** Update File: old.txt\n*** Move to: renamed.txt\n@@\n-before\n+after"), path => `nested/alt/${path}`);
  assert.deepEqual(files, { "nested/alt/renamed.txt": "after\n" });
});

// tests/suite/no_follow.rs uses host symlinks. In camelFS the workspace resolver
// decides which paths are writable and must be consulted for every operation.
test("Codex checks the leaf and ancestor of every patch path, including move destinations", async () => {
  const resolve = (path: string) => {
    if (path === "link.txt" || path.startsWith("linked/")) throw new Error("outside workspace");
    return path;
  };
  for (const path of ["link.txt", "linked/victim.txt", "linked/new/nested.txt"]) {
    for (const body of [
      `*** Add File: ${path}\n+changed`,
      `*** Update File: ${path}\n@@\n-original\n+changed`,
      `*** Delete File: ${path}`,
      `*** Update File: ${path}\n*** Move to: moved.txt\n@@\n-original\n+changed`,
      `*** Update File: source.txt\n*** Move to: ${path}\n@@\n-original\n+changed`,
    ]) {
      const files = { "source.txt": "original\n" };
      await assert.rejects(apply(files, wrap(body), resolve), /outside workspace/);
      assert.deepEqual(files, { "source.txt": "original\n" });
    }
  }
});

test("adds and moves check metadata without requiring a readable destination", async () => {
  await assert.rejects(planPatch(wrap("*** Add File: binary.dat\n+text"), identity,
    async () => assert.fail("read binary destination"), identity, async () => "file"),
    { message: "Cannot add file: binary.dat already exists. Use *** Update File instead." });
  for (const body of [
    "*** Add File: binary.dat\n+text",
    "*** Update File: source.txt\n*** Move to: binary.dat\n@@\n-before\n+after",
  ]) {
    const adding = body.startsWith("*** Add");
    const { changes } = await planPatch(wrap(body), identity, async path => {
      if (path === "binary.dat") throw new Error("unreadable destination");
      return "before\n";
    }, identity, async path => {
      assert.equal(path, "binary.dat");
      return adding ? undefined : "file";
    });
    assert.equal(changes.get("binary.dat"), adding ? "text\n" : "after\n");
  }
});
