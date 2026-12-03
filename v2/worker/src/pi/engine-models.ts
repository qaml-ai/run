import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ConflictError, InsufficientCreditsError, isDomainError, toApiError } from "../effect/errors.ts";
import { reportFundingBlocked, withFundingReport } from "../funding-guard.ts";
import { isMockModel } from "../lib/runtime-env.ts";
import { assertPlatformFunds, isInternalBilling, requestsDefaultModel, StarterCreditService } from "../starter-credit.ts";
import { assertByokInfraFunds, getTenantStub, platformCreditReserve } from "../tenant-do.ts";
import { ApiError, type AgentConfig, type StartRunHints } from "../types.ts";
import type { PiAgentHost } from "./agent-engine.ts";
import type { ActiveRunTracker } from "./engine-run-tracker.ts";
import {
  assertModelCostResolvedEffect,
  assertPlatformModelPriced,
  buildPiModelsEffect,
  compactReserveTokens,
  concreteModelId,
  getModelContextWindow,
  parsePiModelRef,
  PI_COMPACT_RESERVE_TOKENS,
  prefetchedCredentialsFor,
  resolveTenantByokProviderEffect,
  type BlockedImagesStore,
  type buildPiModels,
} from "./models.ts";

interface PiModelDependencies {
  host: PiAgentHost;
  getOrRehydrateActiveTracker(): ActiveRunTracker | null;
  getActiveTracker(): ActiveRunTracker | null;
  warnImagesOmitted(reasons: string[]): void;
}

