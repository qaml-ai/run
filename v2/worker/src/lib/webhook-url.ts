import { ApiError } from "../types.ts";

const MAX_WEBHOOK_URL_LENGTH = 2048;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.goog",
  "metadata.google.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
];

// Private, loopback, CGNAT, link-local / cloud metadata, documentation, benchmarking, multicast, reserved.
const BLOCKED_V4_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const;

const BLOCKED_V6_CIDRS = [
  "::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001::/32",
  "2001:db8::/32",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
] as const;

interface CidrRange {
  bytes: Uint8Array;
  prefix: number;
}

function parseIpv4Bytes(text: string): Uint8Array | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    out[i] = n;
  }
  return out;
}

function parseIpv6Bytes(raw: string): Uint8Array | undefined {
  if (!raw.includes(":")) return undefined;
  let text = raw.toLowerCase().split("%")[0];
  if (!text) return undefined;

  let tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = parseIpv4Bytes(dotted[2]!);
    if (!v4) return undefined;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }

  const halves = text.split("::");
  if (halves.length > 2) return undefined;

  const parseGroups = (part: string | undefined): number[] | undefined => {
    if (!part) return [];
    const groups = part.split(":");
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
      nums.push(parseInt(g, 16));
    }
    return nums;
  };

  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!left || !right) return undefined;

  const missing = 8 - left.length - right.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;

  const all = [...left, ...Array<number>(Math.max(0, missing)).fill(0), ...right, ...tail];
  if (all.length !== 8) return undefined;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    bytes[i * 2] = all[i]! >> 8;
    bytes[i * 2 + 1] = all[i]! & 0xff;
  }
  return bytes;
}

function parseIpBytes(address: string): Uint8Array | undefined {
  return parseIpv4Bytes(address) ?? parseIpv6Bytes(address);
}

function compileCidr(spec: string): CidrRange {
  const [addr, bits] = spec.split("/");
  const bytes = parseIpBytes(addr!);
  const prefix = Number(bits);
  if (!bytes || !Number.isInteger(prefix) || prefix < 0 || prefix > bytes.length * 8) {
    throw new Error(`Invalid CIDR range: ${spec}`);
  }
  return { bytes, prefix };
}

function inCidr(bytes: Uint8Array, range: CidrRange): boolean {
  if (bytes.length !== range.bytes.length) return false;
  for (let bit = 0; bit < range.prefix; bit += 8) {
    const mask = range.prefix - bit >= 8 ? 0xff : (0xff << (8 - (range.prefix - bit))) & 0xff;
    if ((bytes[bit / 8]! & mask) !== (range.bytes[bit / 8]! & mask)) return false;
  }
  return true;
}

const BUILTIN_BLOCKED_CIDRS = [...BLOCKED_V4_CIDRS, ...BLOCKED_V6_CIDRS].map(compileCidr);
const IPV4_MAPPED_V6 = compileCidr("::ffff:0:0/96");
const NAT64_WELL_KNOWN = compileCidr("64:ff9b::/96");
const SIX_TO_FOUR = compileCidr("2002::/16");

function isBlockedIpBytes(bytes: Uint8Array): boolean {
  if (BUILTIN_BLOCKED_CIDRS.some((range) => inCidr(bytes, range))) return true;
  if (bytes.length === 16) {
    if (inCidr(bytes, IPV4_MAPPED_V6) || inCidr(bytes, NAT64_WELL_KNOWN)) {
      return isBlockedIpBytes(bytes.slice(12));
    }
    if (inCidr(bytes, SIX_TO_FOUR)) {
      return isBlockedIpBytes(bytes.slice(2, 6));
    }
  }
  return false;
}

export interface WebhookUrlEnv {
  CAMELFS_BACKEND?: string;
  STRIPE_MODE?: string;
}

/**
 * Validates that an outbound webhook or channel reply URL is safe against SSRF:
 * - HTTPS only (in local dev/test environments where neither `CAMELFS_BACKEND=cloudflare` nor
 *   `STRIPE_MODE=live` is set, `http://127.0.0.1:<port>/...` is allowed for local test servers)
 * - No embedded credentials
 * - Not localhost, internal/local suffixes, single-label hostnames, or private/loopback/link-local/metadata IP literals
 */
export function assertSafeWebhookUrl(rawUrl: unknown, env?: WebhookUrlEnv): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URL must be a non-empty string");
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new ApiError(400, "invalid_webhook_url", `Webhook URL exceeds ${MAX_WEBHOOK_URL_LENGTH} characters`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URL is invalid");
  }

  if (parsed.username || parsed.password) {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URLs may not contain credentials");
  }

  const rawHost = parsed.hostname;
  if (!rawHost) {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URL is missing a hostname");
  }

  const host = rawHost.replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "").toLowerCase();
  if (!host) {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URL hostname is empty");
  }

  const allowTestLoopback = env?.CAMELFS_BACKEND !== "cloudflare" && env?.STRIPE_MODE !== "live";
  if (allowTestLoopback && parsed.protocol === "http:" && host === "127.0.0.1") {
    return parsed;
  }

  if (parsed.protocol !== "https:") {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URLs must use https://");
  }

  const ipBytes = parseIpBytes(host);
  if (ipBytes) {
    if (isBlockedIpBytes(ipBytes)) {
      throw new ApiError(400, "invalid_webhook_url", "Webhook URL targets a blocked private or reserved IP address");
    }
    return parsed;
  }

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URL targets a blocked internal or local hostname");
  }

  if (!host.includes(".")) {
    throw new ApiError(400, "invalid_webhook_url", "Webhook URL must use a public hostname");
  }

  return parsed;
}

/**
 * Validates that a Slack `response_url` is an HTTPS URL on `hooks.slack.com` or `*.slack.com`
 * with no embedded credentials.
 */
export function isValidSlackResponseUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.trim().length > MAX_WEBHOOK_URL_LENGTH) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
    return host === "hooks.slack.com" || (host.endsWith(".slack.com") && host.length > ".slack.com".length);
  } catch {
    return false;
  }
}
