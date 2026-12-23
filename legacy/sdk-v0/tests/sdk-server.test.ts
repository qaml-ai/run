import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { nodeListener, schema, tool, type ToolContext, type Tools } from "../clients/node.ts";
import { RuntimeTokenError, runtimeAuth, runtimeIdentity, serveTools, verifyRuntimeToken } from "../clients/server.ts";
import { testRuntime } from "../clients/testing.ts";

const APP = "https://app.test/mcp";

/** A team's to-dos, scoped to whoever the runtime says is asking. */
function todoTools(todos: { owner: string; team: string; text: string }[]) {
  return {
    list_todos: tool({
      description: "The current user's to-dos", input: schema.Object({}),
      execute: (_args, { identity }) => ({ todos: todos.filter(todo => todo.owner === identity!.user && todo.team === identity!.context.team).map(todo => todo.text) }),
    }),
    whoami: tool({ description: "Who is asking", input: schema.Object({}), execute: (_args, context: ToolContext) => ({ ...context.identity, origin: context.origin }) }),
  };
}
const todos = [{ owner: "alice", team: "acme", text: "ship it" }, { owner: "bob", team: "acme", text: "review it" }, { owner: "alice", team: "other", text: "not this team" }];

test("serveTools answers each call as the user the runtime's token names, and refuses anything else", async () => {
  const rt = await testRuntime();
  const handler = serveTools(todoTools(todos), rt.options);
  const list = async (who: Parameters<typeof rt.callTool>[4]) => (await rt.callTool(handler, APP, "list_todos", {}, who)).structuredContent;
  assert.deepEqual(await list({ subject: "alice", context: { team: "acme" } }), { todos: ["ship it"] });
  assert.deepEqual(await list({ subject: "team-acme", actor: "bob", context: { team: "acme" } }), { todos: ["review it"] }, "the actor, not the agent's subject");
  const me = (await rt.callTool(handler, APP, "whoami", {}, { subject: "alice", actor: "bob", tenant: "test", agent: "client_1", definition: "def_1", context: { team: "acme" }, origin: { channel: "slack" } })).structuredContent;
  assert.deepEqual(me, { user: "bob", subject: "alice", actor: "bob", tenant: "test", agent: "client_1", definition: "def_1", context: { team: "acme" }, origin: { channel: "slack" } });

  // MCP over stateless HTTP: initialize, tools/list, batches, notifications.
  const post = async (message: unknown, who: Parameters<typeof rt.request>[2] = {}) => handler(await rt.request(APP, message, who));
  const init = await (await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })).json() as any;
  assert.deepEqual([init.result.protocolVersion, init.result.capabilities], ["2025-06-18", { tools: {} }]);
  const batch = await (await post([{ jsonrpc: "2.0", id: 2, method: "tools/list" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 3, method: "nope" }])).json() as any[];
  assert.deepEqual(batch.map(reply => reply.id), [2, 3]);
  assert.deepEqual(batch[0].result.tools.map((entry: any) => entry.name), ["list_todos", "whoami"]);
  assert.equal(batch[1].error.code, -32601);
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);

  // Refusals: no token, another server's, expired, another key's, another issuer's, not EdDSA.
  const refused = async (request: Request) => {
    const response = await handler(request);
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate")!, /^Bearer error="invalid_token", resource_metadata="https:\/\/app\.test\/\.well-known\/oauth-protected-resource\/mcp"$/);
    return (await response.json() as any).error;
  };
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_todos", arguments: {} } };
  assert.equal(await refused(await rt.request(APP, call, null)), "No bearer token");
  const withToken = (token: string) => new Request(APP, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(call) });
  assert.equal(await refused(withToken(await rt.token({ subject: "alice" }, "https://other.test/mcp"))), "Token is for another server");
  assert.equal(await refused(withToken(await rt.token({ subject: "alice" }, APP, { expiresIn: -120 }))), "Token has expired");
  const stranger = await testRuntime();
  assert.equal(await refused(withToken(await stranger.token({ subject: "alice" }, APP))), "Token signed with a key the runtime does not publish");
  const forged = await rt.token({ subject: "alice" }, APP);
  const [head, body] = forged.split(".");
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  assert.equal(await refused(withToken(`${head}.${Buffer.from(JSON.stringify({ ...claims, sub: "bob" })).toString("base64url")}.${forged.split(".")[2]}`)), "Token signature does not verify");
  assert.equal(await refused(withToken(await rt.token({ subject: "alice" }, APP, { claims: { iss: "https://evil.test" } }))), "Token is from another issuer");
  assert.equal(await refused(withToken(await rt.token({ subject: "alice" }, APP, { header: { alg: "none" } }))), "Token is not an EdDSA token with a key id");
  assert.equal(await refused(withToken("not-a-token")), "Malformed token");

  // MCP's protected-resource metadata names the runtime; only POST speaks MCP.
  const metadata = await handler(new Request("https://app.test/.well-known/oauth-protected-resource/mcp"));
  assert.deepEqual(await metadata.json(), { resource: APP, authorization_servers: [rt.url], bearer_methods_supported: ["header"], resource_name: "agent-runtime tools" });
  assert.equal((await handler(new Request(APP))).status, 405);
});

