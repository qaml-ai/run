import { buildLocalContainers, startContainerWorker } from "./helpers/container-worker.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { getObject, objectKey, unpackLegacyS3Object } from "../worker/src/camelfs/objects.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";
import { waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-cf-camelfs-admin";
const VAULT_SECRET = "test-cf-camelfs-vault-secret-32b!!";
const DAEMON_TOKEN = "test-camelfs-daemon-token-32-bytes-long";

interface StorageStatsView {
  databaseSizeBytes: number;
  hotBlobs: { rows: number; bytes: number };
  metaObjects: { rows: number; bytes: number };
  commitIndex: { rows: number };
  lastMaintenanceAt: number;
  maintenance: { ran: boolean } | null;
}

describe("camelRun v2 native Cloudflare camelFS (SDK <-> workerd <-> CamelfsLineageDO + R2 <-> live FUSE containerd)", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let containerUrl: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-cf-camelfs-"));
    chmodSync(tempDir, 0o711); // A root-run daemon starts tenant shells as UID 1000.

    // 1. Build and start the Cloudflare Container FUSE daemon locally
    containers = await buildLocalContainers(tempDir, DAEMON_TOKEN, () => workerUrl);
    containerUrl = containers.controlUrl;

    // 2. Start real Cloudflare workerd with CAMELFS_BACKEND=cloudflare (NO external camelfsd!)
    worker = await startContainerWorker(tempDir, {
      codemode: true,
      config: "wrangler.cf-test.json",
      name: "camelrun-v2-cf-camelfs-test",
      bucket: "camelrun-camelfs-v2-test",
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_URL: "",
        // Tiny storage budgets so the maintenance pass actually prunes in test 1.
        CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES: "1",
        CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES: "1",
        CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES: "0",
        CAMELFS_CONTAINER_URL: containerUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
        DEFAULT_MODEL: "mock/default",
      },
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);
  });

  // Every step runs, each bounded, even when one fails or stalls (helpers/local-camelfs.ts).
  after(() => teardownAll([
    ["dispose the Worker", () => worker?.dispose()],
    ["stop the camelfs daemons", () => containers?.close()],
    ["remove the temp dir", () => tempDir && rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })],
  ]));

  it("commits every distinct ArrayBuffer in a parallel codemode photo download", async t => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "photos", initialCreditsUsd: 25 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    t.after(() => camel.close());
    const { repoId } = await camel.repos.create({ name: "photos" });
    const agent = await camel.agents.upsert("photos", {
      model: "mock/default", repoId, builtins: ["files", "codemode"],
    });
    const code = `
      const photos = Array.from({length: 20}, (_, i) => new Uint8Array([255, 216, 0, i, 255, 217]).buffer);
      const writes = await Promise.all(photos.map((bytes, i) => fs.writeFile("p/" + i + ".jpg", bytes)));
      return "commits=" + new Set(writes.map(w => w.commit)).size;
    `;
    const result = await agent.run(`Run [CALL:codemode(${JSON.stringify({ code })})]`);
    assert.equal(result.status, "completed", result.text);
    assert.match(result.text, /commits=20/);
    for (let i = 0; i < 20; i++) {
      const path = `p/${i}.jpg`;
      const file = await camel.repos.read(repoId, { path });
      assert.equal(file.base64, Buffer.from([255, 216, 0, i, 255, 217]).toString("base64"), path);
    }
  });

  it("keeps parallel tools.write and bash files and reports overlapping codemode paths", async t => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "writers", initialCreditsUsd: 25 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    t.after(() => camel.close());
    const { repoId } = await camel.repos.create({ name: "writers" });
    const agent = await camel.agents.upsert("writers", {
      model: "mock/default", repoId, builtins: ["files", "codemode", "bash"],
    });
    const code = `
      const results = await Promise.allSettled(["a", "./a"].map((path, i) => fs.writeFile(path, i ? "second" : "first")));
      const failures = results.filter(r => r.status === "rejected");
      if (failures.length !== 1) throw Error("expected one conflict");
      await Promise.all([0, 1].map(i => tools.write({path: "text" + i, content: "text" + i})));
      await Promise.all([0, 1].map(i => tools.write({path: "bin" + i, content: new Uint8Array([0, i])})));
      await Promise.all([0, 1].map(i => tools.bash({command: "printf bash" + i + " > bash" + i})));
      return "finished: " + failures[0].reason;
    `;
    const result = await agent.run(`Run [CALL:codemode(${JSON.stringify({ code })})]`);
    assert.equal(result.status, "completed", result.text);
    assert.match(result.text, /finished: .*concurrent write on ref/);
    assert.match((await camel.repos.read(repoId, { path: "a" })).content!, /^(first|second)$/);
    for (const i of [0, 1]) {
      for (const path of ["text" + i, "bash" + i]) {
        assert.equal((await camel.repos.read(repoId, { path })).content, path);
      }
      assert.equal((await camel.repos.read(repoId, { path: "bin" + i })).base64, Buffer.from([0, i]).toString("base64"));
    }
  });

  it("shares scratch with bash, read and codemode and keeps parallel workspace writes intact", async t => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "shared-tmp", initialCreditsUsd: 25 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    t.after(() => camel.close());
    const repo = await camel.repos.create({ name: "shared-tmp" });
    const agent = await camel.agents.upsert("scratch", {
      model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash", "codemode", "delegate"],
    });
    const call = async (name: string, args: object) => {
      const result = await agent.run(`Run [CALL:${name}(${JSON.stringify(args)})]`);
      assert.equal(result.status, "completed", result.text);
      return result.text;
    };
    const script = (code: string) => call("codemode", { code });
    const bash = (command: string) => call("bash", { command });
    await script('await tools.write({path:"/tmp/pre.txt", content:"pre-vm"});');
    assert.match(await bash("cat /tmp/pre.txt"), /pre-vm/);
    await script('await tools.write({path:"/tmp/z", content:"from-codemode"}); await fs.writeFile("/tmp/z2", "from-fs");');
    assert.match(await bash("cat /tmp/z /tmp/z2"), /from-codemodefrom-fs/);

    const jpeg = "/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==";
    await bash(`echo '${jpeg}' | base64 -d > /tmp/c.jpg`);
    assert.match(await call("read", { path: "/tmp/c.jpg" }), /Read image file \[image\/jpeg\]/);
    const history = await agent.history({ before: "latest", limit: 8 });
    assert.ok(history.some(m => m.role === "tool" &&
      (m.content as { toolImages?: { contentType: string }[] }).toolImages?.some(image => image.contentType === "image/jpeg")));
    const photo = await script('return await tools.read("/tmp/c.jpg")');
    assert.ok(photo.includes("data:image/jpeg;base64," + jpeg), photo);

    const writes = await script(`
      const bytes = Uint8Array.fromBase64("${jpeg}");
      await Promise.all(Array.from({length:20}, (_, i) =>
        fs.writeFile("cm-photos/p-" + String(i+1).padStart(2,"0") + ".jpg", bytes)));
      return "all-written";
    `);
    assert.match(writes, /all-written/);
    for (let i = 1; i <= 20; i++) {
      const path = "cm-photos/p-" + String(i).padStart(2, "0") + ".jpg";
      assert.equal((await camel.repos.read(repo.repoId, { path })).base64, jpeg, path);
    }
    const child = await call("delegate", {
      key: "scratch-child",
      prompt: `Run [CALL:bash ${JSON.stringify({ command: `echo '${jpeg}' | base64 -d > /tmp/child.jpg` })}] [CALL:read {"path":"/tmp/child.jpg"}]`,
    });
    assert.match(child, /Read image file \[image\/jpeg\]/);
  });

  it("V2-L3: the daemon rejects unauthenticated control requests", async () => {
    for (const [method, path] of [["GET", "/healthz"], ["POST", "/exec"], ["POST", "/mount"], ["POST", "/collect_delta"]]) {
      const denied = await fetch(`${containerUrl}${path}`, { method });
      assert.equal(denied.status, 401, path);
    }
    const allowed = await fetch(`${containerUrl}/healthz`, { headers: { "X-Camelfs-Daemon-Token": DAEMON_TOKEN } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("X-Camelfs-Daemon-Protocol"), "9");
  });

  it("1. Repo CRUD, hot DO SQLite cache, async R2 archival, history, restore, and O(1) fork work natively on Cloudflare DO + R2", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-native-repo-tenant",
      initialCreditsUsd: 25,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });

    const repo = await camel.repos.create({ name: "cf-repo" });
    assert.ok(repo.repoId);
    assert.ok(repo.lineage.startsWith("lin_"));

    const w1 = await camel.repos.write(repo.repoId, {
      puts: [
        { path: "README.md", content: "# Native CF camelFS\n" },
        { path: "src/index.ts", content: "export const greeting = 'hello_cf';\n" },
      ],
      message: "initial files",
    });
    assert.equal(w1.changed.length, 2);

    const w2 = await camel.repos.write(repo.repoId, {
      puts: [{ path: "src/index.ts", content: "export const greeting = 'updated_cf';\n" }],
      message: "update greeting",
    });
    assert.notEqual(w2.commit, w1.commit);

    // Read, ls, grep, and history served from DO SQLite
    const rd = await camel.repos.read(repo.repoId, { path: "src/index.ts" });
    assert.equal(rd.content, "export const greeting = 'updated_cf';\n");

    const ls = await camel.repos.ls(repo.repoId, { recursive: true, glob: "**/*.ts" });
    assert.deepEqual(
      ls.entries.map((e) => e.path),
      ["src/index.ts"],
    );

    const grep = await camel.repos.grep(repo.repoId, { pattern: "updated_cf" });
    assert.equal(grep.matches.length, 1);
    assert.equal(grep.matches[0].path, "src/index.ts");

    const hist = await camel.repos.history(repo.repoId, { limit: 10 });
    assert.equal(hist.commits.length, 3); // initial + w1 + w2

    // Reads at an older commit hash resolve through the commit_index membership table (a point
    // lookup), not a BFS over the history; a hash from outside the lineage is still a 404.
    const atW1 = await camel.repos.read(repo.repoId, { path: "src/index.ts", at: w1.commit });
    assert.equal(atW1.content, "export const greeting = 'hello_cf';\n");
    assert.equal(atW1.commit, w1.commit);
    await assert.rejects(
      camel.repos.read(repo.repoId, { path: "src/index.ts", at: "f".repeat(64) }),
      (e: unknown) => (e as { status?: number }).status === 404,
    );

    // Verify async R2 outbox flushes cleanly and commit exists in R2
    const outboxRes = await fetch(
      `${workerUrl}/v2/internal/camelfs/lineages/${encodeURIComponent(repo.lineage)}/outbox?flush=1&verifyR2Hash=${encodeURIComponent(w2.commit)}`,
      { headers: { "X-Admin-Key": ADMIN_SECRET } },
    );
    assert.equal(outboxRes.status, 200);
    const outbox = (await outboxRes.json()) as { pending: number; r2Exists: boolean };
    assert.equal(outbox.pending, 0);
    assert.equal(outbox.r2Exists, true);

    // Storage maintenance: hot blobs and tree/commit JSON are caches over R2 and are pruned to
    // their budgets (1 byte here) once the outbox is empty, except the current ref's tree and
    // commit. Reads keep working from R2 and old commits still resolve through commit_index.
    const storageUrl = `${workerUrl}/v2/internal/camelfs/lineages/${encodeURIComponent(repo.lineage)}/storage`;
    const beforeRes = await fetch(storageUrl, { headers: { "X-Admin-Key": ADMIN_SECRET } });
    assert.equal(beforeRes.status, 200);
    const before = (await beforeRes.json()) as StorageStatsView;
    // The 1 s maintenance alarm armed by each flush may already have pruned the caches by now (slow
    // runners take longer than a second to get here); only assert they were populated when it has not.
    const prunedByAlarm = before.lastMaintenanceAt > 0 && before.hotBlobs.rows === 0;
    if (!prunedByAlarm) {
      assert.ok(before.hotBlobs.rows >= 2, `expected cached blobs: ${JSON.stringify(before)}`);
      assert.ok(before.metaObjects.rows >= 5, `expected cached trees+commits: ${JSON.stringify(before)}`);
    }
    assert.equal(before.commitIndex.rows, 3);
    assert.ok(before.databaseSizeBytes > 0);

    const pruneRes = await fetch(`${storageUrl}?prune=1`, { headers: { "X-Admin-Key": ADMIN_SECRET } });
    assert.equal(pruneRes.status, 200);
    const after = (await pruneRes.json()) as StorageStatsView;
    assert.equal(after.maintenance?.ran, true);
    assert.equal(after.hotBlobs.rows, 0, `hot blobs not pruned: ${JSON.stringify(after)}`);
    assert.equal(after.metaObjects.rows, 2, `only the ref head tree+commit stay: ${JSON.stringify(after)}`);
    assert.equal(after.commitIndex.rows, 3, "commit membership is never pruned");
    assert.ok(after.lastMaintenanceAt > 0);
    assert.equal((await camel.repos.read(repo.repoId, { path: "src/index.ts" })).content, "export const greeting = 'updated_cf';\n");
    assert.equal(
      (await camel.repos.read(repo.repoId, { path: "src/index.ts", at: w1.commit })).content,
      "export const greeting = 'hello_cf';\n",
    );
    assert.equal((await camel.repos.history(repo.repoId, { limit: 10 })).commits.length, 3);

    // O(1) fork shares R2 objects and isolates writes
    const forkRes = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(repo.repoId)}/fork`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "cf-repo-fork" }),
    });
    assert.equal(forkRes.status, 201);
    const forked = (await forkRes.json()) as { repoId: string; lineage: string };
    const forkRd = await camel.repos.read(forked.repoId, { path: "src/index.ts" });
    assert.equal(forkRd.content, "export const greeting = 'updated_cf';\n");

    await camel.repos.write(forked.repoId, {
      puts: [{ path: "src/index.ts", content: "export const greeting = 'fork_only';\n" }],
    });
    assert.equal(
      (await camel.repos.read(repo.repoId, { path: "src/index.ts" })).content,
      "export const greeting = 'updated_cf';\n",
    );
    assert.equal(
      (await camel.repos.read(forked.repoId, { path: "src/index.ts" })).content,
      "export const greeting = 'fork_only';\n",
    );

    // Restore rolls back to w1 commit cleanly
    await camel.repos.restore(repo.repoId, { targetCommit: w1.commit, message: "rollback" });
    assert.equal(
      (await camel.repos.read(repo.repoId, { path: "src/index.ts" })).content,
      "export const greeting = 'hello_cf';\n",
    );

    await camel.close();
  });

  it("parallel binary writes to disjoint paths survive on the same ref", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-parallel-tenant", initialCreditsUsd: 25,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    try {
      const { repoId } = await camel.repos.create({ name: "parallel-photos" });
      const photos = Array.from({ length: 20 }, (_, i) => ({
        path: `refs/photo-${String(i + 1).padStart(2, "0")}.jpg`,
        base64: Buffer.from([0xff, 0xd8, 0, i, 0xff, 0xd9]).toString("base64"),
      }));
      const writes = await Promise.all(photos.map(photo => camel.repos.write(repoId, { puts: [photo] })));
      assert.equal(new Set(writes.map(write => write.commit)).size, photos.length);
      await Promise.all(photos.map(async ({ path, base64 }) => {
        const file = await camel.repos.read(repoId, { path });
        assert.equal(file.base64, base64, path);
      }));
    } finally {
      await camel.close();
    }
  });

  it("2. Full Agent run with files + persistent bash over live Lazy FUSE, edit-while-VM-live, atomic R2 commit, and agent fork", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-native-agent-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });

    const repo = await camel.repos.create({ name: "agent-app-repo" });
    const coder = await camel.agents.upsert("cf-coder", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });

    // Step A: Write seed file via file tool (DO SQLite write-through + async R2 flush)
    const r1 = await coder.run(
      `Seed file [CALL:write {"path":"notes.txt","content":"line1\\n","message":"seed"}]`,
    );
    assert.equal(r1.status, "completed");

    // Step B: Persistent bash over live FUSE fetches seed lazily from Worker/R2, sets cwd + env, writes app.txt
    const r2 = await coder.run(
      `Run bash [CALL:bash {"command":"cat notes.txt && mkdir -p src && cd src && export CF_MODE=native_r2 && echo \\"$CF_MODE\\" > app.txt && pwd"}]`,
    );
    assert.equal(r2.status, "completed");
    assert.match(r2.text, /line1/);

    // Step C: Second bash reuses the warm shell (cwd=/workspace/src and $CF_MODE preserved!)
    const r3 = await coder.run(
      `Check shell [CALL:bash {"command":"pwd && echo \\"ok=$CF_MODE\\" >> app.txt && cat app.txt"}]`,
    );
    assert.equal(r3.status, "completed");
    assert.match(r3.text, /\/src/);
    assert.match(r3.text, /ok=native_r2/);

    // Step D: Edit file via file tool while the VM holds the branch lease (live workspace sync!)
    const r4 = await coder.run(
      `Edit live [CALL:edit {"path":"notes.txt","oldText":"line1","newText":"line1-synced"}]`,
    );
    assert.equal(r4.status, "completed");

    // Step E: Verify live FUSE bash sees the edit immediately AND committed state is in repo API
    const r5 = await coder.run(
      `Verify sync [CALL:bash {"command":"cat ../notes.txt"}]`,
    );
    assert.equal(r5.status, "completed");
    assert.match(r5.text, /line1-synced/);

    assert.equal((await camel.repos.read(repo.repoId, { path: "src/app.txt" })).content, "native_r2\nok=native_r2\n");
    assert.equal((await camel.repos.read(repo.repoId, { path: "notes.txt" })).content, "line1-synced\n");

    // Step E2: a command past the per-stream output bound (512 KiB head + 512 KiB tail) completes;
    // the daemon keeps head and tail with a marker instead of buffering the whole stream, and the
    // persistent shell survives it (cwd and env are still those of step B).
    const r5b = await coder.run(
      `Big output [CALL:bash {"command":"head -c 3000000 /dev/zero | tr '\\\\0' x; echo; echo BIG_OUTPUT_END"}]`,
    );
    assert.equal(r5b.status, "completed", r5b.text.slice(0, 500));
    const r5c = await coder.run(`After big [CALL:bash {"command":"pwd && echo still=$CF_MODE"}]`);
    assert.equal(r5c.status, "completed");
    assert.match(r5c.text, /\/src/);
    assert.match(r5c.text, /still=native_r2/);

    // Step F: Fork agent creates an independent O(1) forked lineage reading parent's files from R2
    const forkedAgent = await coder.fork({ key: "cf-coder-fork" });
    const r6 = await forkedAgent.run(
      `Read forked [CALL:read {"path":"src/app.txt"}]`,
    );
    assert.equal(r6.status, "completed");
    assert.match(r6.text, /ok=native_r2/);

    await camel.close();
  });

  it("V2-L2: committed symlinks cannot escape live file, listing, grep, or download reads", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "symlink-security", initialCreditsUsd: 25,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "symlink-security" });
    const coder = await camel.agents.upsert("symlink-security", {
      model: "mock/default", repoId: repo.repoId, builtins: ["bash"],
    });
    const run = await coder.run(`Create links [CALL:bash ${JSON.stringify({
      command: "set -e; printf safe > safe.txt; ln -s /etc/passwd passwd-link; ln -s ../outside outside-link; ln -s /etc outside-dir; echo SYMLINKS_READY",
    })}]`);
    assert.equal(run.status, "completed");
    assert.match(run.text, /SYMLINKS_READY/, "the exploit fixture must create committed symlinks");
    const headers = { Authorization: `Bearer ${apiKey}` };
    const base = `${workerUrl}/v2/repos/${repo.repoId}`;
    for (const path of ["passwd-link", "outside-link", "outside-dir/passwd"]) {
      const res = await fetch(`${base}/files?path=${encodeURIComponent(path)}`, { headers });
      assert.ok([400, 404].includes(res.status), `live symlink read status ${res.status}`);
      assert.doesNotMatch(await res.text(), /root:x:0:0/);
    }
    const listed = await (await fetch(`${base}/ls`, { headers })).json() as { commit: string };
    for (const [path, target] of [["passwd-link", "/etc/passwd"], ["outside-link", "../outside"]]) {
      const read = await camel.repos.read(repo.repoId, { at: listed.commit, path });
      assert.equal(read.content, target, "immutable reads return link bytes, never its destination");
    }
    const download = await fetch(`${base}/read-all`, { headers });
    assert.equal(download.status, 200);
    const downloaded = await download.text();
    assert.doesNotMatch(downloaded, /root:x:0:0|passwd-link|outside-link|outside-dir/);
    const grep = await fetch(`${base}/grep`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ pattern: "root:x:0:0" }),
    });
    assert.equal(grep.status, 200);
    assert.deepEqual((await grep.json() as { matches: unknown[] }).matches, []);
    const outsideList = await fetch(`${base}/ls?path=outside-dir/`, { headers });
    assert.ok([400, 404].includes(outsideList.status));
    await camel.close();
  });

  it("3. Decodes legacy AWS S3 zlib-packed objects (Sippy/Slurper raw copy)", async () => {
    const hashObj = (kind: string, data: Buffer) =>
      createHash("sha256").update(Buffer.concat([Buffer.from(`${kind} ${data.length}\0`), data])).digest("hex");
    const packS3 = (kind: string, data: Buffer) =>
      deflateSync(Buffer.concat([Buffer.from(`${kind}\0`), data]));

    const blobData = Buffer.from("legacy aws s3 payload!\n", "utf8");
    const blobHash = hashObj("blob", blobData);
    const treeData = Buffer.from(
      JSON.stringify([{ path: "legacy/hello.txt", type: "file", size: blobData.length, mode: 420, hash: blobHash }]),
      "utf8",
    );
    const treeHash = hashObj("tree", treeData);
    const commitData = Buffer.from(
      JSON.stringify({
        tree: treeHash,
        parents: [],
        author: "aws-migrator",
        message: "legacy commit",
        createdAt: 1795500000000,
      }),
      "utf8",
    );
    const commitHash = hashObj("commit", commitData);

    // Zlib-packed objects without customMetadata.kind (exact format copied by R2 Sippy / Super Slurper)
    const rawStore = new Map<string, Uint8Array>();
    for (const [kind, hash, data] of [
      ["blob", blobHash, blobData],
      ["tree", treeHash, treeData],
      ["commit", commitHash, commitData],
    ] as const) {
      const packed = new Uint8Array(packS3(kind, data));
      rawStore.set(objectKey(hash), packed);
      const unpacked = await unpackLegacyS3Object(packed);
      assert.equal(unpacked.kind, kind);
      assert.deepEqual(Buffer.from(unpacked.data), data);
    }
    const fakeBucket = {
      async get(key: string) {
        const bytes = rawStore.get(key);
        return bytes ? { async arrayBuffer() { return bytes.slice().buffer; } } : null;
      },
    } as unknown as R2Bucket;

    assert.deepEqual(Buffer.from((await getObject(fakeBucket, blobHash, "blob")).data), blobData);
    assert.deepEqual(Buffer.from((await getObject(fakeBucket, treeHash, "tree")).data), treeData);
    assert.deepEqual(Buffer.from((await getObject(fakeBucket, commitHash, "commit")).data), commitData);
  });
});
