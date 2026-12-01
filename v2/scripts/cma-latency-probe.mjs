#!/usr/bin/env node
/**
 * Latency probe for the Claude Managed Agents facade (`/anthropic/v1/*`) against native `/v2`.
 *
 *   CAMEL_KEY=cr_live_… node scripts/cma-latency-probe.mjs [--base https://run.camelai.com] [--trials 8] [--model claude-sonnet-5-5]
 *
 * Prints one JSON line per sample and a summary (medians) at the end. The key is read from the environment and never
 * printed. Every phase uses fresh sessions; nothing is left running (sessions are deleted at the end).
 *
 * Phases:
 *   primitives  GET /v2/health (no Durable Object), GET /anthropic/v1/agents/:id (auth + one TenantDO read),
 *               GET /v2/agents/:key (one TenantDO call + one AgentDO read)
 *   create      POST /anthropic/v1/sessions (with a budget, as the head-to-head did)
 *   text        open the session stream, send a user.message: send HTTP time, first agent.message, idle
 *   native      POST /v2/agents/:key/runs on the same keyed agent: HTTP time, first text_delta, run_completed
 *   tool        a custom tool: send → requires_action; tool result HTTP time → idle
 */
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const BASE = opt("base", "https://run.camelai.com").replace(/\/$/, "");
const TRIALS = Number(opt("trials", "8"));
const MODEL = opt("model", "claude-sonnet-5-5");
const PHASES = (opt("phases", "primitives,create,text,native,tool")).split(",");
const KEY = process.env.CAMEL_KEY;
if (!KEY) throw new Error("CAMEL_KEY is required");

const H = { authorization: `Bearer ${KEY}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" };
const now = () => performance.now();
const ms = (t) => Math.round(now() - t);
const samples = {};
function record(name, value, extra = {}) {
  if (value === null) { console.log(JSON.stringify({ name, timeout: true })); return; }
  (samples[name] ??= []).push(value);
  console.log(JSON.stringify({ name, ms: value, ...extra }));
}
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

async function call(method, path, body) {
  const t = now();
  const res = await fetch(`${BASE}${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  const elapsed = ms(t);
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return { json, ms: elapsed, timing: res.headers.get("server-timing") };
}

/** An SSE reader: resolves `waitFor(pred)` with the ms since `mark()` when an event matching `pred` arrives. */
async function openSse(path) {
  const ctrl = new AbortController();
  const t = now();
  const res = await fetch(`${BASE}${path}`, { headers: { ...H, accept: "text/event-stream" }, signal: ctrl.signal });
  if (!res.ok) throw new Error(`stream ${path} → ${res.status}`);
  const openMs = ms(t);
  const waiters = [];
  const seen = [];
  let markAt = now();
  (async () => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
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
          if (!data) continue;
          let ev;
          try { ev = JSON.parse(data); } catch { continue; }
          const at = Math.round(now() - markAt);
          seen.push({ at, ev });
          for (const w of [...waiters]) if (w.pred(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(at); }
        }
      }
    } catch {}
  })();
  return {
    openMs,
    mark() { markAt = now(); seen.length = 0; },
    waitFor(pred, timeoutMs = 20_000) {
      const hit = seen.find((s) => pred(s.ev));
      if (hit) return Promise.resolve(hit.at);
      return new Promise((resolve) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); resolve(null); } }, timeoutMs);
      });
    },
    close() { ctrl.abort(); },
  };
}

const budget = { type: "limit", max_list_cost: { amount: "25", currency: "USD" } };
const model = { id: MODEL, effort: { type: "low" } };
const system = "Follow the user request literally. Be concise. Use the named tool only if the user explicitly asks for it.";
const lookup = {
  type: "custom", name: "lookup_order", description: "Look up a synthetic order and return its dispatch code.",
  input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
};
const brand = `latency-probe-${Date.now().toString(36)}`;
const sessions = [];

