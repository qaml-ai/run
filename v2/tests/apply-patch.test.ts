import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePatch, planPatch } from "../worker/src/pi/apply-patch.ts";

const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
const resolve = (path: string) => path.replace(/^\.\//, "");
const plan = (body: string, files: Record<string, string>) =>
  planPatch(wrap(body), resolve, async path => files[path]);

async function update(original: string, chunk: string) {
  const { changes } = await plan(`*** Update File: file\n${chunk}`, { file: original });
  return changes.get("file");
}

test("V4A plans additions, edits, deletions and moves together", async () => {
  const patch = wrap(`*** Add File: new file
+first
+
+*** End Patch
*** Update File: ./existing
-old
+new
*** Delete File: empty
*** Update File: before
*** Move to: after
@@
 title
-old
+moved
*** Update File: untouched
*** Move to: renamed
 original`);
  const files = new Map(Object.entries({
    existing: "old\n", empty: "", before: "title\nold\n", untouched: "original",
  }));
  const hunks = parsePatch(patch.replaceAll("\n", "\r\n") + "\r\n");
  const { changes, summary } = await planPatch(hunks, resolve, async path => files.get(path));
  assert.deepEqual(Object.fromEntries(changes), {
    "new file": "first\n\n*** End Patch\n",
    existing: "new\n",
    empty: null,
    before: null,
    after: "title\nmoved\n",
    untouched: null,
    renamed: "original\n",
  });
  assert.equal(summary, "Success. Updated the following files:\nA new file\nM ./existing\nM after\nM renamed\nD empty\n");
});

test("V4A requires a body between anchors and handles multiple chunks and EOF", async () => {
  await assert.rejects(update("two\nf\nx\n", "@@ two\n@@ f\n-x\n+y"), /Unexpected line found in update hunk: '@@ f'/);
  const result = await update("one\nf\nx\ntwo\nf\nx\nx\nx\n", `@@ two
 f
-x
+first
@@
-x
+last
*** End of File`);
  assert.equal(result, "one\nf\nx\ntwo\nf\nfirst\nx\nlast\n");
  await assert.rejects(update("a\nb\n", "-a\n+c\n*** End of File"), /Failed to find expected lines in file:\na/);
  await assert.rejects(update("a\nb\n", "@@ missing\n-a\n+c"), /Failed to find context 'missing' in file/);
});

test("V4A takes the first exact match before allowing whitespace and punctuation differences", async () => {
  assert.equal(await update("x  \nx\nx\n", "@@\n-x\n+y"), "x  \ny\nx\n");
  assert.equal(await update("x\tx \n", "-x\tx\n+new"), "new\n");
  assert.equal(await update("  “it’s” — here\t\nold\n", ' "it\'s" - here\n-old\n+new'), "  “it’s” — here\t\nnew\n");
});

test("V4A preserves mixed context, treats a BOM as text and terminates the last line", async () => {
  await assert.rejects(update("\uFEFFa\r\nb\r\n", "-a\n+c\n b"), /Failed to find expected lines/);
  assert.equal(await update("\uFEFFa\r\nb\r\n", " \uFEFFa\n-b\n+c"), "\uFEFFa\r\nc\r\n");
  assert.equal(await update("a\r\nb\nc", " a\n b\n-c\n+d\n+e"), "a\r\nb\nd\r\ne\r\n");
  assert.equal(await update("old", "-old\n+new"), "new\n");
  assert.equal(await update("old", "-old"), "");
  assert.equal(await update("", "@@\n+first"), "first\n");
  assert.equal(await update("a\n", "@@\n+b"), "a\nb\n");
});

test("a later mismatch leaves earlier files and chunks untouched and names the unmatched lines", async () => {
  const files = { a: "old\n", b: "start\nend\n" };
  const patch = `*** Update File: a
-old
+new
*** Update File: b
@@
-start
+changed
@@
 end
-absent`;
  await assert.rejects(plan(patch, files), /Failed to find expected lines in b:\nend\nabsent/);
  assert.deepEqual(files, { a: "old\n", b: "start\nend\n" });
});

test("successive updates read the previous result, including empty files, through resolved aliases", async () => {
  const reads: string[] = [];
  const { changes, summary } = await planPatch(wrap(`*** Update File: ./a
-old
+middle
*** Update File: a
-middle
*** Update File: a
+final`), resolve, async path => {
    reads.push(path);
    return "old\n";
  });
  assert.deepEqual(reads, ["a"]);
  assert.deepEqual(Object.fromEntries(changes), { a: "final\n" });
  assert.equal(summary, "Success. Updated the following files:\nM ./a\nM a\nM a\n");
});

test("add, update, move and delete stage only the final changes", async () => {
  const { changes } = await plan(`*** Add File: new
+one
*** Update File: ./new
-one
+two
*** Update File: new
*** Move to: temp
-two
+three
*** Update File: temp
*** Move to: final
-three
+four
*** Update File: final
-four
+five
*** Delete File: replace
*** Add File: ./replace
+new
*** Add File: scratch
+temporary
*** Delete File: scratch`, { replace: "old\n" });
  assert.deepEqual(Object.fromEntries(changes), { final: "five\n", replace: "new\n" });
});

test("moving through an existing path deletes it and moving back to the source restores it", async () => {
  const { changes } = await plan(`*** Update File: a
*** Move to: b
-a
+c
*** Update File: b
*** Move to: a
-c
+d
*** Update File: a
*** Move to: ./a
-d
+e`, { a: "a\n", b: "b\n" });
  assert.deepEqual(Object.fromEntries(changes), { a: "e\n", b: null });
});

test("invalid sequences fail against the staged state", async () => {
  const files = { a: "old\n" };
  const move = "*** Update File: a\n*** Move to: b\n-old\n+new";
  for (const [body, message] of [
    ["*** Add File: b\n+one\n*** Add File: ./b\n+two", /already exists/],
    ["*** Update File: a\n-old\n+new\n*** Add File: a\n+two", /already exists/],
    [move + "\n*** Add File: b\n+two", /already exists/],
    [move + "\n*** Update File: a\n-old\n+two", /Failed to read file to update a/],
    ["*** Delete File: a\n*** Delete File: ./a", /Failed to read a/],
    ["*** Update File: a\n-old\n+new\n*** Update File: ./a\n-old\n+two", /Failed to find expected lines in a:\nold/],
  ] as const) {
    await assert.rejects(plan(body, files), message);
    assert.deepEqual(files, { a: "old\n" });
  }
});

test("V4A overwrites move destinations and requires existing files for delete and update", async () => {
  const files = { a: "", b: "b" };
  await assert.rejects(plan("*** Add File: a\n+new", files), /a already exists/);
  assert.equal((await plan("*** Update File: b\n*** Move to: a\n b", files)).changes.get("a"), "b\n");
  await assert.rejects(plan("*** Delete File: a\n*** Update File: ./a\n+x", files), /Failed to read file to update a: No such file or directory/);
  await assert.rejects(plan("*** Update File: b\n*** Move to: ./b", files), /Update file hunk for path 'b' is empty/);
  await assert.rejects(plan("*** Delete File: missing", files), /Failed to read missing: No such file or directory/);
  await assert.rejects(plan("*** Update File: missing\n+x", files), /Failed to read file to update missing: No such file or directory/);
});

test("a move replaces the destination for all subsequent verification", async () => {
  const files = { a: "a\n", b: "b\n" };
  const move = "*** Update File: a\n*** Move to: b\n-a\n+c\n*** Update File: b";
  const update = move + "\n-b\n+d";
  await assert.rejects(plan(update + "\n*** Delete File: missing", files), /Failed to find expected lines in b:\nb/);
  await assert.rejects(plan(move + "\n-c\n+d\n*** Delete File: missing", files), /Failed to read missing/);
  await assert.rejects(plan(update, files), /Failed to find expected lines in b:\nb/);
  assert.deepEqual(Object.fromEntries((await plan(move + "\n+tail", files)).changes), { a: null, b: "c\ntail\n" });
});

test("V4A uses the workspace resolver before reading a source or move destination", async () => {
  for (const operation of ["*** Delete File: ../outside", "*** Update File: a\n*** Move to: ../../outside\n a"]) {
    await assert.rejects(planPatch(wrap(operation), path => {
      if (path.includes("..")) throw new Error("outside workspace");
      return path;
    }, async () => assert.fail("unexpected read")), /outside workspace/);
  }
});

test("V4A rejects malformed patches", () => {
  assert.throws(() => parsePatch("*** Begin Patch\n*** Delete File: file"), /End Patch/);
  assert.deepEqual(parsePatch("*** Begin Patch\n*** End Patch"), []);
  assert.deepEqual(parsePatch(wrap("*** Add File: a")), [{ kind: "add", path: "a", content: "" }]);
  for (const body of [
    "*** Delete File: ", "*** Add File: a\ntext", "*** Update File: a",
    "*** Update File: a\n@@", "*** Update File: a\n-b\ninvalid", "*** Move to: a",
    "*** Update File: a\n-a\n*** End of File\n+b",
  ]) assert.throws(() => parsePatch(wrap(body)), Error, body);
});
