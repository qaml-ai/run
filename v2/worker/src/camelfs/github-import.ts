/** Async GitHub repo import into a swarm-owned camelFS repo via a short-lived VM + read-only egress token (B5, M4, M5). */
import { CamelFsClient, type CamelFsClientEnv } from "../camelfs.ts";
import type { RepoRef } from "../lib/coding-task.ts";
import { apiError } from "../lib/error-codes.ts";
import { classifyCloneFailure, cloneScript, githubBinding, NS_GITHUB_TOKEN, scrub, storeGitHubToken } from "../lib/github-repos.ts";
import { sleep } from "../lib/reliable.ts";
import { SWARM_IMPORT_MAX_FILE_BYTES, SWARM_IMPORT_MAX_FILES, SWARM_IMPORT_MAX_TOTAL_BYTES, SWARM_IMPORT_TIMEOUT_S } from "../lib/swarm-repo.ts";
import { deploymentVmSize, vmSizesSupported, type VmSize } from "../lib/vm-size.ts";
import { billedInstanceType, bootConfirmedVm, buildVmBootRequest } from "../pi/camelfs-env.ts";
import { calculateVmCostUsd } from "../pi/models.ts";
import { callTenantRpcOrPending, getTenantStub } from "../tenant-rpc.ts";
import { assertByokInfraFunds } from "../tenant/shared.ts";
import { extractApiError, type Env } from "../types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/** Deletes any sealed/reference GitHub import token left for `swarmId`. */
export async function cleanupSwarmImportToken(tenantStub: Pick<TenantStub, "compatDelete">, swarmId: string): Promise<void> {
  await tenantStub.compatDelete(NS_GITHUB_TOKEN, `swm_gh_${swarmId}`).catch(() => {});
}

/** Stops an active GitHub import VM on cancellation or failure. */
export async function stopSwarmImportVm(env: CamelFsClientEnv, tenantId: string, vmId: string, lineage: string): Promise<void> {
  await new CamelFsClient(env, tenantId).stopVm(vmId, lineage).catch(() => {});
}

/** Stops a VM and waits through `final_sync_continuing` until the final checkpoint commits or retries exhaust. */
export async function stopVmFlushed(
  cfs: Pick<CamelFsClient, "stopVm">,
  vmId: string,
  lineage: string,
  opts?: { attempts?: number; delayMs?: number; signal?: AbortSignal; force?: boolean },
): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number } | null> {
  const attempts = opts?.attempts ?? 60;
  const delayMs = opts?.delayMs ?? 500;
  for (let i = 0; i < attempts; i++) {
    if (opts?.signal?.aborted) throw apiError("swarm_cancelled", "Swarm was cancelled");
    try {
      return await cfs.stopVm(vmId, lineage, { force: opts?.force });
    } catch (err) {
      if (extractApiError(err)?.code !== "final_sync_continuing" || i === attempts - 1) throw err;
      await sleep(delayMs, opts?.signal);
    }
  }
  return null;
}

export interface ImportGitHubRepoParams {
  env: Env;
  tenantId: string;
  swarmId: string;
  repo: RepoRef;
  ref?: string;
  credential?: { id: string; key: string } | null;
  attempt: number;
  signal?: AbortSignal;
  onVmStarted?: (info: { vmId: string; lineage: string }) => void;
}

export interface ImportGitHubRepoResult {
  baseRepoId: string;
  baseLineage: string;
  baseRef: string;
  baseCommit: string;
  sourceSha: string;
  vmMs: number;
  costUsd: number;
}

