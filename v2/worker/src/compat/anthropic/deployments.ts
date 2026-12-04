/**
 * Managed Agents scheduled deployments (`/anthropic/v1/deployments`, `/anthropic/v1/deployment_runs`) in the shapes of
 * `@anthropic-ai/sdk` 1.14.0 (`resources/beta/deployments.ts`, `deployment-runs.ts`).
 *
 * A deployment is a facade document (`cma.deployment`, parent its agent) that binds an agent version, an environment,
 * resources, vaults, a budget and its `initial_events`, with an optional cron `schedule`. Each run creates one session
 * exactly as a client would: through the worker's own `POST /anthropic/v1/sessions` and `POST …/events`, as the
 * deployment's own tenant key (`anthropic-deployment:<id>`, sealed in its document, deleted when it is archived or
 * deleted), so admission, billing, the monthly cap, suspension and the session's `budget` apply as to any session.
 *
 * Scheduling, as for OpenAI automations:
 * - The schedule is a TenantDO facade timer (`lib/compat-timers.ts`, namespace `cma.deployment`). Its handler
 *   (`fireAnthropicDeployment`) only starts the slot's durable task (`ANTHROPIC_DEPLOYMENT_WORKFLOW` on Cloudflare
 *   Workflows, or `DurableTaskDO` on the self-host engine), `cmad-<tenant>-<deployment>-<scheduled_at>`, and says when
 *   the schedule fires next. The instance id makes each slot run once; the run id and the session's idempotency key
 *   are derived from `(deployment, scheduled_at)` too, so a retried step finds what the first attempt made.
 * - The task (`deployment-workflow.ts`) loads and checks the deployment, creates the session, sends the initial events,
 *   and records one `deployment_run`: with `session_id`, or with a vendor `error` (exactly one is set). A first turn
 *   that is refused (402 monthly cap or credits, 403 suspended, 429) removes the session it made.
 * - Failure behaviour is the vendor's: an archived or missing agent archives the deployment and records no run; an
 *   archived or missing environment, vault, file or memory store, an archived roster agent, a retired model or a
 *   suspended account records a failed run and pauses the deployment (`paused_reason.error.type` = the run's
 *   `error.type`); a rate limit, a refused session or an outage records a failed run and the schedule goes on.
 *
 * Lifecycle and run events go to `deployment-events.ts` for webhooks. `DELETE /v1/deployments/{id}` is a camelRun
 * addition (the Console's delete); the rest is the vendor's API.
 */
import type { Context, Hono } from "hono";
import { getAgentStub } from "../../agent-do.ts";
import { mintTenantApiKey, openSecret, sealSecret, vaultSecret } from "../../crypto.ts";
import { durableTask, durableTaskId } from "../../lib/durable-task.ts";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "../../schedules.ts";
import { reportFundingBlocked } from "../../funding-guard.ts";
import { monthlyCapEnforced } from "../../starter-credit.ts";
import { getTenantStub, platformCreditReserve } from "../../tenant-do.ts";
import { isMissingRpcMethod } from "../../tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "../../types.ts";
import { emitDeploymentEvent, type DeploymentLifecycleType, type DeploymentRunEventType } from "./deployment-events.ts";
import { CompatError, invalid, notFound } from "./errors.ts";
import { NS_FILE } from "./files.ts";
import { assertManagedModelNotRetired, normalizeMetadata, type Json } from "./mapping.ts";
import { NS_MEMSTORE } from "./memory.ts";
import { rosterOf } from "./multiagent.ts";
import { checkInitialOutcomes } from "./outcomes.ts";
import { sessionVaultIds } from "./vaults.ts";

type C = Context<{ Bindings: Env }>;
type Tenant = ReturnType<typeof getTenantStub>;
export type InternalFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

export const NS_DEPLOYMENT = "cma.deployment";
export const NS_DEPLOYMENT_RUN = "cma.deployment_run";
/** Per deployment: what its runs change (`last_run_at`, the run count), kept apart so a run never overwrites an update. */
const NS_DEPLOYMENT_STATE = "cma.deployment_state";
const NS_AGENT = "cma.agent";
const NS_AGENT_VERSION = "cma.agent_version";
const NS_ENV = "cma.env";
const NS_SESSION = "cma.session";
const NS_VAULT = "cma.vault";

/** Anthropic's limit of scheduled deployments per organization. */
export const MAX_SCHEDULED_DEPLOYMENTS = 1000;
/** Runs kept per deployment; older ones are removed as new ones are recorded. */
export const MAX_RUNS_KEPT = 1000;
const MAX_INITIAL_EVENTS = 50;
const MAX_VAULTS = 50;
const MAX_RESOURCES = 500;
const UPCOMING_RUNS = 5;

const DEPLOYMENT_ID_RE = /^depl_[A-Za-z0-9]{1,64}$/;
const RUN_ID_RE = /^drun_[A-Za-z0-9]{1,64}$/;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghijkmnopqrstuvwxyz";

function encode(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

function randomId(prefix: "depl" | "drun"): string {
  const bytes = new Uint8Array(22);
  crypto.getRandomValues(bytes);
  return `${prefix}_01${encode(bytes)}`;
}

async function hashedId(prefix: "drun", seed: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)));
  return `${prefix}_01${encode(digest.slice(0, 22))}`;
}

/** The run of a scheduled slot: at most one per `(deployment_id, scheduled_at)`, as at Anthropic. */
export function scheduledRunId(deploymentId: string, scheduledAt: number): Promise<string> {
  return hashedId("drun", `cma-deployment-run:${deploymentId}:${scheduledAt}`);
}

/** The durable task of one scheduled slot. */
export function deploymentSlotTaskId(tenantId: string, deploymentId: string, scheduledAt: number): Promise<string> {
  return durableTaskId("cmad", tenantId, deploymentId, scheduledAt);
}

// ---- Documents ---------------------------------------------------------------------------------------------------

export interface DeploymentDoc extends Json {
  /** The public fields, as rendered (computed `schedule` fields and `status` aside). */
  deployment: Json;
  camel: {
    keyId: string;
    keySealed: string;
    origin: string;
    /** The resources as given, write-only credentials included, sealed: what each session is created with. */
    resourcesSealed: string | null;
  };
}

interface StateDoc extends Json {
  last_run_at: string | null;
  runs: number;
}

const nowIso = () => new Date().toISOString();

