/**
 * A model its provider retired, end to end in workerd: listed unavailable with its replacement; refused with
 * `400 model_retired` on the native API (agents, runs, default model, definitions), Claude Managed Agents (agents,
 * sessions) and OpenAI Agents (agents, sessions). Saved model choices resolve to their active replacement for new work.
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

test("retired models: explicitly naming one fails, saved preferences use the replacement", { timeout: 180_000 }, async (t) => {
  // The tenant's own Anthropic endpoint serves only the replacement. Count every attempt, including failed ones.
  const upstreamRequests: Array<{ path: string; model?: unknown }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let model: unknown;
    try {
      model = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: unknown }).model;
    } catch {}
    upstreamRequests.push({ path: req.url ?? "", model });
    if (model === "claude-haiku-5-5") {
      const event = (type: string, data: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        event("message_start", { message: { id: "msg_1", type: "message", role: "assistant", content: [], model, stop_reason: null, usage: { input_tokens: 11, output_tokens: 0 } } }) +
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "replacement reply" } }) +
        event("content_block_stop", { index: 0 }) +
        event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) +
        event("message_stop"),
      );
      return;
    }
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

  await t.test("v3 docs: check Sonnet availability and update an idle session using its stored model", async () => {
    const model = "anthropic/claude-sonnet-5-5";
    const old = "anthropic/claude-sonnet-4-0";
    const detail = await call("/v3/models/" + encodeURIComponent(model));
    assert.equal(detail.status, 200, await detail.clone().text());
    assert.equal((await detail.json() as { available: boolean }).available, true);
    const path = "/v3/sessions/support-42";
    const created = await call("/v3/sessions", { method: "POST", body: { key: "support-42", model: HAIKU_55 } });
    assert.equal(created.status, 201, await created.clone().text());
    const expectedModel = (await (await call(path)).json() as { model: string }).model;
    assert.equal(expectedModel, HAIKU_55);
    const patch = (next: string) => call(path + "/model", { method: "PATCH", body: { model: next, expectedModel } });
    const refused = await expectRetired(await patch(old), "retired Sonnet") as { error: { code: string; replacement: string } };
    assert.equal(refused.error.code, "model_retired");
    assert.equal(refused.error.replacement, model);
    const updated = await patch(model);
    assert.equal(updated.status, 200, await updated.clone().text());
    const result = await updated.json() as { model: string; changed: boolean };
    assert.equal(result.model, model);
    assert.equal(result.changed, true);
    assert.equal((await patch(HAIKU_55)).status, 409, "a stale expectedModel cannot overwrite the change");
    assert.equal(upstreamRequests.length, 0);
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
    // Before adapter setup, even when the runtime has no channel binding.
    assert.deepEqual(await expectRetired(await call("/v2/channels", {
      method: "POST", body: { kind: "telegram", agentConfig: { model: HAIKU_35 } },
    }), "channel creation"), { error: RETIRED });
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));
  });

  await t.test("an agent saved before retirement runs only on its replacement", async () => {
    const res = await call("/v2/agents/legacy-haiku", { method: "PUT", body: { model: HAIKU_55 } });
    assert.equal(res.status, 201, await res.clone().text());
    const { id } = (await res.json()) as { id: string };
    assert.equal((await call("/_test/pin-agent-model", { method: "POST", body: { agentId: id, model: HAIKU_35 } })).status, 200);
    // The agent still reads and can be fixed: an update that leaves the model alone goes through.
    assert.equal((await call("/v2/agents/legacy-haiku", { method: "PUT", body: { instructions: "Be brief." } })).status, 200);
    const updated = await (await call("/v2/agents/legacy-haiku", { method: "PUT", body: {} })).json() as {
      model: string; effectiveModel: string;
    };
    assert.equal(updated.model, HAIKU_35);
    assert.equal(updated.effectiveModel, HAIKU_55);

    const run = await call("/v2/agents/legacy-haiku/runs", { method: "POST", body: { prompt: "hello", wait: true } });
    const text = await run.text();
    assert.ok(run.status < 300, text);
    const record = JSON.parse(text) as { id: string; status: string; text: string; error: unknown };
    assert.equal(record.status, "completed", text);
    assert.equal(record.error, null);
    assert.equal(record.text, "replacement reply");
    type Listed = { id: string; status: string };
    const listed = (await (await call("/v2/agents/legacy-haiku/runs")).json()) as { runs?: Listed[] } | Listed[];
    const runs = Array.isArray(listed) ? listed : listed.runs ?? [];
    assert.equal(runs.find((r) => r.id === record.id)?.status, "completed");
    assert.deepEqual(upstreamRequests.splice(0).map((r) => r.model), ["claude-haiku-5-5"]);

    // An explicit change still wins.
    assert.equal((await call("/v2/agents/legacy-haiku", { method: "PUT", body: { model: "mock/echo" } })).status, 200);
    const fixed = (await (await call("/v2/agents/legacy-haiku/runs", { method: "POST", body: { prompt: "hello again", wait: true } })).json()) as { status: string };
    assert.equal(fixed.status, "completed");
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));
  });

  await t.test("Claude Managed Agents: explicit selections fail and saved agents start sessions with the replacement", async () => {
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
    await retiredError(await cma("/sessions", "POST", {
      agent: { type: "agent_with_overrides", id: agent.id, model: "claude-3-5-haiku-latest" },
      environment_id: env.id,
    }), "cma session override");
    const sessions = (await (await cma("/sessions", "GET")).json()) as { data: unknown[] };
    assert.equal(sessions.data.length, 0, "no session was created");
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));

    const created = await cma("/sessions", "POST", { agent: agent.id, environment_id: env.id });
    assert.equal(created.status, 200, await created.clone().text());
    const session = await created.json() as { id: string; agent: { model: { id: string } } };
    assert.equal(session.agent.model.id, "claude-haiku-5-5");
    const native = await (await call(`/v2/agents/cma_${session.id}`)).json() as { model: string };
    assert.equal(native.model, HAIKU_55);
    const deployment = await cma("/deployments", "POST", {
      name: "stored-haiku", agent: { type: "agent", id: agent.id, version: agent.version }, environment_id: env.id,
      initial_events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }],
    });
    assert.equal(deployment.status, 200, await deployment.clone().text());
    assert.equal(((await deployment.json()) as { agent: { version: number } }).agent.version, agent.version);
    const source = await (await cma(`/agents/${agent.id}`, "GET")).json() as { model: { id: string } };
    assert.equal(source.model.id, "claude-3-5-haiku-latest", "the saved agent version is unchanged");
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

  await t.test("a saved definition supplies its replacement without rewriting the original model", async () => {
    const slug = "legacy-definition";
    const saved = await call(`/v2/definitions/${slug}`, { method: "PUT", body: { model: "mock/echo" } });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal((await call("/_test/pin-definition-model", { method: "POST", body: { tenantId, slug, model: HAIKU_35 } })).status, 200);
    const created = await call("/v2/agents/from-definition", { method: "PUT", body: { definition: slug } });
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal(((await created.json()) as { model: string }).model, HAIKU_55);
    const source = await (await call(`/v2/definitions/${slug}`)).json() as { config: { model: string } };
    assert.equal(source.config.model, HAIKU_35);
    assert.equal(upstreamRequests.length, 0, JSON.stringify(upstreamRequests));
  });

  await t.test("v3 compares a retired parent with its effective model before pagination and reset", async () => {
    const slug = "legacy-parent";
    const post = (path: string, body: object) => call("/v3/" + path, { method: "POST", body });
    const parent = await post("agents", { slug, model: "mock/echo" });
    assert.ok(parent.ok, await parent.clone().text());
    const session = await post("sessions", { key: "legacy-session", agent: slug });
    assert.ok(session.ok, await session.clone().text());
    const { id } = await session.json() as { id: string };
    assert.equal((await call("/_test/pin-definition-model", { method: "POST", body: { tenantId, slug, model: "OpenAI-Responses/GPT-5" } })).status, 200);
    const reset = await post("sessions/reset-models", { modelDiffers: true, agent: slug });
    assert.ok(reset.ok, await reset.clone().text());
    assert.equal((await reset.json() as { switched: number }).switched, 1);
    for (const scope of ["agent=" + slug, "prefix=legacy-session"]) {
      const result = await call("/v3/sessions?modelDiffers=true&" + scope);
      assert.equal((await result.json() as { total: number }).total, 0);
    }
    const preview = await post("sessions/reset-models", { ids: [id], dryRun: true });
    assert.equal((await preview.json() as { wouldSwitch: number }).wouldSwitch, 0);
  });

  await t.test("a retired tenant default resolves for settings and new agents", async () => {
    assert.equal((await call("/_test/pin-default-model", { method: "POST", body: { tenantId, model: HAIKU_35 } })).status, 200);
    const settings = await camel.settings.get();
    assert.equal(settings.defaultModel, HAIKU_55);
    assert.equal(settings.effectiveDefaultModel, HAIKU_55);
    const created = await call("/v2/agents/inherited", { method: "PUT", body: {} });
    assert.equal(created.status, 201, await created.clone().text());
    const run = await call("/v2/agents/inherited/runs", { method: "POST", body: { prompt: "hello", wait: true } });
    const record = await run.json() as { status: string; text: string };
    assert.equal(record.status, "completed", JSON.stringify(record));
    assert.equal(record.text, "replacement reply");
    assert.deepEqual(upstreamRequests.map((r) => r.model), ["claude-haiku-5-5"]);
  });
});
