/**
 * An agent's network policy (`AgentConfig.network`). Without one an agent has unrestricted egress. With one:
 *
 * - the workspace sandbox (bash) reaches only `allowedHosts`, plus the package-manager hosts below when
 *   `packageManagers` is true. The container starts with its internet off and every HTTP and HTTPS request goes
 *   through `CamelfsEgressGateway`, which forwards only allowed hosts. Nothing else leaves the container: no other
 *   protocol, no raw IP, and DNS never reaches a public resolver: the platform answers every query with a placeholder.
 * - `web_fetch` fetches only `allowedHosts` (each redirect hop too) and `web_search` returns only results on them.
 *   The package-manager hosts do not apply to these tools, as in Claude Managed Agents.
 *
 * Host patterns: an exact host name (`example.com` matches only itself) or `*.example.com` (its subdomains only).
 *
 * A denylist (`blockedHosts`, OpenAI's `network.blocked_domains`): every host except these exact names. It cannot be
 * combined with `allowedHosts` (which stays empty) or `packageManagers`, as at OpenAI. The sandbox still runs with its
 * internet off and egress through `CamelfsEgressGateway`, which forwards any host but these; `web_fetch` refuses them
 * (each redirect hop too) and `web_search` leaves out results on them. Code from before denylists reads such a policy
 * as "no allowed host" and so blocks everything: it fails closed, and the policy version and key echoes refuse it.
 */
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { ForbiddenError, ValidationError, toApiError } from "../effect/errors.ts";

export interface NetworkPolicy {
  allowedHosts: string[];
  /** Adds PACKAGE_MANAGER_HOSTS to what the sandbox can reach (not web_fetch or web_search). */
  packageManagers?: boolean;
  /**
   * A denylist: every host but these exact names (lowercased, sorted), with `allowedHosts` empty. Absent or empty: the
   * policy is the allowlist `allowedHosts`.
   */
  blockedHosts?: string[];
}

/** At most this many blocked hosts (OpenAI's `network.blocked_domains` limit). */
export const MAX_BLOCKED_HOSTS = 100;

/** True when `policy` is a denylist (open egress except `blockedHosts`). */
export function isDenylist(policy: NetworkPolicy | null | undefined): policy is NetworkPolicy & { blockedHosts: string[] } {
  return Boolean(policy && Array.isArray(policy.blockedHosts) && policy.blockedHosts.length > 0);
}

/** An exact host name, lowercased (no wildcard), or null. */
export function normalizeExactHost(raw: unknown): string | null {
  const host = normalizeHostPattern(raw);
  return host && !host.startsWith("*.") ? host : null;
}

/**
 * Registries, code hosts and OS mirrors a sandbox reaches with `packageManagers: true`. The same list Claude Managed
 * Agents documents for `allow_package_managers` (platform.claude.com/docs/en/managed-agents/environments).
 */
export const PACKAGE_MANAGER_HOSTS: readonly string[] = [
  // Code hosting
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "gitlab.com",
  "bitbucket.org",
  // Node.js
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "nodejs.org",
  // Python
  "pypi.org",
  "files.pythonhosted.org",
  // Rust
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "static.rust-lang.org",
  // Go
  "proxy.golang.org",
  "sum.golang.org",
  // Java
  "repo1.maven.org",
  "repo.maven.apache.org",
  "services.gradle.org",
  "plugins.gradle.org",
  "plugins-artifacts.gradle.org",
  // Ruby
  "rubygems.org",
  "index.rubygems.org",
  // PHP
  "packagist.org",
  "repo.packagist.org",
  // Ubuntu / Debian (apt)
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "ppa.launchpad.net",
  "deb.debian.org",
  "security.debian.org",
  // Containers
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudflare.docker.com",
  "download.docker.com",
  "ghcr.io",
];

