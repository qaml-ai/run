import { Buffer } from "node:buffer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { browserRunQuickAction, type QuickActionName } from "./bindings/browser.ts";
import { cdpQuickAction, type CdpEndpoint, type CdpSocketOpener } from "./lib/cdp.ts";
import { imageHeader, imageIntact } from "./lib/image-header.ts";
import { FILE_LIMITS } from "./lib/limits.ts";
import { blockedOutboundHostname, canonicalOutboundHostname } from "./lib/webhook-url.ts";
import { ApiError, type Env, type LlmToolSchema, type ProviderCredentials } from "./types.ts";

export type BrowserEngine = "kitesurf" | "chromium";
/** Who runs the browser: Cloudflare Browser Run (camelRun's, billed by engine), or a tenant's own over CDP. */
export type BrowserProviderId = "cloudflare" | "cdp";
export const BROWSER_PROVIDERS: readonly BrowserProviderId[] = ["cloudflare", "cdp"];
/** The engine a result reports: a Browser Run engine, or `cdp` for a tenant's own browser (whatever it runs). */
export type BrowserResultEngine = BrowserEngine | "cdp";
export type BrowserExtractMode = "scrape" | "links" | "content" | "accessibilityTree";
export type BrowserScreenshotFormat = "png" | "jpeg" | "webp";
export type BrowserWaitUntil = BrowserRunLifecycleEvent;

export type BrowserEnv = Pick<Env, "BROWSER" | "BROWSER_DEFAULT_ENGINE"> & { CAMELFS_BACKEND?: string; STRIPE_MODE?: string };

export class BrowserBlockedUrlError extends ApiError {
  constructor(message: string) {
    super(400, "browser_url_blocked", message);
    this.name = "BrowserBlockedUrlError";
  }
}

export const BROWSER_LIMITS = Object.freeze({
  maxUrlLength: 4096,
  defaultTimeoutMs: 30_000,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 60_000,
  defaultViewport: Object.freeze({ width: 1280, height: 720 }),
  minViewportDim: 320,
  maxViewportDim: 2560,
  defaultMaxChars: 32_000,
  minMaxChars: 200,
  maxMaxChars: 200_000,
  maxSelectors: 20,
  maxLinks: 500,
  maxScreenshotBytes: 15 * 1024 * 1024,
});

const isString = Schema.is(Schema.String);
const isNumber = Schema.is(Schema.Number);
const textArg = (raw: unknown) => isString(raw) ? raw : undefined;
const numberArg = (raw: unknown) => isNumber(raw) ? raw : undefined;
const trimmedText = Schema.decodeUnknownOption(Schema.Trim.check(Schema.isNonEmpty()));
const parseUrl = Schema.decodeUnknownOption(Schema.URLFromString);
const isBrowserEngine = Schema.is(Schema.Literals(["kitesurf", "chromium"]));
const readWaitUntil = Schema.decodeUnknownOption(Schema.Literals(["load", "domcontentloaded", "networkidle0", "networkidle2"]));
const readImageFormat = Schema.decodeUnknownOption(Schema.Literals(["png", "jpeg", "webp"]));
const isSnapshotFormat = Schema.is(Schema.Literals(["content", "screenshot", "markdown", "accessibilityTree"]));

/**
 * Validates that a URL is safe to hand to Cloudflare Browser Run:
 * - http:// or https:// only (no file:, data:, javascript:, chrome:, ftp:, etc.)
 * - No embedded credentials
 * - Not localhost, internal/local suffixes, single-label hostnames, or private/loopback/link-local/metadata IP literals
 */
