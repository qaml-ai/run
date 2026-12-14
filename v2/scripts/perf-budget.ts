#!/usr/bin/env node
/**
 * Performance budgets for CI: each Worker's bundle size and the main Worker's cold start, judged against the
 * baselines in perf/ (rules and how to update them: perf/README.md). Run from v2/.
 *
 *   node --experimental-strip-types scripts/perf-budget.ts                         # both budgets, against the baselines
 *   node --experimental-strip-types scripts/perf-budget.ts --base-dir ../base/v2   # and against a base tree, same runner
 *   node --experimental-strip-types scripts/perf-budget.ts --only bundles
 *   node --experimental-strip-types scripts/perf-budget.ts --write-baseline --measured-on "github ubuntu-latest"
 *
 * Bundles: `wrangler deploy --dry-run --outdir` for each Worker in perf/bundle-baseline.json (ingress needs the
 * console built first: `npm run build:console` at the repo root). Cold start: `wrangler deploy --dry-run --outfile`
 * once, then `wrangler check startup --worker <bundle>` `runs` times, interleaved with the base tree when there is
 * one. The base dir is a v2/ directory of another checkout with its own node_modules.
 *
 * The job summary goes to --summary FILE or $GITHUB_STEP_SUMMARY. Exit code 1 when a budget fails, 2 on a usage or
 * measurement error (a missing Total Upload line, a bad profile): those are never read as a pass.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type BundleSize,
  judgeBundles,
  judgeStartup,
  parseBundleBaseline,
  parseStartupBaseline,
  parseTotalUpload,
  PerfBudgetError,
  profileStartupMs,
  renderBundleSummary,
  renderStartupSummary,
  updatedBundleBaseline,
  updatedStartupBaseline,
} from "./perf-budget-lib.ts";

const HEAD = resolve(".");
const STARTUP_BASELINE = join(HEAD, "perf/startup-baseline.json");
const BUNDLE_BASELINE = join(HEAD, "perf/bundle-baseline.json");

function usage(msg: string): never {
  console.error(`perf-budget: ${msg}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let baseDir: string | null = null;
let only: "startup" | "bundles" | null = null;
let summaryPath = process.env.GITHUB_STEP_SUMMARY || null;
let writeBaseline = false;
let runsOverride: number | null = null;
let commit: string | null = null;
let measuredOn = process.env.PERF_MEASURED_ON || (process.env.GITHUB_ACTIONS ? `github ${process.env.RUNNER_OS ?? ""} ${process.env.RUNNER_ARCH ?? ""}`.trim() : null);
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  const next = () => args[++i] ?? usage(`${a} takes a value`);
  if (a === "--base-dir") baseDir = resolve(next());
  else if (a === "--only") {
    const v = next();
    if (v !== "startup" && v !== "bundles") usage("--only takes startup or bundles");
    only = v;
  } else if (a === "--summary") summaryPath = next();
  else if (a === "--write-baseline") writeBaseline = true;
  else if (a === "--measured-on") measuredOn = next();
  else if (a === "--commit") commit = next();
  else if (a === "--runs") {
    runsOverride = Number(next());
    if (!Number.isInteger(runsOverride) || runsOverride < 1 || runsOverride % 2 === 0) usage("--runs takes an odd positive integer");
  } else usage(`unknown argument ${a}`);
}
if (writeBaseline && !measuredOn) usage("--write-baseline needs --measured-on NAME (where these numbers were measured, e.g. \"github ubuntu-latest\")");
if (baseDir && !existsSync(join(baseDir, "node_modules/.bin/wrangler"))) usage(`--base-dir ${baseDir} has no node_modules/.bin/wrangler`);

const OUT = join(HEAD, ".perf");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

function wrangler(dir: string, wargs: string[], logName: string): string {
  const res = spawnSync(join(dir, "node_modules/.bin/wrangler"), wargs, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: ".wrangler/logs", NO_COLOR: "1", FORCE_COLOR: "0", SPLIT_DRY_RUN: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  const log = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  writeFileSync(join(OUT, logName), log);
  if (res.status !== 0) {
    console.error(log.split("\n").slice(-30).join("\n"));
    throw new PerfBudgetError(`wrangler ${wargs.slice(0, 2).join(" ")} failed in ${dir} (exit ${res.status ?? res.signal}); log in .perf/${logName}`);
  }
  return log;
}

function summary(text: string) {
  console.log(text);
  if (summaryPath) appendFileSync(summaryPath, `${text}\n`);
}

function gitHead(): string {
  if (commit) return commit;
  const r = spawnSync("git", ["rev-parse", "--short=9", "HEAD"], { encoding: "utf8" });
  if (r.status !== 0) throw new PerfBudgetError("git rev-parse HEAD failed (no git checkout here? pass --commit SHA)");
  return r.stdout.trim();
}

function measureBundles(): "pass" | "fail" {
  const baseline = parseBundleBaseline(JSON.parse(readFileSync(BUNDLE_BASELINE, "utf8")));
  const measured: Record<string, BundleSize> = {};
  for (const [name, budget] of Object.entries(baseline.workers)) {
    const log = wrangler(HEAD, ["deploy", "--dry-run", "-c", budget.config, "--outdir", join(OUT, "bundles", name)], `bundle-${name}.log`);
    measured[name] = parseTotalUpload(log);
    console.log(`bundle ${name}: ${measured[name]!.rawKiB} KiB, gzip ${measured[name]!.gzipKiB} KiB`);
  }
  const j = judgeBundles(baseline, measured);
  summary(renderBundleSummary(baseline, j));
  if (writeBaseline) {
    writeFileSync(BUNDLE_BASELINE, `${JSON.stringify(updatedBundleBaseline(baseline, measured, new Date().toISOString().slice(0, 10), gitHead()), null, 2)}\n`);
    console.log("wrote perf/bundle-baseline.json");
  }
  return j.verdict;
}

function measureStartup(): "pass" | "fail" {
  const baseline = parseStartupBaseline(JSON.parse(readFileSync(STARTUP_BASELINE, "utf8")));
  const runs = runsOverride ?? baseline.runs;
  const trees: Array<{ label: "head" | "base"; dir: string; bundle: string; ms: number[] }> = [];
  if (baseDir) {
    if (!existsSync(join(baseDir, baseline.config))) throw new PerfBudgetError(`the base tree has no ${baseline.config}`);
    trees.push({ label: "base", dir: baseDir, bundle: join(OUT, "base.bundle"), ms: [] });
  }
  trees.push({ label: "head", dir: HEAD, bundle: join(OUT, "head.bundle"), ms: [] });
  for (const t of trees) wrangler(t.dir, ["deploy", "--dry-run", "-c", baseline.config, "--outfile", t.bundle], `startup-build-${t.label}.log`);
  const measure = (from: number, to: number) => {
    for (let i = from; i <= to; i++) {
      for (const t of trees) {
        const profile = join(OUT, `${t.label}-${i}.cpuprofile`);
        wrangler(t.dir, ["check", "startup", "-c", baseline.config, "--worker", t.bundle, "--outfile", profile], `startup-${t.label}-${i}.log`);
        const ms = profileStartupMs(JSON.parse(readFileSync(profile, "utf8")));
        t.ms.push(ms);
        console.log(`startup ${t.label} run ${i}: ${ms} ms`);
      }
    }
  };
  const head = trees.find((t) => t.label === "head")!.ms;
  const base = trees.find((t) => t.label === "base")?.ms ?? null;
  measure(1, runs);
  let j = judgeStartup(baseline, head, base);
  if (j.verdict === "fail" && !writeBaseline) {
    // Two identical trees measured 5.6% apart on one sprite (perf/README.md): before failing, measure as many runs
    // again and judge all of them, so one noisy round does not fail a PR. The summary shows every run.
    console.log(`startup over budget after ${runs} runs (${j.failures.join("; ")}); measuring ${runs} more to confirm`);
    measure(runs + 1, runs * 2 + 1);
    j = judgeStartup(baseline, head, base);
    j.notes.push(`the first ${runs} runs were over budget, so ${runs + 1} more were measured; the verdict is on all ${head.length}`);
  }
  summary(renderStartupSummary(baseline, j, head, base));
  if (writeBaseline) {
    writeFileSync(STARTUP_BASELINE, `${JSON.stringify(updatedStartupBaseline(baseline, j.headMs, measuredOn!, new Date().toISOString().slice(0, 10), gitHead()), null, 2)}\n`);
    console.log("wrote perf/startup-baseline.json");
  }
  return j.verdict;
}

try {
  const verdicts: string[] = [];
  if (only !== "startup") verdicts.push(measureBundles());
  if (only !== "bundles") verdicts.push(measureStartup());
  if (verdicts.includes("fail")) {
    console.error("perf-budget: a budget failed. If the cost is intended, update the baseline as perf/README.md says.");
    process.exit(writeBaseline ? 0 : 1);
  }
} catch (err) {
  if (err instanceof PerfBudgetError || err instanceof SyntaxError) usage(err.message);
  throw err;
}
