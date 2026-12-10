// Tests for scripts/ci/lkgr.mjs against local git fixtures: a bare "origin" and a clone, as in CI.
//   node --test scripts/ci/lkgr.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRevert, decide, git, planPromotion, planTriage, promote, sampleIndices, stallStatus } from "./lkgr.mjs";

const roots = [];
after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const run = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A bare origin with main (one commit) and, unless noNext, next at main; plus a clone with both fetched. */
function fixture({ noNext = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lkgr-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  run(root, "init", "--quiet", "--bare", "-b", "main", origin);
  run(root, "clone", "--quiet", origin, work);
  run(work, "config", "user.name", "t");
  run(work, "config", "user.email", "t@example.com");
  run(work, "symbolic-ref", "HEAD", "refs/heads/main");
  commit(work, "status.txt", "ok\n", "base");
  run(work, "push", "--quiet", "origin", "main");
  if (!noNext) run(work, "push", "--quiet", "origin", "main:next");
  run(work, "fetch", "--quiet", "origin");
  return { root, origin, work };
}

function commit(cwd, file, content, message) {
  writeFileSync(join(cwd, file), content);
  run(cwd, "add", file);
  run(cwd, "commit", "--quiet", "-m", message);
  return run(cwd, "rev-parse", "HEAD");
}

/** Lands commits on origin/next from a local next branch; returns their SHAs. */
function landOnNext(work, commits) {
  run(work, "checkout", "--quiet", "-B", "next", "origin/next");
  const shas = commits.map(([file, content, message]) => commit(work, file, content, message));
  run(work, "push", "--quiet", "origin", "next");
  run(work, "fetch", "--quiet", "origin");
  return shas;
}

const remoteSha = (work, branch) => run(work, "ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];

describe("promote", () => {
  test("fast-forwards main to a green next commit, and only to that commit", () => {
    const { work } = fixture();
    const [a, b] = landOnNext(work, [["a.txt", "a", "a"], ["b.txt", "b", "b"]]);
    const result = promote(work, { sha: a });
    assert.equal(result.action, "push");
    assert.deepEqual(result.files, ["a.txt"]);
    assert.equal(remoteSha(work, "main"), a);
    assert.equal(remoteSha(work, "next"), b);
  });

  test("skips a commit main already contains, and is a no-op at main", () => {
    const { work } = fixture();
    const [a, b] = landOnNext(work, [["a.txt", "a", "a"], ["b.txt", "b", "b"]]);
    assert.equal(promote(work, { sha: b }).action, "push");
    assert.equal(promote(work, { sha: a }).action, "skip");
    assert.equal(promote(work, { sha: b }).action, "noop");
    assert.equal(remoteSha(work, "main"), b);
  });

  test("never moves main when main has a commit next lacks (break-glass), and never forces", () => {
    const { work } = fixture();
    const [a] = landOnNext(work, [["a.txt", "a", "a"]]);
    run(work, "checkout", "--quiet", "-B", "hotfix", "origin/main");
    const hotfix = commit(work, "hotfix.txt", "h", "hotfix");
    run(work, "push", "--quiet", "origin", "hotfix:main");
    const result = promote(work, { sha: a });
    assert.equal(result.action, "skip");
    assert.equal(result.diverged, true);
    assert.equal(remoteSha(work, "main"), hotfix);
  });

  test("skips a commit that is not on next (force-pushed away)", () => {
    const { work } = fixture();
    run(work, "checkout", "--quiet", "-B", "side", "origin/main");
    const side = commit(work, "side.txt", "s", "side");
    run(work, "push", "--quiet", "origin", "side");
    run(work, "fetch", "--quiet", "origin");
    assert.match(planPromotion(work, { sha: side }).reason, /no longer on next/);
  });

  test("dry run pushes nothing; no next branch skips", () => {
    const { work } = fixture();
    const [a] = landOnNext(work, [["a.txt", "a", "a"]]);
    const before = remoteSha(work, "main");
    assert.equal(promote(work, { sha: a, dryRun: true }).pushed, false);
    assert.equal(remoteSha(work, "main"), before);
    const bare = fixture({ noNext: true });
    assert.match(promote(bare.work, { sha: run(bare.work, "rev-parse", "HEAD") }).reason, /no next branch/);
  });
});

describe("triage and bisect", () => {
  /** A targeted run in the fixture: status.txt says "ok" at the leg's commit; `flaky` labels fail anyway. */
  function runLegs(work, plan, flaky = []) {
    const results = new Map();
    for (const leg of plan.legs) {
      const ok = run(work, "show", `${leg.ref}:status.txt`) === "ok" && !flaky.includes(leg.label);
      results.set(leg.label, ok);
    }
    return results;
  }

  function redBatch(n, breakAt, { fixAt } = {}) {
    const { work } = fixture();
    const commits = [];
    for (let i = 0; i < n; i++) {
      if (i === breakAt) commits.push(["status.txt", "broken\n", `break ${i}`]);
      else if (i === fixAt) commits.push(["status.txt", "ok\n", `fix ${i}`]);
      else commits.push([`f${i}.txt`, String(i), `change ${i}`]);
    }
    const shas = landOnNext(work, commits);
    const plan = planTriage(work, { red: shas.at(-1), green: run(work, "rev-parse", "origin/main"), failedJobs: ["v2-tests"], failedFiles: ["v2/tests/x.test.ts"] });
    return { work, shas, plan };
  }

  test("finds the culprit in a batch of 5, with the re-runs and the bisect in one round", () => {
    const { work, shas, plan } = redBatch(5, 2);
    assert.deepEqual(plan.legs.map((l) => l.label), ["tip-1", "tip-2", "green", "c0", "c1", "c2", "c3"]);
    assert.deepEqual(plan.jobs, ["v2-tests"]);
    assert.deepEqual(plan.tests, ["v2/tests/x.test.ts"]);
    const verdict = decide(plan, runLegs(work, plan));
    assert.equal(verdict.verdict, "break");
    assert.equal(verdict.culprit.sha, shas[2]);
    assert.equal(verdict.culprit.subject, "break 2");
  });

  test("a culprit at the tip of a one-commit batch", () => {
    const { work, shas, plan } = redBatch(1, 0);
    assert.deepEqual(plan.legs.map((l) => l.label), ["tip-1", "tip-2", "green"]);
    assert.equal(decide(plan, runLegs(work, plan)).culprit.sha, shas[0]);
  });

  test("a batch over 6 commits is sampled; a culprit between untested commits is a range, not a revert", () => {
    const { work, shas, plan } = redBatch(13, 4);
    assert.deepEqual(plan.tested, [1, 3, 6, 8, 10, 12]);
    const verdict = decide(plan, runLegs(work, plan));
    assert.equal(verdict.verdict, "range");
    assert.deepEqual(verdict.range.map((c) => c.sha), shas.slice(4, 7));
    const early = redBatch(13, 3);
    assert.deepEqual(decide(early.plan, runLegs(early.work, early.plan)).range.map((c) => c.sha), early.shas.slice(2, 4));
  });

  test("a break must reproduce twice: one passing tip re-run is a flake", () => {
    const { work, plan } = redBatch(3, 1);
    assert.equal(decide(plan, runLegs(work, plan, [])).verdict, "break");
    const ok = new Map([...runLegs(work, plan)].map(([label]) => [label, true]));
    assert.equal(decide(plan, ok).verdict, "flake");
    const once = runLegs(work, plan);
    once.set("tip-2", true);
    assert.equal(decide(plan, once).verdict, "flake");
  });

  test("failing at the last green commit too is not blamed on the batch", () => {
    const { work, plan } = redBatch(3, 1);
    assert.equal(decide(plan, runLegs(work, plan, ["green"])).verdict, "preexisting");
  });

  test("a pass after a failure is ambiguous; a missing tip report is inconclusive", () => {
    const { work, plan } = redBatch(4, 1);
    assert.equal(decide(plan, runLegs(work, plan)).verdict, "break");
    const results = runLegs(work, plan);
    results.set("c2", true);
    assert.equal(decide(plan, results).verdict, "ambiguous");
    results.delete("tip-2");
    results.set("c2", false);
    assert.equal(decide(plan, results).verdict, "inconclusive");
  });

  test("unknown failing jobs re-run everything; v2-tests without file names re-runs the whole suite", () => {
    const { work, plan } = redBatch(2, 1);
    const all = planTriage(work, { red: plan.red, green: plan.green, failedJobs: [] });
    assert.equal(all.jobs.length, 7);
    const whole = planTriage(work, { red: plan.red, green: plan.green, failedJobs: ["v2-tests", "checks"], failedFiles: ["a"], filesComplete: false });
    assert.deepEqual(whole.jobs, ["checks", "v2-tests"]);
    assert.deepEqual(whole.tests, []);
  });

  test("a red tip main already contains is not triaged", () => {
    const { work, plan } = redBatch(2, 1);
    promote(work, { sha: plan.red });
    run(work, "fetch", "--quiet", "origin");
    assert.equal(planTriage(work, { red: plan.batch[0].sha, green: run(work, "rev-parse", "origin/main") }).skip, true);
  });
});

describe("createRevert", () => {
  test("reverts a plain commit on a branch from next", () => {
    const { work } = fixture();
    const [bad] = landOnNext(work, [["status.txt", "broken\n", "break"], ["c.txt", "c", "c"]]);
    const result = createRevert(work, { sha: bad, base: "origin/next", branch: "lkgr/revert-x", message: "Revert break" });
    assert.ok(result.commit);
    assert.equal(readFileSync(join(work, "status.txt"), "utf8"), "ok\n");
    assert.equal(git(work, ["log", "-1", "--format=%s"]), "Revert break");
    assert.equal(git(work, ["rev-parse", "HEAD~1"]), git(work, ["rev-parse", "origin/next"]));
  });

  test("reverts a merged PR (merge commit) against its mainline parent", () => {
    const { work } = fixture();
    run(work, "checkout", "--quiet", "-B", "next", "origin/next");
    run(work, "checkout", "--quiet", "-b", "feature");
    commit(work, "status.txt", "broken\n", "feature");
    run(work, "checkout", "--quiet", "next");
    commit(work, "other.txt", "o", "other");
    run(work, "merge", "--quiet", "--no-ff", "-m", "Merge PR", "feature");
    const merge = run(work, "rev-parse", "HEAD");
    run(work, "push", "--quiet", "origin", "next");
    run(work, "fetch", "--quiet", "origin");
    assert.ok(createRevert(work, { sha: merge, base: "origin/next", branch: "r", message: "Revert merge" }).commit);
    assert.equal(readFileSync(join(work, "status.txt"), "utf8"), "ok\n");
  });

  test("a conflicting revert reports a conflict and leaves a clean tree", () => {
    const { work } = fixture();
    const [bad] = landOnNext(work, [["status.txt", "broken\n", "break"], ["status.txt", "broken again\n", "later"]]);
    assert.deepEqual(createRevert(work, { sha: bad, base: "origin/next", branch: "r", message: "m" }), { conflict: true });
    assert.equal(run(work, "status", "--porcelain"), "");
  });
});

describe("sampling and stalls", () => {
  test("sampleIndices", () => {
    assert.deepEqual(sampleIndices(4), [0, 1, 2, 3]);
    assert.deepEqual(sampleIndices(6), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(sampleIndices(7), [0, 1, 3, 4, 5, 6]);
    assert.equal(sampleIndices(40).at(-1), 39);
  });

  test("stallStatus: over an hour or over 2 CI cycles, only with commits pending", () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    const at = (min) => now - min * 60_000;
    assert.equal(stallStatus({ pending: 0, stalledSinceMs: at(500), nowMs: now, cycles: 9 }).stalled, false);
    assert.equal(stallStatus({ pending: 3, stalledSinceMs: at(30), nowMs: now, cycles: 2 }).stalled, false);
    assert.equal(stallStatus({ pending: 3, stalledSinceMs: at(61), nowMs: now, cycles: 0 }).stalled, true);
    assert.equal(stallStatus({ pending: 1, stalledSinceMs: at(20), nowMs: now, cycles: 3 }).stalled, true);
  });
});

describe("failed-files reporter", () => {
  const reporter = fileURLToPath(new URL("./failed-files-reporter.mjs", import.meta.url));
  // Runs node --test with the reporter in a fresh directory holding `files`; returns the run and LKGR_FAILED_FILES.
  const runReporter = (files, args, env = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "lkgr-reporter-"));
    roots.push(dir);
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    const out = join(dir, "failed.txt");
    writeFileSync(out, "");
    const started = Date.now();
    const run = spawnSync(process.execPath, ["--test", "--test-reporter", reporter, "--test-reporter-destination", "stdout", ...args], {
      cwd: dir,
      // Without NODE_TEST_CONTEXT (set for this file's own run) the child runs its reporters itself.
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")), LKGR_FAILED_FILES: out, ...env },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { run, failed: readFileSync(out, "utf8"), ms: Date.now() - started };
  };
  const pass = 'import { test } from "node:test"; test("p", () => {});\n';
  // A blocked event loop (as a stuck synchronous call): no timer in the test's own process can fire.
  const stuck = 'import { test } from "node:test"; test("s", () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6_000); });\n';
  const helper = (body) => `import { test } from "node:test";\nexport function suite() { test("in helper", () => { ${body} }); }\n`;
  const wrapper = 'import { suite } from "./suite-helper.mjs"; suite();\n';

  test("names each test file with a failure, relative to the working directory; bad watchdog settings fall back", () => {
    const { run, failed } = runReporter(
      { "pass.test.mjs": pass, "fail.test.mjs": 'import { test } from "node:test"; test("f", () => { throw new Error("x"); }); test("g", () => { throw new Error("y"); });\n' },
      ["pass.test.mjs", "fail.test.mjs"],
      { TEST_FILE_WATCHDOG_S: "", TEST_FILE_WATCHDOG_WARN_S: "0" },
    );
    assert.equal(failed, "fail.test.mjs\n");
    assert.doesNotMatch(run.stderr, /watchdog/);
  });

  test("a failure in a helper-backed suite names the .test file that ran it, not the helper", () => {
    const { run, failed } = runReporter(
      { "wrapper.test.mjs": wrapper, "suite-helper.mjs": helper('throw new Error("x");') },
      ["--test-concurrency=1", "wrapper.test.mjs"],
    );
    assert.equal(run.status, 1, run.stderr);
    assert.equal(failed, "wrapper.test.mjs\n");
    assert.match(run.stdout, /▷ wrapper\.test\.mjs\n/);
    assert.doesNotMatch(run.stdout, /▷ suite-helper/);
  });

  test("names a file that stops making progress, marks it failed and ends the run", () => {
    const { run, failed, ms } = runReporter({ "pass.test.mjs": pass, "stuck.test.mjs": stuck }, ["--test-concurrency=1", "pass.test.mjs", "stuck.test.mjs"], {
      TEST_FILE_WATCHDOG_S: "1",
    });
    assert.equal(run.status, 1, run.stderr);
    assert.ok(ms < 5_000, `the watchdog ends the run before the stuck test would (${ms} ms)`);
    assert.match(run.stdout, /▷ pass\.test\.mjs\n[\s\S]*▷ stuck\.test\.mjs\n/);
    assert.match(run.stderr, /✖ watchdog: no test event for \d+ s while running stuck\.test\.mjs\n/);
    assert.equal(failed, "stuck.test.mjs\n");
  });

  test("a file stuck inside a helper-backed suite is named by its .test file", () => {
    const { run, failed } = runReporter(
      { "wrapper.test.mjs": wrapper, "suite-helper.mjs": helper("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6_000);") },
      ["--test-concurrency=1", "wrapper.test.mjs"],
      { TEST_FILE_WATCHDOG_S: "1" },
    );
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /✖ watchdog: no test event for \d+ s while running wrapper\.test\.mjs\n/);
    assert.doesNotMatch(run.stdout, /▷ suite-helper/);
    assert.equal(failed, "wrapper.test.mjs\n");
  });
});
