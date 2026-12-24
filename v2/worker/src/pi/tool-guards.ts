import { builtinAllowed } from "../lib/agent-policy.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { guestFetch, binaryHint, CHUNK, VM_HEAP, FETCH_BYTES } from "../../../codemode-sandbox/src/guest.ts";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { CamelFsClient } from "../camelfs.ts";
import { Buffer } from "node:buffer";
import { tmpScratch, isTempScratchPath, resolveCamelEnvPath, type TmpScratchEntry } from "./camelfs-env.ts";
import { normalizeRelPath } from "../camelfs/objects.ts";
import { createFileWriter } from "./write-repo.ts";
import { readCapped } from "../lib/reliable.ts";
import { imageHeader } from "../lib/image-header.ts";
import { EGRESS_DEADLINES, withDeadline, readResponseBytesBounded } from "../lib/egress.ts";
import { readResponseTextBounded } from "../lib/exec-output.ts";
import {
  fetchWithoutRedirects,
  fetchWithValidatedRedirects,
  type Fetcher,
} from "../lib/no-redirect.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../lib/webhook-url.ts";
import { openToolHeaders, type ToolHeaderSealEnv } from "../lib/tool-header-seal.ts";
import { CHARS_PER_TOKEN } from "../lib/web-tool-policy.ts";
import { assertWorkspaceWritable } from "../lib/workspace-access.ts";
import { ApiError, type AgentConfig, type CustomToolSpec, type Env } from "../types.ts";
import { fetchMarkdown, restricted, validator, type WebOptions } from "./web/registry.ts";

export const WEB_FETCH_LIMITS = { defaultChars: 16_000, maxChars: 512_000, redirects: 5 } as const;

function directGet(url: string, opts: WebOptions, signal: AbortSignal) {
  return fetchWithValidatedRedirects(opts.fetcher ?? fetch, url, validator(opts), {
    headers: { "User-Agent": "CamelRun-Worker/2.0" }, signal,
  }, WEB_FETCH_LIMITS.redirects);
}

export async function codemodeFetch(url: string, opts: WebOptions, sink?: (chunk: Uint8Array) => void) {
  const signal = withDeadline(opts.timeoutMs ?? EGRESS_DEADLINES.webFetchMs, opts.signal);
  const { response, finalUrl } = await directGet(url, opts, signal);
  const bytes = await readResponseBytesBounded(response, FETCH_BYTES, signal, sink);
  const headers = [...response.headers];
  const { status, statusText } = response;
  const hint = (status === 403 || status === 429) && opts.scrapeTools?.length
    ? `HTTP ${status} on raw ${guestFetch}; for web pages use ${opts.scrapeTools.map(t => "tools." + t).join(", ")}.` : undefined;
  if (hint) headers.push(["x-camelrun-hint", hint]);
  return { url: finalUrl, status, statusText: hint ? (statusText ? `${statusText} (${hint})` : hint) : statusText,
    headers, bytes, ...(hint ? { hint } : {}) };
}

export async function executeWebFetch(
  args: { url: string; maxChars?: number },
  opts: WebOptions = {},
) {
  const requested =
    typeof args.maxChars === "number" && Number.isFinite(args.maxChars) && args.maxChars > 0
      ? Math.min(Math.floor(args.maxChars), WEB_FETCH_LIMITS.maxChars)
      : WEB_FETCH_LIMITS.defaultChars;
  // `maxContentTokens` caps what a call returns, whatever the model asks for (by characters: CHARS_PER_TOKEN each).
  const cap = opts?.webTools?.maxContentTokens;
  const maxChars = cap !== undefined ? Math.min(requested, cap * CHARS_PER_TOKEN) : requested;
  const maxBytes = Math.min(maxChars * 4, EGRESS_DEADLINES.webFetchMaxBytes);
  const signal = withDeadline(EGRESS_DEADLINES.webFetchMs, opts?.signal);
  const url = validator(opts)(args.url).href;
  const rendered = await fetchMarkdown(url, { ...opts, signal }).catch(() => {
    signal.throwIfAborted();
    return null; // A direct GET is free even if the paid request was accepted.
  });
  if (rendered) {
    const { provider, sources, usage, ...page } = rendered;
    const truncated = page.body.length > maxChars;
    page.body = page.body.slice(0, maxChars);
    return { ...page, pages: [page], provider, sources, usage, truncated };
  }
  const { response, finalUrl } = await directGet(url, opts, signal);
  const contentType = response.headers.get("content-type") ?? "text/plain";
  const binary = !/^(?:text\/|[^;]+[+/](?:json|xml|javascript|x-www-form-urlencoded|yaml|(?:x-)?ndjson)\b)/i.test(contentType);
  let body = "", truncated = false;
  if (binary) {
    await response.body?.cancel().catch(() => {});
    body = binaryHint;
  } else {
    const read = await readCapped(response.body, maxBytes, signal, "prefix");
    signal.throwIfAborted();
    body = new TextDecoder().decode(read.bytes);
    truncated = !!read.truncated || body.length > maxChars;
  }
  const page = { url: finalUrl, status: response.status, contentType, body: body.slice(0, maxChars) };
  return { ...page, provider: "direct", pages: [page], sources: [finalUrl], usage: {}, truncated,
    ...(binary ? { note: body } : restricted(opts) ? { note: "Direct fetch checks policy at each redirect." } : {}) };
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
  ensureLineage?: () => Promise<{ lineage: string; branch: string }>;
  writeFile?: ReturnType<typeof createFileWriter>;
  tmpEntries?: Map<string, TmpScratchEntry>;
  hasLiveVmSession?: () => boolean;
  env: Env;
  getConfig: () => AgentConfig;
  ensureAgentRepository: () => Promise<{ repoId: string; lineage: string; branch: string }>;
  onFilesChanged: (files: string[]) => void;
  onRepoCommit: (tenantId: string, repoId: string, commit: string) => Promise<void>;
}

