/**
 * `/v2/evals/*`: eval sets, eval runs (plain evals and offline A/B tests of agent configs) and comparisons. The data
 * lives in the tenant's `evals:<tenantId>` Durable Object (evals/store.ts); trials run as one swarm per variant,
 * started here through the swarm core (swarm/service.ts) so validation, funding and abuse admission are the swarms'.
 */
import type { Context, Hono } from "hono";
import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import { expandModelAlias } from "../model-ids.ts";
import { modelPriceStatus, warmOpenRouterPrice } from "../pi/models.ts";
import { createSwarm } from "../swarm/service.ts";
import type { SwarmItemInput, SwarmWorkerConfig } from "../swarm/types.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type AuthContext, type Env } from "../types.ts";
import { compareRuns } from "./aggregate.ts";
import { codeVerifySpec, effectiveGraders, normalizeEvalSetInput } from "./graders.ts";
import { evalsDoName, type StoredVariant } from "./store.ts";
import {
  EVAL_DEFAULT_CONCURRENCY,
  EVAL_DEFAULT_TRIAL_TIMEOUT_S,
  EVAL_MAX_CONCURRENCY,
  EVAL_MAX_TRIALS,
  EVAL_MAX_VARIANTS,
  type EvalRunInput,
  type EvalSet,
  type EvalVariantConfig,
} from "./types.ts";

type C = Context<{ Bindings: Env }>;
type TenantRouteFn = (
  scope: string | readonly string[],
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

/** Request bodies: 200 cases of up to 64 KiB each, plus room. */
const EVAL_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const VARIANT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** With LLM judges, this share of the budget is held back from trials for the judges (they run after the trials). */
const JUDGE_BUDGET_SHARE = 0.2;

const VARIANT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "model", "instructions", "builtins", "builtinTools", "skills", "tools", "mcpServers", "thinkingLevel", "network",
  "webTools", "sandbox", "instanceType", "keyScope", "language", "browser", "search", "maxSteps",
]);

export function evalsStub(env: Env, tenantId: string) {
  return getAgentStub(env, evalsDoName(tenantId));
}

async function readBody(c: C): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.length > EVAL_MAX_REQUEST_BYTES) throw apiError("payload_too_large", `Request body exceeds ${EVAL_MAX_REQUEST_BYTES} bytes`);
  if (!text.trim()) throw apiError("invalid_request", "JSON request body is required");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw apiError("invalid_json", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw apiError("invalid_request", "Request body must be a JSON object");
  return parsed as Record<string, unknown>;
}

function slugParam(c: C): string {
  const slug = c.req.param("slug") ?? "";
  if (!SLUG_RE.test(slug)) throw apiError("invalid_request", "Eval set slug must be 1-100 of [A-Za-z0-9._-], starting with a letter or digit");
  return slug;
}

function intQuery(raw: string | undefined, name: string, min: number, max: number): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw apiError("invalid_request", `'${name}' must be an integer from ${min} to ${max}`);
  return n;
}

function boolQuery(raw: string | undefined, def: boolean): boolean {
  if (raw === undefined || raw === "") return def;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw apiError("invalid_request", `Expected a boolean query value, got '${raw.slice(0, 20)}'`);
}

function positiveNumber(raw: unknown, field: string, max = 100_000): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > max) {
    throw apiError("invalid_request", `\`${field}\` must be a number above 0 and at most ${max}`);
  }
  return raw;
}

function intField(raw: unknown, field: string, min: number, max: number, def: number): number {
  if (raw === undefined || raw === null) return def;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw apiError("invalid_request", `\`${field}\` must be an integer from ${min} to ${max}`);
  }
  return raw;
}

function variantConfig(raw: unknown, field: string): EvalVariantConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw apiError("invalid_request", `\`${field}\` must be an object`);
  for (const k of Object.keys(raw)) {
    if (!VARIANT_CONFIG_KEYS.has(k)) {
      throw apiError("invalid_request", `\`${field}.${k.slice(0, 60)}\` is not a variant field (${[...VARIANT_CONFIG_KEYS].join(", ")})`);
    }
  }
  const cfg = raw as EvalVariantConfig;
  if (cfg.model !== undefined && (typeof cfg.model !== "string" || !cfg.model.trim())) {
    throw apiError("invalid_request", `\`${field}.model\` must be a non-empty model id`);
  }
  if (cfg.instructions !== undefined && typeof cfg.instructions !== "string") {
    throw apiError("invalid_request", `\`${field}.instructions\` must be a string`);
  }
  if (cfg.maxSteps !== undefined) intField(cfg.maxSteps, `${field}.maxSteps`, 1, 10_000, 1);
  return cfg;
}

