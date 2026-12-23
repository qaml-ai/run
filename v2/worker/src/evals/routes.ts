/**
 * `/v2/evals/*`: eval sets, eval runs (plain evals and offline A/B tests of agent configs) and comparisons. The data
 * lives in the tenant's `evals:<tenantId>` Durable Object (evals/store.ts); trials run as one swarm per variant,
 * started here through the swarm core (swarm/service.ts) so validation, funding and abuse admission are the swarms'.
 */
import type { Context, Hono } from "hono";
import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import { assertTenantScope } from "../auth.ts";
import { apiError } from "../lib/error-codes.ts";
import { redactVerifySpec, restoreVerifySpec } from "../lib/redact.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { assertModelNotRetired, expandModelAlias, retirementOf } from "../model-ids.ts";
import { modelPriceStatus, warmOpenRouterPrice } from "../pi/models.ts";
import { createSwarm } from "../swarm/service.ts";
import type { SwarmItemInput, SwarmWorkerConfig } from "../swarm/types.ts";
import { callTenantRpcOrPending, getTenantStub } from "../tenant-rpc.ts";
import { normalizeWebProviders, extractApiError, type AgentConfig, type AgentUpsertInput, type AuthContext, type Env } from "../types.ts";
import { parseWorkRequest, workBreakdown } from "./work-breakdown.ts";
import type { Ref } from "./improvement-store.ts";
import { handleImprovements } from "./improvements.ts";
import { handleSuggestions } from "./suggestions.ts";
import { compareRuns } from "./aggregate.ts";
import { assertEvalSlug, SLUG_RE, codeVerifySpec, effectiveGraders, normalizeEvalSetInput } from "./graders.ts";
import { evalsStub, type StoredVariant } from "./store.ts";
import {
  EVAL_DEFAULT_CONCURRENCY,
  EVAL_DEFAULT_TRIAL_TIMEOUT_S,
  EVAL_MAX_CONCURRENCY,
  EVAL_MAX_JUDGEMENTS,
  EVAL_MAX_TOTAL_TRIALS,
  EVAL_MAX_TRIALS,
  REPLAY_FIELDS,
  EVAL_RESULTS_PAGE_MAX,
  EVAL_MAX_VARIANTS,
  type EvalComparison,
  type EvalRunInput,
  type EvalRunView,
  type EvalSet,
  type EvalSetInput,
  type EvalSetSummary,
  type EvalVariantConfig,
  type GraderSpec,
} from "./types.ts";
import { assertReplayModel, replayOverrides, type ReplayOverrides } from "./replay.ts";

export { assertEvalSlug, evalsStub };

type C = Context<{ Bindings: Env }>;
type TenantRouteFn = (
  scope: string | readonly string[],
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

/** Request bodies: 200 cases of up to 64 KiB each, plus room. */
const EVAL_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const VARIANT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** With LLM judges, this share of the budget is held back from trials for the judges (they run after the trials). */
const JUDGE_BUDGET_SHARE = 0.2;

const VARIANT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "model", "instructions", "builtins", "builtinTools", "skills", "tools", "mcpServers", "thinkingLevel", "network",
  "webTools", "webProviders", "sandbox", "instanceType", "keyScope", "language", "browser", "search",
]);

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
  return assertEvalSlug(c.req.param("slug") ?? "");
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
  if (cfg.webProviders !== undefined) normalizeWebProviders(cfg.webProviders);
  if (cfg.model !== undefined && (typeof cfg.model !== "string" || !cfg.model.trim())) {
    throw apiError("invalid_request", `\`${field}.model\` must be a non-empty model id`);
  }
  if (cfg.instructions !== undefined && typeof cfg.instructions !== "string") {
    throw apiError("invalid_request", `\`${field}.instructions\` must be a string`);
  }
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
  const base = evalConfig(state, state.followsDefault ? "camelrun/default" : state.model);
  return { ...base, ...(v.config as SwarmWorkerConfig),
    ...(state.webProviders?.enabled === false ? { webProviders: state.webProviders } : {}) };
}