/** Builds the shell command that clones into `/tmp/import`, strips `.git`, enforces bounds, and copies to `/workspace`. */
export function buildGitHubImportScript(params: { repo: RepoRef; ref?: string; envName: string; hasToken: boolean }): string {
  const checkout = params.ref
    ? (/^[0-9a-f]{40}$/i.test(params.ref) ? { type: "commit" as const, sha: params.ref } : { type: "branch" as const, name: params.ref })
    : null;
  const clone = cloneScript(
    { url: params.repo.url, mountPath: "/tmp/import", envName: params.envName, hasToken: params.hasToken, readOnly: true, checkout },
    { depth: checkout?.type === "commit" ? undefined : 1 },
  );
  return [
    "set -u", "rm -rf /tmp/import", "(", clone, ") || exit $?",
    'sha="$(git -C /tmp/import rev-parse HEAD)" || exit 11', "rm -rf /tmp/import/.git",
    String.raw`files="$(find /tmp/import -mindepth 1 \( -type f -o -type l \) | wc -l | tr -d '[:space:]')"`,
    `[ "\${files:-0}" -gt ${SWARM_IMPORT_MAX_FILES} ] && { rm -rf /tmp/import; exit 21; }`,
    "read -r total_bytes max_bytes <<EOF",
    String.raw`$(find /tmp/import -type f -printf '%s\n' | awk '{t+=$1; if($1>m)m=$1} END{printf "%d %d\n", t+0, m+0}')`,
    "EOF",
    `{ [ "\${total_bytes:-0}" -gt ${SWARM_IMPORT_MAX_TOTAL_BYTES} ] || [ "\${max_bytes:-0}" -gt ${SWARM_IMPORT_MAX_FILE_BYTES} ]; } && { rm -rf /tmp/import; exit 22; }`,
    '[ -n "$(ls -A /tmp/import 2>/dev/null)" ] && { cp -a /tmp/import/. /workspace/ || { rm -rf /tmp/import; exit 11; }; }',
    "rm -rf /tmp/import", 'printf "SWARM_IMPORT_SHA=%s\\n" "$sha"',
  ].join("\n");
}

