import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { IpNetwork, NetAddress } from "effect/net";
import { BadRequestError, toApiError } from "../effect/errors.ts";
import { isProductionRuntime } from "./runtime-env.ts";

const MAX_WEBHOOK_URL_LENGTH = 2048;
const nonEmptyUrlText = Schema.decodeUnknownOption(Schema.Trim.check(Schema.isNonEmpty()));
const parseUrl = Schema.decodeUnknownOption(Schema.URLFromString);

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

const parseIp = Schema.decodeUnknownOption(Schema.IpAddressFromString);
const compileCidr = Schema.decodeUnknownSync(Schema.IpNetworkFromString);
const blockedV4 = BLOCKED_V4_CIDRS.map((cidr) => compileCidr(cidr));
const blockedV6 = BLOCKED_V6_CIDRS.map((cidr) => compileCidr(cidr));
const nat64 = compileCidr("64:ff9b::/96");
const sixToFour = compileCidr("2002::/16");

function isBlockedIp(address: NetAddress.IpAddress): boolean {
  if (NetAddress.isIpv4Address(address)) return blockedV4.some((range) => IpNetwork.contains(range, address));
  if (blockedV6.some((range) => IpNetwork.contains(range, address))) return true;

  const mapped = NetAddress.fromIpv4Mapped(address);
  if (Option.isSome(mapped)) return isBlockedIp(mapped.value);
  const offset = IpNetwork.contains(nat64, address) ? 12 : IpNetwork.contains(sixToFour, address) ? 2 : undefined;
  if (offset === undefined) return false;
  const octets = NetAddress.ipv6ToOctets(address).slice(offset, offset + 4);
  return isBlockedIp(NetAddress.ipv4FromBytesUnsafe(Uint8Array.from(octets)));
}

export function canonicalOutboundHostname(hostname: string): string {
  return hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "").toLowerCase();
}

/** Classifies the normalized hostname of a parsed URL, after the caller's own scheme and credential checks. */
export function blockedOutboundHostname(host: string): "ip" | "internal" | "non_public" | undefined {
  const address = parseIp(host.includes(":") ? host.split("%", 1)[0] : host);
  if (Option.isSome(address)) return isBlockedIp(address.value) ? "ip" : undefined;
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "internal";
  if (!host.includes(".")) return "non_public";
}

export interface WebhookUrlEnv {
  CAMELFS_BACKEND?: string;
  STRIPE_MODE?: string;
}

function invalidUrl(message: string): BadRequestError {
  return new BadRequestError({ code: "invalid_webhook_url", message });
}

function parseWebhookUrl(rawUrl: unknown): URL | BadRequestError {
  const trimmed = nonEmptyUrlText(rawUrl);
  if (Option.isNone(trimmed)) return invalidUrl("Webhook URL must be a non-empty string");
  if (trimmed.value.length > MAX_WEBHOOK_URL_LENGTH) {
    return invalidUrl(`Webhook URL exceeds ${MAX_WEBHOOK_URL_LENGTH} characters`);
  }
  const parsed = parseUrl(trimmed.value);
  return Option.isSome(parsed) ? parsed.value : invalidUrl("Webhook URL is invalid");
}

function safeWebhookUrl(rawUrl: unknown, env: WebhookUrlEnv): URL | BadRequestError {
  const parsed = parseWebhookUrl(rawUrl);
  if (parsed instanceof BadRequestError) return parsed;
  if (parsed.username || parsed.password) return invalidUrl("Webhook URLs may not contain credentials");
  if (!parsed.hostname) return invalidUrl("Webhook URL is missing a hostname");

  const host = canonicalOutboundHostname(parsed.hostname);
  if (!host) return invalidUrl("Webhook URL hostname is empty");
  if (!isProductionRuntime(env) && parsed.protocol === "http:" && host === "127.0.0.1") return parsed;
  if (parsed.protocol !== "https:") return invalidUrl("Webhook URLs must use https://");

  switch (blockedOutboundHostname(host)) {
    case "ip": return invalidUrl("Webhook URL targets a blocked private or reserved IP address");
    case "internal": return invalidUrl("Webhook URL targets a blocked internal or local hostname");
    case "non_public": return invalidUrl("Webhook URL must use a public hostname");
    default: return parsed;
  }
}

/**
 * Validates that an outbound webhook or channel reply URL is safe against SSRF:
 * - HTTPS only (in local dev/test environments where neither `CAMELFS_BACKEND=cloudflare` nor
 *   `STRIPE_MODE=live` is set, `http://127.0.0.1:<port>/...` is allowed for local test servers)
 * - No embedded credentials
 * - Not localhost, internal/local suffixes, single-label hostnames, or private/loopback/link-local/metadata IP literals
 */
export function assertSafeWebhookUrl(rawUrl: unknown, env?: WebhookUrlEnv): URL {
  const parsed = safeWebhookUrl(rawUrl, env ?? {});
  if (parsed instanceof BadRequestError) throw toApiError(parsed);
  return parsed;
}

export const assertSafeWebhookUrlEffect = Effect.fn("WebhookUrl.assertSafe")(function*(rawUrl: unknown, env?: WebhookUrlEnv) {
  const parsed = safeWebhookUrl(rawUrl, env ?? {});
  return parsed instanceof BadRequestError ? yield* parsed : parsed;
});

/**
 * Validates that a Slack `response_url` is an HTTPS URL on `hooks.slack.com` or `*.slack.com`
 * with no embedded credentials.
 */
export function isValidSlackResponseUrl(rawUrl: unknown): rawUrl is string {
  const parsed = parseWebhookUrl(rawUrl);
  if (parsed instanceof BadRequestError || parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  return host === "hooks.slack.com" || (host.endsWith(".slack.com") && host.length > ".slack.com".length);
}
