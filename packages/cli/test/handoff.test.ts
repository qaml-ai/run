import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { main, type Io } from "../src/cli.ts";
import { credentialBody, credentialKey, parseRepo, tokenWarning } from "../src/github.ts";
import { codexBlock, installPlan, mergeCodexConfig, shellLine } from "../src/install.ts";
import { formatTaskId, parseTaskId } from "../src/task.ts";
import { startStub, type StubServer } from "../../../v2/sdk/test/stub-server.mjs";

const PAT = "github_pat_11TESTONLY0000000000_abcdefghijklmnopqrstuvwxyz0123456789";

describe("install snippets", () => {
  it("claude: the documented mcp add, OAuth or the API-key header by reference", () => {
    const oauth = installPlan("claude", { baseUrl: "https://run.camelai.com" });
    assert.deepEqual(oauth.commands, [["claude", "mcp", "add", "--transport", "http", "--scope", "user", "camelrun", "https://run.camelai.com/mcp"]]);
    assert.match(oauth.next.join("\n"), /\/mcp, pick camelrun/);
    const key = installPlan("claude", { baseUrl: "https://run.camelai.com/", apiKey: true });
    assert.equal(shellLine(key.commands[0]!),
      `claude mcp add --transport http --scope user camelrun https://run.camelai.com/mcp --header "Authorization: Bearer $CAMELRUN_API_KEY"`);
  });

  it("codex: mcp add plus a config.toml block with tool_timeout_sec = 120", () => {
    const plan = installPlan("codex", { baseUrl: "https://run.camelai.com", home: "/h" });
    assert.deepEqual(plan.commands, [["codex", "mcp", "add", "camelrun", "--url", "https://run.camelai.com/mcp"]]);
    assert.equal(plan.config!.path, "/h/.codex/config.toml");
    assert.match(plan.config!.text, /^\[mcp_servers\.camelrun\]\nurl = "https:\/\/run\.camelai\.com\/mcp"\ntool_timeout_sec = 120\n# bearer_token_env_var/);
    assert.match(plan.next[0]!, /codex mcp login camelrun/);
    assert.match(codexBlock("https://x/mcp", true), /^bearer_token_env_var = "CAMELRUN_API_KEY"$/m);
    assert.equal(installPlan("codex", { baseUrl: "https://x", env: { CODEX_HOME: "/c" } }).config!.path, "/c/config.toml");
  });

  it("codex: merges into an existing config.toml, keeping the person's keys and sections", () => {
    assert.equal(mergeCodexConfig("", "https://x/mcp", false), codexBlock("https://x/mcp", false) + "\n");
    const existing = 'model = "o5"\n\n[mcp_servers.camelrun]\nurl = "https://old/mcp"\ntool_timeout_sec = 60\nenabled = true\n\n[mcp_servers.other]\nurl = "https://o"\n';
    const merged = mergeCodexConfig(existing, "https://x/mcp", true);
    assert.equal(merged, 'model = "o5"\n\n[mcp_servers.camelrun]\nurl = "https://x/mcp"\ntool_timeout_sec = 120\nenabled = true\nbearer_token_env_var = "CAMELRUN_API_KEY"\n\n[mcp_servers.other]\nurl = "https://o"\n');
    assert.equal(mergeCodexConfig(merged, "https://x/mcp", true), merged, "idempotent");
    const appended = mergeCodexConfig('model = "o5"\n', "https://x/mcp", false);
    assert.match(appended, /^model = "o5"\n\n\[mcp_servers\.camelrun\]\n/);
  });

  it("opencode: mcp add for OAuth; the API-key variant is a config block with {env:…}", () => {
    const oauth = installPlan("opencode", { baseUrl: "https://run.camelai.com", home: "/h" });
    assert.deepEqual(oauth.commands, [["opencode", "mcp", "add", "camelrun", "--global", "--url", "https://run.camelai.com/mcp"]]);
    assert.match(oauth.next[0]!, /opencode mcp auth camelrun/);
    const key = installPlan("opencode", { baseUrl: "https://run.camelai.com", home: "/h", apiKey: true });
    assert.deepEqual(key.commands, []);
    assert.equal(key.config!.path, "/h/.config/opencode/opencode.jsonc");
    assert.deepEqual(JSON.parse(key.config!.text), { mcp: { servers: { camelrun: {
      type: "remote", url: "https://run.camelai.com/mcp", headers: { Authorization: "Bearer {env:CAMELRUN_API_KEY}" }, timeout: { execution: 600000 },
    } } } });
  });
});

describe("arg parsing", () => {
  it("parses repositories and their credential key", () => {
    assert.deepEqual(parseRepo("Acme/App"), { owner: "Acme", name: "App", url: "https://github.com/Acme/App", slug: "Acme/App" });
    assert.equal(parseRepo("https://github.com/acme/app.git").slug, "acme/app");
    for (const bad of ["acme", "acme/app/x", "https://gitlab.com/a/b", "a b/c", "acme/.."]) assert.throws(() => parseRepo(bad), /owner\/repo/);
    assert.equal(credentialKey(parseRepo("Acme/my.app")), "github-acme-my_app");
    assert.deepEqual(credentialBody(parseRepo("acme/app"), "tok_12345678").allowedHosts, ["github.com", "api.github.com"]);
    assert.match(tokenWarning("ghp_abcdefgh")!, /fine-grained/);
    assert.equal(tokenWarning(PAT), undefined);
  });

  it("parses task ids", () => {
    assert.deepEqual(parseTaskId("run:coder-acme--app:run_abc123"), { kind: "run", agentKey: "coder-acme--app", runId: "run_abc123" });
    assert.deepEqual(parseTaskId(" run:a:b:run_1 "), { kind: "run", agentKey: "a:b", runId: "run_1" });
    assert.equal(formatTaskId("a", "run_1"), "run:a:run_1");
    assert.throws(() => parseTaskId("run_1"), /run:<agentKey>:<runId>/);
    assert.throws(() => parseTaskId("swarm:swm_1"), /not supported/);
  });
});

describe("camelrun install, github connect and task against the stub", () => {
  let stub: StubServer;
  let dir: string;
  before(async () => { stub = await startStub(); dir = mkdtempSync(join(tmpdir(), "camelrun-handoff-")); });
  after(async () => { await stub.close(); rmSync(dir, { recursive: true, force: true }); });

  async function cli(argv: string[], extra: Partial<Io> = {}) {
    const out: string[] = [], err: string[] = [];
    let written = "";
    const io: Io = {
      out: text => out.push(text), err: text => err.push(text), write: text => { written += text; }, tty: false,
      env: { CAMELRUN_API_KEY: stub.key, CAMELRUN_URL: stub.url, CAMELRUN_CONFIG: join(dir, "credentials.json") },
      stdinTty: false, home: join(dir, "home"), ...extra,
    };
    const code = await main(argv, io);
    return { code, out: out.join("\n"), err: err.join("\n"), written, all: out.join("\n") + err.join("\n") + written };
  }

  it("install prints the plan, and --run runs it with the key substituted but never printed", async () => {
    const printed = await cli(["install", "claude"]);
    assert.equal(printed.code, 0, printed.err);
    assert.equal(JSON.parse(printed.out).commands[0], `claude mcp add --transport http --scope user camelrun ${stub.url}/mcp`);
    const human = await cli(["install", "codex"], { tty: true });
    assert.match(human.out, /tool_timeout_sec = 120/);
    assert.match(human.out, /codex mcp login camelrun/);

    const calls: string[][] = [];
    const run = await cli(["install", "claude", "--run", "--with-api-key"], { exec: async (c, a) => { calls.push([c, ...a]); return { code: 0, stdout: "" }; } });
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(calls, [["claude", "mcp", "add", "--transport", "http", "--scope", "user", "camelrun", `${stub.url}/mcp`, "--header", `Authorization: Bearer ${stub.key}`]]);
    assert.ok(!run.all.includes(stub.key), "the key is never printed");
    assert.match(run.err, /\$CAMELRUN_API_KEY/);

    assert.equal((await cli(["install", "vscode"])).code, 1);
    const missing = await cli(["install", "claude", "--run"], { exec: async () => { throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }); } });
    assert.equal(missing.code, 1);
    assert.match(missing.err, /claude is not installed/);
  });

  it("install codex --run adds the server and sets tool_timeout_sec in config.toml", async () => {
    const calls: string[][] = [];
    const exec: Io["exec"] = async (c, a) => { calls.push([c, ...a]); return { code: 0, stdout: "" }; };
    const first = await cli(["install", "codex", "--run"], { exec });
    assert.equal(first.code, 0, first.err);
    assert.deepEqual(calls, [["codex", "mcp", "add", "camelrun", "--url", `${stub.url}/mcp`]]);
    const path = join(dir, "home", ".codex", "config.toml");
    assert.match(readFileSync(path, "utf8"), /\[mcp_servers\.camelrun\]\nurl = ".*\/mcp"\ntool_timeout_sec = 120/);
    // Already there: no second `codex mcp add`, the section is brought up to date.
    writeFileSync(path, '[mcp_servers.camelrun]\nurl = "https://old/mcp"\n');
    const again = await cli(["install", "codex", "--run"], { exec });
    assert.equal(again.code, 0, again.err);
    assert.equal(calls.length, 1);
    assert.equal(readFileSync(path, "utf8"), `[mcp_servers.camelrun]\nurl = "${stub.url}/mcp"\ntool_timeout_sec = 120\n`);
  });

  it("github connect stores a prompted token as a sealed credential and never prints it", async () => {
    const prompts: string[] = [];
    const result = await cli(["github", "connect", "Acme/App"], { stdinTty: true, tty: true, readSecret: async p => { prompts.push(p); return `  ${PAT}\n`; } });
    assert.equal(result.code, 0, result.err);
    assert.match(prompts[0]!, /not shown/);
    const stored = stub.credentials.get("github-acme-app")!;
    assert.equal(stored.value, PAT);
    assert.deepEqual(stored.record.allowedHosts, ["github.com", "api.github.com"]);
    assert.equal(stored.record.envName, "GITHUB_PAT");
    assert.match(result.out, /Stored the GitHub token for Acme\/App as credential github-acme-app/);
    assert.ok(!result.all.includes(PAT), "the token is never printed");
    const rotated = await cli(["github", "connect", "acme/app", "--token-stdin"], { readStdin: async () => "github_pat_rotated_12345678\n" });
    assert.equal(JSON.parse(rotated.out).created, false);
    assert.equal(stub.credentials.get("github-acme-app")!.value, "github_pat_rotated_12345678");
  });

  it("github connect reads gh auth token only with consent", async () => {
    let ghCalls = 0;
    const exec: Io["exec"] = async (c, a, o) => { ghCalls++; assert.deepEqual([c, ...a], ["gh", "auth", "token"]); assert.equal(o?.capture, true); return { code: 0, stdout: "gho_fromghcli12345678\n" }; };
    const refused = await cli(["github", "connect", "acme/gh", "--from-gh"], { stdinTty: true, exec, confirm: async () => false });
    assert.equal(refused.code, 1);
    assert.equal(ghCalls, 0, "gh is not run without consent");
    const noTty = await cli(["github", "connect", "acme/gh", "--from-gh"], { exec });
    assert.equal(noTty.code, 1);
    assert.match(noTty.err, /--yes/);
    assert.equal(ghCalls, 0);
    const agreed = await cli(["github", "connect", "acme/gh", "--from-gh"], { stdinTty: true, exec, confirm: async () => true });
    assert.equal(agreed.code, 0, agreed.err);
    assert.equal(stub.credentials.get("github-acme-gh")!.value, "gho_fromghcli12345678");
    assert.match(agreed.err, /fine-grained/);
    assert.ok(!agreed.all.includes("gho_fromghcli12345678"));
  });

  it("github connect refuses bad input before sending anything", async () => {
    const before = stub.requests.length;
    assert.equal((await cli(["github", "connect", "not-a-repo"])).code, 1);
    assert.match((await cli(["github", "connect", "acme/app"])).err, /--token-stdin/, "no terminal to prompt on");
    assert.match((await cli(["github", "connect", "acme/app", "--token-stdin"], { readStdin: async () => "short" })).err, /does not look like/);
    assert.equal((await cli(["github", "link", "acme/app"])).code, 1);
    assert.equal(stub.requests.length, before);
  });

  it("task start, status, wait, logs, result and cancel", async () => {
    assert.equal((await cli(["agents", "upsert", "worker"])).code, 0);
    const started = await cli(["task", "start", "worker", "fix", "the", "bug", "--budget", "2"]);
    assert.equal(started.code, 0, started.err);
    const task = JSON.parse(started.out) as { taskId: string; runId: string; budgetUsd: number };
    assert.equal(task.taskId, `run:worker:${task.runId}`);
    assert.equal(task.budgetUsd, 2);

    const notYet = await cli(["task", "result", task.taskId]);
    assert.equal(notYet.code, 3, "still running");
    assert.match(notYet.err, /task wait/);

    const waited = await cli(["task", "wait", task.taskId], { tty: true });
    assert.equal(waited.code, 0, waited.err);
    assert.equal(waited.out, "echo: fix the bug");

    const status = JSON.parse((await cli(["task", "status", task.taskId])).out) as { status: string; done: boolean };
    assert.deepEqual([status.status, status.done], ["completed", true]);
    const result = JSON.parse((await cli(["task", "result", task.taskId])).out) as { text: string };
    assert.equal(result.text, "echo: fix the bug");

    const logs = await cli(["task", "logs", task.taskId], { tty: true });
    assert.equal(logs.written, "echo: fix the bug\n");
    assert.match(logs.err, /\[run_completed\]/);
    const ndjson = (await cli(["task", "logs", task.taskId, "--after", "2"])).out.split("\n").map(l => JSON.parse(l) as { seq: number });
    assert.ok(ndjson.length > 0 && ndjson.every(e => e.seq > 2));

    const second = JSON.parse((await cli(["task", "start", "worker", "go"])).out) as { taskId: string; budgetUsd: number };
    assert.equal(second.budgetUsd, 1, "default budget");
    const followed = await cli(["task", "logs", "-f", second.taskId], { tty: true });
    assert.equal(followed.code, 0, followed.err);
    assert.equal(followed.written, "echo: go\n");

    const third = JSON.parse((await cli(["task", "start", "worker", "slow"])).out) as { taskId: string };
    const cancelled = JSON.parse((await cli(["task", "cancel", third.taskId])).out) as { status: string };
    assert.equal(cancelled.status, "cancelled");
    const again = await cli(["task", "cancel", third.taskId], { tty: true });
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /already finished: cancelled/);
    assert.equal((await cli(["task", "wait", third.taskId])).code, 1, "a cancelled task exits 1");

    const runs = stub.requests.filter(r => r.method === "POST" && /^\/v2\/agents\/[^/]+\/runs$/.test(r.path));
    assert.equal(runs.length, 3, "one run per task start, nothing else");
  });

  it("task refuses bad usage", async () => {
    assert.equal((await cli(["task"])).code, 1);
    assert.match((await cli(["task", "status", "run_123"])).err, /run:<agentKey>:<runId>/);
    assert.match((await cli(["task", "status", "swarm:swm_1"])).err, /not supported/);
    assert.match((await cli(["task", "start", "worker", "x", "--budget", "0"])).err, /--budget/);
    assert.equal((await cli(["task", "wait", "run:worker:run_1", "--timeout", "-1"])).code, 1);
    assert.match((await cli(["task", "status", "run:nobody:run_1"])).err, /404/);
  });
});

describe("help", () => {
  it("lists the handoff commands", async () => {
    const out: string[] = [];
    await main(["--help"], { out: t => out.push(t), err: () => {}, write: () => {}, tty: false, env: {} });
    for (const word of ["install <claude|codex|opencode>", "github connect", "task start", "task wait", "logs <task> [-f]"]) assert.ok(out.join("\n").includes(word), word);
  });
});

