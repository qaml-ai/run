/**
 * Large repo files (`PUT /v2/repos/:id/blobs/:hash`, then a write naming `blob`). A JSON write reaches the repository's
 * Durable Object in one RPC that Workers caps at 32 MiB, so a 65 MB file failed with "Serialized RPC arguments or
 * return values are limited to 32MiB" (Terminal-Bench seeding, 2026-12). An upload streams into R2 hashed on the way,
 * and the write names it by hash; files over 24 MiB are read back in ranges. Objects are shared by every tenant, so a
 * hash alone never lets a repo name someone else's blob: the caller must upload (prove) the bytes to that repo.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN_SECRET = "test-admin-secret-blob-upload";
const MiB = 1024 * 1024;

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

const objectHash = (data: Uint8Array) => createHash("sha256").update(`blob ${data.byteLength}\0`).update(data).digest("hex");

describe("repo blob uploads on the Cloudflare camelFS backend", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let base: string;
  let key: string;
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const upload = async (repoId: string, hash: string, data: Uint8Array) => {
    const res = await fetch(`${base}/v2/repos/${repoId}/blobs/${hash}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/octet-stream" },
      body: data,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const newRepo = async (name: string) => {
    const repo = (await api("POST", "/v2/repos", { name })).body as { repoId: string };
    assert.ok(repo?.repoId, "repo created");
    return repo.repoId;
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-blob-upload-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-blob-upload-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", CAMELFS_BACKEND: "cloudflare", CAMELFS_URL: "", DEFAULT_MODEL: "mock/default", DURABLE_TASK_ENGINE: "cloudflare_workflows" },
      r2_buckets: [{ binding: "CAMELFS_BUCKET", bucket_name: "camelrun-blob-upload-test" }],
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
      ] },
      workflows: [{ name: "blob-upload-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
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
      body: JSON.stringify({ name: "blob-upload", initialCreditsUsd: 5 }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    key = ((await res.json()) as { apiKey: string }).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("writes a 40 MiB file by upload and reads it back in ranges, byte for byte", async () => {
    const repoId = await newRepo("big");
    const data = new Uint8Array(randomBytes(40 * MiB));
    const hash = objectHash(data);
    const up = await upload(repoId, hash, data);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.deepEqual(up.body, { hash, size: data.byteLength, stored: true });

    // One write: an uploaded file next to an inline one.
    const write = await api("POST", `/v2/repos/${repoId}/write`, {
      puts: [{ path: "data/big.bin", blob: hash, mode: 0o600 }, { path: "notes.txt", content: "small\n" }],
      message: "seed",
    });
    assert.equal(write.status, 200, JSON.stringify(write.body));
    assert.equal(write.body.totalBytes, data.byteLength + 6);

    const ls = await api("GET", `/v2/repos/${repoId}/ls?recursive=1`);
    const entry = ls.body.entries.find((e: { path: string }) => e.path === "data/big.bin");
    assert.deepEqual({ size: entry.size, hash: entry.hash, mode: entry.mode }, { size: data.byteLength, hash, mode: 0o600 });

    // Too large to answer whole (its base64 is over the 32 MiB RPC cap): refused with what to do instead.
    const whole = await api("GET", `/v2/repos/${repoId}/files?path=data/big.bin`);
    assert.equal(whole.status, 413, JSON.stringify(whole.body));
    assert.equal(whole.body.error.code, "file_too_large");
    const tooWide = await api("GET", `/v2/repos/${repoId}/files?path=data/big.bin&offset=0&limit=${9 * MiB}`);
    assert.equal(tooWide.status, 413);

    const got = createHash("sha256");
    let off = 0;
    while (off < data.byteLength) {
      const part = await api("GET", `/v2/repos/${repoId}/files?path=data/big.bin&offset=${off}&limit=${8 * MiB}`);
      assert.equal(part.status, 200, JSON.stringify(part.body).slice(0, 300));
      assert.equal(part.body.size, data.byteLength);
      assert.equal(part.body.content, null, "ranges are always base64");
      const bytes = part.body.base64 !== null ? Buffer.from(part.body.base64, "base64") : Buffer.from(part.body.content, "utf8");
      assert.ok(bytes.byteLength > 0 && bytes.byteLength <= 8 * MiB);
      got.update(bytes);
      off += bytes.byteLength;
    }
    assert.equal(off, data.byteLength);
    assert.equal(got.digest("hex"), createHash("sha256").update(data).digest("hex"));
    const past = await api("GET", `/v2/repos/${repoId}/files?path=data/big.bin&offset=${data.byteLength}&limit=${MiB}`);
    assert.equal(past.status, 200);
    assert.equal(past.body.base64 ?? past.body.content, "");

    // The small file still reads whole.
    const small = await api("GET", `/v2/repos/${repoId}/files?path=notes.txt`);
    assert.equal(small.body.content, "small\n");
  });

  it("names a hash only after its bytes were uploaded to that repo, even when another repo stored them", async () => {
    const a = await newRepo("owner");
    const b = await newRepo("other");
    const data = new Uint8Array(randomBytes(3 * MiB + 17));
    const hash = objectHash(data);
    assert.equal((await upload(a, hash, data)).status, 201);
    assert.equal((await api("POST", `/v2/repos/${a}/write`, { puts: [{ path: "x.bin", blob: hash }] })).status, 200);

    // Repo b never uploaded it: knowing the hash is not enough.
    const steal = await api("POST", `/v2/repos/${b}/write`, { puts: [{ path: "x.bin", blob: hash }] });
    assert.equal(steal.status, 404, JSON.stringify(steal.body));
    assert.equal(steal.body.error.code, "blob_not_uploaded");

    // Wrong bytes under an existing hash are refused, and still do not grant it.
    const wrong = new Uint8Array(data);
    wrong[5] ^= 1;
    const bad = await upload(b, hash, wrong);
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    assert.equal(bad.body.error.code, "blob_mismatch");
    assert.equal((await api("POST", `/v2/repos/${b}/write`, { puts: [{ path: "x.bin", blob: hash }] })).status, 404);

    // The right bytes: already stored, so nothing is written, but b may now name it.
    const again = await upload(b, hash, data);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.stored, false);
    assert.equal((await api("POST", `/v2/repos/${b}/write`, { puts: [{ path: "x.bin", blob: hash }] })).status, 200);
    const read = await api("GET", `/v2/repos/${b}/files?path=x.bin`);
    assert.equal(Buffer.from(read.body.base64, "base64").equals(Buffer.from(data)), true);
  });

  it("refuses malformed uploads and writes", async () => {
    const repoId = await newRepo("bad");
    const data = new Uint8Array(randomBytes(1024));
    const hash = objectHash(data);
    assert.equal((await upload(repoId, "not-a-hash", data)).status, 400);
    const short = await upload(repoId, objectHash(new Uint8Array(randomBytes(2048))), data);
    assert.equal(short.status, 422, JSON.stringify(short.body));
    assert.equal((await upload(repoId, hash, data)).status, 201);
    const both = await api("POST", `/v2/repos/${repoId}/write`, { puts: [{ path: "a", blob: hash, content: "x" }] });
    assert.equal(both.status, 400, JSON.stringify(both.body));
    const malformed = await api("POST", `/v2/repos/${repoId}/write`, { puts: [{ path: "a", blob: "abc" }] });
    assert.equal(malformed.status, 400, JSON.stringify(malformed.body));
    // A client that sends every field, unset ones as null, writes as before.
    const nulls = await api("POST", `/v2/repos/${repoId}/write`, { puts: [{ path: "n.txt", content: "x", base64: null, blob: null }] });
    assert.equal(nulls.status, 200, JSON.stringify(nulls.body));
  });

  it("refuses a JSON write over 32 MiB up front, pointing at blob uploads", async () => {
    const repoId = await newRepo("json");
    const body = JSON.stringify({ puts: [{ path: "big.bin", base64: Buffer.alloc(25 * MiB).toString("base64") }] });
    assert.ok(body.length > 32 * MiB);
    const res = await api("POST", `/v2/repos/${repoId}/write`, body);
    assert.equal(res.status, 413, JSON.stringify(res.body).slice(0, 300));
    assert.equal(res.body.error.code, "request_too_large");
    assert.match(res.body.error.message, /blobs/);
  });
});
