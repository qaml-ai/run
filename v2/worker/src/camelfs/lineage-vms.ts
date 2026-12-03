import { getTenantStub } from "../tenant-do.ts";
import { isSuspensionEnforced, suspensionError } from "../abuse-controls.ts";
import { randomId } from "../crypto.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { ApiError, type Env } from "../types.ts";
import type {
  CamelFsVmExecRequest,
  CamelFsVmExecResult,
  CamelFsVmInfo,
} from "../camelfs.ts";
import {
  callContainerDaemon,
  destroyContainerInstance,
  LIMITED_EGRESS_SHELL_ENV,
  prestartContainer,
  type VmEnvironment,
} from "./container-do.ts";
import { reportEnvironmentRestoreFailed } from "./environments.ts";
import { normalizeNetworkPolicy, type NetworkPolicy } from "../lib/network-policy.ts";
import {
  egressSecretsShellEnv,
  normalizeEgressSecrets,
  vmEgressKey,
  type EgressSecretBinding,
} from "../lib/egress-secrets.ts";
import { assertSandboxPolicyConfirmed } from "../lib/sandbox-policy.ts";
import {
  effectiveVmSize,
  isVmSize,
  VM_SIZES,
  vmSizeKey,
  type VmSize,
} from "../lib/vm-size.ts";
import {
  normalizeWorkspaceAccess,
  workspaceAccessKey,
  type WorkspaceAccess,
} from "../lib/workspace-access.ts";
import { DEFAULT_REF, encodeVmId } from "./objects.ts";
import type { LineageRuntime } from "./lineage-runtime.ts";
import { isVmLostError, isVmUnavailableError } from "./lineage-rpc.ts";
import { OUTBOX_RETRY_MS } from "./lineage-storage.ts";
import { VmReapRowSchema, VmRowSchema, type VmRow } from "./lineage-sql.ts";

export interface CamelFsVmRow {
  vmId: string;
  ref: string;
  holder: string;
  state: VmRow["state"];
  headCommit: string;
  createdAt: number;
  lastActiveAt: number;
  leaseExpiresAt: number;
  idleTimeoutS: number;
  syncFailures: number;
  execInFlight: boolean;
  busyUntil: number;
  /** VM time charged for the commands this VM ran. */
  billedMs: number;
  /** The instance type its container started at ("": a VM booted before sizes). */
  sizeKey: string;
}

export interface BootVmInput {
  lineage: string;
  ref?: string;
  holder?: string;
  vcpus?: number;
  memoryMiB?: number;
  idleTimeoutS?: number;
  leaseS?: number;
  env?: Record<string, string>;
  /** Egress limits for the VM's container (absent: unrestricted). A running VM under another policy is replaced. */
  network?: NetworkPolicy;
  /** Read-only workspace or paths, enforced by the container's mounts. A running VM under another policy is replaced. */
  access?: WorkspaceAccess;
  /** The ready environment the VM boots from (its snapshot); absent: the bare image. Another environment is replaced. */
  environment?: VmEnvironment;
  /** The instance type its container starts at (lib/vm-size.ts); absent: the deployment's default. Another is replaced. */
  size?: VmSize;
  /**
   * Vault environment variables (`lib/egress-secrets.ts`): each placeholder is in the VM's shell environment, and its
   * container's egress gateway substitutes the secrets. Part of the VM's network key: other bindings are replaced.
   */
  egressSecrets?: EgressSecretBinding[];
}

// A stop whose final workspace sync fails keeps the VM (and its uncommitted files) and retries from
// the alarm after this delay, up to STOP_SYNC_MAX_FAILURES times before the VM is stopped anyway.
const STOP_SYNC_RETRY_MS = 60_000;
const STOP_SYNC_MAX_FAILURES = 5;

/**
 * One line per VM boot or reuse with its phase durations (see bootOrReuseVmOnRef), for `wrangler tail` and Logs. A boot
 * (not a reuse) also writes one Analytics Engine point (`vm_boot`: status cold | limited | environment, double1 =
 * totalMs) with the phases in double12.. (VM_BOOT_PHASES order; 0 when a boot had no such phase), since production logs
 * are sampled. Before the warm pool was removed (2026-12) an unrestricted cold boot was `off` (`miss` with the pool on),
 * a pool boot `hit`, and every reuse wrote a `reused` point:
 *   SELECT blob5 AS result, sum(_sample_interval) AS boots, quantileExactWeighted(0.5)(double1, _sample_interval) AS p50_ms,
 *          quantileExactWeighted(0.5)(double12, _sample_interval) AS start_p50_ms
 *   FROM camelrun_runs_prod WHERE blob1 = 'vm_boot' AND timestamp > NOW() - INTERVAL '1' DAY GROUP BY result
 */
export const VM_BOOT_PHASES = [
  "containerStartMs", // double12: prestart RPC (bind + cold start), overlapped with the flush and admission
  "containerBootMs", // double13: container.start to an authenticated /healthz, inside containerStartMs
  "execReadyMs", // double14: container.start to the first exec (the platform's own start)
  "mountMs", // double15: the daemon's mount
  "containerHopMs", // double16: reaching the new container DO (the platform creates it), inside containerStartMs
  "unusedMs", // double17: was poolClaimMs (the warm pool, removed); always 0, kept so later columns stay put
  "admitVmMs", // double18
  "parallelMs", // double19: wall time of the lease, flush, container start and admission step
  "admissionMs", // double20
] as const;

function logVmBoot(
  env: Env,
  boot: { vmId: string; tenantId: string; holder: string },
  marks: Record<string, number>,
  totalMs: number,
  /** The kind of boot; absent for a reuse of a running VM, which logs but writes no point. */
  kind?: "cold" | "limited" | "environment",
  /** What the container started from (`blob6` of the point): image or environment (an environment's snapshot). */
  bootFrom?: VmBootFrom,
): void {
  const { vmId } = boot;
  console.log(JSON.stringify({ event: "camelfs_vm_boot", vmId, reused: !kind, ...(kind ? { kind } : {}), ...(bootFrom ? { bootFrom } : {}), ...marks, totalMs }));
  if (!kind) return;
  recordCamelRunAnalytics(env, {
    event: "vm_boot",
    tenantId: boot.tenantId,
    agentId: boot.holder,
    runId: vmId,
    status: kind,
    ...(bootFrom ? { model: bootFrom } : {}),
    durationMs: totalMs,
    phaseMs: VM_BOOT_PHASES.map((name) => marks[name] ?? 0),
  });
}

