// split-build.mjs defines this at build time. Dev and tests can load the source directly.
declare const __CAMELRUN_COMMIT__: string;

/**
 * `GET /v2/version`: which build of the Worker answered. The commit stays with the bundle when a secret
 * change creates a new version without a tag. Cloudflare supplies the version id, tag and upload time.
 */
export interface VersionInfo {
  service: "camelrun-worker-v2";
  /** Cloudflare Worker version id, or null without the binding. */
  version_id: string | null;
  /** The build commit, falling back to a full commit tag (40 hex) or null. */
  commit: string | null;
  /** The raw version tag, or null when unset. */
  tag: string | null;
  /** When the version was uploaded (ISO 8601), or null without the binding. */
  uploaded_at: string | null;
}

export function versionInfo(meta: { id?: string; tag?: string; timestamp?: string } | undefined): VersionInfo {
  const tag = meta?.tag?.trim() || null;
  const stamp = typeof __CAMELRUN_COMMIT__ === "string" ? __CAMELRUN_COMMIT__ : null;
  return {
    service: "camelrun-worker-v2",
    version_id: meta?.id || null,
    commit: stamp ?? (tag && /^[0-9a-f]{40}$/.test(tag) ? tag : null),
    tag,
    uploaded_at: meta?.timestamp || null,
  };
}