export function assertSafeBrowserUrl(rawUrl: unknown): URL {
  const trimmed = Option.getOrUndefined(trimmedText(rawUrl));
  if (trimmed === undefined) throw new BrowserBlockedUrlError("Browser URL must be a non-empty string");
  if (trimmed.length > BROWSER_LIMITS.maxUrlLength) {
    throw new BrowserBlockedUrlError(`Browser URL exceeds ${BROWSER_LIMITS.maxUrlLength} characters`);
  }
  const parsed = Option.getOrUndefined(parseUrl(trimmed));
  if (!parsed) throw new BrowserBlockedUrlError(`Invalid browser URL: ${trimmed.slice(0, 120)}`);

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BrowserBlockedUrlError(`Only http:// and https:// URLs are allowed (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new BrowserBlockedUrlError("Browser URLs may not contain credentials");
  }

  const rawHost = parsed.hostname;
  if (!rawHost) {
    throw new BrowserBlockedUrlError("Browser URL is missing a hostname");
  }

  const host = canonicalOutboundHostname(rawHost);
  if (!host) throw new BrowserBlockedUrlError("Browser URL hostname is empty");
  // WHATWG URL has already canonicalized decimal/octal/hex/short IPv4 spellings.
  switch (blockedOutboundHostname(host)) {
    case "ip": throw new BrowserBlockedUrlError(`Blocked private, loopback, link-local, or reserved IP address: ${host}`);
    case "internal": throw new BrowserBlockedUrlError(`Blocked internal or local hostname: ${host}`);
    case "non_public": throw new BrowserBlockedUrlError(`Blocked non-public hostname: ${host}`);
  }

  return parsed;
}

export function resolveBrowserEngine(
  requested: unknown,
  env?: Pick<BrowserEnv, "BROWSER_DEFAULT_ENGINE">,
): BrowserEngine {
  if (requested === undefined || requested === null || requested === "") {
    // Kitesurf is the default engine everywhere; BROWSER_DEFAULT_ENGINE can change it for a deployment.
    const envDefault = env?.BROWSER_DEFAULT_ENGINE?.trim().toLowerCase();
    if (!envDefault) return "kitesurf";
    if (isBrowserEngine(envDefault)) return envDefault;
    throw new ApiError(500, "invalid_browser_engine", `BROWSER_DEFAULT_ENGINE is '${envDefault}': expected "kitesurf" or "chromium"`);
  }
  if (isBrowserEngine(requested)) return requested;
  throw new ApiError(400, "invalid_browser_engine", `Invalid browser engine '${String(requested)}': expected "kitesurf" or "chromium"`);
}

export interface BrowserCommonInput {
  url: string;
  engine?: BrowserEngine;
  waitUntil?: BrowserWaitUntil;
  waitForSelector?: string;
  viewport?: { width: number; height: number };
  timeoutMs?: number;
}

export interface BrowserMarkdownInput extends BrowserCommonInput {
  maxChars?: number;
}

export interface BrowserScreenshotInput extends BrowserCommonInput {
  fullPage?: boolean;
  selector?: string;
  format?: BrowserScreenshotFormat;
  quality?: number;
}

export interface BrowserSnapshotInput extends BrowserCommonInput {
  formats?: BrowserRunSnapshotFormat[];
  fullPage?: boolean;
  format?: BrowserScreenshotFormat;
  maxChars?: number;
}

export interface BrowserExtractInput extends BrowserCommonInput {
  mode?: BrowserExtractMode;
  selectors?: string[];
  visibleLinksOnly?: boolean;
  excludeExternalLinks?: boolean;
  root?: string;
  interestingOnly?: boolean;
  maxChars?: number;
}

export interface BrowserMarkdownResult {
  url: string;
  finalUrl?: string;
  title?: string;
  status?: number;
  provider: BrowserProviderId;
  engine: BrowserResultEngine;
  markdown: string;
  truncated: boolean;
  browserMsUsed?: number;
}

export interface BrowserScreenshotResult {
  url: string;
  provider: BrowserProviderId;
  engine: BrowserResultEngine;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
  size: number;
  base64: string;
  browserMsUsed?: number;
}

export interface BrowserSnapshotResult {
  url: string;
  finalUrl?: string;
  title?: string;
  status?: number;
  provider: BrowserProviderId;
  engine: BrowserResultEngine;
  formats: BrowserRunSnapshotFormat[];
  markdown?: string;
  markdownTruncated?: boolean;
  content?: string;
  contentTruncated?: boolean;
  accessibilityTree?: BrowserRunSerializedAXNode | null;
  screenshot?: {
    contentType: "image/png" | "image/jpeg" | "image/webp";
    width: number;
    height: number;
    size: number;
    base64: string;
  };
  browserMsUsed?: number;
}

export interface BrowserExtractResult {
  url: string;
  finalUrl?: string;
  title?: string;
  status?: number;
  provider: BrowserProviderId;
  engine: BrowserResultEngine;
  mode: BrowserExtractMode;
  data: unknown;
  truncated?: boolean;
  browserMsUsed?: number;
}

/**
 * MONEY: what camelRun bills per browser-hour, by engine (docs/pricing.md): each one-shot call on its
 * `X-Browser-Ms-Used`, an interactive session on its time at the rate captured when it opened (`usdPerHour` on its row).
 * Chromium is $0.12 per browser-hour (Cloudflare charges us $0.09 after its 10 included hours), metered to the
 * millisecond with no minimum.
 */
export const BROWSER_PRICE_USD_PER_HOUR: Record<BrowserEngine, number> = {
  chromium: 0.12,
  // Kitesurf is in beta and free (behind per-account limits); its price is TBD. Set it here when Cloudflare announces it.
  kitesurf: 0,
};

/**
 * Open Chromium (Browser Run) sessions one tenant may hold across all its agents, unless an operator set the tenant's
 * own `browserSessionLimit` (`PATCH /v2/admin/ops/account`). Counted in the TenantDO (`browser_session_leases`).
 */
export const BROWSER_TENANT_SESSION_LIMIT_DEFAULT = 20;

export interface BrowserLimitEffect {
  /** The change needs `confirm: true` (and a reason). */
  requiresConfirmation: boolean;
  /** Sessions open now, across the tenant's agents. */
  open: number;
  before: number;
  after: number;
  message: string;
}

/**
 * What a new browser session cap would refuse: 0 refuses every `browser_open` on the tenant, and a cap under the
 * sessions open now refuses new ones until enough close. Either needs confirmation; `null` is the default cap.
 */
export function browserLimitEffect(current: { open: number; limit: number }, next: number | null): BrowserLimitEffect {
  const after = next ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT;
  const parts: string[] = [];
  if (after === 0) {
    parts.push("A browser session cap of 0 refuses every browser_open on this tenant (all its agents and users) with 429 browser_session_limit.");
  } else if (after < current.open) {
    parts.push(`A browser session cap of ${after} is under the ${current.open} sessions open now: new browser sessions on this tenant are refused with 429 browser_session_limit until fewer than ${after} are open. Open sessions are not closed.`);
  } else {
    parts.push(`A cap of ${after} open browser sessions across this tenant's agents (was ${current.limit}; ${current.open} open now).`);
  }
  const requiresConfirmation = after === 0 || after < current.open;
  if (requiresConfirmation) parts.push("Send confirm: true with a reason to apply it.");
  return { requiresConfirmation, open: current.open, before: current.limit, after, message: parts.join(" ") };
}

/**
 * MONEY: the Chromium rate before 2026-12-02, for a session opened before its rate was captured on its row (it is
 * billed at the price it opened at, never repriced mid-session).
 */
export const BROWSER_PRICE_USD_PER_HOUR_BEFORE_RATE_CAPTURE: Record<BrowserEngine, number> = {
  chromium: 0.09,
  kitesurf: 0,
};

/**
 * The price of `ms` browser milliseconds on `engine`, in USD (8 decimals), at `usdPerHour` (a session's captured rate)
 * or the engine's current price. A tenant's own (`cdp`) browser is $0.
 */
