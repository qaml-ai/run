import type { Api, Model } from "@earendil-works/pi-ai";
import { defineExtension, section, type Extension, type ModelRef } from "@earendil-works/pi-durable";

/**
 * Answer headroom for Claude models that choose their own thinking length.
 *
 * On Anthropic's adaptive-thinking models (Claude Sonnet 5.5, Opus 5.5, Fable 5.x, Haiku 5.5, Sonnet 5, Opus 4.6 to
 * 5) nothing bounds thinking inside one response except `max_tokens`, which caps thinking and answer together:
 * - `thinking: {type: "enabled", budget_tokens}` is rejected with a 400 on these models, and adaptive thinking takes
 *   no budget ("You don't set a thinking token budget": platform.claude.com/docs/en/build-with-claude/
 *   thinking-steering-and-cost#cost-control);
 * - `output_config.effort` is soft guidance, and at `max` it means "no constraint on thinking length";
 * - `output_config.task_budget` (beta) spans a whole agentic turn (every request until a user message without tool
 *   results, which for camelRun is the whole run), not one response, and a budget smaller than the run makes the
 *   model stop early.
 * The model is not told `max_tokens` either, so at `xhigh` and `max` it can think until the limit and stop with
 * nothing kept (claude-sonnet-5-5 at `max`, 2026-12-08: 128k tokens of thinking in one response, twice).
 *
 * What camelRun can do is tell the model the limit and how much of it to leave for the answer: Anthropic's own
 * remedy for long thinking at `xhigh` and `max` is a note that everything in one reply, reasoning included, counts
 * toward a single limit of about `max_tokens`. For an agent on such a model at `xhigh` or `max` this extension adds
 * the `output_limit` system prompt section with the request's limit (the model's `maxTokens`, which pi-ai sends as
 * `max_tokens`) and a reasoning ceiling `ANSWER_HEADROOM_TOKENS` below it. Levels up to `high`, other models and
 * models pi-ai runs on a thinking budget (it budgets them itself) get nothing: their prompts are unchanged.
 *
 * The section depends only on the agent's model and configured thinking level, so it is the same text on every
 * request: pi-durable writes it once as a `pi.system` entry (append-only, so the prompt cache and the preserved
 * thinking of earlier turns stay valid) and only an agent change rewrites it. The level an output limit continuation
 * runs at (`continuationReasoning` in length-guard.ts) changes the request, not the agent, so it does not touch it.
 *
 * This is guidance, not a hard bound: the length guard (length-guard.ts) remains the backstop for a response that still
 * reaches the limit with nothing to show.
 */

/**
 * Tokens of one response kept for the answer or tool call after the reasoning: 16,384, pi-durable's default
 * `reserveTokens` (`PI_COMPACT_RESERVE_TOKENS` in models.ts), the room camelRun already keeps in the context window for
 * one reply. Reserving the same here means a reply that fits this headroom also fits the window: a complete tool call
 * that writes a source file of about 60 KB, or a long final answer. Against Sonnet 5.5's 128,000 it leaves 111,616
 * tokens of reasoning per response, far more than effort `high` uses on our runs.
 */
export const ANSWER_HEADROOM_TOKENS = 16_384;

/** Thinking levels at which an adaptive model may think without regard to the output limit. */
export const LONG_THINKING_LEVELS: ReadonlySet<string> = new Set(["xhigh", "max"]);

/** The `output_limit` section key. */
export const OUTPUT_LIMIT_SECTION_KEY = "output_limit";

/**
 * Claude models pi-ai sends with adaptive thinking on Bedrock Converse (`supportsAdaptiveThinking` in pi-ai's
 * bedrock-converse-stream.js; `opus-5` also matches `opus-5-5`).
 */
const BEDROCK_ADAPTIVE_CLAUDE = /claude-(?:opus-4-[678]|opus-5|sonnet-4-6|sonnet-5|haiku-5|fable-5|mythos)/i;

