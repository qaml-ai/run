#!/usr/bin/env node
/**
 * Latency probe for the OpenAI Agents facade (`/openai/v1/agents/*`) against the Managed Agents facade and native /v2.
 *
 *   CAMEL_KEY=cr_live_… node scripts/openai-latency-probe.mjs [--base https://run.camelai.com] [--trials 6] [--model gpt-5.5]
 *        [--phases primitives,create,stream,cma] [--prompt-file usgs-prompt.txt]
 *
 * Prints one JSON line per sample and a summary (medians) at the end. The key is read from the environment and never
 * printed. Sessions are deleted at the end.
 *
 * Phases:
 *   primitives  GET /v2/health (no Durable Object), GET /openai/v1/agents/:id (auth + one TenantDO read), a native PUT
 *               of a new keyed agent (one TenantDO call + a new AgentDO)
 *   create      POST /openai/v1/agents/sessions without input: HTTP time and Server-Timing
 *   stream      POST /openai/v1/agents/sessions with input and stream: true, as the benchmark does: response headers,
 *               then each lifecycle event (agent.session.created, turn.created, turn.in_progress, the first
 *               output_text.delta, turn.completed, agent.session.idle), measured from the request
 *   cma         POST /anthropic/v1/sessions for comparison (HTTP time and Server-Timing)
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const BASE = opt("base", "https://run.camelai.com").replace(/\/$/, "");
const TRIALS = Number(opt("trials", "6"));
const MODEL = opt("model", "gpt-5.5");
const PHASES = opt("phases", "primitives,create,stream,cma").split(",");
const PROMPT = opt("prompt-file", null) ? readFileSync(opt("prompt-file"), "utf8") : "Reply with the single word: ok";
const KEY = process.env.CAMEL_KEY;
if (!KEY) throw new Error("CAMEL_KEY is required");

const H = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const CMA_H = { ...H, "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" };
const now = () => performance.now();
const ms = (t) => Math.round(now() - t);
const samples = {};
function record(name, value, extra = {}) {
  if (value === null || value === undefined) {
    console.log(JSON.stringify({ name, missing: true, ...extra }));
    return;
  }
  (samples[name] ??= []).push(value);
  console.log(JSON.stringify({ name, ms: value, ...extra }));
}
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

async function call(method, path, body, headers = H) {
  const t = now();
  const res = await fetch(`${BASE}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  const elapsed = ms(t);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return { json, ms: elapsed, timing: res.headers.get("server-timing"), ray: res.headers.get("cf-ray") };
}

/** POST with `stream: true`: ms from the request to the response headers and to the first event of each type. */
async function streamCreate(body) {
  const t = now();
  const res = await fetch(`${BASE}/openai/v1/agents/sessions`, { method: "POST", headers: { ...H, accept: "text/event-stream" }, body: JSON.stringify(body) });
  const headersMs = ms(t);
  if (!res.ok) throw new Error(`stream create → ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const first = {};
  let sessionId = null;
  let deltas = 0;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = setTimeout(() => reader.cancel().catch(() => {}), 60_000);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
        if (!data || data === "[DONE]") continue;
        let ev;
        try {
          ev = JSON.parse(data);
        } catch {
          continue;
        }
        const at = ms(t);
        if (ev.type === "agent.session.turn.output_text.delta") deltas++;
        first[ev.type] ??= at;
        if (ev.type === "agent.session.created") sessionId = ev.session?.id ?? null;
      }
    }
  } finally {
    clearTimeout(deadline);
  }
  return { headersMs, first, sessionId, deltas, timing: res.headers.get("server-timing"), ray: res.headers.get("cf-ray") };
}

const brand = `oai-latency-probe-${Date.now().toString(36)}`;
const system = "Follow the user request literally. Be concise. Use the named application tool only if the user explicitly requests it. Never guess a tool result.";
const sessions = [];
const cmaSessions = [];

async function main() {
  const agent = (await call("POST", "/openai/v1/agents", { model: MODEL, name: brand, instructions: system, reasoning: { effort: "low" }, service_tier: "default", tools: [] })).json;

  if (PHASES.includes("primitives")) {
    for (let i = 0; i < TRIALS; i++) {
      record("health", (await call("GET", "/v2/health")).ms);
      record("oai_get_agent", (await call("GET", `/openai/v1/agents/${agent.id}`)).ms);
      const key = `${brand}-put-${i}`;
      record("v2_put_new_agent", (await call("PUT", `/v2/agents/${key}`, { model: `openai/${MODEL}`, instructions: system, builtins: [], tools: [], mcpServers: [] })).ms);
      await call("DELETE", `/v2/agents/${key}`).catch(() => {});
    }
  }

  if (PHASES.includes("create")) {
    for (let i = 0; i < TRIALS; i++) {
      const r = await call("POST", "/openai/v1/agents/sessions", { agent_id: agent.id, environment: { type: "none" }, spend_control: { limit: 50 } });
      sessions.push(r.json.id);
      record("oai_create", r.ms, { timing: r.timing, ray: r.ray });
    }
  }

  if (PHASES.includes("stream")) {
    for (let i = 0; i < TRIALS; i++) {
      const r = await streamCreate({ agent_id: agent.id, environment: { type: "none" }, input: PROMPT, stream: true, stream_options: { include_obfuscation: false }, spend_control: { limit: 50 } });
      if (r.sessionId) sessions.push(r.sessionId);
      const f = r.first;
      record("stream_headers", r.headersMs, { timing: r.timing, ray: r.ray });
      record("stream_session_created", f["agent.session.created"]);
      record("stream_turn_created", f["agent.session.turn.created"]);
      record("stream_turn_in_progress", f["agent.session.turn.in_progress"]);
      record("stream_first_delta", f["agent.session.turn.output_text.delta"], { deltas: r.deltas });
      record("stream_turn_completed", f["agent.session.turn.completed"]);
      record("stream_idle", f["agent.session.idle"]);
    }
  }

  if (PHASES.includes("cma")) {
    const cmaAgent = (await call("POST", "/anthropic/v1/agents", { name: brand, model: { id: "claude-sonnet-5-5", effort: { type: "low" } }, system, tools: [] }, CMA_H)).json;
    const env = (await call("POST", "/anthropic/v1/environments", { name: brand, config: { type: "cloud" } }, CMA_H)).json;
    for (let i = 0; i < TRIALS; i++) {
      const r = await call("POST", "/anthropic/v1/sessions", { agent: cmaAgent.id, environment_id: env.id, title: brand }, CMA_H);
      cmaSessions.push(r.json.id);
      record("cma_create", r.ms, { timing: r.timing, ray: r.ray });
    }
  }
}

try {
  await main();
} finally {
  for (const id of sessions) await call("DELETE", `/openai/v1/agents/sessions/${id}`).catch(() => {});
  for (const id of cmaSessions) await call("DELETE", `/anthropic/v1/sessions/${id}`, undefined, CMA_H).catch(() => {});
  const summary = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, { p50: median(v), min: Math.min(...v), max: Math.max(...v), n: v.length }]));
  console.log(JSON.stringify({ summary }, null, 1));
}
