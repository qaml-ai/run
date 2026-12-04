/** Request mutations: the same endpoint with bad auth, bad bodies, wrong types, extra fields, unicode and big values. */
import type { HttpSpec, Recorder } from "./recorder.ts";

export const BAD_TENANT_KEY = "cr_live_tnt_0000000000000000.aaaaaa_notarealsecretvalue";
export const UNICODE = "héllo 🐫 ‮RTL\u0000nul \ud800 ﷽ 日本語";

export interface MutateOptions {
  /** Path for variant `name` (keyed creates use a fresh key per variant). */
  path?: (variant: string) => string;
  /** Skip the body-shape variants (for GET/DELETE). */
  noBody?: boolean;
  /** Skip per-field variants. */
  noFields?: boolean;
  /** Extra auth to try (e.g. another tenant's key or an agent token). */
  altAuth?: Record<string, string>;
  /** Methods the route does not take, tried with valid auth. */
  wrongMethods?: string[];
  /** Include one oversize body (default true for bodies). */
  huge?: boolean;
  /** Headers added to every variant. */
  headers?: Record<string, string>;
}

function wrongType(v: unknown): unknown {
  if (typeof v === "string") return 12345;
  if (typeof v === "number") return "12345";
  if (typeof v === "boolean") return "true";
  if (Array.isArray(v)) return { notAn: "array" };
  if (v && typeof v === "object") return ["not", "an", "object"];
  return { unexpected: true };
}

/** Every top-level and one-level-nested field path of a JSON object. */
function fieldPaths(body: Record<string, unknown>): string[][] {
  const out: string[][] = [];
  for (const [k, v] of Object.entries(body)) {
    out.push([k]);
    if (v && typeof v === "object" && !Array.isArray(v)) for (const k2 of Object.keys(v as object)) out.push([k, k2]);
  }
  return out;
}

function setPath(obj: unknown, path: string[], fn: (old: unknown) => unknown | typeof DROP): unknown {
  const copy = structuredClone(obj) as Record<string, unknown>;
  let cur: Record<string, unknown> = copy;
  for (let i = 0; i < path.length - 1; i++) cur = cur[path[i]!] as Record<string, unknown>;
  const last = path[path.length - 1]!;
  const next = fn(cur[last]);
  if (next === DROP) delete cur[last];
  else cur[last] = next;
  return copy;
}
const DROP = Symbol("drop");

function mapStrings(v: unknown, fn: (s: string) => string): unknown {
  if (typeof v === "string") return fn(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, fn)]));
  return v;
}