/**
 * `blob6` of a `vm_boot` point. Until the camelFS base snapshot was removed (2026-12) it could also be `base_snapshot`
 * (`CAMELFS_BASE=snapshot`); every boot since is `image` or `environment`.
 */
type VmBootFrom = "image" | "environment";

/**
 * A boot that failed (its container did not start or mount): a `vm_boot` point with status `failed`, the error's code
 * (`blob7`) and what it started from (`blob6`), so boot failure rates compare between the image and environments.
 */
function logVmBootFailed(env: Env, boot: { vmId: string; tenantId: string; holder: string }, totalMs: number, bootFrom: VmBootFrom, err: unknown): void {
  const code = err instanceof ApiError ? err.code : "error";
  console.warn(JSON.stringify({ event: "camelfs_vm_boot_failed", vmId: boot.vmId, bootFrom, code, totalMs }));
  recordCamelRunAnalytics(env, {
    event: "vm_boot",
    tenantId: boot.tenantId,
    agentId: boot.holder,
    runId: boot.vmId,
    status: "failed",
    model: bootFrom,
    errorCode: code,
    errorSummary: err instanceof Error ? err.message : String(err),
    durationMs: totalMs,
  });
}

function isNonRetryableSyncError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 413;
}

export class LineageVms {
  private readonly runtime: LineageRuntime;
  /** vmIds with an exec in progress on this isolate (command + collect + commit); reapers skip them. */
  private readonly activeExecs = new Map<string, number>();
  /** vmIds whose stop is in progress; a concurrent exec waits for it and then reports vm_stopped. */
  private readonly stopping = new Map<string, Promise<unknown>>();
  private readonly resuming = new Set<string>();

  constructor(runtime: LineageRuntime) {
    this.runtime = runtime;
  }

  private get env() { return this.runtime.env; }
  private get sql() { return this.runtime.sql; }

  // ---- Session VM Endpoints (Cloudflare Container + RO Lazy FUSE + Kernel OverlayFS) ----

  async bootOrReuseVm(req: BootVmInput): Promise<CamelFsVmInfo> {
    this.runtime.hooks.requireLineage();
    const requestedAt = this.runtime.now();
    const info = await this.runtime.repository.asRefBoot((req.ref ?? "").trim() || DEFAULT_REF, () => this.bootOrReuseVmOnRef(req, requestedAt));
    return { ...info, serverMs: this.runtime.now() - requestedAt };
  }

