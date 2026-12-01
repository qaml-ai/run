import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ApiError, type Env } from "../types.ts";
import { EXEC_OUTPUT_LIMITS, readResponseTextBounded, ResponseTooLargeError } from "../lib/exec-output.ts";
import { decodeVmLineage, getObject } from "./objects.ts";

declare global {
  namespace Cloudflare {
    interface GlobalProps { mainModule: typeof import("../index.ts"); }
  }
}

const BLOB_HOST = "camelfs.internal";
const BLOB_HEADERS = { "Cache-Control": "private, no-store" };
const DAEMON_PROTOCOL = 3;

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

/** Default bound on one proxied daemon call; execs pass their own (timeout + grace). */
const PROXY_DEFAULT_TIMEOUT_MS = 90_000;
export const PROXY_MAX_TIMEOUT_MS = 20 * 60_000;
/** Marshalling grace an exec call gets on top of the command's own timeout. */
export const EXEC_CALL_GRACE_MS = 30_000;

export class CamelfsContainerDO extends DurableObject<Env> {
  private readonly port = 8080;
  private starting?: Promise<Awaited<ReturnType<CamelfsContainerDO["startContainer"]>>>;
  private blobInterceptorRegistered = false;

  /** Called by the trusted Worker, never by a request originating inside the container. */
  async initializeLineage(vmId: string): Promise<void> {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    const lineage = decodeVmLineage(vmId);
    if (!lineage || !ns || !this.ctx.id.equals(ns.idFromName(vmId))) {
      throw new ApiError(400, "invalid_vm", "VM identity does not match this container");
    }
    const previous = await this.ctx.storage.get<string>("blob-lineage-v1");
    if (previous && previous !== lineage) throw new Error("Container lineage cannot change");
    if (!previous) await this.ctx.storage.put("blob-lineage-v1", lineage);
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
    if (!await lineages.get(lineages.idFromName(lineage)).ownsBlob(hash)) return missing();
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

  private ensureStarted(opts?: { enableInternet?: boolean }) {
    if (!this.starting) {
      this.starting = this.startContainer(opts).finally(() => { this.starting = undefined; });
    }
    return this.starting;
  }

  private async startContainer(opts?: { enableInternet?: boolean }): Promise<{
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
    // Destroy clears interception. Install after any stop and again after a DO code update.
    // Only the platform supplies this DO's identity; VM requests cannot change it.
    if (!container.running || !this.blobInterceptorRegistered) {
      await this.interceptBlobRequests(container);
      this.blobInterceptorRegistered = true;
    }
    if (!container.running) {
      await this.ctx.storage.delete("daemon-protocol");
      controlToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
      await this.ctx.storage.put("daemon-control-token-v1", controlToken);
      const images = (container as unknown as { images?: Record<string, string> }).images;
      const imageRef = images?.camelfs ?? (images ? Object.values(images)[0] : undefined);
      const startOpts: Record<string, unknown> = {
        enableInternet: opts?.enableInternet ?? true,
        env: { CAMELFS_DAEMON_TOKEN: controlToken },
      };
      if (imageRef) {
        startOpts.image = imageRef;
      }
      const instanceType = this.env.CAMELFS_CONTAINER_INSTANCE || "standard-1";
      startOpts.instance = instanceType;
      container.start(startOpts as Parameters<Container["start"]>[0]);

      try {
        const execReadyMs = await this.waitForDaemon(container, t0, controlToken);
        await this.ctx.storage.put("daemon-protocol", DAEMON_PROTOCOL);
        const bootMs = Date.now() - t0;
        // Cold-start latency (container.start to an authenticated daemon /healthz): the largest part of a first bash
        // command when no prewarm hid it. execReadyMs is when the platform first ran a process in the container.
        console.log(JSON.stringify({
          event: "camelfs_container_start",
          vmId: this.ctx.id.name ?? null,
          instance: instanceType,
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

  private async waitForDaemon(container: Container, t0: number, controlToken: string): Promise<number> {
    const containerWithExtras = container as unknown as {
      monitor?: () => Promise<void>;
      exec?: (
        argv: string[],
        opts?: { signal?: AbortSignal; stdout?: string; stderr?: string },
      ) => Promise<{ exitCode: Promise<number> }>;
    };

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

    let execReadyMs = 0;
    if (containerWithExtras.exec) {
      const readyExec = (async () => {
        const proc = await containerWithExtras.exec!(["true"], {
          signal: AbortSignal.timeout(30_000),
          stdout: "ignore",
          stderr: "ignore",
        });
        const rc = await proc.exitCode;
        if (rc !== 0) {
          throw new ApiError(502, "container_exec_failed", `Container startup probe exited with ${rc}`);
        }
      })();
      await (watch ? Promise.race([readyExec, watch]) : readyExec);
      execReadyMs = Date.now() - t0;
    }

    const tcp = container.getTcpPort(this.port);
    const deadline = Date.now() + 15_000;
    let lastErr = "";
    while (Date.now() < deadline) {
      try {
        const res = await tcp.fetch("http://container/healthz", {
          headers: { "X-Camelfs-Daemon-Token": controlToken },
          signal: AbortSignal.timeout(2_000),
        });
        if (res.ok && res.headers.get("X-Camelfs-Daemon-Protocol") === String(DAEMON_PROTOCOL)) {
          await res.body?.cancel().catch(() => {});
          return execReadyMs;
        }
        lastErr = res.ok ? "daemon authentication protocol is missing" : `HTTP ${res.status}`;
        await res.body?.cancel().catch(() => {});
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new ApiError(
      504,
      "container_port_timeout",
      `camelfs-cf-containerd port 8080 not ready after execReady=${execReadyMs}ms: ${lastErr}`,
    );
  }

  private async armOrphanAlarm(minMs = CONTAINER_ORPHAN_IDLE_MS): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + Math.max(minMs, CONTAINER_ORPHAN_IDLE_MS));
  }

  /**
   * Nobody has addressed this container for CONTAINER_ORPHAN_IDLE_MS: its owner lost it (a failed
   * mount, a lost VM row, a swallowed destroy). Destroy it; a destroy that fails re-arms the alarm so
   * the instance is not billed until the platform evicts it.
   */
  async alarm(): Promise<void> {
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
    const { container, controlToken, coldStarted, bootMs, execReadyMs } = await this.ensureStarted({
      enableInternet: true,
    });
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
): Promise<T> {
  const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
  const timeoutMs = daemonCallTimeoutMs(path, payload);
  let status: number;
  let text: string;

  const containerStub = env.CAMELFS_CONTAINER_DO?.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
  // Bind before the VM can start fetching. Later exec/collect/ack calls keep the immutable
  // binding and need no additional inter-DO RPC on their request path.
  if (containerStub && path === "/mount") await containerStub.initializeLineage(vmId);

  if (env.CAMELFS_CONTAINER_URL) {
    if (!env.CAMELFS_CONTAINER_TOKEN) {
      throw new ApiError(503, "container_auth_missing", "CAMELFS_CONTAINER_TOKEN is required for the local daemon override");
    }
    const base = env.CAMELFS_CONTAINER_URL.replace(/\/+$/, "");
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(bodyStr !== undefined ? { "Content-Type": "application/json" } : {}),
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
