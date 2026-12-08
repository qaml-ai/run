// Commit-path latency of camelFS in workerd (Miniflare), with a fake workspace daemon: the checkpoint after a command
// (its server-side `commit.timing`), a file write (`write()`), and an outbox flush. Run it on two commits to compare
// them with one method (docs/operations/camelfs-object-gc.md, "Latency"). The object index is bound when the commit
// has it. From v2/:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/bench-camelfs-commit.ts [iterations]
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const N = Number(process.argv[2] ?? 30);
const hasIndex = existsSync(join(ROOT, "worker/src/camelfs/object-index.ts"));

let queued: Array<{ path: string; bytes: Buffer }> = [];
const blobs = new Map<string, Buffer>();
const pending = new Set<string>();
let seq = 0;
const { createHash } = await import("node:crypto");
const blobHash = (b: Buffer) => createHash("sha256").update(`blob ${b.byteLength}\0`).update(b).digest("hex");
const collect = (opts: { blobMinBytes?: number }) => {
  const blobMin = opts.blobMinBytes ?? 1024 * 1024;
  const taken = queued;
  queued = [];
  const deltaId = `d${++seq}`;
  pending.add(deltaId);
  return {
    deltaId, deletes: [], hasMore: false,
    puts: taken.map((f) => {
      if (f.bytes.byteLength >= blobMin) {
        blobs.set(blobHash(f.bytes), f.bytes);
        return { path: f.path, mode: 0o644, blob: { size: f.bytes.byteLength, objectHash: blobHash(f.bytes) } };
      }
      return { path: f.path, mode: 0o644, base64: f.bytes.toString("base64") };
    }),
  };
};
const daemon = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || "{}") : {};
  res.setHeader("Content-Type", "application/json");
  const send = (v: unknown) => { res.writeHead(200); res.end(JSON.stringify(v)); };
  switch (url.pathname) {
    case "/exec": return send({ exitCode: 0, stdout: "", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 1, ...(body.collect ? { delta: collect(body.collect) } : {}) });
    case "/collect_delta": return send(collect(body));
    case "/check_delta": return send({ stale: [], unknown: (body.deltaIds as string[]).filter((id) => !pending.has(id)) });
    case "/ack_delta": for (const id of body.deltaIds as string[]) pending.delete(id); return send({ ok: true });
    case "/delta_blob": {
      const b = blobs.get(body.objectHash)!;
      return send({ base64: b.subarray(body.offset, body.offset + body.length).toString("base64"), size: b.byteLength });
    }
    default: return send({ ok: true });
  }
});
daemon.keepAliveTimeout = 600_000;
await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
const daemonUrl = `http://127.0.0.1:${(daemon.address() as { port: number }).port}`;

