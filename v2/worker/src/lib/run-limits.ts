import { accountSettingsPatch, type AccountSettingsPatch, ApiError } from "../types.ts";

export interface RunLimitsConfig {
  /** Per-run cost cap in USD (null = unlimited). */
  maxCostUsd?: number | null;
  /** Cumulative output tokens across the run (null = unlimited). */
  maxOutputTokens?: number | null;
  /** Output tokens per model turn (null = catalog ceiling only). */
  maxTurnOutputTokens?: number | null;
  /** Seconds without provider stream activity (null = disabled). */
  streamIdleTimeoutSeconds?: number | null;
  /** Wall-clock seconds per model stream (null = disabled). */
  maxTurnDurationSeconds?: number | null;
  /** Consecutive identical tool rounds (null = disabled). */
  maxIdenticalToolCalls?: number | null;
}

export interface ResolvedRunLimits extends Required<RunLimitsConfig> {}

export const PLATFORM_DEFAULT_RUN_LIMITS: ResolvedRunLimits = {
  maxCostUsd: null,
  maxOutputTokens: null,
  maxTurnOutputTokens: null,
  streamIdleTimeoutSeconds: 300,
  maxTurnDurationSeconds: null,
  maxIdenticalToolCalls: 4,
};

const keys = Object.keys(PLATFORM_DEFAULT_RUN_LIMITS) as (keyof RunLimitsConfig)[];
const ranges = {
  maxOutputTokens: [1, 10_000_000],
  maxTurnOutputTokens: [1, 10_000_000],
  streamIdleTimeoutSeconds: [1, 3600],
  maxTurnDurationSeconds: [1, 7200],
  maxIdenticalToolCalls: [2, 100],
} as const;

export function normalizeRunLimitsConfig(
  raw: unknown,
  opts?: { allowZeroCost?: boolean; preserveEmpty?: boolean; fieldName?: string },
): RunLimitsConfig | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const field = opts?.fieldName ?? "runLimits";
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", `${field} must be an object or null`);
  }
  const out: RunLimitsConfig = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!Object.hasOwn(PLATFORM_DEFAULT_RUN_LIMITS, name)) {
      throw new ApiError(400, "invalid_request", `Unknown ${field} field '${name}'`);
    }
    const key = name as keyof RunLimitsConfig;
    if (value === undefined) continue;
    if (value !== null) {
      if (key === "maxCostUsd") {
        if (!Number.isFinite(value) || (opts?.allowZeroCost ? value < 0 : value <= 0)) {
          throw new ApiError(400, "invalid_spend_limit", `${field}.${key} must be a finite ${opts?.allowZeroCost ? "non-negative" : "positive"} number or null`);
        }
      } else {
        const [min, max] = ranges[key];
        if (!Number.isSafeInteger(value) || value < min || value > max) {
          throw new ApiError(400, "invalid_request", `${field}.${key} must be an integer from ${min} to ${max} or null`);
        }
      }
    }
    out[key] = value;
  }
  return opts?.preserveEmpty || Object.keys(out).length ? out : null;
}

export function extractRunLimitsOverride(body: Record<string, unknown> | null | undefined): RunLimitsConfig | null {
  if (!body) return null;
  const opts = { allowZeroCost: true, preserveEmpty: true };
  const nested = normalizeRunLimitsConfig(body.runLimits, opts);
  const { spendLimitUsd, maxCostUsd } = body;
  if (spendLimitUsd !== undefined && maxCostUsd !== undefined && spendLimitUsd !== maxCostUsd) {
    throw new ApiError(400, "invalid_spend_limit", "`spendLimitUsd` and `maxCostUsd` must match when both are provided");
  }
  const raw: Record<string, unknown> = {};
  for (const key of keys) if (body[key] !== undefined) raw[key] = body[key];
  if (spendLimitUsd !== undefined) raw.maxCostUsd = spendLimitUsd;
  if (!Object.keys(raw).length) return nested ?? null;
  return { ...nested, ...normalizeRunLimitsConfig(raw, opts) };
}

export function parseStoredRunLimits(raw: string | null | undefined): RunLimitsConfig | null {
  return raw ? JSON.parse(raw) : null;
}

export function resolveRunLimits(sources: {
  run?: RunLimitsConfig | null;
  agent?: RunLimitsConfig | null;
  tenant?: RunLimitsConfig | null;
  platform?: ResolvedRunLimits;
}): ResolvedRunLimits {
  const out = { ...(sources.platform ?? PLATFORM_DEFAULT_RUN_LIMITS) };
  for (const source of [sources.tenant, sources.agent, sources.run]) {
    if (source) for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

export function parseAccountSettingsPatch(body: unknown): AccountSettingsPatch {
  const patch = accountSettingsPatch(body);
  const settings = body as Record<string, unknown>;
  if ("runLimits" in settings) patch.runLimits = normalizeRunLimitsConfig(settings.runLimits);
  return patch;
}