export function browserCostUsd(engine: BrowserResultEngine, ms: number, usdPerHour?: number): number {
  if (engine === "cdp" || !Number.isFinite(ms) || ms <= 0) return 0;
  const rate = usdPerHour ?? BROWSER_PRICE_USD_PER_HOUR[engine];
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Number(((rate * ms) / 3_600_000).toFixed(8));
}

/**
 * One browser call as billed: which provider answered, who pays for it, the engine it ran on and the browser time it
 * reported (undefined: not reported).
 */
export interface BrowserUsage {
  provider: BrowserProviderId;
  billing: "platform" | "tenant";
  engine: BrowserResultEngine;
  browserMsUsed?: number;
}

/**
 * Where browser calls go. `cloudflare` is Browser Run through the `BROWSER` binding (camelRun pays, and bills the
 * engine's price); `cdp` is a tenant's own browser over the DevTools protocol (the tenant pays its vendor; $0 here).
 * A call is made on the provider it was given and nowhere else: a failing tenant browser never falls back to ours.
 */
export interface BrowserProvider {
  readonly id: BrowserProviderId;
  readonly billing: "platform" | "tenant";
  /** The engine a call runs on (the requested one, else the provider's default); throws on an engine it cannot run. */
  resolveEngine(requested: unknown): BrowserResultEngine;
  quickAction(action: QuickActionName, payload: Record<string, unknown>, engine: BrowserResultEngine, opts?: { signal?: AbortSignal }): Promise<Response>;
}

/** Cloudflare Browser Run, through the `BROWSER` binding. `defaultEngine` (an agent's `browser.engine`) beats `BROWSER_DEFAULT_ENGINE`. */
export function cloudflareBrowserProvider(env: BrowserEnv, options: { defaultEngine?: BrowserEngine } = {}): BrowserProvider {
  return {
    id: "cloudflare",
    billing: "platform",
    resolveEngine: (requested) =>
      resolveBrowserEngine(requested === undefined || requested === null || requested === "" ? options.defaultEngine : requested, env),
    quickAction: (action, payload, engine) =>
      // Kitesurf is `browser: "kitesurf"`; Chromium leaves `browser` out (Browser Run rejects any other value).
      browserRunQuickAction(env, action, engine === "kitesurf" ? { ...payload, browser: "kitesurf" } : payload),
  };
}

/** A tenant's own browser over CDP (Browserbase, Steel, Browserless, a Chrome or Kitesurf container). */
export function cdpBrowserProvider(endpoint: CdpEndpoint, options: { openSocket?: CdpSocketOpener } = {}): BrowserProvider {
  return {
    id: "cdp",
    billing: "tenant",
    resolveEngine: (requested) => {
      if (requested === undefined || requested === null || requested === "") return "cdp";
      throw new ApiError(
        400,
        "browser_engine_unsupported",
        `browser_engine_unsupported: this agent's browser is the account's own CDP browser, so engine '${String(requested)}' cannot be chosen; leave engine out`,
      );
    },
    quickAction: (action, payload, _engine, opts) =>
      cdpQuickAction(endpoint, action, payload, { signal: opts?.signal, ...(options.openSocket ? { openSocket: options.openSocket } : {}) }),
  };
}

/**
 * An agent's `browser` setting: which provider, for Browser Run the default engine, and for interactive sessions
 * whether `browser_evaluate` is allowed, which tenant credential records (`browser-credential-<name>`) the agent's
 * sessions use, how many sessions it may keep open and their default idle timeout.
 */
export interface BrowserConfig {
  provider: BrowserProviderId;
  engine?: BrowserEngine;
  evaluate?: boolean;
  credentials?: string[];
  maxSessions?: number;
  idleTimeoutSeconds?: number;
}

const isBrowserConfigRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isBrowserProvider = Schema.is(Schema.Literals(["cloudflare", "cdp"]));
const isBoolean = Schema.is(Schema.Boolean);
const isBrowserCredentials = Schema.is(Schema.Array(Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/),
)).check(Schema.isMaxLength(20)));
const isBrowserSessionLimit = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })));
const BROWSER_CONFIG_KEYS = ["provider", "engine", "evaluate", "credentials", "maxSessions", "idleTimeoutSeconds"];

/** Validates an agent's or definition's `browser` (400 `invalid_request`); `null` clears it. */
export function normalizeBrowserConfig(raw: unknown): BrowserConfig | null {
  if (raw === null) return null;
  const invalid = (message: string): never => { throw new ApiError(400, "invalid_request", message); };
  if (!isBrowserConfigRecord(raw)) {
    return invalid('`browser` must be an object like { provider: "cloudflare", engine: "kitesurf" } or null');
  }
  for (const key of Object.keys(raw)) {
    if (!BROWSER_CONFIG_KEYS.includes(key)) invalid(`\`browser.${key}\` is not a setting (${BROWSER_CONFIG_KEYS.join(", ")})`);
  }
  const { provider, engine, evaluate, credentials, maxSessions, idleTimeoutSeconds } = raw;
  if (!isBrowserProvider(provider)) return invalid('`browser.provider` must be "cloudflare" or "cdp"');
  if (engine !== undefined && !isBrowserEngine(engine)) return invalid('`browser.engine` must be "kitesurf" or "chromium"');
  if (provider === "cdp" && engine !== undefined) {
    return invalid("`browser.engine` applies to Cloudflare Browser Run only; a cdp browser runs what its vendor runs");
  }
  if (evaluate !== undefined && !isBoolean(evaluate)) return invalid("`browser.evaluate` must be a boolean");
  if (credentials !== undefined && !isBrowserCredentials(credentials)) {
    return invalid("`browser.credentials` must list up to 20 credential names (the part after `browser-credential-` of a provider record)");
  }
  if (maxSessions !== undefined && !isBrowserSessionLimit(maxSessions)) {
    return invalid("`browser.maxSessions` must be an integer from 1 to 10");
  }
  if (idleTimeoutSeconds !== undefined && (!isNumber(idleTimeoutSeconds) || idleTimeoutSeconds < 30 || idleTimeoutSeconds > 1200)) {
    return invalid("`browser.idleTimeoutSeconds` must be from 30 to 1200 (Browser Run closes a session idle for 20 minutes)");
  }
  return {
    provider,
    ...(engine !== undefined ? { engine } : {}),
    ...(evaluate !== undefined ? { evaluate } : {}),
    ...(credentials !== undefined ? { credentials: [...new Set(credentials)] } : {}),
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    ...(idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds: Math.round(idleTimeoutSeconds) } : {}),
  };
}

