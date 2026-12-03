import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BadRequestError, type DomainError } from "../effect/errors.ts";
import type { Env } from "../types.ts";
import { sandboxEgress, type NetworkPolicy, type SandboxEgress } from "../lib/network-policy.ts";
import { DEBIAN_MIRROR_HOSTS, DEBIAN_SNAPSHOT_HOST, ENV_HOLDER_PROTOCOL, installsPackages, systemPackages, type SandboxEnvBuildPhase, type SandboxEnvironment, type SandboxEnvStatus } from "../lib/sandbox-env.ts";
import type { ContainerLifecycle } from "./container-lifecycle.ts";
import { DAEMON_PROTOCOL, ENV_BUILD_BASE_KEY, NETWORK_KEY, BLOCKED_KEY, ROLE_KEY, containerIo, legacyCamelfsError, runContainer } from "./container-effect.ts";
import { LIMITED_EGRESS_SHELL_ENV } from "./container-lifecycle.ts";

/** An environment holder's row (`environmentEnsure`): one per (account, environment). */
const ENV_HOLDER_KEY = "env-holder-v1";
/**
 * The exact system package versions the environment's first successful build installed, and when it ran. Kept across
 * rebuilds (another image, an expired snapshot), which install exactly these versions: reproducible builds from the
 * Debian CDN, whose archive moves on.
 */
const ENV_SYSTEM_PINS_KEY = "env-system-pins-v1";
interface SystemPins { packages: string[]; pins: string[]; at: string }

/** YYYYMMDDTHHMMSSZ: a snapshot.debian.org timestamp. */
function debianTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** The install's own deadline inside the daemon, and the build's (an alarm handler runs at most 15 minutes). */
const ENV_INSTALL_TIMEOUT_S = 12 * 60;
const ENV_BUILD_DEADLINE_MS = 13 * 60_000;
/** One alarm's time for both stages of a build with system packages, and the least the tenant stage gets in it. */
const ENV_ALARM_BUDGET_MS = 14 * 60_000;
const ENV_TENANT_STAGE_MIN_MS = 6 * 60_000;
/** A pending build that has not finished in this long is started again (its alarm was lost). */
const ENV_BUILD_STALE_MS = 16 * 60_000;
/** A failed build is retried on request (saving the agent) at most this often: sessions on a broken one must not rebuild it each time. */
const ENV_RETRY_MIN_MS = 10 * 60_000;
/** How often the build asks the daemon whether the install ended (a request to its own container, a few ms). */
const ENV_STATUS_POLL_MS = 500;
/** The longest one `environmentAwait` call holds; the caller asks again until its own deadline. */
const ENV_AWAIT_MAX_MS = 60_000;
const InstallStatus = Schema.Struct({
  state: Schema.String,
  error: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  logTail: Schema.optionalKey(Schema.String),
  exitCode: Schema.optionalKey(Schema.Number),
  step: Schema.optionalKey(Schema.String),
  stage: Schema.optionalKey(Schema.String),
  systemInstalled: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  durationMs: Schema.optionalKey(Schema.Number),
});
const decodeInstallStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(InstallStatus));

interface EnvHolderRow {
  tenantId: string;
  envKey: string;
  spec: SandboxEnvironment;
  network: NetworkPolicy | null;
  /** The image and daemon protocol the snapshot was made with: another image (a deploy) needs a new build. */
  scope: string;
  state: SandboxEnvStatus["state"];
  snapshot?: { id: string; size: number };
  /** The system packages this environment's build installed, `name=version`. */
  systemPackages?: string[];
  /** The system packages' stage, done: the snapshot the tenant stage's container starts from. */
  systemBase?: { id: string; size: number };
  error?: SandboxEnvStatus["error"];
  updatedAt: number;
  buildStartedAt?: number;
  buildMs?: number;
  /** Where each stage's time went (SandboxEnvStatus.buildPhases). */
  buildPhases?: SandboxEnvBuildPhase[];
}

/** The holder of (tenant, environment): a CamelfsContainerDO that builds the snapshot in its own container. */
export function environmentHolderName(tenantId: string, envKey: string): string {
  return `env:${tenantId}:${envKey}`;
}
interface EnvironmentDriver {
  resetOrphanAlarm(): void;
  imageRef(): string | undefined;
  putEgress(egress: SandboxEgress | null): Promise<void>;
  proxy(...args: Parameters<ContainerLifecycle["proxy"]>): Promise<{
    status: number; text: string; coldStarted: boolean; bootMs: number; execReadyMs: number;
  }>;
  destroyContainer(): Promise<void>;
}

