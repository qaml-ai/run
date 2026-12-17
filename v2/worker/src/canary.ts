/**
 * The production Worker's scheduled monitoring (cron every 15 minutes, `wrangler.production.jsonc`):
 *
 * - The synthetic canary. As the canary tenant (`CANARY_TENANT_KEY`), through the same routes a customer calls:
 *   one tiny `/v2/runs` call per model in `CANARY_MODELS` and one `/v2/decisions` call every tick; once an hour
 *   (the tick in the first quarter of the hour) a `web_search` that must return a result, a `bash` tool call, and a
 *   Managed Agents session turn through `/anthropic/v1`. Every `CANARY_FIRST_COMMAND_MINUTES` (15 by default) a
 *   fresh agent's create to first command (`first_command`, read by `speed.ts`). Each check is recorded to Analytics Engine
 *   (`canary_check`); a failing tick sends one `ops.canary_failed` alert.
 * - Analytics alerts. With `CF_ANALYTICS_API_TOKEN`, a query of the last 15 minutes of `camelrun_runs_prod` for
 *   platform-key failures: missing_provider_key, model_price_unknown, provider 401 and 402, Azure DeploymentNotFound.
 *   A class at or over its threshold sends one `ops.analytics_alert`.
 * - The funding monitor (`funding-guard.ts`): each operator tenant's cap and spend, `ops.funding_warning`.
 *
 * Alerts go where abuse alerts go: the email and webhooks of the `OPS_ABUSE_ALERT_TENANT_ID` tenant, through the events queue.
 * Every alert is also a structured `console.error` line (`event: "ops_alert"`), so a Workers Logs alert or a
 * Logpush filter can page without that tenant. Setup and cost: `v2/docs/MONITORING.md`.
 */
import { recordCamelRunAnalytics } from "./analytics.ts";
import { redactTranscriptText } from "./ops-transcripts.ts";
import { randomId } from "./crypto.ts";
import { isCriticalSignal, recordCriticalSignal, type CriticalSignal } from "./critical-signal.ts";
import { deliverWebhookMessage, dispatchOpsAlert } from "./webhooks.ts";
import { runFundingMonitor } from "./funding-guard.ts";
import { VM_BOOT_SOURCES, type Env, type QueueMessagePayload, type StoredMessage, type ToolCallSummary, type VmBootSource } from "./types.ts";

/** One per alias and provider family: the default (Azure Sol), the OpenRouter aliases, Claude direct and via OpenRouter, Azure Luna. */
export const CANARY_MODELS = [
  "camelrun/default",
  "camelrun/fast",
  "camelrun/strong",
  "anthropic/claude-haiku-5-5",
  "openrouter/anthropic/claude-haiku-5.5",
  "azure/gpt-6-luna",
] as const;

/** The agent checks' model: the cheapest platform model with tool use. */
export const CANARY_AGENT_MODEL = "azure/gpt-6-luna";
export const CANARY_CLAUDE_MODEL = "claude-haiku-5-5";
const CHECK_TIMEOUT_MS = 120_000;
const ORIGIN = "https://run.camelai.com";

export interface CanaryResult {
  check: string;
  ok: boolean;
  durationMs: number;
  model?: string;
  httpStatus?: number;
  code?: string;
  detail?: string;
  diagnostics?: {
    finalText: string;
    toolCalls: Array<{
      name: string; ok: boolean; output?: string;
      nestedCalls?: Array<{ name: string; status: string; isError: boolean; output?: string }>;
    }>;
  };
  costUsd?: number;
  /** first_command only: the speed columns of its canary_check point (analytics.ts). */
  speed?: FirstCommandSpeed;
}

export interface FirstCommandSpeed {
  /** Creating the agent (its PUT) to the start of its first tool call. */
  createToFirstCommandMs: number;
  firstToolMs: number;
  vmBootMs: number;
  /** -1: the run's usage had none. */
  firstTokenMs: number;
  vmBootSource: VmBootSource;
  vmMsByInstanceType: Partial<Record<string, number>>;
}

export type Call = (request: Request) => Promise<Response>;

interface Json {
  [key: string]: unknown;
}

