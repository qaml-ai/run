import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { main } from "../src/cli.ts";

describe("camelrun v3", () => {
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== "Bearer stub") {
      res.writeHead(401).end();
    } else if (req.url === "/v3/sessions/missing") {
      res.writeHead(404).end(JSON.stringify({ error: { code: "session_not_found", message: "Missing session" } }));
    } else {
      res.end(JSON.stringify({
        path: req.url, method: req.method, body: text && JSON.parse(text),
        key: req.headers["idempotency-key"], sessionToken: "omitted",
      }));
    }
  });
  before(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });
  after(() => { server.close(); });

  async function cli(...args: string[]) {
    const { port } = server.address() as AddressInfo;
    const env = { CAMELRUN_API_KEY: "stub", CAMELRUN_URL: `http://127.0.0.1:${port}`, CAMELRUN_CONFIG: "/dev/null" };
    let out = "", err = "";
    const code = await main(["v3", ...args], {
      env, tty: true, out: s => { out += s; }, err: s => { err += s; }, write: () => {},
    });
    return { code, out, err };
  }

  async function json(...args: string[]) {
    const { code, out, err } = await cli(...args);
    assert.equal(code, 0, err);
    return JSON.parse(out);
  }

  it("creates an agent and an inline session without printing its token", async () => {
    assert.deepEqual(await json("agents", "create", "--data", '{"slug":"help"}'), {
      path: "/v3/agents", method: "POST", body: { slug: "help" },
    });
    assert.deepEqual(await json("sessions", "create", "--data", '{"instructions":"Be brief."}', "--idempotency-key", "once"), {
      path: "/v3/sessions", method: "POST", body: { instructions: "Be brief." }, key: "once",
    });
    assert.equal((await json("sessions", "create", "--data", '{"agent":"help"}')).body.agent, "help");
  });

  it("starts a session run and fetches calls, history and event pages", async () => {
    assert.deepEqual(await json("sessions", "run", "ticket", "--data", '{"prompt":"Hi"}', "--idempotency-key", "r1"), {
      path: "/v3/sessions/ticket/runs", method: "POST", body: { prompt: "Hi", idempotencyKey: "r1" },
    });
    assert.equal((await json("sessions", "calls", "ticket", "r")).path, "/v3/sessions/ticket/runs/r/calls");
    assert.equal((await json("runs", "calls", "r", "--query", "responseOffset=1")).path, "/v3/runs/r/calls?responseOffset=1");
    assert.equal((await json("sessions", "history", "ticket")).path, "/v3/sessions/ticket/history");
    assert.equal((await json("sessions", "events", "ticket", "--query", "after=0")).path, "/v3/sessions/ticket/events?after=0");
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
