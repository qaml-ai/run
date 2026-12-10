/**
 * A run's diff and patch (lib/run-artifacts.ts), for any run on an agent with a git working copy: input validation,
 * the hardened read-only sandbox command run with bash against real git clones (a plain run's githubRepos mount, a
 * clone found under /workspace, a delegate_task branch), noise directories excluded and counted, a format-patch that
 * `git am` applies, byte pages that reassemble to exactly the whole artifact, and readable errors (no git working
 * copy, a patch with only uncommitted changes, a run still going, an agent on older code).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  ARTIFACT_MAX_PAGE_BYTES,
  ARTIFACT_MIN_PAGE_BYTES,
  ARTIFACT_PAGE_BYTES,
  gitArtifactCommand,
  type GitArtifactInput,
  normalizeArtifactInput,
  parseGitArtifactOutput,
  readRunArtifact,
} from "../worker/src/lib/run-artifacts.ts";
import type { RunRecord } from "../worker/src/types.ts";

const errorWith = (status: number, code: string, re?: RegExp) => (e: Error & { status?: number; code?: string }) =>
  e.status === status && e.code === code && (!re || re.test(e.message));

const hasGit = spawnSync("git", ["--version"]).status === 0 && spawnSync("bash", ["--version"]).status === 0;

describe("run artifacts: input", () => {
  it("defaults to a diff page of ARTIFACT_PAGE_BYTES from offset 0", () => {
    assert.deepEqual(normalizeArtifactInput({}), { kind: "diff", offset: 0, limit: ARTIFACT_PAGE_BYTES });
    assert.equal(ARTIFACT_PAGE_BYTES, 48_000);
    assert.deepEqual(normalizeArtifactInput({ kind: "patch", branch: "origin/camelrun/x", base: "v1.2", mountPath: "/workspace/app/", offset: 5, limit: 9 }),
      { kind: "patch", branch: "camelrun/x", base: "v1.2", mountPath: "/workspace/app", offset: 5, limit: 9 });
  });

  it("refuses kinds, refs, mount paths and pages that are not safe, before anything runs", () => {
    const refused = (opts: Record<string, unknown>, re: RegExp) =>
      assert.throws(() => gitArtifactCommand({ kind: "diff", offset: 0, limit: 10, ...opts } as GitArtifactInput), errorWith(400, "invalid_request", re), JSON.stringify(opts));
    refused({ kind: "zip" }, /kind/);
    for (const branch of ["-o", "a;rm -rf /", "a b", "a..b", "$(id)", "a'b", "`id`", "x\ny"]) refused({ branch }, /branch/);
    for (const base of ["--output=/tmp/x", "HEAD@{1}", "a|b"]) refused({ base }, /base/);
    for (const mountPath of ["/etc", "/workspace/../etc", "/workspace/./x", "/workspace/a'b", "/workspace/$(id)", "/workspace/a\nb", "/workspace/*", "/workspacex", "workspace/app", "/workspace//app", "/workspace/-x"]) {
      refused({ mountPath }, /mountPath/);
    }
    for (const offset of [-1, 1.5, Number.NaN, 2e9]) refused({ offset }, /offset/);
    // A page must hold a 4-byte character, or a page cut back to a character boundary could be empty.
    assert.equal(ARTIFACT_MIN_PAGE_BYTES, 4);
    for (const limit of [0, 1, 2, 3, ARTIFACT_MAX_PAGE_BYTES + 1, Number.NaN]) refused({ limit }, /limit/);
  });

  it("quotes names and is hardened: a subshell, no shell functions, a clean git environment, read-only and offline git", () => {
    const cmd = gitArtifactCommand({ kind: "diff", branch: "camelrun/x-1234", mountPath: "/workspace/app", offset: 0, limit: 1000 });
    assert.ok(cmd.includes("head='camelrun/x-1234'"));
    assert.ok(cmd.includes("for d in '/workspace/app'"));
    assert.ok(cmd.includes("head -c 1001"), "the page is cut in the sandbox");
    const lines = cmd.split("\n");
    assert.equal(lines[0], "(");
    assert.equal(lines[1], "POSIXLY_CORRECT=1", "POSIX mode before anything runs: unset beats a function there");
    assert.equal(lines.at(-1), ")");
    for (const part of ["command -p env -i", "unset -f builtin command", "IFS=$' \\t\\n'", "set +e +u +f", "shopt -u failglob", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1",
      "core.fsmonitor=false", "core.hooksPath=/dev/null", "protocol.allow=never", "--src-prefix=a/ --dst-prefix=b/", "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "--no-textconv", "--no-ext-diff",
      "filter\\..*\\.(clean|smudge|process)", "PIPESTATUS", ":(exclude,glob)**/node_modules/**"]) {
      assert.ok(cmd.includes(part), part);
    }
    for (const write of [" commit", " add ", " checkout", " reset", " stash", " fetch", " push"]) assert.ok(!cmd.includes(`g${write}`), write);
    assert.deepEqual(cmd.match(/\bg config [^\n]*/g), ["g config --name-only --get-regexp '^filter\\..*\\.(clean|smudge|process)$' 2>/dev/null)\"" ], "config is only read");
    // Later pages skip the file walk.
    assert.ok(!gitArtifactCommand({ kind: "diff", offset: 10, limit: 1000 }).includes("names -- ."));
  });
});

