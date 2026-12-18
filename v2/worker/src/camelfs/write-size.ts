import { Buffer } from "node:buffer";
import type { CamelFsWriteRequest } from "../camelfs.ts";
import { apiError } from "../lib/error-codes.ts";

// A JSON write reaches the repository's Durable Object in one RPC, whose serialized arguments Workers caps at 32 MiB.
export const REPO_WRITE_JSON_MAX_BYTES = 32 * 1024 * 1024;

/** Uploads expand into generated paths and commit metadata. Check the actual RPC argument. */
export function assertRepoWriteSize(request: CamelFsWriteRequest): void {
  if (Buffer.byteLength(JSON.stringify(request)) > REPO_WRITE_JSON_MAX_BYTES) {
    throw apiError("request_too_large", `Repository write exceeds ${REPO_WRITE_JSON_MAX_BYTES} JSON bytes`);
  }
}
