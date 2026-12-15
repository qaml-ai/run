/**
 * An agent made from a definition, a channel or a Managed Agents import has the tool list, approvals, network,
 * workspace and sandbox settings its sources give it (lib/agent-policy.ts), as one made with them in the request has.
 */
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { childPolicy, delegateSandbox, resolveAgentPolicy } from "../worker/src/lib/agent-policy.ts";
import type { BuiltinSuite } from "../worker/src/types.ts";

const ADMIN_SECRET = "agent-config-sources-admin";
const VAULT_SECRET = "agent-config-sources-vault-32-bytes!!";
const ANTHROPIC_KEY = "sk-ant-api03-config-sources-0001";

const LIMITED = {
  builtins: ["files", "bash"] as BuiltinSuite[],
  builtinTools: [] as string[],
  approvalRequired: ["bash"],
  network: { allowedHosts: ["example.com"] },
  workspace: { readOnlyPaths: ["ref"] },
};

describe("resolveAgentPolicy", () => {
  it("keeps the parent run scope and intersects grants across all child layers", () => {
    const result = childPolicy(
      { keyScope: "run", builtinTools: ["web_search", "web_fetch"], webTools: { fetch: { allowedDomains: ["example.org"] } } },
      { keyScope: "other", webProviders: { enabled: false }, builtinTools: ["web_fetch", "web_extract"],
        webTools: { fetch: { blockedDomains: ["private.example.org"] } } },
      { keyScope: null, webProviders: { enabled: true }, builtinTools: ["web_fetch", "web_search", "web_extract"],
        webTools: { fetch: { allowedDomains: ["docs.example.org", "example.net"] } } },
    );
    assert.equal(result.keyScope, "run");
    assert.deepEqual(result.builtinTools, ["web_fetch"]);
    assert.deepEqual(result.webProviders, { enabled: false });
    assert.deepEqual(result.webTools?.fetch?.allowedDomains, ["docs.example.org"]);
    assert.deepEqual(result.webTools?.fetch?.blockedDomains, ["private.example.org"]);
    assert.deepEqual(childPolicy({ builtinTools: [] }, {}, { builtinTools: ["web_fetch"] }).builtinTools, []);
    assert.equal(childPolicy({}, { keyScope: "limited" }, { keyScope: "other" }).keyScope, "limited");
  });
  // A deployment without instance types (the default only), and one with them (Cloudflare Containers, sizes on).
  const NO_SIZES = {};
  const SIZES = { CAMELFS_VM_SIZES: "on", CAMELFS_CONTAINER_DO: {} as never };
  it("a delegate replaces a Dockerfile build as a unit and validates overrides against inherited settings", () => {
    const dockerfile = "FROM python:3.12-slim\nRUN pip install requests";
    const parent = { vmIdleTimeoutS: 400, sandbox: { packages: { system: ["chromium"] } } };
    const next = delegateSandbox(SIZES, parent, { dockerfile });
    assert.deepEqual(next.sandbox, { dockerfile, packages: { pip: ["requests"] } });
    assert.deepEqual(delegateSandbox(SIZES, { sandbox: next.sandbox! }, { packages: { pip: ["playwright"] } }).sandbox,
      { packages: { pip: ["playwright"] } });
    assert.throws(() => delegateSandbox(SIZES, parent, { instanceType: "standard-4" }), /60 to 318 at standard-4/);
    assert.throws(() => delegateSandbox(NO_SIZES, {}, parent.sandbox), /Cloudflare Containers/);
  });
  it("takes each field from the last layer that sets it, keeping an empty list and null", () => {
    assert.deepEqual(resolveAgentPolicy(NO_SIZES, { ...LIMITED, sandbox: { packages: { pip: ["requests"] } } }, null, {}), {
      builtinTools: [],
      approvalRequired: ["bash"],
      network: { allowedHosts: ["example.com"] },
      workspace: { readOnlyPaths: ["ref"] },
      sandbox: { packages: { pip: ["requests"] } },
      instanceType: null,
      vmIdleTimeoutS: null,
      vmPrewarm: null,
    });
    assert.deepEqual(resolveAgentPolicy(NO_SIZES, LIMITED, { network: null }, { workspace: null, builtinTools: null }), {
      builtinTools: null,
      approvalRequired: ["bash"],
      network: null,
      workspace: null,
    });
    assert.deepEqual(resolveAgentPolicy(NO_SIZES, null, {}, {}), {});
    assert.throws(() => resolveAgentPolicy(NO_SIZES, { network: "everything" as never }), /network/);
  });
  it("splits sandbox.instanceType, idleTimeoutSeconds, and prewarm from the environment; defaults are stored as none", () => {
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { instanceType: "standard-3" } }), { sandbox: null, instanceType: "standard-3", vmIdleTimeoutS: null, vmPrewarm: null });
    assert.deepEqual(
      resolveAgentPolicy(SIZES, { sandbox: { packages: { pip: ["requests"] }, instanceType: "standard-1" } }),
      { sandbox: { packages: { pip: ["requests"] } }, instanceType: "standard-1", vmIdleTimeoutS: null, vmPrewarm: null },
    );
    // A later layer's sandbox replaces all sandbox fields: omitting one returns it to the default.
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { instanceType: "standard-4", prewarm: "never" } }, { sandbox: { packages: { npm: ["tsx"] } } }), {
      sandbox: { packages: { npm: ["tsx"] } },
      instanceType: null,
      vmIdleTimeoutS: null,
      vmPrewarm: null,
    });
    // standard-2 is the default (stored as none); standard-1, the cheaper option, is a size of its own.
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { instanceType: "standard-2" } }), { sandbox: null, instanceType: null, vmIdleTimeoutS: null, vmPrewarm: null });
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { instanceType: "standard-1" } }), { sandbox: null, instanceType: "standard-1", vmIdleTimeoutS: null, vmPrewarm: null });
    assert.throws(() => resolveAgentPolicy(SIZES, { sandbox: { instanceType: "large" as never } }), /instanceType/);
    // sandbox.idleTimeoutSeconds is split out too, and checked against the bound for the agent's size (lib/vm-idle.ts).
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { instanceType: "standard-4", idleTimeoutSeconds: 300 } }), {
      sandbox: null,
      instanceType: "standard-4",
      vmIdleTimeoutS: 300,
      vmPrewarm: null,
    });
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { idleTimeoutSeconds: 540 } }), { sandbox: null, instanceType: null, vmIdleTimeoutS: 540, vmPrewarm: null });
    assert.throws(() => resolveAgentPolicy(SIZES, { sandbox: { instanceType: "standard-4", idleTimeoutSeconds: 400 } }), /60 to 318 at standard-4/);
    // sandbox.prewarm is split out and validated ("auto" | "always" | "never" | null).
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { prewarm: "never" } }), { sandbox: null, instanceType: null, vmIdleTimeoutS: null, vmPrewarm: "never" });
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { prewarm: "always" } }), { sandbox: null, instanceType: null, vmIdleTimeoutS: null, vmPrewarm: "always" });
    assert.deepEqual(resolveAgentPolicy(SIZES, { sandbox: { prewarm: "auto" } }), { sandbox: null, instanceType: null, vmIdleTimeoutS: null, vmPrewarm: "auto" });
    assert.throws(
      () => resolveAgentPolicy(SIZES, { sandbox: { prewarm: "eager" as never } }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 400 && (err as { code?: string }).code === "invalid_prewarm_mode",
    );
    // Without sizes the default is still accepted; another size is a named 501, never the default instead.
    assert.deepEqual(resolveAgentPolicy(NO_SIZES, { sandbox: { instanceType: "standard-2" } }), { sandbox: null, instanceType: null, vmIdleTimeoutS: null, vmPrewarm: null });
    assert.throws(
      () => resolveAgentPolicy(NO_SIZES, { sandbox: { instanceType: "standard-1" } }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 501 && (err as { code?: string }).code === "instance_type_unsupported",
    );
  });
});

