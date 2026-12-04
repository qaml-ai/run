import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { ConflictError, BadRequestError, ProviderError, runApiEffect, ServiceUnavailableError, UpstreamTimeoutError, type DomainError } from "../effect/errors.ts";
import { bytesToHex } from "../crypto.ts";
import { ApiError, type Env } from "../types.ts";
import { decodeVmLineage, getObject } from "./objects.ts";
import { sandboxEgress, sandboxEgressKey, type NetworkPolicy, type SandboxEgress } from "../lib/network-policy.ts";
import { egressKeyWithSecrets, normalizeEgressSecretsEffect, type EgressSecretsProps } from "../lib/egress-secrets.ts";
import { deploymentVmSize, isVmSize, VM_SIZES, vmSizeKey, vmSizesSupported, vmStartInstance, type VmSize } from "../lib/vm-size.ts";
import { BLOB_HEADERS, missingBlobResponse } from "./gateway.ts";
import { DAEMON_PROTOCOL, containerIo, legacyCamelfsError, PROXY_DEFAULT_TIMEOUT_MS, PROXY_MAX_TIMEOUT_MS, readDaemonResponseText } from "./container-daemon.ts";

/** The VM's sandbox allowed hosts (sorted), or null for unrestricted; fixed by `initializeLineage`. */
const NETWORK_KEY = "egress-allowed-hosts-v1";
/**
 * A denylist VM's blocked hosts (sorted; absent for an allowlist or unrestricted). NETWORK_KEY is then [], so code from
 * before denylists, which reads only NETWORK_KEY, starts the container with no host allowed: closed, never open.
 */
const BLOCKED_KEY = "egress-blocked-hosts-v1";
/** The egress the running container was started with ("" unrestricted, `limited:<hosts>`, `blocked:<hosts>`, `|secrets:…` with vault variables). */
const STARTED_EGRESS_KEY = "egress-started-v1";
/** A holder's build container that continues from its system packages' snapshot ({ id }); absent: the bare image. */
const ENV_BUILD_BASE_KEY = "env-build-base-v1";
/** Which role this DO plays besides a VM container: "environment" (an environment holder); unset for a VM. */
export const ROLE_KEY = "role-v1";

/** The VM's vault environment variables ({ tenantId, bindings }, no secret), fixed by `initializeLineage`; absent: none. */
const EGRESS_SECRETS_KEY = "egress-secrets-v1";
/** The environment a VM's container boots from ({ envKey, snapshotId }), fixed by `initializeLineage`; absent: bare image. */
const ENV_BIND_KEY = "env-bound-v1";
/** The instance type a VM's container starts at (lib/vm-size.ts), fixed by `initializeLineage`; absent: CAMELFS_CONTAINER_INSTANCE. */
const SIZE_BIND_KEY = "size-bound-v1";
/**
 * How long a starting container may take to run the readiness probe and answer `/healthz`, from the image or from an
 * environment's snapshot. On the pilot some starts took the platform 13-51 s (an environment snapshot on a host that
 * had not seen it) or 32 s (the image) before our process ran; a 30 s deadline turned them into failures.
 */
export const CONTAINER_READY_TIMEOUT_MS = 120_000;

/** A VM's environment: the key it was built under and the snapshot it boots from. */
export interface VmEnvironment { envKey: string; snapshotId: string }

/** Where a limited-network container's interception CA is installed, world-readable, for the tenant's runtimes. */
export const EGRESS_CA_PATH = "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt";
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

const DAEMON_PORT = 8080;
const WARM_START = { coldStarted: false, bootMs: 0, execReadyMs: 0 };
const CONTAINER_ORPHAN_IDLE_MS = 10 * 60_000;
const CONTAINER_ORPHAN_DESTROY_RETRY_MS = 60_000;
/** A call does not rewrite an armed orphan alarm that is at most this much earlier than it would set. */
const CONTAINER_ORPHAN_REARM_SLACK_MS = 60_000;

