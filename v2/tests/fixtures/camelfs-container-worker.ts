import app, {
  AgentDO as RuntimeAgentDO,
  CamelfsLineageDO as RuntimeCamelfsLineageDO,
  type CamelfsContainerDO,
} from "../../worker/src/index.ts";
import type { AgentConfig, Env } from "../../worker/src/types.ts";
import { extractApiError } from "../../worker/src/types.ts";
import type { NetworkPolicy } from "../../worker/src/lib/network-policy.ts";
import { getAgentStub } from "../../worker/src/agent-do.ts";
import { createCodemodeFsGlobals } from "../../worker/src/pi/tool-guards.ts";

export * from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";

/** The runtime AgentDO plus test-only hooks for alarm jobs, isolate reset (`ctx.abort`), and alarm wake. */
export class AgentDO extends RuntimeAgentDO {
  async testAlarmJobs(): Promise<Array<{ id: string; fn: string; time: number; payload: string | null }>> {
    try {
      return this.ctx.storage.sql
        .exec<{ id: string; fn: string; time: number; payload: string | null }>("SELECT id, fn, time, payload FROM camelrun_alarm_jobs")
        .toArray();
    } catch {
      return [];
    }
  }

  testReset(): void {
    this.ctx.abort("test agent isolate reset");
  }

  testWake(): void {
    this.ctx.waitUntil(this.alarm());
  }

  testSetRunVerification(runId: string, verification: unknown): void {
    this.ctx.storage.sql.exec(
      "UPDATE runs SET verification_json = ?1 WHERE id = ?2",
      verification === null ? null : JSON.stringify(verification),
      runId,
    );
  }
}

/** The runtime CamelfsLineageDO plus a test-only isolate reset (`ctx.abort`) to simulate full Worker deploys. */
export class CamelfsLineageDO extends RuntimeCamelfsLineageDO {
  protected override async vmDaemon<T>(vmId: string, path: string, payload: unknown): Promise<T> {
    // DirListEntries can return success with no entries if a file disappears during the walk.
    if (path === "/list_files" && (this.env as Env & { TEST_EMPTY_LIST?: string }).TEST_EMPTY_LIST === "1") {
      return { entries: [] } as T;
    }
    return super.vmDaemon<T>(vmId, path, payload);
  }

  testReset(): void {
    this.ctx.abort("test lineage isolate reset");
  }
}

