/**
 * Model availability checks, policy enforcement, and suggestions for workflow steps (`wf.run`, `wf.agent`, and
 * `POST /v2/workflows/validate`). Uses `listV2Models` (`models.ts`), the same source as `GET /v2/models`.
 */
import { listV2Models, type V2ModelView } from "../models.ts";
import { modelUnavailableReason, RETIRED_MODEL_IDS, type ModelUnavailableReason } from "../model-availability.ts";
import { lookupCatalogModel } from "../model-catalog-data.ts";
import { concreteModelId, expandModelAlias, inferBareProvider, modelRetirement, parsePiModelRef, retirementOf, VIRTUAL_MODEL_ALIASES } from "../model-ids.ts";
import { getDynamicOpenRouterPrice } from "../pi/openrouter-prices.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { DeclaredModelSpec, Env } from "../types.ts";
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

export interface WorkflowTenantProvider {
  provider: string;
  models?: Record<string, DeclaredModelSpec>;
}

export interface WorkflowModelLookupContext {
  readonly env: Env;
  getDefaultModel(): Promise<string | undefined>;
  getModels(keyScope?: string | null): Promise<V2ModelView[]>;
  getTenantProviders(keyScope?: string | null): Promise<WorkflowTenantProvider[]>;
  isMockAllowed(): Promise<boolean>;
}

/** Per-request / per-workflow memoized lookup so fan-out steps do not repeat `listV2Models` or `getMe` RPCs. */
export function createWorkflowModelLookup(env: Env, tenantId: string): WorkflowModelLookupContext {
  let defaultModelPromise: Promise<string | undefined> | null = null;
  let mockAllowedPromise: Promise<boolean> | null = null;
  const modelsByScope = new Map<string, Promise<V2ModelView[]>>();
  const providersByScope = new Map<string, Promise<WorkflowTenantProvider[]>>();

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
    getTenantProviders: (keyScope) => {
      const k = keyScope?.trim() || "";
      let p = providersByScope.get(k);
      if (!p) {
        p = getTenantStub(env, tenantId)
          .listProviders(k || null)
          .catch(() => []);
        providersByScope.set(k, p);
      }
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

  const trimmedLower = trimmed.toLowerCase();
  const expanded =
    trimmedLower === "camelrun/default"
      ? concreteModelId(await ctx.getDefaultModel(), ctx.env)
      : expandModelAlias(VIRTUAL_MODEL_ALIASES[trimmedLower] ? trimmedLower : trimmed, ctx.env);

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

  let ref: ReturnType<typeof parsePiModelRef> | null = null;
  try {
    ref = parsePiModelRef(expanded, ctx.env);
  } catch {}
  const canonical = ref ? `${ref.provider}/${ref.modelId}` : null;

  const models = await ctx.getModels(scope);
  const failReason = (
    id: string,
    provider: string,
    reason: ModelUnavailableReason | undefined,
    replacement?: string,
  ) => {
    const msg =
      reason === "no_tenant_key" || reason === "platform_key_missing" ? `Model '${id}' requires your '${provider}' API key`
      : reason === "scope_excludes_platform" ? `Model '${id}' requires a tenant API key under keyScope '${scope ?? ""}'`
      : reason === "unpriced" ? `Model '${id}' has no platform price; add a '${provider}' API key`
      : reason === "batch_only" ? `Model '${id}' is a batch-only variant and cannot be used in interactive steps`
      : reason === "model_retired" || reason === "retired" ? `Model '${id}' is retired${replacement ? `; use '${replacement}'` : ""}`
      : `Model '${id}' is unavailable (${reason ?? "not enabled"})`;
    return fail(reason === "model_retired" ? "model_retired" : "model_unavailable", msg, replacement, models);
  };

  const expLower = expanded.toLowerCase();
  const canLower = canonical ? canonical.toLowerCase() : null;
  const row = models.find((m) => {
    const idLower = m.id.toLowerCase();
    return idLower === expLower || (canLower !== null && idLower === canLower);
  });

  if (row) {
    if (row.available) return { ok: true, model: row.id };
    return failReason(row.id, row.provider, row.unavailableReason, row.replacement);
  }

  if (ref && canonical) {
    const tenantProviders = await ctx.getTenantProviders(scope);
    const configured = new Set(tenantProviders.map((p) => p.provider.toLowerCase()));
    const cat = lookupCatalogModel(canonical);
    if (cat) {
      const catRetirement = modelRetirement(cat.id);
      if (catRetirement) {
        return fail(
          "model_retired",
          `${catRetirement.name} ('${catRetirement.id}') was retired by ${catRetirement.retiredBy}; use '${catRetirement.replacement}'`,
          catRetirement.replacement,
          models,
        );
      }
      if (RETIRED_MODEL_IDS.has(cat.id)) {
        return failReason(canonical, ref.provider, "retired");
      }
      if (ref.provider === "openai-codex") {
        const resolvedId = `openai-codex/${cat.modelId}`;
        const reason = modelUnavailableReason(
          { id: resolvedId, provider: "openai-codex", modelId: cat.modelId },
          ctx.env,
          configured,
          scope,
        );
        return reason ? failReason(resolvedId, "openai-codex", reason) : { ok: true, model: resolvedId };
      }
      if (ref.provider === "openrouter") {
        const variantMatch = /^(openrouter\/.+):(nitro|floor|online|exacto)$/i.exec(canonical);
        const resolvedModelId = variantMatch ? `${cat.modelId}:${variantMatch[2]!.toLowerCase()}` : cat.modelId;
        const resolvedId = `openrouter/${resolvedModelId}`;
        const reason = modelUnavailableReason(
          { id: cat.id, provider: "openrouter", modelId: resolvedModelId },
          ctx.env,
          configured,
          scope,
        );
        return reason ? failReason(resolvedId, "openrouter", reason) : { ok: true, model: resolvedId };
      }
      const reason = modelUnavailableReason(cat, ctx.env, configured, scope);
      return reason ? failReason(cat.id, cat.provider, reason) : { ok: true, model: cat.id };
    }

    if (ref.provider === "openrouter") {
      if (ref.modelId.toLowerCase().endsWith(":batch")) {
        return failReason(canonical, "openrouter", "batch_only");
      }
      const orModelId = ref.modelId.replace(/:(nitro|floor|online|exacto)$/i, (s) => s.toLowerCase());
      const dynExact = getDynamicOpenRouterPrice(orModelId);
      const dynLower = dynExact ? undefined : getDynamicOpenRouterPrice(orModelId.toLowerCase());
      if (dynExact ?? dynLower) {
        const matchedModelId = dynExact ? orModelId : orModelId.toLowerCase();
        const orId = `openrouter/${matchedModelId}`;
        const reason = modelUnavailableReason(
          { id: orId, provider: "openrouter", modelId: matchedModelId },
          ctx.env,
          configured,
          scope,
        );
        return reason ? failReason(orId, "openrouter", reason) : { ok: true, model: orId };
      }
    }

    const wantedLower = ref.modelId.toLowerCase();
    for (const tp of tenantProviders) {
      const pLower = tp.provider.toLowerCase();
      const matchesProvider =
        pLower === ref.provider ||
        (ref.provider === "openai" && pLower === "openai-responses") ||
        (ref.provider === "gemini" && pLower === "google");
      if (!matchesProvider || !tp.models) continue;
      const declaredKey = Object.keys(tp.models).find((k) => k === ref.modelId || k.toLowerCase() === wantedLower);
      if (declaredKey) {
        return { ok: true, model: `${ref.provider}/${declaredKey}` };
      }
    }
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