export const MAX_ALLOWED_HOSTS = 256;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_RE = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})+$`);
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const hostName = (host: string) => host.trim().toLowerCase().replace(/\.$/, "");
export const HostPatternSchema = Schema.String.pipe(Schema.decodeTo(
  Schema.String.check(Schema.isMaxLength(253), Schema.isPattern(HOST_RE), Schema.makeFilter((host: string) => !IPV4_RE.test(host))),
  { decode: SchemaGetter.transform(hostName), encode: SchemaGetter.passthrough<string>() },
));
const ExactHostSchema = HostPatternSchema.check(Schema.makeFilter((host: string) => !host.startsWith("*.")));
const decodeHostPattern = Schema.decodeUnknownOption(HostPatternSchema);
const decodePattern = Schema.decodeUnknownEffect(HostPatternSchema);
const decodeExactHost = Schema.decodeUnknownEffect(ExactHostSchema);
const HostList = Schema.declare<readonly unknown[]>(Array.isArray);
const isAllowedList = Schema.is(HostList.check(Schema.isMaxLength(MAX_ALLOWED_HOSTS)));
const isBlockedList = Schema.is(HostList.check(Schema.isMaxLength(MAX_BLOCKED_HOSTS)));
const networkFields = { allowedHosts: true, packageManagers: true, blockedHosts: true };
const invalid = (message: string) => new ValidationError({ code: "invalid_request", message });

/** A host pattern, lowercased, or null when it is not one (a URL, a port, an IP address, a bare TLD). */
export function normalizeHostPattern(raw: unknown): string | null {
  const host = decodeHostPattern(raw);
  return host._tag === "Some" ? host.value : null;
}

export const normalizeNetworkPolicy = (raw: unknown, field = "network"): NetworkPolicy | null =>
  Effect.runSync(normalizeNetworkPolicyEffect(raw, field).pipe(Effect.mapError(toApiError)));

/** `blockedHosts`: up to MAX_BLOCKED_HOSTS exact host names (no wildcard), lowercased, sorted, deduplicated. */
const normalizeHosts = Effect.fn("NetworkPolicy.normalizeHosts")(function*(raw: unknown, field: string, exact: boolean) {
  const list = raw ?? [];
  const isHostList = exact ? isBlockedList : isAllowedList;
  if (!isHostList(list)) {
    return yield* invalid(`\`${field}\` must be an array of at most ${exact ? MAX_BLOCKED_HOSTS : MAX_ALLOWED_HOSTS} host names`);
  }
  const decode = exact ? decodeExactHost : decodePattern;
  const hosts = yield* Effect.forEach(list, (host) => decode(host).pipe(Effect.mapError(() =>
    invalid(`\`${field}\`: '${String(host).slice(0, 100)}' is not ${exact
      ? "an exact host name (use 'example.com'; no wildcard, scheme, port, path or IP address)"
      : "a host name (use 'example.com' or '*.example.com'; no scheme, port, path or IP address)"}`),
  )));
  return [...new Set(hosts)].sort();
});

/** Validates `network` on an agent upsert. `null` clears it (unrestricted). */
export const normalizeNetworkPolicyEffect = Effect.fn("NetworkPolicy.normalize")(function*(raw: unknown, field = "network") {
  if (raw === null) return null;
  if (!Predicate.isObject(raw)) {
    return yield* invalid(`\`${field}\` must be an object ({ allowedHosts, packageManagers? } or { blockedHosts }) or null`);
  }
  const extra = Object.keys(raw).find((key) => !Object.hasOwn(networkFields, key));
  if (extra !== undefined) return yield* invalid(`\`${field}.${extra}\` is not a network policy field`);
  const allowedHosts = yield* normalizeHosts(raw.allowedHosts, `${field}.allowedHosts`, false);
  const packageManagers = raw.packageManagers;
  if (packageManagers !== undefined && !Predicate.isBoolean(packageManagers)) {
    return yield* invalid(`\`${field}.packageManagers\` must be a boolean`);
  }
  const blockedHosts = yield* normalizeHosts(raw.blockedHosts, `${field}.blockedHosts`, true);
  if (!blockedHosts.length) return { allowedHosts, ...(packageManagers ? { packageManagers: true } : {}) };
  if (allowedHosts.length) {
    return yield* invalid(`\`${field}.blockedHosts\` cannot be combined with a nonempty \`${field}.allowedHosts\`: a policy is an allowlist or a denylist`);
  }
  if (packageManagers) {
    return yield* invalid(`\`${field}.packageManagers\` does not apply to a denylist (\`${field}.blockedHosts\`): every other host is reachable`);
  }
  return { allowedHosts, blockedHosts };
});

