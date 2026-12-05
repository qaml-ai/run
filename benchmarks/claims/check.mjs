#!/usr/bin/env node
// Renders a benchmark claim into postable text, or refuses it. A claim file (benchmarks/claims/<week>.json) holds one
// claim or an array of them:
//
//   { "run": "benchmarks/agent-sandbox/results/<file>.json@<commit>",
//     "text": "camelRun {median(camelrun-anthropic,plain,cold)}s vs Claude Managed Agents {median(anthropic,plain,cold)}s" }
//
// Every number in the posted text comes from a {placeholder} computed here from the committed file. The check refuses:
// a digit in the text it did not produce; values from more than one run; a run not measured by CI (runner.ci), with
// uncommitted benchmark code (git_dirty), against a camelRun that is not production, or on an unknown camelRun build;
// a cell with failed samples unless the text states its pass count with {ok(...)}; a v2/perf baseline whose measuredOn
// is not a GitHub runner. docs/benchmarks-posting.md has the process.
//
//   node benchmarks/claims/check.mjs                 # every benchmarks/claims/*.json
//   node benchmarks/claims/check.mjs FILE...
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { provenanceProblems, sec, stats } from "../agent-sandbox/report.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Reads `path@commit` from git. The commit must be in reviewed history: an ancestor of HEAD or of origin/main. */
export function loadRef(ref) {
  const m = /^([^@\s]+)@([0-9a-f]{7,40})$/.exec(String(ref ?? ""));
  if (!m) throw new Error(`run ${JSON.stringify(ref)} must be <path>@<commit>`);
  const [, path, short] = m;
  let sha;
  try { sha = git("rev-parse", "--verify", `${short}^{commit}`).trim(); } catch { throw new Error(`${ref}: commit ${short} is not in this clone (fetch with full history)`); }
  const reviewed = ["HEAD", "origin/main"].some((b) => { try { git("merge-base", "--is-ancestor", sha, b); return true; } catch { return false; } });
  if (!reviewed) throw new Error(`${ref}: commit ${short} is not on HEAD or origin/main`);
  let raw;
  try { raw = git("show", `${sha}:${path}`); } catch { throw new Error(`${ref}: ${path} does not exist at ${short}`); }
  return { ref, path, sha, doc: JSON.parse(raw) };
}

function kindOf(doc) {
  if (doc.benchmark === "agent-sandbox") return "sandbox";
  if (Number.isFinite(doc.medianMs)) return "startup";
  if (doc.workers && typeof doc.workers === "object") return "bundle";
  return null;
}
// What makes two values comparable: one sandbox run, or one perf baseline measurement.
const runIdentity = (r) => (kindOf(r.doc) === "sandbox" ? `run_id ${r.doc.run_id}` : `${r.path} measured ${r.doc.measuredAt} at ${r.doc.commit}`);

function sourceProblems(r) {
  const kind = kindOf(r.doc);
  if (!kind) return [`${r.ref}: not an agent-sandbox results file or a v2/perf baseline`];
  if (kind === "sandbox") return provenanceProblems(r.doc).map((p) => `${r.ref}: ${p}`);
  return /^github\b/i.test(r.doc.measuredOn ?? "") ? [] : [`${r.ref}: measuredOn is ${JSON.stringify(r.doc.measuredOn ?? null)}, not a GitHub runner`];
}

// Placeholder functions. `need(cell)` records a sandbox cell, so failed samples can be checked against {ok(...)}.
function evaluate(fn, args, r, ctx) {
  const d = r.doc, kind = kindOf(d);
  const arity = (n) => { if (args.length !== n) throw new Error(`{${fn}} takes ${n} argument${n === 1 ? "" : "s"}`); };
  const only = (k) => { if (kind !== k) throw new Error(`{${fn}} needs a ${k} file, ${r.ref} is ${kind}`); };
  const cell = (surface, c, phase) => {
    const key = `${surface}|${c}|${phase}`;
    const v = (ctx.st.get(r) ?? ctx.st.set(r, stats(d.samples)).get(r))[key];
    if (!v) throw new Error(`${r.ref} has no samples for ${surface}, ${c}, ${phase}`);
    ctx.cells.set(`${r.ref}#${key}`, v);
    return v;
  };
  const seconds = (v, q) => { if (v[q] === null) throw new Error(`${v.surface}, ${v.case}, ${v.phase}: no sample passed`); return sec(v[q]); };
  switch (fn) {
    case "median": case "p90": case "min": case "max": only("sandbox"); arity(3); return seconds(cell(...args), fn);
    case "ok": { only("sandbox"); arity(3); const v = cell(...args); ctx.stated.add(`${r.ref}#${args.join("|")}`); return `${v.ok}/${v.n}`; }
    case "ratio": { // how many times faster the first surface's median is than the second's
      only("sandbox"); arity(4);
      const a = cell(args[0], args[2], args[3]), b = cell(args[1], args[2], args[3]);
      if (a.median === null || b.median === null) throw new Error(`{ratio}: a cell has no passing sample`);
      return (b.median / a.median).toFixed(1);
    }
    case "runs": only("sandbox"); arity(0); return String(d.config.runs);
    case "date": arity(0); return kind === "sandbox" ? d.started_at.slice(0, 10) : d.measuredAt;
    case "run_url": only("sandbox"); arity(0); return d.runner?.github_run_url ?? "(none)";
    case "camelrun_commit": only("sandbox"); arity(0); return (d.camelrun_build?.before?.commit ?? "unknown").slice(0, 10);
    case "startup_ms": only("startup"); arity(0); return String(d.medianMs);
    case "measured_on": arity(0); return String(d.measuredOn);
    case "bundle_gzip_kib": case "bundle_raw_kib": {
      only("bundle"); arity(1);
      const w = d.workers[args[0]];
      if (!w) throw new Error(`${r.ref} has no worker ${args[0]}`);
      return String(fn === "bundle_gzip_kib" ? w.gzipKiB : w.rawKiB);
    }
    default: throw new Error(`unknown placeholder {${fn}}`);
  }
}

