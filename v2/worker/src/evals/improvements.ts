import { getAgentStub } from "../agent/shared.ts";
import { assertTenantScope } from "../auth.ts";
import { canonicalJson, computeConfigHash } from "../lib/config-hash.ts";
import { apiError } from "../lib/error-codes.ts";
import { lookupCatalogModel } from "../model-catalog-data.ts";
import { expandModelAlias, parsePiModelRef } from "../model-ids.ts";
import { listV2Models } from "../models.ts";
import { redactTranscriptText } from "../ops-transcripts.ts";
import { getSkillStore, selectSkillsBySelectors } from "../skills.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { callTenantRpcOrPending, getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import type { AuthContext, Env } from "../types.ts";
import type { Base, Improvement, Patch, Ref, Review } from "./improvement-store.ts";
import type { Suggestion, Target } from "./mine.ts";
import { replayOverrides } from "./replay.ts";
import { createEvalRun, evalConfig } from "./routes.ts";
import { evalsStub } from "./store.ts";
import { collectSuggestions, required, suggestionCursor, suggestionTarget } from "./suggestions.ts";
import { EVAL_MAX_VARIANTS } from "./types.ts";

const invalid = (message: string) => apiError("invalid_request", message);
const drift = () => apiError("conflict", "Configuration changed. Generate and test a new suggestion.");

