import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

/**
 * camelFS checkpoints stay consistent with the live workspace (Cloudflare backend, local daemon):
 *   - a file-tool write that lands after a command's workspace was collected is not overwritten by that checkpoint;
 *   - a VM lost after the command finished, while its changes were being collected, keeps the command's result and
 *     VM time, and the command does not run again;
 *   - a commit whose ack never reached the daemon still lets a later delete of the new file reach the repo;
 *   - a write that would give a file a descendant is refused and the head stays.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-cf-camelfs-vm-admin";
const VAULT_SECRET = "test-cf-camelfs-vm-vault-secret-32b!";
const DAEMON_TOKEN = "test-camelfs-daemon-token-32-bytes-long";
const IDLE_TIMEOUT_S = 30;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface VmRowView {
  vmId: string;
  state: string;
  headCommit: string;
  createdAt: number;
  execInFlight: boolean;
  busyUntil: number;
  idleTimeoutS: number;
  billedMs: number;
}

describe("camelRun v2 camelFS checkpoint consistency (file-tool races, lost VM after exec, missed ack, invalid trees)", () => {
  let tempDir: string;
  let binPath: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let containerUrl: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  async function adminVms(lineage: string): Promise<VmRowView[]> {
    const res = await fetch(`${workerUrl}/v2/internal/camelfs/lineages/${encodeURIComponent(lineage)}/vms`, {
      headers: { "X-Admin-Key": ADMIN_SECRET },
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { vms: VmRowView[] }).vms;
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-cf-consistency-"));
    chmodSync(tempDir, 0o711); // A root-run daemon starts tenant shells as UID 1000.

    binPath = join(tempDir, "camelfs-cf-containerd");
    execFileSync("go", ["build", "-o", binPath, "./cmd/camelfs-cf-containerd"], {
      cwd: join(ROOT, "camelfsd"),
      stdio: "pipe",
    });
    containers = await startLocalCamelfsHarness({
      binaryPath: binPath,
      dataDir: tempDir,
      controlToken: DAEMON_TOKEN,
      readBlob: (vmId, hash) => fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(vmId)}/${hash}`),
    });
    containerUrl = containers.controlUrl;

    const baseConfig = JSON.parse(
      readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
    );
    const testConfigPath = join(tempDir, "wrangler.cf-consistency-test.json");
    writeFileSync(
      testConfigPath,
      JSON.stringify(
        {
          ...baseConfig,
          name: "camelrun-v2-cf-camelfs-consistency-test",
          main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
          vars: {
            ADMIN_SECRET,
            VAULT_SECRET,
            CAMELFS_BACKEND: "cloudflare",
            ALLOW_MOCK_MODELS: "1",
            CAMELFS_URL: "",
            CAMELFS_CONTAINER_URL: containerUrl,
            CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
            CAMELFS_VM_IDLE_TIMEOUT_S: String(IDLE_TIMEOUT_S),
            // Test tenants are operator-made (no VM quota counts them): their VMs would otherwise idle 300 s after a command.
            CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: String(IDLE_TIMEOUT_S),
            CAMELFS_TEST_HOOKS: "true",
            TEST_EMPTY_LIST: "1",
            DEFAULT_MODEL: "mock/default",
          },
          r2_buckets: [
            ...(baseConfig.r2_buckets ?? []),
            { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-consistency-test" },
          ],
          durable_objects: {
            bindings: [
              ...(baseConfig.durable_objects?.bindings ?? []).filter(
                (b: { name?: string }) => b.name !== "CODEMODE_SANDBOX",
              ),
              { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
              { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
            ],
          },
          migrations: [
            {
              tag: "v1",
              new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"],
            },
          ],
        },
        null,
        2,
      ),
    );

    worker = await startTestWorker({
      config: testConfigPath,
      dev: {
        persist: join(tempDir, "wrangler-state"),
        server: { hostname: "127.0.0.1" },
        logLevel: "none",
      },
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);
  });

  // Every step runs, each bounded, even when one fails or stalls (helpers/local-camelfs.ts).
  after(() => teardownAll([
    ["dispose the Worker", () => worker?.dispose()],
    ["stop the camelfs daemons", () => containers?.close()],
    ["remove the temp dir", () => {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch (err) {
          console.warn("camelfs-checkpoint-consistency: temp dir not fully removed:", err instanceof Error ? err.message : err);
        }
      }],
  ]));

  async function testPost<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${workerUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as T & { error?: { code?: string; message?: string } };
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(json.error ?? json).slice(0, 400)}`);
    return json;
  }
  type Exec = { exitCode: number; stdout: string; stderr: string; commit: { changed: boolean; filesChanged: string[]; error?: { code: string } } };

  async function setup(name: string) {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 50 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: `${name}-repo` });
    const lineage = encodeURIComponent(repo.lineage);
    const holder = `${name}-holder`;
    const boot = () => testPost<{ vmId: string }>(`/_test/boot-vm/${lineage}`, { holder, ref: "refs/heads/main" });
    const exec = (vmId: string, command: string) => testPost<Exec>(`/_test/exec-vm/${lineage}/${encodeURIComponent(vmId)}`, { command });
    const stop = (vmId: string) => testPost<{ state: string }>(`/_test/stop-vm/${lineage}/${encodeURIComponent(vmId)}`, {});
    const hook = (at: string, ms = 0) => testPost(`/_test/checkpoint-hook/${lineage}`, { at, ms });
    const read = async (path: string) => (await camel.repos.read(repo.repoId, { path })).content;
    return { camel, apiKey, repo, holder, boot, exec, stop, hook, read };
  }

  it("repo swarm shell checkpoints skip only untracked caches without post-step negations", async () => {
    const t = await setup("cf-swarm-install");
    await t.camel.repos.write(t.repo.repoId, { message: "base", puts: [
      { path: ".gitignore", content: "build/\ndist/\n*.log\n" },
      { path: "src/.gitignore", content: "*.tmp\n" },
      { path: "node_modules/tracked", content: "original" },
      { path: "dist/tracked", content: "original" },
    ] });
    const install = "mkdir -p .local/share/pnpm/store src/.cache; touch .local/share/pnpm/store/blob src/.cache/temp";
    const bash = (command: string) => `[CALL:bash ${JSON.stringify({ command })}]`;
    const response = await fetch(`${workerUrl}/v2/swarms`, {
      method: "POST", headers: { Authorization: `Bearer ${t.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        repo: t.repo.repoId, target: { config: { model: "mock/default", builtins: ["bash"] } }, wait: true,
        items: [
          bash(install),
          bash(install) + bash("test -f src/.cache/temp && echo changed > node_modules/tracked && rm dist/tracked && touch src/keep.log"),
          bash("mv node_modules/tracked node_modules/renamed && echo edited >> node_modules/renamed"),
          bash("echo '*.tmp' > .gitignore && touch debug.log generated.tmp"),
          bash("mkdir -p src/build .cache && echo '!build/' > src/.gitignore && touch src/build/output.js .cache/new"),
          bash("echo '!build/' > src/.gitignore") + bash("rm src/.gitignore && mkdir -p .cache && touch .cache/temp"),
          bash("mkdir -p .cache && mv dist/tracked .cache/moved && echo edited >> .cache/moved && touch .cache/other"),
          // .cache sorts before dist. The source deletion arrives after the first 1,000 puts.
          bash("mkdir -p .cache && touch .cache/f{1..1001} && mv dist/tracked .cache/moved"),
          // The second checkpoint must see the committed negation despite an empty live listing.
          bash("echo '!build/' > src/.gitignore") + bash("mkdir -p .cache && touch .cache/new"),
        ],
      }),
    });
    const result = await response.json() as { items: Array<{
      status: string; headCommit: string; forkCommit: string; filesChanged: string[]; filesChangedCount: number; diffStat: { totalFiles: number };
    }> };
    assert.equal(response.status, 200, JSON.stringify(result));
    const [empty, mixed, moved, updated, nested, removed, intoCache, lateDelete, inherited] = result.items;
    assert.equal(empty!.status, "completed", JSON.stringify(empty));
    assert.ok(empty!.forkCommit);
    assert.equal(empty!.headCommit, empty!.forkCommit);
    assert.equal(empty!.filesChangedCount, 0);
    assert.equal(mixed!.status, "completed", JSON.stringify(mixed));
    assert.equal(mixed!.filesChangedCount, 3, JSON.stringify(mixed));
    assert.equal(mixed!.diffStat.totalFiles, 3);
    assert.equal(moved!.status, "completed", JSON.stringify(moved));
    assert.equal(moved!.filesChangedCount, 2);
    assert.equal(moved!.diffStat.totalFiles, 2, "the item diff contains both sides of the rename");
    assert.equal(updated!.status, "completed", JSON.stringify(updated));
    assert.deepEqual(updated!.filesChanged.sort(), [".gitignore", "debug.log", "generated.tmp"]);
    assert.equal(nested!.status, "completed", JSON.stringify(nested));
    assert.deepEqual(nested!.filesChanged.sort(), ["src/.gitignore", "src/build/output.js"]);
    assert.equal(nested!.diffStat.totalFiles, 3, "the nested negation also protects .cache/new");
    assert.equal(removed!.status, "completed", JSON.stringify(removed));
    assert.equal(removed!.filesChangedCount, 2, "deleting a tracked ignore file protects the whole step");
    for (const [item, count] of [[intoCache, 3], [lateDelete, 1003], [inherited, 2]] as const) {
      assert.equal(item!.status, "completed", JSON.stringify(item));
      assert.equal(item!.filesChangedCount, count, JSON.stringify(item));
      assert.equal(item!.diffStat.totalFiles, count, "the diff must include the retained files");
    }
    const { vmId } = await t.boot();
    const normal = await t.exec(vmId, "touch node_modules/new");
    assert.deepEqual(normal.commit.filesChanged, ["node_modules/new"]);
    await t.stop(vmId);
    await t.camel.close();
  });

  it("a file-tool write after the collect wins over the checkpoint, live and after a fresh mount", async () => {
    const t = await setup("cf-stale-checkpoint");
    const { vmId } = await t.boot();
    // The command writes A; its checkpoint is held after the collect, and the file tool writes B meanwhile.
    await t.hook("before_commit", 2500);
    const running = t.exec(vmId, "echo A > p.txt");
    await sleep(1000);
    await t.camel.repos.write(t.repo.repoId, { holder: t.holder, message: "file tool", puts: [{ path: "p.txt", content: "B\n" }] });
    const done = await running;
    assert.equal(done.exitCode, 0);
    assert.equal(done.commit.error, undefined, JSON.stringify(done.commit));
    assert.equal(await t.read("p.txt"), "B\n", "the checkpoint published the older bytes");
    assert.equal((await t.exec(vmId, "cat p.txt")).stdout, "B\n");
    await t.stop(vmId);
    const next = await t.boot();
    assert.equal((await t.exec(next.vmId, "cat p.txt")).stdout, "B\n");
    await t.camel.close();
  });

  it("a VM lost while a finished command's changes are collected keeps its result and VM time, and the command runs once", async () => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-lost-after-exec", initialCreditsUsd: 50 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "lost-after-exec-repo" });
    const agent = await camel.agents.upsert("cf-lost-after-exec", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    const marker = join(tempDir, `dispatches-${Date.now()}.log`);
    writeFileSync(marker, "");
    chmodSync(marker, 0o666);
    await testPost(`/_test/checkpoint-hook/${encodeURIComponent(repo.lineage)}`, { at: "after_first_chunk", ms: 6000 });
    // 1,100 files: more than one chunk (1,000 puts), so the Worker comes back for a second one.
    const run = agent.run(`Many [CALL:bash ${JSON.stringify({
      command: `echo run >> ${marker}; mkdir -p many && for i in $(seq 1 1100); do echo $i > many/f$i.txt; done; echo made`,
    })}]`);
    // During the hold: the session goes away, as when the container restarts.
    let vmId = "";
    for (const deadline = Date.now() + 10_000; !vmId; await sleep(100)) {
      vmId = (await adminVms(repo.lineage)).find((v) => v.state === "running")?.vmId ?? "";
      assert.ok(Date.now() < deadline, "no running vm");
    }
    await sleep(3000);
    const unmount = await fetch(`${containerUrl}/unmount`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Camelfs-Daemon-Token": DAEMON_TOKEN, "X-Camel-Vm-Id": vmId },
      body: JSON.stringify({ vmId }),
    });
    assert.equal(unmount.status, 200);
    const r = await run;
    assert.equal(r.status, "completed");
    assert.match(r.text, /made/, "the command's output is kept");
    assert.match(r.text, /sandbox was lost/);
    assert.equal(readFileSync(marker, "utf8"), "run\n", "the command ran more than once");
    assert.ok(r.usage.vmMs > 0, "the command's VM time was charged");
    await camel.close();
  });

  it("a commit whose ack never reached the daemon still lets a later delete reach the repo", async () => {
    const t = await setup("cf-missed-ack");
    const { vmId } = await t.boot();
    await t.hook("drop_ack");
    assert.deepEqual((await t.exec(vmId, "echo n > new.txt")).commit.filesChanged, ["new.txt"]);
    const removed = await t.exec(vmId, "rm new.txt");
    assert.deepEqual(removed.commit.filesChanged, ["new.txt"], JSON.stringify(removed.commit));
    await t.stop(vmId);
    const next = await t.boot();
    assert.match((await t.exec(next.vmId, "ls new.txt; echo rc=$?")).stdout, /rc=[1-9]/, "the deleted file came back");
    await assert.rejects(t.read("new.txt"), /not.found|404/i);
    await t.camel.close();
  });

  it("a delta of many chunks with daemon-held blobs in several of them commits every file intact", async () => {
    const t = await setup("cf-pipelined-chunks");
    const { vmId } = await t.boot();
    // 2,400 small files (three chunks of at most 1,000 puts) and five 1.5 MB files (daemon-held blobs, >= 1 MiB) whose
    // paths sort into different chunks: the Worker collects the next chunk while it stages one, and copies blobs two
    // at a time.
    const made = await t.exec(vmId, [
      "for d in a m z; do mkdir -p $d; for i in $(seq 1 800); do echo $d$i > $d/f$i.txt; done; done",
      "for p in a/big0 a/big1 m/big2 z/big3 z/big4; do head -c 1572864 /dev/urandom > $p.bin; done",
      "sha256sum a/big0.bin a/big1.bin m/big2.bin z/big3.bin z/big4.bin a/f7.txt m/f800.txt z/f150.txt",
    ].join(" && "));
    assert.equal(made.exitCode, 0, made.stderr);
    assert.equal(made.commit.error, undefined, JSON.stringify(made.commit));
    assert.equal(made.commit.filesChanged.length, 2405);
    const timing = (made.commit as { timing?: Record<string, number> }).timing;
    assert.ok(timing && timing.chunks! >= 3 && timing.files === 2405 && timing.blobs === 5, JSON.stringify(timing));
    assert.ok(timing.daemonCollectMs! >= 0 && timing.totalMs! >= timing.stageMs!, JSON.stringify(timing));
    await t.stop(vmId);
    const next = await t.boot();
    const check = await t.exec(next.vmId, `printf '%s\\n' '${made.stdout.trim()}' | sha256sum -c --quiet`);
    assert.equal(check.exitCode, 0, `${check.stdout}\n${check.stderr}`);
    await t.camel.close();
  });

  it("an uploaded blob written while the holder's VM is live reaches it by hash, and a fresh mount reads it", async () => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-blob-live", initialCreditsUsd: 50 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "cf-blob-live-repo" });
    const lineage = encodeURIComponent(repo.lineage);
    const holder = "cf-blob-live-holder";
    const boot = () => testPost<{ vmId: string }>(`/_test/boot-vm/${lineage}`, { holder, ref: "refs/heads/main" });
    const exec = (vmId: string, command: string) => testPost<Exec>(`/_test/exec-vm/${lineage}/${encodeURIComponent(vmId)}`, { command });
    const { vmId } = await boot();
    // 20 MiB: over the chunk-index size (16 MiB), so the fresh mount below reads it in verified ranges.
    const data = randomBytes(20 * 1024 * 1024);
    const hash = createHash("sha256").update(`blob ${data.byteLength}\0`).update(data).digest("hex");
    const sha = createHash("sha256").update(data).digest("hex");
    const up = await fetch(`${workerUrl}/v2/repos/${repo.repoId}/blobs/${hash}`, { method: "PUT", headers: { authorization: `Bearer ${apiKey}` }, body: data });
    assert.equal(up.status, 201, await up.clone().text());
    const write = await fetch(`${workerUrl}/v2/repos/${repo.repoId}/write`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ holder, message: "seed", puts: [{ path: "seed/data.bin", blob: hash }] }),
    });
    assert.equal(write.status, 200, await write.clone().text());
    const live = await exec(vmId, "sha256sum seed/data.bin");
    assert.equal(live.stdout.split(" ")[0], sha, `live: ${live.stdout} ${live.stderr}`);
    // The next checkpoint must not commit the file again (or differently).
    const touched = await exec(vmId, "echo x > other.txt");
    assert.deepEqual(touched.commit.filesChanged, ["other.txt"], JSON.stringify(touched.commit));
    await testPost(`/_test/stop-vm/${lineage}/${encodeURIComponent(vmId)}`, {});
    const next = await boot();
    const fresh = await exec(next.vmId, "sha256sum seed/data.bin");
    assert.equal(fresh.stdout.split(" ")[0], sha, `fresh mount: ${fresh.stdout} ${fresh.stderr}`);
    await camel.close();
  });

  it("refuses a write that would give a file a descendant and keeps the head", async () => {
    const t = await setup("cf-invalid-tree");
    await t.camel.repos.write(t.repo.repoId, { message: "file", puts: [{ path: "a.txt", content: "a\n" }] });
    const before = (await t.camel.repos.history(t.repo.repoId, { limit: 1 })).commits[0]!.commit;
    await assert.rejects(
      t.camel.repos.write(t.repo.repoId, { message: "child of a file", puts: [{ path: "a.txt/b.txt", content: "b\n" }] }),
      (err: Error & { code?: string }) => err.code === "invalid_tree" && /inside "a\.txt", which is a file/.test(err.message),
    );
    assert.equal((await t.camel.repos.history(t.repo.repoId, { limit: 1 })).commits[0]!.commit, before);
    assert.equal(await t.read("a.txt"), "a\n");
    // A fresh mount of the head works.
    const { vmId } = await t.boot();
    assert.equal((await t.exec(vmId, "cat a.txt")).stdout, "a\n");
    await t.camel.close();
  });
});
