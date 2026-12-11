/** Shared by agent prompts, workflow scripts and hosted MCP discovery. */
export const DECISION_MODELS_DOC =
  "Default cloudflare/clef-2 (Workers AI). Alternatives: cloudflare/clef, cloudflare/clef-omni, cloudflare/clef-flash, cloudflare/typesafe/jev-1.14.0, openrouter/typesafe/jev-1.14 and openrouter/typesafe/jev-1.13.";
export const DECIDE_DOC =
  'Classify with await camelrun.decide({ input: "refund", choices: ["billing", "support"] }). Returns choice, confidence, scores, model and costUsd. Also accepts { state, questions } or { items }. Optional model. ' + DECISION_MODELS_DOC;
