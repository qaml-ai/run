import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { prefetchedCredentialsFor } from "../worker/src/pi/models.ts";
import type { Env } from "../worker/src/types.ts";
import { oldPrefetchedCredentialsFor } from "./helpers/old-byok-prefetch.ts";

const fast = "openrouter/meta/muse-ember";
const keys = { openai: "fixture-openai", openrouter: "fixture-openrouter" };

async function start(t: TestContext, oldTenant: boolean) {
  const requests: Array<{ path: string; authorization?: string }> = [];
  const upstream = createServer((req, res) => {
    requests.push({ path: req.url ?? "", authorization: req.headers.authorization });
    req.resume();
    res.setHeader("Content-Type", "text/event-stream");
    const chunk = {
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1 },
    };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const port = (upstream.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "byok-prefetch-skew-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const admin = "fixture-admin";
  writeFileSync(config, JSON.stringify({
    name: "byok-prefetch-skew",
    main: fileURLToPath(new URL("./fixtures/byok-prefetch-skew-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-24",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: admin,
      VAULT_SECRET: "fixture-prefetch-vault-32-bytes-minimum",
      ...(oldTenant ? { OLD_TENANT_PREFETCH: "openai" } : {}),
    },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = "https://prefetch.test";
  const tenant = await CamelRun.createTenant({
    baseUrl: origin, fetch: worker.fetch.bind(worker) as unknown as typeof fetch,
    adminKey: admin, name: "prefetch", initialCreditsUsd: 5,
  });

  const call = async (path: string, method = "GET", body?: unknown) => {
    const res = await worker.fetch(origin + path, {
      method,
      headers: { authorization: `Bearer ${tenant.apiKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(res.ok, `${method} ${path} returned ${res.status}`);
    return res.json();
  };
  for (const [provider, apiKey] of Object.entries(keys)) {
    await call(`/v2/providers/${provider}`, "PUT", { apiKey, baseUrl: `http://127.0.0.1:${port}/${provider}/v1`, apiStyle: "openai-chat" });
  }
  const prompt = { prompt: "hi", wait: true };
  type Run = { status: string; text: string };
  const create = async (key: string, model: string, initialPrompt = false) =>
    await call(`/v2/agents/${key}`, "PUT", { model, builtins: [], ...(initialPrompt ? prompt : {}) }) as { id: string; model: string; run?: Run };
  const run = async (id: string) => await call(`/v2/agents/${id}/runs`, "POST", prompt) as Run;
  const hint = async (id: string) => await call(`/_test/hint/${id}`) as { model: string; keyScope: string | null; provider: string };
  /** The tenant's provider key lookups so far (each one an AgentDO that refused or had no prefetch). */
  const lookups = async () => await call(`/_test/lookups/${tenant.tenantId}`) as number;
  function checkRun(run: Run | undefined) {
    assert.equal(run?.status, "completed");
    assert.equal(run.text, "ok");
    assert.ok(requests.length > 0);
    for (const req of requests.splice(0)) {
      assert.equal(req.path, "/openrouter/v1/chat/completions");
      assert.equal(req.authorization, `Bearer ${keys.openrouter}`);
    }
  }
  return { create, run, hint, lookups, checkRun };
}

test("an old TenantDO's fast alias and OpenAI record produce only OpenRouter requests with the OpenRouter key", { timeout: 30_000 }, async t => {
  const w = await start(t, true);
  const agent = await w.create("old-fast", "camelrun/fast");
  w.checkRun(await w.run(agent.id));
  assert.deepEqual(await w.hint(agent.id), { model: "camelrun/fast", keyScope: null, provider: "openai" });
  // A warm agent refuses the old hint again and looks its own key up.
  const before = await w.lookups();
  w.checkRun(await w.run(agent.id));
  assert.ok(await w.lookups() > before);
  // The same through the agent upsert's own first run (authorizeAndPrepareAgent).
  const created = await w.create("old-fast-initial", "camelrun/fast", true);
  w.checkRun(created.run);
  assert.deepEqual(await w.hint(created.id), { model: "camelrun/fast", keyScope: null, provider: "openai" });
});

test("new TenantDO sends concrete labels for initial and subsequent runs", { timeout: 30_000 }, async t => {
  const w = await start(t, false);
  for (const [key, rawModel] of [["fast", "camelrun/fast"], ["concrete", fast]]) {
    const agent = await w.create(key, rawModel, true);
    assert.equal(agent.model, rawModel);
    w.checkRun(agent.run);
    const hint = await w.hint(agent.id);
    assert.deepEqual(hint, { model: fast, keyScope: null, provider: "openrouter" });
    // Reconstruct the fake record from the observed provider. The fixture exposes only the label, scope and provider.
    const credentials = { provider: hint.provider, apiKey: keys.openrouter };
    const prefetch = { model: hint.model, keyScope: hint.keyScope, credentials };
    assert.deepEqual(prefetchedCredentialsFor({} as Env, rawModel, null, prefetch), { openrouter: credentials });
    assert.deepEqual(oldPrefetchedCredentialsFor({}, rawModel, null, prefetch), rawModel === fast ? { openrouter: credentials } : undefined);

    // A warm agent takes the accepted prefetch: no key lookup of its own.
    const before = await w.lookups();
    w.checkRun(await w.run(agent.id));
    assert.equal(await w.lookups(), before);
    assert.deepEqual(await w.hint(agent.id), hint);
  }
});
