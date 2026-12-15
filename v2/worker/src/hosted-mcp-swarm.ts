/**
 * Hosted MCP's swarms and task control (`fan_out`, `task_result`, `task_item`, `task_cancel`, `cancel_all`, and
 * `task_status` on `swarm:<id>` handles): a thin adapter over the core in swarm/service.ts, swarm/batch-engine.ts,
 * lib/fan-out.ts and task-control.ts, kept apart from hosted-mcp.ts so that file only wires it in.
 *
 * Waits follow run-poll.ts: no call blocks longer than `MAX_WAIT_SECONDS`, and a swarm still running at the deadline is
 * a normal result with where to poll next. A swarm's cursor is its completion sequence (items in the order they
 * settled, swarm/batch-engine.ts `getSwarmCompletions`), so polls resume exactly where the last one stopped.
 */
import type { RawRegister } from "./lib/hosted-tool.ts";
import * as z from "zod";
import type { AgentDO } from "./agent-do.ts";
import { getAgentStub } from "./agent/shared.ts";
import {
  FAN_OUT_DEFAULT_BUDGET_USD, FAN_OUT_DEFAULT_CONCURRENCY, FAN_OUT_DEFAULT_PRESET, FAN_OUT_MAX_BUDGET_USD, FAN_OUT_MAX_ITEMS,
  FAN_OUT_PRESETS, fanOutSwarmInput, ITEM_PLACEHOLDER,
} from "./lib/fan-out.ts";
import { normalizeTaskNotify } from "./lib/task-notify.ts";
import { DeadlineError, withTimeout } from "./lib/reliable.ts";
import { boundRunReply, MAX_RUN_REPLY_BYTES, MAX_WAIT_SECONDS, parseTaskId, resolveWaitMs, RUN_REPLY_REST, waitSecondsSchema } from "./run-poll.ts";
import { cancelWorkflowTask, followWorkflowTask } from "./hosted-mcp-workflows.ts";
import { callSwarmRpc, cancelSwarmFor, createSwarm, readSwarmItemWithDiff, swarmStubFor } from "./swarm/service.ts";
import {
  SWARM_MAX_CONCURRENCY,
  SWARM_MAX_ITEM_TIMEOUT_SECONDS,
  SWARM_MIN_ITEM_TIMEOUT_SECONDS,
  type SwarmSummary,
} from "./swarm/types.ts";
import { cancelAllTasks } from "./task-control.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type AuthContext, type Env, type RpcStub } from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/** Between reads of a swarm while waiting (each read is one Durable Object call). */
const SWARM_POLL_MS = 2_000;
/** A read during a wait may take this much past the deadline (45 + 2 s, well under Codex's 60 s). */
const READ_GRACE_MS = 2_000;
/** A swarm still going after a poll that did not wait: come back in this long. */
const SWARM_IDLE_POLL_SECONDS = 10;
/** Settled items per task_status poll, and per task_result page by default (max 200). */
const SWARM_FEED_LIMIT = 50;
const RESULT_DEFAULT_LIMIT = 50;
const RESULT_MAX_LIMIT = 200;

/** The server instructions' line about swarms and task control (appended to hosted-mcp.ts's). */
export const SWARM_MCP_INSTRUCTIONS =
  `- Parallel work: fan_out({ prompt: "... ${ITEM_PLACEHOLDER} ...", items, repo?, branch?, collect?, collectTo?, budgetUsd }) runs one cloud worker per item (at most ${FAN_OUT_MAX_ITEMS}, ${FAN_OUT_DEFAULT_CONCURRENCY} at a time by default, $${FAN_OUT_DEFAULT_BUDGET_USD} budget by default) and returns taskId swarm:<id>. Pass repo ("repo_*", GitHub "owner/name", or { id?, github?, ref?, credential? }; requires repo:read) to give each worker its own shallow fork mounted at /workspace (no .git or credentials; push a local folder first with camelrun repo push). For collected paths use a definition with shared repoId and repo:write. Top-level repo forks reject collect. Workers use preset ${FAN_OUT_DEFAULT_PRESET} by default (bash and files in its sandbox plus web tools); camelrun/research is web-only and camelrun/plain has no tools. Poll task_status({ taskId, cursor }) for progress and newly finished items, then task_result({ taskId }) for the table (including branch & diffStat when repo is set) and task_item({ taskId, index, includeDiff?, diffMaxBytes? }) for one item's output and bounded diff (40 KB max). task_cancel({ taskId }) stops one task; cancel_all({ confirm: true }) stops everything running on the account.`;

