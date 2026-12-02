import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ApiError, type Env } from "../types.ts";
import { EXEC_OUTPUT_LIMITS, readResponseTextBounded, ResponseTooLargeError } from "../lib/exec-output.ts";
import { containerKeyForVm, decodeVmLineage, getObject, poolContainerKey, randomHex16, vmPoolSlot } from "./objects.ts";
import { hostMatches, sandboxAllowedHosts, sandboxNetworkKey, type NetworkPolicy } from "../lib/network-policy.ts";
import { assertSandboxPolicyConfirmed } from "../lib/sandbox-policy.ts";
import { isVmSize, vmSizeKey, vmSizesSupported, vmStartInstance, type VmSize } from "../lib/vm-size.ts";
import type { SandboxEnvironment, SandboxEnvStatus } from "../lib/sandbox-env.ts";

declare global {
  namespace Cloudflare {
    interface GlobalProps { mainModule: typeof import("../index.ts"); }
  }
}

const BLOB_HOST = "camelfs.internal";
/** The VM's sandbox allowed hosts (sorted), or null for unrestricted; fixed by `initializeLineage`. */
const NETWORK_KEY = "egress-allowed-hosts-v1";
/** The egress the running container was started with ("" unrestricted, `limited:<hosts>`). */
const STARTED_EGRESS_KEY = "egress-started-v1";
/** The environment a VM's container boots from ({ envKey, snapshotId }), fixed by `initializeLineage`; absent: bare image. */
const ENV_BIND_KEY = "env-bound-v1";
/** The size a VM's container starts at (lib/vm-size.ts), fixed by `initializeLineage`; absent: CAMELFS_CONTAINER_INSTANCE. */
const SIZE_BIND_KEY = "size-bound-v1";
/** An environment holder's row (`environmentEnsure`): one per (account, environment). */
const ENV_HOLDER_KEY = "env-holder-v1";
/** The install's own deadline inside the daemon, and the build's (an alarm handler runs at most 15 minutes). */
const ENV_INSTALL_TIMEOUT_S = 12 * 60;
const ENV_BUILD_DEADLINE_MS = 13 * 60_000;
/** A pending build that has not finished in this long is started again (its alarm was lost). */
const ENV_BUILD_STALE_MS = 16 * 60_000;
/** A failed build is retried on request (saving the agent) at most this often: sessions on a broken one must not rebuild it each time. */
const ENV_RETRY_MIN_MS = 10 * 60_000;

/** A VM's environment: the key it was built under and the snapshot it boots from. */
export interface VmEnvironment { envKey: string; snapshotId: string }

interface EnvHolderRow {
  tenantId: string;
  envKey: string;
  spec: SandboxEnvironment;
  network: NetworkPolicy | null;
  /** The image and daemon protocol the snapshot was made with: another image (a deploy) needs a new build. */
  scope: string;
  state: SandboxEnvStatus["state"];
  snapshot?: { id: string; size: number };
  error?: SandboxEnvStatus["error"];
  updatedAt: number;
  buildStartedAt?: number;
  buildMs?: number;
}

/** The holder of (tenant, environment): a CamelfsContainerDO that builds the snapshot in its own container. */
export function environmentHolderName(tenantId: string, envKey: string): string {
  return `env:${tenantId}:${envKey}`;
}
const BLOB_HEADERS = { "Cache-Control": "private, no-store" };
/** 4: read-only workspaces; 5: environments (/env/install, `envKey` in the mount). The Worker replaces a container on another daemon. */
const DAEMON_PROTOCOL = 5;

/** Only the platform's outbound binding supplies props; HTTP callers cannot select a DO. */
export class CamelfsBlobGateway extends WorkerEntrypoint<Env, { containerId: string }> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
    if (request.method !== "GET" || url.origin !== `http://${BLOB_HOST}` || url.search || !match) {
      return new Response(null, { status: 404, headers: BLOB_HEADERS });
    }
    const ns = this.env.CAMELFS_CONTAINER_DO;
    if (!ns || !this.ctx.props.containerId) return new Response(null, { status: 404, headers: BLOB_HEADERS });
    return ns.get(ns.idFromString(this.ctx.props.containerId)).readBlob(match[1]!);
  }
}

/** The page a blocked request gets: 403 naming the host, as Claude Managed Agents answers. */
function egressBlocked(host: string, why: string): Response {
  return new Response(`camelRun blocked this request: ${why} (${host.slice(0, 253)})\n`, {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Camelrun-Egress": "blocked" },
  });
}

/**
 * Every HTTP and HTTPS request a limited-network container makes lands here (`interceptAllOutboundHttp` and
 * `interceptOutboundHttps("*")` with the container's internet off). It forwards a request only when the URL's host
 * is allowed; the URL comes from the Host header, which the container controls, so that is what is checked (not the
 * TLS server name). Redirects go back to the container, whose next request is checked again. The allowed hosts come
 * from props, which only the platform's outbound binding supplies.
 */
export class CamelfsEgressGateway extends WorkerEntrypoint<Env, { allowedHosts: string[] }> {
  async fetch(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return egressBlocked("?", "the request has no valid URL");
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "http:" && url.protocol !== "https:") return egressBlocked(host, "only HTTP and HTTPS can leave the sandbox");
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return egressBlocked(host, "IP addresses are not allowed hosts");
    if (url.username || url.password) return egressBlocked(host, "URLs with credentials are not allowed");
    if (!hostMatches(host, this.ctx.props.allowedHosts ?? [])) {
      return egressBlocked(host, "host is not in this environment's allowed hosts");
    }
    return fetch(new Request(request, { redirect: "manual" }));
  }
}

/** Where a limited-network container's interception CA is installed, world-readable, for the tenant's runtimes. */
export const EGRESS_CA_PATH = "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt";
const PLATFORM_CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

interface EgressCaProbe { argv: string[]; code: string }

/** The daemon binary, the only program from the image that runs as root (it is static and ours). */
const DAEMON_BINARY = "/usr/local/bin/camelfs-cf-containerd";

/**
 * Adds the platform's interception CA to the system trust store (as root, before any tenant command runs), so HTTPS to
 * an allowed host verifies; it is the readiness probe of a limited-network container, so one that cannot trust the CA
 * fails to start rather than run half-broken. The daemon binary does what `update-ca-certificates` does for one added
 * certificate (the file under /usr/local/share/ca-certificates, its /etc/ssl/certs link and subject-hash link, the
 * bundle) in Go: no shell or tool from the image runs as root. A later `update-ca-certificates` in the sandbox keeps
 * it, since the certificate is installed where that command reads it.
 */
const EGRESS_CA_PROBE: EgressCaProbe = {
  code: "egress_ca_unavailable",
  argv: [DAEMON_BINARY, "install-egress-ca"],
};

/** The readiness probe of an unrestricted container: the daemon binary, not the image's `true`. */
const READY_PROBE_ARGV = [DAEMON_BINARY, "ready"];

/**
 * Shell environment for a limited-network VM: every HTTPS connection is terminated by the platform with the
 * interception CA, so the tools that keep their own CA bundle are pointed at the system one (which has it).
 */
