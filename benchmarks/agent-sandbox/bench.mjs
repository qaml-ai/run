#!/usr/bin/env node
// Agent sandbox benchmark: how long from "create an environment" until the agent's first shell command has succeeded,
// on camelRun, Claude Managed Agents and the OpenAI Agents API, through each vendor's official SDK.
// See README.md for the method. Usage:
//
//   BENCH_ANTHROPIC_API_KEY=... BENCH_OPENAI_API_KEY=... BENCH_CAMELRUN_API_KEY=... node bench.mjs [options]
//
//   --surfaces=anthropic,openai,camelrun-anthropic,camelrun-openai   which vendor/SDK pairs to run (default: all)
//   --cases=plain,apt_small,apt_large,pip,npm,git                     which cases (default: all, see cases.mjs)
//   --runs=5                     repetitions of every case on every surface (each: one cold and one warm sample)
//   --concurrency=1              cases in flight at once per surface (camelRun's two surfaces share one account)
//   --max-usd=10                 stop starting new work once the estimated spend reaches this
//   --max-minutes=150            stop starting new work after this long
//   --session-timeout-minutes=20 give up on one session after this long
//   --out=results/<stamp>.json   where to write the raw results
//   --keys-file=PATH             read BENCH_* (or ANTHROPIC_API_KEY / OPENAI_API_KEY) from a KEY=value file
//   --camelrun-key-file=PATH     read the camelRun key from a JSON file's `apiKey`
//
// Keys are read in-process and never printed or written to the results.
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CASES, SYSTEM_PROMPT, userPrompt } from "./cases.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? dflt : hit.slice(name.length + 3);
};
const list = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
const num = (name, dflt) => {
  const v = Number(arg(name, String(dflt)));
  if (!Number.isFinite(v) || v < 0) throw new Error(`--${name} must be a non-negative number`);
  return v;
};

// ---- Keys (never printed) ----
const keys = {
  anthropic: process.env.BENCH_ANTHROPIC_API_KEY,
  openai: process.env.BENCH_OPENAI_API_KEY,
  camelrun: process.env.BENCH_CAMELRUN_API_KEY,
};
const keysFile = arg("keys-file", "");
if (keysFile) {
  for (const line of readFileSync(keysFile, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?(BENCH_ANTHROPIC_API_KEY|BENCH_OPENAI_API_KEY|BENCH_CAMELRUN_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY)=(.+)$/.exec(line);
    if (!m) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, "");
    if (/ANTHROPIC/.test(m[1])) keys.anthropic ||= value;
    else if (/OPENAI/.test(m[1])) keys.openai ||= value;
    else keys.camelrun ||= value;
  }
}
const camelKeyFile = arg("camelrun-key-file", "");
if (camelKeyFile) keys.camelrun ||= JSON.parse(readFileSync(camelKeyFile, "utf8")).apiKey;
const secrets = Object.values(keys).filter((k) => typeof k === "string" && k.length >= 8);
const redact = (s) => secrets.reduce((acc, k) => acc.split(k).join("[redacted]"), String(s));

// ---- Configuration ----
const CAMELRUN_URL = (process.env.BENCH_CAMELRUN_URL || "https://run.camelai.com").replace(/\/+$/, "");
const ANTHROPIC_MODEL = process.env.BENCH_ANTHROPIC_MODEL || "claude-haiku-5-5";
const OPENAI_MODEL = process.env.BENCH_OPENAI_MODEL || "gpt-6-luna";
// List prices in USD per million tokens on 2026-12-04, used only for the spend cap and the reported estimate when a
// vendor does not report a session's cost itself. A model missing here is refused rather than guessed.
const PRICES = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};
for (const m of [ANTHROPIC_MODEL, OPENAI_MODEL]) {
  if (!PRICES[m]) throw new Error(`No list price recorded for model '${m}': add it to PRICES in bench.mjs before running`);
}

