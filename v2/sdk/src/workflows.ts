/**
 * Typed workflow script helpers for camelRun v2 (`POST /v2/agents/:id/workflows`).
 *
 * Allows TypeScript callers to write type-checked workflow bodies using `camelrun` (`wf` permanent alias) —
 * `.run`, `.map`, `.parallel`, `.phase`, `.agent`, `.bash`, `.commit`, `.tool`, `.sleep`, and `.step` — or generate a
 * map-over-items workflow script safely without manual string interpolation.
 */
import type { RunUsage, SwarmBranchMode, SwarmTarget } from "./types.ts";

export interface WfRunOptions {
  outputSchema?: Record<string, unknown> | null;
  spendLimitUsd?: number;
  timeoutSeconds?: number;
  branch?: SwarmBranchMode;
  collect?: string[];
  collectTo?: string;
  fork?: boolean;
  forkRepo?: boolean;
  keepAgent?: boolean;
  keep?: boolean;
  key?: string;
  maxSteps?: number;
  model?: string;
  instructions?: string;
}

export interface WfRunResult<TOutput = unknown> {
  id: string;
  runId: string;
  agentId: string;
  agentKey: string;
  model?: string;
  status: string;
  text: string;
  output: TOutput;
  usage: RunUsage;
  costUsd: number;
  branch: string | null;
  collected?: string[];
  filesChanged: string[];
  error: { code: string; message: string } | null;
}

export interface WfAgentResult<TOutput = unknown> {
  id: string;
  status: string;
  text: string;
  output: TOutput;
  model?: string;
}

export interface WfMapOptions {
  /** Max concurrent workers in flight (1-100, default 25). */
  concurrency?: number;
  /** When true, returns `{ ok: true, value } | { ok: false, error }` per item instead of rejecting on first error. */
  settle?: boolean;
}

export interface WfParallelOptions {
  concurrency?: number;
  settle?: boolean;
}

export interface WfSettledOk<T> {
  ok: true;
  value: T;
}

export interface WfSettledErr {
  ok: false;
  error: { message: string };
}

export type WfSettled<T> = WfSettledOk<T> | WfSettledErr;

/** Runtime `camelrun` (`wf` alias) object injected into every camelRun workflow script. */
export interface WfContext {
  agent<TOutput = unknown>(prompt: string, opts?: { outputSchema?: Record<string, unknown>; model?: string }): Promise<WfAgentResult<TOutput>>;
  run<TOutput = unknown>(target: SwarmTarget, promptOrInput: unknown, opts?: WfRunOptions): Promise<WfRunResult<TOutput>>;
  map<TItem, TOut>(items: readonly TItem[], fn: (item: TItem, index: number, wf: WfContext) => Promise<TOut> | TOut, opts?: WfMapOptions & { settle?: false }): Promise<TOut[]>;
  map<TItem, TOut>(items: readonly TItem[], fn: (item: TItem, index: number, wf: WfContext) => Promise<TOut> | TOut, opts: WfMapOptions & { settle: true }): Promise<Array<WfSettled<TOut>>>;
  parallel<T = unknown>(
    tasks: ReadonlyArray<((index: number, wf: WfContext) => Promise<T> | T) | string | { prompt: string; outputSchema?: Record<string, unknown>; model?: string }>,
    opts?: WfParallelOptions,
  ): Promise<T[]>;
  phase<T = unknown>(name: string, fn: (wf: WfContext) => Promise<T> | T): Promise<T>;
  bash(command: string, opts?: { timeoutSeconds?: number; cwd?: string }): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string }>;
  commit(message?: string): Promise<{ ref: string; commit: string; tree: string }>;
  sleep(ms: number): Promise<{ sleptMs: number; requestedMs?: number }>;
  tool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  step<T = unknown>(name: string, fn: (wf: WfContext) => Promise<T> | T): Promise<T>;
}

/**
 * Serializes a type-checked JavaScript/TypeScript function into a workflow script string.
 * Note: the function body runs inside the isolated workflow sandbox and must not close over outer variables;
 * pass data via `params` instead.
 */
export function workflowScript<TResult = unknown>(fn: (wf: WfContext) => Promise<TResult> | TResult): string;
export function workflowScript<TParams, TResult = unknown>(
  params: TParams,
  fn: (wf: WfContext, params: TParams) => Promise<TResult> | TResult,
): string;
export function workflowScript(
  first: unknown,
  second?: unknown,
): string {
  if (typeof first === "function") {
    return `return await (${first.toString()})(wf);`;
  }
  if (typeof second === "function") {
    return `const __params = ${JSON.stringify(first)};\nreturn await (${second.toString()})(wf, __params);`;
  }
  throw new TypeError("workflowScript expects (fn) or (params, fn)");
}

export interface WorkflowMapScriptOptions {
  target: SwarmTarget;
  items: readonly unknown[];
  concurrency?: number;
  settle?: boolean;
  outputSchema?: Record<string, unknown> | null;
  spendLimitUsd?: number;
  timeoutSeconds?: number;
  branch?: SwarmBranchMode;
  collect?: string[];
  collectTo?: string;
  fork?: boolean;
  keepAgent?: boolean;
  maxSteps?: number;
  model?: string;
}

/**
 * Builds a deterministic workflow script that maps `items` over `target` with `wf.map` + `wf.run`.
 */
export function workflowMapScript(options: WorkflowMapScriptOptions): string {
  const runOpts: Record<string, unknown> = {};
  if (options.outputSchema !== undefined) runOpts.outputSchema = options.outputSchema;
  if (options.spendLimitUsd !== undefined) runOpts.spendLimitUsd = options.spendLimitUsd;
  if (options.timeoutSeconds !== undefined) runOpts.timeoutSeconds = options.timeoutSeconds;
  if (options.branch !== undefined) runOpts.branch = options.branch;
  if (options.collect !== undefined) runOpts.collect = options.collect;
  if (options.collectTo !== undefined) runOpts.collectTo = options.collectTo;
  if (options.fork !== undefined) runOpts.fork = options.fork;
  if (options.keepAgent !== undefined) runOpts.keepAgent = options.keepAgent;
  if (options.maxSteps !== undefined) runOpts.maxSteps = options.maxSteps;
  if (options.model !== undefined) runOpts.model = options.model;
  const mapOpts: Record<string, unknown> = {};
  if (options.concurrency !== undefined) mapOpts.concurrency = options.concurrency;
  if (options.settle !== undefined) mapOpts.settle = options.settle;

  return [
    `const __target = ${JSON.stringify(options.target)};`,
    `const __items = ${JSON.stringify(options.items)};`,
    `const __runOpts = ${JSON.stringify(runOpts)};`,
    `const __mapOpts = ${JSON.stringify(mapOpts)};`,
    `return await wf.map(__items, (item, _idx, w) => w.run(__target, item, __runOpts), __mapOpts);`,
  ].join("\n");
}
