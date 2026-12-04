/**
 * Compares two harness outputs. Normalises ids, timestamps, tokens and durations, then classifies each entry:
 * same, break, message-only or benign. With repeat runs of each side, entries that differ between runs of one
 * side are reported as nondeterministic instead.
 *
 *   node --experimental-strip-types difftest/diff.ts base1.json head1.json [base2.json head2.json] > report.json
 */
import { readFileSync } from "node:fs";
import type { Entry } from "./recorder.ts";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const TOKEN = /\b(cr_live_|agt_tok_|cr_oauth_|crt_|whsec_)[A-Za-z0-9._-]+/g;
// prefix_ids: agent_011abc…, sesn_01…, agt_…, run_…, tnt_…, img_…; at least 6 id chars, with a digit somewhere.
const PREFIXED = /\b([a-z][a-z0-9]{1,14})_((?=[A-Za-z0-9]*\d)[A-Za-z0-9]{6,})\b/g;
const HEXLONG = /\b[0-9a-f]{16,}\b/g;
const PORT = /127\.0\.0\.1(:|%3A)\d+/gi;
const TIME_KEY = /(^|_)(at|ms|time|date|expires|seconds)$|At$|Ms$|Time$|Date$|^exp$|^iat$|^nbf$|Seconds$|^ts$|^took|duration|latency|elapsed|^ms$|Usd$|_usd$|cost|balance|^amount$|^id$/i;
const FREE_KEYS = new Set(["request_id", "requestId", "x-request-id", "request-id", "etag", "contentHash", "content_sha256", "sha", "commit", "oid", "signature", "sig", "nonce", "pairingCode", "pairUrl", "url", "webhookUrl", "client_id", "client_secret", "token", "apiKey", "agentToken", "secret", "prefix", "keyPrefix", "data", "cursor", "nextCursor", "next_page", "page", "first_id", "last_id", "after", "before", "envKey", "lineage", "headSeq", "seq", "version_id", "etag", "location"]);

class Normaliser {
  private ids = new Map<string, string>();
  private n = 0;
  id(raw: string, prefix: string): string {
    let v = this.ids.get(raw);
    if (!v) { v = `<${prefix}#${++this.n}>`; this.ids.set(raw, v); }
    return v;
  }
  str(s: string): string {
    return s
      .replace(TOKEN, (_m, p) => `<${p}token>`)
      .replace(/\breq_[A-Za-z0-9_]+/g, "<request_id>")
      .replace(/([?&](?:state|nonce|code)=)[^&"\s]+/g, "$1<random>")
      .replace(/(?<![\d.])1[6-9]\d{11}(?!\d)/g, "<epoch-ms>")
      .replace(ISO, "<iso>")
      .replace(UUID, (m) => this.id(m.toLowerCase(), "uuid"))
      .replace(PREFIXED, (m, p) => (/^(text|input|output|max|cache|tool|user|agent|session|span|model|thread|web|server|ephemeral|list|content|stop|end|status|custom|static|mcp|file|api|auth|key|not|invalid|missing|bad|over|rate|permission|authentication|internal|unsupported|request|camelrun|v\d)$/.test(p) && !/\d/.test(m.slice(p.length + 1, p.length + 3)) ? m : this.id(m, p)))
      .replace(HEXLONG, (m) => this.id(m, "hex"))
      .replace(PORT, "127.0.0.1:<port>");
  }
  value(v: Json, key = ""): Json {
    if (typeof v === "string") {
      if (FREE_KEYS.has(key)) return v === "" ? "" : `<${key}>`;
      return this.str(v);
    }
    if (typeof v === "number") {
      if (TIME_KEY.test(key)) return "<num>";
      if (v > 1_600_000_000 && v < 2_100_000_000) return "<epoch-s>";
      if (v > 1_600_000_000_000 && v < 2_100_000_000_000) return "<epoch-ms>";
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => this.value(x, key));
    if (v && typeof v === "object") {
      const out: Record<string, Json> = {};
      for (const k of Object.keys(v)) out[this.str(k)] = this.value(v[k]!, k);
      return out;
    }
    return v;
  }
}

/** A JSON body, an event stream (its events' parsed data), or the text. */
function parseBody(text: string | undefined, ct: string | undefined): { kind: "json" | "sse" | "text" | "empty"; value: Json } {
  if (text === undefined || text === "") return { kind: "empty", value: "" };
  if (ct?.includes("event-stream") || /^(event|data|id|:)[: ]/m.test(text.slice(0, 200)) && !text.trimStart().startsWith("{")) {
    const events: Json[] = [];
    for (const block of text.split(/\n\n/)) {
      let event = "";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trim());
      }
      if (!event && !data.length) continue;
      const raw = data.join("\n");
      let parsed: Json;
      try { parsed = JSON.parse(raw) as Json; } catch { parsed = raw; }
      if (event === "ping" || (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { type?: string }).type === "ping")) continue;
      events.push({ event, data: parsed });
    }
    return { kind: "sse", value: events };
  }
  try { return { kind: "json", value: JSON.parse(text) as Json }; } catch { return { kind: "text", value: text }; }
}