const SURFACES = {
  anthropic: { vendor: "Claude Managed Agents", sdk: "anthropic", baseURL: "https://api.anthropic.com", key: "anthropic", model: ANTHROPIC_MODEL },
  openai: { vendor: "OpenAI Agents API", sdk: "openai", baseURL: "https://api.openai.com/v1", key: "openai", model: OPENAI_MODEL },
  "camelrun-anthropic": { vendor: "camelRun", sdk: "anthropic", baseURL: `${CAMELRUN_URL}/anthropic`, key: "camelrun", model: ANTHROPIC_MODEL },
  "camelrun-openai": { vendor: "camelRun", sdk: "openai", baseURL: `${CAMELRUN_URL}/openai/v1`, key: "camelrun", model: OPENAI_MODEL },
};

const surfaceNames = list(arg("surfaces", Object.keys(SURFACES).join(",")));
const caseNames = list(arg("cases", Object.keys(CASES).join(",")));
for (const s of surfaceNames) if (!SURFACES[s]) throw new Error(`Unknown surface '${s}' (have ${Object.keys(SURFACES).join(", ")})`);
for (const c of caseNames) if (!CASES[c]) throw new Error(`Unknown case '${c}' (have ${Object.keys(CASES).join(", ")})`);
for (const s of surfaceNames) {
  if (!keys[SURFACES[s].key]) throw new Error(`Surface '${s}' needs BENCH_${SURFACES[s].key.toUpperCase()}_API_KEY`);
}
const RUNS = num("runs", 5);
const CONCURRENCY = Math.max(1, num("concurrency", 1));
const MAX_USD = num("max-usd", 10);
const MAX_MS = num("max-minutes", 150) * 60_000;
const SESSION_TIMEOUT_MS = num("session-timeout-minutes", 20) * 60_000;
const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outPath = arg("out", join(here, "results", `${stamp.slice(0, 19)}Z.json`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// SIGINT/SIGTERM (a cancelled workflow) abort every session in flight; the run then deletes what it created.
const stopAll = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopAll.signal.aborted) process.exit(130);
    console.log(`${sig}: stopping, then cleaning up (send it again to exit at once)`);
    stopAll.abort(new Error(sig));
  });
}
function sessionAbort() {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("session timeout")), SESSION_TIMEOUT_MS);
  const onStop = () => abort.abort(new Error("run stopped"));
  stopAll.signal.addEventListener("abort", onStop, { once: true });
  if (stopAll.signal.aborted) onStop();
  return { abort, done: () => { clearTimeout(timer); stopAll.signal.removeEventListener("abort", onStop); } };
}
const abortReason = (abort) => abort.signal.reason?.message === "run stopped" ? "run stopped" : `timeout after ${SESSION_TIMEOUT_MS / 60_000} min`;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a.map((x) => redact(typeof x === "string" ? x : JSON.stringify(x))));
const errText = (e) => redact(`${e?.status ?? ""} ${e?.message ?? e}`.trim()).slice(0, 600);

// ---- Spend tracking ----
// `estimated_usd`: sessions whose usage the vendor reported. `cap_usd`: what the spend cap counts, which adds
// UNKNOWN_SESSION_USD for every session without reported usage (the OpenAI Agents API reports none today).
const spend = { estimated_usd: 0, by_surface: {}, unreported_sessions: {}, cap_usd: 0 };
function addSpend(surface, cost) {
  spend.cap_usd += cost.cap_usd;
  if (cost.usd === null) { spend.unreported_sessions[surface] = (spend.unreported_sessions[surface] ?? 0) + 1; return; }
  spend.estimated_usd += cost.usd;
  spend.by_surface[surface] = (spend.by_surface[surface] ?? 0) + cost.usd;
}
function tokenCost(model, u) {
  const p = PRICES[model];
  if (!p || !u) return null;
  const cacheRead = u.cache_read_input_tokens ?? u.input_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? (u.cache_creation ? Object.values(u.cache_creation).reduce((a, b) => a + (Number(b) || 0), 0) : 0);
  // OpenAI's input_tokens include the cached ones; Anthropic's do not.
  const plainInput = (u.input_tokens ?? 0) - (u.input_tokens_details ? cacheRead : 0);
  return (plainInput * p.input + (u.output_tokens ?? 0) * p.output + cacheRead * p.cacheRead + cacheWrite * p.cacheWrite) / 1e6;
}
// A session's model cost: its reported tokens at list price. Claude Managed Agents also reports `list_cost` in cents
// (an integer string, so "0" for one short turn); it is kept in `usage` and used when it is the larger figure. A session whose
// vendor reports no usage counts as UNKNOWN_SESSION_USD against the spend cap, so the cap stays conservative.
const UNKNOWN_SESSION_USD = 0.02;
function sessionCost(model, usage) {
  const tokens = tokenCost(model, usage);
  const listCost = usage?.list_cost?.currency === "USD" ? Number(usage.list_cost.amount) / 100 : NaN;
  if (tokens === null && !(listCost > 0)) return { usd: null, source: "unreported", cap_usd: UNKNOWN_SESSION_USD };
  if (listCost > (tokens ?? 0)) return { usd: listCost, source: "vendor_list_cost", cap_usd: listCost };
  return { usd: tokens, source: "tokens_x_list_price", cap_usd: tokens };
}
const pickUsage = (u) => u ? JSON.parse(JSON.stringify(u)) : null;

