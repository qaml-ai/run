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
*** Move to: renamed`);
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
    renamed: "original",
  });
  assert.equal(summary, "Success. Updated the following files:\nA new file\nM ./existing\nD empty\nR before -> after\nR untouched -> renamed");
});

test("V4A handles successive anchors, multiple chunks and EOF", async () => {
  const result = await update("one\nf\nx\ntwo\nf\nx\nx\nx\n", `@@ two
@@ f
-x
+first
@@
-x
+last
*** End of File`);
  assert.equal(result, "one\nf\nx\ntwo\nf\nfirst\nx\nlast\n");
  await assert.rejects(update("a\nb\n", "-a\n+c\n*** End of File"), /end of file in file:\na/);
  await assert.rejects(update("a\nb\n", "@@ missing\n-a\n+c"), /file:\nmissing/);
});

test("V4A takes the first exact match before allowing whitespace and punctuation differences", async () => {
  assert.equal(await update("x  \nx\nx\n", "@@\n-x\n+y"), "x  \ny\nx\n");
  assert.equal(await update("x\tx \n", "-x\tx\n+new"), "new\n");
  assert.equal(await update("  “it’s” — here\t\nold\n", ' "it\'s" - here\n-old\n+new'), "  “it’s” — here\t\nnew\n");
});

test("V4A preserves CRLF, mixed context, BOM and missing trailing newline", async () => {
  assert.equal(await update("\uFEFFa\r\nb\r\n", "-a\n+c\n b"), "\uFEFFc\r\nb\r\n");
  assert.equal(await update("a\r\nb\nc", " a\n b\n-c\n+d\n+e"), "a\r\nb\nd\r\ne");
  assert.equal(await update("old", "-old\n+new"), "new");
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
  await assert.rejects(plan(patch, files), /context in b:\nend\nabsent/);
  assert.deepEqual(files, { a: "old\n", b: "start\nend\n" });
});

test("V4A checks for collisions and missing files before returning changes", async () => {
  const files = { a: "", b: "b" };
  await assert.rejects(plan("*** Add File: a\n+new", files), /already exists: a/);
  await assert.rejects(plan("*** Update File: b\n*** Move to: a", files), /already exists: a/);
  await assert.rejects(plan("*** Delete File: a\n*** Update File: ./a\n+x", files), /Repeated path/);
  await assert.rejects(plan("*** Update File: b\n*** Move to: ./b", files), /Repeated path/);
  await assert.rejects(plan("*** Delete File: missing", files), /not found: missing/);
  await assert.rejects(plan("*** Update File: missing\n+x", files), /not found: missing/);
});

test("V4A uses the workspace resolver before reading a source or move destination", async () => {
  for (const operation of ["*** Delete File: ../outside", "*** Update File: a\n*** Move to: ../../outside"]) {
    await assert.rejects(planPatch(wrap(operation), path => {
      if (path.includes("..")) throw new Error("outside workspace");
      return path;
    }, async () => assert.fail("unexpected read")), /outside workspace/);
  }
});

test("V4A rejects malformed patches", () => {
  assert.throws(() => parsePatch("*** Begin Patch\n*** Delete File: file"), /End Patch/);
  assert.throws(() => parsePatch("*** Begin Patch\n*** End Patch"), /no file operations/);
  for (const body of [
    "*** Delete File: ", "*** Add File: a", "*** Add File: a\ntext", "*** Update File: a",
    "*** Update File: a\n@@", "*** Update File: a\n-b\ninvalid", "*** Move to: a",
    "*** Update File: a\n-a\n*** End of File\n+b",
  ]) assert.throws(() => parsePatch(wrap(body)), Error, body);
});
