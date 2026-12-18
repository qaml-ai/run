import { Buffer } from "node:buffer";
import type { CamelFsWriteRequest } from "../camelfs.ts";
import { apiError } from "../lib/error-codes.ts";

export const REPO_WRITE_JSON_MAX_BYTES = 32 * 1024 * 1024;

// Count the bytes between JSON quotes without allocating a second copy of a near-limit file.
function jsonTextBytes(text: string): number {
  let bytes = Buffer.byteLength(text);
  if (!/["\\\x00-\x1f]/.test(text)) return bytes;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 || c === 92) bytes++;
    else if (c < 32) bytes += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 1 : 5;
  }
  return bytes;
}

/** Bound both JSON and V8 serialization for a session upload (path + content or canonical base64). */
export function assertRepoWriteSize(request: CamelFsWriteRequest): void {
  let json = 0;
  let rpc = 0;
  const puts = request.puts?.map(({ content, base64, ...meta }) => {
    if (content !== undefined) {
      json += jsonTextBytes(content);
      rpc += /[^\x00-\xff]/.test(content) ? 2 * content.length : content.length;
      return { ...meta, content: "" };
    }
    if (base64 === undefined) return meta;
    json += base64.length;
    rpc += base64.length;
    return { ...meta, base64: "" };
  });
  const metadata = JSON.stringify({ ...request, puts });
  json += Buffer.byteLength(metadata);
  // Overcount all metadata as two-byte strings. Allow for the RPC argument array, header,
  // optional undefined fields and object tags, plus per-put string lengths, tags and alignment.
  rpc += 2 * metadata.length + 128 + 32 * (puts?.length ?? 0);
  if (Math.max(json, rpc) > REPO_WRITE_JSON_MAX_BYTES) {
    throw apiError("request_too_large", "Repository write exceeds 32 MiB of JSON or serialized RPC data");
  }
}