// ---- Resource bookkeeping (cleanup) ----
const created = []; // { surface, kind, id }
const cleanup = { deleted_counts: {}, leftovers: [] };
const deleted = [];

// ---- Anthropic SDK (Claude Managed Agents, and camelRun's Managed Agents API) ----
function anthropicEnvConfig(c, tag) {
  return {
    type: "cloud",
    networking: c.network === "open"
      ? { type: "unrestricted" }
      : { type: "limited", allowed_hosts: [`${tag}.bench.invalid`], allow_package_managers: true },
    ...(c.apt.length ? { packages: { apt: c.apt } } : {}),
  };
}

async function anthropicSetup(name, client, model) {
  const agent = await client.beta.agents.create({
    name: `agent-sandbox-bench-${runId}`,
    model,
    system: SYSTEM_PROMPT,
    tools: [{ type: "agent_toolset_20260401" }],
  });
  created.push({ surface: name, kind: "agent", id: agent.id });
  return { agentId: agent.id, modelReported: typeof agent.model === "string" ? agent.model : agent.model?.id ?? null };
}

async function anthropicSession(name, client, ctx, envId, c, t0) {
  const marks = {};
  const at = () => Date.now() - t0;
  const { abort, done } = sessionAbort();
  let sessionId = null;
  let ok = false;
  let error = null;
  let lastResult = "";
  try {
    const session = await client.beta.sessions.create({ agent: ctx.agentId, environment_id: envId }, { signal: abort.signal });
    sessionId = session.id;
    created.push({ surface: name, kind: "session", id: session.id });
    marks.session_created_ms = at();
    const stream = await client.beta.sessions.events.stream(session.id, {}, { signal: abort.signal });
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: userPrompt(c.cmd) }] }],
    }, { signal: abort.signal });
    marks.message_sent_ms = at();
    let active = false;
    for await (const ev of stream) {
      if (ev.type === "session.status_running" || ev.type?.startsWith("agent.")) active = true;
      if (ev.type === "agent.tool_use" && marks.tool_use_ms === undefined) marks.tool_use_ms = at();
      if (ev.type === "agent.tool_result") {
        const text = JSON.stringify(ev.content ?? "");
        if (!ok && text.includes(c.expect)) { ok = true; marks.command_ok_ms = at(); }
        else if (!ok) lastResult = text.slice(0, 400);
      }
      if (ev.type === "session.error") error = redact(JSON.stringify(ev.error ?? ev)).slice(0, 600);
      if (ev.type === "session.status_terminated") break;
      if (ev.type === "session.status_idle" && active) {
        if (ev.stop_reason?.type === "requires_action") error ||= "session paused for a tool confirmation";
        break;
      }
    }
    marks.turn_done_ms = at();
  } catch (e) {
    error = abort.signal.aborted ? abortReason(abort) : errText(e);
  } finally {
    done();
  }
  let usage = null;
  if (sessionId) {
    try { usage = pickUsage((await client.beta.sessions.retrieve(sessionId)).usage); } catch {}
  }
  if (!ok && !error) error = `command output did not contain '${c.expect}': ${redact(lastResult)}`;
  return { ok, error, marks, usage, sessionId };
}