async function main() {
  const plain = (await call("POST", "/anthropic/v1/agents", { name: `${brand}-text`, model, system, tools: [] })).json;
  const tool = (await call("POST", "/anthropic/v1/agents", { name: `${brand}-tool`, model, system, tools: [lookup] })).json;
  const env = (await call("POST", "/anthropic/v1/environments", { name: brand, config: { type: "cloud" } })).json;
  const newSession = async (agentId) => {
    const r = await call("POST", "/anthropic/v1/sessions", { agent: agentId, environment_id: env.id, title: brand, budget });
    sessions.push(r.json.id);
    return r;
  };

  if (PHASES.includes("primitives")) {
    const s = (await newSession(plain.id)).json;
    for (let i = 0; i < TRIALS * 2; i++) {
      record("health", (await call("GET", "/v2/health")).ms);
      record("cma_get_agent", (await call("GET", `/anthropic/v1/agents/${plain.id}`)).ms);
      record("cma_get_session", (await call("GET", `/anthropic/v1/sessions/${s.id}`)).ms);
      record("v2_get_agent", (await call("GET", `/v2/agents/cma_${s.id}`)).ms);
      record("v2_get_inputs", (await call("GET", `/v2/agents/cma_${s.id}/inputs`)).ms);
      // A native keyed-agent upsert with the config a session makes: one TenantDO call, then a new AgentDO.
      const key = `${brand}-put-${i}`;
      const put = await call("PUT", `/v2/agents/${key}`, { model: `anthropic/${MODEL}`, instructions: system, builtins: [], approvalRequired: [], tools: [], mcpServers: [], skills: [], queue: { mode: "each", windowMs: 0 }, thinkingLevel: "low" });
      record("v2_put_new_agent", put.ms);
      record("v2_put_existing_agent", (await call("PUT", `/v2/agents/${key}`, { instructions: system })).ms);
      await call("DELETE", `/v2/agents/${key}`).catch(() => {});
    }
  }

  if (PHASES.includes("create")) {
    for (let i = 0; i < TRIALS * 2; i++) {
      const r = await newSession(plain.id);
      record("create", r.ms, r.timing ? { timing: r.timing } : {});
    }
  }

  if (PHASES.includes("text") || PHASES.includes("native")) {
    for (let i = 0; i < TRIALS; i++) {
      const s = (await newSession(plain.id)).json;
      if (PHASES.includes("text")) {
        const st = await openSse(`/anthropic/v1/sessions/${s.id}/events/stream`);
        record("stream_open", st.openMs);
        for (const [label, prompt] of [["first", "Reply with the single word: ok"], ["followup", "Reply with the single word: done"]]) {
          st.mark();
          const sent = call("POST", `/anthropic/v1/sessions/${s.id}/events`, { events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] });
          const text = st.waitFor((e) => e.type === "agent.message");
          const idle = st.waitFor((e) => e.type === "session.status_idle");
          const r = await sent;
          record(`send_${label}`, r.ms, r.timing ? { timing: r.timing } : {});
          record(`text_${label}`, await text);
          record(`idle_${label}`, await idle);
        }
        st.close();
      }
      if (PHASES.includes("native")) {
        const ag = (await call("GET", `/v2/agents/cma_${s.id}`)).json;
        const st = await openSse(`/v2/agents/${ag.id}/events?follow=1&after=0`);
        await new Promise((r) => setTimeout(r, 300)); // let the replay drain
        st.mark();
        const r = await call("POST", `/v2/agents/${ag.id}/runs`, { prompt: "Reply with the single word: ok", whileRunning: "queue", wait: false, spendLimitUsd: 0.2 });
        const runId = r.json.id ?? r.json.runId;
        const delta = st.waitFor((e) => e.type === "text_delta" && e.runId === runId);
        const done = st.waitFor((e) => e.type === "run_completed" && e.runId === runId);
        record("native_send", r.ms);
        record("native_first_delta", await delta);
        record("native_completed", await done);
        st.close();
      }
    }
  }

  if (PHASES.includes("tool")) {
    for (let i = 0; i < TRIALS; i++) {
      const s = (await newSession(tool.id)).json;
      const st = await openSse(`/anthropic/v1/sessions/${s.id}/events/stream`);
      st.mark();
      const useP = st.waitFor((e) => e.type === "agent.custom_tool_use");
      const actionP = st.waitFor((e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action");
      let useEvent;
      const grab = st.waitFor((e) => { if (e.type === "agent.custom_tool_use") { useEvent = e; return true; } return false; });
      const r = await call("POST", `/anthropic/v1/sessions/${s.id}/events`, { events: [{ type: "user.message", content: [{ type: "text", text: "Call lookup_order with id A1, then reply with the code only." }] }] });
      record("tool_send", r.ms, r.timing ? { timing: r.timing } : {});
      await useP; await grab;
      record("tool_requires_action", await actionP);
      st.mark();
      const idleP = st.waitFor((e) => e.type === "session.status_idle" && e.stop_reason?.type !== "requires_action");
      const msgP = st.waitFor((e) => e.type === "agent.message");
      const rr = await call("POST", `/anthropic/v1/sessions/${s.id}/events`, { events: [{ type: "user.custom_tool_result", custom_tool_use_id: useEvent.id, content: [{ type: "text", text: "DISPATCH-7" }] }] });
      record("tool_result_send", rr.ms, rr.timing ? { timing: rr.timing } : {});
      record("tool_result_text", await msgP);
      record("tool_result_idle", await idleP);
      st.close();
    }
  }
}

try {
  await main();
} finally {
  for (const id of sessions) await call("DELETE", `/anthropic/v1/sessions/${id}`).catch(() => {});
  const summary = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, { p50: median(v), min: Math.min(...v), max: Math.max(...v), n: v.length }]));
  console.log(JSON.stringify({ summary }, null, 1));
}
