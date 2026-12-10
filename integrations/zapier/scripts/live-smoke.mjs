#!/usr/bin/env node
// Live smoke test of the Zapier app against production camelRun. NOT run in CI; it spends real money (target: under
// 5 cents) and creates, then deletes, one throwaway agent and one webhook.
//
//   npm run build
//   CAMELRUN_API_KEY_FILE=/path/to/key-file node scripts/live-smoke.mjs
//
// The key is read from the file and handed to the app's own operations through Zapier's app tester; it is never
// printed or logged. Output is limited to step names, ids of the throwaway objects, statuses and cost.
// Optional: SMOKE_MODEL (default azure/gpt-6-luna), CAMELRUN_BASE_URL (default https://run.camelai.com).

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAppTester } = require('zapier-platform-core');
const App = require('../index.js');
const { apiUrl, redact } = require('../dist/api.js');

const keyFile = process.env.CAMELRUN_API_KEY_FILE;
if (!keyFile) {
  console.error('Set CAMELRUN_API_KEY_FILE to a file holding a camelRun API key.');
  process.exit(2);
}
/** The file holds the key itself, or JSON with an `apiKey` field (`{ "tenantId": ..., "apiKey": "cr_live_..." }`). */
function readKey(path) {
  const text = readFileSync(path, 'utf8').trim();
  if (!text.startsWith('{')) return text;
  try {
    return String(JSON.parse(text).apiKey ?? '').trim();
  } catch {
    return '';
  }
}
const apiKey = readKey(keyFile);
if (!apiKey) {
  console.error('No API key found in the key file (expected the key, or JSON with apiKey).');
  process.exit(2);
}

const MODEL = process.env.SMOKE_MODEL || 'azure/gpt-6-luna';
const POLL_MS = 3_000;
const MAX_WAIT_MS = 90_000;
const HOOK_URL = 'https://example.com/zapier-smoke';

const appTester = createAppTester(App);
const bundle = (inputData = {}, extra = {}) => ({ authData: { apiKey }, inputData, ...extra });
const safe = (err) => redact(String(err?.message ?? err), apiKey);
const log = (...args) => console.log(...args.map((a) => (typeof a === 'string' ? redact(a, apiKey) : a)));
const failures = [];
/** Records one check: logs it, and any false check fails the run (exit 1). */
function check(name, ok, detail = '') {
  if (!ok) failures.push(name);
  log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function deleteAgent(idOrKey) {
  const res = await fetch(apiUrl(`/v2/agents/${encodeURIComponent(idOrKey)}`), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  return res.status;
}

const key = `zapier-smoke-${Date.now()}`;
let agentCreated = false;
let hookId = null;
let failed = false;

try {
  const me = await appTester(App.authentication.test, bundle());
  const label = await appTester(App.authentication.connectionLabel, bundle(me));
  check('auth test and connection label', Boolean(label) && !String(label).includes(apiKey));

  const agent = await appTester(
    App.creates.upsert_agent.operation.perform,
    bundle({ key, model: MODEL, instructions: 'Reply with the single word ok.', spend_limit_usd: '0.05' }),
  );
  agentCreated = true;
  check('create agent', agent.created === true && agent.key === key, `${agent.key} (${agent.id}) model=${agent.effective_model ?? agent.model}`);

  const found = await appTester(App.searches.find_agent.operation.perform, bundle({ agent: key }));
  check('find agent by key', found.length === 1 && found[0].id === agent.id, `status=${found[0]?.status}`);

  const hook = await appTester(App.triggers.run_completed.operation.performSubscribe, bundle({}, { targetUrl: HOOK_URL }));
  hookId = hook.id;
  check('subscribe webhook', Boolean(hook.id) && !('secret' in hook) && JSON.stringify(hook.events) === '["run.completed"]', hook.id);
  const unsub = await appTester(App.triggers.run_completed.operation.performUnsubscribe, bundle({}, { subscribeData: { id: hookId } }));
  check('unsubscribe webhook', unsub?.deleted === true);
  hookId = null;

  const started = Date.now();
  const sent = await appTester(
    App.creates.send_message.operation.perform,
    bundle({ agent: agent.id, prompt: 'Say ok', idempotency_key: `${key}-1` }),
  );
  const sendMs = Date.now() - started;
  check('send message (async)', Boolean(sent.run_id) && sendMs < 25_000, `run ${sent.run_id} status=${sent.status} in ${sendMs} ms`);

  const again = await appTester(
    App.creates.send_message.operation.perform,
    bundle({ agent: agent.id, prompt: 'Say ok', idempotency_key: `${key}-1` }),
  );
  check('send message retry returns the same run', again.run_id === sent.run_id);

  let run = null;
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const [r] = await appTester(App.searches.find_run.operation.perform, bundle({ agent: agent.id, run_id: sent.run_id }));
    run = r ?? null;
    if (run && ['completed', 'failed', 'cancelled', 'input_required'].includes(run.status)) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  check('find run until completed', run?.status === 'completed', `status=${run?.status ?? 'not found'} costUsd=${run?.cost_usd ?? 'n/a'} waited ${Math.round((Date.now() - started) / 1000)} s`);

  const [history] = await appTester(App.searches.get_history.operation.perform, bundle({ agent: agent.id, limit: 10 }));
  check('get history', (history?.message_count ?? 0) >= 2 && Boolean(history?.last_assistant_text), `${history?.message_count ?? 0} messages`);

  const samples = await appTester(App.triggers.run_completed.operation.performList, bundle({ agent: agent.id }));
  check('run completed samples (performList)', samples[0]?.run_id === sent.run_id, `${samples.length} sample(s)`);
} catch (err) {
  failed = true;
  console.error(`smoke step failed: ${safe(err)}`);
} finally {
  if (hookId) {
    try {
      await appTester(App.triggers.run_completed.operation.performUnsubscribe, bundle({}, { subscribeData: { id: hookId } }));
      check('cleanup: webhook deleted', true, hookId);
    } catch (err) {
      failed = true;
      console.error(`cleanup: webhook delete failed: ${safe(err)}`);
    }
  }
  if (agentCreated) {
    try {
      const status = await deleteAgent(key);
      check('cleanup: delete agent', status === 200 || status === 202, `${key}: HTTP ${status}`);
    } catch (err) {
      failed = true;
      console.error(`cleanup: agent delete failed: ${safe(err)}`);
    }
  }
}

if (failures.length) failed = true;
log(failed ? `SMOKE: FAILED${failures.length ? ` (${failures.join('; ')})` : ''}` : 'SMOKE: OK');
process.exit(failed ? 1 : 0);
