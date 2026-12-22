import { isTerminalAgentEvent, normalizeAgentEvent, streamAgentEvents } from "./sse.ts";
import { ToolSession, type ToolEventSubscriber } from "./tools.ts";
import { traceHeaders } from "./trace.ts";
import {
  CamelRunError, type AgentDeleteOptions, type AnswerInputPayload, type AgentDeletion, type AgentEvent, type AgentSchedule, type AgentSummary, type HistoryMessage,
  type LocalTool, type ResponseLike, type RunOptions, type RunReadOptions, type RunRecord, type ScheduleCreateInput,
  type TraceOptions, type WebSocketConstructorLike, type WorkflowRunResult,
} from "./types.ts";

export interface AgentTransport {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly WebSocket?: WebSocketConstructorLike;
  requestJson<T>(method: string, path: string, body?: unknown, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<T>;
  requestRaw(method: string, path: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<ResponseLike>;
  createHandle(summary: AgentSummary, localTools?: LocalTool<any, any>[]): AgentHandle;
  untrackHandle(handle: AgentHandle): void;
}

export type AgentRunStream<TOutput = unknown> = AsyncGenerator<AgentEvent, RunRecord<TOutput>, void> & {
  readonly result: Promise<RunRecord<TOutput>>;
  /** The whole live preview, replaced on text_reset. On completion this is the run's final text. */
  readonly text: string;
};

const ACTIVE_STATUSES = new Set(["queued", "running"]);

export function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
  const str = qs.toString();
  return str ? `?${str}` : "";
}

export function unwrapArray<T>(value: unknown, ...fields: string[]): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const f of [...fields, "items"]) if (Array.isArray(rec[f])) return rec[f] as T[];
  }
  return [];
}

function runLimitsBody(options?: RunOptions) {
  return {
    spendLimitUsd: options?.spendLimitUsd,
    maxCostUsd: options?.maxCostUsd,
    maxOutputTokens: options?.maxOutputTokens,
    maxTurnOutputTokens: options?.maxTurnOutputTokens,
    streamIdleTimeoutSeconds: options?.streamIdleTimeoutSeconds,
    maxTurnDurationSeconds: options?.maxTurnDurationSeconds,
    maxIdenticalToolCalls: options?.maxIdenticalToolCalls,
    runLimits: options?.runLimits,
  };
}

function runRequestInit(options?: RunOptions) {
  return { signal: options?.signal, headers: traceHeaders(options?.traceparent) };
}

function runRequestBody(prompt: string, wait: boolean, options?: Omit<RunOptions, "wait">): Record<string, unknown> {
  return {
    prompt,
    files: options?.files,
    idempotencyKey: options?.idempotencyKey,
    whileRunning: options?.whileRunning,
    ...(options?.admission !== undefined ? { admission: options.admission } : {}),
    wait,
    outputSchema: options?.outputSchema,
    outputSchemaRetries: options?.outputSchemaRetries,
    maxSteps: options?.maxSteps,
    ...runLimitsBody(options),
    actor: options?.actor,
    supersedeInputs: options?.supersedeInputs,
    ...(options?.browserCredentials ? { browserCredentials: options.browserCredentials } : {}),
    ...(options?.verify !== undefined ? { verify: options.verify } : {}),
  };
}

export class AgentHandle {
  readonly id: string;
  readonly key: string;
  readonly agentToken?: string;
  readonly repoId?: string | null;
  readonly branch?: string;
  readonly model?: string;
  readonly language?: string | null;
  readonly created?: boolean;
  readonly summary: AgentSummary;

  private readonly transport: AgentTransport;
  private localTools: LocalTool<any, any>[];
  private toolSession: ToolSession | null = null;
  private connectingSession: Promise<ToolSession> | null = null;
  private readonly listeners = new Set<ToolEventSubscriber>();

  readonly schedules = {
    create: (input: ScheduleCreateInput): Promise<AgentSchedule> =>
      this.transport.requestJson("POST", `${this.basePath}/schedules`, input),
    list: async (): Promise<AgentSchedule[]> =>
      unwrapArray<AgentSchedule>(await this.transport.requestJson("GET", `${this.basePath}/schedules`), "schedules"),
    delete: (id: string): Promise<{ deleted: boolean }> =>
      this.transport.requestJson("DELETE", `${this.basePath}/schedules/${encodeURIComponent(id)}`),
  };

