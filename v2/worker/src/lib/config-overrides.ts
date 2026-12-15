import * as z from "zod";
import type { AgentConfig } from "../types.ts";
import { normalizeSkillSelectors } from "../skills.ts";
import { BUILTIN_SUITES, normalizeBuiltinTools, THINKING_LEVELS } from "./agent-policy.ts";
import { apiError } from "./error-codes.ts";

export type ConfigOverrides = Partial<Pick<AgentConfig,
  "instructions" | "model" | "thinkingLevel" | "skills" | "builtins" | "tools">> & { builtinTools?: string[] | null };

export function configOverrides(raw: unknown, kind: "replay" | "experiment" = "replay"): ConfigOverrides {
  const result = z.strictObject({
    instructions: z.string().optional(),
    model: z.string().trim().min(1).optional(),
    thinkingLevel: z.enum(THINKING_LEVELS).optional(),
    builtins: z.array(z.enum(BUILTIN_SUITES)).optional(),
    builtinTools: z.array(z.string()).nullable().optional(),
    skills: z.array(z.string()).optional(),
    tools: z.array(z.strictObject({
      name: z.string().regex(/^[\w.-]{1,128}$/),
      description: z.string().optional(),
      parameters: z.record(z.string(), z.unknown()).optional(),
    })).optional(),
  }).safeParse(raw === undefined ? {} : raw);
  if (!result.success) {
    const message = kind === "replay"
      ? "Replay accepts instructions, model, thinkingLevel, builtins, builtinTools, skills and tools."
      : "Invalid experiment overrides.";
    throw apiError("invalid_request", `${message} Custom tools accept only name, description and parameters.`);
  }
  const o = result.data;
  if (o.skills) o.skills = normalizeSkillSelectors(o.skills);
  if (o.builtinTools !== undefined) o.builtinTools = normalizeBuiltinTools(o.builtinTools);
  return o;
}
