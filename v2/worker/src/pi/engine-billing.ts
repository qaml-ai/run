import { forwardAdmission } from "../admission-events.ts";
import { readAdmissionOrigin } from "../agent/shared.ts";
// PiAgentEngine usage and billing: slots, VM time, tool and browser usage, paid-tool admission, run admission, pending costs.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import { assertPlatformFunds, isInternalBilling, isStarterCreditModel, requestsDefaultModel, STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { reportFundingBlocked, starterCreditRefusal, withFundingReport } from "../funding-guard.ts";
import { isMockModel } from "../lib/runtime-env.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { BROWSER_PRICE_USD_PER_HOUR, browserCostUsd, cdpBrowserProvider, cdpEndpointFromRecord, cloudflareBrowserProvider, type BrowserProvider, type BrowserUsage } from "../browser.ts";
import { createBrowserSessionManager, type BrowserSessionManager } from "../browser-session/engine.ts";
import type { SessionBill } from "../browser-session/manager.ts";
import type { SessionUsageIdentity } from "../browser-session/store.ts";
import { recordRunResponses } from "../agent/run-responses.ts";
import { randomId } from "../crypto.ts";
import { logSettlementFailure } from "../settlement.ts";
import { assertByokInfraFunds, platformCreditReserve } from "../tenant/shared.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, type AgentConfig, type StartRunHints } from "../types.ts";
import { deliverDueSettlements, enqueueSettlement, readRunBilling, type OwedSettlement } from "./settlement-outbox.ts";
import { vmSizeKey, type VmSize } from "../lib/vm-size.ts";
import { platformSearchCredentials, WebSearchError, type SearchCredentialResolver, type SearchOutcome } from "./web/search.ts";
import type { BillingUsageEvent } from "./extensions.ts";
import { assertPlatformModelPriced, byokUsageCost, calculateVmCostUsd, assertModelCostResolved, mergeCostSource, resolveTenantByokProvider } from "./models.ts";
import { type ActiveRunTracker, SLOT_LEASE_TTL_MS } from "./engine-shared.ts";
import { SLOT_RENEW_INTERVAL_MS } from "../lib/limits.ts";
import { updateRepoCommit } from "./engine-extensions.ts";
import { pinLegacyModel } from "./engine-models.ts";
import { getOrRehydrateActiveTracker, persistTrackerProgress, trackBillingWork } from "./engine-run-tracker.ts";

// Mirrors camelfs/lineage-do.ts MAX_EXEC_TIMEOUT_S (PROXY_MAX 20 min - 30 s grace): a command can never run longer, so a lease never needs more.
export const MAX_COMMAND_LEASE_TIMEOUT_S = 1170;

export { SLOT_RENEW_INTERVAL_MS };

export function recordFilesChanged(t: Engine, files: string[]): void {
  const tracker = getOrRehydrateActiveTracker(t);
  if (!tracker) return;
  for (const f of files) tracker.filesChanged.add(f);
  persistTrackerProgress(t, tracker);
}

export function recordCommitState(
  t: Engine,
  state: { pending: boolean; skipped?: Array<{ path: string; size: number; limit?: number }> },
): void {
  const tracker = getOrRehydrateActiveTracker(t);
  if (!tracker) return;
  tracker.commitPending = state.pending;
  if (state.skipped?.length) {
    const merged = new Map((tracker.skippedFiles ?? []).map((f) => [f.path, f]));
    for (const f of state.skipped) merged.set(f.path, f);
    tracker.skippedFiles = [...merged.values()].slice(-100);
  }
  persistTrackerProgress(t, tracker);
}

/**
 * Keeps the run's TenantDO concurrency lease alive while it works. Called on every model
 * response and around every bash command. A renewal happens once SLOT_RENEW_INTERVAL_MS of the
 * lease is used up, or whenever the lease would lapse before `needUntil` (a long command's own
 * deadline), so at most one TenantDO call per interval and never on the critical path: a failure
 * is logged and the next opportunity retries.
 */
export function renewConcurrencySlotIfDue(t: Engine, tracker: ActiveRunTracker, needUntil = 0, now = Date.now()): void {
  if (!tracker.slotAcquired || tracker.settling || tracker.settled) return;
  const remaining = tracker.slotExpiresAt - now;
  const ttl = Math.max(SLOT_LEASE_TTL_MS, needUntil - now);
  if (remaining > SLOT_LEASE_TTL_MS - SLOT_RENEW_INTERVAL_MS && (needUntil === 0 || needUntil <= tracker.slotExpiresAt)) {
    return;
  }
  tracker.slotExpiresAt = now + ttl;
  const cfg = t.host.getConfig();
  t.host.ctx.waitUntil(
    getTenantStub(t.host.env, cfg.tenantId)
      .renewSlot(tracker.runId, cfg.id, ttl)
      .catch((err: unknown) => {
        tracker.slotExpiresAt = 0; // retry at the next opportunity
        console.warn("concurrency slot renew failed", tracker.runId, err instanceof Error ? err.message : String(err));
      }),
  );
}

