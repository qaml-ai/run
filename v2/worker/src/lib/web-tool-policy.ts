/**
 * Per-tool web options (`AgentConfig.webTools`): domain lists for `web_search` and `web_fetch`, a location for search
 * and a content cap for fetch. They apply on top of the agent's `network` policy (`lib/network-policy.ts`), which
 * still limits both tools; these lists only narrow what a tool reaches.
 *
 * Domain entries follow Claude Managed Agents (platform.claude.com/docs/en/managed-agents/tools-web-restrictions):
 *
 * - An entry is a host name and covers that host and every subdomain: `example.com` covers `docs.example.com`;
 *   `docs.example.com` covers neither `example.com` nor `api.example.com`. `www.` is a subdomain like any other.
 *   Host names compare without regard to case.
 * - A `web_search` entry can carry a path suffix (`example.com/blog`): a result matches when its host is covered and
 *   its path is that path or below it (`/blog`, `/blog/post`, not `/blogroll`). `web_fetch` entries have no path.
 * - `allowedDomains`: a URL must be covered by an entry. An empty list permits no domain: every call fails with
 *   `url_not_allowed` ("no domain is permitted"). Absent: no allowlist.
 * - `blockedDomains`: a URL covered by an entry is refused (fetch) or left out (search).
 *
 * The facades validate their vendor's own rules (list sizes, one list per entry, error texts) and map onto this. A
 * delegated child is bound by its own lists and its parent's (`combineWebTools`): allowlists intersect, blocklists add
 * up, and `userLocation` and `maxContentTokens` come from the child when it sets them, else from the parent.
 *
 * Version skew: an agent's object on code from before these options would store the config without them and run its
 * web tools unrestricted. The Worker asks it first (`webToolsSupport`, `lib/agent-policy.ts`) and checks the stored
 * config afterwards, as for sandbox policies.
 */
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { ForbiddenError, ValidationError, toApiError } from "../effect/errors.ts";
import type { ApiError } from "../types.ts";

/** What `webToolsSupport()` answers on code that applies these options. */
export const WEB_TOOLS_POLICY_VERSION = 1;

export interface UserLocation {
  city?: string;
  region?: string;
  /** Two-letter ISO 3166-1 country code, uppercase. */
  country?: string;
  /** IANA time zone name. */
  timezone?: string;
}

export interface WebDomainRules {
  /** Absent: no allowlist. `[]`: no domain is permitted. */
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export interface WebToolsPolicy {
  search?: WebDomainRules & { userLocation?: UserLocation };
  fetch?: WebDomainRules & { maxContentTokens?: number };
}

/** At most this many entries per list on a native agent (the facades apply their vendor's smaller limits). */
export const MAX_WEB_DOMAINS = 256;
/** Characters per token used for `maxContentTokens` (a fetched page is capped by characters, as an approximation). */
export const CHARS_PER_TOKEN = 4;

const LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;
const RESERVED_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".invalid"];

/**
 * Registry suffixes refused as a whole entry (`co.uk` would cover every site under it). A built-in list of the common
 * multi-label public suffixes, not the full Public Suffix List; single labels (`com`) are refused separately.
 */
