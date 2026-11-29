import assert from "node:assert/strict";
import { test } from "node:test";
import { ON_DEMAND_FONT_TIMEOUTS, OnDemandFontLoader, type OnDemandFontSpec } from "../svg-renderer/on-demand-fonts.ts";

const specs: Record<"cjk-sc" | "cjk-kr", OnDemandFontSpec> = {
  "cjk-sc": { r2Key: "svg-fonts/sc.otf", urls: ["https://cdn.test/sc.otf", "https://mirror.test/sc.otf"] },
  "cjk-kr": { r2Key: "svg-fonts/kr.otf", urls: ["https://cdn.test/kr.otf"] },
};
const bytes = (n: number) => new Uint8Array(new ArrayBuffer(n)).fill(7);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise<never>(() => {});
const fontResponse = (n = 16) => new Response(bytes(n), { status: 200 });
const timeouts = { r2Ms: 40, cdnMs: 40, loadMs: 120, waitMs: 60, failureMemoMs: 1_000 };

test("serves the font from R2 and caches it in the isolate", async () => {
  let r2Reads = 0;
  const loader = new OnDemandFontLoader(specs, { fetch: () => assert.fail("CDN must not be used when R2 has the font"), timeouts });
  const bucket = { get: async () => { r2Reads++; return { arrayBuffer: async () => bytes(32).buffer }; } };
  const first = await loader.acquire("cjk-sc", { bucket });
  assert.equal(first?.byteLength, 32);
  assert.equal(await loader.acquire("cjk-sc", { bucket }), first);
  assert.equal(r2Reads, 1);
  assert.equal(loader.loading("cjk-sc"), false);
});

test("a hanging R2 read hits its own deadline and the CDN mirror still serves the font", async () => {
  const urls: string[] = [];
  const loader = new OnDemandFontLoader(specs, { fetch: async url => { urls.push(url); return fontResponse(24); }, log: () => {}, timeouts });
  const result = await loader.acquire("cjk-sc", { bucket: { get: never } });
  assert.equal(result?.byteLength, 24);
  assert.deepEqual(urls, ["https://cdn.test/sc.otf"]);
});

test("a render waits at most waitMs, the shared load keeps going, and the next render finds the font cached", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const background: Promise<unknown>[] = [];
  const loader = new OnDemandFontLoader(specs, { fetch: () => pending, timeouts });
  const started = Date.now();
  const result = await loader.acquire("cjk-kr", { waitUntil: task => background.push(task) });
  assert.equal(result, undefined, "render proceeds without the font once the wait cap passes");
  assert.ok(Date.now() - started < timeouts.loadMs, "the wait cap, not the load deadline, bounds the render");
  assert.equal(background.length, 1, "the shared load was handed to waitUntil");
  assert.equal(loader.loading("cjk-kr"), true);
  release(fontResponse(12));
  await background[0];
  assert.equal((await loader.acquire("cjk-kr"))?.byteLength, 12);
});

test("a failed load is remembered for failureMemoMs and later renders skip it without waiting", async () => {
  let now = 1_000_000;
  let fetches = 0;
  const events: string[] = [];
  const loader = new OnDemandFontLoader(specs, {
    fetch: async () => { fetches++; return new Response(null, { status: 503 }); },
    now: () => now,
    log: event => events.push(event),
    timeouts,
  });
  assert.equal(await loader.acquire("cjk-kr", { bucket: { get: async () => null } }), undefined);
  assert.equal(fetches, 1);
  assert.deepEqual(events, ["svg_font_load_failed"]);
  assert.equal(loader.failureRemembered("cjk-kr"), true);
  const started = Date.now();
  assert.equal(await loader.acquire("cjk-kr"), undefined);
  assert.ok(Date.now() - started < 20, "a remembered failure answers immediately");
  assert.equal(fetches, 1, "no new load during the memo window");
  now += timeouts.failureMemoMs + 1;
  assert.equal(loader.failureRemembered("cjk-kr"), false);
  await loader.acquire("cjk-kr");
  assert.equal(fetches, 2, "the memo expired, so the next render tries again");
});

test("concurrent renders share one load, and a load that never settles is restarted after loadMs", async () => {
  let now = 5_000_000;
  let fetches = 0;
  const hung = new Promise<Response>(() => {});
  const events: string[] = [];
  const loader = new OnDemandFontLoader(specs, {
    fetch: async () => { fetches++; return fetches === 1 ? hung : fontResponse(8); },
    now: () => now,
    log: event => events.push(event),
    timeouts: { ...timeouts, loadMs: 10_000 },
  });
  const [a, b] = await Promise.all([loader.acquire("cjk-sc"), loader.acquire("cjk-sc")]);
  assert.equal(a, undefined);
  assert.equal(b, undefined);
  assert.equal(fetches, 1, "two concurrent renders share one load");
  assert.equal(loader.loading("cjk-sc"), true);
  // The isolate moved on without the load ever settling: once it is older than loadMs it counts as dead.
  now += 10_001;
  const third = await loader.acquire("cjk-sc");
  assert.equal(fetches, 2, "a fresh load was started");
  assert.equal(third?.byteLength, 8);
  assert.deepEqual(events, ["svg_font_load_restarted"]);
});