/** A bash command is about to run for up to timeoutS: the lease must outlive it. */
export function renewConcurrencySlotForCommand(t: Engine, timeoutS: number): void {
  const tracker = getOrRehydrateActiveTracker(t);
  if (!tracker) return;
  const boundedS = Math.min(Math.max(Number.isFinite(timeoutS) ? timeoutS : 60, 1), MAX_COMMAND_LEASE_TIMEOUT_S);
  renewConcurrencySlotIfDue(t, tracker, Date.now() + boundedS * 1000 + SLOT_RENEW_INTERVAL_MS);
}

/** MONEY: a command's VM time, at the price of the instance type it ran at (lib/vm-size.ts, Cloudflare's cost). */
export async function recordVmBillableMs(t: Engine, billableMs: number, size: VmSize, standaloneByok?: boolean, standaloneModel?: string): Promise<void> {
  if (!Number.isFinite(billableMs) || billableMs <= 0) return;
  const tracker = getOrRehydrateActiveTracker(t);
  const cfg = t.host.readConfigOrNull();
  if (!cfg) return;
  if (tracker?.needsLegacyDefault) await pinLegacyModel(t, tracker, cfg);
  const model = tracker?.billingModel ?? standaloneModel ?? (await t.resolveDefaultConfig(cfg)).model;
  const addedCost = calculateVmCostUsd(billableMs, size);
  const key = vmSizeKey(size);
  if (!tracker) {
    // MONEY: standalone VM execution (e.g. workflow bash step outside an active run) must still
    // record a durable charge-owed row in SQLite and flush it to TenantDO.
    const owed: OwedSettlement = {
      refId: `vm:${cfg.id}:${randomId("vm", 8)}`,
      tenantId: cfg.tenantId,
      kind: "vm",
      input: {
        responseCount: 0,
        model,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: billableMs,
        vmUsd: addedCost,
        costUsd: addedCost,
        note: `Workflow VM ${cfg.key} (${cfg.id}) at ${key}`,
        agentId: cfg.id,
        ...(standaloneByok ? { byok: true } : {}),
      },
    };
    return owe(t, owed);
  }
  renewConcurrencySlotIfDue(t, tracker);
  tracker.usage.vmMs += billableMs;
  tracker.usage.vmUsd = Number(((tracker.usage.vmUsd ?? 0) + addedCost).toFixed(8));
  tracker.usage.vmMsByInstanceType = { ...tracker.usage.vmMsByInstanceType, [key]: (tracker.usage.vmMsByInstanceType?.[key] ?? 0) + billableMs };
  tracker.usage.costUsd = Number((tracker.usage.costUsd + addedCost).toFixed(8));
  persistTrackerProgress(t, tracker);
}

/**
 * One `usage.tool_recorded` event for a tool's own usage (a web search, a browser call): an opt-in type (only
 * endpoints that name it get it, never `*`), on the outbox and signing model responses' `usage.recorded` use, with
 * their run identity (gated on the run's actor, as those are). Retried on 5xx/429/transport failures; a 4xx is the
 * receiver's final answer. Its id is stable (`evt_usage_<key>_<runId>`, the key naming the tool call), so a
 * re-executed call or a retried delivery is one event a receiver counts once. `cost.usd` repeats `costUsd`.
 */
export function enqueueToolUsageEvent(t: Engine, cfg: AgentConfig, tracker: ActiveRunTracker, key: string, fields: Record<string, unknown> & { costUsd: number }): void {
  if (!tracker.actor) return;
  const keyScope = tracker.billingKeyScope;
  t.host.enqueueAppWebhook(
    cfg.tenantId,
    "usage.tool_recorded",
    {
      agentId: cfg.id,
      runId: tracker.runId,
      actor: tracker.actor,
      context: cfg.toolIdentity?.context,
      ...(keyScope ? { keyScope } : {}),
      ...fields,
      cost: { usd: fields.costUsd, source: "catalog" },
    },
    { eventId: `evt_usage_${key}_${tracker.runId}`, retry: "server_errors" },
  );
}

// MONEY: provider credits are informational. Direct reads are free.
export function recordFreeWebTool(t: Engine, tool: "web_fetch" | "web_extract" | "web_screenshot",
  provider: string, callId: string, tracker: ActiveRunTracker | null, credits?: number) {
  if (!tracker) return;
  const counter = { web_fetch: "webFetches", web_extract: "webExtracts", web_screenshot: "webScreenshots" } as const;
  const field = counter[tool];
  tracker.usage[field] = (tracker.usage[field] ?? 0) + 1;
  enqueueToolUsageEvent(t, t.host.getConfig(), tracker, tool + "_" + encodeURIComponent(callId), {
    kind: tool, model: tool + ":" + provider, provider, callId, costUsd: 0,
    billingMode: provider === "context" || provider === "firecrawl" ? "byok" : "platform",
    ...(credits !== undefined ? { credits } : {}),
  });
  persistTrackerProgress(t, tracker);
}