type ModelShape = Pick<Model<Api>, "api" | "id" | "reasoning" | "maxTokens"> & { compat?: unknown };

/**
 * Whether pi-ai sends this model adaptive thinking, where the model sets its own thinking length: the Anthropic
 * Messages API with the catalog's `compat.forceAdaptiveThinking` (pi-ai's `streamSimple` branch for it), or a Claude 4.6+
 * model on Bedrock Converse. Anthropic models without the flag run on `budget_tokens`, which pi-ai fits under
 * `max_tokens` with room for the answer (`adjustMaxTokensForThinking`).
 */
export function choosesOwnThinkingLength(model: ModelShape): boolean {
  if (!model.reasoning) return false;
  if (model.api === "anthropic-messages") {
    return (model.compat as { forceAdaptiveThinking?: unknown } | undefined)?.forceAdaptiveThinking === true;
  }
  if (model.api === "bedrock-converse-stream") return BEDROCK_ADAPTIVE_CLAUDE.test(model.id);
  return false;
}

export interface OutputHeadroom {
  /** The response's output limit: the model's `maxTokens`, sent as `max_tokens`. */
  limit: number;
  /** Tokens kept for the answer or tool call. */
  headroom: number;
  /** `limit - headroom`: the most a response should spend reasoning. */
  reasoningCeiling: number;
}

/**
 * The headroom for an agent's model and thinking level, or undefined when the model budgets its own thinking below the
 * limit already or the level does not think at length. On a small limit (a tenant-declared model) the headroom is at
 * most a quarter of it, so reasoning keeps most of the response.
 */
export function outputHeadroom(model: ModelShape | undefined, thinkingLevel: string | undefined): OutputHeadroom | undefined {
  if (!model || !thinkingLevel || !LONG_THINKING_LEVELS.has(thinkingLevel)) return undefined;
  if (!choosesOwnThinkingLength(model)) return undefined;
  return answerRoom(model.maxTokens);
}

/** Also used for Gemini's explicit budget, against the actual context-clamped output limit. */
export function answerRoom(maxTokens: number): OutputHeadroom | undefined {
  const limit = Math.floor(maxTokens);
  if (!Number.isFinite(limit) || limit <= 0) return undefined;
  const headroom = Math.min(ANSWER_HEADROOM_TOKENS, Math.floor(limit / 4));
  if (headroom <= 0) return undefined;
  return { limit, headroom, reasoningCeiling: limit - headroom };
}

const count = (n: number) => n.toLocaleString("en-US");

/**
 * The `output_limit` section text: the limit, the share kept for the answer or tool call, and a step-at-a-time habit,
 * stated plainly. It never asks the model to show, recall or resume its reasoning (see `lengthContinuationMessage`).
 */
export function outputLimitNote(h: OutputHeadroom): string {
  return [
    `Each response you write, including any thinking before it, is limited to about ${count(h.limit)} output tokens.`,
    "A response that reaches the limit before it contains an answer or a tool call is discarded.",
    `Leave at least ${count(h.headroom)} of those tokens for the answer or tool call, so keep the thinking in one`,
    `response under about ${count(h.reasoningCeiling)} tokens. On long tasks, take one step at a time: decide the next`,
    "step, make the tool call, and look at its result before planning further.",
  ].join(" ");
}

/** Resolves an agent's model to its pi-ai definition (the engine's installed models). */
export type ModelLookup = (ref: ModelRef) => ModelShape | undefined;

/**
 * The `output_limit` section: `outputLimitNote` for the agent's model and thinking level when `outputHeadroom` applies,
 * nothing otherwise.
 */
export function outputHeadroomExtension(lookup: ModelLookup): Extension {
  return defineExtension({
    name: "camelrun-output-headroom",
    sections: [
      section(OUTPUT_LIMIT_SECTION_KEY, ({ agent }) => {
        if (!agent.model) return undefined;
        const h = outputHeadroom(lookup(agent.model), agent.thinkingLevel);
        return h ? outputLimitNote(h) : undefined;
      }),
    ],
  });
}
