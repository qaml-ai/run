import { createHash } from "node:crypto";

/** Preserve JSON semantics (including omitted undefined properties) and array order. */
export function canonicalJson(value: unknown, excludeKeys: ReadonlySet<string> = new Set()): string {
  return JSON.stringify(value ?? null, (_, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().filter(k => !excludeKeys.has(k)).map(k => [k, item[k]]));
  });
}

const identity = new Set([
  "id", "tenantId", "key", "createdAt", "updatedAt", "headersSealedBy", "engine", "parentAgentId",
  "repoId", "lineage", "branch", "agentToken", "sealedToken", "configHash",
]);

type Fields = Record<string, unknown>;
function masked(values: Fields) {
  return Object.fromEntries(Object.keys(values).map(name => [name, "***"]));
}

/** Only the agent's own identity is volatile. Nested keys (including schema properties) are meaningful. */
export function computeConfigHash(config: object): string {
  const safe: Fields = Object.fromEntries(Object.entries(config).filter(([name]) => !identity.has(name)));
  for (const field of ["mcpServers", "tools"]) {
    const entries = safe[field];
    if (Array.isArray(entries)) safe[field] = entries.map(item =>
      item?.headers ? { ...item, headers: masked(item.headers) } : item);
  }
  const verify = safe.verify as Fields | undefined;
  if (verify?.env) safe.verify = { ...verify, env: masked(verify.env as Fields) };
  // Allowlist binding metadata so a new secret field cannot become part of the digest.
  if (Array.isArray(safe.egressSecrets)) {
    safe.egressSecrets = safe.egressSecrets.map(({ id, name, kind, hosts, facade, credentialId, key, git, ghEnv }) =>
      ({ id, name, kind, hosts, facade, credentialId, key, git: git && { username: git.username, hosts: git.hosts }, ghEnv }));
  }
  if (Array.isArray(safe.githubRepos)) {
    safe.githubRepos = safe.githubRepos.map(({ url, mountPath, checkout, hasToken, readOnly, credential, ghEnv }) =>
      ({ url, mountPath, checkout, hasToken, readOnly, credential, ghEnv }));
  }
  return createHash("sha256").update(canonicalJson(safe)).digest("hex").slice(0, 16);
}