/**
 * MONEY: one answered web search on the platform's key, at its provider's price. It is a platform cost whatever the
 * run's model billing is: in a platform-billed run it joins the run's `costUsd` (settled with the run, counted by its
 * spend limit); a BYOK run's settlement bills only VM and agent time, so there it is owed as its own settlement (and
 * still shown in the run's usage). Outside a run it is owed on its own.
 */
export function recordWebSearch(t: Engine, outcome: Pick<SearchOutcome, "provider" | "billing" | "priceUsd" | "fallbackFrom" | "usage">, callId: string, tracker: ActiveRunTracker | null): void {
  const { provider, priceUsd } = outcome;
  const cfg = t.host.readConfigOrNull();
  // $0 is a search on the tenant's own key (counted below, never billed); anything else not billable is logged.
  if (!Number.isFinite(priceUsd) || priceUsd < 0 || !cfg) {
    // Never silent: an answered search that is not billed is logged with why.
    console.error(JSON.stringify({
      event: "web_search_unbilled",
      tenantId: cfg?.tenantId ?? "",
      agentId: cfg?.id ?? "",
      provider,
      callId,
      reason: !cfg ? "agent config missing" : `invalid price (${String(priceUsd)})`,
    }));
    return;
  }
  if (tracker) {
    enqueueToolUsageEvent(t, cfg, tracker, `search_${callId ? encodeURIComponent(callId) : randomId("call", 8)}`, {
      kind: "search",
      model: `web_search:${provider}`,
      provider,
      ...(outcome.fallbackFrom?.length
        ? { fallbackFrom: outcome.fallbackFrom.map((failure) => ({ provider: failure.provider, code: failure.code })) }
        : {}),
      searches: 1,
      ...outcome.usage,
      billingMode: outcome.billing === "tenant" ? "byok" : "platform",
      costUsd: priceUsd,
      callId,
    });
  }
  if (priceUsd === 0) {
    // On the tenant's own key: counted, never billed.
    if (!tracker) return;
    tracker.usage.webSearches = (tracker.usage.webSearches ?? 0) + 1;
    persistTrackerProgress(t, tracker);
    return;
  }
  const owedSeparately = !tracker || tracker.usage.byok === true;
  if (owedSeparately) {
    const owed: OwedSettlement = {
      refId: `search:${cfg.id}:${tracker?.runId ?? "none"}:${callId || randomId("call", 8)}`,
      tenantId: cfg.tenantId,
      kind: "search",
      input: {
        responseCount: 0,
        model: `web_search:${provider}`,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: 0,
        costUsd: priceUsd,
        note: `Web search (${provider}) ${cfg.key} (${cfg.id})`,
        agentId: cfg.id,
        ...(tracker?.actor ? { actor: tracker.actor } : {}),
      },
    };
    t.host.ctx.waitUntil(owe(t, owed));
  }
  if (!tracker) return;
  tracker.usage.webSearches = (tracker.usage.webSearches ?? 0) + 1;
  tracker.usage.webSearchUsd = Number(((tracker.usage.webSearchUsd ?? 0) + priceUsd).toFixed(8));
  tracker.usage.costUsd = Number((tracker.usage.costUsd + priceUsd).toFixed(8));
  t.obsCapture?.onToolCost(callId, priceUsd);
  renewConcurrencySlotIfDue(t, tracker);
  persistTrackerProgress(t, tracker);
}

/**
 * MONEY: one Browser Run response of a browser tool call, billed by its engine's per-hour price on the browser time
 * Cloudflare reported (`X-Browser-Ms-Used`). It is a platform cost whatever the run's model billing is, settled the way
 * a web search is: in a platform-billed run it joins `costUsd`; a BYOK run (or no run) owes it as its own settlement.
 * A response without the header is billed nothing and reported as `browser_ms_unreported`: browser time is never
 * guessed. An interactive session's time (`session` given, `callId` is `session:<id>`) is billed once, at its close; it
 * joins only the run that opened it, when closed there.
 * Each one with a run is also a `usage.tool_recorded` browser event (`response` numbers a call's responses); a session's
 * is sent wherever it closes, on the identity stored when it opened (`enqueueSessionUsageEvent`).
 */