function renderSchedule(p: Json, state: StateDoc | null, now: number): Json | null {
  const s = p.schedule as Json | null;
  if (!s) return null;
  return {
    type: "cron",
    expression: s.expression,
    timezone: s.timezone,
    last_run_at: state?.last_run_at ?? null,
    upcoming_runs_at: p.archived_at ? [] : upcomingRuns(s, now, UPCOMING_RUNS).map((t) => new Date(t).toISOString()),
  };
}

export function renderDeployment(d: DeploymentDoc, state: StateDoc | null, now = Date.now()): Json {
  const p = d.deployment;
  return {
    type: "deployment",
    id: p.id,
    agent: p.agent,
    archived_at: p.archived_at ?? null,
    created_at: p.created_at,
    description: p.description ?? null,
    environment_id: p.environment_id,
    initial_events: p.initial_events,
    metadata: p.metadata ?? {},
    name: p.name,
    paused_reason: p.archived_at ? null : (p.paused_reason ?? null),
    resources: p.resources ?? [],
    schedule: renderSchedule(p, state, now),
    // Archived deployments report `active` with `archived_at` set, as at Anthropic.
    status: !p.archived_at && p.paused_reason ? "paused" : "active",
    updated_at: p.updated_at,
    vault_ids: p.vault_ids ?? [],
    ...(p.budget ? { budget: p.budget } : {}),
  };
}

function upcomingRuns(schedule: Json, from: number, n: number): number[] {
  const out: number[] = [];
  let t = from;
  for (let i = 0; i < n; i++) {
    t = computeNextScheduleDue(null, String(schedule.expression), t, String(schedule.timezone));
    out.push(t);
  }
  return out;
}

/** When the schedule fires next after `from` (Unix ms). */
export function nextOccurrence(schedule: Json, from: number): number {
  return computeNextScheduleDue(null, String(schedule.expression), from, String(schedule.timezone));
}

async function readState(tenant: Tenant, id: string): Promise<StateDoc | null> {
  return (await tenant.compatGet(NS_DEPLOYMENT_STATE, id)) as StateDoc | null;
}

async function loadDoc(tenant: Tenant, id: string): Promise<DeploymentDoc> {
  const doc = DEPLOYMENT_ID_RE.test(id) ? ((await tenant.compatGet(NS_DEPLOYMENT, id)) as DeploymentDoc | null) : null;
  if (!doc) throw notFound("Deployment", id);
  return doc;
}

async function saveDoc(tenant: Tenant, d: DeploymentDoc): Promise<void> {
  await tenant.compatPut(NS_DEPLOYMENT, String(d.deployment.id), d, String((d.deployment.agent as Json).id));
}

function lifecycle(env: Env, tenantId: string, d: DeploymentDoc, type: DeploymentLifecycleType): Promise<void> {
  const id = String(d.deployment.id);
  return emitDeploymentEvent(env, {
    id: `${id}:${type}:${String(d.deployment.updated_at)}`,
    type,
    tenantId,
    createdAt: nowIso(),
    data: { type: "deployment", id },
  });
}

// ---- Validation --------------------------------------------------------------------------------------------------

const CREATE_FIELDS = new Set(["agent", "environment_id", "initial_events", "name", "budget", "description", "metadata", "resources", "schedule", "vault_ids"]);

function rejectUnknown(body: Json, allowed: ReadonlySet<string>, where = ""): void {
  for (const k of Object.keys(body)) if (!allowed.has(k)) throw invalid(`Failed to parse request body: unknown field "${where}${k}"`);
}

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const versionDocId = (agentId: string, version: number) => `${agentId}@${String(version).padStart(8, "0")}`;

/** `agent`: an id (its latest version) or `{ type: "agent", id, version? }`, resolved to a version that exists. */
async function resolveAgentRef(tenant: Tenant, raw: unknown): Promise<Json> {
  let id: unknown;
  let version: unknown;
  if (typeof raw === "string") id = raw;
  else if (isObj(raw)) {
    rejectUnknown(raw, new Set(["type", "id", "version"]), "agent.");
    if (raw.type !== undefined && raw.type !== "agent") throw invalid("agent.type must be 'agent'");
    id = raw.id;
    version = raw.version;
  } else throw invalid("agent is required: an agent id or { type: 'agent', id, version }");
  if (typeof id !== "string" || id.length < 1 || id.length > 128) throw invalid("agent.id must be a string of 1-128 characters");
  const doc = (await tenant.compatGet(NS_AGENT, id)) as { agent: Json } | null;
  if (!doc) throw notFound("Agent", id);
  if (doc.agent.archived_at) throw invalid(`Agent '${id}' is archived`);
  let agent = doc.agent;
  if (version !== undefined && version !== null) {
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw invalid("agent.version must be a positive integer");
    if (version !== agent.version) {
      const v = (await tenant.compatGet(NS_AGENT_VERSION, versionDocId(id, version))) as Json | null;
      if (!v) throw new CompatError(404, "not_found_error", `Agent '${id}' has no version ${version}`);
      agent = v;
    }
  }
  assertManagedModelNotRetired(String((agent.model as Json | undefined)?.id ?? ""));
  return { type: "agent", id, version: agent.version };
}

async function checkEnvironment(tenant: Tenant, raw: unknown): Promise<string> {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 128) throw invalid("environment_id is required");
  const doc = (await tenant.compatGet(NS_ENV, raw)) as { environment: Json } | null;
  if (!doc) throw notFound("Environment", raw);
  if (doc.environment.archived_at) throw invalid(`Environment '${raw}' is archived`);
  return raw;
}

const CONTENT_TYPES = new Set(["text", "image", "document", "redacted"]);

