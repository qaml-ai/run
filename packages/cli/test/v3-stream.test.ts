import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { main } from "../src/cli.ts";

const run = { id: "run_1", sessionId: "agt_1", status: "completed", text: "Hello" };
const delta = { seq: 1, runId: run.id, type: "text_delta", data: { delta: "Hel" } };
const end = { seq: 3, runId: run.id, type: "run_completed", data: { text: run.text } };
const afterEnd = { events: [], nextAfter: end.seq, nextCursor: null };

async function cli(args: string[], replies: object[]) {
  const requests: { method?: string; url: URL; body: unknown; traceparent?: string | string[] }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({ method: req.method, url: new URL(req.url!, "http://localhost"), body: text && JSON.parse(text), traceparent: req.headers.traceparent });
    res.setHeader("Content-Type", "application/json");
    const reply = replies.shift();
    if (!reply) res.writeHead(503).end(JSON.stringify({ error: { code: "unavailable", message: "Stream interrupted" } }));
    else res.end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    const env = { CAMELRUN_API_KEY: "stub", CAMELRUN_URL: `http://127.0.0.1:${port}`, CAMELRUN_CONFIG: "/dev/null" };
    const out: string[] = [], err: string[] = [], preview: string[] = [];
    const code = await main(["v3", ...args], {
      env, tty: true, out: s => out.push(s), err: s => err.push(s), write: s => out.push(s), preview: s => preview.push(s),
    });
    return { code, requests, out, err: err.join("\n"), preview };
  } finally {
    server.close();
  }
}

