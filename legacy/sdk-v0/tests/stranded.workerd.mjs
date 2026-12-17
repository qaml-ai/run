import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { testRuntime } from "../clients/testing.ts";

// Reuse the repo's workerd toolchain without adding it to the legacy package.
const require = createRequire(new URL("../../../v2/package.json", import.meta.url));
const { Miniflare } = require("miniflare");
const { build } = require("esbuild");

for (const resolveInB of [false, true]) test(
  resolveInB ? "B resolves the abandoned fetch and verifies independently" : "an ended Worker request cannot strand the next verification", { timeout: 15000 }, async t => {
  const rt = await testRuntime();
  const audience = "https://app.test/mcp";
  const { outputFiles } = await build({
    bundle: true, write: false, format: "esm", target: "es2022",
    stdin: { resolveDir: process.cwd(), contents: `
      import { verifyRuntimeToken } from "./sdk/dist/clients/server.js";
      let calls = 0;
      let resolveA;
      const jwks = () => Response.json({ keys: [${JSON.stringify(rt.jwk)}] });
      const options = {
        tenant: "test", runtime: ${JSON.stringify(rt.url)}, audience: ${JSON.stringify(audience)},
        fetch() {
          if (++calls === 1) return new Promise(resolve => { resolveA = resolve; });
          return jwks();
        }
      };
      export default {
        async fetch(request) {
          const verification = verifyRuntimeToken(await request.text(), options);
          // End A without waitUntil. Its JWKS promise is still pending in this isolate.
          if (request.url.endsWith("/a")) return new Response(String(calls));
          if (${resolveInB} && request.url.endsWith("/b")) resolveA(jwks());
          return new Response((await verification).user + ":" + calls);
        }
      };
    ` },
  });
  const mf = new Miniflare({
    workers: [{ config: {
      name: "legacy-tools", compatibilityDate: "2026-11-05",
      // handle_cross_request_promise_resolution is on by default since 2024-10-14.
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: outputFiles[0].text } } },
    } }],
  });
  t.after(() => mf.dispose());
  const send = async path => (await mf.dispatchFetch("https://app.test/" + path, {
    method: "POST", body: await rt.token({ subject: "alice" }, audience),
  })).text();
  assert.equal(await send("a"), "1");
  assert.equal(await send("b"), "alice:2");
  assert.equal(await send("c"), "alice:2");
});
