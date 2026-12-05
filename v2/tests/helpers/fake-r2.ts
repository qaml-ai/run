const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface StoredObject {
  body: Uint8Array;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  uploaded: Date;
}

async function toBytes(value: Parameters<R2Bucket["put"]>[1]): Promise<Uint8Array> {
  if (value === null) return new Uint8Array(0);
  if (typeof value === "string") return encoder.encode(value);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  return new Uint8Array(await new Response(value).arrayBuffer());
}

function toR2Object(key: string, item: StoredObject): R2Object {
  return {
    key,
    version: "1",
    size: item.body.byteLength,
    etag: "fake",
    httpEtag: '"fake"',
    checksums: { toJSON: () => ({}) },
    uploaded: item.uploaded,
    httpMetadata: item.httpMetadata,
    customMetadata: item.customMetadata,
    storageClass: "Standard",
    writeHttpMetadata(headers: Headers) {
      if (item.httpMetadata?.contentType) headers.set("content-type", item.httpMetadata.contentType);
    },
  } as R2Object;
}

/** In-memory fake `R2Bucket` for unit tests that exercise R2-backed stores without Miniflare. */
export function createFakeR2Bucket(): R2Bucket {
  const objects = new Map<string, StoredObject>();

  return {
    async put(key: string, value: Parameters<R2Bucket["put"]>[1], opts?: R2PutOptions): Promise<R2Object> {
      const body = await toBytes(value);
      const httpMetadata =
        opts?.httpMetadata instanceof Headers
          ? { contentType: opts.httpMetadata.get("content-type") ?? undefined }
          : opts?.httpMetadata;
      const item: StoredObject = {
        body,
        httpMetadata,
        customMetadata: opts?.customMetadata ? { ...opts.customMetadata } : undefined,
        uploaded: new Date(),
      };
      objects.set(key, item);
      return toR2Object(key, item);
    },

    async head(key: string): Promise<R2Object | null> {
      const item = objects.get(key);
      return item ? toR2Object(key, item) : null;
    },

    async get(key: string): Promise<R2ObjectBody | null> {
      const item = objects.get(key);
      if (!item) return null;
      const copy = new Uint8Array(item.body);
      return {
        ...toR2Object(key, item),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
        bodyUsed: false,
        async arrayBuffer() {
          return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
        },
        async bytes() {
          return new Uint8Array(copy);
        },
        async text() {
          return decoder.decode(copy);
        },
        async json<T = unknown>() {
          return JSON.parse(decoder.decode(copy)) as T;
        },
        async blob() {
          return new Blob([copy]);
        },
      } as unknown as R2ObjectBody;
    },

    async delete(keys: string | string[]): Promise<void> {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        objects.delete(k);
      }
    },

    async list(opts?: R2ListOptions): Promise<R2Objects> {
      const prefix = opts?.prefix ?? "";
      const limit = Math.max(1, opts?.limit ?? 1000);
      const offset = opts?.cursor ? Number(opts.cursor) : 0;
      const matched = [...objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const page = matched.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      const truncated = nextOffset < matched.length;
      return {
        objects: page.map(([key, item]) => toR2Object(key, item)),
        truncated,
        cursor: truncated ? String(nextOffset) : undefined,
        delimitedPrefixes: [],
      } as R2Objects;
    },
  } as unknown as R2Bucket;
}
