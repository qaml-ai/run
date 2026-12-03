import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { openSecretBound } from "../worker/src/crypto.ts";
import {
  currentToolHeaderKeyId,
  DEFAULT_TOOL_HEADER_KEY_ID,
  headerSealState,
  needsHeaderSealing,
  openConfigHeaders,
  openToolHeaders,
  sealConfigHeaders,
  toolHeaderSealingMode,
} from "../worker/src/lib/tool-header-seal.ts";
import { redactAgentConfigFields } from "../worker/src/lib/redact.ts";
import { ApiError } from "../worker/src/types.ts";

/**
 * MCP server and webhook tool headers sealed at rest (V2-L16, `lib/tool-header-seal.ts`): the raw SQLite rows of
 * definitions, agents and channels hold no plain value; MCP servers and webhooks still get the right headers; rows from
 * before sealing are sealed on access; the two rollout modes (`read`, then `seal`) work in both orders; a value that
 * can't be opened is a named error on the run that needs it; API responses never carry a value.
 */

const VAULT = { VAULT_SECRET: "fake-tool-header-vault-32-bytes-minimum" };
// Fixture credentials (not real): each must never appear in a stored row or an API response.
const MCP_TOKEN = "Bearer fake-mcp-token-7c1e";
const MCP_SITE = "fake-site-55b0";
const HOOK_SIG = "fake-hook-signature-0a9b";
const SECRETS = [MCP_TOKEN, "fake-mcp-token-7c1e", MCP_SITE, HOOK_SIG];

const assertNoSecret = (text: string, where: string) => {
  for (const s of SECRETS) assert.ok(!text.includes(s), `${where} holds a plain header value`);
};

