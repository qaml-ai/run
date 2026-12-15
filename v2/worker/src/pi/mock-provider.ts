import {
  createAssistantMessageEventStream,
  createProvider,
  type Api,
  type AssistantMessage,
  type Context as PiAiContext,
  type Model,
  type ProviderStreams,
  type TextContent,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { hasModelOutput, takeGeneration } from "./run-speed.ts";
import { randomId } from "../crypto.ts";
import { estimateTokens } from "../types.ts";
import { LENGTH_CONTINUATION_MARKER, STRUCTURED_OUTPUT_MARKER } from "./run-input-markers.ts";

interface ParsedMockDirective {
  parallel: boolean;
  name: string;
  args: JsonObject;
}

const DIRECTIVE_START_RE = /\[(PARALLEL_CALL|CALL):([A-Za-z0-9_.:-]+)/g;

function scanMockDirectives(text: string): Array<ParsedMockDirective & { start: number; end: number }> {
  const out: Array<ParsedMockDirective & { start: number; end: number }> = [];
  const regex = new RegExp(DIRECTIVE_START_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const start = match.index;
    const parallel = match[1] === "PARALLEL_CALL";
    const name = match[2]!;
    let pos = regex.lastIndex;
    let rawArgs = "{}";
    let end = -1;

    if (text[pos] === "]") {
      end = pos + 1;
    } else if (text[pos] === "(") {
      const closeIdx = text.indexOf(")]", pos + 1);
      if (closeIdx !== -1) {
        rawArgs = text.slice(pos + 1, closeIdx).trim() || "{}";
        end = closeIdx + 2;
      }
    } else if (pos < text.length && /\s/.test(text[pos]!)) {
      while (pos < text.length && /\s/.test(text[pos]!)) pos++;
      if (text[pos] === "{") {
        // Balanced JSON object scan (handles nested `{...}`, `[...]`, and strings with escapes).
        let depth = 0;
        let inStr = false;
        let escaped = false;
        const jsonStart = pos;
        for (let i = pos; i < text.length; i++) {
          const ch = text[i]!;
          if (inStr) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === "\"") inStr = false;
            continue;
          }
          if (ch === "\"") inStr = true;
          else if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) {
              if (text[i + 1] === "]") {
                rawArgs = text.slice(jsonStart, i + 1);
                end = i + 2;
              }
              break;
            }
          }
        }
      }
    }

    if (end !== -1) {
      out.push({ start, end, parallel, name, args: safeParseArgs(rawArgs) });
      regex.lastIndex = end;
    }
  }
  return out;
}

function safeParseArgs(jsonStr: string): JsonObject {
  if (!jsonStr || !jsonStr.trim()) return {};
  try {
    const parsed = JSON.parse(jsonStr);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonObject)
      : { value: parsed };
  } catch {
    return { _raw: jsonStr };
  }
}

function extractMockDirectives(text: string): ParsedMockDirective[] {
  return scanMockDirectives(text).map(({ parallel, name, args }) => ({ parallel, name, args }));
}

function stripMockDirectives(text: string): string {
  const spans = scanMockDirectives(text);
  let stripped = text;
  for (let i = spans.length - 1; i >= 0; i--) {
    stripped = stripped.slice(0, spans[i]!.start) + stripped.slice(spans[i]!.end);
  }
  return stripped
    .replace(/\[COST:[^\]]+\]/g, "")
    .replace(/\[DELAY:\d+\]/g, "")
    .replace(/\[THINK(?::\d+)?\]/g, "")
    .replace(/\[LENGTH:\d+\]/g, "")
    .trim();
}

function toCodemodeIdentifier(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_$]/g, "_");
  return !cleaned || !/^[A-Za-z_$]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

const MOCK_CALL_PREFIX = "// mock-call:";
const REPO_CODEMODE_TOOLS = new Set([
  "list_files",
  "grep_files",
  "delete_file",
  "repo_checkpoint",
  "repo_restore",
  "repo_history",
  "repo_diff",
  "view_image",
  "render_image",
]);
const DELEGATE_CODEMODE_TOOLS = new Set(["delegate", "spawn_agent", "send_message", "wait_agent"]);
const SWARM_CODEMODE_TOOLS = new Set(["map_agents", "run_agents", "get_swarm_result"]);
const SKILLS_CODEMODE_TOOLS = new Set(["read_skill", "search_skills"]);
const HISTORY_CODEMODE_TOOLS = new Set(["history_search", "history_read", "history_list"]);
const MEMORY_CODEMODE_TOOLS = new Set(["memory_list", "memory_read", "memory_write", "memory_delete"]);