  private async bootOrReuseVmOnRef(req: BootVmInput, requestedAt = this.runtime.now()): Promise<CamelFsVmInfo> {
    const meta = this.runtime.hooks.requireLineage();
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    const holder = (req.holder ?? "").trim() || "default";
    const vcpus = req.vcpus && req.vcpus > 0 ? req.vcpus : 2;
    const memoryMiB = req.memoryMiB && req.memoryMiB > 0 ? req.memoryMiB : 2048;
    const idleTimeoutS = req.idleTimeoutS && req.idleTimeoutS > 0 ? req.idleTimeoutS : 300;
    const leaseS = req.leaseS && req.leaseS > 0 ? req.leaseS : 600;
    const now = this.runtime.now();
    // Phase marks for the camelfs_vm_boot log: where a first bash command's boot time goes.
    const marks: Record<string, number> = { refWaitMs: now - requestedAt };
    let mark = now;
    const lap = (name: string) => {
      const t = this.runtime.now();
      marks[name] = t - mark;
      mark = t;
    };
    const network = req.network ? normalizeNetworkPolicy(req.network) : null;
    const egressSecrets = normalizeEgressSecrets(req.egressSecrets);
    const networkKey = vmEgressKey(network, egressSecrets);
    const access = normalizeWorkspaceAccess(req.access);
    const accessKey = workspaceAccessKey(access);
    const environment = req.environment ?? null;
    const envKey = environment?.envKey ?? "";
    const size = req.size ?? null;
    if (size !== null && !isVmSize(size)) throw new ApiError(400, "invalid_instance_type", `instance type must be one of ${VM_SIZES.join(", ")}`);
    // The caller's form ("" for the deployment's default) is what it confirms; the row and the container hold the
    // instance type the VM really runs at, always named, so a VM booted at another default is never reused as this one.
    const sizeKey = vmSizeKey(size);
    const effective = effectiveVmSize(size, this.env);

    await getTenantStub(this.env,meta.tenant_id).assertAbuseAdmission();
    lap("admissionMs");
    let existing = this.runtime.hooks.getRunningVmByRef(refName);
    if (
      existing && existing.holder === holder &&
      ((existing.network_key ?? "") !== networkKey || (existing.access_key ?? "") !== accessKey || (existing.env_key ?? "") !== envKey ||
        (existing.size_key ?? "") !== effective)
    ) {
      // Booted under another network, workspace or environment policy: sync its workspace (a read-only one has
      // nothing to sync) and replace it. A VM's policy never changes in place.
      await this.runtime.hooks.stopVmInternal(existing.vm_id, true, { force: true });
      existing = this.runtime.hooks.getRunningVmByRef(refName);
    }
    if (existing) {
      if (existing.holder === holder) {
        // The daemon keeps sessions in memory only. A restarted container (OOM, eviction, image
        // rollout) answers every call with 410 vm_lost, so confirm the session is still there
        // before handing the same vmId back; a lost VM is marked and replaced by a fresh boot.
        const alive = await this.probeVmSession(existing.vm_id);
        if (alive) {
          await getTenantStub(this.env,meta.tenant_id).admitAbuseVm(existing.vm_id,meta.lineage);
          const lease = await this.runtime.repository.leaseRef({ ref: refName, holder, ttlMs: leaseS * 1000 });
          this.sql.exec(
            `UPDATE vms SET lease_epoch = ?, lease_expires_at = MAX(lease_expires_at, ?), last_active_at = ?, idle_timeout_s = ?
             WHERE vm_id = ?`,
            lease.epoch,
            lease.expiresAt,
            now,
            idleTimeoutS,
            existing.vm_id,
          );
          await this.scheduleReapAlarm();
          lap("reuseMs");
          logVmBoot(this.env, { vmId: existing.vm_id, tenantId: meta.tenant_id, holder }, marks, this.runtime.now() - requestedAt);
          return {
            vmId: existing.vm_id,
            lineage: meta.lineage,
            ref: existing.ref,
            holder: existing.holder,
            state: "running",
            headCommit: existing.head_commit,
            reused: true,
            leaseExpiresAt: lease.expiresAt,
            networkKey: existing.network_key ?? "",
            accessKey: existing.access_key ?? "",
            envKey: existing.env_key ?? "",
            sizeKey,
          };
        }
        await this.markVmLost(existing.vm_id, "session missing on reuse probe");
      } else {
        if (existing.lease_expires_at > now) {
          throw new ApiError(
            409,
            "ref_leased",
            `running VM "${existing.vm_id}" on (${meta.lineage}, ${refName}) is leased by "${existing.holder}"`,
          );
        }
        await this.runtime.hooks.stopVmInternal(existing.vm_id, true, { force: true });
      }
    }

    // Everything a boot needs before its mount runs at once, each timed on its own (the marks overlap; parallelMs is
    // the wall time of the whole step), after the ref lease (DO-local, so a conflicting holder costs no container):
    //   - start the VM's container (`prestartContainer`) while the rest runs. A limited VM's starts with its internet
    //     off and its egress intercepts set before start ("limited" in the vm_boot point); an environment's VM starts
    //     from its snapshot ("environment");
    //   - admit the VM (abuse controls). A refused VM's container is destroyed: it was never mounted, so it holds
    //     nothing of the tenant.
    const parallelAt = this.runtime.now();
    const timed = <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const t = this.runtime.now();
      return work().finally(() => { marks[name] = this.runtime.now() - t; });
    };
    // Pending blobs go to R2 in the background: until they land, the container's blob gateway reads them from this DO
    // (readOwnedBlob), so the mount does not wait for the flush.
    if (this.runtime.storage.countOutbox() > 0) this.runtime.storage.triggerAsyncOutboxFlush();
    const lease = await this.runtime.repository.leaseRef({ ref: refName, holder, ttlMs: leaseS * 1000 });
    const tree = await this.runtime.hooks.getTreeFast(lease.tree);
    marks.leaseMs = this.runtime.now() - parallelAt;
    const kind = network ? "limited" : environment ? "environment" : "cold";
    const bootFrom: VmBootFrom = environment ? "environment" : "image";
    const vmId = encodeVmId(meta.lineage);
    const starting = timed("containerStartMs", () => prestartContainer(
      this.env, vmId, network, environment, effective, egressSecrets ? { tenantId: meta.tenant_id, bindings: egressSecrets } : null,
    ));
    const admitting = timed("admitVmMs", () => getTenantStub(this.env, meta.tenant_id).admitAbuseVm(vmId, meta.lineage));
    const [admitted, started] = await Promise.allSettled([admitting, starting]);
    marks.parallelMs = this.runtime.now() - parallelAt;
    mark = this.runtime.now();
    if (started.status === "fulfilled" && started.value?.coldStarted) {
      marks.containerBootMs = started.value.bootMs;
      marks.execReadyMs = started.value.execReadyMs;
    }
    if (started.status === "fulfilled" && started.value) {
      marks.containerHopMs = started.value.hopMs;
      marks.containerInitMs = started.value.initMs;
    }
    if (admitted.status === "rejected" || started.status === "rejected") {
      // A started container is billed until destroyed: destroy it.
      await destroyContainerInstance(this.env, vmId).catch(() => {
        console.error("camelfs: failed boot container destruction pending", { vmId });
      });
      if (admitted.status === "fulfilled") await getTenantStub(this.env, meta.tenant_id).finishAbuseVm(vmId).catch(() => {});
      if (environment && started.status === "rejected" && /container_start_failed|container_exited/.test(String((started.reason as { code?: string })?.code ?? started.reason))) {
        // The snapshot may be gone (30 days without a restore): its holder builds it again; this boot fails.
        await reportEnvironmentRestoreFailed(this.env, meta.tenant_id, environment, String((started.reason as Error)?.message ?? started.reason)).catch(() => {});
      }
      await this.runtime.repository.leaseRef({ ref: refName, holder, release: true, expectedEpoch: lease.epoch }).catch(() => {});
      // The admission's refusal says why a VM may not start; report it before a start failure.
      if (started.status === "rejected") logVmBootFailed(this.env, { vmId, tenantId: meta.tenant_id, holder }, this.runtime.now() - requestedAt, bootFrom, started.reason);
      for (const r of [admitted, started]) if (r.status === "rejected") throw r.reason;
    }