  constructor(transport: AgentTransport, summary: AgentSummary, localTools: LocalTool<any, any>[] = []) {
    this.transport = transport;
    this.summary = summary;
    this.id = summary.id;
    this.key = summary.key;
    this.agentToken = summary.agentToken;
    this.repoId = summary.repoId;
    this.branch = summary.branch;
    this.model = summary.model;
    this.language = summary.language;
    this.created = summary.created;
    this.localTools = [...localTools];
  }

  private get targetId(): string { return this.id || this.key; }
  private get basePath(): string { return `/v2/agents/${encodeURIComponent(this.targetId)}`; }

  attachTools(tools: LocalTool<any, any>[]): this {
    this.localTools = [...tools];
    if (this.toolSession?.isOpen) this.toolSession.setTools(this.localTools);
    return this;
  }

  onEvent(listener: ToolEventSubscriber): () => void {
    this.listeners.add(listener);
    const unsub = this.toolSession?.subscribe(listener);
    return () => { this.listeners.delete(listener); unsub?.(); };
  }

  async ensureToolSession(): Promise<ToolSession | null> {
    if (this.localTools.length === 0) return null;
    if (this.toolSession?.isOpen) return this.toolSession;
    if (this.connectingSession) return this.connectingSession;
    const p = (async () => {
      this.toolSession?.close();
      const session = new ToolSession({
        baseUrl: this.transport.baseUrl, agentIdOrKey: this.targetId,
        token: this.transport.apiKey || this.agentToken || "",
        tools: this.localTools, WebSocket: this.transport.WebSocket,
      });
      for (const l of this.listeners) session.subscribe(l);
      await session.ready();
      this.toolSession = session;
      return session;
    })();
    this.connectingSession = p;
    try { return await p; } finally { this.connectingSession = null; }
  }

  async run<TOutput = unknown>(prompt: string, options?: RunOptions): Promise<RunRecord<TOutput>> {
    await this.ensureToolSession();
    const wait = options?.wait ?? true;
    let rec = await this.transport.requestJson<RunRecord<TOutput>>(
      "POST", `${this.basePath}/runs`,
      runRequestBody(prompt, wait, options),
      runRequestInit(options),
    );
    if (wait) rec = await waitUntilSettled(this, rec.id, options?.signal, rec);
    if (rec.status === "failed" && options?.throwOnError !== false) {
      const msg = typeof rec.error === "string" ? rec.error : rec.error?.message ?? `Run ${rec.id} failed`;
      const code = typeof rec.error === "object" && rec.error?.code ? rec.error.code : "run_failed";
      throw new CamelRunError(msg, { code, run: rec });
    }
    return rec;
  }

  async submit<TOutput = unknown>(prompt: string, options?: Omit<RunOptions, "wait">): Promise<RunRecord<TOutput>> {
    await this.ensureToolSession();
    return this.transport.requestJson("POST", `${this.basePath}/runs`, runRequestBody(prompt, false, options), runRequestInit(options));
  }

  async steer<TOutput = unknown>(prompt: string, options?: Omit<RunOptions, "whileRunning" | "files">): Promise<RunRecord<TOutput>> {
    await this.ensureToolSession();
    return this.transport.requestJson("POST", `${this.basePath}/runs`,
      { prompt, idempotencyKey: options?.idempotencyKey, whileRunning: "steer", ...(options?.wait !== undefined ? { wait: options.wait } : {}), outputSchema: options?.outputSchema, outputSchemaRetries: options?.outputSchemaRetries, maxSteps: options?.maxSteps, ...runLimitsBody(options), actor: options?.actor },
      runRequestInit(options));
  }

