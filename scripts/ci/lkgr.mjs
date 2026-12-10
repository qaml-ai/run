#!/usr/bin/env node
// The LKGR "next" branch (docs/operations/ci-next-branch.md). PRs merge into `next`; CI runs the full suite on its
// tip; `main` only fast-forwards to a `next` commit whose full CI run passed. The workflows call these subcommands:
//
//   node scripts/ci/lkgr.mjs promote <sha> [--dry-run]     promote.yml: fast-forward main to a green next commit
//   node scripts/ci/lkgr.mjs plan --red <sha> --run-id <id> ci-red.yml: the targeted runs for a red tip
//   node scripts/ci/lkgr.mjs decide --results <dir> [--dry-run]
//                                                         ci-red.yml: flake, break (revert PR), or a human
//   node scripts/ci/lkgr.mjs stall [--dry-run]             lkgr-stall.yml: alarm when main stops advancing
//   node scripts/ci/lkgr.mjs sync [--dry-run]              sync-next.yml: bring a break-glass main commit into next
//
// The GitHub side goes through `gh` (GH_TOKEN, GITHUB_REPOSITORY). Every subcommand is a no-op until `next` exists.
// The pure parts (planPromotion, planTriage, decide, stallStatus, createRevert) are tested in lkgr.test.mjs against
// local git fixtures.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** CI's jobs that a targeted run can select (ci.yml `jobs` input), in ci.yml order. */
export const ALL_JOBS = ["checks", "v2-build", "v2-tests", "v2-perf", "zapier", "terraform-provider", "conformance"];
/** At most this many batch commits get a targeted run of their own; a longer batch is sampled evenly. */
export const MAX_BISECT = 6;
export const FLAKE_ISSUE = "CI flakes on next";
export const ATTENTION_ISSUE = "CI on next needs a human";
export const STALL_ISSUE = "Promotion from next to main is stalled";

