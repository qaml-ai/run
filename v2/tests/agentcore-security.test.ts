/**
 * AgentCore facade security and scale, against the Worker in Miniflare:
 *  - anonymous SigV4 requests with made-up access-key ids touch no Durable Object (the persisted DO directories do not
 *    change), and a tenant id swapped into a real id is refused the same way;
 *  - forged bearer API keys and agent tokens for made-up tenants create no tables in any Durable Object, on the
 *    facade, key management, the importer and an ordinary /v2 route (workerd may open an empty file; nothing is written);
 *  - a valid OAuth token is refused by the facade, key management and the importer;
 *  - timestamps outside 1970..9999 are refused and every emitted cursor decodes again;
 *  - `last_used_at` moves only after a request authenticates; deleting the wrapped API key revokes SigV4;
 *  - no scope escalation through access-key minting; OAuth, admin and agent credentials are refused;
 *  - the payload hash, presign and session-token refusals end to end;
 *  - metadata and strategy validation, including aggregate UTF-8 limits after updates;
 *  - large datasets: pages and searches materialize a page, not the session or the memory (measured with
 *    AGENTCORE_QUERY_STATS), and nothing past the old 20,000-row window is dropped.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { CreateEventCommand, ListActorsCommand, ListEventsCommand } from "@aws-sdk/client-bedrock-agentcore";
import { CreateMemoryCommand } from "@aws-sdk/client-bedrock-agentcore-control";
import { ADMIN_SECRET, AgentCoreWorld, createTenant, mintKey, queryStats, rejects, sdkClients, signedFetch, sqliteIsEmpty, type Harness } from "./helpers/agentcore-harness.ts";

const world = new AgentCoreWorld();
let hp: Promise<Harness> | null = null;
const harness = () => (hp ??= world.start({ AGENTCORE_QUERY_STATS: "1" }));
test.after(async () => { await world.dispose(); });

const hex = (n: number) => randomBytes(n).toString("hex");

async function call(h: Harness, path: string, body: unknown, bearer?: string, method = "POST") {
  const res = await h.fetch(path, { method, ...(bearer ? { bearer } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not json */ }
  return { status: res.status, type: res.headers.get("x-amzn-errortype"), json, text };
}

async function newMemory(h: Harness, apiKey: string, name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call(h, "/agentcore/control/memories/create", { name, eventExpiryDuration: 30, ...extra }, apiKey);
  assert.equal(r.status, 202, r.text);
  return String((r.json.memory as { id: string }).id);
}

const conv = (text: string) => [{ conversational: { role: "USER" as const, content: { text } } }];

/**
 * A class's Durable Object databases: the base `.sqlite` files only. An existing DO's `-wal`/`-shm` files come and go
 * when SQLite checkpoints, which is not a new DO; a new `.sqlite` is.
 */
const doDatabases = (className: string) => world.doFiles(className).filter((f) => f.endsWith(".sqlite"));

test("anonymous SigV4 requests with made-up access-key ids create no Durable Object storage", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-anon");
  const key = await mintKey(h, a.apiKey);
  const memoryId = await newMemory(h, a.apiKey, "anon_mem");
  const before = { agentCore: doDatabases("AgentCoreDO"), tenant: doDatabases("TenantDO"), agent: doDatabases("AgentDO") };
  assert.ok(before.agentCore.length > 0, "the scan sees the real AgentCoreDO databases");

  const ids: string[] = [];
  for (let i = 0; i < 40; i++) ids.push(`CRAK_tnt_${hex(8)}_${hex(20)}`);
  ids.push(key.accessKeyId.replace(a.tenantId, `tnt_${hex(8)}`)); // a real id's random part and tag, another tenant
  ids.push(key.accessKeyId.slice(0, -1) + (key.accessKeyId.endsWith("0") ? "1" : "0")); // tag off by one digit
  ids.push("AKIAIOSFODNN7EXAMPLE", `CRAK_${a.tenantId}_${hex(6)}`, `CRAK_${"x".repeat(80)}_${hex(20)}`);
  for (const id of ids) {
    const res = await signedFetch(h, `/agentcore/memories/${memoryId}/actors`, { accessKeyId: id, secret: "made-up-secret-made-up-secret" });
    assert.equal(res.status, 403, id);
    assert.equal(res.headers.get("x-amzn-errortype"), "UnrecognizedClientException", id);
  }
  // Malformed Authorization headers and no Authorization at all, too.
  for (const authorization of ["AWS4-HMAC-SHA256 Credential=CRAK_tnt_x/20261201/us-east-1/bedrock-agentcore/aws4_request", "AWS4-HMAC-SHA256 garbage"]) {
    const res = await h.fetch(`/agentcore/memories/${memoryId}/actors`, { method: "POST", headers: { authorization }, body: "{}" });
    assert.equal(res.status, 400);
  }
  assert.equal((await h.fetch(`/agentcore/memories/${memoryId}/actors`, { method: "POST", body: "{}" })).status, 403);

  assert.deepEqual(doDatabases("AgentCoreDO"), before.agentCore, "no AgentCoreDO was created");
  assert.deepEqual(doDatabases("TenantDO"), before.tenant, "no TenantDO was created");
  assert.deepEqual(doDatabases("AgentDO"), before.agent, "no AgentDO was created");
  // The real key still works.
  assert.equal((await signedFetch(h, `/agentcore/memories/${memoryId}/actors`, { accessKeyId: key.accessKeyId, secret: key.secretAccessKey })).status, 200);
});