/** True when `host` matches a pattern: exact, or `*.suffix` for strict subdomains of `suffix`. */
export function hostMatches(host: string, patterns: readonly string[]): boolean {
  const h = hostName(host);
  if (!h) return false;
  for (const p of patterns) {
    if (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p) return true;
  }
  return false;
}

/** The hosts the sandbox may reach under an allowlist `policy` (a denylist has none: see `sandboxEgress`). */
export function sandboxAllowedHosts(policy: NetworkPolicy): string[] {
  if (isDenylist(policy)) return [];
  const hosts = new Set(policy.allowedHosts);
  if (policy.packageManagers) for (const h of PACKAGE_MANAGER_HOSTS) hosts.add(h);
  return [...hosts].sort();
}

/**
 * What the sandbox's egress gateway enforces for `policy`: the hosts it forwards (`allowedHosts`), or for a denylist
 * the hosts it refuses (`blockedHosts`, and `allowedHosts` empty, so code that knows only allowlists blocks all).
 */
export type SandboxEgress = { allowedHosts: string[]; blockedHosts?: string[] };

export function sandboxEgress(policy: NetworkPolicy): SandboxEgress {
  return isDenylist(policy)
    ? { allowedHosts: [], blockedHosts: [...policy.blockedHosts].sort() }
    : { allowedHosts: sandboxAllowedHosts(policy) };
}

/** The key of a sandbox egress ("" for none): `limited:<allowed>` or `blocked:<blocked>`. */
export function sandboxEgressKey(egress: SandboxEgress | null | undefined): string {
  if (!egress) return "";
  if (egress.blockedHosts && egress.blockedHosts.length > 0) return `blocked:${egress.blockedHosts.join(",")}`;
  return `limited:${egress.allowedHosts.join(",")}`;
}

/** A stable key for the sandbox side of a policy: "" for unrestricted. VMs booted under one key are never reused under another. */
export function sandboxNetworkKey(policy: NetworkPolicy | null | undefined): string {
  return policy ? sandboxEgressKey(sandboxEgress(policy)) : "";
}

/** True when `host` may be reached under `policy`: on the allowlist, or (a denylist) not on the blocked hosts. */
export function hostAllowed(host: string, policy: NetworkPolicy): boolean {
  if (!isDenylist(policy)) return hostMatches(host, policy.allowedHosts);
  const h = hostName(host);
  return h.length > 0 && !policy.blockedHosts.includes(h);
}

/** Throws the error `web_fetch` reports when `url` is not on an allowed host (or is on a blocked one). */
export function assertUrlHostAllowed(url: string | URL, policy: NetworkPolicy): void {
  Effect.runSync(assertUrlHostAllowedEffect(url, policy).pipe(Effect.mapError(toApiError)));
}

export const assertUrlHostAllowedEffect = Effect.fn("NetworkPolicy.assertUrlHostAllowed")(function*(url: string | URL, policy: NetworkPolicy) {
  const parsed = typeof url === "string" ? new URL(url) : url;
  if (!hostAllowed(parsed.hostname, policy)) {
    return yield* new ForbiddenError({
      code: "url_not_allowed",
      message: isDenylist(policy)
        ? `${parsed.hostname} is in this agent's blocked hosts (network.blockedHosts)`
        : `${parsed.hostname} is not in this agent's allowed hosts (network.allowedHosts)`,
    });
  }
});

/** True when `url` parses and its host is allowed. */
export function urlHostAllowed(url: unknown, policy: NetworkPolicy): boolean {
  if (typeof url !== "string") return false;
  try {
    return hostAllowed(new URL(url).hostname, policy);
  } catch {
    return false;
  }
}

/** True when `policy` lets no host through (an allowlist with no host): nothing need be fetched or searched. */
export function allowsNoHost(policy: NetworkPolicy): boolean {
  return !isDenylist(policy) && policy.allowedHosts.length === 0;
}