class CheckFailure extends Error {
  diagnostics?: CanaryResult["diagnostics"];
  readonly httpStatus?: number;
  readonly code?: string;
  constructor(message: string, httpStatus?: number, code?: string) {
    super(message);
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

/** `cr_live_<tenantId>.<…>` → tenantId. */
export function canaryTenantId(key: string | undefined): string | null {
  const match = /^cr_live_([A-Za-z0-9_-]+)\./.exec(key?.trim() ?? "");
  return match ? match[1]! : null;
}

function client(call: Call, key: string) {
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Json> => {
    const res = await call(new Request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const json = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok) {
      const error = (json.error ?? {}) as { code?: string; type?: string; message?: string };
      const code = error.code ?? error.type;
      throw new CheckFailure(error.message ?? `HTTP ${res.status}`, res.status, code);
    }
    return json;
  };
}

type Api = ReturnType<typeof client>;

/** A run record's failure, or null when it completed. */
function runFailure(run: Json): CheckFailure | null {
  if (run.status === "completed") return null;
  const error = (run.error ?? {}) as { code?: string; message?: string };
  return new CheckFailure(error.message ?? `run ${String(run.status)}`, undefined, error.code ?? String(run.status));
}

function costOf(run: Json): number | undefined {
  const cost = (run.usage as { costUsd?: unknown } | undefined)?.costUsd;
  return typeof cost === "number" ? cost : undefined;
}

async function timed(check: string, model: string | undefined, fn: () => Promise<{ costUsd?: number; speed?: FirstCommandSpeed } | void>): Promise<CanaryResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CheckFailure(`timed out after ${CHECK_TIMEOUT_MS / 1000} s`, undefined, "timeout")), CHECK_TIMEOUT_MS);
      }),
    ]);
    return { check, ok: true, durationMs: Date.now() - started, ...(model ? { model } : {}), ...(out?.costUsd !== undefined ? { costUsd: out.costUsd } : {}), ...(out?.speed ? { speed: out.speed } : {}) };
  } catch (error) {
    const failure = error instanceof CheckFailure ? error : null;
    return {
      check,
      ok: false,
      durationMs: Date.now() - started,
      ...(model ? { model } : {}),
      ...(failure?.httpStatus ? { httpStatus: failure.httpStatus } : {}),
      ...(failure?.code ? { code: failure.code } : {}),
      ...(failure?.diagnostics ? { diagnostics: failure.diagnostics } : {}),
      detail: (error instanceof Error ? error.message : String(error)).slice(0, 240),
    };
  } finally {
    clearTimeout(timer);
  }
}

function modelCheck(api: Api, model: string): Promise<CanaryResult> {
  return timed(`model:${model}`, model, async () => {
    const run = await api("POST", "/v2/runs", { model, input: "Reply with the single word OK.", maxSteps: 1, spendLimitUsd: 0.02 });
    const failure = runFailure(run);
    if (failure) throw failure;
    if (typeof run.text !== "string" || !run.text.trim()) throw new CheckFailure("empty reply", undefined, "empty_reply");
    return { costUsd: costOf(run) };
  });
}

function decisionsCheck(api: Api): Promise<CanaryResult> {
  return timed("decisions", undefined, async () => {
    const out = await api("POST", "/v2/decisions", { input: "I was charged twice for my subscription.", choices: ["billing", "technical"] });
    if (out.choice !== "billing" && out.choice !== "technical") throw new CheckFailure("no choice in the answer", undefined, "bad_answer");
    return { costUsd: typeof out.costUsd === "number" ? out.costUsd : undefined };
  });
}

async function agentRun(api: Api, key: string, builtins: string[], prompt: string): Promise<Json> {
  await api("PUT", `/v2/agents/${key}`, {
    model: CANARY_AGENT_MODEL,
    instructions: "You are camelRun's production canary. Do exactly what is asked, then answer in one line.",
    builtins,
  });
  const run = await api("POST", `/v2/agents/${key}/runs`, { prompt, wait: true, maxSteps: 4, spendLimitUsd: 0.05, whileRunning: "queue" });
  const failure = runFailure(run);
  if (failure) throw failure;
  return run;
}

function toolCalled(run: Json, pattern: RegExp): boolean {
  const calls = Array.isArray(run.toolCalls) ? (run.toolCalls as Array<{ name?: string; ok?: boolean }>) : [];
  return calls.some((c) => pattern.test(c.name ?? "") && c.ok !== false);
}

