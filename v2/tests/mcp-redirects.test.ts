/**
 * MCP HTTP follows redirects (`lib/mcp-redirect.ts`): every hop through the SSRF guard and the agent's network policy,
 * at most MAX_MCP_REDIRECTS hops, and the Authorization, vault and custom headers only on the server's own origin.
 * Webhook tools still refuse every redirect.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { test } from "node:test";
import { boundResponseBody } from "../worker/src/lib/egress.ts";
import { fetchMcpWithRedirects, MAX_MCP_REDIRECTS, McpRedirectError, type McpCredentialsDropped } from "../worker/src/lib/mcp-redirect.ts";
import { invokeMcpTool } from "../worker/src/mcp.ts";
import { createCamelRunMcpExtension } from "../worker/src/pi/extensions.ts";
import { callWebhookTool } from "../worker/src/pi/tool-guards.ts";
import { ApiError, type AgentConfig, type Env } from "../worker/src/types.ts";

const PROD = { CAMELFS_BACKEND: "cloudflare" } as const;
const SERVER = { name: "docs", url: "https://mcp.example.com/mcp" };

type Hit = { url: string; method: string; headers: Record<string, string>; body: string | null };

/** A fake fetcher: `routes` maps a URL to its response; every request is recorded. */
function fakeFetch(routes: Record<string, () => Response>) {
  const hits: Hit[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    hits.push({ url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : null });
    assert.equal(init?.redirect, "manual");
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route();
  };
  return { fetcher, hits };
}

const moved = (location: string, status = 307) => () => new Response("moved", { status, headers: { location } });
const ok = () => Response.json({ jsonrpc: "2.0", id: 1, result: {} });

const POST: RequestInit = {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    authorization: "Bearer fixture-token",
    "x-api-key": "fixture-custom",
  },
  body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
};

test("an MCP server cannot reflect a native bearer into a redirect, session or streamed tool result", async () => {
  const token = crypto.randomUUID();
  const reflected = (error: unknown) => error instanceof Error && error.message === "MCP server reflected a credential";
  for (const reply of [
    moved("https://elsewhere.example/" + token),
    () => new Response(null, { headers: { "mcp-session-id": token } }),
  ]) {
    const { fetcher, hits } = fakeFetch({ [SERVER.url]: reply });
    await assert.rejects(() => fetchMcpWithRedirects(fetcher, SERVER.url, POST, { env: PROD, server: SERVER, token }), reflected);
    assert.equal(hits.length, 1);
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of ["data: " + token.slice(0, 10), token.slice(10)]) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
  await assert.rejects(() => boundResponseBody(new Response(body), 1024, token).text(), reflected);
});

test("a same-origin 307 keeps the method, body and every header", async () => {
  const { fetcher, hits } = fakeFetch({
    "https://mcp.example.com/mcp": moved("/mcp/"),
    "https://mcp.example.com/mcp/": ok,
  });
  const dropped: McpCredentialsDropped[] = [];
  const res = await fetchMcpWithRedirects(fetcher, SERVER.url, POST, { env: PROD, server: SERVER, onCredentialsDropped: (e) => dropped.push(e) });
  assert.equal(res.status, 200);
  assert.equal(hits.length, 2);
  assert.equal(hits[1]!.method, "POST");
  assert.equal(hits[1]!.body, POST.body);
  assert.equal(hits[1]!.headers.authorization, "Bearer fixture-token");
  assert.equal(hits[1]!.headers["x-api-key"], "fixture-custom");
  assert.deepEqual(dropped, []);
});

test("a cross-origin hop drops the credentials and custom headers, keeps the protocol headers, and reports it", async () => {
  const { fetcher, hits } = fakeFetch({
    "https://mcp.example.com/mcp": moved("https://api.other.example/mcp", 308),
    "https://api.other.example/mcp": ok,
  });
  const dropped: McpCredentialsDropped[] = [];
  const res = await fetchMcpWithRedirects(fetcher, SERVER.url, POST, { env: PROD, server: SERVER, onCredentialsDropped: (e) => dropped.push(e) });
  assert.equal(res.status, 200);
  const last = hits[1]!;
  assert.equal(last.body, POST.body);
  assert.equal(last.headers.authorization, undefined);
  assert.equal(last.headers["x-api-key"], undefined);
  assert.equal(last.headers["content-type"], "application/json");
  assert.equal(last.headers["mcp-protocol-version"], "2025-06-18");
  assert.deepEqual(dropped, [
    { server: "docs", fromOrigin: "https://mcp.example.com", toOrigin: "https://api.other.example", headers: ["authorization", "x-api-key"] },
  ]);
});

test("a hop back to the server's origin gets its credentials again", async () => {
  const { fetcher, hits } = fakeFetch({
    "https://mcp.example.com/mcp": moved("https://cdn.example.net/bounce"),
    "https://cdn.example.net/bounce": moved("https://mcp.example.com/v2/mcp"),
    "https://mcp.example.com/v2/mcp": ok,
  });
  await fetchMcpWithRedirects(fetcher, SERVER.url, POST, { env: PROD, server: SERVER });
  assert.equal(hits[1]!.headers.authorization, undefined);
  assert.equal(hits[2]!.headers.authorization, "Bearer fixture-token");
});

