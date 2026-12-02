import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ApiError, type Env } from "../types.ts";
import { EXEC_OUTPUT_LIMITS, readResponseTextBounded, ResponseTooLargeError } from "../lib/exec-output.ts";
import { decodeVmLineage, getObject } from "./objects.ts";
import { hostMatches, sandboxAllowedHosts, sandboxNetworkKey, type NetworkPolicy } from "../lib/network-policy.ts";
import { assertSandboxPolicyConfirmed } from "../lib/sandbox-policy.ts";
import type { SandboxEnvironment, SandboxEnvStatus } from "../lib/sandbox-env.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { sendOpsAlert } from "../canary.ts";
import {
  BASE_ARTIFACT_HOST,
  BASE_REFRESH_MS,
  BASE_REGISTRY_NAME,
  BASE_VERIFY_MIN_MS,
  BASE_VERSIONS_ARGV,
  BaseRegistry,
  DAEMON_ENTRYPOINT,
  DAEMON_PROTOCOL,
  STOCK_FINGERPRINT_ARGV,
  STOCK_IMAGE,
  baseBuildScript,
  baseKey,
  baseStatusOf,
  environmentHolderName,
  environmentWorkflowId,
  reportBaseRestoreFailed,
  resolveBaseSnapshot,
  usesBaseSnapshot,
  forgetCachedBase,
  type BaseRef,
  type BaseRow,
  type BaseStatus,
  type BaseVariant,
} from "./base-snapshot.ts";
import { CAMELFS_BASE_MANIFEST } from "./base-manifest.ts";
import { durableTask } from "../lib/durable-task.ts";
import type { BaseWorkflowParams, EnvironmentWorkflowParams } from "./snapshot-workflows.ts";

export { environmentHolderName };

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
/** An environment holder's row (`environmentEnsure`): one per (account, environment). */
const ENV_HOLDER_KEY = "env-holder-v1";
/** The base snapshot a VM's container (or an environment build) starts from ({ key, snapshotId }); absent: the image. */
const BASE_BIND_KEY = "base-bound-v1";
/** A builder container's progress (`baseBuilderStart`, `baseBuilderInstall`). */
const BASE_BUILDER_KEY = "base-builder-v1";
/** The registry's pending verification after a boot reported a failed restore ({ key, snapshotId }). */
const BASE_VERIFY_KEY = "base-verify-v1";
/** A snapshot-mode environment build waits for the base and builds as a Workflow: lost after this long, it starts again. */
const ENV_WORKFLOW_STALE_MS = 40 * 60_000;
/** How long a boot waits for a base snapshot being built before `503 sandbox_base_rebuilding`. */
export const BASE_BOOT_WAIT_MS = 120_000;
/**
 * How long a starting container may take to run the readiness probe and answer `/healthz`, for an image boot, a
 * snapshot restore and the base canary alike. On the pilot some starts took the platform 13-51 s (a snapshot on a
 * host that had not seen it) or 32 s (the image) before our process ran; a 30 s deadline turned them into failures.
 */
export const CONTAINER_READY_TIMEOUT_MS = 120_000;
/** The install's own deadline inside the daemon, and the build's (an alarm handler runs at most 15 minutes). */
const ENV_INSTALL_TIMEOUT_S = 12 * 60;
const ENV_BUILD_DEADLINE_MS = 13 * 60_000;
/** A pending build that has not finished in this long is started again (its alarm was lost). */
const ENV_BUILD_STALE_MS = 16 * 60_000;
/** A failed build is retried on request (saving the agent) at most this often: sessions on a broken one must not rebuild it each time. */
const ENV_RETRY_MIN_MS = 10 * 60_000;

/** A VM's environment: the key it was built under and the snapshot it boots from (`baseKey`: built on the base snapshot). */
export interface VmEnvironment { envKey: string; snapshotId: string; baseKey?: string }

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
  /** `CAMELFS_BASE=snapshot`: the build generation (its Workflow instance) and the base snapshot it was built on. */
  generation?: number;
  workflowId?: string;
  base?: BaseRef;
}
const BLOB_HEADERS = { "Cache-Control": "private, no-store" };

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

