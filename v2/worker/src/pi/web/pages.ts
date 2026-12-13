import { BROWSER_LIMITS, decodeValidatedImage } from "../../browser.ts";
import { EGRESS_DEADLINES } from "../../lib/egress.ts";
import { fetchWithValidatedRedirects } from "../../lib/no-redirect.ts";
import { fetchChecked } from "../../lib/reliable.ts";
import { requestWeb, validator, type WebOptions } from "./registry.ts";

export async function webExtract(args: { url?: string; schema: object; prompt?: string }, opts: WebOptions) {
  if (!args.url) throw new Error("web_extract requires a URL. Unconfined web answers are disabled.");
  if (!args.schema || typeof args.schema !== "object" || Array.isArray(args.schema)) throw new Error("Expected a JSON Schema object");
  const answer = await requestWeb({ ...args, url: args.url, kind: "json" }, opts);
  if (!answer) throw new Error("No web extraction provider available");
  const { provider, result, sources, usage } = answer;
  const data = provider === "context" ? result.json?.data : result.data?.json;
  if (data == null || data === "") throw new Error("Provider returned no extraction");
  const validate = validator(opts);
  function check(value: unknown) {
    if (typeof value === "string" && /^\s*https?:/i.test(value)) validate(value);
    if (value && typeof value === "object") Object.values(value).forEach(check);
  }
  check(data);
  return { provider, data, sources, usage, truncated: false };
}

// Only public, policy-checked GETs. Never forward a provider credential to an image host.
async function downloadScreenshot(url: string, opts: WebOptions) {
  const validate = validator(opts);
  validate(url);
  return fetchChecked(url, {
    label: "web image",
    timeoutMs: EGRESS_DEADLINES.imageDownloadMs,
    maxBytes: BROWSER_LIMITS.maxScreenshotBytes,
    init: { signal: opts.signal },
    fetch: async (_, init) => (await fetchWithValidatedRedirects(opts.fetcher ?? fetch, url, validate, init)).response,
  });
}

export async function webScreenshot(args: { url: string; fullPage?: boolean; includeImages?: boolean }, opts: WebOptions) {
  const answer = await requestWeb({ ...args, kind: "screenshot" }, opts);
  if (!answer) throw new Error("No web screenshot provider available");
  const { provider, result, sources, usage } = answer;
  const context = provider === "context";
  const raw = context ? result.screenshot?.data : result.data?.screenshot;
  if (!raw || typeof raw !== "string") throw new Error("Provider returned no screenshot");
  const validate = validator(opts);
  const urls: string[] = [];
  const images = context ? result.images?.data : result.data?.images;
  if (args.includeImages && Array.isArray(images)) {
    for (const item of images) {
      const row = item as { url?: string; src?: string };
      const url = typeof item === "string" ? item : row?.url ?? row?.src;
      if (url) urls.push(validate(url).href);
    }
  }
  const inline = /^data:image\/png;base64,([a-zA-Z0-9+/]+=*)$/.exec(raw);
  const image = decodeValidatedImage(inline?.[1] ?? (await downloadScreenshot(raw, opts)).bytes, provider);
  if (image.contentType !== "image/png") throw new Error("Expected a PNG screenshot");
  return { image, provider, urls, sources, usage, truncated: false };
}
