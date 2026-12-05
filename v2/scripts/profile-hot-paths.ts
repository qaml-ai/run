#!/usr/bin/env node
/**
 * CPU profiles of the Worker's request hot paths, locally in workerd (docs/perf/worker-profile-2026-12-05.md).
 *
 * Starts the Worker from source (`unstable_startWorker`, as the E2E tests do) with its DevTools inspector open, and
 * for each scenario runs a few warm-up iterations, then `--iterations` more under the V8 sampling profiler
 * (`Profiler.start`, 100 µs). The Worker and its Durable Objects share one isolate in local workerd, so one profile
 * holds the front Worker, TenantDO and AgentDO. Each scenario's profile goes to `<out>/<scenario>.cpuprofile`, and a
 * summary prints the CPU per iteration (non-idle samples) with the top self and inclusive frames, mapped through
 * the dev bundle's source map. Models are `mock/*` or a local fake Anthropic upstream on the tenant's own key: no
 * network, no customer data. Run from v2/ on a pool or throwaway sprite, not on a laptop that is doing other work:
 *
 *   node --experimental-strip-types scripts/profile-hot-paths.ts [--iterations 20] [--out .perf/hot] [--only a,b]
 *     [--deltas 200] [--sql-counts]
 *
 * `--deltas`: text deltas in the fake upstream's answer. `--sql-counts`: SQL statements per iteration, from a locally
 * patched Worker (below). PROFILE_LOG=1 shows the Worker's logs (a build error otherwise just hangs the start).
 *
 * Numbers are local workerd CPU on whatever machine runs it: compare scenarios with each other and before/after a
 * change on the same machine, never with production's `cpuTime`.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { unstable_startWorker } from "wrangler";

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : dflt;
};
const ITER = Number(opt("iterations", "20"));
const OUT = resolve(opt("out", ".perf/hot"));
const ONLY = opt("only", "").split(",").filter(Boolean);
const DELTAS = Number(opt("deltas", "200"));
mkdirSync(OUT, { recursive: true });

const ADMIN_SECRET = "profile-admin-secret";
const VAULT_SECRET = "profile-vault-secret-32-bytes-minimum!!";

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => res(typeof a === "object" && a ? a.port : 0));
    });
  });
}

// ---- A fake Anthropic upstream: one streamed answer of DELTAS text deltas. ----
const upstream = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-haiku-4-5", stop_reason: null, usage: { input_tokens: 50, output_tokens: 0 } } }));
    res.write(ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    for (let i = 0; i < DELTAS; i++) res.write(ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `word${i} ` } }));
    res.write(ev("content_block_stop", { type: "content_block_stop", index: 0 }));
    res.write(ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: DELTAS } }));
    res.end(ev("message_stop", { type: "message_stop" }));
  });
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

// ---- The Worker, from source, with its inspector. ----
const tempDir = mkdtempSync(join(tmpdir(), "camelrun-profile-"));
const configPath = join(tempDir, "wrangler.json");
writeFileSync(configPath, JSON.stringify({
  name: "camelrun-profile",
  main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
  compatibility_date: "2026-11-05",
  compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
  vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", CAMELFS_PREWARM: "off" },
  durable_objects: { bindings: [
    { name: "TENANT_DO", class_name: "TenantDO" },
    { name: "AGENT_DO", class_name: "AgentDO" },
    { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
  ] },
  workflows: [{ name: "profile-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
  migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] }],
}));
const workerPort = await freePort();
const inspectorPort = await freePort();
const worker = await unstable_startWorker({
  config: configPath,
  dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, inspector: { port: inspectorPort }, logLevel: process.env.PROFILE_LOG ? "log" : "none" },
});
const base = `http://127.0.0.1:${workerPort}`;
for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
  try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 50));
}

// ---- CDP over the inspector. ----
const targets = (await (await fetch(`http://127.0.0.1:${inspectorPort}/json`)).json()) as Array<{ webSocketDebuggerUrl?: string; title?: string; url?: string }>;
const target = targets.find((t) => t.webSocketDebuggerUrl);
if (!target) throw new Error(`no inspector target: ${JSON.stringify(targets)}`);
// Wrangler's inspector proxy accepts only DevTools origins (a WebSocket without an Origin is refused). Node's
// WebSocket (undici) takes headers in its second argument.
const ws = new WebSocket(target.webSocketDebuggerUrl!, { headers: { origin: "https://devtools.devprod.cloudflare.dev" } } as never);
await new Promise((r, j) => { ws.addEventListener("open", r); ws.addEventListener("error", j); });
let seq = 0;
const pending = new Map<number, (v: any) => void>();
ws.addEventListener("message", (m: MessageEvent) => {
  const msg = JSON.parse(String(m.data));
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)!(msg.error ? Promise.reject(new Error(JSON.stringify(msg.error))) : msg.result); pending.delete(msg.id); }
});
const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
await cdp("Profiler.enable");
await cdp("Profiler.setSamplingInterval", { interval: 100 });

// ---- Source maps of the dev bundle, to name frames. ----
// @jridgewell/trace-mapping comes with the toolchain (not a direct dependency); without it frames keep bundle positions.
const traceMapping: any = await import("@jridgewell/trace-mapping" as string).catch(() => null);
const TraceMap = traceMapping?.TraceMap;
const originalPositionFor = traceMapping?.originalPositionFor;
const maps = new Map<string, any>();
function mapFor(url: string): any {
  if (!TraceMap) return null;
  if (maps.has(url)) return maps.get(url);
  let tm = null;
  const path = url.replace(/^file:\/\//, "");
  // The dev bundle's frames name it relative ("index.js"): it lives in a .wrangler/tmp/dev-* directory next to the
  // config or the working directory, with its source map.
  const candidates = [`${path}.map`, `/${path}.map`];
  for (const root of [join(tempDir, ".wrangler/tmp"), resolve(".wrangler/tmp")]) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root)) candidates.push(join(root, d, `${path}.map`));
  }
  for (const p of candidates) if (path && existsSync(p)) { tm = new TraceMap(readFileSync(p, "utf8")); break; }
  maps.set(url, tm);
  return tm;
}
const short = (src: string) => {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\/(.*)$/.exec(src);
  if (m) return `npm:${m[1]}/${m[2]!.replace(/^dist\//, "")}`;
  return src.replace(/^.*?(worker\/src\/|shared\/|node-internal:)/, "$1");
};

interface Frame { self: number; incl: number }
function summarize(name: string, profile: any, iterations: number) {
  const nodes = new Map<number, any>(profile.nodes.map((n: any) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const label = new Map<number, string>();
  const labelOf = (n: any) => {
    if (label.has(n.id)) return label.get(n.id)!;
    const cf = n.callFrame;
    let s = `${cf.functionName || "(anonymous)"} ${cf.url ? short(cf.url) : ""}:${cf.lineNumber + 1}`;
    const tm = cf.lineNumber >= 0 && cf.url ? mapFor(cf.url) : null;
    if (tm) {
      const o = originalPositionFor(tm, { line: cf.lineNumber + 1, column: cf.columnNumber });
      if (o.source) s = `${cf.functionName || o.name || "(anonymous)"} ${short(o.source)}:${o.line}`;
    }
    if (!cf.url) s = cf.functionName || "(native)";
    label.set(n.id, s);
    return s;
  };
  const frames = new Map<string, Frame>();
  const files = new Map<string, number>();
  const natives = new Map<string, number>();
  let busy = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    // A sample stands for the time to the next one, capped at 1 ms (10 intervals): a longer gap is the thread
    // off-CPU (waiting on I/O or the isolate lock), not time spent in the sampled frame.
    const dt = Math.min(profile.timeDeltas[i + 1] ?? 0, 1000) / 1000;
    const n = nodes.get(profile.samples[i])!;
    const l = labelOf(n);
    if (l === "(idle)" || l === "(program)") continue;
    busy += dt;
    const f = frames.get(l) ?? { self: 0, incl: 0 };
    f.self += dt;
    frames.set(l, f);
    if (!l.includes("/")) {
      // A runtime frame (SQL exec, JSON, Response, RPC...): name it by the nearest caller in JS source.
      let id = parent.get(n.id);
      while (id != null && !labelOf(nodes.get(id)).includes("/")) id = parent.get(id);
      const by = `${l} <- ${id != null ? labelOf(nodes.get(id)) : "?"}`;
      natives.set(by, (natives.get(by) ?? 0) + dt);
    }
    const file = l.replace(/^\S+ /, "").replace(/:\d+$/, "").replace(/^(npm:(?:@[^/]+\/)?[^/]+).*/, "$1");
    files.set(file, (files.get(file) ?? 0) + dt);
    const seen = new Set<string>();
    for (let id: number | undefined = n.id; id != null; id = parent.get(id)) {
      const k = labelOf(nodes.get(id));
      if (seen.has(k)) continue;
      seen.add(k);
      const g = frames.get(k) ?? { self: 0, incl: 0 };
      g.incl += dt;
      frames.set(k, g);
    }
  }
  const per = (v: number) => (v / iterations).toFixed(2);
  const lines = [`\n### ${name}: ${per(busy)} ms CPU per iteration (${iterations} iterations, ${busy.toFixed(0)} ms busy of ${((profile.endTime - profile.startTime) / 1000).toFixed(0)} ms)`];
  lines.push("self by file (ms/iter):");
  for (const [k, v] of [...files].sort((a, b) => b[1] - a[1]).slice(0, 15)) lines.push(`  ${per(v).padStart(7)}  ${k}`);
  lines.push("self by function (ms/iter):");
  for (const [k, v] of [...frames].sort((a, b) => b[1].self - a[1].self).slice(0, 25)) lines.push(`  ${per(v.self).padStart(7)}  ${k}`);
  lines.push("runtime frames by JS caller (ms/iter):");
  for (const [k, v] of [...natives].sort((a, b) => b[1] - a[1]).slice(0, 20)) lines.push(`  ${per(v).padStart(7)}  ${k}`);
  lines.push("inclusive (ms/iter), our code:");
  for (const [k, v] of [...frames].filter(([k]) => /worker\/src|shared\//.test(k)).sort((a, b) => b[1].incl - a[1].incl).slice(0, 30)) lines.push(`  ${per(v.incl).padStart(7)}  ${k}`);
  const text = lines.join("\n");
  console.log(text);
  writeFileSync(join(OUT, `${name}.txt`), text);
  return { name, cpuMsPerIter: busy / iterations };
}

/** CPU time (user + system, ms) of the workerd processes: the ground truth the sampled profile is checked against. */
function workerdCpuMs(): number {
  const { execSync } = process.getBuiltinModule("node:child_process");
  const pids = execSync("pgrep -f workerd || true", { encoding: "utf8" }).split("\n").filter(Boolean);
  let ticks = 0;
  for (const pid of pids) {
    try {
      const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
      ticks += Number(f[11]) + Number(f[12]);
    } catch {}
  }
  return ticks * 10; // USER_HZ = 100
}

/**
 * SQL statements per iteration, when the Worker under test counts them: `--sql-counts` expects a build whose Durable
 * Objects wrap `SqlStorage.prototype.exec` to count into `globalThis.__sqlCounts` and whose fetch answers
 * `GET /__sqlcounts` with them (a local patch, never committed; see docs/perf/worker-profile-2026-12-05.md).
 */
const SQL_COUNTS = args.includes("--sql-counts");
async function sqlCounts(): Promise<Record<string, number>> {
  if (!SQL_COUNTS) return {};
  return (await (await fetch(`${base}/__sqlcounts`)).json()) as Record<string, number>;
}

const results: Array<{ name: string; cpuMsPerIter: number; processCpuMsPerIter?: number; wallMs?: number[] }> = [];
async function scenario(name: string, iteration: (i: number) => Promise<void>, warmup = 3) {
  if (ONLY.length && !ONLY.includes(name)) return;
  for (let i = 0; i < warmup; i++) await iteration(-1 - i);
  const sql0 = await sqlCounts();
  const cpu0 = workerdCpuMs();
  await cdp("Profiler.start");
  const wall: number[] = [];
  for (let i = 0; i < ITER; i++) {
    const t = performance.now();
    await iteration(i);
    wall.push(performance.now() - t);
  }
  const { profile } = await cdp("Profiler.stop");
  const processCpu = (workerdCpuMs() - cpu0) / ITER;
  writeFileSync(join(OUT, `${name}.cpuprofile`), JSON.stringify(profile));
  const r = summarize(name, profile, ITER);
  if (SQL_COUNTS) {
    const sql1 = await sqlCounts();
    const diff = Object.entries(sql1).map(([q, n]) => [q, (n - (sql0[q] ?? 0)) / ITER] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    const total = diff.reduce((a, [, n]) => a + n, 0);
    const text = [`SQL statements per iteration: ${total.toFixed(1)} (${diff.length} distinct)`, ...diff.slice(0, 30).map(([q, n]) => `  ${n.toFixed(1).padStart(6)}  ${q}`)].join("\n");
    console.log(text);
    writeFileSync(join(OUT, `${name}.sql.txt`), text);
  }
  wall.sort((a, b) => a - b);
  results.push({ ...r, processCpuMsPerIter: processCpu, wallMs: [wall[Math.floor(wall.length / 2)]!, wall[Math.floor(wall.length * 0.9)]!] });
}

// ---- Fixtures. ----
const req = async (key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
};
const tenant = (await (await fetch(`${base}/v2/tenants`, { method: "POST", headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" }, body: JSON.stringify({ name: "profile", initialCreditsUsd: 50 }) })).json()) as { apiKey: string };
const key = tenant.apiKey;
await req(key, "PUT", "/v2/providers/anthropic", { apiKey: "sk-ant-profile", baseUrl: `${upstreamUrl}/byok` });

// A history to list: 60 agents, one with 30 runs.
for (let i = 0; i < 60; i++) await req(key, "PUT", `/v2/agents/list-${i}`, { model: "mock/echo", instructions: "Be brief." });
for (let i = 0; i < 30; i++) await req(key, "POST", "/v2/agents/list-0/runs", { prompt: `message ${i}`, wait: true });

// 1. A fresh agent's first run: PUT, then POST runs (wait), as a client creating an agent per conversation does.
let fresh = 0;
await scenario("run_fresh_agent", async () => {
  const k = `fresh-${fresh++}`;
  await req(key, "PUT", `/v2/agents/${k}`, { model: "mock/echo", instructions: "Be brief." });
  await req(key, "POST", `/v2/agents/${k}/runs`, { prompt: "hello", wait: true });
});

// 2. A follow-up run on an existing agent.
await req(key, "PUT", "/v2/agents/warm", { model: "mock/echo", instructions: "Be brief." });
await scenario("run_existing_agent", async (i) => { await req(key, "POST", "/v2/agents/warm/runs", { prompt: `again ${i}`, wait: true }); });

// 2b. POST runs alone (no wait): the request's own CPU up to the answer.
await scenario("run_post_only", async (i) => { await req(key, "POST", "/v2/agents/warm/runs", { prompt: `queued ${i}` }); await new Promise((r) => setTimeout(r, 30)); });

// 3. Streaming: a run on the fake Anthropic upstream (DELTAS deltas), with 0 and 3 SSE subscribers.
await req(key, "PUT", "/v2/agents/stream", { model: "anthropic/claude-haiku-4-5", instructions: "Be brief." });
const subscribe = async (signal: AbortSignal, after: number) => {
  const res = await fetch(`${base}/v2/agents/stream/events?after=${after}`, { headers: { authorization: `Bearer ${key}`, accept: "text/event-stream" }, signal });
  const reader = res.body!.getReader();
  let n = 0;
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; } } catch {}
  return n;
};
const lastSeq = async () => {
  const page = await req(key, "GET", "/v2/agents/stream/events?after=0&limit=1000");
  const evs = (page.events ?? []) as Array<{ seq: number }>;
  return evs.length ? evs[evs.length - 1]!.seq : 0;
};
for (const subs of [0, 3]) {
  await scenario(`stream_run_${DELTAS}_deltas_${subs}_sse`, async (i) => {
    const ac = new AbortController();
    const after = subs ? await lastSeq() : 0;
    const readers = Array.from({ length: subs }, () => subscribe(ac.signal, after));
    await req(key, "POST", "/v2/agents/stream/runs", { prompt: `stream ${i}`, wait: true });
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await Promise.all(readers);
  });
}

// 4. GET list endpoints.
await scenario("get_agents_list_60", async () => { await req(key, "GET", "/v2/agents"); });
await scenario("get_agent_events_page", async () => { await req(key, "GET", "/v2/agents/list-0/events?after=0"); });
await scenario("get_agent_history_50", async () => { await req(key, "GET", "/v2/agents/list-0/history?after=0&limit=50"); });
await scenario("get_agent", async () => { await req(key, "GET", "/v2/agents/list-0"); });

// 5. The Managed Agents facade: create a session, then per iteration stream + send + read to idle.
const anthropic = new Anthropic({ baseURL: `${base}/anthropic`, apiKey: key, maxRetries: 0 });
const env = await anthropic.beta.environments.create({ name: "profile", config: { type: "cloud" } });
const cmaAgent = await anthropic.beta.agents.create({ name: "echo", model: "mock/echo" });
const session = await anthropic.beta.sessions.create({ agent: cmaAgent.id, environment_id: env.id });
await scenario("anthropic_session_turn_stream", async (i) => {
  const stream = await anthropic.beta.sessions.events.stream(session.id);
  await anthropic.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: `hello ${i}` }] }] } as never);
  for await (const ev of stream as AsyncIterable<{ type: string }>) if (ev.type === "session.status_idle") break;
  (stream as unknown as { controller: AbortController }).controller.abort();
});
await scenario("anthropic_sessions_list", async () => { for await (const _ of anthropic.beta.sessions.list({ limit: 20 } as never)) break; });
await scenario("anthropic_session_events_list", async () => { await anthropic.beta.sessions.events.list(session.id, { limit: 50 } as never); });

