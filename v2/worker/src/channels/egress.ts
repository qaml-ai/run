import type { AdapterManifest } from "./contract.ts";

/**
 * The egress gateway every adapter's `ctx.fetch` goes through. First-party adapters run in-process, but they get the
 * same gateway uploaded adapters will: only the manifest's hosts, https only (a configured test base may be http on
 * loopback), no redirects, a deadline per call, and `{{secret.name}}` placeholders substituted only in requests to
 * the hosts declared for that secret. An adapter never holds a token; it holds a placeholder.
 */

const PLACEHOLDER = /\{\{secret\.([A-Za-z0-9_]+)\}\}/g;
const DEFAULT_DEADLINE_MS = 15_000;

export class EgressBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressBlockedError";
  }
}

export interface EgressOptions {
  manifest: AdapterManifest;
  secrets: Record<string, string>;
  /** Extra hosts allowed for this deployment (a test stub's host), from operator config, never tenant input. */
  extraHosts?: string[];
  fetcher?: typeof fetch;
  deadlineMs?: number;
}

function hostAllowed(host: string, allowed: string[]): boolean {
  return allowed.some(entry => entry === host);
}

function substitute(value: string, secrets: Record<string, string>, host: string, manifest: AdapterManifest, extraHosts: string[]): string {
  return value.replace(PLACEHOLDER, (_match, name: string) => {
    const declared = manifest.secrets.find(entry => entry.name === name);
    if (!declared) throw new EgressBlockedError(`Adapter ${manifest.id} used undeclared secret '${name}'`);
    const hosts = [...(declared.hosts ?? manifest.egressHosts), ...extraHosts];
    if (!hostAllowed(host, hosts)) throw new EgressBlockedError(`Secret '${name}' may not be sent to ${host}`);
    const secret = secrets[name];
    if (secret === undefined) throw new EgressBlockedError(`Secret '${name}' is not configured on this channel`);
    return secret;
  });
}

export function createEgressFetch(options: EgressOptions): typeof fetch {
  const extraHosts = options.extraHosts ?? [];
  const allowed = [...options.manifest.egressHosts, ...extraHosts];
  const base = options.fetcher ?? fetch;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const rawUrl = request.url;
    let url: URL;
    try {
      // The host is read before substitution, so a secret can never choose where it goes.
      url = new URL(rawUrl.replace(PLACEHOLDER, "x").replace(/%7B%7Bsecret\.[A-Za-z0-9_]+%7D%7D/g, "x"));
    } catch {
      throw new EgressBlockedError("Adapter request URL is invalid");
    }
    if (!hostAllowed(url.host, allowed)) {
      throw new EgressBlockedError(`Adapter ${options.manifest.id} may not reach ${url.host}`);
    }
    const loopbackTest = extraHosts.includes(url.host) && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    if (url.protocol !== "https:" && !loopbackTest) {
      throw new EgressBlockedError("Adapter requests must use https");
    }
    // The URL parser percent-encodes `{` and `}` in a path, so both spellings of a placeholder are substituted.
    const finalUrl = substitute(rawUrl, options.secrets, url.host, options.manifest, extraHosts)
      .replace(/%7B%7Bsecret\.([A-Za-z0-9_]+)%7D%7D/g, (_m, name: string) => substitute(`{{secret.${name}}}`, options.secrets, url.host, options.manifest, extraHosts));
    const headers = new Headers();
    request.headers.forEach((value, key) => {
      headers.set(key, substitute(value, options.secrets, url.host, options.manifest, extraHosts));
    });
    const deadline = AbortSignal.timeout(options.deadlineMs ?? DEFAULT_DEADLINE_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const body = request.body ? await request.arrayBuffer() : undefined;
    const response = await base(finalUrl, {
      method: request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      throw new EgressBlockedError(`Adapter request was redirected (HTTP ${response.status}); redirects are not followed`);
    }
    return response;
  }) as typeof fetch;
}

/** Scrub a URL for logs: no path segment that could carry a token (Telegram puts the token in the path). */
export function safeUrlForLog(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "(invalid url)";
  }
}