async function anthropicCase(name, client, ctx, c, caseName, rep) {
  const tag = `b${runId}-${caseName.replace(/_/g, "")}-${rep}`;
  const t0 = Date.now();
  const env = await client.beta.environments.create({ name: `agent-sandbox-bench-${tag}`, config: anthropicEnvConfig(c, tag) });
  created.push({ surface: name, kind: "environment", id: env.id });
  const envCreatedMs = Date.now() - t0;
  const cold = await anthropicSession(name, client, ctx, env.id, c, t0);
  cold.marks.environment_created_ms = envCreatedMs;
  const samples = [{ phase: "cold", t0, ...cold }];
  if (cold.ok) {
    const t1 = Date.now();
    samples.push({ phase: "warm", t0: t1, ...(await anthropicSession(name, client, ctx, env.id, c, t1)) });
  }
  return samples;
}

async function anthropicDelete(client, item) {
  if (item.kind === "session") {
    // The stream reports idle slightly before the session can be deleted; retry briefly.
    for (let i = 0; ; i++) {
      try { return await client.beta.sessions.delete(item.id); } catch (e) {
        if (i >= 5 || e?.status === 404) throw e;
        await sleep(2000);
      }
    }
  }
  if (item.kind === "agent") return client.beta.agents.archive(item.id);
  return client.beta.environments.delete(item.id);
}

// ---- OpenAI SDK (OpenAI Agents API, and camelRun's OpenAI Agents API) ----
function openaiEnvConfig(c, tag) {
  return {
    type: "openai_hosted",
    network: c.network === "open" ? { access: "enabled" } : { access: "restricted", allowed_domains: [`${tag}.bench.invalid`] },
    ...(c.apt.length ? { packages: { system: c.apt } } : {}),
  };
}

async function openaiSetup(name, client, model) {
  const agent = await client.beta.agents.create({ model, name: `agent-sandbox-bench-${runId}`, instructions: SYSTEM_PROMPT });
  created.push({ surface: name, kind: "agent", id: agent.id });
  return { agentId: agent.id, modelReported: agent.model ?? null };
}

const NON_TOOL_ITEMS = new Set(["message", "reasoning"]);

async function openaiSession(name, client, ctx, envId, c, t0, waitForEnv) {
  const marks = {};
  const at = () => Date.now() - t0;
  const { abort, done } = sessionAbort();
  let sessionId = null;
  let ok = false;
  let error = null;
  let lastResult = "";
  let turnUsage = null;
  let replyText = "";
  try {
    if (waitForEnv) {
      // The environment builds before a session can use it. Poll every 500 ms (the API has no wait or event for it).
      for (;;) {
        const e = await client.beta.agents.environments.retrieve(envId, { signal: abort.signal });
        if (e.status === "failed") throw new Error(`environment failed: ${JSON.stringify(e.last_error ?? e.error ?? null).slice(0, 400)}`);
        if (e.status !== "pending") { marks.environment_ready_ms = at(); break; }
        if (abort.signal.aborted) throw abort.signal.reason;
        await sleep(500);
      }
    }
    const session = await client.beta.agents.sessions.create({
      agent_id: ctx.agentId,
      environment: { type: "openai_hosted", environment_id: envId },
    }, { signal: abort.signal });
    sessionId = session.id;
    created.push({ surface: name, kind: "session", id: session.id });
    marks.session_created_ms = at();
    const stream = client.beta.agents.sessions.stream(session.id, { input: userPrompt(c.cmd) }, { signal: abort.signal });
    if (abort.signal.aborted) throw abort.signal.reason;
    abort.signal.addEventListener("abort", () => stream.abort(abort.signal.reason), { once: true });
    let assistantText = "";
    for await (const ev of stream) {
      if (marks.first_event_ms === undefined) marks.first_event_ms = at();
      if ((ev.type === "agent.session.turn.completed" || ev.type === "agent.session.turn.failed") && ev.usage) turnUsage = ev.usage;
      const item = ev.item;
      if (ev.type === "agent.session.turn.item.added" && item && !NON_TOOL_ITEMS.has(item.type) && marks.tool_use_ms === undefined) {
        marks.tool_use_ms = at();
      }
      if (ev.type === "agent.session.turn.item.done" && item) {
        const text = JSON.stringify(item);
        if (NON_TOOL_ITEMS.has(item.type)) { if (item.type === "message") assistantText += text; }
        else if (!ok && text.includes(c.expect)) { ok = true; marks.command_ok_ms = at(); }
        else if (!ok) lastResult = text.slice(0, 400);
      }
      if (ev.type === "agent.session.turn.failed" || ev.type === "agent.session.failed" || ev.type === "error") {
        error = redact(JSON.stringify(ev.error ?? ev)).slice(0, 600);
      }
    }
    marks.turn_done_ms = at();
    replyText = assistantText.slice(-400);
    if (!ok && assistantText.includes(c.expect)) {
      // The tool output was not in an item we recognised, but the computed sentinel reached the reply, so the
      // command ran. Count it at the end of the turn (later than the command really finished: a penalty, never a gain).
      ok = true;
      marks.command_ok_ms = marks.turn_done_ms;
      marks.observed_in = "assistant_message";
    }
  } catch (e) {
    error = abort.signal.aborted ? abortReason(abort) : errText(e);
  } finally {
    done();
  }
  let usage = null;
  if (sessionId) {
    try { usage = pickUsage((await client.beta.agents.sessions.retrieve(sessionId)).usage); } catch {}
  }
  usage ||= pickUsage(turnUsage);
  if (!ok && !error) error = `command output did not contain '${c.expect}': ${redact(lastResult || replyText)}`.slice(0, 600);
  return { ok, error, marks, usage, sessionId };
}