test("cross-tenant access-key ids and secrets are refused", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-cross-a");
  const b = await createTenant(h, "sec-cross-b");
  const ka = await mintKey(h, a.apiKey);
  const kb = await mintKey(h, b.apiKey);
  const memA = await newMemory(h, a.apiKey, "cross_mem");
  // B's tenant id inside A's id (A's random part and tag): the tag no longer verifies.
  const swapped = ka.accessKeyId.replace(a.tenantId, b.tenantId);
  for (const secret of [ka.secretAccessKey, kb.secretAccessKey]) {
    const res = await signedFetch(h, `/agentcore/memories/${memA}/actors`, { accessKeyId: swapped, secret });
    assert.equal(res.headers.get("x-amzn-errortype"), "UnrecognizedClientException");
  }
  // B's real key cannot see A's memory; A's id with B's secret fails the signature.
  const viaB = await signedFetch(h, `/agentcore/memories/${memA}/actors`, { accessKeyId: kb.accessKeyId, secret: kb.secretAccessKey });
  assert.equal(viaB.status, 404);
  const forged = await signedFetch(h, `/agentcore/memories/${memA}/actors`, { accessKeyId: ka.accessKeyId, secret: kb.secretAccessKey });
  assert.equal(forged.headers.get("x-amzn-errortype"), "InvalidSignatureException");
  // B cannot list or delete A's keys.
  const listB = (await call(h, "/v2/agentcore/access-keys", undefined, b.apiKey, "GET")).json as { accessKeys: Array<{ accessKeyId: string }> };
  assert.deepEqual(listB.accessKeys.map((k) => k.accessKeyId), [kb.accessKeyId]);
  assert.equal((await call(h, `/v2/agentcore/access-keys/${ka.accessKeyId}`, undefined, b.apiKey, "DELETE")).status, 404);
});

test("last_used_at moves only after a request authenticates; deleting the wrapped API key revokes SigV4", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-lastused");
  const key = await mintKey(h, a.apiKey);
  const memoryId = await newMemory(h, a.apiKey, "used_mem");
  const lastUsed = async () => ((await call(h, "/v2/agentcore/access-keys", undefined, a.apiKey, "GET")).json.accessKeys as Array<{ accessKeyId: string; lastUsedAt: number | null }>).find((k) => k.accessKeyId === key.accessKeyId)!.lastUsedAt;
  assert.equal(await lastUsed(), null);
  for (let i = 0; i < 3; i++) {
    const res = await signedFetch(h, `/agentcore/memories/${memoryId}/actors`, { accessKeyId: key.accessKeyId, secret: "not-the-secret-not-the-secret" });
    assert.equal(res.headers.get("x-amzn-errortype"), "InvalidSignatureException");
  }
  assert.equal(await lastUsed(), null, "failed signatures do not count as use");
  assert.equal((await signedFetch(h, `/agentcore/memories/${memoryId}/actors`, { accessKeyId: key.accessKeyId, secret: key.secretAccessKey })).status, 200);
  assert.equal(typeof (await lastUsed()), "number");

  // Revoke the camelRun API key the access key wraps (not the access key itself).
  const del = await h.fetch(`/v2/tokens/${encodeURIComponent(key.apiKeyId)}`, { method: "DELETE", bearer: a.apiKey });
  assert.ok(del.ok, await del.text());
  const res = await signedFetch(h, `/agentcore/memories/${memoryId}/actors`, { accessKeyId: key.accessKeyId, secret: key.secretAccessKey });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("x-amzn-errortype"), "UnrecognizedClientException");
  assert.match(await res.text(), /revoked/);
});

test("access-key minting cannot escalate scopes; OAuth, admin and agent credentials are refused everywhere", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-scopes");
  const memoryId = await newMemory(h, a.apiKey, "scope_mem");
  const scoped = await call(h, "/v2/tokens", { name: "limited", scopes: ["agentcore:*", "tokens:write"] }, a.apiKey);
  assert.equal(scoped.status, 201, scoped.text);
  const limited = String(scoped.json.token);
  for (const scopes of [["*"], ["admin"], ["agent:*"], ["agentcore:*", "billing:read"]]) {
    const r = await call(h, "/v2/agentcore/access-keys", { scopes }, limited);
    assert.equal(r.status, 403, `${scopes.join(",")}: ${r.text}`);
  }
  assert.equal((await call(h, "/v2/agentcore/access-keys", { scopes: ["agentcore:read"] }, limited)).status, 201);
  const noTokens = String((await call(h, "/v2/tokens", { name: "facade-only", scopes: ["agentcore:*"] }, a.apiKey)).json.token);
  assert.equal((await call(h, "/v2/agentcore/access-keys", {}, noTokens)).status, 403);
  assert.equal((await call(h, "/v2/agentcore/access-keys", undefined, noTokens, "GET")).status, 403);
  // Malformed and oversized key requests.
  assert.equal((await call(h, "/v2/agentcore/access-keys", { scopes: "agentcore:*" }, a.apiKey)).status, 400);
  assert.equal((await call(h, "/v2/agentcore/access-keys", { name: "x".repeat(101) }, a.apiKey)).status, 400);
  const big = await h.fetch("/v2/agentcore/access-keys", {
    method: "POST", bearer: a.apiKey, duplex: "half",
    // Chunked (no Content-Length) and just over the 8 KiB cap, so the whole body is on the wire before the 413.
    body: new ReadableStream({ start(c) { for (let i = 0; i < 3; i++) c.enqueue(new TextEncoder().encode("n".repeat(4096))); c.close(); } }),
  });
  assert.equal(big.status, 413);

  const agent = await call(h, "/v2/agents/scope-agent", { model: "mock/default" }, a.apiKey, "PUT");
  const agentToken = String(agent.json.agentToken);
  const admin = { "x-admin-key": ADMIN_SECRET, "x-tenant-id": a.tenantId };
  const oauth = `aro_${hex(24)}`;
  const importBody = JSON.stringify({ region: "us-east-1", credentials: { accessKeyId: "ASIAFAKEFAKEFAKE0001", secretAccessKey: "x".repeat(40), sessionToken: "t".repeat(40) }, dryRun: true });
  for (const [label, init] of [
    ["agent token", { bearer: agentToken }],
    ["OAuth token", { bearer: oauth }],
    ["admin key", { headers: admin }],
  ] as const) {
    const facade = await h.fetch(`/agentcore/memories/${memoryId}/actors`, { method: "POST", body: "{}", ...init });
    assert.equal(facade.status, 403, `facade ${label}`);
    const keys = await h.fetch("/v2/agentcore/access-keys", { method: "POST", body: "{}", ...init });
    assert.ok(keys.status === 401 || keys.status === 403, `access keys ${label}: ${keys.status}`);
    const imp = await h.fetch("/v2/import/agentcore", { method: "POST", body: importBody, ...init });
    assert.ok(imp.status === 401 || imp.status === 403, `import ${label}: ${imp.status}`);
  }
});

