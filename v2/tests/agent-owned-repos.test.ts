/**
 * Deleting an agent deletes the repo provisioned for it (`repos.owner_agent_id`, set by `createRepo({ forAgent })`)
 * and its lineage, when nothing else uses it; a repo the caller supplied, or one another agent uses, is kept. A
 * TenantDO still on code from before the step is waited for, never skipped. On the durable_object engine with a
 * camelFS stub (fixture: tests/fixtures/durable-task-engine-worker.ts).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN = "fixture-owned-repos-admin";

test("agent deletion deletes the repo provisioned for it, and only that", { timeout: 180_000 }, async (t) => {
  let lineages = 0;
  const deletedLineages: string[] = [];
  const camelfs = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST" && path === "/camelfs/v1/lineages") {
      lineages++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ lineage: `lin_${lineages}`, defaultRef: "refs/heads/main", commit: "c0", tree: "t0" }));
      return;
    }
    const del = /^\/camelfs\/v1\/lineages\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && del) {
      deletedLineages.push(decodeURIComponent(del[1]!));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: `stub: ${req.method} ${path}` } }));
  });
  await new Promise<void>((resolve) => camelfs.listen(0, "127.0.0.1", resolve));
  t.after(() => { camelfs.closeAllConnections(); camelfs.close(); });
  const camelfsUrl = `http://127.0.0.1:${(camelfs.address() as { port: number }).port}/camelfs`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-owned-repos-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "agent-owned-repos-test",
    main: fileURLToPath(new URL("./fixtures/durable-task-engine-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "fixture-owned-repos-vault-32-bytes!!",
      DEFAULT_MODEL: "mock/default",
      CAMELFS_URL: camelfsUrl,
      CAMELFS_DEV_TOKEN: "fixture-camelfs-dev-token",
      DURABLE_TASK_ENGINE: "durable_object",
    },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "DurableTaskDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://owned-repos.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN, name: "owned-repos", initialCreditsUsd: 5 });

  const api = async <T = Record<string, any>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await worker.fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const fixture = async <T>(path: string): Promise<T> => (await (await worker.fetch(`${origin}/_fixture/${path}`)).json()) as T;
  const upsert = async (key: string, extra: Record<string, unknown> = {}) => {
    const res = await api("PUT", `/v2/agents/${key}`, { model: "mock/default", builtins: ["files"], ...extra });
    assert.ok(res.status === 201 || res.status === 200, JSON.stringify(res.body));
    return res.body as { id: string; repoId: string | null };
  };
  const provision = async (key: string) => {
    const res = await api("PUT", `/v2/agents/${key}/repo`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body as { repoId: string; lineage: string };
  };
  const deleteAgent = async (id: string, query = "", body?: unknown, accepted?: { status: number; body: Record<string, any> }) => {
    accepted ??= await api("DELETE", `/v2/agents/${id}${query}`, body);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    const end = Date.now() + 60_000;
    for (;;) {
      const s: Record<string, any> = (await api("GET", accepted!.body.statusUrl)).body;
      if (s.status !== "deleting") {
        assert.equal(s.status, "deleted", JSON.stringify(s));
        return s;
      }
      if (Date.now() > end) assert.fail(`deletion of ${id} did not finish: ${JSON.stringify(s)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  const repoStatus = async (repoId: string) => (await api("GET", `/v2/repos/${repoId}`)).status;

  await t.test("a repo provisioned for the agent is deleted with it, lineage included", async () => {
    const a = await upsert("owner-only");
    const repo = await provision("owner-only");
    assert.equal(await repoStatus(repo.repoId), 200);
    await deleteAgent(a.id);
    assert.equal(await repoStatus(repo.repoId), 404, "the repo is gone");
    assert.ok(deletedLineages.includes(repo.lineage), "its lineage was deleted");
  });

  await t.test("a repo the caller supplied is kept", async () => {
    const created = await api("POST", "/v2/repos", { name: "supplied" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const repoId = created.body.repoId as string;
    const b = await upsert("uses-supplied", { repoId });
    assert.equal(b.repoId, repoId);
    await deleteAgent(b.id);
    assert.equal(await repoStatus(repoId), 200, "a supplied repo outlives the agent");
    assert.ok(!deletedLineages.includes(created.body.lineage as string));
  });

  await t.test("a repo provisioned for the agent but used by another agent is kept", async () => {
    const c = await upsert("shared-owner");
    const repo = await provision("shared-owner");
    const d = await upsert("shared-user", { repoId: repo.repoId });
    assert.equal(d.repoId, repo.repoId);
    await deleteAgent(c.id);
    assert.equal(await repoStatus(repo.repoId), 200, "kept: another agent uses it");
    assert.ok(!deletedLineages.includes(repo.lineage));
    // The other agent never owned it: deleting it keeps the repo too (only an owner's deletion removes a repo).
    await deleteAgent(d.id);
    assert.equal(await repoStatus(repo.repoId), 200);
  });

  await t.test("keepRepo (query, body or SDK) keeps the provisioned repo, and the choice is fixed for the deletion", async () => {
    const f = await upsert("kept-by-query");
    const repoF = await provision("kept-by-query");
    // A step that fails a few times keeps the deletion under way long enough to try to change its choice.
    await fixture(`fail?key=agent/${f.id}/deletionListVms&count=3`);
    const started = await api("DELETE", `/v2/agents/${f.id}?keepRepo=true`);
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(started.body.keepRepo, true);
    // The deletion keeps its choice: a repeated DELETE asking otherwise is refused, not silently joined.
    const again = await api("DELETE", `/v2/agents/${f.id}`);
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.error.code, "deletion_keep_repo_conflict");
    const done = await deleteAgent(f.id, "", undefined, started);
    assert.equal(done.keepRepo, true);
    assert.equal(await repoStatus(repoF.repoId), 200, "kept on request");
    assert.ok(!deletedLineages.includes(repoF.lineage));
    const attempts = await fixture<Record<string, number[]>>(`attempts?task=agent_deletion&id=delete-agent-${f.id}`);
    assert.equal(attempts["delete owned repos"], undefined, "the step never ran");

    const g = await upsert("kept-by-body");
    const repoG = await provision("kept-by-body");
    await deleteAgent(g.id, "", { keepRepo: true });
    assert.equal(await repoStatus(repoG.repoId), 200);
    const stays = await upsert("bad-keep-repo");
    const bad = await api("DELETE", `/v2/agents/${stays.id}?keepRepo=maybe`);
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    const clash = await api("DELETE", `/v2/agents/${stays.id}?keepRepo=true`, { keepRepo: false });
    assert.equal(clash.status, 400, JSON.stringify(clash.body));
    assert.equal((await api("GET", `/v2/agents/${stays.id}`)).status, 200, "a refused DELETE starts nothing");

    const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
    t.after(() => camel.close());
    const h = await upsert("kept-by-sdk");
    const repoH = await provision("kept-by-sdk");
    const viaSdk = await camel.agents.delete(h.id, { keepRepo: true, wait: true });
    assert.equal(viaSdk.status, "deleted");
    assert.equal(viaSdk.keepRepo, true);
    assert.equal(await repoStatus(repoH.repoId), 200);
    // The default deletes it.
    const i = await upsert("deleted-by-sdk");
    const repoI = await provision("deleted-by-sdk");
    assert.equal((await camel.agents.delete(i.id, { wait: true })).keepRepo, false);
    assert.equal(await repoStatus(repoI.repoId), 404);
  });

  await t.test("version skew: a TenantDO without the step is waited for, then the repo is deleted", async () => {
    const e = await upsert("skewed-owner");
    const repo = await provision("skewed-owner");
    await fixture(`fail?key=tenant/deleteAgentOwnedRepos/${e.id}&count=3`);
    await deleteAgent(e.id);
    const attempts = await fixture<Record<string, number[]>>(`attempts?task=agent_deletion&id=delete-agent-${e.id}`);
    assert.equal(attempts["delete owned repos"]?.length, 4, "three refusals as older code, then the step");
    assert.equal(await repoStatus(repo.repoId), 404);
    assert.ok(deletedLineages.includes(repo.lineage));
  });
});
