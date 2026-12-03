/**
 * A small R2 bucket for runtimes without one (plain workerd). Objects live in one SQLite Durable
 * Object per bucket, in 1 MiB chunks, so they persist wherever workerd keeps DO storage
 * (`durableObjectStorage = (localDisk = ...)`).
 *
 * It implements the subset of `R2Bucket` the camelRun Worker calls: get, head, put, delete and list
 * (prefix, cursor, limit, delimiter). Conditional and ranged requests, multipart uploads and checksum
 * options are not implemented and throw, rather than being ignored.
 */
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../worker/src/effect/do-sqlite.ts";

const CHUNK_BYTES = 1 << 20;

type StoredMeta = {
  key: string;
  size: number;
  etag: string;
  version: string;
  uploaded: number;
  httpMetadata: R2HTTPMetadata;
  customMetadata: Record<string, string>;
};

const ObjectRow = Schema.Struct({
  key: Schema.String,
  size: Schema.Number,
  etag: Schema.String,
  version: Schema.String,
  uploaded: Schema.Number,
  http_metadata: Schema.String,
  custom_metadata: Schema.String,
});
const decodeHttpMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const decodeCustomMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

function rowMeta(row: typeof ObjectRow.Type): StoredMeta {
  return {
    key: row.key,
    size: row.size,
    etag: row.etag,
    version: row.version,
    uploaded: row.uploaded,
    httpMetadata: decodeHttpMetadata(row.http_metadata) as R2HTTPMetadata,
    customMetadata: decodeCustomMetadata(row.custom_metadata),
  };
}

