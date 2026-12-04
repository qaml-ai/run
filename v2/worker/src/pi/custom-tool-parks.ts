import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { SignalKey, ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { ClientToolResult, WebhookToolCallback } from "./park-signals.ts";

/** How long a WebSocket client tool call, or an async webhook tool, may stay parked (as the old in-memory timer did). */
export const WS_TOOL_CALL_TIMEOUT_MS = 5 * 60_000;
export const ASYNC_WEBHOOK_TOOL_TIMEOUT_MS = 60 * 60_000;
/** The largest result a parked call keeps: signal values live in the task record, and a SQLite cell is 2 MB. */
export const MAX_PARKED_RESULT_BYTES = 1_000_000;

export type ParkCheckpoint = { callId: string };

type Api = ToolExecutionApi<JsonValue, JsonValue>;

interface ToolInvocation {
  name: string;
  api: Api;
  context: Context;
  format: (result: unknown) => ToolExecutionResult;
}

export function parkOnSignal<C extends JsonValue>(checkpoint: C, signal: SignalKey<unknown>, until: number): ToolPark<C> {
  return { kind: "sleep", checkpoint, signals: [signal], until };
}

export interface HumanInputRequiredEvent {
  inputId: string;
  taskId: number;
  conversationId: number;
  toolCallId: string;
  toolName: string;
  kind: "approval" | "question";
  prompt: Record<string, unknown>;
  expiresAt: number;
  mcpInput?: Record<string, unknown>;
}

export const HUMAN_INPUT_TIMEOUT_MS = 14 * 24 * 60 * 60_000;

/** Replays reuse the input row and deadline even if interrupted before the park commits. */
export async function memoToolInput(
  api: Pick<Api, "memo" | "now">,
  context: Context,
  keys: { id: string; until: string },
  newInputId: () => string,
  timeoutMs: number,
) {
  const inputId = await api.memo(keys.id, newInputId(), context);
  const expiresAt = await api.memo(keys.until, api.now() + timeoutMs, context);
  return { inputId, expiresAt };
}

const isString = Schema.is(Schema.String);
const isFiniteNumber = Schema.is(Schema.Finite);
const isClientError = Schema.is(Schema.Struct({
  is_error: Schema.Literal(true),
  error: Schema.optionalKey(Schema.Unknown),
  content: Schema.optionalKey(Schema.Unknown),
}));

export interface ParkMarker {
  /** The call parks until `until`: the run watch leaves the run alone, and `callId` finds the task from outside. */
  mark(info: { taskId: number; kind: string; until: number; callId: string; detail?: string }): void;
  /** The call is over. `answered` keeps a tombstone, so a repeated callback is a duplicate and not "too late". */
  clear(taskId: number, answered?: boolean): void;
}

/** What a client or callback answered, after the size bound the signal enforces. */
export function boundedToolAnswer(
  answer: { result?: unknown; error?: unknown },
  now: number,
): { ok: boolean; result?: JsonValue; error?: string; at: number } {
  if (answer.error !== undefined && answer.error !== null && answer.error !== false) {
    const error = isString(answer.error) ? answer.error : JSON.stringify(answer.error);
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
  const state = await api.readSignal(signal, api.callId, context);
  if (state?.kind === "value") {
    marker.clear(api.taskId, true);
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
export async function executeWebSocketTool(opts: ToolInvocation & {
  args: Record<string, unknown>;
  marker: ParkMarker;
  hasSocket: (name: string) => boolean;
  /** Sends the call; calls `onSocket` with the chosen socket's id before it sends, so the park is recorded first. */
  dispatch: (name: string, args: Record<string, unknown>, callId: string, onSocket: (socketId: string) => void) => void;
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
  return parkOnSignal({ callId: api.callId }, ClientToolResult.key(api.callId), until);
}

const ASYNC_WEBHOOK_MIN_MS = 1_000;
const ASYNC_WEBHOOK_MAX_MS = 24 * 60 * 60_000;
/** Callback tokens outlive the park by this much, so a callback sent at the deadline is still told "too late" and not "forbidden". */
export const CALLBACK_TOKEN_GRACE_MS = 60_000;

export function asyncWebhookTimeoutMs(spec: { callbackTimeoutMs?: number }): number {
  const configured = spec.callbackTimeoutMs;
  if (!isFiniteNumber(configured)) return ASYNC_WEBHOOK_TOOL_TIMEOUT_MS;
  return Math.min(ASYNC_WEBHOOK_MAX_MS, Math.max(ASYNC_WEBHOOK_MIN_MS, Math.floor(configured)));
}

/**
 * A webhook tool with `async: true`. The call is POSTed with a per-call `callback` (URL and bearer token); the tool's
 * server answers
 *
 * - `202 Accepted`: the result comes later. The call parks on `WebhookToolCallback.key(callId)` until the server POSTs
 *   it to the callback URL, or the deadline passes.
 * - any other 2xx: the result, as for a plain webhook tool (an async tool may still answer at once).
 * - anything else: a failed call.
 *
 * The park is recorded before the request goes out, so a callback that arrives before this call parks is kept. A
 * crash between the request and the park ends the call as interrupted rather than sending it twice (a webhook tool is
 * not assumed replay-safe).
 */
export async function executeAsyncWebhookTool(opts: ToolInvocation & {
  marker: ParkMarker;
  spec: { callbackTimeoutMs?: number };
  /** The webhook request with the callback fields added to its body. */
  post: (callback: { url: string; token: string; expiresAt: number }) => Promise<{ status: number; ok: boolean; text: string }>;
  /** Mints this call's callback (throws when the runtime has no tool identity key). */
  mintCallback: (expiresAtMs: number) => Promise<{ url: string; token: string }>;
}): Promise<ToolExecutionResult | ToolPark<ParkCheckpoint>> {
  const { api, context, marker, name } = opts;
  const done = await finishFromAnswer(api, context, WebhookToolCallback, `the callback of webhook tool '${name}'`, marker, opts.format);
  if (done) return done;
  const until = api.now() + asyncWebhookTimeoutMs(opts.spec);
  const callback = await opts.mintCallback(until + CALLBACK_TOKEN_GRACE_MS);
  marker.mark({ taskId: api.taskId, kind: "webhook_tool", until, callId: api.callId });
  let response: Awaited<ReturnType<typeof opts.post>>;
  try {
    response = await opts.post({ ...callback, expiresAt: until });
  } catch (error) {
    marker.clear(api.taskId);
    throw error;
  }
  if (response.status === 202) {
    return parkOnSignal({ callId: api.callId }, WebhookToolCallback.key(api.callId), until);
  }
  marker.clear(api.taskId);
  if (!response.ok) {
    throw new Error(`Webhook tool '${name}' returned HTTP ${response.status}: ${response.text}`);
  }
  let value: unknown = response.text;
  try {
    value = JSON.parse(response.text);
  } catch {
    // plain text is a result too
  }
  return opts.format(value);
}

/** A client-executed tool may wait as long as a person would (the `ask_human` default). */
export const CLIENT_TOOL_TIMEOUT_MS = HUMAN_INPUT_TIMEOUT_MS;

export type ClientToolCheckpoint = { inputId: string };

/** What a client-executed tool needs from the human-input machinery (`createCamelRunHumanExtension` uses the same). */
export interface ClientToolInputs {
  /** Records the pending `question` input and pauses the run (`input_required`, slot released). */
  onInputRequired(event: Omit<HumanInputRequiredEvent, "kind" | "mcpInput"> & { kind: "question" }): Promise<void>;
  /** The park woke expired: mark the row and let the run go on (pi owns the expiry). */
  onInputExpired(inputId: string): Promise<void>;
  /** Reads `HumanInputSignal.key(inputId)` (kept out of this module to avoid an import cycle with extensions.ts). */
  readAnswer(
    inputId: string,
  ): Promise<{ kind: "value"; value: { approved?: boolean; answer?: unknown; message?: string } } | { kind: "expired" } | undefined>;
  /** `HumanInputSignal.key(inputId)`. */
  signalKey(inputId: string): SignalKey<unknown>;
}

/**
 * A custom tool with `client: true` that no connected WebSocket client registered: the caller runs it.
 *
 * The call parks on a pi signal, as the WebSocket and async-webhook tools do, but on the human-input signal and its
 * `inputs` row rather than on `ClientToolResult`. A client result can take as long as a person (Managed Agents
 * sessions idle on `requires_action` until the client answers), so it needs what an input has and a bare park does
 * not: the run reads `input_required`, its concurrency slot is released, `wait: true` callers return, the answer
 * goes through `POST /v2/agents/:idOrKey/inputs/:inputId` with its actor check, and pi owns the expiry.
 *
 * The input id and the deadline are memoized, so a rerun of the fresh-call branch (a crash before the park
 * committed, or a registry change) keeps the first ones, and `INSERT OR IGNORE` keeps the row it wrote.
 */
export async function executeClientTool(opts: ToolInvocation & {
  args: Record<string, unknown>;
  inputs: ClientToolInputs;
  newInputId: () => string;
  timeoutMs?: number;
}): Promise<ToolExecutionResult | ToolPark<ClientToolCheckpoint>> {
  const { api, context, name, inputs } = opts;
  if (!api.wake) {
    const { inputId, expiresAt } = await memoToolInput(api, context, {
      id: `client_tool.inputId:${api.callId}`,
      until: `client_tool.until:${api.callId}`,
    }, () => opts.newInputId(), opts.timeoutMs ?? CLIENT_TOOL_TIMEOUT_MS);
    await inputs.onInputRequired({
      inputId,
      taskId: api.taskId,
      conversationId: api.conversationId,
      toolCallId: api.callId,
      toolName: name,
      kind: "question",
      prompt: { clientTool: true, tool: name, args: opts.args },
      expiresAt,
    });
    return parkOnSignal({ inputId }, inputs.signalKey(inputId), expiresAt);
  }
  const checkpoint = api.checkpoint as ClientToolCheckpoint | undefined;
  const inputId =
    checkpoint?.inputId ?? (await api.memo<string>(`client_tool.inputId:${api.callId}`, context)) ?? "";
  const sig = inputId ? await inputs.readAnswer(inputId) : undefined;
  if (!sig || sig.kind === "expired" || api.wake.reason === "expired") {
    if (inputId) await inputs.onInputExpired(inputId);
    return {
      isError: true,
      output: [{ type: "text", text: `Client tool '${name}' expired before the client returned a result.` }],
    };
  }
  if (sig.value.approved === false) {
    // The decline's reason (`message`), when the client gave one, goes to the model with it.
    const reason = isString(sig.value.message) ? sig.value.message.trim() : "";
    const text = reason ? `Client tool '${name}' was declined by the client: ${reason}` : `Client tool '${name}' was declined by the client.`;
    return { isError: true, output: [{ type: "text", text }] };
  }
  const answer = sig.value.answer;
  const isError = isClientError(answer);
  // `{ is_error: true, error: "..." }` (the OpenAI facade's failed function call): the message is the result text.
  if (isError && answer.content === undefined && isString(answer.error)) {
    return { isError: true, output: [{ type: "text", text: answer.error || `Client tool '${name}' failed.` }] };
  }
  const formatted = opts.format(answer ?? null);
  return isError ? { ...formatted, isError: true } : formatted;
}
