import assert from "node:assert/strict";
import { containerHooks } from "./helpers/worker-hooks.ts";
import { after, describe, it } from "node:test";

/**
 * A container start the platform stalls cannot hang a boot, and costs one retry instead of the command
 * (production 2026-12-04, the agent sandbox benchmark):
 * - `sess_28f9af075ee1633ec92aacd2`: the platform's readiness exec never returned while the daemon answered /healthz;
 *   `Promise.all` waited forever, the prestart stayed pending until its orphan alarm destroyed the container 10 minutes
 *   later and that alarm ran out of wall time 15 minutes after that (a 1501 s boot; the session sat `in_progress`).
 * - A texlive second session: port 8080 never ready (120 s), then the failed start's destroy hung 241 s (#1557 bounds
 *   that); the model's own retry of the command booted in 7.7 s. Total 375.8 s.
 */

const hooks = containerHooks();
after(() => hooks.deregister());

const { CamelfsContainerDO, DAEMON_PROTOCOL } = await import("../worker/src/camelfs/container-do.ts");
const { encodeVmId } = await import("../worker/src/camelfs/objects.ts");
const { isStalledContainerStart, startHedged } = await import("../worker/src/camelfs/boot-retry.ts");
const { ApiError } = await import("../worker/src/types.ts");

const never = () => new Promise<never>(() => {});

/** A configurable container DO mock for readiness probe, protocol, port, and CA install tests. */
function makeReadinessContainerDo(opts?: {
  sizes?: boolean;
  exec?: (() => Promise<{ exitCode: Promise<number> }>) | null;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}) {
  const vmId = encodeVmId("lin_stalled_exec");
  const id = { name: vmId, toString: () => "container-id", equals: (other: unknown) => other === id };
  const data = new Map<string, unknown>();
  const storage = {
    async get(key: string) { return data.get(key); },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === "string") data.set(key, value);
      else for (const [k, v] of Object.entries(key)) data.set(k, v);
    },
    async delete(key: string) { return data.delete(key); },
    async setAlarm() {},
    async deleteAlarm() {},
    async getAlarm() { return null; },
  };
  let destroyed = 0;
  const instances: unknown[] = [];
  let execCalls = 0;
  const execFn = opts?.exec === undefined ? () => never() : opts.exec;
  const fetchFn = opts?.fetch ?? (async () => new Response("ok", { headers: { "X-Camelfs-Daemon-Protocol": String(DAEMON_PROTOCOL) } }));
  const container: Record<string, unknown> = {
    running: false,
    start(options: { instance: unknown }) { instances.push(options.instance); this.running = true; },
    monitor: () => never(),
    ...(execFn
      ? {
          exec: () => {
            execCalls++;
            return execFn();
          },
        }
      : {}),
    getTcpPort: () => ({ fetch: fetchFn }),
    interceptOutboundHttp: async () => {},
    interceptAllOutboundHttp: async () => {},
    interceptOutboundHttps: async () => {},
    async destroy() { destroyed++; this.running = false; },
  };
  const ctx = {
    id,
    storage,
    container,
    exports: { CamelfsBlobGateway: () => ({}), CamelfsEgressGateway: () => ({}) },
    waitUntil() {},
  };
  const env = {
    CAMELFS_CONTAINER_DO: { idFromName: (name: string) => (name === vmId ? id : {}) },
    CAMELFS_VM_SIZES: opts?.sizes ? "on" : undefined,
  };
  const dobj = new CamelfsContainerDO(ctx as never, env as never);
  Object.assign(dobj as unknown as Record<string, number>, { readyTimeoutMs: 200, readyWaitSlackMs: 100 });
  return { dobj, vmId, instances, destroyed: () => destroyed, execCalls: () => execCalls, data };
}

const ok = <T>(value: T): PromiseSettledResult<T> => ({ status: "fulfilled", value });
const no = (reason: unknown): PromiseSettledResult<never> => ({ status: "rejected", reason });

