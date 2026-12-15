import * as z from "zod";
import { runWorkersAi } from "./decision-classifiers.ts";
import {
  checkEstimatedCost, decisionId, mapDecisionHostError, platformBudgetUsd, validateCommonOptions, withDecisionSettlement,
} from "./decisions.ts";
import { EGRESS_DEADLINES } from "./lib/egress.ts";
import { lazy } from "./lib/lazy.ts";
import { DeadlineError, withTimeout } from "./lib/reliable.ts";
import { ApiError, estimateTokens, type Env } from "./types.ts";

export const EXTRACTION_MODELS = {
  "cloudflare/clairic": { wireId: "@cf/cloudflare/clairic", selector: "clairic", inputPerMillion: 0.24 },
  "cloudflare/clairic-flash": { wireId: "@cf/cloudflare/clairic-flash", selector: "clairic-flash", inputPerMillion: 0.10 },
} as const;

const MAX_EXTRACTION_BYTES = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

const extractionSchema = lazy(() => {
  const images = z.array(z.union([
    z.string().regex(/^data:image\/(png|jpeg|webp);base64,/i),
    z.strictObject({
      content_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
      base64: z.string(),
      rotation: z.literal([0, 90, 180, 270]).optional(),
    }),
  ]));
  const documents = z.array(z.union([
    z.string().regex(/^data:application\/pdf;base64,/i),
    z.strictObject({ content_type: z.literal("application/pdf"), base64: z.string() }),
  ]));
  return z.strictObject({
    model: z.enum(["cloudflare/clairic", "cloudflare/clairic-flash"]).optional(),
    state: z.string().optional(),
    images: images.optional(),
    documents: documents.optional(),
    fields: z.record(z.string().min(1), z.looseObject({ type: z.string().min(1) })),
    reference_date: z.iso.date().optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    maxUsd: z.number().optional(),
  });
});

function validateFile(file: string | { base64: string }) {
  const data = typeof file === "string" ? file.slice(file.indexOf(",") + 1) : file.base64;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (Math.floor(data.length * 3 / 4) - padding > MAX_FILE_BYTES) {
    throw new ApiError(413, "payload_too_large", "Each image or PDF may contain at most 4 MiB");
  }
  if (!data || data.length % 4 === 1 || (padding && data.length % 4) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new ApiError(400, "invalid_request", "Expected an embedded base64 image or PDF");
  }
}

const resultSchema = lazy(() => z.object({
  model: z.string(),
  answers: z.record(z.string(), z.looseObject({ type: z.string(), value: z.json() })),
  state_text: z.string().optional(),
  truncated: z.boolean(),
}));
const usageSchema = lazy(() => z.looseObject({
  input_tokens: z.int().positive(),
  output_tokens: z.int().nonnegative(),
  passes: z.int().positive().optional(),
}));

export async function runExtraction(
  env: Env,
  tenantId: string,
  raw: unknown,
  opts: {
    signal?: AbortSignal;
    actor?: string;
    onCost?: (usd: number) => void;
    waitUntil?: (work: Promise<void>) => void;
  } = {},
) {
  const { signal } = opts;
  const start = Date.now();
  // Reject by length before serializing or building a Zod union error for every malformed item.
  // Each PDF contributes at least one page. Workers AI checks the rendered total.
  if (raw && typeof raw === "object") {
    const { images, documents } = raw as Record<string, unknown>;
    const count = (Array.isArray(images) ? images.length : 0) + (Array.isArray(documents) ? documents.length : 0);
    if (count > 32) throw new ApiError(400, "invalid_request", "At most 32 images and PDF pages combined");
  }
  if (new TextEncoder().encode(JSON.stringify(raw)).length > MAX_EXTRACTION_BYTES) {
    throw new ApiError(413, "payload_too_large", "Extraction body exceeds 16 MiB");
  }
  const parsed = extractionSchema().safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new ApiError(400, "invalid_request", `${issue.path.join(".") || "extraction"}: ${issue.message}`);
  }
  const { model = "cloudflare/clairic", maxUsd, ...input } = parsed.data;
  const files = [...(input.images ?? []), ...(input.documents ?? [])];
  for (const file of files) validateFile(file);
  if (!files.length && !input.state?.trim()) throw new ApiError(400, "invalid_request", "Provide state, images or documents");
  const specs = Object.values(input.fields);
  if (!specs.length) throw new ApiError(400, "invalid_request", "Provide at least one field");

  const { selector, wireId, inputPerMillion } = EXTRACTION_MODELS[model];
  const costUsd = (tokens: number) => Number((tokens * inputPerMillion / 1_000_000).toFixed(8));
  const common = validateCommonOptions({ actor: opts.actor, maxUsd });
  const budget = await platformBudgetUsd(env, tenantId, model, "extraction", common.maxUsd);
  if (budget !== undefined) {
    // Each text field needs a pass. Other fields can share one. The provider tokenizes rendered media.
    const text = specs.filter(s => s.type === "text").length;
    const passes = text + Number(text < specs.length);
    // Minimum image estimate: 256x256 at 32px per patch, plus two markers.
    const inputTokens = estimateTokens(JSON.stringify(input.fields)) + passes * (estimateTokens(input.state ?? "") + files.length * 66);
    checkEstimatedCost(costUsd(inputTokens), budget, "Estimated extraction cost exceeds available budget");
  }

  // MONEY: AI.run cannot be cancelled. Keep metering and settlement on the binding promise,
  // and apply the deadline only to the caller waiting for it.
  const inferAndSettle = () => withDecisionSettlement({
    env, tenantId, model, actor: common.actor, isByok: false, decisionId: decisionId(), surface: "extraction",
  }, async record => {
    const output = await mapDecisionHostError(signal, async () => {
      try {
        return await runWorkersAi(env, wireId, { ...input, model: selector });
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (status === 400 || status === 422) throw new ApiError(400, "invalid_request", "Clairic rejected the extraction input");
        throw error;
      }
    });
    const metering = usageSchema().safeParse((output as { usage?: unknown } | null)?.usage);
    if (!metering.success) throw new ApiError(502, "model_error", "Clairic returned invalid usage");
    const usage = metering.data;
    // MONEY: input_tokens already includes all passes. Output tokens are free.
    const cost = costUsd(usage.input_tokens);
    record({ inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cacheReadTokens: 0, costUsd: cost });
    opts.onCost?.(cost);
    const result = resultSchema().safeParse(output);
    // Cloudflare's example returns "clairic", its output schema says "clairic-27b".
    if (!result.success || (result.data.model !== selector && !(selector === "clairic" && result.data.model === "clairic-27b"))) {
      throw new ApiError(502, "model_error", "Unexpected Clairic response");
    }
    return { ...result.data, model, host: "cloudflare" as const, usage, costUsd: cost, ms: Date.now() - start };
  });

  try {
    return await withTimeout(() => {
      const work = inferAndSettle();
      opts.waitUntil?.(work.then(() => {}, () => {}));
      return work;
    }, EGRESS_DEADLINES.decisionsMs, "Clairic extraction", { signal });
  } catch (error) {
    if (error instanceof DeadlineError) throw new ApiError(408, "deadline_exceeded", "Extraction exceeded its deadline");
    throw error;
  }
}
