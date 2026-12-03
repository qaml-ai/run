/**
 * CamelfsEgressGateway streams: every HTTP and HTTPS byte of a limited-network sandbox passes through it, so a response
 * must reach the container as the origin sends it, never buffered whole (an apt index or a package is tens of MB), and
 * a request body (an upload) must reach the origin intact. Runs the gateway in workerd through `ctx.exports`, as the
 * container's intercept calls it, against an origin the test controls.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NAME = "egress-gateway-streaming-test";
const CHUNK = 1 << 20;
const CHUNKS = 48;

let mf: Miniflare;

/** Chunk i of the origin's body: every byte depends on its offset, so a reordered or shifted region changes the hash. */
function patternChunk(i: number): Uint8Array {
  const out = new Uint8Array(CHUNK);
  for (let j = 0; j < CHUNK; j++) {
    const o = i * CHUNK + j;
    out[j] = (o ^ (o >>> 8) ^ (o >>> 16) ^ (o >>> 24)) & 0xff;
  }
  return out;
}
const expectedSha256 = (() => {
  const h = createHash("sha256");
  for (let i = 0; i < CHUNKS; i++) h.update(patternChunk(i));
  return h.digest("hex");
})();
let release: () => void = () => {};
let released = Promise.resolve();
let originDone = false;
const dir = mkdtempSync(join(tmpdir(), "egress-gateway-streaming-"));

before(() => {
  const config = join(dir, "wrangler.json");
  const output = join(dir, "worker");
  writeFileSync(config, JSON.stringify({
    name: NAME,
    main: fileURLToPath(new URL("./fixtures/egress-gateway-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat"],
  }));
  execFileSync(process.execPath, [
    join(ROOT, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--config", config, "--outdir", output,
  ], { cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_SEND_METRICS: "false" }, stdio: "pipe" });
  mf = new Miniflare({
    workers: [{
      config: {
        name: NAME,
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "egress-gateway-worker.js",
          modules: { "egress-gateway-worker.js": { type: "esm", contents: readFileSync(join(output, "egress-gateway-worker.js"), "utf8") } },
        },
        exports: { CamelfsEgressGateway: { type: "worker" } },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          handler: async (request: Request) => {
            const url = new URL(request.url);
            if (url.hostname !== "origin.test") return new Response("wrong origin", { status: 500 });
            if (url.pathname === "/hop") {
              return new Response("small body", { headers: { "Content-Type": "text/plain", Connection: "close", "Keep-Alive": "timeout=5", "X-Origin": "kept" } });
            }
            if (url.pathname === "/upload") {
              const hash = createHash("sha256");
              let bytes = 0;
              for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) { hash.update(chunk); bytes += chunk.byteLength; }
              return Response.json({ bytes, sha256: hash.digest("hex") });
            }
            // The first megabyte now, the rest only once the test has read that first part through the gateway.
            originDone = false;
            let i = 0;
            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (i === 1) await released;
                if (i === CHUNKS) { originDone = true; controller.close(); return; }
                controller.enqueue(patternChunk(i++));
              },
            }, { highWaterMark: 0 });
            return new Response(body, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(CHUNK * CHUNKS) } });
          },
        },
      },
    }],
    telemetry: { enabled: false },
  } as unknown as ConstructorParameters<typeof Miniflare>[0]);
});

after(async () => {
  release();
  await mf?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("a large response streams through the gateway: its first bytes arrive before the origin has sent the rest", { timeout: 60_000 }, async () => {
  released = new Promise((r) => { release = r; });
  const res = await mf.dispatchFetch("http://sandbox.test/gw/big");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), String(CHUNK * CHUNKS));
  const reader = res.body!.getReader();
  let got = 0;
  const received = createHash("sha256");
  // A buffering gateway would wait for the whole body, which the origin holds back: this read would never return.
  const first = await Promise.race([
    (async () => { while (got < CHUNK) { const { value, done } = await reader.read(); if (done) break; got += value.byteLength; received.update(value); } return got; })(),
    new Promise<number>((_, reject) => setTimeout(() => reject(new Error(`no streamed bytes after 10 s (got ${got})`)), 10_000)),
  ]);
  assert.ok(first >= CHUNK, `read ${first} bytes before the origin was released`);
  assert.equal(originDone, false, "the origin had not finished when the first megabyte arrived");
  release();
  for (;;) { const { value, done } = await reader.read(); if (done) break; got += value.byteLength; received.update(value); }
  assert.equal(got, CHUNK * CHUNKS);
  // The bytes, not just their count: a region out of order (as seen on the pilot) has the right length.
  assert.equal(received.digest("hex"), expectedSha256, "the body arrived with the origin's bytes in order");
  assert.equal(originDone, true);
});

test("a large request body passes through the gateway intact", { timeout: 60_000 }, async () => {
  const body = new Uint8Array(24 * CHUNK);
  for (let i = 0; i < body.length; i += 4096) body[i] = (i / 4096) & 0xff;
  const res = await mf.dispatchFetch("http://sandbox.test/gw/upload", { method: "POST", body });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { bytes: body.byteLength, sha256: createHash("sha256").update(body).digest("hex") });
});

test("a host outside the allowed hosts is still refused", async () => {
  const res = await mf.dispatchFetch("http://sandbox.test/blocked");
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("x-camelrun-egress"), "blocked");
  await res.arrayBuffer();
});

// The platform's interception honoured the upstream's hop-by-hop headers: every proxied response closed the container's
// connection, and that path reordered response bytes on the pilot (2026-12-03). The gateway hands back the origin's
// response without them; its own headers, status and body are unchanged.
test("the gateway drops the origin's hop-by-hop headers and keeps the rest", async () => {
  const res = await mf.dispatchFetch("http://sandbox.test/headers/hop");
  const out = await res.json() as { status: number; headers: Array<[string, string]>; body: string };
  const names = out.headers.map(([k]) => k);
  assert.equal(out.status, 200);
  assert.equal(out.body, "small body");
  assert.ok(!names.includes("connection") && !names.includes("keep-alive"), `hop-by-hop headers reached the container: ${names}`);
  assert.deepEqual(out.headers.filter(([k]) => k === "x-origin" || k === "content-type"), [["content-type", "text/plain"], ["x-origin", "kept"]]);
});