test("SigV4 end to end: empty, unsigned and streaming payload hashes, presigned URLs, session tokens and doubled Authorization are refused", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-sigv4");
  const key = await mintKey(h, a.apiKey);
  const memoryId = await newMemory(h, a.apiKey, "sig_mem");
  const path = `/agentcore/memories/${memoryId}/actors`;
  const base = { accessKeyId: key.accessKeyId, secret: key.secretAccessKey };
  assert.equal((await signedFetch(h, path, base)).status, 200);
  for (const value of ["", "UNSIGNED-PAYLOAD", "STREAMING-AWS4-HMAC-SHA256-PAYLOAD"]) {
    const res = await signedFetch(h, path, { ...base, headers: { "x-amz-content-sha256": value } });
    assert.equal(res.status, 403, JSON.stringify(value));
    assert.equal(res.headers.get("x-amzn-errortype"), "InvalidSignatureException");
  }
  const token = await signedFetch(h, path, { ...base, headers: { "x-amz-security-token": "FwoGZXIvYXdzEXAMPLE" } });
  assert.equal(token.headers.get("x-amzn-errortype"), "UnrecognizedClientException");
  const presigned = await h.fetch(`${path}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${key.accessKeyId}&X-Amz-Signature=${"0".repeat(64)}`, { method: "POST", body: "{}" });
  assert.equal(presigned.status, 403);
  assert.match(await presigned.text(), /Presigned/);
  // Two Authorization headers arrive comma-joined and fail parsing.
  const ok = await signedFetch(h, path, base);
  assert.equal(ok.status, 200);
  const doubled = new Headers({ "content-type": "application/json" });
  doubled.append("authorization", "AWS4-HMAC-SHA256 Credential=a/20261201/us-east-1/bedrock-agentcore/aws4_request, SignedHeaders=host;x-amz-date, Signature=" + "a".repeat(64));
  doubled.append("authorization", "AWS4-HMAC-SHA256 Credential=b/20261201/us-east-1/bedrock-agentcore/aws4_request, SignedHeaders=host;x-amz-date, Signature=" + "b".repeat(64));
  assert.equal((await fetch(`${h.origin}${path}`, { method: "POST", headers: doubled, body: "{}" })).status, 400);
});

