#!/usr/bin/env node
// A stub of the camelRun /v2 API for the SDK and CLI tests and the packed-package smoke test. It answers the
// routes the clients call with the shapes v2/docs/API_V2.md and the Worker give (RunRecord, SSE frames
// `id/event/data`, history pages, the error envelope), with no model behind it: a run's reply is
// "echo: <prompt>". A prompt that starts with "[drop]" is a run whose first event stream closes cleanly while the run
// is still running (as a deploy or an evicted Durable Object does); it fails on the next connection. "[reset]" does
// the same but restarts from a checkpoint, retries with different text, and completes successfully. A prompt that
// starts with "[input]" ends waiting on a person (`input_required`); "[402]" and "[429]" are refused with that status.
// A credential key holding "forbidden" answers 403, one holding "ratelimited" 429 with `Retry-After: 7`. Plain JavaScript so it runs under any Node 22, with no build and no dependencies.
//
//   node v2/sdk/test/stub-server.mjs        # prints STUB_URL=http://127.0.0.1:<port> and STUB_KEY=<key>
//   import { startStub } from "./stub-server.mjs"; const stub = await startStub(); … await stub.close();
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

export const STUB_KEY = "cr_live_tnt_stub.key_stub_secret";

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
function error(res, status, code, message) {
  json(res, status, { error: { code, message } });
}
async function readJson(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return undefined; }
}