function inferredCodemodeNamespace(name: string): string | undefined {
  if (name.includes("__") || name.includes(":")) return "mcp";
  if (name.startsWith("browser_")) return "browser";
  if (REPO_CODEMODE_TOOLS.has(name)) return "repo";
  if (DELEGATE_CODEMODE_TOOLS.has(name)) return "delegate";
  if (SWARM_CODEMODE_TOOLS.has(name)) return "swarm";
  if (SKILLS_CODEMODE_TOOLS.has(name)) return "skills";
  if (HISTORY_CODEMODE_TOOLS.has(name)) return "history";
  if (MEMORY_CODEMODE_TOOLS.has(name)) return "memory";
  if (name === "send_channel_message") return "channel";
  return undefined;
}

function unwrapMockCodemodeOutput(text: string): string {
  const completed = /^Script completed\nWall time [^\n]+\nOutput:\n\n?([\s\S]*)$/.exec(text);
  if (completed) return completed[1]!;
  const failed = /^Script failed\nWall time [^\n]+\nOutput:\n\n?([\s\S]*)$/.exec(text);
  if (failed) {
    let body = failed[1]!.replace(/^\s*Script error:\n/, "");
    body = body.replace(/\n(?:Note: Any store\(\) changes made during this failed script were discarded\.|Missing store\(\) key\(s\):.*)(?:\nMissing store\(\) key\(s\):.*)?\s*$/, "");
    body = body.replace(/\n+(?:No tool calls were made\.|No registered tools called;.*|Tool calls made before the failure[\s\S]*)\s*$/, "");
    return body.trim() || text;
  }
  return text;
}

function parseCodemodeSection(systemText: string): {
  declaredTools: Map<string, string>;
  presentNamespaces: Set<string>;
  namespaceHasInlinedTools: Set<string>;
  hasTruncatedCatalog: boolean;
} {
  const declaredTools = new Map<string, string>();
  const presentNamespaces = new Set<string>();
  const namespaceHasInlinedTools = new Set<string>();
  let hasTruncatedCatalog = false;
  for (const match of systemText.matchAll(/<codemode>([\s\S]*?)<\/codemode>/g)) {
    const body = match[1] ?? "";
    let currentNamespace: string | null = null;
    for (const rawLine of body.split("\n")) {
      const line = rawLine.trim();
      if (line === "Some tools are not listed: find them with `searchTools()`.") {
        hasTruncatedCatalog = true;
        continue;
      }
      const ns = /^- ([A-Za-z0-9_.-]+)(?:: |$)/.exec(line);
      if (ns) {
        currentNamespace = ns[1]!;
        presentNamespaces.add(currentNamespace);
        continue;
      }
      const aliased = /^### `([^`]+)` \(`([^`]+)`\)$/.exec(line);
      if (aliased) {
        const id = aliased[1]!;
        const raw = aliased[2]!;
        declaredTools.set(id, id);
        declaredTools.set(raw, id);
        declaredTools.set(toCodemodeIdentifier(raw), id);
        if (currentNamespace) namespaceHasInlinedTools.add(currentNamespace);
        continue;
      }
      const plain = /^### `([^`]+)`$/.exec(line);
      if (plain) {
        declaredTools.set(plain[1]!, plain[1]!);
        if (currentNamespace) namespaceHasInlinedTools.add(currentNamespace);
      }
    }
  }
  return { declaredTools, presentNamespaces, namespaceHasInlinedTools, hasTruncatedCatalog };
}

function extractText(content: string | readonly (TextContent | { type: string })[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text" && typeof (b as TextContent).text === "string")
    .map((b) => b.text)
    .join("\n");
}

function synthesizeFromJsonSchema(schema: Record<string, unknown>, seedText: string): unknown {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if ("const" in schema) return schema.const;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object" || schema.properties) {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const result: Record<string, unknown> = {};
    for (const [k, propSchema] of Object.entries(props)) {
      result[k] = synthesizeFromJsonSchema(propSchema, seedText);
    }
    return result;
  }
  if (type === "array") {
    return [synthesizeFromJsonSchema((schema.items ?? { type: "string" }) as Record<string, unknown>, seedText)];
  }
  if (type === "number" || type === "integer") return typeof schema.minimum === "number" ? schema.minimum : 1;
  if (type === "boolean") return true;
  if (type === "null") return null;
  return seedText.slice(0, 120) || "ok";
}