/** `initial_events`: 1-50 of `user.message`, `user.define_outcome` and a final `system.message` after a `user.message`. */
function checkInitialEvents(raw: unknown): Json[] {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid("initial_events must hold at least 1 event");
  if (raw.length > MAX_INITIAL_EVENTS) throw invalid(`initial_events may hold at most ${MAX_INITIAL_EVENTS} events`);
  raw.forEach((ev, i) => {
    if (!isObj(ev)) throw invalid(`initial_events.${i} must be an object`);
    const where = `initial_events.${i}`;
    if (ev.type === "user.message" || ev.type === "system.message") {
      if (!Array.isArray(ev.content) || ev.content.length === 0) throw invalid(`${where}.content must be a non-empty array`);
      ev.content.forEach((b, j) => {
        if (!isObj(b) || typeof b.type !== "string") throw invalid(`${where}.content.${j} must be a content block`);
        if (ev.type === "system.message" ? b.type !== "text" : !CONTENT_TYPES.has(b.type)) {
          throw invalid(`${where}.content.${j}: '${b.type.slice(0, 64)}' blocks are not accepted here`);
        }
        if (b.type === "text" && (typeof b.text !== "string" || b.text.length === 0)) throw invalid(`${where}.content.${j}.text must be a non-empty string`);
      });
      if (ev.type === "system.message") {
        if (i !== raw.length - 1) throw invalid(`${where}: a system.message must be the final event`);
        if ((raw[i - 1] as Json | undefined)?.type !== "user.message") throw invalid(`${where}: a system.message must immediately follow a user.message`);
      }
    } else if (ev.type !== "user.define_outcome") {
      throw invalid(`${where}: '${String(ev.type).slice(0, 64)}' events are not accepted in initial_events (send user.message, user.define_outcome or system.message)`);
    }
  });
  if (!raw.some((ev) => (ev as Json).type === "user.message" || (ev as Json).type === "user.define_outcome")) {
    throw invalid("initial_events must hold a user.message or a user.define_outcome");
  }
  checkInitialOutcomes(raw);
  return structuredClone(raw) as Json[];
}

function checkSchedule(raw: unknown): Json | null {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) throw invalid("schedule must be an object");
  rejectUnknown(raw, new Set(["type", "expression", "timezone"]), "schedule.");
  if (raw.type !== undefined && raw.type !== "cron") throw invalid("schedule.type must be 'cron'");
  if (typeof raw.expression !== "string" || raw.expression.length < 1 || raw.expression.length > 256) throw invalid("schedule.expression is required");
  if (typeof raw.timezone !== "string" || raw.timezone.length < 1) throw invalid("schedule.timezone is required");
  let expression: string;
  try {
    expression = validateCronExpression(raw.expression);
    validateScheduleTimeZone(raw.timezone);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw invalid(/timeZone/.test(message) ? "schedule.timezone must be a valid IANA timezone" : `schedule.expression: ${message}`);
  }
  const schedule = { type: "cron", expression, timezone: raw.timezone };
  try {
    nextOccurrence(schedule, Date.now());
  } catch (error) {
    throw invalid(`schedule.expression: ${error instanceof Error ? error.message : String(error)}`);
  }
  return schedule;
}

function checkBudget(raw: unknown): Json | null {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) throw invalid("budget must be an object");
  const amt = raw.max_list_cost;
  if ((raw.type !== undefined && raw.type !== "limit") || !isObj(amt) || amt.currency !== "USD" || typeof amt.amount !== "string" || !/^(0|[1-9]\d{0,11})$/.test(amt.amount)) {
    throw invalid('budget must be { type: "limit", max_list_cost: { amount: "<cents>", currency: "USD" } }');
  }
  return { type: "limit", max_list_cost: { amount: amt.amount, currency: "USD" } };
}

function checkMetadata(raw: unknown, base: Record<string, string> = {}): Record<string, string> {
  const out = normalizeMetadata(raw, base);
  for (const [k, v] of Object.entries(out)) {
    if (k.length > 64) throw invalid("metadata: keys are at most 64 characters");
    if (v.length > 512) throw invalid("metadata: values are at most 512 characters");
  }
  return out;
}

function checkName(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 256) throw invalid("name is required (1-256 characters)");
  return raw;
}

function checkDescription(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 2048) throw invalid("description must be a string of at most 2048 characters");
  return raw;
}

/** The facade context a deployment route needs (`Cma` in routes.ts has all of it). */
export interface DeploymentCma {
  env: Env;
  exec: ExecutionContext;
  auth: AuthContext;
  tenant: Tenant;
  origin: string;
  internal: InternalFetch;
}

export interface DeploymentHelpers {
  route: (scope: string | readonly string[], handler: (c: C, cma: DeploymentCma) => Promise<Response>) => (c: C) => Promise<Response>;
  READ: string;
  WRITE: string;
  readJson(c: C): Promise<Json>;
  limitParam(c: C, def?: number, max?: number): number;
  pageParam(c: C): string | undefined;
  boolParam(c: C, name: string): boolean;
  createdAtParam(c: C, bounds: ReadonlyArray<"gt" | "gte" | "lt" | "lte">): (createdAt: unknown) => boolean;
  /** Checks session resources as `POST /v1/sessions` does: each parses, and its file or memory store exists. */
  checkResources(cma: DeploymentCma, raw: unknown[]): Promise<void>;
}

async function checkResources(h: DeploymentHelpers, cma: DeploymentCma, raw: unknown): Promise<{ public: Json[]; sealed: string | null }> {
  if (raw === undefined || raw === null) return { public: [], sealed: null };
  if (!Array.isArray(raw)) throw invalid("resources must be an array");
  if (raw.length > MAX_RESOURCES) throw invalid(`At most ${MAX_RESOURCES} resources`);
  await h.checkResources(cma, raw);
  if (raw.length === 0) return { public: [], sealed: null };
  // `authorization_token` is write-only: kept sealed for the sessions, never returned.
  const shown = raw.map((r) => {
    const { authorization_token: _token, ...rest } = r as Json;
    return rest;
  });
  return { public: shown, sealed: await sealSecret(JSON.stringify(raw), vaultSecret(cma.env)) };
}

async function checkVaults(cma: DeploymentCma, raw: unknown): Promise<string[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) throw invalid("vault_ids must be an array of vault ids");
  if (raw.length > MAX_VAULTS) throw invalid(`vault_ids may hold at most ${MAX_VAULTS} vaults`);
  return sessionVaultIds(cma, raw);
}

async function countScheduled(tenant: Tenant, except: string | null): Promise<number> {
  let n = 0;
  let after: string | undefined;
  for (let i = 0; i < 5; i++) {
    const page = await tenant.compatList(NS_DEPLOYMENT, { limit: 1000, after, order: "asc" });
    for (const d of page.docs as DeploymentDoc[]) if (d.deployment.schedule && !d.deployment.archived_at && d.deployment.id !== except) n++;
    if (!page.next) break;
    after = page.next;
  }
  return n;
}

/** A schedule needs the slot task's engine here: refused now (its named 503) rather than never firing. */
function assertEngine(env: Env): void {
  try {
    durableTask(env, "anthropic_deployment");
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw new CompatError(503, "overloaded_error", `Scheduled deployments cannot run here: ${error.code}: ${error.message}`);
  }
}

