import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { assertSafeBrowserUrl } from "../browser.ts";
import { CamelFsClient, normalizeRepoPath } from "../camelfs.ts";
import { EGRESS_DEADLINES, withDeadline } from "../lib/egress.ts";
import { readResponseTextBounded } from "../lib/exec-output.ts";
import {
  fetchWithoutRedirects,
  fetchWithValidatedRedirects,
  type Fetcher,
} from "../lib/no-redirect.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../lib/webhook-url.ts";
import { openToolHeaders, type ToolHeaderSealEnv } from "../lib/tool-header-seal.ts";
import { assertUrlHostAllowed, type NetworkPolicy } from "../lib/network-policy.ts";
import { CHARS_PER_TOKEN, domainRefusal, urlNotAllowed, type WebToolsPolicy } from "../lib/web-tool-policy.ts";
import { assertWorkspaceWritable } from "../lib/workspace-access.ts";
import { ApiError, type AgentConfig, type CustomToolSpec, type Env } from "../types.ts";
import { scrapePage, type ScrapeCredential } from "./web-scrape.ts";

const MAX_WEB_FETCH_REDIRECTS = 5;
const UTF8_DECODER = new TextDecoder("utf-8");

/**
 * Reads at most `maxBytes` from a response body without throwing `ResponseTooLargeError`,
 * cancelling the upstream stream immediately once the byte cap is reached so memory stays
 * strictly O(maxBytes) bounded while normal web pages truncate cleanly.
 */
async function readResponseTextPrefix(res: Response, maxBytes: number): Promise<string> {
  if (!res.body || maxBytes <= 0) {
    await res.body?.cancel().catch(() => {});
    return "";
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.byteLength === remaining ? value : value.subarray(0, remaining));
        total = maxBytes;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return UTF8_DECODER.decode(joined);
}

export async function executeWebFetch(
  args: { url: string; maxChars?: number },
  opts?: { signal?: AbortSignal; fetcher?: Fetcher; credential?: ScrapeCredential; network?: NetworkPolicy; webTools?: WebToolsPolicy["fetch"] },
): Promise<{ url: string; status: number; contentType: string; body: string }> {
  const requested =
    typeof args.maxChars === "number" && Number.isFinite(args.maxChars) && args.maxChars > 0
      ? Math.min(Math.floor(args.maxChars), 512_000)
      : 16_000;
  // `maxContentTokens` caps what a call returns, whatever the model asks for (by characters: CHARS_PER_TOKEN each).
  const cap = opts?.webTools?.maxContentTokens;
  const maxChars = cap !== undefined ? Math.min(requested, cap * CHARS_PER_TOKEN) : requested;
  const maxBytes = Math.min(maxChars * 4, EGRESS_DEADLINES.webFetchMaxBytes);
  const fetcher: Fetcher = opts?.fetcher ?? fetch;
  const signal = withDeadline(EGRESS_DEADLINES.webFetchMs, opts?.signal);
  const network = opts?.network;
  const rules = opts?.webTools;
  // Every hop is checked, so a redirect cannot leave the agent's allowed hosts or the tool's domain lists.
  const validate = network || rules
    ? (raw: string) => {
        const url = assertSafeBrowserUrl(raw);
        if (network) assertUrlHostAllowed(url, network);
        const refused = domainRefusal(rules, url);
        if (refused) throw urlNotAllowed(refused);
        return url;
      }
    : assertSafeBrowserUrl;
  // Scrapers follow redirects themselves. When policy needs per-hop checks only the direct path can enforce it.
  if (opts?.credential && !network && !rules?.allowedDomains && !rules?.blockedDomains) {
    const page = await scrapePage(validate(args.url).href, opts.credential, fetcher, signal);
    if (page) return { ...page, body: page.body.slice(0, maxChars) };
  }
  const { response, finalUrl } = await fetchWithValidatedRedirects(
    fetcher,
    args.url,
    validate,
    {
      headers: { "User-Agent": "CamelRun-Worker/2.0" },
      signal,
    },
    MAX_WEB_FETCH_REDIRECTS,
  );
  const text = await readResponseTextPrefix(response, maxBytes);
  return {
    url: finalUrl,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "text/plain",
    body: text.slice(0, maxChars),
  };
}

export interface WebhookToolCallOptions {
  env: WebhookUrlEnv & ToolHeaderSealEnv;
  /** The agent's tenant, which sealed header values are bound to. Needed only when the spec has sealed values. */
  tenantId?: string;
  agentId: string;
  runId: string;
  signal?: AbortSignal;
  fetcher?: Fetcher;
}

