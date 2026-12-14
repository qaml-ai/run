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
import { arr, bool, nullable, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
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
  SWARM_TOOL_MAX_STRUCTURED_CHARS,
  SWARM_TOOL_STRUCTURED_SUMMARY_MAX_CHARS,
  SWARM_TOOL_SUMMARY_MAX_CHARS,
  swarmDoName,
  truncateSummary,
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

export interface CompactSwarmItem {
  collected?: string[];
  index: number;
  status: string;
  agentId?: string | null;
  runId?: string | null;
  output?: unknown;
  summary?: string;
  truncated?: boolean;
  costUsd?: number;
  error?: { code: string; message: string };
}

const swarmErrorSchema = obj({
  code: str(),
  message: str(),
});

const swarmCountsSchema = obj({
  total: num(),
  pending: num(),
  running: num(),
  completed: num(),
  failed: num(),
  cancelled: num(),
  skipped: num(),
});

const compactSwarmItemSchema = obj(
  {
    index: num(),
    collected: opt(arr(str())),
    status: str(),
    agentId: opt(nullable(str())),
    runId: opt(nullable(str())),
    output: opt(unknown()),
    summary: opt(str()),
    truncated: opt(bool()),
    costUsd: opt(num()),
    error: opt(swarmErrorSchema),
  },
  { open: true },
);

/** Shared `structuredOutputSchema` for `map_agents` and `run_agents`. */
export const SWARM_BATCH_OUTPUT_SCHEMA = obj(
  {
    swarmId: str(),
    status: str(),
    counts: swarmCountsSchema,
    costUsd: num(),
    budgetExceeded: bool(),
    results: arr(compactSwarmItemSchema),
    compacted: opt(bool()),
    omittedResults: opt(num()),
    note: opt(str()),
  },
  { open: true },
);

const swarmItemRecordSchema = obj(
  {
    index: num(),
    collected: opt(arr(str())),
    status: str(),
    agentId: nullable(str()),
    runId: nullable(str()),
    text: nullable(str()),
    output: opt(unknown()),
    summary: nullable(str()),
    costUsd: num(),
    error: nullable(swarmErrorSchema),
  },
  { open: true },
);

const swarmPageOutputSchema = obj(
  {
    id: str(),
    status: str(),
    progress: swarmCountsSchema,
    costUsd: num(),
    budgetExceeded: bool(),
    items: arr(swarmItemRecordSchema),
    nextCursor: nullable(str()),
  },
  { open: true },
);

/** `structuredOutputSchema` for `get_swarm_result` (single item when `index` is set, or paginated page). */
export const SWARM_GET_RESULT_OUTPUT_SCHEMA = union([swarmItemRecordSchema, swarmPageOutputSchema]);

export function buildCompactSwarmPayload(
  detail: SwarmDetail,
  allItems: SwarmItemRecord[],
  maxChars = SWARM_TOOL_MAX_RESPONSE_CHARS,
): Record<string, unknown> {
  const summaryDefault =
    maxChars > SWARM_TOOL_MAX_RESPONSE_CHARS
      ? SWARM_TOOL_STRUCTURED_SUMMARY_MAX_CHARS
      : SWARM_TOOL_SUMMARY_MAX_CHARS;

  const formatItems = (opts: {
    summaryLimit: number;
    includeSummary: boolean;
    includeOutput: boolean;
    includeMetadata: boolean;
  }): { results: CompactSwarmItem[]; outputCompacted: boolean } => {
    let outputCompacted = false;
    const results = allItems.map((item) => {
      const hasOutput = item.output !== null && item.output !== undefined;
      const entry: CompactSwarmItem = {
        index: item.index,
        status: item.status,
        ...(opts.includeMetadata
          ? { agentId: item.agentId, runId: item.runId, costUsd: item.costUsd }
          : {}),
      };
      if (item.collected !== undefined) entry.collected = item.collected;
      if (hasOutput) {
        if (opts.includeOutput) {
          entry.output = item.output;
        } else {
          entry.truncated = true;
          outputCompacted = true;
        }
      }
      // Avoid duplicating `item.text` as `summary` when structured `output` is already included;
      // for text-only workers (no structured output), include `summary` when allowed.
      if (!hasOutput || !opts.includeOutput) {
        if (opts.includeSummary && item.text) {
          const { summary, truncated } = truncateSummary(item.text, opts.summaryLimit);
          entry.summary = summary;
          if (truncated) {
            entry.truncated = true;
            outputCompacted = true;
          }
        } else if (!opts.includeSummary && item.text && !hasOutput) {
          entry.truncated = true;
          outputCompacted = true;
        }
      }
      if (item.error) {
        entry.error = item.error;
      }
      return entry;
    });
    return { results, outputCompacted };
  };

  const wrap = (results: CompactSwarmItem[], compacted: boolean, omittedResults?: number) => ({
    swarmId: detail.id,
    status: detail.status,
    counts: detail.progress,
    costUsd: detail.costUsd,
    budgetExceeded: detail.budgetExceeded,
    results,
    ...(compacted ? { compacted: true } : {}),
    ...(omittedResults !== undefined ? { omittedResults } : {}),
    ...(compacted || omittedResults !== undefined
      ? {
          note: "Outputs were compacted to fit limits; call get_swarm_result({ swarmId, index }) or get_swarm_result({ swarmId, cursor, limit }) for full item outputs.",
        }
      : {}),
  });

  // Step 1: full structured outputs + summaries for text-only items + per-item metadata.
  let formatted = formatItems({
    summaryLimit: summaryDefault,
    includeSummary: true,
    includeOutput: true,
    includeMetadata: true,
  });
  let payload = wrap(formatted.results, formatted.outputCompacted);
  if (JSON.stringify(payload).length <= maxChars) return payload;

  // Step 2: shorter 120-char summaries for text-only items while keeping structured outputs + metadata.
  formatted = formatItems({
    summaryLimit: 120,
    includeSummary: true,
    includeOutput: true,
    includeMetadata: true,
  });
  payload = wrap(formatted.results, formatted.outputCompacted);
  if (JSON.stringify(payload).length <= maxChars) return payload;

  // Step 3: drop text summaries, keep structured outputs + metadata.
  formatted = formatItems({
    summaryLimit: 0,
    includeSummary: false,
    includeOutput: true,
    includeMetadata: true,
  });
  payload = wrap(formatted.results, formatted.outputCompacted);
  if (JSON.stringify(payload).length <= maxChars) return payload;

  // Step 4: drop ephemeral per-item metadata (agentId/runId/costUsd) before dropping structured outputs.
  // For N=100 structured items (~150 B each), this saves ~10 KB and fits all 100 `.output` objects under 24 KB.
  formatted = formatItems({
    summaryLimit: 0,
    includeSummary: false,
    includeOutput: true,
    includeMetadata: false,
  });
  payload = wrap(formatted.results, formatted.outputCompacted);
  if (JSON.stringify(payload).length <= maxChars) return payload;

  // Step 5: drop inline structured outputs too so even 250 large-output items stay under maxChars.
  formatted = formatItems({
    summaryLimit: 0,
    includeSummary: false,
    includeOutput: false,
    includeMetadata: false,
  });
  payload = wrap(formatted.results, true);
  if (JSON.stringify(payload).length <= maxChars) return payload;

  // Step 6: slice results list to fit strictly under the limit.
  const minimal = formatted.results;
  const kept: CompactSwarmItem[] = [];
  for (const item of minimal) {
    const candidate = wrap([...kept, item], true, minimal.length - (kept.length + 1));
    if (JSON.stringify(candidate).length > maxChars - 128) break;
    kept.push(item);
  }
  return wrap(kept, true, minimal.length - kept.length);
}

/**
 * Bound a paginated `SwarmDetail` page to `maxChars` by trimming trailing items and advancing `nextCursor`
 * so the returned JSON is always valid and strictly bounded.
 */
function boundSwarmPage(detail: SwarmDetail, maxChars: number): SwarmDetail {
  if (JSON.stringify(detail).length <= maxChars) return detail;
  const kept: SwarmItemRecord[] = [];
  for (let i = 0; i < detail.items.length; i++) {
    const item = detail.items[i]!;
    const nextCursor = i + 1 < detail.items.length ? String(detail.items[i + 1]!.index) : detail.nextCursor;
    const candidate: SwarmDetail = { ...detail, items: [...kept, item], nextCursor };
    if (kept.length > 0 && JSON.stringify(candidate).length > maxChars) {
      return { ...detail, items: kept, nextCursor: String(item.index) };
    }
    kept.push(item);
  }
  return { ...detail, items: kept };
}

function toToolResult(modelPayload: unknown, structuredPayload: unknown = modelPayload): ToolExecutionResult {
  const modelJson = JSON.parse(JSON.stringify(modelPayload ?? null)) as JsonValue;
  const structuredJson =
    structuredPayload === modelPayload
      ? modelJson
      : (JSON.parse(JSON.stringify(structuredPayload ?? null)) as JsonValue);
  return {
    output: [{ type: "text", text: JSON.stringify(modelJson) }],
    structuredOutput: structuredJson,
  };
}

const workspaceParams = {
  fork: opt(bool({ description: "Fork the source repository for each worker" })),
  branch: opt(str({ description: "'new' (default, separate child branch), 'inherit' / 'shared' (host branch), 'none' (skip host repo inheritance), or 'refs/heads/sub/...'." })),
  collect: opt(arr(str(), { description: "Child-relative paths or globs to copy to the host branch after success." })),
  collectTo: opt(str({ description: "Host directory for matches (default collected/<child>, '.' for root)." })),
};

function workspaceOptions({ branch, fork, collect, collectTo }: Pick<SwarmItemInput, "branch" | "fork" | "collect" | "collectTo">) {
  return {
    ...(branch !== undefined ? { branch } : {}),
    ...(fork !== undefined ? { fork } : {}),
    ...(collect !== undefined ? { collect } : {}),
    ...(collectTo !== undefined ? { collectTo } : {}),
  };
}

const mapAgentsParams = obj(
  {
    target: unknown({
      description:
        "Target worker: an existing agent key/id string, `{ definition: 'slug', ...overrides }`, or `{ config: { model?, instructions?, builtins?, ... } }`",
    }),
    items: arr(unknown(), {
      description: `Array of up to ${SWARM_LEADER_MAX_ITEMS} items (strings or \`{ prompt?, input?, metadata?, outputSchema?, spendLimitUsd?, timeoutSeconds?, branch?, collect?, collectTo? }\`)`,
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
    ...workspaceParams,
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
          ...workspaceParams,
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
    ...workspaceParams,
    timeoutSeconds: opt(num({ description: "Optional default per-task timeout in seconds" })),
    keepAgents: opt(bool({ description: "Keep ephemeral worker agents after completion (default false)" })),
  },
  { open: true },
);

const getSwarmResultParams = obj(
  {
    swarmId: str({ description: "Swarm ID returned by map_agents or run_agents" }),
    index: opt(num({ description: "Specific 0-based item index to read in full" })),
    cursor: opt(
      union([str(), num()], {
        description: "Pagination cursor (0-based item index offset as string or number) when reading multiple items",
      }),
    ),
    limit: opt(num({ description: `Page size (1-${SWARM_LEADER_MAX_ITEMS}, default 10) when index is omitted` })),
    status: opt(str({ description: "Optional item status filter: pending, running, completed, failed, cancelled, skipped" })),
  },
  { open: true },
);

export const MAP_AGENTS_PARAMETERS = mapAgentsParams;
export const RUN_AGENTS_PARAMETERS = runAgentsParams;
export const GET_SWARM_RESULT_PARAMETERS = getSwarmResultParams;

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
    // The batch validator normalizes defaults and item overrides and checks their effective branch/fork.
    const validated = validateSwarmCreateInput(options.env, runInput);
    if (validated.hasCollect && !cfg.repoId) {
      throw apiError("collect_no_host_repo", "Cannot collect files: host agent has no repository");
    }

    if (validated.collect !== undefined) runInput.collect = validated.collect;
    if (validated.collectTo !== undefined) runInput.collectTo = validated.collectTo;
    runInput.items = input.items.map((item, index) => {
      if (typeof item === "string") return item;
      const { collect, collectTo } = validated.normalizedItems[index]!;
      return {
        ...item,
        ...(collect !== undefined ? { collect } : {}),
        ...(collectTo !== undefined ? { collectTo } : {}),
      };
    });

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
    const modelCompact = buildCompactSwarmPayload(detail, allItems, SWARM_TOOL_MAX_RESPONSE_CHARS);
    const structuredCompact = buildCompactSwarmPayload(detail, allItems, SWARM_TOOL_MAX_STRUCTURED_CHARS);
    return toToolResult(modelCompact, structuredCompact);
  };

  const mapAgentsTool = defineTool({
    name: "map_agents",
    description:
      "Fan out a task across many worker agents (existing agent, `{ definition }`, or `{ config }`) with bounded concurrency. New workers inherit the host repo by default (branch: 'none' opts out). Use collect and optional collectTo to copy files back. Returns gathered items in `results` (structured outputs inline in `results[i].output`; in codemode up to 256 KB inline). Call `get_swarm_result` only if `compacted` or `omittedResults` is set or full raw text is needed.",
    parameters: mapAgentsParams,
    structuredOutputSchema: SWARM_BATCH_OUTPUT_SCHEMA,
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
          ...workspaceOptions(args),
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
      "Run heterogeneous tasks across specialist agents or ephemeral definitions in parallel with bounded concurrency. New workers inherit the host repo by default (branch: 'none' opts out). Use collect and optional collectTo to copy files back. Returns gathered items in `results` (structured outputs inline in `results[i].output`). Call `get_swarm_result` only if `compacted` or `omittedResults` is set.",
    parameters: runAgentsParams,
    structuredOutputSchema: SWARM_BATCH_OUTPUT_SCHEMA,
    replay: "safe",
    async execute(args, api, context) {
      const tasks = args.tasks as SwarmItemInput[];
      return executeSwarmFromLeader(
        {
          items: tasks,
          ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
          ...(args.spendLimitUsd !== undefined ? { spendLimitUsd: args.spendLimitUsd } : {}),
          ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
          ...workspaceOptions(args),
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
      "Read the full durable result of a swarm item by `swarmId` and `index`, or paginate through swarm items (`cursor`, `limit`).",
    parameters: getSwarmResultParams,
    structuredOutputSchema: SWARM_GET_RESULT_OUTPUT_SCHEMA,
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
      const limit = Math.max(1, Math.min(SWARM_LEADER_MAX_ITEMS, Math.floor(args.limit ?? 10)));
      const detail = await swarmStub.getSwarm({
        tenantId: cfg.tenantId,
        includeItems: true,
        limit,
        cursor: args.cursor !== undefined ? String(args.cursor) : undefined,
        status: args.status,
      });
      return toToolResult(
        boundSwarmPage(detail, SWARM_TOOL_MAX_RESPONSE_CHARS),
        boundSwarmPage(detail, SWARM_TOOL_MAX_STRUCTURED_CHARS),
      );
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
