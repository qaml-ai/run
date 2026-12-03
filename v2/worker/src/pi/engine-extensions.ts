import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, section, type Extension, type TaskId } from "@earendil-works/pi-durable";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import type { BrowserProvider } from "../browser.ts";
import type { BrowserSessionManager } from "../browser-session/engine.ts";
import { CamelFsClient, normalizeRepoPath } from "../camelfs.ts";
import { createChannelToolExtension } from "../channels/agent-tool.ts";
import { ProviderError } from "../effect/errors.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { requireProductionBinding } from "../lib/runtime-env.ts";
import type { SkillRecord } from "../skills.ts";
import type { AgentConfig } from "../types.ts";
import { systemPromptExtension } from "./agent-change.ts";
import type { PiAgentHost } from "./agent-engine.ts";
import { MEMORY_FILE_PROMPT_LINE } from "./dream-core.ts";
import { createCloudflareImageProcessor } from "./camelfs-env.ts";
import { createCodemodeAttachmentsExtension, sqlAttachmentStore } from "./codemode-attachments.ts";
import { createCamelRunCodemodeExtension } from "./codemode-extension.ts";
import type { ActiveRunTracker } from "./engine-run-tracker.ts";
import {
  createCamelRunBillingExtension,
  createCamelRunBrowserExtension,
  createCamelRunCodingExtension,
  createCamelRunDelegateExtension,
  createCamelRunHumanExtension,
  createCamelRunImageStorageExtension,
  createCamelRunMcpExtension,
  createCamelRunRepoExtension,
  createCamelRunSkillsExtension,
  buildBillingUsageEvent,
  type BillingUsageEvent,
  type HumanInputRequiredEvent,
} from "./extensions.ts";
import { createProviderRequestExtension, type buildPiModels } from "./models.ts";
import { createCamelRunOutcomeGraderExtension, type OutcomeEvaluation } from "./outcome-grader.ts";
import { createCamelRunOutputGraderExtension, normalizeOutputSchemaRetries } from "./output-grader.ts";
import { scrubProviderError } from "./provider-errors.ts";
import { readRunOutcome, recordOutcomeEvaluation } from "./run-outcome.ts";
import { createCodemodeFsGlobals } from "./tool-guards.ts";
import { filterEnabledToolEntries } from "./workflow-guards.ts";

interface RegistryDependencies {
  host: PiAgentHost;
  getActiveRunId(): string | undefined;
  getOrRehydrateActiveTracker(): ActiveRunTracker | null;
  recordFilesChanged(files: string[]): void;
  updateRepoCommit(tenantId: string, repoId: string, commit: string): Promise<void>;
  trackBillingWork<T>(work: Promise<T>): Promise<T>;
  handleBillingUsage(event: BillingUsageEvent): Promise<void>;
  accrueAgentTime(tracker: ActiveRunTracker): void;
  abortTask(taskId: TaskId): Promise<void>;
  usesTenantKey: Awaited<ReturnType<typeof buildPiModels>>["usesTenantKey"];
  handleCompactionFailure(event: { taskId: number; reason: string; message: string }): void;
  handleInputRequired(event: HumanInputRequiredEvent): Promise<void>;
  handleInputCancelled(inputId: string): void;
  handleInputExpired(inputId: string): Promise<void>;
  getResolvedSkills(): Promise<SkillRecord[]>;
  recordBrowserUsage: NonNullable<Parameters<typeof createCamelRunBrowserExtension>[0]["onBrowserUsage"]>;
  browserProviderFor(config: AgentConfig): Promise<BrowserProvider>;
  browserSessions(): BrowserSessionManager;
  toolTracker(): ActiveRunTracker | null;
  reservedDelegatedCostUsd(tracker: ActiveRunTracker): number;
  persistTrackerProgress(tracker: ActiveRunTracker): void;
  buildCustomAndWebExtension(cfg: AgentConfig): Extension;
  memoryFileWritten(): boolean;
}

