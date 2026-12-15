import type { Api, Model, Tool, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { CODEMODE_SOURCE_GRAMMAR } from "@earendil-works/pi-codemode/source";
import { APPLY_PATCH_DESCRIPTION, APPLY_PATCH_GRAMMAR, APPLY_PATCH_INSTRUCTIONS } from "./apply-patch-grammar.ts";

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

export function supportsApplyPatch(model: Pick<Model<Api>, "provider" | "api" | "id">): boolean {
  return (model.provider === "openai" || model.provider === "azure") &&
    (model.api === "openai-responses" || model.api === "azure-openai-responses") &&
    Number(/^gpt-(\d+)/.exec(model.id)?.[1]) >= 5;
}

export function responsesCodeTools(model: Model<Api>, context: TranscriptContext) {
  const patchModel = supportsApplyPatch(model);
  const sourceModel = patchModel && /^gpt-6(?:\.\d+)?-(?:astra|sol|luna)(?:-|$)/.test(model.id);

  // Pi replays every call by name. Keep a name on JSON if any declaration or prior call is incompatible
  // (e.g. an invalid argument followed by a validation error). A compacted baseline is a system message too.
  const candidates = new Map<string, { field: string; grammar: string }>();
  if (sourceModel) {
    candidates.set("bash", { field: "command", grammar: BASH_SOURCE });
    candidates.set("codemode", { field: "code", grammar: CODEMODE_SOURCE_GRAMMAR });
  }
  if (patchModel) candidates.set("apply_patch", { field: "patch", grammar: APPLY_PATCH_GRAMMAR });
  const enabled = new Set<string>();
  // Pi persists declarations without their extension names. Track only the built-in and its
  // removals so a tenant's own apply_patch({ patch }) stays a regular function after a switch.
  const patchDeclarations = new Set<{ name: string }>();
  let activePatch: Tool | undefined;
  for (const message of context.messages) {
    if (message.role === "system") {
      for (const removed of message.toolsRemoved ?? []) if (removed.name === "apply_patch" && activePatch) {
        patchDeclarations.add(removed);
        activePatch = undefined;
      }
      for (const tool of message.toolsAdded ?? []) {
        if (tool.name === "apply_patch") {
          activePatch = tool.description === APPLY_PATCH_DESCRIPTION && matches(tool, "patch") ? tool : undefined;
          if (activePatch) patchDeclarations.add(tool);
          else candidates.delete(tool.name);
        }
        const candidate = candidates.get(tool.name);
        if (candidate && matches(tool, candidate.field)) enabled.add(tool.name);
        else candidates.delete(tool.name);
      }
    }
    if (candidates.size && message.role === "assistant") for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const candidate = candidates.get(block.name);
      if (candidate && typeof block.arguments?.[candidate.field] !== "string") candidates.delete(block.name);
    }
  }
  // Astra can send every historical declaration in place. Filter both additions and removals on the
  // request copy only, keeping edit registered for execution and leaving prior calls/results paired.
  const hideEdit = patchModel && !!activePatch;
  const visible = (tool: { name: string }) => hideEdit ? tool.name !== "edit" : !patchDeclarations.has(tool);
  const customBash = enabled.has("bash") && candidates.has("bash");
  const customSource = customBash || (enabled.has("codemode") && candidates.has("codemode"));
  const custom = customSource || (hideEdit && candidates.has("apply_patch"));
  if (!custom && !patchDeclarations.size) return { model, context };

  // Enabling grammar for patch must neither opt other tools in nor disable pi's native codemode
  // grammar on models whose catalog already enabled it (including Terra).
  const nativeGrammar = !customSource && model.compat && "supportsOpenAIGrammarTools" in model.compat &&
    model.compat.supportsOpenAIGrammarTools;
  function codeTool(tool: Tool): Tool {
    if (!custom) return tool;
    const candidate = candidates.get(tool.name);
    if (!candidate) {
      if (nativeGrammar) return tool;
      const sampling = tool.constrainedSampling;
      return sampling && sampling.type === "grammar" ? { ...tool, constrainedSampling: false } : tool;
    }
    const bash = tool.name === "bash";
    return {
      ...tool,
      description: tool.description + (bash ? ` Send literal shell source. For a timeout in seconds, put \`${TIMEOUT}30\` on its own first line.` : ""),
      constrainedSampling: { type: "grammar", variants: { openai_lark: candidate.grammar } },
    };
  }
  const messages = context.messages.map(message => {
    if (message.role === "system") return {
      ...message,
      // Responses custom tools have no parameter descriptions. Put the Codex prompt section
      // alongside the active declaration, before any caller-supplied instructions.
      ...(hideEdit && candidates.has("apply_patch") && message.toolsAdded?.some(t => t === activePatch)
        ? { sections: { apply_patch: APPLY_PATCH_INSTRUCTIONS, ...message.sections } } : {}),
      toolsAdded: message.toolsAdded?.filter(visible).map(codeTool),
      toolsRemoved: message.toolsRemoved?.filter(visible),
    };
    if (!customBash || message.role !== "assistant" || !message.content.some(b => b.type === "toolCall" && b.name === "bash" && b.arguments.timeout != null)) return message;
    return { ...message, content: message.content.map(b => {
      if (b.type !== "toolCall" || b.name !== "bash" || typeof b.arguments.timeout !== "number") return b;
      return { ...b, arguments: { ...b.arguments, command: TIMEOUT + b.arguments.timeout + "\n" + b.arguments.command } };
    }) };
  });
  return {
    model: custom ? { ...model, compat: { ...model.compat, supportsOpenAIGrammarTools: true } } : model,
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