/** The call every webhook tool makes: SSRF-checked URL, no redirects, a deadline, a bounded body. Returns the status and body. */
export async function callWebhookTool(
  spec: CustomToolSpec,
  payload: Record<string, unknown>,
  opts: WebhookToolCallOptions,
): Promise<{ status: number; ok: boolean; text: string }> {
  const safeUrl = assertSafeWebhookUrl(spec.url, opts.env).toString();
  const fetcher: Fetcher = opts.fetcher ?? fetch;
  // Sealed header values (V2-L16) are opened for this request only.
  const headers = await openToolHeaders(opts.env, opts.tenantId ?? "", { kind: "tool", name: spec.name }, spec.headers);
  const res = await fetchWithoutRedirects(fetcher, safeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CamelRun-Agent": opts.agentId,
      "X-CamelRun-Run": opts.runId,
      ...(headers ?? {}),
    },
    body: JSON.stringify(payload),
    signal: withDeadline(EGRESS_DEADLINES.webhookMs, opts.signal),
  });
  const text = await readResponseTextBounded(res, EGRESS_DEADLINES.toolWebhookBytes);
  return { status: res.status, ok: res.ok, text };
}

export async function executeWebhookTool(
  spec: CustomToolSpec,
  payload: {
    callId: string;
    agentId: string;
    runId: string;
    name: string;
    args: unknown;
    /** A channel turn's origin: the channel, conversation and sender (with `verified`). */
    origin?: Record<string, unknown>;
  },
  opts: WebhookToolCallOptions,
): Promise<unknown> {
  const res = await callWebhookTool(spec, payload, opts);
  if (!res.ok) {
    throw new Error(`Webhook tool '${spec.name}' returned HTTP ${res.status}: ${res.text}`);
  }
  try {
    return JSON.parse(res.text);
  } catch {
    return res.text;
  }
}

export interface CodemodeFsGlobalsOptions {
  env: Env;
  getConfig: () => AgentConfig;
  ensureAgentRepository: () => Promise<{ repoId: string; lineage: string; branch: string }>;
  onFilesChanged: (files: string[]) => void;
  onRepoCommit: (tenantId: string, repoId: string, commit: string) => Promise<void>;
}

export function createCodemodeFsGlobals(opts: CodemodeFsGlobalsOptions): CodemodeGlobal[] {
  const assertFilesEnabled = (): AgentConfig => {
    const cfg = opts.getConfig();
    if (!(cfg.builtins ?? []).includes("files")) {
      throw new ApiError(403, "tool_not_enabled", "File access requires the 'files' builtin");
    }
    return cfg;
  };
  return [
    {
      name: "fs.readFile",
      spread: true,
      async execute(rawArgs) {
        const cfg = assertFilesEnabled();
        const tuple = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        const filePath = normalizeRepoPath(String(tuple[0] ?? ""));
        const { lineage, branch } = await opts.ensureAgentRepository();
        const cfs = new CamelFsClient(opts.env, cfg.tenantId);
        const res = await cfs.read(lineage, { at: branch, path: filePath });
        return res.content ?? res.base64 ?? "";
      },
    },
    {
      name: "fs.writeFile",
      spread: true,
      async execute(rawArgs) {
        const cfg = assertFilesEnabled();
        const tuple = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        const filePath = normalizeRepoPath(String(tuple[0] ?? ""));
        const content = String(tuple[1] ?? "");
        // The lineage refuses it too (every write by this agent is checked there); this names the path first.
        assertWorkspaceWritable(cfg.workspace, { puts: [{ path: filePath }] });
        const { repoId, lineage, branch } = await opts.ensureAgentRepository();
        const cfs = new CamelFsClient(opts.env, cfg.tenantId);
        const out = await cfs.write(lineage, {
          ref: branch,
          holder: cfg.id,
          author: `agent:${cfg.id}`,
          message: `codemode write ${filePath}`,
          puts: [{ path: filePath, content, mode: 0o644 }],
        });
        opts.onFilesChanged(out.changed);
        await opts.onRepoCommit(cfg.tenantId, repoId, out.commit);
        return JSON.parse(JSON.stringify(out));
      },
    },
    {
      name: "fs.readdir",
      spread: true,
      async execute(rawArgs) {
        const cfg = assertFilesEnabled();
        const tuple = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        const dirPath = String(tuple[0] ?? "");
        const { lineage, branch } = await opts.ensureAgentRepository();
        const cfs = new CamelFsClient(opts.env, cfg.tenantId);
        const out = await cfs.ls(lineage, { at: branch, path: dirPath, recursive: false });
        return JSON.parse(JSON.stringify(out.entries));
      },
    },
  ];
}