  stream<TOutput = unknown>(prompt: string, options?: RunOptions): AgentRunStream<TOutput> {
    let resolveResult!: (run: RunRecord<TOutput>) => void;
    let rejectResult!: (err: unknown) => void;
    const resultPromise = new Promise<RunRecord<TOutput>>((res, rej) => { resolveResult = res; rejectResult = rej; });
    resultPromise.catch(() => {});

    const self = this;
    async function* gen(): AsyncGenerator<AgentEvent, RunRecord<TOutput>, void> {
      try {
        const submitted = await self.submit<TOutput>(prompt, options);
        const userSignal = options?.signal;
        let connection: AbortController | null = null;
        let settledByPoll = false;
        const onAbort = () => { try { connection?.abort(); } catch {} };
        userSignal?.addEventListener("abort", onAbort, { once: true });
        // A settled run ends the open connection even when its terminal event never arrives.
        const pollTimer = setInterval(() => {
          void self.getRun<TOutput>(submitted.id).then((r) => {
            if (!ACTIVE_STATUSES.has(r.status)) {
              settledByPoll = true;
              try { connection?.abort(); } catch {}
            }
          }).catch(() => {});
        }, 750);

        // `cursor` is the last event seq delivered. The events stream can end cleanly while the run goes on (a deploy
        // or an evicted Durable Object closes it): then reconnect from the cursor until the run settles (#1449).
        let cursor = 0;
        let quietReconnects = 0;
        let finalRun: RunRecord<TOutput> | undefined;
        try {
          for (;;) {
            if (userSignal?.aborted) break;
            const ctrl = new AbortController();
            connection = ctrl;
            if (userSignal?.aborted) ctrl.abort();
            const before = cursor;
            let terminal = false;
            try {
              const res = await self.transport.requestRaw("GET", `${self.basePath}/events${buildQuery({ after: cursor, runId: submitted.id })}`, {
                headers: { Accept: "text/event-stream" }, signal: ctrl.signal,
              });
              const ct = res.headers.get("content-type") ?? "";
              const events = ct.includes("text/event-stream") && res.body
                ? streamAgentEvents(res.body, ctrl.signal)
                : unwrapArray<unknown>(await res.json(), "events").map((raw) => normalizeAgentEvent(raw));
              for await (const ev of events) {
                if (ev.runId && ev.runId !== submitted.id) continue;
                if (ev.seq > 0) { if (ev.seq <= cursor) continue; cursor = ev.seq; }
                if (ev.type === "text_delta" && typeof ev.delta === "string") stream.text += ev.delta;
                if ((ev.type === "text_reset" || ev.type === "run_completed") && typeof ev.text === "string") stream.text = ev.text;
                yield ev;
                if (isTerminalAgentEvent(ev)) { terminal = true; break; }
              }
            } catch (err) {
              // Aborts from the poll (the run settled) or the caller end the connection; anything else is an error.
              if (!(ctrl.signal.aborted && (settledByPoll || userSignal?.aborted))) throw err;
            } finally {
              connection = null;
              try { if (!ctrl.signal.aborted) ctrl.abort(); } catch {}
            }
            // The caller stopped reading: report the run as it is now, which may still be active.
            if (userSignal?.aborted) break;
            const run = await self.getRun<TOutput>(submitted.id);
            if (!ACTIVE_STATUSES.has(run.status)) { finalRun = run; break; }
            if (terminal) {
              // The terminal event can land just before the record settles: wait on the record, not the stream.
              finalRun = await waitUntilSettled(self, submitted.id, userSignal);
              break;
            }
            quietReconnects = cursor > before ? 0 : quietReconnects + 1;
            await sleep(Math.min(2_000, 250 * 2 ** Math.max(0, quietReconnects - 1)), userSignal);
          }
        } finally {
          clearInterval(pollTimer);
          userSignal?.removeEventListener("abort", onAbort);
        }

        finalRun ??= await self.getRun<TOutput>(submitted.id);
        // A poll can win the race with the last frame, or a reconnect can miss an ephemeral reset.
        if (finalRun.status === "completed") stream.text = finalRun.text;
        if (finalRun.status === "failed" && options?.throwOnError === true) {
          const msg = typeof finalRun.error === "string" ? finalRun.error : finalRun.error?.message ?? `Run ${finalRun.id} failed`;
          throw new CamelRunError(msg, { code: "run_failed", run: finalRun });
        }
        resolveResult(finalRun);
        return finalRun;
      } catch (err) { rejectResult(err); throw err; }
    }
    const stream = Object.assign(gen(), { result: resultPromise, text: "" });
    return stream;
  }

  getRun<TOutput = unknown>(runId: string, options?: RunReadOptions): Promise<RunRecord<TOutput>> {
    return this.transport.requestJson("GET", `${this.basePath}/runs/${encodeURIComponent(runId)}${buildQuery({ ...options })}`);
  }

