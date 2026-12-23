import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { main } from "../src/cli.ts";
import { optionHelp, parseV3, requestOptions } from "../src/v3-options.ts";

describe("v3 command options", () => {
  it("patches session settings and clears tools without sending other settings", () => {
    const { flags } = parseV3(["--instructions", "Brief", "--tools", "[]", "--mcp-servers", "[]"]);
    assert.deepEqual(requestOptions("update_session_config", flags, []).body, {
      instructions: "Brief", tools: [], mcpServers: [],
    });
  });

  it("distinguishes clearing a builtin allowlist from disabling all builtins", () => {
    for (const value of ["null", "[]"]) {
      const { flags } = parseV3(["--builtin-tools", value, "--builtins", "[]"]);
      assert.deepEqual(requestOptions("update_session_config", flags, []).body, { builtinTools: JSON.parse(value), builtins: [] });
    }
  });

  it("accounts for base64 expansion and JSON overhead for local uploads", t => {
    const dir = mkdtempSync(join(tmpdir(), "v3-upload-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "large.bin");
    writeFileSync(path, Buffer.alloc(4 * 1024 * 1024 + 1));
    const upload = () => requestOptions("upload_files", parseV3([]).flags, [path]);
    assert.ok(upload().body?.files);
    truncateSync(path, 24 * 1024 * 1024);
    assert.throws(upload, /32 MiB/);
  });

  it("sends approval templates through --tools", () => {
    const tools = [{ name: "refund", requiresApproval: true, approvalSummary: "${{amount}} refund" }];
    for (const op of ["create_agent", "replace_agent", "update_agent", "create_session"] as const) {
      assert.deepEqual(requestOptions(op, parseV3(["--tools", JSON.stringify(tools)]).flags, []).body, { tools });
    }
  });

  it("documents and forwards custom, named and default sandbox sizes without adding one", () => {
    for (const op of ["create_agent", "replace_agent", "update_agent", "create_session", "update_session_config"] as const) {
      assert.match(optionHelp(op).join("\n"), /instanceType.*vcpu.*memoryMib.*diskMb/);
      for (const instanceType of [{ vcpu: 8, memoryMib: 24576, diskMb: 40000 }, "standard-4", null]) {
        const sandbox = { instanceType };
        const { flags } = parseV3(["--sandbox", JSON.stringify(sandbox)]);
        assert.deepEqual(requestOptions(op, flags, []).body, { sandbox });
      }
      assert.deepEqual(requestOptions(op, parseV3(["--sandbox", "null"]).flags, []).body, { sandbox: null });
      assert.deepEqual(requestOptions(op, parseV3([]).flags, []).body, {});
    }
  });

  it("sets, clears or inherits handoff tools on agents and new sessions", () => {
    for (const op of ["create_agent", "replace_agent", "update_agent", "create_session"] as const) {
      const options = (...args: string[]) => requestOptions(op, parseV3(args).flags, []).body!;
      assert.deepEqual(options("--handoff-tools", "transfer,escalate").handoffTools, ["transfer", "escalate"]);
      assert.deepEqual(options("--handoff-tools", ", transfer, ,escalate,").handoffTools, ["transfer", "escalate"]);
      assert.deepEqual(options("--handoff-tools", "[]").handoffTools, []);
      assert.ok(!("handoffTools" in options()));
    }
    for (const op of ["list_runs", "summarize_runs"] as const) {
      const query = (...args: string[]) => requestOptions(op, parseV3(args).flags, []).query;
      assert.deepEqual(query("--handed-off"), { handedOff: "true" });
      assert.deepEqual(query("--no-handed-off"), { handedOff: "false" });
      assert.ok(!("handedOff" in query()));
      assert.throws(() => query("--handed-off", "--no-handed-off"), /Choose either/);
    }
  });

  it("converts typed defaults and preserves nested JSON, false and zero", () => {
    const { flags } = parseV3(["--data", '{"instructions":"first"}', "--instructions", "second",
      "--skills", "a,b", "--tools", '[{"name":"report"}]', "--credentials", '[{"credential":"workspace"}]',
      "--sandbox", '{"image":"example"}', "--spend-limit-usd", "0", "--key-scope", "null"]);
    assert.deepEqual(requestOptions("update_agent", flags, []).body, {
      instructions: "second", skills: ["a", "b"], tools: [{ name: "report" }], credentials: [{ credential: "workspace" }],
      sandbox: { image: "example" }, spendLimitUsd: 0, keyScope: null,
    });
    const answer = parseV3(["--no-approved", "--answer", '{"choice":false}']);
    assert.deepEqual(requestOptions("answer_input", answer.flags, []).body, { approved: false, answer: { choice: false } });
  });

  it("keeps the API origin separate from the webhook URL and requires confirmation for named changes", () => {
    const args = ["--url", "http://localhost", "--webhook-url", "https://example.org/hook", "--events", "run.completed,run.failed"];
    assert.throws(() => requestOptions("create_webhook", parseV3(args).flags, []), /--yes/);
    assert.deepEqual(requestOptions("create_webhook", parseV3([...args, "-y"]).flags, []).body,
      { url: "https://example.org/hook", events: ["run.completed", "run.failed"] });
    assert.deepEqual(requestOptions("update_webhook", parseV3(["--no-enabled"]).flags, []).body, { enabled: false });
  });

  it("preserves selectors and maps native continuations without combining incompatible cursors", () => {
    const query = (op: Parameters<typeof requestOptions>[0], ...args: string[]) =>
      requestOptions(op, parseV3(args).flags, []).query;
    assert.deepEqual(query("list_runs", "--agent-id", "agent_1", "--person-first-seen-until", "2026-01-02", "--no-goal-hit"),
      { agentId: "agent_1", personFirstSeenUntil: "2026-01-02", goalHit: "false" });
    assert.deepEqual(query("get_session_run", "--cursor", "10"), { responseOffset: "10", include: "responses" });
    assert.deepEqual(query("get_run_artifacts", "--cursor", "4", "--mount-path", "src"), { offset: "4", mountPath: "src" });
    assert.deepEqual(query("list_events", "--cursor", "0", "--run-id", "r"), { after: "0", runId: "r" });
    assert.deepEqual(query("get_history", "--cursor", "5"), { after: "5" });
    assert.deepEqual(query("list_people", "--cursor", "a+/= &"), { cursor: "a+/= &" });
    assert.throws(() => query("get_history", "--before", "0"), /--before.*positive/);
    assert.throws(() => query("get_history", "--before", "latest", "--after", "1"), /--before/);
    assert.throws(() => query("list_calls", "--cursor", "4", "--response-offset", "2"), /--cursor/);
  });
});

describe("v3 CLI and HTTP", () => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-v3-"));
  const config = join(dir, "login.json");
  const totals = { cost: 0.25, responses: 3, input: 112, output: 47, vmMs: 80, activeMs: 690 };
  const model = { model: "test/chat", kind: "turn", ...totals };
  const usage = {
    days: [{ day: "2026-12-16", ...model, platformCost: totals.cost }],
    sessions: [{ sessionId: "agt_1", sessionKey: "ticket", deleted: false, ...totals, models: [model] }],
    otherSessions: null, unattributed: { cost: 0, responses: 0, input: 0, output: 0, vmMs: 0, activeMs: 0 },
    attributedSince: "2026-12-16", scope: { resource: "/v3/usage", filters: { by: "session" } },
    coverage: { source: "tenant", sampled: false, truncated: false }, nextCursor: null,
  };
  const sqlRows = [{ "row\nlabel": "one\r\ntwo\nthree", count: 2 }, { "row\nlabel": "short", count: 1 }];
  const requests: { path: string; query: Record<string, string>; method?: string; body: unknown; retry?: string }[] = [];
  let url: string;
  const server = createServer(async (req, res) => {
    const { pathname: path, searchParams } = new URL(req.url!, url);
    const query = Object.fromEntries(searchParams);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    requests.push({ path, query, method: req.method, body: text && JSON.parse(text), retry: req.headers["idempotency-key"] as string });
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== "Bearer local") {
      res.writeHead(401).end(JSON.stringify({ error: { message: "Unauthorized", code: "invalid_api_key" } }));
      return;
    }
    if (path === "/v3/limits") {
      res.writeHead(403).end(JSON.stringify({ error: { message: "Team required", code: "forbidden" } }));
      return;
    }
    if (path === "/v3/usage" && query.by === "session") {
      res.end(JSON.stringify(usage));
      return;
    }
    if (path === "/v3/analytics/sql") {
      const rows = (requests.at(-1)!.body as { sql: string }).sql === "SELECT title, handoff FROM runs"
        ? [{ title: "Transfer", handoff: true }, { title: null, handoff: false }] : sqlRows;
      res.end(JSON.stringify({ rows }));
      return;
    }
    if (path === "/v3/sessions/review/inputs") {
      res.end(JSON.stringify({ runs: [{ id: "r", inputs: [
        { id: "current", status: "pending", kind: "approval", prompt: { tool: "refund", summary: "Refund $240", person: { id: "42", name: "Clara Moss" } } },
        { id: "previous", status: "answered", kind: "approval", prompt: { tool: "refund", person: { id: "42" } } },
      ] }] }));
      return;
    }
    if (path === "/v3/sessions/reset-models") {
      res.end(JSON.stringify({ switched: 1, nextCursor: JSON.parse(text).cursor ? null : "s2" }));
      return;
    }
    if (path === "/v3/sessions") {
      if (req.method === "POST") res.end(JSON.stringify({ id: "s", state: "idle", sessionToken: "hidden" }));
      else res.end(JSON.stringify({
        counts: { total: 1 },
        sessions: query.cursor ? [{ key: "ticket-41", state: "waiting", handedOff: false, handoffTools: ["transfer"] }] : [],
        scope: { filters: { state: query.state } }, coverage: { sampled: false, truncated: !query.cursor },
        nextCursor: query.cursor ? null : "a+/= &",
      }));
      return;
    }
    if (path === "/v3/agents" && query.secretsFrom) {
      const status = { agent_not_found: 404, redacted_value_unmatched: 400, forbidden: 403 }[query.secretsFrom];
      if (status) res.writeHead(status).end(JSON.stringify({ error: { code: query.secretsFrom, message: query.secretsFrom } }));
      else res.end(JSON.stringify(requests.at(-1)!.body));
      return;
    }
    if (path === "/v3/agents" && req.method === "GET") {
      res.end(JSON.stringify({ agents: [{ slug: "desk", config: { handoffTools: ["transfer"] } }] }));
      return;
    }
    if (path === "/v3/runs") {
      res.end(JSON.stringify({ runs: [{ id: "r", status: "completed", handedOff: true,
        handoff: { tool: "transfer", callId: "c", at: 123 } }], nextCursor: null }));
      return;
    }
    if (path === "/v3/people") {
      res.end(JSON.stringify({ people: [{ id: "Ada", runsCount: 7 }], scope: { tenantId: "t" },
        coverage: { source: "index" }, nextCursor: "loop" }));
      return;
    }
    if (path.endsWith("/history") || path.endsWith("/calls") || path.endsWith("/artifacts")) {
      const more = query.before === "latest" || query.responseOffset === "0" || query.offset === "1";
      res.end(JSON.stringify({ nextCursor: query.before === "12" ? "invalid" : more ? "9" : null, nextAfter: 100 }));
      return;
    }
    res.end(JSON.stringify({ scope: {}, coverage: { sampled: false }, nextCursor: null }));
  });
  before(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeFileSync(config, JSON.stringify({ url, apiKey: "local" }));
  });
  after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

  async function cli(args: string[], env: NodeJS.ProcessEnv = {}, tty = true) {
    const out: string[] = [], err: string[] = [];
    const code = await main(["v3", ...args], {
      env: { CAMELRUN_CONFIG: config, ...env }, tty, out: s => out.push(s), err: s => err.push(s), write: s => out.push(s),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("accepts a raw secretsFrom query and rejects sources inside JSON defaults", () => {
    for (const op of ["create_agent", "replace_agent", "update_agent"] as const) {
      const options = (...args: string[]) => requestOptions(op, parseV3(args).flags, []);
      const defaults = { instructions: "Copy" };
      const sent = options("--query", "secretsFrom=original", "--data", JSON.stringify(defaults));
      assert.deepEqual(sent.query, { secretsFrom: "original" });
      assert.deepEqual(sent.body, defaults);
      for (const body of [{ secretsFrom: "original" }, { config: { secretsFrom: "original" } }]) {
        assert.throws(() => options("--data", JSON.stringify(body)), /--secrets-from/);
      }
    }
  });

  it("sends the source separately from redacted defaults and surfaces copy errors", async () => {
    const body = { slug: "copy", mcpServers: [{ name: "crm", url: "https://crm.example", headers: { Authorization: "***" } }] };
    const copy = (source: string) => cli(["agents", "create", "--data", JSON.stringify(body), "--secrets-from", source, "--json"]);
    const result = await copy("original");
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(requests.at(-1)?.query, { secretsFrom: "original" });
    assert.deepEqual(requests.at(-1)?.body, body);
    for (const code of ["agent_not_found", "redacted_value_unmatched", "forbidden"]) {
      const failed = await copy(code);
      assert.notEqual(failed.code, 0);
      assert.match(failed.err, new RegExp(code));
    }
  });

  it("sends only the requested sandbox in a session PATCH", async () => {
    for (const sandbox of [{ instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 } }, null]) {
      const result = await cli(["sessions", "config", "build", "--sandbox", JSON.stringify(sandbox)]);
      assert.equal(result.code, 0, result.err);
      assert.equal(requests.at(-1)?.method, "PATCH");
      assert.equal(requests.at(-1)?.path, "/v3/sessions/build/config");
      assert.deepEqual(requests.at(-1)?.body, { sandbox });
    }
  });

  it("resets explicit sessions and pages a filtered preview in the POST body", async () => {
    const args = ["sessions", "reset-models", "--json"];
    const result = await cli([...args, "--ids", "s1,s2"]);
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(result.out).switched, 1);
    assert.deepEqual(requests.at(-1)?.body, { ids: ["s1", "s2"] });
    const preview = await cli([...args, "--agent", "help", "--model-differs", "--dry-run", "--all"]);
    assert.equal(preview.code, 0, preview.err);
    const body = { agent: "help", modelDiffers: true, dryRun: true };
    assert.deepEqual(requests.slice(-2).map(r => [r.method, r.query, r.body]), [
      ["POST", {}, body], ["POST", {}, { ...body, cursor: "s2" }],
    ]);
  });

  it("runs the executable with env auth and follows an empty first page without dropping filters or metadata", async () => {
    const before = requests.length;
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      "--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../src/bin.ts", import.meta.url)),
      "v3", "sessions", "list", "--state", "waiting", "--limit", "1", "--include-system", "--model-differs", "--all", "--json",
    ], { env: { CAMELRUN_API_KEY: "local", CAMELRUN_API_URL: url, CAMELRUN_URL: "http://127.0.0.1:1", CAMELRUN_CONFIG: "/dev/null" } });
    assert.equal(stderr, "");
    const pages = JSON.parse(stdout);
    assert.equal(pages.length, 2);
    assert.equal(pages[0].counts.total, 1);
    assert.equal(pages[1].sessions[0].key, "ticket-41");
    assert.equal(pages[0].coverage.truncated, true);
    assert.equal(pages[1].scope.filters.state, "waiting");
    const filters = { state: "waiting", limit: "1", includeSystem: "true", modelDiffers: "true" };
    assert.deepEqual(requests.slice(before).map(r => r.query), [filters, { ...filters, cursor: "a+/= &" }]);
  });

  it("shows human rows, scope, coverage and cursor and defaults to JSON in pipes", async () => {
    const result = await cli(["people", "list", "--limit", "3"]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /id\s+runsCount\nAda\s+7/);
    assert.match(result.out, /scope.*tenantId/);
    assert.match(result.out, /coverage.*index/);
    assert.match(result.out, /nextCursor.*loop/);
    assert.equal(JSON.parse((await cli(["people", "list"], {}, false)).out).people[0].id, "Ada");
    assert.equal(JSON.parse((await cli(["people", "list", "--json"])).out).nextCursor, "loop");
  });

  it("shows usage totals and the model breakdown on the session row", async () => {
    const args = ["usage", "get", "--by", "session"];
    const result = await cli(args);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(requests.at(-1)!.query, { by: "session" });
    const lines = result.out.split("\n");
    const row = lines.findIndex(line => line.startsWith("ticket "));
    assert.ok(row > 0, result.out);
    assert.deepEqual(lines[row - 1].split(/\s+/), ["sessionKey", "sessionId", "deleted", ...Object.keys(totals), "models"]);
    assert.deepEqual(lines[row].split(/\s+/), ["ticket", "agt_1", "false", ...Object.values(totals).map(String), JSON.stringify([model])]);
    assert.match(result.out, /coverage.*tenant/);
    assert.deepEqual(JSON.parse((await cli([...args, "--json"])).out), usage);
  });

  it("flattens line breaks before sizing human table columns and preserves JSON", async () => {
    const args = ["analytics", "sql", "SELECT * FROM runs"];
    const result = await cli(args);
    assert.equal(result.code, 0, result.err);
    const lines = result.out.split("\n");
    assert.deepEqual(lines.map(line => line.replace(/ +/g, " ")), ["row label count", "one two three 2", "short 1"]);
    assert.equal(lines[0].indexOf("count"), lines[1].indexOf("2"));
    assert.equal(lines[0].indexOf("count"), lines[2].indexOf("1"));
    assert.deepEqual(JSON.parse((await cli([...args, "--json"])).out).rows, sqlRows);
  });

  it("prints analytics titles and handoff flags in tables and JSON", async () => {
    const args = ["analytics", "sql", "SELECT title, handoff FROM runs"];
    assert.match((await cli(args)).out, /title +handoff\nTransfer +true\n.*false/);
    assert.deepEqual(JSON.parse((await cli([...args, "--json"])).out).rows,
      [{ title: "Transfer", handoff: true }, { title: null, handoff: false }]);
  });

  it("shows approval summaries in session inputs and preserves JSON", async () => {
    const args = ["sessions", "inputs", "review"];
    const human = (await cli(args)).out;
    assert.match(human, /Refund \$240/);
    assert.match(human, /Requested by Clara Moss \(42\)/);
    assert.doesNotMatch(human, /previous +Requested by/);
    assert.match(human, /previous.*answered/);
    const [{ prompt }, previous] = JSON.parse((await cli([...args, "--json"])).out).runs[0].inputs;
    assert.equal(previous.status, "answered");
    assert.deepEqual(previous.prompt.person, { id: "42" });
    assert.equal(prompt.summary, "Refund $240");
    assert.deepEqual(prompt.person, { id: "42", name: "Clara Moss" });
  });

  it("sends handoff settings and filters over HTTP and shows receipts in tables and JSON", async () => {
    const update = await cli(["agents", "update", "desk", "--handoff-tools", "transfer"]);
    assert.equal(update.code, 0, update.err);
    assert.equal(requests.at(-1)!.method, "PATCH");
    assert.deepEqual(requests.at(-1)!.body, { handoffTools: ["transfer"] });
    assert.match((await cli(["agents", "list"])).out, /handoffTools.*\ndesk.*transfer/);
    assert.match((await cli(["sessions", "list", "--cursor", "next"])).out, /handedOff.*handoffTools.*\nticket-41.*false.*transfer/);
    const runs = await cli(["runs", "list", "--handed-off"]);
    assert.equal(runs.code, 0, runs.err);
    assert.deepEqual(requests.at(-1)!.query, { handedOff: "true" });
    assert.match(runs.out, /handedOff.*handoff.*\nr.*true.*transfer/);
    const record = JSON.parse((await cli(["runs", "list", "--json"])).out).runs[0];
    assert.deepEqual(record.handoff, { tool: "transfer", callId: "c", at: 123 });
    const summary = await cli(["runs", "summary", "--no-handed-off", "--group-by", "session"]);
    assert.equal(summary.code, 0, summary.err);
    assert.deepEqual(requests.at(-1)!.query, { handedOff: "false", groupBy: "session" });
  });

  it("resumes history backwards and uses the response and artifact offsets for --all", async () => {
    for (const [args, field] of [
      [["sessions", "history", "ticket", "--before", "latest"], "before"],
      [["runs", "calls", "r", "--cursor", "0"], "responseOffset"],
      [["sessions", "artifacts", "ticket", "r", "--offset", "1"], "offset"],
    ] as const) {
      const pages = await cli([...args, "--all", "--json"]);
      assert.equal(pages.code, 0, pages.err);
      assert.equal(JSON.parse(pages.out).length, 2);
      assert.deepEqual(requests.at(-1)!.query, { [field]: "9" });
    }
    const start = requests.length;
    const cycle = await cli(["people", "list", "--all", "--json"]);
    assert.equal(cycle.code, 1);
    assert.match(cycle.err, /repeated nextCursor/);
    assert.equal(JSON.parse(cycle.out).length, 2);
    assert.equal(requests.length - start, 2);
  });

  it("validates sequence and offset cursors before sending the request", async () => {
    const start = requests.length;
    for (const args of [
      ["sessions", "history", "ticket", "--cursor", "bad"],
      ["sessions", "events", "ticket", "--cursor", "1.5"],
      ["runs", "calls", "r", "--cursor=-1"],
      ["runs", "artifacts", "r", "--cursor", "9007199254740992"],
      ["issues", "list", "--cursor", ""],
    ]) {
      const result = await cli(args);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.err, /--cursor.*integer/);
    }
    assert.equal(requests.length, start);
    const backwards = await cli(["sessions", "history", "ticket", "--before", "12", "--all"]);
    assert.equal(backwards.code, 1);
    assert.match(backwards.err, /nextCursor.*integer.*before/);
    assert.equal(requests.length, start + 1);
  });

  it("sends typed bodies, selects the right idempotency location and suppresses the session token", async () => {
    const path = join(dir, "session.json");
    writeFileSync(path, '{"agent":"support","key":"old","idempotencyKey":"old-retry-key"}');
    const session = await cli(["sessions", "create", "--config", path, "--key", "ticket", "--idempotency-key", "once", "--json"]);
    assert.equal(session.code, 0, session.err);
    assert.deepEqual(JSON.parse(session.out), { id: "s", state: "idle" });
    assert.equal(requests.at(-1)!.retry, "once");
    assert.deepEqual(requests.at(-1)!.body, { agent: "support", key: "ticket" });
    const run = await cli(["sessions", "run", "ticket", "Hello", "there", "--wait", "--idempotency-key", "again",
      "--spend-limit-usd", "0.5", "--files", '[{"id":"f"}]']);
    assert.equal(run.code, 0, run.err);
    assert.equal(requests.at(-1)!.retry, undefined);
    assert.deepEqual(requests.at(-1)!.body, {
      prompt: "Hello there", wait: true, idempotencyKey: "again", spendLimitUsd: 0.5, files: [{ id: "f" }],
    });
    const sql = await cli(["analytics", "sql", "SELECT 1", "--schema-version", "v3", "--limit", "2"]);
    assert.equal(sql.code, 0, sql.err);
    assert.deepEqual(requests.at(-1)!.body, { sql: "SELECT 1", schemaVersion: "v3", limit: 2 });
  });

  it("resolves flags before env and saved login and reports HTTP and network failures", async () => {
    const env = { CAMELRUN_API_URL: "http://127.0.0.1:1", CAMELRUN_API_KEY: "wrong" };
    assert.equal((await cli(["me", "get", "--url", url, "--api-key", "local"], env)).code, 0);
    const cases: [string[], NodeJS.ProcessEnv, RegExp][] = [
      [["me", "get"], { CAMELRUN_API_KEY: "wrong" }, /401 invalid_api_key.*\n.*login/],
      [["limits", "get"], {}, /403 forbidden.*\n.*permissions/],
      [["me", "get"], env, /Network request failed.*CAMELRUN_API_URL/],
      [["me", "get"], { CAMELRUN_CONFIG: "/dev/null" }, /CAMELRUN_API_KEY/],
    ];
    for (const [args, vars, message] of cases) {
      const result = await cli(args, vars);
      assert.equal(result.code, 1);
      assert.equal(result.out, "");
      assert.match(result.err, message);
    }
  });

  it("explains which webhook changes require confirmation in create and update help", async () => {
    for (const action of ["create", "update"]) {
      const help = await cli(["webhooks", action, "--help"]);
      assert.equal(help.code, 0, help.err);
      assert.match(help.out, /--webhook-url or --events with --yes/);
      assert.match(help.out, /--data or --config bypass this confirmation/);
    }
  });

  it("rejects invalid flags and bodies before dispatch, and scopes help to a command", async () => {
    const start = requests.length;
    for (const args of [
      ["people", "list", "--limit", "0"], ["goals", "list", "--enabled", "--no-enabled"],
      ["people", "get", "one", "--stream"], ["sessions", "message", "ticket", "--files", "{", "hi"],
      ["sessions", "run", "ticket", "hi", "--wait", "--stream"], ["sessions", "events", "ticket", "--all", "-f"],
    ]) {
      const result = await cli(args);
      assert.equal(result.code, 1);
      assert.match(result.err, /--/);
    }
    const help = await cli(["people", "list", "--help"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /--goal-hit/);
    assert.match(help.out, /--cursor/);
    assert.doesNotMatch(help.out, /--webhook-url/);
    assert.equal(requests.length, start);
  });
});