/** Test-only hooks into the container and lineage DOs; the production Worker has none of these routes. */
export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const blob = /^\/_test\/container-blobs\/([^/]+)\/([a-f0-9]{64})$/.exec(url.pathname);
    if (blob) {
      const namespace = env.CAMELFS_CONTAINER_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(blob[1]!)));
      return (stub as unknown as CamelfsContainerDO).readBlob(blob[2]!);
    }
    // An agent's alarm jobs (keep-resident).
    const jobs = /^\/_test\/agent-alarm-jobs\/([^/]+)$/.exec(url.pathname);
    if (jobs) {
      const stub = getAgentStub(env, decodeURIComponent(jobs[1]!)) as unknown as AgentDO;
      return Response.json(await stub.testAlarmJobs());
    }
    // Resets an AgentDO isolate (`ctx.abort`) to simulate a deploy/eviction mid-run.
    const agentReset = /^\/_test\/agent-reset\/([^/]+)$/.exec(url.pathname);
    if (agentReset && request.method === "POST") {
      const stub = getAgentStub(env, decodeURIComponent(agentReset[1]!)) as unknown as AgentDO;
      try {
        await stub.testReset();
      } catch {
        // ctx.abort() terminates the DO isolate and rejects the RPC; expected.
      }
      return Response.json({ ok: true });
    }
    // Triggers an AgentDO alarm immediately (for tests simulating alarm wakeup after a restart).
    const agentWake = /^\/_test\/agent-wake\/([^/]+)$/.exec(url.pathname);
    if (agentWake && request.method === "POST") {
      const stub = getAgentStub(env, decodeURIComponent(agentWake[1]!)) as unknown as AgentDO;
      await stub.testWake();
      return Response.json({ ok: true });
    }
    // Overwrites verification_json on a run row (for tests exercising recovery with a pre-recorded result).
    const agentSetVerify = /^\/_test\/agent-set-verification\/([^/]+)$/.exec(url.pathname);
    if (agentSetVerify && request.method === "POST") {
      const stub = getAgentStub(env, decodeURIComponent(agentSetVerify[1]!)) as unknown as AgentDO;
      const body = (await request.json()) as { runId: string; verification: unknown };
      await stub.testSetRunVerification(body.runId, body.verification);
      return Response.json({ ok: true });
    }
    // Resets a CamelfsLineageDO isolate (`ctx.abort`) alongside AgentDO to simulate a full Worker deploy.
    const lineageReset = /^\/_test\/lineage-reset\/([^/]+)$/.exec(url.pathname);
    if (lineageReset && request.method === "POST") {
      const namespace = env.CAMELFS_LINEAGE_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(lineageReset[1]!))) as unknown as CamelfsLineageDO;
      try {
        await stub.testReset();
      } catch {
        // ctx.abort() terminates the DO isolate and rejects the RPC; expected.
      }
      return Response.json({ ok: true });
    }
    // Binds a container (by its key) to a VM id, as a boot's /mount does: proves a container serves one VM only.
    const init = /^\/_test\/container-init\/([^/]+)$/.exec(url.pathname);
    if (init && request.method === "POST") {
      const namespace = env.CAMELFS_CONTAINER_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(init[1]!)));
      const { vmId, network } = (await request.json()) as { vmId: string; network?: NetworkPolicy };
      try {
        await (stub as unknown as CamelfsContainerDO).initializeLineage(vmId, network ?? null);
        return Response.json({ ok: true });
      } catch (err) {
        const e = extractApiError(err);
        return Response.json({ error: { code: e?.code ?? "error", message: String(err) } }, { status: e?.status ?? 500 });
      }
    }
    // Stops a VM now (what the idle reaper does).
    const stop = /^\/_test\/stop-vm\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (stop && request.method === "POST") {
      const namespace = env.CAMELFS_LINEAGE_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(stop[1]!)));
      return Response.json(await (stub as unknown as CamelfsLineageDO).stopVm(decodeURIComponent(stop[2]!)));
    }
    // Boots or reuses a VM through the lineage DO itself (as CamelFsClient.ensureVm does on this backend), with an
    // optional network policy, so a test sees what the lineage decides before any daemon call.
    const boot = /^\/_test\/boot-vm\/([^/]+)$/.exec(url.pathname);
    if (boot && request.method === "POST") {
      const namespace = env.CAMELFS_LINEAGE_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(boot[1]!)));
      const body = (await request.json()) as { holder: string; ref: string; idleTimeoutS?: number; network?: NetworkPolicy; access?: { readOnly?: boolean; readOnlyPaths?: string[] } };
      return asJson(() => (stub as unknown as CamelfsLineageDO).bootOrReuseVm({ lineage: decodeURIComponent(boot[1]!), ...body }));
    }
    // One command on a VM with the caller's network key (what a bash tool call sends).
    const exec = /^\/_test\/exec-vm\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (exec && request.method === "POST") {
      const namespace = env.CAMELFS_LINEAGE_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(exec[1]!)));
      const body = (await request.json()) as { command: string; networkKey?: string; accessKey?: string; execId?: string };
      return asJson(() => (stub as unknown as CamelfsLineageDO).execVm(decodeURIComponent(exec[2]!), { execId: `t${Date.now()}`, ...body }));
    }
    // Holds a lineage's next checkpoint at a step, or drops its next delta ack (CAMELFS_TEST_HOOKS=true only).
    const hook = /^\/_test\/checkpoint-hook\/([^/]+)$/.exec(url.pathname);
    if (hook && request.method === "POST") {
      const namespace = env.CAMELFS_LINEAGE_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(hook[1]!)));
      const { at, ms } = (await request.json()) as { at: "after_first_chunk" | "before_commit" | "drop_ack"; ms?: number };
      return asJson(async () => {
        await (stub as unknown as CamelfsLineageDO).setTestHook(at, ms);
        return { ok: true };
      });
    }
    // A codemode script's `await fs.writeFile(path, content)` as the agent (the global its codemode tool exposes).
    const codemodeWrite = /^\/_test\/codemode-write\/([^/]+)$/.exec(url.pathname);
    if (codemodeWrite && request.method === "POST") {
      const stub = getAgentStub(env, decodeURIComponent(codemodeWrite[1]!));
      const { path, content } = (await request.json()) as { path: string; content: string };
      return asJson(async () => {
        const cfg = await stub.getState();
        const writeFile = createCodemodeFsGlobals({
          env,
          getConfig: () => cfg as unknown as AgentConfig,
          ensureAgentRepository: () => stub.ensureAgentRepository(),
          onFilesChanged() {},
          async onRepoCommit() {},
        }).find((g) => g.name === "fs.writeFile")!;
        return writeFile.execute([path, content], {} as never, {} as never);
      });
    }
    return app.fetch(request, env, ctx);
  },
};

async function asJson(fn: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await fn());
  } catch (err) {
    // An ApiError thrown in a DO arrives here through RPC; extractApiError recovers its status and code.
    const e = extractApiError(err);
    return Response.json({ error: { code: e?.code ?? "error", message: String(err) } }, { status: e?.status ?? 500 });
  }
}