// 6. The OpenAI Agents facade: a session, then per iteration a streamed turn to its final answer.
const openai = new OpenAI({ baseURL: `${base}/openai/v1`, apiKey: key, maxRetries: 0 });
const oaAgent = await (openai.beta as any).agents.create({ model: "mock/echo", name: "echo" });
const oaSession = await (openai.beta as any).agents.sessions.create({ agent_id: oaAgent.id, environment: { type: "none" } });
for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
  if ((await (openai.beta as any).agents.sessions.retrieve(oaSession.id)).status === "idle") break;
  await new Promise((r) => setTimeout(r, 100));
}
await scenario("openai_session_turn_stream", async (i) => {
  const stream = (openai.beta as any).agents.sessions.stream(oaSession.id, { input: `hello ${i}` });
  await stream.finalResult();
});
await scenario("openai_sessions_list", async () => { await (openai.beta as any).agents.sessions.list({ limit: 20 }); });

console.log("\n## Summary per iteration: sampled JS CPU, workerd process CPU (user+sys, profiler overhead included), wall p50 / p90 (ms)");
for (const r of results) console.log(`${r.name.padEnd(40)} ${r.cpuMsPerIter.toFixed(2).padStart(8)} ms JS   ${r.processCpuMsPerIter!.toFixed(1).padStart(7)} ms workerd process   wall ${r.wallMs!.map((w) => w.toFixed(0)).join(" / ")}`);
writeFileSync(join(OUT, "summary.json"), JSON.stringify(results, null, 1));
ws.close();
await worker.dispose();
upstream.close();
rmSync(tempDir, { recursive: true, force: true });
process.exit(0);