function registryService(deps: RegistryDependencies) {
  const { host } = deps;
  const registry = createRegistry();
  let installedCustomFingerprint = "";
  let installedMcpFingerprint = "";
  /** The MCP server list the installed `camelrun-mcp` tools were discovered from (set even when discovery failed). */
  let mcpToolsFingerprint = "";

  function buildCodemodeFsGlobals(): CodemodeGlobal[] {
    return createCodemodeFsGlobals({
      env: host.env,
      getConfig: () => host.getConfig(),
      ensureAgentRepository: () => host.ensureAgentRepository(),
      onFilesChanged: (files) => deps.recordFilesChanged(files),
      onRepoCommit: (tenantId, repoId, commit) => deps.updateRepoCommit(tenantId, repoId, commit),
    });
  }

  const ensureExtensionsInstalled = Effect.fn("PiExtensions.install")(function*(cfg: AgentConfig) {
    const snap = registry.snapshot();

    if (!snap.extension("camelrun-provider-request")) {
      registry.install(
        createProviderRequestExtension({
          getOutputSchema: () => deps.getOrRehydrateActiveTracker()?.outputSchema ?? null,
        }),
      );
    }

    if (!snap.extension("camelrun-output-grader")) {
      registry.install(
        createCamelRunOutputGraderExtension({
          getGradingConfig: () => {
            const tracker = deps.getOrRehydrateActiveTracker();
            if (!tracker?.outputSchema) return null;
            return {
              schema: tracker.outputSchema,
              maxRetries: normalizeOutputSchemaRetries(tracker.outputSchemaRetries),
            };
          },
          onGraded: (ev) => {
            const runId = deps.getOrRehydrateActiveTracker()?.runId;
            if (runId) host.recordAndBroadcastEvent(runId, "output_graded", { runId, ...ev });
          },
        }),
      );
    }

    if (!snap.extension("camelrun-outcome-grader")) {
      registry.install(
        createCamelRunOutcomeGraderExtension({
          getOutcome: () => {
            const tracker = deps.getOrRehydrateActiveTracker();
            const outcome = tracker ? readRunOutcome(host.ctx.storage.sql, tracker.runId) : null;
            return tracker && outcome ? { runId: tracker.runId, spec: outcome } : null;
          },
          onEvaluation: (runId: string, evaluation: OutcomeEvaluation) => {
            recordOutcomeEvaluation(host.ctx.storage.sql, runId, evaluation);
            host.recordAndBroadcastEvent(runId, "outcome_evaluation", { runId, ...evaluation });
          },
          // A grader response is billed to the run like the agent's own responses.
          onResponse: (message, api) => deps.trackBillingWork(deps.handleBillingUsage(buildBillingUsageEvent(message, api, "response"))),
        }),
      );
    }

    if (!snap.extension("camelrun-billing")) {
      registry.install(
        createCamelRunBillingExtension({
          getSpendLimitUsd: () => {
            const limit = deps.getOrRehydrateActiveTracker()?.spendLimitUsd;
            return limit === null || limit === undefined ? undefined : limit;
          },
          getSpentUsd: () => {
            const tracker = deps.getOrRehydrateActiveTracker();
            if (tracker) deps.accrueAgentTime(tracker);
            return tracker ? Number((tracker.usage.costUsd + tracker.delegatedCostUsd).toFixed(8)) : 0;
          },
          onSpendLimitExceeded: (ev) => {
            const tracker = deps.getOrRehydrateActiveTracker();
            if (tracker) {
              tracker.spendLimitError = {
                code: "spend_limit_exceeded",
                message: `Run spend limit exceeded ($${ev.spentUsd.toFixed(6)} >= $${ev.spendLimitUsd.toFixed(6)})`,
              };
            }
          },
          abortTask: (taskId) => deps.abortTask(taskId as TaskId),
          standaloneCompactionBilling: async (provider, modelId) => {
            if (deps.getOrRehydrateActiveTracker()) return undefined;
            return { isByok: await deps.usesTenantKey(provider, modelId) };
          },
          onUsageRecorded: (ev) => deps.trackBillingWork(deps.handleBillingUsage(ev)),
          onCompactionFailed: (ev) => deps.handleCompactionFailure(ev),
        }),
      );
    }

    if (!snap.extension("camelrun-human")) {
      registry.install(
        createCamelRunHumanExtension({
          requiresApproval: (toolName) => {
            const curCfg = host.readConfigOrNull();
            const custom = curCfg?.tools?.find((t) => t.name === toolName);
            // A client-executed tool is answered by the client, which is its own decision: it never asks twice.
            if (custom?.client && !custom.url) return Boolean(custom.requiresApproval);
            return Boolean(custom?.requiresApproval) || approvalListMatches(curCfg?.approvalRequired, toolName);
          },
          onInputRequired: (ev) => deps.handleInputRequired(ev),
          onInputCancelled: (inputId) => deps.handleInputCancelled(inputId),
          onInputExpired: (inputId) => deps.handleInputExpired(inputId),
        }),
      );
    }

    if (!snap.extension("coding")) {
      registry.install(
        createCamelRunCodingExtension({
          images: host.env.IMAGES,
          readAtCommit: async (rawPath, at) => {
            const curCfg = host.getConfig();
            const { lineage } = await host.ensureAgentRepository();
            const cfs = new CamelFsClient(host.env, curCfg.tenantId);
            const cleanPath = normalizeRepoPath(rawPath);
            const res = await cfs.read(lineage, { at, path: cleanPath });
            return res.content ?? res.base64 ?? "";
          },
        }),
      );
    }

    if (!snap.extension("camelrun-repo")) {
      registry.install(
        createCamelRunRepoExtension({
          env: host.env,
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          ensureRepo: () => host.ensureAgentRepository(),
          getWorkspaceAccess: () => host.getConfig().workspace,
          onFilesChanged: (files) => deps.recordFilesChanged(files),
          onRepoCommit: (repoId, commit) => deps.updateRepoCommit(cfg.tenantId, repoId, commit),
        }),
      );
    }

    if (!snap.extension("camelrun-skills")) {
      registry.install(
        createCamelRunSkillsExtension({
          env: host.env,
          tenantId: cfg.tenantId,
          getResolvedSkills: () => deps.getResolvedSkills(),
        }),
      );
    }

    if (!snap.extension("camelrun-memory-file")) {
      // After a dream wrote /workspace/MEMORY.md, one constant line says so (prompt-cache stable), when the agent has
      // a tool that can read it.
      registry.install(
        defineExtension({
          name: "camelrun-memory-file",
          sections: [
            section(
              "memory_file",
              async () => {
                const builtins = host.readConfigOrNull()?.builtins ?? [];
                const canRead = builtins.includes("files") || builtins.includes("bash") || builtins.includes("codemode");
                return canRead && deps.memoryFileWritten() ? MEMORY_FILE_PROMPT_LINE : undefined;
              },
              { tag: false },
            ),
          ],
        }),
      );
    }

    if (!snap.extension("camelrun-browser")) {
      registry.install(
        createCamelRunBrowserExtension({
          env: host.env,
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          ensureRepo: () => host.ensureAgentRepository(),
          getWorkspaceAccess: () => host.getConfig().workspace,
          onFilesChanged: (files) => deps.recordFilesChanged(files),
          onRepoCommit: (repoId, commit) => deps.updateRepoCommit(cfg.tenantId, repoId, commit),
          onBrowserUsage: (usage, callId, response) => deps.recordBrowserUsage(usage, callId, response),
          getBrowserProvider: () => deps.browserProviderFor(host.getConfig()),
          sessions: {
            getManager: () => deps.browserSessions(),
            getRunId: () => deps.toolTracker()?.runId ?? null,
          },
        }),
      );
    }

    if (!snap.extension("camelrun-channel")) {
      registry.install(
        createChannelToolExtension({
          env: host.env,
          getConfig: () => host.getConfig(),
          getRunId: () => deps.getOrRehydrateActiveTracker()?.runId ?? "",
          ensureRepo: () => host.ensureAgentRepository(),
        }),
      );
    }

    if (!snap.extension("camelrun-delegate")) {
      const sql = host.ctx.storage.sql;
      registry.install(
        createCamelRunDelegateExtension({
          env: host.env,
          getConfig: () => host.getConfig(),
          getRunId: () => deps.getOrRehydrateActiveTracker()?.runId ?? "",
          onPark: ({ taskId, kind, until }) => {
            const runId = deps.getOrRehydrateActiveTracker()?.runId;
            if (runId) host.markParked?.(taskId, runId, kind, until);
          },
          onUnpark: (taskId) => host.clearParked?.(taskId),
          getRemainingBudgetUsd: (exceptReservation) => {
            const tracker = deps.getOrRehydrateActiveTracker();
            if (!tracker) return undefined;
            const limit = tracker.spendLimitUsd;
            if (limit === null || !Number.isFinite(limit) || limit < 0) {
              return undefined;
            }
            const own = exceptReservation ? (tracker.reservedDelegatedCosts[exceptReservation] ?? 0) : 0;
            const committed =
              tracker.usage.costUsd +
              tracker.delegatedCostUsd +
              deps.reservedDelegatedCostUsd(tracker) -
              own;
            return Math.max(0, Number((limit - committed).toFixed(8)));
          },
          reserveDelegatedBudgetUsd: (amountUsd, reservationKey) => {
            if (!reservationKey || !Number.isFinite(amountUsd) || amountUsd < 0) return;
            const tracker = deps.getOrRehydrateActiveTracker();
            if (!tracker) return;
            if (amountUsd === 0) {
              if (!(reservationKey in tracker.reservedDelegatedCosts)) return;
              delete tracker.reservedDelegatedCosts[reservationKey];
            } else {
              tracker.reservedDelegatedCosts[reservationKey] = Number(amountUsd.toFixed(8));
            }
            deps.persistTrackerProgress(tracker);
          },
          releaseDelegatedBudgetUsd: (reservationKey) => {
            if (!reservationKey) return;
            const tracker = deps.getOrRehydrateActiveTracker();
            if (!tracker || !(reservationKey in tracker.reservedDelegatedCosts)) return;
            delete tracker.reservedDelegatedCosts[reservationKey];
            deps.persistTrackerProgress(tracker);
          },
          recordDelegatedSpendUsd: (costUsd, childRunId, opts) => {
            if (!Number.isFinite(costUsd) || costUsd < 0) return;
            const tracker = deps.getOrRehydrateActiveTracker();
            if (!tracker) return;
            const roundedCost = Number(costUsd.toFixed(8));
            let changed = false;
            if (childRunId) {
              const prev = tracker.delegatedRunCosts[childRunId] ?? 0;
              const delta = roundedCost > prev ? Number((roundedCost - prev).toFixed(8)) : 0;
              if (delta > 0) {
                tracker.delegatedRunCosts[childRunId] = roundedCost;
                tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + delta).toFixed(8));
                changed = true;
              }
              if (opts?.terminal) {
                if (childRunId in tracker.reservedDelegatedCosts) {
                  delete tracker.reservedDelegatedCosts[childRunId];
                  changed = true;
                }
              } else if (delta > 0 && childRunId in tracker.reservedDelegatedCosts) {
                const prevReserved = tracker.reservedDelegatedCosts[childRunId] ?? 0;
                const nextReserved = Number(Math.max(0, prevReserved - delta).toFixed(8));
                if (nextReserved > 0) {
                  tracker.reservedDelegatedCosts[childRunId] = nextReserved;
                } else {
                  delete tracker.reservedDelegatedCosts[childRunId];
                }
                changed = true;
              }
            } else if (roundedCost > 0) {
              tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + roundedCost).toFixed(8));
              changed = true;
            }
            if (changed) {
              deps.persistTrackerProgress(tracker);
            }
          },
          recordChildAgent: (entry) => {
            sql.exec(
              `INSERT INTO children (id, child_agent_id, child_agent_key, parent_run_id, status, result_json)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)
               ON CONFLICT(id) DO UPDATE SET status = excluded.status, result_json = excluded.result_json`,
              entry.id,
              entry.childAgentId,
              entry.childAgentKey,
              entry.parentRunId,
              entry.status,
              JSON.stringify(entry.result ?? null),
            );
          },
          getChildAgent: (idOrAgentId) => {
            const r = sql
              .exec<{
                id: string;
                child_agent_id: string;
                child_agent_key: string;
                status: string;
                result_json: string | null;
              }>(
                `SELECT * FROM children WHERE id = ?1 OR child_agent_id = ?1 OR child_agent_key = ?1 ORDER BY rowid DESC LIMIT 1`,
                idOrAgentId,
              )
              .toArray()[0];
            return r
              ? {
                  id: r.id,
                  childAgentId: r.child_agent_id,
                  childAgentKey: r.child_agent_key,
                  status: r.status,
                  result: r.result_json ? JSON.parse(r.result_json) : null,
                }
              : null;
          },
        }),
      );
    }

    if (host.env.CODEMODE_SANDBOX && !snap.extension("pi.codemode") && !snap.extension("codemode")) {
      registry.install(
        createCamelRunCodemodeExtension({
          env: host.env,
          instanceName: () => `${host.getConfig().id}:root`,
          models: false,
          globals: buildCodemodeFsGlobals(),
        }),
      );
    }
    if (host.env.CODEMODE_SANDBOX && !snap.extension("camelrun-codemode-attachments")) {
      registry.install(
        createCodemodeAttachmentsExtension({ tenantId: cfg.tenantId, bucket: host.env.MEDIA_BUCKET, store: sqlAttachmentStore(host.ctx.storage.sql) }),
      );
    }

    if (!snap.extension("tool-search")) {
      registry.install(createToolSearchExtension());
    }

    // The web tools' descriptions name their domain lists: a change to those reinstalls the extension too.
    const customFp = JSON.stringify([cfg.tools ?? [], cfg.webTools ?? null]);
    if (customFp !== installedCustomFingerprint || !snap.extension("camelrun-custom-and-web")) {
      registry.install(deps.buildCustomAndWebExtension(cfg));
      installedCustomFingerprint = customFp;
    }

    // Install placeholder MCP extension without eager network discovery (callers like camel-bots
    // upsert agents before activating signed MCP ACLs). Real MCP discovery happens lazily in
    // `ensureMcpExtensionReady()` right before `executeRun` or `respondToInput`.
    if (!snap.extension("camelrun-mcp")) {
      registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
    }
    // Hooks run in install order: fit every tool result's images to the model's limits before
    // camelrun-image-storage moves them to R2.
    if (!snap.extension("fit-images")) {
      registry.install(createFitImagesExtension(createCloudflareImageProcessor(host.env.IMAGES)));
    }
    if (!snap.extension("camelrun-image-storage")) {
      registry.install(createCamelRunImageStorageExtension(cfg.tenantId, requireProductionBinding(host.env, "MEDIA_BUCKET", host.env.MEDIA_BUCKET) ? abuseMeteredBucket(host.env, cfg.tenantId, host.env.MEDIA_BUCKET!) : undefined));
    }
    // Last, so a facade agent's verbatim system prompt keeps the place pi gives `instructions`: after every other section.
    if (!snap.extension("camelrun-system-prompt")) {
      registry.install(systemPromptExtension(() => host.readConfigOrNull()));
    }
  });

  const ensureMcpExtensionReady = Effect.fn("PiExtensions.discoverMcp")(function*(cfg: AgentConfig) {
    const deferByDefault = true;
    const mcpFp = JSON.stringify({ servers: cfg.mcpServers ?? [], deferByDefault });
    if (mcpFp === installedMcpFingerprint) return;
    // Installed MCP tools hold the server, URL, headers and tool lists they were discovered with. When any of those
    // changed, drop them before discovering again: a server that was removed or changed is never called through its
    // earlier tools, and one whose discovery now fails simply has no tools this run (with the run_warning below).
    if (mcpFp !== mcpToolsFingerprint) {
      registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
      mcpToolsFingerprint = mcpFp;
      installedMcpFingerprint = "";
    }
    if ((cfg.mcpServers ?? []).length > 0) {
      let hadDiscoveryError = false;
      const unreachable: Array<{ name: string; error: string }> = [];
      const mcpExt = yield* Effect.promise(() => createCamelRunMcpExtension({
        env: host.env,
        agent: cfg,
        getRunId: () => deps.getOrRehydrateActiveTracker()?.runId ?? "",
        getActor: () => deps.getOrRehydrateActiveTracker()?.actor,
        getOrigin: () => {
          const runId = deps.getOrRehydrateActiveTracker()?.runId;
          return runId ? host.runOrigin?.(runId) : undefined;
        },
        onInputRequired: (ev) => deps.handleInputRequired(ev),
        onInputExpired: (inputId) => deps.handleInputExpired(inputId),
        // A redirect to another origin drops the server's credentials: visible, never silent.
        onCredentialsDropped: (event) => {
          const runId = deps.getOrRehydrateActiveTracker()?.runId ?? null;
          host.recordAndBroadcastEvent(runId, "run_warning", {
            ...(runId ? { runId } : {}),
            code: "mcp_redirect_credentials_dropped",
            servers: [event.server],
            message:
              `MCP server '${event.server}' redirected from ${event.fromOrigin} to ${event.toOrigin}; ` +
              `its credentials (${event.headers.join(", ")}) were not sent there. Set the server's URL to the new endpoint.`,
          });
        },
        onDiscoveryError: (name, error) => {
          hadDiscoveryError = true;
          unreachable.push({ name, error: scrubProviderError(error instanceof Error ? error.message : String(error), 200) });
        },
        deferByDefault,
      }));
      // An unreachable MCP server is never silent. One the agent marks `deferred: false` (its tools are wanted up front)
      // fails the run at its start; a deferred one (the default: its tools load on demand) is a visible run_warning
      // naming it, and discovery is retried on the next run.
      if (unreachable.length > 0) {
        const servers = new Map((cfg.mcpServers ?? []).map((sv) => [sv.name, sv]));
        const required = unreachable.filter((u) => servers.get(u.name)?.deferred === false);
        const describe = (list: typeof unreachable) => list.map((u) => `'${u.name}' (${u.error})`).join(", ");
        if (required.length > 0) {
          return yield* new ProviderError({ code: "mcp_server_unavailable", message: `MCP server${required.length > 1 ? "s" : ""} unreachable: ${describe(required)}` });
        }
        const runId = deps.getActiveRunId();
        host.recordAndBroadcastEvent(runId ?? null, "run_warning", {
          ...(runId ? { runId } : {}),
          code: "mcp_server_unavailable",
          servers: unreachable.map((u) => u.name),
          message: `MCP server${unreachable.length > 1 ? "s" : ""} unreachable, ${unreachable.length > 1 ? "their" : "its"} tools are not available this run: ${describe(unreachable)}`,
        });
      }
      // Another call with a newer server list started while this one was discovering: its tools win.
      if (mcpToolsFingerprint !== mcpFp) return;
      // A failed rediscovery of the same server list keeps the tools found before; any change dropped them above.
      const existingToolsCount =
        registry.snapshot().extension("camelrun-mcp")?.tools?.length ?? 0;
      if (!hadDiscoveryError || (mcpExt.tools?.length ?? 0) > 0 || existingToolsCount === 0) {
        registry.install(mcpExt);
      }
      if (!hadDiscoveryError) {
        installedMcpFingerprint = mcpFp;
      }
    } else {
      registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
      installedMcpFingerprint = mcpFp;
    }
  });

  function resolveEnabledTools(cfg: AgentConfig) {
    return filterEnabledToolEntries(registry.snapshot().tools(), cfg, {
      hasCodemodeSandbox: Boolean(host.env.CODEMODE_SANDBOX),
    });
  }

  return {
    registry,
    resolveEnabledTools,
    ensureExtensionsInstalled,
    ensureMcpExtensionReady,
    reset() {
      installedMcpFingerprint = "";
      mcpToolsFingerprint = "";
      installedCustomFingerprint = "";
    },
  };
}

export class PiExtensions extends Context.Service<PiExtensions, ReturnType<typeof registryService>>()("camelrun/PiExtensions") {
  static layer(deps: RegistryDependencies): Layer.Layer<PiExtensions> {
    return Layer.sync(PiExtensions, () => registryService(deps));
  }
}