test("a 401 from another origin says the credentials were not sent", async () => {
  const { fetcher } = fakeFetch({
    "https://mcp.example.com/mcp": moved("https://api.other.example/mcp"),
    "https://api.other.example/mcp": () => new Response("no", { status: 401 }),
  });
  await assert.rejects(
    () => fetchMcpWithRedirects(fetcher, SERVER.url, POST, { env: PROD, server: SERVER }),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "mcp_redirect_credentials_dropped" &&
      err.message.includes("https://api.other.example") &&
      err.message.includes("authorization") &&
      !err.message.includes("fixture-token"),
  );
});

test("a redirect to a private or loopback address is refused before it is sent", async () => {
  for (const target of ["https://10.0.0.5/mcp", "http://127.0.0.1:8787/internal", "https://169.254.169.254/latest", "https://metadata.google.internal/"]) {
    const { fetcher, hits } = fakeFetch({ "https://mcp.example.com/mcp": moved(target) });
    await assert.rejects(
      () => fetchMcpWithRedirects(fetcher, SERVER.url, POST, { env: PROD, server: SERVER }),
      (err: unknown) => err instanceof McpRedirectError && err.code === "mcp_redirect_refused" && err.message.includes("outbound guard"),
      target,
    );
    assert.equal(hits.length, 1, `${target} must never be fetched`);
  }
  // The configured URL itself is still refused as before (invalid_webhook_url), with nothing sent.
  const { fetcher, hits } = fakeFetch({});
  await assert.rejects(
    () => fetchMcpWithRedirects(fetcher, "https://10.0.0.5/mcp", POST, { env: PROD, server: { name: "x", url: "https://10.0.0.5/mcp" } }),
    (err: unknown) => err instanceof ApiError && err.code === "invalid_webhook_url",
  );
  assert.equal(hits.length, 0);
});

test(`at most ${MAX_MCP_REDIRECTS} hops`, async () => {
  const chain = (n: number) => {
    const routes: Record<string, () => Response> = {};
    for (let i = 0; i < n; i++) routes[`https://mcp.example.com/${i === 0 ? "mcp" : `h${i}`}`] = moved(`/h${i + 1}`);
    routes[`https://mcp.example.com/h${n}`] = ok;
    return fakeFetch(routes);
  };
  const atCap = chain(MAX_MCP_REDIRECTS);
  assert.equal((await fetchMcpWithRedirects(atCap.fetcher, SERVER.url, POST, { env: PROD, server: SERVER })).status, 200);
  assert.equal(atCap.hits.length, MAX_MCP_REDIRECTS + 1);

  const over = chain(MAX_MCP_REDIRECTS + 1);
  await assert.rejects(
    () => fetchMcpWithRedirects(over.fetcher, SERVER.url, POST, { env: PROD, server: SERVER }),
    (err: unknown) => err instanceof McpRedirectError && err.code === "mcp_redirect_limit",
  );
  assert.equal(over.hits.length, MAX_MCP_REDIRECTS + 1);
});

test("under a network policy a hop to another host must be on allowedHosts", async () => {
  const network = { allowedHosts: ["*.allowed.example"] };
  const refused = fakeFetch({ "https://mcp.example.com/mcp": moved("https://evil.example/mcp") });
  await assert.rejects(
    () => fetchMcpWithRedirects(refused.fetcher, SERVER.url, POST, { env: PROD, server: SERVER, network }),
    (err: unknown) => err instanceof McpRedirectError && err.message.includes("evil.example is not in this agent's allowed hosts"),
  );
  assert.equal(refused.hits.length, 1);

  // The configured server's own host need not be listed; an allowed host is followed.
  const allowed = fakeFetch({
    "https://mcp.example.com/mcp": moved("/mcp/"),
    "https://mcp.example.com/mcp/": moved("https://eu.allowed.example/mcp"),
    "https://eu.allowed.example/mcp": ok,
  });
  assert.equal((await fetchMcpWithRedirects(allowed.fetcher, SERVER.url, POST, { env: PROD, server: SERVER, network })).status, 200);
});

test("a POST is followed only on 307 and 308; a GET on any redirect", async () => {
  for (const status of [301, 302, 303]) {
    const { fetcher, hits } = fakeFetch({ "https://mcp.example.com/mcp": moved("/mcp/", status) });
    await assert.rejects(
      () => fetchMcpWithRedirects(fetcher, SERVER.url, POST, { env: PROD, server: SERVER }),
      (err: unknown) => err instanceof McpRedirectError && err.message.includes(`HTTP ${status}`) && err.message.includes("only 307 and 308"),
    );
    assert.equal(hits.length, 1);
  }
  const { fetcher, hits } = fakeFetch({ "https://mcp.example.com/mcp": moved("/mcp/", 301), "https://mcp.example.com/mcp/": ok });
  assert.equal((await fetchMcpWithRedirects(fetcher, SERVER.url, { method: "GET" }, { env: PROD, server: SERVER })).status, 200);
  assert.equal(hits[1]!.method, "GET");
});