    try {
      const mounted = await callContainerDaemon<{ access?: WorkspaceAccess; envKey?: string }>(this.env, vmId, "/mount", "POST", {
        vmId,
        lineage: meta.lineage,
        ref: refName,
        commit: lease.commit,
        tree,
        // Under limited egress (and behind the gateway of vault variables) every HTTPS connection is re-signed by the
        // platform CA; point the CA bundles at it. Vault variables hold their placeholders, never a secret.
        env: network || egressSecrets
          ? { ...(req.env ?? {}), ...egressSecretsShellEnv(egressSecrets), ...LIMITED_EGRESS_SHELL_ENV }
          : (req.env ?? {}),
        ...(access.readOnly ? { readOnly: true } : {}),
        ...(access.readOnlyPaths?.length ? { readOnlyPaths: access.readOnlyPaths } : {}),
        ...(access.sessionDir ? { sessionDir: true } : {}),
        ...(access.memoryDir ? { memoryDir: true } : {}),
      }, { network, prestarted: true });
      // The daemon echoes the access it mounted. An image from before read-only workspaces ignores the fields and
      // mounts writable: refuse it (the catch below destroys the container) rather than run writable.
      // The daemon also echoes the environment its container was restored with (its manifest): a VM that did not boot
      // from the environment's snapshot is refused.
      assertSandboxPolicyConfirmed("the workspace container", { networkKey, accessKey, ...(envKey ? { envKey } : {}) }, {
        networkKey,
        accessKey: mounted && typeof mounted === "object" && mounted.access ? workspaceAccessKey(normalizeWorkspaceAccess(mounted.access)) : accessKey === "" ? "" : undefined,
        envKey: mounted && typeof mounted === "object" && typeof mounted.envKey === "string" ? mounted.envKey : envKey === "" ? "" : undefined,
      });
      // The container is already running (containerStartMs), so this is the daemon's mount.
      lap("mountMs");
      // Admission may have been revoked by the tenant alarm during a slow cold boot.
      await getTenantStub(this.env,meta.tenant_id).admitAbuseVm(vmId,meta.lineage);
      lap("readmitVmMs");
    } catch (err) {
      // The container may already be running (mount or probe failed after start): stop it, or it is
      // billed until the platform evicts it. The random vmId suffix means nothing addresses it again.
      try {
        await destroyContainerInstance(this.env, vmId);
        await getTenantStub(this.env,meta.tenant_id).finishAbuseVm(vmId);
      } catch {
        console.error("camelfs: failed mount destruction pending",{vmId});
      }
      await this.runtime.repository.leaseRef({ ref: refName, holder, release: true, expectedEpoch: lease.epoch }).catch(() => {});
      logVmBootFailed(this.env, { vmId, tenantId: meta.tenant_id, holder }, this.runtime.now() - requestedAt, bootFrom, err);
      throw err;
    }