/** Clones a GitHub repo inside a short-lived VM into a swarm-owned camelFS repo and bills VM time. */
export async function importGitHubRepoToCamelFs(params: ImportGitHubRepoParams): Promise<ImportGitHubRepoResult> {
  const { env, tenantId, swarmId, repo, ref, credential, attempt, signal } = params;
  const checkAbort = () => { if (signal?.aborted) throw apiError("swarm_cancelled", "Swarm was cancelled during repository import"); };
  const tenantStub = getTenantStub(env, tenantId);
  const cfs = new CamelFsClient(env, tenantId);
  const holder = `swarm:${swarmId}`;
  const slotId = `swarm-import:${swarmId}:${attempt}`;
  const lineageName = `swm-${swarmId}-import-a${attempt}`;
  const tokenResourceId = `swm_gh_${swarmId}`;

  checkAbort();
  await assertByokInfraFunds(env, tenantId);
  await tenantStub.acquireSlot(slotId, holder, 360_000);

  let vmId: string | null = null;
  let vmStopped = false;
  let repoId: string | null = null;
  let succeeded = false;

  try {
    checkAbort();
    // M5: clean up any half-built import repos left by an evicted DO before creating fresh.
    await callTenantRpcOrPending("deleteSwarmOwnedRepos", () => tenantStub.deleteSwarmOwnedRepos(swarmId));
    await cfs.deleteLineage(lineageName).catch((err) => {
      const api = extractApiError(err);
      if (!api || (api.status !== 404 && api.code !== "not_found" && api.code !== "lineage_not_found")) throw err;
    });

    const repoRec = await callTenantRpcOrPending("createSwarmOwnedRepo", () => tenantStub.createSwarmOwnedRepo({
      name: lineageName, existingLineage: lineageName, defaultRef: "refs/heads/main", commit: "", internal: true, ownerSwarmId: swarmId,
    }));
    repoId = repoRec.repoId;
    await cfs.createLineage(lineageName, { internal: true });
    checkAbort();

    const binding = credential ? githubBinding(tokenResourceId, false) : null;
    if (credential && binding) {
      await storeGitHubToken(env, tenantStub, tenantId, holder, tokenResourceId, null, { id: credential.id, key: credential.key }, { readOnly: true, repoUrl: repo.url });
    }

    const requestedSize: VmSize | null = vmSizesSupported(env) && deploymentVmSize(env) !== "standard-2" ? "standard-2" : null;
    const req = buildVmBootRequest({
      network: { allowedHosts: ["github.com", "objects.githubusercontent.com"] },
      egressSecrets: binding ? [binding] : [],
      size: requestedSize,
    });
    const { vm } = await bootConfirmedVm(cfs, {
      lineage: lineageName, ref: "refs/heads/main", holder, leaseS: 420, idleTimeoutS: 120, req, where: "the swarm import VM",
    });
    vmId = vm.vmId;
    params.onVmStarted?.({ vmId, lineage: lineageName });
    checkAbort();

    const execRes = await cfs.execVm(vmId, lineageName, {
      execId: `swarm-import:${swarmId}:${attempt}`,
      command: buildGitHubImportScript({ repo, ref, envName: binding?.name ?? "SWARM_UNUSED_GH", hasToken: Boolean(binding) }),
      cwd: "/",
      timeoutS: SWARM_IMPORT_TIMEOUT_S,
      networkKey: req.policy.networkKey,
      accessKey: req.policy.accessKey,
      ...(req.policy.sizeKey ? { sizeKey: req.policy.sizeKey } : {}),
    });

    const scrubbedStderr = scrub(execRes.stderr ?? "");
    if (execRes.exitCode !== 0) {
      if (execRes.exitCode === 21) throw apiError("repo_too_many_files", `Repository exceeds ${SWARM_IMPORT_MAX_FILES} files; run \`camelrun repo push --exclude ...\`.`);
      if (execRes.exitCode === 22) throw apiError("repo_too_large", `Repository exceeds ${SWARM_IMPORT_MAX_TOTAL_BYTES >> 20} MiB total or ${SWARM_IMPORT_MAX_FILE_BYTES >> 20} MiB per-file limit; run \`camelrun repo push --exclude ...\`.`);
      const detail = scrubbedStderr.trim().slice(-600);
      throw apiError(classifyCloneFailure(execRes.exitCode, scrubbedStderr), detail ? `GitHub clone failed: ${detail}` : `GitHub clone failed (exit ${execRes.exitCode ?? "unknown"})`);
    }

    const shaMatch = /^SWARM_IMPORT_SHA=([0-9a-f]{40})$/m.exec(scrub(execRes.stdout ?? ""));
    if (!shaMatch) throw apiError("repository_clone_error", "GitHub import did not report the cloned commit SHA");

    const stopRes = await stopVmFlushed(cfs, vmId, lineageName, { signal });
    vmStopped = true;
    const headCommit = stopRes?.commit || execRes.commit?.commit || "";
    if (headCommit) await tenantStub.updateRepoCommit(repoId, headCommit);

    const vmMs = Math.max(0, Math.round((execRes.billableMs || execRes.durationMs || 0) + (stopRes?.unbilledMs || 0)));
    const billedSize = billedInstanceType(execRes, requestedSize, env);
    const costUsd = calculateVmCostUsd(vmMs, billedSize);
    if (vmMs > 0 || costUsd > 0) {
      await tenantStub.settleUsage({
        refId: `swarm-import:${swarmId}:${attempt}`,
        model: "camelrun/vm",
        inputTokens: 0,
        outputTokens: 0,
        vmMs,
        costUsd,
        note: `Swarm GitHub import ${swarmId} (${repo.owner}/${repo.name}) at ${billedSize}`,
        responseCount: 0,
        byok: true,
      });
    }
    succeeded = true;
    return { baseRepoId: repoId, baseLineage: lineageName, baseRef: "refs/heads/main", baseCommit: headCommit, sourceSha: shaMatch[1]!, vmMs, costUsd };
  } finally {
    if (vmId && !vmStopped) await cfs.stopVm(vmId, lineageName).catch(() => {});
    if (!succeeded && repoId) {
      // F6: clean both the repo row and any orphan lineage if cancelled mid-creation.
      await tenantStub.deleteSwarmOwnedRepo(swarmId, repoId).catch(() => {});
      await cfs.deleteLineage(lineageName).catch(() => {});
    }
    await cleanupSwarmImportToken(tenantStub, swarmId);
    await tenantStub.releaseSlot(slotId).catch(() => {});
  }
}