export class ContainerEnvironments {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private readonly driver: EnvironmentDriver;

  constructor(ctx: DurableObjectState, env: Env, driver: EnvironmentDriver) {
    this.ctx = ctx;
    this.env = env;
    this.driver = driver;
  }

  // ---- Environments: one holder per (account, environment) builds and keeps its snapshot ----

  private envBuilding = false;
  /** Callers of `environmentAwait` waiting in this instance for the pending build to end (woken by `buildEnvironment`). */
  private envWaiters = new Set<() => void>();

  private assertHolder(tenantId: string, envKey: string) {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    return ns && /^env-[0-9a-f]{32}$/.test(envKey) && this.ctx.id.equals(ns.idFromName(environmentHolderName(tenantId, envKey)))
      ? Effect.void
      : Effect.fail(new BadRequestError({ code: "invalid_environment", message: "Environment identity does not match this holder" }));
  }

  private envScope(): string {
    return `${this.driver.imageRef() ?? "unnamed-image"}|daemon-${DAEMON_PROTOCOL}`;
  }

  private static envStatus(row: EnvHolderRow): SandboxEnvStatus & { snapshotId?: string; envProtocol: number } {
    return {
      envKey: row.envKey,
      state: row.state,
      updatedAt: row.updatedAt,
      ...(row.error ? { error: row.error } : {}),
      ...(row.state === "ready" && row.snapshot ? { snapshotBytes: row.snapshot.size, snapshotId: row.snapshot.id } : {}),
      ...(row.buildMs !== undefined ? { buildMs: row.buildMs } : {}),
      ...(row.buildPhases?.length ? { buildPhases: row.buildPhases } : {}),
      ...(row.systemPackages?.length ? { systemPackages: row.systemPackages } : {}),
      envProtocol: ENV_HOLDER_PROTOCOL,
    };
  }