export interface McpExtraLike {
  signal: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?(notification: Record<string, unknown>): Promise<void>;
}

export interface SwarmToolDeps {
  env: Env;
  auth: AuthContext;
  tenantStub: TenantStub;
  publicOrigin: string;
  register: RawRegister<McpExtraLike>;
  /** hosted-mcp.ts's run poll (as task_status on run: handles): the run's summary, task handle and cursor. */
  pollRunTask: (handle: { agentKey: string; runId: string }, waitMs: number, cursor: number | undefined, extra: McpExtraLike) => Promise<Record<string, unknown>>;
}

const taskIdParam = z.string().min(1).max(300);
const isTerminal = (status: string) => status === "completed" || status === "failed" || status === "cancelled";
/** `state` as task handles report it (the scope's names): a swarm that finished is `done`, whatever its items did. */
const swarmState = (status: SwarmSummary["status"]) => (status === "completed" ? "done" : status);

function swarmProgress(summary: SwarmSummary) {
  const p = summary.progress;
  return {
    done: p.completed + p.failed + p.cancelled + p.skipped,
    total: p.total,
    completed: p.completed,
    failed: p.failed,
    cancelled: p.cancelled,
    skipped: p.skipped,
    running: p.running,
    pending: p.pending,
    costUsd: summary.costUsd,
  };
}

function swarmView(summary: SwarmSummary) {
  return {
    taskId: `swarm:${summary.id}`,
    kind: "swarm" as const,
    swarmId: summary.id,
    status: summary.status,
    ...(summary.phase ? { phase: summary.phase } : {}),
    ...(summary.repo ? { repo: summary.repo } : {}),
    state: swarmState(summary.status),
    progress: swarmProgress(summary),
    budgetUsd: summary.spendLimitUsd,
    ...(summary.itemSpendLimitUsd !== null ? { itemBudgetUsd: summary.itemSpendLimitUsd } : {}),
    ...(summary.budgetExceeded ? { budgetExceeded: true } : {}),
    ...(summary.error ? { error: summary.error } : {}),
  };
}

/** A progress heartbeat while a call waits, when the client asked for them (`_meta.progressToken`). */
export function sendProgress(extra: McpExtraLike, progress: number, message: string): void {
  const token = extra._meta?.progressToken;
  if (token === undefined || !extra.sendNotification) return;
  void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress, message } }).catch(() => {});
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(() => { signal.removeEventListener("abort", done); resolve(); }, ms);
  const done = () => { clearTimeout(timer); resolve(); };
  signal.addEventListener("abort", done, { once: true });
});

/**
 * task_status (and fan_out's optional wait) on a swarm: waits up to `waitMs` (already capped) for it to settle, then
 * reports progress and, given `cursor`, the items settled since it (compact) with the next cursor. A swarm still
 * running at the deadline is a normal result with `nextPollSeconds` and a hint.
 */