/**
 * The CDP endpoint of a tenant's `cdp` provider record (`PUT /v2/providers/cdp`): `baseUrl` is the DevTools WebSocket
 * URL; `apiKey`, when set, replaces `{apiKey}` in it (Steel, Browserbase, Browserless take a token in the URL), or is
 * sent as `Authorization: Bearer` when there is no placeholder; `headers` go on the WebSocket upgrade. The host must be
 * public, as a page URL must (loopback is allowed only outside production, for tests).
 */
export function cdpEndpointFromRecord(cred: ProviderCredentials, env: BrowserEnv): CdpEndpoint {
  const template = (cred.baseUrl ?? "").trim();
  if (!template) {
    throw new ApiError(400, "browser_provider_not_configured", "browser_provider_not_configured: the cdp provider record has no baseUrl (the browser's DevTools WebSocket URL)");
  }
  const apiKey = cred.apiKey ?? "";
  const url = template.includes("{apiKey}") ? template.split("{apiKey}").join(encodeURIComponent(apiKey)) : template;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiError(400, "browser_provider_not_configured", "browser_provider_not_configured: the cdp provider record's baseUrl is not a URL");
  }
  if (!/^(wss?|https?):$/.test(parsed.protocol)) {
    throw new ApiError(400, "browser_provider_not_configured", "browser_provider_not_configured: the cdp baseUrl must be ws://, wss://, http:// or https://");
  }
  const testOnly = env.CAMELFS_BACKEND !== "cloudflare" && env.STRIPE_MODE !== "live";
  if (!(testOnly && parsed.hostname === "127.0.0.1")) {
    const http = new URL(parsed.toString());
    http.protocol = parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https:" : "http:";
    http.username = "";
    http.password = "";
    assertSafeBrowserUrl(http.toString());
  }
  const headers: Record<string, string> = { ...(cred.headers ?? {}) };
  if (apiKey && !template.includes("{apiKey}")) headers.Authorization = `Bearer ${apiKey}`;
  return { url, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
}