describe("camelFS boot: Cloudflare instance options (V2-L91)", () => {
  it("starts with the exact custom resources and refuses to resize a running VM", async () => {
    const { dobj, vmId, instances } = makeReadinessContainerDo({ sizes: true });
    const size = { vcpu: 8, memoryMib: 24576, diskMb: 40000 };
    await assert.rejects(dobj.prestart(vmId, null, null, { ...size, diskMb: 40001 }),
      (err: unknown) => err instanceof ApiError && err.code === "invalid_instance_type");
    const started = await dobj.prestart(vmId, null, null, size);
    assert.equal(started.sizeKey, "custom:8:24576:40000");
    const same = await dobj.initializeLineage(vmId, null, null, { diskMb: 40000, memoryMib: 24576, vcpu: 8 });
    assert.equal(same.sizeKey, started.sizeKey);
    await assert.rejects(dobj.initializeLineage(vmId, null, null, { ...size, diskMb: 39999 }),
      (err: unknown) => err instanceof ApiError && err.code === "vm_instance_type_changed");
    assert.deepEqual(instances, [size]);
  });

  it("keeps unconfigured and named boots on the same instances", async () => {
    for (const size of [null, "standard-4"] as const) {
      const { dobj, vmId, instances } = makeReadinessContainerDo({ sizes: true });
      await dobj.prestart(vmId, null, null, size);
      assert.deepEqual(instances, [size ?? "standard-2"]);
    }
  });
});

describe("camelFS boot: the daemon's start token is rotated", () => {
  // The start token is in the container's start environment, readable inside the container where the platform keeps it
  // (OCI config under /run, /proc/<pid>/environ): the Worker replaces it before any other request (security review C1).
  const proto = { "X-Camelfs-Daemon-Protocol": String(DAEMON_PROTOCOL) };
  it("stores the rotated token and uses it; the start token is sent only to /healthz and /rotate_token", async () => {
    const seen: Array<{ path: string; token: string | null; body?: string }> = [];
    const m = makeReadinessContainerDo({
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        seen.push({ path, token: new Headers(init?.headers).get("X-Camelfs-Daemon-Token"), body: init?.body as string | undefined });
        return new Response(path === "/rotate_token" ? '{"ok":true}' : "ok", { headers: proto });
      },
    });
    await m.dobj.prestart(m.vmId, null, null);
    const rotate = seen.find((r) => r.path === "/rotate_token");
    assert.ok(rotate, "rotation called");
    const start = seen.find((r) => r.path === "/healthz")!.token;
    assert.equal(rotate.token, start, "rotation authenticated with the start token");
    const next = JSON.parse(rotate.body!).token as string;
    assert.ok(next.length >= 32 && next !== start);
    assert.equal(m.data.get("daemon-control-token-v1"), next);
  });
  it("an image without the endpoint (404) keeps its start token; another refusal fails the start", async () => {
    let startToken: string | null = null;
    const old = makeReadinessContainerDo({
      fetch: async (url, init) => {
        const rotate = new URL(url).pathname === "/rotate_token";
        if (!rotate) startToken = new Headers(init?.headers).get("X-Camelfs-Daemon-Token");
        return new Response("x", { status: rotate ? 404 : 200, headers: proto });
      },
    });
    await old.dobj.prestart(old.vmId, null, null);
    assert.ok(startToken);
    assert.equal(old.data.get("daemon-control-token-v1"), startToken);
    const refused = makeReadinessContainerDo({
      fetch: async (url) => new Response("x", { status: new URL(url).pathname === "/rotate_token" ? 401 : 200, headers: proto }),
    });
    await assert.rejects(refused.dobj.prestart(refused.vmId, null, null), (e: { code?: string }) => e.code === "container_start_failed");
    assert.equal(refused.destroyed(), 1);
  });
});