function webSearchCheck(api: Api): Promise<CanaryResult> {
  return timed("web_search", CANARY_AGENT_MODEL, async () => {
    const run = await agentRun(api, "canary-web-search", ["web_search"],
      "Call web_search once with the query \"Cloudflare Workers documentation\". Reply with only the URL of the first result.");
    if (!toolCalled(run, /^web_search$/)) throw new CheckFailure("web_search was not called or failed", undefined, "tool_failed");
    if (!/https?:\/\/\S+/.test(String(run.text ?? ""))) throw new CheckFailure("no result URL in the answer", undefined, "no_results");
    return { costUsd: costOf(run) };
  });
}

function bashCheck(api: Api): Promise<CanaryResult> {
  return timed("bash", CANARY_AGENT_MODEL, async () => {
    const nonce = randomId("ok", 6);
    const run = await agentRun(api, "canary-bash", ["bash"], `Run \`echo ${nonce}\` with the bash tool. Reply with only its output.`);
    return verifyCommand(api, "canary-bash", run, nonce);
  });
}

/** How often the fresh-agent check runs (`CANARY_FIRST_COMMAND_MINUTES`): 15 (every tick, the default), 30, 60 or off. */
export function firstCommandDue(raw: string | undefined, scheduledTime: number): boolean {
  const value = raw?.trim().toLowerCase() || "15";
  if (value === "off") return false;
  const minute = new Date(scheduledTime).getUTCMinutes();
  if (value === "15") return true;
  if (value === "30") return minute < 15 || (minute >= 30 && minute < 45);
  if (value === "60") return minute < 15;
  throw new CheckFailure(`CANARY_FIRST_COMMAND_MINUTES must be 15, 30, 60 or off, got "${raw}"`, undefined, "config_invalid");
}

