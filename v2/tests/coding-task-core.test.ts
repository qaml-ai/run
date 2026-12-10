/**
 * The coding handoff's core (lib/coding-task.ts, lib/github-repos.ts `credential` references): the coder preset,
 * repository and task-id parsing, the default budget, branch names, the diff command against a real git clone (and
 * its cap), and a repository token that is a stored credential, resolved by key, substituted by the egress gateway on
 * github.com/api.github.com only, followed live through a rotation and a delete.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  CODER_DEFAULT_MODEL,
  CODER_OUTPUT_SCHEMA,
  CODER_PRESET,
  coderAgentInput,
  coderAgentKey,
  coderAgentMatches,
  coderRunInput,
  coderTaskPrompt,
  codingTaskView,
  delegateBudget,
  DELEGATE_DEFAULT_BUDGET_USD,
  DELEGATE_MAX_BUDGET_USD,
  DIFF_MAX_BYTES,
  formatRunTaskId,
  getPreset,
  gitDiffCommand,
  githubCredentialCandidates,
  isSafeRefName,
  parseGitDiffOutput,
  parseRepoRef,
  parseTaskId,
  PRESETS,
  readTaskDiff,
  taskBranch,
} from "../worker/src/lib/coding-task.ts";
import {
  assertAgentSupportsGitHubRepos,
  normalizeGitHubReposInput,
  planAgentGitHubRepos,
  referencesGitHubCredential,
  resolveGitHubRepoCredentials,
  storeGitHubToken,
} from "../worker/src/lib/github-repos.ts";
import { NS_CREDENTIAL, NS_CREDENTIAL_KEY } from "../worker/src/credentials/native.ts";
import { sealCredentialValue } from "../worker/src/credentials/store.ts";
import { resolveEgressCredentials } from "../worker/src/compat/vaults.ts";
import { substituteEgressSecrets } from "../worker/src/lib/egress-secrets.ts";
import { assertMayUseStoredCredentials } from "../worker/src/credentials/github-use.ts";
import type { Env, RunRecord } from "../worker/src/types.ts";

const env = { VAULT_SECRET: "unit-vault-secret-for-coding-task-core" } as unknown as Env;
const PAT = `github_pat_${"A1b2C3d4".repeat(5)}`;
const PAT2 = `github_pat_${"Z9y8X7w6".repeat(5)}`;

const errorWith = (status: number, code: string, re?: RegExp) => (e: Error & { status?: number; code?: string }) =>
  e.status === status && e.code === code && (!re || re.test(e.message));

function memoryTenant() {
  const docs = new Map<string, Record<string, unknown>>();
  return {
    docs,
    async compatPut(ns: string, id: string, doc: Record<string, unknown>, parent?: string) {
      docs.set(`${ns}/${id}`, structuredClone({ ...doc, parent }));
      return { createdAt: 0, updatedAt: 0, written: true };
    },
    async compatGetMany(ns: string, ids: string[]) {
      return ids.map((id) => docs.get(`${ns}/${id}`) ?? null);
    },
  };
}

/** A native credential as `PUT /v2/credentials/:key` stores it (claim by key, record by id, sealed value). */
async function putCredential(tenant: ReturnType<typeof memoryTenant>, key: string, id: string, value: string, allowedHosts: string[]) {
  const sealed = await sealCredentialValue(env, "tenant-1", "v2", id, value);
  tenant.docs.set(`${NS_CREDENTIAL_KEY}/${key}`, { credential_id: id });
  tenant.docs.set(`${NS_CREDENTIAL}/${id}`, {
    credential: { id, key, env_name: "GITHUB_PAT", allowed_hosts: allowedHosts, inject: { header: true, query: false, body: false, basic: false }, description: null, metadata: {}, created_at: 1, updated_at: 1, rotated_at: 1, sealed },
  });
}

