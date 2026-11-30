import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import { ClientToolResult, WebhookToolCallback } from "./park-signals.ts";

/** How long a WebSocket client tool call, or an async webhook tool, may stay parked (as the old in-memory timer did). */
export const WS_TOOL_CALL_TIMEOUT_MS = 5 * 60_000;
export const ASYNC_WEBHOOK_TOOL_TIMEOUT_MS = 5 * 60_000;
/** The largest result a parked call keeps: signal values live in the task record, and a SQLite cell is 2 MB. */
export const MAX_PARKED_RESULT_BYTES = 1_000_000;

export type ParkCheckpoint = { callId: string };

type Api = ToolExecutionApi<JsonValue, JsonValue>;

export interface ParkMarker {
  /** The call parks until `until`: the run watch leaves the run alone, and `callId` finds the task from outside. */
  mark(info: { taskId: number; kind: string; until: number; callId: string; detail?: string }): void;
  clear(taskId: number): void;
}

/** What a client or callback answered, after the size bound the signal enforces. */
export function boundedToolAnswer(
  answer: { result?: unknown; error?: unknown },
  now: number,
): { ok: boolean; result?: JsonValue; error?: string; at: number } {
  if (answer.error !== undefined && answer.error !== null && answer.error !== false) {
    const error = typeof answer.error === "string" ? answer.error : JSON.stringify(answer.error);
    return { ok: false, error: error.slice(0, 16_000), at: now };
  }
  const result = (answer.result ?? null) as JsonValue;
  const size = JSON.stringify(result)?.length ?? 0;
  if (size > MAX_PARKED_RESULT_BYTES) {
    return { ok: false, error: `Tool result is too large (${size} bytes; the limit is ${MAX_PARKED_RESULT_BYTES})`, at: now };
  }
  return { ok: true, result, at: now };
}

async function finishFromAnswer(
  api: Api,
  context: Context,
  signal: typeof ClientToolResult | typeof WebhookToolCallback,
  describe: string,
  marker: ParkMarker,
  format: (result: unknown) => ToolExecutionResult,
): Promise<ToolExecutionResult | undefined> {
  const state = await api.readSignal(signal as typeof ClientToolResult, api.callId, context);
  if (state?.kind === "value") {
    marker.clear(api.taskId);
    if (!state.value.ok) throw new Error(state.value.error ?? "Tool failed");
    return format(state.value.result ?? null);
  }
  if (state?.kind === "expired" || api.wake) {
    marker.clear(api.taskId);
    throw new Error(`Timed out waiting for ${describe} (${api.callId})`);
  }
  return undefined;
}

/**
 * A custom tool a connected WebSocket client runs. The call is sent to the client and the tool parks on
 * `ClientToolResult.key(callId)`; `AgentDO.webSocketMessage` delivers the client's `tool_result` with `harness.signal`,
 * so nothing in memory waits and the object can hibernate (hibernatable WebSockets keep the connection).
 *
 * If the client's socket closes while the call is parked the call fails at once with "Tool WebSocket closed ..." (the
 * behaviour the in-memory map had: a call never waits on a client that is gone). A client that reconnects cannot
 * answer a call that was sent to the socket that closed; the call fails and the model may call the tool again.
 */
export async function executeWebSocketTool(opts: {
  name: string;
  args: Record<string, unknown>;
  api: Api;
  context: Context;
  marker: ParkMarker;
  hasSocket: (name: string) => boolean;
  /** Sends the call; calls `onSocket` with the chosen socket's id before it sends, so the park is recorded first. */
  dispatch: (name: string, args: Record<string, unknown>, callId: string, onSocket: (socketId: string) => void) => void;
  format: (result: unknown) => ToolExecutionResult;
  timeoutMs?: number;
}): Promise<ToolExecutionResult | ToolPark<ParkCheckpoint>> {
  const { api, context, name, marker } = opts;
  const done = await finishFromAnswer(api, context, ClientToolResult, `WebSocket tool '${name}'`, marker, opts.format);
  if (done) return done;
  if (!opts.hasSocket(name)) {
    throw new Error(`No connected WebSocket registered tool '${name}'`);
  }
  const until = api.now() + (opts.timeoutMs ?? WS_TOOL_CALL_TIMEOUT_MS);
  try {
    opts.dispatch(name, opts.args, api.callId, (socketId) =>
      marker.mark({
        taskId: api.taskId,
        kind: "ws_tool",
        until,
        callId: api.callId,
        detail: JSON.stringify({ socket: socketId, tool: name }),
      }),
    );
  } catch (error) {
    marker.clear(api.taskId);
    throw error instanceof Error ? error : new Error(String(error));
  }
  return {
    kind: "sleep",
    checkpoint: { callId: api.callId },
    signals: [ClientToolResult.key(api.callId)],
    until,
  };
}
