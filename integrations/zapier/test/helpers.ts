import nock from 'nock';
import { createAppTester } from 'zapier-platform-core';
import App from '../src/index';

export const BASE = 'https://camelrun.test';
process.env.CAMELRUN_BASE_URL = BASE;

/** The shape of a real tenant key: `cr_live_<tenant>.<shortId>_<secret>` (v2/worker/src/crypto.ts). */
export const API_KEY = 'cr_live_ten0a1b2c3d.k7f2a9_Sx3vQ9mZp2LwT8rYc4Hn6JdE1uKb5GfA';
export const appTester = createAppTester(App);
export { App };

export function api() {
  return nock(BASE, { reqheaders: { authorization: `Bearer ${API_KEY}` } });
}

export function bundle<T extends Record<string, unknown>>(inputData: T, extra: Record<string, unknown> = {}) {
  return { authData: { apiKey: API_KEY }, inputData, ...extra } as any;
}

/**
 * A `run.completed` delivery as camelRun sends it: `webhookEnvelope` in v2/worker/src/webhooks.ts around the payload
 * agent/events.ts builds from pi/engine-run-tracker.ts's `run_completed` event (`{ agentId, agentKey, runId, text,
 * output, usage }`).
 */
export const runCompletedEnvelope = {
  id: 'evt_8f2c1a9d4e7b6c3a',
  type: 'run.completed',
  tenantId: 'ten_0a1b2c3d',
  createdAt: 1765303502000,
  data: {
    agentId: 'agt_3f9c2a71',
    agentKey: 'support-triage',
    runId: 'run_5b7a90de',
    text: 'Summary: customer cannot log in after a password reset. Priority: high.',
    output: null,
    usage: { inputTokens: 1830, outputTokens: 41, cacheReadTokens: 0, costUsd: 0.000412, vmMs: 0 },
  },
};

/** A completed `RunRecord` (v2/worker/src/types.ts) as `GET /v2/agents/:idOrKey/runs/:runId` returns it. */
export const completedRun = {
  id: 'run_5b7a90de',
  agentId: 'agt_3f9c2a71',
  idempotencyKey: null,
  startedAt: 1765303498000,
  endedAt: 1765303502000,
  status: 'completed',
  text: 'Summary: customer cannot log in after a password reset. Priority: high.',
  output: null,
  batchedInto: null,
  inputs: [],
  toolCalls: [],
  filesChanged: [],
  usage: { inputTokens: 1830, outputTokens: 41, costUsd: 0.000412, vmMs: 0 },
  error: null,
};
