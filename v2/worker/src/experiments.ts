import * as z from "zod";
import { getAgentStub } from "./agent/shared.ts";
import { assertTenantScope } from "./auth.ts";
import { createEvalRun, evalConfig } from "./evals/routes.ts";
import { evalsStub } from "./evals/store.ts";
import { configOverrides } from "./lib/config-overrides.ts";
import { apiError } from "./lib/error-codes.ts";
import { assertModelNotRetired, parsePiModelRef } from "./model-ids.ts";
import { callTenantRpcOrPending, getTenantStub, omitWhileUpdating } from "./tenant-rpc.ts";
import type { AuthContext, Env } from "./types.ts";

export async function experiment(env: Env, auth: AuthContext, action: string, id?: string, input?: unknown) {
  const { tenantId } = auth;
  const tenant = getTenantStub(env, tenantId);
  if (action === "save") {
    const parsed = z.strictObject({
      agentKey: z.string().trim().min(1),
      candidatePercent: z.number().min(0).max(100),
      candidate: z.unknown(),
    }).safeParse(input);
    if (!parsed.success) throw apiError("invalid_request", "Supply agentKey, candidate and candidatePercent (0–100)");
    const candidate = configOverrides(parsed.data.candidate, "experiment");
    if (!Object.keys(candidate).length) throw apiError("invalid_request", "Supply a non-empty candidate patch");
    if (candidate.model) {
      assertModelNotRetired(candidate.model, env);
      parsePiModelRef(candidate.model, env);
    }
    const saved = await callTenantRpcOrPending("experiment", () => tenant.experiment(action, undefined, { ...parsed.data, candidate }));
    return { ...saved, lifecycle: "Draft" };
  }
  if (!id && action !== "list") throw apiError("invalid_request", "Supply an experiment id");
  if (action === "test") {
    for (const scope of ["agent:read", "agent:run"]) assertTenantScope(auth, auth.kind === "oauth" ? ["agents", "mcp"] : scope);
    const fields = z.strictObject({ evalSet: z.string(), version: z.number().optional(), budget: z.strictObject({ maxSpendUsd: z.number() }) });
    const parsed = fields.safeParse(input);
    if (!parsed.success) throw apiError("invalid_request", "Supply evalSet, budget {maxSpendUsd} and optional version");
    const draft = await callTenantRpcOrPending("experiment", () => tenant.experiment("test", id));
    if (!("candidate" in draft && "agentId" in draft)) throw apiError("conflict", "Test requires a draft");
    const cfg = await getAgentStub(env, draft.agentId).getState((await tenant.getMe()).defaultModel);
    if (cfg.tenantId !== tenantId || cfg.key !== draft.agentKey) throw apiError("conflict", "Experiment target changed");
    const run = await createEvalRun(env, auth, { ...parsed.data, variants: [
      { name: "control", config: {} }, { name: "candidate", config: draft.candidate },
    ] }, { base: evalConfig(cfg, cfg.model) });
    await callTenantRpcOrPending("experiment", () => tenant.experiment("link", id, undefined,
      { test: { evalRunId: run.id, evalSet: run.evalSet } }));
    return run;
  }
  const confirm = (input as { confirm?: unknown } | null)?.confirm;
  const result = await callTenantRpcOrPending("experiment", () => tenant.experiment(action, id, undefined,
    typeof confirm === "string" ? { confirm } : undefined));
  if (!("experiments" in result || "state" in result)) return result;
  const items = "experiments" in result ? result.experiments! : [result];
  const ids = items.flatMap(e => e.evalRunId && !e.stoppedAt && (e.state === "draft" || e.state === "discarded") ? [e.evalRunId] : []);
  // V2-L72: an older eval store can't confirm completion yet. Keep the test link and the state-based label.
  const done = new Set(ids.length ? await callTenantRpcOrPending("evalCompleted", () =>
    evalsStub(env, tenantId).evalCompleted(ids), "Eval store").catch(omitWhileUpdating) : []);
  const views = items.map(e => ({ ...e, lifecycle: e.state === "running" ? "Live" : e.state === "promoted" ? "Applied"
    : e.state === "stopped" || e.stoppedAt || (e.evalRunId && done.has(e.evalRunId)) ? "Tested" : "Draft" }));
  return "experiments" in result ? { experiments: views } : views[0]!;
}
