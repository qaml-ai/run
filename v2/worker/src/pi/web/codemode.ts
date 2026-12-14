import { guestFetch, FETCH_BYTES, photoExample } from "../../../../codemode-sandbox/src/guest.ts";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { BROWSER_LIMITS } from "../../browser.ts";
import { EGRESS_DEADLINES } from "../../lib/egress.ts";
import { CHARS_PER_TOKEN } from "../../lib/web-tool-policy.ts";
import { CODEMODE_MAX_ATTACHED_IMAGES } from "../codemode-attachments.ts";
import { WEB_FETCH_LIMITS } from "../tool-guards.ts";
import { webNames, type WebTool } from "./availability.ts";
import { SEARCH_LIMITS } from "./search.ts";

// Pi generates both inline and describeTool() declarations from these registration schemas.
// Keep the legacy open search/fetch inputs. No web tool accepts a provider selection.
export const webParameters = {
  web_search: obj({
    query: str({ description: "Nonempty search query" }),
    limit: opt(num({ description: `Maximum results (default ${SEARCH_LIMITS.defaultCount}, at most ${SEARCH_LIMITS.maxCount})` })),
  }, { open: true }),
  web_fetch: obj({
    url: str({ description: "Public HTTP or HTTPS page" }),
    maxChars: opt(num({ description: `Body characters (default ${WEB_FETCH_LIMITS.defaultChars}, cap ${WEB_FETCH_LIMITS.maxChars})` })),
  }, { open: true }),
  web_extract: obj({
    url: opt(str({ description: "Supply one public URL. URL-free answers are disabled." })),
    schema: obj({}, { open: true, description: "JSON Schema for data" }),
    prompt: opt(str({ description: "Additional extraction instructions" })),
  }),
  web_screenshot: obj({
    url: str(),
    fullPage: opt(bool({ description: "Capture the full page instead of the viewport (default false)" })),
    includeImages: opt(bool({ description: "Collect page image links (default false)" })),
    path: opt(str({ description: "Save the PNG at a writable workspace path ending in .png" })),
  }),
};

// These are JSON text tools. A structuredOutputSchema would change the script-visible return value.
export function webDescription(name: WebTool): string {
  const call = (args: string, fields: string) =>
    `Routing is automatic. Omit provider. JSON.parse(await tools.${name}(${args})) returns {${fields}, provider, sources: string[], truncated: boolean, usage: {credits?: number}}.`;
  const closed = "A network policy or fetch domain list blocks remote rendering because redirects cannot be checked. The call rejects with a policy error.";
  switch (name) {
    case "web_search":
      return [
        `Search for current information. Query capped at ${SEARCH_LIMITS.query} characters. Results are filtered by network and search domain rules.`,
        call("{query, limit}", "query: string, items: Hit[], results: Hit[], key?, answeredBy?, fallbackFrom?, userLocation?, note?"),
        "items and results contain the same ranked hits {title, url, snippet?, highlight?, published?} (strings).",
        `Title/snippet/highlight caps are ${SEARCH_LIMITS.title}/${SEARCH_LIMITS.snippet}/${SEARCH_LIMITS.content} characters, ${SEARCH_LIMITS.contentTotal} across highlights.`,
        'key is "account" for BYOK. fallbackFrom lists {provider, code, message}. userLocation reports {applied, notApplied, note?}. If networking allows no hosts, provider is null with empty results and a note.',
      ].join(" ");
    case "web_fetch":
      return [
        `Fetch a web page as Markdown or text (use for HTML pages, listings, and page content; use codemode ${guestFetch} for binaries/bytes or JSON APIs).`,
        call("{url, maxChars}", "pages:[Page], url:string, status:number, contentType:string, body:string, note?:string"),
        "Check status. pages[0] mirrors the page.",
        `Network/domain rules force direct GET, checking each hop (≤${WEB_FETCH_LIMITS.redirects} redirects, ${EGRESS_DEADLINES.webFetchMs / 1000}s). maxContentTokens caps at ${CHARS_PER_TOKEN} chars/token.`,
      ].join(" ");
    case "web_extract":
      return [
        "Supply a URL and JSON Schema to extract structured data (listings, links, page fields) from one web page. URL-free answers are disabled.",
        call("{url, schema, prompt}", "data: unknown"),
        "Read the extracted JSON in data.",
        closed,
      ].join(" ");
    case "web_screenshot":
      return [
        "Capture a page as a PNG.",
        call("{url, fullPage, includeImages, path}", "urls: string[], width: number, height: number, path?: string"),
        "With includeImages, urls lists page image links. Otherwise it is empty. Dimensions are pixels. Saving returns the workspace path.",
        `The model receives the inline PNG automatically (up to ${CODEMODE_MAX_ATTACHED_IMAGES} recent distinct tool images per script). The script receives metadata only. PNG cap ${BROWSER_LIMITS.maxScreenshotBytes / 2 ** 20} MiB, hosted image timeout ${EGRESS_DEADLINES.imageDownloadMs / 1000}s, provider response cap ${EGRESS_DEADLINES.imageDownloadBytes / 2 ** 20} MiB.`,
        closed,
      ].join(" ");
  }
}

