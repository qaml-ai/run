import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "fixture-r5-compact-camelfs-admin";
const VAULT_SECRET = "fixture-r5-vault-32-bytes-minimum!!";
const DAEMON_TOKEN = "fixture-r5-camelfs-daemon-token-32b";

test("R5 fixes: manual /compact preserves active run maxSteps AND CamelfsLineageDO 413 ErrFileTooLarge does not wedge stop/reap", { timeout: 90_000 }, async (t) => {
  let collectDeltaCalls = 0;
  let unmountCalls = 0;
  let execCalls = 0;

  const mockDaemon = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");

    if (url.pathname === "/mount") {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/exec") {
      execCalls++;
      res.writeHead(200);
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: "created huge file\n",
          stderr: "",
          durationMs: 5,
          truncated: false,
          // The exec's own collect fails as /collect_delta would: the daemon names the error instead of a delta.
          ...(JSON.parse(Buffer.concat(chunks).toString() || "{}").collect
            ? { deltaError: { status: 413, code: "file_too_large", message: 'file "huge.bin" exceeds 33554432 byte limit' } }
            : {}),
        }),
      );
      return;
    }
    if (url.pathname === "/collect_delta") {
      collectDeltaCalls++;
      res.writeHead(413);
      res.end(
        JSON.stringify({
          error: {
            code: "file_too_large",
            message: 'file "huge.bin" exceeds 33554432 byte limit',
          },
        }),
      );
      return;
    }
    if (url.pathname === "/unmount") {
      unmountCalls++;
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/stats") {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: { code: "not_found", message: url.pathname } }));
  });

  await new Promise<void>((resolve) => mockDaemon.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mockDaemon.closeAllConnections();
    mockDaemon.close();
  });
  const daemonUrl = `http://127.0.0.1:${(mockDaemon.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "v2-r5-compact-413-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const chordContextEntry = fileURLToPath(import.meta.resolve("@earendil-works/chord/context"));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(
    wrapperPath,
    `
import app, {
  AgentDO as BaseAgentDO,
  CamelfsContainerDO,
  CamelfsLineageDO as BaseCamelfsLineageDO,
  TenantDO,
  VoiceCallDO,
} from ${JSON.stringify(indexEntry)};
import { BACKGROUND_CONTEXT } from ${JSON.stringify(chordContextEntry)};

export * from ${JSON.stringify(indexEntry)};

export class AgentDO extends BaseAgentDO {
  async inspectMaxTurns(): Promise<{ maxTurns: number | null; activeMaxSteps: number | null }> {
    const engine = (this as any).ensurePiEngine();
    await engine.ensureStarted();
    const conv = await engine.getRootConversation();
    const agentState = conv ? await conv.agent(BACKGROUND_CONTEXT) : null;
    const row = this.ctx.storage.sql
      .exec<{ max_steps: number }>(
        "SELECT max_steps FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL ORDER BY started_at DESC LIMIT 1",
      )
      .toArray()[0];
    return {
      maxTurns: agentState?.maxTurns ?? null,
      activeMaxSteps: row ? row.max_steps : null,
    };
  }
  async simulateRestartConfigCache(): Promise<void> {
    const engine = (this as any).ensurePiEngine();
    engine.lastAppliedAgentConfigFp = null;
  }
}

