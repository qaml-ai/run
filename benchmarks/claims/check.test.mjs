// node --test benchmarks/claims/  (needs full git history: the claims read committed files with git show)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { sec, starterClaim, stats } from "../agent-sandbox/report.mjs";
import { checkClaim, loadRef } from "./check.mjs";

// The first run, local and before /v2/version, as committed: runner.ci is null.
const TODAY = "benchmarks/agent-sandbox/results/2026-12-04T18-49-36Z.json@50ccae13c";
const real = loadRef(TODAY).doc;
const st = stats(real.samples);
const SHA = "10dd76904aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

// Fixtures derived from the real file, loaded by name instead of from git.
const clone = (d) => JSON.parse(JSON.stringify(d));
function ciRun() {
  const d = clone(real);
  d.runner.ci = "github-actions";
  d.runner.github_run_url = "https://github.com/qaml-ai/run/actions/runs/1";
  d.camelrun_build = { url: "https://run.camelai.com/v2/version", before: { version_id: "v-1", commit: SHA }, after: { version_id: "v-1", commit: SHA } };
  return d;
}
function pilotRun() {
  // A camelRun-only run against the pilot environment, a week later, measured by CI.
  const d = ciRun();
  d.run_id = "pilotfixture1";
  d.started_at = "2026-12-11T10:00:00.000Z";
  d.config.surfaces = ["camelrun-anthropic", "camelrun-openai"];
  d.surfaces["camelrun-anthropic"].base_url = "https://run-v2-pilot.camelai.dev/anthropic";
  d.surfaces["camelrun-openai"].base_url = "https://run-v2-pilot.camelai.dev/openai/v1";
  d.samples = d.samples.filter((s) => s.surface.startsWith("camelrun")).map((s) => ({ ...s, ms: Math.round(s.ms / 2) }));
  return d;
}
const fixtures = { "fixture:ci@0000000": ciRun(), "fixture:pilot@0000000": pilotRun() };
const load = (ref) => (fixtures[ref] ? { ref, path: ref, sha: "0", doc: fixtures[ref] } : loadRef(ref));
const refused = (res, re) => {
  assert.equal(res.text, undefined, `expected a refusal, got: ${res.text}`);
  assert.ok(res.problems.some((p) => re.test(p)), `no problem matching ${re}:\n${res.problems.join("\n")}`);
};

test("the retracted draft (pilot boot numbers against an old vendor run) is refused", () => {
  const res = checkClaim({
    runs: { pilot: "fixture:pilot@0000000", vendor: TODAY },
    text: "camelRun now boots an agent sandbox in {median(camelrun-anthropic,plain,cold)@pilot}s; Claude Managed Agents takes {median(anthropic,plain,cold)@vendor}s.",
  }, { load });
  refused(res, /different runs \(run_id pilotfixture1; run_id mx9c8j4s266c\)/);
  refused(res, /camelrun-anthropic measured https:\/\/run-v2-pilot\.camelai\.dev\/anthropic, not production/);
  refused(res, /runner\.ci is null/);
});

