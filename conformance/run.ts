/**
 * Run the vendors' own SDK test cases against a local camelRun Worker and write `results.json`.
 *
 *   node --experimental-strip-types run.ts [--vendor anthropic|openai] [--only <case id substring>] [--no-write]
 *
 * Each case (`cases/<vendor>.json`, from `extract.ts`) is one SDK call with the vendor's example payload, its
 * placeholder ids replaced by live objects (`lib/vendors.ts`). A case passes when the SDK call succeeds and the
 * response decodes with the SDK's own types (`lib/typecheck.ts`). It is unsupported when it fails and `gaps.json`
 * documents why; any other failure is a fail, with its reason. Then `report.ts` writes the docs.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadVendors, type Case } from "./extract.ts";
import { ADAPTERS, describeError, DROP, FixtureError, Fixtures, type Adapter, type Json } from "./lib/vendors.ts";
import { typecheck, type TypeCase } from "./lib/typecheck.ts";
import { startLocalWorker, type LocalWorker } from "./lib/worker.ts";

const HERE = new URL(".", import.meta.url).pathname;
const STREAM_MS = 15_000;
const STREAM_MAX_EVENTS = 200;

export type Status = "pass" | "fail" | "unsupported";
export interface CaseResult {
  id: string;
  method: string;
  resource: string;
  file: string;
  test: string;
  status: Status;
  reason?: string;
  substitutions?: string[];
  /** Items (a list) or events (a stream) the type check saw; 0 means only the envelope was checked. */
  checked?: number;
}
export interface Gap {
  /**
   * camelrun: camelRun does not support it (the failure is expected). harness: this run cannot make the state the
   * call needs (an artifact a turn wrote, a subagent). vendor-rejects: the vendor's own API refuses this example (its
   * documented rules); the case passes when camelRun refuses it too, with a 4xx in the vendor's error shape.
   */
  kind: "camelrun" | "harness" | "vendor-rejects";
  reason: string;
  /** Case ids or method paths (`beta.tunnels.create`) or method prefixes ending in `.*` (`beta.tunnels.*`). */
  cases: string[];
}
export type Gaps = Record<string, Gap[]>;

function resourceOf(method: string, resources: Record<string, string>): string {
  const parent = method.split(".").slice(0, -1).join(".");
  let best = "";
  for (const prefix of Object.keys(resources)) {
    if ((parent === prefix || parent.startsWith(prefix + ".")) && prefix.length > best.length) best = prefix;
  }
  return best ? resources[best]! : parent;
}

export function gapFor(gaps: Gap[], c: Pick<Case, "id" | "method">): Gap | undefined {
  return gaps.find((g) =>
    g.cases.some((p) => p === c.id || p === c.method || (p.endsWith(".*") && c.method.startsWith(p.slice(0, -1)))),
  );
}

/** Replace placeholders with live fixtures and valid values (see lib/vendors.ts). Records what it replaced. */
async function substitute(c: Case, a: Adapter, fx: Fixtures, subs: string[]): Promise<unknown[]> {
  const argsJson = JSON.stringify(c.args);
  const fixture = async (kind: string) => fx.get(a.kindFor ? a.kindFor(c.method, argsJson, kind) : kind);
  const walk = async (v: Json, key: string | null, positional: boolean): Promise<unknown> => {
    if (typeof v === "string" || typeof v === "number") {
      if (key === "type") return v;
      const kind = typeof v === "string" ? (key && a.keys[key]) || a.values[v] || (positional ? a.positional[v] : undefined) : undefined;
      if (kind) {
        const id = await fixture(kind);
        subs.push(`${key ?? "arg"}: ${v} → <${kind}>`);
        return id;
      }
      if (key && a.formats[key]) {
        const valid = a.formats[key]!(v);
        if (valid === DROP) {
          subs.push(`${key}: ${JSON.stringify(v)} left out`);
          return DROP;
        }
        if (valid !== undefined) {
          subs.push(`${key}: ${JSON.stringify(v)} → ${JSON.stringify(valid)}`);
          return valid;
        }
      }
      return v;
    }
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (const x of v) out.push(await walk(x, key, false));
      return out.filter((x) => x !== DROP);
    }
    if (v && typeof v === "object") {
      if ("$file" in v && Object.keys(v).length === 1) {
        const f = v.$file as { content: string; name: string };
        const swap = a.fileFor?.(c.method, f.name);
        if (swap) subs.push(`file: ${f.name} → ${swap.name}`);
        return swap ? a.file(swap.content, swap.name) : a.file(f.content, f.name);
      }
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        const y = await walk(x, k, false);
        if (y !== DROP) out[k] = y;
      }
      return out;
    }
    return v;
  };
  const out: unknown[] = [];
  for (const arg of c.args) out.push(await walk(arg, null, typeof arg === "string"));
  return out;
}