test("metadata and strategy validation: unknown or oversized members, the event-size limit with metadata, aggregate limits after updates", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-validate");
  const memoryId = await newMemory(h, a.apiKey, "valid_mem");
  const ev = (extra: Record<string, unknown>) => call(h, `/agentcore/memories/${memoryId}/events`, { actorId: "u1", sessionId: "s1", eventTimestamp: Date.now() / 1000, payload: conv("hi"), ...extra }, a.apiKey);
  assert.equal((await ev({ metadata: { k: { stringValue: "ok" } } })).status, 201);
  for (const metadata of [
    { k: { unexpected: "x".repeat(200_000) } },
    { k: { stringValue: "x".repeat(257) } },
    { k: { stringValue: "a", numberValue: 1 } },
    { k: { numberValue: 1 } }, // a record member; events take stringValue only
    { k: {} },
    { "bad\"key": { stringValue: "a" } },
  ]) {
    const r = await ev({ metadata });
    assert.equal(r.status, 400, JSON.stringify(metadata).slice(0, 80));
    assert.equal(r.type, "ValidationException");
  }
  // The event-size limit (256 KiB) covers payload and metadata, in UTF-8 bytes.
  const metadata = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`key${i}`, { stringValue: "m".repeat(256) }]));
  assert.equal((await ev({ payload: [{ blob: "b".repeat(259_000) }] })).status, 201);
  assert.equal((await ev({ payload: [{ blob: "b".repeat(259_000) }], metadata })).status, 413);
  assert.equal((await ev({ payload: [{ blob: "€".repeat(90_000) }] })).status, 413, "270 KB of UTF-8 in 90,000 UTF-16 units");
  // Event filters: only EQUALS_TO / EXISTS / NOT_EXISTS with a stringValue.
  const list = (filter: unknown) => call(h, `/agentcore/memories/${memoryId}/actor/u1/sessions/s1`, { includePayloads: false, filter: { eventMetadata: [filter] } }, a.apiKey);
  assert.equal((await list({ left: { metadataKey: "k" }, operator: "EQUALS_TO", right: { metadataValue: { stringValue: "ok" } } })).json.events instanceof Array, true);
  assert.equal(((await list({ left: { metadataKey: "k" }, operator: "EQUALS_TO", right: { metadataValue: { stringValue: "ok" } } })).json.events as unknown[]).length, 1);
  assert.equal(((await list({ left: { metadataKey: "k" }, operator: "NOT_EXISTS" })).json.events as unknown[]).length, 1);
  for (const filter of [
    { left: { metadataKey: "k" }, operator: "CONTAINS", right: { metadataValue: { stringValue: "o" } } },
    { left: { metadataKey: "k" }, operator: "EQUALS_TO" },
    { left: { metadataKey: "k" }, operator: "LIKE", right: { metadataValue: { stringValue: "o" } } },
    { left: {}, operator: "EXISTS" },
  ]) assert.equal((await list(filter)).status, 400, JSON.stringify(filter));

  // Records: the four MemoryRecordMetadataValue members, nothing else; filters over them in SQL.
  const t0 = 1_764_000_000;
  const rec = (records: unknown[]) => call(h, `/agentcore/memories/${memoryId}/memoryRecords/batchCreate`, { records }, a.apiKey);
  const good = await rec([{ requestIdentifier: "r1", namespaces: ["/u/1/"], content: { text: "dated fact" }, timestamp: t0, metadata: { when: { dateTimeValue: t0 }, n: { numberValue: 3 }, tags: { stringListValue: ["a", "b"] } } }]);
  assert.equal(good.status, 201, good.text);
  for (const metadata of [{ n: { numberValue: "3" } }, { tags: { stringListValue: Array.from({ length: 21 }, () => "x") } }, { x: { booleanValue: true } }]) {
    assert.equal((await rec([{ requestIdentifier: "r2", namespaces: ["/u/1/"], content: { text: "t" }, timestamp: t0, metadata }])).status, 400, JSON.stringify(metadata));
  }
  const search = (metadataFilters: unknown[]) => call(h, `/agentcore/memories/${memoryId}/memoryRecords`, { namespace: "/u/1/", metadataFilters }, a.apiKey);
  const count = async (f: unknown[]) => ((await search(f)).json.memoryRecordSummaries as unknown[] | undefined)?.length;
  assert.equal(await count([{ left: { metadataKey: "when" }, operator: "BEFORE", right: { metadataValue: { dateTimeValue: t0 + 1 } } }]), 1);
  assert.equal(await count([{ left: { metadataKey: "when" }, operator: "AFTER", right: { metadataValue: { dateTimeValue: t0 + 1 } } }]), 0);
  assert.equal(await count([{ left: { metadataKey: "n" }, operator: "GREATER_THAN_OR_EQUALS", right: { metadataValue: { numberValue: 3 } } }]), 1);
  assert.equal(await count([{ left: { metadataKey: "tags" }, operator: "CONTAINS", right: { metadataValue: { stringValue: "b" } } }]), 1);
  assert.equal(await count([{ left: { metadataKey: "tags" }, operator: "EQUALS_TO", right: { metadataValue: { stringListValue: ["a", "b"] } } }]), 1);
  assert.equal((await search([{ left: { metadataKey: "n" }, operator: "NEAR", right: { metadataValue: { numberValue: 3 } } }])).status, 400);
  // A record update may not push the record past 48 KiB (text of 45 KB of UTF-8, then 5 KB of metadata).
  const big = await rec([{ requestIdentifier: "big", namespaces: ["/u/1/"], content: { text: "€".repeat(15_000) }, timestamp: t0 }]);
  assert.equal(big.status, 201, big.text);
  const bigId = ((big.json.successfulRecords as Array<{ memoryRecordId: string }>)[0]!).memoryRecordId;
  const heavy = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, { stringListValue: ["z".repeat(250), "y".repeat(250)] }]));
  const upd = await call(h, `/agentcore/memories/${memoryId}/memoryRecords/batchUpdate`, { records: [{ memoryRecordId: bigId, timestamp: t0, metadata: heavy }] }, a.apiKey);
  assert.equal(upd.status, 200, upd.text);
  assert.equal((upd.json.failedRecords as unknown[]).length, 1, upd.text);

  // Strategies: namespace shape and size, counts, and the whole resource after updates.
  const create = (memoryStrategies: unknown[], name = `strat_${hex(3)}`) => call(h, "/agentcore/control/memories/create", { name, eventExpiryDuration: 30, memoryStrategies }, a.apiKey);
  assert.equal((await create([{ semanticMemoryStrategy: { name: "facts", namespaces: ["/users/{actorId}/facts"] } }])).status, 202);
  for (const memoryStrategies of [
    [{ semanticMemoryStrategy: { name: "facts", namespaces: ["/".repeat(1025)] } }],
    [{ semanticMemoryStrategy: { name: "facts", namespaces: ["has space"] } }],
    [{ semanticMemoryStrategy: { name: "facts", namespaces: Array.from({ length: 7 }, (_, i) => `/n${i}/`) } }],
    [{ semanticMemoryStrategy: { name: "facts", namespaceTemplates: [{ not: "a string" }] } }],
    [{ semanticMemoryStrategy: { name: "facts", description: "d".repeat(4097) } }],
    [{ madeUpMemoryStrategy: { name: "facts" } }],
    Array.from({ length: 7 }, (_, i) => ({ semanticMemoryStrategy: { name: `s${i}` } })),
  ]) assert.equal((await create(memoryStrategies)).status, 400, JSON.stringify(memoryStrategies).slice(0, 100));
  const fat = (i: number) => ({ semanticMemoryStrategy: { name: `fat${i}`, description: "d".repeat(4096), namespaces: Array.from({ length: 6 }, (_, j) => `/${"n".repeat(1000)}${j}/`) } });
  assert.equal((await create([0, 1, 2, 3, 4, 5].map(fat))).status, 413, "six maximal strategies exceed 64 KiB");
  const small = await create([fat(10), fat(11), { userPreferenceMemoryStrategy: { name: "three" } }]);
  assert.equal(small.status, 202, small.text);
  const smallId = String((small.json.memory as { id: string }).id);
  const update = (memoryStrategies: unknown) => call(h, `/agentcore/control/memories/${smallId}/update`, { memoryStrategies }, a.apiKey, "PUT");
  assert.equal((await update({ addMemoryStrategies: [1, 2, 3, 4].map((i) => ({ semanticMemoryStrategy: { name: `more${i}` } })) })).status, 400, "3 + 4 > 6 strategies");
  assert.equal((await update({ addMemoryStrategies: [1, 2, 3].map(fat) })).status, 413, "five maximal strategies exceed 64 KiB after the update");
  assert.equal((await update({ somethingElse: [] })).status, 400);
  const firstId = String(((small.json.memory as { strategies: Array<{ strategyId: string }> }).strategies[0]!).strategyId);
  const mod = await update({ modifyMemoryStrategies: [{ memoryStrategyId: firstId, namespaces: ["/x/{actorId}/"] }] });
  assert.equal(mod.status, 202, mod.text);
  assert.deepEqual(((mod.json.memory as { strategies: Array<{ namespaces: string[] }> }).strategies[0]!).namespaces, ["/x/{actorId}/"]);
  const after = await call(h, `/agentcore/control/memories/${smallId}/details`, undefined, a.apiKey, "GET");
  assert.equal(((after.json.memory as { strategies: unknown[] }).strategies).length, 3, "failed updates changed nothing");
});