export interface BrowserCallOptions {
  signal?: AbortSignal;
  /** Where the call goes (default: Cloudflare Browser Run through `env.BROWSER`). */
  provider?: BrowserProvider;
  /**
   * Called once per Browser Run response, failed ones included, with the engine and its `X-Browser-Ms-Used`.
   * The caller bills it; a missing header is reported as `browserMsUsed: undefined`, never guessed.
   */
  onUsage?: (usage: BrowserUsage) => void;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (!isNumber(value) || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function maxTextChars(value: unknown): number {
  return clampNumber(value, BROWSER_LIMITS.defaultMaxChars, BROWSER_LIMITS.minMaxChars, BROWSER_LIMITS.maxMaxChars);
}

function buildCommonPayload(input: BrowserCommonInput, url: string, wantsScreenshot: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = { url };
  const timeout = clampNumber(input.timeoutMs, BROWSER_LIMITS.defaultTimeoutMs, BROWSER_LIMITS.minTimeoutMs, BROWSER_LIMITS.maxTimeoutMs);
  const waitUntil = Option.getOrUndefined(readWaitUntil(input.waitUntil));
  if (waitUntil || input.timeoutMs !== undefined) {
    payload.gotoOptions = { ...(waitUntil ? { waitUntil } : {}), timeout };
  }

  const selector = Option.getOrUndefined(trimmedText(input.waitForSelector));
  if (selector) payload.waitForSelector = { selector, timeout: Math.min(timeout, 30_000) };

  const viewport = input.viewport ?? (wantsScreenshot ? BROWSER_LIMITS.defaultViewport : undefined);
  if (viewport && typeof viewport === "object") {
    const dimension = (value: unknown, fallback: number) =>
      clampNumber(value, fallback, BROWSER_LIMITS.minViewportDim, BROWSER_LIMITS.maxViewportDim);
    payload.viewport = {
      width: dimension(viewport.width, BROWSER_LIMITS.defaultViewport.width),
      height: dimension(viewport.height, BROWSER_LIMITS.defaultViewport.height),
    };
  }
  return payload;
}

function screenshotOptions(input: Pick<BrowserScreenshotInput, "format" | "fullPage" | "quality">): Record<string, unknown> {
  const type = Option.getOrElse(readImageFormat(input.format), () => "png" as const);
  const options: Record<string, unknown> = { type };
  if (input.fullPage !== undefined) options.fullPage = Boolean(input.fullPage);
  if (type !== "png" && isNumber(input.quality)) options.quality = clampNumber(input.quality, 80, 1, 100);
  return options;
}

function prepareQuickAction(env: BrowserEnv, input: BrowserCommonInput, opts?: BrowserCallOptions) {
  const url = assertSafeBrowserUrl(input.url).toString();
  const provider = opts?.provider ?? cloudflareBrowserProvider(env);
  const engine = provider.resolveEngine(input.engine);
  return { url, provider, engine };
}

type QuickActionCall = ReturnType<typeof prepareQuickAction>;

function parseBrowserMsUsed(response: Response): number | undefined {
  const raw = response.headers.get("x-browser-ms-used");
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function extractCloudflareErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const errBody = body as Partial<BrowserRunErrorResponse> & { error?: { message?: string } };
    if (Array.isArray(errBody.errors) && errBody.errors.length > 0) {
      const parts = errBody.errors
        .map((e) => {
          const code = e.code !== undefined ? `[${e.code}] ` : "";
          const detail = e.detail ? ` (${e.detail})` : "";
          return `${code}${e.message || "Browser Run error"}${detail}`;
        })
        .filter(Boolean);
      if (parts.length > 0) return parts.join("; ");
    }
    if (typeof errBody.error?.message === "string" && errBody.error.message) {
      return errBody.error.message;
    }
  }
  return `Cloudflare Browser Run returned HTTP ${status}`;
}

/** A provider's own error code (`browser_not_configured`, `browser_timeout`...) when it sent one; else `browser_run_failed`. */
function errorCodeOf(body: unknown): string {
  const errors = (body as { errors?: Array<{ code?: unknown }> } | undefined)?.errors;
  const code = Array.isArray(errors) ? errors[0]?.code : undefined;
  return typeof code === "string" && /^(browser|invalid)_[a-z_]{1,60}$/.test(code) ? code : "browser_run_failed";
}

async function throwForFailedResponse(response: Response, action: string): Promise<never> {
  const text = await response.text().catch(() => "");
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  const message = parsed
    ? extractCloudflareErrorMessage(parsed, response.status)
    : text.trim().slice(0, 300) || `Cloudflare Browser Run ${action} failed (HTTP ${response.status})`;
  const status = response.status >= 400 && response.status < 600 ? response.status : 502;
  throw new ApiError(status, errorCodeOf(parsed), `browser ${action} failed: ${message}`);
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

/** A nonempty and structurally complete PNG, JPEG or WebP screenshot. */
export function validatedBrowserImageHeader(bytes: Buffer): {
  mimeType: BrowserScreenshotResult["contentType"];
  width: number;
  height: number;
} | undefined {
  const header = imageHeader(bytes);
  if (!header || !header.width || !header.height) return;
  const { mimeType, width, height } = header;
  if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp") return;
  if (imageIntact(bytes, mimeType)) return { mimeType, width, height };
}

function decodeValidatedImage(
  rawBytes: Uint8Array,
  label: string,
): { contentType: "image/png" | "image/jpeg" | "image/webp"; width: number; height: number; size: number; base64: string } {
  if (!rawBytes.byteLength) {
    throw new ApiError(502, "browser_invalid_image", `${label} returned an empty image`);
  }
  if (rawBytes.byteLength > BROWSER_LIMITS.maxScreenshotBytes) {
    throw new ApiError(413, "browser_image_too_large", `${label} exceeds the ${BROWSER_LIMITS.maxScreenshotBytes} byte screenshot limit`);
  }
  const buf = Buffer.from(rawBytes);
  const header = validatedBrowserImageHeader(buf);
  if (!header) throw new ApiError(502, "browser_invalid_image", `${label} returned an invalid or unsupported image`);
  return {
    contentType: header.mimeType,
    width: header.width,
    height: header.height,
    size: buf.byteLength,
    base64: buf.toString("base64"),
  };
}

/** Sends a Quick Action, reports browser time for billing, then checks the provider's final URL header. */
async function invokeQuickAction(
  call: QuickActionCall,
  action: QuickActionName,
  payload: Record<string, unknown>,
  opts?: BrowserCallOptions,
): Promise<{ response: Response; browserMsUsed: number | undefined }> {
  const { provider, engine } = call;
  const response = await provider.quickAction(action, payload, engine, { signal: opts?.signal });
  const browserMsUsed = parseBrowserMsUsed(response);
  opts?.onUsage?.({ provider: provider.id, billing: provider.billing, engine, browserMsUsed });
  const finalUrl = response.headers.get("x-browser-final-url");
  if (finalUrl) {
    try {
      assertSafeBrowserUrl(finalUrl);
    } catch (cause) {
      await response.body?.cancel().catch(() => {});
      throw cause;
    }
  }
  if (!response.ok) await throwForFailedResponse(response, action);
  return { response, browserMsUsed };
}

function resultEnvelope({ url, provider, engine }: QuickActionCall, meta?: BrowserRunResponseMeta) {
  const status = numberArg(meta?.status);
  return {
    url,
    ...(meta?.finalUrl ? { finalUrl: meta.finalUrl } : {}),
    ...(meta?.title ? { title: meta.title } : {}),
    ...(status !== undefined ? { status } : {}),
    provider: provider.id,
    engine,
  };
}

function usageFields(browserMsUsed: number | undefined) {
  return browserMsUsed === undefined ? {} : { browserMsUsed };
}

async function jsonQuickAction<T extends { success: boolean; meta?: BrowserRunResponseMeta }>(
  call: QuickActionCall,
  action: QuickActionName,
  payload: Record<string, unknown>,
  opts?: BrowserCallOptions,
) {
  const { response, browserMsUsed } = await invokeQuickAction(call, action, payload, opts);
  let body: T;
  try {
    body = (await response.json()) as T;
  } catch {
    throw new ApiError(502, "browser_invalid_response", `Cloudflare Browser Run ${action} returned non-JSON body`);
  }
  if (!body || body.success !== true) {
    const msg = extractCloudflareErrorMessage(body, response.status);
    throw new ApiError(502, errorCodeOf(body), `browser ${action} failed: ${msg}`);
  }
  if (body.meta?.finalUrl) assertSafeBrowserUrl(body.meta.finalUrl);
  return { body, envelope: resultEnvelope(call, body.meta), usage: usageFields(browserMsUsed) };
}

export async function browserMarkdown(
  env: BrowserEnv,
  input: BrowserMarkdownInput,
  opts?: BrowserCallOptions,
): Promise<BrowserMarkdownResult> {
  const call = prepareQuickAction(env, input, opts);
  const maxChars = maxTextChars(input.maxChars);
  const payload = buildCommonPayload(input, call.url, false);
  const { body, envelope, usage } = await jsonQuickAction<BrowserRunMarkdownSuccessResponse>(call, "markdown", payload, opts);
  const { text, truncated } = truncateText(textArg(body.result) ?? "", maxChars);
  return { ...envelope, markdown: text, truncated, ...usage };
}

export async function browserScreenshot(
  env: BrowserEnv,
  input: BrowserScreenshotInput,
  opts?: BrowserCallOptions,
): Promise<BrowserScreenshotResult> {
  const call = prepareQuickAction(env, input, opts);
  const payload = buildCommonPayload(input, call.url, true);
  const selector = Option.getOrUndefined(trimmedText(input.selector));
  if (selector) payload.selector = selector;
  payload.screenshotOptions = screenshotOptions(input);
  const { response, browserMsUsed } = await invokeQuickAction(call, "screenshot", payload, opts);
  const image = decodeValidatedImage(new Uint8Array(await response.arrayBuffer()), "browser screenshot");
  return { ...resultEnvelope(call), ...image, ...usageFields(browserMsUsed) };
}

export async function browserSnapshot(
  env: BrowserEnv,
  input: BrowserSnapshotInput,
  opts?: BrowserCallOptions,
): Promise<BrowserSnapshotResult> {
  const call = prepareQuickAction(env, input, opts);
  const maxChars = maxTextChars(input.maxChars);
  const formats: BrowserRunSnapshotFormat[] = Array.isArray(input.formats) && input.formats.length > 0
    ? [...new Set(input.formats.filter(isSnapshotFormat))]
    : ["markdown", "accessibilityTree"];

  if (formats.length === 0) {
    throw new ApiError(
      400,
      "invalid_snapshot_formats",
      'formats must include one or more of: "markdown", "accessibilityTree", "content", "screenshot"',
    );
  }

  // Cloudflare's /snapshot needs at least two distinct formats. Use the dedicated action for single-format calls.
  if (formats.length === 1) {
    const [only] = formats;
    if (only === "markdown") {
      const { markdown, truncated, browserMsUsed, ...result } = await browserMarkdown(env, { ...input, maxChars }, opts);
      return { ...result, formats, markdown, markdownTruncated: truncated, ...usageFields(browserMsUsed) };
    }
    if (only === "screenshot") {
      const { url, provider, engine, browserMsUsed, ...screenshot } = await browserScreenshot(env, input, opts);
      return { url, provider, engine, formats, screenshot, ...usageFields(browserMsUsed) };
    }
    const { mode: _mode, data, truncated, browserMsUsed, ...result } = await browserExtract(env, { ...input, mode: only, maxChars }, opts);
    const selected = only === "content"
      ? { content: String(data ?? ""), contentTruncated: truncated }
      : { accessibilityTree: (data as BrowserRunSerializedAXNode | null) ?? null };
    return { ...result, formats, ...selected, ...usageFields(browserMsUsed) };
  }

  const wantsScreenshot = formats.includes("screenshot");
  const payload = buildCommonPayload(input, call.url, wantsScreenshot);
  payload.formats = formats;
  if (wantsScreenshot) payload.screenshotOptions = screenshotOptions({ format: input.format, fullPage: input.fullPage });

  const { body, envelope, usage } = await jsonQuickAction<BrowserRunSnapshotSuccessResponse>(call, "snapshot", payload, opts);
  const out: BrowserSnapshotResult = { ...envelope, formats, ...usage };
  const result = body.result;
  if (isString(result?.markdown)) {
    const md = truncateText(result.markdown, maxChars);
    out.markdown = md.text;
    out.markdownTruncated = md.truncated;
  }
  if (isString(result?.content)) {
    const html = truncateText(result.content, maxChars);
    out.content = html.text;
    out.contentTruncated = html.truncated;
  }
  if (result && "accessibilityTree" in result) out.accessibilityTree = result.accessibilityTree ?? null;
  if (isString(result?.screenshot) && result.screenshot.length > 0) {
    // Cloudflare snapshot screenshots can be raw base64 or a data URI.
    const rawB64 = result.screenshot.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
    out.screenshot = decodeValidatedImage(Buffer.from(rawB64, "base64"), "browser snapshot screenshot");
  }

  return out;
}

export async function browserExtract(
  env: BrowserEnv,
  input: BrowserExtractInput,
  opts?: BrowserCallOptions,
): Promise<BrowserExtractResult> {
  const call = prepareQuickAction(env, input, opts);
  const maxChars = maxTextChars(input.maxChars);
  const mode = input.mode ?? (Array.isArray(input.selectors) && input.selectors.length > 0 ? "scrape" : "links");
  const payload = buildCommonPayload(input, call.url, false);

  switch (mode) {
    case "scrape": {
      const selectors = Array.isArray(input.selectors)
        ? input.selectors.flatMap((raw) => Option.toArray(trimmedText(raw)))
        : [];
      if (selectors.length === 0) {
        throw new ApiError(400, "invalid_selectors", 'browser_extract with mode="scrape" requires at least one CSS selector in `selectors`');
      }
      if (selectors.length > BROWSER_LIMITS.maxSelectors) {
        throw new ApiError(400, "too_many_selectors", `At most ${BROWSER_LIMITS.maxSelectors} CSS selectors are allowed`);
      }
      payload.elements = selectors.map((selector) => ({ selector }));
      const { body, envelope, usage } = await jsonQuickAction<BrowserRunScrapeSuccessResponse>(call, mode, payload, opts);
      return { ...envelope, mode, data: body.result ?? [], ...usage };
    }
    case "links": {
      if (input.visibleLinksOnly !== undefined) payload.visibleLinksOnly = Boolean(input.visibleLinksOnly);
      if (input.excludeExternalLinks !== undefined) payload.excludeExternalLinks = Boolean(input.excludeExternalLinks);
      const { body, envelope, usage } = await jsonQuickAction<BrowserRunLinksSuccessResponse>(call, mode, payload, opts);
      const links = Array.isArray(body.result) ? body.result : [];
      if (links.length <= BROWSER_LIMITS.maxLinks) return { ...envelope, mode, data: links, ...usage };
      return { ...envelope, mode, data: links.slice(0, BROWSER_LIMITS.maxLinks), truncated: true, ...usage };
    }
    case "content": {
      const { body, envelope, usage } = await jsonQuickAction<BrowserRunContentSuccessResponse>(call, mode, payload, opts);
      const { text, truncated } = truncateText(textArg(body.result) ?? "", maxChars);
      return { ...envelope, mode, data: text, truncated, ...usage };
    }
    case "accessibilityTree": {
      const root = Option.getOrUndefined(trimmedText(input.root));
      if (root) payload.root = root;
      if (input.interestingOnly !== undefined) payload.interestingOnly = Boolean(input.interestingOnly);
      const { body, envelope, usage } = await jsonQuickAction<BrowserRunAccessibilityTreeSuccessResponse>(call, mode, payload, opts);
      return { ...envelope, mode, data: body.result?.accessibilityTree ?? null, ...usage };
    }
    default:
      throw new ApiError(
        400,
        "invalid_extract_mode",
        `Invalid mode '${String(mode)}': expected "scrape", "links", "content", or "accessibilityTree"`,
      );
  }
}

export const BROWSER_TOOL_NAMES = [
  "browser_markdown",
  "browser_screenshot",
  "browser_snapshot",
  "browser_extract",
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export function isBrowserToolName(name: string): name is BrowserToolName {
  return (BROWSER_TOOL_NAMES as readonly string[]).includes(name);
}

export const BROWSER_TOOL_SCHEMAS: LlmToolSchema[] = [
  {
    name: "browser_markdown",
    description:
      "Open a public HTTP/HTTPS page in Cloudflare Browser Run (defaulting to the fast Kitesurf engine; pass engine='chromium' for complex SPAs/WebGL/bot-challenges) and return clean Markdown plus page metadata.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http:// or https:// URL to render" },
        engine: { type: "string", enum: ["kitesurf", "chromium"], description: "Browser Run engine (default: the agent's browser.engine, else kitesurf); leave out on an agent with its own (cdp) browser" },
        waitUntil: { type: "string", enum: ["domcontentloaded", "load", "networkidle0", "networkidle2"] },
        waitForSelector: { type: "string", description: "Optional CSS selector to wait for before extraction" },
        maxChars: { type: "number", description: "Maximum Markdown characters to return (default: 32000)" },
        timeoutMs: { type: "number", description: "Navigation timeout in milliseconds (1000-60000)" },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_screenshot",
    description:
      "Render a public HTTP/HTTPS page in Cloudflare Browser Run (default: Kitesurf) and capture a screenshot returned inline so you can visually inspect the page, optionally saving it to the agent repository.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http:// or https:// URL to screenshot" },
        path: { type: "string", description: "Optional repository path to save the screenshot (e.g. screenshots/page.png)" },
        engine: { type: "string", enum: ["kitesurf", "chromium"], description: "Browser Run engine (default: the agent's browser.engine, else kitesurf); leave out on an agent with its own (cdp) browser" },
        fullPage: { type: "boolean", description: "Capture the full scrollable page instead of the viewport" },
        selector: { type: "string", description: "Optional CSS selector of a specific element to screenshot" },
        format: { type: "string", enum: ["png", "jpeg", "webp"], description: "Image format (default: png)" },
        quality: { type: "number", description: "Compression quality (1-100) for jpeg/webp" },
        viewport: {
          type: "object",
          properties: {
            width: { type: "number" },
            height: { type: "number" },
          },
        },
        waitUntil: { type: "string", enum: ["domcontentloaded", "load", "networkidle0", "networkidle2"] },
        waitForSelector: { type: "string" },
        timeoutMs: { type: "number" },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description:
      "Capture multiple representations of a public page in a single Cloudflare Browser Run load (default: markdown + accessibilityTree; optionally include screenshot and/or content HTML).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http:// or https:// URL to snapshot" },
        formats: {
          type: "array",
          items: { type: "string", enum: ["markdown", "accessibilityTree", "content", "screenshot"] },
          description: "Page formats to capture (default: ['markdown', 'accessibilityTree'])",
        },
        path: { type: "string", description: "Optional repository path to save the screenshot when 'screenshot' format is included" },
        engine: { type: "string", enum: ["kitesurf", "chromium"], description: "Browser Run engine (default: the agent's browser.engine, else kitesurf); leave out on an agent with its own (cdp) browser" },
        fullPage: { type: "boolean" },
        format: { type: "string", enum: ["png", "jpeg", "webp"] },
        viewport: {
          type: "object",
          properties: {
            width: { type: "number" },
            height: { type: "number" },
          },
        },
        waitUntil: { type: "string", enum: ["domcontentloaded", "load", "networkidle0", "networkidle2"] },
        waitForSelector: { type: "string" },
        maxChars: { type: "number" },
        timeoutMs: { type: "number" },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_extract",
    description:
      "Extract structured data from a rendered page via Cloudflare Browser Run: CSS selector scraping ('scrape'), page hyperlinks ('links'), semantic ARIA tree ('accessibilityTree'), or rendered HTML ('content').",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http:// or https:// URL to inspect" },
        mode: {
          type: "string",
          enum: ["scrape", "links", "content", "accessibilityTree"],
          description: "Extraction mode (defaults to 'scrape' if selectors are given, otherwise 'links')",
        },
        selectors: {
          type: "array",
          items: { type: "string" },
          description: "CSS selectors to scrape when mode='scrape'",
        },
        visibleLinksOnly: { type: "boolean", description: "For mode='links': only return visible links" },
        excludeExternalLinks: { type: "boolean", description: "For mode='links': exclude external domains" },
        root: { type: "string", description: "For mode='accessibilityTree': CSS selector scoping the ARIA subtree" },
        interestingOnly: { type: "boolean", description: "For mode='accessibilityTree': prune non-semantic nodes" },
        engine: { type: "string", enum: ["kitesurf", "chromium"], description: "Browser Run engine (default: the agent's browser.engine, else kitesurf); leave out on an agent with its own (cdp) browser" },
        waitUntil: { type: "string", enum: ["domcontentloaded", "load", "networkidle0", "networkidle2"] },
        waitForSelector: { type: "string" },
        maxChars: { type: "number" },
        timeoutMs: { type: "number" },
      },
      required: ["url"],
    },
  },
];

