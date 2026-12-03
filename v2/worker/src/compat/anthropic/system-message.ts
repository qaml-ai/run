/**
 * Managed Agents `system.message` events: privileged system context for the turn they come with and every later turn.
 *
 * Anthropic appends the event's text to the session's system context as a `role: "system"` turn at that point of the
 * conversation, and leaves the agent's `system` prompt as it is. The facade appends each system message, in order, to
 * the end of the session agent's instructions (after the agent's `system` prompt and the facade's own notes). Sent
 * before the first turn, that is the system prompt; later, the harness sends the changed instructions as a
 * mid-conversation system turn at the next model request and keeps the cached system prompt. The session's
 * `agent.system` does not change, as at Anthropic.
 *
 * Which models take it follows Anthropic's list; a Claude model that is not on it is refused with
 * `model_does_not_support_mid_conversation_system`. A camelRun model id (`provider/model`) has no such list: its system
 * prompt takes the text whatever the model.
 */
import { CompatError, invalid } from "./errors.ts";
import type { Json } from "./mapping.ts";

/** Anthropic's models that take `system.message` (Managed Agents docs, "Supported models"), without date suffixes. */
export const SYSTEM_MESSAGE_MODELS: ReadonlySet<string> = new Set([
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-fable-5-1",
  "claude-mythos-5-1",
  "claude-fable-5",
  "claude-mythos-5",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
]);

/** Anthropic's bound on one event's `content`. */
export const MAX_SYSTEM_MESSAGE_ITEMS = 1000;
/**
 * camelRun's bound on a session's system messages together: they are kept in the session document and in the session
 * agent's instructions, both size-limited objects.
 */
export const MAX_SYSTEM_MESSAGES_CHARS = 100_000;

/** A type alias rather than an interface, so a list of them is also `Json[]`. */
export type TextItem = { type: "text"; text: string };

/** Validates a `system.message` event's `content`: 1-1,000 text items. */
export function parseSystemMessage(ev: Json): TextItem[] {
  for (const k of Object.keys(ev)) {
    if (k !== "type" && k !== "content") throw invalid(`Failed to parse request body: unknown field "${k}"`);
  }
  const content = ev.content;
  if (!Array.isArray(content) || content.length === 0) throw invalid("system.message content must be a non-empty array of text items");
  if (content.length > MAX_SYSTEM_MESSAGE_ITEMS) throw invalid(`system.message content may hold at most ${MAX_SYSTEM_MESSAGE_ITEMS} items`);
  return content.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalid(`content.${i}: expected a text item`);
    const block = item as Json;
    if (block.type !== "text") throw invalid(`content.${i}.type: system.message content items must be 'text'`);
    if (typeof block.text !== "string" || !block.text) throw invalid(`content.${i}.text: expected a non-empty string`);
    return { type: "text", text: block.text };
  });
}

/** Refuses a session whose primary model is a Claude model without mid-conversation system messages. */
export function assertModelTakesSystemMessages(modelId: string): void {
  if (modelId.includes("/")) return;
  const base = modelId.replace(/-\d{8}$/, "");
  if (SYSTEM_MESSAGE_MODELS.has(base)) return;
  throw new CompatError(
    400,
    "invalid_request_error",
    `model_does_not_support_mid_conversation_system: ${modelId.slice(0, 128)} does not support system.message events`,
  );
}

/** A system message's text as it is appended to the instructions: its items, in order. */
export function systemMessageText(content: TextItem[]): string {
  return content.map((c) => c.text).join("\n\n");
}

/** Refuses a send that would take the session's system messages past `MAX_SYSTEM_MESSAGES_CHARS`. */
export function assertWithinSystemMessageLimit(existing: string[], added: string[]): void {
  const total = [...existing, ...added].reduce((n, t) => n + t.length, 0);
  if (total > MAX_SYSTEM_MESSAGES_CHARS) {
    throw invalid(`A session's system messages may hold at most ${MAX_SYSTEM_MESSAGES_CHARS} characters in camelRun`);
  }
}