    this.sql.exec(
      `INSERT INTO vms (
         vm_id, ref, holder, lease_epoch, state, head_commit, vcpus, memory_mib,
         idle_timeout_s, created_at, last_active_at, lease_expires_at, total_duration_ms, billed_ms, network_key, access_key, env_key,
         size_key
       ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
      vmId,
      refName,
      holder,
      lease.epoch,
      lease.commit,
      vcpus,
      memoryMiB,
      idleTimeoutS,
      now,
      now,
      lease.expiresAt,
      networkKey,
      accessKey,
      envKey,
      effective,
    );
    await this.scheduleReapAlarm();
    logVmBoot(this.env, { vmId, tenantId: meta.tenant_id, holder }, marks, this.runtime.now() - requestedAt, kind, bootFrom);

    return {
      vmId,
      lineage: meta.lineage,
      ref: refName,
      holder,
      state: "running",
      headCommit: lease.commit,
      reused: false,
      leaseExpiresAt: lease.expiresAt,
      networkKey,
      accessKey,
      envKey,
      sizeKey,
    };
  }

  /** Daemon call scoped to a VM: a 410 vm_lost marks the row lost before the error propagates. */
  async vmDaemon<T>(vmId: string, path: string, payload: unknown): Promise<T> {
    try {
      return await callContainerDaemon<T>(this.env, vmId, path, "POST", payload);
    } catch (err) {
      if (isVmLostError(err)) {
        await this.markVmLost(vmId, `daemon ${path} answered vm_lost`);
      }
      throw err;
    }
  }

  /** True when the daemon still holds the session for vmId. */
  private async probeVmSession(vmId: string): Promise<boolean> {
    try {
      await callContainerDaemon(this.env, vmId, `/stats?vmId=${encodeURIComponent(vmId)}`, "GET");
      return true;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 410)) return false;
      throw err;
    }
  }

  /**
   * Records that the daemon no longer has this VM's session. The files in its workspace are gone
   * with the container; the row keeps the last committed head. The lease is released so the next
   * boot on the ref starts fresh from that head (getRunningVmByRef only returns 'running' rows).
   */
  private async markVmLost(vmId: string, reason: string): Promise<void> {
    const vm = this.runtime.storage.getVmRow(vmId);
    if (!vm || vm.state !== "running") return;
    const now = this.runtime.now();
    this.sql.exec(`UPDATE vms SET state = 'lost', last_active_at = ? WHERE vm_id = ? AND state = 'running'`, now, vmId);
    console.warn("camelfs: vm lost", { vmId, ref: vm.ref, holder: vm.holder, reason });
    await getTenantStub(this.env,this.runtime.hooks.requireLineage().tenant_id).finishAbuseVm(vmId, false);
    await this.runtime.repository.leaseRef({ ref: vm.ref, holder: vm.holder, release: true, expectedEpoch: vm.lease_epoch }).catch(
      () => {},
    );
    // The container that answered is a fresh one with no session; stop it rather than leave it billed.
    await destroyContainerInstance(this.env, vmId).catch((err) => {
      console.error("camelfs: destroy container of lost vm", vmId, err);
    });
  }

  private beginExec(vmId: string): void {
    this.activeExecs.set(vmId, (this.activeExecs.get(vmId) ?? 0) + 1);
  }

  /** The last command on a VM finished: it is idle again from now (its idle timeout restarts). */
  private endExec(vmId: string): void {
    const n = (this.activeExecs.get(vmId) ?? 0) - 1;
    if (n <= 0) {
      this.activeExecs.delete(vmId);
      this.sql.exec(`UPDATE vms SET busy_until = 0 WHERE vm_id = ?`, vmId);
    } else {
      this.activeExecs.set(vmId, n);
    }
  }

  /**
   * A VM with a command in flight is never idle. `activeExecs` covers this isolate; `busy_until`
   * (stamped at dispatch for the command's own deadline plus grace) covers a reaper running on a
   * fresh isolate after an eviction, when the in-memory set is empty but the shell is still working.
   */
  private isVmBusy(vm: { vm_id: string; busy_until?: number }, now: number): boolean {
    return this.activeExecs.has(vm.vm_id) || (vm.busy_until ?? 0) > now;
  }

  async execVm(vmId: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult> {
    const calledAt = this.runtime.now();
    this.runtime.hooks.requireLineage();
    const execId = (req.execId ?? "").trim() || randomId("exec");

    const existingReceipt = this.runtime.checkpoint.readExecReceipt(vmId, execId);
    if (existingReceipt) return existingReceipt;

    const status=await getTenantStub(this.env,this.runtime.hooks.requireLineage().tenant_id).getAbuseStatus();
    if(isSuspensionEnforced(status)) throw suspensionError(status,false);
    if(status.eligible && status.usage.vmMinutes>=status.quotas.vmMinutesPerDay) throw new ApiError(429,"new_tenant_vm_quota","New-account daily VM quota reached. Purchase credits or contact support.");
    const inProgressStop = this.stopping.get(vmId);
    if (inProgressStop) await inProgressStop.catch(() => {});

    const vm = this.runtime.storage.getVmRow(vmId);
    if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    if (vm.state === "lost") throw new ApiError(410, "vm_lost", `vm "${vmId}" was lost`);
    if (vm.state !== "running") throw new ApiError(410, "vm_stopped", `vm "${vmId}" is stopped`);
    if (req.networkKey !== undefined && (vm.network_key ?? "") !== req.networkKey) {
      // The caller's network policy changed since this VM booted: it boots one under the new policy (ensureVm).
      throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs under another network policy`);
    }
    if (req.envKey !== undefined && (vm.env_key ?? "") !== req.envKey) {
      throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs another sandbox environment`);
    }
    if (req.sizeKey !== undefined && (vm.size_key ?? "") !== (req.sizeKey === "" ? effectiveVmSize(null, this.env) : req.sizeKey)) {
      // A VM booted before sizes (size_key "") or at another default is replaced, never run as this size.
      throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs at another instance type`);
    }
    if (req.accessKey !== undefined && (vm.access_key ?? "") !== req.accessKey) {
      // The caller's read-only policy changed since this VM booted: it boots one under the new policy (ensureVm).
      throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs under another workspace policy`);
    }
    if (!req.command?.trim()) throw new ApiError(400, "invalid_request", "command is required");

    this.beginExec(vmId);
    try {
      return { ...(await this.runtime.checkpoint.execVmLocked(vm, execId, req)), serverMs: this.runtime.now() - calledAt };
    } finally {
      this.endExec(vmId);
      // Re-arm the reaper now that this VM counts as idle again (the alarm skips active execs).
      await this.scheduleReapAlarm().catch((err) => console.error("camelfs: schedule reap alarm", err));
    }
  }

  async renewVmLease(vmId: string, leaseS = 600): Promise<{ vmId: string; state: string; leaseExpiresAt: number }> {
    this.runtime.hooks.requireLineage();
    const vm = this.runtime.storage.getVmRow(vmId);
    if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    if (vm.state !== "running") throw new ApiError(400, "invalid_request", `vm "${vmId}" is not running`);
    const lease = await this.runtime.repository.leaseRef({ ref: vm.ref, holder: vm.holder, ttlMs: leaseS * 1000 });
    this.sql.exec(
      `UPDATE vms SET lease_epoch = ?, lease_expires_at = MAX(lease_expires_at, ?), last_active_at = ? WHERE vm_id = ?`,
      lease.epoch,
      lease.expiresAt,
      this.runtime.now(),
      vmId,
    );
    await this.scheduleReapAlarm();
    return { vmId, state: "running", leaseExpiresAt: Math.max(lease.expiresAt, vm.lease_expires_at) };
  }

  async getVmAbuseStats(vmId:string):Promise<{stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}> {
    return this.readVmAbuseStats(vmId,true);
  }

  /** Log-mode observation cannot trigger new stops, even against older daemon images.
   * Earlier persisted enforcement/recovery still requires the operator recovery action. */
  async getVmAbuseObservation(vmId:string):Promise<{stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}> {
    return this.readVmAbuseStats(vmId,false);
  }

  private async readVmAbuseStats(vmId:string,cleanup:boolean):Promise<{stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}> {
    const vm=this.runtime.storage.getVmRow(vmId);
    // Admission precedes /mount. A missing row can be a cold boot still in flight.
    if(!vm) return {stopped:false};
    if(vm.state!=="running") return {stopped:true};
    if(vm.abuse_stop_requested && vm.sync_failures>=STOP_SYNC_MAX_FAILURES) return {stopped:false,recoveryRequired:true};
    try {
      const stats=await callContainerDaemon<{egressBytes?:number;blobHashMismatches?:number}>(this.env,vmId,`/stats?vmId=${encodeURIComponent(vmId)}`,"GET");
      // Workspace blobs that arrived through the platform's interception with bytes not matching their address
      // (refetched, or the read failed): the daemon counts them since its start.
      if((stats.blobHashMismatches??0)>0) console.warn(JSON.stringify({event:"camelfs_blob_hash_mismatch",vmId,count:stats.blobHashMismatches}));
      return {stopped:false,egressBytes:stats.egressBytes};
    } catch(error) {
      if(!isVmUnavailableError(error)) throw error;
      if(!cleanup) {
        // A definite missing session can end observation accounting. A 404 may
        // instead mean an old daemon lacks the endpoint, so leave it untouched.
        if(isVmLostError(error)) return {stopped:true};
        throw error;
      }
      await this.retireUnavailableVm(vmId,error,"abuse probe found no VM session");
      return {stopped:true};
    }
  }

  private async retireUnavailableVm(vmId:string,error:unknown,reason:string):Promise<void> {
    // A 404 can mean an older daemon, with tenant processes still alive. Shut it
    // down before retiring the durable registration. A vm_lost response means
    // the daemon already confirmed that its session is gone.
    if(error instanceof ApiError && error.status===404) {
      if(this.env.CAMELFS_CONTAINER_URL) {
        try { await callContainerDaemon(this.env,vmId,"/unmount","POST",{vmId}); }
        catch(unmountError) { if(!isVmUnavailableError(unmountError)) throw unmountError; }
      } else await destroyContainerInstance(this.env,vmId);
    }
    await this.markVmLost(vmId,reason);
  }

  /** Old daemon images lack /pause; retire those sessions instead of retrying forever. */
  private async pauseVmForAbuse(vmId:string):Promise<boolean> {
    try {
      await callContainerDaemon(this.env,vmId,"/pause","POST",{vmId});
      return true;
    } catch(error) {
      if(!isVmUnavailableError(error)) throw error;
      await this.retireUnavailableVm(vmId,error,"abuse pause found no compatible VM session");
      return false;
    }
  }

  /** Operator recovery keeps the workspace and resumes paused commands. */
  async resumeVmAfterAbuse(vmId:string):Promise<void> {
    const inProgress=this.stopping.get(vmId);
    if(inProgress) { await inProgress.catch(()=>{}); return this.resumeVmAfterAbuse(vmId); }
    this.resuming.add(vmId);
    const recovery=this.resumeVmAfterAbuseLocked(vmId);
    this.stopping.set(vmId,recovery);
    try { await recovery; }
    finally { this.stopping.delete(vmId); this.resuming.delete(vmId); }
  }

  private async resumeVmAfterAbuseLocked(vmId:string):Promise<void> {
    const vm=this.runtime.storage.getVmRow(vmId);
    if(!vm || vm.state!=="running" || !vm.abuse_stop_requested) return;
    try { await callContainerDaemon(this.env,vmId,"/resume","POST",{vmId}); }
    catch(error) {
      if(!isVmUnavailableError(error)) throw error;
      await this.retireUnavailableVm(vmId,error,"abuse resume found no compatible VM session");
      return;
    }
    const now=this.runtime.now();
    this.sql.exec("UPDATE vms SET abuse_stop_requested=0,sync_failures=0,last_active_at=?,lease_expires_at=MAX(lease_expires_at,?) WHERE vm_id=?",now,now+600_000,vmId);
    await this.scheduleReapAlarm();
  }

  /** Explicit operator-only escape hatch after a checkpoint cannot be recovered. */
  async forceRetireVm(vmId:string):Promise<void> {
    const inProgress=this.stopping.get(vmId);
    if(inProgress) await inProgress.catch(()=>{});
    const vm=this.runtime.storage.getVmRow(vmId);
    if(!vm || vm.state!=="running") return;
    if(this.env.CAMELFS_CONTAINER_URL) {
      try { await callContainerDaemon(this.env,vmId,"/unmount","POST",{vmId}); }
      catch(error) { if(!isVmUnavailableError(error)) throw error; }
    } else await destroyContainerInstance(this.env,vmId);
    const now=this.runtime.now();
    const aliveMs=Math.max(now-vm.created_at,0);
    this.sql.exec("UPDATE vms SET state='lost',abuse_stop_requested=0,last_active_at=?,billed_ms=MAX(billed_ms,?) WHERE vm_id=? AND state='running'",now,aliveMs,vmId);
    await getTenantStub(this.env,this.runtime.hooks.requireLineage().tenant_id).finishAbuseVm(vmId);
    await this.runtime.repository.leaseRef({ref:vm.ref,holder:vm.holder,release:true,expectedEpoch:vm.lease_epoch});
  }

  async stopVmForAbuse(vmId:string):Promise<void> {
    // A cold boot may not have published its row. The admission is still durable in TenantDO.
    if(!this.runtime.storage.getVmRow(vmId)) { await destroyContainerInstance(this.env,vmId); return; }
    await this.runtime.hooks.stopVmInternal(vmId,true,{force:true,abuse:true});
  }

  async stopVm(vmId: string): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number }> {
    this.runtime.hooks.requireLineage();
    return this.runtime.hooks.stopVmInternal(vmId, true);
  }

  /**
   * Stops a VM after committing its uncommitted workspace changes. A command in flight keeps the
   * VM (the caller sees state "running"); `force` overrides that for lineage deletion and
   * holder changes. A failed final sync keeps the VM too, so nothing is lost: the alarm retries
   * after STOP_SYNC_RETRY_MS, up to STOP_SYNC_MAX_FAILURES times for an ordinary stop. An abuse
   * stop is durable and keeps the paused VM until its checkpoint succeeds.
   */
  async stopVmInternal(
    vmId: string,
    commitWorkspace: boolean,
    opts?: { force?: boolean; reap?: boolean; abuse?: boolean },
  ): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number }> {
    const vm = this.runtime.storage.getVmRow(vmId);
    if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    if (vm.state !== "running") {
      await getTenantStub(this.env,this.runtime.hooks.requireLineage().tenant_id).finishAbuseVm(vmId,false);
      return { vmId: vm.vm_id, state: vm.state, commit: vm.head_commit, unbilledMs: 0 };
    }
    if (opts?.abuse) {
      // Persist before any external await: a later alarm, eviction or ordinary stop must keep
      // the same checkpoint guarantees, including when this request fails partway through.
      this.sql.exec("UPDATE vms SET abuse_stop_requested = 1 WHERE vm_id = ?", vmId);
      vm.abuse_stop_requested = 1;
    }
    const abuse = Boolean(vm.abuse_stop_requested);
    if(abuse && vm.sync_failures>=STOP_SYNC_MAX_FAILURES) {
      throw new ApiError(409,"vm_recovery_required",`VM checkpoint failed ${STOP_SYNC_MAX_FAILURES} times. The workspace is paused; an operator must resume or force-retire it.`);
    }
    if (this.isVmBusy(vm, this.runtime.now()) && !opts?.force && !abuse) {
      return { vmId: vm.vm_id, state: "running", commit: vm.head_commit, unbilledMs: 0 };
    }
    const inProgress = this.stopping.get(vmId);
    if (inProgress) {
      // An ordinary stop can already be awaiting its snapshot. Stop execution immediately;
      // that stop rereads the durable flag before handling errors or destroying the VM.
      if (abuse && !this.resuming.has(vmId) && !await this.pauseVmForAbuse(vmId)) return {vmId,state:"lost",commit:vm.head_commit,unbilledMs:0};
      await inProgress.catch(() => {});
      return this.runtime.hooks.stopVmInternal(vmId, commitWorkspace, opts);
    }
    const run = this.stopVmLocked(vm, abuse || commitWorkspace, { ...opts, abuse });
    this.stopping.set(vmId, run);
    try {
      return await run;
    } catch(error) {
      const current=this.runtime.storage.getVmRow(vmId);
      const code=error instanceof ApiError?error.code:undefined;
      if(current?.state==="running" && current.abuse_stop_requested && code!=="final_sync_failed" && code!=="vm_recovery_required") {
        // Pause and destruction failures count too; no automatic stop path may
        // retry an unavailable daemon forever.
        const failures=current.sync_failures+1;
        this.sql.exec("UPDATE vms SET sync_failures=? WHERE vm_id=?",failures,vmId);
        if(failures>=STOP_SYNC_MAX_FAILURES) {
          throw new ApiError(409,"vm_recovery_required",`VM stop failed ${STOP_SYNC_MAX_FAILURES} times. An operator must resume or force-retire it.`);
        }
        await this.scheduleReapAlarm();
      }
      throw error;
    } finally {
      this.stopping.delete(vmId);
    }
  }

  private async stopVmLocked(
    vm: VmRow,
    commitWorkspace: boolean,
    opts?: { force?: boolean; reap?: boolean; abuse?: boolean },
  ): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number }> {
    const vmId = vm.vm_id;
    let abuse = opts?.abuse === true;
    const refreshAbuse = () => abuse ||= Boolean(this.runtime.storage.getVmRow(vmId)?.abuse_stop_requested);
    let headCommit = vm.head_commit;
    if(abuse && !await this.pauseVmForAbuse(vmId)) return {vmId,state:"lost",commit:headCommit,unbilledMs:0};
    if (commitWorkspace) {
      try {
        const staged = await this.runtime.checkpoint.collectWorkspaceDelta(vmId,abuse);
        if (staged.updates.length > 0) {
          const cr = await this.runtime.checkpoint.commitStagedDelta(
            vmId,
            `agent:${vm.holder}`,
            "vm stop: final workspace sync",
            staged,
            refreshAbuse(),
          );
          if (cr.changed) headCommit = cr.commit;
        }
      } catch (err) {
        refreshAbuse();
        if (isVmLostError(err)) {
          // vmDaemon usually performed this cleanup already. Keep the return
          // idempotent for any other checkpoint phase reporting a lost session.
          // Never unmount it again or charge the unobserved interval.
          await this.markVmLost(vmId,"final checkpoint reported vm_lost");
          return {vmId,state:"lost",commit:headCommit,unbilledMs:0};
        } else if (isNonRetryableSyncError(err) && !abuse) {
          if (opts?.reap || opts?.force) {
            console.error(
              "camelfs: final workspace sync failed with non-retryable error; stopping vm without committing oversized workspace delta",
              {
                vmId,
                status: (err as ApiError).status,
                code: (err as ApiError).code,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          } else {
            // Surface non-retryable 413 directly to explicit stopVm callers without deferring reap timers.
            throw err;
          }
        } else if ((vm.sync_failures ?? 0) + 1 < STOP_SYNC_MAX_FAILURES || abuse) {
          const retryAt = this.runtime.now() + STOP_SYNC_RETRY_MS;
          this.sql.exec(
            `UPDATE vms SET sync_failures = sync_failures + 1, last_active_at = ?, lease_expires_at = MAX(lease_expires_at, ?)
             WHERE vm_id = ?`,
            retryAt - (vm.idle_timeout_s > 0 ? vm.idle_timeout_s * 1000 : 0),
            retryAt,
            vmId,
          );
          if(abuse && vm.sync_failures+1>=STOP_SYNC_MAX_FAILURES) {
            throw new ApiError(409,"vm_recovery_required",`VM checkpoint failed ${STOP_SYNC_MAX_FAILURES} times. The workspace is paused; an operator must resume or force-retire it.`);
          }
          await this.scheduleReapAlarm();
          const apiErr = err instanceof ApiError ? err : null;
          throw new ApiError(
            apiErr?.status && apiErr.status >= 500 ? apiErr.status : 503,
            "final_sync_failed",
            `vm "${vmId}" kept running: final workspace sync failed (${apiErr?.code ?? "error"}: ${
              err instanceof Error ? err.message : String(err)
            }); retrying`,
          );
        } else {
          console.error("camelfs: final workspace sync failed repeatedly; stopping vm with uncommitted changes", {
            vmId,
            failures: (vm.sync_failures ?? 0) + 1,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if(refreshAbuse()) {
      // Do not retire the durable VM registration until execution has actually stopped.
      // A failed destroy propagates to TenantDO's alarm and is retried.
      if(this.env.CAMELFS_CONTAINER_URL) await callContainerDaemon(this.env,vmId,"/unmount","POST",{vmId});
      else await destroyContainerInstance(this.env,vmId);
    } else {
      await callContainerDaemon(this.env, vmId, "/unmount", "POST", { vmId }).catch(() => {});
      await destroyContainerInstance(this.env, vmId).catch((err) => {
        console.error("camelfs: destroy container on stop", vmId, err);
      });
    }
    await this.runtime.repository.leaseRef({
      ref: vm.ref,
      holder: vm.holder,
      release: true,
      expectedEpoch: vm.lease_epoch,
    }).catch(() => {});

    const now = this.runtime.now();
    const aliveMs = Math.max(now - vm.created_at, 0);
    const unbilledMs = Math.max(aliveMs - vm.billed_ms, 0);
    const finalState = "stopped";
    this.sql.exec(
      `UPDATE vms SET state = ?, head_commit = ?, last_active_at = ?, billed_ms = billed_ms + ? WHERE vm_id = ? AND state = 'running'`,
      finalState,
      headCommit,
      now,
      unbilledMs,
      vmId,
    );
    await getTenantStub(this.env,this.runtime.hooks.requireLineage().tenant_id).finishAbuseVm(vmId);
    return { vmId, state: finalState, commit: headCommit, unbilledMs };
  }

  async getVm(vmId: string): Promise<CamelFsVmInfo> {
    const meta = this.runtime.hooks.requireLineage();
    const vm = this.runtime.storage.getVmRow(vmId);
    if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    return {
      vmId: vm.vm_id,
      lineage: meta.lineage,
      ref: vm.ref,
      holder: vm.holder,
      state: vm.state,
      headCommit: vm.head_commit,
      leaseExpiresAt: vm.lease_expires_at,
    };
  }

  /** Admin/ops view of this lineage's VM rows (most recent first). */
  async listVms(opts?: { limit?: number }): Promise<CamelFsVmRow[]> {
    this.runtime.hooks.requireLineage();
    const limit = opts?.limit && opts.limit > 0 ? Math.min(opts.limit, 200) : 50;
    const rows = this.runtime.rows(VmRowSchema, `SELECT * FROM vms ORDER BY created_at DESC LIMIT ?`, limit);
    return rows.map((vm) => ({
      vmId: vm.vm_id,
      ref: vm.ref,
      holder: vm.holder,
      state: vm.state,
      headCommit: vm.head_commit,
      createdAt: vm.created_at,
      lastActiveAt: vm.last_active_at,
      leaseExpiresAt: vm.lease_expires_at,
      idleTimeoutS: vm.idle_timeout_s,
      syncFailures: vm.sync_failures ?? 0,
      execInFlight: this.isVmBusy(vm, this.runtime.now()),
      busyUntil: vm.busy_until ?? 0,
      billedMs: vm.billed_ms ?? 0,
      sizeKey: vm.size_key ?? "",
    }));
  }

  private runningVms() {
    return this.runtime.rows(VmReapRowSchema,
      `SELECT vm_id, last_active_at, idle_timeout_s, lease_expires_at, busy_until, abuse_stop_requested, sync_failures
       FROM vms WHERE state = 'running'`);
  }

  private async scheduleReapAlarm(): Promise<void> {
    const running = this.runningVms();
    const now = this.runtime.now();
    let nextAt = Number.POSITIVE_INFINITY;
    for (const vm of running) {
      if (vm.abuse_stop_requested) {
        if(vm.sync_failures>=STOP_SYNC_MAX_FAILURES) continue;
        nextAt = Math.min(nextAt, now + STOP_SYNC_RETRY_MS);
        continue;
      }
      if (this.activeExecs.has(vm.vm_id)) {
        // execVm re-arms when it finishes, but if this isolate dies mid-exec nothing will: arm at the
        // durable busy_until so the VM is reaped after its command's deadline.
        if (vm.busy_until > now) nextAt = Math.min(nextAt, vm.busy_until);
        continue;
      }
      if (vm.busy_until > now) {
        // Busy per the durable marker only (this isolate did not dispatch it): look again when the
        // command's deadline has passed.
        nextAt = Math.min(nextAt, vm.busy_until);
        continue;
      }
      if (vm.lease_expires_at > 0) nextAt = Math.min(nextAt, vm.lease_expires_at);
      if (vm.idle_timeout_s > 0) nextAt = Math.min(nextAt, vm.last_active_at + vm.idle_timeout_s * 1000);
    }
    if (Number.isFinite(nextAt)) {
      // One alarm per DO: never push out an earlier one (an outbox retry, a pending reap).
      await this.runtime.storage.armAlarmNoLaterThan(Math.max(nextAt, this.runtime.now() + 1000));
    }
  }

  async alarm(): Promise<void> {
    if (this.runtime.storage.countOutbox() > 0) {
      await this.runtime.storage.flushOutboxToR2().catch((err) => {
        console.warn("camelfs: alarm outbox flush failed", err instanceof Error ? err.message : String(err));
      });
    }
    const now = this.runtime.now();
    const running = this.runningVms();
    for (const vm of running) {
      if(vm.abuse_stop_requested && vm.sync_failures>=STOP_SYNC_MAX_FAILURES) continue;
      if (this.isVmBusy(vm, now) && !vm.abuse_stop_requested) continue;
      const leaseExpired = vm.lease_expires_at > 0 && now >= vm.lease_expires_at;
      const idleExpired = vm.idle_timeout_s > 0 && now - vm.last_active_at >= vm.idle_timeout_s * 1000;
      if (vm.abuse_stop_requested || leaseExpired || idleExpired) {
        await this.runtime.hooks.stopVmInternal(vm.vm_id, true, { reap: true }).catch((err) => {
          console.error("camelfs: reaper stop failed", vm.vm_id, err instanceof Error ? err.message : String(err));
          // The row still looks reapable, so without a backoff the alarm would retry at 1 Hz
          // (one collect_delta round trip per second). The sync-failure path already deferred
          // the row to its retry time; MAX keeps that and only lifts rows nothing deferred.
          const retryAt = this.runtime.now() + STOP_SYNC_RETRY_MS;
          this.sql.exec(
            `UPDATE vms SET lease_expires_at = MAX(lease_expires_at, ?), last_active_at = MAX(last_active_at, ?)
             WHERE vm_id = ? AND state = 'running'`,
            retryAt,
            retryAt - (vm.idle_timeout_s > 0 ? vm.idle_timeout_s * 1000 : 0),
            vm.vm_id,
          );
        });
      }
    }
    await this.scheduleReapAlarm();
    if (this.runtime.storage.countOutbox() > 0) {
      await this.runtime.storage.armAlarmNoLaterThan(this.runtime.now() + OUTBOX_RETRY_MS);
    }
    await this.runtime.storage.runStorageMaintenance().catch((err) => {
      console.error("camelfs: storage maintenance failed", err instanceof Error ? err.message : String(err));
    });
  }
}