const REGISTRY_SUFFIXES = new Set(
  (
    "co.uk org.uk me.uk ltd.uk plc.uk net.uk sch.uk ac.uk gov.uk nhs.uk police.uk mod.uk " +
    "com.au net.au org.au edu.au gov.au asn.au id.au co.nz net.nz org.nz govt.nz ac.nz school.nz " +
    "co.jp ne.jp or.jp ac.jp go.jp ad.jp ed.jp gr.jp lg.jp co.kr ne.kr or.kr re.kr go.kr ac.kr " +
    "com.cn net.cn org.cn gov.cn edu.cn ac.cn com.hk net.hk org.hk gov.hk edu.hk com.tw net.tw org.tw gov.tw edu.tw " +
    "com.sg net.sg org.sg gov.sg edu.sg com.my net.my org.my gov.my edu.my co.id or.id ac.id go.id web.id " +
    "co.in net.in org.in gov.in ac.in edu.in res.in firm.in gen.in ind.in com.pk net.pk org.pk gov.pk edu.pk " +
    "co.th in.th ac.th go.th or.th com.vn net.vn org.vn gov.vn edu.vn com.ph net.ph org.ph gov.ph edu.ph " +
    "co.il org.il net.il ac.il gov.il muni.il com.tr net.tr org.tr gov.tr edu.tr com.sa net.sa org.sa gov.sa edu.sa " +
    "com.eg net.eg org.eg gov.eg edu.eg co.za org.za net.za gov.za ac.za web.za com.ng net.ng org.ng gov.ng edu.ng " +
    "co.ke or.ke ac.ke go.ke com.br net.br org.br gov.br edu.br art.br com.ar net.ar org.ar gob.ar edu.ar " +
    "com.mx net.mx org.mx gob.mx edu.mx com.co net.co org.co gov.co edu.co com.pe net.pe org.pe gob.pe edu.pe " +
    "com.ve com.uy com.ec com.bo com.py com.gt com.do com.pr co.cr " +
    "com.ua net.ua org.ua gov.ua edu.ua com.ru net.ru org.ru com.pl net.pl org.pl gov.pl edu.pl " +
    "co.at or.at gv.ac.at com.gr edu.gr gov.gr com.pt gov.pt com.es nom.es org.es gob.es edu.es " +
    "com.fr asso.fr gouv.fr co.it gov.it edu.it com.de com.cy com.mt gov.ie"
  ).split(" "),
);

/** One parsed domain entry: a lowercased host and, for search, an optional path ("" when none). */
export interface DomainEntry {
  host: string;
  path: string;
}

function splitDomain(raw: string): DomainEntry {
  const entry = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const slash = entry.indexOf("/");
  return slash < 0 ? { host: entry, path: "" } : { host: entry.slice(0, slash), path: entry.slice(slash) };
}

/**
 * Why `raw` is not a valid domain entry (a message to prefix with the list and position), or null when it is. A
 * single trailing `/` is ignored. `withPath`: a `web_search` entry, which may carry a path.
 */
