import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { readFile as fsReadFile } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { ByteStreamLike, CamelRun, RepoDiffResult, RepoSyncFileEntry, RepoSyncProgress } from "@camelai/run";
import { UsageError, type Flags, type Io, type Print } from "./cli.ts";

const DEFAULT_CACHE_NAMES = new Set([".DS_Store", ".cache", ".git", ".next", ".turbo", ".venv", "__pycache__", "node_modules", "venv"]);
const BLOB_STREAM_THRESHOLD = 256 * 1024;
const ALLOWED_ENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);
const SECRET_EXACT = new Set([".npmrc", ".netrc"]);
const SECRET_DIRS = new Set([".aws", ".ssh"]);

export interface LocalRepoScan { dir: string; entries: RepoSyncFileEntry[]; totalBytes: number; secretExcluded: string[]; warnings: string[]; usedGit: boolean; }

/** Ensures a repository-relative path stays safely inside `rootDir`. */
export function assertSafeRelPath(raw: string, rootDir: string): string {
  const norm = raw.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!norm || norm.includes("\0") || norm.split("/").some((p) => !p || p === "." || p === "..")) {
    throw new UsageError(`Unsafe repository path: '${raw}'`);
  }
  const absRoot = resolve(rootDir), absTarget = resolve(absRoot, norm);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) throw new UsageError(`Path escapes target directory: '${raw}'`);
  return norm;
}

/** Matches common credential/key files excluded by default unless `--include-secrets` is set. */
export function isDefaultSecretPath(relPath: string): boolean {
  const segs = relPath.replaceAll("\\", "/").split("/");
  if (segs.some((s) => SECRET_DIRS.has(s))) return true;
  const base = segs[segs.length - 1] ?? "";
  return SECRET_EXACT.has(base)
    || base === ".env"
    || (base.startsWith(".env.") && !ALLOWED_ENV_EXAMPLES.has(base))
    || base.endsWith(".pem") || base.endsWith(".key")
    || base.startsWith("id_rsa") || base.startsWith("id_ed25519");
}

function compileGlob(pattern: string): (rel: string) => boolean {
  let src = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") { src += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += pattern[i + 2] === "/" ? 2 : 1; }
    else if (ch === "*") src += "[^/]*";
    else if (ch === "?") src += "[^/]";
    else src += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const exact = new RegExp(`${src}(?:/.*)?$`), anchored = pattern.includes("/");
  return (rel) => { const n = rel.replaceAll("\\", "/"); return anchored ? exact.test(n) : exact.test(basename(n)) || exact.test(n); };
}

/** Stream-hashes a file into camelFS's `sha256("blob <len>\\0" + bytes)` format without buffering whole files. */
export async function streamHashFile(absPath: string, size: number): Promise<string> {
  const h = createHash("sha256");
  h.update(`blob ${size}\0`);
  await new Promise<void>((res, rej) => {
    const s = createReadStream(absPath, { highWaterMark: BLOB_STREAM_THRESHOLD });
    s.on("data", (c) => h.update(c));
    s.on("error", rej);
    s.on("end", res);
  });
  return h.digest("hex");
}

function makeSyncEntry(path: string, abs: string, size: number, mode: number): RepoSyncFileEntry {
  const large = size >= BLOB_STREAM_THRESHOLD;
  return {
    path,
    size,
    mode,
    hash: () => large
      ? streamHashFile(abs, size)
      : fsReadFile(abs).then((b) => createHash("sha256").update(`blob ${b.byteLength}\0`).update(b).digest("hex")),
    open: () => large ? (Readable.toWeb(createReadStream(abs)) as unknown as ByteStreamLike) : fsReadFile(abs),
  };
}

