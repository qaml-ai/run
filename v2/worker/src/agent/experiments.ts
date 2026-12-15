// V2-L54. Pin only the patch. The agent's stored configuration remains the source of control.
import { createHash } from "node:crypto";
import type { ConfigOverrides } from "../lib/config-overrides.ts";
import { apiError } from "../lib/error-codes.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { AgentConfig } from "../types.ts";
import type { Agent } from "./context.ts";

export function experimentArm(id: string, subject: string, candidatePercent: number) {
  const bucket = createHash("sha256").update(id + "\0" + subject).digest().readUInt32BE();
  return bucket / 2 ** 32 * 100 < candidatePercent ? "candidate" as const : "control" as const;
}

// A browser loads pages, scripts and subresources from any host and can be the account's own (cdp); checking
// the navigation URL would not keep it to the allowed hosts. Refused rather than enforced in part.
export function assertBrowserNetwork(cfg: AgentConfig) {
  if (cfg.network && cfg.builtins.includes("browser") && (!cfg.builtinTools || cfg.builtinTools.some(t => t.startsWith("browser")))) {
    throw apiError("invalid_request", "`network` cannot limit the `browser` builtin yet; remove `browser` from `builtins` or clear `network`");
  }
}

export function candidateConfig(cfg: AgentConfig, patch: ConfigOverrides): AgentConfig {
  const next = { ...cfg, ...patch, builtinTools: patch.builtinTools === null ? undefined : patch.builtinTools ?? cfg.builtinTools };
  assertBrowserNetwork(next);
  return next;
}

export async function assignExperiment(t: Agent, cfg: AgentConfig, actor?: string) {
  const exp = await getTenantStub(t.env, cfg.tenantId).runningExperiment(cfg.id);
  if (!exp) return;
  const arm = experimentArm(exp.id, actor?.trim() || cfg.id, exp.candidatePercent);
  return { id: exp.id, arm, patch: arm === "candidate" ? exp.candidate : undefined };
}

// Pi reopens on a parked run after eviction. Read its persisted patch before installing models and tools.
export function runConfigReader(t: Agent) {
  let lastId: string | null | undefined;
  let patch: ConfigOverrides | undefined;
  return (cfg: AgentConfig): AgentConfig => {
    if (!t.hasExperiments) return cfg;
    if (lastId !== t.activeRunId) {
      const sql = t.ctx.storage.sql;
      const row = t.activeRunId
        ? sql.exec<{ experiment_patch: string | null }>("SELECT experiment_patch FROM runs WHERE id = ?", t.activeRunId)
        : sql.exec<{ experiment_patch: string | null }>(`SELECT experiment_patch FROM runs
            WHERE status IN ('running','input_required') AND batched_into IS NULL ORDER BY started_at DESC LIMIT 1`);
      const json = row.toArray()[0]?.experiment_patch;
      patch = json ? JSON.parse(json) : undefined;
      lastId = t.activeRunId;
    }
    return patch ? candidateConfig(cfg, patch) : cfg;
  };
}
