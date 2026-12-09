import type { AssistantMessage, ImageContent, Message, TextContent, TranscriptContext } from "@earendil-works/pi-ai";
import { CORRECTION_MARKER, STRUCTURED_OUTPUT_MARKER } from "./run-input-markers.ts";

/**
 * Provider-agnostic structured output handling when tools are in play.
 *
 * Sending provider-native structured output (`response_format: { type: "json_schema" }`, Responses `text.format`,
 * Gemini `responseSchema`) on turns that also carry `tools` causes providers such as OpenRouter/DeepSeek to suppress
 * tool calls (skipping `bash` and emitting placeholder JSON) or enter degenerate grammar/reasoning loops.
 *
 * The core therefore:
 * 1. Omits structured-output request fields whenever the provider payload carries tools (`payloadHasTools`).
 * 2. Lets the agent call tools freely. If its yielded answer already matches `outputSchema`, the run finishes with
 *    zero extra turns.
 * 3. If the yielded answer does not match `outputSchema` and tools were available on the agent, appends a single
 *    `STRUCTURED_OUTPUT_MARKER` continuation (`output-grader.ts`). On that finalization turn (and any subsequent
 *    `CORRECTION_MARKER` retries), `stripToolsForStructuredOutput` removes tool declarations and flattens prior
 *    tool calls/results into plain text in the request copy only (never mutating the durable transcript), so every
 *    provider accepts the tools-free request cleanly with `response_format` / `text.format` / `responseSchema` attached.
 */

const MAX_SCHEMA_PROMPT_CHARS = 16_000;
const MAX_TOOL_ARGS_CHARS = 2_000;

/** True when a provider request body carries any tool declarations across supported wire formats. */
export function payloadHasTools(payload: Record<string, unknown>): boolean {
  if (Array.isArray(payload.tools) && payload.tools.length > 0) return true;
  if (
    Array.isArray(payload.input) &&
    payload.input.some(
      (item) =>
        item &&
        typeof item === "object" &&
        (item as Record<string, unknown>).type === "additional_tools" &&
        Array.isArray((item as Record<string, unknown>).tools) &&
        ((item as Record<string, unknown>).tools as unknown[]).length > 0,
    )
  ) {
    return true;
  }
  const config = payload.config;
  if (
    config &&
    typeof config === "object" &&
    !Array.isArray(config) &&
    Array.isArray((config as Record<string, unknown>).tools) &&
    ((config as Record<string, unknown>).tools as unknown[]).length > 0
  ) {
    return true;
  }
  return false;
}

function userMessageText(message: Message | undefined): string | null {
  if (message?.role !== "user") return null;
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** True when the request's final non-system turn is a structured-output finalization or schema correction turn. */
export function isStructuredOutputTurn(messages: readonly Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || (msg as { role?: string }).role === "system") continue;
    const text = userMessageText(msg);
    if (text === null) return false;
    return text.startsWith(STRUCTURED_OUTPUT_MARKER) || text.startsWith(CORRECTION_MARKER);
  }
  return false;
}

export function structuredOutputFinalizationMessage(
  schema: Record<string, unknown>,
  errors: readonly string[],
): string {
  let schemaJson = "{}";
  try {
    schemaJson = JSON.stringify(schema);
  } catch {
    schemaJson = "{}";
  }
  const clipped =
    schemaJson.length > MAX_SCHEMA_PROMPT_CHARS
      ? `${schemaJson.slice(0, MAX_SCHEMA_PROMPT_CHARS)}...`
      : schemaJson;
  const lines = [
    `${STRUCTURED_OUTPUT_MARKER} Tool execution is complete. Format your final answer as a single JSON value matching this JSON Schema, with no surrounding text or markdown:`,
    clipped,
  ];
  if (errors.length > 0) {
    lines.push("Problems with the previous answer:");
    for (const err of errors) lines.push(`- ${err}`);
  }
  return lines.join("\n");
}

function extractResultBlocks(content: unknown): { text: string; images: ImageContent[] } {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const textParts: string[] = [];
  const images: ImageContent[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type === "text" && typeof p.text === "string") {
      textParts.push(p.text);
    } else if (p.type === "image") {
      images.push(part as ImageContent);
    }
  }
  return { text: textParts.join("\n"), images };
}

