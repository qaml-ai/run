import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { main } from "../src/cli.ts";

describe("camelrun otel", () => {
  const endpoint = "https://collector.example.com/otel";
  const marker = crypto.randomUUID();
  const headers = { Authorization: marker, "X-Tenant": marker };
  const status = { pending: 1, failed: 2, dropped: 0, lastError: "HTTP 429", lastSuccessAt: 123456 };
  const calls: { url: string; method: string; body: "with headers" | "clear" | "empty" | "unexpected" }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    // Record only whether the expected request arrived, even in an assertion failure.
    const body = !text ? "empty" : text === JSON.stringify({ endpoint, headers }) ? "with headers"
      : text === JSON.stringify({ endpoint }) ? "clear" : "unexpected";
    calls.push({ url: req.url!, method: req.method!, body });
    const { pathname, searchParams } = new URL(req.url!, "http://localhost");
    const agentId = searchParams.get("agentId");
    res.setHeader("content-type", "application/json");
    if (agentId === "echo") {
      res.writeHead(400).end(JSON.stringify({ error: { code: marker, message: text } }));
      return;
    }
    const configured = req.method !== "DELETE";
    const fail = agentId === "fail";
    res.end(JSON.stringify({
      // Exercise the CLI's own masking even if a proxy returns more than the API does.
      agentId, configured, endpoint: configured ? endpoint : null,
      headers: configured && body !== "clear" ? headers : {}, sealed_headers: marker,
      status: fail ? { ...status, lastError: marker } : status,
      test: pathname.endsWith("/test") ? fail ? { ok: false, error: marker } : { ok: true } : undefined,
    }));
  });
  before(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });
  after(() => { server.close(); });

  async function cli(args: string[], stdin = JSON.stringify(headers), tty = true) {
    const { port } = server.address() as AddressInfo;
    const env = { CAMELRUN_API_KEY: "stub", CAMELRUN_URL: `http://127.0.0.1:${port}`, CAMELRUN_CONFIG: "/dev/null" };
    let out = "", err = "";
    const code = await main(["otel", ...args], {
      env, tty, stdinTty: false, readStdin: async () => stdin,
      out: s => { out += s; }, write: s => { out += s; }, err: s => { err += s; },
    });
    assert.ok(!(out + err).includes(marker), "OTLP header values must stay out of stdout and stderr");
    return { code, out, err };
  }

  it("manages account and agent destinations and prints masked JSON", async () => {
    for (const agentId of [null, "agt_example"]) {
      const scope = agentId ? ["--agent", agentId] : [];
      const suffix = agentId ? "?agentId=" + agentId : "";
      const index = calls.length;
      for (const args of [["set", "--endpoint", endpoint, "--headers-stdin"], ["get"], ["test"], ["delete", "--yes"]]) {
        const result = await cli([...args, ...scope, "--json"]);
        assert.equal(result.code, 0);
        const configured = args[0] !== "delete";
        assert.deepEqual(JSON.parse(result.out), {
          agentId, configured, endpoint: configured ? endpoint : null,
          headers: configured ? { Authorization: "***", "X-Tenant": "***" } : {}, status,
          ...(args[0] === "test" && { test: { ok: true } }),
        });
      }
      assert.deepEqual(calls.slice(index), [
        { url: "/v2/otel" + suffix, method: "PUT", body: "with headers" },
        { url: "/v2/otel" + suffix, method: "GET", body: "empty" },
        { url: "/v2/otel/test" + suffix, method: "POST", body: "empty" },
        { url: "/v2/otel" + suffix, method: "DELETE", body: "empty" },
      ]);
    }
  });

  it("shows names and status on a terminal, clears omitted headers and fails on collector rejection", async () => {
    const human = await cli(["get"]);
    assert.match(human.out, /Authorization, X-Tenant/);
    assert.match(human.out, /HTTP 429/);
    assert.equal((await cli(["set", "--endpoint", endpoint])).code, 0);
    assert.equal(calls.at(-1)?.body, "clear");
    const failed = await cli(["test", "--agent", "fail"], "", false);
    assert.equal(failed.code, 1);
    assert.deepEqual(JSON.parse(failed.out).test, { ok: false, error: "export failed" });
    assert.match((await cli(["test", "--agent", "fail"])).out, /Test failed/);
  });

  it("rejects missing options, empty scope, unconfirmed deletion and invalid stdin before making a request", async () => {
    const index = calls.length;
    for (const args of [["set"], ["get", "--agent", ""], ["delete"], ["get", "--headers-stdin"]]) {
      assert.equal((await cli(args)).code, 1);
    }
    for (const input of [marker, "[]", '{"Authorization":42}']) {
      const result = await cli(["set", "--endpoint", endpoint, "--headers-stdin"], input);
      assert.equal(result.code, 1);
      assert.match(result.err, /JSON object/);
    }
    assert.equal(calls.length, index);
  });

  it("reports a failed API call without replaying error codes or bodies", async () => {
    const result = await cli(["set", "--endpoint", endpoint, "--headers-stdin", "--agent", "echo"]);
    assert.equal(result.code, 1);
    assert.match(result.err, /HTTP 400/);
  });
});
