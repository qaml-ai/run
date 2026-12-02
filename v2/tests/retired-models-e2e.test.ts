/**
 * A model its provider retired, end to end in workerd: listed unavailable with its replacement; refused with
 * `400 model_retired` on the native API (agents, runs, default model, definitions), Claude Managed Agents (agents,
 * sessions) and OpenAI Agents (agents, sessions); and an agent saved before the retirement fails its next run with the
 * same error, on the run, without a request to the provider and without another model in its place.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_KEY = "fixture-retired-models-admin";
const HAIKU_35 = "anthropic/claude-3-5-haiku-latest";
const HAIKU_55 = "anthropic/claude-haiku-5-5";
const MESSAGE = "Claude Haiku 3.5 (`anthropic/claude-3-5-haiku-latest`) was retired by Anthropic; use `anthropic/claude-haiku-5-5`";
const RETIRED = { code: "model_retired", message: MESSAGE, replacement: HAIKU_55 };

test("retired models: listed with the replacement, refused everywhere they are named, never substituted", { timeout: 180_000 }, async (t) => {
  // The tenant's own Anthropic endpoint: any request reaching it would be a request to the retired model (or another).
  const upstreamRequests: Array<{ path: string; model?: unknown }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let model: unknown;
    try {
      model = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: unknown }).model;
    } catch {}
    upstreamRequests.push({ path: req.url ?? "", model });
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "fixture: no request expected" } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-retired-models-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "retired-models-test",
    main: fileURLToPath(new URL("./fixtures/retired-models-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN_KEY,
      VAULT_SECRET: "fixture-retired-models-vault-32chars!",
      CAMELFS_URL: "http://127.0.0.1:9",
      DEFAULT_MODEL: "mock/default",
      ANTHROPIC_API_KEY: "platform-anthropic-key",
      COMPAT_ANTHROPIC_API_ORIGIN: upstreamUrl,
    },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "RetiredModelAgent" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "RetiredModelAgent"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = "https://retired-models.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;

  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN_KEY, name: "retired-owner", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
  t.after(() => camel.close());
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    worker.fetch(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${owner.apiKey}`,
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(30_000),
    }) as unknown as Promise<Response>;
  const expectRetired = async (res: Response, what: string) => {
    const text = await res.text();
    assert.equal(res.status, 400, `${what}: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  const tenantId = ((await (await call("/v2/me")).json()) as { tenantId: string }).tenantId;

  // The tenant's own Anthropic key: a retired model is refused with BYOK too (Anthropic refuses it on any key).
  assert.equal((await call("/v2/providers/anthropic", { method: "PUT", body: { apiKey: "sk-ant-tenant", baseUrl: upstreamUrl } })).status, 200);

  await t.test("GET /v2/models lists it unavailable with the replacement, and never offers it", async () => {
    const all = (await (await call("/v2/models?provider=anthropic&include=unavailable")).json()) as Array<Record<string, unknown>>;
    const row = all.find((m) => m.id === HAIKU_35);
    assert.ok(row);
    assert.equal(row.available, false);
    assert.equal(row.unavailableReason, "model_retired");
    assert.equal(row.replacement, HAIKU_55);
    assert.equal(row.retiredOn, "2026-02-19");
    assert.deepEqual((row.cost as Record<string, unknown>), { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 }, "its price is kept");
    assert.equal(all.find((m) => m.id === HAIKU_55)?.available, true);
    const offered = (await (await call("/v2/models?provider=anthropic")).json()) as Array<{ id: string }>;
    assert.ok(!offered.some((m) => m.id === HAIKU_35));
  });

  await t.test("native API: agent create and update, runs, default model and definitions return model_retired", async () => {
    const created = await expectRetired(await call("/v2/agents/new-haiku", { method: "PUT", body: { model: HAIKU_35 } }), "create");
    assert.deepEqual(created, { error: RETIRED });
    assert.equal((await call("/v2/agents/new-haiku")).status, 404, "nothing was created");
    // Bare `claude-*` ids are Anthropic's.
    assert.deepEqual(await expectRetired(await call("/v2/agents/new-haiku", { method: "PUT", body: { model: "claude-3-5-haiku-latest" } }), "bare"), { error: RETIRED });
    // With a first prompt: refused before any run exists.
    assert.deepEqual(await expectRetired(await call("/v2/agents/new-haiku", { method: "PUT", body: { model: HAIKU_35, prompt: "hi", wait: true } }), "create+run"), { error: RETIRED });

    const ok = await call("/v2/agents/updatable", { method: "PUT", body: { model: HAIKU_55 } });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(await expectRetired(await call("/v2/agents/updatable", { method: "PUT", body: { model: HAIKU_35 } }), "update"), { error: RETIRED });
    assert.deepEqual(await expectRetired(await call("/v2/agents/updatable/model", { method: "PATCH", body: { model: HAIKU_35, expectedModel: HAIKU_55 } }), "model patch"), { error: RETIRED });
    assert.equal(((await (await call("/v2/agents/updatable")).json()) as { model: string }).model, HAIKU_55, "the agent keeps its model");

    assert.deepEqual(await expectRetired(await call("/v2/runs", { method: "POST", body: { model: HAIKU_35, input: "hi" } }), "stateless run"), { error: RETIRED });
    assert.deepEqual(await expectRetired(await call("/v2/settings", { method: "PATCH", body: { defaultModel: HAIKU_35 } }), "default"), { error: RETIRED });
    assert.deepEqual(await expectRetired(await call("/v2/definitions/haiku-def", { method: "PUT", body: { model: HAIKU_35 } }), "definition"), { error: RETIRED });
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));
  });

  await t.test("an agent saved before the retirement fails its next run with model_retired, on the run", async () => {
    const res = await call("/v2/agents/legacy-haiku", { method: "PUT", body: { model: HAIKU_55 } });
    assert.equal(res.status, 201, await res.clone().text());
    const { id } = (await res.json()) as { id: string };
    assert.equal((await call("/_test/pin-agent-model", { method: "POST", body: { agentId: id, model: HAIKU_35 } })).status, 200);
    // The agent still reads and can be fixed: an update that leaves the model alone goes through.
    assert.equal((await call("/v2/agents/legacy-haiku", { method: "PUT", body: { instructions: "Be brief." } })).status, 200);

    const run = await call("/v2/agents/legacy-haiku/runs", { method: "POST", body: { prompt: "hello", wait: true } });
    const text = await run.text();
    assert.ok(run.status < 300, text);
    const record = JSON.parse(text) as { id: string; status: string; error?: { code: string; message: string } };
    assert.equal(record.status, "failed");
    assert.deepEqual(record.error, { code: "model_retired", message: MESSAGE });
    const listed = (await (await call(`/v2/agents/legacy-haiku/runs`)).json()) as { runs?: Array<{ id: string; error?: { code: string } }> } | Array<{ id: string; error?: { code: string } }>;
    const runs = Array.isArray(listed) ? listed : listed.runs ?? [];
    assert.equal(runs.find((r) => r.id === record.id)?.error?.code, "model_retired", "the run keeps the error");
    // Nothing reached the provider, under the retired id or any other.
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));

    // Moving the agent to the replacement is the caller's change; afterwards it runs on the model it names.
    assert.equal((await call("/v2/agents/legacy-haiku", { method: "PUT", body: { model: "mock/echo" } })).status, 200);
    const fixed = (await (await call("/v2/agents/legacy-haiku/runs", { method: "POST", body: { prompt: "hello again", wait: true } })).json()) as { status: string };
    assert.equal(fixed.status, "completed");
  });

  await t.test("Claude Managed Agents: agent create and update, and a session on a retired agent, return model_retired", async () => {
    const cma = (path: string, method: string, body?: unknown) => worker.fetch(`${origin}/anthropic/v1${path}`, {
      method,
      headers: {
        "x-api-key": owner.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "managed-agents-2026-04-01",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }) as unknown as Promise<Response>;
    const retiredError = async (res: Response, what: string) => {
      const body = (await expectRetired(res, what)) as { type: string; error: { type: string; message: string } };
      assert.equal(body.error.type, "invalid_request_error", what);
      assert.equal(body.error.message, `model_retired: ${MESSAGE}`, what);
    };
    await retiredError(await cma("/agents", "POST", { name: "haiku", model: "claude-3-5-haiku-latest" }), "cma create");
    await retiredError(await cma("/agents", "POST", { name: "haiku", model: { id: "claude-3-5-haiku-latest", effort: "low" } }), "cma create object");
    const agentRes = await cma("/agents", "POST", { name: "echo", model: "mock/echo" });
    assert.equal(agentRes.status, 200, await agentRes.clone().text());
    const agent = (await agentRes.json()) as { id: string; version: number };
    await retiredError(await cma(`/agents/${agent.id}`, "POST", { version: agent.version, model: "claude-3-5-haiku-latest" }), "cma update");

    const envRes = await cma("/environments", "POST", { name: "default", config: { type: "cloud", networking: { type: "unrestricted" } } });
    assert.equal(envRes.status, 200, await envRes.clone().text());
    const env = (await envRes.json()) as { id: string };
    assert.equal((await call("/_test/pin-cma-agent-model", { method: "POST", body: { tenantId, agentId: agent.id, model: "claude-3-5-haiku-latest" } })).status, 200);
    await retiredError(await cma("/sessions", "POST", { agent: agent.id, environment_id: env.id }), "cma session");
    const sessions = (await (await cma("/sessions", "GET")).json()) as { data: unknown[] };
    assert.equal(sessions.data.length, 0, "no session was created");
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));
  });

  await t.test("OpenAI Agents: agent create and an inline session agent return model_retired", async () => {
    const oai = (path: string, body: unknown) => call(`/openai/v1${path}`, { method: "POST", body });
    for (const [path, body] of [
      ["/agents", { name: "haiku", model: HAIKU_35 }],
      ["/agents/sessions", { environment: { type: "none" }, agent: { model: HAIKU_35 } }],
    ] as const) {
      const res = (await expectRetired(await oai(path, body), path)) as { error: { code: string; message: string } };
      assert.equal(res.error.code, "model_retired", `${path}: ${JSON.stringify(res)}`);
      assert.equal(res.error.message, MESSAGE, path);
    }
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));
  });
});