describe("sealing helpers", () => {
  const cfg = {
    mcpServers: [{ name: "crm", url: "https://crm.example/mcp", headers: { Authorization: MCP_TOKEN, "X-Site": MCP_SITE } }],
    tools: [{ name: "notify", url: "https://hooks.example/n", headers: { "X-Signature": HOOK_SIG } }, { name: "bare" }],
  };

  it("seals every value with a key id, binds it to the tenant and header, and opens it back", async () => {
    const sealed = await sealConfigHeaders(VAULT, "tnt_a", cfg);
    assertNoSecret(JSON.stringify(sealed), "sealed config");
    assert.deepEqual(cfg.mcpServers[0]!.headers.Authorization, MCP_TOKEN, "input changed");
    const value = sealed.mcpServers[0]!.headers!.Authorization!;
    assert.match(value, new RegExp(`^crsh1\\.${DEFAULT_TOOL_HEADER_KEY_ID}\\.b1\\.`));
    assert.equal(headerSealState(sealed), "vs1");
    assert.equal(headerSealState(cfg), "plain");
    assert.equal(headerSealState({ tools: [{ name: "bare" }] }), "");
    assert.deepEqual(await openConfigHeaders(VAULT, "tnt_a", sealed), cfg);
    assert.deepEqual(await openToolHeaders(VAULT, "tnt_a", { kind: "mcp", name: "crm" }, sealed.mcpServers[0]!.headers), cfg.mcpServers[0]!.headers);
    // Another tenant or another header name does not open it.
    const inner = value.slice("crsh1.vs1.".length);
    await assert.rejects(openSecretBound(inner, VAULT.VAULT_SECRET, "camelrun-tool-header:vs1:tnt_b:authorization"));
    await assert.rejects(
      openToolHeaders(VAULT, "tnt_b", { kind: "mcp", name: "crm" }, { Authorization: value }),
      (e: ApiError) => e.code === "tool_header_unsealable" && e.message.includes('MCP server "crm" header "Authorization"') && !e.message.includes(value),
    );
    await assert.rejects(
      openToolHeaders(VAULT, "tnt_a", { kind: "tool", name: "notify" }, { "X-Other": value }),
      (e: ApiError) => e.code === "tool_header_unsealable" && e.message.includes('Webhook tool "notify" header "X-Other"'),
    );
    // Sealing again keeps sealed values (they open), and the two forms mix.
    const mixed = { mcpServers: [{ ...sealed.mcpServers[0]!, headers: { ...sealed.mcpServers[0]!.headers, "X-New": "fake-new" } }] };
    const resealed = await sealConfigHeaders(VAULT, "tnt_a", mixed);
    assert.equal(resealed.mcpServers[0]!.headers!.Authorization, value);
    assert.ok(!JSON.stringify(resealed).includes("fake-new"));
  });

  it("names an unknown key id and a missing VAULT_SECRET, and never uses another key", async () => {
    const sealed = await sealConfigHeaders(VAULT, "tnt_a", cfg);
    const foreign = sealed.mcpServers[0]!.headers!.Authorization!.replace("crsh1.vs1.", "crsh1.vs9.");
    await assert.rejects(
      openToolHeaders(VAULT, "tnt_a", { kind: "mcp", name: "crm" }, { Authorization: foreign }),
      (e: ApiError) => e.code === "tool_header_key_unknown" && e.message.includes('"vs9"'),
    );
    await assert.rejects(sealConfigHeaders({}, "tnt_a", cfg), (e: ApiError) => e.status === 503 && e.code === "vault_secret_missing");
    await assert.rejects(openToolHeaders({}, "tnt_a", { kind: "mcp", name: "crm" }, sealed.mcpServers[0]!.headers),
      (e: ApiError) => e.code === "vault_secret_missing");
    // A plain value is passed through (rows from before sealing) and needs no key.
    assert.deepEqual(await openToolHeaders({}, "tnt_a", { kind: "mcp", name: "crm" }, { A: "plain" }), { A: "plain" });
    // An RPC result keeps a value it can't open sealed (redacted reads still work), never a guess.
    const opened = await openConfigHeaders(VAULT, "tnt_a", { mcpServers: [{ name: "crm", url: "https://x.example", headers: { Authorization: foreign } }] });
    assert.equal(opened.mcpServers[0]!.headers!.Authorization, foreign);
  });

  it("seals with ss1 from Secrets Store when TOOL_HEADER_KEY_ID says so; vs1 values keep opening with vs1", async () => {
    let reads = 0;
    let key = "fake-store-tool-header-key-32-bytes-0a1b";
    const store = { async get() { reads++; return key; } };
    const ss1 = { ...VAULT, TOOL_HEADER_KEY_ID: "ss1", STORE_TOOL_HEADER_KEY: store };
    const viaVs1 = await sealConfigHeaders(VAULT, "tnt_a", cfg);
    const viaSs1 = await sealConfigHeaders(ss1, "tnt_a", cfg);
    assert.equal(headerSealState(viaSs1), "ss1");
    assert.match(viaSs1.mcpServers[0]!.headers!.Authorization!, /^crsh1\.ss1\.b1\./);
    assertNoSecret(JSON.stringify(viaSs1), "an ss1-sealed config");
    assert.equal(reads, 1, "one store read per call, however many headers");
    // Each value opens with the key id it carries: both forms with ss1 current, and vs1 values without the binding.
    assert.deepEqual(await openConfigHeaders(ss1, "tnt_a", viaVs1), cfg);
    assert.deepEqual(await openConfigHeaders(ss1, "tnt_a", viaSs1), cfg);
    assert.deepEqual(await openConfigHeaders(VAULT, "tnt_a", viaVs1), cfg);
    // vs1 keeps sealing when TOOL_HEADER_KEY_ID is unset, with ss1 bound: no switch without the setting.
    assert.equal(headerSealState(await sealConfigHeaders({ ...VAULT, STORE_TOOL_HEADER_KEY: store }, "tnt_a", cfg)), "vs1");
    // An ss1 value with no binding: a named error for the outbound call, kept sealed in an RPC result, and refused on a
    // write that gives it back. Never VAULT_SECRET in its place.
    const header = viaSs1.mcpServers[0]!.headers!;
    await assert.rejects(openToolHeaders(VAULT, "tnt_a", { kind: "mcp", name: "crm" }, header),
      (e: ApiError) => e.status === 503 && e.code === "tool_header_key_unavailable" && e.message.includes('MCP server "crm" header "Authorization"')
        && e.message.includes("no STORE_TOOL_HEADER_KEY binding"));
    assert.equal((await openConfigHeaders(VAULT, "tnt_a", viaSs1)).mcpServers[0]!.headers!.Authorization, header.Authorization);
    await assert.rejects(sealConfigHeaders(VAULT, "tnt_a", viaSs1), (e: ApiError) => e.code === "tool_header_key_unavailable");
    await assert.rejects(sealConfigHeaders({ ...VAULT, TOOL_HEADER_KEY_ID: "ss1" }, "tnt_a", cfg), (e: ApiError) => e.code === "tool_header_key_unavailable");
    // A store read that fails is named too.
    const down = { ...VAULT, TOOL_HEADER_KEY_ID: "ss1", STORE_TOOL_HEADER_KEY: { async get(): Promise<string> { throw new Error("Secret not found"); } } };
    await assert.rejects(sealConfigHeaders(down, "tnt_a", cfg), (e: ApiError) => e.code === "tool_header_key_unavailable" && /secret_store_unavailable/.test(e.message));
    // The store value changed in place: every ss1 value fails by name (why a new key is a new key id).
    key = "fake-a-different-tool-header-key-32-bytes";
    await assert.rejects(openToolHeaders(ss1, "tnt_a", { kind: "mcp", name: "crm" }, header),
      (e: ApiError) => e.code === "tool_header_unsealable" && e.message.includes("STORE_TOOL_HEADER_KEY"));
    assert.throws(() => currentToolHeaderKeyId({ TOOL_HEADER_KEY_ID: "ss2" }), (e: ApiError) => e.code === "invalid_setting");
    assert.equal(currentToolHeaderKeyId({}), DEFAULT_TOOL_HEADER_KEY_ID);
  });

  it("reserves the sealed prefix and honours TOOL_HEADER_SEALING", async () => {
    await assert.rejects(
      sealConfigHeaders(VAULT, "tnt_a", { tools: [{ name: "t", headers: { A: "crsh1.vs1.b1.not.real" } }] }),
      (e: ApiError) => e.status === 400 && e.code === "invalid_request",
    );
    const read = { ...VAULT, TOOL_HEADER_SEALING: "read" };
    assert.equal(toolHeaderSealingMode(read), "read");
    assert.equal(toolHeaderSealingMode(VAULT), "seal");
    assert.deepEqual(await sealConfigHeaders(read, "tnt_a", cfg), cfg);
    assert.equal(needsHeaderSealing(read, cfg), false);
    assert.equal(needsHeaderSealing(VAULT, cfg), true);
    assert.throws(() => toolHeaderSealingMode({ TOOL_HEADER_SEALING: "on" }), (e: ApiError) => e.code === "invalid_setting");
  });

  it("redaction shows only names, for sealed and plain values alike", async () => {
    const sealed = await sealConfigHeaders(VAULT, "tnt_a", cfg);
    for (const c of [cfg, sealed]) {
      const out = redactAgentConfigFields(c);
      assert.deepEqual(out.mcpServers[0]!.headers, { Authorization: "***", "X-Site": "***" });
      assert.ok(!JSON.stringify(out).includes("crsh1."));
    }
  });
});

