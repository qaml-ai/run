/**
 * A command waiting for its sandbox environment's build wakes when the build ends (CamelfsContainerDO.environmentAwait),
 * not on a backoff poll: on the pilot (2026-12-03) the poll's 1-2-4-5 s steps added 2-4 s between "environment ready"
 * and the VM boot. Runs readySandboxEnvironment in workerd against a holder whose build is a flag the test flips.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NAME = "env-await-test";
const dir = mkdtempSync(join(tmpdir(), "env-await-"));
let mf: Miniflare;

before(() => {
  const config = join(dir, "wrangler.json");
  const output = join(dir, "worker");
  writeFileSync(config, JSON.stringify({
    name: NAME,
    main: fileURLToPath(new URL("./fixtures/env-await-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat"],
  }));
  execFileSync(process.execPath, [
    join(ROOT, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--config", config, "--outdir", output,
  ], { cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_SEND_METRICS: "false" }, stdio: "pipe" });
  mf = new Miniflare({
    workers: [{
      config: {
        name: NAME,
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "env-await-worker.js",
          modules: { "env-await-worker.js": { type: "esm", contents: readFileSync(join(output, "env-await-worker.js"), "utf8") } },
        },
        exports: { HolderDO: { type: "durable-object", storage: "sqlite" } },
        env: { CAMELFS_CONTAINER_DO: { type: "durable-object", worker: NAME, exportName: "HolderDO" } },
      },
    }],
    telemetry: { enabled: false },
  } as unknown as ConstructorParameters<typeof Miniflare>[0]);
});

after(async () => {
  await mf?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

type Answer = { ready?: { envKey: string; snapshotId: string }; error?: string; at: number; ms: number };

test("a waiting command wakes as soon as its environment is ready", { timeout: 60_000 }, async () => {
  const waiting = mf.dispatchFetch("http://holder.test/await").then((r) => r.json() as Promise<Answer>);
  // Past the old poll's first two steps (1 s, then 2 s), so a backoff poll would answer about 3 s in.
  await new Promise((r) => setTimeout(r, 1_500));
  const finished = await (await mf.dispatchFetch("http://holder.test/finish?state=ready")).json() as { at: number };
  const answer = await waiting;
  assert.equal(answer.ready?.snapshotId, "snap-1", JSON.stringify(answer));
  assert.ok(answer.at - finished.at < 500, `woke ${answer.at - finished.at} ms after the build ended`);
});

test("a build that is still pending when the wait runs out answers environment_pending at the deadline", { timeout: 60_000 }, async () => {
  const answer = await (await mf.dispatchFetch("http://holder.test/await?waitMs=1200&holder=2")).json() as Answer;
  assert.match(answer.error ?? "", /still being built/);
  assert.ok(answer.ms >= 1_100 && answer.ms < 3_000, `answered after ${answer.ms} ms`);
});