export interface ExecuteBrowserToolOptions extends BrowserCallOptions {
  saveScreenshot?: (input: {
    path: string;
    contentType: "image/png" | "image/jpeg" | "image/webp";
    base64: string;
    url: string;
  }) => Promise<string>;
}

const readViewport = Schema.decodeUnknownOption(Schema.Struct({ width: Schema.Number, height: Schema.Number }));

function booleanArg(value: unknown): boolean | undefined {
  return value === undefined ? undefined : Boolean(value);
}

async function saveToolScreenshot(
  path: string | undefined,
  url: string,
  { contentType, base64 }: NonNullable<BrowserSnapshotResult["screenshot"]>,
  opts?: ExecuteBrowserToolOptions,
): Promise<string | undefined> {
  if (path?.trim() && opts?.saveScreenshot) return opts.saveScreenshot({ path, url, contentType, base64 });
}

function toolImageResult(text: string, image: NonNullable<BrowserSnapshotResult["screenshot"]>) {
  return {
    content: [
      { type: "text", text },
      { type: "image", mimeType: image.contentType, data: image.base64 },
    ],
  };
}

export function assertScreenshotPathExtension(
  path: string,
  contentType: "image/png" | "image/jpeg" | "image/webp",
): void {
  const expectedExt =
    contentType === "image/png"
      ? /\.png$/i
      : contentType === "image/jpeg"
        ? /\.jpe?g$/i
        : /\.webp$/i;
  if (!expectedExt.test(path)) {
    const label = contentType === "image/png" ? ".png" : contentType === "image/jpeg" ? ".jpg/.jpeg" : ".webp";
    throw new Error(`Choose a ${label} output path for ${contentType} screenshots`);
  }
}