function buildMockAssistantMessage(
  model: Model<Api>,
  context: TranscriptContext | PiAiContext,
  options?: { outputSchema?: Record<string, unknown> | null; mockCostPerCallUsd?: number },
): AssistantMessage {
  const messages = context.messages;
  const userTextAt = (idx: number): string => {
    const msg = idx >= 0 ? messages[idx] : undefined;
    return msg?.role === "user" ? extractText(msg.content) : "";
  };

  let turnStartIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      turnStartIdx = i;
      break;
    }
  }

  let directiveSourceIdx = turnStartIdx;
  if (turnStartIdx >= 0 && !/\[(PARALLEL_CALL|CALL):/.test(userTextAt(turnStartIdx))) {
    for (let i = turnStartIdx - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.role === "assistant" && !msg.content.some((c) => c.type === "toolCall")) break;
      if (msg.role === "user") {
        const next = messages[i + 1];
        if (next?.role !== "assistant" || !next.content.some((c) => c.type === "toolCall")) break;
        if (/\[(PARALLEL_CALL|CALL):/.test(extractText(msg.content))) {
          directiveSourceIdx = i;
          break;
        }
      }
    }
  }

  const latestUserText = userTextAt(turnStartIdx);
  const directiveText = directiveSourceIdx >= 0 ? userTextAt(directiveSourceIdx) : latestUserText;

  const wrappedCodemodeNameByCallId = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const part of m.content) {
      if (part.type !== "toolCall" || part.name !== "codemode") continue;
      const code = (part.arguments as { code?: unknown } | undefined)?.code;
      if (typeof code !== "string" || !code.startsWith(MOCK_CALL_PREFIX)) continue;
      const nl = code.indexOf("\n");
      const origName = (nl >= 0 ? code.slice(MOCK_CALL_PREFIX.length, nl) : code.slice(MOCK_CALL_PREFIX.length)).trim();
      if (origName) wrappedCodemodeNameByCallId.set(part.id, origName);
    }
  }

  let assistantToolStepsAfterDirective = 0;
  const recentToolResults: string[] = [];
  if (directiveSourceIdx >= 0) {
    for (let i = directiveSourceIdx + 1; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === "assistant" && m.content.some((c) => c.type === "toolCall")) {
        assistantToolStepsAfterDirective++;
      } else if (m.role === "toolResult") {
        const text = extractText(m.content);
        if (text) {
          const wrappedName = m.toolName === "codemode" ? wrappedCodemodeNameByCallId.get(m.toolCallId) : undefined;
          recentToolResults.push(wrappedName ? `${wrappedName}=${unwrapMockCodemodeOutput(text)}` : `${m.toolName}=${text}`);
        }
      }
    }
  }

  const inputTokens = Math.max(
    1,
    messages.reduce((acc, m) => {
      if (m.role === "user" || m.role === "toolResult") return acc + estimateTokens(extractText(m.content));
      if (m.role === "assistant") {
        return acc + estimateTokens(m.content.map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? c.name : "")).join(" "));
      }
      return acc + 10;
    }, 0),
  );

  // Allow optional `[COST:0.25]` directive in test prompts for deterministic billing/spend-limit tests
  const costMatch = latestUserText.match(/\[COST:([0-9]+(?:\.[0-9]+)?)\]/);
  const explicitCost = costMatch ? Number(costMatch[1]) : (options?.mockCostPerCallUsd ?? 0);

  const reply = (
    content: AssistantMessage["content"],
    stopReason: AssistantMessage["stopReason"],
    outputTokens: number,
  ): AssistantMessage => ({
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: inputTokens,
      output: outputTokens,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + outputTokens,
      cost: { input: explicitCost, output: 0, cacheRead: 0, cacheWrite: 0, total: explicitCost },
    },
    stopReason,
    timestamp: Date.now(),
  });

  if (messages.some((m) => m.role === "system" && typeof m.content === "string" && m.content.includes("context summarization assistant"))) {
    return reply([{ type: "text", text: `Summary of prior conversation (${Math.max(1, latestUserText.length)} chars summarized).` }], "stop", 12);
  }

  const systemTexts: string[] = [];
  const activeSections = new Map<string, string>();
  if ("systemPrompt" in context && typeof context.systemPrompt === "string") {
    systemTexts.push(context.systemPrompt);
  }
  const directives = extractMockDirectives(directiveText);
  const availableToolNames = new Set<string>();
  if ("tools" in context && Array.isArray(context.tools)) {
    for (const t of context.tools) if (t?.name) availableToolNames.add(t.name);
  }
  for (const m of messages) {
    if (m.role !== "system") continue;
    const content = m.content as unknown;
    if (typeof content === "string" || Array.isArray(content)) {
      systemTexts.push(extractText(content as string | readonly (TextContent | { type: string })[]));
    }
    if ("sections" in m && m.sections && typeof m.sections === "object") {
      for (const [k, v] of Object.entries(m.sections as Record<string, string | null>)) {
        if (v === null) activeSections.delete(k);
        else if (typeof v === "string") activeSections.set(k, v);
      }
    }
    for (const removed of m.toolsRemoved ?? []) {
      const name = typeof removed === "string" ? removed : (removed as { name?: unknown } | null)?.name;
      if (typeof name === "string") availableToolNames.delete(name);
    }
    for (const added of m.toolsAdded ?? []) if (added?.name) availableToolNames.add(added.name);
  }
  for (const text of activeSections.values()) systemTexts.push(text);
  const { declaredTools, presentNamespaces, namespaceHasInlinedTools, hasTruncatedCatalog } = parseCodemodeSection(systemTexts.join("\n"));
  const isNamespaceSummarized = (ns: string) =>
    presentNamespaces.has(ns) && (hasTruncatedCatalog || !namespaceHasInlinedTools.has(ns));
  const canCallDirect = (name: string) => availableToolNames.size === 0 || availableToolNames.has(name);
  const codemodeIdentFor = (name: string): string | undefined => {
    if (!availableToolNames.has("codemode")) return undefined;
    const declared = declaredTools.get(name);
    if (declared) return declared;
    const ns = inferredCodemodeNamespace(name);
    return ns && isNamespaceSummarized(ns) ? toCodemodeIdentifier(name) : undefined;
  };

  const toToolCall = (d: ParsedMockDirective): ToolCall => ({
    type: "toolCall",
    id: randomId("mcall", 6),
    name: d.name,
    arguments: d.args,
  });
  const toCodemodeCall = (calls: Array<{ name: string; ident: string; args: JsonObject }>): ToolCall => {
    const code =
      calls.length === 1
        ? `${MOCK_CALL_PREFIX}${calls[0]!.name}\nreturn await tools.${calls[0]!.ident}(${JSON.stringify(calls[0]!.args)});`
        : `return await Promise.all([${calls.map((c) => `tools.${c.ident}(${JSON.stringify(c.args)})`).join(", ")}]);`;
    return {
      type: "toolCall",
      id: randomId("mcall", 6),
      name: "codemode",
      arguments: { code },
    };
  };

  if (directives.length > 0) {
    const parallelDirectives = directives.filter((d) => d.parallel);
    if (parallelDirectives.length > 0 && assistantToolStepsAfterDirective === 0) {
      const directCalls: ToolCall[] = [];
      const codemodeCalls: Array<{ name: string; ident: string; args: JsonObject }> = [];
      for (const d of parallelDirectives) {
        if (canCallDirect(d.name)) {
          directCalls.push(toToolCall(d));
        } else {
          const ident = codemodeIdentFor(d.name);
          if (ident) codemodeCalls.push({ name: d.name, ident, args: d.args });
        }
      }
      const toolCalls = [...directCalls, ...(codemodeCalls.length > 0 ? [toCodemodeCall(codemodeCalls)] : [])];
      if (toolCalls.length > 0) return reply(toolCalls, "toolUse", 12 * toolCalls.length);
    }

    const sequentialDirectives = directives.filter((d) => !d.parallel);
    if (assistantToolStepsAfterDirective < sequentialDirectives.length) {
      const nextDirective = sequentialDirectives[assistantToolStepsAfterDirective]!;
      if (canCallDirect(nextDirective.name)) {
        return reply([toToolCall(nextDirective)], "toolUse", 12);
      }
      const ident = codemodeIdentFor(nextDirective.name);
      if (ident) {
        return reply([toCodemodeCall([{ name: nextDirective.name, ident, args: nextDirective.args }])], "toolUse", 12);
      }
    }
  }

  // `[LENGTH:<n>]` in the run's prompt: the run's next <n> answers (after any directive calls) are thinking only and stop
  // at the output limit (`length`), as a reasoning model that spends all of max_tokens thinking does. The output limit
  // continuations camelRun appends are not the prompt, so the count spans them.
  let promptIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user" && !userTextAt(i).startsWith(LENGTH_CONTINUATION_MARKER) && !userTextAt(i).startsWith(STRUCTURED_OUTPUT_MARKER)) {
      promptIdx = i;
      break;
    }
  }
  const lengthMatch = /\[LENGTH:(\d+)\]/.exec(userTextAt(promptIdx));
  if (lengthMatch) {
    const stopped = messages.slice(promptIdx + 1).filter((m) => m.role === "assistant" && m.stopReason === "length").length;
    if (stopped < Number(lengthMatch[1])) {
      return reply([{ type: "thinking", thinking: "Mock reasoning that runs out of room before any answer." }], "length", 16_384);
    }
  }

  const jsonMatch = latestUserText.match(/\[JSON:(\{[\s\S]*\}|\[[\s\S]*\])\]/);
  if (jsonMatch?.[1] || options?.outputSchema) {
    const seed =
      recentToolResults.length > 0
        ? `${latestUserText} (${recentToolResults.join("; ")})`.trim()
        : stripMockDirectives(latestUserText) || "ok";
    const jsonText = jsonMatch?.[1] ?? JSON.stringify(synthesizeFromJsonSchema(options!.outputSchema!, seed));
    return reply([{ type: "text", text: jsonText }], "stop", estimateTokens(jsonText));
  }

  const cleanPrompt = stripMockDirectives(latestUserText);
  const parts: string[] = [
    model.id === "echo" ? (cleanPrompt || latestUserText || "echo") : `[mock/${model.id}] ${cleanPrompt || "acknowledged"}`,
  ];
  if (recentToolResults.length > 0) parts.push(`Tools: ${recentToolResults.join(" | ")}`);
  const text = parts.join(" — ");
  // `[THINK]` (or `[THINK:<ms>]`): the answer starts with a thinking block, as a reasoning model's does.
  const thinks = /\[THINK(?::\d+)?\]/.test(latestUserText);
  return reply(
    thinks ? [{ type: "thinking", thinking: "Mock reasoning." }, { type: "text", text }] : [{ type: "text", text }],
    "stop",
    estimateTokens(text),
  );
}