async function openaiCase(name, client, ctx, c, caseName, rep) {
  const tag = `b${runId}-${caseName.replace(/_/g, "")}-${rep}`;
  const t0 = Date.now();
  const env = await client.beta.agents.environments.create({ environment: openaiEnvConfig(c, tag) });
  created.push({ surface: name, kind: "environment", id: env.id });
  const envCreatedMs = Date.now() - t0;
  const cold = await openaiSession(name, client, ctx, env.id, c, t0, true);
  cold.marks.environment_created_ms = envCreatedMs;
  const samples = [{ phase: "cold", t0, ...cold }];
  if (cold.ok) {
    const t1 = Date.now();
    samples.push({ phase: "warm", t0: t1, ...(await openaiSession(name, client, ctx, env.id, c, t1, false)) });
  }
  return samples;
}

async function openaiDelete(client, item) {
  if (item.kind === "session") return client.beta.agents.sessions.delete(item.id);
  if (item.kind === "agent") return client.beta.agents.delete(item.id);
  // The OpenAI SDK has no environments.delete. Try the REST verb through the SDK's generic client (with the beta
  // header the SDK's agents methods send); when the server refuses it, the environment is recorded as a leftover.
  return client.delete(`/agents/environments/${item.id}`, { headers: { "OpenAI-Beta": "agents=v1" } });
}

// ---- Run ----
function clientFor(name) {
  const s = SURFACES[name];
  const apiKey = keys[s.key];
  return s.sdk === "anthropic"
    ? new Anthropic({ apiKey, baseURL: s.baseURL, maxRetries: 2, timeout: SESSION_TIMEOUT_MS })
    : new OpenAI({ apiKey, baseURL: s.baseURL, maxRetries: 2, timeout: SESSION_TIMEOUT_MS });
}