export function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitOk(cwd, args) {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

export function isAncestor(cwd, ancestor, descendant) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

const short = (sha) => sha.slice(0, 10);

/** Fetches main and next into refs/remotes/<remote>/. Returns false when the remote has no `next` yet. */
export function fetchBranches(cwd, remote = "origin") {
  git(cwd, ["fetch", "--quiet", remote, `+refs/heads/main:refs/remotes/${remote}/main`]);
  return gitOk(cwd, ["fetch", "--quiet", remote, `+refs/heads/next:refs/remotes/${remote}/next`]);
}

/**
 * Whether main may fast-forward to `sha`. Only a push when `sha` is on next and main is its ancestor; never a force.
 * @returns {{action: "push", from: string, to: string} | {action: "noop" | "skip", reason: string, diverged?: boolean}}
 */
export function planPromotion(cwd, { sha, main = "origin/main", next = "origin/next" }) {
  const to = git(cwd, ["rev-parse", "--verify", `${sha}^{commit}`]);
  const from = git(cwd, ["rev-parse", "--verify", `${main}^{commit}`]);
  if (from === to) return { action: "noop", reason: `main is already at ${short(to)}` };
  if (isAncestor(cwd, to, from)) return { action: "skip", reason: `main (${short(from)}) already contains ${short(to)}` };
  if (!isAncestor(cwd, to, next)) return { action: "skip", reason: `${short(to)} is no longer on next` };
  if (!isAncestor(cwd, from, to)) {
    return {
      action: "skip",
      diverged: true,
      reason:
        `main (${short(from)}) is not an ancestor of ${short(to)}: main has a commit next lacks (a break-glass fix?). ` +
        "Merge main into next (sync-next.yml opens that PR); promotion resumes on the next green run.",
    };
  }
  return { action: "push", from, to };
}

/** Fast-forwards <remote>/main to `sha` when planPromotion allows it. Git itself refuses a non-fast-forward push. */
export function promote(cwd, { sha, remote = "origin", dryRun = false, fetch = true }) {
  if (fetch && !fetchBranches(cwd, remote)) return { action: "skip", reason: "there is no next branch yet" };
  const plan = planPromotion(cwd, { sha, main: `${remote}/main`, next: `${remote}/next` });
  if (plan.action !== "push") return plan;
  if (!dryRun) git(cwd, ["push", "--quiet", remote, `${plan.to}:refs/heads/main`]);
  const files = git(cwd, ["diff", "--name-only", plan.from, plan.to]).split("\n").filter(Boolean);
  return { ...plan, pushed: !dryRun, files };
}

/** The first-parent commits of next in green..red, oldest first: one per landed PR when PRs merge by squash or merge. */
export function batchCommits(cwd, green, red) {
  const out = git(cwd, ["log", "--first-parent", "--reverse", "--format=%H%x09%ct%x09%s", `${green}..${red}`]);
  if (!out) return [];
  return out.split("\n").map((line) => {
    const [sha, time, ...subject] = line.split("\t");
    return { sha, time: Number(time), subject: subject.join("\t") };
  });
}

/** Indices of an n-commit batch that get a targeted run: all of them up to `max`, else `max` evenly spaced, the tip last. */
export function sampleIndices(n, max = MAX_BISECT) {
  if (n <= max) return [...Array(n).keys()];
  const picked = new Set();
  for (let k = 1; k <= max; k++) picked.add(Math.round((k * n) / max) - 1);
  return [...picked].sort((a, b) => a - b);
}

/**
 * The targeted runs for a red tip, all started at once: the failing tests twice at the tip (a break must reproduce
 * twice), once at the last green commit (main), and once at each sampled batch commit before the tip (the bisect).
 */
export function planTriage(cwd, { red, green, failedJobs = [], failedFiles = [], filesComplete = true }) {
  if (isAncestor(cwd, red, green)) return { skip: true, reason: `main (${short(green)}) already contains ${short(red)}` };
  if (!isAncestor(cwd, green, red)) return { skip: true, reason: `main (${short(green)}) is not an ancestor of ${short(red)}` };
  const batch = batchCommits(cwd, green, red);
  const tested = sampleIndices(batch.length);
  const legs = [
    { label: "tip-1", ref: red },
    { label: "tip-2", ref: red },
    { label: "green", ref: green },
  ];
  for (const i of tested) if (i !== batch.length - 1) legs.push({ label: `c${i}`, ref: batch[i].sha });
  let jobs = ALL_JOBS.filter((job) => failedJobs.includes(job));
  if (jobs.length === 0) jobs = [...ALL_JOBS];
  // Only failing files when every failing v2-tests shard named its files; otherwise the whole v2 suite.
  const tests = jobs.includes("v2-tests") && filesComplete ? [...new Set(failedFiles)].sort() : [];
  return { skip: false, red, green, batch, tested, legs, jobs, tests };
}

/**
 * The verdict from the targeted runs. `results` maps a leg label to true (passed), false (failed) or undefined (no
 * report). Flake: the tip passed at least once. Preexisting: it fails at the last green commit too. Break: the last
 * passing and first failing tested commits are adjacent and every later tested commit fails; the first failing one is
 * the culprit. Range: they are not adjacent (a sampled batch). Ambiguous: a pass after a failure.
 */
export function decide(plan, results) {
  const tips = [results.get("tip-1"), results.get("tip-2")];
  const green = results.get("green");
  if (tips.includes(true)) {
    return {
      verdict: "flake",
      reason: tips.every((ok) => ok === true) ? "the failing tests passed twice at the tip" : "the failing tests passed once at the tip",
    };
  }
  if (tips.includes(undefined) || green === undefined) return { verdict: "inconclusive", reason: "a targeted run at the tip or at main did not report" };
  if (!green) return { verdict: "preexisting", reason: "the failing tests failed twice at the tip and also fail at the last green commit (main)" };
  const n = plan.batch.length;
  const points = [{ index: -1, sha: plan.green, ok: true }];
  for (const i of plan.tested) {
    if (i === n - 1) continue;
    const ok = results.get(`c${i}`);
    if (ok !== undefined) points.push({ index: i, sha: plan.batch[i].sha, ok });
  }
  points.push({ index: n - 1, sha: plan.red, ok: false });
  const firstFail = points.findIndex((p) => !p.ok);
  if (points.slice(firstFail).some((p) => p.ok)) {
    return { verdict: "ambiguous", reason: "within the batch a tested commit passed after one that failed", points };
  }
  const lo = points[firstFail - 1].index;
  const hi = points[firstFail].index;
  if (hi - lo === 1) {
    return { verdict: "break", reason: "the failing tests fail twice at the tip, pass at main, and first fail at the culprit", culprit: plan.batch[hi], culpritIndex: hi, points };
  }
  return { verdict: "range", reason: `the break is one of ${hi - lo} commits that were not tested one by one`, range: plan.batch.slice(lo + 1, hi + 1), points };
}

/**
 * Commits a revert of `sha` on a new branch from `base` (the mainline parent for a merge commit). Leaves the branch
 * checked out. Returns {commit}, or {conflict: true} / {empty: true} without a commit.
 */
export function createRevert(cwd, { sha, base, branch, message }) {
  git(cwd, ["checkout", "--quiet", "-B", branch, base]);
  const parents = git(cwd, ["rev-list", "--parents", "-n", "1", sha]).split(" ").length - 1;
  try {
    git(cwd, ["revert", "--no-commit", ...(parents > 1 ? ["-m", "1"] : []), sha]);
  } catch {
    gitOk(cwd, ["revert", "--abort"]);
    gitOk(cwd, ["reset", "--hard", "--quiet", base]);
    return { conflict: true };
  }
  if (gitOk(cwd, ["diff", "--cached", "--quiet"])) return { empty: true };
  git(cwd, ["commit", "--quiet", "-m", message]);
  return { commit: git(cwd, ["rev-parse", "HEAD"]) };
}

/** Stalled: next has commits main lacks, and main has not taken them for more than an hour or 2 full CI cycles. */
export function stallStatus({ pending, stalledSinceMs, nowMs, cycles, maxMinutes = 60, maxCycles = 2 }) {
  if (pending === 0) return { stalled: false, minutes: 0, cycles: 0, reason: "main has everything on next" };
  const minutes = Math.max(0, Math.floor((nowMs - stalledSinceMs) / 60_000));
  const stalled = minutes > maxMinutes || cycles > maxCycles;
  const reason = `${pending} commit(s) on next are not on main after ${minutes} min and ${cycles} completed CI run(s) on next`;
  return { stalled, minutes, cycles, reason };
}

// ---- the GitHub side (gh) ----

const repo = () => process.env.GITHUB_REPOSITORY ?? "qaml-ai/run";
const server = () => process.env.GITHUB_SERVER_URL ?? "https://github.com";
const runUrl = (id) => `${server()}/${repo()}/actions/runs/${id}`;
const commitUrl = (sha) => `${server()}/${repo()}/commit/${sha}`;

function gh(args, { input, allowFail = false } = {}) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] }).trim();
  } catch (error) {
    if (allowFail) return null;
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(error.stderr || error.message || "").toString().trim()}`);
  }
}

let dryRun = false;
/** Runs a GitHub write, or prints it under --dry-run. */
function write(description, fn) {
  if (dryRun) {
    console.log(`[dry-run] ${description}`);
    return null;
  }
  console.log(description);
  return fn();
}

function output(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const text = String(value);
  if (!file) return console.log(`output ${name}=${text}`);
  appendFileSync(file, `${name}<<LKGR_EOF\n${text}\nLKGR_EOF\n`);
}

function summary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  console.log(markdown);
}

function findOpenIssue(title) {
  const out = gh(["issue", "list", "-R", repo(), "--state", "open", "--search", `"${title}" in:title`, "--json", "number,title", "--limit", "30"]);
  return JSON.parse(out).find((issue) => issue.title === title)?.number ?? null;
}

/** Comments on the open issue with this exact title, or opens it with `intro` above the first entry. */
function postToIssue(title, intro, body) {
  const number = findOpenIssue(title);
  if (number) return write(`comment on issue #${number} (${title})`, () => gh(["issue", "comment", String(number), "-R", repo(), "--body-file", "-"], { input: body }));
  return write(`open issue "${title}"`, () => gh(["issue", "create", "-R", repo(), "--title", title, "--body-file", "-"], { input: `${intro}\n\n${body}` }));
}

