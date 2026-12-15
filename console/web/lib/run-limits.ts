import type { RunLimitsConfig } from "./api";

export type LimitDraft = Partial<Record<keyof RunLimitsConfig, string>>;

export const limitFields = [
  { key: "maxCostUsd", label: "Cost per run (USD)", fallback: "unlimited" },
  { key: "maxOutputTokens", label: "Output tokens per run", fallback: "unlimited", min: 1, max: 10_000_000 },
  { key: "maxTurnOutputTokens", label: "Output tokens per turn", fallback: "unlimited", min: 1, max: 10_000_000 },
  { key: "streamIdleTimeoutSeconds", label: "Stream idle timeout (seconds)", fallback: "300", min: 1, max: 3600 },
  { key: "maxTurnDurationSeconds", label: "Turn duration (seconds)", fallback: "unlimited", min: 1, max: 7200 },
  { key: "maxIdenticalToolCalls", label: "Identical tool rounds", fallback: "4", min: 2, max: 100 },
] as const;

export function limitText(value: number | null | undefined) {
  return value === null ? "unlimited" : value === undefined ? "" : String(value);
}

export function sameLimits(a?: RunLimitsConfig | null, b?: RunLimitsConfig | null) {
  return limitFields.every(({ key }) => a?.[key] === b?.[key]);
}

// The API replaces the whole object. Preserve untouched overrides, including explicit opt-outs.
export function parseLimits(saved: RunLimitsConfig | null | undefined, draft: LimitDraft) {
  const next = { ...saved };
  const errors: LimitDraft = {};
  for (const field of limitFields) {
    const key = field.key;
    const text = draft[key]?.trim();
    if (text === undefined) continue;
    if (!text) {
      delete next[key];
    } else if (text.toLowerCase() === "unlimited") {
      next[key] = null;
    } else {
      const value = Number(text);
      if (field.key === "maxCostUsd") {
        if (!Number.isFinite(value) || value <= 0) errors[key] = "Enter a cost greater than zero.";
      } else if (!Number.isInteger(value) || value < field.min || value > field.max) {
        errors[key] = `Enter a whole number from ${field.min} to ${field.max}.`;
      }
      if (!errors[key]) next[key] = value;
    }
  }
  const invalid = Object.keys(errors).length > 0;
  return {
    errors: invalid ? errors : undefined,
    changed: invalid || sameLimits(saved, next) ? undefined : Object.keys(next).length ? next : null,
  };
}