/** Anthropic: `{ type: "error", error: { type, message } }`. OpenAI: `{ error: { message, type, param, code } }` (the SDK hands over the inner object). */
function vendorErrorShape(vendor: string, body: unknown): boolean {
  const b = body as Record<string, any> | undefined;
  if (vendor === "anthropic") return b?.type === "error" && typeof b?.error?.type === "string" && typeof b?.error?.message === "string";
  return typeof b?.message === "string" && typeof b?.type === "string";
}

function resolveMethod(client: unknown, path: string): { fn: (...a: unknown[]) => unknown; self: unknown } {
  const parts = path.split(".");
  let self: unknown = client;
  for (const p of parts.slice(0, -1)) self = (self as Record<string, unknown>)?.[p];
  const fn = (self as Record<string, unknown>)?.[parts.at(-1)!];
  if (typeof fn !== "function") throw new Error(`the SDK has no method ${path}`);
  return { fn: fn as (...a: unknown[]) => unknown, self };
}

/** Call the method; return the body to type-check. Streams are read until a turn ends, briefly. */
async function call(a: Adapter, fx: Fixtures, c: Case, args: unknown[]): Promise<unknown> {
  const { fn, self } = resolveMethod(fx.client, c.method);
  const isStream = /\.stream$/.test(c.method);
  const promise = fn.apply(self, args) as Promise<unknown> & { withResponse(): Promise<{ data: unknown }> };
  const { data } = await promise.withResponse();
  if (data instanceof Response) {
    await data.arrayBuffer();
    return null;
  }
  if (isStream) {
    const stream = data as AsyncIterable<Record<string, unknown>> & { controller: AbortController };
    const events: Record<string, unknown>[] = [];
    let kicked: Promise<void> | null = null;
    const timer = setTimeout(() => stream.controller.abort(), STREAM_MS);
    try {
      kicked = a.kick(fx, args).catch(() => {});
      for await (const ev of stream) {
        events.push(ev);
        if (a.isTerminal(ev) || events.length >= STREAM_MAX_EVENTS) break;
      }
    } catch (err) {
      if (!stream.controller.signal.aborted) throw err;
    } finally {
      clearTimeout(timer);
      stream.controller.abort();
      await kicked;
    }
    if (events.length === 0) throw new Error(`the stream sent no event in ${STREAM_MS / 1000}s after a user message`);
    return events;
  }
  if (data && typeof data === "object" && "getPaginatedItems" in data) return (data as { body: unknown }).body;
  return data ?? null;
}

