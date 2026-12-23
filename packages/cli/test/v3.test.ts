import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { main } from "../src/cli.ts";

describe("camelrun v3", () => {
  const agentId = "agent_" + "b".repeat(32);
  const queue = { key: "admission:queued", id: "iss_" + crypto.randomUUID(), state: "open" };
  const slots = {
    buckets: [{
      start: 0, end: 60_000, agentId, peakAt: 5_000, running: 2, queued: 3,
      queuedByCause: { concurrency: 1, rate_limit: 2 }, limit: 2, limitScope: "tenant", atLimitMs: 55_000, transitions: 5,
    }],
    scope: { groupBy: "agent" }, coverage: { truncated: false }, nextCursor: null,
  };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v3/sessions/echo") {
      res.writeHead(401).end(JSON.stringify({ error: { code: "invalid_stub", message: req.headers.authorization } }));
    } else if (req.headers.authorization !== "Bearer stub") {
      res.writeHead(401).end();
    } else if (req.url === "/v3/models?include=unavailable") {
      res.end(JSON.stringify({ models: [
        { id: "openai/gpt-5-nano", available: false, unavailableReason: "model_retired", retiredOn: "2026-12-11", replacement: "openai/gpt-6-luna" },
      ], nextCursor: null }));
    } else if (pathname === "/v3/replays/evr_1" && req.method === "GET") {
      res.end(JSON.stringify({ ...Object.fromEntries(searchParams), nextCursor: searchParams.has("resultsCursor") ? null : "a/b+" }));
    } else if (req.url === "/v3/issues?category=queued") {
      res.end(JSON.stringify({ issues: [queue], nextCursor: null }));
    } else if (pathname === "/v3/issues/" + queue.id) {
      res.end(JSON.stringify({ ...queue, ...(req.method === "PATCH" && JSON.parse(text)) }));
    } else if (req.method === "GET" && pathname === "/v3/slots/history") {
      const page = !searchParams.size ? { ...slots, buckets: [], coverage: { truncated: true } }
        : searchParams.has("agent") || searchParams.has("cursor") ? slots
        : { ...slots, coverage: { truncated: true }, nextCursor: agentId };
      res.end(JSON.stringify({ ...page, scope: { ...page.scope, filters: Object.fromEntries(searchParams) } }));
    } else if (req.url === "/v3/webhooks" && req.method === "POST") {
      res.end(JSON.stringify({ id: "hook", secret: "omitted" }));
    } else if (req.url === "/v3/sessions/missing") {
      res.writeHead(404).end(JSON.stringify({ error: { code: "session_not_found", message: "Missing session" } }));
    } else {
      res.end(JSON.stringify({
        path: req.url, method: req.method, body: text && JSON.parse(text),
        key: req.headers["idempotency-key"], traceparent: req.headers.traceparent, sessionToken: "omitted",
      }));
    }
  });
  before(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });
  after(() => { server.close(); });

  async function invoke(tty: boolean, ...args: string[]) {
    const { port } = server.address() as AddressInfo;
    const env = { CAMELRUN_API_KEY: "stub", CAMELRUN_URL: `http://127.0.0.1:${port}`, CAMELRUN_CONFIG: "/dev/null" };
    let out = "", err = "";
    const code = await main(["v3", ...args], {
      env, tty, out: s => { out += s; }, err: s => { err += s; }, write: () => {},
    });
    return { code, out, err };
  }
  const cli = (...args: string[]) => invoke(true, ...args);

  async function json(...args: string[]) {
    const { code, out, err } = await cli(...args);
    assert.equal(code, 0, err);
    return JSON.parse(out);
  }

  it("sends --traceparent as a header on requests that can start a run", async () => {
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    for (const args of [
      ["sessions", "create", "--prompt", "Hi", "--idempotency-key", "hello"],
      ["sessions", "message", "ticket", "Hi"], ["sessions", "run", "ticket", "Hi"],
      ["sessions", "answer", "ticket", "input_1", "--answer", '{"result":"done"}'],
    ]) {
      const result = await json(...args, "--traceparent", traceparent, "--json");
      assert.equal(result.traceparent, traceparent);
      assert.ok(!("traceparent" in result.body));
      assert.ok(!result.path.includes("traceparent"));
      if (args[1] === "create") assert.equal(result.key, "hello");
      if (args[1] === "answer") assert.deepEqual(result.body, { answer: { result: "done" } });
    }
    assert.equal((await cli("sessions", "get", "ticket", "--traceparent", traceparent)).code, 1);
  });

  it("starts, pages and cancels a replay using the returned eval ID", async () => {
    const started = await json("sessions", "replay", "help", "run_1", "--turn", "1", "--budget", '{"maxSpendUsd":1}', "--json");
    assert.deepEqual(started, { path: "/v3/sessions/help/runs/run_1/replay", method: "POST", body: { turn: 1, budget: { maxSpendUsd: 1 } } });
    assert.deepEqual(await json("replays", "get", "evr_1", "--results-limit", "1", "--all", "--json"), [
      { resultsLimit: "1", nextCursor: "a/b+" }, { resultsLimit: "1", resultsCursor: "a/b+", nextCursor: null },
    ]);
    const cancelled = await json("replays", "cancel", "evr_1", "--json");
    assert.equal(cancelled.method, "POST");
    assert.equal(cancelled.path, "/v3/replays/evr_1/cancel");
  });

  it("uploads local files by basename in one request", async () => {
    const paths = [import.meta.filename, new URL("../package.json", import.meta.url).pathname];
    assert.deepEqual(await json("sessions", "upload", "ticket", ...paths, "--json"), {
      path: "/v3/sessions/ticket/files", method: "POST", body: { files: [
        { name: "v3.test.ts", base64: readFileSync(paths[0]!, "base64") },
        { name: "package.json", contentType: "application/json", base64: readFileSync(paths[1]!, "base64") },
      ] },
    });
    assert.match((await cli("sessions", "upload", "ticket")).err, /file paths/);
    assert.match((await cli("sessions", "upload", "ticket", ".")).err, /regular file/);
  });

  it("sends session workflow commands and preserves explicit null and false", async () => {
    const send = (...args: string[]) => json("workflows", ...args, "--json");
    const path = "/v3/sessions/work/workflows";
    const start = await send("start", "work", "--code", "return input", "--input", "false", "--no-wait");
    assert.equal(start.method, "POST");
    assert.equal(start.path, path);
    assert.deepEqual(start.body, { code: "return input", input: false, wait: false });
    const nullable = await send("start", "work", "--description", "null", "--spend-limit-usd", "null");
    assert.deepEqual(nullable.body, { description: null, spendLimitUsd: null });
    assert.equal((await send("list", "work", "--cursor", "wf_2")).path, path + "?cursor=wf_2");
    const page = await send("list", "work", "--limit", "2", "--status", "idle");
    assert.equal(page.path, path + "?limit=2&status=idle");
    assert.equal((await send("get", "work", "wf_1")).path, path + "/wf_1");
    for (const budgetUsd of [null, 1.5]) {
      const resume = await send("resume", "work", "wf_1", "--budget-usd", String(budgetUsd));
      assert.equal(resume.path, path + "/wf_1/resume");
      assert.deepEqual(resume.body, { budgetUsd });
    }
    assert.equal((await send("cancel", "work", "wf_1")).path, path + "/wf_1/cancel");
    assert.equal((await send("get-entry", "workflow:work:wf_1", "--cursor", "0")).path,
      "/v3/workflows/workflow%3Awork%3Awf_1?cursor=0");
  });

  it("configures AWS credentials by role and requires confirmation for writes", async () => {
    const awsRoleArn = "arn:aws:iam::123456789012:role/Monitor";
    const allowedHosts = ["cloudtrail.us-east-1.amazonaws.com", "monitoring.us-east-1.amazonaws.com"];
    const args = ["credentials", "put", "monitor", "--aws-role-arn", awsRoleArn, "--allowed-hosts", allowedHosts.join(","), "--env-name", "AWS_ACCESS_KEY_ID"];
    assert.match((await cli(...args)).err, /--yes/);
    assert.match((await cli(...args, "--data", '{"value":"invalid"}', "--yes")).err, /do not accept value/);
    const path = "/v3/credentials/monitor";
    assert.deepEqual(await json(...args, "--yes", "--json"), {
      path, method: "PUT", body: { awsRoleArn, allowedHosts, envName: "AWS_ACCESS_KEY_ID" },
    });
    assert.equal((await json("credentials", "get", "monitor")).path, path);
    assert.match((await cli("credentials", "delete", "monitor")).err, /--yes/);
    assert.equal((await json("credentials", "delete", "monitor", "--yes")).method, "DELETE");
  });

  it("passes model selectors and encodes a complete model ID", async () => {
    const list = await json("models", "list", "--key-scope", "work", "--no-available", "--no-detail", "--json");
    const url = new URL(list.path, "http://localhost");
    assert.equal(url.pathname, "/v3/models");
    assert.deepEqual(Object.fromEntries(url.searchParams), { keyScope: "work", available: "false", detail: "false" });
    assert.equal((await json("models", "get", "openrouter/org/model", "--key-scope", "work", "--json")).path,
      "/v3/models/openrouter%2Forg%2Fmodel?keyScope=work");
    assert.equal((await cli("models", "get", "../me")).code, 1);
    const retired = await cli("models", "list", "--include", "unavailable");
    assert.equal(retired.code, 0, retired.err);
    assert.match(retired.out, /openai\/gpt-5-nano +false +model_retired +2026-12-11 +openai\/gpt-6-luna/);
  });

  it("requires the matching SDK with the v3 export", () => {
    const cli = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const sdk = JSON.parse(readFileSync(new URL("../../../v2/sdk/package.json", import.meta.url), "utf8"));
    assert.ok(sdk.exports["./v3"]);
    assert.equal(cli.dependencies["@camelai/run"], `^${sdk.version}`);
  });

  it("keeps malformed and echoed API keys off both output streams", async () => {
    const malformed = await cli("sessions", "get", "ticket", "--api-key", "dummy-prefix\ndummy-suffix");
    assert.equal(malformed.code, 1);
    assert.equal(malformed.out, "");
    assert.equal(malformed.err, "Invalid API key format");
    const echoed = await cli("sessions", "get", "echo");
    assert.equal(echoed.code, 1);
    assert.equal(echoed.out, "");
    assert.doesNotMatch(echoed.err, /stub/);
    assert.match(echoed.err, /401/);
  });

  it("creates an agent and an inline session without printing its token", async () => {
    assert.deepEqual(await json("agents", "create", "--data", '{"slug":"help"}'), {
      path: "/v3/agents", method: "POST", body: { slug: "help" },
    });
    assert.deepEqual(await json("sessions", "create", "--data", '{"instructions":"Be brief."}', "--idempotency-key", "once"), {
      path: "/v3/sessions", method: "POST", body: { instructions: "Be brief." }, key: "once",
    });
    assert.equal((await json("sessions", "create", "--data", '{"agent":"help"}')).body.agent, "help");
  });

  it("uses the listed queue issue ID for reads and state changes", async () => {
    const { issues } = await json("issues", "list", "--category", "queued", "--json");
    assert.deepEqual(issues, [queue]);
    const { id } = issues[0];
    assert.deepEqual(await json("issues", "get", id, "--json"), queue);
    for (const state of ["resolved", "ignored", "open"]) {
      assert.deepEqual(await json("issues", "update", id, "--state", state, "--json"), { ...queue, state });
    }
  });

  it("lists, reads and updates issues", async () => {
    assert.equal((await json("issues", "list", "--query", "state=open")).path, "/v3/issues?state=open");
    assert.equal((await json("issues", "get", "iss_1")).path, "/v3/issues/iss_1");
    assert.deepEqual(await json("issues", "update", "iss_1", "--data", '{"state":"resolved"}'), {
      path: "/v3/issues/iss_1", method: "PATCH", body: { state: "resolved" },
    });
  });

  it("starts a session run and fetches calls, history and event pages", async () => {
    assert.deepEqual(await json("sessions", "run", "ticket", "--data", '{"prompt":"Hi"}', "--idempotency-key", "r1"), {
      path: "/v3/sessions/ticket/runs", method: "POST", body: { prompt: "Hi", idempotencyKey: "r1" },
    });
    assert.equal((await json("sessions", "list", "--state", "queued")).path, "/v3/sessions?state=queued");
    assert.equal((await json("sessions", "list", "--query", "state=waiting")).path, "/v3/sessions?state=waiting");
    assert.equal((await json("sessions", "calls", "ticket", "r")).path, "/v3/sessions/ticket/runs/r/calls");
    assert.equal((await json("runs", "calls", "r", "--query", "responseOffset=1")).path, "/v3/runs/r/calls?responseOffset=1");
    assert.equal((await json("sessions", "history", "ticket")).path, "/v3/sessions/ticket/history");
    assert.equal((await json("sessions", "events", "ticket", "--query", "after=0")).path, "/v3/sessions/ticket/events?after=0");
  });

  it("reads team data and omits webhook signing secrets", async () => {
    assert.equal((await json("people", "get", "one@example.org")).path, "/v3/people/one%40example.org");
    assert.equal((await json("analytics", "sql", "--data", '{"sql":"SELECT 1"}')).path, "/v3/analytics/sql");
    assert.deepEqual(await json("webhooks", "create", "--data", '{"url":"https://example.org"}'), { id: "hook" });
    assert.match((await cli("webhooks", "delete", "hook")).err, /--yes/);
  });

  it("groups slot history by agent when filtered and requires a positive integer bucket size", async () => {
    const page = await json("slots", "history", "--agent", "help", "--json");
    assert.deepEqual(page.scope.filters, { agent: "help", groupBy: "agent" });
    assert.match((await cli("slots", "history", "--agent", "help", "--group-by", "tenant")).err,
      /Cannot combine --agent with --group-by tenant/);
    for (const size of ["0", "1.5", "1s"]) {
      assert.match((await cli("slots", "history", "--bucket-ms", size)).err, /Invalid --bucket-ms: expected a positive integer/);
    }
  });

  it("passes slot history flags and preserves the full envelope for JSON and pipes", async () => {
    const args = ["slots", "history", "--since", "0", "--until", "1970-01-01T00:00:59.999Z",
      "--bucket-ms", "60000", "--group-by", "agent"];
    const range = { since: "0", until: "1970-01-01T00:00:59.999Z", bucketMs: "60000", groupBy: "agent" };
    const cursor = "agent_" + "a".repeat(32);
    for (const [flag, value] of [["agent", "help"], ["cursor", cursor]] as const) {
      const expected = { ...slots, scope: { ...slots.scope, filters: { ...range, [flag]: value } } };
      assert.deepEqual(await json(...args, `--${flag}`, value, "--json"), expected);
      assert.deepEqual(JSON.parse((await invoke(false, ...args, `--${flag}`, value)).out), expected);
    }
    assert.match((await cli(...args, "--query", "bucketMs=1000")).err, /only once/);
    assert.match((await cli("sessions", "list", "--bucket-ms", "123")).err, /This command does not support --bucket-ms/);
  });

  it("renders same-moment slot counts and makes missing coverage visible", async () => {
    const { out, code, err } = await cli("slots", "history", "--group-by", "agent");
    assert.equal(code, 0, err);
    assert.match(out, /running\s+queued\s+concurrency\s+rate_limit\s+limit\s+atLimitMs/);
    assert.match(out, /agent_b{32}\s+1970-01-01T00:00:05\.000Z\s+2\s+3\s+1\s+2\s+2\s+55000/);
    assert.ok(out.includes(`--cursor "${agentId}"`));
    assert.match((await cli("slots", "history")).out, /Partial coverage.*\nNo slot history/);
    const help = (await cli("slots", "history", "--help")).out;
    assert.match(help, /slots history .*--bucket-ms .*--group-by/);
    assert.match(help, /--agent implies --group-by agent/);
  });

  it("requires confirmation for deletion and preserves v3 errors", async () => {
    assert.match((await cli("sessions", "delete", "ticket")).err, /--yes/);
    assert.equal((await json("sessions", "delete", "ticket", "--yes")).method, "DELETE");
    const missing = await cli("sessions", "get", "missing");
    assert.equal(missing.code, 1);
    assert.match(missing.err, /404 session_not_found/);
    assert.match((await cli("--help")).out, /sessions calls <session> <runId>/);
  });
});
