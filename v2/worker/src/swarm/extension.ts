/**
 * Leader-agent builtin tool suite (`builtins: ["swarm"]`):
 * - `map_agents`: fan out one target (existing agent, `{ definition }`, or `{ config }`) over N items with
 *   bounded concurrency (default 25, max 100) and return a compact summary + structured outputs.
 * - `run_agents`: fan out heterogeneous tasks (each with its own specialist `target` + `prompt`/`input`)
 *   with bounded concurrency.
 * - `get_swarm_result`: read the full durable output of a specific swarm item (or paginated slice) by `swarmId`.
 *
 * All three tools are callable both directly by the model and from `codemode` scripts (`callers: ["model", "tools"]`).
 * Every invocation creates a durable Swarm DO (`swarm:<tenantId>:<swarmId>`) backed by the same core engine as
 * `POST /v2/swarms` and workflow `wf.run`/`wf.map`, tracks child spend against the parent run's `spendLimitUsd`,
 * and keeps returned context compact (< 24,000 chars).
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, bool, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import type { AgentConfig, Env } from "../types.ts";
import { validateSwarmCreateInput } from "./batch-engine.ts";
import { projectParentConfig } from "./child-runner.ts";
import {
  SWARM_DEFAULT_CONCURRENCY,
  SWARM_LEADER_MAX_ITEMS,
  SWARM_MAX_CONCURRENCY,
  SWARM_TOOL_MAX_RESPONSE_CHARS,
  SWARM_TOOL_SUMMARY_MAX_CHARS,
  swarmDoName,
  truncateSummary,
  type SwarmBranchMode,
  type SwarmCreateInput,
  type SwarmDetail,
  type SwarmItemInput,
  type SwarmItemRecord,
  type SwarmTarget,
} from "./types.ts";

export interface CamelRunSwarmExtensionOptions {
  env: Env;
  getConfig: () => AgentConfig;
  getRunId?: () => string;
  getRunBudgetUsd?: () => { limitUsd: number; spentUsd: number } | undefined;
  recordSwarmSpendUsd?: (costUsd: number, swarmId: string) => void;
}

interface CompactSwarmItem {
  index: number;
  status: string;
  agentId: string | null;
  runId: string | null;
  output?: unknown;
  summary?: string;
  truncated?: boolean;
  costUsd: number;
  error?: { code: string; message: string };
}

function buildCompactSwarmPayload(
  detail: SwarmDetail,
  allItems: SwarmItemRecord[],
): Record<string, unknown> {
  const formatItems = (summaryLimit: number, includeSummary: boolean, includeOutput: boolean): CompactSwarmItem[] =>
    allItems.map((item) => {
      const entry: CompactSwarmItem = {
        index: item.index,
        status: item.status,
        agentId: item.agentId,
        runId: item.runId,
        costUsd: item.costUsd,
      };
      if (includeOutput && item.output !== null && item.output !== undefined) {
        entry.output = item.output;
      }
      if (includeSummary && item.text) {
        const { summary, truncated } = truncateSummary(item.text, summaryLimit);
        entry.summary = summary;
        if (truncated) entry.truncated = true;
      } else if (!includeSummary && item.text) {
        entry.truncated = true;
      }
      if (item.error) {
        entry.error = item.error;
      }
      return entry;
    });

  const wrap = (results: CompactSwarmItem[], compacted: boolean) => ({
    swarmId: detail.id,
    status: detail.status,
    counts: detail.progress,
    costUsd: detail.costUsd,
    budgetExceeded: detail.budgetExceeded,
    results,
    ...(compacted
      ? {
          compacted: true,
          note: "Outputs were compacted to fit tool context limits; call get_swarm_result({ swarmId, index }) for any item's full text/output.",
        }
      : {
          note: "Call get_swarm_result({ swarmId, index }) to read the full output of any item.",
        }),
  });

  // Step 1: full structured outputs + 400-char summaries.
  let payload = wrap(formatItems(SWARM_TOOL_SUMMARY_MAX_CHARS, true, true), false);
  if (JSON.stringify(payload).length <= SWARM_TOOL_MAX_RESPONSE_CHARS) return payload;

  // Step 2: shorter 120-char summaries while keeping structured outputs.
  payload = wrap(formatItems(120, true, true), true);
  if (JSON.stringify(payload).length <= SWARM_TOOL_MAX_RESPONSE_CHARS) return payload;

  // Step 3: drop text summaries, keep structured outputs + statuses.
  payload = wrap(formatItems(0, false, true), true);
  if (JSON.stringify(payload).length <= SWARM_TOOL_MAX_RESPONSE_CHARS) return payload;

  // Step 4: drop inline structured outputs too so even 500+ large-output items never exceed 24 KiB.
  payload = wrap(formatItems(0, false, false), true);
  if (JSON.stringify(payload).length <= SWARM_TOOL_MAX_RESPONSE_CHARS) return payload;

  // Step 5: slice results list to fit strictly under the limit.
  const minimal = formatItems(0, false, false);
  const kept: CompactSwarmItem[] = [];
  for (const item of minimal) {
    const candidate = wrap([...kept, item], true);
    if (JSON.stringify(candidate).length > SWARM_TOOL_MAX_RESPONSE_CHARS - 256) break;
    kept.push(item);
  }
  return {
    ...wrap(kept, true),
    omittedResults: minimal.length - kept.length,
  };
}

function toToolResult(payload: unknown): ToolExecutionResult {
  const json = JSON.parse(JSON.stringify(payload ?? null)) as JsonValue;
  return {
    output: [{ type: "text", text: JSON.stringify(json) }],
    structuredOutput: json,
  };
}

export function createCamelRunSwarmExtension(options: CamelRunSwarmExtensionOptions): Extension {
  const resolveEffectiveBudget = (requestedBudget: number | undefined): number | undefined => {
    const parentBudget = options.getRunBudgetUsd?.();
    if (!parentBudget || !Number.isFinite(parentBudget.limitUsd) || parentBudget.limitUsd < 0) {
      return requestedBudget;
    }
    const spent = Number.isFinite(parentBudget.spentUsd) && parentBudget.spentUsd > 0 ? parentBudget.spentUsd : 0;
    const remaining = Math.max(0, Number((parentBudget.limitUsd - spent).toFixed(8)));
    if (remaining <= 0) {
      throw apiError(
        "spend_limit_exceeded",
        `Parent run spend limit reached ($${spent.toFixed(6)} spent of $${parentBudget.limitUsd.toFixed(6)} limit); cannot launch swarm`,
      );
    }
    if (requestedBudget !== undefined && Number.isFinite(requestedBudget) && requestedBudget >= 0) {
      return Math.min(requestedBudget, remaining);
    }
    return remaining;
  };

  const fetchAllSwarmItems = async (
    swarmStub: ReturnType<typeof getAgentStub>,
    tenantId: string,
    firstDetail: SwarmDetail,
  ): Promise<SwarmItemRecord[]> => {
    const items = [...firstDetail.items];
    let cursor = firstDetail.nextCursor;
    while (cursor !== null) {
      const next = await swarmStub.getSwarm({ tenantId, includeItems: true, limit: 500, cursor });
      items.push(...next.items);
      cursor = next.nextCursor;
    }
    return items;
  };

  const executeSwarmFromLeader = async (
    input: SwarmCreateInput,
    api: ToolExecutionApi<JsonValue, JsonValue>,
    context: Context,
  ): Promise<ToolExecutionResult> => {
    const cfg = options.getConfig();
    const tenantStub = getTenantStub(options.env, cfg.tenantId);

    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw apiError("invalid_request", "`items` must be a non-empty array");
    }
    if (input.items.length > SWARM_LEADER_MAX_ITEMS) {
      throw apiError(
        "swarm_too_many_items",
        `Leader tool calls support up to ${SWARM_LEADER_MAX_ITEMS} items synchronously (got ${input.items.length}); split into smaller batches or start an async batch via POST /v2/swarms`,
      );
    }
    const effectiveBudget = resolveEffectiveBudget(input.spendLimitUsd ?? input.budgetUsd);
    const runInput: SwarmCreateInput = {
      ...input,
      ...(effectiveBudget !== undefined ? { spendLimitUsd: effectiveBudget } : {}),
      wait: true,
    };
    // Validate everything before registering a swarm index row (no phantom rows on invalid tool args).
    validateSwarmCreateInput(options.env, runInput);

    const runId = options.getRunId?.() || "run";
    const memoId = await api.memo<{ swarmId: string }>(
      "swarm.plan",
      { swarmId: randomId("swm", 8) },
      context,
    );
    const swarmId = memoId.swarmId;
    const idempotencyKey = `leader:${cfg.id}:${runId}:${api.callId}`;

    let entry: { id: string };
    try {
      const reg = await tenantStub.registerSwarm({
        id: swarmId,
        idempotencyKey,
        totalItems: input.items.length,
      });
      entry = reg.entry;
    } catch (err) {
      if (isMissingRpcMethod(err, "registerSwarm")) {
        throw apiError(
          "do_update_pending",
          "Swarm service is rolling out on this Durable Object; retry shortly",
        );
      }
      throw err;
    }

    const swarmStub = getAgentStub(options.env, swarmDoName(cfg.tenantId, entry.id));
    let detail: SwarmDetail | null = null;
    try {
      detail = (await swarmStub.startSwarm({
        swarmId: entry.id,
        tenantId: cfg.tenantId,
        input: {
          ...runInput,
          idempotencyKey,
        },
        parentContext: {
          parentAgentId: cfg.id,
          parentKey: cfg.key,
          parentConfig: projectParentConfig(cfg),
          forbidSelfTarget: true,
        },
      })) as SwarmDetail;
    } finally {
      // Attribute child spend to the parent run even when startSwarm throws or times out partway through.
      let costUsd = detail?.costUsd ?? 0;
      if (detail === null) {
        const partial = await swarmStub
          .getSwarm({ tenantId: cfg.tenantId, includeItems: false })
          .catch(() => null);
        costUsd = partial?.costUsd ?? 0;
      }
      if (costUsd > 0) {
        options.recordSwarmSpendUsd?.(costUsd, entry.id);
      }
    }

    const allItems = await fetchAllSwarmItems(swarmStub, cfg.tenantId, detail);
    const compact = buildCompactSwarmPayload(detail, allItems);
    return toToolResult(compact);
  };

  const mapAgentsParams = obj(
    {
      target: unknown({
        description:
          "Target worker: an existing agent key/id string, `{ definition: 'slug', ...overrides }`, or `{ config: { model?, instructions?, builtins?, ... } }`",
      }),
      items: arr(unknown(), {
        description: `Array of up to ${SWARM_LEADER_MAX_ITEMS} items (strings or \`{ prompt?, input?, metadata?, outputSchema?, spendLimitUsd?, timeoutSeconds? }\`)`,
      }),
      concurrency: opt(
        num({
          description: `Max workers running in parallel (1-${SWARM_MAX_CONCURRENCY}, default ${SWARM_DEFAULT_CONCURRENCY})`,
        }),
      ),
      outputSchema: opt(unknown({ description: "Optional JSON Schema for each worker's structured output" })),
      spendLimitUsd: opt(num({ description: "Optional total spend budget in USD for the whole swarm" })),
      itemSpendLimitUsd: opt(num({ description: "Optional per-worker spend limit in USD" })),
      timeoutSeconds: opt(num({ description: "Optional per-worker timeout in seconds (5-21600)" })),
      branch: opt(str({ description: "Branch policy for shared repos: 'new' (default), 'inherit', or a branch name" })),
      fork: opt(bool({ description: "Fork the parent/source repository per worker" })),
      keepAgents: opt(bool({ description: "Keep ephemeral worker agents after completion (default false)" })),
    },
    { open: true },
  );

  const runAgentsParams = obj(
    {
      tasks: arr(
        obj(
          {
            target: unknown({
              description: "Target worker for this task: agent key/id string, `{ definition }`, or `{ config }`",
            }),
            prompt: opt(str({ description: "Task prompt string" })),
            input: opt(unknown({ description: "Structured input payload (used if prompt is omitted)" })),
            outputSchema: opt(unknown({ description: "Optional JSON Schema for structured output" })),
            spendLimitUsd: opt(num({ description: "Optional per-task spend limit in USD" })),
            timeoutSeconds: opt(num({ description: "Optional per-task timeout in seconds" })),
            branch: opt(str({ description: "Optional branch mode ('new', 'inherit', or branch name)" })),
            fork: opt(bool({ description: "Fork the source repository for this worker" })),
            keepAgent: opt(bool({ description: "Keep ephemeral worker agent after completion" })),
            metadata: opt(unknown({ description: "Optional metadata object attached to the task" })),
          },
          { open: true },
        ),
        { description: `List of up to ${SWARM_LEADER_MAX_ITEMS} heterogeneous agent tasks to run in parallel` },
      ),
      concurrency: opt(
        num({
          description: `Max tasks running in parallel (1-${SWARM_MAX_CONCURRENCY}, default ${SWARM_DEFAULT_CONCURRENCY})`,
        }),
      ),
      spendLimitUsd: opt(num({ description: "Optional total spend budget in USD across all tasks" })),
      timeoutSeconds: opt(num({ description: "Optional default per-task timeout in seconds" })),
      keepAgents: opt(bool({ description: "Keep ephemeral worker agents after completion (default false)" })),
    },
    { open: true },
  );

  const getSwarmResultParams = obj(
    {
      swarmId: str({ description: "Swarm ID returned by map_agents or run_agents" }),
      index: opt(num({ description: "Specific 0-based item index to read in full" })),
      cursor: opt(str({ description: "Pagination cursor (item index offset) when reading multiple items" })),
      limit: opt(num({ description: "Page size (1-50, default 10) when index is omitted" })),
      status: opt(str({ description: "Optional item status filter: pending, running, completed, failed, cancelled, skipped" })),
    },
    { open: true },
  );

  const mapAgentsTool = defineTool({
    name: "map_agents",
    description:
      "Fan out a task across many worker agents (existing agent, ephemeral `{ definition }`, or inline `{ config }`) with bounded concurrency and return compact gathered results. Full outputs are stored durably and readable via `get_swarm_result`.",
    parameters: mapAgentsParams,
    replay: "safe",
    async execute(args, api, context) {
      const items = args.items as Array<SwarmItemInput | string>;
      return executeSwarmFromLeader(
        {
          target: args.target as SwarmTarget,
          items,
          ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
          ...(args.outputSchema && typeof args.outputSchema === "object"
            ? { outputSchema: args.outputSchema as Record<string, unknown> }
            : {}),
          ...(args.spendLimitUsd !== undefined ? { spendLimitUsd: args.spendLimitUsd } : {}),
          ...(args.itemSpendLimitUsd !== undefined ? { itemSpendLimitUsd: args.itemSpendLimitUsd } : {}),
          ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
          ...(args.branch !== undefined ? { branch: args.branch as SwarmBranchMode } : {}),
          ...(args.fork !== undefined ? { fork: args.fork } : {}),
          ...(args.keepAgents !== undefined ? { keepAgents: args.keepAgents } : {}),
        },
        api,
        context,
      );
    },
  });

  const runAgentsTool = defineTool({
    name: "run_agents",
    description:
      "Run a list of heterogeneous tasks across specialist agents or ephemeral definitions in parallel with bounded concurrency and return compact gathered results.",
    parameters: runAgentsParams,
    replay: "safe",
    async execute(args, api, context) {
      const tasks = args.tasks as SwarmItemInput[];
      return executeSwarmFromLeader(
        {
          items: tasks,
          ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
          ...(args.spendLimitUsd !== undefined ? { spendLimitUsd: args.spendLimitUsd } : {}),
          ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
          ...(args.keepAgents !== undefined ? { keepAgents: args.keepAgents } : {}),
        },
        api,
        context,
      );
    },
  });

  const getSwarmResultTool = defineTool({
    name: "get_swarm_result",
    description:
      "Read the full durable result (text, structured output, usage, filesChanged, error) of a swarm item by `swarmId` and `index`, or paginate through swarm items.",
    parameters: getSwarmResultParams,
    async execute(args) {
      const cfg = options.getConfig();
      const tenantStub = getTenantStub(options.env, cfg.tenantId);
      const owned = await tenantStub.getSwarmIndex(args.swarmId);
      if (!owned) {
        throw apiError("swarm_not_found", `Swarm '${args.swarmId}' not found`);
      }
      const swarmStub = getAgentStub(options.env, swarmDoName(cfg.tenantId, args.swarmId));
      if (args.index !== undefined) {
        const item = await swarmStub.getSwarmItem(cfg.tenantId, Math.floor(args.index));
        return toToolResult(item);
      }
      const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 10)));
      const detail = await swarmStub.getSwarm({
        tenantId: cfg.tenantId,
        includeItems: true,
        limit,
        cursor: args.cursor,
        status: args.status,
      });
      return toToolResult(detail);
    },
  });

  return defineExtension({
    name: "camelrun-swarm",
    namespace: {
      name: "swarm",
      description: "Fan out tasks across many worker agents with bounded concurrency (`map_agents`, `run_agents`, `get_swarm_result`).",
    },
    tools: [
      mapAgentsTool as unknown as ToolRegistration,
      runAgentsTool as unknown as ToolRegistration,
      getSwarmResultTool as unknown as ToolRegistration,
    ],
  });
}
