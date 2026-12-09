/**
 * Workspace VM prewarm policy (`sandbox.prewarm` on the API, `AgentConfig.vmPrewarm` stored).
 *
 * Modes:
 * - `"auto"` (default when absent): lazy for swarms and bulk upserts, fast for single interactive bash agents.
 *   Skips speculative `upsert` prewarms, skips speculative `run` prewarms for delegated children and during
 *   concurrent tenant bursts (`PREWARM_MAX_CONCURRENT_AGENTS`), keeps `run` prewarm for single/low-concurrency
 *   interactive agents (bounded by `PREWARM_MAX_UNUSED`), and always overlaps VM boot as soon as a model streams
 *   a `bash` tool call (`trigger: "toolcall"`).
 * - `"always"`: eagerly prewarms on `upsert`, `run`, and streamed `bash` tool calls, bypassing child/burst/unused
 *   gating (still respects deployment kill-switch `CAMELFS_PREWARM=off` and whether `bash` is enabled).
 * - `"never"`: never prewarms (`upsert`, `run`, or `toolcall`); the VM boots strictly when a command executes.
 */
import { ApiError } from "../types.ts";

export const VM_PREWARM_MODES = ["auto", "always", "never"] as const;
export type VmPrewarmMode = (typeof VM_PREWARM_MODES)[number];

export function isVmPrewarmMode(v: unknown): v is VmPrewarmMode {
  return typeof v === "string" && (VM_PREWARM_MODES as readonly string[]).includes(v);
}

/**
 * Validates `sandbox.prewarm` on an agent or definition write: `"auto"`, `"always"`, `"never"`, or `null`/absent for
 * the default (`"auto"`). Anything else throws `400 invalid_prewarm_mode`.
 */
export function normalizeVmPrewarm(raw: unknown, field = "sandbox.prewarm"): VmPrewarmMode | null {
  if (raw === null || raw === undefined) return null;
  if (!isVmPrewarmMode(raw)) {
    throw new ApiError(
      400,
      "invalid_prewarm_mode",
      `\`${field}\` must be one of ${VM_PREWARM_MODES.join(", ")}, or null for the default`,
    );
  }
  return raw;
}