export function evalConfig(state: AgentUpsertInput | AgentConfig, model: string): SwarmWorkerConfig {
  // AgentDO stores size separately. The worker reads a sandbox as a full replacement,
  // so rejoin them before applying variant overrides. Definitions already use the nested form.
  const sandbox = "instanceType" in state && state.instanceType
    ? { ...state.sandbox, instanceType: state.instanceType }
    : state.sandbox;
  return {
    model: retirementOf(model)?.replacement ?? model,
    instructions: state.instructions,
    ...(state.history?.enabled === false ? { history: state.history } : {}),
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
    ...(state.workspace ? { workspace: state.workspace } : {}),
    ...(state.webProviders ? { webProviders: state.webProviders } : {}),
    ...(state.webTools ? { webTools: state.webTools } : {}),
    ...(state.browser ? { browser: state.browser } : {}),
    ...(state.search ? { search: state.search } : {}),
    ...(sandbox ? { sandbox } : {}),
  } as SwarmWorkerConfig;
}

/** Every model the run calls must have a price: an unpriced one is refused up front, never counted as $0. */
async function assertPriced(env: Env, model: string, tenantDefault: string, what: string): Promise<void> {
  // `camelrun/default` runs the account's default model (swarm/child-runner.ts), so that is the one priced here.
  const concrete = expandModelAlias(requestsDefaultModel(model) ? tenantDefault : model, env);
  assertModelNotRetired(concrete, env);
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
    for (const g of effectiveGraders(set.defaults, c)) if (g.type === "llm") out.add(retirementOf(g.judge.model)?.replacement ?? g.judge.model);
  }
  return [...out];
}

function checkedReplayOverrides(auth: AuthContext, raw: unknown) {
  for (const scope of ["agent:read", "agent:run", "agent:admin"]) assertTenantScope(auth, scope);
  const overrides = replayOverrides(raw);
  if (overrides.skills?.length) assertTenantScope(auth, auth.kind === "oauth" ? ["agents", "mcp"] : "skills:read");
  return overrides;
}

/** Shared REST and hosted MCP entry. Both resolve the source in the caller's tenant first. */
export async function startReplay(env: Env, auth: AuthContext, agentId: string, runId: string, raw: Record<string, unknown>) {
  const overrides = checkedReplayOverrides(auth, raw.overrides);
  if (raw.tools !== undefined && raw.tools !== "recorded") throw apiError("invalid_request", "Live replay is not supported yet. Use recorded tools.");
  if (Object.keys(raw).some(k => !REPLAY_FIELDS.some(field => field === k))) {
    throw apiError("invalid_request", "Unknown replay field");
  }
  const trials = intField(raw.trials, "trials", 1, EVAL_MAX_TRIALS, 1);
  const maxSpendUsd = positiveNumber((raw.budget as { maxSpendUsd?: unknown })?.maxSpendUsd, "budget.maxSpendUsd");
  const { tenantId } = auth;
  const input = await getAgentStub(env, agentId).recordedCase(tenantId, runId, {
    turn: raw.turn as number | undefined, atSeq: raw.atSeq as number | undefined,
  }, overrides);
  const defaultModel = (await getTenantStub(env, tenantId).getMe()).defaultModel;
  if (requestsDefaultModel(input.model)) input.model = defaultModel;
  input.model = expandModelAlias(input.model, env);
  assertReplayModel(env, input.model);
  await assertPriced(env, input.model, defaultModel, "Replay");
  const id = randomId("evr", 10);
  await evalsStub(env, tenantId).evalRegisterRun({
    id, tenantId, evalSet: "@replay", evalSetVersion: 0, trials, maxConcurrency: 1, maxSpendUsd, label: null,
    variants: [{ name: "replay", model: input.model, agent: agentId, swarmId: null, budgetUsd: maxSpendUsd, replay: input.source }],
    recorded: input,
  });
  return { id };
}

