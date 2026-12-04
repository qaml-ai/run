import {
  CamelfsBlobGateway,
  CamelfsContainerDO as RuntimeContainerDO,
  CamelfsEgressGateway,
  DAEMON_PROTOCOL,
  LIMITED_EGRESS_SHELL_ENV,
} from "../../worker/src/camelfs/container-do.ts";
import { CamelfsLineageDO } from "../../worker/src/camelfs/lineage-do.ts";
import { TenantDO } from "../../worker/src/tenant-do.ts";
import type { NetworkPolicy } from "../../worker/src/lib/network-policy.ts";
import { egressSecretsShellEnv, type EgressSecretBinding, type EgressSecretsProps } from "../../worker/src/lib/egress-secrets.ts";
import { sealSecretBound } from "../../worker/src/crypto.ts";
import { NS_GITHUB_TOKEN, storeGitHubToken } from "../../worker/src/compat/anthropic/github.ts";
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
  // Vault variables on limited networking (tests/camelfs-outbound-container.test.ts).
  hugo: { allowedHosts: ["example.com", "example.org"] },
  // A denylist with a vault variable whose credential allows the blocked host: it stays blocked.
  gina: { allowedHosts: [], blockedHosts: ["example.org"] },
  // A GitHub repository resource's clone and push under limited networking (github.com allowed).
  greta: { allowedHosts: ["github.com", "example.com"] },
};

/**
 * Lineages whose VM has vault environment variables (`lib/egress-secrets.ts`): vera unrestricted, hugo limited, gina a denylist. The
 * placeholders are fixed here; the secrets are sealed into the tenant's vault by `cred` (never in the container).
 */
const SECRETS: Record<string, EgressSecretBinding[]> = {
  vera: [
    { name: "A_KEY", placeholder: "camelrun_ph_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", facade: "cma", credentialId: "vcrd_a" },
    { name: "B_KEY", placeholder: "camelrun_ph_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", facade: "cma", credentialId: "vcrd_b" },
  ],
  hugo: [
    { name: "A_KEY", placeholder: "camelrun_ph_FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF", facade: "cma", credentialId: "vcrd_a" },
  ],
  gina: [
    { name: "A_KEY", placeholder: "camelrun_ph_GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG", facade: "cma", credentialId: "vcrd_a" },
  ],
  // `github_repository` resources (compat/anthropic/github.ts): gita unrestricted, greta limited.
  gita: [
    { name: "CMA_GITHUB_TOKEN_01gita", placeholder: "camelrun_ph_HHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHH", facade: "cma", credentialId: "sesrsc_01gita", kind: "github" },
  ],
  greta: [
    { name: "CMA_GITHUB_TOKEN_01greta", placeholder: "camelrun_ph_IIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIII", facade: "cma", credentialId: "sesrsc_01greta", kind: "github" },
  ],
};
const secretsOf = (lineage: string): EgressSecretsProps | null =>
  SECRETS[lineage] ? { tenantId: `tenant-${lineage}`, bindings: SECRETS[lineage]! } : null;

/** Exercises the real container start and egress path without mounting FUSE. */
export class CamelfsContainerDO extends RuntimeContainerDO {
  /** `current` is the Worker's DAEMON_PROTOCOL, so the test follows protocol bumps instead of pinning a number. */
  async upgradeWarmContainer(): Promise<{ tokenChanged: boolean; protocol: number | undefined; current: number }> {
    const previousToken = await this.ctx.storage.get<string>("daemon-control-token-v1");
    if (!this.ctx.container?.running || !previousToken) throw new Error("Expected a warm authenticated container");
    await this.ctx.storage.put("daemon-protocol", 2);
    await this.proxy("/healthz", "GET");
    const nextToken = await this.ctx.storage.get<string>("daemon-control-token-v1");
    return {
      tokenChanged: Boolean(nextToken && nextToken !== previousToken),
      protocol: await this.ctx.storage.get<number>("daemon-protocol"),
      current: DAEMON_PROTOCOL,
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

  /**
   * Runs each command as the tenant user, with the shell environment a VM of this policy gets (the lineage DO's
   * `/mount` env: the CA settings when intercepted, and each vault variable's placeholder).
   */
  async tenantShell(commands: string[], limited: boolean, secrets: EgressSecretBinding[] = []): Promise<Array<{ exitCode: number; stdout: string; stderr: string }>> {
    await this.proxy("/healthz", "GET");
    const env = Object.entries({
      ...egressSecretsShellEnv(secrets),
      ...(limited || secrets.length ? LIMITED_EGRESS_SHELL_ENV : {}),
    }).map(([k, v]) => `${k}=${v}`);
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
    const match = /^\/_fixture\/([a-z]+)\/(seed|curl|stop|upgrade|shell|cred|ghtoken)$/.exec(new URL(request.url).pathname);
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
    if (match[2] === "cred") {
      // A vault credential as the facades store it (compat/vaults.ts), sealed for this tenant and credential.
      const body = await request.json() as { id: string; name: string; secret?: string; archived?: boolean; hosts: string[]; header?: boolean; body?: boolean };
      const tenantId = `tenant-${lineage}`;
      const tenant = env.TENANT_DO.getByName(tenantId);
      const now = Date.now();
      await tenant.compatPut("cma.vault_credential", body.id, {
        credential: {
          id: body.id, vault_id: "vlt_fixture", name: null, metadata: {}, auth_type: "environment_variable",
          mcp_server_url: "", url_key: `env:${body.name}`, secret_name: body.name,
          networking: { type: "limited", allowed_hosts: body.hosts },
          injection_location: { header: body.header ?? true, body: body.body ?? false },
          created_at: now, updated_at: now, archived_at: body.archived ? now : null,
          sealed: body.archived || body.secret === undefined
            ? null
            : await sealSecretBound(body.secret, env.VAULT_SECRET!, `vault-credential:${tenantId}:cma:${body.id}`),
        },
      }, "vlt_fixture");
      return Response.json({ stored: true });
    }
    if (match[2] === "ghtoken") {
      // A github_repository resource's token as the facade stores it (github.ts), or its deletion.
      const body = await request.json() as { id: string; token?: string | null; deleted?: boolean };
      const tenantId = `tenant-${lineage}`;
      const tenant = env.TENANT_DO.getByName(tenantId);
      if (body.deleted) await tenant.compatDelete(NS_GITHUB_TOKEN, body.id);
      else await storeGitHubToken(env, tenant as never, tenantId, "sesn_fixture", body.id, body.token ?? null);
      return Response.json({ stored: true });
    }
    const vmId = `vm_${btoa(lineage).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_")}_0000000000000000`;
    const containers = env.CAMELFS_CONTAINER_DO as unknown as DurableObjectNamespace<CamelfsContainerDO>;
    const container = containers.get(containers.idFromName(vmId));
    await container.initializeLineage(vmId, NETWORK[lineage] ?? null, null, null, secretsOf(lineage));
    if (match[2] === "stop") {
      await container.destroyContainer();
      return Response.json({ stopped: true });
    }
    if (match[2] === "upgrade") return Response.json(await container.upgradeWarmContainer());
    if (match[2] === "shell") {
      const { commands } = await request.json() as { commands: string[] };
      return Response.json(await container.tenantShell(commands, Boolean(NETWORK[lineage]), SECRETS[lineage] ?? []));
    }
    const body = await request.json() as { hash: string; spoofLineage?: string };
    if (!/^[a-f0-9]{64}$/.test(body.hash)) return new Response(null, { status: 400 });
    return Response.json(await container.curlBlob(body.hash, body.spoofLineage));
  },
};