describe("run artifacts against real git clones", { skip: !hasGit && "git or bash is not installed" }, () => {
  let dir: string;
  let ws: string;
  let clone: string;
  let origin: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" }).toString();

  /** Runs the sandbox command with bash, the fake workspace standing in for /workspace. `before`: the agent's shell. */
  function exec(input: GitArtifactInput, before = "") {
    const cmd = gitArtifactCommand(input).replaceAll("/workspace", ws);
    const r = spawnSync("bash", ["-c", `${before}\n${cmd}\nrc=$?\necho "shell still here in $PWD"\nexit $rc`], { encoding: "utf8", cwd: dir, maxBuffer: 64 << 20 });
    const survived = r.stdout.includes(`shell still here in ${dir}`);
    return { exitCode: r.status, stdout: r.stdout.replace(/shell still here in .*\n$/, "").replaceAll(ws, "/workspace"), stderr: r.stderr, survived };
  }

  const calls: GitArtifactInput[] = [];
  function stub(opts: { run?: Partial<RunRecord>; repos?: Array<{ mountPath: string; url: string }>; builtins?: string[] } = {}) {
    return {
      getRun: async () => ({ id: "run_1", status: "completed", output: null, ...opts.run }) as RunRecord,
      getState: async () => ({ githubRepos: opts.repos ?? [{ mountPath: "/workspace/app", url: "https://github.com/acme/app" }], builtins: opts.builtins ?? [] }),
      workspaceGitArtifact: async (input: GitArtifactInput) => {
        calls.push(input);
        return { version: 1 as const, ...exec(input) };
      },
    };
  }

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "run-artifacts-"));
    ws = join(dir, "workspace");
    mkdirSync(ws);
    origin = join(dir, "origin");
    git(dir, "init", "-q", origin);
    writeFileSync(join(origin, "README.md"), "hello\n");
    writeFileSync(join(origin, "old.txt"), "old\n");
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "init");
    clone = join(ws, "app");
    git(dir, "clone", "-q", origin, clone);
    // A plain run's work: two commits, one uncommitted edit, one untracked file, and an install with no .gitignore.
    writeFileSync(join(clone, "README.md"), `hello ünïcødé\n${"é€😀".repeat(2000)}\n`);
    git(clone, "commit", "-qam", "readme: unicode");
    writeFileSync(join(clone, "src.ts"), "export const x = 1;\n");
    git(clone, "add", "src.ts");
    git(clone, "rm", "-q", "old.txt");
    git(clone, "commit", "-qm", "add src, drop old");
    writeFileSync(join(clone, "src.ts"), "export const x = 2;\n");
    writeFileSync(join(clone, "new file.txt"), "new\n");
    for (const d of ["node_modules/left-pad", "packages/web/node_modules/react", ".pnpm-store/v3"]) {
      mkdirSync(join(clone, d), { recursive: true });
      writeFileSync(join(clone, d, "index.js"), "module.exports = 1;\n");
    }
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("a plain run with a mounted repository: the diff covers commits, uncommitted and untracked files, without noise", async () => {
    const out = await readRunArtifact(stub(), "run_1");
    assert.equal(out.kind, "diff");
    assert.equal(out.runId, "run_1");
    assert.equal(out.mountPath, "/workspace/app");
    assert.equal(out.repo, "https://github.com/acme/app");
    assert.equal(out.branch, undefined, "the working copy, not a branch");
    assert.equal(out.base, "origin/main");
    assert.equal(out.baseCommit, git(origin, "rev-parse", "HEAD").trim());
    assert.equal(out.head, git(clone, "rev-parse", "HEAD").trim());
    assert.equal(out.commits, 2);
    assert.equal(out.uncommitted, 2);
    assert.deepEqual(out.filesChanged, [
      { status: "M", path: "README.md" },
      { status: "D", path: "old.txt" },
      { status: "A", path: "src.ts" },
      { status: "?", path: "new file.txt" },
    ]);
    assert.equal(out.filesCount, 4);
    assert.equal(out.filesTruncated, false);
    assert.equal(out.noiseFilesExcluded, 3, "node_modules at any depth and the pnpm store are counted, not listed");
    assert.equal(out.truncated, false);
    assert.equal(out.nextOffset, undefined);
    assert.ok(out.diff!.includes("+export const x = 2;"), "uncommitted edit");
    assert.ok(out.diff!.includes("+++ b/new file.txt"), "untracked file");
    assert.ok(out.diff!.includes("+hello ünïcødé"));
    assert.ok(!out.diff!.includes("node_modules") && !out.diff!.includes("pnpm-store"));
    assert.equal(out.bytes, Buffer.byteLength(out.diff!));
    // The diff applies to the base: the result is the working copy (noise aside).
    const target = join(dir, "apply-diff");
    git(dir, "clone", "-q", origin, target);
    execFileSync("git", ["apply", "-"], { cwd: target, input: out.diff! });
    for (const f of ["README.md", "src.ts", "new file.txt"]) {
      assert.equal(execFileSync("cat", [join(target, f)]).toString(), execFileSync("cat", [join(clone, f)]).toString(), f);
    }
  });

  it("a patch is a format-patch mbox of the commits that git am applies", async () => {
    const out = await readRunArtifact(stub(), "run_1", { kind: "patch" });
    assert.equal(out.kind, "patch");
    assert.equal(out.diff, undefined);
    assert.match(out.patch!, /^From [0-9a-f]{40} /);
    assert.equal((out.patch!.match(/^Subject: \[PATCH \d\/2\]/gm) ?? []).length, 2);
    assert.deepEqual(out.filesChanged!.map((f) => f.path), ["README.md", "old.txt", "src.ts"], "committed files only");
    assert.equal(out.uncommitted, 2, "uncommitted changes are reported, not in the patch");
    const target = join(dir, "apply-patch");
    git(dir, "clone", "-q", origin, target);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "am", "-q"], { cwd: target, input: out.patch! });
    assert.equal(git(target, "rev-parse", "HEAD^{tree}"), git(clone, "rev-parse", "HEAD^{tree}"), "the same tree as the run's head");
  });

  it("pages reassemble to exactly the whole patch and diff, each page within the limit and on a character boundary", async () => {
    for (const kind of ["patch", "diff"] as const) {
      const whole = await readRunArtifact(stub(), "run_1", { kind, limit: ARTIFACT_MAX_PAGE_BYTES });
      const full = (whole.patch ?? whole.diff)!;
      assert.equal(whole.truncated, false);
      let offset = 0;
      let joined = "";
      let pages = 0;
      for (;;) {
        const page = await readRunArtifact(stub(), "run_1", { kind, offset, limit: 1000 });
        const text = (page.patch ?? page.diff)!;
        assert.ok(page.bytes <= 1000 && page.bytes === Buffer.byteLength(text), `page ${pages}: ${page.bytes} bytes`);
        assert.ok(!text.includes("�"), "no character was split");
        assert.equal(page.offset, offset);
        assert.equal(page.filesChanged !== undefined, offset === 0, "the file list comes with the first page only");
        joined += text;
        pages++;
        if (!page.truncated) break;
        assert.equal(page.nextOffset, offset + page.bytes);
        offset = page.nextOffset!;
      }
      assert.ok(pages > 10, `${kind}: ${pages} pages`);
      assert.equal(joined, full, `${kind}: the pages join to the whole`);
    }
    // The smallest page still advances through 4-byte characters (README.md is full of 😀).
    let small = 0;
    for (let i = 0, offset = 0; i < 400; i++) {
      const page = await readRunArtifact(stub(), "run_1", { offset, limit: ARTIFACT_MIN_PAGE_BYTES });
      assert.ok(page.bytes > 0 || !page.truncated, "every truncated page advances");
      assert.equal(page.filesCount !== undefined, offset === 0, "file counts on the first page only");
      if (!page.truncated) break;
      offset = page.nextOffset!;
      small = offset;
    }
    assert.ok(small > 1000);
    // Past the end: an empty last page.
    const past = await readRunArtifact(stub(), "run_1", { offset: 10_000_000 });
    assert.equal(past.diff, "");
    assert.equal(past.truncated, false);
  });

  it("a repository the agent cloned itself is found under /workspace; none is no_git_workspace with how to get one", async () => {
    calls.length = 0;
    const found = await readRunArtifact(stub({ repos: [], builtins: ["bash"] }), "run_1");
    assert.equal(calls.at(-1)!.mountPath, undefined, "discovery");
    assert.equal(found.mountPath, "/workspace/app");
    assert.equal(found.repo, undefined);
    assert.equal(found.filesCount, 4);
    // Two clones: pass mountPath.
    git(dir, "clone", "-q", origin, join(ws, "other"));
    await assert.rejects(readRunArtifact(stub({ repos: [], builtins: ["bash"] }), "run_1"), errorWith(400, "invalid_request", /several git working copies.*\/workspace\/app.*\/workspace\/other/s));
    assert.equal((await readRunArtifact(stub({ repos: [], builtins: ["bash"] }), "run_1", { mountPath: "/workspace/other" })).commits, 0);
    rmSync(join(ws, "other"), { recursive: true, force: true });
    // No clone anywhere.
    const empty = ws;
    ws = join(dir, "empty-workspace");
    mkdirSync(ws);
    try {
      await assert.rejects(readRunArtifact(stub({ repos: [], builtins: ["bash"] }), "run_1"), errorWith(409, "no_git_workspace", /githubRepos/));
    } finally {
      ws = empty;
    }
    // No repository and no shell: refused without starting the sandbox.
    calls.length = 0;
    await assert.rejects(readRunArtifact(stub({ repos: [], builtins: ["files"] }), "run_1"), errorWith(409, "no_git_workspace", /githubRepos/));
    assert.equal(calls.length, 0);
    // A mountPath that is not a githubRepos repository: no shell means no sandbox; with one, a missing path is
    // no_git_workspace (diff_no_clone is only for a githubRepos repository not cloned yet).
    calls.length = 0;
    await assert.rejects(readRunArtifact(stub({ repos: [], builtins: ["files"] }), "run_1", { mountPath: "/workspace/app" }), errorWith(409, "no_git_workspace", /not one of its githubRepos/));
    assert.equal(calls.length, 0);
    await assert.rejects(readRunArtifact(stub({ repos: [], builtins: ["bash"] }), "run_1", { mountPath: "/workspace/nope" }), errorWith(409, "no_git_workspace", /\/workspace\/nope/));
    assert.equal((await readRunArtifact(stub({ repos: [], builtins: ["bash"] }), "run_1", { mountPath: "/workspace/app" })).commits, 2);
    // A githubRepos mount not cloned yet.
    await assert.rejects(readRunArtifact(stub({ repos: [{ mountPath: "/workspace/later", url: "https://github.com/acme/later" }] }), "run_1"), errorWith(409, "diff_no_clone", /next run/));
  });

  it("a patch with only uncommitted changes says so and points at kind diff", async () => {
    const fresh = join(ws, "fresh");
    git(dir, "clone", "-q", origin, fresh);
    writeFileSync(join(fresh, "README.md"), "edited\n");
    const repos = [{ mountPath: "/workspace/fresh", url: "https://github.com/acme/fresh" }];
    try {
      await assert.rejects(readRunArtifact(stub({ repos }), "run_1", { kind: "patch" }), errorWith(409, "patch_no_commits", /1 uncommitted .*kind "diff"/));
      const diff = await readRunArtifact(stub({ repos }), "run_1", { kind: "diff" });
      assert.equal(diff.commits, 0);
      assert.match(diff.diff!, /\+edited/);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("a delegate_task run: its reported branch, only that branch's commits (unchanged behavior)", async () => {
    git(clone, "branch", "camelrun/fix-1234", "HEAD~1");
    try {
      const out = await readRunArtifact(stub({ run: { output: { branch: "camelrun/fix-1234", summary: "x" } } }), "run_1");
      assert.equal(out.branch, "camelrun/fix-1234");
      assert.equal(calls.at(-1)!.branch, "camelrun/fix-1234");
      assert.deepEqual(out.filesChanged, [{ status: "M", path: "README.md" }]);
      assert.equal(out.uncommitted, undefined);
      assert.equal(out.repo, "https://github.com/acme/app");
      assert.match(out.diff!, /^diff --git a\/README\.md b\/README\.md/);
      // An explicit branch wins; a missing one is a 404 that says to pass one.
      await assert.rejects(readRunArtifact(stub(), "run_1", { branch: "camelrun/missing" }), errorWith(404, "diff_ref_not_found", /not found.*pass branch/));
      await assert.rejects(readRunArtifact(stub(), "run_1", { base: "nope" }), errorWith(404, "diff_ref_not_found", /pass base/));
      // A branch with no commits of its own: the message does not claim anything about the working copy.
      git(clone, "branch", "camelrun/empty", "origin/main");
      await assert.rejects(readRunArtifact(stub(), "run_1", { kind: "patch", branch: "camelrun/empty" }), (e: Error & { code?: string }) =>
        e.code === "patch_no_commits" && /branch camelrun\/empty has none of its own/.test(e.message) && !/no changes either/.test(e.message));
      git(clone, "branch", "-qD", "camelrun/empty");
    } finally {
      git(clone, "branch", "-qD", "camelrun/fix-1234");
    }
  });

  it("a patch-mode delegate_task run: kind patch uses its output branch and git am applies it", async () => {
    const baseSha = git(origin, "rev-parse", "HEAD").trim();
    const headSha = git(clone, "rev-parse", "HEAD~1").trim();
    git(clone, "branch", "camelrun/patch-1234", headSha);
    try {
      const patch = await readRunArtifact(
        stub({ run: { output: { branch: "camelrun/patch-1234", head: headSha, base: baseSha, summary: "ok", testsPassed: true } } }),
        "run_1",
        { kind: "patch" },
      );
      assert.equal(patch.kind, "patch");
      assert.equal(patch.branch, "camelrun/patch-1234");
      assert.equal(patch.baseCommit, baseSha);
      assert.equal(patch.head, headSha);
      assert.match(patch.patch!, /^From [0-9a-f]{40} /);
      const target = join(dir, "apply-delegate-patch");
      git(dir, "clone", "-q", origin, target);
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "am", "-q"], { cwd: target, input: patch.patch! });
      assert.equal(git(target, "rev-parse", "HEAD^{tree}"), git(clone, "rev-parse", `${headSha}^{tree}`));
    } finally {
      git(clone, "branch", "-qD", "camelrun/patch-1234");
    }
  });

  it("is read-only and leaves the agent's shell alone, whatever the shell or the repository configures", () => {
    const input: GitArtifactInput = { kind: "diff", mountPath: "/workspace/app", offset: 0, limit: 1000 };
    // An mtime change with the same content would make a plain `git diff` refresh the index.
    const now = new Date(Date.now() + 5_000);
    utimesSync(join(clone, "src.ts"), now, now);
    const snapshot = () => readdirSync(join(clone, ".git"), { recursive: true }).map(String).sort()
      .map((f) => { const s = statSync(join(clone, ".git", f)); return `${f} ${s.size} ${s.mtimeMs}`; }).join("\n");
    const beforeGit = snapshot();
    // Every way the agent's shell can shape what runs: functions (also named like builtins), IFS, set and glob
    // options, and inherited git variables.
    // Each fake leaves a mark through a redirection only (no command, so it cannot recurse into another fake). The
    // hostile shell runs without exec()'s wrapper, whose own commands the fakes would replace.
    const hijacked = join(dir, "hijacked");
    const shaped = [
      "set -euo pipefail -f; shopt -s failglob dotglob nullglob; IFS=$'\\n'; cd /",
      "export GIT_EXEC_PATH=/nonexistent GIT_DIR=/nonexistent GIT_CONFIG_PARAMETERS=\"'diff.noprefix'='true'\" GIT_TRACE=" + join(dir, "trace"),
      ...["git", "head", "tail", "base64", "wc", "sed", "env", "cd", "set", "unset", "read", "declare", "builtin", "command", "printf", "echo", "shopt", "test", "["]
        .map((n) => `function ${n} { : > '${hijacked}'; }`),
    ].join("\n");
    const runShaped = (i: GitArtifactInput) => {
      const r = spawnSync("bash", ["-c", `${shaped}\n${gitArtifactCommand(i).replaceAll("/workspace", ws)}`], { encoding: "utf8", cwd: dir, maxBuffer: 64 << 20, timeout: 60_000 });
      return { exitCode: r.status, stdout: r.stdout.replaceAll(ws, "/workspace"), stderr: r.stderr };
    };
    const hostile = runShaped(input);
    assert.equal(hostile.exitCode, 0, hostile.stderr);
    assert.equal(spawnSync("test", ["-e", hijacked]).status, 1, "a function the agent's shell defined ran");
    const page = parseGitArtifactOutput(hostile, { offset: 0, limit: 1000 });
    assert.equal(page.truncated, true);
    assert.equal(page.filesCount, 4);
    assert.match(page.content, /^diff --git a\//, "a/ b/ prefixes kept");
    assert.equal(spawnSync("test", ["-e", join(dir, "trace")]).status, 1, "no git trace file was written");
    // Discovery under the same shell: the glob expands normally.
    const found = runShaped({ kind: "diff", offset: 0, limit: 1000 });
    assert.equal(parseGitArtifactOutput(found, { offset: 0, limit: 1000 }).mountPath, "/workspace/app", found.stderr);
    assert.equal(spawnSync("test", ["-e", hijacked]).status, 1, "a function the agent's shell defined ran");
    assert.equal(snapshot(), beforeGit, "nothing under .git changed");
    const plain = exec(input);
    assert.equal(plain.survived, true, "the agent's shell goes on, in its own directory");
    assert.equal(exec({ ...input, branch: "camelrun/missing" }).survived, true, "an error exits the subshell only");
    // No command the repository configures runs: a textconv driver, an fsmonitor hook and content filters (clean,
    // smudge, process) that would leave a mark; and its config cannot drop the a/ b/ prefixes git apply needs.
    const mark = join(dir, "pwned");
    git(clone, "config", "diff.evil.textconv", `sh -c 'touch ${mark}; cat "$0"'`);
    git(clone, "config", "core.fsmonitor", `sh -c 'touch ${mark}'`);
    git(clone, "config", "filter.evil.clean", `sh -c 'touch ${mark}; cat'`);
    git(clone, "config", "filter.evil.smudge", `sh -c 'touch ${mark}; cat'`);
    git(clone, "config", "filter.other.process", `sh -c 'touch ${mark}'`);
    git(clone, "config", "diff.noprefix", "true");
    writeFileSync(join(clone, ".git", "info", "attributes"), "* diff=evil filter=evil\n*.ts filter=other\n");
    try {
      for (const kind of ["diff", "patch"] as const) {
        const out = exec({ ...input, kind, limit: ARTIFACT_MAX_PAGE_BYTES });
        assert.match(parseGitArtifactOutput(out, { offset: 0, limit: ARTIFACT_MAX_PAGE_BYTES }).content, /diff --git a\/README\.md b\/README\.md/, out.stderr);
      }
      assert.equal(spawnSync("test", ["-e", mark]).status, 1, "a repository-configured command ran");
    } finally {
      for (const section of ["diff.evil", "filter.evil", "filter.other"]) git(clone, "config", "--remove-section", section);
      git(clone, "config", "--unset", "core.fsmonitor");
      git(clone, "config", "--unset", "diff.noprefix");
      rmSync(join(clone, ".git", "info", "attributes"));
    }
    // An untracked nested repository is skipped, not diffed as a file.
    const nested = join(clone, "vendored");
    git(dir, "clone", "-q", origin, nested);
    try {
      const out = exec({ ...input, limit: ARTIFACT_MAX_PAGE_BYTES });
      assert.equal(out.exitCode, 0, out.stderr);
      assert.ok(!out.stderr.includes("Could not access"), out.stderr);
      assert.ok(!parseGitArtifactOutput(out, { offset: 0, limit: ARTIFACT_MAX_PAGE_BYTES }).content.includes("vendored"));
    } finally {
      rmSync(nested, { recursive: true, force: true });
    }
    // A git failure is an error with git's message, never an empty page.
    git(clone, "config", "diff.algorithm", "bogus");
    try {
      assert.throws(() => parseGitArtifactOutput(exec(input), { offset: 0, limit: 1000 }), errorWith(502, "diff_failed", /algorithm/i));
    } finally {
      git(clone, "config", "--unset", "diff.algorithm");
    }
  });
});