test("serveTools accepts a 1 MiB CallToolResult and explains an extra UTF-8 byte", async () => {
  const rt = await testRuntime();
  const result = { content: [{ type: "text", text: "雪" }] };
  result.content[0].text += "a".repeat(1_048_576 - Buffer.byteLength(JSON.stringify(result)));
  const handler = serveTools({ listTools: () => [], callTool: async () => result }, rt.options);
  const call = () => rt.callTool(handler, APP, "report", {}, {});
  assert.deepEqual(await call(), result);
  result.content[0].text += "a";
  await assert.rejects(call(), /CallToolResult.*1048577 bytes.*limit 1048576 bytes.*page.*file/);
});

test("serveTools distinguishes malformed CallToolResult from a size error and permits input_required", async () => {
  const rt = await testRuntime();
  const handler = serveTools({
    listTools: () => [],
    callTool: async name => name === "ask" ? { resultType: "input_required" } : { content: "invalid" } as never,
  }, rt.options);
  assert.deepEqual(await rt.callTool(handler, APP, "ask", {}, {}), { resultType: "input_required" });
  const request = await rt.request(APP, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "malformed" } });
  const { error } = await (await handler(request)).json() as { error: { code: number; message: string } };
  assert.equal(error.code, -32603);
  assert.match(error.message, /CallToolResult.*content array.*input_required/);
  assert.doesNotMatch(error.message, /bytes|limit|too large/);
});

test("serveTools explains oversized tool JSON and oversized MCP results after wrapping", async () => {
  const rt = await testRuntime();
  const handler = serveTools({
    raw: tool({ description: "Raw", input: schema.Object({}), execute: () => "x".repeat(1_048_575) }),
    // Object results appear both as JSON text and in structuredContent.
    wrapped: tool({ description: "Wrapped", input: schema.Object({}), execute: () => ({ data: "x".repeat(524_288) }) }),
  }, rt.options);
  await assert.rejects(rt.callTool(handler, APP, "raw", {}, {}), /Tool result.*1048577 bytes.*limit 1048576 bytes.*page.*file/);
  await assert.rejects(rt.callTool(handler, APP, "wrapped", {}, {}), /CallToolResult.*limit 1048576 bytes.*page.*file/);
});

test("runtimeAuth gives MCP SDK servers the same identity; verifyRuntimeToken checks tokens directly", async () => {
  const rt = await testRuntime();
  const request = await rt.request(APP, {}, { subject: "alice", context: { team: "acme" } });
  const auth = await runtimeAuth(request, rt.options);
  assert.equal(runtimeIdentity({ authInfo: auth })!.user, "alice");
  assert.equal(auth.clientId, "client_test");
  const identity = await verifyRuntimeToken(await rt.token({ actor: "bob" }, "https://app.test/mcp/"), { ...rt.options, audience: APP });
  assert.equal(identity.user, "bob", "a trailing slash on either side still matches");
  const child = await verifyRuntimeToken(await rt.token({ parentAgentId: "client_parent", rootAgentId: "client_root" }, APP), { ...rt.options, audience: APP });
  assert.deepEqual([child.parentAgentId, child.rootAgentId], ["client_parent", "client_root"], "a sub-agent's run names its parent and root");
  await assert.rejects(runtimeAuth(new Request(APP), rt.options), RuntimeTokenError);
});

