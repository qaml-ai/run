import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { AgentEvent, RunRecord } from "@camelai/run";
import { errorHint, main, secretReader, type Io } from "../src/cli.ts";
import { credentialBody, credentialKey, parseRepo, tokenWarning } from "../src/github.ts";
import { codexBlock, hasCodexSection, installPlan, mergeCodexConfig, shellLine } from "../src/install.ts";
import { WAIT_CHUNK_MS, followRun, formatTaskId, parseTaskId, type FollowHandle } from "../src/task.ts";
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
    // A header spaced, quoted or commented is the same table: never a second one (invalid TOML).
    for (const header of ['[ mcp_servers.camelrun ]', '[mcp_servers."camelrun"]', "[mcp_servers.'camelrun'] # mine"]) {
      const config = `${header}\nurl = "https://old/mcp"\n`;
      assert.ok(hasCodexSection(config), header);
      assert.equal(mergeCodexConfig(config, "https://x/mcp", false), `${header}\nurl = "https://x/mcp"\ntool_timeout_sec = 120\n`);
    }
    assert.ok(!hasCodexSection("[mcp_servers.camelrun2]\n"));
  });

  it("opencode: mcp add for OAuth; the API-key variant is a config block with {env:…} and OAuth off", () => {
    const oauth = installPlan("opencode", { baseUrl: "https://run.camelai.com", home: "/h" });
    assert.deepEqual(oauth.commands, [["opencode", "mcp", "add", "camelrun", "--global", "--url", "https://run.camelai.com/mcp"]]);
    assert.equal(oauth.config, undefined, "no manual config step for OAuth");
    assert.match(oauth.next[0]!, /opencode mcp auth camelrun/);
    const key = installPlan("opencode", { baseUrl: "https://run.camelai.com", home: "/h", apiKey: true });
    assert.deepEqual(key.commands, []);
    assert.equal(key.config!.path, "/h/.config/opencode/opencode.jsonc");
    assert.deepEqual(JSON.parse(key.config!.text), { mcp: { servers: { camelrun: {
      type: "remote", url: "https://run.camelai.com/mcp", headers: { Authorization: "Bearer {env:CAMELRUN_API_KEY}" }, oauth: false,
    } } } });
  });
});