export class R2ShimDO extends DurableObject<Record<string, unknown>> {
  readonly #db;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.#db = Effect.runSync(Effect.provide(DoSqlite, DoSqlite.fromStorage(ctx.storage)));
    Effect.runSync(this.#db.exec(`CREATE TABLE IF NOT EXISTS r2_objects(
      key TEXT PRIMARY KEY, size INTEGER NOT NULL, etag TEXT NOT NULL, version TEXT NOT NULL,
      uploaded INTEGER NOT NULL, http_metadata TEXT NOT NULL, custom_metadata TEXT NOT NULL)`));
    Effect.runSync(this.#db.exec(`CREATE TABLE IF NOT EXISTS r2_chunks(
      key TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(key, idx))`));
  }

  head(key: string): StoredMeta | null {
    const [row] = Effect.runSync(this.#db.queryDecoded(ObjectRow, "SELECT * FROM r2_objects WHERE key = ?", key));
    return row ? rowMeta(row) : null;
  }

  get(key: string): { meta: StoredMeta; bytes: ArrayBuffer } | null {
    const meta = this.head(key);
    if (!meta) return null;
    const out = new Uint8Array(meta.size);
    const offset = Effect.runSync(this.#db.transactionSync((sql) => {
      let offset = 0;
      for (const chunk of sql.exec<{ data: ArrayBuffer }>(
        "SELECT data FROM r2_chunks WHERE key = ? ORDER BY idx", key,
      )) {
        out.set(new Uint8Array(chunk.data), offset);
        offset += chunk.data.byteLength;
      }
      return offset;
    }));
    if (offset !== meta.size) throw new Error(`R2 shim object "${key}" is truncated (${offset}/${meta.size} bytes)`);
    return { meta, bytes: out.buffer };
  }

  put(meta: Omit<StoredMeta, "size" | "version" | "uploaded">, bytes: ArrayBuffer): StoredMeta {
    const stored: StoredMeta = {
      ...meta,
      size: bytes.byteLength,
      version: crypto.randomUUID().replaceAll("-", ""),
      uploaded: Date.now(),
    };
    Effect.runSync(this.#db.transactionSync((sql) => {
      sql.exec("DELETE FROM r2_chunks WHERE key = ?", meta.key);
      for (let i = 0, idx = 0; i < bytes.byteLength || idx === 0; i += CHUNK_BYTES, idx++) {
        sql.exec("INSERT INTO r2_chunks(key, idx, data) VALUES(?, ?, ?)", meta.key, idx, bytes.slice(i, i + CHUNK_BYTES));
      }
      sql.exec(
        "INSERT OR REPLACE INTO r2_objects(key, size, etag, version, uploaded, http_metadata, custom_metadata) VALUES(?,?,?,?,?,?,?)",
        stored.key, stored.size, stored.etag, stored.version, stored.uploaded,
        JSON.stringify(stored.httpMetadata), JSON.stringify(stored.customMetadata),
      );
    }));
    return stored;
  }

  delete(keys: string[]): void {
    Effect.runSync(this.#db.transactionSync((sql) => {
      for (const key of keys) {
        sql.exec("DELETE FROM r2_chunks WHERE key = ?", key);
        sql.exec("DELETE FROM r2_objects WHERE key = ?", key);
      }
    }));
  }

  list(opts: { prefix: string; cursor: string; limit: number; delimiter?: string }): {
    objects: StoredMeta[];
    delimitedPrefixes: string[];
    truncated: boolean;
    cursor?: string;
  } {
    return Effect.runSync(this.#list(opts));
  }

  readonly #list = Effect.fn("R2ShimDO.list")(function*(this: R2ShimDO, opts: Parameters<R2ShimDO["list"]>[0]) {
    const objects: StoredMeta[] = [];
    const prefixes = new Set<string>();
    let after = opts.cursor;
    let truncated = false;
    // The cursor is the last key returned; keys sort as SQLite TEXT (bytewise UTF-8), as R2 does.
    for (;;) {
      const rows = yield* this.#db.queryDecoded(ObjectRow,
        "SELECT * FROM r2_objects WHERE key > ? AND substr(key, 1, ?) = ? ORDER BY key LIMIT ?",
        after, opts.prefix.length, opts.prefix, opts.limit + 1,
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        if (objects.length + prefixes.size >= opts.limit) { truncated = true; break; }
        after = row.key;
        const rest = row.key.slice(opts.prefix.length);
        const cut = opts.delimiter ? rest.indexOf(opts.delimiter) : -1;
        if (cut >= 0) prefixes.add(opts.prefix + rest.slice(0, cut + opts.delimiter!.length));
        else objects.push(rowMeta(row));
      }
      if (truncated || rows.length <= opts.limit) break;
    }
    return { objects, delimitedPrefixes: [...prefixes], truncated, ...(truncated ? { cursor: after } : {}) };
  });
}

function httpMetadataFrom(input: R2HTTPMetadata | Headers | undefined): R2HTTPMetadata {
  if (!input) return {};
  if (!(input instanceof Headers)) {
    const out: R2HTTPMetadata = { ...input };
    if (out.cacheExpiry instanceof Date) out.cacheExpiry = out.cacheExpiry.toISOString() as unknown as Date;
    return out;
  }
  const pick = (name: string) => input.get(name) ?? undefined;
  const out: R2HTTPMetadata = {
    contentType: pick("content-type"),
    contentLanguage: pick("content-language"),
    contentDisposition: pick("content-disposition"),
    contentEncoding: pick("content-encoding"),
    cacheControl: pick("cache-control"),
  };
  for (const k of Object.keys(out) as Array<keyof R2HTTPMetadata>) if (out[k] === undefined) delete out[k];
  return out;
}

class ShimObject {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly uploaded: Date;
  readonly httpMetadata: R2HTTPMetadata;
  readonly customMetadata: Record<string, string>;
  readonly checksums = { toJSON: () => ({}) } as R2Checksums;
  readonly storageClass = "Standard";
  constructor(meta: StoredMeta) {
    this.key = meta.key;
    this.version = meta.version;
    this.size = meta.size;
    this.etag = meta.etag;
    this.httpEtag = `"${meta.etag}"`;
    this.uploaded = new Date(meta.uploaded);
    this.httpMetadata = meta.httpMetadata;
    this.customMetadata = meta.customMetadata;
  }
  writeHttpMetadata(headers: Headers): void {
    const m = this.httpMetadata;
    if (m.contentType) headers.set("content-type", m.contentType);
    if (m.contentLanguage) headers.set("content-language", m.contentLanguage);
    if (m.contentDisposition) headers.set("content-disposition", m.contentDisposition);
    if (m.contentEncoding) headers.set("content-encoding", m.contentEncoding);
    if (m.cacheControl) headers.set("cache-control", m.cacheControl);
    if (m.cacheExpiry) headers.set("expires", new Date(m.cacheExpiry).toUTCString());
  }
}

class ShimObjectBody extends ShimObject {
  private readonly bytes: ArrayBuffer;
  private used = false;
  constructor(meta: StoredMeta, bytes: ArrayBuffer) {
    super(meta);
    this.bytes = bytes;
  }
  get body(): ReadableStream {
    this.used = true;
    return new Blob([this.bytes]).stream();
  }
  get bodyUsed(): boolean { return this.used; }
  async arrayBuffer(): Promise<ArrayBuffer> { this.used = true; return this.bytes.slice(0); }
  async bytesView(): Promise<Uint8Array> { return new Uint8Array(await this.arrayBuffer()); }
  async text(): Promise<string> { return new TextDecoder().decode(await this.arrayBuffer()); }
  async json<T>(): Promise<T> { return JSON.parse(await this.text()) as T; }
  async blob(): Promise<Blob> { return new Blob([await this.arrayBuffer()]); }
}

async function toBytes(value: unknown): Promise<ArrayBuffer> {
  if (value === null || value === undefined) return new ArrayBuffer(0);
  if (typeof value === "string") return new TextEncoder().encode(value).buffer as ArrayBuffer;
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  if (value instanceof Blob) return value.arrayBuffer();
  if (value instanceof ReadableStream) return new Response(value).arrayBuffer();
  throw new TypeError("R2 shim put() value must be a string, ArrayBuffer, view, Blob, ReadableStream or null");
}

function rejectUnsupported(method: string, options: object | undefined, allowed: string[]): void {
  if (!options) return;
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && !allowed.includes(key)) {
      throw new Error(`R2 shim ${method}() does not support the "${key}" option`);
    }
  }
}

/** The `R2Bucket` handed to the Worker in place of a real binding. */
export class R2ShimBucket {
  private readonly ns: DurableObjectNamespace<R2ShimDO>;
  private readonly id: DurableObjectId;
  constructor(ns: DurableObjectNamespace<R2ShimDO>, bucket: string) {
    this.ns = ns;
    this.id = ns.idFromName(bucket);
  }

  /** A stub is an I/O object of the request that made it, so each call gets its own. */
  private get stub(): DurableObjectStub<R2ShimDO> {
    return this.ns.get(this.id);
  }

  async head(key: string): Promise<R2Object | null> {
    const meta = await this.stub.head(key);
    return meta ? (new ShimObject(meta as StoredMeta) as unknown as R2Object) : null;
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    rejectUnsupported("get", options, []);
    const hit = await this.stub.get(key);
    return hit ? (new ShimObjectBody(hit.meta as StoredMeta, hit.bytes) as unknown as R2ObjectBody) : null;
  }

  async put(key: string, value: unknown, options?: R2PutOptions): Promise<R2Object> {
    rejectUnsupported("put", options, ["httpMetadata", "customMetadata"]);
    const bytes = await toBytes(value);
    const etag = [...new Uint8Array(await crypto.subtle.digest("MD5", bytes))]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    const meta = await this.stub.put({
      key,
      etag,
      httpMetadata: httpMetadataFrom(options?.httpMetadata),
      customMetadata: { ...(options?.customMetadata ?? {}) },
    }, bytes);
    return new ShimObject(meta as StoredMeta) as unknown as R2Object;
  }

  async delete(keys: string | string[]): Promise<void> {
    await this.stub.delete(Array.isArray(keys) ? keys : [keys]);
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    rejectUnsupported("list", options, ["prefix", "cursor", "limit", "delimiter", "include"]);
    const limit = Math.min(Math.max(options?.limit ?? 1000, 1), 1000);
    const page = await this.stub.list({
      prefix: options?.prefix ?? "",
      cursor: options?.cursor ?? "",
      limit,
      ...(options?.delimiter ? { delimiter: options.delimiter } : {}),
    });
    return {
      objects: page.objects.map((m) => new ShimObject(m as StoredMeta) as unknown as R2Object),
      delimitedPrefixes: page.delimitedPrefixes,
      truncated: page.truncated,
      ...(page.truncated ? { cursor: page.cursor! } : {}),
    } as R2Objects;
  }

  createMultipartUpload(): never { throw new Error("R2 shim does not support multipart uploads"); }
  resumeMultipartUpload(): never { throw new Error("R2 shim does not support multipart uploads"); }
}