/** Runs the valid request and its mutations; returns the valid one's response. */
export async function mutate(rec: Recorder, id: string, spec: HttpSpec, opts: MutateOptions = {}) {
  const p = (variant: string) => (opts.path ? opts.path(variant) : spec.path);
  const base = { ...spec, headers: { ...(spec.headers ?? {}), ...(opts.headers ?? {}) } };
  const ok = await rec.http(`${id}:ok`, { ...base, path: p("ok") });
  await rec.http(`${id}:noauth`, { ...base, path: p("noauth"), bearer: null });
  await rec.http(`${id}:badauth`, { ...base, path: p("badauth"), bearer: BAD_TENANT_KEY });
  await rec.http(`${id}:basicauth`, { ...base, path: p("basicauth"), bearer: null, headers: { ...base.headers, authorization: "Basic Zm9vOmJhcg==" } });
  await rec.http(`${id}:emptybearer`, { ...base, path: p("emptybearer"), bearer: null, headers: { ...base.headers, authorization: "Bearer " } });
  for (const [name, token] of Object.entries(opts.altAuth ?? {})) await rec.http(`${id}:auth-${name}`, { ...base, path: p(`auth-${name}`), bearer: token });
  for (const m of opts.wrongMethods ?? []) await rec.http(`${id}:method-${m}`, { ...base, method: m, path: p(`method-${m}`) });
  if (opts.noBody) return ok;
  const ct = { ...base.headers, "content-type": "application/json" };
  const rawVariants: Array<[string, string]> = [
    ["badjson", "{\"not json"],
    ["emptybody", ""],
    ["array", "[]"],
    ["null", "null"],
    ["string", "\"x\""],
    ["number", "42"],
    ["emptyobj", "{}"],
    ["trailing-garbage", `${JSON.stringify(spec.json ?? {})}xyz`],
    ["bom", `﻿${JSON.stringify(spec.json ?? {})}`],
  ];
  for (const [name, raw] of rawVariants) await rec.http(`${id}:${name}`, { ...base, json: undefined, raw, headers: ct, path: p(name) });
  if (spec.json !== undefined) {
    await rec.http(`${id}:ct-text`, { ...base, json: undefined, raw: JSON.stringify(spec.json), headers: { ...base.headers, "content-type": "text/plain" }, path: p("ct-text") });
    await rec.http(`${id}:ct-none`, { ...base, json: undefined, raw: new TextEncoder().encode(JSON.stringify(spec.json)), headers: { ...base.headers }, path: p("ct-none") });
  }
  const body = spec.json;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    await rec.http(`${id}:extra`, { ...base, json: { ...(body as object), unexpectedField: { nested: true } }, path: p("extra") });
    await rec.http(`${id}:unicode`, { ...base, json: mapStrings(body, (s) => (/^(https?:|mock\/|[a-z]+_)/.test(s) ? s : `${s}${UNICODE}`)), path: p("unicode") });
    await rec.http(`${id}:proto`, { ...base, raw: `{"__proto__":{"admin":true},${JSON.stringify(body).slice(1)}`, json: undefined, headers: ct, path: p("proto") });
    if (!opts.noFields) {
      for (const fp of fieldPaths(body as Record<string, unknown>)) {
        const f = fp.join(".");
        await rec.http(`${id}:drop:${f}`, { ...base, json: setPath(body, fp, () => DROP), path: p(`drop-${f}`) });
        await rec.http(`${id}:type:${f}`, { ...base, json: setPath(body, fp, wrongType), path: p(`type-${f}`) });
        await rec.http(`${id}:null:${f}`, { ...base, json: setPath(body, fp, () => null), path: p(`null-${f}`) });
        const old = fp.reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], body);
        if (typeof old === "string") {
          await rec.http(`${id}:emptystr:${f}`, { ...base, json: setPath(body, fp, () => ""), path: p(`emptystr-${f}`) });
          await rec.http(`${id}:long:${f}`, { ...base, json: setPath(body, fp, () => "x".repeat(70_000)), path: p(`long-${f}`) });
        }
        if (typeof old === "number") {
          for (const [n, v] of [["neg", -1], ["zero", 0], ["frac", 0.5], ["big", 1e21]] as const) await rec.http(`${id}:num-${n}:${f}`, { ...base, json: setPath(body, fp, () => v), path: p(`num-${n}-${f}`) });
        }
      }
    }
    if (opts.huge !== false) {
      await rec.http(`${id}:huge`, { ...base, json: { ...(body as object), padding: "x".repeat(2 * 1024 * 1024 + 7) }, path: p("huge") });
    }
  }
  return ok;
}

/** GET list endpoints: auth variants plus query-parameter edge values. */
export async function queryMatrix(rec: Recorder, id: string, spec: HttpSpec, params: Record<string, string[]>) {
  for (const [k, values] of Object.entries(params)) {
    for (const v of values) {
      const sep = spec.path.includes("?") ? "&" : "?";
      await rec.http(`${id}:q-${k}=${v}`, { ...spec, path: `${spec.path}${sep}${encodeURIComponent(k)}=${encodeURIComponent(v)}` });
    }
  }
}

export const LIMIT_VALUES = ["0", "1", "-1", "abc", "1.5", "1000000", "", "2"];