describe("coder preset", () => {
  it("is files+bash, asks for a branch/tests/PR, answers {prUrl, branch, summary, testsPassed}, on a non-claude default model", () => {
    assert.deepEqual(CODER_PRESET.builtins, ["files", "bash"]);
    assert.equal(CODER_PRESET.slug, "camelrun/coder");
    assert.equal(CODER_PRESET.model, CODER_DEFAULT_MODEL);
    assert.equal(CODER_DEFAULT_MODEL, "azure/gpt-6.2-sol");
    for (const p of Object.values(PRESETS)) assert.doesNotMatch(p.model, /claude|anthropic/i, `${p.slug} default model`);
    assert.deepEqual([...CODER_OUTPUT_SCHEMA.required].sort(), ["branch", "prUrl", "summary", "testsPassed"]);
    for (const phrase of [/camelrun\//, /AGENTS\.md/, /CLAUDE\.md/, /tests/, /gh pr create/, /5 lines/]) assert.match(CODER_PRESET.instructions, phrase);
    assert.equal(getPreset(undefined), CODER_PRESET);
    assert.equal(getPreset("coder"), CODER_PRESET);
    assert.equal(getPreset("camelrun/coder"), CODER_PRESET);
    assert.throws(() => getPreset("camelrun/nope"), errorWith(404, "preset_not_found", /camelrun\/coder/));
  });
});

describe("repository, agent key, credential lookup, budget, branch, task id", () => {
  it("parses owner/name and GitHub URLs, refuses the rest without echoing credentials", () => {
    for (const raw of ["acme/app", "https://github.com/acme/app", "https://github.com/acme/app.git", "github.com/acme/app/", " acme/app "]) {
      assert.deepEqual(parseRepoRef(raw), { owner: "acme", name: "app", url: "https://github.com/acme/app" }, raw);
    }
    // Lowercase: GitHub ignores case, so Acme/App and acme/app are one repository (one agent, clone, token document).
    assert.deepEqual(parseRepoRef("https://github.com/Acme-Co/My.Repo_x"), { owner: "acme-co", name: "my.repo_x", url: "https://github.com/acme-co/my.repo_x" });
    for (const raw of ["acme", "acme/app/extra", "git@github.com:acme/app.git", "http://github.com/acme/app", "ssh://github.com/acme/app", "-x/app", "a--b/app", "acme/..", "https://gitlab.com/acme/app", "https://localhost/app", "https://evil/app", "www.acme/app"]) {
      assert.throws(() => parseRepoRef(raw), errorWith(400, "invalid_request", /repo:/), raw);
    }
    assert.throws(() => parseRepoRef("https://user:secret@github.com/a/b"), (e: Error) => !e.message.includes("secret"));
  });

  it("gives each repository its own agent key, and looks for the repo's, the owner's, then the account's credential", async () => {
    assert.equal(await coderAgentKey(parseRepoRef("Acme/App")), "coder-acme--app");
    assert.notEqual(await coderAgentKey(parseRepoRef("a-b/c")), await coderAgentKey(parseRepoRef("a/b-c")));
    const long = await coderAgentKey(parseRepoRef(`acme/${"x".repeat(100)}`));
    assert.ok(long.length <= 80 && /-[0-9a-f]{12}$/.test(long), long);
    assert.deepEqual(githubCredentialCandidates(parseRepoRef("Acme/my.app")), ["github-acme-my_app", "github-acme", "github"]);
  });

  it("defaults the budget to $1 and caps it", () => {
    assert.equal(DELEGATE_DEFAULT_BUDGET_USD, 1);
    assert.equal(delegateBudget(undefined), 1);
    assert.equal(delegateBudget(0.25), 0.25);
    assert.equal(delegateBudget(DELEGATE_MAX_BUDGET_USD), DELEGATE_MAX_BUDGET_USD);
    for (const bad of [0, -1, DELEGATE_MAX_BUDGET_USD + 0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => delegateBudget(bad), errorWith(400, "invalid_request", /budgetUsd/), String(bad));
    }
  });

  it("names a new, valid camelrun/ branch per task and puts it in the prompt", () => {
    const a = taskBranch("Fix issue #42: the README's install link is broken!");
    assert.match(a, /^camelrun\/fix-issue-42-the-readme-s-[a-z0-9]{4}$/);
    assert.ok(isSafeRefName(a));
    assert.notEqual(taskBranch("same"), taskBranch("same"));
    // A request id names the same branch every time (a retry reports the branch the task was given).
    assert.equal(taskBranch("same", "req-1"), taskBranch("same", "req-1"));
    assert.notEqual(taskBranch("same", "req-1"), taskBranch("same", "req-2"));
    assert.ok(isSafeRefName(taskBranch("same", "req-1")));
    assert.match(taskBranch("✨✨"), /^camelrun\/task-[a-z0-9]{4}$/);
    const prompt = coderTaskPrompt({ task: "  Fix it  ", repo: parseRepoRef("acme/app"), mountPath: "/workspace/app", branch: a });
    assert.match(prompt, /https:\/\/github\.com\/acme\/app \(cloned at \/workspace\/app\)/);
    assert.ok(prompt.includes(`Branch to create for this task: ${a}`));
    assert.ok(prompt.endsWith("Task:\nFix it"));
  });

  it("builds the coder agent from the preset (default model, credential) and each run with the budget as its spend limit", () => {
    const repo = parseRepoRef("acme/app");
    const want = coderAgentInput({ preset: CODER_PRESET, repo, credential: "github-acme-app" });
    assert.deepEqual(want, {
      model: "azure/gpt-6.2-sol", instructions: CODER_PRESET.instructions, builtins: ["files", "bash"],
      githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-app" }],
    });
    assert.equal(coderAgentInput({ preset: CODER_PRESET, repo, credential: "k", model: "openrouter/x" }).model, "openrouter/x");
    const state = { model: want.model, instructions: want.instructions, builtins: ["bash", "files"], githubRepos: [{ url: repo.url, credential: "github-acme-app", mountPath: "/workspace/app" }] };
    assert.equal(coderAgentMatches(state, want), true);
    assert.equal(coderAgentMatches({ ...state, model: "mock/default" }, want), false);
    assert.equal(coderAgentMatches({ ...state, githubRepos: [{ ...state.githubRepos[0]!, credential: "github" }] }, want), false);
    assert.equal(coderAgentMatches({ ...state, githubRepos: [] }, want), false);
    const run = coderRunInput({ task: "Fix it", repo, branch: "camelrun/fix-it-abcd", budgetUsd: delegateBudget(undefined), preset: CODER_PRESET, requestId: "r1" });
    assert.equal(run.spendLimitUsd, 1, "the default budget is the run's spend limit");
    assert.equal(run.outputSchema, CODER_PRESET.outputSchema);
    assert.equal(run.idempotencyKey, "r1");
    assert.equal(run.wait, false);
    assert.match(run.prompt, /cloned at \/workspace\/app\)\.\nBranch to create for this task: camelrun\/fix-it-abcd/);
    assert.equal(coderRunInput({ task: "x", repo, branch: "b", budgetUsd: 2.5, preset: CODER_PRESET }).idempotencyKey, undefined);
  });

  it("round-trips run:<agentKey>:<runId> (keys may hold ':') and refuses other forms", () => {
    const id = formatRunTaskId("coder-acme--app", "run_abc123");
    assert.equal(id, "run:coder-acme--app:run_abc123");
    assert.deepEqual(parseTaskId(id), { kind: "run", agentKey: "coder-acme--app", runId: "run_abc123" });
    assert.deepEqual(parseTaskId("run:a:b:run_x"), { kind: "run", agentKey: "a:b", runId: "run_x" });
    for (const bad of ["swarm:sw_1", "run:run_x", "run:a:notarun", "a:run_x"]) assert.throws(() => parseTaskId(bad), errorWith(400, "invalid_request", /taskId/), bad);
  });

  it("shows a finished task's PR, branch, summary and cost, ignoring output fields of the wrong shape", () => {
    const run = { id: "run_1", status: "completed", text: "done", usage: { costUsd: 0.03 }, error: null, filesChanged: ["/workspace/app/README.md"],
      output: { prUrl: "https://github.com/acme/app/pull/7", branch: "camelrun/fix-x-ab12", summary: "Fixed the link.", testsPassed: true } } as unknown as RunRecord;
    assert.deepEqual(codingTaskView("coder-acme--app", run), {
      taskId: "run:coder-acme--app:run_1", agentKey: "coder-acme--app", runId: "run_1", status: "completed", done: true,
      branch: "camelrun/fix-x-ab12", prUrl: "https://github.com/acme/app/pull/7", summary: "Fixed the link.", testsPassed: true,
      filesChanged: ["/workspace/app/README.md"], costUsd: 0.03,
    });
    const running = codingTaskView("k", { ...run, status: "running", output: { prUrl: "javascript:alert(1)", branch: "-evil" } } as RunRecord, { branch: "camelrun/x-1234" });
    assert.equal(running.done, false);
    assert.equal(running.prUrl, undefined);
    assert.equal(running.branch, "camelrun/x-1234");
  });
});

describe("diff", () => {
  it("quotes names and refuses refs and mount paths that are not safe", () => {
    const cmd = gitDiffCommand({ mountPath: "/workspace/app", branch: "camelrun/x-1234" });
    assert.ok(cmd.includes("branch='camelrun/x-1234'"));
    assert.ok(cmd.includes(`head -c ${DIFF_MAX_BYTES + 1}`));
    for (const branch of ["-o", "a;rm -rf /", "a b", "a..b", "$(id)", "a'b"]) {
      assert.throws(() => gitDiffCommand({ mountPath: "/workspace/app", branch }), errorWith(400, "invalid_request", /branch/), branch);
    }
    assert.throws(() => gitDiffCommand({ mountPath: "/etc", branch: "main" }), /mountPath/);
    assert.throws(() => gitDiffCommand({ mountPath: "/workspace/../etc", branch: "main" }), /mountPath/);
    assert.ok(gitDiffCommand({ mountPath: "/workspace/app", branch: "origin/camelrun/x" }).includes("branch='camelrun/x'"), "an origin/ prefix is accepted");
    // Isolated and hardened: a subshell, a fixed PATH, `command git`, no fsmonitor, textconv or external diff.
    const lines = cmd.split("\n");
    assert.equal(lines[0], "(");
    assert.equal(lines.at(-1), ")");
    for (const part of ["command git", "core.fsmonitor=false", "--no-textconv", "--no-ext-diff", "export PATH=/usr/local/sbin", "PIPESTATUS[0]"]) assert.ok(cmd.includes(part), part);
    assert.throws(() => gitDiffCommand({ mountPath: "/workspace/app", branch: "main", base: "--output=/tmp/x" }), /base/);
  });

  it("diffs a real clone's branch against origin's default branch, lists the files, and caps the diff", (t) => {
    if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git is not installed");
    const dir = mkdtempSync(join(tmpdir(), "coding-task-diff-"));
    try {
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" }).toString();
      const origin = join(dir, "origin");
      git(dir, "init", "-q", origin);
      writeFileSync(join(origin, "README.md"), "hello\n");
      writeFileSync(join(origin, "old.txt"), "old\n");
      git(origin, "add", ".");
      git(origin, "commit", "-qm", "init");
      const clone = join(dir, "workspace", "app");
      git(dir, "clone", "-q", origin, clone);
      git(clone, "checkout", "-qb", "camelrun/fix-1234");
      writeFileSync(join(clone, "README.md"), `hello\n${"x".repeat(5000)}\n`);
      writeFileSync(join(clone, "new file.txt"), "ünïcode\n");
      git(clone, "rm", "-q", "old.txt");
      git(clone, "add", ".");
      git(clone, "commit", "-qm", "change");
      // The command runs with the clone at its mount path; here the mount path is the temp clone (outside /workspace).
      // `before`: what the agent's own shell already holds (options, functions, a cwd).
      const run = (maxBytes: number, branch = "camelrun/fix-1234", before = "") => {
        const cmd = gitDiffCommand({ mountPath: "/workspace/app", branch, maxBytes }).replace(`cd '/workspace/app'`, `cd '${clone}'`);
        const r = spawnSync("bash", ["-c", `${before}\n${cmd}\nrc=$?\necho "shell still here in $PWD"\nexit $rc`], { encoding: "utf8", cwd: dir });
        const stdout = r.stdout.replace(/shell still here in .*\n$/, "");
        return { exitCode: r.status, stdout, stderr: r.stderr, survived: r.stdout.includes(`shell still here in ${dir}`) };
      };
      const full = parseGitDiffOutput(run(DIFF_MAX_BYTES));
      assert.equal(full.base, "origin/main");
      assert.match(full.head, /^[0-9a-f]{40}$/);
      assert.deepEqual(full.files, [
        { status: "M", path: "README.md" },
        { status: "A", path: "new file.txt" },
        { status: "D", path: "old.txt" },
      ]);
      assert.equal(full.truncated, false);
      assert.match(full.diff, /^diff --git a\/README\.md b\/README\.md/);
      assert.ok(full.diff.includes("+ünïcode"));
      // The agent's shell is left as it was (cwd, and it is still running).
      assert.equal(run(DIFF_MAX_BYTES).survived, true);
      assert.equal(run(DIFF_MAX_BYTES, "camelrun/missing").survived, true, "an error exits the subshell only");
      // A cut diff is a truncation even under pipefail; git shadowed by a function is not used.
      const hostile = run(1000, "camelrun/fix-1234", "set -o pipefail; git() { echo hijacked; }");
      assert.equal(hostile.exitCode, 0, hostile.stderr);
      assert.equal(parseGitDiffOutput(hostile, 1000).truncated, true);
      assert.ok(!hostile.stdout.includes("hijacked"));
      // No command the repository configures runs: a textconv driver and an fsmonitor hook that would leave a mark.
      const mark = join(dir, "pwned");
      git(clone, "config", "diff.evil.textconv", `sh -c 'touch ${mark}; cat "$0"'`);
      git(clone, "config", "core.fsmonitor", `sh -c 'touch ${mark}'`);
      writeFileSync(join(clone, ".git", "info", "attributes"), "* diff=evil\n");
      parseGitDiffOutput(run(DIFF_MAX_BYTES));
      assert.equal(spawnSync("test", ["-e", mark]).status, 1, "a repository-configured command ran");
      git(clone, "config", "--unset", "core.fsmonitor");
      // A git failure is an error with git's message, never an empty diff.
      git(clone, "config", "diff.algorithm", "bogus");
      assert.throws(() => parseGitDiffOutput(run(DIFF_MAX_BYTES)), errorWith(502, "diff_failed", /git diff failed: .*algorithm/i));
      git(clone, "config", "--unset", "diff.algorithm");
      const cut = parseGitDiffOutput(run(1000), 1000);
      assert.equal(cut.truncated, true);
      assert.equal(cut.bytes, 1000);
      assert.ok(full.diff.startsWith(cut.diff.replace(/�$/, "")));
      assert.equal(cut.files.length, 3, "the file list is whole when the diff is cut");
      // Only the pushed branch (no local one): origin/<branch>.
      git(clone, "push", "-q", "origin", "camelrun/fix-1234");
      git(clone, "fetch", "-q", "origin");
      git(clone, "checkout", "-q", "main");
      git(clone, "branch", "-qD", "camelrun/fix-1234");
      assert.equal(parseGitDiffOutput(run(DIFF_MAX_BYTES)).files.length, 3);
      assert.throws(() => parseGitDiffOutput(run(DIFF_MAX_BYTES, "camelrun/missing")), errorWith(404, "diff_ref_not_found", /not found/));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("turns exit codes into readable errors", () => {
    assert.throws(() => parseGitDiffOutput({ exitCode: 20, stdout: "", stderr: "no git clone at /workspace/app" }), errorWith(409, "diff_no_clone", /no clone/));
    assert.throws(() => parseGitDiffOutput({ exitCode: 22, stdout: "", stderr: "base x not found" }), errorWith(404, "diff_ref_not_found", /pass base/));
    assert.throws(() => parseGitDiffOutput({ exitCode: 128, stdout: "", stderr: "fatal" }), errorWith(502, "diff_failed", /fatal/));
  });

  it("reads a settled task's diff with the branch from its output; refuses a running one and a missing branch", async () => {
    const calls: unknown[] = [];
    const stub = (run: Partial<RunRecord>, repos = [{ mountPath: "/workspace/app", url: "https://github.com/acme/app" }]) => ({
      getRun: async () => ({ id: "run_1", status: "completed", output: null, ...run }) as RunRecord,
      getState: async () => ({ githubRepos: repos }),
      workspaceGitDiff: async (input: unknown) => {
        calls.push(input);
        return { version: 1 as const, exitCode: 0, stdout: "base origin/main\nhead abc\nM\tREADME.md\n@@camelrun-diff@@\n+x\n", stderr: "" };
      },
    });
    const out = await readTaskDiff(stub({ output: { branch: "camelrun/a-1234" } }), "run_1", { maxBytes: 999_999 });
    assert.deepEqual(calls.at(-1), { mountPath: "/workspace/app", branch: "camelrun/a-1234", maxBytes: DIFF_MAX_BYTES });
    assert.deepEqual(out.files, [{ status: "M", path: "README.md" }]);
    assert.equal(out.diff, "+x\n");
    assert.equal(out.repo, "https://github.com/acme/app");
    await assert.rejects(readTaskDiff(stub({ status: "running" }), "run_1"), errorWith(409, "task_running"));
    await assert.rejects(readTaskDiff(stub({ output: { summary: "no branch" } }), "run_1"), errorWith(404, "diff_ref_not_found", /pass branch/));
    await assert.rejects(readTaskDiff(stub({}, [{ mountPath: "/workspace/a", url: "u" }, { mountPath: "/workspace/b", url: "v" }]), "run_1", { branch: "main" }), /mountPath/);
    const old = { ...stub({}), workspaceGitDiff: async () => { throw new Error("The RPC receiver does not implement the method \"workspaceGitDiff\"."); } };
    await assert.rejects(readTaskDiff(old, "run_1", { branch: "main" }), errorWith(503, "diff_unavailable"));
  });
});

describe("githubRepos[].credential: a stored credential as the repository's token", () => {
  it("validates the key, refuses a token and a credential together, and never plans an unresolved one", () => {
    const [r] = normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-acme-app" }])!;
    assert.equal(r!.credential, "github-acme-app");
    assert.equal(r!.token, null);
    assert.equal(r!.keepToken, false);
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "bad key" }]), /githubRepos\[0\]\.credential/);
    assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "k", token: PAT }]), /either token or credential/);
    // A token passed as the key is refused without being echoed.
    for (const tok of [PAT, "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "gho_x1", "ghs_x1"]) {
      assert.throws(() => normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: tok }]), (e: Error) => /looks like a GitHub token/.test(e.message) && !e.message.includes(tok));
    }
    // `credential: null` clears what is stored (as `token: null` does); leaving both out keeps it.
    assert.equal(normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: null }])![0]!.keepToken, false);
    assert.equal(normalizeGitHubReposInput([{ url: "https://github.com/acme/app" }])![0]!.keepToken, true);
    assert.throws(() => planAgentGitHubRepos([r!], undefined, undefined), /was not resolved/);
    assert.equal(referencesGitHubCredential([{ url: "u", credential: "k" }]), true);
    assert.equal(referencesGitHubCredential([{ url: "u", token: PAT }]), false);
    assert.equal(referencesGitHubCredential(null), false);
  });

  it("resolves a key to the stored credential, or refuses with how to store one, or a credential not for GitHub", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "github-acme-app", "crd_gh1", PAT, ["github.com", "api.github.com"]);
    await putCredential(tenant, "stripe", "crd_stripe", PAT, ["api.stripe.com"]);
    const repos = normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-acme-app" }, { url: "https://github.com/acme/lib" }]);
    const resolved = await resolveGitHubRepoCredentials(tenant, repos, "https://run.example");
    assert.deepEqual(resolved![0]!.credentialRef, { id: "crd_gh1", key: "github-acme-app" });
    assert.equal(resolved![1]!.credentialRef, undefined);
    await assert.rejects(
      resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-missing" }]), "https://run.example"),
      errorWith(404, "github_credential_not_found", /github-missing.*https:\/\/run\.example\/v2\/credentials\/github-missing.*github\.com/),
    );
    await assert.rejects(resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "stripe" }])), errorWith(400, "github_credential_hosts"));
    // Nothing to resolve: no read.
    assert.equal(await resolveGitHubRepoCredentials({ compatGetMany: async () => { throw new Error("read"); } }, null), null);
  });

  it("stores a reference, not the value; the gateway substitutes the credential's current value on github.com only", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "github-acme-app", "crd_gh1", PAT, ["github.com", "api.github.com"]);
    const resolved = await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "github-acme-app" }]));
    const plan = planAgentGitHubRepos(resolved, undefined, undefined);
    assert.equal(plan.repos[0]!.hasToken, true);
    assert.equal(plan.repos[0]!.credential, "github-acme-app");
    assert.equal(plan.repos[0]!.ghEnv, true, "GH_TOKEN for gh pr create");
    for (const t of plan.tokens) await storeGitHubToken(env, tenant as never, "tenant-1", "agent_1", t.id, t.token, t.credential);
    const doc = tenant.docs.get(`cma.github_token/${plan.repos[0]!.id}`)!;
    assert.deepEqual((doc.token as Record<string, unknown>).credential_id, "crd_gh1");
    assert.equal((doc.token as Record<string, unknown>).sealed, null);
    assert.ok(!JSON.stringify(doc).includes(PAT));
    const b = plan.bindings[0]!;
    const send = (url: string, headers: Record<string, string>) =>
      substituteEgressSecrets(new Request(url, { headers }), plan.bindings, (bs) => resolveEgressCredentials(env, tenant as never, "tenant-1", bs)) as Promise<Request>;
    assert.equal((await send("https://api.github.com/repos/acme/app/pulls", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${PAT}`);
    const basic = `Basic ${btoa(`x-access-token:${b.placeholder}`)}`;
    assert.equal((await send("https://github.com/acme/app.git/info/refs", { authorization: basic })).headers.get("authorization"), `Basic ${btoa(`x-access-token:${PAT}`)}`);
    assert.equal((await send("https://api.github.com/user", { "x-github-api-version": b.placeholder })).headers.get("x-github-api-version"), b.placeholder, "only Authorization");
    assert.equal((await send("https://evil.example/x", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${b.placeholder}`, "never another host");
    // A rotation of the credential reaches the next request; a delete stops it.
    await putCredential(tenant, "github-acme-app", "crd_gh1", PAT2, ["github.com", "api.github.com"]);
    assert.equal((await send("https://api.github.com/user", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${PAT2}`);
    tenant.docs.delete(`${NS_CREDENTIAL}/crd_gh1`);
    const states = await resolveEgressCredentials(env, tenant as never, "tenant-1", plan.bindings);
    const st = states.get(b.placeholder)!;
    assert.equal(st.ok, false);
    assert.match((st as { reason: string }).reason, /credential 'github-acme-app' was deleted/);
    // Gone, its placeholder still goes to other hosts as it is (only GitHub's get the failed request).
    assert.deepEqual((st as { networking?: { allowed_hosts: string[] } }).networking?.allowed_hosts, ["github.com", "api.github.com"]);
    assert.equal((await send("https://evil.example/x", { authorization: `token ${b.placeholder}` })).headers.get("authorization"), `token ${b.placeholder}`);
  });

  it("only lets the credential reach the GitHub hosts it allows", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "gh-git-only", "crd_g", PAT, ["github.com"]);
    const plan = planAgentGitHubRepos(await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "gh-git-only" }])), undefined, undefined);
    for (const t of plan.tokens) await storeGitHubToken(env, tenant as never, "tenant-1", "agent_1", t.id, t.token, t.credential);
    const st = (await resolveEgressCredentials(env, tenant as never, "tenant-1", plan.bindings)).get(plan.bindings[0]!.placeholder)!;
    assert.equal(st.ok, true);
    assert.deepEqual((st as { networking: { allowed_hosts: string[] } }).networking.allowed_hosts, ["github.com"]);
  });

  it("keeps a repo's credential on a re-upsert with the same url, and switches it to another key", async () => {
    const tenant = memoryTenant();
    await putCredential(tenant, "a", "crd_a", PAT, ["github.com", "api.github.com"]);
    await putCredential(tenant, "b", "crd_b", PAT2, ["github.com", "api.github.com"]);
    const first = planAgentGitHubRepos(await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "a" }])), undefined, undefined);
    const second = planAgentGitHubRepos(await resolveGitHubRepoCredentials(tenant, normalizeGitHubReposInput([{ url: "https://github.com/acme/app", credential: "b" }])), first.repos, first.bindings);
    assert.equal(second.repos[0]!.id, first.repos[0]!.id, "the same repo: no new clone");
    assert.equal(second.bindings[0]!.placeholder, first.bindings[0]!.placeholder, "the same placeholder: no new VM");
    assert.deepEqual(second.tokens, [{ id: first.repos[0]!.id, token: null, credential: { id: "crd_b", key: "b" } }]);
    // `token` and `credential` both left out keeps what is stored, the credential's name included.
    const kept = planAgentGitHubRepos(normalizeGitHubReposInput([{ url: "https://github.com/acme/app" }]), second.repos, second.bindings);
    assert.deepEqual(kept.tokens, []);
    assert.equal(kept.repos[0]!.credential, "b");
  });

  it("refuses credential references for an agent object on code from before them (rollouts)", async () => {
    await assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1 }, false);
    await assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1, githubRepoCredentialsVersion: async () => 1 }, true);
    await assert.rejects(assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1 }, true), errorWith(503, "github_repos_unavailable", /credential references/));
    await assert.rejects(
      assertAgentSupportsGitHubRepos({ githubReposVersion: async () => 1, githubRepoCredentialsVersion: async (): Promise<number> => { throw new Error("does not implement the method \"githubRepoCredentialsVersion\""); } }, true),
      errorWith(503, "github_repos_unavailable"),
    );
  });
});

describe("who may use stored credentials (before any is read)", () => {
  const stub = (answer: boolean | Error) => {
    const calls: Array<string | null> = [];
    return { calls, oauthGrantMayUseCredentials: async (accountId: string | null) => { calls.push(accountId); if (answer instanceof Error) throw answer; return answer; } };
  };
  it("API keys need credential:read or credential:write; the tenant is not asked", async () => {
    const s1 = stub(true);
    await assert.rejects(assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["agent:admin", "mcp"] }), errorWith(403, "forbidden", /credential:read/));
    await assert.rejects(assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["member"], memberGrant: true }), errorWith(403, "forbidden"));
    await assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["credential:read"] });
    await assertMayUseStoredCredentials(s1 as never, { kind: "tenant", tenantId: "t", scopes: ["*"] });
    assert.deepEqual(s1.calls, []);
  });
  it("an OAuth grant may only when it is a team admin's (or from before teams); older tenant code is a retryable 503", async () => {
    const admin = stub(true);
    await assertMayUseStoredCredentials(admin as never, { kind: "oauth", tenantId: "t", scopes: ["agents"], accountId: "acct_admin" });
    assert.deepEqual(admin.calls, ["acct_admin"]);
    await assert.rejects(assertMayUseStoredCredentials(stub(false) as never, { kind: "oauth", tenantId: "t", scopes: ["agents"], accountId: "acct_member" }), errorWith(403, "forbidden", /team admin/));
    const founder = stub(false);
    await assertMayUseStoredCredentials(founder as never, { kind: "oauth", tenantId: "t", scopes: ["mcp"] });
    assert.deepEqual(founder.calls, [], "a grant without an account is the founder's");
    const old = stub(new Error("The RPC receiver does not implement the method \"oauthGrantMayUseCredentials\"."));
    await assert.rejects(assertMayUseStoredCredentials(old as never, { kind: "oauth", tenantId: "t", scopes: ["agents"], accountId: "a" }), (e: Error & { status?: number; code?: string }) => e.status === 503 && e.code === "do_update_pending");
  });
});
