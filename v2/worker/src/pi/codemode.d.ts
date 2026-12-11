/** Host global available inside an agent's codemode script. */
declare namespace camelrun {
  type EmbeddedFile = string | { content_type: string; base64: string; rotation?: 0 | 90 | 180 | 270 };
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