export function recordBrowserUsage(t: Engine, usage: BrowserUsage, callId: string, response = 0, session?: SessionBill): void {
  const cfg = t.host.readConfigOrNull();
  if (!cfg) return;
  const active = toolTracker(t);
  // Fold session time into its owning run when it closes there. A later close settles separately
  // using the opening run's durable funding identity.
  const tracker = session
    ? (session.runId !== null && session.ownerRunId === session.runId && active?.runId === session.runId ? active : null)
    : active;
  const ms = usage.browserMsUsed;
  if (ms === undefined && usage.billing === "platform") {
    console.warn(JSON.stringify({ event: "browser_ms_unreported", engine: usage.engine, agentId: cfg.id, runId: tracker?.runId ?? null, callId }));
    recordCamelRunAnalytics(t.host.env, {
      event: "browser_ms_unreported",
      tenantId: cfg.tenantId,
      agentId: cfg.id,
      model: `browser:${usage.engine}`,
    });
  }
  // A tenant's own (cdp) browser is the tenant's cost: recorded, never billed. A session is billed at the rate it
  // opened at (captured on its row), never at a price set while it was open.
  const priceUsd = ms === undefined || usage.billing !== "platform" ? 0 : browserCostUsd(usage.engine, ms, session?.usdPerHour);
  const fields = {
    kind: "browser",
    model: `browser:${usage.engine}`,
    provider: usage.provider,
    engine: usage.engine,
    // null: Browser Run did not report this call's browser time (billed nothing, never guessed).
    browserMs: ms ?? null,
    billingMode: usage.billing === "tenant" ? "byok" : "platform",
    costUsd: priceUsd,
    callId,
  };
  if (session) {
    enqueueSessionUsageEvent(t, cfg, session, fields);
  } else if (tracker) {
    enqueueToolUsageEvent(t, cfg, tracker, `browser_${callId ? encodeURIComponent(callId) : randomId("call", 8)}_${response}`, fields);
  }
  if (priceUsd > 0 && (!tracker || tracker.usage.byok === true)) {
    const owner = session?.ownerRunId ? readRunBilling(t.host.ctx.storage.sql, session.ownerRunId) : null;
    const owed: OwedSettlement = {
      refId: `browser:${cfg.id}:${tracker?.runId ?? "none"}:${callId || "call"}:${randomId("brw", 8)}`,
      tenantId: cfg.tenantId,
      kind: "browser",
      input: {
        responseCount: 0,
        model: owner?.model && !owner.byok && isStarterCreditModel(owner.model) ? owner.model : `browser:${usage.engine}`,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: 0,
        costUsd: priceUsd,
        note: `Browser (${usage.engine}, ${ms} ms${session ? `, session closed by ${session.closedBy}, ${session.idleMs} ms idle` : ""}) ${cfg.key} (${cfg.id})`,
        agentId: cfg.id,
        ...(tracker?.actor ? { actor: tracker.actor } : {}),
      },
    };
    t.host.ctx.waitUntil(owe(t, owed));
  }
  if (!tracker) return;
  tracker.usage.browserCalls = (tracker.usage.browserCalls ?? 0) + 1;
  if (ms !== undefined) tracker.usage.browserMs = (tracker.usage.browserMs ?? 0) + ms;
  if (priceUsd > 0) {
    tracker.usage.browserUsd = Number(((tracker.usage.browserUsd ?? 0) + priceUsd).toFixed(8));
    tracker.usage.costUsd = Number((tracker.usage.costUsd + priceUsd).toFixed(8));
    t.obsCapture?.onToolCost(callId, priceUsd);
  }
  renewConcurrencySlotIfDue(t, tracker);
  persistTrackerProgress(t, tracker);
}

/**
 * An interactive session's one `usage.tool_recorded` browser event, sent when its time is billed at close wherever that
 * is (the opening run, a later run, the idle reaper, the opening run's end, agent delete), on the identity stored when
 * it opened: `runId` is the opening run, `closedInRunId` a later run it closed in, `closedBy` how it closed, `idleMs`
 * its open time with no action in flight.
 * The instance id survives retries and distinguishes reopens. Older bills keep their original 0.
 * Sessions opened without an actor send no event.
 */
export function enqueueSessionUsageEvent(t: Engine, cfg: AgentConfig, session: SessionBill, fields: { callId: string; costUsd: number } & Record<string, unknown>): void {
  const { identity, ownerRunId, runId } = session;
  if (!identity?.actor || !ownerRunId) return;
  t.host.enqueueAppWebhook(
    cfg.tenantId,
    "usage.tool_recorded",
    {
      agentId: cfg.id,
      runId: ownerRunId,
      ...(runId && runId !== ownerRunId ? { closedInRunId: runId } : {}),
      actor: identity.actor,
      context: identity.context,
      ...(identity.keyScope ? { keyScope: identity.keyScope } : {}),
      ...fields,
      ...session.providerUsage,
      closedBy: session.closedBy,
      idleMs: session.idleMs,
      cost: { usd: fields.costUsd, source: "catalog" },
    },
    {
      eventId: `evt_usage_browser_${encodeURIComponent(fields.callId)}_${session.instanceId ?? 0}_${ownerRunId}`,
      retry: "server_errors",
      outlivesAgent: session.closedBy === "agent_delete",
    },
  );
}

/** The event identity a session opened in `runId` keeps (see `SessionUsageIdentity`): null without the run's actor. */
export function sessionUsageIdentity(t: Engine, runId: string | null): SessionUsageIdentity | null {
  const tracker = toolTracker(t);
  if (!runId || !tracker || tracker.runId !== runId || !tracker.actor) return null;
  const context = t.host.readConfigOrNull()?.toolIdentity?.context;
  return {
    actor: tracker.actor,
    ...(context ? { context } : {}),
    ...(tracker.billingKeyScope ? { keyScope: tracker.billingKeyScope } : {}),
  };
}

export function toolTracker(t: Engine): ActiveRunTracker | null {
  return t.standaloneTool.getStore() ? null : getOrRehydrateActiveTracker(t);
}