const dir = mkdtempSync(join(tmpdir(), "bench-camelfs-"));
const indexEntry = join(ROOT, "worker/src/index.ts");
const wrapper = join(dir, "wrapper.ts");
writeFileSync(wrapper, `
import app from ${JSON.stringify(indexEntry)};
export * from ${JSON.stringify(indexEntry)};
${hasIndex ? `export { CamelfsObjectIndexDO } from ${JSON.stringify(join(ROOT, "worker/src/camelfs/object-index.ts"))};` : ""}
const lin = (env: any, name: string) => env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(name));
export default {
  ...app,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const b: any = request.method === "POST" ? await request.json() : {};
    switch (url.pathname) {
      case "/_b/init": {
        const t = env.TENANT_DO.get(env.TENANT_DO.idFromName("tb"));
        await t.initTenant({ tenantId: "tb", name: "bench", keyId: "k", keyHash: "h", keyPrefix: "t" });
        await t.configureAbuseIdentity({ kind: "self_serve", email: "bench@example.com", verified: true, provider: "github" });
        await lin(env, "lw").createLineage({ lineage: "lw", tenantId: "tb" });
        await lin(env, "lx").createLineage({ lineage: "lx", tenantId: "tb" });
        return Response.json({ ok: true });
      }
      case "/_b/exec": {
        const vm = await lin(env, "lx").bootOrReuseVm({ ref: "refs/heads/main", holder: "agt_bench" });
        const r = await lin(env, "lx").execVm(vm.vmId, { command: "bench", timeoutS: 60 });
        return Response.json(r.commit?.timing ?? null);
      }
      case "/_b/write": {
        const t0 = Date.now();
        await lin(env, "lw").write({ ref: "refs/heads/main", puts: [{ path: b.path, base64: b.base64 }] });
        return Response.json({ ms: Date.now() - t0 });
      }
      case "/_b/flush": {
        const t0 = Date.now();
        await lin(env, "lw").outboxStatus({ flush: true });
        return Response.json({ ms: Date.now() - t0 });
      }
    }
    return app.fetch(request, env, ctx);
  },
};
`);
const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
const config = join(dir, "wrangler.json");
writeFileSync(config, JSON.stringify({
  ...base, name: "bench-camelfs", main: wrapper,
  vars: { ADMIN_SECRET: "bench", VAULT_SECRET: "bench-vault-secret-32-bytes-long!!", DEFAULT_MODEL: "mock/default", CAMELFS_BACKEND: "cloudflare", ALLOW_MOCK_MODELS: "1", CAMELFS_CONTAINER_URL: daemonUrl, CAMELFS_CONTAINER_TOKEN: "bench-daemon-token-32-bytes-long!!" },
  r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "bench-camelfs" }],
  durable_objects: { bindings: [
    ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => b.name !== "CODEMODE_SANDBOX"),
    { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
    { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
    ...(hasIndex ? [{ name: "CAMELFS_OBJECT_INDEX_DO", class_name: "CamelfsObjectIndexDO" }] : []),
  ] },
  migrations: [...(base.migrations ?? []), { tag: "bench", new_sqlite_classes: ["CamelfsLineageDO", "CamelfsContainerDO", ...(hasIndex ? ["CamelfsObjectIndexDO"] : [])] }],
}));
const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
const post = async (p: string, body: unknown = {}) => {
  const res = await worker.fetch(`https://x.test${p}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${p}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<any>;
};
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { n: s.length, p50: q(0.5), p90: q(0.9), mean: Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 10) / 10 };
};
try {
  await post("/_b/init");
  const out: Record<string, unknown> = { index: hasIndex, iterations: N };
  // Warm-up (first boot, first writes).
  queued = [{ path: "warm.txt", bytes: randomBytes(100) }];
  await post("/_b/exec");
  await post("/_b/write", { path: "warm.bin", base64: randomBytes(100).toString("base64") });
  await post("/_b/flush");
  const small = { total: [] as number[], admit: [] as number[], stage: [] as number[], gap: [] as number[], publish: [] as number[] };
  for (let i = 0; i < N; i++) {
    queued = [0, 1, 2].map((k) => ({ path: `s/${i}-${k}.txt`, bytes: randomBytes(4096) }));
    const t = await post("/_b/exec");
    small.total.push(t.totalMs); small.admit.push(t.admitMs); small.stage.push(t.stageMs); small.gap.push(t.gapMs); small.publish.push(t.publishMs);
  }
  out.checkpointSmall = { totalMs: stats(small.total), admitMs: stats(small.admit), stageMs: stats(small.stage), gapMs: stats(small.gap), publishMs: stats(small.publish) };
  const large = { total: [] as number[], admit: [] as number[], stage: [] as number[], put: [] as number[], copy: [] as number[], gap: [] as number[], publish: [] as number[] };
  for (let i = 0; i < N; i++) {
    queued = [{ path: `l/${i}.bin`, bytes: randomBytes(400_000) }, { path: `b/${i}.bin`, bytes: randomBytes(1_500_000) }];
    const t = await post("/_b/exec");
    large.total.push(t.totalMs); large.admit.push(t.admitMs); large.stage.push(t.stageMs); large.put.push(t.largePutMs); large.copy.push(t.blobCopyMs); large.gap.push(t.gapMs); large.publish.push(t.publishMs);
  }
  out.checkpointLarge = { totalMs: stats(large.total), admitMs: stats(large.admit), stageMs: stats(large.stage), largePutMs: stats(large.put), blobCopyMs: stats(large.copy), gapMs: stats(large.gap), publishMs: stats(large.publish) };
  const ws: number[] = [], wl: number[] = [], fl: number[] = [];
  for (let i = 0; i < N; i++) {
    ws.push((await post("/_b/write", { path: `ws/${i}.bin`, base64: randomBytes(8192).toString("base64") })).ms);
    wl.push((await post("/_b/write", { path: `wl/${i}.bin`, base64: randomBytes(400_000).toString("base64") })).ms);
    for (let k = 0; k < 5; k++) await post("/_b/write", { path: `wf/${i}-${k}.bin`, base64: randomBytes(2048).toString("base64") });
    fl.push((await post("/_b/flush")).ms);
  }
  out.writeSmallMs = stats(ws);
  out.writeLargeMs = stats(wl);
  out.outboxFlushMs = stats(fl);
  console.log(JSON.stringify(out, null, 2));
} finally {
  await worker.dispose();
  daemon.closeAllConnections();
  daemon.close();
  rmSync(dir, { recursive: true, force: true });
}