export async function followSwarmTask(
  env: Env, tenantId: string, swarmId: string, waitMs: number, cursor: number | undefined, extra: McpExtraLike, oauth = false,
): Promise<Record<string, unknown>> {
  const stub: RpcStub<AgentDO> = await swarmStubFor(env, tenantId, swarmId);
  const read = () => callSwarmRpc("getSwarmCompletions", () =>
    stub.getSwarmCompletions({ tenantId, ...(cursor !== undefined ? { after: cursor } : {}), limit: SWARM_FEED_LIMIT }));
  const deadline = Date.now() + waitMs;
  let notified = 0;
  let page = await read();
  // Waits end when the swarm settles, at the deadline, on cancel, or as soon as a full page of new items is ready.
  while (!isTerminal(page.summary.status) && !(cursor !== undefined && page.more) && Date.now() < deadline && !extra.signal.aborted) {
    const p = swarmProgress(page.summary);
    sendProgress(extra, ++notified, `${p.done}/${p.total} items done` + (oauth ? "" : `, $${p.costUsd.toFixed(4)}`));
    await sleep(Math.min(SWARM_POLL_MS, Math.max(0, deadline - Date.now())), extra.signal);
    if (extra.signal.aborted) break;
    // A slow read near the deadline keeps the last page rather than overshooting the wait cap.
    const last = page;
    page = await withTimeout(read, Math.max(1_000, deadline - Date.now() + READ_GRACE_MS), "swarm poll").catch((err: unknown) => {
      if (err instanceof DeadlineError) return last;
      throw err;
    });
  }
  const running = !isTerminal(page.summary.status);
  // cursor, moreItems, nextPollSeconds and hint come before newItems, so a client that cuts the reply keeps them. Size:
  // at most SWARM_FEED_LIMIT (50) items of a 200-character summary and a 300-character error each (batch-engine.ts
  // compactItem), about 650 bytes pretty-printed for ASCII text, so about 33 KB, under run-poll.ts MAX_RUN_REPLY_BYTES
  // (40 KB); multibyte text can make it larger, which is why the polling fields come first.
  return {
    ...swarmView(page.summary),
    cursor: page.cursor,
    ...(page.more ? { moreItems: true } : {}),
    ...(running
      ? {
          nextPollSeconds: page.more || waitMs > 0 ? 0 : SWARM_IDLE_POLL_SECONDS,
          hint: `Still running. Call task_status { taskId, cursor } (waitSeconds up to ${MAX_WAIT_SECONDS}) to keep waiting; each call returns within ${MAX_WAIT_SECONDS} s.`,
        }
      : {
          hint: page.more
            ? "Finished. More newly settled items wait: call task_status with the new cursor, or task_result { taskId } for the whole table."
            : "Finished. task_result { taskId } pages the table (index, status, summary, cost); task_item { taskId, index } reads one item (bounded to 40 KB).",
        }),
    ...(cursor !== undefined ? { newItems: page.items } : {}),
  };
}

