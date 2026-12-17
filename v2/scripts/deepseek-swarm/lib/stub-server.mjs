// A local stand-in for camelRun's /v2 API, the npm registry and a health URL, for --dry-run and the tests. No network
// beyond 127.0.0.1. It speaks the shapes the runner uses, checked against v2/worker/src (index.ts upsertKeyedAgent and
// the run routes, types.ts RunRecord / RunUsage, errorResponse):
//   PUT    /v2/agents/:key            -> 201 { id, key, model, effectiveModel, created, sandbox }
//   POST   /v2/agents/:idOrKey/runs   -> 200 RunRecord (status "queued")
//   GET    /v2/agents/:idOrKey/runs/:runId -> RunRecord
//   POST   /v2/agents/:idOrKey/abort  -> { aborted }
//   DELETE /v2/agents/:idOrKey        -> 202 { status: "deleting" }
//   GET    /v2/usage?by=agent         -> { days, agents: [{ agentId, agentKey, cost, ... }], otherAgents, unattributed }
//   GET    /registry/:name/:version   -> { name, version, dist: { fileCount, unpackedSize }, scripts }
//   GET    /health                    -> { ok: true } (status and delay configurable)
// Errors are { error: { code, message } } like the Worker's errorResponse.

import { createServer } from "node:http";

/** FNV-1a, so outcomes are stable per key/package across runs. */
export function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The fake registry's truth for a package version: deterministic from the name. */
export function fakeTruth(name, version) {
  const h = hash32(`${name}@${version}`);
  return { fileCount: 3 + (h % 200), unpackedSize: 1000 + (h % 900_000), hasInstallScripts: h % 17 === 0 };
}

const OUTCOMES = ["success", "wrong_answer", "bad_json", "model_error", "container_start_timeout", "spend_limit"];

/**
 * Default scenario: mostly success, a few wrong answers, rare bad JSON. `outcomeFor(key, name, version)` can override.
 */