export function domainEntryProblem(raw: unknown, withPath: boolean): string | null {
  if (!Predicate.isString(raw)) return "expected a string";
  if (raw.length < 1 || raw.length > 255) return "a domain is 1 to 255 characters";
  if (/\s/.test(raw)) return "whitespace is not allowed in a domain";
  if (/[^\x21-\x7e]/.test(raw)) return 'non-ASCII characters are not supported; use the "xn--" (Punycode) form';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return 'a scheme is not allowed; provide a plain hostname like "example.com"';
  if (raw.includes("@")) return "credentials are not allowed in a domain";
  const { host: hostPart, path } = splitDomain(raw);
  if (hostPart.includes("*")) return 'wildcards are not supported; a domain already covers its subdomains (use "example.com")';
  if (hostPart.startsWith("[") || hostPart.split(":").length > 2) return 'IP addresses are not supported; provide a plain hostname like "example.com"';
  if (hostPart.includes(":")) return 'a port is not allowed; provide a plain hostname like "example.com"';
  if (path) {
    if (!withPath) return 'a path is not allowed on a web_fetch domain; provide a plain hostname like "example.com"';
    if (/[?#$,|^!]/.test(path)) return "the path cannot contain ?, #, $, ',', |, ^ or !";
  }
  const host = hostPart.toLowerCase();
  if (!host) return "expected a host name";
  const labels = host.split(".");
  if (labels.every((l) => /^(?:0x[0-9a-f]*|[0-9]+)$/.test(l)) || /^[0-9]+$/.test(labels[labels.length - 1]!)) {
    return 'IP addresses are not supported; provide a plain hostname like "example.com"';
  }
  for (const l of labels) {
    if (!l) return "a domain cannot have an empty label";
    if (l.length > 63) return "a domain label is at most 63 characters";
    if (l.startsWith("-") || l.endsWith("-")) return "a domain label cannot start or end with a hyphen";
    if (!LABEL_RE.test(l)) return "a domain contains only ASCII letters, digits, hyphens, underscores and dots";
  }
  if (host === "localhost" || RESERVED_SUFFIXES.some((x) => host.endsWith(x))) return "local and reserved host names are not allowed";
  if (labels.length < 2) return 'a single-label name is not a domain; provide a full domain such as "example.com"';
  if (REGISTRY_SUFFIXES.has(host)) return 'a registry suffix is not a domain; provide a full domain such as "example.co.uk"';
  return null;
}

/** Parses an entry `domainEntryProblem` accepted. */
export function parseDomainEntry(raw: string): DomainEntry {
  const { host, path } = splitDomain(raw);
  return { host: host.toLowerCase(), path };
}

/** An entry as stored: lowercased host, the path as given, no trailing `/`. */
export function canonicalDomain(raw: string): string {
  const e = parseDomainEntry(raw);
  return e.host + e.path;
}

function hostCovered(host: string, by: string): boolean {
  return host === by || host.endsWith(`.${by}`);
}

function pathCovered(path: string, by: string): boolean {
  if (!by) return true;
  return path === by || path.startsWith(by.endsWith("/") ? by : `${by}/`);
}

/** True when `entry` covers `url` (its host, and for a path entry its path). */
export function entryCovers(entry: DomainEntry, url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return hostCovered(host, entry.host) && pathCovered(url.pathname, entry.path);
}

/** Why `url` is not allowed under `rules` (the text after `url_not_allowed: `), or null when it is. */
export function domainRefusal(rules: WebDomainRules | undefined, url: string | URL): string | null {
  if (!rules) return null;
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return "the URL does not parse";
  }
  if (rules.allowedDomains) {
    if (rules.allowedDomains.length === 0) return "no domain is permitted for this tool (its allowed_domains lists have no domain in common)";
    if (!rules.allowedDomains.some((d) => entryCovers(parseDomainEntry(d), parsed))) {
      return `${parsed.hostname} is not in this tool's allowed_domains`;
    }
  }
  const blocked = rules.blockedDomains?.find((d) => entryCovers(parseDomainEntry(d), parsed));
  if (blocked) return `${parsed.hostname} is in this tool's blocked_domains (${blocked})`;
  return null;
}

/** The error a web tool throws for a URL its lists exclude: code `url_not_allowed`, the code first in the text too. */
export function urlNotAllowed(reason: string): ApiError {
  return toApiError(new ForbiddenError({ code: "url_not_allowed", message: `url_not_allowed: ${reason}` }));
}

/**
 * The entries both lists permit (each a host and path that both cover): two entries either nest, giving the deeper
 * host with the deeper path, or have nothing in common. Absent on one side: the other side.
 */
export function intersectAllowed(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (!a) return b ? [...b] : undefined;
  if (!b) return [...a];
  const out = new Set<string>();
  for (const x of a.map(parseDomainEntry)) {
    for (const y of b.map(parseDomainEntry)) {
      const host = hostCovered(x.host, y.host) ? x.host : hostCovered(y.host, x.host) ? y.host : null;
      if (host === null) continue;
      const path = pathCovered(x.path || "/", y.path) ? x.path : pathCovered(y.path || "/", x.path) ? y.path : null;
      if (path === null) continue;
      out.add(host + path);
    }
  }
  return [...out].sort();
}

function union(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (!a && !b) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])].sort();
}

/**
 * A delegated child's options: its own (`child`, from its definition) bound by its parent's. Allowlists intersect,
 * blocklists add up; `userLocation` and `maxContentTokens` are the child's when it sets them, else the parent's.
 */
