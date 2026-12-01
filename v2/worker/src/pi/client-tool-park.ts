import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import { HumanInputSignal, type HumanInputRequiredEvent } from "./extensions.ts";

/**
 * A custom tool with `client: true` (and no `url`, and no connected WebSocket client that registered it): the caller
 * runs it and posts the result later, as OpenAI's Agents API function tools and Managed Agents custom tools do.
 *
 * The call parks on a pi signal, as the WebSocket and async-webhook tools do, but on the human-input signal and an
 * `inputs` row (kind `question`, prompt `{ clientTool: true, tool, args }`). A client result can take as long as a
 * person, so it needs what an input has and a bare park does not: the run reads `input_required`, its concurrency slot
 * is released, the answer goes through `POST /v2/agents/:idOrKey/inputs/:inputId` (its actor check included), and pi
 * owns the expiry. The answer is the tool result; an object with `is_error: true` is a failed call.
 *
 * The input id and the deadline are memoized: a rerun of the fresh-call branch (a crash before the park committed)
 * keeps the first ones, and the `inputs` row's `INSERT OR IGNORE` keeps the row it wrote.
 */
export const CLIENT_TOOL_TIMEOUT_MS = 14 * 24 * 60 * 60_000;

export type ClientToolCheckpoint = { inputId: string };

type Api = ToolExecutionApi<JsonValue, JsonValue>;

export async function executeClientTool(opts: {
  name: string;
  args: Record<string, unknown>;
  api: Api;
  context: Context;
  newInputId: () => string;
  onInputRequired: (event: HumanInputRequiredEvent) => Promise<void>;
  onInputExpired: (inputId: string) => Promise<void>;
  format: (result: unknown) => ToolExecutionResult;
  timeoutMs?: number;
}): Promise<ToolExecutionResult | ToolPark<ClientToolCheckpoint>> {
  const { api, context, name } = opts;
  if (!api.wake) {
    const inputId = await api.memo(`client_tool.inputId:${api.callId}`, opts.newInputId(), context);
    const expiresAt = await api.memo(`client_tool.until:${api.callId}`, api.now() + (opts.timeoutMs ?? CLIENT_TOOL_TIMEOUT_MS), context);
    await opts.onInputRequired({
      inputId,
      taskId: api.taskId,
      conversationId: api.conversationId,
      toolCallId: api.callId,
      toolName: name,
      kind: "question",
      prompt: { clientTool: true, tool: name, args: opts.args as JsonValue },
      expiresAt,
    });
    return { kind: "sleep", checkpoint: { inputId }, signals: [HumanInputSignal.key(inputId)], until: expiresAt };
  }
  const checkpoint = api.checkpoint as ClientToolCheckpoint | undefined;
  const inputId = checkpoint?.inputId ?? ((await api.memo(`client_tool.inputId:${api.callId}`, context)) as string | undefined) ?? "";
  const sig = inputId ? await api.readSignal(HumanInputSignal, inputId, context) : undefined;
  if (!sig || sig.kind === "expired" || api.wake.reason === "expired") {
    if (inputId) await opts.onInputExpired(inputId);
    return { isError: true, output: [{ type: "text", text: `Client tool '${name}' expired before the client returned a result.` }] };
  }
  if (sig.value.approved === false) {
    return { isError: true, output: [{ type: "text", text: `Client tool '${name}' was declined by the client.` }] };
  }
  const answer = sig.value.answer;
  if (answer && typeof answer === "object" && !Array.isArray(answer) && (answer as { is_error?: unknown }).is_error === true) {
    const err = (answer as { error?: unknown }).error;
    return { isError: true, output: [{ type: "text", text: typeof err === "string" && err ? err : `Client tool '${name}' failed.` }] };
  }
  return opts.format(answer ?? null);
}
