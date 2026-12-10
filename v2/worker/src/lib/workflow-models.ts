/**
 * Model availability checks, policy enforcement, and suggestions for workflow steps (`wf.run`, `wf.agent`, and
 * `POST /v2/workflows/validate`). Uses `listV2Models` (`models.ts`), the same source as `GET /v2/models`.
 */
import { listV2Models, type V2ModelView } from "../models.ts";
import { concreteModelId, expandModelAlias, inferBareProvider, parsePiModelRef, retirementOf } from "../model-ids.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";
import { apiError } from "./error-codes.ts";
import { isMockModel, isProductionRuntime } from "./runtime-env.ts";

/** Edit distance, for "did you mean" on a misspelled method or model. */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! : 1 + Math.min(prev[j]!, cur[j - 1]!, prev[j - 1]!);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

export type WorkflowModelErrorCode =
  | "unknown_model"
  | "model_unavailable"
  | "model_retired"
  | "mock_model_disabled";

export type WorkflowModelCheck =
  | { ok: true; model: string }
  | {
      ok: false;
      code: WorkflowModelErrorCode;
      message: string;
      fixHint: string;
      nearest: string[];
      replacement?: string;
    };

export interface WorkflowModelLookupContext {
  readonly env: Env;
  getDefaultModel(): Promise<string | undefined>;
  getModels(keyScope?: string | null): Promise<V2ModelView[]>;
  isMockAllowed(): Promise<boolean>;
}

/** Per-request / per-workflow memoized lookup so fan-out steps do not repeat `listV2Models` or `getMe` RPCs. */
export function createWorkflowModelLookup(env: Env, tenantId: string): WorkflowModelLookupContext {
  let defaultModelPromise: Promise<string | undefined> | null = null;
  let mockAllowedPromise: Promise<boolean> | null = null;
  const modelsByScope = new Map<string, Promise<V2ModelView[]>>();

  return {
    env,
    getDefaultModel: () =>
      (defaultModelPromise ??= getTenantStub(env, tenantId).getMe().then((me) => me.defaultModel, () => undefined)),
    getModels: (keyScope) => {
      const k = keyScope?.trim() || "";
      let p = modelsByScope.get(k);
      if (!p) modelsByScope.set(k, (p = listV2Models(env, tenantId, { keyScope: k || null })));
      return p;
    },
    isMockAllowed: () =>
      !isProductionRuntime(env) || env.ALLOW_MOCK_MODELS === "1"
        ? Promise.resolve(true)
        : (mockAllowedPromise ??= getTenantStub(env, tenantId).mockModelsAllowed().catch(() => false)),
  };
}

/** Suggests the nearest available model ids (placing `preferred`, e.g. a retired model's replacement, first). */
export function nearestValidModelIds(
  rawModel: string,
  models: readonly Pick<V2ModelView, "id" | "provider" | "modelId" | "available">[],
  preferred?: string,
  limit = 3,
): string[] {
  const available = models.filter((m) => m.available);
  if (available.length === 0) return [];

  const q = rawModel.trim().toLowerCase().slice(0, 80);
  const slash = q.indexOf("/");
  const rawProv = slash > 0 ? q.slice(0, slash) : inferBareProvider(q);
  const qProv = rawProv === "google" ? "gemini" : rawProv === "openai-responses" ? "openai" : rawProv;
  const qName = slash > 0 ? q.slice(slash + 1) : q;

  const ranked = available
    .map((m) => {
      const id = m.id.toLowerCase();
      const name = m.modelId.toLowerCase();
      const fullDist = editDistance(q, id.slice(0, 80));
      let score = qProv && qProv === m.provider ? Math.min(fullDist, editDistance(qName, name.slice(0, 80))) - 2 : fullDist;
      if (qName && (name.startsWith(qName) || id.startsWith(q))) score -= 3;
      else if (qName && (name.includes(qName) || qName.includes(name))) score -= 1;
      return { id: m.id, score };
    })
    .sort((a, b) => a.score - b.score || a.id.length - b.id.length || a.id.localeCompare(b.id));

  const out: string[] = [];
  if (preferred && available.some((m) => m.id === preferred)) out.push(preferred);
  for (const r of ranked) {
    if (out.length >= limit) break;
    if (!out.includes(r.id)) out.push(r.id);
  }
  return out;
}

