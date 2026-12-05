/**
 * `GET /v2/repos/:id/read-all` reads a repo's files through `CamelfsLineageDO.readMany`, one RPC per batch of
 * READ_MANY_MAX_PATHS files instead of one per file (docs/perf/worker-profile-2026-12-05.md). The answer must equal the
 * per-file reads it replaced; a Lineage object without `readMany` (a deferred update) is read file by file.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelFsClient, type CamelFsReadResponse } from "../worker/src/camelfs.ts";
import { READ_MANY_MAX_PATHS } from "../worker/src/camelfs/objects.ts";

const ADMIN_SECRET = "test-admin-secret-read-all";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(typeof addr === "object" && addr ? addr.port : 0)));
    });
  });
}

type ClientEnv = ConstructorParameters<typeof CamelFsClient>[0];
const fileOf = (path: string): CamelFsReadResponse => ({ commit: "c".repeat(64), path, size: path.length, mode: 0o644, binary: false, content: path, base64: null });

test("readMany batches READ_MANY_MAX_PATHS paths per Lineage call, in order", async () => {
  const calls: string[][] = [];
  const stub = { readMany: async ({ paths }: { paths: string[] }) => { calls.push(paths); return { commit: "c".repeat(64), files: paths.map(fileOf) }; } };
  const env = { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: (n: string) => n, get: () => stub } } as unknown as ClientEnv;
  const paths = Array.from({ length: READ_MANY_MAX_PATHS * 2 + 7 }, (_, i) => `dir/f${i}.txt`);
  const out = await new CamelFsClient(env, "ten_test").readMany("lin_test", "c".repeat(64), paths);
  assert.deepEqual(out.map((f) => f.path), paths);
  assert.deepEqual(calls.map((c) => c.length).sort((a, b) => b - a), [READ_MANY_MAX_PATHS, READ_MANY_MAX_PATHS, 7]);
});

test("a Lineage object without readMany (deferred update) is read file by file", async () => {
  let reads = 0;
  const stub = {
    readMany: async () => { throw new Error("RPC receiver does not implement the method \"readMany\"."); },
    read: async ({ path }: { path: string }) => { reads++; return fileOf(path); },
  };
  const env = { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: (n: string) => n, get: () => stub } } as unknown as ClientEnv;
  const paths = Array.from({ length: 130 }, (_, i) => `f${i}`);
  const out = await new CamelFsClient(env, "ten_test").readMany("lin_test", "c".repeat(64), paths);
  assert.deepEqual(out.map((f) => f.path), paths);
  assert.equal(reads, 130);
});

test("any other readMany failure is the request's error, never a silent per-file retry", async () => {
  const stub = { readMany: async () => { throw new Error("boom"); }, read: async () => assert.fail("no fallback") };
  const env = { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: { idFromName: (n: string) => n, get: () => stub } } as unknown as ClientEnv;
  await assert.rejects(new CamelFsClient(env, "ten_test").readMany("lin_test", "c".repeat(64), ["a"]), /boom/);
});

describe("read-all on the Cloudflare camelFS backend", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let base: string;
  let key: string;
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-read-all-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-read-all-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", CAMELFS_BACKEND: "cloudflare", CAMELFS_URL: "", DEFAULT_MODEL: "mock/default", DURABLE_TASK_ENGINE: "cloudflare_workflows" },
      r2_buckets: [{ binding: "CAMELFS_BUCKET", bucket_name: "camelrun-read-all-test" }],
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
      ] },
      workflows: [{ name: "read-all-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO"] }],
    }));
    const port = await freePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" } });
    base = `http://127.0.0.1:${port}`;
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const res = await fetch(`${base}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
      body: JSON.stringify({ name: "read-all", initialCreditsUsd: 5 }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    key = ((await res.json()) as { apiKey: string }).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns every file, across several batches, exactly as the per-file read does", async () => {
    const repo = (await api("POST", "/v2/repos", { name: "read-all" })).body as { repoId: string };
    assert.ok(repo?.repoId, "repo created");
    const n = READ_MANY_MAX_PATHS * 2 + 15;
    const puts = Array.from({ length: n }, (_, i) => ({ path: `src/d${i % 7}/file-${i}.txt`, content: `line ${i}\n`.repeat(1 + (i % 5)) }));
    puts.push({ path: "bin/blob.bin", base64: Buffer.from([0, 1, 2, 255, 0, 7]).toString("base64") } as never);
    const write = await api("POST", `/v2/repos/${repo.repoId}/write`, { puts });
    assert.equal(write.status, 200, JSON.stringify(write.body));

    const all = await api("GET", `/v2/repos/${repo.repoId}/read-all`);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    const files = all.body.files as Array<{ path: string; size: number; mode: number; hash: string; binary: boolean; content: string | null; base64: string | null }>;
    assert.equal(files.length, n + 1);
    const listed = (await api("GET", `/v2/repos/${repo.repoId}/ls?recursive=1&at=${all.body.commit}`)).body.entries.filter((e: { type: string }) => e.type === "file");
    assert.deepEqual(files.map((f) => f.path), listed.map((e: { path: string }) => e.path), "the listing's order");
    for (const f of files) {
      const one = await api("GET", `/v2/repos/${repo.repoId}/files?at=${all.body.commit}&path=${encodeURIComponent(f.path)}`);
      assert.equal(one.status, 200);
      assert.deepEqual(
        { size: f.size, mode: f.mode, binary: f.binary, content: f.content, base64: f.base64 },
        { size: one.body.size, mode: one.body.mode, binary: one.body.binary, content: one.body.content, base64: one.body.base64 },
        f.path,
      );
    }
    assert.equal(files.find((f) => f.path === "bin/blob.bin")?.binary, true);

    const sub = await api("GET", `/v2/repos/${repo.repoId}/read-all?path=src/d3`);
    assert.equal(sub.status, 200);
    assert.ok(sub.body.files.length > 0 && sub.body.files.every((f: { path: string }) => f.path.startsWith("src/d3/")));
  });
});