function prForCommit(sha) {
  const out = gh(["api", `repos/${repo()}/commits/${sha}/pulls`, "--jq", "[.[] | select(.merged_at != null) | .number] | first // empty"], { allowFail: true });
  return out ? Number(out) : null;
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) positional.push(arg);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[arg.slice(2)] = argv[++i];
    else flags[arg.slice(2)] = true;
  }
  return { flags, positional };
}

function cmdPromote(cwd, { positional }) {
  const sha = positional[0];
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("promote needs the full head SHA of a green CI run on next");
  const result = promote(cwd, { sha, dryRun });
  output("promoted", result.action === "push" && result.pushed === true);
  output("terraform", (result.files ?? []).some((file) => file.startsWith("terraform-provider-camelrun/")));
  if (result.action === "push") {
    summary(`main fast-forwarded ${short(result.from)}..${short(result.to)} (${result.files.length} files changed)${dryRun ? " [dry-run]" : ""}`);
    return 0;
  }
  summary(`Not promoting ${short(sha)}: ${result.reason}`);
  if (result.diverged) {
    console.log(`::error::${result.reason}`);
    return 1;
  }
  return 0;
}

/** Failing CI jobs and test files of the red run on next. */
function redRunFailures(runId, tmp) {
  const lines = gh(["api", "--paginate", `repos/${repo()}/actions/runs/${runId}/jobs?filter=latest&per_page=100`, "--jq", ".jobs[] | {name, conclusion, runner: .runner_name} | tojson"]);
  const jobs = lines.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const failed = jobs.filter((job) => ["failure", "timed_out", "cancelled"].includes(job.conclusion) && job.name !== "CI success");
  const files = [];
  let filesComplete = true;
  for (const job of failed) {
    const shard = /^v2-tests \((\d+)\)$/.exec(job.name)?.[1];
    if (!shard) continue;
    // One artifact by name lands directly in its --dir.
    const dir = join(tmp, `shard-${shard}`);
    gh(["run", "download", String(runId), "-R", repo(), "--name", `failed-files-ci-${shard}`, "--dir", dir], { allowFail: true });
    const path = join(dir, "failed-files.txt");
    const named = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
    if (named.length === 0) filesComplete = false;
    files.push(...named);
  }
  const failedJobs = [...new Set(failed.map((job) => job.name.replace(/ \(.*\)$/, "")))];
  return { failed, failedJobs, failedFiles: files, filesComplete };
}

