/**
 * Answer headroom (`worker/src/pi/output-headroom.ts`): an agent on a Claude model that chooses its own thinking length
 * (adaptive thinking) at `xhigh` or `max` is told the response's output limit and to keep its reasoning a fixed headroom
 * below it, in a stable `output_limit` system prompt section. Every other agent's prompt is unchanged.
 *
 * Why a prompt section and not a request field: the Anthropic Messages API has no thinking budget for these models
 * (`budget_tokens` is a 400; adaptive thinking takes none), and `max_tokens` caps thinking and answer together. The end
 * to end check that the stated limit is the `max_tokens` actually sent is in facade-system-prompt.test.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { PI_COMPACT_RESERVE_TOKENS } from "../worker/src/pi/models.ts";
import {
  ANSWER_HEADROOM_TOKENS,
  choosesOwnThinkingLength,
  OUTPUT_LIMIT_SECTION_KEY,
  outputHeadroom,
  outputHeadroomExtension,
  outputLimitNote,
} from "../worker/src/pi/output-headroom.ts";

const anthropic = (id: string): Model<Api> => {
  const model = (ANTHROPIC_MODELS as Record<string, Model<Api>>)[id];
  assert.ok(model, `pi-ai's Anthropic catalog has ${id}`);
  return model;
};

const bedrock = (id: string, maxTokens = 128_000) =>
  ({ api: "bedrock-converse-stream", id, reasoning: true, maxTokens }) as const;

test("choosesOwnThinkingLength: pi-ai's adaptive-thinking Claude models, not budgeted or other models", () => {
  // The catalog flag pi-ai's anthropic-messages streamSimple branches on (adaptive thinking, effort, no budget).
  for (const id of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-1"]) {
    assert.equal(choosesOwnThinkingLength(anthropic(id)), true, id);
  }
  // pi-ai budgets these itself (thinking.type "enabled", budget_tokens fitted under max_tokens with room to answer).
  const budgeted = { ...anthropic("claude-sonnet-5-5"), compat: {} };
  assert.equal(choosesOwnThinkingLength(budgeted), false);
  // Bedrock Converse: pi-ai's own adaptive list.
  assert.equal(choosesOwnThinkingLength(bedrock("anthropic.claude-sonnet-5-5")), true);
  assert.equal(choosesOwnThinkingLength(bedrock("us.anthropic.claude-opus-5-5")), true);
  assert.equal(choosesOwnThinkingLength(bedrock("anthropic.claude-haiku-4-5")), false);
  assert.equal(choosesOwnThinkingLength(bedrock("moonshot.kimi-k3")), false);
  // Not a reasoning model, or not Anthropic's API.
  assert.equal(choosesOwnThinkingLength({ ...anthropic("claude-sonnet-5-5"), reasoning: false }), false);
  assert.equal(
    choosesOwnThinkingLength({ api: "openai-responses", id: "claude-sonnet-5-5", reasoning: true, maxTokens: 128_000, compat: { forceAdaptiveThinking: true } }),
    false,
  );
});

test("outputHeadroom: xhigh and max only, the headroom below the model's limit", () => {
  const sonnet = anthropic("claude-sonnet-5-5");
  assert.equal(sonnet.maxTokens, 128_000);
  for (const level of ["xhigh", "max"]) {
    const h = outputHeadroom(sonnet, level);
    assert.deepEqual(h, { limit: 128_000, headroom: ANSWER_HEADROOM_TOKENS, reasoningCeiling: 128_000 - ANSWER_HEADROOM_TOKENS }, level);
    assert.ok(h!.reasoningCeiling + h!.headroom === h!.limit && h!.reasoningCeiling < h!.limit);
  }
  // Normal levels keep their prompt as before.
  for (const level of ["high", "medium", "low", "minimal", "off", undefined]) {
    assert.equal(outputHeadroom(sonnet, level), undefined, String(level));
  }
  assert.equal(outputHeadroom(undefined, "max"), undefined, "an unresolved model gets nothing");
  assert.equal(outputHeadroom({ ...sonnet, compat: {} }, "max"), undefined, "a budgeted model gets nothing");
});

test("outputHeadroom: the default headroom is the room camelRun already keeps for one reply", () => {
  assert.equal(ANSWER_HEADROOM_TOKENS, 16_384);
  assert.equal(ANSWER_HEADROOM_TOKENS, PI_COMPACT_RESERVE_TOKENS);
});

test("outputHeadroom: a small or invalid limit (a tenant-declared model)", () => {
  // At most a quarter of a small limit, so reasoning keeps most of the response.
  assert.deepEqual(outputHeadroom(bedrock("anthropic.claude-sonnet-5-5", 32_000), "max"), { limit: 32_000, headroom: 8_000, reasoningCeiling: 24_000 });
  assert.deepEqual(outputHeadroom(bedrock("anthropic.claude-sonnet-5-5", 65_536), "max"), { limit: 65_536, headroom: 16_384, reasoningCeiling: 49_152 });
  for (const bad of [0, -1, 3, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(outputHeadroom(bedrock("anthropic.claude-sonnet-5-5", bad), "max"), undefined, String(bad));
  }
});

test("outputLimitNote: states the limit, the reasoning ceiling and the headroom", () => {
  const note = outputLimitNote({ limit: 128_000, headroom: 16_384, reasoningCeiling: 111_616 });
  assert.match(note, /limited to about 128,000 output tokens/);
  assert.match(note, /Leave at least 16,384 of those tokens for the answer or tool call/);
  assert.match(note, /under about 111,616 tokens/);
  // States the limit; never asks the model to show, recall or resume its reasoning (the 2026-12-08 refusal).
  assert.doesNotMatch(note, /\b(resume|continue from|where you were|reveal|show your|previous (reasoning|thinking))\b/i);
});

test("outputHeadroomExtension: the output_limit section for the agent's model and level, nothing otherwise", async () => {
  const models: Record<string, Model<Api>> = { "anthropic/claude-sonnet-5-5": anthropic("claude-sonnet-5-5") };
  const ext = outputHeadroomExtension((ref) => models[`${ref.provider}/${ref.modelId}`]);
  const [section] = ext.sections ?? [];
  assert.equal(section?.key, OUTPUT_LIMIT_SECTION_KEY);
  assert.notEqual(section?.tag, false, "tagged: <output_limit>...</output_limit>");
  const render = (model: { provider: string; modelId: string } | undefined, thinkingLevel: string) =>
    section!.render({ agent: { model, thinkingLevel } } as never, BACKGROUND_CONTEXT);

  const atMax = await render({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, "max");
  assert.equal(atMax, outputLimitNote({ limit: 128_000, headroom: 16_384, reasoningCeiling: 111_616 }));
  assert.equal(await render({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, "xhigh"), atMax, "same text at xhigh");
  // Stable: the same agent renders the same text every request (one pi.system entry, prompt cache intact).
  assert.equal(await render({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, "max"), atMax);
  assert.equal(await render({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, "high"), undefined);
  assert.equal(await render({ provider: "anthropic", modelId: "unknown" }, "max"), undefined);
  assert.equal(await render(undefined, "max"), undefined);
});
