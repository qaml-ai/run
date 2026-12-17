#!/usr/bin/env node
// DeepSeek swarm runner: N sandboxed bash agents on camelRun's native /v2 API, one npm package each. Each answer is
// graded against the npm registry (no LLM), cost and timing come from RunRecord.usage (MEASURED), and a comparison
// prices the same token counts at other platforms' list prices (COMPUTED, comparison.mjs). See README.md.
//
//   node swarm.mjs --dry-run --n 50 --live --report out/dry
//   node swarm.mjs --base https://run-v2-pilot.camelai.dev --key-file ~/.config/camelrun-eval/v2-tenant --n 10 --report out/n10
//
// Zero dependencies: Node >= 20 (built-in fetch, node:test). The API key is read from --key-file only, kept in memory
// and never logged or written anywhere.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { computeComparison, loadPricing } from "./comparison.mjs";
import { bucketFor, compareWithTruth, createRegistry, parseReply, taskPrompt } from "./lib/grade.mjs";
import { createClient, HttpError } from "./lib/http.mjs";
import { createLiveView } from "./lib/live.mjs";
import { crossCheckUsage, round8, summarize } from "./lib/metrics.mjs";
import { runPool } from "./lib/pool.mjs";
import { writeReport } from "./lib/report.mjs";
import { SafetyMonitor, startWatcher } from "./lib/safety.mjs";
import { startStubServer } from "./lib/stub-server.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4-flash";
export const ALT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash";
const TERMINAL = new Set(["completed", "failed", "cancelled", "input_required"]);
const INSTRUCTIONS =
  "You audit one npm package in your own sandbox with bash. Be brief. Your final message is exactly one JSON object and nothing else.";

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- CLI parsing ----

const FLAGS = {
  base: "string",
  "key-file": "string",
  n: "int",
  concurrency: "int",
  "ramp-per-sec": "number",
  model: "string",
  "instance-type": "string",
  "spend-limit-usd": "number",
  "max-total-usd": "number",
  "max-steps": "int",
  "poll-ms": "int",
  "run-timeout-sec": "int",
  "watch-url": "string",
  live: "bool",
  report: "string",
  "dry-run": "bool",
  packages: "string",
  cleanup: "bool",
  "start-mode": "string",
  "registry-base": "string",
  "project-n": "int",
  tag: "string",
  help: "bool",
};

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    // Keys are never accepted on the command line.
    if (/^(key|api-key|token|apikey)$/i.test(name)) throw new Error(`--${name} is not accepted: put the key in a file and pass --key-file`);
    const type = FLAGS[name];
    if (!type) throw new Error(`unknown flag --${name}`);
    if (type === "bool") {
      out[name] = inline === undefined ? true : inline !== "false";
      continue;
    }
    const v = inline ?? argv[++i];
    if (v === undefined) throw new Error(`--${name} needs a value`);
    if (type === "int" || type === "number") {
      const num = Number(v);
      if (!Number.isFinite(num) || (type === "int" && !Number.isInteger(num))) throw new Error(`--${name} must be a ${type === "int" ? "whole number" : "number"}`);
      out[name] = num;
    } else out[name] = v;
  }
  return out;
}

export function resolveOptions(flags) {
  const o = {
    base: flags.base,
    keyFile: flags["key-file"],
    n: flags.n ?? 10,
    concurrency: flags.concurrency ?? 25,
    rampPerSec: flags["ramp-per-sec"] ?? 5,
    model: flags.model ?? DEFAULT_MODEL,
    instanceType: flags["instance-type"] ?? "standard-1",
    spendLimitUsd: flags["spend-limit-usd"] ?? 0.05,
    maxTotalUsd: flags["max-total-usd"] ?? 5,
    maxSteps: flags["max-steps"] ?? 30,
    pollMs: flags["poll-ms"] ?? 3000,
    runTimeoutSec: flags["run-timeout-sec"] ?? 600,
    watchUrl: flags["watch-url"],
    live: Boolean(flags.live),
    report: flags.report,
    dryRun: Boolean(flags["dry-run"]),
    packagesFile: flags.packages ?? join(here, "packages-1000.txt"),
    cleanup: Boolean(flags.cleanup),
    startMode: flags["start-mode"] ?? "two-step",
    registryBase: flags["registry-base"] ?? "https://registry.npmjs.org",
    projectN: flags["project-n"] ?? 1000,
    tag: flags.tag,
  };
  if (!["two-step", "inline"].includes(o.startMode)) throw new Error("--start-mode is two-step or inline");
  if (!(o.n >= 1)) throw new Error("--n must be >= 1");
  if (!(o.concurrency >= 1)) throw new Error("--concurrency must be >= 1");
  if (!(o.rampPerSec > 0)) throw new Error("--ramp-per-sec must be > 0");
  if (!(o.spendLimitUsd > 0)) throw new Error("--spend-limit-usd must be > 0");
  if (!(o.maxTotalUsd > 0)) throw new Error("--max-total-usd must be > 0");
  if (!o.dryRun && !o.base) throw new Error("--base is required (or --dry-run)");
  if (!o.dryRun && !o.keyFile) throw new Error("--key-file is required (or --dry-run)");
  return o;
}