export async function startStub({ port = 0, host = "127.0.0.1" } = {}) {
  const agents = new Map(); // key -> { summary, runs: Map, events: [], history: [] }
  const deletions = new Map(); // agent id -> AgentDeletion
  const definitions = new Map();
  const tokens = new Map();
  const webhooks = new Map();
  const credentials = new Map(); // key -> { record, value } (the value only so tests can check what arrived)
  let counter = 0;
  const id = (prefix) => `${prefix}_${(++counter).toString(16).padStart(8, "0")}`;
  const requests = [];

  const findAgent = (idOrKey) => {
    for (const agent of agents.values()) if (agent.summary.id === idOrKey || agent.summary.key === idOrKey) return agent;
    return undefined;
  };
  const pushEvent = (agent, runId, type, data) => {
    const event = { seq: agent.events.length + 1, runId, type, data, createdAt: Date.now() };
    agent.events.push(event);
    return event;
  };
  const pushHistory = (agent, runId, role, text) => {
    agent.history.push({ seq: agent.history.length + 1, runId, role, content: { role, content: [{ type: "text", text }] }, tokensEst: Math.ceil(text.length / 4), createdAt: Date.now() });
  };
  /** Finish a run: its events (start, two text deltas, completion) and its two history messages. */
  const settle = (agent, run) => {
    if (run.status === "completed" || run.status === "cancelled" || run.status === "input_required") return;
    const reply = `echo: ${run.prompt}`;
    if (run.prompt.startsWith("[input]")) {
      pushEvent(agent, run.id, "run_started", { runId: run.id });
      pushEvent(agent, run.id, "text_delta", { delta: "need you" });
      run.status = "input_required";
      run.text = "need you";
      run.inputs = [{ id: "inp_1", kind: "question", prompt: "Which branch?" }];
      pushEvent(agent, run.id, "input_required", { status: "input_required", inputs: run.inputs });
      return;
    }
    pushEvent(agent, run.id, "run_started", { runId: run.id });
    const half = Math.ceil(reply.length / 2);
    pushEvent(agent, run.id, "text_delta", { delta: reply.slice(0, half) });
    pushEvent(agent, run.id, "text_delta", { delta: reply.slice(half) });
    run.status = "completed";
    run.text = reply;
    run.output = run.outputSchema ? { echo: run.prompt } : null;
    run.usage = { inputTokens: 10, outputTokens: 5, costUsd: 0, vmMs: 0, agentMs: 1 };
    pushEvent(agent, run.id, "run_completed", { status: "completed", text: reply });
    pushHistory(agent, run.id, "user", run.prompt);
    pushHistory(agent, run.id, "assistant", reply);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const ifNoneMatch = req.headers["if-none-match"];
    requests.push({ method, path, search: url.search, ifNoneMatch, ...(req.headers.traceparent && { traceparent: req.headers.traceparent }) });
    if (path === "/health") return json(res, 200, { ok: true });
    const smokeSession = method === "GET" && path === "/v3/sessions/smoke";
    if (!smokeSession && !path.startsWith("/v2/")) return error(res, 410, "V1_OPERATION_RETIRED", "The v1 API was retired");
    if (req.headers.authorization !== `Bearer ${STUB_KEY}`) return error(res, 401, "unauthorized", "Invalid API key");
    if (smokeSession) {
      return json(res, 200, { id: "agt_smoke", key: "smoke", kind: "customer", state: "idle", agent: null, agentId: null, agentName: null, agentRevision: null });
    }
    const parts = path.split("/").slice(2).map(decodeURIComponent); // after "/v2"
    const body = method === "GET" || method === "DELETE" ? {} : await readJson(req);
    if (body === undefined) return error(res, 400, "invalid_json", "Request body must be JSON");
    if (method !== "GET" && method !== "DELETE") requests.at(-1).body = body;

    if (method === "GET" && path === "/v2/me") {
      return json(res, 200, { tenantId: "tnt_stub", name: "Stub tenant", balanceUsd: 5, tier: "free", busyAgents: { active: 0, limit: 5 } });
    }
    if (method === "GET" && path === "/v2/models") {
      const all = [
        { id: "azure/gpt-6.1-terra", provider: "azure", available: true },
        { id: "openrouter/meta/muse-ember", provider: "openrouter", available: true },
        { id: "anthropic/claude-stub", provider: "anthropic", available: false, unavailableReason: "provider_key_missing" },
        { id: "openai/gpt-5-nano", provider: "openai", available: false, unavailableReason: "model_retired", retiredOn: "2026-12-11", replacement: "openai/gpt-6-luna" },
      ];
      const provider = url.searchParams.get("provider");
      const include = url.searchParams.get("include") === "unavailable";
      return json(res, 200, all.filter((m) => (!provider || m.provider === provider) && (include || m.available)));
    }
    if (parts[0] === "tokens") {
      if (method === "POST" && parts.length === 1) {
        const token = { id: id("key"), name: body.name ?? null, prefix: "cr_live_tnt_stub", scopes: body.scopes ?? ["*"], createdAt: Date.now() };
        tokens.set(token.id, token);
        return json(res, 200, { ...token, apiKey: `cr_live_tnt_stub.${token.id}_secret` });
      }
      if (method === "GET" && parts.length === 1) return json(res, 200, { tokens: [...tokens.values()] });
      if (method === "DELETE" && parts.length === 2) return json(res, 200, { deleted: tokens.delete(parts[1]) });
    }
    if (parts[0] === "webhooks") {
      if (method === "POST" && parts.length === 1) {
        const hook = { id: id("wh"), url: body.url, events: body.events ?? ["*"], enabled: true, createdAt: Date.now() };
        webhooks.set(hook.id, hook);
        return json(res, 200, { ...hook, secret: body.secret ?? "whsec_stub_secret" });
      }
      if (method === "GET" && parts.length === 1) return json(res, 200, { webhooks: [...webhooks.values()] });
      if (method === "PATCH" && parts.length === 2) {
        const hook = webhooks.get(parts[1]);
        if (!hook) return error(res, 404, "not_found", "Webhook not found");
        for (const field of ["url", "events", "enabled"]) {
          if (field in body) hook[field] = body[field];
        }
        return json(res, 200, hook);
      }
      if (method === "DELETE" && parts.length === 2) return json(res, 200, { deleted: webhooks.delete(parts[1]) });
      if (method === "POST" && parts.length === 3 && parts[2] === "test") {
        if (!webhooks.has(parts[1])) return error(res, 404, "not_found", "Webhook not found");
        return json(res, 200, { delivery: {
          at: 1_700_000_000_000, eventId: "evt_test", eventType: "webhook.test", ok: true,
          status: 200, error: null, attempt: 1, durationMs: 3,
        } });
      }
    }
    if (parts[0] === "credentials" && method === "PUT" && parts.length === 2) {
      const key = parts[1];
      if (key.includes("forbidden")) return error(res, 403, "forbidden", "This key cannot write credentials");
      if (key.includes("ratelimited")) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "7" });
        return res.end(JSON.stringify({ error: { code: "rate_limited", message: "Too many requests." } }));
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(key)) return error(res, 400, "invalid_request", "Invalid credential key");
      const existing = credentials.get(key);
      if (!existing && typeof body.value !== "string") return error(res, 400, "credential_value_required", "A new credential needs a value");
      if (typeof body.value === "string" && (body.value.length < 8 || /[\r\n\0]/.test(body.value))) return error(res, 400, "invalid_request", "value: 8 to 8192 characters, no line break");
      const now = Date.now();
      const record = {
        key, id: existing?.record.id ?? id("crd"), envName: body.envName ?? existing?.record.envName, allowedHosts: body.allowedHosts ?? existing?.record.allowedHosts,
        inject: body.inject ?? existing?.record.inject ?? ["header"], description: body.description ?? existing?.record.description ?? null, metadata: {},
        createdAt: existing?.record.createdAt ?? now, updatedAt: now, rotatedAt: body.value ? now : existing?.record.rotatedAt,
      };
      credentials.set(key, { record, value: body.value ?? existing?.value });
      return json(res, existing ? 200 : 201, record);
    }
    if (method === "POST" && path === "/v2/runs") {
      if (typeof body.input !== "string" && !Array.isArray(body.input)) return error(res, 400, "invalid_request", "input is required");
      const text = `echo: ${typeof body.input === "string" ? body.input : JSON.stringify(body.input)}`;
      return json(res, 200, { id: id("run"), status: "completed", text, output: body.outputSchema ? { echo: body.input } : null, usage: { inputTokens: 3, outputTokens: 3, costUsd: 0 }, error: null });
    }
    if (method === "POST" && path === "/v2/decisions") {
      if (!Array.isArray(body.choices) || body.choices.length === 0) return error(res, 400, "invalid_request", "choices is required");
      const scores = Object.fromEntries(body.choices.map((c, i) => [c, i === 0 ? 0.9 : 0.1 / (body.choices.length - 1)]));
      return json(res, 200, { choice: body.choices[0], confidence: 0.9, scores, costUsd: 0, model: body.model ?? "cloudflare/clef-2" });
    }

    if (parts[0] === "definitions" && method === "PUT" && parts.length === 2) {
      const slug = parts[1];
      if (ifNoneMatch === "*" && definitions.has(slug)) return error(res, 412, "definition_exists", `Definition '${slug}' already exists`);
      definitions.set(slug, body);
      return json(res, 200, { slug, config: body, updatedAt: Date.now() });
    }
    if (parts[0] === "agents") {
      if (method === "GET" && parts.length === 1) return json(res, 200, { agents: [...agents.values()].map((a) => a.summary) });
      const key = parts[1];
      // A deletion answers after the agent is gone: the first status read says deleting, the next deleted.
      if (method === "GET" && parts.length === 3 && parts[2] === "deletion" && deletions.has(key)) {
        const d = deletions.get(key);
        const out = { ...d };
        if (d.status === "deleting") { d.status = "deleted"; d.deletedAt = Date.now(); }
        return json(res, 200, out);
      }
      if (method === "PUT" && parts.length === 2) {
        const existing = agents.get(key);
        const config = { ...body };
        if (existing) {
          if (ifNoneMatch === "*") return error(res, 412, "agent_exists", `Agent '${key}' already exists`);
          existing.config = config;
          existing.summary = { ...existing.summary, model: config.model ?? existing.summary.model, created: false };
          return json(res, 200, existing.summary);
        }
        const summary = { id: id("agt"), key, agentToken: `agt_tok_tnt_stub.${key}.secret`, repoId: id("repo"), branch: "refs/heads/main", model: config.model ?? "azure/gpt-6.1-terra", language: null, created: true };
        agents.set(key, { summary, config, runs: new Map(), events: [], history: [] });
        return json(res, 200, summary);
      }
      const agent = findAgent(key);
      if (!agent) return error(res, 404, "agent_not_found", `Agent '${key}' not found`);
      if (parts.length === 2 && method === "GET") return json(res, 200, { ...agent.summary, ...agent.config });
      if (parts.length === 2 && method === "DELETE") {
        agents.delete(agent.summary.key);
        const deletion = {
          object: "agent_deletion", agentId: agent.summary.id, agentKey: agent.summary.key, status: "deleting",
          deletionId: `delete-agent-${agent.summary.id}`, statusUrl: `/v2/agents/${agent.summary.id}/deletion`,
          requestedAt: Date.now(), deletedAt: null, workflowState: "running", error: null,
        };
        deletions.set(agent.summary.id, { ...deletion });
        return json(res, 202, deletion);
      }
      const sub = parts[2];
      if (sub === "runs" && method === "POST" && parts.length === 3) {
        if (typeof body.prompt !== "string" || !body.prompt) return error(res, 400, "invalid_request", "prompt is required");
        if (body.prompt.startsWith("[402]")) return error(res, 402, "monthly_cap_exceeded", "The account's monthly cap is reached");
        if (body.prompt.startsWith("[429]")) return error(res, 429, "concurrency_limit_exceeded", "Too many busy agents");
        if (body.idempotencyKey) for (const run of agent.runs.values()) if (run.idempotencyKey === body.idempotencyKey) return json(res, 200, run.record());
        const run = {
          id: id("run"), prompt: body.prompt, idempotencyKey: body.idempotencyKey, outputSchema: body.outputSchema, status: "queued", text: "", output: null, usage: null, polls: 0,
          drop: body.prompt.startsWith("[drop]"), reset: body.prompt.startsWith("[reset]"), connections: 0, error: null,
          record() { return { id: this.id, agentId: agent.summary.id, status: this.status, text: this.text, output: this.output, batchedInto: null, inputs: this.inputs ?? [], toolCalls: [], filesChanged: [], usage: this.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0, agentMs: 0 }, error: this.error }; },
        };
        agent.runs.set(run.id, run);
        pushEvent(agent, run.id, "run_queued", { runId: run.id });
        // `wait: true` answers still running: the client polls GET runs/:id, which settles it on the second poll.
        return json(res, 200, run.record());
      }
      if (sub === "runs" && method === "GET" && parts.length === 4) {
        const run = agent.runs.get(parts[3]);
        if (!run) return error(res, 404, "run_not_found", `Run '${parts[3]}' not found`);
        run.polls++;
        if (run.drop || run.reset) {
          if (run.status === "queued") run.status = "running";
        } else if (!["completed", "cancelled", "input_required"].includes(run.status)) {
          if (run.polls >= 2) settle(agent, run); else run.status = "running";
        }
        return json(res, 200, run.record());
      }
      if (sub === "runs" && method === "POST" && parts.length === 5 && parts[4] === "cancel") {
        const run = agent.runs.get(parts[3]);
        if (!run) return error(res, 404, "run_not_found", `Run '${parts[3]}' not found`);
        // As the Worker does: cancelling a cancelled run answers it again; a completed or failed one is a 409.
        if (run.status === "cancelled") return json(res, 200, run.record());
        if (run.status === "completed" || run.status === "failed") return error(res, 409, "run_changed", `Run '${run.id}' is already ${run.status}`);
        run.status = "cancelled";
        pushEvent(agent, run.id, "run_cancelled", { status: "cancelled" });
        return json(res, 200, run.record());
      }
      if (sub === "events" && method === "GET") {
        const after = Number(url.searchParams.get("after") ?? 0);
        const runId = url.searchParams.get("runId");
        const run = runId ? agent.runs.get(runId) : undefined;
        if (run?.drop || run?.reset) {
          // First connection: the run starts and the stream closes cleanly mid-run.
          run.connections++;
          if (run.connections === 1) {
            run.status = "running";
            pushEvent(agent, run.id, "run_started", { runId: run.id });
            pushEvent(agent, run.id, "text_delta", { delta: "partial" });
          } else if (run.status === "running" && run.reset) {
            pushEvent(agent, run.id, "text_reset", { text: "" });
            pushEvent(agent, run.id, "text_delta", { delta: "kept draft" });
            pushEvent(agent, run.id, "text_reset", { text: "kept " });
            pushEvent(agent, run.id, "text_delta", { delta: "reply" });
            run.status = "completed";
            run.text = "kept reply";
            pushEvent(agent, run.id, "run_completed", { status: run.status, text: run.text });
          } else if (run.status === "running") {
            pushEvent(agent, run.id, "text_delta", { delta: " more" });
            run.status = "failed";
            run.error = { code: "model_error", message: "boom" };
            pushEvent(agent, run.id, "run_failed", { status: "failed", error: run.error });
          }
        } else if (run) settle(agent, run);
        const events = agent.events.filter((e) => e.seq > after && (!runId || e.runId === runId));
        if (!(req.headers.accept ?? "").includes("text/event-stream")) {
          return json(res, 200, { events, nextAfter: events.at(-1)?.seq ?? after });
        }
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
        res.write(": connected\n\n");
        for (const event of events) {
          res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          if (event === events[1]) res.write(": heartbeat\n\n");
        }
        return res.end();
      }
      if (sub === "history" && method === "GET") {
        const after = Number(url.searchParams.get("after") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const messages = agent.history.filter((m) => m.seq > after).slice(0, limit);
        return json(res, 200, { messages, compaction: null, nextAfter: messages.at(-1)?.seq ?? after });
      }
      if (sub === "abort" && method === "POST") return json(res, 200, { aborted: false });
    }
    return error(res, 404, "not_found", `No stub route for ${method} ${path}`);
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const url = `http://${host}:${typeof address === "object" && address ? address.port : port}`;
  return {
    url,
    key: STUB_KEY,
    requests,
    credentials,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const stub = await startStub({ port: Number(process.env.PORT ?? 0) });
  process.stdout.write(`STUB_URL=${stub.url}\nSTUB_KEY=${stub.key}\n`);
  const stop = () => { void stub.close().then(() => process.exit(0)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
