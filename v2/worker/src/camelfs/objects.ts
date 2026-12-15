import { createHash } from "node:crypto";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { ApiError } from "../types.ts";

export type ObjectKind = "blob" | "tree" | "commit";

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
  return createHash("sha256").update(`${kind} ${data.byteLength}\0`).update(data).digest("hex");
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

/** Multipart part size of storeVerifiedBlob: R2 wants equal parts of at least 5 MiB but the last. */
export const VERIFIED_BLOB_PART_BYTES = 8 * 1024 * 1024;

/**
 * Chunk indexes (ranged reads, camelfsd `cfcontainer/ranged.go`). A blob of at least CHUNK_INDEX_MIN_BYTES gets a
 * small JSON object next to it, `chunks/v1/<hash>`: the SHA-256 of each `chunkBytes` slice of its bytes. A daemon
 * then reads a large lower-layer file in ranges and checks each range against its chunk hash, instead of fetching the
 * whole object (up to 512 MiB) before the first read is answered. An index is written only by this Worker, and only
 * after the whole object's bytes were hashed and matched its object hash (storeVerifiedBlob, or a full read through
 * chunkIndexingStream), so it is as trustworthy as the hash a tree names; it is content-addressed like the object and
 * never changes. An object without an index (written before indexes, or below the size) is read whole, as before.
 */
export const CHUNK_INDEX_MIN_BYTES = 16 * 1024 * 1024;
export const CHUNK_INDEX_CHUNK_BYTES = VERIFIED_BLOB_PART_BYTES;

export interface ChunkIndex {
  v: 1;
  hash: string;
  size: number;
  chunkBytes: number;
  /** Lowercase hex SHA-256 of each slice [i*chunkBytes, min(size, (i+1)*chunkBytes)). */
  chunks: string[];
}

export function chunkIndexKey(hash: string): string {
  return `chunks/v1/${hash.slice(0, 2)}/${hash}`;
}

const toHex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

/** Stores a chunk index. Never throws: an index is an optimisation, and a reader without one reads the blob whole. */
export async function putChunkIndex(bucket: R2Bucket, index: ChunkIndex): Promise<boolean> {
  try {
    await bucket.put(chunkIndexKey(index.hash), JSON.stringify(index), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { kind: "chunk-index" },
    });
    return true;
  } catch (err) {
    console.warn(JSON.stringify({ event: "camelfs_chunk_index_put_failed", hash: index.hash, error: String((err as Error)?.message ?? err).slice(0, 300) }));
    return false;
  }
}

/**
 * Passes a blob's bytes through unchanged while hashing them whole and per chunk; at the end, when they were exactly
 * `size` bytes hashing to `hash`, calls `onIndex` with the blob's chunk index. A stream cut short, or bytes that do not
 * verify, produce no index. Backpressure is the reader's: nothing is buffered beyond the chunk in hand.
 */
export function chunkIndexingStream(
  hash: string,
  size: number,
  onIndex: (index: ChunkIndex) => void,
  chunkBytes = CHUNK_INDEX_CHUNK_BYTES,
): TransformStream<Uint8Array, Uint8Array> {
  const whole = new crypto.DigestStream("SHA-256");
  const wholeW = whole.getWriter();
  let cur: typeof whole | null = null;
  let curW: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let curN = 0;
  let total = 0;
  const digests: Array<Promise<ArrayBuffer>> = [];
  let ready = wholeW.write(encoder.encode(`blob ${size}\0`));
  const endChunk = async () => {
    if (!cur || !curW) return;
    await curW.close();
    digests.push(cur.digest);
    cur = null;
    curW = null;
    curN = 0;
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      await ready;
      ready = wholeW.write(chunk);
      for (let off = 0; off < chunk.byteLength;) {
        if (!cur) {
          cur = new crypto.DigestStream("SHA-256");
          curW = cur.getWriter();
        }
        const take = Math.min(chunkBytes - curN, chunk.byteLength - off);
        await curW!.write(chunk.subarray(off, off + take));
        curN += take;
        off += take;
        if (curN === chunkBytes) await endChunk();
      }
      total += chunk.byteLength;
      controller.enqueue(chunk);
    },
    async flush() {
      try {
        if (curN > 0) await endChunk();
        await ready;
        await wholeW.close();
        if (total !== size || toHex(await whole.digest) !== hash) return;
        onIndex({ v: 1, hash, size, chunkBytes, chunks: (await Promise.all(digests)).map(toHex) });
      } catch {
        // No index: the next reader of this blob reads it whole, as before.
      }
    },
  });
}