interface Norm { status?: number | string; headers: Record<string, string>; kind: string; body: Json }

const HEADER_POLICY: Record<string, "value" | "presence" | "mediatype"> = {
  "content-type": "mediatype", "www-authenticate": "value", "retry-after": "presence", "request-id": "presence", "x-request-id": "presence",
  allow: "value", location: "value", "cache-control": "value", "access-control-allow-origin": "value", "access-control-allow-methods": "value",
  "access-control-allow-headers": "value", "access-control-expose-headers": "value", "mcp-session-id": "presence", "content-disposition": "value",
  "set-cookie": "presence", "openai-version": "value", "anthropic-version": "value", "x-should-retry": "value", "x-fallback-scripts": "value",
};

function normaliseEntry(e: Entry): Norm {
  const n = new Normaliser();
  if (e.kind === "sdk") {
    const r = e.res;
    if (r.ok) return { status: "ok", headers: {}, kind: "sdk-ok", body: n.value((r.value ?? null) as Json) };
    const err = r.error!;
    const headers: Record<string, string> = {};
    for (const [k, pol] of Object.entries(HEADER_POLICY)) {
      const v = err.headers?.[k];
      if (pol === "presence") headers[k] = v === undefined ? "<absent>" : "<present>";
      else if (v !== undefined) headers[k] = pol === "mediatype" ? v.split(";")[0]!.trim().toLowerCase() : n.str(v);
    }
    return { status: err.status ?? err.name, headers, kind: `sdk-error:${err.name}`, body: n.value(({ message: err.message, body: err.body ?? null }) as Json) };
  }
  const r = e.res;
  if (r.transportError) return { status: "transport", headers: {}, kind: "transport", body: r.transportError };
  const headers: Record<string, string> = {};
  for (const [k, pol] of Object.entries(HEADER_POLICY)) {
    const v = r.headers?.[k];
    if (pol === "presence") headers[k] = v === undefined ? "<absent>" : "<present>";
    else if (v !== undefined) headers[k] = pol === "mediatype" ? v.split(";")[0]!.trim().toLowerCase() : n.str(v);
  }
  const parsed = parseBody(r.body, r.headers?.["content-type"]);
  return { status: r.status, headers, kind: parsed.kind, body: n.value(parsed.value) };
}

interface Diff { path: string; base: unknown; head: unknown; what: "value" | "missing-in-head" | "added-in-head" | "type" }