/** A key file is JSON `{ "apiKey": "..." }` or the raw key on its own. The key is returned, never printed. */
export function readKeyFile(path) {
  const p = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const text = readFileSync(p, "utf8").trim();
  if (!text) throw new Error(`key file ${path} is empty`);
  if (text.startsWith("{")) {
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error(`key file ${path} is not valid JSON`);
    }
    if (typeof j.apiKey !== "string" || !j.apiKey) throw new Error(`key file ${path} has no "apiKey"`);
    return j.apiKey;
  }
  if (/\s/.test(text)) throw new Error(`key file ${path} must hold one key (no spaces)`);
  return text;
}

/** `name@version` per line; `#` comments and blank lines skipped. Scoped names keep their leading `@`. */
export function parsePackages(text) {
  const out = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.lastIndexOf("@");
    if (at <= 0) throw new Error(`packages line without a version: ${line}`);
    out.push({ name: line.slice(0, at), version: line.slice(at + 1) });
  }
  return out;
}

function utcTag(d = new Date()) {
  return d.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

// ---- The swarm ----

export function newRecord(index, pkg, key) {
  return { index, name: pkg.name, version: pkg.version, key, agentId: null, runId: null, state: "queued", submitAt: null, doneAt: null, status: null, usage: null, error: null, reply: null, truth: null, mismatches: null, bucket: null, riskScore: null, oneLine: null };
}

/**
 * runSwarm(opts, deps) -> { records, summary, comparison, stopReason, config }
 * deps: { fetchImpl, sleep, now, log, onTick, registryFetchJson, control }
 *   control: an object the caller can set `stopLaunching = reason` or `abortAll = true` on (Ctrl-C).
 */
export async function runSwarm(opts, deps = {}) {
  const { fetchImpl = globalThis.fetch, sleep = sleepReal, now = () => Date.now(), log = () => {}, control = {}, onTick = () => {} } = deps;
  const tag = opts.tag ?? utcTag();
  const packages = opts.packages.slice(0, opts.n);
  if (packages.length < opts.n) log(`only ${packages.length} packages available; running ${packages.length}, not ${opts.n}`);
  const records = packages.map((p, i) => newRecord(i, p, `swarm-${tag}-${String(i).padStart(4, "0")}`));
  const monitor = new SafetyMonitor({ maxTotalUsd: opts.maxTotalUsd });
  let httpRetries = 0;
  const client = createClient({ base: opts.base, apiKey: opts.apiKey, fetchImpl, sleep, onRetry: (r) => {
    httpRetries++;
    log(`retry ${r.method} ${r.path.replace(/\/runs\/.*/, "/runs/…")} after ${r.status || "network error"} in ${r.waitMs} ms (attempt ${r.attempt})`);
  } });
  const registry = createRegistry({
    base: opts.registryBase,
    fetchJson:
      deps.registryFetchJson ??
      (async (url) => {
        const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`registry ${res.status} for ${url}`);
        return res.json();
      }),
  });

  let watcher = null;
  if (opts.watchUrl) {
    watcher = await startWatcher(opts.watchUrl, monitor, deps.watcherOptions);
    log(`watching ${opts.watchUrl}: baseline ${Math.round(watcher.baselineMs)} ms, stop above ${Math.round(watcher.limitMs)} ms or on non-2xx`);
  }

  const shouldLaunch = () => control.stopLaunching || monitor.check();
  // Checked on every poll, so a spend trip aborts running runs at once, not at the next launch.
  const abortRequested = () => {
    if (control.abortAll) return true;
    monitor.check();
    return monitor.isSpendTrip();
  };

  async function finish(rec, fields) {
    Object.assign(rec, fields, { doneAt: now() });
    monitor.recordResult(rec.bucket);
    if (rec.usage) monitor.recordSpend(rec.key, rec.usage.costUsd);
    rec.state = rec.bucket === "success" ? "done" : "failed";
    log(`${rec.bucket === "success" ? "ok  " : "FAIL"} #${rec.index} ${rec.name}@${rec.version} ${rec.bucket}${rec.usage ? ` $${Number(rec.usage.costUsd ?? 0).toFixed(6)}` : ""}`);
  }

  async function runOne(rec) {
    rec.state = "launching";
    rec.submitAt = now();
    const prompt = taskPrompt(rec.name, rec.version);
    const idempotencyKey = `${rec.key}-r1`;
    const agentPath = (id) => `/v2/agents/${encodeURIComponent(id)}`;
    let run;
    try {
      const config = { model: opts.model, builtins: ["bash"], sandbox: { instanceType: opts.instanceType }, instructions: INSTRUCTIONS };
      if (opts.startMode === "inline") {
        // One call: create + start. The initial run gets NO per-run spend limit on this path (index.ts passes one only
        // from the facades), so the agent's config limit is the only cap. two-step is the default for that reason.
        const put = await client.put(agentPath(rec.key), { ...config, spendLimitUsd: opts.spendLimitUsd, prompt, wait: false, idempotencyKey });
        rec.agentId = put.body.id;
        run = put.body.run;
        if (!run?.id) throw new HttpError("PUT", agentPath(rec.key), put.status, { error: { code: "no_run", message: "PUT with a prompt returned no run" } }, put.attempts);
      } else {
        const put = await client.put(agentPath(rec.key), { ...config, spendLimitUsd: opts.spendLimitUsd });
        rec.agentId = put.body.id;
        const post = await client.post(`${agentPath(rec.agentId)}/runs`, { prompt, wait: false, whileRunning: "queue", spendLimitUsd: opts.spendLimitUsd, maxSteps: opts.maxSteps, idempotencyKey });
        run = post.body;
      }
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      await finish(rec, { error: { code: err.code, status: err.status, message: err.message }, bucket: bucketFor({ launchError: err }) });
      return;
    }
    rec.runId = run.id;
    rec.state = run.status === "running" ? "running" : "booting";

    // Poll until the run ends. Jittered so 1,000 agents don't poll in lockstep.
    const deadline = now() + opts.runTimeoutSec * 1000;
    let aborted = false;
    let pollFailures = 0;
    while (!TERMINAL.has(run.status)) {
      if (!aborted && (abortRequested() || now() > deadline)) {
        aborted = true;
        await client.post(`${agentPath(rec.agentId)}/abort`, {}).catch((e) => log(`abort #${rec.index} failed: ${e.message}`));
      }
      await sleep(opts.pollMs * (0.75 + Math.random() * 0.5));
      try {
        run = (await client.get(`${agentPath(rec.agentId)}/runs/${encodeURIComponent(rec.runId)}`)).body;
        pollFailures = 0;
      } catch (err) {
        if (!(err instanceof HttpError) || ++pollFailures >= 5) {
          await finish(rec, { error: { code: err.code ?? "poll_failed", status: err.status, message: err.message }, bucket: "other" });
          return;
        }
        continue;
      }
      if (run.usage) {
        rec.usage = run.usage;
        monitor.recordSpend(rec.key, run.usage.costUsd);
      }
      if (run.status === "running") rec.state = "running";
    }
    if (run.status === "input_required") await client.post(`${agentPath(rec.agentId)}/abort`, {}).catch(() => {});

    const reply = run.status === "completed" ? parseReply(run.output ?? run.text) : null;
    let truth = null;
    let comparison = null;
    let gradeError = null;
    if (reply) {
      try {
        truth = await registry.truth(rec.name, rec.version);
        comparison = compareWithTruth(reply, truth);
      } catch (err) {
        gradeError = String(err.message ?? err);
      }
    }
    const bucket = gradeError ? "other" : bucketFor({ run, reply, comparison });
    await finish(rec, {
      status: run.status,
      usage: run.usage ?? null,
      error: run.error ?? (gradeError ? { code: "grade_failed", message: gradeError } : null),
      reply,
      truth,
      mismatches: comparison?.mismatches ?? null,
      bucket,
      riskScore: reply && Number.isFinite(Number(reply.riskScore)) ? Number(reply.riskScore) : null,
      oneLine: reply && typeof reply.oneLine === "string" ? reply.oneLine.slice(0, 300) : null,
      serverStartedAt: run.startedAt ?? null,
      serverEndedAt: run.endedAt ?? null,
    });
  }

  const tick = setInterval(() => onTick({ records, monitor, startedAt: records.find((r) => r.submitAt)?.submitAt ?? null }), 250);
  tick.unref?.();
  let pool;
  try {
    pool = await runPool({ items: records, concurrency: opts.concurrency, rampPerSec: opts.rampPerSec, task: runOne, shouldLaunch, now, sleep });
  } finally {
    clearInterval(tick);
    watcher?.stop();
  }
  for (const e of pool.errors) log(`#${e.index} crashed: ${e.error?.stack ?? e.error}`);
  const stopReason = pool.stopReason;
  if (stopReason) log(`STOPPED LAUNCHING after ${pool.launched} of ${records.length}: ${stopReason}`);
  onTick({ records, monitor, startedAt: records.find((r) => r.submitAt)?.submitAt ?? null, final: true });

  // Ledger cross-check. The ledger settles asynchronously, so a small delta right after the run is expected.
  const measuredUsd = round8(records.reduce((a, r) => a + (Number(r.usage?.costUsd) || 0), 0));
  let usageCrossCheck;
  try {
    const usage = await client.get(`/v2/usage?days=1&by=agent&limit=1000`, { retryOn: [429, 503] });
    usageCrossCheck = crossCheckUsage(usage.body, records.map((r) => r.agentId).filter(Boolean), measuredUsd);
  } catch (err) {
    usageCrossCheck = { available: false, reason: err.message };
  }

  if (opts.cleanup) {
    const ids = records.map((r) => r.agentId).filter(Boolean);
    let deleted = 0;
    await runPool({ items: ids, concurrency: 10, rampPerSec: 20, sleep, now, task: async (id) => {
      try {
        await client.del(`/v2/agents/${encodeURIComponent(id)}`);
        deleted++;
      } catch (err) {
        log(`delete ${id} failed: ${err.message}`);
      }
    } });
    log(`cleanup: deleted ${deleted} of ${ids.length} agents`);
  }

  const summary = summarize(records, { requestedN: opts.n, model: opts.model, instanceType: opts.instanceType, usageCrossCheck, stopReason, httpRetries });
  const comparison = computeComparison(summary, opts.pricing ?? loadPricing(), { projectN: opts.projectN });
  const config = { model: opts.model, instanceType: opts.instanceType, n: opts.n, concurrency: opts.concurrency, rampPerSec: opts.rampPerSec, spendLimitUsd: opts.spendLimitUsd, maxTotalUsd: opts.maxTotalUsd, maxSteps: opts.maxSteps, startMode: opts.startMode, dryRun: Boolean(opts.dryRun), base: opts.dryRun ? "stub" : opts.base, tag, watchUrl: opts.watchUrl ?? null };
  return { records, summary, comparison, stopReason, config };
}

