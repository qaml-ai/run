import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { CamelFsClient } from "../worker/src/camelfs.ts";
import { ApiError } from "../worker/src/types.ts";

type ClientEnv = ConstructorParameters<typeof CamelFsClient>[0];
const clientFor = (url: string) =>
  new CamelFsClient({ CAMELFS_URL: url, CAMELFS_BACKEND: "http", CAMELFS_DEV_TOKEN: "dev-token-for-tests" } as unknown as ClientEnv, "ten_test");

test("an unreachable camelfsd is a 502 naming the call, with the transport error kept as its cause", async () => {
  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const err = await clientFor(`http://127.0.0.1:${port}`).listRefs("lin_test").catch((e: unknown) => e);
  assert.ok(err instanceof ApiError, String(err));
  assert.equal(err.status, 502);
  assert.equal(err.code, "camelfs_unreachable");
  assert.match(err.message, /^camelfsd GET \/v1\/lineages\/lin_test\/refs failed: /);
  assert.ok(err.cause instanceof Error, "the original transport error is the cause");
  assert.doesNotMatch(err.message, /dev-token-for-tests/);
});

test("a camelfsd error keeps its status, code and message; healthz failures name themselves", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/healthz") return void res.writeHead(503).end("draining");
    res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "ref_leased", message: "ref is leased" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const client = clientFor(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const err = await client.listRefs("lin_test").catch((e: unknown) => e);
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 409);
    assert.equal(err.code, "ref_leased");
    assert.equal(err.message, "ref is leased");
    const health = await client.healthz().catch((e: unknown) => e);
    assert.ok(health instanceof ApiError);
    assert.equal(health.status, 503);
    assert.equal(health.code, "camelfs_unhealthy");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