interface ContainerHooks {
  interceptBlobRequests(container: Pick<Container, "interceptOutboundHttp">): Promise<void>;
  interceptEgress(container: Pick<Container, "interceptAllOutboundHttp" | "interceptOutboundHttps">, egress: SandboxEgress | null, secrets: EgressSecretsProps | null): Promise<void>;
  environmentAlarm(): Effect.Effect<boolean, DomainError>;
}

export class ContainerLifecycle {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private readonly hooks: ContainerHooks;

  constructor(ctx: DurableObjectState, env: Env, hooks: ContainerHooks) {
    this.ctx = ctx;
    this.env = env;
    this.hooks = hooks;
  }
  private starting?: Promise<Awaited<ReturnType<ContainerLifecycle["startContainer"]>>>;
  private blobInterceptorRegistered = false;
  /** The orphan alarm this instance last armed (null: unknown, e.g. after an eviction); see armOrphanAlarm. */
  private orphanAlarmAt: number | null = null;

  resetOrphanAlarm(): void {
    this.orphanAlarmAt = null;
  }

  /**
   * Called by the trusted Worker, never by a request originating inside the container. Binds this container to one VM
   * (and so one lineage) for its whole life: a container is single-use, and a second VM is refused. `network` fixes the
   * VM's egress for the container's whole life (every start reads it).
   */
  readonly initializeLineage = Effect.fn("CamelfsContainer.initializeLineage")(function*(this: ContainerLifecycle,
    vmId: string,
    network?: NetworkPolicy | null,
    environment?: VmEnvironment | null,
    size?: VmSize | null,
    secrets?: EgressSecretsProps | null,
  ) {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    const lineage = decodeVmLineage(vmId);
    if (!lineage || !ns || !this.ctx.id.equals(ns.idFromName(vmId))) {
      return yield* new BadRequestError({ code: "invalid_vm", message: "VM identity does not match this container" });
    }
    const bound = yield* Effect.promise(() => this.ctx.storage.get<string>("bound-vm-v1"));
    if (bound && bound !== vmId) {
      return yield* new ConflictError({ code: "container_already_used", message: "A container serves one VM only; this one already served another" });
    }
    const egress = network ? sandboxEgress(network) : null;
    if (size !== undefined && size !== null && !isVmSize(size)) return yield* new BadRequestError({ code: "invalid_instance_type", message: `instance type must be one of ${VM_SIZES.join(", ")}` });
    // The deployment's default runs anywhere; another size needs CAMELFS_VM_SIZES=on.
    if (size && size !== deploymentVmSize(this.env) && !vmSizesSupported(this.env)) {
      return yield* legacyCamelfsError(501, "instance_type_unsupported", "This camelfs deployment cannot start a VM at a chosen instance type (CAMELFS_VM_SIZES is not on)");
    }
    const bindings = yield* normalizeEgressSecretsEffect(secrets?.bindings);
    if (bindings && !secrets?.tenantId) return yield* new BadRequestError({ code: "invalid_vm", message: "Vault variables need the VM's tenant" });
    const secretsBound: EgressSecretsProps | null = bindings ? { tenantId: secrets!.tenantId, bindings } : null;
    const boundEnv = yield* Effect.promise(() => this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY));
    if (bound && (boundEnv?.envKey ?? "") !== (environment?.envKey ?? "")) {
      return yield* new ConflictError({ code: "vm_environment_changed", message: "A VM's environment cannot change; boot a new VM" });
    }
    if (bound && size !== undefined && vmSizeKey(yield* Effect.promise(() => this.boundSize())) !== vmSizeKey(size)) {
      return yield* new ConflictError({ code: "vm_instance_type_changed", message: "A VM's instance type cannot change; boot a new VM" });
    }
    const previous = yield* Effect.promise(() => this.ctx.storage.get<string>("blob-lineage-v1"));
    if (previous && previous !== lineage) throw new Error("Container lineage cannot change");
    if (bound) {
      const current = yield* Effect.promise(() => this.readEgress());
      if (current.key !== egressKeyWithSecrets(sandboxEgressKey(egress), secretsBound?.bindings)) {
        return yield* new ConflictError({ code: "vm_network_changed", message: "A VM's network policy and vault variables cannot change; boot a new VM" });
      }
      if (secretsBound && current.secrets?.tenantId !== secretsBound.tenantId) {
        return yield* new ConflictError({ code: "vm_network_changed", message: "A VM's vault variables belong to its tenant" });
      }
    }
    if (!previous) yield* Effect.promise(() => this.ctx.storage.put("blob-lineage-v1", lineage));
    if (!bound) {
      yield* Effect.promise(() => this.ctx.storage.put({
        "bound-vm-v1": vmId,
        [NETWORK_KEY]: egress ? egress.allowedHosts : null,
        ...(egress?.blockedHosts?.length ? { [BLOCKED_KEY]: egress.blockedHosts } : {}),
        ...(environment ? { [ENV_BIND_KEY]: environment } : {}),
        ...(size ? { [SIZE_BIND_KEY]: size } : {}),
        ...(secretsBound ? { [EGRESS_SECRETS_KEY]: secretsBound } : {}),
      }));
    }
    // The egress, environment and size this container will start with, echoed so the caller can confirm them
    // (lib/sandbox-policy.ts). A caller that names no size confirms only what it names.
    const env = yield* Effect.promise(() => this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY));
    return {
      egressKey: (yield* Effect.promise(() => this.readEgress())).key,
      envKey: env?.envKey ?? "",
      sizeKey: vmSizeKey(yield* Effect.promise(() => this.boundSize())),
    };
  });

  /**
   * Binds this container to its VM (`initializeLineage`) and starts it, without mounting: a cold boot calls it at the
   * start of the boot, so the container starts while the lineage takes its lease, flushes its outbox and admits the
   * VM, and the `/mount` that follows finds it running. The egress is fixed by the binding before the container
   * starts, so a limited VM's container never runs with open egress. Under the local daemon override (tests) it only
   * binds. A failed start destroys the container (`startContainer`).
   */
  readonly prestart = Effect.fn("CamelfsContainer.prestart")(function*(this: ContainerLifecycle,
    vmId: string,
    network?: NetworkPolicy | null,
    environment?: VmEnvironment | null,
    size?: VmSize | null,
    secrets?: EgressSecretsProps | null,
  ): Effect.fn.Return<{
    egressKey: string;
    envKey: string;
    sizeKey: string;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
    /** When this DO began the call (its clock), and how long the binding took: the boot logs the hop into it. */
    enteredAt: number;
    initMs: number;
  }, DomainError> {
    const enteredAt = yield* Clock.currentTimeMillis;
    const policy = yield* this.initializeLineage(vmId, network, environment, size, secrets);
    const initMs = (yield* Clock.currentTimeMillis) - enteredAt;
    if (this.env.CAMELFS_CONTAINER_URL) return { ...policy, ...WARM_START, enteredAt, initMs };
    yield* this.armOrphanAlarm();
    const { coldStarted, bootMs, execReadyMs } = yield* this.ensureStarted();
    yield* this.armOrphanAlarm();
    return { ...policy, coldStarted, bootMs, execReadyMs, enteredAt, initMs };
  });

  /** The size this VM's container starts at, or null for the deployment's instance type. */
  private async boundSize(): Promise<VmSize | null> {
    const size = await this.ctx.storage.get<string>(SIZE_BIND_KEY);
    return isVmSize(size) ? size : null;
  }

  /** A build stage's egress and the snapshot it restores, if it continues a system build. */
  async prepareEnvironmentBuild(egress: SandboxEgress | null, base?: { id: string }): Promise<void> {
    await this.ctx.storage.put(NETWORK_KEY, egress ? egress.allowedHosts : null);
    if (egress?.blockedHosts?.length) await this.ctx.storage.put(BLOCKED_KEY, egress.blockedHosts);
    else await this.ctx.storage.delete(BLOCKED_KEY);
    if (base) await this.ctx.storage.put(ENV_BUILD_BASE_KEY, { id: base.id });
    else await this.ctx.storage.delete(ENV_BUILD_BASE_KEY);
  }

  async clearEnvironmentBuild(): Promise<void> {
    await this.ctx.storage.delete(NETWORK_KEY);
    await this.ctx.storage.delete(BLOCKED_KEY);
    await this.ctx.storage.delete(ENV_BUILD_BASE_KEY);
  }

  private async readEgress() {
    const allowedHosts = await this.ctx.storage.get<string[] | null>(NETWORK_KEY) ?? null;
    let egress: SandboxEgress | null = null;
    if (allowedHosts !== null) {
      const blockedHosts = await this.ctx.storage.get<string[]>(BLOCKED_KEY);
      egress = blockedHosts?.length ? { allowedHosts: [], blockedHosts } : { allowedHosts };
    }
    const secrets = (await this.ctx.storage.get<EgressSecretsProps>(EGRESS_SECRETS_KEY)) ?? null;
    return { egress, secrets, key: egressKeyWithSecrets(sandboxEgressKey(egress), secrets?.bindings) };
  }

  readonly readBlob = Effect.fn("CamelfsContainer.readBlob")(function*(this: ContainerLifecycle, hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) return missingBlobResponse();
    const lineage = yield* Effect.promise(() => this.ctx.storage.get<string>("blob-lineage-v1"));
    if (!lineage) return missingBlobResponse();
    const lineages = this.env.CAMELFS_LINEAGE_DO;
    if (!lineages) return yield* new ServiceUnavailableError({ code: "camelfs_not_configured", message: "CAMELFS_LINEAGE_DO is not configured" });
    const owned = yield* containerIo(() => lineages.get(lineages.idFromName(lineage)).readOwnedBlob(hash));
    if (!owned.owned) return missingBlobResponse();
    // Not yet flushed to R2 (a boot no longer waits for that), or hot in the lineage: its bytes came with the answer.
    const reply = (data: Uint8Array) => new Response(data, {
      headers: { ...BLOB_HEADERS, "Content-Type": "application/octet-stream", ETag: `"${hash}"` },
    });
    if (owned.data) return reply(owned.data);
    const bucket = this.env.CAMELFS_BUCKET;
    if (!bucket) return yield* new ServiceUnavailableError({ code: "camelfs_not_configured", message: "CAMELFS_BUCKET is not configured" });
    return yield* containerIo(() => getObject(bucket, hash, "blob")).pipe(
      Effect.map(({ data }) => reply(data)),
      Effect.catchTag("NotFoundError", () => Effect.succeed(missingBlobResponse())),
    );
  });

  private ensureStarted() {
    return containerIo(() => this.starting ??= this.startContainer().finally(() => { this.starting = undefined; }));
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
    const { egress, secrets, key: egressKey } = await this.readEgress();
    // Limited egress or vault variables: HTTPS is intercepted, so the container must trust the platform's CA.
    const intercepted = egress !== null || secrets !== null;
    // A container started under other egress settings (enableInternet is fixed at start) is replaced.
    if (container.running && (await this.ctx.storage.get<string>(STARTED_EGRESS_KEY) ?? "") !== egressKey) {
      await container.destroy();
    }
    // Destroy clears interception. Install after any stop and again after a DO code update.
    // Only the platform supplies this DO's identity; VM requests cannot change it.
    if (!container.running || !this.blobInterceptorRegistered) {
      await this.hooks.interceptBlobRequests(container);
      if (intercepted) await this.hooks.interceptEgress(container, egress, secrets);
      this.blobInterceptorRegistered = true;
    }
    if (container.running) return { container, controlToken: controlToken!, ...WARM_START };

    await this.ctx.storage.delete("daemon-protocol");
    controlToken = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    await this.ctx.storage.put("daemon-control-token-v1", controlToken);
    const imageRef = this.imageRef();
    const startOpts: Record<string, unknown> = {
      // Limited egress: nothing leaves but what an intercept handles (no other protocol, no raw IP, and DNS answers
      // only intercepted names).
      enableInternet: egress === null,
      env: { CAMELFS_DAEMON_TOKEN: controlToken },
    };
    const environment = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
    const buildBase = environment ? undefined : await this.ctx.storage.get<{ id: string }>(ENV_BUILD_BASE_KEY);
    const bootFrom: "environment" | "image" = environment || buildBase ? "environment" : "image";
    const snapshotId = environment ? environment.snapshotId : buildBase?.id;
    // The platform starts the VM or tenant build from its snapshot when bound, and otherwise from the image.
    if (environment || buildBase) startOpts.containerSnapshot = { id: snapshotId };
    else if (imageRef) startOpts.image = imageRef;
    // The VM's own instance type (lib/vm-size.ts), else the deployment's: the durable_object policy sizes each start.
    const instanceType = vmStartInstance(await this.boundSize(), this.env);
    startOpts.instance = instanceType;
    container.start(startOpts as Parameters<Container["start"]>[0]);
    await this.ctx.storage.put(STARTED_EGRESS_KEY, egressKey);

    try {
      // Limited egress: the readiness probe is the CA install itself, so the container is trusted before the daemon
      // counts as ready and the boot pays one exec round trip, not two.
      const execReadyMs = await this.waitForDaemon(container, t0, controlToken, intercepted ? EGRESS_CA_PROBE : null);
      await this.ctx.storage.put("daemon-protocol", DAEMON_PROTOCOL);
      const bootMs = Date.now() - t0;
      // Cold-start latency (container.start to an authenticated daemon /healthz): the largest part of a first bash
      // command. execReadyMs is when the platform first ran a process in the container.
      console.log(JSON.stringify({
        event: "camelfs_container_start",
        vmId: this.ctx.id.name ?? null,
        instance: instanceType,
        ...(environment ? { envKey: environment.envKey, fromSnapshot: true } : {}),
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
      await this.disposeContainer().catch((destroyErr) => {
        console.error("camelfs container: destroy after failed start", destroyErr);
      });
      throw err;
    }
  }

  /** The image this deployment starts (the `camelfs` image), or undefined when the binding names none. */
  imageRef(): string | undefined {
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
          signal: AbortSignal.timeout(CONTAINER_READY_TIMEOUT_MS),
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

    const healthz = runApiEffect(Effect.gen(function*() {
      const tcp = container.getTcpPort(DAEMON_PORT);
      const deadline = (yield* Clock.currentTimeMillis) + CONTAINER_READY_TIMEOUT_MS;
      let lastErr = "";
      const probe = Effect.gen(function*() {
        if (settled || (yield* Clock.currentTimeMillis) >= deadline) {
          return yield* new UpstreamTimeoutError({
            code: "container_port_timeout",
            message: `camelfs-cf-containerd port 8080 not ready after execReady=${execReadyMs}ms: ${lastErr}`,
          });
        }
        const res = yield* Effect.tryPromise({
          try: () => tcp.fetch("http://container/healthz", {
            headers: { "X-Camelfs-Daemon-Token": controlToken },
            signal: AbortSignal.timeout(2_000),
          }),
          catch: (err) => new ProviderError({
            code: "container_probe_retry",
            message: err instanceof Error ? err.message : String(err),
          }),
        });
        const protocol = res.headers.get("X-Camelfs-Daemon-Protocol");
        yield* Effect.promise(() => res.body?.cancel().catch(() => {}) ?? Promise.resolve());
        if (res.ok) {
          if (protocol === String(DAEMON_PROTOCOL)) return;
          // The daemon is up but speaks another protocol (an image older or newer than this Worker): waiting cannot
          // fix that, so the start fails now, naming both versions.
          return yield* new ProviderError({
            code: "daemon_protocol_mismatch",
            message: `camelfs-cf-containerd answered protocol ${protocol ?? "none"}; this Worker needs ${DAEMON_PROTOCOL}`,
          });
        }
        return yield* new ProviderError({ code: "container_probe_retry", message: `HTTP ${res.status}` });
      });
      yield* probe.pipe(
        Effect.tapError((error) => Effect.sync(() => { lastErr = error.message; })),
        Effect.retry({ schedule: Schedule.spaced(50), while: (error) => error.code === "container_probe_retry" }),
      );
    }));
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
  private readonly armOrphanAlarm = Effect.fn("CamelfsContainer.armOrphanAlarm")(function*(
    this: ContainerLifecycle, minMs = CONTAINER_ORPHAN_IDLE_MS,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const at = now + Math.max(minMs, CONTAINER_ORPHAN_IDLE_MS);
    const slack = minMs > CONTAINER_ORPHAN_IDLE_MS ? 0 : CONTAINER_ORPHAN_REARM_SLACK_MS;
    if (this.orphanAlarmAt !== null && this.orphanAlarmAt >= at - slack) return;
    yield* Effect.promise(() => this.ctx.storage.setAlarm(at));
    this.orphanAlarmAt = at;
  });

  /**
   * Nobody has addressed this container for CONTAINER_ORPHAN_IDLE_MS: its owner lost it (a failed
   * mount, a lost VM row, a swallowed destroy). Destroy it; a destroy that fails re-arms the alarm so
   * the instance is not billed until the platform evicts it.
   */
  readonly alarm = Effect.fn("CamelfsContainer.alarm")(function*(this: ContainerLifecycle) {
    this.orphanAlarmAt = null;
    const role = yield* Effect.promise(() => this.ctx.storage.get(ROLE_KEY));
    if (role === "environment" && (yield* this.hooks.environmentAlarm())) return;
    const container = this.ctx.container;
    if (!container?.running) return;
    console.warn(
      JSON.stringify({
        event: "camelfs_container_orphan_destroy",
        idleMs: CONTAINER_ORPHAN_IDLE_MS,
        vmId: this.ctx.id.name ?? null,
      }),
    );
    const failed = yield* Effect.tryPromise({ try: () => container.destroy(), catch: (error) => error }).pipe(Effect.result);
    if (failed._tag === "Success") return;
    console.error("camelfs container: orphan destroy failed; retrying", failed.failure);
    const at = (yield* Clock.currentTimeMillis) + CONTAINER_ORPHAN_DESTROY_RETRY_MS;
    yield* Effect.promise(() => this.ctx.storage.setAlarm(at));
    this.orphanAlarmAt = at;
  });

  readonly proxy = Effect.fn("CamelfsContainer.proxy")(function*(this: ContainerLifecycle,
    path: string,
    method: string,
    body?: string,
    timeoutMs?: number,
  ) {
    const bound = Math.min(Math.max(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, 1_000), PROXY_MAX_TIMEOUT_MS);
    // Alarms interleave with an awaited call, so the watchdog must outlast this call's own bound.
    yield* this.armOrphanAlarm(bound + 60_000);
    const { container, controlToken, coldStarted, bootMs, execReadyMs } = yield* this.ensureStarted();
    const tcp = container.getTcpPort(DAEMON_PORT);
    const res = yield* Effect.promise(() => tcp.fetch(`http://container${path}`, {
      method,
      headers: {
        "X-Camelfs-Daemon-Token": controlToken,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body,
      signal: AbortSignal.timeout(bound),
    }));
    const text = yield* readDaemonResponseText(res);
    yield* this.armOrphanAlarm();
    return { status: res.status, text, coldStarted, bootMs, execReadyMs };
  });

  /** Owner-driven stop. The orphan alarm stays armed until the destroy succeeded. */
  readonly destroyContainer = Effect.fn("CamelfsContainer.destroyContainer")(() =>
    Effect.promise(() => this.disposeContainer()),
  );

  private async disposeContainer() {
    const container = this.ctx.container;
    if (container?.running) await container.destroy();
    this.blobInterceptorRegistered = false;
    this.resetOrphanAlarm();
    // The alarm on a stopped container is a no-op, so a failed delete here is harmless.
    await this.ctx.storage.deleteAlarm().catch(() => {});
  }
}
