import { ApiError } from "../types.ts";

export type ObjectKind = "blob" | "tree" | "commit";
export type WriteDurabilityMode = "serial_r2" | "parallel_r2" | "sqlite_async_r2";

export interface TreeEntry {
  path: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mode: number;
  hash: string;
  linkTarget?: string;
}

export interface CommitObject {
  tree: string;
  parents: string[];
  author: string;
  message: string;
  createdAt: number;
}

export interface GrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface ReadResponse {
  commit: string;
  path: string;
  size: number;
  mode: number;
  binary: boolean;
  content: string | null;
  base64: string | null;
}

export const DEFAULT_REF = "refs/heads/main";
export const DEFAULT_FILE_MODE = 0o644;
export const EXEC_FILE_MODE = 0o755;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function objectKey(hash: string): string {
  return `objects/${hash.slice(0, 2)}/${hash}`;
}

/**
 * Computes the canonical Git-style SHA-256 content hash matching v2/camelfsd/internal/store:
 * sha256("<kind> <byteLength>\0<data>")
 */
export async function hashObject(kind: ObjectKind, data: Uint8Array): Promise<string> {
  const header = encoder.encode(`${kind} ${data.byteLength}\0`);
  const combined = new Uint8Array(header.byteLength + data.byteLength);
  combined.set(header, 0);
  combined.set(data, header.byteLength);
  const digest = await crypto.subtle.digest("SHA-256", combined);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function putObjectPrehashed(
  bucket: R2Bucket,
  kind: ObjectKind,
  hash: string,
  data: Uint8Array,
): Promise<void> {
  await bucket.put(objectKey(hash), data, {
    customMetadata: { kind },
  });
}

export async function putObjectsParallel(
  bucket: R2Bucket,
  items: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }>,
  concurrency = 6,
): Promise<void> {
  if (items.length === 0) return;
  if (items.length <= concurrency) {
    await Promise.all(items.map((it) => putObjectPrehashed(bucket, it.kind, it.hash, it.data)));
    return;
  }
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      const it = items[i];
      await putObjectPrehashed(bucket, it.kind, it.hash, it.data);
    }
  });
  await Promise.all(workers);
}

export async function putObject(
  bucket: R2Bucket,
  kind: ObjectKind,
  data: Uint8Array,
): Promise<string> {
  const hash = await hashObject(kind, data);
  await putObjectPrehashed(bucket, kind, hash, data);
  return hash;
}

