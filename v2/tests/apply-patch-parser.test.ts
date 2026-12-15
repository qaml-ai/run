// Port of OpenAI Codex (Copyright 2025 OpenAI, Apache-2.0), codex-rs/apply-patch/src/
// parser.rs and streaming_parser.rs tests at 709e721fb1c718dc7c5d126693015fa08b3497b7.
import assert from "node:assert/strict";
import test from "node:test";
import { parsePatch, parsePatchArgs, StreamingPatchParser, type Chunk } from "../worker/src/pi/apply-patch-parser.ts";

const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
const add = (path: string, content: string) => ({ kind: "add", path, content });
const del = (path: string) => ({ kind: "delete", path });
const update = (path: string, chunks: Chunk[], moveTo?: string) =>
  ({ kind: "update", path, chunks, ...(moveTo && { moveTo }) });
const chunk = (oldLines: string[], newLines: string[], extra: Partial<Chunk> = {}): Chunk =>
  ({ oldLines, newLines, contextLineIndices: [], eof: false, ...extra });
const replaced = chunk(["old"], ["new"]);
const firstError = "invalid patch: The first line of the patch must be '*** Begin Patch'";
const lastError = "invalid patch: The last line of the patch must be '*** End Patch'";
const bare = wrap("*** Update File: file2.py\n import foo\n+bar");
const bareExpected = [update("file2.py", [chunk(["import foo"], ["import foo", "bar"], { contextLineIndices: [[0, 0]] })])];

test("parse_patch validates the boundaries first, then parses ordered hunks", () => {
  assert.throws(() => parsePatch("bad"), { message: firstError });
  assert.throws(() => parsePatch("*** Begin Patch\nbad"), { message: lastError });
  assert.throws(() => parsePatch(""), { message: lastError });
  assert.deepEqual(parsePatch("*** Begin Patch \n*** Add File: foo\n+hi\n *** End Patch"), [add("foo", "hi\n")]);
  assert.throws(() => parsePatch(wrap("*** Update File: test.py")), {
    message: "invalid hunk at line 2, Update file hunk for path 'test.py' is empty",
  });
  assert.deepEqual(parsePatch("*** Begin Patch\n*** End Patch"), []);
  assert.deepEqual(parsePatch(wrap(`*** Add File: path/add.py
+abc
+def
*** Delete File: path/delete.py
*** Update File: path/update.py
*** Move to: path/update2.py
@@ def f():
-    pass
+    return 123`)), [
    add("path/add.py", "abc\ndef\n"),
    del("path/delete.py"),
    update("path/update.py", [chunk(["    pass"], ["    return 123"], { changeContext: "def f():" })], "path/update2.py"),
  ]);
  assert.deepEqual(parsePatch(wrap("*** Update File: file.py\n@@\n+line\n*** Add File: other.py\n+content")), [
    update("file.py", [chunk([], ["line"])]), add("other.py", "content\n"),
  ]);
  assert.deepEqual(parsePatch(bare), bareExpected);
});

test("parse_patch preserves relative and absolute paths for the workspace resolver", () => {
  const patch = wrap("*** Add File: relative-add.py\n+content\n*** Delete File: /absolute-delete.py\n*** Update File: /absolute-update.py\n@@\n-old\n+new");
  assert.deepEqual(parsePatch(patch), [
    add("relative-add.py", "content\n"), del("/absolute-delete.py"), update("/absolute-update.py", [replaced]),
  ]);
});

test("lenient parse_patch recognizes only the supported heredoc wrappers", () => {
  for (const marker of ["<<EOF", "<<'EOF'", '<<"EOF"']) {
    const patch = `${marker}\n${bare}\nEOF\n`;
    assert.throws(() => new StreamingPatchParser().pushDelta(patch), { message: firstError });
    assert.deepEqual(parsePatch(patch), bareExpected);
  }
  assert.deepEqual(parsePatch(`<<EOF\n${bare}\n  EOF`), bareExpected);
  assert.throws(() => parsePatch(`<<"EOF'\n${bare}\nEOF\n`), { message: firstError });
  assert.throws(() => parsePatch("<<EOF\n*** Begin Patch\n*** Update File: file2.py\nEOF\n"), { message: lastError });
});