export function combineWebTools(parent: WebToolsPolicy | undefined, child: WebToolsPolicy | undefined): WebToolsPolicy | undefined {
  if (!parent && !child) return undefined;
  const rules = (p: WebDomainRules | undefined, c: WebDomainRules | undefined): WebDomainRules => {
    const allowedDomains = intersectAllowed(p?.allowedDomains, c?.allowedDomains);
    const blockedDomains = union(p?.blockedDomains, c?.blockedDomains);
    return { ...(allowedDomains ? { allowedDomains } : {}), ...(blockedDomains ? { blockedDomains } : {}) };
  };
  const out: WebToolsPolicy = {};
  if (parent?.search || child?.search) {
    const userLocation = child?.search?.userLocation ?? parent?.search?.userLocation;
    out.search = { ...rules(parent?.search, child?.search), ...(userLocation ? { userLocation } : {}) };
  }
  if (parent?.fetch || child?.fetch) {
    const maxContentTokens = child?.fetch?.maxContentTokens ?? parent?.fetch?.maxContentTokens;
    out.fetch = { ...rules(parent?.fetch, child?.fetch), ...(maxContentTokens !== undefined ? { maxContentTokens } : {}) };
  }
  return normalizedOrUndefined(out);
}

function normalizedOrUndefined({ search, fetch }: WebToolsPolicy): WebToolsPolicy | undefined {
  const present = (o: object | undefined) => o && Object.keys(o).length > 0;
  const out = { ...(present(search) ? { search } : {}), ...(present(fetch) ? { fetch } : {}) };
  return Object.keys(out).length ? out : undefined;
}

const locationFields = ["city", "region", "country", "timezone"] as const;
const isLocationString = Schema.is(Schema.String.check(Schema.isBetweenLength(1, 255)));

