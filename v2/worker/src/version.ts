/**
 * `GET /v2/version`: which build of the Worker answered. The deploy (.github/workflows/deploy.yml) uploads every
 * production version with `wrangler deploy --tag <commit>`, and the `version_metadata` binding hands the version's id,
 * tag and upload time to the Worker. Public benchmarks record this so a published number names the build it measured.
 */
export interface VersionInfo {
  service: "camelrun-worker-v2";
  /** Cloudflare Worker version id, or null without the binding. */
  version_id: string | null;
  /** The commit the deploy tagged the version with (40 hex), or null when the tag is not a commit. */
  commit: string | null;
  /** The raw version tag, or null when unset. */
  tag: string | null;
  /** When the version was uploaded (ISO 8601), or null without the binding. */
  uploaded_at: string | null;
}

export function versionInfo(meta: { id?: string; tag?: string; timestamp?: string } | undefined): VersionInfo {
  const tag = meta?.tag?.trim() || null;
  return {
    service: "camelrun-worker-v2",
    version_id: meta?.id || null,
    commit: tag && /^[0-9a-f]{40}$/.test(tag) ? tag : null,
    tag,
    uploaded_at: meta?.timestamp || null,
  };
}
