import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * A file over the sandbox's per-file limit never fails a checkpoint or loses the rest of the workspace. Before, the
 * daemon answered the whole collect with 413 file_too_large, and a stop then dropped every uncommitted change. Now the
 * daemon reports the file in `skipped`: the command's checkpoint commits everything else and tells the agent which
 * file is not saved; the stop commits everything else, logs the file, and the holder's next command reports it once.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "fixture-skipped-files-admin";
const VAULT_SECRET = "fixture-skipped-files-vault-32-bytes!";
const DAEMON_TOKEN = "fixture-skipped-files-daemon-token-3";
const LIMIT = 512 * 1024 * 1024;
const BIG = { path: "data/huge.bin", size: 700 * 1024 * 1024, limit: LIMIT };

test("a file over the per-file limit is skipped and reported; everything else commits, also on a stop", { timeout: 300_000 }, async (t) => {
  // The live workspace: what the command wrote, and the daemon's committed baseline.
  let files: Record<string, string> = {};
  let bigPresent = false;
  const acked = new Map<string, string>();
  const pending = new Map<string, Record<string, string>>();
  let seq = 0;
  const collect = () => {
    const changed = Object.fromEntries(Object.entries(files).filter(([p, v]) => acked.get(p) !== v));
    const deltaId = `d${++seq}`;
    pending.set(deltaId, changed);
    return {
      deltaId,
      puts: Object.entries(changed).map(([path, v]) => ({ path, mode: 0o644, base64: Buffer.from(v).toString("base64") })),
      deletes: [],
      hasMore: false,
      ...(bigPresent ? { skipped: [BIG] } : {}),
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
      case "/mount":
        files = {};
        bigPresent = false;
        acked.clear();
        return send({ ok: true });
      case "/exec":
        if (body.command === "write") {
          files = { "src/a.txt": "alpha", "src/b.txt": "beta" };
          bigPresent = true;
        }
        return send({ exitCode: 0, stdout: "", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 3, ...(body.collect ? { delta: collect() } : {}) });
      case "/collect_delta":
        return send(collect());
      case "/check_delta":
        return send({ stale: [], unknown: (body.deltaIds as string[]).filter((id) => !pending.has(id)) });
      case "/ack_delta":
        for (const id of body.deltaIds as string[]) {
          for (const [p, v] of Object.entries(pending.get(id) ?? {})) acked.set(p, v);
          pending.delete(id);
        }
        return send({ ok: true });
      default:
        return send({ ok: true });
    }
  });
  daemon.keepAliveTimeout = 600_000;
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  t.after(() => { daemon.closeAllConnections(); daemon.close(); });
  const daemonUrl = `http://127.0.0.1:${(daemon.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "v2-skipped-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const camelfsEntry = fileURLToPath(new URL("../worker/src/camelfs.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(wrapperPath, `
import app, { CamelfsLineageDO as Base } from ${JSON.stringify(indexEntry)};
import { CamelFsClient } from ${JSON.stringify(camelfsEntry)};
export * from ${JSON.stringify(indexEntry)};
export class CamelfsLineageDO extends Base {
  async expireVmLease(vmId: string): Promise<void> {
    const past = Date.now() - 600_000;
    this.ctx.storage.sql.exec("UPDATE vms SET lease_expires_at = ?, last_active_at = ? WHERE vm_id = ?", past, past, vmId);
  }
  async runAlarm(): Promise<void> { await this.alarm(); }
  /** Queues n objects in the outbox and forks at once (no await between): what a fork right after a big commit meets. */
  async forkWithOutbox(n: number): Promise<unknown> {
    const rows: Array<[string, Uint8Array]> = [];
    for (let i = 0; i < n; i++) {
      const data = new TextEncoder().encode("outbox-" + i);
      rows.push([Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (b) => b.toString(16).padStart(2, "0")).join(""), data]);
    }
    const now = Date.now();
    for (const [hash, data] of rows) {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)", hash, data, now);
    }
    return this.forkLineage({ tenantId: "tnt_ld" });
  }
  async outboxCount(): Promise<number> {
    return Number(this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM r2_outbox").one().n);
  }
}
const lin = (env: any, name: string) => env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(name));
const wrap = async (f: () => Promise<unknown>) => {
  try { return Response.json(await f()); }
  catch (err: any) { return Response.json({ error: { code: err?.code ?? "error", message: err?.message ?? String(err) } }, { status: err?.status ?? 500 }); }
};
export default {
  ...app,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const name = url.searchParams.get("lineage") ?? "";
    switch (url.pathname) {
      case "/_t/init": {
        const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName("tnt_ld"));
        await tenant.initTenant({ tenantId: "tnt_ld", name: "large delta", keyId: "k", keyHash: "k", keyPrefix: "t" });
        await tenant.configureAbuseIdentity({ kind: "self_serve", email: "ld@example.com", verified: true, provider: "github" });
        return wrap(() => lin(env, name).createLineage({ tenantId: "tnt_ld", lineage: name }));
      }
      case "/_t/exec": return wrap(async () => {
        const vm = await lin(env, name).bootOrReuseVm({ ref: "refs/heads/main", holder: "agt_ld" });
        return { vmId: vm.vmId, res: await lin(env, name).execVm(vm.vmId, { command: url.searchParams.get("command") ?? "write", timeoutS: 60 }) };
      });
      case "/_t/reap": return wrap(async () => {
        await lin(env, name).expireVmLease(url.searchParams.get("vmId"));
        await lin(env, name).runAlarm();
        return { vm: await lin(env, name).getVm(url.searchParams.get("vmId")) };
      });
      case "/_t/ls": return wrap(async () => {
        const refs = await lin(env, name).listRefs();
        const head = refs.refs.find((r: any) => r.name === "refs/heads/main").commit;
        const ls = await lin(env, name).ls({ at: head, recursive: true });
        const hist = await lin(env, name).history({ limit: 50 });
        return { files: ls.entries.filter((e: any) => e.type === "file").map((e: any) => e.path), commits: hist.commits.map((c: any) => c.message) };
      });
      case "/_t/outbox": return wrap(() => lin(env, name).outboxCount());
      case "/_t/fork-once": return wrap(() => lin(env, name).forkWithOutbox(500));
      case "/_t/fork": return wrap(() => new CamelFsClient(env, "tnt_ld").forkLineage(name));
    }
    return app.fetch(request, env, ctx);
  },
};
`);

  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    ...base,
    name: "v2-skipped-files-test",
    main: wrapperPath,
    vars: {
      ADMIN_SECRET, VAULT_SECRET, DEFAULT_MODEL: "mock/default", CAMELFS_BACKEND: "cloudflare", ALLOW_MOCK_MODELS: "1",
      CAMELFS_CONTAINER_URL: daemonUrl, CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
    },
    r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-skipped-files-test" }],
    durable_objects: {
      bindings: [
        ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => b.name !== "CODEMODE_SANDBOX"),
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://skipped-files.local";
  const call = async <T>(path: string): Promise<{ status: number; body: T }> => {
    const res = await worker.fetch(`${origin}${path}`, { method: "POST" });
    return { status: res.status, body: (await res.json()) as T };
  };
  type Commit = { changed: boolean; filesChanged: string[]; error?: unknown; skipped?: typeof BIG[]; lostOnStop?: typeof BIG[] };
  const lineage = "lin_skipped_files";
  assert.equal((await call(`/_t/init?lineage=${lineage}`)).status, 200);

  // The command's checkpoint commits everything but the big file, and names it.
  const exec = await call<{ vmId: string; res: { commit: Commit } }>(`/_t/exec?lineage=${lineage}&command=write`);
  assert.equal(exec.status, 200, JSON.stringify(exec.body));
  const c1 = exec.body.res.commit;
  assert.equal(c1.error, undefined, JSON.stringify(c1));
  assert.equal(c1.changed, true);
  assert.deepEqual([...c1.filesChanged].sort(), ["src/a.txt", "src/b.txt"]);
  assert.deepEqual(c1.skipped, [BIG], "the skipped file is reported with its size and the limit");

  // The stop commits everything else (nothing is left here) and stops: the big file goes with the VM.
  let state = "running";
  for (let i = 0; i < 5 && state === "running"; i++) {
    const r = await call<{ vm: { state: string } }>(`/_t/reap?lineage=${lineage}&vmId=${exec.body.vmId}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    state = r.body.vm.state;
  }
  assert.notEqual(state, "running");
  const ls = await call<{ files: string[] }>(`/_t/ls?lineage=${lineage}`);
  assert.deepEqual([...ls.body.files].sort(), ["src/a.txt", "src/b.txt"], "every file under the limit is committed");

  // The holder's next command (a new VM) is told, once, which file the stop could not save.
  const next = await call<{ res: { commit: Commit } }>(`/_t/exec?lineage=${lineage}&command=noop`);
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.deepEqual(next.body.res.commit.lostOnStop, [BIG]);
  const again = await call<{ res: { commit: Commit } }>(`/_t/exec?lineage=${lineage}&command=noop`);
  assert.equal(again.body.res.commit.lostOnStop, undefined, "told once");
});