export function createCodemodeFsGlobals(opts: CodemodeFsGlobalsOptions): CodemodeGlobal[] {
  // Match the execution environment's /bot alias for all repository operations.
  const repoPath = (raw: string) => normalizeRelPath(raw.trim().replace(/^\/bot(?=\/|$)/, "/workspace"), true);
  const writeFile = opts.writeFile ?? createFileWriter();
  const entries = opts.tmpEntries ?? new Map<string, TmpScratchEntry>();
  const scratch = tmpScratch(entries, opts.ensureLineage ?? opts.ensureAgentRepository, opts.hasLiveVmSession);
  const assertFilesEnabled = (tool: "read" | "write" | "list_files"): AgentConfig => {
    const cfg = opts.getConfig();
    if (!(cfg.builtins ?? []).includes("files")) {
      throw new ApiError(403, "tool_not_enabled", "File access requires the 'files' builtin");
    }
    if (!builtinAllowed(cfg, tool)) throw new ApiError(403, "tool_not_enabled", tool + " is disabled by builtinTools");
    if (approvalListMatches(cfg.approvalRequired, tool)) {
      const usage = tool === "write" ? "tools.write({path, content}) with text" : `tools.${tool}({path})`;
      throw new Error(`Approval required. Use ${usage} to request approval.`);
    }
    return cfg;
  };
  // Scope partial uploads to one script. A missing prefix must never commit a partial file.
  const uploads = new Map<string, string>();
  let staged = 0;
  return [
    {
      name: "__part",
      async execute(args) {
        assertFilesEnabled("write");
        const { id: prior, data } = args as { id?: string; data: string };
        const id = prior ?? crypto.randomUUID();
        const prefix = prior === undefined ? "" : uploads.get(prior);
        if (prefix === undefined) throw new Error("Upload expired");
        if (typeof id !== "string" || typeof data !== "string" || data.length !== CHUNK * 4 / 3 || /[^A-Za-z0-9+/]/.test(data) || staged + CHUNK > VM_HEAP) {
          throw new Error("Invalid upload or script memory exceeded");
        }
        uploads.set(id, prefix + data);
        staged += CHUNK;
        return id;
      },
    },
    {
      name: "fs.readFile",
      spread: true,
      async execute(rawArgs) {
        const cfg = assertFilesEnabled("read");
        const tuple = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        const raw = String(tuple[0] ?? "");
        const canonical = resolveCamelEnvPath(raw);
        const cfs = new CamelFsClient(opts.env, cfg.tenantId);
        if (isTempScratchPath(canonical)) {
          const { bytes } = await scratch.read(cfs, canonical);
          const header = tuple[1] === "image" && imageHeader(Buffer.from(bytes));
          if (header) return "data:" + header.mimeType + ";base64," + Buffer.from(bytes).toString("base64");
          try {
            if (!bytes.includes(0)) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          } catch { /* binary */ }
          return Buffer.from(bytes).toString("base64");
        }
        const filePath = repoPath(raw);
        const { lineage, branch } = await opts.ensureAgentRepository();
        const res = await cfs.read(lineage, { at: branch, path: filePath });
        if (tuple[1] === "image" && res.base64) {
          const header = imageHeader(Buffer.from(res.base64, "base64"));
          if (header) return "data:" + header.mimeType + ";base64," + res.base64;
        }
        return res.content ?? res.base64 ?? "";
      },
    },
    {
      name: "fs.writeFile",
      spread: true,
      async execute(rawArgs) {
        const cfg = assertFilesEnabled("write");
        const tuple = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        const raw = String(tuple[0] ?? "");
        const canonical = resolveCamelEnvPath(raw);
        const value = tuple[1];
        const prefix = value?.id === undefined ? "" : uploads.get(value.id);
        if (prefix === undefined) throw new Error("Upload expired");
        uploads.delete(value?.id);
        staged -= prefix.length * 3 / 4;
        if ((value?.id !== undefined || value?.base64 !== undefined) &&
            (typeof value.base64 !== "string" || value.base64.length > CHUNK * 4 / 3 ||
             Buffer.from(value.base64, "base64").toString("base64") !== value.base64)) {
          throw new Error("Invalid final upload chunk");
        }
        const data = value instanceof Uint8Array || value instanceof ArrayBuffer
          ? { base64: Buffer.from(new Uint8Array(value)).toString("base64") }
          : typeof value?.base64 === "string" ? { base64: prefix + value.base64 } : { content: String(value ?? "") };
        if (isTempScratchPath(canonical)) {
          const bytes = data.base64 !== undefined ? Buffer.from(data.base64, "base64") : new TextEncoder().encode(data.content);
          await scratch.write(new CamelFsClient(opts.env, cfg.tenantId), canonical, bytes);
          return { commit: "", tree: "", changed: [canonical], totalBytes: bytes.byteLength };
        }
        const filePath = repoPath(raw);
        // The lineage refuses it too (every write by this agent is checked there); this names the path first.
        assertWorkspaceWritable(cfg.workspace, { puts: [{ path: filePath }] });
        const { repoId, lineage, branch } = await opts.ensureAgentRepository();
        const cfs = new CamelFsClient(opts.env, cfg.tenantId);
        const out = await writeFile({
          cfs, repoId, lineage, branch, agentId: cfg.id, onFilesChanged: opts.onFilesChanged,
          onRepoCommit: (id, commit) => opts.onRepoCommit(cfg.tenantId, id, commit),
        }, [filePath], () => ({ puts: [{ path: filePath, ...data, mode: 0o644 }], message: `codemode write ${filePath}` }));
        return JSON.parse(JSON.stringify(out));
      },
    },
    ...["fs.stat", "fs.mkdir", "fs.unlink", "fs.rm"].map((name): CodemodeGlobal => ({
      name,
      spread: true,
      async execute(rawArgs) {
        const stat = name === "fs.stat";
        const mkdir = name === "fs.mkdir";
        const cfg = assertFilesEnabled(stat ? "read" : "write");
        const [raw, options] = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        if (typeof raw !== "string" || !raw.trim()) throw new Error("path is required");
        const canonical = resolveCamelEnvPath(raw);
        const tmp = isTempScratchPath(canonical);
        const path = tmp ? canonical : repoPath(raw);
        if (!tmp && !stat) assertWorkspaceWritable(cfg.workspace, mkdir ? { puts: [{ path }] } : { deletes: [path] });
        const cfs = new CamelFsClient(opts.env, cfg.tenantId);
        const repo = tmp ? undefined : await opts.ensureAgentRepository();
        const root = tmp ? "/tmp" : "";
        // A parent listing includes implicit directories and sizes without reading file contents.
        async function lookup(target: string) {
          if (target === root) return { type: "dir", size: 0 };
          const parent = target.slice(0, Math.max(0, target.lastIndexOf("/")));
          const listing = repo ? await cfs.ls(repo.lineage, { at: repo.branch, path: parent, recursive: false })
            : await scratch.ls(cfs, parent, false);
          const entry = listing.entries.find(e => e.path === target);
          if (!entry) return;
          const mtimeMs = tmp ? entries.get(target)?.mtimeMs : undefined;
          return { type: entry.type, size: entry.size, ...(mtimeMs === undefined ? {} : { mtimeMs }) };
        }
        if (mkdir) {
          let dir = root;
          for (const part of path.slice(root.length).split("/").filter(Boolean)) {
            dir = dir ? dir + "/" + part : part;
            const entry = await lookup(dir);
            if (!entry) break;
            if (entry.type !== "dir") throw new Error(`Not a directory: ${dir}`);
          }
          // Repo directories appear with their first file. Scratch also tracks empty directories.
          if (tmp) scratch.ensureTmpParentDirs(path, true);
          return;
        }
        const entry = await lookup(path);
        if (!entry) {
          if (!stat && options?.force) return;
          throw new Error(`Path '${raw}' not found`);
        }
        if (stat) return entry;
        if (entry.type === "dir") throw new Error(`'${raw}' is a directory`);
        if (!repo) {
          if (!await scratch.remove(cfs, path) && !options?.force) throw new Error(`Path '${raw}' not found`);
          return;
        }
        await writeFile({
          cfs, ...repo, agentId: cfg.id, onFilesChanged: opts.onFilesChanged,
          onRepoCommit: (id, commit) => opts.onRepoCommit(cfg.tenantId, id, commit),
        }, [path], () => ({ deletes: [path], message: `codemode unlink ${path}` }));
      },
    })),
    ...["fs.readdir", "fs.list"].map((name): CodemodeGlobal => ({
      name,
      spread: true,
      async execute(rawArgs) {
        const cfg = assertFilesEnabled("list_files");
        const tuple = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        const dirPath = String(tuple[0] ?? "");
        const dir = resolveCamelEnvPath(dirPath);
        const cfs = new CamelFsClient(opts.env, cfg.tenantId);
        if (isTempScratchPath(dir)) {
          return (await scratch.ls(cfs, dir, false)).entries;
        }
        const { lineage, branch } = await opts.ensureAgentRepository();
        const out = await cfs.ls(lineage, { at: branch, path: repoPath(dirPath), recursive: false });
        return JSON.parse(JSON.stringify(out.entries));
      },
    })),
  ];
}