export function encodeTreeBytes(entries: TreeEntry[]): Uint8Array {
  const canonical = entries
    .map((e) => ({
      path: e.path,
      type: e.type || "file",
      size: e.size,
      mode: e.mode || DEFAULT_FILE_MODE,
      hash: e.hash,
      ...(e.linkTarget ? { linkTarget: e.linkTarget } : {}),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return encoder.encode(JSON.stringify(canonical));
}

export function encodeCommitBytes(commit: CommitObject): Uint8Array {
  const canonical: CommitObject = {
    tree: commit.tree,
    parents: commit.parents ?? [],
    author: commit.author,
    message: commit.message,
    createdAt: commit.createdAt,
  };
  return encoder.encode(JSON.stringify(canonical));
}

async function decompressZlib(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressed).then(() => writer.close());
  const out = new Uint8Array(await new Response(ds.readable).arrayBuffer());
  await writePromise;
  return out;
}

/**
 * Unpacks a legacy AWS S3 camelfsd object (`zlib.compress("<kind>\0<data>")`).
 * Allows direct cloud-to-cloud S3 -> R2 migration (Sippy / Super Slurper) without
 * re-uploading or decompressing 368k+ objects offline!
 */
export async function unpackLegacyS3Object(
  compressed: Uint8Array,
): Promise<{ kind: ObjectKind; data: Uint8Array }> {
  const raw = await decompressZlib(compressed);
  const sep = raw.indexOf(0);
  if (sep <= 0) {
    throw new ApiError(500, "internal", "corrupt legacy zlib-packed camelfs object header");
  }
  const kind = decoder.decode(raw.subarray(0, sep)) as ObjectKind;
  return { kind, data: raw.subarray(sep + 1) };
}

export async function getObject(
  bucket: R2Bucket,
  hash: string,
  expectedKind?: ObjectKind,
): Promise<{ kind: ObjectKind; data: Uint8Array }> {
  const obj = await bucket.get(objectKey(hash));
  if (!obj) {
    throw new ApiError(404, "not_found", `object ${hash} not found`);
  }
  const raw = new Uint8Array(await obj.arrayBuffer());
  const metaKind = obj.customMetadata?.kind as ObjectKind | undefined;
  let kind: ObjectKind;
  let data: Uint8Array;

  if (metaKind) {
    kind = metaKind;
    data = raw;
  } else if (raw.byteLength >= 2 && (raw[0] & 0x0f) === 0x08 && ((raw[0] << 8) | raw[1]) % 31 === 0) {
    // Legacy AWS S3 object copied directly via R2 Sippy / Super Slurper (zlib RFC 1950 header).
    try {
      const unpacked = await unpackLegacyS3Object(raw);
      kind = unpacked.kind;
      data = unpacked.data;
    } catch {
      kind = "blob";
      data = raw;
    }
  } else {
    kind = "blob";
    data = raw;
  }

  if (expectedKind && kind !== expectedKind) {
    throw new ApiError(500, "internal", `expected ${expectedKind} object for ${hash}, got ${kind}`);
  }
  return { kind, data };
}

export async function putTree(bucket: R2Bucket, entries: TreeEntry[]): Promise<string> {
  return putObject(bucket, "tree", encodeTreeBytes(entries));
}

export async function getTree(bucket: R2Bucket, hash: string): Promise<TreeEntry[]> {
  if (!hash) return [];
  const { data } = await getObject(bucket, hash, "tree");
  const parsed = JSON.parse(decoder.decode(data)) as TreeEntry[] | null;
  return Array.isArray(parsed) ? parsed : [];
}

export async function putCommit(bucket: R2Bucket, commit: CommitObject): Promise<string> {
  return putObject(bucket, "commit", encodeCommitBytes(commit));
}

export async function getCommit(bucket: R2Bucket, hash: string): Promise<CommitObject> {
  const { data } = await getObject(bucket, hash, "commit");
  const parsed = JSON.parse(decoder.decode(data)) as CommitObject;
  if (!Array.isArray(parsed.parents)) parsed.parents = [];
  return parsed;
}

export function normalizeRelPath(raw: string, allowEmpty: boolean): string {
  let s = raw.trim().replaceAll("\\", "/");
  if (s === "/workspace") s = "";
  else if (s.startsWith("/workspace/")) s = s.slice("/workspace/".length);
  s = s.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!s || s === ".") {
    if (allowEmpty) return "";
    throw new ApiError(400, "invalid_request", "path is required");
  }
  const parts: string[] = [];
  for (const part of s.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      throw new ApiError(400, "invalid_request", `invalid path traversal in "${raw}"`);
    }
    parts.push(part);
  }
  const joined = parts.join("/");
  if (!joined) {
    if (allowEmpty) return "";
    throw new ApiError(400, "invalid_request", "path is required");
  }
  return joined;
}

// Workspace deltas arrive from the daemon as base64 in JSON (tens of MB for a build output), so
// the decode must be native: the per-character atob loop took seconds of DO CPU on a 50 MB delta.
// `Buffer` is present under nodejs_compat; the loop is the fallback for runtimes without it.
type BufferCtor = {
  from(input: string | Uint8Array, encoding?: string): Uint8Array & { toString(encoding: string): string };
};
const nodeBuffer: BufferCtor | undefined = (globalThis as { Buffer?: BufferCtor }).Buffer;