  getRunByKey<TOutput = unknown>(idempotencyKey: string, options?: RunReadOptions): Promise<RunRecord<TOutput>> {
    const query = buildQuery({ by: "idempotency-key", ...options });
    return this.transport.requestJson("GET", `${this.basePath}/runs/${encodeURIComponent(idempotencyKey)}${query}`);
  }

  cancelRun<TOutput = unknown>(runId: string): Promise<RunRecord<TOutput>> {
    return this.transport.requestJson("POST", `${this.basePath}/runs/${encodeURIComponent(runId)}/cancel`);
  }

  abort(options?: { keepQueued?: boolean; supersedeInputs?: boolean }): Promise<{ aborted: boolean; [key: string]: unknown }> {
    return this.transport.requestJson("POST", `${this.basePath}/abort`, { keepQueued: options?.keepQueued, supersedeInputs: options?.supersedeInputs });
  }

  async answerInput<TOutput = unknown>(inputId: string, payload: AnswerInputPayload, options?: TraceOptions): Promise<RunRecord<TOutput>> {
    await this.ensureToolSession();
    return this.transport.requestJson("POST", `${this.basePath}/inputs/${encodeURIComponent(inputId)}`, payload,
      { headers: traceHeaders(options?.traceparent) });
  }

  async history(options?: { after?: number; before?: number | "latest"; limit?: number }): Promise<HistoryMessage[]> {
    const res = await this.transport.requestJson("GET", `${this.basePath}/history${buildQuery({ after: options?.after, before: options?.before, limit: options?.limit })}`);
    return unwrapArray<HistoryMessage>(res, "messages", "history");
  }

  async events(options?: { after?: number; runId?: string }): Promise<AgentEvent[]> {
    const res = await this.transport.requestJson("GET", `${this.basePath}/events${buildQuery({ after: options?.after ?? 0, runId: options?.runId })}`, undefined, { headers: { Accept: "application/json" } });
    return unwrapArray<unknown>(res, "events").map((x) => normalizeAgentEvent(x));
  }

  async *eventStream(options?: { after?: number; runId?: string; signal?: AbortSignal }): AsyncGenerator<AgentEvent, void, void> {
    const res = await this.transport.requestRaw("GET", `${this.basePath}/events${buildQuery({ after: options?.after ?? 0, runId: options?.runId })}`, { headers: { Accept: "text/event-stream" }, signal: options?.signal });
    if (res.body) yield* streamAgentEvents(res.body, options?.signal);
  }

  compact(options?: { summary?: string; keepLast?: number }): Promise<{ summary?: string; upToSeq?: number; compactedCount?: number; [key: string]: unknown }> {
    return this.transport.requestJson("POST", `${this.basePath}/compact`, options ?? {});
  }
  resetContext(options?: { summary?: string; keepLast?: number }): Promise<Record<string, unknown>> {
    return this.transport.requestJson("POST", `${this.basePath}/reset-context`, options ?? {});
  }

  async fork(options?: { key?: string; atSeq?: number; atCommit?: string; tools?: LocalTool<any, any>[] }): Promise<AgentHandle> {
    const summary = await this.transport.requestJson<AgentSummary>("POST", `${this.basePath}/fork`, {
      key: options?.key,
      atSeq: options?.atSeq,
      ...(options?.atCommit !== undefined ? { atCommit: options.atCommit } : {}),
    });
    const tools = options?.tools ?? this.localTools;
    const handle = this.transport.createHandle(summary, tools);
    if (tools.length > 0) await handle.ensureToolSession();
    return handle;
  }

