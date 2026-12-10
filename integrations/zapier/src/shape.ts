/** Flat, Zapier-friendly shapes of camelRun API objects. Dates are ISO-8601; nested values become simple fields. */

export function iso(ms: unknown): string | null {
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  if (typeof ms === 'string' && ms) {
    const parsed = Date.parse(ms);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

function json(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

type Obj = Record<string, any>;

export type FlatAgent = {
  id: string;
  key: string;
  model: string | null;
  effective_model: string | null;
  instructions: string | null;
  definition: string | null;
  repo_id: string | null;
  branch: string | null;
  running: boolean | null;
  created: boolean | null;
  created_at: string | null;
  updated_at: string | null;
  latest_run_id: string | null;
  latest_run_status: string | null;
  latest_run_at: string | null;
};

export function flattenAgent(agent: Obj): FlatAgent {
  return {
    id: String(agent.id ?? ''),
    key: String(agent.key ?? ''),
    model: agent.model ?? null,
    effective_model: agent.effectiveModel ?? null,
    instructions: agent.instructions ?? null,
    definition: agent.definition ?? null,
    repo_id: agent.repoId ?? null,
    branch: agent.branch ?? null,
    running: typeof agent.running === 'boolean' ? agent.running : null,
    created: typeof agent.created === 'boolean' ? agent.created : null,
    created_at: iso(agent.createdAt),
    updated_at: iso(agent.updatedAt),
    latest_run_id: agent.latestRun?.id ?? null,
    latest_run_status: agent.latestRun?.status ?? null,
    latest_run_at: iso(agent.latestRun?.at),
  };
}

export type FlatRun = {
  id: string;
  run_id: string;
  agent_id: string | null;
  status: string | null;
  text: string | null;
  output: string | null;
  idempotency_key: string | null;
  error_code: string | null;
  error_message: string | null;
  cost_usd: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  queue_position: number | null;
  started_at: string | null;
  ended_at: string | null;
};

export function flattenRun(run: Obj): FlatRun {
  const usage = (run.usage ?? {}) as Obj;
  return {
    id: String(run.id ?? ''),
    run_id: String(run.id ?? ''),
    agent_id: run.agentId ?? null,
    status: run.status ?? null,
    text: typeof run.text === 'string' ? run.text : null,
    output: json(run.output),
    idempotency_key: run.idempotencyKey ?? null,
    error_code: run.error?.code ?? null,
    error_message: run.error?.message ?? null,
    cost_usd: num(usage.costUsd),
    input_tokens: num(usage.inputTokens),
    output_tokens: num(usage.outputTokens),
    queue_position: num(run.queuePosition),
    started_at: iso(run.startedAt),
    ended_at: iso(run.endedAt),
  };
}

export type FlatRunCompleted = {
  id: string;
  event_type: string;
  created_at: string | null;
  agent_id: string | null;
  agent_key: string | null;
  run_id: string | null;
  text: string | null;
  output: string | null;
  actor: string | null;
  cost_usd: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
};

/**
 * A `run.completed` delivery: `{ id, type, tenantId, createdAt, data: { agentId, agentKey, runId, text, output, usage } }`
 * (v2/worker/src/webhooks.ts `webhookEnvelope`, agent/events.ts). `tenantId` is left out.
 */
export function flattenRunCompletedEvent(envelope: Obj): FlatRunCompleted {
  const data = (envelope.data ?? {}) as Obj;
  const usage = (data.usage ?? {}) as Obj;
  return {
    id: String(envelope.id ?? data.runId ?? ''),
    event_type: String(envelope.type ?? 'run.completed'),
    created_at: iso(envelope.createdAt ?? envelope.created),
    agent_id: data.agentId ?? null,
    agent_key: data.agentKey ?? null,
    run_id: data.runId ?? null,
    text: typeof data.text === 'string' ? data.text : null,
    output: json(data.output),
    actor: data.actor ?? null,
    cost_usd: num(usage.costUsd),
    input_tokens: num(usage.inputTokens),
    output_tokens: num(usage.outputTokens),
  };
}

/** A completed run record (`GET /v2/agents/:id/runs/:runId`) in the trigger's shape, for sample data. */
export function runAsCompletedEvent(run: Obj, agent: { id?: string; key?: string }): FlatRunCompleted {
  const usage = (run.usage ?? {}) as Obj;
  return {
    id: String(run.id ?? ''),
    event_type: 'run.completed',
    created_at: iso(run.endedAt ?? run.startedAt),
    agent_id: run.agentId ?? agent.id ?? null,
    agent_key: agent.key ?? null,
    run_id: run.id ?? null,
    text: typeof run.text === 'string' ? run.text : null,
    output: json(run.output),
    actor: run.actor ?? null,
    cost_usd: num(usage.costUsd),
    input_tokens: num(usage.inputTokens),
    output_tokens: num(usage.outputTokens),
  };
}

export type FlatMessage = {
  seq: number;
  run_id: string | null;
  role: string;
  text: string | null;
  tool_name: string | null;
  created_at: string | null;
};

export function flattenMessage(message: Obj): FlatMessage {
  const content = (message.content ?? {}) as Obj;
  return {
    seq: Number(message.seq ?? 0),
    run_id: message.runId ?? null,
    role: String(message.role ?? ''),
    text: typeof content.text === 'string' ? content.text : null,
    tool_name: content.toolName ?? content.toolCalls?.[0]?.name ?? null,
    created_at: iso(message.createdAt),
  };
}