function flattenAssistantToolCalls(message: AssistantMessage): AssistantMessage {
  const hasToolCalls = message.content.some((part) => part.type === "toolCall");
  if (!hasToolCalls) return message;
  const textParts: TextContent[] = [];
  for (const part of message.content) {
    if (part.type === "text" && part.text.trim()) {
      textParts.push({ type: "text", text: part.text });
    } else if (part.type === "toolCall") {
      let argsJson = "{}";
      try {
        argsJson = JSON.stringify(part.arguments ?? {});
      } catch {
        argsJson = "{}";
      }
      if (argsJson.length > MAX_TOOL_ARGS_CHARS) {
        argsJson = `${argsJson.slice(0, MAX_TOOL_ARGS_CHARS)}...`;
      }
      textParts.push({ type: "text", text: `[Called tool ${part.name}(${argsJson})]` });
    }
  }
  if (textParts.length === 0) {
    textParts.push({ type: "text", text: "[Tool call executed]" });
  }
  return {
    ...message,
    content: textParts,
    stopReason: "stop",
  };
}

function stripToolsFromMessages(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  let pendingToolBlocks: (TextContent | ImageContent)[] | null = null;
  let pendingToolTimestamp = 0;

  const flushToolBlocks = () => {
    if (!pendingToolBlocks || pendingToolBlocks.length === 0) return;
    out.push({
      role: "user",
      content: pendingToolBlocks,
      timestamp: pendingToolTimestamp,
    });
    pendingToolBlocks = null;
  };

  for (const raw of messages) {
    const role = (raw as { role?: string }).role;
    if (role === "system") {
      flushToolBlocks();
      const sys = raw as unknown as Record<string, unknown>;
      const hasTools = "toolsAdded" in sys || "toolsRemoved" in sys;
      if (!hasTools) {
        out.push(raw);
        continue;
      }
      const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = sys;
      const content = rest.content;
      const hasText =
        (typeof content === "string" && content.length > 0) ||
        (Array.isArray(content) && content.length > 0);
      const hasSections =
        rest.sections &&
        typeof rest.sections === "object" &&
        Object.keys(rest.sections as Record<string, unknown>).length > 0;
      if (hasText || hasSections) {
        out.push(rest as unknown as Message);
      }
      continue;
    }

    if (role === "toolResult") {
      const tr = raw as Extract<Message, { role: "toolResult" }>;
      const { text, images } = extractResultBlocks(tr.content);
      const header = `[Tool result (${tr.toolName}${tr.isError ? ", error" : ""})]:`;
      const block: TextContent = { type: "text", text: text ? `${header}\n${text}` : header };
      if (!pendingToolBlocks) {
        pendingToolBlocks = [block, ...images];
        pendingToolTimestamp = tr.timestamp;
      } else {
        pendingToolBlocks.push(block, ...images);
      }
      continue;
    }

    flushToolBlocks();
    if (role === "assistant") {
      out.push(flattenAssistantToolCalls(raw as AssistantMessage));
    } else {
      out.push(raw);
    }
  }
  flushToolBlocks();
  return out;
}

/**
 * Strips tool declarations and flattens prior tool calls/results into plain text in a request copy so that a
 * tools-free structured-output finalization turn is accepted by every provider (Anthropic, Bedrock, Gemini, OpenAI,
 * OpenRouter) while retaining full tool outputs in context. Returns `context` unchanged on non-finalization turns.
 */
export function stripToolsForStructuredOutput(context: TranscriptContext): TranscriptContext {
  if (!isStructuredOutputTurn(context.messages)) return context;
  const out = stripToolsFromMessages(context.messages);
  const next: Record<string, unknown> = { ...context, messages: out };
  if ("tools" in next) delete next.tools;
  return next as unknown as TranscriptContext;
}

/** Flattens a plain `Message[]` list (used by stateless runs) for a tools-free structured-output finalization call. */
export function flattenMessagesForStructuredOutput(messages: readonly Message[]): Message[] {
  return stripToolsFromMessages(messages);
}