  /**
   * Runs a workflow script. By default it answers when the script ends; with `wait: false` it answers at once with
   * the `running` record (`workflowId`), which `getWorkflow` reads until it is `completed`, `stopped`, or `failed`.
   */
  runWorkflow<TResult = unknown>(
    code: string,
    options?: {
      input?: unknown;
      idempotencyKey?: string;
      wait?: boolean;
      name?: string;
      description?: string | null;
      phases?: Array<{ id?: string; name: string; description?: string | null }>;
      budgetUsd?: number | null;
      timeoutSeconds?: number;
      maxChildren?: number;
      pauseOnBudget?: boolean;
    },
  ): Promise<WorkflowRunResult<TResult>> {
    return this.transport.requestJson("POST", `${this.basePath}/workflows`, {
      code,
      wait: options?.wait ?? true,
      input: options?.input,
      ...(options?.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options?.name !== undefined ? { name: options.name } : {}),
      ...(options?.description !== undefined ? { description: options.description } : {}),
      ...(options?.phases !== undefined ? { phases: options.phases } : {}),
      ...(options?.budgetUsd !== undefined ? { budgetUsd: options.budgetUsd } : {}),
      ...(options?.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
      ...(options?.maxChildren !== undefined ? { maxChildren: options.maxChildren } : {}),
      ...(options?.pauseOnBudget !== undefined ? { pauseOnBudget: options.pauseOnBudget } : {}),
    });
  }

  /** A workflow's record: `running` or `idle` until its script ends, then `completed`, `stopped`, or `failed`. */
  getWorkflow<TResult = unknown>(workflowId: string): Promise<WorkflowRunResult<TResult>> {
    return this.transport.requestJson("GET", `${this.basePath}/workflows/${encodeURIComponent(workflowId)}`);
  }

  /** Lists workflows on this agent (newest first). */
  async listWorkflows<TResult = unknown>(options?: { limit?: number; status?: string }): Promise<WorkflowRunResult<TResult>[]> {
    const qs = new URLSearchParams();
    if (options?.limit !== undefined) qs.set("limit", String(options.limit));
    if (options?.status) qs.set("status", options.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.transport.requestJson<{ workflows: WorkflowRunResult<TResult>[] }>(
      "GET",
      `${this.basePath}/workflows${suffix}`,
    );
    return res.workflows ?? [];
  }

  /** Stops a `running` or `idle` workflow (`status: "stopped"`). */
  cancelWorkflow<TResult = unknown>(workflowId: string): Promise<WorkflowRunResult<TResult>> {
    return this.transport.requestJson("POST", `${this.basePath}/workflows/${encodeURIComponent(workflowId)}/cancel`, {});
  }

  /** Resumes an `idle` (budget-paused) workflow, optionally raising or clearing its `budgetUsd`. */
  resumeWorkflow<TResult = unknown>(workflowId: string, options?: { budgetUsd?: number | null }): Promise<WorkflowRunResult<TResult>> {
    return this.transport.requestJson(
      "POST",
      `${this.basePath}/workflows/${encodeURIComponent(workflowId)}/resume`,
      options?.budgetUsd !== undefined ? { budgetUsd: options.budgetUsd } : {},
    );
  }

  dream(): Promise<Record<string, unknown>> { return this.transport.requestJson("POST", `${this.basePath}/dream`, {}); }

  /** Starts this agent's deletion; it finishes in the background (`options.wait` polls until it does). */
  async delete(options?: AgentDeleteOptions): Promise<AgentDeletion> {
    this.close();
    this.transport.untrackHandle(this);
    const accepted = await this.transport.requestJson<AgentDeletion>("DELETE", `${this.basePath}${options?.keepRepo ? "?keepRepo=true" : ""}`);
    return options?.wait ? waitForAgentDeletion(this.transport, accepted, options.timeoutMs) : accepted;
  }

  close(): void {
    this.toolSession?.close();
    this.toolSession = null;
    this.listeners.clear();
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Polls a run until it leaves `queued`/`running`, or until `signal` aborts (then returns the run as it is). */
async function waitUntilSettled<TOutput>(handle: AgentHandle, runId: string, signal?: AbortSignal, initial?: RunRecord<TOutput>): Promise<RunRecord<TOutput>> {
  let delay = 40;
  let run = initial ?? (await handle.getRun<TOutput>(runId));
  while (ACTIVE_STATUSES.has(run.status) && !signal?.aborted) {
    await sleep(delay, signal);
    delay = Math.min(250, delay * 2);
    run = await handle.getRun<TOutput>(runId);
  }
  return run;
}

/** Polls a deletion's `statusUrl` until it is no longer `deleting`; throws after `timeoutMs` (default 120 s). */
export async function waitForAgentDeletion(
  transport: Pick<AgentTransport, "requestJson">,
  accepted: AgentDeletion,
  timeoutMs = 120_000,
): Promise<AgentDeletion> {
  const until = Date.now() + timeoutMs;
  let status = accepted;
  while (status.status === "deleting") {
    if (Date.now() >= until) throw new Error(`agent ${accepted.agentId} is still deleting after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    status = await transport.requestJson<AgentDeletion>("GET", accepted.statusUrl);
  }
  return status;
}