export const LIMITED_EGRESS_SHELL_ENV: Readonly<Record<string, string>> = {
  SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
  CURL_CA_BUNDLE: SYSTEM_CA_BUNDLE,
  REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
  PIP_CERT: SYSTEM_CA_BUNDLE,
  GIT_SSL_CAINFO: SYSTEM_CA_BUNDLE,
  CARGO_HTTP_CAINFO: SYSTEM_CA_BUNDLE,
  npm_config_cafile: SYSTEM_CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: EGRESS_CA_PATH,
};

/**
 * CamelfsContainerDO wraps a single Cloudflare Container (`ctx.container`)
 * running `camelfs-cf-containerd` on port 8080 under `scheduling_policy: "durable_object"`.
 *
 * Inside Cloudflare Containers (Linux 6.18+, uid=0, CAP_SYS_ADMIN, /dev/fuse, tmpfs, overlayfs),
 * `camelfs-cf-containerd` mounts a Read-Only Lazy FUSE lowerdir over HTTP blobs + RAM tmpfs
 * upperdir + native kernel overlayfs (`rofuse_kernel_overlay_tmpfs`), matching EC2 Firecracker
 * write performance with zero FUSE write syscalls.
 *
 * The lineage DO owns the VM lifecycle and stops the container explicitly. This DO only guards
 * against the container outliving that: every proxied call re-arms an idle alarm, and a container
 * that nobody has addressed for CONTAINER_ORPHAN_IDLE_MS is destroyed. A VM's own reaper runs on
 * its lineage DO with a 60 s default idle timeout, so a container silent for this long has lost
 * its owner (a failed mount, a lost VM row, a swallowed destroy).
 */
const CONTAINER_ORPHAN_IDLE_MS = 10 * 60_000;
const CONTAINER_ORPHAN_DESTROY_RETRY_MS = 60_000;
/** A call does not rewrite an armed orphan alarm that is at most this much earlier than it would set. */
const CONTAINER_ORPHAN_REARM_SLACK_MS = 60_000;

/**
 * Warm pool. Each CamelfsContainerDO runs at most one container for one VM, and a VM boot used to cold-start its
 * container (2-12 s). A small pool of containers already started and healthy, but never mounted, lets a boot skip
 * that: the boot claims a slot (`claimWarmContainer`), names its VM after it (`encodeVmId(lineage, slot)`) and only
 * mounts. Slots are single-use: a claimed slot leaves the pool, binds to its one VM (`initializeLineage`) and is
 * destroyed with it; a fresh slot replaces it. An unclaimed slot holds nothing of any tenant.
 *
 * One manager instance (`WARM_POOL_MANAGER`) of this class keeps the slot list and refills it by alarm. Cost: at most
 * WARM_POOL_SIZE idle containers (standard-1: 4 GiB memory and 8 GB disk billed while running, CPU only when active,
 * about $0.038 an hour each at list price), plus one replacement per claim.
 */
export const WARM_POOL_MANAGER = "warm-pool:default";
const ROLE_KEY = "role-v1";
const POOL_STATE_KEY = "pool-state-v1";
const SLOT_PREFIX = "slot:";
const STATS_KEY = "pool-stats-v1";
const POOL_TICK_MS = 60_000;
const POOL_START_TIMEOUT_MS = 3 * 60_000;
/** Recycle an unclaimed slot after this long so a deploy's new image reaches the pool. */
const POOL_MAX_AGE_MS = 30 * 60_000;
const POOL_MAX_SIZE = 20;
const DEFAULT_POOL_SIZE = 2;

interface PoolSlotRow {
  state: "starting" | "ready";
  createdAt: number;
  readyAt?: number;
}

/** WARM_POOL_SIZE: unset is the default (2), 0 turns the pool off, at most POOL_MAX_SIZE. Anything else is off, loudly. */
export function warmPoolTarget(env: Pick<Env, "WARM_POOL_SIZE">): number {
  const raw = env.WARM_POOL_SIZE;
  if (raw === undefined || raw === "") return DEFAULT_POOL_SIZE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.error(JSON.stringify({ event: "camelfs_warm_pool_config_invalid", value: String(raw).slice(0, 40), using: 0 }));
    return 0;
  }
  return Math.min(n, POOL_MAX_SIZE);
}

function poolLocation(env: Pick<Env, "CAMELFS_WARM_POOL_LOCATION">): DurableObjectNamespaceGetDurableObjectOptions | undefined {
  const hint = env.CAMELFS_WARM_POOL_LOCATION?.trim();
  return hint ? { locationHint: hint as DurableObjectLocationHint } : undefined;
}

/**
 * A ready warm-pool slot for a VM boot, or null: a miss (pool empty) or the pool is off. Never throws: a manager that
 * cannot answer counts as a miss for this boot, and the error is logged.
 */
export async function claimWarmContainer(env: Env): Promise<{ result: "hit"; slot: string; readyAgeMs: number } | { result: "miss" | "off" }> {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (!ns || warmPoolTarget(env) === 0) return { result: "off" };
  try {
    const claimed = await ns.get(ns.idFromName(WARM_POOL_MANAGER), poolLocation(env)).poolClaim();
    return claimed ? { result: "hit", ...claimed } : { result: "miss" };
  } catch (err) {
    console.error(JSON.stringify({ event: "camelfs_warm_pool_claim_failed", error: String(err).slice(0, 300) }));
    return { result: "miss" };
  }
}

export function getWarmPoolManager(env: Env) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (!ns) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_CONTAINER_DO is not configured");
  return ns.get(ns.idFromName(WARM_POOL_MANAGER), poolLocation(env));
}

/** Default bound on one proxied daemon call; execs pass their own (timeout + grace). */
const PROXY_DEFAULT_TIMEOUT_MS = 90_000;
export const PROXY_MAX_TIMEOUT_MS = 20 * 60_000;
/** Marshalling grace an exec call gets on top of the command's own timeout. */
export const EXEC_CALL_GRACE_MS = 30_000;

export class CamelfsContainerDO extends DurableObject<Env> {
  private readonly port = 8080;
  private starting?: Promise<Awaited<ReturnType<CamelfsContainerDO["startContainer"]>>>;
  private blobInterceptorRegistered = false;
  /** The orphan alarm this instance last armed (null: unknown, e.g. after an eviction); see armOrphanAlarm. */
  private orphanAlarmAt: number | null = null;

