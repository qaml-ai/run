import { AsyncLocalStorage } from "node:async_hooks";
import { bytesToHex } from "../../../shared/sha256.ts";

export type TraceParent = { traceId: string; parentSpanId: string; traceFlags: string };
export type RunTrace = { traceId: string; rootSpanId: string; parentSpanId?: string; traceFlags?: string };

/** Only W3C version 00. An invalid carrier has exactly the same effect as no carrier. */
export function parseTraceparent(value: string | null | undefined): TraceParent | undefined {
  if (value?.length !== 55) return;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value);
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return;
  return { traceId: match[1]!, parentSpanId: match[2]!, traceFlags: match[3]! };
}

// Internal HTTP dispatch (e.g. the OpenAI facade) rebuilds the request with a header allowlist.
// Scope the parsed parent to the outer fetch, then pass it explicitly across the AgentDO RPC.
const incoming = new AsyncLocalStorage<TraceParent | undefined>();
export function withTraceparent<T>(value: string | null | undefined, fn: () => T): T {
  return value == null ? fn() : incoming.run(parseTraceparent(value), fn);
}

export function requestTraceParent(): TraceParent | undefined {
  return incoming.getStore();
}

function randomHex(bytes: number, exclude?: string): string {
  let id: string;
  do {
    id = bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
  } while (/^0+$/.test(id) || id === exclude);
  return id;
}

export function createRunTrace(parent?: TraceParent): RunTrace {
  return { ...(parent ?? { traceId: randomHex(16) }), rootSpanId: randomHex(8, parent?.parentSpanId) };
}