export async function executeBrowserTool(
  env: BrowserEnv,
  toolName: BrowserToolName,
  args: Record<string, unknown>,
  opts?: ExecuteBrowserToolOptions,
): Promise<unknown> {
  const common = {
    url: String(args.url ?? ""),
    // Keep unknown string engines for the provider to reject with its own error.
    engine: textArg(args.engine) as BrowserEngine | undefined,
    waitUntil: Option.getOrUndefined(readWaitUntil(args.waitUntil)),
    waitForSelector: textArg(args.waitForSelector),
    viewport: Option.getOrUndefined(readViewport(args.viewport)),
    timeoutMs: numberArg(args.timeoutMs),
  };
  const maxChars = numberArg(args.maxChars);
  if (toolName === "browser_markdown") return browserMarkdown(env, { ...common, maxChars }, opts);

  const path = textArg(args.path);
  const imageOptions = { fullPage: booleanArg(args.fullPage), format: Option.getOrUndefined(readImageFormat(args.format)) };
  if (toolName === "browser_screenshot") {
    const { base64, browserMsUsed, ...shot } = await browserScreenshot(env, {
      ...common,
      ...imageOptions,
      selector: textArg(args.selector),
      quality: numberArg(args.quality),
    }, opts);

    const image = { ...shot, base64 };
    const savedPath = await saveToolScreenshot(path, shot.url, image, opts);
    const summary = [
      `Captured ${shot.width}×${shot.height} ${shot.contentType} screenshot of ${shot.url} via ${shot.provider === "cdp" ? "the account's CDP browser" : `Browser Run ${shot.engine}`}`,
      savedPath ? `saved to ${savedPath}` : undefined,
      browserMsUsed !== undefined ? `(${browserMsUsed} ms of browser time)` : undefined,
    ].filter(Boolean).join(" ");

    if (base64.length <= FILE_LIMITS.requestImageBase64Bytes) return toolImageResult(summary, image);
    return {
      ...shot,
      ...(savedPath ? { path: savedPath } : {}),
      ...usageFields(browserMsUsed),
      note: "Screenshot exceeded the inline model image byte budget; inspect the saved repository file or capture a smaller viewport.",
    };
  }

  if (toolName === "browser_snapshot") {
    // Non-string entries are ignored here. Unrecognized strings still count as a requested format.
    const formats = Array.isArray(args.formats) ? args.formats.filter(isString) as BrowserRunSnapshotFormat[] : undefined;
    const snap = await browserSnapshot(env, { ...common, ...imageOptions, formats, maxChars }, opts);
    if (!snap.screenshot) return snap;

    const { screenshot, ...rest } = snap;
    const savedPath = await saveToolScreenshot(path, snap.url, screenshot, opts);
    const { base64, ...imageInfo } = screenshot;
    const outputImage = { ...imageInfo, ...(savedPath ? { path: savedPath } : {}) };
    if (base64.length <= FILE_LIMITS.requestImageBase64Bytes) {
      return toolImageResult(JSON.stringify({ ...rest, screenshot: outputImage }), screenshot);
    }
    return { ...rest, screenshot: { ...outputImage, note: "Screenshot exceeded the inline model image byte budget." } };
  }

  return browserExtract(env, {
    ...common,
    mode: textArg(args.mode) as BrowserExtractMode | undefined,
    selectors: Array.isArray(args.selectors) ? args.selectors.filter(isString) : undefined,
    visibleLinksOnly: booleanArg(args.visibleLinksOnly),
    excludeExternalLinks: booleanArg(args.excludeExternalLinks),
    root: textArg(args.root),
    interestingOnly: booleanArg(args.interestingOnly),
    maxChars,
  }, opts);
}