/** Walks `dir` (`git ls-files` inside git repos; cache/secret/`--exclude` rules otherwise), skipping symlinks. */
export function scanLocalRepo(dir: string, opts?: { includeSecrets?: boolean; exclude?: string[] }): LocalRepoScan {
  const root = resolve(dir);
  if (!existsSync(root)) throw new UsageError(`Directory not found: ${root}`);
  const excludes = (opts?.exclude ?? []).map((p) => p.replaceAll("\\", "/").replace(/^\.\//, "")).filter(Boolean).map(compileGlob);
  const warnings: string[] = [], secretExcluded: string[] = [], entries: RepoSyncFileEntry[] = [];
  let totalBytes = 0;

  let gitFiles: string[] | null = null;
  try {
    if (execFileSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim() === "true") {
      gitFiles = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 })
        .toString("utf8").split("\0").filter(Boolean);
    }
  } catch { /* non-git directory or git missing */ }

  const consider = (rawRel: string, st?: Stats) => {
    const rel = rawRel.replaceAll("\\", "/");
    let stat = st;
    if (!stat) {
      try { stat = lstatSync(resolve(root, rel)); } catch { return; /* deleted tracked file */ }
    }
    if (stat.isSymbolicLink()) { warnings.push(`Skipped symlink: ${rel}`); return; }
    if (!stat.isFile() || rel.split("/").some((s) => DEFAULT_CACHE_NAMES.has(s)) || excludes.some((fn) => fn(rel))) return;
    if (!opts?.includeSecrets && isDefaultSecretPath(rel)) { secretExcluded.push(rel); return; }
    entries.push(makeSyncEntry(rel, resolve(root, rel), stat.size, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644));
    totalBytes += stat.size;
  };

  if (gitFiles) {
    for (const rel of gitFiles) consider(rel);
  } else {
    warnings.push("Not a git repository; using cache, secret, and --exclude rules only (run `git init` for .gitignore filtering).");
    const walk = (prefix: string) => {
      for (const d of readdirSync(prefix ? resolve(root, prefix) : root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = prefix ? `${prefix}/${d.name}` : d.name;
        if (d.isDirectory()) { if (!DEFAULT_CACHE_NAMES.has(d.name)) walk(rel); }
        else if (d.isSymbolicLink()) warnings.push(`Skipped symlink: ${rel}`);
        else if (d.isFile()) consider(rel);
      }
    };
    walk("");
  }

  return { dir: root, entries, totalBytes, secretExcluded, warnings, usedGit: gitFiles !== null };
}

function parseIntFlag(raw: string | undefined, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new UsageError(`${name} takes an integer${max < Number.MAX_SAFE_INTEGER ? ` between ${min} and ${max}` : ` >= ${min}`}`);
  }
  return n;
}

async function applyDiffRange(client: CamelRun, repoId: string, dir: string, from: string, to: string | undefined, dryRun: boolean, print: Print): Promise<number> {
  const diff = await client.repos.diff(repoId, { from, ...(to ? { to } : {}), statOnly: true });
  for (const f of diff.files) assertSafeRelPath(f.path, dir);
  if (dryRun) {
    print({ repoId, dir, dryRun: true, from: diff.from, to: diff.to, files: diff.files.length },
      () => `Would apply ${diff.files.length} change(s) into ${dir}`);
    return 0;
  }
  let applied = 0, deleted = 0;
  for (const f of diff.files) {
    const rel = assertSafeRelPath(f.path, dir), abs = resolve(dir, rel);
    if (f.status === "deleted") { rmSync(abs, { force: true }); deleted++; continue; }
    const r = await client.repos.read(repoId, { path: rel, at: diff.to || to || "HEAD" });
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, r.base64 ? Buffer.from(r.base64, "base64") : Buffer.from(r.content ?? "", "utf8"));
    if ((r.mode & 0o111) !== 0) chmodSync(abs, 0o755);
    applied++;
  }
  print({ repoId, dir, from: diff.from, to: diff.to, applied, deleted },
    () => `Applied ${applied} updated/added and ${deleted} deleted file(s) into ${dir}`);
  return 0;
}