export interface NormalizedRunInput {
  evalSet: string;
  version?: number;
  variants: Array<{ name: string; agent?: string; config: EvalVariantConfig }>;
  trials: number;
  maxConcurrency: number;
  maxSpendUsd: number;
  trialSpendLimitUsd?: number;
  trialTimeoutSeconds: number;
  label: string | null;
}

/** Validates `POST /v2/evals/runs` (pure; exported for tests). */
export function normalizeEvalRunInput(raw: Record<string, unknown>): NormalizedRunInput {
  const known = new Set(["evalSet", "version", "variants", "trials", "maxConcurrency", "budget", "trialSpendLimitUsd", "trialTimeoutSeconds", "label"]);
  for (const k of Object.keys(raw)) {
    if (!known.has(k)) throw apiError("invalid_request", `\`${k.slice(0, 60)}\` is not an eval run field`);
  }
  const body = raw as unknown as EvalRunInput;
  if (typeof body.evalSet !== "string" || !SLUG_RE.test(body.evalSet)) throw apiError("invalid_request", "`evalSet` must be an eval set slug");
  const version = body.version === undefined ? undefined : intField(body.version, "version", 1, Number.MAX_SAFE_INTEGER, 1);
  if (!Array.isArray(body.variants) || body.variants.length < 1 || body.variants.length > EVAL_MAX_VARIANTS) {
    throw apiError("invalid_request", `\`variants\` must list 1 to ${EVAL_MAX_VARIANTS} variants (2 or more compare them, the first is the baseline)`);
  }
  const names = new Set<string>();
  const variants = body.variants.map((v, i) => {
    const field = `variants[${i}]`;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw apiError("invalid_request", `\`${field}\` must be an object`);
    const obj = v as unknown as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (!["name", "agent", "overrides", "config"].includes(k)) throw apiError("invalid_request", `\`${field}.${k.slice(0, 60)}\` is not a variant field (name, agent, overrides, config)`);
    }
    if (typeof obj.name !== "string" || !VARIANT_NAME_RE.test(obj.name)) {
      throw apiError("invalid_request", `\`${field}.name\` must be 1-64 of [A-Za-z0-9._-], starting with a letter or digit`);
    }
    if (names.has(obj.name)) throw apiError("invalid_request", `Variant name '${obj.name}' is used twice`);
    names.add(obj.name);
    const hasAgent = obj.agent !== undefined;
    const hasConfig = obj.config !== undefined;
    if (hasAgent === hasConfig) throw apiError("invalid_request", `\`${field}\` needs exactly one of \`agent\` (with optional \`overrides\`) or \`config\``);
    if (hasAgent) {
      if (typeof obj.agent !== "string" || !obj.agent.trim()) throw apiError("invalid_request", `\`${field}.agent\` must be an agent key or id`);
      return { name: obj.name, agent: obj.agent.trim(), config: variantConfig(obj.overrides, `${field}.overrides`) };
    }
    if (obj.overrides !== undefined) throw apiError("invalid_request", `\`${field}.overrides\` goes with \`agent\`; put the fields in \`config\``);
    return { name: obj.name, config: variantConfig(obj.config, `${field}.config`) };
  });
  if (!body.budget || typeof body.budget !== "object" || Array.isArray(body.budget)) {
    throw apiError("invalid_request", "`budget: { maxSpendUsd }` is required: the run's spend cap in USD (agent runs and LLM judges)");
  }
  const maxSpendUsd = positiveNumber((body.budget as { maxSpendUsd?: unknown }).maxSpendUsd, "budget.maxSpendUsd");
  const trialSpendLimitUsd = body.trialSpendLimitUsd === undefined ? undefined : positiveNumber(body.trialSpendLimitUsd, "trialSpendLimitUsd");
  if (body.label !== undefined && body.label !== null && (typeof body.label !== "string" || body.label.length > 200)) {
    throw apiError("invalid_request", "`label` must be a string of at most 200 characters");
  }
  return {
    evalSet: body.evalSet,
    ...(version !== undefined ? { version } : {}),
    variants,
    trials: intField(body.trials, "trials", 1, EVAL_MAX_TRIALS, 1),
    maxConcurrency: intField(body.maxConcurrency, "maxConcurrency", 1, EVAL_MAX_CONCURRENCY, EVAL_DEFAULT_CONCURRENCY),
    maxSpendUsd,
    ...(trialSpendLimitUsd !== undefined ? { trialSpendLimitUsd } : {}),
    trialTimeoutSeconds: intField(body.trialTimeoutSeconds, "trialTimeoutSeconds", 5, 6 * 3600, EVAL_DEFAULT_TRIAL_TIMEOUT_S),
    label: typeof body.label === "string" ? body.label : null,
  };
}