describe("camelFS boot: a stalled container start", () => {
  it("ordinary boot (probe === null) succeeds immediately on authenticated /healthz without calling container.exec", async () => {
    const { dobj, vmId, destroyed, execCalls } = makeReadinessContainerDo({ exec: () => never() });
    const t0 = Date.now();
    const res = await dobj.prestart(vmId, null, null);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1_000, `prestart took ${elapsed} ms despite skipping exec`);
    assert.equal(res.coldStarted, true);
    assert.equal(res.execReadyMs, 0);
    assert.equal(execCalls(), 0, "container.exec must not run when probe === null");
    assert.equal(destroyed(), 0);
  });

  it("probe !== null (limited egress CA install) still runs readyExec and fails (504 container_port_timeout) if exec stalls", async () => {
    const { dobj, vmId, destroyed, execCalls } = makeReadinessContainerDo({ exec: () => never() });
    const t0 = Date.now();
    await assert.rejects(dobj.prestart(vmId, { allowedHosts: ["example.com"] }, null), (err: { code?: string; message?: string }) =>
      err.code === "container_port_timeout" && /readiness exec never returned, \/healthz answered/.test(err.message ?? ""));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2_000, `prestart took ${elapsed} ms: the stalled exec held it`);
    assert.equal(execCalls(), 1, "CA install probe must run when probe !== null");
    assert.equal(destroyed(), 1, "the container that never became ready is destroyed");
  });

  it("fails cleanly on wrong daemon protocol, unavailable port, or CA install failures", async () => {
    const badProto = makeReadinessContainerDo({
      fetch: async () => new Response("ok", { headers: { "X-Camelfs-Daemon-Protocol": String(DAEMON_PROTOCOL - 1) } }),
    });
    await assert.rejects(
      badProto.dobj.prestart(badProto.vmId, null, null),
      (err: { status?: number; code?: string }) => err.status === 502 && err.code === "daemon_protocol_mismatch",
    );
    assert.equal(badProto.destroyed(), 1);

    const noPort = makeReadinessContainerDo({
      fetch: async () => { throw new Error("connection refused"); },
    });
    await assert.rejects(
      noPort.dobj.prestart(noPort.vmId, null, null),
      (err: { status?: number; code?: string }) => err.status === 504 && err.code === "container_port_timeout",
    );
    assert.equal(noPort.destroyed(), 1);

    const caFailed = makeReadinessContainerDo({
      exec: async () => ({ exitCode: Promise.resolve(1) }),
    });
    await assert.rejects(
      caFailed.dobj.prestart(caFailed.vmId, { allowedHosts: ["example.com"] }, null),
      (err: { status?: number; code?: string }) => err.status === 502 && err.code === "egress_ca_unavailable",
    );
    assert.equal(caFailed.destroyed(), 1);

    const caMissingExec = makeReadinessContainerDo({ exec: null });
    await assert.rejects(
      caMissingExec.dobj.prestart(caMissingExec.vmId, { allowedHosts: ["example.com"] }, null),
      (err: { status?: number; code?: string }) => err.status === 502 && err.code === "egress_ca_unavailable",
    );
    assert.equal(caMissingExec.destroyed(), 1);

    const caHealthy = makeReadinessContainerDo({
      exec: async () => ({ exitCode: Promise.resolve(0) }),
    });
    const okLimited = await caHealthy.dobj.prestart(caHealthy.vmId, { allowedHosts: ["example.com"] }, null);
    assert.equal(okLimited.coldStarted, true);
    assert.equal(caHealthy.execCalls(), 1);
    assert.equal(caHealthy.destroyed(), 0);
  });

  it("recognises the stalls production saw, across the RPC (message only) and as ApiErrors", () => {
    for (const err of [
      new Error("camelfs-cf-containerd port 8080 not ready after execReady=0ms: The operation was aborted due to timeout"),
      new Error("camelfs-cf-containerd not ready within 125000 ms: the platform's readiness exec never returned, /healthz answered"),
      new Error("internal error; reference = oknkiju400tpjtlfi329pdpn"),
      new Error("Network connection lost."),
      new ApiError(504, "container_start_timeout", "The workspace container did not start within 165000 ms"),
      new ApiError(504, "container_port_timeout", "x"),
    ]) assert.equal(isStalledContainerStart(err), true, String(err));
    for (const err of [
      new ApiError(502, "daemon_protocol_mismatch", "camelfs-cf-containerd answered protocol 7; this Worker needs 8"),
      new ApiError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network"),
      new ApiError(429, "abuse_vm_limit", "too many VMs"),
      new Error("Cloudflare container failed to start: snapshot not found"),
    ]) assert.equal(isStalledContainerStart(err), false, String(err));
  });

  type Outcome = [PromiseSettledResult<string>, PromiseSettledResult<string>];
  /** Runs startHedged over scripted attempts: each answers `outcome` after `ms`. Returns what started and was discarded. */
  async function hedged(script: Array<{ ms: number; outcome: Outcome }>, hedgeAfterMs = 50) {
    let n = 0;
    const log: string[] = [];
    const r = await startHedged(
      () => `vm_${n}`,
      async (vmId) => {
        const step = script[n++]!;
        log.push(`start ${vmId}`);
        await new Promise((res) => setTimeout(res, step.ms));
        return step.outcome;
      },
      async (a, why) => { log.push(`discard ${a.vmId} ${why}`); },
      hedgeAfterMs,
    );
    return { r, log, attempts: n };
  }
  const stall = (): Outcome => [ok("admitted"), no(new Error("camelfs-cf-containerd port 8080 not ready after execReady=0ms"))];
  const ready = (): Outcome => [ok("admitted"), ok("ready")];

  it("starts once more on a new VM id after an early stall, discarding the stalled attempt first", async () => {
    const { r, log } = await hedged([{ ms: 0, outcome: [ok("admitted"), no(new Error("internal error; reference = abc"))] }, { ms: 0, outcome: ready() }]);
    assert.deepEqual(log, ["start vm_0", "discard vm_0 stalled", "start vm_1"]);
    assert.equal(r.vmId, "vm_1");
    assert.equal(r.retried, true);
    assert.equal(r.started.status, "fulfilled");
  });

  it("a start not ready by the hedge gets a second container; the first ready wins and the other is discarded", async () => {
    // The production shape: the first start never becomes ready (it would fail after 120 s), the second is ready in 1 s.
    const t0 = Date.now();
    const { r, log } = await hedged([{ ms: 2_000, outcome: stall() }, { ms: 20, outcome: ready() }]);
    assert.ok(Date.now() - t0 < 1_000, "the boot waited for the stalled start");
    assert.deepEqual(log, ["start vm_0", "start vm_1", "discard vm_0 lost_race"]);
    assert.equal(r.vmId, "vm_1");
    assert.equal(r.hedged, true);
    assert.equal(r.started.status, "fulfilled");

    // A slow but healthy first start that answers before the second keeps its VM; the second is discarded.
    const slow = await hedged([{ ms: 80, outcome: ready() }, { ms: 2_000, outcome: ready() }]);
    assert.equal(slow.r.vmId, "vm_0");
    assert.equal(slow.r.retried, false);
    assert.deepEqual(slow.log, ["start vm_0", "start vm_1", "discard vm_1 lost_race"]);
  });

  it("never more than two attempts; a failure that is not a stall answers at once; a refused hedge waits for the first", async () => {
    const protocol = await hedged([{ ms: 0, outcome: [ok("a"), no(new ApiError(502, "daemon_protocol_mismatch", "protocol 7"))] }]);
    assert.equal(protocol.attempts, 1);
    assert.equal(protocol.r.started.status, "rejected");

    const refused = await hedged([{ ms: 0, outcome: [no(new ApiError(429, "abuse_vm_limit", "no")), no(new Error("Network connection lost."))] }]);
    assert.equal(refused.attempts, 1, "a refused admission is the answer, never retried");

    const twice = await hedged([{ ms: 0, outcome: stall() }, { ms: 0, outcome: stall() }, { ms: 0, outcome: ready() }]);
    assert.equal(twice.attempts, 2, "at most one retry");
    assert.equal(twice.r.started.status, "rejected");
    assert.deepEqual(twice.log, ["start vm_0", "discard vm_0 stalled", "start vm_1"], "the last attempt is the caller's to report");

    const bothStall = await hedged([{ ms: 100, outcome: stall() }, { ms: 150, outcome: stall() }]);
    assert.equal(bothStall.attempts, 2);
    assert.equal(bothStall.r.vmId, "vm_1");
    assert.deepEqual(bothStall.log, ["start vm_0", "start vm_1", "discard vm_0 stalled"]);

    const limit = await hedged([{ ms: 150, outcome: ready() }, { ms: 0, outcome: [no(new ApiError(429, "abuse_vm_limit", "no")), ok("started")] }]);
    assert.equal(limit.r.vmId, "vm_0", "the second container's refused admission does not fail the boot");
    assert.deepEqual(limit.log, ["start vm_0", "start vm_1", "discard vm_1 lost_race"]);
  });
});