/** Handles `camelrun repo <push|diff|apply|pull>`. */
export async function repoCommand(args: string[], flags: Flags, io: Io, api: () => CamelRun, print: Print, explicitJson: boolean): Promise<number> {
  const [sub, ...pos] = args;
  switch (sub) {
    case "push": {
      const scan = scanLocalRepo(pos[0] || ".", { includeSecrets: flags["include-secrets"] === true, exclude: flags.exclude });
      if (!explicitJson) for (const w of scan.warnings) io.err(w);
      const ref = flags.ref?.trim() || "refs/heads/main";
      const concurrency = parseIntFlag(flags.concurrency, "--concurrency", 1, 64) ?? 16;
      if (flags["dry-run"] === true) {
        print({ dir: scan.dir, dryRun: true, repoId: flags.repo?.trim() || null, ref, usedGit: scan.usedGit, fileCount: scan.entries.length, totalBytes: scan.totalBytes, secretExcluded: scan.secretExcluded },
          () => `Dry run: ${scan.entries.length} files (${scan.totalBytes} bytes), ${scan.secretExcluded.length} secret path(s) excluded`);
        return 0;
      }
      const client = api();
      const repoId = flags.repo?.trim() || (await client.repos.create({ name: flags.name?.trim() || basename(scan.dir) })).repoId;
      const startMs = Date.now();
      let lastMs = 0;
      const onProgress = explicitJson ? undefined : (p: RepoSyncProgress) => {
        const now = Date.now();
        if (p.filesDone < p.filesTotal && now - lastMs < 250) return;
        lastMs = now;
        const mbps = (p.bytesDone / 1e6) / Math.max(0.001, (now - startMs) / 1000);
        io.err(`${p.filesDone}/${p.filesTotal} files, ${(p.bytesDone / 1e6).toFixed(2)}/${(p.bytesTotal / 1e6).toFixed(2)} MB (${mbps.toFixed(1)} MB/s)`);
      };
      const sync = await client.repos.syncFiles(repoId, scan.entries, { ref, concurrency, onProgress });
      print({ repoId, ref: sync.ref, commit: sync.commit, uploaded: sync.uploaded, inline: sync.inline, deleted: sync.deleted, unchanged: sync.unchanged, chunks: sync.chunks, secretExcluded: scan.secretExcluded },
        () => `Pushed ${sync.uploaded + sync.inline} file(s) (${sync.unchanged} unchanged, ${sync.deleted} deleted) to ${repoId} @ ${sync.commit.slice(0, 12)}`);
      return 0;
    }
    case "diff": {
      const repoId = pos[0]?.trim(), from = flags.from?.trim();
      if (!repoId || !from) throw new UsageError("Usage: camelrun repo diff <repoId> --from <commit> [--to commit] [--stat] [--max-bytes n]");
      const maxBytes = parseIntFlag(flags["max-bytes"], "--max-bytes");
      const diff: RepoDiffResult = await api().repos.diff(repoId, {
        from,
        ...(flags.to ?? flags.ref ? { to: (flags.to ?? flags.ref)!.trim() } : {}),
        ...(flags.stat === true ? { statOnly: true } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      });
      print(diff, () => flags.stat === true
        ? `Added ${diff.summary.added}, modified ${diff.summary.modified}, deleted ${diff.summary.deleted} (${diff.from.slice(0, 12)}..${diff.to.slice(0, 12)})`
        : [...diff.files.map((f) => f.patch?.trimEnd() || `${f.status.toUpperCase()} ${f.path}`), ...(diff.truncated ? ["... (diff truncated)"] : [])].join("\n") || "(no changes)");
      return 0;
    }
    case "apply":
    case "pull": {
      const repoId = pos[0]?.trim(), from = flags.from?.trim();
      if (!repoId || !from) throw new UsageError(`Usage: camelrun repo ${sub} <repoId> [dir] --from <commit> [--to commit] [--dry-run]`);
      return applyDiffRange(api(), repoId, resolve(pos[1] || "."), from, (flags.to ?? flags.ref)?.trim(), flags["dry-run"] === true, print);
    }
    default:
      throw new UsageError("Usage: camelrun repo <push|diff|apply|pull> ...");
  }
}