test("the load deadline bounds a source that streams forever, and the failure is remembered", async () => {
  const events: Array<Record<string, unknown>> = [];
  const loader = new OnDemandFontLoader(specs, {
    fetch: async () => new Response(new ReadableStream(), { status: 200 }),
    log: (event, fields) => events.push({ event, ...fields }),
    timeouts: { ...timeouts, waitMs: 500, loadMs: 80 },
  });
  const started = Date.now();
  assert.equal(await loader.acquire("cjk-kr"), undefined);
  assert.ok(Date.now() - started < 400, "the load deadline settled the shared load before the wait cap");
  await sleep(10);
  assert.equal(loader.loading("cjk-kr"), false);
  assert.equal(loader.failureRemembered("cjk-kr"), true);
  assert.equal(events[0]!.event, "svg_font_load_failed");
  assert.match(String(events[0]!.error), /timed out/);
});

test("a late font load that resolves after loadMs still populates the cache and clears the failure memo", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const loader = new OnDemandFontLoader(specs, {
    fetch: () => pending,
    log: () => {},
    timeouts: { r2Ms: 20, cdnMs: 500, loadMs: 50, waitMs: 30, failureMemoMs: 60_000 },
  });

  // First acquire times out at waitMs (30ms), then loadMs (50ms) expires and marks failureRemembered.
  assert.equal(await loader.acquire("cjk-kr"), undefined);
  await sleep(40);
  assert.equal(loader.failureRemembered("cjk-kr"), true);
  assert.equal(loader.cached("cjk-kr"), undefined);

  // Underlying fetch settles shortly after loadMs: bytes must be kept and failure memo cleared (not poisoned for 60s).
  release(fontResponse(28));
  await sleep(20);
  assert.equal(loader.cached("cjk-kr")?.byteLength, 28);
  assert.equal(loader.failureRemembered("cjk-kr"), false);
  assert.equal((await loader.acquire("cjk-kr"))?.byteLength, 28);
});

test("default loadMs covers R2 plus both CDN mirrors so mirror 2 still gets a full window when R2 and mirror 1 hang", async () => {
  assert.ok(
    ON_DEMAND_FONT_TIMEOUTS.loadMs >= ON_DEMAND_FONT_TIMEOUTS.r2Ms + 2 * ON_DEMAND_FONT_TIMEOUTS.cdnMs,
    `loadMs (${ON_DEMAND_FONT_TIMEOUTS.loadMs}) must cover r2Ms + 2*cdnMs`,
  );
  const urls: string[] = [];
  const loader = new OnDemandFontLoader(specs, {
    fetch: (url, { signal }) => {
      urls.push(url);
      if (url === "https://cdn.test/sc.otf") {
        // Mirror 1 hangs until its per-mirror AbortSignal fires.
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return Promise.resolve(fontResponse(40));
    },
    log: () => {},
    // Scaled-down proportions matching default timeouts: r2=30, cdn=40, load=150 (>= 30 + 2*40), wait=200.
    timeouts: { r2Ms: 30, cdnMs: 40, loadMs: 150, waitMs: 200, failureMemoMs: 1_000 },
  });
  const result = await loader.acquire("cjk-sc", { bucket: { get: never } });
  assert.equal(result?.byteLength, 40);
  assert.deepEqual(urls, ["https://cdn.test/sc.otf", "https://mirror.test/sc.otf"]);
});

test("waitUntil stays pending until fetchTask settles after loadMs so late mirror bytes populate the cache", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const background: Promise<unknown>[] = [];
  const loader = new OnDemandFontLoader(specs, {
    fetch: () => pending,
    log: () => {},
    timeouts: { r2Ms: 20, cdnMs: 500, loadMs: 50, waitMs: 25, failureMemoMs: 60_000 },
  });

  assert.equal(await loader.acquire("cjk-kr", { waitUntil: task => background.push(task) }), undefined);
  assert.equal(background.length, 1);

  let settled = false;
  const waitUntilAll = Promise.all(background).then(() => { settled = true; });

  // Wait past loadMs so load.task times out and clears inFlight; waitUntil must remain pending while fetchTask runs.
  await sleep(50);
  assert.equal(loader.loading("cjk-kr"), false);
  assert.equal(loader.failureRemembered("cjk-kr"), true);
  assert.equal(settled, false, "waitUntil must stay pending until the underlying fetchTask finishes");

  // Late mirror bytes arrive after loadMs: waitUntil settles only after populating the cache and clearing failureMemo.
  release(fontResponse(28));
  await waitUntilAll;
  assert.equal(settled, true);
  assert.equal(loader.cached("cjk-kr")?.byteLength, 28);
  assert.equal(loader.failureRemembered("cjk-kr"), false);

  // Late failure after loadMs also keeps waitUntil pending until rejection, then settles cleanly without rejecting.
  let failFetch!: (error: Error) => void;
  const failing = new Promise<Response>((_resolve, reject) => { failFetch = reject; });
  const failBg: Promise<unknown>[] = [];
  const failLoader = new OnDemandFontLoader(specs, {
    fetch: () => failing,
    log: () => {},
    timeouts: { r2Ms: 20, cdnMs: 500, loadMs: 40, waitMs: 20, failureMemoMs: 60_000 },
  });
  assert.equal(await failLoader.acquire("cjk-kr", { waitUntil: task => failBg.push(task) }), undefined);
  let failSettled = false;
  const failWaitUntil = Promise.all(failBg).then(() => { failSettled = true; });
  await sleep(45);
  assert.equal(failLoader.loading("cjk-kr"), false);
  assert.equal(failSettled, false, "waitUntil stays pending until the late-failing fetchTask settles");
  failFetch(new Error("late mirror reset"));
  await failWaitUntil;
  assert.equal(failSettled, true);
  assert.equal(failLoader.cached("cjk-kr"), undefined);
});
