import type { Api, Model, Tool, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { CODEMODE_SOURCE_GRAMMAR } from "@earendil-works/pi-codemode/source";

// Pi maps one required string to Responses custom input, including history, results and streamed deltas.
// Its codemode grammar accepts JavaScript with an optional // @options line. Round-trip the optional
// bash timeout as a shell comment, so the executor and stored calls still use { command, timeout? }.
const BASH_SOURCE = String.raw`start: SOURCE
SOURCE: /[\s\S]+/`;
const TIMEOUT = "# @camelrun-timeout ";

function matches(tool: Tool, field: string): boolean {
  const schema = tool.parameters as { type?: string; required?: string[]; properties?: Record<string, { type?: string }> };
  return schema.type === "object" && schema.required?.length === 1 && schema.required[0] === field &&
    schema.properties?.[field]?.type === "string" &&
    Object.keys(schema.properties).every(key => key === field || (field === "command" && key === "timeout"));
}

export function responsesCodeTools(model: Model<Api>, context: TranscriptContext) {
  if ((model.provider !== "openai" && model.provider !== "azure") ||
      (model.api !== "openai-responses" && model.api !== "azure-openai-responses") ||
      !/^gpt-6(?:\.\d+)?-(?:astra|sol|luna)(?:-|$)/.test(model.id)) return { model, context };

  // Pi replays every call by name. Keep a name on JSON if any declaration or prior call is incompatible
  // (e.g. an invalid argument followed by a validation error). A compacted baseline is a system message too.
  const fields = new Map([["bash", "command"], ["codemode", "code"]]);
  const enabled = new Set<string>();
  for (const message of context.messages) {
    if (message.role === "system") for (const tool of message.toolsAdded ?? []) {
      const field = fields.get(tool.name);
      if (field && matches(tool, field)) enabled.add(tool.name);
      else fields.delete(tool.name);
    }
    if (message.role === "assistant") for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const field = fields.get(block.name);
      if (field && typeof block.arguments?.[field] !== "string") fields.delete(block.name);
    }
  }
  const customBash = enabled.has("bash") && fields.has("bash");
  if (!customBash && !(enabled.has("codemode") && fields.has("codemode"))) return { model, context };

  // Convert request copies only. Pi's global grammar switch must not opt other tools in.
  function codeTool(tool: Tool): Tool {
    if (!fields.has(tool.name)) {
      const sampling = tool.constrainedSampling;
      return sampling && sampling.type === "grammar" ? { ...tool, constrainedSampling: false } : tool;
    }
    const bash = tool.name === "bash";
    return {
      ...tool,
      description: tool.description + (bash ? ` Send literal shell source. For a timeout in seconds, put \`${TIMEOUT}30\` on its own first line.` : ""),
      constrainedSampling: { type: "grammar", variants: { openai_lark: bash ? BASH_SOURCE : CODEMODE_SOURCE_GRAMMAR } },
    };
  }
  const messages = context.messages.map(message => {
    if (message.role === "system" && message.toolsAdded) return { ...message, toolsAdded: message.toolsAdded.map(codeTool) };
    if (!customBash || message.role !== "assistant" || !message.content.some(b => b.type === "toolCall" && b.name === "bash" && b.arguments.timeout != null)) return message;
    return { ...message, content: message.content.map(b => {
      if (b.type !== "toolCall" || b.name !== "bash" || typeof b.arguments.timeout !== "number") return b;
      return { ...b, arguments: { ...b.arguments, command: TIMEOUT + b.arguments.timeout + "\n" + b.arguments.command } };
    }) };
  });
  return {
    model: { ...model, compat: { ...model.compat, supportsOpenAIGrammarTools: true } },
    context: { ...context, messages },
    customBash,
  };
}

export function restoreBashTimeout(call: ToolCall): void {
  if (call.name !== "bash" || !call.id.includes("|ctc_")) return;
  const { command } = call.arguments;
  if (typeof command !== "string" || !command.startsWith(TIMEOUT)) return;
  const end = command.indexOf("\n");
  if (end <= TIMEOUT.length) return;
  const timeout = Number(command.slice(TIMEOUT.length, end));
  if (Number.isFinite(timeout)) call.arguments = { command: command.slice(end + 1), timeout };
}
