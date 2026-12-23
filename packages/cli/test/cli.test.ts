import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { main, type Io } from "../src/cli.ts";
import { startStub, type StubServer } from "../../../v2/sdk/test/stub-server.mjs";

describe("camelrun against the v2 API stub", () => {
  let stub: StubServer;
  let dir: string;
  before(async () => { stub = await startStub(); dir = mkdtempSync(join(tmpdir(), "camelrun-cli-")); });
  after(async () => { await stub.close(); rmSync(dir, { recursive: true, force: true }); });

  async function cli(argv: string[], { tty = false } = {}) {
    const out: string[] = [], err: string[] = [], previews: string[] = [];
    let written = "";
    const io: Io = {
      out: text => out.push(text), err: text => err.push(text), write: text => { written += text; }, tty,
      preview: text => previews.push(text),
      env: { CAMELRUN_API_KEY: stub.key, CAMELRUN_URL: stub.url, CAMELRUN_CONFIG: join(dir, "credentials.json") },
    };
    const code = await main(argv, io);
    return { code, out: out.join("\n"), err: err.join("\n"), written, previews };
  }

  it("prints help and its version", async () => {
    assert.match((await cli(["--help"])).out, /camelrun: manage agents on camelRun v2/);
    assert.match((await cli(["--version"])).out, /^2\.\d+\.\d+/);
  });

  it("logs in with a key it checks, and whoami reads the account", async () => {
    const login = await cli(["login", "--api-key", stub.key, "--url", stub.url]);
    assert.equal(login.code, 0, login.err);
    assert.equal(JSON.parse(login.out).tenantId, "tnt_stub");
    const me = await cli(["whoami"], { tty: true });
    assert.match(me.out, /Stub tenant \(tenant tnt_stub\)/);
    assert.equal((await cli(["login", "--api-key", "cr_live_wrong", "--url", stub.url])).code, 1);
  });

  it("lists models", async () => {
    const available = JSON.parse((await cli(["models"])).out) as { id: string }[];
    const all = JSON.parse((await cli(["models", "--all"])).out) as { id: string }[];
    assert.ok(all.length > available.length);
    assert.ok(!available.some(m => m.id === "openai/gpt-5-nano"));
    assert.match((await cli(["models", "--all"], { tty: true })).out, /openai\/gpt-5-nano +openai +model_retired +2026-12-11 +openai\/gpt-6-luna/);
  });

  it("sends custom sandbox sizes intact and only on agent upsert", async () => {
    const sandbox = { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 }, prewarm: "never" };
    const result = await cli(["agents", "upsert", "large", "--sandbox", JSON.stringify(sandbox)]);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(stub.requests.at(-1)?.body, { sandbox });
    const before = stub.requests.length;
    assert.equal((await cli(["agents", "upsert", "large", "--sandbox", "{"])).code, 1);
    assert.equal((await cli(["agents", "get", "large", "--sandbox", "{}"])).code, 1);
    assert.equal(stub.requests.length, before);
    assert.match((await cli(["--help"])).out, /instanceType/);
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

    const list = await cli(["agents", "list"], { tty: true });
    assert.match(list.out, /cli-agent/);
  });

  it("attaches --traceparent only to the initial submission for runs, streams and tasks", async () => {
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const index = stub.requests.length;
    const upsert = await cli(["agents", "upsert", "traced", "--prompt", "initial", "--traceparent", traceparent]);
    assert.equal(upsert.code, 0);
    assert.equal(stub.requests[index].body?.prompt, "initial");
    for (const args of [["run"], ["run", "--no-wait"], ["run", "--steer"], ["stream"], ["task", "start"]]) {
      const result = await cli([...args, "traced", "hello", "--traceparent", traceparent]);
      assert.equal(result.code, 0, result.err);
    }
    const requests = stub.requests.slice(index);
    assert.equal(requests.filter(r => r.traceparent).length, 6);
    for (const r of requests) {
      assert.equal(r.traceparent, r.method === "GET" ? undefined : traceparent);
      assert.equal(r.body?.traceparent, undefined);
    }
    assert.equal((await cli(["history", "traced", "--traceparent", traceparent])).code, 1);
  });

  it("stream and task logs replace provisional text across an SSE reconnect", async () => {
    await cli(["agents", "upsert", "reset-agent"]);
    const { taskId } = JSON.parse((await cli(["task", "start", "reset-agent", "[reset]"])).out);
    for (const args of [["stream", "reset-agent", "[reset]"], ["task", "logs", "-f", taskId]]) {
      const result = await cli(args, { tty: true });
      assert.equal(result.code, 0, result.err);
      assert.deepEqual(result.previews, ["partial", "", "kept draft", "kept ", "kept reply", ""]);
      assert.equal(result.written, "kept reply\n");
    }
    const replay = await cli(["task", "logs", taskId], { tty: true });
    assert.equal(replay.written, "kept reply\n");
    const json = await cli(["task", "logs", taskId]);
    assert.deepEqual(json.previews, []);
    assert.deepEqual(json.out.split("\n").map(line => JSON.parse(line))
      .filter(event => event.type === "text_reset").map(event => event.data.text), ["", "kept "]);
  });

  it("manages API keys", async () => {
    const created = JSON.parse((await cli(["keys", "create", "--name", "ci"])).out) as { id: string; apiKey: string };
    assert.ok(created.apiKey.startsWith("cr_live_"));
    assert.match((await cli(["keys", "list"], { tty: true })).out, new RegExp(created.id));
    assert.equal((await cli(["keys", "delete", created.id])).code, 1);
    assert.equal((await cli(["keys", "delete", created.id, "--yes"])).code, 0);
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