// ---- main ----

function printSummary(s, out = console.log) {
  const pct = (x) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);
  const ms = (x) => (x === null ? "-" : `${(x / 1000).toFixed(1)}s`);
  out(`\nMEASURED  ${s.finished} of ${s.requestedN} agents finished on ${s.model} (${s.instanceType})`);
  out(`  success ${s.success}/${s.finished} (${pct(s.successRate)})  buckets ${Object.entries(s.buckets).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  out(`  total $${s.cost.totalUsd.toFixed(8)} (VM $${s.cost.vmUsdIncluded.toFixed(8)} included), $${(s.cost.perAgentUsd ?? 0).toFixed(8)}/agent`);
  out(`  tokens in ${s.tokens.input} (cache read ${s.tokens.cacheRead}) out ${s.tokens.output}`);
  out(`  firstToolMs p50 ${ms(s.firstToolMs.p50)} p95 ${ms(s.firstToolMs.p95)} max ${ms(s.firstToolMs.max)}; vmBootMs p50 ${ms(s.vmBootMs.p50)} p95 ${ms(s.vmBootMs.p95)}; boot source ${JSON.stringify(s.vmBootSource)}`);
  out(`  wall time ${ms(s.wallMs)} (first submit to last done); http retries ${s.httpRetries}`);
  const x = s.usageCrossCheck;
  out(x?.available ? `  ledger /v2/usage?by=agent: $${x.ledgerUsd.toFixed(8)} for ${x.agentsFound}/${x.agentsExpected} agents, delta $${x.deltaUsd.toFixed(8)}${x.note ? ` (${x.note})` : ""}` : `  ledger cross-check unavailable: ${x?.reason}`);
  if (s.stopReason) out(`  STOPPED LAUNCHING: ${s.stopReason}`);
}

const HELP = `node swarm.mjs [--dry-run | --base <url> --key-file <path>] [options]

  --n <N>                 agents to run (default 10)
  --concurrency <C>       agents in flight at once (default 25)
  --ramp-per-sec <r>      new agents started per second at most (default 5)
  --model <id>            default ${DEFAULT_MODEL}; alt ${ALT_MODEL}
  --instance-type <t>     sandbox VM size (default standard-1)
  --spend-limit-usd <x>   per-run spend limit (default 0.05)
  --max-total-usd <x>     global kill switch: stop launching and abort running runs above it (default 5)
  --max-steps <n>         per-run model turn cap (default 30)
  --watch-url <url>       a different tenant's or public health URL; stop on non-2xx or > 3x baseline latency
  --live                  terminal dashboard (plain lines when not a TTY)
  --report <dir>          write results.json and results.html there
  --packages <file>       name@version per line (default packages-1000.txt)
  --cleanup               DELETE the agents at the end
  --start-mode <m>        two-step (PUT config, POST run with spendLimitUsd; default) or inline (PUT with prompt)
  --dry-run               run against the built-in stub server: no network at all
  --project-n <N>         N for the "projected" rows (default 1000; only shown when larger than the measured N)
  --poll-ms, --run-timeout-sec, --registry-base, --tag

The API key is read only from --key-file (JSON {"apiKey": ...} or the raw key). It is never accepted as a flag.`;

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    console.log(HELP);
    return 0;
  }
  const opts = resolveOptions(flags);
  opts.packages = parsePackages(readFileSync(opts.packagesFile, "utf8"));

  let stub = null;
  if (opts.dryRun) {
    stub = await startStubServer();
    opts.base = stub.url;
    opts.registryBase = `${stub.url}/registry`;
    opts.apiKey = "dry-run-key";
    opts.pollMs = Math.min(opts.pollMs, 200);
    if (opts.watchUrl === "stub") opts.watchUrl = `${stub.url}/health`;
  } else {
    opts.apiKey = readKeyFile(opts.keyFile);
  }

  const tty = Boolean(process.stdout.isTTY);
  const live = opts.live ? createLiveView({ n: Math.min(opts.n, opts.packages.length), model: opts.model, tty, out: process.stdout, maxTotalUsd: opts.maxTotalUsd }) : null;
  const logLines = [];
  const log = (line) => {
    logLines.push(`${new Date().toISOString()} ${line}`);
    if (live?.tty) live.note(line);
    else console.log(line);
  };
  log(`${opts.dryRun ? "DRY RUN (stub server, no network): " : ""}${opts.n} agents on ${opts.model}, ${opts.instanceType}, concurrency ${opts.concurrency}, ramp ${opts.rampPerSec}/s, $${opts.spendLimitUsd}/run, kill switch $${opts.maxTotalUsd}`);

  const control = {};
  let interrupts = 0;
  process.on("SIGINT", () => {
    interrupts++;
    if (interrupts === 1) {
      control.stopLaunching = "Ctrl-C: stopped launching; waiting for running agents (Ctrl-C again aborts them)";
      log(control.stopLaunching);
    } else {
      control.abortAll = true;
      log("Ctrl-C again: aborting running agents");
    }
  });

  let result;
  try {
    result = await runSwarm(opts, { log, control, onTick: (t) => live?.render(t) });
  } finally {
    live?.close();
    await stub?.close();
  }
  printSummary(result.summary);
  for (const row of result.comparison.rows.filter((r) => r.basis === "COMPUTED")) {
    console.log(`COMPUTED  ${row.projected ? "projected " : ""}${row.label}: N=${row.n} $${row.totalUsd.toFixed(6)}${row.wallFloorMs ? `, wall >= ${(row.wallFloorMs / 1000).toFixed(0)}s` : ""}${row.verify ? " [verify]" : ""}`);
  }
  if (opts.report) {
    const dir = resolve(opts.report);
    mkdirSync(dir, { recursive: true });
    const paths = writeReport(dir, result);
    writeFileSync(join(dir, "run.log"), logLines.join("\n") + "\n");
    console.log(`report: ${paths.json} ${paths.html}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`swarm: ${err.message}`);
      process.exit(1);
    },
  );
}
