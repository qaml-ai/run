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
  log(`auth test: ok (connection label present: ${Boolean(label)}, label contains key: ${String(label).includes(apiKey)})`);

  const agent = await appTester(
    App.creates.upsert_agent.operation.perform,
    bundle({ key, model: MODEL, instructions: 'Reply with the single word ok.', spend_limit_usd: '0.05' }),
  );
  agentCreated = true;
  log(`create agent: ${agent.key} (${agent.id}) created=${agent.created} model=${agent.effective_model ?? agent.model}`);

  const found = await appTester(App.searches.find_agent.operation.perform, bundle({ agent: key }));
  log(`find agent by key: ${found.length === 1 && found[0].id === agent.id ? 'ok' : 'MISMATCH'}`);

  const hook = await appTester(App.triggers.run_completed.operation.performSubscribe, bundle({}, { targetUrl: HOOK_URL }));
  hookId = hook.id;
  log(`subscribe webhook: ${hook.id} events=${JSON.stringify(hook.events)} secret stored: ${'secret' in hook}`);
  const unsub = await appTester(App.triggers.run_completed.operation.performUnsubscribe, bundle({}, { subscribeData: { id: hookId } }));
  log(`unsubscribe webhook: ${JSON.stringify(unsub)}`);
  hookId = null;

  const started = Date.now();
  const sent = await appTester(
    App.creates.send_message.operation.perform,
    bundle({ agent: agent.id, prompt: 'Say ok', idempotency_key: `${key}-1` }),
  );
  log(`send message: run ${sent.run_id} status=${sent.status} returned in ${Date.now() - started} ms`);

  const again = await appTester(
    App.creates.send_message.operation.perform,
    bundle({ agent: agent.id, prompt: 'Say ok', idempotency_key: `${key}-1` }),
  );
  log(`send message retry (same idempotency key): same run=${again.run_id === sent.run_id}`);

  let run = null;
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const [r] = await appTester(App.searches.find_run.operation.perform, bundle({ agent: agent.id, run_id: sent.run_id }));
    run = r ?? null;
    if (run && ['completed', 'failed', 'cancelled', 'input_required'].includes(run.status)) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  log(`find run: status=${run?.status ?? 'not found'} costUsd=${run?.cost_usd ?? 'n/a'} waited ${Math.round((Date.now() - started) / 1000)} s`);
  if (run?.status !== 'completed') failed = true;

  const [history] = await appTester(App.searches.get_history.operation.perform, bundle({ agent: agent.id, limit: 10 }));
  log(`get history: ${history?.message_count ?? 0} messages, has agent reply: ${Boolean(history?.last_assistant_text)}`);

  const samples = await appTester(App.triggers.run_completed.operation.performList, bundle({ agent: agent.id }));
  log(`run completed samples (performList): ${samples.length}, first is this run: ${samples[0]?.run_id === sent.run_id}`);
} catch (err) {
  failed = true;
  console.error(`smoke step failed: ${safe(err)}`);
} finally {
  if (hookId) {
    try {
      await appTester(App.triggers.run_completed.operation.performUnsubscribe, bundle({}, { subscribeData: { id: hookId } }));
      log(`cleanup: webhook ${hookId} deleted`);
    } catch (err) {
      failed = true;
      console.error(`cleanup: webhook delete failed: ${safe(err)}`);
    }
  }
  if (agentCreated) {
    try {
      log(`cleanup: delete agent ${key}: HTTP ${await deleteAgent(key)}`);
    } catch (err) {
      failed = true;
      console.error(`cleanup: agent delete failed: ${safe(err)}`);
    }
  }
}

log(failed ? 'SMOKE: FAILED' : 'SMOKE: OK');
process.exit(failed ? 1 : 0);