function diffJson(a: Json, b: Json, path = "$", out: Diff[] = []): Diff[] {
  if (out.length > 60) return out;
  const ta = Array.isArray(a) ? "array" : a === null ? "null" : typeof a;
  const tb = Array.isArray(b) ? "array" : b === null ? "null" : typeof b;
  if (ta !== tb) { out.push({ path, base: clip(a), head: clip(b), what: "type" }); return out; }
  if (ta === "array") {
    const aa = a as Json[]; const bb = b as Json[];
    if (aa.length !== bb.length) out.push({ path: `${path}.length`, base: aa.length, head: bb.length, what: "value" });
    for (let i = 0; i < Math.min(aa.length, bb.length); i++) diffJson(aa[i]!, bb[i]!, `${path}[${i}]`, out);
    return out;
  }
  if (ta === "object") {
    const ao = a as Record<string, Json>; const bo = b as Record<string, Json>;
    for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
      if (!(k in bo)) out.push({ path: `${path}.${k}`, base: clip(ao[k]!), head: undefined, what: "missing-in-head" });
      else if (!(k in ao)) out.push({ path: `${path}.${k}`, base: undefined, head: clip(bo[k]!), what: "added-in-head" });
      else diffJson(ao[k]!, bo[k]!, `${path}.${k}`, out);
    }
    return out;
  }
  if (a !== b) out.push({ path, base: clip(a), head: clip(b), what: "value" });
  return out;
}

function clip(v: unknown): unknown {
  const s = JSON.stringify(v);
  return s && s.length > 400 ? `${s.slice(0, 400)}…` : v;
}

const MESSAGE_PATH = /(^|\.)(message|error_description|detail|hint|description|reason|statusReason|explanation)$|\.error$|^\$$|\.body\.message$|\.text$/;
const CODE_PATH = /(^|\.)(code|type|error\.type|error\.code|param|status)$/;

function classify(e: Entry, base: Norm, head: Norm): { cls: "same" | "break" | "message-only" | "benign"; reasons: string[]; diffs: Diff[] } {
  const reasons: string[] = [];
  let worst: "same" | "benign" | "message-only" | "break" = "same";
  const bump = (c: typeof worst, why: string) => {
    reasons.push(why);
    const rank = { same: 0, benign: 1, "message-only": 2, break: 3 } as const;
    if (rank[c] > rank[worst]) worst = c;
  };
  if (base.status !== head.status) bump("break", `status ${base.status} -> ${head.status}`);
  for (const k of new Set([...Object.keys(base.headers), ...Object.keys(head.headers)])) {
    if (base.headers[k] !== head.headers[k]) {
      const pol = HEADER_POLICY[k];
      const facade = /^(anthropic|openai)/.test(e.group);
      const important = k === "content-type" || k === "www-authenticate" || k === "allow" || k === "location" || (facade && (k === "request-id" || k === "x-request-id" || k === "retry-after")) || k === "retry-after";
      bump(important ? "break" : "benign", `header ${k}: ${base.headers[k] ?? "<absent>"} -> ${head.headers[k] ?? "<absent>"}${pol ? "" : ""}`);
    }
  }
  if (base.kind !== head.kind) bump("break", `body kind ${base.kind} -> ${head.kind}`);
  const diffs = diffJson(base.body, head.body);
  for (const d of diffs) {
    if (d.what === "missing-in-head" || d.what === "added-in-head" || d.what === "type") bump("break", `${d.what} ${d.path}`);
    else if (CODE_PATH.test(d.path)) bump("break", `value ${d.path}: ${JSON.stringify(d.base)} -> ${JSON.stringify(d.head)}`);
    else if (MESSAGE_PATH.test(d.path) || (base.kind === "text" && head.kind === "text")) bump("message-only", `message ${d.path}`);
    else bump("break", `value ${d.path}: ${JSON.stringify(d.base)} -> ${JSON.stringify(d.head)}`);
  }
  return { cls: worst, reasons, diffs };
}

function load(path: string): Map<string, Entry> {
  const data = JSON.parse(readFileSync(path, "utf8")) as { entries: Entry[]; fatal?: string };
  if (data.fatal) console.error(`${path}: corpus aborted: ${data.fatal.split("\n")[0]}`);
  // Entry ids that name a made id (a query on agent_id=…) are matched by shape.
  return new Map(data.entries.map((e) => [e.id.replace(/=([a-z]+_[A-Za-z0-9]{6,})$/, "=<id>"), e]));
}