function cmdPlan(cwd, { flags }) {
  const red = flags.red;
  const runId = flags["run-id"];
  if (!red || !runId) throw new Error("plan needs --red <sha> and --run-id <id>");
  if (!fetchBranches(cwd)) {
    output("skip", true);
    summary("No next branch yet; nothing to triage.");
    return 0;
  }
  const green = git(cwd, ["rev-parse", "origin/main"]);
  const tmp = join(process.env.RUNNER_TEMP ?? "/tmp", `lkgr-${runId}`);
  const failures = redRunFailures(runId, tmp);
  const plan = planTriage(cwd, { red, green, ...failures });
  output("skip", plan.skip);
  if (plan.skip) {
    summary(`Not triaging ${short(red)}: ${plan.reason}`);
    return 0;
  }
  const full = { ...plan, redRunId: runId, failed: failures.failed };
  output("legs", JSON.stringify(plan.legs));
  output("jobs", plan.jobs.join(" "));
  output("tests", plan.tests.join(" "));
  writeFileSync(join(cwd, "lkgr-plan.json"), JSON.stringify(full, null, 2));
  summary(
    [
      `Red tip ${short(red)}, last green ${short(green)}, batch of ${plan.batch.length} (${plan.tested.length} tested).`,
      `Re-running ${plan.jobs.join(", ")}${plan.tests.length ? ` (files: ${plan.tests.join(", ")})` : ""} in ${plan.legs.length} targeted runs at once.`,
    ].join("\n"),
  );
  return 0;
}

function readResults(dir) {
  const results = new Map();
  if (!existsSync(dir)) return results;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name, "result.json");
    if (!name.startsWith("lkgr-result-") || !existsSync(path)) continue;
    const result = JSON.parse(readFileSync(path, "utf8"));
    results.set(result.label, result.ok === true);
  }
  return results;
}