describe("run artifacts: run state and rollouts", () => {
  const ok = { version: 1 as const, exitCode: 0, stdout: "", stderr: "" };
  const stub = (run: Partial<RunRecord>, repos = [{ mountPath: "/workspace/a", url: "u" }]) => ({
    getRun: async () => ({ id: "run_1", status: "completed", output: null, ...run }) as RunRecord,
    getState: async () => ({ githubRepos: repos, builtins: ["bash"] }),
    workspaceGitArtifact: async () => ok,
  });

  it("refuses a run still going, an ambiguous repository and bad input; an agent on older code is retryable", async () => {
    for (const status of ["running", "queued", "input_required"] as const) {
      await assert.rejects(readRunArtifact(stub({ status }), "run_1"), errorWith(409, "task_running"));
    }
    await assert.rejects(readRunArtifact(stub({}, [{ mountPath: "/workspace/a", url: "u" }, { mountPath: "/workspace/b", url: "v" }]), "run_1"), errorWith(400, "invalid_request", /mountPath.*\/workspace\/a, \/workspace\/b/));
    await assert.rejects(readRunArtifact(stub({}), "run_1", { mountPath: "/workspace/a;id" }), errorWith(400, "invalid_request", /mountPath/));
    const old = { ...stub({}), workspaceGitArtifact: async () => { throw new Error("The RPC receiver does not implement the method \"workspaceGitArtifact\"."); } };
    await assert.rejects(readRunArtifact(old, "run_1"), errorWith(503, "diff_unavailable"));
  });

  it("turns exit codes into readable errors", () => {
    const parse = (exitCode: number, stderr: string, configuredRepo = false) => () => parseGitArtifactOutput({ exitCode, stdout: "", stderr }, { offset: 0, limit: 10, configuredRepo });
    assert.throws(parse(20, "no git working copy at /workspace/app", true), errorWith(409, "diff_no_clone"));
    assert.throws(parse(20, "no git working copy"), errorWith(409, "no_git_workspace", /githubRepos/));
    assert.throws(parse(22, "base x not found"), errorWith(404, "diff_ref_not_found", /pass base/));
    assert.throws(parse(128, "fatal"), errorWith(502, "diff_failed", /fatal/));
    assert.throws(() => parseGitArtifactOutput({ exitCode: 0, stdout: "base x\n", stderr: "" }, { offset: 0, limit: 10 }), errorWith(502, "diff_failed", /no result/));
    // Output the sandbox cut (or anything else that is not base64) is a 502, not a crash.
    assert.throws(() => parseGitArtifactOutput({ exitCode: 0, stdout: "base x\n@@camelrun-artifact@@\nQUJD\n[camelfs: output truncated]\n", stderr: "" }, { offset: 0, limit: 10 }),
      errorWith(502, "diff_failed", /cut or malformed/));
  });

  it("reads the body after the last marker (a file name can hold one) and always advances through bytes that are not UTF-8", () => {
    const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
    const named = parseGitArtifactOutput({
      exitCode: 0,
      stdout: `base origin/main\nfiles 1\nnoise 0\n?\tx\n@@camelrun-artifact@@\ny\n@@camelrun-artifact@@\n${Buffer.from("hello").toString("base64")}\n`,
      stderr: "",
    }, { offset: 0, limit: 100 });
    assert.equal(named.content, "hello");
    // Continuation bytes only: the cut moves back at most 3 bytes, so a page of at least 4 always advances.
    const odd = parseGitArtifactOutput({ exitCode: 0, stdout: `base x\n@@camelrun-artifact@@\n${b64(new Array(9).fill(0x80))}\n`, stderr: "" }, { offset: 8, limit: 4 });
    assert.equal(odd.truncated, true);
    assert.equal(odd.bytes, 1);
    assert.equal(odd.nextOffset, 9);
    // A 4-byte character at the cut moves the cut back to its start; one at the very start fits a 4-byte page.
    const emoji = [...Buffer.from("a😀😀")];
    const cut = parseGitArtifactOutput({ exitCode: 0, stdout: `base x\n@@camelrun-artifact@@\n${b64(emoji.slice(0, 5))}\n`, stderr: "" }, { offset: 0, limit: 4 });
    assert.deepEqual([cut.content, cut.nextOffset], ["a", 1]);
  });
});
