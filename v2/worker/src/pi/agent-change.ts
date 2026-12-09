import { defineExtension, section, type AgentChange, type Extension } from "@earendil-works/pi-durable";
import { agentInstructionsWithRepos, type AgentGitHubRepo } from "../lib/github-repos.ts";
import { composeInstructionsWithLanguage } from "../lib/language.ts";

export function buildAgentChangePayload(params: {
  model: AgentChange["model"];
  thinkingLevel: AgentChange["thinkingLevel"];
  instructions: string | null | undefined;
  language: string | null | undefined;
  tools: AgentChange["tools"];
  maxTurns?: number;
  /** The system prompt goes out as written, in the `system_prompt` section (`systemPromptSection`), not here. */
  verbatimInstructions?: boolean;
}): AgentChange {
  return {
    model: params.model,
    thinkingLevel: params.thinkingLevel,
    // pi renders `instructions` as a tagged `<instructions>\n…\n</instructions>` section; null clears it.
    instructions: params.verbatimInstructions ? null : composeInstructionsWithLanguage(params.instructions, params.language),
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

/** Key prefixes of the keyed agents behind the Managed Agents (`cma_<session>`) and OpenAI Agents (`oai_<session>`) facades. */
const FACADE_AGENT_KEY = /^(cma|oai)_/;

/**
 * Whether an agent's system prompt is sent verbatim: the agents behind the compatibility facades. A Managed Agents or
 * OpenAI Agents user wrote `system` / `instructions` for a platform that passes it to the model as is, so camelRun
 * does too, without its `<instructions>` tag. Native agents keep the tagged section.
 */
export function sendsInstructionsVerbatim(cfg: { key: string }): boolean {
  return FACADE_AGENT_KEY.test(cfg.key);
}

/** The untagged section key that carries a verbatim system prompt. */
export const SYSTEM_PROMPT_SECTION_KEY = "system_prompt";

/**
 * The `system_prompt` section: the agent's instructions (and language note) exactly as configured, untagged, for an
 * agent that `sendsInstructionsVerbatim`; nothing for any other agent, whose instructions travel in pi's tagged
 * `instructions` section. `readConfig` reads the agent's current config at render time.
 */
export function systemPromptExtension(
  readConfig: () => { key: string; instructions: string | null | undefined; language?: string | null; githubRepos?: AgentGitHubRepo[] } | null,
  readReused: () => ReadonlySet<string> = () => new Set(),
): Extension {
  return defineExtension({
    name: "camelrun-system-prompt",
    sections: [
      section(
        SYSTEM_PROMPT_SECTION_KEY,
        () => {
          const cfg = readConfig();
          if (!cfg || !sendsInstructionsVerbatim(cfg)) return undefined;
          // `githubRepos` gets its note here too (a native agent keyed like a facade one).
          const instructions = cfg.githubRepos?.length ? agentInstructionsWithRepos(cfg.instructions ?? "", cfg.githubRepos, readReused()) : cfg.instructions;
          return composeInstructionsWithLanguage(instructions, cfg.language ?? null) ?? undefined;
        },
        { tag: false },
      ),
    ],
  });
}