test("nodeListener checks tokens against the URL the runtime called, behind a proxy that ends TLS", async t => {
  const runtime = await testRuntime();
  const handler = serveTools(todoTools(todos), runtime.options);
  const server = createServer(nodeListener(handler, { trustProxy: true }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (audience: string, headers: Record<string, string> = {}) => (await fetch(`${local}/mcp`, {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_todos", arguments: {} } }),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await runtime.token({ subject: "alice", context: { team: "acme" } }, audience)}`, ...headers },
  })).status;
  // The runtime signed for https://tools.example.com/mcp; the proxy forwarded plain HTTP to this server.
  assert.equal(await call("https://tools.example.com/mcp", { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "tools.example.com" }), 200);
  assert.equal(await call("https://tools.example.com/mcp", { "X-Forwarded-Proto": "https, http", "X-Forwarded-Host": "tools.example.com, internal" }), 200);
  assert.equal(await call("https://tools.example.com/mcp"), 401, "without the proxy's headers it is another URL");
  assert.equal(await call(`${local}/mcp`), 200);
});

test("a token from another tenant is refused, whatever it says about the user; tenant is required", async () => {
  const rt = await testRuntime();
  const handler = serveTools(todoTools(todos), rt.options); // tenant "test"
  // Another tenant's agent, pointed at this server, claiming to act for alice.
  const forged = await rt.request(APP, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_todos", arguments: {} } }, { tenant: "mallory", subject: "alice", context: { team: "acme" } });
  const refused = await handler(forged);
  assert.equal(refused.status, 401);
  assert.match((await refused.json() as { error: string }).error, /another tenant/);
  await assert.rejects(verifyRuntimeToken(await rt.token({ tenant: "mallory" }, APP), { ...rt.options, audience: APP }), /another tenant/);
  assert.ok(await verifyRuntimeToken(await rt.token({ tenant: "b" }, APP), { ...rt.options, tenant: ["a", "b"], audience: APP }), "an allow-list");
  const { tenant: _tenant, ...without } = rt.options;
  assert.throws(() => serveTools(todoTools(todos), without as never), /tenant: your tenant's id/);
  await assert.rejects(verifyRuntimeToken(await rt.token({}, APP), { ...without, audience: APP } as never), /tenant: your tenant's id/);
  await assert.rejects(runtimeAuth(await rt.request(APP, {}), without as never), /tenant: your tenant's id/);
});

test("the hosted runtime signs as https://agents.camelai.dev whichever of its URLs a server names", async () => {
  for (const url of ["https://run.camelai.com", "https://agents.camelai.dev"]) {
    const rt = await testRuntime({ url });
    const hosted = await rt.token({ subject: "alice" }, APP, { claims: { iss: "https://agents.camelai.dev" } });
    assert.equal((await verifyRuntimeToken(hosted, { ...rt.options, audience: APP })).subject, "alice", url);
    await assert.rejects(verifyRuntimeToken(await rt.token({}, APP, { claims: { iss: "https://run.camelai.com" } }), { ...rt.options, audience: APP }), /another issuer/, url);
    const metadata = await serveTools(todoTools([]), rt.options)(new Request("https://app.test/.well-known/oauth-protected-resource/mcp"));
    assert.deepEqual((await metadata.json() as any).authorization_servers, ["https://agents.camelai.dev"], url);
  }
});

test("nodeListener trusts X-Forwarded-Proto and -Host only when told to", async t => {
  const rt = await testRuntime();
  const listen = async (options: Parameters<typeof nodeListener>[1]) => {
    const server = createServer(nodeListener(serveTools(todoTools(todos), rt.options), options));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  const call = async (base: string, audience: string, headers: Record<string, string>) => (await fetch(`${base}/mcp`, {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_todos", arguments: {} } }),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await rt.token({ subject: "alice", context: { team: "acme" } }, audience)}`, ...headers },
  })).status;
  const forwarded = { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "tools.example.com" };
  const plain = await listen({});
  assert.equal(await call(plain, "https://tools.example.com/mcp", forwarded), 401, "by default a client cannot choose the audience with headers");
  assert.equal(await call(plain, `${plain}/mcp`, forwarded), 200, "the socket's own address is the audience");
  assert.equal(await call(await listen({ trustProxy: true }), "https://tools.example.com/mcp", forwarded), 200);
  assert.equal(await call(await listen({ origin: "https://tools.example.com" }), "https://tools.example.com/mcp", {}), 200);
});

test("nodeListener streams a response: an SSE body's chunks arrive as they are written", async t => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const handler = async () => new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("data: first\n\n"));
      await release.promise;
      controller.enqueue(new TextEncoder().encode("data: second\n\n"));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
  const server = createServer(nodeListener(handler));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/events`;
  const reader = await Promise.race([fetch(url).then(response => response.body!.getReader()), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the headers were held back")), 2000))]);
  const first = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the first chunk was held back")), 2000))]);
  assert.equal(new TextDecoder().decode(first.value), "data: first\n\n");
  release.resolve();
  let rest = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += new TextDecoder().decode(chunk.value);
  assert.equal(rest, "data: second\n\n");
});

test("serveTools lists each caller its own tools: a function of identity, or a ToolServer whose listTools gets the context", async () => {
  const rt = await testRuntime();
  const ping = tool({ description: "Ping", input: schema.Object({}), execute: () => "pong" });
  const admin = tool({ description: "Admin only", input: schema.Object({}), execute: () => "done" });
  const listed = async (handler: (request: Request) => Promise<Response>, context: Record<string, unknown>) =>
    ((await (await handler(await rt.request(APP, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { subject: "u", context }))).json()) as any).result.tools.map((entry: any) => entry.name);
  const byRole = serveTools((identity): Tools => identity.context.role === "admin" ? { ping, admin } : { ping }, rt.options);
  assert.deepEqual(await listed(byRole, { role: "admin" }), ["ping", "admin"]);
  assert.deepEqual(await listed(byRole, { role: "member" }), ["ping"]);
  // A member's call to a tool it is not offered is refused, as an unknown tool.
  await assert.rejects(rt.callTool(byRole, APP, "admin", {}, { subject: "u", context: { role: "member" } }), /missing/);
  assert.equal((await rt.callTool(byRole, APP, "admin", {}, { subject: "u", context: { role: "admin" } })).isError, undefined);

  const seen: unknown[] = [];
  const custom = serveTools({ listTools: context => { seen.push(context?.identity?.context); return []; }, callTool: async () => ({ content: [] }) }, rt.options);
  await listed(custom, { org: "acme" });
  assert.deepEqual(seen, [{ org: "acme" }]);
});

test("an abandoned cold fetch never blocks a second request", { timeout: 3000 }, async () => {
  const rt = await testRuntime();
  let calls = 0;
  const options = { ...rt.options, audience: APP, fetch: async () => {
    if (++calls === 1) return new Promise<Response>(() => {});
    return Response.json({ keys: [rt.jwk] });
  } };
  const token = await rt.token({ subject: "alice" }, APP);
  void verifyRuntimeToken(token, options);
  assert.equal((await verifyRuntimeToken(token, options)).user, "alice");
  assert.equal(calls, 2);
});

test("JWKS failures are sanitized, retryable and never cached as keys", async () => {
  const rt = await testRuntime();
  let cancelled = false;
  const failures = [
    () => { throw new Error("private network details"); },
    () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 502 }),
    () => new Response("not json"),
    () => Response.json({}),
    () => Response.json({ keys: [{ ...rt.jwk, x: "bad" }] }),
  ];
  const options = { ...rt.options, fetch: async () => failures.shift()?.() ?? Response.json({ keys: [rt.jwk] }) };
  const handler = serveTools({}, options);
  const request = () => rt.request(APP, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {});
  while (failures.length) {
    const response = await handler(await request());
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "10");
    assert.deepEqual(await response.json(), { error: "Runtime keys unavailable" });
  }
  assert.equal(cancelled, true);
  assert.equal((await handler(await request())).status, 200);
  await assert.rejects(runtimeAuth(await request(), { ...options, fetch: async () => { throw Error("private"); } }),
    error => error instanceof RuntimeTokenError && error.toResponse().status === 503);
});

test("malformed signatures return JSON and cannot escape verification", async () => {
  const rt = await testRuntime();
  const handler = serveTools({}, rt.options);
  const request = await rt.request(APP, {}, {});
  request.headers.set("Authorization", request.headers.get("Authorization")!.replace(/\.[^.]+$/, ".!"));
  const response = await handler(request);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Token signature does not verify" });
});

test("completed probes throttle misses and failures never renew stale keys", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const rt = await testRuntime();
  let calls = 0;
  const options = { ...rt.options, audience: APP, fetch: async () => {
    if (++calls >= 2 && calls <= 4) throw Error("offline");
    return Response.json({ keys: [rt.jwk] });
  } };
  const known = await rt.token({}, APP, { expiresIn: 600 });
  const unknown = await rt.token({}, APP, { header: { kid: "rotated" }, expiresIn: 600 });
  await verifyRuntimeToken(known, options);
  t.mock.timers.tick(10_000);
  await assert.rejects(verifyRuntimeToken(unknown, options), /does not publish/);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  const miss = () => assert.rejects(verifyRuntimeToken(unknown, options), /unavailable/);
  await Promise.all([miss(), miss()]);
  assert.equal(calls, 3, "overlapping requests fetch independently");
  await miss();
  assert.equal(calls, 3, "a completed failure throttles further probes");
  t.mock.timers.tick(290_000);
  await assert.rejects(verifyRuntimeToken(known, options), /unavailable/);
  assert.equal(calls, 4);
  await verifyRuntimeToken(known, options);
  await verifyRuntimeToken(known, options);
  assert.equal(calls, 5, "a successful retry refreshes the expired cache");
});

test("unexpected verification errors fail closed without exposing the exception", async t => {
  const log = t.mock.method(console, "error", () => {});
  const rt = await testRuntime();
  const handler = serveTools({}, {
    ...rt.options,
    get audience(): string { throw new Error("private configuration"); },
  });
  const response = await handler(await rt.request(APP, {}, {}));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Token verification failed" });
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [["serveTools: unexpected runtime token verification error"]]);
});

for (const state of ["cold", "expired", "rotation"]) {
  for (const newerFirst of [false, true]) {
    test(`${state} JWKS refresh: ${newerFirst ? "newer" : "older"} fetch finishes first`, async t => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const [old, rotated] = await Promise.all([testRuntime(), testRuntime()]);
      const oldToken = await old.token({ subject: "alice" }, APP, { expiresIn: 600 });
      const newToken = await rotated.token({ subject: "bob" }, APP, { expiresIn: 600 });
      const first = Promise.withResolvers<Response>();
      const second = Promise.withResolvers<Response>();
      const pending = [first.promise, second.promise];
      const jwks = (rt: typeof old) => Response.json({ keys: [rt.jwk] });
      if (state !== "cold") pending.unshift(Promise.resolve(jwks(old)));
      let calls = 0;
      const options = { ...old.options, audience: APP, fetch: () => pending[calls++] };
      if (state !== "cold") {
        await verifyRuntimeToken(oldToken, options);
        t.mock.timers.tick(state === "expired" ? 300_001 : 10_001);
      }
      // Disjoint snapshots ensure neither request silently substitutes the other's keys.
      const earlier = state === "rotation" ? await testRuntime() : old;
      const a = verifyRuntimeToken(await earlier.token({ subject: "alice" }, APP), options);
      const b = verifyRuntimeToken(newToken, options);
      assert.equal(calls, pending.length);
      const finishA = async () => {
        first.resolve(jwks(earlier));
        assert.equal((await a).user, "alice");
      };
      const finishB = async () => {
        second.resolve(jwks(rotated));
        assert.equal((await b).user, "bob");
      };
      for (const finish of newerFirst ? [finishB, finishA] : [finishA, finishB]) await finish();
      assert.equal((await verifyRuntimeToken(newToken, options)).user, "bob");
      await assert.rejects(verifyRuntimeToken(oldToken, options), /does not publish/);
      assert.equal(calls, pending.length, "the newest snapshot is cached and throttles unknown keys");
    });
  }
}
