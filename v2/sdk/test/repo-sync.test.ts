import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CamelRun, CamelRunError, hashBlob, type RepoSyncFileEntry, type RepoSyncProgress } from "../src/index.ts";

function blobEntry(path: string, bytes: Uint8Array, mode = 0o644): RepoSyncFileEntry {
  return {
    path,
    size: bytes.byteLength,
    mode,
    hash: () => hashBlob(bytes),
    open: () => bytes,
  };
}

function jsonRes(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

describe("@camelai/run repo sync, fork, blob upload & swarm item diff options", () => {
  it("hashBlob matches camelFS SHA-256 framing", async () => {
    const empty = await hashBlob(new Uint8Array(0));
    assert.equal(empty, "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813");
    const hello = await hashBlob(new TextEncoder().encode("hello\n"));
    assert.match(hello, /^[0-9a-f]{64}$/);
  });

  it("repos.uploadBlob, repos.fork, repos.syncFiles (dedupe, threshold, CAS retry) and swarms.getItem opts", async () => {
    const small = new TextEncoder().encode("hi\n");
    const smallHash = await hashBlob(small);
    const large = new Uint8Array(300 * 1024).fill(0x41);
    const largeHash = await hashBlob(large);

    const calls: Array<{ method: string; path: string; body?: string; length?: number }> = [];
    let writeAttempts = 0;
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const path = `${url.pathname}${url.search}`;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT" && url.pathname.includes("/blobs/")) {
        const buf = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body).arrayBuffer());
        calls.push({ method, path, length: buf.byteLength });
        return jsonRes({ hash: url.pathname.split("/").pop(), size: buf.byteLength, stored: true });
      }
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ method, path, ...(bodyStr ? { body: bodyStr } : {}) });
      if (method === "GET" && url.pathname === "/v2/repos/r_1/ls") {
        return jsonRes({
          commit: "c1",
          entries: [
            { path: "keep.txt", type: "file", size: small.byteLength, mode: 0o644, hash: smallHash },
            { path: "stale.txt", type: "file", size: 1, mode: 0o644, hash: "0".repeat(64) },
          ],
        });
      }
      if (method === "POST" && url.pathname === "/v2/repos/r_1/write") {
        writeAttempts++;
        if (writeAttempts === 1) return jsonRes({ error: { code: "conflict", message: "HEAD moved" } }, 409);
        return jsonRes({ commit: `c${writeAttempts}`, tree: `t${writeAttempts}`, changed: [], totalBytes: 0 });
      }
      if (method === "POST" && url.pathname === "/v2/repos/r_1/fork") {
        return jsonRes({ repoId: "r_fork", name: "f", lineage: "lin", defaultRef: "refs/heads/main", commit: "c1", refs: [] }, 201);
      }
      if (method === "GET" && url.pathname.startsWith("/v2/swarms/swm_1/items/0")) {
        return jsonRes({ index: 0, status: "completed", repoId: "r_fork" });
      }
      throw new Error(`Unexpected ${method} ${path}`);
    };

    const client = new CamelRun({ apiKey: "k", baseUrl: "https://example.test", fetch: mockFetch as never });
    const up = await client.repos.uploadBlob("r_1", smallHash, small);
    assert.equal(up.size, small.byteLength);
    await client.repos.fork("r_1", { sourceRef: "refs/heads/main", shallow: true });

    const sync = await client.repos.syncFiles("r_1", [
      blobEntry("keep.txt", small),
      blobEntry("small.txt", small),
      blobEntry("dup-a.bin", large),
      blobEntry("dup-b.bin", large),
    ]);
    assert.equal(sync.unchanged, 1);
    assert.equal(sync.inline, 1);
    assert.equal(sync.uploaded, 2);
    assert.equal(sync.deleted, 1);
    assert.equal(sync.commit, "c2");
    assert.equal(writeAttempts, 2);
    assert.equal(calls.filter((c) => c.method === "PUT").length, 2); // 1 direct uploadBlob + 1 deduped dup-a/dup-b
    await client.swarms.getItem("swm_1", 0, { includeDiff: true, diffMaxBytes: 4096 });
    assert.ok(calls.some((c) => c.path === "/v2/swarms/swm_1/items/0?includeDiff=true&diffMaxBytes=4096"));
  });

  it("repos.syncFiles enforces bounded concurrency, 429/5xx retries, warm hash skip, and progress", async () => {
    const blobs = Array.from({ length: 6 }, (_, i) => new Uint8Array(260 * 1024).fill(0x30 + i));
    const hashes = await Promise.all(blobs.map((b) => hashBlob(b)));
    let active = 0;
    let maxActive = 0;
    let flaked = 0;
    let remoteEntries: Array<{ path: string; type: string; size: number; mode: number; hash: string }> = [];
    const writeBodies: Array<{ puts?: unknown[] }> = [];

    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/v2/repos/r_fast/ls") {
        return jsonRes({ commit: "c0", entries: remoteEntries });
      }
      if (method === "PUT" && url.pathname.includes("/blobs/")) {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (++flaked === 1) return jsonRes({ error: { code: "rate_limited", message: "slow" } }, 429, { "Retry-After": "0" });
          if (flaked === 2) return jsonRes({ error: { code: "internal", message: "blip" } }, 503);
          const buf = new Uint8Array(await new Response(init?.body).arrayBuffer());
          await new Promise((r) => setTimeout(r, 10));
          return jsonRes({ hash: url.pathname.split("/").pop(), size: buf.byteLength, stored: true });
        } finally {
          active--;
        }
      }
      if (method === "POST" && url.pathname === "/v2/repos/r_fast/write") {
        writeBodies.push(JSON.parse(String(init?.body)) as { puts?: unknown[] });
        return jsonRes({ commit: "c1", tree: "t1", changed: [], totalBytes: 0 });
      }
      throw new Error(`Unexpected ${method} ${url.pathname}`);
    };

    const client = new CamelRun({ apiKey: "k", baseUrl: "https://example.test", fetch: mockFetch as never });
    const entries: RepoSyncFileEntry[] = blobs.map((b, i) => ({
      path: `f${i}.bin`,
      size: b.byteLength,
      mode: 0o644,
      hash: () => hashes[i]!,
      open: () => new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(b.subarray(0, 128 * 1024)); c.enqueue(b.subarray(128 * 1024)); c.close(); },
      }),
    }));

    const events: RepoSyncProgress[] = [];
    const res = await client.repos.syncFiles("r_fast", entries, {
      concurrency: 3,
      maxRetries: 4,
      onProgress: (p) => events.push({ ...p }),
    });
    assert.equal(res.uploaded, 6);
    assert.ok(maxActive <= 3 && maxActive >= 2, `maxActive=${maxActive}`);
    assert.equal(events.at(-1)?.filesDone, 6);
    assert.equal(events.at(-1)?.bytesDone, 6 * 260 * 1024);

    remoteEntries = entries.map((e, i) => ({ path: e.path, type: "file", size: e.size, mode: 0o644, hash: hashes[i]! }));
    const writesBefore = writeBodies.length;
    const warm = await client.repos.syncFiles("r_fast", entries, { concurrency: 3 });
    assert.equal(warm.unchanged, 6);
    assert.equal(writeBodies.length, writesBefore);

    await assert.rejects(
      () => client.repos.uploadBlob("r_fast", "a".repeat(64), (() => new ReadableStream()) as never),
      (err: unknown) => err instanceof CamelRunError && err.code === "invalid_request",
    );
  });

  it("repos.syncFiles applies F5 backpressure when POST /write stalls", async () => {
    const shared = new Uint8Array(200 * 1024).fill(0x42);
    const sharedHash = await hashBlob(shared);
    let openCalls = 0;
    const entries: RepoSyncFileEntry[] = Array.from({ length: 260 }, (_, i) => ({
      path: `b/${String(i).padStart(3, "0")}.txt`,
      size: shared.byteLength,
      mode: 0o644,
      hash: () => sharedHash,
      open: () => {
        openCalls++;
        return shared;
      },
    }));

    let writeCount = 0;
    let inFlightWrites = 0;
    let maxInFlightWrites = 0;
    let releaseFirstWrite: (() => void) | null = null;
    let write1StartedResolve: (() => void) | null = null;
    const write1Started = new Promise<void>((r) => { write1StartedResolve = r; });

    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      if (url.pathname.endsWith("/ls")) return jsonRes({ commit: "c0", entries: [] });
      if (url.pathname.endsWith("/write")) {
        inFlightWrites++;
        maxInFlightWrites = Math.max(maxInFlightWrites, inFlightWrites);
        const idx = ++writeCount;
        if (idx === 1) {
          write1StartedResolve?.();
          await new Promise<void>((r) => { releaseFirstWrite = r; });
        }
        inFlightWrites--;
        return jsonRes({ commit: `c_${idx}`, tree: "t", changed: [], totalBytes: 0 });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    };

    const client = new CamelRun({ apiKey: "k", baseUrl: "https://example.test", fetch: mockFetch as never });
    const syncPromise = client.repos.syncFiles("r_bp", entries, { concurrency: 16 });
    await write1Started;
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(openCalls < 260, `expected prep backpressure before opening all 260 entries, got ${openCalls}`);
    releaseFirstWrite!();

    const result = await syncPromise;
    assert.equal(maxInFlightWrites, 1);
    assert.equal(result.inline, 260);
    assert.ok(result.chunks >= 3, `expected >=3 chunks, got ${result.chunks}`);
  });
});
