/**
 * `lib/no-redirect.ts` in workerd, with and without `fetch_redirect_error` (a default from compatibility date
 * 2026-12-22). The helpers always ask with redirect "manual", so the flag must not change what they do: a redirect is
 * refused (`fetchWithoutRedirects`) or followed hop by hop after validation (`fetchWithValidatedRedirects`). The flag
 * itself changes only redirect "error": refused before sending without it, sent and then rejected on a redirect with
 * it. The flag variant runs only on a workerd that knows the flag (the pinned one, 2026-11-03, does not).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { parseJsonc } from "../scripts/check-worker-config.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "no-redirect-workerd-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const COMPAT_DATE = parseJsonc(readFileSync(join(ROOT, "worker/wrangler.production.jsonc"), "utf8")).compatibility_date as string;

const entry = join(dir, "entry.ts");
const bundle = join(dir, "worker.js");
writeFileSync(entry, `
import { fetchWithoutRedirects, fetchWithValidatedRedirects, UnexpectedRedirect } from ${JSON.stringify(join(ROOT, "worker/src/lib/no-redirect.ts"))};
const UP = "https://upstream.test";
function describe(error) {
  return { name: error?.name, message: String(error?.message), cause: error?.cause instanceof UnexpectedRedirect ? { redirect: error.cause.status } : String(error?.cause?.message ?? "") };
}
export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/without") { const r = await fetchWithoutRedirects(fetch, UP + "/redirect"); return Response.json({ status: r.status }); }
      if (path === "/plain") { const r = await fetchWithoutRedirects(fetch, UP + "/plain"); return Response.json({ status: r.status, body: await r.text() }); }
      if (path === "/validated") {
        const seen = [];
        const { response, finalUrl } = await fetchWithValidatedRedirects(fetch, UP + "/redirect", (u) => { seen.push(new URL(u).pathname); return new URL(u); });
        return Response.json({ status: response.status, finalUrl, seen, body: await response.text() });
      }
      if (path === "/blocked") {
        await fetchWithValidatedRedirects(fetch, UP + "/redirect", (u) => { if (new URL(u).pathname === "/final") throw new Error("blocked target"); return new URL(u); });
        return Response.json({ followed: true });
      }
      if (path === "/error-mode") { const r = await fetch(UP + "/redirect", { redirect: "error" }); return Response.json({ status: r.status }); }
      if (path === "/error-mode-plain") { const r = await fetch(UP + "/plain", { redirect: "error" }); return Response.json({ status: r.status }); }
      if (path === "/error-request") { new Request(UP + "/plain", { redirect: "error" }); return Response.json({ constructed: true }); }
    } catch (error) {
      return Response.json({ threw: describe(error) });
    }
    return new Response("not found", { status: 404 });
  },
};
`);
execFileSync(join(ROOT, "node_modules/.bin/esbuild"), [entry, "--bundle", "--format=esm", "--platform=neutral", "--target=es2022", `--outfile=${bundle}`], { stdio: "pipe" });
const script = readFileSync(bundle, "utf8");

async function start(flags: string[]) {
  const hits: string[] = [];
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "no-redirect-workerd",
        compatibilityDate: COMPAT_DATE,
        compatibilityFlags: flags,
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          handler: async (request: Request) => {
            const url = new URL(request.url);
            hits.push(url.pathname);
            if (url.pathname === "/redirect") return new Response("moved", { status: 302, headers: { location: "/final" } });
            if (url.pathname === "/final") return new Response("final");
            return new Response("plain");
          },
        },
      },
    }],
  } as never);
  let origin: string;
  try {
    origin = (await mf.ready).origin;
  } catch (error) {
    await mf.dispose().catch(() => {});
    throw error;
  }
  const get = async (path: string) => {
    hits.length = 0;
    const body = (await (await fetch(`${origin}${path}`)).json()) as Record<string, unknown>;
    return { body, hits: [...hits] };
  };
  return { mf, get };
}

async function helpersBehaveTheSame(get: Awaited<ReturnType<typeof start>>["get"]) {
  const without = await get("/without");
  assert.deepEqual(without.body, { threw: { name: "TypeError", message: "fetch failed", cause: { redirect: 302 } } });
  assert.deepEqual(without.hits, ["/redirect"], "the redirect is not followed");
  assert.deepEqual((await get("/plain")).body, { status: 200, body: "plain" });
  const validated = await get("/validated");
  assert.deepEqual(validated.body, { status: 200, finalUrl: "https://upstream.test/final", seen: ["/redirect", "/final"], body: "final" });
  assert.deepEqual(validated.hits, ["/redirect", "/final"]);
  const blocked = await get("/blocked");
  assert.deepEqual(blocked.hits, ["/redirect"], "a target that fails validation is never requested");
  assert.equal((blocked.body.threw as { message: string }).message, "blocked target");
}

test(`no-redirect helpers on workerd at ${COMPAT_DATE} (no fetch_redirect_error)`, async (t) => {
  const { mf, get } = await start(["nodejs_compat"]);
  t.after(() => mf.dispose());
  await helpersBehaveTheSame(get);
  const errorMode = await get("/error-mode");
  assert.equal((errorMode.body.threw as { name: string }).name, "TypeError");
  assert.deepEqual(errorMode.hits, [], 'redirect "error" is refused before anything is sent');
  assert.equal(((await get("/error-request")).body.threw as { name: string }).name, "TypeError");
});

test("no-redirect helpers on workerd with fetch_redirect_error (the 2026-12-22 default)", async (t) => {
  let started: Awaited<ReturnType<typeof start>>;
  try {
    started = await start(["nodejs_compat", "fetch_redirect_error"]);
  } catch (error) {
    if (/fetch_redirect_error/.test(String((error as Error)?.message ?? error))) {
      t.skip(`this workerd does not know fetch_redirect_error: ${String((error as Error).message).slice(0, 160)}`);
      return;
    }
    throw error;
  }
  const { mf, get } = started;
  t.after(() => mf.dispose());
  await helpersBehaveTheSame(get);
  const errorMode = await get("/error-mode");
  assert.equal((errorMode.body.threw as { name: string }).name, "TypeError", 'redirect "error" rejects on a redirect');
  assert.deepEqual(errorMode.hits, ["/redirect"], "it is sent, and the redirect is not followed");
  assert.deepEqual((await get("/error-mode-plain")).body, { status: 200 }, 'redirect "error" works when there is no redirect');
  assert.deepEqual((await get("/error-request")).body, { constructed: true });
});
