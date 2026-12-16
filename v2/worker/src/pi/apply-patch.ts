// Port of OpenAI Codex (Copyright 2025 OpenAI, Apache-2.0) at
// 709e721fb1c718dc7c5d126693015fa08b3497b7, codex-rs/apply-patch/src/
// seek_sequence.rs, file_update.rs, text_file.rs, invocation.rs and lib.rs.
// camelRun stages the result for a single camelFS commit.
import { parsePatch, trimPatchEnd, trimPatchWhitespace, type Chunk, type Hunk } from "./apply-patch-parser.ts";

export { parsePatch } from "./apply-patch-parser.ts";

function punctuation(line: string): string {
  return trimPatchWhitespace(line)
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
}

// First forward match at the strongest matching level. EOF cannot rewind past a prior chunk.
export function seekSequence(lines: string[], pattern: string[], start: number, eof: boolean): number | undefined {
  if (!pattern.length) return start;
  const last = lines.length - pattern.length;
  if (last < 0) return undefined;
  if (eof) start = Math.max(start, last);
  for (const normalize of [(s: string) => s, trimPatchEnd, trimPatchWhitespace, punctuation]) {
    const expected = pattern.map(normalize);
    for (let i = start; i <= last; i++) {
      if (expected.every((s, j) => normalize(lines[i + j]) === s)) return i;
    }
  }
}

function computeReplacements(lines: string[], path: string, chunks: Chunk[]) {
  const replacements: [start: number, oldLength: number, newLines: string[]][] = [];
  let cursor = 0;
  for (const chunk of chunks) {
    const { changeContext, oldLines, newLines, eof } = chunk;
    if (changeContext !== undefined) {
      const anchor = seekSequence(lines, [changeContext], cursor, false);
      if (anchor === undefined) throw new Error(`Failed to find context '${changeContext}' in ${path}`);
      cursor = anchor + 1;
    }
    if (!oldLines.length) {
      // A pure addition appends, even before a later chunk that edits an earlier line.
      replacements.push([lines.length, 0, newLines]);
      continue;
    }

    let pattern = oldLines;
    let replacement = newLines;
    let start = seekSequence(lines, pattern, cursor, eof);
    // A trailing empty line can stand for the preceding line's terminator.
    if (start === undefined && pattern.at(-1) === "") {
      pattern = pattern.slice(0, -1);
      if (replacement.at(-1) === "") replacement = replacement.slice(0, -1);
      start = seekSequence(lines, pattern, cursor, eof);
    }
    if (start === undefined) {
      throw new Error(`Failed to find expected lines in ${path}:\n${oldLines.join("\n")}`);
    }

    // Replace only the runs between context lines. The original context may differ
    // in whitespace, punctuation and line endings from the patch's spelling.
    let oldStart = 0;
    let newStart = 0;
    for (const [oldIndex, newIndex] of chunk.contextLineIndices) {
      if (oldIndex >= pattern.length || newIndex >= replacement.length) break;
      if (oldStart !== oldIndex || newStart !== newIndex) {
        replacements.push([start + oldStart, oldIndex - oldStart, replacement.slice(newStart, newIndex)]);
      }
      oldStart = oldIndex + 1;
      newStart = newIndex + 1;
    }
    if (oldStart !== pattern.length || newStart !== replacement.length) {
      replacements.push([start + oldStart, pattern.length - oldStart, replacement.slice(newStart)]);
    }
    cursor = start + pattern.length;
  }
  return replacements.sort(([a], [b]) => a - b);
}

function update(path: string, original: string, chunks: Chunk[]): string {
  const lines = original.split(/\r\n|[\r\n]/);
  const endings = original.match(/\r\n|[\r\n]/g) ?? [];
  if (lines.at(-1) === "") lines.pop();
  const preferred = endings[0] ?? "\n";
  const output: string[] = [];
  let index = 0;
  const copyUntil = (end: number) => {
    for (; index < end; index++) output.push(lines[index] + (endings[index] ?? preferred));
  };
  for (const [start, oldLength, newLines] of computeReplacements(lines, path, chunks)) {
    copyUntil(start);
    index = start + oldLength;
    for (const line of newLines) output.push(line + preferred);
  }
  copyUntil(lines.length);
  return output.join("");
}

/** The core handler only prefixes errors from the verification pass. */
export class PatchApplyError extends Error {}

/** Verify against the original snapshot as Codex core does, then apply in source order in memory. */
export async function planPatch(
  patch: string | Hunk[],
  resolvePath: (path: string) => string,
  read: (path: string, kind: "delete" | "update") => Promise<string | undefined>,
  display: (path: string) => string = path => path,
) {
  const hunks = typeof patch === "string" ? parsePatch(patch) : patch;
  if (!hunks.length) throw new PatchApplyError("No files were modified.");
  const verified = new Map<string, { hunk: Hunk; destination: string; content: string | null }>();
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const hunk of hunks) {
    const path = resolvePath(hunk.path);
    const destination = hunk.moveTo ? resolvePath(hunk.moveTo) : path;
    const name = display(path);
    if (verified.has(path)) {
      throw new Error(`invalid patch: multiple operations target ${name}\n` +
        "Use a single '*** Update File: <path>' for that path, or split the operations into separate patches.");
    }
    if (hunk.kind === "add") {
      verified.set(path, { hunk, destination, content: hunk.content });
      added.push(`A ${hunk.path}`);
      continue;
    }
    const original = await read(path, hunk.kind);
    if (original === undefined) {
      const prefix = hunk.kind === "delete" ? "Failed to read" : "Failed to read file to update";
      throw new Error(`${prefix} ${name}: No such file or directory (os error 2)`);
    }
    if (hunk.kind === "delete") {
      verified.set(path, { hunk, destination, content: null });
      deleted.push(`D ${hunk.path}`);
    } else {
      verified.set(path, { hunk, destination, content: update(name, original, hunk.chunks) });
      modified.push(`M ${hunk.moveTo ?? hunk.path}`);
    }
  }
  const changes = new Map<string, string | null>();
  for (const [path, { hunk, destination, content }] of verified) {
    // When an earlier move overwrote this source, lib.rs applies the update to
    // that new text, but only after every original passed verification.
    const staged = changes.get(path);
    if (staged != null && hunk.kind === "update") {
      try {
        changes.set(destination, update(display(path), staged, hunk.chunks));
      } catch (error) {
        throw new PatchApplyError(error instanceof Error ? error.message : String(error));
      }
    } else changes.set(destination, content);
    if (hunk.moveTo) changes.set(path, null);
  }
  const summary = ["Success. Updated the following files:", ...added, ...modified, ...deleted, ""].join("\n");
  return { changes, summary };
}