  /**
   * Called by the trusted Worker, never by a request originating inside the container. Binds this container to one VM
   * (and so one lineage) for its whole life: a container is single-use, and a second VM is refused. A warm-pool
   * container must have been started by the pool and never bound before. `network` fixes the VM's egress for the
   * container's whole life (every start reads it); a pooled container was started with open egress, so it never takes
   * a limited VM.
   */
  async initializeLineage(
    vmId: string,
    network?: NetworkPolicy | null,
    environment?: VmEnvironment | null,
    size?: VmSize | null,
  ): Promise<{ egressKey: string; envKey: string; sizeKey: string }> {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    const lineage = decodeVmLineage(vmId);
    if (!lineage || !ns || !this.ctx.id.equals(ns.idFromName(containerKeyForVm(vmId)))) {
      throw new ApiError(400, "invalid_vm", "VM identity does not match this container");
    }
    const bound = await this.ctx.storage.get<string>("bound-vm-v1");
    if (bound && bound !== vmId) {
      throw new ApiError(409, "container_already_used", "A container serves one VM only; this one already served another");
    }
    const hosts = network ? sandboxAllowedHosts(network) : null;
    if (hosts && vmPoolSlot(vmId)) {
      throw new ApiError(409, "pool_slot_network", "A warm-pool container starts with open egress; a limited-network VM boots its own");
    }
    if (environment && vmPoolSlot(vmId)) {
      throw new ApiError(409, "pool_slot_environment", "A warm-pool container runs the bare image; an environment's VM boots from its snapshot");
    }
    if (size !== undefined && size !== null && !isVmSize(size)) throw new ApiError(400, "invalid_request", "size must be small, medium or large");
    if (size && vmPoolSlot(vmId)) {
      throw new ApiError(409, "pool_slot_size", "A warm-pool container starts at the deployment's instance type; a sized VM boots its own");
    }
    if (size && !vmSizesSupported(this.env)) {
      throw new ApiError(501, "vm_size_unsupported", "This camelfs deployment cannot start a VM at a chosen size (CAMELFS_VM_SIZES is not on)");
    }
    const boundEnv = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
    if (bound && (boundEnv?.envKey ?? "") !== (environment?.envKey ?? "")) {
      throw new ApiError(409, "vm_environment_changed", "A VM's environment cannot change; boot a new VM");
    }
    if (bound && size !== undefined && vmSizeKey(await this.boundSize()) !== vmSizeKey(size)) {
      throw new ApiError(409, "vm_size_changed", "A VM's size cannot change; boot a new VM");
    }
    if (!bound && vmPoolSlot(vmId) && (await this.ctx.storage.get<string>(POOL_STATE_KEY)) !== "ready") {
      throw new ApiError(409, "pool_slot_not_ready", "This warm-pool container was not started by the pool");
    }
    const previous = await this.ctx.storage.get<string>("blob-lineage-v1");
    if (previous && previous !== lineage) throw new Error("Container lineage cannot change");
    const keyOf = (h: string[] | null) => (h ? `limited:${h.join(",")}` : "");
    if (bound && keyOf(await this.allowedHosts()) !== keyOf(hosts)) {
      throw new ApiError(409, "vm_network_changed", "A VM's network policy cannot change; boot a new VM");
    }
    if (!previous) await this.ctx.storage.put("blob-lineage-v1", lineage);
    if (!bound) {
      await this.ctx.storage.put({
        "bound-vm-v1": vmId,
        [POOL_STATE_KEY]: "claimed",
        [NETWORK_KEY]: hosts,
        ...(environment ? { [ENV_BIND_KEY]: environment } : {}),
        ...(size ? { [SIZE_BIND_KEY]: size } : {}),
      });
    }
    // The egress, environment and size this container will start with, echoed so the caller can confirm them
    // (lib/sandbox-policy.ts). A caller that names no size (the mount of a pool hit) confirms only what it names.
    const env = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
    return { egressKey: keyOf(await this.allowedHosts()), envKey: env?.envKey ?? "", sizeKey: vmSizeKey(await this.boundSize()) };
  }

  /**
   * Binds this container to its VM (`initializeLineage`) and starts it, without mounting: a cold boot calls it at the
   * start of the boot, so the container starts while the lineage takes its lease, flushes its outbox and admits the
   * VM, and the `/mount` that follows finds it running. The egress is fixed by the binding before the container
   * starts, so a limited VM's container never runs with open egress. Under the local daemon override (tests) it only
   * binds. A failed start destroys the container (`startContainer`).
   */
  async prestart(vmId: string, network?: NetworkPolicy | null, environment?: VmEnvironment | null, size?: VmSize | null): Promise<{
    egressKey: string;
    envKey: string;
    sizeKey: string;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
    /** When this DO began the call (its clock), and how long the binding took: the boot logs the hop into it. */
    enteredAt: number;
    initMs: number;
  }> {
    const enteredAt = Date.now();
    const { egressKey, envKey, sizeKey } = await this.initializeLineage(vmId, network, environment, size);
    const initMs = Date.now() - enteredAt;
    if (this.env.CAMELFS_CONTAINER_URL) return { egressKey, envKey, sizeKey, coldStarted: false, bootMs: 0, execReadyMs: 0, enteredAt, initMs };
    await this.armOrphanAlarm();
    const { coldStarted, bootMs, execReadyMs } = await this.ensureStarted();
    await this.armOrphanAlarm();
    return { egressKey, envKey, sizeKey, coldStarted, bootMs, execReadyMs, enteredAt, initMs };
  }

  /** The size this VM's container starts at, or null for the deployment's instance type. */
  private async boundSize(): Promise<VmSize | null> {
    const size = await this.ctx.storage.get<string>(SIZE_BIND_KEY);
    return isVmSize(size) ? size : null;
  }

  /** The hosts this VM's sandbox may reach, or null for unrestricted egress. */
  private async allowedHosts(): Promise<string[] | null> {
    return (await this.ctx.storage.get<string[] | null>(NETWORK_KEY)) ?? null;
  }

  /**
   * Limited egress: the container's internet is off and every HTTP (port 80) and HTTPS (port 443) request goes to
   * CamelfsEgressGateway. Registered after the blob host so `camelfs.internal` keeps its own handler. HTTPS
   * intercepts must exist before start() so the platform writes the interception CA the container trusts.
   */
  protected async interceptEgress(
    container: Pick<Container, "interceptAllOutboundHttp" | "interceptOutboundHttps">,
    allowedHosts: string[],
  ): Promise<void> {
    const gateway = this.ctx.exports.CamelfsEgressGateway({ props: { allowedHosts } });
    await container.interceptAllOutboundHttp(gateway);
    await container.interceptOutboundHttps("*", gateway);
  }

  // ---- Warm pool: one slot container ----

  /**
   * Starts this container for the warm pool: running and healthy, never mounted, bound to no VM or lineage, so it holds
   * no tenant's data and its blob gateway serves nothing. Only the pool manager calls it, once per slot.
   */
  async warmStart(key: string): Promise<{ bootMs: number }> {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    if (!ns || !/^pool-[0-9a-f]{16}$/.test(key) || !this.ctx.id.equals(ns.idFromName(key))) {
      throw new ApiError(400, "invalid_pool_slot", "Pool slot identity does not match this container");
    }
    if ((await this.ctx.storage.get(POOL_STATE_KEY)) || (await this.ctx.storage.get("bound-vm-v1"))) {
      throw new ApiError(409, "pool_slot_used", "A warm-pool slot is started once");
    }
    await this.ctx.storage.put(POOL_STATE_KEY, "starting");
    const t0 = Date.now();
    if (this.env.CAMELFS_CONTAINER_URL) {
      // Local daemon override (tests): the router starts one daemon per container key on its first request.
      await this.overrideHealthz(key);
    } else {
      await this.ensureStarted();
    }
    await this.ctx.storage.put(POOL_STATE_KEY, "ready");
    await this.armOrphanAlarm();
    return { bootMs: Date.now() - t0 };
  }