async function edgeTrace(origin) {
  try {
    const res = await fetch(`${origin}/cdn-cgi/trace`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const kv = Object.fromEntries((await res.text()).split("\n").filter(Boolean).map((l) => l.split("=")));
    return { colo: kv.colo ?? null, client_country: kv.loc ?? null };
  } catch { return null; }
}

// Which camelRun build answered: GET /v2/version (the Worker version id and the commit the deploy tagged it with).
// Read before and after the run, so a deploy in the middle shows as two different builds. A failure is recorded as
// the error, never guessed: claims/check.mjs refuses a camelRun number whose build is unknown.
async function camelrunBuild() {
  const at = new Date().toISOString();
  try {
    const res = await fetch(`${CAMELRUN_URL}/v2/version`, { signal: AbortSignal.timeout(10_000), headers: { "cache-control": "no-store" } });
    if (!res.ok) return { at, error: `GET /v2/version: HTTP ${res.status}` };
    const v = await res.json();
    return { at, version_id: v.version_id ?? null, commit: v.commit ?? null, tag: v.tag ?? null, uploaded_at: v.uploaded_at ?? null };
  } catch (e) { return { at, error: `GET /v2/version: ${errText(e).slice(0, 200)}` }; }
}

function sdkVersion(pkg) {
  try { return JSON.parse(readFileSync(join(here, "node_modules", pkg, "package.json"), "utf8")).version; } catch { return null; }
}

function gitDirty() {
  try { return execFileSync("git", ["status", "--porcelain", "--", "."], { cwd: here, encoding: "utf8" }).split("\n").some((l) => l && !l.includes("results/")); } catch { return null; }
}

function gitCommit() {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: here, encoding: "utf8" }).trim(); } catch { return process.env.GITHUB_SHA ?? null; }
}

const samples = [];
const skipped = [];
const surfaceInfo = {};
const deadline = startedAt.getTime() + MAX_MS;

