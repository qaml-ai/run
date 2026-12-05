import { ApiError } from "../types.ts";
import { BINARY_DELTA_CONTENT_TYPE } from "./container-do.ts";

/** One collected chunk of a workspace delta, as the daemon answers /collect_delta (or in /exec's `delta`). */
export interface ContainerDeltaResponse {
  /**
   * `blob`: a file of at least DELTA_BLOB_MIN_BYTES that the daemon kept apart (daemons with /delta_blob). Its bytes
   * are read in ranges under the chunk's deltaId; objectHash is their repository hash, checked on arrival.
   */
  puts: Array<{
    path: string;
    mode: number;
    base64?: string;
    /** The file's bytes, from the binary framing (parseDeltaChunk); `base64` in the JSON answer. */
    data?: Uint8Array;
    linkTarget?: string;
    blob?: { size: number; objectHash: string };
  }>;
  deletes: string[];
  /** Two-phase protocol (daemons with /ack_delta): absent from a legacy daemon, which consumed the delta. */
  deltaId?: string;
  hasMore?: boolean;
  nextAfterPath?: string;
  /** The daemon's own time for this chunk (daemons from 2026-12-05): the collect (walk, read, hash) and the encoding. */
  timing?: { collectMs?: number; encodeMs?: number };
  /**
   * Files the daemon left out of this chunk because they are over its per-file limit (`limit` bytes): the rest of the
   * delta commits, and they stay in the live workspace only (daemons from 2026-12-05; older ones fail the collect).
   */
  skipped?: SkippedFile[];
}

export interface SkippedFile {
  path: string;
  size: number;
  limit?: number;
}

const decoder = new TextDecoder();

/**
 * Reads a /collect_delta answer: the binary delta framing (a 4-byte big-endian header length, the JSON header whose
 * file puts carry `offset` and `length` into the data section, then the data section), or the JSON answer of a
 * daemon that does not know `binary` (it ignores the field). Each binary put gets its own copy of its bytes, so no
 * row or object keeps the whole chunk's buffer alive.
 */
export function parseDeltaChunk(contentType: string, bytes: Uint8Array): ContainerDeltaResponse {
  if (!contentType.toLowerCase().startsWith(BINARY_DELTA_CONTENT_TYPE)) {
    return JSON.parse(decoder.decode(bytes)) as ContainerDeltaResponse;
  }
  const bad = (why: string) => new ApiError(502, "delta_frame_invalid", `the sandbox sent a malformed delta chunk: ${why}`);
  if (bytes.byteLength < 4) throw bad("shorter than its header length");
  const headerLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (4 + headerLen > bytes.byteLength) throw bad("header longer than the chunk");
  let header: ContainerDeltaResponse & { puts: Array<ContainerDeltaResponse["puts"][number] & { offset?: number; length?: number }> };
  try {
    header = JSON.parse(decoder.decode(bytes.subarray(4, 4 + headerLen)));
  } catch {
    throw bad("header is not JSON");
  }
  const data = bytes.subarray(4 + headerLen);
  for (const put of header.puts ?? []) {
    if (put.linkTarget || put.blob || put.base64 !== undefined) continue;
    const offset = put.offset ?? 0;
    const length = put.length ?? 0;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > data.byteLength) {
      throw bad(`"${put.path}" points outside the data section`);
    }
    put.data = data.slice(offset, offset + length);
    delete put.offset;
    delete put.length;
  }
  return header;
}