/** Sets the deployment's timer to its next slot, or removes it (paused, archived, manual-only). */
async function arm(tenant: Tenant, d: DeploymentDoc): Promise<void> {
  const p = d.deployment;
  const due = p.schedule && !p.archived_at && !p.paused_reason ? nextOccurrence(p.schedule as Json, Date.now()) : null;
  try {
    await tenant.compatTimerSet(NS_DEPLOYMENT, String(p.id), due);
  } catch (error) {
    if (isMissingRpcMethod(error, "compatTimerSet")) {
      throw new CompatError(503, "overloaded_error", "This account's storage is still updating to code with timers; retry in a few minutes");
    }
    throw error;
  }
}

/** Archives a deployment (terminal): its timer and its key go. */
export async function archiveDeploymentDoc(env: Env, tenantId: string, tenant: Tenant, d: DeploymentDoc): Promise<void> {
  if (d.deployment.archived_at) return;
  const now = nowIso();
  d.deployment.archived_at = now;
  d.deployment.updated_at = now;
  d.deployment.paused_reason = null;
  await saveDoc(tenant, d);
  await tenant.compatTimerSet(NS_DEPLOYMENT, String(d.deployment.id), null);
  await tenant.deleteApiKey(d.camel.keyId).catch(() => false);
  await lifecycle(env, tenantId, d, "deployment.archived");
}

/** An archived agent archives its deployments, as at Anthropic (`POST /v1/agents/{id}/archive`). */
export async function archiveAgentDeployments(env: Env, tenantId: string, tenant: Tenant, agentId: string): Promise<void> {
  let after: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await tenant.compatList(NS_DEPLOYMENT, { parent: agentId, limit: 100, after, order: "asc" });
    for (const d of page.docs as DeploymentDoc[]) await archiveDeploymentDoc(env, tenantId, tenant, d);
    if (!page.next) break;
    after = page.next;
  }
}

// ---- Runs --------------------------------------------------------------------------------------------------------

export type RunError = { type: string; message: string };
export type Trigger = { type: "schedule"; scheduled_at: string } | { type: "manual" };

/** A failure the step retries (an outage); anything else is the run's outcome. */
export class DeploymentRetry extends Error {}

/** Why a run cannot start, read from the facade documents before anything is created. */
export type Preflight = { kind: "ok" } | { kind: "archive"; reason: string } | { kind: "fail"; error: RunError; pause: boolean };

export async function preflight(env: Env, tenantId: string, tenant: Tenant, d: DeploymentDoc): Promise<Preflight> {
  const p = d.deployment;
  const ref = p.agent as Json;
  const agentDoc = (await tenant.compatGet(NS_AGENT, String(ref.id))) as { agent: Json } | null;
  if (!agentDoc) return { kind: "archive", reason: `agent \`${String(ref.id)}\` was deleted` };
  if (agentDoc.agent.archived_at) return { kind: "archive", reason: `agent \`${String(ref.id)}\` is archived` };
  const version = ref.version === agentDoc.agent.version
    ? agentDoc.agent
    : ((await tenant.compatGet(NS_AGENT_VERSION, versionDocId(String(ref.id), Number(ref.version)))) as Json | null);
  if (!version) return { kind: "archive", reason: `agent \`${String(ref.id)}\` version ${String(ref.version)} was deleted` };
  try {
    assertManagedModelNotRetired(String((version.model as Json | undefined)?.id ?? ""));
  } catch (error) {
    return { kind: "fail", error: { type: "unknown_error", message: error instanceof Error ? error.message : String(error) }, pause: true };
  }
  {
    for (const e of rosterOf(version.multiagent as Json | null | undefined).entries) {
      if (e?.type !== "agent" || typeof e.id !== "string") continue;
      const sub = (await tenant.compatGet(NS_AGENT, e.id)) as { agent: Json } | null;
      if (!sub || sub.agent.archived_at) {
        return { kind: "fail", error: { type: "agent_archived_error", message: `subagent \`${e.id}\` is archived` }, pause: true };
      }
    }
  }
  const envDoc = (await tenant.compatGet(NS_ENV, String(p.environment_id))) as { environment: Json } | null;
  if (!envDoc) return { kind: "fail", error: { type: "environment_not_found_error", message: `environment \`${String(p.environment_id)}\` not found` }, pause: true };
  if (envDoc.environment.archived_at) return { kind: "fail", error: { type: "environment_archived_error", message: `environment \`${String(p.environment_id)}\` is archived` }, pause: true };
  const vaultIds = (p.vault_ids ?? []) as string[];
  if (vaultIds.length) {
    const vaults = await tenant.compatGetMany(NS_VAULT, vaultIds);
    for (let i = 0; i < vaultIds.length; i++) {
      const v = (vaults[i] as { vault?: Json } | null)?.vault;
      if (!v) return { kind: "fail", error: { type: "vault_not_found_error", message: `vault \`${vaultIds[i]}\` not found` }, pause: true };
      if (v.archived_at) return { kind: "fail", error: { type: "vault_archived_error", message: `vault \`${vaultIds[i]}\` is archived` }, pause: true };
    }
  }
  for (const r of (p.resources ?? []) as Json[]) {
    if (r.type === "file") {
      if (!(await tenant.compatGet(NS_FILE, String(r.file_id)))) {
        return { kind: "fail", error: { type: "file_not_found_error", message: `file \`${String(r.file_id)}\` not found` }, pause: true };
      }
    } else if (r.type === "memory_store") {
      const s = (await tenant.compatGet(NS_MEMSTORE, String(r.memory_store_id))) as { store?: Json } | null;
      if (!s?.store) return { kind: "fail", error: { type: "session_resource_not_found_error", message: `memory store \`${String(r.memory_store_id)}\` not found` }, pause: true };
      if (s.store.archived_at) return { kind: "fail", error: { type: "memory_store_archived_error", message: `memory store \`${String(r.memory_store_id)}\` is archived` }, pause: true };
    }
  }
  // The monthly cap refuses the run before a session exists (a run on a capped account would fail at its start, after
  // its session was made). Credits and a BYOK key are the run's own admission, as for any session.
  const profile = await tenant.getProfile();
  if (profile && monthlyCapEnforced(profile, Boolean(platformCreditReserve(env, tenantId))) && profile.monthSpendUsd >= profile.monthlyCapUsd) {
    const error = new ApiError(402, "monthly_cap_exceeded", `Monthly spending cap of $${profile.monthlyCapUsd} reached.`);
    await reportFundingBlocked(env, error, { tenantId, billing: "platform", surface: "deployment_run" }).catch(() => {});
    return { kind: "fail", error: { type: "session_creation_rejected_error", message: `${error.code}: ${error.message}` }, pause: false };
  }
  return { kind: "ok" };
}