test("parse_patch and StreamingPatchParser validate the environment ID preamble", () => {
  const patch = wrap("*** Environment ID: remote\n*** Add File: hello.txt\n+hello");
  const expected = { hunks: [add("hello.txt", "hello\n")], environmentId: "remote" };
  assert.deepEqual(parsePatchArgs(patch), expected);
  const parser = new StreamingPatchParser();
  parser.pushDelta(patch + "\n");
  assert.equal(parser.environmentId, "remote");
  assert.deepEqual(parser.hunks, expected.hunks);
  for (const [body, error] of [
    ["*** Environment ID:   ", "be empty"],
    ["*** Environment ID: first\n*** Environment ID: second", "be specified more than once"],
  ]) {
    const message = `invalid patch: apply_patch environment_id cannot ${error}`;
    assert.throws(() => parsePatch(wrap(body)), { message });
    assert.throws(() => new StreamingPatchParser().pushDelta(`*** Begin Patch\n${body}\n`), { message });
  }
});

test("StreamingPatchParser consumes only complete lines before finish", () => {
  const parser = new StreamingPatchParser();
  parser.pushDelta("*** Begin Patch\n*** Add File: src/hello.txt\n+hello\n+wor");
  assert.deepEqual(parser.hunks, [add("src/hello.txt", "hello\n")]);
  parser.pushDelta("ld\n");
  assert.deepEqual(parser.hunks, [add("src/hello.txt", "hello\nworld\n")]);
  const move = new StreamingPatchParser();
  move.pushDelta("*** Begin Patch\n*** Update File: src/old.rs\n*** Move to: src/new.rs\n@@\n-old\n+new\n");
  assert.deepEqual(move.hunks, [update("src/old.rs", [replaced], "src/new.rs")]);
  const deletion = new StreamingPatchParser();
  deletion.pushDelta("*** Begin Patch\n*** Delete File: gone.txt");
  assert.deepEqual(deletion.hunks, []);
  deletion.pushDelta("\n");
  assert.deepEqual(deletion.hunks, [del("gone.txt")]);
  const mixed = new StreamingPatchParser();
  mixed.pushDelta("*** Begin Patch\n*** Add File: src/one.txt\n+one\n*** Delete File: src/two.txt\n");
  assert.deepEqual(mixed.hunks, [add("src/one.txt", "one\n"), del("src/two.txt")]);
});

