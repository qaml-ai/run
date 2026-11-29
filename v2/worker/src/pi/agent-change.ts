import type { AgentChange } from "@earendil-works/pi-durable";
import { composeInstructionsWithLanguage } from "../lib/language.ts";

export function buildAgentChangePayload(params: {
  model: AgentChange["model"];
  thinkingLevel: AgentChange["thinkingLevel"];
  instructions: string | null | undefined;
  language: string | null | undefined;
  tools: AgentChange["tools"];
  maxTurns?: number;
}): AgentChange {
  return {
    model: params.model,
    thinkingLevel: params.thinkingLevel,
    instructions: composeInstructionsWithLanguage(params.instructions, params.language),
    tools: params.tools,
    // Default to unlimited turns (null clears any previously persisted maxTurns on existing agents);
    // explicit per-run maxSteps still applies when provided, and spendLimit guards runaway cost.
    maxTurns: params.maxTurns ?? null,
  };
}

export function agentChangeFingerprint(change: AgentChange): string {
  const toolNames = Array.isArray(change.tools) ? change.tools.map((t) => t.name) : change.tools;
  return JSON.stringify({
    model: change.model,
    thinkingLevel: change.thinkingLevel,
    instructions: change.instructions,
    tools: toolNames,
    maxTurns: change.maxTurns,
  });
}