async function snapshot(env: Env, tenantId: string, target: Target) {
  const tenant = getTenantStub(env, tenantId);
  const { defaultModel } = await tenant.getMe();
  const agent = target.agent ? await getAgentStub(env, target.agent).getState(defaultModel) : null;
  const def = target.definitionSlug ? await tenant.getDefinition(target.definitionSlug) : null;
  const state = agent ?? def?.config;
  if (!state) throw apiError("not_found", "No such definition");
  if (agent && (!agent.configHash || agent.tenantId !== tenantId)) throw drift();
  const model = expandModelAlias(requestsDefaultModel(state.model) ? defaultModel : state.model!, env);
  const config = evalConfig(state, model);
  const skills = config.skills?.length || config.builtins?.includes("skills")
    ? await getSkillStore(env).listSkills(tenantId) : [];
  const attached = selectSkillsBySelectors(skills, config.skills ?? []);
  const base: Base = {
    configHash: agent?.configHash ?? computeConfigHash(state),
    updatedAt: agent?.updatedAt ?? def!.updatedAt, model,
    skillsHash: computeConfigHash({ skills: attached.map(s => [s.slug, s.contentHash]) }),
  };
  return { base, config, available: skills.filter(s => !attached.includes(s)) };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

async function alternatives(env: Env, tenantId: string, { config, base }: Snapshot) {
  const current = lookupCatalogModel(base.model);
  // Catalog aliases can share pricing metadata across distinct provider routes.
  if (!current || parsePiModelRef(base.model, env).provider !== current.provider) return [];
  const models = await listV2Models(env, tenantId, { provider: current.provider, keyScope: config.keyScope, availableOnly: true });
  return models.filter(m => m.id !== current.id && lookupCatalogModel(m.id)?.id === m.id &&
    (!current.reasoning || m.reasoning) && current.input.every(i => m.input.includes(i)));
}

// The editable override is a replacement, never a transport or policy object. Do not
// persist even unchanged header values or a URL copied from the original configuration.
function safe(value: unknown) {
  const text = JSON.stringify(value);
  return !/:\/\/|\b(?:authorization|password|secret|api[_-]?key|access[_-]?token)["']?\s*[:=]/i.test(text)
    && redactTranscriptText(text) === text;
}

function toolSchemas(tools: Patch["tools"]) {
  if (!tools?.length || !safe(tools)) return;
  try { return replayOverrides({ tools }).tools; } catch { return; }
}

async function edit(env: Env, tenantId: string, d: Improvement, current: Snapshot, raw: unknown) {
  const { config, available } = current;
  if (!raw || typeof raw !== "object" || Object.keys(raw).length !== 1 || !Object.hasOwn(raw, d.kind) || !safe(raw)) {
    throw invalid("Supply one safe replacement of the same kind");
  }
  const { instructions, model, skills, tools } = replayOverrides(raw);
  if (instructions?.trim() && instructions !== config.instructions) return { patch: { instructions } };
  if (model && (await alternatives(env, tenantId, current)).some(m => m.id === model)) return { patch: { model } };
  if (skills && canonicalJson(skills.slice(0, -1)) === canonicalJson(config.skills)) {
    const skill = available.find(s => s.slug === skills.at(-1));
    if (skill) return { patch: { skills }, skillHash: skill.contentHash };
  }
  if (tools) {
    const before = toolSchemas(config.tools);
    const schema = ({ name, parameters }: NonNullable<Patch["tools"]>[number]) => ({ name, parameters });
    if (before && canonicalJson(before.map(schema)) === canonicalJson(tools.map(schema)) &&
        tools.filter((v, i) => v.description !== before[i].description).length === 1) return { patch: { tools } };
  }
  throw invalid("Change instructions, one tool description, one added skill or the catalog model");
}

async function generate(env: Env, tenantId: string, target: Target, goal?: string) {
  const store = evalsStub(env, tenantId);
  const [current, { drafts, coverage }, saved] = await Promise.all([
    snapshot(env, tenantId, target), collectSuggestions(env, tenantId, target, goal), store.evalObservations(target, goal),
  ]);
  const signals = [...saved, ...drafts.filter(d => d.direction === "prevent")];
  const live = new Set(await getTenantStub(env, tenantId).liveRunIds(signals.flatMap(s => s.evidence.map(e => e.runId))));
  const savedIds = new Set(saved.map(s => s.id));
  const model = signals.length ? (await alternatives(env, tenantId, current))[0]?.id : undefined;
  const changes = propose(target, current, signals, live, savedIds, model);
  return { coverage, created: await store.saveImprovements(changes) };
}

export function propose(target: Target, { base, config, available }: Snapshot,
  signals: Pick<Suggestion, "id" | "reason" | "evidence" | "accepted">[],
  live: Set<string>, savedIds: Set<string>, model?: string) {
  const groups = new Map<string, Improvement>();
  const tools = toolSchemas(config.tools);
  for (const s of signals) {
    const stored = savedIds.has(s.id);
    const evidence = s.evidence.filter(e => live.has(e.runId));
    if (!evidence.length) continue;
    // Traffic selects a fixed template. No prompt, answer, issue text or grader is interpolated.
    const tool = /Failed tool|Tool loop|issue tool:/i.test(s.reason);
    const schema = /structured output|Output needed correction/.test(s.reason);
    const goalMiss = /Missed goal|rubric/i.test(s.reason);
    const reason = schema ? "Structured output needed correction" : tool ? "Tool failed or repeated"
      : goalMiss ? "Goal or rubric missed" : "Run failure or reported issue";
    function add(patch: Patch, benefit: string, risk: string, skillHash?: string) {
      if (!safe(patch)) return;
      const kind = Object.keys(patch)[0] as keyof Patch;
      const id = "imp_" + computeConfigHash({ target, base, patch, skillHash });
      const d: Improvement = groups.get(id) ?? {
        id, revision: 1, state: "draft", target, base, configHash: base.configHash, kind, patch, reason, benefit, risk, skillHash, evidence: [],
      };
      for (const { runId, agentId, url } of evidence) {
        if (d.evidence.length >= 5 || d.evidence.some(e => e.runId === runId)) continue;
        d.evidence.push({ runId, agentId, url, ...(stored && { suggestionId: s.id, accepted: s.accepted }) });
      }
      groups.set(id, d);
    }
    const rule = schema ? "For structured output, check required fields and types before sending only the requested value."
      : tool ? "After a tool error, check its inputs before retrying. Never report success without confirmation."
      : goalMiss ? "Before finishing, check each requested outcome against the evidence and name any unfinished step."
      : "If blocked, explain the last verified step and ask for the one missing fact needed to continue.";
    if (!config.instructions?.includes(rule)) {
      add({ instructions: [config.instructions, rule].filter(Boolean).join("\n") },
        schema ? "Reduce invalid outputs" : tool ? "Avoid blind retries and false success" : "Make unresolved work visible",
        "Can add unnecessary checks to simple requests");
    }
    const failedName = /Failed tool ([\w.-]+?)(?:\. | |$)/.exec(s.reason)?.[1];
    const index = tools?.findIndex(t => t.name === failedName);
    if (tools && index !== undefined && index >= 0) {
      const hint = "Check required arguments before calling. Confirm success from the result.";
      if (!tools[index].description?.includes(hint)) add({ tools: tools.map((t, i) => i === index
        ? { ...t, description: [t.description, hint].filter(Boolean).join(" ") } : t) },
        "Clarify the failed tool's call contract", "A longer description consumes context");
    }
    if (config.builtins?.includes("skills")) {
      const terms = schema ? /json|schema|structured/ : tool ? /tool|retry|recovery/ : goalMiss ? /goal|checklist|review/ : /recovery|troubleshoot/;
      const skill = available.find(s => terms.test([s.slug, ...s.tags].join(" ").toLowerCase()));
      if (skill) add({ skills: [...config.skills ?? [], skill.slug] },
        "Make the matching team procedure available", "The skill may be outdated or distract from the task", skill.contentHash);
    }
    if (model) add({ model }, "Check whether another model handles these failures better",
      "Cost, latency and answer quality may change");
  }
  return [...groups.values()];
}

const fields = {
  generate: ["agent", "definitionSlug", "goal"], list: ["agent", "definitionSlug", "cursor"], get: ["id"],
  edit: ["id", "revision", "patch"], dismiss: ["id", "revision"], apply: ["id", "revision", "evalRunId", "confirm"],
  undo: ["id", "revision", "evalRunId", "confirm"],
  test: ["id", "revision", "evalSet", "version", "trials", "budget", "others"],
};

function confirmation(d: Improvement) {
  const action = d.state === "applied" ? "Undo" : "Apply";
  const audience = d.target.agent ? `all future runs of agent ${d.target.agent}`
    : `new agents using definition ${d.target.definitionSlug} (existing agents unchanged)`;
  const digest = computeConfigHash({ change: [d.id, d.revision, d.evalRunId, d.patch] });
  return `${action} ${d.kind} for ${audience} [${digest}]`;
}

export async function handleImprovements(env: Env, auth: AuthContext, action: keyof typeof fields, args: Record<string, unknown>) {
  const { tenantId } = auth;
  const scope = (key: string) => assertTenantScope(auth, auth.kind === "oauth" ? ["agents", "mcp"] : key);
  scope("agent:admin");
  scope("agent:read");
  if (action === "test") scope("agent:run");
  if (Object.keys(args).some(k => !fields[action].includes(k))) throw invalid("Unexpected improvement field");
  const store = evalsStub(env, tenantId);
  const tenant = getTenantStub(env, tenantId);
  if (action === "generate" || action === "list") {
    const target = await suggestionTarget(env, tenantId, args);
    if (target?.definitionSlug || (!target && action === "list")) scope("definitions:read");
    if (action === "generate") {
      if (!target) throw invalid("Choose an agent or definitionSlug");
      return generate(env, tenantId, target, args.goal === undefined ? undefined : redactTranscriptText(required(args.goal, "goal")));
    }
    const page = await store.listImprovements(target, suggestionCursor(args));
    const live = new Set(await tenant.liveRunIds(page.improvements.map(d => d.runId)));
    return { ...page, improvements: page.improvements.filter(d => live.has(d.runId) || d.canUndo).map(({ canUndo, runId, ...d }) =>
      ({ ...d, runId: live.has(runId) ? runId : undefined })) };
  }

  async function load(input: unknown) {
    const ref = input as Ref;
    const id = required(ref?.id, "id");
    const revision = action === "get" ? undefined : ref.revision;
    if (action !== "get" && (!Number.isSafeInteger(revision) || !revision || revision < 1)) throw invalid("A positive revision is required");
    const d = await store.getImprovement(id, action === "undo" ? undefined : revision);
    if (action === "undo" && (d.revision !== revision || !d.canUndo)) throw apiError("conflict", "Review the latest application");
    if (d.target.definitionSlug) {
      scope("definitions:read");
      if (action === "apply" || action === "undo" || action === "test") scope("definitions:write");
    }
    const live = new Set(await tenant.liveRunIds(d.evidence.map(e => e.runId)));
    if (!d.canUndo && !live.has(d.evidence[0].runId)) throw apiError("not_found", "Improvement source unavailable");
    d.evidence = d.evidence.filter(e => live.has(e.runId));
    return d;
  }

  let d = await load(args);
  const liveIds = new Set(d.evidence.map(e => e.runId));
  const { id, revision, target } = d;
  const review = (input: Review) => callTenantRpcOrPending("confirmReview", async () => {
    try {
      return await store.confirmReview(input);
    } catch (err) {
      // V2-L72: the old store checked the same draft revision, but cannot guard Apply or Undo.
      if ((input.action !== "edit" && input.action !== "dismiss") || !isMissingRpcMethod(err, "confirmReview")) throw err;
      const legacy = store as typeof store & { reviewImprovement(draft: typeof input): Promise<Improvement> };
      return legacy.reviewImprovement(input);
    }
  }, "Eval store");
  if (action === "get" && d.canUndo) {
    d.canUndo = target.agent ? await getAgentStub(env, target.agent).canUndoApply(id)
      : await tenant.canUndoDefinitionApply(target.definitionSlug!, id);
  }
  if (action === "apply" || action === "undo") {
    if (args.confirm !== confirmation(d)) throw apiError("conflict", "Review the patch and target. Pass the current confirmation in confirm.");
  }
  if (action === "dismiss") {
    d = await review({ id, revision, action });
  } else if (action !== "get" && action !== "undo") {
    const current = await snapshot(env, tenantId, target);
    function check(item: Improvement) {
      if (canonicalJson(item.target) !== canonicalJson(target) || canonicalJson(item.base) !== canonicalJson(current.base) ||
        (item.skillHash && current.available.find(s => s.slug === item.patch.skills?.at(-1))?.contentHash !== item.skillHash)) throw drift();
    }
    check(d);
    if (action === "edit") {
      const replacement = await edit(env, tenantId, d, current, args.patch);
      d = await review({ id, revision, action, ...replacement });
    } else if (action === "test") {
      const others = args.others ?? [];
      if (!Array.isArray(others) || others.length > EVAL_MAX_VARIANTS - 2) throw invalid("Too many candidates");
      const items = [d, ...await Promise.all(others.map(load))];
      items.forEach(check);
      const { evalSet, version, trials, budget } = args;
      const run = await createEvalRun(env, auth, { evalSet, version, trials, budget,
        variants: [{ name: "baseline", config: {} }, ...items.map(i => ({ name: i.id, config: i.patch }))],
      }, { base: current.config, refs: items.map(({ id, revision }) => ({ id, revision })) });
      d = { ...d, revision: revision + 1, evalRunId: run.id };
    }
  }
  if (action === "apply" || action === "undo") {
    const evalRunId = required(args.evalRunId, "evalRunId");
    d = await review({ id, revision, action, tenantId, evalRunId });
  }
  d.evidence = d.evidence.filter(e => liveIds.has(e.runId));
  const { base, skillHash, ...detail } = d;
  if (!d.evalRunId || d.state === "dismissed") return { ...detail, lifecycle: "Draft" };
  const result = await store.improvementResult(id, d.evalRunId);
  const canApply = result.canApply && d.state === "draft";
  return { ...detail, lifecycle: d.state === "applied" ? "Applied" : result.status === "completed" ? "Tested" : "Draft",
    confirmation: canApply || d.canUndo ? confirmation(d) : undefined, result: { ...result, canApply,
    experimentDraft: { target, configHash: d.configHash, control: {}, candidate: d.patch, evalRunId: d.evalRunId } } };
}