/**
 * Stores an untrusted upload under the object hash it claims, only when its bytes are `size` bytes that hash to it
 * (`sha256("blob <size>\0" + bytes)`). Objects live under `objects/<hash>` in a bucket every lineage shares and are
 * never overwritten, so a caller's word for the hash is never enough: the bytes are hashed as they stream in. Up to
 * one part they are put once verified; larger, they go up as a multipart upload that is completed only after the
 * whole stream verified and aborted otherwise, so no reader ever sees an object under a hash it does not have. An
 * object already there is kept and the body is not read, unless `proveExisting` asks for the bytes to be verified anyway
 * (nothing is written then). Throws ApiError 422 `blob_mismatch` on wrong bytes or size.
 */
export async function storeVerifiedBlob(
  bucket: R2Bucket,
  hash: string,
  size: number,
  body: ReadableStream<Uint8Array>,
  partBytes = VERIFIED_BLOB_PART_BYTES,
  opts: { proveExisting?: boolean } = {},
): Promise<"stored" | "exists"> {
  if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(size) || size < 0) {
    await body.cancel().catch(() => {});
    throw new ApiError(400, "invalid_request", "an upload names a 64-hex object hash and its size");
  }
  const key = objectKey(hash);
  const existing = await bucket.head(key);
  if (existing && !opts.proveExisting) {
    await body.cancel().catch(() => {});
    return "exists";
  }
  const digest = new crypto.DigestStream("SHA-256");
  const hashed = digest.getWriter();
  await hashed.write(encoder.encode(`blob ${size}\0`));
  const mismatch = (why: string) => new ApiError(422, "blob_mismatch", why);
  // Fills `part` from the stream; returns how many bytes it holds (fewer than its length only at the end).
  const reader = body.getReader();
  let pending: Uint8Array | null = null;
  let received = 0;
  const fill = async (part: Uint8Array): Promise<number> => {
    let n = 0;
    while (n < part.byteLength) {
      if (!pending || pending.byteLength === 0) {
        const { done, value } = await reader.read();
        if (done) break;
        pending = value;
      }
      const take = Math.min(pending.byteLength, part.byteLength - n);
      part.set(pending.subarray(0, take), n);
      pending = pending.subarray(take);
      n += take;
    }
    received += n;
    if (received > size) throw mismatch(`the upload is longer than ${size} bytes`);
    return n;
  };
  const verify = async (alreadyEof = false) => {
    // One byte past the end proves the stream is over (a longer body is refused, never truncated).
    if ((!alreadyEof && (await fill(new Uint8Array(1))) !== 0) || received !== size) {
      throw mismatch(`the upload has ${received} bytes, not ${size}`);
    }
    await hashed.close();
    const got = toHex(await digest.digest);
    if (got !== hash) throw mismatch(`the upload hashes to ${got}, not ${hash}`);
  };
  try {
    if (existing) {
      // `proveExisting`: the object is already stored (perhaps by another tenant: the bucket is shared), so nothing is
      // written, but the caller still proves it holds these exact bytes. Only then may its lineage name the hash
      // (repo blob uploads); a hash alone never grants access to someone else's content.
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > size) throw mismatch(`the upload is longer than ${size} bytes`);
        if (value.byteLength > 0) await hashed.write(value);
      }
      await verify(true);
      return "exists";
    }
    if (size <= partBytes) {
      const data = new Uint8Array(size);
      const n = await fill(data);
      await hashed.write(data.subarray(0, n));
      await verify();
      await bucket.put(key, data, { customMetadata: { kind: "blob" } });
      return "stored";
    }
    const upload = await bucket.createMultipartUpload(key, { customMetadata: { kind: "blob" } });
    // Each part is one chunk of the blob's chunk index (ranged reads), hashed as it passes.
    const indexed = size >= CHUNK_INDEX_MIN_BYTES;
    const chunks: Array<Promise<ArrayBuffer>> = [];
    try {
      const parts: R2UploadedPart[] = [];
      for (let number = 1; received < size; number++) {
        const part = new Uint8Array(Math.min(partBytes, size - received));
        const n = await fill(part);
        if (n === 0) break;
        const bytes = n === part.byteLength ? part : part.subarray(0, n);
        await hashed.write(bytes);
        if (indexed) chunks.push(crypto.subtle.digest("SHA-256", bytes));
        parts.push(await upload.uploadPart(number, bytes));
      }
      await verify();
      await upload.complete(parts);
      // Written only now that the whole object verified and is stored.
      if (indexed) await putChunkIndex(bucket, { v: 1, hash, size, chunkBytes: partBytes, chunks: (await Promise.all(chunks)).map(toHex) });
      return "stored";
    } catch (err) {
      await upload.abort().catch(() => {});
      throw err;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Parts of one verified upload in flight at once (the daemon's window). A part is answered only once it is hashed and
 * put, so no part is ever more than this far past the last one hashed, and an upload holds at most this many parts
 * (PART_UPLOAD_IN_FLIGHT × partBytes, 32 MiB) in memory; the container DO runs one part upload at a time.
 */
export const PART_UPLOAD_IN_FLIGHT = 4;

/**
 * One untrusted upload of `size` bytes claimed to hash to `hash`, sent as concurrent parts of `partBytes` (all but
 * the last). One stream through the container's outbound interception carries about 12 MB/s (prod, 2026-12-09: a
 * 256 MiB file took 20.8 s to check in); parts in parallel carry several times that. The trust model is
 * storeVerifiedBlob's: each part goes to R2 as a part of a multipart upload as soon as it arrived, but the whole
 * object's hash is taken over the parts in order (a part that arrives early waits, held in memory, for the ones
 * before it), and the upload is completed, making the object visible under `hash`, only after every byte was hashed
 * and matched; otherwise it is aborted. Any failure fails the whole upload (the caller then sends the file whole):
 * the readers of parts in flight are cancelled, waiting parts are woken and refused, and the R2 upload is aborted
 * once the part puts in flight settled (`closed`).
 */
export class VerifiedPartUpload {
  readonly parts: number;
  readonly hash: string;
  readonly size: number;
  readonly partBytes: number;
  private readonly bucket: R2Bucket;
  private readonly upload: R2MultipartUpload;
  private hashedThrough = 0; // parts 1..hashedThrough are hashed
  private readonly turns = new Map<number, () => void>();
  private readonly digest = new crypto.DigestStream("SHA-256");
  private readonly hasher = this.digest.getWriter();
  private readonly uploaded = new Map<number, R2UploadedPart>();
  private readonly puts = new Set<Promise<unknown>>();
  private readonly readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  private readonly chunkHashes: string[] = [];
  private readonly seen = new Set<number>();
  private active = 0;
  private failed: Error | null = null;
  private aborting: Promise<void> | null = null;
  private completing = false;
  /** The running complete(): an abort meanwhile waits for it (it either stores the object or aborts it itself). */
  private completion: Promise<"stored"> | null = null;
  private done = false;

  private constructor(bucket: R2Bucket, hash: string, size: number, partBytes: number, upload: R2MultipartUpload) {
    this.bucket = bucket;
    this.hash = hash;
    this.size = size;
    this.partBytes = partBytes;
    this.upload = upload;
    this.parts = Math.ceil(size / partBytes);
    // A failed upload aborts the hasher, which rejects the digest nobody awaits then (workerd DigestStream): handled.
    this.digest.digest.catch(() => {});
  }

  /** "exists": the object is stored already (nothing to send). Sizes of one part or less are a whole put's. */
  static async begin(bucket: R2Bucket, hash: string, size: number, partBytes = VERIFIED_BLOB_PART_BYTES): Promise<VerifiedPartUpload | "exists"> {
    if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(size) || size <= partBytes || partBytes < 1) {
      throw new ApiError(400, "invalid_request", `a part upload names a 64-hex object hash and a size over ${partBytes} bytes`);
    }
    if (Math.ceil(size / partBytes) > 10_000) throw new ApiError(400, "invalid_request", "too many parts");
    if (await bucket.head(objectKey(hash))) return "exists";
    const upload = await bucket.createMultipartUpload(objectKey(hash), { customMetadata: { kind: "blob" } });
    const u = new VerifiedPartUpload(bucket, hash, size, partBytes, upload);
    await u.hasher.write(encoder.encode(`blob ${size}\0`));
    return u;
  }

  /** Bytes part `n` (1-based) must hold. */
  partLength(n: number): number {
    return n < this.parts ? this.partBytes : this.size - (this.parts - 1) * this.partBytes;
  }

  get failure(): Error | null {
    return this.failed;
  }

  /**
   * Receives part `n`: exactly partLength(n) bytes, read whole, put to R2, and hashed in its turn. Resolves once both
   * are done. A part outside the window (more than PART_UPLOAD_IN_FLIGHT past the last hashed, or more parts in flight
   * than that), sent twice, of the wrong length, or arriving after a failure fails the upload (ApiError 409 / 422).
   */
  async part(n: number, body: ReadableStream<Uint8Array>): Promise<void> {
    if (this.failed || this.done || this.completing) {
      await body.cancel().catch(() => {});
      throw new ApiError(409, "upload_failed", this.failed ? `the upload failed: ${this.failed.message}` : "the upload is complete");
    }
    if (!Number.isSafeInteger(n) || n < 1 || n > this.parts || this.seen.has(n) ||
        n > this.hashedThrough + PART_UPLOAD_IN_FLIGHT || this.active >= PART_UPLOAD_IN_FLIGHT) {
      await body.cancel().catch(() => {});
      throw this.fail(new ApiError(409, "upload_part_refused", `part ${n} of ${this.parts} is outside the window or sent twice`));
    }
    this.seen.add(n);
    this.active++;
    try {
      const want = this.partLength(n);
      const reader = body.getReader();
      this.readers.add(reader);
      let data: Uint8Array | null;
      try {
        data = await readExactly(reader, want);
      } finally {
        this.readers.delete(reader);
      }
      if (this.failed) throw this.failed; // failed (and its readers cancelled) while this part was arriving
      if (!data) throw new ApiError(422, "blob_mismatch", `part ${n} is not ${want} bytes`);
      const chunkDigest =
        this.size >= CHUNK_INDEX_MIN_BYTES && this.partBytes === CHUNK_INDEX_CHUNK_BYTES
          ? crypto.subtle.digest("SHA-256", data)
          : null;
      const put = this.upload.uploadPart(n, data);
      const tracked = put.then(() => {}, () => {});
      this.puts.add(tracked);
      void tracked.then(() => this.puts.delete(tracked));
      if (n > this.hashedThrough + 1) await new Promise<void>((resolve) => this.turns.set(n, resolve));
      if (this.failed) throw this.failed;
      await this.hasher.write(data);
      if (chunkDigest) this.chunkHashes[n - 1] = toHex(await chunkDigest);
      this.hashedThrough = n;
      const next = this.turns.get(n + 1);
      if (next) { this.turns.delete(n + 1); next(); }
      this.uploaded.set(n, await put);
    } catch (err) {
      throw this.fail(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.active--;
    }
  }

  /**
   * Completes the upload when every part arrived and the bytes hash to `hash`; aborts it otherwise (422). Once only:
   * a second call while it runs or after it is refused (409).
   */
  async complete(): Promise<"stored"> {
    if (this.failed) throw this.failed;
    if (this.completing || this.done) throw new ApiError(409, "upload_failed", "the upload is completing or complete");
    if (this.uploaded.size !== this.parts || this.hashedThrough !== this.parts || this.active > 0) {
      throw this.fail(new ApiError(422, "blob_mismatch", `the upload has ${this.uploaded.size} of ${this.parts} parts`));
    }
    this.completing = true;
    const completion = this.finish();
    this.completion = completion;
    return completion;
  }

  private async finish(): Promise<"stored"> {
    let got: string;
    try {
      await this.hasher.close();
      got = toHex(await this.digest.digest);
    } catch (err) {
      throw this.fail(err instanceof Error ? err : new Error(String(err)));
    }
    if (got !== this.hash) throw this.fail(new ApiError(422, "blob_mismatch", `the upload hashes to ${got}, not ${this.hash}`));
    if (this.failed) throw this.failed; // aborted while it hashed
    try {
      await this.upload.complete([...this.uploaded.keys()].sort((a, b) => a - b).map((n) => this.uploaded.get(n)!));
    } catch (err) {
      throw this.fail(err instanceof Error ? err : new Error(String(err)));
    }
    this.done = true;
    // Written only now that the whole object verified and is stored.
    if (this.chunkHashes.length === this.parts) {
      await putChunkIndex(this.bucket, { v: 1, hash: this.hash, size: this.size, chunkBytes: this.partBytes, chunks: this.chunkHashes });
    }
    return "stored";
  }

  /** Fails the upload (when not complete) and resolves once its R2 multipart upload is aborted. Idempotent. */
  abort(why = "aborted"): Promise<void> {
    if (this.completion) return this.completion.then(() => {}, () => this.closed());
    if (!this.done) this.fail(new ApiError(409, "upload_failed", why));
    return this.closed();
  }

  /** Settles once a failed upload's R2 upload is aborted (at once for one that did not fail). */
  closed(): Promise<void> {
    return this.aborting ?? Promise.resolve();
  }

  private fail(err: Error): Error {
    if (!this.failed && !this.done) {
      this.failed = err;
      for (const r of this.readers) r.cancel(err).catch(() => {});
      for (const resolve of this.turns.values()) resolve();
      this.turns.clear();
      this.hasher.abort(err).catch(() => {});
      // Abort after the part puts in flight settled, so none lands after the abort.
      this.aborting = Promise.allSettled([...this.puts]).then(() => this.upload.abort()).then(() => {}, (e) => {
        console.warn(JSON.stringify({ event: "camelfs_part_upload_abort_failed", hash: this.hash, error: String((e as Error)?.message ?? e).slice(0, 300) }));
      });
    }
    // The first failure is the upload's answer (a later part's read error after its reader was cancelled is not).
    return this.failed ?? err;
  }
}

/** Reads exactly `length` bytes into one buffer; null when the stream holds fewer or more. Releases the reader. */
async function readExactly(reader: ReadableStreamDefaultReader<Uint8Array>, length: number): Promise<Uint8Array | null> {
  let out: Uint8Array | null = null; // allocated on the first bytes, not before
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return n === length ? (out ?? new Uint8Array(0)) : null;
      if (value.byteLength > length - n) return null;
      out ??= new Uint8Array(length);
      out.set(value, n);
      n += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function putObjectsParallel(
  bucket: R2Bucket,
  items: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }>,
  concurrency = 6,
): Promise<void> {
  await mapWithConcurrency(items, concurrency, (it) => putObjectPrehashed(bucket, it.kind, it.hash, it.data));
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

export async function getTree(bucket: R2Bucket, hash: string): Promise<TreeEntry[]> {
  if (!hash) return [];
  const { data } = await getObject(bucket, hash, "tree");
  const parsed = JSON.parse(decoder.decode(data)) as TreeEntry[] | null;
  return Array.isArray(parsed) ? parsed : [];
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

/**
 * A workspace path reported by the daemon, kept exactly as the sandbox named it. normalizeRelPath respells user input
 * (trims, turns `\` into `/`, drops empty and `.` segments); applied to a file the sandbox created, that would store it
 * under another file's path. A name the repo cannot hold byte for byte is refused instead.
 */
export function exactWorkspacePath(raw: string): string {
  let norm: string | null;
  try {
    norm = normalizeRelPath(raw, false);
  } catch {
    norm = null;
  }
  if (norm !== raw) {
    throw new ApiError(
      422,
      "workspace_path_unrepresentable",
      `the workspace path ${JSON.stringify(raw)} cannot be stored in the repository under that exact name ` +
        `(leading or trailing spaces, a backslash, or an empty, "." or ".." segment); rename or remove it`,
    );
  }
  return raw;
}

// Workspace deltas arrive from the daemon as base64 in JSON (tens of MB for a build output), so
// the decode must be native: the per-character atob loop took seconds of DO CPU on a 50 MB delta.
// `Buffer` is present under nodejs_compat; the loop is the fallback for runtimes without it.
type BufferCtor = {
  from(input: string | Uint8Array | ArrayBufferLike, encodingOrOffset?: string | number, length?: number): Uint8Array & { toString(encoding: string): string };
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
    return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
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

/**
 * Paths per `CamelfsLineageDO.readMany` call. Each may be one R2 read inside the Lineage's invocation, so a call stays
 * far below the per-invocation subrequest limit (1,000); callers split larger reads into batches.
 */
export const READ_MANY_MAX_PATHS = 100;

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

// Go's regexp accepts leading (?i), (?m) and (?s) directly. JS needs the flags separately.
function grepParts(pattern: string) {
  const prefix = /^(?:\(\?[ims]+\))+/.exec(pattern)?.[0] ?? "";
  const flags = [...new Set(prefix.replace(/[^ims]/g, ""))].join("");
  return { prefix, flags, source: pattern.slice(prefix.length) };
}

function literalGrep(source: string, error: Error) {
  return {
    escaped: source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    warning: `pattern is not a valid regex (${error.message}); searched literally`,
  };
}

export function compileGrepPattern(pattern: string): { re: RegExp; warning?: string } {
  const { flags, source } = grepParts(pattern);
  try {
    return { re: new RegExp(source, flags) };
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    const { escaped, warning } = literalGrep(source, err);
    return { re: new RegExp(escaped, flags), warning };
  }
}

// Live workspaces and the HTTP backend use Go's regex dialect. Let that engine decide which patterns are valid.
export async function grepWithDaemon<T extends { matches: GrepMatch[]; warning?: string }>(
  pattern: string,
  search: (pattern: string) => Promise<T>,
): Promise<T & { warning?: string }> {
  try {
    return await search(pattern);
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== "invalid_request" || !err.message.startsWith("invalid regex pattern:")) throw err;
    const { prefix, source } = grepParts(pattern);
    const { escaped, warning } = literalGrep(source, err);
    return { ...(await search(prefix + escaped)), warning };
  }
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
  const len = text.length;
  for (let pos = 0, lineNo = 1; ; lineNo++) {
    const nl = text.indexOf("\n", pos);
    const rawEnd = nl === -1 ? len : nl;
    const lineEnd = rawEnd > pos && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const clean = text.slice(pos, lineEnd);
    const m = re.exec(clean);
    if (m) {
      out.push({
        path: filePath,
        line: lineNo,
        column: m.index + 1,
        text: clean,
      });
      if (out.length >= maxMatches) return true;
    }
    if (nl === -1 || nl + 1 >= len) break;
    pos = nl + 1;
  }
  return false;
}

/** A VM id names its lineage and a random suffix. Its CamelfsContainerDO is named by the VM id itself. */
export function encodeVmId(lineage: string): string {
  const bytes = encoder.encode(lineage);
  let b64 = "";
  for (const b of bytes) b64 += String.fromCharCode(b);
  const linB64 = btoa(b64).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const rand = crypto.getRandomValues(new Uint8Array(8));
  return `vm_${linB64}_${Array.from(rand, (x) => x.toString(16).padStart(2, "0")).join("")}`;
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