export function toolKeyScope(t: Engine, cfg: AgentConfig): string | null {
  const tracker = toolTracker(t);
  return tracker ? tracker.billingKeyScope : cfg.keyScope ?? null;
}

export async function admitPaidTool(t: Engine, priceUsd = 0): Promise<void> {
  const cfg = t.host.getConfig();
  const tracker = toolTracker(t);
  const profile = await getTenantStub(t.host.env, cfg.tenantId).getProfile();
  const billingModel = tracker?.usage.byok ? undefined : tracker?.billingModel;
  const configuredFirstParty = Boolean(platformCreditReserve(t.host.env, cfg.tenantId));
  await withFundingReport(t.host.env, { tenantId: cfg.tenantId, model: billingModel, billing: tracker?.usage.byok ? "byok" : "platform", surface: "tool" }, () => {
    const available = assertPlatformFunds(profile, billingModel, configuredFirstParty);
    const incurred = tracker && !tracker.usage.byok ? tracker.usage.costUsd : 0;
    if (incurred >= available || priceUsd > available - incurred) {
      const starter = profile?.starterCreditUsd ?? 0;
      const cash = Math.max(0, profile?.balanceUsd ?? 0);
      const modelFunds = cash + (isStarterCreditModel(billingModel) ? starter : 0);
      if (!isInternalBilling(profile, configuredFirstParty) && starter > 0 && (incurred >= modelFunds || priceUsd > modelFunds - incurred)) {
        throw new ApiError(402, "insufficient_credits", starterCreditRefusal(starter, billingModel, STARTER_CREDIT_MODEL), {
          starterCreditModel: STARTER_CREDIT_MODEL,
        });
      }
      throw new ApiError(402, "insufficient_credits", "Insufficient platform credit or monthly headroom for this tool");
    }
  });
}

/**
 * The agent's browser: Cloudflare Browser Run (default, with its `browser.engine` as the default engine), or with
 * `browser: { provider: "cdp" }` the tenant's own `cdp` provider record (the key scope's when the run has one). A
 * missing record is an error, never camelRun's browser in its place.
 */
export async function browserProviderFor(t: Engine, cfg: AgentConfig): Promise<BrowserProvider> {
  const setting = cfg.browser;
  if (!setting || setting.provider === "cloudflare") {
    const provider = cloudflareBrowserProvider(t.host.env, setting?.engine ? { defaultEngine: setting.engine } : {});
    return {
      ...provider,
      quickAction: async (action, payload, engine, opts) => {
        if (engine !== "cdp" && BROWSER_PRICE_USD_PER_HOUR[engine] > 0) await admitPaidTool(t);
        return provider.quickAction(action, payload, engine, opts);
      },
    };
  }
  if (setting.provider === "browser-use") {
    throw new ApiError(400, "browser_engine_unsupported", "browser_engine_unsupported: Browser Use requires browser_open with the URL, then session tools without a URL. Finish with browser_close.");
  }
  return cdpBrowserProvider(await cdpEndpointFor(t, cfg));
}

/** The tenant's `cdp` provider record as an endpoint (the key scope's when the run has one), or a specific error. */
export async function cdpEndpointFor(t: Engine, cfg: AgentConfig): Promise<ReturnType<typeof cdpEndpointFromRecord>> {
  const scope = toolKeyScope(t, cfg);
  let cred;
  try {
    cred = await getTenantStub(t.host.env, cfg.tenantId).getProviderSecret("cdp", scope);
  } catch (error) {
    console.error({ message: "cdp provider lookup failed", agentId: cfg.id, error: error instanceof Error ? error.message : String(error) });
    throw new ApiError(503, "browser_provider_lookup_failed", "browser_provider_lookup_failed: could not read this account's cdp browser record; try again");
  }
  if (!cred) {
    const where = scope ? `key scope '${scope}'` : "this account";
    const route = scope ? `/v2/key-scopes/${scope}/providers/cdp` : "/v2/providers/cdp";
    throw new ApiError(
      400,
      "browser_provider_not_configured",
      `browser_provider_not_configured: this agent's browser is provider "cdp", but ${where} has no cdp provider record (PUT ${route} with the browser's DevTools WebSocket URL as baseUrl). camelRun's own browser is not used in its place.`,
    );
  }
  return cdpEndpointFromRecord(cred, t.host.env);
}

/** This agent's interactive browser sessions (`browser-session/`): one manager per object. */
export function browserSessions(t: Engine): BrowserSessionManager {
  t.browserSessionManager ??= createBrowserSessionManager({
    onLimitRefusal(runId, detail, limitValue, observedValue) {
      const cfg = t.host.getConfig();
      forwardAdmission(t.host, cfg.tenantId, { kind: "browser_limit", errorCode: "browser_session_limit",
        agentId: cfg.id, runId: runId ?? undefined, actor: sessionUsageIdentity(t, runId)?.actor, detail, limitValue, observedValue,
        origin: runId ? readAdmissionOrigin(t.host.ctx.storage.sql, runId) : "agent" });
    },
    env: t.host.env,
    sql: t.host.ctx.storage.sql,
    alarmJobs: t.host.alarmJobs,
    getConfig: () => t.host.getConfig(),
    keyScope: () => toolKeyScope(t, t.host.getConfig()),
    admitPaidBrowser: () => admitPaidTool(t),
    cdpEndpoint: () => cdpEndpointFor(t, t.host.getConfig()),
    onUsage: (usage, ref, bill) => recordBrowserUsage(t, usage, ref, 0, bill),
    usageIdentity: (runId) => sessionUsageIdentity(t, runId),
    ensureRepo: () => t.host.ensureAgentRepository(),
    onFilesChanged: (files) => recordFilesChanged(t, files),
    onRepoCommit: (tenantId, repoId, commit) => updateRepoCommit(t, tenantId, repoId, commit),
  });
  return t.browserSessionManager;
}