const [b1, h1, b2, h2] = process.argv.slice(2);
if (!b1 || !h1) throw new Error("usage: diff.ts base.json head.json [base2.json head2.json]");
const base = load(b1);
const head = load(h1);
const base2 = b2 ? load(b2) : undefined;
const head2 = h2 ? load(h2) : undefined;
const same = (a: Norm, b: Norm) => JSON.stringify(a) === JSON.stringify(b);

const results: Array<Record<string, unknown>> = [];
const counts: Record<string, number> = {};
const groups: Record<string, Record<string, number>> = {};
for (const [id, eb] of base) {
  const eh = head.get(id);
  let cls: string;
  let detail: Record<string, unknown> = {};
  if (!eh) { cls = "missing-in-head-run"; }
  else {
    const nb = normaliseEntry(eb);
    const nh = normaliseEntry(eh);
    const c = classify(eb, nb, nh);
    cls = c.cls;
    if (cls !== "same") {
      const flakyBase = base2?.get(id) && !same(nb, normaliseEntry(base2.get(id)!));
      const flakyHead = head2?.get(id) && !same(nh, normaliseEntry(head2.get(id)!));
      // Differs between two runs of one side: timing, not the change (unless the other side is stable and different in status).
      if (flakyBase || flakyHead) detail.nondeterministic = { base: Boolean(flakyBase), head: Boolean(flakyHead) };
      // Nondeterministic only when every path that differs between the sides also differs between two runs of a side.
      const key = (d: Diff) => d.path.replace(/\[\d+\]/g, "[]").replace(/\.length$/, "");
      const noise = new Set<string>([
        ...(flakyBase ? diffJson(nb.body, normaliseEntry(base2!.get(id)!).body).map(key) : []),
        ...(flakyHead ? diffJson(nh.body, normaliseEntry(head2!.get(id)!).body).map(key) : []),
      ]);
      const unexplained = c.diffs.map(key).filter((k) => ![...noise].some((n) => k === n || k.startsWith(`${n}.`) || k.startsWith(`${n}[`) || n.startsWith(`${k}.`) || n.startsWith(`${k}[`)));
      const hdrSame = JSON.stringify(nb.headers) === JSON.stringify(nh.headers);
      if ((flakyBase || flakyHead) && nb.status === nh.status && nb.kind === nh.kind && hdrSame && unexplained.length === 0) cls = "nondeterministic";
      else if (flakyBase || flakyHead) detail.unexplained = unexplained.slice(0, 10);
      detail = { ...detail, reasons: c.reasons.slice(0, 20), diffs: c.diffs.slice(0, 20), req: eb.req, base: summarize(eb, nb), head: summarize(eh, nh) };
    }
  }
  counts[cls] = (counts[cls] ?? 0) + 1;
  (groups[eb.group] ??= {})[cls] = ((groups[eb.group] ??= {})[cls] ?? 0) + 1;
  if (cls !== "same") results.push({ id, group: eb.group, cls, ...detail });
}
for (const id of head.keys()) if (!base.has(id)) { counts["only-in-head-run"] = (counts["only-in-head-run"] ?? 0) + 1; results.push({ id, cls: "only-in-head-run" }); }

function summarize(e: Entry, n: Norm) {
  if (e.kind === "sdk") return { status: n.status, kind: n.kind, body: clip2(n.body) };
  return { status: e.res.status ?? e.res.transportError, headers: n.headers, body: clip2(n.body) };
}
function clip2(v: unknown) {
  const s = JSON.stringify(v);
  return s && s.length > 1500 ? `${s.slice(0, 1500)}…` : v;
}

console.log(JSON.stringify({ total: base.size, counts, groups, results }, null, 1));