/** The worker config a variant runs: an agent's current config (never changed) with overrides, or an inline config. */
async function resolveVariant(env: Env, tenantId: string, v: NormalizedRunInput["variants"][number], defaultModel: string): Promise<SwarmWorkerConfig> {
  if (!v.agent) return { ...(v.config as SwarmWorkerConfig) };
  const tenant = getTenantStub(env, tenantId);
  const entry = await tenant.resolveAgent(v.agent);
  if (!entry) throw apiError("agent_not_found", `Agent '${v.agent}' not found`);
  const state = await getAgentStub(env, entry.id).getState(defaultModel);
  const base: SwarmWorkerConfig = {
    model: state.followsDefault ? "camelrun/default" : state.model,
    instructions: state.instructions,
    keyScope: state.keyScope ?? null,
    language: state.language ?? null,
    ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
    builtins: state.builtins,
    ...(state.builtinTools ? { builtinTools: state.builtinTools } : {}),
    ...(state.approvalRequired?.length ? { approvalRequired: state.approvalRequired } : {}),
    skills: state.skills ?? [],
    tools: state.tools ?? [],
    mcpServers: state.mcpServers ?? [],
    ...(state.network ? { network: state.network } : {}),
    ...(state.webTools ? { webTools: state.webTools } : {}),
    ...(state.browser ? { browser: state.browser } : {}),
    ...(state.search ? { search: state.search } : {}),
    ...(state.sandbox ? { sandbox: state.sandbox } : {}),
    ...(state.instanceType ? { instanceType: state.instanceType } : {}),
  } as SwarmWorkerConfig;
  return { ...base, ...(v.config as SwarmWorkerConfig) };
}

/** Every model the run calls must have a price: an unpriced one is refused up front, never counted as $0. */
async function assertPriced(env: Env, model: string, what: string): Promise<void> {
  const concrete = expandModelAlias(model, env);
  await warmOpenRouterPrice(concrete);
  if (modelPriceStatus(concrete) === "unknown") {
    throw apiError(
      "model_cost_unresolved",
      `${what} model '${model}' has no known price, so the eval's cost cannot be measured. Choose a model from GET /v2/models.`,
    );
  }
}

function judgeModels(set: EvalSet): string[] {
  const out = new Set<string>();
  for (const c of set.cases) {
    for (const g of effectiveGraders(set.defaults, c)) if (g.type === "llm") out.add(g.judge.model);
  }
  return [...out];
}