/**
 * Direct search providers' credentials, decided as model keys are: the tenant's own record for the provider (the
 * run's key scope's when it has one) is used with $0 billing, and a record never borrows a platform key (headers-only
 * records send only their headers). With no record, an unscoped agent uses the platform key at the platform price;
 * a key scope never uses a platform key.
 */
export function searchCredentials(t: Engine, cfg: AgentConfig): SearchCredentialResolver {
  const env = t.host.env;
  const scope = toolKeyScope(t, cfg);
  const platform = platformSearchCredentials(env);
  return async (id) => {
    let rec;
    try {
      rec = await getTenantStub(env, cfg.tenantId).getProviderSecret(id, scope);
    } catch (error) {
      // Treating a failed lookup as "no tenant key" would silently put a BYOK tenant on the platform's key.
      console.error({ message: "search provider key lookup failed", provider: id, error: error instanceof Error ? error.message : String(error) });
      throw new WebSearchError("search_provider_lookup_failed", `could not read the account's ${id} key; try again`, id);
    }
    if (rec) {
      const headers = rec.headers && Object.keys(rec.headers).length > 0 ? rec.headers : undefined;
      if (!rec.apiKey && !headers) {
        throw new WebSearchError("search_provider_key_missing", `the ${scope ? `key scope '${scope}'` : "account"}'s ${id} record has no key or headers`, id);
      }
      return { source: "tenant", apiKey: rec.apiKey, ...(headers ? { headers } : {}), baseUrl: rec.baseUrl };
    }
    if (scope) {
      throw new WebSearchError(
        "search_provider_key_missing",
        `key scope '${scope}' has no ${id} key (PUT /v2/key-scopes/${scope}/providers/${id}); a key scope never uses the platform's key`,
        id,
      );
    }
    return platform(id);
  };
}