const ENVIRONMENT = {
  id: "env_011CONFIGSRC",
  type: "environment",
  name: "reviewed",
  metadata: { "camelrun.workspace": "read_only" },
  config: { type: "cloud", networking: { type: "unrestricted" } },
  archived_at: null,
};
const SRC_AGENT = {
  id: "agent_011CONFIGSRC",
  type: "agent",
  name: "Imported",
  description: null,
  system: "Be brief.",
  model: { id: "mock/echo" },
  tools: [{ type: "agent_toolset_20260401" }],
  mcp_servers: [],
  skills: [],
  metadata: {},
  multiagent: null,
  version: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: null,
};
const SESSION = {
  id: "sesn_011CONFIGSRC",
  type: "session",
  agent: SRC_AGENT,
  environment_id: ENVIRONMENT.id,
  title: "imported",
  metadata: {},
  vault_ids: [],
  resources: [],
  created_at: "2026-10-03T00:00:00.000Z",
  updated_at: "2026-10-03T00:05:00.000Z",
  archived_at: null,
};

describe("agents made from definitions, channels and imports", () => {
  let dir: string;
  let fake: Server;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let url: string;
  let apiKey: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`, "content-type": "application/json",
        ...(path === "/v2/mcp" ? { accept: "application/json, text/event-stream" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const policyOf = async (key: string) => {
    const got = await call("GET", `/v2/agents/${encodeURIComponent(key)}`);
    assert.equal(got.status, 200, got.text);
    const { builtinTools, approvalRequired, network, workspace, sandbox } = got.body;
    return { builtinTools, approvalRequired, network, workspace, sandbox };
  };
  const limited = { builtinTools: [], approvalRequired: ["bash"], network: { allowedHosts: ["example.com"] }, workspace: { readOnlyPaths: ["ref"] }, sandbox: { instanceType: "standard-2" } };

  before(async () => {
    fake = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://fake").pathname;
      const send = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers["x-api-key"] !== ANTHROPIC_KEY) return send({ type: "error", error: { type: "authentication_error", message: "bad key" } }, 401);
      const page = (data: unknown[]) => send({ data, next_page: null });
      switch (path) {
        case "/v1/agents": return page([SRC_AGENT]);
        case `/v1/agents/${SRC_AGENT.id}/versions`: return page([SRC_AGENT]);
        case `/v1/agents/${SRC_AGENT.id}`: return send(SRC_AGENT);
        case "/v1/environments": return page([ENVIRONMENT]);
        case "/v1/sessions": return page([SESSION]);
        case `/v1/sessions/${SESSION.id}`: return send(SESSION);
        case `/v1/sessions/${SESSION.id}/events`: return page([]);
        case "/v1/vaults": case "/v1/memory_stores": return page([]);
        default: return send({ type: "error", error: { type: "not_found_error", message: path } }, 404);
      }
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    dir = mkdtempSync(join(tmpdir(), "agent-config-sources-"));
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name: "agent-config-sources-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_URL: "",
        CAMELFS_VM_PREWARM: "off",
        DEFAULT_MODEL: "mock/echo",
        ALLOW_MOCK_MODELS: "1",
        COMPAT_ANTHROPIC_API_ORIGIN: `http://127.0.0.1:${(fake.address() as { port: number }).port}`,
      },
      r2_buckets: [
        { binding: "MEDIA_BUCKET", bucket_name: "agent-config-sources-media" },
        { binding: "CAMELFS_BUCKET", bucket_name: "agent-config-sources-camelfs" },
      ],
      ...agentBindings({ lineage: true }),
    }));
    worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
    url = (await worker.url).toString().replace(/\/$/, "");
    ({ apiKey } = await CamelRun.createTenant({ baseUrl: url, adminKey: ADMIN_SECRET, name: "config-sources", initialCreditsUsd: 5 }));
    const def = await call("PUT", "/v2/definitions/limited", { model: "mock/echo", ...LIMITED });
    assert.equal(def.status, 200, def.text);
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => fake?.close(() => resolve()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("PUT /v2/agents with a definition takes its settings, and the request's own override them", async () => {
    assert.equal((await call("PUT", "/v2/agents/from-def", { definition: "limited" })).status, 201);
    assert.deepEqual(await policyOf("from-def"), limited);
    const overridden = await call("PUT", "/v2/agents/from-def-open", { definition: "limited", builtinTools: null, network: null, workspace: null });
    assert.equal(overridden.status, 201, overridden.text);
    assert.deepEqual(await policyOf("from-def-open"), { ...limited, builtinTools: undefined, network: undefined, workspace: undefined });
  });

  it("a definition's sandbox environment is refused where environments can't be built, leaving no agent", async () => {
    assert.equal((await call("PUT", "/v2/definitions/with-env", { model: "mock/echo", sandbox: { packages: { pip: ["requests"] } } })).status, 200);
    const put = await call("PUT", "/v2/agents/from-env-def", { definition: "with-env" });
    assert.equal(put.status, 501, put.text);
    assert.equal(put.body.error?.code, "environment_unsupported");
    assert.equal((await call("GET", "/v2/agents/from-env-def")).status, 404);
  });

  it("a channel's agent takes its definition's settings and the channel's own", async () => {
    const channel = await call("POST", "/v2/channels", { kind: "http", definition: "limited", agentConfig: { approvalRequired: ["files*"] } });
    assert.equal(channel.status, 201, channel.text);
    const delivery = await call("POST", `/v2/channels/${channel.body.id}/inbound`, { text: "hello" });
    assert.equal(delivery.status, 202, delivery.text);
    assert.deepEqual(await policyOf(delivery.body.agentKey), { ...limited, approvalRequired: ["files*"] });
  });

  it("swarm overrides cannot reopen a definition's web access or replace its domain rules", async () => {
    const definition = await call("PUT", "/v2/definitions/web-worker", {
      model: "mock/echo", builtins: ["web_fetch", "web_search"], builtinTools: ["web_fetch"],
      webProviders: { enabled: false }, webTools: { fetch: { allowedDomains: ["example.org"] } },
    });
    assert.equal(definition.status, 200, definition.text);
    const swarm = await call("POST", "/v2/swarms", {
      target: { definition: "web-worker", webProviders: { enabled: true }, builtinTools: ["web_search", "web_fetch"],
        webTools: { fetch: { allowedDomains: ["docs.example.org", "example.net"] } } },
      items: ["test"], keepAgents: true, wait: true,
    });
    assert.equal(swarm.status, 200, swarm.text);
    const worker = await call("GET", `/v2/agents/${swarm.body.items[0].agentId}`);
    assert.equal(worker.status, 200, swarm.text);
    assert.deepEqual(worker.body.builtinTools, ["web_fetch"]);
    assert.deepEqual(worker.body.webProviders, { enabled: false });
    assert.deepEqual(worker.body.webTools.fetch.allowedDomains, ["docs.example.org"]);
  });

  it("a delegate on an unscoped agent inherits the active run scope over its definition", async () => {
    await call("PUT", "/v2/definitions/scoped-worker", { model: "mock/default", builtins: ["web_search"], keyScope: "other" });
    await call("PUT", "/v2/agents/unscoped", { model: "mock/default", builtins: ["delegate"] });
    const run = await call("POST", "/v2/agents/unscoped/runs", {
      keyScope: "restricted", wait: true,
      prompt: 'Delegate [CALL:delegate {"prompt":"hello","definition":"scoped-worker","key":"scoped-child"}]',
    });
    assert.equal(run.body.status, "completed", run.text);
    const child = await call("GET", "/v2/agents/scoped-child");
    assert.equal(child.status, 200, run.body.text);
    assert.equal(child.body.keyScope, "restricted");
  });

  it("a delegate applies definition and call overrides, then restores the parent's settings on key reuse", async () => {
    const parent = { model: "mock/echo", thinkingLevel: "medium", sandbox: { idleTimeoutSeconds: 120, prewarm: "never" } };
    assert.equal((await call("PUT", "/v2/agents/lead", { ...parent, builtins: ["delegate"] })).status, 201);
    assert.equal((await call("PUT", "/v2/definitions/helper", {
      model: "mock/default", thinkingLevel: "high", sandbox: { prewarm: "auto" },
    })).status, 200);
    const delegate = async (overrides: object) => {
      const args = { key: "helper-child", prompt: "hello", ...overrides };
      const run = await call("POST", "/v2/agents/lead/runs", {
        wait: true, prompt: `Delegate [CALL:delegate ${JSON.stringify(args)}]`,
      });
      assert.equal(run.body.toolCalls?.find((t: { name: string }) => t.name === "delegate")?.ok, true, run.text);
      const child = await call("GET", "/v2/agents/helper-child");
      assert.equal(child.status, 200, child.text);
      const { model, thinkingLevel, sandbox } = child.body;
      return { model, thinkingLevel, sandbox };
    };
    const inherited = { instanceType: "standard-2", ...parent.sandbox };
    assert.deepEqual(await delegate({ definition: "helper" }), {
      model: "mock/default", thinkingLevel: "high", sandbox: { ...inherited, prewarm: "auto" },
    });
    assert.deepEqual(await delegate({ definition: "helper", model: " ", thinkingLevel: "", instructions: "", branch: "", collectTo: "" }), {
      model: "mock/default", thinkingLevel: "high", sandbox: { ...inherited, prewarm: "auto" },
    });
    const overrides = { model: "mock/fast", thinkingLevel: "off", sandbox: { idleTimeoutSeconds: 60 } };
    assert.deepEqual(await delegate({ definition: "helper", ...overrides }), {
      ...overrides, sandbox: { ...inherited, prewarm: "auto", ...overrides.sandbox },
    });
    assert.deepEqual(await delegate({ sandbox: null }), { ...parent, sandbox: { instanceType: "standard-2" } });
    assert.deepEqual(await delegate({}), { ...parent, sandbox: inherited });
  });

  it("applies and clears both web settings on repeat channel deliveries", async () => {
    const path = "/v2/definitions/web-channel";
    const webTools = { fetch: { allowedDomains: ["example.org"] } };
    const webProviders = { enabled: false };
    await call("PUT", path, { model: "mock/echo", webTools, webProviders });
    const channel = await call("POST", "/v2/channels", { kind: "http", definition: "web-channel" });
    const deliver = async (text: string) => {
      const delivery = await call("POST", `/v2/channels/${channel.body.id}/inbound`, { text });
      assert.equal(delivery.status, 202, delivery.text);
      return (await call("GET", `/v2/agents/${encodeURIComponent(delivery.body.agentKey)}`)).body;
    };
    const first = await deliver("first");
    assert.deepEqual(first.webTools, webTools);
    assert.deepEqual(first.webProviders, webProviders);
    await call("PUT", path, { model: "mock/echo", webTools: null, webProviders: null });
    const next = await deliver("next");
    assert.equal(next.id, first.id);
    assert.equal(next.webTools ?? null, null);
    assert.equal(next.webProviders ?? null, null);
  });

  it("the Hosted MCP upsert_agent takes its definition's settings", async () => {
    const res = await call("POST", "/v2/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "upsert_agent", arguments: { key: "from-mcp", definition: "limited" } },
    });
    assert.equal(res.status, 200, res.text);
    assert.doesNotMatch(res.text, /"isError":true/, res.text);
    assert.deepEqual(await policyOf("from-mcp"), limited);
  });

  it("an imported Managed Agents session runs under its environment's workspace policy", async () => {
    const res = await fetch(`${url}/anthropic/v1/_camelrun/import`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify({ anthropic_api_key: ANTHROPIC_KEY }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const policy = await policyOf(`cma_${SESSION.id}`);
    assert.equal(policy.workspace?.readOnly, true, JSON.stringify(policy));
  });
});
