// Port of OpenAI Codex (Copyright 2025 OpenAI, Apache-2.0), codex-rs/apply-patch/src/
// parser.rs and streaming_parser.rs at 709e721fb1c718dc7c5d126693015fa08b3497b7.
export interface Chunk {
  changeContext?: string;
  oldLines: string[];
  newLines: string[];
  contextLineIndices: [number, number][];
  eof: boolean;
}

export type Hunk =
  | { kind: "add"; path: string; content: string; moveTo?: never }
  | { kind: "delete"; path: string; moveTo?: never }
  | { kind: "update"; path: string; moveTo?: string; chunks: Chunk[] };

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ENVIRONMENT = "*** Environment ID:";
const MOVE = "*** Move to: ";
const FIRST_ERROR = "The first line of the patch must be '*** Begin Patch'";
const LAST_ERROR = "The last line of the patch must be '*** End Patch'";

// Rust str::trim uses Unicode White_Space, including U+0085 and excluding the BOM.
export function trimPatchEnd(s: string): string {
  let i = s.length;
  while (i && /\p{White_Space}/u.test(s[i - 1])) i--;
  return s.slice(0, i);
}

export function trimPatchWhitespace(s: string): string {
  return trimPatchEnd(s).replace(/^\p{White_Space}+/u, "");
}

function invalidPatch(message: string): never {
  throw new Error(`invalid patch: ${message}`);
}

function invalidHunk(n: number, message: string): never {
  throw new Error(`invalid hunk at line ${n}, ${message}`);
}

function unexpected(n: number, line: string): never {
  invalidHunk(n, `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`);
}

function newChunk(): Chunk {
  return { oldLines: [], newLines: [], contextLineIndices: [], eof: false };
}

export class StreamingPatchParser {
  readonly hunks: Hunk[] = [];
  environmentId?: string;
  private pending = "";
  private lineNumber = 0;
  private updateLine = 0;
  private ended = false;

  pushDelta(delta: string) {
    const lines = (this.pending + delta).split(/\r?\n/);
    this.pending = lines.pop()!;
    for (const line of lines) this.process(line);
  }

  finish(): Hunk[] {
    if (this.pending) this.process(this.pending, true);
    this.pending = "";
    if (!this.ended) invalidPatch(LAST_ERROR);
    return this.hunks;
  }

  private process(line: string, final = false) {
    const n = ++this.lineNumber;
    const hunk = this.hunks.at(-1);
    // Indented markers in an update are context, except for the final End Patch.
    const marker = hunk?.kind === "update" ? trimPatchEnd(line) : trimPatchWhitespace(line);
    const finalEnd = final && trimPatchWhitespace(line) === END;
    if (n === 1 && !finalEnd) {
      if (marker !== BEGIN) invalidPatch(FIRST_ERROR);
      return;
    }
    if (this.ended && !finalEnd) {
      if (trimPatchWhitespace(line)) invalidPatch(LAST_ERROR);
      return;
    }
    if (!hunk && marker.startsWith(ENVIRONMENT)) {
      if (this.environmentId) invalidPatch("apply_patch environment_id cannot be specified more than once");
      this.environmentId = trimPatchWhitespace(marker.slice(ENVIRONMENT.length));
      if (!this.environmentId) invalidPatch("apply_patch environment_id cannot be empty");
      return;
    }

    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/s.exec(marker);
    const chunk = hunk?.kind === "update" ? hunk.chunks.at(-1) : undefined;
    const empty = chunk && !chunk.oldLines.length && !chunk.newLines.length;
    if (header || finalEnd || marker === END) {
      if (hunk?.kind === "update" && !chunk) invalidHunk(this.updateLine, `Update file hunk for path '${hunk.path}' is empty`);
      if (empty && header) unexpected(n, marker);
      if (empty) invalidHunk(n, "Update hunk does not contain any lines");
      if (!header) this.ended = true;
      else if (header[1] === "Add") this.hunks.push({ kind: "add", path: header[2], content: "" });
      else if (header[1] === "Delete") this.hunks.push({ kind: "delete", path: header[2] });
      else {
        this.hunks.push({ kind: "update", path: header[2], chunks: [] });
        this.updateLine = n;
      }
      return;
    }
    if (hunk?.kind === "add" && line.startsWith("+")) {
      hunk.content += line.slice(1) + "\n";
      return;
    }
    if (hunk?.kind !== "update") {
      invalidHunk(n, `'${marker}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`);
    }

    if (marker === "@@" || marker.startsWith("@@ ")) {
      if (empty) unexpected(n, line);
      const next = newChunk();
      if (marker !== "@@") next.changeContext = marker.slice(3);
      hunk.chunks.push(next);
    } else if (chunk?.eof) {
      if (marker) invalidHunk(n, `Expected update hunk to start with a @@ context marker, got: '${line}'`);
    } else if (!chunk && !hunk.moveTo && marker.startsWith(MOVE)) {
      hunk.moveTo = marker.slice(MOVE.length);
    } else if (marker === "*** End of File") {
      if (empty) invalidHunk(n, "Update hunk does not contain any lines");
      if (chunk) chunk.eof = true;
    } else if (!line || /^[ +-]/.test(line)) {
      const current = chunk ?? newChunk();
      if (!chunk) hunk.chunks.push(current);
      const { oldLines, newLines, contextLineIndices } = current;
      if (!line || line[0] === " ") contextLineIndices.push([oldLines.length, newLines.length]);
      if (line[0] !== "+") oldLines.push(line.slice(1));
      if (line[0] !== "-") newLines.push(line.slice(1));
    } else {
      if (!chunk || empty) unexpected(n, line);
      invalidHunk(n, `Expected update hunk to start with a @@ context marker, got: '${line}'`);
    }
  }
}

export function parsePatchArgs(patch: string) {
  const text = trimPatchWhitespace(patch);
  let lines = text ? text.split(/\r?\n/) : [];
  // parse_patch uses lenient mode. Check both boundaries before parsing the body.
  if (lines.length >= 4 && ["<<EOF", "<<'EOF'", '<<"EOF"'].includes(lines[0]) && lines.at(-1)!.endsWith("EOF")) {
    lines = lines.slice(1, -1);
  }
  if (lines.length && trimPatchWhitespace(lines[0]) !== BEGIN) invalidPatch(FIRST_ERROR);
  if (!lines.length || trimPatchWhitespace(lines.at(-1)!) !== END) invalidPatch(LAST_ERROR);
  const parser = new StreamingPatchParser();
  parser.pushDelta(lines.join("\n"));
  return { hunks: parser.finish(), environmentId: parser.environmentId };
}

export function parsePatch(patch: string): Hunk[] {
  return parsePatchArgs(patch).hunks;
}
