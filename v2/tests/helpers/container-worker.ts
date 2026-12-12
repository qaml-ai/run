import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalCamelfsHarness } from "./local-camelfs.ts";
import { startTestWorker } from "./test-worker.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export function buildLocalContainers(tempDir: string, controlToken: string, workerUrl: () => string) {
  const binaryPath = join(tempDir, "camelfs-cf-containerd");
  execFileSync("go", ["build", "-o", binaryPath, "./cmd/camelfs-cf-containerd"], {
    cwd: join(ROOT, "camelfsd"),
    stdio: "pipe",
  });
  return startLocalCamelfsHarness({
    binaryPath,
    dataDir: tempDir,
    controlToken,
    readBlob: (vmId, hash) => fetch(`${workerUrl()}/_test/container-blobs/${encodeURIComponent(vmId)}/${hash}`),
  });
}

export function startContainerWorker(tempDir: string, options: {
  config: string;
  name: string;
  bucket: string;
  compatibility_date?: string;
  codemode?: boolean;
  vars: Record<string, string>;
}) {
  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(tempDir, options.config);
  const bindings: { name?: string }[] = base.durable_objects?.bindings ?? [];
  const sandbox = { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" };
  const local = options.codemode
    ? bindings.map(b => b.name === sandbox.name ? sandbox : b)
    : bindings.filter(b => b.name !== sandbox.name);
  writeFileSync(config, JSON.stringify({
    ...base,
    name: options.name,
    ...(options.compatibility_date && { compatibility_date: options.compatibility_date }),
    main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
    vars: options.vars,
    r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: options.bucket }],
    durable_objects: {
      bindings: [
        ...local,
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"] },
      ...(options.codemode ? [{ tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] }] : []),
    ],
  }, null, 2));
  return startTestWorker({
    config,
    dev: { persist: join(tempDir, "wrangler-state"), server: { hostname: "127.0.0.1" }, logLevel: "none" },
  });
}
