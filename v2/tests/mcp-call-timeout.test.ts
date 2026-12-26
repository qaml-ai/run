import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test, type TestContext } from "node:test";
import { McpClient } from "@earendil-works/pi-mcp";
import { slowCallCeilingMs } from "../worker/src/lib/codemode-park-policy.ts";
import { createSafeMcpFetch, invokeMcpToolTaskAugmented, type DiscoveredMcpToolMeta } from "../worker/src/lib/mcp-tasks.ts";
import { discoverMcpTools, invokeMcpTool } from "../worker/src/mcp.ts";
import { createCamelRunMcpExtension } from "../worker/src/pi/extensions.ts";
import type { AgentConfig, Env } from "../worker/src/types.ts";

const env = {
  TOOL_IDENTITY_ISSUER: "https://issuer.example.com",
  TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }), kid: "fixture" }),
} as Env;
const server = { name: "compute", url: "https://compute.example.com/mcp", auth: { type: "runtime" } } as const;
const agent = { id: "a", tenantId: "t", mcpServers: [server] } as AgentConfig;

// Observe deadlines at the fetch boundary without waiting minutes.
function fixture(t: TestContext) {
  let ms = 0;
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (delay: number) => {
    ms = delay;
    return timeout(delay);
  });
  const calls: Array<{ ms: number; args: unknown }> = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    if (!init?.body) return new Response(null, { status: 202 });
    const rpc = JSON.parse(String(init.body));
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    if (rpc.method === "initialize") {
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    }
    if (rpc.method === "tools/list") {
      assert.equal(ms, 15_000);
      return reply({ tools: [
        { name: "exec", inputSchema: { type: "object", properties: { timeoutMs: { type: "number" } } } },
        { name: "fixed", inputSchema: { type: "object" }, _meta: { "agent-runtime/timeoutMs": 540_000 } },
      ] });
    }
    assert.equal(rpc.method, "tools/call");
    calls.push({ ms, args: rpc.params.arguments });
    return reply({ content: [{ type: "text", text: "Command timed out after 900000ms. Partial output." }] });
  };
  return { calls, identity: { env, agent, fetch } };
}

test("signed tools/call leaves time for project I/O, preserves arguments and returns the tool's own timeout", async (t) => {
  const { calls, identity } = fixture(t);
  const [tool] = await discoverMcpTools(env, agent, undefined, identity);
  for (const timeoutMs of [540_000, 900_000]) {
    const args = { timeoutMs };
    assert.match(String(await invokeMcpTool(tool!, args, identity)), /Partial output/);
    assert.deepEqual(calls.at(-1), { ms: timeoutMs + 720_000, args });
  }
});

test("only a finite numeric timeoutMs above 300s extends the default", async (t) => {
  const { calls, identity } = fixture(t);
  const [tool] = await discoverMcpTools(env, agent, undefined, identity);
  for (const timeoutMs of [undefined, null, 0, -1, 299_999, 300_000, "900000", NaN, Infinity]) {
    await invokeMcpTool(tool!, { timeoutMs }, identity);
    assert.equal(calls.at(-1)?.ms, 300_000);
  }
  for (const callTimeoutMs of [-1, 0, 300_000, NaN, Infinity]) {
    await invokeMcpTool({ ...tool!, callTimeoutMs }, {}, identity);
    assert.equal(calls.at(-1)?.ms, 300_000);
  }
  await invokeMcpTool(tool!, Object.create({ timeoutMs: 900_000 }), identity);
  assert.deepEqual(calls.at(-1), { ms: 300_000, args: {} });
  await invokeMcpTool({ ...tool!, callTimeoutMs: Infinity }, { timeoutMs: 300_001 }, identity);
  assert.equal(calls.at(-1)?.ms, 1_020_001);
});

test("oversized arguments and declarations clamp the transport and still dispatch unchanged", async (t) => {
  const { calls, identity } = fixture(t);
  const [tool] = await discoverMcpTools(env, agent, undefined, identity);
  const timeouts = [960_000, 960_001, 1_500_001, Number.MAX_VALUE];
  for (const timeoutMs of timeouts) {
    await invokeMcpTool(tool!, { timeoutMs }, identity);
    assert.deepEqual(calls.at(-1), { ms: 1_680_000, args: { timeoutMs } });
  }
  await invokeMcpTool({ ...tool!, callTimeoutMs: 1_680_001 }, {}, identity);
  assert.deepEqual(calls.at(-1), { ms: 1_680_000, args: {} });
  assert.equal(calls.length, timeouts.length + 1);
});