test("StreamingPatchParser parses a seven-hunk patch split by character", () => {
  const patch = `*** Begin Patch
*** Add File: docs/release-notes.md
+# Release notes
+
+## CLI
+- Surface apply_patch progress while arguments stream.
+- Keep final patch application gated on the completed tool call.
+- Include file summaries in the progress event payload.
*** Update File: src/config.rs
@@ impl Config
-    pub apply_patch_progress: bool,
+    pub stream_apply_patch_progress: bool,
     pub include_diagnostics: bool,
@@ fn default_progress_interval()
-    Duration::from_millis(500)
+    Duration::from_millis(250)
*** Delete File: src/legacy_patch_progress.rs
*** Update File: crates/cli/src/main.rs
*** Move to: crates/cli/src/bin/codex.rs
@@ fn run()
-    let args = Args::parse();
-    dispatch(args)
+    let cli = Cli::parse();
+    dispatch(cli)
*** Add File: tests/fixtures/apply_patch_progress.json
+{
+  "type": "apply_patch_progress",
+  "hunks": [
+    { "operation": "add", "path": "docs/release-notes.md" },
+    { "operation": "update", "path": "src/config.rs" }
+  ]
+}
*** Update File: README.md
@@ Development workflow
 Build the Rust workspace before opening a pull request.
+When touching streamed tool calls, include parser coverage for partial input.
+Prefer tests that exercise the exact event payload shape.
*** Delete File: docs/old-apply-patch-progress.md
*** End Patch`;
  const parser = new StreamingPatchParser();
  const counts: number[] = [];
  for (const ch of patch) {
    parser.pushDelta(ch);
    if (parser.hunks.length !== (counts.at(-1) ?? 0)) counts.push(parser.hunks.length);
  }
  assert.deepEqual(counts, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(parser.hunks.map(h => h.moveTo ? "move-update" : h.kind), [
    "add", "update", "delete", "move-update", "add", "update", "delete",
  ]);
  assert.deepEqual(parser.finish(), parsePatch(patch));
});

test("indented markers and bare empty lines in an update are context", () => {
  assert.deepEqual(parsePatch(wrap("*** Update File: a.txt\n@@\n-old a\n+new a\n *** Update File: b.txt\n@@\n-old b\n+new b")), [
    update("a.txt", [
      chunk(["old a", "*** Update File: b.txt"], ["new a", "*** Update File: b.txt"], { contextLineIndices: [[1, 1]] }),
      chunk(["old b"], ["new b"]),
    ]),
  ]);
  const lines = ["context before", "", "context after"];
  assert.deepEqual(parsePatch(wrap("*** Update File: file.txt\n@@\n context before\n\n context after")), [
    update("file.txt", [chunk(lines, lines, { contextLineIndices: [[0, 0], [1, 1], [2, 2]] })]),
  ]);
});

test("EOF survives whitespace and allows a new @@ chunk", () => {
  const body = "*** Update File: file.txt\n@@\n+quux\n*** End of File\n";
  const eof = chunk([], ["quux"], { eof: true });
  assert.deepEqual(parsePatch(wrap(body)), [update("file.txt", [eof])]);
  assert.deepEqual(parsePatch(wrap(body + "\n@@\n-old\n+new")), [update("file.txt", [eof, replaced])]);
  assert.throws(() => parsePatch(wrap(body + "+extra")), {
    message: "invalid hunk at line 6, Expected update hunk to start with a @@ context marker, got: '+extra'",
  });
});

test("CRLF is normalized once per stage in parse_patch and StreamingPatchParser", () => {
  for (const suffix of ["", "\r"]) {
    const parser = new StreamingPatchParser();
    const patch = `*** Begin Patch\r\n*** Update File: file.txt\r\n@@\r\n-old${suffix}\r\n+new\r\n*** End Patch\r\n`;
    parser.pushDelta(patch);
    assert.deepEqual(parser.hunks, [update("file.txt", [chunk(["old" + suffix], ["new"])])]);
    assert.deepEqual(parsePatch(patch), [update("file.txt", [replaced])]);
  }
});

test("finish consumes the final line, allowing an indented End Patch without newline", () => {
  const parser = new StreamingPatchParser();
  parser.pushDelta(wrap("*** Add File: file.txt\n+hello"));
  assert.deepEqual(parser.hunks, [add("file.txt", "hello\n")]);
  assert.deepEqual(parser.finish(), [add("file.txt", "hello\n")]);
  const changed = new StreamingPatchParser();
  changed.pushDelta("*** Begin Patch\n*** Update File: file.txt\n@@\n-old\n+new\n *** End Patch");
  assert.deepEqual(changed.hunks, [update("file.txt", [replaced])]);
  assert.deepEqual(changed.finish(), [update("file.txt", [replaced])]);
});

test("StreamingPatchParser requires End Patch and rejects trailing content", () => {
  const patch = "*** Begin Patch\n*** Add File: file.txt\n+hello\n";
  const missing = new StreamingPatchParser();
  missing.pushDelta(patch);
  assert.deepEqual(missing.hunks, [add("file.txt", "hello\n")]);
  assert.throws(() => missing.finish(), { message: lastError });
  assert.throws(() => new StreamingPatchParser().pushDelta(patch + "*** End Patch\nextra\n"), { message: lastError });
  const parser = new StreamingPatchParser();
  parser.pushDelta(patch + "*** End Patch\n \t\n");
  assert.deepEqual(parser.hunks, [add("file.txt", "hello\n")]);
});

test("StreamingPatchParser returns exact line numbers and errors", () => {
  assert.throws(() => new StreamingPatchParser().pushDelta("bad\n"), { message: firstError });
  const bad = "'bad' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'";
  const empty = "Update hunk does not contain any lines";
  const unexpected = (line: string) => `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`;
  const file = "*** Update File: file.txt";
  const cases: [string, number, string][] = [
    ["bad", 2, bad],
    ["*** Add File: file.txt\nbad", 3, bad],
    ["*** Delete File: file.txt\nbad", 3, bad],
    [file, 2, "Update file hunk for path 'file.txt' is empty"],
    ["*** Update File: old.txt\n*** Move to: new.txt\n*** Delete File: other.txt", 2, "Update file hunk for path 'old.txt' is empty"],
    [file + "\n@@", 4, empty],
    [file + "\n@@\n*** End of File", 4, empty],
    [file + "\n@@\n@@", 4, unexpected("@@")],
    [file + "\n@@\n-old\nbad", 5, "Expected update hunk to start with a @@ context marker, got: 'bad'"],
    [file + "\n@@\n*** Update File: other.txt", 4, unexpected("*** Update File: other.txt")],
  ];
  for (const [body, n, reason] of cases) {
    const message = `invalid hunk at line ${n}, ${reason}`;
    assert.throws(() => new StreamingPatchParser().pushDelta(wrap(body) + "\n"), { message });
    assert.throws(() => parsePatch(wrap(body)), { message });
  }
});

test("marker whitespace follows Rust trimming while preserving content and path spelling", () => {
  assert.throws(() => parsePatch("\uFEFF" + bare), { message: firstError });
  assert.deepEqual(parsePatch("\u0085" + wrap(" *** Add File:  spaced  \n*** Update File: f\n@@ ctx  \n-a\t\n+b ") + "\u0085"), [
    add(" spaced", ""), update("f", [chunk(["a\t"], ["b "], { changeContext: "ctx" })]),
  ]);
});