test("large datasets: a page materializes a page, every row is reachable, and search finds records past the old 20,000-row window", async (t) => {
  const h = await harness();
  const a = await createTenant(h, "sec-large");
  const { data, control } = sdkClients(h, await mintKey(h, a.apiKey));
  const memoryId = (await control.send(new CreateMemoryCommand({ name: "large_mem", eventExpiryDuration: 30 }))).memory!.id!;

  // 2,000 events of 8 KiB in one session (16 MB); every 500th carries metadata.
  const EVENTS = 2_000;
  const t0 = 1_764_000_000_000;
  const pad = "p".repeat(8 * 1024);
  const queue = Array.from({ length: EVENTS }, (_, i) => i);
  await Promise.all(Array.from({ length: 16 }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      const r = await call(h, `/agentcore/memories/${memoryId}/events`, {
        actorId: "big-actor", sessionId: "big-session", eventTimestamp: (t0 + i * 1000) / 1000, payload: conv(`${i} ${pad}`),
        ...(i % 500 === 0 ? { metadata: { rare: { stringValue: "yes" } } } : {}),
      }, a.apiKey);
      assert.equal(r.status, 201, r.text);
    }
  }));
  h.logs.length = 0;
  const one = await data.send(new ListEventsCommand({ memoryId, actorId: "big-actor", sessionId: "big-session", maxResults: 1, includePayloads: false }));
  assert.equal(one.events!.length, 1);
  assert.equal(one.events![0]!.payload?.length ?? 0, 0);
  const [s1] = queryStats(h.logs, "ListEvents");
  assert.ok(s1, `stats logged: ${h.logs.slice(0, 3).join("\n")}`);
  t.diagnostic(`ListEvents maxResults=1 includePayloads=false over ${EVENTS} x 8 KiB: ${JSON.stringify(s1)}`);
  assert.ok(s1.bytes < 4 * 1024 && s1.rowsReturned <= 2 && s1.rowsRead < 50, JSON.stringify(s1));

  h.logs.length = 0;
  const seen: string[] = [];
  let next: string | undefined;
  do {
    const page = await data.send(new ListEventsCommand({ memoryId, actorId: "big-actor", sessionId: "big-session", maxResults: 100, includePayloads: true, nextToken: next }));
    for (const e of page.events!) seen.push(e.payload![0]!.conversational!.content!.text!.split(" ")[0]!);
    next = page.nextToken;
  } while (next);
  assert.equal(seen.length, EVENTS);
  assert.equal(new Set(seen).size, EVENTS, "no duplicates across pages");
  assert.deepEqual(seen.slice(0, 3), ["1999", "1998", "1997"], "newest first");
  const pageStats = queryStats(h.logs, "ListEvents");
  const maxBytes = Math.max(...pageStats.map((s) => s.bytes));
  t.diagnostic(`ListEvents maxResults=100 with payloads: ${pageStats.length} pages, at most ${maxBytes} bytes and ${Math.max(...pageStats.map((s) => s.rowsRead))} rows read per page`);
  assert.ok(maxBytes < 101 * 9 * 1024, `a page holds at most 101 events: ${maxBytes}`);
  assert.ok(Math.max(...pageStats.map((s) => s.rowsRead)) < 250, "keyset pages seek in the index instead of rescanning the session");

  h.logs.length = 0;
  const rare = await data.send(new ListEventsCommand({ memoryId, actorId: "big-actor", sessionId: "big-session", includePayloads: false, filter: { eventMetadata: [{ left: { metadataKey: "rare" }, operator: "EQUALS_TO", right: { metadataValue: { stringValue: "yes" } } }] } }));
  assert.equal(rare.events!.length, 4);
  const [sRare] = queryStats(h.logs, "ListEvents");
  t.diagnostic(`metadata-filtered ListEvents: ${JSON.stringify(sRare)}`);
  assert.ok(sRare!.bytes < 8 * 1024, "the filter runs in SQL; payloads are not read");

  // 21,000 records: the oldest is outside the 20,000 newest the previous code scanned.
  const RECORDS = 21_000;
  const batches = Array.from({ length: RECORDS / 100 }, (_, b) => b);
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let b = batches.shift(); b !== undefined; b = batches.shift()) {
      const records = Array.from({ length: 100 }, (_, j) => {
        const i = b * 100 + j;
        return { requestIdentifier: `r${i}`, namespaces: [i === 0 ? "/rare/" : `/users/u${i % 50}/`], content: { text: i === 0 ? "The zebracorn lives in the oldest record." : `Common fact number ${i} about the weather.` }, timestamp: (t0 + i * 1000) / 1000 };
      });
      const r = await call(h, `/agentcore/memories/${memoryId}/memoryRecords/batchCreate`, { records }, a.apiKey);
      assert.equal(r.status, 201, r.text);
      assert.equal((r.json.failedRecords as unknown[]).length, 0);
    }
  }));
  h.logs.length = 0;
  const hit = await call(h, `/agentcore/memories/${memoryId}/retrieve`, { namespacePath: "/", searchCriteria: { searchQuery: "where is the zebracorn?", topK: 5 } }, a.apiKey);
  const hits = hit.json.memoryRecordSummaries as Array<{ content: { text: string }; score: number }>;
  assert.equal(hits.length, 1, hit.text);
  assert.match(hits[0]!.content.text, /zebracorn/);
  assert.equal(hits[0]!.score, 1);
  const [sHit] = queryStats(h.logs, "RetrieveMemoryRecords");
  t.diagnostic(`Retrieve a rare term over ${RECORDS} records: ${JSON.stringify(sHit)}`);
  assert.ok(sHit!.rowsRead < 100 && sHit!.bytes < 4 * 1024, JSON.stringify(sHit));

  h.logs.length = 0;
  const common = await call(h, `/agentcore/memories/${memoryId}/retrieve`, { namespacePath: "/users/", searchCriteria: { searchQuery: "weather fact", topK: 5 } }, a.apiKey);
  assert.equal((common.json.memoryRecordSummaries as unknown[]).length, 5);
  const [sCommon] = queryStats(h.logs, "RetrieveMemoryRecords");
  t.diagnostic(`Retrieve a term in every record (${RECORDS}), topK=5: ${JSON.stringify(sCommon)}`);
  assert.ok(sCommon!.bytes < 8 * 1024, "only the top K reach JavaScript");

  const rareNs = await call(h, `/agentcore/memories/${memoryId}/memoryRecords`, { namespace: "/rare/" }, a.apiKey);
  assert.equal((rareNs.json.memoryRecordSummaries as unknown[]).length, 1);

  h.logs.length = 0;
  let listed = 0;
  let tok: string | undefined;
  const ids = new Set<string>();
  do {
    const r = await call(h, `/agentcore/memories/${memoryId}/memoryRecords`, { namespacePath: "/", maxResults: 100, ...(tok ? { nextToken: tok } : {}) }, a.apiKey);
    for (const x of r.json.memoryRecordSummaries as Array<{ memoryRecordId: string }>) ids.add(x.memoryRecordId);
    listed += (r.json.memoryRecordSummaries as unknown[]).length;
    tok = r.json.nextToken as string | undefined;
  } while (tok);
  assert.equal(listed, RECORDS);
  assert.equal(ids.size, RECORDS);
  const listStats = queryStats(h.logs, "ListMemoryRecords");
  t.diagnostic(`ListMemoryRecords over ${RECORDS}: ${listStats.length} pages, at most ${Math.max(...listStats.map((s) => s.bytes))} bytes per page`);
  assert.ok(Math.max(...listStats.map((s) => s.bytes)) < 64 * 1024);
  assert.ok(Math.max(...listStats.map((s) => s.rowsRead)) < 250, `record pages seek too: ${Math.max(...listStats.map((s) => s.rowsRead))}`);

  // A second, small memory using the same words: a broad 32-term search there must not walk the big memory's
  // postings (the memory is part of the indexed match).
  const small = (await control.send(new CreateMemoryCommand({ name: "small_mem", eventExpiryDuration: 30 }))).memory!.id!;
  const smallRecords = Array.from({ length: 50 }, (_, i) => ({ requestIdentifier: `s${i}`, namespaces: ["/users/u1/"], content: { text: `Common fact number ${i} about the weather.` }, timestamp: t0 / 1000 }));
  assert.equal((await call(h, `/agentcore/memories/${small}/memoryRecords/batchCreate`, { records: smallRecords }, a.apiKey)).status, 201);
  const broad = ["common", "fact", "number", "about", "weather", ...Array.from({ length: 27 }, (_, i) => String(i + 1))].join(" ");
  h.logs.length = 0;
  const inSmall = await call(h, `/agentcore/memories/${small}/retrieve`, { namespacePath: "/", searchCriteria: { searchQuery: broad, topK: 100 }, maxResults: 100 }, a.apiKey);
  assert.equal((inSmall.json.memoryRecordSummaries as unknown[]).length, 50);
  const inBig = await call(h, `/agentcore/memories/${memoryId}/retrieve`, { namespacePath: "/", searchCriteria: { searchQuery: broad, topK: 100 }, maxResults: 100 }, a.apiKey);
  assert.equal((inBig.json.memoryRecordSummaries as unknown[]).length, 100);
  const [sSmall, sBig] = queryStats(h.logs, "RetrieveMemoryRecords");
  t.diagnostic(`32-term search, small memory (50 records) next to a 21,000-record one: ${JSON.stringify(sSmall)}`);
  t.diagnostic(`32-term search in the 21,000-record memory: ${JSON.stringify(sBig)}`);
  assert.ok(sSmall!.rowsRead < 2_000, `the small memory's search does not scale with the big memory: ${sSmall!.rowsRead}`);

  await rejects(data.send(new ListEventsCommand({ memoryId, actorId: "big-actor", sessionId: "big-session", nextToken: "bm90LWEtY3Vyc29y" })), "ValidationException", 400);
  await rejects(data.send(new ListActorsCommand({ memoryId, nextToken: Buffer.from(JSON.stringify({ k: "events", p: [1, 2] })).toString("base64") })), "ValidationException", 400);
  await data.send(new CreateEventCommand({ memoryId, actorId: "big-actor", sessionId: "other", eventTimestamp: new Date(), payload: conv("after") }));
});