/** A number the run's usage must carry; its absence fails the check rather than reading as 0. */
function usageMs(usage: Json, key: string): number {
  const v = usage[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new CheckFailure(`the run's usage has no ${key}`, undefined, "speed_missing");
  return v;
}

async function commandHistory(api: Api, key: string, run: Json): Promise<StoredMessage[]> {
  try {
    const page = await api("GET", `/v2/agents/${key}/history${key === "canary-bash" ? "?before=latest" : ""}`);
    if (!Array.isArray(page.messages) || !run.id) throw new Error("missing history messages or run ID");
    return page.messages.filter(m => m.runId === run.id);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CheckFailure(`command history read failed: ${detail}`, error instanceof CheckFailure ? error.httpStatus : undefined, "history_failed");
  }
}

// Watch summaries include nested completions and lose parentage. Assistant history preserves model order.
function commandCalls(run: Json, history: StoredMessage[]) {
  const summaries: ToolCallSummary[] = Array.isArray(run.toolCalls) ? run.toolCalls : [];
  const calls = history.flatMap(({ role, content }) => {
    if (role !== "assistant") return [];
    const interrupted = content.stopReason === "aborted" || content.stopReason === "error";
    return (content.toolCalls ?? []).map(({ id, name }) => ({ id, name, interrupted }));
  });
  return calls.map(({ id, name, interrupted }) => {
    const result = history.find(m => m.role === "tool" && m.content.toolCallId === id && m.content.toolName === name)?.content;
    const ok = !!result && !result.isError && summaries.some(c => c.id === id && c.name === name && c.ok === true);
    return { name, ok, result, interrupted };
  });
}

function commandDiagnostics(run: Json, history: StoredMessage[]) {
  const calls = commandCalls(run, history);
  const summaries: ToolCallSummary[] = Array.isArray(run.toolCalls) ? run.toolCalls : [];
  const clip = (text: string) => redactTranscriptText(text).slice(0, 300);
  return {
    finalText: clip(String(run.text ?? "")),
    toolCalls: calls.length ? calls.slice(0, 4).map(({ name, ok, result }) => ({
      name: redactTranscriptText(name).slice(0, 80), ok,
      ...(typeof result?.text === "string" ? { output: clip(result.text) } : {}),
      ...(name === "codemode" ? { nestedCalls: (result?.nestedCalls ?? []).slice(0, 4).map(c => ({
        name: redactTranscriptText(c.name).slice(0, 80), status: c.status, isError: !!c.isError,
        ...(typeof c.text === "string" ? { output: clip(c.text) } : {}),
      })) } : {}),
    })) : summaries.slice(0, 4).map(({ name, ok }) => ({ name: redactTranscriptText(name).slice(0, 80), ok })),
  };
}

async function verifyCommand(api: Api, key: string, run: Json, nonce: string, createdAt?: number) {
  let history: StoredMessage[] | undefined;
  try {
    const failure = runFailure(run);
    if (failure) throw failure;
    history = await commandHistory(api, key, run);
    const calls = commandCalls(run, history);
    // Only first_command measures the first model tool. The hourly probe can recover on a later attempt.
    // Pi can persist partial tool blocks before retrying an interrupted generation. A result,
    // even a failed one, means the tool actually ran and counts toward firstToolMs.
    const candidates = createdAt === undefined ? calls : calls.filter(c => !c.interrupted || c.result).slice(0, 1);
    const executed = candidates.some(({ name, ok, result }) => ok && (
      (name === "bash" && result?.text?.trim() === nonce) ||
      (name === "codemode" && result?.nestedCalls?.some(c =>
        c.name === "bash" && c.status === "done" && !c.isError && c.text?.trim() === nonce))
    ));
    if (!executed) throw new CheckFailure("no successful bash result with the nonce", undefined, "tool_failed");
    if (!String(run.text ?? "").includes(nonce)) throw new CheckFailure("the answer lacks the command output", undefined, "bad_answer");
    if (createdAt === undefined) return { costUsd: costOf(run) };
    const usage = (run.usage ?? {}) as Json;
    const startedAt = run.startedAt;
    if (typeof startedAt !== "number") throw new CheckFailure("the run has no startedAt", undefined, "speed_missing");
    const firstToolMs = usageMs(usage, "firstToolMs");
    const source = usage.vmBootSource;
    if (typeof source !== "string" || !(VM_BOOT_SOURCES as readonly string[]).includes(source)) {
      throw new CheckFailure("the run's usage has no vmBootSource", undefined, "speed_missing");
    }
    return {
      costUsd: costOf(run),
      speed: {
        createToFirstCommandMs: Math.max(0, startedAt - createdAt) + firstToolMs,
        firstToolMs,
        vmBootMs: typeof usage.vmBootMs === "number" ? usage.vmBootMs : 0,
        firstTokenMs: typeof usage.firstTokenMs === "number" ? usage.firstTokenMs : -1,
        vmBootSource: source as VmBootSource,
        vmMsByInstanceType: (usage.vmMsByInstanceType ?? {}) as Partial<Record<string, number>>,
      },
    };
  } catch (error) {
    if (error instanceof CheckFailure) {
      error.message = redactTranscriptText(error.message);
      if (Array.isArray(run.toolCalls) && run.toolCalls.length) history ??= await commandHistory(api, key, run).catch(() => []);
      error.diagnostics = commandDiagnostics(run, history ?? []);
    }
    throw error;
  }
}

/**
 * Speed from a customer's first minute: create a fresh agent (its own repository, no VM yet), run one bash command
 * and measure from the create call to the start of that first tool call (the run's `startedAt` and
 * `usage.firstToolMs`; the Worker and the AgentDO share Cloudflare's clock). The agent is deleted afterwards.
 */
function firstCommandCheck(api: Api): Promise<CanaryResult> {
  return timed("first_command", CANARY_AGENT_MODEL, async () => {
    const key = `canary-first-command-${randomId("a", 6).replace("_", "")}`;
    const createdAt = Date.now();
    try {
      await api("PUT", `/v2/agents/${key}`, {
        model: CANARY_AGENT_MODEL,
        instructions: "You are camelRun's production canary. Do exactly what is asked, then answer in one line.",
        builtins: ["bash"],
      });
      const nonce = randomId("ok", 6);
      const run = await api("POST", `/v2/agents/${key}/runs`, { prompt: `Run \`echo ${nonce}\` with the bash tool. Reply with only its output.`, wait: true, maxSteps: 4, spendLimitUsd: 0.05 });
      return await verifyCommand(api, key, run, nonce, createdAt);
    } finally {
      await api("DELETE", `/v2/agents/${key}`).catch((error: unknown) => {
        console.error(JSON.stringify({ event: "canary_agent_delete_failed", agent: key, error: error instanceof Error ? error.message : String(error) }));
      });
    }
  });
}

/** A Managed Agents turn: find or create the canary agent and environment, open a session, send one message. */
function managedAgentsCheck(api: Api): Promise<CanaryResult> {
  return timed("managed_agents", CANARY_CLAUDE_MODEL, async () => {
    const h = { "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" };
    const cma = (method: string, path: string, body?: unknown) => api(method, `/anthropic/v1${path}`, body, h);
    const named = async (path: string, create: Json) => {
      const list = await cma("GET", `${path}?limit=100`);
      const found = (list.data as Json[] | undefined)?.find((d) => d.name === create.name);
      return String((found ?? await cma("POST", path, create)).id);
    };
    const environment = await named("/environments", { name: "camelrun-canary", config: { type: "cloud" } });
    const agent = await named("/agents", { name: "camelrun-canary", model: CANARY_CLAUDE_MODEL, system: "Answer in one word." });
    const session = String((await cma("POST", "/sessions", { agent, environment_id: environment })).id);
    try {
      await cma("POST", `/sessions/${session}/events`, { events: [{ type: "user.message", content: [{ type: "text", text: "Reply with OK." }] }] });
      for (let attempt = 0; attempt < 45; attempt++) {
        const events = ((await cma("GET", `/sessions/${session}/events?limit=1000`)).data as Json[] | undefined) ?? [];
        const error = events.find((e) => e.type === "session.error");
        if (error) {
          const detail = (error.error ?? {}) as { type?: string; message?: string };
          throw new CheckFailure(detail.message ?? "session.error", undefined, detail.type ?? "session_error");
        }
        const replied = events.some((e) => e.type === "agent.message");
        if (replied && events.at(-1)?.type === "session.status_idle") return;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      throw new CheckFailure("no agent.message before the session went idle", undefined, "no_reply");
    } finally {
      await cma("DELETE", `/sessions/${session}`).catch(() => {});
    }
  });
}

export const OPS_ALERT_NOT_CONFIGURED = "OPS_ABUSE_ALERT_TENANT_ID is not set: ops alerts reach no receiver, only Workers Logs";

/** The tenant that receives ops alerts, or null when none is configured. */
export function opsAlertDestination(env: Pick<Env, "OPS_ABUSE_ALERT_TENANT_ID">): string | null {
  return env.OPS_ABUSE_ALERT_TENANT_ID?.trim() || null;
}

/**
 * Sends one ops alert: a structured error line always, and delivery to the configured ops receivers.
 * `inline` delivers now instead of through the events queue, and throws when that fails: the
 * dead-letter consumer uses it so an alert about a lost message can never be lost into the same queue.
 */
export async function sendOpsAlert(
  env: Env,
  eventType: string,
  eventId: string,
  payload: Record<string, unknown>,
  options: { inline?: boolean } = {},
): Promise<void> {
  console.error(JSON.stringify({ event: "ops_alert", eventType, eventId, ...payload }));
  const tenantId = opsAlertDestination(env);
  if (!tenantId) {
    // Not a silent drop: the line above is all there is, so say so at error level. The ops `health` report flags it too.
    console.error(JSON.stringify({ event: "ops_alert_undelivered", eventType, eventId, reason: OPS_ALERT_NOT_CONFIGURED }));
    return;
  }
  const message: Extract<QueueMessagePayload, { kind: "webhook" }> = { kind: "webhook", tenantId, eventType, eventId, createdAt: Date.now(), payload };
  if (options.inline) {
    await deliverWebhookMessage(env, message, true);
    return;
  }
  try {
    await dispatchOpsAlert(env, message);
  } catch {
    console.error(JSON.stringify({ event: "ops_alert_delivery_failed", eventType, eventId }));
    recordCriticalSignal(env.ANALYTICS, "ops_alert_delivery_failed", { detail: `${eventType} ${eventId}` });
  }
}

/** The fresh-agent check when it is due; a bad CANARY_FIRST_COMMAND_MINUTES is a failed check (and an alert), not a skip. */
function firstCommandChecks(env: Env, api: Api, scheduledTime: number): Array<Promise<CanaryResult>> {
  try {
    return firstCommandDue(env.CANARY_FIRST_COMMAND_MINUTES, scheduledTime) ? [firstCommandCheck(api)] : [];
  } catch (error) {
    return [timed("first_command", undefined, () => Promise.reject(error))];
  }
}

export async function runCanary(env: Env, call: Call, scheduledTime: number): Promise<CanaryResult[]> {
  const key = env.CANARY_TENANT_KEY?.trim();
  const tenantId = canaryTenantId(key);
  if (!key || !tenantId) return [];
  const api = client(call, key);
  const hourly = new Date(scheduledTime).getUTCMinutes() < 15;
  const results = await Promise.all([
    ...CANARY_MODELS.map((model) => modelCheck(api, model)),
    decisionsCheck(api),
    ...(hourly ? [webSearchCheck(api), bashCheck(api), managedAgentsCheck(api)] : []),
    ...firstCommandChecks(env, api, scheduledTime),
  ]);
  for (const r of results) {
    recordCamelRunAnalytics(env, {
      event: "canary_check",
      tenantId,
      agentId: `canary:${r.check}`,
      status: r.ok ? "completed" : "failed",
      model: r.model,
      errorCode: r.code ?? (r.ok ? "" : r.httpStatus ? `http_${r.httpStatus}` : "failed"),
      errorSummary: r.detail,
      durationMs: r.durationMs,
      costUsd: r.costUsd,
      ...(r.speed ? {
        // double12..15 and blob15..16 (analytics.ts): read by speed.ts as create to first command.
        phaseMs: [r.speed.createToFirstCommandMs, r.speed.firstToolMs, r.speed.vmBootMs, r.speed.firstTokenMs],
        vmBootSource: r.speed.vmBootSource,
        vmMsByInstanceType: r.speed.vmMsByInstanceType,
      } : {}),
    });
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    const tick = new Date(scheduledTime).toISOString().slice(0, 16);
    await sendOpsAlert(env, "ops.canary_failed", `canary:${tick}`, {
      tick,
      failed: failed.map(({ check, model, httpStatus, code, detail, diagnostics }) => ({ check, model, httpStatus, code, detail, diagnostics })),
      passed: results.length - failed.length,
    });
  }
  return results;
}

// ---- Analytics alerts ----

export const ANALYTICS_DATASET = "camelrun_runs_prod";
export const DEFAULT_ACCOUNT_ID = "85bbd288051330fb51ee1c86031a299b";

/**
 * Failure classes and how many in 15 minutes page. One missing key or deployment is already a gap. The critical
 * signals (`critical-signal.ts`) and an unresolved model cost page on the first one: they are money, abuse or
 * delivery losses that Workers Logs, sampled in production, may not have kept.
 */
export const ANALYTICS_ALERT_THRESHOLDS = {
  missing_provider_key: 3,
  model_price_unknown: 5,
  provider_auth: 3,
  provider_credit: 1,
  deployment_not_found: 1,
  model_cost_unresolved: 1,
  settlement_stuck: 1,
  settlement_dropped: 1,
  auto_top_up_unconfirmed: 1,
  auto_top_up_disputed: 1,
  stripe_credit_conflict: 1,
  abuse_alert_delivery_failed: 1,
  outbound_delivery_dropped: 1,
  auth_limiter_fail_open: 1,
  ops_alert_delivery_failed: 1,
} as const satisfies Record<string, number> & Record<CriticalSignal, number>;
export type AlertClass = keyof typeof ANALYTICS_ALERT_THRESHOLDS;

/** `event` is the row's blob1: a critical signal or unresolved cost is classed by its event, a run failure by code and summary. */
export function classifyFailure(code: string, summary: string, event = "run_failed"): AlertClass | null {
  if (event === "critical_signal") return isCriticalSignal(code) ? code : null;
  if (event === "model_cost_unresolved") return "model_cost_unresolved";
  if (code === "missing_provider_key") return "missing_provider_key";
  if (code === "model_price_unknown") return "model_price_unknown";
  if (/DeploymentNotFound/i.test(summary)) return "deployment_not_found";
  // The tenant's own balance and spend limit are not provider problems.
  if (code === "insufficient_credits" || code === "spend_limit_exceeded") return null;
  if (/\b402\b|payment required|insufficient[_ ](credits|quota|balance)|credit balance is too low/i.test(summary)) return "provider_credit";
  if (/\b401\b|unauthori[sz]ed|invalid[_ ]?(x-)?api[_ ]?key|incorrect api key|authentication[_ ]error/i.test(summary)) return "provider_auth";
  return null;
}

/** The SQL the alert runs (also in MONITORING.md for by-hand use). Tenant ids are `[A-Za-z0-9_-]`. */
export function analyticsAlertSql(excludeTenantId: string | null): string {
  const exclude = excludeTenantId && /^[A-Za-z0-9_-]+$/.test(excludeTenantId) ? `\n  AND index1 != '${excludeTenantId}'` : "";
  return `SELECT blob1 AS event, blob7 AS code, blob8 AS summary, blob6 AS model, SUM(_sample_interval) AS n
FROM ${ANALYTICS_DATASET}
WHERE timestamp >= NOW() - INTERVAL '15' MINUTE
  AND ((blob1 IN ('run_failed', 'model_stream_error')
    AND blob10 != 'byok'${exclude.replace("\n  ", "\n    ")})
    OR blob1 IN ('critical_signal', 'model_cost_unresolved'))
GROUP BY event, code, summary, model
ORDER BY n DESC
LIMIT 500`;
}

export interface AlertSpike {
  class: AlertClass;
  count: number;
  threshold: number;
  models: string[];
  /** Critical signals and unresolved costs: up to 5 of their (sanitized) summaries, which name the refs. */
  examples?: string[];
}

export function analyticsSpikes(rows: Array<{ event?: unknown; code?: unknown; summary?: unknown; model?: unknown; n?: unknown }>): AlertSpike[] {
  const byClass = new Map<AlertClass, { count: number; models: Map<string, number>; examples: string[] }>();
  for (const row of rows) {
    const cls = classifyFailure(String(row.code ?? ""), String(row.summary ?? ""), row.event === undefined ? undefined : String(row.event));
    if (!cls) continue;
    const n = Number(row.n) || 0;
    const entry = byClass.get(cls) ?? { count: 0, models: new Map(), examples: [] as string[] };
    entry.count += n;
    const summary = String(row.summary ?? "");
    if ((row.event === "critical_signal" || row.event === "model_cost_unresolved") && summary && entry.examples.length < 5) entry.examples.push(summary);
    const model = String(row.model ?? "");
    if (model) entry.models.set(model, (entry.models.get(model) ?? 0) + n);
    byClass.set(cls, entry);
  }
  return [...byClass]
    .filter(([cls, e]) => e.count >= ANALYTICS_ALERT_THRESHOLDS[cls])
    .map(([cls, e]) => ({
      class: cls,
      count: e.count,
      threshold: ANALYTICS_ALERT_THRESHOLDS[cls],
      models: [...e.models].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m]) => m),
      ...(e.examples.length ? { examples: e.examples } : {}),
    }));
}

