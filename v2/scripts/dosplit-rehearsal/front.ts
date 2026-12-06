// The source ("main") Worker of the DO script-split transfer rehearsal (docs/operations/do-script-split-runbook.md).
// It plays camelrun-v2-prod: it exports the real camelfs classes (kept in its code through the whole transfer, as
// production keeps them), a stand-in TenantDO, and an HTTP driver that calls camelfs through the same CamelFsClient
// the API Worker uses. Gated by a bearer token (REHEARSAL_TOKEN, a throwaway secret); workers.dev only, no routes.
import { CamelFsClient } from "../../worker/src/camelfs.ts";
import type { Env } from "../../worker/src/types.ts";
export { CamelfsLineageDO } from "../../worker/src/camelfs/lineage-do.ts";
export { CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway } from "../../worker/src/camelfs/container-do.ts";
export { TenantDO } from "./tenant-stub.ts";

type REnv = Env & { REHEARSAL_TOKEN?: string };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Deterministic content: lineage i, commit c, file f; `big` files exceed the hot-blob limit and go to R2. */
function content(lineage: string, c: number, f: number, big: boolean): string {
  const line = `${lineage} commit ${c} file ${f} `;
  return line.repeat(big ? Math.ceil((300 * 1024) / line.length) : 20);
}

export default {
  async fetch(request: Request, env: REnv): Promise<Response> {
    const url = new URL(request.url);
    if (!env.REHEARSAL_TOKEN || request.headers.get("authorization") !== `Bearer ${env.REHEARSAL_TOKEN}`) return json({ error: "unauthorized" }, 401);
    const TENANT = url.searchParams.get("tenant") ?? "ten_rehearsal";
    const fs = new CamelFsClient(env, TENANT);
    const lineage = url.searchParams.get("lineage") ?? "";
    const t0 = performance.now();
    try {
      switch (url.pathname) {
        case "/version":
          return json({ script: "source", version: (env as { CF_VERSION_METADATA?: { id: string } }).CF_VERSION_METADATA?.id });
        case "/seed": {
          // Creates the lineage, then `commits` commits of `files` files each (every 3rd file 300 KiB).
          const commits = Number(url.searchParams.get("commits") ?? 3);
          const files = Number(url.searchParams.get("files") ?? 4);
          await fs.createLineage(lineage);
          const expected: Record<string, string> = {};
          let commit = "";
          for (let c = 0; c < commits; c++) {
            const puts = [];
            for (let f = 0; f < files; f++) {
              const text = content(lineage, c, f, f % 3 === 0);
              puts.push({ path: `dir${f % 2}/file${f}.txt`, content: text });
              expected[`dir${f % 2}/file${f}.txt`] = await sha256(text);
            }
            commit = (await fs.write(lineage, { ref: "refs/heads/main", message: `seed ${c}`, puts })).commit;
          }
          return json({ lineage, commit, expected });
        }
        case "/read": {
          // Reads every file at main and hashes it: the load generator's request, and the integrity check.
          const refs = await fs.listRefs(lineage);
          const main = refs.refs.find((r) => r.name === "refs/heads/main");
          const paths = (url.searchParams.get("paths") ?? "").split(",").filter(Boolean);
          const out: Record<string, string> = {};
          const files = await fs.readMany(lineage, "refs/heads/main", paths);
          for (const f of files) out[f.path] = await sha256(f.content ?? atob(f.base64 ?? ""));
          return json({ commit: main?.commit, files: out, ms: performance.now() - t0 });
        }
        case "/write": {
          const n = url.searchParams.get("n") ?? "0";
          const r = await fs.write(lineage, { ref: "refs/heads/main", message: `load ${n}`, puts: [{ path: `load/${n}.txt`, content: `load write ${n}` }] });
          return json({ commit: r.commit, ms: performance.now() - t0 });
        }
        case "/history": {
          return json(await fs.history(lineage, { ref: "refs/heads/main", limit: 200 }));
        }
        case "/vm/ensure": {
          const vm = await fs.ensureVm({ lineage, ref: "refs/heads/main", holder: "rehearsal", leaseS: 3600, idleTimeoutS: 3600 });
          return json({ vm, ms: performance.now() - t0 });
        }
        case "/vm/exec": {
          const vmId = url.searchParams.get("vm") ?? "";
          const cmd = url.searchParams.get("cmd") ?? "cat /proc/uptime; ls -R /workspace | head -20; sha256sum /workspace/dir0/file0.txt";
          const r = await fs.execVm(vmId, lineage, { execId: `x${Date.now()}`, command: cmd, timeoutS: 60 });
          return json({ r, ms: performance.now() - t0 });
        }
        case "/vm/get":
          return json(await fs.getVm(url.searchParams.get("vm") ?? "", lineage));
        case "/vm/stop":
          return json(await fs.stopVm(url.searchParams.get("vm") ?? "", lineage));
        case "/r2/purge": {
          // Teardown: deletes up to 1,000 of the rehearsal bucket's objects per call (the bucket must be empty to delete).
          const bucket = env.CAMELFS_BUCKET!;
          const listed = await bucket.list({ limit: 1000 });
          const keys = listed.objects.map((o) => o.key);
          if (keys.length) await bucket.delete(keys);
          return json({ deleted: keys.length, more: listed.truncated });
        }
        case "/tenant-calls": {
          const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(TENANT)) as unknown as { calls(): Promise<Record<string, number>> };
          return json(await stub.calls());
        }
        default:
          return json({ error: "not_found" }, 404);
      }
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      return json({ error: e.code ?? "error", message: String(e.message ?? err).slice(0, 500), ms: performance.now() - t0 }, typeof e.status === "number" ? e.status : 500);
    }
  },
};