const parseBlockedImages = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function modelService(deps: PiModelDependencies, starterCredit: typeof StarterCreditService.Service) {
  const { host } = deps;
  let modelsNeedRefresh = false;
  let currentModelId: string; // Installed together with currentModels, before the harness opens.
  let currentModels: Awaited<ReturnType<typeof buildPiModels>> | null = null;
  let blockedImagesCache: Set<string> | null = null;

  function getBlockedImagesStore(): BlockedImagesStore {
    const load = (): Set<string> => {
      if (blockedImagesCache) return blockedImagesCache;
      const set = new Set<string>();
      try {
        const row = host.ctx.storage.sql
          .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'blocked_image_ids' LIMIT 1`)
          .toArray()[0];
        if (row?.v) {
          const parsed = parseBlockedImages(row.v);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item === "string" && item) set.add(item);
            }
          }
        }
      } catch {
        // Ignore malformed/missing kv entry and start fresh.
      }
      blockedImagesCache = set;
      return set;
    };
    return {
      isBlocked: (imageId: string) => load().has(imageId),
      block: (imageIds: readonly string[]) => {
        const set = load();
        let added = false;
        for (const id of imageIds) {
          if (id && !set.has(id)) {
            set.add(id);
            added = true;
          }
        }
        if (!added) return;
        const list = [...set].slice(-200);
        blockedImagesCache = new Set(list);
        try {
          host.ctx.storage.sql.exec(
            `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('blocked_image_ids', ?1)`,
            JSON.stringify(list),
          );
        } catch {
          // Best-effort persistence; in-memory quarantine still prevents immediate loops.
        }
      },
    };
  }

  const resolveDefaultConfig = Effect.fn("PiModels.resolveDefaultConfig")(function*(cfg: AgentConfig, defaultModel?: string) {
    let requested = cfg.model;
    if (requestsDefaultModel(requested)) {
      const hint = typeof defaultModel === "string" ? defaultModel.trim() : "";
      requested = hint || (yield* Effect.promise(() => getTenantStub(host.env, cfg.tenantId).getMe())).defaultModel;
    }
    const model = concreteModelId(requested, host.env);
    return model === cfg.model ? cfg : { ...cfg, model };
  });

  const assertRunAdmission = Effect.fn("PiModels.assertRunAdmission")(function*(cfg: AgentConfig, keyScope: string | null, hints?: StartRunHints) {
    // Channel deliveries have no prepare RPC. Read their default and admission balance together.
    const profile = requestsDefaultModel(cfg.model) && !hints?.defaultModel && !hints?.prefetchedBilling
      ? (yield* Effect.promise(() => getTenantStub(host.env, cfg.tenantId).getProfile())) : undefined;
    cfg = yield* resolveDefaultConfig(cfg, hints?.defaultModel ?? profile?.effectiveDefaultModel ?? profile?.defaultModel);
    if (isMockModel(cfg.model)) return;
    const billing = hints?.prefetchedBilling ?? profile ?? (yield* Effect.promise(() => getTenantStub(host.env, cfg.tenantId).getProfile()));
    const funds = yield* Effect.exit(
      Effect.suspend(() => starterCredit.assertPlatformFunds(billing, cfg.model, Boolean(platformCreditReserve(host.env, cfg.tenantId)))),
    );
    if (funds._tag === "Success") return;
    // A scoped or tenant key moves this run onto BYOK billing.
    const provider = yield* resolveTenantByokProviderEffect(host.env, cfg.tenantId, cfg.model, hints?.prefetchedProvider, keyScope);
    if (!provider.isByok) {
      // Refused before any run row exists: this point is the only record of it.
      const error = Cause.squash(funds.cause);
      yield* Effect.promise(() => reportFundingBlocked(host.env, isDomainError(error) ? toApiError(error) : error, {
        tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run",
      }));
      return yield* Effect.failCause(funds.cause);
    }
  });

  const assertPlatformLlmCredits = Effect.fn("PiModels.assertPlatformLlmCredits")(function*(cfg: AgentConfig) {
    const resolved = yield* resolveTenantByokProviderEffect(
      host.env,
      cfg.tenantId,
      cfg.model,
      undefined,
      cfg.keyScope ?? null,
    );
    assertPlatformModelPriced(cfg.model, resolved.isByok, host.env);
    yield* assertModelCostResolvedEffect(host.env, cfg.tenantId, cfg.model, resolved.isByok);
    if (!isMockModel(cfg.model) && resolved.isByok && !platformCreditReserve(host.env, cfg.tenantId)) {
      yield* Effect.promise(() => assertByokInfraFunds(host.env, cfg.tenantId));
    }
    if (!isMockModel(cfg.model) && !resolved.isByok && !platformCreditReserve(host.env, cfg.tenantId)) {
      const profile = yield* Effect.promise(() => getTenantStub(host.env, cfg.tenantId).getProfile());
      yield* Effect.promise(() => withFundingReport(host.env, { tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run" },
        () => assertPlatformFunds(profile, cfg.model)));
    }
    return resolved;
  });

  const assertVmComputeCredits = Effect.fn("PiModels.assertVmComputeCredits")(function*(cfg: AgentConfig) {
    cfg = yield* resolveDefaultConfig(cfg);
    const { isByok } = yield* resolveTenantByokProviderEffect(
      host.env,
      cfg.tenantId,
      cfg.model,
      undefined,
      cfg.keyScope ?? null,
    );
    if (platformCreditReserve(host.env, cfg.tenantId)) {
      return { isByok, model: cfg.model };
    }
    const tenantStub = getTenantStub(host.env, cfg.tenantId);
    const profile = yield* Effect.promise(() => tenantStub.getProfile());
    const report = { tenantId: cfg.tenantId, model: cfg.model, billing: isByok ? "byok" : "platform", surface: "vm" } as const;
    if (!isByok && !isMockModel(cfg.model)) {
      yield* Effect.promise(() => withFundingReport(host.env, report, () => assertPlatformFunds(profile, cfg.model)));
      return { isByok, model: cfg.model };
    }
    if ((profile?.balanceUsd ?? 0) > 0 || isInternalBilling(profile)) {
      return { isByok, model: cfg.model };
    }
    if (isByok) {
      const infra = yield* Effect.promise(() => tenantStub.getInfraCredit().catch(() => null));
      if ((infra?.remainingUsd ?? 0) > 0) {
        return { isByok, model: cfg.model };
      }
    }
    const error = new InsufficientCreditsError({
      code: "insufficient_credits",
      message: "Tenant balance is exhausted. Top up credits or add infra credit before running VM compute.",
    });
    yield* Effect.promise(() => reportFundingBlocked(host.env, toApiError(error), report));
    return yield* error;
  });

  /** Runs from before billing_model existed can lack their snapshot. Pin the fallback on first recovery. */
  const pinLegacyModel = Effect.fn("PiModels.pinLegacyModel")(function*(tracker: ActiveRunTracker, cfg: AgentConfig, defaultModel?: string) {
    const resolved = yield* resolveDefaultConfig(cfg, defaultModel);
    tracker.billingModel = resolved.model;
    tracker.needsLegacyDefault = false;
    host.ctx.storage.sql.exec(
      "UPDATE runs SET billing_model = ?1 WHERE id = ?2 AND (billing_model IS NULL OR billing_model = 'camelrun/default')",
      resolved.model, tracker.runId,
    );
  });

  const refreshModels = Effect.fn("PiModels.refreshModels")(function*(
    cfg: AgentConfig,
    opts?: {
      keyScope?: string | null;
      hints?: StartRunHints;
    },
  ) {
    const tracker = deps.getOrRehydrateActiveTracker();
    if (tracker && !opts) {
      if (tracker.needsLegacyDefault) yield* pinLegacyModel(tracker, host.getConfig());
      cfg = { ...cfg, model: tracker.billingModel, keyScope: tracker.billingKeyScope };
    } else {
      cfg = yield* resolveDefaultConfig(cfg, opts?.hints?.defaultModel);
    }
    const keyScope = opts?.keyScope !== undefined ? opts.keyScope : (cfg.keyScope ?? null);
    // MONEY: a run keeps the payer it started with (#1441). A tenant-key run needs its key back; a platform-funded run
    // is rebuilt on platform credentials only, so a key the tenant added while it waited (an answer, a recovery) is
    // not used under a platform charge. Every provider lookup answers "no key", aliases (google, openai-responses)
    // included. The next run reads the tenant's keys again.
    const platformPinned = Boolean(tracker && !opts && !tracker.usage.byok);
    if (tracker?.usage.byok && !opts) {
      const resolved = yield* resolveTenantByokProviderEffect(host.env, cfg.tenantId, cfg.model, undefined, keyScope);
      if (!resolved.isByok) {
        return yield* new ConflictError({ code: "missing_provider_key", message: "The original run's BYOK credentials are unavailable" });
      }
      opts = { hints: { prefetchedProvider: resolved.prefetchedProvider } };
    }
    const prefetchedCredentials = platformPinned
      ? undefined
      : prefetchedCredentialsFor(host.env, cfg.model, keyScope, opts?.hints?.prefetchedProvider);
    currentModels = yield* buildPiModelsEffect({
      env: host.env,
      tenantId: cfg.tenantId,
      analytics: host.env,
      agentId: cfg.id,
      definitionSlug: cfg.definition ?? "",
      getRunId: () => deps.getActiveTracker()?.runId,
      getBillingMode: () => {
        const active = deps.getActiveTracker();
        return active ? (active.usage.byok ? "byok" : "platform") : "";
      },
      keyScope,
      rawModel: cfg.model,
      prefetchedCredentials,
      ...(platformPinned ? { credentialLookup: async () => null } : {}),
      getOutputSchema: () => deps.getOrRehydrateActiveTracker()?.outputSchema ?? null,
      blockedImages: getBlockedImagesStore(),
      onImagesOmitted: deps.warnImagesOmitted,
    });
    currentModelId = cfg.model;
    modelsNeedRefresh = false;
  });

  function settings() {
    const cur = host.readConfigOrNull();
    const override = cur?.compactThresholdTokens;
    if (typeof override === "number" && Number.isFinite(override) && override > 0) {
      const modelStr = currentModelId;
      const ref = parsePiModelRef(modelStr, host.env);
      const realContextWindow =
        currentModels?.getModel(ref.provider, ref.modelId)?.contextWindow ??
        getModelContextWindow(modelStr);
      if (!realContextWindow) {
        throw new ApiError(400, "model_context_unknown", `Model '${modelStr}' has no declared context window`);
      }
      const minThreshold = 8_000;
      const maxThreshold = Math.max(minThreshold, Math.floor(realContextWindow * 0.8));
      const effectiveThreshold = Math.min(
        maxThreshold,
        Math.max(minThreshold, Math.floor(override)),
      );
      return {
        compaction: {
          enabled: true,
          reserveTokens: Math.max(
            PI_COMPACT_RESERVE_TOKENS,
            realContextWindow - effectiveThreshold,
          ),
          keepRecentTokens: Math.min(12_000, Math.floor(effectiveThreshold / 2)),
          backgroundTokens: Math.min(8_000, Math.floor(effectiveThreshold * 0.2)),
        },
        progress: { partialIntervalMs: 250, outputIntervalMs: 250, persistWithinMs: 30_000 },
        afterFailedRun: "keep" as const,
        restartLimit: 25,
      };
    }
    // Compact at 85% of the window, not at window - 16k: a thread with no real usage yet (an imported
    // history, a long tool round) is only estimated, and dense text tokenizes past pi's estimate.
    const modelStr = currentModelId;
    let contextWindow: number | undefined;
    try {
      const ref = parsePiModelRef(modelStr, host.env);
      contextWindow = currentModels?.getModel(ref.provider, ref.modelId)?.contextWindow;
    } catch {
      contextWindow = undefined;
    }
    return {
      compaction: {
        enabled: true,
        ...(contextWindow && contextWindow > 0
          ? { reserveTokens: compactReserveTokens(contextWindow) }
          : {}),
      },
      progress: { partialIntervalMs: 250, outputIntervalMs: 250, persistWithinMs: 30_000 },
      afterFailedRun: "keep" as const,
      restartLimit: 25,
    };
  }

  return {
    settings,
    resolveDefaultConfig,
    assertRunAdmission,
    assertPlatformLlmCredits,
    assertVmComputeCredits,
    pinLegacyModel,
    refreshModels,
    get currentModels() { return currentModels; },
    get currentModelId() { return currentModelId; },
    get needsRefresh() { return modelsNeedRefresh; },
    invalidate() { modelsNeedRefresh = true; },
  };
}

export class PiModels extends Context.Service<PiModels, ReturnType<typeof modelService>>()("camelrun/PiModels") {
  static layer(deps: PiModelDependencies): Layer.Layer<PiModels> {
    return Layer.effect(PiModels, Effect.map(StarterCreditService, (starterCredit) => modelService(deps, starterCredit))).pipe(
      Layer.provide(StarterCreditService.layer),
    );
  }
}
