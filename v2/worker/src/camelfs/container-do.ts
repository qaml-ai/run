import { DurableObject } from "cloudflare:workers";
import { type Env } from "../types.ts";
import { type EgressSecretsProps } from "../lib/egress-secrets.ts";
import { type SandboxEgress } from "../lib/network-policy.ts";
import { BLOB_HOST, type EgressProps } from "./gateway.ts";
import { ContainerLifecycle } from "./container-lifecycle.ts";
import { ContainerEnvironments } from "./container-environment.ts";
import { runContainer } from "./container-effect.ts";

export { CamelfsBlobGateway, CamelfsEgressGateway } from "./gateway.ts";
export { CONTAINER_READY_TIMEOUT_MS, EGRESS_CA_PATH, LIMITED_EGRESS_SHELL_ENV, type VmEnvironment } from "./container-lifecycle.ts";
export { environmentHolderName } from "./container-environment.ts";
export { DAEMON_PROTOCOL } from "./container-effect.ts";
export { PROXY_MAX_TIMEOUT_MS, EXEC_CALL_GRACE_MS, daemonCallTimeoutMs, callContainerDaemon, prestartContainer, destroyContainerInstance } from "./container-daemon.ts";

declare global {
  namespace Cloudflare {
    interface GlobalProps { mainModule: typeof import("../index.ts"); }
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
export class CamelfsContainerDO extends DurableObject<Env> {
  #lifecycle = new ContainerLifecycle(this.ctx, this.env, {
    interceptBlobRequests: (container) => this.interceptBlobRequests(container),
    interceptEgress: (container, egress, secrets) => this.interceptEgress(container, egress, secrets),
    environmentAlarm: () => this.#environments.environmentAlarm(),
  });

  #environments = new ContainerEnvironments(this.ctx, this.env, {
    resetOrphanAlarm: () => this.#lifecycle.resetOrphanAlarm(),
    imageRef: () => this.#lifecycle.imageRef(),
    putEgress: (egress) => this.#lifecycle.putEgress(egress),
    proxy: (...args) => this.proxy(...args),
    destroyContainer: () => this.destroyContainer(),
  });

  initializeLineage(...args: Parameters<ContainerLifecycle["initializeLineage"]>) {
    return runContainer(this.#lifecycle.initializeLineage(...args));
  }

  prestart(...args: Parameters<ContainerLifecycle["prestart"]>) {
    return runContainer(this.#lifecycle.prestart(...args));
  }

  readBlob(hash: string) {
    return runContainer(this.#lifecycle.readBlob(hash));
  }

  alarm() {
    return runContainer(this.#lifecycle.alarm());
  }

  environmentEnsure(...args: Parameters<ContainerEnvironments["environmentEnsure"]>) {
    return runContainer(this.#environments.environmentEnsure(...args));
  }

  environmentAwait(input: Parameters<ContainerEnvironments["environmentEnsure"]>[0], waitMs: number) {
    return runContainer(this.#environments.environmentAwait(input, waitMs, (args) => this.environmentEnsure(args)));
  }

  environmentStatus(...args: Parameters<ContainerEnvironments["environmentStatus"]>) {
    return runContainer(this.#environments.environmentStatus(...args));
  }

  environmentRestoreFailed(...args: Parameters<ContainerEnvironments["environmentRestoreFailed"]>) {
    return runContainer(this.#environments.environmentRestoreFailed(...args));
  }

  protected wakeEnvWaiters(): void {
    this.#environments.wakeEnvWaiters();
  }

  proxy(...args: Parameters<ContainerLifecycle["proxy"]>) {
    return runContainer(this.#lifecycle.proxy(...args));
  }

  destroyContainer() {
    return runContainer(this.#lifecycle.destroyContainer());
  }

  /**
   * Limited egress: the container's internet is off and every HTTP (port 80) and HTTPS (port 443) request goes to
   * CamelfsEgressGateway. Registered after the blob host so `camelfs.internal` keeps its own handler. HTTPS
   * intercepts must exist before start() so the platform writes the interception CA the container trusts.
   */
  protected async interceptEgress(
    container: Pick<Container, "interceptAllOutboundHttp" | "interceptOutboundHttps">,
    egress: SandboxEgress | null,
    secrets: EgressSecretsProps | null = null,
  ): Promise<void> {
    // egress null: an unrestricted VM routed through the gateway only for its vault variables.
    const props: EgressProps = {
      allowedHosts: egress ? egress.allowedHosts : null,
      ...(egress?.blockedHosts?.length ? { blockedHosts: egress.blockedHosts } : {}),
      ...(secrets ? { secrets } : {}),
    };
    const gateway = this.ctx.exports.CamelfsEgressGateway({ props });
    // Unrestricted with vault variables: only HTTPS goes through the gateway (secrets are never put in plain HTTP);
    // everything else leaves as before.
    if (egress) await container.interceptAllOutboundHttp(gateway);
    await container.interceptOutboundHttps("*", gateway);
  }

  /** A protected hook also lets local tests exercise the real loopback binding without a VM. */
  protected async interceptBlobRequests(container: Pick<Container, "interceptOutboundHttp">): Promise<void> {
    await container.interceptOutboundHttp(BLOB_HOST, this.ctx.exports.CamelfsBlobGateway({
      props: { containerId: this.ctx.id.toString() },
    }));
  }
}