function describeFailure(plan) {
  const what = plan.tests.length ? plan.tests.map((file) => `\`${file}\``).join(", ") : plan.jobs.map((job) => `\`${job}\``).join(", ");
  const runners = [...new Set(plan.failed.map((job) => job.runner).filter(Boolean))].join(", ") || "unknown";
  return { what, runners };
}

function pointsTable(plan, points = []) {
  const rows = points.map((p) => {
    const commit = p.index === -1 ? "main (last green)" : plan.batch[p.index]?.subject ?? "";
    return `| ${p.index === -1 ? "green" : p.index + 1} | [${short(p.sha)}](${commitUrl(p.sha)}) | ${commit.replace(/\|/g, "\\|")} | ${p.ok ? "pass" : "fail"} |`;
  });
  return ["| # | commit | subject | targeted run |", "|---|---|---|---|", ...rows].join("\n");
}

function cmdDecide(cwd, { flags }) {
  const plan = JSON.parse(readFileSync(flags.plan ?? join(cwd, "lkgr-plan.json"), "utf8"));
  fetchBranches(cwd);
  const results = readResults(flags.results ?? "results");
  const verdict = decide(plan, results);
  writeFileSync(join(cwd, "lkgr-verdict.json"), JSON.stringify({ ...verdict, plan, results: Object.fromEntries(results) }, null, 2));
  const { what, runners } = describeFailure(plan);
  const triage = process.env.GITHUB_RUN_ID ? runUrl(process.env.GITHUB_RUN_ID) : "(local)";
  const red = `[${short(plan.red)}](${commitUrl(plan.red)})`;
  const legs = [...results].map(([label, ok]) => `${label}: ${ok ? "pass" : "fail"}`).join(", ") || "none reported";
  summary(`Verdict for ${short(plan.red)}: **${verdict.verdict}**: ${verdict.reason}. Targeted runs: ${legs}.`);

  if (verdict.verdict === "flake") {
    const row = `| ${what} | ${red} | ${runners} | [CI run](${runUrl(plan.redRunId)}) | [triage](${triage}) | ${verdict.reason} |`;
    postToIssue(
      FLAKE_ISSUE,
      "Failures on `next` that did not reproduce in targeted re-runs (.github/workflows/ci-red.yml). Each comment is one: the test, the commit, the runner. A flaky test is fixed, not retried.\n\n| test | commit | runner | CI run | triage | why a flake |\n|---|---|---|---|---|---|",
      row,
    );
    // Promote the tip if nothing newer is queued behind it: re-run its failed jobs once; a green attempt promotes it.
    const nextTip = git(cwd, ["rev-parse", "origin/next"]);
    if (process.env.RED_RUN_ATTEMPT === "1" && nextTip === plan.red) {
      write(`re-run the failed jobs of CI run ${plan.redRunId}`, () => gh(["run", "rerun", String(plan.redRunId), "-R", repo(), "--failed"]));
    }
    return 0;
  }

  if (verdict.verdict === "break") return revertCulprit(cwd, plan, verdict, { what, triage });

  const detail = [
    `**${verdict.verdict}** at ${red}: ${verdict.reason}.`,
    "",
    `Failing: ${what}. Runner(s): ${runners}. [Red CI run](${runUrl(plan.redRunId)}), [triage](${triage}).`,
    verdict.range ? `\nCandidates: ${verdict.range.map((c) => `[${short(c.sha)}](${commitUrl(c.sha)}) ${c.subject}`).join("; ")}.` : "",
    verdict.points ? `\n${pointsTable(plan, verdict.points)}` : "",
  ].join("\n");
  postToIssue(ATTENTION_ISSUE, "Red tips on `next` that the triage (.github/workflows/ci-red.yml) could not settle by itself. `main` does not advance past a red tip; fix or revert on `next`.", detail);
  return 0;
}

