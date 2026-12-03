import {
  CamelfsBlobGateway,
  CamelfsContainerDO as RuntimeContainerDO,
  CamelfsEgressGateway,
  LIMITED_EGRESS_SHELL_ENV,
} from "../../worker/src/camelfs/container-do.ts";
import { CamelfsLineageDO } from "../../worker/src/camelfs/lineage-do.ts";
import { TenantDO } from "../../worker/src/tenant-do.ts";
import type { NetworkPolicy } from "../../worker/src/lib/network-policy.ts";
import type { Env } from "../../worker/src/types.ts";

// A lineage admits its storage against its tenant's quota (TenantDO), so the tenant must exist.
export { CamelfsBlobGateway, CamelfsEgressGateway, CamelfsLineageDO, TenantDO };

/** Lineages whose VM runs under limited networking; the others are unrestricted. */
const NETWORK: Record<string, NetworkPolicy> = {
  carol: { allowedHosts: ["example.com"] },
  // A denylist (OpenAI's network.blocked_domains): every host but example.org.
  erin: { allowedHosts: [], blockedHosts: ["example.org"] },
  // Egress throughput (tests/camelfs-outbound-container.test.ts): the Debian CDN through the gateway.
  frank: { allowedHosts: ["deb.debian.org"] },
};

/** Exercises the real container start and egress path without mounting FUSE. */
export class CamelfsContainerDO extends RuntimeContainerDO {
  async upgradeWarmContainer(): Promise<{ tokenChanged: boolean; protocol: number | undefined }> {
    const previousToken = await this.ctx.storage.get<string>("daemon-control-token-v1");
    if (!this.ctx.container?.running || !previousToken) throw new Error("Expected a warm authenticated container");
    await this.ctx.storage.put("daemon-protocol", 2);
    await this.proxy("/healthz", "GET");
    const nextToken = await this.ctx.storage.get<string>("daemon-control-token-v1");
    return {
      tokenChanged: Boolean(nextToken && nextToken !== previousToken),
      protocol: await this.ctx.storage.get<number>("daemon-protocol"),
    };
  }

  async curlBlob(hash: string, spoofLineage?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    // The production path installs interception, starts the daemon, and checks its protocol.
    await this.proxy("/healthz", "GET");
    const args = [
      "/usr/sbin/runuser", "-u", "node", "--", "curl",
      "--silent", "--show-error", "--max-time", "15", "--write-out", "\n%{http_code}",
    ];
    if (spoofLineage) args.push("--header", `X-Camelfs-Lineage: ${spoofLineage}`, "--header", `X-Camel-Vm-Id: ${spoofLineage}`);
    args.push(`http://camelfs.internal/objects/${hash}`);
    const proc = await this.ctx.container!.exec(args, { stdout: "pipe", stderr: "pipe" });
    const result = await proc.output();
    const decoder = new TextDecoder();
    return { exitCode: result.exitCode, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) };
  }

  /** Runs each command as the tenant user, with the shell environment a VM of this policy gets. */
  async tenantShell(commands: string[], limited: boolean): Promise<Array<{ exitCode: number; stdout: string; stderr: string }>> {
    await this.proxy("/healthz", "GET");
    const env = Object.entries(limited ? LIMITED_EGRESS_SHELL_ENV : {}).map(([k, v]) => `${k}=${v}`);
    const out = [];
    for (const command of commands) {
      const proc = await this.ctx.container!.exec(
        ["/usr/sbin/runuser", "-u", "node", "--", "/usr/bin/env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", ...env, "bash", "-c", command],
        { stdout: "pipe", stderr: "pipe" },
      );
      const result = await proc.output();
      const decoder = new TextDecoder();
      out.push({ exitCode: result.exitCode, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) });
    }
    return out;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const match = /^\/_fixture\/([a-z]+)\/(seed|curl|stop|upgrade|shell)$/.exec(new URL(request.url).pathname);
    if (!match) return new Response(null, { status: 404 });
    const lineage = match[1]!;
    const lineages = env.CAMELFS_LINEAGE_DO as unknown as DurableObjectNamespace<CamelfsLineageDO>;
    const owner = lineages.get(lineages.idFromName(lineage));
    if (match[2] === "seed") {
      const tenantId = `tenant-${lineage}`;
      await env.TENANT_DO.getByName(tenantId).initTenant({
        tenantId, name: "Outbound fixture", keyId: "key", keyHash: "hash", keyPrefix: "test",
      });
      await owner.createLineage({ lineage, tenantId });
      await owner.write({ ref: "refs/heads/main", puts: [{ path: "private.txt", content: `${lineage}-private` }] });
      await owner.outboxStatus({ flush: true });
      return Response.json({ seeded: true });
    }
    const vmId = `vm_${btoa(lineage).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_")}_0000000000000000`;
    const containers = env.CAMELFS_CONTAINER_DO as unknown as DurableObjectNamespace<CamelfsContainerDO>;
    const container = containers.get(containers.idFromName(vmId));
    await container.initializeLineage(vmId, NETWORK[lineage] ?? null);
    if (match[2] === "stop") {
      await container.destroyContainer();
      return Response.json({ stopped: true });
    }
    if (match[2] === "upgrade") return Response.json(await container.upgradeWarmContainer());
    if (match[2] === "shell") {
      const { commands } = await request.json() as { commands: string[] };
      return Response.json(await container.tenantShell(commands, Boolean(NETWORK[lineage])));
    }
    const body = await request.json() as { hash: string; spoofLineage?: string };
    if (!/^[a-f0-9]{64}$/.test(body.hash)) return new Response(null, { status: 400 });
    return Response.json(await container.curlBlob(body.hash, body.spoofLineage));
  },
};