export function registerSwarmTools(d: SwarmToolDeps): void {
  const tenantId = d.auth.tenantId;
  const readAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const presets = Object.values(FAN_OUT_PRESETS).map((p) => `${p.slug} (${p.description})`).join("; ");

  d.register("fan_out", "Fan out work to parallel cloud workers",
    `Run one prompt over a list of items with parallel cloud workers (a swarm; see run_workflow for steps): each item gets its own worker, and its prompt is the template with ${ITEM_PLACEHOLDER} replaced by the item (or the item appended after a blank line when the template has no ${ITEM_PLACEHOLDER}). ` +
    `At most ${FAN_OUT_MAX_ITEMS} items per call (split longer lists over several calls). Returns at once (or after waitSeconds, at most ${MAX_WAIT_SECONDS}) with taskId swarm:<id> and progress; poll task_status { taskId, cursor }, then task_result { taskId }. ` +
    `Use branch to select a worker branch. With a shared definition repoId and repo:write, collect copies matching files to the default branch under collectTo or collected/<child>. Top-level repo forks reject collect (collect_cross_lineage_unsupported). ` +
    `Workers: preset, one of ${presets}; or a definition of yours. model overrides the model. ` +
    `budgetUsd caps the whole swarm's spend (default $${FAN_OUT_DEFAULT_BUDGET_USD}, at most $${FAN_OUT_MAX_BUDGET_USD}): new workers stop starting once it is spent. concurrency defaults to ${FAN_OUT_DEFAULT_CONCURRENCY}. Results are kept 30 days.`,
    {
      prompt: z.string().min(1).max(100_000).describe(`Prompt template; ${ITEM_PLACEHOLDER} is replaced by each item (a string as is, anything else as JSON)`),
      items: z.array(z.unknown()).min(1).max(FAN_OUT_MAX_ITEMS).optional().describe(`The items, one worker each (1-${FAN_OUT_MAX_ITEMS})`),
      inputs: z.array(z.unknown()).min(1).max(FAN_OUT_MAX_ITEMS).optional().describe("Alias for items"),
      preset: z.string().min(1).optional().describe(`Worker preset (default ${FAN_OUT_DEFAULT_PRESET}, which can run commands; camelrun/research for web-only lookups; camelrun/plain for no tools)`),
      definition: z.string().min(1).optional().describe("Worker definition slug (replaces preset)"),
      model: z.string().min(1).optional().describe("Model ID from list_models (default: the preset's or definition's, else the account default; $1 starter credit covers azure/gpt-6-luna)"),
      branch: z.string().optional().describe("Default 'new' creates a worker branch. 'inherit' / 'shared' reuses the source branch, 'none' skips inheritance, or name a ref under refs/heads/sub/."),
      collect: z.array(z.string()).optional().describe("Worker-relative paths or globs to copy back by blob hash within one repository lineage. Requires repo:read and repo:write."),
      collectTo: z.string().optional().describe("Destination directory relative to the host branch root (default collected/<child>, '.' for root). Requires nonempty collect."),
      repo: z.union([
        z.string().min(1),
        z.strictObject({
          id: z.string().min(1).optional().describe("Existing camelFS repository id (repo_*)"),
          github: z.string().min(1).optional().describe("GitHub owner/name or URL (public or private with a stored credential)"),
          ref: z.string().min(1).optional().describe("Branch, tag, or commit ref to snapshot"),
          credential: z.string().min(1).optional().describe("Stored credential key for private GitHub import"),
        }),
      ]).optional().describe("Repository to mount at /workspace on each worker's own shallow fork: a camelFS repo id (repo_*), GitHub owner/name, or { id?, github?, ref?, credential? }. Requires repo:read; item edits return as branch + diff."),
      concurrency: z.number().int().min(1).max(SWARM_MAX_CONCURRENCY).optional()
        .describe(`Workers running at once (default ${FAN_OUT_DEFAULT_CONCURRENCY}, max ${SWARM_MAX_CONCURRENCY})`),
      budgetUsd: z.number().positive().max(FAN_OUT_MAX_BUDGET_USD).optional()
        .describe(`Spend limit of the whole swarm in USD (default ${FAN_OUT_DEFAULT_BUDGET_USD}, at most ${FAN_OUT_MAX_BUDGET_USD})`),
      itemBudgetUsd: z.number().positive().max(FAN_OUT_MAX_BUDGET_USD).optional().describe("Spend limit of each worker in USD (at most budgetUsd)"),
      timeoutSeconds: z.number().int().min(SWARM_MIN_ITEM_TIMEOUT_SECONDS).max(SWARM_MAX_ITEM_TIMEOUT_SECONDS).optional()
        .describe(`Per-worker timeout in seconds (${SWARM_MIN_ITEM_TIMEOUT_SECONDS}-${SWARM_MAX_ITEM_TIMEOUT_SECONDS}, default 3600)`),
      outputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema for each worker answer"),
      notify: z.strictObject({ webhook: z.string().url() }).optional()
        .describe("Completion notification: one signed POST (task.completed, task.failed or task.cancelled) to this https URL when the swarm settles; the receiver verifies X-CamelRun-Signature with the account's notify secret (a person reads it from GET /v2/webhooks/notify-secret)"),
      requestId: z.string().min(1).max(120).optional().describe("Reuse to retry the same swarm"),
      wait: z.boolean().optional().describe(`Wait up to ${MAX_WAIT_SECONDS} s for the swarm to finish (same as waitSeconds: ${MAX_WAIT_SECONDS})`),
      waitSeconds: waitSecondsSchema.optional().describe(`Seconds to wait for the swarm to finish before returning (0-${MAX_WAIT_SECONDS}, default 0); it keeps running either way`),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (args, extra) => {
      // Validated here as well as in the core, so a bad URL is refused before anything else is looked at.
      if (args.notify) normalizeTaskNotify(d.env, args.notify);
      const { input, budgetUsd, concurrency, preset } = fanOutSwarmInput(args);
      const { swarm, created } = await createSwarm(d.env, d.auth, input, { publicOrigin: d.publicOrigin });
      const followed = await followSwarmTask(d.env, tenantId, swarm.id,
        resolveWaitMs({ wait: args.wait, waitSeconds: args.waitSeconds }, 0), 0, extra, d.auth.kind === "oauth");
      return {
        ...followed,
        concurrency: swarm.concurrency ?? concurrency,
        budgetUsd: swarm.spendLimitUsd ?? budgetUsd,
        ...(preset ? { preset } : { definition: args.definition }),
        ...(args.notify ? { notify: "webhook" } : {}),
        ...(created ? {} : { retried: true }),
      };
    },
    { scope: "agent:run" });

  d.register("task_result", "Task result",
    `A task's result by taskId. For swarm:<id> (fan_out), a page of its table: index, status, a summary of up to 400 characters and the cost of each item, collected paths when collect was used, with nextCursor (an item index) while more remain; task_item { taskId, index } reads one item (bounded to 40 KB). For run:<agentKey>:<runId>, the run's reply, structured output, usage and status (as get_run).`,
    {
      taskId: taskIdParam.describe("Task handle: swarm:, run: or workflow:"),
      cursor: z.number().int().min(0).optional().describe("Swarm item index (previous nextCursor)"),
      limit: z.number().int().min(1).max(RESULT_MAX_LIMIT).optional().describe(`Swarms: items per page (default ${RESULT_DEFAULT_LIMIT}, max ${RESULT_MAX_LIMIT})`),
      status: z.enum(["pending", "running", "completed", "failed", "cancelled", "skipped"]).optional().describe("Swarms: only items with this status"),
    }, readAnn,
    async ({ taskId, cursor, limit, status }, extra) => {
      const handle = parseTaskId(taskId);
      if (handle.kind === "run") return d.pollRunTask(handle, 0, undefined, extra);
      if (handle.kind === "workflow") return followWorkflowTask(d.env, d.tenantStub, handle, 0, undefined);
      const stub = await swarmStubFor(d.env, tenantId, handle.swarmId);
      const page = await callSwarmRpc("getSwarmTable", () =>
        stub.getSwarmTable({ tenantId, ...(cursor !== undefined ? { cursor } : {}), limit: limit ?? RESULT_DEFAULT_LIMIT, ...(status ? { status } : {}) }));
      return { ...swarmView(page.summary), nextCursor: page.nextCursor, items: page.items };
    },
    { scope: "agent:read" });

  d.register("task_item", "Task item",
    "Read one item of a swarm (fan_out): its text, structured output, collected paths when collect was used, files changed (at most 50 paths, caches omitted and counted in filesChangedCount/filesChangedHidden), repoId, branch, forkCommit, headCommit, diffStat, skipped, optional unified diff (requires repo:read; default on up to 16 KB, max 32 KB), usage, cost, error and worker ids. Replies stay under 40 KB of JSON with taskId, index and status first; truncated names any shortened fields and where to read the full item.",
    {
      taskId: taskIdParam.describe("Task handle: swarm:<id>"),
      index: z.number().int().min(0).describe("Zero-based fan_out index"),
      includeDiff: z.boolean().optional().describe("Unified diff (default with repo:read, true without it returns 403)"),
      diffMaxBytes: z.number().int().min(0).max(32_768).optional().describe("Maximum unified diff bytes to inline (default 16384, max 32768)"),
    }, readAnn,
    async ({ taskId, index, includeDiff, diffMaxBytes }) => {
      const handle = parseTaskId(taskId);
      if (handle.kind !== "swarm") throw new ApiError(400, "invalid_task_id", "task_item takes a swarm:<id> handle; for a run use task_result or get_run");
      const item = await readSwarmItemWithDiff(d.env, d.auth, handle.swarmId, index, {
        includeDiff,
        diffMaxBytes,
        surface: "mcp",
      });
      const itemRest = `GET /v2/swarms/${handle.swarmId}/items/${index} returns the full item`;
      const itemDiffRest = `GET /v2/swarms/${handle.swarmId}/items/${index}?includeDiff=true or repos tools with repoId return the full diff`;
      return boundRunReply(
        { taskId: taskId.trim(), ...item },
        MAX_RUN_REPLY_BYTES,
        undefined,
        {
          ...RUN_REPLY_REST,
          text: itemRest,
          output: itemRest,
          metadata: itemRest,
          collected: itemRest,
          summary: itemRest,
          diff: itemDiffRest,
          filesChanged: "at most 50 paths are listed anywhere; filesChangedCount and filesChangedHidden count the rest",
        },
      );
    },
    { scope: "agent:read", skipCap: true });

  d.register("task_cancel", "Cancel a task",
    "Stop one task by taskId. swarm:<id>: cancels the swarm (no new workers; running workers are aborted; finished items are kept). run:<agentKey>:<runId>: cancels that run (aborts it if running, drops it if queued). A task already finished is reported, not an error.",
    { taskId: taskIdParam.describe("Task handle: swarm:, run: or workflow:") },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ taskId }) => {
      const handle = parseTaskId(taskId);
      if (handle.kind === "workflow") return cancelWorkflowTask(d.env, d.tenantStub, handle);
      if (handle.kind === "swarm") {
        const summary = await cancelSwarmFor(d.env, tenantId, handle.swarmId);
        return { ...swarmView(summary), cancelled: summary.status === "cancelled" };
      }
      const entry = await d.tenantStub.resolveAgent(handle.agentKey);
      if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${handle.agentKey}' not found`);
      const stub = getAgentStub(d.env, entry.id);
      try {
        const run = await stub.cancelRun(handle.runId);
        return { taskId: taskId.trim(), kind: "run", runId: run.id, status: run.status, cancelled: run.status === "cancelled" };
      } catch (err) {
        if (extractApiError(err)?.code !== "run_changed") throw err;
        const run = await stub.getRun(handle.runId);
        return { taskId: taskId.trim(), kind: "run", runId: run.id, status: run.status, cancelled: false, note: `The run had already ${run.status === "completed" ? "completed" : "ended"}; nothing to cancel.` };
      }
    },
    { scope: "agent:run" });

  d.register("cancel_all", "Cancel all tasks",
    "Kill switch: cancel every running swarm and open workflow, and abort every running or queued run on this account (all agents, not only tasks started here). Runs paused for input, schedules and voice calls are left alone. Requires confirm: true. Returns what was stopped; more: true means call again with the returned cursor.",
    {
      confirm: z.boolean().describe("Must be true: this stops all running work on the account"),
      cursor: z.string().min(1).max(200).nullish().describe("From a previous result with more: true, to continue after the agents it reached"),
    },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ confirm, cursor }) => {
      if (confirm !== true) throw new ApiError(400, "confirmation_required", "cancel_all stops every running task on the account; call it again with confirm: true if that is what your person wants. Nothing was stopped.");
      return cancelAllTasks(d.env, tenantId, cursor ? { cursor } : {});
    },
    { scope: "agent:run" });
}