async function runSurface(name) {
  const s = SURFACES[name];
  const client = clientFor(name);
  let ctx;
  try {
    ctx = s.sdk === "anthropic" ? await anthropicSetup(name, client, s.model) : await openaiSetup(name, client, s.model);
  } catch (e) {
    log(name, "setup failed", errText(e));
    surfaceInfo[name] = { vendor: s.vendor, sdk: s.sdk, base_url: s.baseURL, model_requested: s.model, setup_error: errText(e) };
    return;
  }
  surfaceInfo[name] = { vendor: s.vendor, sdk: s.sdk, base_url: s.baseURL, model_requested: s.model, model_reported: ctx.modelReported };
  // Repetition-major order, so that every case's runs spread over the whole run rather than one burst.
  const queue = [];
  for (let rep = 1; rep <= RUNS; rep++) for (const caseName of caseNames) queue.push({ caseName, rep });
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (spend.cap_usd >= MAX_USD) { skipped.push({ surface: name, ...job, reason: "spend cap" }); continue; }
      if (Date.now() > deadline) { skipped.push({ surface: name, ...job, reason: "time cap" }); continue; }
      if (stopAll.signal.aborted) { skipped.push({ surface: name, ...job, reason: "run stopped" }); continue; }
      const c = CASES[job.caseName];
      const startedIso = new Date().toISOString();
      let out;
      try {
        out = s.sdk === "anthropic"
          ? await anthropicCase(name, client, ctx, c, job.caseName, job.rep)
          : await openaiCase(name, client, ctx, c, job.caseName, job.rep);
      } catch (e) {
        out = [{ phase: "cold", t0: Date.now(), ok: false, error: errText(e), marks: {}, usage: null }];
      }
      for (const r of out) {
        const cost = sessionCost(s.model, r.usage);
        addSpend(name, cost);
        const sample = {
          surface: name,
          vendor: s.vendor,
          sdk: s.sdk,
          case: job.caseName,
          phase: r.phase,
          rep: job.rep,
          started_at: r.phase === "cold" ? startedIso : new Date(r.t0).toISOString(),
          ok: r.ok,
          ms: r.ok ? r.marks.command_ok_ms : null,
          marks: r.marks,
          error: r.error ?? null,
          usage: r.usage,
          cost_usd: cost.usd,
          cost_source: cost.source,
        };
        samples.push(sample);
        log(name, job.caseName, r.phase, `rep ${job.rep}`, r.ok ? `${(sample.ms / 1000).toFixed(1)}s` : `FAILED ${r.error}`);
      }
      writeResults(); // keep partial results if the job is cancelled
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

async function cleanupAll() {
  const order = { session: 0, environment: 1, agent: 2 };
  const items = [...new Map(created.map((c) => [`${c.surface}:${c.id}`, c])).values()].sort((a, b) => order[a.kind] - order[b.kind]);
  const clients = {};
  for (const item of items) {
    const s = SURFACES[item.surface];
    const client = (clients[item.surface] ||= clientFor(item.surface));
    try {
      if (s.sdk === "anthropic") await anthropicDelete(client, item);
      else await openaiDelete(client, item);
      deleted.push({ surface: item.surface, kind: item.kind });
    } catch (e) {
      if (e?.status === 404 && item.kind === "session") { deleted.push({ surface: item.surface, kind: item.kind }); continue; }
      cleanup.leftovers.push({ surface: item.surface, kind: item.kind, id: item.id, reason: errText(e).slice(0, 200) });
    }
  }
  for (const d of deleted) cleanup.deleted_counts[`${d.surface} ${d.kind}`] = (cleanup.deleted_counts[`${d.surface} ${d.kind}`] ?? 0) + 1;
}

let meta = null;
function writeResults(finishedAt = null) {
  const doc = {
    schema: 1,
    benchmark: "agent-sandbox",
    run_id: runId,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt,
    git_commit: meta?.git_commit ?? null,
    git_dirty: meta?.git_dirty ?? null,
    runner: meta?.runner ?? null,
    camelrun_build: meta?.camelrun_build ?? null,
    config: {
      runs: RUNS, cases: caseNames, surfaces: surfaceNames, concurrency: CONCURRENCY, max_usd: MAX_USD,
      max_minutes: MAX_MS / 60_000, session_timeout_minutes: SESSION_TIMEOUT_MS / 60_000,
      anthropic_model: ANTHROPIC_MODEL, openai_model: OPENAI_MODEL, prices_usd_per_mtok: PRICES,
    },
    sdk_versions: meta?.sdk_versions ?? null,
    surfaces: surfaceInfo,
    case_definitions: Object.fromEntries(caseNames.map((c) => [c, CASES[c]])),
    samples,
    skipped,
    cleanup,
    spend: { ...spend, note: `estimated_usd: model tokens at list price (or the vendor's list_cost where larger) for sessions whose usage the vendor reported; unreported_sessions counts the rest, each counted as $${UNKNOWN_SESSION_USD} in cap_usd. Sandbox runtime is billed separately by each vendor and is not included unless list_cost includes it.` },
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`);
}

meta = {
  camelrun_build: { url: `${CAMELRUN_URL}/v2/version`, before: await camelrunBuild(), after: null },
  git_commit: gitCommit(),
  git_dirty: gitDirty(),
  sdk_versions: { "@anthropic-ai/sdk": sdkVersion("@anthropic-ai/sdk"), openai: sdkVersion("openai"), node: process.version },
  runner: {
    platform: `${process.platform}-${process.arch}`,
    ci: process.env.GITHUB_ACTIONS ? "github-actions" : null,
    github_run_url: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    runner_label: process.env.RUNNER_NAME ? `${process.env.RUNNER_OS ?? ""} ${process.env.RUNNER_ARCH ?? ""}`.trim() : null,
    // The vendor's edge the client reached (Cloudflare colo), not where the sandbox ran: no vendor reports that.
    client_edge: {
      "api.anthropic.com": await edgeTrace("https://api.anthropic.com"),
      "api.openai.com": await edgeTrace("https://api.openai.com"),
      [new URL(CAMELRUN_URL).host]: await edgeTrace(CAMELRUN_URL),
    },
  },
};
log(`run ${runId}: surfaces=${surfaceNames.join(",")} cases=${caseNames.join(",")} runs=${RUNS} concurrency=${CONCURRENCY} max_usd=${MAX_USD}`);
writeResults();
try {
  await Promise.all(surfaceNames.map(runSurface));
} finally {
  log("cleaning up", created.length, "resources");
  await cleanupAll();
  meta.camelrun_build.after = await camelrunBuild();
  writeResults(new Date().toISOString());
}
const failed = samples.filter((s) => !s.ok).length;
log(`done: ${samples.length} samples (${failed} failed), ${skipped.length} skipped, reported model spend $${spend.estimated_usd.toFixed(4)} (cap counter $${spend.cap_usd.toFixed(4)}), ${cleanup.leftovers.length} leftovers -> ${outPath}`);