/**
 * Checks whether `rawModel` is valid and available to the tenant under `keyScope`.
 * Enforces the catalog + availability policy (including `claude-*`: allowed only when present as available in
 * `listV2Models` for the tenant, and never defaulted to).
 */
export async function checkWorkflowModel(
  rawModel: string,
  ctx: WorkflowModelLookupContext,
  keyScope?: string | null,
): Promise<WorkflowModelCheck> {
  const trimmed = rawModel.trim();
  const scope = keyScope?.trim() || null;
  const fail = async (
    code: WorkflowModelErrorCode,
    message: string,
    replacement?: string,
    loadedModels?: V2ModelView[],
  ): Promise<WorkflowModelCheck> => {
    const models = loadedModels ?? (await ctx.getModels(scope));
    const nearest = nearestValidModelIds(trimmed, models, replacement);
    if (code === "unknown_model" && nearest.length === 0 && (await ctx.isMockAllowed())) {
      nearest.push("mock/default", "mock/echo");
    }
    const fixHint = nearest.length > 0
      ? `try: ${nearest.join(", ")} (see GET /v2/models)`
      : replacement
        ? `use '${replacement}' (configure key via PUT /v2/providers/:provider)`
        : "see GET /v2/models or add a key via PUT /v2/providers/:provider";
    return { ok: false, code, message, fixHint, nearest, ...(replacement ? { replacement } : {}) };
  };

  if (!trimmed) return fail("unknown_model", "Model id must be a non-empty string");

  const expanded =
    trimmed === "camelrun/default"
      ? concreteModelId(await ctx.getDefaultModel(), ctx.env)
      : expandModelAlias(trimmed, ctx.env);

  if (isMockModel(expanded)) {
    if (await ctx.isMockAllowed()) {
      return { ok: true, model: expanded === "mock" ? "mock/default" : expanded };
    }
    return fail("mock_model_disabled", `Model '${trimmed}' is disabled for this account`);
  }

  const retirement = retirementOf(expanded, ctx.env) ?? retirementOf(trimmed, ctx.env);
  if (retirement) {
    return fail(
      "model_retired",
      `${retirement.name} ('${retirement.id}') was retired by ${retirement.retiredBy}; use '${retirement.replacement}'`,
      retirement.replacement,
    );
  }

  let canonical: string | null = null;
  try {
    const ref = parsePiModelRef(expanded, ctx.env);
    canonical = `${ref.provider}/${ref.modelId}`;
  } catch {}

  const models = await ctx.getModels(scope);
  const row = models.find((m) => m.id === expanded || (canonical !== null && m.id === canonical));

  if (row) {
    if (row.available) return { ok: true, model: row.id };
    const r = row.unavailableReason;
    const msg =
      r === "no_tenant_key" || r === "platform_key_missing" ? `Model '${row.id}' requires your '${row.provider}' API key`
      : r === "scope_excludes_platform" ? `Model '${row.id}' requires a tenant API key under keyScope '${scope ?? ""}'`
      : r === "unpriced" ? `Model '${row.id}' has no platform price; add a '${row.provider}' API key`
      : r === "model_retired" || r === "retired" ? `Model '${row.id}' is retired${row.replacement ? `; use '${row.replacement}'` : ""}`
      : `Model '${row.id}' is unavailable (${r ?? "not enabled"})`;
    return fail(r === "model_retired" ? "model_retired" : "model_unavailable", msg, row.replacement, models);
  }

  return fail("unknown_model", `Unknown model '${trimmed}'`, undefined, models);
}

/** Validates a workflow step model at runtime before spending, returning its resolved canonical id. */
export async function assertWorkflowModelAvailable(
  rawModel: string,
  ctx: WorkflowModelLookupContext,
  keyScope?: string | null,
): Promise<string> {
  const res = await checkWorkflowModel(rawModel, ctx, keyScope);
  if (res.ok) return res.model;
  throw apiError(
    res.code,
    `${res.message}. ${res.fixHint}`,
    res.replacement ? { replacement: res.replacement } : undefined,
  );
}