test("the retracted draft with its numbers typed in is refused for every hand-written digit", () => {
  const res = checkClaim({ run: "fixture:ci@0000000", text: "camelRun boots in 1.9s vs 3.8s on Claude Managed Agents" }, { load });
  refused(res, /a number written by hand: "camelRun boots in 1\.9s vs 3\.8s/);
});

test("a correct claim renders every number from the run", () => {
  const res = checkClaim({
    run: "fixture:ci@0000000",
    text: "{date}, {runs} runs: camelRun {median(camelrun-anthropic,plain,cold)}s vs Claude Managed Agents {median(anthropic,plain,cold)}s ({ratio(camelrun-anthropic,anthropic,plain,cold)}x), build {camelrun_commit}. {run_url}",
  }, { load });
  assert.deepEqual(res.problems, undefined);
  const a = st["camelrun-anthropic|plain|cold"].median, b = st["anthropic|plain|cold"].median;
  assert.equal(res.text, `2026-12-04, 5 runs: camelRun ${sec(a)}s vs Claude Managed Agents ${sec(b)}s (${(b / a).toFixed(1)}x), build ${SHA.slice(0, 10)}. https://github.com/qaml-ai/run/actions/runs/1`);
});

test("the draft claim the weekly workflow writes renders for a CI run", () => {
  const claim = { ...starterClaim(fixtures["fixture:ci@0000000"], "x", "0", st), run: "fixture:ci@0000000" };
  const res = checkClaim(claim, { load });
  assert.deepEqual(res.problems, undefined);
  assert.match(res.text, new RegExp(`Claude Managed Agents ${sec(st["anthropic|plain|cold"].median).replace(".", "\\.")}s;`));
});

test("a cell with failed samples needs its pass count stated", () => {
  const text = "camelRun (OpenAI SDK), apt units, second session: {median(camelrun-openai,apt_small,warm)}s";
  refused(checkClaim({ run: "fixture:ci@0000000", text }, { load }), /1 failed of 5 samples: state it with \{ok\(camelrun-openai,apt_small,warm\)\}/);
  const ok = checkClaim({ run: "fixture:ci@0000000", text: `${text} ({ok(camelrun-openai,apt_small,warm)} passed)` }, { load });
  assert.match(ok.text, /s \(4\/5 passed\)$/);
});

test("dirty, unknown-build and mid-run-deploy runs are refused", () => {
  const text = "{median(camelrun-anthropic,plain,cold)}s";
  fixtures["fixture:dirty@0000000"] = Object.assign(ciRun(), { git_dirty: true });
  refused(checkClaim({ run: "fixture:dirty@0000000", text }, { load }), /uncommitted changes/);
  fixtures["fixture:nobuild@0000000"] = Object.assign(ciRun(), { camelrun_build: { before: { error: "GET /v2/version: HTTP 404" } } });
  refused(checkClaim({ run: "fixture:nobuild@0000000", text }, { load }), /camelRun build is unknown: GET \/v2\/version: HTTP 404/);
  const moved = ciRun();
  moved.camelrun_build.after.version_id = "v-2";
  fixtures["fixture:moved@0000000"] = moved;
  refused(checkClaim({ run: "fixture:moved@0000000", text }, { load }), /changed version during the run/);
});

test("today's committed results file is refused: not measured in CI", () => {
  const res = checkClaim({ run: TODAY, text: "camelRun {median(camelrun-anthropic,plain,cold)}s vs {median(anthropic,plain,cold)}s" });
  refused(res, /not measured in CI \(runner\.ci is null\)/);
  refused(res, /no camelrun_build/);
});

test("a run must be a committed file at a reviewed commit", () => {
  refused(checkClaim({ run: "benchmarks/agent-sandbox/results/2026-12-04T18-49-36Z.json", text: "x" }), /must be <path>@<commit>/);
  refused(checkClaim({ run: "benchmarks/agent-sandbox/results/nope.json@50ccae13c", text: "x" }), /does not exist at 50ccae13c/);
});

// v2/perf baselines: the same claim shape against the committed baseline JSON.
const perfSha = execFileSync("git", ["log", "-1", "--format=%h", "origin/main", "--", "v2/perf/startup-baseline.json"], { encoding: "utf8" }).trim();
test("a v2/perf startup claim renders from the committed baseline measured on a GitHub runner", { skip: !perfSha && "no origin/main with v2/perf" }, () => {
  const ref = `v2/perf/startup-baseline.json@${perfSha}`;
  const doc = loadRef(ref).doc;
  const res = checkClaim({ run: ref, text: "Worker cold start: {startup_ms} ms of startup CPU (median, {measured_on}, {date})" });
  assert.equal(res.text, `Worker cold start: ${doc.medianMs} ms of startup CPU (median, ${doc.measuredOn}, ${doc.measuredAt})`);
});

test("a v2/perf baseline not measured on a GitHub runner is refused", () => {
  fixtures["fixture:perf@0000000"] = { config: "worker/wrangler.production.jsonc", medianMs: 300, measuredOn: "sprite rt-pool-1", measuredAt: "2026-12-05", commit: "abc" };
  refused(checkClaim({ run: "fixture:perf@0000000", text: "{startup_ms} ms" }, { load }), /measuredOn is "sprite rt-pool-1", not a GitHub runner/);
});