describe("tool headers at rest, end to end", { timeout: 240_000 }, () => {
  let dir: string;
  let mcp: Server;
  let hook: Server;
  let mcpBase: string;
  let hookBase: string;
  const mcpSeen: Array<{ authorization?: string; site?: string; method: string }> = [];
  const hookSeen: Array<{ signature?: string }> = [];
  let tenant: { tenantId: string; apiKey: string };

  type Started = Awaited<ReturnType<typeof unstable_startWorker>>;
  async function start(vars: Record<string, string>, persist: string | false): Promise<Started> {
    const config = join(dir, `wrangler-${Date.now()}.json`);
    writeFileSync(config, JSON.stringify({
      name: "tool-header-sealing",
      main: fileURLToPath(new URL("./fixtures/tool-header-sealing-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET: "fake-tool-header-admin", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", ...vars },
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      ] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "ChannelDO"] }],
    }));
    return unstable_startWorker({
      config,
      dev: { persist: persist as never, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
  }

  const api = (w: Started) => async (method: string, path: string, body?: unknown) => {
    const res = await w.fetch(`https://sealing.test${path}`, {
      method,
      headers: { Authorization: `Bearer ${tenant.apiKey}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    assertNoSecret(text, `${method} ${path}`);
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const hookOp = (w: Started) => async (op: string, body: Record<string, unknown>) => {
    const res = await w.fetch(`https://sealing.test/_test/${op}`, { method: "POST", body: JSON.stringify({ tenantId: tenant.tenantId, ...body }) });
    const out = await res.json() as { result?: unknown; error?: { message: string; code: string } };
    if (out.error) throw new Error(`${op}: ${out.error.code} ${out.error.message}`);
    return out.result as Record<string, unknown> | null;
  };

  const servers = () => [{
    name: "crm", url: `${mcpBase}/mcp`, deferred: false, headers: { Authorization: MCP_TOKEN, "X-Site": MCP_SITE },
  }];
  const tools = () => [{
    name: "notify", description: "Notify", url: `${hookBase}/hook`, headers: { "X-Signature": HOOK_SIG },
    parameters: { type: "object", properties: {} },
  }];

  /** Runs one MCP call and one webhook call on the agent and checks what the servers received. */
  async function assertOutbound(w: Started, key: string) {
    const call = api(w);
    mcpSeen.length = 0;
    hookSeen.length = 0;
    const m = await call("POST", `/v2/agents/${key}/runs`, { prompt: "[CALL:crm__lookup {}]", wait: true });
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.equal(m.body.status, "completed", JSON.stringify(m.body.error));
    const toolCall = mcpSeen.find((r) => r.method === "tools/call");
    assert.ok(toolCall, "the MCP server got no tools/call");
    assert.ok(mcpSeen.every((r) => r.authorization === MCP_TOKEN && r.site === MCP_SITE), "an MCP request had the wrong headers");
    const h = await call("POST", `/v2/agents/${key}/runs`, { prompt: "[CALL:notify {}]", wait: true });
    assert.equal(h.body.status, "completed", JSON.stringify(h.body.error));
    assert.equal(hookSeen.length, 1);
    assert.ok(hookSeen[0]!.signature === HOOK_SIG, "the webhook got the wrong header");
  }

  async function assertAgentSealed(w: Started, agentId: string) {
    const raw = await hookOp(w)("agent-raw", { agentId });
    assert.ok(raw, "no config row");
    assertNoSecret(String(raw.config_json), "the AgentDO config row");
    assert.ok(String(raw.config_json).includes("crsh1.vs1."));
    assert.equal(raw.headers_sealed_by, "vs1");
  }

  /** The stored JSON with every sealed header value replaced by its plain value: a row from before sealing. */
  function legacy(json: string): string {
    const cfg = JSON.parse(json) as { mcpServers?: Array<{ headers?: Record<string, string> }>; tools?: Array<{ headers?: Record<string, string> }> };
    for (const s of cfg.mcpServers ?? []) if (s.headers) s.headers = { Authorization: MCP_TOKEN, "X-Site": MCP_SITE };
    for (const t of cfg.tools ?? []) if (t.headers) t.headers = { "X-Signature": HOOK_SIG };
    return JSON.stringify(cfg);
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "v2-tool-header-sealing-"));
    mcp = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        let rpc: { id?: number | string; method?: string } = {};
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        mcpSeen.push({ authorization: req.headers.authorization, site: req.headers["x-site"] as string | undefined, method: String(rpc.method ?? req.method) });
        if (rpc.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result = rpc.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
          : rpc.method === "tools/list"
            ? { tools: [{ name: "lookup", description: "Look up a record", inputSchema: { type: "object", properties: {} } }] }
            : rpc.method === "tools/call" ? { content: [{ type: "text", text: "found" }] } : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    hook = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        hookSeen.push({ signature: req.headers["x-signature"] as string | undefined });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => hook.listen(0, "127.0.0.1", r));
    mcpBase = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;
    hookBase = `http://127.0.0.1:${(hook.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((r) => mcp?.close(() => r()));
    await new Promise<void>((r) => hook?.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("seals every stored copy, sends the right headers, migrates old rows and names what can't be opened", async () => {
    const state = join(dir, "state");
    // Deploy 2 (seal) on a fresh deployment.
    let w = await start({ ...VAULT }, state);
    try {
      const created = await (await w.fetch("https://sealing.test/v2/tenants", {
        method: "POST",
        headers: { "X-Admin-Key": "fake-tool-header-admin", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "sealing", initialCreditsUsd: 5 }),
      })).json() as { tenantId: string; apiKey: string };
      tenant = { tenantId: created.tenantId, apiKey: created.apiKey };
      const call = api(w);
      const op = hookOp(w);

      // A definition: sealed in TenantDO SQLite, redacted on read, opened for the RPC that copies it into agents.
      const put = await call("PUT", "/v2/definitions/d1", { instructions: "x", mcpServers: servers(), tools: tools() });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      assert.deepEqual(put.body.config.mcpServers[0].headers, { Authorization: "***", "X-Site": "***" });
      const defRaw = (await op("definition-raw", { slug: "d1" }))!;
      assertNoSecret(String(defRaw.config_json), "the definitions row");
      assert.equal(defRaw.headers_sealed_by, "vs1");
      const defRpc = (await op("definition-rpc", { slug: "d1" }))!;
      assert.ok(!JSON.stringify(defRpc).includes("crsh1."), "a sealed value left the TenantDO");
      assert.equal((defRpc.config as { mcpServers: Array<{ headers: Record<string, string> }> }).mcpServers[0]!.headers.Authorization, MCP_TOKEN);
      // Writing the redacted definition back keeps the saved values.
      const back = await call("PUT", "/v2/definitions/d1", { ...put.body.config, instructions: "y" });
      assert.equal(back.status, 200, JSON.stringify(back.body));
      assertNoSecret(String((await op("definition-raw", { slug: "d1" }))!.config_json), "the definitions row after a round trip");

      // Agents: from the definition, and with their own servers and tools.
      const fromDef = await call("PUT", "/v2/agents/from-def", { definition: "d1" });
      assert.ok([200, 201].includes(fromDef.status), JSON.stringify(fromDef.body));
      const own = await call("PUT", "/v2/agents/own", { mcpServers: servers(), tools: tools() });
      assert.ok([200, 201].includes(own.status), JSON.stringify(own.body));
      for (const a of [fromDef, own]) {
        await assertAgentSealed(w, a.body.id);
        const st = (await op("agent-state", { agentId: a.body.id }))!;
        assert.ok(!JSON.stringify(st).includes("crsh1."), "a sealed value left the AgentDO");
        assert.equal((await call("GET", `/v2/agents/${a.body.key}`)).status, 200);
      }
      await assertOutbound(w, "from-def");
      await assertOutbound(w, "own");

      // A fork: the child seals its own copy and still calls with the right headers.
      const fork = await call("POST", "/v2/agents/own/fork", { key: "forked" });
      assert.ok([200, 201].includes(fork.status), JSON.stringify(fork.body));
      await assertAgentSealed(w, fork.body.id);
      await assertOutbound(w, "forked");

      // Lazy migration: rows from before sealing are read as plain, and sealed on access.
      const ownId = own.body.id as string;
      const sealedJson = String((await op("agent-raw", { agentId: ownId }))!.config_json);
      await op("agent-write-raw", { agentId: ownId, json: legacy(sealedJson), sealedBy: null });
      assert.ok(String((await op("agent-raw", { agentId: ownId }))!.config_json).includes(HOOK_SIG), "the legacy row was not written");
      assert.equal((await call("GET", "/v2/agents/own")).status, 200);
      await assertAgentSealed(w, ownId);
      await op("agent-write-raw", { agentId: ownId, json: legacy(sealedJson), sealedBy: null });
      await assertOutbound(w, "own");
      await assertAgentSealed(w, ownId);
      await op("definition-write-raw", { slug: "d1", json: legacy(String(defRaw.config_json)) });
      assert.equal((await call("GET", "/v2/definitions/d1")).status, 200);
      const migratedDef = (await op("definition-raw", { slug: "d1" }))!;
      assertNoSecret(String(migratedDef.config_json), "the migrated definitions row");
      assert.equal(migratedDef.headers_sealed_by, "vs1");

      // A channel's agent config: sealed in its row, migrated on access, opened for the agent it creates.
      const ch = await call("POST", "/v2/channels", { kind: "http", name: "c1", agentConfig: { mcpServers: servers(), tools: tools() } });
      assert.equal(ch.status, 201, JSON.stringify(ch.body));
      const channelId = ch.body.id as string;
      const chRaw = (await op("channel-raw", { channelId }))!;
      assertNoSecret(String(chRaw.agent_config_json), "the channels row");
      assert.equal(chRaw.headers_sealed_by, "vs1");
      await op("channel-write-raw", { channelId, json: legacy(String(chRaw.agent_config_json)) });
      await op("channel-runtime", { channelId });
      assertNoSecret(String((await op("channel-raw", { channelId }))!.agent_config_json), "the migrated channels row");
      const chAgent = (await op("channel-agent", { channelId, agentKey: "ch-agent" }))!;
      await assertAgentSealed(w, String(chAgent.agentId));
      await assertOutbound(w, "ch-agent");
      // An adapter channel: its ChannelDO keeps the sealed config too.
      const adapterCh = await call("POST", "/v2/channels", {
        kind: "http", name: "c2", scope: "thread", agentConfig: { mcpServers: servers(), tools: tools() },
      });
      assert.equal(adapterCh.status, 201, JSON.stringify(adapterCh.body));
      assertNoSecret(String((await op("channel-raw", { channelId: adapterCh.body.id }))!.agent_config_json), "the adapter channel's row");
      const doRaw = await op("channel-do-raw", { channelId: adapterCh.body.id }) as unknown as string | null;
      assert.ok(doRaw && doRaw.includes("crsh1.vs1."), "the ChannelDO kept no sealed config");
      assertNoSecret(doRaw, "the ChannelDO config");

      // A value under a key this deployment does not have, or one that was tampered with: reads still work (redacted),
      // the run that needs it fails by name, and no value is in the error.
      for (const [edit, code] of [
        [(s: string) => s.replaceAll("crsh1.vs1.", "crsh1.vs9."), "tool_header_key_unknown"],
        [(s: string) => s.replace(/(crsh1\.vs1\.b1\.[^.]+\.)(.)/g, (_m, p: string, c: string) => p + (c === "A" ? "B" : "A")), "tool_header_unsealable"],
      ] as const) {
        await op("agent-write-raw", { agentId: ownId, json: edit(sealedJson), sealedBy: "vs1" });
        const read = await call("GET", "/v2/agents/own");
        assert.equal(read.status, 200, JSON.stringify(read.body));
        assert.deepEqual(read.body.mcpServers[0].headers, { Authorization: "***", "X-Site": "***" });
        mcpSeen.length = 0;
        const run = await call("POST", "/v2/agents/own/runs", { prompt: "[CALL:crm__lookup {}]", wait: true });
        assert.equal(run.body.status, "failed", JSON.stringify(run.body));
        assert.equal(mcpSeen.length, 0, "a request went out without its headers");
        assert.equal(run.body.error?.code, code, JSON.stringify(run.body.error));
        assert.match(run.body.error.message, /MCP server "crm" header "(Authorization|X-Site)"/);
        assert.ok(!run.body.error.message.includes("crsh1."));
      }
      // Setting the headers again repairs it.
      assert.ok([200, 201].includes((await call("PUT", "/v2/agents/own", { mcpServers: servers(), tools: tools() })).status));
      await assertAgentSealed(w, ownId);
      await assertOutbound(w, "own");
    } finally {
      await w.dispose();
    }

    // Rolled back to deploy 1 (read): sealed rows still open; new writes are stored as given.
    w = await start({ ...VAULT, TOOL_HEADER_SEALING: "read" }, state);
    let plainId: string;
    try {
      await assertOutbound(w, "own");
      const plain = await api(w)("PUT", "/v2/agents/plain", { mcpServers: servers(), tools: tools() });
      assert.ok([200, 201].includes(plain.status), JSON.stringify(plain.body));
      plainId = plain.body.id;
      const raw = (await hookOp(w)("agent-raw", { agentId: plainId }))!;
      assert.ok(String(raw.config_json).includes(HOOK_SIG), "read mode sealed a new value");
      assert.equal(raw.headers_sealed_by, "plain");
      await assertOutbound(w, "plain");
    } finally {
      await w.dispose();
    }

    // Deploy 2 again (seal): the plain row is sealed on its next use.
    w = await start({ ...VAULT }, state);
    try {
      await assertOutbound(w, "plain");
      await assertAgentSealed(w, plainId);
    } finally {
      await w.dispose();
    }
  });

  it("refuses to store a header without VAULT_SECRET, as provider keys do", async () => {
    const w = await start({}, false);
    try {
      const res = await w.fetch("https://sealing.test/v2/tenants", {
        method: "POST",
        headers: { "X-Admin-Key": "fake-tool-header-admin", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "no-vault", initialCreditsUsd: 1 }),
      });
      const created = await res.json() as { tenantId: string; apiKey: string };
      tenant = { tenantId: created.tenantId, apiKey: created.apiKey };
      const call = api(w);
      const refused = await call("PUT", "/v2/definitions/d", { mcpServers: servers() });
      assert.equal(refused.status, 503, JSON.stringify(refused.body));
      assert.equal(refused.body.error.code, "vault_secret_missing");
      assert.equal((await call("PUT", "/v2/definitions/d", { instructions: "no headers" })).status, 200);
    } finally {
      await w.dispose();
    }
  });
});