/** A refused facade call as the run's vendor error, and whether it pauses the deployment. */
function runErrorOf(status: number, message: string, d: DeploymentDoc): { error: RunError; pause: boolean } {
  if (status === 429) return { error: { type: "session_rate_limited_error", message }, pause: false };
  if (status === 403 && /tenant_suspended/.test(message)) return { error: { type: "organization_disabled_error", message }, pause: true };
  if (status === 401) {
    return {
      error: { type: "session_creation_rejected_error", message: `The deployment's camelRun API key (anthropic-deployment:${String(d.deployment.id)}) was deleted; create the deployment again.` },
      pause: false,
    };
  }
  if (status >= 500) return { error: { type: "unknown_error", message }, pause: false };
  return { error: { type: "session_creation_rejected_error", message }, pause: false };
}

async function facade(
  env: Env,
  exec: ExecutionContext,
  internal: InternalFetch,
  d: DeploymentDoc,
  method: string,
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<{ status: number; json: Json | null; message: string }> {
  const token = await openSecret(d.camel.keySealed, vaultSecret(env));
  let res: Response;
  try {
    res = await internal(
      new Request(`${d.camel.origin}/anthropic${path}`, {
        method,
        headers: {
          "x-api-key": token,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "managed-agents-2026-04-01",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      exec,
    );
  } catch (error) {
    return { status: 503, json: null, message: `camelRun could not be reached: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) };
  }
  const text = await res.text();
  let json: Json | null = null;
  try {
    json = text ? (JSON.parse(text) as Json) : null;
  } catch {
    json = null;
  }
  const err = (json?.error ?? null) as Json | null;
  const message = typeof err?.message === "string" ? err.message.slice(0, 1000) : `camelRun returned HTTP ${res.status}`;
  return { status: res.status, json, message };
}

export type DeliveryOutcome = { session_id: string | null; error: RunError | null; pause: boolean };

/**
 * Creates the run's session (the run id is its idempotency key: a retry finds the session the first attempt made)
 * and marks it as the deployment's. `retryable`: an outage throws `DeploymentRetry` for the step to retry.
 */
export async function createRunSession(
  env: Env,
  exec: ExecutionContext,
  internal: InternalFetch,
  tenant: Tenant,
  d: DeploymentDoc,
  runId: string,
  retryable: boolean,
): Promise<DeliveryOutcome> {
  const p = d.deployment;
  const resources = d.camel.resourcesSealed ? JSON.parse(await openSecret(d.camel.resourcesSealed, vaultSecret(env))) as Json[] : [];
  const body: Json = {
    agent: p.agent,
    environment_id: p.environment_id,
    ...(resources.length ? { resources } : {}),
    ...((p.vault_ids as string[] | undefined)?.length ? { vault_ids: p.vault_ids } : {}),
    ...(p.budget ? { budget: p.budget } : {}),
  };
  const res = await facade(env, exec, internal, d, "POST", "/v1/sessions", body, runId);
  if (res.status === 200 && typeof res.json?.id === "string") {
    const sessionId = res.json.id;
    const doc = (await tenant.compatGet(NS_SESSION, sessionId)) as Json | null;
    const s = doc?.session as Json | undefined;
    if (doc && s && s.deployment_id !== p.id) {
      s.deployment_id = p.id;
      await tenant.compatPut(NS_SESSION, sessionId, doc, String((s.agent as Json | undefined)?.id ?? ""));
    }
    return { session_id: sessionId, error: null, pause: false };
  }
  if (retryable && res.status >= 500) throw new DeploymentRetry(`Session creation returned HTTP ${res.status}: ${res.message}`);
  return { session_id: null, ...runErrorOf(res.status, res.message, d) };
}

/** Sends the initial events to the run's session once: a session that already has a turn got them. */
export async function sendRunEvents(
  env: Env,
  exec: ExecutionContext,
  internal: InternalFetch,
  tenant: Tenant,
  d: DeploymentDoc,
  sessionId: string,
  retryable: boolean,
): Promise<{ error: RunError | null; pause: boolean }> {
  const doc = (await tenant.compatGet(NS_SESSION, sessionId)) as { camelAgentId?: string; logged?: unknown[] } | null;
  if (doc?.camelAgentId) {
    const runs = (await getAgentStub(env, doc.camelAgentId).getRunState()).runs;
    if (runs.length > 0 || (doc.logged?.length ?? 0) > 0) return { error: null, pause: false };
  }
  const res = await facade(env, exec, internal, d, "POST", `/v1/sessions/${sessionId}/events`, { events: d.deployment.initial_events });
  if (res.status === 200) return { error: null, pause: false };
  if (retryable && res.status >= 500) throw new DeploymentRetry(`Sending the initial events returned HTTP ${res.status}: ${res.message}`);
  return runErrorOf(res.status, res.message, d);
}

/** A session whose first turn was refused is removed: a run has a session or an error, never both. */
export async function discardRunSession(env: Env, exec: ExecutionContext, internal: InternalFetch, d: DeploymentDoc, sessionId: string): Promise<void> {
  const res = await facade(env, exec, internal, d, "DELETE", `/v1/sessions/${sessionId}`);
  if (res.status !== 200 && res.status !== 404) {
    console.error(JSON.stringify({ event: "deployment_session_discard_failed", deployment: d.deployment.id, session: sessionId, status: res.status }));
    if (res.status >= 500) throw new DeploymentRetry(`Removing the refused session returned HTTP ${res.status}`);
  }
}

/**
 * Records a run (once: a retried record keeps the first), and what it changes: a scheduled run sets `last_run_at`,
 * a failure that pauses pauses the deployment, and the oldest runs past `MAX_RUNS_KEPT` go. A scheduled run's
 * `deployment_run.*` events are the slot task's own steps (`deployment-workflow.ts`), so a retried record raises none.
 */
export async function recordRun(
  env: Env,
  tenantId: string,
  input: { runId: string; deploymentId: string; agent: Json; trigger: Trigger; startedAt: string; outcome: DeliveryOutcome },
): Promise<Json> {
  const tenant = getTenantStub(env, tenantId);
  const existing = (await tenant.compatGet(NS_DEPLOYMENT_RUN, input.runId)) as Json | null;
  if (existing) return existing;
  const run: Json = {
    type: "deployment_run",
    id: input.runId,
    agent: input.agent,
    created_at: nowIso(),
    deployment_id: input.deploymentId,
    error: input.outcome.session_id ? null : (input.outcome.error ?? { type: "unknown_error", message: "The run created no session." }),
    session_id: input.outcome.session_id,
    trigger_context: input.trigger,
  };
  await tenant.compatPut(NS_DEPLOYMENT_RUN, input.runId, run, input.deploymentId, { ifAbsent: true });
  const state = (await readState(tenant, input.deploymentId)) ?? { last_run_at: null, runs: 0 };
  state.runs = (state.runs ?? 0) + 1;
  if (input.trigger.type === "schedule") state.last_run_at = input.startedAt;
  const excess = state.runs - MAX_RUNS_KEPT;
  if (excess > 0) {
    const old = await tenant.compatList(NS_DEPLOYMENT_RUN, { parent: input.deploymentId, limit: Math.min(excess, 1000), order: "asc" });
    for (const r of old.docs) if (await tenant.compatDelete(NS_DEPLOYMENT_RUN, String(r.id))) state.runs--;
  }
  await tenant.compatPut(NS_DEPLOYMENT_STATE, input.deploymentId, state, input.deploymentId);
  if (input.trigger.type === "schedule") {
    const error = run.error as RunError | null;
    if (error && input.outcome.pause) {
      const d = (await tenant.compatGet(NS_DEPLOYMENT, input.deploymentId)) as DeploymentDoc | null;
      if (d && !d.deployment.archived_at && !d.deployment.paused_reason) {
        d.deployment.paused_reason = { type: "error", error: { type: error.type } };
        d.deployment.updated_at = nowIso();
        await saveDoc(tenant, d);
        await tenant.compatTimerSet(NS_DEPLOYMENT, input.deploymentId, null);
        await lifecycle(env, tenantId, d, "deployment.paused");
      }
    }
  }
  return run;
}

export function runEvent(env: Env, tenantId: string, run: Json, type: DeploymentRunEventType): Promise<void> {
  return emitDeploymentEvent(env, {
    id: `${String(run.id)}:${type}`,
    type,
    tenantId,
    createdAt: nowIso(),
    data: {
      type: "deployment_run",
      id: String(run.id),
      deployment_id: String(run.deployment_id),
      session_id: (run.session_id as string | null | undefined) ?? null,
      error_type: ((run.error as RunError | null | undefined)?.type) ?? null,
    },
  });
}

// ---- Scheduled slots ---------------------------------------------------------------------------------------------

/** The params of one slot's task (`deployment-workflow.ts`). */
export interface DeploymentSlot {
  v: 1;
  tenantId: string;
  deploymentId: string;
  /** The slot (Unix ms): the instant the cron matched, before any delay. */
  scheduledAt: number;
}

/**
 * The deployment's timer fired (TenantDO's alarm, `registerCompatTimer` in index.ts). It starts the slot's task, whose
 * id makes the slot run once (a retried alarm keeps `dueAt` and finds the task), and returns the next slot. A slot that
 * fires late (a TenantDO that updated late, an outage) runs once, late; the slots it missed are not backfilled.
 * Without an engine for the task this throws its 503 and the alarm retries.
 */
export async function fireAnthropicDeployment(env: Env, tenantId: string, id: string, dueAt: number, now = Date.now()): Promise<number | null> {
  const tenant = getTenantStub(env, tenantId);
  const d = (await tenant.compatGet(NS_DEPLOYMENT, id)) as DeploymentDoc | null;
  const p = d?.deployment;
  if (!p || p.archived_at || p.paused_reason || !p.schedule) return null;
  const slot: DeploymentSlot = { v: 1, tenantId, deploymentId: id, scheduledAt: dueAt };
  await durableTask<DeploymentSlot>(env, "anthropic_deployment").start(await deploymentSlotTaskId(tenantId, id, dueAt), slot);
  return nextOccurrence(p.schedule as Json, Math.max(now, dueAt));
}

/** What the slot's first step decided: nothing to do, a failed run to record, or a session to create. */
export type SlotPlan =
  | { v: 1; action: "skip"; reason: string }
  | { v: 1; action: "fail" | "run"; runId: string; agent: Json; startedAt: string; error: RunError | null; pause: boolean };

/**
 * Task step 1: the deployment as it is now, checked; a run that exists already (or an archive) ends the task. Its
 * `deployment_run.started` is the next step's, so a retried plan raises it once.
 */
export async function planSlot(env: Env, o: DeploymentSlot): Promise<SlotPlan> {
  const tenant = getTenantStub(env, o.tenantId);
  const d = (await tenant.compatGet(NS_DEPLOYMENT, o.deploymentId)) as DeploymentDoc | null;
  const p = d?.deployment;
  if (!d || !p) return { v: 1, action: "skip", reason: "deleted" };
  if (p.archived_at) return { v: 1, action: "skip", reason: "archived" };
  if (p.paused_reason) return { v: 1, action: "skip", reason: "paused" };
  if (!p.schedule) return { v: 1, action: "skip", reason: "manual-only" };
  const runId = await scheduledRunId(o.deploymentId, o.scheduledAt);
  if (await tenant.compatGet(NS_DEPLOYMENT_RUN, runId)) return { v: 1, action: "skip", reason: "recorded" };
  const pre = await preflight(env, o.tenantId, tenant, d);
  if (pre.kind === "archive") {
    // As at Anthropic: an archived or deleted agent archives the deployment, and no run is recorded.
    await archiveDeploymentDoc(env, o.tenantId, tenant, d);
    return { v: 1, action: "skip", reason: pre.reason };
  }
  const startedAt = nowIso();
  const plan: SlotPlan = pre.kind === "fail"
    ? { v: 1, action: "fail", runId, agent: p.agent as Json, startedAt, error: pre.error, pause: pre.pause }
    : { v: 1, action: "run", runId, agent: p.agent as Json, startedAt, error: null, pause: false };
  return plan;
}

export async function loadDeploymentDoc(env: Env, tenantId: string, id: string): Promise<DeploymentDoc | null> {
  return (await getTenantStub(env, tenantId).compatGet(NS_DEPLOYMENT, id)) as DeploymentDoc | null;
}

// ---- Routes ------------------------------------------------------------------------------------------------------

export function registerDeploymentRoutes(app: Hono<{ Bindings: Env }>, h: DeploymentHelpers): void {
  const { route, READ, WRITE } = h;
  const did = (c: C) => {
    const id = c.req.param("id") ?? "";
    if (!DEPLOYMENT_ID_RE.test(id)) throw notFound("Deployment", id);
    return id;
  };
  const respond = async (c: C, cma: DeploymentCma, d: DeploymentDoc) =>
    c.json(renderDeployment(d, await readState(cma.tenant, String(d.deployment.id))));
  const writable = (d: DeploymentDoc) => {
    if (d.deployment.archived_at) throw invalid("Archived deployments cannot be modified");
  };

  app.post("/v1/deployments", route(WRITE, async (c, cma) => {
    const body = await h.readJson(c);
    rejectUnknown(body, CREATE_FIELDS);
    const name = checkName(body.name);
    const description = checkDescription(body.description);
    const initialEvents = checkInitialEvents(body.initial_events);
    const schedule = checkSchedule(body.schedule);
    const budget = checkBudget(body.budget);
    const metadata = checkMetadata(body.metadata);
    const agent = await resolveAgentRef(cma.tenant, body.agent);
    const environmentId = await checkEnvironment(cma.tenant, body.environment_id);
    const vaultIds = await checkVaults(cma, body.vault_ids);
    const resources = await checkResources(h, cma, body.resources);
    if (schedule) {
      assertEngine(cma.env);
      if ((await countScheduled(cma.tenant, null)) >= MAX_SCHEDULED_DEPLOYMENTS) {
        throw invalid(`This account has reached ${MAX_SCHEDULED_DEPLOYMENTS} scheduled deployments`);
      }
    }
    const id = randomId("depl");
    const now = nowIso();
    // The deployment's own key: each run creates its session as a request would, after this request's key is gone.
    const key = await mintTenantApiKey(cma.auth.tenantId);
    await cma.tenant.createApiKey({ id: key.id, name: `anthropic-deployment:${id}`, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    const d: DeploymentDoc = {
      deployment: {
        id, agent, archived_at: null, budget, created_at: now, description, environment_id: environmentId, initial_events: initialEvents,
        metadata, name, paused_reason: null, resources: resources.public, schedule, updated_at: now, vault_ids: vaultIds,
      },
      camel: { keyId: key.id, keySealed: await sealSecret(key.token, vaultSecret(cma.env)), origin: cma.origin, resourcesSealed: resources.sealed },
    };
    try {
      await saveDoc(cma.tenant, d);
      await arm(cma.tenant, d);
    } catch (error) {
      await cma.tenant.deleteApiKey(key.id).catch(() => false);
      await cma.tenant.compatDelete(NS_DEPLOYMENT, id).catch(() => false);
      throw error;
    }
    await lifecycle(cma.env, cma.auth.tenantId, d, "deployment.created");
    return c.json(renderDeployment(d, null));
  }));

  app.get("/v1/deployments", route(READ, async (c, cma) => {
    const limit = h.limitParam(c, 20, 100);
    const includeArchived = h.boolParam(c, "include_archived");
    const status = c.req.query("status");
    if (status !== undefined && status !== "active" && status !== "paused") throw invalid("status must be 'active' or 'paused'");
    if (status !== undefined && includeArchived) throw invalid("status and include_archived cannot be combined");
    const agentId = c.req.query("agent_id");
    const created = h.createdAtParam(c, ["gte", "lte"]);
    const docs: DeploymentDoc[] = [];
    let after = h.pageParam(c);
    let more = false;
    for (let i = 0; i < 20 && docs.length < limit; i++) {
      const page = await cma.tenant.compatList(NS_DEPLOYMENT, { limit: limit - docs.length, after, order: "desc", ...(agentId ? { parent: agentId } : {}) });
      for (const d of page.docs as DeploymentDoc[]) {
        const p = d.deployment;
        if (!includeArchived && p.archived_at) continue;
        if (!created(p.created_at)) continue;
        if (status && (status === "paused") !== Boolean(p.paused_reason)) continue;
        docs.push(d);
      }
      after = page.next ?? undefined;
      more = Boolean(page.next);
      if (!page.next) break;
    }
    const states = docs.length ? await cma.tenant.compatGetMany(NS_DEPLOYMENT_STATE, docs.map((d) => String(d.deployment.id))) : [];
    const now = Date.now();
    return c.json({ data: docs.map((d, i) => renderDeployment(d, states[i] as StateDoc | null, now)), next_page: more ? (after ?? null) : null });
  }));

  app.get("/v1/deployments/:id", route(READ, async (c, cma) => respond(c, cma, await loadDoc(cma.tenant, did(c)))));

  app.post("/v1/deployments/:id", route(WRITE, async (c, cma) => {
    const d = await loadDoc(cma.tenant, did(c));
    const body = await h.readJson(c);
    rejectUnknown(body, CREATE_FIELDS);
    writable(d);
    const p = { ...d.deployment };
    if (body.name !== undefined) p.name = checkName(body.name);
    if (body.description !== undefined) p.description = checkDescription(body.description);
    if (body.initial_events !== undefined) p.initial_events = checkInitialEvents(body.initial_events);
    if (body.schedule !== undefined) p.schedule = checkSchedule(body.schedule);
    if (body.budget !== undefined) p.budget = checkBudget(body.budget);
    if (body.metadata !== undefined) p.metadata = body.metadata === null ? {} : checkMetadata(body.metadata, p.metadata as Record<string, string>);
    if (body.agent !== undefined) {
      if (body.agent === null) throw invalid("agent cannot be cleared");
      p.agent = await resolveAgentRef(cma.tenant, body.agent);
    }
    if (body.environment_id !== undefined) p.environment_id = await checkEnvironment(cma.tenant, body.environment_id);
    if (body.vault_ids !== undefined) p.vault_ids = await checkVaults(cma, body.vault_ids);
    let resourcesSealed = d.camel.resourcesSealed;
    if (body.resources !== undefined) {
      const r = await checkResources(h, cma, body.resources);
      p.resources = r.public;
      resourcesSealed = r.sealed;
    }
    if (p.schedule && !p.paused_reason) assertEngine(cma.env);
    if (p.schedule && !d.deployment.schedule && (await countScheduled(cma.tenant, String(p.id))) >= MAX_SCHEDULED_DEPLOYMENTS) {
      throw invalid(`This account has reached ${MAX_SCHEDULED_DEPLOYMENTS} scheduled deployments`);
    }
    p.updated_at = nowIso();
    d.deployment = p;
    d.camel.resourcesSealed = resourcesSealed;
    await saveDoc(cma.tenant, d);
    await arm(cma.tenant, d);
    await lifecycle(cma.env, cma.auth.tenantId, d, "deployment.updated");
    return respond(c, cma, d);
  }));

  app.post("/v1/deployments/:id/pause", route(WRITE, async (c, cma) => {
    const d = await loadDoc(cma.tenant, did(c));
    writable(d);
    if ((d.deployment.paused_reason as Json | null)?.type !== "manual") {
      // Pause suppresses scheduled runs from now on; running sessions go on.
      d.deployment.paused_reason = { type: "manual" };
      d.deployment.updated_at = nowIso();
      await saveDoc(cma.tenant, d);
      await arm(cma.tenant, d);
      await lifecycle(cma.env, cma.auth.tenantId, d, "deployment.paused");
    }
    return respond(c, cma, d);
  }));

  app.post("/v1/deployments/:id/unpause", route(WRITE, async (c, cma) => {
    const d = await loadDoc(cma.tenant, did(c));
    writable(d);
    if (d.deployment.paused_reason) {
      if (d.deployment.schedule) assertEngine(cma.env);
      // The schedule resumes from its next slot; the slots missed while paused are not backfilled.
      d.deployment.paused_reason = null;
      d.deployment.updated_at = nowIso();
      await saveDoc(cma.tenant, d);
      await arm(cma.tenant, d);
      await lifecycle(cma.env, cma.auth.tenantId, d, "deployment.unpaused");
    }
    return respond(c, cma, d);
  }));

  app.post("/v1/deployments/:id/archive", route(WRITE, async (c, cma) => {
    const d = await loadDoc(cma.tenant, did(c));
    await archiveDeploymentDoc(cma.env, cma.auth.tenantId, cma.tenant, d);
    return respond(c, cma, d);
  }));

  // camelRun addition: the vendor deletes from its Console (`deployment.deleted`), not through this API.
  app.delete("/v1/deployments/:id", route(WRITE, async (c, cma) => {
    const d = await loadDoc(cma.tenant, did(c));
    const id = String(d.deployment.id);
    await cma.tenant.compatDelete(NS_DEPLOYMENT, id); // its timer goes with it
    await cma.tenant.compatDeleteByParent(NS_DEPLOYMENT_RUN, id);
    await cma.tenant.compatDelete(NS_DEPLOYMENT_STATE, id);
    await cma.tenant.deleteApiKey(d.camel.keyId).catch(() => false);
    d.deployment.updated_at = nowIso();
    await lifecycle(cma.env, cma.auth.tenantId, d, "deployment.deleted");
    return c.json({ id, type: "deployment_deleted" });
  }));

  app.post("/v1/deployments/:id/run", route(WRITE, async (c, cma) => {
    const d = await loadDoc(cma.tenant, did(c));
    if (d.deployment.archived_at) throw invalid("Archived deployments cannot be run");
    // A manual run is allowed while paused, records `trigger_context.type: "manual"` and leaves the schedule as it is.
    const runId = randomId("drun");
    const startedAt = nowIso();
    const pre = await preflight(cma.env, cma.auth.tenantId, cma.tenant, d);
    let outcome: DeliveryOutcome;
    if (pre.kind === "archive") outcome = { session_id: null, error: { type: "agent_archived_error", message: pre.reason }, pause: false };
    else if (pre.kind === "fail") outcome = { session_id: null, error: pre.error, pause: false };
    else {
      outcome = await createRunSession(cma.env, cma.exec, cma.internal, cma.tenant, d, runId, false);
      if (outcome.session_id) {
        const sent = await sendRunEvents(cma.env, cma.exec, cma.internal, cma.tenant, d, outcome.session_id, false);
        if (sent.error) {
          await discardRunSession(cma.env, cma.exec, cma.internal, d, outcome.session_id).catch(() => {});
          outcome = { session_id: null, error: sent.error, pause: false };
        }
      }
    }
    const run = await recordRun(cma.env, cma.auth.tenantId, {
      runId, deploymentId: String(d.deployment.id), agent: d.deployment.agent as Json, trigger: { type: "manual" }, startedAt, outcome,
    });
    return c.json(run);
  }));

  app.get("/v1/deployment_runs", route(READ, async (c, cma) => {
    const limit = h.limitParam(c, 20, 1000);
    const created = h.createdAtParam(c, ["gt", "gte", "lt", "lte"]);
    const deploymentId = c.req.query("deployment_id");
    const hasErrorRaw = c.req.query("has_error");
    if (hasErrorRaw !== undefined && !["true", "false", "1", "0"].includes(hasErrorRaw)) throw invalid("has_error must be true or false");
    const hasError = hasErrorRaw === undefined ? undefined : hasErrorRaw === "true" || hasErrorRaw === "1";
    const trigger = c.req.query("trigger_type");
    if (trigger !== undefined && trigger !== "schedule" && trigger !== "manual") throw invalid("trigger_type must be 'schedule' or 'manual'");
    const page0 = h.pageParam(c);
    if (page0 !== undefined && !/^\d+:[A-Za-z0-9_]+$/.test(page0)) throw invalid("Invalid page cursor");
    const data: Json[] = [];
    let after = page0;
    let more = false;
    for (let i = 0; i < 20 && data.length < limit; i++) {
      const page = await cma.tenant.compatList(NS_DEPLOYMENT_RUN, { limit: limit - data.length, after, order: "desc", ...(deploymentId ? { parent: deploymentId } : {}) });
      for (const r of page.docs) {
        if (!created(r.created_at)) continue;
        if (hasError !== undefined && hasError !== Boolean(r.error)) continue;
        if (trigger && (r.trigger_context as Json | undefined)?.type !== trigger) continue;
        data.push(r);
      }
      after = page.next ?? undefined;
      more = Boolean(page.next);
      if (!page.next) break;
    }
    return c.json({ data, next_page: more ? (after ?? null) : null });
  }));

  app.get("/v1/deployment_runs/:id", route(READ, async (c, cma) => {
    const id = c.req.param("id") ?? "";
    const run = RUN_ID_RE.test(id) ? await cma.tenant.compatGet(NS_DEPLOYMENT_RUN, id) : null;
    if (!run) throw notFound("Deployment run", id);
    return c.json(run);
  }));
}