/**
 * `[DELAY:<ms>]` holds the first event for up to 10 s; `[THINK:<ms>]` holds for up to 5 s after the thinking block
 * so a live observer sees the thinking partial before any answer text.
 */
function mockTagMs(context: TranscriptContext | PiAiContext, pattern: RegExp, maxMs: number): number {
  const last = context.messages[context.messages.length - 1];
  if (!last || last.role !== "user") return 0;
  const m = pattern.exec(extractText(last.content));
  return m ? Math.min(Number(m[1]), maxMs) : 0;
}

function streamMockAssistantMessage(
  message: AssistantMessage,
  signal?: AbortSignal,
  delayMs = 0,
  thinkMs = 0,
  onToolCallStart?: (toolName: string) => void,
) {
  const stream = createAssistantMessageEventStream();
  const generation = takeGeneration(signal);
  const begin = (fn: () => void | Promise<void>) => (delayMs > 0 ? setTimeout(fn, delayMs) : queueMicrotask(() => void fn()));
  begin(async () => {
    const partial: AssistantMessage = { ...message, content: [], stopReason: "stop" };
    if (signal?.aborted) {
      const aborted: AssistantMessage = { ...partial, stopReason: "aborted", errorMessage: "Request was aborted" };
      stream.push({ type: "error", reason: "aborted", error: aborted });
      stream.end(aborted);
      return;
    }

    stream.push({ type: "start", partial: { ...partial } });
    if (generation?.onOutput && hasModelOutput(message)) generation.onOutput();

    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i]!;
      if (block.type === "text") {
        const textBlock: TextContent = { type: "text", text: "" };
        partial.content = [...partial.content, textBlock];
        stream.push({ type: "text_start", contentIndex: i, partial: { ...partial } });
        const chunkSize = Math.max(8, Math.ceil(block.text.length / 3));
        for (let off = 0; off < block.text.length; off += chunkSize) {
          const delta = block.text.slice(off, off + chunkSize);
          textBlock.text += delta;
          stream.push({ type: "text_delta", contentIndex: i, delta, partial: { ...partial } });
        }
        stream.push({ type: "text_end", contentIndex: i, content: block.text, partial: { ...partial } });
      } else if (block.type === "thinking") {
        const thinkingBlock = { type: "thinking" as const, thinking: "" };
        partial.content = [...partial.content, thinkingBlock];
        stream.push({ type: "thinking_start", contentIndex: i, partial: { ...partial } });
        thinkingBlock.thinking = block.thinking;
        stream.push({ type: "thinking_delta", contentIndex: i, delta: block.thinking, partial: { ...partial } });
        stream.push({ type: "thinking_end", contentIndex: i, content: block.thinking, partial: { ...partial } });
        if (thinkMs > 0) await new Promise((r) => setTimeout(r, thinkMs));
      } else if (block.type === "toolCall") {
        const callBlock: ToolCall = { type: "toolCall", id: block.id, name: block.name, arguments: {} };
        partial.content = [...partial.content, callBlock];
        try {
          onToolCallStart?.(block.name);
        } catch {
          // Observer must never break streaming.
        }
        stream.push({ type: "toolcall_start", contentIndex: i, partial: { ...partial } });
        const json = JSON.stringify(block.arguments);
        callBlock.arguments = block.arguments;
        stream.push({ type: "toolcall_delta", contentIndex: i, delta: json, partial: { ...partial } });
        stream.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: { ...partial } });
      }
    }

    const doneReason =
      message.stopReason === "toolUse" || message.stopReason === "length" ? message.stopReason : "stop";
    stream.push({ type: "done", reason: doneReason, message });
    stream.end(message);
  });
  return stream;
}