export async function createEvalRun(env: Env, auth: AuthContext, raw: Record<string, unknown>,
  frozen?: { base: SwarmWorkerConfig; refs?: Ref[] }): Promise<EvalRunView> {
  const input = normalizeEvalRunInput(raw);
  // An `agent` variant runs a copy of that agent with its credentials (MCP and tool headers) under new settings: the
  // same power as editing or forking it, so it needs the scope those need.
  if (input.variants.some((v) => v.agent)) assertTenantScope(auth, "agent:admin");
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
  const prompts = set.cases.filter(c => !c.source);
  const replays: ReplayOverrides[] = [];
  const configs: SwarmWorkerConfig[] = [];
  for (const v of input.variants) {
    // Resolve the control once. A concurrent edit cannot change one arm between lookups.
    const cfg = frozen ? { ...frozen.base, ...v.config } as SwarmWorkerConfig : await resolveVariant(env, tenantId, v, defaultModel);
    // Evals also accept a top-level size override. Keep any services and packages when applying it.
    if (cfg.instanceType !== undefined && cfg.sandbox && typeof cfg.sandbox === "object" && !Array.isArray(cfg.sandbox)
      && (v.config.sandbox === undefined || cfg.sandbox.instanceType === undefined)) {
      cfg.sandbox = { ...cfg.sandbox, instanceType: cfg.instanceType };
      delete cfg.instanceType;
    }
    if (!cfg.model) cfg.model = defaultModel;
    await assertPriced(env, cfg.model, defaultModel, `Variant '${v.name}'`);
    if (prompts.length !== set.cases.length) {
      // The recording supplies the system prompt and declarations. Only deliberate overrides replace them.
      const overrides = checkedReplayOverrides(auth, v.config);
      overrides.model = expandModelAlias(requestsDefaultModel(cfg.model) ? defaultModel : cfg.model, env);
      assertReplayModel(env, overrides.model);
      replays.push(overrides);
    }
    configs.push(cfg);
  }
  const totalTrials = set.cases.length * input.trials * input.variants.length;
  if (totalTrials > EVAL_MAX_TOTAL_TRIALS) {
    throw apiError("invalid_request",
      `This run would be ${totalTrials} trials (cases x trials x variants); one run holds at most ${EVAL_MAX_TOTAL_TRIALS}. Use fewer trials or variants, or split the set.`);
  }
  const judgements = set.cases.reduce((n, c) => n + effectiveGraders(set.defaults, c).filter((g) => g.type === "llm").length, 0)
    * input.trials * input.variants.length;
  if (judgements > EVAL_MAX_JUDGEMENTS) {
    throw apiError("invalid_request",
      `This run would need ${judgements} LLM judgements; one run holds at most ${EVAL_MAX_JUDGEMENTS}. Use fewer trials, variants or llm graders.`);
  }
  const judges = judgeModels(set);
  for (const m of judges) await assertPriced(env, m, defaultModel, "Judge");

  const nVariants = input.variants.length;
  const trialBudget = judges.length > 0 ? input.maxSpendUsd * (1 - JUDGE_BUDGET_SHARE) : input.maxSpendUsd;
  const variantBudget = trialBudget / nVariants;
  if (input.trialSpendLimitUsd !== undefined && input.trialSpendLimitUsd > variantBudget) {
    throw apiError("invalid_request",
      `\`trialSpendLimitUsd\` ($${input.trialSpendLimitUsd}) is more than a variant's share of the budget ($${round6(variantBudget)}); lower it or raise budget.maxSpendUsd`);
  }
  const perSwarmConcurrency = Math.max(1, Math.floor(input.maxConcurrency / nVariants));
  const runId = randomId("evr", 10);
  const stored: StoredVariant[] = input.variants.map((v, i) => ({
    name: v.name, ...(v.agent ? { agent: v.agent } : {}), model: configs[i]!.model ?? null, swarmId: null, budgetUsd: variantBudget,
  }));
  const registration = {
    id: runId, tenantId, evalSet: set.slug, evalSetVersion: set.version, trials: input.trials,
    maxConcurrency: input.maxConcurrency, maxSpendUsd: input.maxSpendUsd, trialTimeoutSeconds: input.trialTimeoutSeconds,
    label: input.label, variants: stored, improvements: frozen?.refs,
  };
  // A pre-update eval DO would ignore the replay plan and report a successful run with missing cases.
  if (replays.length) {
    await callTenantRpcOrPending("evalRegisterReplayRun", () => evals.evalRegisterReplayRun({
      ...registration, replays, trialSpendLimitUsd: input.trialSpendLimitUsd,
    }), "Eval store");
  } else {
    await evals.evalRegisterRun(registration);
  }

  const swarmIds: Record<string, string> = {};
  try {
    for (const [i, v] of input.variants.entries()) {
      if (!prompts.length) break;
      const workerCfg = configs[i]!;
      const items: SwarmItemInput[] = [];
      for (const c of prompts) {
        const verify = codeVerifySpec(effectiveGraders(set.defaults, c));
        for (let trial = 1; trial <= input.trials; trial++) {
          items.push({
            prompt: c.input.prompt,
            metadata: { evalRunId: runId, variant: v.name, caseId: c.id, trial },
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
      }, { publicOrigin: "" });
      swarmIds[v.name] = swarm.id;
    }
    return evals.evalStartRun(runId, swarmIds);
  } catch (err) {
    const api = extractApiError(err);
    await evals.evalFailRun(runId, { code: api?.code ?? "eval_run_start_failed", message: api?.message ?? String(err).slice(0, 500) }, Object.values(swarmIds))
      .catch(() => {});
    throw err;
  }
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** `code` graders' `env` values are write-only, as a run's `verify.env` is: `"***"` on every read. */
function redactGraders(graders: GraderSpec[]): GraderSpec[] {
  return graders.map((g) => (g.type === "code" && g.env ? redactVerifySpec(g) : g));
}

export function redactEvalSet<T extends Pick<EvalSet, "defaults" | "cases">>(set: T): T {
  return {
    ...set,
    defaults: { ...set.defaults, graders: redactGraders(set.defaults.graders) },
    cases: set.cases.map((c) => (c.graders ? { ...c, graders: redactGraders(c.graders) } : c)),
  };
}

/**
 * A PUT may send back a set as it was read: `"***"` in a code grader's env keeps the saved value of the same grader
 * (same case and grader id, same command and cwd), else the PUT fails with `400 redacted_value_unmatched`.
 */
export function restoreEvalSetSecrets(input: EvalSetInput, previous: Pick<EvalSet, "defaults" | "cases"> | null): EvalSetInput {
  const restore = (graders: GraderSpec[], saved: GraderSpec[] | undefined) => graders.map((g) => {
    if (g.type !== "code" || !g.env) return g;
    const source = saved?.find((s) => s.type === "code" && s.id === g.id);
    return restoreVerifySpec(g, source ? [source] : [], { requireSameCommandAndCwd: true });
  });
  const savedCases = new Map((previous?.cases ?? []).map((c) => [c.id, c]));
  return {
    ...input,
    defaults: { graders: restore(input.defaults?.graders ?? [], previous?.defaults.graders) },
    cases: input.cases.map((c) => (c.graders ? { ...c, graders: restore(c.graders, savedCases.get(c.id)?.graders) } : c)),
  };
}

export async function upsertEvalSet(
  env: Env,
  tenantId: string,
  slug: string,
  raw: Record<string, unknown>,
): Promise<{ set: EvalSet; created: boolean }> {
  const cleanSlug = assertEvalSlug(slug);
  const evals = evalsStub(env, tenantId);
  // A client may send back the read-only label. Only completed runs determine it.
  const { expectedVersion, lifecycle: _lifecycle, ...body } = raw;
  const input = restoreEvalSetSecrets(normalizeEvalSetInput(body), await evals.evalGetSet(cleanSlug));
  const { set, created } = expectedVersion === undefined ? await evals.evalPutSet(cleanSlug, input)
    : await callTenantRpcOrPending("evalSaveSet", () => evals.evalSaveSet(cleanSlug, input,
      intField(expectedVersion, "expectedVersion", 0, Number.MAX_SAFE_INTEGER, 0)), "Eval store");
  return { set: redactEvalSet(set), created };
}

export async function deleteEvalSetForTenant(env: Env, tenantId: string, slug: string) {
  const deleted = await evalsStub(env, tenantId).evalDeleteSet(assertEvalSlug(slug));
  if (!deleted) throw apiError("eval_set_not_found", `Eval set '${slug}' not found`);
  return { deleted };
}

export async function listEvalSetsForTenant(env: Env, tenantId: string): Promise<{ sets: EvalSetSummary[] }> {
  return { sets: await evalsStub(env, tenantId).evalListSets() };
}

export async function getEvalSetForTenant(env: Env, tenantId: string, slug: string, version?: number): Promise<EvalSet> {
  const cleanSlug = assertEvalSlug(slug);
  if (version !== undefined) intField(version, "version", 1, Number.MAX_SAFE_INTEGER, 1);
  const set = await evalsStub(env, tenantId).evalGetSet(cleanSlug, version);
  if (!set) throw apiError("eval_set_not_found", `Eval set '${cleanSlug}'${version !== undefined ? ` version ${version}` : ""} not found`);
  return redactEvalSet(set);
}

export async function listEvalRunsForTenant(
  env: Env,
  tenantId: string,
  opts: { evalSet?: string; limit?: number; cursor?: string } = {},
): Promise<{ runs: EvalRunView[]; nextCursor: string | null }> {
  if (opts.evalSet !== undefined && !SLUG_RE.test(opts.evalSet)) throw apiError("invalid_request", "`evalSet` must be an eval set slug");
  const limit = intField(opts.limit, "limit", 1, 200, 50);
  return evalsStub(env, tenantId).evalListRuns({
    ...(opts.evalSet ? { evalSet: opts.evalSet } : {}),
    limit,
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
  });
}

export function evalRunQuery(query: Record<string, string | undefined>) {
  const limit = intQuery(query.resultsLimit, "resultsLimit", 1, EVAL_RESULTS_PAGE_MAX);
  return { results: boolQuery(query.results, true), limit, cursor: query.resultsCursor || undefined };
}

export async function getEvalRunForTenant(
  env: Env,
  tenantId: string,
  id: string,
  opts: { results?: boolean; limit?: number; cursor?: string } = {},
): Promise<EvalRunView> {
  const limit = opts.limit === undefined ? undefined : intField(opts.limit, "resultsLimit", 1, EVAL_RESULTS_PAGE_MAX, 1);
  const run = await evalsStub(env, tenantId).evalGetRun(id, {
    results: opts.results ?? true,
    ...(limit !== undefined ? { limit } : {}),
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
  });
  if (!run) throw apiError("eval_run_not_found", `Eval run '${id.slice(0, 80)}' not found`);
  return run;
}

export async function cancelEvalRunForTenant(env: Env, tenantId: string, id: string): Promise<EvalRunView> {
  return evalsStub(env, tenantId).evalCancelRun(id);
}

export async function compareEvalRunsForTenant(
  env: Env,
  tenantId: string,
  body: Record<string, unknown>,
): Promise<EvalComparison> {
  const runs = body.runs;
  if (!Array.isArray(runs) || runs.length !== 2 || !runs.every((r) => typeof r === "string" && r)) {
    throw apiError("invalid_request", "`runs` must list exactly two eval run ids");
  }
  const variants = body.variants;
  if (variants !== undefined && (!Array.isArray(variants) || variants.length !== 2 || !variants.every((v) => typeof v === "string"))) {
    throw apiError("invalid_request", "`variants` must list one variant name per run");
  }
  const evals = evalsStub(env, tenantId);
  const [a, b] = await Promise.all((runs as string[]).map((id) => evals.evalGetRun(id, { results: false })));
  if (!a) throw apiError("eval_run_not_found", `Eval run '${String(runs[0]).slice(0, 80)}' not found`);
  if (!b) throw apiError("eval_run_not_found", `Eval run '${String(runs[1]).slice(0, 80)}' not found`);
  for (const r of [a, b]) {
    if (r.summary.length === 0) throw apiError("eval_comparison_unavailable", `Eval run '${r.id}' is ${r.status}; compare it once it has ended`);
  }
  if (a.evalSet !== b.evalSet || a.evalSetVersion !== b.evalSetVersion) {
    throw apiError("eval_set_version_mismatch",
      `The runs used different eval sets (${a.evalSet} v${a.evalSetVersion}, ${b.evalSet} v${b.evalSetVersion}); compare runs on the same set version`);
  }
  const names = (variants as string[] | undefined) ?? [a.summary[0]!.name, b.summary[0]!.name];
  for (const [i, r] of [a, b].entries()) {
    if (!r.summary.some((s) => s.name === names[i])) throw apiError("invalid_request", `Eval run '${r.id}' has no variant '${String(names[i]).slice(0, 64)}'`);
  }
  if (a.id === b.id && names[0] === names[1]) throw apiError("invalid_request", "Compare two different variants or two different runs");
  // Only the two compared variants' results, without output excerpts, cross the RPC boundary.
  const [ra, rb] = await Promise.all([evals.evalRunVariantResults(a.id, names[0]!), evals.evalRunVariantResults(b.id, names[1]!)]);
  return compareRuns(
    { id: a.id, summary: a.summary, results: ra },
    { id: b.id, summary: b.summary, results: rb },
    { variantA: names[0]!, variantB: names[1]! },
  );
}

export async function planEvalWork(env: Env, tenantId: string, raw: unknown) {
  const input = parseWorkRequest(raw);
  return workBreakdown(input, await getEvalSetForTenant(env, tenantId, input.evalSet, input.version));
}

export function registerEvalRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn): void {
  app.post("/v2/evals/work-breakdown", tenantRoute("agent:read", async (c, auth) =>
    c.json(await planEvalWork(c.env, auth.tenantId, await readBody(c)))));
  app.get("/v2/improvements", tenantRoute("agent:admin", async (c, auth) =>
    c.json(await handleImprovements(c.env, auth, "list", c.req.query()))));
  app.get("/v2/improvements/:id", tenantRoute("agent:admin", async (c, auth) =>
    c.json(await handleImprovements(c.env, auth, "get", c.req.param()))));
  app.post("/v2/improvements/generate", tenantRoute("agent:admin", async (c, auth) =>
    c.json(await handleImprovements(c.env, auth, "generate", await readBody(c)))));
  for (const action of ["edit", "dismiss", "test", "apply", "undo"] as const) {
    const review = tenantRoute("agent:admin", async (c, auth) =>
      c.json(await handleImprovements(c.env, auth, action, { ...await readBody(c), id: c.req.param("id") }), action === "test" ? 202 : 200));
    app.post(`/v2/improvements/:id/${action}`, review);
    if (action === "edit") app.post("/v2/improvements/:id/save", review);
  }

  app.post("/v2/evals/suggestions", tenantRoute("agent:run", async (c, auth) =>
    c.json(await handleSuggestions(c.env, auth, "generate", await readBody(c)))));
  app.get("/v2/evals/suggestions", tenantRoute("agent:read", async (c, auth) =>
    c.json(await handleSuggestions(c.env, auth, "list", c.req.query()))));
  app.get("/v2/evals/suggestions/:id", tenantRoute("agent:read", async (c, auth) =>
    c.json(await handleSuggestions(c.env, auth, "get", c.req.param()))));
  app.put("/v2/evals/suggestions/:id", tenantRoute("agent:run", async (c, auth) =>
    c.json(await handleSuggestions(c.env, auth, "edit", { ...await readBody(c), id: c.req.param("id") }))));
  app.post("/v2/evals/suggestions/:id/dismiss", tenantRoute("agent:run", async (c, auth) =>
    c.json(await handleSuggestions(c.env, auth, "dismiss", { ...await readBody(c), id: c.req.param("id") }))));
  const accept = tenantRoute("agent:run", async (c, auth) =>
    c.json(await handleSuggestions(c.env, auth, "accept", { ...await readBody(c), id: c.req.param("id") })));
  app.post("/v2/evals/suggestions/:id/accept", accept);
  app.post("/v2/evals/suggestions/:id/save", accept);

  app.put("/v2/evals/sets/:slug", tenantRoute("agent:run", async (c, auth) => {
    const { set, created } = await upsertEvalSet(c.env, auth.tenantId, slugParam(c), await readBody(c));
    return c.json(set, created ? 201 : 200);
  }));

  app.get("/v2/evals/sets", tenantRoute("agent:read", async (c, auth) =>
    c.json(await listEvalSetsForTenant(c.env, auth.tenantId))));

  app.get("/v2/evals/sets/:slug", tenantRoute("agent:read", async (c, auth) => {
    const slug = slugParam(c);
    const version = intQuery(c.req.query("version"), "version", 1, Number.MAX_SAFE_INTEGER);
    return c.json(await getEvalSetForTenant(c.env, auth.tenantId, slug, version));
  }));

  app.delete("/v2/evals/sets/:slug", tenantRoute("agent:run", async (c, auth) =>
    c.json(await deleteEvalSetForTenant(c.env, auth.tenantId, slugParam(c)))));

  app.post("/v2/agents/:idOrKey/runs/:runId/replay", tenantRoute("agent:run", async (c, auth) => {
    const entry = await getTenantStub(c.env, auth.tenantId).resolveAgent(c.req.param("idOrKey")!);
    if (!entry) throw apiError("agent_not_found", "Agent not found");
    return c.json(await startReplay(c.env, auth, entry.id, c.req.param("runId")!, await readBody(c)), 202);
  }));

  app.post("/v2/evals/runs", tenantRoute("agent:run", async (c, auth) =>
    c.json(await createEvalRun(c.env, auth, await readBody(c)), 202)));

  app.get("/v2/evals/runs", tenantRoute("agent:read", async (c, auth) => {
    const evalSet = c.req.query("evalSet") || undefined;
    const limit = intQuery(c.req.query("limit"), "limit", 1, 200) ?? 50;
    const cursor = c.req.query("cursor") || undefined;
    return c.json(await listEvalRunsForTenant(c.env, auth.tenantId, { evalSet, limit, cursor }));
  }));

  app.get("/v2/evals/runs/:id", tenantRoute("agent:read", async (c, auth) => {
    const id = c.req.param("id") ?? "";
    return c.json(await getEvalRunForTenant(c.env, auth.tenantId, id, evalRunQuery(c.req.query())));
  }));

  app.get("/v2/evals/runs/:id/comparison", tenantRoute("agent:read", async (c, auth) => {
    const id = c.req.param("id") ?? "";
    const run = await getEvalRunForTenant(c.env, auth.tenantId, id, { results: false });
    if (run.variants.length < 2) throw apiError("eval_comparison_unavailable", "This run has one variant; compare two runs with POST /v2/evals/compare");
    if (!run.comparison) throw apiError("eval_comparison_unavailable", `The run is ${run.status}; its comparison is ready when it ends`);
    return c.json({ runId: run.id, status: run.status, summary: run.summary, ...run.comparison });
  }));

  app.post("/v2/evals/runs/:id/cancel", tenantRoute("agent:run", async (c, auth) =>
    c.json(await cancelEvalRunForTenant(c.env, auth.tenantId, c.req.param("id") ?? ""))));

  app.post("/v2/evals/compare", tenantRoute("agent:read", async (c, auth) =>
    c.json(await compareEvalRunsForTenant(c.env, auth.tenantId, await readBody(c)))));
}