export async function assertRunAdmission(t: Engine, cfg: AgentConfig, keyScope: string | null, hints?: StartRunHints): Promise<void> {
  // Channel deliveries have no prepare RPC. Read their default and admission balance together.
  const profile = requestsDefaultModel(cfg.model) && !hints?.defaultModel && !hints?.prefetchedBilling
    ? await getTenantStub(t.host.env, cfg.tenantId).getProfile() : undefined;
  cfg = await t.resolveDefaultConfig(cfg, hints?.defaultModel ?? profile?.effectiveDefaultModel ?? profile?.defaultModel);
  if (isMockModel(cfg.model)) return;
  const billing = hints?.prefetchedBilling ?? profile ?? await getTenantStub(t.host.env, cfg.tenantId).getProfile();
  try {
    assertPlatformFunds(billing, cfg.model, Boolean(platformCreditReserve(t.host.env, cfg.tenantId)));
  } catch (error) {
    // A scoped or tenant key moves this run onto BYOK billing.
    const provider = await resolveTenantByokProvider(t.host.env, cfg.tenantId, cfg.model, hints?.prefetchedProvider, keyScope);
    if (!provider.isByok) {
      // Refused before any run row exists: this point is the only record of it.
      await reportFundingBlocked(t.host.env, error, { tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run" });
      throw error;
    }
  }
}

export async function assertPlatformLlmCredits(t: Engine, cfg: AgentConfig) {
  const resolved = await resolveTenantByokProvider(
    t.host.env,
    cfg.tenantId,
    cfg.model,
    undefined,
    cfg.keyScope ?? null,
  );
  assertPlatformModelPriced(cfg.model, resolved.isByok, t.host.env);
  await assertModelCostResolved(t.host.env, cfg.tenantId, cfg.model, resolved.isByok);
  if (!isMockModel(cfg.model) && resolved.isByok && !platformCreditReserve(t.host.env, cfg.tenantId)) {
    await assertByokInfraFunds(t.host.env, cfg.tenantId);
  }
  if (!isMockModel(cfg.model) && !resolved.isByok && !platformCreditReserve(t.host.env, cfg.tenantId)) {
    const profile = await getTenantStub(t.host.env, cfg.tenantId).getProfile();
    await withFundingReport(t.host.env, { tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run" },
      () => assertPlatformFunds(profile, cfg.model));
  }
  return resolved;
}

export async function assertVmComputeCredits(t: Engine, cfg: AgentConfig) {
  cfg = await t.resolveDefaultConfig(cfg);
  const { isByok } = await resolveTenantByokProvider(
    t.host.env,
    cfg.tenantId,
    cfg.model,
    undefined,
    cfg.keyScope ?? null,
  );
  if (platformCreditReserve(t.host.env, cfg.tenantId)) {
    return { isByok, model: cfg.model };
  }
  const tenantStub = getTenantStub(t.host.env, cfg.tenantId);
  const profile = await tenantStub.getProfile();
  const report = { tenantId: cfg.tenantId, model: cfg.model, billing: isByok ? "byok" : "platform", surface: "vm" } as const;
  if (!isByok && !isMockModel(cfg.model)) {
    await withFundingReport(t.host.env, report, () => assertPlatformFunds(profile, cfg.model));
    return { isByok, model: cfg.model };
  }
  if ((profile?.balanceUsd ?? 0) > 0 || isInternalBilling(profile)) {
    return { isByok, model: cfg.model };
  }
  if (isByok) {
    if ((profile?.starterCreditUsd ?? 0) > 0) {
      return { isByok, model: cfg.model };
    }
    const infra = await tenantStub.getInfraCredit().catch(() => null);
    if ((infra?.remainingUsd ?? 0) > 0) {
      return { isByok, model: cfg.model };
    }
  }
  const starter = profile?.starterCreditUsd ?? 0;
  const error = !isByok && starter > 0
    ? new ApiError(402, "insufficient_credits", starterCreditRefusal(starter, cfg.model, STARTER_CREDIT_MODEL), {
        starterCreditModel: STARTER_CREDIT_MODEL,
      })
    : new ApiError(
        402,
        "insufficient_credits",
        "Tenant balance is exhausted. Top up credits or add infra credit before running VM compute.",
      );
  await reportFundingBlocked(t.host.env, error, report);
  throw error;
}

/**
 * MONEY: a platform-billed response whose cost is pending (OpenRouter reported none) or unknown is owed through the
 * outbox; TenantDO reads the exact cost afterwards, or alerts and pauses the model. Never billed at a guess.
 */
export async function owePendingCost(t: Engine, cfg: AgentConfig, ev: BillingUsageEvent, key: string, actor?: string, spend?: ActiveRunTracker["generationSpend"]): Promise<void> {
  const charges = [ev.costPending ?? { generationId: null }];
  if (ev.costPending?.retry) charges.push(ev.costPending.retry);
  // Enqueue both debts before awaiting either delivery. The first keeps its existing idempotency key.
  await Promise.all(charges.map(({ generationId, estimateUsd }, i) => {
    const refId = `cost:${cfg.id}:${key}${i ? ":retry" : ""}`;
    if (spend) spend.estimates[refId] = estimateUsd ?? 0;
    return owe(t, {
      refId,
      tenantId: cfg.tenantId,
      kind: "pending_cost",
      input: {
        responseCount: 0,
        model: `${ev.provider}/${ev.model}`,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: 0,
        costUsd: 0,
        generationId,
        note: `Agent ${cfg.key} (${cfg.id}) ${generationId ? `generation ${generationId}` : "unpriced response"}`,
        agentId: cfg.id,
        ...(actor ? { actor } : {}),
      },
    });
  }));
}

export async function handleBillingUsage(t: Engine, ev: BillingUsageEvent): Promise<void> {
  const tracker = ev.standaloneCompaction ? null : getOrRehydrateActiveTracker(t);
  // MONEY: a compaction task can make several paid responses; each settles under its own id. The first keeps the id
  // a task's only response always had, so a settlement queued before this change is still the same one (#1440).
  const response = ev.responseIndex ? `:${ev.responseIndex}` : "";
  if (!tracker) {
    if (!ev.standaloneCompaction) return;
    if (ev.inputTokens <= 0 && ev.outputTokens <= 0 && ev.costUsd <= 0 && !ev.costPending) return;
    const cfg = t.host.getConfig();
    const { isByok } = ev.standaloneCompaction;
    const costUsd = isByok ? 0 : ev.costUsd;
    if ((ev.costPending || ev.costUnknown) && !isByok) await owePendingCost(t, cfg, ev, `compaction:${ev.taskId}${response}`);
    // MONEY: the charge-owed row is the durable record; delivery to TenantDO may fail and is retried.
    await owe(t, {
      refId: `compaction:${cfg.id}:${ev.taskId}${response}`,
      tenantId: cfg.tenantId,
      kind: "compaction",
      input: {
        responseCount: 0,
        model: `${ev.provider}/${ev.model}`,
        inputTokens: ev.inputTokens,
        outputTokens: ev.outputTokens,
        cacheReadTokens: ev.cacheReadTokens,
        vmMs: 0,
        costUsd,
        ...(ev.costSource ? { costSource: ev.costSource } : {}),
        note: `Compaction ${cfg.key} (${cfg.id})`,
        agentId: cfg.id,
        ...(isByok ? { byok: true } : {}),
      },
    });
    return;
  }
  const cfg = t.host.getConfig();
  renewConcurrencySlotIfDue(t, tracker);
  tracker.usage.inputTokens += ev.inputTokens;
  tracker.usage.outputTokens += ev.outputTokens;
  tracker.usage.cacheReadTokens = (tracker.usage.cacheReadTokens ?? 0) + ev.cacheReadTokens;
  if (ev.cacheWriteTokens) {
    tracker.usage.cacheWriteTokens = (tracker.usage.cacheWriteTokens ?? 0) + ev.cacheWriteTokens;
  }
  const { costUsd, costSource } = tracker.usage.byok ? byokUsageCost(`${ev.provider}/${ev.model}`, ev) : ev;
  tracker.usage.costUsd = Number((tracker.usage.costUsd + costUsd).toFixed(8));
  tracker.usage.costSource = mergeCostSource(tracker.usage.costSource, costSource);
  if (ev.reasoningRetried) tracker.usage.reasoningRetries = (tracker.usage.reasoningRetries ?? 0) + 1;
  const estimateUsd = (ev.costPending?.estimateUsd ?? 0) + (ev.costPending?.retry?.estimateUsd ?? 0);
  const obsCostStatus: import("../observability/records.ts").CostStatus = tracker.usage.byok
    ? "free"
    : ev.costPending
      ? "pending"
      : ev.costUnknown
        ? "unpriced"
        : ev.costSource === "estimate"
          ? "estimated"
          : costUsd > 0
            ? "billed"
            : "free";
  t.obsCapture?.recordModelBilling({
    costUsd: tracker.usage.byok || obsCostStatus === "pending" ? 0 : costUsd,
    costEstimateUsd: Number((ev.costPending ? costUsd + estimateUsd : costUsd).toFixed(8)),
    costStatus: obsCostStatus,
  });
  // Persist the breakdown and the matching totals together, before any pending-cost RPC.
  // A pending receipt also persists generationSpend after delivery, without a second response.
  let recorded = false;
  const save = () => {
    persistTrackerProgress(t, tracker);
    if (recorded) return;
    recordRunResponses(t.host.ctx.storage.sql, tracker.runId, ev, !!tracker.usage.byok, costUsd, costSource, tracker.otel);
    recorded = true;
  };
  if ((ev.costPending || ev.costUnknown) && !tracker.usage.byok) {
    if (tracker.spendLimitUsd !== null) tracker.generationSpend ??= { estimates: {}, confirmedUsd: 0 };
    // MONEY: make the token counts durable before the pending-cost RPC yields to cancellation.
    t.host.ctx.storage.transactionSync(save);
    await owePendingCost(t, cfg, ev, `${tracker.runId}:${ev.taskId}${response}`, tracker.actor, tracker.generationSpend);
  }

  if (tracker.actor) {
    t.host.ctx.storage.transactionSync(() => {
      save();
      t.host.enqueueAppWebhook(cfg.tenantId, "usage.recorded", {
        agentId: cfg.id,
        runId: tracker.runId,
        actor: tracker.actor,
        context: cfg.toolIdentity?.context,
        model: tracker.billingModel,
        kind: ev.kind ?? "response",
        input: ev.inputTokens,
        output: ev.outputTokens,
        cacheRead: ev.cacheReadTokens,
        cost: { usd: costUsd, source: costSource ?? "catalog" },
      });
    });
    void t.host.scheduleNextAlarm().catch((error) => console.error("scheduleNextAlarm failed", error));
  } else {
    t.host.ctx.storage.transactionSync(save);
  }
}

/**
 * Record a charge owed outside a run (compaction, dream): the row is the durable fact, then one delivery is
 * attempted right away. The row survives a failed delivery for the periodic retry.
 */
export function owe(t: Engine, owed: OwedSettlement): Promise<void> {
  return trackBillingWork(t,
    (async () => {
      enqueueSettlement(t.host.ctx.storage.sql, owed);
      if (!t.host.isDestroying()) {
        await t.host.scheduleNextAlarm().catch((error: unknown) => {
          console.error("scheduleNextAlarm failed before settlement flush", owed.refId, error instanceof Error ? error.message : String(error));
        });
      }
      await flushSettlement(t, owed.refId);
      if (!t.host.isDestroying()) {
        await t.host.scheduleNextAlarm().catch((error: unknown) => {
          console.error("scheduleNextAlarm failed after settlement flush", owed.refId, error instanceof Error ? error.message : String(error));
        });
      }
    })(),
  );
}

/** Deliver one charge-owed row now. Never throws: a failure is logged and the row waits for the periodic retry. */
export async function flushSettlement(t: Engine, refId: string): Promise<void> {
  if (t.host.isDestroying()) return;
  try {
    await deliverDueSettlements(
      t.host.env,
      t.host.ctx.storage.sql,
      Date.now(),
      () => t.host.isDestroying(),
      { refId },
    );
  } catch (error) {
    // deliverDueSettlements only throws on a storage failure; the RPC failures are handled (and logged) inside.
    logSettlementFailure({
      event: "settlement_retry_scheduled",
      source: "agent:flush",
      tenantId: t.host.readConfigOrNull()?.tenantId ?? "",
      refId,
      costUsd: 0,
      error,
    });
  }
}