export class CamelfsLineageDO extends BaseCamelfsLineageDO {
  async expireVmLease(vmId: string): Promise<void> {
    const past = Date.now() - 60_000;
    this.ctx.storage.sql.exec(
      "UPDATE vms SET lease_expires_at = ?, last_active_at = ? WHERE vm_id = ?",
      past,
      past,
      vmId,
    );
  }
  async runAlarm(): Promise<void> {
    await this.alarm();
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_r5/agent/inspect-max-turns") {
      const agentId = url.searchParams.get("agentId")!;
      const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId));
      return Response.json(await stub.inspectMaxTurns());
    }
    if (url.pathname === "/_r5/agent/reset-fp") {
      const agentId = url.searchParams.get("agentId")!;
      const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId));
      await stub.simulateRestartConfigCache();
      return Response.json({ ok: true });
    }
    if (url.pathname === "/_r5/lineage/init") {
      const lineage = url.searchParams.get("lineage")!;
      const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName("tnt_r5"));
      await tenant.initTenant({
        tenantId: "tnt_r5", name: "R5 fixture", keyId: "fixture", keyHash: "fixture", keyPrefix: "test",
      });
      await tenant.configureAbuseIdentity({
        kind: "self_serve", email: "r5@example.com", verified: true, provider: "github",
      });
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      return Response.json(await stub.createLineage({ tenantId: "tnt_r5", lineage }));
    }
    if (url.pathname === "/_r5/lineage/exec") {
      const lineage = url.searchParams.get("lineage")!;
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      try {
        const body = (await request.json()) as { ref: string; holder: string; command: string; timeoutS: number };
        const vm = await stub.bootOrReuseVm({ ref: body.ref, holder: body.holder });
        return Response.json(await stub.execVm(vm.vmId, { command: body.command, timeoutS: body.timeoutS }));
      } catch (err: any) {
        return Response.json(
          { error: { code: err?.code ?? "error", message: err?.message ?? String(err) } },
          { status: err?.status ?? 500 },
        );
      }
    }
    if (url.pathname === "/_r5/lineage/stop") {
      const lineage = url.searchParams.get("lineage")!;
      const vmId = url.searchParams.get("vmId")!;
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      try {
        return Response.json(await stub.stopVm(vmId));
      } catch (err: any) {
        return Response.json(
          { error: { code: err?.code ?? "error", message: err?.message ?? String(err) } },
          { status: err?.status ?? 500 },
        );
      }
    }
    if (url.pathname === "/_r5/lineage/expire-and-reap") {
      const lineage = url.searchParams.get("lineage")!;
      const vmId = url.searchParams.get("vmId")!;
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      await stub.expireVmLease(vmId);
      await stub.runAlarm();
      return Response.json({ vm: await stub.getVm(vmId), vms: await stub.listVms() });
    }
    if (url.pathname === "/_r5/lineage/vms") {
      const lineage = url.searchParams.get("lineage")!;
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      return Response.json({ vms: await stub.listVms() });
    }
    return app.fetch(request, env, ctx);
  },
};
`,
  );

  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...base,
      name: "v2-r5-compact-413-test",
      main: wrapperPath,
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        DEFAULT_MODEL: "mock/default",
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_CONTAINER_URL: daemonUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
      },
      r2_buckets: [
        ...(base.r2_buckets ?? []),
        { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-r5-413-test" },
      ],
      durable_objects: {
        bindings: [
          ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => b.name !== "CODEMODE_SANDBOX"),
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
    }),
  );

  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://r5-test.local";

  await t.test("Fix 5: manual /compact without summary preserves active run maxSteps/maxTurns cap", async () => {
    const tenantRes = await worker.fetch(`${origin}/v2/tenants`, {
      method: "POST",
      headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "r5-compact", initialCreditsUsd: 10 }),
    });
    assert.equal(tenantRes.status, 201);
    const tenant = (await tenantRes.json()) as { apiKey: string };
    const authHeaders = {
      Authorization: `Bearer ${tenant.apiKey}`,
      "Content-Type": "application/json",
    };

    // Create agent with a requiresApproval custom tool so a run can pause in `input_required` with `maxSteps: 2`
    const putAgent = await worker.fetch(`${origin}/v2/agents/compact-cap-bot`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        model: "mock/default",
        builtins: [],
        tools: [
          {
            name: "approve_me",
            description: "Tool requiring human approval",
            requiresApproval: true,
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });
    assert.equal(putAgent.status, 201, await putAgent.clone().text());
    const agent = (await putAgent.json()) as { id: string };

    // Turn 1: seed conversation history
    const run1 = await worker.fetch(`${origin}/v2/agents/compact-cap-bot/runs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "First turn to populate context history.", wait: true }),
    });
    assert.equal(run1.status, 200, await run1.clone().text());

    // Turn 2: start run with explicit maxSteps=2 that pauses on requiresApproval tool (`input_required`)
    const run2 = await worker.fetch(`${origin}/v2/agents/compact-cap-bot/runs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: "[CALL:approve_me({})] Trigger gated tool.",
        maxSteps: 2,
        wait: true,
      }),
    });
    assert.equal(run2.status, 200, await run2.clone().text());
    const run2Json = (await run2.json()) as {
      id: string;
      status: string;
      inputs?: Array<{ id: string; status: string }>;
    };
    assert.equal(run2Json.status, "input_required", JSON.stringify(run2Json));
    const inputId = run2Json.inputs?.[0]?.id;
    assert.ok(inputId, "expected pending approval input");

    // Verify conversation maxTurns is 2
    const beforeCompact = (await (
      await worker.fetch(`${origin}/_r5/agent/inspect-max-turns?agentId=${agent.id}`)
    ).json()) as { maxTurns: number | null; activeMaxSteps: number | null };
    assert.equal(beforeCompact.maxTurns, 2);
    assert.equal(beforeCompact.activeMaxSteps, 2);

    // Clear in-memory config fingerprint cache (simulating DO eviction/hibernation) so syncConversationConfig MUST call conv.configure()
    await worker.fetch(`${origin}/_r5/agent/reset-fp?agentId=${agent.id}`, { method: "POST" });

    // Call manual POST /compact WITHOUT a custom summary while run2 is active!
    const compactRes = await worker.fetch(`${origin}/v2/agents/compact-cap-bot/compact`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(compactRes.status, 409, await compactRes.clone().text());
    const compactErr = (await compactRes.json()) as { error: { code: string } };
    assert.equal(compactErr.error.code, "agent_busy");

    // CRITICAL: maxTurns MUST STILL be 2, NOT cleared to null!
    const afterCompact = (await (
      await worker.fetch(`${origin}/_r5/agent/inspect-max-turns?agentId=${agent.id}`)
    ).json()) as { maxTurns: number | null; activeMaxSteps: number | null };
    assert.equal(
      afterCompact.maxTurns,
      2,
      "manual /compact during an active run must not clear maxTurns to null",
    );

    // Cleanly decline input so run2 finishes, then verify post-run /compact resets maxTurns to null
    const declineRes = await worker.fetch(`${origin}/v2/agents/compact-cap-bot/inputs/${inputId}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ approved: false, wait: true }),
    });
    assert.equal(declineRes.status, 200);
    await worker.fetch(`${origin}/_r5/agent/reset-fp?agentId=${agent.id}`, { method: "POST" });
    const idleCompact = await worker.fetch(`${origin}/v2/agents/compact-cap-bot/compact`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(idleCompact.status, 200);
    const afterIdleCompact = (await (
      await worker.fetch(`${origin}/_r5/agent/inspect-max-turns?agentId=${agent.id}`)
    ).json()) as { maxTurns: number | null; activeMaxSteps: number | null };
    assert.equal(afterIdleCompact.activeMaxSteps, null);
    assert.equal(afterIdleCompact.maxTurns, null);
  });

  await t.test("Fix 7: non-retryable 413 file_too_large surfaces to callers and does not wedge reaper alarm", async () => {
    const lineage = "lin_r5_413_test";
    const initRes = await worker.fetch(`${origin}/_r5/lineage/init?lineage=${lineage}`, { method: "POST" });
    assert.equal(initRes.status, 200);

    // 1. execVm boots VM, runs command, its collect hits 413 (deltaError) -> surfaces `commit.error.code === "file_too_large"` clearly!
    const execRes = await worker.fetch(`${origin}/_r5/lineage/exec?lineage=${lineage}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref: "refs/heads/main",
        holder: "agt_r5_holder",
        command: "dd if=/dev/zero of=huge.bin bs=1M count=40",
        timeoutS: 30,
      }),
    });
    assert.equal(execRes.status, 200, await execRes.clone().text());
    const execOut = (await execRes.json()) as { commit: { changed: boolean; error?: { code: string; message: string } } };
    assert.equal(execOut.commit.changed, false);
    assert.equal(execOut.commit.error?.code, "file_too_large");
    assert.equal(execCalls, 1);

    const vmsAfterExec = (await (
      await worker.fetch(`${origin}/_r5/lineage/vms?lineage=${lineage}`)
    ).json()) as { vms: Array<{ vmId: string; state: string; syncFailures: number }> };
    assert.equal(vmsAfterExec.vms.length, 1);
    const vmId = vmsAfterExec.vms[0]!.vmId;
    assert.equal(vmsAfterExec.vms[0]!.state, "running");

    // 2. Explicit stopVm surfaces HTTP 413 file_too_large directly (NOT 503 final_sync_failed) and does NOT increment syncFailures
    const stopRes = await worker.fetch(
      `${origin}/_r5/lineage/stop?lineage=${lineage}&vmId=${encodeURIComponent(vmId)}`,
      { method: "POST" },
    );
    assert.equal(stopRes.status, 413, await stopRes.clone().text());
    const stopErr = (await stopRes.json()) as { error: { code: string } };
    assert.equal(stopErr.error.code, "file_too_large");

    const vmsAfterStop = (await (
      await worker.fetch(`${origin}/_r5/lineage/vms?lineage=${lineage}`)
    ).json()) as { vms: Array<{ vmId: string; state: string; syncFailures: number }> };
    assert.equal(vmsAfterStop.vms[0]!.syncFailures, 0, "non-retryable 413 must not increment retry counter");

    // 3. Reaper alarm stops the expired VM on the VERY FIRST attempt (zero STOP_SYNC_RETRY_MS wedge!)
    const collectsBeforeReap = collectDeltaCalls;
    const reapRes = await worker.fetch(
      `${origin}/_r5/lineage/expire-and-reap?lineage=${lineage}&vmId=${encodeURIComponent(vmId)}`,
      { method: "POST" },
    );
    assert.equal(reapRes.status, 200, await reapRes.clone().text());
    const reaped = (await reapRes.json()) as {
      vm: { vmId: string; state: string };
      vms: Array<{ vmId: string; state: string; syncFailures: number }>;
    };
    assert.equal(reaped.vm.state, "stopped", "reaper must stop VM cleanly on first 413 instead of retrying");
    assert.equal(reaped.vms[0]!.syncFailures, 0);
    assert.equal(collectDeltaCalls - collectsBeforeReap, 1, "reaper should attempt collect_delta once then tear down");
    assert.equal(unmountCalls, 1, "reaper must unmount the container on teardown");
  });
});