export function webInstructions(callable: ReadonlySet<string>, direct: boolean, files: boolean): string | undefined {
  const names = webNames.filter(name => callable.has(name));
  if (!names.length) return undefined;
  const lines = [
    "Available web calls include " + names.map(name => "tools." + name).join(", ") + ". Calls reject on failure.",
    `Use await describeTool("${names[0]}") to inspect a signature. Check truncated and cite sources.`,
    "Pass one object. Use JSON.parse on the returned string. Default order is Context.dev then Firecrawl, subject to configuration and credentials. The provider field identifies who answered. A possible charge stops further paid attempts.",
    `Input and returned URLs must pass public HTTP(S), network and tool domain checks (URL limit ${BROWSER_LIMITS.maxUrlLength} characters). Text response cap ${EGRESS_DEADLINES.webFetchMaxBytes / 2 ** 20} MiB.`,
  ];
  if (callable.has("web_search")) lines.push("Search can fall back to the configured search plan (Exa, Brave, Parallel or Cloudflare). An explicit agent search.provider takes priority.");
  if (callable.has("web_fetch")) lines.push("Fetch can fall back to a free direct GET. Under network or fetch domain restrictions it goes direct and checks every redirect.");
  if (direct && callable.has("web_fetch")) {
    const pageTools = ["tools.web_fetch (Markdown)"];
    if (callable.has("web_extract")) pageTools.push("tools.web_extract({url, schema})");
    if (callable.has("web_screenshot")) pageTools.push("tools.web_screenshot");
    lines.push(
      `For web pages, listings, page content or page image URLs, use ${pageTools.join(", ")}. Use ${guestFetch} only for downloading binaries/bytes and JSON APIs (direct GET; HTML sites often return 403/429). Direct public HTTP(S) GET only, no options or scrapers. Same web_fetch access, network and domain checks at every hop. Up to ${WEB_FETCH_LIMITS.redirects} redirects, ${EGRESS_DEADLINES.webFetchMs / 1000} s, ${FETCH_BYTES / 2 ** 20} MiB. Policy, timeout and size errors reject.`,
      "fetch(url: string): Promise<Response>. Check response.ok, status, url and headers.get(name). Read once with await response.arrayBuffer(), blob(), text() or json().",
    );
    if (files && callable.has("read")) lines.push(
      "Download and inspect a photo", "```js",
      photoExample, "```",
    );
  }
  const remote = names.filter(name => name === "web_extract" || name === "web_screenshot");
  if (remote.length) {
    lines.push(`Network or fetch domain restrictions block ${remote.join(" and ")} because remote redirects cannot be checked.`);
  }
  if (callable.has("web_search") && callable.has("web_fetch")) {
    lines.push(
      "", "Search, then fetch the top pages in parallel", "```js",
      'const {items} = JSON.parse(await tools.web_search({query: "HTTP caching", limit: 2}));',
      "return Promise.all(items.map(async ({url}) => {",
      "  const {status, body} = JSON.parse(await tools.web_fetch({url, maxChars: 2000}));",
      "  return {url, status, body};",
      "}));",
      "```",
    );
  }
  if (callable.has("web_extract")) {
    lines.push(
      "", "Extract a title", "```js",
      'const schema = {type: "object", properties: {title: {type: "string"}}, required: ["title"]};',
      'const {data} = JSON.parse(await tools.web_extract({url: "https://example.org", schema}));',
      "return data;",
      "```",
    );
  }
  return lines.join("\n");
}