export function createMockProvider(options?: {
  extraModelIds?: string[];
  getOutputSchema?: () => Record<string, unknown> | null | undefined;
  mockCostPerCallUsd?: number;
  onToolCallStart?: (toolName: string) => void;
}) {
  const modelIds = new Set(["default", "echo", "fast", "strong", ...(options?.extraModelIds ?? [])]);
  const models: Model<Api>[] = [...modelIds].map((id) => ({
    id,
    name: `Mock (${id})`,
    api: "openai-responses",
    provider: "mock",
    baseUrl: "mock://local",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  }));

  const runStream: ProviderStreams["stream"] = (model, context, streamOpts) => {
    const lastMsg = context.messages[context.messages.length - 1];
    const failMatch = lastMsg && lastMsg.role === "user" ? /\[FAIL:([^\]]+)\]/.exec(extractText(lastMsg.content)) : null;
    if (failMatch) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const failed: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error",
          errorMessage: failMatch[1]!.trim(),
          timestamp: Date.now(),
        };
        stream.push({ type: "error", reason: "error", error: failed });
        stream.end(failed);
      });
      return stream;
    }
    const msg = buildMockAssistantMessage(model, context, {
      outputSchema: options?.getOutputSchema?.(),
      mockCostPerCallUsd: options?.mockCostPerCallUsd,
    });
    return streamMockAssistantMessage(
      msg,
      streamOpts?.signal,
      mockTagMs(context, /\[DELAY:(\d+)\]/, 10_000),
      mockTagMs(context, /\[THINK:(\d+)\]/, 5_000),
      options?.onToolCallStart,
    );
  };

  const streams = { stream: runStream, streamSimple: runStream };
  return createProvider({
    id: "mock",
    name: "Mock",
    baseUrl: "mock://local",
    auth: {
      apiKey: {
        name: "Mock",
        async resolve() {
          return { auth: { apiKey: "mock" }, source: "Mock" };
        },
      },
    },
    models,
    api: streams,
  });
}
