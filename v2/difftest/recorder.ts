/** Sends corpus requests and records each exchange as data `diff.ts` can compare. */

export interface HttpSpec {
  method?: string;
  path: string;
  /** Bearer token, or null for no Authorization header. */
  bearer?: string | null;
  headers?: Record<string, string>;
  /** JSON-encoded as the body (with content-type application/json unless headers say otherwise). */
  json?: unknown;
  /** Sent as is. */
  raw?: string | Uint8Array;
  /** Read at most this long from an event stream (ms). */
  streamMs?: number;
}

export interface Entry {
  id: string;
  group: string;
  kind: "http" | "sdk";
  req: { method: string; path: string; auth: string; headers?: Record<string, string>; body?: string };
  res: {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
    /** SDK calls: the value, or the error's name/status/body. */
    ok?: boolean;
    value?: unknown;
    error?: { name: string; status?: number; message: string; body?: unknown; headers?: Record<string, string> };
    transportError?: string;
  };
  ms: number;
}

const KEEP_HEADERS = /^(content-type|www-authenticate|retry-after|request-id|x-request-id|allow|location|cache-control|access-control-.*|x-.*|mcp-session-id|content-disposition|set-cookie|vary|openai-.*|anthropic-.*|idempotency-key)$/;

export function pickHeaders(h: Headers | Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  const entries = h instanceof Headers ? [...h.entries()] : Object.entries(h);
  for (const [k, v] of entries) {
    const key = k.toLowerCase();
    if (KEEP_HEADERS.test(key) && key !== "x-powered-by") out[key] = String(v);
  }
  return out;
}

function authLabel(token: string | null | undefined, labels: Map<string, string>): string {
  if (token === undefined || token === null) return "none";
  return labels.get(token) ?? `literal:${token.slice(0, 24)}`;
}

const MAX_BODY = 600_000;

export class Recorder {
  entries: Entry[] = [];
  fatal: string | undefined;
  group = "misc";
  /** token -> label, so recorded requests name the credential instead of carrying it. */
  labels = new Map<string, string>();
  private seen = new Set<string>();

  readonly base: string;

  constructor(base: string) {
    this.base = base;
  }

  label(token: string, name: string): void {
    this.labels.set(token, name);
  }

  private uniq(id: string): string {
    let k = id;
    let n = 2;
    while (this.seen.has(k)) k = `${id}#${n++}`;
    this.seen.add(k);
    return k;
  }

  async http(id: string, spec: HttpSpec): Promise<{ status: number; json: any; text: string; headers: Headers }> {
    const method = spec.method ?? "GET";
    const headers = new Headers(spec.headers);
    if (spec.bearer) headers.set("authorization", `Bearer ${spec.bearer}`);
    let body: BodyInit | undefined;
    if (spec.json !== undefined) {
      body = JSON.stringify(spec.json);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    } else if (spec.raw !== undefined) {
      body = spec.raw as BodyInit;
    }
    const reqBody = typeof body === "string" ? (body.length > 2000 ? `${body.slice(0, 2000)}…(${body.length})` : body) : body ? `<bytes ${(body as Uint8Array).length}>` : undefined;
    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of headers) if (k !== "authorization" && k !== "x-api-key" && k !== "x-admin-key") reqHeaders[k] = v;
    const entry: Entry = {
      id: this.uniq(id), group: this.group, kind: "http",
      req: { method, path: spec.path, auth: authLabel(spec.bearer ?? headers.get("x-api-key") ?? (headers.get("x-admin-key") ? "admin" : null), this.labels), headers: reqHeaders, body: reqBody },
      res: {}, ms: 0,
    };
    if (headers.get("x-admin-key")) entry.req.auth = entry.req.auth === "none" ? "admin" : `${entry.req.auth}+admin`;
    const t0 = Date.now();
    let status = 0;
    let text = "";
    let resHeaders = new Headers();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30_000);
    try {
      const res = await fetch(this.base + spec.path, { method, headers, body, redirect: "manual", signal: ac.signal });
      status = res.status;
      resHeaders = res.headers;
      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("text/event-stream") && res.body) {
        text = await readStream(res.body, spec.streamMs ?? 2500);
      } else {
        text = await res.text();
      }
      entry.res = { status, headers: pickHeaders(res.headers), body: text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}…(${text.length})` : text };
    } catch (err) {
      entry.res = { transportError: String((err as Error)?.message ?? err) };
    } finally {
      clearTimeout(timer);
    }
    entry.ms = Date.now() - t0;
    this.entries.push(entry);
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status, json, text, headers: resHeaders };
  }

  async sdk<T>(id: string, describe: { method: string; path: string; auth: string }, fn: () => Promise<T>): Promise<T | undefined> {
    const entry: Entry = { id: this.uniq(id), group: this.group, kind: "sdk", req: { ...describe }, res: {}, ms: 0 };
    const t0 = Date.now();
    let value: T | undefined;
    try {
      value = await withTimeout(fn(), 30_000);
      entry.res = { ok: true, value: toPlain(value) };
    } catch (err) {
      const e = err as { name?: string; status?: number; message?: string; error?: unknown; headers?: unknown };
      let hdrs: Record<string, string> | undefined;
      try { hdrs = pickHeaders(e.headers as Headers | Record<string, string> | undefined); } catch { hdrs = undefined; }
      entry.res = { ok: false, error: { name: e?.constructor?.name ?? e?.name ?? "Error", status: e?.status, message: String(e?.message ?? err).slice(0, 4000), body: toPlain(e?.error), headers: hdrs } };
    }
    entry.ms = Date.now() - t0;
    this.entries.push(entry);
    return value;
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`timeout after ${ms} ms`)), ms); })]);
  } finally { clearTimeout(t); }
}

function toPlain(v: unknown): unknown {
  if (v === undefined) return undefined;
  try {
    const s = JSON.stringify(v);
    if (s === undefined) return String(v);
    return JSON.parse(s.length > MAX_BODY ? JSON.stringify(`${s.slice(0, MAX_BODY)}…`) : s);
  } catch { return String(v); }
}

async function readStream(stream: ReadableStream<Uint8Array>, ms: number): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let text = "";
  const end = Date.now() + ms;
  try {
    while (Date.now() < end && text.length < MAX_BODY) {
      const left = end - Date.now();
      const r = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), left))]);
      if (r === null || r.done) break;
      text += dec.decode(r.value, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return text;
}