export type AnalyticsEngineQueryResult<T extends Record<string, unknown>> =
  | { ok: true; rows: T[] }
  | { ok: false; reason: "not_configured" | "http" | "failed"; status?: number; error?: unknown };

export async function queryAnalyticsEngineSql<T extends Record<string, unknown>>(
  env: Pick<Env, "CF_ANALYTICS_API_TOKEN" | "CF_ANALYTICS_ACCOUNT_ID">,
  sql: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AnalyticsEngineQueryResult<T>> {
  const token = env.CF_ANALYTICS_API_TOKEN?.trim();
  if (!token) return { ok: false, reason: "not_configured" };
  const account = env.CF_ANALYTICS_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
  try {
    const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: sql,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { ok: false, reason: "http", status: res.status };
    const rows = ((await res.json()) as { data?: T[] }).data ?? [];
    return { ok: true, rows };
  } catch (error) {
    return { ok: false, reason: "failed", error };
  }
}

export async function checkAnalyticsAlerts(env: Env, scheduledTime: number, fetchImpl: typeof fetch = fetch): Promise<AlertSpike[]> {
  const res = await queryAnalyticsEngineSql(env, analyticsAlertSql(canaryTenantId(env.CANARY_TENANT_KEY)), fetchImpl);
  if (!res.ok) {
    if (res.reason !== "not_configured") {
      const err = res.reason === "http" ? new Error(`HTTP ${res.status}`) : res.error;
      console.error(JSON.stringify({ event: "analytics_alert_query_failed", error: err instanceof Error ? err.message : String(err) }));
    }
    return [];
  }
  const spikes = analyticsSpikes(res.rows);
  if (spikes.length) {
    const tick = new Date(scheduledTime).toISOString().slice(0, 16);
    await sendOpsAlert(env, "ops.analytics_alert", `analytics:${tick}`, { tick, window: "15m", dataset: ANALYTICS_DATASET, spikes });
  }
  return spikes;
}

export async function runScheduledMonitoring(env: Env, call: Call, scheduledTime: number): Promise<void> {
  await Promise.all([
    runCanary(env, call, scheduledTime).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "canary_crashed", error: error instanceof Error ? error.message : String(error) }));
    }),
    checkAnalyticsAlerts(env, scheduledTime),
    runFundingMonitor(env, scheduledTime).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "funding_monitor_crashed", error: error instanceof Error ? error.message : String(error) }));
    }),
  ]);
}
