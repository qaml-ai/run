/**
 * Per-task completion notifications (`notify: { webhook }` on a run or a swarm): when the task settles (or a run asks
 * for input) one signed event is POSTed to that URL, so a local agent's person learns the work is done with the laptop
 * closed. Core only; Hosted MCP's `delegate_task` and `fan_out` and the REST routes pass `notify` through.
 *
 * - **Delivery**: a `task_notify` message on the task's Durable Object outbox (`app_webhook_deliveries`, the same one
 *   run-terminal account webhooks use), written in the same SQLite transaction as the settle, then sent by
 *   `deliverTaskNotifyMessage` (webhooks.ts): the account webhooks' envelope, HMAC headers, SSRF check at create and at
 *   send, 10 s deadline, no redirects, retries with backoff on 5xx, 429 and network errors; any other 4xx is final.
 * - **Signing**: the tenant's *task notification secret*, one per account, never sent over MCP (it would land in the
 *   model's transcript): a person reads it with `GET /v2/webhooks/notify-secret` and rotates it with
 *   `POST /v2/webhooks/notify-secret/rotate` (the account key or the `admin` scope). A per-task secret returned by `fan_out` would put a
 *   signing secret into every transcript that started a task; one account secret keeps receivers simple too.
 * - **Events**: `task.completed`, `task.failed`, `task.cancelled` and (runs only, not terminal) `task.input_required`;
 *   `data.taskId` is the task handle (`run:<agentKey>:<runId>` or `swarm:<id>`). Account webhooks also get
 *   `swarm.completed`, `swarm.failed` and `swarm.cancelled` for every swarm.
 */
import { ApiError, type Env, type QueueMessagePayload } from "../types.ts";
import { assertSafeWebhookUrl } from "./webhook-url.ts";

export type TaskNotifyMessage = Extract<QueueMessagePayload, { kind: "task_notify" }>;
export interface TaskNotify { webhook: string }

/** A notification's reply text is cut to this (the full result stays on the task: task_status, GET the run/swarm). */
export const TASK_NOTIFY_TEXT_MAX = 2_000;
/** Structured output, an input's prompt or a swarm's metadata above this many JSON characters is left out (`…Truncated: true`). */
export const TASK_NOTIFY_JSON_MAX = 8_000;

/** `value` when its JSON fits in `max` characters, else undefined (the caller marks it truncated). */
export function boundedJson(value: unknown, max = TASK_NOTIFY_JSON_MAX): unknown {
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.stringify(value).length <= max ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Preserve a previously fitting prompt if only the optional requester pushed it over the limit. */
export function boundedNotifyPrompt(value: unknown) {
  const full = boundedJson(value, 4_000);
  if (full !== undefined || !value || typeof value !== "object" || !("person" in value)) return full;
  const { person: _, ...original } = value;
  return boundedJson(original, 4_000);
}

const NOTIFY_SHAPE = "notify must be an object { webhook: \"https://...\" } (or null for none)";

/**
 * `notify` as REST and MCP take it: `{ webhook }` with a public https URL (SSRF-checked now and again at send time).
 * Returns null for none. Other channels (Slack, email) are not supported yet and are refused by name, not ignored.
 */
export function normalizeTaskNotify(env: Env, raw: unknown): TaskNotify | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ApiError(400, "invalid_request", NOTIFY_SHAPE);
  const obj = raw as Record<string, unknown>;
  const other = Object.keys(obj).filter((k) => k !== "webhook");
  if (other.length) {
    throw new ApiError(400, "invalid_request", `notify takes only webhook (got ${other.slice(0, 5).join(", ")}); Slack and email notifications are not supported yet`);
  }
  if (typeof obj.webhook !== "string" || !obj.webhook.trim()) throw new ApiError(400, "invalid_request", NOTIFY_SHAPE);
  const url = assertSafeWebhookUrl(obj.webhook.trim(), env).toString();
  return { webhook: url };
}

const cut = (text: unknown, max = TASK_NOTIFY_TEXT_MAX): string | undefined => {
  if (typeof text !== "string" || !text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** The `task.*` event type for a run lifecycle event (`run_completed`, ...), or null when it notifies nothing. */
export function runNotifyEventType(lifecycleEvent: string): string | null {
  switch (lifecycleEvent) {
    case "run_completed": return "task.completed";
    case "run_failed": return "task.failed";
    case "run_cancelled": return "task.cancelled";
    case "input_required": return "task.input_required";
    default: return null;
  }
}

/** `data` of a run's notification: the handle, its status and a short result (no usage: task_status has it). */
export function runNotifyPayload(input: {
  agentId: string; agentKey: string; runId: string; eventType: string; data: Record<string, unknown>;
}): Record<string, unknown> {
  const { data } = input;
  const err = (data.error ?? (data.code ? { code: data.code, message: data.message } : undefined)) as
    | { code?: unknown; message?: unknown } | undefined;
  const output = boundedJson(data.output);
  const inputDetails = input.eventType === "task.input_required" ? runNotifyInput(data) : undefined;
  return {
    taskId: `run:${input.agentKey}:${input.runId}`,
    kind: "run",
    status: input.eventType.slice("task.".length),
    agentId: input.agentId,
    agentKey: input.agentKey,
    runId: input.runId,
    ...(cut(data.text) !== undefined ? { text: cut(data.text) } : {}),
    ...(output !== undefined ? { output } : data.output !== undefined && data.output !== null ? { outputTruncated: true } : {}),
    ...(err && (err.code || err.message) ? { error: { code: String(err.code ?? "error"), message: cut(err.message, 500) ?? "" } } : {}),
    ...(inputDetails ? { input: inputDetails } : {}),
  };
}

/** What a paused run waits on (`input_required` event data): the input id, its kind and a bounded prompt. */
function runNotifyInput(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const inputId = typeof data.inputId === "string" ? data.inputId : (data.input as { id?: unknown } | undefined)?.id;
  if (typeof inputId !== "string") return undefined;
  const prompt = boundedNotifyPrompt(data.prompt);
  return {
    inputId,
    ...(typeof data.kind === "string" ? { kind: data.kind } : {}),
    ...(prompt !== undefined ? { prompt } : data.prompt !== undefined && data.prompt !== null ? { promptTruncated: true } : {}),
  };
}

/** The outbox and envelope id of a run notification: per run and status, and per input for `task.input_required`. */
export function runNotifyEventId(runId: string, eventType: string, data: Record<string, unknown>): string {
  const base = `evt_task_${runId}_${eventType.slice("task.".length)}`;
  if (eventType !== "task.input_required") return base;
  const inputId = runNotifyInput(data)?.inputId;
  return inputId ? `${base}_${inputId}` : base;
}

/** A message for the outbox; `eventId` is stable per task and status, so a repeated settle adds nothing. */
export function taskNotifyMessage(tenantId: string, url: string, eventType: string, eventId: string, payload: Record<string, unknown>): TaskNotifyMessage {
  return { kind: "task_notify", tenantId, url, eventType, eventId, createdAt: Date.now(), payload };
}