const PLACEHOLDER = /\{([a-z_0-9]+)(?:\(([^)]*)\))?(?:@([a-z_][a-z_0-9]*))?\}/g;

/** Renders one claim. `load` reads a `path@commit` ref (git by default). Returns { text } or { problems }. */
export function checkClaim(claim, { load = loadRef } = {}) {
  const problems = [];
  const refs = claim.runs ?? (claim.run ? { "": claim.run } : null);
  if (!refs || typeof claim.text !== "string") return { problems: ["a claim needs `run` (or `runs`) and `text`"] };
  const sources = {};
  for (const [alias, ref] of Object.entries(refs)) {
    try { sources[alias] = load(ref); } catch (e) { problems.push(e.message); }
  }
  if (problems.length) return { problems };
  const ctx = { st: new Map(), cells: new Map(), stated: new Set() };
  const used = new Set();
  let text = "", last = 0;
  for (const m of claim.text.matchAll(PLACEHOLDER)) {
    const literal = claim.text.slice(last, m.index);
    if (/\d/.test(literal)) problems.push(`a number written by hand: "${literal.trim()}". Every digit must come from a {placeholder}`);
    last = m.index + m[0].length;
    const alias = m[3] ?? (Object.keys(refs).length === 1 ? Object.keys(refs)[0] : null);
    const r = sources[alias];
    if (!r) { problems.push(`${m[0]}: ${alias === null ? "name its run with @<name> (the claim has several)" : `no run named ${JSON.stringify(alias)}`}`); continue; }
    used.add(r);
    try { text += literal + evaluate(m[1], m[2] ? m[2].split(",").map((s) => s.trim()) : [], r, ctx); } catch (e) { problems.push(`${m[0]}: ${e.message}`); }
  }
  const tail = claim.text.slice(last);
  if (/\d/.test(tail)) problems.push(`a number written by hand: "${tail.trim()}". Every digit must come from a {placeholder}`);
  text += tail;
  const ids = [...new Set([...used].map(runIdentity))];
  if (ids.length > 1) problems.push(`compares values from different runs (${ids.join("; ")}): a claim may only compare within one run`);
  for (const r of used) problems.push(...sourceProblems(r));
  for (const [key, v] of ctx.cells) {
    if (v.ok < v.n && !ctx.stated.has(key)) problems.push(`${v.surface}, ${v.case}, ${v.phase} had ${v.n - v.ok} failed of ${v.n} samples: state it with {ok(${v.surface},${v.case},${v.phase})}`);
  }
  return problems.length ? { problems: [...new Set(problems)] } : { text };
}

export function checkFile(file, opts) {
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  return (Array.isArray(parsed) ? parsed : [parsed]).map((claim) => checkClaim(claim, opts));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(here).filter((f) => f.endsWith(".json")).map((f) => join(here, f));
  let refused = 0;
  for (const file of files) {
    checkFile(file).forEach((res, i) => {
      const name = `${relative(process.cwd(), resolve(file))}${i ? ` #${i + 1}` : ""}`;
      if (res.text) console.log(`OK ${name}\n${res.text}\n`);
      else { refused++; console.log(`REFUSED ${name}\n${res.problems.map((p) => `  - ${p}`).join("\n")}\n`); }
    });
  }
  if (!files.length) console.log("no claims to check");
  process.exit(refused ? 1 : 0);
}
