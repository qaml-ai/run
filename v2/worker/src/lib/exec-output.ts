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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function execTruncationMarker(omittedBytes: number): string {
  return `\n[camelfs: output truncated, ${omittedBytes} bytes omitted]\n`;
}

/**
 * Head+tail truncation of `text` to `headBytes + tailBytes` (UTF-8 bytes), with the daemon's marker
 * in between. Returns the input untouched when it fits. Cuts land on code-point boundaries.
 */
export function boundExecOutput(
  text: string,
  limits: { headBytes: number; tailBytes: number } = EXEC_OUTPUT_LIMITS,
): { text: string; truncated: boolean; bytes: number } {
  const bytes = encoder.encode(text);
  const max = limits.headBytes + limits.tailBytes;
  if (bytes.byteLength <= max) return { text, truncated: false, bytes: bytes.byteLength };
  const head = decoder.decode(bytes.subarray(0, limits.headBytes), { stream: true });
  // Flush the decoder so a code point split at the head cut is dropped, not carried into the tail.
  decoder.decode();
  let tailStart = bytes.byteLength - limits.tailBytes;
  // Step forward past UTF-8 continuation bytes so the tail starts on a code point.
  while (tailStart < bytes.byteLength && (bytes[tailStart]! & 0xc0) === 0x80) tailStart++;
  const tail = decoder.decode(bytes.subarray(tailStart));
  const omitted = tailStart - limits.headBytes;
  return { text: `${head}${execTruncationMarker(omitted)}${tail}`, truncated: true, bytes: bytes.byteLength };
}

/**
 * Reads a response body as text, failing once it passes `maxBytes` instead of buffering it whole.
 * The body is cancelled on overflow so the connection is released.
 */
export async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoder.decode(joined);
}

export class ResponseTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`response body exceeds ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
    this.maxBytes = maxBytes;
  }
}
