// V4A as used by OpenAI Codex (Apache-2.0), codex-rs/apply-patch.
// Keep the original prefixes so fuzzy matching never rewrites context lines.
interface Chunk {
  anchors: string[];
  lines: string[];
  eof: boolean;
}

type Hunk =
  | { kind: "add"; path: string; moveTo?: never; content: string }
  | { kind: "delete"; path: string; moveTo?: never }
  | { kind: "update"; path: string; moveTo?: string; chunks: Chunk[] };

export function parsePatch(patch: string): Hunk[] {
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== "*** Begin Patch" || lines.pop() !== "*** End Patch") {
    throw new Error("Expected *** Begin Patch and *** End Patch on separate lines.");
  }
  const hunks: Hunk[] = [];
  let i = 1;
  while (i < lines.length) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(lines[i]);
    const path = header?.[2].trim();
    if (!header || !path) throw new Error(`Expected a file operation and path on line ${i + 1}.`);
    i++;
    if (header[1] === "Add") {
      const added: string[] = [];
      while (lines[i]?.startsWith("+")) added.push(lines[i++].slice(1));
      if (!added.length) throw new Error(`Expected '+' lines to add ${path}.`);
      hunks.push({ kind: "add", path, content: added.join("\n") + "\n" });
    } else if (header[1] === "Delete") {
      hunks.push({ kind: "delete", path });
    } else {
      let moveTo: string | undefined;
      if (lines[i]?.startsWith("*** Move to: ")) {
        moveTo = lines[i++].slice("*** Move to: ".length).trim();
        if (!moveTo) throw new Error(`Missing move destination for ${path}.`);
      }
      const chunks: Chunk[] = [];
      while (i < lines.length && !lines[i].startsWith("*** ")) {
        const anchors: string[] = [];
        while (lines[i] === "@@" || lines[i]?.startsWith("@@ ")) {
          const anchor = lines[i++].slice(3);
          if (anchor) anchors.push(anchor);
        }
        const start = i;
        while (i < lines.length && /^[ +\-]/.test(lines[i])) i++;
        if (start === i) throw new Error(`Expected context, '-' or '+' in ${path} on line ${i + 1}.`);
        const eof = lines[i] === "*** End of File";
        chunks.push({ anchors, lines: lines.slice(start, i), eof });
        if (eof) {
          i++;
          break;
        }
      }
      if (!moveTo && !chunks.length) throw new Error(`Empty update for ${path}.`);
      hunks.push({ kind: "update", path, moveTo, chunks });
    }
  }
  if (!hunks.length) throw new Error("Patch contains no file operations.");
  return hunks;
}

function punctuation(line: string): string {
  return line.trim()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
}

// Like Codex, take the first forward match at the strongest matching level.
function locate(path: string, source: string[], expected: string[], start: number, eof: boolean): number {
  const last = source.length - expected.length;
  if (eof) start = Math.max(start, last);
  for (const normalize of [(s: string) => s, (s: string) => s.trimEnd(), (s: string) => s.trim(), punctuation]) {
    const pattern = expected.map(normalize);
    for (let i = start; i <= last; i++) {
      if (pattern.every((s, j) => normalize(source[i + j]) === s)) return i;
    }
  }
  throw new Error(`Could not match ${eof ? "end of file" : "context"} in ${path}:\n${expected.join("\n")}`);
}

function update(path: string, original: string, chunks: Chunk[]): string {
  if (!chunks.length) return original;
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = original.slice(bom.length);
  const source = text.split(/\r?\n/);
  const endings = text.match(/\r?\n/g) ?? [];
  if (source.at(-1) === "") source.pop();
  const eol = endings[0] ?? "\n";
  const output: string[] = [];
  let cursor = 0;
  const copyUntil = (end: number) => {
    for (; cursor < end; cursor++) output.push(source[cursor] + (endings[cursor] ?? eol));
  };
  for (const { anchors, lines, eof } of chunks) {
    let start = cursor;
    for (const anchor of anchors) start = locate(path, source, [anchor], start, false) + 1;
    const expected = lines.filter(line => line[0] !== "+").map(line => line.slice(1));
    // A chunk of only additions appends, including when the file is empty.
    copyUntil(expected.length ? locate(path, source, expected, start, eof) : source.length);
    for (const line of lines) {
      if (line[0] === "+") output.push(line.slice(1) + eol);
      else if (line[0] === "-") cursor++;
      else copyUntil(cursor + 1);
    }
  }
  copyUntil(source.length);
  if (output.length && text && !text.endsWith("\n")) {
    output[output.length - 1] = output[output.length - 1].replace(/\r?\n$/, "");
  }
  return bom + output.join("");
}

/** Resolve and check every source and destination before handing off a single batch to camelFS. */
export async function planPatch(
  patch: string | Hunk[],
  resolvePath: (path: string) => string,
  read: (path: string) => Promise<string | undefined>,
) {
  const hunks = typeof patch === "string" ? parsePatch(patch) : patch;
  const changes = new Map<string, string | null>();
  const summary = ["Success. Updated the following files:"];
  for (const hunk of hunks) {
    const path = resolvePath(hunk.path);
    const destination = hunk.moveTo ? resolvePath(hunk.moveTo) : path;
    if (changes.has(path) || changes.has(destination) || (hunk.moveTo && path === destination)) {
      throw new Error(`Repeated path in patch: ${changes.has(path) ? path : destination}`);
    }
    if ((hunk.kind === "add" || hunk.moveTo) && await read(destination) !== undefined) {
      throw new Error(`File already exists: ${destination}`);
    }
    if (hunk.kind === "add") {
      changes.set(path, hunk.content);
      summary.push(`A ${hunk.path}`);
      continue;
    }
    const original = await read(path);
    if (original === undefined) throw new Error(`File not found: ${path}`);
    if (hunk.kind === "delete") {
      changes.set(path, null);
      summary.push(`D ${hunk.path}`);
    } else {
      changes.set(destination, update(path, original, hunk.chunks));
      if (hunk.moveTo) changes.set(path, null);
      summary.push(hunk.moveTo ? `R ${hunk.path} -> ${hunk.moveTo}` : `M ${hunk.path}`);
    }
  }
  return { changes, summary: summary.join("\n") };
}
