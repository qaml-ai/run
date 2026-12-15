import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { computeConfigHash } from "../worker/src/lib/config-hash.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";
import { ApiError, type Env } from "../worker/src/types.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { workerHooks } from "./helpers/worker-hooks.ts";

const hooks = workerHooks();
const { default: app } = await import("../worker/src/index.ts");
const { experiment } = await import("../worker/src/tenant/experiments.ts");
hooks.deregister();

const missing = (method: string) => new TypeError(`The RPC receiver does not implement the method "${method}".`);
const bearer = "cr_live_tnt_test.secret";

function client(tenant: object, store: object, agent: object = {}) {
  const idFromName = (id: string) => id;
  const env = {
    TENANT_DO: { idFromName, get: () => ({
      verifyApiKey: async () => ({ tenantId: "tnt_test", keyId: "key_1", scopes: ["*"] }), ...tenant,
    }) },
    AGENT_DO: { idFromName, get: (id: string) => id === "evals:tnt_test" ? store : agent },
  } as unknown as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const send = async (path: string, init: RequestInit) => app.fetch(new Request("https://test/v2/" + path, init), env, ctx);
  const api = (path: string, body?: object) => send(path, {
    headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  const { call } = createMcpClient({
    send: init => send("mcp", { method: "POST", ...init }), defaultBearer: bearer, assertOkStatus: true,
  });
  return { env, api, call };
}

async function draft(t: TestContext, store: object, agent: object) {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec(`CREATE TABLE tenant_profile(id INTEGER, tenant_id TEXT);
    INSERT INTO tenant_profile VALUES (1, 'tnt_test');
    CREATE TABLE agents_index(id TEXT, agent_key TEXT);
    INSERT INTO agents_index VALUES ('agt_test', 'support')`);
  const tenant = { ctx: { storage: { sql } }, schemaReady: true } as unknown as Tenant;
  const rpc = experiment.bind(null, tenant, new Set<string>());
  const { env, api, call } = client({ experiment: rpc }, store, agent);
  Object.assign(tenant, { env });
  const saved = await rpc("save", undefined, { agentKey: "support", candidate: { instructions: "Brief" }, candidatePercent: 20 });
  assert.ok("id" in saved);
  await rpc("link", saved.id, undefined, { test: { evalRunId: "evr_test", evalSet: "smoke" } });
  return { api, call, id: saved.id, path: "experiments/" + saved.id };
}

test("a deferred eval store cannot block experiment list, get or discard (V2-L72)", async t => {
  let failure: Error | undefined = missing("evalCompleted");
  const { api, call, id, path } = await draft(t, {
    async evalCompleted(ids: string[]) {
      assert.deepEqual(ids, ["evr_test"]);
      if (failure) throw failure;
      return ids;
    },
  }, { reviewExperiment: async () => ({ configHash: "base", updatedAt: 1, canUndo: false }) });
  for (const action of ["list", "get"]) {
    const res = await api(action === "list" ? "experiments" : path);
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, any>;
    const item = action === "list" ? body.experiments[0] : body;
    assert.equal(item.lifecycle, "Draft");
    assert.equal(item.evalRunId, "evr_test");
    if (action === "get") assert.match(item.confirmation, /Go live/);
    const reply = await call("experiments", action === "list" ? { action } : { action, id });
    assert.ok(!reply.isError, reply.text);
    assert.deepEqual(reply.json, body);
  }
  for (const code of ["updating", "do_update_pending"]) {
    failure = new ApiError(503, code, "old");
    assert.equal((await api(path)).status, 200);
  }
  failure = new ApiError(503, "team_change_pending", "unrelated");
  assert.equal((await api(path)).status, 503);
  failure = new Error("storage failed");
  assert.equal((await api("experiments")).status, 500);
  failure = missing("evalCompleted");
  assert.equal((await api(path + "/discard", {})).status, 200);
  failure = undefined;
  const discarded = await (await api(path)).json() as Record<string, unknown>;
  assert.equal(discarded.state, "discarded");
  assert.equal(discarded.lifecycle, "Tested");
});

test("a deferred target omits the experiment preview but still blocks Go live", async t => {
  const { api, path } = await draft(t, { evalCompleted: async () => ["evr_test"] }, {
    reviewExperiment: async () => { throw missing("reviewExperiment"); },
  });
  const res = await api(path);
  assert.equal(res.status, 200);
  const item = await res.json() as Record<string, unknown>;
  assert.equal(item.lifecycle, "Tested");
  assert.equal(item.confirmation, undefined);
  assert.equal(item.canUndo, undefined);
  const blocked = await api(path + "/go-live", { confirm: "old" });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get("Retry-After"), "5");
});

test("Save supplies Draft for an older tenant and list propagates tenant rollout errors", async () => {
  const { api } = client({
    async experiment(action: string) {
      if (action === "save") return { id: "exp_test", state: "draft" };
      throw missing("experiment");
    },
  }, {});
  const saved = await api("experiments", { agentKey: "support", candidate: { instructions: "Brief" }, candidatePercent: 20 });
  assert.equal(saved.status, 201);
  assert.deepEqual(await saved.json(), { id: "exp_test", state: "draft", lifecycle: "Draft" });
  const list = await api("experiments");
  assert.equal(list.status, 503);
  assert.equal(list.headers.get("Retry-After"), "5");
});

test("only draft edits and dismissals can use the previous improvement RPC", async () => {
  const base = { configHash: "base", updatedAt: 1, model: "mock/default", skillsHash: computeConfigHash({ skills: [] }) };
  const change = {
    id: "imp_test", revision: 3, target: { agent: "agt_test" }, base, kind: "instructions",
    state: "draft", evidence: [{ runId: "run" }], evalRunId: "evr_test", patch: { instructions: "Brief" },
  };
  const legacy: object[] = [];
  let failure: Error = missing("confirmReview");
  const { api } = client({
    liveRunIds: async () => ["run"], getMe: async () => ({ defaultModel: base.model }),
  }, {
    getImprovement: async () => ({ ...change }),
    improvementResult: async () => ({ status: "completed", canApply: true }),
    confirmReview: async () => { throw failure; },
    reviewImprovement: async (input: object) => { legacy.push(input); return change; },
  }, { getState: async () => ({ ...base, tenantId: "tnt_test" }) });
  const path = "improvements/" + change.id;
  const { id, revision, evalRunId } = change;
  const patch = { instructions: "Be concise" };
  assert.equal((await api(path + "/save", { revision, patch })).status, 200);
  assert.equal((await api(path + "/dismiss", { revision })).status, 200);
  const { confirmation } = await (await api(path)).json() as { confirmation: string };
  assert.equal((await api(path + "/apply", { revision, evalRunId, confirm: confirmation })).status, 503);
  failure = new ApiError(503, "do_update_pending", "unknown write outcome");
  assert.equal((await api(path + "/dismiss", { revision })).status, 503);
  assert.deepEqual(legacy, [{ id, revision, action: "edit", patch }, { id, revision, action: "dismiss" }]);
});