function revertCulprit(cwd, plan, verdict, { what, triage }) {
  const culprit = verdict.culprit;
  const branch = `lkgr/revert-${short(culprit.sha)}`;
  const pr = prForCommit(culprit.sha);
  const table = pointsTable(plan, verdict.points);
  const existing = git(cwd, ["ls-remote", "--heads", "origin", branch]);
  if (existing) {
    const open = gh(["pr", "list", "-R", repo(), "--head", branch, "--state", "open", "--json", "number", "--jq", ".[0].number // empty"], { allowFail: true });
    if (open) write(`comment on revert PR #${open}`, () => gh(["pr", "comment", open, "-R", repo(), "--body-file", "-"], { input: `Still red at [${short(plan.red)}](${commitUrl(plan.red)}) ([triage](${triage})).` }));
    summary(`Revert branch ${branch} already exists${open ? ` (PR #${open})` : ""}; not opening another.`);
    return 0;
  }
  const message = [
    `Revert "${culprit.subject}"`,
    "",
    `This reverts commit ${culprit.sha}${pr ? ` (#${pr})` : ""}.`,
    `CI on next is red at ${plan.red}: ${what.replace(/`/g, "")} fail twice at the tip, pass at main (${short(plan.green)}),`,
    `and first fail at this commit. Opened by .github/workflows/ci-red.yml (${triage}).`,
  ].join("\n");
  git(cwd, ["config", "user.name", "github-actions[bot]"]);
  git(cwd, ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  const revert = createRevert(cwd, { sha: culprit.sha, base: "origin/next", branch, message });
  const body = [
    `CI on \`next\` is red at [${short(plan.red)}](${commitUrl(plan.red)}) ([CI run](${runUrl(plan.redRunId)}), [triage](${triage})).`,
    `Failing: ${what}. They failed twice at the tip, pass at \`main\` (${short(plan.green)}), and first fail at ${short(culprit.sha)}${pr ? ` (#${pr})` : ""}:`,
    "",
    table,
    "",
    "Merging this unblocks promotion to `main`. Reland the change with a fix in a new PR to `next`.",
  ].join("\n");
  if (!revert.commit) {
    const why = revert.conflict ? "the revert conflicts with later commits on next" : "reverting it changes nothing on next";
    postToIssue(ATTENTION_ISSUE, "Red tips on `next` that the triage could not settle by itself.", `Culprit ${short(culprit.sha)}${pr ? ` (#${pr})` : ""} found, but ${why}; revert it by hand.\n\n${body}`);
    return 0;
  }
  write(`push ${branch}`, () => git(cwd, ["push", "--quiet", "origin", `${branch}:refs/heads/${branch}`]));
  const created = write(`open a revert PR from ${branch} to next`, () =>
    gh(["pr", "create", "-R", repo(), "--base", "next", "--head", branch, "--title", `Revert "${culprit.subject}"`, "--body-file", "-"], { input: body, allowFail: true }),
  );
  if (!dryRun && !created) {
    // Creating PRs needs "Allow GitHub Actions to create and approve pull requests"; fall back to an issue.
    postToIssue(ATTENTION_ISSUE, "Red tips on `next` that the triage could not settle by itself.", `A revert is pushed but the PR could not be opened: ${server()}/${repo()}/compare/next...${branch}\n\n${body}`);
  }
  // A PR opened with GITHUB_TOKEN does not start CI on its own; a dispatch does.
  write(`run CI on ${branch}`, () => gh(["workflow", "run", "ci.yml", "-R", repo(), "--ref", branch], { allowFail: true }));
  if (pr) {
    write(`comment on culprit PR #${pr}`, () =>
      gh(["pr", "comment", String(pr), "-R", repo(), "--body-file", "-"], {
        input: `This change breaks CI on \`next\`: ${what} fail at its commit and pass before it. ${created ? `Revert: ${created}. ` : ""}[Triage](${triage}).\n\nPlease reland it with a fix in a new PR to \`next\`.`,
        allowFail: true,
      }),
    );
  }
  return 0;
}

function cmdStall(cwd) {
  if (!fetchBranches(cwd)) return console.log("No next branch yet."), 0;
  const pending = batchCommits(cwd, "origin/main", "origin/next");
  const open = findOpenIssue(STALL_ISSUE);
  if (pending.length === 0) {
    if (open) write(`close stall issue #${open}`, () => gh(["issue", "close", String(open), "-R", repo(), "--comment", "`main` has caught up with `next`."]));
    console.log("main has everything on next.");
    return 0;
  }
  const mainTime = Number(git(cwd, ["log", "-1", "--format=%ct", "origin/main"])) * 1000;
  const advanced = gh(["api", `repos/${repo()}/activity?ref=refs/heads/main&per_page=1`, "--jq", ".[0].timestamp // empty"], { allowFail: true });
  const mainAdvancedMs = advanced ? Date.parse(advanced) : mainTime;
  const stalledSinceMs = Math.max(mainAdvancedMs, pending[0].time * 1000);
  const since = new Date(stalledSinceMs).toISOString().replace(/\.\d+Z$/, "Z");
  const cycles = Number(
    gh(["api", `repos/${repo()}/actions/workflows/ci.yml/runs?branch=next&status=completed&created=${encodeURIComponent(`>=${since}`)}&per_page=100`, "--jq", '[.workflow_runs[] | select(.conclusion == "success" or .conclusion == "failure")] | length'], { allowFail: true }) ?? 0,
  );
  const status = stallStatus({ pending: pending.length, stalledSinceMs, nowMs: Date.now(), cycles });
  console.log(status.reason);
  if (!status.stalled || open) return 0;
  const list = pending.slice(0, 20).map((c) => `- [${short(c.sha)}](${commitUrl(c.sha)}) ${c.subject}`).join("\n");
  const body = [
    `\`main\` has not advanced since ${since}: ${status.reason}.`,
    "",
    `Pending on \`next\` (oldest first${pending.length > 20 ? `, first 20 of ${pending.length}` : ""}):`,
    list,
    "",
    `Look at the [CI runs on next](${server()}/${repo()}/actions/workflows/ci.yml?query=branch%3Anext), the [triage runs](${server()}/${repo()}/actions/workflows/ci-red.yml) and open \`lkgr/revert-*\` PRs. This issue closes itself when \`main\` catches up.`,
  ].join("\n");
  write(`open issue "${STALL_ISSUE}"`, () => gh(["issue", "create", "-R", repo(), "--title", STALL_ISSUE, "--body-file", "-"], { input: body }));
  return 0;
}

function cmdSync(cwd) {
  if (!fetchBranches(cwd)) return console.log("No next branch yet."), 0;
  if (isAncestor(cwd, "origin/main", "origin/next")) return console.log("next already contains main."), 0;
  if (isAncestor(cwd, "origin/next", "origin/main")) {
    write("fast-forward next to main", () => git(cwd, ["push", "--quiet", "origin", "refs/remotes/origin/main:refs/heads/next"]));
    return 0;
  }
  const open = gh(["pr", "list", "-R", repo(), "--head", "main", "--base", "next", "--state", "open", "--json", "number", "--jq", ".[0].number // empty"], { allowFail: true });
  if (open) return console.log(`PR #${open} already merges main into next.`), 0;
  const body =
    "`main` has a commit `next` lacks (a break-glass fix). Merge this PR (a merge commit, not squash) so `next` contains `main` again; until then promotion to `main` is held. Opened by .github/workflows/sync-next.yml.";
  const created = write("open a PR merging main into next", () =>
    gh(["pr", "create", "-R", repo(), "--base", "next", "--head", "main", "--title", "Merge main into next (break-glass sync)", "--body-file", "-"], { input: body, allowFail: true }),
  );
  if (!dryRun && !created) postToIssue(ATTENTION_ISSUE, "Red tips and sync problems on `next`.", `\`main\` has commits \`next\` lacks; merge main into next by hand.\n\n${body}`);
  return 0;
}

const commands = { promote: cmdPromote, plan: cmdPlan, decide: cmdDecide, stall: cmdStall, sync: cmdSync };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  dryRun = args.flags["dry-run"] === true;
  const command = commands[name];
  if (!command) {
    console.error(`usage: lkgr.mjs ${Object.keys(commands).join("|")} ... (see the header)`);
    process.exit(2);
  }
  try {
    process.exit(command(process.cwd(), args));
  } catch (error) {
    console.error(`::error::lkgr ${name}: ${error.message}`);
    process.exit(1);
  }
}
