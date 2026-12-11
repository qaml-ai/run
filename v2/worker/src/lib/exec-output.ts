/**
 * Bounds on one bash exec's captured output, end to end: the daemon keeps head+tail of each
 * stream (`camelfsd/cmd/camelfs-cf-containerd/bounded_output.go`, same numbers), the lineage DO
 * re-applies the bound before the receipt row and the RPC, and the container proxy refuses a
 * response body past `daemonResponseBytes`. Without these, `cat big.log` carried the whole file
 * into DO memory, an exec_receipts row and the model context.
 */
export const EXEC_OUTPUT_LIMITS = Object.freeze({
  /** Kept from the start and from the end of one stream (stdout or stderr). */
  headBytes: 512 * 1024,
  tailBytes: 512 * 1024,
  /** The most of one daemon response the Worker reads; a daemon that honours the stream bound stays far under. */
  daemonResponseBytes: 8 * 1024 * 1024,
});

import { readResponseBytesBounded, ResponseTooLargeError } from "./egress.ts";

const decoder = new TextDecoder();

/** Reads a response body as text, failing once it passes `maxBytes` instead of buffering it whole. */
export async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  return decoder.decode(await readResponseBytesBounded(res, maxBytes));
}

export { ResponseTooLargeError };