export function base64ToBytes(b64: string): Uint8Array {
  if (nodeBuffer) {
    const buf = nodeBuffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (nodeBuffer) {
    return nodeBuffer.from(bytes).toString("base64");
  }
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function isBinary(data: Uint8Array): boolean {
  const check = Math.min(data.byteLength, 8000);
  for (let i = 0; i < check; i++) {
    if (data[i] === 0) return true;
  }
  return false;
}

export function buildReadResponse(
  commitHash: string,
  relPath: string,
  data: Uint8Array,
  mode: number,
  offset = 0,
  limit = 0,
): ReadResponse {
  const fullSize = data.byteLength;
  const bin = isBinary(data);
  const start = Math.min(Math.max(0, offset), fullSize);
  const end = limit > 0 && start + limit < fullSize ? start + limit : fullSize;
  const slice = data.subarray(start, end);
  return {
    commit: commitHash,
    path: relPath,
    size: fullSize,
    mode,
    binary: bin,
    content: bin ? null : decoder.decode(slice),
    base64: bin ? bytesToBase64(slice) : null,
  };
}

export function compileGlob(glob: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (".+^${}()|[]\\".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
    i += 1;
  }
  out += "$";
  return new RegExp(out);
}

export function filterListEntries(
  entries: TreeEntry[],
  normDir: string,
  recursive: boolean,
  glob?: string,
): TreeEntry[] {
  let globRe: RegExp | null = null;
  if (glob && glob.trim()) {
    try {
      globRe = compileGlob(glob.trim());
    } catch (err) {
      throw new ApiError(400, "invalid_request", `invalid glob "${glob}": ${String(err)}`);
    }
  }
  const matchesGlob = (p: string): boolean => {
    if (!globRe) return true;
    if (globRe.test(p)) return true;
    if (normDir && p.startsWith(`${normDir}/`)) {
      return globRe.test(p.slice(normDir.length + 1));
    }
    return false;
  };

  if (normDir) {
    const exact = entries.find((e) => e.path === normDir && e.type !== "dir");
    if (exact) return matchesGlob(exact.path) ? [exact] : [];
  }

  const prefix = normDir ? `${normDir}/` : "";
  if (recursive) {
    return entries
      .filter((e) => (!prefix || e.path.startsWith(prefix)) && e.type !== "dir" && matchesGlob(e.path))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  const seenDirs = new Set<string>();
  const out: TreeEntry[] = [];
  for (const ent of entries) {
    if (prefix && !ent.path.startsWith(prefix)) continue;
    const rel = ent.path.slice(prefix.length);
    if (!rel) continue;
    const slash = rel.indexOf("/");
    if (slash >= 0) {
      const dirPath = prefix + rel.slice(0, slash);
      if (!seenDirs.has(dirPath)) {
        seenDirs.add(dirPath);
        if (matchesGlob(dirPath)) {
          out.push({ path: dirPath, type: "dir", size: 0, mode: EXEC_FILE_MODE, hash: "" });
        }
      }
    } else if (ent.type === "dir") {
      if (!seenDirs.has(ent.path)) {
        seenDirs.add(ent.path);
        if (matchesGlob(ent.path)) out.push(ent);
      }
    } else if (matchesGlob(ent.path)) {
      out.push(ent);
    }
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

export function grepTextLines(
  re: RegExp,
  filePath: string,
  data: Uint8Array,
  maxMatches: number,
  out: GrepMatch[],
): boolean {
  if (isBinary(data)) return false;
  const text = decoder.decode(data);
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "" && text.endsWith("\n")) {
    lines.pop();
  }
  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    const m = re.exec(clean);
    if (m) {
      out.push({
        path: filePath,
        line: i + 1,
        column: m.index + 1,
        text: clean,
      });
      if (out.length >= maxMatches) return true;
    }
  }
  return false;
}

/**
 * A VM id names its lineage and a suffix that says where its container is, so every daemon call finds it without a
 * lookup: a warm-pool slot (`p<16 hex>`, see container-do.ts), a cold-booted container's own Durable Object id
 * (`u<64 hex>`, from `newUniqueId()`), or 16 random hex (a container DO named after the VM id; older VMs, and lineages
 * whose id would make the VM id longer than the daemon accepts).
 */
export function encodeVmId(lineage: string, poolSlot?: string, containerId?: string): string {
  const bytes = encoder.encode(lineage);
  let b64 = "";
  for (const b of bytes) b64 += String.fromCharCode(b);
  const linB64 = btoa(b64).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (poolSlot !== undefined) {
    if (!POOL_SLOT_RE.test(poolSlot)) throw new Error("invalid warm pool slot");
    return `vm_${linB64}_p${poolSlot}`;
  }
  if (containerId !== undefined) {
    if (!CONTAINER_ID_RE.test(containerId)) throw new Error("invalid container id");
    return `vm_${linB64}_u${containerId}`;
  }
  return `vm_${linB64}_${randomHex16()}`;
}

/** The longest VM id camelfs-cf-containerd accepts (`isValidVMID`). */
export const VM_ID_MAX_LENGTH = 128;
const CONTAINER_ID_RE = /^[0-9a-f]{64}$/;

/**
 * A cold boot's VM id on a container Durable Object made with `newUniqueId()`. The first call to an `idFromName` object
 * waits for a global check that no such object exists (360-940 ms on the pilot, longer than the container start); a
 * unique id needs none. Null when the VM id would be too long for the daemon; the boot then names its container DO.
 */
export function encodeVmIdOnUniqueContainer(lineage: string, ns: Pick<DurableObjectNamespace, "newUniqueId"> | undefined): string | null {
  if (!ns) return null;
  const vmId = encodeVmId(lineage, undefined, ns.newUniqueId().toString());
  return vmId.length <= VM_ID_MAX_LENGTH ? vmId : null;
}

/** The Durable Object id of a VM's own container (`u<64 hex>` suffix), or null. */
export function vmContainerObjectId(vmId: string): string | null {
  const suffix = vmId.slice(vmId.lastIndexOf("_") + 1);
  return suffix.length === 65 && suffix[0] === "u" && CONTAINER_ID_RE.test(suffix.slice(1)) ? suffix.slice(1) : null;
}

/** The CamelfsContainerDO that runs a VM: its own unique-id object, else the one named `containerKeyForVm`. */
export function containerObjectIdForVm(ns: Pick<DurableObjectNamespace, "idFromName" | "idFromString">, vmId: string): DurableObjectId {
  const id = vmContainerObjectId(vmId);
  return id ? ns.idFromString(id) : ns.idFromName(containerKeyForVm(vmId));
}

const POOL_SLOT_RE = /^[0-9a-f]{16}$/;

export function randomHex16(): string {
  const rand = new Uint8Array(8);
  crypto.getRandomValues(rand);
  return Array.from(rand, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The container name of a warm-pool slot. Never a VM id: it has no lineage. */
export function poolContainerKey(slot: string): string {
  return `pool-${slot}`;
}

/** The pool slot a VM was booted on, or null for a VM that cold-started its own container. */
export function vmPoolSlot(vmId: string): string | null {
  const suffix = vmId.slice(vmId.lastIndexOf("_") + 1);
  return suffix.length === 17 && suffix[0] === "p" && POOL_SLOT_RE.test(suffix.slice(1)) ? suffix.slice(1) : null;
}

/** The CamelfsContainerDO name that runs a VM: its pool slot's container, else the VM id itself (cold boot). */
export function containerKeyForVm(vmId: string): string {
  const slot = vmPoolSlot(vmId);
  return slot ? poolContainerKey(slot) : vmId;
}

export function decodeVmLineage(vmId: string): string | null {
  if (!vmId.startsWith("vm_")) return null;
  const rest = vmId.slice(3);
  const sep = rest.lastIndexOf("_");
  if (sep <= 0) return null;
  const b64url = rest.slice(0, sep);
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4);
  try {
    const raw = atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}