export function defaultOutcome(key) {
  const h = hash32(key) % 100;
  if (h < 88) return "success";
  if (h < 96) return "wrong_answer";
  return "bad_json";
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

const err = (res, status, code, message, headers) => json(res, status, { error: { code, message } }, headers);

/**
 * startStubServer(opts) -> { url, close, state }
 *   durationMs(key) -> ms a run takes (default 300..1500)
 *   outcomeFor(key, name, version) -> one of OUTCOMES
 *   put429 -> number of leading PUTs that answer 429 (with Retry-After: retryAfterSec)
 *   status5xxEvery -> answer 503 to every Nth PUT (0 = never)
 *   health: { status, delayMs } (mutable through state.health)
 *   requireAuth: reject requests without a bearer token
 */
export async function startStubServer({
  durationMs = (key) => 300 + (hash32(key) % 1200),
  outcomeFor = (key) => defaultOutcome(key),
  put429 = 0,
  retryAfterSec = 0,
  status5xxEvery = 0,
  health = { status: 200, delayMs: 0 },
  requireAuth = true,
} = {}) {
  const state = {
    agents: new Map(), // id -> { id, key, model, deleted }
    byKey: new Map(), // key -> id
    runs: new Map(), // runId -> { agentId, startedAt, prompt, spendLimitUsd, aborted }
    requests: [],
    puts: 0,
    health: { ...health },
    maxConcurrentRuns: 0,
  };
  let seq = 0;

  const agentFor = (idOrKey) => {
    const id = state.agents.has(idOrKey) ? idOrKey : state.byKey.get(idOrKey);
    return id ? state.agents.get(id) : undefined;
  };

  function runRecord(runId) {
    const r = state.runs.get(runId);
    const agent = state.agents.get(r.agentId);
    const elapsed = Date.now() - r.startedAt;
    const dur = durationMs(agent.key);
    const h = hash32(agent.key);
    const fraction = Math.min(1, elapsed / dur);
    const inputTokens = Math.round((18_000 + (h % 30_000)) * fraction);
    const cacheReadTokens = Math.round(inputTokens * 0.7);
    const outputTokens = Math.round((600 + (h % 1500)) * fraction);
    const vmMs = Math.round((1500 + (h % 6000)) * fraction);
    const vmUsd = Number(((vmMs / 1000) * 0.00002056).toFixed(8));
    const agentMs = Math.min(elapsed, dur);
    const tokensUsd = ((inputTokens - cacheReadTokens) * 0.091 + cacheReadTokens * 0.0182 + outputTokens * 0.182) / 1e6;
    const costUsd = Number((tokensUsd + vmUsd + (agentMs / 3.6e6) * 0.05).toFixed(8));
    const usage = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      costUsd,
      vmMs,
      vmUsd,
      agentMs,
      ...(elapsed > dur * 0.2 ? { firstTokenMs: Math.round(dur * 0.1), firstToolMs: Math.round(dur * 0.2) } : {}),
      ...(elapsed > dur * 0.2 ? { vmBootMs: 400 + (h % 4000), vmBootSource: ["image", "snapshot", "warm"][h % 3] } : {}),
    };
    const base = { id: runId, agentId: agent.id, idempotencyKey: r.idempotencyKey ?? null, startedAt: r.startedAt, batchedInto: null, inputs: [], toolCalls: [], filesChanged: [], output: null };
    if (r.aborted) return { ...base, status: "cancelled", endedAt: r.abortedAt, text: "", usage, error: { code: "aborted", message: "Run aborted" } };
    if (elapsed < 50) return { ...base, status: "queued", text: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0, agentMs: 0 }, error: null };
    if (elapsed < dur) return { ...base, status: "running", text: "", usage, error: null };
    const outcome = r.outcome;
    const endedAt = r.startedAt + dur;
    const [name, version] = [r.pkgName, r.pkgVersion];
    const truth = fakeTruth(name, version);
    const reply = { name, version, ...truth, usesChildProcess: false, usesEval: false, networkCalls: [], riskScore: h % 11, oneLine: `stub audit of ${name}` };
    switch (outcome) {
      case "success":
        return { ...base, status: "completed", endedAt, text: "```json\n" + JSON.stringify(reply) + "\n```", usage, error: null };
      case "wrong_answer":
        return { ...base, status: "completed", endedAt, text: JSON.stringify({ ...reply, fileCount: truth.fileCount + 1 }), usage, error: null };
      case "bad_json":
        return { ...base, status: "completed", endedAt, text: "I audited the package and it looks fine.", usage, error: null };
      case "model_error":
        return { ...base, status: "failed", endedAt, text: "", usage, error: { code: "model_error", message: "provider error", providerError: "rate_limited" } };
      case "container_start_timeout":
        return { ...base, status: "failed", endedAt, text: "", usage, error: { code: "container_start_timeout", message: "VM did not start" } };
      case "spend_limit":
        return { ...base, status: "failed", endedAt, text: "", usage, error: { code: "run_spend_limit_exceeded", message: "Run spend limit exceeded" } };
      default:
        return { ...base, status: "failed", endedAt, text: "", usage, error: { code: "internal_error", message: outcome } };
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://stub");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      return err(res, 400, "invalid_request", "bad JSON");
    }
    const auth = req.headers.authorization ?? "";
    state.requests.push({ method: req.method, path: url.pathname, query: url.search, body, hasAuth: auth.startsWith("Bearer ") });
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    if (req.method === "GET" && url.pathname === "/health") {
      if (state.health.delayMs) await new Promise((r) => setTimeout(r, state.health.delayMs));
      return json(res, state.health.status, { ok: state.health.status < 300 });
    }
    if (req.method === "GET" && parts[0] === "registry") {
      const name = parts.length === 4 ? `${parts[1]}/${parts[2]}` : parts[1].replace("%2f", "/");
      const version = parts[parts.length - 1];
      const t = fakeTruth(name, version);
      return json(res, 200, { name, version, dist: { fileCount: t.fileCount, unpackedSize: t.unpackedSize }, scripts: t.hasInstallScripts ? { postinstall: "node setup.js" } : { test: "node test.js" } });
    }
    if (parts[0] !== "v2") return err(res, 404, "not_found", `Route not found: ${req.method} ${url.pathname}`);
    if (requireAuth && !auth.startsWith("Bearer ")) return err(res, 401, "unauthorized", "Missing bearer token");

    // PUT /v2/agents/:key
    if (req.method === "PUT" && parts[1] === "agents" && parts.length === 3) {
      state.puts++;
      if (state.puts <= put429) return err(res, 429, "concurrency_limit_exceeded", "Too many busy agents", retryAfterSec ? { "retry-after": String(retryAfterSec) } : {});
      if (status5xxEvery && state.puts % status5xxEvery === 0) return err(res, 503, "do_update_pending", "retry shortly");
      const key = parts[2];
      if (!body?.model || !Array.isArray(body.builtins)) return err(res, 400, "invalid_request", "model and builtins required");
      let id = state.byKey.get(key);
      const created = !id;
      if (!id) {
        id = `agt_${(++seq).toString(36).padStart(8, "0")}`;
        state.byKey.set(key, id);
      }
      state.agents.set(id, { id, key, model: body.model, deleted: false, config: body });
      const out = { id, key, repoId: `repo_${id}`, branch: "refs/heads/main", model: body.model, effectiveModel: body.model, engine: "pi", created, sandbox: { instanceType: body.sandbox?.instanceType ?? "standard-2" } };
      if (typeof body.prompt === "string") out.run = startRun(id, body.prompt, {});
      return json(res, created ? 201 : 200, out);
    }
    const agent = parts[1] === "agents" && parts[2] ? agentFor(parts[2]) : undefined;
    // POST /v2/agents/:idOrKey/runs
    if (req.method === "POST" && parts[1] === "agents" && parts[3] === "runs" && parts.length === 4) {
      if (!agent || agent.deleted) return err(res, 404, "agent_not_found", "Agent not found");
      if (body?.spendLimitUsd !== undefined && body?.whileRunning === "steer") return err(res, 400, "invalid_request", "spend limit needs whileRunning queue");
      return json(res, 200, startRun(agent.id, body?.prompt ?? "", body ?? {}));
    }
    // GET /v2/agents/:idOrKey/runs/:runId
    if (req.method === "GET" && parts[1] === "agents" && parts[3] === "runs" && parts.length === 5) {
      if (!agent) return err(res, 404, "agent_not_found", "Agent not found");
      if (!state.runs.has(parts[4])) return err(res, 404, "run_not_found", "Run not found");
      return json(res, 200, runRecord(parts[4]));
    }
    if (req.method === "POST" && parts[1] === "agents" && parts[3] === "abort") {
      if (!agent) return err(res, 404, "agent_not_found", "Agent not found");
      let aborted = 0;
      for (const r of state.runs.values()) if (r.agentId === agent.id && !r.aborted && Date.now() - r.startedAt < durationMs(agent.key)) {
        r.aborted = true;
        r.abortedAt = Date.now();
        aborted++;
      }
      return json(res, 200, { aborted });
    }
    if (req.method === "DELETE" && parts[1] === "agents" && parts.length === 3) {
      if (!agent) return err(res, 404, "agent_not_found", "Agent not found");
      agent.deleted = true;
      return json(res, 202, { status: "deleting", agentId: agent.id });
    }
    if (req.method === "GET" && url.pathname === "/v2/usage") {
      const agents = [];
      for (const a of state.agents.values()) {
        let cost = 0;
        for (const [runId, r] of state.runs) if (r.agentId === a.id) cost += runRecord(runId).usage.costUsd;
        agents.push({ agentId: a.id, agentKey: a.key, deleted: a.deleted, cost: Number(cost.toFixed(8)), responses: 1, input: 0, output: 0, vmMs: 0, agentMs: 0, models: [] });
      }
      agents.sort((x, y) => y.cost - x.cost);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      return json(res, 200, { days: [], agents: agents.slice(0, limit), otherAgents: agents.length > limit ? { count: agents.length - limit } : null, unattributed: null, attributedSince: "2026-12-01" });
    }
    return err(res, 404, "not_found", `Route not found: ${req.method} ${url.pathname}`);
  });

  function startRun(agentId, prompt, body) {
    const agent = state.agents.get(agentId);
    const runId = `run_${(++seq).toString(36).padStart(8, "0")}`;
    const m = /`(@?[^@`\s]+)@([^`\s]+)`/.exec(prompt);
    const pkgName = m ? m[1] : "unknown";
    const pkgVersion = m ? m[2] : "0.0.0";
    const outcome = outcomeFor(agent.key, pkgName, pkgVersion);
    if (!OUTCOMES.includes(outcome)) throw new Error(`unknown stub outcome ${outcome}`);
    state.runs.set(runId, { agentId, startedAt: Date.now(), prompt, spendLimitUsd: body.spendLimitUsd, idempotencyKey: body.idempotencyKey, outcome, pkgName, pkgVersion });
    const active = [...state.runs.entries()].filter(([, r]) => !r.aborted && Date.now() - r.startedAt < durationMs(state.agents.get(r.agentId).key)).length;
    state.maxConcurrentRuns = Math.max(state.maxConcurrentRuns, active);
    return runRecord(runId);
  }

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