async function createEvalRun(env: Env, auth: AuthContext, raw: Record<string, unknown>): Promise<Response> {
  const input = normalizeEvalRunInput(raw);
  const tenantId = auth.tenantId;
  const evals = evalsStub(env, tenantId);
  const set = await evals.evalGetSet(input.evalSet, input.version);
  if (!set) {
    throw apiError("eval_set_not_found", input.version !== undefined
      ? `Eval set '${input.evalSet}' version ${input.version} not found`
      : `Eval set '${input.evalSet}' not found`);
  }
  const tenant = getTenantStub(env, tenantId);
  const defaultModel = (await tenant.getMe()).defaultModel;
  const configs: SwarmWorkerConfig[] = [];
  for (const v of input.variants) {
    const cfg = await resolveVariant(env, tenantId, v, defaultModel);
    if (!cfg.model) cfg.model = defaultModel;
    await assertPriced(env, cfg.model, `Variant '${v.name}'`);
    configs.push(cfg);
  }
  const judges = judgeModels(set);
  for (const m of judges) await assertPriced(env, m, "Judge");

  const nVariants = input.variants.length;
  const trialBudget = judges.length > 0 ? input.maxSpendUsd * (1 - JUDGE_BUDGET_SHARE) : input.maxSpendUsd;
  const variantBudget = trialBudget / nVariants;
  const perSwarmConcurrency = Math.max(1, Math.floor(input.maxConcurrency / nVariants));
  const runId = randomId("evr", 10);
  const stored: StoredVariant[] = input.variants.map((v, i) => ({
    name: v.name, ...(v.agent ? { agent: v.agent } : {}), model: configs[i]!.model ?? null, swarmId: null, budgetUsd: variantBudget,
  }));
  await evals.evalRegisterRun({
    id: runId, tenantId, evalSet: set.slug, evalSetVersion: set.version, trials: input.trials,
    maxConcurrency: input.maxConcurrency, maxSpendUsd: input.maxSpendUsd, label: input.label, variants: stored,
  });

  const swarmIds: Record<string, string> = {};
  try {
    for (const [i, v] of input.variants.entries()) {
      const cfg = configs[i]!;
      const { maxSteps, ...workerCfg } = cfg as SwarmWorkerConfig & { maxSteps?: number };
      const items: SwarmItemInput[] = [];
      for (const c of set.cases) {
        const verify = codeVerifySpec(effectiveGraders(set.defaults, c));
        for (let trial = 1; trial <= input.trials; trial++) {
          items.push({
            prompt: c.input.prompt,
            metadata: { evalRunId: runId, variant: v.name, caseId: c.id, trial },
            ...(maxSteps !== undefined ? { maxSteps } : {}),
            // A `code` grader runs as the trial's verify step; its worker is kept until graded, then deleted.
            ...(verify ? { target: { config: { ...workerCfg, verify } }, keepAgent: true } : {}),
          });
        }
      }
      const { swarm } = await createSwarm(env, auth, {
        target: { config: workerCfg },
        items,
        concurrency: perSwarmConcurrency,
        spendLimitUsd: variantBudget,
        itemSpendLimitUsd: input.trialSpendLimitUsd ?? variantBudget,
        timeoutSeconds: input.trialTimeoutSeconds,
        idempotencyKey: `eval:${runId}:${v.name}`,
        metadata: { evalRunId: runId, variant: v.name },
      });
      swarmIds[v.name] = swarm.id;
    }
  } catch (err) {
    const api = extractApiError(err);
    await evals.evalFailRun(runId, { code: api?.code ?? "eval_run_start_failed", message: api?.message ?? String(err).slice(0, 500) }, Object.values(swarmIds))
      .catch(() => {});
    throw err;
  }
  const view = await evals.evalStartRun(runId, swarmIds);
  return Response.json(view, { status: 202 });
}