/** Durable Object databases per class (base `.sqlite` files; WAL/SHM files vanish on checkpoints). */
function snapshot() {
  return { agentCore: doDatabases("AgentCoreDO"), agent: doDatabases("AgentDO"), tenant: doDatabases("TenantDO") };
}

test("forged bearer API keys, agent tokens and channel ids for made-up tenants create no tables on any route", async (t) => {
  const h = await harness();
  const a = await createTenant(h, "sec-forged");
  await newMemory(h, a.apiKey, "forged_mem");
  const before = snapshot();
  const tokens: string[] = [];
  for (let i = 0; i < 10; i++) tokens.push(`cr_live_tnt_${hex(8)}.${hex(16)}`, `agt_tok_tnt_${hex(8)}.agt_${hex(6)}.${hex(16)}`);
  tokens.push(`cr_live_${a.tenantId}.${hex(16)}`, `agt_tok_${a.tenantId}.agt_${hex(6)}.${hex(16)}`); // a real tenant, wrong secret
  const importBody = JSON.stringify({ region: "us-east-1", credentials: { accessKeyId: "ASIAFAKEFAKEFAKE0001", secretAccessKey: "x".repeat(40), sessionToken: "t".repeat(40) }, dryRun: true });
  for (const bearer of tokens) {
    for (const [method, path, body] of [
      ["POST", "/agentcore/memories/forged_mem-0123456789/actors", "{}"],
      ["POST", "/agentcore/control/memories/create", JSON.stringify({ name: "x", eventExpiryDuration: 3 })],
      ["GET", "/v2/agentcore/access-keys", undefined],
      ["POST", "/v2/agentcore/access-keys", "{}"],
      ["POST", "/v2/import/agentcore", importBody],
      ["GET", "/v2/me", undefined],
      ["GET", "/v2/agents", undefined],
    ] as const) {
      const res = await h.fetch(path, { method, bearer, ...(body ? { body } : {}) });
      assert.ok(res.status === 401 || res.status === 403, `${method} ${path} with ${bearer.slice(0, 12)}: ${res.status}`);
      await res.body?.cancel();
    }
  }
  // Channel ingress takes the tenant from the channel id, before (or without) authentication: both aliases, with no
  // Authorization, an invalid one (the Authorization-signature fallback), and a forged API key.
  for (let i = 0; i < 6; i++) {
    const channelId = `ch_tnt_${hex(8)}.${hex(6)}`;
    for (const path of [`/v2/channels/${channelId}/inbound`, `/channels/webhook/${channelId}`]) {
      for (const headers of [{}, { authorization: "Bearer not-a-camelrun-token" }, { authorization: `Bearer cr_live_tnt_${hex(8)}.${hex(16)}` }, { authorization: "Signature abc" }] as Array<Record<string, string>>) {
        const res = await h.fetch(path, { method: "POST", headers, body: "{}" });
        assert.ok([401, 403, 404].includes(res.status), `${path} ${JSON.stringify(headers)}: ${res.status}`);
        await res.body?.cancel();
      }
    }
  }
  const after = snapshot();
  assert.deepEqual(after.agentCore, before.agentCore, "no AgentCoreDO created");
  assert.deepEqual(after.agent, before.agent, "no AgentDO created");
  const fresh = after.tenant.filter((f) => !before.tenant.includes(f) && !f.endsWith("metadata.sqlite"));
  for (const f of fresh) assert.ok(sqliteIsEmpty(join(world.persistDir, f)), `${f} holds tables`);
  t.diagnostic(`forged tenants opened ${fresh.length} TenantDO files, all empty`);
  // The real tenant still works, its migrations still run.
  assert.equal((await h.fetch("/v2/me", { bearer: a.apiKey })).status, 200);
});