describe("camelrun v3 streaming", () => {
  it("submits once, drains event pages and emits the settled run as JSONL", async () => {
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const result = await cli(["sessions", "run", "ticket", "--stream", "--json", "--prompt", "Hi", "--traceparent", traceparent], [
      { ...run, status: "running" },
      { events: [delta], nextAfter: 1, nextCursor: "1" },
      { events: [delta, { ...delta, seq: 2, runId: "run_other" }, end], nextAfter: 3, nextCursor: null },
      { ...run, sessionToken: "omitted" },
      afterEnd,
    ]);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(result.requests.map(r => [r.method, r.url.pathname]), [
      ["POST", "/v3/sessions/ticket/runs"],
      ["GET", "/v3/sessions/ticket/events"],
      ["GET", "/v3/sessions/ticket/events"],
      ["GET", "/v3/sessions/ticket/runs/run_1"],
      ["GET", "/v3/sessions/ticket/events"],
    ]);
    assert.deepEqual(result.requests[0].body, { prompt: "Hi", wait: false });
    assert.deepEqual(result.requests.map(r => r.traceparent), [traceparent, undefined, undefined, undefined, undefined]);
    assert.deepEqual(result.requests.slice(1, 3).map(r => Object.fromEntries(r.url.searchParams)), [
      { after: "0", runId: run.id }, { after: "1", runId: run.id },
    ]);
    assert.deepEqual(Object.fromEntries(result.requests[4].url.searchParams), { after: "3", runId: run.id });
    assert.deepEqual(result.out.map(line => JSON.parse(line)), [delta, end, { type: "run", run }]);
  });

  it("follows a run from latest, draining events that raced settlement", async () => {
    const result = await cli(["sessions", "events", "ticket", "-f", "--run-id", run.id, "--after", "latest", "--json"], [
      { events: [], nextAfter: 2, nextCursor: null },
      run,
      { events: [end], nextAfter: 3, nextCursor: null },
    ]);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.requests[0].url.searchParams.get("after"), "latest");
    assert.equal(result.requests[2].url.searchParams.get("after"), "2");
    assert.deepEqual(result.out.map(line => JSON.parse(line)), [end]);
  });

  it("drains all pages after settlement even when the first page includes a historical input pause", async () => {
    const paused = { seq: 1, runId: run.id, type: "input_required", data: { inputId: "old" } };
    const resumed = { seq: 2, runId: run.id, type: "run_resumed" };
    const finalDelta = { ...delta, seq: 3 };
    const completed = { ...end, seq: 4 };
    const result = await cli(["sessions", "get-run", "ticket", run.id, "--follow", "--json"], [
      { ...run, status: "running" },
      { events: [paused, resumed], nextAfter: 2, nextCursor: null },
      run,
      { events: [resumed, finalDelta], nextAfter: 3, nextCursor: "3" },
      { events: [completed], nextAfter: 4, nextCursor: null },
    ]);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(result.requests.slice(3).map(r => Object.fromEntries(r.url.searchParams)), [
      { after: "2", runId: run.id }, { after: "3", runId: run.id },
    ]);
    assert.deepEqual(result.out.map(line => JSON.parse(line)), [paused, resumed, finalDelta, completed, { type: "run", run }]);
  });

  it("refreshes an initially paused run that resumes and completes during replay", async () => {
    const paused = { ...run, status: "input_required", text: "", inputs: [{ id: "old", status: "pending", prompt: "Continue?" }] };
    const resumed = { seq: 2, runId: run.id, type: "run_resumed" };
    const replies = [
      paused,
      { events: [resumed], nextAfter: 2, nextCursor: "2" },
      { events: [end], nextAfter: 3, nextCursor: null },
      run,
      afterEnd,
    ];
    const args = ["runs", "get", run.id, "--follow"];
    const json = await cli([...args, "--json"], [...replies]);
    assert.equal(json.code, 0, json.err);
    assert.deepEqual(json.out.map(line => JSON.parse(line)), [resumed, end, { type: "run", run }]);
    assert.equal(json.requests[3].url.pathname, "/v3/sessions/agt_1/runs/run_1");
    assert.equal(json.requests[4].url.searchParams.get("after"), "3");
    const human = await cli(args, [...replies]);
    assert.equal(human.code, 0, human.err);
    assert.equal(human.err, "");
    assert.equal(human.out.join("").trim(), run.text);
  });

  it("shows the latest pending input when replay spans two pauses", async () => {
    const paused = { ...run, status: "input_required", text: "" };
    const result = await cli(["sessions", "get-run", "ticket", run.id, "--follow"], [
      { ...paused, inputs: [{ id: "old", prompt: "First question" }] },
      { events: [{ seq: 1, runId: run.id, type: "run_resumed" }], nextAfter: 1, nextCursor: "1" },
      { events: [{ ...end, type: "input_required" }], nextAfter: 3, nextCursor: null },
      { ...paused, inputs: [{ id: "new", prompt: "Next question" }] },
      afterEnd,
    ]);
    assert.equal(result.code, 2, result.err);
    assert.match(result.err, /inputId new.*Next question/);
    assert.doesNotMatch(result.err, /old|First question/);
  });

  it("previews text and uses a settled reply once without terminal escapes", async () => {
    const result = await cli(["runs", "get", run.id, "--follow"], [
      { ...run, text: "\x1b[2JHello" },
      { events: [delta, end], nextAfter: 3, nextCursor: null },
    ]);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.requests[1].url.pathname, "/v3/sessions/agt_1/events");
    assert.ok(result.preview.includes("Hel"));
    assert.equal(result.out.join("").includes("\x1b"), false);
    assert.equal(result.out.length, 1);
    assert.match(result.out[0], /Hello/);
  });

  it("keeps the flat run's default receipts when a live run settles", async () => {
    const settled = { ...run, responses: [{ index: 0 }] };
    const result = await cli(["runs", "get", run.id, "--follow", "--json"], [
      { ...run, status: "running" }, { events: [end], nextAfter: 3, nextCursor: null }, settled, afterEnd,
    ]);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.requests[2].url.searchParams.get("include"), "responses");
    assert.deepEqual(JSON.parse(result.out.at(-1)!), { type: "run", run: settled });
  });

  it("reports only server-confirmed handoffs and preserves the receipt in JSONL", async () => {
    const receipt = { tool: "transfer", callId: "call_1\x1b", at: Date.UTC(2026, 11, 17) };
    const settled = { ...run, text: "", handedOff: true, handoff: receipt };
    const args = ["runs", "get", run.id, "--follow"];
    const started = { ...run, status: "running" };
    const page = { events: [{ ...end, type: "run_failed" }], nextAfter: 3, nextCursor: null };
    const human = await cli(args, [started, page, settled, afterEnd]);
    assert.equal(human.code, 0, human.err);
    assert.match(human.err, /run_1 handed off via transfer .*call_1.*17 Dec 2026/);
    assert.equal(human.err.includes("\x1b"), false);
    const json = await cli([...args, "--json"], [started, page, settled, afterEnd]);
    assert.equal(json.code, 0, json.err);
    assert.equal(json.err, "");
    assert.deepEqual(JSON.parse(json.out.at(-1)!), { type: "run", run: settled });
    const unconfirmed = await cli(args, [{ ...settled, handedOff: false }, page]);
    assert.equal(unconfirmed.code, 0, unconfirmed.err);
    assert.equal(unconfirmed.err, "");
  });

  it("switches from an idempotency key to the actual run ID when following a session run", async () => {
    const result = await cli(["sessions", "get-run", "ticket", "retry-1", "--follow", "--json",
      "--query", "by=idempotency-key", "--query", "include=responses"], [
      { ...run, status: "running" }, { events: [end], nextAfter: 3, nextCursor: null }, run, afterEnd,
    ]);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.requests[0].url.pathname, "/v3/sessions/ticket/runs/retry-1");
    assert.equal(result.requests[2].url.pathname, "/v3/sessions/ticket/runs/run_1");
    assert.deepEqual(Object.fromEntries(result.requests[2].url.searchParams), { include: "responses" });
  });

  it("propagates failed and blocked run statuses", async () => {
    const blocked = await cli(["sessions", "message", "ticket", "--stream", "--prompt", "Hi"], [
      { ...run, status: "input_required" }, { events: [], nextAfter: 0, nextCursor: null },
    ]);
    assert.equal(blocked.code, 2);
    assert.match(blocked.err, /input_required/);
    const failed = await cli(["sessions", "get-run", "ticket", run.id, "--follow"], [
      { ...run, status: "failed", error: { message: "Tool failed" } }, { events: [], nextAfter: 0, nextCursor: null },
    ]);
    assert.equal(failed.code, 1);
    assert.match(failed.err, /Tool failed/);
  });

  it("shows pending input IDs and prompts on exit 2, keeping prior answers out of the terminal", async () => {
    const inputs = [
      { id: "old", status: "answered", prompt: "Previous question" },
      { id: "inp_one", status: "pending", prompt: { question: "Choose\x1b one", options: ["A", "B"] } },
      { id: "inp_two", status: "pending", prompt: { message: "Approve transfer?", summary: "Transfer $240", person: { id: "42", name: " Clara\nMoss " } } },
      { id: "idonly", status: "pending", prompt: { message: "Check", person: { id: "Acme  Corp" } } },
      { id: "badid", status: "pending", prompt: { message: "Check", person: { id: "Spoof\u202e", name: "Spoof" } } },
      { id: "multi", status: "pending", prompt: { message: "Check", summary: "  A\r\ninputId fake\t B\u2028C  " } },
      { id: "fallback", status: "pending", prompt: { tool: "refund", summary: "Fallback\nsummary" } },
      ...["\x1b[31m", "\x00", "\u202e", "\u2066", "\x85"].map((control, i) => ({
        id: "unsafe" + i, status: "pending", prompt: { message: "Approve?", summary: "Spoof" + control + "240", person: { id: "42", name: "Spoof" + control } },
      })),
      { id: "inp_three", status: "pending", prompt: { tool: "report", args: { month: "May" } } },
    ];
    const blocked = { ...run, status: "input_required", text: "", inputs };
    const args = ["sessions", "run", "ticket", "--stream", "--prompt", "Hi"];
    const replies = [{ ...run, status: "running" },
      { events: [{ ...end, type: "input_required" }], nextAfter: 3, nextCursor: null }, blocked, afterEnd];
    const human = await cli(args, [...replies]);
    assert.equal(human.code, 2);
    assert.match(human.err, /inputId inp_one.*Choose one.*"A".*"B"/);
    assert.match(human.err, /inputId inp_two.*Approve transfer.*Transfer \$240.*Requested by Clara Moss \(42\)/);
    assert.match(human.err, /inputId idonly.*Requested by Acme  Corp/);
    assert.match(human.err, /inputId multi  Check A inputId fake B C/);
    assert.doesNotMatch(human.err, /^inputId fake|Spoof|[\x00\x1b\x85\u202e\u2066\u2028]/m);
    assert.equal(human.err.match(/Fallback summary/g)?.length, 1);
    assert.match(human.err, /inputId inp_three.*report.*May/);
    assert.doesNotMatch(human.err, /old|Previous question/);
    assert.equal(human.err.includes("\x1b"), false);
    const json = await cli([...args, "--json"], [...replies]);
    assert.equal(json.code, 2);
    assert.equal(json.err, "");
    assert.deepEqual(JSON.parse(json.out.at(-1)!), { type: "run", run: blocked });
  });

  it("keeps following the whole session across a run boundary and reports transport errors", async () => {
    const result = await cli(["sessions", "events", "ticket", "--follow"], [
      { events: [end], nextAfter: 3, nextCursor: "3", scope: { session: "ticket" }, coverage: { sampled: false } },
    ]);
    assert.equal(result.code, 1);
    assert.match(result.out.join("\n"), /scope.*ticket.*coverage.*sampled/);
    assert.match(result.out.join("\n"), /#3 run_1 run_completed/);
    assert.match(result.err, /503/);
  });

  it("resumes --follow from the session cursor and preserves v3 event fields in JSONL", async () => {
    const event = { seq: 4, runId: null, type: "session.updated", data: { sessionId: run.sessionId } };
    const result = await cli(["sessions", "events", "ticket", "--follow", "--after", "3", "--json"], [
      { events: [end, event], nextAfter: 4, nextCursor: "4" },
    ]);
    assert.deepEqual(result.out.map(line => JSON.parse(line)), [event]);
    assert.deepEqual(result.requests.map(r => r.url.searchParams.get("after")), ["3", "4"]);
    assert.match(result.err, /503/);
  });

  it("rejects stalled page cursors", async () => {
    const result = await cli(["sessions", "events", "ticket", "--follow", "--after", "3"], [
      { events: [], nextAfter: 3, nextCursor: "3" },
    ]);
    assert.equal(result.code, 1);
    assert.match(result.err, /event cursor/);
    assert.equal(result.requests.length, 1);
  });
});
