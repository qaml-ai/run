/**
 * Smoke test of the plain-workerd self-host build (`npm run build:self-host:workerd`, self-host/workerd/build.mjs):
 * the bare `workerd` binary, no wrangler or Miniflare at runtime and no Workflows. Agent deletion runs on the
 * durable_object engine (DURABLE_TASK_ENGINE=durable_object): create an agent, DELETE it (202), read the deletion's
 * status, and see it complete.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CamelRun } from "../sdk/src/index.ts";

const v2 = fileURLToPath(new URL("..", import.meta.url));
const ADMIN = "self-host-workerd-admin";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

test("self-host on plain workerd: agent deletion runs on the durable_object engine", { timeout: 300_000 }, async (t) => {
  const port = await freePort();
  const data = mkdtempSync(join(tmpdir(), "camelrun-workerd-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  execFileSync(process.execPath, ["self-host/workerd/build.mjs"], {
    cwd: v2,
    stdio: ["ignore", "inherit", "inherit"],
    // No egress sidecar: this test starts no container.
    env: { ...process.env, CAMELRUN_PORT: String(port), CAMELRUN_DATA: data, EGRESS_IMAGE: "" },
    timeout: 240_000,
  });

  // The native binary itself (the package's bin/workerd is a Node wrapper, which a kill would leave it running under).
  const workerdModule = createRequire(import.meta.url)("workerd") as string | { default: string };
  const workerdBin = typeof workerdModule === "string" ? workerdModule : workerdModule.default;
  assert.equal(typeof workerdBin, "string", "the workerd package names its binary");
  const logs: string[] = [];
  const child = spawn(workerdBin, ["serve", "camelrun.capnp", "--experimental"], {
    cwd: join(v2, "dist/self-host-workerd"),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "self-host-workerd-vault-32-bytes!!!",
      DEFAULT_MODEL: "mock/default",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
  };
  t.after(stop);
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) assert.fail(`workerd exited ${child.exitCode}:\n${logs.join("").slice(-4000)}`);
    const up = await fetch(`${baseUrl}/healthz`).then((r) => r.ok, () => false);
    if (up) break;
    if (Date.now() > deadline) assert.fail(`workerd did not answer /healthz:\n${logs.join("").slice(-4000)}`);
    await new Promise((r) => setTimeout(r, 250));
  }

  try {
    const health = await fetch(`${baseUrl}/v2/health/deep`, { headers: { "x-admin-key": ADMIN } });
    const report = (await health.json()) as { durableTasks: Record<string, string> };
    assert.equal(report.durableTasks.agent_deletion, "durable_object", JSON.stringify(report.durableTasks));

    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN, name: "workerd-smoke", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, apiKey });
    t.after(() => camel.close());
    const agent = await camel.agents.upsert("workerd-deleted", { model: "mock/default", builtins: [] });
    const run = await agent.run("hello plain workerd");
    assert.equal(run.status, "completed", JSON.stringify(run.error));

    const auth = { authorization: `Bearer ${apiKey}` };
    const del = await fetch(`${baseUrl}/v2/agents/${agent.id}`, { method: "DELETE", headers: auth });
    const accepted = (await del.json()) as { status: string; deletionId: string; statusUrl: string };
    assert.equal(del.status, 202, JSON.stringify(accepted));
    assert.equal(accepted.status, "deleting");
    assert.equal(accepted.deletionId, `delete-agent-${agent.id}`);
    assert.equal(del.headers.get("location"), accepted.statusUrl);

    type Deletion = { status: string; workflowState: string | null; deletedAt: number | null };
    let last: Deletion = { status: accepted.status, workflowState: null, deletedAt: null };
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      const res = await fetch(`${baseUrl}${accepted.statusUrl}`, { headers: auth });
      assert.equal(res.status, 200);
      last = (await res.json()) as Deletion;
      if (last.status !== "deleting") break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(last.status, "deleted", `${JSON.stringify(last)}\n${logs.join("").slice(-4000)}`);
    assert.equal(typeof last.deletedAt, "number");
    assert.equal((await camel.agents.list()).some((a) => a.id === agent.id), false);
    const gone = await fetch(`${baseUrl}/v2/agents/${agent.id}`, { headers: auth });
    assert.equal(gone.status, 404);
  } finally {
    await stop();
  }
});
