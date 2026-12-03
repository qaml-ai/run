import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runCli, type Io } from "../src/cli.ts";
import { startStub, type StubServer } from "../../../v2/sdk/test/stub-server.mjs";

describe("camelrun against the v2 API stub", () => {
  let stub: StubServer;
  let dir: string;
  before(async () => { stub = await startStub(); dir = mkdtempSync(join(tmpdir(), "camelrun-cli-")); });
  after(async () => { await stub.close(); rmSync(dir, { recursive: true, force: true }); });

  async function cli(argv: string[], { tty = false, env = {} }: { tty?: boolean; env?: NodeJS.ProcessEnv } = {}) {
    const out: string[] = [], err: string[] = [];
    let written = "";
    const io: Io = {
      out: text => out.push(text), err: text => err.push(text), write: text => { written += text; }, tty,
      env: { CAMELRUN_API_KEY: stub.key, CAMELRUN_URL: stub.url, CAMELRUN_CONFIG: join(dir, "credentials.json"), ...env },
    };
    const code = await runCli(argv, io);
    return { code, out: out.join("\n"), err: err.join("\n"), written };
  }

  it("prints help and its version", async () => {
    for (const args of [[], ["help"], ["--help"], ["-h"], ["agents", "upsert", "--help"]]) {
      const help = await cli(args);
      assert.equal(help.code, 0, help.err);
      assert.match(help.out, /usage/i);
    }
    assert.match((await cli(["--help"])).out, /camelrun: manage agents on camelRun v2/);
    const version = await cli(["--version"]);
    assert.equal(version.code, 0, version.err);
    assert.match(version.out, /^2\.\d+\.\d+/);
    assert.equal((await cli(["-v"])).out, version.out);
    assert.equal((await cli(["--help", "--version"])).out, version.out);
  });

  it("reports usage errors on stderr with exit 1", async () => {
    for (const [args, message] of [
      [["run", "cli-agent"], /prompt/i],
      [["whoami", "--not-a-flag"], /not-a-flag/],
      [["unknown-command"], /unknown-command/],
    ] as const) {
      const result = await cli([...args]);
      assert.equal(result.code, 1);
      assert.equal(result.out, "");
      assert.match(result.err, message);
    }
  });

  it("logs in with a key it checks, and whoami reads the account", async () => {
    const login = await cli(["login", "--api-key", stub.key, "--url", stub.url]);
    assert.equal(login.code, 0, login.err);
    assert.equal(JSON.parse(login.out).tenantId, "tnt_stub");
    const env = { CAMELRUN_API_KEY: undefined, CAMELRUN_URL: undefined };
    const me = await cli(["whoami"], { tty: true, env });
    assert.match(me.out, /Stub tenant \(tenant tnt_stub\)/);
    const bad = await cli(["login", "--api-key", "cr_live_wrong", "--url", stub.url]);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /401 unauthorized/);
    assert.match(bad.err, /Check your API key: camelrun login/);
    assert.deepEqual(JSON.parse((await cli(["logout"])).out), { loggedOut: true });
    assert.match((await cli(["whoami"], { env })).err, /No API key/);
  });

  it("accepts global flags before the command and after a subcommand", async () => {
    const result = await cli([`--url=${stub.url}`, "agents", "list", "--api-key", stub.key, "--json"], {
      tty: true, env: { CAMELRUN_API_KEY: "cr_live_wrong", CAMELRUN_URL: undefined },
    });
    assert.equal(result.code, 0, result.err);
    assert.ok(Array.isArray(JSON.parse(result.out)));
  });

  it("lists models", async () => {
    const available = JSON.parse((await cli(["models"])).out) as { id: string }[];
    const all = JSON.parse((await cli(["models", "--all"])).out) as { id: string }[];
    assert.ok(all.length > available.length);
    const filtered = await cli(["models", "--all", "--provider=anthropic"]);
    assert.equal(filtered.code, 0, filtered.err);
    const models: { id: string }[] = JSON.parse(filtered.out);
    assert.deepEqual(models.map(model => model.id), ["anthropic/claude-stub"]);
  });

  it("upserts, runs, streams and reads history", async () => {
    const config = join(dir, "agent.json");
    writeFileSync(config, JSON.stringify({ instructions: "Be concise.", builtins: ["web_fetch"] }));
    const upsert = await cli(["agents", "upsert", "cli-agent", "--config", config, "--model", "openrouter/meta/muse-ember"]);
    assert.equal(upsert.code, 0, upsert.err);
    assert.equal(JSON.parse(upsert.out).key, "cli-agent");

    const run = await cli(["run", "cli-agent", "hello", "there"], { tty: true });
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, "echo: hello there");

    const stream = await cli(["stream", "cli-agent", "go"], { tty: true });
    assert.equal(stream.code, 0, stream.err);
    assert.equal(stream.written, "echo: go\n");

    const ndjson = await cli(["stream", "cli-agent", "json"]);
    const lines = ndjson.out.split("\n").map(line => JSON.parse(line) as { type: string });
    assert.equal(lines.at(-1)!.type, "run");
    assert.ok(lines.some(line => line.type === "run_completed"));

    // #1449: the first event stream closes cleanly mid-run; the CLI follows the run to its failure and exits 1.
    const dropped = await cli(["stream", "cli-agent", "[drop]", "go"], { tty: true });
    assert.equal(dropped.code, 1, dropped.err);
    assert.equal(dropped.written, "partial more\n");
    assert.match(dropped.err, /failed: boom/);

    const history = await cli(["history", "cli-agent"], { tty: true });
    assert.match(history.out, /#1 user: hello there/);
    assert.match(history.out, /assistant: echo: json/);
    const page = await cli(["history", "cli-agent", "--limit", "1", "--after", "1"], { tty: true });
    assert.equal(page.code, 0, page.err);
    assert.equal(page.out, "#2 assistant: echo: hello there");

    const list = await cli(["agents", "list"], { tty: true });
    assert.match(list.out, /cli-agent/);
  });

  it("forwards run options and returns exit 2 when a person is needed", async () => {
    let request: unknown;
    const server = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && req.url === "/v2/agents/waiting") {
        res.end(JSON.stringify({ id: "agt_waiting", key: "waiting" }));
      } else if (req.method === "POST" && req.url === "/v2/agents/agt_waiting/runs") {
        let body = "";
        for await (const chunk of req) body += chunk;
        request = JSON.parse(body);
        res.end(JSON.stringify({ id: "run_waiting", status: "input_required", inputs: [] }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { message: "Unexpected test request" } }));
      }
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const env = { CAMELRUN_URL: `http://127.0.0.1:${address.port}` };
      const result = await cli(["--max-steps", "9", "run", "waiting", "--idempotency-key=cli", "--max-steps", "3", "--spend-limit", "0.25", "--", "--literal", "prompt"], {
        tty: true, env,
      });
      assert.equal(result.code, 2, result.err);
      assert.match(result.out, /Run run_waiting waits on a person/);
      assert.deepEqual(request, { prompt: "--literal prompt", idempotencyKey: "cli", wait: true, maxSteps: 3, spendLimitUsd: 0.25 });
      assert.equal((await cli(["run", "waiting", "go", "--no-wait"], { env })).code, 2);
      assert.deepEqual(request, { prompt: "go", wait: false });
      assert.equal((await cli(["run", "waiting", "--steer", "yes"], { env })).code, 2);
      assert.deepEqual(request, { prompt: "yes", whileRunning: "steer" });
    } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
  });

  it("manages API keys", async () => {
    const created = JSON.parse((await cli(["keys", "create", "--name", "ci"])).out) as { id: string; apiKey: string; name: string };
    assert.ok(created.apiKey.startsWith("cr_live_"));
    assert.equal(created.name, "ci");
    assert.match((await cli(["keys", "list"], { tty: true })).out, new RegExp(created.id));
    assert.equal((await cli(["keys", "delete", created.id])).code, 1);
    assert.equal((await cli(["keys", "delete", created.id, "--yes=true"])).code, 1);
    assert.equal((await cli(["keys", "delete", created.id, "-y"])).code, 0);
  });

  it("refuses to delete without --yes, then deletes", async () => {
    assert.equal((await cli(["agents", "delete", "cli-agent"])).code, 1);
    assert.equal((await cli(["agents", "delete", "cli-agent", "--yes"])).code, 0);
    const missing = await cli(["agents", "get", "cli-agent"]);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /404 agent_not_found/);
  });

  it("points camelrun mcp at the hosted server", async () => {
    const result = await cli(["mcp"]);
    assert.equal(result.code, 1);
    assert.match(result.err, /https:\/\/run\.camelai\.com\/mcp/);
  });
});