test("a valid OAuth token is refused by the facade, key management and the importer", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-oauth");
  const memoryId = await newMemory(h, a.apiKey, "oauth_mem");
  const token = `aro_${hex(32)}`;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  const scope = "* agentcore:* tokens:write";
  const bucket = await h.mf.getR2Bucket("MEDIA_BUCKET");
  await bucket.put(`oauth/grants/${a.tenantId}/grant-sec.json`, JSON.stringify({ grantId: "grant-sec", tenantId: a.tenantId, clientId: "client-sec", clientName: "Test client", clientKind: "chatgpt", scope, email: null, login: null, resource: null, createdAt: now, usedAt: now, revokedAt: null }));
  await bucket.put(`oauth/tokens/${tokenHash}.json`, JSON.stringify({ kind: "access", tokenHash, tenantId: a.tenantId, grantId: "grant-sec", clientId: "client-sec", clientKind: "chatgpt", scope, resource: null, createdAt: now, expiresAt: now + 3_600_000, revokedAt: null }));
  assert.equal((await h.fetch("/v2/agents", { bearer: token })).status, 200, "the OAuth token is valid on a route that takes OAuth");
  const facade = await call(h, `/agentcore/memories/${memoryId}/actors`, {}, token);
  assert.equal(facade.status, 403);
  assert.equal(facade.type, "AccessDeniedException");
  assert.match(facade.text, /OAuth/);
  assert.equal((await call(h, "/v2/agentcore/access-keys", undefined, token, "GET")).status, 403);
  assert.equal((await call(h, "/v2/agentcore/access-keys", {}, token)).status, 403);
  const imp = await call(h, "/v2/import/agentcore", { region: "us-east-1", credentials: { accessKeyId: "ASIAFAKEFAKEFAKE0001", secretAccessKey: "x".repeat(40), sessionToken: "t".repeat(40) }, dryRun: true }, token);
  assert.equal(imp.status, 403);
});

test("timestamps outside 1970..9999 are refused, and every cursor the facade emits decodes again", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-cursors");
  const memoryId = await newMemory(h, a.apiKey, "cursor_mem");
  const ev = (sessionId: string, eventTimestamp: unknown) => call(h, `/agentcore/memories/${memoryId}/events`, { actorId: "u1", sessionId, eventTimestamp, payload: conv(`at ${String(eventTimestamp)}`) }, a.apiKey);
  for (const bad of [1e13, -1, 1e300, "+275760-09-13T00:00:00Z", "not a date"]) assert.equal((await ev("s1", bad)).status, 400, String(bad));
  const MAX = 253_402_300_799.999;
  const stamps = [0, 0, MAX, MAX, 1_764_000_000, 1_764_000_000.5];
  for (const [i, ts] of stamps.entries()) assert.equal((await ev(i % 2 ? "s1" : "s2", ts)).status, 201, String(ts));
  // Page every listing one item at a time: every token must be accepted and every item seen once.
  const pageAll = async (path: string, key: string, extra: Record<string, unknown> = {}) => {
    const out: unknown[] = [];
    let next: string | undefined;
    do {
      const r = await call(h, path, { maxResults: 1, ...extra, ...(next ? { nextToken: next } : {}) }, a.apiKey);
      assert.equal(r.status, 200, r.text);
      out.push(...(r.json[key] as unknown[]));
      next = r.json.nextToken as string | undefined;
    } while (next);
    return out;
  };
  assert.equal((await pageAll(`/agentcore/memories/${memoryId}/actor/u1/sessions/s1`, "events")).length, 3);
  assert.equal((await pageAll(`/agentcore/memories/${memoryId}/actor/u1/sessions/s2`, "events")).length, 3);
  assert.deepEqual((await pageAll(`/agentcore/memories/${memoryId}/actor/u1/sessions`, "sessionSummaries")).map((x) => (x as { sessionId: string }).sessionId).sort(), ["s1", "s2"]);
  await ev("s3", 5); await call(h, `/agentcore/memories/${memoryId}/events`, { actorId: "u2", sessionId: "s1", eventTimestamp: 5, payload: conv("u2") }, a.apiKey);
  assert.equal((await pageAll(`/agentcore/memories/${memoryId}/actors`, "actorSummaries")).length, 2);
  const recs = [0, MAX, 1_764_000_000].map((timestamp, i) => ({ requestIdentifier: `r${i}`, namespaces: ["/c/"], content: { text: `record ${i}` }, timestamp }));
  assert.equal((await call(h, `/agentcore/memories/${memoryId}/memoryRecords/batchCreate`, { records: recs }, a.apiKey)).status, 201);
  assert.equal((await call(h, `/agentcore/memories/${memoryId}/memoryRecords/batchCreate`, { records: [{ requestIdentifier: "bad", namespaces: ["/c/"], content: { text: "x" }, timestamp: 1e13 }] }, a.apiKey)).status, 400);
  assert.equal((await pageAll(`/agentcore/memories/${memoryId}/memoryRecords`, "memoryRecordSummaries", { namespace: "/c/" })).length, 3);
  assert.equal((await pageAll(`/agentcore/memories/${memoryId}/retrieve`, "memoryRecordSummaries", { namespace: "/c/", searchCriteria: { searchQuery: "record", topK: 3 } })).length, 3);
});

