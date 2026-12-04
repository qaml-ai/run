/**
 * The provider request bodies the deployed build sends. The Worker is deployed as split modules (scripts/split-build.mjs:
 * esbuild with workerd's export conditions, Wrangler's unenv shims, and lazy chunks), not as the source the Node tests
 * import or the bundle `wrangler dev` builds. This builds the request code (tests/fixtures/request-body-probe.ts) exactly
 * as the Worker is built, loads it, and checks the body of every model production used last week against the recorded
 * reference (fixtures/in-use-request-bodies.json), as in-use-request-bodies.test.ts does for the source.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BYOK, PLATFORM, bodyFor, type BodyDeps } from "./helpers/request-bodies.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkflowEntrypoint {}
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
const out = mkdtempSync(join(tmpdir(), "camelrun-split-probe-"));
after(() => {
  hooks.deregister();
  rmSync(out, { recursive: true, force: true });
});

test("the split build sends the recorded request body for every model production used last week", async () => {
  const { buildSplit } = await import("../scripts/split-build.mjs");
  await buildSplit({ entryPoints: { probe: new URL("./fixtures/request-body-probe.ts", import.meta.url).pathname }, outdir: out });
  const deps = (await import(pathToFileURL(join(out, "probe.js")).href)) as BodyDeps;
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/in-use-request-bodies.json", import.meta.url), "utf8")) as Record<string, unknown>;
  let n = 0;
  for (const [ids, byok] of [[PLATFORM, false], [BYOK, true]] as const) {
    for (const id of ids) {
      const key = `${byok ? "byok" : "platform"} ${id}`;
      const sent = JSON.parse(JSON.stringify(await bodyFor(id, byok, {}, deps)));
      assert.ok(!(recorded[key] as { error?: unknown }).error, `${key}: the reference has no body`);
      assert.deepEqual(sent, recorded[key], key);
      n++;
    }
  }
  assert.equal(n, Object.keys(recorded).length, "every recorded model was checked");
});