export function registerEvalRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn): void {
  app.put("/v2/evals/sets/:slug", tenantRoute("agent:run", async (c, auth) => {
    const slug = slugParam(c);
    const input = normalizeEvalSetInput(await readBody(c));
    const { set, created } = await evalsStub(c.env, auth.tenantId).evalPutSet(slug, input);
    return c.json(set, created ? 201 : 200);
  }));

  app.get("/v2/evals/sets", tenantRoute("agent:read", async (c, auth) =>
    c.json({ sets: await evalsStub(c.env, auth.tenantId).evalListSets() })));

  app.get("/v2/evals/sets/:slug", tenantRoute("agent:read", async (c, auth) => {
    const slug = slugParam(c);
    const version = intQuery(c.req.query("version"), "version", 1, Number.MAX_SAFE_INTEGER);
    const set = await evalsStub(c.env, auth.tenantId).evalGetSet(slug, version);
    if (!set) throw apiError("eval_set_not_found", `Eval set '${slug}'${version !== undefined ? ` version ${version}` : ""} not found`);
    return c.json(set);
  }));

  app.delete("/v2/evals/sets/:slug", tenantRoute("agent:run", async (c, auth) => {
    const slug = slugParam(c);
    const deleted = await evalsStub(c.env, auth.tenantId).evalDeleteSet(slug);
    if (!deleted) throw apiError("eval_set_not_found", `Eval set '${slug}' not found`);
    return c.json({ deleted: true });
  }));

  app.post("/v2/evals/runs", tenantRoute("agent:run", async (c, auth) => createEvalRun(c.env, auth, await readBody(c))));

  app.get("/v2/evals/runs", tenantRoute("agent:read", async (c, auth) => {
    const evalSet = c.req.query("evalSet") || undefined;
    if (evalSet !== undefined && !SLUG_RE.test(evalSet)) throw apiError("invalid_request", "`evalSet` must be an eval set slug");
    const limit = intQuery(c.req.query("limit"), "limit", 1, 200) ?? 50;
    const cursor = c.req.query("cursor") || undefined;
    return c.json(await evalsStub(c.env, auth.tenantId).evalListRuns({ ...(evalSet ? { evalSet } : {}), limit, ...(cursor ? { cursor } : {}) }));
  }));

  app.get("/v2/evals/runs/:id", tenantRoute("agent:read", async (c, auth) => {
    const id = c.req.param("id") ?? "";
    const run = await evalsStub(c.env, auth.tenantId).evalGetRun(id, { results: boolQuery(c.req.query("results"), true) });
    if (!run) throw apiError("eval_run_not_found", `Eval run '${id.slice(0, 80)}' not found`);
    return c.json(run);
  }));

  app.get("/v2/evals/runs/:id/comparison", tenantRoute("agent:read", async (c, auth) => {
    const id = c.req.param("id") ?? "";
    const run = await evalsStub(c.env, auth.tenantId).evalGetRun(id, { results: false });
    if (!run) throw apiError("eval_run_not_found", `Eval run '${id.slice(0, 80)}' not found`);
    if (run.variants.length < 2) throw apiError("eval_comparison_unavailable", "This run has one variant; compare two runs with POST /v2/evals/compare");
    if (!run.comparison) throw apiError("eval_comparison_unavailable", `The run is ${run.status}; its comparison is ready when it ends`);
    return c.json({ runId: run.id, status: run.status, summary: run.summary, ...run.comparison });
  }));

  app.post("/v2/evals/runs/:id/cancel", tenantRoute("agent:run", async (c, auth) =>
    c.json(await evalsStub(c.env, auth.tenantId).evalCancelRun(c.req.param("id") ?? ""))));

  app.post("/v2/evals/compare", tenantRoute("agent:read", async (c, auth) => {
    const body = await readBody(c);
    const runs = body.runs;
    if (!Array.isArray(runs) || runs.length !== 2 || !runs.every((r) => typeof r === "string" && r)) {
      throw apiError("invalid_request", "`runs` must list exactly two eval run ids");
    }
    const variants = body.variants;
    if (variants !== undefined && (!Array.isArray(variants) || variants.length !== 2 || !variants.every((v) => typeof v === "string"))) {
      throw apiError("invalid_request", "`variants` must list one variant name per run");
    }
    const evals = evalsStub(c.env, auth.tenantId);
    const [a, b] = await Promise.all((runs as string[]).map((id) => evals.evalGetRun(id, { results: true })));
    if (!a) throw apiError("eval_run_not_found", `Eval run '${String(runs[0]).slice(0, 80)}' not found`);
    if (!b) throw apiError("eval_run_not_found", `Eval run '${String(runs[1]).slice(0, 80)}' not found`);
    if (a.evalSet !== b.evalSet || a.evalSetVersion !== b.evalSetVersion) {
      throw apiError("eval_set_version_mismatch",
        `The runs used different eval sets (${a.evalSet} v${a.evalSetVersion}, ${b.evalSet} v${b.evalSetVersion}); compare runs on the same set version`);
    }
    const comparison = compareRuns(
      { id: a.id, summary: a.summary, results: a.results ?? [] },
      { id: b.id, summary: b.summary, results: b.results ?? [] },
      variants ? { variantA: (variants as string[])[0], variantB: (variants as string[])[1] } : undefined,
    );
    return c.json(comparison);
  }));
}