test("unsigned stateless fallback honors caller timeouts and ignores server timeout hints", async (t) => {
  const { calls, identity } = fixture(t);
  const unsigned = { ...agent, mcpServers: [{ name: server.name, url: server.url }] };
  const ext = await createCamelRunMcpExtension({
    env, agent: unsigned,
    fetch: (url, init) => JSON.parse(String(init?.body ?? "{}")).method === "initialize"
      ? Promise.resolve(new Response(null, { status: 404 }))
      : identity.fetch(url, init),
  });
  const fixed = ext.tools!.find(tool => tool.name === "compute__fixed")!;
  const exec = ext.tools!.find(tool => tool.name === "compute__exec")!;
  await fixed.execute({}, { callId: "c" } as never, {} as never);
  await exec.execute({ timeoutMs: 540_000 }, { callId: "d" } as never, {} as never);
  assert.deepEqual(calls.map(c => c.ms), [300_000, 1_260_000]);
});

test("signed tool metadata supplies a total deadline for fixed-duration tools, including task creation", async (t) => {
  const { calls, identity } = fixture(t);
  let meta: DiscoveredMcpToolMeta[] = [];
  const ext = await createCamelRunMcpExtension({ ...identity, onToolsDiscovered: (tools) => { meta = tools; } });
  const tool = ext.tools!.find(tool => tool.name === "compute__fixed")!;
  await tool.execute({}, { callId: "c" } as never, {} as never);
  const fixed = meta.find(tool => tool.remoteName === "fixed")!;
  await invokeMcpToolTaskAugmented(fixed, {}, identity);
  await invokeMcpToolTaskAugmented(fixed, { timeoutMs: 900_000 }, identity);
  await invokeMcpToolTaskAugmented(fixed, { timeoutMs: 960_001 }, identity);
  assert.deepEqual(calls.map(c => c.ms), [540_000, 540_000, 1_620_000, 1_680_000]);
});

test("Streamable HTTP extends the client and fetch deadlines only for the opted-in call", async (t) => {
  const { calls, identity } = fixture(t);
  const deadlines: Array<number | undefined> = [];
  const call = McpClient.prototype.callTool;
  t.mock.method(McpClient.prototype, "callTool", function (this: McpClient, ...args: Parameters<typeof call>) {
    deadlines.push(this.options.requestTimeoutMs);
    return call.apply(this, args);
  });
  const unsigned = { ...agent, mcpServers: [{ name: server.name, url: server.url }] };
  const extended: number[] = [];
  const ext = await createCamelRunMcpExtension({
    ...identity, agent: unsigned,
    onLongCall: (_id, ms) => { extended.push(ms); return undefined; },
  });
  const tool = ext.tools!.find(tool => tool.name === "compute__exec")!;
  await tool.execute({ timeoutMs: 900_000 }, {} as never, {} as never);
  await tool.execute({ timeoutMs: 960_001 }, {} as never, {} as never);
  await tool.execute({ timeoutMs: 300_000 }, {} as never, {} as never);
  await tool.execute({}, {} as never, {} as never);
  assert.deepEqual(extended, [1_620_000, 1_680_000]);
  assert.deepEqual(deadlines, [1_620_000, 1_680_000, 300_000, 300_000]);
  assert.deepEqual(calls.map(c => c.ms), deadlines);
});

test("MCP workflow hard ceiling follows the transport, browser stays unchanged", () => {
  const args = { timeoutMs: 900_000 };
  assert.equal(slowCallCeilingMs({ toolName: "compute__exec", extensionName: "camelrun-mcp", args }), 1_630_000);
  assert.equal(slowCallCeilingMs({ toolName: "compute__exec", extensionName: "camelrun-mcp", args: { timeoutMs: 960_001 } }), 1_690_000);
  assert.equal(slowCallCeilingMs({ toolName: "compute__fixed", extensionName: "camelrun-mcp", mcpTimeoutMs: 1_680_001 }), 1_690_000);
  assert.equal(slowCallCeilingMs({ toolName: "browser_open", extensionName: "camelrun-browser", args }), 310_000);
});

test("MCP fetch respects both caller and transport cancellation on a long call", async () => {
  for (const source of ["caller", "transport"]) {
    const caller = new AbortController();
    const transport = new AbortController();
    const safeFetch = createSafeMcpFetch(env, 1_620_000, async (_url, init) => {
      const reason = new Error(source);
      (source === "caller" ? caller : transport).abort(reason);
      assert.equal(init?.signal?.reason, reason);
      return Response.json({});
    }, caller.signal);
    await safeFetch(server.url, { signal: transport.signal });
  }
});
