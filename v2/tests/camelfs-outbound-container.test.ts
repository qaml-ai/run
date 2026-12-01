import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const image = process.env.CAMELFS_TEST_CONTAINER_IMAGE;
const blobHash = (content: string) => createHash("sha256").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");

// Explicitly opt into Docker. Use a locally built Dockerfile.cf-container image;
// normal TS suites neither start Docker nor download a container image.
test("V2-L4: real container curl is intercepted into its own durable lineage", {
  skip: image ? false : "set CAMELFS_TEST_CONTAINER_IMAGE to a local Dockerfile.cf-container image",
  timeout: 120_000,
}, async (t) => {
  execFileSync("docker", ["image", "inspect", image!], { stdio: "pipe" });
  const dir = mkdtempSync(join(tmpdir(), "camelfs-real-outbound-"));
  let worker: Miniflare | undefined;
  let stopContainers: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stopContainers?.();
    } finally {
      try {
        await worker?.dispose();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const config = join(dir, "wrangler.json");
  const output = join(dir, "worker");
  writeFileSync(config, JSON.stringify({
    name: "camelfs-real-outbound-test",
    main: fileURLToPath(new URL("./fixtures/camelfs-outbound-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-24",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
  }));
  execFileSync(process.execPath, [
    join(ROOT, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--config", config, "--outdir", output,
  ], {
    cwd: ROOT,
    env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_SEND_METRICS: "false" },
    stdio: "pipe",
  });
  const runtime = worker = new Miniflare({
    workers: [{
      config: {
        name: "camelfs-real-outbound-test",
        compatibilityDate: "2026-03-24",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: {
          mainModule: "camelfs-outbound-worker.js",
          modules: {
            "camelfs-outbound-worker.js": {
              type: "esm", contents: readFileSync(join(output, "camelfs-outbound-worker.js"), "utf8"),
            },
          },
        },
        exports: {
          CamelfsBlobGateway: { type: "worker" },
          TenantDO: { type: "durable-object", storage: "sqlite" },
          CamelfsLineageDO: { type: "durable-object", storage: "sqlite" },
          CamelfsContainerDO: {
            type: "durable-object", storage: "sqlite",
            container: { images: [{ name: "camelfs", image: image! }] },
          },
        },
        env: {
          CAMELFS_BACKEND: { type: "text", value: "cloudflare" },
          ALLOW_MOCK_MODELS: { type: "text", value: "1" },
          VAULT_SECRET: { type: "text", value: "fixture-vault" },
          CAMELFS_BUCKET: { type: "r2", name: "camelfs-real-outbound" },
          TENANT_DO: { type: "durable-object", worker: "camelfs-real-outbound-test", exportName: "TenantDO" },
          CAMELFS_LINEAGE_DO: { type: "durable-object", worker: "camelfs-real-outbound-test", exportName: "CamelfsLineageDO" },
          CAMELFS_CONTAINER_DO: { type: "durable-object", worker: "camelfs-real-outbound-test", exportName: "CamelfsContainerDO" },
        },
      },
    }],
    containerEngine: {
      localDocker: {
        socketPath: process.env.CAMELFS_TEST_DOCKER_SOCKET ?? "unix:///var/run/docker.sock",
        ...(process.env.CAMELFS_TEST_EGRESS_IMAGE ? { containerEgressInterceptorImage: process.env.CAMELFS_TEST_EGRESS_IMAGE } : {}),
      },
    },
    telemetry: { enabled: false },
  });
  const call = async <T = { exitCode: number; stdout: string; stderr: string }>(lineage: string, action: string, body = {}) => {
    const res = await runtime.dispatchFetch(`http://fixture.test/_fixture/${lineage}/${action}`, {
      method: "POST", body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json() as Promise<T>;
  };
  // Stop through the production owner-driven path even if an assertion fails.
  stopContainers = async () => {
    for (const lineage of ["alice", "bob"]) await call(lineage, "stop").catch(() => {});
  };
  for (const lineage of ["alice", "bob"]) await call(lineage, "seed");
  const curl = async (lineage: string, hash: string, spoofLineage?: string) => {
    const result = await call(lineage, "curl", { hash, spoofLineage });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const aliceHash = blobHash("alice-private"), bobHash = blobHash("bob-private");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200");
  const upgraded = await call<{ tokenChanged: boolean; protocol: number }>("alice", "upgrade");
  assert.deepEqual(upgraded, { tokenChanged: true, protocol: 3 }, "warm legacy containers are replaced and authenticated");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200", "warm upgrade reinstalls the outbound interceptor");
  assert.equal(await curl("bob", bobHash), "bob-private\n200");
  assert.equal(await curl("alice", bobHash), "\n404");
  assert.equal(await curl("bob", aliceHash), "\n404");
  assert.equal(await curl("alice", bobHash, "bob"), "\n404", "tenant headers cannot replace the platform identity");
  assert.equal(await curl("alice", "f".repeat(64)), "\n404");
  await call("alice", "stop");
  assert.equal(await curl("alice", aliceHash), "alice-private\n200", "interception is reinstalled after container restart");
});