/** Which role this DO plays besides a VM container: "environment" (an environment holder); unset for a VM. */
const ROLE_KEY = "role-v1";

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
   * (and so one lineage) for its whole life: a container is single-use, and a second VM is refused. `network` fixes the
   * VM's egress for the container's whole life (every start reads it).
   */
  async initializeLineage(
    vmId: string,
    network?: NetworkPolicy | null,
    environment?: VmEnvironment | null,
    base?: BaseRef | null,
  ): Promise<{ egressKey: string; envKey: string; baseKey: string }> {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    const lineage = decodeVmLineage(vmId);
    if (!lineage || !ns || !this.ctx.id.equals(ns.idFromName(vmId))) {
      throw new ApiError(400, "invalid_vm", "VM identity does not match this container");
    }
    const bound = await this.ctx.storage.get<string>("bound-vm-v1");
    if (bound && bound !== vmId) {
      throw new ApiError(409, "container_already_used", "A container serves one VM only; this one already served another");
    }
    const hosts = network ? sandboxAllowedHosts(network) : null;
    const boundEnv = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
    if (bound && (boundEnv?.envKey ?? "") !== (environment?.envKey ?? "")) {
      throw new ApiError(409, "vm_environment_changed", "A VM's environment cannot change; boot a new VM");
    }
    if (bound && base && (await this.ctx.storage.get<BaseRef>(BASE_BIND_KEY))?.key !== base.key) {
      throw new ApiError(409, "vm_base_changed", "A VM's base snapshot cannot change; boot a new VM");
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
        [NETWORK_KEY]: hosts,
        ...(environment ? { [ENV_BIND_KEY]: environment } : {}),
        ...(base && !environment ? { [BASE_BIND_KEY]: base } : {}),
      });
    }
    // The egress, environment and base this container will start with, echoed so the caller can confirm them
    // (lib/sandbox-policy.ts; `baseKey`: prestartContainer).
    const env = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
    const boundBase = await this.ctx.storage.get<BaseRef>(BASE_BIND_KEY);
    return { egressKey: keyOf(await this.allowedHosts()), envKey: env?.envKey ?? "", baseKey: env?.baseKey ?? boundBase?.key ?? "" };
  }

  /**
   * Binds this container to its VM (`initializeLineage`) and starts it, without mounting: a cold boot calls it at the
   * start of the boot, so the container starts while the lineage takes its lease, flushes its outbox and admits the
   * VM, and the `/mount` that follows finds it running. The egress is fixed by the binding before the container
   * starts, so a limited VM's container never runs with open egress. Under the local daemon override (tests) it only
   * binds. A failed start destroys the container (`startContainer`).
   */
  async prestart(vmId: string, network?: NetworkPolicy | null, environment?: VmEnvironment | null, base?: BaseRef | null): Promise<{
    egressKey: string;
    envKey: string;
    baseKey: string;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
    /** When this DO began the call (its clock), and how long the binding took: the boot logs the hop into it. */
    enteredAt: number;
    initMs: number;
  }> {
    const enteredAt = Date.now();
    const { egressKey, envKey, baseKey } = await this.initializeLineage(vmId, network, environment, base);
    const initMs = Date.now() - enteredAt;
    if (this.env.CAMELFS_CONTAINER_URL) return { egressKey, envKey, baseKey, coldStarted: false, bootMs: 0, execReadyMs: 0, enteredAt, initMs };
    await this.armOrphanAlarm();
    const { coldStarted, bootMs, execReadyMs } = await this.ensureStarted();
    await this.armOrphanAlarm();
    return { egressKey, envKey, baseKey, coldStarted, bootMs, execReadyMs, enteredAt, initMs };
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
    // A container started by older code (no token, or another daemon protocol) is replaced.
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
      const base = environment ? undefined : await this.ctx.storage.get<BaseRef>(BASE_BIND_KEY);
      let bootFrom: "environment" | "base_snapshot" | "image";
      if (environment) {
        // An environment's VM boots from its snapshot, never from the bare image (the platform takes one or the other).
        startOpts.containerSnapshot = { id: environment.snapshotId };
        // A snapshot taken on the base snapshot was started with the daemon as its command: restored, it runs it again.
        if (environment.baseKey) startOpts.entrypoint = DAEMON_ENTRYPOINT;
        bootFrom = "environment";
      } else if (base) {
        startOpts.containerSnapshot = { id: base.snapshotId };
        startOpts.entrypoint = DAEMON_ENTRYPOINT;
        bootFrom = "base_snapshot";
      } else {
        // CAMELFS_BASE=snapshot boots nothing from the image: a container bound without a base is a bug, not a fallback.
        if (usesBaseSnapshot(this.env)) {
          throw new ApiError(500, "sandbox_base_unbound", "CAMELFS_BASE=snapshot: this container was bound without its base snapshot; refused rather than boot the image");
        }
        if (imageRef) startOpts.image = imageRef;
        bootFrom = "image";
      }
      const instanceType = this.env.CAMELFS_CONTAINER_INSTANCE || "standard-1";
      startOpts.instance = instanceType;
      container.start(startOpts as Parameters<Container["start"]>[0]);
      await this.ctx.storage.put(STARTED_EGRESS_KEY, egressKey);

      try {
        // Limited egress: the readiness probe is the CA install itself, so the container is trusted before the daemon
        // counts as ready and the boot pays one exec round trip, not two.
        const execReadyMs = await this.waitForDaemon(
          container, t0, controlToken, allowedHosts ? EGRESS_CA_PROBE : null,
          CONTAINER_READY_TIMEOUT_MS,
        );
        await this.ctx.storage.put("daemon-protocol", DAEMON_PROTOCOL);
        const bootMs = Date.now() - t0;
        // Cold-start latency (container.start to an authenticated daemon /healthz): the largest part of a first bash
        // command. execReadyMs is when the platform first ran a process in the container.
        console.log(JSON.stringify({
          event: "camelfs_container_start",
          vmId: this.ctx.id.name ?? null,
          instance: instanceType,
          ...(environment ? { envKey: environment.envKey, fromSnapshot: true } : {}),
          ...(base ? { baseKey: base.key, fromSnapshot: true } : {}),
          bootFrom,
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
          bootFrom,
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

  private async waitForDaemon(container: Container, t0: number, controlToken: string, probe: EgressCaProbe | null, readyTimeoutMs = CONTAINER_READY_TIMEOUT_MS): Promise<number> {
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
          signal: AbortSignal.timeout(readyTimeoutMs),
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
      const deadline = Date.now() + readyTimeoutMs;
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
    if (role === "base-registry") {
      await this.baseRegistryAlarm();
      return;
    }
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

  /** What an environment's snapshot was made on: the image and daemon protocol, or (snapshot mode) the base key. */
  private async envScope(): Promise<string> {
    if (usesBaseSnapshot(this.env)) return `base:${await baseKey()}|daemon-${DAEMON_PROTOCOL}`;
    return `${this.imageRef() ?? "unnamed-image"}|daemon-${DAEMON_PROTOCOL}`;
  }

  private static envStatus(row: EnvHolderRow): SandboxEnvStatus & { snapshotId?: string; baseKey?: string } {
    return {
      envKey: row.envKey,
      state: row.state,
      updatedAt: row.updatedAt,
      ...(row.error ? { error: row.error } : {}),
      ...(row.state === "ready" && row.snapshot ? { snapshotBytes: row.snapshot.size, snapshotId: row.snapshot.id } : {}),
      ...(row.state === "ready" && row.base ? { baseKey: row.base.key } : {}),
      ...(row.buildMs !== undefined ? { buildMs: row.buildMs } : {}),
    };
  }

  /**
   * Queues a build of `row` (pending): under `CAMELFS_BASE=snapshot` a new generation's `CamelfsEnvironmentWorkflow`
   * instance on the base snapshot, else this holder's own alarm on the image. A Workflow that cannot be created fails
   * the build with that reason.
   */
  private async queueEnvBuild(row: EnvHolderRow, why: string): Promise<EnvHolderRow> {
    if (!usesBaseSnapshot(this.env)) {
      await this.ctx.storage.put(ENV_HOLDER_KEY, row);
      await this.ctx.storage.setAlarm(row.updatedAt + 10);
      this.orphanAlarmAt = null;
      console.log(JSON.stringify({ event: "camelfs_env_build_queued", envKey: row.envKey, scope: row.scope, why }));
      return row;
    }
    const generation = (row.generation ?? 0) + 1;
    const workflowId = await environmentWorkflowId(row.tenantId, row.envKey, await baseKey(), generation);
    const queued: EnvHolderRow = { ...row, generation, workflowId, buildStartedAt: row.updatedAt, base: undefined };
    await this.ctx.storage.put(ENV_HOLDER_KEY, queued);
    try {
      const { created } = await durableTask<EnvironmentWorkflowParams>(this.env, "camelfs_environment").start(workflowId, {
        tenantId: row.tenantId, envKey: row.envKey, generation,
      });
      console.log(JSON.stringify({ event: "camelfs_env_build_queued", envKey: row.envKey, scope: row.scope, why, workflowId, created }));
      return queued;
    } catch (err) {
      const failed: EnvHolderRow = {
        ...queued, state: "failed", updatedAt: Date.now(),
        error: { code: "environment_workflow_unavailable", message: (err instanceof Error ? err.message : String(err)).slice(0, 500) },
      };
      await this.ctx.storage.put(ENV_HOLDER_KEY, failed);
      return failed;
    }
  }

  /**
   * Returns the environment's state and starts its build when there is none for this image (or base) yet (a new
   * environment, a deploy of another image, daemon protocol or base), when `retry` asks again after a failure, or when
   * a pending build was lost. Only the trusted Worker calls it, with the tenant it authenticated.
   */
  async environmentEnsure(input: {
    tenantId: string;
    envKey: string;
    spec: SandboxEnvironment;
    network: NetworkPolicy | null;
    retry?: boolean;
  }): Promise<SandboxEnvStatus & { snapshotId?: string; baseKey?: string }> {
    this.assertHolder(input.tenantId, input.envKey);
    if (this.env.CAMELFS_CONTAINER_URL || !this.ctx.container) {
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }
    await this.ctx.storage.put(ROLE_KEY, "environment");
    const scope = await this.envScope();
    let row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    const now = Date.now();
    const staleAfter = usesBaseSnapshot(this.env) ? ENV_WORKFLOW_STALE_MS : ENV_BUILD_STALE_MS;
    const stale = row?.state === "pending" && !this.envBuilding && now - (row.buildStartedAt ?? row.updatedAt) > staleAfter;
    const retry = row?.state === "failed" && input.retry && now - row.updatedAt >= ENV_RETRY_MIN_MS;
    if (!row || row.scope !== scope || retry || stale) {
      const why = !row ? "new" : row.scope !== scope ? "scope" : retry ? "retry" : "stale";
      row = await this.queueEnvBuild({
        tenantId: input.tenantId, envKey: input.envKey, spec: input.spec, network: input.network, scope, state: "pending", updatedAt: now,
        ...(row?.scope === scope && row.generation ? { generation: row.generation } : {}),
      }, why);
    }
    return CamelfsContainerDO.envStatus(row);
  }

  async environmentStatus(tenantId: string, envKey: string): Promise<(SandboxEnvStatus & { snapshotId?: string; baseKey?: string }) | null> {
    this.assertHolder(tenantId, envKey);
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    return row && row.scope === (await this.envScope()) ? CamelfsContainerDO.envStatus(row) : null;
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
    await this.queueEnvBuild({ ...row, state: "pending", snapshot: undefined, updatedAt: Date.now() }, "restore_failed");
  }

  /**
   * The base snapshot this environment was built on stopped restoring and was rebuilt (`CamelfsBaseWorkflow` fans this
   * out, a batch at a time): build the environment again on the new one, before a boot finds the old one gone.
   */
  async environmentRebase(input: { tenantId: string; envKey: string; base: BaseRef }): Promise<{ queued: boolean }> {
    this.assertHolder(input.tenantId, input.envKey);
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    if (!row || row.state !== "ready" || !row.base || row.base.key !== input.base.key || row.base.snapshotId === input.base.snapshotId) {
      return { queued: false };
    }
    await this.queueEnvBuild({ ...row, state: "pending", updatedAt: Date.now() }, "base_rebuilt");
    return { queued: true };
  }

  /** The holder's alarm (image mode): build a pending environment, else destroy a container the build left running. */
  private async environmentAlarm(): Promise<boolean> {
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    if (!row || this.envBuilding) return this.envBuilding;
    if (row.state !== "pending" || row.workflowId) return false;
    this.envBuilding = true;
    try {
      await this.buildEnvironment(row);
    } finally {
      this.envBuilding = false;
    }
    return true;
  }

  /**
   * Runs the environment's install in the running container (the daemon's /env/install, as the sandbox user) and
   * waits for it. A failed install (the tenant's packages or setup) is an answer, not an exception; a broken container is.
   */
  private async runEnvInstall(row: EnvHolderRow, t0: number): Promise<{ ok: true } | { ok: false; code: string; message: string; logTail?: string }> {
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
      return { ok: false, code: "environment_build_failed", message: `The sandbox refused the environment build (HTTP ${install.status}): ${install.text.slice(0, 500)}` };
    }
    let status: { state: string; error?: string; logTail?: string; exitCode?: number; step?: string } = { state: "running" };
    while (status.state === "running") {
      if (Date.now() - t0 > ENV_BUILD_DEADLINE_MS) {
        return {
          ok: false, code: "environment_build_timeout", logTail: status.logTail,
          message: `The environment build did not finish within ${Math.round(ENV_BUILD_DEADLINE_MS / 60_000)} minutes (at: ${status.step ?? "start"})`,
        };
      }
      await new Promise((r) => setTimeout(r, 2_000));
      const res = await this.proxy("/env/status", "GET", undefined, 30_000);
      if (res.status !== 200) throw new Error(`/env/status answered ${res.status}`);
      status = JSON.parse(res.text) as typeof status;
    }
    if (status.state !== "ready") {
      return { ok: false, code: "environment_build_failed", message: status.error ?? `The environment build ended ${status.state}`, logTail: status.logTail };
    }
    return { ok: true };
  }

  private async snapshotThisContainer(name: string): Promise<{ id: string; size: number }> {
    const snapshotter = this.ctx.container as unknown as { snapshotContainer?: (o?: { name?: string }) => Promise<{ id: string; size: number }> };
    if (!snapshotter?.snapshotContainer) throw new ApiError(501, "environment_snapshot_unavailable", "This runtime cannot snapshot containers (snapshotContainer)");
    const snap = await snapshotter.snapshotContainer({ name });
    return { id: snap.id, size: snap.size };
  }

  /** The image-mode build, in this holder's alarm: install, snapshot, record. */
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
      const installed = await this.runEnvInstall(row, t0);
      if (!installed.ok) {
        await fail(installed.code, installed.message, installed.logTail);
        return;
      }
      let snap: { id: string; size: number };
      try {
        snap = await this.snapshotThisContainer(row.envKey);
      } catch (err) {
        if (err instanceof ApiError && err.code === "environment_snapshot_unavailable") {
          await fail(err.code, err.message);
          return;
        }
        throw err;
      }
      await finish({ state: "ready", snapshot: snap, error: undefined });
      console.log(JSON.stringify({ event: "camelfs_env_build_ready", envKey: row.envKey, buildMs: Date.now() - t0, snapshotBytes: snap.size }));
    } catch (err) {
      await fail("environment_build_error", err instanceof Error ? err.message : String(err));
    } finally {
      await this.destroyContainer().catch((err) => console.error("camelfs env build: destroy failed", err));
      await this.ctx.storage.delete(NETWORK_KEY);
    }
  }

  // ---- Snapshot-mode environment builds: the steps of CamelfsEnvironmentWorkflow ----

  /** This generation's pending row, or an error that ends a superseded build (a newer generation, a changed scope). */
  private async envBuildRow(generation: number): Promise<EnvHolderRow> {
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    if (!row || row.generation !== generation || row.state !== "pending") {
      throw new ApiError(409, "environment_build_superseded", `Environment build generation ${generation} is no longer the pending one`);
    }
    return row;
  }

  /** Starts a fresh build container from the base snapshot under the environment's network policy. */
  async envBuildStart(input: { generation: number; base: BaseRef }): Promise<{ startedMs: number }> {
    const row = await this.envBuildRow(input.generation);
    const t0 = Date.now();
    if (this.ctx.container?.running) await this.destroyContainer();
    await this.ctx.storage.put({ [NETWORK_KEY]: row.network ? sandboxAllowedHosts(row.network) : null, [BASE_BIND_KEY]: input.base });
    await this.ctx.storage.delete(ENV_BIND_KEY);
    await this.armOrphanAlarm(20 * 60_000);
    await this.ensureStarted();
    return { startedMs: Date.now() - t0 };
  }

  async envBuildInstall(input: { generation: number }): Promise<{ ok: boolean; code?: string; message?: string; logTail?: string }> {
    const row = await this.envBuildRow(input.generation);
    // A container lost since the start step is started again from the base snapshot by the install's first call.
    return this.runEnvInstall(row, Date.now());
  }

  async envBuildSnapshot(input: { generation: number }): Promise<{ id: string; size: number }> {
    const row = await this.envBuildRow(input.generation);
    if (!this.ctx.container?.running) throw new Error("the build container is not running");
    const snap = await this.snapshotThisContainer(row.envKey);
    await this.destroyContainer();
    return snap;
  }

  async envBuildRecord(input: { generation: number; snapshot: { id: string; size: number }; base: BaseRef; buildMs: number }): Promise<void> {
    const row = await this.envBuildRow(input.generation);
    await this.ctx.storage.put(ENV_HOLDER_KEY, {
      ...row, state: "ready", snapshot: input.snapshot, base: input.base, error: undefined, updatedAt: Date.now(), buildMs: input.buildMs,
    } satisfies EnvHolderRow);
    await this.ctx.storage.delete([NETWORK_KEY, BASE_BIND_KEY]);
    console.log(JSON.stringify({ event: "camelfs_env_build_ready", envKey: row.envKey, buildMs: input.buildMs, snapshotBytes: input.snapshot.size, baseKey: input.base.key }));
  }

  async envBuildFail(input: { generation: number; code: string; message: string; logTail?: string; buildMs: number }): Promise<void> {
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    await this.ctx.storage.delete([NETWORK_KEY, BASE_BIND_KEY]);
    if (!row || row.generation !== input.generation || row.state !== "pending") return;
    await this.ctx.storage.put(ENV_HOLDER_KEY, {
      ...row, state: "failed", snapshot: undefined, updatedAt: Date.now(), buildMs: input.buildMs,
      error: { code: input.code, message: input.message.slice(0, 2000), ...(input.logTail ? { logTail: input.logTail.slice(-8192) } : {}) },
    } satisfies EnvHolderRow);
    console.warn(JSON.stringify({ event: "camelfs_env_build_failed", envKey: row.envKey, code: input.code }));
  }

  // ---- The base snapshot (CAMELFS_BASE=snapshot; base-snapshot.ts): registry, builder and probe roles ----

  /** Build Workflow instances this registry instance already created or joined (no second create per poll). */
  private readonly baseWorkflowsStarted = new Set<string>();
  private baseRoleWritten = false;

  private async baseRegistry(): Promise<BaseRegistry> {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    if (!ns || !this.ctx.id.equals(ns.idFromName(BASE_REGISTRY_NAME))) {
      throw new ApiError(400, "invalid_base_registry", "This object is not the base snapshot registry");
    }
    if (!this.baseRoleWritten) {
      await this.ctx.storage.put(ROLE_KEY, "base-registry");
      this.baseRoleWritten = true;
    }
    return new BaseRegistry(this.ctx.storage);
  }

  private baseAnalytics(input: { phase: "canary" | "build"; status: "ok" | "rebuilt" | "restore_failed" | "failed"; key: string; generation: number; durationMs: number; error?: string }): void {
    recordCamelRunAnalytics(this.env.ANALYTICS, {
      event: "base_snapshot",
      tenantId: "platform",
      agentId: `base:${input.phase}`,
      runId: `${input.key}-g${input.generation}`,
      status: input.status,
      errorCode: input.status === "ok" || input.status === "rebuilt" ? "" : input.status,
      errorSummary: input.error,
      durationMs: input.durationMs,
    });
  }

  /** Creates (or joins) the row's build Workflow; one that cannot start fails the build with that reason. */
  private async startBaseBuild(registry: BaseRegistry, row: BaseRow): Promise<BaseRow> {
    if (this.baseWorkflowsStarted.has(row.workflowId)) return row;
    try {
      const { created } = await durableTask<BaseWorkflowParams>(this.env, "camelfs_base").start(row.workflowId, {
        key: row.key, generation: row.generation, reason: row.reason, ...(row.variant ? { variant: row.variant } : {}),
      });
      this.baseWorkflowsStarted.add(row.workflowId);
      if (created) {
        console.log(JSON.stringify({ event: "camelfs_base_build_queued", key: row.key, generation: row.generation, reason: row.reason, workflowId: row.workflowId }));
      }
      return row;
    } catch (err) {
      const error = `the build Workflow could not start: ${err instanceof Error ? err.message : String(err)}`;
      await this.baseRecordFailed({ key: row.key, generation: row.generation, error, buildMs: 0 });
      return (await registry.get(row.key)) ?? row;
    }
  }

  /** The key's base (`resolveBaseSnapshot`, the tick, the environment Workflow), building it when there is none yet. */
  async baseEnsure(input: { key: string; reason: string; force?: boolean; variant?: BaseVariant }): Promise<BaseStatus> {
    const registry = await this.baseRegistry();
    if (input.variant && this.env.CAMELFS_BASE_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "Not found");
    const { row, start } = await registry.ensure(input.key, input.reason, Date.now(), { force: input.force, ...(input.variant ? { variant: input.variant } : {}) });
    return baseStatusOf(start ? await this.startBaseBuild(registry, row) : row);
  }

  async baseStatus(input: { key: string }): Promise<BaseStatus | null> {
    const row = await (await this.baseRegistry()).get(input.key);
    return row ? baseStatusOf(row) : null;
  }

  /**
   * The scheduled tick: the current key has a base or is building one (a deploy's new key builds at its first tick),
   * and the canary restores it when asked (hourly) or when the last restore is a week old.
   */
  async baseTick(input: { key: string; canary: boolean }): Promise<{ status: BaseStatus; canary?: { ok: boolean; ms: number; error?: string; rebuilding?: boolean } }> {
    const registry = await this.baseRegistry();
    let status = await this.baseEnsure({ key: input.key, reason: "tick" });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + BASE_REFRESH_MS);
    const row = await registry.get(input.key);
    if (!row || row.state !== "ready" || !(input.canary || Date.now() - (row.lastRestoreAt ?? 0) >= BASE_REFRESH_MS)) return { status };
    const canary = await this.baseCanary(input.key);
    status = baseStatusOf((await registry.get(input.key)) ?? row);
    return { status, canary };
  }

  /**
   * The canary: restores the ready snapshot in a throwaway container and checks the daemon's protocol and digest (a
   * second try before calling it broken). A snapshot that no longer restores (a stock image update, the expiry) is
   * rebuilt now, in the background, then the environments built on it; a boot meanwhile waits for the new one.
   */
  async baseCanary(key: string): Promise<{ ok: boolean; ms: number; error?: string; rebuilding?: boolean }> {
    const registry = await this.baseRegistry();
    const row = await registry.get(key);
    if (!row || row.state !== "ready" || !row.snapshot) return { ok: false, ms: 0, error: `no ready base snapshot (${row?.state ?? "none"})` };
    const snapshotId = row.snapshot.id;
    const t0 = Date.now();
    let probe = await this.probeBase(snapshotId);
    if (!probe.ok) probe = await this.probeBase(snapshotId);
    const ms = Date.now() - t0;
    await registry.recordCanary(key, { ok: probe.ok, ms, error: probe.error, snapshotId });
    this.baseAnalytics({ phase: "canary", status: probe.ok ? "ok" : "restore_failed", key, generation: row.generation, durationMs: ms, error: probe.error });
    console.log(JSON.stringify({ event: "camelfs_base_canary", key, generation: row.generation, ok: probe.ok, ms, ...(probe.error ? { error: probe.error.slice(0, 300) } : {}) }));
    if (probe.ok) return { ok: true, ms };
    const { row: next, start } = await registry.invalidate(key, snapshotId, "canary_restore_failed");
    if (start && next) await this.startBaseBuild(registry, next);
    await sendOpsAlert(this.env, "ops.base_snapshot_restore_failed", `base:${key}:g${row.generation}`, {
      key, generation: row.generation, snapshotId, error: probe.error ?? "unknown", rebuilding: start,
    });
    return { ok: false, ms, error: probe.error, rebuilding: start };
  }

  private probeBase(snapshotId: string): Promise<{ ok: boolean; ms: number; error?: string }> {
    const ns = this.env.CAMELFS_CONTAINER_DO!;
    return ns.get(ns.idFromName(`base-probe:${crypto.randomUUID()}`)).baseProbe({ snapshotId });
  }

  /** A boot could not start from the snapshot: test it soon (at most every 5 minutes), in the registry's alarm. */
  async baseRestoreFailed(input: { key: string; snapshotId: string; error: string }): Promise<void> {
    const registry = await this.baseRegistry();
    const row = await registry.get(input.key);
    if (!row || row.state !== "ready" || row.snapshot?.id !== input.snapshotId) return;
    const at = `base-verify-at:${input.key}`;
    if (Date.now() - ((await this.ctx.storage.get<number>(at)) ?? 0) < BASE_VERIFY_MIN_MS) return;
    await this.ctx.storage.put({ [at]: Date.now(), [BASE_VERIFY_KEY]: { key: input.key } });
    console.warn(JSON.stringify({ event: "camelfs_base_restore_reported", key: input.key, generation: row.generation, error: input.error.slice(0, 300) }));
    await this.ctx.storage.setAlarm(Date.now() + 10);
  }

  /** The registry's alarm: a verification a boot asked for, else the weekly refresh restore (the 30-day TTL). */
  private async baseRegistryAlarm(): Promise<void> {
    const registry = await this.baseRegistry();
    const verify = await this.ctx.storage.get<{ key: string }>(BASE_VERIFY_KEY);
    await this.ctx.storage.delete(BASE_VERIFY_KEY);
    try {
      const key = verify?.key ?? (usesBaseSnapshot(this.env) ? await baseKey() : null);
      const row = key ? await registry.get(key) : undefined;
      if (key && row?.state === "ready" && (verify || Date.now() - (row.lastRestoreAt ?? 0) >= BASE_REFRESH_MS - 3600_000)) {
        await this.baseCanary(key);
      }
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + BASE_REFRESH_MS);
    }
  }

  /** The base Workflow's "record snapshot" step. A superseded generation's snapshot is not recorded. */
  async baseRecordReady(input: {
    key: string; generation: number; snapshot: { id: string; size: number }; stock?: string; versions?: string; buildMs: number;
  }): Promise<{ recorded: boolean; rebuildEnvironments: boolean }> {
    const registry = await this.baseRegistry();
    const result = await registry.recordReady(input);
    if (result.recorded) {
      // The weekly refresh restore runs from the registry's own alarm, cron trigger or not.
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + BASE_REFRESH_MS);
      this.baseAnalytics({ phase: "build", status: input.generation > 1 ? "rebuilt" : "ok", key: input.key, generation: input.generation, durationMs: input.buildMs });
      console.log(JSON.stringify({
        event: "camelfs_base_build_ready", key: input.key, generation: input.generation, buildMs: input.buildMs,
        snapshotBytes: input.snapshot.size, stock: input.stock, versions: input.versions, rebuildEnvironments: result.rebuildEnvironments,
      }));
    }
    return result;
  }

  /** The base Workflow's failure step: the build failed after its retries. Boots get `503 sandbox_base_failed`. */
  async baseRecordFailed(input: { key: string; generation: number; error: string; buildMs: number }): Promise<void> {
    const registry = await this.baseRegistry();
    if (!(await registry.recordFailed(input.key, input.generation, input.error))) return;
    this.baseAnalytics({ phase: "build", status: "failed", key: input.key, generation: input.generation, durationMs: input.buildMs, error: input.error });
    console.error(JSON.stringify({ event: "camelfs_base_build_failed", key: input.key, generation: input.generation, error: input.error.slice(0, 500) }));
    await sendOpsAlert(this.env, "ops.base_snapshot_build_failed", `base:${input.key}:g${input.generation}`, {
      key: input.key, generation: input.generation, error: input.error.slice(0, 1000),
    });
  }

  async baseEnvironments(): Promise<Array<{ tenantId: string; envKey: string }>> {
    return (await this.baseRegistry()).environments();
  }

  async baseRegisterEnvironment(input: { tenantId: string; envKey: string }): Promise<void> {
    await (await this.baseRegistry()).registerEnvironment(input.tenantId, input.envKey);
  }

  /** Pilot test hook (`CAMELFS_BASE_TEST_HOOKS=true`): the ready base points at a snapshot id that does not exist. */
  async baseTestInvalidate(input: { key: string }): Promise<BaseStatus> {
    if (this.env.CAMELFS_BASE_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "Not found");
    const registry = await this.baseRegistry();
    const row = await registry.replaceSnapshotIdForTest(input.key, crypto.randomUUID());
    forgetCachedBase();
    return baseStatusOf(row);
  }

  /**
   * Test hook (`bench-boot`): one fresh container start, from the base snapshot or the image, instrumented for a
   * platform report: when `start()` returned, when `monitor()` settled and how, when the readiness exec answered (or
   * why not), when the daemon's /healthz first answered, the DO's colo, and `inspect()` before and after. Each is
   * awaited on its own up to `readyTimeoutMs`, so a slow start and a hung one look different.
   */
  async baseBenchBoot(input: { from: "snapshot" | "image"; snapshotId?: string; readyTimeoutMs?: number }): Promise<Record<string, unknown>> {
    if (this.env.CAMELFS_BASE_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "Not found");
    const c = this.ctx.container;
    if (!c) throw new ApiError(500, "container_unavailable", "ctx.container is not bound");
    if (c.running) await c.destroy();
    const deadlineMs = Math.min(Math.max(input.readyTimeoutMs ?? 30_000, 5_000), 180_000);
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    const opts: Record<string, unknown> = {
      enableInternet: true,
      instance: this.env.CAMELFS_CONTAINER_INSTANCE || "standard-1",
      env: { CAMELFS_DAEMON_TOKEN: token },
    };
    if (input.from === "image") opts.image = this.imageRef();
    else Object.assign(opts, { containerSnapshot: { id: input.snapshotId }, entrypoint: DAEMON_ENTRYPOINT });
    const ext = c as unknown as {
      monitor?: () => Promise<unknown>;
      inspect?: () => Promise<unknown>;
      exec: (a: string[], o: unknown) => Promise<{ exitCode: Promise<number> }>;
    };
    const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
    const inspect = async () => {
      try {
        if (!ext.inspect) return "no inspect()";
        const timeout = new Promise<string>((r) => setTimeout(() => r("inspect() did not answer in 10 s"), 10_000));
        return JSON.parse(JSON.stringify(await Promise.race([ext.inspect(), timeout])));
      } catch (e) {
        return `inspect failed: ${msg(e)}`;
      }
    };
    const colo = await fetch("https://cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(5_000) })
      .then(async (r) => /colo=(\w+)/.exec(await r.text())?.[1] ?? "?").catch(() => "?");
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const out: Record<string, unknown> = { doId: this.ctx.id.toString(), colo, startedAt, deadlineMs };
    try {
      c.start(opts as Parameters<Container["start"]>[0]);
      out.startReturnedMs = Date.now() - t0;
    } catch (e) {
      out.startError = msg(e);
      return { ...out, bootMs: Date.now() - t0 };
    }
    let monitorMs: number | undefined;
    const monitor = ext.monitor?.().then(
      () => { monitorMs = Date.now() - t0; out.monitor = `exited at ${monitorMs} ms`; },
      (e: unknown) => { monitorMs = Date.now() - t0; out.monitor = `rejected at ${monitorMs} ms: ${msg(e)}`; },
    );
    void monitor;
    const execP = (async () => {
      try {
        const p = await ext.exec(READY_PROBE_ARGV, { signal: AbortSignal.timeout(deadlineMs), stdout: "ignore", stderr: "ignore" });
        out.execStartedMs = Date.now() - t0;
        const rc = await p.exitCode;
        out.execAnsweredMs = Date.now() - t0;
        out.execExit = rc;
      } catch (e) {
        out.execError = `at ${Date.now() - t0} ms: ${msg(e)}`;
      }
    })();
    const healthP = (async () => {
      const tcp = c.getTcpPort(this.port);
      let tries = 0;
      let last = "";
      while (Date.now() - t0 < deadlineMs && monitorMs === undefined) {
        tries++;
        try {
          const res = await tcp.fetch("http://container/healthz", { headers: { "X-Camelfs-Daemon-Token": token }, signal: AbortSignal.timeout(2_000) });
          await res.body?.cancel().catch(() => {});
          if (res.ok) {
            out.healthzMs = Date.now() - t0;
            out.protocol = res.headers.get("X-Camelfs-Daemon-Protocol");
            break;
          }
          last = `HTTP ${res.status}`;
        } catch (e) {
          last = msg(e);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      out.healthzTries = tries;
      if (out.healthzMs === undefined) out.healthzLastError = last;
    })();
    out.inspectEarly = await new Promise((r) => setTimeout(r, 1_000)).then(inspect);
    await Promise.all([execP, healthP]);
    out.inspectEnd = await inspect();
    out.bootMs = Date.now() - t0;
    out.ok = out.healthzMs !== undefined && out.execExit === 0;
    out.finishedAt = new Date().toISOString();
    await this.destroyContainer().catch(() => {});
    return out;
  }

  /** Test hook: `baseBenchBoot` in the background (a boot may outlast a request), its result kept for `baseBenchResult`. */
  async baseBenchStart(input: { from: "snapshot" | "image"; snapshotId?: string; readyTimeoutMs?: number }): Promise<{ started: true }> {
    if (this.env.CAMELFS_BASE_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "Not found");
    await this.ctx.storage.delete("bench-result-v1");
    this.ctx.waitUntil(this.baseBenchBoot(input).then(
      (r) => this.ctx.storage.put("bench-result-v1", r),
      (e: unknown) => this.ctx.storage.put("bench-result-v1", { ok: false, error: e instanceof Error ? e.message : String(e) }),
    ));
    return { started: true };
  }

  async baseBenchResult(): Promise<Record<string, unknown> | null> {
    if (this.env.CAMELFS_BASE_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "Not found");
    return (await this.ctx.storage.get<Record<string, unknown>>("bench-result-v1")) ?? null;
  }

  private async execCapture(argv: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const c = this.ctx.container as unknown as {
      exec: (a: string[], o: unknown) => Promise<{ output: () => Promise<{ exitCode: number; stdout?: Uint8Array; stderr?: Uint8Array }> }>;
    };
    const proc = await c.exec(argv, { signal: AbortSignal.timeout(timeoutMs) });
    const out = await proc.output();
    const dec = new TextDecoder();
    return { exitCode: out.exitCode, stdout: dec.decode(out.stdout ?? new Uint8Array()), stderr: dec.decode(out.stderr ?? new Uint8Array()) };
  }

  /**
   * The base Workflow's "start builder container" step: a fresh stock container whose only reachable host is the
   * artifact gateway, and the stock image's fingerprint (Cloudflare updates it without notice; each build records it).
   */
  async baseBuilderStart(): Promise<{ stock: string; startMs: number }> {
    const c = this.ctx.container;
    if (!c) throw new ApiError(500, "container_unavailable", "ctx.container is not bound");
    const t0 = Date.now();
    if (c.running) await c.destroy();
    await this.ctx.storage.put(ROLE_KEY, "base-builder");
    await this.ctx.storage.delete(BASE_BUILDER_KEY);
    await c.interceptOutboundHttp(BASE_ARTIFACT_HOST, this.ctx.exports.CamelfsBaseArtifactGateway({}));
    c.start({
      image: STOCK_IMAGE,
      enableInternet: false,
      instance: this.env.CAMELFS_CONTAINER_INSTANCE || "standard-1",
      entrypoint: ["sleep", "infinity"],
    } as Parameters<Container["start"]>[0]);
    // A builder the Workflow lost is destroyed by the orphan alarm.
    await this.armOrphanAlarm(20 * 60_000);
    const fp = await this.execCapture(STOCK_FINGERPRINT_ARGV, 120_000);
    if (fp.exitCode !== 0) throw new Error(`reading the stock image exited ${fp.exitCode}: ${fp.stderr.slice(-500)}`);
    await this.ctx.storage.put(BASE_BUILDER_KEY, { installAttempted: false, installed: false });
    return { stock: fp.stdout.trim().split("\n").join(" ").slice(0, 300), startMs: Date.now() - t0 };
  }

  /** The "install and verify" step (`baseBuildScript`). A retry starts over in a fresh container. */
  async baseBuilderInstall(input: { key: string; variant?: BaseVariant }): Promise<{ versions: string; installMs: number }> {
    let state = await this.ctx.storage.get<{ installAttempted: boolean; installed: boolean }>(BASE_BUILDER_KEY);
    if (!this.ctx.container?.running || !state || state.installAttempted) {
      await this.baseBuilderStart();
      state = { installAttempted: false, installed: false };
    }
    await this.ctx.storage.put(BASE_BUILDER_KEY, { installAttempted: true, installed: false });
    const t0 = Date.now();
    const run = await this.execCapture(["sh", "-c", baseBuildScript(input.key, { ...(input.variant ? { variant: input.variant } : {}) })], 12 * 60_000);
    if (run.exitCode !== 0) throw new Error(`the base build exited ${run.exitCode}: ${(run.stderr || run.stdout).slice(-2000)}`);
    const versions = await this.execCapture(BASE_VERSIONS_ARGV, 60_000);
    await this.ctx.storage.put(BASE_BUILDER_KEY, { installAttempted: true, installed: true });
    return { versions: versions.stdout.trim().slice(0, 2000), installMs: Date.now() - t0 };
  }

  /** The "snapshot" step: the installed builder's snapshot; the builder is destroyed after it. */
  async baseBuilderSnapshot(input: { name: string }): Promise<{ id: string; size: number }> {
    const state = await this.ctx.storage.get<{ installed: boolean }>(BASE_BUILDER_KEY);
    if (!this.ctx.container?.running || !state?.installed) throw new Error("the builder container lost its install before the snapshot");
    const snap = await this.snapshotThisContainer(input.name);
    await this.destroyContainer();
    await this.ctx.storage.delete(BASE_BUILDER_KEY);
    return snap;
  }

  /**
   * A throwaway restore of `snapshotId` (the canary, and every new build's "verify restore" step): the daemon answers
   * /healthz at this Worker's protocol and is the compiled binary. Never throws; always destroys the container.
   */
  async baseProbe(input: { snapshotId: string }): Promise<{ ok: boolean; ms: number; error?: string }> {
    const c = this.ctx.container;
    const t0 = Date.now();
    if (!c) return { ok: false, ms: 0, error: "ctx.container is not bound" };
    try {
      if (c.running) await c.destroy();
      const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
      c.start({
        containerSnapshot: { id: input.snapshotId },
        entrypoint: DAEMON_ENTRYPOINT,
        enableInternet: false,
        instance: this.env.CAMELFS_CONTAINER_INSTANCE || "standard-1",
        env: { CAMELFS_DAEMON_TOKEN: token },
      } as unknown as Parameters<Container["start"]>[0]);
      await this.waitForDaemon(c, t0, token, null, CONTAINER_READY_TIMEOUT_MS);
      const d = await this.execCapture([DAEMON_BINARY, "digest"], 30_000);
      const digest = d.stdout.trim();
      if (d.exitCode !== 0 || digest !== CAMELFS_BASE_MANIFEST.daemon.sha256) {
        return { ok: false, ms: Date.now() - t0, error: `the restored daemon is ${digest || `unreadable (exit ${d.exitCode})`}, not ${CAMELFS_BASE_MANIFEST.daemon.sha256}` };
      }
      return { ok: true, ms: Date.now() - t0 };
    } catch (err) {
      return { ok: false, ms: Date.now() - t0, error: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
    } finally {
      await this.destroyContainer().catch(() => {});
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

  const containerStub = env.CAMELFS_CONTAINER_DO?.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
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
        "X-Camel-Vm-Id": vmId,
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
): Promise<{ coldStarted: boolean; bootMs: number; execReadyMs: number; hopMs: number; initMs: number; baseWaitMs?: number } | null> {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (network && (env.CAMELFS_CONTAINER_URL || !ns)) {
    throw new ApiError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (environment && (env.CAMELFS_CONTAINER_URL || !ns)) {
    throw new ApiError(501, "environment_unsupported", "This camelfs deployment cannot boot a VM from an environment's snapshot");
  }
  if (!ns) return null;
  // CAMELFS_BASE=snapshot: a VM without an environment boots from the base snapshot (an environment's snapshot was
  // built on it). Usually the isolate's cached handle; a base being built is waited for, then refused, never replaced.
  const baseAt = Date.now();
  const base = !environment && usesBaseSnapshot(env) ? await resolveBaseSnapshot(env, BASE_BOOT_WAIT_MS) : null;
  const baseWaitMs = Date.now() - baseAt;
  const calledAt = Date.now();
  let started: Awaited<ReturnType<CamelfsContainerDO["prestart"]>>;
  try {
    started = await ns.get(ns.idFromName(vmId)).prestart(vmId, network, environment ?? null, base);
  } catch (err) {
    const code = String((err as { code?: string })?.code ?? err);
    if (base && /container_start_failed|container_exited/.test(code)) {
      // The base snapshot may be gone (Cloudflare updated the stock image, or it expired): the registry tests it and
      // rebuilds it if so. This boot fails with that status; the next ones wait for the rebuild.
      await reportBaseRestoreFailed(env, base, err instanceof Error ? err.message : String(err)).catch(() => {});
      throw new ApiError(503, "sandbox_base_restore_failed",
        `The workspace container could not start from the sandbox base snapshot (${err instanceof Error ? err.message.slice(0, 200) : code}); ` +
        "camelRun is checking it and rebuilds it if needed; retry shortly");
    }
    throw err;
  }
  // A container DO from before environments ignores the environment and echoes none: refused, never the bare image.
  assertSandboxPolicyConfirmed("the workspace container", { networkKey: sandboxNetworkKey(network), accessKey: "", ...(environment ? { envKey: environment.envKey } : {}) }, {
    networkKey: (started as { egressKey?: string } | undefined)?.egressKey,
    accessKey: "",
    envKey: (started as { envKey?: string } | undefined)?.envKey,
  });
  // Likewise a container DO from before base snapshots would boot the image: the base it bound must be echoed.
  if (base && (started as { baseKey?: string } | undefined)?.baseKey !== base.key) {
    throw new ApiError(503, "sandbox_base_unconfirmed",
      `the workspace container did not confirm the sandbox base snapshot ${base.key}; refused rather than boot another image. Retry: a rollout may be in progress`);
  }
  return {
    coldStarted: started.coldStarted,
    bootMs: started.bootMs,
    execReadyMs: started.execReadyMs,
    // The hop into the container DO (creating it, on a cold boot), by two clocks: indicative, not exact.
    hopMs: Math.max(0, started.enteredAt - calledAt),
    initMs: started.initMs,
    ...(base ? { baseWaitMs } : {}),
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
    const stub = env.CAMELFS_CONTAINER_DO.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
    await (stub as unknown as CamelfsContainerDO).destroyContainer();
  }
}
