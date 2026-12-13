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
async function download(url: string, opts: WebOptions, image: boolean) {
  const validate = validator(opts);
  validate(url);
  return fetchChecked(url, {
    label: image ? "web image" : "location lookup",
    timeoutMs: EGRESS_DEADLINES.imageDownloadMs,
    maxBytes: image ? BROWSER_LIMITS.maxScreenshotBytes : EGRESS_DEADLINES.webFetchMaxBytes,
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
  const image = decodeValidatedImage(inline?.[1] ?? (await download(raw, opts, true)).bytes, provider);
  if (image.contentType !== "image/png") throw new Error("Expected a PNG screenshot");
  return { image, provider, urls, sources, usage, truncated: false };
}

const census = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress";
const usgs = "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPPlus/ImageServer";
const attribution = "USGS, USDA, The National Map: Orthoimagery. This product uses the Census Bureau Data API but is not endorsed or certified by the Census Bureau.";

export async function webSatellite(args: { address?: string; lat?: number; lon?: number; widthPx?: number; sizeMeters?: number }, opts: WebOptions) {
  let { lat, lon } = args;
  const { widthPx = 1024, sizeMeters = 500 } = args;
  if (!Number.isInteger(widthPx) || widthPx < 1 || widthPx > 4000 || !Number.isFinite(sizeMeters) || sizeMeters <= 0) {
    throw new Error("Use widthPx 1–4000 and positive sizeMeters");
  }
  const sources = [usgs];
  validator(opts)(usgs);
  if (args.address?.trim()) {
    if (lat !== undefined || lon !== undefined) throw new Error("Supply an address or coordinates, not both");
    const query = new URLSearchParams({ address: args.address.trim(), benchmark: "Public_AR_Current", format: "json" });
    const match = (await download(census + "?" + query, opts, false)).json<{
      result?: { addressMatches?: { coordinates?: { x: number; y: number } }[] };
    }>().result?.addressMatches?.[0]?.coordinates;
    if (!match) throw new Error("Census found no matching US address");
    lat = match.y;
    lon = match.x;
    sources.push(census);
  }
  const noCoverage = "No NAIP imagery coverage at this location (contiguous US only)";
  if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat + lon)) throw new Error("Supply address or lat and lon");
  if (lat < 24 || lat > 50 || lon < -125 || lon > -66) throw new Error(noCoverage);
  // Web Mercator metres are scaled by sec(latitude). Check the centre pixel before requesting a raster.
  const radians = lat * Math.PI / 180;
  const x = 6378137 * lon * Math.PI / 180;
  const y = 6378137 * Math.asinh(Math.tan(radians));
  const half = sizeMeters / (2 * Math.cos(radians));
  const identify = new URLSearchParams({ geometry: [x, y].join(","), geometryType: "esriGeometryPoint", returnCatalogItems: "false", f: "json" });
  const value = (await download(usgs + "/identify?" + identify, opts, false)).json<{ value?: string }>().value;
  if (value == null || !String(value).trim() || /nodata|null/i.test(String(value))) throw new Error(noCoverage);
  const params = new URLSearchParams({ bbox: [x-half, y-half, x+half, y+half].join(","), bboxSR: "3857", imageSR: "3857",
    size: [widthPx, widthPx].join(","), format: "png", f: "image" });
  const image = decodeValidatedImage((await download(usgs + "/exportImage?" + params, opts, true)).bytes, "USGS");
  return { image, provider: "usgs", data: { lat, lon, sizeMeters, widthPx }, sources, attribution, usage: {}, truncated: false };
}
