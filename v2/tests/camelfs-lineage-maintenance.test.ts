import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("lineage DO backfills legacy meta sizes once and deleteLineage clears commit_index", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelfs-lineage-maint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...base,
      name: "camelfs-lineage-maint-test",
      main: fileURLToPath(new URL("./fixtures/lineage-maintenance-worker.ts", import.meta.url)),
      vars: { ADMIN_SECRET: "a", VAULT_SECRET: "fixture-vault-secret-32-bytes-min!!", DEFAULT_MODEL: "mock/default", CAMELFS_BACKEND: "cloudflare" },
      r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-maint-test" }],
      durable_objects: {
        bindings: [
          ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => !["CODEMODE_SANDBOX", "SIGNUP_GUARD_DO"].includes(b.name ?? "")),
          { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"] }],
    }),
  );
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const call = async <T>(action: string, body: Record<string, unknown> = {}): Promise<T> => {
    const res = await worker.fetch(`https://x.test/_lineage_fixture/${action}`, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as T;
  };
  type Stats = { meta: { n: number; b: number; zero: number }; commits: { n: number }; cache: number };

  await call("seed-legacy", { rows: 1200 }); // more than one 500-row batch
  const legacy = await call<Stats>("stats");
  assert.equal(legacy.meta.n, 1200);
  assert.equal(legacy.meta.zero, 1200, "legacy rows start at size 0");

  await call("reinit");
  const filled = await call<Stats>("stats");
  assert.equal(filled.meta.zero, 0, "every legacy row backfilled across batches");
  assert.equal(filled.meta.b, Array.from({ length: 1200 }, (_, i) => 10 + i).reduce((a, b) => a + b, 0));

  // Once per lineage: a later init does not rescan (a new size-0 row stays 0).
  await call("reinit");
  assert.equal((await call<Stats>("stats")).meta.zero, 0);

  assert.equal((await call<Stats>("stats")).commits.n, 1);
  await call("delete");
  const gone = await call<Stats>("stats");
  assert.equal(gone.commits.n, 0, "commit_index cleared");
  assert.equal(gone.meta.n, 0);
  assert.equal(gone.cache, 0, "tree cache cleared");

  const race = await call<{ accepted: number; rejected: number; expectedBytes: number; usage: number }>("cas-reservations");
  assert.equal(race.accepted, 1, "one concurrent ref CAS wins");
  assert.equal(race.rejected, 1, "one concurrent ref CAS loses");
  assert.ok(race.expectedBytes > 0);
  assert.equal(race.usage, race.expectedBytes, "rejected hot/outbox objects consume no storage quota");

  const restores = await call<{accepted: number; rejectedCodes: string[]; expectedBytes: number; usage: number; pending: number}>("restore-cas-reservations");
  assert.equal(restores.accepted, 1, "one restore wins after both reserve their new commit");
  assert.deepEqual(restores.rejectedCodes, ["cas_conflict"]);
  assert.equal(restores.usage, restores.expectedBytes, "a rejected restore leaves no nonexistent commit charged");
  assert.equal(restores.pending, 0, "both restore reservations are finished or canceled");

  type Race = { accepted: number; rejectedCodes: string[]; contents: string[]; expectedBytes: number; usage: number; pending: number };
  const photos = await call<Race>("parallel-disjoint-writes");
  assert.deepEqual(photos.rejectedCodes, []);
  assert.equal(photos.accepted, 20);
  assert.deepEqual(photos.contents, Array.from({ length: 20 }, (_, i) => `photo-${i}`));
  assert.equal(photos.usage, photos.expectedBytes);
  assert.equal(photos.pending, 0);

  const same = await call<Race>("parallel-same-path-conflict");
  assert.equal(same.accepted, 1);
  assert.deepEqual(same.rejectedCodes, ["cas_conflict"]);
  assert.match(same.contents[0]!, /^same-[01]$/);
  assert.equal(same.usage, same.expectedBytes);
  assert.equal(same.pending, 0);
});
