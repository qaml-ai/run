import * as z from "zod";
import { lazy } from "../lib/lazy.ts";
import { apiError } from "../lib/error-codes.ts";
import { redactSecretPatterns } from "../lib/secret-patterns.ts";
import type { EvalSet } from "./types.ts";

// Only public identifiers cross the export boundary. Never interpolate patch values or validation errors.
const publicId = (s: string) => /^[\w.-]{1,128}$/.test(s) && redactSecretPatterns(s) === s;
const request = lazy(() => {
  const identifier = z.string().refine(publicId);
  const names = z.array(z.string().trim().min(1));
  return z.strictObject({
    id: identifier.optional(),
    target: z.union([z.strictObject({ agent: identifier }), z.strictObject({ definitionSlug: identifier })]),
    patch: z.strictObject({
      instructions: z.string().optional(),
      model: z.string().trim().min(1).optional(),
      builtins: names.optional(),
      builtinTools: names.optional(),
      tools: z.array(z.looseObject({ name: z.string().min(1), description: z.string().optional() })).optional(),
      skills: names.optional(),
    }),
    evalSet: identifier,
    version: z.number().int().positive(),
    caseIds: z.array(identifier).nonempty().optional(),
  });
});

export function parseWorkRequest(raw: unknown) {
  const parsed = request().safeParse(raw);
  if (!parsed.success || !Object.keys(parsed.data.patch).length)
    throw apiError("invalid_request", "Provide target, nonempty variant patch, evalSet, version and optional caseIds and id");
  return parsed.data;
}

export function workBreakdown({ id, target, patch, caseIds }: z.infer<ReturnType<typeof request>>, set: EvalSet) {
  const all = set.cases.map(c => c.id);
  const required = new Set(caseIds ?? all);
  if (!publicId(set.slug) || !all.every(publicId) || [...required].some(c => !all.includes(c)))
    throw apiError("invalid_request", "Check case IDs and public identifiers for this eval set version");

  const chunks: ReturnType<typeof chunk>[] = [];
  function chunk(id: string, scope: string, paths: string[], modelClass: "fast-small" | "stronger" = "fast-small", dependsOn: string[] = []) {
    const fullSet = dependsOn.length > 0;
    return {
      id, scope, paths, dependsOn, modelClass, deliverable: "patch plus eval run ID",
      acceptance: {
        evalSet: set.slug, version: set.version, caseIds: fullSet ? all : all.filter(c => required.has(c)),
        fullSet, check: "Pass every listed case with no regression on protected cases.",
      },
    };
  }
  // Variant arrays replace entire lists. Keep list order, removals and the coupled builtin policy under one owner.
  if (patch.instructions !== undefined)
    chunks.push(chunk("instructions", "Revise the instructions to address the required cases while preserving existing behavior elsewhere.", ["/instructions"]));
  if (patch.tools)
    chunks.push(chunk("tools", patch.tools.length ? "Update the proposed custom tools and clarify when to call each one." : "Remove the custom tools.", ["/tools"]));
  if (patch.skills)
    chunks.push(chunk("skills", patch.skills.length ? "Update the skill selectors and verify they resolve for the target." : "Remove the skill selectors.", ["/skills"]));
  const policy = (["builtins", "builtinTools"] as const).filter(k => patch[k]).map(k => "/" + k);
  if (policy.length)
    chunks.push(chunk("builtins", "Review the proposed builtin access and retain only the capabilities needed for the cases.", policy, "stronger"));
  if (patch.model)
    chunks.push(chunk("model", "Compare the proposed model with the baseline for quality, latency and cost.", ["/model"], "stronger"));
  chunks.push(chunk("integrate", "Combine the reviewed patches and rerun the full eval set.", chunks.flatMap(c => c.paths), "stronger", chunks.map(c => c.id)));
  return { ...(id && { id }), target, chunks };
}