  /** The pool manager's liveness check of an unclaimed slot; re-arms the orphan alarm. False once claimed or gone. */
  async poolHeartbeat(key: string): Promise<boolean> {
    if ((await this.ctx.storage.get(POOL_STATE_KEY)) !== "ready" || (await this.ctx.storage.get("bound-vm-v1"))) return false;
    let alive: boolean;
    if (this.env.CAMELFS_CONTAINER_URL) alive = await this.overrideHealthz(key).then(() => true, () => false);
    else alive = Boolean(this.ctx.container?.running);
    if (alive) await this.armOrphanAlarm();
    return alive;
  }

  /** Destroys an unclaimed slot the pool no longer wants (trimmed, aged out or dead). A claimed one is not touched. */
  async poolDiscard(): Promise<void> {
    if ((await this.ctx.storage.get("bound-vm-v1"))) return;
    await this.ctx.storage.put(POOL_STATE_KEY, "discarded");
    await this.destroyContainer();
  }

  private async overrideHealthz(key: string): Promise<void> {
    const base = this.env.CAMELFS_CONTAINER_URL!.replace(/\/+$/, "");
    const res = await fetch(`${base}/healthz`, {
      headers: { "X-Camel-Vm-Id": key, "X-Camelfs-Daemon-Token": this.env.CAMELFS_CONTAINER_TOKEN ?? "" },
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new ApiError(502, "container_start_failed", `local daemon /healthz answered ${res.status}`);
  }

  // ---- Warm pool: the manager (one instance, WARM_POOL_MANAGER) ----

  /**
   * Hands out the oldest ready slot, or null (a miss: the caller boots cold, as before the pool). Each slot is handed out
   * once: its row is deleted here, and the container refuses a second VM. Any claim, hit or miss, schedules a refill.
   */
  async poolClaim(): Promise<{ slot: string; readyAgeMs: number } | null> {
    await this.ctx.storage.put(ROLE_KEY, "pool");
    const target = warmPoolTarget(this.env);
    const slots = await this.poolSlots();
    const ready = [...slots.entries()].filter(([, s]) => s.state === "ready").sort((a, b) => (a[1].readyAt ?? 0) - (b[1].readyAt ?? 0));
    const stats = await this.poolStatsRaw();
    let out: { slot: string; readyAgeMs: number } | null = null;
    if (ready.length > 0) {
      const [slot, row] = ready[0]!;
      await this.ctx.storage.delete(`${SLOT_PREFIX}${slot}`);
      stats.hits++;
      out = { slot, readyAgeMs: Date.now() - (row.readyAt ?? Date.now()) };
    } else {
      stats.misses++;
    }
    await this.ctx.storage.put(STATS_KEY, stats);
    if (target > 0 || slots.size > 0) await this.armPoolAlarm(Date.now() + 50);
    return out;
  }

  /** Counters since `since` (the manager's first claim; they never reset). Analytics `vm_boot` has the windowed rate. */
  async poolStats(): Promise<{ target: number; ready: number; starting: number; hits: number; misses: number; hitRate: number | null; startFailures: number; since: number | null }> {
    const slots = [...(await this.poolSlots()).values()];
    const s = await this.poolStatsRaw();
    const total = s.hits + s.misses;
    return {
      target: warmPoolTarget(this.env),
      ready: slots.filter((x) => x.state === "ready").length,
      starting: slots.filter((x) => x.state === "starting").length,
      hits: s.hits,
      misses: s.misses,
      hitRate: total > 0 ? s.hits / total : null,
      startFailures: s.startFailures,
      since: s.since ?? null,
    };
  }

  /** Starts the pool's refill loop without a claim (an operator, or a deploy hook). */
  async poolKick(): Promise<void> {
    await this.ctx.storage.put(ROLE_KEY, "pool");
    await this.armPoolAlarm(Date.now() + 50);
  }

  private async poolSlots(): Promise<Map<string, PoolSlotRow>> {
    const rows = await this.ctx.storage.list<PoolSlotRow>({ prefix: SLOT_PREFIX });
    return new Map([...rows].map(([k, v]) => [k.slice(SLOT_PREFIX.length), v]));
  }

  private async poolStatsRaw(): Promise<{ hits: number; misses: number; startFailures: number; since?: number }> {
    return (await this.ctx.storage.get<{ hits: number; misses: number; startFailures: number; since?: number }>(STATS_KEY)) ??
      { hits: 0, misses: 0, startFailures: 0, since: Date.now() };
  }

  private async armPoolAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** Refill to the target, drop dead or aged slots, trim extras; every POOL_TICK_MS while the pool has a target. */
  private async poolAlarm(): Promise<void> {
    const target = warmPoolTarget(this.env);
    const ns = this.env.CAMELFS_CONTAINER_DO!;
    const now = Date.now();
    const slotStub = (slot: string) => ns.get(ns.idFromName(poolContainerKey(slot)), poolLocation(this.env));
    const drop = async (slot: string, reason: string) => {
      await this.ctx.storage.delete(`${SLOT_PREFIX}${slot}`);
      await slotStub(slot).poolDiscard().catch((err: unknown) => {
        console.error(JSON.stringify({ event: "camelfs_warm_pool_discard_failed", slot, reason, error: String(err).slice(0, 200) }));
      });
    };
    let slots = await this.poolSlots();
    for (const [slot, row] of slots) {
      if (row.state === "starting" && now - row.createdAt > POOL_START_TIMEOUT_MS) await drop(slot, "start_timeout");
      else if (row.state === "ready" && now - (row.readyAt ?? row.createdAt) > POOL_MAX_AGE_MS) await drop(slot, "aged");
      else if (row.state === "ready" && !(await slotStub(slot).poolHeartbeat(poolContainerKey(slot)).catch(() => false))) {
        // A claim may have taken it while the heartbeat was in flight; only drop a row that is still there.
        if (await this.ctx.storage.get(`${SLOT_PREFIX}${slot}`)) await drop(slot, "dead");
      }
    }
    slots = await this.poolSlots();
    const ready = [...slots.entries()].filter(([, s]) => s.state === "ready").sort((a, b) => (a[1].readyAt ?? 0) - (b[1].readyAt ?? 0));
    for (let extra = slots.size - target; extra > 0 && ready.length > 0; extra--) await drop(ready.shift()![0], "trim");
    const deficit = target - (await this.poolSlots()).size;
    const starts: Promise<void>[] = [];
    for (let i = 0; i < deficit; i++) {
      const slot = randomHex16();
      await this.ctx.storage.put(`${SLOT_PREFIX}${slot}`, { state: "starting", createdAt: Date.now() } satisfies PoolSlotRow);
      starts.push((async () => {
        try {
          const { bootMs } = await slotStub(slot).warmStart(poolContainerKey(slot));
          const row = await this.ctx.storage.get<PoolSlotRow>(`${SLOT_PREFIX}${slot}`);
          if (row?.state === "starting") await this.ctx.storage.put(`${SLOT_PREFIX}${slot}`, { ...row, state: "ready", readyAt: Date.now() });
          console.log(JSON.stringify({ event: "camelfs_warm_pool_start", slot, bootMs }));
        } catch (err) {
          await this.ctx.storage.delete(`${SLOT_PREFIX}${slot}`);
          const stats = await this.poolStatsRaw();
          stats.startFailures++;
          await this.ctx.storage.put(STATS_KEY, stats);
          console.error(JSON.stringify({ event: "camelfs_warm_pool_start_failed", slot, error: String(err).slice(0, 300) }));
          await slotStub(slot).poolDiscard().catch(() => {});
        }
      })());
    }
    await Promise.all(starts);
    if (target > 0 || (await this.poolSlots()).size > 0) await this.armPoolAlarm(Date.now() + POOL_TICK_MS);
  }

  /** A protected hook also lets local tests exercise the real loopback binding without a VM. */
  protected async interceptBlobRequests(container: Pick<Container, "interceptOutboundHttp">): Promise<void> {
    await container.interceptOutboundHttp(BLOB_HOST, this.ctx.exports.CamelfsBlobGateway({
      props: { containerId: this.ctx.id.toString() },
    }));
  }

  async readBlob(hash: string): Promise<Response> {
    const missing = () => new Response(null, { status: 404, headers: BLOB_HEADERS });
    if (!/^[a-f0-9]{64}$/.test(hash)) return missing();
    const lineage = await this.ctx.storage.get<string>("blob-lineage-v1");
    if (!lineage) return missing();
    const lineages = this.env.CAMELFS_LINEAGE_DO;
    if (!lineages) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_LINEAGE_DO is not configured");
    const owned = await lineages.get(lineages.idFromName(lineage)).readOwnedBlob(hash);
    if (!owned.owned) return missing();
    // Not yet flushed to R2 (a boot no longer waits for that), or hot in the lineage: its bytes came with the answer.
    if (owned.data) {
      return new Response(owned.data, {
        headers: { ...BLOB_HEADERS, "Content-Type": "application/octet-stream", ETag: `"${hash}"` },
      });
    }
    if (!this.env.CAMELFS_BUCKET) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET is not configured");
    try {
      const { data } = await getObject(this.env.CAMELFS_BUCKET, hash, "blob");
      return new Response(data, {
        headers: { ...BLOB_HEADERS, "Content-Type": "application/octet-stream", ETag: `"${hash}"` },
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return missing();
      throw err;
    }
  }

  private ensureStarted() {
    if (!this.starting) {
      this.starting = this.startContainer().finally(() => { this.starting = undefined; });
    }
    return this.starting;
  }

  private async startContainer(): Promise<{
    controlToken: string;
    container: Container;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
  }> {
    const container = this.ctx.container;
    if (!container) {
      throw new ApiError(500, "container_unavailable", "ctx.container is not bound on CamelfsContainerDO");
    }
    const t0 = Date.now();
    let controlToken = await this.ctx.storage.get<string>("daemon-control-token-v1");
    const protocol = await this.ctx.storage.get<number>("daemon-protocol");
    // Old images cannot use the fixed internal host. Replace them, including warm instances
    // whose old DO already persisted an authentication token.
    if (container.running && (!controlToken || protocol !== DAEMON_PROTOCOL)) await container.destroy();
    const allowedHosts = await this.allowedHosts();
    const egressKey = allowedHosts ? `limited:${allowedHosts.join(",")}` : "";
    // A container started under other egress settings (enableInternet is fixed at start) is replaced.
    if (container.running && (await this.ctx.storage.get<string>(STARTED_EGRESS_KEY) ?? "") !== egressKey) {
      await container.destroy();
    }
    // Destroy clears interception. Install after any stop and again after a DO code update.
    // Only the platform supplies this DO's identity; VM requests cannot change it.
    if (!container.running || !this.blobInterceptorRegistered) {
      await this.interceptBlobRequests(container);
      if (allowedHosts) await this.interceptEgress(container, allowedHosts);
      this.blobInterceptorRegistered = true;
    }
    if (!container.running) {
      await this.ctx.storage.delete("daemon-protocol");
      controlToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
      await this.ctx.storage.put("daemon-control-token-v1", controlToken);
      const imageRef = this.imageRef();
      const startOpts: Record<string, unknown> = {
        // Limited egress: nothing leaves but what an intercept handles (no other protocol, no raw IP, and DNS answers
        // only intercepted names).
        enableInternet: allowedHosts === null,
        env: { CAMELFS_DAEMON_TOKEN: controlToken },
      };
      const environment = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
      if (environment) {
        // An environment's VM boots from its snapshot, never from the bare image (the platform takes one or the other).
        startOpts.containerSnapshot = { id: environment.snapshotId };
      } else if (imageRef) {
        startOpts.image = imageRef;
      }
      // A sized VM starts at its size (a Cloudflare custom instance, lib/vm-size.ts); any other at the deployment's type.
      const { instance, label: instanceType } = vmStartInstance(await this.boundSize(), this.env.CAMELFS_CONTAINER_INSTANCE);
      startOpts.instance = instance;
      container.start(startOpts as Parameters<Container["start"]>[0]);
      await this.ctx.storage.put(STARTED_EGRESS_KEY, egressKey);

      try {
        // Limited egress: the readiness probe is the CA install itself, so the container is trusted before the daemon
        // counts as ready and the boot pays one exec round trip, not two.
        const execReadyMs = await this.waitForDaemon(container, t0, controlToken, allowedHosts ? EGRESS_CA_PROBE : null);
        await this.ctx.storage.put("daemon-protocol", DAEMON_PROTOCOL);
        const bootMs = Date.now() - t0;
        // Cold-start latency (container.start to an authenticated daemon /healthz): the largest part of a first bash
        // command when no prewarm hid it. execReadyMs is when the platform first ran a process in the container.
        console.log(JSON.stringify({
          event: "camelfs_container_start",
          vmId: this.ctx.id.name ?? null,
          instance: instanceType,
          ...(environment ? { envKey: environment.envKey, fromSnapshot: true } : {}),
          bootMs,
          execReadyMs,
          healthzMs: bootMs - execReadyMs,
        }));
        return { container, controlToken, coldStarted: true, bootMs, execReadyMs };
      } catch (err) {
        console.warn(JSON.stringify({
          event: "camelfs_container_start_failed",
          vmId: this.ctx.id.name ?? null,
          instance: instanceType,
          elapsedMs: Date.now() - t0,
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        }));
        // start() already ran: a container that never answered is still billed until destroyed.
        await this.destroyContainer().catch((destroyErr) => {
          console.error("camelfs container: destroy after failed start", destroyErr);
        });
        throw err;
      }
    }
    return { container, controlToken: controlToken!, coldStarted: false, bootMs: 0, execReadyMs: 0 };
  }

  /** The image this deployment starts (the `camelfs` image), or undefined when the binding names none. */
  private imageRef(): string | undefined {
    const images = (this.ctx.container as unknown as { images?: Record<string, string> } | undefined)?.images;
    return images?.camelfs ?? (images ? Object.values(images)[0] : undefined);
  }

  private async waitForDaemon(container: Container, t0: number, controlToken: string, probe: EgressCaProbe | null): Promise<number> {
    const containerWithExtras = container as unknown as {
      monitor?: () => Promise<void>;
      exec?: (
        argv: string[],
        opts?: { signal?: AbortSignal; stdout?: string; stderr?: string },
      ) => Promise<{ exitCode: Promise<number> }>;
    };
    if (probe && !containerWithExtras.exec) throw new ApiError(502, probe.code, "The container cannot run the CA setup for limited networking");

    const watch = containerWithExtras.monitor?.().then(
      () => {
        throw new ApiError(502, "container_exited", "Cloudflare container exited during startup");
      },
      (err: unknown) => {
        throw new ApiError(
          502,
          "container_start_failed",
          `Cloudflare container failed to start: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
    watch?.catch(() => {});

    // The readiness exec (and, under limited egress, the CA install) and the daemon's /healthz are awaited together:
    // the daemon listens as soon as its process runs, so polling it only after the exec returned added a round trip.
    let execReadyMs = 0;
    let settled = false;
    const readyExec = containerWithExtras.exec
      ? (async () => {
        const proc = await containerWithExtras.exec!(probe?.argv ?? READY_PROBE_ARGV, {
          signal: AbortSignal.timeout(30_000),
          stdout: "ignore",
          stderr: "ignore",
        });
        const rc = await proc.exitCode;
        if (rc !== 0) {
          throw probe
            ? new ApiError(502, probe.code, `Installing the interception CA for limited networking exited with ${rc}`)
            : new ApiError(502, "container_exec_failed", `Container startup probe exited with ${rc}`);
        }
        execReadyMs = Date.now() - t0;
      })()
      : Promise.resolve();
    readyExec.catch(() => {});

    const healthz = (async () => {
      const tcp = container.getTcpPort(this.port);
      const deadline = Date.now() + 30_000;
      let lastErr = "";
      while (Date.now() < deadline && !settled) {
        try {
          const res = await tcp.fetch("http://container/healthz", {
            headers: { "X-Camelfs-Daemon-Token": controlToken },
            signal: AbortSignal.timeout(2_000),
          });
          if (res.ok && res.headers.get("X-Camelfs-Daemon-Protocol") === String(DAEMON_PROTOCOL)) {
            await res.body?.cancel().catch(() => {});
            return;
          }
          await res.body?.cancel().catch(() => {});
          if (res.ok) {
            // The daemon is up but speaks another protocol (an image older or newer than this Worker): waiting cannot
            // fix that, so the start fails now, naming both versions.
            throw new ApiError(
              502,
              "daemon_protocol_mismatch",
              `camelfs-cf-containerd answered protocol ${res.headers.get("X-Camelfs-Daemon-Protocol") ?? "none"}; this Worker needs ${DAEMON_PROTOCOL}`,
            );
          }
          lastErr = `HTTP ${res.status}`;
        } catch (err) {
          if (err instanceof ApiError && err.code === "daemon_protocol_mismatch") throw err;
          lastErr = err instanceof Error ? err.message : String(err);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new ApiError(
        504,
        "container_port_timeout",
        `camelfs-cf-containerd port 8080 not ready after execReady=${execReadyMs}ms: ${lastErr}`,
      );
    })();
    healthz.catch(() => {});

    try {
      const both = Promise.all([readyExec, healthz]);
      await (watch ? Promise.race([both, watch]) : both);
    } finally {
      settled = true;
    }
    return execReadyMs;
  }

  /**
   * Pushes the orphan watchdog to at least `minMs` from now. A daemon call used to rewrite the alarm twice, and the
   * platform holds a Durable Object's response until its writes are durable, so every exec and collect paid for them.
   * Now a call writes only when the armed time would move by more than CONTAINER_ORPHAN_REARM_SLACK_MS (an idle
   * container is still destroyed 9-10 minutes after its last call), or when a long call needs a later alarm.
   */
  private async armOrphanAlarm(minMs = CONTAINER_ORPHAN_IDLE_MS): Promise<void> {
    const now = Date.now();
    const at = now + Math.max(minMs, CONTAINER_ORPHAN_IDLE_MS);
    const slack = minMs > CONTAINER_ORPHAN_IDLE_MS ? 0 : CONTAINER_ORPHAN_REARM_SLACK_MS;
    if (this.orphanAlarmAt !== null && this.orphanAlarmAt >= at - slack) return;
    await this.ctx.storage.setAlarm(at);
    this.orphanAlarmAt = at;
  }

  /**
   * Nobody has addressed this container for CONTAINER_ORPHAN_IDLE_MS: its owner lost it (a failed
   * mount, a lost VM row, a swallowed destroy). Destroy it; a destroy that fails re-arms the alarm so
   * the instance is not billed until the platform evicts it.
   */
  async alarm(): Promise<void> {
    this.orphanAlarmAt = null;
    const role = await this.ctx.storage.get(ROLE_KEY);
    if (role === "pool") return this.poolAlarm();
    if (role === "environment" && (await this.environmentAlarm())) return;
    const container = this.ctx.container;
    if (!container?.running) return;
    console.warn(
      JSON.stringify({
        event: "camelfs_container_orphan_destroy",
        idleMs: CONTAINER_ORPHAN_IDLE_MS,
        vmId: this.ctx.id.name ?? null,
      }),
    );
    try {
      await container.destroy();
    } catch (err) {
      console.error("camelfs container: orphan destroy failed; retrying", err);
      await this.ctx.storage.setAlarm(Date.now() + CONTAINER_ORPHAN_DESTROY_RETRY_MS);
      this.orphanAlarmAt = Date.now() + CONTAINER_ORPHAN_DESTROY_RETRY_MS;
    }
  }

  // ---- Environments: one holder per (account, environment) builds and keeps its snapshot ----

  private envBuilding = false;

  private assertHolder(tenantId: string, envKey: string): void {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    if (!ns || !/^env-[0-9a-f]{32}$/.test(envKey) || !this.ctx.id.equals(ns.idFromName(environmentHolderName(tenantId, envKey)))) {
      throw new ApiError(400, "invalid_environment", "Environment identity does not match this holder");
    }
  }

  private envScope(): string {
    return `${this.imageRef() ?? "unnamed-image"}|daemon-${DAEMON_PROTOCOL}`;
  }

  private static envStatus(row: EnvHolderRow): SandboxEnvStatus & { snapshotId?: string } {
    return {
      envKey: row.envKey,
      state: row.state,
      updatedAt: row.updatedAt,
      ...(row.error ? { error: row.error } : {}),
      ...(row.state === "ready" && row.snapshot ? { snapshotBytes: row.snapshot.size, snapshotId: row.snapshot.id } : {}),
      ...(row.buildMs !== undefined ? { buildMs: row.buildMs } : {}),
    };
  }

  /**
   * Returns the environment's state and starts its build when there is none for this image yet (a new environment, a
   * deploy of another image or daemon protocol), when `retry` asks again after a failure, or when a pending build was
   * lost. Only the trusted Worker calls it, with the tenant it authenticated.
   */
  async environmentEnsure(input: {
    tenantId: string;
    envKey: string;
    spec: SandboxEnvironment;
    network: NetworkPolicy | null;
    retry?: boolean;
  }): Promise<SandboxEnvStatus & { snapshotId?: string }> {
    this.assertHolder(input.tenantId, input.envKey);
    if (this.env.CAMELFS_CONTAINER_URL || !this.ctx.container) {
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }
    await this.ctx.storage.put(ROLE_KEY, "environment");
    const scope = this.envScope();
    let row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    const now = Date.now();
    const stale = row?.state === "pending" && !this.envBuilding && now - (row.buildStartedAt ?? row.updatedAt) > ENV_BUILD_STALE_MS;
    const retry = row?.state === "failed" && input.retry && now - row.updatedAt >= ENV_RETRY_MIN_MS;
    if (!row || row.scope !== scope || retry || stale) {
      row = { tenantId: input.tenantId, envKey: input.envKey, spec: input.spec, network: input.network, scope, state: "pending", updatedAt: now };
      await this.ctx.storage.put(ENV_HOLDER_KEY, row);
      await this.ctx.storage.setAlarm(now + 10);
      this.orphanAlarmAt = null;
      console.log(JSON.stringify({ event: "camelfs_env_build_queued", envKey: input.envKey, scope }));
    }
    return CamelfsContainerDO.envStatus(row);
  }

  async environmentStatus(tenantId: string, envKey: string): Promise<(SandboxEnvStatus & { snapshotId?: string }) | null> {
    this.assertHolder(tenantId, envKey);
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    return row && row.scope === this.envScope() ? CamelfsContainerDO.envStatus(row) : null;
  }

  /**
   * A VM could not start from this environment's snapshot (expired after 30 days without a restore, or gone): build it
   * again. The boot that failed reports its error; nothing boots the bare image instead.
   */
  async environmentRestoreFailed(tenantId: string, envKey: string, snapshotId: string, error: string): Promise<void> {
    this.assertHolder(tenantId, envKey);
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    if (!row || row.snapshot?.id !== snapshotId) return;
    console.warn(JSON.stringify({ event: "camelfs_env_restore_failed", envKey, error: error.slice(0, 300) }));
    await this.ctx.storage.put(ENV_HOLDER_KEY, { ...row, state: "pending", snapshot: undefined, updatedAt: Date.now() } satisfies EnvHolderRow);
    await this.ctx.storage.setAlarm(Date.now() + 10);
    this.orphanAlarmAt = null;
  }

  /** The holder's alarm: build a pending environment, else destroy a container the build left running. */
  private async environmentAlarm(): Promise<boolean> {
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    if (!row || this.envBuilding) return this.envBuilding;
    if (row.state !== "pending") return false;
    this.envBuilding = true;
    try {
      await this.buildEnvironment(row);
    } finally {
      this.envBuilding = false;
    }
    return true;
  }

  private async buildEnvironment(row: EnvHolderRow): Promise<void> {
    const t0 = Date.now();
    await this.ctx.storage.put(ENV_HOLDER_KEY, { ...row, buildStartedAt: t0 } satisfies EnvHolderRow);
    const finish = async (update: Partial<EnvHolderRow>) => {
      const current = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
      // A newer build (another image) replaced this one meanwhile: keep its row.
      if (!current || current.scope !== row.scope || current.envKey !== row.envKey) return;
      await this.ctx.storage.put(ENV_HOLDER_KEY, { ...current, ...update, updatedAt: Date.now(), buildMs: Date.now() - t0 } satisfies EnvHolderRow);
    };
    const fail = (code: string, message: string, logTail?: string) =>
      finish({ state: "failed", snapshot: undefined, error: { code, message: message.slice(0, 2000), ...(logTail ? { logTail: logTail.slice(-8192) } : {}) } });
    try {
      // The build runs under the agent's own network policy (with the package-manager hosts when it installs packages).
      await this.ctx.storage.put(NETWORK_KEY, row.network ? sandboxAllowedHosts(row.network) : null);
      const install = await this.proxy("/env/install", "POST", JSON.stringify({
        envKey: row.envKey,
        packages: row.spec.packages ?? {},
        setup: row.spec.setup ?? [],
        files: row.spec.files ?? [],
        env: row.spec.env ?? {},
        shellEnv: row.network ? LIMITED_EGRESS_SHELL_ENV : {},
        timeoutS: ENV_INSTALL_TIMEOUT_S,
      }), 60_000);
      if (install.status !== 202) {
        await fail("environment_build_failed", `The sandbox refused the environment build (HTTP ${install.status}): ${install.text.slice(0, 500)}`);
        return;
      }
      let status: { state: string; error?: string; logTail?: string; exitCode?: number; step?: string } = { state: "running" };
      while (status.state === "running") {
        if (Date.now() - t0 > ENV_BUILD_DEADLINE_MS) {
          await fail("environment_build_timeout", `The environment build did not finish within ${Math.round(ENV_BUILD_DEADLINE_MS / 60_000)} minutes (at: ${status.step ?? "start"})`, status.logTail);
          return;
        }
        await new Promise((r) => setTimeout(r, 2_000));
        const res = await this.proxy("/env/status", "GET", undefined, 30_000);
        if (res.status !== 200) throw new Error(`/env/status answered ${res.status}`);
        status = JSON.parse(res.text) as typeof status;
      }
      if (status.state !== "ready") {
        await fail("environment_build_failed", status.error ?? `The environment build ended ${status.state}`, status.logTail);
        return;
      }
      const snapshotter = this.ctx.container as unknown as { snapshotContainer?: (o?: { name?: string }) => Promise<{ id: string; size: number }> };
      if (!snapshotter?.snapshotContainer) {
        await fail("environment_snapshot_unavailable", "This runtime cannot snapshot containers (snapshotContainer)");
        return;
      }
      const snap = await snapshotter.snapshotContainer({ name: row.envKey });
      await finish({ state: "ready", snapshot: { id: snap.id, size: snap.size }, error: undefined });
      console.log(JSON.stringify({ event: "camelfs_env_build_ready", envKey: row.envKey, buildMs: Date.now() - t0, snapshotBytes: snap.size }));
    } catch (err) {
      await fail("environment_build_error", err instanceof Error ? err.message : String(err));
    } finally {
      await this.destroyContainer().catch((err) => console.error("camelfs env build: destroy failed", err));
      await this.ctx.storage.delete(NETWORK_KEY);
    }
  }

  async proxy(
    path: string,
    method: string,
    body?: string,
    timeoutMs?: number,
  ): Promise<{
    status: number;
    text: string;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
  }> {
    const bound = Math.min(Math.max(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, 1_000), PROXY_MAX_TIMEOUT_MS);
    // Alarms interleave with an awaited call, so the watchdog must outlast this call's own bound.
    await this.armOrphanAlarm(bound + 60_000);
    const { container, controlToken, coldStarted, bootMs, execReadyMs } = await this.ensureStarted();
    const tcp = container.getTcpPort(this.port);
    const res = await tcp.fetch(`http://container${path}`, {
      method,
      headers: {
        "X-Camelfs-Daemon-Token": controlToken,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body,
      signal: AbortSignal.timeout(bound),
    });
    const text = await readDaemonResponseText(res);
    await this.armOrphanAlarm();
    return { status: res.status, text, coldStarted, bootMs, execReadyMs };
  }

  /** Owner-driven stop. The orphan alarm stays armed until the destroy succeeded. */
  async destroyContainer(): Promise<void> {
    if (this.ctx.container?.running) {
      await this.ctx.container.destroy();
    }
    this.blobInterceptorRegistered = false;
    this.orphanAlarmAt = null;
    // The alarm on a stopped container is a no-op, so a failed delete here is harmless.
    await this.ctx.storage.deleteAlarm().catch(() => {});
  }
}

/** Time bound for one daemon call: an exec runs for its own timeout plus marshalling grace. */
export function daemonCallTimeoutMs(path: string, payload: unknown): number | undefined {
  if (!path.startsWith("/exec")) return undefined;
  const timeoutS = (payload as { timeoutS?: number } | undefined)?.timeoutS;
  if (typeof timeoutS !== "number" || !(timeoutS > 0)) return undefined;
  return timeoutS * 1000 + EXEC_CALL_GRACE_MS;
}

export async function callContainerDaemon<T>(
  env: Env,
  vmId: string,
  path: string,
  method: "GET" | "POST" = "POST",
  payload?: unknown,
  /**
   * `/mount` only: the VM's network policy, fixed for its life. `prestarted`: `prestartContainer` already bound the
   * container to this VM under this policy and confirmed it, so the mount does not bind it again.
   */
  mount?: { network?: NetworkPolicy | null; prestarted?: boolean },
): Promise<T> {
  const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
  const timeoutMs = daemonCallTimeoutMs(path, payload);
  let status: number;
  let text: string;

  const containerKey = containerKeyForVm(vmId);
  const containerStub = env.CAMELFS_CONTAINER_DO?.get(env.CAMELFS_CONTAINER_DO.idFromName(containerKey));
  // Bind before the VM can start fetching. Later exec/collect/ack calls keep the immutable
  // binding and need no additional inter-DO RPC on their request path.
  if (mount?.network && (env.CAMELFS_CONTAINER_URL || !containerStub)) {
    // A local daemon override or a missing container binding has no egress control: refuse, never run unrestricted.
    throw new ApiError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (containerStub && path === "/mount" && !mount?.prestarted) {
    const bound = await containerStub.initializeLineage(vmId, mount?.network ?? null);
    // A container DO still on code from before network policies ignores the policy and returns nothing.
    assertSandboxPolicyConfirmed("the workspace container", { networkKey: sandboxNetworkKey(mount?.network), accessKey: "" }, {
      networkKey: (bound as { egressKey?: string } | undefined)?.egressKey,
      accessKey: "",
    });
  }

  if (env.CAMELFS_CONTAINER_URL) {
    if (!env.CAMELFS_CONTAINER_TOKEN) {
      throw new ApiError(503, "container_auth_missing", "CAMELFS_CONTAINER_TOKEN is required for the local daemon override");
    }
    const base = env.CAMELFS_CONTAINER_URL.replace(/\/+$/, "");
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(bodyStr !== undefined ? { "Content-Type": "application/json" } : {}),
        // The local router starts one daemon per container, as production runs one container per DO.
        "X-Camel-Vm-Id": containerKey,
        "X-Camelfs-Daemon-Token": env.CAMELFS_CONTAINER_TOKEN,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(Math.min(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, PROXY_MAX_TIMEOUT_MS)),
    });
    status = res.status;
    text = await readDaemonResponseText(res);
  } else if (containerStub) {
    const res = await containerStub.proxy(path, method, bodyStr, timeoutMs);
    status = res.status;
    text = res.text;
  } else {
    throw new ApiError(
      503,
      "compute_not_configured",
      "Neither CAMELFS_CONTAINER_URL nor CAMELFS_CONTAINER_DO binding is configured",
    );
  }

  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (status < 200 || status >= 300) {
    const errObj =
      parsed && typeof parsed === "object" && "error" in parsed
        ? (parsed as { error?: { code?: string; message?: string } }).error
        : undefined;
    throw new ApiError(
      status,
      errObj?.code ?? `container_${status}`,
      errObj?.message ?? (text || `camelfs-cf-containerd HTTP ${status}`),
    );
  }

  return parsed as T;
}

/**
 * A cold boot's container start, begun before the boot's other work (`CamelfsContainerDO.prestart`): binds the container
 * to the VM under its network policy, confirms the egress it echoes (lib/sandbox-policy.ts), and starts it. Its
 * `/mount` then passes `prestarted`. Without a container binding (an external daemon) it does nothing; a limited VM there
 * is refused, as `/mount` refuses it.
 */
export async function prestartContainer(
  env: Env,
  vmId: string,
  network: NetworkPolicy | null,
  environment?: VmEnvironment | null,
  size?: VmSize | null,
): Promise<{ coldStarted: boolean; bootMs: number; execReadyMs: number; hopMs: number; initMs: number } | null> {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (network && (env.CAMELFS_CONTAINER_URL || !ns)) {
    throw new ApiError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (environment && (env.CAMELFS_CONTAINER_URL || !ns)) {
    throw new ApiError(501, "environment_unsupported", "This camelfs deployment cannot boot a VM from an environment's snapshot");
  }
  if (size && (env.CAMELFS_CONTAINER_URL || !ns || !vmSizesSupported(env))) {
    throw new ApiError(501, "vm_size_unsupported", "This camelfs deployment cannot start a VM at a chosen size (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on)");
  }
  if (!ns) return null;
  const calledAt = Date.now();
  // Only a sized VM passes a size: a container DO from before sizes is never sent an argument it does not know.
  const started = size
    ? await ns.get(ns.idFromName(containerKeyForVm(vmId))).prestart(vmId, network, environment ?? null, size)
    : await ns.get(ns.idFromName(containerKeyForVm(vmId))).prestart(vmId, network, environment ?? null);
  // A container DO from before environments (or sizes) ignores the field and echoes none: refused, never the bare
  // image or the default size.
  assertSandboxPolicyConfirmed("the workspace container", {
    networkKey: sandboxNetworkKey(network),
    accessKey: "",
    ...(environment ? { envKey: environment.envKey } : {}),
    ...(size ? { sizeKey: vmSizeKey(size) } : {}),
  }, {
    networkKey: (started as { egressKey?: string } | undefined)?.egressKey,
    accessKey: "",
    envKey: (started as { envKey?: string } | undefined)?.envKey,
    sizeKey: (started as { sizeKey?: string } | undefined)?.sizeKey,
  });
  return {
    coldStarted: started.coldStarted,
    bootMs: started.bootMs,
    execReadyMs: started.execReadyMs,
    // The hop into the container DO (creating it, on a cold boot), by two clocks: indicative, not exact.
    hopMs: Math.max(0, started.enteredAt - calledAt),
    initMs: started.initMs,
  };
}

/** A daemon response is read up to EXEC_OUTPUT_LIMITS.daemonResponseBytes; past that it is an error, not a buffer. */
async function readDaemonResponseText(res: Response): Promise<string> {
  try {
    return await readResponseTextBounded(res, EXEC_OUTPUT_LIMITS.daemonResponseBytes);
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new ApiError(
        502,
        "container_response_too_large",
        `camelfs-cf-containerd response exceeded ${err.maxBytes} bytes`,
      );
    }
    throw err;
  }
}

export async function destroyContainerInstance(env: Env, vmId: string): Promise<void> {
  if (env.CAMELFS_CONTAINER_DO && !env.CAMELFS_CONTAINER_URL) {
    const stub = env.CAMELFS_CONTAINER_DO.get(env.CAMELFS_CONTAINER_DO.idFromName(containerKeyForVm(vmId)));
    await (stub as unknown as CamelfsContainerDO).destroyContainer();
  }
}