test("reserved names: a __proto__ metadata key is kept as data, inherited names are not strategy kinds", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-proto");
  const memoryId = await newMemory(h, a.apiKey, "proto_mem");
  // Written as raw JSON: an object literal with __proto__ would set the prototype instead.
  const res = await h.fetch(`/agentcore/memories/${memoryId}/events`, { method: "POST", bearer: a.apiKey, body: `{"actorId":"u1","sessionId":"s1","eventTimestamp":1764000000,"payload":[{"conversational":{"role":"USER","content":{"text":"hi"}}}],"metadata":{"__proto__":{"stringValue":"kept"}}}` });
  assert.equal(res.status, 201, await res.clone().text());
  const listed = await call(h, `/agentcore/memories/${memoryId}/actor/u1/sessions/s1`, { includePayloads: false }, a.apiKey);
  assert.match(listed.text, /"__proto__":\{"stringValue":"kept"\}/);
  const filtered = await h.fetch(`/agentcore/memories/${memoryId}/actor/u1/sessions/s1`, { method: "POST", bearer: a.apiKey, body: `{"filter":{"eventMetadata":[{"left":{"metadataKey":"__proto__"},"operator":"EQUALS_TO","right":{"metadataValue":{"stringValue":"kept"}}}]}}` });
  assert.equal(((await filtered.json()) as { events: unknown[] }).events.length, 1);
  for (const kind of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    const r = await h.fetch("/agentcore/control/memories/create", { method: "POST", bearer: a.apiKey, body: `{"name":"p_${kind.replace(/_/g, "")}","eventExpiryDuration":3,"memoryStrategies":[{"${kind}":{"name":"x"}}]}` });
    assert.equal(r.status, 400, kind);
  }
});

test("a stale UpdateMemory cannot restore an old source: the update merges mutable fields against the current row", async () => {
  const h = await harness();
  const a = await createTenant(h, "sec-stale-update");
  const ns = await h.mf.getDurableObjectNamespace("AGENTCORE_DO");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stub = ns.get(ns.idFromName(`tenant:${a.tenantId}`)) as any;
  const id = "stale_mem-StaleStal01";
  const now = Date.now();
  const resource = (importedFrom: string) => ({ id, arn: importedFrom, name: "stale_mem", eventExpiryDuration: 30, strategies: [], status: "ACTIVE", createdAt: now, updatedAt: now, importedFrom });
  const A = "arn:aws:bedrock-agentcore:us-east-1:111111111111:memory/stale_mem-StaleStal01";
  const B = "arn:aws:bedrock-agentcore:us-west-2:222222222222:memory/stale_mem-StaleStal01";
  const ev = (eventId: string) => ({ memoryId: id, actorId: "u1", sessionId: "s1", eventId, eventTimestamp: now, payload: [{ conversational: { role: "USER", content: { text: eventId } } }] });
  assert.equal((await stub.claimImportedMemory(resource(A))).status, "created");

  // The interleaving: an UpdateMemory reads M (source A) ...
  const read = await stub.getMemory(id);
  assert.equal(read.importedFrom, A);
  assert.ok(read.etag);
  // ... M is deleted, import B recreates it and writes its children ...
  assert.equal(await stub.deleteMemory(id), true);
  assert.equal((await stub.claimImportedMemory(resource(B))).status, "created");
  assert.equal((await stub.putEvents([ev("1#bb")], B)).created, 1);
  // ... then the delayed update lands: refused, and B's source marker stays.
  const stale = await stub.updateMemoryMutable(id, read.etag, { description: "stale", eventExpiryDuration: 30, strategies: [], updatedAt: Date.now() });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "memory_changed");
  assert.equal((await stub.getMemory(id)).importedFrom, B);
  // So A's still-running import cannot write into B's memory.
  assert.equal((await stub.putEvents([ev("2#aa")], A)).conflict, true);
  assert.equal((await stub.putRecords(id, [{ memoryRecordId: `mem-${"a".repeat(36)}`, memoryStrategyId: "s", namespaces: ["/a/"], content: { text: "from A" }, createdAt: now }], "create", A)).conflict, true);

  // Through the API an update changes only mutable fields: the source survives, and a second stale write is refused.
  const before = await stub.getMemory(id);
  const upd = await call(h, `/agentcore/control/memories/${id}/update`, { description: "updated" }, a.apiKey, "PUT");
  assert.equal(upd.status, 202, upd.text);
  const after = await stub.getMemory(id);
  assert.equal(after.importedFrom, B);
  assert.equal(after.description, "updated");
  assert.notEqual(after.etag, before.etag);
  const second = await stub.updateMemoryMutable(id, before.etag, { eventExpiryDuration: 30, strategies: [], updatedAt: Date.now() });
  assert.equal(second.reason, "memory_changed");
  const listed = await call(h, `/agentcore/memories/${id}/actor/u1/sessions/s1`, { includePayloads: true }, a.apiKey);
  assert.deepEqual((listed.json.events as Array<{ eventId: string }>).map((e) => e.eventId), ["1#bb"], "only B's children");
});
