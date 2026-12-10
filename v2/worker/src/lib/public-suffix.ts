/**
 * A compact public suffix check for credential host rules (`credentials/native.ts`). v1 used the full Public Suffix
 * List (`tldts`); v2 keeps a small table instead of a 100 KB dependency, covering what matters for a credential's
 * `*.` wildcard: a wildcard may sit only below a registrable domain, never over a suffix anyone can register a
 * subdomain of. That means a TLD (`*.com`), a second-level ccTLD suffix (`*.co.uk`, `*.com.au`), or a private suffix
 * of a shared platform (`*.workers.dev`, `*.github.io`, `*.amazonaws.com`, ...). An ICANN suffix is never an exact
 * host (`co.uk`). Internal names (`localhost`, `*.internal`, `*.local`, ...) are refused for exact hosts too (as
 * `lib/webhook-url.ts`).
 *
 * The table is conservative: a suffix missing from it is treated as a registrable domain, so add a platform here
 * when one is found. As in v1, an exact host on the private section is allowed (`herokuapp.com`, `myapp.workers.dev`).
 */

/** Second-level labels that ccTLDs use as public suffixes (`co.uk`, `com.au`, `ac.jp`, ...). */
const CC_SECOND_LEVEL = new Set([
  "ac", "co", "com", "edu", "gov", "govt", "mil", "net", "nhs", "nom", "org", "ltd", "plc", "sch", "gob", "gen", "biz",
  "info", "ne", "or", "go", "lg", "ad", "ed", "gr", "res", "int", "web", "firm", "store", "per", "idv", "mod",
  "me", "asn", "id", "pp",
]);
/** Second-level names that look like ccTLD suffixes but are one company's domain (`id.me`). */
const CC_SECOND_LEVEL_DOMAINS = new Set(["id.me"]);

/** Private suffixes of shared platforms: anyone can get a subdomain. */
const PRIVATE_SUFFIXES = new Set([
  "workers.dev", "pages.dev", "r2.dev", "trycloudflare.com", "cloudflareworkers.com",
  "github.io", "githubusercontent.com", "gitlab.io", "bitbucket.io", "codeberg.page",
  "amazonaws.com", "s3.amazonaws.com", "elasticbeanstalk.com", "cloudfront.net", "awsapprunner.com", "on.aws", "lambda-url.us-east-1.on.aws",
  "appspot.com", "web.app", "firebaseapp.com", "cloudfunctions.net", "run.app", "googleusercontent.com", "blogspot.com", "storage.googleapis.com",
  "azurewebsites.net", "azurestaticapps.net", "cloudapp.net", "cloudapp.azure.com", "blob.core.windows.net", "azureedge.net", "trafficmanager.net",
  "herokuapp.com", "herokudns.com", "vercel.app", "now.sh", "netlify.app", "netlify.com", "fly.dev", "edgeapp.net", "onrender.com",
  "railway.app", "up.railway.app", "deno.dev", "deno.net", "repl.co", "replit.app", "replit.dev", "glitch.me", "surge.sh",
  "ngrok.io", "ngrok.app", "ngrok-free.app", "ngrok.dev", "loca.lt", "serveo.net", "localtunnel.me",
  "supabase.co", "supabase.in", "firebaseio.com", "digitaloceanspaces.com", "ondigitalocean.app", "wpengine.com",
  "myshopify.com", "wixsite.com", "squarespace.com", "webflow.io", "framer.app", "carrd.co", "notion.site",
  "readthedocs.io", "pythonanywhere.com", "pantheonsite.io", "hf.space", "streamlit.app", "modal.run", "val.run",
  "dyndns.org", "duckdns.org", "no-ip.org", "ddns.net", "sslip.io", "nip.io", "xip.io",
  "azurecontainerapps.io", "github.dev", "app.github.dev", "backblazeb2.com", "eu.org",
  // CentralNic and similar registry-run second-level names.
  "uk.com", "us.com", "eu.com", "co.com", "gb.net", "uk.net", "de.com", "jpn.com", "cn.com", "br.com", "ru.com",
  "sa.com", "za.com", "kr.com", "qc.com", "se.net", "hu.net", "in.net", "us.org", "ae.org", "africa.com", "gr.com",
  "mex.com", "com.de", "za.bz",
]);

/** Platforms whose every level hosts customer names (regional S3, Lambda URL suffixes): no wildcard anywhere under them. */
const PRIVATE_FAMILIES = [
  "amazonaws.com", "on.aws", "cloudapp.azure.com",
  // Regional or per-project levels: `*.a.run.app`, `*.r.appspot.com`, `*.nyc3.digitaloceanspaces.com`, ...
  "run.app", "appspot.com", "digitaloceanspaces.com", "azurecontainerapps.io", "cloudfunctions.net", "github.dev",
  "backblazeb2.com",
];

/** Names that never leave a private network (as `lib/webhook-url.ts`), plus the reserved test TLDs. */
const INTERNAL_RE = /(^|\.)(localhost|local|internal|localdomain|home\.arpa|home|lan|corp|intranet|test|invalid|example|onion)$/;
const INTERNAL_NAMES = new Set(["metadata", "metadata.goog", "instance-data"]);

/** True when `host` (lowercased, no trailing dot) is a public suffix: a TLD, a ccTLD second level, or a platform's. */
export function isPublicSuffix(host: string): boolean {
  const labels = host.split(".");
  if (labels.length === 1) return true;
  if (PRIVATE_SUFFIXES.has(host)) return true;
  if (labels.length === 2 && labels[1]!.length === 2 && CC_SECOND_LEVEL.has(labels[0]!) && !CC_SECOND_LEVEL_DOMAINS.has(host)) return true;
  return false;
}

/** True when `host` is an ICANN public suffix (a TLD or a ccTLD's second level), as far as this table knows. */
export function isIcannSuffix(host: string): boolean {
  const labels = host.split(".");
  return labels.length === 1 || (labels.length === 2 && labels[1]!.length === 2 && CC_SECOND_LEVEL.has(labels[0]!) && !CC_SECOND_LEVEL_DOMAINS.has(host));
}

/** True when `host` is a name that resolves only inside private networks. */
export function isInternalHostName(host: string): boolean {
  return INTERNAL_NAMES.has(host) || INTERNAL_RE.test(host);
}

/**
 * Why `rule` (a lowercased host or `*.suffix`) cannot be a credential host, or null. An exact host may be on a
 * private suffix but must not be a suffix itself; a wildcard must be below a registrable domain.
 */
export function credentialHostRuleProblem(rule: string): string | null {
  const wildcard = rule.startsWith("*.");
  const host = wildcard ? rule.slice(2) : rule;
  if (isInternalHostName(host)) return "is an internal name";
  if (wildcard) {
    if (isPublicSuffix(host)) return "is a wildcard over a public suffix (anyone can register a host under it)";
    if (PRIVATE_FAMILIES.some((f) => host === f || host.endsWith(`.${f}`))) return "is a wildcard under a cloud platform's shared suffix (list the exact hosts)";
    // `*.foo.workers.dev` is fine (below `foo.workers.dev`); `*.x.co.uk` too.
    return null;
  }
  // As v1: an exact host on the private (platform) section is one destination (`herokuapp.com`, `myapp.workers.dev`);
  // an ICANN suffix (`com`, `co.uk`) is not a host.
  if (isIcannSuffix(host)) return "is a public suffix, not a host";
  return null;
}