async function runVendor(name: string, w: LocalWorker, only: string | undefined): Promise<CaseResult[]> {
  const vendor = loadVendors()[name]!;
  const a = ADAPTERS[name]!;
  const { cases } = JSON.parse(readFileSync(join(HERE, "cases", `${name}.json`), "utf8")) as { cases: Case[] };
  const gaps = (JSON.parse(readFileSync(join(HERE, "gaps.json"), "utf8")) as Gaps)[name] ?? [];
  const client = a.makeClient(w);
  const results: CaseResult[] = [];
  const toCheck: TypeCase[] = [];
  /** Cases the server refused with a 4xx in the vendor's error shape. */
  const refused = new Set<string>();
  for (const c of cases) {
    if (only && !c.id.includes(only)) continue;
    const r: CaseResult = { id: c.id, method: c.method, resource: resourceOf(c.method, vendor.resources), file: c.file, test: c.test, status: "pass" };
    const subs: string[] = [];
    const fx = new Fixtures(client, w, a.recipes);
    try {
      const args = await substitute(c, a, fx, subs);
      const prime = a.prime[c.method];
      if (prime) await fx.get(prime);
      const body = await call(a, fx, c, args);
      if (Array.isArray(body)) r.checked = body.length;
      else if (body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)) r.checked = (body as { data: unknown[] }).data.length;
      toCheck.push({ key: c.id, sdkImport: vendor.client.import, method: c.method, body });
    } catch (err) {
      r.status = "fail";
      r.reason = err instanceof FixtureError ? err.message : describeError(err);
      const status = (err as { status?: number }).status;
      const body = (err as { error?: unknown }).error;
      if (!(err instanceof FixtureError) && typeof status === "number" && status >= 400 && status < 500 && vendorErrorShape(name, body)) refused.add(c.id);
    }
    if (subs.length) r.substitutions = [...new Set(subs)];
    results.push(r);
  }
  const diags = typecheck(toCheck);
  for (const r of results) {
    const d = diags.get(r.id);
    if (r.status === "pass" && d && d.length) {
      r.status = "fail";
      r.reason = `response does not decode as the SDK's type: ${d.slice(0, 3).join(" | ")}`;
    }
  }
  for (const r of results) {
    if (r.status !== "fail") continue;
    const gap = gapFor(gaps, { id: r.id, method: r.method } as Case);
    if (!gap) continue;
    if (gap.kind === "vendor-rejects") {
      if (refused.has(r.id)) {
        r.status = "pass";
        r.reason = `refused, as the vendor refuses it: ${gap.reason} (${r.reason})`;
      }
      continue;
    }
    r.status = "unsupported";
    r.reason = `${gap.kind === "harness" ? "not testable here: " : ""}${gap.reason} (${r.reason})`;
  }
  for (const r of results) if (r.status !== "pass") process.stdout.write(`${name} ${r.status.padEnd(11)} ${r.id}: ${r.reason}\n`);
  return results;
}

export interface VendorResults {
  label: string;
  sdk: string;
  version: string;
  tag: string;
  commit: string;
  totals: Totals;
  resources: Record<string, Totals>;
  cases: CaseResult[];
}
export interface Totals {
  pass: number;
  fail: number;
  unsupported: number;
  total: number;
  percent: number;
}

export function totals(rs: CaseResult[]): Totals {
  const pass = rs.filter((r) => r.status === "pass").length;
  const fail = rs.filter((r) => r.status === "fail").length;
  const unsupported = rs.filter((r) => r.status === "unsupported").length;
  return { pass, fail, unsupported, total: rs.length, percent: rs.length ? Math.round((pass / rs.length) * 1000) / 10 : 0 };
}

/** Merge vendors into results.json, keeping the others (terraform.ts writes its own), in vendors.json order. */
export function writeResults(update: Record<string, VendorResults>): void {
  const path = join(HERE, "results.json");
  let current: Record<string, VendorResults> = {};
  try {
    current = (JSON.parse(readFileSync(path, "utf8")) as { vendors: Record<string, VendorResults> }).vendors;
  } catch {}
  const merged = { ...current, ...update };
  const order = Object.keys(loadVendors());
  const vendors = Object.fromEntries(order.filter((n) => merged[n]).map((n) => [n, merged[n]!]));
  writeFileSync(path, JSON.stringify({ vendors }, null, 1) + "\n");
}

async function main() {
  const { values } = parseArgs({ options: { vendor: { type: "string" }, only: { type: "string" }, "no-write": { type: "boolean" } } });
  const vendors = loadVendors();
  const names = values.vendor ? [values.vendor] : Object.keys(vendors).filter((n) => ADAPTERS[n]);
  const w = await startLocalWorker();
  const out: Record<string, VendorResults> = {};
  try {
    for (const name of names) {
      const v = vendors[name]!;
      const cases = await runVendor(name, w, values.only);
      const byResource: Record<string, CaseResult[]> = {};
      for (const c of cases) (byResource[c.resource] ??= []).push(c);
      out[name] = {
        label: v.label,
        sdk: v.sdk,
        version: v.version,
        tag: v.tag,
        commit: v.commit,
        totals: totals(cases),
        resources: Object.fromEntries(Object.entries(byResource).sort(([x], [y]) => x.localeCompare(y)).map(([k, rs]) => [k, totals(rs)])),
        cases,
      };
      const t = out[name]!.totals;
      console.log(`${v.label} (${v.sdk} ${v.version}): ${t.pass}/${t.total} pass (${t.percent}%), ${t.fail} fail, ${t.unsupported} unsupported`);
    }
  } finally {
    await w.dispose();
  }
  if (!values["no-write"] && !values.only && !values.vendor) {
    writeResults(out);
    console.log("wrote conformance/results.json");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