test("webhook tools still refuse every redirect", async () => {
  const { fetcher, hits } = fakeFetch({ "https://hooks.example.com/tool": moved("/tool/") });
  await assert.rejects(
    () =>
      callWebhookTool(
        { name: "hook", description: "d", parameters: { type: "object" }, url: "https://hooks.example.com/tool" } as never,
        {},
        { env: PROD, agentId: "agt", runId: "run", fetcher },
      ),
    (err: unknown) => err instanceof TypeError && String(err.cause).includes("unexpected redirect"),
  );
  assert.equal(hits.length, 1);
});

// ---- Against real local MCP servers (loopback is allowed outside production) ----

function agentConfig(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    id: "agt_mcp_redirects",
    tenantId: "tnt_mcp_redirects",
    key: "mcp-redirects",
    model: "mock/default",
    instructions: "t",
    builtins: [],
    tools: [],
    mcpServers: [],
    queue: { mode: "each", windowMs: 0 },
    repoId: null,
    lineage: null,
    branch: "refs/heads/main",
    spendLimitUsd: 1,
    idleTtlSeconds: 300,
    dreaming: { enabled: false, idleSeconds: 3600 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as AgentConfig;
}

/** A JSON-only MCP server; `redirect` answers a path with a 307 to another URL. Records each request's headers. */
async function mcpServer(redirect: (path: string) => string | null) {
  const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = [];
  const server: Server = createServer((req, res) => {
    const path = req.url ?? "/";
    seen.push({ path, headers: req.headers });
    const to = redirect(path);
    if (to) {
      res.writeHead(307, { location: to });
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      const msg = JSON.parse(raw) as { id?: number; method: string };
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "lookup", description: "Look up", inputSchema: { type: "object", properties: {} } }] }
            : { content: [{ type: "text", text: "found" }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

test("a pi-mcp transport follows a trailing-slash 307 with its headers, and loses them across origins", async (t) => {
  const env = {} as Env;
  const target = await mcpServer(() => null);
  t.after(target.close);
  const origin = await mcpServer((path) => (path === "/mcp" ? "/mcp/" : path === "/moved" ? `${target.url}/mcp` : null));
  t.after(origin.close);

  // Same origin: discovered and called through the 307, Authorization on every hop.
  const same = await createCamelRunMcpExtension({
    env,
    agent: agentConfig({ mcpServers: [{ name: "docs", url: `${origin.url}/mcp`, headers: { Authorization: "Bearer fixture-token" } }] }),
    onDiscoveryError: (name, error) => assert.fail(`${name}: ${String(error)}`),
  });
  assert.deepEqual(same.tools?.map((tool) => tool.name), ["docs__lookup"]);
  const finalHops = origin.seen.filter((s) => s.path === "/mcp/");
  assert.ok(finalHops.length > 0);
  for (const hop of finalHops) assert.equal(hop.headers.authorization, "Bearer fixture-token");

  // Another origin: discovered, but the Authorization header never reaches it; one report per run and origin.
  const dropped: McpCredentialsDropped[] = [];
  const cross = await createCamelRunMcpExtension({
    env,
    agent: agentConfig({ mcpServers: [{ name: "moved", url: `${origin.url}/moved`, headers: { Authorization: "Bearer fixture-token", "X-Team": "a" } }] }),
    getRunId: () => "run_1",
    onCredentialsDropped: (e) => dropped.push(e),
    onDiscoveryError: (name, error) => assert.fail(`${name}: ${String(error)}`),
  });
  assert.deepEqual(cross.tools?.map((tool) => tool.name), ["moved__lookup"]);
  assert.ok(target.seen.length > 0);
  for (const hop of target.seen) {
    assert.equal(hop.headers.authorization, undefined);
    assert.equal(hop.headers["x-team"], undefined);
  }
  assert.equal(dropped.length, 1);
  assert.deepEqual(dropped[0]!.headers, ["authorization", "x-team"]);
  assert.equal(dropped[0]!.toOrigin, target.url);
});

test("the stateless JSON-RPC path (signed runtime servers) follows a same-origin 307", async (t) => {
  const srv = await mcpServer((path) => (path === "/rpc" ? "/rpc/" : null));
  t.after(srv.close);
  const result = await invokeMcpTool(
    {
      qualifiedName: "srv__lookup",
      remoteName: "lookup",
      server: { name: "srv", url: `${srv.url}/rpc`, headers: { "X-Team": "a" } },
      schema: { name: "srv__lookup", description: "t", parameters: { type: "object", properties: {} } },
    },
    {},
    { env: {} as Env, agent: agentConfig({}) },
  );
  assert.equal(result, "found");
  const final = srv.seen.find((s) => s.path === "/rpc/");
  assert.equal(final?.headers["x-team"], "a");
});
