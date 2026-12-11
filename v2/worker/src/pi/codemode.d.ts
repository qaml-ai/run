/** Available by default in codemode. An agent's builtinTools allowlist must include each full helper name. */
declare namespace camelrun {
  type ScriptInput<T> = Omit<T, "keyScope" | "actor" | "subject">;
  /** Requires camelrun.decide when builtinTools is set. Defaults to cloudflare/clef-2. */
  function decide(input: ScriptInput<import("../decisions.ts").DecisionRequest>): Promise<import("../decisions.ts").DecisionResponse>;
  function decide(input: ScriptInput<import("../decisions.ts").StructuredDecisionRequest>): Promise<import("../decisions.ts").StructuredDecisionResponse>;
  function decide(input: ScriptInput<import("../decisions.ts").StructuredDecisionBatchRequest>): Promise<import("../decisions.ts").StructuredDecisionBatchResponse>;

  type EmbeddedFile = string | { content_type: string; base64: string; rotation?: 0 | 90 | 180 | 270 };
  /** Requires camelrun.extract when builtinTools is set. */
  function extract(input: {
    model?: "cloudflare/clairic" | "cloudflare/clairic-flash";
    state?: string;
    images?: EmbeddedFile[];
    documents?: EmbeddedFile[];
    fields: Record<string, { type: string; [option: string]: unknown }>;
    reference_date?: string;
    options?: Record<string, unknown>;
    maxUsd?: number;
  }): Promise<{
    model: string;
    host: "cloudflare";
    answers: Record<string, { type: string; value: unknown; [key: string]: unknown }>;
    truncated: boolean;
    state_text?: string;
    usage: { input_tokens: number; output_tokens: number; passes?: number; [key: string]: number | undefined };
    costUsd: number;
    ms: number;
  }>;
}