/** Validates `userLocation` (also the facades' `user_location` without `type`). */
export function userLocationProblem(raw: unknown): string | null {
  if (!Predicate.isObject(raw)) return "expected an object";
  for (const k of locationFields) {
    const v = raw[k];
    if (v != null && !isLocationString(v)) return `${k}: expected a string of 1 to 255 characters`;
  }
  if (Predicate.isString(raw.country) && !/^[A-Z]{2}$/.test(raw.country)) return "country: expected a two-letter ISO 3166-1 country code in uppercase, such as \"US\"";
  if (Predicate.isString(raw.timezone) && !validTimeZone(raw.timezone)) return `timezone: '${raw.timezone.slice(0, 64)}' is not an IANA time zone name`;
  return null;
}

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The location fields that are set, without `type` or nulls. */
export function pickUserLocation(raw: Record<string, unknown>): UserLocation | undefined {
  const out: UserLocation = {};
  for (const k of locationFields) {
    const value = raw[k];
    if (Predicate.isString(value)) out[k] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

const domainSchema = (withPath: boolean) => Schema.String.annotate({ message: "expected a string" }).check(
  Schema.makeFilter((entry) => domainEntryProblem(entry, withPath) ?? true),
).pipe(Schema.decodeTo(Schema.String, {
  decode: SchemaGetter.transform(canonicalDomain), encode: SchemaGetter.passthrough<string>(),
}));
export const SearchDomainSchema = domainSchema(true);
export const FetchDomainSchema = domainSchema(false);
const decodeSearchDomain = Schema.decodeUnknownEffect(SearchDomainSchema);
const decodeFetchDomain = Schema.decodeUnknownEffect(FetchDomainSchema);
const isDomainList = Schema.is(Schema.declare<readonly unknown[]>(Array.isArray).check(Schema.isMaxLength(MAX_WEB_DOMAINS)));
const isContentLimit = Schema.is(Schema.Number.check(Schema.makeFilter(Number.isInteger), Schema.isGreaterThanOrEqualTo(1)));
const tools = {
  search: ["allowedDomains", "blockedDomains", "userLocation"],
  fetch: ["allowedDomains", "blockedDomains", "maxContentTokens"],
} as const;

/** Validates `webTools` on a native agent upsert. `null` clears it. */
export const normalizeWebTools = (raw: unknown, field = "webTools"): WebToolsPolicy | null =>
  Effect.runSync(normalizeWebToolsEffect(raw, field).pipe(Effect.mapError(toApiError)));

export const normalizeWebToolsEffect = Effect.fn("WebToolsPolicy.normalize")(function*(raw: unknown, field = "webTools") {
  if (raw === null) return null;
  const bad = (msg: string) => new ValidationError({ code: "invalid_request", message: `\`${field}\`${msg}` });
  if (!Predicate.isObject(raw)) return yield* bad(" must be an object ({ search?, fetch? }) or null");
  const extra = Object.keys(raw).find((key) => !Object.hasOwn(tools, key));
  if (extra !== undefined) return yield* bad(`.${extra} is not a web tool (search or fetch)`);
  const list = function*(value: unknown, at: string, withPath: boolean) {
    if (value == null) return undefined;
    if (!isDomainList(value)) return yield* bad(`.${at} must be an array of at most ${MAX_WEB_DOMAINS} domains`);
    const decode = withPath ? decodeSearchDomain : decodeFetchDomain;
    const domains = new Set<string>();
    for (let i = 0, length = value.length; i < length; i++) {
      if (i in value) domains.add(yield* decode(value[i]).pipe(Effect.mapError((error) => bad(`.${at}.${i}: ${error.message}`))));
    }
    return [...domains].sort();
  };
  const out: WebToolsPolicy = {};
  for (const tool of ["search", "fetch"] as const) {
    const options = raw[tool];
    if (options == null) continue;
    if (!Predicate.isObject(options)) return yield* bad(`.${tool} must be an object`);
    const fields: readonly string[] = tools[tool];
    const extra = Object.keys(options).find((key) => !fields.includes(key));
    if (extra !== undefined) return yield* bad(`.${tool}.${extra} is not a ${tool} option (${fields.join(", ")})`);
    const allowedDomains = yield* list(options.allowedDomains, `${tool}.allowedDomains`, tool === "search");
    const blockedDomains = yield* list(options.blockedDomains, `${tool}.blockedDomains`, tool === "search");
    const rules: WebDomainRules = { ...(allowedDomains ? { allowedDomains } : {}), ...(blockedDomains ? { blockedDomains } : {}) };
    if (tool === "search") {
      let userLocation: UserLocation | undefined;
      if (options.userLocation != null) {
        const problem = userLocationProblem(options.userLocation);
        if (problem) return yield* bad(`.search.userLocation.${problem}`);
        userLocation = pickUserLocation(options.userLocation as Record<string, unknown>);
      }
      out.search = { ...rules, ...(userLocation ? { userLocation } : {}) };
    } else {
      const maxContentTokens = options.maxContentTokens;
      if (maxContentTokens != null && !isContentLimit(maxContentTokens)) {
        return yield* bad(".fetch.maxContentTokens must be a positive integer");
      }
      out.fetch = { ...rules, ...(maxContentTokens == null ? {} : { maxContentTokens }) };
    }
  }
  return normalizedOrUndefined(out) ?? null;
});

/** A stable key for a policy ("" for none): what the Worker compares with what the agent's object stored. */
export function webToolsKey(p: WebToolsPolicy | null | undefined): string {
  if (!p) return "";
  const loc = p.search?.userLocation;
  return JSON.stringify([
    p.search?.allowedDomains ?? null,
    p.search?.blockedDomains ?? null,
    loc ? [loc.city ?? null, loc.region ?? null, loc.country ?? null, loc.timezone ?? null] : null,
    p.fetch?.allowedDomains ?? null,
    p.fetch?.blockedDomains ?? null,
    p.fetch?.maxContentTokens ?? null,
  ]);
}

/** Text added to a tool's description so the model knows its limits. */
export function webToolsNote(rules: WebDomainRules | undefined): string {
  if (!rules) return "";
  const parts: string[] = [];
  if (rules.allowedDomains) {
    parts.push(
      rules.allowedDomains.length === 0
        ? "No domain is permitted for this tool: every call fails with url_not_allowed."
        : `Only these domains (and their subdomains) are permitted: ${rules.allowedDomains.join(", ")}.`,
    );
  }
  if (rules.blockedDomains?.length) parts.push(`These domains (and their subdomains) are blocked: ${rules.blockedDomains.join(", ")}.`);
  return parts.join(" ");
}