  /**
   * Returns the environment's state and starts its build when there is none for this image yet (a new environment, a
   * deploy of another image or daemon protocol), when `retry` asks again after a failure, or when a pending build was
   * lost. Only the trusted Worker calls it, with the tenant it authenticated.
   */
  readonly environmentEnsure = Effect.fn("CamelfsEnvironment.environmentEnsure")(function*(this: ContainerEnvironments, input: {
    tenantId: string;
    envKey: string;
    spec: SandboxEnvironment;
    network: NetworkPolicy | null;
    retry?: boolean;
  }): Effect.fn.Return<SandboxEnvStatus & { snapshotId?: string }, DomainError> {
    yield* this.assertHolder(input.tenantId, input.envKey);
    if (this.env.CAMELFS_CONTAINER_URL || !this.ctx.container) {
      return yield* legacyCamelfsError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }
    yield* Effect.promise(() => this.ctx.storage.put(ROLE_KEY, "environment"));
    const scope = this.envScope();
    let row = yield* Effect.promise(() => this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY));
    const now = yield* Clock.currentTimeMillis;
    const stale = row?.state === "pending" && !this.envBuilding && now - (row.buildStartedAt ?? row.updatedAt) > ENV_BUILD_STALE_MS;
    const retry = row?.state === "failed" && input.retry && now - row.updatedAt >= ENV_RETRY_MIN_MS;
    if (stale && row?.scope === scope && row.systemBase) {
      // A build whose system stage is done lost its alarm: resume at the tenant stage.
      row = { ...row, buildStartedAt: now };
      yield* Effect.promise(() => this.ctx.storage.put(ENV_HOLDER_KEY, row));
      yield* Effect.promise(() => this.ctx.storage.setAlarm(now + 10));
      this.driver.resetOrphanAlarm();
      console.log(JSON.stringify({ event: "camelfs_env_build_resumed", envKey: input.envKey, scope }));
    } else if (!row || row.scope !== scope || retry || stale) {
      row = { tenantId: input.tenantId, envKey: input.envKey, spec: input.spec, network: input.network, scope, state: "pending", updatedAt: now };
      yield* Effect.promise(() => this.ctx.storage.put(ENV_HOLDER_KEY, row));
      yield* Effect.promise(() => this.ctx.storage.setAlarm(now + 10));
      this.driver.resetOrphanAlarm();
      console.log(JSON.stringify({ event: "camelfs_env_build_queued", envKey: input.envKey, scope }));
    }
    return ContainerEnvironments.envStatus(row);
  });

  /**
   * `environmentEnsure`, then, while the build is pending, waits here until it ends (ready, failed or on to its next
   * stage) or `waitMs` (at most ENV_AWAIT_MAX_MS) passes, and answers the state then. A command waiting for its
   * environment boots its VM as soon as the snapshot is ready instead of on its next poll.
   */
  readonly environmentAwait = Effect.fn("CamelfsEnvironment.environmentAwait")(function*(this: ContainerEnvironments,
    input: Parameters<ContainerEnvironments["environmentEnsure"]>[0],
    waitMs: number,
    ensure: (input: Parameters<ContainerEnvironments["environmentEnsure"]>[0]) => Promise<SandboxEnvStatus & { snapshotId?: string }>,
  ): Effect.fn.Return<SandboxEnvStatus & { snapshotId?: string }, DomainError> {
    const deadline = (yield* Clock.currentTimeMillis) + Math.min(Math.max(waitMs, 0), ENV_AWAIT_MAX_MS);
    for (;;) {
      const status = yield* containerIo(() => ensure(input));
      const left = deadline - (yield* Clock.currentTimeMillis);
      if (status.state !== "pending" || left <= 0) return status;
      yield* Effect.callback<void>((resume) => {
        const wake = () => {
          clearTimeout(timer);
          this.envWaiters.delete(wake);
          resume(Effect.void);
        };
        const timer = setTimeout(wake, left);
        this.envWaiters.add(wake);
        return Effect.sync(() => { clearTimeout(timer); this.envWaiters.delete(wake); });
      });
    }
  });

  wakeEnvWaiters(): void {
    for (const wake of [...this.envWaiters]) wake();
  }

  readonly environmentStatus = Effect.fn("CamelfsEnvironment.environmentStatus")(function*(this: ContainerEnvironments, tenantId: string, envKey: string) {
    yield* this.assertHolder(tenantId, envKey);
    const row = yield* Effect.promise(() => this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY));
    return row && row.scope === this.envScope() ? ContainerEnvironments.envStatus(row) : null;
  });

  /**
   * A VM could not start from this environment's snapshot (expired after 30 days without a restore, or gone): build it
   * again. The boot that failed reports its error; nothing boots the bare image instead.
   */
  readonly environmentRestoreFailed = Effect.fn("CamelfsEnvironment.environmentRestoreFailed")(function*(this: ContainerEnvironments, tenantId: string, envKey: string, snapshotId: string, error: string) {
    yield* this.assertHolder(tenantId, envKey);
    const row = yield* Effect.promise(() => this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY));
    if (!row || row.snapshot?.id !== snapshotId) return;
    console.warn(JSON.stringify({ event: "camelfs_env_restore_failed", envKey, error: error.slice(0, 300) }));
    const now = yield* Clock.currentTimeMillis;
    // The system stage's snapshot is as old as the environment's: built again too.
    yield* Effect.promise(() => this.ctx.storage.put(ENV_HOLDER_KEY, { ...row, state: "pending", snapshot: undefined, systemBase: undefined, updatedAt: now } satisfies EnvHolderRow));
    const alarmAt = (yield* Clock.currentTimeMillis) + 10;
    yield* Effect.promise(() => this.ctx.storage.setAlarm(alarmAt));
    this.driver.resetOrphanAlarm();
  });

  /** The holder's alarm: build a pending environment, else destroy a container the build left running. */
  readonly environmentAlarm = Effect.fn("CamelfsEnvironment.environmentAlarm")(function*(this: ContainerEnvironments) {
    const row = yield* Effect.promise(() => this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY));
    if (!row || this.envBuilding) return this.envBuilding;
    if (row.state !== "pending") return false;
    this.envBuilding = true;
    const clock = yield* Clock.Clock;
    const t0 = clock.currentTimeMillisUnsafe();
    const next = yield* Effect.gen({ self: this }, function*() {
      const next = yield* containerIo(() => this.buildEnvironment(row, t0 + ENV_BUILD_DEADLINE_MS, clock));
      // The tenant stage runs in this same alarm when there is time for it (an alarm runs at most 15 minutes);
      // otherwise in the next one.
      const left = ENV_ALARM_BUDGET_MS - (clock.currentTimeMillisUnsafe() - t0);
      if (next && left >= ENV_TENANT_STAGE_MIN_MS) {
        const current = yield* Effect.promise(() => this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY));
        if (current?.state === "pending" && current.systemBase) yield* containerIo(() => this.buildEnvironment(current, t0 + ENV_ALARM_BUDGET_MS, clock));
        return false;
      }
      return next;
    }).pipe(Effect.ensuring(Effect.sync(() => { this.envBuilding = false; })));
    if (next) {
      yield* Effect.promise(() => this.ctx.storage.setAlarm(clock.currentTimeMillisUnsafe() + 10));
      this.driver.resetOrphanAlarm();
    }
    return true;
  });

  /**
   * Builds a pending environment, one stage per alarm. Without system packages: one container from the image, under
   * the agent's network. With them: first a container from the image whose egress reaches only the Debian mirror runs
   * apt (as root, before any tenant process), then, when the environment also has tenant steps, a second container
   * restored from that one's snapshot runs them under the agent's network (the daemon refuses to run apt there). An
   * environment of only system packages is one container under the mirror's egress. A failure at any stage fails the
   * environment; only a finished build is snapshotted for VMs.
   */
  private async buildEnvironment(row: EnvHolderRow, deadlineAt: number, clock: Clock.Clock): Promise<boolean> {
    const t0 = clock.currentTimeMillisUnsafe();
    await this.ctx.storage.put(ENV_HOLDER_KEY, { ...row, buildStartedAt: t0 } satisfies EnvHolderRow);
    // This stage's timeline, recorded with the row when the stage ends (ready, failed, or on to the tenant stage).
    const phase: SandboxEnvBuildPhase = { stage: "single", queueMs: Math.max(0, t0 - (row.buildStartedAt ?? row.updatedAt)) };
    const finish = async (update: Partial<EnvHolderRow>) => {
      const current = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
      // A newer build (another image) replaced this one meanwhile: keep its row.
      if (!current || current.scope !== row.scope || current.envKey !== row.envKey) return false;
      const ended = update.state !== undefined || update.systemBase !== undefined;
      await this.ctx.storage.put(ENV_HOLDER_KEY, {
        ...current,
        ...update,
        ...(ended ? { buildPhases: [...(row.buildPhases ?? []), { ...phase, totalMs: clock.currentTimeMillisUnsafe() - t0 }] } : {}),
        updatedAt: clock.currentTimeMillisUnsafe(),
        buildMs: (current.buildMs && update.state !== undefined && current.systemBase ? current.buildMs : 0) + clock.currentTimeMillisUnsafe() - t0,
      } satisfies EnvHolderRow);
      // Ready, failed, or on to the tenant stage: a waiting command looks again now.
      if (update.state !== undefined || update.systemBase !== undefined) this.wakeEnvWaiters();
      return true;
    };
    const fail = (code: string, message: string, logTail?: string) =>
      finish({ state: "failed", snapshot: undefined, systemBase: undefined, error: { code, message: message.slice(0, 2000), ...(logTail ? { logTail: logTail.slice(-8192) } : {}) } });
    const system = systemPackages(row.spec);
    const tenantSteps = installsPackages(row.spec) || (row.spec.setup?.length ?? 0) > 0;
    // "system": the apt stage of a two-stage build; "tenant": its second stage; "single": everything in one container.
    const stage: "system" | "tenant" | "single" = system.length && tenantSteps ? (row.systemBase ? "tenant" : "system") : "single";
    phase.stage = stage;
    const mirrorOnly = system.length > 0 && stage !== "tenant";
    const pinned = system.length ? await this.ctx.storage.get<SystemPins>(ENV_SYSTEM_PINS_KEY) : undefined;
    const pins = pinned && pinned.packages.join(" ") === system.join(" ") ? pinned : undefined;
    try {
      // The apt stage reaches only the Debian mirror; every other stage runs under the agent's own network policy
      // (with the package-manager hosts when it installs packages).
      // A rebuild that pins versions may need the snapshot archive for those the CDN no longer has.
      const mirror = pins ? [...DEBIAN_MIRROR_HOSTS, DEBIAN_SNAPSHOT_HOST] : [...DEBIAN_MIRROR_HOSTS];
      await this.driver.putEgress(mirrorOnly ? { allowedHosts: mirror } : row.network ? sandboxEgress(row.network) : null);
      if (stage === "tenant") await this.ctx.storage.put(ENV_BUILD_BASE_KEY, { id: row.systemBase!.id });
      else await this.ctx.storage.delete(ENV_BUILD_BASE_KEY);
      const install = await this.driver.proxy("/env/install", "POST", JSON.stringify({
        envKey: row.envKey,
        packages: stage === "system" ? {} : (({ system: _s, ...rest }) => rest)(row.spec.packages ?? {}),
        setup: stage === "system" ? [] : row.spec.setup ?? [],
        files: stage === "system" ? [] : row.spec.files ?? [],
        env: row.spec.env ?? {},
        shellEnv: row.network && !mirrorOnly ? LIMITED_EGRESS_SHELL_ENV : {},
        timeoutS: ENV_INSTALL_TIMEOUT_S,
        ...(system.length ? { system: { packages: system, ...(pins ? { pins: pins.pins, pinnedAt: pins.at } : {}) } } : {}),
        ...(stage === "system" ? { stage: "system" } : {}),
        ...(stage === "tenant" ? { systemInstalled: true } : {}),
      }), 60_000);
      // The build container's cold start is part of that call.
      phase.containerStartMs = install.coldStarted ? install.bootMs : 0;
      const installStartedAt = clock.currentTimeMillisUnsafe();
      if (install.status !== 202) {
        await fail("environment_build_failed", `The sandbox refused the environment build (HTTP ${install.status}): ${install.text.slice(0, 500)}`);
        return false;
      }
      const { status, timedOut } = await runContainer(this.pollStatus(deadlineAt).pipe(Effect.provideService(Clock.Clock, clock)));
      if (timedOut) {
        await fail("environment_build_timeout", `The environment build did not finish within ${Math.round((deadlineAt - t0) / 60_000)} minutes (at: ${status.step ?? "start"})`, status.logTail);
        return false;
      }
      // The daemon's own install time, and how much later this loop saw it end.
      const installWallMs = clock.currentTimeMillisUnsafe() - installStartedAt;
      phase.installMs = status.durationMs ?? installWallMs;
      phase.statusWaitMs = Math.max(0, installWallMs - phase.installMs);
      if (status.state !== "ready") {
        await fail(status.code || "environment_build_failed", status.error ?? `The environment build ended ${status.state}`, status.logTail);
        return false;
      }
      if (stage === "system" && status.stage !== "system") {
        await fail("environment_build_failed", "The sandbox did not stop after the system packages (daemon too old?)", status.logTail);
        return false;
      }
      // The first build's exact versions are recorded with the environment; rebuilds pin them.
      const installed = status.systemInstalled ?? [];
      if (stage !== "tenant" && system.length) {
        if (!pins && installed.length) {
          await this.ctx.storage.put(ENV_SYSTEM_PINS_KEY, { packages: system, pins: installed, at: debianTimestamp(t0) } satisfies SystemPins);
        }
        await finish({ systemPackages: installed });
      }
      const snapshotter = this.ctx.container as unknown as { snapshotContainer?: (o?: { name?: string }) => Promise<{ id: string; size: number }> };
      if (!snapshotter?.snapshotContainer) {
        await fail("environment_snapshot_unavailable", "This runtime cannot snapshot containers (snapshotContainer)");
        return false;
      }
      const snapshotStartedAt = clock.currentTimeMillisUnsafe();
      if (stage === "system") {
        const base = await snapshotter.snapshotContainer({ name: `${row.envKey}-system` });
        phase.snapshotMs = clock.currentTimeMillisUnsafe() - snapshotStartedAt;
        // Still pending: the next alarm runs the tenant stage from this snapshot.
        // Set when the system stage is done: the tenant stage runs next (environmentAlarm).
        return await finish({ systemBase: { id: base.id, size: base.size }, buildStartedAt: clock.currentTimeMillisUnsafe() });
      }
      const snap = await snapshotter.snapshotContainer({ name: row.envKey });
      phase.snapshotMs = clock.currentTimeMillisUnsafe() - snapshotStartedAt;
      await finish({ state: "ready", snapshot: { id: snap.id, size: snap.size }, error: undefined });
      console.log(JSON.stringify({ event: "camelfs_env_build_ready", envKey: row.envKey, buildMs: clock.currentTimeMillisUnsafe() - t0, snapshotBytes: snap.size, stage, phase }));
    } catch (err) {
      await fail("environment_build_error", err instanceof Error ? err.message : String(err));
    } finally {
      await this.driver.destroyContainer().catch((err) => console.error("camelfs env build: destroy failed", err));
      await this.ctx.storage.delete(NETWORK_KEY);
      await this.ctx.storage.delete(BLOCKED_KEY);
      await this.ctx.storage.delete(ENV_BUILD_BASE_KEY);
    }
    return false;
  }

  private readonly pollStatus = Effect.fn("CamelfsEnvironment.pollStatus")(function*(this: ContainerEnvironments, deadlineAt: number) {
    let status: typeof InstallStatus.Type = { state: "running" };
    while (status.state === "running") {
      if ((yield* Clock.currentTimeMillis) > deadlineAt) return { status, timedOut: true };
      yield* Effect.sleep(ENV_STATUS_POLL_MS);
      const res = yield* containerIo(() => this.driver.proxy("/env/status", "GET", undefined, 30_000));
      if (res.status !== 200) throw new Error(`/env/status answered ${res.status}`);
      status = yield* decodeInstallStatus(res.text).pipe(Effect.orDie);
    }
    return { status, timedOut: false };
  });
}