describe("arg parsing", () => {
  it("parses repositories and their credential key", () => {
    assert.deepEqual(parseRepo("Acme/App"), { owner: "Acme", name: "App", url: "https://github.com/Acme/App", slug: "Acme/App" });
    assert.equal(parseRepo("https://github.com/acme/app.git").slug, "acme/app");
    assert.equal(parseRepo("https://github.com/acme/app.git/").slug, "acme/app");
    for (const bad of ["acme", "acme/app/x", "https://gitlab.com/a/b", "a b/c", "acme/.."]) assert.throws(() => parseRepo(bad), /owner\/repo/);
    // A mistaken argument may hold a token: the error never repeats it.
    assert.throws(() => parseRepo("https://x:ghp_secret123@github.com/a/b"), (e: Error) => !e.message.includes("ghp_secret123"));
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
    assert.equal(again.out, `${third.taskId}: cancelled`, "cancelling twice answers the cancelled run");
    const done = await cli(["task", "cancel", task.taskId], { tty: true });
    assert.equal(done.code, 0, done.err);
    assert.match(done.out, /already finished: completed/, "a 409 on a finished task is not an error");
    assert.equal((await cli(["task", "wait", third.taskId])).code, 1, "a cancelled task exits 1");

    const runs = stub.requests.filter(r => r.method === "POST" && /^\/v2\/agents\/[^/]+\/runs$/.test(r.path));
    assert.equal(runs.length, 3, "one run per task start, nothing else");
    assert.deepEqual([runs[0]!.body!.spendLimitUsd, runs[0]!.body!.admission, runs[1]!.body!.spendLimitUsd], [2, "queue", 1]);
  });

  it("task logs -f resumes a dropped stream from the last seq, printing nothing twice", async () => {
    const started = JSON.parse((await cli(["task", "start", "worker", "[drop] go"])).out) as { taskId: string };
    const followed = await cli(["task", "logs", "-f", started.taskId], { tty: true });
    assert.equal(followed.code, 1, followed.err);
    assert.equal(followed.written, "partial more\n");
    assert.match(followed.err, /\[run_failed\]/);
    const streams = stub.requests.filter(r => r.path.endsWith("/events") && r.search.includes("runId="));
    assert.match(streams.at(-1)!.search, /after=[1-9]/, "the second connection starts after the last seq");
  });

  it("a task waiting on a person: wait, result and logs exit 2 and show input_required", async () => {
    const started = JSON.parse((await cli(["task", "start", "worker", "[input] deploy"])).out) as { taskId: string };
    const waited = await cli(["task", "wait", started.taskId], { tty: true });
    assert.equal(waited.code, 2, waited.err);
    assert.match(waited.out, /waits on a person/);
    assert.equal((await cli(["task", "result", started.taskId])).code, 2);
    const logs = await cli(["task", "logs", started.taskId], { tty: true });
    assert.match(logs.err, /\[input_required\]/);
    const followed = await cli(["task", "logs", "-f", started.taskId], { tty: true });
    assert.equal(followed.code, 2);
  });

  it("task wait --timeout exits 3 with the task's state", async () => {
    const started = JSON.parse((await cli(["task", "start", "worker", "later"])).out) as { taskId: string };
    const waited = await cli(["task", "wait", started.taskId, "--timeout", "0"]);
    assert.equal(waited.code, 3, waited.err);
    assert.deepEqual([JSON.parse(waited.out).status, JSON.parse(waited.out).done], ["running", false]);
    assert.match(waited.err, /still running after 0 s/);
  });

  it("API errors come with what to do (401, 402, 403, 429 with Retry-After)", async () => {
    const unauthorized = await cli(["task", "status", "run:worker:run_1", "--api-key", "cr_live_wrong"]);
    assert.match(unauthorized.err, /401[\s\S]*camelrun login/);
    const capped = await cli(["task", "start", "worker", "[402] go"]);
    assert.equal(capped.code, 1);
    assert.match(capped.err, /402 monthly_cap_exceeded[\s\S]*monthly spend cap/);
    const busy = await cli(["task", "start", "worker", "[429] go"]);
    assert.match(busy.err, /429 concurrency_limit_exceeded[\s\S]*busy-agents limit/);
    const forbidden = await cli(["github", "connect", "acme/forbidden", "--token-stdin"], { readStdin: async () => PAT });
    assert.equal(forbidden.code, 1);
    assert.match(forbidden.err, /team admin.s API key \(credential:write\)[\s\S]*\(403 forbidden\)/);
    const limited = await cli(["github", "connect", "acme/ratelimited", "--token-stdin"], { readStdin: async () => PAT });
    assert.match(limited.err, /Too many requests\. Try again in 7 s\. \(429 rate_limited\)/);
    assert.ok(![forbidden, limited].some(r => r.all.includes(PAT)));
    assert.match(errorHint(402, "insufficient_credits")!, /camelrun whoami/);
    assert.match(errorHint(429, "admission_queue_full")!, /queue is full/);
    assert.equal(errorHint(404, "agent_not_found"), undefined);
  });

  it("forwards numeric and disabled limits through the SDK", async () => {
    const result = await cli(["run", "worker", "go", "--spend-limit", "none", "--max-output-tokens", "123",
      "--max-turn-output-tokens", "unlimited", "--stream-idle-timeout", "10", "--max-turn-duration", "20",
      "--max-identical-tool-calls", "3"]);
    assert.equal(result.code, 0, result.err);
    const body = stub.requests.findLast(r => r.method === "POST" && r.path.endsWith("/runs"))!.body!;
    assert.deepEqual([body.spendLimitUsd, body.maxOutputTokens, body.maxTurnOutputTokens,
      body.streamIdleTimeoutSeconds, body.maxTurnDurationSeconds, body.maxIdenticalToolCalls], [null, 123, null, 10, 20, 3]);
    assert.equal((await cli(["run", "worker", "go", "--max-identical-tool-calls", "1"])).code, 1);
  });

  it("task refuses bad usage", async () => {
    for (const bad of [["--budget", "Infinity"], ["--budget", ""], ["--budget=-1"], ["--spend-limit", "Infinity"], ["--spend-limit", ""]]) {
      const result = await cli(["task", "start", "worker", "x", ...bad]);
      assert.equal(result.code, 1, bad.join(" "));
      assert.match(result.err, /takes a number of USD/);
    }
    for (const bad of ["", "Infinity", "-1"]) assert.match((await cli(["task", "wait", "run:worker:run_1", `--timeout=${bad}`])).err, /--timeout takes/);
    assert.match((await cli(["task", "logs", "run:worker:run_1", "--after", ""])).err, /--after takes a whole number/);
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


describe("followRun", () => {
  const run = (status: string) => ({ id: "run_1", status }) as unknown as RunRecord;
  const ev = (seq: number, type: string, extra: Record<string, unknown> = {}) => ({ seq, type, runId: "run_1", ...extra }) as AgentEvent;

  /** A handle whose streams are scripted: each entry is the events of one connection, or an error it ends with. */
  function fake(streams: (AgentEvent[] | { events: AgentEvent[]; error: Error })[], statuses: string[]) {
    const calls = { streams: [] as number[], getRun: 0, events: 0 };
    const handle: FollowHandle = {
      eventStream: (async function* (options?: { after?: number }) {
        calls.streams.push(options?.after ?? 0);
        const next = streams.shift() ?? [];
        const list = Array.isArray(next) ? next : next.events;
        for (const e of list) yield e;
        if (!Array.isArray(next)) throw next.error;
      }) as FollowHandle["eventStream"],
      events: (async () => { calls.events++; return []; }) as FollowHandle["events"],
      getRun: (async () => run(statuses[Math.min(calls.getRun++, statuses.length - 1)]!)) as FollowHandle["getRun"],
    };
    return { handle, calls };
  }
  const clock = () => { let t = 1_000_000; return { now: () => t, sleep: async (ms: number) => { t += ms; } }; };

  it("waits in chunks of at most 45 s", () => assert.equal(WAIT_CHUNK_MS, 45_000));

  it("skips events at or before the cursor and of other runs, and resumes after a dropped socket", async () => {
    const terminated = Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } });
    const { handle, calls } = fake([
      { events: [ev(1, "run_started"), ev(2, "text_delta", { delta: "a" })], error: terminated },
      [ev(2, "text_delta", { delta: "a" }), ev(3, "text_delta", { delta: "x", runId: "run_other" }), ev(4, "text_delta", { delta: "b" }), ev(5, "run_completed")],
    ], ["running", "completed"]);
    const seen: number[] = [];
    const result = await followRun(handle, "run_1", { onEvent: e => seen.push(e.seq), ...clock() });
    assert.deepEqual(seen, [1, 2, 4, 5]);
    assert.deepEqual(calls.streams, [0, 2], "the reconnect starts after seq 2");
    assert.equal(result.run.status, "completed");
    assert.equal(result.cursor, 5);
  });

  it("gives up after repeated transport failures, and never retries an API error", async () => {
    const drop = () => ({ events: [], error: new TypeError("terminated") });
    const { handle } = fake([drop(), drop(), drop(), drop(), drop()], ["running"]);
    await assert.rejects(followRun(handle, "run_1", clock()), /terminated/);
    const apiError = Object.assign(new Error("Agent not found"), { status: 404 });
    const { handle: h2, calls } = fake([{ events: [], error: apiError }], ["running"]);
    await assert.rejects(followRun(h2, "run_1", clock()), /Agent not found/);
    assert.equal(calls.streams.length, 1);
  });

  it("after the terminal event, re-reads a lagging run instead of opening another stream", async () => {
    const { handle, calls } = fake([[ev(1, "input_required")]], ["running", "running", "input_required"]);
    const result = await followRun(handle, "run_1", clock());
    assert.equal(result.run.status, "input_required");
    assert.equal(calls.streams.length, 1, "input_required ends the stream; no second connection");
    assert.equal(calls.getRun, 3);
  });

  it("stops at the deadline without sleeping past it", async () => {
    const c = clock();
    const start = c.now();
    const { handle } = fake([], ["running"]);
    const result = await followRun(handle, "run_1", { deadline: start + 2_500, ...c });
    assert.equal(result.timedOut, true);
    assert.equal(c.now(), start + 2_500);
  });
});

describe("hidden token prompt", () => {
  it("drops escape sequences and bracketed-paste markers, handles backspace, Enter and Ctrl-C", () => {
    const read = secretReader();
    assert.deepEqual(read("\u001b[200~github_pat_x\u001b[201~"), { value: "github_pat_x", done: false, cancelled: false });
    assert.deepEqual(read("y\u007f\u001b[Dz\u001bOA\r"), { value: "github_pat_xz", done: true, cancelled: false });
    assert.equal(secretReader()("ab\u0003").cancelled, true);
    assert.equal(secretReader()("abc\u0004").done, true);
  });
});
